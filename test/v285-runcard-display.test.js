'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Transcript = require('../extension/src/shared/agentTranscript');
const ActivityModel = require('../extension/src/shared/runActivityModel');
const LineReferences = require('../extension/src/shared/lineReferences');
const I18n = require('../extension/src/shared/i18n');
const FailureReasons = require('../extension/src/shared/failureReasons');
const Session = require('../extension/src/shared/sessionState');
const Storage = require('../extension/src/shared/storageDb');
const Settlement = require('../extension/src/shared/writebackSettlement');
const Completion = require('../extension/src/content/runCompletionMeta');
const RunResultActions = require('../extension/src/content/runResultActions');
const RunTimelineView = require('../extension/src/content/runTimelineView');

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
// Objects built inside a vm context have another realm's prototype.
const plain = value => JSON.parse(JSON.stringify(value));
const notesOf = row => row.querySelectorAll('.run-workflow-tool-note').map(note => note.textContent);
function directRow(group) {
  return group.querySelector('.run-workflow-tool-body').children;
}

function loadSummary(doc) {
  const window = { sessionStorage: { getItem: () => null, setItem() {} } };
  const file = path.join(__dirname, '../extension/src/content/runActivitySummary.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { window, document: doc, globalThis: window }, { filename: file });
  return window.CodexOverleafRunActivitySummary;
}
function mountCard(run, { locale = 'en', open, presence } = {}) {
  const doc = createDocument();
  const Summary = loadSummary(doc);
  const tx = (en, zh) => locale === 'zh' ? zh : en;
  const labels = [];
  const view = Summary.create({ RunActivityModel: ActivityModel, tx, rawTx: tx, formatElapsed: ms => Math.round(ms / 1000) + 's',
    formatEventTime: value => String(value).slice(11, 16),
    renderMarkdownBlockText(node, value) { node.textContent = value; }, findRunRecord: () => run,
    getFinishedRun: candidate => Completion.projectFinishedRun(candidate, locale, { projectRunSettlement: Settlement.projectRunSettlement }),
    presence: presence || { paintRunning: (_el, input) => labels.push(input.label), paintSettled() {} } });
  const root = doc.createElement('section');
  root.innerHTML = '<details data-run-process><summary data-run-process-summary><span data-run-status></span></summary></details>'
    + '<div data-run-events></div><div data-run-report></div>';
  root.dataset.runId = run.id;
  view.mount(root, run);
  if (open) {
    // A click on the summary records the choice that later renders keep.
    const process = root.querySelector('[data-run-process]');
    process.querySelector('summary').dispatch('click');
    process.open = true;
    process.dispatch('toggle');
    view.update({ root, recordId: run.id });
  }
  return { root, view, labels, doc };
}
function roundtrip(run) {
  const state = Session.normalizePanelState({ activeSessionId: 's', sessions: [{ id: 's', projectId: 'p', runs: [run] }] });
  const row = Storage.buildSessionRecord(Session.prepareStateForStorage(state).sessions[0], { preserveRunActionPayload: true });
  return Session.normalizePanelState({ activeSessionId: 's', sessions: [JSON.parse(JSON.stringify(row))] }).sessions[0].runs[0];
}
let clock = Date.parse('2026-12-29T10:00:00Z');
function liveEvent(nativeEvent, locale = 'en') {
  const event = Transcript.mapAgentEventToActivity(nativeEvent, { locale });
  return { ...event, timestamp: new Date(clock += 1000).toISOString(), activity: ActivityModel.capture(event) };
}
function commandEvent(id, { command, output = '', exitCode = 0, actions, status }) {
  return liveEvent({ type: 'codex.session.event', detail: { method: 'item/completed', params: { threadId: 't', turnId: 'u',
    item: { id, type: 'commandExecution', command, aggregatedOutput: output, exitCode,
      status: status || (exitCode ? 'failed' : 'completed'), commandActions: actions } } } });
}
const searchNoMatch = id => commandEvent(id, { command: 'rg -n "missing phrase" .', exitCode: 1,
  actions: [{ type: 'search', query: 'missing phrase', path: '.' }] });
const readOk = id => commandEvent(id, { command: 'sed -n 1,40p main.tex', output: '\\section{Intro}',
  actions: [{ type: 'read', name: 'main.tex', path: 'main.tex' }] });
function askReport() {
  const report = Transcript.buildHumanCompletionReport({ status: 'completed', conclusion: 'All good.', includeWriteResult: false });
  return { kind: 'report', title: report.title, status: report.status, detail: report.text, detailStructured: report.structured,
    timestamp: new Date(clock += 1000).toISOString() };
}

test('a stored no-match search shows a finished search, and does not turn its Explore group red', () => {
  const search = searchNoMatch('c1');
  assert.equal(search.activity.state, 'failed');
  assert.equal(ActivityModel.isEmptySearch(search.activity), true);
  // A failed read with output, or a piped command with exit 1, is not a no-match search.
  assert.equal(ActivityModel.isEmptySearch({ ...search.activity, output: 'rg: regex parse error' }), false);
  assert.equal(ActivityModel.isEmptySearch({ ...search.activity, kind: 'command' }), false);
  const stored = roundtrip({ id: 'no-match', mode: 'ask', status: 'completed', startedAt: search.timestamp,
    events: [search, readOk('c2'), askReport()] });
  assert.ok(!stored.events[0].technicalDetail, 'history keeps only the activity facts');
  for (const [locale, title] of [['en', 'Search complete: no clearly relevant lines found.'], ['zh', '搜索完成，没有找到明显相关线索。']]) {
    const { root } = mountCard(stored, { locale, open: true });
    const group = root.querySelector('.run-workflow-tool');
    assert.equal(group.dataset.state, 'completed');
    const [searchRow] = directRow(group);
    assert.equal(searchRow.dataset.state, 'completed');
    assert.deepEqual(notesOf(searchRow), [title]);
  }
});

test('a successful run mutes model-local tool failures and keeps rows that need the user red', () => {
  const missing = commandEvent('c1', { command: 'cat missing.tex', output: 'cat: missing.tex: No such file or directory', exitCode: 1,
    actions: [{ type: 'read', name: 'missing.tex', path: 'missing.tex' }] });
  const latex = commandEvent('c3', { command: 'latexmk -pdf main.tex', output: 'Fatal error', exitCode: 12,
    actions: [{ type: 'unknown', cmd: 'latexmk -pdf main.tex' }] });
  const events = [missing, readOk('c2'), latex, askReport()];
  const { root } = mountCard({ id: 'muted', mode: 'ask', status: 'completed', events }, { open: true });
  const [group, compile] = root.querySelector('[data-run-events]').children;
  assert.equal(group.dataset.state, 'failed');
  assert.equal(group.dataset.muted, 'true', 'no failed-red Explore group in a successful run');
  const [failedRead] = directRow(group);
  assert.equal(failedRead.dataset.muted, 'true');
  assert.ok(!notesOf(failedRead).includes('Local check did not finish normally.'), 'the row already says Failed');
  assert.ok(notesOf(failedRead).includes('Exit code: 1'));
  assert.equal(compile.dataset.state, 'failed');
  assert.equal(compile.dataset.muted, 'false', 'a failed LaTeX run is a notice and keeps its colour');
  const failedRun = mountCard({ id: 'failed', mode: 'ask', status: 'failed', events: events.slice(0, 3) }, { open: true }).root;
  assert.equal(failedRun.querySelector('.run-workflow-tool').dataset.muted, 'false');
});

test('a streaming answer shows a Writing peek row and header label', () => {
  const thought = { kind: 'stream', streamRole: 'reasoning', streamKey: 'reasoning:r1', status: 'completed',
    title: 'Checking the introduction', timestamp: new Date(clock += 1000).toISOString() };
  const answer = 'The introduction motivates the problem well. '.repeat(5) + 'Final sentence of the streamed answer.';
  const message = { kind: 'stream', streamRole: 'assistant', streamKey: 'agent:m1', status: 'running', title: answer,
    timestamp: new Date(clock += 1000).toISOString() };
  for (const [locale, label, header] of [['en', 'Writing…', 'Writing'], ['zh', '撰写中…', '撰写中']]) {
    const { root, labels } = mountCard({ id: 'writing', mode: 'ask', status: 'running', events: [thought, message] }, { locale });
    const row = root.querySelectorAll('.run-peek-row').at(-1);
    assert.equal(row.dataset.kind, 'message');
    assert.equal(row.querySelector('.run-peek-label').textContent, label);
    assert.equal(row.querySelector('.run-peek-lead').textContent, '…' + answer.slice(-90));
    assert.deepEqual(plain(labels.at(-1)), { kind: 'stage', text: header });
  }
});

test('waiting for the Overleaf save is named in the live header', () => {
  const sync = state => ({ title: 'Syncing approved changes to Overleaf.', status: state === 'running' ? 'running' : 'completed',
    timestamp: new Date(clock += 1000).toISOString(),
    activity: { v: 1, kind: 'sync', id: 'overleaf-writeback:1', state, paths: ['main.tex'], ...(state === 'running' ? {} : { written: 1, skipped: 0 }) } });
  const running = { id: 'save', mode: 'auto', status: 'running', events: [readOk('c1'), sync('running')] };
  assert.equal(ActivityModel.project(running).confirmingSave, false);
  assert.deepEqual(plain(mountCard(running).labels.at(-1)), { kind: 'stage', text: 'Syncing changes to Overleaf' });
  const saving = { ...running, events: [...running.events, sync('completed')] };
  assert.equal(ActivityModel.project(saving).confirmingSave, true);
  assert.deepEqual(plain(mountCard(saving).labels.at(-1)), { kind: 'stage', text: 'Confirming Overleaf saved' });
  assert.deepEqual(plain(mountCard(saving, { locale: 'zh' }).labels.at(-1)), { kind: 'stage', text: '正在确认 Overleaf 已保存' });
});

test('plan updates are localized with progress and an unfinished plan stays in the peek', () => {
  const steps = [{ step: 'Read the introduction', status: 'completed' }, { step: 'Draft the abstract', status: 'in_progress' },
    { step: 'Check references', status: 'pending' }];
  const planEvent = locale => liveEvent({ type: 'codex.session.event', detail: { method: 'turn/plan/updated',
    params: { threadId: 't', turnId: 'u', plan: steps } } }, locale);
  for (const locale of ['en', 'zh']) {
    const detail = Object.values(planEvent(locale).detail).join('\n');
    assert.doesNotMatch(detail, /in_progress|inProgress/);
    assert.match(detail, locale === 'en' ? /^In progress: Draft the abstract$/m : /^进行中：Draft the abstract$/m);
  }
  // Stored rows keep the raw "status: step" record; the card localizes it on display.
  const plan = planEvent('en');
  assert.match(plan.activity.output, /in_progress: Draft the abstract/);
  assert.deepEqual(ActivityModel.planProgress(ActivityModel.planSteps(plan.activity)),
    { done: 1, total: 3, current: 'Draft the abstract', finished: false });
  for (const locale of ['en', 'zh']) {
    const { root } = mountCard({ id: 'plan', mode: 'ask', status: 'completed', events: [plan, askReport()] }, { locale, open: true });
    const row = root.querySelector('.run-workflow-tool[data-kind="plan"]');
    assert.equal(row.querySelector('.run-workflow-tool-target').textContent, '1/3 · Draft the abstract');
    const lines = row.querySelectorAll('.run-workflow-plan-step').map(line => line.textContent);
    assert.equal(lines.length, 3);
    assert.ok(lines.every(line => !/in_progress|pending:|completed:/.test(line)));
    assert.equal(lines[1], locale === 'en' ? 'In progress: Draft the abstract' : '进行中：Draft the abstract');
  }
  const later = ['c1', 'c2', 'c3', 'c4'].map(readOk).map((event, index) => ({ ...event,
    activity: { ...event.activity, scope: JSON.stringify(['t', 'u' + index]) } }));
  const { root } = mountCard({ id: 'plan-live', mode: 'ask', status: 'running', events: [planEvent('en'), ...later] });
  const rows = root.querySelectorAll('.run-peek-row');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].querySelector('.run-peek-label').textContent, 'Plan');
  assert.equal(rows[0].querySelector('.run-peek-lead').textContent, '1/3 · Draft the abstract');
  assert.equal(root.querySelector('.run-peek').dataset.pinnedFirst, 'true');
});

