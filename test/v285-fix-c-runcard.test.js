'use strict';
// v2.8.5 FIX-C: run card display. The facts line and the Details say
// "Reviewed in Overleaf", a file chip that cannot open warns, the action note
// is a keyboard disclosure, Copy announces itself, a declined upload is a
// neutral outcome, and the integration glue (binary reasons, the scan-failed
// status and its catalog entry, the shared check glyph) is wired.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Transcript = require('../extension/src/shared/agentTranscript');
const I18n = require('../extension/src/shared/i18n');
const FailureReasons = require('../extension/src/shared/failureReasons');
const Settlement = require('../extension/src/shared/writebackSettlement');
const PanelIcons = require('../extension/src/shared/panelIcons');
const Renderer = require('../extension/src/content/markdownDomRenderer');
const Completion = require('../extension/src/content/runCompletionMeta');
const RunResultActions = require('../extension/src/content/runResultActions');
const RunFailureNotice = require('../extension/src/content/runFailureNotice');
const RunPresence = require('../extension/src/content/runPresence');
const RunRecoveryActions = require('../extension/src/content/runRecoveryActions');
const RunTimelineView = require('../extension/src/content/runTimelineView');

const ROOT = path.join(__dirname, '..');
const RUNTIME = fs.readFileSync(path.join(ROOT, 'extension/src/content/contentRuntime.js'), 'utf8');

