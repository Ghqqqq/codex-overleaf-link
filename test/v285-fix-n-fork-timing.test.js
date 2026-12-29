'use strict';

// v2.8.5 fix-n: forks that answer while a session change is open.
// 1. A fork that is dropped (refused at the limit, its source turn gone, its
//    scope left, or a failure) gives its place back as soon as that is
//    decided, before the cleanup of its Native thread answers. A New session
//    confirmed meanwhile deletes only what the remaining places need.
// 2. A fork that lands while a session change is in progress (the New session
//    limit dialog, a switch) joins the session list without becoming active:
//    the change the user started goes on, and they are told where the fork is.
//    With no change in progress, a fork of the active session opens as before.

const assert = require('node:assert/strict');
const test = require('node:test');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const SessionForkController = require('../extension/src/content/sessionForkController');
const { createSessionManager } = require('./_helpers/v285SessionDom');
const { bootComposer } = require('./_helpers/v285ComposerRuntime');

const plain = value => JSON.parse(JSON.stringify(value));
const day = n => `2026-11-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
async function until(condition, label) {
  for (let i = 0; i < 50; i += 1) {
    if (condition()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${label}`);
}

// `count` idle sessions, least recently used first.
function sessions(count) {
  return Array.from({ length: count }, (_, index) => {
    const id = `s${String(index).padStart(2, '0')}`;
    return {
      id, title: `Session ${id}`, titleSource: 'manual', createdAt: day(1), updatedAt: day(1), codexThreadId: `thread-${id}`,
      runs: [{ id: `run-${id}`, task: 'Read paper', status: 'completed', startedAt: day(2 + index),
        finishedAt: day(2 + index), codexThreadId: `thread-${id}`, codexTurnId: `turn-${id}` }]
    };
  });
}

const displayable = state => state.sessions.filter(State.isDisplayableSession).length;
const newSessionOpen = state => !State.isDisplayableSession(State.getActiveSession(state));
const listed = config => config.message.split('\n').filter(line => line.startsWith('• '));
const deletedIds = harness => harness.calls.saves.flatMap(save => save.deletedSessionIds || []);
const clearedIds = harness => harness.calls.native.map(request => request.params.sessionId);
const forkTitle = (locale, id) => I18n.t(locale, 'forkSessionTitle', { title: `Session ${id}` });
const deletedToast = (locale, id) => ({ message: I18n.t(locale, 'deleteSessionDeletedToast'), status: 'success', key: `delete-session:${id}` });
const busyToast = locale => ({ message: I18n.t(locale, 'forkRunSessionBusy'), status: 'warning', key: 'session-fork-busy' });
const doneToast = locale => ({ message: I18n.t(locale, 'forkRunDone'), status: 'completed' });
// The fork is named, in the panel's language (会话 in Chinese).
function readyToast(locale, title) {
  const message = I18n.t(locale, 'forkRunReadyInMenu', { title });
  assert.ok(message.includes(title), message);
  assert.match(message, locale === 'zh' ? /会话/ : /session/);
  return { message, status: 'completed' };
}

// The real session manager and fork controller, wired as contentRuntime wires
// them. The draft scope is the runtime's (getComposerDraftScope): account,
// project, route generation and active session, so a fork that changes the
// active session changes it. Native fork answers and the fork controller's
// thread cleanups wait until a test resolves them; the session manager's
// Native cleanups of deleted sessions answer at once.
function world({ count = 19, active, locale = 'en', confirm, deps = {} } = {}) {
  const route = { accountScopeId: 'account-one', projectId: 'project-a', generation: 1 };
  const items = sessions(count);
  const view = { state: State.normalizePanelState({ sessions: items, activeSessionId: active || items[count - 1].id }) };
  const w = { route, view, forkNative: [], forkReplies: [], cleanups: [], forkToasts: [] };
  w.harness = createSessionManager({
    view, locale, getScope: () => ({ ...route }), confirm: config => confirm?.(config),
    deps: {
      getDraftScope: () => JSON.stringify([route.accountScopeId, route.projectId, route.generation, view.state.activeSessionId]),
      ...deps
    }
  });
  w.controller = SessionForkController.create({
    SessionState: State,
    getState: () => view.state,
    setState: next => { view.state = next; },
    getScope: () => ({ ...route }),
    sendBackgroundNative: request => {
      w.forkNative.push(plain(request));
      const reply = deferred();
      (request.method === 'codex.thread.fork' ? w.forkReplies : w.cleanups).push(reply);
      return reply.promise;
    },
    saveState: async () => true,
    applyStateToPanel() {},
    showPluginToast: (message, options = {}) => w.forkToasts.push({ message, ...options }),
    tr: (key, params) => I18n.t(locale, key, params),
    ensureSessionRoom: options => w.harness.manager.ensureSessionRoom(options),
    reserveSessionSlot: id => w.harness.manager.reserveSessionSlot(id),
    isSessionTransitioning: () => w.harness.manager.isTransitioning()
  });
  return w;
}

