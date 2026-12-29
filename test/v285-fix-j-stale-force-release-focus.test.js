'use strict';
// v2.8.5 fix-j, item 5: when a blocked run's card turns out to be stale, its
// Force-release button is hidden. Keyboard focus on that button (or already
// lost after its confirmation closed) moves to the card itself instead of
// falling to <body>; focus the user placed elsewhere is left alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const RunRecoveryActions = require('../extension/src/content/runRecoveryActions');
const { createDom } = require('./_helpers/v285SessionDom');

const flush = () => new Promise(resolve => setImmediate(resolve));

function blockedCard({ release }) {
  const dom = createDom();
  const run = { id: 'fix-j-locked', mode: 'auto', status: 'failed' };
  const world = { state: { runs: [run] } };
  RunRecoveryActions.markLiveBlockedRun(run.id, 'owner-token');
  const actions = RunRecoveryActions.create({ document: dom.document, window: {}, tx: en => en,
    refillComposerForRetry() {}, forceCancelStuckTaskForCurrentProject: release,
    getCurrentRunView: () => null, getState: () => world.state });
  const card = dom.document.createElement('div');
  card.className = 'run-outcome';
  dom.root.append(card);
  actions.appendRecoveryActionForFailure(card, { failure: { code: 'codex_project_locked' } }, run);
  const button = card.querySelector('[data-recovery-action="force-release"]');
  assert.ok(button, 'the live blocked card offers Force-release');
  // A newer run makes this card stale.
  const supersede = () => { world.state = { runs: [run, { id: 'newer-run' }] }; };
  return { dom, card, button, supersede };
}

test('a card found stale on click hides Force-release and moves its focus to the card', () => {
  const { dom, card, button, supersede } = blockedCard({ release: async () => assert.fail('nothing is sent') });
  button.focus();
  supersede();
  button.click();
  assert.equal(button.hidden, true);
  assert.equal(dom.activeElement, card, 'focus stays on the card, not <body>');
  assert.equal(card.getAttribute('tabindex'), '-1', 'the card takes focus without joining the tab order');
});

test('a card that goes stale while the confirmation is open moves the lost focus to the card, and only lost focus', async () => {
  let answer;
  const { dom, card, button, supersede } = blockedCard({ release: () => new Promise(resolve => { answer = resolve; }) });
  button.focus();
  button.click();
  assert.equal(button.disabled, true, 'Releasing…');
  // The confirmation closes; returning focus to the disabled button fails, so focus is lost.
  supersede();
  button.blur();
  assert.equal(dom.activeElement, null);
  answer({ ok: false, reason: 'stale' });
  await flush();
  assert.equal(button.hidden, true);
  assert.equal(dom.activeElement, card);
  assert.equal(card.getAttribute('tabindex'), '-1');

  // Focus the user placed elsewhere is left alone.
  let later;
  const other = blockedCard({ release: () => new Promise(resolve => { later = resolve; }) });
  other.button.click();
  const composer = other.dom.document.createElement('textarea');
  other.dom.root.append(composer);
  composer.focus();
  other.supersede();
  later({ ok: false, reason: 'stale' });
  await flush();
  assert.equal(other.button.hidden, true);
  assert.equal(other.dom.activeElement, composer);
  assert.equal(other.card.getAttribute('tabindex'), null);
});
