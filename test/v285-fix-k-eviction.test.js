'use strict';

// v2.8.5 fix-k, items 1 to 4: the session cap.
// 1. Each listed session's version (revision and content) is taken from the
//    one stored snapshot that chose it, so a save another tab makes after that
//    read keeps the session; a failed list read deletes nothing.
// 2. A fork waiting for Native holds a place: "New session" counts it, and a
//    fork counts the empty active session as taken.
// 3. The approved list is checked as a whole before anything is deleted; a
//    later failure reports exactly how many were deleted.
// 4. Antigravity sessions get truthful copy, and a dialog about one record
//    wears that record's brand, also on the dashboard.

const assert = require('node:assert/strict');
const test = require('node:test');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const AgentBrand = require('../extension/src/shared/agentBrand');
const Panel = require('../extension/src/content/scopedPersistencePanelState');
const Sessions = require('../extension/src/content/sessionPersistence');
const Transaction = require('../extension/src/shared/scopedPersistenceTransaction');
const SessionForkController = require('../extension/src/content/sessionForkController');
const { createNetwork } = require('./_helpers/sharedSessionServiceHarness');
const { createDom, createSessionManager, loadWindowModule } = require('./_helpers/v285SessionDom');
const { bootComposer } = require('./_helpers/v285ComposerRuntime');

