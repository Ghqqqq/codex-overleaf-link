'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { deferred } = require('./_helpers/sharedSessionServiceHarness');
const Compatibility = require('../extension/src/shared/compatibility');

const tick = () => new Promise(resolve => setImmediate(resolve));
const source = name => fs.readFileSync(require.resolve('../extension/src/' + name), 'utf8');

test('review, storage and panel Accept activity during the save probe invalidate a stable idle result', async () => {
  let now = 1000, busy = {}, check;
  const window = {};
  vm.runInNewContext(source('content/updateIdle'), { window, Date: { now: () => now } });
  const saved = { ok: true, state: 'verified_saved' };
  const idle = window.CodexOverleafUpdateIdle.create({ getBusyState: () => busy, checkSaved: () => check?.promise || saved });
  await idle.buildIdleProbe();
  now += 31000;
  assert.equal((await idle.buildIdleProbe()).idle, true);
  for (const blocker of ['reviewAction', 'run', 'storage', 'recent_user_activity']) {
    check = deferred();
    const probe = idle.buildIdleProbe();
    if (blocker === 'recent_user_activity') {
      idle.noteActivity({ target: { closest: selector => /codex-overleaf-panel|data-run-accept/.test(selector) } });
    } else busy = { [blocker]: true };
    check.resolve(saved);
    const result = await probe;
    assert.equal(result.idle, false, blocker);
    assert.ok(result.blockers.includes(blocker));
    busy = {};
    assert.equal((await idle.buildIdleProbe()).idle, false);
    now += 31000;
    assert.equal((await idle.buildIdleProbe()).idle, true);
  }
});

function updatePanel(identity, getManifest = () => ({ version: '2.7.7' })) {
  function element(tag) {
    return { tag, dataset: {}, style: {}, children: [], listeners: {}, setAttribute() {}, remove() {},
      querySelector: () => null, addEventListener(type, listener) { this.listeners[type] = listener; },
      append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; },
      get firstElementChild() { return this.children[0]; }, closest() { return this; } };
  }
  let broadcast, notice, copied;
  const calls = [], initial = deferred(), action = deferred(), recovery = deferred(), timers = new Map();
  const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
  const context = {
    document: { createElement: element, documentElement: { lang: 'en' } },
    setTimeout(callback, delay) { timers.set(delay, () => { timers.delete(delay); return callback(); }); return delay; },
    clearTimeout: delay => timers.delete(delay),
    navigator: { clipboard: { writeText: async text => { copied = text; } } },
    chrome: { runtime: { id: extensionId, getManifest,
      onMessage: { addListener: listener => { broadcast = listener; } },
      sendMessage: ({ type }) => { calls.push(type); return [initial, action, recovery][calls.length - 1].promise; } } }
  };
  context.window = context;
  for (const name of ['content/moduleRegistryKernel', 'shared/managedUpdateProjection', 'shared/compatibility', 'content/updateNotice']) {
    vm.runInNewContext(source(name), context);
  }
  const button = element('button'), status = element('span');
  const panel = { prepend(node) { notice = node; }, querySelector: selector => ({
    '[data-update-settings-summary]': element('span'), '[data-update-settings-state]': status, '[data-check-updates]': button
  })[selector] || null };
  context.CodexOverleafUpdateNotice.mount(panel, { getInstallIdentity: typeof identity === 'function' ? identity : async () => identity });
  const view = (state, metadata) => ({ showPanel: state !== 'idle', state: { state, latestVersion: '2.8.0', ...metadata } });
  function nodes(node = notice) { return [node, ...node.children.flatMap(child => nodes(child))]; }
  const push = (state, metadata) => broadcast({ type: 'codex-overleaf/consent-update-state', view: view(state, metadata) });
  return { calls, initial, action, recovery, timers, button, status, notice, nodes, push, view, runtime: context.chrome.runtime, copied: () => copied,
    findAction: id => nodes().find(node => node.dataset.updateNoticeAction === id) };
}

