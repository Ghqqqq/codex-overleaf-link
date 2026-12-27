(function initCodexOverleafSessionManager() {
  'use strict';

  // Session manager — the session lifecycle + list/delete surface
  // carved out of contentRuntime.js (v1.4.7 structural-debt phase 3). Code
  // moved verbatim except that mutable runtime state is read through
  // getState()/getPanel()/getSessionPanelInstance() and written back through
  // setState() (sessions are immutable-update: every mutation rebuilds state
  // via the shared sessionState helpers and hands it back to the runtime).
  function create(deps = {}) {
    const {
      SessionPanel,
      SessionState,
      SessionMenuView,
      PanelIcons
    } = deps;
    const {
      createSession,
      deleteSession,
      setActiveSession,
      getActiveSession,
      isDisplayableSession,
      normalizePanelState,
      deriveSessionTitle
    } = SessionState;
    const {
      tr,
      tx,
      StorageDb,
      getScope,
      isSessionBusy,
      showPluginConfirm,
      showPluginToast,
      sendBackgroundNative,
      saveState,
      saveStateSoon,
      readPanelInputs,
      flushComposerDraft,
      setSessionTransition,
      getDraftScope,
      applyStateToPanel,
      syncSessionProvider,
      getPanel,
      getState,
      setState,
      getSessionPanelInstance,
      formatSessionTime
    } = deps;

    const sessionMenuView = SessionMenuView.create({
      commitSessionRename,
      deleteSessionWithConfirm,
      document,
      formatSessionTime,
      getActiveSession,
      getPanel,
      getSessionDisplayTitle,
      icons: PanelIcons,
      getState,
      isDisplayableSession,
      isSessionRunning,
      startNewSession,
      switchSession,
      tr
    });
    const {
      applySessionLabel,
      bindActiveSessionHeader,
      closeSessionMenu
    } = sessionMenuView;

  let transitionToken = null;

  async function withSessionTransition(change, deletingActive = false) {
    if (transitionToken) return;
    const token = {};
    transitionToken = token;
    const scope = getDraftScope?.();
    try {
      // Lock before the first wait, including an outstanding IME commit.
      await setSessionTransition?.(true, deletingActive);
      if (getDraftScope?.() !== scope) return;
      return await change(scope);
    } finally {
      if (transitionToken === token) {
        transitionToken = null;
        setSessionTransition?.(false, deletingActive);
      }
    }
  }

  function startNewSession() {
    return withSessionTransition(createNewSession);
  }

  async function createNewSession(draftScope) {
    // Leaving a still-running session is allowed but never silent: the run
    // keeps going in the background and lands in its own session.
    const runningActive = getActiveSession(getState());
    if (runningActive && isSessionRunning(runningActive)) {
      const approved = await showPluginConfirm({
        title: tr('sessionSwitchRunningTitle'),
        message: tr('sessionSwitchRunningMessage'),
        confirmLabel: tr('sessionSwitchRunningConfirm')
      });
      if (!approved) {
        return;
      }
    }
    if (getDraftScope?.() !== draftScope) return;
    readPanelInputs();
    await flushComposerDraft?.();
    if (getDraftScope?.() !== draftScope) return;
    // Reuse an already-empty, idle active session instead of minting a ghost.
    // Empty sessions are invisible in the list yet still consume the storage cap
    // (slice(-20) / maxSessions), so spamming "New Session" could silently evict
    // real history. Only mint when the current session holds real work.
    const active = getActiveSession(getState());
    if (active && !isDisplayableSession(active) && !isSessionRunning(active)) {
      getPanel().querySelector('[data-task]')?.focus();
      return;
    }
    // The 21st session silently and PERMANENTLY evicts the oldest one
    // (slice(-20) + the storage retention diff physically deletes its
    // record). Never let that happen without consent.
    const currentSessions = getState().sessions || [];
    if (currentSessions.length >= 20) {
      const oldest = currentSessions[0];
      const evictionApproved = await showPluginConfirm({
        title: tr('sessionEvictTitle'),
        message: tr('sessionEvictMessage', { title: String(oldest?.title || '').slice(0, 40) || '…' }),
        confirmLabel: tr('sessionEvictConfirm'),
        destructive: true
      });
      if (!evictionApproved) {
        return;
      }
      if (getDraftScope?.() !== draftScope) return;
    }
    const session = createSession({
      mode: getState().mode,
      providerId: getState().providerId || 'builtin',
      model: getState().model,
      reasoningEffort: getState().reasoningEffort,
      speedTier: getState().speedTier,
      requireReviewing: getState().requireReviewing
    });
    setState(normalizePanelState({
      ...getState(),
      sessions: [...(getState().sessions || []), session].slice(-20),
      activeSessionId: session.id
    }));
    applyStateToPanel();
    const destinationScope = getDraftScope?.();
    await syncSessionProvider?.();
    if (getDraftScope?.() !== destinationScope) return;
    await saveState();
    if (getDraftScope?.() !== destinationScope) return;
    getPanel().querySelector('[data-task]')?.focus();
  }

  function switchSession(sessionId) {
    if (sessionId === getState().activeSessionId) {
      return;
    }
    return withSessionTransition(scope => switchToSession(sessionId, scope));
  }

  async function switchToSession(sessionId, draftScope) {
    const runningActive = getActiveSession(getState());
    if (runningActive && isSessionRunning(runningActive)) {
      const approved = await showPluginConfirm({
        title: tr('sessionSwitchRunningTitle'),
        message: tr('sessionSwitchRunningMessage'),
        confirmLabel: tr('sessionSwitchRunningConfirm')
      });
      if (!approved) {
        return;
      }
    }
    if (getDraftScope?.() !== draftScope) return;
    readPanelInputs();
    await flushComposerDraft?.();
    if (getDraftScope?.() !== draftScope) return;
    setState(setActiveSession(getState(), sessionId));
    applyStateToPanel();
    const destinationScope = getDraftScope?.();
    await syncSessionProvider?.();
    if (getDraftScope?.() !== destinationScope) return;
    await saveState();
  }

  async function deleteSessionWithConfirm(sessionId) {
    const cleanup = StorageDb?.sharedSessionsEnabled?.() === true
      ? await withSessionTransition(() => deleteFromView(sessionId, true), getState().activeSessionId === sessionId)
      : await deleteFromView(sessionId, false);
    // Release the replacement composer before independent Native cleanup.
    if (cleanup?.inScope()) await clearDeletedHistory(sessionId, cleanup);
  }

  async function deleteFromView(sessionId, shared) {
    const target = (getState().sessions || []).find(session => session.id === sessionId);
    if (!target) {
      return;
    }
    if (isSessionRunning(target)) {
      showPluginToast(tr('deleteSessionRunningToast'), { status: 'warning' });
      return;
    }

    const lastSession = getState().sessions.length === 1;
    const empty = !isDisplayableSession(target);
    if (empty && lastSession) return;

    const scope = shared ? { ...getScope?.() } : null;
    const { createdAt, updatedAt, task, codexThreadId: threadId = '' } = target;
    const changed = () => Object.assign(new Error('Session changed.'), { code: 'shared_session_conflict' });
    const inScope = () => {
      if (!shared) return StorageDb?.sharedSessionsEnabled?.() !== true;
      const current = getScope?.();
      return scope.accountScopeId && scope.projectId && StorageDb.sharedSessionsEnabled()
        && current?.accountScopeId === scope.accountScopeId && current?.projectId === scope.projectId
        && current?.generation === scope.generation;
    };
    const assertScope = () => { if (!inScope()) throw changed(); };
    const assertCurrent = () => {
      assertScope();
      if (!shared) return;
      const current = getState().sessions.find(session => session.id === sessionId);
      if (!current || current.createdAt !== createdAt || current.updatedAt !== updatedAt
        || current.task !== task || (current.codexThreadId || '') !== threadId) throw changed();
      if (isSessionBusy?.(current)
        || current.runs?.some(run => ['running', 'queued'].includes(run?.status) || run?.undoStatus === 'running' || run?.retryingWriteback)
        || current.pendingInputs?.some(item => ['queued', 'claimed', 'executing', 'steering'].includes(item?.status))) {
        throw Object.assign(new Error('Session busy.'), { code: 'history_clear_busy' });
      }
    };
    let localOnly = false;
    let committed = false;
    try {
      let expectedRevision;
      if (shared) {
        assertCurrent();
        // A read for confirmation must not adopt peer edits as this page's merge baseline.
        // Queue behind a possible first save before deciding the draft is local.
        const read = () => StorageDb.getRecord('sessions', sessionId, { adopt: false });
        const record = StorageDb.wasSharedSessionStored(sessionId)
          ? await read() : await StorageDb.withSharedLock('state', scope, read, { readOnly: true });
        assertCurrent();
        if (record === null && !StorageDb.wasSharedSessionStored(sessionId)) {
          localOnly = true;
        } else {
          if (!record || record.id !== sessionId || record.accountScopeUnavailable
            || record.accountScopeId !== scope.accountScopeId || record.projectId !== scope.projectId
            || (record.codexThreadId || '') !== threadId || (empty && isDisplayableSession(record))
            || !Number.isSafeInteger(record.sharedRevision) || record.sharedRevision < 1) throw changed();
          expectedRevision = record.sharedRevision;
        }
      }

      const approved = empty || await showPluginConfirm({
        title: lastSession ? tr('resetSessionTitle') : tr('deleteSessionTitle'),
        message: lastSession
          ? tr('resetSessionMessage')
          : [getSessionDisplayTitle(target), '', tr('deleteSessionMessage')].join('\n'),
        confirmLabel: lastSession ? tr('resetSessionConfirm') : tr('deleteSessionConfirm'),
        cancelLabel: tr('confirmDefaultCancel'),
        destructive: true
      });
      if (!approved) return;

      assertCurrent();
      if (localOnly) {
        await StorageDb.discardUnstoredSession(sessionId, { ...scope, createdAt, assertCurrent });
      } else if (shared) {
        // saveState fences the deletion with local tombstones before writing sessions.
        // Only enter that path once the shared transaction has committed.
        const deleted = await StorageDb.deleteRecord('sessions', sessionId, { ...scope, expectedRevision, assertCurrent });
        if (deleted !== true) throw new Error('Unconfirmed session deletion.');
        committed = true;
      }
      if (!inScope()) return;
      assertCurrent();
    } catch (error) {
      const message = committed
        ? tx('The saved session was deleted, but this page changed. Its local content was kept.',
          '已删除存储的会话，但当前页面已发生变化，已保留页面中的内容。')
        : error?.code === 'shared_session_conflict'
          ? tx('This session changed in another tab and was not deleted.', '此会话已在其他标签页中更改，未被删除。')
          : error?.code === 'history_clear_busy'
            ? tx('This session has active or queued work and was not deleted.', '此会话有正在进行或排队的操作，未被删除。')
            : tx('Could not confirm session deletion. Refresh the page and check your history.', '无法确认会话是否已删除，请刷新页面并检查历史记录。');
      showPluginToast(message, { status: 'warning', sticky: true });
      return;
    }

    setState(deleteSession(getState(), sessionId));
    if (!localOnly) await saveState({ deletedSessionIds: [sessionId] });
    if (!inScope()) return;
    applyStateToPanel();
    if (empty || localOnly) {
      showPluginToast(tr('deleteSessionDeletedToast'), { status: 'info' });
      return;
    }
    return { threadId, assertScope, inScope };
  }

  async function clearDeletedHistory(sessionId, { threadId, assertScope, inScope }) {
    try {
      const response = await sendBackgroundNative({
        method: 'codex.history.clearPlugin',
        params: { sessionId, threadId }
      }, { assertCurrent: assertScope });
      if (!inScope()) return;
      if (!response?.ok) {
        showPluginToast(tr('deleteSessionHistoryFailedToast', { message: response?.error?.message || tr('deleteSessionNativeFailureDetail') }), { status: 'warning', sticky: true });
      } else if (response.result?.skipped && response.result?.reason === 'external_agent_history') {
        showPluginToast(tr('deleteSessionExternalAgentHistoryToast'), { status: 'info' });
      } else if (response.result?.skipped) {
        showPluginToast(tr('deleteSessionNoThreadToast'), { status: 'info' });
      } else {
        showPluginToast(tr('deleteSessionDoneToast'), { status: 'completed' });
      }
    } catch (error) {
      if (!inScope()) return;
      showPluginToast(tr('deleteSessionHistoryFailedToast', { message: error.message }), { status: 'warning', sticky: true });
    }
  }
  function renderSessionList(options = {}) {
    // Omit showAll unless a caller explicitly sets it, so the getPanel() keeps its own
    // expanded/collapsed getState() across re-renders (see sessionPanel.update).
    const updateOptions = { pinnedSessionIds: getRunningSessionIds() };
    if (options.showAll !== undefined) {
      updateOptions.showAll = options.showAll;
    }
    SessionPanel.update(getSessionPanelInstance(), getState()?.sessions || [], getState()?.activeSessionId || null, updateOptions);
  }

  function getSessionDisplayTitle(session) {
    return SessionPanel.getDisplayTitle(getSessionPanelInstance(), session);
  }



  async function commitSessionRename(sessionId, title) {
    const session = findSessionById(sessionId);
    if (!session) {
      return;
    }
    const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
    const derived = deriveSessionTitle(session.runs, session.task);
    // Only a value that is genuinely a custom title becomes a pinned manual
    // title. An empty value, the localized New Session placeholder, or the
    // auto-derived title itself all stay 'auto' — otherwise renaming an empty
    // session would promote the placeholder into a real title (resurrecting the
    // ghost the prune/reuse-guard eliminate) and a no-op blur would freeze an
    // auto title.
    const isCustom = Boolean(cleanTitle) && cleanTitle !== tr('newSessionFallback') && cleanTitle !== derived;
    replaceSessionInState({
      ...session,
      title: isCustom ? cleanTitle : derived,
      titleSource: isCustom ? 'manual' : 'auto',
      updatedAt: new Date().toISOString()
    });
    await saveState();
    applySessionLabel();
    renderSessionList();
  }
  function getRunningSessionIds() {
    return (getState().sessions || [])
      .filter(isSessionRunning)
      .map(session => session.id);
  }

  function isSessionRunning(session) {
    return Boolean((session?.runs || []).some(run => run.status === 'running'));
  }
  function findSessionById(sessionId) {
    if (!sessionId) {
      return null;
    }
    return (getState().sessions || []).find(session => session.id === sessionId)
      || (getState().session?.id === sessionId ? getState().session : null);
  }

  function replaceSessionInState(session) {
    if (!session?.id) {
      return;
    }
    setState(normalizePanelState({
      ...getState(),
      sessions: (getState().sessions || []).map(item => item.id === session.id ? session : item)
    }));
  }

  function updateSessionById(sessionId, patch = {}) {
    const session = findSessionById(sessionId);
    if (!session) {
      return;
    }
    replaceSessionInState({
      ...session,
      ...patch
    });
  }

    return {
      closeSessionMenu,
      applySessionLabel,
      bindActiveSessionHeader,
      startNewSession,
      switchSession,
      isTransitioning: () => transitionToken !== null,
      deleteSessionWithConfirm,
      renderSessionList,
      commitSessionRename,
      getRunningSessionIds,
      isSessionRunning,
      findSessionById,
      replaceSessionInState,
      updateSessionById
    };
  }

  window.CodexOverleafSessionManager = { create };
})();
