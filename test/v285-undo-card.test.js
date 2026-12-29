'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Undo = require('../extension/src/shared/undoOperations');
const Settlement = require('../extension/src/shared/writebackSettlement');
const ResultActions = require('../extension/src/content/runResultActions');
const FailureNotice = require('../extension/src/content/runFailureNotice');
const Timeline = require('../extension/src/content/runTimelineView');
const Review = require('../extension/src/content/runReviewController');

// The few DOM operations the card's action row uses.
class Node {
  constructor(tag) {
    Object.assign(this, { tagName: String(tag).toUpperCase(), children: [], parentElement: null, dataset: {}, listeners: [],
      hidden: false, disabled: false, textContent: '', title: '', className: '', type: '' });
  }
  setAttribute(name, value) { this[name] = String(value); }
  append(...nodes) { for (const node of nodes) this.insertBefore(typeof node === 'string' ? Object.assign(new Node('#text'), { textContent: node }) : node, null); }
  insertBefore(node, ref) {
    node.remove();
    node.parentElement = this;
    const index = ref ? this.children.indexOf(ref) : -1;
    if (index < 0) this.children.push(node); else this.children.splice(index, 0, node);
    return node;
  }
  get nextSibling() { const siblings = this.parentElement?.children || []; return siblings[siblings.indexOf(this) + 1] || null; }
  remove() { if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); this.parentElement = null; }
  replaceWith(node) { this.parentElement.insertBefore(node, this); this.remove(); }
  cloneNode(deep) {
    const copy = new Node(this.tagName);
    for (const key of ['hidden', 'disabled', 'textContent', 'title', 'className', 'type']) copy[key] = this[key];
    copy.dataset = { ...this.dataset };
    if (deep) for (const child of this.children) copy.append(child.cloneNode(true));
    return copy;
  }
  addEventListener(type, listener) { this.listeners.push([type, listener]); }
  click() { for (const [type, listener] of this.listeners) if (type === 'click') listener({ stopPropagation() {} }); }
  matches(selector) {
    return selector.split(',').some(part => {
      const match = /^\[data-([a-z-]+)\]$/.exec(part.trim());
      if (!match) throw new Error('unsupported selector ' + part);
      return Object.hasOwn(this.dataset, match[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()));
    });
  }
  * walk() { for (const child of this.children) { yield child; yield* child.walk(); } }
  querySelectorAll(selector) { return [...this.walk()].filter(node => node.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
globalThis.document ||= { createElement: tag => new Node(tag) };

function card(run, { locale = 'en', review = null, accepted = [], undone = [] } = {}) {
  const tr = (key, params) => I18n.t(locale, key, params), tx = (en, zh) => locale === 'zh' ? zh : en;
  const root = new Node('article'), meta = new Node('div');
  const accept = new Node('button'), undo = new Node('button');
  accept.dataset.runAccept = ''; undo.dataset.runUndo = '';
  root.append(meta); meta.append(accept, undo);
  const view = Timeline.create({
    I18n, tr, tx, getLocale: () => locale, RunResultActions: ResultActions.create({ tr }), RunFailureNotice: FailureNotice,
    RunGuidanceView: { getGuidanceText: () => '' }, sanitizeAssistantVisibleText: value => value, sanitizeAssistantVisibleValue: value => value,
    buildMarkdownInlineNodes: value => [String(value)], formatEventTime: () => '', getState: () => ({ runs: [run] }),
    trackedChangeInFlight: new Map(), projectRunSettlement: value => Settlement.projectRunSettlement(value),
    acceptRun: id => accepted.push(id), undoRun: id => undone.push(id),
    isRunReviewedInOverleaf: value => review?.isReviewedInOverleaf(value) === true,
    requestReviewSync: (value, options) => { void review?.syncReviewedInOverleaf(value?.id, options); }
  });
  const render = () => { view.configureAcceptButton(root, run); view.configureUndoButton(root, run); };
  const parts = () => ({ accept: root.querySelector('[data-run-accept]'), undo: root.querySelector('[data-run-undo]'),
    note: root.querySelector('[data-run-action-note]') });
  render();
  return { view, root, render, parts };
}

const ref = { key: 'native:' + JSON.stringify(['c1', 'insert', 21, 28, '7:1a:2b']), id: 'c1', path: 'main.tex' };
const trackedRun = () => ({ id: 'r1', task: 'Polish', mode: 'auto', status: 'completed', runProjectId: 'p1', trackedChangeStatus: 'pending',
  undoTrackedChanges: [ref], undoExpectedFiles: [{ path: 'main.tex', content: 'x' }], appliedOperations: [], undoOperations: [], undoBaseFiles: [], events: [] });

test('a run whose suggestions were handled in Overleaf shows "Reviewed in Overleaf" instead of Accept and Undo', async () => {
  for (const [locale, label] of [['en', 'Reviewed in Overleaf'], ['zh', '已在 Overleaf 中处理']]) {
    const run = trackedRun(), checks = [];
    let view = null;
    const review = Review.create({
      Modules: { SessionState: State, UndoOperations: Undo, I18n }, WritebackSettlement: Settlement, trackedChangeInFlight: new Map(),
      findRunRecord: id => id === run.id ? run : null, getCurrentProjectId: () => 'p1', tr: (key, params) => I18n.t(locale, key, params),
      isTrackedChangeLifecycleRun: value => Boolean(value.trackedChangeStatus),
      // The Page check is stubbed: the captured change is no longer in Overleaf's ledger.
      checkTrackedChangePresence: async params => { checks.push(params); return { ok: true, files: [{ path: 'main.tex', state: 'absent' }] }; },
      appendRunRecordEvent: (_id, event) => run.events.push(event), refreshRunCardControls: () => view.render()
    });
    view = card(run, { locale, review });
    let { accept, undo, note } = view.parts();
    assert.equal(accept.hidden, false);
    assert.equal(undo.hidden, false);
    assert.equal(note, null);
    await review.syncReviewedInOverleaf('r1');
    assert.equal(checks.length, 1, 'the card render requested one Page check');
    ({ accept, undo, note } = view.parts());
    assert.equal(accept.hidden, true, locale);
    assert.equal(undo.hidden, true, locale);
    assert.equal(note.hidden, false);
    assert.equal(note.dataset.kind, 'reviewed');
    assert.equal(note.textContent, label);
    assert.equal(undo.nextSibling, note, 'the note sits where the actions were');
    assert.equal(run.trackedChangeStatus, 'pending');
  }
});

test('disabled Accept explains unconfirmed captures in the user\'s language and the card says so', () => {
  const captures = [{ path: 'main.tex', state: 'needs_review', reason: 'capture_expired' },
    { path: 'intro.tex', state: 'needs_review', reason: 'preexisting_change_overlap' }];
  for (const locale of ['en', 'zh']) {
    const run = { id: 'r2', status: 'completed', events: [], trackedChangeCaptures: captures.map(capture => ({ ...capture })) };
    const { accept, note } = card(run, { locale }).parts();
    assert.equal(accept.hidden, false);
    assert.equal(accept.disabled, true);
    assert.doesNotMatch(accept.title, /capture_|preexisting_|needs_review|below|下方|下面/, locale);
    assert.match(accept.title, locale === 'en' ? /^Accept is unavailable: .*Review panel\.\nmain\.tex: Overleaf did not show the tracked changes in time\.\nintro\.tex: The changes overlap earlier tracked changes\.$/s
      : /^无法在此接受：.*审阅面板中处理。\nmain\.tex: Overleaf 没有及时显示留痕改动。\nintro\.tex: 这些改动与之前的留痕改动重叠。$/s);
    assert.equal(note.hidden, false);
    assert.equal(note.dataset.kind, 'unconfirmed');
    assert.equal(note.textContent, locale === 'en' ? 'Accept unavailable — review in Overleaf' : '无法在此接受，请在 Overleaf 中审阅');
    assert.equal(note.title, accept.title);
  }
  const pending = { id: 'r3', status: 'completed', events: [], trackedChangeCaptures: [{ path: 'main.tex', state: 'pending' }] };
  const parts = card(pending).parts();
  assert.equal(parts.accept.title, 'Confirming which tracked changes belong to this run…');
  assert.equal(parts.note, null);
});

test('a copied run says where its actions are, and only when the original run had any', () => {
  for (const [locale, label] of [['en', 'Actions are available in the original session'], ['zh', '可在原会话中操作']]) {
    const copied = { ...trackedRun(), id: 'fork', forkSnapshot: true, changedDocument: true };
    const { accept, undo, note } = card(copied, { locale }).parts();
    assert.equal(accept.hidden, true);
    assert.equal(undo.hidden, true);
    assert.equal(note.dataset.kind, 'copied');
    assert.equal(note.textContent, label);
    assert.doesNotMatch(note.title, /plugin|插件/i);
  }
  const report = { kind: 'report', detailStructured: { meta: [{ key: 'writeResult', value: 'wrote 2 items, skipped 0 items' }] } };
  assert.equal(card({ id: 'fork2', forkSnapshot: true, status: 'completed', events: [report] }).parts().note.dataset.kind, 'copied');
  const noWrites = { kind: 'report', detailStructured: { meta: [{ key: 'writeResult', value: 'wrote 0 items, skipped 0 items' }] } };
  assert.equal(card({ id: 'fork3', forkSnapshot: true, status: 'completed', events: [noWrites] }).parts().note, null);
});

test('stored undo history from earlier versions still re-localizes after the wording change', () => {
  const zh = card({ id: 'r4', status: 'completed', events: [] }, { locale: 'zh' }).view;
  const titles = {
    "Starting rejection of this run's Overleaf tracked changes": '开始拒绝本轮 Overleaf 留痕改动',
    'Starting no-track undo for this run': '开始无留痕撤销本轮写入',
    'Undo result: rejected 2 tracked change(s), skipped 0': '撤销结果：已拒绝 2 条留痕，跳过 0 条',
    "Undo this run's Overleaf writes?": '撤销本轮 Overleaf 写入？',
    'Undo this run without track changes?': '无留痕撤销本轮写入？',
    "Undoing this run's changes": '正在撤销本轮改动',
    'Undo result: undone 2 item(s), skipped 1 item(s)': '撤销结果：已撤销 2 项，跳过 1 项',
    'Undo could not be completed': '撤销未能完成',
    'Suggestions reviewed in Overleaf': '建议已在 Overleaf 中处理'
  };
  for (const [stored, shown] of Object.entries(titles)) {
    assert.equal(zh.renderRunEvent({ kind: 'activity', title: stored, status: 'info' }).title, shown, stored);
  }
  const en = card({ id: 'r5', status: 'completed', events: [] }).view;
  assert.equal(en.renderRunEvent({ kind: 'activity', title: '撤销结果：已拒绝 3 条留痕，跳过 1 条' }).title, 'Undo result: rejected 3 tracked change(s), skipped 1');

  // A resolved Undo still hides earlier failed result rows written in either format.
  const failed = title => ({ title, status: 'failed' });
  const run = { undoStatus: 'applied', events: [failed('Undo result: rejected 1 tracked change(s), skipped 1'),
    failed(I18n.t('en', 'undoResult', { applied: 0, skipped: 1 })), failed(I18n.t('zh', 'undoResult', { applied: 0, skipped: 1 })),
    failed(I18n.t('en', 'undoFailedTitle'))] };
  assert.deepEqual(FailureNotice.projectResolvedUndo(run).events.map(event => event.title), ['Undo could not be completed']);
});