function timelineHarness(runs, locale = 'en') {
  const doc = createDocument();
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = doc;
  globalThis.window = { sessionStorage: { getItem: () => null, setItem() {} } };
  const tr = (key, params) => I18n.t(locale, key, params);
  const tx = (en, zh) => locale === 'zh' ? zh : en;
  const panel = doc.createElement('div');
  const log = doc.createElement('div');
  log.dataset.log = '';
  panel.append(log);
  try {
    const timeline = RunTimelineView.create({
      I18n, FailureReasons, RunActivityModel: ActivityModel, RunActivitySummary: loadSummary(doc),
      RunGuidanceView: { reconcileGuidance() {}, getGuidanceText: () => '' },
      RunResultActions: RunResultActions.create({ tr, document: doc }),
      tr, tx, rawTr: tr, rawTx: tx, getPanelBrandId: () => 'codex', getLocale: () => locale,
      getPanel: () => panel, getState: () => ({ runs }), findRunRecord: id => runs.find(run => run.id === id),
      formatElapsed: () => '1s', formatEventTime: value => String(value).slice(11, 16), formatModeLabel: mode => mode,
      cssEscape: value => value, sanitizeAssistantVisibleText: value => String(value || ''), sanitizeAssistantVisibleValue: value => value,
      renderMarkdownBlockText: (node, value) => { node.textContent = value; }, renderAttachmentPreviewList() {}, decorateCompletionReport() {},
      projectRunSettlement: Settlement.projectRunSettlement, getRunUndoCount: () => 0
    });
    timeline.renderRunHistory();
  } finally {
    globalThis.document = previous.document;
    globalThis.window = previous.window;
  }
  return log;
}

