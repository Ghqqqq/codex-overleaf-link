'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const Broker = require('../extension/src/content/assetTransferBroker');
const Completion = require('../extension/src/content/runCompletionMeta');
const DiffPanel = require('../extension/src/content/diffReviewPanel');
const Timeline = require('../extension/src/content/runTimelineView');
const Writeback = require('../extension/src/content/writebackController');
const Plan = require('../extension/src/content/writebackPlan');
const Written = require('../extension/src/content/writtenChangesView');
const Audit = require('../extension/src/shared/auditRecords');
const Storage = require('../extension/src/shared/storageDb');
const Transcript = require('../extension/src/shared/agentTranscript');
const I18n = require('../extension/src/shared/i18n');
const Summary = require('../extension/src/shared/summary');
const Undo = require('../extension/src/shared/undoOperations');
const Settlement = require('../extension/src/shared/writebackSettlement');
const { computeLineDiff } = require('../native-host/src/diffEngine');
const { computeTextPatches } = require('../native-host/src/textPatch');
const { estimateNativeOkResponseBytes, NATIVE_OK_RESPONSE_BUDGET_BYTES } = require('../native-host/src/nativeResponseBudget');
const { reduceTaskResult, encodeOutputFrame } = require('../native-host/src/nativeTransportEnvelope');
const { decodeFrames, MAX_NATIVE_OUTPUT_MESSAGE_BYTES } = require('../native-host/src/nativeMessaging');

function rewrite(path, paragraphs, sentences = 4) {
  // Equal-size ASCII drafts, with one paragraph per line.
  function draft(sentence) {
    const line = sentence.repeat(sentences).trimEnd() + '\\par\n';
    return line.repeat(paragraphs);
  }
  const previousContent = draft('We measured accuracy on held-out examples and compared the results across experimental settings. ');
  const content = draft('Our analysis tracks errors over time and reports confidence intervals for each treatment cohort. ');
  return {
    type: 'write', path, previousExists: true, previousContent, content,
    diff: computeLineDiff(previousContent, content, 3, 'en'),
    patches: computeTextPatches(previousContent, content)
  };
}

function nativeTurn(syncChanges, unsupportedChanges = []) {
  const input = {
    status: 'completed', projectId: 'paper', workspacePath: '/workspace/paper',
    assistantMessage: 'I revised the results section.', threadId: 'thread-1',
    syncChanges, unsupportedChanges
  };
  const project = { id: input.projectId, files: syncChanges.filter(change => change.previousExists)
    .map(({ path, previousContent }) => ({ path, content: previousContent })) };
  const frame = encodeOutputFrame({ id: 'run', ok: true, result: reduceTaskResult(input) });
  const [response] = decodeFrames(frame).messages;
  assert.equal(response.ok, true);
  return { project, input, result: response.result };
}

// Full rewrites with short lines already have truncated previews. Even without
// review data these replies exceed the OK budget while fitting the hard frame limit.
const oversized = () => nativeTurn([rewrite('results.tex', 2450, 1)]);
const mixed = () => nativeTurn([rewrite('appendix.tex', 790, 1), rewrite('methods.tex', 820, 1), rewrite('results.tex', 840, 1)]);

test('Native drops the largest inline rewrite when the combined Auto response exceeds the budget', t => {
  for (const [{ input, result }, retained] of [[oversized(), []], [mixed(), ['appendix.tex', 'methods.tex']]]) {
    const bytes = estimateNativeOkResponseBytes(input);
    assert.ok(bytes > NATIVE_OK_RESPONSE_BUDGET_BYTES);
    assert.ok(bytes < MAX_NATIVE_OUTPUT_MESSAGE_BYTES);
    assert.ok(estimateNativeOkResponseBytes(result) <= NATIVE_OK_RESPONSE_BUDGET_BYTES);
    const dropped = result.unsupportedChanges.map(({ path, reason }) => ({ path, reason }));
    t.diagnostic(`${input.syncChanges.length} file(s), ${bytes} response bytes, withheld ${JSON.stringify(dropped)}`);
    assert.deepEqual(dropped, [{ path: 'results.tex', reason: 'text_payload_exceeds_native_message_limit' }]);
    assert.deepEqual(result.syncChanges.map(change => change.path), retained);
  }
});

