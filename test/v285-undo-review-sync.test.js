'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Undo = require('../extension/src/shared/undoOperations');
const Settlement = require('../extension/src/shared/writebackSettlement');
const Contract = require('../extension/src/shared/pageRpcContract');
const { normalizeSafeProjectPath } = require('../extension/src/shared/projectFiles');
const Capture = require('../extension/src/page/trackedChangeCapture');
const Review = require('../extension/src/content/runReviewController');

const text = 'Original manuscript.\n% added\n';
const nativeRef = (id, path = 'main.tex') => ({ key: 'native:' + JSON.stringify([id, 'insert', 21, 28, '7:1a:2b']), id, path, label: 'insert at 21' });

// A Page world whose only capabilities are reads; every write-capable hook throws.
function page({ active = 'main.tex', changes = [{ id: 'c1', op: { p: 21, i: '% added' } }], docId = 'doc-main', onDelay } = {}) {
  const world = { active, changes, docId, delays: [] };
  const forbidden = name => () => { throw new Error('read-only check called ' + name); };
  const capture = Capture.create({
    collectElements: () => [], compact: (value, length) => String(value || '').slice(0, length),
    delay: async ms => { world.delays.push(ms); onDelay?.(world); },
    getActiveFilePath: () => world.active, readActiveEditorText: () => text, isInsideCodexPanel: () => false,
    normalizeSafeProjectPath, readNodeSignalText: () => '', getProjectId: () => 'p1',
    checkWritebackRunProjectId: params => params.runProjectId === 'p1' ? null : { ok: false, code: 'aborted_project_changed' },
    getTrackedChangeDocumentId: path => path === 'main.tex' ? world.docId : 'doc-' + path,
    getCodeMirrorEditorView: () => ({ dispatch: forbidden('dispatch'), state: {
      doc: { toString: () => text, length: text.length },
      values: [{ ranges: { docId: world.docId, changes: world.changes, comments: [] }, threads: {} }] } }),
    openFileByPath: forbidden('openFileByPath'), clickNode: forbidden('clickNode'), setReviewingEnabled: forbidden('setReviewingEnabled'),
    applyTextPatches: forbidden('applyTextPatches'), replaceActiveEditorText: forbidden('replaceActiveEditorText')
  });
  return { world, check: params => capture.checkTrackedChangePresence({ runProjectId: 'p1', ...params }) };
}

test('the Review-panel check is a read-only page RPC and the page revision is bumped', () => {
  assert.equal(Contract.REVISION, '2026-12-30-v286-capture-early-exit-1');
  const method = Contract.getMethod('checkTrackedChangePresence');
  assert.equal(method.mutation, 'read');
  assert.equal(method.retryClass, 'safe');
  assert.equal(method.projectIdentity, 'required');
  assert.equal(method.cancellation, 'none');
  assert.equal(method.capability, 'tracked_changes.read');
});

test('the page reports each captured change as present, absent after two reads, or unknown', async () => {
  const present = page();
  assert.deepEqual(await present.check({ trackedChanges: [nativeRef('c1')] }), { ok: true, files: [{ path: 'main.tex', state: 'present' }] });
  assert.deepEqual(present.world.delays, []);

  const absent = page({ changes: [{ id: 'other', op: { p: 21, i: '% added' } }] });
  assert.deepEqual(await absent.check({ trackedChanges: [nativeRef('c1')] }), { ok: true, files: [{ path: 'main.tex', state: 'absent' }] });
  assert.deepEqual(absent.world.delays, [300]);

  // Only the active file's ledger can prove anything; nothing is opened to look.
  const elsewhere = page({ active: 'intro.tex', changes: [] });
  assert.deepEqual(await elsewhere.check({ trackedChanges: [nativeRef('c1')] }),
    { ok: true, files: [{ path: 'main.tex', state: 'unknown', reason: 'file_not_active' }] });
  const dom = page({ changes: [] });
  assert.deepEqual(await dom.check({ trackedChanges: [{ key: 'id:c1', id: 'c1', path: 'main.tex' }] }),
    { ok: true, files: [{ path: 'main.tex', state: 'unknown', reason: 'not_native' }] });
  assert.equal((await dom.check({ runProjectId: 'p2', trackedChanges: [nativeRef('c1')] })).ok, false);

  // A ledger that switches documents between the two reads proves nothing.
  const unstable = page({ changes: [], onDelay: world => { world.docId = 'doc-reloaded'; } });
  assert.deepEqual(await unstable.check({ trackedChanges: [nativeRef('c1')] }),
    { ok: true, files: [{ path: 'main.tex', state: 'unknown', reason: 'native_ledger_unstable' }] });
  // A change that reappears before the second read is still present.
  const returned = page({ changes: [], onDelay: world => { world.changes = [{ id: 'c1', op: { p: 21, i: '% added' } }]; } });
  assert.deepEqual(await returned.check({ trackedChanges: [nativeRef('c1')] }), { ok: true, files: [{ path: 'main.tex', state: 'present' }] });

  // A merged insertion is pinned to the document recorded in its proof.
  const merged = id => ({ key: 'native-merge:' + JSON.stringify([1, 'p1', 'doc-main', '1:a:b', '2:c:d', [], [], '3:e:f']), id, path: 'main.tex' });
  assert.equal((await page({ changes: [] }).check({ trackedChanges: [merged('c0')] })).files[0].state, 'absent');
  assert.equal((await page({ changes: [{ id: 'c0', op: { p: 21, i: '% added' } }] }).check({ trackedChanges: [merged('c0')] })).files[0].state, 'present');
  assert.equal((await page({ changes: [], docId: 'doc-other' }).check({ trackedChanges: [merged('c0')] })).files[0].state, 'unknown');
});

