(function initCodexOverleafAssetTransferBroker(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CodexOverleafAssetTransferBroker = api;
})(typeof window !== 'undefined' ? window : globalThis, function assetTransferBrokerFactory() {
  'use strict';

  const BINARY_TYPES = new Set(['binary-create', 'overwrite-binary']);
  // Status reads settle a commit the Page may still be confirming. The window
  // follows the Page's commit budget; once the Page reports completion only
  // the original reconciliation window remains.
  const BINARY_STATUS_WINDOW_MS = Object.freeze({ min: 30000, max: 300000, afterCompletion: 30000, pause: 500 });

  function create(deps = {}) {
    const { callPageBridge, sendBackgroundNative } = deps;
    const now = deps.now || Date.now;
    const delay = deps.delay || (ms => new Promise(resolve => setTimeout(resolve, ms)));

    async function applyOperations(input = {}) {
      const results = [];
      const deadlineAt = Number.isFinite(input.deadlineAt) && input.deadlineAt > 0 ? input.deadlineAt : null;
      const invalidDeadline = input.deadlineAt !== undefined && deadlineAt === null;
      const expired = () => invalidDeadline || (deadlineAt !== null && now() >= deadlineAt);
      let textBatch = [], blocked = false, cancelled = false, halted = false;
      function skipUndispatched(operations) {
        const result = normalizeTextResult({ ok: false,
          code: cancelled ? 'codex_cancelled' : blocked ? 'writeback_tail_not_started' : 'writeback_deadline_exceeded',
          error: cancelled ? 'The run was cancelled. This operation was not dispatched.'
            : halted ? 'An earlier writeback stopped this file plan. This operation was not dispatched.'
              : blocked ? 'An earlier writeback is unconfirmed. This operation was not dispatched.'
            : invalidDeadline ? 'The writeback deadline is invalid. This operation was not dispatched.'
              : 'The writeback deadline has elapsed. This operation was not dispatched.',
          changedDocument: false }, operations);
        result.receiptUnconfirmed = false;
        results.push(result);
      }
      async function flushTextBatch(lastBatch = false) {
        if (!textBatch.length) return;
        const operations = textBatch;
        textBatch = [];
        if (blocked || cancelled || expired()) { skipUndispatched(operations); return; }
        let response;
        try { response = await callPageBridge('applyOperations', {
          operations,
          baseFiles: input.baseFiles || [],
          reviewingPolicy: input.reviewingPolicy || '',
          ...(input.reviewOwnerToken ? { reviewOwnerToken: input.reviewOwnerToken } : {}),
          ...(deadlineAt !== null ? { deadlineAt } : {}),
          requireReviewing: input.requireReviewing === true,
          requireEditing: input.requireEditing === true,
          retryCreates: input.retryCreates === true,
          runProjectId: input.runProjectId || ''
        }); } catch (error) {
          if (error?.code !== 'codex_cancelled' && error?.cancelled !== true) throw error;
          cancelled = true;
          // A later cancelled batch must not discard earlier write/Undo evidence.
          if (!error.requestId && !results.length) throw error;
          response = { ok: false, code: 'codex_cancelled', error: error.message,
            requestId: error.requestId, changedDocument: error.changedDocument !== false };
        }
        const recovered = ['page_bridge_timeout', 'writeback_result_unconfirmed', 'codex_cancelled'].includes(response?.code) && response.requestId
          ? await recoverTextReceipt(response, operations, input.runProjectId || '', deadlineAt, lastBatch)
          : response;
        const result = normalizeTextResult(recovered, operations, input.runProjectId);
        if (response?.code === 'codex_cancelled' && response.changedDocument === false) result.receiptUnconfirmed = false;
        results.push(result);
        cancelled ||= hasCancellation(result);
        halted ||= result.haltRemainingOperations === true;
        blocked = halted || result.receiptUnconfirmed === true;
      }
      for (const operation of Array.isArray(input.operations) ? input.operations : []) {
        if (blocked || cancelled || expired()) {
          skipUndispatched([operation]);
          continue;
        }
        if (!BINARY_TYPES.has(operation?.type)) {
          textBatch.push(operation);
          continue;
        }
        await flushTextBatch();
        if (blocked || cancelled || expired()) {
          skipUndispatched([operation]);
          continue;
        }
        const binaryResult = await applyBinaryOperation(operation, input);
        results.push(binaryResult);
        cancelled ||= hasCancellation(binaryResult);
        blocked = binaryResult.receiptUnconfirmed === true;
      }
      await flushTextBatch(true);
      return mergeApplyResults(results);
    }

    async function recoverTextReceipt(timeout, operations, runProjectId, deadlineAt, lastBatch) {
      const budget = Number.isFinite(deps.receiptTimeoutMs) ? Math.max(0, deps.receiptTimeoutMs)
        : Math.min(600000, Math.max(90000, operations.length * 60000));
      const deadline = deadlineAt ?? (now() + budget);
      let partial = {}, state = 'unavailable', recoveryError = '', first = true;
      while (deadlineAt === null ? (first || now() <= deadline) : now() < deadline) {
        first = false;
        let receipt, transportFailed = false;
        try {
          receipt = await callPageBridge('getWritebackReceipt', { requestId: timeout.requestId, runProjectId,
            ...(deadlineAt !== null ? { deadlineAt } : {}) });
        } catch (error) {
          if (error?.code === 'codex_cancelled' || error?.cancelled === true) {
            recoveryError = error.message || 'Receipt settlement was cancelled.'; break;
          }
          recoveryError = error?.message || String(error);
          if (!isTransientReceiptFailure(error)) break;
          transportFailed = true;
        }
        if (!transportFailed) {
          if (receipt?.code === 'codex_cancelled' || receipt?.cancelled === true) {
            recoveryError = receipt.error || 'Receipt settlement was cancelled.'; break;
          }
          if (receipt?.ok !== true) {
            recoveryError = receipt?.error?.message || receipt?.error || receipt?.reason
              || 'Writeback receipt could not be read.';
            if (receipt?.code === 'writeback_receipt_scope_changed') state = 'identity_mismatch';
            if (!isTransientReceiptFailure(receipt)) break;
          } else {
            if (receipt.requestId !== timeout.requestId || receipt.runProjectId !== runProjectId
              || !matchesPartialReceipt(receipt.result, operations, runProjectId)) {
              recoveryError = 'Writeback receipt identity could not be confirmed.';
              state = 'identity_mismatch';
              break;
            }
            state = receipt.state;
            if (receipt.result && typeof receipt.result === 'object') partial = receipt.result;
            if (state === 'completed') {
              if (!receipt.result || typeof receipt.result !== 'object') {
                recoveryError = 'The completed writeback receipt has no result.';
                break;
              }
              if (deadlineAt !== null && now() > deadline) break;
              return { ...partial,
                receiptRecovery: { requestId: timeout.requestId, recovered: true, initialError: timeout.error } };
            }
            if (state !== 'running') {
              recoveryError = 'The original writeback receipt is no longer available.';
              break;
            }
            // All edits can be verified while the last Track observation is
            // still pending. Never use a running receipt to dispatch a tail.
            if (lastBatch && timeout.code !== 'codex_cancelled' && partial.ok === true
              && Array.isArray(partial.applied) && partial.applied.length === operations.length && !partial.skipped?.length
              && partial.applied.some(entry => entry.result?.provisional)
              && partial.applied.every(entry => entry.result?.ok === true && Number.isSafeInteger(entry.operationIndex))) {
              return { ...partial, receiptRecovery: { requestId: timeout.requestId,
                recovered: true, initialError: timeout.error, state } };
            }
          }
        }
        if (now() >= deadline) break;
        await delay(Math.min(deps.receiptPollMs || 500, Math.max(1, deadline - now())));
      }
      return { ...timeout, ...partial, ok: false, code: timeout.code, error: timeout.error,
        requestId: timeout.requestId, receiptUnconfirmed: true, receiptState: state, recoveryError };
    }

    async function applyBinaryOperation(operation, input) {
      const transferId = `asset_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      const assetRef = operation.assetRef || null;
      const safeOperation = sanitizeOperation(operation);
      let beginAttempted = false, pageBegun = false, commitAttempted = false;
      let statusWindowMs = BINARY_STATUS_WINDOW_MS.min, commitBudgetMs;
      try {
        beginAttempted = true;
        const overwrite = operation.type === 'overwrite-binary';
        const begin = await callPageBridge('binaryUploadBegin', {
          transferId,
          path: operation.path,
          size: Number(operation.size || assetRef?.size || 0),
          sha256: assetRef?.sha256 || operation.sha256 || '',
          mimeType: assetRef?.mimeType || operation.mimeType || 'application/octet-stream',
          overwrite,
          previousSha256: overwrite ? await binaryBaselineHash(operation, input.baseFiles) : undefined,
          ...(overwrite && Number.isSafeInteger(operation.previousSize) ? { previousSize: operation.previousSize } : {}),
          runProjectId: input.runProjectId || ''
        });
        if (!begin?.ok) throw responseError(begin, 'binary_upload_begin_failed');
        pageBegun = true;
        if (Number.isFinite(begin.commitBudgetMs)) {
          commitBudgetMs = begin.commitBudgetMs;
          statusWindowMs = Math.min(BINARY_STATUS_WINDOW_MS.max, Math.max(BINARY_STATUS_WINDOW_MS.min, commitBudgetMs));
        }
        if (assetRef?.token) {
          await streamNativeAsset(assetRef, transferId, input.runProjectId || '');
        } else if (typeof operation.contentBase64 === 'string' && operation.contentBase64) {
          const append = await callPageBridge('binaryUploadAppend', {
            transferId,
            offset: 0,
            contentBase64: operation.contentBase64,
            runProjectId: input.runProjectId || ''
          });
          if (!append?.ok) throw responseError(append, 'binary_upload_chunk_failed');
        } else {
          throw codedError('binary_asset_payload_missing', 'Binary asset payload is unavailable.');
        }
        commitAttempted = true;
        // The commit RPC waits for the Page's own commit budget (pageRpcContract).
        const committed = await callPageBridge('binaryUploadCommit', {
          transferId,
          runProjectId: input.runProjectId || '',
          ...(commitBudgetMs === undefined ? {} : { commitBudgetMs })
        });
        if (!committed?.ok) throw responseError(committed, committed?.code || 'binary_upload_failed');
        return { ok: true, applied: [{ operation: safeOperation, result: committed }], skipped: [] };
      } catch (error) {
        // A commit rejected before dispatch still leaves staged bytes to clean up.
        if (error.requestDispatched === false) commitAttempted = false;
        let changedDocument = error?.changedDocument === true
          || (commitAttempted && error?.changedDocument !== false);
        // A completed receipt that changed nothing reports the Page's own failure.
        let settled = error;
        if (commitAttempted && changedDocument) {
          // Status reads never upload again. A transient read failure keeps
          // polling inside the bounded window; a missing or foreign receipt stops.
          let deadline = now() + statusWindowMs;
          do {
            let receipt;
            try {
              receipt = await callPageBridge('binaryUploadStatus', { transferId, runProjectId: input.runProjectId || '' });
            } catch (statusError) {
              if (!isTransientReceiptFailure(statusError)) break;
              receipt = null;
            }
            if (receipt === null || (!receipt?.ok && isTransientReceiptFailure(receipt))) {
              if (now() >= deadline) break;
              await delay(Math.min(BINARY_STATUS_WINDOW_MS.pause, Math.max(1, deadline - now())));
              continue;
            }
            if (!receipt?.ok || receipt.transferId !== transferId
              || receipt.runProjectId !== input.runProjectId) break;
            if (receipt.result?.ok === true) {
              return { ok: true, applied: [{ operation: safeOperation, result: receipt.result }], skipped: [],
                cancelled: error.code === 'codex_cancelled' || error.cancelled === true,
                receiptRecovery: { transferId, recovered: true, initialError: error.message } };
            }
            if (receipt.state === 'completed' && receipt.changedDocument === false) {
              changedDocument = false;
              if (receipt.result?.ok === false && receipt.result.code) {
                settled = responseError({ ...receipt.result, changedDocument: false }, receipt.result.code);
              }
              break;
            }
            if (receipt.state === 'completed') deadline = Math.min(deadline, now() + BINARY_STATUS_WINDOW_MS.afterCompletion);
            if (now() >= deadline) break;
            await delay(Math.min(BINARY_STATUS_WINDOW_MS.pause, Math.max(1, deadline - now())));
          } while (now() <= deadline);
        }
        const uncertainBegin = beginAttempted && error.code === 'codex_cancelled' && error.requestDispatched !== false;
        if (!commitAttempted && (pageBegun || uncertainBegin)) {
          await callPageBridge('binaryUploadAbort', { transferId, runProjectId: input.runProjectId || '' }).catch(() => null);
        }
        const code = settled.code || 'binary_upload_failed';
        return {
          ok: false,
          receiptUnconfirmed: changedDocument,
          // A Page failure adopted from the receipt must not hide the user's cancel.
          ...(settled !== error && (error.code === 'codex_cancelled' || error.cancelled === true) ? { cancelled: true } : {}),
          error: settled.message || 'Binary asset upload failed.',
          code,
          applied: [],
          skipped: [{
            operation: safeOperation,
            path: operation.path,
            result: {
              ok: false,
              code,
              reason: settled.message || 'Binary asset upload failed.',
              ...(Array.isArray(settled.createdDirectories) ? { createdDirectories: settled.createdDirectories,
                folderChanged: settled.folderChanged === true, fileUploadAttempted: settled.fileUploadAttempted === true,
                directoryCleanupRequired: settled.createdDirectories.length > 0 } : {}),
              changedDocument,
              ...(changedDocument ? {} : { evidence: { writeStarted: false } }),
              failure: { code, stage: 'write', file: operation.path, changedDocument }
            }
          }]
        };
      } finally {
        if (assetRef?.token) {
          await sendBackgroundNative({ method: 'asset.release', params: { token: assetRef.token } }).catch(() => null);
        }
      }
    }

    async function streamNativeAsset(assetRef, transferId, runProjectId) {
      let offset = 0;
      while (offset < Number(assetRef.size || 0)) {
        const response = await sendBackgroundNative({
          method: 'asset.readChunk',
          params: { token: assetRef.token, offset, length: assetRef.chunkSize || 196608 }
        });
        if (!response?.ok) throw responseError(response, response?.error?.code || 'asset_chunk_read_failed');
        const chunk = response.result || {};
        if (chunk.offset !== offset || typeof chunk.contentBase64 !== 'string' || chunk.nextOffset <= offset) {
          throw codedError('asset_chunk_sequence_invalid', 'Native asset chunks arrived out of sequence.');
        }
        const appended = await callPageBridge('binaryUploadAppend', {
          transferId,
          offset,
          contentBase64: chunk.contentBase64,
          runProjectId
        });
        if (!appended?.ok) throw responseError(appended, appended?.code || 'binary_upload_chunk_failed');
        offset = chunk.nextOffset;
        if (chunk.eof) break;
      }
      if (offset !== Number(assetRef.size || 0)) {
        throw codedError('asset_transfer_incomplete', 'Native asset transfer ended before the expected size.');
      }
    }

    return { applyOperations };
  }

  function matchesPartialReceipt(result, operations, runProjectId) {
    const indices = new Set();
    for (const entry of Array.isArray(result?.applied) ? result.applied : []) {
      const index = entry?.operationIndex;
      if (index === undefined && !entry?.result?.provisional) continue; // Final and legacy receipts.
      const planned = operations[index];
      if (!Number.isSafeInteger(index) || indices.has(index) || !planned
        || planned.path !== entry.operation?.path || planned.type !== entry.operation.type) return false;
      indices.add(index);
      if (entry.result?.provisional) {
        const capture = entry.result.trackedChangeCapture;
        if (planned.type !== 'edit' || entry.result.verified !== true || typeof entry.result.verifiedContent !== 'string'
          || capture?.state !== 'pending' || capture.path !== planned.path || capture.runProjectId !== runProjectId) return false;
      }
    }
    return true;
  }

  function normalizeTextResult(response, operations, runProjectId) {
    const result = response && typeof response === 'object' ? { ...response } : { ok: false };
    result.applied = Array.isArray(result.applied) ? result.applied : [];
    result.skipped = Array.isArray(result.skipped) ? result.skipped.slice() : [];
    if (result.skipped.some(entry => entry.result?.receiptUnconfirmed === true)) result.receiptUnconfirmed = true;
    const key = operation => [operation?.type, operation?.path, operation?.to || ''].join('\0');
    const known = new Map();
    for (const entry of [...result.applied, ...result.skipped]) {
      const id = key(entry.operation); known.set(id, (known.get(id) || 0) + 1);
    }
    const missing = [];
    for (const operation of operations) {
      const id = key(operation), count = known.get(id) || 0;
      if (count) known.set(id, count - 1); else missing.push(operation);
    }
    if (!missing.length && (result.ok !== false || result.skipped.length)) return result;
    const code = result.code || 'writeback_result_unconfirmed';
    const error = typeof result.error === 'string' ? result.error
      : result.error?.message || 'The page did not return a complete writeback result.';
    const changedDocument = result.changedDocument !== false;
    const lostResult = result.receiptState !== 'identity_mismatch' && (
      (['page_bridge_timeout', 'page_bridge_dispatch_failed'].includes(code) && result.requestId)
      || (code === 'writeback_result_unconfirmed' && (result.requestId || result.receiptRecovery?.requestId
        || Array.isArray(response?.applied) || Array.isArray(response?.skipped)))
    );
    for (const operation of missing.length ? missing : [null]) {
      const reason = changedDocument
        ? 'Write status is unconfirmed; Overleaf may already contain changes. Check the project before retrying. ' + error
        : error;
      // Only missing results of a dispatched edit are eligible for a server
      // comparison. Never reinterpret an explicit refusal or an unsent tail.
      const missingEdit = lostResult && changedDocument && operation?.type === 'edit' && runProjectId;
      result.skipped.push({ operation, path: operation?.path || '', result: {
        ...(missingEdit ? { missingResultProjectId: runProjectId } : {}),
        ok: false, code, reason, changedDocument, failure: {
          code, stage: 'write', severity: 'warning', terminalState: 'needs_review', retryable: false,
          file: operation?.path || '', userMessage: reason,
          nextAction: 'Check the current Overleaf files and original writeback result before starting another write.',
          changedDocument, evidence: { requestId: result.requestId || '', receiptState: result.receiptState || '',
            transportError: error, recoveryError: result.recoveryError || '' }
        }
      } });
    }
    return { ...result, ok: false, code, error, receiptUnconfirmed: true };
  }

  function mergeApplyResults(results) {
    const merged = { ok: true, applied: [], skipped: [], trackedChanges: [] };
    for (const result of results) {
      merged.applied.push(...(Array.isArray(result?.applied) ? result.applied : []));
      merged.skipped.push(...(Array.isArray(result?.skipped) ? result.skipped : []));
      if (result?.haltRemainingOperations) merged.haltRemainingOperations = true;
      // Text writeback returns the Reviewing references captured by the page
      // bridge. They are lifecycle data, not diagnostics: dropping them makes
      // recordUndoFromApply classify a successful Track write as legacy Undo,
      // which hides Accept and prevents the lifecycle from surviving reload.
      merged.trackedChanges.push(...(Array.isArray(result?.trackedChanges) ? result.trackedChanges : []));
      if (result?.reviewingPolicy !== undefined) merged.reviewingPolicy = result.reviewingPolicy;
      if (result?.trackedChangeCaptures?.length) (merged.trackedChangeCaptures ||= []).push(...result.trackedChangeCaptures);
      if (result?.ok !== true) {
        merged.ok = false;
        for (const key of ['code', 'error', 'failure', 'requestId', 'receiptState', 'recoveryError']) {
          if (result?.[key] !== undefined && merged[key] === undefined) merged[key] = result[key];
        }
        if (result?.receiptUnconfirmed !== undefined) {
          merged.receiptUnconfirmed = merged.receiptUnconfirmed === true || result.receiptUnconfirmed === true;
        }
      }
      if (result?.receiptRecovery) (merged.receiptRecoveries ||= []).push(result.receiptRecovery);
    }
    if (merged.trackedChangeCaptures?.some(capture => capture.state !== 'observed')) merged.trackedChanges = [];
    if (merged.skipped.length) merged.ok = false;
    return merged;
  }

  function sanitizeOperation(operation) {
    const { contentBase64, assetRef, ...safe } = operation || {};
    if (assetRef) {
      safe.asset = {
        path: assetRef.path || safe.path,
        size: assetRef.size,
        sha256: assetRef.sha256,
        mimeType: assetRef.mimeType
      };
    }
    return safe;
  }

  function hasCancellation(result) {
    return result?.cancelled === true || result?.code === 'codex_cancelled'
      || result?.skipped?.some(entry => entry.result?.code === 'codex_cancelled');
  }

  async function binaryBaselineHash(operation, baseFiles = []) {
    const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
    const base = (baseFiles || []).find(file => file?.path === operation.path);
    let captured = valid(base?.sha256) ? base.sha256.toLowerCase() : '';
    if (typeof base?.contentBase64 === 'string' && globalThis.crypto?.subtle && typeof atob === 'function') {
      const bytes = Uint8Array.from(atob(base.contentBase64), value => value.charCodeAt(0));
      const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
      const digest = Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('');
      if (captured && captured !== digest) throw codedError('binary_asset_baseline_conflict', 'The captured binary baseline has conflicting content and hash.');
      captured = digest;
    }
    if (operation.previousSha256 != null) {
      if (!valid(operation.previousSha256) || (captured && captured !== operation.previousSha256.toLowerCase())) {
        throw codedError('binary_asset_baseline_conflict', 'The Native and browser binary baselines differ. Read the project again before replacement.');
      }
      return operation.previousSha256.toLowerCase();
    }
    return captured;
  }

  function isTransientReceiptFailure(value) {
    const code = value?.code || value?.error?.code;
    if (code) return ['page_bridge_timeout', 'page_bridge_unavailable', 'page_bridge_transport_error',
      'page_bridge_disconnected', 'network_error', 'ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED',
      'EPIPE', 'ERR_NETWORK'].includes(code);
    const message = value?.message || value?.error?.message || value?.error || '';
    return /timed?\s*out|timeout|network|transport|bridge unavailable|port.*closed|receiving end|socket hang up/i.test(String(message));
  }

  function responseError(response, fallbackCode) {
    const error = codedError(
      response?.code || response?.error?.code || fallbackCode,
      response?.reason || response?.error?.message || response?.error || 'Asset transfer failed.'
    );
    if (typeof response?.changedDocument === 'boolean') error.changedDocument = response.changedDocument;
    if (Array.isArray(response?.createdDirectories)) {
      error.createdDirectories = response.createdDirectories;
      error.folderChanged = response.folderChanged === true;
      error.fileUploadAttempted = response.fileUploadAttempted === true;
    }
    error.stage = response?.failure?.stage || 'write';
    return error;
  }
  function codedError(code, message) { const error = new Error(String(message || code)); error.code = code; return error; }
  return { create, mergeApplyResults };
});
