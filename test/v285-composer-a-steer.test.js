'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Queue = require('../extension/src/shared/runInputQueue');
const Scheduler = require('../extension/src/content/runQueueScheduler');
const PendingView = require('../extension/src/content/pendingInputView');
const I18n = require('../extension/src/shared/i18n');

const window = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/src/content/composerPanel.js'), 'utf8'),
  { window, setTimeout }, { filename: 'composerPanel.js' });
const Composer = window.CodexOverleafComposerPanel;

function makeRunWorld() {
  const session = { id: 'session', createdAt: '2026-12-29T00:00:00.000Z', pendingInputs: [] };
  const world = { session, box: { value: '' }, steers: [], toasts: [], notReady: 0,
    run: { recordId: 'run-1', sessionId: 'session', nativeRequestId: 'native-1', runProjectId: 'project',
      activeTurn: { threadId: 'thread-1', turnId: 'turn-1' } } };
  let next = 0;
  const coordinator = Scheduler.createCoordinator({
    getSession: () => session, getActiveSession: () => session, getCurrentRun: () => world.run,
    getTask: () => world.box.value, capturePayload: () => ({ mode: 'ask' }),
    setQueue: (_id, items) => { session.pendingInputs = Queue.normalizeQueue(items); },
    clearTask: () => { world.box.value = ''; },
    getGuideScope: () => ({ projectId: 'project', accountScopeId: 'account', generation: 1 }),
    save: async () => true, saveSoon: () => {},
    // The steer dependency (codex.steer) is stubbed; everything else is the real Steer path.
    sendSteer: async params => { world.steers.push(params); return { ok: true }; },
    toast: (message, status) => world.toasts.push({ message, status }), tr: key => key,
    randomUUID: () => `item-${++next}`
  });
  // Mirrors contentRuntime's keydown -> safeRunTask -> queue / queueAndSteer wiring.
  world.press = async event => {
    const enter = Composer.resolveEnterKey(event, { runningHere: world.run?.sessionId === session.id });
    if (!enter) return enter;
    const route = Composer.routeSubmit({ steer: enter === 'steer', running: Boolean(world.run) });
    if (route === 'queue') coordinator.queueComposerInput();
    if (route === 'steer') {
      const outcome = Composer.queueAndSteer({
        readQueue: () => session.pendingInputs, queue: () => coordinator.queueComposerInput(),
        canSteer: () => Boolean(world.run?.activeTurn?.turnId), steer: itemId => coordinator.guide(itemId),
        onNotReady: () => { world.notReady += 1; }
      });
      await outcome.result;
    }
    return route;
  };
  return { coordinator, world };
}

test('Cmd/Ctrl+Enter during a run steers the typed message now; plain Enter only queues it', async () => {
  assert.equal(Composer.resolveEnterKey({ key: 'Enter', metaKey: true }, { runningHere: true }), 'steer');
  assert.equal(Composer.resolveEnterKey({ key: 'Enter', ctrlKey: true }, { runningHere: true }), 'steer');
  assert.equal(Composer.resolveEnterKey({ key: 'Enter', ctrlKey: true }, { runningHere: false }), 'submit', 'idle: send');
  assert.equal(Composer.resolveEnterKey({ key: 'Enter', metaKey: true, isComposing: true }, { runningHere: true }), null);
  assert.equal(Composer.resolveEnterKey({ key: 'Enter', shiftKey: true }, { runningHere: true }), null);

  const { world } = makeRunWorld();
  world.box.value = 'Earlier follow-up';
  assert.equal(await world.press({ key: 'Enter' }), 'queue');
  assert.deepEqual([world.steers.length, world.session.pendingInputs.map(item => item.text)], [0, ['Earlier follow-up']]);

  // The steered item is the one just typed, not the first queued row.
  world.box.value = 'Keep the abstract under 150 words';
  assert.equal(await world.press({ key: 'Enter', metaKey: true }), 'steer');
  assert.equal(world.steers.length, 1);
  assert.deepEqual(world.steers[0].input, [{ type: 'text', text: 'Keep the abstract under 150 words' }]);
  assert.equal(world.steers[0].expectedTurnId, 'turn-1');
  assert.deepEqual(world.session.pendingInputs.map(item => [item.text, item.status]), [['Earlier follow-up', 'queued']]);
  assert.equal(world.box.value, '');
});

test('a turn that cannot take a steer yet keeps the message queued with an info notice', async () => {
  const { world } = makeRunWorld();
  world.run.activeTurn = null;
  world.box.value = 'Use British spelling';
  assert.equal(await world.press({ key: 'Enter', ctrlKey: true }), 'steer');
  assert.deepEqual([world.steers.length, world.notReady], [0, 1]);
  assert.deepEqual(world.session.pendingInputs.map(item => [item.text, item.status]), [['Use British spelling', 'queued']]);
  assert.match(I18n.t('en', 'queueNextInputShortcut', { modifier: Composer.steerShortcutModifier('MacIntel') }), /^Enter to queue · ⌘Enter to steer now$/);
  assert.equal(Composer.steerShortcutModifier('Win32'), 'Ctrl+');
  assert.equal(Composer.steerShortcutModifier('Linux x86_64'), 'Ctrl+');
});

test('every queued row offers Steer, and Steer sends that row only', async context => {
  const buttons = [];
  function element(tag) {
    const node = { tag, dataset: {}, children: [], append(...nodes) { this.children.push(...nodes); },
      setAttribute() {}, replaceChildren() { this.children = []; }, addEventListener(type, listener) { this[type] = listener; } };
    if (tag === 'button') buttons.push(node);
    return node;
  }
  const previous = global.document;
  global.document = { createElement: element, createElementNS: () => element('svg') };
  context.after(() => { if (previous) global.document = previous; else delete global.document; });

  const { coordinator, world } = makeRunWorld();
  for (const text of ['First queued', 'Second queued', 'Third queued']) {
    world.box.value = text;
    coordinator.queueComposerInput();
  }
  const guided = [];
  const container = element('div');
  const view = PendingView.create({ container, tr: key => key, onGuide: id => guided.push(id) });
  const items = world.session.pendingInputs;
  const render = () => { buttons.length = 0; view.render(items, { running: true, canGuide: true }); };
  render();
  assert.equal(buttons.filter(button => button.dataset.action === 'guide').length, 1, 'collapsed: first row only');
  const more = buttons.find(button => button.className === 'codex-pending-more');
  buttons.length = 0;
  more.click();
  const steerButtons = buttons.filter(button => button.dataset.action === 'guide');
  assert.equal(steerButtons.length, 3);
  assert.ok(steerButtons.every(button => !button.disabled));
  steerButtons[2].click();
  assert.deepEqual(guided, [items[2].id]);

  await coordinator.guide(items[1].id);
  assert.deepEqual(world.steers.map(params => params.input[0].text), ['Second queued']);
  assert.deepEqual(world.session.pendingInputs.map(item => item.text), ['First queued', 'Third queued']);
});
