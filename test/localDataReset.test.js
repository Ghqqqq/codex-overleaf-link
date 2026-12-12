'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const I18n = require('../extension/src/shared/i18n');
const SessionState = require('../extension/src/shared/sessionState');
const StorageDb = require('../extension/src/shared/storageDb');
const SessionPersistence = require('../extension/src/content/sessionPersistence');
const {
  buildCodexHomeEnv,
  clearPluginCodexHistory,
  preparePluginCodexHome
} = require('../native-host/src/codexHome');
const {
  AUTH_SOURCE_MARKER,
  pathExists,
  removeMissingInheritedAuth
} = require('../native-host/src/codexInheritedAuth');
const { createNetwork, deferred } = require('./_helpers/sharedSessionServiceHarness');

function createTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-reset-test-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const homeDir = path.join(root, 'home');
  const userCodexHome = path.join(homeDir, '.codex');
  const userGeminiHome = path.join(homeDir, '.gemini');
  const overleafRoot = path.join(homeDir, '.codex-overleaf');
  const pluginCodexHome = path.join(overleafRoot, 'codex-home');
  const antigravityHome = path.join(overleafRoot, 'antigravity', 'gemini');
  fs.mkdirSync(homeDir, { recursive: true });
  const env = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    CODEX_HOME: userCodexHome,
    CODEX_OVERLEAF_USER_CODEX_HOME: userCodexHome,
    CODEX_OVERLEAF_CODEX_HOME: pluginCodexHome,
    CODEX_OVERLEAF_ANTIGRAVITY_HOME: antigravityHome,
    CODEX_OVERLEAF_MIRROR_ROOT: path.join(overleafRoot, 'projects'),
    CODEX_OVERLEAF_PROVIDER_STORE_DIR: overleafRoot,
    CODEX_OVERLEAF_DISABLE_SHELL_ENV: '1',
    CODEX_OVERLEAF_ENV_READY: '1',
    CODEX_OVERLEAF_CODEX_PATH: '/usr/bin/false'
  };
  return {
    root,
    homeDir,
    userCodexHome,
    userGeminiHome,
    overleafRoot,
    pluginCodexHome,
    antigravityHome,
    env
  };
}

function writeFixtureFile(targetPath, content = 'fixture') {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, 'utf8');
}

function lstatExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return false;
    }
    throw error;
  }
}

function loadBrowserModule(relPath, extraGlobals = {}) {
  const filename = path.join(__dirname, '..', relPath);
  const windowObj = extraGlobals.window || {};
  const sandbox = {
    window: windowObj,
    globalThis: windowObj,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    queueMicrotask,
    URL,
    ...extraGlobals
  };
  sandbox.window = windowObj;
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
  return windowObj;
}

class MiniElement {
  constructor(tag = 'div') {
    this.tag = tag;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.childNodes = this.children;
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.textContent = '';
    this.value = '';
    this.disabled = false;
    this.open = false;
    this.classList = {
      add: (...names) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        names.forEach(n => set.add(n));
        this.className = [...set].join(' ');
      }
    };
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, before) {
    child.parentElement = this;
    const index = this.children.indexOf(before);
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(item => item !== this);
    this.parentElement = null;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[key] = String(value);
    }
  }
  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  addEventListener(type, listener) {
    this.listeners[type] = listener;
  }
  contains(other) {
    if (other === this) return true;
    return this.children.some(child => child.contains?.(other));
  }
  querySelector(selector) {
    const matches = node => {
      if (selector.startsWith('[') && selector.endsWith(']')) {
        return Object.hasOwn(node.attributes, selector.slice(1, -1));
      }
      if (selector.startsWith('.')) {
        return node.className.split(/\s+/).includes(selector.slice(1));
      }
      return node.tag === selector;
    };
    for (const child of this.children) {
      if (matches(child)) return child;
      const nested = child.querySelector?.(selector);
      if (nested) return nested;
    }
    return null;
  }
  querySelectorAll() {
    return [];
  }
  set innerHTML(_value) {
    this.children = [];
    this.childNodes = this.children;
  }
  focus() {
    this.focused = true;
  }
  select() {}
}

