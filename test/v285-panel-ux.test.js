'use strict';
// Panel UX contracts: a broken local connection never floods the panel or
// steals focus, the panel remembers a close only while it can be reopened,
// and new profiles start in the browser language and Overleaf's look.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const NativeCompatibilityController = require('../extension/src/content/nativeCompatibilityController');
const Theme = require('../extension/src/content/themeController');
const DiagnosticsExport = require('../extension/src/content/diagnosticsExport');
const AuditRecords = require('../extension/src/shared/auditRecords');
const GlobalPreferences = require('../extension/src/shared/globalPreferences');

const ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// A small DOM: tree, events with capture/bubble, focus, a nested HTML parser
// and compound/descendant/child selectors. Layout is not modelled.
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'link', 'meta', 'source', 'path', 'circle', 'rect', 'line']);
const camel = name => name.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
const decode = text => text.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name) => (
  { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: '\u00a0' })[name]);

class FakeEvent {
  constructor(type, init = {}) {
    Object.assign(this, init);
    this.type = type;
    this.bubbles = init.bubbles === true;
    this.defaultPrevented = false;
    this.target = null;
    this.stopped = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
  stopImmediatePropagation() { this.stopped = true; }
}

class FakeTarget {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, fn, options) {
    const capture = options === true || options?.capture === true;
    const list = this.listeners.get(type) || [];
    if (!list.some(item => item.fn === fn && item.capture === capture)) list.push({ fn, capture, once: options?.once === true });
    this.listeners.set(type, list);
  }
  removeEventListener(type, fn, options) {
    const capture = options === true || options?.capture === true;
    this.listeners.set(type, (this.listeners.get(type) || []).filter(item => !(item.fn === fn && item.capture === capture)));
  }
  invoke(event, phase) {
    for (const item of [...(this.listeners.get(event.type) || [])]) {
      if ((phase === 'capture' && !item.capture) || (phase === 'bubble' && item.capture)) continue;
      if (item.once) this.removeEventListener(event.type, item.fn, item.capture);
      event.currentTarget = this;
      item.fn.call(this, event);
    }
  }
  dispatchEvent(event) {
    if (!event.target) Object.defineProperty(event, 'target', { value: this, configurable: true, writable: true });
    const ancestors = [];
    for (let node = this.parentNode; node; node = node.parentNode) ancestors.push(node);
    for (const node of [...ancestors].reverse()) node.invoke(event, 'capture');
    this.invoke(event, 'target');
    if (event.bubbles) {
      for (const node of ancestors) {
        if (event.stopped) break;
        node.invoke(event, 'bubble');
      }
    }
    return !event.defaultPrevented;
  }
}

class FakeText {
  constructor(text, doc) { this.nodeType = 3; this.textContent = String(text); this.ownerDocument = doc; this.parentNode = null; }
  remove() { this.parentNode?.removeChild(this); }
  cloneNode() { return new FakeText(this.textContent, this.ownerDocument); }
}

