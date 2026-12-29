'use strict';

// v2.8.5 POPOVERS: the model popover (section headers, single-tier Speed,
// model service row) and keyboard focus in the model popover and @ context
// tray, plus the Ask-mode state of Track and Auto compile.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const I18n = require('../extension/src/shared/i18n');
const ModelPickerSupport = require('../extension/src/content/modelPickerSupport');
const ContextTray = require('../extension/src/content/contextTray');

// A small DOM: enough tree, focus and selector support for these views.
class FakeElement {
  constructor(doc, tagName = 'div') {
    this.ownerDocument = doc;
    this.tagName = String(tagName).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.dataset = {};
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.title = '';
    this.value = '';
    this.type = '';
    this.checked = false;
    this.style = {};
    this.listeners = new Map();
    this.ownText = '';
    this.classList = {
      contains: name => this.className.split(/\s+/).includes(name),
      add: name => { if (!this.classList.contains(name)) this.className = `${this.className} ${name}`.trim(); },
      remove: name => { this.className = this.className.split(/\s+/).filter(item => item && item !== name).join(' '); }
    };
  }

  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  set textContent(value) {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.ownText = String(value ?? '');
  }
  set innerHTML(_value) { this.textContent = ''; }
  get options() { return this.children.filter(child => child.tagName === 'OPTION'); }
  get selectedIndex() { return this.options.findIndex(option => option.value === this.value); }
  get previousElementSibling() {
    const siblings = this.parentElement?.children || [];
    return siblings[siblings.indexOf(this) - 1] || null;
  }
  get nextElementSibling() {
    const siblings = this.parentElement?.children || [];
    const index = siblings.indexOf(this);
    return index < 0 ? null : siblings[index + 1] || null;
  }

  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === 'string') { this.ownText += node; continue; }
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }
  insertBefore(node, reference) {
    node.remove();
    node.parentElement = this;
    const index = this.children.indexOf(reference);
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }
  contains(node) {
    for (let current = node; current; current = current.parentElement) {
      if (current === this) return true;
    }
    return false;
  }
  focus() { this.ownerDocument.activeElement = this; }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith('data-')) {
      this.dataset[name.slice(5).replace(/-([a-z])/g, (_match, char) => char.toUpperCase())] = String(value);
    }
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  matches(selector) {
    return selector.split(',').map(part => part.trim()).some(part => {
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      const data = /^\[data-([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(part);
      if (data) {
        const key = data[1].replace(/-([a-z])/g, (_match, char) => char.toUpperCase());
        return key in this.dataset && (data[2] === undefined || this.dataset[key] === data[2]);
      }
      return this.tagName.toLowerCase() === part.toLowerCase();
    });
  }
  closest(selector) {
    for (let current = this; current; current = current.parentElement) {
      if (current.matches(selector)) return current;
    }
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = node => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function createDocument() {
  const listeners = new Map();
  const doc = {
    activeElement: null,
    visibilityState: 'visible',
    createElement: tag => new FakeElement(doc, tag),
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    dispatch(type, event) {
      for (const listener of listeners.get(type) || []) listener(event);
    }
  };
  doc.body = doc.createElement('body');
  doc.activeElement = doc.body;
  return doc;
}

function element(doc, tag, attributes = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name === 'class') node.className = value;
    else if (name === 'hidden') node.hidden = Boolean(value);
    else node.setAttribute(name, value);
  }
  node.append(...children);
  return node;
}

function keydown(key) {
  return { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
}

const en = (key, params) => I18n.t('en', key, params);

// The popover markup as ComposerPanel renders it.
function createModelPanel(doc) {
  const modelSelect = element(doc, 'select', { 'data-model': '' });
  const reasoningSelect = element(doc, 'select', { 'data-reasoning': '' });
  const speedSelect = element(doc, 'select', { 'data-speed': '' });
  const toggle = element(doc, 'button', { class: 'codex-model-config-button', 'data-model-config-toggle': '' }, [
    element(doc, 'span', { 'data-speed-indicator': '' }),
    element(doc, 'span', { 'data-model-display': '' }),
    element(doc, 'span', { 'data-reasoning-display': '' })
  ]);
  const popover = element(doc, 'div', { class: 'codex-model-config-popover', 'data-model-config-popover': '', role: 'menu', hidden: true }, [
    element(doc, 'div', { class: 'codex-model-config-section', 'data-reasoning-choice-list': '' }),
    element(doc, 'div', { class: 'codex-model-config-divider' }),
    element(doc, 'div', { class: 'codex-model-config-section', 'data-model-choice-list': '' }),
    element(doc, 'div', { class: 'codex-model-config-divider' }),
    element(doc, 'div', { class: 'codex-model-config-section', 'data-speed-choice-list': '' }),
    element(doc, 'div', { class: 'codex-model-config-inputs', hidden: true }, [modelSelect, reasoningSelect, speedSelect])
  ]);
  const panel = element(doc, 'div', {}, [element(doc, 'div', { 'data-model-config': '' }, [toggle, popover])]);
  return { panel, toggle, popover, modelSelect, speedSelect };
}

function createPicker({ providerId = 'builtin', response, getProviderName, openProviderSettings } = {}) {
  const doc = createDocument();
  const dom = createModelPanel(doc);
  const state = { providerId, model: '', reasoningEffort: '', speedTier: 'standard' };
  const sandbox = { window: {}, document: doc, setTimeout, clearTimeout, queueMicrotask };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '../extension/src/content/modelPicker.js'), 'utf8'),
    sandbox,
    { filename: 'modelPicker.js' }
  );
  const picker = sandbox.window.CodexOverleafModelPicker.create({
    Support: ModelPickerSupport,
    tr: en,
    tx: english => english,
    getLocale: () => 'en',
    sendBackgroundNative: async () => response,
    getProviderSelection: () => ({ providerId, providerRevision: providerId === 'builtin' ? 0 : 3 }),
    readSelectedSpeedInput: () => dom.speedSelect.value || 'standard',
    getRenderedModelEntries: () => ModelPickerSupport.getRenderedModelEntries(dom.panel),
    persistPanelInputs: async () => {},
    closeDiagnosticsMenu() {},
    closeCustomInstructionsSettings() {},
    closeContextTray() {},
    closeSlashMenu() {},
    getPanel: () => dom.panel,
    getState: () => state,
    getProviderName,
    openProviderSettings
  });
  return { doc, picker, state, ...dom };
}

