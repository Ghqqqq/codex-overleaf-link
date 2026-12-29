'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { translateRawError } = require('../extension/src/shared/agentTranscript');
const { prepareProviderLaunch } = require('../native-host/src/codexProviderLaunch');
const { classifyProviderFailure } = require('../native-host/src/codexProviderTest');
const { describeProviderFailure } = require('../native-host/src/providerHttp');
const { providerDiagnosticSecrets, sanitizeProviderMessage } = require('../native-host/src/providerRedaction');

test('provider reasons redact case-changed keys and reflected query values, including named short values', () => {
  const apiKey = 'sk-TestKey1234ABCD';
  const tenant = 'a b/c+d=e&f';
  const secrets = providerDiagnosticSecrets({ apiKey, queryParams: { tenant, auth: 'abc', id: 'x+', tag: 'A B', cid: 'x' } });
  // The prefix prevents the generic sk- pattern from hiding a missed credential match.
  const message = `İ Denied ${apiKey}, trace_${apiKey.toLowerCase()}, ${tenant}, ${encodeURIComponent(tenant)}, `
    + 'auth=abc, TAG=a+b, id=x%2B, cid=x, /v1?auth=ABC&id=x%2B or retry abc later.';
  const { reason } = describeProviderFailure(403, JSON.stringify({ error: { message } }), secrets);
  assert.equal(reason, 'İ Denied [redacted], trace_[redacted], [redacted], [redacted], '
    + 'auth=[redacted], TAG=[redacted], id=[redacted], cid=[redacted], /v1?auth=[redacted]&id=[redacted] or retry abc later.');
});

test('provider diagnostics mask raw and trimmed credential encodings in headers and query settings', () => {
  const apiKey = '  TestKey+"a/ß=  ';
  const header = '  Header +"c/d=  ';
  const custom = '  Custom +"g/h=  ';
  const query = '  Tenant +"e/f=  ';
  const secrets = providerDiagnosticSecrets({
    apiKey, customHeaders: JSON.stringify({ 'X-Auth': header, 'X-Tenant': custom }),
    queryParams: JSON.stringify({ tenant: query })
  });
  for (const original of [apiKey, header, custom, query]) {
    for (const value of [original, original.trim()]) {
      for (const copy of [value, value.toUpperCase(), encodeURIComponent(value).toLowerCase(),
        new URLSearchParams({ q: value }).toString().slice(2), JSON.stringify(value).slice(1, -1),
        Buffer.from(value).toString('base64')]) {
        const body = JSON.stringify({ error: { message: `Rejected ${copy}` } });
        assert.equal(describeProviderFailure(400, body, secrets).reason, 'Rejected [redacted]');
      }
    }
  }
});

test('provider quota and throttling reasons survive masking of credentials and short query settings', () => {
  const secrets = providerDiagnosticSecrets({
    apiKey: 'MixedCaseKey', customHeaders: { 'X-Auth': 'q7M4' },
    queryParams: { mode: 'quota', tenant: 'balance', plan: 'billing', tag: 'credit', retry: 'in' }
  });
  for (const [status, evidence] of [[402, 'billing'], [403, 'credit'], [429, 'balance'], [429, 'quota'],
    [429, 'Rate limit, retry in 10 seconds']]) {
    const message = `${evidence} for mixedcasekey and Q7m4`;
    const result = classifyProviderFailure(`HTTP ${status}: ${JSON.stringify({ error: { message } })}`, 1, secrets);
    assert.equal(result.code, evidence.startsWith('Rate') ? 'provider_rate_limited' : 'provider_quota_exceeded');
    assert.equal(result.message, `${evidence} for [redacted] and [redacted]`);
  }
});

test('overlapping case or whitespace matches never leave the end of a credential visible', () => {
  for (const [apiKey, message] of [['ErrorE', 'error ErrorE'], ['SßS', 'ßSßS']]) {
    assert.equal(sanitizeProviderMessage(message, providerDiagnosticSecrets({ apiKey })), '[redacted]');
  }
});

test('passphrases and labeled or encoded multiword headers are masked without hiding ordinary prose', () => {
  const phrase = 'Olive Zebra';
  const encoded = [encodeURIComponent(phrase), 'Olive+Zebra', Buffer.from(phrase).toString('base64')];
  const auth = providerDiagnosticSecrets({ customHeaders: { 'X-App-Passphrase': phrase } });
  const other = providerDiagnosticSecrets({ customHeaders: { 'X-Client': '  Olive Zebra  ', 'X-Group': 'Water\tLily' } });
  assert.equal(sanitizeProviderMessage('Denied: ' + phrase, auth), 'Denied: [redacted]');
  assert.equal(sanitizeProviderMessage('Read Olive Zebra here.', other), 'Read Olive Zebra here.');
  assert.equal(sanitizeProviderMessage('X-Client: Olive Zebra, x-client=olive zebra', other),
    'X-Client: [redacted], x-client=[redacted]');
  assert.equal(sanitizeProviderMessage('Water\\tLily', other), '[redacted]');
  assert.equal(sanitizeProviderMessage('"  Olive Zebra  "', other), '[redacted]');
  for (const secrets of [auth, other]) {
    for (const copy of encoded) assert.equal(sanitizeProviderMessage(copy, secrets), '[redacted]');
  }
});

test('short credentials match exact tokens and the quota marker survives longer matching secrets', () => {
  const secrets = providerDiagnosticSecrets({
    customHeaders: { 'X-Auth': 'ID', 'X-Session': 'exceeded' }, queryParams: { reason: 'quota' }
  });
  assert.equal(sanitizeProviderMessage('PAID provider id ID', secrets), 'PAID provider id [redacted]');
  assert.equal(sanitizeProviderMessage('Reason: quota, X-Auth: id', secrets), 'Reason: quota, X-Auth: [redacted]');
  assert.equal(sanitizeProviderMessage('[provider_quota_exceeded] Account exceeded its limit', secrets),
    '[provider_quota_exceeded] Account [redacted] its limit');
});

test('quota and rate limits reach the panel through each bridge with a short auth header', async t => {
  const send = global.fetch;
  let reply;
  t.mock.method(global, 'fetch', async () => reply);
  const cases = [
    ...[402, 403, 429].map(status => [status, 'Account balance is zero.', 'provider_quota_exceeded']),
    [429, 'Rate limit was reached.', 'provider_rate_limited']
  ];
  for (const wireApi of ['responses', 'chat', 'anthropic']) {
    const prepared = await prepareProviderLaunch({
      wireApi, modelId: 'test-model', baseUrl: 'https://provider.invalid/v1',
      customHeaders: { 'X-Auth': 'ID' }
    });
    try {
      for (const [status, message, expected] of cases) {
        reply = Response.json({ error: { message } }, { status });
        const response = await send(prepared.launch.baseUrl + '/responses', {
          method: 'POST', headers: { authorization: 'Bearer ' + prepared.launch.apiKey },
          body: JSON.stringify({ model: 'test-model', input: 'probe' })
        });
        assert.equal(response.status, status);
        const { error } = await response.json();
        assert.equal(translateRawError(error.message).failureCode, expected, wireApi + ' HTTP ' + status);
      }
    } finally {
      await prepared.close();
    }
  }
});