class FakeElement extends FakeTarget {
  constructor(tag, doc) {
    super();
    this.tagName = String(tag).toUpperCase();
    this.localName = String(tag).toLowerCase();
    this.nodeType = 1;
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
    this.attrs = new Map();
    this.dataset = {};
    this.style = { setProperty(name, value) { this[name] = value; }, removeProperty(name) { delete this[name]; } };
    Object.assign(this, { id: '', className: '', hidden: false, disabled: false, open: false, checked: false,
      value: '', type: '', title: '', tabIndex: -1, scrollTop: 0 });
  }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  get firstChild() { return this.childNodes[0] || null; }
  get options() { return this.querySelectorAll('option'); }
  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === this.ownerDocument;
  }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const set = list => { this.className = list.join(' '); };
    return {
      add: (...items) => set([...new Set([...names(), ...items])]),
      remove: (...items) => set(names().filter(name => !items.includes(name))),
      contains: name => names().includes(name),
      toggle: (name, force) => {
        const want = force === undefined ? !names().includes(name) : Boolean(force);
        if (want) set([...new Set([...names(), name])]);
        else set(names().filter(item => item !== name));
        return want;
      }
    };
  }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) {
    for (const node of this.childNodes) node.parentNode = null;
    const text = String(value ?? '');
    this.childNodes = text ? [new FakeText(text, this.ownerDocument)] : [];
    if (text) this.childNodes[0].parentNode = this;
  }
  set innerHTML(html) {
    this.textContent = '';
    parseHtml(this, String(html ?? ''));
  }
  get innerHTML() { return ''; }
  readAttribute(name) {
    if (name.startsWith('data-')) {
      const key = camel(name.slice(5));
      return key in this.dataset ? String(this.dataset[key]) : null;
    }
    if (['hidden', 'open', 'disabled', 'checked'].includes(name)) return this[name] ? '' : null;
    if (['id', 'title', 'type'].includes(name)) return this[name] || null;
    if (name === 'class') return this.className || null;
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  setAttribute(name, value) {
    const text = String(value);
    if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = text;
    else if (['hidden', 'open', 'disabled', 'checked'].includes(name)) this[name] = true;
    else if (['id', 'title', 'type', 'value'].includes(name)) this[name] = text;
    else if (name === 'class') this.className = text;
    else {
      if (name === 'tabindex') this.tabIndex = Number(text);
      this.attrs.set(name, text);
    }
  }
  getAttribute(name) { return this.readAttribute(name); }
  hasAttribute(name) { return this.readAttribute(name) !== null; }
  removeAttribute(name) {
    if (name.startsWith('data-')) delete this.dataset[camel(name.slice(5))];
    else if (['hidden', 'open', 'disabled', 'checked'].includes(name)) this[name] = false;
    else this.attrs.delete(name);
  }
  adopt(node) {
    const child = typeof node === 'string' ? new FakeText(node, this.ownerDocument) : node;
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    return child;
  }
  removeChild(node) {
    this.childNodes = this.childNodes.filter(item => item !== node);
    node.parentNode = null;
    return node;
  }
  append(...nodes) { for (const node of nodes) if (node != null) this.childNodes.push(this.adopt(node)); }
  appendChild(node) { this.append(node); return node; }
  prepend(...nodes) { this.childNodes.unshift(...nodes.filter(node => node != null).map(node => this.adopt(node))); }
  insertBefore(node, reference) {
    const child = this.adopt(node);
    const index = reference ? this.childNodes.indexOf(reference) : -1;
    if (index < 0) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    return child;
  }
  before(...nodes) { for (const node of nodes) this.parentNode?.insertBefore(node, this); }
  after(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    let reference = parent.childNodes[parent.childNodes.indexOf(this) + 1] || null;
    for (const node of nodes) parent.insertBefore(node, reference);
  }
  insertAdjacentElement(position, node) {
    if (position === 'afterend') this.after(node);
    else if (position === 'beforebegin') this.before(node);
    else if (position === 'afterbegin') this.prepend(node);
    else this.append(node);
    return node;
  }
  replaceChildren(...nodes) { this.textContent = ''; this.append(...nodes); }
  replaceWith(node) { this.before(node); this.remove(); }
  remove() { this.parentNode?.removeChild(this); }
  contains(node) {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }
  focus() {
    if (!this.disabled) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  click() { this.dispatchEvent(new FakeEvent('click', { bubbles: true })); }
  cloneNode(deep) {
    const copy = new FakeElement(this.localName, this.ownerDocument);
    for (const key of ['id', 'className', 'hidden', 'disabled', 'type', 'title', 'value', 'tabIndex']) copy[key] = this[key];
    copy.dataset = { ...this.dataset };
    copy.attrs = new Map(this.attrs);
    if (deep) copy.append(...this.childNodes.map(node => node.cloneNode(true)));
    return copy;
  }
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  getClientRects() { return this.isConnected ? [{}] : []; }
  matches(selector) { return parseSelector(selector).some(steps => matchSteps(this, steps, steps.length - 1)); }
  closest(selector) {
    for (let node = this; node?.nodeType === 1; node = node.parentNode) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    const groups = parseSelector(selector);
    const found = [];
    const walk = node => {
      for (const child of node.children) {
        if (groups.some(steps => matchSteps(child, steps, steps.length - 1))) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function parseHtml(container, html) {
  const pattern = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s"'=<>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
  let current = container;
  let match;
  while ((match = pattern.exec(html))) {
    const [, closing, tag, attributes, selfClosing, text] = match;
    if (closing) {
      for (let node = current; node && node !== container; node = node.parentNode) {
        if (node.localName === closing.toLowerCase()) { current = node.parentNode; break; }
      }
    } else if (tag) {
      const element = container.ownerDocument.createElement(tag);
      for (const attr of (attributes || '').matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
        element.setAttribute(attr[1], decode(attr[2] ?? attr[3] ?? attr[4] ?? ''));
      }
      current.append(element);
      if (!selfClosing && !VOID_TAGS.has(element.localName)) current = element;
    } else if (text !== undefined) {
      current.append(decode(text));
    }
  }
}

function parseSelector(selector) {
  return String(selector).split(',').map(group => {
    const steps = [];
    let combinator = ' ';
    for (const token of group.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/).filter(Boolean)) {
      if (token === '>') { combinator = '>'; continue; }
      steps.push({ combinator, compound: parseCompound(token) });
      combinator = ' ';
    }
    return steps;
  });
}

function parseCompound(token) {
  const compound = { tag: '', ids: [], classes: [], attrs: [], pseudos: [] };
  const pattern = /^([a-zA-Z][\w-]*|\*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]|:([\w-]+)/y;
  let index = 0;
  while (index < token.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(token);
    if (!match) throw new Error('Unsupported selector: ' + token);
    if (match[1] && match[1] !== '*') compound.tag = match[1].toLowerCase();
    if (match[2]) compound.ids.push(match[2]);
    if (match[3]) compound.classes.push(match[3]);
    if (match[4]) compound.attrs.push({ name: match[4], value: match[5] ?? match[6] ?? match[7] });
    if (match[8]) compound.pseudos.push(match[8]);
    index = pattern.lastIndex;
  }
  return compound;
}

function matchCompound(element, compound) {
  if (element?.nodeType !== 1) return false;
  if (compound.tag && element.localName !== compound.tag) return false;
  if (compound.ids.some(id => element.id !== id)) return false;
  if (compound.classes.some(name => !element.classList.contains(name))) return false;
  if (compound.attrs.some(({ name, value }) => {
    const actual = element.readAttribute(name);
    return actual === null || (value !== undefined && actual !== value);
  })) return false;
  return compound.pseudos.every(pseudo => pseudo === 'checked' ? element.checked : false);
}

function matchSteps(element, steps, index) {
  if (!matchCompound(element, steps[index].compound)) return false;
  if (index === 0) return true;
  if (steps[index].combinator === '>') return Boolean(element.parentElement) && matchSteps(element.parentElement, steps, index - 1);
  for (let node = element.parentElement; node; node = node.parentElement) if (matchSteps(node, steps, index - 1)) return true;
  return false;
}

function createDocument({ backgrounds = new Map() } = {}) {
  const doc = new FakeTarget();
  Object.assign(doc, { nodeType: 9, parentNode: null, readyState: 'complete', hidden: false });
  doc.createElement = tag => new FakeElement(tag, doc);
  doc.createTextNode = text => new FakeText(text, doc);
  doc.documentElement = doc.createElement('html');
  doc.documentElement.parentNode = doc;
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.append(doc.head, doc.body);
  doc.activeElement = doc.body;
  doc.contains = node => doc.documentElement.contains(node);
  doc.querySelectorAll = selector => [
    ...(doc.documentElement.matches(selector) ? [doc.documentElement] : []),
    ...doc.documentElement.querySelectorAll(selector)
  ];
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] || null;
  doc.getElementById = id => doc.querySelectorAll(`#${id}`)[0] || null;
  const view = new FakeTarget();
  Object.assign(view, {
    document: doc, innerWidth: 1600, innerHeight: 900, Event: FakeEvent,
    getComputedStyle: node => ({ backgroundColor: backgrounds.get(node) || 'rgba(0, 0, 0, 0)' }),
    setTimeout, clearTimeout, setInterval, clearInterval
  });
  doc.defaultView = view;
  return doc;
}

const flush = async (rounds = 6) => {
  for (let index = 0; index < rounds; index += 1) await new Promise(resolve => setImmediate(resolve));
};

function keydown(target, key, extra = {}) {
  const event = new FakeEvent('keydown', { bubbles: true, key, ...extra });
  target.dispatchEvent(event);
  return event;
}

function memoryStorage(initial = {}) {
  const values = { ...initial };
  return {
    values,
    async get(keys) {
      if (keys === null) return { ...values };
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter(key => key in values).map(key => [key, values[key]]));
      if (typeof keys === 'string') return key in values ? { [keys]: values[keys] } : {};
      return Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [key, key in values ? values[key] : fallback]));
    },
    async set(items) { Object.assign(values, items); }
  };
}

