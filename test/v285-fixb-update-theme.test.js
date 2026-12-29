'use strict';

// v2.8.5 fix-b: the one-time "Updated to vX" notice, the native badge, and the
// "Match Overleaf" theme glue (session state, Settings, selection toolbar, popup).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const SelectionContext = require('../extension/src/shared/selectionContext');
const NativeCompatibilityController = require('../extension/src/content/nativeCompatibilityController');
const SettingsWorkbench = require('../extension/src/content/settingsWorkbench');
const { createDom } = require('./_helpers/v285FixbRuntime');

const ROOT = path.resolve(__dirname, '..');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const LAST_SEEN = 'codex-overleaf-last-seen-version-v1';

// ---------------------------------------------------------------------------
// Update notice

function element(tag) {
  return {
    tag, dataset: {}, style: {}, attributes: {}, children: [], listeners: {}, hidden: false, textContent: '', className: '',
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name]; },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    remove() {}, focus() {}, closest() { return this; }, querySelector: () => null,
    get firstElementChild() { return this.children[0]; }
  };
}

function memoryStorage(initial = {}) {
  return {
    data: { ...initial },
    async get(key) { return { [key]: this.data[key] }; },
    async set(values) { Object.assign(this.data, values); }
  };
}

// A fresh UpdateNotice in its own context; `storage` may be shared between tabs.
function loadNotice({ view = null, storage = memoryStorage() } = {}) {
  const context = {
    document: { createElement: element, documentElement: { lang: 'en' }, activeElement: null, visibilityState: 'visible',
      addEventListener() {}, removeEventListener() {} },
    setTimeout: () => 0, clearTimeout() {}, navigator: {},
    chrome: {
      storage: { local: storage },
      runtime: { id: 'abcdefghijklmnopabcdefghijklmnop', getManifest: () => ({ version: '0.0.1' }),
        onMessage: { addListener: listener => { context.broadcast = listener; } },
        sendMessage: async () => ({ ok: true, result: context.currentView }) }
    }
  };
  context.window = context;
  context.currentView = view;
  for (const name of ['content/moduleRegistryKernel', 'shared/managedUpdateProjection', 'shared/compatibility', 'content/updateNotice']) {
    vm.runInNewContext(read(`extension/src/${name}.js`), context);
  }
  let notice = null;
  const panel = { prepend(node) { notice = node; }, querySelector: () => null };
  context.CodexOverleafUpdateNotice.mount(panel, { getLocale: () => 'en' });
  return {
    storage,
    running: context.CodexOverleafCompatibility.BUILD_TARGET_VERSION,
    state: () => (notice && !notice.hidden ? notice.dataset.state : 'hidden'),
    push(next) { context.currentView = next; context.broadcast({ type: 'codex-overleaf/consent-update-state', view: next }); }
  };
}

const quiet = state => ({ showPanel: false, actions: {}, state });

test('"Updated to vX" never shows before the update coordinator has answered', async () => {
  const tab = loadNotice({ storage: memoryStorage({ [LAST_SEEN]: '1.0.0' }) });
  await tick();
  assert.equal(tab.state(), 'hidden', 'no view yet: the update may still be checked or rolled back');
  // v2.8.5 fix-e S6/E9: the version is claimed only when the notice shows.
  assert.equal(tab.storage.data[LAST_SEEN], '1.0.0', 'nothing is claimed before the notice can show');
  tab.push(quiet({ state: 'idle', currentVersion: tab.running, latestVersion: tab.running, lastCheckedAt: 1 }));
  await tick();
  assert.equal(tab.state(), 'updated');
  assert.equal(tab.storage.data[LAST_SEEN], tab.running, 'the shown notice records the claim');
});

