'use strict';
// v2.8.5 fix-k, item 5: the one-time "Updated to vX" notice.
// Probe 1: a tab with a closed panel recorded a legacy update silently before
// a visible tab loaded. The stored version already equals the running one,
// but no tab has claimed it, so the visible tab can still claim it once the
// coordinator proves the update (same visible + panel-open rules).
// Probe 2: the panel closed while the claim was being written. The notice is
// this tab's, never shown in the hidden panel, and appears when it reopens.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async (rounds = 40) => { for (let index = 0; index < rounds; index++) await tick(); };
const LAST_SEEN = 'codex-overleaf-last-seen-version-v1';
const CLAIM = 'codex-overleaf-last-seen-claim-v1';

function element(tag) {
  return {
    tag, dataset: {}, style: {}, attributes: {}, children: [], listeners: {}, hidden: false, textContent: '', className: '',
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name]; },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    remove() {}, focus() {}, closest() { return this; }, querySelector: () => null,
    get firstElementChild() { return this.children[0]; }
  };
}

// chrome.storage.local shared by every tab; each call answers a few turns later.
// onSet runs when a write is sent, before it lands.
function sharedStorage(initial = {}, onSet = () => {}) {
  const later = async () => { await tick(); await tick(); };
  return {
    data: { ...initial },
    async get(key) { const value = this.data[key]; await later(); return { [key]: value }; },
    async set(values) { onSet(values); await later(); Object.assign(this.data, values); }
  };
}

// navigator.locks of one origin: callbacks for one name run one at a time.
function originLocks() {
  let chain = Promise.resolve();
  return { request(name, callback) { const run = chain.then(() => callback({ name })); chain = run.catch(() => {}); return run; } };
}

const view = (running, state) => ({ showPanel: false, actions: {},
  state: { state: 'committed', currentVersion: running, latestVersion: running, ...state } });

// One Overleaf tab whose first coordinator view is committed but still recovering.
function openTab({ storage, locks, panelOpen }) {
  const context = {
    document: { createElement: element, documentElement: { lang: 'en' }, activeElement: null, visibilityState: 'visible',
      addEventListener() {}, removeEventListener() {} },
    setTimeout: () => 0, clearTimeout() {}, navigator: locks ? { locks } : {},
    chrome: {
      storage: { local: storage },
      runtime: { id: 'abcdefghijklmnopabcdefghijklmnop', getManifest: () => ({ version: '0.0.1' }),
        onMessage: { addListener: listener => { context.broadcast = listener; } },
        sendMessage: async () => ({ ok: true, result: context.currentView }) }
    }
  };
  context.window = context;
  for (const name of ['content/moduleRegistryKernel', 'shared/managedUpdateProjection', 'shared/compatibility', 'content/updateNotice']) {
    vm.runInNewContext(read(`extension/src/${name}.js`), context);
  }
  const running = context.CodexOverleafCompatibility.BUILD_TARGET_VERSION;
  context.currentView = view(running, { recoveryPending: true, lastCheckedAt: 1 });
  let notice = null, open = panelOpen;
  const panel = { prepend(node) { notice = node; }, querySelector: () => null };
  const UpdateNotice = context.CodexOverleafUpdateNotice;
  UpdateNotice.mount(panel, { getLocale: () => 'en', isPanelVisible: () => open });
  return {
    running,
    shown: () => Boolean(notice && !notice.hidden && notice.dataset.state === 'updated'),
    prove() {
      context.currentView = view(running, { lastCheckedAt: 2 });
      context.broadcast({ type: 'codex-overleaf/consent-update-state', view: context.currentView });
    },
    openPanel() { open = true; UpdateNotice.panelShown(); },
    closePanel() { open = false; }
  };
}

test('a visible tab opened after a closed tab recorded the update silently still shows the proven notice', async () => {
  const storage = sharedStorage();
  const locks = originLocks();
  const closed = openTab({ storage, locks, panelOpen: false });
  await settle();
  assert.equal(storage.data[LAST_SEEN], closed.running, 'the closed tab recorded the version silently');
  assert.equal(storage.data[CLAIM], undefined, 'and claimed nothing');

  const visible = openTab({ storage, locks, panelOpen: true });
  await settle();
  assert.equal(visible.shown(), false, 'nothing proves the update yet');

  closed.prove();
  visible.prove();
  await settle();
  assert.equal(visible.shown(), true, 'the visible tab claims and shows the notice');
  assert.equal(closed.shown(), false, 'the closed panel shows nothing');
  assert.equal(storage.data[CLAIM]?.version, visible.running);

  // Claimed once: opening the other panel later does not show it again.
  closed.openPanel();
  await settle();
  assert.equal(closed.shown(), false);
});

test('a visible tab that loads after a silent record, with the panel closed, still waits for its panel', async () => {
  const storage = sharedStorage();
  const locks = originLocks();
  openTab({ storage, locks, panelOpen: false });
  await settle();
  const later = openTab({ storage, locks, panelOpen: false });
  await settle();
  later.prove();
  await settle();
  assert.equal(later.shown(), false);
  assert.equal(storage.data[CLAIM], undefined, 'no claim while the panel is closed');
  later.openPanel();
  await settle();
  assert.equal(later.shown(), true);
  assert.equal(storage.data[CLAIM]?.version, later.running);
});

test('a panel closed while the claim was being written keeps the notice pending and shows it when it reopens', async () => {
  let tab;
  const storage = sharedStorage({}, values => { if (values[CLAIM]) tab.closePanel(); });
  tab = openTab({ storage, locks: originLocks(), panelOpen: true });
  await settle();
  tab.prove();
  await settle();
  assert.equal(storage.data[CLAIM]?.version, tab.running, 'the claim was written while the panel was open');
  assert.equal(tab.shown(), false, 'never shown inside the hidden panel');

  tab.openPanel();
  await settle();
  assert.equal(tab.shown(), true, 'the claimed notice shows when the panel opens');
});
