'use strict';

const { MAX_NATIVE_OUTPUT_MESSAGE_BYTES } = require('./nativeMessaging');

const NATIVE_OK_RESPONSE_BUDGET_BYTES = MAX_NATIVE_OUTPUT_MESSAGE_BYTES - (64 * 1024);
const NATIVE_RESPONSE_ESTIMATE_ID = 'response-budget-estimate';
const MAX_FALLBACK_WRITES = 32;
const MAX_FALLBACK_WRITE_BYTES = 16 * 1024;

function enforceNativeOkResponseBudget(result) {
  const next = {
    ...result,
    syncChanges: Array.isArray(result.syncChanges) ? [...result.syncChanges] : [],
    unsupportedChanges: Array.isArray(result.unsupportedChanges) ? [...result.unsupportedChanges] : []
  };

  let previewsChecked = false;
  for (let bytes = estimateNativeOkResponseBytes(next); bytes > NATIVE_OK_RESPONSE_BUDGET_BYTES;
    bytes = estimateNativeOkResponseBytes(next)) {
    if (!previewsChecked) {
      previewsChecked = true;
      compactReviewDiffs(next.syncChanges, bytes - NATIVE_OK_RESPONSE_BUDGET_BYTES);
      continue;
    }
    const textIndex = findLargestInlineTextChangeIndex(next.syncChanges);
    if (textIndex >= 0) {
      const [change] = next.syncChanges.splice(textIndex, 1);
      next.unsupportedChanges.push(buildOversizedTextPayloadChange(change));
      continue;
    }

    const binaryIndex = findLargestInlineBinaryChangeIndex(next.syncChanges);
    if (binaryIndex >= 0) {
      const [change] = next.syncChanges.splice(binaryIndex, 1);
      next.unsupportedChanges.push(buildOversizedBinaryPayloadChange(change));
      continue;
    }

    if (typeof next.assistantMessage === 'string' && next.assistantMessage) {
      next.assistantMessage = shrinkAssistantMessageForNativeResponse(next.assistantMessage, next);
      continue;
    }

    return compactNativeResponseForBudget(next);
  }

  next.unsupportedChanges.sort((left, right) => String(left.path || '').localeCompare(String(right.path || '')));
  return next;
}

function compactReviewDiffs(changes, overflow) {
  // Exhaust display-only savings before withholding any edit. The existing
  // truncated hunk keeps the file visible and requires a whole-file decision.
  const compactDiff = () => [{ startA: 1, startB: 1, truncated: true, lines: [] }];
  const compactBytes = Buffer.byteLength(JSON.stringify(compactDiff()));
  const candidates = [];
  for (const [index, change] of changes.entries()) {
    if (change?.type !== 'write' || !Array.isArray(change.diff) || !change.diff.length
      || change.diff.some(hunk => hunk?.truncated)) continue;
    const saved = Buffer.byteLength(JSON.stringify(change.diff)) - compactBytes;
    if (saved > 0) candidates.push({ index, saved });
  }
  candidates.sort((a, b) => b.saved - a.saved);
  for (const { index, saved } of candidates) {
    changes[index] = { ...changes[index], diff: compactDiff() };
    overflow -= saved;
    if (overflow <= 0) break;
  }
}

function estimateNativeOkResponseBytes(result) {
  return Buffer.byteLength(JSON.stringify({
    id: NATIVE_RESPONSE_ESTIMATE_ID,
    ok: true,
    result
  }), 'utf8');
}

function findLargestInlineTextChangeIndex(changes = []) {
  let largestIndex = -1;
  let largestBytes = -1;
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];
    if (!hasInlineTextPayload(change)) {
      continue;
    }
    const bytes = Buffer.byteLength(JSON.stringify(change), 'utf8');
    if (bytes > largestBytes) {
      largestBytes = bytes;
      largestIndex = index;
    }
  }
  return largestIndex;
}

function hasInlineTextPayload(change) {
  return change
    && change.type !== 'binary-create'
    && change.type !== 'overwrite-binary'
    && (
      typeof change.content === 'string'
      || typeof change.previousContent === 'string'
      || Array.isArray(change.diff)
      || Array.isArray(change.patches)
    );
}

function findLargestInlineBinaryChangeIndex(changes = []) {
  let largestIndex = -1;
  let largestBytes = -1;
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];
    if (
      (change?.type !== 'binary-create' && change?.type !== 'overwrite-binary')
      || typeof change.contentBase64 !== 'string'
    ) {
      continue;
    }
    const bytes = Buffer.byteLength(change.contentBase64, 'utf8');
    if (bytes > largestBytes) {
      largestBytes = bytes;
      largestIndex = index;
    }
  }
  return largestIndex;
}

function buildOversizedTextPayloadChange(change = {}) {
  const contentBytes = typeof change.content === 'string' ? Buffer.byteLength(change.content, 'utf8') : 0;
  const previousBytes = typeof change.previousContent === 'string' ? Buffer.byteLength(change.previousContent, 'utf8') : 0;
  return {
    type: 'unsupported-local-file',
    path: change.path || '',
    reason: 'text_payload_exceeds_native_message_limit',
    size: contentBytes,
    previousSize: previousBytes,
    attemptedChangeType: change.type || 'write',
    previousExists: change.previousExists === true,
    nativeOutputLimit: MAX_NATIVE_OUTPUT_MESSAGE_BYTES,
    responseBudget: NATIVE_OK_RESPONSE_BUDGET_BYTES,
    guidance: 'The text writeback payload still exceeds the native message size limit without a full preview. Request a smaller edit or split the changes across several turns.'
  };
}

