'use strict';
// v2.8.5 FIX-C: Review-panel sync never claims "Reviewed in Overleaf" for a run
// whose own Accept or Undo request may have changed the suggestions, treats
// History-OT ids as unprovable, shows the mixed-file Undo note only when it
// applies, and keeps its per-run state bounded.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Undo = require('../extension/src/shared/undoOperations');
const Settlement = require('../extension/src/shared/writebackSettlement');
const FailureReasons = require('../extension/src/shared/failureReasons');
const Contract = require('../extension/src/shared/pageRpcContract');
const { normalizeSafeProjectPath } = require('../extension/src/shared/projectFiles');
const Capture = require('../extension/src/page/trackedChangeCapture');
const Review = require('../extension/src/content/runReviewController');

const text = 'Original manuscript.\n% added\n';
const nativeRef = (id, file = 'main.tex') => ({ key: 'native:' + JSON.stringify([id, 'insert', 21, 28, '7:1a:2b']), id, path: file, label: 'insert at 21' });
const mergedRef = (id, file = 'main.tex') => ({ key: 'native-merge:' + JSON.stringify([1, 'p1', 'doc-main', '1:a:b', '2:c:d', [], [], '3:e:f']), id, path: file });
const tick = () => new Promise(resolve => setImmediate(resolve));
const files = (...entries) => ({ ok: true, files: entries.map(([file, state]) => ({ path: file, state })) });

// A read-only Page world, as in v285-undo-review-sync.test.js.
function page({ active = 'main.tex', changes, docId = 'doc-main' } = {}) {
  const forbidden = name => () => { throw new Error('read-only check called ' + name); };
  const capture = Capture.create({
    collectElements: () => [], compact: (value, length) => String(value || '').slice(0, length), delay: async () => {},
    getActiveFilePath: () => active, readActiveEditorText: () => text, isInsideCodexPanel: () => false,
    normalizeSafeProjectPath, readNodeSignalText: () => '', getProjectId: () => 'p1',
    checkWritebackRunProjectId: params => params.runProjectId === 'p1' ? null : { ok: false, code: 'aborted_project_changed' },
    getTrackedChangeDocumentId: file => file === 'main.tex' ? docId : 'doc-' + file,
    getCodeMirrorEditorView: () => ({ dispatch: forbidden('dispatch'), state: {
      doc: { toString: () => text, length: text.length },
      values: [{ ranges: { docId, changes, comments: [] }, threads: {} }] } }),
    openFileByPath: forbidden('openFileByPath'), clickNode: forbidden('clickNode'), setReviewingEnabled: forbidden('setReviewingEnabled'),
    applyTextPatches: forbidden('applyTextPatches'), replaceActiveEditorText: forbidden('replaceActiveEditorText')
  });
  return params => capture.checkTrackedChangePresence({ runProjectId: 'p1', ...params });
}

