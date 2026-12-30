'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createNetwork } = require('./_helpers/sharedSessionServiceHarness');
const Db = require('../extension/src/shared/storageDb');
const State = require('../extension/src/shared/sessionState');
const GovernanceRules = require('../extension/src/shared/governanceRules');
const Preferences = require('../extension/src/shared/globalPreferences');

const account = 'account-one';
const initial = { autoRecompile: true, panelWidth: 380 };
const panelPrefs = ({ autoRecompile, panelWidth }) => ({ autoRecompile, panelWidth });

// Each page has its own registry, migration baselines and shared-session bridge.
const scripts = [
  'content/moduleRegistryKernel', 'shared/storageMigration', 'content/sessionPersistence',
  'shared/scopedPersistenceQueuePolicy', 'shared/scopedPersistenceReceipt',
  'shared/scopedPersistenceBrowserAdapter', 'shared/scopedPersistenceTransaction',
  'content/scopedPersistencePanelState', 'content/scopedPersistenceDetachedCommit',
  'content/scopedPersistenceCoordinator', 'content/projectSettingsCoordinator', 'content/otWarmMirror',
  'content/panelRenderer'
].map(name => {
  const filename = require.resolve(`../extension/src/${name}`);
  return new vm.Script(fs.readFileSync(filename, 'utf8'), { filename });
});

function browser(t) {
  const network = createNetwork();
  t.after(() => network.close());
  network.preferences = Preferences.createStore(network.chromeApi.storage.local);
  return network;
}

// Node 24's EventTarget does not remove a listener when the capture flag is
// passed as a boolean, as the renderer does; Chrome and Node 26 do.
class PageEventTarget extends EventTarget {
  removeEventListener(type, listener, options) {
    super.removeEventListener(type, listener, typeof options === 'boolean' ? { capture: options } : options);
  }
}

// Drive the renderer's real drag/reset listeners with a minimal DOM.
function mountPanel(Renderer, state, edit) {
  const handle = new PageEventTarget(), document = new PageEventTarget(), window = new PageEventTarget();
  const classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
  let displayedWidth, write;
  window.innerWidth = 1600;
  document.documentElement = { classList, append() {},
    style: { setProperty(_name, value) { displayedWidth = parseFloat(value); } } };
  document.createElement = () => Object.assign(new PageEventTarget(), {
    classList, dataset: {}, setAttribute() {},
    getBoundingClientRect: () => ({ width: displayedWidth }),
    querySelector: selector => selector === '[data-panel-resize-handle]' ? handle : null
  });
  const renderer = Renderer.create({ document, window, chromeApi: {}, initialWidth: state.panelWidth,
    callbacks: { onWidthChange(width, { persist }) {
      if (persist) write = edit('panelWidth', width);
      else Renderer.setWidth(renderer, state.panelWidth, { notify: false });
    } }
  });
  function emit(target, type, clientX) {
    target.dispatchEvent(Object.assign(new Event(type), { clientX, pointerId: 1 }));
  }
  return {
    get displayedWidth() { return displayedWidth; },
    viewport(width) {
      window.innerWidth = width;
      emit(window, 'resize');
    },
    drag(delta) {
      write = undefined;
      emit(handle, 'pointerdown', 700);
      if (delta) emit(document, 'pointermove', 700 - delta);
      emit(document, 'pointerup', 700 - delta);
      return write;
    },
    resize(width) {
      if (width !== 380) return this.drag(width - displayedWidth);
      write = undefined;
      emit(handle, 'dblclick');
      return write;
    }
  };
}

