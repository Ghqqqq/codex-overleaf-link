'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const vm = require('node:vm');
const { createNetwork, deferred } = require('./_helpers/sharedSessionServiceHarness');
const { loadWithDependencies } = require('./helpers/managedUpdateFixture');
const trust = require('../native-host/src/updateTrust');

const updateKey = 'codex-overleaf-managed-update-state-v1';
const consentKey = 'codex-overleaf-update-consent-v1';
const tabsKey = 'codex-overleaf-managed-update-tabs-v1';
const currentVersion = '2.7.7', targetVersion = '2.8.0';

function event() {
  const listeners = [];
  return { addListener(listener) { listeners.push(listener); },
    emit(...args) { for (const listener of listeners) listener(...args); } };
}

function worker(data, requestNative) {
  const writes = [];
  const chrome = {
    runtime: { id: 'extension', getManifest: () => ({ version: currentVersion, background: { service_worker: 'bootstrap/background.js' } }),
      getURL: file => 'chrome-extension://extension/' + file, onMessage: event(), onConnect: event(), reload() {},
      connectNative() {
        const onMessage = event();
        return { onMessage, onDisconnect: event(), async postMessage(request) {
          onMessage.emit({ ...await requestNative(request), id: request.id });
        } };
      } },
    storage: { local: {
      async get(keys) { return Object.fromEntries([keys].flat().map(key => [key, structuredClone(data[key])])); },
      async set(values) {
        const changes = {};
        for (const [key, value] of Object.entries(values)) {
          if (JSON.stringify(data[key]) !== JSON.stringify(value)) changes[key] = { oldValue: data[key], newValue: value };
        }
        writes.push(structuredClone(values));
        Object.assign(data, structuredClone(values));
        if (Object.keys(changes).length) chrome.storage.onChanged.emit(changes, 'local');
      },
      async remove(key) { delete data[key]; }
    }, onChanged: event(), session: { async get(key) { return { [key]: true }; }, async set() {} } },
    alarms: { onAlarm: event(), create() {}, async clear() {} },
    tabs: { async query() { return []; } },
    permissions: { onAdded: event(), onRemoved: event() }
  };
  const context = vm.createContext({ chrome, crypto, URL, console, clearTimeout, indexedDB: {}, IDBKeyRange: {},
    __CODEX_OVERLEAF_RUNTIME_BASE__: 'runtime',
    CodexOverleafCompatibility: { ...require('../extension/src/shared/compatibility'), BUILD_TARGET_VERSION: currentVersion },
    importScripts: (...files) => files.forEach(file => load(file.replace(chrome.runtime.getURL('runtime/'), ''))),
    setTimeout: (callback, delay) => delay < 1000 ? setImmediate(callback) : setTimeout(callback, delay).unref() });
  function load(file) {
    const filename = path.resolve(__dirname, '../extension', file);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }
  load('bootstrap/updateStatus.js');
  load('src/background.js');
  assert.ok(context.CodexOverleafUpdateCoordinator);
  return { chrome, data, writes };
}

