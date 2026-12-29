'use strict';

// v2.8.5 fix-b: a store already over the session cap gets one truthful
// cleanup, the cap never offers another tab's session or a session that just
// changed in shared storage, the switcher's ARIA roles hold only what they
// should, and dashboard deletes report like panel deletes.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const SessionPersistence = require('../extension/src/content/sessionPersistence');
const { createNetwork } = require('./_helpers/sharedSessionServiceHarness');
const { createDom, createSessionManager, loadWindowModule } = require('./_helpers/v285SessionDom');

const t = (key, locale = 'en', params) => I18n.t(locale, key, params);
const plain = value => JSON.parse(JSON.stringify(value));
const day = (n, hour = 0) => `2026-11-${String(n).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;

function session(id, { runAt = '', status = 'completed', updatedAt, ...rest } = {}) {
  return {
    id, title: `Session ${id}`, titleSource: 'manual', createdAt: day(1), updatedAt: updatedAt || day(1),
    codexThreadId: `thread-${id}`,
    runs: runAt ? [{ id: `run-${id}`, task: 'Read paper', status, startedAt: runAt, finishedAt: status === 'running' ? '' : runAt }] : [],
    ...rest
  };
}

// `count` sessions, oldest first by run time; x01 is running and the newest is active.
function overState(count = 25) {
  const sessions = Array.from({ length: count }, (_, index) => {
    const id = `x${String(index).padStart(2, '0')}`;
    return session(id, { runAt: day(1 + index), status: index === 1 ? 'running' : 'completed' });
  });
  return State.normalizePanelState({ sessions, activeSessionId: sessions.at(-1).id });
}

test('a store over the cap gets one cleanup that states the real count and names every session it deletes', async () => {
  const { manager, calls, view } = createSessionManager({ view: { state: overState(25) }, confirm: () => 'cancel' });
  await manager.startNewSession();
  assert.equal(calls.confirms.length, 1);
  const [dialog] = calls.confirms;
  assert.equal(dialog.title, t('sessionEvictExcessTitle'));
  assert.ok(dialog.message.startsWith(t('sessionEvictExcessMessage', 'en', { count: 25, limit: State.SESSION_LIMIT, excess: 6 })));
  assert.doesNotMatch(dialog.message, /keeps up to/);
  // The six least recently used idle sessions; the running x01 and the active one are never listed.
  const listed = dialog.message.split('\n').filter(line => line.startsWith('• ')).map(line => line.slice(2));
  assert.deepEqual(listed, ['x00', 'x02', 'x03', 'x04', 'x05', 'x06'].map(id => `Session ${id}`));
  assert.deepEqual(plain(dialog.choices.map(choice => [choice.value, choice.label])), [
    ['cancel', t('confirmDefaultCancel')], ['choose', t('sessionEvictExcessChoose')],
    ['delete', t('sessionEvictExcessConfirm', 'en', { excess: 6 })]
  ]);
  assert.equal(dialog.destructive, true);
  // Cancel deletes and creates nothing, and the cleanup is offered again next time.
  assert.equal(view.state.sessions.length, 25);
  assert.deepEqual(calls.saves, []);
  assert.deepEqual(calls.native, []);
  await manager.startNewSession();
  assert.equal(calls.confirms.at(-1).title, t('sessionEvictExcessTitle'));
});

test('confirming the cleanup deletes the listed sessions through the delete path, then creates the session', async () => {
  const { manager, calls, view } = createSessionManager({ view: { state: overState(25) }, confirm: () => 'delete' });
  await manager.startNewSession();
  const gone = ['x00', 'x02', 'x03', 'x04', 'x05', 'x06'];
  for (const id of gone) assert.equal(view.state.sessions.some(item => item.id === id), false, id);
  assert.equal(view.state.sessions.some(item => item.id === 'x01'), true, 'the running session is kept');
  assert.equal(view.state.sessions.length, State.SESSION_LIMIT);
  const created = State.getActiveSession(view.state);
  assert.doesNotMatch(created.id, /^x\d\d$/);
  // Each deletion tombstones its session and clears its Native history.
  assert.deepEqual(plain(calls.saves.slice(0, 6)), gone.map(id => ({ deletedSessionIds: [id] })));
  assert.deepEqual(plain(calls.native.map(request => request.params.sessionId)), gone);
  // One summary instead of six identical notices.
  assert.deepEqual(plain(calls.toasts.map(toast => [toast.message, toast.status, toast.key])),
    [[t('sessionEvictExcessDoneToast', 'en', { count: 6 }), 'success', 'session-limit']]);
  // Once the new session is used, the plain cap applies, and what it says is true.
  created.runs = [{ id: 'run-new', task: 'Go', status: 'completed', startedAt: day(28), finishedAt: day(28) }];
  calls.confirms.length = 0;
  await manager.startNewSession();
  assert.equal(calls.confirms[0].title, t('sessionEvictTitle'));
  assert.ok(calls.confirms[0].message.includes(String(State.SESSION_LIMIT)));
});

test('"Choose myself…" opens the switcher and deletes nothing', async () => {
  const { manager, calls, view, menu } = createSessionManager({ view: { state: overState(23) }, confirm: () => 'choose' });
  await manager.startNewSession();
  assert.equal(calls.menuOpened, 1);
  assert.equal(menu.hidden, false);
  assert.equal(view.state.sessions.length, 23);
  assert.deepEqual(calls.native, []);
});

test('without enough deletable sessions the notice states the real count and offers no dialog', async () => {
  const busy = new Set(Array.from({ length: 21 }, (_, index) => `x${String(index).padStart(2, '0')}`));
  const { manager, calls, view } = createSessionManager({ view: { state: overState(25) }, isSessionBusy: item => busy.has(item.id) });
  await manager.startNewSession();
  assert.deepEqual(calls.confirms, []);
  assert.deepEqual(plain(calls.toasts), [{
    message: t('sessionEvictExcessNoCandidateToast', 'en', { count: 25, limit: State.SESSION_LIMIT }),
    status: 'warning', key: 'session-limit'
  }]);
  assert.match(calls.toasts[0].message, /25/);
  assert.equal(view.state.sessions.length, 25);
});

// Twenty sessions at the cap; s00 is the least recently used.
function capState(overrides = {}) {
  const sessions = Array.from({ length: 20 }, (_, index) => session(`s${String(index).padStart(2, '0')}`, { runAt: day(1 + index) }));
  for (const [id, fields] of Object.entries(overrides)) Object.assign(sessions.find(item => item.id === id), fields);
  return State.normalizePanelState({ sessions, activeSessionId: 's19' });
}

test('the eviction candidate is never another tab\'s open session or one changed in shared storage in the last ten minutes', () => {
  const now = Date.parse('2026-12-29T12:00:00.000Z');
  const { sessions } = capState({ s01: { updatedAt: '2026-12-29T11:55:00.000Z' }, s02: { updatedAt: '2026-12-29T11:49:00.000Z' } });
  const pick = options => State.pickSessionToEvict(sessions, { excludeIds: ['s19'], now, ...options })?.id;
  assert.equal(pick({}), 's00');
  assert.equal(pick({ projectId: 'p', activeSessionByProject: { p: 's00', other: 's01' } }), 's01');
  // With shared sessions, a record another tab or device changed recently is left alone.
  assert.equal(pick({ projectId: 'p', activeSessionByProject: { p: 's00' }, shared: true }), 's02',
    's01 changed five minutes ago; s02 eleven minutes ago is old enough');
  assert.deepEqual(State.pickSessionsToEvict(sessions, 3, { excludeIds: ['s19'], now, shared: true }).map(item => item.id),
    ['s00', 's02', 's03']);
});

test('the cap reads the project\'s last open session from preferences before choosing', async () => {
  const scope = { accountScopeId: 'account-one', projectId: 'project-one' };
  const reads = [];
  const { manager, calls } = createSessionManager({
    view: { state: capState() },
    getScope: () => scope,
    deps: { loadPrefs: async (accountScopeId, projectId) => {
      reads.push([accountScopeId, projectId]);
      return { activeSessionByProject: { 'project-one': 's00', 'project-two': 's01' } };
    } }
  });
  await manager.startNewSession();
  assert.deepEqual(reads, [['account-one', 'project-one']]);
  assert.ok(calls.confirms[0].message.includes('Session s01'), 'another tab has s00 open');
  assert.ok(!calls.confirms[0].message.includes('Session s00'));
});

test('with shared sessions the cap skips a session another tab changed minutes ago', async () => {
  const recent = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  const { manager, calls } = createSessionManager({
    view: { state: capState({ s00: { updatedAt: recent } }) },
    StorageDb: { sharedSessionsEnabled: () => true, derivePrimaryStatusBadge: Db.derivePrimaryStatusBadge }
  });
  await manager.startNewSession();
  assert.ok(calls.confirms[0].message.includes('Session s01'));
});

test('the switcher is a dialog: only session rows sit in the role="menu" list', async () => {
  const sessions = Array.from({ length: 8 }, (_, index) => session(`k${index}`, { runAt: day(2 + index) }));
  const harness = createSessionManager({ state: State.normalizePanelState({ sessions, activeSessionId: 'k5' }) });
  const { dom, menu, trigger } = harness;
  harness.manager.bindActiveSessionHeader();
  trigger.click();
  assert.equal(menu.getAttribute('role'), 'dialog');
  assert.equal(menu.getAttribute('aria-label'), t('sessionMenuOpen'));
  const lists = menu.querySelectorAll('[role="menu"]');
  assert.equal(lists.length, 1);
  const [list] = lists;
  assert.equal(list.getAttribute('aria-label'), t('sessionsHead'));
  const rows = menu.querySelectorAll('.codex-session-menu-item');
  assert.equal(rows.length, 8);
  for (const row of rows) assert.equal(row.closest('[role="menu"]'), list);
  for (const item of menu.querySelectorAll('[role="menuitem"]')) assert.equal(item.closest('[role="menu"]'), list);
  const filter = menu.querySelector('[data-session-menu-filter]');
  assert.equal(filter.closest('[role="menu"]'), null, 'the search box is not a menu child');
  assert.equal(filter.getAttribute('aria-controls'), list.id);
  assert.equal(menu.querySelector('.codex-session-menu-footer').closest('[role="menu"]'), null);
  const empty = menu.querySelector('.codex-session-menu-empty');
  assert.equal(empty.closest('[role="menu"]'), null);
  assert.equal(empty.getAttribute('role'), 'status');
  // The keyboard still moves between rows and opens one.
  const focusedTitle = () => dom.activeElement?.closest('.codex-session-menu-item')?.dataset.title;
  assert.equal(focusedTitle(), 'Session k5');
  dom.keydown('ArrowDown');
  assert.equal(focusedTitle(), 'Session k4');
  dom.keydown('Enter');
  await dom.flush();
  assert.equal(harness.view.state.activeSessionId, 'k4');
  const markup = fs.readFileSync(path.join(__dirname, '..', 'extension/src/content/panelRenderer.js'), 'utf8');
  assert.match(markup, /data-session-menu-trigger aria-haspopup="dialog"/);
  assert.match(markup, /class="codex-session-menu" data-session-menu role="dialog"/);
});

test('dashboard deletes use the panel\'s messages, statuses and one key per session', async context => {
  for (const locale of ['en', 'zh']) {
    for (const alias of ['deleteSessionDoneToast', 'deleteSessionNoThreadToast']) assert.equal(t(alias, locale), alias);
  }
  const network = createNetwork();
  context.after(() => network.close());
  const scope = { accountScopeId: 'account-dash', projectId: '0123456789abcdef01234567' };
  const db = network.client(1, scope.accountScopeId).bridge.decorate(Db);
  const records = { 'dash-fresh': '', 'dash-codex': 'thread-codex', 'dash-agy': 'agy:1', 'dash-broken': 'thread-broken' };
  let hour = 0;
  for (const [id, codexThreadId] of Object.entries(records)) {
    hour += 1;
    await db.putRecord('sessions', Db.buildSessionRecord({
      id, ...scope, title: id, titleSource: 'manual', task: 'Prompt', codexThreadId,
      createdAt: '2026-10-01T00:00:00Z', updatedAt: `2026-10-12T0${hour}:00:00Z`, runs: []
    }));
  }
  const responses = {
    'dash-fresh': { ok: true, result: { skipped: true, reason: 'missing_thread_id' } },
    'dash-codex': { ok: true, result: { removed: ['sessions/x.jsonl'] } },
    'dash-agy': { ok: true, result: { skipped: true, reason: 'external_agent_history' } },
    'dash-broken': { ok: false, error: { message: 'disk busy' } }
  };
  const dom = createDom();
  const panel = new dom.FakeElement('section');
  dom.root.append(panel);
  const toasts = [];
  const recent = loadWindowModule('extension/src/content/recentProjects.js', {
    window: { location: { pathname: '/project' }, codexOverleafDeriveAccountScopeId: () => scope.accountScopeId },
    document: { visibilityState: 'visible', createElement: tag => new dom.FakeElement(tag), querySelectorAll: () => [] },
    chrome: { storage: { local: {
      get: async (_key, callback) => { callback?.({}); return {}; },
      set: async (_value, callback) => { callback?.(); }
    } } },
    setInterval: () => 1,
    clearInterval() {}
  }).CodexOverleafRecentProjects.create({
    tr: (key, params) => t(key, 'en', params),
    tx: en => en,
    getPanel: () => panel,
    getCachedAccountScopeId: () => scope.accountScopeId,
    showPluginConfirm: async () => true,
    showPluginToast: (message, options = {}) => toasts.push({ message, ...options }),
    sendBackgroundNative: async request => responses[request.params.sessionId],
    PANEL_STATE_BASE_KEY: 'panel',
    PROJECT_EDITOR_RESERVED_IDS: new Set(),
    STATUS_BADGE_CLASS: { completed: 'completed', pending: 'pending' },
    ProjectSessionCleanup: { create: () => ({}) },
    SessionState: State,
    SessionPersistence: { ...SessionPersistence, loadTombstones: async () => ({}), addTombstones: async () => {} },
    StorageKeys: { getProjectStorageKey: () => 'legacy-panel' },
    StorageDb: db
  });
  await recent.renderRecentProjectsVariant();
  for (const id of Object.keys(records)) {
    const before = toasts.length;
    const button = panel.querySelectorAll(`[data-project-session-row="${id}"] [data-session-delete-dash]`)[0];
    assert.ok(button, id);
    button.click();
    for (let i = 0; i < 40 && toasts.length === before; i += 1) await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));
  }
  const outcome = Object.fromEntries(toasts.map(toast => [toast.key, toast]));
  assert.deepEqual(Object.keys(outcome).sort(), Object.keys(records).map(id => `delete-session:${id}`).sort());
  // A session without a thread is a plain success, like a Codex one.
  for (const id of ['dash-fresh', 'dash-codex']) {
    assert.equal(outcome[`delete-session:${id}`].message, t('deleteSessionDeletedToast'), id);
    assert.equal(outcome[`delete-session:${id}`].status, 'success', id);
  }
  assert.equal(outcome['delete-session:dash-agy'].message, t('deleteSessionExternalAgentHistoryToast'));
  assert.equal(outcome['delete-session:dash-agy'].status, 'success');
  assert.equal(outcome['delete-session:dash-broken'].message, t('deleteSessionHistoryFailedToast', 'en', { message: 'disk busy' }));
  assert.equal(outcome['delete-session:dash-broken'].status, 'warning');
  assert.equal(outcome['delete-session:dash-broken'].sticky, true);
  assert.equal(toasts.length, 4);
});
