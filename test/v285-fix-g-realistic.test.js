'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareProviderLaunch } = require('../native-host/src/codexProviderLaunch');
const { classifyProviderFailure } = require('../native-host/src/codexProviderTest');
const { describeProviderFailure } = require('../native-host/src/providerHttp');

const send = global.fetch;
const apiKey = 'synthetic-corpus-key-2805';
const quota = 'provider_quota_exceeded';
const rate = 'provider_rate_limited';
const context = 'codex_context_limit';
const exhausted = 'Resource has been exhausted (e.g. check quota).';
const gemini = [{ error: { code: 429, message: exhausted, status: 'RESOURCE_EXHAUSTED' } }];
const overflow = 'Maximum context length is 8192 tokens. You requested 9101 tokens.';
const throttled = 'Rate limit reached for requests';
const tooLong = "This model's maximum context length is 4096 tokens. However, you requested 5000 tokens (…).";
const missing = 'model "llama3" not found, try pulling it first';
const validation = { loc: ['body', 'messages', 0], msg: 'field required', type: 'value_error.missing' };
const choices = 'Invalid value for tool_choice: expected one of {auto, none, required}.';
const pydantic = "[{'type': 'missing', 'loc': ('body', 'model'), 'msg': 'Field required'}]";
const unsupported = 'Unsupported parameter: max_tokens';
const liteLLM = 'litellm.BadRequestError: OpenAIException - Error code: 400 - '
  + "{'error': {'message': '" + unsupported + "', 'type': 'invalid_request_error'}}";
const sdkMessage = "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.";
const sdkError = "Error code: 400 - {'error': {'message': \"" + sdkMessage + "\", "
  + "'type': 'invalid_request_error', 'param': 'messages', 'code': 'context_length_exceeded'}}";