test('run details move from the card-wide tooltip to the localized run header', () => {
  const run = { id: 'meta', mode: 'auto', model: 'gpt-5.4', reasoningEffort: 'xhigh', speedTier: 'fast', status: 'completed',
    startedAt: '2026-12-29T09:41:00.000Z', task: 'Polish the abstract', events: [readOk('c1'), askReport()] };
  for (const [locale, expected] of [
    ['en', ['Mode: Auto', 'Model: gpt-5.4', 'Reasoning effort: XHigh', 'Speed: Fast', 'Started 09:41']],
    ['zh', ['模式：自动写入', '模型：gpt-5.4', '推理强度：超高', '速度：快速', '开始于 09:41']]
  ]) {
    const card = timelineHarness([run], locale).querySelector('[data-run-id="meta"]');
    assert.equal(card.getAttribute('title'), null, 'the card root has no tooltip over the prompt and answer');
    assert.equal(card.querySelector('[data-run-status]').title, expected.join(' · '));
  }
});

test('a trimmed run keeps its trim note through mount, also while live, and counts N+ steps', () => {
  const events = Array.from({ length: 300 }, (_, index) => readOk('r' + index));
  const finished = { id: 'trimmed', mode: 'ask', status: 'completed', task: 'Long run', events, eventsTrimmed: true };
  const card = timelineHarness([finished]).querySelector('[data-run-id="trimmed"]');
  const note = card.querySelector('.run-workflow-trimmed');
  assert.ok(note, 'mounting the workflow view keeps the note');
  assert.equal(note.textContent, 'Earlier steps of this run were trimmed.');
  assert.equal(note.hidden, true, 'collapsed history shows only the header');
  const presence = { paintRunning() {}, paintSettled(el, facts) {
    el.replaceChildren();
    const steps = el.ownerDocument.createElement('span');
    steps.textContent = facts.steps + ' steps';
    el.append(steps);
  } };
  const settled = mountCard(finished, { open: true, presence }).root;
  assert.equal(settled.querySelector('.run-workflow-trimmed').hidden, false);
  assert.equal(settled.querySelector('[data-run-status]').textContent, '300+ steps');
  const live = mountCard({ ...finished, status: 'running' }, { open: true }).root;
  assert.equal(live.querySelector('.run-workflow-trimmed').hidden, false);
});

