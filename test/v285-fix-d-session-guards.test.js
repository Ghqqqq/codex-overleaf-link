'use strict';

// v2.8.5 fix-d (Edison E3, E13, E14): concurrent forks respect the session
// cap, a cancelled fork leaves its button usable, an only Antigravity session's
// reset dialog explains what Antigravity keeps, and the legacy "New Session"
// placeholder is still not a custom title.

const assert = require('node:assert/strict');
const test = require('node:test');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const SessionForkController = require('../extension/src/content/sessionForkController');
const RunResultActions = require('../extension/src/content/runResultActions');
const { createSessionManager } = require('./_helpers/v285SessionDom');

const plain = value => JSON.parse(JSON.stringify(value));
const day = n => `2026-11-${String(n).padStart(2, '0')}T00:00:00.000Z`;
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

function session(id, index, extra = {}) {
  return {
    id, title: `Session ${id}`, titleSource: 'manual', createdAt: day(1), updatedAt: day(1), codexThreadId: `thread-${id}`,
    runs: [{ id: `run-${id}`, task: 'Read paper', status: 'completed', startedAt: day(2 + index), finishedAt: day(2 + index),
      codexThreadId: `thread-${id}`, codexTurnId: `turn-${id}` }],
    ...extra
  };
}

function stateOf(count, activeIndex = count - 1) {
  const sessions = Array.from({ length: count }, (_, index) => session(`s${String(index).padStart(2, '0')}`, index));
  return State.normalizePanelState({ sessions, activeSessionId: sessions[activeIndex].id });
}

