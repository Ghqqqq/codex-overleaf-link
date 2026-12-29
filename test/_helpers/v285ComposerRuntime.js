'use strict';

// The real content runtime composed with stubbed panel/service modules and a
// minimal DOM, driven through the composer callbacks the way the textarea
// drives it in the browser. Adapted from the COMPOSER-B picker harness.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const SessionState = require('../../extension/src/shared/sessionState');
const I18n = require('../../extension/src/shared/i18n');
const PanelIcons = require('../../extension/src/shared/panelIcons');
const RunExecutionSnapshot = require('../../extension/src/shared/runExecutionSnapshot');

const PROJECT_ID = '0123456789abcdef01234567';
const RUNTIME_SOURCE = fs.readFileSync(require.resolve('../../extension/src/content/contentRuntime'), 'utf8');
const composerWindow = {};
vm.runInNewContext(fs.readFileSync(require.resolve('../../extension/src/content/composerPanel'), 'utf8'), { window: composerWindow });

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

// options.writingStyle: a snapshot, null, or an Error the stubbed capture()
// throws. The stub mirrors the real module: unless called with
// { notify: false }, a blocked capture raises the "Message not sent" notice.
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
  const native = { calls: [] };
  const observers = [];
  const styleNotices = [];
  const submits = [];
  let writingStyle = options.writingStyle ?? null;
  native.reply = async payload => {
    native.calls.push(payload);
    if (payload.method !== 'skills.list') return { ok: false };
    if (payload.params?.scope === 'codex-local') return { ok: true, result: { skills: LOCAL_SKILLS } };
    return { ok: true, result: { skills: OVERLEAF_SKILLS } };
  };

  const modules = withInert({
    SessionState, I18n, PanelIcons,
    AgentBrand: require('../../extension/src/shared/agentBrand'),
    ProviderProfiles: require('../../extension/src/shared/providerProfiles'),
    RunInputQueue: require('../../extension/src/shared/runInputQueue'),
    RunExecutionSnapshot,
    RunQueueScheduler: require('../../extension/src/content/runQueueScheduler'),
    SkillCatalog: require('../../extension/src/shared/skillCatalog'),
    GlobalPreferencesController: { create(deps) {
      callbacks.preferences = deps;
      return withInert({ initialize: async () => {}, overlay: value => value, refreshView() {} });
    } },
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
    SessionForkController: { create(deps) { callbacks.fork = deps; return inert; } },
    NativeCompatibilityController: { create: () => withInert({ sendBackgroundNative: payload => native.reply(payload) }) },
    ProjectSettingsCoordinator: { create: () => withInert({
      getSkillLoadingSettings: () => ({ loadCodexLocalSkills: true, loadCodexOverleafSkills: true }),
      isCodexOverleafSkillEnabled: () => true,
      isCodexLocalSkillEnabled: () => true
    }) },
    WritingStyleSettings: { create: () => withInert({
      capture: captureOptions => {
        if (!(writingStyle instanceof Error)) return writingStyle;
        if (captureOptions?.notify !== false) styleNotices.push(writingStyle.message);
        throw writingStyle;
      }
    }) },
    ComposerAttachments: { createComposerAttachmentController: () => withInert({
      hasPendingReads: () => false, getAttachmentsForRun: () => [], getAttachmentByteUsage: () => ({ pending: 0 }), getRevision: () => 0
    }) },
    ContextTray: { createContextTrayController: () => withInert({
      getContextProject: () => ({ files: [] }),
      getContextProjectFiles: files => files,
      getContextFileRank: () => 0,
      getActiveFocusFiles: () => [],
      ensureExactContextFiles: () => null,
      loadContextFiles: async () => {}
    }) },
    SelectionContextView: withInert({ create: () => withInert({ capture: () => null, getRevision: () => 0 }) }),
    MarkdownText: { create: () => withInert({ sanitizeAssistantVisibleText: value => value, sanitizeAssistantVisibleValue: value => value }) },
    PanelRenderer: withInert({ create: () => withInert({ panelEl: panel }) }),
    ComposerPanel: { ...composerWindow.CodexOverleafComposerPanel, create(deps) { callbacks.composer = deps.callbacks; return inert; } },
    RunTimelineView: { create(deps) { callbacks.timeline = deps; return inert; } },
    ActiveTurnControl: { create: () => withInert({ bindBrowserRun: () => new Promise(() => {}), release() {} }) },
    WritebackIntent: withInert({ normalize: value => value || null, normalizeSaveCheck: () => null,
      partitionRetry: () => ({ operations: [], baseFiles: [], withheld: [] }) }),
    // options.modules({ panel, withInert }) may replace modules for one test.
    ...(options.modules?.({ panel, withInert }) || {})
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
  // Record form submissions instead of starting a run.
  form.requestSubmit = () => { submits.push(task.value); };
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
    panel, task, menu, skillChip, styleChip, styleSettings, callbacks, native, observers, styleNotices, submits,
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
    // A keydown with modifiers; records preventDefault and stopPropagation.
    key(key, modifiers = {}) {
      const event = { key, shiftKey: false, metaKey: false, ctrlKey: false, isComposing: false, keyCode: 0,
        ...modifiers, defaultPrevented: false, propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; } };
      callbacks.composer.onTaskKeydown(event);
      return event;
    },
    // Switch the panel language the way a global preference change does.
    setLocale(locale) {
      callbacks.maintenance.setState({ ...harness.getState(), locale });
      callbacks.preferences.applyLocale();
    },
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

module.exports = { bootComposer, settle, PROJECT_ID };
