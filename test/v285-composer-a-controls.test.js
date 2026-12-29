'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Queue = require('../extension/src/shared/runInputQueue');
const Scheduler = require('../extension/src/content/runQueueScheduler');
const I18n = require('../extension/src/shared/i18n');
const PanelIcons = require('../extension/src/shared/panelIcons');

function loadWindowModule(relPath, globalName) {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8'), { window, setTimeout },
    { filename: relPath });
  return window[globalName];
}

const Composer = loadWindowModule('extension/src/content/composerPanel.js', 'CodexOverleafComposerPanel');

// A minimal element tree built from the composer markup: enough for the
// panel's querySelector/addEventListener use, with real parent/child nesting.
const VOID_TAGS = new Set(['input', 'path', 'circle', 'rect', 'br', 'img']);
class FakeElement {
  constructor(tagName, attrs = {}) {
    this.tagName = tagName.toUpperCase();
    this.attributes = { ...attrs };
    this.dataset = {};
    this.children = [];
    this.parentElement = null;
    this.listeners = {};
    this.hidden = Object.hasOwn(attrs, 'hidden');
    this.disabled = Object.hasOwn(attrs, 'disabled');
    this.title = attrs.title || '';
    this.value = '';
    for (const [name, value] of Object.entries(attrs)) {
      if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase())] = value;
    }
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  removeEventListener() {}
  matches(selector) {
    const match = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (!match) return false;
    return Object.hasOwn(this.attributes, match[1]) && (match[2] === undefined || this.attributes[match[1]] === match[2]);
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = node => node.children.forEach(child => { if (child.matches(selector)) found.push(child); walk(child); });
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) if (node.matches?.(selector)) return node;
    return null;
  }
  dispatch(type, event = {}) {
    for (const listener of this.listeners[type] || []) listener({ preventDefault() {}, ...event });
  }
  set innerHTML(html) {
    this.children = [];
    const stack = [this];
    for (const [, closing, tag, rawAttrs] of html.matchAll(/<(\/?)([a-z0-9-]+)([^>]*)>/gi)) {
      const name = tag.toLowerCase();
      if (closing) {
        const index = stack.map(node => node.tagName).lastIndexOf(name.toUpperCase());
        if (index > 0) stack.length = index;
        continue;
      }
      const attrs = {};
      for (const [, key, value] of rawAttrs.matchAll(/([a-z0-9-:]+)(?:="([^"]*)")?/gi)) attrs[key.toLowerCase()] = value ?? '';
      const element = new FakeElement(name, attrs);
      element.parentElement = stack[stack.length - 1];
      element.parentElement.children.push(element);
      if (!VOID_TAGS.has(name) && !/\/\s*$/.test(rawAttrs)) stack.push(element);
    }
  }
}

function createComposer(callbacks = {}) {
  const container = new FakeElement('div');
  container.ownerDocument = { defaultView: { addEventListener() {}, removeEventListener() {} } };
  const panel = Composer.create({
    container, icons: PanelIcons, i18n: { tr: key => I18n.t('en', key) }, callbacks
  });
  return { container, panel };
}

function makeCoordinator() {
  const session = { id: 'session', createdAt: '2026-12-29T00:00:00.000Z', pendingInputs: [] };
  const world = { session, box: { value: '' }, run: null, steers: [], toasts: [] };
  let next = 0;
  const coordinator = Scheduler.createCoordinator({
    getSession: () => session, getActiveSession: () => session, getCurrentRun: () => world.run,
    getTask: () => world.box.value, capturePayload: () => ({ mode: 'ask' }),
    setQueue: (_id, items) => { session.pendingInputs = Queue.normalizeQueue(items); },
    clearTask: () => { world.box.value = ''; },
    getGuideScope: () => ({ projectId: 'project', accountScopeId: 'account', generation: 1 }),
    save: async () => true, saveSoon: () => {},
    sendSteer: async params => { world.steers.push(params); return { ok: true }; },
    toast: (message, status) => world.toasts.push({ message, status }), tr: key => key,
    randomUUID: () => `item-${++next}`
  });
  return { coordinator, world };
}