function panelFixture(locale) {
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.children = [];
      this.dataset = {};
      this.text = '';
    }
    setAttribute(name, value) { this[name] = value; }
    set textContent(value) { this.text = value; }
    get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    find(tag) { return this.tag === tag ? this : this.children.map(child => child.find(tag)).find(Boolean); }
  }
  const document = { createElement: tag => new Element(tag) };
  const events = new Element('div');
  const tx = (en, zh) => locale === 'zh' ? zh : en;
  const tr = (key, values) => I18n.t(locale, key, values);
  const panel = DiffPanel.createDiffReviewPanelController({ document, tr, getRunEvents: () => events,
    renderWrittenChanges: changes => Written.render(changes, { document, tx }) });
  return { events, panel, tr, tx };
}

async function finishAuto({ project, result }, locale = 'en', mode = 'auto', options = {}) {
  // Load the browser modules whole. Sharing Function preserves the orchestrator's settlement check across realms.
  const window = {};
  for (const name of ['applyResultFormatters', 'writebackOrchestrator']) {
    vm.runInNewContext(fs.readFileSync(require.resolve(`../extension/src/content/${name}`), 'utf8'),
      { window, Function, setTimeout, clearTimeout });
  }
  const { events, panel, tx, tr } = panelFixture(locale);
  const getAppliedEntries = result => result.applied || [];
  const getSkippedEntries = result => result.skipped || [];
  const plan = Plan.create({ tx, tr, getAppliedEntries, getSkippedEntries,
    normalizeSafeProjectPath: require('../extension/src/shared/projectFiles').normalizeSafeProjectPath,
    GovernanceRules: require('../extension/src/shared/governanceRules'), getGovernanceRulesForCurrentProject: () => options.rules || {} });

  // Simulate the editor and save indicator at the Page RPC boundary. Only dispatched edits can change the files.
  const files = new Map(project.files.map(file => [file.path, file.content]));
  async function callPageBridge(method, params) {
    assert.equal(params.runProjectId, project.id);
    if (method === 'applyOperations' && options.applyPage) return options.applyPage(method, params);
    if (method === 'waitForSaveState' && options.saveError) throw options.saveError;
    if (method === 'invalidateProjectSnapshot') return { ok: true };
    if (method === 'getProjectSnapshot') return { id: project.id, files: Array.from(files, ([path, content]) => ({ path, content })) };
    if (method === 'waitForSaveState') return { ok: true, state: 'verified_saved' };
    assert.equal(method, 'applyOperations');
    const applied = params.operations.map(operation => {
      const patch = operation.type === 'create' ? { ok: true, text: operation.content }
        : Undo.applyTextPatches(files.get(operation.path), operation.patches);
      assert.ok(patch.ok, patch.reason);
      files.set(operation.path, patch.text);
      return { operation, result: { ok: true, changedDocument: true, verified: true, verifiedContent: patch.text } };
    });
    return { ok: true, applied, skipped: [] };
  }
  async function sendBackgroundNative({ method, params }) {
    if (method === 'mirror.invalidate') return { ok: true, result: { invalidated: true } };
    if (method === 'mirror.sync') return { ok: true };
    return { ok: true, result: { ok: true,
      confirmed: params.expectedFiles.map(({ path, sha256 }) => ({ path, hash: sha256 })) } };
  }

  let report;
  const run = { id: 'run', mode, events: [] };
  const appendRunEvent = event => run.events.push(event);
  const { appendApplyResult } = window.CodexOverleafApplyResultFormatters.create({
    tx, tr, i18n: I18n, getLocale: () => locale, FailureReasons: require('../extension/src/shared/failureReasons'),
    getAppliedEntries, getSkippedEntries, appendRunEvent
  });
  const orchestrator = window.CodexOverleafWritebackOrchestrator.create({
    ...plan, tx, tr, getLocale: () => locale, getCurrentProjectId: () => project.id,
    getCurrentRunView: () => ({ runProjectId: project.id, recordId: run.id, sessionId: 'session' }),
    cleanFinalAnswer: value => value.trim(), getAssistantAnswerForCurrentRun: () => '', getSkippedEntries,
    hasApplyResultEntries: value => Boolean(getAppliedEntries(value).length || getSkippedEntries(value).length),
    hasSkippedApplyOperations: Summary.hasSkippedApplyOperations,
    writebackController: Writeback, writebackSettlement: Settlement,
    buildSyncApplyOperations: Writeback.buildSyncApplyOperations,
    getAppliedOperationPaths: Writeback.getAppliedOperationPaths, getAppliedSyncChanges: Writeback.getAppliedSyncChanges,
    compileAdapter: require('../extension/src/shared/compileAdapter'),
    assetTransferBroker: Broker.create({ callPageBridge, sendBackgroundNative }), callPageBridge, sendBackgroundNative,
    ensureReviewingBeforeWrite: options.ensureReviewingBeforeWrite || (async () => ({ ok: true })),
    stageWritebackRecovery: options.stageWritebackRecovery, resetContextProject() {}, sanitizeRunProjectSnapshot: value => value,
    appendRunEvent, appendApplyResult, appendOperationsPreview() {},
    appendPartialWritebackWarning() {}, renderReadOnlyDiffReview: panel.renderReadOnlyDiffReview, formatWritebackSkippedNextStep: () => '',
    appendChangeSummary: Summary.buildChangeSummaryLine,
    recordUndoFromApply(base, applied) {
      Object.assign(run, Undo.buildUndoCheckpoint(base, applied.applied.map(item => item.operation)));
    },
    appendCompletionReport(input) {
      report = Transcript.buildHumanCompletionReport({ ...input, locale, includeWriteResult: true,
        undoCount: run.undoOperations?.length || 0 });
      appendRunEvent({ kind: 'report', status: report.status, detailStructured: report.structured, failure: input.failure });
    }
  });
  let outcome;
  try {
    outcome = await orchestrator.applySyncChangesToOverleaf(result.syncChanges, project, {
      mode: run.mode, requireReviewing: options.requireReviewing === true, autoRecompile: false,
      assistantMessage: result.assistantMessage, unsupportedChanges: result.unsupportedChanges
    });
  } finally {
    await orchestrator.getPendingMirrorRefresh();
  }
  run.settlement = outcome.settlement.facts;
  run.status = report.status;
  const rows = Completion.projectCompletionMeta(report.structured.meta, run, {
    tx, tr, getLocale: () => locale, projectRunSettlement: Settlement.projectRunSettlement,
    isTrackedChangeLifecycleRun: Timeline.create().isTrackedChangeLifecycleRun
  });
  const summary = Completion.summarizeCompletionMeta(rows, run, { tx, failed: report.status === 'failed' });
  const writeResult = rows.find(row => row.key === 'writeResult').value;
  const [written, skipped] = writeResult.match(/\d+/g).map(Number);
  return { files, outcome, summary, events, run, body: Completion.projectCompletionBody(report.structured.body, tx),
    counts: { status: report.status, written, skipped, hasSkippedOperations: outcome.hasSkippedOperations } };
}

