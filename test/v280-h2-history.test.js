'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { createNetwork, deferred } = require('./_helpers/sharedSessionServiceHarness');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const Diagnostics = require('../extension/src/content/diagnosticsExport');
const AuditRecords = require('../extension/src/shared/auditRecords');

const tick = () => new Promise(resolve => setImmediate(resolve));
const scope = { accountScopeId: 'account-one', projectId: 'project-one' };
function browserModule(name, globals = {}) {
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/' + name), 'utf8'), { window, ...globals });
  return window;
}

function maintenance(overrides = {}) {
  const owner = { ...scope, generation: 1 }, native = deferred(), entered = deferred();
  const writes = [];
  const controller = browserModule('panelMaintenance').CodexOverleafPanelMaintenance.create({
    tx: english => english, showPluginToast() {}, showPluginConfirm: async () => true,
    getAccountScopeId: () => owner.accountScopeId, getCurrentProjectId: () => owner.projectId,
    getRouteGeneration: () => owner.generation, getCurrentRunView: () => owner.currentRun,
    getRunSubmissionPending: () => owner.pending,
    sendBackgroundNative: async () => { entered.resolve(); return native.promise; },
    ChangeHistoryView: { create: () => ({ invalidate() {}, load() {} }) },
    StorageDb: { preflightClearAllStores: async () => {}, clearAllStores: async expected => writes.push(expected) },
    getState: () => ({}), setState: () => writes.push('reset'), normalizePanelState: State.normalizePanelState,
    saveState: async () => true, getSettingsPanelInstance: () => null, getPanel: () => null, applyStateToPanel() {},
    ...overrides
  });
  return { owner, native, entered, controller, writes };
}

test('B05b-3: a successful Native clear cannot clear the destination account or a replacement project view', async () => {
  for (const change of [{ accountScopeId: 'account-two' }, { projectId: 'project-two' }, { generation: 2 }]) {
    const { owner, native, entered, controller, writes } = maintenance();
    const clear = controller.clearAllHistoryWithConfirm();
    await entered.promise;
    Object.assign(owner, change);
    native.resolve({ ok: true });
    await clear;
    assert.deepEqual(writes, []);
  }
});

test('B05b-3: clear excludes run admission and cannot wipe a run that started during successful Native cleanup', async () => {
  const { owner, native, entered, controller, writes } = maintenance();
  const clear = controller.clearAllHistoryWithConfirm();
  await entered.promise;
  const blocked = controller.isClearingHistory?.();
  owner.currentRun = { recordId: 'new-run' };
  native.resolve({ ok: true });
  await clear;
  assert.deepEqual(writes, []);
  assert.equal(blocked, true);
  assert.equal(controller.isClearingHistory(), false);
  owner.currentRun = null;
  owner.pending = true;
  await controller.clearAllHistoryWithConfirm();
  assert.deepEqual(writes, []);
  owner.pending = false;
  await controller.clearAllHistoryWithConfirm();
  assert.equal(writes[0].accountScopeId, scope.accountScopeId);
  assert.ok(Number.isFinite(writes[0].confirmedAt));
  assert.equal(writes[1], 'reset');
});

