'use strict';

const { providerError } = require('./providerProfile');
const { sanitizeProviderMessage, sanitizeProviderReason } = require('./providerRedaction');
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length'];
const MAX_ERROR_BYTES = 64 * 1024; // Same diagnostic window as the three bridges.
// Match AgentTranscript's billing and plan limits plus balance errors.
const QUOTA_MARKERS = /quota|billing|credits?(?![a-z])|balance(?![a-z])|(?:usage|credit|spend(?:ing)?)[_ -]?(?:hard[_ -]?)?limit|(?:^|[^a-z])plan.{0,40}(?:limit|exhausted)|余额不足|额度不足|配额不足/i;
const errorContexts = new WeakMap();

function isProviderQuotaError(status, evidence) {
  return status === 402 || ([403, 429].includes(status) && QUOTA_MARKERS.test(evidence));
}

// The CLI may wrap an upstream error in a log line. Only display diagnostic
// fields, never a serialized request, headers, or the entire CLI transcript.
function providerErrorFields(text) {
  const start = text.indexOf('{');
  if (start === -1) return null;
  try {
    const body = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1));
    const error = body.error || body.errors?.[0] || body;
    return [error.message, body.message, error, error.detail, body.detail, error.reason,
      error.description, body.error_description, error.msg, error.code, body.code,
      error.error_code, body.error_code, error.type, body.type]
      .filter(item => typeof item === 'string' && item.trim());
  } catch (_) {
    return null;
  }
}

function describeProviderFailure(status, value, secrets = []) {
  const text = String(value || '').trim();
  const fields = providerErrorFields(text);
  let reason;
  let evidence;
  if (fields) {
    reason = fields[0];
    evidence = fields.length ? fields.join('\n') : text;
  } else {
    // Redact before selecting a line so a wrapped Authorization value cannot
    // lose its label. Avoid echoing fragments of malformed JSON.
    evidence = text && sanitizeProviderMessage(text, secrets, Infinity);
    const lines = evidence.split('{', 1)[0].trim().split(/\r?\n/);
    reason = lines.findLast(line => /\berror:/i.test(line)) || lines.at(-1);
  }
  return {
    status,
    quota: isProviderQuotaError(status, evidence),
    reason: reason ? sanitizeProviderReason(reason, secrets) : ''
  };
}

function carriesEndpointCredentials(headers, launch) {
  const namedHeader = String(launch.apiKeyHeaderName || '').toLowerCase();
  return [...headers].some(([name, value]) => value && (
    name === namedHeader
    || /(?:^|[-_])(?:authorization|auth|api[-_]?key|token|secret|cookie|credential|password|signature)(?:$|[-_])/i.test(name)
    || launch.apiKey && value.includes(launch.apiKey)
  ));
}

// Fetch's method/body redirect rules remain intact. Credentials configured for
// this endpoint never authorize a request to a different origin.
async function fetchProvider(url, options, launch = {}) {
  if (launch.connectionTest) launch.connectionTest.failure = null;
  let current = new URL(url);
  let method = String(options.method || 'GET').toUpperCase();
  let body = options.body;
  const headers = new Headers(options.headers);
  const credentialed = carriesEndpointCredentials(headers, launch);
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetch(current, { ...options, method, body, headers, redirect: 'manual' });
    const location = response.headers.get('location');
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      if (!response.ok && (launch.connectionTest || [402, 403, 429].includes(response.status))) {
        const failure = { status: response.status, quota: response.status === 402 };
        if (launch.connectionTest) launch.connectionTest.failure = failure;
        errorContexts.set(response, { failure, apiKey: launch.apiKey });
      }
      return response;
    }
    await response.body?.cancel().catch(() => {});
    if (redirects >= 20) throw providerError('provider_upstream_error', 'The provider exceeded the redirect limit.');
    let next;
    try { next = new URL(location, current); }
    catch (_) { throw providerError('provider_upstream_error', 'The provider returned an invalid redirect.'); }
    if (!['http:', 'https:'].includes(next.protocol) || next.username || next.password) {
      throw providerError('provider_upstream_error', 'The provider returned an unsupported redirect.');
    }
    if (credentialed && next.origin !== current.origin) {
      throw providerError('provider_upstream_error', 'The provider redirected to a different origin; endpoint credentials were not forwarded.');
    }
    if ((response.status === 301 || response.status === 302) && method === 'POST'
      || response.status === 303 && method !== 'GET' && method !== 'HEAD') {
      method = 'GET';
      body = undefined;
      for (const name of BODY_HEADERS) headers.delete(name);
    }
    current = next;
  }
}

// The bridges forward only error.message, and the CLI can discard even that.
// Retain the sanitized failure for this probe only, using the same body read
// and idle deadline as the bridge. Preserve a quota marker for ordinary runs.
function providerResponseText(response, text) {
  const context = errorContexts.get(response);
  if (!context) return text;
  errorContexts.delete(response);
  const { failure, apiKey } = context;
  // Never take a partial credential from an oversized error body.
  if (text.length > MAX_ERROR_BYTES) failure.quota = isProviderQuotaError(response.status, text);
  else Object.assign(failure, describeProviderFailure(response.status, text, [apiKey]));
  if (!failure.quota) return text;
  const reason = failure.reason || 'The provider quota or billing limit was reached.';
  return JSON.stringify({ error: { message: '[provider_quota_exceeded] ' + reason } });
}

// Preserve ordinary Response.text()/json() capacity and UTF-8 semantics while
// reporting each body chunk to the existing idle lifecycle. Compact/SSE limits
// remain in their own readers; this does not introduce a new response cap.
async function readProviderText(response, onActivity = () => {}) {
  if (!response.body) return providerResponseText(response, '');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let complete = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onActivity();
      chunks.push(decoder.decode(value, { stream: true }));
    }
    complete = true;
    chunks.push(decoder.decode());
    return providerResponseText(response, chunks.join(''));
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readProviderJson(response, onActivity) {
  const text = await readProviderText(response, onActivity);
  try { return JSON.parse(text); }
  catch (_) { throw providerError('provider_response_invalid', 'The provider returned an invalid JSON response.'); }
}

module.exports = { describeProviderFailure, fetchProvider, readProviderText, readProviderJson };
