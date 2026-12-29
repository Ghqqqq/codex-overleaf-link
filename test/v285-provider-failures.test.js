'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { translateRawError } = require('../extension/src/shared/agentTranscript');
const { prepareProviderLaunch } = require('../native-host/src/codexProviderLaunch');
const { classifyProviderFailure } = require('../native-host/src/codexProviderTest');
const { fetchProvider, readProviderText } = require('../native-host/src/providerHttp');
const { providerDiagnosticSecrets, sanitizeProviderMessage } = require('../native-host/src/providerRedaction');
const { handleProviderRequest, providerErrorResponse } = require('../native-host/src/providerRuntime');

const draft = {
  name: 'Test endpoint', baseUrl: 'https://provider.invalid/v1',
  defaultModelId: 'test-model', models: ['test-model']
};

function isolatedStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-failure-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return { CODEX_OVERLEAF_PROVIDER_STORE_DIR: root };
}

test('provider probes distinguish payment, quota and credit errors from throttling and denied access', () => {
  for (const text of [
    'unexpected status 402 Payment Required',
    'HTTP 429 Too Many Requests: {"error":{"code":"insufficient_quota","message":"Account disabled"}}',
    'HTTP 403 Forbidden: credit balance is too low',
    'HTTP 429: usage_limit_reached'
  ]) {
    assert.equal(classifyProviderFailure(text, 1).code, 'provider_quota_exceeded', text);
  }
  const throttled = classifyProviderFailure('HTTP 429: load balancer explanation of rate limit, retry in 402 seconds', 1);
  assert.equal(throttled.code, 'provider_rate_limited');
  assert.match(throttled.message, /402 seconds/);
  assert.equal(classifyProviderFailure('HTTP 403 Forbidden: model access denied', 1).code, 'provider_auth_rejected');
});

test('ordinary runs carry a quota marker through the bridge without changing the HTTP error envelope', async t => {
  const send = global.fetch;
  t.mock.method(global, 'fetch', async () => Response.json({
    error: { type: 'insufficient_balance', message: 'Suspended account for synthetic-secret' }
  }, { status: 403 }));
  const prepared = await prepareProviderLaunch({
    wireApi: 'chat', baseUrl: draft.baseUrl, modelId: draft.defaultModelId, apiKey: 'synthetic-secret'
  });
  t.after(() => prepared.close());
  const response = await send(prepared.launch.baseUrl + '/responses', {
    method: 'POST', headers: { authorization: 'Bearer ' + prepared.launch.apiKey },
    body: JSON.stringify({ model: draft.defaultModelId, input: 'probe' })
  });
  assert.equal(response.status, 403);
  const { error } = await response.json();
  assert.equal(error.code, 'provider_upstream_error');
  assert.match(error.message, /Suspended account/);
  assert.doesNotMatch(error.message, /synthetic-secret/);
  assert.equal(translateRawError(error.message).failureCode, 'provider_quota_exceeded');
});

test('unknown provider failures keep a bounded, redacted diagnostic in the existing RPC envelope', () => {
  const failure = classifyProviderFailure('CLI startup\nERROR: unexpected status 503: ' + JSON.stringify({
    error: { message: 'Shard offline. Authorization: Basic basic-secret, Bearer bearer-secret, ' +
      'api_key=key-secret, sk-proj-testonly123456, "token":"token-secret" ' + 'x'.repeat(400) },
    request: 'do not echo the request'
  }), 1);
  const result = providerErrorResponse('probe', failure);
  assert.equal(result.id, 'probe');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'provider_response_invalid');
  assert.match(result.error.message, /^\[provider_response_invalid\] .*Shard offline/);
  assert.match(result.error.message, /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(result), /-secret|testonly|echo the request|CLI startup/);
  assert.ok(result.error.message.length <= '[provider_response_invalid] '.length + 300);

  const wrapped = classifyProviderFailure('HTTP 401 refused Authorization: Bearer\n"wrapped secret"', 1);
  assert.match(wrapped.message, /refused/);
  assert.doesNotMatch(wrapped.message, /wrapped|secret/);
});

