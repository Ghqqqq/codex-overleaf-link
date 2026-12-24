'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const vm = require('node:vm');
const { event } = require('./_helpers/sharedSessionServiceHarness');
const { loadWithDependencies } = require('./helpers/managedUpdateFixture');
const trust = require('../native-host/src/updateTrust');

const updateKey = 'codex-overleaf-managed-update-state-v1';
const consentKey = 'codex-overleaf-update-consent-v1';
const tabsKey = 'codex-overleaf-managed-update-tabs-v1';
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
  return { chrome, data, writes, imports, safety: context.CodexOverleafBackgroundUpdateSafety,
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
