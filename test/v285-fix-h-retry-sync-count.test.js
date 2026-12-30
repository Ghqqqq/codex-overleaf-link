'use strict';
// v2.8.5 fix-h, E6 (part): the Retry sync count names the edits the retry
// will actually send. Older (v1) intents withhold ambiguous repeated edits.
// The run card keeps the v2.8.2 layout: the toolbar icon is the Retry sync
// entry point and the outcome card adds no labelled Retry sync button.
const test = require('node:test');
const assert = require('node:assert/strict');
const WritebackIntent = require('../extension/src/shared/writebackIntent');
const RunRecoveryActions = require('../extension/src/content/runRecoveryActions');
const RunTimelineView = require('../extension/src/content/runTimelineView');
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
    getCurrentRunView: () => null, getState: () => ({ runs: [run] }) });
  const report = dom.document.createElement('section');
  actions.appendRecoveryActionForFailure(report, { failure: { code: 'write_operation_failed' } }, run);
  assert.equal(report.querySelector('[data-recovery-action="retry-sync"]'), null, 'the card adds no labelled Retry sync');
  // The toolbar icon carries the count, as in v2.8.2.
  let icon = null;
  const button = () => ({ hidden: true, disabled: false, title: '', innerHTML: '', attributes: {},
    setAttribute(name, value) { this.attributes[name] = String(value); }, addEventListener() {},
    cloneNode() { return button(); }, replaceWith(next) { icon = next; } });
  icon = button();
  const card = { querySelector: selector => selector === '[data-run-sync-retry]' ? icon : null, querySelectorAll: () => [] };
  RunTimelineView.create({ tx: en => en, retryWriteback() {}, getCurrentRunView: () => null, getState: () => ({ runs: [run] }) })
    .configureWritebackButton(card, run);
  assert.equal(icon.hidden, false);
  return icon.title;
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

test('when every saved edit is withheld the icon has no count, and v2 intents count every edit', () => {
  const withheld = partialRun([edit('main.tex', 'A\n'), edit('main.tex', 'B\n'), edit('main.tex', 'A\n')]);
  assert.equal(retryLabel(withheld), 'Retry sync');
  const current = partialRun([edit('main.tex', 'A\n'), edit('main.tex', 'B\n'), edit('main.tex', 'A\n')], WritebackIntent.VERSION);
  assert.equal(retryLabel(current), 'Retry sync (3 edits)');
});
