'use strict';

// v2.8.5 D6/D7/D8/D10/D11: forks are named and marked, the switcher flags
// sessions that need attention, sorts by use, filters long lists, works from
// the keyboard, and never blocks leaving a running session.

const assert = require('node:assert/strict');
const test = require('node:test');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const SessionForkController = require('../extension/src/content/sessionForkController');
const { createSessionManager } = require('./_helpers/v285SessionDom');

const t = (key, locale = 'en', params) => I18n.t(locale, key, params);
const day = n => `2026-11-${String(n).padStart(2, '0')}T08:00:00.000Z`;

function item(id, { runAt = '', status = 'completed', title = id, ...rest } = {}) {
  return {
    id, title, titleSource: 'manual', task: '', createdAt: day(1), updatedAt: day(1),
    runs: runAt ? [{ id: `run-${id}`, task: 'Go', status, startedAt: runAt, finishedAt: status === 'running' ? '' : runAt, ...rest.run }] : [],
    ...rest
  };
}

function stateOf(sessions, activeSessionId = sessions[0].id) {
  return State.normalizePanelState({ sessions, activeSessionId });
}

function open(harness) {
  harness.manager.bindActiveSessionHeader();
  harness.trigger.click();
  return harness.menu;
}

const rowTitles = menu => menu.querySelectorAll('.codex-session-menu-item').filter(row => !row.hidden).map(row => row.dataset.title);

test('leaving a running session switches at once and says the task keeps running', async () => {
  const sessions = [item('busy', { runAt: day(3), status: 'running' }), item('other', { runAt: day(2) })];
  const harness = createSessionManager({ state: stateOf(sessions) });
  await harness.manager.switchSession('other');
  assert.equal(harness.calls.confirms.length, 0);
  assert.equal(harness.view.state.activeSessionId, 'other');
  assert.deepEqual(harness.calls.toasts.map(toast => [toast.message, toast.status]),
    [[t('sessionSwitchRunningToast'), 'info']]);

  const fresh = createSessionManager({ state: stateOf(sessions) });
  await fresh.manager.startNewSession();
  assert.equal(fresh.calls.confirms.length, 0);
  assert.ok(!['busy', 'other'].includes(fresh.view.state.activeSessionId));
  assert.equal(fresh.calls.toasts[0].message, t('sessionSwitchRunningToast'));

  // Leaving an idle session stays quiet.
  const idle = createSessionManager({ state: stateOf([...sessions].reverse()) });
  await idle.manager.switchSession('busy');
  assert.equal(idle.calls.toasts.length, 0);
});

test('rows sort by latest run, flag sessions that need attention and keep the spinner for live runs', () => {
  const sessions = [
    item('renamed', { runAt: day(2), updatedAt: day(28) }),
    item('failed', { runAt: day(5), status: 'failed' }),
    item('review', { runAt: day(4), run: { trackedChangeStatus: 'needs_review' } }),
    item('pending', { runAt: day(6), run: { trackedChangeStatus: 'pending' } }),
    item('live', { runAt: day(3), status: 'running' }),
    item('draft', { task: 'Unsent draft' })
  ];
  const harness = createSessionManager({ state: stateOf(sessions, 'failed') });
  const menu = open(harness);
  // A rename (updatedAt) does not lift a session; a draft counts from creation.
  assert.deepEqual(rowTitles(menu), ['pending', 'failed', 'review', 'live', 'renamed', 'draft']);
  const row = id => menu.querySelectorAll('.codex-session-menu-item').find(element => element.dataset.title === id);
  assert.equal(row('failed').dataset.attention, 'failed');
  assert.ok(row('failed').querySelector('.codex-session-menu-item-attention').getAttribute('aria-label')
    .includes(t('recentProjects_badge_failed')));
  assert.equal(row('review').dataset.attention, 'needs_review');
  // Pending Accept/Undo is not a problem; a live run shows the spinner instead.
  assert.equal(row('pending').dataset.attention, undefined);
  assert.equal(row('live').dataset.attention, undefined);
  assert.equal(row('live').dataset.running, 'true');
  assert.equal(row('renamed').querySelector('.codex-session-menu-item-attention'), null);
});

test('a title filter appears only past seven sessions and narrows the rows', () => {
  const seven = Array.from({ length: 7 }, (_, index) => item(`s${index}`, { runAt: day(2 + index) }));
  const small = open(createSessionManager({ state: stateOf(seven) }));
  assert.equal(small.querySelector('[data-session-menu-filter]'), null);

  const named = ['Alpha draft', 'Beta review', 'Gamma notes', 'alpha proofs', 'Delta', 'Epsilon', 'Zeta', 'Eta'];
  const harness = createSessionManager({
    state: stateOf(named.map((title, index) => item(`n${index}`, { title, runAt: day(2 + index) })))
  });
  const menu = open(harness);
  const filter = menu.querySelector('[data-session-menu-filter]');
  assert.ok(filter);
  assert.equal(filter.getAttribute('aria-label'), t('sessionMenuFilterLabel'));
  filter.value = 'ALPHA';
  harness.dom.dispatch(filter, 'input');
  assert.deepEqual(rowTitles(menu), ['alpha proofs', 'Alpha draft']);
  assert.equal(menu.querySelector('.codex-session-menu-empty').hidden, true);
  filter.value = 'nothing like this';
  harness.dom.dispatch(filter, 'input');
  assert.deepEqual(rowTitles(menu), []);
  assert.equal(menu.querySelector('.codex-session-menu-empty').hidden, false);
  // The footer stays available whatever the filter shows.
  assert.ok(menu.querySelector('.codex-session-menu-footer .codex-session-menu-new'));
});

