'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Renderer = require('../extension/src/content/markdownDomRenderer');
const ResultActions = require('../extension/src/content/runResultActions');
const Completion = require('../extension/src/content/runCompletionMeta');
const Written = require('../extension/src/content/writtenChangesView');
const Writeback = require('../extension/src/content/writebackController');
const Transcript = require('../extension/src/shared/agentTranscript');
const Settlement = require('../extension/src/shared/writebackSettlement');
const I18n = require('../extension/src/shared/i18n');

// A small DOM: enough for the report decorator and the copy serializer.
const camel = name => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
function matchesCompound(element, selector) {
  const parsed = /^([a-z0-9]+)?((?:\.[\w-]+|\[[^\]]+\])*)$/i.exec(selector);
  if (!parsed) return false;
  if (parsed[1] && element.tagName !== parsed[1].toUpperCase()) return false;
  for (const part of parsed[2].match(/\.[\w-]+|\[[^\]]+\]/g) || []) {
    if (part.startsWith('.')) {
      if (!element.classList.contains(part.slice(1))) return false;
      continue;
    }
    const [, name, value] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part) || [];
    const actual = element.getAttribute(name);
    if (actual === null || (value !== undefined && actual !== value)) return false;
  }
  return true;
}
class FakeText {
  constructor(text, document) { this.nodeType = 3; this.data = String(text); this.parentNode = null; this.ownerDocument = document; }
  get textContent() { return this.data; }
  set textContent(value) { this.data = String(value); }
}
class FakeElement {
  constructor(tag, document) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.ownerDocument = document;
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = {};
    this.className = '';
  }
  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (...values) => { this.className = [...new Set([...names(), ...values])].join(' '); },
      contains: value => names().includes(value)
    };
  }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) { this.replaceChildren(...(String(value) ? [String(value)] : [])); }
  set innerHTML(value) { this.replaceChildren(); this.html = value; }
  get nextElementSibling() {
    const siblings = this.parentNode?.children || [];
    return siblings[siblings.indexOf(this) + 1] || null;
  }
  appendChild(node) {
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  append(...nodes) { for (const node of nodes) this.appendChild(typeof node === 'string' ? new FakeText(node, this.ownerDocument) : node); }
  removeChild(node) { this.childNodes = this.childNodes.filter(child => child !== node); node.parentNode = null; }
  insertBefore(node, reference) {
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    const index = this.childNodes.indexOf(reference);
    this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, node);
    return node;
  }
  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() { this.parentNode?.removeChild(this); }
  setAttribute(name, value) {
    if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = String(value);
    else this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    if (name === 'class') return this.className;
    if (name.startsWith('data-')) return this.dataset[camel(name.slice(5))] ?? null;
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  async click() {
    for (const listener of this.listeners.click || []) await listener({ type: 'click', stopPropagation() {} });
  }
  matches(selector) { return selector.split(',').some(part => matchesCompound(this, part.trim())); }
  closest(selector) {
    for (let node = this; node?.nodeType === 1; node = node.parentNode) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = node => { for (const child of node.children) { if (child.matches(selector)) found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
function createDocument() {
  const document = {};
  document.createElement = tag => new FakeElement(tag, document);
  document.createTextNode = text => new FakeText(text, document);
  return document;
}

// The browser module is a window IIFE; load it whole like the runtime does.
function operationFormatter(locale) {
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/applyResultFormatters'), 'utf8'), { window });
  return window.CodexOverleafApplyResultFormatters.create({
    i18n: I18n, getLocale: () => locale, tr: (key, values) => I18n.t(locale, key, values),
    tx: (en, zh) => locale === 'zh' ? zh : en,
    getAppliedEntries: result => result.applied || [], getSkippedEntries: result => result.skipped || [], appendRunEvent() {}
  }).formatOperationType;
}

// A rendered report: "Changes:" paragraph followed by its list, as markdown-it renders it.
function renderReport(lines, { heading = 'Changes:', locale = 'en', ...options } = {}) {
  const document = createDocument();
  const container = document.createElement('div');
  const paragraph = document.createElement('p');
  paragraph.append(heading);
  const list = document.createElement('ul');
  for (const line of lines) {
    const item = document.createElement('li');
    item.append(line);
    list.append(item);
  }
  container.append(paragraph, list);
  Renderer.decorateCompletionReport(container, {
    tx: (en, zh) => locale === 'zh' ? zh : en, formatOperationType: operationFormatter(locale), ...options
  });
  return { container, list };
}
const chips = list => list.children.filter(item => item.classList.contains('run-change-receipt'));
const operationText = item => item.querySelector('.run-change-receipt__operation')?.textContent;

test('a stored report with raw binary operation names keeps its header and every chip, localized', () => {
  const stored = [
    'main.tex: edit (Synced 2 local workspace edits.)',
    'figures/plot.pdf: binary-create (Synced a new binary asset from the local workspace.)',
    'figures/old.png: overwrite-binary (Synced a binary asset replacement from the local workspace.)'
  ];
  const storedZh = [
    'main.tex：编辑（同步本地工作区中的局部文件改动（2 处）。）',
    'figures/plot.pdf：binary-create（Synced a new binary asset from the local workspace.）',
    'figures/old.png：overwrite-binary'
  ];
  for (const locale of ['en', 'zh']) {
    for (const [lines, heading] of [[stored, 'Changes:'], [storedZh, '修改：']]) {
      const { container, list } = renderReport(lines, { heading, locale });
      const summary = container.querySelector('.run-change-summary');
      assert.ok(summary, `${locale}: header for ${heading}`);
      assert.equal(summary.textContent, locale === 'zh' ? '已同步 3 个文件' : '3 files synced');
      assert.equal(chips(list).length, 3);
      assert.deepEqual(chips(list).map(operationText), locale === 'zh' ? ['编辑', '上传', '替换'] : ['edit', 'upload', 'replace']);
      assert.deepEqual(chips(list).map(item => item.dataset.operation), ['edit', 'binary-create', 'overwrite-binary']);
      assert.doesNotMatch(chips(list).map(item => item.getAttribute('aria-label')).join('\n'), /binary-create|overwrite-binary/);
    }
  }
  // A line the parser does not know stays a plain item and no longer removes the others.
  const { container, list } = renderReport(['main.tex: edit', 'notes.txt: frobnicate', 'figures/plot.pdf: upload']);
  assert.equal(container.querySelector('.run-change-summary').textContent, '2 files synced');
  assert.equal(chips(list).length, 2);
  assert.equal(list.children[1].textContent, 'notes.txt: frobnicate');
});

test('new reports and details label binary uploads in both languages', () => {
  const operation = { type: 'binary-create', path: 'figures/plot.pdf', reasonKey: 'localWorkspaceBinaryCreate',
    reason: 'Uploaded a new file from the local workspace.' };
  const replaced = { type: 'overwrite-binary', path: 'figures/old.png', reasonKey: 'localWorkspaceBinaryOverwrite',
    reason: 'Replaced this file with the local workspace version.' };
  const applyResults = [{ ok: true, applied: [operation, replaced].map(item => ({ operation: item, result: { ok: true } })), skipped: [] }];
  const expected = {
    en: ['- figures/plot.pdf: upload (Uploaded a new file from the local workspace.)',
      '- figures/old.png: replace (Replaced this file with the local workspace version.)'],
    zh: ['- figures/plot.pdf：上传（从本地工作区上传了新文件。）', '- figures/old.png：替换（用本地工作区中的版本替换了这个文件。）']
  };
  for (const locale of ['en', 'zh']) {
    const report = Transcript.buildHumanCompletionReport({ locale, operations: [operation, replaced], applyResults, includeWriteResult: true });
    for (const line of expected[locale]) assert.ok(report.structured.body.includes(line), `${locale}: ${line}`);
    const format = operationFormatter(locale);
    assert.equal(format('binary-create'), I18n.t(locale, 'operationUpload'));
    assert.equal(format('overwrite-binary'), I18n.t(locale, 'operationReplace'));
    assert.notEqual(format('binary-create'), 'binary-create');
  }
  // The Native operation keeps an English fallback reason and a key for both languages.
  const [synced] = Writeback.buildSyncApplyOperations([{ type: 'binary-create', path: 'figures/plot.pdf', contentBase64: 'AA==' }]);
  assert.equal(synced.reasonKey, 'localWorkspaceBinaryCreate');
});

function writtenRun(fields = {}) {
  const operations = [
    { type: 'edit', path: 'main.tex', patches: [{ from: 120, to: 125, expected: 'hello', insert: 'hi' }, { from: 42, to: 42, expected: '', insert: 'new\nlines\n' }] },
    { type: 'edit', path: 'main.tex', patches: [{ from: 300, to: 300, expected: '', insert: 'x' }] },
    { type: 'create', path: 'refs.bib', content: '@book{a}' },
    { type: 'delete', path: 'old.tex' }
  ];
  const applyResults = [{ ok: true, applied: operations.map(operation => ({ operation, result: { ok: true } })), skipped: [] }];
  const report = Transcript.buildHumanCompletionReport({ locale: 'en', operations, applyResults, includeWriteResult: true, undoCount: 3 });
  return { id: 'run-1', mode: 'auto', status: 'completed', appliedOperations: operations, ...fields,
    events: [{ kind: 'report', title: report.title, status: report.status, detail: report.text, detailStructured: report.structured }] };
}
const changeLines = run => run.events[0].detailStructured.body.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2));

test('after Undo the header turns neutral and the visible counts appear once', () => {
  for (const [fields, undone] of [[{}, false], [{ undoStatus: 'applied' }, true], [{ trackedChangeStatus: 'rejected' }, true]]) {
    for (const locale of ['en', 'zh']) {
      const run = writtenRun(fields);
      const { container } = renderReport(changeLines(run), { run, locale });
      const summary = container.querySelector('.run-change-summary');
      const synced = locale === 'zh' ? '已同步 3 个文件' : '3 files synced';
      assert.equal(summary.textContent, undone ? `${synced}${locale === 'zh' ? ' · 已撤销' : ' · undone'}` : synced);
      assert.equal(summary.dataset.state, undone ? 'undone' : undefined);
      assert.equal(Boolean(summary.querySelector('.run-change-summary__check')), !undone);

      const tx = (en, zh) => locale === 'zh' ? zh : en;
      const rows = Completion.projectCompletionMeta(run.events[0].detailStructured.meta, run, {
        tx, getLocale: () => locale, isTrackedChangeLifecycleRun: () => false, projectRunSettlement: Settlement.projectRunSettlement });
      for (const changeSummary of [true, false]) {
        const facts = Completion.summarizeCompletionMeta(rows, run, { tx, changeSummary }).facts.map(fact => fact.text);
        const visible = [...(changeSummary ? [summary.textContent] : []), ...facts].join(' · ');
        assert.equal(visible.match(/\d+/g)?.length, 1, `${locale} ${JSON.stringify(fields)}: ${visible}`);
        assert.ok(facts.length >= 1);
        if (!changeSummary) assert.equal(facts[0], tx('Wrote 4 edits', '已写入 4 项修改'));
        if (undone) assert.ok(facts.includes(tx('Changes undone', '已撤销本轮修改')));
        else assert.ok(facts.includes(tx('Undo available', '可撤销')));
      }
    }
  }
  // A failed write keeps its own fact even under a header.
  const run = writtenRun();
  const tx = en => en;
  const rows = Completion.projectCompletionMeta(run.events[0].detailStructured.meta, run, {
    tx, getLocale: () => 'en', isTrackedChangeLifecycleRun: () => false, projectRunSettlement: Settlement.projectRunSettlement });
  assert.equal(Completion.summarizeCompletionMeta(rows, run, { tx, failed: true, changeSummary: true }).facts[0].text, 'Write incomplete');
});

test('a change chip opens its file at the first written location, or just the file', async () => {
  const opened = [];
  const openChangedFile = (...args) => { opened.push(args); return Promise.resolve({ ok: true }); };
  const live = writtenRun();
  const { list } = renderReport(changeLines(live), { run: live, openChangedFile, countPatchLines: Written.countPatchLines });
  const [mainChip, secondMain, refsChip, deleteChip] = chips(list);
  const button = item => item.querySelector('.run-change-receipt__open');
  assert.ok(button(mainChip) && button(secondMain) && button(refsChip));
  assert.equal(button(deleteChip), null, 'a deleted file has nothing to open');
  await button(mainChip).click();
  await button(secondMain).click();
  await button(refsChip).click();
  assert.deepEqual(opened, [['main.tex', { from: 42 }], ['main.tex', { from: 300 }], ['refs.bib']]);
  assert.equal(mainChip.querySelector('.run-change-receipt__lines').textContent, '+3 \u22121');
  assert.equal(refsChip.querySelector('.run-change-receipt__lines'), null);

  // Stored runs keep no offsets, so their chips open the file without a position.
  opened.length = 0;
  const stored = writtenRun({ appliedOperations: [] });
  const storedList = renderReport(changeLines(stored), { run: stored, openChangedFile }).list;
  await chips(storedList)[0].querySelector('.run-change-receipt__open').click();
  assert.deepEqual(opened, [['main.tex']]);
  assert.equal(chips(storedList)[0].querySelector('.run-change-receipt__lines'), null);

  // A file that cannot be opened says so on the chip; slow editors do not.
  const failing = renderReport(['gone.tex: edit'], { openChangedFile: async () => ({ ok: false, code: 'path_not_found' }) }).list;
  const failingButton = chips(failing)[0].querySelector('.run-change-receipt__open');
  await failingButton.click();
  assert.equal(failingButton.dataset.status, 'failed');
  const slow = renderReport(['figures/plot.pdf: upload'], { openChangedFile: async () => ({ ok: false, code: 'editor_not_ready' }) }).list;
  const slowButton = chips(slow)[0].querySelector('.run-change-receipt__open');
  await slowButton.click();
  assert.equal(slowButton.dataset.status, undefined);

  // Without an opener the chips stay plain text, as before.
  assert.equal(renderReport(['main.tex: edit']).list.querySelector('.run-change-receipt__open'), null);
});

test('copying an answer never glues a file name to its operation', () => {
  for (const openChangedFile of [undefined, () => ({ ok: true })]) {
    const run = writtenRun();
    const { container, list } = renderReport(changeLines(run), { run, openChangedFile });
    const chip = chips(list)[0];
    const parts = (chip.querySelector('.run-change-receipt__open') || chip).childNodes;
    assert.equal(parts[1].nodeType, 3, 'a text separator sits between file and operation');
    assert.equal(parts[1].textContent, ' ');
    const copied = ResultActions.extractNodeText(container);
    assert.doesNotMatch(copied, /main\.texedit|refs\.bibcreate/);
    assert.doesNotMatch(copied, /files synced/);
    assert.match(copied, /^- main\.tex: edit$/m);
    assert.match(copied, /^- refs\.bib: create$/m);
  }
  // A stored reason stays with its line, and a raw binary name copies as its label.
  const { container } = renderReport(['main.tex: edit (Synced 2 local workspace edits.)', 'figures/plot.pdf: binary-create']);
  const copied = ResultActions.extractNodeText(container);
  assert.match(copied, /^- main\.tex: edit \(Synced 2 local workspace edits\.\)$/m);
  assert.match(copied, /^- figures\/plot\.pdf: upload$/m);
});