const runView = () => ({ recordId: 'run-1', sessionId: 'session', nativeRequestId: 'native-1', runProjectId: 'project',
  activeTurn: { threadId: 'thread-1', turnId: 'turn-1' } });

test('a run with a typed follow-up keeps a separate Stop next to Queue; an empty box keeps the single cancel button', () => {
  const state = overrides => Composer.resolveSendControls({ running: true, runningHere: true, hasInput: true, ...overrides });
  const typed = state();
  assert.deepEqual([typed.action, typed.labelKey, typed.disabled, typed.stopHidden, typed.stopDisabled],
    ['send', 'queueNextInput', false, false, false]);
  assert.equal(state({ cancelling: true }).stopDisabled, true);
  const empty = state({ hasInput: false });
  assert.deepEqual([empty.action, empty.labelKey, empty.stopHidden], ['cancel', 'cancelRun', true]);
  assert.equal(state({ transitioning: true }).action, 'cancel');
  // A run in another session queues here but has nothing to stop in this view.
  assert.equal(state({ runningHere: false }).stopHidden, true);
  const idle = Composer.resolveSendControls({ hasInput: true });
  assert.deepEqual([idle.action, idle.labelKey, idle.disabled, idle.stopHidden], ['send', 'send', false, true]);

  const cancels = [];
  const { container, panel } = createComposer({ onCancel: () => cancels.push('cancel') });
  const stop = container.querySelector('[data-stop-run]');
  const run = container.querySelector('[data-run]');
  const task = container.querySelector('[data-task]');
  assert.equal(stop.parentElement.getAttribute('class'), 'codex-composer-toolbar');
  assert.ok(stop.children[0]?.children.some(child => child.tagName === 'RECT'), 'Stop renders the panel stop glyph');
  assert.equal(stop.hidden, true);
  task.value = 'Also fix the caption';
  panel.setRunning(true);
  assert.deepEqual([stop.hidden, run.dataset.action, run.getAttribute('aria-label')], [false, 'send', 'Queue follow-up']);
  stop.dispatch('click');
  assert.deepEqual(cancels, ['cancel']);
  task.value = '';
  panel.setRunning(true);
  assert.deepEqual([stop.hidden, run.dataset.action], [true, 'cancel']);
  run.dispatch('click');
  assert.deepEqual(cancels, ['cancel', 'cancel']);
  task.value = 'Next';
  panel.setRunning(false);
  assert.equal(stop.hidden, true);
});