test('"Updated to vX" from a stored previous version waits until the update has settled on this version', async () => {
  const running = loadNotice().running;
  const tab = loadNotice({ storage: memoryStorage({ [LAST_SEEN]: '1.0.0' }),
    view: quiet({ state: 'rolling_back', currentVersion: running, latestVersion: running, lastCheckedAt: 1 }) });
  await tick();
  assert.equal(tab.state(), 'hidden', 'not while rolling back');
  tab.push(quiet({ state: 'failed', recoveryPending: true, currentVersion: running, latestVersion: running, lastCheckedAt: 2 }));
  assert.equal(tab.state(), 'hidden', 'not while recovery is pending');
  tab.push(quiet({ state: 'committed', currentVersion: '1.0.0', latestVersion: '9.9.9', lastCheckedAt: 3 }));
  assert.equal(tab.state(), 'hidden', 'not for a commit that names another version');
  tab.push(quiet({ state: 'committed', currentVersion: running, latestVersion: running, lastCheckedAt: 4 }));
  await tick();
  assert.equal(tab.state(), 'updated');
});

test('two tabs that both read the old version show "Updated to vX" once: only the surviving claim shows', async () => {
  // Both tabs read the stored version before either writes, and both writes
  // land before either re-read, like two content scripts starting together.
  const shared = memoryStorage({ [LAST_SEEN]: '1.0.0' });
  let reads = 0, release;
  const bothRead = new Promise(resolve => { release = resolve; });
  const storage = {
    data: shared.data,
    async get(key) {
      if (key === LAST_SEEN && reads < 2) {
        reads += 1;
        if (reads === 2) release();
        await bothRead;
      }
      return shared.get(key);
    },
    set: values => shared.set(values)
  };
  const settled = () => quiet({ state: 'idle', currentVersion: '1.0.0', latestVersion: '1.0.0', lastCheckedAt: 1 });
  const first = loadNotice({ storage, view: settled() });
  const second = loadNotice({ storage, view: settled() });
  for (let i = 0; i < 6; i += 1) await tick();
  const shown = [first.state(), second.state()].filter(state => state === 'updated');
  assert.equal(shown.length, 1, `exactly one tab shows the notice, got ${JSON.stringify([first.state(), second.state()])}`);
  assert.equal(storage.data[LAST_SEEN], first.running);
});

// ---------------------------------------------------------------------------
// Native badge

function badgeHarness(compatibility, { channelThrows = false } = {}) {
  const badges = [], health = [];
  const controller = NativeCompatibilityController.create({
    compatibility: { evaluateNativeCompatibility: () => compatibility, isNativeMethodAllowed: () => true, buildBridgePingParams: () => ({}) },
    nativeChannel: {
      sendBackgroundNative: async () => { if (channelThrows) throw new Error('Extension context invalidated.'); return { ok: true }; },
      sendNative: async () => ({ ok: true })
    },
    getExtensionCompatibilityMetadata: () => ({ version: '2.8.5' }),
    fallbackNativeCompatibility: () => ({ status: 'native_missing', classification: 'incompatible', native: { version: '2.8.5' } }),
    getNativeCompatibilityClassification: value => value.classification,
    getPanelRendererInstance: () => ({ headerEl: {} }),
    setBadge: (_header, badge) => badges.push(badge),
    setDiagnosticsHealth: value => health.push(value),
    localStorage: { getItem: () => 'true', setItem() {} },
    tr: (key, params) => I18n.t('en', key, params),
    tx: english => english
  });
  return { controller, badges, health };
}

