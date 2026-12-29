'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const vm = require('node:vm');
const { deferred, event } = require('./_helpers/sharedSessionServiceHarness');
const { loadWithDependencies } = require('./helpers/managedUpdateFixture');
const trust = require('../native-host/src/updateTrust');

const updateKey = 'codex-overleaf-managed-update-state-v1';
const consentKey = 'codex-overleaf-update-consent-v1';
const tabsKey = 'codex-overleaf-managed-update-tabs-v1';
const manualTabsKey = 'codex-overleaf-manual-runtime-reload-v1';
const checkAlarm = 'codex-overleaf-consent-update-check';
const currentVersion = '2.7.7', targetVersion = '2.8.0';

function worker(data, requestNative) {
  const writes = [];
  const imports = [];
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
    imports.push(file);
    const filename = path.resolve(__dirname, '../extension', file);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }
  load('bootstrap/updateStatus.js');
  load('src/background.js');
  assert.ok(context.CodexOverleafUpdateCoordinator);
  const send = (action, url = 'https://www.overleaf.com/project/test') => new Promise(resolve => chrome.runtime.onMessage.emit(
    { type: 'codex-overleaf/consent-update-' + action }, { id: 'extension', url }, resolve));
  return { chrome, data, writes, imports, send, safety: context.CodexOverleafBackgroundUpdateSafety,
    bridge: context.CodexOverleafNativeBridge };
}

const projectListTab = { id: 7, url: 'https://www.overleaf.com/project', status: 'complete' };
const editorTab = { id: 5, url: 'https://www.overleaf.com/project/test', status: 'complete' };

// Every open page answers as saved and idle; only editor pages are probed.
function openIdleTabs(chrome, tabs) {
  chrome.tabs.query = async () => structuredClone(tabs);
  chrome.tabs.sendMessage = async () => ({ idle: true, saved: true, blockers: [] });
}

async function until(predicate) {
  for (let turn = 0; turn < 400 && !predicate(); turn++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate());
}