const forkCleanups = w => w.forkNative.filter(request => request.method === 'codex.history.clearPlugin')
  .map(request => request.params.threadId);

// Defect 1.

test('a fork refused while the New session dialog is open frees its place before its cleanup answers: one deletion, not two', async () => {
  for (const locale of ['en', 'zh']) {
    const forks = {};
    const w = world({ locale, confirm: async () => {
      // While the dialog is open the first fork lands (19 sessions + 1) and the
      // second, with no place left, is refused; its thread cleanup is held.
      w.forkReplies[0].resolve({ ok: true, result: { threadId: 'thread-fork-a' } });
      forks.landed = await forks.a;
      w.forkReplies[1].resolve({ ok: true, result: { threadId: 'thread-fork-b' } });
      await until(() => w.cleanups.length === 1, 'the refused fork\'s cleanup');
      return 'delete';
    } });
    // Two forks, each from the session active at the time; a switch to a third session; New.
    forks.a = w.controller.forkRunFromNode('run-s18');
    await tick();
    await w.harness.manager.switchSession('s17');
    forks.b = w.controller.forkRunFromNode('run-s17');
    await tick();
    await w.harness.manager.switchSession('s16');
    assert.equal(w.forkReplies.length, 2, 'both forks wait for Native');
    await w.harness.manager.startNewSession();

    const [dialog] = w.harness.calls.confirms;
    assert.deepEqual(listed(dialog), ['• Session s00', '• Session s01'], 'two places were needed when the dialog opened');
    assert.deepEqual(forkCleanups(w), ['thread-fork-b'], 'the refused fork\'s cleanup is still pending');
    assert.deepEqual(deletedIds(w.harness), ['s00'], `${locale}: only one session is tombstoned`);
    assert.deepEqual(clearedIds(w.harness), ['s00'], `${locale}: one Native cleanup`);
    assert.ok(w.view.state.sessions.some(item => item.id === 's01'), 's01 is kept');
    const forkA = w.view.state.sessions.find(item => item.codexThreadId === 'thread-fork-a');
    assert.equal(forkA?.title, forkTitle(locale, 's18'));
    assert.equal(forks.landed?.id, forkA.id);
    assert.ok(w.view.state.sessions.every(item => item.codexThreadId !== 'thread-fork-b'));
    assert.ok(newSessionOpen(w.view.state), 'the new empty session is active');
    assert.equal(displayable(w.view.state), 19);
    assert.equal(w.view.state.sessions.length, 20, 'the new session takes the last place');
    assert.deepEqual(plain(w.harness.calls.toasts), [busyToast(locale), deletedToast(locale, 's00')], locale);
    assert.deepEqual(w.forkToasts, [doneToast(locale)], locale);

    w.cleanups[0].resolve({ ok: true });
    assert.equal(await forks.b, null);
  }
});

test('a fork whose source turn is gone while the New session dialog is open frees its place: nothing is deleted', async () => {
  for (const locale of ['en', 'zh']) {
    let fork;
    const w = world({ locale, confirm: async () => {
      // Another tab replaced s18's turn: the fork's source is gone, s18 stays.
      w.view.state = State.normalizePanelState({ ...w.view.state, sessions: w.view.state.sessions.map(item => (item.id === 's18'
        ? { ...item, runs: [{ ...item.runs[0], codexTurnId: 'turn-s18-replaced' }] } : item)) });
      w.forkReplies[0].resolve({ ok: true, result: { threadId: 'thread-fork' } });
      await until(() => w.cleanups.length === 1, 'the dropped fork\'s cleanup');
      return 'delete';
    } });
    fork = w.controller.forkRunFromNode('run-s18');
    await tick();
    await w.harness.manager.switchSession('s17');
    await w.harness.manager.startNewSession();

    assert.ok(w.harness.calls.confirms[0].message.includes('Session s00'), 'one place was needed when the dialog opened');
    assert.deepEqual(forkCleanups(w), ['thread-fork'], 'the dropped fork\'s cleanup is still pending');
    assert.deepEqual(deletedIds(w.harness), [], `${locale}: nothing is tombstoned`);
    assert.deepEqual(clearedIds(w.harness), [], `${locale}: no Native cleanup`);
    assert.ok(w.view.state.sessions.some(item => item.id === 's00'), 's00 is kept');
    assert.ok(newSessionOpen(w.view.state), 'the new empty session is active');
    assert.equal(displayable(w.view.state), 19);
    assert.deepEqual(plain(w.harness.calls.toasts), [], locale);
    assert.deepEqual(w.forkToasts, [], locale);

    w.cleanups[0].resolve({ ok: true });
    assert.equal(await fork, null);
  }
});

