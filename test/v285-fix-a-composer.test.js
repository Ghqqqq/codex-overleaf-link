'use strict';

// v2.8.5 FIX-A: composer, steer and writing-style review findings.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Queue = require('../extension/src/shared/runInputQueue');
const Scheduler = require('../extension/src/content/runQueueScheduler');
const PendingView = require('../extension/src/content/pendingInputView');
const WritingStyleSettings = require('../extension/src/content/writingStyleSettings');
const Preflight = require('../extension/src/content/sensitivePreflight');
const SessionForkController = require('../extension/src/content/sessionForkController');
const SessionState = require('../extension/src/shared/sessionState');
const I18n = require('../extension/src/shared/i18n');
const { bootComposer } = require('./_helpers/v285ComposerRuntime');

const composerWindow = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/src/content/composerPanel.js'), 'utf8'),
  { window: composerWindow, setTimeout }, { filename: 'composerPanel.js' });
const Composer = composerWindow.CodexOverleafComposerPanel;
const RUNTIME_SOURCE = fs.readFileSync(path.join(__dirname, '../extension/src/content/contentRuntime.js'), 'utf8');

const SELECTION = Object.freeze({ projectId: 'project', path: 'main.tex', from: 0, to: 5, text: 'Hello',
  documentHash: 'a'.repeat(64), mode: 'edit' });
const SKILL = Object.freeze({ id: 'reviewer-response', title: 'Reviewer response', scope: 'codex-overleaf' });

// The real queue coordinator around a running turn; only codex.steer is stubbed.
function makeRunWorld() {
  const session = { id: 'session', createdAt: '2026-12-29T00:00:00.000Z', pendingInputs: [] };
  const world = { session, box: { value: '' }, payload: { mode: 'ask' }, steers: [], toasts: [], notReady: 0,
    steerReply: async () => ({ ok: true }),
    run: { recordId: 'run-1', sessionId: 'session', nativeRequestId: 'native-1', runProjectId: 'project',
      activeTurn: { threadId: 'thread-1', turnId: 'turn-1' } } };
  let next = 0;
  const coordinator = Scheduler.createCoordinator({
    getSession: () => session, getActiveSession: () => session, getCurrentRun: () => world.run,
    getTask: () => world.box.value, capturePayload: () => world.payload,
    setQueue: (_id, items) => { session.pendingInputs = Queue.normalizeQueue(items); },
    clearTask: () => { world.box.value = ''; },
    getGuideScope: () => ({ projectId: 'project', accountScopeId: 'account', generation: 1 }),
    save: async () => true, saveSoon: () => {},
    sendSteer: async params => { world.steers.push(params); return world.steerReply(params); },
    toast: (message, status) => world.toasts.push({ message, status }), tr: key => key,
    randomUUID: () => `item-${++next}`
  });
  // Mirrors contentRuntime's Cmd/Ctrl+Enter -> queueAndSteer wiring.
  world.steerNow = text => {
    world.box.value = text;
    return Composer.queueAndSteer({
      readQueue: () => session.pendingInputs, queue: () => coordinator.queueComposerInput(),
      canSteer: () => Boolean(world.run?.activeTurn?.turnId), steer: itemId => coordinator.steer(itemId),
      onNotReady: () => { world.notReady += 1; }
    });
  };
  world.queue = (text, payload = { mode: 'ask' }) => {
    world.payload = payload;
    world.box.value = text;
    coordinator.queueComposerInput();
    world.payload = { mode: 'ask' };
    return session.pendingInputs.at(-1);
  };
  return { coordinator, world };
}

function fakeDocument(context) {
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
  return { buttons, element };
}

function writingStyle(meta) {
  const toasts = [];
  const settings = WritingStyleSettings.create({
    tx: en => en,
    getScope: () => ({ accountScopeId: 'account', projectId: 'project' }),
    request: async () => ({ ok: true, result: meta }),
    toast: (text, options) => toasts.push({ text, ...options })
  });
  return { settings, toasts };
}

// --- 1. The writing-style chip never raises the "Message not sent" notice ---

test('a display-only capture({ notify: false }) answers like capture() but raises no notice', async () => {
  const { settings, toasts } = writingStyle({ enabled: true, ready: false, building: null, sources: [], sections: [], snapshot: null });
  await settings.ensureLoaded();
  assert.throws(() => settings.capture({ notify: false }),
    error => error.code === 'writing_style_not_ready' && error.notified === false);
  assert.deepEqual(toasts, [], 'a chip render must not show "Message not sent"');
  // The real send still notifies.
  assert.throws(() => settings.capture(), error => error.code === 'writing_style_not_ready' && error.notified === true);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].title, 'Message not sent');
});