test('provider save retains the specific validation reason without copying credentials', async t => {
  const env = isolatedStore(t);
  const result = await handleProviderRequest({
    id: 'save', method: 'codex.providers.upsert',
    params: { draft: { ...draft, customHeaders: { Authorization: 'Bearer synthetic-secret' } } }
  }, env);
  assert.equal(result.error.code, 'provider_configuration_invalid');
  assert.match(result.error.message, /custom headers.*credentials/i);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret/);

  const invalidModel = await handleProviderRequest({
    id: 'save', method: 'codex.providers.upsert',
    params: {
      draft: { ...draft, models: ['test-fixture!'] },
      secretMutation: { kind: 'replace', value: 'test-fixture' }
    }
  }, env);
  assert.equal(invalidModel.error.code, 'provider_model_not_configured');
  assert.match(invalidModel.error.message, /unsupported/i);
  assert.doesNotMatch(JSON.stringify(invalidModel), /test-fixture/);
});

function probeEnvironment(t) {
  const env = isolatedStore(t);
  const root = env.CODEX_OVERLEAF_PROVIDER_STORE_DIR;
  const command = path.join(root, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const script = path.join(root, 'probe.cjs');
  fs.writeFileSync(script, `
    if (process.env.TEST_CLI_ERROR) {
      console.error(process.env.TEST_CLI_ERROR);
      process.exit(1);
    }
    const config = require('node:fs').readFileSync(process.env.CODEX_HOME + '/config.toml', 'utf8');
    const url = JSON.parse(config.split('\\n').find(line => line.includes('.base_url=')).split('=')[1]);
    fetch(url + '/responses', {
      method: 'POST', headers: { authorization: 'Bearer ' + process.env.CODEX_OVERLEAF_PROVIDER_API_KEY },
      body: JSON.stringify({ model: 'test-model', input: 'probe' })
    }).then(async response => {
      await response.text();
      console.error('unexpected status ' + response.status);
      process.exitCode = 1;
    });
  `);
  fs.writeFileSync(command, process.platform === 'win32'
    ? '@"%TEST_NODE%" "%TEST_SCRIPT%"\r\n'
    : `#!${process.execPath}\nrequire(${JSON.stringify(script)});\n`, { mode: 0o755 });
  return { ...process.env, ...env, CODEX_OVERLEAF_CODEX_PATH: command,
    TEST_NODE: process.execPath, TEST_SCRIPT: script, TEST_CLI_ERROR: '' };
}

test('a provider test retains the upstream code and reason when the CLI reports only the HTTP status', async t => {
  const upstream = t.mock.method(global, 'fetch', async () => Response.json({
    error: { code: 'insufficient_quota', message: 'Workspace suspended for synthetic-secret, Bearer demo-token' }
  }, { status: 429 }));
  const result = await handleProviderRequest({
    id: 'test', method: 'codex.providers.test',
    params: { draft, operationId: 'probe', secretMutation: { kind: 'replace', value: 'synthetic-secret' } }
  }, probeEnvironment(t));
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(result.error.code, 'provider_quota_exceeded');
  assert.match(result.error.message, /Workspace suspended/);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret|demo-token/);
});

const send = global.fetch;

async function bridgeFailure(options, status) {
  return JSON.parse(await bridgeText(options, status)).error;
}

async function bridgeText(options, status, request = {}, route = '/responses') {
  const prepared = await prepareProviderLaunch({
    wireApi: 'responses', baseUrl: draft.baseUrl, modelId: draft.defaultModelId, ...options
  });
  try {
    const response = await send(prepared.launch.baseUrl + route, {
      method: 'POST', headers: { authorization: 'Bearer ' + prepared.launch.apiKey },
      body: JSON.stringify({ model: draft.defaultModelId, input: 'probe', ...request })
    });
    assert.equal(response.status, status);
    return await response.text();
  } finally {
    await prepared.close();
  }
}

