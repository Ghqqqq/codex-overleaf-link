'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { prepareProviderLaunch } = require('../native-host/src/codexProviderLaunch');
const { normalizeProviderDraft } = require('../native-host/src/providerProfile');
const { describeProviderFailure } = require('../native-host/src/providerHttp');
const { providerDiagnosticSecrets, sanitizeProviderMessage } = require('../native-host/src/providerRedaction');
const { classifyProviderFailure } = require('../native-host/src/codexProviderTest');
const { providerErrorResponse } = require('../native-host/src/providerRuntime');
const { translateRawError } = require('../extension/src/shared/agentTranscript');

const window = {};
vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/providerSettingsCoordinator'), 'utf8'), { window });
const { formatProviderError } = window.CodexOverleafProviderSettingsCoordinator;
const send = global.fetch;
const apis = ['responses', 'chat', 'anthropic'];
const context = 'codex_context_limit';
const quota = 'provider_quota_exceeded';
const rate = 'provider_rate_limited';
const markerKey = '[' + quota + ']';
const overflow = 'Maximum context length is 8192 tokens. You requested 9101 tokens.';
const scanLimit = 2 * 1024 * 1024;

// Exercise the loopback endpoint. Only the upstream provider is synthetic.
// A real stream can emit creation and progress events before the failure.
function bridgeHarness(t) {
  let reply;
  t.mock.method(global, 'fetch', async (_url, { headers }) => reply(headers));
  return async (wireApi, stream, status, source, options = {}) => {
    reply = headers => {
      const body = typeof source === 'function' ? source(headers) : source;
      if (status !== 200) return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
      const envelope = wireApi === 'responses' ? { status: 'failed', error: body }
        : wireApi === 'anthropic' ? { type: 'error', error: body } : { error: body };
      if (!stream) return Response.json(envelope);
      const frame = wireApi === 'responses' ? { type: 'response.failed', response: envelope } : envelope;
      return new Response((frame.type ? 'event: ' + frame.type + '\n' : '') + 'data: ' + JSON.stringify(frame) + '\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    };
    const connectionTest = {};
    const prepared = await prepareProviderLaunch({
      wireApi, connectionTest, baseUrl: 'https://provider.invalid/v1', modelId: 'test-model',
      upstreamResponseMode: stream ? 'streaming' : 'buffered', ...options
    });
    try {
      const response = await send(prepared.launch.baseUrl + '/responses', {
        method: 'POST', headers: { authorization: 'Bearer ' + prepared.launch.apiKey },
        body: JSON.stringify({ model: 'test-model', input: 'probe', stream })
      });
      const text = await response.text();
      const sse = response.headers.get('content-type')?.includes('text/event-stream');
      const error = sse ? [...text.matchAll(/^data: (.+)$/gm)].map(match => JSON.parse(match[1]))
        .find(event => event.type === 'response.failed')?.response.error : JSON.parse(text).error;
      assert.ok(error?.message, wireApi + ' failure envelope');
      return { error, text, sse, status: response.status, probe: connectionTest.failure };
    } finally {
      await prepared.close();
    }
  };
}

function checkTyped(result, stream) {
  assert.equal(result.error.code, 'context_length_exceeded');
  assert.equal(result.status, stream ? 200 : 400);
  assert.equal(result.sse, stream);
}

const contextMessage = "This model's maximum context length is 8192 tokens. However, you requested 9101 tokens.";
const contextEnvelope = JSON.stringify({ error: { message: contextMessage, code: 'context_length_exceeded' } });

for (const prefix of ['Bad Request: ', '400 Bad Request: ', '']) {
  test('R1 Chat and CLI recover a context envelope after ' + (prefix.trim() || 'no prefix'), async t => {
    const request = bridgeHarness(t);
    const text = prefix + contextEnvelope;
    const failure = describeProviderFailure(400, text);
    assert.equal(failure.classification?.code, context);
    assert.equal(failure.reason, contextMessage);
    const cli = classifyProviderFailure(text, 1);
    assert.equal(cli.code, context);
    assert.equal(cli.message, contextMessage);
    for (const stream of [false, true]) {
      const result = await request('chat', stream, 400, text);
      checkTyped(result, stream);
      assert.equal(result.error.message, contextMessage);
    }
  });
}

test('R1 the first diagnostic envelope wins over surrounding prose, data and later envelopes', () => {
  const body = '{"billing":false} [400] ' + JSON.stringify({
    message: 'Request too long.', type: 'invalid_request_error',
    details: [{ description: overflow }], metadata: { reason: 'quota' }
  }) + ' [provider_quota_exceeded] {"error":"Insufficient quota."}';
  const failure = describeProviderFailure(429, body);
  assert.equal(failure.classification.code, context);
  assert.equal(failure.reason, 'Request too long.');
  assert.equal(describeProviderFailure(429, 'Error: {"error":"Insufficient quota."} (id: 123)').classification.code, quota);
});

function settingsOutput(text, secrets, probe) {
  const failure = classifyProviderFailure(text, 1, secrets, probe);
  const { error } = providerErrorResponse('test', failure, secrets);
  return [failure.message, error.message, formatProviderError({ details: error }),
    formatProviderError({ details: error }, (_en, zh) => zh)].join('\n');
}

const dumpOptions = { apiKey: 'SyntheticVendorOnly+/?=LongCredential', authMode: 'custom', apiKeyHeaderName: 'X-Vendor' };
const partialKey = dumpOptions.apiKey.slice(0, 18);
const fullDump = JSON.stringify({ model: 'm', input: 'private-draft', headers: { 'X-Vendor': partialKey } });
for (const [name, text] of [
  ['truncated request body', 'Request body: {"model":"m","headers":{"X-Vendor":"' + partialKey],
  ['request body followed by a request ID', 'Request body: ' + fullDump + ' (request id: abc)'],
  ['headers followed by a request ID', 'headers=' + fullDump + ' (request id: abc)'],
  ['Python headers followed by a request ID', "headers={'X-Vendor': '" + partialKey + "'} (request id: abc)"],
  ['truncated Python request body', "Request body: {'model': 'm', 'input': 'private-draft', 'X-Vendor': '" + partialKey]
]) {
  test('R2 bridges and settings suppress ' + name, async t => {
    const request = bridgeHarness(t);
    const secrets = providerDiagnosticSecrets(dumpOptions);
    const leak = /Synthetic|VendorOnly|private-draft|X-Vendor|request id|request body|headers=/i;
    for (const status of [200, 400, 429]) {
      assert.doesNotMatch(settingsOutput('HTTP ' + status + ': ' + text, secrets), leak);
      for (const wireApi of apis) {
        for (const stream of [false, true]) {
          const result = await request(wireApi, stream, status, status === 200 ? { message: text } : text, dumpOptions);
          assert.doesNotMatch(result.text, leak);
          assert.doesNotMatch(settingsOutput(result.error.message, secrets, result.probe), leak);
          if (status === 429) assert.equal(result.probe.classification.code, rate);
        }
      }
    }
  });
}

test('R2 context recovery keeps prose after a balanced request while display stops before it', async t => {
  const request = bridgeHarness(t);
  const text = 'Failed. request={"id":"abc"} ' + overflow;
  assert.equal(classifyProviderFailure(text, 1).code, context);
  for (const status of [200, 400]) {
    for (const stream of [false, true]) {
      const result = await request('chat', stream, status, status === 200 ? { message: text } : text);
      checkTyped(result, stream);
      assert.equal(result.error.message, 'Failed.');
    }
  }
});

test('R3 field paths and inline arrays survive, while labeled and final arrays cannot supply evidence', async t => {
  const request = bridgeHarness(t);
  const path = 'Invalid messages[0]["content"]';
  assert.equal(describeProviderFailure(400, path).reason, path);
  const lead = 'Invalid option. Expected ["auto","none"]';
  for (const stream of [false, true]) {
    const result = await request('chat', stream, 200, { message: lead + ' {"billing":false} (trace)' });
    assert.equal(result.error.message, lead);
  }
  for (const suffix of [' ["quota", [0]]', ' params=["quota"] (trace)', ' headers=[{"billing":true']) {
    const failure = describeProviderFailure(429, path + '.' + suffix);
    assert.equal(failure.classification.code, rate);
    assert.equal(failure.reason, path + '.');
  }
});

test('R5 CLI status detection skips data and retains HTTP status after brackets or balanced objects', () => {
  for (const prefix of ['[2026-12-29 10:00:00] ', 'Failed. request={"status":402} ']) {
    const cli = classifyProviderFailure(prefix + 'HTTP 429: {"error":"Insufficient quota."}', 1);
    assert.equal(cli.code, quota);
    assert.equal(cli.message, 'Insufficient quota.');
    assert.equal(classifyProviderFailure(prefix + 'HTTP 429: Retry later.', 1).code, rate);
  }
  assert.notEqual(classifyProviderFailure('Failed. headers={"status":402}', 1).code, quota);
});

test('A1 bracketed status prefixes retain context and quota diagnostics', async t => {
  const request = bridgeHarness(t);
  for (const status of [400, 413, 422]) {
    for (const stream of [false, true]) {
      const message = '[400] ' + overflow;
      checkTyped(await request('chat', stream, status, { error: { message } }), stream);
      checkTyped(await request('chat', stream, status, message), stream);
    }
  }
  for (const prefix of ['[429] ', '[provider_x] ']) {
    assert.equal(describeProviderFailure(429, prefix + 'Insufficient quota.').classification.code, quota);
  }
  assert.equal(classifyProviderFailure('[429] Insufficient quota.', 1).code, quota);
});

test('A2 reason and description are evidence only at each diagnostic level', () => {
  for (const field of ['reason', 'description']) {
    for (const [value, expected] of [[overflow, context], ['Insufficient quota.', quota]]) {
      for (const detail of [{ [field]: value }, { error: { [field]: value } },
        { error: { details: [{ [field]: value }] } }]) {
        const failure = describeProviderFailure(429, JSON.stringify({ ...detail, message: 'Denied' }));
        assert.equal(failure.classification.code, expected);
        assert.equal(failure.reason, 'Denied');
      }
      const ignored = { error: { message: 'Too many requests.' }, metadata: { [field]: value } };
      assert.equal(describeProviderFailure(429, JSON.stringify(ignored)).classification.code, rate);
    }
  }
});

test('A3 a closed string value counts at the last character of the diagnostic prefix', () => {
  const start = '{"padding":"';
  for (const [code, expected] of [['context_length_exceeded', context], ['insufficient_quota', quota]]) {
    const end = '","error":{"code":"' + code + '"';
    const prefix = start + 'x'.repeat(scanLimit - start.length - end.length) + end;
    assert.equal(describeProviderFailure(429, prefix + ',"message":"Denied"}}').classification.code, expected);
    assert.equal(describeProviderFailure(429, prefix + '}}').classification.code, expected);
  }
});

test('A4 deep metadata beyond the nesting budget preserves earlier complete fields', () => {
  const text = '{"error":{"code":"context_length_exceeded"},"metadata":' +
    '['.repeat(80) + '"' + 'x'.repeat(scanLimit) + '"' + ']'.repeat(80) + '}';
  assert.equal(describeProviderFailure(429, text).classification.code, context);
});

test('A5 Chat HTTP 200 typed errors ignore a reflected marker credential in JSON and SSE', async t => {
  const request = bridgeHarness(t);
  for (const stream of [false, true]) {
    const result = await request('chat', stream, 200, { code: 'context_length_exceeded', message: 'Denied ' + markerKey },
      { apiKey: markerKey });
    checkTyped(result, stream);
    assert.ok(!result.text.includes(markerKey));
  }
});

test('A6 hiding one marker-shaped key preserves the next legitimate marker', () => {
  const message = markerKey + ' [codex_context_limit] Account quota exhausted.';
  assert.equal(describeProviderFailure(429, message, [markerKey]).classification.code, context);
  assert.equal(classifyProviderFailure(message, 1, [markerKey]).code, context);
});

test('B1 encoded and whitespace-split keys cannot supply quota or context evidence', async t => {
  const request = bridgeHarness(t);
  for (const apiKey of [markerKey, '[codex_context_limit]', 'Synthetic-billing-key', 'Synthetic-billing{key']) {
    for (const echo of [encodeURIComponent(apiKey), apiKey.slice(0, -6) + ' ' + apiKey.slice(-6), apiKey]) {
      const result = await request('responses', false, 429, { error: { message: 'Retry later ' + echo } }, { apiKey });
      assert.equal(result.probe.classification.code, rate);
      assert.equal(translateRawError(result.error.message).failureCode, rate);
      assert.ok(!result.text.includes(apiKey));
    }
  }
  assert.notEqual(classifyProviderFailure('Denied HTTP 402', 1, ['HTTP 402']).code, quota);
  for (const code of [quota, context]) {
    const failure = describeProviderFailure(429, 'Retry later ' + code, ['prefix-[' + code + ']']);
    assert.equal(failure.classification.code, rate);
    assert.ok(!failure.reason.includes(code));
  }
});

test('B2 brackets cannot turn a bare credential into a trusted marker', async t => {
  const request = bridgeHarness(t);
  const result = await request('chat', false, 400, markerKey + ' Denied', { apiKey: quota });
  assert.ok(!result.text.includes(quota));
  assert.equal(result.probe.classification, undefined);
});

test('B3 an independently classified error cannot re-emit a credential as a marker', async t => {
  const request = bridgeHarness(t);
  for (const [status, code] of [[402, quota], [429, rate]]) {
    for (const apiKey of [code, '[' + code + ']', 'prefix-' + code + '-suffix']) {
      const result = await request('anthropic', false, status, { error: { message: 'Denied.' } }, { apiKey });
      assert.ok(!result.text.includes(code));
      assert.notEqual(classifyProviderFailure('HTTP ' + status, 1, [apiKey], result.probe).code, code);
    }
  }
});

function base64Forms(value) {
  const padded = Buffer.from(value).toString('base64');
  const url = padded.replaceAll('+', '-').replaceAll('/', '_');
  return [...new Set([padded, url, padded.replace(/=+$/, ''), url.replace(/=+$/, '')])];
}

test('C1 every HTTP 200 protocol-error path masks full wire Authorization encodings', async t => {
  const request = bridgeHarness(t);
  for (const wireApi of apis) {
    for (const stream of [false, true]) {
      let copies;
      const result = await request(wireApi, stream, 200, headers => {
        const value = headers.get('authorization');
        assert.ok(value.startsWith('Bearer '));
        copies = base64Forms(value);
        return { message: 'Denied ' + copies.join(', ') };
      }, { apiKey: '~~???/Synthetic+', authMode: 'bearer' });
      assert.equal(copies.length, 4);
      assert.equal(result.sse, stream);
      assert.match(result.error.message, /\[redacted\]/);
      for (const copy of copies) assert.ok(!result.text.includes(copy));
    }
  }
});

test('ordinary single-word header names need punctuation and unknown markers have no authority', () => {
  const secrets = providerDiagnosticSecrets({ customHeaders: { Request: 'failed', Rate: 'limit', Retry: 'in' } });
  const prose = 'Request failed. Rate limit reached. Retry in 10 seconds.';
  assert.equal(sanitizeProviderMessage(prose, secrets), prose);
  assert.equal(sanitizeProviderMessage('Rate: limit, Retry="in"', secrets), 'Rate: [redacted], Retry="[redacted]"');
  const message = '[provider_unrecognized] [provider_rate_limited] Insufficient quota.';
  assert.equal(translateRawError(message).failureCode, rate);
  assert.equal(describeProviderFailure(429, message).classification.code, rate);
  assert.notEqual(translateRawError('[provider_quota_exceeded_unknown] Denied.').failureCode, quota);
});

test('D1 an auth header word inside tokens preserves context evidence but stays masked for display', async t => {
  const request = bridgeHarness(t);
  const options = { customHeaders: { 'X-Auth-Type': 'Token' } };
  for (const status of [200, 400, 413, 422, 429]) {
    for (const stream of [false, true]) {
      const source = status === 200 ? { message: overflow } : { error: { message: overflow } };
      const result = await request('chat', stream, status, source, options);
      if (status === 429) assert.equal(translateRawError(result.error.message).failureCode, context);
      else checkTyped(result, stream);
      assert.doesNotMatch(result.error.message, /token/i);
      assert.match(result.error.message, /\[redacted\]/);
    }
  }
  for (const key of ['quot', 'uota']) {
    const failure = describeProviderFailure(429, 'Insufficient quota.', [key]);
    assert.equal(failure.classification.code, quota);
    assert.ok(!failure.reason.includes(key));
  }
  assert.equal(describeProviderFailure(429, 'Retry later, quota.', ['quota']).classification.code, rate);
});

const prefixes = ['Invalid messages[0].content: ', '[2026-12-29 10:00:00] ', '[400] '];

test('D2 Chat keeps bracketed diagnostic prefixes and excludes trailing JSON evidence', async t => {
  const request = bridgeHarness(t);
  for (const prefix of prefixes) {
    for (const stream of [false, true]) {
      const result = await request('chat', stream, 200, { message: prefix + overflow });
      checkTyped(result, stream);
      assert.equal(result.error.message, prefix + overflow);
    }
    const lead = prefix + 'Retry later.';
    for (const suffix of [' metadata={"billing":true} (trace)', ' [{"message":"quota","detail":"} ]"}]']) {
      const failure = describeProviderFailure(429, lead + suffix);
      assert.equal(failure.classification.code, rate);
      assert.equal(failure.reason, lead);
    }
  }
  const quotaLead = 'Insufficient quota:';
  const failure = describeProviderFailure(429, quotaLead + ' request={"id":"xyz"}');
  assert.equal(failure.classification.code, quota);
  assert.equal(failure.reason, quotaLead);
});

test('D3 invalid custom header names fail each bridge request without failing launch or reaching upstream', async t => {
  const profile = normalizeProviderDraft({
    name: 'Fixture', baseUrl: 'https://provider.invalid/v1', models: ['test-model'], defaultModelId: 'test-model',
    customHeaders: { 'X Team': 'fixture-tenant' }
  });
  const upstream = t.mock.method(global, 'fetch', async () => Response.json({}));
  for (const wireApi of apis) {
    const prepared = await prepareProviderLaunch({
      wireApi, baseUrl: profile.baseUrl, modelId: profile.defaultModelId, customHeaders: profile.customHeaders, apiKey: 'Team'
    });
    try {
      for (const stream of [false, true]) {
        const response = await send(prepared.launch.baseUrl + '/responses', {
          method: 'POST', headers: { authorization: 'Bearer ' + prepared.launch.apiKey },
          body: JSON.stringify({ model: profile.defaultModelId, input: 'probe', stream })
        });
        assert.equal(response.status, 502);
        const { error } = await response.json();
        assert.equal(error.code, 'provider_bridge_failed');
        assert.ok(error.message);
        assert.doesNotMatch(error.message, /team|fixture-tenant/i);
      }
    } finally {
      await prepared.close();
    }
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test('D4 a known marker after an API key label only has authority when independent of credentials', async t => {
  const request = bridgeHarness(t);
  const marker = '[' + context + ']';
  const message = 'Invalid API key: ' + marker + ' Request too long.';
  for (const stream of [false, true]) {
    checkTyped(await request('chat', stream, 200, { message }, { apiKey: 'Synthetic-ordinary' }), stream);
    for (const apiKey of [marker, context, 'prefix-' + marker + '-suffix']) {
      const result = await request('chat', stream, 200, { message }, { apiKey });
      assert.equal(result.error.code, 'provider_upstream_error');
      assert.ok(!result.text.includes(context));
    }
  }
});

const requestPrefixes = ['Bad Request: [400] ', 'Request: [400] '];

test('E1 a request label followed by a status is part of the Chat diagnostic', async t => {
  const request = bridgeHarness(t);
  const message = requestPrefixes[0] + overflow;
  for (const status of [200, 400, 413, 422]) {
    for (const stream of [false, true]) {
      const result = await request('chat', stream, status, status === 200 ? { message } : { error: { message } });
      checkTyped(result, stream);
      assert.equal(result.error.message, message);
    }
  }
  for (const prefix of ['Request: [0] ', 'metadata=[2026-12-29 10:00:00] ', 'request={invalid} ']) {
    const result = describeProviderFailure(429, prefix + overflow);
    assert.equal(result.classification.code, context);
    assert.equal(result.reason, prefix === 'request={invalid} ' ? '' : prefix + overflow);
  }
});

test('E2 embedded JSON is never evidence and later diagnostic prose still counts', async t => {
  const request = bridgeHarness(t);
  const lead = 'Too many requests.';
  const array = JSON.stringify([{ message: 'escaped " } ]', nested: { code: markerKey } }]);
  for (const [tail, expected] of [
    ['{"billing":false} (request id: abc)', rate],
    ['{"billing":false} {"trace_id":"abc"}', rate],
    ['{"context_length_exceeded":false} (request id: abc)', rate],
    ['metadata=' + array + ' ' + overflow + ' {"billing":false}', context],
    ['request={"id":"abc"} ' + array + ' Insufficient quota.', quota]
  ]) {
    for (const wireApi of apis) {
      const result = await request(wireApi, false, 429, lead + ' ' + tail);
      assert.equal(result.probe.classification.code, expected);
      assert.equal(result.error.message, '[' + expected + '] ' + lead);
    }
  }
  for (const prefix of ['HTTP 429', ...requestPrefixes.map(value => value.trim())]) {
    const result = describeProviderFailure(429, prefix + ' {"billing":false} ' + overflow + ' {"trace_id":"abc"}');
    assert.equal(result.classification.code, context);
    assert.equal(result.reason, prefix);
  }
  const maximum = 'Maximum context length is 8192 tokens.';
  const requested = 'You requested 9101 tokens.';
  assert.equal(describeProviderFailure(429, maximum + ' {"id":1} ' + requested, ['requested']).classification.code, context);
  assert.equal(describeProviderFailure(429, maximum + ' ' + JSON.stringify({ echo: requested })).classification.code, rate);
});

test('E3 long mixed credentials adjoining prose cannot supply diagnostic words', () => {
  for (const apiKey of ['Synthetic-billing-secret', 'Synthetic billing secret', 'Synthetic-context_length_exceeded-secret']) {
    for (const echo of ['a' + apiKey, apiKey + 'z', 'a' + apiKey + 'z']) {
      const result = describeProviderFailure(429, 'Retry later. ' + echo, [apiKey]);
      assert.equal(result.classification.code, rate);
      assert.ok(!result.reason.includes(apiKey));
    }
  }
});

test('F1 truncated request and metadata echoes cannot disclose document text or partial keys', async t => {
  const request = bridgeHarness(t);
  const options = { apiKey: 'Synthetic-credential-longer-than-the-echo', authMode: 'custom', apiKeyHeaderName: 'X-Vendor' };
  const secrets = providerDiagnosticSecrets(options);
  const lead = 'Retry later.';
  const echo = '{"input":"private-draft","billing":false,"headers":{"X-Vendor":"' + options.apiKey.slice(0, 18);
  for (const tail of ['request=' + echo, 'METADATA : [' + echo, 'request={malformed ' + echo]) {
    const message = lead + ' ' + tail;
    for (const wireApi of apis) {
      const result = await request(wireApi, false, 429, message, options);
      assert.doesNotMatch(result.text, /private-draft|Synthetic-cred|X-Vendor/);
      assert.equal(result.probe.classification.code, rate);
      assert.equal(result.probe.reason, lead);
      assert.equal(classifyProviderFailure('HTTP 429', 1, secrets, result.probe).message, lead);
    }
    const cli = classifyProviderFailure('HTTP 429: ' + JSON.stringify({ error: { message } }), 1, secrets);
    assert.equal(cli.code, rate);
    assert.equal(cli.message, lead);
  }
});

const inlineProse = [
  'Invalid messages[0]["content"]: expected a string, got null.',
  'Invalid option. Expected ["auto","none"], got "maybe".'
];

test('F2 inline examples and field paths survive while trailing JSON stays outside the reason', () => {
  for (const message of inlineProse) {
    for (const source of [message, JSON.stringify({ error: { message } })]) {
      assert.equal(describeProviderFailure(400, source).reason, message);
    }
    for (const suffix of [' ["quota"].  ', ' {"billing":false}!']) {
      const result = describeProviderFailure(429, message + suffix);
      assert.equal(result.reason, message);
      assert.equal(result.classification.code, rate);
    }
  }
  for (const [example, expected, visible] of [['["quota"]', quota], ['["context_length_exceeded"]', context],
    ['[{"billing":false}]', rate, 'Invalid option']]) {
    const message = 'Invalid option ' + example + ' in the request.';
    const result = describeProviderFailure(429, message);
    assert.equal(result.reason, visible ?? message);
    assert.equal(result.classification.code, expected);
  }
});

function generator(seed) {
  return limit => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
}

function generatedEnvelope(kind, lead, echo) {
  const message = lead + ' ' + echo;
  switch (kind) {
    case 0: return message;
    case 1: return { message };
    case 2: return { error: { type: 'invalid_request_error', message } };
    case 3: return { type: 'error', error: { type: 'api_error', message } };
    case 4: return { error: { message: echo, details: [{ reason: lead }] } };
    case 5: return '[400] ' + message;
    default: {
      const size = [256 * 1024 - 1, 256 * 1024 + 1, scanLimit - 1, scanLimit + 1][kind - 6];
      const body = { error: { message }, padding: '' };
      body.padding = 'x'.repeat(size - JSON.stringify(body).length);
      return body;
    }
  }
}

function echoForms(key) {
  const middle = Math.floor(key.length / 2);
  const split = separator => key.slice(0, middle) + separator + key.slice(middle);
  const padded = Buffer.from(key).toString('base64');
  const url = padded.replaceAll('+', '-').replaceAll('/', '_');
  const changed = key === key.toLowerCase() ? key.toUpperCase() : key.toLowerCase();
  return [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1), padded, url,
    padded.replace(/=+$/, ''), url.replace(/=+$/, ''), split(' '), changed,
    'X-Vendor: " ' + key + ' "', 'tenant=' + encodeURIComponent(key),
    JSON.stringify({ 'X-Vendor': [' ' + key.toLowerCase() + ' '] }), split('\n')];
}

test('seeded provider error matrix covers 600 real bridge exchanges', async t => {
  const request = bridgeHarness(t);
  const random = generator(0x285f12);
  const token = length => Array.from({ length }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[random(36)]).join('');
  const shapes = [() => token(18) + '+?/=', () => 'Z' + token(2), () => token(4), () => markerKey,
    () => token(5) + ' ' + token(7), () => token(5) + '"' + token(6)];
  let count = 0;
  for (const [shape, makeKey] of shapes.entries()) {
    for (let index = 0; index < 13; index++) {
      const apiKey = makeKey();
      const status = [200, 400, 413, 422, 429, 429][(index + shape) % 6];
      const expected = status !== 429 || index === 12 ? context
        : (index + shape) % 6 === 4 || apiKey === markerKey ? rate : quota;
      const lead = expected === context ? overflow : expected === quota ? 'Insufficient quota.' : 'Too many requests.';
      // I3 allows unlabeled short values only as exact tokens. Supply the
      // actual header label for their case-changed and wrapped variants.
      const copy = echoForms(apiKey)[index];
      const echo = apiKey.length === 3 && [7, 8, 12].includes(index) ? 'X-Vendor: ' + copy : copy;
      const kind = index < 10 ? index : random(6);
      const source = status === 200 ? { message: lead + ' ' + echo } : generatedEnvelope(kind, lead, echo);
      const options = { apiKey, authMode: 'custom', apiKeyHeaderName: 'X-Vendor', queryParams: { tenant: apiKey } };
      const forbidden = [apiKey, encodeURIComponent(apiKey), new URLSearchParams({ q: apiKey }).toString().slice(2),
        JSON.stringify(apiKey).slice(1, -1), ...base64Forms(apiKey)];
      for (const wireApi of apis) {
        for (const stream of [false, true]) {
          const label = [shape, index, kind, status, wireApi, stream].join('/');
          const result = await request(wireApi, stream, status, source, options);
          const output = (result.text + '\n' + result.error.message).toLowerCase().replace(/\s/g, '');
          for (const variant of forbidden) {
            assert.ok(!output.includes(variant.toLowerCase().replace(/\s/g, '')), label + ' reflected a credential');
          }
          if (status !== 200) assert.equal(result.probe?.classification?.code, expected, label);
          if (wireApi === 'chat' && expected === context && status !== 429) checkTyped(result, stream);
          else assert.equal(translateRawError(result.error.message).failureCode, expected, label);
          count++;
        }
      }
    }
  }
  for (const [name, word] of [['X-Auth-Type', 'Token'], ['X-Auth-Scheme', 'Bearer'],
    ['X-Session-Mode', 'Basic'], ['X-Auth-Kind', 'Key']]) {
    for (const prefix of prefixes) {
      for (const expected of [context, quota]) {
        const status = expected === quota ? 429 : [200, 400, 413, 422][random(4)];
        const wireApi = status === 200 ? 'chat' : apis[random(apis.length)];
        const message = prefix + word + '. ' + (expected === context ? overflow : 'Insufficient quota.');
        for (const stream of [false, true]) {
          const result = await request(wireApi, stream, status, status === 200 ? { message } : message,
            { customHeaders: { [name]: word } });
          if (wireApi === 'chat' && expected === context) checkTyped(result, stream);
          else assert.equal(translateRawError(result.error.message).failureCode, expected);
          if (status !== 200) assert.equal(result.probe.classification.code, expected);
          assert.ok(!result.error.message.includes(word));
          count++;
        }
      }
    }
  }
  for (const prefix of requestPrefixes) {
    for (const [prose, expected] of [['Retry later.', rate], [overflow, context], ['Insufficient quota.', quota]]) {
      const apiKey = token(8) + '-billing-' + token(8);
      const lead = prefix + 'Received x' + apiKey + 'y.';
      const message = lead + ' {"context_length_exceeded":false} ' + prose
        + ' {"billing":false} {"trace_id":"' + token(6) + '"}';
      for (const wireApi of apis) {
        for (const stream of [false, true]) {
          const result = await request(wireApi, stream, 429, message, { apiKey });
          assert.equal(result.probe.classification.code, expected);
          assert.equal(translateRawError(result.error.message).failureCode, expected);
          assert.equal(result.probe.reason, lead.replace(apiKey, '[redacted]'));
          assert.ok(!result.text.includes(apiKey));
          count++;
        }
      }
    }
  }
  for (const prose of inlineProse) {
    for (const label of ['request=', 'metadata: ']) {
      const apiKey = token(32);
      const prefix = apiKey.slice(0, 18);
      const message = prose + ' ' + label + '{"document":"fixture-draft","headers":{"X-Vendor":"' + prefix;
      for (const status of [200, 429]) {
        for (const wireApi of apis) {
          for (const stream of [false, true]) {
            const result = await request(wireApi, stream, status, status === 200 ? { message } : { error: { message } },
              { apiKey, authMode: 'custom', apiKeyHeaderName: 'X-Vendor' });
            assert.ok(!result.text.includes(prefix));
            assert.doesNotMatch(result.text, /fixture-draft|X-Vendor/);
            assert.equal(result.error.message, (status === 429 ? '[' + rate + '] ' : '') + prose);
            count++;
          }
        }
      }
    }
  }
  assert.equal(count, 600);
});

test('seeded diagnostic fragments keep envelope evidence and exclude object contents across bridges and settings', async t => {
  const request = bridgeHarness(t);
  const random = generator(0x285f13);
  const token = () => Array.from({ length: 20 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[random(36)]).join('');
  const labels = ['', 'request body: ', 'headers=', 'payload = ', 'params:', 'vendor info: '];
  const statusPrefixes = ['Error: ', '[400] ', 'Bad Request: ', '400 Bad Request: '];
  for (const [index, label] of labels.entries()) {
    const apiKey = token() + '+?/="';
    const options = { apiKey, authMode: 'custom', apiKeyHeaderName: 'X-Vendor' };
    const secrets = providerDiagnosticSecrets(options);
    const variants = echoForms(apiKey);
    const echo = () => variants[random(variants.length)];
    const document = 'draft-' + token();
    const dump = JSON.stringify({ billing: false, context_length_exceeded: false, document,
      headers: { 'X-Vendor': echo() }, note: 'escaped " } ]', trace: markerKey });
    const lead = inlineProse[index % inlineProse.length];
    const prefix = statusPrefixes[index % statusPrefixes.length];
    const envelope = JSON.stringify({ error: { message: lead + ' ' + echo(), error_code: 'context_length_exceeded' } });
    const forbidden = [document, apiKey.slice(0, 12), ...variants, ...base64Forms(apiKey), encodeURI(apiKey),
      new URLSearchParams({ q: apiKey }).toString().slice(2), JSON.stringify(apiKey).slice(1, -1).replaceAll('/', '\\/')];
    const check = value => {
      const output = value.toLowerCase().replace(/\s/g, '');
      for (const variant of forbidden) assert.ok(!output.includes(variant.toLowerCase().replace(/\s/g, '')));
    };
    for (const [message, expected] of [
      [prefix + envelope + ' (request id: abc)', context],
      [lead + ' ' + label + dump, rate],
      [lead + ' ' + label + dump + ' (request id: abc)', rate],
      [lead + ' ' + label + dump.slice(0, -2) + ' ' + overflow, rate],
      [lead + ' ' + label + '{bad: ' + document + ', billing: false} ' + overflow, context],
      [lead + ' ' + label + dump + ' Insufficient quota.', quota],
      [lead + ' ' + (label || 'headers=') + '[' + dump + ', "quota"] (trace)', rate]
    ]) {
      const cli = classifyProviderFailure('HTTP 429: ' + message, 1, secrets);
      assert.equal(cli.code, expected);
      check(settingsOutput('HTTP 429: ' + message, secrets));
      for (const wireApi of apis) {
        for (const status of [200, 429]) {
          for (const stream of [false, true]) {
            const result = await request(wireApi, stream, status, status === 200 ? { message } : message, options);
            check(result.text + '\n' + result.error.message);
            check(settingsOutput(result.error.message, secrets, result.probe));
            assert.ok(result.error.message.includes(lead));
            if (status === 429) {
              assert.equal(result.probe.classification.code, expected);
              assert.equal(translateRawError(result.error.message).failureCode, expected);
            } else if (wireApi === 'chat' && expected === context) checkTyped(result, stream);
          }
        }
      }
    }
  }
});