test('Auto reports the file and size limit for a withheld edit, even when other files were written', async t => {
  const turns = [oversized(), mixed()];
  const results = [];
  for (const turn of turns) {
    const finished = await finishAuto(turn);
    t.diagnostic(`Audit ${finished.outcome.audit.resultStatus}, panel ${finished.summary.facts.map(fact => fact.text).join(', ')}`);
    for (const change of turn.input.syncChanges) {
      const expected = change.path === 'results.tex' ? change.previousContent : change.content;
      assert.ok(finished.files.get(change.path) === expected, `Unexpected editor bytes for ${change.path}`);
    }
    results.push(finished);
  }
  const observed = results.map(result => result.counts);
  assert.deepEqual(observed, [
    { status: 'failed', written: 0, skipped: 1, hasSkippedOperations: true },
    { status: 'failed', written: 2, skipped: 1, hasSkippedOperations: true }
  ], `results.tex was withheld. Auto reported (alone, mixed) ${JSON.stringify(observed)}`);
  for (const { outcome, summary, body } of results) {
    assert.ok(summary.facts.some(fact => fact.key === 'skip'));
    assert.notEqual(outcome.audit.resultStatus, 'completed');
    assert.ok(outcome.audit.skippedFiles.some(file => file.path === 'results.tex' && file.reason));
    assert.ok(body.includes('results.tex'), 'The completion report must identify the unwritten file');
    assert.match(body, /\b(too large|too big|limit|budget)\b/i, 'Explain the transport size limit in the report');
  }
});

test('a small Auto rewrite reaches the editor and is reported as written', async () => {
  const change = rewrite('results.tex', 1);
  const { files, counts, outcome } = await finishAuto(nativeTurn([change]));
  assert.equal(files.get(change.path), change.content);
  assert.deepEqual(counts, { status: 'completed', written: 1, skipped: 0, hasSkippedOperations: false });
  assert.deepEqual(outcome.audit.appliedFiles.map(file => file.path), [change.path]);
});

