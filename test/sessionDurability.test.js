'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createNetwork, deferred } = require('./_helpers/sharedSessionServiceHarness');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const Panel = require('../extension/src/content/scopedPersistencePanelState');
const Sessions = require('../extension/src/content/sessionPersistence');
const Transfer = require('../extension/src/shared/sharedSessionTransfer');
const ContextUsage = require('../extension/src/shared/contextUsage');
const ViewSync = require('../extension/src/content/sharedSessionViewSync');
const RunExecutionSnapshot = require('../extension/src/shared/runExecutionSnapshot');
const RunInputQueue = require('../extension/src/shared/runInputQueue');
const Transaction = require('../extension/src/shared/scopedPersistenceTransaction');
const Scheduler = require('../extension/src/content/runQueueScheduler');

const scope = { accountScopeId: 'account-one', projectId: 'project-one' };
const record = (id, task = '') => ({ id, ...scope, task,
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-12T00:00:00Z' });
const connect = (network, tab, account = scope.accountScopeId) => network.client(tab, account).bridge.decorate(Db);
const migration = { loadPrefs: async () => ({}), savePrefs: async () => {}, loadSessionTombstones: async () => ({}) };
function persist(db, state, extra = {}) {
  return Panel.persistPanelState({ state, compactState: State.prepareStateForStorage(state), projectId: scope.projectId,
    StorageDb: db, SessionPersistence: Sessions, Migration: migration, persistenceContext: { scope },
    normalizeExperimentalOtByProject: value => value || {}, normalizeGovernanceRulesByProject: value => value || {},
    normalizeCustomInstructionsByProject: value => value || {}, ...extra });
}

test('a stale tab saves its draft without reverting shared project instructions or governance', async () => {
  const network = createNetwork();
  try {
    const first = connect(network, 1), second = connect(network, 2);
    function preferences(db) {
      const context = { module: { exports: {} }, require: () => db, chrome: network.chromeApi, navigator: {} };
      require('node:vm').runInNewContext(require('node:fs').readFileSync(
        require.resolve('../extension/src/shared/storageMigration'), 'utf8'), context);
      return context.module.exports;
    }
    const firstPrefs = preferences(first), secondPrefs = preferences(second);
    const projectId = scope.projectId, account = scope.accountScopeId;
    await first.putRecord('sessions', record('settings'));
    await firstPrefs.savePrefs({
      customInstructionsByProject: { [projectId]: 'Original instructions' },
      governanceRulesByProject: { [projectId]: { readonlyPatterns: ['original.tex'], writablePatterns: [] } },
      experimentalOtByProject: { [projectId]: false },
      reviewingAvailabilityByProject: { [projectId]: { status: 'unknown', observedAt: 1 } }
    }, account, projectId);
    const load = async migration => {
      const loaded = JSON.parse(JSON.stringify(await migration.runMigrationIfNeeded(projectId, 'legacy-settings', account)));
      return State.normalizePanelState({ ...loaded.prefs, sessions: loaded.sessions, activeSessionId: loaded.activeSessionId });
    };
    const a = await load(firstPrefs), b = await load(secondPrefs);
    a.customInstructionsByProject[projectId] = 'Use the latest project instructions';
    a.governanceRulesByProject[projectId] = { readonlyPatterns: ['protected.tex'], writablePatterns: ['chapter.tex'] };
    a.experimentalOtByProject[projectId] = true;
    a.reviewingAvailabilityByProject[projectId] = { status: 'available', observedAt: 2 };
    await persist(first, a, { Migration: firstPrefs });
    const draft = State.updateActiveSessionDraft(b, 'An unrelated draft from the stale tab');
    await persist(second, draft, {
      Migration: secondPrefs,
      applyProjectPreferences: (saved, _captured, fields) => {
        for (const field of fields) draft[field] = saved[field];
      }
    });
    const stored = await secondPrefs.loadPrefs(account, projectId);
    for (const field of ['customInstructionsByProject', 'governanceRulesByProject',
      'experimentalOtByProject', 'reviewingAvailabilityByProject']) {
      assert.deepEqual(JSON.parse(JSON.stringify(stored[field])), a[field]);
      assert.deepEqual(JSON.parse(JSON.stringify(draft[field])), a[field], 'adopt the current project preference');
    }
    assert.equal((await first.getRecord('sessions', 'settings')).task, draft.task);
    draft.customInstructionsByProject[projectId] = '';
    await persist(second, draft, { Migration: secondPrefs });
    const edited = await firstPrefs.loadPrefs(account, projectId);
    assert.equal(edited.customInstructionsByProject[projectId], '', 'an intentional clear remains writable');
    assert.deepEqual(JSON.parse(JSON.stringify(edited.governanceRulesByProject)), a.governanceRulesByProject);
  } finally { network.close(); }
});

test('overlapping preference saves preserve restored instructions and read-only rules', async () => {
  const network = createNetwork();
  try {
    const db = connect(network, 1);
    const context = { module: { exports: {} }, require: () => db, chrome: network.chromeApi, navigator: {} };
    require('node:vm').runInNewContext(require('node:fs').readFileSync(
      require.resolve('../extension/src/shared/storageMigration'), 'utf8'), context);
    const Migration = context.module.exports;
    const projectId = scope.projectId, account = scope.accountScopeId;
    const original = {
      customInstructionsByProject: { [projectId]: 'Keep original instructions' },
      governanceRulesByProject: { [projectId]: { readonlyPatterns: ['protected.tex'], writablePatterns: [] } }
    };
    await db.putRecord('sessions', record('settings'));
    await Migration.savePrefs(original, account, projectId);
    const loaded = JSON.parse(JSON.stringify(await Migration.runMigrationIfNeeded(projectId, 'legacy-settings', account)));
    const state = State.normalizePanelState({ ...loaded.prefs, sessions: loaded.sessions, activeSessionId: 'settings' });
    const normalizers = { normalizeExperimentalOtByProject: value => value || {},
      normalizeGovernanceRulesByProject: value => value || {}, normalizeCustomInstructionsByProject: value => value || {} };
    function capture() {
      const snapshot = JSON.parse(JSON.stringify(state));
      const baseline = Migration.getProjectPreferenceBaseline(account, projectId);
      return { state: snapshot, compactState: State.prepareStateForStorage(snapshot), projectId,
        Migration, StorageDb: db, SessionPersistence: Sessions, persistenceContext: { scope }, ...normalizers,
        projectPreferenceBaseline: baseline,
        projectPreferenceWrite: Migration.captureProjectPreferenceWrite({
          state: snapshot, baseline, accountScopeId: account, projectId, ...normalizers
        }),
        applyProjectPreferences: (saved, captured, fields) => {
          for (const field of fields) {
            if (JSON.stringify(state[field]?.[projectId]) === JSON.stringify(captured[field]?.[projectId])) {
              state[field] = saved[field];
            }
          }
        }
      };
    }
    function restore() {
      for (const field of Object.keys(original)) state[field] = JSON.parse(JSON.stringify(original[field]));
    }
    function remove() {
      state.customInstructionsByProject[projectId] = '';
      state.governanceRulesByProject[projectId] = { readonlyPatterns: [], writablePatterns: [] };
    }
    const save = Migration.savePrefs;
    let started = deferred(), release = deferred();
    Migration.savePrefs = async (...args) => {
      started.resolve();
      await release.promise;
      return save(...args);
    };
    remove();
    const deleting = Panel.persistPanelState(capture());
    await started.promise;
    restore();
    const restored = capture();
    release.resolve();
    await deleting;
    assert.equal((await Migration.loadPrefs(account, projectId)).customInstructionsByProject[projectId], '');
    assert.equal(state.customInstructionsByProject[projectId], original.customInstructionsByProject[projectId]);
    await Panel.persistPanelState(restored);
    let stored = await Migration.loadPrefs(account, projectId);
    for (const field of Object.keys(original)) {
      assert.deepEqual(JSON.parse(JSON.stringify(stored[field])), original[field]);
      assert.deepEqual(JSON.parse(JSON.stringify(state[field])), original[field]);
    }

    // An older unchanged save must not adopt a peer value after local input
    // changed away and back, even though the live value equals its snapshot.
    started = deferred();
    release = deferred();
    const unchanged = Panel.persistPanelState(capture());
    await started.promise;
    remove();
    const intermediate = capture();
    restore();
    const latest = capture();
    await save({ customInstructionsByProject: { [projectId]: 'Peer instructions' },
      governanceRulesByProject: { [projectId]: { readonlyPatterns: ['peer.tex'], writablePatterns: [] } } }, account, projectId);
    release.resolve();
    await unchanged;
    for (const field of Object.keys(original)) assert.deepEqual(JSON.parse(JSON.stringify(state[field])), original[field]);
    await Panel.persistPanelState(intermediate);
    await Panel.persistPanelState(latest);
    stored = await Migration.loadPrefs(account, projectId);
    for (const field of Object.keys(original)) {
      assert.deepEqual(JSON.parse(JSON.stringify(stored[field])), original[field]);
      assert.deepEqual(JSON.parse(JSON.stringify(state[field])), original[field]);
    }
  } finally { network.close(); }
});

test('renaming a dashboard conversation preserves every saved run and its Undo material', async () => {
  // Exercise the rendered rename action with the real shared storage service.
  // This small DOM substitute supplies only the dashboard's browser I/O.
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.listeners = {}; }
    appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
    insertBefore(child, before) { child.parentElement = this; this.children.splice(this.children.indexOf(before), 0, child); }
    remove() { this.parentElement.children = this.parentElement.children.filter(child => child !== this); }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return this.attributes[name]; }
    addEventListener(type, listener) { this.listeners[type] = listener; }
    querySelector(selector) {
      const matches = node => selector.startsWith('[')
        ? Object.hasOwn(node.attributes, selector.slice(1, -1)) : node.tag === selector;
      for (const child of this.children) {
        const found = matches(child) ? child : child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }
    set innerHTML(_value) { this.children = []; }
    focus() {}
    select() {}
  }
  const network = createNetwork();
  try {
    const writer = connect(network, 1), dashboard = connect(network, 2);
    const projectId = '0123456789abcdef01234567';
    const runs = Array.from({ length: 20 }, (_, i) => ({
      id: 'run-' + i, task: 'Edit manuscript', mode: 'auto', status: 'completed', runProjectId: projectId,
      appliedOperations: [{ type: 'edit', path: 'main.tex', replaceAll: 'after-' + i }],
      undoOperations: [{ type: 'edit', path: 'main.tex', replaceAll: i ? 'before-' + i : '' }],
      undoBaseFiles: [{ path: 'main.tex', content: i ? 'before-' + i : '' }],
      undoExpectedFiles: [{ path: 'main.tex', content: 'after-' + i }],
      events: [{ kind: 'report', title: 'Answer', detail: 'Saved answer ' + i, status: 'completed' }]
    }));
    await writer.putRecord('sessions', Db.buildSessionRecord({ ...record('dashboard'), projectId, runs },
      { preserveRunActionPayload: true }));
    const before = await writer.getRecord('sessions', 'dashboard');
    assert.equal(before.runs.filter(run => run.undoOperations.length).length, 20);
    const panel = new Element('section'), saved = deferred();
    const context = { window: { location: { pathname: '/project' },
      codexOverleafDeriveAccountScopeId: () => scope.accountScopeId },
      document: { createElement: tag => new Element(tag), querySelectorAll: () => [] },
      chrome: { storage: { local: { get: async (_key, callback) => { callback?.({}); return {}; } } } },
      setInterval: () => 1 };
    require('node:vm').runInNewContext(require('node:fs').readFileSync(
      require.resolve('../extension/src/content/recentProjects'), 'utf8'), context);
    const view = context.window.CodexOverleafRecentProjects.create({
      tr: key => key, tx: en => en, getPanel: () => panel, getCachedAccountScopeId: () => scope.accountScopeId,
      PROJECT_EDITOR_RESERVED_IDS: new Set(), STATUS_BADGE_CLASS: { completed: 'completed', pending: 'pending' },
      ProjectSessionCleanup: { create: () => ({}) }, SessionState: State,
      SessionPersistence: { ...Sessions, loadTombstones: async () => ({}) },
      StorageKeys: { getProjectStorageKey: () => 'legacy-panel' },
      StorageDb: { ...dashboard, putRecord: async (...args) => {
        try { await dashboard.putRecord(...args); saved.resolve(); }
        catch (error) { saved.resolve(error); throw error; }
      } }
    });
    await view.renderRecentProjectsVariant();
    panel.querySelector('[data-session-rename-dash]').listeners.click();
    const input = panel.querySelector('input');
    input.value = 'Renamed in dashboard';
    input.listeners.keydown({ key: 'Enter', preventDefault() {} });
    assert.equal(await saved.promise, undefined);
    const after = await connect(network, 3).getRecord('sessions', 'dashboard');
    assert.equal(after.title, 'Renamed in dashboard');
    assert.equal(after.titleSource, 'manual');
    assert.deepEqual(after.runs, before.runs);
  } finally { network.close(); }
});

