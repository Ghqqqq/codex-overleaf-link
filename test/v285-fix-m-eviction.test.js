'use strict';

// v2.8.5 fix-m: the session limit deletes only what this tab can vouch for.
// 1. Matching metadata is no proof: a stored session whose draft, quotes,
//    runs or queued inputs differ from this view changed elsewhere, so it is
//    neither offered nor deleted. Unchanged sessions still are (storage
//    normalization is no difference); a manual delete is not compared.
// 2. A pending fork takes a place only in the account, project and route
//    generation it was reserved in, and the places are counted again after
//    the dialog: only as many listed sessions as are still needed go.
// 3. Work another tab runs in a session (Undo, queued input, running run,
//    writeback retry) is checked in the stored record before anything is
//    deleted, the way Background checks it.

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
const day = n => `2026-11-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const scope = { accountScopeId: 'account-one', projectId: 'project-one' };
const CHANGED = {
  en: 'This session changed in another tab and was not deleted. Check it, then try again.',
  zh: '此会话已在其他标签页中更改，未被删除。请查看后重试。'
};
const BUSY = {
  en: 'This session has active or queued work and was not deleted.',
  zh: '此会话有正在进行或排队的操作，未被删除。'
};

// `count` idle sessions, least recently used first.
function sessions(count, prefix = 's') {
  return Array.from({ length: count }, (_, index) => {
    const id = `${prefix}${String(index).padStart(2, '0')}`;
    return {
      id, title: `Session ${id}`, titleSource: 'manual', createdAt: day(1), updatedAt: day(1), codexThreadId: `thread-${id}`,
      runs: [{ id: `run-${id}`, task: 'Read paper', status: 'completed', startedAt: day(2 + index),
        finishedAt: day(2 + index), codexThreadId: `thread-${id}`, codexTurnId: `turn-${id}` }]
    };
  });
}

// A real shared-store tab whose saves go through the scoped persistence
// coordinator (as in the fix-d and fix-k cap tests).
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

// Tab B writes into `id` through its own shared-store client.
async function peerWrites(network, id, change) {
  const peer = network.client(2).bridge.decorate(Db);
  const latest = await peer.getRecord('sessions', id);
  await peer.putRecord('sessions', { ...latest, ...change(latest) });
}

const storedRow = (network, id) => network.db.peek('sessions', [scope.accountScopeId, id]);
const tombstone = (network, id) => network.db.peek('tombstones', [scope.accountScopeId, id]);
const withCalls = (StorageDb, overrides) => Object.assign(Object.create(StorageDb), overrides);
const listed = config => config.message.split('\n').filter(line => line.startsWith('• '));

// Tab B saves a draft into s00 (more than ten minutes ago); stale tab A, which
// never saw it, renames s00 later. The merge keeps B's draft under A's last
// change and Codex thread, so A's metadata matches the stored record.
async function staleRename(network, tab, extra = {}) {
  await peerWrites(network, 's00', () => ({ task: 'Peer tab draft', updatedAt: day(3), lastActivityAt: day(3) }));
  tab.view.state = State.normalizePanelState({ ...tab.view.state, sessions: tab.view.state.sessions.map(item => {
    if (item.id === 's00') return { ...item, title: 'Renamed in tab A', updatedAt: day(4) };
    return extra[item.id] ? { ...item, ...extra[item.id] } : item;
  }) });
  await tab.view.save();
  const merged = storedRow(network, 's00').record;
  const view = tab.view.state.sessions.find(item => item.id === 's00');
  assert.equal(merged.task, 'Peer tab draft', 'the merge kept the peer draft');
  assert.equal(merged.title, 'Renamed in tab A');
  assert.equal(view.task, '', 'tab A does not show it');
  assert.deepEqual([view.createdAt, view.updatedAt, view.codexThreadId],
    [merged.createdAt, merged.updatedAt, merged.codexThreadId], 'the metadata matches');
}

// Finding 1.

test('the session limit skips a session whose stored draft this stale view does not show, and still deletes an unchanged one', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const tab = await sharedTab(network, sessions(20), 's19');
  // s01 holds a long draft tab A saved itself: the store truncates it, the view does not.
  const longDraft = 'Draft '.repeat(2200);
  await staleRename(network, tab, { s01: { task: longDraft, updatedAt: day(4) } });
  assert.notEqual(storedRow(network, 's01').record.task, tab.view.state.sessions.find(item => item.id === 's01').task);

  const { manager, calls, view } = createSessionManager({ view: tab.view, StorageDb: tab.StorageDb,
    getScope: () => scope, confirm: () => 'delete' });
  await manager.startNewSession();

  assert.equal(calls.confirms.length, 1);
  assert.ok(calls.confirms[0].message.includes('Session s01'), 'the unchanged session is offered');
  assert.ok(!calls.confirms[0].message.includes('Renamed in tab A'), 'the changed one is not');
  assert.equal(storedRow(network, 's00')?.record.task, 'Peer tab draft', 's00 is kept');
  assert.equal(tombstone(network, 's00'), undefined);
  assert.equal(storedRow(network, 's01'), undefined);
  assert.ok(tombstone(network, 's01'));
  assert.deepEqual(plain(calls.native.map(request => request.params)), [{ sessionId: 's01', threadId: 'thread-s01' }]);
  assert.deepEqual(plain(calls.toasts), [{ message: I18n.t('en', 'deleteSessionDeletedToast'), status: 'success', key: 'delete-session:s01' }]);
  assert.equal(view.state.sessions.length, 20);
  assert.ok(view.state.sessions.some(item => item.id === 's00'));

  // A manual delete names the session the user picked: it is not compared.
  await manager.deleteSessionWithConfirm('s00');
  assert.equal(calls.confirms.length, 2);
  assert.equal(storedRow(network, 's00'), undefined);
  assert.ok(tombstone(network, 's00'));
});

test('the delete itself refuses a listed session whose fresh record holds content this view does not show', async context => {
  for (const locale of ['en', 'zh']) {
    const network = createNetwork();
    context.after(() => network.close());
    const tab = await sharedTab(network, sessions(20), 's19');
    await staleRename(network, tab);
    // The list read shows s00 as this view does; the fresh read before the delete does not.
    const StorageDb = withCalls(tab.StorageDb, {
      getAllByIndex: async (...args) => (await tab.StorageDb.getAllByIndex(...args))
        .map(record => (record.id === 's00' ? { ...record, task: '' } : record))
    });
    const { manager, calls, view } = createSessionManager({ view: tab.view, StorageDb, locale,
      getScope: () => scope, confirm: () => 'delete' });
    await manager.startNewSession();

    assert.ok(calls.confirms[0].message.includes('Renamed in tab A'));
    assert.equal(storedRow(network, 's00')?.record.task, 'Peer tab draft', 's00 is kept');
    assert.equal(tombstone(network, 's00'), undefined);
    assert.deepEqual(plain(calls.native), []);
    assert.deepEqual(plain(calls.saves), []);
    assert.deepEqual(plain(calls.toasts), [{ message: CHANGED[locale], status: 'warning', sticky: false, key: 'delete-session:s00' }]);
    assert.equal(view.state.sessions.length, 20);
    assert.equal(view.state.activeSessionId, 's19');
  }
});

// Finding 2.

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setImmediate(resolve));
const displayable = state => state.sessions.filter(State.isDisplayableSession).length;
const newSessionOpen = state => !State.isDisplayableSession(State.getActiveSession(state));

function forkWorld(state, route, confirm) {
  const harness = createSessionManager({ state, getScope: () => ({ ...route }), confirm });
  const replies = [];
  const controller = SessionForkController.create({
    SessionState: State,
    getState: () => harness.view.state,
    setState: next => { harness.view.state = next; },
    getScope: () => ({ ...route }),
    sendBackgroundNative: request => {
      if (request.method !== 'codex.thread.fork') return Promise.resolve({ ok: true });
      const reply = deferred();
      replies.push(reply);
      return reply.promise;
    },
    saveState: async () => true,
    applyStateToPanel() {},
    showPluginToast() {},
    tr: (key, params) => I18n.t('en', key, params),
    ensureSessionRoom: options => harness.manager.ensureSessionRoom(options),
    reserveSessionSlot: id => harness.manager.reserveSessionSlot(id)
  });
  return { harness, controller, replies };
}

test('a fork pending in another project or route generation takes no place here', async () => {
  for (const move of ['project', 'generation']) {
    const route = { accountScopeId: 'account-one', projectId: 'project-a', generation: 1 };
    const { harness, controller, replies } = forkWorld(
      State.normalizePanelState({ sessions: sessions(19, 'a'), activeSessionId: 'a18' }), route, () => 'delete');
    const fork = controller.forkRunFromNode('run-a17');
    await tick();
    assert.equal(replies.length, 1, 'the fork waits for Native');
    // In-page navigation: to another project, or away and back to this one.
    route.generation += 1;
    if (move === 'project') route.projectId = 'project-b';
    const prefix = move === 'project' ? 'b' : 'a';
    harness.view.state = State.normalizePanelState({ sessions: sessions(19, prefix), activeSessionId: `${prefix}18` });
    await harness.manager.startNewSession();

    assert.deepEqual(harness.calls.confirms, [], move);
    assert.deepEqual(harness.calls.toasts, [], move);
    assert.deepEqual(harness.calls.native, [], move);
    assert.deepEqual(harness.calls.saves.flatMap(save => save.deletedSessionIds || []), [], move);
    assert.equal(displayable(harness.view.state), 19);
    assert.ok(newSessionOpen(harness.view.state), move);
    replies[0].resolve({ ok: true, result: { threadId: 'thread-fork' } });
    assert.equal(await fork, null, 'the fork from the earlier route is dropped');
  }
});

test('a fork that fails while the dialog is open leaves only the deletions still needed', async () => {
  for (const { forks, required } of [{ forks: 1, required: 0 }, { forks: 2, required: 1 }, { forks: 3, required: 2 }]) {
    const route = { accountScopeId: 'account-one', projectId: 'project-a', generation: 1 };
    let pending = [];
    const { harness, controller, replies } = forkWorld(
      State.normalizePanelState({ sessions: sessions(19), activeSessionId: 's18' }), route, async () => {
        // One fork fails and releases its place before the user confirms.
        replies[0].resolve({ ok: false });
        await pending[0].catch(() => {});
        return 'delete';
      });
    pending = ['s17', 's16', 's15'].slice(0, forks).map(id => controller.forkRunFromNode(`run-${id}`));
    await tick();
    assert.equal(replies.length, forks);
    await harness.manager.startNewSession();

    const [dialog] = harness.calls.confirms;
    const offered = ['s00', 's01', 's02'].slice(0, forks);
    if (forks > 1) assert.deepEqual(listed(dialog), offered.map(id => `• Session ${id}`));
    else assert.ok(dialog.message.includes('Session s00'));
    // Only the first `required` listed sessions are deleted, in the listed order.
    const deleted = offered.slice(0, required);
    assert.deepEqual(harness.calls.saves.flatMap(save => save.deletedSessionIds || []), deleted, `${forks} forks`);
    assert.deepEqual(harness.calls.native.map(request => request.params.sessionId), deleted);
    assert.deepEqual(offered.filter(id => harness.view.state.sessions.some(item => item.id === id)), offered.slice(required));
    // The notice counts what was actually deleted.
    const notices = { 0: [], 1: [{ message: I18n.t('en', 'deleteSessionDeletedToast'), status: 'success', key: 'delete-session:s00' }],
      2: [{ message: I18n.t('en', 'sessionEvictExcessDoneToast', { count: 2 }), status: 'success', key: 'session-limit' }] };
    assert.deepEqual(plain(harness.calls.toasts), notices[required], `${forks} forks`);
    assert.ok(newSessionOpen(harness.view.state));
    for (const reply of replies.slice(1)) reply.resolve({ ok: false });
    await Promise.allSettled(pending);
  }
});

// Finding 3.

const input = status => ({ id: 'input-1', text: 'Next step', status, claimToken: status === 'claimed' ? 'claim-1' : '',
  createdAt: day(1), updatedAt: day(1) });
const BUSY_WORK = {
  undo: latest => ({ runs: latest.runs.map(run => ({ ...run, undoStatus: 'running' })) }),
  writeback: latest => ({ runs: latest.runs.map(run => ({ ...run, retryingWriteback: true })) }),
  running: latest => ({ runs: latest.runs.map(run => ({ ...run, status: 'running' })) }),
  claimed: () => ({ pendingInputs: [input('claimed')] }),
  queued: () => ({ pendingInputs: [input('queued')] })
};

test('the session limit never offers a session another tab is busy in', async context => {
  for (const [kind, work] of Object.entries(BUSY_WORK)) {
    const network = createNetwork();
    context.after(() => network.close());
    const tab = await sharedTab(network, sessions(22, 'x'), 'x21');
    // Tab B works in x01 without changing when the session last changed; this view shows it idle.
    await peerWrites(network, 'x01', work);
    const { manager, calls, view } = createSessionManager({ view: tab.view, StorageDb: tab.StorageDb,
      getScope: () => scope, confirm: () => 'delete' });
    await manager.startNewSession();

    assert.deepEqual(listed(calls.confirms[0]), ['• Session x00', '• Session x02', '• Session x03'], kind);
    assert.ok(storedRow(network, 'x01'), kind);
    assert.equal(tombstone(network, 'x01'), undefined, kind);
    for (const id of ['x00', 'x02', 'x03']) assert.equal(storedRow(network, id), undefined, `${kind} ${id}`);
    assert.deepEqual(calls.native.map(request => request.params.sessionId), ['x00', 'x02', 'x03'], kind);
    assert.deepEqual(plain(calls.toasts), [{ message: I18n.t('en', 'sessionEvictExcessDoneToast', { count: 3 }),
      status: 'success', key: 'session-limit' }], kind);
    assert.equal(view.state.sessions.length, 20);
  }
});

test('work another tab starts in a listed session stops the batch before anything is deleted', async context => {
  for (const [index, [kind, work]] of Object.entries(BUSY_WORK).entries()) {
    const locale = index % 2 ? 'zh' : 'en';
    const network = createNetwork();
    context.after(() => network.close());
    const tab = await sharedTab(network, sessions(22, 'x'), 'x21');
    const { manager, calls, view } = createSessionManager({ view: tab.view, StorageDb: tab.StorageDb, locale,
      getScope: () => scope, confirm: async () => { await peerWrites(network, 'x01', work); return 'delete'; } });
    await manager.startNewSession();

    assert.deepEqual(listed(calls.confirms[0]), ['• Session x00', '• Session x01', '• Session x02'], kind);
    for (const id of ['x00', 'x01', 'x02']) {
      assert.ok(storedRow(network, id), `${kind} ${id}`);
      assert.equal(tombstone(network, id), undefined, `${kind} ${id}`);
    }
    assert.deepEqual(plain(calls.native), [], kind);
    assert.deepEqual(plain(calls.saves), [], kind);
    assert.deepEqual(plain(calls.toasts), [{
      message: I18n.t(locale, 'sessionEvictExcessKeptToast', { summary: I18n.t(locale, 'sessionEvictExcessNoneDeletedToast'),
        reason: BUSY[locale], title: 'Session x01' }),
      status: 'warning', sticky: false, key: 'session-limit'
    }], kind);
    assert.equal(view.state.sessions.length, 22);
    assert.equal(view.state.activeSessionId, 'x21');
  }
});

test('deleting a session another tab is busy in refuses before asking', async context => {
  for (const locale of ['en', 'zh']) {
    const network = createNetwork();
    context.after(() => network.close());
    const tab = await sharedTab(network, sessions(3), 's02');
    await peerWrites(network, 's00', BUSY_WORK.undo);
    const { manager, calls } = createSessionManager({ view: tab.view, StorageDb: tab.StorageDb, locale,
      getScope: () => scope, confirm: () => true });
    await manager.deleteSessionWithConfirm('s00');

    assert.deepEqual(calls.confirms, []);
    assert.ok(storedRow(network, 's00'));
    assert.equal(tombstone(network, 's00'), undefined);
    assert.deepEqual(plain(calls.native), []);
    assert.deepEqual(plain(calls.toasts), [{ message: BUSY[locale], status: 'warning', sticky: false, key: 'delete-session:s00' }]);
  }
});