const plain = value => JSON.parse(JSON.stringify(value));
const day = n => `2026-11-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const scope = { accountScopeId: 'account-one', projectId: 'project-one' };
const CHANGED = {
  en: 'This session changed in another tab and was not deleted. Check it, then try again.',
  zh: '此会话已在其他标签页中更改，未被删除。请查看后重试。'
};
const UNVERIFIED = {
  en: 'Could not check this session before deleting. Nothing was deleted. Try again.',
  zh: '删除前无法确认该会话的状态，未删除任何内容。请重试。'
};
const kept = (locale, summary, reason, title) => I18n.t(locale, 'sessionEvictExcessKeptToast', { summary, reason, title });

// `count` idle sessions, least recently used first; `agy` ids are Antigravity sessions.
function sessions(count, prefix = 's', agy = []) {
  return Array.from({ length: count }, (_, index) => {
    const id = `${prefix}${String(index).padStart(2, '0')}`;
    const thread = agy.includes(id) ? `agy:thread-${id}` : `thread-${id}`;
    return {
      id, title: `Session ${id}`, titleSource: 'manual', createdAt: day(1), updatedAt: day(1), codexThreadId: thread,
      runs: [{ id: `run-${id}`, task: 'Read paper', status: 'completed', startedAt: day(2 + index),
        finishedAt: day(2 + index), codexThreadId: thread, codexTurnId: `turn-${id}` }]
    };
  });
}

// A real shared-store tab whose saves go through the scoped persistence
// coordinator (as in the fix-d eviction race tests).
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

// Tab B saves new work into `id`.
async function peerSaves(network, id) {
  const peer = network.client(2).bridge.decorate(Db);
  const latest = await peer.getRecord('sessions', id);
  await peer.putRecord('sessions', { ...latest, task: 'Peer tab draft', updatedAt: new Date().toISOString() });
}

const storedRow = (network, id) => network.db.peek('sessions', [scope.accountScopeId, id]);
const tombstone = (network, id) => network.db.peek('tombstones', [scope.accountScopeId, id]);
// The tab's store with some calls replaced.
const withCalls = (StorageDb, overrides) => Object.assign(Object.create(StorageDb), overrides);

function sharedManager(tab, StorageDb, options = {}) {
  return createSessionManager({ view: tab.view, StorageDb, getScope: () => scope, locale: options.locale,
    confirm: options.confirm || (() => 'delete') });
}

// Item 1.

test('a save another tab makes right after the cap reads its list keeps that session', async context => {
  for (const locale of ['en', 'zh']) {
    const network = createNetwork();
    context.after(() => network.close());
    const tab = await sharedTab(network, sessions(20), 's19');
    const StorageDb = withCalls(tab.StorageDb, {
      getAllByIndex: async (...args) => {
        const rows = await tab.StorageDb.getAllByIndex(...args);
        // Tab B saves s00 after this snapshot and before the dialog opens.
        await peerSaves(network, 's00');
        return rows;
      }
    });
    const { manager, calls, view } = sharedManager(tab, StorageDb, { locale });
    await manager.startNewSession();

    assert.ok(calls.confirms[0].message.includes('Session s00'), 'the dialog named the version in the snapshot');
    const row = storedRow(network, 's00');
    assert.equal(row?.revision, 2, 'the newer save is still stored');
    assert.equal(row.record.task, 'Peer tab draft');
    assert.equal(tombstone(network, 's00'), undefined);
    assert.deepEqual(plain(calls.native), []);
    assert.deepEqual(plain(calls.saves), []);
    assert.deepEqual(plain(calls.toasts), [{ message: CHANGED[locale], status: 'warning', sticky: false, key: 'delete-session:s00' }]);
    assert.equal(view.state.sessions.length, 20);
    assert.equal(view.state.activeSessionId, 's19');
  }
});

test('a failed list read deletes nothing, not even a session another tab just saved', async context => {
  for (const locale of ['en', 'zh']) {
    const network = createNetwork();
    context.after(() => network.close());
    const tab = await sharedTab(network, sessions(20), 's19');
    // Tab B works in s00 now; this view has not seen it, and the list read fails.
    await peerSaves(network, 's00');
    const StorageDb = withCalls(tab.StorageDb, {
      getAllByIndex: async () => { throw new Error('IndexedDB list failed'); }
    });
    const { manager, calls, view } = sharedManager(tab, StorageDb, { locale });
    await manager.startNewSession();

    assert.equal(calls.confirms.length, 1);
    assert.equal(storedRow(network, 's00')?.revision, 2);
    for (const item of sessions(20)) assert.ok(storedRow(network, item.id), item.id);
    assert.equal(tombstone(network, 's00'), undefined);
    assert.deepEqual(plain(calls.native), []);
    assert.deepEqual(plain(calls.saves), []);
    assert.deepEqual(plain(calls.toasts), [{ message: UNVERIFIED[locale], status: 'warning', sticky: false, key: 'delete-session:s00' }]);
    assert.equal(view.state.sessions.length, 20);
  }
});

// Item 3.

test('the over-limit cleanup deletes nothing when one listed session cannot be checked', async context => {
  for (const locale of ['en', 'zh']) {
    const network = createNetwork();
    context.after(() => network.close());
    const tab = await sharedTab(network, sessions(22, 'x'), 'x21');
    const StorageDb = withCalls(tab.StorageDb, {
      getRecord: async (store, id, options) => {
        if (id === 'x01') throw new Error('IndexedDB read failed');
        return tab.StorageDb.getRecord(store, id, options);
      }
    });
    const { manager, calls, view } = sharedManager(tab, StorageDb, { locale });
    await manager.startNewSession();

    const listed = calls.confirms[0].message.split('\n').filter(line => line.startsWith('• '));
    assert.deepEqual(listed, ['• Session x00', '• Session x01', '• Session x02']);
    for (const id of ['x00', 'x01', 'x02']) {
      assert.equal(storedRow(network, id)?.revision, 1, id);
      assert.equal(tombstone(network, id), undefined, id);
    }
    assert.deepEqual(plain(calls.native), []);
    assert.deepEqual(plain(calls.saves), []);
    assert.deepEqual(plain(calls.toasts), [{
      message: kept(locale, I18n.t(locale, 'sessionEvictExcessNoneDeletedToast'), UNVERIFIED[locale], 'Session x01'),
      status: 'warning', sticky: false, key: 'session-limit'
    }]);
    assert.equal(view.state.sessions.length, 22);
    assert.equal(view.state.activeSessionId, 'x21');
  }
});

test('a cleanup that fails after its checks says exactly how many sessions it deleted', async context => {
  for (const locale of ['en', 'zh']) {
    const network = createNetwork();
    context.after(() => network.close());
    const tab = await sharedTab(network, sessions(22, 'x'), 'x21');
    const StorageDb = withCalls(tab.StorageDb, {
      deleteRecord: async (store, id, options) => {
        // Every listed session passed its check; tab B saves x01 just before its delete.
        if (id === 'x01') await peerSaves(network, 'x01');
        return tab.StorageDb.deleteRecord(store, id, options);
      }
    });
    const { manager, calls, view } = sharedManager(tab, StorageDb, { locale });
    await manager.startNewSession();

    assert.equal(storedRow(network, 'x00'), undefined);
    assert.ok(tombstone(network, 'x00'));
    assert.equal(storedRow(network, 'x01')?.revision, 2);
    assert.equal(storedRow(network, 'x02')?.revision, 1, 'the cleanup stops at the failure');
    assert.deepEqual(plain(calls.native.map(request => request.params.sessionId)), ['x00']);
    // One truthful notice: one of three deleted, and which session stopped it.
    assert.deepEqual(plain(calls.toasts), [{
      message: kept(locale, I18n.t(locale, 'sessionEvictExcessPartialToast', { deleted: 1, total: 3 }), CHANGED[locale], 'Session x01'),
      status: 'warning', sticky: false, key: 'session-limit'
    }]);
    // No room was made, so no session was created.
    assert.equal(view.state.sessions.length, 21);
    assert.equal(view.state.activeSessionId, 'x21');
  }
});

// Item 2.

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setImmediate(resolve));
const displayable = state => state.sessions.filter(State.isDisplayableSession).length;
// The places taken: shown sessions plus the empty active one the user types into next.
const taken = state => displayable(state) + (State.isDisplayableSession(State.getActiveSession(state)) ? 0 : 1);

function forkWorld(state, choice) {
  const harness = createSessionManager({ state, confirm: () => choice });
  const native = [];
  const replies = [];
  const controller = SessionForkController.create({
    SessionState: State,
    getState: () => harness.view.state,
    setState: next => { harness.view.state = next; },
    sendBackgroundNative: request => {
      native.push(plain(request));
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
  return { harness, controller, native, replies };
}

test('New session counts a fork still waiting for Native', async () => {
  for (const choice of ['cancel', 'delete']) {
    const { harness, controller, replies } = forkWorld(State.normalizePanelState({ sessions: sessions(19), activeSessionId: 's18' }), choice);
    const fork = controller.forkRunFromNode('run-s17');
    await tick();
    assert.equal(replies.length, 1, 'the fork passed its first check at 19 sessions');
    await harness.manager.startNewSession();
    // 19 sessions and one pending fork: the cap dialog, and the fork's source is never offered.
    assert.equal(harness.calls.confirms.length, 1, choice);
    assert.equal(harness.calls.confirms[0].title, I18n.t('en', 'sessionEvictTitle'));
    assert.ok(harness.calls.confirms[0].message.includes('Session s00'));
    replies[0].resolve({ ok: true, result: { threadId: 'thread-fork' } });
    assert.ok(await fork, choice);
    // Whatever the user chose, typing into the active session never makes 21.
    assert.ok(taken(harness.view.state) <= 20, `${choice}: ${taken(harness.view.state)}`);
    assert.ok(harness.view.state.sessions.some(item => item.codexThreadId === 'thread-fork'));
  }
});

test('a fork counts the empty active session as taken, before and after Native answers', async () => {
  // Before: 19 sessions and an empty active one.
  const items = [...sessions(19), { ...State.createSession(), id: 'empty' }];
  const first = forkWorld(State.normalizePanelState({ sessions: items, activeSessionId: 'empty' }), 'cancel');
  assert.equal(first.harness.view.state.activeSessionId, 'empty');
  const dropped = first.controller.forkRunFromNode('run-s17');
  await tick();
  assert.equal(first.harness.calls.confirms.length, 1);
  assert.deepEqual(first.native, [], 'no Native thread was forked');
  for (const reply of first.replies) reply.resolve({ ok: false });
  assert.equal(await dropped, null);

  // After: an empty session became active while Native was forking.
  const second = forkWorld(State.normalizePanelState({ sessions: sessions(19), activeSessionId: 's18' }), 'cancel');
  const fork = second.controller.forkRunFromNode('run-s17');
  await tick();
  const fresh = { ...State.createSession(), id: 'fresh' };
  second.harness.view.state = State.setActiveSession({ ...second.harness.view.state,
    sessions: [...second.harness.view.state.sessions, fresh] }, 'fresh');
  assert.equal(second.harness.view.state.activeSessionId, 'fresh');
  second.replies[0].resolve({ ok: true, result: { threadId: 'thread-fork' } });
  assert.equal(await fork, null, 'cancelling the cap dialog drops the fork');
  assert.equal(second.harness.calls.confirms.length, 1);
  assert.ok(taken(second.harness.view.state) <= 20);
  assert.deepEqual(second.native.filter(request => request.method === 'codex.history.clearPlugin')
    .map(request => request.params.threadId), ['thread-fork']);
});

// Item 4.

test('the cap dialog for an Antigravity session says Antigravity keeps its history and wears its brand', async () => {
  for (const locale of ['en', 'zh']) {
    // The panel is Codex; the least recently used session is Antigravity.
    const single = createSessionManager({ locale, confirm: () => 'cancel',
      state: State.normalizePanelState({ sessions: sessions(20, 's', ['s00']), activeSessionId: 's19' }) });
    await single.manager.startNewSession();
    const [dialog] = single.calls.confirms;
    assert.equal(dialog.message, I18n.t(locale, 'sessionEvictMessageAntigravity', { limit: 20, title: 'Session s00' }));
    assert.equal(dialog.brandId, 'antigravity');
    assert.ok(!dialog.message.includes(I18n.t(locale, 'sessionEvictMessage', { limit: 20, title: 'Session s00' })));

    // The panel is Antigravity; the session is Codex: the record decides.
    const codex = createSessionManager({ locale, confirm: () => 'cancel', panelProviderId: 'antigravity',
      state: State.normalizePanelState({ sessions: sessions(20), activeSessionId: 's19' }) });
    await codex.manager.startNewSession();
    assert.equal(codex.calls.confirms[0].message, I18n.t(locale, 'sessionEvictMessage', { limit: 20, title: 'Session s00' }));
    assert.equal(codex.calls.confirms[0].brandId, 'codex');

    // A mixed list marks the Antigravity sessions; the dialog keeps the panel's brand.
    const mixed = createSessionManager({ locale, confirm: () => 'cancel',
      state: State.normalizePanelState({ sessions: sessions(21, 's', ['s01']), activeSessionId: 's20' }) });
    await mixed.manager.startNewSession();
    const lines = mixed.calls.confirms[0].message.split('\n');
    assert.equal(lines[0], I18n.t(locale, 'sessionEvictExcessMessageAntigravity', { count: 21, limit: 20, excess: 2 }));
    assert.deepEqual(lines.filter(line => line.startsWith('• ')),
      ['• Session s00', `• ${I18n.t(locale, 'sessionEvictAntigravityMark', { title: 'Session s01' })}`]);
    assert.equal(mixed.calls.confirms[0].brandId, undefined);
  }
});

test('deleting a session asks under the record\'s brand, not the panel\'s', async () => {
  const items = sessions(3, 's', ['s00']);
  const harness = createSessionManager({ confirm: () => false,
    state: State.normalizePanelState({ sessions: items, activeSessionId: 's02' }) });
  await harness.manager.deleteSessionWithConfirm('s00');
  await harness.manager.deleteSessionWithConfirm('s01');
  assert.deepEqual(harness.calls.confirms.map(config => config.brandId), ['antigravity', 'codex']);
  assert.ok(harness.calls.confirms[0].message.endsWith(I18n.t('en', 'deleteSessionMessageAntigravity')));
});

test('a dashboard delete asks under the record\'s brand', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const dashScope = { accountScopeId: 'account-fix-k', projectId: '0123456789abcdef01234567' };
  const db = network.client(1, dashScope.accountScopeId).bridge.decorate(Db);
  for (const [id, threadId] of [['dash-agy', 'agy:dash-agy'], ['dash-codex', 'thread-dash-codex']]) {
    await db.putRecord('sessions', Db.buildSessionRecord({ ...dashScope, id, title: id, titleSource: 'manual', task: 'Prompt',
      codexThreadId: threadId, runs: [], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z' }));
  }
  const dom = createDom();
  const panel = new dom.FakeElement('section');
  dom.root.append(panel);
  const confirms = [];
  const recent = loadWindowModule('extension/src/content/recentProjects.js', {
    window: { location: { pathname: '/project' }, codexOverleafDeriveAccountScopeId: () => dashScope.accountScopeId },
    document: { visibilityState: 'visible', createElement: tag => new dom.FakeElement(tag), querySelectorAll: () => [] },
    chrome: { storage: { local: {
      get: async (_key, callback) => { callback?.({}); return {}; },
      set: async (_value, callback) => { callback?.(); }
    } } },
    setInterval: () => 1,
    clearInterval() {}
  }).CodexOverleafRecentProjects.create({
    tr: (key, params) => I18n.t('en', key, params),
    tx: en => en,
    getPanel: () => panel,
    getCachedAccountScopeId: () => dashScope.accountScopeId,
    showPluginConfirm: async config => { confirms.push(config); return false; },
    showPluginToast() {},
    sendBackgroundNative: async () => ({ ok: true, result: {} }),
    PANEL_STATE_BASE_KEY: 'panel',
    PROJECT_EDITOR_RESERVED_IDS: new Set(),
    STATUS_BADGE_CLASS: { completed: 'completed', pending: 'pending', running: 'running' },
    ProjectSessionCleanup: { create: () => ({}) },
    SessionState: State,
    SessionPersistence: { ...Sessions, loadTombstones: async () => ({}), addTombstones: async () => {} },
    StorageKeys: { getProjectStorageKey: () => 'legacy-panel' },
    StorageDb: db
  });
  await recent.renderRecentProjectsVariant();
  panel.dataset.view = 'recent-projects';
  const buttons = panel.querySelectorAll('[data-session-delete-dash]');
  assert.equal(buttons.length, 2);
  for (const button of buttons) {
    button.click();
    for (let i = 0; i < 40 && confirms.length < buttons.indexOf(button) + 1; i += 1) await tick();
  }
  const byTitle = Object.fromEntries(confirms.map(config => [config.message.split('\n')[0], config.brandId]));
  assert.deepEqual(byTitle, { 'dash-agy': 'antigravity', 'dash-codex': 'codex' });
});

test('the confirm dialog shows the icon and brand label of the record it is about', async () => {
  const dom = createDom();
  const document = Object.assign(Object.create(dom.document), { removeEventListener() {} });
  const Renderer = loadWindowModule('extension/src/content/panelRenderer.js', { document, setTimeout, clearTimeout, setInterval, clearInterval })
    .CodexOverleafPanelRenderer;
  const panel = new dom.FakeElement('aside');
  panel.classList.add('is-open');
  dom.root.append(panel);
  const controller = Renderer.createConfirmController({
    getPanel: () => panel,
    getIconUrl: brandId => `icon:${brandId || 'panel'}`,
    getBrandLabel: brandId => AgentBrand.brandText(I18n.t('en', 'confirmBrand'), brandId),
    tr: key => I18n.t('en', key)
  });
  const read = () => ({
    icon: panel.querySelector('.codex-plugin-confirm-icon').src,
    brand: panel.querySelector('.codex-plugin-confirm-brand').textContent
  });
  for (const [config, expected] of [
    [{ title: 'Delete session', brandId: 'antigravity' }, { icon: 'icon:antigravity', brand: 'Antigravity Confirm' }],
    [{ title: 'Delete session', brandId: 'codex' }, { icon: 'icon:codex', brand: 'Codex Confirm' }],
    [{ title: 'Something else' }, { icon: 'icon:panel', brand: 'Codex Confirm' }]
  ]) {
    const answer = controller.show(config);
    assert.deepEqual(read(), expected);
    controller.dismiss(false);
    assert.equal(await answer, false);
  }
});

test('the runtime gives a confirm the icon and label of the record\'s brand, whatever the panel\'s', async () => {
  let confirmOptions = null;
  const shown = [];
  const h = await bootComposer({ modules: ({ panel, withInert }) => ({
    PanelRenderer: withInert({
      create: () => withInert({ panelEl: panel }),
      createConfirmController: options => {
        confirmOptions = options;
        return { show: async config => { shown.push(config); return false; }, dismiss() {}, isActive: () => false };
      }
    })
  }) });
  assert.equal(await h.callbacks.sessions.showPluginConfirm({ title: 'Delete session', brandId: 'antigravity' }), false);
  assert.equal(shown[0].brandId, 'antigravity');
  // The panel is Codex: an Antigravity record still gets the Antigravity mark and label.
  assert.equal(confirmOptions.getIconUrl('antigravity'), AgentBrand.iconUrl('antigravity', 'dialog', () => 'unused'));
  assert.equal(confirmOptions.getBrandLabel('antigravity'), 'Antigravity Confirm');
  assert.equal(confirmOptions.getBrandLabel('codex'), 'Codex Confirm');
});
