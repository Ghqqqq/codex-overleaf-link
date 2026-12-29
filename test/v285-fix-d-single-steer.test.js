'use strict';

// v2.8.5 fix-d S3: one steer at a time. Cmd/Ctrl+Enter and every queued row's
// Steer share the queue coordinator; while a steer is in flight (its row is
// hidden behind the timeline preview) no second codex.steer leaves, the
// remaining rows' Steer is disabled, and Steer returns once the first settles.
// Edison E8: a steer sends only text, so an item whose writing style is not
// the one the running turn already uses stays queued like a skill or selection.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Queue = require('../extension/src/shared/runInputQueue');
const Scheduler = require('../extension/src/content/runQueueScheduler');
const PendingView = require('../extension/src/content/pendingInputView');

const composerWindow = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/src/content/composerPanel.js'), 'utf8'),
  { window: composerWindow, setTimeout }, { filename: 'composerPanel.js' });
const Composer = composerWindow.CodexOverleafComposerPanel;
const tick = () => new Promise(resolve => setImmediate(resolve));

function fakeDocument(context) {
  function element(tag) {
    return { tag, dataset: {}, children: [], disabled: false, append(...nodes) { this.children.push(...nodes); },
      setAttribute() {}, replaceChildren() { this.children = []; },
      addEventListener(type, listener) { this[type] = listener; } };
  }
  const previous = global.document;
  global.document = { createElement: element, createElementNS: () => element('svg') };
  context.after(() => { if (previous) global.document = previous; else delete global.document; });
  return { element };
}

// The real coordinator, pending-input view and Cmd/Ctrl+Enter router around a
// running turn. Only codex.steer and the timeline preview are stubbed.
function makeRunWorld(context) {
  const { element } = fakeDocument(context);
  const session = { id: 'session', createdAt: '2026-12-29T00:00:00.000Z', pendingInputs: [] };
  const world = { session, box: { value: '' }, steers: [], toasts: [], notReady: 0, statuses: [], replies: [],
    run: { recordId: 'run-1', sessionId: 'session', nativeRequestId: 'native-1', runProjectId: 'project',
      activeTurn: { threadId: 'thread-1', turnId: 'turn-1' } } };
  const container = element('div');
  let next = 0;
  const coordinator = Scheduler.createCoordinator({
    getSession: () => session, getActiveSession: () => session, getCurrentRun: () => world.run,
    getTask: () => world.box.value, capturePayload: () => world.payload || { mode: 'ask' },
    setQueue: (_id, items) => {
      session.pendingInputs = Queue.normalizeQueue(items);
      world.statuses.push(session.pendingInputs.map(item => item.status));
    },
    clearTask: () => { world.box.value = ''; },
    getGuideScope: () => ({ projectId: 'project', accountScopeId: 'account', generation: 1 }),
    save: async () => true, saveSoon: () => {},
    // A steer in flight shows as a timeline preview and its queue row is hidden.
    previewGuidance: text => ({ text, event: { timestamp: '2026-12-29T00:00:01.000Z' } }),
    clearGuidancePreview() {}, appendGuidance() {},
    sendSteer: params => {
      world.steers.push(params);
      return new Promise(resolve => world.replies.push(resolve));
    },
    getContainer: () => container, createView: options => PendingView.create(options),
    toast: (message, status) => world.toasts.push({ message, status }), tr: key => key,
    randomUUID: () => `item-${++next}`
  });
  world.queue = text => {
    world.box.value = text;
    coordinator.queueComposerInput();
    return session.pendingInputs.at(-1);
  };
  // contentRuntime's Cmd/Ctrl+Enter -> queueAndSteerComposerInput wiring.
  world.steerNow = text => {
    world.box.value = text;
    return Composer.queueAndSteer({
      readQueue: () => session.pendingInputs, queue: () => coordinator.queueComposerInput(),
      canSteer: () => Boolean(world.run?.activeTurn?.turnId), steer: itemId => coordinator.steer(itemId),
      onNotReady: () => { world.notReady += 1; }
    });
  };
  // Visible rows: [text, Steer button or null].
  world.rows = () => {
    const list = container.children.find(node => node.className === 'codex-pending-list');
    return (list?.children || []).map(row => [row.children[1].textContent,
      row.children.at(-1).children.find(button => button.dataset.action === 'guide') || null]);
  };
  world.expand = () => {
    coordinator.render();
    container.children.find(node => node.className === 'codex-pending-more')?.click();
  };
  return { coordinator, world };
}

const steeringCount = statuses => statuses.filter(status => status === 'steering').length;