function harness(run, { checks = [], accept, locale = 'en' } = {}) {
  const log = { checks: [], page: [], events: [], informed: [], refreshed: 0, dialogs: 0, settled: [] };
  const state = { activeSessionId: 's', sessions: [{ id: 's', projectId: 'p1', accountScopeId: 'a1', runs: [run] }], runs: [run] };
  const tr = (key, params) => I18n.t(locale, key, params);
  const controller = Review.create({
    Modules: { SessionState: State, UndoOperations: Undo, I18n }, WritebackSettlement: Settlement, trackedChangeInFlight: new Map(),
    findRunRecord: id => state.runs.find(item => item.id === id) || null, getState: () => state,
    getCurrentProjectId: () => 'p1', getAccountScopeId: () => 'a1', getRouteGeneration: () => 1,
    getRunProjectIdForWriteback: value => value.runProjectId, getRunUndoCount: value => value.undoTrackedChanges.length,
    isTrackedChangeLifecycleRun: value => Boolean(value.trackedChangeStatus), getPendingMirrorRefresh: () => null,
    hasTrackedEditorUndo: () => false, buildTrackedUndoPostFiles: () => [{ path: 'main.tex', content: text }],
    buildNoTraceUndoRestore: Undo.buildSnapshotRestoreUndo, findUnsafeFullFileUndoOperation: () => null,
    showPluginConfirm: async () => { log.dialogs++; return false; }, tr, tx: (en, zh) => locale === 'zh' ? zh : en,
    truncateRunTitle: value => value, formatOperationFiles: () => 'main.tex', formatTrackedChangeFiles: () => 'main.tex',
    formatTrackedUndoFiles: () => 'main.tex', formatBridgeResultReason: () => '', getPageBridgeTimeoutMs: () => 120000,
    buildContentFailure: Settlement.buildContentFailure,
    checkTrackedChangePresence: async params => { log.checks.push(params); return checks.shift() || { ok: true, files: [] }; },
    callPageBridge: async (method, params) => { log.page.push(method); return method === 'acceptTrackedChanges' ? accept(params) : { ok: true }; },
    applyTrackedChangeSettlement: async (_id, kind, result) => { log.settled.push({ kind, ok: result.ok }); },
    appendRunRecordEvent: (_id, event) => { log.events.push(event); run.events.push(event); },
    refreshRunCardControls: () => { log.refreshed++; }, setRunUndoStatus() {}, notify() {},
    inform: message => log.informed.push(message)
  });
  return { controller, log };
}
const trackedRun = (refs = [nativeRef('c1')]) => ({ id: 'r1', task: 'Polish the introduction', mode: 'auto', status: 'completed',
  runProjectId: 'p1', trackedChangeStatus: 'pending', undoTrackedChanges: refs,
  undoExpectedFiles: [...new Set(refs.map(ref => ref.path))].map(path => ({ path, content: 'Original manuscript.\n' })),
  appliedOperations: [], undoOperations: [], undoBaseFiles: [], events: [] });
const files = (...entries) => ({ ok: true, files: entries.map(([path, state, reason]) => ({ path, state, ...(reason ? { reason } : {}) })) });