test('scope:"all" removes plugin Codex and Antigravity history entries, keeps auth/config/secrets, and unlinks symlinks without touching external targets or reading file contents', t => {
  const fixture = createTempEnv(t);
  const {
    root,
    userCodexHome,
    userGeminiHome,
    overleafRoot,
    pluginCodexHome,
    antigravityHome,
    env
  } = fixture;

  // User-owned global homes (must never be touched).
  writeFixtureFile(path.join(userCodexHome, 'sessions', 'user-global.jsonl'), '{"id":"user-thread"}');
  writeFixtureFile(path.join(userCodexHome, 'skills', 'user-skill', 'SKILL.md'), '# User Skill');
  writeFixtureFile(path.join(userGeminiHome, 'antigravity-cli', 'conversations', 'standalone.pb'), 'standalone');

  // Plugin root files outside codex-home and antigravity/gemini (must be kept).
  writeFixtureFile(path.join(overleafRoot, 'providers.json'), '{"providers":[]}');
  writeFixtureFile(path.join(overleafRoot, 'provider-secrets.json'), '{"dummySecret":"test-only"}');
  writeFixtureFile(path.join(overleafRoot, 'writing-styles', 'style-1', 'SKILL.md'), '# Style');
  writeFixtureFile(path.join(overleafRoot, 'skills', 'plugin-skill', 'SKILL.md'), '# Skill');
  writeFixtureFile(path.join(overleafRoot, 'managed', 'marker.json'), '{"managed":true}');

  // Plugin Codex home: entries that MUST be removed.
  writeFixtureFile(path.join(pluginCodexHome, 'archived_sessions', '2026', 'archived.jsonl'), '{}');
  writeFixtureFile(path.join(pluginCodexHome, 'history', 'history.jsonl'), '{}');
  writeFixtureFile(path.join(pluginCodexHome, 'log', 'codex-tui.log'), 'log line');
  writeFixtureFile(path.join(pluginCodexHome, 'state_5.sqlite'), 'sqlite-bytes');
  writeFixtureFile(path.join(pluginCodexHome, 'state_5.sqlite-wal'), 'wal-bytes');
  writeFixtureFile(path.join(pluginCodexHome, 'state_5.sqlite-shm'), 'shm-bytes');
  writeFixtureFile(path.join(pluginCodexHome, 'runtime-homes', 'scope-a', '.codex-overleaf-scope.json'), '{"version":1}');
  fs.mkdirSync(path.join(pluginCodexHome, 'runtime-homes', 'scope-a', 'skills'), { recursive: true });

  // Symlinked history dir pointing outside the fixture + nested symlink in runtime-homes.
  const outsideTargetDir = path.join(root, 'outside-target');
  writeFixtureFile(path.join(outsideTargetDir, 'keep-me.txt'), 'outside-data');
  const outsideAgyDir = path.join(root, 'outside-agy-target');
  writeFixtureFile(path.join(outsideAgyDir, 'keep-agy.txt'), 'outside-agy-data');
  const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outsideTargetDir, path.join(pluginCodexHome, 'sessions'), symlinkType);
  fs.symlinkSync(
    path.join(userCodexHome, 'skills', 'user-skill'),
    path.join(pluginCodexHome, 'runtime-homes', 'scope-a', 'skills', 'user-skill'),
    symlinkType
  );

  // Plugin Codex home: entries that MUST be kept (including dummy secrets/providers if placed here).
  writeFixtureFile(path.join(pluginCodexHome, 'auth.json'), '{"dummy":"plugin-auth"}');
  writeFixtureFile(path.join(pluginCodexHome, 'config.toml'), 'model = "gpt-5"\n');
  writeFixtureFile(path.join(pluginCodexHome, 'installation_id'), 'codex-install-id');
  writeFixtureFile(path.join(pluginCodexHome, 'providers.json'), '{"providers":[]}');
  writeFixtureFile(path.join(pluginCodexHome, 'provider-secrets.json'), '{"dummySecret":"test-only"}');
  writeFixtureFile(path.join(pluginCodexHome, 'skills', 'linked-skill', 'SKILL.md'), '# Keep');

  // Plugin Antigravity dir: history entries to remove vs auth/config/runtime entries to keep.
  const agyCli = path.join(antigravityHome, 'antigravity-cli');
  fs.mkdirSync(agyCli, { recursive: true });
  fs.symlinkSync(outsideAgyDir, path.join(agyCli, 'conversations'), symlinkType);
  writeFixtureFile(path.join(agyCli, 'brain', 'conv-1', 'notes.md'), 'brain note');
  writeFixtureFile(path.join(agyCli, 'annotations', 'a1.json'), '{}');
  writeFixtureFile(path.join(agyCli, 'implicit', 'i1.json'), '{}');
  writeFixtureFile(path.join(agyCli, 'conversation_summaries.db'), 'db');
  writeFixtureFile(path.join(agyCli, 'conversation_summaries.db-wal'), 'db-wal');
  writeFixtureFile(path.join(agyCli, 'conversation_summaries.db-shm'), 'db-shm');
  writeFixtureFile(path.join(agyCli, 'jetbox_summaries_proto.pb'), 'pb');
  writeFixtureFile(path.join(agyCli, 'log', 'agy.log'), 'log');
  writeFixtureFile(path.join(agyCli, 'crashes', 'crash-1.dmp'), 'crash');

  // Entries under antigravity-cli/ that MUST be kept so sign-in and installation survive.
  writeFixtureFile(path.join(agyCli, 'bin', 'helper'), 'bin');
  writeFixtureFile(path.join(agyCli, 'builtin', 'skill.md'), 'builtin');
  writeFixtureFile(path.join(agyCli, 'cache', 'models.json'), '{}');
  writeFixtureFile(path.join(agyCli, 'installation_id'), 'agy-install-id');
  writeFixtureFile(path.join(agyCli, 'jetski_state.pbtxt'), 'signed_in: true\n');
  writeFixtureFile(path.join(agyCli, 'config', 'settings.json'), '{"oauth":true}');
  writeFixtureFile(path.join(agyCli, 'unlisted_keep.txt'), 'keep');

  // Verify no file contents are opened during deletion.
  let openedFiles = 0;
  const origReadFileSync = fs.readFileSync;
  const origOpenSync = fs.openSync;
  fs.readFileSync = (...args) => {
    openedFiles += 1;
    return origReadFileSync.apply(fs, args);
  };
  fs.openSync = (...args) => {
    openedFiles += 1;
    return origOpenSync.apply(fs, args);
  };
  let result;
  try {
    result = clearPluginCodexHistory({ scope: 'all' }, env);
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.openSync = origOpenSync;
  }

  assert.equal(openedFiles, 0, 'scope:"all" must never open file contents while deleting');
  assert.equal(result.scope, 'all');

  const expectedRemoved = [
    'sessions',
    'archived_sessions',
    'history',
    'log',
    'runtime-homes',
    'state_5.sqlite',
    'state_5.sqlite-shm',
    'state_5.sqlite-wal',
    'antigravity-cli/conversations',
    'antigravity-cli/brain',
    'antigravity-cli/annotations',
    'antigravity-cli/implicit',
    'antigravity-cli/jetbox_summaries_proto.pb',
    'antigravity-cli/log',
    'antigravity-cli/crashes',
    'antigravity-cli/conversation_summaries.db',
    'antigravity-cli/conversation_summaries.db-shm',
    'antigravity-cli/conversation_summaries.db-wal'
  ];
  assert.deepEqual([...result.removed].sort(), [...expectedRemoved].sort());

  // Removed targets no longer exist at all (even as broken links).
  for (const name of ['sessions', 'archived_sessions', 'history', 'log', 'runtime-homes', 'state_5.sqlite', 'state_5.sqlite-wal', 'state_5.sqlite-shm']) {
    assert.equal(lstatExists(path.join(pluginCodexHome, name)), false, `${name} should be removed`);
  }
  for (const name of ['conversations', 'brain', 'annotations', 'implicit', 'conversation_summaries.db', 'conversation_summaries.db-wal', 'conversation_summaries.db-shm', 'jetbox_summaries_proto.pb', 'log', 'crashes']) {
    assert.equal(lstatExists(path.join(agyCli, name)), false, `antigravity-cli/${name} should be removed`);
  }

  // Symlink targets outside the fixture and in user ~/.codex remain completely intact.
  assert.equal(fs.existsSync(path.join(outsideTargetDir, 'keep-me.txt')), true);
  assert.equal(fs.existsSync(path.join(outsideAgyDir, 'keep-agy.txt')), true);
  assert.equal(fs.existsSync(path.join(userCodexHome, 'skills', 'user-skill', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(userCodexHome, 'sessions', 'user-global.jsonl')), true);
  assert.equal(fs.existsSync(path.join(userGeminiHome, 'antigravity-cli', 'conversations', 'standalone.pb')), true);

  // Preserved plugin files remain intact.
  for (const preserved of [
    path.join(overleafRoot, 'providers.json'),
    path.join(overleafRoot, 'provider-secrets.json'),
    path.join(overleafRoot, 'writing-styles', 'style-1', 'SKILL.md'),
    path.join(overleafRoot, 'skills', 'plugin-skill', 'SKILL.md'),
    path.join(overleafRoot, 'managed', 'marker.json'),
    path.join(pluginCodexHome, 'auth.json'),
    path.join(pluginCodexHome, 'config.toml'),
    path.join(pluginCodexHome, 'installation_id'),
    path.join(pluginCodexHome, 'providers.json'),
    path.join(pluginCodexHome, 'provider-secrets.json'),
    path.join(pluginCodexHome, 'skills', 'linked-skill', 'SKILL.md'),
    path.join(agyCli, 'bin', 'helper'),
    path.join(agyCli, 'builtin', 'skill.md'),
    path.join(agyCli, 'cache', 'models.json'),
    path.join(agyCli, 'installation_id'),
    path.join(agyCli, 'jetski_state.pbtxt'),
    path.join(agyCli, 'config', 'settings.json'),
    path.join(agyCli, 'unlisted_keep.txt')
  ]) {
    assert.equal(fs.existsSync(preserved), true, `${preserved} must be kept`);
  }
});