test('large Auto rewrites lose only preview data and retain a localized receipt and a reversible edit', async () => {
  const original = rewrite('results.tex', 420);
  const turn = nativeTurn([original]);
  assert.ok(estimateNativeOkResponseBytes(turn.input) > NATIVE_OK_RESPONSE_BUDGET_BYTES);
  assert.ok(estimateNativeOkResponseBytes(turn.result) <= NATIVE_OK_RESPONSE_BUDGET_BYTES);
  assert.deepEqual(turn.result.unsupportedChanges, []);
  const [sent] = turn.result.syncChanges;
  assert.ok(original.diff[0].lines.length > 1);
  assert.equal(sent.diff[0].truncated, true);
  assert.deepEqual(sent.patches, original.patches);
  assert.equal(sent.content, original.content);
  assert.equal(sent.previousContent, original.previousContent);
  for (const locale of ['en', 'zh']) {
    const { files, events, counts, run } = await finishAuto(turn, locale);
    assert.equal(files.get(original.path), original.content);
    assert.deepEqual(counts, { status: 'completed', written: 1, skipped: 0, hasSkippedOperations: false });
    const inverse = run.undoOperations[0];
    assert.equal(Undo.applyTextPatches(original.content, inverse.patches).text, original.previousContent);
    const row = events.find('details');
    assert.ok(row.textContent.includes(original.path));
    assert.match(row.textContent, /\+420−420/);
    row.open = true;
    row.dispatchEvent(new Event('toggle'));
    assert.match(row.textContent, locale === 'zh' ? /已写入.*预览过大/ : /applied.*preview is too large/i);
  }
});

test('Native trims previews largest first and tries all previews before withholding an edit', () => {
  for (const [sizes, compacted] of [[[130, 140, 150], ['results.tex']], [[170, 180, 190], ['appendix.tex', 'methods.tex', 'results.tex']]]) {
    const changes = ['appendix.tex', 'methods.tex', 'results.tex'].map((path, index) => rewrite(path, sizes[index]));
    const { result } = nativeTurn(changes);
    assert.deepEqual(result.unsupportedChanges, []);
    assert.deepEqual(result.syncChanges.filter(change => change.diff[0].truncated).map(change => change.path), compacted);
    assert.deepEqual(result.syncChanges.map(change => change.path), changes.map(change => change.path));
  }
});

test('a compacted preview stays visible and pending until the reviewer accepts or rejects the file', () => {
  const { result } = nativeTurn([rewrite('results.tex', 420)]);
  for (const locale of ['en', 'zh']) {
    const { panel } = panelFixture(locale);
    for (const accept of [false, true]) {
      const review = panel.createDiffReviewElement(result.syncChanges);
      assert.ok(review.container.textContent.includes('results.tex'));
      assert.match(review.container.textContent, locale === 'zh' ? /预览过大/ : /preview is too large/i);
      assert.doesNotMatch(review.container.textContent, /已写入|was applied/i);
      assert.equal(review.getPendingCount(), 1);
      assert.deepEqual(review.getAcceptedChanges(), []);
      review.decideFileChange('results.tex', accept);
      assert.equal(review.getPendingCount(), 0);
      assert.deepEqual(review.getAcceptedChanges(), accept ? result.syncChanges : []);
    }
  }
});

test('withheld edits appear once in settlement, audit and the localized finished card', async () => {
  for (const turn of [oversized(), mixed()]) {
    for (const locale of ['en', 'zh']) {
      const { outcome, run, body, counts } = await finishAuto(turn, locale);
      const code = 'text_payload_exceeds_native_message_limit';
      assert.equal(counts.skipped, 1);
      assert.deepEqual(outcome.audit.skippedFiles.map(file => file.reason), [code]);
      assert.deepEqual(run.settlement.failures.map(failure => failure.code), [code]);
      assert.equal(run.settlement.failures[0].file, 'results.tex');
      assert.equal(run.settlement.failures[0].changedDocument, false);
      const card = Completion.projectFinishedRun(run, locale, { projectRunSettlement: Settlement.projectRunSettlement });
      assert.equal(card.kind, counts.written ? 'partly-written' : 'not-written');
      const skipped = card.files.filter(item => !item.written);
      const reason = counts.written ? skipped[0].reason : card.title;
      assert.equal(counts.written ? skipped[0].file : card.file, 'results.tex');
      for (const text of [reason, body]) assert.match(text, locale === 'zh' ? /消息大小限制/ : /message size limit/i);
    }
  }
});

