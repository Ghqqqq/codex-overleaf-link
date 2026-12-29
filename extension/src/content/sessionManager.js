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
      deriveSessionTitle,
      SESSION_LIMIT = 20,
      getSessionActivityTime,
      pickSessionsToEvict,
      isAntigravitySession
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
      formatSessionTime,
      loadPrefs
    } = deps;

    const sessionMenuView = SessionMenuView.create({
      commitSessionRename,
      deleteSessionWithConfirm,
      document,
      formatSessionTime,
      getActiveSession,
      getPanel,
      getSessionActivityTime,
      getSessionDisplayTitle,
      // The dashboard's status rule (storageDb), so both surfaces agree.
      getSessionStatus: session => StorageDb?.derivePrimaryStatusBadge?.(session) || '',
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
    const deleteToastKey = sessionId => `delete-session:${sessionId}`;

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

  async function startNewSession() {
    const room = await withSessionTransition(createNewSession);
    // Native cleanup of sessions deleted to make room runs after the new
    // composer is released, exactly like a manual delete.
    await clearEvictedHistory(room);
  }

  async function clearEvictedHistory(room) {
    for (const { sessionId, cleanup } of room?.deleted || []) {
      // A batch reported its outcome once, even when it stopped after one.
      if (cleanup?.inScope()) await clearDeletedHistory(sessionId, cleanup, { quiet: room.batch === true || room.deleted.length > 1 });
    }
  }

  async function createNewSession(draftScope) {
    // Leaving a running session needs no confirmation: the run keeps going in
    // the background and lands in its own session. Say so once.
    const leavingRunning = isSessionRunning(getActiveSession(getState()));
    readPanelInputs();
    await flushComposerDraft?.();
    if (getDraftScope?.() !== draftScope) return;
    // Reuse an already-empty, idle active session instead of minting a ghost.
    // Empty sessions are invisible in the list, so spamming "New session"
    // would only pile up hidden drafts. Only mint when the current session
    // holds real work.
    const active = getActiveSession(getState());
    if (active && !isDisplayableSession(active) && !isSessionRunning(active)) {
      getPanel().querySelector('[data-task]')?.focus();
      return;
    }
    const room = await makeRoomForSession(draftScope);
    if (!room.ready) return room;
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
      sessions: [...(getState().sessions || []), session],
      activeSessionId: session.id
    }));
    applyStateToPanel();
    if (leavingRunning) notifyRunContinues();
    const destinationScope = getDraftScope?.();
    await syncSessionProvider?.();
    if (getDraftScope?.() !== destinationScope) return room;
    await saveState();
    if (getDraftScope?.() !== destinationScope) return room;
    getPanel().querySelector('[data-task]')?.focus();
    return room;
  }

  function countDisplayableSessions() {
    return (getState().sessions || []).filter(isDisplayableSession).length;
  }

  // Forks waiting for Native, by token: each will add a session to the scope
  // it was reserved in (its source session is never deleted to make room
  // meanwhile).
  const pendingForks = new Map();

  function captureScope() {
    const { accountScopeId, projectId, generation } = getScope?.() || {};
    return { accountScopeId, projectId, generation };
  }

  // A fork reserved in another account, project or route generation is
  // dropped when Native answers, so it never takes a place here.
  function scopedPendingForks() {
    const current = captureScope();
    return [...pendingForks.values()].filter(fork => ['accountScopeId', 'projectId', 'generation']
      .every(key => fork.scope[key] === current[key]));
  }

  // Taken places: displayable sessions, the empty active session (the user
  // types into it next) and, for a new session, every fork still waiting for
  // Native in this scope. A fork's own checks do not count other pending
  // forks: each fork checks again when Native answers.
  function countSessionSlots({ fork = false } = {}) {
    const active = getActiveSession(getState());
    const activeEmpty = active && !isDisplayableSession(active) ? 1 : 0;
    return countDisplayableSessions() + activeEmpty + (fork ? 0 : scopedPendingForks().length);
  }

  // A fork that passed its first check holds a place until it is added or
  // dropped; call the returned function to release it.
  function reserveSessionSlot(sourceSessionId = '') {
    const token = {};
    pendingForks.set(token, { sourceSessionId: String(sourceSessionId || ''), scope: captureScope() });
    return () => { pendingForks.delete(token); };
  }

  // The session cap is enforced here and never by normalization: one more
  // session first deletes sessions the user agreed to delete, named in the
  // dialog, through the same path as a manual delete (shared deletion,
  // tombstone via deletedSessionIds, then Native history cleanup by the caller).
  // A store already over the limit (older versions hid the extra sessions)
  // gets one cleanup that states the real count and lists every session it
  // deletes, so the next session fits and later ones meet the plain cap.
  // Resolves to { ready, deleted: [{ sessionId, cleanup }] }; deleted sessions
  // still need their Native cleanup when there is no room after all.
  async function makeRoomForSession(draftScope, options = {}) {
    const room = { ready: false, deleted: [] };
    if (countSessionSlots(options) < SESSION_LIMIT) return { ...room, ready: true };
    const exclusions = await readEvictionExclusions();
    if (getDraftScope?.() !== draftScope) return room;
    const count = countSessionSlots(options);
    if (count < SESSION_LIMIT) return { ...room, ready: true };
    const state = getState();
    const needed = count - SESSION_LIMIT + 1;
    const { shared, stored } = exclusions;
    const candidates = pickSessionsToEvict(state.sessions, (state.sessions || []).length, {
      projectId: exclusions.projectId,
      activeSessionByProject: exclusions.activeSessionByProject,
      shared,
      storedUpdatedAt: exclusions.storedUpdatedAt,
      excludeIds: [state.activeSessionId, ...(options.excludeIds || []),
        ...scopedPendingForks().map(fork => fork.sourceSessionId)],
      isBusy: session => isSessionRunning(session) || isSessionBusy?.(session) === true
    });
    // A stored record that is not the version and content this view shows
    // changed elsewhere, and one with work Background would not delete is busy
    // elsewhere: neither is offered, like a session changed in the last ten
    // minutes. Checked in least-recently-used order, only as far as needed.
    const victims = [];
    for (const candidate of candidates) {
      if (victims.length === needed) break;
      const record = stored?.records.get(candidate.id);
      if (record && (!sameStoredVersion(candidate, record) || hasSessionWork(record)
        || !sameStoredContent(candidate, record))) continue;
      victims.push(candidate);
    }
    if (victims.length < needed) {
      showPluginToast(needed > 1
        ? tr('sessionEvictExcessNoCandidateToast', { count, limit: SESSION_LIMIT })
        : tr('sessionEvictNoCandidateToast', { limit: SESSION_LIMIT }), { status: 'warning', key: 'session-limit' });
      return room;
    }
    const titles = victims.map(evictionTitle);
    // The dialog approves these versions only, each taken whole from the same
    // stored snapshot that chose it: work another tab saves into a listed
    // session after that read, or while the dialog is open, keeps it.
    const versions = captureEvictionVersions(victims, shared, stored);
    // Antigravity keeps its own history: the copy says so for those sessions,
    // and the dialog wears the brand the listed sessions share.
    const antigravity = victims.map(victim => isAntigravitySession?.(victim) === true);
    const brands = new Set(antigravity.map(agy => (agy ? 'antigravity' : 'codex')));
    const brandId = brands.size === 1 ? [...brands][0] : undefined;
    const choice = await showPluginConfirm(needed > 1 ? {
      title: tr('sessionEvictExcessTitle'),
      message: [tr(antigravity.some(Boolean) ? 'sessionEvictExcessMessageAntigravity' : 'sessionEvictExcessMessage',
        { count, limit: SESSION_LIMIT, excess: needed }), '',
      ...titles.map((title, index) => `• ${antigravity[index] ? tr('sessionEvictAntigravityMark', { title }) : title}`)].join('\n'),
      destructive: true,
      brandId,
      choices: [
        { value: 'cancel', label: tr('confirmDefaultCancel') },
        { value: 'choose', label: tr('sessionEvictExcessChoose'), secondary: true },
        { value: 'delete', label: tr('sessionEvictExcessConfirm', { excess: needed }) }
      ]
    } : {
      title: tr('sessionEvictTitle'),
      message: tr(antigravity[0] ? 'sessionEvictMessageAntigravity' : 'sessionEvictMessage', { limit: SESSION_LIMIT, title: titles[0] }),
      destructive: true,
      brandId,
      choices: [
        { value: 'cancel', label: tr('confirmDefaultCancel') },
        { value: 'choose', label: tr('sessionEvictChooseAnother'), secondary: true },
        { value: 'delete', label: tr('sessionEvictConfirm') }
      ]
    });
    if (getDraftScope?.() !== draftScope) return room;
    if (choice === 'choose') {
      sessionMenuView.openSessionMenu?.();
      return room;
    }
    if (choice !== 'delete') return room;
    // A fork can land, fail or be dropped while the dialog is open: delete only
    // as many of the listed sessions, in order, as the places now taken need.
    const required = Math.min(needed, countSessionSlots(options) - SESSION_LIMIT + 1);
    if (required < 1) return { ...room, ready: true };
    // Several sessions report once, as a batch; one session reports as a manual delete does.
    const batch = required > 1;
    room.batch = batch;
    let failure = null;
    const report = { approved: true, quiet: batch, batch, onFailure: info => { failure = info; } };
    // Check every approved session before deleting any: if one changed, became
    // busy or cannot be checked, nothing is deleted.
    const plans = [];
    for (const victim of victims.slice(0, required)) {
      failure = null;
      const plan = await prepareDelete(victim.id, shared, { ...report, version: versions.get(victim.id) });
      if (!plan) {
        if (batch) reportEvictionShortfall(room, required, victim, failure);
        return room;
      }
      plans.push(plan);
      if (getDraftScope?.() !== draftScope) return room;
    }
    for (const plan of plans) {
      failure = null;
      const cleanup = await commitDelete(plan, report);
      // A refusal or uncertain outcome was explained; deleting the rest would
      // not make room, so the cleanup stops here.
      if ((getState().sessions || []).some(session => session.id === plan.sessionId)) {
        if (batch) reportEvictionShortfall(room, required, plan.target, failure);
        break;
      }
      room.deleted.push({ sessionId: plan.sessionId, cleanup });
      if (getDraftScope?.() !== draftScope) break;
    }
    if (batch && room.deleted.length === required) {
      showPluginToast(tr('sessionEvictExcessDoneToast', { count: room.deleted.length }), { status: 'success', key: 'session-limit' });
    }
    room.ready = room.deleted.length === required && getDraftScope?.() === draftScope;
    return room;
  }

  // One notice for a batch that stopped: how many were deleted (exactly the
  // confirmed ones), then which session stopped it and why.
  function reportEvictionShortfall(room, total, session, failure) {
    const deleted = room.deleted.length;
    const summary = deleted
      ? tr('sessionEvictExcessPartialToast', { deleted, total })
      : (failure?.uncertain ? '' : tr('sessionEvictExcessNoneDeletedToast'));
    const message = failure
      ? tr('sessionEvictExcessKeptToast', { summary, reason: failure.message, title: evictionTitle(session) }).trim()
      : summary;
    if (message) showPluginToast(message, { status: 'warning', sticky: failure?.uncertain === true, key: 'session-limit' });
  }

  // The stored record is the version this view shows: same creation, last
  // change and Codex thread (a save elsewhere moves updatedAt).
  function sameStoredVersion(session, record) {
    return record?.createdAt === session.createdAt && record?.updatedAt === session.updatedAt
      && (record?.codexThreadId || '') === (session.codexThreadId || '');
  }

  // What a session shows the user: its draft, chat quotes, runs and queued
  // inputs (ids and statuses). Derived fields (summaries, titles, revisions)
  // are not content.
  function visibleContent(record) {
    const list = (items, withStatus) => (Array.isArray(items) ? items : [])
      .map(item => (withStatus ? [item?.id, item?.status] : item?.id));
    return JSON.stringify([typeof record?.task === 'string' ? record.task : '', list(record?.chatQuotes),
      list(record?.runs, true), list(record?.pendingInputs, true)]);
  }

  // Matching metadata is no proof that this view holds the stored content: a
  // merge can keep another tab's draft under this view's last change. Compare
  // what this view would store with the record as stored, or as a view that
  // loaded it holds it, so storage normalization is no difference.
  function sameStoredContent(session, record) {
    try {
      const store = item => (typeof StorageDb?.buildSessionRecord === 'function'
        ? StorageDb.buildSessionRecord({ ...item, projectId: record.projectId, accountScopeId: record.accountScopeId },
          { preserveRunActionPayload: false, deferDirectoryCleanup: true })
        : item);
      const own = visibleContent(store(session));
      return own === visibleContent(record)
        || own === visibleContent(store(normalizePanelState({ sessions: [record] }).sessions[0]));
    } catch (_error) {
      return false;
    }
  }

  // The work Background refuses to delete a session over (a delete by id).
  function hasSessionWork(session) {
    return (Array.isArray(session?.pendingInputs) ? session.pendingInputs : [])
      .some(item => ['claimed', 'queued', 'executing', 'steering'].includes(item?.status))
      || (Array.isArray(session?.runs) ? session.runs : []).some(run => ['running', 'queued'].includes(run?.status)
        || run?.undoStatus === 'running' || Boolean(run?.retryingWriteback));
  }

  function busyError() {
    return Object.assign(new Error('Session busy.'), { code: 'history_clear_busy' });
  }

  // Each victim's version as the dialog names it: the fields the delete path
  // compares and, with shared sessions, the revision of the stored record that
  // matched them in the same snapshot (null: not stored then), mirroring
  // projectSessionCleanup's approved records. Without a snapshot the version
  // is unverifiable and the delete refuses.
  function captureEvictionVersions(victims, shared, stored) {
    const versions = new Map();
    for (const victim of victims) {
      const { createdAt, updatedAt, task, codexThreadId: threadId = '' } = victim;
      const version = { createdAt, updatedAt, task, threadId };
      if (shared) {
        if (!stored || stored.error) version.error = stored?.error || new Error('Stored sessions unavailable.');
        else version.revision = stored.records.has(victim.id) ? stored.records.get(victim.id).sharedRevision : null;
      }
      versions.set(victim.id, version);
    }
    return versions;
  }

  function evictionTitle(session) {
    const title = String(getSessionDisplayTitle(session) || '').trim();
    return title.length > 60 ? `${title.slice(0, 59)}…` : (title || '…');
  }

  // Another tab's open session (the project's last saved active session) and,
  // with shared sessions, records changed in the last ten minutes are never
  // offered. An unreadable preference never blocks the cap. With shared
  // sessions, the one list read here is also the snapshot every listed
  // session's version comes from (stored.error when it could not be read).
  async function readEvictionExclusions() {
    const scope = getScope?.() || {};
    let activeSessionByProject = {};
    if (typeof loadPrefs === 'function' && scope.accountScopeId && scope.projectId) {
      try {
        const prefs = await loadPrefs(scope.accountScopeId, scope.projectId);
        if (prefs?.activeSessionByProject && typeof prefs.activeSessionByProject === 'object') {
          activeSessionByProject = prefs.activeSessionByProject;
        }
      } catch (_error) { /* keep the other exclusions */ }
    }
    const shared = StorageDb?.sharedSessionsEnabled?.() === true;
    // This view can lag behind another tab's saves: the stored records say
    // when each session last changed. (No per-tab presence exists, so an idle
    // session open elsewhere is protected only as that project's last open one.)
    const storedUpdatedAt = {};
    let stored = null;
    if (shared) {
      stored = { records: new Map(), error: null };
      try {
        if (!scope.projectId) throw new Error('No project to read stored sessions for.');
        for (const record of await StorageDb.getAllByIndex('sessions', 'projectId', scope.projectId) || []) {
          if (record?.id && (!scope.accountScopeId || record.accountScopeId === scope.accountScopeId)) {
            storedUpdatedAt[record.id] = record.updatedAt;
            stored.records.set(record.id, record);
          }
        }
      } catch (error) {
        // This view's own times still choose; every shared delete refuses.
        stored = { records: new Map(), error };
      }
    }
    return { projectId: scope.projectId || '', activeSessionByProject, shared, storedUpdatedAt, stored };
  }

  // Fork gate: same cap and dialog as a new session. Never evicts the source.
  // The empty active session counts as taken: the user types into it next.
  async function ensureSessionRoom(options = {}) {
    if (countSessionSlots({ fork: true }) < SESSION_LIMIT) return true;
    // Another session change (such as an open session-limit dialog) holds the
    // transition: there is no room, and the user learns why the fork stopped.
    if (transitionToken) {
      showPluginToast(tr('forkRunSessionBusy'), { status: 'warning', key: 'session-fork-busy' });
      return false;
    }
    const room = await withSessionTransition(scope => makeRoomForSession(scope, { ...options, fork: true }));
    await clearEvictedHistory(room);
    return room?.ready === true;
  }

  function notifyRunContinues() {
    showPluginToast(tr('sessionSwitchRunningToast'), { status: 'info', key: 'session-run-continues' });
  }

  function switchSession(sessionId) {
    if (sessionId === getState().activeSessionId) {
      return;
    }
    return withSessionTransition(scope => switchToSession(sessionId, scope));
  }

  async function switchToSession(sessionId, draftScope) {
    const leavingRunning = isSessionRunning(getActiveSession(getState()));
    readPanelInputs();
    await flushComposerDraft?.();
    if (getDraftScope?.() !== draftScope) return;
    setState(setActiveSession(getState(), sessionId));
    applyStateToPanel();
    if (leavingRunning && getState().activeSessionId === sessionId) notifyRunContinues();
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

  async function deleteFromView(sessionId, shared, options = {}) {
    const plan = await prepareDelete(sessionId, shared, options);
    if (!plan) return;
    const { target, lastSession, empty } = plan;
    // A session deleted to make room was already confirmed by name.
    const approved = empty || options.approved === true || await showPluginConfirm({
      title: lastSession ? tr('resetSessionTitle') : tr('deleteSessionTitle'),
      // The record's own agent decides what Native can clear, not the panel's,
      // and names the dialog.
      message: lastSession
        ? tr(isAntigravitySession?.(target) ? 'resetSessionMessageAntigravity' : 'resetSessionMessage')
        : [getSessionDisplayTitle(target), '',
          tr(isAntigravitySession?.(target) ? 'deleteSessionMessageAntigravity' : 'deleteSessionMessage')].join('\n'),
      confirmLabel: lastSession ? tr('resetSessionConfirm') : tr('deleteSessionConfirm'),
      cancelLabel: tr('confirmDefaultCancel'),
      destructive: true,
      brandId: isAntigravitySession?.(target) ? 'antigravity' : 'codex'
    });
    if (!approved) return;
    return commitDelete(plan, options);
  }

  // Every check before a delete sends anything. Resolves to the delete plan,
  // or to undefined once a refusal was explained (nothing was sent).
  // options.version: the version the session-limit dialog named.
  async function prepareDelete(sessionId, shared, options = {}) {
    const target = (getState().sessions || []).find(session => session.id === sessionId);
    if (!target) {
      return;
    }
    const toastKey = deleteToastKey(sessionId);
    if (isSessionRunning(target)) {
      if (options.batch) options.onFailure?.({ message: tr('deleteSessionRunningToast'), uncertain: false });
      else showPluginToast(tr('deleteSessionRunningToast'), { status: 'warning', key: toastKey });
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
      if (isSessionBusy?.(current) || hasSessionWork(current)) throw busyError();
    };
    const plan = { sessionId, shared, target, toastKey, lastSession, empty, scope, createdAt, threadId,
      inScope, assertScope, assertCurrent, localOnly: false, expectedRevision: undefined };
    const { version } = options;
    try {
      // The dialog's version could not be read: refuse, and nothing was sent.
      if (version?.error) throw unverifiedError();
      if (version && (version.createdAt !== createdAt || version.updatedAt !== updatedAt
        || version.task !== task || version.threadId !== threadId)) throw changed();
      if (shared) {
        assertCurrent();
        // A read for confirmation must not adopt peer edits as this page's merge baseline.
        // Queue behind a possible first save before deciding the draft is local.
        const read = () => StorageDb.getRecord('sessions', sessionId, { adopt: false });
        const record = StorageDb.wasSharedSessionStored(sessionId)
          ? await read() : await StorageDb.withSharedLock('state', scope, read, { readOnly: true });
        assertCurrent();
        if (record === null && !StorageDb.wasSharedSessionStored(sessionId)) {
          plan.localOnly = true;
        } else {
          if (!record || record.id !== sessionId || record.accountScopeUnavailable
            || record.accountScopeId !== scope.accountScopeId || record.projectId !== scope.projectId) throw changed();
          // Work another tab runs here (an Undo, a queued input) is not in this
          // view; Background would refuse this delete, so refuse before any is sent.
          if (hasSessionWork(record)) throw busyError();
          if ((record.codexThreadId || '') !== threadId || (empty && isDisplayableSession(record))
            || !Number.isSafeInteger(record.sharedRevision) || record.sharedRevision < 1
            || (version?.revision !== undefined && record.sharedRevision !== version.revision)
            // The session limit deletes only content this view shows. A manual
            // delete names the session the user picked, so it is not compared.
            || (version && !sameStoredContent(getState().sessions.find(session => session.id === sessionId), record))) {
            throw changed();
          }
          // Background deletes only this revision, so a later save still wins.
          plan.expectedRevision = record.sharedRevision;
        }
      }
      return plan;
    } catch (error) {
      // A session deleted to make room is checked before anything is sent:
      // any other failure here means it could not be checked.
      const known = ['shared_session_conflict', 'history_clear_busy', 'session_version_unverified'].includes(error?.code);
      reportDeleteFailure(plan, options.approved === true && !known ? unverifiedError() : error, false, options);
      return;
    }
  }

  function unverifiedError() {
    return Object.assign(new Error('Session version unavailable.'), { code: 'session_version_unverified' });
  }

  // The destructive step of a checked plan. Resolves to the Native cleanup a
  // stored session still needs, or to undefined.
  async function commitDelete(plan, options = {}) {
    const { sessionId, shared, scope, createdAt, threadId, inScope, assertScope, assertCurrent, localOnly } = plan;
    let committed = false;
    try {
      assertCurrent();
      if (localOnly) {
        await StorageDb.discardUnstoredSession(sessionId, { ...scope, createdAt, assertCurrent });
      } else if (shared) {
        // saveState fences the deletion with local tombstones before writing sessions.
        // Only enter that path once the shared transaction has committed.
        const deleted = await StorageDb.deleteRecord('sessions', sessionId,
          { ...scope, expectedRevision: plan.expectedRevision, assertCurrent });
        if (deleted !== true) throw new Error('Unconfirmed session deletion.');
        committed = true;
      }
      if (!inScope()) return;
      assertCurrent();
    } catch (error) {
      reportDeleteFailure(plan, error, committed, options);
      return;
    }

    setState(deleteSession(getState(), sessionId));
    if (!localOnly) await saveState({ deletedSessionIds: [sessionId] });
    if (!inScope()) return;
    applyStateToPanel();
    if (plan.empty || localOnly) {
      if (!options.quiet) showPluginToast(tr('deleteSessionDeletedToast'), { status: 'success', key: plan.toastKey });
      return;
    }
    return { threadId, assertScope, inScope };
  }

  // Uncertain outcomes stay until dismissed; refusals that need no action
  // expire. One key per session, so a retry's result replaces this one. A
  // batch deleted to make room hands the reason to its caller, which reports
  // the whole batch once.
  function reportDeleteFailure(plan, error, committed, options = {}) {
    const uncertain = committed || !['shared_session_conflict', 'history_clear_busy', 'session_version_unverified'].includes(error?.code);
    const message = committed
      ? tx('The saved session was deleted, but this page changed. Its local content was kept.',
        '已删除存储的会话，但当前页面已发生变化，已保留页面中的内容。')
      : error?.code === 'shared_session_conflict'
        // Our own route/account change during the confirm is not another tab.
        ? (plan.inScope()
          ? tx('This session changed in another tab and was not deleted. Check it, then try again.',
            '此会话已在其他标签页中更改，未被删除。请查看后重试。')
          : tx('The project or account changed while you were confirming, so the session was not deleted.',
            '确认期间项目或账号已切换，会话未被删除。'))
        : error?.code === 'history_clear_busy'
          ? tx('This session has active or queued work and was not deleted.', '此会话有正在进行或排队的操作，未被删除。')
          : error?.code === 'session_version_unverified'
            ? tx('Could not check this session before deleting. Nothing was deleted. Try again.', '删除前无法确认该会话的状态，未删除任何内容。请重试。')
            : tx('Could not confirm session deletion. Refresh the page and check your history.', '无法确认会话是否已删除，请刷新页面并检查历史记录。');
    if (options.batch) options.onFailure?.({ message, uncertain });
    else showPluginToast(message, { status: 'warning', sticky: uncertain, key: plan.toastKey });
  }

  // quiet: a cleanup of several sessions reports its success once, not per session.
  async function clearDeletedHistory(sessionId, { threadId, assertScope, inScope }, { quiet = false } = {}) {
    const key = deleteToastKey(sessionId);
    try {
      const response = await sendBackgroundNative({
        method: 'codex.history.clearPlugin',
        params: { sessionId, threadId }
      }, { assertCurrent: assertScope });
      if (!inScope()) return;
      if (!response?.ok) {
        showPluginToast(tr('deleteSessionHistoryFailedToast', { message: response?.error?.message || tr('deleteSessionNativeFailureDetail') }), { status: 'warning', sticky: true, key });
      } else if (response.result?.skipped && response.result?.reason === 'external_agent_history') {
        showPluginToast(tr('deleteSessionExternalAgentHistoryToast'), { status: 'success', key });
      } else if (!quiet) {
        // missing_thread_id (a brand-new or draft-only session) is a plain success.
        showPluginToast(tr('deleteSessionDeletedToast'), { status: 'success', key });
      }
    } catch (error) {
      if (!inScope()) return;
      showPluginToast(tr('deleteSessionHistoryFailedToast', { message: error.message }), { status: 'warning', sticky: true, key });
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
    // title. An empty value, the localized New Session placeholder (or the
    // legacy "New Session" one), or the auto-derived title itself all stay
    // 'auto' — otherwise renaming an empty session would promote the
    // placeholder into a real title (resurrecting the ghost the
    // prune/reuse-guard eliminate) and a no-op blur would freeze an auto title.
    const isCustom = Boolean(cleanTitle) && cleanTitle !== tr('newSessionFallback')
      && !SessionState.isLegacyPlaceholderTitle?.(cleanTitle) && cleanTitle !== derived;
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
      ensureSessionRoom,
      reserveSessionSlot,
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