function loadBrowserScript(relative, globals) {
  const filename = path.join(ROOT, relative);
  const sandbox = { console, setTimeout, clearTimeout, setInterval, clearInterval, URL, ...globals };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
  return sandbox;
}

// ---------------------------------------------------------------------------
// F3: blocked native calls and the setup guidance.

function nativeHarness({ status = 'native_too_old', version = '2.0.0', storage = new Map(), panelOpen = true } = {}) {
  const doc = createDocument();
  const panel = doc.createElement('aside');
  panel.id = 'codex-overleaf-panel';
  if (panelOpen) panel.classList.add('is-open');
  const textarea = doc.createElement('textarea');
  const send = doc.createElement('button');
  panel.append(textarea, send);
  doc.body.append(panel);
  const toasts = [];
  const opened = [];
  let compatibility;
  const setCompatibility = nextStatus => {
    compatibility = nextStatus === 'ok'
      ? { status: 'ok', classification: 'compatible', native: { version: '2.8.5' }, nativeVersion: '2.8.5' }
      : { status: nextStatus, classification: 'incompatible', native: version ? { version } : {}, nativeVersion: version };
  };
  setCompatibility(status);
  const controller = NativeCompatibilityController.create({
    compatibility: {
      evaluateNativeCompatibility: () => compatibility,
      isNativeMethodAllowed: (_method, value) => value.status === 'ok',
      buildBridgePingParams: () => ({})
    },
    nativeChannel: {
      sendBackgroundNative: async () => ({ ok: true }),
      sendNative: async () => ({ ok: true, result: 'sent' })
    },
    gatedMethods: new Set(['codex.run', 'codex.models', 'skills.list', 'mirror.status']),
    getExtensionCompatibilityMetadata: () => ({ version: '2.8.5' }),
    fallbackNativeCompatibility: () => ({ status: 'native_missing', classification: 'incompatible', native: {} }),
    getNativeCompatibilityClassification: value => value.classification,
    installCommand: 'install-native-host',
    getCurrentRunView: () => null,
    appendRunEvent() {},
    showPluginToast: (text, options) => toasts.push({ text, options }),
    getPanel: () => panel,
    ensurePanelOpen: options => { opened.push(options); panel.classList.add('is-open'); },
    getPanelRendererInstance: () => null,
    setBadge() {},
    setDiagnosticsHealth() {},
    getState: () => ({ sessions: [] }),
    localStorage: { getItem: key => (storage.has(key) ? storage.get(key) : null), setItem: (key, value) => storage.set(key, String(value)) },
    document: doc,
    navigator: { clipboard: { writeText: async () => {} } },
    chromeApi: { storage: { local: memoryStorage() } },
    setTimeout: () => 0,
    tr: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key),
    tx: english => english
  });
  return {
    doc, panel, textarea, send, controller, toasts, opened, storage, setCompatibility,
    dialog: () => panel.querySelector('[data-native-update-guidance]')
  };
}

