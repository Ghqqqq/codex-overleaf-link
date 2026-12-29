(function initCodexOverleafUpdateNotice(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shared/managedUpdateProjection'), require('../shared/compatibility'));
  } else {
    root.CodexOverleafModuleRegistry.define('UpdateNotice', ['ManagedUpdateProjection', 'Compatibility'], factory);
  }
})(typeof window !== 'undefined' ? window : globalThis, function updateNoticeFactory(UpdateProjection, Compatibility) {
  'use strict';

  let notice = null;
  let currentView = null;
  let mountedPanel = null;
  let actionInFlight = false;
  let cancellationInFlight = false;
  let actionSequence = 0;
  let viewEpoch = 0;
  let receivedAt = 0;
  let cancellationSettled = false;
  const retiredOperations = new Set();
  let manifestVersion = '';
  let extensionId = '';
  let installIdentity = null;
  let readInstallIdentity;
  let listenerInstalled = false;
  let getLocale = () => '';
  let settingsRoot = null;
  let settingsActionInFlight = false;
  let restartWatchdog = null;
  let manualCommandCopied = false;
  // The panel's branded confirm (showPluginConfirm); window.confirm only when none is injected.
  let confirmDialog = null;
  let lastSeenStorage;
  let lastSeenClaimStarted = false;
  let tabVisibleWait = false;
  // Whether the user can see the panel that holds the notice (mount may inject it).
  let isPanelVisible = () => true;
  // The version change this tab may announce: { version, previous } as read.
  let seenCandidate = null;
  // The version whose notice this tab claimed; a silent record does not count.
  let seenConsumedVersion = '';
  let seenConsumeInFlight = false;
  // Set while the one-time "Updated to vX" notice is waiting to show or showing.
  let updatedVersion = '';
  // First run of this key: only coordinator evidence of this update may show the notice.
  let updateEvidenceVersion = '';
  const ACTIVE_UPDATE_STATES = new Set([...UpdateProjection.activePhases('update_page'), 'rolling_back']);
  const RESTART_WATCHDOG_MS = 30 * 1000;
  const LAST_SEEN_VERSION_KEY = 'codex-overleaf-last-seen-version-v1';
  // The tab whose token is still stored after its own write owns the notice.
  const LAST_SEEN_CLAIM_KEY = 'codex-overleaf-last-seen-claim-v1';
  // Serializes the read-check-write of the stored version across this origin's tabs.
  const LAST_SEEN_LOCK = 'codex-overleaf-last-seen-version-v1';

  function mount(panelLike, options = {}) {
    if (typeof options.getLocale === 'function') {
      getLocale = options.getLocale;
    }
    if (typeof options.confirm === 'function') confirmDialog = options.confirm;
    if (options.storage) lastSeenStorage = options.storage;
    if (typeof options.isPanelVisible === 'function') isPanelVisible = options.isPanelVisible;
    const panel = panelLike?.panelEl || panelLike;
    if (!panel) return;
    if (mountedPanel === panel) {
      bindSettingsControls(panel);
      render();
      return;
    }
    mountedPanel = panel;
    const epoch = ++viewEpoch;
    actionSequence++;
    actionInFlight = settingsActionInFlight = cancellationInFlight = false;
    clearTimeout(restartWatchdog);
    restartWatchdog = null;
    try { extensionId = chrome.runtime.id || ''; } catch (_) { extensionId = ''; }
    try { manifestVersion = chrome.runtime.getManifest?.()?.version || ''; } catch (_) { manifestVersion = ''; }
    installIdentity = null;
    readInstallIdentity = options.getInstallIdentity;
    bindSettingsControls(panel);
    notice?.remove();
    notice = document.createElement('section');
    notice.className = 'codex-update-notice';
    notice.hidden = true;
    notice.setAttribute('aria-label', tx('Stable update', '稳定版更新'));
    const header = panel.querySelector('[data-panel-header]');
    if (typeof header?.insertAdjacentElement === 'function') {
      header.insertAdjacentElement('afterend', notice);
    } else if (typeof header?.after === 'function') {
      header.after(notice);
    } else if (typeof panel.prepend === 'function') {
      panel.prepend(notice);
    } else {
      panel.append?.(notice);
    }
    notice.addEventListener('click', handleClick);

    if (!listenerInstalled) {
      listenerInstalled = true;
      chrome.runtime.onMessage.addListener(message => {
        if (message?.type !== 'codex-overleaf/consent-update-state') return;
        if (olderSnapshot(message.view)) {
          const next = message.view?.state;
          if (currentView?.state?.state === 'applying' && next?.state === 'waiting_for_idle'
            && next.blocker === 'busy' && next.operationId === currentView.state.operationId) {
            verifyIdleFallback(next.operationId);
          }
          return;
        }
        adoptView(message.view);
        render();
      });
    }
    request('codex-overleaf/consent-update-get-state')
      .then(view => {
        if (epoch !== viewEpoch) return;
        adoptView(view);
        render();
      })
      .catch(() => {});
    startLastSeenClaim();
  }

  function runningVersion() {
    return String(Compatibility?.BUILD_TARGET_VERSION || manifestVersion || '').replace(/^v/i, '');
  }

  // Reads the version change once the tab is visible. Reading consumes nothing:
  // the stored version moves on only when the "Updated to" notice is actually
  // in view (tab visible, panel open), or right away when nothing will show.
  function startLastSeenClaim() {
    if (lastSeenClaimStarted || tabHidden()) return;
    lastSeenClaimStarted = true;
    void readLastSeenVersion();
  }

  // True while the tab is hidden; the first visible moment resumes the claim
  // and any notice waiting to be seen.
  function tabHidden() {
    const doc = typeof document !== 'undefined' ? document : null;
    if (doc?.visibilityState !== 'hidden' || typeof doc.addEventListener !== 'function') return false;
    if (!tabVisibleWait) {
      tabVisibleWait = true;
      const onVisible = () => {
        if (doc.visibilityState === 'hidden') return;
        doc.removeEventListener?.('visibilitychange', onVisible);
        tabVisibleWait = false;
        startLastSeenClaim();
        render();
      };
      doc.addEventListener('visibilitychange', onVisible);
    }
    return true;
  }

  function getLastSeenStorage() {
    if (lastSeenStorage) return lastSeenStorage;
    try { return chrome.storage?.local || null; } catch (_) { return null; }
  }

  const storedVersion = stored => String(stored?.[LAST_SEEN_VERSION_KEY] || '').replace(/^v/i, '');

  async function readLastSeenVersion() {
    const storage = getLastSeenStorage();
    const version = runningVersion();
    if (!/^\d+\.\d+\.\d+$/.test(version) || typeof storage?.get !== 'function' || typeof storage.set !== 'function') return;
    let previous;
    let recorded = false;
    try {
      previous = storedVersion(await storage.get(LAST_SEEN_VERSION_KEY));
      if (previous === version) {
        // Another tab recorded this version silently (a first install, or an
        // update from a release without this key) and no tab has announced it:
        // this tab may still claim it once the coordinator proves the update.
        if ((await storage.get(LAST_SEEN_CLAIM_KEY))?.[LAST_SEEN_CLAIM_KEY]?.version === version) return;
        previous = '';
        recorded = true;
      }
    } catch (_) { return; }
    seenCandidate = recorded ? { version, previous, recorded } : { version, previous };
    if (previous) {
      // A downgrade shows nothing; only the stored version moves on.
      if (isNewerStableVersion(version, previous)) showUpdatedOnce(version);
      else void recordLastSeenVersion();
      return;
    }
    // Nothing stored: a first install shows nothing. An update from a release
    // without this key is recognised only by the coordinator's own record.
    updateEvidenceVersion = version;
    if (provesUpdateTo(currentView, version)) showUpdatedOnce(version);
    else if (currentView) void recordLastSeenVersion();
  }

  // Web Locks make each read-check-write atomic across this origin's tabs.
  function withLastSeenLock(work) {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
    return typeof locks?.request === 'function' ? locks.request(LAST_SEEN_LOCK, work) : work();
  }

  // Moves the stored version on silently (a downgrade or a first install) and
  // claims no notice. The first-install candidate stays: if the coordinator
  // later proves an update to this version, the notice can still be claimed.
  async function recordLastSeenVersion() {
    const candidate = seenCandidate;
    const storage = getLastSeenStorage();
    if (!candidate || candidate.recorded || typeof storage?.get !== 'function' || typeof storage.set !== 'function') return;
    if (candidate.previous) seenCandidate = null;
    else candidate.recorded = true;
    try {
      await withLastSeenLock(async () => {
        if (storedVersion(await storage.get(LAST_SEEN_VERSION_KEY)) !== candidate.previous) return;
        await storage.set({ [LAST_SEEN_VERSION_KEY]: candidate.version });
      });
    } catch (_) { /* The next page load reads the version again. */ }
  }

  // Claims the "Updated to vX" notice: moves the stored version to the running
  // one only if it still holds the value this tab read (or a silent first-install
  // record no tab has announced), so exactly one tab shows the notice. Under the
  // lock the tab must still be visible with the panel open. Without Web Locks the
  // token re-read narrows the race; tabs of different Overleaf origins do not
  // share a lock and may each show the notice once. Resolves true when this tab
  // owns the notice, false when another tab does, and null when it must wait.
  async function claimUpdatedNotice() {
    const candidate = seenCandidate;
    const storage = getLastSeenStorage();
    if (!candidate || typeof storage?.get !== 'function' || typeof storage.set !== 'function') return false;
    seenCandidate = null;
    let unseen = false;
    const attempt = async () => {
      const stored = storedVersion(await storage.get(LAST_SEEN_VERSION_KEY));
      const unannounced = !candidate.previous && stored === candidate.version
        && (await storage.get(LAST_SEEN_CLAIM_KEY))?.[LAST_SEEN_CLAIM_KEY]?.version !== candidate.version;
      if (stored !== candidate.previous && !unannounced) return false;
      if (!canSeeNotice()) {
        unseen = true;
        return false;
      }
      const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      await storage.set({ [LAST_SEEN_VERSION_KEY]: candidate.version, [LAST_SEEN_CLAIM_KEY]: { version: candidate.version, token } });
      const claim = (await storage.get(LAST_SEEN_CLAIM_KEY))?.[LAST_SEEN_CLAIM_KEY];
      return claim?.token === token && claim?.version === candidate.version;
    };
    let won = false;
    try {
      won = await withLastSeenLock(attempt) === true;
    } catch (_) { won = false; }
    if (unseen) {
      // The panel closed or the tab hid while this tab waited: claim it later.
      if (!seenCandidate) seenCandidate = candidate;
      return null;
    }
    if (won) seenConsumedVersion = candidate.version;
    return won;
  }

  // The settled notice shows only once this tab owns the version change, which
  // it claims only while the user can see the notice.
  function ownsUpdatedNotice() {
    if (updatedVersion && seenConsumedVersion === updatedVersion) return true;
    if (seenConsumeInFlight || !canSeeNotice()) return false;
    seenConsumeInFlight = true;
    const version = updatedVersion;
    claimUpdatedNotice().then(won => {
      seenConsumeInFlight = false;
      // Another tab already announced this version.
      if (won === false && updatedVersion === version) updatedVersion = '';
      render();
    });
    return false;
  }

  function canSeeNotice() {
    if (tabHidden()) return false;
    try { return isPanelVisible() !== false; } catch (_) { return false; }
  }

  // The panel was opened: a notice that waited for it can show now.
  function panelShown() {
    if (mountedPanel) render();
  }

  function provesUpdateTo(view, version) {
    const state = view?.state || {};
    return Boolean(version) && !state.recoveryPending && !state.cancelRequested
      && ['awaiting_health', 'committed'].includes(state.state) && state.latestVersion === version;
  }

  // "Updated to vX" needs the coordinator's word that the update has settled:
  // never before the first view, during an update, health check or rollback,
  // or while recovery is pending. Committed must name this version; idle may
  // still carry the previous version after an update outside the coordinator.
  function settledOn(view, version) {
    const state = view?.state;
    if (!state || !version || state.recoveryPending || state.cancelRequested) return false;
    if (state.state === 'committed') return state.latestVersion === version || state.currentVersion === version;
    return state.state === 'idle';
  }

  function showUpdatedOnce(version) {
    updateEvidenceVersion = '';
    updatedVersion = version;
    render();
  }

  async function confirmRestorePrevious() {
    const message = restorePreviousConfirmText();
    if (!confirmDialog) return typeof window.confirm === 'function' && window.confirm(message);
    const choice = await new Promise(resolve => resolve(confirmDialog({
      title: tx('Restore the previous version?', '恢复到上一版本？'),
      message,
      // Cancel comes first, so the panel confirm focuses it by default.
      choices: [
        { value: 'cancel', label: tx('Cancel', '取消') },
        { value: 'restore', label: restorePreviousLabel() }
      ]
    }))).catch(() => 'cancel');
    return choice === 'restore' || choice === true;
  }

  async function restorePreviousAfterConfirm() {
    if (!(await confirmRestorePrevious())) return;
    if (!currentView?.actions?.restorePrevious) return;
    return runUpdateAction('restore-previous');
  }

  async function handleClick(event) {
    const action = event.target?.closest?.('[data-update-notice-action]')?.dataset?.updateNoticeAction;
    if (!action) return;
    if (action === 'dismiss-updated') {
      updatedVersion = '';
      render();
      return;
    }
    if (action === 'copy-manual') {
      const command = manualUpdateCommand(currentView?.state);
      if (!command) return;
      try {
        await navigator.clipboard.writeText(command);
        manualCommandCopied = true;
        render();
        setTimeout(() => { manualCommandCopied = false; render(); }, 1800);
      } catch (_) { manualCommandCopied = false; }
      return;
    }
    if (action === 'restore-previous') return restorePreviousAfterConfirm();
    return runUpdateAction(action);
  }

  function restorePreviousLabel() {
    const version = currentView?.restorePrevious?.version || '';
    return version ? tx(`Restore v${version}`, `恢复到 v${version}`) : tx('Restore previous version', '恢复到上一版本');
  }

  function restorePreviousConfirmText() {
    return tx('The extension reloads, and saved, idle Overleaf tabs are refreshed. Sessions, settings and provider keys are kept.',
      '扩展会重新加载，已保存且空闲的 Overleaf 标签页会被刷新。会话、设置和模型服务的密钥都会保留。');
  }

  function adoptView(view, action) {
    const previous = currentView?.state?.operationId;
    if (previous && previous !== view?.state?.operationId) retiredOperations.add(previous);
    const next = view?.state;
    cancellationSettled = next?.code === 'update_cancelled' || (!next?.cancelRequested
      && (action === 'cancel' || currentView?.state?.cancelRequested) && ['idle', 'update_available'].includes(next?.state));
    viewEpoch++;
    receivedAt = Date.now();
    currentView = view;
    if (updateEvidenceVersion && provesUpdateTo(view, updateEvidenceVersion)) {
      updatedVersion = updateEvidenceVersion;
      updateEvidenceVersion = '';
    } else if (updateEvidenceVersion && seenCandidate?.version === updateEvidenceVersion) {
      // No record of an update: a first install records the version silently.
      void recordLastSeenVersion();
    }
  }

  async function verifyIdleFallback(operationId) {
    const epoch = viewEpoch;
    const view = await request('codex-overleaf/consent-update-get-state').catch(() => null);
    if (epoch !== viewEpoch || view?.state?.operationId !== operationId || view?.state?.state !== 'waiting_for_idle') return;
    adoptView(view);
    render();
  }

  function olderSnapshot(view, action) {
    const current = currentView?.state, next = view?.state;
    if (!next || retiredOperations.has(next.operationId)) return true;
    if (!current) return false;
    if (next.lastCheckedAt < current.lastCheckedAt) return true;
    const changed = (next.operationId || '') !== (current.operationId || '');
    const fresh = next.lastCheckedAt > (current.lastCheckedAt || 0) || (changed && (next.phaseStartedAt > receivedAt
      || next.stagedAt > receivedAt || view.consent?.authorizedAt > receivedAt));
    const active = ACTIVE_UPDATE_STATES.has(next.state);
    if (!action && !fresh && cancellationSettled) return true;
    if (!action && !fresh && changed && (current.operationId || !actionInFlight) && (active || next.cancelRequested)) return true;
    if (changed) return false;
    if (current.cancelRequested && next.cancelRequested && next.code === 'update_cancel_unconfirmed') return false;
    if (current.cancelRequested && !next.code && (active || next.cancelRequested)
      && (!next.cancelRequested || current.code === 'update_cancel_unconfirmed')) return true;
    if (!action && next.state === 'checking' && ['update_available', 'failed'].includes(current.state)) return true;
    if (active && !current.recoveryPending) {
      if (current.operationId && !ACTIVE_UPDATE_STATES.has(current.state)
        && (current.state !== 'update_available' || next.state === 'checking')) return true;
      if (ACTIVE_UPDATE_STATES.has(current.state) && next.state !== 'rolling_back'
        && !(action === 'install' && current.state === 'applying' && next.state === 'waiting_for_idle' && next.blocker === 'busy')
        && UpdateProjection.progressFor(next) < UpdateProjection.progressFor(current)) return true;
    }
    if (current.operationId && current.state !== 'checking' && ACTIVE_UPDATE_STATES.has(current.state)
      && next.state === 'update_available' && !next.cancelRequested && !next.code) return true;
    const currentAt = current.heartbeatAt || current.phaseStartedAt;
    const nextAt = next.heartbeatAt || next.phaseStartedAt;
    return currentAt > 0 && nextAt > 0 && nextAt < currentAt;
  }

  function acceptsActionResult(action, epoch, initial, view) {
    if (olderSnapshot(view, action)) return false;
    if (epoch === viewEpoch) return true;
    const current = currentView?.state, next = view?.state;
    if (current.operationId && current.operationId === next.operationId) return true;
    if (initial?.state === current.state && initial.operationId === current.operationId) return true;
    if (current.operationId && next.operationId) return false;
    if (action === 'check' || action === 'retry') return current.state === 'checking' && !current.cancelRequested;
    return current.cancelRequested || ACTIVE_UPDATE_STATES.has(current.state);
  }

  async function runUpdateAction(action) {
    const cancelling = action === 'cancel' || action === 'later';
    if (cancellationInFlight || ((actionInFlight || settingsActionInFlight) && !cancelling)) return;
    const sequence = ++actionSequence;
    const epoch = ++viewEpoch;
    const initial = currentView?.state;
    const applyResult = (view, requestEpoch = epoch) => {
      if (sequence !== actionSequence || !acceptsActionResult(action, requestEpoch, initial, view)) return;
      adoptView(view, action);
    };
    actionInFlight = true;
    settingsActionInFlight = true;
    cancellationInFlight = cancelling;
    render();
    try {
      const view = await request({
        check: 'codex-overleaf/consent-update-check',
        install: 'codex-overleaf/consent-update-install',
        retry: 'codex-overleaf/consent-update-check',
        later: 'codex-overleaf/consent-update-later',
        cancel: 'codex-overleaf/consent-update-cancel',
        recover: 'codex-overleaf/consent-update-recover',
        dismiss: 'codex-overleaf/consent-update-dismiss',
        reload: 'codex-overleaf/consent-update-reload',
        'restore-previous': 'codex-overleaf/consent-update-rollback'
      }[action]);
      applyResult(view);
    } catch (error) {
      if (sequence === actionSequence) {
        const reconcileEpoch = viewEpoch;
        const view = await reconcileAfterActionError(error, {
          action, fallbackMessage: tx('Update action failed.', '更新操作失败。')
        });
        applyResult(view, reconcileEpoch);
      }
    } finally {
      if (sequence === actionSequence) {
        actionInFlight = false;
        settingsActionInFlight = false;
        cancellationInFlight = false;
        render();
      }
    }
  }


  async function request(type) {
    if (!type) throw new Error('Unknown update action.');
    const response = await chrome.runtime.sendMessage({ type });
    if (!response?.ok) {
      const error = new Error(response?.error?.message || tx('Update action failed.', '更新操作失败。'));
      error.code = response?.error?.code || 'update_failed';
      throw error;
    }
    return response.result;
  }

  async function reconcileAfterActionError(error, options = {}) {
    if (options.action === 'install' && isRuntimeRestartError(error)) {
      return buildRestartingView();
    }
    const fallback = currentView;
    try {
      const authoritativeView = await request('codex-overleaf/consent-update-get-state');
      if (authoritativeView?.state?.cancelRequested && !authoritativeView.state.code && error.code === 'update_cancel_unconfirmed') {
        return { ...authoritativeView, state: { ...authoritativeView.state, code: error.code } };
      }
      if (authoritativeView?.state) return authoritativeView;
    } catch (_stateError) {
      // The local fallback below is used only when the global coordinator is unavailable too.
    }
    return {
      ...(fallback || {}),
      state: {
        ...(fallback?.state || {}),
        state: 'failed',
        code: error?.code || 'update_failed',
        message: error?.message || options.fallbackMessage || tx('Update failed.', '更新失败。')
      },
      progress: { value: 0, determinate: true, phase: 'failed' },
      showPanel: true
    };
  }

  function isRuntimeRestartError(error) {
    return /extension context invalidated|message (?:port|channel) closed|receiving end does not exist|could not establish connection|disconnected port/i.test(
      String(error?.message || error || '')
    );
  }

  function buildRestartingView() {
    return {
      ...(currentView || {}),
      state: {
        ...(currentView?.state || {}),
        state: 'awaiting_health',
        code: '',
        message: ''
      },
      progress: { value: 90, determinate: false, phase: 'awaiting_health' },
      showPanel: true
    };
  }

  function scheduleRestartWatchdog() {
    clearTimeout(restartWatchdog);
    restartWatchdog = setTimeout(async () => {
      restartWatchdog = null;
      if (currentView?.state?.state !== 'awaiting_health') return;
      const epoch = viewEpoch;
      try {
        const view = await request('codex-overleaf/consent-update-get-state');
        if (epoch !== viewEpoch) return;
        if (view?.state) {
          adoptView(view);
        } else {
          currentView = buildFailedView('update_recovery_timeout', tx(
            'The update did not finish restarting. Retry or use the manual recovery command.',
            '更新重启未能完成。请重试或使用手动恢复命令。'
          ));
        }
      } catch (_error) {
        if (epoch !== viewEpoch) return;
        currentView = buildFailedView('update_recovery_timeout', tx(
          'The update did not finish restarting. Retry or use the manual recovery command.',
          '更新重启未能完成。请重试或使用手动恢复命令。'
        ));
      }
      render();
    }, RESTART_WATCHDOG_MS);
  }

  function buildFailedView(code, message) {
    return {
      ...(currentView || {}),
      state: {
        ...(currentView?.state || {}),
        state: 'failed',
        code,
        message
      },
      progress: { value: 0, determinate: true, phase: 'failed' },
      showPanel: true
    };
  }

  function bindSettingsControls(panel) {
    settingsRoot = panel;
    const button = panel.querySelector?.('[data-check-updates]');
    if (button && button.dataset.updateSettingsBound !== 'true') {
      button.dataset.updateSettingsBound = 'true';
      button.addEventListener('click', handleSettingsAction);
    }
    const restore = panel.querySelector?.('[data-restore-previous-version]');
    if (restore && restore.dataset.updateSettingsBound !== 'true') {
      restore.dataset.updateSettingsBound = 'true';
      restore.addEventListener('click', () => { void restorePreviousAfterConfirm(); });
    }
    renderSettings();
  }

  function handleSettingsAction() {
    const state = currentView?.state || {};
    if (state.recoveryPending) return runUpdateAction('recover');
    if (state.cancelRequested || ['checking', 'downloading', 'staged', 'waiting_for_idle'].includes(state.state)) {
      return runUpdateAction('cancel');
    }
    if (['reload_required', 'reload_tabs_required'].includes(state.state)) return runUpdateAction('reload');
    if (state.state === 'update_available') return runUpdateAction('install');
    if (!ACTIVE_UPDATE_STATES.has(state.state)) return runUpdateAction('check');
  }


  function render() {
    if (!currentView) {
      if (notice?.dataset?.state === 'updated') {
        notice.hidden = true;
        notice.replaceChildren();
      }
      return;
    }
    renderSettings();
    if (!notice) return;
    if (currentView.state?.state !== 'awaiting_health') {
      clearTimeout(restartWatchdog);
      restartWatchdog = null;
    } else if (!restartWatchdog) scheduleRestartWatchdog();
    notice.setAttribute('aria-label', tx('Stable update', '稳定版更新'));
    if (!currentView.showPanel) {
      // An active update notice always wins; the one-time result waits behind
      // it until the coordinator reports the update settled on this version.
      // A claim that completed after the panel closed (or the tab hid) stays
      // this tab's, unseen, and shows when the panel next opens.
      if (updatedVersion && settledOn(currentView, updatedVersion) && ownsUpdatedNotice() && canSeeNotice()) {
        renderUpdatedNotice();
        return;
      }
      notice.hidden = true;
      notice.replaceChildren();
      return;
    }

    const focusedAction = document.activeElement?.dataset?.updateNoticeAction || '';
    const focusedLink = document.activeElement?.dataset?.updateNoticeLink || '';
    const state = currentView.state || {};
    const recoveryOffered = ['manual_install_required', 'failed', 'rolled_back'].includes(state.state)
      && !state.cancelRequested && !state.recoveryPending;
    if (recoveryOffered && readInstallIdentity) {
      const read = readInstallIdentity, target = notice;
      readInstallIdentity = null;
      Promise.resolve().then(read).catch(() => null).then(identity => {
        if (target !== notice) return;
        installIdentity = identity;
        if (manualUpdateCommand(state)) render();
        else readInstallIdentity = read;
      });
    }
    const manualCommand = recoveryOffered && manualUpdateCommand(state);
    const progress = currentView.progress || {};
    const copy = getCopy(state);
    notice.hidden = false;
    notice.dataset.state = state.state || 'idle';

    const body = buildNoticeBody(copy);

    if (recoveryOffered && !manualCommand) {
      const guidance = document.createElement('span');
      guidance.className = 'codex-update-notice-recovery';
      guidance.textContent = tx('Repair Managed using the original managed root, browser and extension ID with install-managed.',
        '请使用原管理根目录、浏览器及扩展 ID，通过 install-managed 修复托管安装。');
      body.append(guidance);
    } else if (state.state === 'manual_install_required' && manualCommand) {
      const steps = document.createElement('ol');
      steps.className = 'codex-update-notice-steps';
      for (const text of [
        tx('Run this once in a terminal:', '在终端运行一次：'),
        tx('Reload the extension in chrome://extensions, then refresh Overleaf.', '在 chrome://extensions 里重新加载扩展，再刷新 Overleaf。')
      ]) steps.append(Object.assign(document.createElement('li'), { textContent: text }));
      const command = document.createElement('code');
      command.className = 'codex-update-notice-command';
      command.textContent = manualCommand;
      steps.firstElementChild.append(command);
      const keep = document.createElement('span');
      keep.className = 'codex-update-notice-recovery';
      keep.textContent = tx('Sessions, settings, provider keys and project mirrors are kept.', '会话、设置、模型服务的密钥和项目镜像都会保留。');
      body.append(steps, keep);
    }

    if (state.state === 'failed' && manualCommand) {
      const recovery = document.createElement('span');
      recovery.className = 'codex-update-notice-recovery';
      recovery.textContent = tx('Manual recovery:', '手动恢复：');
      const command = document.createElement('code');
      command.className = 'codex-update-notice-command';
      command.textContent = manualCommand;
      body.append(recovery, command);
    }

    if (!['update_available', 'manual_install_required', 'failed', 'rolled_back', 'reload_required', 'reload_tabs_required'].includes(state.state)) {
      const bar = document.createElement('div');
      bar.className = 'codex-update-notice-progress' + (progress.determinate ? '' : ' is-indeterminate');
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-label', copy.eyebrow);
      bar.setAttribute('aria-valuetext', [copy.eyebrow, copy.detail].filter(Boolean).join(': '));
      if (progress.determinate) bar.setAttribute('aria-valuenow', String(progress.value || 0));
      const fill = document.createElement('span');
      fill.style.width = Math.max(0, Math.min(100, Number(progress.value || 0))) + '%';
      bar.append(fill);
      body.append(bar);
    }

    const actions = document.createElement('div');
    actions.className = 'codex-update-notice-actions';
    for (const action of visibleActions(state.state)) {
      if (action.id === 'copy-manual' && !manualCommand) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.updateNoticeAction = action.id;
      button.className = action.primary ? 'is-primary' : '';
      button.textContent = action.label;
      button.disabled = action.id === 'cancel'
        ? cancellationInFlight || (state.cancelRequested && !state.code)
        : actionInFlight || settingsActionInFlight;
      actions.append(button);
    }
    notice.replaceChildren(body, actions);
    if (focusedAction) {
      notice.querySelector('[data-update-notice-action="' + focusedAction + '"]:not(:disabled)')?.focus();
    } else if (focusedLink) {
      notice.querySelector('[data-update-notice-link="' + focusedLink + '"]')?.focus();
    }
  }

  // Shown once after the running version changes; it never calls the coordinator.
  function renderUpdatedNotice() {
    if (!notice) return;
    const focused = document.activeElement?.dataset?.updateNoticeAction === 'dismiss-updated';
    notice.setAttribute('aria-label', tx('Stable update', '稳定版更新'));
    notice.hidden = false;
    notice.dataset.state = 'updated';
    const from = committedFrom(currentView?.state, updatedVersion);
    const body = buildNoticeBody({
      eyebrow: tx('Update complete', '更新完成'),
      title: tx(`Updated to v${updatedVersion}`, `已更新到 v${updatedVersion}`),
      link: updatedVersion,
      detail: from
        ? tx(`Updated from v${from}. Sessions and settings were kept.`, `已从 v${from} 更新。会话和设置均已保留。`)
        : tx('Sessions and settings were kept.', '会话和设置均已保留。')
    });
    const actions = document.createElement('div');
    actions.className = 'codex-update-notice-actions';
    const done = document.createElement('button');
    done.type = 'button';
    done.dataset.updateNoticeAction = 'dismiss-updated';
    done.className = 'is-primary';
    done.textContent = tx('Done', '完成');
    actions.append(done);
    notice.replaceChildren(body, actions);
    if (focused) done.focus?.();
  }

  function buildNoticeBody(copy) {
    const body = document.createElement('div');
    body.className = 'codex-update-notice-body';
    const eyebrow = document.createElement('span');
    eyebrow.className = 'codex-update-notice-eyebrow';
    eyebrow.textContent = copy.eyebrow;
    const heading = document.createElement('span');
    heading.className = 'codex-update-notice-heading';
    const title = document.createElement('strong');
    title.textContent = copy.title;
    heading.append(title);
    if (copy.link) {
      const separator = document.createElement('span');
      separator.className = 'codex-update-notice-separator';
      separator.setAttribute('aria-hidden', 'true');
      separator.textContent = '·';
      heading.append(separator, releaseNotesLink(copy.link));
    }
    const detail = document.createElement('span');
    detail.className = 'codex-update-notice-detail';
    detail.textContent = copy.detail;
    body.append(eyebrow);
    if (copy.title || copy.link) body.append(heading);
    body.append(detail);
    if (copy.note) {
      const note = document.createElement('span');
      note.className = 'codex-update-notice-note';
      note.textContent = copy.note;
      body.append(note);
    }
    return body;
  }

  function releaseNotesLink(version, className = 'codex-update-notice-link') {
    const link = document.createElement('a');
    link.className = className;
    link.href = Compatibility.buildReleaseUrl(version);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.dataset.updateNoticeLink = 'release-notes';
    link.textContent = tx("What's new", '更新内容');
    link.title = tx(`Release notes for v${version}`, `v${version} 的发布说明`);
    return link;
  }

  // "today at 11:02", "yesterday at 11:02", "tomorrow at 11:02" or
  // "on Dec 27 at 11:02" in the panel language.
  function formatDayTime(timestamp, now = Date.now()) {
    const locale = getLocale() || undefined;
    const date = new Date(timestamp);
    const time = date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const startOfTomorrow = new Date(startOfToday);
    startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);
    const startOfDayAfter = new Date(startOfTomorrow);
    startOfDayAfter.setDate(startOfDayAfter.getDate() + 1);
    if (timestamp >= startOfTomorrow.getTime() && timestamp < startOfDayAfter.getTime()) {
      return tx(`tomorrow at ${time}`, `明天 ${time}`);
    }
    if (timestamp >= startOfToday.getTime() && timestamp < startOfTomorrow.getTime()) return tx(`today at ${time}`, `今天 ${time}`);
    const startOfYesterday = new Date(startOfToday);
    startOfYesterday.setDate(startOfYesterday.getDate() - 1);
    if (timestamp >= startOfYesterday.getTime() && timestamp < startOfToday.getTime()) {
      return tx(`yesterday at ${time}`, `昨天 ${time}`);
    }
    const sameYear = date.getFullYear() === startOfToday.getFullYear();
    const day = date.toLocaleDateString(locale, sameYear
      ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
    return tx(`on ${day} at ${time}`, `${day} ${time}`);
  }

  function renderSettings() {
    if (!settingsRoot) return;
    const summary = settingsRoot.querySelector?.('[data-update-settings-summary]');
    const status = settingsRoot.querySelector?.('[data-update-settings-state]');
    const button = settingsRoot.querySelector?.('[data-check-updates]');
    if (!summary || !status || !button) return;

    const state = currentView?.state || {};
    const stateName = state.state || 'idle';
    const currentVersion = state.currentVersion || manifestVersion || '';
    const latestVersion = state.latestVersion || '';
    let summaryText = tx(
      `Current v${currentVersion}. Signed stable releases are checked automatically; nothing installs until you choose Update now.`,
      `当前版本 v${currentVersion}。系统会自动检查签名稳定版本；在你点“立即更新”之前不会安装。`
    );
    let statusText = '';
    // Only failures may look like errors; the CSS colours the note by this tone.
    let statusTone = 'neutral';
    let buttonText = tx('Check for updates', '检查更新');

    if (stateName === 'idle' && state.code === 'update_skipped_after_rollback') {
      statusText = tx(
        `v${latestVersion} is skipped because you restored the previous version. Check for updates to install it again.`,
        `你已恢复到上一版本，自动更新会跳过 v${latestVersion}。点“检查更新”可以重新安装。`
      );
      statusTone = 'info';
    } else if (stateName === 'idle' && state.code === 'update_cooldown') {
      const until = Number(state.cooldownUntil || 0);
      const time = until > 0 && Number.isFinite(until) ? new Date(until).toLocaleString(getLocale() || undefined) : '';
      statusText = tx(
        `Update v${latestVersion} is paused after a failed installation. ${time ? `Check again after ${time}.` : 'Check again after its cooldown ends.'}`,
        `v${latestVersion} 安装失败后已暂停更新。${time ? `请在 ${time} 后再次检查。` : '请在冷却期结束后再次检查。'}`
      );
      statusTone = 'warn';
    } else if (stateName === 'idle' && !state.code && state.lastCheckedAt > 0
      && (!latestVersion || !isNewerStableVersion(latestVersion, currentVersion))) {
      // A finished check with nothing newer still answers the user's question.
      // Checks run daily, so a bare time could be days old.
      const checkedAt = formatDayTime(state.lastCheckedAt);
      statusText = tx(`You have the latest stable version. Checked ${checkedAt}.`, `已是最新稳定版本。检查时间：${checkedAt}。`);
    } else if (['reload_required', 'reload_tabs_required'].includes(stateName)) {
      summaryText = tx(`Installed v${latestVersion}; running extension v${currentVersion}.`, `已安装 v${latestVersion}；扩展当前运行 v${currentVersion}。`);
      statusText = getCopy(state).detail;
      statusTone = 'warn';
      buttonText = stateName === 'reload_required' ? tx('Reload extension', '重新加载扩展') : tx('Refresh Overleaf tabs', '刷新 Overleaf 标签页');
    } else if (stateName === 'checking') {
      statusText = tx('Checking the latest stable release…', '正在检查最新稳定版本…');
      statusTone = 'info';
      buttonText = tx('Checking…', '检查中…');
    } else if (stateName === 'update_available') {
      summaryText = tx(`Stable v${latestVersion} is available.`, `稳定版本 v${latestVersion} 已可用。`);
      statusText = getCopy(state).detail;
      statusTone = 'info';
      buttonText = tx('Update now', '立即更新');
    } else if (stateName === 'manual_install_required') {
      summaryText = tx(`v${latestVersion} is available but needs a one-time reinstall.`, `v${latestVersion} 已发布，但需要重新安装一次。`);
      statusText = manualReasonText(state) || getCopy(state).detail;
      statusTone = 'warn';
    } else if (ACTIVE_UPDATE_STATES.has(stateName)) {
      const copy = getCopy(state);
      statusText = [copy.detail, copy.note].filter(Boolean).join(' ');
      statusTone = 'info';
      buttonText = tx('Update in progress', '更新进行中');
    } else if (stateName === 'failed' || stateName === 'rolled_back') {
      statusText = formatUpdateMessage(state) || getCopy(state).detail;
      statusTone = 'fail';
      buttonText = tx('Retry', '重试');
    } else if (stateName === 'committed') {
      summaryText = tx(`Current v${currentVersion}. Update completed successfully.`, `当前版本 v${currentVersion}。更新已成功完成。`);
      const from = committedFrom(state);
      statusText = from
        ? tx(`Updated from v${from}. Both components passed the health check.`, `已从 v${from} 更新。两个组件均已通过健康检查。`)
        : tx('Both components passed the health check.', '两个组件均已通过健康检查。');
    }
    if (stateName === 'idle' || stateName === 'update_available') {
      statusText = [statusText, ...scheduleNotes(state, stateName)].filter(Boolean).join(' ');
    }

    summary.textContent = summaryText;
    status.textContent = statusText;
    status.dataset.tone = statusTone;
    status.hidden = !statusText;
    button.textContent = buttonText;
    const cancellable = state.cancelRequested || ['checking', 'downloading', 'staged', 'waiting_for_idle'].includes(stateName);
    if (state.recoveryPending) {
      button.textContent = tx('Check recovery', '检查恢复状态');
      button.disabled = actionInFlight || settingsActionInFlight;
    } else if (cancellable) {
      button.textContent = state.cancelRequested && !state.code
        ? tx('Cancelling…', '正在取消…')
        : state.cancelRequested ? tx('Retry cancellation', '重试取消') : tx('Cancel update', '取消更新');
      button.disabled = cancellationInFlight || (state.cancelRequested && !state.code);
    } else {
      button.disabled = actionInFlight || settingsActionInFlight || ACTIVE_UPDATE_STATES.has(stateName);
    }
    const restore = settingsRoot.querySelector?.('[data-restore-previous-version]');
    if (restore) {
      restore.hidden = !currentView?.actions?.restorePrevious;
      restore.textContent = restorePreviousLabel();
      restore.disabled = actionInFlight || settingsActionInFlight;
    }
    renderSettingsReleaseNotes(button, settingsReleaseVersion(state, currentVersion));
  }

  // When the next automatic check runs, and until when reminders for a
  // version stay paused. Both fields are optional; unknown means no note.
  function scheduleNotes(state, stateName, now = Date.now()) {
    const notes = [];
    const nextCheckAt = Number(state.nextCheckAt || 0);
    if (stateName === 'idle' && state.code !== 'update_cooldown' && Number.isFinite(nextCheckAt) && nextCheckAt > now) {
      const at = formatDayTime(nextCheckAt, now);
      notes.push(tx(`Next automatic check ${at}.`, `下次自动检查：${at}。`));
    }
    const snoozedVersion = String(state.snoozedVersion || '');
    const snoozedUntil = Number(state.snoozedUntil || 0);
    if (isStableVersion(snoozedVersion) && Number.isFinite(snoozedUntil) && snoozedUntil > now
      && (stateName === 'idle' || snoozedVersion === state.latestVersion)) {
      const until = formatDayTime(snoozedUntil, now);
      notes.push(tx(`Reminders for v${snoozedVersion} paused until ${until}.`, `v${snoozedVersion} 的更新提醒已暂停至${until}。`));
    }
    return notes;
  }

  // The version a committed update came from, when the coordinator knows it.
  // With a version, the commit must name it (the one-time "Updated to" notice).
  function committedFrom(state, version = '') {
    if (state?.state !== 'committed' || !isStableVersion(state.fromVersion)) return '';
    if (version && state.latestVersion !== version && state.currentVersion !== version) return '';
    return state.fromVersion;
  }

  function isStableVersion(value) {
    return typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);
  }

  // Structured reload blockers, localized; '' when the coordinator gave none.
  function reloadBlockersCopy(state) {
    const blockers = (Array.isArray(state.blockers) && state.blockers.length ? state.blockers : [state.blocker]).filter(Boolean);
    return blockers.length ? blockersCopy(blockers) : '';
  }

  // The offered target when one is newer, otherwise the running release.
  function settingsReleaseVersion(state, currentVersion) {
    const target = String(state.latestVersion || '');
    const running = String(currentVersion || '');
    const offered = !['idle', 'failed', 'rolled_back', 'rolling_back'].includes(state.state || 'idle')
      && /^\d+\.\d+\.\d+$/.test(target) && isNewerStableVersion(target, running);
    if (offered) return target;
    return /^\d+\.\d+\.\d+$/.test(running) ? running : '';
  }

  function renderSettingsReleaseNotes(anchor, version) {
    let link = settingsRoot.querySelector?.('[data-update-settings-release-notes]');
    if (!version) {
      if (link) link.hidden = true;
      return;
    }
    if (!link) {
      link = releaseNotesLink(version, 'codex-set-btn');
      link.dataset.updateSettingsReleaseNotes = '';
      anchor.after?.(link);
    }
    link.hidden = false;
    link.href = Compatibility.buildReleaseUrl(version);
    link.textContent = tx(`What's new in v${version}`, `v${version} 更新内容`);
    link.title = tx(`Release notes for v${version}`, `v${version} 的发布说明`);
  }

  function visibleActions(state) {
    const value = currentView?.state || {};
    const restore = currentView?.actions?.restorePrevious
      ? [{ id: 'restore-previous', label: restorePreviousLabel(), primary: false }] : [];
    if (value.recoveryPending) return [...restore, { id: 'recover', label: tx('Check recovery', '检查恢复状态'), primary: true }];
    if (value.cancelRequested || ['checking', 'downloading'].includes(state)) {
      return [{ id: 'cancel', label: value.cancelRequested
        ? value.code ? tx('Retry cancellation', '重试取消') : tx('Cancelling…', '正在取消…')
        : tx('Cancel update', '取消更新'), primary: false }];
    }
    if (actionInFlight && !['staged', 'waiting_for_idle'].includes(state)) return [];
    if (['reload_required', 'reload_tabs_required'].includes(state)) {
      return [{ id: 'reload', label: state === 'reload_required'
        ? tx('Reload extension', '重新加载扩展') : tx('Refresh Overleaf tabs', '刷新 Overleaf 标签页'), primary: true }];
    }
    if (state === 'update_available') {
      return [
        { id: 'later', label: tx('Later', '稍后'), primary: false },
        { id: 'install', label: tx('Update now', '立即更新'), primary: true }
      ];
    }
    if (['staged', 'waiting_for_idle'].includes(state)) {
      return [{ id: 'cancel', label: tx('Cancel update', '取消更新'), primary: false }];
    }
    if (state === 'manual_install_required') {
      // Release notes are the "What's new" link beside the version.
      return [
        { id: 'later', label: tx('Later', '稍后'), primary: false },
        { id: 'copy-manual', label: manualCommandCopied ? tx('Copied', '已复制') : tx('Copy command', '复制命令'), primary: true }
      ];
    }
    if (['failed', 'rolled_back'].includes(state)) {
      return [
        { id: 'copy-manual', label: manualCommandCopied ? tx('Copied', '已复制') : tx('Copy command', '复制命令'), primary: false },
        { id: 'retry', label: tx('Retry', '重试'), primary: true }
      ];
    }
    if (state === 'committed') {
      return [...restore, { id: 'dismiss', label: tx('Done', '完成'), primary: true }];
    }
    return [];
  }

  function getCopy(state) {
    const target = state.latestVersion ? 'v' + state.latestVersion : '';
    if (state.cancelRequested) return {
      eyebrow: tx('Cancelling update', '正在取消更新'), title: target,
      detail: formatUpdateMessage(state) || tx('Stopping this update and clearing its authorization.', '正在停止本次更新并清理更新授权。')
    };
    if (state.recoveryPending) return {
      eyebrow: tx('Checking update recovery', '正在确认更新恢复状态'), title: target,
      detail: formatUpdateMessage(state) || tx('Waiting for the installed version to be confirmed.', '正在确认实际安装的版本。')
    };
    const blocker = blockersCopy(state.blockers?.length ? state.blockers : [state.blocker]);
    // "What's new" beside the version wherever a target release is in play.
    const link = state.latestVersion || '';
    const installsWhenIdle = tx('Installs once Overleaf is saved and idle, then refreshes saved, idle Overleaf tabs.',
      '会在 Overleaf 已保存且空闲时安装，随后刷新已保存且空闲的 Overleaf 标签页。');
    // Rollback: fromVersion is the release being left, restoreVersion the one
    // coming back. Commit: fromVersion is the release updated from.
    const from = isStableVersion(state.fromVersion) ? state.fromVersion : '';
    const restore = isStableVersion(state.restoreVersion) ? state.restoreVersion : '';
    const reloadBlockers = reloadBlockersCopy(state);
    return {
      checking: { eyebrow: tx('Checking for updates', '正在检查更新'), title: target,
        detail: tx('Looking for a newer signed stable release.', '正在查找更新的签名稳定版本。') },
      reload_required: {
        eyebrow: tx('Installed, reload needed', '已安装，需要重新加载'), title: target, link,
        detail: reloadBlockers || formatUpdateMessage(state) || tx('The new version is installed. Reload the extension when Overleaf is saved and idle; saved, idle Overleaf tabs are then refreshed.',
          '新版本已安装。请在 Overleaf 已保存且空闲时重新加载扩展，随后会刷新已保存且空闲的 Overleaf 标签页。')
      },
      reload_tabs_required: {
        eyebrow: tx('Updated runtime is ready', '新版运行组件已就绪'), title: target, link,
        detail: reloadBlockers || formatUpdateMessage(state) || tx('Refresh the saved, idle Overleaf tabs to load the updated panel.', '刷新已保存且空闲的 Overleaf 标签页以加载新版面板。')
      },
      manual_install_required: {
        eyebrow: tx('Reinstall needed for this update', '这次更新需要重新安装'),
        title: target, link,
        detail: manualReasonText(state) || tx('This release changes what Chrome lets the extension do, so Update now cannot apply it.', '这一版改动了 Chrome 授予扩展的权限，无法通过“立即更新”完成。')
      },
      update_available: {
        eyebrow: tx('Update available', '发现新版本'),
        title: target, link,
        detail: tx('Installs once Overleaf is saved and idle, then refreshes saved, idle Overleaf tabs. Sessions and settings are kept.',
          '会在 Overleaf 已保存且空闲时安装，随后刷新已保存且空闲的 Overleaf 标签页。会话和设置都会保留。')
      },
      downloading: {
        eyebrow: tx('Downloading update', '正在下载更新'),
        title: target, link,
        detail: tx('Downloading and verifying the signed update. You can keep working.', '正在下载并验证签名更新，你可以继续工作。')
      },
      staged: {
        eyebrow: tx('Ready to install', '准备安装'),
        title: target, link,
        detail: tx('Verified. Checking that Overleaf is saved and idle.', '已验证，正在确认 Overleaf 已保存且空闲。'),
        note: installsWhenIdle
      },
      waiting_for_idle: {
        eyebrow: tx('Waiting to install', '等待安装'),
        title: target, link,
        detail: blocker,
        note: installsWhenIdle
      },
      applying: {
        eyebrow: tx('Installing update', '正在安装更新'),
        title: target, link,
        detail: tx('Installing the extension and Native Host. Saved, idle Overleaf tabs refresh next.', '正在安装扩展和 Native Host，随后会刷新已保存且空闲的 Overleaf 标签页。')
      },
      awaiting_health: {
        eyebrow: tx('Refreshing Overleaf tabs', '正在刷新 Overleaf 标签页'),
        title: target, link,
        detail: tx('The extension restarts and saved, idle Overleaf tabs are refreshed, then both components are checked.', '扩展正在重启，已保存且空闲的 Overleaf 标签页会被刷新，随后检查两个组件。')
      },
      committed: {
        eyebrow: tx('Update complete', '更新完成'),
        title: target, link,
        detail: from
          ? tx(`Updated from v${from}. Both components passed their health check. Sessions and settings were kept.`, `已从 v${from} 更新。两个组件均已通过健康检查，会话和设置均已保留。`)
          : tx('Both components passed their health check. Sessions and settings were kept.', '两个组件均已通过健康检查，会话和设置均已保留。')
      },
      rolling_back: {
        // latestVersion is the version being left; the view names the one restored.
        eyebrow: tx('Restoring previous version', '正在恢复上一版本'),
        title: restore ? tx(`Restoring v${restore}`, `正在恢复到 v${restore}`) : '',
        detail: from
          ? tx(`Leaving v${from} and returning to the previous version. The extension then reloads, and saved, idle Overleaf tabs are refreshed.`, `正在退出 v${from} 并恢复到上一版本，随后扩展会重新加载，已保存且空闲的 Overleaf 标签页会被刷新。`)
          : tx('Returning to the previous version. The extension then reloads, and saved, idle Overleaf tabs are refreshed.', '正在恢复到上一版本，随后扩展会重新加载，已保存且空闲的 Overleaf 标签页会被刷新。')
      },
      rolled_back: {
        eyebrow: tx('Previous version restored', '已恢复上一版本'),
        title: restore ? tx(`Restored v${restore}`, `已恢复到 v${restore}`) : state.currentVersion ? 'v' + state.currentVersion : '',
        detail: rolledBackDetail(state.code, from)
      },
      failed: {
        eyebrow: tx('Update could not continue', '更新无法继续'),
        title: target,
        detail: formatUpdateMessage(state) || tx('Review the update details and retry.', '请查看更新详情后重试。')
      }
    }[state.state] || { eyebrow: '', title: '', detail: '' };
  }

  // Why the previous version is back, naming the release left when known.
  function rolledBackDetail(code, from) {
    if (code === 'update_user_rollback') {
      return from
        ? tx(`You left v${from} and restored the previous version. Automatic reminders for v${from} are paused for 24 hours. Check for updates to install it again.`,
          `你已退出 v${from} 并恢复到上一版本，v${from} 将暂停自动提醒 24 小时。点“检查更新”可以重新安装。`)
        : tx('You restored the previous version. Automatic reminders for this version are paused for 24 hours. Check for updates to install it again.', '已恢复到上一版本，刚才退出的版本将暂停自动提醒 24 小时。点“检查更新”可以重新安装。');
    }
    return from
      ? tx(`The update to v${from} did not pass its health check, so the previous version was restored. Sessions and settings are kept.`,
        `v${from} 更新未通过健康检查，已恢复上一版本。会话和设置都会保留。`)
      : tx('The update did not pass its health check, so the previous version was restored. Sessions and settings are kept.', '更新未通过健康检查，已恢复上一版本。会话和设置都会保留。');
  }

  function manualUpdateCommand(state = {}) {
    if (installIdentity?.managed !== true || !/^\d+\.\d+\.\d+$/.test(state.latestVersion || '')) return '';
    return Compatibility.buildInstallCommand(state.latestVersion, installIdentity.platform, extensionId, installIdentity);
  }

  function formatUpdateMessage(state = {}) {
    const code = state.code || '';
    const messages = {
      update_phase_timeout: ['The update timed out and its download was stopped. Retry when the connection is available.', '更新超时，下载已停止。连接恢复后请重试。'],
      update_not_applied: ['The update was stopped before installation. Retry when ready.', '更新已在安装前停止，可准备就绪后重试。'],
      update_recovery_pending: ['The update result is being checked. Recovery has not been confirmed.', '正在确认更新结果，恢复状态尚未确认。'],
      update_rolled_back: ['The previous version has been restored.', '已恢复上一版本。'],
      update_user_rollback: ['You restored the previous version.', '你已恢复到上一版本。'],
      update_not_managed: ['Run install-managed once to enable coordinated automatic updates.', '请先运行一次 install-managed，以启用扩展与本机服务的协调更新。'],
      update_native_busy: ['Native Host is still processing a Codex task.', 'Native Host 仍在处理 Codex 任务。'],
      update_revoke_too_late: ['The update is already being installed. Wait for its result.', '更新已进入安装，请等待结果。'],
      update_cancel_unconfirmed: ['Update cancellation is unconfirmed. Check recovery before retrying.', '尚未确认更新已取消，请先检查恢复状态。'],
      update_apply_unconfirmed: ['Update installation is unconfirmed. Check recovery before retrying.', '尚未确认更新安装结果，请先检查恢复状态。'],
      update_rollback_unconfirmed: ['Restoring the previous version is unconfirmed. Check recovery before retrying.', '尚未确认旧版本已恢复，请先检查恢复状态。'],
      update_reload_unavailable: ['No verified installed update is awaiting reload.', '当前没有已验证且等待重载的更新。'],
      update_network_cancelled: ['The update download was cancelled.', '更新下载已取消。'],
      update_apply_failed: ['The update could not be installed. Check recovery and retry.', '无法安装更新，请检查恢复状态后重试。']
    };
    if (messages[code]) return tx(...messages[code]);
    if (['update_health_failed', 'update_request_failed', 'update_failed'].includes(code)) return tx('The updated components could not be confirmed. Check recovery before retrying.', '尚未确认更新后的组件正常，请先检查恢复状态。');
    if (['update_bootstrap_health_timeout', 'update_bootstrap_reload_failed'].includes(code)) return tx('The updated startup components did not finish restarting and confirming. Check recovery before retrying.', '更新后的启动组件未能完成重启和确认，请先检查恢复状态。');
    if (['update_bootstrap_source_mismatch', 'update_bootstrap_source_version_mismatch'].includes(code)) return tx('The installed startup files do not match a supported update source. Restore the previous version in Settings, or reinstall once.', '已安装的启动文件与支持的升级来源不一致。请在设置中恢复到上一版本，或重新安装一次。');
    if (['update_bootstrap_record_missing', 'update_bootstrap_record_invalid', 'update_bootstrap_backup_mismatch', 'update_bootstrap_already_restoring'].includes(code)) return tx('The startup recovery material could not be confirmed. The update result remains unconfirmed.', '尚未确认启动组件的恢复材料有效，更新结果仍待确认。');
    if (['update_bootstrap_confirmation_pending', 'update_bootstrap_native_restart_required'].includes(code)) return tx('Waiting for the updated startup components and Native Host to finish restarting and confirming.', '正在等待更新后的启动组件和本机服务完成重启及确认。');
    if (code === 'update_bootstrap_monitor_unavailable') return tx('The update recovery monitor could not start. Check recovery before retrying.', '更新恢复监护程序未能启动，请先检查恢复状态。');
    if (['update_bootstrap_transaction_mismatch', 'update_bootstrap_transaction_invalid'].includes(code)) return tx('The startup update transaction could not be matched. Check recovery before retrying.', '未能匹配启动组件的更新事务，请先检查恢复状态。');
    if (code.startsWith('update_bootstrap_')) return tx('The startup update package or installed files could not be verified. Check recovery before retrying.', '无法验证启动组件更新包或已安装文件，请先检查恢复状态。');
    if (['update_reload_required', 'update_reload_busy'].includes(code)) {
      const match = /^Reload is waiting for Overleaf to be saved and idle \(([^)]+)\)\.$/.exec(state.message || '');
      if (match) return blockersCopy(match[1].split(', '));
    }
    if (['update_check_timeout', 'update_activation_timeout', 'update_status_timeout'].includes(code)) return tx('The update operation timed out. Check recovery or retry when the connection is available.', '更新操作超时，请检查恢复状态，或在连接恢复后重试。');
    if (['update_candidate_missing', 'update_candidate_stale', 'update_not_staged', 'update_staged_archive_invalid', 'update_recovery_superseded'].includes(code)) return tx('No current verified update is ready. Check for updates again.', '当前没有已验证且可安装的更新，请重新检查更新。');
    if (['update_authorization_in_progress', 'update_transaction_in_progress', 'update_transaction_locked'].includes(code)) return tx('Another update operation is in progress. Wait for it to finish.', '另一项更新操作正在进行，请等待其完成。');
    if (['update_authorization_invalid', 'update_consent_required', 'update_consent_mismatch', 'update_transaction_mismatch', 'update_transaction_state_changed'].includes(code)) return tx('The update authorization or transaction changed. Check for updates and authorize the current candidate again.', '更新授权或事务已变化，请重新检查更新并确认当前候选版本。');
    if (['update_archive_checksum_invalid', 'update_archive_compressed_limit', 'update_archive_duplicate_path', 'update_archive_file_count_limit', 'update_archive_file_limit', 'update_archive_invalid', 'update_archive_path_forbidden', 'update_archive_path_too_long', 'update_archive_required_file_missing', 'update_archive_total_limit', 'update_archive_truncated', 'update_archive_type_forbidden', 'update_staging_not_empty', 'update_operation_invalid', 'update_bundle_hash_invalid', 'update_bundle_name_invalid', 'update_bundle_size_invalid', 'update_manifest_artifacts_invalid', 'update_manifest_commit_invalid', 'update_manifest_invalid', 'update_manifest_manual_install_invalid', 'update_manifest_origin_mismatch', 'update_manifest_protocol_invalid', 'update_manifest_schema_unsupported', 'update_manifest_timestamp_invalid', 'update_manifest_too_large', 'update_manifest_version_invalid', 'update_signature_algorithm_unsupported', 'update_signature_invalid', 'update_signature_key_invalid', 'update_signature_key_unknown', 'update_signature_too_large', 'update_version_invalid'].includes(code)) return tx('The signed update or archive could not be verified. Check the release details and retry.', '无法验证更新签名或压缩包，请检查发布详情后重试。');
    if (['update_github_http_error', 'update_github_response_invalid', 'update_asset_missing', 'update_asset_url_forbidden', 'update_release_asset_invalid', 'update_release_manifest_mismatch', 'update_bundle_size_mismatch', 'update_bundle_hash_mismatch', 'update_native_version_mismatch', 'update_extension_version_mismatch', 'update_runtime_manifest_invalid', 'update_runtime_asset_missing', 'update_bootstrap_manifest_invalid', 'update_managed_layout_invalid', 'update_marker_invalid', 'update_current_version_invalid', 'update_health_version_mismatch', 'update_confirmation_unexpected', 'update_rollback_unavailable'].includes(code)) return tx('The update or installed files could not be verified. Check the update details and repair or retry.', '无法验证更新或已安装文件，请检查更新详情后修复或重试。');
    return state.message || '';
  }

  function blockerCopy(value) {
    return {
      unsaved: tx('Overleaf has not confirmed that this document is saved.', 'Overleaf 尚未确认当前文档已保存。'),
      unsaved_answer: tx('An answer in an Overleaf tab is not saved. Reloading may not recover it. Copy the answer in that tab, then choose “I\'ve copied it”.',
        '某个 Overleaf 标签页中有未保存的回答，刷新后可能无法恢复。请到该标签页复制回答，再点击“我已复制”。'),
      active_run: tx('A Codex task is still running.', 'Codex 任务仍在运行。'),
      run: tx('A Codex task is still running in an Overleaf tab.', '某个 Overleaf 标签页中的 Codex 任务仍在运行。'),
      cancelling: tx('Cancellation is still settling.', '取消操作仍在收尾。'),
      storage_write: tx('Extension state is still being saved.', '扩展状态仍在保存。'),
      storage: tx('Extension state is still being saved.', '扩展状态仍在保存。'),
      review_action: tx('Accept or Undo is still running.', '接受或撤销操作仍在进行。'),
      reviewAction: tx('Accept or Undo is still running.', '接受或撤销操作仍在进行。'),
      dialog_open: tx('A confirmation dialog is open.', '确认对话框仍处于打开状态。'),
      dialog: tx('A confirmation dialog is open.', '确认对话框仍处于打开状态。'),
      recent_user_activity: tx('Waiting briefly after the latest editor activity.', '正在等待最近一次编辑操作稳定下来。'),
      save_state_not_stable: tx('The saved state is being confirmed.', '正在确认稳定的已保存状态。'),
      save_state_unverified: tx('An Overleaf tab has not verified its saved state yet.', '某个 Overleaf 标签页尚未验证已保存状态。'),
      tab_probe_timeout: tx('An Overleaf tab did not answer the safety check. Reload that tab if this persists.', '某个 Overleaf 标签页未响应安全检查；若持续出现，请刷新该标签页。'),
      tab_probe_unavailable: tx('An Overleaf tab needs to be reloaded before it can join the safety check.', '某个 Overleaf 标签页需要刷新后才能参与安全检查。'),
      tab_unavailable: tx('An Overleaf tab is unavailable for the safety check.', '某个 Overleaf 标签页当前无法完成安全检查。'),
      overleaf_tab_required: tx('Open Overleaf (the project list or a project). The update installs once every open project is saved and idle.', '请打开 Overleaf（项目列表或任一项目）。所有已打开的项目都保存并空闲后，即会安装更新。'),
      idle_probe_failed: tx('The Overleaf safety check failed. Reload the affected tab and retry.', 'Overleaf 安全检查失败；请刷新受影响的标签页后重试。'),
      native_project_locked: tx('Native Host still holds a project lock.', 'Native Host 仍持有项目锁。'),
      native_process_stop_unconfirmed: tx('A previous Codex process has not yet confirmed its exit.', '前一次 Codex 进程尚未确认退出。'),
      native_run_active: tx('Native Host is still processing a task.', 'Native Host 仍在处理任务。'),
      busy: tx('The extension or Native Host is still busy.', '扩展或 Native Host 仍在忙碌。')
    }[value] || tx('Waiting until every Overleaf tab is saved and idle.', '正在等待所有 Overleaf 标签页完成保存并进入空闲状态。');
  }

  function blockersCopy(values = []) {
    const messages = [...new Set(values.filter(Boolean).map(blockerCopy))];
    return messages.join(' ') || tx(
      'Waiting until every Overleaf tab is saved and idle.',
      '正在等待所有 Overleaf 标签页完成保存并进入空闲状态。'
    );
  }

  function manualReasonText(state = {}) {
    if (state.code === 'prerelease_promotion_requires_manual_update') {
      return tx('The installed release candidate has the same version number as the stable release. Reinstall to use the stable release.',
        '已安装的候选版与稳定版使用相同版本号。请重新安装以使用稳定版。');
    }
    if (state.code === 'update_bootstrap_source_mismatch') {
      return tx('The installed startup files differ from the published release this update starts from, for example after a release candidate or local build. Reinstall once to continue.',
        '已安装的启动文件与这次更新所基于的正式版不一致（例如装过候选版或本地构建）。重新安装一次即可继续。');
    }
    const reason = state.manualReason || {};
    return tx(reason.en || reason.zh || '', reason.zh || reason.en || '');
  }

  // Compares the numeric x.y.z core only; a local build ahead of the release is not behind.
  function isNewerStableVersion(candidate, current) {
    const parts = value => String(value || '').replace(/^v/i, '').split('-')[0].split('.').map(part => Number(part) || 0);
    const [left, right] = [parts(candidate), parts(current)];
    for (let index = 0; index < 3; index++) {
      if ((left[index] || 0) !== (right[index] || 0)) return (left[index] || 0) > (right[index] || 0);
    }
    return false;
  }

  function tx(english, chinese) {
    const locale = String(getLocale() || document.documentElement?.lang || 'en');
    return /^zh\b/i.test(locale) ? chinese : english;
  }

  return Object.freeze({ mount, refreshLocale: render, panelShown });
});