for (const wireApi of ['responses', 'chat', 'anthropic']) {
  test(wireApi + ' redacts normalized and folded wire credentials', async t => {
    const upstream = t.mock.method(global, 'fetch', async (_url, { headers }) => Response.json({
      error: { message: 'Payment required for ' + headers.get('X-Vendor-Auth') + ', X-Vendor-Auth: known-\nmarker' }
    }, { status: 402 }));
    const error = await bridgeFailure({
      wireApi, apiKey: 'known-marker ', authMode: 'custom', apiKeyHeaderName: 'X-Vendor-Auth'
    }, 402);
    assert.equal(upstream.mock.calls[0].arguments[1].headers.get('X-Vendor-Auth'), 'known-marker');
    assert.match(error.message, /Payment required/);
    assert.doesNotMatch(error.message, /known-|marker/);
  });
}

test('a stored key stays private when Headers trims its trailing space', async t => {
  const env = probeEnvironment(t);
  const saved = await handleProviderRequest({
    id: 'save', method: 'codex.providers.upsert',
    params: { draft, secretMutation: { kind: 'replace', value: 'known-marker ' } }
  }, env);
  assert.equal(saved.ok, true);
  t.mock.method(global, 'fetch', async () => Response.json({
    error: { message: 'Payment required for known-marker' }
  }, { status: 402 }));
  const result = await handleProviderRequest({
    id: 'probe', method: 'codex.providers.test',
    params: { draft, operationId: 'saved', profileId: saved.result.savedProviderId,
      expectedRevision: 1, secretMutation: { kind: 'unchanged' } }
  }, env);
  assert.equal(result.error.code, 'provider_quota_exceeded');
  assert.match(result.error.message, /Payment required/);
  assert.doesNotMatch(result.error.message, /known-marker/);
});

test('authorization parsing preserves the a294c48 bearer redaction through CLI and RPC', () => {
  const input = 'Authorization: invalid Bearer sample-marker';
  const baseline = 'Authorization: invalid Bearer [redacted]';
  const failure = classifyProviderFailure(input, 1);
  const rpc = providerErrorResponse('test', failure);
  // Additional masking of the invalid authorization scheme is allowed.
  assert.equal(sanitizeProviderMessage(input), sanitizeProviderMessage(baseline));
  assert.doesNotMatch(failure.message + rpc.error.message, /sample-marker/);
  assert.match(rpc.error.message, /\[redacted\]/);
});

const custom = { customHeaders: { 'X-Auth': 'header-marker' }, queryParams: { auth: 'query-marker' } };
const reflected = 'Account disabled for header-marker, query-marker, https://example.invalid/?auth=url-marker&other=extra-marker';

test('reflected header and query values stay out of bridge and RPC diagnostics', async t => {
  const upstream = t.mock.method(global, 'fetch', async () => Response.json({
    error: { message: reflected }
  }, { status: 402 }));
  const env = probeEnvironment(t);
  const bridge = await bridgeFailure(custom, 402);
  const rpc = await handleProviderRequest({
    id: 'probe', method: 'codex.providers.test', params: { draft: { ...draft, ...custom }, operationId: 'custom' }
  }, env);
  assert.equal(upstream.mock.callCount(), 2);
  assert.equal(rpc.error.code, 'provider_quota_exceeded');
  upstream.mock.mockImplementation(async () => Response.json({ error: { message: reflected } }, { status: 403 }));
  const forbidden = await bridgeFailure(custom, 403);
  for (const error of [bridge, rpc.error, forbidden]) {
    assert.match(error.message, /Account disabled/);
    assert.doesNotMatch(error.message, /-marker/);
  }
  const invalid = await handleProviderRequest({
    id: 'save', method: 'codex.providers.upsert',
    params: { draft: { ...draft, models: ['header-marker!query-marker'],
      customHeaders: JSON.stringify(custom.customHeaders), queryParams: JSON.stringify(custom.queryParams) } }
  }, env);
  assert.equal(invalid.error.code, 'provider_model_not_configured');
  assert.doesNotMatch(invalid.error.message, /-marker/);
});

