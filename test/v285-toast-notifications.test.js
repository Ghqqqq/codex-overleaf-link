'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const I18n = require('../extension/src/shared/i18n');
const SessionState = require('../extension/src/shared/sessionState');
const AgentBrand = require('../extension/src/shared/agentBrand');
const PanelIcons = require('../extension/src/shared/panelIcons');
const SettingsWorkbench = require('../extension/src/content/settingsWorkbench');
const WritingStyleSettings = require('../extension/src/content/writingStyleSettings');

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
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/composerAttachments'), 'utf8'), attachmentsSandbox);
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
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/contentRuntime'), 'utf8'), {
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

test('a keyed toast replaces the earlier one in place, including status, stickiness and timer', () => {
  const runtime = createRuntime();
  const { show, toasts, text, clock } = runtime;
  show('Session was not deleted.', { key: 'delete-session:a', status: 'warning', sticky: true });
  show('Unrelated note', { status: 'info' });
  show('Session deleted.', { key: 'delete-session:a', status: 'success' });
  assert.deepEqual(toasts().map(text), ['Session deleted.', 'Unrelated note']);
  const [replaced] = toasts();
  assert.equal(replaced.dataset.status, 'success');
  assert.equal(replaced.dataset.sticky, undefined);
  assert.equal(replaced.querySelector('.codex-toast-glyph'), null);
  clock.advance(5300);
  assert.deepEqual(toasts(), [], 'the replacement inherited a timer and is no longer sticky');

  show('First', { key: 'k', status: 'info' });
  show('Second', { key: 'k', status: 'failed', sticky: true });
  clock.advance(60_000);
  assert.deepEqual(toasts().map(text), ['Second']);
  show('', { key: 'k', dismiss: true });
  assert.deepEqual(toasts(), []);
});

test('overflow evicts the oldest non-sticky toast and keeps sticky ones', () => {
  const { show, toasts, text } = createRuntime();
  show('Sticky one', { status: 'warning', sticky: true });
  show('Transient one', { status: 'info' });
  show('Sticky two', { status: 'failed', sticky: true });
  show('Transient two', { status: 'info' });
  assert.deepEqual(toasts().map(text), ['Sticky one', 'Sticky two', 'Transient two']);
  show('Sticky three', { status: 'warning', sticky: true });
  assert.deepEqual(toasts().map(text), ['Sticky one', 'Sticky two', 'Sticky three']);
  // A transient toast never pushes out a sticky one; it may briefly be a fourth.
  show('Transient three', { status: 'info' });
  assert.deepEqual(toasts().map(text), ['Sticky one', 'Sticky two', 'Sticky three', 'Transient three']);
  show('Transient four', { status: 'info' });
  assert.deepEqual(toasts().map(text), ['Sticky one', 'Sticky two', 'Sticky three', 'Transient four']);
  // Only when every toast is sticky does the oldest sticky one go.
  show('Sticky four', { status: 'warning', sticky: true });
  assert.deepEqual(toasts().map(text), ['Sticky two', 'Sticky three', 'Sticky four']);
});

test('a repeated toast restarts its timer and hover or focus pauses it', () => {
  const { show, toasts, text, clock } = createRuntime();
  show('Could not refresh.', { status: 'info' });
  clock.advance(4000);
  show('Could not refresh.', { status: 'info' });
  assert.equal(toasts().length, 1);
  assert.match(text(toasts()[0]), /Could not refresh\..*2/);
  clock.advance(4000);
  assert.equal(toasts().length, 1, 'the repeat restarted the timer');
  clock.advance(1500);
  assert.equal(toasts().length, 0);

  show('Read me slowly.', { status: 'info' });
  const [toast] = toasts();
  clock.advance(3000);
  toast.dispatchEvent(new Event('mouseenter'));
  clock.advance(60_000);
  assert.equal(toasts().length, 1, 'hover pauses the timer');
  toast.dispatchEvent(new Event('mouseleave'));
  clock.advance(2100);
  assert.equal(toasts().length, 1, 'the remaining time resumes after the pointer leaves');
  clock.advance(200);
  assert.equal(toasts().length, 0);

  show('Focus me.', { status: 'info' });
  const [focused] = toasts();
  focused.querySelector('.codex-toast-close').focus();
  clock.advance(60_000);
  assert.equal(toasts().length, 1, 'keyboard focus pauses the timer');
  focused.dispatchEvent(Object.assign(new Event('focusout'), { relatedTarget: null }));
  clock.advance(5300);
  assert.equal(toasts().length, 0);
});

