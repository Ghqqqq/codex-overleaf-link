'use strict';
// v2.8.5 fix-h, E6 (part): the Retry sync label counts the edits the retry
// will actually send. Older (v1) intents withhold ambiguous repeated edits.
const test = require('node:test');
const assert = require('node:assert/strict');
const WritebackIntent = require('../extension/src/shared/writebackIntent');
const RunRecoveryActions = require('../extension/src/content/runRecoveryActions');
const { createDom } = require('./_helpers/v285SessionDom');

const edit = (path, replaceAll) => ({ type: 'edit', path, replaceAll });
function partialRun(operations, v) {
  const baseFiles = [...new Set(operations.map(op => op.path))].map(path => ({ path, content: 'Original.\n' }));
  return { id: 'fix-h-retry', mode: 'auto', status: 'failed', partialWriteback: true,
    retryWriteback: { ...(v ? { v } : {}), id: 'intent', projectId: 'p', accountScopeId: 'a', sessionId: 's', runId: 'fix-h-retry',
      createdAt: '2026-12-29T10:00:00.000Z', operations, baseFiles } };
}
function retryLabel(run) {
  const dom = createDom();
  const actions = RunRecoveryActions.create({ document: dom.document, window: {}, tx: en => en,
    retryWriteback() {}, getCurrentRunView: () => null, getState: () => ({ runs: [run] }) });
  const report = dom.document.createElement('section');
  actions.appendRecoveryActionForFailure(report, { failure: { code: 'write_operation_failed' } }, run);
  return report.querySelector('[data-recovery-action="retry-sync"]')?.textContent ?? null;
}

test('a legacy intent counts only the edits that partitionRetry keeps', () => {
  // main.tex returns to an earlier payload, so the retry withholds all of its edits.
  const operations = [edit('main.tex', 'A\n'), edit('main.tex', 'B\n'), edit('main.tex', 'A\n'), edit('intro.tex', 'C\n')];
  const run = partialRun(operations);
  const replay = WritebackIntent.partitionRetry(WritebackIntent.normalize(run.retryWriteback));
  assert.equal(replay.operations.length, 1, 'the retry sends one edit');
  assert.equal(retryLabel(run), 'Retry sync (1 edit)');
  assert.equal(RunRecoveryActions.retrySyncEditCount(run), 1);
});

test('when every saved edit is withheld the button has no count, and v2 intents count every edit', () => {
  const withheld = partialRun([edit('main.tex', 'A\n'), edit('main.tex', 'B\n'), edit('main.tex', 'A\n')]);
  assert.equal(retryLabel(withheld), 'Retry sync');
  const current = partialRun([edit('main.tex', 'A\n'), edit('main.tex', 'B\n'), edit('main.tex', 'A\n')], WritebackIntent.VERSION);
  assert.equal(retryLabel(current), 'Retry sync (3 edits)');
});