function answerCard(doc, text) {
  const root = doc.createElement('section');
  root.innerHTML = '<div class="run-result-actions" hidden><button type="button" class="run-copy-action" data-run-copy hidden></button>'
    + '<button type="button" class="run-fork-action" data-run-fork hidden></button></div>'
    + '<div class="run-completion-report"><div class="run-final-answer"><p></p></div></div>';
  root.querySelector('.run-final-answer p').textContent = text;
  return root;
}

test('Copy answer shows Copied with a check, reverts, and reports a failed copy', async () => {
  const doc = createDocument();
  const timers = [];
  const toasts = [];
  let fail = false;
  const copied = [];
  const actions = RunResultActions.create({ tr: (key, params) => I18n.t('en', key, params), document: doc,
    navigator: { clipboard: { writeText: async value => { if (fail) throw new Error('denied'); copied.push(value); } } },
    showPluginToast: (text, options) => toasts.push([text, options]),
    setTimeout: (fn, ms) => timers.push([fn, ms]) && timers.length, clearTimeout() {} });
  const root = answerCard(doc, 'The abstract is ready.');
  actions.configureResultActions(root, { id: 'r', status: 'completed' });
  const button = root.querySelector('[data-run-copy]');
  assert.equal(button.getAttribute('aria-label'), 'Copy conclusion');
  const idleIcon = button.innerHTML;
  await button.dispatch('click');
  assert.deepEqual(copied, ['The abstract is ready.']);
  assert.equal(button.dataset.copied, 'true');
  assert.equal(button.getAttribute('aria-label'), 'Copied');
  assert.equal(button.title, 'Copied');
  assert.notEqual(button.innerHTML, idleIcon);
  assert.equal(timers.at(-1)[1], 1500);
  timers.at(-1)[0]();
  assert.equal(button.dataset.copied, undefined);
  assert.equal(button.getAttribute('aria-label'), 'Copy conclusion');
  assert.equal(button.innerHTML, idleIcon);
  fail = true;
  await button.dispatch('click');
  assert.deepEqual(toasts, [['Could not copy conclusion', { status: 'failed' }]]);
  assert.equal(button.dataset.copied, undefined);
  assert.equal(button.getAttribute('aria-label'), 'Copy conclusion');
});