test('saved conversation text and recovery survive a new page without crossing account scope', async () => {
  const network = createNetwork();
  try {
    const text = '中文🙂 manuscript password=example-value';
    const recovery = { undoOperations: [{ type: 'edit', path: 'main.tex', replaceAll: '' }],
      undoBaseFiles: [{ path: 'main.tex', content: text }], undoExpectedFiles: [{ path: 'main.tex', content: '' }] };
    const owner = { id: 'r', codexThreadId: 'thread-one', codexTurnId: 'turn-one',
      providerId: 'builtin', providerRevision: 0, model: 'example-model' };
    const contextUsage = ContextUsage.fromEvent({ type: 'codex.session.event', nativeEventSeq: 3,
      timestamp: '2026-10-12T00:00:00Z', detail: { method: 'thread/tokenUsage/updated',
        params: { threadId: owner.codexThreadId, turnId: owner.codexTurnId,
          tokenUsage: { last: { totalTokens: 218700, inputTokens: 210000, outputTokens: 8700, cachedInputTokens: 150000 },
            total: { totalTokens: 9876543 }, modelContextWindow: 1000000 } } } }, owner);
    const session = { ...record('s', text), codexThreadId: owner.codexThreadId, contextUsage,
      runs: [{ ...owner, contextUsage, task: text, mode: 'auto', status: 'completed',
      runProjectId: scope.projectId, ...recovery, events: [{ kind: 'report', title: 'Answer', status: 'completed', detail: text }] }] };
    let state = State.normalizePanelState({ activeSessionId: 's', sessions: [session] });
    const liveRun = state.runs[0], draft = '下一轮草稿：中文输入🙂';
    state = State.updateActiveSessionDraft(state, draft);
    liveRun.events.push({ kind: 'assistant', title: 'Later response', status: 'completed', detail: 'Arrived while typing' });
    await persist(connect(network, 1), state);
    const loaded = await connect(network, 2).getRecord('sessions', 's');
    const restored = State.normalizePanelState({ activeSessionId: 's', sessions: [loaded] });
    assert.equal(restored.task, draft);
    assert.equal(restored.runs[0].task, text);
    assert.equal(restored.runs[0].events[0].detail, text);
    assert.equal(restored.runs[0].events.at(-1).detail, 'Arrived while typing');
    assert.deepEqual(restored.runs[0].undoBaseFiles, recovery.undoBaseFiles);
    assert.deepEqual(restored.runs[0].undoExpectedFiles, recovery.undoExpectedFiles);
    assert.equal(contextUsage.usedTokens, 218700);
    assert.deepEqual(restored.session.contextUsage, contextUsage);
    assert.deepEqual(restored.runs[0].contextUsage, contextUsage);
    assert.deepEqual(ContextUsage.select(restored.sessions[0], owner), contextUsage);
    assert.equal(ContextUsage.select(restored.sessions[0], { ...owner, providerRevision: 1 }), null);
    assert.equal(ContextUsage.select(restored.sessions[0], { ...owner, codexThreadId: 'replacement-thread' }), null);
    assert.equal((await connect(network, 3, 'other-account').getAllByIndex('sessions', 'projectId', scope.projectId)).length, 0);
  } finally { network.close(); }
});

test('draft and submitted chat quotes survive shared storage without stale tabs reviving cleared quotes', async () => {
  const network = createNetwork();
  try {
    const writer = connect(network, 1), peer = connect(network, 2), reader = connect(network, 3);
    const hydrate = sessions => State.normalizePanelState({ activeSessionId: 's', sessions });
    const readProject = db => db.claimSessionsForAccount(scope.projectId, scope.accountScopeId);
    const legacy = { ...record('s'),
      runs: [{ id: 'old-run', task: 'Earlier question', status: 'completed', executionSnapshot: { mode: 'ask' } }],
      pendingInputs: [{ id: 'old-input', text: 'Legacy input', payload: { mode: 'ask' } }] };
    await writer.putRecords('sessions', [legacy]);
    let state = hydrate(await readProject(writer));
    const [legacyPeer] = await readProject(peer);
    assert.equal(Object.hasOwn(legacyPeer, 'chatQuotes'), false);
    assert.deepEqual(state.chatQuotes, []);
    const compactLegacySession = State.prepareStateForStorage(state).sessions[0];
    assert.deepEqual({
      hasChatQuotes: Object.hasOwn(compactLegacySession, 'chatQuotes'),
      hydratedChatQuotes: hydrate([compactLegacySession]).sessions[0].chatQuotes
    }, { hasChatQuotes: false, hydratedChatQuotes: [] });
    assert.deepEqual(state.runs[0].executionSnapshot.chatQuotes, []);
    assert.equal(writer.hasUnpersistedSharedSession(state.sessions[0]), false);

    const draftQuotes = [{ id: 'draft-quote', source: 'assistant', runId: 'old-run',
      text: 'Earlier answer, in the draft 中文🙂', capturedAt: legacy.updatedAt }];
    const submittedQuotes = [{ id: 'sent-quote', source: 'user', runId: 'old-run',
      text: 'Original prompt\n  Keep `/tmp/quoted-example.tex` verbatim.\n', capturedAt: legacy.updatedAt }];
    const quotesOnly = State.normalizePanelState({ activeSessionId: 's', sessions: [
      record('s'), { ...record('quotes-only'), chatQuotes: draftQuotes }
    ] });
    const switched = State.setActiveSession(quotesOnly, 'quotes-only');
    assert.deepEqual(switched.chatQuotes, draftQuotes);
    assert.equal(State.isDisplayableSession(switched.sessions.find(session => session.id === 'quotes-only')), true);
    assert.deepEqual(State.prepareStateForStorage(switched).sessions.find(session => session.id === 'quotes-only').chatQuotes,
      draftQuotes);

    state = State.updateActiveSession(state, { chatQuotes: draftQuotes, updatedAt: legacy.updatedAt });
    assert.equal(writer.hasUnpersistedSharedSession(state.sessions[0]), true, 'a quote-only edit counts without a timestamp change');
    const executionSnapshot = RunExecutionSnapshot.create({ chatQuotes: submittedQuotes, capturedAt: legacy.updatedAt });
    const legacyQueue = RunInputQueue.normalizeQueue(legacy.pendingInputs, { fallbackInput: state });
    const queued = RunInputQueue.enqueue(legacyQueue, { id: 'new-input', text: 'New input', executionSnapshot });
    assert.equal(queued.ok, true);
    state = State.updateActiveSession(state, { pendingInputs: queued.queue, updatedAt: legacy.updatedAt,
      runs: [...state.runs, { id: 'sent-run', status: 'completed', task: 'Submitted task', executionSnapshot }] });
    const compactSession = State.prepareStateForStorage(state).sessions[0];
    assert.deepEqual(hydrate([compactSession]).runs[1].executionSnapshot.chatQuotes, submittedQuotes);
    await persist(writer, state);

    // A peer that read a legacy missing field may write an equivalent explicit empty list.
    // Its unchanged draft must yield to the committed quote addition.
    await peer.putRecords('sessions', [{ ...legacyPeer, chatQuotes: [] }]);
    const [stored] = await reader.readSharedProjectSnapshot(scope.projectId);
    assert.deepEqual(stored.chatQuotes, draftQuotes);
    for (const { runs, pendingInputs } of [compactSession, stored]) {
      assert.equal(Object.hasOwn(runs[0].executionSnapshot, 'chatQuotes'), false);
      assert.equal(Object.hasOwn(runs[0], 'chatQuotes'), false);
      assert.equal(Object.hasOwn(runs[1].executionSnapshot, 'chatQuotes'), false);
      assert.deepEqual(runs[1].chatQuotes, submittedQuotes);
      const [oldItem, quotedItem] = pendingInputs;
      assert.equal(JSON.stringify(oldItem).includes('"chatQuotes"'), false);
      assert.deepEqual(quotedItem.executionSnapshot.chatQuotes, submittedQuotes);
      assert.equal(JSON.stringify(quotedItem).match(/"chatQuotes"/g)?.length, 1);
    }
    const restored = hydrate([stored]);
    assert.deepEqual(restored.sessions[0].chatQuotes, draftQuotes);
    assert.deepEqual(restored.chatQuotes, draftQuotes);
    assert.equal(Object.isFrozen(restored.chatQuotes), true);
    assert.deepEqual(restored.runs[1].executionSnapshot.chatQuotes, submittedQuotes);
    assert.equal(Object.hasOwn(restored.runs[1], 'chatQuotes'), false);
    const embedded = { id: 'legacy-quoted', executionSnapshot: { ...stored.runs[1].executionSnapshot, chatQuotes: submittedQuotes } };
    assert.deepEqual(State.normalizeRuns([embedded])[0].executionSnapshot.chatQuotes, submittedQuotes);
    assert.deepEqual(State.normalizeRuns([{ ...embedded, chatQuotes: [] }])[0].executionSnapshot.chatQuotes, []);
    const [oldInput, newInput] = restored.sessions[0].pendingInputs;
    assert.deepEqual(oldInput.executionSnapshot.chatQuotes, []);
    const claimed = RunInputQueue.claimNext([newInput], { resolveExecutionSnapshot: RunExecutionSnapshot.resolveForExecution });
    assert.equal(claimed.ok, true);
    assert.deepEqual(claimed.item.executionSnapshot.chatQuotes, submittedQuotes);

    const latestPeer = hydrate(await readProject(peer));
    await persist(peer, State.updateActiveSession(latestPeer, { task: 'Newer peer draft', updatedAt: '2026-10-14T00:00:00Z' }));
    const cleared = State.updateActiveSession(state, { chatQuotes: [], updatedAt: legacy.updatedAt });
    assert.equal(writer.hasUnpersistedSharedSession(cleared.sessions[0]), true);
    assert.equal(Object.hasOwn(Db.buildSessionRecord(cleared.sessions[0]), 'chatQuotes'), false);
    await persist(writer, cleared);

    // A later save from the peer still sees its old quotes. The clear stays durable.
    await persist(peer, State.updateActiveSession(latestPeer, { task: 'Peer edited again', updatedAt: '2026-10-15T00:00:00Z' }));
    const [afterClear] = await reader.readSharedProjectSnapshot(scope.projectId);
    assert.equal(afterClear.task, 'Peer edited again');
    assert.equal(Object.hasOwn(afterClear, 'chatQuotes'), false);
    assert.deepEqual(hydrate([afterClear]).chatQuotes, []);
    assert.deepEqual(afterClear.runs[1].chatQuotes, submittedQuotes);
    assert.deepEqual(hydrate([afterClear]).runs[1].executionSnapshot.chatQuotes, submittedQuotes);

    const capturedTask = 'Submit the captured quote';
    await persist(writer, State.updateActiveSession(hydrate(await readProject(writer)), {
      task: capturedTask, chatQuotes: draftQuotes, updatedAt: '2026-10-16T00:00:00Z'
    }));
    const submitter = hydrate(await readProject(writer));
    const appender = hydrate(await readProject(peer));
    const peerQuote = { ...draftQuotes[0], id: 'peer-quote', text: 'Added in the peer tab' };
    await persist(peer, State.updateActiveSession(appender, { chatQuotes: [...draftQuotes, peerQuote],
      updatedAt: '2026-10-18T00:00:00Z' }));
    const submittedRun = { id: 'concurrent-submit', task: capturedTask, status: 'running', runProjectId: scope.projectId,
      executionSnapshot: RunExecutionSnapshot.create({ chatQuotes: submitter.chatQuotes }) };
    await persist(writer, State.updateActiveSession(submitter, { task: '', chatQuotes: [],
      runs: [...submitter.runs, submittedRun], updatedAt: '2026-10-17T00:00:00Z' }));
    const [afterSubmit] = await reader.readSharedProjectSnapshot(scope.projectId);
    assert.equal(afterSubmit.task, '');
    assert.deepEqual(afterSubmit.chatQuotes, [peerQuote]);
    assert.deepEqual(afterSubmit.runs.find(run => run.id === submittedRun.id)?.chatQuotes, draftQuotes);
    assert.deepEqual(hydrate([afterSubmit]).runs.find(run => run.id === submittedRun.id)?.executionSnapshot.chatQuotes, draftQuotes);

    // Large selections exercise the persisted JSON cap while keeping the
    // older task/tuple budget well below its limit.
    const makeLegacyInput = (index, selectionLength) => {
      const id = `legacy-${index}`;
      const snapshot = RunExecutionSnapshot.create({ capturedAt: legacy.updatedAt,
        selectionContext: { projectId: scope.projectId, path: 'main.tex', from: 0, to: selectionLength,
          text: 'x'.repeat(selectionLength), documentHash: 'a'.repeat(64) } });
      const payload = RunExecutionSnapshot.toQueuePayload(snapshot);
      const executionSnapshot = { ...snapshot };
      delete executionSnapshot.chatQuotes;
      delete payload.chatQuotes;
      delete payload.executionSnapshot.chatQuotes;
      return { id, clientUserMessageId: id, text: 'Queued task', status: 'queued',
        createdAt: legacy.updatedAt, updatedAt: legacy.updatedAt, sourceRunId: '', linkedRunId: '',
        claimToken: '', pauseReason: '', executionSnapshot, payload };
    };
    const nearCap = Array.from({ length: 9 }, (_, index) => makeLegacyInput(index, index === 8 ? 1 : 20000));
    const available = RunInputQueue.MAX_PERSISTED_QUEUE_BYTES - RunInputQueue.estimateBytes(nearCap);
    nearCap[8] = makeLegacyInput(8, 1 + Math.floor((available - 40) / 3));
    const remaining = RunInputQueue.MAX_PERSISTED_QUEUE_BYTES - RunInputQueue.estimateBytes(nearCap);
    assert.ok(remaining >= 0 && remaining < 64);
    assert.ok(RunInputQueue.estimateLegacyBytes(nearCap) < RunInputQueue.MAX_QUEUE_BYTES);
    const current = hydrate([{ ...record('s'), pendingInputs: nearCap }]).sessions[0];
    assert.equal(current.pendingInputs.length, nearCap.length);
    assert.deepEqual(current.pendingInputs[0].executionSnapshot.chatQuotes, []);
    assert.deepEqual(Db.buildSessionRecord(current).pendingInputs, nearCap);
    const tooLarge = RunInputQueue.enqueue(current.pendingInputs, { id: 'overflow', text: 'One more', executionSnapshot });
    assert.equal(tooLarge.error?.code, 'queue_too_large');
    assert.deepEqual(tooLarge.queue.map(item => item.id), nearCap.map(item => item.id));
  } finally { network.close(); }
});