test('repeated background blocked calls open the guidance at most once and never take focus from typing', async () => {
  const h = nativeHarness();
  h.textarea.focus();
  for (let round = 0; round < 4; round += 1) {
    for (const method of ['codex.models', 'skills.list', 'mirror.status']) {
      const response = await h.controller.sendBackgroundNative({ method });
      assert.equal(response.ok, false);
      assert.equal(response.error.code, 'native_update_required');
    }
    if (round === 0) {
      assert.ok(h.dialog(), 'the first blocked call explains itself once');
      assert.equal(h.dialog().getAttribute('aria-modal'), 'false');
      // Escape from the field the user is typing in dismisses the guidance.
      keydown(h.textarea, 'Escape');
      assert.equal(h.dialog(), null);
    }
    assert.equal(h.doc.activeElement, h.textarea);
  }
  assert.equal(h.dialog(), null, 'a dismissed automatic dialog stays dismissed for this page load');
  // One transient, grouped notice per lost feature, named for people rather than methods.
  assert.deepEqual(h.toasts.map(toast => toast.options.groupItem),
    ['nativeFeatureModels', 'nativeFeatureSkills', 'nativeFeatureProjectSync']);
  for (const { text, options } of h.toasts) {
    assert.equal(options.sticky, false);
    assert.equal(options.key, 'native-compatibility');
    assert.equal(options.groupKey, 'native-compatibility');
    assert.doesNotMatch(`${text} ${options.title}`, /codex\.models|skills\.list|mirror\.status/);
  }
});

test('a run the user starts always shows the guidance, and Escape returns focus to where it was', async () => {
  const h = nativeHarness();
  h.textarea.focus();
  await h.controller.sendBackgroundNative({ method: 'codex.models' });
  keydown(h.textarea, 'Escape');
  await h.controller.sendBackgroundNative({ method: 'skills.list' });
  assert.equal(h.dialog(), null);

  // Enter in the composer: the dialog appears beside it and focus stays put.
  await h.controller.sendNative({ method: 'codex.run' });
  assert.ok(h.dialog());
  assert.equal(h.doc.activeElement, h.textarea);
  keydown(h.textarea, 'Escape');
  assert.equal(h.dialog(), null);

  // A click on Send: the dialog takes focus and gives it back on Escape.
  h.send.focus();
  await h.controller.sendNative({ method: 'codex.run' });
  const dialog = h.dialog();
  assert.ok(dialog);
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  assert.ok(dialog.contains(h.doc.activeElement));
  const description = h.doc.getElementById(dialog.getAttribute('aria-describedby'));
  assert.ok(description && dialog.contains(description));
  keydown(h.doc.activeElement, 'Escape');
  assert.equal(h.dialog(), null);
  assert.equal(h.doc.activeElement, h.send);
});

test('the first-run setup prompt opens once per profile and its dismissal is final', async () => {
  const storage = new Map();
  const first = nativeHarness({ status: 'native_missing', version: '', storage });
  first.textarea.focus();
  await first.controller.sendBackgroundNative({ method: 'codex.models' });
  assert.ok(first.dialog());
  keydown(first.textarea, 'Escape');

  // The next page load of the same profile stays quiet for background reads.
  const second = nativeHarness({ status: 'native_missing', version: '', storage });
  await second.controller.sendBackgroundNative({ method: 'codex.models' });
  await second.controller.refreshBadge();
  assert.equal(second.dialog(), null);
  await second.controller.sendNative({ method: 'codex.run' });
  assert.ok(second.dialog(), 'a user run still explains what is missing');
});

test('guidance opens a closed panel, and Check again reflects the host until it works', async () => {
  const h = nativeHarness({ panelOpen: false });
  h.send.focus();
  await h.controller.sendNative({ method: 'codex.run' });
  assert.deepEqual(h.opened, [{ reason: 'guidance' }]);
  let check = h.dialog().querySelector('[data-native-guidance-check]');
  assert.ok(check);

  check.click();
  await flush();
  assert.ok(h.dialog(), 'still blocked: the dialog stays with an updated status');
  check = h.dialog().querySelector('[data-native-guidance-check]');
  assert.equal(h.doc.activeElement, check);
  assert.equal(h.dialog().querySelector('.codex-native-guidance-status').hidden, false);

  h.setCompatibility('ok');
  check.click();
  await flush();
  assert.equal(h.dialog(), null);
  assert.equal(h.toasts.at(-1).text, 'nativeCompatibilityRecovered');
  assert.equal(h.toasts.at(-1).options.status, 'success');
  assert.equal(h.storage.get('codexOverleafNativeEverOk'), 'true');
});