const corpus = [
  { name: 'Gemini array', status: 429, code: quota, reason: exhausted, body: gemini },
  { name: 'status-prefixed context message', status: 400, code: context, reason: overflow,
    body: 'HTTP 400: ' + JSON.stringify({ message: overflow }) },
  { name: 'status-prefixed quota message', status: 429, code: quota, cliCode: quota, reason: 'Insufficient quota.',
    body: 'HTTP 429: {"message":"Insufficient quota."}' },
  { name: 'status-prefixed Python validation', status: 422, cliCode: 'provider_request_rejected', reason: 'Field required',
    body: "Error code: 422 - {'detail':[{'msg':'Field required'}]}" },
  { name: 'status-prefixed JSON validation', status: 422, cliCode: 'provider_request_rejected', reason: 'Field required',
    body: 'HTTP 422: {"detail":[{"loc":["body","model"],"msg":"Field required","type":"missing"}]}' },
  { name: 'status-prefixed Gemini array', status: 429, code: quota, cliCode: quota, reason: exhausted,
    body: 'HTTP 429: ' + JSON.stringify(gemini) },
  { name: 'status-prefixed credential echo', status: 429, code: rate, cliCode: rate, reason: 'Retry later. [redacted]',
    body: 'HTTP 429: ' + JSON.stringify({ message: 'Retry later. ' + apiKey }) },
  { name: 'status-prefixed request data', status: 429, code: rate, cliCode: rate, reason: 'HTTP 429:',
    body: 'HTTP 429: {"message":"private-draft quota","model":"m","input":"x"}' },
  { name: 'qualified Bad Request with an explicit context code', status: 400, code: context, reason: 'Request too long.',
    body: 'HTTP 400 Bad Request (request id: req_123): {"error":{"code":"context_length_exceeded","message":"Request too long."}}' },
  { name: 'qualified numeric status', status: 400, code: context, reason: 'Context length exceeded.',
    body: '400 (Bad Request): {"message":"Context length exceeded."}' },
  { name: 'qualified Python error', status: 400, code: context, reason: 'Context length exceeded.',
    body: "Error (code 400): {'message':'Context length exceeded.'}" },
  { name: 'qualified quota status', status: 429, code: quota, cliCode: quota, reason: 'Insufficient quota.',
    body: "HTTP 429 Too Many Requests (request id: abc): {'message':'Insufficient quota.'}" },
  { name: 'context with a trailing request id', status: 400, code: context, reason: 'Context length exceeded.',
    body: 'HTTP 400: {"message":"Context length exceeded."} (request id: abc)' },
  { name: 'context with a trailing request object', status: 400, code: context, reason: 'Context length exceeded.',
    body: 'HTTP 400: {"message":"Context length exceeded."} request={"id":"abc"}' },
  { name: 'Python context with trailing trace and metadata', status: 400, code: context, reason: 'Context length exceeded.',
    body: "HTTP 400: {'message':'Context length exceeded.'} (trace: x) metadata={'a':1}" },
  { name: 'quota with a trailing trace token', status: 429, code: quota, cliCode: quota, reason: 'Insufficient quota.',
    body: 'HTTP 429: {"message":"Insufficient quota."} trace=req_123' },
  { name: 'throttling with a hidden credential and misleading metadata', status: 429, code: rate, cliCode: rate,
    reason: 'Retry later.', body: 'HTTP 429: {"message":"Retry later."} (request id: ' + apiKey + ' quota) metadata={billing:true}' },
  { name: 'qualified rate label', status: 429, code: rate, cliCode: rate, reason: '',
    body: 'Rate limit (per minute): {"message":"x"}' },
  { name: 'request object followed by a request id', status: 400, cliCode: 'provider_request_rejected', reason: 'HTTP 400:',
    body: 'HTTP 400: {"message":"private-draft","model":"m"} (request id: abc)' },
  { name: 'message followed by retry prose', status: 400, cliCode: 'provider_request_rejected', reason: 'HTTP 400:',
    body: 'HTTP 400: {"message":"private-draft"} Please retry.' },
  { name: 'context followed by a qualified request label', status: 400, code: context, reason: overflow,
    body: overflow + ' Request body (truncated): {"message":"private-draft"}' },
  { name: 'context followed by a qualified headers label', status: 400, code: context, reason: 'HTTP 400: ' + overflow,
    body: 'HTTP 400: ' + overflow + ' headers (redacted)=' + JSON.stringify({ error: { message: 'private-draft ' + apiKey } }) },
  { name: 'throttling followed by an example status', status: 429, code: rate, cliCode: rate,
    reason: 'HTTP 429: Too many requests. see 400:',
    body: 'HTTP 429: Too many requests. see 400: {"message":"Insufficient quota."}' },
  { name: 'validation followed by example prose', status: 429, code: rate, cliCode: rate, reason: 'HTTP 429:',
    body: 'HTTP 429: {"detail":[{"msg":"private-draft quota"}]} is an example.' },
  { name: 'request description', status: 429, code: rate, cliCode: 'provider_response_invalid', reason: '',
    body: '{"description":"private-draft","model":"m","input":"x"}' },
  { name: 'mixed Python array', status: 429, code: rate, cliCode: 'provider_response_invalid', reason: '',
    body: "[{'error':{'message':'private-draft quota'}},{'input':'x'}]" },
  { name: 'mixed JSON array', status: 429, code: rate, cliCode: 'provider_response_invalid', reason: '',
    body: '[{"error":{"message":"private-draft quota"}},{"input":"x"}]' },
  { name: 'FastAPI model detail', status: 400, body: { detail: 'Model not found' }, reason: 'Model not found' },
  { name: 'FastAPI throttling detail', status: 422, body: { detail: throttled }, reason: throttled },
  { name: 'FastAPI validation list', status: 422, body: { detail: [validation] }, reason: validation.msg },
  { name: 'HTTP status followed by detail', status: 429, code: rate, reason: throttled,
    body: 'HTTP 429 Too Many Requests: ' + JSON.stringify({ detail: throttled }) },
  { name: 'Error prefix followed by detail', status: 429, code: rate, reason: 'Rate limit reached',
    body: 'Error: {"detail":"Rate limit reached"}' },
  { name: 'inline object array', status: 400, body: 'Invalid option [{"billing":false}] in the request.',
    reason: 'Invalid option' },
  { name: 'OpenAI insufficient quota', status: 429, code: quota, reason: 'Please review your plan.',
    body: { error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'Please review your plan.' } } },
  { name: 'plain throttling', status: 429, code: rate, body: 'Rate limit exceeded. Please retry after 20 seconds.' },
  { name: 'Anthropic overloaded', status: 529, reason: 'Overloaded',
    body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } },
  { name: 'vLLM context overflow', status: 400, code: context, reason: tooLong,
    body: { object: 'error', message: tooLong, type: 'BadRequestError', param: null, code: 400 } },
  { name: 'Bad Request output budget', status: 400, reason: 'max_tokens is too large: 9000. …',
    body: 'Bad Request: {"error":{"message":"max_tokens is too large: 9000. …","type":"invalid_request_error"}}' },
  { name: 'Ollama string error', status: 404, body: { error: missing }, reason: missing },
  { name: 'masked key rejection', status: 401, body: 'Incorrect API key provided: ' + apiKey,
    reason: 'Incorrect API key provided: [redacted]' },
  { name: 'validation path', status: 422, body: 'messages.1.content: Input should be a valid list (request_id: req_123)' },
  { name: 'server error', status: 500, body: 'Internal Server Error' },
  { name: 'HTML gateway error', status: 502, body: '<html><body><h1>502 Bad Gateway</h1></body></html>' },
  { name: 'template placeholder', status: 400, body: 'Unknown variable {name} in template, check your prompt.' },
  { name: 'tool choice set', status: 400, reason: choices,
    body: { error: { message: choices, type: 'invalid_request_error' } } },
  { name: 'Pydantic validation repr', status: 400, reason: 'Field required',
    body: { error: { message: pydantic, type: 'BadRequestError', code: 400 } } },
  { name: 'LiteLLM Python error', status: 400, body: liteLLM, reason: unsupported },
  { name: 'wrapped LiteLLM Python error', status: 400, reason: unsupported,
    body: { error: { message: liteLLM, type: 'invalid_request_error' } } },
  { name: 'Python SDK context recovery', status: 400, code: context, body: sdkError, reason: sdkMessage },
  { name: 'Azure token rate', status: 429, code: rate,
    body: 'Requests to the ChatCompletions_Create operation have exceeded token rate limit of your current pricing tier.' },
  { name: 'DeepSeek balance', status: 402, code: quota, body: 'Insufficient Balance' },
  { name: 'OpenRouter credits', status: 402, code: quota,
    body: 'This request requires more credits, or fewer max_tokens. You requested 8192 tokens, but can only afford 4096.' },
  { name: 'Moonshot balance', status: 429, code: quota, body: 'insufficient balance' },
  { name: 'Zhipu balance', status: 429, code: quota, body: '余额不足或无可用资源包,请充值。' },
  { name: 'OpenAI TPM', status: 429, code: rate,
    body: 'Rate limit reached on tokens per min (TPM). Limit 30000, Used 29900, Requested 200.' },
  { name: 'request entity too large', status: 413, body: 'Request Entity Too Large' }
];