// Every way a fork is dropped once it holds a place: the place is free when
// its cleanup is sent, or when the failure is shown.
test('a dropped fork gives its place back before its cleanup answers or its failure shows, on every drop path', async () => {
  const native = { ok: true, result: { threadId: 'thread-fork' } };
  const paths = {
    'refused at the limit': { full: true, room: [true, false], reply: native, cleanup: true },
    'still no room after the dialog': { full: true, room: [true, true], reply: native, cleanup: true },
    'source turn gone': { change: w => { w.view.state = State.normalizePanelState({ ...w.view.state,
      sessions: w.view.state.sessions.map(item => (item.id === 's04' ? { ...item, runs: [] } : item)) }); },
    reply: native, cleanup: true },
    'route changed': { change: w => { w.route.generation += 1; }, reply: native, cleanup: true },
    'Native refused': { reply: { ok: false, error: { code: 'session_fork_failed', message: 'No fork.' } } },
    'Native threw': { reply: Object.assign(new Error('Pipe closed.'), { code: 'native_disconnected' }) }
  };
  for (const [name, path] of Object.entries(paths)) {
    const held = new Set();
    const placesAt = [];
    const route = { accountScopeId: 'account-one', projectId: 'project-a', generation: 1 };
    const w = { route, view: { state: State.normalizePanelState({ sessions: sessions(5), activeSessionId: 's04' }) } };
    const replies = [];
    const cleanups = [];
    const room = [...(path.room || [true])];
    const controller = SessionForkController.create({
      SessionState: State,
      getState: () => w.view.state,
      setState: next => { w.view.state = next; },
      getScope: () => ({ ...route }),
      sendBackgroundNative: request => {
        const reply = deferred();
        if (request.method === 'codex.thread.fork') replies.push(reply);
        else { placesAt.push(held.size); cleanups.push(reply); }
        return reply.promise;
      },
      saveState: async () => true,
      applyStateToPanel() {},
      showPluginToast: (_message, options) => { if (options.status === 'failed') placesAt.push(held.size); },
      tr: key => key,
      ensureSessionRoom: async () => room.shift(),
      reserveSessionSlot: () => { const token = {}; held.add(token); return () => held.delete(token); },
      isSessionTransitioning: () => false
    });
    const fork = controller.forkRunFromNode('run-s04');
    fork.catch(() => {});
    await until(() => replies.length === 1, `${name}: the Native fork`);
    assert.equal(held.size, 1, `${name}: the pending fork holds a place`);
    // The limit is reached elsewhere, or the source or route changes, meanwhile.
    if (path.full) w.view.state = State.normalizePanelState({ ...w.view.state, sessions: sessions(20) });
    path.change?.(w);
    if (path.reply instanceof Error) replies[0].reject(path.reply);
    else replies[0].resolve(path.reply);
    await until(() => placesAt.length === 1, `${name}: the drop`);
    assert.deepEqual(placesAt, [0], `${name}: the place is free before anything is awaited`);
    if (path.cleanup) {
      assert.equal(cleanups.length, 1, name);
      cleanups[0].resolve({ ok: true });
      assert.equal(await fork, null, name);
    } else {
      await assert.rejects(fork, name);
    }
    assert.equal(held.size, 0, name);
    assert.ok(w.view.state.sessions.every(item => item.codexThreadId !== 'thread-fork'), name);
  }
});

// Defect 2.