// ---------------------------------------------------------------------------
// F2, A10, H11: panel open state, confirm and resize handle.

function loadPanelRenderer(doc = createDocument()) {
  return { doc, Renderer: loadBrowserScript('extension/src/content/panelRenderer.js', { window: doc.defaultView, document: doc }).window.CodexOverleafPanelRenderer };
}

test('a closed panel is remembered only while the side button can reopen it', async () => {
  const { Renderer } = loadPanelRenderer();
  const storage = memoryStorage();
  const chromeApi = { storage: { local: storage } };
  const withButton = { launcherEl: { dataset: { enabled: 'true' } }, chromeApi };
  Renderer.rememberPanelClosed(withButton, true);
  await flush();
  assert.equal(await Renderer.readPanelClosedPreference(chromeApi), true);
  Renderer.rememberPanelClosed(withButton, false);
  await flush();
  assert.equal(await Renderer.readPanelClosedPreference(chromeApi), false);

  // Without the side button a close is not remembered, so the panel cannot be lost.
  const withoutButton = { launcherEl: { dataset: { enabled: 'false' } }, chromeApi };
  Renderer.rememberPanelClosed(withoutButton, true);
  await flush();
  assert.equal(await Renderer.readPanelClosedPreference(chromeApi), false);

  // Hiding the button later forgets an earlier close; a stale flag is ignored too.
  const doc = createDocument();
  const renderer = Renderer.create({ document: doc, container: doc.body, window: doc.defaultView, chromeApi });
  await flush();
  Renderer.rememberPanelClosed(renderer, true);
  await flush();
  assert.equal(await Renderer.readPanelClosedPreference(chromeApi), true);
  Renderer.setLauncherVisible(renderer, false, { persist: true });
  await flush();
  assert.equal(await Renderer.readPanelClosedPreference(chromeApi), false);
  await storage.set({ 'codex-overleaf:panel-closed': true });
  assert.equal(await Renderer.readPanelClosedPreference(chromeApi), false);
  renderer.destroy();
});

test('work the user must see opens the panel despite a remembered close', () => {
  const { Renderer } = loadPanelRenderer();
  const needs = Renderer.needsPanelOnLoad;
  assert.equal(needs({}), false);
  assert.equal(needs({ runActive: true }), true);
  assert.equal(needs({ sessions: [{ runs: [{ status: 'running' }] }] }), true);
  assert.equal(needs({ sessions: [{ runs: [{ status: 'completed' }], pendingInputs: [{ status: 'queued' }] }] }), true);
  assert.equal(needs({ sessions: [{ runs: [{ status: 'completed' }], pendingInputs: [{ status: 'paused' }] }] }), false);
  for (const state of ['applying', 'failed', 'waiting_for_idle']) {
    assert.equal(needs({ updateView: { showPanel: true, state: { state } } }), true, state);
  }
  assert.equal(needs({ updateView: { showPanel: true, state: { state: 'idle' } } }), false);
  assert.equal(needs({ updateView: { showPanel: false, state: { state: 'failed' } } }), false);
});

test('a confirm opens a closed panel and is described by its message', async () => {
  const { doc, Renderer } = loadPanelRenderer();
  const panel = doc.createElement('aside');
  doc.body.append(panel);
  const opened = [];
  const confirm = Renderer.createConfirmController({
    getPanel: () => panel,
    ensurePanelOpen: options => { opened.push(options); panel.classList.add('is-open'); }
  });
  const answer = confirm.show({ title: 'Delete session', message: 'This removes the session.' });
  assert.deepEqual(opened.map(options => options.reason), ['confirm']);
  const dialog = panel.querySelector('[data-plugin-confirm]');
  const description = doc.getElementById(dialog.getAttribute('aria-describedby'));
  assert.equal(description?.textContent, 'This removes the session.');
  confirm.dismiss(false);
  assert.equal(await answer, false);
});

test('the resize handle is a focusable separator that arrow keys resize', async () => {
  const { doc, Renderer } = loadPanelRenderer();
  const widths = [];
  const renderer = Renderer.create({
    document: doc, container: doc.body, window: doc.defaultView, chromeApi: { storage: { local: memoryStorage() } },
    initialWidth: 400,
    callbacks: { onWidthChange: (width, options) => widths.push({ width, persist: options?.persist }) }
  });
  const handle = renderer.panelEl.querySelector('[data-panel-resize-handle]');
  assert.equal(handle.getAttribute('role'), 'separator');
  assert.equal(handle.getAttribute('tabindex'), '0');
  assert.equal(handle.getAttribute('aria-valuenow'), '400');
  const min = Number(handle.getAttribute('aria-valuemin'));
  const max = Number(handle.getAttribute('aria-valuemax'));
  assert.ok(min > 0 && max > min);

  assert.equal(keydown(handle, 'ArrowLeft').defaultPrevented, true);
  const wider = Number(handle.getAttribute('aria-valuenow'));
  assert.ok(wider > 400);
  keydown(handle, 'ArrowRight', { shiftKey: true });
  const narrower = Number(handle.getAttribute('aria-valuenow'));
  assert.ok(narrower < wider);
  assert.equal(keydown(handle, 'ArrowLeft', { metaKey: true }).defaultPrevented, false);
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.deepEqual(widths, [{ width: narrower, persist: true }], 'one write once the keys come to rest');
  renderer.destroy();
});

