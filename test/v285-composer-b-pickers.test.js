'use strict';

// Composer pickers (v2.8.5 COMPOSER-B): the real content runtime is composed
// with stubbed panel/service modules and a minimal DOM, then driven through
// the composer callbacks the way the textarea drives it in the browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SessionState = require('../extension/src/shared/sessionState');
const I18n = require('../extension/src/shared/i18n');
const PanelIcons = require('../extension/src/shared/panelIcons');
const SelectionContext = require('../extension/src/shared/selectionContext');
const RunExecutionSnapshot = require('../extension/src/shared/runExecutionSnapshot');

const PROJECT_ID = '0123456789abcdef01234567';
const RUNTIME_SOURCE = fs.readFileSync(require.resolve('../extension/src/content/contentRuntime'), 'utf8');
// The runtime calls the real composer decision helpers (routeSubmit, resolveSendControls, …).
const composerWindow = {};
vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/composerPanel'), 'utf8'), { window: composerWindow });

const inert = new Proxy(function inertValue() {}, {
  get(_target, key) {
    if (key === 'then') return undefined;
    if (key === Symbol.toPrimitive) return () => '';
    if (key === Symbol.iterator) return function* empty() {};
    return inert;
  },
  apply: () => inert,
  construct: () => inert
});
const withInert = value => new Proxy(value, { get: (target, key) => (key in target ? target[key] : inert) });

class FakeElement {
  constructor(document, tag) {
    this.ownerDocument = document;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = { setProperty() {}, removeProperty() {} };
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.title = '';
    this.className = '';
    this.id = '';
    this.text = '';
    this.html = '';
    this.scrollTop = 0;
    this.clientHeight = 0;
  }
  get isConnected() { return true; }
  get options() { return this.children.filter(child => child.tagName === 'OPTION'); }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.text = String(value ?? ''); this.children.forEach(child => { child.parentElement = null; }); this.children = []; }
  get innerHTML() { return this.html + this.children.map(child => child.innerHTML).join(''); }
  set innerHTML(value) { this.textContent = ''; this.html = String(value ?? ''); }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      if (typeof node === 'string') { this.text += node; continue; }
      node.parentElement?.removeChild(node);
      node.parentElement = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) { this.textContent = ''; this.html = ''; this.append(...nodes); }
  removeChild(node) { this.children = this.children.filter(child => child !== node); node.parentElement = null; }
  remove() { this.parentElement?.removeChild(this); }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith('data-')) this.dataset[toDatasetKey(name)] = String(value);
  }
  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name.startsWith('data-')) return this.dataset[toDatasetKey(name)] ?? null;
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  hasAttribute(name) { return this.getAttribute(name) !== null; }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name.startsWith('data-')) delete this.dataset[toDatasetKey(name)];
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  removeEventListener() {}
  dispatchEvent(event) { for (const listener of this.listeners.get(event.type) || []) listener(event); }
  click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {} }); }
  focus() { this.ownerDocument.activeElement = this; }
  getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  matches(selector) { return selector.split(',').some(part => matchesCompound(this, part.trim())); }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = node => node.children.forEach(child => { if (child.matches(selector)) found.push(child); walk(child); });
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function toDatasetKey(name) {
  return name.slice(5).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
}

// Supports the selectors these components use: tag, .class and [attr] / [attr="value"] compounds.
function matchesCompound(element, selector) {
  const parts = selector.match(/\[[^\]]+\]|\.[\w-]+|^[a-z]+/gi) || [];
  if (!parts.length || parts.join('') !== selector) return false;
  return parts.every(part => {
    if (part.startsWith('.')) return element.className.split(/\s+/).includes(part.slice(1));
    if (part.startsWith('[')) {
      const [, name, expected] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part) || [];
      const actual = name ? element.getAttribute(name) : null;
      return actual !== null && (expected === undefined || actual === expected);
    }
    return element.tagName.toLowerCase() === part.toLowerCase();
  });
}

function createDocument() {
  const document = {
    activeElement: null,
    createElement: tag => new FakeElement(document, tag),
    createElementNS: (_namespace, tag) => new FakeElement(document, tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {}
  };
  document.documentElement = new FakeElement(document, 'html');
  document.body = new FakeElement(document, 'body');
  return document;
}

function element(document, tag, attributes = {}, props = {}) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return Object.assign(node, props);
}

async function settle(rounds = 20) {
  for (let index = 0; index < rounds; index += 1) await new Promise(resolve => setImmediate(resolve));
}

