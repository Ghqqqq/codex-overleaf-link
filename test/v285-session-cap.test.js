'use strict';

// v2.8.5 D5: the 20-session cap deletes what it says, through the normal
// delete path, and never drops a session silently.

const assert = require('node:assert/strict');
const test = require('node:test');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const Panel = require('../extension/src/content/scopedPersistencePanelState');
const Sessions = require('../extension/src/content/sessionPersistence');
const Transaction = require('../extension/src/shared/scopedPersistenceTransaction');
const SessionForkController = require('../extension/src/content/sessionForkController');
const { createNetwork } = require('./_helpers/sharedSessionServiceHarness');
const { createSessionManager } = require('./_helpers/v285SessionDom');

// Values built inside the vm contexts have foreign prototypes.
const plain = value => JSON.parse(JSON.stringify(value));
const day = (n, hour = 0) => `2026-11-${String(n).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;

function session(id, { created = day(1), runAt = '', status = 'completed', ...rest } = {}) {
  return {
    id, title: `Session ${id}`, titleSource: 'manual', createdAt: created, updatedAt: created,
    codexThreadId: `thread-${id}`,
    runs: runAt ? [{ id: `run-${id}`, task: 'Read paper', status, startedAt: runAt, finishedAt: status === 'running' ? '' : runAt }] : [],
    ...rest
  };
}

// Twenty sessions; s01 is the oldest by run time but running, s02 the oldest idle one.
function fullState(overrides = {}) {
  const sessions = [];
  for (let i = 0; i < 20; i += 1) {
    const id = `s${String(i).padStart(2, '0')}`;
    sessions.push(session(id, { runAt: day(2 + i) }));
  }
  sessions[1] = session('s01', { runAt: day(1, 1), status: 'running' });
  sessions[2] = session('s02', { runAt: day(1, 2) });
  // A rename bumps updatedAt but is not use: s03 must still be older than s04.
  sessions[3] = session('s03', { runAt: day(1, 3), updatedAt: day(28) });
  sessions[4] = session('s04', { runAt: day(1, 4) });
  return State.normalizePanelState({ sessions, activeSessionId: 's19', ...overrides });
}

function createHarness(options = {}) {
  return createSessionManager({
    ...options,
    view: options.view || { state: options.state || fullState() },
    confirm: () => (options.choice === undefined ? 'cancel' : options.choice)
  });
}

test('normalization keeps every session: nothing is evicted silently', () => {
  const sessions = Array.from({ length: 25 }, (_, index) => session(`n${index}`, { runAt: day(1 + index) }));
  const state = State.normalizePanelState({ sessions, activeSessionId: 'n0' });
  assert.equal(state.sessions.length, 25);
  assert.equal(state.activeSessionId, 'n0');
  assert.deepEqual(state.sessions.map(item => item.id), sessions.map(item => item.id));
});

test('the eviction candidate is the least recently used idle session', () => {
  const state = fullState();
  // s01 is older but running; s03's rename does not make it recent.
  assert.equal(State.pickSessionToEvict(state.sessions, { excludeIds: ['s19'] }).id, 's02');
  assert.equal(State.pickSessionToEvict(state.sessions, { excludeIds: ['s19', 's02'] }).id, 's03');
  // Queued follow-ups, running Undo and caller-reported busy sessions are skipped too.
  const queued = state.sessions.map(item => item.id === 's02'
    ? { ...item, pendingInputs: [{ id: 'q', status: 'queued', text: 'Next' }] } : item);
  assert.equal(State.pickSessionToEvict(queued, { excludeIds: ['s19'] }).id, 's03');
  const undoing = state.sessions.map(item => item.id === 's02'
    ? { ...item, runs: [{ ...item.runs[0], undoStatus: 'running' }] } : item);
  assert.equal(State.pickSessionToEvict(undoing, { excludeIds: ['s19'] }).id, 's03');
  assert.equal(State.pickSessionToEvict(state.sessions, { excludeIds: ['s19'], isBusy: item => item.id === 's02' }).id, 's03');
  // The active session is never offered even when it is the oldest.
  assert.equal(State.pickSessionToEvict(state.sessions, { excludeIds: ['s02'] }).id, 's03');
  // A fork counts from its own creation, not from its copied runs.
  assert.ok(State.getSessionActivityTime(session('f', { created: day(29), runAt: day(1) })) === Date.parse(day(29)));
});

test('a new session at the cap names the least recently used idle session and creates nothing on cancel', async () => {
  const { manager, calls, view } = createHarness({ choice: 'cancel' });
  const before = view.state.sessions.map(item => item.id);
  await manager.startNewSession();
  assert.equal(calls.confirms.length, 1);
  const dialog = calls.confirms[0];
  assert.equal(dialog.title, I18n.t('en', 'sessionEvictTitle'));
  assert.ok(dialog.message.includes('Session s02'));
  assert.ok(dialog.message.includes(String(State.SESSION_LIMIT)));
  assert.deepEqual(plain(dialog.choices.map(choice => choice.value)), ['cancel', 'choose', 'delete']);
  assert.equal(dialog.choices[1].label, I18n.t('en', 'sessionEvictChooseAnother'));
  assert.deepEqual(view.state.sessions.map(item => item.id), before);
  assert.equal(calls.saves.length, 0);
  assert.equal(calls.native.length, 0);
});

test('"Choose another…" opens the switcher and deletes nothing', async () => {
  const { manager, calls, view, panel } = createHarness({ choice: 'choose' });
  await manager.startNewSession();
  assert.equal(calls.menuOpened, 1);
  assert.equal(panel.querySelector('[data-session-menu]').hidden, false);
  assert.equal(view.state.sessions.length, 20);
  assert.equal(calls.native.length, 0);
});

test('confirming deletes through the normal delete path, then creates the session', async () => {
  const { manager, calls, view } = createHarness({ choice: 'delete' });
  await manager.startNewSession();
  assert.equal(view.state.sessions.some(item => item.id === 's02'), false);
  assert.equal(view.state.sessions.some(item => item.id === 's01'), true, 'the running session is kept');
  assert.equal(view.state.sessions.length, 20);
  const created = State.getActiveSession(view.state);
  assert.ok(!['s19', 's02'].includes(created.id));
  // Same as a manual delete: a tombstoning save, then Native history cleanup.
  assert.deepEqual(plain(calls.saves[0]), { deletedSessionIds: ['s02'] });
  assert.deepEqual(plain(calls.native.map(request => request.method)), ['codex.history.clearPlugin']);
  assert.deepEqual(plain(calls.native[0].params), { sessionId: 's02', threadId: 'thread-s02' });
  assert.equal(calls.toasts.at(-1).key, 'delete-session:s02');
  assert.equal(calls.toasts.at(-1).message, I18n.t('en', 'deleteSessionDeletedToast'));
});

test('below the cap a new session needs no dialog', async () => {
  const state = fullState();
  state.sessions = state.sessions.slice(1);
  const { manager, calls, view } = createHarness({ state });
  await manager.startNewSession();
  assert.equal(calls.confirms.length, 0);
  assert.equal(view.state.sessions.length, 20);
});

test('the shared store loses the evicted record and gains its tombstone', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const scope = { accountScopeId: 'account-one', projectId: 'project-one' };
  for (const item of fullState().sessions) {
    const record = Db.buildSessionRecord({ ...scope, ...item }, { preserveRunActionPayload: true });
    network.db.seed('sessions', { ...scope, id: item.id, record, revision: 1 });
  }
  const { bridge } = network.client(1);
  const StorageDb = bridge.decorate(Db);
  const coordinator = Transaction.createCoordinator({ writerId: 'writer-1', adapter: {
    read: bridge.readMeta, write: bridge.writeMeta, withLock: (value, work) => bridge.withLock('state', value, work)
  } });
  await coordinator.beginHydration(scope);
  const stored = await StorageDb.claimSessionsForAccount(scope.projectId, scope.accountScopeId);
  const migration = { loadPrefs: async () => ({}), savePrefs: async () => {}, loadSessionTombstones: async () => ({}) };
  const view = { state: State.normalizePanelState({ sessions: stored, activeSessionId: 's19' }) };
  view.save = async (options = {}) => {
    const token = await coordinator.captureCommitView(scope);
    const result = await coordinator.commit(token, persistenceContext => Panel.persistPanelState({
      state: view.state, compactState: State.prepareStateForStorage(view.state), projectId: scope.projectId,
      StorageDb, SessionPersistence: Sessions, Migration: migration, persistenceContext,
      deletedSessionIds: options.deletedSessionIds,
      normalizeExperimentalOtByProject: value => value || {}, normalizeGovernanceRulesByProject: value => value || {},
      normalizeCustomInstructionsByProject: value => value || {}
    }), { rebase: true, sessionTombstones: options.deletedSessionIds });
    if (!result.ok) throw Object.assign(new Error(result.reason), { code: result.reason });
    return result.value;
  };
  assert.equal(StorageDb.sharedSessionsEnabled(), true);
  const { manager, calls } = createHarness({ choice: 'delete', view, StorageDb, getScope: () => scope });
  await manager.startNewSession();
  assert.equal(network.db.peek('sessions', [scope.accountScopeId, 's02']), undefined);
  assert.ok(network.db.peek('tombstones', [scope.accountScopeId, 's02']));
  assert.ok(network.db.peek('sessions', [scope.accountScopeId, 's01']), 'the running session stays stored');
  assert.deepEqual(plain(calls.native.map(request => request.params)), [{ sessionId: 's02', threadId: 'thread-s02' }]);
  assert.equal(view.state.sessions.some(item => item.id === 's02'), false);
});

function forkableState() {
  const state = fullState();
  const source = state.sessions.find(item => item.id === 's02');
  source.runs[0].codexTurnId = 'turn-1';
  source.runs[0].codexThreadId = 'thread-s02';
  state.activeSessionId = 's02';
  return State.setActiveSession(state, 's02');
}

function forkController(view, extra = {}) {
  const native = [];
  const controller = SessionForkController.create({
    SessionState: State,
    getState: () => view.state,
    setState: next => { view.state = next; },
    sendBackgroundNative: async request => {
      native.push(request);
      return request.method === 'codex.thread.fork' ? { ok: true, result: { threadId: 'thread-fork' } } : { ok: true };
    },
    saveState: async () => true,
    applyStateToPanel() {},
    showPluginToast() {},
    tr: (key, params) => I18n.t('en', key, params),
    ...extra
  });
  return { controller, native };
}

test('a fork at the cap is gated before any Native thread exists', async () => {
  const view = { state: forkableState() };
  const asked = [];
  const { controller, native } = forkController(view, {
    ensureSessionRoom: async options => { asked.push(options); return false; }
  });
  assert.equal(await controller.forkRunFromNode('run-s02'), null);
  assert.deepEqual(plain(asked), [{ excludeIds: ['s02'] }]);
  assert.equal(native.length, 0);
  assert.equal(view.state.sessions.length, 20);
});

test('the fork gate offers a session other than the source and deletes it first', async () => {
  const harness = createHarness({ choice: 'delete', state: forkableState() });
  const { controller, native } = forkController(harness.view, {
    ensureSessionRoom: options => harness.manager.ensureSessionRoom(options)
  });
  const forked = await controller.forkRunFromNode('run-s02');
  // s02 is the oldest idle session but is the source, so s03 is offered.
  assert.ok(harness.calls.confirms[0].message.includes('Session s03'));
  assert.equal(harness.view.state.sessions.some(item => item.id === 's03'), false);
  assert.deepEqual(plain(harness.calls.native[0].params), { sessionId: 's03', threadId: 'thread-s03' });
  assert.equal(native[0].method, 'codex.thread.fork');
  assert.ok(forked);
  assert.equal(harness.view.state.sessions.length, 20);
  assert.equal(harness.view.state.activeSessionId, forked.id);
});

test('the cap dialog is localized', async () => {
  const { manager, calls } = createHarness({ locale: 'zh', choice: 'cancel' });
  await manager.startNewSession();
  assert.equal(calls.confirms[0].message, I18n.t('zh', 'sessionEvictMessage', { limit: State.SESSION_LIMIT, title: 'Session s02' }));
  assert.equal(calls.confirms[0].choices[2].label, I18n.t('zh', 'sessionEvictConfirm'));
});
