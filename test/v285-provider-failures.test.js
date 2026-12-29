'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { translateRawError } = require('../extension/src/shared/agentTranscript');
const { prepareProviderLaunch } = require('../native-host/src/codexProviderLaunch');
const { classifyProviderFailure } = require('../native-host/src/codexProviderTest');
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

test('a provider test retains the upstream code and reason when the CLI reports only the HTTP status', async t => {
  const env = isolatedStore(t);
  const root = env.CODEX_OVERLEAF_PROVIDER_STORE_DIR;
  const command = path.join(root, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const script = path.join(root, 'probe.cjs');
  fs.writeFileSync(script, `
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
  const upstream = t.mock.method(global, 'fetch', async () => Response.json({
    error: { code: 'insufficient_quota', message: 'Workspace suspended for synthetic-secret, Bearer demo-token' }
  }, { status: 429 }));
  const result = await handleProviderRequest({
    id: 'test', method: 'codex.providers.test',
    params: { draft, operationId: 'probe', secretMutation: { kind: 'replace', value: 'synthetic-secret' } }
  }, {
    ...process.env, ...env, CODEX_OVERLEAF_CODEX_PATH: command, TEST_NODE: process.execPath, TEST_SCRIPT: script
  });
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(result.error.code, 'provider_quota_exceeded');
  assert.match(result.error.message, /Workspace suspended/);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret|demo-token/);
});