for (const { name, status, body, reason = body, code, cliCode } of corpus) {
  test('provider corpus: ' + name, async t => {
    const source = typeof body === 'string' ? body : JSON.stringify(body);
    const failure = describeProviderFailure(status, source, [apiKey]);
    assert.equal(failure.classification?.code, code);
    assert.equal(failure.reason, reason);
    let reply;
    t.mock.method(global, 'fetch', async () => reply);
    for (const wireApi of ['chat', 'responses', 'anthropic']) {
      const connectionTest = {};
      const prepared = await prepareProviderLaunch({
        wireApi, connectionTest, apiKey, modelId: 'test-model', baseUrl: 'https://provider.invalid/v1',
        upstreamResponseMode: 'buffered'
      });
      async function exchange(upstream, stream = false) {
        reply = upstream;
        const response = await send(prepared.launch.baseUrl + '/responses', {
          method: 'POST', headers: { authorization: 'Bearer ' + prepared.launch.apiKey },
          body: JSON.stringify({ model: 'test-model', input: 'probe', stream })
        });
        if (stream && code === context) {
          assert.equal(response.status, 200);
          assert.match(response.headers.get('content-type'), /text\/event-stream/);
          const text = await response.text();
          assert.ok(!text.includes(apiKey), wireApi);
          return [...text.matchAll(/^data: (.+)$/gm)].map(match => JSON.parse(match[1]))
            .find(event => event.type === 'response.failed').response.error;
        }
        if (upstream.status !== 200) assert.equal(response.status, status, wireApi);
        const result = await response.json();
        assert.ok(!JSON.stringify(result).includes(apiKey), wireApi);
        return result.error;
      }
      try {
        const error = await exchange(new Response(source, { status }));
        const typed = wireApi === 'chat' && code === context;
        assert.equal(connectionTest.failure.classification?.code, code, wireApi);
        assert.equal(connectionTest.failure.reason, reason, wireApi);
        assert.equal(error.code, typed ? 'context_length_exceeded' : 'provider_upstream_error', wireApi);
        const expected = reason || failure.classification.fallback;
        assert.equal(error.message, code && !typed ? '[' + code + '] ' + expected : expected, wireApi);
        if (wireApi === 'chat' && (typed || cliCode)) {
          const cli = classifyProviderFailure(source, 1, [apiKey]);
          assert.equal(cli.code, cliCode || context);
          if (reason) assert.equal(cli.message, reason);
          else assert.doesNotMatch(cli.message, /private-draft|quota/);
          const streamed = await exchange(new Response(source, { status }), true);
          assert.equal(streamed.code, error.code);
          assert.equal(streamed.message, error.message);
        }

        // HTTP 200 requires the native protocol's error wrapper. A proxy can
        // place a serialized upstream diagnostic in its message field.
        const detail = typeof body.error?.message === 'string' ? body.error : { message: source };
        const envelope = wireApi === 'responses' ? { status: 'failed', error: detail }
          : wireApi === 'anthropic' ? { type: 'error', error: detail } : { error: detail };
        const protocolError = await exchange(Response.json(envelope));
        if (reason) assert.equal(protocolError.message, reason, wireApi + ' HTTP 200');
        else assert.doesNotMatch(protocolError.message, /private-draft|quota/, wireApi + ' HTTP 200');
        if (wireApi === 'chat') {
          assert.equal(protocolError.code, typed ? 'context_length_exceeded' : 'provider_upstream_error');
          if (typed) {
            const frame = new Response('data: ' + JSON.stringify(envelope) + '\n\n', {
              headers: { 'content-type': 'text/event-stream' }
            });
            const streamed = await exchange(frame, true);
            assert.equal(streamed.code, 'context_length_exceeded');
            assert.equal(streamed.message, reason);
          }
        }
      } finally {
        await prepared.close();
      }
    }
  });
}