test('update settings distinguish a completed check from an installation failure', () => {
  const show = (state, metadata) => {
    const panel = updatePanel();
    panel.push(state, metadata);
    assert.equal(panel.status.hidden, false);
    assert.ok(panel.status.textContent);
    return panel.status.dataset.tone;
  };
  assert.equal(show('idle', { latestVersion: '2.7.7', lastCheckedAt: Date.now() }), 'neutral');
  assert.equal(show('committed'), 'neutral');
  assert.equal(show('checking'), 'info');
  assert.equal(show('update_available'), 'info');
  assert.equal(show('idle', { code: 'update_skipped_after_rollback' }), 'info');
  assert.equal(show('idle', { code: 'update_cooldown', cooldownUntil: Date.now() + 60000 }), 'warn');
  assert.equal(show('manual_install_required'), 'warn');
  assert.equal(show('reload_required'), 'warn');
  assert.equal(show('failed', { code: 'update_failed' }), 'fail');
  assert.equal(show('rolled_back'), 'fail');
});

test('recovery and clipboard use the loaded Managed identity or offer guidance without a command', async () => {
  const identity = { managed: true, browser: 'chromium', extensionId: 'abcdefghijklmnopabcdefghijklmnop',
    managedRoot: "/custom root/O'Brien", platform: 'darwin' };
  const expected = Compatibility.buildInstallCommand('2.8.0', identity.platform, identity.extensionId, identity);
  for (const marker of [identity, undefined, { ...identity, extensionId: 'a'.repeat(32) }]) {
    const panel = updatePanel(marker);
    for (const state of marker === identity ? ['manual_install_required', 'failed', 'rolled_back'] : ['manual_install_required']) {
      panel.push(state);
      await tick();
      const copy = panel.findAction('copy-manual');
      const command = panel.nodes().find(node => node.tag === 'code');
      if (marker === identity) {
        if (state !== 'rolled_back') assert.equal(command?.textContent, expected);
        assert.ok(copy);
        await panel.notice.listeners.click({ target: copy });
        assert.equal(panel.copied(), expected);
      } else {
        assert.equal(command, undefined);
        assert.equal(copy, undefined);
        assert.ok(panel.nodes().some(node => node.textContent?.includes('install-managed')));
      }
    }
  }
});