test('B05b-3/B05b-7: runtime blocks Submit and Retry before admission while clearing and reports pending submission as busy', async () => {
  let clearing = true, retries = 0, inert;
  inert = new Proxy(() => inert, { get(_target, key) {
    if (key === 'then') return undefined;
    if (key === Symbol.toPrimitive) return () => '';
    if (key === Symbol.iterator) return function* () {};
    return inert;
  } });
  const withInert = value => new Proxy(value, { get: (target, key) => target[key] || inert });
  const callbacks = {}, mounted = new Error('composer mounted');
  const panel = { dataset: {}, querySelectorAll: () => [], querySelector: selector =>
    ['[data-reasoning]', '[data-task]', '[data-mode]', '[data-require-reviewing]'].includes(selector) ? { value: '' } : null };
  const document = { addEventListener() {}, querySelector: () => null };
  const window = { document, location: { pathname: '/project/0123456789abcdef01234567' },
    addEventListener() {}, setTimeout: () => 1, CodexOverleafModuleRegistry: { resolve: () => inert } };
  const modules = withInert({
    SessionState: State, I18n: require('../extension/src/shared/i18n'),
    GlobalPreferencesController: { create: () => ({ initialize: () => new Promise(() => {}) }) },
    PanelMaintenance: { create(options) { callbacks.maintenance = options; return withInert({ isClearingHistory: () => clearing }); } },
    UpdateIdle: { create(options) { callbacks.idle = options; return { isApplying: () => false }; } },
    SessionManager: { create: () => withInert({ isTransitioning: () => false }) },
    NativeCompatibilityController: { create(options) { callbacks.native = options; return inert; } },
    RunTimelineView: { create(options) { callbacks.timeline = options; return inert; } },
    WritebackIntent: { normalize() { retries++; }, normalizeSaveCheck() {} },
    PanelRenderer: withInert({ create: () => ({ panelEl: panel }) }),
    ComposerPanel: { create(options) { callbacks.composer = options.callbacks; throw mounted; } }
  });
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/contentRuntime'), 'utf8'), {
    window, document, chrome: { runtime: { id: 'fixture', getManifest: () => ({}), onMessage: { addListener() {} } } },
    crypto: require('node:crypto').webcrypto, navigator: {}, Blob, URL, TextEncoder, AbortController, setTimeout: () => 1, clearTimeout() {}
  });
  window.CodexOverleafContentRuntime.init({ modules });
  callbacks.maintenance.setState(State.normalizePanelState({ sessions: [{ id: 'session', runs: [{ id: 'retry' }] }] }));
  assert.throws(() => callbacks.native.ensurePanelOpen(), error => error === mounted);
  callbacks.composer.onSubmit();
  const pendingWhileClearing = callbacks.maintenance.getRunSubmissionPending?.();
  await callbacks.timeline.retryWriteback('retry');
  assert.equal(retries, 0);
  assert.equal(pendingWhileClearing, false);
  clearing = false;
  await callbacks.timeline.retryWriteback('retry');
  assert.equal(retries, 1);
  callbacks.composer.onSubmit();
  assert.equal(callbacks.maintenance.getRunSubmissionPending(), true);
  assert.equal(callbacks.idle.getBusyState().run, true);
  await tick();
  assert.equal(callbacks.idle.getBusyState().run, false);
  callbacks.maintenance.setState({ sessions: [{ pendingInputs: [{ status: 'queued' }] }, { pendingInputs: [{ status: 'claimed' }] }] });
  assert.equal(callbacks.idle.getBusyState().run, true);
  callbacks.maintenance.setState({ sessions: [{ pendingInputs: [{ status: 'queued' }] }] });
  assert.equal(callbacks.idle.getBusyState().run, false);
});

function historyNetwork(context) {
  const network = createNetwork();
  context.after(() => network.close());
  const legacy = [{ ...scope, id: 'old' }, { ...scope, id: 'other', accountScopeId: 'account-two' }];
  const db = network.client(1).bridge.decorate({ ...Db, getAllSessions: async () => legacy.slice(),
    deleteRecord: async (_store, id) => legacy.splice(legacy.findIndex(record => record.id === id), 1),
    clearAuxiliaryStores: async () => {} });
  function seed(id, extra = {}, revision = 1) {
    const record = { ...scope, id, ...extra };
    network.db.seed('sessions', { ...scope, id, record, revision });
  }
  seed('old');
  return { network, db, legacy, seed };
}

test('B05b-3: bridge and background require the confirmed account, including under a valid write lock', async context => {
  const { network, db, legacy } = historyNetwork(context);
  await assert.rejects(db.clearAllStores());
  await assert.rejects(db.clearAllStores({ accountScopeId: '' }));
  await assert.rejects(db.clearAllStores({ ...scope, accountScopeId: 'account-two' }));
  await assert.rejects(db.clearStore('sessions'));
  for (const expected of ['account-two', undefined]) {
    const hold = network.holdMessage('clear-account');
    const clear = db.clearAllStores(scope);
    const envelope = await hold.entered.promise;
    assert.equal(envelope.message.expectedAccountScopeId, scope.accountScopeId);
    envelope.message.expectedAccountScopeId = expected;
    await network.deliver(envelope);
    await assert.rejects(clear);
    assert.equal((await db.getAllSessions()).length, 1);
    assert.equal(legacy.length, 2);
  }
  await db.clearAllStores(scope);
  assert.deepEqual(await db.getAllSessions(), []);
  assert.deepEqual(legacy.map(record => record.id), ['other']);
  await db.clearStore('sessions', scope);
});