test('the CLI fallback redacts configured headers and reflected query parameters without an HTTP response', async t => {
  const result = await handleProviderRequest({
    id: 'probe', method: 'codex.providers.test', params: { draft: { ...draft, ...custom }, operationId: 'cli' }
  }, { ...probeEnvironment(t), TEST_CLI_ERROR: reflected });
  assert.match(result.error.message, /Account disabled/);
  assert.doesNotMatch(result.error.message, /-marker/);
});

async function checkReflection(t, { apiKey, ...profile }, echo, leak) {
  const body = { error: { message: 'Account disabled. ' + echo } };
  const upstream = t.mock.method(global, 'fetch', async () => Response.json(body, { status: 402 }));
  const env = probeEnvironment(t);
  const request = {
    id: 'probe', method: 'codex.providers.test',
    params: { draft: { ...draft, ...profile }, operationId: 'reflection',
      secretMutation: apiKey && { kind: 'replace', value: apiKey } }
  };
  const rpc = await handleProviderRequest(request, env);
  const cli = await handleProviderRequest(request, { ...env, TEST_CLI_ERROR: 'HTTP 402: ' + JSON.stringify(body) });
  assert.equal(rpc.error.code, 'provider_quota_exceeded');
  assert.equal(cli.error.code, 'provider_quota_exceeded');
  assert.equal(upstream.mock.callCount(), 1);
  const headers = upstream.mock.calls[0].arguments[1].headers;
  for (const [name, value] of Object.entries(profile.customHeaders || {})) assert.equal(headers.get(name), value);
  if (apiKey) assert.equal(headers.get(profile.apiKeyHeaderName), apiKey);

  // Non-quota errors reach each bridge's own display sanitizer.
  upstream.mock.mockImplementation(async () => Response.json(body, { status: 400 }));
  const errors = [rpc.error, cli.error];
  for (const wireApi of ['responses', 'chat', 'anthropic']) {
    errors.push(await bridgeFailure({ ...profile, apiKey, wireApi }, 400));
  }
  for (const { message } of errors) {
    assert.match(message, /Account disabled/);
    assert.doesNotMatch(message, leak);
  }
}

test('short authentication headers stay out of RPC, CLI and bridge diagnostics', async t => {
  await checkReflection(t, { customHeaders: { 'X-Auth': 'q7M4x' } }, 'X-Auth: q7M4x', /q7M4x/);
  const invalid = await handleProviderRequest({
    id: 'save', method: 'codex.providers.upsert',
    params: { draft: { ...draft, models: ['q7M4x!'], apiKeyHeaderName: 'X-Vendor', customHeaders: { 'x-vendor': 'q7M4x' } } }
  }, isolatedStore(t));
  assert.equal(invalid.error.code, 'provider_model_not_configured');
  assert.doesNotMatch(invalid.error.message, /q7M4x/);
});

const vendorAuth = { authMode: 'custom', apiKeyHeaderName: 'X-Vendor-Auth' };

test('folded short keys and authentication headers are redacted before whitespace normalization', async t => {
  await checkReflection(t, { ...vendorAuth, apiKey: 'q7M4x', customHeaders: { 'X-Session': 'r8Y5' } },
    'q7M\n4x and r8 Y5', /q7M|4x|r8|Y5/);
});