test('only the first envelope of a standalone array supplies a diagnostic', () => {
  const first = { error: { message: 'Retry later.' } };
  const second = { error: { message: 'Insufficient quota.' } };
  const failure = describeProviderFailure(429, ' \n' + JSON.stringify([first, second]) + '\n');
  assert.equal(failure.classification.code, rate);
  assert.equal(failure.reason, first.error.message);
  for (const value of [[false, second], ['quota'], [{ billing: false }, second]]) {
    assert.equal(describeProviderFailure(429, JSON.stringify(value)).classification.code, rate);
  }
  const trailing = describeProviderFailure(429, 'Retry later. ' + JSON.stringify([second]));
  assert.equal(trailing.classification.code, rate);
  assert.equal(trailing.reason, 'Retry later.');
});

test('only status wording and punctuation can surround a diagnostic array', () => {
  const array = JSON.stringify(gemini);
  for (const prefix of ['', '429 Too Many Requests: ', 'HTTP 429 Too Many Requests: ', 'Error: ', '[429] ', 'Error code: 429 - ']) {
    const failure = describeProviderFailure(429, prefix + array + '.');
    assert.equal(failure.classification.code, quota, prefix);
    assert.equal(failure.reason, exhausted, prefix);
  }
  for (const source of [
    'Example HTTP 429: ' + array, 'HTTP 429: ' + array + ' (example)', 'request body: ' + array,
    JSON.stringify([{ message: exhausted }, { input: 'x' }]),
    'HTTP 429: ' + JSON.stringify([...gemini, { input: 'x' }]),
    'HTTP 429: ' + JSON.stringify([{ ...gemini[0], model: 'm' }])
  ]) {
    const failure = describeProviderFailure(429, source);
    assert.equal(failure.classification.code, rate);
    assert.ok(!failure.reason.includes(exhausted));
  }
});

