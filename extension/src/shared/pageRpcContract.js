(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CodexOverleafPageRpcContract = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var REVISION = '2026-12-30-v286-capture-early-exit-1';
  var METHODS = freezeCatalog({
    initializeCapability: entry('bridge.initialize', 'control', 'none', 'default', false, 'none'),
    probe: entry('bridge.probe', 'read', 'none', 'default', false, 'safe'),
    cancelActiveWrite: entry('write.cancel', 'control', 'none', 'default', false, 'idempotent'),
    getProjectSnapshot: entry('snapshot.read', 'read', 'none', 'snapshot', true, 'safe'),
    getProjectFileList: entry('snapshot.list', 'read', 'none', 'file_list', true, 'safe'),
    listReferenceProjects: entry('reference.list', 'read', 'none', 'file_list', false, 'safe'),
    getReferenceProjectSnapshot: entry('reference.read', 'read', 'none', 'snapshot', false, 'safe'),
    cancelReferenceRead: entry('reference.cancel', 'control', 'none', 'default', false, 'idempotent'),
    invalidateProjectSnapshot: entry('snapshot.invalidate', 'cache', 'none', 'default', false, 'idempotent'),
    createCheckpoint: entry('checkpoint.create', 'page_state', 'none', 'default', false, 'no_retry'),
    ensureReviewing: entry('reviewing.enable', 'page_state', 'optional', 'default', true, 'idempotent'),
    ensureEditing: entry('reviewing.disable', 'page_state', 'optional', 'default', true, 'idempotent'),
    applyOperations: entry('document.write', 'document', 'required', 'writeback', true, 'no_retry'),
    // Receipts settle already-dispatched writes after cancellation; their RPC deadlines still apply.
    getWritebackReceipt: entry('writeback.receipt', 'read', 'required', 'default', false, 'safe'),
    getSelectionContext: entry('editor.selection', 'read', 'required', 'default', true, 'safe'),
    binaryUploadBegin: entry('asset.stage', 'cache', 'required', 'default', true, 'no_retry'),
    binaryUploadAppend: entry('asset.stage', 'cache', 'none', 'writeback', true, 'no_retry'),
    binaryUploadCommit: entry('asset.write', 'document', 'required', 'writeback', true, 'no_retry'),
    binaryUploadStatus: entry('asset.receipt', 'read', 'required', 'default', false, 'safe'),
    binaryUploadAbort: entry('asset.stage', 'cache', 'none', 'default', false, 'idempotent'),
    jumpToPosition: entry('editor.navigate', 'navigation', 'required', 'default', false, 'idempotent'),
    reconcileTrackedChangeCapture: entry('tracked_changes.read', 'read', 'required', 'default', false, 'safe'),
    // Review-panel sync: reports whether a run's captured change IDs remain in the active file's ledger.
    checkTrackedChangePresence: entry('tracked_changes.read', 'read', 'required', 'default', false, 'safe'),
    rejectTrackedChanges: entry('tracked_changes.reject', 'document', 'required', 'lifecycle', true, 'no_retry'),
    acceptTrackedChanges: entry('tracked_changes.accept', 'document', 'required', 'lifecycle', true, 'no_retry'),
    triggerCompile: entry('compile.trigger', 'page_state', 'required', 'compile', false, 'no_retry'),
    getCompileLog: entry('compile.log', 'read', 'required', 'compile', true, 'safe'),
    getCompileState: entry('compile.state', 'read', 'none', 'default', false, 'safe'),
    waitForSaveState: entry('save.wait', 'read', 'none', 'default', true, 'safe'),
    startOtObserver: entry('ot.start', 'observer', 'none', 'default', false, 'idempotent'),
    stopOtObserver: entry('ot.stop', 'observer', 'none', 'default', false, 'idempotent'),
    getOtStatus: entry('ot.status', 'read', 'none', 'default', false, 'safe'),
    drainOtEvents: entry('ot.drain', 'observer', 'none', 'default', false, 'no_retry')
  });

  function entry(capability, mutation, projectIdentity, timeoutClass, cancellable, retryClass) {
    return {
      capability: capability,
      mutation: mutation,
      projectIdentity: projectIdentity,
      timeoutClass: timeoutClass,
      cancellation: cancellable ? 'content_abort' : 'none',
      retryClass: retryClass,
      failureClass: mutation === 'document' ? 'write' : mutation
    };
  }

  function getMethod(name) {
    return typeof name === 'string' && METHODS[name] ? METHODS[name] : null;
  }

  function listMethods() {
    return Object.keys(METHODS);
  }

  function isCancellable(name) {
    return getMethod(name)?.cancellation === 'content_abort';
  }

  function requiresProjectIdentity(name) {
    return getMethod(name)?.projectIdentity === 'required';
  }

  // One applyOperations RPC carries the whole Page batch. Its wait grows with
  // the Page work still running (editor opens, file-tree operations, binary
  // confirmation and mode switching) so a slow but healthy batch is not
  // reported as an unconfirmed page_bridge_timeout. Receipt recovery still
  // settles a batch that outlives this bound.
  var WRITEBACK_TIMEOUT_MS = Object.freeze({
    base: 45000,
    perExtraEditedPath: 30000,
    perBinaryOperation: 40000,
    perFileTreeOperation: 15000,
    modeSwitch: 15000,
    cap: 300000
  });

  function writebackTimeoutMs(operations, options) {
    var editedPaths = new Set();
    var binary = 0;
    var fileTree = 0;
    (Array.isArray(operations) ? operations : []).forEach(function (operation) {
      var type = operation && operation.type;
      if (type === 'binary-create' || type === 'overwrite-binary') binary += 1;
      else if (type === 'create' || type === 'rename' || type === 'move' || type === 'delete') fileTree += 1;
      else if (type === 'edit') editedPaths.add(String(operation.path || ''));
    });
    var total = WRITEBACK_TIMEOUT_MS.base
      + WRITEBACK_TIMEOUT_MS.perExtraEditedPath * Math.max(0, editedPaths.size - 1)
      + WRITEBACK_TIMEOUT_MS.perBinaryOperation * binary
      + WRITEBACK_TIMEOUT_MS.perFileTreeOperation * fileTree
      + (options && options.trackChanges === true ? WRITEBACK_TIMEOUT_MS.modeSwitch : 0);
    return Math.min(WRITEBACK_TIMEOUT_MS.cap, total);
  }

  // ensureReviewing and ensureEditing wait on the Page for each control's menu
  // (about 1.2 s apiece) and then up to params.waitMs for the mode to confirm.
  // The RPC allows that wait plus a fixed margin, never less than its class default.
  var MODE_SWITCH_RPC_MARGIN_MS = 6000;
  var MODE_SWITCH_RPC_CAP_MS = 30000;

  function modeSwitchTimeoutMs(params, classDefaultMs) {
    var fallback = Number.isFinite(classDefaultMs) && classDefaultMs > 0 ? classDefaultMs : 8000;
    var waitMs = params && params.waitMs != null ? Number(params.waitMs) : NaN;
    return Number.isFinite(waitMs) && waitMs >= 0
      ? Math.max(fallback, Math.min(MODE_SWITCH_RPC_CAP_MS, waitMs + MODE_SWITCH_RPC_MARGIN_MS)) : fallback;
  }

  // binaryUploadCommit carries the commit budget its begin reported, so the RPC
  // outlasts the Page's scaled baseline, folder and confirmation waits.
  var BINARY_COMMIT_RPC_MS = Object.freeze({ margin: 15000, cap: 300000 });

  function binaryCommitTimeoutMs(params, classDefaultMs) {
    var fallback = Number.isFinite(classDefaultMs) && classDefaultMs > 0 ? classDefaultMs : 45000;
    var budget = params && params.commitBudgetMs != null ? Number(params.commitBudgetMs) : NaN;
    return Number.isFinite(budget) && budget > 0
      ? Math.min(BINARY_COMMIT_RPC_MS.cap, Math.max(fallback, budget + BINARY_COMMIT_RPC_MS.margin)) : fallback;
  }

  // Page confirms Reviewing or Editing (or leaves Track for no-trace Undo)
  // before the first operation of these batches.
  function switchesWriteMode(params) {
    return Boolean(params) && (params.requireReviewing === true || params.requireEditing === true
      || params.reviewingPolicy === 'no-trace-undo');
  }

  function resolveTimeoutMs(name, overrides, params) {
    overrides = overrides || {};
    var timeoutClass = getMethod(name)?.timeoutClass || 'default';
    var defaults = {
      default: 8000,
      snapshot: 90000,
      file_list: 75000,
      compile: 75000,
      lifecycle: 120000,
      writeback: 45000
    };
    var candidate = Number(overrides[timeoutClass]);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
    if (name === 'applyOperations') {
      return writebackTimeoutMs(params && params.operations, { trackChanges: switchesWriteMode(params) });
    }
    if (name === 'ensureReviewing' || name === 'ensureEditing') {
      return modeSwitchTimeoutMs(params, defaults[timeoutClass]);
    }
    if (name === 'binaryUploadCommit') return binaryCommitTimeoutMs(params, defaults[timeoutClass]);
    return defaults[timeoutClass];
  }

  function resolveDispatchPolicy(name, overrides, params) {
    var method = getMethod(name);
    return Object.freeze({
      timeoutMs: resolveTimeoutMs(name, overrides, params),
      cancellation: method ? method.cancellation : 'none',
      retryClass: method ? method.retryClass : 'none',
      automaticAttempts: 1
    });
  }

  function capabilityReport() {
    var report = {};
    listMethods().forEach(function (name) {
      var method = METHODS[name];
      report[name] = {
        capability: method.capability,
        mutation: method.mutation,
        projectIdentity: method.projectIdentity,
        retryClass: method.retryClass,
        timeoutClass: method.timeoutClass,
        cancellation: method.cancellation
      };
    });
    return report;
  }

  function withCapabilityReport(capabilities) {
    return Object.assign({}, capabilities || {}, { pageRpc: capabilityReport() });
  }

  function normalizeFailure(method, error) {
    var contract = getMethod(method);
    var message = error && error.message ? error.message : String(error || 'Page bridge request failed');
    return {
      ok: false,
      code: 'page_bridge_dispatch_failed',
      error: message,
      rpcMethod: typeof method === 'string' ? method : '',
      failureClass: contract ? contract.failureClass : 'unknown'
    };
  }

  function freezeCatalog(catalog) {
    Object.keys(catalog).forEach(function (name) { Object.freeze(catalog[name]); });
    return Object.freeze(catalog);
  }

  return Object.freeze({
    METHODS: METHODS,
    REVISION: REVISION,
    binaryCommitTimeoutMs: binaryCommitTimeoutMs,
    capabilityReport: capabilityReport,
    getMethod: getMethod,
    isCancellable: isCancellable,
    listMethods: listMethods,
    modeSwitchTimeoutMs: modeSwitchTimeoutMs,
    normalizeFailure: normalizeFailure,
    requiresProjectIdentity: requiresProjectIdentity,
    resolveDispatchPolicy: resolveDispatchPolicy,
    resolveTimeoutMs: resolveTimeoutMs,
    WRITEBACK_TIMEOUT_MS: WRITEBACK_TIMEOUT_MS,
    withCapabilityReport: withCapabilityReport,
    writebackTimeoutMs: writebackTimeoutMs
  });
});
