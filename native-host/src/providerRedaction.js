'use strict';

function sanitizeProviderMessage(value, secrets = [], maxLength = 1200) {
  let text = String(value || 'Provider operation failed.');
  const exactSecrets = Array.from(new Set((Array.isArray(secrets) ? secrets : [secrets])
    .map(secret => String(secret || ''))
    .filter(Boolean)))
    .sort((left, right) => right.length - left.length);
  for (const secret of exactSecrets) {
    text = text.split(secret).join('[redacted]');
  }
  return text
    .replace(/(?:(authorization["']?\s*[:=]\s*)(?:[\w.-]+\s+)?|(Bearer\s+))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, '$1$2[redacted]')
    .replace(/((?:api[_ -]?key|token|password|client[_ -]?secret|\bkey)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/\bsk-[\w.-]+/gi, '[redacted]')
    .slice(0, maxLength);
}

function sanitizeProviderReason(value, secrets = []) {
  return sanitizeProviderMessage(value, secrets, 300).replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
}

module.exports = { sanitizeProviderMessage, sanitizeProviderReason };