test('the native badge names each problem, and only an optional update is not a failure', async () => {
  const cases = [
    [{ status: 'native_missing', classification: 'incompatible',
      native: { ok: false, error: { message: 'Specified native messaging host not found.' } } }, 'nativeBadgeMissing', 'fail'],
    [{ status: 'native_missing', classification: 'incompatible',
      native: { ok: false, error: { code: 'native_request_timeout', message: 'The local service did not respond.' } } }, 'nativeBadgeNotResponding', 'fail'],
    [{ status: 'native_too_old', classification: 'incompatible', native: { version: '1.0.0' } }, 'nativeBadgeIncompatible', 'fail'],
    [{ status: 'protocol_unsupported', classification: 'incompatible', native: { version: '2.8.5' } }, 'nativeBadgeIncompatible', 'fail'],
    [{ status: 'native_unhealthy', classification: 'incompatible', native: { version: '2.8.5' } }, 'nativeBadgeUnhealthy', 'fail'],
    [{ status: 'ok', classification: 'update-available', native: { version: '2.8.4' } }, 'nativeBadgeUpdateAvailable', 'warn']
  ];
  for (const [compatibility, key, tone] of cases) {
    const { controller, badges, health } = badgeHarness(compatibility);
    await controller.refreshBadge();
    const [badge] = badges;
    assert.equal(badge.tooltip, I18n.t('en', key), compatibility.status);
    assert.equal(badge.tone, tone, compatibility.status);
    assert.deepEqual(health, [tone], compatibility.status);
  }
  const { controller, badges } = badgeHarness(null, { channelThrows: true });
  await controller.refreshBadge();
  assert.equal(badges[0].tooltip, I18n.t('en', 'nativeBadgeNotResponding'));
  assert.equal(badges[0].tone, 'fail');
  const keys = ['nativeBadgeMissing', 'nativeBadgeNotResponding', 'nativeBadgeIncompatible', 'nativeBadgeUnhealthy', 'nativeBadgeUpdateAvailable'];
  for (const key of keys) {
    assert.notEqual(I18n.t('en', key), key);
    assert.match(I18n.t('zh', key), /[\u4e00-\u9fff]/);
    assert.equal(new Set(keys.map(other => I18n.t('en', other))).size, keys.length, 'each status reads differently');
  }
});

