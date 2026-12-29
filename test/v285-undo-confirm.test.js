'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Undo = require('../extension/src/shared/undoOperations');
const Settlement = require('../extension/src/shared/writebackSettlement');
const Review = require('../extension/src/content/runReviewController');

const before = 'Original manuscript.\n', after = before + '% added\n';
const nativeRef = (id, path = 'main.tex') => ({ key: 'native:' + JSON.stringify([id, 'insert', 21, 29, '8:1a:2b']), id, path, label: 'insert at 21' });

// Every Undo entry point stops at its confirmation (the user cancels), so no Page work runs.
function harness(run, locale) {
  const dialogs = [], pageCalls = [];
  const state = { activeSessionId: 's', sessions: [{ id: 's', projectId: 'p1', accountScopeId: 'a1', runs: [run] }], runs: [run] };
  const tr = (key, params) => I18n.t(locale, key, params);
  const controller = Review.create({
    Modules: { SessionState: State, UndoOperations: Undo }, WritebackSettlement: Settlement, trackedChangeInFlight: new Map(),
    findRunRecord: id => state.runs.find(item => item.id === id) || null, getState: () => state,
    getCurrentProjectId: () => 'p1', getAccountScopeId: () => 'a1', getRouteGeneration: () => 1,
    getRunProjectIdForWriteback: value => value.runProjectId, getRunUndoCount: value => value.undoOperations.length || value.undoTrackedChanges.length,
    isTrackedChangeLifecycleRun: value => Boolean(value.trackedChangeStatus), getPendingMirrorRefresh: () => null,
    hasTrackedEditorUndo: value => value.executionSnapshot?.requireReviewing === false,
    buildTrackedUndoPostFiles: value => value.executionSnapshot?.requireReviewing === false ? [{ path: 'main.tex', content: after }] : [],
    buildNoTraceUndoRestore: Undo.buildSnapshotRestoreUndo, findUnsafeFullFileUndoOperation: () => null,
    showPluginConfirm: async options => { dialogs.push({ kind: 'confirm', ...options }); return false; },
    showUndoFileSelection: async options => { dialogs.push({ kind: 'picker', ...options }); return null; },
    tr, tx: (en, zh) => locale === 'zh' ? zh : en, truncateRunTitle: value => value,
    formatOperationFiles: operations => [...new Set(operations.map(operation => operation.path))].join(', '),
    formatTrackedChangeFiles: changes => [...new Set(changes.map(change => change.path))].join(', '),
    formatTrackedUndoFiles: () => 'main.tex', getPageBridgeTimeoutMs: () => 120000,
    callPageBridge: async method => { pageCalls.push(method); return { ok: false }; },
    appendRunRecordEvent() {}, refreshRunCardControls() {}, setRunUndoStatus() {}, notify() {}
  });
  return { controller, dialogs, pageCalls };
}

function trackedRun() {
  return { id: 'tracked', task: 'Polish the introduction', mode: 'auto', status: 'completed', runProjectId: 'p1',
    trackedChangeStatus: 'pending', undoTrackedChanges: [nativeRef('c1')], undoExpectedFiles: [{ path: 'main.tex', content: before }],
    appliedOperations: [{ type: 'edit', path: 'main.tex', replaceAll: after, verifiedContent: after }],
    undoOperations: [], undoBaseFiles: [], events: [] };
}
function untrackedRun() {
  const appliedOperations = [{ type: 'edit', path: 'main.tex', replaceAll: after, verifiedContent: after }];
  return { id: 'untracked', task: 'Polish the introduction', mode: 'auto', status: 'completed', runProjectId: 'p1',
    executionSnapshot: { mode: 'auto', requireReviewing: false, source: 'submitted' }, appliedOperations,
    ...Undo.buildUndoCheckpoint({ files: [{ path: 'main.tex', content: before }] }, appliedOperations),
    undoTrackedChanges: [], undoExpectedFiles: [{ path: 'main.tex', content: before }], events: [] };
}
function fileOnlyRun(paths) {
  return { id: 'files-' + paths.length, task: 'Add sections', mode: 'auto', status: 'completed', runProjectId: 'p1',
    appliedOperations: paths.map(path => ({ type: 'create', path, content: 'x' })),
    undoOperations: paths.map(path => ({ type: 'delete', path })), undoBaseFiles: paths.map(path => ({ path, content: 'x' })),
    undoTrackedChanges: [], undoExpectedFiles: [], events: [] };
}

