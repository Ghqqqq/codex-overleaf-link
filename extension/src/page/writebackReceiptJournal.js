(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CodexOverleafWritebackReceiptJournal = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function create({ getProjectId, prepareEditor, applyOperations, now = Date.now,
    retentionMs = 600000, maxReceipts = 16 }) {
    const receipts = new Map();
    let active = null;
    const clone = value => JSON.parse(JSON.stringify(value));
    function failure(code, error) { return { ok: false, code, error, changedDocument: false }; }
    function deadlineFailure(params) {
      return params.deadlineAt != null && (!Number.isFinite(params.deadlineAt) || now() >= params.deadlineAt)
        ? failure('writeback_deadline_exceeded', 'The operation deadline expired before any new write could start.') : null;
    }
    function prune() {
      for (const [id, receipt] of receipts) {
        if (receipt.state === 'completed' && now() - receipt.updatedAt > retentionMs) receipts.delete(id);
      }
      while (receipts.size >= maxReceipts) {
        const oldest = Array.from(receipts).find(([, value]) => value.state === 'completed');
        if (!oldest) break;
        receipts.delete(oldest[0]);
      }
    }
    function partialResult(receipt) {
      const applied = [], skipped = [], trackedChanges = [], trackedChangeCaptures = [];
      for (const entry of receipt.partial.values()) {
        const { operation, result } = entry;
        (result.ok ? applied : skipped).push(entry);
        if (operation.type === 'edit' && result.ok && Array.isArray(result.trackedChanges)) trackedChanges.push(...result.trackedChanges);
        if (result.trackedChangeCapture) trackedChangeCaptures.push(result.trackedChangeCapture);
      }
      return { ok: !skipped.length, applied, skipped, trackedChangeCaptures,
        trackedChanges: trackedChangeCaptures.some(value => value.state !== 'observed') ? [] : trackedChanges };
    }
    function snapshot(receipt) {
      const result = receipt.result || partialResult(receipt);
      return clone({ ok: true, requestId: receipt.id, runProjectId: receipt.projectId,
        state: receipt.state, updatedAt: receipt.updatedAt, result });
    }
    function get(params = {}) {
      if (!params.runProjectId || params.runProjectId !== getProjectId(params.runProjectId)) {
        return failure('writeback_receipt_scope_changed', 'The writeback project is no longer active.');
      }
      const receipt = receipts.get(params.requestId);
      if (!receipt || receipt.projectId !== params.runProjectId) {
        return failure('writeback_receipt_missing', 'The original writeback receipt is unavailable. Do not replay the write.');
      }
      return snapshot(receipt);
    }
    async function apply(params = {}) {
      const id = params.writebackRequestId, projectId = params.runProjectId;
      if (typeof id !== 'string' || !id || id.length > 160 || !projectId || projectId !== getProjectId(projectId)) {
        return failure('writeback_receipt_identity_invalid', 'Writeback request identity could not be confirmed.');
      }
      const fingerprint = JSON.stringify(params.operations || []);
      const previous = receipts.get(id);
      if (previous) {
        if (previous.projectId !== projectId || previous.fingerprint !== fingerprint) {
          return failure('writeback_receipt_conflict', 'The writeback request ID was reused with different operations.');
        }
        return previous.promise; // Duplicate delivery retrieves the original work; it never executes it again.
      }
      const expired = deadlineFailure(params);
      if (expired) return expired;
      if (active) return failure('writeback_in_progress', 'An earlier writeback is still running. Wait for its result before writing again.');
      prune();
      const receipt = { id, projectId, fingerprint, state: 'running', updatedAt: now(), partial: new Map() };
      receipts.set(id, receipt);
      active = receipt;
      // A verified edit and its later attribution occupy the same request-local
      // slot, including repeated edits to one path and out-of-order reopens.
      const onOperationResult = ({ operation, result }, operationIndex = params.operations.indexOf(operation)) => {
        const planned = params.operations[operationIndex];
        if (!planned || planned.type !== operation.type || planned.path !== operation.path) return;
        receipt.partial.set(operationIndex, clone({ operationIndex, operation, result }));
        receipt.updatedAt = now();
      };
      // Defer execution until the promise is assigned, including for immediately completed operations.
      receipt.promise = Promise.resolve().then(async () => {
        if (deadlineFailure(params)) return deadlineFailure(params);
        if (params.reviewingPolicy === 'no-trace-undo') {
          const prepared = await prepareEditor(params);
          if (prepared.ok !== true) return { applied: [], changedDocument: false,
            skipped: (params.operations || []).map(operation => ({ operation, result: prepared })) };
        }
        if (deadlineFailure(params)) return deadlineFailure(params);
        return applyOperations(params.operations || [], {
          baseFiles: params.baseFiles || null,
          reviewingPolicy: params.reviewingPolicy || '',
          ...(params.reviewOwnerToken ? { reviewOwnerToken: params.reviewOwnerToken } : {}),
          requireReviewing: params.requireReviewing === true,
          requireEditing: params.requireEditing === true,
          retryCreates: params.retryCreates === true,
          runProjectId: projectId,
          ...(params.deadlineAt == null ? {} : { deadlineAt: params.deadlineAt }),
          onOperationResult,
          onOperationVerified: onOperationResult
        });
      }).catch(error => ({
        ...snapshot(receipt).result, ok: false, code: error?.code || 'page_bridge_dispatch_failed',
        error: error?.message || String(error), requestId: id, changedDocument: true
      })).then(result => {
        receipt.result = clone(result && typeof result === 'object' ? result
          : { ...partialResult(receipt), ok: false, code: 'writeback_result_unconfirmed', requestId: id,
            error: 'The page returned no writeback result.' });
        receipt.partial.clear();
        receipt.state = 'completed';
        receipt.updatedAt = now();
        if (active === receipt) active = null;
        return receipt.result;
      });
      return receipt.promise;
    }
    return Object.freeze({ apply, get });
  }
  return { create };
});