test('the switcher works from the keyboard', async () => {
  const sessions = Array.from({ length: 8 }, (_, index) => item(`k${index}`, { runAt: day(2 + index) }));
  const harness = createSessionManager({ state: stateOf(sessions, 'k5') });
  const { dom, menu, trigger } = harness;
  open(harness);
  const focusedTitle = () => dom.activeElement?.closest('.codex-session-menu-item')?.dataset.title;
  // Opening focuses the active row.
  assert.equal(focusedTitle(), 'k5');
  dom.keydown('ArrowDown');
  assert.equal(focusedTitle(), 'k4');
  dom.keydown('ArrowUp');
  dom.keydown('ArrowUp');
  assert.equal(focusedTitle(), 'k6');
  dom.keydown('End');
  assert.equal(focusedTitle(), 'k0');
  dom.keydown('Home');
  assert.equal(focusedTitle(), 'k7');
  // Up from the first row reaches the filter; typing on a row starts filtering.
  dom.keydown('ArrowUp');
  assert.equal(dom.activeElement, menu.querySelector('[data-session-menu-filter]'));
  dom.keydown('ArrowDown');
  assert.equal(focusedTitle(), 'k7');
  dom.keydown('x');
  assert.equal(dom.activeElement, menu.querySelector('[data-session-menu-filter]'));
  // Escape closes and returns focus to the trigger.
  dom.keydown('Escape');
  assert.equal(menu.hidden, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(dom.activeElement, trigger);
  // Enter opens the focused session.
  trigger.click();
  dom.keydown('ArrowDown');
  dom.keydown('Enter');
  await dom.flush();
  assert.equal(menu.hidden, true);
  assert.equal(harness.view.state.activeSessionId, 'k4');
  assert.equal(dom.activeElement, trigger);
});

function forkState(extraSessions = []) {
  const source = item('src', { title: 'Paper review', runAt: day(3) });
  Object.assign(source.runs[0], { codexTurnId: 'turn-1', codexThreadId: 'thread-src' });
  return stateOf([source, ...extraSessions], 'src');
}

async function fork(state, locale = 'en') {
  const view = { state };
  const controller = SessionForkController.create({
    SessionState: State,
    getState: () => view.state,
    setState: next => { view.state = next; },
    sendBackgroundNative: async () => ({ ok: true, result: { threadId: `thread-${Math.random()}` } }),
    saveState: async () => true,
    applyStateToPanel() {},
    showPluginToast() {},
    tr: (key, params) => t(key, locale, params)
  });
  const forked = await controller.forkRunFromNode('run-src');
  return { forked, state: view.state };
}

test('forks are titled as forks, numbered when repeated', async () => {
  const first = await fork(forkState());
  assert.equal(first.forked.title, t('forkSessionTitle', 'en', { title: 'Paper review' }));
  assert.equal(first.forked.forkedFromSessionId, 'src');
  const second = await fork(State.setActiveSession(first.state, 'src'));
  assert.equal(second.forked.title, t('forkSessionTitleNumbered', 'en', { title: 'Paper review', n: 2 }));
  const zh = await fork(forkState(), 'zh');
  assert.equal(zh.forked.title, t('forkSessionTitle', 'zh', { title: 'Paper review' }));
  // A fork of a fork keeps one suffix, and long titles stay within the title limit.
  const titles = [first.forked.title];
  const format = (title, n) => t(n > 1 ? 'forkSessionTitleNumbered' : 'forkSessionTitle', 'en', { title, n });
  assert.equal(SessionForkController.buildUniqueForkTitle([], first.forked.title, format), first.forked.title);
  assert.equal(SessionForkController.buildUniqueForkTitle(titles.map(title => ({ title })), first.forked.title, format),
    t('forkSessionTitleNumbered', 'en', { title: 'Paper review', n: 2 }));
  assert.ok(SessionForkController.buildUniqueForkTitle([], 'x'.repeat(80), format).length <= 80);
});

test('a forked session shows where it came from after its copied runs', async () => {
  const { forked, state } = await fork(forkState());
  const withNewRun = {
    ...state,
    sessions: state.sessions.map(session => session.id === forked.id
      ? { ...session, runs: [...session.runs, { id: 'run-new', task: 'Next', status: 'completed', startedAt: day(9) }] }
      : session)
  };
  const harness = createSessionManager({ state: State.setActiveSession(withNewRun, forked.id) });
  const { dom, log } = harness;
  harness.manager.bindActiveSessionHeader();
  const card = id => { const element = new dom.FakeElement('section'); element.dataset.runId = id; return element; };
  const render = () => log.replaceChildren(...harness.view.state.runs.map(run => card(run.id)));
  render();
  await dom.flush();
  const order = () => log.children.map(child => child.dataset.runId || (child.dataset.forkDivider ? 'divider' : '?'));
  const copiedId = forked.runs[0].id;
  assert.deepEqual(order(), [copiedId, 'divider', 'run-new']);
  assert.equal(log.querySelector('[data-fork-divider]').textContent, t('forkDividerLabel', 'en', { title: 'Paper review' }));
  // The timeline re-renders the log from many places; the divider follows.
  render();
  await dom.flush();
  assert.deepEqual(order(), [copiedId, 'divider', 'run-new']);
  // A deleted source still leaves a truthful marker.
  harness.view.state = { ...harness.view.state, sessions: harness.view.state.sessions.filter(session => session.id !== 'src') };
  render();
  await dom.flush();
  assert.equal(log.querySelector('[data-fork-divider]').textContent, t('forkDividerUnknownSource'));
  // Ordinary sessions have no divider.
  harness.view.state = State.setActiveSession(withNewRun, 'src');
  render();
  await dom.flush();
  assert.equal(log.querySelector('[data-fork-divider]'), null);
});