function harness(runs, { checks = [], accept, reject, confirm = false, locale = 'en', inFlight = new Map() } = {}) {
  const log = { checks: [], page: [], events: [], dialogs: [], informed: [] };
  const state = { activeSessionId: 's', sessions: [{ id: 's', projectId: 'p1', accountScopeId: 'a1', runs }], runs };
  const tr = (key, params) => I18n.t(locale, key, params);
  const controller = Review.create({
    Modules: { SessionState: State, UndoOperations: Undo, I18n, FailureReasons }, WritebackSettlement: Settlement, trackedChangeInFlight: inFlight,
    findRunRecord: id => state.runs.find(item => item.id === id) || null, getState: () => state,
    getCurrentProjectId: () => 'p1', getAccountScopeId: () => 'a1', getRouteGeneration: () => 1,
    getRunProjectIdForWriteback: value => value.runProjectId, getRunUndoCount: value => value.undoTrackedChanges.length,
    isTrackedChangeLifecycleRun: value => Boolean(value.trackedChangeStatus), getPendingMirrorRefresh: () => null,
    hasTrackedEditorUndo: () => false, buildTrackedUndoPostFiles: () => [{ path: 'main.tex', content: text }],
    buildNoTraceUndoRestore: Undo.buildSnapshotRestoreUndo, findUnsafeFullFileUndoOperation: () => null,
    showPluginConfirm: async options => { log.dialogs.push(options); return confirm; }, tr, tx: (en, zh) => locale === 'zh' ? zh : en,
    truncateRunTitle: value => value, formatOperationFiles: () => 'main.tex', formatTrackedChangeFiles: () => 'main.tex',
    formatTrackedUndoFiles: () => 'main.tex', formatBridgeResultReason: () => '', getPageBridgeTimeoutMs: () => 120000,
    buildContentFailure: Settlement.buildContentFailure,
    getTrackedChangeCaptureController: () => ({ hasLegacyUntrackedCheckpoint: () => false }),
    writebackOrchestrator: { invalidateMirrorAfterUndo() {} },
    checkTrackedChangePresence: async params => {
      log.checks.push(params);
      const next = checks.shift();
      return typeof next === 'function' ? next() : next || { ok: true, files: [] };
    },
    callPageBridge: async (method, params) => {
      log.page.push(method);
      if (method === 'acceptTrackedChanges') return accept(params);
      if (method === 'rejectTrackedChanges') return reject(params);
      return { ok: true };
    },
    applyTrackedChangeSettlement: async () => {},
    appendRunRecordEvent: (id, event) => { log.events.push(event); state.runs.find(item => item.id === id)?.events.push(event); },
    refreshRunCardControls() {}, setRunUndoStatus() {}, notify() {}, inform: message => log.informed.push(message)
  });
  return { controller, log, state, inFlight };
}
const trackedRun = (id = 'r1', refs = [nativeRef('c1')]) => ({ id, task: 'Polish the introduction', mode: 'auto', status: 'completed',
  runProjectId: 'p1', trackedChangeStatus: 'pending', undoTrackedChanges: refs,
  undoExpectedFiles: [...new Set(refs.map(ref => ref.path))].map(file => ({ path: file, content: 'Original manuscript.\n' })),
  appliedOperations: [], undoOperations: [], undoBaseFiles: [], events: [] });

// The Page's own refusal once its review request was sent (trackedChangesLifecycle nativeReviewBlocked, requestStarted).
const startedBlock = (code, applied = []) => ({ ok: false, applied, skipped: [{ trackedChange: { path: 'main.tex' }, result: {
  ok: false, code, reason: 'The native review request could not be fully verified.', failure: {
    ...FailureReasons.normalizeFailureReason({ code: 'tracked_changes_remain' }, { path: 'main.tex' }),
    changedDocument: true, evidence: { originalCode: code, writeStarted: true, acceptedCount: applied.length },
    severity: 'blocked', terminalState: 'blocked' } } }] });
// A request that accepted one suggestion, then stopped without a started-write marker.
const partlyApplied = () => ({ ok: false,
  applied: [{ trackedChange: { path: 'main.tex', id: 'c1' }, result: { ok: true } }],
  skipped: [{ trackedChange: { path: 'main.tex' }, result: { ok: false, code: 'native_review_scope_changed' } }] });
const reviewedEvents = log => log.events.filter(event => ['en', 'zh'].some(locale => event.title === I18n.t(locale, 'runReviewedInOverleafEvent')));

