'use strict';

// v2.8.5 polish: leftovers from the stream merges (theme load, writing-style
// block copy, Resume notices, and the popup's use of the update view fields).
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const I18n = require('../extension/src/shared/i18n');
const Queue = require('../extension/src/shared/runInputQueue');
const Scheduler = require('../extension/src/content/runQueueScheduler');
const WritingStyleSettings = require('../extension/src/content/writingStyleSettings');
const { createDom } = require('./_helpers/v285FixbRuntime');

const read = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const RUNTIME = read('extension/src/content/contentRuntime.js');
const tick = () => new Promise(resolve => setImmediate(resolve));
const CJK = /[\u4e00-\u9fff]/;

// Runs one real contentRuntime function against stubs, as v285-fix-c-runcard.test.js does.
function runtimeFunction(name, sandbox) {
  const start = RUNTIME.indexOf(`  async function ${name}(`);
  const end = RUNTIME.indexOf('\n  }\n', start);
  assert.ok(start > 0 && end > start, name + ' not found');
  return vm.runInNewContext(`(${RUNTIME.slice(start + 2, end + 4)})`, sandbox);
}

// ---------------------------------------------------------------------------
// A1: a stored "Match Overleaf" survives loading the project preferences.

test('loading stored preferences keeps the Match Overleaf theme in both storage paths', async () => {
  const load = (prefs, fallback) => runtimeFunction('loadStoredStateForProject', {
    Modules: {
      StorageDb: {},
      SessionState: { normalizeChatQuotes: value => value || [] },
      StorageMigration: {
        runMigrationIfNeeded: async () => {
          if (fallback) throw Object.assign(new Error('Scoped storage is unavailable.'), { code: 'storage_unavailable' });
          return { prefs, sessions: [], activeSessionId: '' };
        },
        adoptProjectPreferenceBaseline() {}
      }
    },
    getCurrentProjectId: () => 'project', storageKey: 'codexOverleafState', cachedAccountScopeId: 'account',
    spaRouteGeneration: 1, PANEL_DEFAULT_WIDTH: 420,
    loadComposerAttachmentsForProject: async () => [],
    normalizeGovernanceRulesByProject: value => value || {},
    isScopedPersistenceIdentityFailure: () => false,
    buildScopedFallbackStorageKey: (key, account) => `${key}:account:${account}`,
    chrome: { storage: { local: { get: async keys => ({ [keys[0]]: { ...fallback,
      __codexOverleafCompactFallback: true, __codexOverleafFallbackAccountScopeId: 'account' } }) } } }
  })('account');
  for (const theme of ['overleaf', 'auto', 'light', 'dark']) {
    assert.equal((await load({ theme })).theme, theme, 'project prefs: ' + theme);
    assert.equal((await load(null, { theme })).theme, theme, 'compact fallback: ' + theme);
  }
  assert.equal((await load({ theme: 'sepia' })).theme, 'dark');
  assert.equal((await load(null, { theme: 'sepia' })).theme, 'dark');
  // With the stored value intact, the theme module needs no global override.
  const Theme = require('../extension/src/content/themeController');
  assert.equal(Theme.withPreferenceSource, undefined);
  assert.equal(Theme.ensureOverleafThemeChoice, undefined);
});

// ---------------------------------------------------------------------------
// A4: a sensitive finding in a reference project says what happened.