// The small DOM from v285-runcard-display.test.js.
// A small DOM: nested innerHTML, text nodes, fragments, data-* reflection and
// the selectors these views use (compound, descendant, child, :scope).
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'path', 'rect', 'circle', 'line', 'polyline']);
const kebab = key => key.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase());
const camel = name => name.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
function detach(node) {
  const parent = node.parentNode;
  if (!parent) return;
  parent.childNodes.splice(parent.childNodes.indexOf(node), 1);
  node.parentNode = null;
}
function sibling(node, step) {
  const parent = node.parentNode;
  return parent ? parent.childNodes[parent.childNodes.indexOf(node) + step] || null : null;
}
class FakeText {
  constructor(value) { this.nodeType = 3; this.data = String(value); this.parentNode = null; }
  get textContent() { return this.data; }
  set textContent(value) { this.data = String(value ?? ''); }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get nextSibling() { return sibling(this, 1); }
  remove() { detach(this); }
}
function parseCompound(source) {
  const compound = { tag: '', classes: [], attrs: [], scope: false };
  const re = /^([a-zA-Z][\w-]*|\*)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]|(:scope)/g;
  let match;
  let consumed = 0;
  while ((match = re.exec(source)) && match[0]) {
    consumed += match[0].length;
    if (match[1]) compound.tag = match[1] === '*' ? '' : match[1].toLowerCase();
    else if (match[2]) compound.classes.push(match[2]);
    else if (match[3]) compound.attrs.push([match[3], match[4]]);
    else compound.scope = true;
  }
  if (consumed !== source.length) throw new Error('Unsupported selector: ' + source);
  return compound;
}
function parseSelector(selector) {
  return selector.split(',').map(group => group.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/)
    .map(token => token === '>' ? token : parseCompound(token)));
}
function matchCompound(el, compound, scope) {
  if (el?.nodeType !== 1) return false;
  if (compound.scope && el !== scope) return false;
  if (compound.tag && el.localName !== compound.tag) return false;
  if (compound.classes.some(name => !el.classList.contains(name))) return false;
  return compound.attrs.every(([name, value]) => el.hasAttribute(name) && (value === undefined || el.getAttribute(name) === value));
}
function matchParts(el, parts, index, scope) {
  if (!matchCompound(el, parts[index], scope)) return false;
  if (index === 0) return true;
  if (parts[index - 1] === '>') return matchParts(el.parentNode, parts, index - 2, scope);
  for (let up = el.parentNode; up; up = up.parentNode) if (matchParts(up, parts, index - 1, scope)) return true;
  return false;
}
class FakeElement {
  constructor(tag, doc) {
    this.nodeType = 1;
    this.localName = String(tag).toLowerCase();
    this.tagName = this.localName.toUpperCase();
    this.ownerDocument = doc;
    this.childNodes = [];
    this.parentNode = null;
    this.attrs = new Map();
    this.listeners = new Map();
    this.hidden = false; this.disabled = false; this.open = false; this.type = ''; this.value = ''; this.style = {};
    const attrs = this.attrs;
    const key = name => 'data-' + kebab(String(name));
    this.dataset = new Proxy({}, {
      get: (_target, name) => typeof name === 'string' ? attrs.get(key(name)) : undefined,
      set: (_target, name, value) => { attrs.set(key(name), String(value)); return true; },
      deleteProperty: (_target, name) => { attrs.delete(key(name)); return true; },
      has: (_target, name) => attrs.has(key(name)),
      ownKeys: () => [...attrs.keys()].filter(name => name.startsWith('data-')).map(name => camel(name.slice(5))),
      getOwnPropertyDescriptor: (_target, name) => attrs.has(key(name))
        ? { enumerable: true, configurable: true, value: attrs.get(key(name)) } : undefined
    });
    const names = () => new Set(this.className.split(/\s+/).filter(Boolean));
    this.classList = {
      add: (...list) => { const set = names(); list.forEach(name => set.add(name)); this.className = [...set].join(' '); },
      remove: (...list) => { const set = names(); list.forEach(name => set.delete(name)); this.className = [...set].join(' '); },
      contains: name => names().has(name),
      toggle: (name, force) => { const on = force ?? !names().has(name); this.classList[on ? 'add' : 'remove'](name); return on; }
    };
  }
  get className() { return this.attrs.get('class') || ''; }
  set className(value) { this.attrs.set('class', String(value)); }
  get title() { return this.attrs.get('title') || ''; }
  set title(value) { this.attrs.set('title', String(value)); }
  get id() { return this.attrs.get('id') || ''; }
  set id(value) { this.attrs.set('id', String(value)); }
  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes.at(-1) || null; }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children.at(-1) || null; }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get nextSibling() { return sibling(this, 1); }
  get previousSibling() { return sibling(this, -1); }
  get nextElementSibling() { let node = this.nextSibling; while (node && node.nodeType !== 1) node = sibling(node, 1); return node; }
  get isConnected() { return true; }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) {
    this.replaceChildren();
    if (String(value ?? '')) this.append(String(value));
  }
  get innerHTML() { return this.html || ''; }
  set innerHTML(html) {
    this.replaceChildren();
    this.html = String(html ?? '');
    const stack = [this];
    const re = /<!--[\s\S]*?-->|<\/([\w-]+)\s*>|<([\w-]+)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
    let match;
    while ((match = re.exec(this.html))) {
      const top = stack.at(-1);
      if (match[1]) { while (stack.length > 1 && stack.pop().localName !== match[1].toLowerCase()); continue; }
      if (match[5] !== undefined) { top.append(new FakeText(match[5].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'))); continue; }
      if (!match[2]) continue;
      const el = this.ownerDocument.createElement(match[2]);
      for (const attr of (match[3] || '').matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
        const value = attr[2] ?? attr[3] ?? attr[4] ?? '';
        el.setAttribute(attr[1], value);
        if (attr[1] === 'hidden') el.hidden = true;
        if (attr[1] === 'type') el.type = value;
      }
      top.append(el);
      if (!match[4] && !VOID_TAGS.has(el.localName)) stack.push(el);
    }
  }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  hasAttribute(name) { return this.attrs.has(name); }
  removeAttribute(name) { this.attrs.delete(name); }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  appendChild(node) { this.insertBefore(node, null); return node; }
  prepend(...nodes) { const first = this.firstChild; for (const node of nodes) this.insertBefore(node, first); }
  insertBefore(node, ref) {
    if (node == null) return node;
    if (typeof node === 'string') node = new FakeText(node);
    if (node.nodeType === 11) { for (const child of [...node.childNodes]) this.insertBefore(child, ref); return node; }
    detach(node);
    node.parentNode = this;
    const index = ref ? this.childNodes.indexOf(ref) : -1;
    if (index < 0) this.childNodes.push(node); else this.childNodes.splice(index, 0, node);
    return node;
  }
  before(...nodes) { for (const node of nodes) this.parentNode.insertBefore(node, this); }
  after(...nodes) { const ref = this.nextSibling; for (const node of nodes) this.parentNode.insertBefore(node, ref); }
  replaceWith(node) { this.parentNode.insertBefore(node, this); detach(this); }
  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.html = '';
    this.append(...nodes);
  }
  remove() { detach(this); }
  cloneNode(deep) {
    const copy = this.ownerDocument.createElement(this.localName);
    for (const [name, value] of this.attrs) copy.attrs.set(name, value);
    copy.hidden = this.hidden; copy.type = this.type;
    if (deep) for (const child of this.childNodes) copy.append(child.nodeType === 3 ? new FakeText(child.data) : child.cloneNode(true));
    return copy;
  }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) || []).filter(item => item !== fn)); }
  dispatch(type) {
    const event = { type, target: this, preventDefault() {}, stopPropagation() {} };
    return Promise.all((this.listeners.get(type) || []).map(fn => fn.call(this, event)));
  }
  focus() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; }
  matches(selector) { return parseSelector(selector).some(parts => matchParts(this, parts, parts.length - 1, this)); }
  closest(selector) { for (let node = this; node?.nodeType === 1; node = node.parentNode) if (node.matches(selector)) return node; return null; }
  querySelectorAll(selector) {
    const groups = parseSelector(selector);
    const found = [];
    const walk = node => {
      for (const child of node.children) {
        if (groups.some(parts => matchParts(child, parts, parts.length - 1, this))) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
function createDocument() {
  const doc = {
    createElement: tag => new FakeElement(tag, doc),
    createElementNS: (_ns, tag) => new FakeElement(tag, doc),
    createTextNode: value => new FakeText(value),
    createDocumentFragment: () => Object.assign(new FakeElement('#fragment', doc), { nodeType: 11 }),
    execCommand: () => false
  };
  doc.body = doc.createElement('body');
  return doc;
}

function withDocument(doc, work) {
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = doc;
  globalThis.window = { sessionStorage: { getItem: () => null, setItem() {} } };
  try { return work(); } finally { globalThis.document = previous.document; globalThis.window = previous.window; }
}
const txFor = locale => (en, zh) => locale === 'zh' ? zh : en;
const trFor = locale => (key, params) => I18n.t(locale, key, params);
function timeline(doc, locale, deps = {}) {
  const tr = trFor(locale), tx = txFor(locale);
  return RunTimelineView.create({
    I18n, FailureReasons, RunPresence, RunResultActions: RunResultActions.create({ tr, document: doc }),
    RunFailureNotice,
    RunGuidanceView: { getGuidanceText: () => '', reconcileGuidance() {} },
    tr, tx, rawTr: tr, rawTx: tx, getPanelBrandId: () => 'codex', getLocale: () => locale,
    getPanel: () => doc.createElement('div'), getState: () => ({ runs: [] }), formatElapsed: () => '0s', formatEventTime: () => '',
    cssEscape: value => value, sanitizeAssistantVisibleText: value => String(value || ''), sanitizeAssistantVisibleValue: value => value,
    renderMarkdownBlockText: (node, value) => { node.textContent = value; }, buildMarkdownInlineNodes: value => [String(value)],
    projectRunSettlement: Settlement.projectRunSettlement, trackedChangeInFlight: new Map(), getRunUndoCount: run => run.undoTrackedChanges?.length || 0,
    decorateCompletionReport() {}, renderAttachmentPreviewList() {},
    ...deps
  });
}

const ref = { key: 'native:' + JSON.stringify(['c1', 'insert', 21, 28, '7:1a:2b']), id: 'c1', path: 'main.tex' };
function trackedReportRun(locale) {
  const operation = { type: 'edit', path: 'main.tex', replaceAll: 'new' };
  const applyResult = { applied: [{ operation, result: { ok: true, changedDocument: true, verified: true } }], skipped: [] };
  const report = Transcript.buildHumanCompletionReport({ locale, status: 'completed', operations: [operation], applyResults: [applyResult],
    includeWriteResult: true, undoCount: 1, conclusion: 'Tightened the introduction.' });
  const event = { kind: 'report', title: report.title, status: report.status, detail: report.text, detailStructured: report.structured };
  const run = { id: 'reviewed', mode: 'auto', status: 'completed', runProjectId: 'p1', trackedChangeStatus: 'pending',
    undoTrackedChanges: [ref], undoExpectedFiles: [{ path: 'main.tex', content: 'x' }], appliedOperations: [operation],
    undoOperations: [], undoBaseFiles: [], events: [event], settlement: Settlement.settle({ operations: [operation], applyResult }).facts };
  return { run, event };
}

test('#3 a run handled in Overleaf\'s Review panel says so in the facts line and the Undo row', () => {
  for (const locale of ['en', 'zh']) {
    const tx = txFor(locale), label = I18n.t(locale, 'runReviewedInOverleaf');
    const rows = [{ key: 'writeResult', label: 'Write result', value: locale === 'zh' ? '已写入 1 项，跳过 0 项' : 'wrote 1 item, skipped 0 items' },
      { key: 'undo', label: 'Undo', value: locale === 'zh' ? '可撤销 1 条留痕改动' : '1 tracked change can be undone' }];
    const run = { id: 'r', trackedChangeStatus: 'pending' };
    const plain = Completion.summarizeCompletionMeta(rows, run, { tx }).facts.map(fact => fact.text);
    assert.ok(plain.includes(tx('Undo available', '可撤销')), locale);
    const facts = Completion.summarizeCompletionMeta(rows, run, { tx, reviewed: true }).facts.map(fact => fact.text);
    assert.ok(facts.includes(label), locale);
    assert.equal(facts.includes(tx('Undo available', '可撤销')), false, locale);

    // The rendered card: the facts summary and the Details row agree.
    const doc = createDocument();
    withDocument(doc, () => {
      const { run: tracked, event } = trackedReportRun(locale);
      const view = timeline(doc, locale, { isRunReviewedInOverleaf: () => true });
      const section = view.renderCompletionReport(event, tracked);
      const undoFact = section.querySelector('[data-fact="undo"]');
      assert.equal(undoFact?.textContent, label, locale);
      const undoRow = section.querySelector('[data-meta-key="undo"]');
      assert.equal(undoRow?.nextElementSibling?.textContent, label, locale);
      assert.doesNotMatch(section.querySelector('.run-final-answer__facts-sum').textContent, locale === 'zh' ? /可撤销/ : /Undo available/);
      for (const value of section.querySelectorAll('.run-final-answer__meta-value')) assert.doesNotMatch(value.textContent, /can be undone|可撤销/);
    });
  }
});

test('#5 a file chip that cannot open warns with a localized toast', async () => {
  for (const locale of ['en', 'zh']) {
    for (const [code, expected] of [['path_not_found', locale === 'zh' ? '当前 Overleaf 项目中找不到 gone.tex。' : 'gone.tex was not found in this Overleaf project.'],
      ['file_open_failed', locale === 'zh' ? '无法在编辑器中打开 gone.tex。' : 'Could not open gone.tex in the editor.']]) {
      const doc = createDocument(), toasts = [];
      const container = doc.createElement('div');
      const heading = doc.createElement('p'), list = doc.createElement('ul'), item = doc.createElement('li');
      heading.append(locale === 'zh' ? '修改：' : 'Changes:');
      item.append(locale === 'zh' ? 'gone.tex：编辑' : 'gone.tex: edit');
      list.append(item);
      container.append(heading, list);
      Renderer.decorateCompletionReport(container, { tx: txFor(locale), formatOperationType: type => type,
        openChangedFile: async () => ({ ok: false, code }), showToast: (message, options) => toasts.push([message, options]) });
      const button = container.querySelector('.run-change-receipt__open');
      await button.dispatch('click');
      assert.equal(button.dataset.status, 'failed');
      assert.equal(button.title, expected);
      assert.deepEqual(toasts, [[expected, { status: 'warning', key: 'run-change-receipt-open' }]], `${locale} ${code}`);
    }
  }
  // A slow editor still opened the file: no warning.
  const doc = createDocument(), toasts = [];
  const container = doc.createElement('div'), heading = doc.createElement('p'), list = doc.createElement('ul'), item = doc.createElement('li');
  heading.append('Changes:'); item.append('figures/plot.pdf: upload'); list.append(item); container.append(heading, list);
  Renderer.decorateCompletionReport(container, { formatOperationType: type => type, openChangedFile: async () => ({ ok: false, code: 'editor_not_ready' }),
    showToast: message => toasts.push(message) });
  await container.querySelector('.run-change-receipt__open').dispatch('click');
  assert.deepEqual(toasts, []);
  // The runtime passes its toast to the renderer.
  assert.match(RUNTIME, /openChangedFile: openProjectFileForFailure, showToast: showPluginToast/);
});

function actionCard(doc, run, locale) {
  const root = doc.createElement('article');
  root.innerHTML = '<div class="run-turn-meta"><button type="button" data-run-accept></button><button type="button" data-run-undo></button></div>';
  const view = timeline(doc, locale, { getState: () => ({ runs: [run] }), acceptRun() {}, undoRun() {}, isRunReviewedInOverleaf: () => false });
  const render = () => { view.configureAcceptButton(root, run); view.configureUndoButton(root, run); };
  render();
  return { root, render, parts: () => ({ accept: root.querySelector('[data-run-accept]'),
    note: root.querySelector('[data-run-action-note]'), detail: root.querySelector('[data-run-action-note-detail]') }) };
}

test('#6 the action note is a keyboard disclosure and describes the disabled Accept', () => {
  const captures = [{ path: 'main.tex', state: 'needs_review', reason: 'capture_expired' }];
  for (const locale of ['en', 'zh']) {
    const doc = createDocument();
    withDocument(doc, () => {
      const run = { id: 'r 2', status: 'completed', events: [], trackedChangeCaptures: captures.map(capture => ({ ...capture })) };
      const card = actionCard(doc, run, locale);
      let { accept, note, detail } = card.parts();
      assert.equal(note.localName, 'button', 'the note is focusable');
      assert.equal(note.type, 'button');
      assert.equal(note.getAttribute('aria-expanded'), 'false');
      assert.equal(note.getAttribute('aria-controls'), detail.id);
      assert.match(detail.id, /^codex-run-action-note-[\w-]+$/);
      assert.equal(detail.hidden, true);
      assert.equal(detail.textContent, accept.title, 'the explanation is the same text as the tooltip');
      assert.match(detail.textContent, locale === 'zh' ? /^无法在此接受/ : /^Accept is unavailable/);
      assert.equal(accept.getAttribute('aria-describedby'), detail.id);
      // Opening and closing by click (Enter and Space activate a button).
      note.dispatch('click');
      assert.equal(note.getAttribute('aria-expanded'), 'true');
      assert.equal(detail.hidden, false);
      // A re-render keeps the choice and a single explanation.
      card.render();
      ({ accept, note, detail } = card.parts());
      assert.equal(note.getAttribute('aria-expanded'), 'true');
      assert.equal(detail.hidden, false);
      assert.equal(card.root.querySelectorAll('[data-run-action-note-detail]').length, 1);
      note.dispatch('click');
      assert.equal(detail.hidden, true);

      // Once nothing needs explaining, the note and the description go away.
      run.trackedChangeCaptures = [];
      card.render();
      ({ accept, note, detail } = card.parts());
      assert.equal(note.hidden, true);
      assert.equal(detail.hidden, true);
      assert.equal(accept.getAttribute('aria-describedby'), null);
    });
  }
  // A copied run's note explains where its actions are without describing a hidden Accept.
  const doc = createDocument();
  withDocument(doc, () => {
    const copied = { id: 'fork', forkSnapshot: true, status: 'completed', changedDocument: true, events: [] };
    const { note, detail, accept } = actionCard(doc, copied, 'en').parts();
    assert.equal(note.dataset.kind, 'copied');
    assert.equal(detail.textContent, I18n.t('en', 'runForkActionsNoteTitle'));
    assert.equal(accept.getAttribute('aria-describedby'), null);
  });
});

function answerCard(doc, text) {
  const root = doc.createElement('section');
  root.innerHTML = '<div class="run-result-actions" hidden><button type="button" class="run-copy-action" data-run-copy hidden></button>'
    + '<button type="button" class="run-fork-action" data-run-fork hidden></button></div>'
    + '<div class="run-completion-report"><div class="run-final-answer"><p></p></div></div>';
  root.querySelector('.run-final-answer p').textContent = text;
  return root;
}

test('#10 Copy announces "Copied" through a polite status, and (d) shows the shared check glyph', async () => {
  for (const locale of ['en', 'zh']) {
    const doc = createDocument(), timers = [];
    const actions = RunResultActions.create({ tr: trFor(locale), document: doc,
      navigator: { clipboard: { writeText: async () => {} } }, showPluginToast() {},
      setTimeout: (fn, ms) => timers.push([fn, ms]) && timers.length, clearTimeout() {} });
    const root = answerCard(doc, 'The abstract is ready.');
    actions.configureResultActions(root, { id: 'r', status: 'completed' });
    const button = root.querySelector('[data-run-copy]');
    const status = root.querySelector('[data-run-copy-status]');
    assert.ok(status, 'the live region exists before the first copy');
    assert.equal(status.getAttribute('role'), 'status');
    assert.equal(status.getAttribute('aria-live'), 'polite');
    assert.ok(status.classList.contains('codex-sr-only'));
    assert.equal(status.textContent, '');
    await button.dispatch('click');
    assert.equal(status.textContent, I18n.t(locale, 'copied'));
    assert.equal(button.innerHTML, PanelIcons.svg('check'));
    timers.at(-1)[0]();
    assert.equal(status.textContent, '', 'cleared, so the next copy is announced again');
    // Re-rendering the actions reuses one live region.
    actions.configureResultActions(root, { id: 'r', status: 'completed' });
    assert.equal(root.querySelectorAll('[data-run-copy-status]').length, 1);
  }
  assert.match(PanelIcons.svg('check'), /<path d="m3\.5 8 3 3 6-6"\/>/);
  const source = fs.readFileSync(path.join(ROOT, 'extension/src/content/runResultActions.js'), 'utf8');
  assert.doesNotMatch(source, /<svg class="codex-glyph"[^']*m3\.5 8 3 3 6-6/, 'no inline copy of the check');
  // The timeline no longer takes the unused mode-label formatter.
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'extension/src/content/runTimelineView.js'), 'utf8'), /\bformatModeLabel\b/);
});

function declinedRun() {
  const operations = [{ type: 'edit', path: 'main.tex', replaceAll: 'new' },
    { type: 'binary-create', path: 'figures/plot.pdf', contentBase64: 'AA==' }];
  const failure = FailureReasons.normalizeWritebackFailure({ ok: false, code: 'binary_confirmation_rejected' }, operations[1]);
  const applyResult = { applied: [{ operation: operations[0], result: { ok: true, changedDocument: true, verified: true } }],
    skipped: [{ operation: operations[1], result: { ok: false, code: 'binary_confirmation_rejected', failure } }] };
  const settlement = Settlement.settle({ operations, applyResult }).facts;
  return { run: { id: 'declined', mode: 'auto', status: 'failed', events: [], settlement }, failure };
}

test('(c) a declined upload is a neutral outcome: header mark, facts line and no failure notice', () => {
  const { run, failure } = declinedRun();
  assert.ok(run.settlement.failures.length && run.settlement.failures.every(FailureReasons.isUserDeclinedFailure));
  for (const locale of ['en', 'zh']) {
    const tx = txFor(locale);
    const rows = [{ key: 'writeResult', value: locale === 'zh' ? '已写入 1 项，跳过 1 项' : 'wrote 1 item, skipped 1 item' }];
    const summary = Completion.summarizeCompletionMeta(rows, run, { tx, failed: true });
    const texts = summary.facts.map(fact => fact.text);
    assert.equal(texts.includes(tx('Write incomplete', '写入未完成')), false, locale);
    assert.ok(texts.includes(tx('Wrote 1 edit', '已写入 1 项修改')), locale);
    assert.ok(texts.includes(tx('1 skipped by you', '已按你的选择跳过 1 项')), locale);
    assert.equal(summary.facts.some(fact => fact.tone), false, 'no warning or failure tone');
    assert.equal(summary.open, false);
    // A real failure next to a declined one is still incomplete.
    const mixed = { ...run, settlement: { ...run.settlement, failures: [...run.settlement.failures,
      FailureReasons.normalizeWritebackFailure({ ok: false, code: 'write_operation_failed' }, { type: 'edit', path: 'intro.tex' })] } };
    assert.equal(Completion.summarizeCompletionMeta(rows, mixed, { tx, failed: true }).facts[0].text, tx('Write incomplete', '写入未完成'));

    // No error notice for the user's own choice; a real failure still gets one.
    const doc = createDocument();
    const notice = RunFailureNotice.create({ tr: trFor(locale), I18n, getLocale: () => locale, projectRunSettlement: Settlement.projectRunSettlement, document: doc });
    const report = doc.createElement('section');
    report.dataset.status = 'failed';
    notice.append(report, { failure }, run);
    assert.equal(report.querySelector('.run-feedback'), null, locale);
    const failedReport = doc.createElement('section');
    failedReport.dataset.status = 'failed';
    notice.append(failedReport, { failure: mixed.settlement.failures[1] }, mixed);
    assert.ok(failedReport.querySelector('.run-feedback'), locale);
  }
  // The settled header gets a neutral mark, never an alert.
  const doc = createDocument();
  const presence = RunPresence.create({ tx: en => en, getLocale: () => 'en', document: doc, random: () => 0.4 });
  const status = doc.createElement('span');
  presence.paintSettled(status, { kind: 'declined', text: 'Skipped by you', elapsedMs: 4000 });
  assert.equal(status.dataset.presence, 'declined');
  assert.match(status.innerHTML, /M5 8h6/, 'the minus mark');
  assert.doesNotMatch(status.innerHTML, /M8 5v3\.5/, 'not the alert mark');
  assert.match(status.textContent, /Skipped by you/);
});

// Runs one real contentRuntime function against stubs, as v285-settings-skill-list.test.js does.
function runtimeFunction(name, sandbox) {
  const start = RUNTIME.indexOf(`  function ${name}(`);
  const end = RUNTIME.indexOf('\n  }\n', start);
  assert.ok(start > 0 && end > start, name + ' not found');
  return vm.runInNewContext(`(${RUNTIME.slice(start + 2, end + 4)})`, sandbox);
}

test('(a) the panel names binary uploads and replacements with the same words as the report', () => {
  for (const locale of ['en', 'zh']) {
    const format = runtimeFunction('formatOperationReason', { tx: txFor(locale), localizeVisibleReason: value => value });
    for (const [type, reasonKey] of [['binary-create', 'localWorkspaceBinaryCreate'], ['overwrite-binary', 'localWorkspaceBinaryOverwrite']]) {
      const operation = { type, path: 'figures/plot.pdf', reasonKey, reason: 'stored English fallback' };
      const text = format(operation);
      assert.notEqual(text, 'stored English fallback', `${locale} ${reasonKey}`);
      // The completion report words the same operation identically.
      const report = Transcript.buildHumanCompletionReport({ locale, operations: [operation], includeWriteResult: true,
        applyResults: [{ ok: true, applied: [{ operation, result: { ok: true } }], skipped: [] }] });
      assert.ok(report.structured.body.includes(locale === 'zh' ? `（${text}）` : `(${text})`), `${locale} ${reasonKey}`);
    }
    assert.equal(format({ reasonKey: 'localWorkspaceBinaryCreate' }), txFor(locale)('Uploaded a new file from the local workspace.', '从本地工作区上传了新文件。'));
    assert.equal(format({ reasonKey: 'localWorkspaceBinaryOverwrite' }), txFor(locale)('Replaced this file with the local workspace version.', '用本地工作区中的版本替换了这个文件。'));
  }
});

test('(b) a sensitive scan that could not run is a catalogued, resendable stop, not a review block', () => {
  const entry = FailureReasons.FAILURE_CODE_CATALOG.sensitive_scan_unavailable;
  assert.ok(entry);
  assert.equal(entry.stage, 'preflight');
  assert.equal(entry.fallbackUserMessage, I18n.t('en', 'failureReason_sensitive_scan_unavailable_user'));
  assert.equal(entry.fallbackNextAction, I18n.t('en', 'failureReason_sensitive_scan_unavailable_next'));
  const normalized = FailureReasons.normalizeFailureReason({ code: 'sensitive_scan_unavailable' });
  assert.equal(normalized.code, 'sensitive_scan_unavailable');
  for (const locale of ['en', 'zh']) {
    const localized = FailureReasons.localizeFailureReason(normalized, locale, key => I18n.t(locale, key));
    assert.equal(localized.userMessage, I18n.t(locale, 'failureReason_sensitive_scan_unavailable_user'));
  }

  // The card offers Edit & resend, as for a project lock.
  const doc = createDocument(), refill = [];
  const run = { id: 'scan', status: 'failed', task: 'Polish' };
  const actions = RunRecoveryActions.create({ document: doc, window: {}, tx: en => en, refillComposerForRetry: value => refill.push(value?.id),
    retryWriteback() {}, forceCancelStuckTaskForCurrentProject: async () => ({ ok: true }), getState: () => ({ runs: [run] }), getCurrentRunView: () => null });
  const report = doc.createElement('section');
  actions.appendRecoveryActionForFailure(report, { failure: { code: 'sensitive_scan_unavailable' } }, run);
  const buttons = report.querySelectorAll('[data-recovery-for]');
  assert.deepEqual(buttons.map(button => button.dataset.recoveryAction), ['edit-resend']);

  // The run's stop status names the unfinished check; real findings still ask for review.
  for (const locale of ['en', 'zh']) {
    const status = runtimeFunction('sensitiveStopStatus', { tx: txFor(locale) });
    const scanOnly = { blocked: true, scanFailed: true, findings: [{ detectorId: 'mirror-sensitive-scan-unavailable' }] };
    assert.equal(status(scanOnly), txFor(locale)('Stopped: the sensitive content check did not finish', '已停止：敏感内容检查未完成'));
    assert.equal(status({ blocked: true, findings: [{ detectorId: 'private-key' }] }), txFor(locale)('Blocked: sensitive content review required', '已阻止：需要处理敏感内容'));
    assert.equal(status({ blocked: true, scanFailed: true, findings: [{ detectorId: 'mirror-sensitive-scan-unavailable' }, { detectorId: 'private-key' }] }),
      txFor(locale)('Blocked: sensitive content review required', '已阻止：需要处理敏感内容'));
  }
  assert.doesNotMatch(RUNTIME, /finishRunView\(tx\('Blocked: sensitive content review required'/);
  assert.equal(RUNTIME.match(/finishRunView\(sensitiveStopStatus\(/g)?.length, 2);
});
