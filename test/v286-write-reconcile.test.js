'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Broker = require('../extension/src/content/assetTransferBroker');
const Controller = require('../extension/src/content/writebackController');
const Completion = require('../extension/src/content/runCompletionMeta');
const Settlement = require('../extension/src/shared/writebackSettlement');
const Summary = require('../extension/src/shared/summary');
const Intent = require('../extension/src/shared/writebackIntent');
const Undo = require('../extension/src/shared/undoOperations');
const Transcript = require('../extension/src/shared/agentTranscript');
const Files = require('../extension/src/shared/projectFiles');

const project = { id: 'project-a', files: [{ path: 'main.tex', content: 'body' }, { path: 'ref.bib', content: '' }] };
const changes = project.files.map(({ path, content }) => ({ type: 'write', path, previousContent: content, content: content + '!' }));
const server = content => ({ id: project.id, capabilities: { method: 'overleaf-zip', fullProjectSnapshot: true },
  files: [{ path: 'main.tex', content: 'body!', source: 'overleaf-zip' }, { path: 'ref.bib', content, source: 'overleaf-zip' }] });

// Exercise the Auto path through the actual broker, save checker, settlement and report.
// Only the Page transport, mirror and panel callbacks are substituted.
async function run(snapshot, { allMissing = false, indicator = false } = {}) {
  const window = {}, reads = [], warnings = [], checkpoints = [], reports = [], events = [];
  const view = { runProjectId: project.id, sessionId: 'session', recordId: 'run' };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/writebackOrchestrator'), 'utf8'),
    { window, Function, setTimeout, clearTimeout });
  const tx = en => en, tr = key => key;
  const plan = require('../extension/src/content/writebackPlan').create({ tx, tr,
    normalizeSafeProjectPath: Files.normalizeSafeProjectPath,
    GovernanceRules: require('../extension/src/shared/governanceRules'), getGovernanceRulesForCurrentProject: () => ({}),
    getAppliedEntries: value => value.applied || [], getSkippedEntries: value => value.skipped || [] });
  let writes = 0, operations, receiptReads = 0;
  const callPageBridge = async (method, params) => {
    assert.equal(params.runProjectId, project.id);
    if (method === 'applyOperations') {
      writes++;
      operations = params.operations;
      return { ok: false, code: 'page_bridge_timeout', requestId: 'lost' };
    }
    if (method === 'getWritebackReceipt') {
      receiptReads++;
      assert.equal(params.requestId, 'lost');
      if (allMissing) return { ok: false, code: 'writeback_receipt_missing' };
      return { ok: true, state: 'running', requestId: 'lost', runProjectId: project.id,
        result: { applied: [{ operation: operations[0], result: { ok: true, verified: true, verifiedContent: 'body!' } }] } };
    }
    if (method === 'waitForSaveState') return indicator ? { ok: true, state: 'verified_saved' } : { ok: false, state: 'unavailable' };
    if (method === 'invalidateProjectSnapshot') return { ok: true };
    assert.equal(method, 'getProjectSnapshot');
    reads.push(params);
    return snapshot;
  };
  const api = window.CodexOverleafWritebackOrchestrator.create({ ...plan, tx, tr, getLocale: () => 'en',
    getCurrentProjectId: () => project.id, getCurrentRunView: () => view,
    cleanFinalAnswer: value => value || '', getAssistantAnswerForCurrentRun: () => '',
    writebackController: Controller, writebackSettlement: Settlement,
    buildSyncApplyOperations: Controller.buildSyncApplyOperations, getAppliedOperationPaths: Controller.getAppliedOperationPaths,
    getAppliedSyncChanges: Controller.getAppliedSyncChanges, getSkippedEntries: value => value.skipped || [],
    hasApplyResultEntries: value => Boolean(value.applied.length || value.skipped.length),
    hasSkippedApplyOperations: Summary.hasSkippedApplyOperations, appendChangeSummary: Summary.buildChangeSummaryLine,
    assetTransferBroker: Broker.create({ callPageBridge, receiptTimeoutMs: 0 }), callPageBridge,
    sendBackgroundNative: async ({ params }) => ({ ok: true, result: { invalidated: true, ok: true,
      confirmed: params.expectedFiles?.map(({ path, sha256 }) => ({ path, hash: sha256 })) } }),
    compileAdapter: require('../extension/src/shared/compileAdapter'), resetContextProject() {}, sanitizeRunProjectSnapshot: value => value,
    ensureReviewingBeforeWrite: async () => ({ ok: true }), appendOperationsPreview() {}, appendRunRecordEvent() {},
    appendRunEvent: event => events.push(event), appendApplyResult: value => reports.push(structuredClone(value)),
    appendPartialWritebackWarning: value => warnings.push(structuredClone(value)), renderReadOnlyDiffReview() {},
    formatWritebackSkippedNextStep: () => '',
    recordUndoFromApply(_project, result) {
      checkpoints.push(...result.applied.map(entry => Settlement.attachVerifiedContentToOperation(entry.operation, entry.result)));
    },
    appendCompletionReport(input) {
      const report = Transcript.buildHumanCompletionReport({ ...input, includeWriteResult: true });
      events.push({ kind: 'report', status: report.status, detailStructured: report.structured, failure: input.failure });
    }
  });
  const outcome = await api.applySyncChangesToOverleaf(changes, project, { mode: 'auto', requireReviewing: true, autoRecompile: false });
  await api.getPendingMirrorRefresh();
  assert.equal(writes, 1);
  assert.equal(receiptReads, 1);
  const facts = outcome.settlement.facts;
  const record = { mode: 'auto', status: events.find(item => item.kind === 'report').status, settlement: facts, events };
  const card = Completion.projectFinishedRun(record, 'en', { projectRunSettlement: Settlement.projectRunSettlement });
  return { outcome, applied: outcome.applied, card, facts, checkpoints, reads, warnings, reports,
    retry: Intent.remainingEdits(outcome.applied, project.files) };
}

