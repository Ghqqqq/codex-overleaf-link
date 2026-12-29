'use strict';

// v2.8.5 fix-d S1: the session cap deletes a session only while it is still
// the version its dialog named. Work another tab saves into that session
// while the dialog is open keeps it: no deletion, no tombstone, no Native
// cleanup, and the existing "changed in another tab" notice. Sessions that did
// not change are still deleted. Covers "New session" and fork at the cap.
// Edison E2: the cap reads when each session last changed from the shared
// store, not only from this tab's possibly stale view.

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

const plain = value => JSON.parse(JSON.stringify(value));
const day = (n, hour = 0) => `2026-11-${String(n).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;
const scope = { accountScopeId: 'account-one', projectId: 'project-one' };
const CHANGED = {
  en: 'This session changed in another tab and was not deleted. Check it, then try again.',
  zh: '此会话已在其他标签页中更改，未被删除。请查看后重试。'
};

// `count` idle sessions, least recently used first; the newest is active.
function sessions(count, prefix = 's') {
  return Array.from({ length: count }, (_, index) => {
    const id = `${prefix}${String(index).padStart(2, '0')}`;
    return {
      id, title: `Session ${id}`, titleSource: 'manual', createdAt: day(1), updatedAt: day(1),
      codexThreadId: `thread-${id}`,
      runs: [{ id: `run-${id}`, task: 'Read paper', status: 'completed', startedAt: day(2 + index),
        finishedAt: day(2 + index), codexThreadId: `thread-${id}`, codexTurnId: `turn-${id}` }]
    };
  });
}

// Tab A: a real shared-store client whose saves go through the scoped
// persistence coordinator, exactly like the cap test's shared case.
async function sharedTab(network, items, activeSessionId) {
  for (const item of items) {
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
  const view = { state: State.normalizePanelState({ sessions: stored, activeSessionId }) };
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
  return { StorageDb, view };
}

// Tab B saves new work into `id` while tab A's dialog is open.
async function peerSaves(network, id, task = 'Peer tab draft') {
  const peer = network.client(2).bridge.decorate(Db);
  const latest = await peer.getRecord('sessions', id);
  await peer.putRecord('sessions', { ...latest, task, updatedAt: new Date().toISOString() });
}

const storedRow = (network, id) => network.db.peek('sessions', [scope.accountScopeId, id]);
const tombstone = (network, id) => network.db.peek('tombstones', [scope.accountScopeId, id]);

function tabA(network, tab, options = {}) {
  return createSessionManager({
    view: tab.view, StorageDb: tab.StorageDb, getScope: () => scope, locale: options.locale, deps: options.deps,
    confirm: async config => {
      // The dialog names the victims; another tab saves before the user confirms.
      for (const id of options.peerEdits || []) await peerSaves(network, id);
      options.onConfirm?.(config);
      return 'delete';
    }
  });
}

test('New session at the cap keeps a session another tab saved while the dialog was open', async context => {
  for (const locale of ['en', 'zh']) {
    const network = createNetwork();
    context.after(() => network.close());
    const tab = await sharedTab(network, sessions(20), 's19');
    const { manager, calls, view } = tabA(network, tab, { locale, peerEdits: ['s00'] });
    await manager.startNewSession();

    // The dialog named s00 at revision 1; tab B saved revision 2 before Delete.
    assert.ok(calls.confirms[0].message.includes('Session s00'));
    const row = storedRow(network, 's00');
    assert.ok(row, 'the newer draft is still stored');
    assert.equal(row.revision, 2);
    assert.equal(row.record.task, 'Peer tab draft');
    assert.equal(tombstone(network, 's00'), undefined, 'no tombstone for the changed session');
    assert.deepEqual(plain(calls.native), [], 'no Native history cleanup');
    assert.deepEqual(plain(calls.saves), [], 'no tombstoning save');
    // The existing changed-elsewhere notice, under the session's delete key.
    assert.deepEqual(plain(calls.toasts), [{ message: CHANGED[locale], status: 'warning', sticky: false, key: 'delete-session:s00' }]);
    // Nothing was made room for, so no session was created.
    assert.equal(view.state.sessions.length, 20);
    assert.equal(view.state.sessions.some(item => item.id === 's00'), true);
    assert.equal(view.state.activeSessionId, 's19');
  }
});

test('New session at the cap still deletes an unchanged session at the revision the dialog named', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const tab = await sharedTab(network, sessions(20), 's19');
  // Another session changing elsewhere does not block the one the dialog named.
  const { manager, calls, view } = tabA(network, tab, { peerEdits: ['s05'] });
  await manager.startNewSession();
  assert.equal(storedRow(network, 's00'), undefined);
  assert.ok(tombstone(network, 's00'));
  assert.deepEqual(plain(calls.native.map(request => request.params)), [{ sessionId: 's00', threadId: 'thread-s00' }]);
  assert.equal(storedRow(network, 's05').revision, 2);
  assert.equal(view.state.sessions.length, 20);
  assert.ok(!view.state.sessions.some(item => item.id === 's00'));
  assert.ok(!['s19', 's00'].includes(view.state.activeSessionId), 'the new session is active');
});

// v2.8.5 fix-k: the approved list is checked as a whole before anything is
// deleted, so one changed session keeps every listed session (it used to skip
// only the changed one and delete the rest without making room).
test('the over-limit cleanup deletes nothing when one listed session changed in another tab', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const tab = await sharedTab(network, sessions(22, 'x'), 'x21');
  const { manager, calls, view } = tabA(network, tab, { peerEdits: ['x01'] });
  await manager.startNewSession();

  const listed = calls.confirms[0].message.split('\n').filter(line => line.startsWith('• '));
  assert.deepEqual(listed, ['• Session x00', '• Session x01', '• Session x02']);
  for (const id of ['x00', 'x02']) {
    assert.equal(storedRow(network, id).revision, 1, id);
    assert.equal(tombstone(network, id), undefined, id);
  }
  assert.equal(storedRow(network, 'x01').revision, 2);
  assert.equal(tombstone(network, 'x01'), undefined);
  assert.deepEqual(plain(calls.native), []);
  assert.deepEqual(plain(calls.saves), []);
  // One notice for the batch: nothing was deleted, and which session stopped it.
  assert.deepEqual(plain(calls.toasts.map(toast => [toast.message, toast.key])), [
    [I18n.t('en', 'sessionEvictExcessKeptToast', { summary: I18n.t('en', 'sessionEvictExcessNoneDeletedToast'),
      reason: CHANGED.en, title: 'Session x01' }), 'session-limit']
  ]);
  // No room was made: nothing is created, and every listed session stays.
  assert.equal(view.state.sessions.length, 22);
  assert.equal(view.state.activeSessionId, 'x21');
  assert.ok(['x00', 'x01', 'x02'].every(id => view.state.sessions.some(item => item.id === id)));
});

test('a fork at the cap keeps a session another tab saved while the dialog was open, and does not fork', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  // s00 is the fork source (never offered), so the dialog names s01.
  const tab = await sharedTab(network, sessions(20), 's00');
  const harness = tabA(network, tab, { peerEdits: ['s01'] });
  const native = [];
  const controller = SessionForkController.create({
    SessionState: State,
    getState: () => harness.view.state,
    setState: next => { harness.view.state = next; },
    getScope: () => scope,
    sendBackgroundNative: async request => {
      native.push(request);
      return request.method === 'codex.thread.fork' ? { ok: true, result: { threadId: 'thread-fork' } } : { ok: true };
    },
    saveState: async () => true,
    applyStateToPanel() {},
    showPluginToast() {},
    tr: (key, params) => I18n.t('en', key, params),
    ensureSessionRoom: options => harness.manager.ensureSessionRoom(options)
  });
  assert.equal(await controller.forkRunFromNode('run-s00'), null);
  assert.ok(harness.calls.confirms[0].message.includes('Session s01'));
  assert.equal(storedRow(network, 's01').revision, 2);
  assert.equal(tombstone(network, 's01'), undefined);
  assert.deepEqual(plain(harness.calls.native), []);
  assert.deepEqual(native, [], 'no Native thread was forked');
  assert.deepEqual(plain(harness.calls.toasts.map(toast => [toast.message, toast.key])), [[CHANGED.en, 'delete-session:s01']]);
  assert.equal(harness.view.state.sessions.length, 20);
  assert.equal(harness.view.state.activeSessionId, 's00');
});

test('a fork at the cap still deletes an unchanged session first', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const tab = await sharedTab(network, sessions(20), 's00');
  const harness = tabA(network, tab);
  const forked = await harness.manager.ensureSessionRoom({ excludeIds: ['s00'] });
  assert.equal(forked, true);
  assert.equal(storedRow(network, 's01'), undefined);
  assert.ok(tombstone(network, 's01'));
  assert.deepEqual(plain(harness.calls.native.map(request => request.params)), [{ sessionId: 's01', threadId: 'thread-s01' }]);
});

test('the cap never offers a session another tab changed in the last ten minutes, even before this view syncs', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const tab = await sharedTab(network, sessions(20), 's18');
  // Tab B works in s00 now; a third tab, saved last, recorded s19 as the project's open session.
  await peerSaves(network, 's00');
  const local = tab.view.state.sessions.find(item => item.id === 's00');
  assert.equal(local.updatedAt, day(1), 'this tab has not seen the change');
  const { manager, calls } = tabA(network, tab, { deps: {
    loadPrefs: async () => ({ activeSessionByProject: { [scope.projectId]: 's19' } })
  } });
  await manager.startNewSession();
  assert.ok(calls.confirms[0].message.includes('Session s01'), 'the stored change protects s00');
  assert.ok(!calls.confirms[0].message.includes('Session s00'));
  assert.equal(storedRow(network, 's00').revision, 2);
  assert.equal(storedRow(network, 's01'), undefined, 's01 was unchanged and is deleted');
});