test('re-rendering the composer chip while the style is not ready shows no "Message not sent" notice', async () => {
  const blocked = Object.assign(new Error('The writing style is not set up yet.'), { code: 'writing_style_not_ready' });
  const composer = await bootComposer({ writingStyle: blocked });
  const observer = composer.observers.find(entry => entry.target === composer.styleSettings);
  assert.ok(observer, 'the writing settings card is observed');
  for (let index = 0; index < 3; index += 1) observer.callback([]);
  await composer.type('Draft a reply');
  assert.equal(composer.styleChip.hidden, true);
  assert.deepEqual(composer.styleNotices, []);
});

// --- 2. Steer never drops a skill or a selection ---

test('Steer keeps a queued message with a skill or selected text queued and explains why', async () => {
  const { coordinator, world } = makeRunWorld();
  const withSkill = world.queue('Answer reviewer 2', { mode: 'ask', submissionContext: { skillInvocation: SKILL } });
  const withSelection = world.queue('Tighten this', { mode: 'ask', selectionContext: SELECTION });
  const withReference = world.queue('Explain this', { mode: 'ask', selectionContext: { ...SELECTION, mode: 'reference' } });
  assert.deepEqual(withSkill.payload.submissionContext.skillInvocation, SKILL);
  assert.equal(withSelection.executionSnapshot.selectionContext.mode, 'edit');
  for (const item of [withSkill, withSelection, withReference]) {
    await coordinator.guide(item.id);
    assert.deepEqual(world.toasts.at(-1), { message: 'queuedInputGuideContextUnsupported', status: 'info' });
  }
  assert.equal(world.steers.length, 0);
  assert.deepEqual(world.session.pendingInputs.map(item => item.status), ['queued', 'queued', 'queued']);
  assert.equal(Scheduler.getSteerBlocker(world.queue('Plain text')), '');
  for (const locale of ['en', 'zh']) {
    const copy = I18n.t(locale, 'queuedInputGuideContextUnsupported');
    assert.ok(copy && copy !== 'queuedInputGuideContextUnsupported', locale);
  }
  assert.match(I18n.t('en', 'queuedInputGuideContextUnsupported'), /next message/);
  assert.match(I18n.t('zh', 'queuedInputGuideContextUnsupported'), /下一条消息/);
});

test('queued rows with a skill, selected text or quotes offer no Steer button', context => {
  const { buttons, element } = fakeDocument(context);
  const { world } = makeRunWorld();
  world.queue('Plain follow-up');
  world.queue('Answer reviewer 2', { mode: 'ask', submissionContext: { skillInvocation: SKILL } });
  world.queue('Tighten this', { mode: 'ask', selectionContext: SELECTION });
  world.queue('Compare with this', { mode: 'ask',
    chatQuotes: [{ id: 'quote-1', source: 'assistant', runId: 'run-0', text: 'An earlier answer' }] });
  const container = element('div');
  const coordinator = Scheduler.createCoordinator({
    getActiveSession: () => world.session, getCurrentRun: () => world.run, tr: key => key,
    getContainer: () => container, createView: options => PendingView.create(options)
  });
  coordinator.render();
  buttons.find(button => button.className === 'codex-pending-more').click();
  const rows = container.children.find(node => node.className === 'codex-pending-list').children;
  const steerable = rows.map(row => row.children.at(-1).children.some(button => button.dataset.action === 'guide'));
  assert.deepEqual(steerable, [true, false, false, false]);
});

test('Cmd/Ctrl+Enter with a skill or selected text queues the message instead of steering it', async () => {
  const { world } = makeRunWorld();
  world.payload = { mode: 'ask', submissionContext: { skillInvocation: SKILL } };
  await world.steerNow('Answer reviewer 2').result;
  world.payload = { mode: 'ask', selectionContext: SELECTION };
  await world.steerNow('Tighten this').result;
  assert.equal(world.steers.length, 0, 'nothing was sent as a text-only steer');
  assert.deepEqual(world.session.pendingInputs.map(item => [item.text, item.status]),
    [['Answer reviewer 2', 'queued'], ['Tighten this', 'queued']]);
  assert.deepEqual(world.toasts.map(toast => toast.status), ['info', 'info']);
});

// --- 3. One steer at a time ---