function buildOversizedBinaryPayloadChange(change = {}) {
  return {
    type: 'unsupported-local-file',
    path: change.path || '',
    reason: 'binary_payload_exceeds_native_message_limit',
    size: Number.isFinite(Number(change.size)) ? Number(change.size) : estimateBase64Size(change.contentBase64),
    attemptedChangeType: change.type || 'binary-create',
    previousExists: change.previousExists === true,
    previousKind: change.previousKind || '',
    previousSize: change.previousSize,
    nativeOutputLimit: MAX_NATIVE_OUTPUT_MESSAGE_BYTES,
    responseBudget: NATIVE_OK_RESPONSE_BUDGET_BYTES,
    guidance: 'The binary writeback payload would exceed the native messaging response budget. Update the file in Overleaf directly or reduce the asset size before retrying.'
  };
}

function estimateBase64Size(value) {
  const clean = String(value || '').replace(/\s+/g, '');
  if (!clean) {
    return 0;
  }
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(clean.length * 3 / 4) - padding);
}

function shrinkAssistantMessageForNativeResponse(message, result) {
  const currentBytes = Buffer.byteLength(message, 'utf8');
  const overflowBytes = estimateNativeOkResponseBytes(result) - NATIVE_OK_RESPONSE_BUDGET_BYTES;
  const targetBytes = Math.max(0, currentBytes - overflowBytes - 1024);
  return truncateUtf8Text(message, targetBytes, '\n...[truncated to fit native response budget]');
}

function truncateUtf8Text(value, maxBytes, suffix = '') {
  const text = String(value || '');
  if (maxBytes <= 0) {
    return '';
  }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const suffixToUse = suffixBytes < maxBytes ? suffix : '';
  const bodyLimit = Math.max(0, maxBytes - Buffer.byteLength(suffixToUse, 'utf8'));
  let output = '';
  let outputBytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (outputBytes + charBytes > bodyLimit) {
      break;
    }
    output += char;
    outputBytes += charBytes;
  }
  return `${output}${suffixToUse}`;
}

function compactNativeResponseForBudget(result) {
  const notice = {
    type: 'unsupported-local-file',
    path: '',
    reason: 'native_response_payload_exceeds_native_message_limit',
    nativeOutputLimit: MAX_NATIVE_OUTPUT_MESSAGE_BYTES,
    responseBudget: NATIVE_OK_RESPONSE_BUDGET_BYTES,
    guidance: 'The native response was too large. Request fewer changes per turn.',
    omittedWriteCount: 0
  };
  const compact = {
    ...result,
    assistantMessage: truncateUtf8Text(result.assistantMessage || '', 4096),
    syncChanges: [],
    unsupportedChanges: [notice]
  };
  // Optional metadata must not crowd out all write evidence. Never shorten
  // an opaque thread ID into a different identifier.
  if (estimateNativeOkResponseBytes(compact) > NATIVE_OK_RESPONSE_BUDGET_BYTES) {
    delete compact.workspacePath;
    if (estimateNativeOkResponseBytes(compact) > NATIVE_OK_RESPONSE_BUDGET_BYTES) delete compact.threadId;
  }
  // Keep complete paths only. Reserve space for the final count even when
  // other response metadata already consumes most of the available budget.
  let remaining = Math.min(MAX_FALLBACK_WRITE_BYTES,
    NATIVE_OK_RESPONSE_BUDGET_BYTES - estimateNativeOkResponseBytes(compact) - 10);
  function retain(change, reason, attemptedChangeType) {
    const entry = { type: 'unsupported-local-file', path: change.path, reason,
      attemptedChangeType, previousExists: change.previousExists === true };
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (!entry.path || compact.unsupportedChanges.length > MAX_FALLBACK_WRITES || bytes > remaining) {
      notice.omittedWriteCount++;
      return;
    }
    compact.unsupportedChanges.push(entry);
    remaining -= bytes;
  }
  for (const change of result.unsupportedChanges || []) {
    if (change.reason === 'text_payload_exceeds_native_message_limit'
      || change.reason === 'binary_payload_exceeds_native_message_limit') {
      retain(change, change.reason, change.attemptedChangeType);
    }
  }
  // Asset references and other body-free operations can survive inline trimming.
  for (const change of result.syncChanges || []) {
    const binary = change.type === 'binary-create' || change.type === 'overwrite-binary';
    retain(change, binary ? 'binary_payload_exceeds_native_message_limit'
      : 'text_payload_exceeds_native_message_limit', change.type);
  }
  if (estimateNativeOkResponseBytes(compact) > NATIVE_OK_RESPONSE_BUDGET_BYTES) {
    throw Object.assign(new Error('Native response metadata exceeds the message size limit.'),
      { code: 'native_response_too_large' });
  }
  return compact;
}

module.exports = {
  NATIVE_OK_RESPONSE_BUDGET_BYTES,
  compactNativeResponseForBudget,
  enforceNativeOkResponseBudget,
  estimateNativeOkResponseBytes,
  truncateUtf8Text
};
