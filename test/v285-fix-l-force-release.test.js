'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { loadNative } = require('./helpers/nativeProcessFixture');
const { bootComposer, settle, PROJECT_ID } = require('./_helpers/v285ComposerRuntime');
const { createDom } = require('./_helpers/v285SessionDom');
const Recovery = require('../extension/src/content/runRecoveryActions');
const NativeChannel = require('../extension/src/content/nativeChannel');
const NativeCompatibility = require('../extension/src/content/nativeCompatibilityController');
const Compatibility = require('../extension/src/shared/compatibility');
const I18n = require('../extension/src/shared/i18n');

const runParams = { projectId: PROJECT_ID, operation: 'compact', threadId: 'thread' };
const force = { projectKey: PROJECT_ID, force: true };
const changed = 'codex_project_lock_owner_changed';

// Exercise real lock admission, cancellation and finally cleanup. Only the
// process, provider and filesystem dependencies are replaced.
function nativeHost(t) {
  const sessions = [];
  const { handleRequest } = loadNative('taskRunnerRuntime', {
    './codexRuntimeIdentity': { buildCodexRuntimeEvent: () => null },
    './nativeEnvironment': { refreshCodexRuntimeEnv: env => env, getNativeRuntimePlatform: () => 'darwin',
      summarizeNativeEnvironment: () => ({ codex: { ok: true } }) },
    './providerRuntime': { isProviderMethod: () => false, resolveRunProviderForRun: async () => ({}) },
    './processStopBarrier': { isBlocked: () => false },
    './nativeRunLifecycle': { register: () => ({ complete() {}, trackProcess() {} }) },
    './debugLog': { logDebug() {}, truncateText: value => value },
    './codexSessionRunner': { async runCodexSession({ signal }) {
      await new Promise(finish => sessions.push({ signal, finish }));
      signal.throwIfAborted();
      return { syncChanges: [] };
    } }
  });
  const send = request => handleRequest(request, {});
  const run = id => send({ id, method: 'codex.run', params: runParams });
  async function start(id) {
    const result = run(id);
    await settle(1);
    const session = sessions.shift();
    assert.ok(session, 'peer reached the session runner');
    const finish = () => { session.finish(); return result; };
    t.after(async () => { await finish(); });
    return { signal: session.signal, finish };
  }
  return { send, run, start };
}

test('Native requires the current lock token before any forced abort, including by request ID', async t => {
  const host = nativeHost(t);
  const peer = await host.start(0);
  const blocked = await host.run('blocked');
  assert.equal(blocked.error.code, 'project_locked');
  const cancel = params => host.send({ id: 'cancel', method: 'codex.cancel', params: { ...force, ...params } });
  for (const params of [{ lockOwnerToken: 'wrong-owner' }, { requestId: 0, lockOwnerToken: 'wrong-owner' }]) {
    const response = await cancel(params);
    assert.equal(peer.signal.aborted, false, 'a mismatched force cannot abort a live run');
    assert.equal(response.ok, false);
    assert.equal(response.error.code, changed);
  }
  for (const params of [{}, { requestId: 0 }]) {
    const legacy = await cancel(params);
    assert.equal(legacy.result.cancelled, false);
    assert.equal(legacy.result.reason, 'codex_project_lock_owner_unavailable');
    assert.equal(peer.signal.aborted, false);
  }
  const accepted = await cancel({ lockOwnerToken: blocked.lockOwnerToken });
  assert.equal(accepted.result.cancelled, true);
  assert.equal(accepted.result.requestId, 0);
  assert.equal(peer.signal.aborted, true);
  await peer.finish();
  assert.equal((await cancel({ lockOwnerToken: blocked.lockOwnerToken })).error.code, changed);
});

// Send Chrome messages through the production background listener and port.
// Serialize both directions so a process-local lock identity cannot leak through.
function bridge(handleRequest) {
  let receive;
  const posted = [];
  const wire = value => JSON.parse(JSON.stringify(value));
  const sender = { tab: { id: 1, url: 'https://www.overleaf.com/project/' + PROJECT_ID } };
  const chrome = {
    runtime: {
      getManifest: () => ({ background: { service_worker: 'src/background.js' } }),
      onMessage: { addListener(fn) { receive = fn; } }, onConnect: { addListener() {} },
      sendMessage: message => new Promise(resolve => receive(wire(message), sender, resolve)),
      connectNative() {
        let reply;
        return { onMessage: { addListener(fn) { reply = fn; } }, onDisconnect: { addListener() {} },
          postMessage(request) {
            posted.push(wire(request));
            handleRequest(wire(request)).then(response => reply(wire(response)));
          } };
      }
    },
    storage: { session: { get: async () => ({}), set: async () => {} } }
  };
  const context = { URL, crypto, chrome, setTimeout, clearTimeout, console,
    CodexOverleafCompatibility: Compatibility,
    CodexOverleafNativeRequestIdentity: require('../extension/src/shared/nativeRequestIdentity'),
    CodexOverleafGlobalPreferences: { installBackground() {} },
    CodexOverleafSharedSessionsBackground: { installBackground() {} },
    CodexOverleafBackgroundUpdateSafety: { create: () => ({}) },
    CodexOverleafUpdateCoordinator: { init() {} }
  };
  for (const name of ['ManagedUpdateProjection', 'StorageRunActions', 'SharedSessionTransfer',
    'UpdateRuntimeIdentity', 'BootstrapMigration', 'UpdateConsent', 'UpdateRevocation']) {
    context['CodexOverleaf' + name] = {};
  }
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/background'), 'utf8'), context);
  const channel = NativeChannel.create({ chrome, crypto });
  const controller = NativeCompatibility.create({ compatibility: Compatibility, nativeChannel: channel,
    gatedMethods: new Set(['codex.run']) });
  return { controller, channel, cancellations: () => posted.filter(request => request.method === 'codex.cancel') };
}

