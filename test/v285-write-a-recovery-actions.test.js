'use strict';
// v2.8.5 WRITE-A: labelled recovery actions on the run card. Retry sync and
// Check save are card buttons, a blocked run offers Edit & resend, and only a
// live, newest blocked run offers Force-release.
const test = require('node:test');
const assert = require('node:assert/strict');
const Transcript = require('../extension/src/shared/agentTranscript');
const Settlement = require('../extension/src/shared/writebackSettlement');
const FailureReasons = require('../extension/src/shared/failureReasons');
const I18n = require('../extension/src/shared/i18n');
const Undo = require('../extension/src/shared/undoOperations');
const RunPresence = require('../extension/src/content/runPresence');
const RunFailureNotice = require('../extension/src/content/runFailureNotice');
const RunRecoveryActions = require('../extension/src/content/runRecoveryActions');
const RunResultActions = require('../extension/src/content/runResultActions');
const RunTimelineView = require('../extension/src/content/runTimelineView');

// A minimal DOM, as in antigravityProviderUi.test.js.
class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.childNodes = this.children;
    this.parentElement = null;
    this.attributes = new Map();
    this.dataset = {};
    this.className = '';
    this.disabled = false;
    this.hidden = false;
    this.title = '';
    this.value = '';
    this.type = '';
    this.checked = false;
    this._textContent = '';
    this._innerHTML = '';
    this._listeners = new Map();
    this.classList = {
      add: (...names) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        names.forEach(n => set.add(n));
        this.className = [...set].join(' ');
      },
      remove: (...names) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        names.forEach(n => set.delete(n));
        this.className = [...set].join(' ');
      },
      contains: name => this.className.split(/\s+/).includes(name)
    };
  }
  get textContent() { return this._textContent || this.children.map(c => c.textContent || '').join(''); }
  set textContent(v) {
    this._textContent = String(v ?? '');
    if (this._textContent === '') this.children = [];
    this.childNodes = this.children;
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(v) {
    this._innerHTML = String(v ?? '');
    this.children = [];
    this.childNodes = this.children;
    const tagRe = /<([a-z0-9-]+)([^>]*)>/gi;
    let match;
    while ((match = tagRe.exec(this._innerHTML))) {
      const [, tag, attrs] = match;
      if (tag === 'svg' || tag === 'path' || tag === 'circle' || tag === 'rect' || tag === 'g') continue;
      const child = new FakeElement(tag);
      const cls = /\bclass="([^"]*)"/.exec(attrs);
      if (cls) child.className = cls[1];
      for (const d of attrs.matchAll(/\b(data-[a-z0-9-]+)(?:="([^"]*)")?/gi)) {
        child.setAttribute(d[1], d[2] ?? '');
      }
      child.parentElement = this;
      this.children.push(child);
    }
  }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  get lastElementChild() { return this.lastChild; }
  get nextSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
  }
  get options() { return this.children.filter(c => c.tagName === 'OPTION'); }
  get selectedIndex() { return this.options.findIndex(o => o.value === this.value); }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      if (typeof node === 'string') {
        this._textContent += node;
        continue;
      }
      if (node.parentElement) node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }
  prepend(...nodes) {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const node = nodes[i];
      if (node == null || typeof node === 'string') continue;
      if (node.parentElement) node.remove();
      node.parentElement = this;
      this.children.unshift(node);
    }
  }
  insertBefore(node, ref) {
    if (node.parentElement) node.remove();
    node.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx < 0) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }
  before(...nodes) {
    if (!this.parentElement) return;
    for (const node of nodes) if (node && typeof node !== 'string') this.parentElement.insertBefore(node, this);
  }
  after(...nodes) {
    if (!this.parentElement) return;
    const ref = this.nextSibling;
    for (const node of nodes) if (node && typeof node !== 'string') this.parentElement.insertBefore(node, ref);
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { this.children = []; this.childNodes = this.children; this._textContent = ''; this.append(...nodes); }
  replaceWith(node) {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) {
      node.parentElement = this.parentElement;
      this.parentElement.children[idx] = node;
    }
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    this.parentElement.childNodes = this.parentElement.children;
    this.parentElement = null;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[key] = String(value);
    }
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    for (const fn of this._listeners.get(event.type) || []) fn(event);
  }
  cloneNode() {
    const copy = new FakeElement(this.tagName);
    copy.className = this.className;
    copy.dataset = { ...this.dataset };
    for (const [k, v] of this.attributes) copy.attributes.set(k, v);
    return copy;
  }
  matches(selector) {
    return selector.split(',').map(s => s.trim()).some(part => {
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      const attrMatch = /^\[data-([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(part);
      if (attrMatch) {
        const key = attrMatch[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (!(key in this.dataset)) return false;
        return attrMatch[2] === undefined || this.dataset[key] === attrMatch[2];
      }
      return this.tagName.toLowerCase() === part.toLowerCase();
    });
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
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
}

function createFakeDocument() {
  return {
    createElement: tag => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag)
  };
}

const before = 'Original.\n', after = 'Original.\n% added\n';
const txFor = locale => (en, zh) => locale === 'zh' ? zh : en;
const actionsOf = node => node.querySelectorAll('[data-recovery-for]').map(button => button.dataset.recoveryAction || button.dataset.recoveryFor);
const actionButton = (node, action) => node.querySelectorAll('[data-recovery-for]').find(button => button.dataset.recoveryAction === action);
const tick = () => new Promise(resolve => setImmediate(resolve));

function recoveryHarness({ locale = 'en', runs = [], current = null, forceResult = { ok: true, result: { lockReleased: true } } } = {}) {
  const doc = createFakeDocument();
  const calls = { refill: [], retry: [], force: 0 };
  const harness = { doc, calls, state: { runs }, current };
  harness.actions = RunRecoveryActions.create({ document: doc, window: {}, tx: txFor(locale),
    refillComposerForRetry: run => calls.refill.push(run?.id), retryWriteback: id => { calls.retry.push(id); },
    forceCancelStuckTaskForCurrentProject: async () => { calls.force += 1; return forceResult; },
    getState: () => harness.state, getCurrentRunView: () => harness.current });
  harness.render = (run, failure) => {
    const report = doc.createElement('section');
    report.className = 'run-completion-report';
    harness.actions.appendRecoveryActionForFailure(report, { failure }, run);
    return report;
  };
  return harness;
}

test('a project-locked card offers Edit & resend as its first action', () => {
  const run = { id: 'locked-edit', status: 'failed', task: 'Fix the intro' };
  const h = recoveryHarness({ runs: [run] });
  const report = h.render(run, { code: 'codex_project_locked' });
  assert.equal(actionsOf(report)[0], 'edit-resend');
  actionButton(report, 'edit-resend').dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.deepEqual(h.calls.refill, ['locked-edit']);
});

test('a stored or re-rendered blocked card never offers a live Force-release', async () => {
  const run = { id: 'locked-stored', status: 'failed' };
  // Restored from storage or history: this page never saw the block.
  assert.deepEqual(actionsOf(recoveryHarness({ runs: [run] }).render(run, { code: 'codex_project_locked' })), ['edit-resend']);

  const live = { id: 'locked-live', status: 'failed' };
  RunRecoveryActions.markLiveBlockedRun(live.id, 'owner-token');
  const h = recoveryHarness({ runs: [{ id: 'older' }, live] });
  assert.deepEqual(actionsOf(h.render(live, { code: 'codex_project_locked' })), ['edit-resend', 'force-release']);
  // While its own run view finishes, the card is still the live one.
  h.current = { recordId: live.id };
  assert.ok(actionsOf(h.render(live, { code: 'codex_project_locked' })).includes('force-release'));
  // Another task active on this page, or a newer run, makes it stale.
  h.current = { recordId: 'other-run' };
  assert.deepEqual(actionsOf(h.render(live, { code: 'codex_project_locked' })), ['edit-resend']);
  h.current = null;
  const card = h.render(live, { code: 'codex_project_locked' });
  h.state = { runs: [live, { id: 'newer' }] };
  assert.deepEqual(actionsOf(h.render(live, { code: 'codex_project_locked' })), ['edit-resend']);
  // A card rendered while live does nothing once it is stale.
  const stale = actionButton(card, 'force-release');
  stale.dispatchEvent({ type: 'click', stopPropagation() {} });
  await tick();
  assert.equal(h.calls.force, 0);
  assert.equal(stale.hidden, true);
});

test('declining the Force-release confirmation restores the button without a result', async () => {
  const run = { id: 'locked-declined', status: 'failed' };
  RunRecoveryActions.markLiveBlockedRun(run.id, 'owner-token');
  const h = recoveryHarness({ runs: [run], forceResult: { ok: false, reason: 'not_confirmed' } });
  const button = actionButton(h.render(run, { code: 'codex_project_locked' }), 'force-release');
  const label = button.textContent;
  button.dispatchEvent({ type: 'click', stopPropagation() {} });
  await tick();
  assert.equal(h.calls.force, 1);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, label);
});

function partialRun({ retryOps = 0, fields = {} } = {}) {
  const ops = ['intro.tex', 'main.tex', 'refs.bib'].map(path => ({ type: 'edit', path, replaceAll: after }));
  const failure = FailureReasons.normalizeWritebackFailure({ ok: false, code: 'write_operation_failed' }, ops[1]);
  const applyResult = { applied: [{ operation: ops[0], result: { ok: true, changedDocument: true, verified: true, verifiedContent: after } }],
    skipped: ops.slice(1).map(operation => ({ operation, result: { ok: false, code: 'write_operation_failed',
      failure: FailureReasons.normalizeWritebackFailure({ ok: false, code: 'write_operation_failed' }, operation) } })) };
  const report = Transcript.buildHumanCompletionReport({ includeWriteResult: true, undoCount: 1, status: 'failed', failure,
    operations: ops, applyResults: [applyResult], conclusion: Transcript.projectProductConclusion({ origin: 'product', key: 'partial_sync' }, 'en'),
    conclusionSource: { origin: 'product', key: 'writeback', outcome: 'partial_sync', prefixLength: 0 } });
  const event = { kind: 'report', title: report.title, status: report.status, detail: report.text, detailStructured: report.structured, failure };
  const applied = [{ type: 'edit', path: 'intro.tex', replaceAll: after, verifiedContent: after }];
  const run = { id: `partial-${retryOps}-${Object.keys(fields).join('-')}`, mode: 'auto', status: 'failed', partialWriteback: true,
    settlement: Settlement.settle({ operations: ops, applyResult }).facts,
    ...Undo.buildUndoCheckpoint({ files: [{ path: 'intro.tex', content: before }] }, applied), events: [event], ...fields };
  if (retryOps) run.retryWriteback = { v: 1, operations: ops.slice(1, 1 + retryOps), baseFiles: [] };
  return { run, event, failure };
}

test('retryable skipped edits get a labelled Retry sync instead of Edit & resend', () => {
  for (const locale of ['en', 'zh']) {
    for (const count of [1, 2]) {
      const { run, failure } = partialRun({ retryOps: count });
      const h = recoveryHarness({ locale, runs: [run] });
      const report = h.render(run, failure);
      assert.deepEqual(actionsOf(report), ['retry-sync']);
      const label = actionButton(report, 'retry-sync').textContent;
      assert.equal(label, txFor(locale)(`Retry sync (${count} edit${count === 1 ? '' : 's'})`, `重试同步（${count} 处修改）`));
      actionButton(report, 'retry-sync').dispatchEvent({ type: 'click', stopPropagation() {} });
      assert.deepEqual(h.calls.retry, [run.id]);
      // A running task disables it, and a click then does nothing.
      h.current = { recordId: 'busy' };
      const busy = actionButton(h.render(run, failure), 'retry-sync');
      assert.equal(busy.disabled, true);
      busy.dispatchEvent({ type: 'click', stopPropagation() {} });
      assert.deepEqual(h.calls.retry, [run.id]);
    }
    // Without replayable edits, resending stays the recovery.
    const { run, failure } = partialRun();
    assert.deepEqual(actionsOf(recoveryHarness({ locale, runs: [run] }).render(run, failure)), ['edit-resend']);
    for (const unavailable of [{ undoStatus: 'applied' }, { forkSnapshot: true }, { trackedChangeStatus: 'rejected' }]) {
      const blocked = partialRun({ retryOps: 1, fields: unavailable });
      assert.equal(actionsOf(recoveryHarness({ locale }).render(blocked.run, blocked.failure)).includes('retry-sync'), false);
    }
  }
});

test('a save-pending run offers an inline Check save', () => {
  const run = { id: 'save-pending', mode: 'auto', status: 'completed', saveCheck: { v: 1, files: [{ path: 'main.tex' }] } };
  for (const locale of ['en', 'zh']) {
    const h = recoveryHarness({ locale, runs: [run] });
    const report = h.render(run, undefined);
    assert.deepEqual(actionsOf(report), ['check-save']);
    assert.equal(actionButton(report, 'check-save').textContent, txFor(locale)('Check save', '检查保存状态'));
    actionButton(report, 'check-save').dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.deepEqual(h.calls.retry, [run.id]);
  }
  assert.deepEqual(actionsOf(recoveryHarness().render({ ...run, saveCheck: undefined }, undefined)), []);
});

function timelineHarness({ runs = [] } = {}) {
  const doc = createFakeDocument();
  const prevDoc = globalThis.document, prevWindow = globalThis.window;
  globalThis.document = doc;
  globalThis.window = { sessionStorage: { getItem: () => null, setItem() {} } };
  const calls = { retry: [], force: 0 };
  const h = { doc, calls, state: { runs }, current: null };
  const tr = (key, params) => I18n.t('en', key, params);
  h.timeline = RunTimelineView.create({
    I18n, FailureReasons, RunPresence, RunFailureNotice, RunResultActions: RunResultActions.create({ tr, document: doc }),
    tr, tx: en => en, rawTr: tr, rawTx: en => en, getPanelBrandId: () => 'codex', getLocale: () => 'en',
    getPanel: () => doc.createElement('div'), getState: () => h.state, getCurrentRunView: () => h.current, formatElapsed: () => '0s',
    cssEscape: s => s, sanitizeAssistantVisibleText: v => String(v || ''), sanitizeAssistantVisibleValue: v => v,
    renderMarkdownBlockText: (node, text) => { node.textContent = text; }, decorateCompletionReport() {},
    projectRunSettlement: Settlement.projectRunSettlement, trackedChangeInFlight: new Map(),
    refillComposerForRetry() {}, retryWriteback: id => { calls.retry.push(id); }, undoRun() {},
    forceCancelStuckTaskForCurrentProject: async () => { calls.force += 1; return { ok: true }; }
  });
  h.restore = () => { globalThis.document = prevDoc; globalThis.window = prevWindow; };
  h.card = (run, event) => {
    const root = doc.createElement('article');
    const toolbar = doc.createElement('button');
    toolbar.setAttribute('data-run-sync-retry', '');
    const undo = doc.createElement('button');
    undo.setAttribute('data-run-undo', '');
    root.append(toolbar, undo, h.timeline.renderCompletionReport(event, run));
    h.timeline.configureUndoButton(root, run);
    h.timeline.configureWritebackButton(root, run);
    return root;
  };
  return h;
}

test('the rendered Next names exactly the recovery buttons the card shows, in Track and untracked runs', () => {
  const tracked = { trackedChangeStatus: 'pending', undoTrackedChanges: [{ key: 'native:doc:c1', id: 'c1', path: 'intro.tex' }] };
  const h = timelineHarness();
  const seen = new Set();
  try {
    for (const retryOps of [0, 2]) {
      for (const fields of [{}, tracked, { ...tracked, trackedChangeStatus: 'accepted' }, { undoStatus: 'applied' }]) {
        const { run, event } = partialRun({ retryOps, fields });
        h.state = { runs: [run] };
        const root = h.card(run, event);
        const next = root.querySelector('.run-outcome-next').querySelector('dd').textContent;
        const shown = actionsOf(root);
        const undo = root.querySelector('[data-run-undo]');
        const undoLabel = !undo.hidden && !undo.disabled ? undo.textContent : '';
        const where = `${JSON.stringify(fields)} retry=${retryOps}: ${next}`;
        seen.add(`undo:${undoLabel}`).add(`retry:${shown.includes('retry-sync')}`);
        assert.equal(next.includes('Retry sync'), shown.includes('retry-sync'), where);
        assert.equal(shown.includes('edit-resend'), !shown.includes('retry-sync'), where);
        for (const key of ['undoRun', 'undoPartialRun']) {
          assert.equal(next.includes(I18n.t('en', key)), I18n.t('en', key) === undoLabel, where);
        }
      }
    }
    // Every variant was exercised: both Undo labels, no Undo, and Retry sync on and off.
    assert.deepEqual([...seen].sort(), ['retry:false', 'retry:true', 'undo:', `undo:${I18n.t('en', 'undoPartialRun')}`,
      `undo:${I18n.t('en', 'undoRun')}`].sort());
  } finally { h.restore(); }
});

test('the toolbar icon steps aside for the labelled card action and follows the running state', () => {
  const h = timelineHarness();
  try {
    const { run, event } = partialRun({ retryOps: 2 });
    h.state = { runs: [run] };
    const root = h.card(run, event);
    assert.equal(root.querySelector('[data-run-sync-retry]').hidden, true);
    h.timeline.configureWritebackButton(root, run, { running: true });
    assert.equal(actionButton(root, 'retry-sync').disabled, true);
    h.timeline.configureWritebackButton(root, run, { running: false });
    assert.equal(actionButton(root, 'retry-sync').disabled, false);
    // A card without the labelled action keeps the icon, which counts edits.
    const bare = h.doc.createElement('article');
    const toolbar = h.doc.createElement('button');
    toolbar.setAttribute('data-run-sync-retry', '');
    bare.append(toolbar);
    h.timeline.configureWritebackButton(bare, run);
    const icon = bare.querySelector('[data-run-sync-retry]');
    assert.equal(icon.hidden, false);
    assert.equal(icon.title, 'Retry sync (2 edits)');
  } finally { h.restore(); }
});

test('a live Force-release is hidden once a newer run starts', () => {
  const h = timelineHarness();
  try {
    const failure = Settlement.buildContentFailure('codex_project_locked', { path: 'codex.run' }, { evidence: { errorCode: 'project_locked' } }, FailureReasons);
    const report = Transcript.buildHumanCompletionReport({ status: 'blocked', operations: [], applyResults: [], failure,
      errorMessage: 'project_locked', includeWriteResult: true, undoCount: 0 });
    const event = { kind: 'report', title: report.title, status: report.status, detail: report.text, detailStructured: report.structured, failure };
    const run = { id: 'locked-timeline', mode: 'auto', status: 'failed', events: [event] };
    RunRecoveryActions.markLiveBlockedRun(run.id, 'owner-token');
    h.state = { runs: [run] };
    const root = h.card(run, event);
    assert.deepEqual(actionsOf(root), ['edit-resend', 'force-release']);
    h.state = { runs: [run, { id: 'next-run' }] };
    h.current = { recordId: 'next-run' };
    h.timeline.configureWritebackButton(root, run, { running: true });
    assert.equal(actionButton(root, 'force-release').hidden, true);
  } finally { h.restore(); }
});

test('a declined upload renders a neutral row with no recovery action', () => {
  const h = timelineHarness();
  try {
    const written = { type: 'edit', path: 'main.tex', replaceAll: after };
    const declined = { type: 'binary-create', path: 'figures/plot.pdf' };
    const applyResult = { applied: [{ operation: written, result: { ok: true, changedDocument: true, verified: true } }],
      skipped: [{ operation: declined, result: { ok: false, code: 'binary_confirmation_rejected',
        reason: 'Binary asset writeback requires explicit confirmation and was skipped.' } }] };
    const operations = [written, declined];
    const facts = Settlement.settle({ operations, applyResult }).facts;
    const failure = Settlement.projectRunSettlement({ settlement: facts }).primaryFailure;
    const report = Transcript.buildHumanCompletionReport({ includeWriteResult: true, undoCount: 0, status: 'failed', failure,
      operations, applyResults: [applyResult], conclusion: Transcript.projectProductConclusion({ origin: 'product', key: 'partial_sync' }, 'en'),
      conclusionSource: { origin: 'product', key: 'writeback', outcome: 'partial_sync', prefixLength: 0 } });
    const event = { kind: 'report', title: report.title, status: report.status, detail: report.text, detailStructured: report.structured, failure };
    const run = { id: 'declined-card', mode: 'auto', status: 'failed', settlement: facts, events: [event] };
    h.state = { runs: [run] };
    const root = h.card(run, event);
    const card = root.querySelector('.run-outcome');
    assert.equal(card.dataset.outcome, 'declined');
    assert.equal(h.timeline.getRunStatusText(run), I18n.t('en', 'runOutcomeDeclined'));
    const reasons = card.querySelectorAll('.run-outcome-file-reason').map(node => node.textContent);
    assert.deepEqual(reasons, [I18n.t('en', 'runOutcomeDeclinedUpload')]);
    assert.deepEqual(actionsOf(root), []);
  } finally { h.restore(); }
});