test('Cmd/Ctrl+Enter while another message is being steered keeps the new one queued', async context => {
  const { coordinator, world } = makeRunWorld();
  let release;
  const receipt = new Promise(resolve => { release = resolve; });
  world.steerReply = () => receipt;
  const first = world.queue('First steer');
  const pending = coordinator.steer(first.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(world.session.pendingInputs[0].status, 'steering');
  const outcome = world.steerNow('Second message');
  // Settle every dispatched steer even when this check fails, so nothing hangs.
  context.after(() => release({ ok: true }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome.steered, false);
  assert.equal(world.notReady, 1, 'the existing not-ready notice explains it');
  assert.equal(world.steers.length, 1);
  assert.deepEqual(world.session.pendingInputs.map(item => [item.text, item.status]),
    [['First steer', 'steering'], ['Second message', 'queued']]);
  release({ ok: true });
  await pending;
  assert.deepEqual(world.session.pendingInputs.map(item => [item.text, item.status]), [['Second message', 'queued']]);
  // The next Cmd/Ctrl+Enter, with nothing in flight, steers again.
  await world.steerNow('Third message').result;
  assert.deepEqual(world.steers.map(params => params.input[0].text), ['First steer', 'Third message']);
});

// --- 4. Cmd/Ctrl+Enter steer errors are localized like the Steer button ---

test('Cmd/Ctrl+Enter and the Steer button show the same localized steer error, never a raw message', async () => {
  for (const [code, key] of [['codex_turn_not_ready', 'queuedInputGuideNotReady'],
    ['codex_steer_too_large', 'queuedInputGuideTooLarge'], ['native_disconnected', 'queuedInputGuideFailed']]) {
    const { world } = makeRunWorld();
    world.steerReply = async () => {
      throw Object.assign(new Error('raw native text: ' + code), { code, requestDispatched: false });
    };
    await world.steerNow('Use British spelling').result;
    assert.deepEqual(world.toasts, [{ message: key, status: 'warning' }]);
    assert.deepEqual(world.session.pendingInputs.map(item => item.status), ['queued']);
  }
  const queueAndSteer = RUNTIME_SOURCE.slice(RUNTIME_SOURCE.indexOf('function queueAndSteerComposerInput()'),
    RUNTIME_SOURCE.indexOf('function refuseQuotedSkillInstaller('));
  assert.match(queueAndSteer, /steer: itemId => runInputCoordinator\?\.steer\(itemId\)/);
  assert.doesNotMatch(queueAndSteer, /error\?\.message/);
});

// --- 5. Sensitive-content confirm for a steer says "Steer anyway" ---

test('the sensitive-content confirm for a steer reads "Steer anyway" / "仍然插入"', async () => {
  for (const [locale, label] of [['en', 'Steer anyway'], ['zh', '仍然插入']]) {
    const confirms = [];
    const preflight = Preflight.create({
      SensitiveScan: { scanSensitiveInputs: () => [{ detectorId: 'api-token', source: 'task', preview: '[REDACTED]' }] },
      normalizeGovernanceRules: rules => rules, isTextSnapshotFile: () => true, getCurrentProjectId: () => 'project',
      sendBackgroundNative: async () => ({ ok: true, result: { findings: [] } }),
      appendRunEvent() {}, appendCompletionReport() {},
      showPluginConfirm: async options => { confirms.push(options); return false; },
      tx: (en, zh) => locale === 'zh' ? zh : en, tr: key => I18n.t(locale, key)
    });
    const result = await preflight.run({ task: 'token', project: { files: [] }, guidance: true,
      rules: { sensitiveConfirmAllowed: true } });
    assert.equal(result.blocked, true);
    assert.equal(confirms[0].confirmLabel, label);
  }
});

// --- 6. A handled Cmd/Ctrl+Enter does not reach Overleaf's Recompile shortcut ---

test('claimEnterKey stops a modifier Enter from bubbling; plain Enter only loses its default', () => {
  const event = modifiers => ({ key: 'Enter', ...modifiers, prevented: false, stopped: false,
    preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } });
  for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, {}]) {
    const value = event(modifiers);
    Composer.claimEnterKey(value);
    assert.deepEqual([value.prevented, value.stopped], [true, Boolean(modifiers.metaKey || modifiers.ctrlKey)]);
  }
});

