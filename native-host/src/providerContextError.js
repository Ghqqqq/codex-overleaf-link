'use strict';

// A marker crosses the bridge as a trusted code. Only promote known codes,
// never arbitrary provider text (which could contain a reflected secret).
// The generic provider_upstream_error wrapper can precede a specific marker.
const FAILURE_CODES = new Set([
  'codex_context_limit', 'provider_quota_exceeded', 'provider_rate_limited', 'provider_auth_rejected',
  'provider_request_rejected', 'provider_response_invalid', 'provider_agent_tools_incompatible',
  'provider_stream_tool_parse_failed', 'provider_protocol_incompatible', 'provider_protocol_unverified',
  'provider_model_not_configured', 'provider_model_not_found', 'provider_connection_timeout',
  'provider_dns_failed', 'provider_tls_failed', 'provider_revision_conflict', 'provider_not_found',
  'provider_store_corrupt', 'provider_store_unavailable', 'provider_configuration_invalid',
  'provider_base_url_invalid', 'provider_base_url_insecure', 'provider_disclosure_required',
  'provider_secret_invalid', 'provider_selection_unavailable', 'provider_model_catalog_unavailable',
  'provider_name_invalid', 'provider_operation_failed', 'provider_request_invalid', 'provider_request_failed',
  'provider_bridge_failed', 'provider_protocol_negotiation_required', 'provider_not_editable',
  'provider_test_cancelled', 'provider_test_spawn_failed', 'provider_store_busy', 'provider_store_too_large',
  'provider_response_too_large', 'provider_request_too_large', 'provider_resource_exhausted',
  'provider_continuation_history_limit', 'provider_reasoning_continuation_exhausted',
  'provider_responses_continuation_repeated', 'provider_responses_continuation_unrecoverable',
  'provider_stream_frame_too_large'
]);

// Bare identifiers participate in redaction only. Classification requires
// both brackets before granting a marker precedence over the diagnostic.
function* providerMarkers(text, includeBare = false) {
  const pattern = includeBare ? /\[?(provider_[a-z0-9_]{1,64}|codex_context_limit)\]?/gi
    : /\[(provider_[a-z0-9_]{1,64}|codex_context_limit)\]/gi;
  for (const match of text.matchAll(pattern)) {
    const code = match[1].toLowerCase();
    if (FAILURE_CODES.has(code)) yield { code, start: match.index, end: match.index + match[0].length };
  }
}

function explicitProviderCode(value, depth = 0) {
  if (depth > 3 || !value) return '';
  if (typeof value === 'object') {
    for (const part of [value.message, value.error, value.code, value.codexErrorInfo, value.codex_error_info]) {
      const code = explicitProviderCode(part, depth + 1);
      if (code) return code;
    }
  } else if (typeof value === 'string') {
    for (const { code } of providerMarkers(value)) return code;
  }
  return '';
}

// Provider and CLI representations of the same recoverable condition.
// Authentication, transport and output-budget errors keep their own handling.
function isContextLimitError(value, depth = 0) {
  if (depth > 3 || value == null) return false;
  const marker = depth === 0 && explicitProviderCode(value);
  if (marker) return marker === 'codex_context_limit';
  if (typeof value === 'object') {
    return [value.code, value.codexErrorInfo, value.codex_error_info, value.error, value.message]
      .some(part => isContextLimitError(part, depth + 1));
  }
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length <= 64 && ['contextlengthexceeded', 'contextwindowexceeded', 'modelcontextwindowexceeded', 'codexcontextlimit']
    .includes(text.replace(/[_-]/g, '').toLowerCase())) return true;
  return hasContextTokenCounts(text) || /Codex ran out of room in the model['’]s context window/i.test(text)
    || /(?:context (?:length|window|limit) (?:has been |is )?exceeded|exceeds? (?:the |this model['’]s )?(?:maximum )?context (?:length|window|limit))/i.test(text);
}

// Only the first prefix matters. Searching the suffix once avoids rescanning
// the rest of the body for every unmatched maximum-context declaration.
function hasContextTokenCounts(text) {
  const maximum = /maximum context length is\s+\d+\s+tokens/i.exec(text);
  return !!maximum && /(?:requested|resulted in)\s+\d+\s+tokens/i.test(text.slice(maximum.index + maximum[0].length));
}

module.exports = { providerMarkers, explicitProviderCode, isContextLimitError, hasContextTokenCounts };
