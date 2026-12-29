'use strict';
// v2.8.5 fix-e E7: "Reviewed in Overleaf" is transient view state derived only
// while every captured suggestion of the run is proven absent. A proof for a
// file that is merely not the active one stays valid; any other unknown
// reading drops that file's proof, and a suggestion present again drops every
// proof of the run. Nothing is appended to the run's saved history, and a
// reviewed event saved by an earlier v2.8.5 build changes nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Undo = require('../extension/src/shared/undoOperations');
const Settlement = require('../extension/src/shared/writebackSettlement');
const { normalizeSafeProjectPath } = require('../extension/src/shared/projectFiles');
const Capture = require('../extension/src/page/trackedChangeCapture');
const ResultActions = require('../extension/src/content/runResultActions');
const FailureNotice = require('../extension/src/content/runFailureNotice');
const Timeline = require('../extension/src/content/runTimelineView');
const Review = require('../extension/src/content/runReviewController');

const text = 'Original manuscript.\n% added\n';
const change = id => ({ id, op: { p: 21, i: '% added' } });
const nativeRef = (id, file) => ({ key: 'native:' + JSON.stringify([id, 'insert', 21, 28, '7:1a:2b']), id, path: file });

// A read-only Page world: only the active file's ledger can be read.
function pageWorld() {
  const world = { active: 'main.tex', ready: true, changes: { 'main.tex': [], 'intro.tex': [] } };
  const forbidden = name => () => { throw new Error('read-only check called ' + name); };
  const capture = Capture.create({
    collectElements: () => [], compact: (value, length) => String(value || '').slice(0, length), delay: async () => {},
    getActiveFilePath: () => world.active, readActiveEditorText: () => text, isInsideCodexPanel: () => false,
    normalizeSafeProjectPath, readNodeSignalText: () => '', getProjectId: () => 'p1',
    checkWritebackRunProjectId: params => params.runProjectId === 'p1' ? null : { ok: false, code: 'aborted_project_changed' },
    getTrackedChangeDocumentId: file => 'doc-' + file,
    getCodeMirrorEditorView: () => ({ dispatch: forbidden('dispatch'), state: {
      doc: { toString: () => text, length: text.length },
      values: world.ready ? [{ ranges: { docId: 'doc-' + world.active, changes: world.changes[world.active], comments: [] }, threads: {} }] : [] } }),
    openFileByPath: forbidden('openFileByPath'), clickNode: forbidden('clickNode'), setReviewingEnabled: forbidden('setReviewingEnabled'),
    applyTextPatches: forbidden('applyTextPatches'), replaceActiveEditorText: forbidden('replaceActiveEditorText')
  });
  world.check = params => capture.checkTrackedChangePresence({ runProjectId: 'p1', ...params });
  return world;
}

