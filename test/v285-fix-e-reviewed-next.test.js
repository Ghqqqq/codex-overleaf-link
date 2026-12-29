'use strict';
// v2.8.5 fix-e S5/E6: after a Track-mode partial write whose suggestions were
// all handled in Overleaf's own Review panel, the card hides Accept and Undo
// and says "Reviewed in Overleaf". Its Next text and Details then name no Undo
// or Accept either, in English and Chinese. The reviewed state is transient:
// saved history is unchanged, and a partial write that was not reviewed keeps
// its Undo advice.
const test = require('node:test');
const assert = require('node:assert/strict');
const Transcript = require('../extension/src/shared/agentTranscript');
const Settlement = require('../extension/src/shared/writebackSettlement');
const Failures = require('../extension/src/shared/failureReasons');
const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Undo = require('../extension/src/shared/undoOperations');
const RunPresence = require('../extension/src/content/runPresence');
const RunResultActions = require('../extension/src/content/runResultActions');
const RunFailureNotice = require('../extension/src/content/runFailureNotice');
const RunTimelineView = require('../extension/src/content/runTimelineView');
const Review = require('../extension/src/content/runReviewController');
const Completion = require('../extension/src/content/runCompletionMeta');
const { createDom } = require('./_helpers/v285FixbRuntime');

const LOCALES = ['en', 'zh'];
const before = 'Original.\n', after = 'Original.\n% added\n';
const label = (locale, key) => I18n.t(locale, key);
const tick = () => new Promise(resolve => setImmediate(resolve));
const ref = { key: 'native:' + JSON.stringify(['c1', 'insert', 21, 28, '7:1a:2b']), id: 'c1', path: 'intro.tex' };

// Track mode wrote intro.tex as a suggestion; main.tex failed a retryable write.
function trackedPartialRun(locale) {
  const ops = ['intro.tex', 'main.tex'].map(file => ({ type: 'edit', path: file, replaceAll: after }));
  const failure = Failures.normalizeWritebackFailure({ ok: false, code: 'write_operation_failed' }, ops[1]);
  const applyResult = { applied: [{ operation: ops[0], result: { ok: true, changedDocument: true, verified: true, verifiedContent: after } }],
    skipped: [{ operation: ops[1], result: { ok: false, code: 'write_operation_failed', failure } }] };
  const report = Transcript.buildHumanCompletionReport({ includeWriteResult: true, locale, status: 'failed', failure,
    operations: ops, applyResults: [applyResult], undoCount: 1,
    conclusion: Transcript.projectProductConclusion({ origin: 'product', key: 'partial_sync' }, locale),
    conclusionSource: { origin: 'product', key: 'writeback', outcome: 'partial_sync', prefixLength: 0 } });
  const event = { kind: 'report', title: report.title, status: report.status, detail: report.text, detailStructured: report.structured, failure };
  const applied = [{ type: 'edit', path: 'intro.tex', replaceAll: after, verifiedContent: after }];
  return { id: 'partial', mode: 'auto', status: 'failed', partialWriteback: true, runProjectId: 'p1',
    settlement: Settlement.settle({ operations: ops, applyResult }).facts,
    ...Undo.buildUndoCheckpoint({ files: [{ path: 'intro.tex', content: before }] }, applied),
    undoExpectedFiles: [{ path: 'intro.tex', content: before }],
    trackedChangeStatus: 'pending', undoTrackedChanges: [ref], events: [event] };
}

// The real review controller, with the read-only Page check stubbed: the
// captured suggestion is no longer in Overleaf's ledger.
function reviewFor(run, locale) {
  return Review.create({
    Modules: { SessionState: State, UndoOperations: Undo, I18n }, WritebackSettlement: Settlement, trackedChangeInFlight: new Map(),
    findRunRecord: id => id === run.id ? run : null, getCurrentProjectId: () => 'p1', tr: (key, params) => I18n.t(locale, key, params),
    isTrackedChangeLifecycleRun: value => Boolean(value.trackedChangeStatus),
    checkTrackedChangePresence: async () => ({ ok: true, files: [{ path: 'intro.tex', state: 'absent' }] }),
    appendRunRecordEvent: () => assert.fail('the reviewed state is never written to history'), refreshRunCardControls() {}
  });
}