test('display-only shared reads preserve the visible baseline so an idle page adopts a remote run', { timeout: 5000 }, async () => {
  const network = createNetwork();
  let sync;
  try {
    const writer = connect(network, 1), peer = network.client(2), db = peer.bridge.decorate(Db);
    await writer.putRecords('sessions', [record('s')]);
    let state = State.normalizePanelState({ activeSessionId: 's',
      sessions: await db.claimSessionsForAccount(scope.projectId, scope.accountScopeId) });
    assert.equal(db.wasSharedSessionStored('s'), true);
    assert.equal(db.hasUnpersistedSharedSession(state.sessions[0]), false);
    assert.equal(db.hasUnpersistedSharedSession({ ...state.sessions[0], task: 'Unsaved edit' }), true,
      'hydration adopts the visible baseline');
    const adoptingReader = connect(network, 3);
    const [older] = await adoptingReader.claimSessionsForAccount(scope.projectId, scope.accountScopeId);
    let applied = deferred();
    const errors = [], checkedDrafts = [];
    sync = ViewSync.install({ Bridge: peer.bridge, StorageDb: db,
      getScope: () => ({ ...scope, generation: 1 }), getState: () => state, setState: next => { state = next; },
      normalize: State.normalizePanelState, render: () => applied.resolve(), isBusy: () => false,
      hasLocalDraft: current => { checkedDrafts.push(current.task); return false; },
      notice: error => errors.push(error) });
    const draft = 'Shared draft';
    await writer.putRecords('sessions', [{ ...await writer.getRecord('sessions', 's'),
      task: draft, updatedAt: '2026-10-13T00:00:00Z' }]);
    await applied.promise;
    assert.equal(state.task, draft);
    assert.equal(state.sessions[0].task, draft);
    assert.equal(db.hasUnpersistedSharedSession(state.sessions[0]), false,
      'the imported draft is a clean shared baseline');
    applied = deferred();
    const run = { id: 'remote-run', task: draft, status: 'completed', runProjectId: scope.projectId,
      events: [{ kind: 'assistant', title: 'Answer', detail: 'A durable answer', status: 'completed' }] };
    await writer.putRecords('sessions', [{ ...await writer.getRecord('sessions', 's'),
      task: '', updatedAt: '2026-10-14T00:00:00Z', runs: [run] }]);
    const reads = [
      () => db.getRecord('sessions', 's', { adopt: false }),
      () => db.getAllByIndex('sessions', 'projectId', scope.projectId),
      () => db.getAllSessions(),
      () => db.listRecentProjectsAcrossAccount({ accountScopeId: scope.accountScopeId })
    ];
    for (const read of reads) {
      await read();
      assert.equal(db.hasUnpersistedSharedSession(state.sessions[0]), false,
        'a storage read must not make the unchanged visible session look edited');
    }
    assert.equal((await adoptingReader.getRecord('sessions', 's')).runs[0].id, run.id);
    assert.equal(adoptingReader.hasUnpersistedSharedSession(older), true,
      'ordinary single-record reads still adopt the stored baseline');
    await applied.promise;
    assert.deepEqual(errors, []);
    assert.ok(checkedDrafts.includes(draft), 'the imported nonempty draft is checked on the later refresh');
    assert.equal(state.task, '');
    assert.equal(state.sessions[0].task, '');
    assert.equal(state.runs[0].task, draft);
    assert.deepEqual(state.runs.map(item => item.id), [run.id]);
    assert.equal(state.runs[0].events[0].detail, run.events[0].detail);
    assert.equal(state.sessions[0].updatedAt, '2026-10-14T00:00:00Z');
    assert.equal(db.hasUnpersistedSharedSession(state.sessions[0]), false,
      'successful passive application adopts the new visible baseline');
  } finally { sync?.dispose(); network.close(); }
});

test('a draft edited in this page defers passive shared history updates after saving', { timeout: 5000 }, async () => {
  const network = createNetwork();
  let sync;
  try {
    const peer = network.client(1), db = peer.bridge.decorate(Db), writer = connect(network, 2);
    const draft = 'typed-in-a';
    await db.putRecords('sessions', [record('s', draft)]);
    let state = State.normalizePanelState({ activeSessionId: 's',
      sessions: await db.claimSessionsForAccount(scope.projectId, scope.accountScopeId) });
    assert.equal(db.hasUnpersistedSharedSession(state.sessions[0]), false,
      'the draft is already saved, so only the composer guard can defer refresh');
    const original = state, attempted = deferred(), errors = [];
    let reads = 0, renders = 0, checkedState;
    sync = ViewSync.install({ Bridge: peer.bridge,
      StorageDb: { ...db, readSharedProjectSnapshot: (...args) => {
        reads++; return db.readSharedProjectSnapshot(...args);
      } },
      getScope: () => ({ ...scope, generation: 1 }), getState: () => state, setState: next => { state = next; },
      normalize: State.normalizePanelState, render: () => { renders++; },
      isBusy: () => { attempted.resolve(); return false; },
      hasLocalDraft: current => { checkedState = current; return true; },
      notice: error => errors.push(error) });
    const run = { id: 'remote-run', task: 'B finished a task', status: 'completed', runProjectId: scope.projectId };
    await writer.putRecords('sessions', [{ ...await writer.getRecord('sessions', 's'),
      task: '', updatedAt: '2026-10-14T00:00:00Z', runs: [run] }]);
    await attempted.promise;
    assert.deepEqual(errors, []);
    assert.equal(checkedState, original, 'the draft callback receives the visible state');
    assert.equal(reads, 0, 'refresh defers before reading a replacement snapshot');
    assert.equal(renders, 0);
    assert.equal(state, original);
    assert.equal(state.task, draft);
    assert.equal(state.sessions[0].task, draft);
    assert.deepEqual(state.runs, []);
  } finally { sync?.dispose(); network.close(); }
});

test('an older shared draft is durably merged with a newer remote run', async () => {
  const network = createNetwork();
  try {
    const writer = connect(network, 1), peer = connect(network, 2);
    await writer.putRecords('sessions', [writer.buildSessionRecord(record('s'))]);
    const [older] = await peer.claimSessionsForAccount(scope.projectId, scope.accountScopeId);
    const draft = peer.buildSessionRecord({ ...older, task: 'B draft 中文🙂', updatedAt: '2026-10-13T00:00:00Z' });
    const run = { id: 'remote-run', task: 'A finished task', status: 'completed', runProjectId: scope.projectId,
      events: [{ kind: 'assistant', title: 'Answer', detail: 'A durable answer', status: 'completed' }] };
    await writer.putRecords('sessions', [{ ...await writer.getRecord('sessions', 's'),
      updatedAt: '2026-10-14T00:00:00Z', runs: [run] }]);
    const written = await Sessions.writeSessions({ StorageDb: peer, Migration: migration, ...scope,
      sessionRecords: [draft] });
    assert.deepEqual(written.map(item => item.id), ['s']);
    assert.equal(written[0].task, draft.task);
    assert.deepEqual(written[0].runs, [run], 'the acknowledgement contains the durable merge, not just the local proposal');
    const stored = await connect(network, 3).getRecord('sessions', 's');
    assert.equal(stored.task, draft.task);
    assert.deepEqual(stored.runs, [run]);
    assert.equal(stored.updatedAt, '2026-10-14T00:00:00Z');
  } finally { network.close(); }
});