test('a withheld binary counts as a skip, while Ask and unrelated artifacts remain zero-write successes', async () => {
  const binary = nativeTurn([{ type: 'binary-create', path: 'plot.pdf', contentBase64: Buffer.alloc(750000).toString('base64') }]);
  const auto = await finishAuto(binary);
  assert.equal(auto.counts.skipped, 1);
  assert.equal(auto.outcome.audit.skippedFiles[0].reason, 'binary_payload_exceeds_native_message_limit');
  assert.match(auto.body, /plot\.pdf/);
  const artifact = nativeTurn([]);
  artifact.result.unsupportedChanges.push({ path: 'main.pdf', reason: 'generated_artifact' });
  for (const result of [await finishAuto(binary, 'en', 'ask'), await finishAuto(artifact)]) {
    assert.deepEqual(result.counts, { status: 'completed', written: 0, skipped: 0, hasSkippedOperations: false });
  }
});

function buildArtifacts() {
  return Array.from({ length: 6000 }, (_, i) => ({
    type: 'unsupported-local-file', path: `build/appendix-${i}.aux`, reason: 'generated_artifact',
    previousExists: false, size: 100, detail: 'Generated by the LaTeX build in the local workspace'
  }));
}

test('whole-response fallback retains bounded write evidence and never reports a zero-skip Auto success', async () => {
  const artifacts = buildArtifacts();
  const reason = 'native_response_payload_exceeds_native_message_limit';
  const turn = nativeTurn([rewrite('results.tex', 1)], artifacts);
  assert.ok(turn.result.unsupportedChanges.some(item => item.reason === reason));
  for (const locale of ['en', 'zh']) {
    const { outcome, counts, body, run } = await finishAuto(turn, locale);
    assert.deepEqual(counts, { status: 'failed', written: 0, skipped: 1, hasSkippedOperations: true });
    assert.deepEqual(outcome.audit.skippedFiles.map(file => file.path), ['results.tex']);
    assert.ok(body.includes('results.tex'));
    assert.match(body, locale === 'zh' ? /消息大小限制/ : /message size limit/i);
    const card = Completion.projectFinishedRun(run, locale, { projectRunSettlement: Settlement.projectRunSettlement });
    assert.equal(card.kind, 'not-written');
    assert.equal(card.file, 'results.tex');

    // Older hosts only returned the pathless reason.
    const legacy = nativeTurn([], [{ type: 'unsupported-local-file', path: '', reason }]);
    const fallback = await finishAuto(legacy, locale);
    assert.equal(fallback.counts.status, 'failed');
    assert.equal(fallback.counts.skipped, 1);
    assert.match(fallback.body, locale === 'zh' ? /消息大小限制/ : /message size limit/i);
    assert.equal(Completion.projectFinishedRun(fallback.run, locale, {
      projectRunSettlement: Settlement.projectRunSettlement
    }).kind, 'not-written');
  }

  // The final fallback also drops operations with no inline body, such as asset references.
  const assets = Array.from({ length: 80 }, (_, i) => ({
    type: 'binary-create', path: `figure-${i}.png`, assetRef: { id: `asset-${i}` }
  }));
  const large = nativeTurn(assets, artifacts);
  const notices = large.result.unsupportedChanges;
  const omitted = notices.find(item => item.reason === reason).omittedWriteCount;
  const retained = notices.filter(item => item.path);
  assert.ok(retained.length > 0 && omitted > 0);
  assert.equal(retained.length + omitted, assets.length);
  assert.ok(retained.every(item => assets.some(asset => asset.path === item.path)));
  assert.ok(estimateNativeOkResponseBytes(large.result) <= NATIVE_OK_RESPONSE_BUDGET_BYTES);
  const finished = await finishAuto(large);
  assert.equal(finished.counts.skipped, assets.length);
  assert.match(finished.body, new RegExp(`\\b${omitted} skipped`));

  // A long path must be withheld intact or counted as omitted, never shortened
  // into a different file name. Exercise the byte cap before the entry cap.
  const longPaths = assets.slice(0, 20).map(asset => ({ ...asset,
    path: '章节资料/'.repeat(80) + asset.path }));
  const bounded = nativeTurn(longPaths, artifacts).result.unsupportedChanges;
  assert.ok(bounded.find(item => item.reason === reason).omittedWriteCount > 0);
  assert.ok(bounded.filter(item => item.path).every(item => longPaths.some(asset => asset.path === item.path)));
});