const OVERLEAF_SKILLS = [{ id: 'reviewer-response', title: 'Reviewer response' }, { id: 'annotated-rewrite', title: 'Annotated rewrite' }];
const LOCAL_SKILLS = [{ id: 'paper-polish', title: 'Paper polish' }];

async function bootComposer(options = {}) {
  const document = createDocument();
  const panel = element(document, 'div', { id: 'codex-overleaf-panel' });
  const form = element(document, 'form', { 'data-composer-form': '' });
  const skillChip = element(document, 'div', { 'data-composer-skill-context': '' }, { hidden: true });
  skillChip.append(element(document, 'span', { 'data-composer-skill-label': '' }), element(document, 'button', { 'data-composer-skill-clear': '' }));
  const styleChip = element(document, 'button', { 'data-composer-writing-style': '' }, { hidden: true });
  const task = element(document, 'textarea', { 'data-task': '' });
  const menu = element(document, 'div', { 'data-slash-menu': '' }, { hidden: true });
  const styleSettings = element(document, 'div', { 'data-writing-style-settings': '' });
  const toasts = element(document, 'div', { 'data-toast-region': '' });
  form.append(skillChip, styleChip, task, element(document, 'button', { 'data-run': '' }), menu);
  panel.append(form, toasts, styleSettings);
  for (const name of ['data-model', 'data-reasoning', 'data-speed', 'data-mode', 'data-require-reviewing',
    'data-auto-recompile', 'data-new-session', 'data-diagnostics-snapshot', 'data-log', 'data-pending-inputs']) {
    panel.append(element(document, 'div', { [name]: '' }));
  }

  const callbacks = {};
  const settings = { opened: 0, revealed: [] };
  const tray = { files: options.files || [], focusFiles: options.focusFiles || [], loads: [], exactRequests: 0 };
  const native = { calls: [], gate: null };
  const observers = [];
  let writingStyle = options.writingStyle ?? null;
  native.reply = async payload => {
    native.calls.push(payload);
    if (payload.method !== 'skills.list') return { ok: false };
    if (payload.params?.scope === 'codex-local') return { ok: true, result: { skills: LOCAL_SKILLS } };
    if (native.gate) await native.gate;
    return { ok: true, result: { skills: OVERLEAF_SKILLS } };
  };

  const modules = withInert({
    SessionState, I18n, PanelIcons,
    AgentBrand: require('../extension/src/shared/agentBrand'),
    ProviderProfiles: require('../extension/src/shared/providerProfiles'),
    RunInputQueue: require('../extension/src/shared/runInputQueue'),
    RunExecutionSnapshot,
    RunQueueScheduler: require('../extension/src/content/runQueueScheduler'),
    SkillCatalog: require('../extension/src/shared/skillCatalog'),
    GlobalPreferencesController: { create: () => withInert({ initialize: async () => {}, overlay: value => value, refreshView() {} }) },
    ScopedPersistenceCoordinator: { createController: () => null },
    StorageMigration: withInert({ runMigrationIfNeeded: async () => ({ prefs: { locale: options.locale || 'en' },
      sessions: [{ id: 's', runs: [], pendingInputs: [] }], activeSessionId: 's' }) }),
    RunReviewController: { create: () => withInert({ recoverInterruptedUndoStatuses: async () => {} }) },
    UpdateIdle: { create: () => withInert({ isApplying: () => false }) },
    PanelMaintenance: { create(deps) { callbacks.maintenance = deps; return withInert({ isClearingHistory: () => false }); } },
    SessionManager: { create(deps) {
      callbacks.sessions = deps;
      const findSessionById = id => deps.getState()?.sessions.find(session => session.id === id) || null;
      return withInert({
        isTransitioning: () => false,
        findSessionById,
        updateSessionById(id, patch = {}) {
          const session = findSessionById(id);
          if (session) deps.setState(SessionState.normalizePanelState({ ...deps.getState(),
            sessions: deps.getState().sessions.map(item => (item.id === id ? { ...session, ...patch } : item)) }));
        }
      });
    } },
    NativeCompatibilityController: { create: () => withInert({ sendBackgroundNative: payload => native.reply(payload) }) },
    ProjectSettingsCoordinator: { create: () => withInert({
      getSkillLoadingSettings: () => ({ loadCodexLocalSkills: true, loadCodexOverleafSkills: true }),
      isCodexOverleafSkillEnabled: () => true,
      isCodexLocalSkillEnabled: () => true,
      openCustomInstructionsSettings: () => { settings.opened += 1; }
    }) },
    SettingsPanel: { create: () => withInert({ revealGroup: key => { settings.revealed.push(key); return null; } }) },
    WritingStyleSettings: { create: () => withInert({
      capture: () => { if (writingStyle instanceof Error) throw writingStyle; return writingStyle; }
    }) },
    ComposerAttachments: { createComposerAttachmentController: () => withInert({
      hasPendingReads: () => false, getAttachmentsForRun: () => [], getAttachmentByteUsage: () => ({ pending: 0 }), getRevision: () => 0
    }) },
    ContextTray: { createContextTrayController: () => withInert({
      getContextProject: () => ({ files: tray.files }),
      getContextProjectFiles: files => files,
      getContextFileRank: () => 0,
      getActiveFocusFiles: () => tray.focusFiles.slice(),
      selectFocusFile: filePath => { tray.focusFiles.push(filePath); },
      ensureExactContextFiles: () => { tray.exactRequests += 1; return null; },
      loadContextFiles: async loadOptions => {
        tray.loads.push(loadOptions);
        tray.files = options.filesAfterLoad || tray.files;
      }
    }) },
    SelectionContextView: withInert({ create: () => withInert({ capture: () => null, getRevision: () => 0 }) }),
    MarkdownText: { create: () => withInert({ sanitizeAssistantVisibleText: value => value, sanitizeAssistantVisibleValue: value => value }) },
    PanelRenderer: withInert({ create: () => withInert({ panelEl: panel }) }),
    ComposerPanel: { ...composerWindow.CodexOverleafComposerPanel, create(deps) { callbacks.composer = deps.callbacks; return inert; } },
    // Entering a running state uses the retry owner, parked on its turn binding.
    RunTimelineView: { create(deps) { callbacks.timeline = deps; return inert; } },
    ActiveTurnControl: { create: () => withInert({ bindBrowserRun: () => new Promise(() => {}), release() {} }) },
    WritebackIntent: withInert({ normalize: value => value || null, normalizeSaveCheck: () => null,
      partitionRetry: () => ({ operations: [], baseFiles: [], withheld: [] }) })
  });

  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.target = null; }
  }
  const window = {
    document,
    location: { pathname: '/project/' + PROJECT_ID, href: 'https://www.overleaf.com/project/' + PROJECT_ID },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {}, removeEventListener() {},
    setTimeout: () => 1, clearTimeout() {},
    CodexOverleafModuleRegistry: { resolve: () => inert }
  };
  form.requestSubmit = () => callbacks.composer.onSubmit();
  vm.runInNewContext(RUNTIME_SOURCE, {
    window, document,
    chrome: { runtime: { id: 'fixture', getManifest: () => ({}), onMessage: { addListener() {} } },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } } },
    crypto: require('node:crypto').webcrypto, navigator: {}, Blob, URL, TextEncoder, AbortController,
    Event: class Event { constructor(type) { this.type = type; } },
    MutationObserver: FakeMutationObserver,
    setTimeout: () => 1, clearTimeout() {}, console, Intl
  }, { filename: 'contentRuntime.js' });
  window.CodexOverleafContentRuntime.init({ modules });
  await settle();
  assert.ok(callbacks.composer, 'the composer is mounted');

  const harness = {
    task, menu, skillChip, styleChip, styleSettings, callbacks, native, tray, settings, observers,
    getState: () => callbacks.sessions.getState(),
    setWritingStyle(value) { writingStyle = value; },
    async type(value, caret = value.length) {
      task.value = value;
      task.selectionStart = caret;
      task.selectionEnd = caret;
      task.focus();
      callbacks.composer.onTaskInput({});
      await settle();
    },
    key(key) {
      const event = { key, shiftKey: false, isComposing: false, keyCode: 0, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; } };
      callbacks.composer.onTaskKeydown(event);
      return event;
    },
    options: () => menu.querySelectorAll('[data-slash-command]'),
    optionIds: () => harness.options().map(option => option.dataset.slashCommand),
    active: () => menu.querySelector('[data-slash-command][data-active="true"]'),
    startRun() {
      const state = harness.getState();
      callbacks.maintenance.setState({ ...state, sessions: state.sessions.map(session => ({ ...session,
        runs: [{ id: 'r1', status: 'failed', retryWriteback: { projectId: PROJECT_ID, accountScopeId: null,
          sessionId: session.id, runId: 'r1', operations: [] } }] })) });
      callbacks.timeline.retryWriteback('r1');
      assert.equal(callbacks.composer.isRunning(), true, 'a task is running');
    }
  };
  return harness;
}