test('a failed Accept whose request started never claims "Reviewed in Overleaf", now or after reload', async () => {
  for (const [name, result] of [['write started', () => startedBlock('native_accept_request_unconfirmed')], ['partly applied', partlyApplied]]) {
    for (const locale of ['en', 'zh']) {
      const run = trackedRun();
      // The pre-check still sees the suggestion; afterwards it is gone because Codex's own request accepted it.
      const h = harness([run], { locale, accept: result, checks: [files(['main.tex', 'present']), files(['main.tex', 'absent'])] });
      await h.controller.acceptRun('r1');
      await tick();
      assert.deepEqual(h.log.page, ['acceptTrackedChanges'], name);
      assert.equal(h.log.checks.length, 1, `${name}: only the pre-check ran`);
      assert.equal(h.controller.isReviewedInOverleaf(run), false, name);
      assert.deepEqual(reviewedEvents(h.log), [], name);
      const failed = h.log.events.find(event => event.title === I18n.t(locale, 'runAcceptTrackedFailed'));
      assert.equal(failed.detail[I18n.t(locale, 'detailReason')], I18n.t(locale, 'runAcceptTrackedUnverifiedReason'), name);
      // Later render or click checks do not ask the Page again.
      assert.equal(await h.controller.syncReviewedInOverleaf('r1', { force: true }), false);
      assert.equal(h.log.checks.length, 1);

      // The result event keeps the fact, so a reloaded page (fresh controller) stays neutral too.
      const resultEvent = h.log.events.find(event => event.failure);
      assert.equal(resultEvent.failure.evidence.reviewRequestStarted, true, name);
      const [reloaded] = State.normalizeRuns([JSON.parse(JSON.stringify(run))]);
      const fresh = harness([reloaded], { checks: [files(['main.tex', 'absent'])] });
      assert.equal(await fresh.controller.syncReviewedInOverleaf('r1', { force: true }), false, name);
      assert.equal(fresh.log.checks.length, 0, name);
      assert.equal(fresh.controller.isReviewedInOverleaf(reloaded), false, name);
    }
  }
  assert.equal(I18n.t('en', 'runAcceptTrackedUnverifiedReason'),
    'Codex may already have accepted some of these suggestions, but the result could not be confirmed. Check Overleaf\'s Review panel before retrying.');
  assert.equal(I18n.t('zh', 'runAcceptTrackedUnverifiedReason'), 'Codex 可能已接受了其中部分建议，但结果未能确认。重试前请先在 Overleaf 审阅面板中核对。');
  assert.doesNotMatch(I18n.t('en', 'runAcceptTrackedUnverifiedReason'), /plugin|Reviewed in Overleaf/i);
  assert.doesNotMatch(I18n.t('zh', 'runAcceptTrackedUnverifiedReason'), /插件/);
});

test('a failed Undo whose request started is not projected as reviewed in Overleaf', async () => {
  const run = trackedRun();
  const h = harness([run], { confirm: true, reject: () => startedBlock('native_reject_request_unconfirmed'),
    checks: [files(['main.tex', 'present']), files(['main.tex', 'absent'])] });
  await h.controller.undoRun('r1');
  for (let index = 0; index < 5; index++) await tick();
  assert.deepEqual(h.log.page, ['rejectTrackedChanges']);
  assert.equal(h.log.checks.length, 1, 'only the pre-check ran');
  assert.equal(h.controller.isReviewedInOverleaf(run), false);
  assert.deepEqual(reviewedEvents(h.log), []);
  assert.equal(h.log.events.find(event => event.failure)?.failure.evidence.reviewRequestStarted, true);

  // An Undo the Page refused before any change can still show a Review-panel decision.
  const untouched = trackedRun('r2');
  const refused = harness([untouched], { confirm: true, checks: [files(['main.tex', 'present']), files(['main.tex', 'absent'])],
    reject: () => ({ ok: false, applied: [], skipped: [{ trackedChange: { path: 'main.tex' }, result: { ok: false, code: 'native_review_scope_changed' } }] }) });
  await refused.controller.undoRun('r2');
  for (let index = 0; index < 5; index++) await tick();
  assert.equal(refused.log.checks.length, 2);
  assert.equal(refused.controller.isReviewedInOverleaf(untouched), true);
});

test('a render-time check never runs or lands while the run\'s own Accept or Undo is in flight', async () => {
  const run = trackedRun();
  const h = harness([run], { checks: [files(['main.tex', 'absent']), files(['main.tex', 'absent'])] });
  h.inFlight.set('r1', 'accept');
  assert.equal(await h.controller.syncReviewedInOverleaf('r1', { force: true }), false);
  assert.equal(h.log.checks.length, 0);
  // The action's own check is allowed.
  assert.equal(await h.controller.syncReviewedInOverleaf('r1', { force: true, during: true }), true);
  assert.equal(h.log.checks.length, 1);

  // A render-time check that started before the action cannot land during it.
  const second = trackedRun('r2');
  let release;
  const late = harness([second], { checks: [() => new Promise(resolve => { release = resolve; })] });
  const pending = late.controller.syncReviewedInOverleaf('r2', { force: true });
  await tick();
  late.inFlight.set('r2', 'reject');
  release(files(['main.tex', 'absent']));
  assert.equal(await pending, false);
  assert.equal(late.controller.isReviewedInOverleaf(second), false);
  assert.deepEqual(reviewedEvents(late.log), []);
});

