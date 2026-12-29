'use strict';

// A small DOM for the v2.8.5 session tests: compound selectors with
// descendant combinators, dataset/attribute matching, focus, bubbling events
// with document capture listeners, and a childList MutationObserver.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function toDatasetKey(name) {
  return name.slice(5).replace(/-([a-z])/g, (_match, ch) => ch.toUpperCase());
}

function parseCompound(text) {
  const compound = { tag: '', classes: [], attrs: [] };
  const re = /([a-z][a-z0-9-]*)|\.([a-z0-9_-]+)|\[([a-z0-9-]+)(?:="([^"]*)")?\]/gi;
  let match;
  while ((match = re.exec(text))) {
    if (match[1]) compound.tag = match[1].toUpperCase();
    else if (match[2]) compound.classes.push(match[2]);
    else compound.attrs.push({ name: match[3], value: match[4] });
  }
  return compound;
}

function matchesCompound(element, compound) {
  if (compound.tag && element.tagName !== compound.tag) return false;
  const classes = String(element.className || '').split(/\s+/);
  if (!compound.classes.every(name => classes.includes(name))) return false;
  return compound.attrs.every(({ name, value }) => {
    const actual = element.getAttribute(name);
    if (actual === null) return false;
    return value === undefined || actual === value;
  });
}

function matchesSelector(element, selector) {
  return String(selector).split(',').some(part => {
    const compounds = part.trim().split(/\s+(?![^[]*\])/).map(parseCompound);
    let index = compounds.length - 1;
    if (!matchesCompound(element, compounds[index])) return false;
    let current = element.parentElement;
    index -= 1;
    while (index >= 0 && current) {
      if (matchesCompound(current, compounds[index])) index -= 1;
      current = current.parentElement;
    }
    return index < 0;
  });
}

function createDom() {
  const observers = [];
  let activeElement = null;
  const documentListeners = new Map();

  function notify(target) {
    for (const observer of observers) {
      if (observer.target === target && !observer.pending) {
        observer.pending = true;
        queueMicrotask(() => {
          observer.pending = false;
          if (observer.active) observer.callback([]);
        });
      }
    }
  }

  class FakeElement {
    constructor(tagName = 'div') {
      this.tagName = String(tagName).toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.parentElement = null;
      this.attributes = new Map();
      this.dataset = {};
      this.className = '';
      this.hidden = false;
      this.disabled = false;
      this.title = '';
      this.value = '';
      this.type = '';
      this.placeholder = '';
      this.open = false;
      this.scrollTop = 0;
      this._text = '';
      this._listeners = new Map();
      const classes = () => String(this.className || '').split(/\s+/).filter(Boolean);
      this.classList = {
        add: (...names) => { this.className = [...new Set([...classes(), ...names])].join(' '); },
        remove: (...names) => { this.className = classes().filter(name => !names.includes(name)).join(' '); },
        contains: name => classes().includes(name),
        toggle: (name, force) => {
          const on = force === undefined ? !classes().includes(name) : Boolean(force);
          if (on) this.classList.add(name); else this.classList.remove(name);
          return on;
        }
      };
    }
    set innerHTML(_value) { this.textContent = ''; }
    get innerHTML() { return ''; }
    get childNodes() { return this.children; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set textContent(value) {
      this._text = String(value ?? '');
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      notify(this);
    }
    get isConnected() {
      let current = this;
      while (current.parentElement) current = current.parentElement;
      return current === dom.root;
    }
    get nextElementSibling() {
      const siblings = this.parentElement?.children || [];
      return siblings[siblings.indexOf(this) + 1] || null;
    }
    get previousElementSibling() {
      const siblings = this.parentElement?.children || [];
      const index = siblings.indexOf(this);
      return index > 0 ? siblings[index - 1] : null;
    }
    get nextSibling() { return this.nextElementSibling; }
    setAttribute(name, value) {
      if (name.startsWith('data-')) this.dataset[toDatasetKey(name)] = String(value);
      else this.attributes.set(name, String(value));
    }
    getAttribute(name) {
      if (name === 'class') return this.className || null;
      if (name.startsWith('data-')) {
        const key = toDatasetKey(name);
        return Object.prototype.hasOwnProperty.call(this.dataset, key) ? this.dataset[key] : null;
      }
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      if (name.startsWith('data-')) delete this.dataset[toDatasetKey(name)];
      else this.attributes.delete(name);
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node == null) continue;
        if (typeof node === 'string') { this._text += node; continue; }
        node.remove();
        node.parentElement = this;
        this.children.push(node);
      }
      notify(this);
    }
    appendChild(node) { this.append(node); return node; }
    insertBefore(node, reference) {
      node.remove();
      node.parentElement = this;
      const index = reference ? this.children.indexOf(reference) : -1;
      if (index < 0) this.children.push(node);
      else this.children.splice(index, 0, node);
      notify(this);
      return node;
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    remove() {
      const parent = this.parentElement;
      if (!parent) return;
      parent.children = parent.children.filter(child => child !== this);
      this.parentElement = null;
      notify(parent);
    }
    insertAdjacentHTML() {}
    contains(node) {
      for (let current = node; current; current = current.parentElement) if (current === this) return true;
      return false;
    }
    matches(selector) { return matchesSelector(this, selector); }
    closest(selector) {
      for (let current = this; current; current = current.parentElement) if (current.matches(selector)) return current;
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
    addEventListener(type, listener) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(listener);
    }
    removeEventListener(type, listener) {
      this._listeners.set(type, (this._listeners.get(type) || []).filter(item => item !== listener));
    }
    focus() { activeElement = this; }
    blur() { if (activeElement === this) activeElement = null; }
    select() {}
    click() { return dispatch(this, 'click'); }
  }

  function dispatch(target, type, init = {}) {
    const event = {
      type, target, currentTarget: null, defaultPrevented: false, propagationStopped: false,
      ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; }
    };
    for (const listener of documentListeners.get(type) || []) {
      event.currentTarget = dom.document;
      listener(event);
    }
    for (let current = target; current && !event.propagationStopped; current = current.parentElement) {
      event.currentTarget = current;
      for (const listener of [...(current._listeners.get(type) || [])]) listener(event);
    }
    return event;
  }

  // Keyboard on the focused element; Enter on a button activates it, as in a browser.
  function keydown(key, init = {}) {
    const target = activeElement || dom.root;
    const event = dispatch(target, 'keydown', { key, ...init });
    if (!event.defaultPrevented && key === 'Enter' && target.tagName === 'BUTTON') target.click();
    return event;
  }

  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.active = false; this.pending = false; }
    observe(target) { this.target = target; this.active = true; observers.push(this); }
    disconnect() { this.active = false; }
  }

  const dom = {
    FakeElement,
    MutationObserver: FakeMutationObserver,
    root: new FakeElement('html'),
    document: {
      createElement: tag => new FakeElement(tag),
      addEventListener(type, listener) {
        if (!documentListeners.has(type)) documentListeners.set(type, []);
        documentListeners.get(type).push(listener);
      },
      get activeElement() { return activeElement; }
    },
    dispatch,
    keydown,
    get activeElement() { return activeElement; },
    flush: async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); }
  };
  return dom;
}