test('a skills refresh keeps the highlighted slash entry, and Enter runs only that entry', async () => {
  const composer = await bootComposer();
  let release;
  composer.native.gate = new Promise(resolve => { release = resolve; });
  await composer.type('/');
  assert.equal(composer.menu.hidden, false);
  assert.equal(composer.optionIds()[0], 'compact');
  assert.equal(composer.task.getAttribute('aria-activedescendant'), composer.active().id);

  // Walk down to the local skill, then let the slash refresh land and re-render the list above it.
  while (composer.active().dataset.slashCommand !== 'local-skill:paper-polish') composer.key('ArrowDown');
  const before = composer.optionIds().indexOf('local-skill:paper-polish');
  release();
  await settle();
  assert.ok(composer.optionIds().indexOf('local-skill:paper-polish') > before, 'the refresh inserted entries above');
  assert.equal(composer.active().dataset.slashCommand, 'local-skill:paper-polish');
  assert.equal(composer.options().filter(option => option.dataset.active === 'true').length, 1);
  assert.equal(composer.task.getAttribute('aria-activedescendant'), composer.active().id);
  assert.equal(composer.active().getAttribute('role'), 'option');
  assert.equal(composer.active().getAttribute('aria-selected'), 'true');

  const enter = composer.key('Enter');
  assert.equal(enter.defaultPrevented, true);
  assert.equal(composer.menu.hidden, true);
  assert.equal(composer.task.getAttribute('aria-activedescendant'), null);
  assert.equal(composer.skillChip.hidden, false, 'the highlighted skill was chosen');
  assert.equal(composer.skillChip.querySelector('[data-composer-skill-label]').textContent, 'Paper polish');
  assert.equal(composer.getState().sessions[0].runs.length, 0, 'no /compact run started');
});