async function openTab(network, tabId, projectId, { fallback } = {}) {
  const { bridge } = network.client(tabId, account, projectId);
  const StorageDb = bridge.decorate(Db);
  const page = vm.createContext({ chrome: network.chromeApi, structuredClone,
    CodexOverleafSharedSessionBridge: bridge, CodexOverleafStorageDb: StorageDb });
  page.window = page;
  for (const script of scripts) script.runInContext(page);
  const Migration = page.CodexOverleafStorageMigration;
  const coordinator = page.CodexOverleafScopedPersistenceCoordinator.createController({
    Transaction: page.CodexOverleafScopedPersistenceTransaction,
    chromeApi: network.chromeApi, getAccountScopeId: () => account
  });
  const global = await network.preferences.read();
  let state;
  async function beginNavigation(destination) {
    projectId = destination;
    await coordinator.beginHydration(projectId);
    return Migration.runMigrationIfNeeded(projectId, `codexOverleafPanelState:project:${projectId}`, account);
  }
  async function hydrateFallback(compact) {
    await coordinator.beginHydration(projectId);
    Migration.adoptProjectPreferenceBaseline(compact, account, projectId);
    return State.normalizePanelState({ ...compact, ...global.values });
  }
  if (fallback) {
    state = await hydrateFallback(fallback);
  } else {
    const { prefs, sessions, activeSessionId } = await beginNavigation(projectId);
    state = State.normalizePanelState({ ...prefs, ...global.values, sessions, activeSessionId });
  }
  function edit(name, value) {
    state[name] = value;
    return Migration.savePanelPreference(name, value, account, projectId);
  }

  const { normalizeCustomInstructionsByProject, normalizeGovernanceRulesByProject } =
    page.CodexOverleafProjectSettingsCoordinator.create({ GovernanceRules });
  const { normalizeExperimentalOtByProject } = page.CodexOverleafOtWarmMirror.create();
  const normalizers = { normalizeCustomInstructionsByProject, normalizeGovernanceRulesByProject, normalizeExperimentalOtByProject };
  async function save(snapshot = state) {
    // Like contentRuntime.saveState, capture preferences before the scoped commit.
    const compactState = State.prepareStateForStorage(snapshot);
    compactState.autoRecompile = snapshot.autoRecompile;
    const projectPreferenceBaseline = Migration.getProjectPreferenceBaseline(account, projectId);
    const projectPreferenceWrite = Migration.captureProjectPreferenceWrite({
      state: snapshot, baseline: projectPreferenceBaseline,
      accountScopeId: account, projectId, ...normalizers
    });
    const result = await coordinator.commit(projectId, { rebase: true }, persistenceContext =>
      page.CodexOverleafScopedPersistenceCoordinator.persistPanelState({
        state: snapshot, compactState, projectId, persistenceContext, Migration, StorageDb,
        SessionPersistence: page.CodexOverleafSessionPersistence, projectPreferenceBaseline, projectPreferenceWrite,
        ...normalizers
      }));
    assert.equal(result.ok, true, result.reason);
  }
  async function saveDraft(task = 'A draft in the second project') {
    const draft = State.updateActiveSessionDraft(state, task);
    await save(draft);
    assert.equal((await StorageDb.getRecord('sessions', draft.activeSessionId)).task, task);
  }
  return Object.assign(mountPanel(page.CodexOverleafPanelRenderer, state, edit), {
    state, save, saveDraft, beginNavigation, hydrateFallback,
    recompile: checked => edit('autoRecompile', checked),
    reloadPrefs: () => Migration.loadPrefs(account, projectId)
  });
}

async function openProjects(t, network = browser(t)) {
  await network.chromeApi.storage.local.set({
    codexOverleafPrefs: { storageSchemaVersion: Db.TARGET_SCHEMA_VERSION, ...initial }
  });
  const tabs = [await openTab(network, 1, 'p1'), await openTab(network, 2, 'p2')];
  for (const tab of tabs) assert.deepEqual(panelPrefs(tab.state), initial);
  return tabs;
}