test('a failing badge draws in the failure colour in both themes and names itself', () => {
  let button;
  const actions = { querySelector: () => null, prepend(node) { button = node; } };
  const context = { document: { createElement: element } };
  context.window = context;
  context.CodexOverleafPanelIcons = require('../extension/src/shared/panelIcons');
  vm.runInNewContext(read('extension/src/content/panelRenderer.js'), context);
  context.CodexOverleafPanelRenderer.setBadge({ querySelector: () => actions },
    { type: 'update', tone: 'fail', tooltip: I18n.t('en', 'nativeBadgeMissing') });
  assert.equal(button.dataset.tone, 'fail');
  assert.equal(button.getAttribute('aria-label') || button.title, I18n.t('en', 'nativeBadgeMissing'));
  const css = read('extension/styles/panel.css');
  assert.match(css, /\[data-tone="fail"\][^{]*\{[^}]*var\(--tl-fail\)/);
  const lightBlock = /#codex-overleaf-panel\[data-theme="light"\]\s*\{[^}]*\}/.exec(css)?.[0] || '';
  assert.match(lightBlock, /--tl-fail:/, 'the light theme defines the failure colour');
  assert.match(css, /--tl-fail:[^;]+;/, 'the dark baseline defines the failure colour');
});

// ---------------------------------------------------------------------------
// Match Overleaf glue

test('session state and stored preferences keep "Match Overleaf"', () => {
  for (const theme of ['overleaf', 'auto', 'light', 'dark']) {
    assert.equal(State.normalizePanelState({ theme }).theme, theme);
    assert.equal(State.prepareStateForStorage(State.normalizePanelState({ theme })).theme, theme);
    assert.equal(Db.extractLightweightPrefs({ theme }, 'project').theme, theme);
  }
  assert.equal(State.normalizePanelState({ theme: 'sepia' }).theme, 'dark');
});

test('Settings lists "Match Overleaf" itself and previews the editor theme', () => {
  assert.match(read('extension/src/content/settingsPanel.js'),
    /<option value="overleaf" data-i18n="themeOverleaf">Match Overleaf<\/option>/);
  assert.doesNotMatch(read('extension/src/content/contentRuntime.js'), /ensureOverleafThemeChoice\?\.\(/,
    'no option is injected after mounting');
  const { document } = createDom();
  const panel = document.createElement('div');
  panel.id = 'codex-overleaf-panel';
  const slot = document.createElement('div');
  panel.append(slot);
  document.body.append(panel);
  const settings = document.createElement('div');
  settings.dataset.projectSettingsPanel = '';
  const label = document.createElement('label');
  const select = document.createElement('select');
  select.dataset.themeSelect = '';
  select.value = 'overleaf';
  label.append(select);
  settings.append(label);
  slot.append(settings);
  const previews = [];
  const workbench = SettingsWorkbench.mount({ container: slot, i18n: { tr: key => key }, getProjectName: () => 'Paper',
    callbacks: { resolveThemePreview: preference => { previews.push(preference); return 'light'; } } });
  panel.dataset.view = 'settings';
  workbench.show();
  const choices = slot.querySelectorAll('[data-theme-choice]').map(choice => choice.dataset.themeChoice);
  assert.deepEqual(choices, ['light', 'dark', 'auto', 'overleaf']);
  const overleaf = slot.querySelector('[data-theme-choice="overleaf"]');
  assert.equal(overleaf.getAttribute('aria-checked'), 'true');
  assert.equal(overleaf.querySelector('[data-preview-theme]').dataset.previewTheme, 'light');
  assert.ok(previews.includes('overleaf'));
  assert.equal(overleaf.querySelector('.codex-wb-theme-caption').textContent, 'themeOverleaf');
});

// The floating selection toolbar, as in contentRuntime: getState().theme and the panel.
function selectionToolbar({ theme, panelTheme, systemDark }) {
  const listeners = new Map();
  const make = tag => {
    const node = {
      tagName: tag.toUpperCase(), nodeType: 1, children: [], parentElement: null, dataset: {}, attributes: {}, hidden: false,
      className: '', textContent: '', isConnected: true,
      style: { props: {}, setProperty(name, value) { this.props[name] = value; } },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
      addEventListener() {}, remove() {},
      append(...nodes) { for (const child of nodes) { child.parentElement = node; node.children.push(child); } },
      contains(other) { for (let cur = other; cur; cur = cur.parentElement) if (cur === node) return true; return false; },
      closest(selector) {
        for (let cur = node; cur; cur = cur.parentElement) {
          if (selector === '.cm-editor' && String(cur.className).split(' ').includes('cm-editor')) return cur;
          if (selector === '#codex-overleaf-panel' && cur.id === 'codex-overleaf-panel') return cur;
        }
        return null;
      },
      matches: () => false,
      querySelector(selector) {
        const action = /data-selection-action="(\w+)"/.exec(selector)?.[1];
        return node.children.find(child => child.dataset.selectionAction === action) || null;
      },
      getBoundingClientRect: () => ({ width: 200, height: 30 })
    };
    return node;
  };
  const document = {
    hidden: false, activeElement: null, body: make('body'),
    createElement: make,
    addEventListener(type, listener) { listeners.set(type, listener); },
    dispatchEvent() {}
  };
  const window = {
    innerWidth: 1200, innerHeight: 800, addEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '', fontFamily: '' }),
    matchMedia: () => ({ matches: systemDark })
  };
  const factories = {};
  vm.runInNewContext(read('extension/src/content/selectionContextView.js'), {
    window, document, Event: class { constructor(type) { this.type = type; } }, AbortController, setTimeout, clearTimeout,
    globalThis: { CodexOverleafModuleRegistry: { define: (name, _deps, factory) => { factories[name] = factory; } } }
  });
  const View = factories.SelectionContextView(SelectionContext);
  const panel = make('aside');
  panel.id = 'codex-overleaf-panel';
  panel.setAttribute('data-theme', panelTheme);
  const editor = make('div');
  editor.className = 'cm-editor';
  const line = make('div');
  editor.append(line);
  const projectId = '0123456789abcdef01234567';
  const selection = { projectId, path: 'main.tex', from: 10, to: 20, text: 'Some words', lineStart: 3, lineEnd: 3,
    documentHash: 'b'.repeat(64), capturedAt: '2026-12-29T00:00:00.000Z' };
  const view = View.create({
    getPanel: () => panel, getState: () => ({ theme, activeSessionId: 's' }), getProjectId: () => projectId,
    setSelection() {}, tx: english => english, toast() {},
    callPageBridge: async () => ({ ok: true, selection, anchor: { left: 100, right: 200, top: 300, bottom: 320 } })
  });
  view.start();
  return {
    async select() {
      document.activeElement = line;
      listeners.get('selectionchange')();
      await new Promise(resolve => setTimeout(resolve, 120));
      await tick();
      return document.body.children.find(child => child.attributes['data-codex-selection-actions'] !== undefined);
    },
    view
  };
}