test('the composer keeps a handled Cmd/Ctrl+Enter to itself, idle or running', async () => {
  const composer = await bootComposer();
  await composer.type('Summarize section 2');
  const plain = composer.key('Enter');
  assert.deepEqual([plain.defaultPrevented, plain.propagationStopped], [true, false], 'plain Enter is unchanged');
  for (const modifiers of [{ metaKey: true }, { ctrlKey: true }]) {
    const idleSend = composer.key('Enter', modifiers);
    assert.deepEqual([idleSend.defaultPrevented, idleSend.propagationStopped], [true, true]);
  }
  assert.equal(composer.submits.length, 3, 'idle Cmd/Ctrl+Enter still sends');
  const shiftEnter = composer.key('Enter', { shiftKey: true, metaKey: true });
  assert.deepEqual([shiftEnter.defaultPrevented, shiftEnter.propagationStopped], [false, false]);

  composer.startRun();
  await composer.type('Keep it short');
  const steer = composer.key('Enter', { metaKey: true });
  assert.deepEqual([steer.defaultPrevented, steer.propagationStopped], [true, true]);
});

// --- 7. A fork loads the same enabled skills as a run ---

function forkableState(extra = {}) {
  const state = SessionState.normalizePanelState({
    sessions: [{ id: 's1', title: 'Paper', codexThreadId: 'thread-s1', runs: [{ id: 'run-1', task: 'Read paper',
      status: 'completed', codexThreadId: 'thread-s1', codexTurnId: 'turn-1', startedAt: '2026-12-01T00:00:00.000Z',
      finishedAt: '2026-12-01T00:00:00.000Z' }] }],
    activeSessionId: 's1', ...extra
  });
  return SessionState.setActiveSession(state, 's1');
}

function forkWith(deps = {}, stateExtra = {}) {
  const view = { state: forkableState(stateExtra) };
  const native = [], toasts = [];
  const controller = SessionForkController.create({
    SessionState, getState: () => view.state, setState: next => { view.state = next; },
    sendBackgroundNative: async request => {
      native.push(JSON.parse(JSON.stringify(request)));
      return request.method === 'codex.thread.fork' ? { ok: true, result: { threadId: 'thread-fork' } } : { ok: true };
    },
    saveState: async () => true, applyStateToPanel() {},
    showPluginToast: (message, options) => toasts.push({ message, ...options }),
    tr: (key, params) => I18n.t('en', key, params), ...deps
  });
  return { controller, native, toasts, view };
}

test('a fork passes the enabled Overleaf skill list, so a skill that is off never loads', async () => {
  const seen = [];
  const { controller, native } = forkWith({
    captureOverleafSkillIdsForFork: async preferences => { seen.push(preferences); return ['reviewer-response']; }
  }, { codexOverleafSkillEnabled: { 'reviewer-response': true } });
  assert.ok(await controller.forkRunFromNode('run-1'));
  const fork = native.find(request => request.method === 'codex.thread.fork');
  assert.deepEqual(fork.params.enabledCodexOverleafSkillIds, ['reviewer-response']);
  assert.equal(seen[0].loadCodexOverleafSkills, true);
  assert.deepEqual({ ...seen[0].codexOverleafSkillEnabled }, { 'reviewer-response': true });

  // An unreadable skill catalog fails the fork before any thread exists.
  const failed = forkWith({ captureOverleafSkillIdsForFork: async () => null });
  await assert.rejects(failed.controller.forkRunFromNode('run-1'), { code: 'codex_overleaf_skill_unavailable' });
  assert.equal(failed.native.length, 0);
});

test('the runtime computes the fork skill list with the run path filter (Annotated Rewrite off by default)', async () => {
  const composer = await bootComposer();
  const capture = composer.callbacks.fork.captureOverleafSkillIdsForFork;
  assert.equal(typeof capture, 'function', 'the fork controller receives the Overleaf skill resolver');
  assert.deepEqual([...await capture({ loadCodexOverleafSkills: true, codexOverleafSkillEnabled: {} })], ['reviewer-response']);
  assert.deepEqual([...await capture({ loadCodexOverleafSkills: true, codexOverleafSkillEnabled: { 'annotated-rewrite': true } })],
    ['reviewer-response', 'annotated-rewrite']);
  assert.deepEqual([...await capture({ loadCodexOverleafSkills: false, codexOverleafSkillEnabled: {} })], []);
});

// --- 8. The composer skill chip follows the panel language ---

test('the composer skill chip re-localizes its name when the panel language changes', async () => {
  const composer = await bootComposer();
  await composer.type('/annot');
  composer.key('Enter');
  const label = () => composer.skillChip.querySelector('[data-composer-skill-label]').textContent;
  assert.equal(composer.skillChip.hidden, false);
  assert.equal(label(), 'Annotated rewrite');
  composer.setLocale('zh');
  assert.equal(label(), '批注式改写');
  composer.setLocale('en');
  assert.equal(label(), 'Annotated rewrite');
});