test('encoded credential reflections stay out of RPC, CLI and bridge diagnostics', async t => {
  await checkReflection(t, { ...vendorAuth, apiKey: 'unit+demo/AB==' },
    'https://example.invalid/unit%2Bdemo%2FAB%3D%3D and "unit+demo\\/AB=="', /unit|demo|AB/);
  const secrets = providerDiagnosticSecrets({ customHeaders: { 'X-Auth': 'ab+ cd"/' } });
  for (const echo of ['ab%2B%20cd%22%2F', 'ab+%20cd%22/', 'ab%2B+cd%22%2F', 'ab+ cd\\"/', 'YWIrIGNkIi8=']) {
    assert.equal(sanitizeProviderMessage(echo, secrets), '[redacted]', echo);
  }
});

for (const status of [403, 429]) {
  test('HTTP ' + status + ' uses nested quota evidence without displaying diagnostic metadata', async t => {
    const body = { error: { message: 'Account disabled', details: [{ reason: 'INSUFFICIENT_QUOTA' }] } };
    t.mock.method(global, 'fetch', async () => Response.json(body, { status }));
    const bridge = await bridgeFailure({}, status);
    const failure = classifyProviderFailure('HTTP ' + status + ': ' + JSON.stringify(body), 1);
    assert.equal(failure.code, 'provider_quota_exceeded');
    assert.equal(translateRawError(bridge.message).failureCode, 'provider_quota_exceeded');
    for (const { message } of [bridge, failure]) {
      assert.match(message, /Account disabled/);
      assert.doesNotMatch(message, /INSUFFICIENT_QUOTA/);
    }
  });
}

test('an Unlimited plan name does not override a credential rejection', () => {
  assert.equal(classifyProviderFailure('HTTP 403 Invalid API key for this plan (Unlimited)', 1).code,
    'provider_auth_rejected');
});

test('per-minute throttling on a named plan stays distinct from plan exhaustion', () => {
  assert.equal(classifyProviderFailure('HTTP 429 Too many requests for plan Pro. Rate limit 5 requests/minute.', 1).code,
    'provider_rate_limited');
  for (const cause of ['plan limit reached', 'balance is too low', 'payment required', 'exceeded your current quota']) {
    assert.equal(classifyProviderFailure('HTTP 429 ' + cause, 1).code, 'provider_quota_exceeded');
  }
});

test('RESOURCE_EXHAUSTED with explicit throttling leaves the HTTP 429 body intact', async t => {
  const message = 'Too many requests. Rate limit 5 requests/minute. Retry in 60 seconds.';
  const body = ' \n' + JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message } }, null, 2) + '\r\n';
  t.mock.method(global, 'fetch', async () => new Response(body, { status: 429 }));
  assert.equal(classifyProviderFailure('HTTP 429: ' + body, 1).code, 'provider_rate_limited');
  const response = await fetchProvider(draft.baseUrl, {}, { connectionTest: {} });
  assert.equal(await readProviderText(response), body);
  for (const wireApi of ['responses', 'chat', 'anthropic']) {
    assert.equal((await bridgeFailure({ wireApi }, 429)).message, '[provider_rate_limited] ' + message);
  }
  const rpc = await handleProviderRequest({
    id: 'probe', method: 'codex.providers.test', params: { draft, operationId: 'throttle' }
  }, probeEnvironment(t));
  assert.equal(rpc.error.code, 'provider_rate_limited');
  assert.equal(classifyProviderFailure('HTTP 429: plan exhausted', 1).code, 'provider_quota_exceeded');
});

test('a padded quota error preserves its specific reason within the byte budget', async t => {
  t.mock.method(global, 'fetch', async () => Response.json({
    error: { message: 'Account disabled', code: 'insufficient_quota' }, padding: 'x'.repeat(65536)
  }, { status: 429 }));
  const error = await bridgeFailure({}, 429);
  assert.equal(translateRawError(error.message).failureCode, 'provider_quota_exceeded');
  assert.match(error.message, /Account disabled/);
  assert.doesNotMatch(error.message, /padding/);
});