function useSiteStores(context) {
  const stores = new Map(Object.keys(Db.STORES).map(name => [name, new Map()]));
  const request = result => {
    const pending = { result };
    queueMicrotask(() => pending.onsuccess?.({ target: pending }));
    return pending;
  };
  const database = { transaction() {
    const transaction = { objectStore(name) {
      const rows = stores.get(name);
      return {
        put(record) { rows.set(record.id, structuredClone(record)); return request(record.id); },
        get: id => request(structuredClone(rows.get(id))), getAll: () => request(structuredClone([...rows.values()])),
        delete: id => request(rows.delete(id)), clear: () => request(rows.clear())
      };
    } };
    setImmediate(() => transaction.oncomplete?.());
    return transaction;
  } };
  const previous = globalThis.indexedDB;
  context.after(() => {
    if (previous === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = previous;
  });
  globalThis.indexedDB = { open: () => request(database) };
}

test('B05b-3: accountless cleanup preserves owned drafts, their epoch and audits while clearing unscoped legacy history', async context => {
  useSiteStores(context);
  const network = createNetwork();
  context.after(() => network.close());
  await Db.putRecords('sessions', [{ id: 'old' }, { id: 'legacy', accountScopeId: null }, { id: 'scoped', ...scope }]);
  const audit = Db.buildAuditLogRecord({ ...scope, id: 'audit-one', sessionId: 'scoped' });
  await Db.putRecord('auditLogs', audit);
  const draft = await Db.writeComposerAttachmentDraft(scope, {
    epoch: 0, revision: 0, attachments: [{ name: 'notes.txt', contentBase64: 'YWJj' }]
  });
  assert.equal(draft.attachments.length, 1);
  const events = [];
  const storage = network.client(1, '').bridge.decorate(Db);
  await assert.rejects(storage.clearAllStores());
  await assert.rejects(storage.clearAllStores(scope));
  await assert.rejects(storage.clearStore('sessions', { accountScopeId: '' }));
  let confirmation, warning;
  const { owner, controller, writes } = maintenance({ StorageDb: storage,
    showPluginConfirm: async options => { confirmation = options.message; return true; },
    showPluginToast: (message, options) => { warning = { message, ...options }; },
    sendBackgroundNative: async () => { events.push('native'); return { ok: true }; },
    saveState: async () => events.push('save'), applyStateToPanel: () => events.push('render') });
  owner.accountScopeId = '';
  await controller.clearAllHistoryWithConfirm();
  assert.deepEqual(await Db.readComposerAttachmentDraft(scope), draft);
  assert.deepEqual(await Db.getRecord('auditLogs', audit.id), audit);
  assert.deepEqual(events, ['render']);
  assert.match(confirmation, /account-scoped shared history/i);
  assert.match(warning.message, /account-scoped shared history/i);
  for (const text of [confirmation, warning.message]) assert.match(text, /attachment drafts.*audit.*kept/i);
  assert.equal(warning.status, 'warning');
  assert.deepEqual(writes, ['reset']);
  assert.deepEqual(await Db.getAllSessions(), [{ id: 'scoped', ...scope }]);
  assert.equal(network.messages.length, 0);
  await network.client(2).bridge.decorate(Db).clearAllStores(scope);
  assert.equal((await Db.readComposerAttachmentDraft(scope)).epoch, draft.epoch + 1);
  assert.equal(await Db.getRecord('auditLogs', audit.id), null);
});

test('B05b-3: clearing from the project list resets the panel without a project session save', async () => {
  const saves = [];
  const { owner, controller, native, writes } = maintenance({ saveState: async options => saves.push(options) });
  owner.projectId = '';
  native.resolve({ ok: true });
  await controller.clearAllHistoryWithConfirm();
  assert.equal(writes[0]?.accountScopeId, scope.accountScopeId);
  assert.equal(writes[1], 'reset');
  assert.deepEqual(saves, []);
});

test('B05b-3: a run started in another tab after confirmation aborts the whole clear transaction', async context => {
  const { network, db, seed } = historyNetwork(context);
  const confirmedAt = Date.now();
  const hold = network.holdMessage('clear-account');
  const clear = db.clearAllStores({ ...scope, confirmedAt });
  const envelope = await hold.entered.promise;
  seed('recent', { runs: [{ id: 'peer', startedAt: new Date(confirmedAt + 1).toISOString() }] });
  await network.deliver(envelope);
  await assert.rejects(clear, { code: 'history_clear_busy' });
  assert.deepEqual((await db.getAllSessions()).map(record => record.id), ['old', 'recent']);
  assert.equal(network.db.peek('tombstones', [scope.accountScopeId, 'old']), undefined);
});

test('B05b-3: read-only preflight and final deletion both refuse active or newly started peer work', async context => {
  const { network, db, seed, legacy } = historyNetwork(context);
  const old = new Date(Date.now() - 60000).toISOString();
  for (const activity of [
    { runs: [{ startedAt: old, status: 'running', trackedChangeStatus: 'pending' }, { status: 'completed' }] },
    { runs: [{ startedAt: old, status: 'failed', retryingWriteback: true }] },
    { runs: [{ startedAt: old, status: 'completed', undoStatus: 'running' }] },
    { runs: [{ startedAt: new Date(Date.now() + 60000).toISOString(), status: 'completed' }] },
    { pendingInputs: [{ status: 'claimed' }] }
  ]) {
    const confirmed = { ...scope, confirmedAt: Date.now() };
    seed('peer', activity);
    await assert.rejects(db.preflightClearAllStores(confirmed), { code: 'history_clear_busy' });
    await assert.rejects(db.clearAllStores(confirmed), { code: 'history_clear_busy' });
    assert.ok(network.db.peek('sessions', [scope.accountScopeId, 'peer']));
    assert.ok(network.db.peek('sessions', [scope.accountScopeId, 'old']));
    assert.equal(network.db.peek('tombstones', [scope.accountScopeId, 'old']), undefined);
    assert.equal(network.db.peek('migrations', [scope.accountScopeId, '*']), undefined);
    assert.equal(legacy.length, 2);
  }
  seed('peer', { runs: [{ status: 'completed', startedAt: old }] });
  network.db.seed('migrations', { accountScopeId: scope.accountScopeId, origin: 'https://www.overleaf.com', complete: false });
  legacy[0].runs = [{ status: 'running', startedAt: old }];
  await assert.rejects(db.preflightClearAllStores(scope), { code: 'history_clear_busy' });
  await assert.rejects(db.clearAllStores(scope), { code: 'history_clear_busy' });
  delete legacy[0].runs;
  await db.preflightClearAllStores(scope);
  assert.ok(network.db.peek('sessions', [scope.accountScopeId, 'old']));
  assert.equal(network.db.peek('migrations', [scope.accountScopeId, '*']), undefined);
  assert.equal(network.db.peek('tombstones', [scope.accountScopeId, 'old']), undefined);
  assert.equal(legacy.length, 2);
});

for (const authority of ['completed', 'deleted', 'running']) {
  test(`B05b-3: a migrated running backup defers to the ${authority} shared session`, async context => {
    const { network, db, seed, legacy } = historyNetwork(context);
    const run = { id: 'run-one', status: 'running', startedAt: new Date(Date.now() - 60000).toISOString() };
    legacy[0].runs = [run];
    if (authority === 'deleted') await db.deleteRecord('sessions', 'old', { ...scope, expectedRevision: 1 });
    else seed('old', { runs: [{ ...run, status: authority }] });
    const confirmed = { ...scope, confirmedAt: Date.now() };
    if (authority === 'running') {
      await assert.rejects(db.preflightClearAllStores(confirmed), { code: 'history_clear_busy' });
      await assert.rejects(db.clearAllStores(confirmed), { code: 'history_clear_busy' });
      assert.ok(network.db.peek('sessions', [scope.accountScopeId, 'old']));
      assert.equal(legacy.length, 2);
      return;
    }
    await db.preflightClearAllStores(confirmed);
    assert.equal(legacy.length, 2);
    await db.clearAllStores(confirmed);
    assert.equal(network.db.peek('sessions', [scope.accountScopeId, 'old']), undefined);
    assert.deepEqual(legacy.map(record => record.id), ['other']);
  });
}

test('B05b-3: an older worker refusing preflight cannot trigger either destructive step', async context => {
  const { network, db, legacy } = historyNetwork(context);
  const events = [];
  const hold = network.holdMessage('preflight-clear-account');
  const { controller } = maintenance({ StorageDb: db,
    sendBackgroundNative: async () => { events.push('native'); return { ok: true }; },
    showPluginToast: (_text, options) => events.push(options?.status) });
  const clearing = controller.clearAllHistoryWithConfirm();
  const envelope = await Promise.race([hold.entered.promise, clearing]);
  assert.ok(envelope);
  assert.equal(envelope.message.expectedAccountScopeId, scope.accountScopeId);
  assert.ok(Number.isFinite(envelope.message.confirmedAt));
  envelope.message.method = 'unknown-preflight';
  await network.deliver(envelope);
  await clearing;
  assert.deepEqual(events, ['warning']);
  assert.ok(network.db.peek('sessions', [scope.accountScopeId, 'old']));
  assert.equal(legacy.length, 2);
});

test('B05b-3: after a clean preflight a peer starting during Native clear is retained with a partial warning', async context => {
  const { network, db, seed, legacy } = historyNetwork(context);
  let toast;
  const { controller, writes } = maintenance({ StorageDb: db,
    sendBackgroundNative: async () => {
      seed('peer', { runs: [{ status: 'running' }] });
      return { ok: true };
    }, showPluginToast: (text, options) => { toast = { text, ...options }; } });
  await controller.clearAllHistoryWithConfirm();
  assert.equal(toast.status, 'warning');
  assert.match(toast.text, /agent history.*cleared.*browser history/i);
  assert.deepEqual(writes, []);
  assert.equal(legacy.length, 2);
  assert.ok(network.db.peek('sessions', [scope.accountScopeId, 'peer']));
});

test('B06r-3: guarded delete rejects a project mismatch or a replacement revision at commit', async context => {
  const { db, network, seed } = historyNetwork(context);
  await assert.rejects(db.deleteRecord('sessions', 'old', { ...scope, projectId: '', expectedRevision: 1 }));
  const hold = network.holdMessage('delete');
  const removal = db.deleteRecord('sessions', 'old', { ...scope, expectedRevision: 1 });
  const envelope = await hold.entered.promise;
  seed('old', { codexThreadId: 'replacement' }, 2);
  await network.deliver(envelope);
  await assert.rejects(removal);
  assert.equal((await db.getRecord('sessions', 'old')).codexThreadId, 'replacement');
  await db.deleteRecord('sessions', 'old', { ...scope, expectedRevision: 2 });
  assert.equal(await db.getRecord('sessions', 'old'), null);
});

function dashboard(local = {}, projectId = 'legacy-demo') {
  let cleanup, remove;
  const document = { querySelectorAll: () => [], createElement: () => ({ dataset: {}, appendChild() {}, insertBefore() {}, remove() {}, setAttribute(name) {
    if (name === 'data-row-cleanup') cleanup = this;
    if (name === 'data-session-delete-dash') remove = this;
  }, addEventListener(type, listener) { this[type] = listener; } }) };
  const panel = { dataset: { view: 'recent-projects' }, querySelector: () => null, appendChild() {} };
  const owner = { ...scope }, confirm = deferred(), opened = deferred();
  const records = [{ ...scope, projectId, id: 'old', codexThreadId: 'thread', sharedRevision: 1 },
    { accountScopeId: 'account-two', projectId, id: 'other' }];
  const deleted = [], native = [], toasts = [], tombstones = [];
  const win = browserModule('recentProjects', { document, setInterval: () => 1, chrome: { storage: { local } } });
  win.codexOverleafDeriveAccountScopeId = () => owner.accountScopeId;
  const recent = win.CodexOverleafRecentProjects.create({
    getCachedAccountScopeId: () => owner.accountScopeId, getPanel: () => panel,
    tr: key => key, tx: english => english, showPluginToast: (_message, options) => toasts.push(options),
    ProjectSessionCleanup: { create: () => ({}) },
    PROJECT_EDITOR_RESERVED_IDS: new Set(), STATUS_BADGE_CLASS: { pending: 'pending' }, SessionState: State,
    SessionPersistence: { loadTombstones: async () => ({}), isVisibleRecord: record => record.accountScopeId === owner.accountScopeId,
      addTombstones: async (_project, ids) => tombstones.push(...ids) },
    StorageKeys: { getProjectStorageKey: () => 'legacy' },
    showPluginConfirm: () => { opened.resolve(); return confirm.promise; },
    StorageDb: { getAllSessions: async () => structuredClone(records), derivePrimaryStatusBadge: Db.derivePrimaryStatusBadge,
      getRecord: async (_store, id) => structuredClone(records.find(record => record.id === id)),
      deleteRecord: async (_store, id, expected) => {
        if (owner.conflict) throw Object.assign(new Error('Changed'), { code: 'shared_session_conflict' });
        deleted.push({ id, expected });
      } },
    sendBackgroundNative: async payload => { native.push(payload.params); return { ok: true }; }
  });
  recent.renderRecentProjectRow({ projectId });
  return { recent, owner, records, deleted, native, confirm, opened, cleanup, panel, toasts, tombstones, get remove() { return remove; } };
}

test('B06r-3: a dashboard single delete checks view, record and revision before any follow-up cleanup', async () => {
  const projectId = '0123456789abcdef01234567';
  for (const change of ['account', 'generation', 'revision', 'running', 'conflict', 'none']) {
    const view = dashboard({ get: async (_key, callback) => { callback?.({}); return {}; } }, projectId);
    await view.recent.renderRecentProjectsVariant();
    view.remove.click();
    await view.opened.promise;
    if (change === 'account') view.owner.accountScopeId = 'account-two';
    if (change === 'generation') { view.recent.renderPerProjectVariant(); view.panel.dataset.view = 'recent-projects'; }
    if (change === 'revision') view.records[0].sharedRevision++;
    if (change === 'running') view.records[0].runs = [{ status: 'running' }, { status: 'completed' }];
    if (change === 'conflict') view.owner.conflict = true;
    view.confirm.resolve(true);
    await tick();
    const success = change === 'none';
    assert.deepEqual(view.deleted.map(row => row.id), success ? ['old'] : [], change);
    assert.deepEqual(view.tombstones, success ? ['old'] : [], change);
    assert.deepEqual(view.native.map(row => row.threadId), success ? ['thread'] : [], change);
    if (success) {
      const expected = view.deleted[0].expected;
      assert.equal(expected.accountScopeId, scope.accountScopeId);
      assert.equal(expected.projectId, projectId);
      assert.equal(expected.expectedRevision, 1);
    } else assert.equal(view.toasts.at(-1)?.status, 'warning', change);
  }
});

test('B06r-3: project cleanup skips changed revisions and never tombstones or clears a failed deletion', async () => {
  const records = ['changed', 'conflict', 'unchanged'].map(id => ({ ...scope, id, sharedRevision: 3, codexThreadId: id }));
  const deletes = [], native = [], tombstones = [], legacy = [];
  const cleanup = browserModule('projectSessionCleanup').CodexOverleafProjectSessionCleanup.create({
    tr: key => key, getAccountScopeId: () => scope.accountScopeId, showPluginToast() {}, renderRecentProjectsVariant() {},
    showPluginConfirm: async () => { records[0].sharedRevision++; return true; },
    StorageDb: { getAllByIndex: async () => records, derivePrimaryStatusBadge: Db.derivePrimaryStatusBadge,
      deleteRecord: async (_store, id, expected) => {
        deletes.push([id, expected.expectedRevision]);
        if (id === 'conflict') throw Object.assign(new Error('Changed'), { code: 'shared_session_conflict' });
      } },
    StorageMigration: { addSessionTombstones: async (_project, ids) => tombstones.push(...ids) },
    mutateProjectPanelState: async (_project, mutate) => mutate({}),
    SessionState: { deleteSession: (state, id) => { legacy.push(id); return state; } },
    sendBackgroundNative: async payload => { native.push(payload.params.threadId); return { ok: true }; }
  });
  await cleanup.clearProjectSessions(scope.projectId, 'Example');
  assert.deepEqual(deletes, [['conflict', 3], ['unchanged', 3]]);
  for (const affected of [native, tombstones, legacy]) assert.deepEqual(affected, ['unchanged']);
});

test('B06r-3: unavailable-project confirmation is bound to the account, dashboard generation and original rows', async () => {
  for (const change of ['account', 'generation', 'replacement', 'addition']) {
    const view = dashboard();
    view.cleanup.click();
    await view.opened.promise;
    if (change === 'account') view.owner.accountScopeId = 'account-two';
    if (change === 'generation') { view.recent.renderPerProjectVariant(); view.panel.dataset.view = 'recent-projects'; }
    if (change === 'replacement') view.records[0].codexThreadId = 'other-thread';
    if (change === 'addition') view.records.push({ ...view.records[0], id: 'new' });
    view.confirm.resolve(true);
    await tick();
    assert.deepEqual(view.deleted.map(row => row.id), change === 'addition' ? ['old'] : []);
    assert.deepEqual(view.native.map(row => row.threadId), change === 'addition' ? ['thread'] : []);
    if (change === 'account' || change === 'generation') assert.equal(view.toasts.at(-1)?.status, 'warning');
    if (change === 'addition') {
      assert.equal(view.deleted[0].expected.accountScopeId, scope.accountScopeId);
      assert.equal(view.deleted[0].expected.projectId, 'legacy-demo');
      assert.equal(view.deleted[0].expected.expectedRevision, 1);
    }
  }
});

test('B05b-3: project name cleanup preserves the other account’s bucket', async () => {
  const stored = { projectNameCacheByAccount: { 'account-one': { a: 'first' }, 'account-two': { b: 'second' } } };
  const { recent } = dashboard({ get: async () => structuredClone(stored), set: async data => Object.assign(stored, data),
    remove: async key => { delete stored[key]; } });
  await recent.resetProjectNameCache(scope);
  assert.deepEqual(stored.projectNameCacheByAccount, { 'account-two': { b: 'second' } });
});

test('B05b-1: diagnostics omit stale hydration and unowned recovered runs while preserving verified history', async () => {
  const stored = Db.buildSessionRecord({ ...scope, id: 'current', runs: [
    { id: 'active', runProjectId: scope.projectId, runAccountScopeId: scope.accountScopeId, startedAt: '2026-01-01T00:00:00Z' },
    { id: 'recent', runProjectId: scope.projectId, startedAt: '2026-01-02T00:00:00Z' },
    { id: 'unrelated', runProjectId: 'project-two' }
  ] });
  const recovered = Db.buildSessionRecord({ ...scope, id: 'previous', history: [{ task: 'private', result: 'previous answer' }] });
  const state = State.normalizePanelState({ activeSessionId: stored.id, sessions: [stored, recovered] });
  assert.equal(state.sessions[0].accountScopeId, undefined);
  assert.equal(state.runs[0].runAccountScopeId, undefined);
  const previous = state.sessions.find(session => session.id === recovered.id).runs[0];
  assert.ok(previous.id.startsWith('recovered_'));
  let active = state.runs.find(run => run.id === 'active');
  let historyScope = { ...scope, accountScopeId: 'account-two' }, bundle, toast, duringRead;
  const exporter = Diagnostics.create({ AuditRecords, getHistoryScope: () => historyScope,
    getState: () => state, getCurrentRunView: () => ({ recordId: active.id }), findRunRecord: () => active,
    getAccountScopeId: () => scope.accountScopeId, getCurrentProjectId: () => scope.projectId,
    getMirrorFreshness: async () => { duringRead?.(); return {}; }, sendBackgroundNative: async () => ({ ok: false }),
    getExtensionCompatibilityMetadata: () => ({}), getModelDiscovery: () => ({}), getGovernanceRulesForCurrentProject: () => ({}),
    document: { body: { append() {} }, createElement: () => ({ click() {}, remove() {} }) },
    window: { setTimeout() {} }, Blob: class { constructor(parts) { bundle = JSON.parse(parts.join('')); } },
    URL: { createObjectURL: () => 'blob:test' }, tr: key => key, showPluginToast: message => { toast = message; }
  });
  for (const hydration of [historyScope, null, { ...scope, projectId: 'other-project' }, scope]) {
    historyScope = hydration;
    if (hydration === scope) duringRead = () => { historyScope = null; };
    await exporter.exportDiagnosticsBundle();
    assert.deepEqual(bundle.recentRuns, []);
    assert.deepEqual(bundle.run, {});
    assert.equal(toast, 'diagnosticsExportWithoutHistory');
  }
  historyScope = scope;
  duringRead = null;
  await exporter.exportDiagnosticsBundle();
  assert.deepEqual(bundle.recentRuns.map(run => run.id), ['recent', 'active']);
  assert.equal(bundle.run.id, 'active');
  assert.equal(toast, 'diagnosticsExportDone');
  active.runAccountScopeId = 'account-two';
  active.accountScopeId = scope.accountScopeId;
  await exporter.exportDiagnosticsBundle();
  assert.deepEqual(bundle.recentRuns.map(run => run.id), ['recent']);
  assert.equal(bundle.run.id, 'recent');
  active = previous;
  Object.assign(state, State.normalizePanelState({ activeSessionId: recovered.id, sessions: [recovered] }));
  await exporter.exportDiagnosticsBundle();
  assert.deepEqual(bundle.recentRuns, []);
  assert.deepEqual(bundle.run, {});
  assert.equal(toast, 'diagnosticsExportWithoutHistory');
});
