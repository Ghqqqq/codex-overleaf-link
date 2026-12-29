'use strict';

const { providerError } = require('./providerProfile');
const { isContextLimitError, hasContextTokenCounts } = require('./providerContextError');
const {
  providerDiagnosticSecrets, providerCodeIsCredential, providerDiagnosticMarker,
  sanitizeProviderEvidence, sanitizeProviderMessage, sanitizeProviderReason
} = require('./providerRedaction');
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length'];
// Keep the existing display budget separate from the bounded diagnostic
// read. A padded envelope can carry the decisive error code after its message.
const MAX_ERROR_BYTES = 256 * 1024;
const MAX_DIAGNOSTIC_CHARS = 2 * 1024 * 1024;
const OVERSIZED_ERROR = 'The provider returned an oversized error response.';
// Bracketed indices, statuses and timestamps can precede the actual error.
const ENVELOPE_START = /\{|\[(?!\s*\d+(?:\s*\]|-))(?=\s*(?:["[{\d\]-]|true|false|null))/;
const FAILURE_MARKERS = /\[(?:provider_[a-z0-9_]+|codex_context_limit)\]/gi;
// A credential such as "limited" can also occur inside the echoed marker.
const MASKED_MARKERS = /\[[a-z0-9_]*\[redacted\](?:[a-z0-9_]|\[redacted\])*\]/gi;
const INLINE_METADATA = /\b(?:request|metadata)\s*[:=]\s*/;
const INLINE_JSON_START = new RegExp(`(?:${INLINE_METADATA.source})?(?:${ENVELOPE_START.source})`, 'gi');
const LABELED_JSON = new RegExp(`${INLINE_METADATA.source}(?:${ENVELOPE_START.source})`, 'i');
const METADATA_PREFIX = new RegExp(`${INLINE_METADATA.source}$`, 'i');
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

// For an envelope beyond the scan budget, keep only complete fields. Close
// open containers at the last structural boundary outside a string. JSON.parse
// still validates the prefix and its result is used for classification only.
function completeFields(prefix) {
  const closing = [];
  let quoted = false;
  let valueString = false;
  let previous = '';
  let end = 0;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i];
    if (quoted && ch === '\\') i++;
    else if (ch === '"') {
      if (!quoted) valueString = previous === ':' || closing.at(-1) === ']' || !closing.length;
      else if (valueString) end = i + 1;
      quoted = !quoted;
    } else if (!quoted) {
      if (/\s/.test(ch)) continue;
      previous = ch;
      if (ch === '{' || ch === '[') {
        if (closing.length >= 64) break;
        closing.push(ch === '{' ? '}' : ']');
        end = i + 1;
      } else if (ch === '}' || ch === ']') {
        if (ch !== closing.pop()) return '';
        end = i + 1;
      } else if (ch === ',') end = i;
    }
  }
  return prefix.slice(0, end) + closing.reverse().join('');
}

// Zero means ordinary brace-delimited prose, -1 an unfinished candidate.
// JSON.parse validates the container types and contents after balancing.
function candidateEnd(text, start, labeled = false) {
  let end = start + 1;
  if (!labeled && text[start] === '{') {
    while (end < text.length && /\s/.test(text[end])) end++;
    if (text[end] !== '"' && text[end] !== '}') return 0;
  }
  let depth = 1;
  let quoted = false;
  while (end < text.length && depth) {
    const ch = text[end++];
    if (quoted && ch === '\\') end++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted) {
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
    }
  }
  return depth ? -1 : end;
}

// Never display the body of a labeled request, including a truncated one.
// Classification can still use diagnostic prose after a closed fragment.
function scanDiagnosticText(text, structured, first) {
  if (!text.includes('{') && !text.includes('[')) return { text, lead: text };
  const pattern = new RegExp(INLINE_JSON_START);
  const label = text.search(LABELED_JSON);
  let lead = label < 0 ? text : text.slice(0, label).trimEnd();
  let tail = text.length;
  while (tail && text[tail - 1] !== ']' && text[tail - 1] !== '}' && /[\s\p{P}]/u.test(text[tail - 1])) tail--;
  let hidden;
  let inlineArrayEnd = 0;
  let lastEnd = 0;
  let previous;
  let valid;
  for (let match; (match = pattern.exec(text));) {
    const start = pattern.lastIndex - 1;
    const labeled = start !== match.index;
    const array = text[start] === '[';
    // Inline arrays can describe fields or allowed values. Still inspect
    // objects inside them, without rebalancing each nested array.
    if (!labeled && array && (start < inlineArrayEnd || text[tail - 1] !== ']')) continue;
    const end = first?.start === start ? first.end : candidateEnd(text, start, labeled);
    if (!end) continue;
    if (end < 0) {
      // An unclosed example can itself precede a truncated request echo.
      const nested = labeled ? -1 : text.slice(start).search(LABELED_JSON);
      if (labeled || nested >= 0) {
        hidden ||= new Uint8Array(text.length);
        hidden.fill(1, labeled ? match.index : start + nested);
      }
      break;
    }
    if (!labeled && array && end !== tail) {
      inlineArrayEnd = end;
      continue;
    }
    pattern.lastIndex = end;
    if (!labeled) {
      if (end - start > MAX_DIAGNOSTIC_CHARS) continue;
      // Only disjoint candidates reach the parser, at most once each.
      const candidate = text.slice(start, end);
      if (candidate !== previous) {
        previous = candidate;
        try { JSON.parse(candidate); valid = true; }
        catch (_) { valid = false; }
      }
      if (!valid) {
        if (first?.start === start) return { text, lead: '', hidden: new Uint8Array(text.length).fill(1) };
        continue;
      }
      // Preserve inline examples and the existing redaction of a decoded
      // message that consists solely of a wrapped header echo.
      if (label < 0 && end === tail && (!structured || start || end !== text.length)) {
        lead = text.slice(0, start).trimEnd();
      }
    }
    hidden ||= new Uint8Array(text.length);
    // A run of adjacent fragments needs only one exclusion in the evidence.
    const from = lastEnd && !text.slice(lastEnd, match.index).trim() ? lastEnd : match.index;
    hidden.fill(1, from, end);
    lastEnd = end;
  }
  return { text, lead, hidden };
}

// A CLI may prefix a real error envelope with a status line. A diagnostic
// followed by request={...} is plain text with unrelated trailing metadata.
function diagnosticParts(source, truncated) {
  const text = source.trim();
  const start = text.startsWith('"') ? 0 : text.search(ENVELOPE_START);
  if (start < 0) return { plain: text };
  const prefix = text.slice(0, start).trimEnd();
  if (prefix && (METADATA_PREFIX.test(prefix) || !/(?:\b\d{3}|\[\d{3}\])(?:[ \t][a-z \t]*)?:?$/i.test(prefix))) {
    return { plain: text };
  }
  if (!truncated && text[start] !== '"') {
    // A status followed by a fragment and more prose is not an envelope.
    // Reuse the candidate boundary in the plain-text scan.
    const end = candidateEnd(text, start);
    if (end <= 0) return {};
    if (end < text.length) return { plain: text, first: { start, end } };
  }
  try {
    const json = text.slice(start);
    const body = JSON.parse(truncated ? completeFields(json) : json);
    if (typeof body === 'string') return { plain: body };
    return { body };
  } catch (_) {
    // Never send a partial or malformed serialized envelope as a reason.
    return {};
  }
}

// Traverse only documented diagnostic fields. Reason and description are
// evidence at any level, never substitutes for the display message.
// Arbitrary metadata keys, request echoes and boolean flags are never evidence.
function collectDiagnosticFields(value, fields, depth = 0) {
  if (!value || depth > 5) return;
  if (typeof value === 'string') {
    fields.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDiagnosticFields(item, fields, depth + 1);
    return;
  }
  for (const item of [value.code, value.error_code, value.type, value.status, value.message, value.reason, value.description]) {
    if (typeof item === 'string') fields.push(item);
  }
  for (const name of ['error', 'errors', 'detail', 'details']) {
    if (value[name]) collectDiagnosticFields(value[name], fields, depth + 1);
  }
}

function diagnosticMessage(body) {
  const error = body.error || body.errors?.[0] || body;
  return [error.message, body.message, error, error.type, error.code, error.status]
    .find(item => typeof item === 'string' && item.trim());
}

// Both HTTP failures and HTTP 200 protocol errors start with decoded fields.
// Match markers only after redaction. Heuristics retain the unabridged
// diagnostic, excluding configured credentials in all their encodings.
function classifyProviderDiagnostic(status, diagnostic, secrets, classify, selected) {
  const fields = [];
  collectDiagnosticFields(diagnostic, fields);
  const raw = fields.join('\n');
  // Balance JSON within each field, then apply the fragment and credential
  // masks together. Reuse the display field's scan for classification.
  let hidden;
  let offset = 0;
  for (const text of fields) {
    const field = text === selected?.text ? selected : scanDiagnosticText(text);
    if (field.hidden) {
      if (fields.length === 1) hidden = field.hidden;
      else {
        hidden ||= new Uint8Array(raw.length);
        hidden.set(field.hidden, offset);
      }
    }
    offset += text.length + 1;
  }
  // The token-count fallback may use masked words but never counts from JSON.
  const hasCounts = hasContextTokenCounts(raw)
    && (!hidden || hasContextTokenCounts(sanitizeProviderEvidence(raw, [], raw.length, hidden)));
  let evidence = sanitizeProviderEvidence(raw, secrets, raw.length, hidden);
  const marker = evidence.includes('[') && providerDiagnosticMarker(evidence);
  if (marker) return { code: marker, explicit: true, fallback: 'Provider operation failed.' };
  if (evidence.includes('[')) evidence = evidence.replace(FAILURE_MARKERS, '');
  if (isProviderQuotaError(status, evidence)) {
    return { code: 'provider_quota_exceeded', fallback: 'The provider quota or billing limit was reached.' };
  }
  if (isContextLimitError(evidence)
    // A word such as "requested" may also be a key. A visible maximum
    // and the two token counts still establish a real context failure.
    || (raw !== evidence && hasCounts && /maximum context length is\s+\d+\s+tokens/i.test(evidence))
    || /\b(?:codex[_-]?context[_-]?limit|(?:model[_-]?)?context[_-]?(?:length|window)[_-]?exceeded)\b/i.test(evidence)) {
    return { code: 'codex_context_limit', fallback: 'The model context limit was exceeded.' };
  }
  if (status === 429) {
    return { code: 'provider_rate_limited', fallback: 'The provider rate limit was reached.' };
  }
  return classify?.(status, evidence);
}

// A display cut may split a credential. Only keep a prefix that matches
// the redaction of the entire, uncut diagnostic.
function sanitizeDiagnosticLead(text, lead, secrets, maxLength) {
  const safe = sanitizeProviderMessage(lead, secrets, maxLength);
  return sanitizeProviderMessage(text, secrets, maxLength).startsWith(safe) ? safe : '';
}

// HTTP 200 protocol errors bypass the HTTP failure reader. Apply the same
// disclosure boundary without changing each bridge's diagnostic budget.
function sanitizeBridgeDiagnostic(value, secrets, maxLength) {
  const text = String(value || '');
  const label = text.search(LABELED_JSON);
  if (label < 0) return sanitizeProviderMessage(text, secrets, maxLength);
  const lead = text.slice(0, label).trimEnd();
  return (lead && sanitizeDiagnosticLead(text, lead, secrets, maxLength))
    || sanitizeProviderMessage('', secrets, maxLength);
}

function displayReason(text, reason, structured, marker, secrets) {
  if (!reason) return '';
  // Protect the original diagnostic before removing markers or CLI lines.
  if (reason !== text) {
    reason = sanitizeDiagnosticLead(text, reason, secrets, Infinity);
    if (!reason) return '';
  } else if (marker || !structured) {
    reason = sanitizeProviderMessage(reason, secrets, Infinity);
  }
  if (marker) reason = reason.replace(FAILURE_MARKERS, '').replace(MASKED_MARKERS, '');
  if (!structured) {
    const lines = reason.trim().split(/\r?\n/);
    reason = lines.findLast(line => /\berror:/i.test(line)) || lines.at(-1);
  }
  return reason && sanitizeProviderReason(reason, secrets);
}

function describeProviderFailure(status, value, secrets = [], classify) {
  const text = String(value || '');
  const truncated = text.length > MAX_DIAGNOSTIC_CHARS;
  const { body, plain = '', first } = diagnosticParts(text.slice(0, MAX_DIAGNOSTIC_CHARS), truncated);
  const diagnosticStatus = body?.error?.status ?? body?.status;
  if (!status && (typeof diagnosticStatus === 'number' || typeof diagnosticStatus === 'string')
    && /^[45]\d\d$/.test(diagnosticStatus)) status = Number(diagnosticStatus);
  const reason = body ? diagnosticMessage(body) : plain;
  const selected = scanDiagnosticText(reason || '', !!body, first);
  const classification = classifyProviderDiagnostic(status, body || plain, secrets, classify, selected);
  // Keep a small, completely decoded context reason for typed recovery even
  // if unrelated padding made the envelope too large for normal display.
  const smallContext = classification?.code === 'codex_context_limit' && reason && Buffer.byteLength(reason) <= MAX_ERROR_BYTES;
  const oversized = truncated || (!smallContext && Buffer.byteLength(text) > MAX_ERROR_BYTES);
  return {
    status,
    quota: classification?.code === 'provider_quota_exceeded',
    classification,
    reason: oversized ? sanitizeProviderReason(OVERSIZED_ERROR, secrets)
      : displayReason(reason, selected.lead, !!body, classification?.explicit, secrets)
  };
}

// Profile validation accepts some names that Fetch rejects. Keep the
// bridge available and report the failure only on an upstream request.
function prepareProviderHeaders(launch, init) {
  let headers;
  try { headers = new Headers(init); }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    headers = null;
  }
  return { headers, secrets: providerDiagnosticSecrets(launch, headers) };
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
  if (options.headers === null) throw providerError('provider_bridge_failed', 'The provider request headers are invalid.');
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
  return failure.quota ? JSON.stringify({ error: { message: classifiedMessage(failure, secrets) } }) : text;
}