test('during a run, @ opens the cached file list and / offers skills only', async () => {
  const composer = await bootComposer({ files: [], filesAfterLoad: [{ path: 'main.tex' }, { path: 'sections/intro.tex' }] });
  composer.startRun();

  await composer.type('Check @');
  assert.deepEqual(JSON.parse(JSON.stringify(composer.tray.loads)), [{ background: true }], 'an empty list refreshes the page tree only');
  assert.equal(composer.menu.hidden, false);
  assert.ok(composer.optionIds().includes('at:main.tex'));
  assert.ok(composer.optionIds().includes('at:sections/intro.tex'));
  composer.key('ArrowDown');
  assert.equal(composer.task.getAttribute('aria-activedescendant'), composer.active().id);
  await composer.type('Check @ma');
  assert.equal(composer.tray.exactRequests, 0, 'no source ZIP download while the task runs');
  composer.key('Enter');
  assert.equal(composer.task.value, 'Check @main.tex ');
  assert.deepEqual(composer.tray.focusFiles, ['main.tex']);

  await composer.type('/');
  assert.equal(composer.menu.hidden, false);
  const ids = composer.optionIds();
  assert.ok(ids.length > 0);
  assert.ok(ids.every(id => id.startsWith('skill:') || id.startsWith('local-skill:')), ids.join(', '));
});

test('/skill followed by text attaches the skill, keeps the text and hides /compact', async () => {
  const composer = await bootComposer();
  await composer.type('/ please answer reviewer 2', 1);
  assert.equal(composer.menu.hidden, false);
  assert.ok(!composer.optionIds().includes('compact'));
  assert.ok(composer.optionIds().includes('install-skill'));

  await composer.type('/rev please answer reviewer 2', 4);
  assert.deepEqual(composer.optionIds(), ['skill:reviewer-response']);
  composer.key('Enter');
  assert.equal(composer.task.value, 'please answer reviewer 2');
  assert.equal(composer.skillChip.hidden, false);
  assert.equal(composer.skillChip.querySelector('[data-composer-skill-label]').textContent, 'Reviewer response');
});

