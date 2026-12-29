'use strict';

const { providerError } = require('./providerProfile');
const { isContextLimitError } = require('./providerContextError');
const { providerDiagnosticSecrets, sanitizeProviderMessage, sanitizeProviderReason } = require('./providerRedaction');
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length'];
// Parse a complete error before the bridges' smaller forwarding window. Never
// parse or display a byte-truncated JSON string or a partial credential.
const MAX_ERROR_BYTES = 256 * 1024;
const QUOTA_MARKERS = /\b(?:quota|credits?|balance|billing|payment required|top up)\b|余额|额度|配额/i;
const LIMIT_REACHED = /\b(?:usage|spend(?:ing)?|plan) (?:hard )?limit (?:(?:has been|is) )?(?:reached|exceeded)\b/i;
// RESOURCE_EXHAUSTED also describes throttling, including on a named plan.
const PLAN_EXHAUSTED = /\b(?:plan(?: (?:hard )?limit)?(?: is| has been)? exhausted|exhausted (?:your |the )?plan)\b/i;
const errorContexts = new WeakMap();

function isProviderQuotaError(status, evidence) {
  if (status === 402) return true;
  if (status !== 403 && status !== 429) return false;
  const normalized = evidence.replace(/[_ \t-]+/g, ' ');
  return QUOTA_MARKERS.test(normalized) || LIMIT_REACHED.test(normalized) || PLAN_EXHAUSTED.test(normalized);
}

// Look only in diagnostic envelopes, including details[].reason. Metadata can
// classify a failure but is never a substitute for a display message.
function diagnosticEvidence(value, depth = 0) {
  if (!value || depth > 5) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(item => diagnosticEvidence(item, depth + 1)).join('\n');
  const fields = [value.code, value.error_code, value.type, value.status, value.reason, value.message,
    value.description, value.msg, value.error_description].filter(item => typeof item === 'string');
  for (const nested of [value.error, value.errors, value.detail, value.details]) {
    if (nested) fields.push(diagnosticEvidence(nested, depth + 1));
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

// Classify the full diagnostics, never a redacted or display-sized excerpt.
// Keep the same narrow legacy context forms recognized by the panel even
// when a CLI wrapper or a second diagnostic field surrounds the error code.
function classifyUpstreamFailure(status, body, evidence) {
  if (isProviderQuotaError(status, evidence)) {
    return { code: 'provider_quota_exceeded', fallback: 'The provider quota or billing limit was reached.' };
  }
  if (isContextLimitError(body) || isContextLimitError(evidence)
    || /\b(?:codex_context_limit|context_length_exceeded|context_window_exceeded)\b/i.test(evidence)
    || /maximum context length is \d+ tokens[\s\S]*?resulted in \d+ tokens/i.test(evidence)) {
    return { code: 'codex_context_limit', fallback: 'The model context limit was exceeded.' };
  }
  if (status === 429) {
    return { code: 'provider_rate_limited', fallback: 'The provider rate limit was reached.' };
  }
  return null;
}

function describeProviderFailure(status, value, secrets = [], classify) {
  const text = String(value || '');
  const oversized = Buffer.byteLength(text) > MAX_ERROR_BYTES;
  const body = oversized ? null : parseProviderError(text);
  const evidence = body ? diagnosticEvidence(body) : text;
  const upstream = classifyUpstreamFailure(status, body, evidence);
  const classification = upstream || classify?.(status, evidence);
  let reason;
  if (oversized) {
    // Still examine the complete raw text above, but never parse or forward
    // a fragment of an oversized JSON body or of a reflected credential.
    reason = 'The provider returned an oversized error response.';
  } else if (body) {
    const error = body.error || body.errors?.[0] || body;
    reason = [error.message, body.message, error, error.detail, body.detail, error.description,
      body.error_description, error.msg, error.reason].find(item => typeof item === 'string' && item.trim());
  } else {
    // Redact before selecting a line so a wrapped Authorization value cannot
    // lose its label. Avoid echoing fragments of malformed JSON.
    const safe = evidence && sanitizeProviderMessage(evidence, secrets, Infinity);
    const lines = safe.split('{', 1)[0].trim().split(/\r?\n/);
    reason = lines.findLast(line => /\berror:/i.test(line)) || lines.at(-1);
  }
  return {
    status,
    quota: upstream?.code === 'provider_quota_exceeded',
    classification,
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
        errorContexts.set(response, {
          failure, classify: launch.connectionTest?.classify, secrets: providerDiagnosticSecrets(launch, headers)
        });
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

// The CLI can discard the upstream reason. The bridge and its connection
// probe share one classification from the same complete, activity-aware read.
function providerResponseText(response, text) {
  const context = errorContexts.get(response);
  if (!context) return text;
  const { failure, secrets, classify } = context;
  Object.assign(failure, describeProviderFailure(response.status, text, secrets, classify));
  // Preserve the quota-only rewrite. Protocol recovery and Anthropic
  // correction still consume the original bytes for every other status.
  return failure.quota ? JSON.stringify({ error: { message: classifiedMessage(failure) } }) : text;
}

// Only the HTTP reader supplies these codes. Never exempt marker-shaped
// upstream text from masking, or pass a trusted marker to the sanitizer.
function classifiedMessage({ classification, reason }) {
  return `[${classification.code}] ${reason || classification.fallback}`;
}

function providerBridgeMessage(response, message, secrets, typedContextMessage) {
  const context = errorContexts.get(response);
  errorContexts.delete(response);
  const failure = context?.failure;
  const code = failure?.classification?.code;
  const diagnosticSecrets = context?.secrets || secrets;
  // Chat already carries the code in its typed JSON/SSE envelope. Use the
  // actual wire credentials here too, without adding an in-band marker.
  if (code === 'codex_context_limit' && typedContextMessage !== undefined) {
    return { code, message: sanitizeProviderMessage(typedContextMessage, diagnosticSecrets) };
  }
  if (code && (failure.quota || failure.status === 429 || code === 'codex_context_limit')) {
    return { code, message: classifiedMessage(failure) };
  }
  return { message: sanitizeProviderMessage(message, diagnosticSecrets) };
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

module.exports = { describeProviderFailure, fetchProvider, providerBridgeMessage, readProviderText, readProviderJson };