test('a second submit while the first draft is handed off never queues a duplicate', () => {
  const { coordinator, world } = makeCoordinator();
  const gate = Composer.createSubmitGate();
  const runs = [];
  let startPending = false;
  // Mirrors contentRuntime: safeRunTask routes, queueComposerInput refuses during the hand-off.
  const queue = () => { if (!gate.blocks(world.session.id)) coordinator.queueComposerInput(); };
  const submit = (options = {}) => {
    const route = Composer.routeSubmit({ steer: options.steer === true, running: Boolean(world.run), startPending,
      submitting: gate.blocks(world.session.id) });
    if (route === 'queue') queue();
    if (route === 'start') {
      startPending = true;
      runs.push({ text: world.box.value, token: gate.begin(world.session.id) });
    }
    return route;
  };

  world.box.value = 'Fix the abstract';
  assert.equal(submit(), 'start');
  const sending = Composer.resolveSendControls({ hasInput: true, submitting: true });
  assert.deepEqual([sending.labelKey, sending.disabled], ['composerSending', true]);
  assert.equal(I18n.t('en', sending.labelKey), 'Sending…');
  assert.equal(I18n.t('zh', sending.labelKey), '发送中…');
  assert.equal(submit(), 'ignore', 'draft save / mirror wait');
  world.run = runView();
  assert.equal(submit(), 'ignore', 'run view shown, background-tab bind still pending');
  assert.equal(submit({ steer: true }), 'ignore');
  queue();
  const shown = Composer.resolveSendControls({ running: true, runningHere: true, hasInput: true, submitting: true });
  assert.deepEqual([shown.labelKey, shown.disabled, shown.stopHidden], ['composerSending', true, false]);
  assert.equal(gate.blocks('another-session'), false);
  assert.equal(runs.length, 1);
  assert.deepEqual(world.session.pendingInputs, []);

  // The composer is cleared: the hand-off ends and a new follow-up queues once.
  world.box.value = '';
  assert.equal(gate.end(runs[0].token), true);
  assert.equal(gate.end(runs[0].token), false);
  world.box.value = 'Also shorten the title';
  assert.equal(submit(), 'queue');
  assert.deepEqual(world.session.pendingInputs.map(item => item.text), ['Also shorten the title']);
  assert.equal(runs.length, 1);

  // A failed start ends the hand-off in safeRunTask's finally; Stop or settlement of
  // its run ends it in the send-state sync. Either way the same draft can be sent again.
  world.run = null;
  startPending = false;
  world.box.value = 'Retry me';
  assert.equal(submit(), 'start');
  assert.equal(submit(), 'ignore');
  assert.equal(gate.end(runs[1].token), true);
  startPending = false;
  assert.equal(submit(), 'start');
  assert.equal(gate.current(), runs[2].token);
  assert.equal(gate.end(gate.current()), true);
  assert.equal(gate.blocks(world.session.id), false);
  assert.equal(runs.length, 3);
});

test('the attach control sits in the toolbar and the @ tray hint no longer promises @compile-log', () => {
  const attached = [];
  const { container } = createComposer({ onAttachClick: () => attached.push(true) });
  const attach = container.querySelector('[data-attach-file]');
  assert.equal(attach.parentElement.getAttribute('class'), 'codex-composer-toolbar');
  assert.equal(attach.closest('[data-context-tray]'), null);
  assert.equal(container.querySelector('[data-attach-input]').parentElement, attach.parentElement);
  attach.dispatch('click');
  assert.equal(attached.length, 1);
  for (const locale of ['en', 'zh']) {
    for (const key of ['contextStatus', 'contextDefaultWholeProject']) {
      assert.doesNotMatch(I18n.t(locale, key), /compile-log/, `${locale}.${key}`);
    }
  }
});

test('steer copy uses one vocabulary and stored legacy guidance titles still render as guidance', () => {
  const steerKeys = Object.keys(I18n.MESSAGES.en).filter(key => /^queuedInputGuid|^queuedInputSteering$|^composerSteer|^queueNextInputShortcut$/.test(key));
  assert.ok(steerKeys.length >= 12);
  for (const key of steerKeys) {
    assert.ok(Object.hasOwn(I18n.MESSAGES.zh, key), `zh.${key}`);
    assert.doesNotMatch(I18n.MESSAGES.zh[key], /turn/i, `zh.${key}`);
    assert.doesNotMatch(I18n.MESSAGES.en[key], /\bturn\b|guidance/i, `en.${key}`);
  }
  for (const key of ['composerSending', 'queueNextInputShortcut', 'composerSteerNotReady']) {
    assert.ok(I18n.MESSAGES.en[key] && I18n.MESSAGES.zh[key], key);
  }
  const GuidanceView = loadWindowModule('extension/src/content/runGuidanceView.js', 'CodexOverleafRunGuidanceView');
  assert.equal(GuidanceView.getGuidanceText({ title: 'Follow-up guidance was delivered to the active Codex turn.',
    detail: 'Keep the intro short' }), 'Keep the intro short');
  assert.equal(GuidanceView.getGuidanceText({ title: '后续引导已发送到当前 Codex turn。', detail: '后续引导已发送：保留引言' }), '保留引言');
});
