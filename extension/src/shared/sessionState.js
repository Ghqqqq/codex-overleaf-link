(function initSessionState(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./i18n'),
      require('./settlementFacts'),
      require('./runInputQueue'),
      require('./selectionContext'),
      require('./chatQuotes'),
      require('./lineReferences'),
      require('./pathRedaction'),
      require('./sessionTitle'),
      require('./runActivityModel'),
      require('./subagentActivityModel'),
      require('./writebackIntent'),
      require('./directoryCleanupProof'),
      require('./undoOperations'),
      require('./contextUsage')
    );
  } else {
    root.CodexOverleafModuleRegistry.define(
      'SessionState',
      ['I18n', 'SettlementFacts', 'RunInputQueue', 'SelectionContext', 'ChatQuotes', 'LineReferences', 'PathRedaction', 'SessionTitle', 'RunActivityModel', 'SubagentActivityModel', 'WritebackIntent', 'DirectoryCleanupProof', 'UndoOperations', 'ContextUsage'],
      factory
    );
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function sessionStateFactory(
  i18n,
  SettlementFacts,
  RunInputQueue,
  SelectionContext,
  ChatQuotes,
  LineReferences,
  PathRedaction,
  SessionTitle,
  RunActivityModel,
  SubagentActivityModel,
  WritebackIntent,
  DirectoryCleanupProof,
  UndoOperations,
  ContextUsage
) {
  'use strict';

  const DEFAULT_PANEL_STATE = {
    mode: 'ask',
    providerId: 'builtin',
    model: 'gpt-5.4',
    reasoningEffort: 'high',
    speedTier: 'standard',
    locale: 'en',
    requireReviewing: true,
    autoOpen: true,
    preloadProjectContext: true,
    loadCodexLocalSkills: true,
    loadCodexOverleafSkills: true,
    codexOverleafSkillEnabled: {},
    codexLocalSkillEnabled: {},
    theme: 'dark',
    panelWidth: 380,
    task: '',
    focusFiles: [],
    session: null,
    runs: [],
    sessions: [],
    activeSessionId: '',
    customInstructionsByProject: {}
  };

  const VALID_MODES = new Set(['ask', 'auto']);
  // Keep the persisted/session-level contract aligned with the model picker
  // and native provider bridge. Custom providers can explicitly disable
  // reasoning (`none`) or expose the lightest Codex tier (`minimal`). Dropping
  // either value here silently restores the global `high` default after the
  // user has selected it in the composer.
  const VALID_REASONING = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  const VALID_SPEED_TIERS = new Set(['standard', 'fast']);
  const VALID_LOCALES = new Set(['en', 'zh']);
  // 'overleaf' follows the Overleaf editor beside the panel (themeController).
  const VALID_THEMES = new Set(['dark', 'light', 'auto', 'overleaf']);
  const VALID_EVENT_STATUSES = new Set(['info', 'running', 'completed', 'failed', 'warning', 'blocked', 'skipped', 'pending']);
  const VALID_TITLE_SOURCES = new Set(['auto', 'manual']);
  // `needs_review` is the §7 settlement state surfaced when Accept/Undo cannot
  // prove a clean post-action state. It is non-terminal for UI purposes: both
  // Accept and Undo remain visible AND actionable so the user can inspect
  // Overleaf and reconcile. Step 3 (terminal payload cleanup) intentionally
  // does NOT empty refs for `needs_review` — the user is supposed to retry.
  const VALID_TRACKED_CHANGE_STATUS = new Set([
    'pending',
    'accepted',
    'rejected',
    'needs_review'
  ]);
  const TERMINAL_TRACKED_CHANGE_STATUS = new Set(['accepted', 'rejected']);
  const LEGACY_DEFAULT_SESSION_TITLE = 'New task';
  // Sessions a project keeps. A new or forked session that would exceed it
  // first deletes one the user picks (sessionManager); nothing is dropped silently.
  const SESSION_LIMIT = 20;
  // A session changed in shared storage this recently may be open in another
  // tab, so it is never offered for deletion to make room.
  const RECENT_SHARED_CHANGE_MS = 10 * 60 * 1000;
  const BUSY_RUN_STATUSES = new Set(['running', 'queued']);
  const BUSY_INPUT_STATUSES = new Set(['queued', 'claimed', 'executing', 'steering']);
  const SESSION_AUTO_TITLE_CHARS = 24;
  const MAX_RUN_EVENTS = 300;
  const CUSTOM_INSTRUCTIONS_MAX_CHARS = 12000;
  const PROJECT_PREF_KEY_MAX_CHARS = 160;
  const STORAGE_DEFAULT_LIMITS = {
    maxSessions: 12,
    maxRunsPerSession: 10,
    maxEventsPerRun: 120,
    maxUndoRunsPerSession: 2,
    maxUndoBytesPerRun: 320 * 1024,
    targetBytes: 4 * 1024 * 1024,
    // Stream events carry accumulated assistant/reasoning text in `title`.
    // Keep one provider-sized response intact; the 4 MiB state target below
    // remains the aggregate history guard and prunes older events when needed.
    titleChars: 128 * 1024,
    detailChars: 3000,
    reportDetailChars: 64000,
    historyChars: 1800,
    taskChars: 12000,
    sessionTitleChars: 80,
    statusTextChars: 800,
    attachmentPreviewChars: 768 * 1024
  };
  const STORAGE_AGGRESSIVE_LIMITS = {
    maxSessions: 4,
    maxRunsPerSession: 3,
    maxEventsPerRun: 20,
    maxUndoRunsPerSession: 1,
    maxUndoBytesPerRun: 160 * 1024,
    targetBytes: 768 * 1024,
    titleChars: 1000,
    detailChars: 300,
    reportDetailChars: 16000,
    historyChars: 400,
    taskChars: 2000,
    sessionTitleChars: 80,
    statusTextChars: 400,
    attachmentPreviewChars: 160 * 1024
  };
  const SECRET_REDACTION_PATTERNS = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gi,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\b(?:sk|pk)-[A-Za-z0-9][A-Za-z0-9_-]{7,}\b/g,
    /\b(?:api[_-]?key|token|password|passwd|secret)\b\s*[:=]\s*["']?[^"'\s,;]+["']?/gi
  ];
  function normalizePanelState(input = {}, options = {}) {
    const state = {
      ...DEFAULT_PANEL_STATE,
      ...input
    };

    state.mode = normalizeMode(state.mode);
    state.reasoningEffort = normalizeReasoning(state.reasoningEffort);
    if (!VALID_SPEED_TIERS.has(state.speedTier)) {
      state.speedTier = DEFAULT_PANEL_STATE.speedTier;
    }
    state.providerId = typeof state.providerId === 'string' && state.providerId.trim()
      ? state.providerId.trim()
      : 'builtin';
    if (!VALID_LOCALES.has(state.locale)) {
      state.locale = DEFAULT_PANEL_STATE.locale;
    }
    state.requireReviewing = state.requireReviewing !== false;
    state.autoOpen = state.autoOpen !== false;
    state.loadCodexLocalSkills = state.loadCodexLocalSkills !== false;
    state.loadCodexOverleafSkills = state.loadCodexOverleafSkills !== false;
    state.codexOverleafSkillEnabled = normalizeCodexOverleafSkillEnabled(state.codexOverleafSkillEnabled);
    state.codexLocalSkillEnabled = normalizeCodexLocalSkillEnabled(state.codexLocalSkillEnabled);
    state.theme = VALID_THEMES.has(state.theme) ? state.theme : 'dark';
    state.panelWidth = normalizePanelWidth(state.panelWidth);
    state.task = typeof state.task === 'string' ? state.task : '';
    state.model = typeof state.model === 'string' && state.model ? state.model : DEFAULT_PANEL_STATE.model;
    state.customInstructionsByProject = normalizeCustomInstructionsByProject(state.customInstructionsByProject);
    state.composerAttachments = normalizeComposerAttachmentsForPersistence(state.composerAttachments);
    const localizedOptions = { ...options, locale: state.locale };
    state.runs = normalizeRuns(state.runs, localizedOptions);
    state.sessions = normalizeSessions(state, input, localizedOptions);
    state.activeSessionId = resolveActiveSessionId(state.sessions, input.activeSessionId);
    state.sessions = pruneHiddenEmptySessions(state.sessions, state.activeSessionId);

    return mirrorActiveSession(state);
  }

  // Drop empty (non-displayable) sessions that are not the active one. Empty
  // sessions never appear in the list yet still consume the storage cap, so they
  // would otherwise accumulate and evict real history. The active session is
  // always kept (even when empty) so the user is never left with nothing.
  function pruneHiddenEmptySessions(sessions, activeSessionId) {
    if (!Array.isArray(sessions) || sessions.length <= 1) {
      return sessions;
    }
    const kept = sessions.filter(session =>
      session.id === activeSessionId || isDisplayableSession(session));
    return kept.length ? kept : sessions;
  }

  function normalizeSessions(state, input, options = {}) {
    const explicitSessions = Array.isArray(input.sessions) ? input.sessions : [];
    const sessions = explicitSessions
      .filter(session => session && typeof session.id === 'string')
      .map(session => normalizeSession(session, state, options));

    if (sessions.length) {
      // Never drop a session here: a dropped record stayed in storage and on
      // the dashboard. SESSION_LIMIT is enforced when a session is created or
      // forked, through the normal delete path (sessionManager). A store that
      // already holds more (older versions hid them) keeps them all until the
      // user agrees to a one-time cleanup that names each one.
      return sessions;
    }

    const legacySession = input.session?.id ? input.session : createSession();
    return [normalizeSession({
      ...legacySession,
      task: state.task,
      mode: state.mode,
      providerId: state.providerId,
      model: state.model,
      reasoningEffort: state.reasoningEffort,
      speedTier: state.speedTier,
      requireReviewing: state.requireReviewing,
      focusFiles: normalizeFocusFiles(state.focusFiles || legacySession.focusFiles),
      runs: state.runs,
      title: legacySession.title || deriveSessionTitle(state.runs, state.task),
      titleSource: legacySession.titleSource,
      updatedAt: legacySession.updatedAt
    }, state, options)];
  }

  function normalizeSession(session, fallbackState = DEFAULT_PANEL_STATE, options = {}) {
    const history = normalizeHistoryEntries(session.history);
    const normalizedRuns = normalizeRuns(session.runs, options);
    const runs = normalizedRuns.length ? normalizedRuns : recoverRunsFromHistory(session, history);
    for (const run of runs) pruneRunRecoveryScope(run, session);

    const rawTitle = typeof session.title === 'string' ? session.title.trim() : '';
    const derivedTitle = deriveSessionTitle(runs, session.task);
    const titleSource = normalizeTitleSource(session.titleSource, rawTitle, derivedTitle);
    const title = normalizeSessionTitle(rawTitle, derivedTitle, titleSource);

    return {
      id: session.id,
      title,
      titleSource,
      createdAt: typeof session.createdAt === 'string' ? session.createdAt : new Date().toISOString(),
      updatedAt: typeof session.updatedAt === 'string' ? session.updatedAt : new Date().toISOString(),
      history,
      runs,
      task: sanitizeAssistantVisibleText(session.task),
      mode: normalizeMode(session.mode, fallbackState.mode),
      providerId: typeof session.providerId === 'string' && session.providerId.trim()
        ? session.providerId.trim()
        : (fallbackState.providerId || 'builtin'),
      model: typeof session.model === 'string' && session.model ? session.model : fallbackState.model,
      reasoningEffort: VALID_REASONING.has(session.reasoningEffort)
        ? session.reasoningEffort
        : fallbackState.reasoningEffort,
      speedTier: VALID_SPEED_TIERS.has(session.speedTier)
        ? session.speedTier
        : fallbackState.speedTier,
      requireReviewing: session.requireReviewing !== false,
      focusFiles: normalizeFocusFiles(session.focusFiles),
      selectionContext: SelectionContext.normalize(session.selectionContext),
      chatQuotes: ChatQuotes.normalizeList(session.chatQuotes),
      projectReferenceFiles: normalizeProjectReferenceFiles(session.projectReferenceFiles),
      codexThreadId: typeof session.codexThreadId === 'string' ? session.codexThreadId : '',
      contextUsage: ContextUsage.normalize(session.contextUsage),
      forkedFromSessionId: typeof session.forkedFromSessionId === 'string' ? session.forkedFromSessionId : '',
      forkedFromRunId: typeof session.forkedFromRunId === 'string' ? session.forkedFromRunId : '',
      pendingInputs: normalizePendingInputs(
        session.pendingInputs,
        options.restoreRunningRuns === true,
        {
          ...fallbackState,
          ...session,
          focusFiles: normalizeFocusFiles(session.focusFiles)
        }
      )
    };
  }

  function recoverRunsFromHistory(session, history) {
    if (!Array.isArray(history) || !history.length) {
      return [];
    }
    return normalizeRuns(history.map((entry, index) => {
      const task = typeof entry?.task === 'string' && entry.task.trim()
        ? entry.task.trim()
        : (typeof session.task === 'string' && session.task.trim() ? session.task.trim() : 'untitled task');
      const timestamp = typeof entry?.at === 'string' ? entry.at : session.updatedAt;
      const result = typeof entry?.result === 'string' && entry.result.trim()
        ? entry.result.trim()
        : '这轮任务有历史记录，但没有保存详细结果。';
      return {
        id: `recovered_${session.id}_${index}`,
        task,
        mode: session.mode,
        providerId: session.providerId || 'builtin',
        model: session.model,
        reasoningEffort: session.reasoningEffort,
        speedTier: session.speedTier,
        status: 'completed',
        statusText: '已处理',
        startedAt: timestamp,
        finishedAt: timestamp,
        events: [{
          title: '本轮完成报告',
          status: 'completed',
          kind: 'report',
          timestamp,
          detail: {
            '结论': result
          }
        }]
      };
    }));
  }

  function resolveActiveSessionId(sessions, activeSessionId) {
    if (typeof activeSessionId === 'string' && sessions.some(session => session.id === activeSessionId)) {
      return activeSessionId;
    }
    return sessions[sessions.length - 1]?.id || createSession().id;
  }

  function mirrorActiveSession(state) {
    const active = getActiveSession(state);
    if (!active) {
      const session = createSession({
        mode: state.mode,
        providerId: state.providerId,
        model: state.model,
        reasoningEffort: state.reasoningEffort,
        speedTier: state.speedTier,
        requireReviewing: state.requireReviewing
      });
      state.sessions = [session];
      state.activeSessionId = session.id;
      return mirrorActiveSession(state);
    }

    state.session = {
      id: active.id,
      history: Array.isArray(active.history) ? active.history.slice(-10) : [],
      focusFiles: normalizeFocusFiles(active.focusFiles),
      projectReferenceFiles: normalizeProjectReferenceFiles(active.projectReferenceFiles),
      codexThreadId: active.codexThreadId || '',
      contextUsage: ContextUsage.normalize(active.contextUsage),
      providerId: state.providerId || 'builtin'
    };
    state.runs = Array.isArray(active.runs) ? active.runs : [];
    state.task = typeof active.task === 'string' ? active.task : '';
    state.focusFiles = normalizeFocusFiles(active.focusFiles);
    state.selectionContext = SelectionContext.normalize(active.selectionContext);
    state.chatQuotes = ChatQuotes.normalizeList(active.chatQuotes);
    state.mode = normalizeMode(active.mode);
    state.requireReviewing = active.requireReviewing !== false;

    return state;
  }

  function createSession(overrides = {}) {
    const runs = Array.isArray(overrides.runs) ? normalizeRuns(overrides.runs) : [];
    const rawTitle = typeof overrides.title === 'string' ? overrides.title.trim() : '';
    const derivedTitle = deriveSessionTitle(runs, overrides.task || rawTitle);
    const titleSource = VALID_TITLE_SOURCES.has(overrides.titleSource)
      ? overrides.titleSource
      : (rawTitle && rawTitle !== LEGACY_DEFAULT_SESSION_TITLE ? 'manual' : 'auto');
    return {
      id: `session_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      title: normalizeSessionTitle(rawTitle, derivedTitle, titleSource),
      titleSource,
      createdAt: overrides.createdAt || new Date().toISOString(),
      updatedAt: overrides.updatedAt || new Date().toISOString(),
      history: normalizeHistoryEntries(overrides.history),
      runs,
      task: sanitizeAssistantVisibleText(overrides.task),
      mode: normalizeMode(overrides.mode),
      providerId: typeof overrides.providerId === 'string' && overrides.providerId.trim()
        ? overrides.providerId.trim()
        : 'builtin',
      model: typeof overrides.model === 'string' && overrides.model ? overrides.model : DEFAULT_PANEL_STATE.model,
      reasoningEffort: VALID_REASONING.has(overrides.reasoningEffort)
        ? overrides.reasoningEffort
        : DEFAULT_PANEL_STATE.reasoningEffort,
      speedTier: VALID_SPEED_TIERS.has(overrides.speedTier)
        ? overrides.speedTier
        : DEFAULT_PANEL_STATE.speedTier,
      requireReviewing: overrides.requireReviewing !== false,
      focusFiles: normalizeFocusFiles(overrides.focusFiles),
      selectionContext: SelectionContext.normalize(overrides.selectionContext),
      chatQuotes: ChatQuotes.normalizeList(overrides.chatQuotes),
      projectReferenceFiles: normalizeProjectReferenceFiles(overrides.projectReferenceFiles),
      codexThreadId: typeof overrides.codexThreadId === 'string' ? overrides.codexThreadId : '',
      contextUsage: ContextUsage.normalize(overrides.contextUsage),
      forkedFromSessionId: typeof overrides.forkedFromSessionId === 'string' ? overrides.forkedFromSessionId : '',
      forkedFromRunId: typeof overrides.forkedFromRunId === 'string' ? overrides.forkedFromRunId : '',
      pendingInputs: normalizePendingInputs(overrides.pendingInputs)
    };
  }

  function recordSessionResult(session, entry) {
    const base = session?.id ? session : createSession();
    const task = sanitizeAssistantVisibleText(entry?.task) || 'untitled task';
    const result = sanitizeAssistantVisibleText(entry?.result || entry?.status) || 'completed';
    return {
      ...base,
      id: base.id,
      titleSource: VALID_TITLE_SOURCES.has(base.titleSource) ? base.titleSource : 'auto',
      history: [
        ...(Array.isArray(base.history) ? base.history : []),
        {
          task,
          result,
          at: entry?.at || new Date().toISOString()
        }
      ].slice(-10),
      updatedAt: entry?.at || new Date().toISOString()
    };
  }

  function getActiveSession(state) {
    return (state?.sessions || []).find(session => session.id === state.activeSessionId) || null;
  }

  function updateActiveSession(state, patch) {
    const activeSessionId = state.activeSessionId;
    const sessions = (state.sessions || []).map(session => {
      if (session.id !== activeSessionId) {
        return session;
      }
      const next = {
        ...session,
        ...patch,
        updatedAt: patch.updatedAt || new Date().toISOString()
      };
      if (
        session.titleSource === 'manual' &&
        patch.titleSource !== 'manual' &&
        Object.prototype.hasOwnProperty.call(patch, 'title')
      ) {
        next.title = session.title;
        next.titleSource = 'manual';
      } else if (session.titleSource === 'auto' && patch.titleSource !== 'manual'
        && typeof patch.title === 'string' && patch.title.trim() && session.runs?.length
        && SessionTitle.isGeneric(sanitizeAutoTitle(patch.title))
        && !SessionTitle.isGeneric(sanitizeAutoTitle(session.title))) {
        next.title = session.title;
        next.titleSource = 'auto';
      }
      return normalizeSession({
        ...next
      }, state);
    });
    return mirrorActiveSession({
      ...state,
      sessions
    });
  }

  // Composer input changes only the draft on an already normalized state.
  // Keep live run/event objects intact so typing cannot detach their writers.
  function updateActiveSessionDraft(state, task) {
    const active = getActiveSession(state);
    if (!active) {
      return mirrorActiveSession({ ...state });
    }
    const draft = sanitizeAssistantVisibleText(task);
    if (draft === active.task && draft === state.task) {
      return state;
    }
    const rawTitle = typeof active.title === 'string' ? active.title.trim() : '';
    const derivedTitle = deriveSessionTitle(active.runs, task);
    const titleSource = normalizeTitleSource(active.titleSource, rawTitle, derivedTitle);
    const next = {
      ...active,
      task: draft,
      updatedAt: new Date().toISOString(),
      title: normalizeSessionTitle(rawTitle, derivedTitle, titleSource),
      titleSource
    };
    return {
      ...state,
      sessions: state.sessions.map(session => session === active ? next : session),
      task: next.task
    };
  }

  function setActiveSession(state, sessionId) {
    if (!(state.sessions || []).some(session => session.id === sessionId)) {
      return mirrorActiveSession(state);
    }
    return mirrorActiveSession({
      ...state,
      activeSessionId: sessionId
    });
  }

  function deleteSession(state, sessionId) {
    const sessions = state.sessions || [];
    if (!sessions.some(session => session.id === sessionId)) {
      return mirrorActiveSession(state);
    }

    const remaining = sessions.filter(session => session.id !== sessionId);
    if (!remaining.length) {
      const replacement = createSession({
        mode: state.mode,
        providerId: state.providerId,
        model: state.model,
        reasoningEffort: state.reasoningEffort,
        speedTier: state.speedTier,
        requireReviewing: state.requireReviewing
      });
      return mirrorActiveSession({
        ...state,
        sessions: [replacement],
        activeSessionId: replacement.id
      });
    }

    const activeSessionId = state.activeSessionId === sessionId
      ? getMostRecentSession(remaining).id
      : state.activeSessionId;

    return mirrorActiveSession({
      ...state,
      sessions: remaining,
      activeSessionId
    });
  }

  function getMostRecentSession(sessions) {
    return sessions.reduce((latest, session) => {
      const latestTime = Date.parse(latest.updatedAt || latest.createdAt || '');
      const sessionTime = Date.parse(session.updatedAt || session.createdAt || '');
      if (Number.isNaN(latestTime)) {
        return session;
      }
      if (Number.isNaN(sessionTime)) {
        return latest;
      }
      return sessionTime >= latestTime ? session : latest;
    }, sessions[0]);
  }

  // Last use = the later of creation and the latest run start/finish. Renames
  // and draft keystrokes bump updatedAt, so they must not reorder the switcher
  // or shield a session from the cap. A fork counts from its own creation.
  function getSessionActivityTime(session) {
    let latest = Date.parse(session?.createdAt || '');
    if (!Number.isFinite(latest)) latest = 0;
    for (const run of Array.isArray(session?.runs) ? session.runs : []) {
      for (const value of [run?.startedAt, run?.finishedAt]) {
        const time = Date.parse(value || '');
        if (Number.isFinite(time) && time > latest) latest = time;
      }
    }
    return latest;
  }

  function hasActiveSessionWork(session) {
    return (Array.isArray(session?.runs) ? session.runs : []).some(run => BUSY_RUN_STATUSES.has(run?.status)
      || run?.undoStatus === 'running' || run?.retryingWriteback)
      || (Array.isArray(session?.pendingInputs) ? session.pendingInputs : []).some(item => BUSY_INPUT_STATUSES.has(item?.status));
  }

  // The least recently used sessions that may be deleted to make room, oldest
  // first: never an excluded one (the active or fork source), the session
  // another tab last opened in this project (options.activeSessionByProject),
  // one changed in shared storage in the last ten minutes (options.shared; by
  // this view's copy or the stored record's, options.storedUpdatedAt[id]),
  // or one with running, queued or undo work. Ties keep creation order.
  function pickSessionsToEvict(sessions, count, options = {}) {
    const peerActiveId = options.projectId && options.activeSessionByProject
      && typeof options.activeSessionByProject === 'object'
      ? options.activeSessionByProject[options.projectId] : '';
    const excluded = new Set([...(options.excludeIds || []), peerActiveId]
      .filter(id => typeof id === 'string' && id));
    const isBusy = typeof options.isBusy === 'function' ? options.isBusy : () => false;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const stored = options.storedUpdatedAt && typeof options.storedUpdatedAt === 'object' ? options.storedUpdatedAt : {};
    const changedRecently = session => options.shared === true
      && [session.updatedAt, stored[session.id]].some(value => now - Date.parse(value || '') < RECENT_SHARED_CHANGE_MS);
    return (Array.isArray(sessions) ? sessions : [])
      .map((session, index) => ({ session, index }))
      .filter(({ session }) => session?.id && !excluded.has(session.id) && isDisplayableSession(session)
        && !hasActiveSessionWork(session) && !isBusy(session) && !changedRecently(session))
      .map(entry => ({ ...entry, time: getSessionActivityTime(entry.session) }))
      .sort((a, b) => a.time - b.time || a.index - b.index)
      .slice(0, Math.max(0, Number(count) || 0))
      .map(entry => entry.session);
  }

  function pickSessionToEvict(sessions, options = {}) {
    return pickSessionsToEvict(sessions, 1, options)[0] || null;
  }

  // Native keeps Antigravity's own history (`agy:` threads). Decide from the
  // session record, never from the panel's active provider.
  function isAntigravitySession(session) {
    const threadId = typeof session?.codexThreadId === 'string' ? session.codexThreadId.trim() : '';
    if (threadId) return threadId.startsWith('agy:');
    return String(session?.providerId || '').trim() === 'antigravity';
  }

  function deriveSessionTitle(runs, task) {
    return SessionTitle.derive(runs, task, { sanitize: sanitizeAssistantVisibleText, maxChars: SESSION_AUTO_TITLE_CHARS });
  }

  // Rename a session with the placeholder/derived-title ghost guard (mirrors
  // the in-panel header rename): committing the localized "New Session"
  // placeholder or the auto-derived title must NOT promote the session to a
  // manual title — that would resurrect the empty-session ghosts the
  // normalize-prune eliminates and freeze one locale's literal as the title.
  function renameSession(state, sessionId, rawTitle, options = {}) {
    const sessions = Array.isArray(state?.sessions) ? state.sessions : [];
    const target = sessions.find(session => session && session.id === sessionId);
    if (!target) {
      return normalizePanelState(state);
    }
    const cleanTitle = String(rawTitle || '').trim().slice(0, 80);
    const derived = deriveSessionTitle(target.runs, target.task);
    const placeholder = String(options.placeholderTitle || '').trim();
    const isCustom = Boolean(cleanTitle)
      && (!placeholder || cleanTitle !== placeholder)
      && !isLegacyPlaceholderTitle(cleanTitle)
      && cleanTitle !== derived;
    return normalizePanelState({
      ...state,
      sessions: sessions.map(session => (session && session.id === sessionId
        ? { ...session, title: isCustom ? cleanTitle : derived, titleSource: isCustom ? 'manual' : 'auto' }
        : session))
    });
  }

  // Releases before 2.8.5 showed an untitled session as "New Session".
  // Committing that legacy placeholder is not a custom title either; titles
  // already stored are never rewritten.
  const LEGACY_PLACEHOLDER_TITLES = new Set(['New Session']);
  function isLegacyPlaceholderTitle(title) {
    return LEGACY_PLACEHOLDER_TITLES.has(String(title || '').trim());
  }

  function normalizeTitleSource(value, rawTitle, derivedTitle) {
    if (VALID_TITLE_SOURCES.has(value)) {
      return value;
    }
    if (rawTitle && rawTitle !== LEGACY_DEFAULT_SESSION_TITLE && rawTitle !== derivedTitle) {
      return 'manual';
    }
    return 'auto';
  }

  function normalizeSessionTitle(rawTitle, derivedTitle, titleSource) {
    if (titleSource === 'manual') {
      return normalizeTextField(rawTitle === LEGACY_DEFAULT_SESSION_TITLE ? '' : rawTitle, STORAGE_DEFAULT_LIMITS.sessionTitleChars);
    }
    const current = sanitizeAutoTitle(rawTitle === LEGACY_DEFAULT_SESSION_TITLE ? '' : rawTitle);
    if (!current || SessionTitle.isGeneric(current)) return derivedTitle || current || '';
    if (current.endsWith('…') && derivedTitle.startsWith(current.slice(0, -1))) return derivedTitle;
    return current;
  }

  function sanitizeAutoTitle(value) {
    return SessionTitle.fromPrompt(value, { sanitize: sanitizeAssistantVisibleText, maxChars: SESSION_AUTO_TITLE_CHARS });
  }

  function isDisplayableSession(session) {
    if (!session?.id) {
      return false;
    }
    const hasTask = typeof session.task === 'string' && session.task.trim().length > 0;
    const hasQuotes = Array.isArray(session.chatQuotes) && session.chatQuotes.length > 0;
    const hasRuns = Array.isArray(session.runs) && session.runs.length > 0;
    const hasHistory = Array.isArray(session.history) && session.history.length > 0;
    const title = typeof session.title === 'string' ? session.title.trim() : '';
    const hasRealTitle = title.length > 0 && title !== LEGACY_DEFAULT_SESSION_TITLE;
    return hasTask || hasQuotes || hasRuns || hasHistory || hasRealTitle;
  }

  function selectVisibleSessionsForList(sessions, activeSessionId, options = {}) {
    const maxVisible = Number.isFinite(options.maxVisible) && options.maxVisible > 0
      ? Math.floor(options.maxVisible)
      : 3;
    const displayable = (Array.isArray(sessions) ? sessions : []).filter(isDisplayableSession);
    if (options.showAll || displayable.length <= maxVisible) {
      return displayable.slice().reverse();
    }

    const pinnedSessionIds = Array.isArray(options.pinnedSessionIds)
      ? options.pinnedSessionIds.filter(Boolean)
      : [];
    const recent = displayable.slice(-maxVisible).reverse();
    if (pinnedSessionIds.length) {
      const selected = [];
      const pushSession = session => {
        if (session && !selected.some(item => item.id === session.id)) {
          selected.push(session);
        }
      };
      pushSession(displayable.find(session => session.id === activeSessionId));
      for (const pinnedId of pinnedSessionIds) {
        pushSession(displayable.find(session => session.id === pinnedId));
      }
      for (const session of recent) {
        pushSession(session);
      }
      return selected.slice(0, maxVisible);
    }

    if (!activeSessionId || recent.some(session => session.id === activeSessionId)) {
      return recent;
    }

    const active = displayable.find(session => session.id === activeSessionId);
    if (!active) {
      return recent;
    }
    return [active, ...recent.filter(session => session.id !== activeSessionId).slice(0, maxVisible - 1)];
  }

  function normalizeRuns(runs, options = {}) {
    return (Array.isArray(runs) ? runs : [])
      .filter(run => run && typeof run.id === 'string')
      .map(run => normalizeRun(run, options))
      .slice(-20);
  }

  function recordedRunFailure(run) {
    const event = [...(Array.isArray(run?.events) ? run.events : [])].reverse()
      .find(item => item && item.kind !== 'technical' && item.subagent !== true);
    if (!event || event.status !== 'failed' || (event.kind && event.kind !== 'activity')
      || event.streamRole || event.streamKey || event.guidanceId) return null;
    if (!['Codex returned a result, but local post-processing of this run failed.',
      'Codex 已经返回了结果，但本地处理这一轮时出错了。'].includes(event.title)) return null;
    const meta = RunActivityModel.capture(event);
    // Capture encodes even an unscoped local event as [threadId, turnId].
    const scoped = meta?.scope && meta.scope !== JSON.stringify(['', '']);
    if (meta?.kind !== 'notice' || meta.state !== 'failed' || meta.id || scoped || meta.noticeSource) return null;
    const ended = Date.parse(event.timestamp), started = Date.parse(run.startedAt);
    if (!Number.isFinite(ended) || (Number.isFinite(started) && ended < started)) return null;
    return event;
  }

  // On restore only: a run that already finished (finishedAt plus a terminal
  // report as its last visible event) but was persisted as running by a stale
  // status write. Live retries also carry an old finishedAt, so never in memory.
  function recoverSettledRunningRun(run) {
    if (run?.status !== 'running' || !Number.isFinite(Date.parse(run.finishedAt))) return run;
    const last = [...(Array.isArray(run.events) ? run.events : [])].reverse()
      .find(item => item && item.kind !== 'technical' && item.subagent !== true);
    if (last?.kind !== 'report' || !['completed', 'failed'].includes(last.status)
      || Date.parse(last.timestamp) > Date.parse(run.finishedAt)) return run;
    return { ...run, status: last.status };
  }

  function recoverRecordedRunFailure(run, locale = i18n.DEFAULT_LOCALE) {
    if (run?.status !== 'running') return run;
    const event = recordedRunFailure(run);
    if (!event) return run;
    // This acknowledgement is emitted only by the parent's terminal catch.
    // It survives a render failure that prevented the old owner from settling.
    return { ...run, status: 'failed',
      statusText: i18n.t(locale, 'processedFailed', { elapsed: '' }).trim(),
      finishedAt: Number.isFinite(Date.parse(run.finishedAt)) ? run.finishedAt : event.timestamp };
  }

  function pruneRunRecoveryScope(run, session = {}) {
    const wrongAccount = proof => Object.prototype.hasOwnProperty.call(session, 'accountScopeId')
      && proof.accountScopeId !== session.accountScopeId;
    const wrongProject = value => Boolean(session.projectId && value !== session.projectId);
    if (run.pendingDirectoryCleanup && (run.pendingDirectoryCleanup.sessionId !== session.id
      || wrongAccount(run.pendingDirectoryCleanup) || wrongProject(run.pendingDirectoryCleanup.projectId))) delete run.pendingDirectoryCleanup;
    applyTrackedChangeStatus(run, run.trackedChangeStatus);
  }

  function normalizeRecoveryRetention(value) {
    if (value?.state !== 'omitted') return undefined;
    return { state: 'omitted', reason: ['run-budget', 'session-budget', 'fallback', 'invalid'].includes(value.reason)
      ? value.reason : 'invalid', bytes: Number.isSafeInteger(value.bytes) && value.bytes >= 0 ? value.bytes : 0,
      ...(value.directoryCleanup === true ? { directoryCleanup: true, ...(value.coreRetained === true ? { coreRetained: true } : {}) } : {}) };
  }

  // Normalization makes UI copies of the same record. This identity is page-local:
  // it never travels through JSON/storage and is never shared by a replacement run.
  const runIdentities = new WeakMap();
  function sameRunIdentity(left, right) {
    return Boolean(left && right && (left === right
      || (runIdentities.has(left) && runIdentities.get(left) === runIdentities.get(right))));
  }

  function normalizeRun(run, options = {}) {
    const sourceRun = run;

    if (options.restoreRunningRuns === true || options.recoverSettledRuns === true) run = recoverSettledRunningRun(run);
    run = recoverRecordedRunFailure(run, options.locale);
    const shouldStopRestoredRun = options.restoreRunningRuns === true && run.status === 'running';
    const locale = options.locale || i18n.DEFAULT_LOCALE;
    const events = normalizeRunEvents(run.events);
    if (shouldStopRestoredRun) {
      // v1.7.5: a reload-orphaned run is 'interrupted', not 'failed' — nothing
      // went wrong with the task itself. The notice is a report-kind event
      // carrying a retryable failure code so the recovery-action registry
      // offers "Edit & resend" right on the card.
      events.push({
        title: i18n.t(locale, 'restoredRunStoppedTitle'),
        status: 'failed',
        kind: 'report',
        detail: i18n.t(locale, 'restoredRunStoppedDetail'),
        detailStructured: {
          conclusion: i18n.t(locale, 'restoredRunStoppedDetail'),
          conclusionSource: { origin: 'product', key: 'reload_interrupted' },
          // Ask forbids writeback; an interrupted Auto run has no zero-write proof.
          meta: run.mode === 'ask' ? [{ key: 'writeResult', value: 'wrote 0 items, skipped 0 items' }] : []
        },
        failure: { code: 'native_request_failed', source: 'panel_reload' },
        timestamp: new Date().toISOString()
      });
    }

    const normalized = {
      id: run.id,
      task: sanitizeAssistantVisibleText(run.task) || 'untitled task',
      mode: typeof run.mode === 'string' ? run.mode : '',
      providerId: typeof run.providerId === 'string' && run.providerId ? run.providerId : 'builtin',
      providerName: typeof run.providerName === 'string' ? run.providerName : '',
      providerRevision: Number.isFinite(Number(run.providerRevision)) ? Number(run.providerRevision) : 0,
      providerEndpointHost: typeof run.providerEndpointHost === 'string' ? run.providerEndpointHost : '',
      model: typeof run.model === 'string' ? run.model : '',
      reasoningEffort: typeof run.reasoningEffort === 'string' ? run.reasoningEffort : '',
      speedTier: typeof run.speedTier === 'string' ? run.speedTier : '',
      status: shouldStopRestoredRun ? 'interrupted' : normalizeRunStatus(run.status, run),
      statusText: shouldStopRestoredRun ? i18n.t(locale, 'restoredRunStoppedStatus') : sanitizeAssistantVisibleText(run.statusText),
      runProjectId: normalizeProjectPrefKey(run.runProjectId),
      startedAt: typeof run.startedAt === 'string' ? run.startedAt : '',
      finishedAt: shouldStopRestoredRun ? new Date().toISOString() : typeof run.finishedAt === 'string' ? run.finishedAt : '',
      events: events.slice(-MAX_RUN_EVENTS),
      ...(run.subagents?.length ? { subagents: SubagentActivityModel.normalize(run.subagents, sanitizeAssistantVisibleText) } : {}),
      attachments: normalizeRunAttachments(run.attachments, STORAGE_DEFAULT_LIMITS),
      appliedOperations: Array.isArray(run.appliedOperations) ? run.appliedOperations : [],
      undoOperations: Array.isArray(run.undoOperations) ? run.undoOperations : [],
      undoBaseFiles: normalizeRunFiles(run.undoBaseFiles),
      undoTrackedChanges: normalizeRunTrackedChanges(run.undoTrackedChanges),
      undoExpectedFiles: normalizeRunFiles(run.undoExpectedFiles),
      ...(normalizeRecoveryRetention(run.recoveryRetention) && !run.forkSnapshot
        ? { recoveryRetention: normalizeRecoveryRetention(run.recoveryRetention) } : {}),
      undoStatus: sanitizeAssistantVisibleText(run.undoStatus),
      ...(run.undoOwnerProtocol === 1 ? { undoOwnerProtocol: 1 } : {}),
      nativeRequestId: sanitizeAssistantVisibleText(run.nativeRequestId),
      ...(run.operation === 'compact' ? { operation: 'compact' } : {}),
      codexThreadId: sanitizeAssistantVisibleText(run.codexThreadId), codexTurnId: sanitizeAssistantVisibleText(run.codexTurnId),
      contextUsage: run.forkSnapshot === true ? null : ContextUsage.normalize(run.contextUsage),
      forkSnapshot: run.forkSnapshot === true,
      forkSourceRunId: sanitizeAssistantVisibleText(run.forkSourceRunId),
      nativeEventSeq: Number.isFinite(Number(run.nativeEventSeq)) ? Number(run.nativeEventSeq) : 0,
      ...(run.eventsTrimmed === true || run.events?.length > MAX_RUN_EVENTS || events.length > MAX_RUN_EVENTS ? { eventsTrimmed: true } : {}),
      queueItemId: sanitizeAssistantVisibleText(run.queueItemId),
      interruptedDraft: run.interruptedDraft ? sanitizeAssistantVisibleValue(run.interruptedDraft) : undefined
    };

    if (run.executionSnapshot && typeof run.executionSnapshot === 'object') {
      normalized.executionSnapshot = normalizeStoredExecutionSnapshot(run);
    }
    const storedSettlement = run.settlement && typeof run.settlement === 'object'
      ? run.settlement
      : run.settlementFacts;
    if (storedSettlement && typeof storedSettlement === 'object') {
      normalized.settlement = sanitizeAssistantVisibleValue(storedSettlement);
    }
    if (run.changedDocument === true) {
      normalized.changedDocument = true;
    }
    if (Array.isArray(run.trackedChangeCaptures) && run.trackedChangeCaptures.length && !run.forkSnapshot) {
      normalized.trackedChangeCaptures = sanitizeAssistantVisibleValue(run.trackedChangeCaptures);
    }
    const directories = DirectoryCleanupProof.normalize(run.pendingDirectoryCleanup);
    if (directories && directories.runId === normalized.id && directories.projectId === normalized.runProjectId
      && !run.forkSnapshot) normalized.pendingDirectoryCleanup = directories;
    applyTrackedChangeStatus(normalized, run.trackedChangeStatus);
    Object.assign(normalized, pickWritebackRecovery(run));

    const identity = runIdentities.get(sourceRun) || {};
    runIdentities.set(sourceRun, identity);
    runIdentities.set(normalized, identity);
    return normalized;
  }

  // Resolves `trackedChangeStatus` on an already-normalized run via three ordered
  // steps: (1) value recovery, (2) migration of pre-feature runs, (3) terminal
  // payload cleanup. Mutates `run` in place. Idempotent: re-running it on its own
  // output yields the same result.
  function applyTrackedChangeStatus(run, rawStatus) {
    const hasRefs = run.undoTrackedChanges.length > 0;
    const hasFileUndo = (run.undoOperations || []).some(UndoOperations.isFileUndoOperation);
    const hasRawStatus = rawStatus !== undefined && rawStatus !== null && rawStatus !== '';

    // Step 1 — value recovery. Keep a stable value; recover any other present
    // value (corruption, an old persisted `partial_accept` / `partial_reject` /
    // `resolved_elsewhere`, a stray in-flight value) to `pending` (with refs)
    // or drop it. An absent value falls through.
    let status;
    if (VALID_TRACKED_CHANGE_STATUS.has(rawStatus)) {
      status = rawStatus;
    } else if (hasRawStatus) {
      status = hasRefs ? 'pending' : undefined;
    } else {
      status = undefined;
    }

    // Step 1 — reload reconciliation. A non-terminal status (`pending`) with no
    // refs can result from an old record or a storage-budget omission. Drop
    // pending and let actual legacy Undo material decide the action. A terminal status with no refs
    // is kept — step 3 already empties terminal payloads and the label stays
    // meaningful.
    if (!hasRefs && !hasFileUndo && status === 'pending') {
      status = undefined;
    }

    // Step 2 — migration of pre-feature runs (no status after step 1).
    if (status === undefined && hasRefs) {
      status = run.undoStatus === 'applied' ? 'rejected' : 'pending';
    }

    // Step 3 — terminal payload cleanup; keeps `trackedChangeStatus`.
    if (TERMINAL_TRACKED_CHANGE_STATUS.has(status)) {
      run.undoTrackedChanges = [];
      run.undoExpectedFiles = [];
    }

    if (status !== undefined) {
      run.trackedChangeStatus = status;
    } else delete run.trackedChangeStatus;
  }

  // Welcome-panel + write-guard: the run lifecycle now
  // settles on three additional values when the user navigates away mid-run
  // and the original run completes (or aborts) in the background. They land on
  // the ORIGINAL project's session record, not the active one. The catalog is
  // a `Set` so the recovery branch can defensively coerce any unknown legacy
  // value to `pending` without throwing.
  const VALID_RUN_STATUS = new Set([
    'pending',
    'running',
    'completed',
    'failed',
    'cancelled',
    'interrupted',
    'background_completed',
    'needs_review_after_navigation',
    'abandoned_after_navigation'
  ]);

  function normalizeRunStatus(status, run = {}) {
    if (status === 'running' && recordedRunFailure(run)) return 'failed';
    if (status === 'rejected') return 'cancelled';
    // Older normalizers rewrote cancelled runs to pending or completed.
    // Recover only with a terminal timestamp and an explicit plugin event.
    if (['pending', 'completed'].includes(status) && Number.isFinite(Date.parse(run.finishedAt))
      && Array.isArray(run.events) && run.events.some(RunActivityModel.isRoutineCancellationEvent)) return 'cancelled';
    if (VALID_RUN_STATUS.has(status)) return status;
    // Legacy persisted runs without an explicit status fall back to `completed`
    // (the historical default for the recovery branch); unknown values land on
    // `pending` so the UI surfaces them as fresh / actionable rather than
    // pretending they finished.
    if (status === undefined || status === null || status === '') return 'completed';
    return 'pending';
  }

  function normalizeEventStatus(status) {
    return VALID_EVENT_STATUSES.has(status) ? status : 'info';
  }

  function normalizeRunEvents(events) {
    return (Array.isArray(events) ? events : [])
      .filter(event => event && typeof event.title === 'string')
      .map(event => {
        const normalized = {
          title: sanitizeAssistantVisibleText(event.title) || 'Event',
          status: typeof event.status === 'string' ? event.status : 'info',
          detail: sanitizeAssistantVisibleValue(event.detail),
          timestamp: typeof event.timestamp === 'string' ? event.timestamp : '',
          kind: typeof event.kind === 'string' ? event.kind : 'activity',
          technicalDetail: sanitizeAssistantVisibleValue(event.technicalDetail),
          activity: RunActivityModel.capture(event, sanitizeAssistantVisibleText),
          streamPhase: RunActivityModel.normalizePhase(event.streamPhase),
          subagent: event.subagent === true ? true : undefined,
          guidanceId: sanitizeAssistantVisibleText(event.guidanceId),
          streamKey: sanitizeAssistantVisibleText(event.streamKey),
          streamRole: sanitizeAssistantVisibleText(event.streamRole)
        };
        // Preserve the structured completion-report payload and the structured
        // failure across reload. Without these the report re-renders via the
        // flat legacy path (Write result / Undo / Next NOT demoted into the
        // muted meta block) and the recovery action button disappears.
        if (event.detailStructured) {
          normalized.detailStructured = sanitizeAssistantVisibleValue(event.detailStructured);
        }
        if (event.failure) {
          normalized.failure = sanitizeAssistantVisibleValue(event.failure);
        }
        const saveVerification = event.kind === 'technical'
          ? SettlementFacts.compactSaveVerification(event.saveVerification, saveVerificationText) : undefined;
        if (saveVerification) {
          normalized.saveVerification = saveVerification;
        }
        if (Array.isArray(event.compileErrors) && event.compileErrors.length) {
          normalized.compileErrors = event.compileErrors.slice(0, 5)
            .map(item => sanitizeAssistantVisibleText(String(item)))
            .filter(Boolean);
        }
        if (Array.isArray(event.rejectedHunks) && event.rejectedHunks.length) {
          normalized.rejectedHunks = event.rejectedHunks.slice(0, 10)
            .map(item => ({
              path: sanitizeAssistantVisibleText(String(item?.path || '')),
              summary: sanitizeAssistantVisibleText(String(item?.summary || ''))
            }))
            .filter(item => item.path);
        }
        return normalized;
      })
      .slice(-MAX_RUN_EVENTS);
  }

  // v1.8.0 C4: composer attachments that survive a page refresh. Hard caps
  // keep chrome.storage and every debounced saveState cheap: 3 attachments,
  // 1MB of base64 each.
  function normalizeComposerAttachmentsForPersistence(attachments) {
    const MAX_COUNT = 3;
    const MAX_CONTENT_CHARS = 1024 * 1024;
    return (Array.isArray(attachments) ? attachments : [])
      .filter(item => item && typeof item === 'object'
        && normalizeAttachmentName(item.name)
        && typeof item.contentBase64 === 'string'
        && item.contentBase64.length > 0
        && item.contentBase64.length <= MAX_CONTENT_CHARS)
      .slice(0, MAX_COUNT)
      .map(item => ({
        id: normalizeTextField(item.id, 80),
        name: normalizeAttachmentName(item.name),
        mimeType: normalizeTextField(item.mimeType, 120),
        size: Number(item.size) || 0,
        kind: item.kind === 'image' ? 'image' : 'file',
        previewDataUrl: typeof item.previewDataUrl === 'string' ? item.previewDataUrl : '',
        contentBase64: item.contentBase64,
        dedupeKey: normalizeTextField(item.dedupeKey, 200)
      }));
  }

  function normalizeRunAttachments(attachments, limits = STORAGE_DEFAULT_LIMITS) {
    const normalized = [];
    for (const attachment of Array.isArray(attachments) ? attachments : []) {
      const name = normalizeAttachmentName(attachment?.name);
      if (!name) {
        continue;
      }
      const mimeType = normalizeTextField(attachment.mimeType, 120);
      const size = Number(attachment.size);
      const previewDataUrl = normalizeAttachmentPreviewDataUrl(attachment.previewDataUrl, limits);
      const kind = attachment.kind === 'image' || /^image\//i.test(mimeType) || /^data:image\//i.test(previewDataUrl)
        ? 'image'
        : 'file';
      normalized.push({
        name,
        mimeType,
        size: Number.isFinite(size) && size >= 0 ? Math.round(size) : 0,
        kind,
        previewDataUrl: kind === 'image' ? previewDataUrl : ''
      });
      if (normalized.length >= 8) {
        break;
      }
    }
    return normalized;
  }

  function compactRunAttachmentsForStorage(attachments, limits = STORAGE_DEFAULT_LIMITS) {
    return normalizeRunAttachments(attachments, limits).map(attachment => ({
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      kind: attachment.kind
    }));
  }

  function normalizeAttachmentName(value) {
    return normalizeTextField(String(value || '')
      .replace(/\0/g, '')
      .replace(/\\/g, '/')
      .split('/')
      .filter(Boolean)
      .pop() || '', 180);
  }

  function normalizeAttachmentPreviewDataUrl(value, limits = STORAGE_DEFAULT_LIMITS) {
    const text = String(value || '').trim();
    if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(text)) {
      return '';
    }
    return normalizeTextField(text, limits.attachmentPreviewChars || 0);
  }

  function normalizeRunFiles(files) {
    return (Array.isArray(files) ? files : [])
      .filter(file => typeof file?.path === 'string' && typeof file.content === 'string')
      .map(file => ({
        path: file.path,
        content: file.content
      }));
  }

  function normalizeRunTrackedChanges(changes) {
    const seen = new Set();
    const normalized = [];
    for (const change of Array.isArray(changes) ? changes : []) {
      const key = typeof change?.key === 'string' ? change.key : '';
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);
      normalized.push({
        key,
        id: typeof change.id === 'string' ? change.id : '',
        path: sanitizeAssistantVisibleText(change.path),
        label: sanitizeAssistantVisibleText(change.label)
      });
    }
    return normalized;
  }

  function normalizeFocusFiles(value) {
    const seen = new Set();
    const files = [];
    for (const item of Array.isArray(value) ? value : []) {
      if (typeof item !== 'string') {
        continue;
      }
      const path = sanitizeAssistantVisibleText(item.trim());
      if (!path || seen.has(path)) {
        continue;
      }
      seen.add(path);
      files.push(path);
    }
    return files.slice(0, 5);
  }

  function normalizeProjectReferenceFiles(value) {
    const seen = new Set();
    const files = [];
    for (const item of Array.isArray(value) ? value : []) {
      const rawPath = typeof item === 'string' ? item : item?.path;
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.length > 512) {
        continue;
      }
      if (/^(?:[A-Za-z]:|[\\/])/.test(rawPath) || rawPath.includes('\0')) {
        continue;
      }
      const path = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').trim();
      if (!path || path.split('/').some(segment => !segment || segment === '.' || segment === '..') || seen.has(path)) {
        continue;
      }
      seen.add(path);
      files.push({
        path,
        kind: item?.kind === 'binary' ? 'binary' : 'text'
      });
      if (files.length >= 5000) {
        break;
      }
    }
    return files;
  }

  function normalizeCustomInstructionsByProject(value) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return result;
    }
    const keys = Object.keys(value);
    for (const rawKey of keys) {
      const key = normalizeProjectPrefKey(rawKey);
      if (!key) {
        continue;
      }
      result[key] = typeof value[rawKey] === 'string'
        ? normalizeTextField(value[rawKey], CUSTOM_INSTRUCTIONS_MAX_CHARS)
        : '';
    }
    return result;
  }

  function normalizeCodexOverleafSkillEnabled(value) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return result;
    }
    for (const key of Object.keys(value)) {
      if (typeof key !== 'string' || !key) {
        continue;
      }
      if (typeof value[key] !== 'boolean') {
        continue;
      }
      result[key] = value[key];
    }
    return result;
  }

  function normalizeCodexLocalSkillEnabled(value) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    for (const [id, enabled] of Object.entries(value)) {
      if (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(id) && !id.includes('..')
        && !['__proto__', 'prototype', 'constructor'].includes(id) && typeof enabled === 'boolean') result[id] = enabled;
    }
    if (Object.keys(result).length > 200) throw new Error('Too many skill preferences.');
    return result;
  }

  function normalizeProjectPrefKey(value) {
    const key = typeof value === 'string' ? value.trim() : '';
    if (!key) {
      return '';
    }
    return normalizeTextField(key, PROJECT_PREF_KEY_MAX_CHARS);
  }

  function prepareStateForStorage(input = {}, options = {}) {
    const limits = options.aggressive ? STORAGE_AGGRESSIVE_LIMITS : STORAGE_DEFAULT_LIMITS;
    const compact = compactPanelStateForStorage(input, limits);
    if (!options.aggressive && estimateJsonBytes(compact) > limits.targetBytes) {
      // Surface the silent degradation: callers can pass onAggressive to tell
      // the user history is being trimmed harder than the normal limits.
      if (typeof options.onAggressive === 'function') {
        options.onAggressive();
      }
      return prepareStateForStorage(input, { ...options, aggressive: true });
    }
    return compact;
  }

  function compactCodexOverleafSkillsForStorage(skills) {
    return (Array.isArray(skills) ? skills : [])
      .slice(0, 32)
      .map(skill => ({
        id: String(skill?.id || '').trim().slice(0, 64),
        name: String(skill?.name || '').trim().slice(0, 80)
      }))
      .filter(skill => skill.id);
  }

  function compactPanelStateForStorage(input, limits) {
    const source = {
      ...DEFAULT_PANEL_STATE,
      ...(input && typeof input === 'object' ? input : {})
    };
    const sourceSessions = getSourceSessions(source);
    const activeSessionId = typeof source.activeSessionId === 'string'
      ? source.activeSessionId
      : source.session?.id;
    const selectedSessions = selectSessionsForStorage(sourceSessions, activeSessionId, limits.maxSessions);
    const compactSessions = selectedSessions.map(session => compactSessionForStorage(session, source, limits));
    const resolvedActiveId = compactSessions.some(session => session.id === activeSessionId)
      ? activeSessionId
      : compactSessions[compactSessions.length - 1]?.id || '';
    const active = compactSessions.find(session => session.id === resolvedActiveId) || compactSessions[0] || null;

    return {
      // The Codex-Overleaf skills catalog must survive reloads: the parallel-
      // subagents broker gate reads it at run time, and before v1.6.1 it was
      // stripped here — so the gate silently died after any reload until the
      // Skills page was reopened.
      codexOverleafSkills: compactCodexOverleafSkillsForStorage(source.codexOverleafSkills),
      composerAttachments: normalizeComposerAttachmentsForPersistence(source.composerAttachments),
      mode: normalizeMode(active?.mode, source.mode),
      providerId: typeof source.providerId === 'string' && source.providerId.trim()
        ? source.providerId.trim()
        : 'builtin',
      model: normalizeTextField(source.model || DEFAULT_PANEL_STATE.model, 80),
      reasoningEffort: VALID_REASONING.has(source.reasoningEffort)
        ? source.reasoningEffort
        : normalizeReasoning(source.reasoningEffort),
      speedTier: normalizeSpeedTier(source.speedTier),
      locale: normalizeLocale(source.locale),
      requireReviewing: active ? active.requireReviewing !== false : source.requireReviewing !== false,
      autoOpen: source.autoOpen !== false,
      preloadProjectContext: source.preloadProjectContext !== false,
      loadCodexLocalSkills: source.loadCodexLocalSkills !== false,
      loadCodexOverleafSkills: source.loadCodexOverleafSkills !== false,
      codexOverleafSkillEnabled: normalizeCodexOverleafSkillEnabled(source.codexOverleafSkillEnabled),
      codexLocalSkillEnabled: normalizeCodexLocalSkillEnabled(source.codexLocalSkillEnabled),
      theme: VALID_THEMES.has(source.theme) ? source.theme : 'dark',
      panelWidth: normalizePanelWidth(source.panelWidth),
      task: summarizeTextForStorage(active?.task || source.task || '', 'task'),
      focusFiles: normalizeFocusFiles(active?.focusFiles || source.focusFiles),
      session: active ? {
        id: active.id,
        history: compactHistory(active.history, limits),
        focusFiles: normalizeFocusFiles(active.focusFiles)
      } : null,
      runs: [],
      sessions: compactSessions,
      activeSessionId: active?.id || '',
      customInstructionsByProject: normalizeCustomInstructionsByProject(source.customInstructionsByProject)
    };
  }

  function getSourceSessions(source) {
    if (Array.isArray(source.sessions) && source.sessions.some(session => session?.id)) {
      return source.sessions;
    }
    const legacySession = source.session?.id ? source.session : createSession({
      mode: source.mode,
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      speedTier: source.speedTier,
      requireReviewing: source.requireReviewing
    });
    return [{
      ...legacySession,
      task: source.task,
      mode: source.mode,
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      speedTier: source.speedTier,
      requireReviewing: source.requireReviewing,
      focusFiles: normalizeFocusFiles(source.focusFiles || legacySession.focusFiles),
      runs: Array.isArray(source.runs) ? source.runs : legacySession.runs,
      title: legacySession.title || deriveSessionTitle(source.runs, source.task),
      titleSource: legacySession.titleSource,
      updatedAt: legacySession.updatedAt
    }];
  }

  function selectSessionsForStorage(sessions, activeSessionId, maxSessions) {
    const filtered = (Array.isArray(sessions) ? sessions : [])
      .filter(session => session && typeof session.id === 'string');
    if (filtered.length <= maxSessions) {
      return filtered;
    }

    const active = filtered.find(session => session.id === activeSessionId);
    const recent = filtered.slice(-maxSessions);
    if (!active || recent.some(session => session.id === active.id)) {
      return recent;
    }
    return [
      active,
      ...recent.filter(session => session.id !== active.id).slice(-(maxSessions - 1))
    ];
  }

  function compactSessionForStorage(session, fallbackState, limits) {
    const runs = compactRunsForStorage(session.runs, limits);
    const titleSource = VALID_TITLE_SOURCES.has(session.titleSource) ? session.titleSource : 'auto';
    const compact = {
      id: session.id,
      title: compactSessionTitleForStorage(session, titleSource, limits),
      titleSource,
      createdAt: typeof session.createdAt === 'string' ? session.createdAt : new Date().toISOString(),
      updatedAt: typeof session.updatedAt === 'string' ? session.updatedAt : new Date().toISOString(),
      history: compactHistory(session.history, limits),
      runs,
      task: summarizeTextForStorage(session.task, 'task'),
      mode: normalizeMode(session.mode || fallbackState.mode),
      providerId: typeof session.providerId === 'string' && session.providerId
        ? session.providerId
        : 'builtin',
      model: normalizeTextField(session.model || fallbackState.model || DEFAULT_PANEL_STATE.model, 80),
      reasoningEffort: normalizeReasoning(session.reasoningEffort || fallbackState.reasoningEffort),
      speedTier: normalizeSpeedTier(session.speedTier || fallbackState.speedTier),
      requireReviewing: session.requireReviewing !== false,
      focusFiles: normalizeFocusFiles(session.focusFiles),
      selectionContext: SelectionContext.normalize(session.selectionContext),
      projectReferenceFiles: normalizeProjectReferenceFiles(session.projectReferenceFiles),
      codexThreadId: typeof session.codexThreadId === 'string' ? session.codexThreadId : '',
      contextUsage: ContextUsage.normalize(session.contextUsage),
      forkedFromSessionId: normalizeTextField(session.forkedFromSessionId, 160),
      forkedFromRunId: normalizeTextField(session.forkedFromRunId, 160),
      pendingInputs: RunInputQueue.compactForStorage(normalizePendingInputs(session.pendingInputs))
    };
    const chatQuotes = ChatQuotes.normalizeList(session.chatQuotes);
    if (chatQuotes.length) compact.chatQuotes = chatQuotes;
    // Welcome-panel + write-guard: preserve the four
    // Recent-projects fields through compaction so they round-trip when state
    // is reloaded from chrome.storage.local. The active record builder in
    // `buildSessionRecord` is the canonical writer; this branch preserves an
    // existing value so it survives.
    if (typeof session.lastActivityAt === 'string' && session.lastActivityAt) {
      compact.lastActivityAt = session.lastActivityAt;
    }
    if (typeof session.accountScopeId === 'string' && session.accountScopeId) {
      compact.accountScopeId = session.accountScopeId;
    }
    if (typeof session.accountScopeUnavailable === 'boolean') {
      compact.accountScopeUnavailable = session.accountScopeUnavailable;
    }
    if (typeof session.safeTaskSummary === 'string' && session.safeTaskSummary) {
      compact.safeTaskSummary = session.safeTaskSummary;
    }
    return compact;
  }

  function compactSessionTitleForStorage(session, titleSource, limits) {
    const rawTitle = typeof session.title === 'string' ? session.title.trim() : '';
    if (titleSource === 'manual') {
      return normalizeTextField(rawTitle === LEGACY_DEFAULT_SESSION_TITLE ? '' : rawTitle, limits.sessionTitleChars);
    }
    if (isOmittedStorageSummary(rawTitle)) {
      return normalizeTextField(rawTitle, limits.sessionTitleChars);
    }
    const firstRunTask = Array.isArray(session.runs) && session.runs.length ? session.runs[0]?.task : '';
    const seed = rawTitle && rawTitle !== LEGACY_DEFAULT_SESSION_TITLE
      ? rawTitle
      : (session.task || firstRunTask || '');
    return summarizeTextForStorage(seed, 'session title');
  }

  function compactHistory(history, limits) {
    return (Array.isArray(history) ? history : [])
      .slice(-10)
      .map(entry => ({
        task: summarizeTextForStorage(entry?.task, 'history task'),
        result: summarizeTextForStorage(entry?.result, 'history result'),
        at: typeof entry?.at === 'string' ? entry.at : ''
      }));
  }

  function compactRunsForStorage(runs, limits) {
    const selectedRuns = (Array.isArray(runs) ? runs : [])
      .filter(run => run && typeof run.id === 'string')
      .slice(-limits.maxRunsPerSession);
    const undoRunIds = new Set(selectedRuns
      .slice()
      .reverse()
      .filter(run => Array.isArray(run.undoOperations) && run.undoOperations.length)
      .slice(0, limits.maxUndoRunsPerSession)
      .map(run => run.id));
    const settlementFactsByRunId = SettlementFacts.compactSessionSettlementFacts(selectedRuns, {
      sanitize: sanitizeAssistantVisibleValue
    });
    return selectedRuns.map(run => compactRunForStorage(
      run,
      limits,
      undoRunIds.has(run.id),
      settlementFactsByRunId.get(run.id)
    ));
  }

  function compactRunForStorage(run, limits, keepUndoPayload, settlementFacts = null) {
    run = recoverRecordedRunFailure(run);
    const undoPayload = compactUndoPayload(run, limits, keepUndoPayload);
    const compact = {
      id: run.id,
      task: summarizeTextForStorage(run.task || 'untitled task', 'run task'),
      mode: typeof run.mode === 'string' ? run.mode : '',
      model: normalizeTextField(run.model, 80),
      reasoningEffort: typeof run.reasoningEffort === 'string' ? run.reasoningEffort : '',
      speedTier: typeof run.speedTier === 'string' ? run.speedTier : '',
      status: normalizeRunStatus(run.status, run),
      statusText: summarizeTextForStorage(run.statusText, 'status text'),
      runProjectId: normalizeProjectPrefKey(run.runProjectId),
      startedAt: typeof run.startedAt === 'string' ? run.startedAt : '',
      finishedAt: typeof run.finishedAt === 'string' ? run.finishedAt : '',
      events: compactRunEvents(run.events, limits),
      ...(run.subagents?.length ? { subagents: SubagentActivityModel.normalize(run.subagents, sanitizeAssistantVisibleText) } : {}),
      attachments: compactRunAttachmentsForStorage(run.attachments, limits),
      appliedOperations: UndoOperations.compactUnavailableUndoOperations(run),
      undoOperations: undoPayload.undoOperations,
      undoBaseFiles: undoPayload.undoBaseFiles,
      undoTrackedChanges: undoPayload.undoTrackedChanges,
      undoExpectedFiles: undoPayload.undoExpectedFiles,
      ...(!run.forkSnapshot && (run.pendingDirectoryCleanup || run.recoveryRetention?.directoryCleanup === true || (run.undoStatus !== 'applied' && !['accepted', 'rejected'].includes(run.trackedChangeStatus)))
        && (run.pendingDirectoryCleanup || run.recoveryRetention?.state === 'omitted' || ['appliedOperations', 'undoOperations', 'undoTrackedChanges', 'undoExpectedFiles']
          .some(key => Array.isArray(run[key]) && run[key].length))
        ? { recoveryRetention: normalizeRecoveryRetention(run.recoveryRetention)
          || { state: 'omitted', reason: 'fallback', bytes: 0, ...(run.pendingDirectoryCleanup ? { directoryCleanup: true } : {}) } } : {}),
      undoStatus: summarizeTextForStorage(run.undoStatus, 'undo status'),
      ...(run.undoOwnerProtocol === 1 ? { undoOwnerProtocol: 1 } : {}),
      nativeRequestId: normalizeTextField(run.nativeRequestId, 160),
      ...(run.operation === 'compact' ? { operation: 'compact' } : {}),
      codexThreadId: normalizeTextField(run.codexThreadId, 160), codexTurnId: normalizeTextField(run.codexTurnId, 160),
      contextUsage: run.forkSnapshot === true ? null : ContextUsage.normalize(run.contextUsage),
      forkSnapshot: run.forkSnapshot === true,
      forkSourceRunId: normalizeTextField(run.forkSourceRunId, 160),
      nativeEventSeq: Number.isFinite(Number(run.nativeEventSeq)) ? Number(run.nativeEventSeq) : 0,
      ...(run.eventsTrimmed === true || (Array.isArray(run.events) && run.events.filter(event => event && typeof event.title === 'string').length > limits.maxEventsPerRun) ? { eventsTrimmed: true } : {}),
      queueItemId: normalizeTextField(run.queueItemId, 160)
    };
    if (compact.recoveryRetention?.coreRetained === true && run.undoStatus !== 'applied'
      && !TERMINAL_TRACKED_CHANGE_STATUS.has(run.trackedChangeStatus)
      && ['appliedOperations', 'undoOperations', 'undoTrackedChanges', 'undoExpectedFiles'].some(key => run[key]?.length)) {
      delete compact.recoveryRetention.coreRetained;
    }
    if (run.executionSnapshot && typeof run.executionSnapshot === 'object') {
      compact.executionSnapshot = normalizeStoredExecutionSnapshot(run);
      if (compact.executionSnapshot.chatQuotes?.length) compact.chatQuotes = compact.executionSnapshot.chatQuotes;
      delete compact.executionSnapshot.chatQuotes;
    }
    if (settlementFacts && typeof settlementFacts === 'object') {
      compact.settlement = settlementFacts;
    }
    if (run.changedDocument === true) {
      compact.changedDocument = true;
    }
    if (run.interruptedDraft) {
      compact.interruptedDraft = sanitizeAssistantVisibleValue(run.interruptedDraft);
    }
    Object.assign(compact, pickWritebackRecovery(run));
    if (VALID_TRACKED_CHANGE_STATUS.has(run.trackedChangeStatus)) {
      compact.trackedChangeStatus = run.trackedChangeStatus;
    }
    return compact;
  }

  function compactRunEvents(events, limits) {
    return (Array.isArray(events) ? events : [])
      .filter(event => event && typeof event.title === 'string')
      .slice(-limits.maxEventsPerRun)
      .map(event => {
        const compact = {
          title: summarizeTextForStorage(event.title, 'event title') || 'Event',
          status: normalizeEventStatus(event.status),
          timestamp: typeof event.timestamp === 'string' ? event.timestamp : '',
          kind: typeof event.kind === 'string' ? event.kind : 'activity',
          guidanceId: normalizeTextField(event.guidanceId, 160),
          streamKey: typeof event.streamKey === 'string' ? event.streamKey : '',
          streamRole: typeof event.streamRole === 'string' ? event.streamRole : ''
        };
        compact.activity = RunActivityModel.capture(event, sanitizeAssistantVisibleText);
        compact.streamPhase = RunActivityModel.normalizePhase(event.streamPhase);
        if (event.subagent === true) {
          compact.subagent = true;
        }
        const detail = compactDetailForStorage(event.detail, getEventDetailLimit(event, limits));
        if (detail !== undefined) {
          compact.detail = detail;
        }
        // The digest above drops a save confirmation; keep the allowlisted
        // copy that the diagnostics export reads in its own field.
        const saveVerification = SettlementFacts.compactEventSaveVerification(event, saveVerificationText);
        if (saveVerification) {
          compact.saveVerification = saveVerification;
        }
        // Keep the structured report payload + structured failure so the
        // demoted meta block and the recovery action survive a reload.
        if (event.detailStructured) {
          compact.detailStructured = sanitizeAssistantVisibleValue(event.detailStructured);
        }
        if (event.failure) {
          compact.failure = sanitizeAssistantVisibleValue(event.failure);
        }
        if (Array.isArray(event.compileErrors) && event.compileErrors.length) {
          compact.compileErrors = event.compileErrors.slice(0, 5)
            .map(item => sanitizeAssistantVisibleText(String(item)))
            .filter(Boolean);
        }
        if (Array.isArray(event.rejectedHunks) && event.rejectedHunks.length) {
          compact.rejectedHunks = event.rejectedHunks.slice(0, 10)
            .map(item => ({
              path: sanitizeAssistantVisibleText(String(item?.path || '')),
              summary: sanitizeAssistantVisibleText(String(item?.summary || ''))
            }))
            .filter(item => item.path);
        }
        return compact;
      });
  }

  function getEventDetailLimit(event, limits) {
    return event.kind === 'report'
      ? (limits.reportDetailChars || limits.detailChars)
      : limits.detailChars;
  }

  function compactDetailForStorage(detail, maxChars) {
    if (detail === undefined) {
      return undefined;
    }
    if (typeof detail === 'string') {
      return summarizeTextForStorage(detail, 'detail');
    }
    if (detail === null || typeof detail === 'number' || typeof detail === 'boolean') {
      return detail;
    }
    return summarizeStructuredValueForStorage(detail, maxChars);
  }

  function summarizeStructuredValueForStorage(value, maxChars) {
    const serialized = safeJsonStringify(value);
    const summary = {
      redacted: true,
      type: Array.isArray(value) ? 'array' : 'object',
      chars: serialized.length,
      hash: hashString(serialized)
    };
    const paths = collectPathMetadata(value, maxChars);
    if (paths.items.length) {
      summary.paths = paths.items;
      summary.pathCount = paths.count;
    }
    return summary;
  }

  function summarizeTextForStorage(value, label) {
    if (typeof value !== 'string' || !value.trim()) {
      return '';
    }
    const text = sanitizeAssistantVisibleText(value);
    if (isOmittedStorageSummary(text)) {
      return text;
    }
    return `[${label} omitted; chars=${text.length}; hash=${hashString(text)}]`;
  }

  function isOmittedStorageSummary(value) {
    return /^\[[^\]]+ omitted; chars=\d+; hash=[a-f0-9]{8}\]$/.test(String(value || '').trim());
  }

  function collectPathMetadata(value, maxChars, state = { seen: new Set(), items: [], count: 0 }) {
    if (!value || typeof value !== 'object') {
      return state;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        collectPathMetadata(item, maxChars, state);
      }
      return state;
    }
    for (const key of Object.keys(value)) {
      const item = value[key];
      if (/(^|[A-Z_])path$/i.test(key) && typeof item === 'string') {
        const path = sanitizeAssistantVisibleText(item).replace(/\\/g, '/').replace(/^\/+/, '').trim();
        if (path) {
          state.count += 1;
          if (!state.seen.has(path) && state.items.length < 5) {
            state.seen.add(path);
            state.items.push(normalizeTextField(path, Math.min(maxChars || 240, 240)));
          }
        }
      } else {
        collectPathMetadata(item, maxChars, state);
      }
    }
    return state;
  }

  function compactUndoPayload(run, limits, keepUndoPayload) {
    return {
      undoOperations: [],
      undoBaseFiles: [],
      undoTrackedChanges: [],
      undoExpectedFiles: []
    };
  }

  function normalizeMode(mode, fallback = DEFAULT_PANEL_STATE.mode) {
    if (mode === 'confirm') {
      return 'ask';
    }
    if (VALID_MODES.has(mode)) {
      return mode;
    }
    return VALID_MODES.has(fallback) ? fallback : DEFAULT_PANEL_STATE.mode;
  }

  function normalizeReasoning(reasoningEffort) {
    return VALID_REASONING.has(reasoningEffort)
      ? reasoningEffort
      : DEFAULT_PANEL_STATE.reasoningEffort;
  }

  function normalizeSpeedTier(speedTier) {
    return VALID_SPEED_TIERS.has(speedTier)
      ? speedTier
      : DEFAULT_PANEL_STATE.speedTier;
  }

  function normalizeLocale(locale) {
    return VALID_LOCALES.has(locale) ? locale : DEFAULT_PANEL_STATE.locale;
  }

  function normalizePanelWidth(value) {
    const width = Number(value);
    if (!Number.isFinite(width) || width <= 0) {
      return DEFAULT_PANEL_STATE.panelWidth;
    }
    return Math.round(Math.min(760, Math.max(340, width)));
  }

  // Welcome-panel + write-guard: the Recent-projects
  // dashboard variant renders one sanitized line per project. `computeSafeTaskSummary`
  // is the privacy floor for that line. It is written on every `saveState` and
  // stored on the session record (`session.safeTaskSummary`), so the dashboard
  // never has to touch the raw `task` text on render.
  //
  // The `@` regex is intentionally broad — see spec §5.6.2:
  //   > Replace `@<token>` references with `@…` (regex `/@[\w./-]+/g` → `'@…'`).
  //   > This intentionally over-redacts: it will also strip plain email
  //   > addresses, social handles, and any `@foo` mention in the task body.
  //   > That is the conservative-privacy choice and is by design — future
  //   > implementers must not narrow the pattern to "only known attachment
  //   > tokens" because doing so would re-expose paths, citation keys,
  //   > reviewer names, etc. that users frequently combine with `@` in task
  //   > text.
  function computeSafeTaskSummary(task) {
    if (typeof task !== 'string' || !task) return '';
    let s = task;
    // Strip absolute local paths via the canonical shared helper
    // (spec §5.6.2). The helper covers Unix (/Users, /home,
    // /private/var, /tmp, /var/folders, /Volumes, /etc, /opt, /usr, ...),
    // Windows drive letters with both `\\` and `/`, UNC `\\server\share`,
    // and `file:///` URLs. Adding a new path shape is a one-line change
    // in `pathRedaction.js` and benefits both this summary and the
    // storage-side audit redaction in lockstep.
    if (PathRedaction && PathRedaction.redactLocalPaths instanceof Function) {
      s = PathRedaction.redactLocalPaths(s, '<local-path>');
    } else {
      // Defensive fallback for hosts where the shared helper failed to
      // load. The narrower legacy patterns ship a baseline (better than
      // nothing) and the test suite asserts the broad coverage path
      // succeeds, so this branch should never run in production.
      s = s.replace(/(?:\/Users\/[^\s]+|\/home\/[^\s]+|\/private\/var\/[^\s]+|\/tmp\/[^\s]+|\/Volumes\/[^\s]+)/g, '<local-path>');
      s = s.replace(/[A-Za-z]:[\\/][^\s]+/g, '<local-path>');
    }
    // INTENTIONALLY OVER-REDACT @<token>: spec §5.6.2 — do not narrow to
    // attachment tokens, that would re-expose user info / paths / handles.
    s = s.replace(/@[\w./-]+/g, '@…');
    // Collapse whitespace runs to single space; trim.
    s = s.replace(/\s+/g, ' ').trim();
    // Hard cap 80 visible chars.
    if (s.length > 80) s = s.slice(0, 79) + '…';
    return s;
  }

  function normalizeTextField(value, maxChars) {
    const text = sanitizeAssistantVisibleText(value);
    if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) {
      return text;
    }
    return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }

  function normalizeHistoryEntries(history) {
    return (Array.isArray(history) ? history : [])
      .slice(-10)
      .map(entry => ({
        task: sanitizeAssistantVisibleText(entry?.task) || 'untitled task',
        result: sanitizeAssistantVisibleText(entry?.result || entry?.status) || 'completed',
        at: typeof entry?.at === 'string' ? entry.at : ''
      }));
  }

  function normalizePendingInputs(value, recoverActive = false, fallbackInput = {}) {
    if (RunInputQueue?.normalizeQueue) {
      return RunInputQueue.normalizeQueue(value, { recoverActive, fallbackInput });
    }
    return [];
  }

  function normalizeStoredExecutionSnapshot(run) {
    const snapshot = run.executionSnapshot;
    if (Array.isArray(snapshot)) return sanitizeAssistantVisibleValue(snapshot);
    const { chatQuotes, ...metadata } = snapshot;
    const normalized = sanitizeAssistantVisibleValue(metadata);
    normalized.chatQuotes = ChatQuotes.normalizeList(Object.hasOwn(run, 'chatQuotes') ? run.chatQuotes : chatQuotes);
    return normalized;
  }

  function sanitizeAssistantVisibleValue(value, depth = 0) {
    if (typeof value === 'string') {
      return sanitizeAssistantVisibleText(value);
    }
    if (value === undefined || value === null || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    if (depth > 12) {
      return '[redacted nested value]';
    }
    if (Array.isArray(value)) {
      return value.map(item => sanitizeAssistantVisibleValue(item, depth + 1));
    }
    if (typeof value === 'object') {
      const result = {};
      for (const key of Object.keys(value)) {
        const safeKey = sanitizeAssistantVisibleText(key) || key;
        result[safeKey] = sanitizeAssistantVisibleValue(value[key], depth + 1);
      }
      return result;
    }
    return value;
  }

  function sanitizeAssistantVisibleText(value) {
    if (typeof value !== 'string' || !value) {
      return '';
    }
    // Conversation text is user/model content, not a credential field. Keep
    // examples and quoted values intact; local-reference display rules remain.
    if (!mightContainLocalReferenceText(value)) {
      return value;
    }
    if (LineReferences?.sanitizeLocalReferences) {
      try {
        return LineReferences.sanitizeLocalReferences(value, {
          projectFiles: [],
          context: 'persist'
        });
      } catch (_error) {
        return fallbackSanitizeLocalReferences(value);
      }
    }
    return fallbackSanitizeLocalReferences(value);
  }

  function mightContainLocalReferenceText(value) {
    return /(?:file:\/\/\/?|[A-Za-z]:[\\/]|\/(?:Users|home|private|var|tmp)\/|[\\/]\.codex-overleaf[\\/]projects[\\/]|\.codex-overleaf[\\/]projects[\\/])/i.test(String(value || ''));
  }

  function fallbackSanitizeLocalReferences(value) {
    return String(value || '')
      .replace(/\[([^\]]*)\]\(([^)]*)\)/g, (_raw, label, target) => {
        const safeLabel = fallbackSanitizeBareLocalPaths(label);
        return /^https?:\/\//i.test(String(target || '').trim())
          ? `[${safeLabel}](${target})`
          : `[${safeLabel}]`;
      })
      .replace(/(?:file:\/\/\/?[^\s)\]]+|[A-Za-z]:[\\/][^\s)\]]+|\/(?:Users|home|private|var|tmp)\/[^\s)\]]+|[^\s)\]]*[\\/]\.codex-overleaf[\\/][^\s)\]]+)/gi, rawPath => {
        const line = String(rawPath || '').match(/:(\d+)(?::\d+)?(?:[.,;!?])?$/)?.[1];
        return line ? `[local path:${line}]` : '[local path]';
      });
  }

  function fallbackSanitizeBareLocalPaths(value) {
    return String(value || '').replace(/(?:file:\/\/\/?[^\s)\]]+|[A-Za-z]:[\\/][^\s)\]]+|\/(?:Users|home|private|var|tmp)\/[^\s)\]]+|[^\s)\]]*[\\/]\.codex-overleaf[\\/][^\s)\]]+)/gi, rawPath => {
      const line = String(rawPath || '').match(/:(\d+)(?::\d+)?(?:[.,;!?])?$/)?.[1];
      return line ? `[local path:${line}]` : '[local path]';
    });
  }

  // Stored save-confirmation text, redacted like StorageDb's stored text;
  // SettlementFacts removes URLs and applies the length bound.
  function saveVerificationText(value) {
    const redacted = SECRET_REDACTION_PATTERNS.reduce((text, pattern) => {
      pattern.lastIndex = 0;
      return text.replace(pattern, '[REDACTED_SECRET]');
    }, String(value || ''));
    return sanitizeAssistantVisibleText(redacted);
  }

  function containsSecretLikeText(value) {
    if (typeof value === 'string') {
      return SECRET_REDACTION_PATTERNS.some(pattern => {
        pattern.lastIndex = 0;
        return pattern.test(value);
      });
    }
    if (Array.isArray(value)) {
      return value.some(containsSecretLikeText);
    }
    if (value && typeof value === 'object') {
      return Object.values(value).some(containsSecretLikeText);
    }
    return false;
  }

  function safeJsonStringify(value) {
    try {
      return JSON.stringify(value) || '';
    } catch (_error) {
      return '[unserializable]';
    }
  }

  function safeJsonClone(value) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (_error) {
      return [];
    }
  }

  function hashString(value) {
    let hash = 2166136261;
    const text = String(value || '');
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function estimateJsonBytes(value) {
    let serialized = '';
    try {
      serialized = JSON.stringify(value);
    } catch (_error) {
      return Infinity;
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.byteLength(serialized, 'utf8');
    }
    return new Blob([serialized]).size;
  }

  function pickWritebackRecovery(run = {}) {
    if (run.forkSnapshot === true || run.undoStatus === 'applied' || run.trackedChangeStatus === 'rejected') return {};
    const result = {};
    const retry = WritebackIntent.normalize(run.retryWriteback);
    if (retry && retry.runId === run.id && retry.projectId === normalizeProjectPrefKey(run.runProjectId)
      && retry.operations.every(op => (op.type === 'create' && typeof op.content === 'string')
        || (op.type === 'edit' && (op.patches?.length || typeof op.replaceAll === 'string')
          && retry.baseFiles.some(file => file.path === op.path))
        || (op.type === 'delete' && retry.baseFiles.some(file => file.path === op.path)))
      && !containsSecretLikeText(retry)) result.retryWriteback = retry;
    const check = WritebackIntent.normalizeSaveCheck(run.saveCheck);
    if (check && check.runId === run.id && check.projectId === normalizeProjectPrefKey(run.runProjectId)) result.saveCheck = check;
    if (typeof run.saveConfirmedAt === 'string' && Number.isFinite(Date.parse(run.saveConfirmedAt))) result.saveConfirmedAt = run.saveConfirmedAt;
    return result;
  }

  return {
    sameRunIdentity,
    normalizeRecoveryRetention,
    pruneRunRecoveryScope,
    pickWritebackRecovery,
    DEFAULT_PANEL_STATE,
    createSession,
    deleteSession,
    getActiveSession,
    isDisplayableSession,
    SESSION_LIMIT,
    getSessionActivityTime,
    pickSessionToEvict,
    pickSessionsToEvict,
    isAntigravitySession,
      normalizePanelState,
      deriveSessionTitle,
    renameSession,
    isLegacyPlaceholderTitle,
      recordSessionResult,
    selectVisibleSessionsForList,
    setActiveSession,
    updateActiveSession,
    updateActiveSessionDraft,
    normalizeRuns,
    normalizeRunStatus,
    recoverRecordedRunFailure,
    recoverSettledRunningRun,
    normalizeCodexLocalSkillEnabled,
    normalizeProjectReferenceFiles,
    normalizeComposerAttachmentsForPersistence,
    normalizeSelectionContext: SelectionContext.normalize,
    normalizeChatQuotes: ChatQuotes.normalizeList,
    prepareStateForStorage,
    estimateJsonBytes,
    computeSafeTaskSummary
  };
});