test('codex.history.clearPlugin with scope:"all" refuses with history_clear_busy while any run is active and succeeds after completion', async t => {
  const fixture = createTempEnv(t);
  writeFixtureFile(path.join(fixture.pluginCodexHome, 'sessions', 'keep-during-run.jsonl'), '{"id":"thread-1"}');

  const filename = path.join(__dirname, '../native-host/src/taskRunnerRuntime.js');
  const nativeRequire = Module.createRequire(filename);
  const runEntered = deferred();
  const finishRun = deferred();
  const stubs = {
    './codexRuntimeIdentity': { buildCodexRuntimeEvent: () => null },
    './nativeEnvironment': { refreshCodexRuntimeEnv: env => env },
    './providerRuntime': {
      isProviderMethod: () => false,
      resolveRunProviderForRun: async () => ({
        modelId: 'gpt-5',
        reasoningEffort: 'medium',
        providerSelection: { providerId: 'builtin', providerRevision: 0 }
      })
    },
    './processStopBarrier': { isBlocked: () => false, getBlockedProjectCount: () => 0 },
    './nativeRunLifecycle': { register: () => ({ complete() {}, trackProcess() {} }) },
    './debugLog': { logDebug() {}, truncateText: value => value },
    './codexSessionRunner': {
      async runCodexSession(input) {
        runEntered.resolve();
        await finishRun.promise;
        input.signal.throwIfAborted();
        return { syncChanges: [] };
      }
    }
  };
  const context = {
    module: { exports: {} },
    AbortController,
    process: { env: fixture.env, platform: process.platform },
    require: name => stubs[name] || nativeRequire(name)
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  const { handleRequest } = context.module.exports;

  const activeRun = handleRequest({
    id: 'run-other-tab',
    method: 'codex.run',
    params: { projectId: 'other-project', operation: 'compact', threadId: 'thread-other' }
  }, fixture.env);

  try {
    await runEntered.promise;
    const refused = await handleRequest({
      id: 'clear-while-busy',
      method: 'codex.history.clearPlugin',
      params: { scope: 'all' }
    }, fixture.env);
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'history_clear_busy');
    assert.equal(fs.existsSync(path.join(fixture.pluginCodexHome, 'sessions', 'keep-during-run.jsonl')), true);
  } finally {
    finishRun.resolve();
    await activeRun;
  }

  const cleared = await handleRequest({
    id: 'clear-when-idle',
    method: 'codex.history.clearPlugin',
    params: { scope: 'all' }
  }, fixture.env);
  assert.equal(cleared.ok, true);
  assert.ok(cleared.result.removed.includes('sessions'));
  assert.equal(lstatExists(path.join(fixture.pluginCodexHome, 'sessions')), false);
});

