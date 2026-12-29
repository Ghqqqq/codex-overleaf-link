'use strict';
// v2.8.5 fix-h, E5 and E12: Force-release is offered only on the run this page
// most recently saw blocked, is checked again after the confirmation closes,
// and its failed outcomes are error notices.
const test = require('node:test');
const assert = require('node:assert/strict');
const RunRecoveryActions = require('../extension/src/content/runRecoveryActions');
const { createDom } = require('./_helpers/v285SessionDom');
const { bootComposer, settle } = require('./_helpers/v285ComposerRuntime');

const locked = { code: 'codex_project_locked' };
const lockOwnerToken = 'owner-token';
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function recoveryHarness({ runs = [], force } = {}) {
  const dom = createDom();
  const calls = { force: [] };
  const harness = { calls, state: { runs }, current: null };
  harness.actions = RunRecoveryActions.create({ document: dom.document, window: {}, tx: en => en,
    refillComposerForRetry() {},
    forceCancelStuckTaskForCurrentProject: options => { calls.force.push(options); return force ? force(options) : { ok: true, result: { lockReleased: true } }; },
    getState: () => harness.state, getCurrentRunView: () => harness.current });
  harness.render = run => {
    const report = dom.document.createElement('section');
    harness.actions.appendRecoveryActionForFailure(report, { failure: locked }, run);
    return report;
  };
  harness.forceButton = report => report.querySelector('[data-recovery-action="force-release"]');
  return harness;
}

test('only the run this page most recently saw blocked offers Force-release', () => {
  const a = { id: 'fix-h-blocked-a', status: 'failed' };
  const b = { id: 'fix-h-blocked-b', status: 'failed' };
  RunRecoveryActions.markLiveBlockedRun(a.id, lockOwnerToken);
  const h = recoveryHarness({ runs: [a] });
  assert.ok(h.forceButton(h.render(a)), 'the newest blocked run offers Force-release');

  // B is blocked in another session, then the user returns to A's session.
  RunRecoveryActions.markLiveBlockedRun(b.id, lockOwnerToken);
  assert.equal(h.forceButton(h.render(a)), null, 'an older blocked card never offers it');
  h.state = { runs: [b] };
  assert.ok(h.forceButton(h.render(b)));

  // A newly started run supersedes the blocked one, even in another session.
  RunRecoveryActions.clearLiveBlockedRun();
  assert.equal(h.forceButton(h.render(b)), null);
});

test('a card that goes stale while the confirmation is open sends nothing', async () => {
  const a = { id: 'fix-h-confirm-a', status: 'failed' };
  RunRecoveryActions.markLiveBlockedRun(a.id, lockOwnerToken);
  const gate = deferred();
  const h = recoveryHarness({ runs: [a], force: async options => {
    await gate.promise;
    // The runtime asks the card again after the dialog closes.
    return options.isStillEligible() ? { ok: true, result: { lockReleased: true } } : { ok: false, reason: 'stale' };
  } });
  const button = h.forceButton(h.render(a));
  button.click();
  assert.equal(h.calls.force.length, 1);
  assert.equal(typeof h.calls.force[0]?.isStillEligible, 'function', 'the click passes a recheck to the runtime');
  assert.equal(h.calls.force[0].isStillEligible(), true);
  // While the dialog is open, another run of the project is blocked.
  RunRecoveryActions.markLiveBlockedRun('fix-h-confirm-b', lockOwnerToken);
  assert.equal(h.calls.force[0].isStillEligible(), false);
  gate.resolve();
  await settle();
  assert.equal(button.hidden, true, 'the stale card hides its Force-release');
});

// The real content runtime with a scripted confirmation and Native reply.
async function runtimeHarness({ confirm = async () => true, reply = async () => ({ ok: true, result: { lockReleased: true } }) } = {}) {
  const sent = [];
  const h = await bootComposer({ modules: ({ panel, withInert }) => ({
    RunRecoveryActions,
    PanelRenderer: withInert({
      create: () => withInert({ panelEl: panel }),
      createConfirmController: () => ({ show: config => confirm(config) })
    }),
    NativeCompatibilityController: { create: () => withInert({
      sendBackgroundNative: async payload => { sent.push(payload); return reply(payload); },
      ensureForMethod: async () => ({ ok: true, compatibility: {} })
    }) }
  }) });
  h.sent = sent;
  h.toasts = () => h.panel.querySelector('[data-toast-region]').children
    .map(item => ({ text: item.querySelector('[data-toast-text]')?.textContent || '', status: item.dataset.status }));
  return h;
}

test('the runtime checks the card again after Confirm and sends nothing when it is stale', async () => {
  const h = await runtimeHarness();
  const result = await h.callbacks.timeline.forceCancelStuckTaskForCurrentProject({ lockOwnerToken, isStillEligible: () => false });
  assert.equal(result.reason, 'stale');
  assert.equal(h.sent.filter(payload => payload.method === 'codex.cancel').length, 0, 'no project-wide cancel is sent');
  const [notice] = h.toasts();
  assert.equal(notice?.status, 'warning');
  assert.match(notice.text, /not sent/);

  const live = await h.callbacks.timeline.forceCancelStuckTaskForCurrentProject({ lockOwnerToken, isStillEligible: () => true });
  assert.equal(live.ok, true);
  assert.equal(h.sent.filter(payload => payload.method === 'codex.cancel').length, 1);
});

test('failed Force-release outcomes are error notices, an unconfirmed release a warning', async () => {
  const failing = await runtimeHarness({ reply: async () => ({ ok: false, error: { message: 'Native host disconnected' } }) });
  await failing.callbacks.timeline.forceCancelStuckTaskForCurrentProject({ lockOwnerToken });
  const failed = failing.toasts();
  assert.equal(failed[0]?.text, 'Release failed — refresh the tab, then try again.');
  // Any reason line that follows is an error too.
  assert.ok(failed.every(toast => toast.status === 'failed'), JSON.stringify(failed));

  const unmatched = await runtimeHarness({ reply: async () => ({ ok: true, result: { cancelled: false } }) });
  await unmatched.callbacks.timeline.forceCancelStuckTaskForCurrentProject({ lockOwnerToken });
  assert.deepEqual(unmatched.toasts().map(toast => toast.status), ['warning']);

  const released = await runtimeHarness();
  await released.callbacks.timeline.forceCancelStuckTaskForCurrentProject({ lockOwnerToken });
  assert.deepEqual(released.toasts().map(toast => toast.status), ['success']);
});