// ---------------------------------------------------------------------------
// F4: the popup offers the next step for the tab it opened on.

async function openPopup({ tab, panelState }) {
  const doc = createDocument();
  const html = fs.readFileSync(path.join(ROOT, 'extension/popup.html'), 'utf8');
  doc.body.innerHTML = /<main[\s\S]*<\/main>/.exec(html)[0];
  const calls = { reload: [], create: [], closed: 0 };
  const chrome = {
    runtime: {
      id: 'extension-id',
      getURL: value => `chrome-extension://extension-id/${value}`,
      getManifest: () => ({ version: '2.8.5', background: { service_worker: 'src/background.js' } }),
      sendMessage: async message => (message?.type === 'codex-overleaf/native-request'
        ? { ok: true, result: { version: '2.8.5' } } : { ok: false })
    },
    storage: { local: memoryStorage(), onChanged: { addListener() {} } },
    tabs: {
      query: async () => [tab],
      sendMessage: async () => {
        if (!panelState) throw new Error('Could not establish connection. Receiving end does not exist.');
        return panelState;
      },
      reload: async id => { calls.reload.push(id); },
      create: async options => { calls.create.push(options); }
    }
  };
  const view = doc.defaultView;
  view.close = () => { calls.closed += 1; };
  loadBrowserScript('extension/src/popup.js', {
    window: view, document: doc, chrome, navigator: {}, crypto: { randomUUID: () => 'id' }, fetch: async () => ({ ok: false })
  });
  await flush(10);
  return { doc, calls, action: () => doc.querySelector('[data-popup-tab-action]') };
}

test('the popup offers to refresh an Overleaf project tab that has no panel yet', async () => {
  const popup = await openPopup({ tab: { id: 7, url: 'https://www.overleaf.com/project/abc123' } });
  const button = popup.action();
  assert.equal(button?.dataset.popupTabAction, 'refresh');
  button.click();
  await flush();
  assert.deepEqual(popup.calls.reload, [7]);
  assert.equal(popup.calls.closed, 1);
});

test('the popup offers Overleaf from other tabs, and nothing extra where the panel runs', async () => {
  const elsewhere = await openPopup({ tab: { id: 3 } });
  const button = elsewhere.action();
  assert.equal(button?.dataset.popupTabAction, 'open-overleaf');
  button.click();
  await flush();
  assert.deepEqual(elsewhere.calls.create.map(options => options.url), ['https://www.overleaf.com/project']);

  const dashboard = await openPopup({ tab: { id: 4, url: 'https://www.overleaf.com/project' } });
  assert.equal(dashboard.action(), null);
  const running = await openPopup({ tab: { id: 5, url: 'https://www.overleaf.com/project/abc123' }, panelState: { launcherVisible: true } });
  assert.equal(running.action(), null);
});

// ---------------------------------------------------------------------------
// F7, F9, F10: diagnostics wording, OT mirror relevance and export notice.

function loadDiagnosticsPanel() {
  const doc = createDocument();
  const { window } = loadBrowserScript('extension/src/content/diagnosticsPanel.js', {
    window: doc.defaultView, document: doc, navigator: {}
  });
  return { doc, Panel: window.CodexOverleafDiagnosticsPanel };
}

test('the status pill invites a full check until Run all has completed', () => {
  const { doc, Panel } = loadDiagnosticsPanel();
  const container = doc.createElement('div');
  doc.body.append(container);
  const panel = Panel.create({ container, i18n: { tr: key => key } });
  const trigger = container.querySelector('[data-diagnostics-menu]');
  panel.updateStatus({ health: 'ok' });
  assert.equal(trigger.title, 'diagnosticsDotConnected');
  Panel.showResult(panel, { status: 'completed', title: 'Health', checks: [{ status: 'completed', title: 'Local' }] });
  panel.updateStatus({ health: 'ok' });
  assert.equal(trigger.title, 'diagnosticsDotOk');
});

test('the OT mirror check is listed only while the mirror is on or failing, and a result can be checked again', () => {
  const { doc, Panel } = loadDiagnosticsPanel();
  const container = doc.createElement('div');
  doc.body.append(container);
  let relevant = false;
  let nativeChecks = 0;
  const panel = Panel.create({ container, i18n: { tr: key => key }, callbacks: {
    isOtDiagnosticsVisible: () => relevant,
    onNativeEnvironment: () => {
      nativeChecks += 1;
      Panel.showLoading(panel, 'Local', 'Checking');
      Panel.showResult(panel, { status: 'completed', title: 'Local', summary: 'ok' });
    }
  } });
  const otItem = container.querySelector('[data-diagnostics-ot]');
  assert.equal(otItem.hidden, true);
  relevant = true;
  panel.show();
  assert.equal(otItem.hidden, false);

  container.querySelector('[data-diagnostics-native-env]').click();
  const recheck = container.querySelector('[data-diagnostics-recheck]');
  assert.ok(recheck);
  recheck.click();
  assert.equal(nativeChecks, 2);
});