// Publication and guarded consumption share a baseline; later progress must
// preserve peer edits and the provenance of subsequent submissions.
test('submitted draft consumption preserves a peer edit (consumption saves first)', async () => {
  const network = createNetwork();
  try {
    const a = connect(network, 1), b = connect(network, 2);
    let stateA = State.normalizePanelState({ activeSessionId: 's', sessions: [{ ...record('s', 'Edit manuscript'),
      runs: [{ id: 'r', task: 'Edit manuscript', status: 'running', runProjectId: scope.projectId }] }] });
    await persist(a, stateA);
    let stateB = State.normalizePanelState({ activeSessionId: 's',
      sessions: await b.claimSessionsForAccount(scope.projectId, scope.accountScopeId) });
    stateB = State.renameSession(State.updateActiveSessionDraft(stateB, 'Peer next draft'), 's', 'Peer title');
    stateA = State.updateActiveSession(stateA, { task: '' });
    stateA.sessions[0].draftConsumption = { runId: 'r', task: 'Edit manuscript' };
    await persist(a, stateA);
    const consumedState = stateA;
    await persist(a, State.updateActiveSession(stateA, { projectReferenceFiles: [] }));
    await persist(b, stateB);
    assert.equal((await connect(network, 4).getRecord('sessions', 's')).draftConsumption, undefined,
      'editing the task retires its consumption marker');
    // An unrelated normalization drops page-local metadata; later progress
    // still uses this page's own submitted envelope as its merge ancestor.
    stateA = State.updateActiveSession(stateA, { projectReferenceFiles: [] });
    stateA.runs[0].nativeEventSeq = 2;
    await persist(a, stateA);
    stateA.runs[0].nativeEventSeq = 3;
    await persist(a, stateA);
    const fresh = State.normalizePanelState({ activeSessionId: 's',
      sessions: await connect(network, 3).claimSessionsForAccount(scope.projectId, scope.accountScopeId) });
    assert.equal(fresh.task, 'Peer next draft');
    assert.equal(fresh.sessions[0].title, 'Peer title');
    assert.equal(fresh.sessions[0].titleSource, 'manual');
    assert.equal(fresh.runs[0].nativeEventSeq, 3);
    stateB = State.updateActiveSessionDraft(stateB, 'Peer later draft');
    await persist(b, stateB);
    assert.equal((await connect(network, 4).getRecord('sessions', 's')).task, 'Peer later draft');
    // A stale running page must not replace a later submission's provenance
    // when both pages still display an empty composer.
    let next = stateB;
    next = State.updateActiveSession(next, { runs: [...next.runs,
      { id: 'next-run', task: 'Peer later draft', status: 'running', runProjectId: scope.projectId }] });
    await persist(b, next);
    const c = connect(network, 4);
    const third = State.normalizePanelState({ activeSessionId: 's',
      sessions: await c.claimSessionsForAccount(scope.projectId, scope.accountScopeId) });
    next = State.updateActiveSession(next, { task: '' });
    next.sessions[0].draftConsumption = { runId: 'next-run', task: 'Peer later draft' };
    await persist(b, next);
    await persist(a, consumedState);
    assert.equal((await connect(network, 5).getRecord('sessions', 's')).draftConsumption.runId, 'next-run');
    await persist(c, State.updateActiveSessionDraft(third, 'Third draft'));
    assert.equal((await connect(network, 6).getRecord('sessions', 's')).task, 'Third draft');
  } finally { network.close(); }
});

test('live thread reset and detached thread patches never adopt an unseen peer envelope', async () => {
  for (const detached of [false, true]) {
    const network = createNetwork();
    try {
      const a = connect(network, 1), b = connect(network, 2);
      let stateA = State.normalizePanelState({ activeSessionId: 's', sessions: [{ ...record('s'),
        codexThreadId: 'old-thread', title: 'Edit manuscript', titleSource: 'auto',
        runs: [{ id: 'r', task: 'Edit manuscript', status: 'running', runProjectId: scope.projectId }] }] });
      await persist(a, stateA);
      let stateB = State.normalizePanelState({ activeSessionId: 's', sessions: await b.claimSessionsForAccount(scope.projectId, scope.accountScopeId) });
      stateB = State.renameSession(State.updateActiveSessionDraft(stateB, 'Peer draft'), 's', 'Peer title');
      await persist(b, stateB);
      if (detached) {
        const fetched = await a.getRecord('sessions', 's', { adopt: false });
        fetched.codexThreadId = '';
        await a.putRecord('sessions', fetched, { adopt: false });
      } else {
        // The live thread_resume_failed -> new branch submits this view through
        // saveState, rather than reading and patching a remote full record.
        stateA = State.updateActiveSession(stateA, { codexThreadId: '' });
        await persist(a, stateA);
      }
      assert.equal(a.hasUnpersistedSharedSession(stateA.sessions[0]), false);
      stateA = State.updateActiveSession(stateA, { projectReferenceFiles: [] });
      stateA.runs[0].nativeEventSeq = 2;
      await persist(a, stateA);
      let fresh = await connect(network, 3).getRecord('sessions', 's');
      assert.equal(fresh.task, 'Peer draft');
      assert.equal(fresh.title, 'Peer title');
      assert.equal(fresh.codexThreadId, '');
      stateB = State.renameSession(State.updateActiveSessionDraft(stateB, 'Peer second draft'), 's', 'Peer second title');
      await persist(b, stateB);
      fresh = await connect(network, 4).getRecord('sessions', 's');
      assert.equal(fresh.task, 'Peer second draft');
      assert.equal(fresh.title, 'Peer second title');
    } finally { network.close(); }
  }
});

test('derived titles and summaries yield to a peer rename and draft, including legacy normalization', async () => {
  for (const legacy of [false, true]) {
    const network = createNetwork();
    try {
      const a = connect(network, 1), b = connect(network, 2);
      const initial = Db.buildSessionRecord({ ...record('s'), title: legacy ? '' : 'Original title', titleSource: 'auto',
        runs: [{ id: 'r', task: 'Original title', status: 'running', runProjectId: scope.projectId }] });
      if (legacy) delete initial.titleSource;
      network.db.seed('sessions', { ...scope, id: 's', record: initial, revision: 1 });
      const aView = State.normalizePanelState({ activeSessionId: 's', sessions: await a.claimSessionsForAccount(scope.projectId, scope.accountScopeId) });
      let bView = State.normalizePanelState({ activeSessionId: 's', sessions: await b.claimSessionsForAccount(scope.projectId, scope.accountScopeId) });
      bView = State.renameSession(State.updateActiveSessionDraft(bView, 'Peer task'), 's', 'Manual peer title');
      await persist(b, bView);
      const autoView = State.updateActiveSession(aView, { title: 'Automatic next run title',
        updatedAt: '2026-10-13T00:00:00Z' });
      await persist(a, autoView);
      const fresh = await connect(network, 3).getRecord('sessions', 's');
      assert.equal(fresh.task, 'Peer task');
      assert.equal(fresh.title, 'Manual peer title');
      assert.equal(fresh.titleSource, 'manual');
      assert.equal(fresh.safeTaskSummary, State.computeSafeTaskSummary('Peer task'));
      const current = State.normalizePanelState({ activeSessionId: 's',
        sessions: await a.claimSessionsForAccount(scope.projectId, scope.accountScopeId) });
      await persist(a, State.renameSession(current, 's', 'First manual rename'));
      await assert.rejects(persist(b, State.renameSession(bView, 's', 'Conflicting manual rename')),
        { code: 'shared_session_conflict' });
      assert.equal((await connect(network, 4).getRecord('sessions', 's')).title, 'First manual rename');
    } finally { network.close(); }
  }
});

test('an older shared draft still fails closed when the remote draft also changed', async () => {
  const network = createNetwork();
  try {
    const writer = connect(network, 1), peer = connect(network, 2);
    await writer.putRecords('sessions', [writer.buildSessionRecord(record('s', 'Original draft'))]);
    const [older] = await peer.claimSessionsForAccount(scope.projectId, scope.accountScopeId);
    const draft = peer.buildSessionRecord({ ...older, task: 'Local draft', title: 'Local title', titleSource: 'manual',
      updatedAt: '2026-10-13T00:00:00Z' });
    await writer.putRecords('sessions', [{ ...await writer.getRecord('sessions', 's'),
      task: 'Remote draft', title: 'Remote title', titleSource: 'manual', updatedAt: '2026-10-14T00:00:00Z' }]);
    // An unmarked manual clear is an edit, even when a submitted clear would merge.
    const cleared = peer.buildSessionRecord({ ...older, task: '' });
    await assert.rejects(Sessions.writeSessions({ StorageDb: peer, Migration: migration, ...scope,
      sessionRecords: [cleared] }), { code: 'shared_session_conflict' });
    await assert.rejects(Sessions.writeSessions({ StorageDb: peer, Migration: migration, ...scope,
      sessionRecords: [draft] }), { code: 'shared_session_conflict' });
    assert.equal((await writer.getRecord('sessions', 's')).task, 'Remote draft');
    assert.equal(draft.task, 'Local draft');
    assert.equal((await writer.getRecord('sessions', 's')).title, 'Remote title');
    assert.equal(draft.title, 'Local title');
  } finally { network.close(); }
});

test('a mismatched scope or a deleted session cannot be saved back over durable history', async () => {
  const network = createNetwork();
  try {
    const db = connect(network, 1), state = State.normalizePanelState({ activeSessionId: 's', sessions: [record('s', 'Keep')] });
    await persist(db, state);
    await assert.rejects(persist(db, state, { persistenceContext: { scope: { ...scope, projectId: 'other-project' } } }), { code: 'stale_view' });
    assert.equal((await db.getRecord('sessions', 's')).task, 'Keep');
    await persist(db, state, { deletedSessionIds: ['s'] });
    assert.equal(await db.getRecord('sessions', 's'), null);
    await assert.rejects(persist(db, state), { code: 'shared_session_deleted' });
    assert.equal(await connect(network, 2).getRecord('sessions', 's'), null);
  } finally { network.close(); }
});