function loadMarkdownText(doc, deps = {}, globals = {}) {
  const sandbox = { document: doc, console, URL, setTimeout, clearTimeout, ...globals };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.markdownit = require('../extension/vendor/markdown-it/markdown-it.min.js');
  sandbox.CodexOverleafMarkdownDomRenderer = require('../extension/src/content/markdownDomRenderer');
  sandbox.CodexOverleafMathText = require('../extension/src/content/mathText');
  const file = path.join(__dirname, '../extension/src/content/markdownText.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox.CodexOverleafMarkdownText.create({ LineReferences, getCurrentProjectReferenceFiles: () => [{ path: 'main.tex', kind: 'text' }],
    getCurrentProjectMathSources: () => [], recordRenderingDiagnostic() {}, ...deps });
}

test('fenced code blocks get a copy control beside the block with the same copied feedback', async () => {
  const doc = createDocument();
  const timers = [];
  const toasts = [];
  const copied = [];
  let fail = false;
  const markdown = loadMarkdownText(doc, { tx: en => en, showPluginToast: (text, options) => toasts.push([text, options]) }, {
    navigator: { clipboard: { writeText: async value => { if (fail) throw new Error('denied'); copied.push(value); } } },
    setTimeout: fn => timers.push(fn), clearTimeout() {}
  });
  const answer = doc.createElement('div');
  answer.className = 'run-final-answer';
  markdown.renderMarkdownBlockText(answer, 'Use this:\n\n```tex\n\\section{Intro}\n```', { streaming: false });
  const wrap = answer.querySelector('.run-code-block-wrap');
  assert.ok(wrap, 'the code block is wrapped with its control');
  const pre = wrap.querySelector('pre.run-code-block');
  const button = wrap.querySelector('button.run-code-copy');
  assert.equal(button.parentNode, wrap);
  assert.equal(pre.querySelector('button'), null, 'the control is never inside <pre>');
  assert.equal(RunResultActions.extractNodeText(answer), 'Use this:\n\n\\section{Intro}\n');
  await button.dispatch('click');
  assert.deepEqual(copied, ['\\section{Intro}\n']);
  assert.equal(button.dataset.copied, 'true');
  assert.equal(button.getAttribute('aria-label'), 'Copied');
  timers.at(-1)();
  assert.equal(button.dataset.copied, undefined);
  assert.equal(button.getAttribute('aria-label'), 'Copy code');
  fail = true;
  await button.dispatch('click');
  assert.deepEqual(plain(toasts), [['Could not copy the code.', { status: 'failed' }]]);
});