function diagnosticsController({ otEnabled = false, mirrorState = {}, environment } = {}) {
  const doc = createDocument();
  const { window } = loadBrowserScript('extension/src/content/diagnosticsController.js', { window: {}, document: doc });
  const results = [];
  const controller = window.CodexOverleafDiagnosticsController.create({
    Compatibility: { evaluateNativeCompatibility: () => ({ status: 'ok', classification: 'compatible' }) },
    tr: key => key,
    tx: english => english,
    getExtensionCompatibilityMetadata: () => ({}),
    showDiagnosticsLoading() {},
    showDiagnosticsResult: result => results.push(result),
    setDiagnosticsHealth() {},
    sendBackgroundNative: async () => ({ ok: true, result: { environment } }),
    callPageBridge: async () => { throw new Error('page unavailable in this test'); },
    getState: () => ({}),
    getOtWarmMirrorState: () => mirrorState,
    isExperimentalOtEnabled: () => otEnabled,
    readOtBridgeStatus: async () => ({}),
    getMirrorFreshness: async () => ({})
  });
  return { controller, results };
}

test('Run all includes the OT mirror check only when the mirror is enabled or failing', async () => {
  const titles = async options => {
    const { controller, results } = diagnosticsController(options);
    assert.equal(controller.isOtDiagnosticsRelevant(), Boolean(options.expect));
    await controller.runAllDiagnostics();
    return results.at(-1).checks.map(check => check.title);
  };
  assert.ok(!(await titles({ expect: false })).includes('diagnosticsOtShort'));
  assert.ok((await titles({ otEnabled: true, expect: true })).includes('diagnosticsOtShort'));
  assert.ok((await titles({ mirrorState: { failureActive: true, lastFailure: { code: 'x' } }, expect: true }))
    .includes('diagnosticsOtShort'));
});

test('missing local LaTeX is an optional note on a passing connection check', async () => {
  const { controller, results } = diagnosticsController({
    environment: { codex: { ok: true, path: '/usr/local/bin/codex' }, latex: { available: [] } }
  });
  await controller.inspectNativeEnvironment();
  const result = results.at(-1);
  assert.equal(result.status, 'completed');
  assert.ok(result.notes?.length);
  const latex = result.facts.find(fact => fact.label === 'LaTeX');
  assert.equal(latex.tone, undefined);
});

test('the export notice names the file, stays until dismissed and links to issue reports', async () => {
  const doc = createDocument();
  const region = doc.createElement('div');
  region.dataset.toastRegion = 'true';
  const panel = doc.createElement('aside');
  panel.id = 'codex-overleaf-panel';
  panel.append(region);
  doc.body.append(panel);
  const toasts = [], opened = [];
  const exporter = DiagnosticsExport.create({
    AuditRecords, window: { setTimeout() {}, open: (...args) => opened.push(args) }, document: doc,
    Blob: class { constructor(parts) { this.parts = parts; } },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    getState: () => ({ sessions: [], runs: [] }), getCurrentRunView: () => null, findRunRecord: () => null,
    getAccountScopeId: () => 'account', getCurrentProjectId: () => 'project', getHistoryScope: () => null,
    getMirrorFreshness: async () => ({}), sendBackgroundNative: async () => ({ ok: false }),
    getExtensionCompatibilityMetadata: () => ({}), getModelDiscovery: () => ({}), getGovernanceRulesForCurrentProject: () => ({}),
    tr: (key, params) => (params?.file ? `${key} ${params.file}` : key),
    showPluginToast: (text, options) => {
      toasts.push({ text, options });
      const toast = doc.createElement('div');
      const body = doc.createElement('div');
      body.className = 'codex-toast-body';
      body.textContent = text;
      toast.append(body);
      region.append(toast);
    }
  });
  await exporter.exportDiagnosticsBundle();
  const [{ text, options }] = toasts;
  assert.match(text, /codex-overleaf-diagnostics-.+\.json/);
  assert.equal(options.sticky, true);
  // The issue link is the toast's own action (TOAST action API), opened without an opener.
  assert.equal(options.action.label, 'diagnosticsReportIssue');
  options.action.onClick();
  assert.deepEqual(opened, [['https://github.com/Ghqqqq/codex-overleaf-link/issues', '_blank', 'noopener,noreferrer']]);
});

// ---------------------------------------------------------------------------
// H10, E11: Match Overleaf, and first-run language.

