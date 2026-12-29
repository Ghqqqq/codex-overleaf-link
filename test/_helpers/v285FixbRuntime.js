'use strict';

// The production content runtime over a small DOM, for fix-b toast tests.
// Same composition as test/v285-toast-notifications.test.js: the panel shim
// holds the real toast region markup and Settings can mount the real workbench.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const I18n = require('../../extension/src/shared/i18n');
const SessionState = require('../../extension/src/shared/sessionState');
const AgentBrand = require('../../extension/src/shared/agentBrand');
const PanelIcons = require('../../extension/src/shared/panelIcons');

// A small DOM: enough element behaviour for the toast region, the Settings
// workbench mount and the attachment controller, with simple CSS selectors.
function createDom() {
  const kebab = name => name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
  class Text {
    constructor(value) { this.nodeType = 3; this.textContent = String(value); this.parentNode = null; }
    remove() { this.parentNode?.removeChild(this); }
  }
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.childNodes = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.hidden = false;
      this.html = '';
      const element = this;
      this.dataset = new Proxy({}, {
        get: (_target, key) => typeof key === 'string' ? element.getAttribute('data-' + kebab(key)) ?? undefined : undefined,
        set: (_target, key, value) => { element.setAttribute('data-' + kebab(key), value); return true; },
        deleteProperty: (_target, key) => { element.removeAttribute('data-' + kebab(key)); return true; },
        has: (_target, key) => element.attributes.has('data-' + kebab(key))
      });
      this.classList = {
        add: (...names) => { element.className = [...new Set([...element.classNames(), ...names])].join(' '); },
        remove: (...names) => { element.className = element.classNames().filter(name => !names.includes(name)).join(' '); },
        contains: name => element.classNames().includes(name),
        toggle: (name, force) => {
          const on = force ?? !element.classList.contains(name);
          if (on) element.classList.add(name); else element.classList.remove(name);
          return on;
        }
      };
    }
    get ownerDocument() { return doc; }
    get className() { return this.getAttribute('class') || ''; }
    set className(value) { this.setAttribute('class', value); }
    classNames() { return this.className.split(/\s+/).filter(Boolean); }
    get id() { return this.getAttribute('id') || ''; }
    set id(value) { this.setAttribute('id', value); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    removeAttribute(name) { this.attributes.delete(name); }
    hasAttribute(name) { return this.attributes.has(name); }
    get children() { return this.childNodes.filter(node => node.nodeType === 1); }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children.at(-1) || null; }
    get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
    get isConnected() { let node = this; while (node.parentNode) node = node.parentNode; return node === doc.documentElement; }
    get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
    set textContent(value) { this.replaceChildren(String(value)); }
    get innerHTML() { return this.html; }
    set innerHTML(value) { this.replaceChildren(); this.html = String(value); }
    adopt(node) {
      if (typeof node === 'string') return [new Text(node)];
      if (node.tagName === '#FRAGMENT') return node.childNodes.splice(0).map(child => { child.parentNode = null; return child; });
      node.parentNode?.removeChild(node);
      return [node];
    }
    append(...nodes) {
      for (const node of nodes.flatMap(item => this.adopt(item))) { node.parentNode = this; this.childNodes.push(node); }
    }
    prepend(...nodes) {
      const adopted = nodes.flatMap(item => this.adopt(item));
      for (const node of adopted) node.parentNode = this;
      this.childNodes.unshift(...adopted);
    }
    before(...nodes) { this.parentNode.insertAt(this, nodes, 0); }
    after(...nodes) { this.parentNode.insertAt(this, nodes, 1); }
    insertAt(reference, nodes, offset) {
      const adopted = nodes.flatMap(item => this.adopt(item));
      for (const node of adopted) node.parentNode = this;
      this.childNodes.splice(this.childNodes.indexOf(reference) + offset, 0, ...adopted);
    }
    removeChild(node) { this.childNodes = this.childNodes.filter(child => child !== node); node.parentNode = null; return node; }
    remove() { this.parentNode?.removeChild(this); }
    replaceChildren(...nodes) {
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = [];
      this.html = '';
      this.append(...nodes);
    }
    contains(node) { while (node) { if (node === this) return true; node = node.parentNode; } return false; }
    descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
    matches(selector) { return parseList(selector).some(chain => matchChain(this, chain)); }
    closest(selector) { let node = this; while (node?.nodeType === 1) { if (node.matches(selector)) return node; node = node.parentNode; } return null; }
    querySelectorAll(selector) { return this.descendants().filter(node => node.matches(selector)); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { doc.activeElement = this; this.dispatchEvent(new Event('focusin', { bubbles: true })); }
    blur() { if (doc.activeElement === this) doc.activeElement = doc.body; }
    click() { this.dispatchEvent(new Event('click', { bubbles: true })); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    scrollIntoView() {}
    dispatchEvent(event) {
      super.dispatchEvent(event);
      if (event.bubbles && !event.cancelBubble && this.parentNode?.dispatchEvent) {
        // Re-dispatch a copy on the parent so bubbling listeners fire.
        const copy = new Event(event.type, { bubbles: true });
        if ('relatedTarget' in event) copy.relatedTarget = event.relatedTarget;
        this.parentNode.dispatchEvent(copy);
      }
      return true;
    }
  }
  function parseList(selector) {
    return selector.split(',').map(part => part.trim().split(/\s+/).map(parseCompound));
  }
  function parseCompound(text) {
    const parts = { tag: '', ids: [], classes: [], attrs: [] };
    const pattern = /(^[a-z][a-z0-9-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]/gi;
    for (const match of text.matchAll(pattern)) {
      if (match[1]) parts.tag = match[1].toUpperCase();
      else if (match[2]) parts.ids.push(match[2]);
      else if (match[3]) parts.classes.push(match[3]);
      else parts.attrs.push([match[4], match[5]]);
    }
    return parts;
  }
  function matchCompound(node, parts) {
    return (!parts.tag || node.tagName === parts.tag)
      && parts.ids.every(id => node.id === id)
      && parts.classes.every(name => node.classList.contains(name))
      && parts.attrs.every(([name, value]) => node.hasAttribute(name) && (value === undefined || node.getAttribute(name) === value));
  }
  function matchChain(node, chain) {
    if (!matchCompound(node, chain.at(-1))) return false;
    let rest = chain.slice(0, -1), ancestor = node.parentNode;
    while (rest.length && ancestor?.nodeType === 1) {
      if (matchCompound(ancestor, rest.at(-1))) rest = rest.slice(0, -1);
      ancestor = ancestor.parentNode;
    }
    return rest.length === 0;
  }
  const doc = {
    createElement: tag => new Element(tag),
    createElementNS: (_ns, tag) => new Element(tag),
    createDocumentFragment: () => new Element('#fragment'),
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  doc.documentElement = new Element('html');
  doc.body = new Element('body');
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;
  doc.defaultView = {
    Event,
    MutationObserver: class { observe() {} disconnect() {} },
    location: { pathname: '/project/0123456789abcdef01234567' }
  };
  return { document: doc, Element };
}

function createClock() {
  let now = 1_000_000, nextId = 1, armed = false;
  const timers = new Map();
  return {
    Date: { now: () => now },
    setTimeout(callback, delay = 0) {
      const id = nextId++;
      // Timers armed during runtime start-up belong to other subsystems.
      if (armed) timers.set(id, { at: now + Number(delay || 0), callback });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    arm() { armed = true; },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = target;
    }
  };
}

// The production runtime, composed with inert collaborators. The panel shim
// holds the real toast region markup; Settings mounts the real workbench.
function createRuntime(overrides = () => ({})) {
  const { document } = createDom();
  const clock = createClock();
  let inert;
  inert = new Proxy(() => inert, { get(_target, key) {
    if (key === 'then') return undefined;
    if (key === Symbol.toPrimitive) return () => '';
    if (key === Symbol.iterator) return function* () {};
    return inert;
  } });
  const withInert = value => new Proxy(value, { get: (target, key) => target[key] || inert });
  const panel = document.createElement('div');
  panel.id = 'codex-overleaf-panel';
  const settingsSlot = document.createElement('div');
  const main = document.createElement('div');
  main.dataset.main = '';
  const region = document.createElement('div');
  region.className = 'codex-toast-region';
  region.dataset.toastRegion = '';
  main.append(region);
  panel.append(settingsSlot, main);
  const callbacks = {}, mounted = new Error('composer mounted');
  const attachmentsSandbox = { window: {}, document };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../extension/src/content/composerAttachments'), 'utf8'), attachmentsSandbox);
  const ComposerAttachments = attachmentsSandbox.window.CodexOverleafComposerAttachments;
  const modules = withInert({
    SessionState, I18n, AgentBrand, PanelIcons,
    GlobalPreferencesController: { create: () => ({ initialize: () => new Promise(() => {}) }) },
    NativeCompatibilityController: { create(options) { callbacks.native = options; return inert; } },
    RecentProjects: { create(options) { callbacks.recent = options; return inert; } },
    WritingStyleSettings: { create(options) { callbacks.writingStyle = options; return inert; } },
    ComposerAttachments: { createComposerAttachmentController(options) {
      callbacks.appendPlainLog = options.appendPlainLog;
      callbacks.attachments = ComposerAttachments.createComposerAttachmentController(options);
      return callbacks.attachments;
    } },
    PanelRenderer: withInert({ create(options) { callbacks.renderer = options.callbacks; return { panelEl: panel, settingsSlot }; } }),
    ComposerPanel: { create() { throw mounted; } },
    ...overrides({ callbacks, withInert })
  });
  const window = { document, location: document.defaultView.location, addEventListener() {},
    setTimeout: clock.setTimeout, CodexOverleafModuleRegistry: { resolve: () => inert } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../extension/src/content/contentRuntime'), 'utf8'), {
    window, document, chrome: { runtime: { id: 'fixture', getManifest: () => ({}), onMessage: { addListener() {} } } },
    crypto: require('node:crypto').webcrypto, navigator: {}, Blob, URL, TextEncoder, AbortController,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, Date: clock.Date, console
  });
  window.CodexOverleafContentRuntime.init({ modules });
  assert.throws(() => callbacks.native.ensurePanelOpen(), error => error === mounted);
  clock.arm();
  const toasts = (target = region) => target.children.filter(node => node.classList.contains('codex-toast'));
  const text = toast => toast.querySelector('[data-toast-text]').textContent;
  return { document, panel, settingsSlot, region, clock, callbacks, toasts, text,
    show: callbacks.recent.showPluginToast, appendPlainLog: callbacks.appendPlainLog };
}

module.exports = { createDom, createClock, createRuntime };