test('a lost second result matching the saved post-image counts as written, without Track ownership or a premature warning', async () => {
  const { applied, outcome, card, facts, checkpoints, reads, warnings, reports } = await run(server('!'));
  assert.equal(applied.applied.length, 2);
  assert.equal(applied.ok, true);
  assert.equal(applied.skipped.length, 0);
  assert.ok(!applied.receiptUnconfirmed && !applied.code);
  assert.equal(applied.applied[1].result.verification, 'overleaf-zip');
  assert.deepEqual(applied.trackedChanges, []);
  assert.equal(outcome.saveVerification.state, 'verified_saved');
  assert.equal(facts.evidence.applied, 'complete');
  assert.equal(facts.evidence.saved, 'verified');
  assert.equal(facts.evidence.settled, 'complete');
  assert.notEqual(card?.kind, 'check-overleaf');
  assert.equal(outcome.hasSkippedOperations, false);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].skipped.length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(reads.length, 1);
  assert.ok(reads[0].force && reads[0].serverOnly && reads[0].zipOnly && !reads[0].allowEditorNavigation);
  assert.deepEqual(checkpoints.map(op => op.path), ['main.tex', 'ref.bib']);
  const checkpoint = Undo.buildUndoCheckpoint(project, checkpoints);
  const inverse = Undo.buildSnapshotRestoreUndo(checkpoint).operations.find(op => op.path === 'ref.bib');
  assert.equal(inverse.replaceAll, '');
  const Guard = require('../extension/src/shared/staleGuard');
  assert.equal(Guard.checkOperationFreshness(inverse, 'later edit', Guard.buildBaseFileLookup(checkpoint.undoBaseFiles),
    { noTraceUndo: true }).ok, false);
});

test('an exact saved pre-image is an unchanged retryable edit even with a positive save indicator', async () => {
  const { applied, facts, reads, retry, card } = await run(server(''), { indicator: true });
  assert.equal(applied.skipped[0].result.changedDocument, false);
  assert.equal(applied.skipped[0].result.failure.retryable, true);
  assert.equal(facts.fileSettlements.find(file => file.path === 'ref.bib').documentEffect, 'unchanged');
  assert.notEqual(card?.kind, 'check-overleaf');
  assert.deepEqual(retry.operations.map(op => op.path), ['ref.bib']);
  assert.deepEqual(retry.baseFiles, [project.files[1]]);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].serverOnly, true);
});

test('saved bytes different from both images keep the original uncertainty and withhold Retry and Undo', async () => {
  const { applied, facts, retry, card, checkpoints } = await run(server('someone else'));
  assert.equal(applied.skipped[0].result.failure.terminalState, 'needs_review');
  assert.equal(facts.evidence.settled, 'needs-review');
  assert.equal(card?.kind, 'check-overleaf');
  assert.deepEqual(retry.operations, []);
  assert.deepEqual(checkpoints.map(op => op.path), ['main.tex']);
});

test('without a single Page result, one forced ZIP settles each file independently and rejects unrelated evidence', async () => {
  const options = { allMissing: true, indicator: true };
  const mixed = await run(server(''), options);
  assert.deepEqual(mixed.applied.applied.map(entry => entry.operation.path), ['main.tex']);
  assert.deepEqual(mixed.retry.operations.map(op => op.path), ['ref.bib']);
  assert.equal(mixed.reads.length, 1);
  assert.equal(mixed.outcome.saveVerification.state, 'verified_saved');
  const overlay = server('!');
  overlay.files[0].source = 'editor';
  for (const snapshot of [overlay, { ...server('!'), id: 'foreign' }, { ...server('!'), ok: false }]) {
    const unknown = await run(snapshot, options);
    assert.equal(unknown.applied.applied.length, 0);
    assert.equal(unknown.applied.skipped.length, 2);
    assert.deepEqual(unknown.retry.operations, []);
    assert.equal(unknown.card?.kind, 'check-overleaf');
    assert.notEqual(unknown.outcome.saveVerification.state, 'verified_saved');
    assert.equal(unknown.reads.length, 1);
  }
});