test('a sensitive finding in a reference project stops style generation with accurate copy', async t => {
  const { document } = createDom();
  const previous = { document: global.document, MutationObserver: global.MutationObserver, chrome: global.chrome };
  global.document = document;
  global.MutationObserver = class { observe() {} disconnect() {} };
  global.chrome = { storage: { local: { set: async () => {} }, onChanged: { addListener() {} } } };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete global[key]; else global[key] = value;
    }
  });
  const meta = { enabled: true, ready: false, building: null, snapshot: null, sections: [],
    sources: [{ kind: 'project', projectId: 'reference', name: 'Reference paper' }] };
  const builds = [];
  const generate = async locale => {
    const panel = document.createElement('div');
    const host = document.createElement('div');
    host.dataset.writingStyleSettings = '';
    panel.append(host);
    document.body.append(panel);
    const settings = WritingStyleSettings.create({
      tx: (en, zh) => locale === 'zh' ? zh : en,
      getScope: () => ({ accountScopeId: 'account', projectId: 'project' }),
      request: async ({ method }) => ({ ok: true, result: method === 'writing-style.get' ? meta : {} }),
      isRunning: () => false,
      toast() {},
      getModelSettings: async () => ({}),
      getReferenceSnapshot: async projectId => ({ projectId, capabilities: { referenceTextComplete: true },
        files: [{ path: 'main.tex', content: 'token = "secret"' }] }),
      cancelReferenceRead: async () => {},
      preflightProjectReferences: async () => ({ blocked: true, findings: [{ detectorId: 'secret-assignment' }] }),
      startBuild: params => { builds.push(params); throw new Error('nothing may be sent'); }
    });
    settings.mount(panel);
    await settings.ensureLoaded();
    host.querySelector('[data-style-focus="manage-references"]').click();
    host.querySelector('[data-style-focus="generate-style"]').click();
    for (let index = 0; index < 20; index += 1) await tick();
    const status = host.querySelector('.ws2-status');
    panel.remove();
    return status;
  };
  const english = await generate('en');
  assert.equal(english.textContent,
    'Style generation stopped before anything was sent: a reference project contains possible sensitive content, such as a key or token.');
  assert.equal(english.dataset.tone, 'error');
  const chinese = await generate('zh');
  assert.equal(chinese.textContent, '参考项目中可能含有敏感内容（如密钥或令牌），风格生成已在发送前停止。');
  assert.deepEqual(builds, [], 'the build never starts');
  assert.doesNotMatch(read('extension/src/content/writingStyleSettings.js'), /review required/);
});

// ---------------------------------------------------------------------------
// A5: Resume failures are localized like Steer failures.

test('a Resume that cannot be saved shows localized copy, never the raw error message', async () => {
  for (const locale of ['en', 'zh']) {
    for (const [error, key] of [
      [Object.assign(new Error('The session no longer exists.'), { code: 'shared_session_deleted' }), 'queuedInputResumeSessionDeleted'],
      [Object.assign(new Error('Scoped persistence failed: stale_view'), { code: 'stale_view' }), 'queuedInputResumeFailed'],
      [new Error('Persistence lost its project.'), 'queuedInputResumeFailed']
    ]) {
      const session = { id: 'session', createdAt: '2026-12-29T00:00:00.000Z',
        pendingInputs: Queue.pauseAll([{ id: 'item-1', text: 'Next step' }], 'queue_promotion_persistence_failed') };
      const toasts = [];
      const coordinator = Scheduler.createCoordinator({
        getSession: () => session, getActiveSession: () => session, getCurrentRun: () => null,
        setQueue: (_id, items) => { session.pendingInputs = Queue.normalizeQueue(items); },
        save: async () => { throw error; }, saveSoon() {},
        toast: (message, status) => toasts.push({ message, status }),
        tr: name => I18n.t(locale, name)
      });
      coordinator.resume();
      for (let index = 0; index < 5; index += 1) await tick();
      assert.deepEqual(toasts, [{ message: I18n.t(locale, key), status: 'warning' }], `${locale} ${error.message}`);
      assert.notEqual(toasts[0].message, error.message);
      assert.equal(session.pendingInputs[0].status, 'paused', 'the queue stays paused');
    }
  }
  for (const key of ['queuedInputResumeFailed', 'queuedInputResumeSessionDeleted']) {
    assert.ok(I18n.MESSAGES.en[key] && !CJK.test(I18n.MESSAGES.en[key]), key);
    assert.ok(CJK.test(I18n.MESSAGES.zh[key] || ''), key);
  }
});

// ---------------------------------------------------------------------------
// A6: the popup row uses the read-only update view fields.

