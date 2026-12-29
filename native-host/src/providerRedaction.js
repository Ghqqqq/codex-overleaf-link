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
  const query = configuredRecord(launch.queryParams);
  const values = [launch.apiKey, ...Object.values(custom), ...Object.values(query)];
  if (headers) {
    const names = new Set(Object.keys(custom).map(name => name.toLowerCase()));
    const auth = String(launch.apiKeyHeaderName || '').toLowerCase();
    for (const [name, value] of headers) {
      if (names.has(name) || name === auth || /^(?:authorization|x-api-key|api-key)$/.test(name)) {
        values.push(value);
      }
    }
  }
  return values.filter(value => typeof value === 'string' && value.trim()).flatMap(value => {
    const credential = value.trim();
    const token = credential.match(/^(?:bearer|basic)\s+(.+)$/i)?.[1];
    return token ? [credential, token] : [credential];
  });
}

// Headers trims outer whitespace and diagnostics can wrap a credential at any
// column. Match on non-whitespace characters, but keep the original line breaks
// for CLI diagnostic selection. Mark overlaps before inserting any replacements.
function redactKnownValues(text, secrets) {
  const values = new Set((Array.isArray(secrets) ? secrets : [secrets])
    .map(secret => String(secret || '').replace(/\s/g, '')).filter(Boolean));
  if (!values.size) return text;
  const compact = text.replace(/\s/g, '');
  let hidden;
  for (const value of values) {
    for (let at = compact.indexOf(value); at !== -1; at = compact.indexOf(value, at + value.length)) {
      hidden ||= new Uint8Array(compact.length);
      hidden.fill(1, at, at + value.length);
    }
  }
  if (!hidden) return text;
  let index = 0;
  return text.replace(/\S/g, character => {
    const at = index++;
    if (!hidden[at]) return character;
    return hidden[at - 1] ? '' : '[redacted]';
  });
}

function sanitizeProviderMessage(value, secrets = [], maxLength = 1200) {
  const text = redactKnownValues(String(value || 'Provider operation failed.'), secrets);
  return text
    // Mask nested credential labels before a malformed authorization scheme
    // can consume them and leave the value behind.
    .replace(/Bearer\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, 'Bearer [redacted]')
    .replace(/((?:api[_ -]?key|token|password|client[_ -]?secret|\bkey)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/(authorization["']?\s*[:=]\s*)(?:[\w.-]+\s+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/([?&][^?&=\s#"'<>]+=)[^&\s#"'<>]+/g, '$1[redacted]')
    .replace(/\bsk-[\w.-]+/gi, '[redacted]')
    .slice(0, maxLength);
}

function sanitizeProviderReason(value, secrets = []) {
  return sanitizeProviderMessage(value, secrets, 300).replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
}

module.exports = { providerDiagnosticSecrets, sanitizeProviderMessage, sanitizeProviderReason };
