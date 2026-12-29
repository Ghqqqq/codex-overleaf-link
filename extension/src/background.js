if (!globalThis.CodexOverleafCompatibility) {
  importScripts('shared/compatibility.js');
}
if (!globalThis.CodexOverleafAgentBrand && typeof importScripts === 'function') {
  const runtimeBase = String(globalThis.__CODEX_OVERLEAF_RUNTIME_BASE__ || '');
  importScripts(runtimeBase ? chrome.runtime.getURL(`${runtimeBase}/src/shared/agentBrand.js`) : 'shared/agentBrand.js');
}
if (!globalThis.CodexOverleafManagedUpdateProjection) {
  const runtimeBase = String(globalThis.__CODEX_OVERLEAF_RUNTIME_BASE__ || '');
  const projectionPath = runtimeBase
    ? `${runtimeBase}/src/shared/managedUpdateProjection.js`
    : 'shared/managedUpdateProjection.js';
  importScripts(runtimeBase ? chrome.runtime.getURL(projectionPath) : projectionPath);
}
if (!globalThis.CodexOverleafNativeRequestIdentity) {
  const runtimeBase = String(globalThis.__CODEX_OVERLEAF_RUNTIME_BASE__ || '');
  const identityPath = runtimeBase
    ? `${runtimeBase}/src/shared/nativeRequestIdentity.js`
    : 'shared/nativeRequestIdentity.js';
  importScripts(runtimeBase ? chrome.runtime.getURL(identityPath) : identityPath);
}
if (!globalThis.CodexOverleafGlobalPreferences) {
  const runtimeBase = String(globalThis.__CODEX_OVERLEAF_RUNTIME_BASE__ || '');
  importScripts(runtimeBase ? chrome.runtime.getURL(`${runtimeBase}/src/shared/globalPreferences.js`) : 'shared/globalPreferences.js');
}
globalThis.CodexOverleafGlobalPreferences?.installBackground(chrome);
if (!globalThis.CodexOverleafStorageRunActions) {
  const runtimeBase = String(globalThis.__CODEX_OVERLEAF_RUNTIME_BASE__ || '');
  // The service worker has its own loading graph; the content bundle's
  // registry and shared-module imports do not exist in this context.
  const storageDependencies = [
    ['CodexOverleafModuleRegistry', 'content/moduleRegistryKernel.js'],
    ['CodexOverleafProjectFiles', 'shared/projectFiles.js'],
    ['CodexOverleafDirectoryCleanupProof', 'shared/directoryCleanupProof.js'],
    ['CodexOverleafUndoOperations', 'shared/undoOperations.js'],
    ['CodexOverleafSelectionContext', 'shared/selectionContext.js'],
    ['CodexOverleafChatQuotes', 'shared/chatQuotes.js'],
    ['CodexOverleafWritebackIntent', 'shared/writebackIntent.js'],
    ['CodexOverleafWritingStyle', 'shared/writingStyle.js'],
    ['CodexOverleafStorageRunActions', 'shared/storageRunActions.js']
  ];
  for (const [globalName, scriptPath] of storageDependencies) {
    if (!globalThis[globalName]) {
      importScripts(runtimeBase ? chrome.runtime.getURL(`${runtimeBase}/src/${scriptPath}`) : scriptPath);
    }
  }
}
if (!globalThis.CodexOverleafSharedSessionTransfer) {
  const runtimeBase = String(globalThis.__CODEX_OVERLEAF_RUNTIME_BASE__ || '');
  importScripts(runtimeBase ? chrome.runtime.getURL(`${runtimeBase}/src/shared/sharedSessionTransfer.js`) : 'shared/sharedSessionTransfer.js');
}
if (!globalThis.CodexOverleafSharedSessionsBackground) {
  const runtimeBase = String(globalThis.__CODEX_OVERLEAF_RUNTIME_BASE__ || '');
  importScripts(runtimeBase ? chrome.runtime.getURL(`${runtimeBase}/src/backgroundSharedSessions.js`) : 'backgroundSharedSessions.js');
}
globalThis.CodexOverleafSharedSessionsBackground.installBackground(chrome);
if (!globalThis.CodexOverleafUpdateRuntimeIdentity) {
  const runtimeBase = String(globalThis.__CODEX_OVERLEAF_RUNTIME_BASE__ || '');
  importScripts(runtimeBase ? chrome.runtime.getURL(`${runtimeBase}/src/shared/updateRuntimeIdentity.js`) : 'shared/updateRuntimeIdentity.js');
}
if (!globalThis.CodexOverleafBootstrapMigration) {
  const runtimeBase = String(globalThis.__CODEX_OVERLEAF_RUNTIME_BASE__ || '');
  importScripts(runtimeBase ? chrome.runtime.getURL(`${runtimeBase}/src/backgroundBootstrapMigration.js`) : 'backgroundBootstrapMigration.js');
}
if (!globalThis.CodexOverleafBackgroundUpdateSafety) {
  const runtimeBase = String(globalThis.__CODEX_OVERLEAF_RUNTIME_BASE__ || '');
  importScripts(runtimeBase ? chrome.runtime.getURL(`${runtimeBase}/src/backgroundUpdateSafety.js`) : 'backgroundUpdateSafety.js');
}

