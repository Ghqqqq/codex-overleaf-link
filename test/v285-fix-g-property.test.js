'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareProviderLaunch } = require('../native-host/src/codexProviderLaunch');
const { describeProviderFailure } = require('../native-host/src/providerHttp');
const { providerDiagnosticSecrets, sanitizeProviderMessage } = require('../native-host/src/providerRedaction');
const { classifyProviderFailure } = require('../native-host/src/codexProviderTest');
const { translateRawError } = require('../extension/src/shared/agentTranscript');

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

test('seeded provider error matrix covers 468 real bridge exchanges', async t => {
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
  assert.equal(count, 468);
});