test('History-OT ids and snapshot ranges are reported as unknown, never as absent', async () => {
  assert.equal(Contract.REVISION, '2026-12-30-v286-capture-early-exit-1');
  const historyRef = id => ({ key: 'native:' + JSON.stringify([id, 'insert', 21, 28, '7:1a:2b']), id, path: 'main.tex' });
  const unknown = { ok: true, files: [{ path: 'main.tex', state: 'unknown', reason: 'native_ids_unstable' }] };
  // A renumbered History-OT id looks absent although the suggestion is still there.
  assert.deepEqual(await page({ changes: [{ id: 'change-insert-14', op: { p: 21, i: '% added' } }] })({ trackedChanges: [historyRef('change-insert-12')] }), unknown);
  assert.deepEqual(await page({ changes: [] })({ trackedChanges: [historyRef('change-delete-3')] }), unknown);
  // A ledger that uses snapshot ranges cannot prove a classic id is gone either.
  const snapshot = [{ id: 'other', op: { p: 21, i: '% added' }, snapshotRange: { from: 21, to: 28 } }];
  assert.deepEqual(await page({ changes: snapshot })({ trackedChanges: [nativeRef('c1')] }), unknown);
  // A classic ledger still proves presence and absence.
  assert.equal((await page({ changes: [{ id: 'c1', op: { p: 21, i: '% added' } }] })({ trackedChanges: [nativeRef('c1')] })).files[0].state, 'present');
  assert.equal((await page({ changes: [{ id: 'other', op: { p: 21, i: '% added' } }] })({ trackedChanges: [nativeRef('c1')] })).files[0].state, 'absent');
});

test('the Undo confirmation states the mixed-file stop only when it can happen', async () => {
  for (const locale of ['en', 'zh']) {
    const note = I18n.t(locale, 'undoConfirmMixedNote');
    // Undo of a merged insertion keeps the file's other suggestions (rejectPlanWithMergedInsertions).
    const merged = harness([trackedRun('merged', [mergedRef('c0')])], { locale });
    await merged.controller.undoRun('merged');
    assert.equal(merged.log.dialogs.length, 1);
    assert.equal(merged.log.dialogs[0].message.includes(note), false, locale);
    assert.ok(merged.log.dialogs[0].message.includes(I18n.t(locale, 'undoConfirmMessage', { files: 'main.tex' })));
    for (const refs of [[nativeRef('c1')], [mergedRef('c0'), nativeRef('c1')]]) {
      const mixed = harness([trackedRun('mixed', refs)], { locale });
      await mixed.controller.undoRun('mixed');
      assert.ok(mixed.log.dialogs[0].message.includes(note), locale);
    }
    assert.deepEqual(merged.log.page, []);
  }
});

test('the unused Copied key is gone and Review-panel entries stay bounded', async () => {
  for (const locale of ['en', 'zh']) assert.equal(Object.hasOwn(I18n.MESSAGES[locale], 'copyConclusionDone'), false, locale);
  const source = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.name === 'generated' ? []
    : entry.isDirectory() ? source(path.join(dir, entry.name)) : entry.name.endsWith('.js') ? [fs.readFileSync(path.join(dir, entry.name), 'utf8')] : []);
  assert.equal(source(path.join(__dirname, '../extension/src')).some(file => file.includes('copyConclusionDone')), false);

  // Many checked cards keep only the newest entries.
  const runs = Array.from({ length: 70 }, (_, index) => trackedRun('run-' + index));
  const h = harness(runs, { checks: runs.map(() => files(['main.tex', 'absent'])) });
  for (const run of runs) assert.equal(await h.controller.syncReviewedInOverleaf(run.id, { force: true }), true);
  const kept = runs.filter(run => h.controller.isReviewedInOverleaf(run)).map(run => run.id);
  assert.ok(kept.length <= 64, `kept ${kept.length}`);
  assert.ok(kept.includes('run-69'));
  assert.equal(kept.includes('run-0'), false);

  // A run that left the view loses its entry at the next check.
  const gone = trackedRun('gone'), other = trackedRun('other');
  const removed = harness([gone, other], { checks: [files(['main.tex', 'absent']), files(['main.tex', 'absent'])] });
  assert.equal(await removed.controller.syncReviewedInOverleaf('gone', { force: true }), true);
  removed.state.runs.splice(0, 1);
  assert.equal(await removed.controller.syncReviewedInOverleaf('other', { force: true }), true);
  removed.state.runs.push(gone);
  assert.equal(removed.controller.isReviewedInOverleaf(gone), false);
});