function timeline(locale, review) {
  const tr = (key, params) => I18n.t(locale, key, params), tx = (en, zh) => locale === 'zh' ? zh : en;
  return RunTimelineView.create({
    I18n, FailureReasons: Failures, RunPresence, RunResultActions: RunResultActions.create({ tr }), RunFailureNotice,
    RunGuidanceView: { getGuidanceText: () => '', reconcileGuidance() {} },
    tr, tx, rawTr: tr, rawTx: tx, getPanelBrandId: () => 'codex', getLocale: () => locale,
    getPanel: () => document.createElement('div'), getState: () => ({ runs: [] }), formatElapsed: () => '0s', formatEventTime: () => '',
    cssEscape: value => value, sanitizeAssistantVisibleText: value => String(value || ''), sanitizeAssistantVisibleValue: value => value,
    renderMarkdownBlockText: (node, value) => { node.textContent = value; }, buildMarkdownInlineNodes: value => [String(value)],
    projectRunSettlement: Settlement.projectRunSettlement, trackedChangeInFlight: new Map(), getRunUndoCount: run => run.undoTrackedChanges?.length || 0,
    decorateCompletionReport() {}, renderAttachmentPreviewList() {},
    isRunReviewedInOverleaf: run => review?.isReviewedInOverleaf(run) === true
  });
}

function withDocument(work) {
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = createDom().document;
  globalThis.window = { sessionStorage: { getItem: () => null, setItem() {} } };
  try { return work(); } finally { globalThis.document = previous.document; globalThis.window = previous.window; }
}

function renderCard(run, locale, review) {
  return withDocument(() => {
    const report = timeline(locale, review).renderCompletionReport(run.events.at(-1), run);
    const next = report.querySelector('.run-outcome-next').querySelectorAll('dd')[0].textContent;
    const keys = report.querySelectorAll('dt').map(node => node.dataset.metaKey);
    const values = report.querySelectorAll('dd').map(node => node.textContent);
    return { next, undoRow: values[keys.indexOf('undo')] ?? null, outcome: report.querySelector('.run-outcome')?.dataset.outcome };
  });
}

const ACTION_LABELS = ['undoRun', 'undoPartialRun', 'runAcceptTracked'];

test('a partial write reviewed in Overleaf names no Undo or Accept in Next or Details', async () => {
  for (const locale of LOCALES) {
    const run = trackedPartialRun(locale);
    const stored = JSON.stringify(run);
    const plain = renderCard(run, locale, null);
    assert.equal(plain.outcome, 'partly-written');
    // Not reviewed: the Undo button is shown, so Next still offers it (unchanged).
    assert.ok(plain.next.includes(label(locale, 'undoRun')), `${locale}: ${plain.next}`);

    const review = reviewFor(run, locale);
    assert.equal(await review.syncReviewedInOverleaf(run.id, { force: true }), true);
    await tick();
    const reviewed = renderCard(run, locale, review);
    assert.equal(reviewed.outcome, 'partly-written');
    for (const key of ACTION_LABELS) {
      assert.equal(reviewed.next.includes(label(locale, key)), false, `${locale}: Next must not name ${label(locale, key)}: ${reviewed.next}`);
    }
    assert.ok(reviewed.next.includes(label(locale, 'runOutcomePartialNext')), `${locale}: ${reviewed.next}`);
    // The Details row agrees with the hidden buttons instead of claiming a reversible write.
    assert.equal(reviewed.undoRow, label(locale, 'runReviewedInOverleaf'), locale);
    assert.equal(JSON.stringify(run), stored, `${locale}: saved history is unchanged`);
  }
});

test('the projection takes the transient reviewed state for Next and stored partial Next rows alike', () => {
  for (const locale of LOCALES) {
    const run = trackedPartialRun(locale);
    const options = { projectRunSettlement: Settlement.projectRunSettlement };
    assert.ok(Completion.projectFinishedRun(run, locale, options).nextStep.includes(label(locale, 'undoRun')));
    const reviewedNext = Completion.projectFinishedRun(run, locale, { ...options, reviewedInOverleaf: true }).nextStep;
    assert.equal(reviewedNext, label(locale, 'runOutcomePartialNext'), locale);
    // A retryable skip still names Retry sync, which stays on the card.
    const retry = { ...run, retryWriteback: { operations: [{ type: 'edit', path: 'main.tex', replaceAll: after }] } };
    assert.equal(Completion.projectFinishedRun(retry, locale, { ...options, reviewedInOverleaf: true }).nextStep,
      label(locale, 'runOutcomePartialRetryNext'), locale);

    // The flat/meta path re-projects a stored partial Next row the same way.
    const meta = (value, reviewedInOverleaf) => Completion.projectCompletionMeta(value.events.at(-1).detailStructured.meta, value, {
      tx: (en, zh) => locale === 'zh' ? zh : en, getLocale: () => locale, reviewedInOverleaf,
      isTrackedChangeLifecycleRun: item => Boolean(item.trackedChangeStatus), projectRunSettlement: Settlement.projectRunSettlement
    }).find(row => row.key === 'nextStep').value;
    const stored = structuredClone(run);
    stored.events[0].detailStructured.meta.find(row => row.key === 'nextStep').value = label(locale, 'runOutcomePartialNext');
    assert.ok(meta(stored, false).includes(label(locale, 'undoRun')), locale);
    assert.equal(meta(stored, true), label(locale, 'runOutcomePartialNext'), locale);
  }
});