async function coordinator(scenario, { interruptedHours, settled, withdrawn, journal, state = {}, simulate } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'col-update-consent-'));
  scenario.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { nativeRoot: path.join(root, 'native'), extensionRoot: path.join(root, 'extension'),
    env: { CODEX_OVERLEAF_MANAGED: '1', CODEX_OVERLEAF_ACTIVE_VERSION: currentVersion } };
  function write(file, contents) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), typeof contents === 'string' ? contents : JSON.stringify(contents));
  }
  for (const kind of ['native', 'extension']) {
    write(`${kind}/.codex-overleaf-managed-${kind}.json`, { managedBy: 'codex-overleaf-link', kind,
      version: currentVersion, bootstrapProtocol: trust.BOOTSTRAP_PROTOCOL });
  }
  write('native/active-version', currentVersion);
  write('extension/manifest.json', { version: currentVersion, manifest_version: 3, background: { service_worker: 'bootstrap/background.js' } });
  write('extension/bootstrap/background.js', '');
  write('extension/runtime/runtime-manifest.json', {});
  write('native/updates/candidate.json', { latestVersion: targetVersion });
  const native = loadWithDependencies('native-host/src/updateManager.js', {
    './updateTrust': { ...trust, verifySignedReleaseManifest: () => ({ version: targetVersion }) }
  });
  const originalId = crypto.randomUUID();
  const checkedAt = Date.now() - (interruptedHours || 0) * 3600000;
  const consent = {};
  if (interruptedHours) {
    Object.assign(consent, { authorizedVersion: state.latestVersion || targetVersion, authorizationId: originalId, authorizedAt: checkedAt });
    if (!settled) write('native/updates/authorization.json', { state: 'authorized', sourceVersion: currentVersion, targetVersion,
      id: originalId, grantedAt: new Date(checkedAt).toISOString(), expiresAt: new Date(checkedAt + 7200000).toISOString() });
  }
  if (journal) write('native/updates/transaction.json', { id: crypto.randomUUID(), state: 'committed',
    sourceVersion: '2.7.6', targetVersion: currentVersion, createdAt: new Date(checkedAt - 60000).toISOString(), ...journal });
  const calls = [];
  const harness = worker({
    [updateKey]: { state: 'update_available', currentVersion, latestVersion: targetVersion, lastCheckedAt: checkedAt,
      operationId: crypto.randomUUID(), postponeUntil: Number.MAX_SAFE_INTEGER, ...state },
    [consentKey]: consent, [tabsKey]: [4]
  }, async request => {
    const { method, params } = request;
    const response = simulate?.(request) ?? (method === 'update.check' ? { ok: true, result: { available: !withdrawn, currentVersion,
      latestVersion: withdrawn ? currentVersion : targetVersion } }
      : method === 'update.stage' ? { ok: true, result: { targetVersion, transactionId: crypto.randomUUID() } }
        : method === 'update.canApply' ? { ok: true, result: { idle: false } }
          : await native.handleUpdateRequest(request, options));
    calls.push({ method, params, error: response.error?.code });
    return response;
  });
  await nextTurn();
  assert.ok(calls.some(call => call.method === 'update.status' && !('bootstrapRevision' in call.params) && !call.error));
  const send = action => new Promise(resolve => harness.chrome.runtime.onMessage.emit(
    { type: 'codex-overleaf/consent-update-' + action }, { id: 'extension', url: 'https://www.overleaf.com/project/test' }, resolve));
  return { ...harness, send, calls, originalId };
}

test('Update now publishes authorized consent and the recoverable download together', async scenario => {
  const { send, writes } = await coordinator(scenario);
  const installed = await send('install');
  assert.equal(installed.result?.state.state, 'waiting_for_idle', installed.error?.message);
  const grant = writes.find(values => values[consentKey]?.authorizationId && !values[consentKey].revokingAuthorizationId);
  assert.equal(grant[updateKey]?.state, 'downloading');
  assert.ok(grant[updateKey].operationId && grant[updateKey].deadlineAt > Date.now());
  assert.equal((await send('cancel')).ok, true);
});

test('a lost apply response settles the pending revocation with the verified rollback and reopens Check', async scenario => {
  let transaction;
  const { send, data, writes, calls } = await coordinator(scenario, { simulate({ method, params }) {
    if (method === 'update.canApply') return { ok: true, result: { idle: true } };
    if (method === 'update.apply') {
      transaction = { id: params.transactionId, state: 'awaiting_health', sourceVersion: currentVersion,
        targetVersion, createdAt: new Date().toISOString() };
      return { ok: false, error: { code: 'native_connection_failed', message: 'Apply response lost' } };
    }
    if (method === 'update.revoke') return { ok: false, error: { code: 'update_revoke_too_late' } };
    if (method === 'update.rollback') {
      transaction = { ...transaction, state: 'rolled_back', reasonCode: params.reasonCode };
      return { ok: true, result: { transactionId: transaction.id, state: transaction.state, version: currentVersion } };
    }
    if (method === 'update.status' && transaction) {
      const applied = transaction.state === 'awaiting_health';
      return { ok: true, result: { transaction, installedAligned: true, activeVersion: applied ? targetVersion : currentVersion,
        authorization: applied ? { state: 'bound', transactionId: transaction.id, targetVersion } : null } };
    }
  } });
  assert.equal((await send('install')).error?.code, 'native_connection_failed');
  assert.equal(data[updateKey].state, 'failed');
  assert.equal(data[updateKey].recoveryPending, true);
  assert.ok(data[consentKey].authorizationId);
  assert.equal(data[consentKey].revokingAuthorizationId, data[consentKey].authorizationId);
  const recovered = await send('recover');
  assert.deepEqual(calls.filter(call => call.method === 'update.rollback').map(call => call.params.transactionId), [transaction.id]);
  assert.equal(recovered.result?.state.state, 'rolled_back');
  assert.equal(recovered.result.state.recoveryPending, false);
  const settlement = writes.find(values => values[updateKey]?.state === 'rolled_back');
  assert.equal(settlement[consentKey]?.authorizationId, '');
  assert.equal(settlement[consentKey].revokingAuthorizationId, '');
  assert.equal(settlement[consentKey].revokingVersion, '');
  assert.equal(recovered.result.actions.check, true);
  assert.equal((await send('check')).result?.state.state, 'update_available');
  assert.equal(calls.filter(call => call.method === 'update.check').length, 1);
});

