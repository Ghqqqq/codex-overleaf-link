'use strict';
// v2.8.5 fix-j, item 4: a fork that needs a place at the session cap while
// another session change holds the transition (here a "New session" cap
// dialog that is still open) is still refused, so the cap is never exceeded,
// but the user is told the fork was not created and why, in English and Chinese.
const test = require('node:test');
const assert = require('node:assert/strict');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const SessionForkController = require('../extension/src/content/sessionForkController');
const { createSessionManager } = require('./_helpers/v285SessionDom');

const plain = value => JSON.parse(JSON.stringify(value));
const day = n => `2026-11-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

function session(id, index) {
  return {
    id, title: `Session ${id}`, titleSource: 'manual', createdAt: day(1), updatedAt: day(1), codexThreadId: `thread-${id}`,
    runs: [{ id: `run-${id}`, task: 'Read paper', status: 'completed', startedAt: day(2 + index), finishedAt: day(2 + index),
      codexThreadId: `thread-${id}`, codexTurnId: `turn-${id}` }]
  };
}
const sessionsOf = count => Array.from({ length: count }, (_, index) => session(`s${String(index).padStart(2, '0')}`, index));

// A session manager whose cap dialog stays open until `dialog` resolves, and a
// fork controller sharing it, whose Native fork answers when `reply` resolves.
function world({ count, locale = 'en' }) {
  const dialog = deferred();
  const reply = deferred();
  const items = sessionsOf(count);
  const harness = createSessionManager({ locale, confirm: () => dialog.promise,
    state: State.normalizePanelState({ sessions: items, activeSessionId: items[items.length - 1].id }) });
  const native = [];
  const forkToasts = [];
  const controller = SessionForkController.create({
    SessionState: State,
    getState: () => harness.view.state,
    setState: next => { harness.view.state = next; },
    sendBackgroundNative: request => {
      native.push(plain(request));
      return request.method === 'codex.thread.fork' ? reply.promise : Promise.resolve({ ok: true });
    },
    saveState: async () => true,
    applyStateToPanel() {},
    showPluginToast: (message, options) => forkToasts.push({ message, ...options }),
    tr: (key, params) => I18n.t(locale, key, params),
    ensureSessionRoom: options => harness.manager.ensureSessionRoom(options)
  });
  return { harness, controller, dialog, reply, native, forkToasts };
}

const busyToast = locale => ({ message: I18n.t(locale, 'forkRunSessionBusy'), status: 'warning', key: 'session-fork-busy' });

test('a fork that returns from Native at the cap while a New session dialog is open says why it was not created', async () => {
  const { harness, controller, dialog, reply, native, forkToasts } = world({ count: 19 });
  const fork = controller.forkRunFromNode('run-s17');
  await tick();
  assert.deepEqual(native.map(request => request.method), ['codex.thread.fork'], 'there was room when the fork started');

  // Another session takes the last place, then "New session" opens the cap dialog.
  harness.view.state = State.normalizePanelState({ ...harness.view.state,
    sessions: [...harness.view.state.sessions, session('s19', 19)] });
  const newSession = harness.manager.startNewSession();
  await tick();
  assert.equal(harness.calls.confirms.length, 1, 'the New session cap dialog is open');

  reply.resolve({ ok: true, result: { threadId: 'thread-fork' } });
  assert.equal(await fork, null, 'the fork is not created');
  assert.equal(harness.view.state.sessions.length, 20, 'the cap is not exceeded');
  assert.ok(harness.view.state.sessions.every(item => item.codexThreadId !== 'thread-fork'));
  assert.deepEqual(native.filter(request => request.method === 'codex.history.clearPlugin')
    .map(request => request.params.threadId), ['thread-fork'], 'the unused Native thread is cleared');
  assert.equal(harness.calls.confirms.length, 1, 'no second dialog');
  assert.deepEqual(plain(harness.calls.toasts), [busyToast('en')], 'the user is told why the fork stopped');
  assert.deepEqual(forkToasts, [], 'no failure toast on top of it');

  dialog.resolve('cancel');
  await newSession;
  assert.equal(harness.view.state.sessions.length, 20);
});

test('a fork started at the cap while the dialog is open sends nothing to Native and explains why, in Chinese too', async () => {
  for (const locale of ['en', 'zh']) {
    const { harness, controller, dialog, native } = world({ count: 20, locale });
    const newSession = harness.manager.startNewSession();
    await tick();
    assert.equal(harness.calls.confirms.length, 1);
    assert.equal(await controller.forkRunFromNode('run-s17'), null);
    assert.deepEqual(native, [], 'no Native thread was forked');
    assert.deepEqual(plain(harness.calls.toasts), [busyToast(locale)]);
    dialog.resolve('cancel');
    await newSession;
    assert.equal(harness.view.state.sessions.length, 20);
  }
  assert.match(I18n.t('zh', 'forkRunSessionBusy'), /会话/);
  assert.match(I18n.t('zh', 'forkRunSessionBusy'), /分叉/);
  assert.doesNotMatch(I18n.t('en', 'forkRunSessionBusy'), /plugin/i);
});