for (const locale of ['en', 'zh']) {
  const t = (key, params) => I18n.t(locale, key, params);

  test(`Undo uses one confirmation wording on tracked, untracked and multi-file paths (${locale})`, async () => {
    const cases = [['tracked', trackedRun(), true], ['untracked', untrackedRun(), true],
      ['single file', fileOnlyRun(['a.tex']), false], ['multi-file picker', fileOnlyRun(['a.tex', 'b.tex']), false]];
    for (const [name, run, textReview] of cases) {
      const h = harness(run, locale);
      await h.controller.undoRun(run.id);
      assert.equal(h.dialogs.length, 1, name);
      const dialog = h.dialogs[0];
      assert.equal(dialog.title, t('undoConfirmTitle'), name);
      assert.equal(dialog.confirmLabel, t('undoRun'), name);
      assert.equal(dialog.title, locale === 'zh' ? '撤销本轮改动？' : 'Undo this run\'s changes?');
      assert.equal(dialog.confirmLabel, locale === 'zh' ? '撤销改动' : 'Undo changes');
      const body = dialog.kind === 'picker' ? dialog.task : dialog.message;
      const files = dialog.kind === 'picker' ? t('undoConfirmSelectedFiles') : run.id === 'files-1' ? 'a.tex' : 'main.tex';
      // Outcome first: the task line, then at most two sentences.
      assert.equal(body, [run.task, '', [t('undoConfirmMessage', { files }), ...(textReview ? [t('undoConfirmMixedNote')] : [])].join(' ')].join('\n'), name);
      assert.doesNotMatch(dialog.title + dialog.confirmLabel + body, /Reject|writes|native Undo|拒绝|写入|插件/, name);
      assert.equal(dialog.kind, name === 'multi-file picker' ? 'picker' : 'confirm', name);
      if (dialog.kind === 'picker') assert.deepEqual(dialog.paths, ['a.tex', 'b.tex']);
      assert.deepEqual(h.pageCalls, [], name);
    }
  });
}

test('the mixed-file sentence states the refusal truthfully and keeps the Editing-mode note', () => {
  // Mixed files are refused before any edit (trackedChangesLifecycle native_reject_mixed_changes);
  // the copy must not promise that other suggestions stay after a successful Undo.
  assert.equal(I18n.t('en', 'undoConfirmMixedNote'), 'If a file has other tracked changes, Codex stops without changing anything.');
  assert.equal(I18n.t('zh', 'undoConfirmMixedNote'), '如果文件中还有其他留痕改动，Codex 会停止，不做任何改动。');
  for (const locale of ['en', 'zh']) {
    const text = I18n.t(locale, 'undoConfirmMessage', { files: 'main.tex' }) + I18n.t(locale, 'undoConfirmMixedNote');
    assert.doesNotMatch(text, /stay|保留/);
    assert.match(I18n.t(locale, 'undoConfirmMessage', { files: 'main.tex' }), locale === 'zh' ? /编辑模式/ : /Editing mode/);
  }
  for (const key of ['failureReason_tracked_change_editor_undo_open_failed_user', 'failureReason_tracked_change_editor_undo_current_mismatch_user',
    'failureReason_editor_undo_max_iterations_user', 'failureReason_accept_editor_undo_unavailable_user']) {
    assert.match(I18n.t('en', key), /Overleaf's own Undo/);
    assert.doesNotMatch(I18n.t('en', key), /native Undo/i);
    assert.match(I18n.t('zh', key), /Overleaf 自带的撤销/);
  }
});