test('Stop during Reviewing or Editing verification preserves known transport skips in the cancellation report and audit', async () => {
  const turn = mixed();
  for (const requireReviewing of [true, false]) {
    const stop = Object.assign(new Error('The run was cancelled by the user.'), { code: 'codex_cancelled' });
    await assert.rejects(finishAuto(turn, 'en', 'auto', {
      requireReviewing,
      async ensureReviewingBeforeWrite(operations, options) {
        assert.equal(options.requireReviewing, requireReviewing);
        assert.equal(operations.length, 2);
        throw stop;
      }
    }), error => error === stop);
    const outcome = stop.writebackOutcome;
    assert.ok(outcome?.applied, 'Stop lost the known pre-dispatch skips');
    const report = Transcript.buildHumanCompletionReport({
      conclusionKey: 'cancelled', status: 'cancelled', locale: 'en', includeWriteResult: true,
      operations: outcome.operations, applyResults: [outcome.applied]
    });
    assert.match(report.structured.meta.find(row => row.key === 'writeResult').value, /wrote 0 items, skipped 1 item/);
    assert.match(report.structured.body, /results\.tex/);
    const audit = require('../extension/src/shared/auditRecords').buildAuditFinalRecord(outcome.audit);
    assert.equal(audit.resultStatus, 'cancelled');
    assert.deepEqual(audit.skippedFiles.map(file => file.path), ['results.tex']);
    assert.equal(audit.skippedFiles[0].reason, 'text_payload_exceeds_native_message_limit');
    assert.deepEqual(audit.appliedFiles, []);
    assert.equal(outcome.settlement.facts.documentEffect, 'unchanged');
    assert.deepEqual(outcome.settlement.facts.failures.map(f => f.code), ['text_payload_exceeds_native_message_limit']);
  }
});

test('preflight governance retains its original single skip and primary failure alongside policy-withheld files', async () => {
  for (const reason of ['subagent_unfinished_output', 'subagent_unauthorized_edit', 'selection_scope_violation']) {
    const turn = nativeTurn([rewrite('main.tex', 1)], [{ type: 'unsupported-local-file', path: 'other.tex', reason }]);
    const { counts, run, outcome } = await finishAuto(turn, 'en', 'auto', { rules: { readonlyPatterns: ['main.tex'] } });
    assert.equal(counts.skipped, 1, reason);
    assert.equal(Settlement.projectRunSettlement(run).primaryFailure.code, 'governance_readonly');
    assert.deepEqual(outcome.audit.skippedFiles.map(item => item.path), ['main.tex']);

    const allowed = await finishAuto(turn);
    assert.equal(allowed.counts.written, 1);
    assert.deepEqual(allowed.outcome.audit.skippedFiles.map(item => item.path), ['other.tex']);
  }
});

test('preview savings take priority over total file size to preserve small-diff hunk review', () => {
  const previousContent = 'A long chapter with many unchanged paragraphs. '.repeat(6).concat('\n').repeat(1000);
  const content = previousContent.replace('long', 'short');
  const minor = { type: 'write', path: 'chapter.tex', previousExists: true, previousContent, content,
    diff: computeLineDiff(previousContent, content), patches: computeTextPatches(previousContent, content) };
  const major = rewrite('results.tex', 190);
  assert.ok(JSON.stringify(minor).length > JSON.stringify(major).length);
  assert.ok(JSON.stringify(minor.diff).length < JSON.stringify(major.diff).length);
  const { input, result } = nativeTurn([minor, major]);
  assert.ok(estimateNativeOkResponseBytes(input) > NATIVE_OK_RESPONSE_BUDGET_BYTES);
  assert.deepEqual(result.unsupportedChanges, []);
  assert.deepEqual(result.syncChanges[0].diff, minor.diff);
  assert.equal(result.syncChanges[1].diff[0].truncated, true);
  const review = require('../extension/src/content/reviewHunks').buildReviewModel(result.syncChanges);
  assert.equal(review.files[0].reviewable, true);
});

