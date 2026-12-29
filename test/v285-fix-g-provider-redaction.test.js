'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');
const { translateRawError } = require('../extension/src/shared/agentTranscript');
const { prepareProviderLaunch } = require('../native-host/src/codexProviderLaunch');
const { classifyProviderFailure } = require('../native-host/src/codexProviderTest');
const { providerErrorResponse } = require('../native-host/src/providerRuntime');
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

test('G2-3 an overlapping 8192-character key is masked throughout a 1 MiB diagnostic without a long pause', async t => {
  const message = 'x'.repeat(1024 * 1024);
  const options = { apiKey: 'x'.repeat(8192), upstreamResponseMode: 'buffered' };
  const secrets = providerDiagnosticSecrets(options);
  const start = performance.now();
  const safe = sanitizeProviderMessage(message, secrets, Infinity);
  const elapsed = performance.now() - start;
  assert.equal(safe, '[redacted]');
  assert.ok(elapsed < 200, 'Redaction took ' + elapsed.toFixed(1) + ' ms');

  // Use an HTTP-success protocol error so the HTTP error-size limit cannot
  // replace the reflected message before it reaches each protocol decoder.
  t.mock.method(global, 'fetch', async () => Response.json({ status: 'failed', error: { message } }));
  for (const wireApi of ['responses', 'chat', 'anthropic']) {
    const error = await bridgeError(wireApi, options, null, wireApi === 'responses' ? 200 : 502, false);
    assert.equal(error.message, safe, wireApi);
  }
  const { error } = providerErrorResponse('test', { code: 'provider_response_invalid', message }, secrets);
  assert.equal(error.message, '[provider_response_invalid] ' + safe);
  assert.equal(formatProviderError({ details: error }), formatProviderError({ code: error.code }));
});

test('dedicated, configured and wire credentials are masked under their own header labels', () => {
  const secrets = providerDiagnosticSecrets({
    authMode: 'custom', apiKeyHeaderName: 'X-Vendor', apiKey: 'Q7M', customHeaders: { 'X-Auth': 'A B C' }
  }, new Headers({ 'X-Session': 'R8Y' }));
  const input = 'X-Vendor: q7m, "x-vendor":"q7m", X-Auth: a b c, X-Session=r8y';
  assert.equal(sanitizeProviderMessage(input, secrets),
    'X-Vendor: [redacted], "x-vendor":"[redacted]", X-Auth: [redacted], X-Session=[redacted]');
});

test('ordinary cache settings preserve rate-limit words and upstream code-shaped secrets are masked', () => {
  const secrets = providerDiagnosticSecrets({
    apiKey: '[provider_rate_limited]', customHeaders: { 'Cache-Key': 'rate', 'X-Cache-Bypass': 'limit' }
  });
  assert.equal(sanitizeProviderMessage('[provider_rate_limited] Rate limit was reached.', secrets),
    '[redacted] Rate limit was reached.');
});

test('short credentials match exact tokens and upstream text cannot exempt a credential from masking', () => {
  const secrets = providerDiagnosticSecrets({
    customHeaders: { 'X-Auth': 'ID', 'X-Session': 'exceeded' }, queryParams: { reason: 'quota' }
  });
  assert.equal(sanitizeProviderMessage('PAID provider id ID', secrets), 'PAID provider id [redacted]');
  assert.equal(sanitizeProviderMessage('Reason: quota, X-Auth: id', secrets), 'Reason: [redacted], X-Auth: [redacted]');
  assert.doesNotMatch(sanitizeProviderMessage('[provider_quota_exceeded] Account exceeded its limit', secrets), /exceeded/);
});

const window = {};
vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/providerSettingsCoordinator'), 'utf8'), { window });
const { formatProviderError } = window.CodexOverleafProviderSettingsCoordinator;
const send = global.fetch;
const quota = 'provider_quota_exceeded';
const rate = 'provider_rate_limited';
const context = 'codex_context_limit';
const vendor = { authMode: 'custom', apiKeyHeaderName: 'X-Vendor', apiKey: 'Q7M' };
const longContext = 'Maximum context length is 8192 tokens. ' + 'request detail '.repeat(18) + 'You requested 9101 tokens.';
const spaced = {
  customHeaders: { 'X-Auth': 'A B C', 'X-Client': 'Olive Zebra' },
  queryParams: { tenant: 'Z9 h' }
};

