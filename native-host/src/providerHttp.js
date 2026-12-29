'use strict';

const { providerError } = require('./providerProfile');
const { providerDiagnosticSecrets, sanitizeProviderMessage, sanitizeProviderReason } = require('./providerRedaction');
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length'];
// Parse a complete error before the bridges' smaller forwarding window. Never
// parse or display a byte-truncated JSON string or a partial credential.
const MAX_ERROR_BYTES = 256 * 1024;
const QUOTA_MARKERS = [
  /\b(?:billing|payment required|credit balance)\b/i,
  /\b(?:insufficient|exhausted|depleted|low|no|not enough|out of) (?:account )?(?:quota|balance|credits?)\b/i,
  /\bexceeded (?:your |the )?(?:current )?quota\b/i,
  /\b(?:quota|balance|credits?) (?:(?:is|are|has been) )?(?:insufficient|exhausted|depleted|exceeded|reached|(?:too )?low|empty|used up)\b/i,
  /\bplan (?:(?:is|has been) )?exhausted\b/i,
  /\b(?:quota|usage|credit|spend(?:ing)?|plan) (?:hard )?limit (?:(?:has been|is) )?(?:reached|exceeded|exhausted)\b/i,
  /余额不足|额度不足|配额不足|配额已用尽/
];
const errorContexts = new WeakMap();

function isProviderQuotaError(status, evidence) {
  if (status === 402) return true;
  if (status !== 403 && status !== 429) return false;
  const normalized = evidence.replace(/[_ \t-]+/g, ' ');
  return QUOTA_MARKERS.some(pattern => pattern.test(normalized));
}

// Look only in diagnostic envelopes, including details[].reason. Metadata can
// classify a failure but is never a substitute for a display message.
function quotaEvidence(value, depth = 0) {
  if (!value || depth > 5) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(item => quotaEvidence(item, depth + 1)).join('\n');
  const fields = [value.code, value.error_code, value.type, value.status, value.reason, value.message,
    value.description, value.msg, value.error_description].filter(item => typeof item === 'string');
  for (const nested of [value.error, value.errors, value.detail, value.details]) {
    if (nested) fields.push(quotaEvidence(nested, depth + 1));
  }
  return fields.join('\n');
}

function parseProviderError(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  if (start === -1) return null;
  try {
    return JSON.parse(text.slice(start, text.lastIndexOf('}') + 1));
  } catch (_) {
    return null;
  }
}

function describeProviderFailure(status, value, secrets = [], body = parseProviderError(value)) {
  let reason;
  let evidence;
  if (body) {
    const error = body.error || body.errors?.[0] || body;
    reason = [error.message, body.message, error, error.detail, body.detail, error.description,
      body.error_description, error.msg, error.reason].find(item => typeof item === 'string' && item.trim());
    evidence = quotaEvidence(body);
  } else {
    // Redact before selecting a line so a wrapped Authorization value cannot
    // lose its label. Avoid echoing fragments of malformed JSON.
    evidence = value ? sanitizeProviderMessage(value, secrets, Infinity) : '';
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
      if (!response.ok) {
        const failure = { status: response.status, quota: response.status === 402 };
        if (launch.connectionTest) launch.connectionTest.failure = failure;
        errorContexts.set(response, { failure, secrets: providerDiagnosticSecrets(launch, headers) });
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
function providerResponseText(response, text, oversized = false) {
  const context = errorContexts.get(response);
  if (!context) return text;
  errorContexts.delete(response);
  const { failure, secrets } = context;
  if (oversized) {
    failure.quota = isProviderQuotaError(response.status, text);
    failure.reason = 'The provider returned an oversized error response.';
  } else {
    const body = parseProviderError(text);
    Object.assign(failure, describeProviderFailure(response.status, text, secrets, body));
    if (!failure.quota) {
      // Preserve the error codes and fields used by Chat context recovery and
      // Anthropic request correction while masking the message they forward.
      if (!body) return text && sanitizeProviderMessage(text, secrets, Infinity);
      const target = body.error?.message ? body.error : body;
      if (!target.message) return text;
      const safe = typeof target.message === 'string'
        ? sanitizeProviderMessage(target.message, secrets, Infinity)
        : failure.reason || 'The provider returned an invalid error message.';
      if (safe === target.message) return text;
      target.message = safe;
      return JSON.stringify(body);
    }
  }
  const reason = failure.reason || 'The provider quota or billing limit was reached.';
  return JSON.stringify({ error: { message: failure.quota ? '[provider_quota_exceeded] ' + reason : reason } });
}

// Keep successful bodies unchanged. Drain failed requests on the same idle
// lifecycle but retain only a byte-bounded prefix for oversized diagnostics.
async function readProviderText(response, onActivity = () => {}) {
  if (!response.body) return providerResponseText(response, '');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  const diagnostic = errorContexts.has(response);
  let bytes = 0;
  let complete = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onActivity();
      let chunk = value;
      if (diagnostic) {
        const available = MAX_ERROR_BYTES - bytes;
        bytes += value.byteLength;
        if (available <= 0) continue;
        if (available < value.byteLength) chunk = value.subarray(0, available);
      }
      chunks.push(decoder.decode(chunk, { stream: true }));
    }
    complete = true;
    chunks.push(decoder.decode());
    return providerResponseText(response, chunks.join(''), diagnostic && bytes > MAX_ERROR_BYTES);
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