test('a withheld deletion is reported as a deletion in the audit, settlement and report', async () => {
  const turn = nativeTurn([{ type: 'delete', path: 'old.tex', previousExists: true, previousContent: 'a'.repeat(990000) }]);
  assert.equal(turn.result.unsupportedChanges[0].attemptedChangeType, 'delete');
  const { outcome, run, body } = await finishAuto(turn);
  assert.equal(outcome.audit.skippedFiles[0].type, 'delete');
  assert.equal(run.settlement.failures[0].operationType, 'delete');
  assert.match(body, /old\.tex: delete/);
});

function creationWithWithheldEdit() {
  return nativeTurn([rewrite('results.tex', 2450, 1),
    { type: 'write', path: 'new.tex', content: 'new text', previousExists: false }]);
}

// Feed the cancellation payload to the same report, card and audit builders as the runtime.
function cancelledRecord(outcome = {}) {
  const report = Transcript.buildHumanCompletionReport({
    conclusionKey: 'cancelled', status: 'cancelled', locale: 'en', includeWriteResult: true,
    conclusion: Transcript.projectProductConclusion({ origin: 'product', key: 'cancelled' }, 'en'),
    operations: outcome.operations || [], applyResults: outcome.applied ? [outcome.applied] : [],
    saveVerification: outcome.saveVerification
  });
  const settlement = outcome.settlement?.facts;
  const run = { mode: 'auto', status: 'cancelled', settlement, events: [{ kind: 'report', detailStructured: report.structured }] };
  const card = Completion.projectFinishedRun(run, 'en', { projectRunSettlement: Settlement.projectRunSettlement });
  const audit = Storage.buildAuditLogRecord(Audit.buildAuditFinalRecord({
    draft: { id: 'audit', createdAt: '2026-01-01T00:00:00Z' }, completedAt: '2026-01-01T00:00:01Z',
    ...outcome.audit, resultStatus: 'cancelled'
  }));
  return { report, settlement, card, audit };
}

test('Stop during recovery staging carries transport skips through a Page request cancelled before dispatch', async () => {
  const contract = require('../extension/src/shared/pageRpcContract');
  let cancelled = false;
  const page = require('../extension/src/content/pageBridgeClient').create({
    window: { removeEventListener() {}, postMessage() { assert.fail('Stop must prevent Page dispatch'); } },
    crypto: { randomUUID: () => 'request' }, contract, compatibility: require('../extension/src/shared/compatibility'),
    isCancellationRequested: () => cancelled
  });
  let stop;
  await assert.rejects(finishAuto(creationWithWithheldEdit(), 'en', 'auto', {
    async stageWritebackRecovery(operations) {
      assert.equal(operations[0].type, 'create');
      await Promise.resolve();
      cancelled = true;
    },
    applyPage: (method, params) => page.send(method, params, contract.resolveDispatchPolicy(method, {}, params))
  }), error => {
    stop = error;
    return error.code === 'codex_cancelled' && error.requestDispatched === false;
  });
  const { card, settlement, audit, report } = cancelledRecord(stop.writebackOutcome);
  assert.equal(card.skipped, 1);
  assert.equal(card.wrote, 0);
  assert.match(report.structured.body, /results\.tex/);
  assert.equal(settlement.documentEffect, 'unchanged');
  assert.deepEqual(settlement.failures.map(f => f.file), ['results.tex']);
  assert.deepEqual(audit.skippedFiles.map(f => f.path), ['results.tex']);
  assert.deepEqual(audit.appliedFiles, []);
});

test('explicit zero withheld writes in a whole-response fallback preserves artifact-only success', async () => {
  const turn = nativeTurn([], buildArtifacts());
  assert.equal(turn.result.unsupportedChanges[0].omittedWriteCount, 0);
  const { counts, run, outcome } = await finishAuto(turn);
  assert.deepEqual(counts, { status: 'completed', written: 0, skipped: 0, hasSkippedOperations: false });
  assert.deepEqual(outcome.audit.skippedFiles, []);
  assert.deepEqual(run.settlement.failures, []);
});