test('appendPlainLog with a failed status renders a labelled error that stays at least ten seconds', () => {
  const { appendPlainLog, toasts, clock } = createRuntime();
  appendPlainLog('Could not start Codex task.', 'failed');
  const [toast] = toasts();
  assert.equal(toast.dataset.status, 'failed');
  const glyph = toast.querySelector('.codex-toast-glyph');
  assert.ok(glyph, 'failed toasts carry a glyph');
  assert.ok(glyph.getAttribute('aria-label'), 'the glyph names the status for assistive technology');
  clock.advance(9900);
  assert.equal(toasts().length, 1);
  clock.advance(60_000);
  assert.equal(toasts().length, 0);
  appendPlainLog('Saved.');
  assert.equal(toasts()[0].dataset.status, 'info');
  assert.equal(toasts()[0].querySelector('.codex-toast-glyph'), null);
});

test('an oversized attachment names the file and the 12 MB limit as a warning', async () => {
  const { callbacks, toasts, text } = createRuntime();
  const file = { name: 'figures/results.pdf', type: 'application/pdf', size: 13 * 1024 * 1024, lastModified: 1 };
  callbacks.attachments.handleDrop({ preventDefault() {}, dataTransfer: { files: [file] } });
  await new Promise(resolve => setImmediate(resolve));
  const [toast] = toasts();
  assert.ok(toast, 'the attachment error is shown');
  assert.match(text(toast), /results\.pdf/);
  assert.match(text(toast), /12 MB/);
  assert.equal(toast.dataset.status, 'warning');
});

test('while Settings is open, toasts show inside the dialog and return to the panel when it closes', () => {
  const runtime = createRuntime();
  const { document, panel, settingsSlot, region, show, toasts, text } = runtime;
  const settings = document.createElement('div');
  settings.dataset.projectSettingsPanel = '';
  const status = document.createElement('div');
  status.dataset.projectSettingsStatus = '';
  const group = document.createElement('details');
  group.className = 'codex-set-group';
  group.dataset.setGroup = 'writing-style';
  settings.append(status, group);
  settingsSlot.append(settings);
  const workbench = SettingsWorkbench.mount({ container: settingsSlot, i18n: { tr: key => key },
    callbacks: {}, getProjectName: () => 'Paper' });
  panel.dataset.view = 'settings';
  workbench.show();
  const dialog = settingsSlot.querySelector('dialog');
  assert.equal(dialog.open, true);

  show('History cleared.', { status: 'success' });
  show('Could not clear history.', { status: 'failed', sticky: true });
  const inDialog = dialog.querySelector('[data-settings-toast-region]');
  assert.ok(inDialog, 'the dialog has its own toast region');
  assert.deepEqual(toasts(inDialog).map(text), ['History cleared.', 'Could not clear history.']);
  assert.deepEqual(toasts(region), []);

  workbench.hide();
  assert.deepEqual(toasts(region).map(text), ['History cleared.', 'Could not clear history.']);
  show('After closing', { status: 'info' });
  assert.equal(toasts(region).length, 3);
  assert.deepEqual(toasts(inDialog), []);
});

test('a storage notice shows once per problem and can show again after a successful save', async () => {
  let failing = true;
  const { callbacks, toasts, text } = createRuntime(({ withInert }) => ({
    StorageMigration: withInert({ savePanelPreference: async () => { if (failing) throw new Error('quota'); } })
  }));
  const persistWidth = () => callbacks.renderer.onWidthChange(420, { persist: true });
  await persistWidth();
  await persistWidth();
  assert.equal(toasts().length, 1, 'the same problem is reported once');
  assert.equal(toasts()[0].dataset.sticky, 'true');
  const notice = text(toasts()[0]);
  failing = false;
  await persistWidth();
  assert.deepEqual(toasts(), [], 'the stale notice is withdrawn once saving works');
  failing = true;
  await persistWidth();
  assert.deepEqual(toasts().map(text), [notice], 'a new failure is reported again');
});

