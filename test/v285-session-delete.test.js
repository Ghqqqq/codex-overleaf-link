'use strict';

// v2.8.5 G4 + D3: delete copy is truthful for Antigravity sessions in the
// panel and on the dashboard, and delete outcomes are consistent.

const assert = require('node:assert/strict');
const test = require('node:test');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const SessionPersistence = require('../extension/src/content/sessionPersistence');
const { createNetwork } = require('./_helpers/sharedSessionServiceHarness');
const { createDom, createSessionManager, loadWindowModule } = require('./_helpers/v285SessionDom');

const t = (key, locale = 'en', params) => I18n.t(locale, key, params);

function stateWith(...sessions) {
  return State.normalizePanelState({
    activeSessionId: sessions[0].id,
    sessions: sessions.map(item => ({ titleSource: 'manual', title: item.id, task: 'Draft', runs: [], ...item }))
  });
}

test('the panel delete dialog follows the session record, not the active provider', async () => {
  const agy = { id: 'a', title: 'Agy', codexThreadId: 'agy:session-1' };
  const agyDraft = { id: 'p', title: 'Agy draft', providerId: 'antigravity' };
  const codex = { id: 'c', title: 'Codex', codexThreadId: 'thread-1', providerId: 'antigravity' };
  const keep = { id: 'k', title: 'Keep' };
  for (const panelProviderId of ['builtin', 'antigravity']) {
    const { manager, calls } = createSessionManager({ state: stateWith(keep, agy, agyDraft, codex), panelProviderId });
    for (const id of ['a', 'p', 'c']) await manager.deleteSessionWithConfirm(id);
    const [agyDialog, draftDialog, codexDialog] = calls.confirms;
    assert.ok(agyDialog.message.endsWith(t('deleteSessionMessageAntigravity')), panelProviderId);
    assert.ok(draftDialog.message.endsWith(t('deleteSessionMessageAntigravity')), panelProviderId);
    // A Codex thread is cleared even while Antigravity is the active agent.
    assert.ok(codexDialog.message.endsWith(t('deleteSessionMessage')), panelProviderId);
    assert.equal(codexDialog.title, t('deleteSessionTitle'));
  }
});

test('the dashboard delete dialog follows the record too', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const scope = { accountScopeId: 'account-agy', projectId: '0123456789abcdef01234567' };
  const db = network.client(1, scope.accountScopeId).bridge.decorate(Db);
  for (const [id, codexThreadId] of [['dash-agy', 'agy:dash-1'], ['dash-codex', 'thread-dash']]) {
    await db.putRecord('sessions', Db.buildSessionRecord({
      id, ...scope, title: id, titleSource: 'manual', task: 'Prompt', codexThreadId,
      createdAt: '2026-10-01T00:00:00Z', updatedAt: id === 'dash-agy' ? '2026-10-12T00:00:00Z' : '2026-10-11T00:00:00Z', runs: []
    }));
  }
  const dom = createDom();
  const panel = new dom.FakeElement('section');
  dom.root.append(panel);
  const confirms = [];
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
    // The dashboard brands as Codex: it has no active agent.
    tr: (key, params) => t(key, 'en', params),
    tx: en => en,
    getPanel: () => panel,
    getCachedAccountScopeId: () => scope.accountScopeId,
    showPluginConfirm: async config => { confirms.push(config); return false; },
    showPluginToast() {},
    sendBackgroundNative: async () => ({ ok: true, result: {} }),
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
  const buttons = panel.querySelectorAll('[data-session-delete-dash]');
  assert.equal(buttons.length, 2);
  for (const button of buttons) button.click();
  for (let i = 0; i < 10 && confirms.length < 2; i += 1) await new Promise(resolve => setImmediate(resolve));
  const byTitle = Object.fromEntries(confirms.map(config => [config.message.split('\n')[0], config.message]));
  assert.ok(byTitle['dash-agy'].endsWith(t('deleteSessionMessageAntigravity')));
  assert.ok(byTitle['dash-codex'].endsWith(t('deleteSessionMessage')));
});