test('withheld Undo reasons survive normalization, fallback compaction and durable reload without gaining write authority', async () => {
  const Undo = require('../extension/src/shared/undoOperations');
  const Settlement = require('../extension/src/shared/writebackSettlement');
  const network = createNetwork();
  try {
    const unavailable = { path: 'main.tex', code: 'stale_source_changed' };
    const operation = { type: 'edit', path: 'main.tex', patches: [{ from: 0, to: 1, expected: 'a', insert: '' }],
      appliedPatches: [{ from: 0, to: 1, expected: 'a', insert: '' }], verifiedContent: 'collaborator text',
      undoUnavailable: unavailable };
    const session = { ...record('withheld'), runs: [{ id: 'r', runProjectId: scope.projectId,
      task: 'Edit', mode: 'auto', status: 'completed', undoStatus: 'partial', appliedOperations: [operation],
      undoOperations: [], undoBaseFiles: [], undoExpectedFiles: [], events: [] }] };
    const state = State.normalizePanelState({ activeSessionId: session.id, sessions: [session] });
    assert.deepEqual(Undo.getUndoUnavailableFiles(state.runs[0]), [unavailable]);
    assert.deepEqual(State.pickWritebackRecovery(state.runs[0]), {}, 'the reason grants no retry/save-check authority');
    const fallback = State.prepareStateForStorage(state);
    assert.deepEqual(fallback.sessions[0].runs[0].appliedOperations,
      [{ type: 'edit', path: 'main.tex', undoUnavailable: unavailable }], 'fallback history keeps no document content');
    assert.deepEqual(Undo.getUndoUnavailableFiles(State.normalizePanelState(JSON.parse(JSON.stringify(fallback))).runs[0]), [unavailable]);
    const projected = Db.buildSessionRecord(state.sessions[0], { preserveRunActionPayload: true });
    assert.deepEqual(projected.runs[0].appliedOperations[0], operation);
    assert.deepEqual(Undo.getUndoUnavailableFiles(Db.buildSessionRecord(state.sessions[0],
      { preserveRunActionPayload: false }).runs[0]), [unavailable]);
    await persist(connect(network, 1), state);
    const loaded = JSON.parse(JSON.stringify(await connect(network, 2).getRecord('sessions', session.id)));
    const restored = State.normalizePanelState({ activeSessionId: session.id, sessions: [loaded] }).runs[0];
    assert.deepEqual(restored.appliedOperations[0], operation);
    assert.deepEqual(Undo.getUndoUnavailableFiles(restored), [unavailable]);
    assert.equal(Settlement.projectRunSettlement(restored).canUndo, false);
    assert.deepEqual(Undo.buildSnapshotRestoreUndo(Undo.prepareRunUndo(restored)).operations, []);
  } finally { network.close(); }
});

test('compressed multi-record conflict is atomic; rereading permits a lossless retry', async () => {
  const network = createNetwork();
  try {
    const writer = connect(network, 1), peer = connect(network, 2);
    const largeText = 'x'.repeat(Math.ceil(Transfer.MAX_WIRE_BYTES / 2) + 1024);
    await writer.putRecords('sessions', [record('large', largeText), record('small', 'original')]);
    const large = await writer.getRecord('sessions', 'large'), small = await writer.getRecord('sessions', 'small');
    await peer.putRecords('sessions', [{ ...await peer.getRecord('sessions', 'small'), task: 'Remote change' }]);
    await assert.rejects(writer.putRecords('sessions', [{ ...large, title: 'Local title' }, { ...small, task: 'Conflicting change' }]),
      { code: 'shared_session_conflict' });
    assert.equal((await writer.getRecord('sessions', 'large')).title, undefined);
    assert.equal((await writer.getRecord('sessions', 'small')).task, 'Remote change');
    const latestLarge = await writer.getRecord('sessions', 'large'), latestSmall = await writer.getRecord('sessions', 'small');
    await writer.putRecords('sessions', [{ ...latestLarge, title: 'Local title' }, { ...latestSmall, title: 'Independent title' }]);
    const saved = await peer.getRecord('sessions', 'large');
    assert.equal(saved.task, largeText);
    assert.equal(saved.title, 'Local title');
    assert.equal((await peer.getRecord('sessions', 'small')).task, 'Remote change');
    assert.ok(network.messages.some(item => item.message.method === 'put-compressed'));
  } finally { network.close(); }
});

test('oversized new data leaves durable history intact and a later valid save succeeds', async () => {
  const network = createNetwork();
  try {
    const db = connect(network, 1);
    await db.putRecords('sessions', [record('s', 'Saved manuscript')]);
    const previous = await db.getRecord('sessions', 's');
    await assert.rejects(db.putRecords('sessions', [{ ...previous, task: 'x'.repeat(Transfer.MAX_RECORD_BYTES) }]),
      { code: 'shared_session_too_large' });
    assert.equal((await db.getRecord('sessions', 's')).task, 'Saved manuscript');
    await db.putRecords('sessions', [{ ...previous, task: 'Valid retry' }]);
    assert.equal((await connect(network, 2).getRecord('sessions', 's')).task, 'Valid retry');
  } finally { network.close(); }
});

test('compile repair diagnostics and rejected hunks survive shared storage and hydration within display limits', async () => {
  const Compile = require('../extension/src/shared/compileAdapter');
  const Transcript = require('../extension/src/shared/agentTranscript');
  const Completion = require('../extension/src/content/runCompletionMeta');
  const network = createNetwork();
  try {
    const compileErrors = ['Undefined control sequence.\nl.119 \\undefinedcommandxyz', 'x'.repeat(4000),
      ...Array.from({ length: 5 }, (_, i) => 'LaTeX error ' + i)];
    const rejectedHunks = Array.from({ length: 12 }, (_, i) => ({
      path: i ? `chapter-${i}.tex` : 'p'.repeat(300) + '.tex',
      summary: i ? `Rejected edit ${i}` : 's'.repeat(4000), privatePayload: 'must not persist'
    }));
    const errors = compileErrors.slice(0, 3).map(Compile.formatCompileDiagnosticForSummary);
    const prefix = 'Updated the document.';
    const report = Transcript.buildHumanCompletionReport({ status: 'completed',
      conclusion: prefix + '\nPost-write compile check: 7 remaining error(s): ' + errors.join('; '),
      conclusionSource: { origin: 'product', key: 'writeback', outcome: 'synced', prefixLength: prefix.length,
        hasCompile: true, compileStatus: 'failed', errorCount: 7, errors } });
    const session = { ...record('compile-repair'), runs: [{ id: 'r', task: 'Compile check', mode: 'auto',
      status: 'completed', runProjectId: scope.projectId, events: [{ kind: 'report', title: report.title, status: report.status,
        detail: report.text, detailStructured: report.structured, compileErrors, rejectedHunks }] }] };
    const projected = Db.buildSessionRecord(session).runs[0].events[0];
    assert.equal(projected.compileErrors.length, 5);
    assert.equal(projected.compileErrors[0], compileErrors[0]);
    assert.equal(projected.compileErrors[1].length, 3000);
    assert.equal(projected.rejectedHunks.length, 10);
    assert.equal(projected.rejectedHunks[0].path.length, 240);
    assert.equal(projected.rejectedHunks[0].summary.length, 3000);
    assert.ok(projected.rejectedHunks.every(item => !('privatePayload' in item)));
    await persist(connect(network, 1), State.normalizePanelState({ activeSessionId: session.id, sessions: [session] }));
    const loaded = JSON.parse(JSON.stringify(await connect(network, 2).getRecord('sessions', session.id)));
    const run = State.normalizePanelState({ activeSessionId: session.id, sessions: [loaded] }).runs[0];
    const restored = run.events[0];
    assert.deepEqual(restored.compileErrors, projected.compileErrors);
    assert.deepEqual(restored.rejectedHunks, projected.rejectedHunks);
    assert.equal(restored.detailStructured.conclusionSource.compileStatus, 'failed');
    for (const locale of ['en', 'zh']) {
      const outcome = Completion.projectFinishedRun(run, locale);
      assert.equal(outcome.kind, 'compile-errors');
      assert.equal(outcome.compileCount, 7);
      assert.deepEqual(outcome.compileErrors, errors);
    }
  } finally { network.close(); }
});

function seed(network, id, fields = {}) {
  const record = Db.buildSessionRecord({ ...scope, id, task: 'Original draft', title: 'Paper',
    createdAt: '2025-01-01T00:00:00Z', updatedAt: '2025-01-02T00:00:00Z', ...fields },
    { preserveRunActionPayload: true });
  network.db.seed('sessions', { ...scope, id, record, revision: 1 });
}

async function page(network, tabId, migrationStore = migration) {
  const { bridge } = network.client(tabId);
  const StorageDb = bridge.decorate(Db);
  const coordinator = Transaction.createCoordinator({ writerId: `writer-${tabId}`, adapter: {
    read: bridge.readMeta, write: bridge.writeMeta,
    withLock: (value, work) => bridge.withLock('state', value, work)
  } });
  await coordinator.beginHydration(scope);
  const sessions = await StorageDb.claimSessionsForAccount(scope.projectId, scope.accountScopeId);
  const view = {
    tabId, readMeta: () => bridge.readMeta(scope),
    StorageDb, state: State.normalizePanelState({ sessions, activeSessionId: 's00' }),
    async save(options = {}) {
      const state = view.state;
      const token = await coordinator.captureCommitView(scope);
      const result = await coordinator.commit(token, async persistenceContext => {
        return persist(StorageDb, state, { Migration: migrationStore, persistenceContext,
          deletedSessionIds: options.deletedSessionIds, recoveryRuns: options.recoveryRuns });
      }, { rebase: true, sessionTombstones: options.deletedSessionIds, ...options });
      if (!result.ok) throw Object.assign(new Error(result.reason), { code: result.reason });
      if (options.requireDurable) return true;
      return result.value;
    },
    async remove() {
      view.state.sessions[0].pendingInputs = [];
      await view.save({ queueMutation: { type: 'remove', sessionId: 's00', itemId: 'job' } });
    }
  };
  return view;
}

const queued = () => RunInputQueue.enqueue([], { id: 'job', text: 'Follow up', payload: { mode: 'auto' } }).queue;
const stored = (network, id = 's00') => network.db.peek('sessions', [scope.accountScopeId, id]);

function editorDeletion(view, confirm, getScope = () => scope, options = {}) {
  const context = { window: {}, document: {} };
  require('node:vm').runInNewContext(require('node:fs').readFileSync(
    require.resolve('../extension/src/content/sessionManager'), 'utf8'), context);
  const native = [], toasts = [];
  const manager = context.window.CodexOverleafSessionManager.create({
    SessionState: State, StorageDb: view.StorageDb, getScope,
    SessionMenuView: { create: () => ({}) }, SessionPanel: { getDisplayTitle: (_, session) => session.title },
    getSessionPanelInstance: () => null, tr: key => key, tx: en => en,
    getState: () => view.state, setState: next => { view.state = next; }, applyStateToPanel() {},
    showPluginConfirm: confirm, saveState: view.save,
    showPluginToast: (message, options) => toasts.push({ message, ...options }),
    sendBackgroundNative: async request => { native.push(request); return { ok: true }; },
    ...options
  });
  return { remove: () => manager.deleteSessionWithConfirm('s00'), native, toasts, isTransitioning: manager.isTransitioning };
}

test('an editor reset confirmed after a peer starts a run preserves the run and its final answer', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { codexThreadId: 'thread' });
  const deleted = new Set();
  const local = await page(network, 1, { ...migration, getDeletedSessionIds: () => [...deleted],
    async addSessionTombstones(_projectId, ids) { for (const id of ids) deleted.add(id); } });
  const peer = await page(network, 2);
  const editor = editorDeletion(local, async () => {
    assert.equal(stored(network).revision, 1);
    peer.state = State.updateActiveSession(peer.state, { runs: [
      { id: 'run', runProjectId: scope.projectId, task: 'Read paper', status: 'running' }
    ] });
    await peer.save();
    assert.equal(stored(network).revision, 2);
    return true;
  });
  await editor.remove();
  assert.equal(stored(network)?.revision, 2, 'the stale confirmation must keep the running revision');
  assert.equal(stored(network).record.runs[0].status, 'running');
  assert.equal(local.state.activeSessionId, 's00');
  assert.equal(network.db.peek('tombstones', [scope.accountScopeId, 's00']), undefined);
  assert.equal((await local.readMeta()).sessionTombstones?.s00, undefined);
  assert.equal(deleted.size, 0);
  assert.equal(editor.native.length, 0);
  assert.equal(editor.toasts.at(-1)?.status, 'warning');
  assert.match(editor.toasts.at(-1).message, /changed/i);
  Object.assign(peer.state.sessions[0].runs[0], { status: 'completed',
    events: [{ kind: 'report', title: 'Answer', detail: 'Peer answer', status: 'completed' }] });
  await peer.save();
  const saved = await connect(network, 3).getRecord('sessions', 's00');
  assert.equal(saved.runs[0].status, 'completed');
  assert.equal(saved.runs[0].events[0].detail, 'Peer answer');
});