// The session header markup (panelRenderer.js) the switcher binds to.
function createPanel(dom) {
  const panel = new dom.FakeElement('section');
  dom.root.append(panel);
  const label = new dom.FakeElement('div');
  label.setAttribute('data-session-label', '');
  const trigger = new dom.FakeElement('button');
  trigger.setAttribute('data-session-menu-trigger', '');
  trigger.setAttribute('aria-expanded', 'false');
  const text = new dom.FakeElement('span');
  text.setAttribute('data-session-label-text', '');
  trigger.append(text);
  const input = new dom.FakeElement('input');
  input.setAttribute('data-session-rename-input', '');
  input.hidden = true;
  const menu = new dom.FakeElement('div');
  menu.className = 'codex-session-menu';
  menu.setAttribute('data-session-menu', '');
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  label.append(trigger, input, menu);
  const log = new dom.FakeElement('div');
  log.setAttribute('data-log', '');
  const task = new dom.FakeElement('textarea');
  task.setAttribute('data-task', '');
  panel.append(label, log, task);
  return { panel, trigger, menu, log, task };
}

function loadWindowModule(relPath, globals = {}) {
  const windowObj = globals.window || {};
  const filename = path.join(__dirname, '..', '..', relPath);
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'),
    { window: windowObj, queueMicrotask, setTimeout, clearTimeout, ...globals }, { filename });
  return windowObj;
}

// A real SessionManager + SessionMenuView over the fake panel. `tr` brands
// copy the way contentRuntime does, from the panel's active provider.
function createSessionManager(options = {}) {
  const I18n = require('../../extension/src/shared/i18n');
  const State = require('../../extension/src/shared/sessionState');
  const Db = require('../../extension/src/shared/storageDb');
  const AgentBrand = require('../../extension/src/shared/agentBrand');
  const dom = options.dom || createDom();
  const parts = createPanel(dom);
  const MenuView = loadWindowModule('extension/src/content/sessionMenuView.js').CodexOverleafSessionMenuView;
  const Manager = loadWindowModule('extension/src/content/sessionManager.js', { document: dom.document })
    .CodexOverleafSessionManager;
  const calls = { confirms: [], toasts: [], saves: [], native: [], menuOpened: 0 };
  const view = options.view || { state: options.state };
  const locale = options.locale || 'en';
  const brand = AgentBrand.brandIdForProvider(options.panelProviderId || 'builtin');
  const branded = text => AgentBrand.brandText(text, brand);
  const manager = Manager.create({
    SessionPanel: { update() {}, getDisplayTitle: (_instance, item) => item.title || item.task || 'New session' },
    SessionState: State,
    SessionMenuView: {
      create: deps => {
        const menu = MenuView.create({ ...deps, MutationObserver: dom.MutationObserver });
        const open = menu.openSessionMenu;
        return { ...menu, openSessionMenu: () => { calls.menuOpened += 1; open(); } };
      }
    },
    PanelIcons: {},
    StorageDb: options.StorageDb || { derivePrimaryStatusBadge: Db.derivePrimaryStatusBadge },
    getScope: options.getScope,
    isSessionBusy: options.isSessionBusy,
    tr: (key, params) => branded(I18n.t(locale, key, params)),
    tx: (en, zh) => branded(locale === 'zh' ? zh : en),
    showPluginConfirm: async config => {
      calls.confirms.push(config);
      return options.confirm ? options.confirm(config) : 'cancel';
    },
    showPluginToast: (message, toastOptions = {}) => calls.toasts.push({ message, ...toastOptions }),
    sendBackgroundNative: async request => {
      calls.native.push(request);
      return options.native ? options.native(request) : { ok: true, result: { removed: [] } };
    },
    saveState: async saveOptions => {
      calls.saves.push(saveOptions || {});
      return view.save ? view.save(saveOptions) : true;
    },
    saveStateSoon() {},
    readPanelInputs() {},
    applyStateToPanel() {},
    getPanel: () => parts.panel,
    getState: () => view.state,
    setState: next => { view.state = next; },
    getSessionPanelInstance: () => ({}),
    formatSessionTime: value => String(value || ''),
    ...(options.deps || {})
  });
  return { dom, ...parts, manager, calls, view };
}

module.exports = { createDom, createPanel, createSessionManager, loadWindowModule };