test('agy: thread deletion returns skipped external_agent_history and UI surfaces show the Antigravity toast while Codex thread deletion stays unchanged', async t => {
  const fixture = createTempEnv(t);
  const { handleRequest } = require('../native-host/src/taskRunnerRuntime');

  writeFixtureFile(
    path.join(fixture.pluginCodexHome, 'sessions', '2026', 'rollout-1.jsonl'),
    '{"type":"session_meta","payload":{"id":"thread-codex-keep"}}\n'
  );
  writeFixtureFile(
    path.join(fixture.pluginCodexHome, 'sessions', '2026', 'rollout-2.jsonl'),
    '{"type":"session_meta","payload":{"id":"thread-codex-delete"}}\n'
  );

  const agyResponse = await handleRequest({
    id: 'del-agy',
    method: 'codex.history.clearPlugin',
    params: { sessionId: 'sess-agy', threadId: 'agy:session-xyz' }
  }, fixture.env);
  assert.equal(agyResponse.ok, true);
  assert.equal(agyResponse.result.skipped, true);
  assert.equal(agyResponse.result.reason, 'external_agent_history');
  assert.deepEqual(agyResponse.result.removed, []);

  const codexResponse = await handleRequest({
    id: 'del-codex',
    method: 'codex.history.clearPlugin',
    params: { sessionId: 'sess-codex', threadId: 'thread-codex-delete' }
  }, fixture.env);
  assert.equal(codexResponse.ok, true);
  assert.equal(codexResponse.result.skipped, undefined);
  assert.deepEqual(codexResponse.result.removed, ['sessions/2026/rollout-2.jsonl']);
  assert.equal(fs.existsSync(path.join(fixture.pluginCodexHome, 'sessions', '2026', 'rollout-1.jsonl')), true);

  // Verify SessionManager delete toast in EN and ZH for agy:, missing_thread_id, and Codex thread.
  const winSession = loadBrowserModule('extension/src/content/sessionManager.js', {
    document: { createElement: tag => new MiniElement(tag) }
  });
  for (const locale of ['en', 'zh']) {
    const toasts = [];
    let state = SessionState.normalizePanelState({
      activeSessionId: 's-agy',
      sessions: [
        { id: 's-agy', title: 'Agy chat', titleSource: 'manual', task: 'Hi', codexThreadId: 'agy:session-xyz', runs: [] },
        { id: 's-old', title: 'Old chat', titleSource: 'manual', task: 'Old', codexThreadId: '', runs: [] },
        { id: 's-cdx', title: 'Codex chat', titleSource: 'manual', task: 'Run', codexThreadId: 'thread-codex-keep', runs: [] }
      ]
    });
    const manager = winSession.CodexOverleafSessionManager.create({
      SessionPanel: { update() {}, getDisplayTitle: (_inst, s) => s.title },
      SessionState,
      SessionMenuView: { create: () => ({ applySessionLabel() {}, bindActiveSessionHeader() {}, closeSessionMenu() {} }) },
      PanelIcons: {},
      tr: (key, params) => I18n.t(locale, key, params),
      showPluginConfirm: async () => true,
      showPluginToast: text => toasts.push(text),
      sendBackgroundNative: payload => handleRequest({ id: 'req', ...payload }, fixture.env),
      saveState: async () => true,
      saveStateSoon: () => {},
      readPanelInputs: () => {},
      applyStateToPanel: () => {},
      getPanel: () => new MiniElement('section'),
      getState: () => state,
      setState: next => { state = next; },
      getSessionPanelInstance: () => ({}),
      formatSessionTime: () => ''
    });

    await manager.deleteSessionWithConfirm('s-agy');
    await manager.deleteSessionWithConfirm('s-old');
    await manager.deleteSessionWithConfirm('s-cdx');

    assert.equal(toasts[0], I18n.t(locale, 'deleteSessionExternalAgentHistoryToast'));
    assert.equal(toasts[1], I18n.t(locale, 'deleteSessionNoThreadToast'));
    assert.equal(toasts[2], I18n.t(locale, 'deleteSessionDoneToast'));
  }
  assert.equal(
    I18n.t('en', 'deleteSessionExternalAgentHistoryToast'),
    "This Antigravity conversation stays in Antigravity's local history on this computer. Clear local history removes it."
  );
  assert.match(I18n.t('zh', 'deleteSessionExternalAgentHistoryToast'), /Antigravity 对话仍保存在本机 Antigravity 的历史中/);
  assert.match(I18n.t('zh', 'deleteSessionExternalAgentHistoryToast'), /清理本地历史/);

  // Verify RecentProjects dashboard session delete also picks the Antigravity toast.
  const network = createNetwork();
  try {
    const scope = { accountScopeId: 'account-agy', projectId: '0123456789abcdef01234567' };
    const db = network.client(1, scope.accountScopeId).bridge.decorate(StorageDb);
    await db.putRecord('sessions', StorageDb.buildSessionRecord({
      id: 'dash-agy',
      ...scope,
      title: 'Dashboard Agy',
      titleSource: 'manual',
      task: 'Prompt',
      codexThreadId: 'agy:dash-1',
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-12T00:00:00Z',
      runs: []
    }));
    const panel = new MiniElement('section');
    const dashToasts = [];
    const winRecent = loadBrowserModule('extension/src/content/recentProjects.js', {
      window: {
        location: { pathname: '/project' },
        codexOverleafDeriveAccountScopeId: () => scope.accountScopeId
      },
      document: {
        visibilityState: 'visible',
        createElement: tag => new MiniElement(tag),
        querySelectorAll: () => []
      },
      chrome: {
        storage: {
          local: {
            get: async (_key, cb) => { cb?.({}); return {}; },
            set: async (_val, cb) => { cb?.(); }
          }
        }
      }
    });
    const recent = winRecent.CodexOverleafRecentProjects.create({
      tr: (key, params) => I18n.t('en', key, params),
      tx: en => en,
      getPanel: () => panel,
      getCachedAccountScopeId: () => scope.accountScopeId,
      showPluginConfirm: async () => true,
      showPluginToast: text => dashToasts.push(text),
      sendBackgroundNative: payload => handleRequest({ id: 'dash-del', ...payload }, fixture.env),
      PANEL_STATE_BASE_KEY: 'panel',
      PROJECT_EDITOR_RESERVED_IDS: new Set(),
      STATUS_BADGE_CLASS: { completed: 'completed', pending: 'pending' },
      ProjectSessionCleanup: { create: () => ({}) },
      SessionState,
      SessionPersistence: { ...SessionPersistence, loadTombstones: async () => ({}), addTombstones: async () => {} },
      StorageKeys: { getProjectStorageKey: () => 'legacy-panel' },
      StorageDb: db
    });
    await recent.renderRecentProjectsVariant();
    await panel.querySelector('[data-session-delete-dash]').listeners.click();
    // Allow async deleteDashboardSession handler to settle.
    for (let i = 0; i < 10 && !dashToasts.length; i += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(dashToasts, [I18n.t('en', 'deleteSessionExternalAgentHistoryToast')]);
  } finally {
    network.close();
  }
});

test('thread history clear removes only files owned by the selected thread', t => {
  const fixture = createTempEnv(t);
  const parentId = 'thread-parent';
  const childOneId = 'thread-child-one';
  const childTwoId = 'thread-child-two';
  const unrelatedId = 'thread-unrelated';
  const sessionMeta = (id, forkedFromId) => JSON.stringify({
    type: 'session_meta',
    payload: { id, ...(forkedFromId ? { forked_from_id: forkedFromId } : {}) }
  });
  const parentPath = path.join(fixture.pluginCodexHome, 'sessions', '2026', `rollout-2026-12-02-${parentId}.jsonl`);
  const archivedParentPath = path.join(fixture.pluginCodexHome, 'archived_sessions', '2026', 'parent-copy.jsonl');
  const childOnePath = path.join(fixture.pluginCodexHome, 'sessions', '2026', `rollout-2026-12-02-${childOneId}.jsonl`);
  const childTwoPath = path.join(fixture.pluginCodexHome, 'archived_sessions', '2026', 'child-two.jsonl');
  const unrelatedPath = path.join(fixture.pluginCodexHome, 'history', 'mixed-history.jsonl');
  writeFixtureFile(parentPath, `${sessionMeta(parentId)}\n{"type":"message","text":"parent turn"}\n`);
  writeFixtureFile(archivedParentPath, `${sessionMeta(parentId)}\n{"type":"message","text":"archived parent"}\n`);
  writeFixtureFile(childOnePath, `${sessionMeta(childOneId, parentId)}\n{"type":"message","text":"copied parent ${parentId}"}\n`);
  writeFixtureFile(childTwoPath, `${sessionMeta(childTwoId, parentId)}\n{"type":"message","text":"copied parent ${parentId}"}\n`);
  writeFixtureFile(unrelatedPath, `${sessionMeta(unrelatedId)}\n{"type":"message","text":"mention ${parentId}"}\n`);

  const preserved = new Map([
    [childOnePath, fs.readFileSync(childOnePath)],
    [childTwoPath, fs.readFileSync(childTwoPath)],
    [unrelatedPath, fs.readFileSync(unrelatedPath)]
  ]);
  const parentResult = clearPluginCodexHistory({ threadId: parentId }, fixture.env);
  assert.deepEqual(parentResult.removed.sort(), [
    'archived_sessions/2026/parent-copy.jsonl',
    'sessions/2026/rollout-2026-12-02-thread-parent.jsonl'
  ]);
  for (const [filePath, content] of preserved) {
    assert.deepEqual(fs.readFileSync(filePath), content, `${filePath} should remain byte-identical`);
  }

  const childResult = clearPluginCodexHistory({ threadId: childOneId }, fixture.env);
  assert.deepEqual(childResult.removed, ['sessions/2026/rollout-2026-12-02-thread-child-one.jsonl']);
  assert.deepEqual(fs.readFileSync(childTwoPath), preserved.get(childTwoPath));
  assert.deepEqual(fs.readFileSync(unrelatedPath), preserved.get(unrelatedPath));
});

test('thread history clear removes a large owned rollout by reading only its first line', t => {
  const fixture = createTempEnv(t);
  const threadId = 'thread-large';
  const largePath = path.join(fixture.pluginCodexHome, 'history', 'large-parent.jsonl');
  const oversizedNoNewlinePath = path.join(fixture.pluginCodexHome, 'history', 'oversized-no-newline.jsonl');
  const matchingFilenamePath = path.join(
    fixture.pluginCodexHome,
    'sessions',
    '2026',
    `rollout-2026-12-02-${threadId}.jsonl`
  );
  const longFirstLine = JSON.stringify({
    type: 'session_meta',
    payload: { id: threadId, pad: 'p'.repeat(128 * 1024) }
  });
  assert.ok(Buffer.byteLength(longFirstLine, 'utf8') > 64 * 1024);
  assert.ok(Buffer.byteLength(longFirstLine, 'utf8') < 1024 * 1024);
  writeFixtureFile(largePath, `${longFirstLine}\n${'x'.repeat(5 * 1024 * 1024)}`);
  const oversizedMeta = JSON.stringify({
    type: 'session_meta',
    payload: { id: threadId, pad: 'x'.repeat(1024 * 1024) }
  });
  assert.ok(Buffer.byteLength(oversizedMeta, 'utf8') > 1024 * 1024);
  writeFixtureFile(oversizedNoNewlinePath, oversizedMeta);
  writeFixtureFile(matchingFilenamePath, 'x'.repeat(1024 * 1024));
  assert.ok(fs.statSync(largePath).size > 5 * 1024 * 1024);
  const result = clearPluginCodexHistory({ threadId }, fixture.env);
  assert.deepEqual(result.removed.sort(), [
    'history/large-parent.jsonl',
    `sessions/2026/rollout-2026-12-02-${threadId}.jsonl`
  ]);
  assert.equal(fs.existsSync(largePath), false);
  assert.equal(fs.existsSync(oversizedNoNewlinePath), true);
  assert.equal(fs.existsSync(matchingFilenamePath), false);
});

test('thread history clear matches rollout filenames by exact thread id rather than suffix', t => {
  const fixture = createTempEnv(t);
  const fullUuid = '0199a1b2-c3d4-7e5f-8000-1234567890ab';
  const tailThreadId = '8000-1234567890ab';
  const fullUuidTimestampPath = path.join(
    fixture.pluginCodexHome,
    'sessions',
    '2026',
    `rollout-2026-12-02T10-11-12-${fullUuid}.jsonl`
  );
  const fullUuidDateOnlyPath = path.join(
    fixture.pluginCodexHome,
    'sessions',
    '2026',
    `rollout-2026-12-02-${fullUuid}.jsonl`
  );
  const tailTimestampPath = path.join(
    fixture.pluginCodexHome,
    'sessions',
    '2026',
    `rollout-2026-12-02T10-11-12-${tailThreadId}.jsonl`
  );
  const nonTimestampSuffixPath = path.join(
    fixture.pluginCodexHome,
    'sessions',
    '2026',
    `rollout-custom-${tailThreadId}.jsonl`
  );
  const unparsedMetaPath = path.join(
    fixture.pluginCodexHome,
    'sessions',
    '2026',
    'rollout-unparsed-meta.jsonl'
  );

  writeFixtureFile(
    fullUuidTimestampPath,
    `${JSON.stringify({ type: 'session_meta', payload: { id: fullUuid } })}\n{"type":"message","text":"keep"}\n`
  );
  writeFixtureFile(fullUuidDateOnlyPath, 'x'.repeat(1024 * 1024));
  writeFixtureFile(tailTimestampPath, 'x'.repeat(1024 * 1024));
  writeFixtureFile(
    nonTimestampSuffixPath,
    `${JSON.stringify({ type: 'session_meta', payload: { id: 'other-thread' } })}\n`
  );
  writeFixtureFile(
    unparsedMetaPath,
    `${JSON.stringify({ type: 'session_meta', payload: { id: tailThreadId } })}\n`
  );

  const preservedBeforeFullClear = new Map([
    [fullUuidTimestampPath, fs.readFileSync(fullUuidTimestampPath)],
    [fullUuidDateOnlyPath, fs.readFileSync(fullUuidDateOnlyPath)],
    [nonTimestampSuffixPath, fs.readFileSync(nonTimestampSuffixPath)]
  ]);

  const tailResult = clearPluginCodexHistory({ threadId: tailThreadId }, fixture.env);
  assert.deepEqual(tailResult.removed.sort(), [
    `sessions/2026/rollout-2026-12-02T10-11-12-${tailThreadId}.jsonl`,
    'sessions/2026/rollout-unparsed-meta.jsonl'
  ]);
  assert.equal(fs.existsSync(tailTimestampPath), false);
  assert.equal(fs.existsSync(unparsedMetaPath), false);
  for (const [filePath, content] of preservedBeforeFullClear) {
    assert.deepEqual(fs.readFileSync(filePath), content, `${filePath} must not be deleted by a tail threadId`);
  }

  const fullResult = clearPluginCodexHistory({ threadId: fullUuid }, fixture.env);
  assert.deepEqual(fullResult.removed.sort(), [
    `sessions/2026/rollout-2026-12-02-${fullUuid}.jsonl`,
    `sessions/2026/rollout-2026-12-02T10-11-12-${fullUuid}.jsonl`
  ]);
  assert.equal(fs.existsSync(fullUuidTimestampPath), false);
  assert.equal(fs.existsSync(fullUuidDateOnlyPath), false);
  assert.deepEqual(fs.readFileSync(nonTimestampSuffixPath), preservedBeforeFullClear.get(nonTimestampSuffixPath));
});

test('transient stat errors (EACCES/EPERM/EBUSY) preserve inherited auth while genuine ENOENT removes it', t => {
  const fixture = createTempEnv(t);
  const { userCodexHome, pluginCodexHome, env } = fixture;
  const sourceAuth = path.join(userCodexHome, 'auth.json');
  const pluginAuth = path.join(pluginCodexHome, 'auth.json');
  const pluginMarker = path.join(pluginCodexHome, AUTH_SOURCE_MARKER);

  writeFixtureFile(sourceAuth, '{"dummyToken":"fixture-only"}');
  preparePluginCodexHome(env);
  const scopedEnv = buildCodexHomeEnv(env, { isolateRuntimeHome: true });
  const scopedAuth = path.join(scopedEnv.CODEX_HOME, 'auth.json');

  assert.equal(fs.existsSync(pluginAuth), true);
  assert.equal(fs.existsSync(pluginMarker), true);
  assert.equal(fs.existsSync(scopedAuth), true);

  // 1. Stubbed fs.statSync throwing EACCES, EPERM, and EBUSY on sourceAuth.
  const origStatSync = fs.statSync;
  for (const code of ['EACCES', 'EPERM', 'EBUSY']) {
    fs.statSync = (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(sourceAuth)) {
        const err = new Error(`Simulated ${code}`);
        err.code = code;
        throw err;
      }
      return origStatSync.call(fs, target, ...rest);
    };
    try {
      assert.equal(pathExists(sourceAuth), true, `${code} must not count as missing`);
      removeMissingInheritedAuth(sourceAuth, pluginAuth);
      preparePluginCodexHome(env);
      buildCodexHomeEnv(env, { isolateRuntimeHome: true });
    } finally {
      fs.statSync = origStatSync;
    }
    assert.equal(fs.existsSync(pluginAuth), true, `${code} must preserve plugin auth.json`);
    assert.equal(fs.existsSync(pluginMarker), true, `${code} must preserve auth provenance marker`);
    assert.equal(fs.existsSync(scopedAuth), true, `${code} must preserve scoped runtime auth.json`);
  }

  // 2. Real chmod'ed temp directory on POSIX when not running as root.
  if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
    fs.chmodSync(userCodexHome, 0o000);
    try {
      assert.equal(pathExists(sourceAuth), true);
      removeMissingInheritedAuth(sourceAuth, pluginAuth);
      preparePluginCodexHome(env);
    } finally {
      fs.chmodSync(userCodexHome, 0o700);
    }
    assert.equal(fs.existsSync(pluginAuth), true, 'chmod 000 on userCodexHome must preserve plugin auth.json');
    assert.equal(fs.existsSync(pluginMarker), true, 'chmod 000 on userCodexHome must preserve provenance marker');
  }

  // 3. Genuine ENOENT removes inherited auth as expected.
  fs.unlinkSync(sourceAuth);
  assert.equal(pathExists(sourceAuth), false);
  preparePluginCodexHome(env);
  assert.equal(fs.existsSync(pluginAuth), false, 'genuine ENOENT removes inherited copy');
  assert.equal(fs.existsSync(pluginMarker), false);
});