test('saving a draft in another project preserves the latest auto-recompile and panel width', async t => {
  const [a, b] = await openProjects(t);
  const updated = { autoRecompile: false, panelWidth: 540 };
  await a.recompile(updated.autoRecompile);
  await a.resize(updated.panelWidth);
  await a.save();
  assert.deepEqual(panelPrefs(await a.reloadPrefs()), updated);

  assert.deepEqual(panelPrefs(b.state), initial);
  await b.saveDraft();
  const stored = panelPrefs(await a.reloadPrefs());
  assert.deepEqual(stored, updated, `After tab B saved only its draft, stored preferences were ${JSON.stringify(stored)}`);
});

test('saving a draft in another project preserves project-specific instructions without sharing them', async t => {
  const [a, b] = await openProjects(t);
  a.state.customInstructionsByProject.p1 = 'Keep the original notation';
  await a.save();
  await b.saveDraft();
  assert.deepEqual({ ...(await a.reloadPrefs()).customInstructionsByProject }, { p1: 'Keep the original notation' });
  assert.deepEqual({ ...(await b.reloadPrefs()).customInstructionsByProject }, {});
});

test('the last explicit panel width change wins across projects', async t => {
  const [a, b] = await openProjects(t);
  await a.resize(540);
  await a.save();
  assert.equal((await a.reloadPrefs()).panelWidth, 540);
  await b.resize(620);
  await b.save();
  assert.equal((await a.reloadPrefs()).panelWidth, 620);
});

test('an explicit return to the original defaults wins after a peer edits the width', async t => {
  const [a, b] = await openProjects(t);
  await a.recompile(false);
  await a.resize(540);
  await a.save();
  await b.resize(620);
  await b.save();
  assert.deepEqual(panelPrefs(await a.reloadPrefs()), { autoRecompile: false, panelWidth: 620 });

  await a.recompile(true);
  await a.resize(380);
  await a.save();
  assert.deepEqual(panelPrefs(await b.reloadPrefs()), initial);
});

test('repeated draft saves do not reassert a previously saved width after another tab resizes', async t => {
  const [a, b] = await openProjects(t);
  await b.resize(480);
  await b.save();
  await a.resize(540);
  await a.save();

  await b.saveDraft('First draft');
  await b.saveDraft('Updated draft');
  assert.equal((await a.reloadPrefs()).panelWidth, 540);
});

function failNextWrite(network, key) {
  const storage = network.chromeApi.storage.local;
  const set = storage.set;
  storage.set = async values => {
    if (Object.hasOwn(values, key)) {
      storage.set = set;
      throw new Error('Preference write failed');
    }
    return set(values);
  };
}

test('a failed explicit edit is not retried and cannot overwrite a newer peer choice', async t => {
  const network = browser(t);
  const [a, b] = await openProjects(t, network);
  failNextWrite(network, Preferences.LEGACY_KEY);
  await assert.rejects(b.resize(540), /Preference write failed/);
  assert.equal(b.state.panelWidth, 540);
  assert.deepEqual(panelPrefs(await a.reloadPrefs()), initial);
  await a.resize(620);
  await b.saveDraft();
  await b.saveDraft('Another draft');
  assert.deepEqual(panelPrefs(await a.reloadPrefs()), { autoRecompile: true, panelWidth: 620 });
});

test('a page that loses the preferences lock during its read cannot commit a stale record', async t => {
  const network = browser(t);
  const [a, b] = await openProjects(t, network);
  const storage = network.chromeApi.storage.local, get = storage.get;
  let paused, release;
  const reading = new Promise(resolve => { paused = resolve; });
  storage.get = async keys => {
    const result = await get(keys);
    if (Array.isArray(keys) && keys.includes('codexOverleafPrefs')) {
      storage.get = get;
      paused();
      await new Promise(resolve => { release = resolve; });
    }
    return result;
  };
  const writing = b.resize(540);
  await reading;
  network.ports.findLast(pair => pair.tabId === 2 && !pair.closed).front.disconnect();
  await a.resize(620);
  await a.recompile(false);
  release();
  await assert.rejects(writing, error => error?.code === 'storage_lock_lost');
  assert.deepEqual(panelPrefs(await a.reloadPrefs()), { autoRecompile: false, panelWidth: 620 });
});