test('diagnostic caps protect both a credential spanning the cap and a newly complete short token', () => {
  const secrets = providerDiagnosticSecrets({ ...vendor, customHeaders: { 'X-Auth': 'LongSecret' } });
  for (const [text, limit] of [['LongSecret', 6], ['Q7Mx', 3], ['X-Vendor: q7mx', 13]]) {
    const safe = sanitizeProviderMessage(text, secrets, limit);
    assert.doesNotMatch(safe, /Long|q7m/i);
    assert.ok(safe.length <= limit);
  }
});

test('known bridge markers win inside CLI wrappers, including before unrelated failure heuristics', () => {
  for (const [message, expected] of [
    ['[provider_upstream_error] [provider_rate_limited] Plan Pro. Rate limit 5/minute.', rate],
    ['HTTP 429: [provider_quota_exceeded] The provider rejected the API key.', quota],
    ['[provider_auth_rejected] context_length_exceeded', 'provider_auth_rejected'],
    ['[provider_request_rejected] Check the billing limit.', 'provider_request_rejected'],
    ['[codex_context_limit] native_request_timeout [provider_rate_limited]', context]
  ]) assert.equal(translateRawError(message).failureCode, expected);
});

// Exercise the same reflection as a run, a connection test whose CLI lost the
// HTTP detail, and a CLI-only error. Only the run carries its code in-band.
const cases = [
  {
    name: 'E4 mixed-case API key and URI-encoded query',
    options: { apiKey: '  MixedCaseKey  ', queryParams: { tenant: '  a b/c+d=e&f  ' } },
    status: 403, code: quota, message: 'Credit denied for mixedcasekey and a%20b%2Fc%2Bd%3De%26f',
    reason: 'Credit denied for [redacted] and [redacted]'
  },
  ...[['ErrorE', 'error ErrorE'], ['SßS', 'ßSßS']].map(([apiKey, message]) => ({
    name: 'K3 overlapping ' + (apiKey === 'ErrorE' ? 'words' : 'Unicode expansions'),
    options: { apiKey }, status: 400, message, reason: '[redacted]'
  })),
  {
    name: 'K4 multiword passphrase and its encodings',
    options: { customHeaders: { 'X-App-Passphrase': 'Olive Zebra' } },
    status: 400, message: 'Denied: X-App-Passphrase: Olive+Zebra, Olive Zebra, Olive%20Zebra, T2xpdmUgWmVicmE=',
    reason: 'Denied: X-App-Passphrase: [redacted], [redacted], [redacted], [redacted]'
  },
  ...[402, 403, 429].map(status => ({
    name: 'K5 short header cannot corrupt a quota marker HTTP ' + status,
    options: { customHeaders: { 'X-Auth': 'ID', 'X-Session': 'exceeded' } },
    status, code: quota, message: 'Account balance is zero.'
  })),
  {
    name: 'G2-1 custom authentication and short compact credentials',
    options: { ...vendor, customHeaders: { 'X-Auth': 'A B C' } },
    status: 400, message: 'X-Vendor: q7m, "x-vendor":"q7m", X-Auth: a b c',
    reason: 'X-Vendor: [redacted], "x-vendor":"[redacted]", X-Auth: [redacted]'
  },
  {
    name: 'G2-2 ordinary cache headers preserve rate-limit prose',
    options: { customHeaders: { 'Cache-Key': 'rate', 'X-Cache-Bypass': 'limit' } },
    status: 429, code: rate, message: 'Rate limit was reached.'
  },
  {
    name: 'G2-4 untrusted marker-shaped credential',
    options: { apiKey: '[provider_rate_limited]' },
    status: 400, message: '[provider_rate_limited] Access denied.', reason: '[redacted] Access denied.'
  },
  {
    name: 'an untrusted marker in a header cannot hide a second credential',
    options: { ...vendor, customHeaders: { 'X-Token': '[provider_rate_limited]' } },
    status: 400, message: '[provider_rate_limited] X-Vendor: q7m', reason: '[redacted] X-Vendor: [redacted]'
  },
  ...['Too many requests. Retry in 60 seconds.', 'Rate limit, retry in 10 seconds.'].map(message => ({
    name: 'G2-5 plain throttling ' + message, status: 429, code: rate, message
  })),
  {
    name: 'G2-6 exact short tokens in prose and case-insensitive labels',
    options: { customHeaders: { 'X-Auth': 'ID' } },
    status: 400, message: 'PAID provider id ID x-auth: id', reason: 'PAID provider id [redacted] x-auth: [redacted]'
  },
  ...[402, 403, 429].map(status => {
    const prefix = status === 403 ? 'Billing: ' : '';
    return {
      name: 'G3-1 normalized header and query whitespace HTTP ' + status, options: spaced,
      status, code: status === 429 ? rate : quota,
      message: prefix + 'X-Auth: A  B  C, X-Client: Olive  Zebra, tenant=Z9  h',
      reason: prefix + 'X-Auth: [redacted], X-Client: [redacted], tenant=[redacted]'
    };
  }),
  {
    name: 'G3-2 padding inside quoted headers and JSON values', options: vendor,
    status: 400, message: 'X-Vendor: " q7m ", "x-vendor":" q7m "',
    reason: 'X-Vendor: " [redacted] ", "x-vendor":" [redacted] "'
  },
  {
    name: 'padded, compact and encoded query labels of any length',
    options: { queryParams: { tenant: 'Z9 h', tag: 'x+', v: '1', lang: 'en' } },
    status: 429, code: rate, message: 'tenant = " z 9h ", "tag":" x%2b ", v=1, lang=en, retry in 1 second',
    reason: 'tenant = " [redacted] ", "tag":" [redacted] ", v=[redacted], lang=[redacted], retry in 1 second'
  },
  {
    name: 'G3-3 context evidence beyond the displayed reason',
    status: 429, code: context, message: longContext, reason: longContext.slice(0, 300)
  },
  {
    name: 'context evidence masked as a credential',
    options: { apiKey: 'requested' }, status: 429, code: context,
    message: 'Maximum context length is 8192 tokens. You requested 9101 tokens.',
    reason: 'Maximum context length is 8192 tokens. You [redacted] 9101 tokens.'
  },
  {
    name: 'nested context evidence outside the display message', status: 429, code: context,
    message: 'Request too long.', metadata: { details: [{ message: longContext }] }
  },
  {
    name: 'quota evidence beyond the JSON parse budget', status: 429, code: quota,
    message: 'x'.repeat(256 * 1024) + ' Payment required.', reason: 'The provider returned an oversized error response.'
  },
  {
    name: 'G3-4 explicit throttling beats the plan heuristic',
    status: 429, code: rate, message: 'Too many requests for plan Pro. Rate limit 5 requests/minute.'
  },
  {
    name: 'ordinary quota, billing and limit prose stays readable',
    options: { customHeaders: { 'X-Client': 'billing limit' }, queryParams: { mode: 'quota', plan: 'billing', amount: 'limit' } },
    status: 429, code: quota, message: 'Account quota or billing limit was reached.'
  },
  {
    name: 'redacted throttle text retains the trusted classification',
    options: { customHeaders: { 'X-App-Passphrase': 'Slow down' } },
    status: 429, code: rate, message: 'Slow down', reason: '[redacted]'
  }
];