async function popupUpdateRow(view, language = 'en-US') {
  let row = null;
  const elements = new Map();
  const make = (tag, id = '') => ({
    tagName: String(tag).toUpperCase(), id, dataset: {}, style: {}, attributes: {}, children: [], hidden: false,
    textContent: '', title: '', checked: false, disabled: false, value: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
    removeAttribute(name) { delete this.attributes[name]; },
    addEventListener() {}, removeEventListener() {},
    append(...nodes) { this.children.push(...nodes); }, prepend() {}, after() {}, before() {},
    remove() { if (this === row) row = null; },
    replaceChildren(...nodes) { this.children = nodes; }, querySelector: () => null, querySelectorAll: () => [], focus() {},
    insertAdjacentElement(_position, node) { if ('popupUpdate' in node.dataset) row = node; }
  });
  const document = {
    currentScript: null, readyState: 'complete',
    documentElement: make('html'), body: make('body'), head: make('head'),
    createElement: tag => make(tag),
    getElementById: id => { if (!elements.has(id)) elements.set(id, make('div', id)); return elements.get(id); },
    querySelector: selector => selector === '[data-popup-update]' ? row : null,
    querySelectorAll: () => [], addEventListener() {}
  };
  const chrome = {
    runtime: { id: 'extension-id', getURL: value => `chrome-extension://extension-id/${value}`,
      getManifest: () => ({ version: '2.8.5', background: { service_worker: 'bootstrap/background.js' } }),
      sendMessage: async message => message?.type === 'codex-overleaf/consent-update-get-state'
        ? { ok: true, result: view } : { ok: false } },
    i18n: { getUILanguage: () => language },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
    tabs: { query: async () => [], sendMessage: async () => { throw new Error('No receiver.'); } }
  };
  vm.runInNewContext(read('extension/src/popup.js'), {
    window: { document }, document, chrome, navigator: {}, console, URL, setTimeout, clearTimeout,
    fetch: async () => ({ ok: false, json: async () => ({}) })
  });
  for (let index = 0; index < 10; index += 1) await tick();
  assert.ok(row, 'the update row is shown');
  const [heading, ...lines] = row.children;
  return { title: heading.children[0].textContent, lines: lines.map(line => line.textContent), lang: document.documentElement.lang };
}

const popupView = state => ({ showPanel: true, actions: {}, state: { currentVersion: '2.8.4', latestVersion: '2.8.5', ...state } });

test('the popup names the restored and the left version during and after a rollback', async () => {
  const fields = { fromVersion: '2.8.5', restoreVersion: '2.8.4' };
  const rolling = await popupUpdateRow(popupView({ state: 'rolling_back', ...fields }));
  assert.equal(rolling.title, 'Restoring v2.8.4');
  assert.match(rolling.lines[0], /^Leaving v2\.8\.5 and returning to the previous version\./);
  const restored = await popupUpdateRow(popupView({ state: 'rolled_back', code: 'update_user_rollback', ...fields }));
  assert.equal(restored.title, 'Restored v2.8.4');
  assert.match(restored.lines[0], /v2\.8\.5/);
  const chinese = await popupUpdateRow(popupView({ state: 'rolled_back', code: 'update_rolled_back', ...fields }), 'zh-CN');
  assert.equal(chinese.lang, 'zh-CN');
  assert.equal(chinese.title, '已恢复到 v2.8.4');
  assert.match(chinese.lines[0], /v2\.8\.5/);

  const plain = await popupUpdateRow(popupView({ state: 'rolling_back' }));
  assert.equal(plain.title, 'Restoring previous version');
  assert.match(plain.lines[0], /^Returning to the previous version\./);
});

test('the popup says where a committed update came from', async () => {
  const committed = await popupUpdateRow(popupView({ state: 'committed', latestVersion: '2.8.5', fromVersion: '2.8.4' }));
  assert.equal(committed.title, 'Updated to v2.8.5');
  assert.equal(committed.lines[0], 'Updated from v2.8.4. Sessions and settings were kept.');
  const plain = await popupUpdateRow(popupView({ state: 'committed', latestVersion: '2.8.5' }));
  assert.equal(plain.lines[0], 'Sessions and settings were kept.');
});

test('the popup localizes structured reload blockers instead of the English coordinator message', async () => {
  const blocked = { code: 'update_reload_required', message: 'Reload is waiting for Overleaf to be saved and idle (unsaved, busy).',
    blocker: 'unsaved', blockers: ['unsaved', 'busy', 'unsaved'] };
  for (const state of ['reload_required', 'reload_tabs_required']) {
    const english = await popupUpdateRow(popupView({ state, ...blocked }));
    assert.equal(english.lines[0], 'Overleaf has not confirmed that this document is saved. The extension or Native Host is still busy.', state);
    const chinese = await popupUpdateRow(popupView({ state, ...blocked }), 'zh-CN');
    assert.ok(CJK.test(chinese.lines[0]), state);
    assert.doesNotMatch(chinese.lines[0], /Reload is waiting/, state);
  }
  const ready = await popupUpdateRow(popupView({ state: 'reload_required', code: 'update_reload_required', message: '' }));
  assert.match(ready.lines[0], /^Reload the extension when Overleaf is saved and idle/);
});