test('a drag and reset to the old width survive an in-flight session commit', async t => {
  const network = browser(t);
  const [a, b] = await openProjects(t, network);
  await a.resize(620);
  const hold = network.holdMessage('meta-write', 2);
  const saving = b.saveDraft();
  const envelope = await hold.entered.promise;
  try {
    await Promise.all([b.resize(480), b.resize(380)]);
  } finally {
    await network.deliver(envelope);
    await saving;
  }
  await b.save();
  assert.equal((await a.reloadPrefs()).panelWidth, 380);
  // Reset explicitly writes even if B already displays the default.
  await a.resize(620);
  await b.resize(380);
  assert.equal((await a.reloadPrefs()).panelWidth, 380);
});

function compactFallback(state) {
  return { ...State.prepareStateForStorage(state), sessions: [], activeSessionId: '', task: '', session: null, runs: [],
    __codexOverleafCompactFallback: true, __codexOverleafFallbackAccountScopeId: account };
}

test('a failed session write and compact fallback cannot undo acknowledged control patches', async t => {
  const network = browser(t);
  const [a] = await openProjects(t, network);
  await a.resize(540);
  await a.recompile(false);
  await a.resize(600);
  await a.recompile(true);
  failNextWrite(network, Preferences.LEGACY_KEY);
  await assert.rejects(a.save(), /Preference write failed/);
  const restored = await openTab(network, 3, 'p1', { fallback: compactFallback(a.state) });
  const desired = { autoRecompile: true, panelWidth: 600 };
  assert.equal(restored.state.panelWidth, desired.panelWidth);
  assert.equal(restored.state.autoRecompile !== false, desired.autoRecompile);
  await restored.saveDraft('Recovered draft');
  const reloaded = await openTab(network, 4, 'p1');
  assert.deepEqual(panelPrefs(reloaded.state), desired);
});

test('an explicit choice saved before the first migration survives that migration', async t => {
  const network = browser(t);
  const early = await openTab(network, 1, 'p1', { fallback: compactFallback(State.normalizePanelState({})) });
  await early.resize(610);
  await early.recompile(false);
  assert.equal(network.local.codexOverleafPrefs.storageSchemaVersion, undefined);
  const migrated = await openTab(network, 2, 'p1');
  assert.deepEqual(panelPrefs(migrated.state), { autoRecompile: false, panelWidth: 610 });
  assert.equal((await migrated.reloadPrefs()).storageSchemaVersion, Db.TARGET_SCHEMA_VERSION);
});

test('a legacy source value still wins over an earlier stored choice during its first migration', async t => {
  const network = browser(t);
  await network.chromeApi.storage.local.set({
    codexOverleafPrefs: { autoRecompile: true, panelWidth: 610 },
    'codexOverleafPanelState:project:p1': { autoRecompile: false, panelWidth: 540 }
  });
  const tab = await openTab(network, 1, 'p1');
  assert.deepEqual(panelPrefs(tab.state), { autoRecompile: false, panelWidth: 540 });
});

test('viewport clamping changes only the display and a wider viewport restores the desired width', async t => {
  const network = browser(t);
  const [a, b] = await openProjects(t, network);
  await b.resize(540);
  await a.resize(620);
  await b.viewport(1000);
  assert.equal(b.displayedWidth, 480);
  assert.equal(b.state.panelWidth, 540);
  await b.saveDraft();
  await b.viewport(1600);
  assert.equal(b.displayedWidth, 540);
  assert.equal((await a.reloadPrefs()).panelWidth, 620);
});