test('a second Update now reuses a matching live grant even when discovery is stale', async scenario => {
  const { send, calls, originalId, data } = await coordinator(scenario, { interruptedHours: 1 });
  const installed = await send('install');
  assert.equal(calls.some(call => call.error === 'update_consent_mismatch'), false);
  assert.equal(installed.result?.state.state, 'waiting_for_idle', installed.error?.message);
  assert.equal(calls.some(call => call.method === 'update.check'), false);
  assert.equal(data[consentKey].authorizationId, originalId);
  assert.equal((await send('cancel')).ok, true);
  assert.equal(calls.find(call => call.method === 'update.revoke').params.authorizationId, originalId);
});

test('a previous commit cannot displace interrupted consent on startup or a second Update now', async scenario => {
  const { send, calls, originalId, data } = await coordinator(scenario, { interruptedHours: 1, journal: {} });
  assert.equal(data[updateKey].state, 'update_available');
  assert.equal(data[consentKey].authorizationId, originalId);
  assert.deepEqual(data[tabsKey], [4]);
  const installed = await send('install');
  assert.equal(installed.result?.state.state, 'waiting_for_idle', installed.error?.message);
  assert.equal(data[consentKey].authorizationId, originalId);
  assert.equal((await send('cancel')).ok, true);
  assert.equal(data[updateKey].cancelRequested, false);
  assert.equal(data[consentKey].authorizationId, '');
  assert.equal(calls.some(call => call.error === 'update_consent_mismatch'), false);
  assert.equal(calls.find(call => call.method === 'update.revoke').params.authorizationId, originalId);
});

test('a retained commit cannot consume a newer download or its cancellation identity', async scenario => {
  const operationId = crypto.randomUUID();
  const { send, calls, originalId, data } = await coordinator(scenario, { interruptedHours: 1, journal: {},
    state: { state: 'downloading', operationId, phaseStartedAt: Date.now(), deadlineAt: Date.now() + 60000 } });
  assert.equal(data[updateKey].state, 'downloading');
  assert.equal((await send('cancel')).ok, true);
  assert.equal(calls.find(call => call.method === 'update.cancel').params.operationId, operationId);
  assert.equal(calls.find(call => call.method === 'update.revoke').params.authorizationId, originalId);
});

test('a prior rollback of the same release cannot replace a newer discovery without consent', async scenario => {
  const { data } = await coordinator(scenario, { journal: { state: 'rolled_back', sourceVersion: currentVersion, targetVersion } });
  assert.equal(data[updateKey].state, 'update_available');
  assert.deepEqual(data[tabsKey], [4]);
});

test('startup terminal cleanup preserves an independently live grant', async scenario => {
  const { send, calls, originalId, data } = await coordinator(scenario, { interruptedHours: 1,
    state: { state: 'failed' } });
  assert.equal(data[consentKey].authorizationId, originalId);
  assert.equal((await send('cancel')).ok, true);
  assert.equal(calls.find(call => call.method === 'update.revoke').params.authorizationId, originalId);
});