test('a code block copy announces Copied through a polite status that never joins the answer text', async () => {
  const PanelIcons = require('../extension/src/shared/panelIcons');
  const doc = createDocument();
  const timers = [];
  let locale = 'en';
  const markdown = loadMarkdownText(doc, { tx: (en, zh) => locale === 'zh' ? zh : en, PanelIcons, showPluginToast() {} }, {
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: fn => timers.push(fn), clearTimeout() {}
  });
  const answer = doc.createElement('div');
  answer.className = 'run-final-answer';
  markdown.renderMarkdownBlockText(answer, 'Use this:\n\n```tex\n\\section{Intro}\n```', { streaming: false });
  const wrap = answer.querySelector('.run-code-block-wrap');
  const button = wrap.querySelector('button.run-code-copy');
  const status = wrap.querySelector('[data-code-copy-status]');
  assert.ok(status, 'the status exists before any click');
  assert.equal(status.previousSibling, button, 'it sits right after the button');
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(status.getAttribute('aria-live'), 'polite');
  assert.ok(status.classList.contains('codex-sr-only'));
  assert.equal(status.textContent, '');
  const before = RunResultActions.extractNodeText(answer);

  await button.dispatch('click');
  assert.equal(status.textContent, 'Copied');
  assert.equal(button.innerHTML, PanelIcons.svg('check'), 'the shared check icon');
  assert.equal(RunResultActions.extractNodeText(answer), before, 'Copy answer never copies the announcement');
  timers.at(-1)();
  assert.equal(status.textContent, '', 'cleared so the next copy is announced again');
  locale = 'zh';
  await button.dispatch('click');
  assert.equal(status.textContent, '已复制');
});

test('line-reference pills are localized and a failed jump says why', async () => {
  const doc = createDocument();
  let locale = 'en';
  let reply = { ok: true };
  const toasts = [];
  const markdown = loadMarkdownText(doc, { tx: (en, zh) => locale === 'zh' ? zh : en,
    callPageBridge: async () => reply, showPluginToast: text => toasts.push(text) });
  const pill = () => markdown.buildMarkdownInlineNodes('See main.tex:12 for details.').find(node => node.classList?.contains('codex-line-reference'));
  assert.equal(pill().getAttribute('aria-label'), 'Open main.tex line 12');
  locale = 'zh';
  assert.equal(pill().getAttribute('aria-label'), '打开 main.tex 第 12 行');
  assert.equal(pill().title, '打开 main.tex 第 12 行');
  const cases = [
    [{ ok: false, code: 'line_out_of_range', path: 'main.tex', line: 12, lineCount: 5 },
      'Line 12 is past the end of main.tex, which has 5 lines.', '第 12 行超出了 main.tex 的范围（共 5 行）。'],
    [{ ok: false, code: 'path_not_found', path: 'main.tex' },
      'main.tex was not found in this Overleaf project.', '当前 Overleaf 项目中找不到 main.tex。'],
    [{ ok: false, code: 'editor_not_ready', path: 'main.tex' },
      'main.tex opened, but the Overleaf editor was not ready in time. Try again.', 'main.tex 已打开，但 Overleaf 编辑器没有及时就绪，请重试。'],
    [{ ok: false, error: 'Page bridge timed out' }, 'Could not open that referenced line.', '无法打开引用的行。']
  ];
  for (const [result, en, zh] of cases) {
    for (const [language, expected] of [['en', en], ['zh', zh]]) {
      locale = language;
      reply = result;
      const button = pill();
      await button.dispatch('click');
      assert.equal(toasts.at(-1), expected);
      assert.equal(button.title, expected);
      assert.equal(button.dataset.status, 'failed');
    }
  }
});
