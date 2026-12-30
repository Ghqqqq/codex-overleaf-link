'use strict';
// v2.8.5 fix-j, item 2: the toolbar's Retry sync icon counts the edits that
// partitionRetry will send instead of every saved operation. Older (v1)
// intents withhold ambiguous repeated edits. As in v2.8.2 the icon is the
// card's only Retry sync entry point.
const test = require('node:test');
const assert = require('node:assert/strict');
const RunRecoveryActions = require('../extension/src/content/runRecoveryActions');
const RunTimelineView = require('../extension/src/content/runTimelineView');
const { createDom } = require('./_helpers/v285SessionDom');

const edit = (path, replaceAll) => ({ type: 'edit', path, replaceAll });
function partialRun(operations) {
  const baseFiles = [...new Set(operations.map(op => op.path))].map(path => ({ path, content: 'Original.\n' }));
  return { id: 'fix-j-retry', mode: 'auto', status: 'failed', partialWriteback: true,
    retryWriteback: { id: 'intent', projectId: 'p', accountScopeId: 'a', sessionId: 's', runId: 'fix-j-retry',
      createdAt: '2026-12-29T10:00:00.000Z', operations, baseFiles } };
}

// Only the toolbar icon is configured.
function fakeButton() {
  return {
    hidden: true, disabled: false, title: '', innerHTML: '', attributes: {}, listeners: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    cloneNode() { return fakeButton(); },
    replaceWith(next) { card.icon = next; }
  };
}
const card = {
  icon: null,
  querySelector(selector) { return selector === '[data-run-sync-retry]' ? this.icon : null; },
  querySelectorAll: () => []
};

function iconTitle(run) {
  card.icon = fakeButton();
  const timeline = RunTimelineView.create({ tx: en => en, retryWriteback() {}, getCurrentRunView: () => null,
    getState: () => ({ runs: [run] }) });
  timeline.configureWritebackButton(card, run);
  assert.equal(card.icon.hidden, false, 'the icon is the only retry entry point on this card');
  assert.equal(card.icon.getAttribute('aria-label'), card.icon.title);
  return card.icon.title;
}

function labelledAction(run) {
  const dom = createDom();
  const actions = RunRecoveryActions.create({ document: dom.document, window: {}, tx: en => en,
    getCurrentRunView: () => null, getState: () => ({ runs: [run] }) });
  const report = dom.document.createElement('section');
  actions.appendRecoveryActionForFailure(report, { failure: { code: 'write_operation_failed' } }, run);
  return report.querySelector('[data-recovery-action="retry-sync"]');
}

test('the toolbar icon counts the edits the retry will send', () => {
  // main.tex returns to an earlier payload, so the retry withholds all three of its edits.
  const run = partialRun([edit('main.tex', 'A\n'), edit('main.tex', 'B\n'), edit('main.tex', 'A\n'), edit('intro.tex', 'C\n')]);
  assert.equal(run.retryWriteback.operations.length, 4);
  assert.equal(iconTitle(run), 'Retry sync (1 edit)');
  assert.equal(RunRecoveryActions.retrySyncEditCount(run), 1);
  assert.equal(labelledAction(run), null, 'the outcome card adds no labelled Retry sync');
});

test('with every saved edit withheld the icon has no count', () => {
  const run = partialRun([edit('main.tex', 'A\n'), edit('main.tex', 'B\n'), edit('main.tex', 'A\n')]);
  assert.equal(iconTitle(run), 'Retry sync');
  assert.equal(labelledAction(run), null);
});
