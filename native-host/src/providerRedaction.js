'use strict';

// Validation can fail while the draft still contains JSON form fields.
function configuredRecord(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch (_) { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function providerDiagnosticSecrets(launch, headers) {
  const custom = configuredRecord(launch.customHeaders);
  const settings = Object.values(configuredRecord(launch.queryParams));
  const auth = String(launch.apiKeyHeaderName || '').trim().toLowerCase();
  const isAuth = name => (auth && name.trim().toLowerCase() === auth)
    || /auth|api[-_]?key|token|secret|signature|password|cookie|session|credential/i.test(name);
  const credentials = [launch.apiKey];
  for (const [name, value] of Object.entries(custom)) {
    (isAuth(name) ? credentials : settings).push(value);
  }
  for (const [name, value] of headers || []) {
    if (isAuth(name)) credentials.push(value);
  }
  const configured = settings.filter(value => typeof value === 'string' && value.length >= 8 && !/\s/.test(value));
  return { credentials, configured };
}

function credentialVariants(credentials) {
  const raw = new Set();
  for (const value of credentials) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    raw.add(value);
    raw.add(trimmed);
    raw.add(trimmed.replace(/^(?:Bearer|Basic)\s+/i, ''));
  }
  // Encode each original or wire value once. Never re-encode a variant.
  const variants = new Set(raw);
  for (const value of raw) {
    const uri = value.toWellFormed();
    const json = JSON.stringify(value).slice(1, -1);
    variants.add(encodeURIComponent(uri));
    variants.add(encodeURI(uri));
    variants.add(new URLSearchParams([['', value]]).toString().slice(1));
    variants.add(json);
    variants.add(json.replaceAll('/', '\\/'));
    variants.add(Buffer.from(value).toString('base64'));
  }
  return variants;
}

// Each first capture is the label to preserve. Collect all spans against the
// original input so an overlapping setting or auth scheme cannot hide a label.
const CREDENTIAL_PATTERNS = [
  /(Bearer\s+)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi,
  /((?:api[_ -]?key|token|password|client[_ -]?secret|\bkey)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi,
  /(authorization["']?\s*[:=]\s*)(?:[\w.-]+\s+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi,
  /([?&][^?&=\s#"'<>]+=)[^&\s#"'<>]+/g,
  /\bsk-[\w.-]+/gi
];

function sanitizeProviderMessage(value, secrets = [], maxLength = 1200) {
  const text = String(value || 'Provider operation failed.');
  const credentials = secrets?.credentials || (Array.isArray(secrets) ? secrets : [secrets]);
  let hidden;
  function mark(start, end) {
    hidden ||= new Uint8Array(text.length);
    hidden.fill(1, start, end);
  }
  for (const pattern of CREDENTIAL_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      mark(match.index + (match[1]?.length || 0), match.index + match[0].length);
    }
  }
  for (const token of secrets?.configured || []) {
    for (let at = text.indexOf(token); at !== -1; at = text.indexOf(token, at + token.length)) {
      if (!/[A-Za-z0-9_-]/.test(text.charAt(at - 1) + text.charAt(at + token.length))) {
        mark(at, at + token.length);
      }
    }
  }

  // Only credentials can span whitespace inserted by a diagnostic.
  let compact;
  let offsets;
  for (const key of credentialVariants(credentials)) {
    const token = key.replace(/\s/g, '');
    const fold = token.length >= 4;
    const source = fold ? (compact ??= text.replace(/\s/g, '')) : text;
    const needle = fold ? token : key;
    for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + needle.length)) {
      if (source === text) {
        mark(at, at + needle.length);
      } else {
        if (!offsets) {
          offsets = new Uint32Array(source.length);
          let index = 0;
          for (let i = 0; i < text.length; i++) {
            if (!/\s/.test(text[i])) offsets[index++] = i;
          }
        }
        mark(offsets[at], offsets[at + needle.length - 1] + 1);
      }
    }
  }
  if (!hidden) return text.slice(0, maxLength);
  let safe = '';
  let from = 0;
  while (from >= 0 && safe.length < maxLength) {
    const start = hidden.indexOf(1, from);
    if (start === -1) return safe + text.slice(from, from + maxLength - safe.length);
    safe += text.slice(from, start) + '[redacted]';
    from = hidden.indexOf(0, start);
  }
  return safe.slice(0, maxLength);
}

function sanitizeProviderReason(value, secrets = []) {
  return sanitizeProviderMessage(value, secrets, 300).replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
}

module.exports = { providerDiagnosticSecrets, sanitizeProviderMessage, sanitizeProviderReason };
