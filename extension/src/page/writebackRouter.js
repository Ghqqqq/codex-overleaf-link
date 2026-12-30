(function initCodexOverleafWritebackRouter(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./treeOperations'));
  } else {
    root.CodexOverleafWritebackRouter = factory(root.CodexOverleafTreeOperations);
  }
})(typeof window !== 'undefined' ? window : globalThis, function writebackRouterFactory(TreeOperations) {
  'use strict';
  const { fileTreeMethodNames } = TreeOperations;
  const EDITOR_READY_MS = 9000;
  const REOPEN_ALLOWANCE_MS = 10000;
  // Leave room for the next file's navigation/reopen and the final RPC reply.
  const TRACK_REMAINING_OPERATION_MS = 30000;
  const TRACK_REPLY_MARGIN_MS = 1000;
  // Overleaf can take several seconds to confirm a Reviewing/Editing switch.
  const MODE_SWITCH_CONFIRM_WAIT_MS = 5000;

  function create(deps = {}) {
    const window = deps.window || (typeof globalThis !== 'undefined' ? globalThis : {});
    const treeOperations = deps.treeOperations || {};
    const compileBridge = deps.compileBridge || { markSourceEdited() {} };
    const projectSnapshotBridge = deps.projectSnapshotBridge || {};
    const normalizeSafeProjectPath = deps.normalizeSafeProjectPath || fallbackNormalizeSafeProjectPath;
    const writebackOpenSettleMs = Number.isFinite(Number(deps.writebackOpenSettleMs))
      ? Math.max(0, Number(deps.writebackOpenSettleMs))
      : 1200;
    const diagnosticsRevision = String(deps.diagnosticsRevision || '');
    const now = deps.now || Date.now;
    // Cross-world cancel signal reader. Returns the current page-bridge
    // sequence number, which monotonically increments when content-side
    // calls pageBridge.cancelActiveWrite. applyOperationsCore captures the
    // baseline at start and re-reads between ops; any bump means the user
    // cancelled and the remaining ops should be skipped with codex_cancelled.
    const readWriteCancellationSequence = typeof deps.readWriteCancellationSequence === 'function'
      ? deps.readWriteCancellationSequence
      : () => 0;

    function invalidProjectPathResult(label = 'path') {
      return deps.invalidProjectPathResult?.(label) || {
        ok: false,
        code: 'invalid_project_path',
        reason: 'Invalid ' + label + '.'
      };
    }

    function ensureReviewing(params = {}) {
      return deps.ensureReviewing?.(params) || Promise.resolve({ ok: false, reason: 'Reviewing controls are unavailable.' });
    }

    function ensureEditing(params = {}) {
      return deps.ensureEditing?.(params) || Promise.resolve({ ok: false, reason: 'Editing controls are unavailable.' });
    }

    function getReviewingState(params = {}) {
      return deps.getReviewingState?.(params) || { reviewing: { ok: false }, signals: {} };
    }

    function isEditingConfirmedForNoTraceUndo(state = {}) {
      return deps.isEditingConfirmedForNoTraceUndo?.(state) === true;
    }

    // Authoritative "is Reviewing / Track Changes positively ON" check, wired to
    // the page bridge's aria-aware isReviewingConfirmedForWrite. Unlike a bare
    // reviewing.ok read this does not treat a control merely *labelled*
    // "Reviewing" (with no active aria) as proof that Track Changes is on, so it
    // is the correct strict gate for the Accept replay's Editing-mode switch.
    function isReviewingConfirmedForWrite(state = {}) {
      return deps.isReviewingConfirmedForWrite?.(state) === true;
    }

    function setReviewingEnabled(enabled, params = {}) {
      return deps.setReviewingEnabled?.(enabled, params) || Promise.resolve({ ok: false, enabled });
    }

    function summarizeReviewingToggleResult(result = {}) {
      return deps.summarizeReviewingToggleResult?.(result) || {
        ok: result.ok === true,
        changed: result.changed === true,
        enabled: result.enabled === true,
        code: result.code || '',
        reason: result.reason || ''
      };
    }

    function getActiveFilePath() {
      return treeOperations.getActiveFilePath?.() || '';
    }

    function getActiveEditorIdentity() {
      return deps.getActiveEditorIdentity?.() ?? null;
    }

    function activeEditorIdentityChanged(previous) {
      // When no detector is wired (test/early-init), assume identity changed
      // so callers re-run their per-op editor checks rather than silently
      // reusing stale state.
      return deps.activeEditorIdentityChanged
        ? deps.activeEditorIdentityChanged(previous)
        : true;
    }

    function openFileByPath(filePath, options = {}) {
      return treeOperations.openFileByPath?.(filePath, options) || Promise.resolve({ ok: false, reason: 'Tree operations are unavailable' });
    }

    function projectPathExists(filePath) {
      return treeOperations.projectPathExists?.(filePath) === true;
    }

    // Distinct from `projectPathExists` (which boolean-collapses an
    // unavailable implementation): returns true only when the underlying
    // treeOperations actually exposes a projectPathExists hook. Used by
    // emit sites that only want to fire target_file_not_found when we have
    // a real path-existence check — older test harnesses do not stub the
    // hook, and treating "no hook" as "path missing" would break them.
    function hasProjectPathExistsHook() {
      return treeOperations.projectPathExists instanceof Function;
    }

    function findFileTreeManager() {
      return treeOperations.findFileTreeManager?.() || null;
    }

    function readActiveEditorText() {
      return deps.readActiveEditorText?.();
    }

    function waitForActiveEditorText(filePath, timeoutMs, options = {}) {
      if (treeOperations.waitForActiveEditorText) {
        return treeOperations.waitForActiveEditorText(filePath, timeoutMs, options);
      }
      return Promise.resolve({
        ok: true,
        path: filePath || getActiveFilePath(),
        text: readActiveEditorText()
      });
    }

    function contentSignature(content) {
      if (treeOperations.contentSignature) {
        return treeOperations.contentSignature(content);
      }
      const text = String(content ?? '');
      return `${text.length}:${text.slice(0, 80)}:${text.slice(-80)}`;
    }

    function contentFingerprint(content) {
      const text = String(content ?? '');
      let hash = 2166136261;
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 16777619) >>> 0;
      }
      return {
        length: text.length,
        normalizedLength: normalizeEditorTextForComparison(text).length,
        hash: hash.toString(16).padStart(8, '0'),
        blank: text.trim().length === 0
      };
    }

    function replaceActiveEditorText(text, options) {
      return deps.replaceActiveEditorText?.(text, options) || { ok: false, reason: 'Editor adapter is unavailable' };
    }

    function replaceActiveEditorPatches(patches, nextContent, options) {
      return deps.replaceActiveEditorPatches?.(patches, nextContent, options) || { ok: false, reason: 'Editor adapter is unavailable' };
    }

    function collectElements(selector, limit) {
      return deps.collectElements?.(selector, limit) || [];
    }

    function uniqueNodes(nodes) {
      return deps.uniqueNodes?.(nodes) || Array.from(new Set(nodes || []));
    }

    function readNodeSignalText(node) {
      return deps.readNodeSignalText?.(node) || '';
    }

    function isInsideCodexPanel(node) {
      return deps.isInsideCodexPanel?.(node) === true;
    }

    function normalizeReviewingSignalText(value) {
      return deps.normalizeReviewingSignalText?.(value) || String(value || '').replace(/\s+/g, ' ').trim();
    }

    function clickNode(node) {
      if (deps.clickNode) {
        deps.clickNode(node);
        return;
      }
      if (node?.click) {
        node.click();
        return;
      }
      node?.dispatchEvent?.(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }

    function delay(ms) {
      if (deps.delay) {
        return deps.delay(ms);
      }
      return new Promise(resolve => window.setTimeout(resolve, ms));
    }

    function compact(value, limit) {
      if (deps.compact) {
        return deps.compact(value, limit);
      }
      const text = String(value || '').replace(/\s+/g, ' ').trim();
      return text.length > limit ? text.slice(0, limit - 3) + '...' : text;
    }

    function buildWritebackDebug(stage, operation, baseFileLookup, currentText, extra = {}) {
      const filePath = normalizeSafeProjectPath(operation?.path || '');
      const baseKnown = Boolean(baseFileLookup && filePath && baseFileLookup.has(filePath));
      const baseContent = baseKnown ? baseFileLookup.get(filePath) : '';
      return {
        stage,
        revision: diagnosticsRevision,
        operationPath: filePath,
        operationType: operation?.type || '',
        activePath: getActiveFilePath(),
        current: contentFingerprint(currentText),
        baseKnown,
        base: baseKnown ? contentFingerprint(baseContent) : null,
        ...extra
      };
    }

    function attachWritebackDebug(result, stage, operation, baseFileLookup, currentText, extra = {}) {
      if (!result || typeof result !== 'object') {
        return result;
      }
      return {
        ...result,
        debug: buildWritebackDebug(stage, operation, baseFileLookup, currentText, extra)
      };
    }

    // Inline mirror of the page-side subset of the FailureReason §9 catalog used by
    // T4 emit sites. Keeping it inline avoids an extra script-load dependency for
    // the page-injected bundle; the catalog itself is duplicated in
    // shared/failureReasons.js (FAILURE_CODE_CATALOG) — keep in sync when adding
    // codes. Each entry mirrors stage / severity / defaultRetryable /
    // fallbackUserMessage / fallbackNextAction.
    const PAGE_FAILURE_CATALOG = {
      target_file_not_found: {
        stage: 'navigation', severity: 'blocked', defaultRetryable: true,
        fallbackUserMessage: 'Codex could not find the target file in this Overleaf project.',
        fallbackNextAction: 'Check the file name/path in Overleaf and retry.'
      },
      target_file_open_failed: {
        stage: 'navigation', severity: 'blocked', defaultRetryable: true,
        fallbackUserMessage: 'Codex could not open the target file in Overleaf.',
        fallbackNextAction: 'Expand the folder or manually open the file, then retry.'
      },
      target_file_not_active: {
        stage: 'navigation', severity: 'blocked', defaultRetryable: true,
        fallbackUserMessage: 'Codex tried to write the target file, but another file was active at write time.',
        fallbackNextAction: 'Open the target file in Overleaf, then retry this run.'
      },
      target_editor_not_ready: {
        stage: 'navigation', severity: 'blocked', defaultRetryable: true,
        fallbackUserMessage: 'Target file is active but the editor was not ready before timeout.',
        fallbackNextAction: 'Wait for Overleaf to finish loading, then retry.'
      },
      prior_edit_failed: {
        stage: 'preflight', severity: 'blocked', defaultRetryable: false,
        fallbackUserMessage: 'Codex skipped this edit because an earlier edit to the same file failed.',
        fallbackNextAction: 'Check the earlier failure and the current file before retrying.'
      },
      stale_source_changed: {
        stage: 'preflight', severity: 'blocked', defaultRetryable: true,
        fallbackUserMessage: 'The file changed while Codex was working.',
        fallbackNextAction: 'Review the current file, then rerun the task.'
      },
      document_identity_mismatch: {
        stage: 'preflight', severity: 'blocked', defaultRetryable: true,
        fallbackUserMessage: 'Codex could not confirm that the editor content belongs to the target file, so it was not used.',
        fallbackNextAction: 'Wait for the target file to open and settle, then retry. Reload Overleaf if this continues.'
      },
      patch_anchor_not_found: {
        stage: 'preflight', severity: 'blocked', defaultRetryable: true,
        fallbackUserMessage: 'The edit anchor no longer matches current Overleaf content.',
        fallbackNextAction: 'Rerun the task against the current document.'
      },
      write_operation_failed: {
        stage: 'write', severity: 'error', defaultRetryable: true,
        fallbackUserMessage: 'Editor write call failed.',
        fallbackNextAction: 'Retry after the editor is stable.'
      },
      write_observed_mismatch: {
        stage: 'verify', severity: 'error', defaultRetryable: false,
        fallbackUserMessage: 'Codex attempted to write, but the content read back from Overleaf did not match the approved change.',
        fallbackNextAction: 'Open Technical Details and compare expected vs observed.'
      },
      editing_not_confirmed: {
        stage: 'reviewing', severity: 'blocked', defaultRetryable: true,
        fallbackUserMessage: 'Editing mode could not be proven stable.',
        fallbackNextAction: 'Do not write; check the mode selector and retry.'
      },
      tracked_changes_remain: {
        stage: 'reviewing', severity: 'warning', defaultRetryable: true,
        fallbackUserMessage: 'Accept/reject operation finished but tracked changes remain.',
        fallbackNextAction: 'Open Overleaf Reviewing and inspect remaining changes.'
      }
    };

    // Build a structured FailureReason record (§7) for emit at the page layer.
    // `overrides` merges into the entry: callers supply `file` / `activeFile` /
    // `userMessage` / `evidence` / `changedDocument` / `terminalState` etc.
    function buildPageFailure(code, overrides) {
      const entry = PAGE_FAILURE_CATALOG[code];
      if (!entry) {
        return null;
      }
      const merged = overrides || {};
      const failure = {
        code,
        stage: entry.stage,
        severity: entry.severity,
        userMessage: merged.userMessage || entry.fallbackUserMessage,
        retryable: merged.retryable === undefined ? entry.defaultRetryable : merged.retryable === true,
        nextAction: merged.nextAction || entry.fallbackNextAction
      };
      if (merged.file !== undefined) failure.file = merged.file;
      if (merged.activeFile !== undefined) failure.activeFile = merged.activeFile;
      if (merged.operationType !== undefined) failure.operationType = merged.operationType;
      if (merged.changedDocument !== undefined) failure.changedDocument = merged.changedDocument === true;
      if (merged.terminalState !== undefined) failure.terminalState = merged.terminalState;
      if (merged.technicalMessage !== undefined) failure.technicalMessage = merged.technicalMessage;
      if (merged.evidence !== undefined) failure.evidence = merged.evidence;
      return failure;
    }

    function normalizeTextPatches(patches, length) {
      if (deps.normalizeTextPatches) {
        return deps.normalizeTextPatches(patches, length);
      }
      const normalized = [];
      let previousTo = 0;
      for (const rawPatch of patches || []) {
        const from = Number(rawPatch?.from);
        const to = Number(rawPatch?.to);
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > length) {
          return {
            ok: false,
            code: 'invalid_patch',
            reason: 'Codex generated an invalid patch range.'
          };
        }
        if (from < previousTo) {
          return {
            ok: false,
            code: 'invalid_patch',
            reason: 'Codex generated overlapping patch ranges.'
          };
        }
        previousTo = to;
        normalized.push({
          from,
          to,
          expected: String(rawPatch.expected ?? ''),
          insert: String(rawPatch.insert ?? '')
        });
      }
      return {
        ok: true,
        patches: normalized
      };
    }

  async function applyOperations(operations, options = {}) {
    if (options.reviewingPolicy === 'no-trace-undo') {
      const Context = window.CodexOverleafReviewContext || (typeof module === 'object' && module.exports ? require('./reviewContext') : null);
      return Context.create({ window, now, readWriteCancellationSequence, getProjectId: () => treeOperations.getProjectId?.() }, options).run(
        (scoped, input) => applyOperationsWithNoTraceUndo(operations, { ...input, reviewGuard: scoped.reviewGuard, reviewAwait: scoped.reviewAwait }));
    }
    const hasOperations = (operations || []).length > 0;
    const trackReviewingChanges = options.requireReviewing === true && hasOperations;
    let reviewingPolicy = null;
    if (options.requireReviewing === true && hasOperations) {
      const reviewing = await ensureReviewing({ waitMs: MODE_SWITCH_CONFIRM_WAIT_MS, runProjectId: options.runProjectId });
      if (!reviewing.ok) {
        return buildReviewingRequiredBlockedResult(operations, reviewing);
      }
    } else if (options.requireEditing === true && hasOperations) {
      const editing = await ensureEditing({ waitMs: MODE_SWITCH_CONFIRM_WAIT_MS, runProjectId: options.runProjectId });
      if (!editing.ok) {
        return buildEditingRequiredBlockedResult(operations, editing);
      }
      reviewingPolicy = {
        policy: 'editing-write',
        disabled: editing.activated === true,
        leftEditing: true,
        reason: editing.activated ? 'switched_to_editing_before_write' : 'editing_already_confirmed',
        disable: summarizeReviewingToggleResult({
          ok: true,
          changed: editing.activated === true,
          enabled: false,
          reason: editing.activated ? 'Switched to Editing before untracked write.' : 'Editing already confirmed before untracked write.'
        })
      };
    }
    const retryReplay = options.retryCreates === true ? new Map() : null;
    if (retryReplay) {
      const previousByPath = new Map();
      operations = operations.map((operation, index) => {
        const { type, path, patches, replaceAll, sequence = index } = normalizeOperationPaths(operation);
        const previous = previousByPath.get(path);
        if (type !== 'edit') {
          previousByPath.delete(path);
          return operation;
        }
        const payload = patches?.length ? JSON.stringify(patches.map(({ from, to, expected, insert }) => [from, to, expected, insert]))
          : typeof replaceAll === 'string' ? JSON.stringify(replaceAll) : null;
        const replay = { previous, payload, duplicate: payload !== null && payload === previous?.payload };
        previousByPath.set(path, replay);
        retryReplay.set(sequence, retryReplay.has(sequence) ? null : replay);
        return { ...operation, sequence };
      });
    }
    const result = await applyOperationsCore(operations, {
      ...options,
      retryReplay,
      noTraceUndo: false,
      trackReviewingChanges
    });
    return reviewingPolicy
      ? {
        ...result,
        reviewingPolicy
      }
      : result;
  }

  async function confirmNoTraceUndoEditing(options = {}) {
    let changed = false;
    let toggle = { ok: true, changed: false, enabled: false };
    for (let attempt = 0; attempt < 2; attempt++) {
      const blocked = options.reviewGuard?.();
      if (blocked) return blocked;
      if (!isEditingConfirmedForNoTraceUndo(getReviewingState({}))) {
        toggle = await setReviewingEnabled(false, { waitMs: MODE_SWITCH_CONFIRM_WAIT_MS });
        if (!toggle.ok && (!['editing_not_confirmed', 'reviewing_disable_failed'].includes(toggle.code)
          || !isEditingConfirmedForNoTraceUndo(getReviewingState({})))) return toggle;
        changed = changed || toggle.changed === true;
      }
      await delay(180);
      if (!isEditingConfirmedForNoTraceUndo(getReviewingState({}))) continue;
      await delay(180);
      if (isEditingConfirmedForNoTraceUndo(getReviewingState({})))
        return { ...toggle, ok: true, changed, enabled: false };
    }
    return { ok: false, code: 'editing_not_confirmed',
      reason: 'Overleaf Editing mode did not remain confirmed before undo; no undo write was started.' };
  }

  async function awaitReview(options, work) {
    try { return options.reviewAwait ? await options.reviewAwait(work) : await work(); }
    catch (error) { if (error?.reviewFailure) return error.reviewFailure; throw error; }
  }

  async function applyOperationsWithNoTraceUndo(operations, options = {}) {
    const disabled = await awaitReview(options, () => confirmNoTraceUndoEditing(options));
    if (!disabled.ok) return buildNoTraceUndoBlockedResult(operations, disabled);
    const result = await applyOperationsCore(operations, {
      ...options, noTraceUndo: true, trackReviewingChanges: false
    });
    const reviewingPolicy = { policy: 'no-trace-undo', disabled: disabled.changed === true, restored: false,
      reason: disabled.changed ? 'left_editing_after_undo' : 'editing_already_confirmed' };
    if (disabled.changed) {
      reviewingPolicy.leftEditing = true;
      reviewingPolicy.disable = summarizeReviewingToggleResult(disabled);
    }
    return { ...result, reviewingPolicy };
  }

  async function applyOperationsCore(operations, options = {}) {
    const applied = [];
    const skipped = [];
    const trackedChanges = [];
    const trackedChangeCaptures = [];
    const safeBaseFiles = normalizeBaseFilesForSafety(options.baseFiles);
    const baseFileLookup = window.CodexOverleafStaleGuard?.buildBaseFileLookup(safeBaseFiles);
    // Binary and unread entries are not independent empty-text references.
    const provenanceReferences = new Map((Array.isArray(safeBaseFiles) ? safeBaseFiles : [])
      .filter(file => file.kind !== 'binary' && typeof file.content === 'string')
      .map(file => [file.path, file.content]));
    const baseBinaryFileLookup = buildBaseBinaryFileLookup(safeBaseFiles);
    // Recheck project identity between awaited operations and before each write.
    const runProjectId = typeof options.runProjectId === 'string' ? options.runProjectId : '';
    const writeGuardSurface = window.CodexOverleafWriteGuard?.create({
      window,
      document: window.document,
      treeOperations
    });
    // Preserve the actual result of an in-flight operation so its readback and
    // undo evidence survive cancellation. The checkpoints stop undispatched work.
    const cancelBaselineSequence = readWriteCancellationSequence();
    const cancelledSkipResult = {
      ok: false,
      code: 'codex_cancelled',
      reason: 'The Codex run was cancelled by the user while the writeback was in flight; remaining operations were not applied.',
      failure: {
        code: 'codex_run_cancelled',
        stage: 'write',
        severity: 'info',
        userMessage: 'The Codex run was cancelled by the user during writeback; remaining file operations were skipped.',
        nextAction: 'Start a new run if you want to apply these changes.',
        retryable: true,
        terminalState: 'cancelled',
        changedDocument: false
      }
    };
    const plan = operations.map(normalizeOperationPaths);
    const operationIndices = new Map(plan.map((operation, index) => [operation, index]));
    const createCandidates = plan.filter(operation => operation.type === 'create'
      && operations.filter(other => [other.path, other.to].includes(operation.path)).length === 1);
    const createBatch = createCandidates.length && typeof deps.beginTextCreateBatch === 'function'
      ? await deps.beginTextCreateBatch(createCandidates, { isCurrent: () =>
        treeOperations.getProjectId?.() === runProjectId && readWriteCancellationSequence() === cancelBaselineSequence }) : null;
    const deferredCreates = [];
    let haltRemainingOperations = false;
    const reopenQueue = new Map();
    const failedEdits = new Map();
    const initialWrite = !options.retryReplay && !options.noTraceUndo;
    let reopenBlock = null;
    const deadlineFailure = () => Number.isFinite(options.deadlineAt) && now() >= options.deadlineAt
      ? { ok: false, code: 'writeback_deadline_exceeded', changedDocument: false,
        reason: 'The undo time budget expired before this operation could start.' } : null;
    const projectBlock = projectId => {
      if (!writeGuardSurface) return { ok: false, code: 'editor_project_id_unavailable', changedDocument: false };
      const code = !runProjectId || !projectId ? 'editor_project_id_unavailable'
        : projectId !== runProjectId ? 'aborted_project_changed' : '';
      return code ? writeGuardSurface.abortDispatchResult(code, runProjectId || null, projectId).skipped[0].result : null;
    };
    const editOptions = navigation => ({ navigation, baseFileLookup, provenanceReferences, runProjectId, deadlineAt: options.deadlineAt,
      captureDeadlineAt: Number.isFinite(options.deadlineAt) ? options.deadlineAt - TRACK_REPLY_MARGIN_MS
        - (plan.length - applied.length - skipped.length - 1) * TRACK_REMAINING_OPERATION_MS : Infinity,
      onVerified: (operation, result) => options.onOperationVerified?.({ operation, result }, operationIndices.get(operation)),
      retryReplay: options.retryReplay,
      reviewGuard: options.reviewGuard, reviewAwait: options.reviewAwait,
      recheckEditDispatch: () => {
        if (readWriteCancellationSequence() !== cancelBaselineSequence) return cancelledSkipResult;
        return projectBlock(writeGuardSurface?.getEditorProjectIdPageSide(runProjectId));
      },
      recheckWriteProject: writeGuardSurface ? () => {
        const expired = options.reviewGuard?.() || deadlineFailure();
        return expired ? { applied: [], skipped: [{ operation: {}, result: expired }] }
          : writeGuardSurface.runWriteGuard({ runProjectId });
      } : null,
      trackReviewingChanges: options.trackReviewingChanges === true, noTraceUndo: options.noTraceUndo === true });
    const record = (operation, result) => {
      if (operation.type === 'edit' && options.retryReplay?.get(operation.sequence)?.duplicate) {
        result = { ...result, confirmOnly: true };
      }
      if (result.trackedChangeCapture) trackedChangeCaptures.push(result.trackedChangeCapture);
      if (operation.type === 'edit' && result.ok && Array.isArray(result.trackedChanges)) {
        trackedChanges.push(...result.trackedChanges);
      }
      (result.ok ? applied : skipped).push({ operation, result });
      options.onOperationResult?.({ operation, result }, operationIndices.get(operation));
    };

    const skipRemaining = (from, result) => {
      for (const [index, operation] of plan.entries()) {
        const pending = operation.type === 'edit' && reopenQueue.get(operation.path);
        if (pending && (index >= from || pending.operations.has(operation))) {
          record(operation, operation === pending.head ? pending.result : priorEditFailed(operation.path, pending.result));
        } else if (index >= from) skipped.push({ operation, result });
      }
      reopenQueue.clear();
    };
    const stopReason = () => options.reviewGuard?.()
      || (readWriteCancellationSequence() !== cancelBaselineSequence && cancelledSkipResult) || deadlineFailure();
    for (const [index, operation] of plan.entries()) {
      let blocked = stopReason();
      if (!blocked && runProjectId && writeGuardSurface) {
        const guardBlock = await writeGuardSurface.runWriteGuard({ runProjectId });
        blocked = guardBlock?.skipped[0].result || stopReason();
      }
      if (blocked) {
        skipRemaining(index, blocked);
        break;
      }
      if (operation.type !== 'edit') {
        for (const path of [operation.path, operation.to]) {
          const pending = reopenQueue.get(path);
          if (pending) pending.conflict = true;
        }
      }
      const pathSafety = validateOperationProjectPaths(operation);
      if (!pathSafety.ok) {
        if (initialWrite && operation.type === 'edit' && operation.path) failedEdits.set(operation.path, pathSafety);
        skipped.push({ operation, result: pathSafety });
        continue;
      }
      let result;
      if (operation.type === 'edit') {
        const failed = failedEdits.get(operation.path);
        if (failed) {
          record(operation, priorEditFailed(operation.path, failed));
          continue;
        }
        const pending = reopenQueue.get(operation.path);
        if (pending) {
          pending.operations.add(operation);
          continue;
        }
        const navigation = { identityContext: documentIdentityContext(operation.path, runProjectId) };
        result = await applyEditOperation(operation, editOptions(navigation));
        if (isUntouchedNavigationFailure(result) || isRetryableIdentityFailure(result)) {
          navigation.reopening = true;
          reopenQueue.set(operation.path, { head: operation, operations: new Set([operation]), navigation, result });
          continue;
        }
        if (!result.ok && (initialWrite || result.failure?.stage === 'navigation' || result.failure?.code === 'document_identity_mismatch')) {
          failedEdits.set(operation.path, result);
        }
      } else if (['binary-create', 'overwrite-binary'].includes(operation.type)) {
        result = await applyBinaryAssetOperation(operation, { baseFileLookup, baseBinaryFileLookup });
      } else if (['create', 'rename', 'move', 'delete'].includes(operation.type)) {
        result = await applyFileTreeOperation(operation, { baseFileLookup, runProjectId, deadlineAt: options.deadlineAt, reviewGuard: options.reviewGuard, noTraceUndo: options.noTraceUndo === true,
          createBatch: createBatch?.targets.has(operation.path) ? createBatch : null,
          retryCreates: options.retryCreates === true });
      } else {
        skipped.push({
          operation,
          result: {
            ok: false,
            reason: `Unsupported operation type: ${operation.type}`
          }
        });
        continue;
      }
      if (operation.type === 'create' && createBatch?.pending.has(operation.path)
        && !createBatch.blocked.has(operation.path)) {
        deferredCreates.push({ operation, result });
        continue;
      }
      record(operation, result);
      if (operation.type === 'move' && operation.moveProof && !result.ok) {
        haltRemainingOperations = true;
        skipRemaining(index + 1, { ok: false, code: 'file_plan_not_completed', changedDocument: false,
          reason: 'The file move did not finish; the remaining file plan was not started.' }); break;
      }
    }

    const checkReopenBlock = () => stopReason() || projectBlock(treeOperations.getProjectId?.())
      || skipped.find(({ result }) => result?.code === 'aborted_project_changed' || result?.code === 'editor_project_id_unavailable')?.result;
    const reopenDelayMs = deps.reopenRetryDelayMs ?? 1200;
    const retry = [...reopenQueue.values()].some(entry => !entry.conflict)
      && !haltRemainingOperations && !checkReopenBlock()
      && (!Number.isFinite(options.deadlineAt) || now() + reopenDelayMs < options.deadlineAt);
    if (retry) await delay(reopenDelayMs);
    for (const entry of reopenQueue.values()) {
      let failed = null;
      for (const operation of entry.operations) {
        if (failed) {
          record(operation, priorEditFailed(operation.path, failed));
          continue;
        }
        let result = entry.result;
        if (retry && !entry.conflict) {
          reopenBlock ||= checkReopenBlock();
          if (!reopenBlock && runProjectId && writeGuardSurface) {
            const blocked = await writeGuardSurface.runWriteGuard({ runProjectId });
            reopenBlock = blocked?.skipped[0].result || checkReopenBlock();
          }
          if (!reopenBlock) {
            // Edits queued behind a confirmed head start a fresh identity trace.
            if (operation !== entry.head) delete entry.navigation.firstIdentityReason;
            result = await applyEditOperation(operation, editOptions(entry.navigation));
            if (operation === entry.head && entry.result.code === 'editor_document_not_switched'
              && result.code === entry.result.code && result.failure.code !== entry.result.failure.code) {
              result = entry.result;
            } else if (operation === entry.head && isRetryableIdentityFailure(entry.result)
              && result.code === 'editor_document_not_switched') {
              // The reopen never confirmed identity either; keep the identity cause.
              result = withReopenWait(entry.result, entry.result, result);
            } else if (operation === entry.head && result.failure?.code === 'document_identity_mismatch') {
              result = withReopenWait(result, entry.result, result);
            }
          } else if (operation !== entry.head) result = reopenBlock;
        }
        if (!result.ok) failed = result;
        record(operation, result);
      }
    }

    if (deferredCreates.length) {
      const confirmed = await deps.finishTextCreateBatch(createBatch, deferredCreates, applied);
      for (const entry of confirmed) {
        (entry.result.ok ? applied : skipped).push(entry);
        if (entry.result.ok) recordFileTreeOperationSuccess(entry.operation, baseFileLookup);
        options.onOperationResult?.(entry, operationIndices.get(entry.operation));
      }
    }
    if (applied.some(entry => entry.result?.changedDocument !== false)) {
      compileBridge.markSourceEdited();
    }

    return {
      ok: skipped.length === 0,
      applied,
      skipped,
      ...(haltRemainingOperations ? { haltRemainingOperations: true } : {}),
      trackedChanges: trackedChangeCaptures.some(capture => capture.state !== 'observed') ? [] : mergeTrackedChangeRefs(trackedChanges),
      trackedChangeCaptures
    };
  }

  const isUntouchedNavigationFailure = result => result?.ok === false && result.failure?.stage === 'navigation'
    && ['target_file_open_failed', 'target_file_not_active', 'target_editor_not_ready'].includes(result.failure.code)
    && result.failure.changedDocument === false && result.failure.evidence?.writeStarted === false;

  // Unconfirmed identity can be a slow Overleaf switch and gets the same single
  // reopen. A changed target document at the path is a real change and does not.
  const isRetryableIdentityFailure = result => result?.ok === false && result.failure?.code === 'document_identity_mismatch'
    && result.failure.changedDocument === false && result.failure.evidence?.writeStarted === false
    && result.failure.evidence.identityReason !== 'target_changed';

  // A reopened identity failure reports the editor wait of both attempts
  // (without the shared reopen delay) in evidence and debug.
  function withReopenWait(identity, first, reopen) {
    const elapsedMs = Math.max(0, Math.round((Number(first.failure?.evidence?.elapsedMs) || 0)
      + (Number(reopen.failure?.evidence?.elapsedMs) || 0)));
    return { ...identity, debug: { ...identity.debug, elapsedMs, reopenAttempted: true },
      failure: { ...identity.failure, evidence: { ...identity.failure.evidence, elapsedMs, reopenAttempted: true } } };
  }

  function priorEditFailed(filePath, predecessor) {
    const failure = buildPageFailure('prior_edit_failed', { file: filePath, operationType: 'edit', changedDocument: false,
      evidence: { writeStarted: false, predecessorPath: filePath,
        predecessorCode: predecessor.failure?.code || predecessor.code || 'unknown_legacy_failure' } });
    return { ok: false, code: failure.code, reason: failure.userMessage, changedDocument: false, failure };
  }

  function documentIdentityContext(filePath, projectId = treeOperations.getProjectId?.()) {
    const target = (deps.resolveTargetDocument || treeOperations.resolveTargetDocument)?.(filePath, { projectId });
    return { projectId, targetDocumentId: target?.status === 'known' ? target.documentId : '' };
  }

  function documentProvenance(filePath, text, references, context = documentIdentityContext(filePath)) {
    const capture = (deps.captureEditorDocument || treeOperations.captureEditorDocument)?.({ path: filePath, projectId: context.projectId });
    const target = (deps.resolveTargetDocument || treeOperations.resolveTargetDocument)?.(filePath, { projectId: context.projectId });
    // `reason` keeps the internal identity cause for failure evidence.
    const mismatch = reason => ({ ok: false, code: 'document_identity_mismatch', identityState: 'mismatch', reason });
    if (target?.status === 'known' && context.targetDocumentId && target.documentId !== context.targetDocumentId)
      return mismatch('target_changed');
    if (context.projectId && treeOperations.getProjectId?.() !== context.projectId) return mismatch('project_changed');
    if (capture?.identityState === 'mismatch' || capture?.reason === 'navigation_conflict') return capture;
    if (capture?.ok) {
      const id = capture.documentIdentity.documentId;
      if (context.targetDocumentId && context.targetDocumentId !== id) return mismatch('target_changed');
      context.targetDocumentId = id;
      return { ok: true, identityState: 'match', capture };
    }
    if (typeof text !== 'string')
      return { ok: false, code: 'document_identity_mismatch', identityState: 'fallback', reason: capture?.reason || 'unread_document' };
    const fallback = window.CodexOverleafStaleGuard?.assessDocumentProvenance?.({ path: filePath, text, references })
      || { ok: true, identityState: 'fallback' };
    return { ...fallback, reason: fallback.ok ? capture?.reason || 'identity_unavailable' : 'fallback_text_match' };
  }

  async function settleDocumentProvenance(filePath, references, context, deadlineAt = Infinity) {
    const deadline = Math.min(deadlineAt, Date.now() + TreeOperations.ACTIVE_EDITOR_STABILITY_MS);
    let result;
    do {
      result = documentProvenance(filePath, readActiveEditorText(), references, context);
      if (result.identityState === 'match' || result.identityState === 'mismatch' || Date.now() >= deadline) return result;
      await delay(Math.min(50, deadline - Date.now()));
    } while (Date.now() <= deadline);
    return result;
  }

  // Evidence carries only identity causes, state and timing: never editor text or hashes.
  // `firstReason` is the first unconfirmed identity cause seen for this edit,
  // so a transient switch state is distinguishable from a persistent one.
  function documentMismatchResult(filePath, provenance = { ok: false, code: 'document_identity_mismatch', identityState: 'mismatch' },
    { elapsedMs = 0, reopening = false, firstReason } = {}) {
    const identityReason = typeof provenance.reason === 'string' && provenance.reason ? provenance.reason : 'unknown';
    const identityState = ['mismatch', 'unavailable', 'fallback'].includes(provenance.identityState) ? provenance.identityState : 'mismatch';
    const evidence = { ...(provenance.matchedPath !== undefined ? { matchedPath: provenance.matchedPath } : {}), writeStarted: false,
      identityReason, firstIdentityReason: typeof firstReason === 'string' && firstReason ? firstReason : identityReason,
      identityState, elapsedMs: Math.max(0, Math.round(Number(elapsedMs) || 0)), reopenAttempted: reopening === true };
    const failure = buildPageFailure('document_identity_mismatch', { file: filePath,
      operationType: 'edit', changedDocument: false, evidence });
    // The run card's skipped-file Debug line renders `debug`; keep it content-free.
    const debug = { stage: 'document_identity_mismatch:' + identityReason, revision: diagnosticsRevision,
      operationPath: filePath, activePath: getActiveFilePath(), elapsedMs: evidence.elapsedMs, identityState,
      ...(evidence.firstIdentityReason !== identityReason ? { firstIdentityReason: evidence.firstIdentityReason } : {}),
      reopenAttempted: evidence.reopenAttempted };
    return { ...provenance, changedDocument: false, reason: failure.userMessage, debug, failure };
  }

  function hasMountedEditorRead(capture, text) {
    if (typeof text !== 'string') return false;
    if (capture?.ok) return capture.text === text;
    const identity = getActiveEditorIdentity();
    if (identity?.type === 'codemirror-view') {
      const view = identity.view, doc = view?.state?.doc;
      return view?.dom?.isConnected === true && typeof view.dispatch === 'function' && doc === identity.doc
        && doc?.length === text.length && doc.toString() === text;
    }
    return false;
  }

  function retrySourceChanged(path) {
    const reason = `${path} changed since the failed sync. No edit was applied. Rerun the task.`;
    return { ok: false, code: 'stale_source_changed', reasonKey: 'retrySourceChanged', reason, changedDocument: false,
      failure: buildPageFailure('stale_source_changed', { file: path, operationType: 'retry-edit',
        changedDocument: false, retryable: false, userMessage: reason, evidence: { writeStarted: false } }) };
  }

  async function applyEditOperation(operation, options = {}) {
    const reviewBlock = options.reviewGuard?.();
    if (reviewBlock) return reviewBlock;
    const replay = options.retryReplay?.get(operation.sequence);
    if (options.retryReplay && (!replay || (replay.previous && !replay.previous.confirmed))) return retrySourceChanged(operation.path);
    const currentPath = getActiveFilePath();
    const identityContext = options.navigation.identityContext;
    const startedAt = now(), reopening = options.navigation.reopening === true;
    const identityMismatch = provenance => documentMismatchResult(operation.path, provenance,
      { elapsedMs: now() - startedAt, reopening, firstReason: options.navigation.firstIdentityReason });
    const editorReady = await awaitReview(options, () => ensureEditorReadyForOperation(operation, currentPath, identityContext, options));
    if (!editorReady.ok) return editorReady;

    if (options.noTraceUndo === true) {
      const editing = await awaitReview(options, () => confirmNoTraceUndoEditing(options));
      if (!editing.ok) return buildNoTraceUndoBlockedResult([operation], editing).skipped[0].result;
    }
    const trackReviewingChanges = options.trackReviewingChanges === true;
    const forbidTrackedChanges = options.forbidTrackedChanges === true;
    const hasPatches = Array.isArray(operation.patches) && operation.patches.length > 0;
    const base = replay?.duplicate ? replay.previous.base : options.baseFileLookup?.get(operation.path);
    if (replay) replay.base = base;
    const lookup = replay?.duplicate ? new Map([[operation.path, base]]) : options.baseFileLookup;
    const intended = hasPatches && typeof base === 'string' && !options.noTraceUndo
      ? applyTextPatches(base, operation.patches) : replay && typeof operation.replaceAll === 'string'
        ? { ok: true, text: operation.replaceAll } : null;
    if (replay && (!intended?.ok || !window.CodexOverleafStaleGuard)) return retrySourceChanged(operation.path);
    const checkFreshness = (text, capture) => window.CodexOverleafStaleGuard?.checkOperationFreshness(
      operation, text, lookup, { noTraceUndo: options.noTraceUndo, retryReplay: Boolean(replay), confirmOnly: replay?.duplicate,
        patchedBase: intended?.ok && hasMountedEditorRead(capture, text) ? intended.text : undefined }
    ) || { ok: true };
    let current = editorReady.text;
    let freshness = checkFreshness(current, editorReady.capture);
    if (!freshness.ok) {
      const ready = await awaitReview(options, () => waitForFreshEditorTextForOperation(operation, checkFreshness, 1500, identityContext, options.provenanceReferences));
      if (options.reviewGuard?.()) return options.reviewGuard();
      if (!ready.ok) {
        if (replay) return retrySourceChanged(operation.path);
        const decorated = attachWritebackDebug(freshness, 'stale_guard', operation, options.baseFileLookup, current, {
          initialActivePath: currentPath,
          editorReadyDebug: editorReady.debug || null,
          waitFresh: ready
        });
        // §9.2: legacy stale_snapshot / stale_patch_range / missing_base_file
        // map to canonical preflight failure codes. The structured failure
        // attaches the per-emit-site evidence so the run card / final report
        // can render with file context without round-tripping through the
        // normalizer's legacy mapping.
        const staleCode = freshness.code === 'missing_base_file'
          ? 'missing_base_file'
          : freshness.code === 'stale_patch_range'
            ? 'patch_anchor_not_found'
            : 'stale_source_changed';
        if (staleCode === 'stale_source_changed' || staleCode === 'patch_anchor_not_found') {
          decorated.failure = buildPageFailure(staleCode, {
            file: operation?.path || '',
            operationType: operation?.type || 'edit',
            changedDocument: false,
            userMessage: staleCode === 'stale_source_changed'
              ? `${operation?.path || 'The target file'} changed while Codex was working, so Codex did not overwrite it.`
              : `${operation?.path || 'The target file'} no longer contains the text Codex expected to edit, so Codex did not overwrite it.`,
            technicalMessage: freshness.reason || '',
            evidence: {
              originalCode: freshness.code || '',
              baselineMatched: false,
              writeStarted: false
            }
          });
        }
        return decorated;
      }
      current = ready.text;
      freshness = ready.freshness;
    }

    let nextContent = null;
    let preparedPatches;
    if (freshness.alreadyPresent) {
      nextContent = current;
    } else if (hasPatches) {
      preparedPatches = freshness.preparedPatches || window.CodexOverleafStaleGuard?.prepareOperationPatches(operation, current, lookup,
        { retryReplay: Boolean(replay), confirmOnly: replay?.duplicate, noTraceUndo: options.noTraceUndo })
        || { ok: true, patches: operation.patches };
      const patched = !preparedPatches.ok ? preparedPatches : intended && current === base
        ? intended : applyTextPatches(current, preparedPatches.patches);
      if (!patched.ok) {
        const decorated = attachWritebackDebug(patched, 'apply_text_patches', operation, options.baseFileLookup, current, {
          initialActivePath: currentPath,
          editorReadyDebug: editorReady.debug || null
        });
        // §9.2: stale_patch (a patch `expected` slice did not match the
        // current document) is the canonical patch_anchor_not_found case.
        // invalid_patch (range out of bounds / overlapping) also belongs to
        // patch_anchor_not_found per §9.2: the anchor cannot be aligned to
        // current content.
        if (patched.code === 'stale_patch' || patched.code === 'invalid_patch') {
          decorated.failure = buildPageFailure('patch_anchor_not_found', {
            file: operation?.path || '',
            operationType: operation?.type || 'edit',
            changedDocument: false,
            userMessage: `Codex's edit anchors no longer match ${operation?.path || 'the current document'}, so Codex did not overwrite it.`,
            technicalMessage: patched.reason || '',
            evidence: {
              originalCode: patched.code || '',
              writeStarted: false
            }
          });
        }
        return decorated;
      }
      nextContent = patched.text;
      if (!options.noTraceUndo && nextContent === current && intended?.ok) freshness.alreadyPresent = true;
    } else if (typeof operation.replaceAll === 'string') {
      nextContent = operation.replaceAll;
    } else if (typeof operation.find === 'string' && typeof operation.replace === 'string') {
      if (!current.includes(operation.find)) {
        return {
          ok: false,
          reason: 'Find text was not present in the active editor'
        };
      }
      nextContent = current.split(operation.find).join(operation.replace);
    } else {
      return {
        ok: false,
        reason: 'Edit operation must provide patches, replaceAll, or find/replace fields'
      };
    }

    const observeTrackedChanges = !freshness.alreadyPresent && (trackReviewingChanges || forbidTrackedChanges);
    const operationPaths = collectOperationPaths([operation]);
    const captureBaseline = observeTrackedChanges && trackReviewingChanges ? prepareTrackedChangeCapture(operation.path) : null;
    const trackedBefore = observeTrackedChanges
      ? (captureBaseline?.refs || collectTrackedChangeRefsForPaths(operationPaths))
      : [];
    await awaitReview(options, () => settleDocumentProvenance(operation.path, options.provenanceReferences, identityContext, options.deadlineAt));
    if (options.noTraceUndo === true) {
      const blocked = typeof options.recheckWriteProject === 'function'
        ? await options.recheckWriteProject()
        : { ok: false, code: 'editor_project_id_unavailable',
          failure: buildPageFailure('editor_project_id_unavailable', { file: operation.path,
            operationType: 'undo', changedDocument: false,
            userMessage: 'The project identity guard is unavailable; the undo write was not applied.' }) };
      if (blocked) return blocked.skipped?.[0]?.result || blocked;
      if (!isEditingConfirmedForNoTraceUndo(getReviewingState({})))
        return buildNoTraceUndoBlockedResult([operation], { ok: false, code: 'editing_not_confirmed',
          reason: 'Overleaf left Editing mode before the undo write.' }).skipped[0].result;
    }

    const finalReviewBlock = options.reviewGuard?.();
    if (finalReviewBlock) return finalReviewBlock;
    if (Number.isFinite(options.deadlineAt) && now() >= options.deadlineAt)
      return { ok: false, code: 'writeback_deadline_exceeded', changedDocument: false };
    if (options.noTraceUndo !== true) {
      const dispatchBlock = options.recheckEditDispatch?.();
      if (dispatchBlock) return dispatchBlock;
      const reviewing = getReviewingState({});
      if (trackReviewingChanges && !isReviewingConfirmedForWrite(reviewing))
        return buildReviewingRequiredBlockedResult([operation], reviewing).skipped[0].result;
      if (!trackReviewingChanges && !isEditingConfirmedForNoTraceUndo(reviewing))
        return buildEditingRequiredBlockedResult([operation], reviewing).skipped[0].result;
    }
    // Read and dispatch synchronously against the same document. Navigation,
    // freshness polling and Undo mode/project checks can all have awaited.
    const observedText = readActiveEditorText();
    const provenance = documentProvenance(operation.path, observedText, options.provenanceReferences, identityContext);
    const dispatchText = provenance.capture?.text ?? observedText;
    if (!provenance.ok) return identityMismatch(provenance);
    if (editorReady.documentId && (provenance.identityState !== 'match'
      || provenance.capture?.documentIdentity.documentId !== editorReady.documentId)) {
      const lostBinding = provenance.identityState !== 'match';
      return identityMismatch({ ok: false, code: 'document_identity_mismatch', identityState: lostBinding ? 'unavailable' : 'mismatch',
        reason: lostBinding ? provenance.reason || 'identity_unavailable' : 'target_changed' });
    }
    if (getActiveFilePath() !== operation.path || dispatchText !== current) {
      if (replay) return retrySourceChanged(operation.path);
      const reason = 'The editor changed before the edit could be applied; the document was not overwritten.';
      return { ok: false, code: 'stale_source_changed', reason,
        failure: buildPageFailure('stale_source_changed', { file: operation.path,
          operationType: options.noTraceUndo ? 'undo' : 'edit', changedDocument: false, userMessage: reason }) };
    }
    if (freshness.alreadyPresent) {
      if (!hasMountedEditorRead(provenance.capture, dispatchText)) {
        return identityMismatch({ ok: false, code: 'document_identity_mismatch', identityState: 'unavailable',
          reason: provenance.reason || 'unread_document' });
      }
      if (replay) replay.confirmed = true;
      const sourceContent = intended.text;
      window.CodexOverleafStaleGuard.updateExpectedFileContent(options.baseFileLookup, operation.path, sourceContent);
      return { ok: true, verified: true, verifiedContent: current, changedDocument: false,
        ...(sourceContent !== current ? { sourceContent } : {}),
        alreadyPresent: true, idempotent: true, trackedChanges: [] };
    }
    const result = hasPatches
      ? replaceActiveEditorPatches(preparedPatches.patches, nextContent, { expectedCapture: provenance.capture })
      : replaceActiveEditorText(nextContent, { expectedCapture: provenance.capture });
    if (!result.ok) {
      // The editor adapter refuses before dispatch when the capture went stale.
      return result.code === 'document_identity_mismatch' && !result.failure
        ? identityMismatch({ ...result, identityState: 'unavailable', reason: 'capture_changed' }) : result;
    }

    const verifyWaitMs = Math.min(deps.writeVerifyWaitMs ?? 2500, Number.isFinite(options.deadlineAt)
      ? Math.max(0, options.deadlineAt - now()) : Infinity);
    const verified = await verifyActiveEditorText(nextContent, operation.path, verifyWaitMs, current,
      { ...identityContext, requireIdentity: provenance.identityState === 'match', references: options.provenanceReferences });
    if (!verified.ok) {
      const decorated = attachWritebackDebug(verified, 'write_verification', operation, options.baseFileLookup, readActiveEditorText(), {
        initialActivePath: currentPath,
        editorReadyDebug: editorReady.debug || null
      });
      const evidence = { originalCode: verified.code || '', writeMethod: result.method || '', writeStarted: true,
        ...verified.evidence };
      if (verified.evidence?.observedIsBefore && verified.evidence.activeMatchesTarget) {
        // Readback still shows the pre-image, but a late commit is possible.
        // Retry must check the original post-image before dispatching again.
        decorated.failure = buildPageFailure('write_operation_failed', {
          file: operation?.path || '', operationType: operation?.type || 'edit', changedDocument: false,
          userMessage: `Overleaf still showed the original text of ${operation?.path || 'the target file'} when Codex checked the edit.`,
          technicalMessage: verified.reason || '', evidence
        });
        return decorated;
      }
      // §9.3 write_observed_mismatch: the write call landed but the readback
      // does not match. changedDocument:true — the editor state moved, just
      // not as Codex expected.
      decorated.failure = buildPageFailure('write_observed_mismatch', {
        file: operation?.path || '',
        operationType: operation?.type || 'edit',
        changedDocument: true,
        userMessage: `${operation?.path || 'The target file'} did not read back the content Codex wrote; the document state may differ from what was approved.`,
        technicalMessage: verified.reason || '',
        evidence
      });
      return decorated;
    }
    const sourceContent = intended?.ok ? intended.text : preparedPatches?.sourceContent ?? nextContent;
    const verifiedResult = {
      ...result,
      verified: true,
      verifiedContent: nextContent,
      ...(sourceContent !== nextContent ? { sourceContent } : {}),
      ...(preparedPatches ? { appliedPatches: preparedPatches.patches } : {})
    };
    const trackedChanges = [];
    let trackedChangeCapture = null;
    if (observeTrackedChanges) {
      // Overleaf renders review markers asynchronously after the editor text
      // has already changed. A single 120 ms snapshot intermittently missed
      // those markers, leaving a Reviewing write with Undo but no Accept.
      // Publish the verified edit before waiting for attribution. Accept
      // replay retains its independent no-new-changes safety window.
      const trackedDiff = trackReviewingChanges
        ? await captureTrackedWrite({ trackedBefore, captureBaseline, operation: { ...operation, patches: preparedPatches?.patches }, beforeContent: current,
          postContent: nextContent, runProjectId: options.runProjectId, waitMs: deps.trackCaptureWaitMs ?? 35000,
          deadlineAt: options.captureDeadlineAt,
          onPending: capture => options.onVerified?.(operation, { ...verifiedResult,
            provisional: true, trackedChangeCapture: capture, trackedChanges: [] }) })
        : await waitForTrackedChangeDiff(trackedBefore, operationPaths, {
          waitMs: 3600, intervalMs: 180, stopOnFirst: true
        });
      trackedChangeCapture = trackedDiff.capture || null;
      trackedChanges.push(...trackedDiff.trackedChanges);
      if (forbidTrackedChanges && trackedChanges.length > 0) {
        return {
          ok: false,
          code: 'accept_replay_created_tracked_changes',
          reason: 'Accept All replay wrote the expected text, but Overleaf created fresh tracked changes during the replay. Codex tried to roll back this replay and left the run pending instead of marking it accepted.',
          // §9.4 tracked_changes_remain: warning severity, needs_review terminal
          // state. The replay wrote (changedDocument:true), but Overleaf left
          // tracked-change nodes behind, so Accept cannot be proven clean.
          failure: buildPageFailure('tracked_changes_remain', {
            file: operation?.path || '',
            operationType: operation?.type || 'edit',
            changedDocument: true,
            terminalState: 'needs_review',
            userMessage: `${operation?.path || 'The target file'} still has tracked changes after the Accept All replay, so the run could not be marked accepted.`,
            evidence: {
              originalCode: 'accept_replay_created_tracked_changes',
              trackedChangeCount: trackedChanges.length,
              writeStarted: true
            }
          }),
          verified: true,
          verifiedContent: nextContent,
          ...(preparedPatches ? { appliedPatches: preparedPatches.patches } : {}),
          trackedChanges: mergeTrackedChangeRefs(trackedChanges)
        };
      }
    }
    if (replay) replay.confirmed = true;
    window.CodexOverleafStaleGuard?.updateExpectedFileContent(
      options.baseFileLookup,
      operation.path,
      sourceContent
    );
    return {
      ...verifiedResult,
      trackedChangeCapture,
      trackedChanges: mergeTrackedChangeRefs(trackedChanges)
    };
  }

  async function verifyActiveEditorText(expected, filePath, waitMs = 1000, before, identityContext = documentIdentityContext(filePath)) {
    const deadline = Date.now() + waitMs;
    const fallbackAt = Math.min(deadline, Date.now() + TreeOperations.ACTIVE_EDITOR_STABILITY_MS);
    let actual, provenance, identityConfirmed = false;
    while (true) {
      actual = readActiveEditorText();
      provenance = documentProvenance(filePath, actual, identityContext.references, identityContext);
      actual = provenance.capture?.text ?? actual;
      identityConfirmed = provenance.ok && getActiveFilePath() === filePath
        && (provenance.identityState === 'match' || (!identityContext.requireIdentity && Date.now() >= fallbackAt));
      if (identityConfirmed && actual === expected) return { ok: true };
      if (Date.now() >= deadline) break;
      await delay(Math.min(50, deadline - Date.now()));
    }
    return {
      ok: false,
      code: 'write_verification_failed',
      reason: `${filePath || '当前文件'} 写入后读回内容和 Codex 预期不一致，已停止把这次操作标记为成功。请刷新 Overleaf 后重试。`,
      expectedLength: String(expected || '').length,
      actualLength: String(actual || '').length,
      evidence: { ...describeReadbackMismatch(expected, actual, before, filePath),
        activeMatchesTarget: identityConfirmed, identityState: provenance.identityState }
    };
  }

  // Content-free mismatch evidence: offsets, lengths and short hashes only.
  function describeReadbackMismatch(expected, actual, before, filePath) {
    const left = String(expected ?? ''), right = String(actual ?? '');
    let firstDiff = 0;
    while (firstDiff < left.length && left[firstDiff] === right[firstDiff]) firstDiff += 1;
    let tail = 0;
    while (tail < left.length - firstDiff && tail < right.length - firstDiff
      && left[left.length - 1 - tail] === right[right.length - 1 - tail]) tail += 1;
    const activePath = getActiveFilePath() || '';
    return { expectedLength: left.length, actualLength: right.length, firstDiffOffset: firstDiff,
      expectedDiffLength: left.length - firstDiff - tail, actualDiffLength: right.length - firstDiff - tail,
      expectedHash: shortHash(left), actualHash: shortHash(right),
      beforeHash: typeof before === 'string' ? shortHash(before) : '',
      observedIsBefore: typeof before === 'string' && right === before,
      activePath, activeMatchesTarget: !filePath || activePath === filePath };
  }

  function shortHash(value) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  }

  function editorDocumentChanged(previous) {
    if (previous.type !== 'codemirror-view') return activeEditorIdentityChanged(previous);
    const current = getActiveEditorIdentity();
    return current?.type === 'codemirror-view' && previous.doc && current.doc && previous.doc !== current.doc;
  }

  async function ensureEditorReadyForOperation(operation, initialActivePath, identityContext,
    { baseFileLookup, provenanceReferences, deadlineAt = Infinity, navigation }) {
    if (!operation?.path) {
      return {
        ok: true,
        text: readActiveEditorText()
      };
    }
    const filePath = normalizeSafeProjectPath(operation.path);
    if (!filePath) {
      return invalidProjectPathResult('operation path');
    }

    const { reopening } = navigation;
    const startedAt = now();
    const navigationDeadline = reopening ? Math.min(deadlineAt, now() + REOPEN_ALLOWANCE_MS + EDITOR_READY_MS) : deadlineAt;
    if (reopening) {
      const { targetDocumentId } = documentIdentityContext(filePath, identityContext.projectId);
      if (targetDocumentId && identityContext.targetDocumentId && targetDocumentId !== identityContext.targetDocumentId)
        return documentMismatchResult(filePath, { ok: false, code: 'document_identity_mismatch', identityState: 'mismatch',
          reason: 'target_changed' }, { elapsedMs: now() - startedAt, reopening, firstReason: navigation.firstIdentityReason });
      identityContext.targetDocumentId ||= targetDocumentId;
    }
    const currentText = readActiveEditorText();
    const previousEditorIdentity = reopening ? null : getActiveEditorIdentity();
    const previousSignature = contentSignature(currentText);
    const initialProvenance = documentProvenance(filePath, currentText, provenanceReferences, identityContext);

    const opened = await openFileByPath(filePath, { force: initialActivePath === filePath,
      deadlineAt: navigationDeadline, expandAncestors: !reopening });
    if (!opened.ok) {
      // A collapsed folder can make a real nested file temporarily invisible
      // to projectPathExists(). openFileByPath() owns the side-effecting
      // expand-and-open attempt, so only classify the path as missing after
      // that attempt has failed and the path still cannot be observed.
      const pathMissing = operation?.type === 'edit'
        && hasProjectPathExistsHook()
        && !projectPathExists(filePath);
      const resultCode = pathMissing ? 'path_not_found' : 'file_open_failed';
      const failureCode = pathMissing ? 'target_file_not_found' : 'target_file_open_failed';
      const reasonText = pathMissing
        ? `Cannot edit ${filePath}; the path was not found after Overleaf tried to open it.`
        : `Cannot edit ${filePath}; active file is ${initialActivePath || 'unknown'}; ${opened.reason}`;
      return {
        ok: false,
        code: resultCode,
        debug: buildWritebackDebug(pathMissing ? 'open_file_path_not_found' : 'open_file_failed', operation, baseFileLookup, currentText, {
          initialActivePath,
          opened
        }),
        reason: reasonText,
        failure: buildPageFailure(failureCode, {
          file: filePath,
          activeFile: initialActivePath || '',
          operationType: operation?.type || 'edit',
          changedDocument: false,
          userMessage: pathMissing
            ? `Codex could not find ${filePath} in this Overleaf project.`
            : `Codex could not open ${filePath} in Overleaf.`,
          technicalMessage: opened.reason || '',
          evidence: {
            originalCode: resultCode,
            initialActivePath: initialActivePath || '',
            openMethod: opened.method || '',
            openAttempted: true,
            writeStarted: false
          }
        })
      };
    }

    // A reopen gives a slow switch the rest of its navigation window.
    return waitForEditorContentForPath(filePath, previousEditorIdentity, baseFileLookup,
      reopening ? REOPEN_ALLOWANCE_MS + EDITOR_READY_MS : EDITOR_READY_MS, {
      identityContext,
      deadlineAt: navigationDeadline,
      initialActivePath,
      initialProvenance,
      reopening,
      navigation,
      attemptStartedAt: startedAt,
      provenanceReferences,
      previousSignature,
      forceSettledOpen: true,
      openedMethod: opened.method || ''
    });
  }

  function fallbackSwitchConfirmed(filePath, text, previousEditorIdentity, options) {
    return (previousEditorIdentity && (editorDocumentChanged(previousEditorIdentity)
      || (options.initialActivePath === filePath && options.initialProvenance?.ok === true)))
      || !options.previousSignature || contentSignature(text) !== options.previousSignature;
  }

  async function waitForEditorContentForPath(filePath, previousEditorIdentity, baseFileLookup, timeoutMs, options = {}) {
    const startedAt = now();
    const deadline = Math.min(options.deadlineAt ?? Infinity, startedAt + timeoutMs);
    const identityDeadline = Math.min(deadline, startedAt + Math.min(1500, writebackOpenSettleMs || TreeOperations.ACTIVE_EDITOR_STABILITY_MS));
    const minSettleMs = options.forceSettledOpen ? writebackOpenSettleMs : 0;
    let lastText, lastActivePath, mismatch, sampledAt;
    do {
      sampledAt = now();
      lastActivePath = getActiveFilePath();
      lastText = readActiveEditorText();
      const activeFileMatches = lastActivePath === filePath;
      const finalSample = sampledAt >= deadline;
      const settledLongEnough = sampledAt - startedAt >= minSettleMs;
      const provenance = documentProvenance(filePath, lastText, options.provenanceReferences, options.identityContext);
      lastText = provenance.capture?.text ?? lastText;
      if (!provenance.ok && options.navigation) options.navigation.firstIdentityReason ||= provenance.reason || 'unknown';
      if (!provenance.ok || !finalSample) mismatch = provenance.ok ? null : provenance;
      // Confirm navigation independently of source freshness. A stale target
      // can be correctly open; identical baseline bytes alone cannot prove a
      // switch.
      const switchConfirmed = provenance.identityState === 'match'
        || (!options.reopening && !finalSample && sampledAt >= identityDeadline
          && fallbackSwitchConfirmed(filePath, lastText, previousEditorIdentity, options));
      if (activeFileMatches && switchConfirmed && settledLongEnough && provenance.ok) {
        return {
          ok: true,
          text: lastText,
          capture: provenance.capture,
          documentId: provenance.capture?.documentIdentity.documentId
        };
      }
      const remaining = deadline - now();
      if (remaining > 0) await delay(Math.min(100, remaining));
    } while (sampledAt < deadline);
    if (mismatch) return documentMismatchResult(filePath, mismatch, { elapsedMs: now() - (options.attemptStartedAt ?? startedAt),
      reopening: options.reopening, firstReason: options.navigation?.firstIdentityReason });
    // §9.1: if the active file ended up on a different document, this is
    // target_file_not_active; if the file did become active but the editor
    // document never settled, this is target_editor_not_ready.
    const activeMismatched = Boolean(lastActivePath) && lastActivePath !== filePath;
    const canonicalCode = activeMismatched ? 'target_file_not_active' : 'target_editor_not_ready';
    return {
      ok: false,
      code: 'editor_document_not_switched',
      reason: `Cannot edit ${filePath}; Overleaf selected ${lastActivePath || 'unknown file'} but the editor document did not load the target file. Codex did not write to avoid editing the wrong file.`,
      lastActivePath,
      lastLength: String(lastText || '').length,
      debug: buildWritebackDebug('editor_document_not_switched', { type: 'edit', path: filePath }, baseFileLookup, lastText, {
        initialActivePath: options.initialActivePath || '',
        lastActivePath,
        previous: options.previousSignature || '',
        currentSignature: contentSignature(lastText),
        openedMethod: options.openedMethod || '',
        elapsedMs: now() - startedAt
      }),
      failure: buildPageFailure(canonicalCode, {
        file: filePath,
        activeFile: lastActivePath || '',
        operationType: 'edit',
        changedDocument: false,
        userMessage: activeMismatched
          ? `Codex tried to write ${filePath}, but ${lastActivePath || 'a different file'} was active at write time.`
          : `${filePath} became active in Overleaf, but the editor was not ready before timeout.`,
        evidence: {
          initialActivePath: options.initialActivePath || '',
          lastActivePath: lastActivePath || '',
          openedMethod: options.openedMethod || '',
          elapsedMs: now() - startedAt,
          writeStarted: false
        }
      })
    };
  }

  async function waitForEditorDocumentForPath(filePath, previousEditorIdentity, timeoutMs, options = {}) {
    const deadline = Date.now() + timeoutMs;
    const startedAt = Date.now();
    const minSettleMs = options.forceSettledOpen ? writebackOpenSettleMs : 0;
    let lastText = readActiveEditorText();
    let lastActivePath = getActiveFilePath();
    const identityContext = options.identityContext || documentIdentityContext(filePath);
    let mismatch = null, firstReason;
    while (Date.now() < deadline) {
      lastActivePath = getActiveFilePath();
      lastText = readActiveEditorText();
      const provenance = documentProvenance(filePath, lastText, options.references, identityContext);
      lastText = provenance.capture?.text ?? lastText;
      mismatch = provenance.ok ? null : provenance;
      if (mismatch) firstReason ||= mismatch.reason || 'unknown';
      const activeFileMatches = lastActivePath === filePath;
      const identityChanged = Boolean(previousEditorIdentity) && activeEditorIdentityChanged(previousEditorIdentity);
      const settledLongEnough = Date.now() - startedAt >= minSettleMs;
      const sameFileReopenSettled = options.initialActivePath === filePath && settledLongEnough;
      if (activeFileMatches && settledLongEnough && provenance.ok
        && (provenance.identityState === 'match' || Date.now() - startedAt >= TreeOperations.ACTIVE_EDITOR_STABILITY_MS)
        && (provenance.identityState === 'match' || identityChanged || sameFileReopenSettled)) {
        return {
          ok: true,
          text: lastText,
          capture: provenance.capture
        };
      }
      await delay(Math.max(0, Math.min(100, deadline - Date.now())));
    }
    if (mismatch) return documentMismatchResult(filePath, mismatch, { elapsedMs: Date.now() - startedAt, firstReason });
    return {
      ok: false,
      code: 'editor_document_not_switched',
      reason: `Cannot verify ${filePath}; Overleaf selected ${lastActivePath || 'unknown file'} but the editor document did not confirm the target file.`,
      lastActivePath,
      lastLength: String(lastText || '').length
    };
  }

  function normalizeEditorTextForComparison(value) {
    const normalized = String(value ?? '').replace(/\r\n/g, '\n');
    return normalized.trim().length === 0 ? '' : normalized;
  }

  async function waitForFreshEditorTextForOperation(operation, checkFreshness, waitMs = 1500, identityContext, references) {
    const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
    while (Date.now() < deadline) {
      if (operation?.path && getActiveFilePath() !== operation.path) {
        await delay(60);
        continue;
      }
      const observed = readActiveEditorText();
      const provenance = documentProvenance(operation.path, observed, references, identityContext);
      const text = provenance.capture?.text ?? observed;
      const freshness = checkFreshness(text, provenance.capture);
      if (freshness.ok && provenance.ok) {
        return {
          ok: true,
          text,
          freshness
        };
      }
      await delay(60);
    }
    return {
      ok: false
    };
  }

  function applyTextPatches(text, patches) {
    const normalized = normalizeTextPatches(patches, text.length);
    if (!normalized.ok) {
      return normalized;
    }

    let next = text;
    for (const patch of normalized.patches.slice().sort((left, right) => right.from - left.from)) {
      if (next.slice(patch.from, patch.to) !== patch.expected) {
        return {
          ok: false,
          code: 'stale_patch',
          reason: '这处内容已经和 Codex 读取时不同，所以没有写入。请重新运行，让 Codex 先读取你的最新 Overleaf 内容。'
        };
      }
      next = next.slice(0, patch.from) + patch.insert + next.slice(patch.to);
    }
    return {
      ok: true,
      text: next,
      patches: normalized.patches
    };
  }

  async function applyBinaryAssetOperation(operation, options = {}) {
    const freshness = await checkBinaryAssetFreshness(operation, options);
    if (!freshness.ok) {
      return freshness;
    }

    const bytes = decodeBase64Bytes(operation.contentBase64);
    if (!bytes.ok) {
      return bytes;
    }

    const manager = findFileTreeManager();
    const file = createAssetFile(operation.path, bytes.bytes);
    const methodNames = ['uploadFile', 'uploadAsset', 'createBinaryFile', 'createFile', 'addFile'];
    for (const methodName of methodNames) {
      const method = manager?.[methodName];
      if (typeof method !== 'function') {
        continue;
      }
      try {
        if (operation.type === 'overwrite-binary' && projectPathExists(operation.path)) {
          await method.call(manager, operation.path, file, { overwrite: true });
        } else {
          await method.call(manager, operation.path, file);
        }
        await delay(120);
        if (!projectPathExists(operation.path)) {
          return {
            ok: false,
            code: 'binary_asset_verification_failed',
            reason: `${operation.path} did not appear in the Overleaf file tree after binary asset upload.`
          };
        }
        return {
          ok: true,
          method: `fileTreeManager.${methodName}`,
          verified: true,
          binaryAsset: true
        };
      } catch (_error) {
        // Try the next known Overleaf file upload method.
      }
    }

    return {
      ok: false,
      code: 'binary_asset_write_unsupported',
      reason: 'No supported Overleaf binary asset upload method was detected. The asset was not written.'
    };
  }

  async function checkBinaryAssetFreshness(operation, options = {}) {
    const baseFileLookup = options.baseFileLookup;
    const baseBinaryFileLookup = options.baseBinaryFileLookup;
    if (!operation?.path) {
      return {
        ok: false,
        code: 'missing_operation_path',
        reason: 'Cannot safely write a binary asset without a target path.'
      };
    }
    if (operation.type === 'binary-create' && projectPathExists(operation.path)) {
      return {
        ok: false,
        code: 'path_created_since_snapshot',
        reason: `${operation.path} already exists in Overleaf. Codex did not overwrite it as a new asset.`
      };
    }
    if (operation.type === 'overwrite-binary' && baseFileLookup && !baseFileLookup.has(operation.path)) {
      return {
        ok: false,
        code: 'missing_base_file',
        reason: `${operation.path} was not present in the run baseline. Codex did not overwrite it.`
      };
    }
    if (operation.type === 'overwrite-binary' && !projectPathExists(operation.path)) {
      return {
        ok: false,
        code: 'missing_current_binary_asset',
        reason: `${operation.path} no longer exists in Overleaf. Codex did not overwrite it.`
      };
    }
    if (operation.type === 'overwrite-binary') {
      const baseBinaryFile = baseBinaryFileLookup?.get(operation.path);
      if (!baseBinaryFile) {
        return {
          ok: false,
          code: 'missing_binary_base_content',
          reason: `${operation.path} did not have binary baseline content. Codex did not overwrite it.`
        };
      }
      const currentBinaryFile = await getCurrentBinaryAssetFile(operation.path);
      if (!currentBinaryFile.ok) {
        return currentBinaryFile;
      }
      if (!binaryAssetMatchesBaseline(baseBinaryFile, currentBinaryFile.file)) {
        return {
          ok: false,
          code: 'stale_binary_asset',
          reason: `${operation.path} changed in Overleaf after the baseline. Codex did not overwrite it.`
        };
      }
    }
    return { ok: true };
  }

  function buildBaseBinaryFileLookup(files) {
    if (!Array.isArray(files) || !files.length) {
      return null;
    }
    const lookup = new Map();
    for (const file of files) {
      if (!file?.path || typeof file.contentBase64 !== 'string') {
        continue;
      }
      const filePath = normalizeSafeProjectPath(file.path);
      if (!filePath) {
        continue;
      }
      lookup.set(filePath, {
        contentBase64: normalizeBase64(file.contentBase64),
        size: Number.isFinite(Number(file.size)) ? Number(file.size) : null
      });
    }
    return lookup.size ? lookup : null;
  }

  async function getCurrentBinaryAssetFile(filePath) {
    try {
      const project = await projectSnapshotBridge.getProjectSnapshot({
        zipOnly: true,
        includeBinaryFiles: true,
        force: true,
        maxAgeMs: 0
      });
      const normalizedPath = normalizeSafeProjectPath(filePath);
      const file = (project?.files || []).find(item =>
        normalizeSafeProjectPath(item?.path) === normalizedPath
      );
      if (!file || typeof file.contentBase64 !== 'string') {
        return {
          ok: false,
          code: 'current_binary_asset_unavailable',
          reason: `${filePath} could not be verified from a fresh Overleaf ZIP snapshot. Codex did not overwrite it.`
        };
      }
      return { ok: true, file };
    } catch (error) {
      return {
        ok: false,
        code: 'current_binary_asset_unavailable',
        reason: `${filePath} could not be verified before overwrite: ${error.message}`
      };
    }
  }

  function binaryAssetMatchesBaseline(baseFile, currentFile) {
    if (!baseFile || !currentFile) {
      return false;
    }
    const baseContent = normalizeBase64(baseFile.contentBase64);
    const currentContent = normalizeBase64(currentFile.contentBase64);
    if (!baseContent || baseContent !== currentContent) {
      return false;
    }
    const currentSize = Number.isFinite(Number(currentFile.size)) ? Number(currentFile.size) : null;
    return baseFile.size == null || currentSize == null || baseFile.size === currentSize;
  }

  const normalizeBase64 = value => String(value || '').replace(/\s+/g, '');

  function decodeBase64Bytes(contentBase64) {
    try {
      const binary = window.atob(String(contentBase64 || ''));
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      return { ok: true, bytes };
    } catch (_error) {
      return {
        ok: false,
        code: 'invalid_binary_asset_content',
        reason: 'Binary asset content was not valid base64.'
      };
    }
  }

  function createAssetFile(filePath, bytes) {
    const name = String(filePath || '').split('/').filter(Boolean).pop() || 'asset';
    const type = inferAssetMimeType(filePath);
    if (typeof File === 'function') {
      return new File([bytes], name, { type });
    }
    return new Blob([bytes], { type });
  }

  function inferAssetMimeType(filePath) {
    const normalized = String(filePath || '').toLowerCase();
    if (normalized.endsWith('.pdf')) {
      return 'application/pdf';
    }
    if (normalized.endsWith('.png')) {
      return 'image/png';
    }
    if (normalized.endsWith('.jpg') || normalized.endsWith('.jpeg')) {
      return 'image/jpeg';
    }
    if (normalized.endsWith('.svg')) {
      return 'image/svg+xml';
    }
    return 'application/octet-stream';
  }

  async function applyFileTreeOperation(operation, options = {}) {
    if (operation.type === 'delete' && operation.undoCreatedFile) {
      return applyCreatedFileUndo(operation, options);
    }
    const initialProjectId = treeOperations.getProjectId?.();
    const initialCancellationSequence = readWriteCancellationSequence();
    if (operation.type === 'move' && operation.moveProof) {
      if (options.noTraceUndo !== true) return { ok: false, code: 'file_tree_controls_unavailable', changedDocument: false,
        reason: 'Native file moves are available only to undo a previously recorded move.' };
      if (typeof deps.moveFile !== 'function') return { ok: false, code: 'file_move_unavailable', changedDocument: false,
        reason: 'Verified native file moves are unavailable. Reload the extension and Overleaf.' };
      const result = await deps.moveFile(operation, { noTraceUndo: true, runProjectId: options.runProjectId, deadlineAt: options.deadlineAt,
        isCurrent: () => treeOperations.getProjectId?.() === initialProjectId
          && readWriteCancellationSequence() === initialCancellationSequence && !options.reviewGuard?.() });
      if (result.ok) recordFileTreeOperationSuccess(operation, options.baseFileLookup);
      return result;
    }
    if (operation.type === 'create' && options.createBatch && typeof deps.createTextFile === 'function') {
      if (options.baseFileLookup?.has(operation.path) && options.retryCreates !== true) {
        return checkFileTreeOperationFreshness(operation, options.baseFileLookup);
      }
      return deps.createTextFile(operation, { batch: options.createBatch,
        allowExistingMatches: options.retryCreates === true,
        isCurrent: () => treeOperations.getProjectId?.() === initialProjectId
          && readWriteCancellationSequence() === initialCancellationSequence && !options.reviewGuard?.() });
    }
    const freshness = await checkFileTreeOperationFreshness(operation, options.baseFileLookup);
    if (!freshness.ok) {
      return freshness;
    }

    const ownerBlocked = options.reviewGuard?.(); if (ownerBlocked) return ownerBlocked;
    const manager = findFileTreeManager();
    const methodNames = fileTreeMethodNames(operation.type);

    for (const methodName of methodNames) {
      const method = manager?.[methodName];
      if (typeof method !== 'function') {
        continue;
      }

      let mutationAttempted = false;
      try {
        mutationAttempted = true;
        if (operation.type === 'create') {
          await method.call(manager, operation.path, operation.content || '');
        } else if (operation.type === 'rename' || operation.type === 'move') {
          await method.call(manager, operation.path, operation.to);
        } else if (operation.type === 'delete') {
          await method.call(manager, operation.path);
        }
        const verified = await verifyFileTreeOperation(operation);
        if (!verified.ok) {
          return verified;
        }
        recordFileTreeOperationSuccess(operation, options.baseFileLookup);
        return {
          ok: true,
          method: `fileTreeManager.${methodName}`,
          verified: true
        };
      } catch (error) {
        if (mutationAttempted) {
          return {
            ok: false,
            code: 'file_tree_operation_unverified',
            reason: `Overleaf file-tree method ${methodName} did not complete cleanly after it was invoked. Codex stopped instead of trying another method that could stack a second partial change.`,
            method: `fileTreeManager.${methodName}`,
            error: error?.message || String(error || '')
          };
        }
        // Try the next known method name.
      }
    }

    const nativeOperation = { create: deps.createTextFile, delete: deps.deleteTextFile }[operation.type];
    if (typeof nativeOperation === 'function' && (operation.type === 'delete' || typeof operation.content === 'string')) {
      const isCurrent = () => Boolean(initialProjectId) && treeOperations.getProjectId?.() === initialProjectId
        && readWriteCancellationSequence() === initialCancellationSequence && !options.reviewGuard?.();
      const created = await nativeOperation(operation, { isCurrent, expectedContent: options.baseFileLookup?.get(operation.path) });
      if (!created.ok) return created;
      if (!isCurrent() || created.verified !== true || created.verification !== 'overleaf-zip') {
        return { ...fileTreeVerificationFailed(operation, 'Server receipt is missing or stale.'), changedDocument: true };
      }
      recordFileTreeOperationSuccess(operation, options.baseFileLookup);
      return { ...created, ok: true, method: created.method, verified: true };
    }
    return {
      ok: false,
      code: 'file_tree_controls_unavailable',
      reason: 'No supported Overleaf file-tree method was detected'
    };
  }

  async function applyCreatedFileUndo(operation, options = {}) {
    const projectId = treeOperations.getProjectId?.();
    const cancellation = readWriteCancellationSequence();
    const proof = operation.undoCreatedFile;
    const expected = options.baseFileLookup?.get(operation.path);
    const text = proof?.v === 1 && proof.kind === 'text' && typeof expected === 'string';
    const binary = proof?.v === 1 && proof.kind === 'binary' && /^[a-f0-9]{64}$/i.test(proof.sha256 || '');
    const identityContext = documentIdentityContext(operation.path, projectId);
    const isCurrent = () => Boolean(projectId) && projectId === options.runProjectId
      && treeOperations.getProjectId?.() === projectId && readWriteCancellationSequence() === cancellation && !options.reviewGuard?.();
    if (!isCurrent() || (!text && !binary) || typeof deps.deleteTextFile !== 'function') {
      return { ok: false, code: 'undo_operation_failed', changedDocument: false,
        reason: 'Verified created-file deletion is unavailable for this run.' };
    }
    if (text && projectPathExists(operation.path)) {
      const current = await readCurrentTextFileForFreshness(operation.path, options.baseFileLookup);
      if (!current.ok || current.text !== expected || !isCurrent()) {
        return { ok: false, code: 'undo_operation_failed', changedDocument: false,
          reason: 'The created file changed after this run and was left untouched.' };
      }
    }
    const result = await deps.deleteTextFile(operation, {
      isCurrent, undoCreatedFile: true, deadlineAt: options.deadlineAt,
      expectedContent: text ? expected : undefined,
      prepareTextPreimage: text ? () => readCurrentTextFileForFreshness(operation.path, options.baseFileLookup) : undefined,
      expectedSha256: binary ? proof.sha256.toLowerCase() : undefined,
      canDelete: () => isCurrent() && (binary || (treeOperations.getActiveFilePath?.() === operation.path
        && documentProvenance(operation.path, readActiveEditorText(), options.baseFileLookup, identityContext).ok
        && readActiveEditorText() === expected))
    });
    if (!result.ok) return result;
    if (!isCurrent() || result.verified !== true || result.verification !== 'overleaf-zip') {
      return { ok: false, code: 'undo_operation_failed', changedDocument: result.changedDocument !== false,
        reason: 'The created file has no current server deletion receipt.' };
    }
    recordFileTreeOperationSuccess(operation, options.baseFileLookup);
    return result;
  }

  async function verifyFileTreeOperation(operation) {
    await delay(120);
    const sourcePath = operation.path;
    const targetPath = operation.to;

    if (operation.type === 'create') {
      if (!projectPathExists(sourcePath)) {
        return fileTreeVerificationFailed(operation, `${sourcePath} 没有出现在 Overleaf 文件树中。`);
      }
      if (typeof operation.content === 'string' && window.CodexOverleafProjectFiles.isTextProjectPath(sourcePath)) {
        const opened = await openFileByPath(sourcePath);
        if (!opened.ok) {
          return fileTreeVerificationFailed(operation, `${sourcePath} 创建后无法打开验证内容。`);
        }
        const verified = await verifyActiveEditorText(operation.content, sourcePath, 600);
        if (!verified.ok) {
          return fileTreeVerificationFailed(operation, `${sourcePath} 创建后内容没有和 Codex 预期一致。`);
        }
      }
      return { ok: true };
    }

    if (operation.type === 'delete') {
      return projectPathExists(sourcePath)
        ? fileTreeVerificationFailed(operation, `${sourcePath} 仍然存在。`)
        : { ok: true };
    }

    if (operation.type === 'rename' || operation.type === 'move') {
      if (!targetPath || !projectPathExists(targetPath)) {
        return fileTreeVerificationFailed(operation, `${targetPath || '目标路径'} 没有出现在 Overleaf 文件树中。`);
      }
      if (projectPathExists(sourcePath)) {
        return fileTreeVerificationFailed(operation, `${sourcePath} 仍然存在。`);
      }
      return { ok: true };
    }

    return { ok: true };
  }

  function fileTreeVerificationFailed(operation, reason) {
    return {
      ok: false,
      code: 'file_tree_verification_failed',
      reason: `Overleaf 文件树操作没有被确认：${reason} Codex 已停止把这次操作标记为成功。`,
      operationType: operation?.type || '',
      path: operation?.path || '',
      to: operation?.to || ''
    };
  }

  async function checkFileTreeOperationFreshness(operation, baseFileLookup) {
    if (!baseFileLookup) {
      return { ok: true };
    }

    if (!operation.path) {
      return {
        ok: false,
        code: 'missing_operation_path',
        reason: `Cannot safely ${operation.type || 'modify'} a file without a target path.`
      };
    }

    if (operation.type === 'create') {
      if (baseFileLookup.has(operation.path)) {
        return {
          ok: false,
          code: 'path_exists_in_snapshot',
          reason: `${operation.path} 在任务开始前已经存在。Codex 没有覆盖它；请改用修改文件或换一个文件名。`
        };
      }
      if (projectPathExists(operation.path)) {
        return {
          ok: false,
          code: 'path_created_since_snapshot',
          reason: `${operation.path} 在任务执行期间被你或协作者新建了，Codex 没有覆盖它。请查看差异后重试。`
        };
      }
      return { ok: true };
    }

    if (!baseFileLookup.has(operation.path)) {
      return {
        ok: false,
        code: 'missing_base_file',
        reason: `${operation.path} 在任务开始时没有被 Codex 读到。Codex 没有覆盖它；请刷新项目内容后重试。`
      };
    }

    const current = await readCurrentTextFileForFreshness(operation.path, baseFileLookup);
    if (!current.ok) {
      return current;
    }

    const freshness = window.CodexOverleafStaleGuard?.checkOperationFreshness(
      { type: 'edit', path: operation.path },
      current.text,
      baseFileLookup
    ) || { ok: true };
    if (!freshness.ok) {
      return freshness;
    }

    if ((operation.type === 'rename' || operation.type === 'move') && operation.to) {
      if (baseFileLookup.has(operation.to) || projectPathExists(operation.to)) {
        return {
          ok: false,
          code: 'destination_exists',
          reason: `Cannot safely ${operation.type} ${operation.path} to ${operation.to} because the destination already exists.`
        };
      }
    }

    return { ok: true };
  }

  async function readCurrentTextFileForFreshness(filePath, references) {
    const normalizedPath = normalizeSafeProjectPath(filePath);
    if (!normalizedPath) {
      return invalidProjectPathResult('freshness path');
    }
    const currentPath = getActiveFilePath();
    const previousEditorIdentity = getActiveEditorIdentity();
    const identityContext = documentIdentityContext(normalizedPath);
    const opened = await openFileByPath(normalizedPath, { force: true });
    if (!opened.ok) {
      return {
        ok: false,
        code: 'cannot_verify_current_file',
        reason: `Cannot safely verify ${normalizedPath}; ${opened.reason || 'open failed'}. Re-run Codex on a fresh snapshot.`
      };
    }
    const ready = await waitForEditorDocumentForPath(normalizedPath, previousEditorIdentity, 9000, {
      identityContext,
      references,
      initialActivePath: currentPath,
      forceSettledOpen: true
    });
    if (!ready.ok) {
      return {
        ...ready,
        code: 'cannot_verify_current_file'
      };
    }

    return {
      ok: true,
      text: ready.text
    };
  }

  function recordFileTreeOperationSuccess(operation, baseFileLookup) {
    if (!baseFileLookup) {
      return;
    }

    if (operation.type === 'create') {
      window.CodexOverleafStaleGuard?.updateExpectedFileContent(
        baseFileLookup,
        operation.path,
        operation.content || ''
      );
    } else if (operation.type === 'delete') {
      window.CodexOverleafStaleGuard?.removeExpectedFile(baseFileLookup, operation.path);
    } else if (operation.type === 'rename' || operation.type === 'move') {
      window.CodexOverleafStaleGuard?.moveExpectedFile(baseFileLookup, operation.path, operation.to);
    }
  }

  function normalizeOperationPaths(operation) {
    if (!operation || typeof operation !== 'object') {
      return operation;
    }
    const normalized = {
      ...operation,
      path: typeof operation.path === 'string'
        ? normalizeSafeProjectPath(operation.path)
        : operation.path,
      to: typeof operation.to === 'string'
        ? normalizeSafeProjectPath(operation.to)
        : operation.to
    };
    if (typeof operation.path === 'string' && !normalized.path) {
      normalized.invalidProjectPath = true;
    }
    if (typeof operation.to === 'string' && !normalized.to) {
      normalized.invalidProjectDestinationPath = true;
    }
    return normalized;
  }

  function validateOperationProjectPaths(operation) {
    if (!operation || typeof operation !== 'object') {
      return { ok: true };
    }
    if (operation.invalidProjectPath || (requiresOperationPath(operation) && !operation.path)) {
      return invalidProjectPathResult('operation path');
    }
    if (operation.invalidProjectDestinationPath || (requiresOperationDestinationPath(operation) && !operation.to)) {
      return invalidProjectPathResult('operation destination path');
    }
    return { ok: true };
  }

  function requiresOperationPath(operation) {
    return ['edit', 'create', 'delete', 'rename', 'move', 'binary-create', 'overwrite-binary'].includes(operation.type);
  }

  function requiresOperationDestinationPath(operation) {
    return operation.type === 'rename' || operation.type === 'move';
  }

  function normalizeBaseFilesForSafety(files) {
    if (!Array.isArray(files)) {
      return files;
    }
    return files
      .map(file => {
        if (!file || typeof file.path !== 'string') {
          return null;
        }
        const filePath = normalizeSafeProjectPath(file.path);
        return filePath ? { ...file, path: filePath } : null;
      })
      .filter(Boolean);
  }

  function collectOperationPaths(operations = []) {
    const paths = new Set();
    for (const rawOperation of operations || []) {
      const operation = normalizeOperationPaths(rawOperation);
      for (const value of [operation?.path, operation?.to]) {
        if (typeof value === 'string' && value) {
          paths.add(value);
        }
      }
    }
    return Array.from(paths);
  }


  function normalizeTrackedChangeRefs(refs = []) {
    const seen = new Set();
    const normalized = [];
    for (const ref of refs || []) {
      if (!ref || typeof ref !== 'object') {
        continue;
      }
      const key = typeof ref.key === 'string' ? ref.key : '';
      if (!key) {
        continue;
      }
      const hasPath = typeof ref.path === 'string';
      const hasExplicitPath = hasPath && ref.path.trim() !== '';
      const path = hasPath ? normalizeSafeProjectPath(ref.path) : '';
      const identity = `${path}\u0000${key}`;
      if (seen.has(identity)) {
        continue;
      }
      seen.add(identity);
      normalized.push({
        key,
        id: typeof ref.id === 'string' ? ref.id : '',
        path,
        invalidProjectPath: hasExplicitPath && !path,
        label: compact(String(ref.label || ''), 180)
      });
    }
    return normalized;
  }


  function mergeTrackedChangeRefs(refs = []) {
    return normalizeTrackedChangeRefs(refs);
  }







  function isEditorUndoControl(node) {
    if (!node || isInsideCodexPanel(node) || node.disabled) {
      return false;
    }
    if (/^(true|disabled)$/i.test(node.getAttribute?.('aria-disabled') || '')) {
      return false;
    }
    const signal = normalizeReviewingSignalText(readNodeSignalText(node));
    if (/\b(?:redo|重做)\b/i.test(signal)) {
      return false;
    }
    return /\bundo\b|撤销/i.test(signal);
  }


    async function applyOperationsForBridge(operationsOrOptions, options = {}) {
      if (Array.isArray(operationsOrOptions)) {
        // Both public call shapes require the original project identity.
        const writeGuardBlock = checkWritebackRunProjectId(options);
        if (writeGuardBlock) return writeGuardBlock;
        return applyOperations(operationsOrOptions, options);
      }
      const payload = operationsOrOptions || {};
      const writeGuardBlock = checkWritebackRunProjectId(payload);
      if (writeGuardBlock) return writeGuardBlock;
      return applyOperations(payload.operations || [], payload);
    }

    function checkWritebackRunProjectId(params) {
      const runProjectId = params && typeof params.runProjectId === 'string' ? params.runProjectId : '';
      if (runProjectId) return null;
      // Keep operation.path safe for downstream readers of batch-level failures.
      return {
        ok: false,
        applied: [],
        skipped: [{
          operation: {},
          result: {
            ok: false,
            code: 'editor_project_id_unavailable',
            reason: 'Writeback request did not carry runProjectId.',
            failure: {
              code: 'editor_project_id_unavailable',
              stage: 'write',
              severity: 'blocked',
              userMessage: 'Codex could not confirm which Overleaf project the editor is showing, so it did not write.',
              nextAction: 'Refresh Overleaf and retry; if it persists, reload the extension.',
              retryable: true,
              terminalState: 'blocked',
              changedDocument: false,
              evidence: { runProjectId: null }
            }
          }
        }]
      };
    }

    async function verifySaveState(paths = [], timeoutMs = 5000) {
      const result = deps.waitForSaveState
        ? await deps.waitForSaveState({ deadlineMs: timeoutMs })
        : { ok: false, state: 'unavailable' };
      const verified = result.ok === true && result.state === 'verified_saved';
      return {
        verified,
        unverifiedPaths: verified ? [] : (paths || [])
      };
    }

  function buildNoTraceUndoBlockedResult(operations, disabled) {
    return {
      ok: false,
      applied: [],
      skipped: (operations || []).map(rawOperation => ({
        operation: normalizeOperationPaths(rawOperation),
        result: {
          ok: false,
          code: disabled?.code || 'reviewing_disable_failed',
          reason: disabled?.reason || '无法确认 Overleaf Reviewing/Track Changes 已关闭；为避免撤销也留下新的留痕，Codex 没有执行撤销。'
        }
      })),
      reviewingPolicy: {
        policy: 'no-trace-undo',
        disabled: false,
        restored: false,
        disable: summarizeReviewingToggleResult(disabled)
      }
    };
  }

  function buildReviewingRequiredBlockedResult(operations, reviewing) {
    return {
      ok: false,
      applied: [],
      skipped: (operations || []).map(rawOperation => ({
        operation: normalizeOperationPaths(rawOperation),
        result: {
          ok: false,
          code: reviewing?.code || 'reviewing_not_enabled',
          reason: reviewing?.reason || 'Overleaf Reviewing/Track Changes was not confirmed before writing. Codex did not change this file.',
          evidence: reviewing?.evidence, failure: reviewing?.failure,
          reviewing: reviewing?.reviewing || null
        }
      })),
      reviewing
    };
  }

  function buildEditingRequiredBlockedResult(operations, editing) {
    return {
      ok: false,
      applied: [],
      skipped: (operations || []).map(rawOperation => ({
        operation: normalizeOperationPaths(rawOperation),
        result: {
          ok: false,
          code: editing?.code || 'editing_not_confirmed',
          reason: editing?.reason || 'Overleaf Editing mode was not confirmed before writing. Codex did not change this file.',
          reviewing: editing?.reviewing || null
        }
      })),
      reviewing: editing
    };
  }

    // Tracked lifecycle is loaded by the Page script list or required by Node tests.
    const trackedChangesLifecycleModule = (typeof window !== 'undefined' && window.CodexOverleafTrackedChangesLifecycle)
      || (typeof module === 'object' && module.exports ? require('./trackedChangesLifecycle.js') : null)
      || (typeof globalThis !== 'undefined' ? globalThis.CodexOverleafTrackedChangesLifecycle : null);
    const {
      acceptTrackedChanges,
      rejectTrackedChanges,
      collectTrackedChangeRefsForPaths,
      prepareTrackedChangeCapture, getTrackedChangeCaptureStatus,
      captureTrackedWrite, reconcileTrackedChangeCapture, checkTrackedChangePresence,
      waitForTrackedChangeDiff
    } = trackedChangesLifecycleModule.create({
      window, now, readWriteCancellationSequence, confirmReviewWriteback: deps.confirmReviewWriteback,
      checkWritebackRunProjectId,
      buildNoTraceUndoBlockedResult,
      buildReviewingRequiredBlockedResult,
      buildEditingRequiredBlockedResult,
      compileBridge,
      applyOperationsCore,
      clickNode,
      compact,
      invalidProjectPathResult,
      isEditingConfirmedForNoTraceUndo,
      isReviewingConfirmedForWrite,
      uniqueNodes,
      normalizeTrackedChangeRefs,
      applyOperationsWithNoTraceUndo,
      applyTextPatches,
      buildPageFailure,
      delay,
      getActiveFilePath,
      getProjectId: () => treeOperations.getProjectId?.() || '',
      getCodeMirrorEditorView: deps.getCodeMirrorEditorView,
      getTrackedChangeDocumentId: deps.getTrackedChangeDocumentId,
      getReviewingState,
      isEditorUndoControl,
      isInsideCodexPanel,
      normalizeOperationPaths,
      normalizeReviewingSignalText,
      normalizeSafeProjectPath,
      openFileByPath,
      readActiveEditorText,
      readNodeSignalText,
      setReviewingEnabled,
      summarizeReviewingToggleResult,
      verifyActiveEditorText,
      collectElements,
    });

    return {
      applyOperations: applyOperationsForBridge,
      getTrackedChangeCaptureStatus,
      reconcileTrackedChangeCapture,
      checkTrackedChangePresence,
      rejectTrackedChanges,
      acceptTrackedChanges,
      verifySaveState
    };
  }

  function fallbackNormalizeSafeProjectPath(value) {
    const text = String(value || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '').trim();
    if (!text || text.split('/').some(part => !part || part === '.' || part === '..')) {
      return '';
    }
    return text;
  }

  return { create };
});
