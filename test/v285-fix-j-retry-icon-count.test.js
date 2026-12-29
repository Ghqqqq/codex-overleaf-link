'use strict';
// v2.8.5 fix-j, item 2: the toolbar's fallback Retry sync icon counts the
// edits that partitionRetry will send, like the labelled card button, instead
// of every saved operation. Older (v1) intents withhold ambiguous repeated edits.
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

// A card without the labelled action: only the toolbar icon is configured.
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

function labelledTitle(run) {
  const dom = createDom();
  const actions = RunRecoveryActions.create({ document: dom.document, window: {}, tx: en => en,
    retryWriteback() {}, getCurrentRunView: () => null, getState: () => ({ runs: [run] }) });
  const report = dom.document.createElement('section');
  actions.appendRecoveryActionForFailure(report, { failure: { code: 'write_operation_failed' } }, run);
  return report.querySelector('[data-recovery-action="retry-sync"]')?.textContent ?? null;
}

test('the fallback icon counts the edits the retry will send, matching the labelled Retry sync', () => {
  // main.tex returns to an earlier payload, so the retry withholds all three of its edits.
  const run = partialRun([edit('main.tex', 'A\n'), edit('main.tex', 'B\n'), edit('main.tex', 'A\n'), edit('intro.tex', 'C\n')]);
  assert.equal(run.retryWriteback.operations.length, 4);
  assert.equal(iconTitle(run), 'Retry sync (1 edit)');
  assert.equal(iconTitle(run), labelledTitle(run));
});

test('with every saved edit withheld the icon has no count, like the labelled button', () => {
  const run = partialRun([edit('main.tex', 'A\n'), edit('main.tex', 'B\n'), edit('main.tex', 'A\n')]);
  assert.equal(iconTitle(run), 'Retry sync');
  assert.equal(iconTitle(run), labelledTitle(run));
});