test('every delete outcome uses one success message and one replaceable key per session', async () => {
  for (const locale of ['en', 'zh']) {
    // The dashboard uses deleteSessionDeletedToast too, so the old aliases are gone.
    for (const alias of ['deleteSessionDoneToast', 'deleteSessionNoThreadToast']) assert.equal(t(alias, locale), alias);
  }
  const responses = {
    fresh: { ok: true, result: { skipped: true, reason: 'missing_thread_id' } },
    codex: { ok: true, result: { removed: ['sessions/x.jsonl'] } },
    agy: { ok: true, result: { skipped: true, reason: 'external_agent_history' } },
    broken: { ok: false, error: { message: 'disk busy' } }
  };
  const { manager, calls } = createSessionManager({
    state: stateWith({ id: 'keep' }, { id: 'fresh' }, { id: 'codex', codexThreadId: 't1' },
      { id: 'agy', codexThreadId: 'agy:1' }, { id: 'broken', codexThreadId: 't2' }),
    confirm: () => true,
    native: request => responses[request.params.sessionId]
  });
  for (const id of Object.keys(responses)) await manager.deleteSessionWithConfirm(id);
  const outcome = Object.fromEntries(calls.toasts.map(toast => [toast.key, toast]));
  // A brand-new or draft-only session (no thread) is a plain success.
  assert.equal(outcome['delete-session:fresh'].message, t('deleteSessionDeletedToast'));
  assert.equal(outcome['delete-session:codex'].message, t('deleteSessionDeletedToast'));
  assert.equal(outcome['delete-session:agy'].message, t('deleteSessionExternalAgentHistoryToast'));
  assert.equal(outcome['delete-session:broken'].message, t('deleteSessionHistoryFailedToast', 'en', { message: 'disk busy' }));
  assert.equal(outcome['delete-session:broken'].sticky, true);
  for (const id of ['fresh', 'codex', 'agy']) assert.notEqual(outcome[`delete-session:${id}`].sticky, true);
  assert.equal(calls.toasts.length, 4);
});

function sharedStore(records, scope) {
  return {
    sharedSessionsEnabled: () => true,
    wasSharedSessionStored: () => true,
    getRecord: async (_store, id) => ({ ...records[id], id, ...scope, sharedRevision: 1 }),
    deleteRecord: async () => true,
    derivePrimaryStatusBadge: Db.derivePrimaryStatusBadge
  };
}

test('refusals share the key, expire, and name what actually happened', async () => {
  const scope = { accountScopeId: 'account', projectId: 'project', generation: 1 };
  const route = { ...scope };
  const { manager, calls } = createSessionManager({
    state: stateWith({ id: 'keep' }, { id: 'stale', codexThreadId: 't1' }, { id: 'moved', codexThreadId: 't2' },
      { id: 'busy', codexThreadId: 't3', runs: [{ id: 'r', status: 'running', task: 'Go' }] }),
    // The stored copy of "stale" belongs to another thread: another tab changed it.
    StorageDb: sharedStore({ stale: { codexThreadId: 'other' }, moved: { codexThreadId: 't2' } }, scope),
    getScope: () => route,
    confirm: config => {
      // Navigating away while confirming is a route change, not another tab.
      if (config.message.startsWith('moved')) route.generation += 1;
      return true;
    }
  });
  await manager.deleteSessionWithConfirm('stale');
  await manager.deleteSessionWithConfirm('moved');
  await manager.deleteSessionWithConfirm('busy');
  const [stale, moved, busy] = calls.toasts;
  assert.equal(stale.key, 'delete-session:stale');
  assert.equal(moved.key, 'delete-session:moved');
  assert.equal(busy.key, 'delete-session:busy');
  assert.equal(busy.message, t('deleteSessionRunningToast'));
  assert.notEqual(stale.message, moved.message);
  for (const toast of [stale, moved, busy]) {
    assert.equal(toast.status, 'warning');
    assert.notEqual(toast.sticky, true);
  }
  assert.equal(calls.native.length, 0);
});

test('a retry after a refusal reports success under the same key', async () => {
  const scope = { accountScopeId: 'account', projectId: 'project' };
  const records = { s: { codexThreadId: 'other' } };
  const { manager, calls } = createSessionManager({
    state: stateWith({ id: 'keep' }, { id: 's', codexThreadId: 't1' }),
    StorageDb: sharedStore(records, scope),
    getScope: () => scope,
    confirm: () => true
  });
  await manager.deleteSessionWithConfirm('s');
  records.s.codexThreadId = 't1';
  await manager.deleteSessionWithConfirm('s');
  assert.deepEqual(calls.toasts.map(toast => toast.key), ['delete-session:s', 'delete-session:s']);
  assert.equal(calls.toasts[1].message, t('deleteSessionDeletedToast'));
});

test('the project clear dialog accounts for Antigravity sessions in both locales', () => {
  for (const locale of ['en', 'zh']) {
    assert.ok(t('recentProjects_clearProject_message', locale).includes('Antigravity'));
    assert.ok(!t('recentProjects_clearProject_title', locale).includes('Codex'));
  }
});