async function blockedCard(t, connection, locale = 'en') {
  const blocked = await connection.controller.sendBackgroundNative({ method: 'codex.run', params: runParams });
  assert.equal(blocked.error.code, 'project_locked');
  const run = { id: 'blocked', status: 'failed' };
  Recovery.markLiveBlockedRun(run.id, blocked.lockOwnerToken);
  t.after(() => Recovery.clearLiveBlockedRun());
  let confirm, outcome;
  const runtime = await bootComposer({ locale, modules: ({ panel, withInert }) => ({
    RunRecoveryActions: Recovery,
    PanelRenderer: withInert({ create: () => withInert({ panelEl: panel }),
      createConfirmController: () => ({ show: () => new Promise(resolve => { confirm = resolve; }) }) }),
    NativeCompatibilityController: { create: () => withInert({
      sendBackgroundNative: connection.controller.sendBackgroundNative
    }) }
  }) });
  const { document } = createDom();
  const actions = Recovery.create({ document, window: {}, tx: en => en,
    refillComposerForRetry() {}, getState: () => ({ runs: [run] }), getCurrentRunView: () => null,
    forceCancelStuckTaskForCurrentProject: options =>
      (outcome = runtime.callbacks.timeline.forceCancelStuckTaskForCurrentProject(options)) });
  function render() {
    const card = document.createElement('section');
    actions.appendRecoveryActionForFailure(card, { failure: { code: 'codex_project_locked' } }, run);
    // As in v2.8.2, a blocked card offers Force-release only.
    assert.equal(card.querySelector('[data-recovery-action="edit-resend"]'), null);
    return card.querySelector('[data-recovery-action="force-release"]');
  }
  return { render, runtime, blocked, confirm: async () => { confirm(true); return outcome; } };
}

for (const locale of ['en', 'zh']) {
  test('Force-release retires the card when the peer changes during confirmation (' + locale + ')', async t => {
    const host = nativeHost(t);
    const original = await host.start('peer');
    const connection = bridge(host.send);
    const card = await blockedCard(t, connection, locale);
    const button = card.render();
    button.click();
    assert.equal(connection.cancellations().length, 0);
    const redrawn = card.render();
    assert.equal((await original.finish()).ok, true);
    // Even a later use of the same RPC id is a different lock acquisition.
    const healthy = await host.start('peer');
    const response = await card.confirm();
    await settle();
    assert.equal(healthy.signal.aborted, false, 'the new peer must keep running');
    assert.equal(response.error.code, changed);
    assert.equal(connection.cancellations().length, 1);
    assert.equal(button.hidden, true);
    assert.equal(redrawn.hidden, true, 'a card redrawn during confirmation must retire too');
    assert.equal(card.render(), null, 're-rendering cannot restore the stale action');
    const toast = card.runtime.panel.querySelector('[data-toast-text]');
    assert.equal(toast.textContent, I18n.t(locale, 'forceReleaseOwnerChanged'));
    assert.equal((await healthy.finish()).ok, true);
  });
}

test('Force-release reaches the same peer and displays Native acceptance instead of a send receipt', async t => {
  const host = nativeHost(t);
  const peer = await host.start('unchanged');
  const connection = bridge(host.send);
  const card = await blockedCard(t, connection);
  const button = card.render();
  button.click();
  const response = await card.confirm();
  assert.equal(peer.signal.aborted, true);
  assert.equal(response.result.cancelled, true);
  assert.equal(response.result.requestId, 'unchanged');
  assert.ok(card.blocked.lockOwnerToken);
  assert.equal(connection.cancellations()[0].params.lockOwnerToken, card.blocked.lockOwnerToken);
  await settle();
  assert.equal(button.disabled, true);
  assert.equal(card.render(), null, 'a released lock is not offered again after a redraw');
});

test('an older host gets no force request, including from a stale or legacy caller', async t => {
  const host = nativeHost(t);
  const peer = await host.start('legacy');
  const connection = bridge(async request => {
    const reply = await host.send(request);
    if (request.method === 'bridge.ping') delete reply.result.capabilities.ownerBoundForceRelease;
    delete reply.lockOwnerToken;
    return reply;
  });
  const card = await blockedCard(t, connection);
  assert.equal(card.render(), null);
  await card.runtime.callbacks.timeline.forceCancelStuckTaskForCurrentProject();
  for (const params of [force, { ...force, lockOwnerToken: 'from-another-host' }]) {
    const reply = await connection.channel.sendBackgroundNative({ method: 'codex.cancel', params });
    assert.equal(reply.ok, false);
  }
  assert.equal(connection.cancellations().length, 0);
  assert.equal(peer.signal.aborted, false);
});