test('untyped diagnostics accept only diagnostic keys in JSON and Python fragments', () => {
  for (const source of [
    '{"description":"Insufficient quota.","request_id":"abc"}', "{'message':'Insufficient quota.', 'param':None}",
    "[{'message':'Insufficient quota.'}]"
  ]) {
    const failure = describeProviderFailure(429, 'HTTP 429: ' + source);
    assert.equal(failure.classification.code, quota);
    assert.equal(failure.reason, 'Insufficient quota.');
  }
  for (const source of [
    '{"message":"private-draft","model":"m","input":"x"}', "{'message':'private-draft quota','headers':{}}",
    '{"description":"private-draft quota","billing":false}', "{'detail':[{'msg':'private-draft quota'}],'trace':1}",
    '{"detail":[{"msg":"private-draft quota"},{"input":"x"}]}', '{"message":"  ","reason":"quota"}',
    'payload: {"message":"private-draft quota"}', "headers={'message':'private-draft quota'}"
  ]) {
    const failure = describeProviderFailure(429, 'HTTP 429: ' + source);
    assert.equal(failure.classification.code, rate);
    assert.equal(failure.reason, 'HTTP 429:');
  }
});

test('validation msg is evidence only on direct detail-list entries and display uses the first entry', () => {
  const msg = 'Insufficient quota.';
  const failure = describeProviderFailure(429, JSON.stringify({ detail: [validation, { ...validation, msg }] }));
  assert.equal(failure.classification.code, quota);
  assert.equal(failure.reason, validation.msg);
  for (const value of [{ msg }, { error: { msg } }, { detail: { msg } }, { details: [{ msg }] },
    { detail: [{ input: { msg }, loc: ['quota'] }] }]) {
    assert.equal(describeProviderFailure(429, JSON.stringify(value)).classification.code, rate);
  }
  const masked = { detail: [{ ...validation, msg: 'Invalid ' + apiKey + '. request={"input":"private-draft"}' }] };
  assert.equal(describeProviderFailure(422, JSON.stringify(masked), [apiKey]).reason, 'Invalid [redacted].');
});

test('detail recognizes diagnostic prose without admitting labeled request data or replacing a message', () => {
  const detail = 'Insufficient quota.';
  for (const label of ['request=', 'headers=', 'payload:', 'params=', 'metadata:', 'request body: ']) {
    const failure = describeProviderFailure(429, 'Retry later. ' + label + JSON.stringify({ detail }));
    assert.equal(failure.classification.code, rate);
    assert.equal(failure.reason, 'Retry later.');
  }
  const message = 'Account disabled.';
  assert.equal(describeProviderFailure(429, JSON.stringify({ message, detail })).reason, message);
  assert.equal(describeProviderFailure(429, 'Upstream failed. ' + JSON.stringify({ detail })).classification.code, quota);
});

