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
      async remove(key) {
        const oldValue = data[key];
        delete data[key];
        if (oldValue !== undefined) chrome.storage.onChanged.emit({ [key]: { oldValue } }, 'local');
      }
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

test('startup retains the matching commit across a restart and releases its refresh list', async scenario => {
  const transactionId = crypto.randomUUID();
  const committedAt = Date.now() - 1000;
  const { data } = await coordinator(scenario, { interruptedHours: 1, settled: true,
    journal: { id: transactionId, createdAt: new Date(committedAt - 1000).toISOString(),
      confirmedAt: new Date(committedAt).toISOString() },
    state: { state: 'awaiting_health', transactionId, latestVersion: currentVersion, deadlineAt: Date.now() + 60000 } });
  assert.equal(data[updateKey].state, 'committed');
  assert.equal(data[updateKey].fromVersion, '2.7.6');
  assert.equal(data[updateKey].committedAt, committedAt);
  assert.equal(data[consentKey].authorizationId, '');
  assert.equal(data[tabsKey], undefined);

  // The replacement worker cannot consult Native. Only the storage receipt remains.
  const { send } = worker(structuredClone(data), async () => ({ ok: false }));
  await nextTurn();
  const view = (await send('get-state', 'chrome-extension://extension/bootstrap/popup.html')).result;
  assert.equal(view.state.fromVersion, '2.7.6');
  assert.equal(view.state.committedAt, committedAt);
  const dismissed = (await send('dismiss')).result.state;
  assert.equal(dismissed.state, 'idle');
  assert.equal(dismissed.committedAt, undefined);
  assert.equal(dismissed.fromVersion, undefined);
});

test('a legacy committed record stays usable without fabricated evidence or an alarm', async () => {
  const { send } = worker({ [updateKey]: { state: 'committed', currentVersion, latestVersion: currentVersion,
    lastCheckedAt: Date.now() } }, async () => ({ ok: false }));
  await nextTurn();
  const view = (await send('get-state')).result;
  assert.equal(view.state.state, 'committed');
  assert.equal(view.actions.check, true);
  assert.equal(view.state.fromVersion, undefined);
  assert.equal(view.state.committedAt, undefined);
  assert.equal(view.state.nextCheckAt, 0);
  assert.equal((await send('dismiss')).result.state.state, 'idle');
});

test('a fixed Bootstrap receipt gains Native confirmation details without settling or refreshing again', async scenario => {
  const committedAt = Date.now() - 1000;
  const { data, send } = await coordinator(scenario, { journal: { confirmedAt: new Date(committedAt).toISOString() },
    state: { state: 'committed', latestVersion: currentVersion, transactionId: '', operationId: '' } });
  const view = (await send('get-state')).result;
  assert.equal(view.state.fromVersion, '2.7.6');
  assert.equal(view.state.committedAt, committedAt);
  assert.equal(data[updateKey].committedAt, committedAt);
  assert.equal(data[updateKey].transactionId, '');
  assert.deepEqual(data[tabsKey], [4]);
});

test('Restore previous publishes both ends of the same transaction before and after readback', async scenario => {
  const sourceVersion = '2.7.6';
  const transaction = { id: crypto.randomUUID(), state: 'committed', sourceVersion, targetVersion: currentVersion,
    confirmedAt: new Date().toISOString() };
  const restoredPair = { extensionVersion: sourceVersion, nativeVersion: sourceVersion,
    extensionSha256: 'a'.repeat(64), nativeSha256: 'b'.repeat(64) };
  const { send, chrome, writes, data } = await coordinator(scenario, {
    state: { state: 'committed', latestVersion: currentVersion, transactionId: transaction.id },
    simulate({ method, params }) {
      if (method === 'update.status') {
        const restored = transaction.state === 'rolled_back';
        return { ok: true, result: { managed: true, installedAligned: true, runtimeVersion: currentVersion,
          activeVersion: restored ? sourceVersion : currentVersion, transaction: { ...transaction }, authorization: null,
          ...(restored ? { restoredPair } : { rollbackAvailable: { transactionId: transaction.id, sourceVersion } }) } };
      }
      if (method === 'update.canApply') return { ok: true, result: { idle: true } };
      if (method === 'update.rollback') {
        Object.assign(transaction, { state: 'rolled_back', reasonCode: params.reasonCode });
        return { ok: true, result: { transactionId: params.transactionId, state: transaction.state, version: sourceVersion, restoredPair } };
      }
    }
  });
  openIdleTabs(chrome, [editorTab]);
  const result = await send('rollback');
  assert.equal(result.ok, true, result.error?.message);
  for (const phase of ['rolling_back', 'rolled_back']) {
    const state = writes.find(values => values[updateKey]?.state === phase)?.[updateKey];
    assert.equal(state?.fromVersion, currentVersion);
    assert.equal(state.restoreVersion, sourceVersion);
    assert.equal(state.committedAt, undefined);
    assert.equal(state.currentVersion, phase === 'rolling_back' ? currentVersion : sourceVersion);
    assert.equal(state.latestVersion, currentVersion);
  }
  assert.equal(data[updateKey].snoozedVersion, currentVersion);
  assert.equal(data[updateKey].snoozedUntil, data[consentKey].snoozedUntil);
  assert.equal(result.result.state.restoreVersion, sourceVersion);
});