// Only the HTTP reader supplies these codes. Never exempt marker-shaped
// upstream text from masking, or pass a trusted marker to the sanitizer.
function classifiedMessage({ classification, reason }, secrets) {
  if (providerCodeIsCredential(classification.code, secrets)) return reason || classification.fallback;
  return `[${classification.code}] ${reason || classification.fallback}`;
}

// No bridge accepts serialized input for display. The shared reader already
// selected and sanitized the decoded diagnostic with the actual wire headers.
function providerBridgeMessage(response, typedContext = false) {
  const { failure, secrets } = errorContexts.get(response) || {};
  errorContexts.delete(response);
  const code = failure?.classification?.code;
  if (typedContext && code === 'codex_context_limit') {
    return { code, message: failure.reason || failure.classification.fallback };
  }
  if (code && (failure.classification.explicit || failure.quota || failure.status === 429 || code === 'codex_context_limit')) {
    return { code, message: classifiedMessage(failure, secrets) };
  }
  return { message: failure?.reason || 'Provider returned HTTP ' + response.status + '.' };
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

module.exports = {
  classifyProviderDiagnostic, describeProviderFailure, prepareProviderHeaders, sanitizeBridgeDiagnostic,
  fetchProvider, providerBridgeMessage, readProviderText, readProviderJson
};