test('with "Match Overleaf" the selection toolbar follows the theme the panel shows, not the system', async () => {
  const light = selectionToolbar({ theme: 'overleaf', panelTheme: 'light', systemDark: true });
  const toolbar = await light.select();
  assert.ok(toolbar && !toolbar.hidden, 'the toolbar is shown for the selection');
  assert.equal(toolbar.style.props['--tl-surface-0'], '#ffffff');
  light.view.destroy();
  const dark = selectionToolbar({ theme: 'overleaf', panelTheme: 'dark', systemDark: false });
  assert.equal((await dark.select()).style.props['--tl-surface-0'], '#26282b');
  dark.view.destroy();
});

// ---------------------------------------------------------------------------
// Popup

async function openPopup({ stored = {}, uiLanguage = 'en-US' } = {}) {
  const elements = new Map();
  const make = (tag, id = '') => ({
    tagName: String(tag).toUpperCase(), id, dataset: {}, style: {}, attributes: {}, children: [], hidden: false,
    textContent: '', title: '', checked: false, disabled: false, value: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
    removeAttribute(name) { delete this.attributes[name]; },
    addEventListener() {}, removeEventListener() {},
    append(...nodes) { this.children.push(...nodes); }, prepend() {}, after() {}, before() {}, remove() {},
    replaceChildren(...nodes) { this.children = nodes; }, querySelector: () => null, querySelectorAll: () => [], focus() {}
  });
  const document = {
    currentScript: null,
    documentElement: make('html'), body: make('body'), head: make('head'),
    createElement: tag => make(tag),
    getElementById: id => { if (!elements.has(id)) elements.set(id, make('div', id)); return elements.get(id); },
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {}
  };
  const storage = memoryStorage(stored);
  const chrome = {
    runtime: { id: 'extension-id', getURL: value => `chrome-extension://extension-id/${value}`,
      getManifest: () => ({ version: '2.8.5', background: { service_worker: 'src/background.js' } }),
      sendMessage: async () => ({ ok: false }) },
    i18n: { getUILanguage: () => uiLanguage },
    storage: { local: { get: async keys => Object.fromEntries(keys.filter(key => key in storage.data).map(key => [key, storage.data[key]])) },
      onChanged: { addListener() {} } },
    tabs: { query: async () => [{ id: 3 }], sendMessage: async () => { throw new Error('No receiver.'); } }
  };
  vm.runInNewContext(read('extension/src/popup.js'), {
    window: { document }, document, chrome, navigator: {}, console, URL, setTimeout, clearTimeout,
    fetch: async () => ({ ok: false, json: async () => ({}) })
  });
  for (let i = 0; i < 10; i += 1) await tick();
  return document.documentElement;
}

test('a brand-new profile opens the popup in the browser language; stored choices are kept', async () => {
  const fresh = await openPopup({ uiLanguage: 'zh-CN' });
  assert.equal(fresh.lang, 'zh-CN');
  assert.equal(fresh.dataset.popupTheme, 'auto', 'a new profile matches Overleaf, which the popup shows as the system theme');
  assert.equal((await openPopup({ uiLanguage: 'en-GB' })).lang, 'en');
  const legacy = await openPopup({ uiLanguage: 'zh-CN', stored: { codexOverleafPrefs: { locale: 'en', theme: 'light' } } });
  assert.equal(legacy.lang, 'en', 'an existing legacy choice is never reseeded');
  assert.equal(legacy.dataset.popupTheme, 'light');
  const global = await openPopup({ uiLanguage: 'en-US', stored: { codexOverleafGlobalPrefsV1: { values: { locale: 'zh', theme: 'dark' } } } });
  assert.equal(global.lang, 'zh-CN');
  assert.equal(global.dataset.popupTheme, 'dark');
});