test('a fork of the active session that lands while the New session dialog is open joins the list; the New session still opens', async () => {
  for (const locale of ['en', 'zh']) {
    let fork;
    let landed;
    const w = world({ locale, confirm: async () => {
      w.forkReplies[0].resolve({ ok: true, result: { threadId: 'thread-fork' } });
      landed = await fork;
      return 'delete';
    } });
    fork = w.controller.forkRunFromNode('run-s18');
    await tick();
    assert.equal(w.forkReplies.length, 1, 'the fork waits for Native');
    await w.harness.manager.startNewSession();

    assert.ok(w.harness.calls.confirms[0].message.includes('Session s00'));
    const forked = w.view.state.sessions.find(item => item.codexThreadId === 'thread-fork');
    assert.ok(forked, `${locale}: the fork is in the session list`);
    assert.equal(landed?.id, forked.id);
    assert.equal(forked.title, forkTitle(locale, 's18'));
    assert.notEqual(w.view.state.activeSessionId, forked.id, 'the fork is not active');
    assert.ok(newSessionOpen(w.view.state), `${locale}: the new empty session is active (the room was ready)`);
    assert.deepEqual(deletedIds(w.harness), ['s00'], `${locale}: s00 is tombstoned`);
    assert.deepEqual(clearedIds(w.harness), ['s00']);
    assert.ok(w.view.state.sessions.every(item => item.id !== 's00'), 's00 is deleted');
    assert.equal(displayable(w.view.state), 19);
    assert.equal(w.view.state.sessions.length, 20);
    assert.deepEqual(plain(w.harness.calls.toasts), [deletedToast(locale, 's00')], locale);
    assert.deepEqual(w.forkToasts, [readyToast(locale, forked.title)], `${locale}: the user learns where the fork is`);

    // With no session change in progress, a fork of the active session opens as before.
    await w.harness.manager.switchSession('s17');
    const again = w.controller.forkRunFromNode('run-s17');
    await until(() => w.forkReplies.length === 2, 'the second fork');
    w.forkReplies[1].resolve({ ok: true, result: { threadId: 'thread-fork-2' } });
    const second = await again;
    assert.equal(w.view.state.activeSessionId, second.id, 'the fork is active');
    assert.equal(second.codexThreadId, 'thread-fork-2');
    assert.deepEqual(w.forkToasts.slice(1), [doneToast(locale)]);
  }
});

test('a fork of the active session that lands while a switch is saving the draft does not undo the switch', async () => {
  for (const locale of ['en', 'zh']) {
    const flush = deferred();
    let flushing = false;
    const w = world({ count: 6, locale, deps: { flushComposerDraft: () => { flushing = true; return flush.promise; } } });
    const fork = w.controller.forkRunFromNode('run-s05');
    await tick();
    const switching = w.harness.manager.switchSession('s02');
    await until(() => flushing, 'the switch');
    w.forkReplies[0].resolve({ ok: true, result: { threadId: 'thread-fork' } });
    const forked = await fork;
    assert.ok(forked, 'the fork is created');
    assert.equal(w.view.state.activeSessionId, 's05', `${locale}: the fork does not take over mid-switch`);
    flush.resolve();
    await switching;

    assert.equal(w.view.state.activeSessionId, 's02', `${locale}: the switch the user chose completes`);
    assert.ok(w.view.state.sessions.some(item => item.id === forked.id), 'the fork is in the session list');
    assert.deepEqual(w.forkToasts, [readyToast(locale, forkTitle(locale, 's05'))], locale);
  }
});

// The runtime gives the fork controller the session manager's transition
// state, and its draft scope (which this file's harness copies) follows the
// active session.
test('the content runtime tells the fork controller when a session change is in progress', async () => {
  let transitioning = false;
  let sessionDeps = null;
  const composer = await bootComposer({ modules: ({ withInert }) => ({ SessionManager: { create(deps) {
    sessionDeps = deps;
    const findSessionById = id => deps.getState()?.sessions.find(session => session.id === id) || null;
    return withInert({ isTransitioning: () => transitioning, findSessionById, updateSessionById() {} });
  } } }) });
  const forkDeps = composer.callbacks.fork;
  assert.equal(typeof forkDeps.isSessionTransitioning, 'function');
  assert.equal(forkDeps.isSessionTransitioning(), false);
  transitioning = true;
  assert.equal(forkDeps.isSessionTransitioning(), true);

  const before = sessionDeps.getDraftScope();
  sessionDeps.setState({ ...sessionDeps.getState(), activeSessionId: 'another-session' });
  assert.notEqual(sessionDeps.getDraftScope(), before, 'changing the active session changes the draft scope');
  assert.ok(JSON.parse(sessionDeps.getDraftScope()).includes('another-session'));
});