test('ordinary Stop with a read-only sibling preserves the neutral pre-transport cancellation record', async () => {
  const turn = nativeTurn([rewrite('protected.tex', 1), rewrite('eligible.tex', 1)]);
  const stop = Object.assign(new Error('Cancelled by the user'), { code: 'codex_cancelled' });
  await assert.rejects(finishAuto(turn, 'en', 'auto', {
    rules: { readonlyPatterns: ['protected.tex'] }, requireReviewing: true,
    async ensureReviewingBeforeWrite(operations) {
      assert.equal(operations.length, 1);
      assert.equal(operations[0].path, 'eligible.tex');
      throw stop;
    }
  }), error => error === stop);
  const actual = cancelledRecord(stop.writebackOutcome);
  // baccfe9 propagated the cancellation without a writeback outcome.
  assert.equal(actual.card.kind, 'cancelled');
  assert.equal(actual.card.skipped, 0);
  assert.equal(actual.settlement, undefined);
  assert.deepEqual(actual.audit.skippedFiles, []);
  assert.equal(JSON.stringify(actual), JSON.stringify(cancelledRecord()));
});

test('Stop during save confirmation and after sync keeps actual applied and withheld files in the cancelled audit', async () => {
  const turn = creationWithWithheldEdit();
  const stop = Object.assign(new Error('Cancelled by the user'), { code: 'codex_cancelled' });
  await assert.rejects(finishAuto(turn, 'en', 'auto', { saveError: stop }), error => error === stop);
  const completed = await finishAuto(turn);
  for (const outcome of [stop.writebackOutcome, completed.outcome]) {
    const { card, audit } = cancelledRecord(outcome);
    assert.equal(card.wrote, 1);
    assert.equal(card.skipped, 1);
    assert.equal(audit.resultStatus, 'cancelled');
    assert.deepEqual(audit.appliedFiles.map(f => f.path), ['new.tex']);
    assert.deepEqual(audit.skippedFiles.map(f => f.path), ['results.tex']);
    assert.equal(audit.saveVerification.state, outcome.saveVerification.state);
  }
});

test('aggregate transport skips survive audit storage and diagnostics without invented file names', async () => {
  const assets = Array.from({ length: 80 }, (_, i) => ({
    type: 'binary-create', path: `figure-${i}.png`, assetRef: { id: `asset-${i}` }
  }));
  const { outcome, run, counts } = await finishAuto(nativeTurn(assets, buildArtifacts()));
  const audit = Audit.buildAuditFinalRecord(outcome.audit);
  const stored = Storage.buildAuditLogRecord(audit);
  const restored = Audit.normalizeAuditLogRecord(stored);
  const diagnostics = Audit.buildDiagnosticBundle({ auditLogs: [stored], run });
  assert.equal(counts.skipped, 80);
  assert.equal(diagnostics.auditLogs[0].skippedFileCount, 80);
  assert.equal(diagnostics.run.writeback.skippedCount, 80);
  for (const record of [audit, stored, restored]) {
    assert.equal(record.omittedSkippedCount, 48);
    assert.equal(record.skippedFiles.length, 32);
    assert.ok(record.skippedFiles.every(file => assets.some(asset => asset.path === file.path)));
  }
  const { omittedSkippedCount, ...legacy } = stored;
  assert.deepEqual(Storage.buildAuditLogRecord(legacy), legacy);
  assert.equal(Object.hasOwn(Audit.normalizeAuditLogRecord(legacy), 'omittedSkippedCount'), false);
  for (const normalize of [Storage.buildAuditLogRecord, Audit.normalizeAuditLogRecord]) {
    for (const invalid of [-1, 0.5, NaN, Infinity, '1', null]) {
      assert.deepEqual(normalize({ ...legacy, omittedSkippedCount: invalid }), normalize(legacy));
    }
    assert.equal(normalize({ ...legacy, omittedSkippedCount: 1000001 }).omittedSkippedCount, 1000000);
  }
});

test('oversized thread metadata cannot escape the Native reducer over budget', () => {
  const huge = 't'.repeat(MAX_NATIVE_OUTPUT_MESSAGE_BYTES);
  const reduced = reduceTaskResult({ status: 'completed', projectId: 'paper', threadId: huge,
    syncChanges: [rewrite('results.tex', 1)], unsupportedChanges: [] });
  assert.ok(estimateNativeOkResponseBytes(reduced) <= NATIVE_OK_RESPONSE_BUDGET_BYTES);
  assert.equal(reduced.projectId, 'paper');
  assert.ok(!reduced.threadId, 'Never substitute a partial thread identifier');
  assert.ok(reduced.unsupportedChanges.some(item => item.path === 'results.tex'));
  assert.equal(decodeFrames(encodeOutputFrame({ id: 'run', ok: true, result: reduced })).messages[0].ok, true);
});