test('the scheduled check and consent pause reach storage, panel and popup, including a skipped alarm', async () => {
  let scheduledTime = Date.now() + 43000;
  const { chrome, send, data } = worker({ [updateKey]: { state: 'manual_install_required',
    currentVersion, latestVersion: targetVersion, postponeUntil: Number.MAX_SAFE_INTEGER } }, async () => ({ ok: false }));
  chrome.alarms.get = async name => name === checkAlarm ? { name, scheduledTime } : undefined;
  const notices = [];
  chrome.tabs.query = async () => [editorTab];
  chrome.tabs.sendMessage = async (_id, message) => { if (message.view) notices.push(message.view.state); };
  await nextTurn();
  const later = (await send('later')).result;
  assert.equal(later.snoozed, true);
  assert.ok(later.state.snoozedUntil > Date.now());
  const popup = (await send('get-state', chrome.runtime.getURL('bootstrap/popup.html'))).result;
  await until(() => notices.some(state => state.snoozedUntil === later.state.snoozedUntil));
  for (const state of [data[updateKey], later.state, popup.state, notices.at(-1)]) {
    assert.equal(state.snoozedVersion, targetVersion);
    assert.equal(state.snoozedUntil, data[consentKey].snoozedUntil);
    assert.equal(state.nextCheckAt, scheduledTime);
  }
  await chrome.storage.local.set({ [updateKey]: { ...data[updateKey], state: 'waiting_for_idle' } });
  scheduledTime += 86000000;
  chrome.alarms.onAlarm.emit({ name: checkAlarm });
  await until(() => data[updateKey].nextCheckAt === scheduledTime && notices.at(-1)?.nextCheckAt === scheduledTime);
  assert.equal(data[updateKey].state, 'waiting_for_idle');
  assert.equal((await send('get-state')).result.state.nextCheckAt, scheduledTime);
});

test('reload blockers reach the error, the panel and storage observers and clear on successful retry', async () => {
  let busy = true;
  const { chrome, send, data } = worker({ [updateKey]: { state: 'idle', currentVersion } }, async ({ method }) => {
    if (method === 'update.status') return { ok: true, result: { managed: true, installedAligned: true,
      activeVersion: targetVersion, runtimeVersion: targetVersion, transaction: null } };
    return { ok: true, result: { idle: !busy, blockers: busy ? ['native_run_active'] : [] } };
  });
  const notices = [], changes = [];
  chrome.tabs.query = async () => [editorTab];
  chrome.tabs.sendMessage = async (_id, message) => {
    if (message.view) notices.push(message.view.state);
    return { idle: !busy, blockers: busy ? ['save_state_not_stable'] : [] };
  };
  chrome.storage.onChanged.addListener(change => {
    if (change[updateKey]) changes.push(change[updateKey].newValue);
  });
  await nextTurn();
  const blocked = await send('reload');
  const blockers = ['save_state_not_stable', 'native_run_active'];
  assert.equal(blocked.error?.code, 'update_reload_busy');
  assert.deepEqual([...blocked.error.blockers], blockers);
  await until(() => changes.some(state => state.runtimeReload?.blockers.length) && notices.at(-1)?.blockers.length);
  const popup = (await send('get-state', chrome.runtime.getURL('bootstrap/popup.html'))).result;
  for (const state of [popup.state, notices.at(-1)]) {
    assert.equal(state.state, 'reload_required');
    assert.equal(state.code, 'update_reload_required');
    assert.deepEqual([...state.blockers], blockers);
    assert.equal(state.blocker, blockers[0]);
    assert.equal(state.message, blocked.error.message);
  }
  assert.equal(data[updateKey].state, 'idle');
  assert.deepEqual(data[updateKey].runtimeReload.blockers, blockers);
  busy = false;
  const retried = (await send('reload')).result;
  assert.equal(retried.state.blockers.length, 0);
  assert.equal(retried.state.message, '');
  assert.equal(data[updateKey].runtimeReload.blockers.length, 0);
  assert.deepEqual(data[manualTabsKey].tabIds, [editorTab.id]);
});

test('finishing a pending tab refresh clears the popup and panel without a transaction change', async () => {
  let idle = false;
  const { chrome, send, data } = worker({ [updateKey]: { state: 'idle', currentVersion },
    [manualTabsKey]: { targetVersion: currentVersion, tabIds: [editorTab.id] } }, async ({ method }) => ({
    ok: true, result: method === 'update.status' ? { managed: true, installedAligned: true,
      activeVersion: currentVersion, runtimeVersion: currentVersion } : { idle }
  }));
  const notices = [], refreshed = [];
  chrome.tabs.query = async () => [editorTab];
  chrome.tabs.sendMessage = async (_id, message) => {
    if (message.view) notices.push(message.view.state.state);
    return { idle };
  };
  chrome.tabs.reload = async id => { refreshed.push(id); };
  await until(() => data[updateKey].runtimeReload?.state === 'reload_tabs_required'
    && notices.includes('reload_tabs_required'));
  idle = true;
  assert.equal((await send('reload')).result.state.state, 'idle');
  await until(() => notices.at(-1) === 'idle');
  assert.deepEqual(refreshed, [editorTab.id]);
  assert.equal(data[manualTabsKey], undefined);
  assert.equal(data[updateKey].runtimeReload, undefined);
  assert.equal(data[updateKey].state, 'idle');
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
