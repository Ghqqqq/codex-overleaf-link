'use strict';
// v2.8.5 fix-h, E11 and E13 (part): on the dashboard, a delete refused because
// the session is busy or changed elsewhere is a keyed notice that expires, and
// a session marked running keeps the Antigravity history note.
const assert = require('node:assert/strict');
const test = require('node:test');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const SessionPersistence = require('../extension/src/content/sessionPersistence');
const { createNetwork } = require('./_helpers/sharedSessionServiceHarness');
const { createDom, loadWindowModule } = require('./_helpers/v285SessionDom');

const t = (key, locale = 'en', params) => I18n.t(locale, key, params);
const scope = { accountScopeId: 'account-fix-h', projectId: '0123456789abcdef01234567' };
const settle = async (until, rounds = 40) => {
  for (let i = 0; i < rounds && !until(); i += 1) await new Promise(resolve => setImmediate(resolve));
};

async function dashboard(context, sessions, { confirm = async () => true } = {}) {
  const network = createNetwork();
  context.after(() => network.close());
  const db = network.client(1, scope.accountScopeId).bridge.decorate(Db);
  for (const session of sessions) {
    await db.putRecord('sessions', Db.buildSessionRecord({ ...scope, titleSource: 'manual', task: 'Prompt',
      createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z', ...session }));
  }
  const dom = createDom();
  const panel = new dom.FakeElement('section');
  dom.root.append(panel);
  const confirms = [];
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
    showPluginConfirm: async config => { confirms.push(config); return confirm(config, db); },
    showPluginToast: (message, options = {}) => toasts.push({ message, ...options }),
    sendBackgroundNative: async () => ({ ok: true, result: {} }),
    PANEL_STATE_BASE_KEY: 'panel',
    PROJECT_EDITOR_RESERVED_IDS: new Set(),
    STATUS_BADGE_CLASS: { completed: 'completed', pending: 'pending', running: 'running' },
    ProjectSessionCleanup: { create: () => ({}) },
    SessionState: State,
    SessionPersistence: { ...SessionPersistence, loadTombstones: async () => ({}), addTombstones: async () => {} },
    StorageKeys: { getProjectStorageKey: () => 'legacy-panel' },
    StorageDb: db
  });
  await recent.renderRecentProjectsVariant();
  panel.dataset.view = 'recent-projects';
  // Each test stores one session, so its first delete button is that session's.
  const deleteButton = () => panel.querySelectorAll('[data-session-delete-dash]')[0];
  return { db, panel, confirms, toasts, deleteButton };
}

test('a busy-session refusal on the dashboard is keyed for that session and expires', async context => {
  // The stored record says a run is still going; the user confirms anyway.
  const h = await dashboard(context, [{ id: 'dash-busy', title: 'Busy', codexThreadId: 'thread-busy',
    runs: [{ id: 'r1', status: 'running', task: 'Go', startedAt: new Date().toISOString() }] }]);
  h.deleteButton().click();
  await settle(() => h.toasts.length > 0);
  assert.equal(h.confirms.length, 1);
  const [refusal] = h.toasts;
  assert.ok(refusal, 'the refusal is shown');
  assert.equal(refusal.message, 'This session has active or queued work and was not deleted.');
  assert.equal(refusal.status, 'warning');
  assert.equal(refusal.key, 'delete-session:dash-busy', 'a later outcome for the session replaces it');
  assert.notEqual(refusal.sticky, true, 'the refusal expires');
});

test('a session changed elsewhere during the confirmation is refused under the same key', async context => {
  const h = await dashboard(context, [{ id: 'dash-moved', title: 'Moved', codexThreadId: 'thread-moved', runs: [] }], {
    // Another tab saves the session while the dialog is open.
    confirm: async (_config, db) => {
      const current = await db.getRecord('sessions', 'dash-moved', { adopt: false });
      await db.putRecord('sessions', { ...current, task: 'Changed elsewhere', updatedAt: '2026-12-29T00:00:00Z' });
      return true;
    }
  });
  h.deleteButton().click();
  await settle(() => h.toasts.length > 0);
  const [refusal] = h.toasts;
  assert.ok(refusal, 'the refusal is shown');
  assert.equal(refusal.message, 'History view or account changed. Reopen the history list before deleting sessions.');
  assert.equal(refusal.status, 'warning');
  assert.equal(refusal.key, 'delete-session:dash-moved');
  assert.notEqual(refusal.sticky, true);
});

test('a dashboard session marked running keeps the Antigravity history note', async context => {
  const h = await dashboard(context, [
    { id: 'dash-agy-running', title: 'Agy running', codexThreadId: 'agy:dash-run',
      runs: [{ id: 'r1', status: 'running', task: 'Go', startedAt: new Date().toISOString() }] }
  ], { confirm: async () => false });
  h.deleteButton().click();
  await settle(() => h.confirms.length > 0);
  const message = h.confirms[0]?.message || '';
  assert.ok(message.endsWith(t('recentProjects_zombieDeleteConfirmAntigravity')), message);
  for (const locale of ['en', 'zh']) {
    const text = t('recentProjects_zombieDeleteConfirmAntigravity', locale);
    assert.notEqual(text, 'recentProjects_zombieDeleteConfirmAntigravity');
    assert.ok(text.startsWith(t('recentProjects_zombieDeleteConfirm', locale)), locale);
    assert.ok(text.includes('Antigravity'), locale);
  }
});