test('departing snapshots saved during navigation or after failed migration preserve panel preferences', async t => {
  const network = browser(t);
  const [a, b] = await openProjects(t, network);
  await b.recompile(false);
  await b.resize(540);
  const c = await openTab(network, 3, 'p2');
  await a.resize(620);
  await a.recompile(true);
  const desired = { autoRecompile: true, panelWidth: 620 };
  await b.beginNavigation('p3'); // Destination baseline is ready, but the departing view is still mounted.
  await b.save();
  assert.deepEqual(panelPrefs(await a.reloadPrefs()), desired);

  const storage = network.chromeApi.storage.local;
  const get = storage.get;
  storage.get = async keys => {
    if (keys === null) {
      storage.get = get;
      throw new Error('Migration read failed');
    }
    return get(keys);
  };
  await assert.rejects(c.beginNavigation('p4'), /Migration read failed/);
  await c.saveDraft('Draft after failed navigation');
  assert.deepEqual(panelPrefs(await a.reloadPrefs()), desired);
});

test('legacy project-only preferences survive migration, cleanup and a second load', async t => {
  const network = browser(t);
  const key = 'codexOverleafPanelState:project:p1';
  const legacy = { autoRecompile: false, panelWidth: 540 };
  await network.chromeApi.storage.local.set({ [key]: legacy });
  const first = await openTab(network, 1, 'p1');
  assert.deepEqual(panelPrefs(first.state), legacy);
  assert.equal(Object.hasOwn(network.local, key), false);
  const second = await openTab(network, 2, 'p1');
  assert.deepEqual(panelPrefs(second.state), legacy);
});

test('a resize handle click or small jitter cannot persist a stale clamped width', async t => {
  const [a, b] = await openProjects(t);
  await b.resize(540);
  await a.resize(620);
  b.viewport(1000);
  assert.equal(b.displayedWidth, 480);
  assert.equal(b.drag(0), undefined);
  assert.equal(b.drag(2), undefined);
  assert.equal((await a.reloadPrefs()).panelWidth, 620);
  await b.drag(40);
  assert.equal(b.displayedWidth, 480);
  assert.equal((await a.reloadPrefs()).panelWidth, 520);
});

test('double-click reset persists 380 even when the viewport can only display 350', async t => {
  const [a, b] = await openProjects(t);
  await a.resize(620);
  b.viewport(870);
  assert.equal(b.displayedWidth, 350);
  await b.resize(380);
  assert.equal(b.displayedWidth, 350);
  assert.equal((await a.reloadPrefs()).panelWidth, 380);
});

test('panel edits and a draft preserve the v2.8.2 preference key sets', async t => {
  const network = browser(t);
  const a = await openTab(network, 1, 'p1');
  await a.resize(540);
  await a.recompile(false);
  await a.saveDraft();
  const prefs = network.local.codexOverleafPrefs;
  assert.deepEqual(panelPrefs(prefs), { autoRecompile: false, panelWidth: 540 });
  assert.deepEqual(Object.keys(prefs).sort(), [
    'storageSchemaVersion', 'providerId', 'model', 'reasoningEffort', 'speedTier', 'mode', 'locale', 'theme',
    'requireReviewing', 'autoRecompile', 'loadCodexLocalSkills', 'loadCodexOverleafSkills', 'panelWidth',
    'activeSessionByProject', 'experimentalOtByProject', 'customInstructionsByProject', 'governanceRulesByProject',
    'selectedLocalSkillIdsByProject', 'codexOverleafSkillEnabled', 'codexLocalSkillEnabled', 'reviewingAvailabilityByProject'
  ].sort());
  const snapshot = network.local.codexOverleafGlobalPrefsV1;
  assert.deepEqual(Object.keys(snapshot).sort(), ['revision', 'schemaVersion', 'values']);
  assert.deepEqual(Object.keys(snapshot.values).sort(), [
    'theme', 'locale', 'preloadProjectContext', 'loadCodexLocalSkills', 'loadCodexOverleafSkills',
    'codexOverleafSkillEnabled', 'codexLocalSkillEnabled'
  ].sort());
  assert.deepEqual(Preferences.validateSnapshot(snapshot), snapshot);
});