test('Managed update assets include the background imports and the standalone migration receiver', async () => {
  const { managedRuntimeAssets } = await import('../scripts/update-hop-manifest.mjs');
  const assets = new Set(managedRuntimeAssets(require('../extension/runtime-manifest.json')));
  const { chrome, imports, safety } = worker({}, async () => ({ ok: false }));
  const tab = { id: 1, url: 'https://www.overleaf.com/project/test' };
  const documentId = 'document';
  const isolated = vm.createContext({ chrome, location: { href: tab.url }, document: { addEventListener() {} }, addEventListener() {} });
  chrome.scripting = { async executeScript({ files, world, args }) {
    if (files && world === 'ISOLATED') {
      for (const file of files) {
        const relative = file.replace(/^runtime\//, '');
        imports.push(relative);
        const filename = path.resolve(__dirname, '../extension', relative);
        vm.runInContext(fs.readFileSync(filename, 'utf8'), isolated, { filename });
      }
    }
    const result = args ? isolated.CodexOverleafUpdateSafetyReceiver.install(args[0], {
      UpdateIdle: isolated.CodexOverleafUpdateIdle, PageRpcContract: isolated.CodexOverleafPageRpcContract
    }) : { url: tab.url };
    return [{ frameId: 0, documentId, result }];
  } };
  chrome.tabs.sendMessage = async (_tabId, message) => ({ ...message, safetyOnly: true });
  const transaction = { id: 'transaction', sourceVersion: currentVersion, targetVersion, state: 'staged' };
  const migration = safety.create({ isExecutionLocked: () => true, request: async () => ({ ok: true, result: { transaction } }) });
  const response = await migration.probe(tab, { transactionId: transaction.id, sourceVersion: currentVersion,
    targetVersion, expectedState: transaction.state });
  assert.equal(response.safetyOnly, true);
  for (const file of imports.filter(file => file.startsWith('src/content/'))) {
    assert.ok(assets.has(file), `Missing standalone Managed runtime asset: ${file}`);
  }
});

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
  return { ...harness, calls, originalId };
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

test('activation waits for an open Overleaf page and applies once the project list is open', async scenario => {
  const { send, data, calls, chrome, bridge } = await coordinator(scenario, { simulate({ method, params }) {
    if (method === 'update.canApply') return { ok: true, result: { idle: true } };
    if (method === 'update.apply') return { ok: true, result: { state: 'awaiting_health',
      transactionId: params.transactionId, targetVersion } };
  } });
  let reloads = 0;
  chrome.runtime.reload = () => { reloads += 1; };
  openIdleTabs(chrome, []);
  const installed = await send('install');
  assert.equal(installed.result?.state.state, 'waiting_for_idle', installed.error?.message);
  assert.deepEqual(data[updateKey].blockers, ['overleaf_tab_required']);
  const direct = await bridge.requestInternal({ id: crypto.randomUUID(), method: 'update.apply',
    params: { operationId: data[updateKey].operationId, transactionId: data[updateKey].transactionId } });
  assert.equal(direct.error?.code, 'update_not_idle');
  assert.deepEqual([...direct.error.blockers], ['overleaf_tab_required']);
  assert.equal(calls.some(call => call.method === 'update.apply'), false);
  assert.equal(reloads, 0);
  assert.deepEqual(data[tabsKey], [4]);

  openIdleTabs(chrome, [projectListTab]);
  chrome.alarms.onAlarm.emit({ name: 'codex-overleaf-consent-update-idle' });
  await until(() => reloads > 0);
  assert.equal(reloads, 1);
  assert.deepEqual(calls.filter(call => call.method === 'update.apply').map(call => call.params.transactionId),
    [data[updateKey].transactionId]);
  assert.equal(data[updateKey].state, 'awaiting_health');
  assert.deepEqual(data[tabsKey], [projectListTab.id]);
});

test('a lost apply response settles the pending revocation with the verified rollback and reopens Check', async scenario => {
  let transaction;
  const { send, data, writes, calls, chrome } = await coordinator(scenario, { simulate({ method, params }) {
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
  openIdleTabs(chrome, [editorTab]);
  assert.equal((await send('install')).error?.code, 'native_connection_failed');
  assert.equal(data[updateKey].state, 'failed');
  assert.equal(data[updateKey].recoveryPending, true);
  assert.ok(data[consentKey].authorizationId);
  assert.equal(data[consentKey].revokingAuthorizationId, data[consentKey].authorizationId);
  const recovered = await send('recover');
  assert.deepEqual(calls.filter(call => call.method === 'update.rollback').map(call => call.params.transactionId), [transaction.id]);
  assert.equal(recovered.result?.state.state, 'rolled_back');
  assert.equal(recovered.result.state.fromVersion, targetVersion);
  assert.equal(recovered.result.state.restoreVersion, currentVersion);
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

test('startup projects a matching commit and a replacement worker can read its Native evidence again', async scenario => {
  const transactionId = crypto.randomUUID();
  const committedAt = Date.now() - 1000;
  const journal = { id: transactionId, createdAt: new Date(committedAt - 1000).toISOString(),
    confirmedAt: new Date(committedAt).toISOString() };
  const { data, send } = await coordinator(scenario, { interruptedHours: 1, settled: true, journal,
    state: { state: 'awaiting_health', transactionId, latestVersion: currentVersion, deadlineAt: Date.now() + 60000 } });
  assert.equal(data[updateKey].state, 'committed');
  assert.equal(data[consentKey].authorizationId, '');
  assert.equal(data[tabsKey], undefined);
  const restarted = worker(structuredClone(data), async () => ({ ok: true, result: {
    transaction: { ...journal, state: 'committed', sourceVersion: '2.7.6', targetVersion: currentVersion } } }));
  await nextTurn();
  for (const request of [send, restarted.send]) {
    const view = (await request('get-state', 'chrome-extension://extension/bootstrap/popup.html')).result;
    assert.equal(view.state.fromVersion, '2.7.6');
    assert.equal(view.state.committedAt, committedAt);
  }
  assert.equal(data[updateKey].fromVersion, undefined);
  assert.equal(data[updateKey].committedAt, undefined);
  const dismissed = (await send('dismiss')).result.state;
  assert.equal(dismissed.state, 'idle');
  assert.equal(dismissed.committedAt, undefined);
  assert.equal(dismissed.fromVersion, undefined);
});

test('an ID-less or unrelated committed receipt never borrows Native evidence by version', async scenario => {
  for (const transactionId of ['', crypto.randomUUID()]) {
    const { data, send } = await coordinator(scenario, { journal: { confirmedAt: new Date(Date.now() - 1000).toISOString() },
      state: { state: 'committed', latestVersion: currentVersion, transactionId, operationId: '' } });
    const view = (await send('get-state')).result;
    assert.equal(view.state.state, 'committed');
    assert.equal(view.actions.check, true);
    assert.equal(view.state.fromVersion, undefined);
    assert.equal(view.state.committedAt, undefined);
    assert.equal(view.state.nextCheckAt, 0);
    assert.deepEqual(data[tabsKey], [4]);
  }
});

test('a new commit cannot inherit another transaction’s time or turn malformed confirmations into dates', async scenario => {
  const firstTime = Date.now() - 60000;
  const times = [];
  for (const confirmedAt of [undefined, 0, '0', '2026-02-30T00:00:00.000Z']) {
    const id = crypto.randomUUID();
    const { send, data } = await coordinator(scenario, {
      state: { state: 'committed', latestVersion: currentVersion, lastCheckedAt: firstTime, transactionId: crypto.randomUUID(),
        fromVersion: '2.7.4', committedAt: firstTime },
      journal: { id, createdAt: new Date(firstTime + 1000).toISOString(), confirmedAt }
    });
    const view = (await send('get-state')).result;
    assert.equal(view.state.transactionId, id);
    assert.notEqual(view.state.fromVersion, '2.7.4');
    times.push(view.state.committedAt, data[updateKey].committedAt);
  }
  assert.deepEqual(times.filter(value => value !== undefined), []);
});

test('an automatic check keeps its operation while discovery is pending, even if status would answer late', async () => {
  const status = deferred(), discovery = deferred(), calls = [];
  let started = false;
  const { chrome, data } = worker({ [updateKey]: { state: 'failed', currentVersion, latestVersion: currentVersion,
    operationId: 'previous', postponeUntil: Number.MAX_SAFE_INTEGER } }, async ({ method, params }) => {
    if (!started) return { ok: false };
    calls.push({ method, params });
    if (method === 'update.status') return status.promise;
    if (method === 'update.check') return discovery.promise;
    return { ok: true, result: {} };
  });
  await nextTurn();
  started = true;
  chrome.alarms.onAlarm.emit({ name: checkAlarm });
  await nextTurn();
  const check = calls.find(call => call.method === 'update.check');
  assert.ok(check);
  assert.equal(data[updateKey].state, 'checking');
  status.resolve({ ok: true, result: { managed: true, activeVersion: currentVersion, runtimeVersion: currentVersion,
    installedAligned: true, transaction: null } });
  await nextTurn();
  const pending = data[updateKey];
  discovery.resolve({ ok: true, result: { available: true, currentVersion, latestVersion: targetVersion } });
  await nextTurn();
  assert.equal(pending.state, 'checking');
  assert.equal(pending.operationId, check.params.operationId);
  assert.equal(data[updateKey].state, 'update_available');
  assert.equal(data[updateKey].operationId, check.params.operationId);
  assert.equal(calls.some(call => call.method === 'update.cancel'), false);
});

test('startup reconciliation to staged survives a delayed write of an earlier health snapshot', async () => {
  const transactionId = crypto.randomUUID(), held = deferred();
  const { chrome, data, writes } = worker({ [updateKey]: { state: 'awaiting_health', currentVersion, latestVersion: targetVersion,
    transactionId, deadlineAt: Date.now() + 60000, postponeUntil: Number.MAX_SAFE_INTEGER } }, async () => ({
    ok: true, result: { transaction: { id: transactionId, state: 'staged', sourceVersion: currentVersion, targetVersion } }
  }));
  const write = chrome.storage.local.set;
  chrome.storage.local.set = async values => {
    if (values[updateKey]?.state === 'awaiting_health') await held.promise;
    return write(values);
  };
  await until(() => data[updateKey].state === 'staged');
  held.resolve();
  await nextTurn();
  assert.equal(data[updateKey].state, 'staged');
  assert.equal(data[updateKey].transactionId, transactionId);
  assert.deepEqual(writes.filter(value => value[updateKey]).map(value => value[updateKey].state), ['staged']);
});

async function restorePrevious({ fireAlarm }) {
  const sourceVersion = '2.7.6';
  const transaction = { id: crypto.randomUUID(), state: 'committed', sourceVersion, targetVersion: currentVersion };
  const restoredPair = { extensionVersion: sourceVersion, nativeVersion: sourceVersion,
    extensionSha256: 'a'.repeat(64), nativeSha256: 'b'.repeat(64) };
  const initial = deferred(), extra = deferred(), rollback = deferred();
  let restoring = false, readsBeforeRollback = 0, rolling = false;
  const { chrome, send, data } = worker({ [updateKey]: { state: 'committed', transactionId: transaction.id,
    currentVersion, latestVersion: currentVersion, postponeUntil: Number.MAX_SAFE_INTEGER } }, async ({ method }) => {
    if (!restoring) return { ok: false };
    if (method === 'update.status') {
      if (transaction.state === 'committed') return ++readsBeforeRollback === 1 ? initial.promise : extra.promise;
      return { ok: true, result: { managed: true, installedAligned: true, runtimeVersion: currentVersion,
        activeVersion: sourceVersion, transaction: { ...transaction }, restoredPair } };
    }
    if (method === 'update.canApply') return { ok: true, result: { idle: true } };
    if (method === 'update.rollback') {
      rolling = true;
      await rollback.promise;
      transaction.state = 'rolled_back';
      return { ok: true, result: { transactionId: transaction.id, state: transaction.state, version: sourceVersion, restoredPair } };
    }
    return { ok: true, result: { currentVersion } };
  });
  await nextTurn();
  openIdleTabs(chrome, [editorTab]);
  restoring = true;
  const result = send('rollback');
  await until(() => readsBeforeRollback === 1);
  if (fireAlarm) chrome.alarms.onAlarm.emit({ name: checkAlarm });
  await nextTurn();
  initial.resolve({ ok: true, result: { transaction: { ...transaction },
    rollbackAvailable: { transactionId: transaction.id, sourceVersion } } });
  await nextTurn();
  const pending = rolling && (await send('get-state')).result.state;
  rollback.resolve();
  extra.resolve({ ok: false });
  const restored = await result;
  assert.equal(restored.ok, true, restored.error?.code);
  return { pending, restored: restored.result.state, data, sourceVersion, readsBeforeRollback };
}

test('a check alarm during Restore previous adds no status request to the execution gate', async () => {
  const { pending, readsBeforeRollback } = await restorePrevious({ fireAlarm: true });
  assert.equal(readsBeforeRollback, 1);
  assert.equal(pending.state, 'rolling_back');
  assert.equal(pending.currentVersion, currentVersion);
});

test('both rollback views identify the version being left and the version being restored', async () => {
  const { pending, restored, data, sourceVersion } = await restorePrevious({ fireAlarm: false });
  assert.equal(data[updateKey].state, 'rolled_back');
  assert.equal(data[updateKey].restoreVersion, undefined);
  for (const state of [pending, restored]) {
    assert.equal(state.fromVersion, currentVersion);
    assert.equal(state.restoreVersion, sourceVersion);
    assert.equal(state.committedAt, undefined);
  }
});

for (const state of ['committed', 'awaiting_health']) {
  test(`view reads leave legacy ${state} consent and deadlines unchanged`, async () => {
    const data = { [updateKey]: { state, currentVersion, latestVersion: currentVersion, postponeUntil: Number.MAX_SAFE_INTEGER },
      [consentKey]: state === 'committed' ? { authorizedVersion: currentVersion, authorizationId: crypto.randomUUID() } : {} };
    const original = structuredClone(data);
    let changed = false;
    const { chrome, send, writes } = worker(data, async () => changed && state === 'committed'
      ? { ok: true, result: { authorization: null } } : { ok: false });
    chrome.storage.onChanged.addListener(() => { changed = true; });
    await nextTurn();
    const view = (await send('get-state')).result;
    await nextTurn();
    assert.equal(view.state.state, state);
    assert.deepEqual(data, original);
    assert.deepEqual(writes, []);
  });
}

test('explicit state reads sample the check alarm and the existing reminder pause without writing either key', async () => {
  let scheduledTime = Date.now() + 43000;
  const { chrome, send, data, writes } = worker({ [updateKey]: { state: 'manual_install_required',
    currentVersion, latestVersion: targetVersion, postponeUntil: Number.MAX_SAFE_INTEGER } }, async () => ({ ok: false }));
  const reads = [];
  chrome.alarms.get = async name => { reads.push(name); return { name, scheduledTime }; };
  await nextTurn();
  const later = (await send('later')).result;
  assert.equal(later.snoozed, true);
  assert.ok(later.state.snoozedUntil > Date.now());
  assert.deepEqual(reads, []);
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.keys(writes[0]), [consentKey]);
  for (const url of [undefined, chrome.runtime.getURL('bootstrap/popup.html')]) {
    const view = (await send('get-state', url)).result;
    assert.equal(view.state.snoozedVersion, targetVersion);
    assert.equal(view.state.snoozedUntil, data[consentKey].snoozedUntil);
    assert.equal(view.state.nextCheckAt, scheduledTime);
    scheduledTime += 86000000;
  }
  assert.deepEqual(reads, [checkAlarm, checkAlarm]);
  chrome.alarms.get = async () => { throw new Error('Unavailable'); };
  assert.equal((await send('get-state')).result.state.nextCheckAt, 0);
  assert.equal(writes.length, 1);
});

test('reload blockers appear on the error and the next view and clear on successful retry', async () => {
  let busy = true;
  const { chrome, send, data, writes } = worker({ [updateKey]: { state: 'idle', currentVersion,
    postponeUntil: Number.MAX_SAFE_INTEGER } }, async ({ method }) => {
    if (method === 'update.status') return { ok: true, result: { managed: true, installedAligned: true,
      activeVersion: targetVersion, runtimeVersion: targetVersion, transaction: null } };
    return { ok: true, result: { idle: !busy, blockers: busy ? ['native_run_active'] : [] } };
  });
  chrome.tabs.query = async () => [editorTab];
  chrome.tabs.sendMessage = async () => ({ idle: !busy, blockers: busy ? ['save_state_not_stable'] : [] });
  await nextTurn();
  const before = structuredClone(writes);
  const blocked = await send('reload');
  const blockers = ['save_state_not_stable', 'native_run_active'];
  assert.equal(blocked.error?.code, 'update_reload_busy');
  assert.deepEqual([...blocked.error.blockers], blockers);
  const state = (await send('get-state', chrome.runtime.getURL('bootstrap/popup.html'))).result.state;
  assert.equal(state.state, 'reload_required');
  assert.equal(state.code, 'update_reload_required');
  assert.deepEqual([...state.blockers], blockers);
  assert.equal(state.blocker, blockers[0]);
  assert.equal(state.message, blocked.error.message);
  assert.deepEqual(writes, before);
  busy = false;
  const retried = (await send('reload')).result;
  assert.equal(retried.state.blockers.length, 0);
  assert.equal(retried.state.message, '');
  assert.deepEqual(data[manualTabsKey].tabIds, [editorTab.id]);
});

test('a pending tab refresh exposes its blockers without changing the installation state', async () => {
  const { send, data } = worker({ [updateKey]: { state: 'idle', currentVersion },
    [manualTabsKey]: { targetVersion: currentVersion, tabIds: [editorTab.id] } }, async ({ method }) => ({
    ok: true, result: method === 'update.status' ? { managed: true, installedAligned: true,
      activeVersion: currentVersion, runtimeVersion: currentVersion } : { idle: false, blockers: ['native_project_locked'] }
  }));
  await nextTurn();
  const view = (await send('get-state')).result;
  assert.equal(view.state.state, 'reload_tabs_required');
  assert.deepEqual([...view.state.blockers], ['native_project_locked']);
  assert.equal(data[updateKey].state, 'idle');
  assert.equal(data[updateKey].runtimeReload, undefined);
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
