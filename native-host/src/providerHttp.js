'use strict';

const { STATUS_CODES } = require('node:http');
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
const MAX_LITERAL_DEPTH = 64;
const OVERSIZED_ERROR = 'The provider returned an oversized error response.';
// Match a label only at a fragment boundary. HTTP reason phrases (including
// their last two words for longer phrases) and status codes are prose.
const LABEL = /(?:[\w-]+[ \t]+)?[\w-]+(?:[ \t]*\([^()\r\n]*\))?\s*[:=]\s*/y;
const FRAGMENT_LABEL = new RegExp('(?<=(' + LABEL.source + '))', 'y');
const STATUS_PHRASES = new Set(Object.values(STATUS_CODES).map(phrase => phrase.toLowerCase()));
const STATUS_LABELS = new Set([...STATUS_PHRASES].map(phrase => phrase.split(' ').slice(-2).join(' ')));
const BRACKETED_PROSE = /\[\s*(?:\d+|\d{4}-\d\d-\d\d(?:[ T][\d:.+Z-]+)?|provider_\w+|codex_context_limit|redacted)\s*\]/iy;
const ARRAY_OPEN = /\[\s*(?=["[{\d\]-]|true|false|null)/y;
const ARRAY_TRAILER = /^[\s.,;:!?]*$/;
const TRAILER_GROUP = /[\s.,;:!?]+|\([^()]*\)/y;
const TRAILER_VALUE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;!?()[\]{}"']+/y;
const OBJECT_OPEN = /\{\s*["}]/y;
const LITERAL_PREFIX = /[\s[({]*/y;
const BARE_KEY = /(?<=[_\p{ID_Start}]\p{ID_Continue}*\s*)[:=]/uy;
const ENVELOPE_FIELD = /"error"\s*:\s*["{]|"(?:message|detail|description)"\s*:|\\u/;
const DIAGNOSTIC_FIELDS = ['code', 'error_code', 'type', 'status', 'message', 'reason', 'description'];
const DIAGNOSTIC_GROUPS = ['error', 'errors', 'detail', 'details'];
const DIAGNOSTIC_KEYS = new Set([...DIAGNOSTIC_FIELDS, ...DIAGNOSTIC_GROUPS, 'param', 'object', 'request_id', 'msg', 'loc']);
const FAILURE_MARKERS = /\[(?:provider_[a-z0-9_]+|codex_context_limit)\]/gi;
// A credential such as "limited" can also occur inside the echoed marker.
const MASKED_MARKERS = /\[[a-z0-9_]*\[redacted\](?:[a-z0-9_]|\[redacted\])*\]/gi;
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

function isStatusLabel(label) {
  if (!label.trimEnd().endsWith(':')) return false;
  const words = label.slice(0, label.search(/[:(]/)).trim().toLowerCase().replace(/[ \t]+/g, ' ');
  return /\b(?:error|\d{3})$/.test(words) || STATUS_LABELS.has(words.replace(/^\d{3} /, ''));
}

function fragmentStart(text, at) {
  if (!at || !/[:=\s]/.test(text[at - 1])) return at;
  FRAGMENT_LABEL.lastIndex = at;
  const label = FRAGMENT_LABEL.exec(text)?.[1];
  return label && !isStatusLabel(label) ? at - label.length : at;
}

// A label only sees the end of an HTTP phrase. For ambiguous fragments
// the entire prefix must be status wording, never an example ending in a status.
function isStatusPrefix(prefix) {
  let words = prefix.toLowerCase().replace(/\s+/g, ' ').replace(/ ?[:-]$/, '');
  const qualifier = words.indexOf('(');
  if (qualifier >= 0) {
    if (!/^(?:\([^()]*\) ?)+$/.test(words.slice(qualifier))) return false;
    words = words.slice(0, qualifier).trimEnd();
  }
  const status = /^(?:(?:http(?:\/[\d.]+)? |error code: ?)?\d{3}|\[ ?\d{3} ?\])(?: (.+))?$/.exec(words);
  return status ? !status[1] || STATUS_PHRASES.has(status[1]) : words === 'error' || STATUS_PHRASES.has(words);
}

// Consume the entire suffix without interpreting any of its values as
// evidence. Unlabeled prose or an incomplete value disqualifies the object.
function isDiagnosticTrailer(text, at) {
  while (at < text.length) {
    TRAILER_GROUP.lastIndex = at;
    if (TRAILER_GROUP.test(text)) {
      at = TRAILER_GROUP.lastIndex;
      continue;
    }
    LABEL.lastIndex = at;
    const label = LABEL.exec(text)?.[0];
    if (!label || isStatusLabel(label)) return false;
    at = LABEL.lastIndex;
    if (text[at] === '{' || text[at] === '[') {
      at = candidateEnd(text, at).end;
      if (at < 0) return false;
    } else {
      TRAILER_VALUE.lastIndex = at;
      if (!TRAILER_VALUE.test(text)) return false;
      at = TRAILER_VALUE.lastIndex;
    }
  }
  return true;
}

// Only an oversized input may use a partial envelope for evidence. Remember
// the last complete field while balancing, never a prefix of a string value.
function candidateEnd(text, start, partial, nestedLiteral) {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 1;
  let quote = '';
  let prose = !!nestedLiteral;
  let nested = 0;
  let previous = open;
  let valueString = false;
  if (partial) {
    partial.closing = [close];
    partial.end = start + 1;
  }
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) {
        quote = '';
        if (partial && valueString) partial.end = i + 1;
      }
      continue;
    }
    if (ch === '"' || (ch === "'" && (!prose || !/\w/.test(text[i - 1])))) {
      quote = ch;
      if (partial) valueString = previous === ':' || partial.closing.at(-1) === ']';
      continue;
    }
    if (ch === open) depth++;
    if (ch === close && --depth === 0) return { end: i + 1, prose };
    // Preserve placeholders and option sets. A surrounding pair of braces
    // must never make a nested data dump safe to display.
    if (prose) {
      if ((ch === '{' || ch === '[') && (nestedLiteral(i) || fragmentStart(text, i) !== i)) prose = false;
      else if (ch === '[' || ch === '(') nested++;
      else if (nested && (ch === ']' || ch === ')')) nested--;
      else if (!nested && (ch === ':' || ch === '=')) {
        BARE_KEY.lastIndex = i;
        if (BARE_KEY.test(text)) prose = false;
      }
    }
    if (!partial || /\s/.test(ch)) continue;
    previous = ch;
    if (ch === '{' || ch === '[') {
      if (partial.closing.length >= MAX_LITERAL_DEPTH) break;
      partial.closing.push(ch === '{' ? '}' : ']');
      partial.end = i + 1;
    } else if (ch === '}' || ch === ']') {
      if (ch !== partial.closing.pop()) { partial.end = 0; break; }
      partial.end = i + 1;
    } else if (ch === ',') partial.end = i;
  }
  return { end: -1, prose: false };
}

function parseFragment(text) {
  try { return JSON.parse(text); }
  catch (_) { return null; }
}

function isValidationList(value) {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item?.msg === 'string');
}

function isErrorEnvelope(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  return typeof body.error === 'string'
    || (body.error && typeof body.error === 'object' && !Array.isArray(body.error))
    || ('message' in body && ('code' in body || 'type' in body || 'status' in body))
    || (typeof body.detail === 'string' && !DIAGNOSTIC_FIELDS.some(name => name in body)
      && !DIAGNOSTIC_GROUPS.some(name => name !== 'detail' && name in body));
}

// Established error shapes can include provider-specific metadata. A
// message alone is ambiguous when any key belongs to a request or dump.
function isDiagnosticEnvelope(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const message = [body.message, body.detail, body.description].some(value => typeof value === 'string' && value.trim());
  return (message || isValidationList(body.detail) || isErrorEnvelope(body))
    && Object.keys(body).every(key => DIAGNOSTIC_KEYS.has(key));
}

// Python SDKs include repr() output in otherwise plain diagnostics. Read only
// literal values from the bounded fragment. Undefined signals invalid syntax.
const PYTHON_ATOM = /True|False|None|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const PYTHON_ESCAPES = { '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const PYTHON_CODE = /x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[0-7]{1,3}/y;

function pythonEnvelope(text) {
  let i = 0;
  function peek() {
    while (i < text.length && /\s/.test(text[i])) i++;
    return text[i];
  }
  function readString() {
    const quote = text[i++];
    let start = i;
    let value = '';
    while (i < text.length) {
      const ch = text[i++];
      if (ch === quote) return value + text.slice(start, i - 1);
      if (ch === '\n' || ch === '\r') return;
      if (ch !== '\\') continue;
      value += text.slice(start, i - 1);
      const escaped = PYTHON_ESCAPES[text[i]];
      if (escaped !== undefined) {
        value += escaped;
        i++;
      } else {
        PYTHON_CODE.lastIndex = i;
        const code = PYTHON_CODE.exec(text)?.[0];
        if (!code) return;
        const point = /[xuU]/.test(code[0]) ? parseInt(code.slice(1), 16) : parseInt(code, 8);
        if (point > 0x10ffff) return;
        value += String.fromCodePoint(point);
        i += code.length;
      }
      start = i;
    }
  }
  function read(depth) {
    const ch = peek();
    if (ch === "'" || ch === '"') return readString();
    if (ch !== '{' && ch !== '[' && ch !== '(') {
      PYTHON_ATOM.lastIndex = i;
      const atom = PYTHON_ATOM.exec(text)?.[0];
      if (!atom) return;
      i += atom.length;
      if (atom === 'None') return null;
      if (atom === 'True' || atom === 'False') return atom === 'True';
      const number = Number(atom);
      return Number.isFinite(number) ? number : undefined;
    }
    if (depth >= MAX_LITERAL_DEPTH) return;
    i++;
    const dict = ch === '{';
    const close = dict ? '}' : ch === '[' ? ']' : ')';
    const result = dict ? Object.create(null) : [];
    while (peek() !== close) {
      let key;
      if (dict) {
        if (text[i] !== "'" && text[i] !== '"') return;
        key = readString();
        if (key === undefined || peek() !== ':') return;
        i++;
      }
      const item = read(depth + 1);
      if (item === undefined) return;
      if (dict) result[key] = item;
      else result.push(item);
      if (peek() !== ',') break;
      i++;
    }
    if (text[i++] === close) return result;
  }
  const body = read(0);
  if (i !== text.length) return;
  return isValidationList(body) ? { detail: body } : body;
}

// One cursor over disjoint candidates. Display stops at the first dump, but
// the evidence mask ends at each closing delimiter. An actual error envelope
// supersedes both, even after a status line or an earlier unrelated object.
function scanDiagnosticText(text, truncated = false) {
  if (!text.includes('{') && !text.includes('[')) return { text, lead: text };
  let cut = text.length;
  let hidden;
  let lastEnd = 0;
  let rejected;
  let prefixEnd = 0;
  let arrayStart = 0;
  let arrayEnd = 0;
  let inlineCut = text.length;
  let depth = 0;
  let quoted = false;
  function standaloneEnvelope(value, start, end) {
    const prefix = text.slice(0, start).trim();
    if (prefix && !isStatusPrefix(prefix)) return;
    if (!Array.isArray(value)) {
      if (isDiagnosticEnvelope(value) && (end < 0 || isDiagnosticTrailer(text, end))) return value;
      return;
    }
    if (truncated || !value.length || !ARRAY_TRAILER.test(text.slice(end))) return;
    // Only a standalone array can carry provider-specific metadata. Every
    // item must be an envelope even though only the first supplies evidence.
    const whole = !prefix && !text.slice(end).trim();
    if (value.every(item => (whole && isErrorEnvelope(item)) || isDiagnosticEnvelope(item))) return value[0];
  }
  function literalKind(at) {
    // A Python validation list can start with several opening delimiters.
    // Inspect each run once, even for deeply nested or unmatched brackets.
    if (at >= prefixEnd) {
      LITERAL_PREFIX.lastIndex = at + 1;
      LITERAL_PREFIX.test(text);
      prefixEnd = LITERAL_PREFIX.lastIndex;
    }
    if (text[prefixEnd] === "'") return 'python';
    OBJECT_OPEN.lastIndex = at;
    if (text[at] === '{' && OBJECT_OPEN.test(text)) return 'json';
  }
  function exclude(start, end, label = start) {
    cut = Math.min(cut, label);
    hidden ||= new Uint8Array(text.length);
    // Coalesce adjacent dumps into a single gap in classification evidence.
    if (lastEnd && lastEnd < start && !text.slice(lastEnd, start).trim()) start = lastEnd;
    hidden.fill(1, start, end);
    lastEnd = end;
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (depth && ch === '"') quoted = !quoted;
    if (quoted && ch === '\\') { i++; continue; }
    if (ch === ']' && depth && !quoted && --depth === 0) arrayEnd = i + 1;
    if (ch !== '{' && ch !== '[') continue;
    const start = fragmentStart(text, i);
    const labeled = start !== i;
    if (ch === '[' && quoted && !labeled) continue;
    const kind = labeled ? null : literalKind(i);
    if (ch === '[' && kind !== 'python') {
      if (!depth || labeled) {
        BRACKETED_PROSE.lastIndex = i;
        if (BRACKETED_PROSE.test(text)) continue;
      }
      if (!labeled) {
        // Inline alternatives, field paths and status/timestamp brackets
        // remain prose. Track a possible final array without re-scanning it.
        if (!depth) {
          ARRAY_OPEN.lastIndex = i;
          if ((i && /[\w\]]/.test(text[i - 1])) || !ARRAY_OPEN.test(text)) continue;
          arrayStart = i;
        }
        depth++;
        continue;
      }
    }
    const partial = truncated && kind === 'json' && !depth ? {} : null;
    const { end, prose } = candidateEnd(text, i, partial, labeled || kind ? null : literalKind);
    if (prose) {
      i = end - 1;
      continue;
    }
    if (kind && !depth && (end > 0 || partial?.end)) {
      const python = kind === 'python';
      const whole = !python && !lastEnd && !text.slice(0, i).trim() && (end < 0 || !text.slice(end).trim());
      const candidate = end > 0 ? text.slice(i, end)
        : text.slice(i, partial.end) + partial.closing.reverse().join('');
      // Most objects cannot be envelopes. Avoid throwing a parser exception
      // for every copy of the same malformed fragment in a diagnostic.
      if (whole || (candidate !== rejected && (python || ENVELOPE_FIELD.test(candidate)))) {
        const body = python ? pythonEnvelope(candidate) : parseFragment(candidate);
        if (body && (whole || isErrorEnvelope(body))) return { body, start: i, hidden };
        if (body && !lastEnd) {
          const envelope = standaloneEnvelope(body, i, end);
          if (envelope) return { body: envelope, start: i };
        }
        rejected = candidate;
      }
    }
    if (depth && ch === '{') inlineCut = Math.min(inlineCut, arrayStart);
    exclude(i, end < 0 ? text.length : end, start);
    if (end < 0) break;
    i = end - 1;
  }
  if (arrayEnd > arrayStart && ARRAY_TRAILER.test(text.slice(arrayEnd))) {
    const items = parseFragment(text.slice(arrayStart, arrayEnd));
    // Gemini wraps its error in a top-level array. A trailing example or
    // request dump remains excluded, even if it also contains an error.
    if (Array.isArray(items)) {
      const body = standaloneEnvelope(items, arrayStart, arrayEnd);
      if (body) return { body, start: arrayStart };
      exclude(arrayStart, arrayEnd);
    }
  }
  // A cut inside an inline array would leave an unmatched opening bracket.
  // Only adjust the display. Prose after a closed object is still evidence.
  if (inlineCut < cut) {
    cut = inlineCut;
    while (cut && /[\s\p{Pd}\p{Po}]/u.test(text[cut - 1])) cut--;
  }
  return { text, lead: cut === text.length ? text : text.slice(0, cut).trimEnd(), hidden };
}

function diagnosticMessage(body) {
  const error = body.error || body.errors?.[0] || body;
  const detail = Array.isArray(error.detail) ? error.detail[0]?.msg : error.detail;
  const description = value => typeof value.description === 'string' && isDiagnosticEnvelope(value) && value.description;
  return [error.message, body.message, error, detail, description(error), description(body), error.type, error.code, error.status]
    .find(item => typeof item === 'string' && item.trim());
}

// Use only documented fields. Each decoded string gets its own scan, shared
// between classification and display. A message can itself wrap an envelope.
function diagnosticParts(source, truncated = false) {
  const root = typeof source === 'string' ? scanDiagnosticText(source, truncated) : { body: source };
  if (!root.body) return { root, fields: [root], selected: root };
  const fields = [];
  let selected;
  let remaining = MAX_DIAGNOSTIC_CHARS;
  function collect(value, message, depth, decoded = false, group) {
    if (!value || depth > 5 || (!decoded && !remaining)) return;
    if (typeof value === 'string') {
      // An already decoded protocol response may be much larger than a
      // diagnostic. Charge each field once, including any embedded envelope.
      const text = decoded ? value : value.slice(0, remaining);
      if (!decoded) remaining -= text.length;
      const field = scanDiagnosticText(text, text.length < value.length);
      const display = value === message;
      if (display && text.length < value.length) selected = { text: OVERSIZED_ERROR, lead: OVERSIZED_ERROR };
      if (!field.body) {
        fields.push(field);
        if (display && text === value) selected = field;
        return;
      }
      const nested = display && text === value ? diagnosticMessage(field.body) : undefined;
      if (display && !nested && text === value) selected = { text: '[redacted]', lead: '[redacted]' };
      return collect(field.body, nested, depth + 1, true);
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        // FastAPI validation entries use msg. Never promote arbitrary msg
        // keys from the request, validation input, or other error groups.
        if (group === 'detail' && typeof item?.msg === 'string') collect(item.msg, message, depth + 1, decoded);
        collect(item, message, depth + 1, decoded);
      }
      return;
    }
    for (const name of DIAGNOSTIC_FIELDS) {
      if (typeof value[name] === 'string') collect(value[name], message, depth, decoded);
    }
    for (const name of DIAGNOSTIC_GROUPS) {
      if (value[name]) collect(value[name], message, depth + 1, decoded, name);
    }
  }
  collect(root.body, diagnosticMessage(root.body), 0);
  return { root, fields, selected };
}

function classifyProviderDiagnostic(status, fields, secrets, classify) {
  const raw = fields.map(field => field.text).join('\n');
  // Apply fragment and credential masks together on the original text so
  // cutting out metadata can never split a credential into evidence.
  let hidden;
  let offset = 0;
  for (const field of fields) {
    if (field.hidden) {
      if (fields.length === 1) hidden = field.hidden;
      else {
        hidden ||= new Uint8Array(raw.length);
        hidden.set(field.hidden, offset);
      }
    }
    offset += field.text.length + 1;
  }
  // The token-count fallback may use masked words but never counts from JSON.
  const hasCounts = hasContextTokenCounts(raw)
    && (!hidden || hasContextTokenCounts(sanitizeProviderEvidence(raw, [], raw.length, hidden)));
  let evidence = sanitizeProviderEvidence(raw, secrets, raw.length, hidden);
  const marker = /\[(?:provider_|codex_)/i.test(evidence) && providerDiagnosticMarker(evidence);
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

// HTTP 200 protocol errors keep each bridge's existing display budget.
function bridgeReason(selected, secrets, maxLength) {
  if (!selected?.lead) return sanitizeProviderMessage('', secrets, maxLength);
  if (selected.lead === selected.text) return sanitizeProviderMessage(selected.text, secrets, maxLength);
  return sanitizeDiagnosticLead(selected.text, selected.lead, secrets, maxLength)
    || sanitizeProviderMessage('', secrets, maxLength);
}

function sanitizeBridgeDiagnostic(value, secrets, maxLength) {
  const text = String(value || '');
  if (text.length > MAX_DIAGNOSTIC_CHARS) return sanitizeProviderMessage(OVERSIZED_ERROR, secrets, maxLength);
  return bridgeReason(diagnosticParts(text).selected, secrets, maxLength);
}

function describeChatDiagnostic(detail, secrets) {
  const { fields, selected } = diagnosticParts(typeof detail === 'string' ? { message: detail } : detail);
  const classification = classifyProviderDiagnostic(200, fields, secrets);
  return { classification, message: bridgeReason(selected, secrets) };
}

function displayReason(selected, structured, marker, secrets) {
  if (!selected) return '';
  const { text, lead } = selected;
  if (!lead) return structured ? sanitizeProviderReason('[redacted]', secrets) : '';
  // Protect the original diagnostic before removing markers or CLI lines.
  let reason = lead;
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

function describeProviderFailure(status, value, secrets = [], classify, readStatus) {
  const text = String(value || '');
  const truncated = text.length > MAX_DIAGNOSTIC_CHARS;
  let source = text.slice(0, MAX_DIAGNOSTIC_CHARS).trim();
  if (source.startsWith('"') && source.endsWith('"')) source = truncated ? '' : parseFragment(source) || '';
  const { root, fields, selected } = diagnosticParts(source, truncated);
  if (!status && readStatus) {
    // The CLI may retain an HTTP status outside an envelope. Exclude the
    // same data fragments and credentials as for the rest of the evidence.
    status = readStatus(sanitizeProviderEvidence(source, secrets, root.start, root.hidden?.slice()));
  }
  const diagnosticStatus = root.body?.error?.status ?? root.body?.status;
  if (!status && (typeof diagnosticStatus === 'number' || typeof diagnosticStatus === 'string')
    && /^[45]\d\d$/.test(diagnosticStatus)) status = Number(diagnosticStatus);
  const classification = classifyProviderDiagnostic(status, fields, secrets, classify);
  // Keep a small, completely decoded context reason for typed recovery even
  // if unrelated padding made the envelope too large for normal display.
  const smallContext = classification?.code === 'codex_context_limit' && selected && Buffer.byteLength(selected.text) <= MAX_ERROR_BYTES;
  const oversized = truncated || (!smallContext && Buffer.byteLength(text) > MAX_ERROR_BYTES);
  return {
    status,
    quota: classification?.code === 'provider_quota_exceeded',
    classification,
    reason: oversized ? sanitizeProviderReason(OVERSIZED_ERROR, secrets)
      : displayReason(selected, !!root.body, classification?.explicit, secrets)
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
  describeChatDiagnostic, describeProviderFailure, prepareProviderHeaders, sanitizeBridgeDiagnostic,
  fetchProvider, providerBridgeMessage, readProviderText, readProviderJson
};