test('editor deletion rejects a peer edit and cleans the idle thread only after a fresh confirmation', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { codexThreadId: 'thread' });
  seed(network, 's01');
  const local = await page(network, 1), peer = await page(network, 2);
  const stale = editorDeletion(local, async () => {
    peer.state = State.updateActiveSessionDraft(peer.state, 'Changed while confirming');
    await peer.save();
    return true;
  });
  await stale.remove();
  assert.equal(stored(network)?.record.task, 'Changed while confirming');
  assert.equal(stale.native.length, 0);
  assert.equal(stale.toasts.at(-1)?.status, 'warning');
  const fresh = editorDeletion(peer, async () => true);
  const hold = network.holdMessage('delete', 2);
  const deleting = fresh.remove();
  const request = await hold.entered.promise;
  assert.equal(request.message.expectedRevision, 2);
  assert.equal(peer.state.activeSessionId, 's00');
  assert.equal((await peer.readMeta()).sessionTombstones?.s00, undefined);
  assert.equal(fresh.native.length, 0);
  await network.deliver(request);
  await deleting;
  assert.equal(stored(network), undefined);
  assert.ok(network.db.peek('tombstones', [scope.accountScopeId, 's00']));
  assert.ok((await peer.readMeta()).sessionTombstones.s00);
  assert.equal(peer.state.activeSessionId, 's01');
  assert.equal(fresh.native.length, 1);
  assert.equal(fresh.native[0].method, 'codex.history.clearPlugin');
  assert.equal(fresh.native[0].params.threadId, 'thread');
});

test('a matching revision cannot delete a running or queued session', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const db = connect(network, 1);
  for (const fields of [{ runs: [{ id: 'run', status: 'running' }] }, { pendingInputs: queued() }]) {
    seed(network, 's00', fields);
    await assert.rejects(db.deleteRecord('sessions', 's00', { ...scope, expectedRevision: 1 }),
      { code: 'history_clear_busy' });
    assert.equal(stored(network).revision, 1);
    assert.equal(network.db.peek('tombstones', [scope.accountScopeId, 's00']), undefined);
  }
});

test('editor deletion stays in the confirmed route and removes never-stored drafts only while absent', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const local = await page(network, 1);
  const draft = State.normalizePanelState({ sessions: [record('s00', 'Unsaved draft')], activeSessionId: 's00' });
  local.state = draft;
  const unsaved = editorDeletion(local, async () => true);
  await unsaved.remove();
  assert.notEqual(local.state.activeSessionId, 's00');
  assert.equal(unsaved.native.length, 0);
  assert.equal(network.messages.some(({ message }) => ['delete', 'put', 'meta-write'].includes(message.method)), false);

  local.state = draft;
  const appeared = editorDeletion(local, async () => { seed(network, 's00'); return true; });
  await appeared.remove();
  assert.equal(local.state.activeSessionId, 's00');
  assert.equal(appeared.toasts.at(-1)?.status, 'warning');
  assert.equal(appeared.native.length, 0);
  const route = { ...scope, generation: 1 };
  const navigated = editorDeletion(local, async () => { route.generation++; return true; }, () => route);
  await navigated.remove();
  assert.equal(stored(network)?.revision, 1);
  assert.equal(navigated.native.length, 0);
  assert.equal(network.messages.some(({ message }) => message.method === 'delete'), false);
});

function compatibilityTombstones(network) {
  const context = { module: { exports: {} }, require: () => Db, chrome: network.chromeApi };
  require('node:vm').runInNewContext(require('node:fs').readFileSync(
    require.resolve('../extension/src/shared/storageMigration'), 'utf8'), context);
  const { loadSessionTombstones, addSessionTombstones, getDeletedSessionIds } = context.module.exports;
  return { ...migration, loadSessionTombstones, addSessionTombstones, getDeletedSessionIds };
}

async function interruptDeletion(view, id) {
  const remove = view.StorageDb.deleteRecord;
  view.StorageDb.deleteRecord = async () => { throw new Error('Interrupted deletion'); };
  try {
    await assert.rejects(view.save({ deletedSessionIds: [id] }), /Interrupted deletion/);
    assert.ok((await view.readMeta()).sessionTombstones[id]);
  } finally { view.StorageDb.deleteRecord = remove; }
}

test('busy and conflicting tombstone retries leave unrelated drafts writable and retry later', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const legacy = compatibilityTombstones(network);
  const local = await page(network, 1, legacy);
  const saveDraft = task => {
    local.state = State.updateActiveSessionDraft(local.state, task);
    return local.save({ requireDurable: true });
  };
  seed(network, 's01', { pendingInputs: queued() });
  const owner = await page(network, 2, legacy);
  await interruptDeletion(local, 's01');
  assert.equal(await saveDraft('While busy'), true);
  assert.equal(stored(network).record.task, 'While busy');
  assert.equal(stored(network, 's01').record.pendingInputs[0].status, 'queued');
  const hold = network.holdMessage('delete', 1);
  const saving = saveDraft('During conflict');
  const request = await hold.entered.promise;
  // A direct write under this page's lock advances the revision but keeps the queue busy.
  const current = await local.StorageDb.getRecord('sessions', 's01', { adopt: false });
  await local.StorageDb.putRecord('sessions', { ...current, task: 'Concurrent edit' }, { adopt: false });
  await network.deliver(request);
  assert.equal(await saving, true);
  assert.equal(stored(network).record.task, 'During conflict');
  assert.equal(stored(network, 's01').revision, 2);
  owner.state.sessions.find(session => session.id === 's01').pendingInputs = [];
  const receipts = await owner.save({ queueMutation: { type: 'remove', sessionId: 's01', itemId: 'job' } });
  assert.ok((await owner.readMeta()).queueTombstones.job);
  assert.deepEqual(receipts.find(item => item.id === 's01')?.pendingInputs, [], 'missing queue removal receipt');
  assert.deepEqual(stored(network, 's01').record.pendingInputs, []);
  assert.equal(stored(network, 's01').record.task, 'Concurrent edit');
  await saveDraft('After retry');
  assert.equal(stored(network, 's01'), undefined);
  assert.ok(network.db.peek('tombstones', [scope.accountScopeId, 's01']));
});

test('pending deletion accepts the existing run’s terminal result without admitting stale edits', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const legacy = compatibilityTombstones(network);
  seed(network, 's00', { runs: [{ id: 'run', runProjectId: scope.projectId, task: 'Read', status: 'running',
    startedAt: '2026-10-01T00:00:00Z', nativeRequestId: 'owner', nativeEventSeq: 4 }] });
  const owner = await page(network, 1, legacy), peer = await page(network, 2, legacy);
  await interruptDeletion(peer, 's00');
  owner.state = State.updateActiveSessionDraft(owner.state, 'Stale edit');
  const run = owner.state.sessions[0].runs[0];
  Object.assign(run, { status: 'completed', finishedAt: '2026-10-01T00:01:00Z', nativeRequestId: 'other',
    nativeEventSeq: 5, events: [{ kind: 'report', title: 'Answer', detail: 'Final answer', status: 'completed' }] });
  await owner.save();
  assert.equal(stored(network).revision, 1, 'a different request cannot settle this run');
  run.nativeRequestId = 'owner';
  const receipts = await owner.save();
  assert.equal(receipts.find(item => item.id === 's00')?.runs[0].status, 'completed', 'missing terminal receipt');
  assert.equal(stored(network).record.runs[0].events[0].detail, 'Final answer');
  assert.equal(stored(network).record.task, 'Original draft');
  assert.equal(network.db.peek('tombstones', [scope.accountScopeId, 's00']), undefined);
  await peer.save();
  assert.equal(stored(network), undefined);
  assert.ok(network.db.peek('tombstones', [scope.accountScopeId, 's00']));
  await owner.save();
  assert.equal(stored(network), undefined);
});

test('passive refresh keeps compatibility-tombstoned busy rows hidden after hydration', { timeout: 5000 }, async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  seed(network, 's01', { task: '' });
  const legacy = compatibilityTombstones(network);
  await interruptDeletion(await page(network, 1, legacy), 's00');
  const peer = network.client(2), db = peer.bridge.decorate(Db);
  const getDeletedSessionIds = async id => legacy.getDeletedSessionIds(await legacy.loadSessionTombstones(), id);
  const sessions = await db.claimSessionsForAccount(scope.projectId, scope.accountScopeId, await getDeletedSessionIds(scope.projectId));
  let state = State.normalizePanelState({ sessions, activeSessionId: 's01' });
  assert.deepEqual(state.sessions.map(item => item.id), ['s01']);
  const applied = deferred();
  const sync = ViewSync.install({ Bridge: peer.bridge, StorageDb: db, getDeletedSessionIds,
    getScope: () => scope, getState: () => state, setState: next => { state = next; },
    normalize: State.normalizePanelState, render: () => applied.resolve(), isBusy: () => false,
    notice: error => applied.resolve(error) });
  context.after(() => sync.dispose());
  await connect(network, 3).putRecord('sessions', record('s02', 'Another draft'));
  assert.equal(await applied.promise, undefined);
  assert.deepEqual(state.sessions.map(item => item.id).sort(), ['s01', 's02']);
  assert.equal(stored(network).record.pendingInputs[0].status, 'queued');
});

test('closing a replacement session’s subagent viewer restores the composer after Native cleanup', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { codexThreadId: 'thread' });
  seed(network, 's01');
  const local = await page(network, 1);
  const composer = { isConnected: true, inert: false }, entered = deferred(), cleanup = deferred();
  const editor = editorDeletion(local, async () => true, () => scope, {
    setSessionTransition(pending, deletingActive) { if (deletingActive) composer.inert = pending; },
    sendBackgroundNative: () => { entered.resolve(); return cleanup.promise; }
  });
  const deleting = editor.remove();
  await entered.promise;
  assert.equal(local.state.activeSessionId, 's01');
  let View;
  require('node:vm').runInNewContext(require('node:fs').readFileSync(
    require.resolve('../extension/src/content/subagentActivityView'), 'utf8'), {
    CodexOverleafModuleRegistry: { define(_name, _deps, factory) {
      View = factory({ effectiveStatus: agent => agent.status, elapsedMs: () => null }, { project: () => ({ blocks: [] }) });
    } }
  });
  const make = () => ({ dataset: {}, isConnected: true, append() {}, remove() {}, focus() {}, before() {},
    setAttribute() {}, insertAdjacentHTML() {}, addEventListener(type, listener) { this[type] = listener; } });
  const panel = { children: [composer], append() {}, querySelector: () => null };
  const viewer = View.create({ getPanel: () => panel, tx: en => en, make, icon: make, renderBlocks() {},
    plain: value => value || '', plainThought: text => text });
  const card = { id: 'run', events: make(), run: { status: 'completed', subagents: [{ key: 'agent', status: 'completed' }] } };
  viewer.update(card);
  card.subagentGroup.cache.get('agent').el.click();
  assert.equal(viewer.isOpen(), true);
  assert.equal(composer.inert, true);
  cleanup.resolve({ ok: true });
  await deleting;
  const lockedWhileViewing = composer.inert;
  viewer.close();
  assert.equal(composer.inert, false, 'the viewer restored the deletion lock');
  assert.equal(lockedWhileViewing, true, 'finishing cleanup must not unlock the open viewer');
});