test('a queued follow-up keeps its skill and focus files, and queueing clears the skill chip', async () => {
  const composer = await bootComposer({ focusFiles: ['sections/intro.tex'] });
  composer.startRun();
  await composer.type('/annot');
  composer.key('Enter');
  assert.equal(composer.skillChip.hidden, false);
  await composer.type('Tighten the introduction');
  composer.key('Enter');

  const [item] = composer.getState().sessions[0].pendingInputs;
  assert.equal(item.text, 'Tighten the introduction');
  assert.deepEqual(item.payload.submissionContext.skillInvocation,
    { id: 'annotated-rewrite', title: 'Annotated rewrite', scope: 'codex-overleaf' });
  assert.deepEqual(RunExecutionSnapshot.fromQueuePayload(item).focusFiles, ['sections/intro.tex']);
  assert.equal(composer.task.value, '');
  assert.equal(composer.skillChip.hidden, true, 'the next draft starts without the queued skill');

  await composer.type('And the conclusion');
  composer.key('Enter');
  const second = composer.getState().sessions[0].pendingInputs[1];
  assert.equal(second.payload.submissionContext.skillInvocation, null);
});

test('the composer shows when Write in My Style applies and opens Writing settings', async () => {
  const style = { accountScopeId: 'account', projectId: PROJECT_ID, version: '00000000-0000-4000-8000-000000000000',
    bundleHash: 'a'.repeat(64), label: 'Thesis voice' };
  const composer = await bootComposer({ writingStyle: style });
  assert.equal(composer.styleChip.hidden, false);
  assert.match(composer.styleChip.textContent, /Thesis voice/);
  composer.styleChip.click();
  assert.equal(composer.settings.opened, 1);
  assert.deepEqual(composer.settings.revealed, ['writing-style']);

  // The settings card re-renders after a toggle or reload; the chip follows it.
  const observer = composer.observers.find(entry => entry.target === composer.styleSettings);
  assert.ok(observer, 'the writing settings card is observed');
  composer.setWritingStyle(null);
  observer.callback([]);
  assert.equal(composer.styleChip.hidden, true);
  composer.setWritingStyle(new Error('Writing-style settings are loading.'));
  observer.callback([]);
  assert.equal(composer.styleChip.hidden, true);
});

test('menu and writing-style copy exists in English and Chinese', () => {
  for (const key of ['slashMenuLabel', 'atMenuLabel', 'composerWritingStyleChip', 'composerWritingStyleChipTitle']) {
    const en = I18n.t('en', key);
    const zh = I18n.t('zh', key);
    assert.ok(en && en !== key, key);
    assert.ok(zh && zh !== key && zh !== en, key);
  }
});

function loadSelectionContextView(document) {
  const factories = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/selectionContextView'), 'utf8'), {
    window: {}, document, setTimeout, clearTimeout, globalThis: { CodexOverleafModuleRegistry: { define: (name, _deps, factory) => { factories[name] = factory; } } }
  });
  return factories.SelectionContextView(SelectionContext);
}

function passage(from, text) {
  return { projectId: PROJECT_ID, path: 'main.tex', from, to: from + text.length, text,
    lineStart: 3, lineEnd: 3, documentHash: 'b'.repeat(64), capturedAt: '2026-12-29T00:00:00.000Z' };
}

for (const locale of ['en', 'zh']) {
  test(`replacing a composer selection says so (${locale}) and its remove control is the shared close icon`, async () => {
    const document = createDocument();
    const panel = element(document, 'div');
    const host = element(document, 'div', { 'data-composer-selection': '' });
    panel.append(host, element(document, 'textarea', { 'data-task': '' }));
    const state = { activeSessionId: 's', selectionContext: null };
    const toasts = [];
    const View = loadSelectionContextView(document);
    const view = View.create({
      getPanel: () => panel, getState: () => state, getProjectId: () => PROJECT_ID,
      setSelection: value => { state.selectionContext = value; },
      tx: (en, zh) => (locale === 'zh' ? zh : en),
      toast: (text, options) => toasts.push({ text, options }),
      icons: PanelIcons
    });
    const attach = selection => view.attach('reference', { projectId: PROJECT_ID, sessionId: 's', selection });

    await attach(passage(10, 'First passage'));
    assert.deepEqual(toasts, []);
    const remove = host.querySelector('button');
    assert.equal(remove.innerHTML, PanelIcons.svg('close'));
    assert.ok(remove.getAttribute('aria-label'));

    await attach(passage(10, 'First passage'));
    assert.deepEqual(toasts, [], 'the same passage again replaces nothing');
    await attach(passage(40, 'Second passage'));
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].options.status, 'info');
    assert.equal(toasts[0].options.key, 'selection-replaced');
    assert.ok(toasts[0].text);
    assert.equal(/[\u4e00-\u9fff]/.test(toasts[0].text), locale === 'zh');
    assert.equal(state.selectionContext.from, 40);
  });
}