test('a run whose captured changes are gone is projected as reviewed in Overleaf without touching its stored state', async () => {
  const run = trackedRun(), h = harness(run, { checks: [files(['main.tex', 'absent']), files(['main.tex', 'absent'])] });
  assert.equal(await h.controller.syncReviewedInOverleaf('r1'), true);
  assert.equal(h.controller.isReviewedInOverleaf(run), true);
  assert.deepEqual(h.log.checks, [{ runProjectId: 'p1', trackedChanges: [{ key: run.undoTrackedChanges[0].key, id: 'c1', path: 'main.tex' }] }]);
  assert.equal(h.log.refreshed, 1);
  // The projection is view state only: no event is added to the saved run history (v2.8.5 fix-e E7).
  assert.deepEqual(h.log.events, []);
  // Render-time requests are throttled; a forced re-check adds nothing either.
  assert.equal(await h.controller.syncReviewedInOverleaf('r1'), true);
  assert.equal(h.log.checks.length, 1);
  assert.equal(await h.controller.syncReviewedInOverleaf('r1', { force: true }), true);
  assert.equal(h.log.checks.length, 2);
  assert.equal(h.log.events.length, 0);
  assert.equal(run.trackedChangeStatus, 'pending');
  assert.equal(run.undoTrackedChanges.length, 1);
});

test('multi-file runs need every file proven absent, and reappearing changes restore the actions', async () => {
  const run = trackedRun([nativeRef('c1', 'main.tex'), nativeRef('c2', 'intro.tex')]);
  const h = harness(run, { checks: [files(['main.tex', 'absent'], ['intro.tex', 'unknown', 'file_not_active']),
    files(['main.tex', 'unknown', 'file_not_active'], ['intro.tex', 'absent']), files(['main.tex', 'present'], ['intro.tex', 'unknown', 'file_not_active'])] });
  assert.equal(await h.controller.syncReviewedInOverleaf('r1', { force: true }), false);
  assert.equal(await h.controller.syncReviewedInOverleaf('r1', { force: true }), true);
  assert.equal(h.controller.isReviewedInOverleaf(run), true);
  assert.equal(await h.controller.syncReviewedInOverleaf('r1', { force: true }), false);
  assert.equal(h.controller.isReviewedInOverleaf(run), false);
  assert.equal(h.log.refreshed, 2);
});

test('only native tracked-change runs in the current project are checked', async () => {
  const cases = [{ forkSnapshot: true }, { runProjectId: 'p2' }, { trackedChangeStatus: 'accepted' },
    { undoTrackedChanges: [{ key: 'id:c1', id: 'c1', path: 'main.tex' }] },
    { undoOperations: [{ type: 'create', path: 'fig.tex', content: 'x' }] }];
  for (const patch of cases) {
    const run = { ...trackedRun(), ...patch }, h = harness(run, { checks: [files(['main.tex', 'absent'])] });
    assert.equal(await h.controller.syncReviewedInOverleaf('r1', { force: true }), false, JSON.stringify(patch));
    assert.equal(h.log.checks.length, 0, JSON.stringify(patch));
    assert.equal(h.controller.isReviewedInOverleaf(run), false);
  }
});

test('Accept and Undo clicks re-check first and do nothing to the document once reviewed in Overleaf', async () => {
  for (const action of ['acceptRun', 'undoRun']) {
    const run = trackedRun(), h = harness(run, { checks: [files(['main.tex', 'absent'])], accept: () => assert.fail('accepted') });
    await h.controller[action]('r1');
    assert.deepEqual(h.log.page, [], action);
    assert.equal(h.log.dialogs, 0, action);
    assert.deepEqual(h.log.informed, ['These suggestions were already accepted or rejected in Overleaf.'], action);
    assert.equal(run.trackedChangeStatus, 'pending');
    assert.equal(h.controller.isReviewedInOverleaf(run), true);
  }
});

test('a failed Accept explains when the suggestions were already handled in Overleaf', async () => {
  const blocked = () => ({ ok: false, applied: [], skipped: [{ trackedChange: { path: 'main.tex' }, result: { ok: false, code: 'native_review_scope_changed' } }] });
  for (const [after, key] of [['absent', 'runAcceptTrackedReviewedReason'], ['present', 'runAcceptTrackedFailedReason']]) {
    for (const locale of ['en', 'zh']) {
      const run = trackedRun(), h = harness(run, { locale, accept: blocked, checks: [files(['main.tex', 'present']), files(['main.tex', after])] });
      await h.controller.acceptRun('r1');
      assert.deepEqual(h.log.page, ['acceptTrackedChanges']);
      const failed = h.log.events.find(event => event.title === I18n.t(locale, 'runAcceptTrackedFailed'));
      assert.equal(failed.detail[I18n.t(locale, 'detailReason')], I18n.t(locale, key));
      assert.equal(h.controller.isReviewedInOverleaf(run), after === 'absent');
    }
  }
  assert.equal(I18n.t('en', 'runAcceptTrackedReviewedReason'), 'These suggestions were already accepted or rejected in Overleaf.');
  assert.equal(I18n.t('zh', 'runReviewedInOverleaf'), '已在 Overleaf 中处理');
});