const BUILTIN_MODELS = {
  ok: true,
  result: {
    providerId: 'builtin',
    providerRevision: 0,
    providerName: 'Built-in Codex',
    source: 'codex-cache',
    models: [
      { id: 'gpt-5.5', label: 'GPT-5.5', reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium', speedTiers: ['standard'] },
      { id: 'gpt-5.4', label: 'GPT-5.4', reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium', speedTiers: ['standard', 'fast'] }
    ]
  }
};

const headers = list => list.querySelectorAll('[data-model-config-group]').map(header => header.textContent);
const choices = (popover, name) => popover.querySelectorAll(`[data-${name}-choice]`);

test('model popover labels its sections and hides Speed with its divider when only one tier exists', async () => {
  const { picker, popover, modelSelect } = createPicker({ response: BUILTIN_MODELS });
  await picker.loadModelOptions(null, { persist: false });
  assert.equal(modelSelect.value, 'gpt-5.5');

  const [reasoningList, reasoningDivider, modelList, speedDivider, speedList] = popover.children;
  assert.deepEqual(headers(reasoningList), [en('reasoningLabel')]);
  assert.deepEqual(headers(modelList), [en('modelLabel')]);
  assert.equal(reasoningList.getAttribute('aria-label'), en('reasoningLabel'));
  assert.equal(reasoningDivider.hidden, false);
  // One tier: no Speed header, no Speed choices, and the divider above it is hidden.
  assert.equal(speedList.hidden, true);
  assert.equal(speedDivider.hidden, true);
  assert.deepEqual(headers(speedList), []);
  assert.equal(choices(popover, 'speed').length, 0);

  // A model with a Fast tier brings the Speed section back.
  const fastModel = choices(popover, 'model').find(choice => choice.dataset.modelChoice === 'gpt-5.4');
  await picker.handleModelConfigChoiceClick({ target: fastModel, preventDefault() {} });
  assert.equal(speedList.hidden, false);
  assert.equal(speedDivider.hidden, false);
  assert.deepEqual(headers(speedList), [en('speedLabel')]);
  assert.deepEqual(choices(popover, 'speed').map(choice => choice.dataset.speedChoice), ['standard', 'fast']);
});

test('model popover names the model service and opens its settings through the injected opener', async () => {
  let opened = 0;
  const custom = {
    ok: true,
    result: {
      providerId: 'custom-1',
      providerRevision: 3,
      providerName: 'Gateway from Native',
      source: 'custom-provider',
      models: [{ id: 'deepseek-chat', label: 'deepseek-chat', speedTiers: ['standard'] }]
    }
  };
  const { picker, popover, toggle, panel } = createPicker({
    providerId: 'custom-1',
    response: custom,
    getProviderName: id => (id === 'custom-1' ? 'My Gateway' : ''),
    openProviderSettings: async () => { opened += 1; }
  });
  await picker.loadModelOptions(null, { persist: false });

  const row = popover.querySelector('[data-model-service-row]');
  assert.ok(row, 'service row rendered');
  assert.equal(popover.children.at(-1).classList.contains('codex-model-config-inputs'), true, 'row sits before the hidden inputs');
  assert.equal(row.querySelector('[data-model-service-name]').textContent, 'My Gateway');
  assert.deepEqual(headers(row), [en('modelServiceLabel')]);
  const action = row.querySelector('[data-model-provider-settings]');
  assert.equal(action.textContent, en('modelServiceSettings'));
  assert.equal(action.getAttribute('role'), 'menuitem');

  // Tooltips carry the display name, never the raw discovery source token.
  const modelTitle = panel.querySelector('[data-model-display]').title;
  assert.match(modelTitle, /My Gateway/);
  assert.doesNotMatch(`${modelTitle} ${toggle.title}`, /custom-provider/);

  picker.toggleModelConfigPopover();
  assert.equal(popover.hidden, false);
  await picker.handleModelConfigChoiceClick({ target: action, preventDefault() {} });
  assert.equal(opened, 1);
  assert.equal(popover.hidden, true);
});

test('model service name falls back to the model list and the localized built-in name', async () => {
  const custom = {
    ok: true,
    result: { providerId: 'custom-1', providerRevision: 3, providerName: 'Gateway from Native', source: 'custom-provider', models: [{ id: 'm1', label: 'm1' }] }
  };
  const named = createPicker({ providerId: 'custom-1', response: custom, getProviderName: () => '' });
  await named.picker.loadModelOptions(null, { persist: false });
  assert.equal(named.popover.querySelector('[data-model-service-name]').textContent, 'Gateway from Native');

  const builtin = createPicker({ response: BUILTIN_MODELS });
  await builtin.picker.loadModelOptions(null, { persist: false });
  assert.equal(builtin.popover.querySelector('[data-model-service-name]').textContent, en('modelServiceBuiltin'));
  const title = builtin.panel.querySelector('[data-model-display]').title;
  assert.match(title, new RegExp(en('modelServiceBuiltin')));
  assert.doesNotMatch(title, /codex-cache/);
});

test('model popover keyboard: arrows move in the menu, focus survives a choice, Escape returns to the trigger', async () => {
  const { doc, picker, popover, toggle } = createPicker({ response: BUILTIN_MODELS, openProviderSettings() {} });
  await picker.loadModelOptions(null, { persist: false });
  toggle.focus();
  picker.toggleModelConfigPopover();
  assert.equal(popover.hidden, false);

  const items = () => popover.querySelectorAll('.codex-model-config-choice, [data-model-provider-settings]')
    .filter(item => !item.closest('[data-speed-choice-list]')?.hidden);
  const down = keydown('ArrowDown');
  picker.handleModelConfigKeydown(down);
  assert.equal(down.defaultPrevented, true);
  assert.equal(doc.activeElement, items()[0], 'ArrowDown from the trigger enters the menu');
  picker.handleModelConfigKeydown(keydown('ArrowDown'));
  assert.equal(doc.activeElement, items()[1]);
  picker.handleModelConfigKeydown(keydown('End'));
  assert.equal(doc.activeElement.dataset.modelProviderSettings, '', 'End reaches the model service action');
  picker.handleModelConfigKeydown(keydown('Home'));
  assert.equal(doc.activeElement, items()[0]);
  picker.handleModelConfigKeydown(keydown('ArrowUp'));
  assert.equal(doc.activeElement, items().at(-1), 'ArrowUp wraps to the last item');

  // Choosing re-renders every option; focus moves to the new button with the chosen value.
  const chosen = choices(popover, 'model').find(choice => choice.dataset.modelChoice === 'gpt-5.4');
  chosen.focus();
  await picker.handleModelConfigChoiceClick({ target: chosen, preventDefault() {} });
  assert.notEqual(doc.activeElement, chosen, 'the old button was replaced');
  assert.equal(doc.activeElement.dataset.modelChoice, 'gpt-5.4');
  assert.equal(popover.contains(doc.activeElement), true);
  assert.equal(doc.activeElement.getAttribute('aria-checked'), 'true');

  picker.handleModelConfigKeydown(keydown('Escape'));
  assert.equal(popover.hidden, true);
  assert.equal(doc.activeElement, toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
});

function createTray() {
  const doc = createDocument();
  const trigger = element(doc, 'button', { 'data-add-context': '' });
  const list = element(doc, 'div', { 'data-context-file-list': '' });
  const tray = element(doc, 'div', { 'data-context-tray': '', hidden: true }, [
    element(doc, 'div', { 'data-context-selection': '' }),
    element(doc, 'div', { 'data-context-status': '' }),
    list
  ]);
  const task = element(doc, 'textarea', { 'data-task': '' });
  const panel = element(doc, 'div', {}, [task, trigger, tray, element(doc, 'div', { 'data-slash-menu': '', hidden: true })]);
  let state = { session: { focusFiles: [] } };
  const controller = ContextTray.createContextTrayController({
    root: {},
    document: doc,
    getPanel: () => panel,
    getState: () => state,
    setState: next => { state = next; },
    saveState: async () => {},
    callPageBridge: async () => ({
      ok: true,
      id: 'p1',
      capabilities: { method: 'overleaf-zip-file-list' },
      files: [{ path: 'main.tex' }, { path: 'sections/intro.tex' }, { path: 'refs.bib' }]
    }),
    tr: key => key
  });
  controller.installContextDismiss();
  return { doc, controller, panel, trigger, tray, list, task };
}

test('@ context tray keyboard: arrows move over visible rows, focus survives a selection, Escape returns to @', async () => {
  const { doc, controller, trigger, tray, list, task } = createTray();
  trigger.focus();
  controller.toggleContextTray();
  await controller.loadContextFiles();
  assert.equal(tray.hidden, false);

  const label = node => node.dataset.path || `folder:${node.parentElement.dataset.path}`;
  doc.dispatch('keydown', keydown('ArrowDown'));
  assert.equal(label(doc.activeElement), 'folder:sections', 'ArrowDown from @ enters the tray');
  doc.dispatch('keydown', keydown('ArrowDown'));
  assert.equal(label(doc.activeElement), 'main.tex', 'rows of a collapsed folder are skipped');
  doc.dispatch('keydown', keydown('End'));
  assert.equal(label(doc.activeElement), 'refs.bib');
  doc.dispatch('keydown', keydown('Home'));
  assert.equal(label(doc.activeElement), 'folder:sections');
  list.querySelector('[data-path="sections"]').open = true;
  doc.dispatch('keydown', keydown('ArrowDown'));
  assert.equal(label(doc.activeElement), 'sections/intro.tex', 'an open folder exposes its rows');

  // Selecting re-renders the list; focus moves to the new row for the same file.
  const row = list.querySelectorAll('[data-path]').find(node => node.dataset.path === 'main.tex');
  row.focus();
  await controller.selectFocusFile('main.tex');
  assert.notEqual(doc.activeElement, row, 'the old row was replaced');
  assert.equal(doc.activeElement.dataset.path, 'main.tex');
  assert.equal(doc.activeElement.getAttribute('aria-pressed'), 'true');
  assert.equal(tray.contains(doc.activeElement), true);

  doc.dispatch('keydown', keydown('Escape'));
  assert.equal(tray.hidden, true);
  assert.equal(doc.activeElement, trigger);

  // Escape with focus outside the tray closes it without moving focus.
  controller.toggleContextTray();
  task.focus();
  doc.dispatch('keydown', keydown('Escape'));
  assert.equal(tray.hidden, true);
  assert.equal(doc.activeElement, task);
});

// The real content runtime around a fake panel. Only composition-root
// collaborators are stubbed; the mode switch goes through the composer callback.
function bootRuntime() {
  let inert;
  inert = new Proxy(function inertFn() { return inert; }, { get(_target, key) {
    if (key === 'then') return undefined;
    if (key === Symbol.toPrimitive) return () => '';
    if (key === Symbol.iterator) return function* empty() {};
    return inert;
  } });
  const withInert = value => new Proxy(value, { get: (target, key) => target[key] || inert });
  const doc = createDocument();
  const modeSelect = element(doc, 'select', { 'data-mode': '' });
  const reviewInput = element(doc, 'input', { 'data-require-reviewing': '' });
  const recompileInput = element(doc, 'input', { 'data-auto-recompile': '' });
  const form = element(doc, 'form', { class: 'codex-composer', 'data-composer-form': '' }, [
    element(doc, 'button', { 'data-mode-choice': 'ask' }),
    element(doc, 'button', { 'data-mode-choice': 'auto' }),
    modeSelect,
    element(doc, 'label', { class: 'codex-review-toggle' }, [reviewInput]),
    element(doc, 'label', { class: 'codex-recompile-toggle' }, [recompileInput])
  ]);
  const panel = element(doc, 'div', {}, [form]);
  reviewInput.checked = true;
  recompileInput.checked = true;
  const projectId = '0123456789abcdef01234567';
  const window = {
    location: { pathname: '/project/' + projectId, href: 'https://www.overleaf.com/project/' + projectId },
    document: doc, CodexOverleafModuleRegistry: { resolve: () => inert }, addEventListener() {}, setTimeout: () => 1
  };
  const document = Object.assign(doc, { querySelector: () => null, querySelectorAll: () => [] });
  const captured = {};
  const mounted = new Error('composer callbacks captured');
  const modules = withInert({
    I18n,
    AgentBrand: require('../extension/src/shared/agentBrand'),
    Reviewing: require('../extension/src/shared/reviewing'),
    SessionState: require('../extension/src/shared/sessionState'),
    PageBridgeClient: { create: () => ({ start() {}, call: async () => ({ ok: true }) }) },
    NativeCompatibilityController: { create(options) { captured.native = options; return inert; } },
    GlobalPreferencesController: { create: () => ({ initialize: () => new Promise(() => {}) }) },
    PanelRenderer: withInert({ create: () => ({ panelEl: panel }) }),
    ComposerPanel: { create(options) { captured.composer = options; throw mounted; } },
    ModelPicker: { create(options) { captured.modelPicker = options; return inert; } },
    ProviderSettingsCoordinator: { create: () => withInert({ open: () => { captured.providerOpened = true; } }) }
  });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/src/content/contentRuntime.js'), 'utf8'), {
    window, document, chrome: { runtime: { id: 'fixture', getManifest: () => ({}), onMessage: { addListener() {} } } },
    crypto: require('node:crypto').webcrypto, navigator: {}, Blob, URL, TextEncoder, AbortController,
    setTimeout: () => 1, clearTimeout() {}
  });
  window.CodexOverleafContentRuntime.init({ modules });
  assert.throws(() => captured.native.ensurePanelOpen(), error => error === mounted);
  return { captured, form, modeSelect, reviewInput, recompileInput, review: form.children[3], recompile: form.children[4] };
}

test('Ask mode mutes Track and Auto compile and prefixes their tooltips; Auto restores them', () => {
  const runtime = bootRuntime();
  const prefix = en('modeScopedToggleTitle', { title: '' }).trim();
  const choose = mode => {
    runtime.captured.composer.callbacks.onModeChoice(mode);
    assert.equal(runtime.modeSelect.value, mode);
  };

  choose('ask');
  assert.equal(runtime.form.dataset.composerMode, 'ask');
  assert.ok(runtime.review.title.startsWith(prefix), runtime.review.title);
  assert.ok(runtime.reviewInput.title.startsWith(prefix));
  assert.equal(runtime.recompile.title, en('modeScopedToggleTitle', { title: en('autoCompileTitle') }));
  const askReviewTitle = runtime.review.title;

  choose('auto');
  assert.equal(runtime.form.dataset.composerMode, 'auto');
  assert.equal(runtime.review.title, askReviewTitle.slice(prefix.length).trim());
  assert.equal(runtime.recompile.title, en('autoCompileTitle'));
  // Muting is presentation only: the saved preferences are untouched.
  assert.equal(runtime.reviewInput.checked, true);
  assert.equal(runtime.recompileInput.checked, true);

  // The runtime wires the model service opener to the provider settings.
  runtime.captured.modelPicker.openProviderSettings();
  assert.equal(runtime.captured.providerOpened, true);
});