test('Match Overleaf follows the editor background and falls back to the system', () => {
  const backgrounds = new Map();
  const doc = createDocument({ backgrounds });
  const panel = doc.createElement('aside');
  panel.id = 'codex-overleaf-panel';
  const ownEditor = doc.createElement('div');
  ownEditor.className = 'cm-editor';
  panel.append(ownEditor);
  backgrounds.set(ownEditor, 'rgb(255, 255, 255)');
  doc.body.append(panel);
  assert.equal(Theme.resolveTheme('overleaf', { matches: true }, doc), 'light', 'no editor yet: the system decides');
  assert.equal(Theme.resolveTheme('overleaf', { matches: false }, doc), 'dark');

  const editor = doc.createElement('div');
  editor.className = 'cm-editor';
  doc.body.append(editor);
  backgrounds.set(editor, 'rgb(30, 32, 36)');
  assert.equal(Theme.detectOverleafTheme(doc), 'dark');
  backgrounds.set(editor, 'rgba(250, 250, 250, 1)');
  assert.equal(Theme.resolveTheme('overleaf', { matches: false }, doc), 'light');
  backgrounds.set(editor, 'rgba(0, 0, 0, 0)');
  backgrounds.set(doc.body, 'rgb(20, 20, 20)');
  assert.equal(Theme.detectOverleafTheme(doc), 'dark', 'a transparent editor defers to the page');
});

test('Match Overleaf joins the theme choices and the stored global theme wins over coerced copies', () => {
  const doc = createDocument();
  const container = doc.createElement('div');
  container.innerHTML = `
    <select data-theme-select><option value="dark">Dark</option><option value="light">Light</option><option value="auto">Auto</option></select>
    <div class="codex-wb-themes" role="radiogroup">
      <button data-theme-choice="light" aria-checked="false"><span class="codex-wb-theme-preview" data-preview-theme="light"></span><span class="codex-wb-theme-caption" data-i18n="themeLight">Light</span></button>
      <button data-theme-choice="auto" aria-checked="true"><span class="codex-wb-theme-preview" data-preview-theme="auto"></span><span class="codex-wb-theme-caption" data-i18n="themeAuto">Auto</span></button>
    </div>`;
  doc.body.append(container);
  const select = container.querySelector('[data-theme-select]');
  let changes = 0;
  select.addEventListener('change', () => { changes += 1; });
  Theme.ensureOverleafThemeChoice(container, key => key);
  Theme.ensureOverleafThemeChoice(container, key => key);
  assert.deepEqual(select.options.map(option => option.value), ['dark', 'light', 'auto', 'overleaf']);
  const choices = container.querySelectorAll('[data-theme-choice="overleaf"]');
  assert.equal(choices.length, 1);
  assert.equal(choices[0].querySelector('.codex-wb-theme-caption').dataset.i18n, 'themeOverleaf');
  choices[0].click();
  assert.equal(select.value, 'overleaf');
  assert.equal(changes, 1);
  assert.equal(choices[0].getAttribute('aria-checked'), 'true');
  assert.equal(container.querySelector('[data-theme-choice="auto"]').getAttribute('aria-checked'), 'false');

  let stored = 'overleaf';
  const sourced = Theme.withPreferenceSource(() => stored);
  assert.equal(sourced.normalizeThemePreference('dark'), 'overleaf');
  stored = undefined;
  assert.equal(sourced.normalizeThemePreference('light'), 'light');
  assert.equal(Theme.normalizeThemePreference('overleaf'), 'overleaf');
});

test('new profiles start matching Overleaf in the browser language; existing choices are kept', async () => {
  const store = (initial, language) => {
    const storage = memoryStorage(initial);
    return { storage, store: GlobalPreferences.createStore(storage, { getUILanguage: () => language }) };
  };
  const chinese = await store({}, 'zh-CN').store.read();
  assert.equal(chinese.values.theme, 'overleaf');
  assert.equal(chinese.values.locale, 'zh');
  const english = await store({}, 'en-GB').store.read();
  assert.deepEqual([english.values.theme, english.values.locale], ['overleaf', 'en']);

  // Older profiles keep their stored or legacy values, whatever the browser language.
  const legacy = await store({ [GlobalPreferences.LEGACY_KEY]: { projects: {} } }, 'zh-CN').store.read();
  assert.deepEqual([legacy.values.theme, legacy.values.locale], ['dark', 'en']);
  const existing = { schemaVersion: 1, revision: 4, values: { ...GlobalPreferences.pick({ theme: 'light', locale: 'en' }) } };
  const kept = await store({ [GlobalPreferences.STORAGE_KEY]: existing }, 'zh-CN').store.read();
  assert.deepEqual([kept.values.theme, kept.values.locale, kept.revision], ['light', 'en', 4]);

  // The background store asks Chrome for the UI language, and the choice can be saved.
  let listener;
  const chromeApi = { storage: { local: memoryStorage() }, i18n: { getUILanguage: () => 'zh-TW' },
    runtime: { id: 'extension-id', onMessage: { addListener: fn => { listener = fn; } } } };
  const background = GlobalPreferences.installBackground(chromeApi);
  assert.equal(typeof listener, 'function');
  assert.equal((await background.read()).values.locale, 'zh');
  assert.equal((await background.patch({ theme: 'dark' })).values.theme, 'dark');
  assert.equal((await background.patch({ theme: 'overleaf' })).values.theme, 'overleaf');
});