async function bridgeError(wireApi, options, connectionTest, status, stream = true) {
  const prepared = await prepareProviderLaunch({
    wireApi, modelId: 'test-model', baseUrl: 'https://provider.invalid/v1', ...options, connectionTest
  });
  try {
    const response = await send(prepared.launch.baseUrl + '/responses', {
      method: 'POST', headers: { authorization: 'Bearer ' + prepared.launch.apiKey },
      body: JSON.stringify({ model: 'test-model', input: 'probe', stream })
    });
    assert.equal(response.status, status, wireApi);
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      const data = (await response.text()).match(/^data: (.+)$/m);
      return JSON.parse(data[1]).response.error;
    }
    return (await response.json()).error;
  } finally {
    await prepared.close();
  }
}

test('Chat typed context failures redact the full wire authorization in JSON and SSE', async t => {
  const reason = 'Maximum context length is 8192 tokens. You requested 9101 tokens.';
  t.mock.method(global, 'fetch', async (_url, { headers }) => {
    const encoded = Buffer.from(headers.get('authorization')).toString('base64');
    return Response.json({ error: { message: reason + ' ' + encoded } }, { status: 400 });
  });
  for (const stream of [false, true]) {
    const error = await bridgeError('chat', { apiKey: 'Q7M', authMode: 'bearer' }, null, stream ? 200 : 400, stream);
    assert.equal(error.code, 'context_length_exceeded');
    assert.equal(error.message, reason + ' [redacted]');
  }
});

