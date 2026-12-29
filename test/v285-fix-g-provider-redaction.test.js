'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyProviderFailure } = require('../native-host/src/codexProviderTest');
const { describeProviderFailure } = require('../native-host/src/providerHttp');
const { providerDiagnosticSecrets } = require('../native-host/src/providerRedaction');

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