(function initBackground() {
  'use strict';

  const HOST_NAME = 'com.codex.overleaf';
  const NATIVE_PING_TIMEOUT_MS = 20000;
  const NATIVE_REQUEST_TIMEOUT_MS = 60000;
  const MANAGED_UPDATE_STATE_KEY = 'codex-overleaf-managed-update-state-v1';
  const MANAGED_UPDATE_CONSENT_KEY = 'codex-overleaf-update-consent-v1';
  const MANAGED_UPDATE_TABS_KEY = 'codex-overleaf-managed-update-tabs-v1';
  const MANAGED_OVERLEAF_MATCHES = [
    'https://www.overleaf.com/project',
    'https://overleaf.com/project',
    'https://cn.overleaf.com/project',
    'https://www.overleaf.com/project/*',
    'https://overleaf.com/project/*',
    'https://cn.overleaf.com/project/*'
  ];
  const COMPATIBILITY_REQUIRED_METHODS = new Set([
    'codex.run',
    'codex.steer',
    'task.run',
    'task.confirm',
    'mirror.sync',
    'mirror.patchFiles',
    'mirror.confirmWriteback',
    'mirror.invalidate',
    'mirror.scanSensitive',
    'codex.history.clearPlugin',
    'codex.providers.list',
    'codex.providers.test',
    'codex.providers.test.cancel',
    'codex.providers.upsert',
    'codex.providers.activate',
    'codex.providers.clear-secret',
    'codex.providers.delete',
    'codex.providers.antigravity.status',
    'codex.providers.antigravity.login',
    'codex.providers.antigravity.login.cancel',
    'skills.list',
    'skills.install',
    'skills.remove',
    'writing-style.get',
    'writing-style.set',
    'codex.thread.fork',
    'asset.readChunk',
    'asset.release'
  ]);
  const RECOVERABLE_COMPATIBILITY_METHODS = new Set([
    'bridge.ping',
    'mirror.status',
    'codex.models',
    'codex.cancel'
  ]);
  const CodexOverleafCompatibility = globalThis.CodexOverleafCompatibility;
  const ManagedUpdateProjection = globalThis.CodexOverleafManagedUpdateProjection;
  const NativeRequestIdentity = globalThis.CodexOverleafNativeRequestIdentity;
  let port = null;
  let ownerBoundForcePort = null;
  let managedUpdateExecutionLocked = false;
  const pending = new Map();
  const runJournals = new Map();
  const journalWrites = new Map();
  const journalLoads = new Map();
  const ownerBindings = new Map();
  const ownerCancelTimers = new Map();
  const RUN_JOURNAL_PREFIX = 'codex-overleaf:run-journal:';
  const RUN_JOURNAL_LIMIT = 16;
  const RUN_JOURNAL_TEXT_LIMIT = 128 * 1024;
  const RUN_JOURNAL_MAX_EVENTS = 300;
  const RUN_JOURNAL_MAX_BYTES = 512 * 1024;
  const managedBootstrapRuntime = isManagedBootstrapRuntime();
  const migrationSafety = globalThis.CodexOverleafBackgroundUpdateSafety.create({
    request: payload => sendNativeRequest(payload, null, { skipCompatibility: true }),
    isExecutionLocked: () => managedBootstrapRuntime && managedUpdateExecutionLocked
  });
  let extensionInstallIdentity = { managed: managedBootstrapRuntime };
  let installIdentityRead;
  function readExtensionInstallIdentity() {
    if (!managedBootstrapRuntime) return Promise.resolve(extensionInstallIdentity);
    if (!installIdentityRead) installIdentityRead = (async () => {
      try {
        const response = await fetch(chrome.runtime.getURL('.codex-overleaf-managed-extension.json'));
        const marker = response.ok ? await response.json() : null;
        if (marker?.managedBy === 'codex-overleaf-link' && marker.kind === 'extension'
          && marker.installIdentity?.extensionId === getCurrentExtensionId())
          extensionInstallIdentity = { ...marker.installIdentity, managed: true };
      } catch (_) { /* Old or missing marker: never guess the installation root. */ }
      return extensionInstallIdentity;
    })();
    return installIdentityRead;
  }
  async function withExtensionInstallIdentity(request, response) {
    return request?.method === 'bridge.ping'
      ? { ...response, extensionInstallIdentity: await readExtensionInstallIdentity() } : response;
  }

  globalThis.CodexOverleafNativeBridge = Object.freeze({
    requestInternal: payload => requestManagedInternal(payload),
    getPendingState: () => ({
      executionRequests: Array.from(pending.values()).filter(item => item.retryClass === 'no_silent_retry').length,
      totalRequests: pending.size
    })
  });

  if (managedBootstrapRuntime) {
    globalThis.CodexOverleafBootstrapMigration.init({
      request: payload => sendNativeRequest(payload, null, { skipCompatibility: true }),
      verifySafety: verifyManagedUpdateSafety,
      protectReloadTabs: transaction => migrationSafety.protectReloadTabs(transaction),
      releaseReloadTabs: (transaction, state) => migrationSafety.releaseReloadTabs(transaction, state),
      hasReplacedReloadDocument: transaction => migrationSafety.hasReplacedReloadDocument(transaction),
      setExecutionLocked: value => { managedUpdateExecutionLocked = value; }
    });
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area !== 'local' || !changes[MANAGED_UPDATE_STATE_KEY]?.newValue) {
        return;
      }
      void repairManagedUpdatePhaseMetadata(changes[MANAGED_UPDATE_STATE_KEY].newValue);
    });
    setTimeout(() => {
      void reconcileManagedUpdateTransaction();
    }, 250);
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'codex-overleaf/agent-brand') {
      if (!isAllowedAgentBrandSender(sender)) {
        sendResponse({ ok: false });
        return undefined;
      }
      const brand = globalThis.CodexOverleafAgentBrand?.getBrand?.(message.brand)?.id
        || (String(message.brand || '').trim() === 'antigravity' ? 'antigravity' : 'codex');
      void applyTabAgentBrand(sender.tab.id, brand);
      sendResponse({ ok: true, brand });
      return undefined;
    }
    if (message?.type === 'codex-overleaf/run-journal/prepare-retry') {
      if (!isAllowedOverleafSender(sender) || !sender.documentId || !message.requestId) {
        sendResponse({ ok: false });
        return undefined;
      }
      // Rehydrate the exact predecessor before the page dispatches a retry.
      // createRunJournal independently checks the sender and failure reason.
      journalDeadline(restoreRunJournal({ ...message, tabId: sender.tab?.id, documentId: sender.documentId }))
        .then(previous => sendResponse({ ok: Boolean(previous?.terminal && !previous.ownerLost) }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    if (message?.type === 'codex-overleaf/run-journal/list') {
      if (!isAllowedOverleafSender(sender)) {
        sendResponse({ ok: false, journals: [] });
        return undefined;
      }
      listRunJournals(String(message.projectKey || ''), String(message.accountScopeId || ''))
        .then(inventory => sendResponse({ ok: true, ...inventory }))
        .catch(error => sendResponse({ ok: false, journals: [], error: getErrorMessage(error, 'Journal read failed.') }));
      return true;
    }
    if (message?.type === 'codex-overleaf/run-journal/known') {
      if (!isAllowedOverleafSender(sender)) {
        sendResponse({ ok: false, known: [] });
        return undefined;
      }
      knownRunJournals(Array.isArray(message.requestIds) ? message.requestIds.map(String).slice(0, 64) : [],
        Array.isArray(message.owners) ? message.owners.slice(0, 64) : [])
        .then(result => sendResponse({ ok: true, ...result }))
        .catch(error => sendResponse({ ok: false, known: [], error: getErrorMessage(error, 'Journal read failed.') }));
      return true;
    }
    if (message?.type === 'codex-overleaf/run-journal/ack') {
      if (!isAllowedOverleafSender(sender)) {
        sendResponse({ ok: false });
        return undefined;
      }
      acknowledgeRunJournal(String(message.requestId || ''))
        .then(() => sendResponse({ ok: true }))
        .catch(error => sendResponse({ ok: false, error: getErrorMessage(error, 'Journal cleanup failed.') }));
      return true;
    }
    if (message?.type !== 'codex-overleaf/native-request') {
      return undefined;
    }

    if (!isAllowedOverleafSender(sender)) {
      sendResponse({
        ok: false,
        error: {
          code: 'forbidden_sender',
          message: 'Native requests are only accepted from Overleaf project pages.'
        }
      });
      return undefined;
    }

    // Ordinary Stop only waits for delivery. A force request needs Native's
    // decision about the observed lock, so use the tracked request path below.
    if (message.payload?.method === 'codex.cancel' && message.payload.params?.force !== true) {
      const compatibilityBlock = getNativeCompatibilityBlock(message.payload);
      if (compatibilityBlock) {
        sendResponse({
          ok: false,
          error: compatibilityBlock
        });
        return undefined;
      }

      try {
        const id = sendNativeCancel(message.payload);
        sendResponse({
          ok: true,
          result: {
            sent: true,
            id
          }
        });
      } catch (error) {
        sendResponse({
          ok: false,
          error: {
            code: 'native_connection_failed',
            message: getErrorMessage(error, 'Native host request failed.')
          }
        });
      }
      return undefined;
    }

    sendNativeRequest(message.payload, sender)
      .then(result => withExtensionInstallIdentity(message.payload, result))
      .then(result => sendResponse(result))
      .catch(error => {
        const userFacingError = toUserFacingNativeError(error);
        withExtensionInstallIdentity(message.payload, { ok: false, error: userFacingError }).then(sendResponse);
      });

    return true;
  });

  chrome.runtime.onConnect?.addListener(portConnection => {
    if (portConnection.name !== 'codex-overleaf/run-owner' || !isAllowedOverleafSender(portConnection.sender)) {
      return;
    }
    portConnection.onMessage.addListener(message => {
      const requestId = String(message?.requestId || '');
      if (!requestId) {
        return;
      }
      if (message.type === 'release') {
        const current = ownerBindings.get(portConnection);
        if (!current || ['requestId', 'projectKey', 'clientRunId', 'sessionId'].some(key => current[key] !== message[key])
          || (current.browserOnly && current.ownerToken !== message.ownerToken)) return;
        ownerBindings.delete(portConnection);
        clearTimeout(ownerCancelTimers.get(requestId));
        ownerCancelTimers.delete(requestId);
        if (!current.browserOnly && message.pendingRecovery === true) {
          journalDeadline(interruptOwnerlessRun(current, { pendingRecovery: true }))
            .catch(() => null).then(receipt => portConnection.postMessage({ type: 'retained', requestId, ...receipt }))
            .catch(() => {});
        }
        return;
      }
      if (message.type === 'bind') {
        const binding = {
          requestId,
          accountScopeId: String(message.accountScopeId || ''),
          projectKey: String(message.projectKey || ''),
          documentId: String(portConnection.sender?.documentId || ''),
          tabId: portConnection.sender?.tab?.id,
          clientRunId: String(message.clientRunId || ''),
          sessionId: String(message.sessionId || ''),
          browserOnly: message.browserOnly === true,
          ownerToken: String(message.ownerToken || '')
        };
        if (binding.browserOnly && (!binding.projectKey || !binding.clientRunId || !binding.sessionId || !binding.ownerToken)) return;
        if (binding.browserOnly && managedUpdateExecutionLocked) {
          try { portConnection.postMessage?.({ type: 'bound', ...binding, ok: false }); } catch (_error) { /* port disconnected */ }
          return;
        }
        ownerBindings.set(portConnection, binding);
        if (binding.browserOnly) {
          try { portConnection.postMessage?.({ type: 'bound', ...binding }); } catch (_error) { /* port disconnected */ }
          return;
        }
        restoreRunJournal(binding).then(journal => {
          if (ownerBindings.get(portConnection) !== binding || !journal || runJournals.get(requestId) !== journal) return;
          clearTimeout(ownerCancelTimers.get(requestId));
          ownerCancelTimers.delete(requestId);
          if (!journal.ownerLost) return;
          journal.ownerLost = false;
          delete journal.ownerLostAt;
          notifyRunOwnerChange(binding, true).catch(() => {});
          journal.updatedAt = new Date().toISOString();
          return queueJournalWrite(requestId);
        }).catch(() => {});
      }
    });
    portConnection.onDisconnect.addListener(() => disconnectRunOwner(portConnection));
  });

  function disconnectRunOwner(connection) {
    const binding = ownerBindings.get(connection);
    if (!binding) return;
    ownerBindings.delete(connection);
    binding.disconnectedAt = Date.now();
    const timer = setTimeout(() => interruptOwnerlessRun(binding).finally(() => {
      if (ownerCancelTimers.get(binding.requestId) === timer) ownerCancelTimers.delete(binding.requestId);
    }), 150);
    ownerCancelTimers.set(binding.requestId, timer);
  }

  chrome.tabs?.onRemoved?.addListener(tabId => {
    for (const [connection, binding] of ownerBindings) {
      if (binding.tabId === tabId) disconnectRunOwner(connection);
    }
  });
  chrome.tabs?.onUpdated?.addListener((tabId, change) => {
    if (!change.url) return;
    const project = isManagedEditorTab(change) && new URL(change.url).pathname.split('/')[2];
    for (const binding of ownerBindings.values()) {
      if (binding.tabId !== tabId) continue;
      // A detached page still owns its original writeback and cancellation.
      // Only its observers lose the live project view.
      if (project === binding.projectKey) {
        if (!binding.leftProject) continue;
        binding.leftProject = false;
        notifyRunOwnerChange(binding, true).catch(() => {});
      } else if (!binding.leftProject) {
        binding.leftProject = true;
        notifyRunOwnerChange(binding).catch(() => {});
      }
    }
  });

  async function notifyRunOwnerChange(binding, returned = false) {
    const { projectKey: projectId, sessionId, clientRunId: runId } = binding;
    const journal = !binding.browserOnly && runJournals.get(binding.requestId);
    if (journal && !journalMatchesBinding(journal, binding)) return;
    const accountScopeId = binding.accountScopeId || journal?.accountScopeId;
    if (!accountScopeId || !projectId || !sessionId || !runId) return;
    let timer;
    try {
      const tabs = await Promise.race([
        chrome.tabs.query({ url: MANAGED_OVERLEAF_MATCHES }),
        new Promise(resolve => { timer = setTimeout(() => resolve([]), 1500); })
      ]);
      const live = Array.from(ownerBindings.values()).some(owner => !owner.leftProject
        && owner.accountScopeId === accountScopeId && owner.projectKey === projectId
        && owner.sessionId === sessionId && owner.clientRunId === runId);
      if (live !== returned) return;
      for (const tab of tabs) {
        if (tab.id === binding.tabId || !isManagedEditorTab(tab) || tab.discarded || tab.status === 'unloaded'
          || new URL(tab.url).pathname.split('/')[2] !== projectId) continue;
        chrome.tabs.sendMessage(tab.id, {
          type: returned ? 'codex-overleaf/run-journal/owner-returned' : 'codex-overleaf/run-journal/owner-lost',
          accountScopeId, projectId, sessionId, runId
        }, { frameId: 0 }).catch(() => {});
      }
    } finally { clearTimeout(timer); }
  }

  function getNativeRetryClass(method) {
    switch (method) {
      case 'bridge.ping':
        return 'safe_read_retry';
      case 'mirror.status':
        return 'safe_read_retry';
      case 'mirror.scanSensitive':
        return 'safe_read_retry';
      case 'mirror.sync':
        return 'safe_sync_retry';
      case 'mirror.patchFiles':
        return 'safe_sync_retry';
      case 'mirror.confirmWriteback':
        return 'safe_sync_retry';
      case 'mirror.invalidate':
        return 'safe_sync_retry';
      case 'codex.cancel':
      case 'codex.providers.test.cancel':
      case 'codex.providers.antigravity.login.cancel':
        return 'best_effort';
      case 'codex.run':
        return 'no_silent_retry';
      case 'task.run':
        return 'no_silent_retry';
      case 'task.confirm':
        return 'no_silent_retry';
      default:
        return 'no_silent_retry';
    }
  }

  function sendNativeRequest(payload, sender, options = {}) {
    const identity = NativeRequestIdentity.resolve(payload?.id, () => crypto.randomUUID());
    if (!identity.ok) {
      return Promise.resolve({
        ok: false,
        error: identity.error
      });
    }
    const id = identity.id;
    const requestWithEvidence = { ...payload, id };
    const compatibilityBlock = options.skipCompatibility ? null : getNativeCompatibilityBlock(requestWithEvidence);
    if (compatibilityBlock) {
      return Promise.resolve({
        ok: false,
        error: compatibilityBlock
      });
    }
    const request = sanitizeNativeRequest(requestWithEvidence);
    const forceRelease = request.method === 'codex.cancel' && request.params?.force === true;
    // A reconnect can replace a capable host with one that ignores the token.
    // Require a successful capability ping from the exact port we will use.
    if (forceRelease && (!port || port !== ownerBoundForcePort
      || typeof request.params.lockOwnerToken !== 'string' || !request.params.lockOwnerToken.trim())) {
      return Promise.resolve({ ok: false, error: {
        code: 'codex_project_lock_owner_unavailable',
        message: 'Cannot verify the original project lock. Wait for the active task to finish before retrying.'
      } });
    }
    if (managedUpdateExecutionLocked &&
        !request.method.startsWith('update.') &&
        request.method !== 'codex.cancel' &&
        getNativeRetryClass(request.method) === 'no_silent_retry') {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'update_applying',
          message: 'A managed update is activating. Retry after the extension reloads.'
        }
      });
    }

    return new Promise((resolve, reject) => {
      const pendingRequest = {
        resolve,
        reject,
        tabId: sender?.tab?.id,
        documentId: String(sender?.documentId || ''),
        request,
        method: request.method,
        retryClass: getNativeRetryClass(request.method),
        retryCount: 0,
        deadlineTimer: null,
        nativePort: null,
        finalResponseReceived: false,
        eventForwarded: false
      };
      pending.set(id, pendingRequest);
      const timeoutMs = forceRelease ? NATIVE_REQUEST_TIMEOUT_MS : getNativeRequestTimeoutMs(request.method);
      if (timeoutMs) {
        pendingRequest.deadlineTimer = setTimeout(() => {
          expireNativeRequest(id, pendingRequest);
        }, timeoutMs);
      }
      if (request.method === 'codex.run') {
        createRunJournal(id, pendingRequest);
      }

      try {
        postNativeRequest(pendingRequest);
      } catch (error) {
        handleNativePostFailure(id, pendingRequest, error);
      }
    });
  }

  function getNativeRequestTimeoutMs(method) {
    if (method === 'bridge.ping') return NATIVE_PING_TIMEOUT_MS;
    switch (method) {
      case 'mirror.status':
      case 'codex.models':
      case 'codex.providers.list':
      case 'codex.providers.test.cancel':
      case 'codex.providers.upsert':
      case 'codex.providers.activate':
      case 'codex.providers.clear-secret':
      case 'codex.providers.delete':
      case 'codex.providers.antigravity.status':
      case 'codex.providers.antigravity.login.cancel':
      case 'writing-style.get':
      case 'writing-style.set':
      case 'skills.list':
      case 'asset.readChunk':
      case 'update.status':
      case 'update.check':
      case 'update.canApply':
        return NATIVE_REQUEST_TIMEOUT_MS;
      default:
        return 0;
    }
  }

  function expireNativeRequest(id, pendingRequest) {
    if (pending.get(id) !== pendingRequest || pendingRequest.finalResponseReceived) return;
    pending.delete(id);
    clearTimeout(pendingRequest.deadlineTimer);
    pendingRequest.finalResponseReceived = true;
    pendingRequest.resolve({
      id,
      ok: false,
      error: {
        code: 'native_request_timeout',
        message: 'The local service did not respond.'
      }
    });
    if (pendingRequest.method !== 'bridge.ping') return;
    const failedPort = pendingRequest.nativePort;
    if (!failedPort) return;
    const hasActiveWork = Array.from(pending.values()).some(request => (
      request.nativePort === failedPort && (
        request.retryClass === 'safe_sync_retry' ||
        (request.retryClass === 'no_silent_retry' && !getNativeRequestTimeoutMs(request.method))
      )
    ));
    // A failed diagnostic ping must not abort execution or mirror writes.
    if (hasActiveWork) return;
    if (port === failedPort) port = null;
    // A hung Host is retired without replaying requests or reconnecting until
    // the next caller asks, only when no execution or mirror write owns it.
    for (const [pendingId, interrupted] of Array.from(pending.entries())) {
      if (interrupted.nativePort === failedPort) {
        rejectInterruptedNativeRequest(pendingId, interrupted, 'The local service did not respond.');
      }
    }
    try { failedPort.disconnect(); } catch (_error) { /* The port is already retired. */ }
  }

  async function requestManagedInternal(payload) {
    if (managedBootstrapRuntime && ['update.status', 'update.confirm'].includes(payload?.method)) {
      payload = { ...payload, params: { ...payload.params,
        bootstrapRevision: String(globalThis.__CODEX_OVERLEAF_BOOTSTRAP_REVISION__ || '') } };
    }
    if (managedBootstrapRuntime && (payload?.method === 'update.apply'
      || (payload?.method === 'update.rollback' && payload?.params?.reasonCode === 'update_user_rollback'))) {
      const gate = await verifyManagedUpdateSafety(undefined, { requireHealthTab: payload.method === 'update.apply' });
      if (!gate.ok) {
        return gate;
      }
      managedUpdateExecutionLocked = true;
      try {
        const result = await sendNativeRequest(payload, null, { skipCompatibility: true });
        if (!result?.ok) {
          managedUpdateExecutionLocked = false;
        }
        return result;
      } catch (error) {
        managedUpdateExecutionLocked = false;
        throw error;
      }
    }
    const response = await sendNativeRequest(payload, null, { skipCompatibility: true });
    if (payload?.method === 'update.confirm') {
      globalThis.CodexOverleafBootstrapMigration.observeConfirmation(payload.params, response);
    }
    return response;
  }

  async function verifyManagedUpdateSafety(migrationOwner, { requireHealthTab = false } = {}) {
    const tabs = await chrome.tabs.query({ url: MANAGED_OVERLEAF_MATCHES }).catch(() => null);
    const editorTabs = (Array.isArray(tabs) ? tabs : []).filter(tab => (
      isManagedEditorTab(tab) && !tab.discarded && tab.status !== 'unloaded'
    ));
    const probes = await Promise.all(editorTabs.map(async tab => {
      const result = await probeManagedUpdateTab(tab.id);
      return migrationOwner && result?.blockers?.includes('tab_probe_unavailable')
        ? migrationSafety.probe(tab, migrationOwner) : result;
    }));
    // An unknown inventory cannot establish an idle safe point, even when Native is idle.
    if (!Array.isArray(tabs)) probes.push({ idle: false, blockers: ['tab_inventory_unavailable'] });
    // Apply also needs a loaded Overleaf page, project list included, for the
    // post-reload health check.
    else if (requireHealthTab && !tabs.some(tab => Number.isInteger(tab?.id) && !tab.discarded && tab.status !== 'unloaded')) {
      probes.push({ idle: false, blockers: ['overleaf_tab_required'] });
    }
    const nativeGate = await sendNativeRequest({
      id: crypto.randomUUID(),
      method: 'update.canApply',
      params: {}
    }, null, { skipCompatibility: true }).catch(error => ({
      ok: false,
      error: {
        code: error?.code || 'native_connection_failed',
        message: getErrorMessage(error, 'Native Host update safety check failed.')
      }
    }));
    if (migrationOwner) {
      const after = await chrome.tabs.query({ url: MANAGED_OVERLEAF_MATCHES }).catch(() => null);
      const inventory = values => JSON.stringify((values || []).map(tab => [tab.id, tab.url, tab.discarded, tab.status]).sort());
      if (!after || inventory(after) !== inventory(tabs)) probes.push({ idle: false, blockers: ['tab_probe_unavailable'] });
      else if (!await migrationSafety.revalidate(editorTabs, migrationOwner)) probes.push({ idle: false, blockers: ['tab_probe_unavailable'] });
    }
    const pendingState = globalThis.CodexOverleafNativeBridge?.getPendingState?.() || {};
    const backgroundBlockers = Number(pendingState.executionRequests || 0) > 0
      || Array.from(ownerBindings.values()).some(binding => binding.browserOnly)
      ? ['background_execution_pending']
      : [];
    const blockers = [
      ...backgroundBlockers,
      ...(globalThis.CodexOverleafUpdateStatus?.collectBlockers(probes, nativeGate) || ['busy'])
    ];
    if (!blockers.length) {
      return { ok: true };
    }
    return {
      ok: false,
      error: {
        code: 'update_not_idle',
        message: 'The update paused because Overleaf or the Native Host became busy. It will retry at the next safe point.',
        blockers
      }
    };
  }

  async function probeManagedUpdateTab(tabId) {
    if (!Number.isInteger(tabId)) {
      return { idle: false, blockers: ['tab_unavailable'] };
    }
    try {
      const response = await Promise.race([
        chrome.tabs.sendMessage(tabId, { type: 'codex-overleaf/update-idle-probe' }),
        new Promise(resolve => setTimeout(() => resolve({
          idle: false,
          blockers: ['tab_probe_timeout']
        }), 3500))
      ]);
      return typeof response?.idle === 'boolean' ? response
        : { idle: false, blockers: ['tab_probe_unavailable'] };
    } catch (_error) {
      return { idle: false, blockers: ['tab_probe_unavailable'] };
    }
  }

  function isManagedEditorTab(tab) {
    try {
      const url = new URL(tab?.url || '');
      return url.protocol === 'https:' &&
        (['overleaf.com', 'www.overleaf.com', 'cn.overleaf.com'].includes(url.hostname)) &&
        /^\/project\/[^/]+(?:\/|$)/.test(url.pathname);
    } catch (_error) {
      return false;
    }
  }

  function isManagedBootstrapRuntime() {
    if (typeof chrome.runtime?.getManifest !== 'function') {
      return false;
    }
    return chrome.runtime.getManifest().background?.service_worker === 'bootstrap/background.js';
  }

  async function repairManagedUpdatePhaseMetadata(state) {
    const repaired = ManagedUpdateProjection.ensurePhaseMetadata(state, {
      currentVersion: chrome.runtime.getManifest().version
    });
    if (Number(repaired.deadlineAt || 0) === Number(state?.deadlineAt || 0)) {
      return;
    }
    await chrome.storage.local.set({
      [MANAGED_UPDATE_STATE_KEY]: repaired
    });
  }

  async function reconcileManagedUpdateTransaction() {
    const migration = await globalThis.CodexOverleafBootstrapMigration.ready();
    if (!migration.continueInitialization) return;
    await globalThis.__CODEX_OVERLEAF_BOOTSTRAP_READY__;
    const coordinator = globalThis.CodexOverleafUpdateCoordinator;
    const recoveryOwner = await coordinator?.captureRecoveryOwner?.();
    const response = await sendNativeRequest({
      id: crypto.randomUUID(),
      method: 'update.status',
      params: {}
    }, null, { skipCompatibility: true }).catch(() => null);
    if (!response?.ok) {
      return;
    }

    const transaction = response.result?.transaction || null;
    if (transaction?.state === 'superseded') {
      await coordinator?.settleSupersededTransaction?.(response.result, recoveryOwner);
      return;
    }
    if (['committed', 'rolled_back'].includes(transaction?.state)) {
      if (await coordinator?.settleTerminalTransaction?.(response.result, recoveryOwner)) {
        await reloadManagedUpdateTabs();
      }
      return;
    }
    const state = await getManagedUpdateState();
    const reconciled = ManagedUpdateProjection.reconcile(state, transaction, {
      currentVersion: chrome.runtime.getManifest().version
    });
    await setManagedUpdateState(reconciled.state);
    if (reconciled.action === 'retry_install') {
      setTimeout(() => {
        void globalThis.CodexOverleafManagedUpdateExecutor?.installAuthorizedUpdate?.().catch?.(() => {});
      }, 250);
    }
  }

  async function getManagedUpdateState() {
    const stored = await chrome.storage.local.get(MANAGED_UPDATE_STATE_KEY);
    return ManagedUpdateProjection.normalize(stored?.[MANAGED_UPDATE_STATE_KEY] || {
      state: 'idle',
      managed: true,
      currentVersion: chrome.runtime.getManifest().version,
      latestVersion: chrome.runtime.getManifest().version
    }, { currentVersion: chrome.runtime.getManifest().version });
  }

  async function setManagedUpdateState(state) {
    const value = ManagedUpdateProjection.ensurePhaseMetadata(state, {
      currentVersion: chrome.runtime.getManifest().version
    });
    await chrome.storage.local.set({ [MANAGED_UPDATE_STATE_KEY]: value });
    return value;
  }

  async function reloadManagedUpdateTabs() {
    const stored = await chrome.storage.local.get(MANAGED_UPDATE_TABS_KEY);
    const pendingIds = Array.isArray(stored?.[MANAGED_UPDATE_TABS_KEY])
      ? stored[MANAGED_UPDATE_TABS_KEY]
      : [];
    const openTabs = await chrome.tabs.query({ url: MANAGED_OVERLEAF_MATCHES }).catch(() => []);
    const openIds = new Set(openTabs.map(tab => tab.id).filter(Number.isInteger));
    const reloadIds = [...new Set(pendingIds.filter(tabId => Number.isInteger(tabId) && openIds.has(tabId)))];
    await chrome.storage.local.remove(MANAGED_UPDATE_TABS_KEY);
    await Promise.allSettled(reloadIds.map(tabId => chrome.tabs.reload(tabId)));
  }

  function getNativeCompatibilityBlock(request = {}) {
    const evidence = getNativeCompatibilityEvidence(request);
    if (!evidence) {
      if (COMPATIBILITY_REQUIRED_METHODS.has(request.method)) {
        return createNativeUpdateRequiredBlock(request.method, {
          status: 'unknown_native',
          classification: 'incompatible'
        });
      }
      return null;
    }

    const params = request.params || {};
    if (request.method === 'codex.run' && params.focusFilesAreLiteral === true
      && (params.restrictToFocusFiles === true || (Array.isArray(params.focusFiles) && params.focusFiles.length))
      && evidence?.native?.capabilities?.literalProjectPaths !== true) {
      return { ...createNativeUpdateRequiredBlock(request.method, {
        ...evidence, status: 'native_capability_missing', classification: 'incompatible'
      }), message: 'This Native Host does not support literal project paths. Reload the extension after installing the coordinated build.',
      missingCapabilities: ['literalProjectPaths'] };
    }

    if (isNativeMethodAllowedByCompatibility(request.method, evidence)) {
      return null;
    }

    const status = getNativeCompatibilityStatus(evidence);
    return createNativeUpdateRequiredBlock(request.method, evidence, status);
  }

  function isNativeMethodAllowedByCompatibility(method, evidence) {
    if (!CodexOverleafCompatibility || typeof CodexOverleafCompatibility.isNativeMethodAllowed !== 'function') {
      return true;
    }

    if (!COMPATIBILITY_REQUIRED_METHODS.has(method) && !RECOVERABLE_COMPATIBILITY_METHODS.has(method)) {
      return CodexOverleafCompatibility.isNativeMethodAllowed(method, evidence);
    }

    return CodexOverleafCompatibility.isNativeMethodAllowed(method, evidence);
  }

  function getNativeCompatibilityEvidence(request = {}) {
    const params = request.params;
    if (!params || typeof params !== 'object') {
      return null;
    }
    return params.nativeCompatibility || params.compatibilityStatus || params.compatibility || null;
  }

  function getNativeCompatibilityStatus(evidence) {
    if (typeof evidence === 'string') {
      return evidence;
    }
    return evidence?.status || evidence?.classification || 'native_missing';
  }

  function getNativeCompatibilityClassification(evidence) {
    if (typeof evidence === 'string') {
      return isNativeCompatibilityClassification(evidence)
        ? evidence
        : evidence === 'ok'
          ? 'compatible'
          : 'incompatible';
    }
    if (isNativeCompatibilityClassification(evidence?.classification)) {
      return evidence.classification;
    }
    if (isNativeCompatibilityClassification(evidence?.status)) {
      return evidence.status;
    }
    return evidence?.status === 'ok' ? 'compatible' : 'incompatible';
  }

  function isNativeCompatibilityClassification(status) {
    return status === 'compatible' || status === 'update-available' || status === 'incompatible';
  }

  function createNativeUpdateRequiredBlock(method, evidence = {}, status = getNativeCompatibilityStatus(evidence)) {
    const classification = getNativeCompatibilityClassification(evidence);
    const requiredVersion = getNativeRequiredVersion(evidence);
    const recommendedVersion = getNativeRecommendedVersion(evidence);
    const updateCommand = getNativeUpdateCommand(evidence);
    const currentNativeVersion = getCurrentNativeVersion(evidence);
    return {
      code: 'native_update_required',
      message: formatNativeCompatibilityBlockMessage(status, requiredVersion, recommendedVersion),
      method,
      status,
      classification,
      updateCommand,
      installCommand: updateCommand,
      currentNativeVersion,
      requiredVersion,
      recommendedVersion,
      releaseUrl: evidence?.releaseUrl || CodexOverleafCompatibility?.buildReleaseUrl?.(recommendedVersion)
    };
  }

  function getNativeRequiredVersion(evidence = {}) {
    return evidence.requiredVersion ||
      evidence.minimumNativeVersion ||
      CodexOverleafCompatibility?.MIN_COMPATIBLE_NATIVE_VERSION ||
      '1.0.0';
  }

  function getNativeRecommendedVersion(evidence = {}) {
    return evidence.recommendedVersion ||
      CodexOverleafCompatibility?.BUILD_TARGET_VERSION ||
      getNativeRequiredVersion(evidence);
  }

  function getCurrentNativeVersion(evidence = {}) {
    return evidence.currentNativeVersion ||
      evidence.nativeVersion ||
      evidence.native?.version;
  }

  function getNativeUpdateCommand(evidence = {}) {
    const command = CodexOverleafCompatibility?.buildInstallCommand?.(
      getNativeRecommendedVersion(evidence),
      evidence.native?.platform || evidence.platform,
      getCurrentExtensionId(),
      extensionInstallIdentity
    );
    if (command) {
      return command;
    }
    return managedBootstrapRuntime ? '' : evidence.updateCommand || evidence.installCommand;
  }

  function getCurrentExtensionId() {
    return typeof chrome === 'object' && chrome?.runtime?.id
      ? chrome.runtime.id
      : '';
  }

  function sanitizeNativeRequest(request) {
    if (!request?.params || typeof request.params !== 'object') {
      return request;
    }
    const { nativeCompatibility, compatibilityStatus, compatibility, ...params } = request.params;
    if (!nativeCompatibility && !compatibilityStatus && !compatibility) {
      return request;
    }
    return {
      ...request,
      params
    };
  }

  function formatNativeCompatibilityBlockMessage(status, requiredVersion, recommendedVersion = requiredVersion) {
    switch (status) {
      case 'extension_too_old':
        return 'Extension update required before this request can run. Update the Chrome extension and try again.';
      case 'protocol_unsupported':
        return 'Native host protocol mismatch. Update the extension and native host together, then try again.';
      case 'native_unhealthy':
        return 'Native host responded, but the local Codex environment is not healthy enough to run this request.';
      case 'native_missing':
        return 'Native host is not connected. Install the local native host, reload the extension, and try again.';
      default:
        if (recommendedVersion && recommendedVersion !== requiredVersion) {
          return `This operation requires native host v${requiredVersion} or later. The recommended update target is v${recommendedVersion}. Run the update command to upgrade.`;
        }
        return `This operation requires native host v${requiredVersion} or later. Run the update command to upgrade.`;
    }
  }

  function sendNativeCancel(payload) {
    const nativePort = ensurePort();
    const identity = NativeRequestIdentity.resolve(payload?.id, () => crypto.randomUUID());
    if (!identity.ok) {
      const error = new Error(identity.error.message);
      error.code = identity.error.code;
      error.details = identity.error.details;
      throw error;
    }
    const id = identity.id;
    const request = sanitizeNativeRequest({ ...payload, id });
    try {
      nativePort.postMessage(request);
    } catch (error) {
      handleNativeConnectionFailure(
        nativePort,
        getErrorMessage(error, 'Native host connection failed.')
      );
      throw error;
    }
    return id;
  }

  function postNativeRequest(pendingRequest) {
    const nativePort = ensurePort();
    pendingRequest.nativePort = nativePort;
    nativePort.postMessage(pendingRequest.request);
  }

  function ensurePort() {
    if (port) {
      return port;
    }

    const nativePort = chrome.runtime.connectNative(HOST_NAME);
    port = nativePort;
    nativePort.onMessage.addListener(message => {
      if (nativePort !== port) {
        return;
      }

      const id = message?.id;
      if (!pending.has(id)) {
        if (message?.ok === false && isMissingNativeRequestId(id)) {
          resolveUnmatchedNativeError(message);
        }
        return;
      }
      const pendingRequest = pending.get(id);
      if (message?.event) {
        const { sequence, write } = appendRunJournalEvent(id, message.event);
        Promise.resolve(write).catch(() => {}).then(() => {
          pendingRequest.eventForwarded = (
            forwardNativeEvent(pendingRequest.tabId, id, message.event, sequence) ||
            pendingRequest.eventForwarded
          );
        });
        return;
      }
      if (pendingRequest.method === 'bridge.ping') {
        ownerBoundForcePort = message?.ok === true && message.result?.capabilities?.ownerBoundForceRelease === true
          ? nativePort : null;
      }
      pendingRequest.finalResponseReceived = true;
      clearTimeout(pendingRequest.deadlineTimer);
      pending.delete(id);
      journalDeadline(finalizeRunJournal(id, message)).catch(() => false).then(() => {
        if (runJournals.get(id)?.final?.answerTruncated) message.answerTruncated = true;
        pendingRequest.resolve(message);
      });
    });
    nativePort.onDisconnect.addListener(() => {
      if (nativePort !== port) {
        return;
      }

      const error = chrome.runtime.lastError?.message || 'Native host disconnected';
      handlePortDisconnect(error);
    });

    return port;
  }

  function handlePortDisconnect(errorMessage) {
    handleNativeConnectionFailure(port, errorMessage);
  }

  function handleNativeConnectionFailure(failedPort, errorMessage) {
    if (!failedPort || port === failedPort) {
      port = null;
    }

    const interruptedRequests = Array.from(pending.entries()).filter(([_pendingId, pendingRequest]) => {
      return !failedPort || pendingRequest.nativePort === failedPort;
    });
    for (const [pendingId, pendingRequest] of interruptedRequests) {
      if (!pending.has(pendingId)) {
        continue;
      }

      if (canRetryNativeRequest(pendingRequest)) {
        retryNativeRequest(pendingId, pendingRequest);
        continue;
      }

      rejectInterruptedNativeRequest(pendingId, pendingRequest, errorMessage);
    }
  }

  function retryNativeRequest(pendingId, pendingRequest) {
    pendingRequest.retryCount += 1;
    try {
      postNativeRequest(pendingRequest);
    } catch (error) {
      handleNativePostFailure(pendingId, pendingRequest, error);
    }
  }

  function handleNativePostFailure(pendingId, pendingRequest, error) {
    handleNativeConnectionFailure(
      pendingRequest.nativePort || port,
      getErrorMessage(error, 'Native host connection failed.')
    );
  }

  function rejectInterruptedNativeRequest(pendingId, pendingRequest, errorMessage) {
    pending.delete(pendingId);
    clearTimeout(pendingRequest.deadlineTimer);
    finalizeRunJournal(pendingId, {
      ok: false,
      error: {
        code: 'native_execution_interrupted',
        message: errorMessage || 'Native host disconnected'
      }
    }).catch(() => {});
    if (pendingRequest.retryClass === 'no_silent_retry') {
      pendingRequest.reject(createNativeRequestError(
        'native_execution_interrupted',
        'Native host disconnected while an execution request was running. The request was not retried to avoid repeating side effects.'
      ));
      return;
    }

    pendingRequest.reject(createNativeRequestError(
      'native_connection_failed',
      errorMessage || 'Native host disconnected'
    ));
  }

  function canRetryNativeRequest(pendingRequest) {
    if (pendingRequest.retryCount >= 1 || pendingRequest.finalResponseReceived) {
      return false;
    }

    return (
      pendingRequest.retryClass === 'safe_read_retry' ||
      pendingRequest.retryClass === 'safe_sync_retry'
    );
  }

  function resolveUnmatchedNativeError(message) {
    if (pending.size === 1) {
      const [pendingId, pendingRequest] = pending.entries().next().value;
      pendingRequest.finalResponseReceived = true;
      clearTimeout(pendingRequest.deadlineTimer);
      pendingRequest.resolve({
        ...message,
        id: pendingId
      });
      pending.delete(pendingId);
      return;
    }

    const ambiguousRequests = Array.from(pending.entries());
    if (ambiguousRequests.length > 0) {
      handlePortDisconnect(getUnmatchedNativeErrorMessage(message));
    }
  }

  function getUnmatchedNativeErrorMessage(message) {
    return getErrorMessage(
      message?.error || message,
      'Native host returned an error without a request id while multiple requests were pending.'
    );
  }

  function isMissingNativeRequestId(id) {
    return id === undefined || id === null || id === '';
  }

  function createNativeRequestError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function toUserFacingNativeError(error) {
    return {
      code: error?.code || 'native_connection_failed',
      message: getErrorMessage(error, 'Native host request failed.')
    };
  }

  function getErrorMessage(error, fallback) {
    const message = String(error?.message || fallback);
    return message.split('\n')[0] || fallback;
  }

  function isAllowedOverleafSender(sender) {
    if (!sender?.tab) {
      const extensionUrl = chrome.runtime.getURL('');
      const senderUrl = sender?.url || '';
      return sender?.id === chrome.runtime.id && senderUrl.startsWith(extensionUrl);
    }

    const senderUrl = sender.tab?.url || '';
    try {
      const url = new URL(senderUrl);
      return url.protocol === 'https:' && (
        ['overleaf.com', 'www.overleaf.com', 'cn.overleaf.com'].includes(url.hostname)
      );
    } catch (_error) {
      return false;
    }
  }

  function isAllowedAgentBrandSender(sender) {
    if (!sender || sender.id !== chrome.runtime.id || typeof sender.tab?.id !== 'number') {
      return false;
    }
    if (sender.frameId !== undefined && sender.frameId !== 0) {
      return false;
    }
    const senderUrl = sender.url || sender.tab.url || '';
    try {
      const url = new URL(senderUrl);
      return url.protocol === 'https:'
        && ['overleaf.com', 'www.overleaf.com', 'cn.overleaf.com'].includes(url.hostname)
        && (url.pathname === '/project' || url.pathname.startsWith('/project/'));
    } catch (_error) {
      return false;
    }
  }

  const tabBrandGenerations = new Map();
  let antigravityToolbarImageDataPromise = null;

  async function loadAntigravityToolbarImageData() {
    if (antigravityToolbarImageDataPromise) {
      return antigravityToolbarImageDataPromise;
    }
    const toolbarIcons = globalThis.CodexOverleafAgentBrand?.BRANDS?.antigravity?.toolbarIcons;
    if (!toolbarIcons || typeof fetch !== 'function'
      || typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
      return null;
    }
    const pendingDecode = (async () => {
      const imageData = {};
      for (const sizeKey of Object.keys(toolbarIcons)) {
        const size = Number(sizeKey);
        if (!Number.isInteger(size) || size <= 0) continue;
        const response = await fetch(toolbarIcons[sizeKey]);
        const blob = await response.blob();
        const bitmap = await createImageBitmap(blob);
        try {
          const canvas = new OffscreenCanvas(size, size);
          const ctx = canvas.getContext('2d');
          if (!ctx) return null;
          ctx.drawImage(bitmap, 0, 0, size, size);
          imageData[size] = ctx.getImageData(0, 0, size, size);
        } finally {
          bitmap.close?.();
        }
      }
      return Object.keys(imageData).length ? imageData : null;
    })().catch(() => {
      antigravityToolbarImageDataPromise = null;
      return null;
    });
    antigravityToolbarImageDataPromise = pendingDecode;
    return pendingDecode;
  }

  async function applyTabAgentBrand(tabId, brand) {
    if (typeof tabId !== 'number' || !chrome.action) {
      return;
    }
    const generation = (tabBrandGenerations.get(tabId) || 0) + 1;
    tabBrandGenerations.set(tabId, generation);
    try {
      const manifestAction = chrome.runtime.getManifest?.()?.action || {};
      const defaultTitle = manifestAction.default_title || 'Codex Overleaf Link';
      const manifestIcon = manifestAction.default_icon || {
        16: 'assets/icons/icon16.png',
        32: 'assets/icons/icon32.png',
        48: 'assets/icons/icon48.png',
        128: 'assets/icons/icon128.png'
      };
      // setIcon resolves relative paths against the worker script, which a
      // managed install loads from a subdirectory; anchor them at the root.
      const defaultIcon = typeof manifestIcon === 'string'
        ? '/' + manifestIcon.replace(/^\/+/, '')
        : Object.fromEntries(Object.entries(manifestIcon).map(([size, iconPath]) => [size, '/' + String(iconPath).replace(/^\/+/, '')]));
      if (brand === 'antigravity') {
        const imageData = await loadAntigravityToolbarImageData();
        if (tabBrandGenerations.get(tabId) !== generation) return;
        if (imageData && typeof chrome.action.setIcon === 'function') {
          await Promise.resolve(chrome.action.setIcon({ tabId, imageData })).catch(() => {});
        }
        if (typeof chrome.action.setTitle === 'function') {
          await Promise.resolve(chrome.action.setTitle({ tabId, title: `${defaultTitle} · Antigravity` })).catch(() => {});
        }
        return;
      }
      if (typeof chrome.action.setIcon === 'function') {
        await Promise.resolve(chrome.action.setIcon({ tabId, path: defaultIcon })).catch(() => {});
      }
      if (typeof chrome.action.setTitle === 'function') {
        await Promise.resolve(chrome.action.setTitle({ tabId, title: defaultTitle })).catch(() => {});
      }
    } catch (_error) {
      // Toolbar icon/title branding is cosmetic and must fail silently.
    }
  }

  function forwardNativeEvent(tabId, id, event, journalSeq = 0) {
    if (typeof tabId !== 'number') {
      return false;
    }

    chrome.tabs.sendMessage(tabId, {
      type: 'codex-overleaf/native-event',
      id,
      event,
      journalSeq
    }, () => {
      void chrome.runtime.lastError;
    });
    return true;
  }

  function createRunJournal(id, pendingRequest) {
    const params = pendingRequest.request?.params || {};
    const journal = {
      requestId: id,
      accountScopeId: String(params.accountScopeId || ''),
      projectKey: String(params.projectId || params.project?.projectId || ''),
      clientRunId: String(params.clientRunId || ''),
      sessionId: String(params.clientSessionId || ''),
      task: sanitizeJournalString(params.task).slice(0, 12000),
      ...(params.operation === 'compact' ? { operation: 'compact' } : {}),
      threadId: String(params.threadId || '').slice(0, 160),
      mode: String(params.mode || ''),
      model: String(params.model || ''),
      ownerTabId: pendingRequest.tabId,
      ownerDocumentId: pendingRequest.documentId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      terminal: false,
      ownerLost: false,
      nextSequence: 1,
      events: []
    };
    // Only a failed, retryable RPC from this document and logical turn can
    // authenticate a predecessor. Never take predecessor IDs from the page.
    const previous = Array.from(runJournals.values()).findLast(entry =>
      entry.terminal && !entry.ownerLost && entry.final?.ok === false
      && ['thread_resume_failed', 'mirror_stale', 'document_identity_mismatch'].includes(entry.final.code)
      && Number.isInteger(journal.ownerTabId) && entry.ownerTabId === journal.ownerTabId
      && ['accountScopeId', 'projectKey', 'sessionId', 'clientRunId', 'ownerDocumentId']
        .every(key => journal[key] && entry[key] === journal[key]));
    if (previous) {
      journal.supersedes = [...(previous.supersedes || []), previous.requestId].slice(-2);
      if (previous.final.code === 'thread_resume_failed') journal.failedThreadId = previous.threadId;
    }
    invalidateJournalLoad(id);
    runJournals.set(id, journal);
    pruneInMemoryRunJournals();
    queueJournalWrite(id).then(() => {
      if (previous) return removeRunJournal(previous.requestId);
    }).catch(() => {});
  }

  function appendRunJournalEvent(id, event) {
    const journal = runJournals.get(id);
    if (!journal) {
      return { sequence: 0, write: Promise.resolve() };
    }
    const sequence = journal.nextSequence++;
    const item = event?.detail?.params?.item;
    if (item?.type === 'agentMessage' && item.phase === 'final_answer' && item.text?.length > RUN_JOURNAL_TEXT_LIMIT) {
      journal.streamTruncated = true;
    }
    journal.events.push({ sequence, event: sanitizeJournalValue(event) });
    journal.updatedAt = new Date().toISOString();
    trimRunJournal(journal);
    return { sequence, write: queueJournalWrite(id) };
  }

  function finalizeRunJournal(id, response) {
    const journal = runJournals.get(id);
    if (!journal) {
      return Promise.resolve();
    }
    journal.terminal = true;
    journal.updatedAt = new Date().toISOString();
    const answer = response?.ok && (response.result?.assistantMessage || journal.events.findLast(({ event }) =>
      event?.detail?.method === 'item/completed' && event.detail.params?.item?.type === 'agentMessage'
      && event.detail.params.item.phase === 'final_answer')?.event.detail.params.item.text);
    const text = typeof answer === 'string' ? sanitizeJournalString(answer, Infinity) : '';
    const truncated = text.length > RUN_JOURNAL_TEXT_LIMIT || (!response?.result?.assistantMessage && journal.streamTruncated);
    journal.final = {
      ok: response?.ok === true,
      code: String(response?.error?.code || ''),
      status: String(response?.result?.status || ''),
      // A terminal reply can be the only delivery of the final answer.
      threadId: String(response?.result?.threadId || '').slice(0, 160),
      ...(text ? { assistantMessage: truncated ? text.slice(0, RUN_JOURNAL_TEXT_LIMIT - 1) + '…' : text } : {}),
      ...(truncated ? { answerTruncated: true } : {})
    };
    trimRunJournal(journal);
    return queueJournalWrite(id);
  }

  function trimRunJournal(journal) {
    if (journal.events.length > RUN_JOURNAL_MAX_EVENTS) {
      journal.events.splice(0, journal.events.length - RUN_JOURNAL_MAX_EVENTS);
    }
    while (journal.events.length && JSON.stringify(journal).length * 2 > RUN_JOURNAL_MAX_BYTES) {
      journal.events.shift();
    }
  }

  function sanitizeJournalValue(value, depth = 0) {
    if (typeof value === 'string') {
      return sanitizeJournalString(value);
    }
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    if (depth > 10) {
      return '[nested value omitted]';
    }
    if (Array.isArray(value)) {
      return value.slice(0, 200).map(item => sanitizeJournalValue(item, depth + 1));
    }
    if (typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).slice(0, 200).map(([key, item]) => [
        sanitizeJournalString(key).slice(0, 160),
        sanitizeJournalValue(item, depth + 1)
      ]));
    }
    return String(value);
  }

  function sanitizeJournalString(value, limit = RUN_JOURNAL_TEXT_LIMIT) {
    // Journal replay is conversation recovery. Credential configuration is not
    // copied by createRunJournal; quoted values in model events stay intact.
    return String(value || '')
      .replace(/(?:file:\/\/)?\/(?:Users|home|private|var|opt|Library)\/[^\s"'<>]+/g, '[local path]')
      .slice(0, limit);
  }

  function queueJournalWrite(id) {
    const storage = chrome.storage?.session;
    if (!storage || !runJournals.has(id)) {
      return Promise.resolve();
    }
    const journal = runJournals.get(id);
    const snapshot = JSON.parse(JSON.stringify(journal));
    return queueJournalStorage(id, () => runJournals.get(id) === journal
      ? storage.set({ [RUN_JOURNAL_PREFIX + id]: snapshot }) : undefined);
  }

  function queueJournalStorage(id, operation) {
    const previous = journalWrites.get(id) || Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    journalWrites.set(id, next);
    return next.finally(() => {
      if (journalWrites.get(id) === next) {
        journalWrites.delete(id);
      }
    });
  }

  function invalidateJournalLoad(id) {
    const load = journalLoads.get(id);
    if (load) load.cancelled = true;
    journalLoads.delete(id);
  }

  function journalMatchesBinding(journal, binding) {
    return journal?.requestId === binding.requestId && Boolean(binding.projectKey)
      && journal.projectKey === binding.projectKey
      && (!journal.accountScopeId || !binding.accountScopeId || journal.accountScopeId === binding.accountScopeId)
      && (!Number.isInteger(journal.ownerTabId) || journal.ownerTabId === binding.tabId)
      && (!journal.ownerDocumentId || journal.ownerDocumentId === binding.documentId)
      && (!binding.clientRunId || journal.clientRunId === binding.clientRunId)
      && (!binding.sessionId || journal.sessionId === binding.sessionId);
  }

  function hasRunOwner(binding) {
    return Array.from(ownerBindings.values()).some(owner => owner.requestId === binding.requestId
      && owner.projectKey === binding.projectKey && owner.tabId === binding.tabId
      && owner.documentId === binding.documentId && owner.clientRunId === binding.clientRunId
      && owner.sessionId === binding.sessionId);
  }

  async function restoreRunJournal(binding) {
    const id = binding.requestId;
    if (runJournals.has(id)) {
      const journal = runJournals.get(id);
      return journalMatchesBinding(journal, binding) ? journal : null;
    }
    if (!chrome.storage?.session || !binding.projectKey) return null;
    let load = journalLoads.get(id);
    if (!load) {
      load = { cancelled: false };
      load.promise = (async () => {
        await (journalWrites.get(id) || Promise.resolve()).catch(() => {});
        if (load.cancelled) return null;
        const values = await journalDeadline(chrome.storage.session.get(RUN_JOURNAL_PREFIX + id));
        const stored = values?.[RUN_JOURNAL_PREFIX + id];
        if (load.cancelled || !journalMatchesBinding(stored, binding) || !Array.isArray(stored.events)) return null;
        const journal = runJournals.get(id) || stored;
        trimRunJournal(journal);
        runJournals.set(id, journal);
        return journal;
      })().finally(() => {
        if (journalLoads.get(id) === load) journalLoads.delete(id);
      });
      journalLoads.set(id, load);
    }
    const journal = await load.promise;
    return journalMatchesBinding(journal, binding) ? journal : null;
  }

  function removeRunJournal(id) {
    invalidateJournalLoad(id);
    runJournals.delete(id);
    // Retain the chain until removal completes; old queued writes cannot follow it.
    return queueJournalStorage(id, () => !runJournals.has(id)
      ? chrome.storage?.session?.remove?.(RUN_JOURNAL_PREFIX + id) : undefined);
  }

  async function journalDeadline(operation) {
    let timer;
    try {
      return await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Journal operation timed out.')), 1500);
      })]);
    } finally { clearTimeout(timer); }
  }

  async function listRunJournals(projectKey, accountScopeId) {
    if (!projectKey || !accountScopeId) return { journals: [] };
    await Promise.allSettled(Array.from(journalLoads.values(), load => load.promise));
    await Promise.allSettled(Array.from(journalWrites.values()));
    const storage = chrome.storage?.session;
    if (!storage) {
      return { journals: [] };
    }
    const values = await storage.get(null);
    const owners = Array.from(ownerBindings.values())
      .filter(owner => owner.projectKey === projectKey && owner.accountScopeId === accountScopeId)
      .map(({ sessionId, clientRunId }) => ({ sessionId, clientRunId }));
    const entries = Object.entries(values || {})
      .filter(([key, value]) => key.startsWith(RUN_JOURNAL_PREFIX)
        && value?.projectKey === projectKey && value.accountScopeId === accountScopeId
        && (value?.terminal || value?.ownerLost)
        && !owners.some(owner => owner.sessionId === value.sessionId && owner.clientRunId === value.clientRunId))
      .sort((a, b) => Number(Boolean(b[1].ownerLost)) - Number(Boolean(a[1].ownerLost))
        || String(a[1]?.createdAt || '').localeCompare(String(b[1]?.createdAt || '')));
    // Bound only released journals. Never gate a submission on inventory
    // or remove a live owner's evidence to make room for another turn.
    const released = entries.filter(([, row]) => row.ownerLost);
    const excess = released.slice(0, Math.max(0, released.length - RUN_JOURNAL_LIMIT));
    for (const [key] of excess) removeRunJournal(key.slice(RUN_JOURNAL_PREFIX.length)).catch(() => {});
    const retained = entries.slice(excess.length, excess.length + RUN_JOURNAL_LIMIT);
    return { owners, journals: retained.map(([, value]) => value), evicted: excess.length };
  }

  // Browser-only retries outlive their original Native journal. Protect only
  // a live port whose request/project/session/run matches the queried record.
  async function knownRunJournals(requestIds, owners = []) {
    await Promise.allSettled(Array.from(journalLoads.values(), load => load.promise));
    await Promise.allSettled(Array.from(journalWrites.values()));
    const storage = chrome.storage?.session;
    if (!storage) throw new Error('Run journal storage is unavailable.');
    const values = requestIds.length ? await storage.get(requestIds.map(id => RUN_JOURNAL_PREFIX + id)) : {};
    // A persisted startup snapshot may lag behind its owner's Native dispatch.
    // Keep that same project/session/run alive through the request-id transition.
    const matches = (candidate, binding) => (!candidate?.accountScopeId || candidate.accountScopeId === binding?.accountScopeId)
      && (candidate?.preDispatch === true
      ? ['projectKey', 'clientRunId', 'sessionId'] : ['requestId', 'projectKey', 'clientRunId', 'sessionId'])
      .every(key => Boolean(candidate?.[key]) && candidate[key] === binding?.[key]);
    const known = requestIds.filter(id => owners.some(candidate => {
      if (candidate?.requestId !== id) return false;
      // Keep the scoped journal known through reconnect grace and the
      // ownerLost write. The fresh document's startup recheck can then replay it.
      const journal = values?.[RUN_JOURNAL_PREFIX + id];
      return (candidate.accountScopeId && journal?.accountScopeId === candidate.accountScopeId
        && (journal.ownerLost || ownerCancelTimers.has(id)) && matches(candidate, journal))
        || Array.from(ownerBindings.values()).some(binding => matches(candidate, binding));
    }));
    const missing = owners.filter(candidate => requestIds.includes(candidate?.requestId) && !known.includes(candidate.requestId));
    if (!missing.length) return { known, ownersChecked: true, preDispatchChecked: true };
    // A worker restart drops ports before hidden pages can process reconnect
    // timers. The page's existing health receiver can still report its binding.
    const unknown = () => ({ known, ownersChecked: false, preDispatchChecked: false, retryAfterMs: 1000 });
    const tabs = await chrome.tabs.query({ url: MANAGED_OVERLEAF_MATCHES }).catch(() => null);
    if (!Array.isArray(tabs)) return unknown();
    const projects = new Set(missing.map(candidate => candidate.projectKey));
    const relevant = tabs.filter(tab => isManagedEditorTab(tab) && !tab.discarded && tab.status !== 'unloaded'
      && projects.has(new URL(tab.url).pathname.split('/')[2]));
    const responses = await Promise.all(relevant.map(async tab => {
      let timer;
      try {
        return await Promise.race([
          chrome.tabs.sendMessage(tab.id, { type: 'codex-overleaf/runtime-health-probe' }, { frameId: 0 }),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 1500); })
        ]);
      } catch (_error) { return null; }
      finally { clearTimeout(timer); }
    }));
    const needsStartupInventory = missing.some(candidate => candidate.preDispatch === true);
    if (responses.some(response => response?.ok !== true || ![1, 2].includes(response.runOwnerProtocol)
      || (needsStartupInventory && response.runOwnerProtocol !== 2) || !Array.isArray(response.runOwners))) return unknown();
    for (const candidate of missing) {
      if (responses.some(response => response.runOwners.some(binding => matches(candidate, binding)))
        || Array.from(ownerBindings.values()).some(binding => matches(candidate, binding))) known.push(candidate.requestId);
    }
    return { known, ownersChecked: true, preDispatchChecked: true };
  }

  function pruneInMemoryRunJournals() {
    if (runJournals.size <= RUN_JOURNAL_LIMIT) {
      return;
    }
    const oldest = Array.from(runJournals.values())
      .filter(journal => !journal.ownerLost && !journal.pendingRecovery && journal.terminal
        && !ownerCancelTimers.has(journal.requestId)
        && !Array.from(ownerBindings.values()).some(binding => journalMatchesBinding(journal, binding)))
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
      .slice(0, runJournals.size - RUN_JOURNAL_LIMIT);
    for (const journal of oldest) {
      removeRunJournal(journal.requestId).catch(() => {});
    }
  }

  async function acknowledgeRunJournal(id) {
    if (!id) {
      return;
    }
    await removeRunJournal(id);
  }

  async function interruptOwnerlessRun(binding, { pendingRecovery = false } = {}) {
    if (hasRunOwner(binding)) {
      return;
    }
    if (!pendingRecovery && !binding.leftProject) notifyRunOwnerChange(binding).catch(() => {});
    if (binding.browserOnly) return;
    const journal = await restoreRunJournal(binding).catch(() => null);
    if (hasRunOwner(binding)) return;
    if (journal && runJournals.get(binding.requestId) !== journal) return;
    if (journal) {
      journal.ownerLost = true;
      journal.ownerLostAt = binding.disconnectedAt || Date.now();
      if (pendingRecovery) journal.pendingRecovery = true;
      journal.updatedAt = new Date().toISOString();
      if (pendingRecovery) {
        if (!journal.terminal || !chrome.storage?.session) return false;
        // One fallback snapshot also saves the pending marker. Confirm the
        // actual reload projection before promising recovery to this owner.
        await queueJournalWrite(binding.requestId);
        const { journals, evicted } = await listRunJournals(journal.projectKey, journal.accountScopeId);
        const saved = journals.find(row => journalMatchesBinding(row, binding));
        return { evicted, ok: Boolean(saved?.terminal && saved.pendingRecovery && saved.ownerLost
          && saved.final?.ok === journal.final?.ok && saved.final?.assistantMessage === journal.final?.assistantMessage
          && JSON.stringify(saved.supersedes) === JSON.stringify(journal.supersedes)) };
      }
      await queueJournalWrite(binding.requestId).catch(() => {});
    }
    // A failed history save relinquishes ownership for reload only. It does
    // not imply that the tab closed or give permission to cancel Native.
    if (pendingRecovery || hasRunOwner(binding)) return;
    if (journal && runJournals.get(binding.requestId) !== journal) return;
    try {
      if (!pending.has(binding.requestId) || !journalMatchesBinding(journal, binding)) return;
      sendNativeCancel({
        method: 'codex.cancel',
        params: {
          requestId: binding.requestId,
          projectKey: binding.projectKey || undefined
        }
      });
    } catch (_error) {
      // The original request disconnect path will settle the journal.
    } finally {
      pruneInMemoryRunJournals();
    }
  }
})();

(function loadConsentDrivenUpdateRuntime(root) {
  'use strict';

  try {
    const workerPath = chrome.runtime.getManifest().background?.service_worker || '';
    const runtimePrefix = workerPath.startsWith('bootstrap/') ? 'runtime/' : '';
    if (!root.CodexOverleafUpdateConsent) {
      importScripts(chrome.runtime.getURL(runtimePrefix + 'src/shared/updateConsent.js'));
    }
    if (!root.CodexOverleafUpdateRevocation) {
      importScripts(chrome.runtime.getURL(runtimePrefix + 'src/shared/updateRevocationIntent.js'));
    }
    if (!root.CodexOverleafUpdateCoordinator) {
      importScripts(chrome.runtime.getURL(runtimePrefix + 'src/backgroundUpdateCoordinator.js'));
    }
    root.CodexOverleafUpdateCoordinator?.init?.({
      nativeBridge: root.CodexOverleafNativeBridge
    });
  } catch (error) {
    console.error('Consent-driven updater failed to initialize:', error?.message || String(error));
  }
})(globalThis);