test('the inline array cut trims separators while prose beyond its objects remains evidence', () => {
  const failure = describeProviderFailure(429, 'Invalid option, [{"billing":false}] ' + tooLong);
  assert.equal(failure.reason, 'Invalid option');
  assert.equal(failure.classification.code, context);
});

test('brace prose remains evidence while bare key-value pairs are data', () => {
  for (const prose of ['Option {0} must be one of {quota, rate}.', 'Use {{name}} or {quota (units: tokens)}.']) {
    const failure = describeProviderFailure(429, prose);
    assert.equal(failure.reason, prose);
    assert.equal(failure.classification.code, quota);
  }
  for (const data of [
    '{bad: private-draft, billing: false}', '{x, billing = private-draft}', '{内容: private-draft}',
    '{invalid [headers={"input":"private-draft"}]}', "{invalid {'input': 'private-draft', 'billing': False}}"
  ]) {
    const hidden = describeProviderFailure(429, 'Retry later. ' + data + ' ' + sdkMessage);
    assert.equal(hidden.reason, 'Retry later.');
    assert.equal(hidden.classification.code, context);
  }
});

test('R2 labeled Python dumps stay hidden even when a quoted value contains a closing delimiter', () => {
  const partial = apiKey.slice(0, 18);
  const echo = JSON.stringify({ error: { message: 'private-draft ' + partial + ' quota' } });
  for (const dump of [
    "headers={'X-Vendor': '" + partial + "'} (request id: abc)",
    "Request body: {'model': 'm', 'input': 'private-draft', 'X-Vendor': '" + partial,
    "headers={'note': '} " + echo + "'}",
    "payload=['escaped \\' ] " + echo + "']"
  ]) {
    const failure = describeProviderFailure(429, 'Retry later. ' + dump, [apiKey]);
    assert.equal(failure.reason, 'Retry later.');
    assert.equal(failure.classification.code, rate);
  }
});

test('Python escapes are decoded before masking and only documented fields supply evidence', () => {
  const diagnostic = "{'error': {'message': 'Can\\'t use \\x73ynthetic-corpus-key-2805 \\u263a }', "
    + "'details': [{'reason': 'Insufficient quota.'}], 'extra': (True, False, None, -1.25e+2, 400,)}}";
  const failure = describeProviderFailure(429, diagnostic, [apiKey]);
  assert.equal(failure.reason, "Can't use [redacted] ☺ }");
  assert.equal(failure.classification.code, quota);
  const validation = "[{'msg': 'Invalid field.', 'input': 'billing'}, {'msg': 'context_length_exceeded'}]";
  const fields = describeProviderFailure(429, validation);
  assert.equal(fields.reason, 'Invalid field.');
  assert.equal(fields.classification.code, context);
});

test('invalid, non-diagnostic and over-depth Python literals are excluded as data', () => {
  const nested = depth => "{'error': 'Retry later.', 'extra': " + '['.repeat(depth) + 'None' + ']'.repeat(depth) + '}';
  for (const data of [
    "{'error': 'quota', 'extra': unknown()}",
    "{'billing': False, 'input': 'private-draft'}",
    "['billing', 'private-draft']",
    "[('billing', 'private-draft')]",
    "[{'msg': 'private-draft'}, {'billing': True}]",
    nested(64)
  ]) {
    const failure = describeProviderFailure(429, 'Failed. ' + data + ' ' + sdkMessage);
    assert.equal(failure.reason, 'Failed.');
    assert.equal(failure.classification.code, context);
  }
  assert.equal(describeProviderFailure(429, nested(63)).reason, 'Retry later.');
});