// The few DOM operations the card's action row uses (as in v285-undo-card.test.js).
class Node {
  constructor(tag) {
    Object.assign(this, { tagName: String(tag).toUpperCase(), children: [], parentElement: null, dataset: {}, listeners: [],
      hidden: false, disabled: false, textContent: '', title: '', className: '', type: '' });
  }
  setAttribute(name, value) { this[name] = String(value); }
  removeAttribute(name) { delete this[name]; }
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

function setup(run, world) {
  const appended = [];
  let view = null;
  const review = Review.create({
    Modules: { SessionState: State, UndoOperations: Undo, I18n }, WritebackSettlement: Settlement, trackedChangeInFlight: new Map(),
    findRunRecord: id => id === run.id ? run : null, getCurrentProjectId: () => 'p1', tr: (key, params) => I18n.t('en', key, params),
    isTrackedChangeLifecycleRun: value => Boolean(value.trackedChangeStatus),
    checkTrackedChangePresence: params => world.check(params),
    appendRunRecordEvent: (_id, event) => appended.push(event), refreshRunCardControls: () => view?.render()
  });
  const previous = globalThis.document;
  globalThis.document = { createElement: tag => new Node(tag) };
  const root = new Node('article'), meta = new Node('div'), accept = new Node('button'), undo = new Node('button');
  accept.dataset.runAccept = ''; undo.dataset.runUndo = '';
  root.append(meta); meta.append(accept, undo);
  const tr = (key, params) => I18n.t('en', key, params);
  const timeline = Timeline.create({
    I18n, tr, tx: en => en, getLocale: () => 'en', RunResultActions: ResultActions.create({ tr }), RunFailureNotice: FailureNotice,
    RunGuidanceView: { getGuidanceText: () => '' }, sanitizeAssistantVisibleText: value => value, sanitizeAssistantVisibleValue: value => value,
    buildMarkdownInlineNodes: value => [String(value)], formatEventTime: () => '', getState: () => ({ runs: [run] }),
    trackedChangeInFlight: new Map(), projectRunSettlement: value => Settlement.projectRunSettlement(value),
    acceptRun() {}, undoRun() {}, isRunReviewedInOverleaf: value => review.isReviewedInOverleaf(value) === true
  });
  view = { render() { timeline.configureAcceptButton(root, run); timeline.configureUndoButton(root, run); } };
  view.render();
  const actions = () => ({ accept: !root.querySelector('[data-run-accept]').hidden, undo: !root.querySelector('[data-run-undo]').hidden,
    note: root.querySelector('[data-run-action-note]')?.hidden === false ? root.querySelector('[data-run-action-note]').dataset.kind : '' });
  return { review, appended, actions, restore: () => { globalThis.document = previous; } };
}

const trackedRun = (events = []) => ({ id: 'r1', task: 'Polish', mode: 'auto', status: 'completed', runProjectId: 'p1',
  trackedChangeStatus: 'pending', undoTrackedChanges: [nativeRef('c1', 'main.tex'), nativeRef('c2', 'intro.tex')],
  undoExpectedFiles: [{ path: 'main.tex', content: 'Original manuscript.\n' }, { path: 'intro.tex', content: 'Original manuscript.\n' }],
  appliedOperations: [], undoOperations: [], undoBaseFiles: [], events });

test('a multi-file run is reviewed only while each file is proven absent, and a returning suggestion restores Accept and Undo', async () => {
  const run = trackedRun(), stored = JSON.stringify(run), world = pageWorld(), h = setup(run, world);
  try {
    const sync = () => h.review.syncReviewedInOverleaf('r1', { force: true });
    assert.deepEqual(h.actions(), { accept: true, undo: true, note: '' });
    // main.tex is active and its suggestion was handled in Overleaf's Review panel.
    assert.equal(await sync(), false, 'intro.tex is not proven yet');
    // Switch to intro.tex (main.tex is now file_not_active) and handle its suggestion too.
    world.active = 'intro.tex';
    assert.equal(await sync(), true);
    assert.deepEqual(h.actions(), { accept: false, undo: false, note: 'reviewed' });
    // Back in main.tex the user restores the suggestion (Undo in the editor).
    world.active = 'main.tex';
    world.changes['main.tex'] = [change('c1')];
    assert.equal(await sync(), false);
    assert.deepEqual(h.actions(), { accept: true, undo: true, note: '' }, 'Accept and Undo are offered again');
    // Rejecting it again does not revive intro.tex's earlier proof: it is read again first.
    world.changes['main.tex'] = [];
    assert.equal(await sync(), false, 'a present suggestion discarded every earlier proof');
    world.active = 'intro.tex';
    assert.equal(await sync(), true);
    // Nothing reached the run's saved history.
    assert.deepEqual(h.appended, []);
    assert.equal(JSON.stringify(run), stored);
  } finally { h.restore(); }
});

test('an unreadable ledger drops that file\'s proof, unlike a file that is merely not active', async () => {
  const run = trackedRun(), world = pageWorld(), h = setup(run, world);
  try {
    const sync = () => h.review.syncReviewedInOverleaf('r1', { force: true });
    assert.equal(await sync(), false); // main.tex proven absent
    world.active = 'intro.tex';
    world.ready = false; // intro.tex's ledger is not ready: unknown, nothing proven
    assert.equal(await sync(), false);
    world.active = 'main.tex'; // main.tex's own ledger cannot be read now: its proof is stale
    assert.equal(await sync(), false);
    world.active = 'intro.tex';
    world.ready = true;
    assert.equal(await sync(), false, 'main.tex must be proven again');
    world.active = 'main.tex';
    assert.equal(await sync(), true);
    assert.deepEqual(h.appended, []);
  } finally { h.restore(); }
});

test('a reviewed event saved by an earlier v2.8.5 build neither marks the run reviewed nor gets another copy', async () => {
  const legacy = { title: I18n.t('en', 'runReviewedInOverleafEvent'), status: 'info', kind: 'activity', timestamp: '2026-12-28T10:00:00.000Z' };
  const [run] = State.normalizeRuns([trackedRun([legacy])]);
  const world = pageWorld();
  world.changes['main.tex'] = [change('c1')];
  const h = setup(run, world);
  try {
    assert.equal(h.review.isReviewedInOverleaf(run), false);
    assert.equal(await h.review.syncReviewedInOverleaf('r1', { force: true }), false);
    assert.deepEqual(h.actions(), { accept: true, undo: true, note: '' });
    world.changes['main.tex'] = [];
    await h.review.syncReviewedInOverleaf('r1', { force: true });
    world.active = 'intro.tex';
    assert.equal(await h.review.syncReviewedInOverleaf('r1', { force: true }), true);
    assert.equal(run.events.filter(event => event.title === legacy.title).length, 1);
    assert.deepEqual(h.appended, []);
  } finally { h.restore(); }
});