// Two forks share one session manager; each Native fork answers when released.
function forkWorld(choice) {
  const harness = createSessionManager({ state: stateOf(19), confirm: () => choice });
  const native = [];
  const replies = [];
  const controller = SessionForkController.create({
    SessionState: State,
    getState: () => harness.view.state,
    setState: next => { harness.view.state = next; },
    sendBackgroundNative: request => {
      native.push(plain(request));
      if (request.method !== 'codex.thread.fork') return Promise.resolve({ ok: true });
      const reply = deferred();
      replies.push(reply);
      return reply.promise;
    },
    saveState: async () => true,
    applyStateToPanel() {},
    showPluginToast() {},
    tr: (key, params) => I18n.t('en', key, params),
    ensureSessionRoom: options => harness.manager.ensureSessionRoom(options)
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return { harness, controller, native, replies, tick };
}

test('two forks started at 19 sessions never make 21: the later one asks for room again', async () => {
  const { harness, controller, native, replies, tick } = forkWorld('cancel');
  const first = controller.forkRunFromNode('run-s17');
  const second = controller.forkRunFromNode('run-s16');
  await tick();
  assert.equal(replies.length, 2, 'both passed the first check while there was room');
  assert.equal(harness.calls.confirms.length, 0);
  replies[0].resolve({ ok: true, result: { threadId: 'thread-fork-1' } });
  assert.ok(await first);
  assert.equal(harness.view.state.sessions.length, 20);
  replies[1].resolve({ ok: true, result: { threadId: 'thread-fork-2' } });
  // The cap dialog appears for the second fork; cancelling it drops that fork.
  assert.equal(await second, null);
  assert.equal(harness.calls.confirms.length, 1);
  assert.equal(harness.calls.confirms[0].title, I18n.t('en', 'sessionEvictTitle'));
  assert.equal(harness.view.state.sessions.length, 20);
  assert.ok(harness.view.state.sessions.every(item => item.codexThreadId !== 'thread-fork-2'));
  // The unused Native thread is cleared, as for a fork whose view went away.
  assert.deepEqual(native.filter(request => request.method === 'codex.history.clearPlugin').map(request => request.params.threadId),
    ['thread-fork-2']);
});

test('confirming the second fork\'s cap dialog deletes one session first, so the fork still fits', async () => {
  const { harness, controller, replies, tick } = forkWorld('delete');
  const first = controller.forkRunFromNode('run-s17');
  const second = controller.forkRunFromNode('run-s16');
  await tick();
  replies[0].resolve({ ok: true, result: { threadId: 'thread-fork-1' } });
  await first;
  replies[1].resolve({ ok: true, result: { threadId: 'thread-fork-2' } });
  const forked = await second;
  assert.ok(forked);
  assert.ok(harness.calls.confirms[0].message.includes('Session s00'));
  assert.equal(harness.view.state.sessions.length, 20);
  assert.equal(harness.view.state.sessions.some(item => item.id === 's00'), false);
  assert.ok(harness.view.state.sessions.some(item => item.codexThreadId === 'thread-fork-2'));
});

// The fork button's card, reduced to what configureResultActions reads.
function forkCard() {
  const slots = {};
  function button(name) {
    const classes = new Set();
    const listeners = {};
    const node = {
      hidden: true, disabled: false, title: '', innerHTML: '', dataset: {}, attributes: {},
      classList: { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) },
      setAttribute(key, value) { this.attributes[key] = String(value); },
      getAttribute(key) { return this.attributes[key] ?? null; },
      removeAttribute(key) { delete this.attributes[key]; },
      addEventListener(type, listener) { listeners[type] = listener; },
      click() { return listeners.click?.({ stopPropagation() {} }); },
      cloneNode: () => button(name),
      replaceWith(next) { slots[name] = next; }
    };
    return node;
  }
  slots.copy = button('copy');
  slots.fork = button('fork');
  const report = { querySelector: () => null, append() {} };
  const root = {
    querySelector: selector => ({ '.run-result-actions': { hidden: true }, '[data-run-copy]': slots.copy,
      '[data-run-fork]': slots.fork })[selector] || null,
    querySelectorAll: selector => selector === '.run-completion-report' ? [report] : []
  };
  return { root, fork: () => slots.fork };
}

test('cancelling the cap dialog leaves the clicked Fork button enabled and not running', async () => {
  for (const outcome of ['cancel', 'error', 'forked']) {
    const answer = deferred();
    const actions = RunResultActions.create({ tr: key => key, document: {},
      forkRunFromNode: () => answer.promise });
    const card = forkCard();
    actions.configureResultActions(card.root, { id: 'run-1', status: 'completed', codexTurnId: 'turn-1' });
    const button = card.fork();
    assert.equal(button.disabled, false);
    const clicked = button.click();
    assert.equal(button.disabled, true);
    assert.equal(button.classList.contains('is-running'), true);
    // null: the cap dialog was cancelled (or the fork was superseded).
    answer.resolve(outcome === 'error' ? Promise.reject(new Error('failed')) : outcome === 'forked' ? { id: 'fork' } : null);
    await clicked;
    assert.equal(button.disabled, false, outcome);
    assert.equal(button.classList.contains('is-running'), false, outcome);
  }
});

test('resetting an only Antigravity session says Antigravity keeps its own history', async () => {
  for (const locale of ['en', 'zh']) {
    for (const [threadId, key] of [['agy:sess-1', 'resetSessionMessageAntigravity'], ['thread-1', 'resetSessionMessage']]) {
      const only = session('only', 0, { codexThreadId: threadId });
      const { manager, calls } = createSessionManager({ locale,
        state: State.normalizePanelState({ sessions: [only], activeSessionId: 'only' }) });
      await manager.deleteSessionWithConfirm('only');
      assert.equal(calls.confirms.length, 1);
      assert.equal(calls.confirms[0].title, I18n.t(locale, 'resetSessionTitle'));
      assert.equal(calls.confirms[0].message, I18n.t(locale, key), `${locale} ${threadId}`);
    }
  }
  assert.match(I18n.t('en', 'resetSessionMessageAntigravity'), /Antigravity keeps its own history/);
  assert.match(I18n.t('zh', 'resetSessionMessageAntigravity'), /Antigravity 会在本机保留/);
});

test('the legacy "New Session" placeholder stays an automatic title; real titles are kept', async () => {
  // The shared rename (dashboard) and the panel rename agree.
  const state = State.normalizePanelState({ sessions: [session('s', 0, { title: '', titleSource: 'auto' })], activeSessionId: 's' });
  const derived = State.deriveSessionTitle(state.sessions[0].runs, state.sessions[0].task);
  for (const [title, source] of [['New Session', 'auto'], [' New Session ', 'auto'], ['New session', 'auto'],
    ['New Session notes', 'manual'], ['Literature review', 'manual']]) {
    const renamed = State.renameSession(state, 's', title, { placeholderTitle: I18n.t('en', 'newSessionFallback') });
    assert.equal(renamed.sessions[0].titleSource, source, title);
    assert.equal(renamed.sessions[0].title, source === 'auto' ? derived : title.trim(), title);

    const { manager, view } = createSessionManager({ state: plain(state) });
    await manager.commitSessionRename('s', title);
    assert.equal(view.state.sessions[0].titleSource, source, `panel: ${title}`);
  }
  // A title already stored as manual is not rewritten.
  const stored = State.normalizePanelState({ sessions: [session('m', 0, { title: 'New Session', titleSource: 'manual' })], activeSessionId: 'm' });
  assert.deepEqual([stored.sessions[0].title, stored.sessions[0].titleSource], ['New Session', 'manual']);
});