for (const { name, options = {}, status, code, message, metadata, reason = message } of cases) {
  test('provider bridges and settings: ' + name, async t => {
    const body = { error: { ...metadata, message } };
    const secrets = providerDiagnosticSecrets(options);
    t.mock.method(global, 'fetch', async () => Response.json(body, { status }));
    for (const wireApi of ['responses', 'chat', 'anthropic']) {
      const error = await bridgeError(wireApi, options, null, status);
      assert.equal(error.message, (code ? '[' + code + '] ' : '') + reason, wireApi);
      for (const locale of ['en', 'zh']) {
        const translated = translateRawError(error.message, { locale });
        if (code) assert.equal(translated.failureCode, code, wireApi);
        else assert.notEqual(translated.failureCode, rate, wireApi);
        assert.doesNotMatch(translated.conclusion + translated.nextStep, /\[(?:provider_|codex_)/);
        if (locale === 'zh') assert.match(translated.conclusion, /\p{Script=Han}/u);
      }
      const connectionTest = {};
      const probe = await bridgeError(wireApi, options, connectionTest, status);
      assert.equal(probe.message, error.message);
      assert.ok(connectionTest.failure);
      checkSettings(classifyProviderFailure('HTTP ' + status, 1, secrets, connectionTest.failure));
    }
    checkSettings(classifyProviderFailure('HTTP ' + status + ': ' + JSON.stringify(body), 1, secrets));

    function checkSettings(failure) {
      if (code) assert.equal(failure.code, code);
      assert.equal(failure.message, reason);
      const { error } = providerErrorResponse('test', failure, secrets);
      assert.equal(error.message, '[' + error.code + '] ' + reason);
      for (const locale of ['en', 'zh']) {
        const tx = (en, zh) => locale === 'zh' ? zh : en;
        const shown = formatProviderError({ details: error }, tx);
        assert.doesNotMatch(shown, /\[(?:provider_|codex_)/);
        // The settings formatter removes leading bracketed tokens, including [redacted].
        const suffix = reason.replace(/^\[redacted\]\s*/, '');
        if (suffix) assert.ok(shown.endsWith(suffix), shown);
        else assert.equal(shown, formatProviderError({ code: error.code }, tx));
      }
    }
  });
}

test('G4-1 Chat forwards only decoded context diagnostics across both old byte limits', async t => {
  let body, status;
  t.mock.method(global, 'fetch', async () => Response.json(body, { status }));
  for (status of [400, 413, 422]) {
    for (const size of [65536, 300000]) {
      for (const [apiKey, message] of [
        ['SyNth-A71Zdemo', 'X-Vendor: SyNth-A7\n1Zdemo'],
        ['Q7M', 'X-Vendor: " q7m "']
      ]) {
        body = { error: { message, padding: 'x'.repeat(size), code: 'context_length_exceeded' } };
        for (const stream of [false, true]) {
          const error = await bridgeError('chat', { ...vendor, apiKey }, null, stream ? 200 : 400, stream);
          assert.equal(error.code, 'context_length_exceeded');
          assert.doesNotMatch(error.message, /SyNth|1Zdemo|q7m|[{}]|padding|xxxx/i);
          assert.ok(error.message.length > 0);
        }
      }
    }
  }
  // Only the early, complete code is usable beyond the diagnostic scan
  // budget. A partially decoded string must never become the display text.
  status = 413;
  body = { error: { code: 'context_length_exceeded', message: 'X-Vendor: " q7m "' + 'x'.repeat(3 * 1024 * 1024) } };
  const failure = await bridgeError('chat', vendor, null, 200);
  assert.equal(failure.code, 'context_length_exceeded');
  assert.doesNotMatch(failure.message, /q7m|X-Vendor|xxxx|[{}]/i);
  assert.ok(failure.message);
});

test('G4-2 canonical labels mask escaped quotes, JSON wrappers and short configured headers', async t => {
  const options = { ...vendor, customHeaders: { 'X-Mode': 'T2J' }, queryParams: { tenant: 'Z9 h' } };
  const secrets = providerDiagnosticSecrets(options);
  let status, message;
  t.mock.method(global, 'fetch', async () => Response.json({ error: { message } }, { status }));
  for (message of [
    JSON.stringify('X-Vendor: " q7m "'),
    JSON.stringify({ 'X-Vendor': [' q7m '] }),
    'X-Vendor   q7m, X-Mode t2j',
    String.raw`{"X-\u0056endor":[{"\u0071\u0037\u006d"}]}`,
    String.raw`X-Mode = [\" t2j \"], tenant: {" z9\th "}`
  ]) {
    const check = value => {
      assert.doesNotMatch(value, /q7m|\\u0071|t2j|z9/i);
      assert.match(value, /\[redacted\]/);
    };
    check(sanitizeProviderMessage(message, secrets));
    for (status of [400, 429]) {
      for (const wireApi of ['responses', 'chat', 'anthropic']) {
        check((await bridgeError(wireApi, options, null, status)).message);
      }
      check(classifyProviderFailure('HTTP ' + status + ': ' + JSON.stringify({ error: { message } }), 1, secrets).message);
    }
  }
  assert.equal(sanitizeProviderMessage('Ordinary T2J prose and q7m.', secrets), 'Ordinary T2J prose and q7m.');
});

test('G4-3 mixed text retains the leading diagnostic and excludes embedded request metadata', async t => {
  const overflow = 'Maximum context length is 8192 tokens. You requested 9101 tokens.';
  let status, text;
  t.mock.method(global, 'fetch', async () => new Response(text, { status }));
  text = overflow + ' request={"id":"xyz"}';
  for (status of [400, 413, 422]) {
    const error = await bridgeError('chat', {}, null, 400, false);
    assert.equal(error.code, 'context_length_exceeded');
    assert.equal(error.message, overflow);
  }
  status = 429;
  for (const [lead, expected] of [[overflow, context], ['Insufficient quota.', quota], ['Too many requests.', rate]]) {
    text = lead + ' request={"id":"xyz","message":"billing","code":"context_length_exceeded"}';
    for (const wireApi of ['responses', 'chat', 'anthropic']) {
      const error = await bridgeError(wireApi, {}, null, status);
      assert.equal(error.message, '[' + expected + '] ' + lead);
    }
    const failure = classifyProviderFailure('HTTP 429: ' + text, 1);
    assert.equal(failure.code, expected);
    assert.doesNotMatch(failure.message, /xyz|request=|billing/);
    const decoded = describeProviderFailure(status, JSON.stringify({ error: { message: text } }));
    assert.equal(decoded.classification.code, expected);
    assert.equal(decoded.reason, lead);
  }
  const apiKey = 'SyntheticPrefix request={"id":"xyz"}';
  for (const source of [apiKey, JSON.stringify({ error: { message: apiKey } })]) {
    assert.doesNotMatch(describeProviderFailure(429, source, [apiKey]).reason, /SyntheticPrefix/);
  }
});

test('G4-4 a 1 MiB series of unmatched context prefixes is classified in linear time', () => {
  const { isContextLimitError } = require('../native-host/src/providerContextError');
  const prefix = 'maximum context length is 8192 tokens. ';
  const text = prefix.repeat(Math.ceil(1024 * 1024 / prefix.length)).slice(0, 1024 * 1024);
  const body = JSON.stringify({ error: { message: text } });
  const start = performance.now();
  const result = describeProviderFailure(429, body);
  const plain = describeProviderFailure(429, text);
  assert.equal(isContextLimitError(text), false);
  const elapsed = performance.now() - start;
  assert.equal(result.classification.code, rate);
  assert.equal(plain.classification.code, rate);
  assert.ok(elapsed < 200, 'Classification took ' + elapsed.toFixed(1) + ' ms');
  for (const end of ['You requested 9101 tokens.', 'The request resulted in 9101 tokens.']) {
    assert.equal(isContextLimitError(text + end), true);
  }
});

test('G4-5 oversized errors classify only positive diagnostic fields, never metadata', async t => {
  let body;
  t.mock.method(global, 'fetch', async () => Response.json(body, { status: 429 }));
  for (const metadata of [
    { billing: false }, { context_length_exceeded: false },
    { message: 'Insufficient quota.', code: 'context_length_exceeded', status: 402 },
    { error: { message: '[provider_quota_exceeded] Account disabled', status: 402 } }
  ]) {
    body = { error: { message: 'Too many requests.' }, padding: 'x'.repeat(300000), metadata };
    for (const wireApi of ['responses', 'chat', 'anthropic']) {
      const error = await bridgeError(wireApi, {}, null, 429);
      assert.equal(translateRawError(error.message).failureCode, rate);
      assert.doesNotMatch(error.message, /billing|context_length_exceeded|metadata|xxxx/i);
    }
    assert.equal(classifyProviderFailure('HTTP 429: ' + JSON.stringify(body), 1).code, rate);
  }
  const cli = JSON.stringify({ error: { message: 'Too many requests.', status: 429 }, metadata: { status: 402 } });
  assert.equal(classifyProviderFailure(cli, 1).code, rate);
});

test('G4-6 explicit classifications survive conflicting CLI text and missing or retained HTTP status', () => {
  const { isContextLimitError } = require('../native-host/src/providerContextError');
  for (const [message, expected] of [
    ['HTTP 429: [provider_rate_limited] context_length_exceeded', rate],
    ['[provider_upstream_error] [provider_rate_limited] Insufficient quota.', rate],
    ['[provider_quota_exceeded] Account balance is zero.', quota],
    ['[codex_context_limit] Account quota exhausted.', context],
    ['[provider_configuration_invalid] context_length_exceeded', 'provider_configuration_invalid'],
    ['HTTP 429: [provider_auth_rejected] Insufficient quota.', 'provider_auth_rejected']
  ]) {
    for (const upstream of [null, { status: 429 }]) {
      const failure = classifyProviderFailure(message, 1, [], upstream);
      assert.equal(failure.code, expected);
      assert.doesNotMatch(failure.message, /\[(?:provider_|codex_)/);
    }
    assert.equal(describeProviderFailure(429, message).classification.code, expected);
    assert.equal(isContextLimitError(message), expected === context);
    assert.equal(isContextLimitError({ code: 'context_length_exceeded', error: { message } }), expected === context);
    for (const locale of ['en', 'zh']) {
      const translated = translateRawError(message, { locale, code: 'native_request_timeout' });
      assert.equal(translated.failureCode, expected);
      assert.doesNotMatch(translated.conclusion + translated.nextStep, /\[(?:provider_|codex_)/);
    }
  }
  const secrets = providerDiagnosticSecrets({ apiKey: 'SyntheticVALUE' });
  const reflected = describeProviderFailure(429, '[provider_syntheticvalue] Too many requests.', secrets);
  assert.equal(reflected.classification.code, rate);
  assert.doesNotMatch(JSON.stringify(reflected), /syntheticvalue/i);
  const key = 'Synthetic[provider_auth_rejected]Value';
  const cli = classifyProviderFailure('[provider_rate_limited] Denied ' + key, 1, [key, 'limited']);
  assert.equal(cli.code, rate);
  assert.equal(cli.message, 'Denied [redacted]');
});
