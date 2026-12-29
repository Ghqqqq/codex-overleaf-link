(function initCodexOverleafSessionForkController(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CodexOverleafSessionForkController = api;
})(typeof window !== 'undefined' ? window : globalThis, function sessionForkControllerFactory() {
  'use strict';

  function create(deps = {}) {
    const {
      SessionState, getState, setState, getScope, sendBackgroundNative, saveState,
      applyStateToPanel, showPluginToast, tr
    } = deps;

    // Until a fork is added or dropped it holds a place, so a New session
    // started meanwhile counts it (deps.reserveSessionSlot returns the release).
    // A dropped fork gives its place back as soon as that is decided, before
    // its Native thread's cleanup is awaited; this release only backs that up.
    async function forkRunFromNode(runId) {
      const slot = { release: null };
      try {
        return await forkRun(runId, slot);
      } finally {
        slot.release?.();
      }
    }

    async function forkRun(runId, slot) {
      const previousState = getState();
      const skillPreferences = {
        loadCodexLocalSkills: previousState.loadCodexLocalSkills !== false,
        loadCodexOverleafSkills: previousState.loadCodexOverleafSkills !== false,
        codexLocalSkillEnabled: { ...previousState.codexLocalSkillEnabled },
        codexOverleafSkillEnabled: { ...previousState.codexOverleafSkillEnabled }
      };
      const source = findSource(previousState, runId);
      if (!source) return failFork('session_fork_source_missing', tr('forkRunUnavailable'));
      const scope = getScope ? { ...getScope() } : null;
      const requestedActiveId = previousState.activeSessionId;
      // The Native request and copied history must describe the same origin,
      // even when the source session is edited while the request is pending.
      const { session, run, runIndex } = JSON.parse(JSON.stringify(source));
      const sameScope = () => {
        const current = getScope?.();
        return !scope || ['accountScopeId', 'projectId', 'generation'].every(key => current?.[key] === scope[key]);
      };
      const currentSource = () => {
        const current = findSource(getState(), runId);
        return current?.session.id === session.id && current.run.codexTurnId === run.codexTurnId;
      };
      const draftThreadId = run.codexTurnId && run.interruptedDraft?.turnId === run.codexTurnId
        ? run.interruptedDraft.threadId : '';
      // Provider switches replace the session thread, not the selected node's origin.
      const sourceThreadId = String(run.codexThreadId || draftThreadId || session.codexThreadId || '').trim();
      const antigravityTurn = run.executionSnapshot?.providerId === 'antigravity'
        || run.providerId === 'antigravity'
        || sourceThreadId.startsWith('agy:');
      if (antigravityTurn || previousState.providerId === 'antigravity' || session.providerId === 'antigravity') {
        return failFork('antigravity_unsupported_operation',
          tr(antigravityTurn ? 'forkRunUnsupportedAntigravityTurn' : 'forkRunUnsupportedAntigravity'));
      }
      if (run.status === 'running' || !sourceThreadId || !run.codexTurnId) {
        return failFork('session_fork_unavailable', tr('forkRunUnavailable'));
      }
      // A fork is one more session: the same cap dialog as "New session",
      // before any Native thread exists. The source is never offered.
      if (deps.ensureSessionRoom && !await deps.ensureSessionRoom({ excludeIds: [session.id] })) return null;
      if (!sameScope() || !currentSource()) return null;
      slot.release = deps.reserveSessionSlot?.(session.id) || null;
      const releaseSlot = () => {
        const release = slot.release;
        slot.release = null;
        release?.();
      };
      // Every way out once the place is held frees it before anything is
      // awaited, so a count taken meanwhile never includes a dropped fork.
      const drop = async threadId => {
        releaseSlot();
        if (threadId) await clearFork(threadId);
        return null;
      };
      const fail = (code, message) => {
        releaseSlot();
        return failFork(code, message);
      };
      let response;
      try {
        const resolveLocalSkills = deps.captureLocalSkillIdsForFork || deps.getEnabledCodexLocalSkillIds;
        const enabledCodexLocalSkillIds = skillPreferences.loadCodexLocalSkills
          ? captureSkillIds(await resolveLocalSkills?.(skillPreferences)) : [];
        if (!sameScope() || !currentSource()) return drop();
        if (resolveLocalSkills && !Array.isArray(enabledCodexLocalSkillIds)) {
          throw codedError('codex_local_skill_unavailable', tr('forkRunFailed'));
        }
        // The same enabled list as a run, so a skill that is off (Annotated
        // Rewrite by default) never loads into the forked thread.
        const resolveOverleafSkills = deps.captureOverleafSkillIdsForFork;
        const enabledCodexOverleafSkillIds = skillPreferences.loadCodexOverleafSkills
          ? captureSkillIds(await resolveOverleafSkills?.(skillPreferences)) : [];
        if (!sameScope() || !currentSource()) return drop();
        if (resolveOverleafSkills && !Array.isArray(enabledCodexOverleafSkillIds)) {
          throw codedError('codex_overleaf_skill_unavailable', tr('forkRunFailed'));
        }
        response = await sendBackgroundNative({
          method: 'codex.thread.fork',
          params: {
            threadId: sourceThreadId,
            lastTurnId: run.codexTurnId,
            speedTier: session.speedTier,
            loadCodexLocalSkills: skillPreferences.loadCodexLocalSkills,
            loadCodexOverleafSkills: skillPreferences.loadCodexOverleafSkills,
            enabledCodexLocalSkillIds,
            ...(Array.isArray(enabledCodexOverleafSkillIds) ? { enabledCodexOverleafSkillIds } : {})
          }
        });
      } catch (error) {
        if (!sameScope() || !currentSource()) return drop();
        return fail(error?.code || 'session_fork_failed', error?.message || tr('forkRunFailed'));
      }
      if (!sameScope() || !currentSource()) {
        return drop(response?.ok && response.result?.threadId ? response.result.threadId : '');
      }
      if (!response?.ok || !response.result?.threadId) {
        const errorCode = response?.error?.code || 'session_fork_failed';
        const errorMessage = errorCode === 'antigravity_unsupported_operation'
          ? tr('forkRunUnsupportedAntigravity')
          : (response?.error?.message || tr('forkRunFailed'));
        return fail(errorCode, errorMessage);
      }
      // Room was checked before Native answered. Another fork or a new session
      // may have taken the last place since: ask again (the same cap dialog),
      // then append without yielding. Without room the fork's thread goes.
      if (deps.ensureSessionRoom && !hasSessionRoom(getState())
        && (!await deps.ensureSessionRoom({ excludeIds: [session.id] }) || !sameScope() || !currentSource()
          || !hasSessionRoom(getState()))) {
        return drop(response.result.threadId);
      }
      const copiedRuns = session.runs.slice(0, runIndex + 1).map(copyRunSnapshot);
      const titleBase = String(session.title || copiedRuns[0]?.task || tr('newSessionFallback')).trim();
      const mergeBase = getState();
      const forkTitle = buildUniqueForkTitle(mergeBase.sessions, titleBase,
        (title, n) => tr(n > 1 ? 'forkSessionTitleNumbered' : 'forkSessionTitle', { title, n }));
      const forked = SessionState.createSession({
        title: forkTitle,
        titleSource: 'manual',
        runs: copiedRuns,
        task: '',
        mode: session.mode,
        providerId: session.providerId,
        model: session.model,
        reasoningEffort: session.reasoningEffort,
        speedTier: session.speedTier,
        requireReviewing: session.requireReviewing,
        focusFiles: session.focusFiles,
        projectReferenceFiles: session.projectReferenceFiles,
        codexThreadId: response.result.threadId,
        pendingInputs: [],
        forkedFromSessionId: session.id,
        forkedFromRunId: run.id
      });
      // A session change in progress (the New session limit dialog, a switch,
      // a delete) keeps its active session and goes on: the fork joins the
      // list without opening, and the user is told where to find it.
      const sourceStillActive = mergeBase.activeSessionId === requestedActiveId;
      const openLater = sourceStillActive && deps.isSessionTransitioning?.() === true;
      const activeId = sourceStillActive && !openLater ? forked.id : mergeBase.activeSessionId;
      const installed = SessionState.setActiveSession({
        ...mergeBase, sessions: [...(mergeBase.sessions || []), forked]
      }, activeId);
      const installedSnapshot = JSON.stringify(installed);
      const forkSnapshot = JSON.stringify(forked);
      setState(installed);
      // The fork is a session now: it no longer holds a separate place.
      releaseSlot();
      try {
        // Keep the visible composer and active-session owner aligned during save.
        applyStateToPanel();
        await saveState();
      } catch (error) {
        if (sameScope()) {
          const current = getState();
          const currentFork = current.sessions?.find(item => item.id === forked.id);
          // Never erase work entered into the fork after its optimistic insert.
          if (!currentFork || JSON.stringify(currentFork) === forkSnapshot) {
            if (currentFork) {
              if (current === installed && JSON.stringify(current) === installedSnapshot) {
                setState(mergeBase);
              } else {
                const remaining = current.sessions.filter(item => item.id !== forked.id);
                const fallbackId = remaining.some(item => item.id === mergeBase.activeSessionId)
                  ? mergeBase.activeSessionId : remaining[remaining.length - 1]?.id;
                setState(SessionState.setActiveSession({ ...current, sessions: remaining },
                  current.activeSessionId === forked.id ? fallbackId : current.activeSessionId));
              }
              try { applyStateToPanel(); } catch (_renderError) { /* Preserve the original failure and finish cleanup. */ }
            }
            await clearFork(response.result.threadId, forked.id);
          }
          if (sameScope()) showPluginToast(error.message || tr('forkRunFailed'), { status: 'failed', sticky: true });
        }
        throw error;
      }
      // Persistence owns its captured scope. A late result cannot render a new
      // view or delete a thread that may already have been saved in the old one.
      if (!sameScope() || !getState().sessions?.some(item => item.id === forked.id)) return null;
      showPluginToast(openLater ? tr('forkRunReadyInMenu', { title: forked.title }) : tr('forkRunDone'),
        { status: 'completed' });
      return forked;
    }

    // The empty active session counts as taken: a fork that does not become
    // active leaves it as the place the user types next.
    function hasSessionRoom(state) {
      const sessions = (state?.sessions || []).filter(item => SessionState.isDisplayableSession?.(item) !== false);
      const active = SessionState.getActiveSession?.(state);
      const activeEmpty = active && SessionState.isDisplayableSession?.(active) === false ? 1 : 0;
      return sessions.length + activeEmpty < (SessionState.SESSION_LIMIT || 20);
    }

    async function clearFork(threadId, sessionId) {
      try {
        await sendBackgroundNative({ method: 'codex.history.clearPlugin', params: { sessionId, threadId } });
      } catch (_error) { /* Best-effort cleanup must not restore a stale view. */ }
    }

    function failFork(code, message) {
      showPluginToast(message, { status: 'failed', sticky: true });
      throw codedError(code, message);
    }

    return { forkRunFromNode };
  }

  function captureSkillIds(value) {
    return Array.isArray(value) ? [...value] : undefined;
  }

  const FORK_TITLE_MAX_CHARS = 80; // the manual-title limit in sessionState

  // "<title> (fork)", then "(fork 2)"… A fork of a fork keeps one suffix;
  // the thread divider names the direct source. Legacy "<title> (n)" forks
  // lose their number too.
  function buildUniqueForkTitle(sessions = [], sourceTitle = '', format = defaultForkTitle) {
    const fallback = String(sourceTitle || 'New Session').trim() || 'New Session';
    const baseTitle = fallback
      .replace(/\s*\((?:fork|分叉)(?:\s*\d+)?\)$/i, '')
      .replace(/\s*（分叉(?:\s*\d+)?）$/, '')
      .replace(/\s+\(\d+\)$/, '')
      .trim() || fallback;
    const usedTitles = new Set((sessions || []).map(session => String(session?.title || '').trim()));
    for (let index = 1; ; index += 1) {
      let title = String(format(baseTitle, index)).trim();
      const overflow = title.length - FORK_TITLE_MAX_CHARS;
      if (overflow > 0) {
        title = String(format(`${baseTitle.slice(0, Math.max(1, baseTitle.length - overflow - 1))}…`, index)).trim();
      }
      if (!usedTitles.has(title)) return title;
    }
  }

  function defaultForkTitle(title, n) {
    return n > 1 ? `${title} (fork ${n})` : `${title} (fork)`;
  }

  function findSource(state, runId) {
    for (const session of state?.sessions || []) {
      const runIndex = (session.runs || []).findIndex(run => run.id === runId);
      if (runIndex >= 0) return { session, run: session.runs[runIndex], runIndex };
    }
    return null;
  }

  function copyRunSnapshot(run) {
    const copy = JSON.parse(JSON.stringify(run || {}));
    return {
      ...copy,
      id: `fork_${String(copy.id || 'run')}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      forkSnapshot: true,
      forkSourceRunId: String(copy.id || ''),
      attachments: [], appliedOperations: [], undoOperations: [], undoBaseFiles: [],
      undoTrackedChanges: [], undoExpectedFiles: [], undoStatus: '',
      trackedChangeStatus: '', nativeRequestId: '', queueItemId: '', interruptedDraft: undefined
    };
  }

  function codedError(code, message) { const error = new Error(message); error.code = code; return error; }
  return { buildUniqueForkTitle, copyRunSnapshot, create };
});