test('a later recovery notice retries a transient identity failure without guessing a root', async () => {
  let reads = 0;
  const panel = updatePanel(async () => {
    if (++reads === 1) throw new Error('temporarily unavailable');
    if (reads === 2) return null;
    return { managed: true, browser: 'chromium', extensionId: 'abcdefghijklmnopabcdefghijklmnop', managedRoot: '/custom' };
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    panel.push('failed');
    await tick();
    assert.equal(reads, attempt);
    assert.equal(Boolean(panel.findAction('copy-manual')), attempt === 3);
  }
});

test('invalidated manifest and runtime access cannot break recovery or change its loaded extension ID', async () => {
  const identity = { managed: true, browser: 'chromium', extensionId: 'abcdefghijklmnopabcdefghijklmnop', managedRoot: '/custom' };
  const invalid = () => { throw new Error('Extension context invalidated.'); };
  const panel = updatePanel(identity, invalid);
  Object.defineProperty(panel.runtime, 'id', { get: invalid });
  panel.push('manual_install_required');
  await tick();
  const copy = panel.findAction('copy-manual');
  assert.ok(copy);
  await panel.notice.listeners.click({ target: copy });
  assert.equal(panel.copied(), Compatibility.buildInstallCommand('2.8.0', undefined, identity.extensionId, identity));
});

test('late mount and action responses cannot replace newer update broadcasts or change the settings action', async () => {
  const panel = updatePanel();
  panel.push('downloading');
  panel.initial.resolve({ ok: true, result: panel.view('idle') });
  await tick();
  assert.equal(panel.notice.hidden, false);
  assert.ok(panel.findAction('cancel'));
  const pending = panel.button.listeners.click();
  assert.equal(panel.calls.at(-1), 'codex-overleaf/consent-update-cancel');
  panel.push('update_available');
  panel.action.resolve({ ok: true, result: panel.view('idle') });
  await pending;
  assert.ok(panel.findAction('install'));
  assert.equal(panel.button.disabled, false);
});

test('progress broadcasts do not swallow the current action’s terminal result or revive older progress', async () => {
  for (const phase of ['checking', 'downloading']) {
    const panel = updatePanel();
    const pending = panel.button.listeners.click();
    assert.equal(panel.calls.at(-1), 'codex-overleaf/consent-update-check');
    panel.push(phase);
    panel.action.resolve({ ok: true, result: panel.view('idle') });
    await pending;
    assert.equal(panel.notice.hidden, phase === 'checking');
  }
  for (const [result, expected] of [['committed', 'committed'], ['downloading', 'applying']]) {
    const panel = updatePanel();
    panel.push('update_available');
    const pending = panel.button.listeners.click();
    panel.push('applying', { operationId: 'install', phaseStartedAt: 20 });
    panel.push('downloading', { operationId: 'install', phaseStartedAt: 10 });
    assert.equal(panel.notice.dataset.state, 'applying');
    panel.action.resolve({ ok: true, result: panel.view(result, { operationId: 'install', phaseStartedAt: result === 'committed' ? 0 : 10 }) });
    await pending;
    assert.equal(panel.notice.dataset.state, expected);
    panel.push('applying', { operationId: 'install', phaseStartedAt: 20 });
    assert.equal(panel.notice.dataset.state, expected);
  }
});

test('reload after install progress starts the restart watchdog and reconciles with the coordinator', async () => {
  const panel = updatePanel();
  panel.push('update_available');
  const pending = panel.button.listeners.click();
  assert.equal(panel.calls.at(-1), 'codex-overleaf/consent-update-install');
  panel.push('downloading');
  panel.push('applying');
  panel.runtime.getManifest = () => { throw new Error('Extension context invalidated.'); };
  panel.action.resolve({ ok: false, error: { message: 'Extension context invalidated.' } });
  await pending;
  panel.initial.resolve({ ok: true, result: panel.view('idle') });
  await tick();
  assert.equal(panel.notice.hidden, false);
  assert.equal(panel.notice.dataset.state, 'awaiting_health');
  const watchdog = panel.timers.get(30000)();
  assert.equal(panel.calls.at(-1), 'codex-overleaf/consent-update-get-state');
  panel.recovery.resolve({ ok: true, result: panel.view('committed') });
  await watchdog;
  assert.equal(panel.notice.dataset.state, 'committed');
  assert.equal(panel.timers.has(30000), false);
});

test('delayed checking cannot replace a finished check even when phase clocks reset', () => {
  for (const state of ['update_available', 'failed']) {
    const panel = updatePanel();
    const finished = { operationId: 'current', lastCheckedAt: 30, heartbeatAt: 0, phaseStartedAt: 0 };
    panel.push(state, finished);
    for (const late of [{ operationId: 'current', lastCheckedAt: 30 }, { operationId: 'previous', lastCheckedAt: 30 }]) {
      panel.push('checking', { ...late, phaseStartedAt: 20, heartbeatAt: 25 });
      assert.equal(panel.notice.dataset.state, state);
      assert.ok(panel.findAction(state === 'failed' ? 'retry' : 'install'));
    }
    panel.push('checking', { operationId: 'fresh', lastCheckedAt: 30, phaseStartedAt: Date.now() + 1 });
    assert.equal(panel.notice.dataset.state, 'checking');
    const unkeyed = updatePanel();
    unkeyed.push(state, { lastCheckedAt: 30 });
    unkeyed.push('checking', { operationId: 'old', lastCheckedAt: 30, phaseStartedAt: 20 });
    assert.equal(unkeyed.notice.dataset.state, state);
  }
});

test('untimed staged and waiting broadcasts do not regress an install or its watchdog', () => {
  for (const phase of ['waiting_for_idle', 'applying', 'awaiting_health']) {
    const panel = updatePanel();
    const operation = { operationId: 'install', lastCheckedAt: 10, stagedAt: 11 };
    panel.push(phase, { ...operation, heartbeatAt: phase === 'waiting_for_idle' ? 0 : 20 });
    for (const earlier of phase === 'waiting_for_idle' ? ['staged'] : ['staged', 'waiting_for_idle']) {
      panel.push(earlier, { ...operation, phaseStartedAt: 0, heartbeatAt: 0 });
      assert.equal(panel.notice.dataset.state, phase);
    }
    assert.equal(panel.timers.has(30000), phase === 'awaiting_health');
  }
});

test('a Native busy fallback to waiting is accepted only while the coordinator still confirms it', async () => {
  for (const advanced of [false, true]) {
    const panel = updatePanel(), operation = { operationId: 'install', lastCheckedAt: 10 };
    panel.push('applying', operation);
    panel.push('waiting_for_idle', { ...operation, blocker: 'busy' });
    assert.equal(panel.notice.dataset.state, 'applying');
    assert.equal(panel.calls.at(-1), 'codex-overleaf/consent-update-get-state');
    if (advanced) panel.push('awaiting_health', operation);
    panel.action.resolve({ ok: true, result: panel.view('waiting_for_idle', operation) });
    await tick();
    assert.equal(panel.notice.dataset.state, advanced ? 'awaiting_health' : 'waiting_for_idle');
  }
});

test('cancellation retires the operation even when the result clears its ID', async () => {
  for (const result of ['idle', 'update_available']) {
    const panel = updatePanel();
    const operation = { operationId: 'cancelled', lastCheckedAt: 10 };
    panel.push('downloading', operation);
    const pending = panel.button.listeners.click();
    panel.push('downloading', { ...operation, cancelRequested: true });
    panel.action.resolve({ ok: true, result: panel.view(result, { operationId: '', lastCheckedAt: 10, code: 'update_cancelled' }) });
    await pending;
    for (const state of ['downloading', 'waiting_for_idle', 'update_available']) {
      panel.push(state, { ...operation, cancelRequested: state === 'downloading' });
      assert.equal(panel.notice.hidden, result === 'idle');
      assert.equal(Boolean(panel.findAction('install')), result === 'update_available');
      assert.equal(panel.findAction('cancel'), undefined);
    }
    panel.push('checking', { operationId: 'new-check', lastCheckedAt: 10, phaseStartedAt: Date.now() + 1 });
    assert.equal(panel.notice.dataset.state, 'checking');
  }
});

test('legacy cancellation without operation metadata does not revive on delayed progress', async () => {
  const panel = updatePanel();
  panel.push('staged');
  const pending = panel.button.listeners.click();
  panel.action.resolve({ ok: true, result: panel.view('idle') });
  await pending;
  panel.push('waiting_for_idle');
  assert.equal(panel.notice.hidden, true);
});

test('cancelling broadcasts cannot suppress reconciled cancellation errors or their retry action', async () => {
  const panel = updatePanel();
  const operation = { operationId: 'download', lastCheckedAt: 25, cancelRequested: true };
  panel.push('downloading', { ...operation, cancelRequested: false });
  const pending = panel.button.listeners.click();
  panel.push('downloading', operation);
  panel.action.resolve({ ok: false, error: { code: 'update_cancel_unconfirmed' } });
  await tick();
  panel.push('downloading', operation);
  panel.recovery.resolve({ ok: true, result: panel.view('downloading', { ...operation, code: 'update_cancel_unconfirmed' }) });
  await pending;
  panel.push('downloading', operation);
  assert.equal(panel.button.disabled, false);
  assert.equal(panel.findAction('cancel').disabled, false);
});

test('reconciliation from a non-active state follows its operation but cannot undo a newer terminal result', async () => {
  for (const superseded of [false, 'readback', 'offline']) {
    const panel = updatePanel(), operation = { operationId: 'current', lastCheckedAt: 15 };
    panel.push('update_available', operation);
    const pending = panel.button.listeners.click();
    panel.push('update_available', operation);
    panel.action.resolve({ ok: false, error: { code: 'update_failed' } });
    await tick();
    panel.push('update_available', superseded ? { operationId: 'newer', lastCheckedAt: 16 } : operation);
    panel.recovery.resolve(superseded === 'offline' ? { ok: false } :
      { ok: true, result: panel.view('failed', { ...operation, code: 'update_failed' }) });
    await pending;
    assert.equal(panel.notice.dataset.state, superseded ? 'update_available' : 'failed');
    assert.ok(panel.findAction(superseded ? 'install' : 'retry'));
  }
});

test('reconciliation reads are newer than progress received before the read began', async () => {
  const panel = updatePanel();
  panel.push('update_available', { operationId: 'check' });
  const pending = panel.button.listeners.click();
  panel.push('update_available', { operationId: 'install' });
  panel.action.resolve({ ok: false, error: { code: 'update_not_applied' } });
  await tick();
  panel.recovery.resolve({ ok: true, result: panel.view('failed', { operationId: '', code: 'update_not_applied' }) });
  await pending;
  assert.equal(panel.notice.dataset.state, 'failed');
  assert.ok(panel.findAction('retry'));
});
