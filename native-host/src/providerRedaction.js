'use strict';

// Short settings often coincide with diagnostic words (quota, billing) or
// locale codes. Only match them in context, never as unlabeled free text.
const MIN_SETTING_LENGTH = 8;

// Validation can fail while the draft still contains JSON form fields.
function configuredRecord(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch (_) { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function providerDiagnosticSecrets(launch, headers) {
  const custom = configuredRecord(launch.customHeaders);
  const configured = [];
  const labeledHeaders = [];
  const shortQuery = [];
  const auth = String(launch.apiKeyHeaderName || '').trim().toLowerCase();
  const isAuth = name => (auth && name.trim().toLowerCase() === auth)
    || /auth|key|token|secret|signature|passphrase|password|cookie|session|credential|(?:pass|sig)(?:$|[-_.])/i.test(name);
  const credentials = [launch.apiKey];
  for (const [name, value] of Object.entries(custom)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const trimmed = value.trim();
    const header = name.trim();
    if (isAuth(header)) {
      credentials.push(value);
      if (header && trimmed.length < 4) labeledHeaders.push({ header, value });
    } else if (header && /^\p{L}+(?:\s+\p{L}+)+$/u.test(trimmed)) {
      // Keep ordinary phrases available for labeled and encoded matches.
      labeledHeaders.push({ header, value, prose: true });
    } else if (trimmed.length >= MIN_SETTING_LENGTH) {
      configured.push(value);
    }
  }
  for (const [name, value] of headers || []) {
    if (isAuth(name)) credentials.push(value);
  }
  for (const [name, value] of Object.entries(configuredRecord(launch.queryParams))) {
    if (typeof value !== 'string' || !name.trim()) continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    // Preserve bare locale/version metadata in prose. The URL pattern below
    // always masks query parameters, including these names and short values.
    if (/^(?:lang(?:uage)?|locale)$/i.test(name) && /^[a-z]{2}$/i.test(trimmed)) continue;
    if (/^(?:v|version)$/i.test(name) && /^\d{1,2}$/.test(trimmed)) continue;
    if (trimmed.length >= MIN_SETTING_LENGTH) configured.push(value);
    else shortQuery.push([name.trim(), value]);
  }
  return { credentials, configured, labeledHeaders, shortQuery };
}

function credentialVariants(credentials, stripScheme = true) {
  const raw = new Set();
  for (const value of credentials) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    raw.add(value);
    raw.add(trimmed);
    if (stripScheme) raw.add(trimmed.replace(/^(?:Bearer|Basic)\s+/i, ''));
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

// Both directions matter for case changes that expand a character (İ, ß).
function foldCase(value) {
  return value.toLowerCase().toUpperCase();
}

// Map matches back to the original text before combining them with label
// and whitespace spans. Only allocate offsets when positions actually change.
function secretMatcher(text, folded, mark, compact = false) {
  const source = compact ? folded.replace(/\s/g, '') : folded;
  let offsets;
  function original(index) {
    if (folded.length === text.length && source === folded) return index;
    if (!offsets) {
      offsets = new Uint32Array(source.length);
      let next = 0;
      for (let i = 0; i < text.length; i++) {
        if (compact && /\s/.test(text[i])) continue;
        const width = folded.length === text.length ? 1 : foldCase(text[i]).length;
        for (let j = 0; j < width; j++) offsets[next++] = i;
      }
    }
    return offsets[index];
  }
  return (value, { whole = false, header = '', query = '', exact = false } = {}) => {
    const needle = foldCase(value);
    const prefix = query ? foldCase(query) + '=' : '';
    const anchor = header ? foldCase(header) : prefix + needle;
    // A folded match may start before and overlap a real copy of the secret.
    // Visit every start and let the original-text bitmap merge their spans.
    for (let at = source.indexOf(anchor); at !== -1; at = source.indexOf(anchor, at + 1)) {
      let start = at + prefix.length;
      if (header) {
        const after = at + anchor.length;
        const separator = source.slice(after).match(/^["']?\s*[:=]\s*/);
        if (!separator) continue;
        start = after + separator[0].length;
        if (!source.startsWith(needle, start) && /["']/.test(source.charAt(start))) start++;
        if (!source.startsWith(needle, start)) continue;
      }
      const end = start + needle.length;
      if (whole && /[A-Za-z0-9_-]/.test(source.charAt(at - 1) + source.charAt(end))) continue;
      const from = original(start);
      const to = original(end - 1) + 1;
      if (!exact || text.slice(from, to) === value) mark(from, to);
    }
  };
}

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
  const folded = foldCase(text);
  const match = secretMatcher(text, folded, mark);
  for (const token of credentialVariants(secrets?.configured || [], false)) match(token, { whole: true });
  for (const { header, value, prose } of secrets?.labeledHeaders || []) {
    const trimmed = value.trim();
    match(trimmed, { header, whole: true });
    if (!prose) continue;
    for (const token of credentialVariants([value], false)) {
      // A JSON string can be identical to ordinary prose once unquoted.
      match(token === value || token === trimmed ? JSON.stringify(token) : token);
    }
  }
  for (const [query, value] of secrets?.shortQuery || []) {
    for (const token of credentialVariants([value], false)) match(token, { whole: true, query });
  }

  // Only credentials can span inserted whitespace. Measure the folded form
  // so expanding characters participate in overlap detection. Short codes
  // like ID must not match inside words or in a different case in prose.
  let compact;
  for (const key of credentialVariants(credentials)) {
    const token = key.replace(/\s/g, '');
    if (foldCase(token).length >= 4) {
      compact ??= secretMatcher(text, folded, mark, true);
      compact(token);
    } else match(key, { whole: true, exact: true });
  }
  if (!hidden) return text.slice(0, maxLength);
  // The bridges sanitize the HTTP reason again after classification. Preserve
  // the fixed failure marker, never an arbitrary provider-supplied code.
  let safe = text.match(/^\[provider_(?:quota_exceeded|rate_limited)\](?=\s|$)/)?.[0] || '';
  let from = safe.length;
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