test('startup projects the matching committed transaction and releases its refresh list', async scenario => {
  const transactionId = crypto.randomUUID();
  const { data } = await coordinator(scenario, { interruptedHours: 1, settled: true,
    journal: { id: transactionId, createdAt: new Date().toISOString() },
    state: { state: 'awaiting_health', transactionId, latestVersion: currentVersion, deadlineAt: Date.now() + 60000 } });
  assert.equal(data[updateKey].state, 'committed');
  assert.equal(data[consentKey].authorizationId, '');
  assert.equal(data[tabsKey], undefined);
});

for (const settled of [false, true]) {
  test(`Update now refreshes discovery and replaces a ${settled ? 'settled' : 'time-expired'} grant`, async scenario => {
    const { send, calls, originalId, data } = await coordinator(scenario, { interruptedHours: settled ? 1 : 3, settled });
    const installed = await send('install');
    assert.equal(installed.result?.state.state, 'waiting_for_idle', installed.error?.message);
    const freshId = data[consentKey].authorizationId;
    assert.ok(freshId && freshId !== originalId);
    assert.deepEqual(calls.filter(call => ['update.revoke', 'update.check', 'update.authorize'].includes(call.method))
      .map(call => [call.method, call.params.authorizationId]), [
      ...(settled ? [] : [['update.revoke', originalId]]), ['update.check', undefined], ['update.authorize', freshId]
    ]);
    assert.equal((await send('cancel')).ok, true);
    assert.equal(calls.filter(call => call.method === 'update.revoke').at(-1).params.authorizationId, freshId);
    assert.equal(calls.some(call => call.error === 'update_consent_mismatch'), false);
  });
}

test('a withdrawn candidate cannot be reauthorized after settlement', async scenario => {
  const { send, calls } = await coordinator(scenario, { interruptedHours: 3, settled: true, withdrawn: true });
  assert.equal((await send('install')).result?.state.state, 'idle');
  assert.ok(calls.some(call => call.method === 'update.check'));
  assert.equal(calls.some(call => call.method === 'update.authorize'), false);
});

for (const failure of ['scan', 'release']) {
  test(`a local disconnect after lease ${failure} failure drops the review lock but not durable evidence`, async scenario => {
    const network = createNetwork();
    scenario.after(() => network.close());
    const { runtime, storage } = network.chromeApi;
    const { bridge, scope } = network.client(2);
    const review = { ...scope, runId: 'run' }, peer = bridge.decorate({});
    const sender = { id: runtime.id, tab: { id: 1 }, url: 'https://www.overleaf.com/project/' + scope.projectId };
    const granted = deferred(), disconnected = deferred(), drain = deferred();
    let dispatch;
    const port = { name: 'codex-overleaf/shared-session-lock-v1', sender, onMessage: event(), onDisconnect: event(),
      postMessage(message) { granted.resolve(message.token); }, disconnect() { disconnected.resolve(); } };
    runtime.onConnect.emit(port);
    const method = failure === 'scan' ? 'get' : 'remove';
    const original = storage.local[method];
    storage.local[method] = async () => { throw new Error('storage unavailable'); };
    port.onMessage.emit({ type: 'acquire', kind: 'review', scope: review });
    if (failure === 'release') {
      const token = await granted.promise;
      const save = storage.local.set;
      storage.local.set = async values => { await drain.promise; return save(values); };
      dispatch = network.service.handle({ method: 'review-dispatched', scope, runId: review.runId, reviewToken: token }, sender);
      port.onMessage.emit({ type: 'release-review', token });
    }
    await disconnected.promise;
    storage.local[method] = original;
    if (failure === 'release') {
      await assert.rejects(peer.withSharedReviewLock(review, assert.fail), { code: 'review_busy' });
      drain.resolve();
      await assert.rejects(dispatch, { code: 'storage_lock_lost' });
      const [lease] = Object.values(network.local);
      assert.ok(lease.deadlineAt > Date.now());
      await assert.rejects(peer.withSharedReviewLock(review, assert.fail), { code: 'review_busy' });
      lease.deadlineAt = Date.now() - 1;
    }
    assert.equal(await peer.withSharedReviewLock(review, async () => 'acquired'), 'acquired');
  });
}

// scripts/verify-update-boundary.mjs protects the fixed Bootstrap until a migration ships.
test.todo('B12-5: startup and permission registration contention must not roll back a healthy runtime');