function writingStyle(initialMeta, locale = 'en') {
  let meta = initialMeta;
  const toasts = [], opened = [];
  const settings = WritingStyleSettings.create({
    tx: (en, zh) => locale === 'zh' ? zh : en,
    getScope: () => ({ accountScopeId: 'account', projectId: 'project' }),
    request: async ({ method }) => method === 'writing-style.get'
      ? (meta instanceof Error ? { ok: false, error: { message: meta.message, code: meta.code } } : { ok: true, result: meta })
      : { ok: true, result: {} },
    toast: (text, options) => toasts.push({ text, ...options }),
    openWritingSettings: () => opened.push('writing')
  });
  return { settings, toasts, opened, setMeta: value => { meta = value; } };
}
const styleMeta = (fields = {}) => ({ enabled: true, ready: false, building: null, sources: [], sections: [], snapshot: null, ...fields });
const blockedError = reason => error => error.code === 'writing_style_not_ready' && error.reason === reason && error.notified === true;

test('an unfinished writing style blocks sending with a sticky, keyed notice that opens Settings → Writing', async () => {
  const { settings, toasts, opened, setMeta } = writingStyle(styleMeta());
  await settings.ensureLoaded();
  assert.throws(() => settings.capture(), blockedError('incomplete'));
  const [notice] = toasts;
  assert.equal(notice.key, 'writing-style-blocked');
  assert.equal(notice.sticky, true);
  assert.equal(notice.status, 'failed');
  assert.match(notice.text, /Settings → Writing/);
  assert.doesNotMatch(notice.text, /General/);
  notice.action.onClick();
  assert.deepEqual(opened, ['writing']);

  // Once the style is turned off, the stale notice is withdrawn and sending works.
  setMeta(styleMeta({ enabled: false }));
  await settings.ensureLoaded(true);
  assert.deepEqual(toasts.at(-1), { text: '', key: 'writing-style-blocked', dismiss: true });
  assert.equal(settings.capture(), null);
});

test('a writing style that is still being prepared is told apart from an unfinished one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const preparing = writingStyle(styleMeta({ building: { pid: 1, requestId: 'build' } }), 'zh');
  await preparing.settings.ensureLoaded();
  assert.throws(() => preparing.settings.capture(), blockedError('preparing'));
  const unfinished = writingStyle(styleMeta(), 'zh');
  await unfinished.settings.ensureLoaded();
  assert.throws(() => unfinished.settings.capture(), blockedError('incomplete'));
  const [waiting] = preparing.toasts, [incomplete] = unfinished.toasts;
  assert.equal(waiting.status, 'warning');
  assert.equal(waiting.key, 'writing-style-blocked');
  assert.equal(waiting.sticky, true);
  assert.notEqual(waiting.text, incomplete.text);
  for (const notice of [waiting, incomplete]) assert.match(notice.text, /设置 → 写作/);
});

test('older Native hosts that name the General page still map to Settings → Writing', async () => {
  const legacy = Object.assign(new Error('The saved writing skill changed. Rebuild it in General settings.'), { code: 'codex_run_failed' });
  const { settings } = writingStyle(legacy);
  await assert.rejects(settings.ensureLoaded(), error => /Settings → Writing/.test(error.message) && !/General/.test(error.message));
});

test('the runtime shows the writing-style block as a toast whose action opens Settings → Writing', async () => {
  const opened = [];
  const { callbacks, toasts, text, region } = createRuntime(({ callbacks, withInert }) => ({
    ProjectSettingsCoordinator: { create: () => withInert({ openCustomInstructionsSettings: () => opened.push('settings') }) },
    SettingsPanel: withInert({ create: () => withInert({ revealGroup: key => { opened.push(key); return null; } }) }),
    WritingStyleSettings: { create: deps => {
      callbacks.writingStyle = WritingStyleSettings.create({ ...deps,
        getScope: () => ({ accountScopeId: 'account', projectId: 'project' }),
        request: async () => ({ ok: true, result: styleMeta() }) });
      return callbacks.writingStyle;
    } }
  }));
  await callbacks.writingStyle.ensureLoaded();
  assert.throws(() => callbacks.writingStyle.capture(), blockedError('incomplete'));
  assert.throws(() => callbacks.writingStyle.capture(), blockedError('incomplete'));
  const [notice] = toasts();
  assert.equal(toasts().length, 1, 'a repeated block replaces its notice');
  assert.equal(notice.dataset.sticky, 'true');
  assert.equal(notice.dataset.status, 'failed');
  assert.match(text(notice), /Settings → Writing/);
  notice.querySelector('.codex-toast-action').click();
  assert.deepEqual(opened, ['settings', 'writing-style']);
  assert.deepEqual(toasts(region), []);
});