test('discarding a local draft does not suppress a later session with a reused id', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const local = await page(network, 1);
  local.state = State.normalizePanelState({ activeSessionId: 's00', sessions: [record('s00', 'Discard')] });
  await editorDeletion(local, async () => true).remove();
  const next = { ...record('s00', 'New session'), createdAt: '2026-10-02T00:00:00Z' };
  local.state = State.normalizePanelState({ activeSessionId: 's00', sessions: [next] });
  await local.save();
  assert.equal(stored(network)?.record.task, 'New session');
  await local.StorageDb.putRecord('sessions', record('s00', 'Late old snapshot'));
  assert.equal(stored(network).record.task, 'New session');
});

test('an outstanding first save cannot resurrect a locally deleted draft on reload', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const local = await page(network, 1);
  local.state = State.normalizePanelState({ sessions: [record('s00', 'Unsaved draft')], activeSessionId: 's00' });
  const hold = network.holdMessage('put', 1);
  const firstSave = local.save();
  const request = await hold.entered.promise;
  const waiting = deferred();
  network.chromeApi.runtime.onConnect.addListener(() => waiting.resolve());
  const editor = editorDeletion(local, async () => true);
  const deleting = editor.remove();
  // Release the first write when deletion queues for the lock or returns prematurely.
  await Promise.race([waiting.promise, deleting]);
  await network.deliver(request);
  await Promise.all([firstSave, deleting]);
  assert.notEqual(local.state.activeSessionId, 's00');
  assert.equal(await connect(network, 2).getRecord('sessions', 's00'), null, 'a late first save revived the draft');
});

test('a snapshot queued during local discard saves only its other sessions', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const local = await page(network, 1);
  local.state = State.normalizePanelState({ activeSessionId: 's00',
    sessions: [record('s00', 'Discard'), record('s01', 'Keep')] });
  const checking = deferred();
  const editor = editorDeletion(local, async () => {
    checking.resolve(network.holdMessage('get', 1).entered.promise);
    return true;
  });
  const deleting = editor.remove();
  const request = await checking.promise;
  const snapshot = local.save();
  await network.deliver(request);
  await Promise.all([deleting, snapshot]);
  assert.equal(local.state.activeSessionId, 's01');
  assert.equal(stored(network), undefined);
  assert.equal(stored(network, 's01').record.task, 'Keep');
  assert.equal(editor.native.length, 0);
});

test('editor deletion protects locally busy work even when storage still shows an idle session', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const local = await page(network, 1);
  const editor = editorDeletion(local, async () => true);
  const session = local.state.sessions[0];
  const inputs = ['queued', 'claimed', 'executing', 'steering'].map(status => ({ pendingInputs: [{ ...queued()[0], status }] }));
  for (const fields of [...inputs, { runs: [{ status: 'running' }] }, { runs: [{ status: 'queued' }] },
    { runs: [{ undoStatus: 'running' }] }, { runs: [{ retryingWriteback: true }] }]) {
    Object.assign(session, { pendingInputs: [], runs: [] }, fields);
    await editor.remove();
    assert.equal(stored(network)?.revision, 1, 'a local task was deleted before its busy state reached storage');
    assert.equal(editor.toasts.at(-1)?.status, 'warning');
  }
  assert.equal(editor.native.length, 0);
});

test('editor deletion locks admission and rechecks the draft after a delayed acknowledgement', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const local = await page(network, 1);
  let readOnly = false;
  const editor = editorDeletion(local, async () => true, () => scope, {
    setSessionTransition: pending => { readOnly = pending; }
  });
  const hold = network.holdMessage('delete', 1);
  const deleting = editor.remove();
  const request = await hold.entered.promise;
  const blocked = readOnly && editor.isTransitioning();
  // Simulate an already-dispatched local writer that bypasses composer admission.
  local.state = State.updateActiveSessionDraft(local.state, 'Late edit');
  await network.deliver(request);
  await deleting;
  assert.ok(blocked, 'the composer and run admission remained open during shared deletion');
  assert.equal(local.state.task, 'Late edit');
  assert.equal(editor.native.length, 0);
  assert.equal((await local.readMeta()).sessionTombstones?.s00, undefined);
  assert.equal(editor.toasts.at(-1)?.status, 'warning');
  assert.equal(readOnly || editor.isTransitioning(), false);
});

test('hydration during a shared write remembers stored sessions without adopting a merge baseline', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const db = connect(network, 1);
  const sessions = await db.withSharedLock('state', scope, () =>
    db.claimSessionsForAccount(scope.projectId, scope.accountScopeId));
  const local = { StorageDb: db, state: State.normalizePanelState({ sessions, activeSessionId: 's00' }) };
  await connect(network, 2).deleteRecord('sessions', 's00', { ...scope, expectedRevision: 1 });
  const editor = editorDeletion(local, async () => true);
  await editor.remove();
  assert.equal(local.state.activeSessionId, 's00', 'missing shared history was treated as an unsaved draft');
  assert.equal(editor.toasts.at(-1)?.status, 'warning');
  assert.equal(editor.native.length, 0);
  assert.equal(db.hasUnpersistedSharedSession({ ...sessions[0], task: 'Local change' }), false);
});

test('queue cleanup does not make unseen peer runs, Undo and draft the next autosave baseline', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued(), runs: [
    { id: 'run', task: 'Edit paper', status: 'running', mode: 'auto', runProjectId: scope.projectId }
  ] });
  const local = await page(network, 1), peer = await page(network, 2);
  const remote = peer.state.sessions[0];
  remote.updatedAt = '2025-01-03T00:00:00Z';
  remote.task = 'Peer draft';
  Object.assign(remote.runs[0], { status: 'completed',
    events: [{ kind: 'report', title: 'Answer', detail: 'Peer answer', status: 'completed' }],
    appliedOperations: [{ type: 'edit', path: 'main.tex', replaceAll: 'after' }],
    undoOperations: [{ type: 'edit', path: 'main.tex', replaceAll: 'before' }],
    undoBaseFiles: [{ path: 'main.tex', content: 'before' }], undoExpectedFiles: [{ path: 'main.tex', content: 'after' }] });
  await peer.save();
  const completed = stored(network).record.runs[0];
  assert.equal(completed.undoOperations.length, 1);
  await local.remove();
  assert.deepEqual(stored(network).record.pendingInputs, []);
  assert.equal(stored(network).record.task, 'Peer draft');
  const session = local.state.sessions[0];
  Object.assign(session, { title: 'Local rename', titleSource: 'manual', updatedAt: '2025-01-04T00:00:00Z' });
  await local.save();
  const saved = stored(network).record;
  assert.equal(saved.title, 'Local rename');
  assert.deepEqual(saved.runs, [completed]);
  assert.equal(saved.task, 'Peer draft');
  assert.deepEqual(saved.pendingInputs, []);
});

async function schedule(view, { save = view.save, start, prepareClaim, resume = false } = {}) {
  const finished = deferred();
  const scheduler = Scheduler.create({
    getQueue: () => view.state.sessions[0].pendingInputs,
    setQueue: (_sessionId, queue) => { view.state.sessions[0].pendingInputs = queue; },
    prepareClaim,
    randomUUID: () => `claim-${view.tabId}-${resume ? 'resume' : 'first'}`,
    async persist(options) {
      if (resume && options.queueMutation.type === 'transition') return save(options);
      try { return await save(options); }
      finally { if (options.queueMutation.type !== 'claim') finished.resolve(null); }
    },
    start: start || (item => finished.resolve(item))
  });
  if (resume) await scheduler.resume('s00');
  else assert.equal(scheduler.scheduleOne('s00'), true);
  return finished.promise;
}

function expireClaim(context) {
  const later = Date.now() + 61_000;
  context.mock.method(Date, 'now', () => later);
}

test('the tab that lost a claim can resume and start once the other writer expires', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const owner = await page(network, 1), local = await page(network, 2);
  const first = await schedule(owner);
  assert.equal(await schedule(local), null);
  const paused = local.state.sessions[0].pendingInputs[0];
  assert.equal(paused.status, 'paused');
  assert.equal(paused.pauseReason, 'queue_revision_conflict');
  assert.equal(stored(network).record.pendingInputs[0].claimToken, first.claimToken);
  expireClaim(context);
  const started = await schedule(local, { resume: true });
  assert.equal(started?.id, 'job', local.state.sessions[0].pendingInputs[0].pauseReason);
  assert.notEqual(started.claimToken, first.claimToken);
  const saved = stored(network).record.pendingInputs[0];
  assert.equal(saved.status, 'claimed');
  assert.equal(saved.claimToken, started.claimToken);
  const meta = await local.readMeta();
  assert.equal(meta.queueClaims.job.ownerId, 'writer-2');
  assert.equal(meta.queueClaims.job.claimToken, started.claimToken);
});

test('saving a draft during a foreign claim still permits removal after expiry', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const owner = await page(network, 1), local = await page(network, 2);
  Object.assign(owner.state.sessions[0], { title: 'Peer rename', titleSource: 'manual' });
  const first = await schedule(owner);
  local.state = State.updateActiveSessionDraft(local.state, 'Local draft');
  await local.save();
  assert.equal(local.state.sessions[0].pendingInputs[0].status, 'queued');
  assert.equal(stored(network).record.pendingInputs[0].claimToken, first.claimToken);
  expireClaim(context);
  await local.remove();
  assert.deepEqual(stored(network).record.pendingInputs, []);
  assert.equal(stored(network).record.task, 'Local draft');
  assert.equal(stored(network).record.title, 'Peer rename');
  const meta = await local.readMeta();
  assert.ok(meta.queueTombstones.job);
  assert.deepEqual(meta.queueClaims, {});
});

test('removing a stale queued copy after rebase deletes the peer-paused item, not the newer draft', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const peer = await page(network, 1), local = await page(network, 2);
  const remote = peer.state.sessions[0];
  remote.pendingInputs = RunInputQueue.pauseAll(remote.pendingInputs, 'session_inactive');
  await peer.save({ queueMutation: { type: 'transition', sessionId: remote.id } });
  peer.state = State.updateActiveSessionDraft(peer.state, 'Newer peer draft');
  await peer.save();
  await local.save();
  assert.equal(stored(network).record.pendingInputs[0].status, 'paused');
  assert.equal(local.state.sessions[0].pendingInputs[0].status, 'queued');
  await local.remove();
  assert.deepEqual(stored(network).record.pendingInputs, []);
  assert.equal(stored(network).record.task, 'Newer peer draft');
  const meta = await local.readMeta();
  assert.ok(meta.queueTombstones.job);
  assert.equal(meta.pendingCommit, null);
});