test('Cmd/Ctrl+Enter then a row Steer before Native replies sends one steer; row Steer waits for it', async context => {
  const { world } = makeRunWorld(context);
  world.queue('First queued');
  world.queue('Second queued');
  world.expand();
  assert.ok(world.rows().every(([, steer]) => steer && !steer.disabled), 'Steer is available before any steer');

  const keyboard = world.steerNow('Steer this now');
  assert.equal(keyboard.steered, true);
  await tick();
  assert.equal(world.steers.length, 1);
  assert.deepEqual(world.session.pendingInputs.map(item => item.status), ['queued', 'queued', 'steering']);
  // The in-flight row is hidden behind its preview; the others stay, but cannot steer.
  const rows = world.rows();
  assert.deepEqual(rows.map(([text]) => text), ['First queued', 'Second queued']);
  assert.ok(rows.every(([, steer]) => steer && steer.disabled), 'row Steer is disabled while a steer is in flight');

  // A click that still reaches the row (or any second caller) is refused by the coordinator.
  rows[1][1].click();
  await tick();
  assert.equal(world.steers.length, 1, 'exactly one codex.steer request');
  assert.deepEqual(world.toasts, [{ message: 'composerSteerNotReady', status: 'info' }]);
  assert.ok(world.statuses.every(statuses => steeringCount(statuses) <= 1), 'never two items steering');
  assert.deepEqual(world.session.pendingInputs.map(item => item.status), ['queued', 'queued', 'steering']);

  world.replies[0]({ ok: true });
  await keyboard.result;
  assert.deepEqual(world.session.pendingInputs.map(item => [item.text, item.status]),
    [['First queued', 'queued'], ['Second queued', 'queued']]);
  assert.ok(world.rows().every(([, steer]) => steer && !steer.disabled), 'Steer is available again after success');

  // With nothing in flight, the row's Steer works.
  const second = world.session.pendingInputs[1].id;
  world.rows()[1][1].click();
  await tick();
  assert.equal(world.steers.length, 2);
  assert.deepEqual(world.steers.map(params => params.input[0].text), ['Steer this now', 'Second queued']);
  world.replies[1]({ ok: true });
  await tick();
  assert.equal(world.session.pendingInputs.some(item => item.id === second), false);
  assert.ok(world.statuses.every(statuses => steeringCount(statuses) <= 1));
});

test('a row Steer in flight keeps Cmd/Ctrl+Enter queued, and Steer returns after the steer fails', async context => {
  const { coordinator, world } = makeRunWorld(context);
  const first = world.queue('First queued');
  world.queue('Second queued');
  world.expand();
  const pending = coordinator.steer(first.id);
  await tick();
  assert.deepEqual(world.rows().map(([text, steer]) => [text, steer?.disabled]), [['Second queued', true]]);

  const keyboard = world.steerNow('Typed while steering');
  await tick();
  assert.equal(keyboard.steered, false);
  assert.equal(world.notReady, 1);
  assert.equal(world.steers.length, 1);
  // A second row click is refused too.
  world.rows()[0][1].click();
  await tick();
  assert.equal(world.steers.length, 1);
  assert.ok(world.statuses.every(statuses => steeringCount(statuses) <= 1));

  // Native refuses the steer: the row returns to the queue and Steer is available again.
  world.replies[0]({ ok: false, error: { code: 'codex_turn_not_ready' } });
  await pending;
  assert.deepEqual(world.session.pendingInputs.map(item => [item.text, item.status]),
    [['First queued', 'queued'], ['Second queued', 'queued'], ['Typed while steering', 'queued']]);
  assert.equal(world.toasts.at(-1).message, 'queuedInputGuideNotReady');
  const rows = world.rows();
  assert.equal(rows.length, 3);
  assert.ok(rows.every(([, steer]) => steer && !steer.disabled), 'Steer is available again after failure');
});

test('a steer that fails before dispatch also releases Steer', async context => {
  const { coordinator, world } = makeRunWorld(context);
  const first = world.queue('First queued');
  world.queue('Second queued');
  world.expand();
  const failing = coordinator.steer(first.id);
  await tick();
  assert.deepEqual(world.rows().map(([text, steer]) => [text, steer?.disabled]), [['Second queued', true]]);
  // The background could not deliver the request at all.
  world.replies[0](Promise.reject(Object.assign(new Error('not sent'), { code: 'native_disconnected', requestDispatched: false })));
  await failing;
  assert.deepEqual(world.session.pendingInputs.map(item => item.status), ['queued', 'queued']);
  assert.ok(world.rows().every(([, steer]) => steer && !steer.disabled));
  assert.equal(world.steers.length, 1);
});

const STYLE = Object.freeze({ accountScopeId: 'account', projectId: 'project',
  version: '0f0e0d0c-0b0a-4908-8706-050403020100', bundleHash: 'a'.repeat(64), label: 'Academic writing' });

test('an item whose writing style the running turn does not use stays queued instead of steering', async context => {
  for (const runStyle of [null, { ...STYLE, version: '1f0e0d0c-0b0a-4908-8706-050403020100' }]) {
    const { coordinator, world } = makeRunWorld(context);
    world.run.executionSnapshot = { writingStyle: runStyle };
    world.payload = { mode: 'ask', writingStyle: STYLE };
    const item = world.queue('Rewrite the abstract');
    assert.equal(item.executionSnapshot.writingStyle.version, STYLE.version, 'the queued item carries the style');
    assert.equal(Scheduler.getSteerBlocker(item, world.run), 'writing_style');
    // The row offers no Steer, and both entry points refuse with the localized reason.
    world.expand();
    assert.deepEqual(world.rows().map(([text, steer]) => [text, steer]), [['Rewrite the abstract', null]]);
    await coordinator.steer(item.id);
    const keyboard = world.steerNow('Rewrite the conclusion');
    await keyboard.result;
    assert.equal(world.steers.length, 0, 'nothing was sent without its style');
    assert.deepEqual(world.toasts, [
      { message: 'queuedInputGuideStyleUnsupported', status: 'info' },
      { message: 'queuedInputGuideStyleUnsupported', status: 'info' }
    ]);
    assert.deepEqual(world.session.pendingInputs.map(item => item.status), ['queued', 'queued']);
  }
});

test('an item with the running turn\'s own writing style still steers', async context => {
  const { world } = makeRunWorld(context);
  world.run.executionSnapshot = { writingStyle: { ...STYLE } };
  world.payload = { mode: 'ask', writingStyle: STYLE };
  const outcome = world.steerNow('Keep it under 150 words');
  await tick();
  assert.equal(world.steers.length, 1);
  world.replies[0]({ ok: true });
  await outcome.result;
  assert.deepEqual(world.session.pendingInputs, []);
  assert.deepEqual(world.toasts, []);
});