test('a multibyte error beyond the diagnostic byte budget reports its size without a body fragment', async t => {
  t.mock.method(global, 'fetch', async () => Response.json({
    error: { message: 'private-marker' }, padding: '測'.repeat(96 * 1024)
  }, { status: 402 }));
  const error = await bridgeFailure({}, 402);
  assert.match(error.message, /oversized|too large|size limit/i);
  assert.doesNotMatch(error.message, /marker|測/);
});

const ordinaryOptions = { queryParams: { lang: 'en', v: '1' }, customHeaders: { lang: 'en', v: '1' } };
const contextError = 'Maximum context length is 8192 tokens. You requested 9101 tokens.';
const padding = 'x'.repeat(256 * 1024);

test('short settings cannot corrupt diagnostics or hide credential labels', () => {
  const secrets = providerDiagnosticSecrets({
    queryParams: { lang: 'en', v: '1', extra: 'ar', tag: 'query-marker' },
    customHeaders: { 'X-Region': 'en', 'X-Client': 'two words', 'X-Label': 'header-marker' }
  });
  const text = 'Denied: token=sample-marker, Bearer demo-001, Authorization: Basic other-marker';
  const safe = sanitizeProviderMessage(text, secrets);
  assert.match(safe, /^Denied: token=\[redacted\], Bearer \[redacted\]/);
  assert.doesNotMatch(safe, /sample-marker|demo-001|other-marker/);
  assert.equal(sanitizeProviderMessage('lang=en v=1', secrets), 'lang=[redacted] v=[redacted]');
  const plain = 'en, 1, 8191 tokens, two words, prefix-query-marker and header-marker_suffix, query- marker';
  assert.equal(sanitizeProviderMessage(plain, secrets), plain);
  assert.doesNotMatch(sanitizeProviderMessage('query-marker and header-marker', secrets), /-marker/);
  const auth = providerDiagnosticSecrets({ apiKey: 'short-key ', apiKeyHeaderName: 'X-Vendor' },
    new Headers({ 'X-Vendor': 'Basic vendor-marker ' }));
  assert.equal(sanitizeProviderMessage('short- key', auth), '[redacted]');
  assert.equal(sanitizeProviderMessage('q7 M', ['q7M']), 'q7 M');
  assert.doesNotMatch(sanitizeProviderMessage('short-key vendor-\nmarker', auth), /short|vendor|marker/);
});

test('non-quota recovery inputs and successful bodies match the original UTF-8 bytes', async t => {
  let reply;
  t.mock.method(global, 'fetch', async () => reply);
  for (const [status, error] of [
    [400, { message: contextError }], [400, { message: 'budget_tokens must be smaller' }],
    [404, { code: 'model_not_found' }], [400, { code: 'unsupported_endpoint' }],
    [400, { message: 'Invalid thinking signature', padding }],
    [200, { message: '模型 8191 tokens, header-marker' }]
  ]) {
    const original = Buffer.from(' \n' + JSON.stringify({ error }, null, 2) + '\r\n');
    reply = new Response(original, { status });
    const response = await fetchProvider(draft.baseUrl, {}, { ...ordinaryOptions, connectionTest: {} });
    const received = Buffer.from(await readProviderText(response));
    assert.ok(received.equals(original), 'HTTP ' + status + ' ' + (error.code || error.message));
  }
});

test('Chat recovers the original context length even with short settings and a padded rejection', async t => {
  t.mock.method(global, 'fetch', async () => Response.json({
    error: { message: contextError }, padding
  }, { status: 400 }));
  const sse = await bridgeText({ ...ordinaryOptions, wireApi: 'chat' }, 200);
  assert.match(sse, /response\.failed/);
  assert.match(sse, /context_length_exceeded/);
  assert.match(sse, /8192 tokens/);
});