test('a stale tab cannot claim or start a deleted Auto item after a normal save rebases the queue', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const local = await page(network, 1), peer = await page(network, 2);
  await peer.remove();
  local.state = State.updateActiveSessionDraft(local.state, 'Local edit');
  await local.save();
  assert.equal(local.state.sessions[0].pendingInputs[0].executionSnapshot.mode, 'auto');
  assert.deepEqual(stored(network).record.pendingInputs, []);
  network.messages.length = 0;
  const started = await schedule(local);
  assert.equal(network.messages.some(({ message }) => message.meta?.queueClaims?.job), false);
  assert.equal(started, null);
  assert.deepEqual(stored(network).record.pendingInputs, []);
});

test('promotion requires a durable claim receipt and matching queued item', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const skipped = await page(network, 1);
  assert.equal(await schedule(skipped, { save: async () => undefined }), null);
  const missing = await page(network, 3);
  missing.StorageDb.putRecords = async () => [stored(network).record];
  assert.equal(await schedule(missing), null);
  const owner = await page(network, 2);
  const item = await schedule(owner);
  assert.equal(item.id, 'job');
  const saved = stored(network).record.pendingInputs[0];
  assert.equal(saved.status, 'claimed');
  assert.equal(saved.claimToken, item.claimToken);
});

test('promotion merges a durable claim into a newer peer draft without reverting it', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const local = await page(network, 1), peer = await page(network, 2);
  peer.state = State.updateActiveSessionDraft(peer.state, 'Newer peer draft');
  Object.assign(peer.state.sessions[0], { title: 'Peer rename', titleSource: 'manual' });
  await peer.save();
  const draft = stored(network).record;
  assert.ok(Date.parse(draft.updatedAt) > Date.parse(local.state.sessions[0].updatedAt));
  const started = await schedule(local);
  assert.equal(started?.id, 'job');
  const saved = stored(network).record;
  assert.equal(saved.pendingInputs[0].status, 'claimed');
  assert.equal(saved.pendingInputs[0].claimToken, started.claimToken);
  assert.equal(saved.task, 'Newer peer draft');
  assert.equal(saved.title, 'Peer rename');
  assert.equal(saved.updatedAt, draft.updatedAt);
});

test('a follow-up queued during cancellation is saved before immediate promotion', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const local = await page(network, 1), finished = deferred();
  const session = local.state.sessions[0];
  let currentRun = { recordId: 'cancelling' }, pending;
  const coordinator = Scheduler.createCoordinator({
    getCurrentRun: () => currentRun, getSession: () => session, getActiveSession: () => session,
    getTask: () => 'Follow up', capturePayload: () => ({ mode: 'auto' }),
    randomUUID: () => pending ? 'claim-token' : 'job',
    setQueue: (_sessionId, queue) => { session.pendingInputs = queue; },
    saveSoon: options => { pending = { queueMutations: [options.queueMutation] }; },
    prepareClaim: async () => Sessions.flushPendingQueueSave(pending, null, async options => {
      assert.equal(options.requireDurable, true);
      await local.save({ ...pending, ...options });
    }),
    async save(options) {
      try { return await local.save(options); }
      finally { if (options.queueMutation.type === 'transition' || options.queueMutation.type === 'release') finished.resolve(null); }
    },
    run: item => finished.resolve(item)
  });
  coordinator.queueComposerInput();
  assert.deepEqual(stored(network).record.pendingInputs, []);
  currentRun = null;
  await coordinator.scheduler.afterSettlement({ sessionId: session.id, status: 'cancelled', continueQueue: true });
  const started = await finished.promise;
  assert.equal(started?.id, 'job');
  assert.equal(started.sourceRunId, 'cancelling');
  const saved = stored(network).record.pendingInputs[0];
  assert.equal(saved.status, 'claimed');
  assert.equal(saved.claimToken, started.claimToken);
  assert.deepEqual(network.messages.flatMap(({ message }) => (message.entries || [])
    .map(entry => entry.record.pendingInputs[0]?.status)), ['queued', 'claimed']);
});

test('a failed durable flush after an in-flight save pauses the follow-up before claiming', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const local = await page(network, 1), inFlight = deferred();
  local.state.sessions[0].pendingInputs = queued();
  let flushed = false;
  const result = schedule(local, { prepareClaim: () => Sessions.flushPendingQueueSave(null, inFlight.promise,
    async () => {
      flushed = true;
      throw Object.assign(new Error('Flush failed'), { code: 'flush_failed' });
    }) });
  assert.equal(flushed, false);
  inFlight.resolve();
  assert.equal(await result, null);
  assert.equal(flushed, true);
  assert.equal(network.messages.some(({ message }) => message.meta?.queueClaims?.job), false);
  const saved = stored(network).record.pendingInputs[0];
  assert.equal(saved.status, 'paused');
  assert.equal(saved.pauseReason, 'flush_failed');
});

test('failed start releases the durable claim as paused even after a newer peer draft', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const local = await page(network, 1), peer = await page(network, 2);
  peer.state = State.updateActiveSessionDraft(peer.state, 'Newer peer draft');
  await peer.save();
  let attempts = 0;
  await schedule(local, { start: () => {
    attempts++;
    throw Object.assign(new Error('Start failed'), { code: 'start_failed' });
  } });
  assert.equal(attempts, 1);
  const saved = stored(network).record;
  assert.equal(saved.pendingInputs[0].status, 'paused');
  assert.equal(saved.pendingInputs[0].claimToken, '');
  assert.equal(saved.task, 'Newer peer draft');
  assert.deepEqual(network.messages.filter(({ message }) => message.method === 'meta-write').at(-1).message.meta.queueClaims, {});
});

test('journal recovery persists run progress alongside a newer peer draft', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { runs: [{ id: 'run', runProjectId: scope.projectId, task: 'Read', status: 'running' }] });
  const local = await page(network, 1), peer = await page(network, 2);
  peer.state = State.updateActiveSessionDraft(peer.state, 'Newer peer draft');
  await peer.save();
  local.state.sessions[0].runs[0].nativeEventSeq = 42;
  await local.save({ recoveryRuns: [{ ...scope, sessionId: 's00', runId: 'run' }] });
  const saved = stored(network).record;
  assert.equal(saved.runs[0].nativeEventSeq, 42);
  assert.equal(saved.task, 'Newer peer draft');
});

test('deletions and interrupted cleanup scan unseen sessions, but historical tombstones do not', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const local = await page(network, 1);
  seed(network, 's01', { pendingInputs: queued() });
  seed(network, 's02');
  await local.save({ queueMutation: { type: 'remove', sessionId: 's01', itemId: 'job' } });
  assert.deepEqual(stored(network, 's01').record.pendingInputs, []);
  const remove = local.StorageDb.deleteRecord;
  local.StorageDb.deleteRecord = async () => { throw new Error('Interrupted deletion'); };
  await assert.rejects(local.save({ deletedSessionIds: ['s02'] }), /Interrupted deletion/);
  local.StorageDb.deleteRecord = remove;
  await local.save();
  assert.equal(stored(network, 's02'), undefined);
  network.messages.length = 0;
  local.state = State.updateActiveSessionDraft(local.state, 'After cleanup');
  await local.save();
  const reads = network.messages.filter(({ message }) => ['get', 'list'].includes(message.method));
  assert.deepEqual(reads.map(({ message }) => [message.method, message.id]), [['get', 's00']]);
  assert.equal(stored(network).record.task, 'After cleanup');
});

test('a recovered queue transaction and dashboard tombstones retry incomplete session deletions', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const deleted = new Set();
  const migrationStore = { ...migration, getDeletedSessionIds: () => [...deleted],
    async addSessionTombstones(_projectId, ids) { for (const id of ids) deleted.add(id); } };
  seed(network, 's00', { pendingInputs: queued() });
  const local = await page(network, 1, migrationStore);
  seed(network, 's01');
  seed(network, 's02');
  const remove = local.StorageDb.deleteRecord;
  local.StorageDb.deleteRecord = async () => { throw new Error('Interrupted deletion'); };
  await assert.rejects(local.save({ deletedSessionIds: ['s01'],
    queueMutation: { type: 'remove', sessionId: 's00', itemId: 'job' } }), /Interrupted deletion/);
  assert.equal(deleted.has('s01'), true);
  const recovered = network.messages.filter(({ message }) => message.method === 'meta-write').at(-1).message.meta;
  assert.ok(recovered.sessionTombstones.s01);
  assert.equal(recovered.pendingCommit, null);
  assert.deepEqual(recovered.queueTombstones, {});
  local.StorageDb.deleteRecord = remove;
  await local.save();
  assert.equal(stored(network, 's01'), undefined);
  assert.equal(stored(network).record.pendingInputs[0].id, 'job');
  deleted.add('s02');
  await local.save();
  assert.equal(stored(network, 's02'), undefined);
  network.messages.length = 0;
  await local.save();
  assert.equal(network.messages.some(({ message }) => message.method === 'list'), false);
});

async function countSessionPuts(network) {
  const database = await new Promise(resolve => {
    const request = network.db.indexedDB.open();
    request.onsuccess = () => resolve(request.result);
  });
  const ids = [], transaction = database.transaction;
  database.transaction = (...args) => {
    const tx = transaction(...args), objectStore = tx.objectStore;
    tx.objectStore = name => {
      const store = objectStore(name), put = store.put;
      if (name === 'sessions') store.put = row => { ids.push(row.id); return put(row); };
      return store;
    };
    return tx;
  };
  return ids;
}

test('a shared save writes only changed sessions, including in-place run progress', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const ids = ['s00', 's01', 's02'];
  for (const id of ids) seed(network, id, { runs: [{ id: `run-${id}`, task: 'Read paper',
    runProjectId: scope.projectId, status: 'completed' }] });
  const local = await page(network, 1);
  assert.equal(local.state.sessions.length, ids.length);
  const puts = await countSessionPuts(network);
  network.messages.length = 0;
  local.state = State.updateActiveSessionDraft(local.state, 'One edited draft');
  await local.save();
  const submitted = network.messages.flatMap(({ message }) => (message.entries || []).map(entry => entry.record.id));
  assert.deepEqual(submitted, ['s00']);
  assert.deepEqual(puts, ['s00']);
  assert.equal(stored(network).record.task, 'One edited draft');
  for (const id of ids.slice(1)) assert.equal(stored(network, id).revision, 1);
  puts.length = 0;
  await local.save();
  assert.deepEqual(puts, []);
  local.state.sessions[1].runs[0].nativeEventSeq = 42;
  await local.save();
  assert.deepEqual(puts, ['s01']);
  assert.equal(stored(network, 's01').record.runs[0].nativeEventSeq, 42);
});

test('a no-op shared batch gives a durable receipt without rewriting an unchanged row', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const legacy = { ...scope, id: 'legacy', task: 'Earlier draft' };
  network.db.seed('sessions', { ...scope, id: legacy.id, record: legacy, revision: 1 });
  const { StorageDb } = await page(network, 1);
  const puts = await countSessionPuts(network);
  const existing = await StorageDb.getRecord('sessions', 's00');
  const [saved, earlier] = await StorageDb.putRecords('sessions', [existing, await StorageDb.getRecord('sessions', legacy.id)]);
  assert.equal(saved.sharedRevision, existing.sharedRevision);
  assert.equal(earlier.sharedRevision, 1);
  assert.deepEqual(puts, []);
  const peer = await page(network, 2);
  peer.state = State.updateActiveSessionDraft(peer.state, 'New peer draft');
  await peer.save();
  puts.length = 0;
  const merged = await StorageDb.putRecord('sessions', existing);
  assert.equal(merged.task, 'New peer draft');
  assert.equal(merged.sharedRevision, 2);
  assert.deepEqual(puts, []);
});