test('PanelMaintenance.clearAllHistoryWithConfirm calls native clear-all first and handles success, busy refusal, error, and unreachable/unknown-method fallback', async () => {
  const win = loadBrowserModule('extension/src/content/panelMaintenance.js');

  function createHarness({ locale = 'en', sendBackgroundNative, preflightClearAllStores = async () => {}, clearAllStores } = {}) {
    const events = [];
    const toasts = [];
    const confirms = [];
    const taskInput = new MiniElement('textarea');
    taskInput.setAttribute('data-task', '');
    const panel = new MiniElement('section');
    panel.appendChild(taskInput);
    let state = SessionState.normalizePanelState({
      activeSessionId: 'existing-session',
      sessions: [{
        id: 'existing-session',
        title: 'Existing work',
        titleSource: 'manual',
        task: 'Draft text',
        codexThreadId: 'thread-1',
        runs: [{ id: 'r1', task: 'Prior task', status: 'completed' }]
      }]
    });
    const maintenance = win.CodexOverleafPanelMaintenance.create({
      tx: (en, zh) => (locale === 'zh' ? zh : en),
      showPluginToast: (text, options) => toasts.push({ text, options }),
      showPluginConfirm: async options => {
        confirms.push(options);
        return true;
      },
      sendBackgroundNative,
      callPageBridge: async () => ({}),
      getCurrentProjectId: () => '0123456789abcdef01234567',
      getAccountScopeId: () => 'acct-1',
      sanitizeText: text => text,
      ChangeHistoryView: {
        create: () => ({
          load: async () => { events.push('history.load'); },
          filter: () => {},
          invalidate: () => { events.push('history.invalidate'); }
        })
      },
      StorageDb: {
        preflightClearAllStores,
        clearAllStores: clearAllStores || (async () => {
          events.push('idb.clearAllStores');
        })
      },
      resetProjectNameCache: async () => {
        events.push('cache.resetProjectNames');
      },
      clearHistoryComposer: () => {
        events.push('composer.clear');
      },
      saveState: async opts => {
        events.push(`state.save:${Boolean(opts?.requireDurable)}`);
        return true;
      },
      saveStateSoon: () => {},
      autosizeTaskTextarea: () => {},
      syncComposerSendAvailability: () => {},
      applyStateToPanel: () => { events.push('panel.apply'); },
      normalizePanelState: SessionState.normalizePanelState,
      openCustomInstructionsSettings: () => {},
      onHistoryRowJump: () => {},
      getPanel: () => panel,
      getState: () => state,
      setState: next => { state = next; },
      getCurrentRunView: () => null,
      getSettingsPanelInstance: () => null,
      prepareRetryReplacement: () => {}
    });
    return { maintenance, events, toasts, confirms, getState: () => state };
  }

  // 1. Success path (EN) + confirm copy check (EN & ZH).
  const successHarness = createHarness({
    locale: 'en',
    sendBackgroundNative: async payload => {
      successHarness.events.push(`native:${payload.method}:${payload.params?.scope}`);
      return { ok: true, result: { removed: ['sessions'], scope: 'all' } };
    }
  });
  await successHarness.maintenance.clearAllHistoryWithConfirm();
  assert.equal(successHarness.confirms.length, 1);
  assert.match(successHarness.confirms[0].message, /conversations, run and change records, undo data, recent projects/i);
  assert.match(successHarness.confirms[0].message, /Codex and Antigravity session history/i);
  assert.match(successHarness.confirms[0].message, /Sign-in, keys, project settings, rules, and writing styles are kept/i);
  assert.deepEqual(successHarness.events.slice(0, 2), [
    'native:codex.history.clearPlugin:all',
    'idb.clearAllStores'
  ]);
  assert.equal(successHarness.getState().sessions.length, 1);
  assert.equal(successHarness.getState().sessions[0].id !== 'existing-session', true);
  assert.equal(successHarness.toasts.at(-1).text, 'Local history cleared. Overleaf files are unchanged.');

  const zhHarness = createHarness({
    locale: 'zh',
    sendBackgroundNative: async () => ({ ok: true, result: { removed: [], scope: 'all' } })
  });
  await zhHarness.maintenance.clearAllHistoryWithConfirm();
  assert.match(zhHarness.confirms[0].message, /对话、运行与修改记录、撤销数据、最近项目/);
  assert.match(zhHarness.confirms[0].message, /Codex 与 Antigravity 会话历史/);
  assert.match(zhHarness.confirms[0].message, /登录状态、密钥、项目设置、规则与写作风格均会保留/);

  // 2. Busy refusal: does NOT clear IndexedDB.
  const busyHarness = createHarness({
    sendBackgroundNative: async payload => {
      busyHarness.events.push(`native:${payload.method}`);
      return { ok: false, error: { code: 'history_clear_busy', message: 'Cannot clear local history while a task is running.' } };
    }
  });
  await busyHarness.maintenance.clearAllHistoryWithConfirm();
  assert.deepEqual(busyHarness.events, ['native:codex.history.clearPlugin']);
  assert.equal(busyHarness.getState().activeSessionId, 'existing-session');
  assert.match(busyHarness.toasts.at(-1).text, /running/i);

  // 3. Native filesystem/execution error: does NOT clear IndexedDB.
  const errorHarness = createHarness({
    sendBackgroundNative: async payload => {
      errorHarness.events.push(`native:${payload.method}`);
      return { ok: false, error: { code: 'codex_history_clear_failed', message: 'EACCES: permission denied' } };
    }
  });
  await errorHarness.maintenance.clearAllHistoryWithConfirm();
  assert.deepEqual(errorHarness.events, ['native:codex.history.clearPlugin']);
  assert.equal(errorHarness.getState().activeSessionId, 'existing-session');
  assert.match(errorHarness.toasts.at(-1).text, /Could not clear local history: EACCES: permission denied/);

  for (const stage of ['preflightClearAllStores', 'clearAllStores']) {
    const refused = createHarness({
      [stage]: async () => { throw Object.assign(new Error('Peer run'), { code: 'history_clear_busy' }); },
      sendBackgroundNative: async () => { refused.events.push('native'); return { ok: true }; }
    });
    await refused.maintenance.clearAllHistoryWithConfirm();
    assert.deepEqual(refused.events, stage === 'preflightClearAllStores' ? [] : ['native']);
    assert.equal(refused.getState().activeSessionId, 'existing-session');
    assert.equal(refused.toasts.at(-1).options.status, 'warning');
    if (stage === 'clearAllStores') assert.match(refused.toasts.at(-1).text, /agent history.*cleared.*browser history/i);
  }

  // 4. Unreachable / disconnected / unknown-method (older host): STILL clears IndexedDB and warns local agent history was not cleared.
  for (const simulatedFailure of [
    () => ({ ok: false, error: { code: 'native_connection_failed', message: 'Specified native messaging host not found.' } }),
    () => ({ ok: false, error: { code: 'native_update_required', status: 'native_missing', message: 'Native host is not connected.' } }),
    () => ({ ok: false, error: { code: 'method_not_found', message: 'Unknown method: codex.history.clearPlugin' } }),
    () => { throw new Error('Could not establish connection. Receiving end does not exist.'); }
  ]) {
    const fallbackHarness = createHarness({
      sendBackgroundNative: async payload => {
        fallbackHarness.events.push(`native:${payload.method}`);
        return simulatedFailure();
      }
    });
    await fallbackHarness.maintenance.clearAllHistoryWithConfirm();
    assert.deepEqual(fallbackHarness.events.slice(0, 2), [
      'native:codex.history.clearPlugin',
      'idb.clearAllStores'
    ]);
    assert.equal(fallbackHarness.getState().sessions[0].id !== 'existing-session', true);
    assert.match(fallbackHarness.toasts.at(-1).text, /agent history on this computer was not cleared/i);
  }
});