for (const correction of ['budget_tokens', 'signature']) {
  test('Anthropic preserves the ' + correction + ' corrective retry', async t => {
    const requests = [];
    t.mock.method(global, 'fetch', async (_url, options) => {
      requests.push(JSON.parse(options.body));
      if (requests.length > 1) return Response.json({ message: 'Stopped after correction' }, { status: 418 });
      return Response.json(correction === 'signature'
        ? { message: 'Invalid thinking signature', padding }
        : { message: 'budget_tokens must be smaller' }, { status: 400 });
    });
    await bridgeFailure({ ...ordinaryOptions, wireApi: 'anthropic', reasoningEffort: 'high' }, 418);
    assert.equal(requests.length, 2);
    assert.ok(requests[0].thinking);
    if (correction === 'signature') assert.equal(requests[1].thinking, undefined);
    else assert.equal(requests[1].thinking.budget_tokens, 32000);
  });
}

test('quota, credit and balance evidence is recognized across messages and structured codes', () => {
  for (const [status, message] of [[429, 'You have no remaining credits.'], [429, 'You have reached your monthly quota.'],
    [403, 'Account balance is zero. Please top up.'], [429, 'Top-up required'], [403, '额度已耗尽']]) {
    assert.equal(classifyProviderFailure('HTTP ' + status + ' ' + message, 1).code, 'provider_quota_exceeded', message);
  }
  for (const code of ['quota', 'balance', 'credit']) {
    const body = JSON.stringify({ error: { code, message: 'Account disabled' } });
    assert.equal(classifyProviderFailure('HTTP 429 ' + body, 1).code, 'provider_quota_exceeded', code);
  }
});

for (const [status, code, expected, attempts] of [
  [404, 'model_not_found', 'provider_model_not_found', 1],
  [400, 'unsupported_endpoint', 'provider_protocol_incompatible', 3]
]) {
  test('Auto negotiation uses ' + code + ' without a display message', async t => {
    const mixed = JSON.stringify({ message: 'Unavailable', error: { code } });
    assert.equal(classifyProviderFailure('HTTP ' + status + ' ' + mixed, 1).code, expected);
    const upstream = t.mock.method(global, 'fetch', async () => Response.json({ error: { code } }, { status }));
    const result = await handleProviderRequest({
      id: 'probe', method: 'codex.providers.test',
      params: { draft: { ...draft, ...ordinaryOptions }, operationId: code }
    }, probeEnvironment(t));
    assert.equal(result.error.code, expected);
    assert.equal(upstream.mock.callCount(), attempts);
  });
}

test('quota in a CLI query is classified before the query is masked', () => {
  const result = classifyProviderFailure('HTTP 429: /responses?error=insufficient_quota', 1);
  assert.equal(result.code, 'provider_quota_exceeded');
  assert.doesNotMatch(result.message, /insufficient_quota/);
});

for (const mode of ['JSON', 'SSE', 'compact']) {
  test('Responses HTTP 200 ' + mode + ' sanitizes failures and preserves successful bytes', async t => {
    const stream = mode === 'SSE';
    const route = mode === 'compact' ? '/responses/compact' : '/responses';
    const options = { ...custom, upstreamResponseMode: stream ? 'streaming' : 'buffered' };
    const deliver = payload => stream
      ? 'event: response.' + payload.status + '\r\ndata: ' + JSON.stringify({ type: 'response.' + payload.status, response: payload }) + '\r\n\r\n'
      : JSON.stringify(payload) + (mode === 'compact' ? '\n' : '');
    let text = deliver({ status: 'failed', error: { message: 'Denied header-marker query-marker' } });
    t.mock.method(global, 'fetch', async () => new Response(text, {
      headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' }
    }));
    const failure = await bridgeText(options, 200, { stream }, route);
    assert.match(failure, /Denied/);
    assert.doesNotMatch(failure, /-marker/);
    text = deliver({ status: 'completed', output: [{ text: '用户 header-marker query-marker' }] });
    assert.equal(await bridgeText(options, 200, { stream }, route), text);
  });
}
