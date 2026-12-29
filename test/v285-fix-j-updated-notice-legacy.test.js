'use strict';
// v2.8.5 fix-j, item 3: updating from a release that never stored the last-seen
// version. The coordinator's first view may not prove the update yet (here it
// is committed with recoveryPending), so the version is recorded silently. That
// silent record must not consume the "Updated to vX" notice: when a later view
// proves the update, the notice is still claimed only while the tab is visible
// and the panel is open, under the same Web Lock claim, and by one tab only.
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
function sharedStorage(initial = {}) {
  const later = async () => { await tick(); await tick(); };
  return {
    data: { ...initial },
    async get(key) { const value = this.data[key]; await later(); return { [key]: value }; },
    async set(values) { await later(); Object.assign(this.data, values); }
  };
}

// navigator.locks of one origin: callbacks for one name run one at a time.
// `hold()` keeps the lock busy until the returned release is called.
function originLocks() {
  let chain = Promise.resolve();
  return {
    request(name, callback) {
      const run = chain.then(() => callback({ name }));
      chain = run.catch(() => {});
      return run;
    },
    hold() {
      let release;
      const held = new Promise(resolve => { release = resolve; });
      chain = chain.then(() => held);
      return release;
    }
  };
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
    // The coordinator's later view proves the update to this version.
    prove() {
      context.currentView = view(running, { lastCheckedAt: 2 });
      context.broadcast({ type: 'codex-overleaf/consent-update-state', view: context.currentView });
    },
    openPanel() { open = true; UpdateNotice.panelShown(); },
    closePanel() { open = false; }
  };
}

test('a later proof does not show "Updated to vX" in a closed panel; opening the panel shows it once', async () => {
  const storage = sharedStorage();
  const tab = openTab({ storage, locks: originLocks(), panelOpen: false });
  await settle();
  assert.equal(tab.shown(), false);
  assert.equal(storage.data[LAST_SEEN], tab.running, 'the unproven first view records the version silently');
  assert.equal(storage.data[CLAIM], undefined, 'a silent record claims no notice');

  tab.prove();
  await settle();
  assert.equal(tab.shown(), false, 'never claimed or shown while the panel is closed');
  assert.equal(storage.data[CLAIM], undefined);

  tab.openPanel();
  await settle();
  assert.equal(tab.shown(), true, 'the silent record did not consume the notice');
  assert.equal(storage.data[CLAIM]?.version, tab.running);
  assert.equal(storage.data[LAST_SEEN], tab.running);

  // A tab opened later finds the version recorded and the notice claimed.
  const later = openTab({ storage, locks: originLocks(), panelOpen: true });
  await settle();
  later.prove();
  await settle();
  assert.equal(later.shown(), false);

  // With the panel open, the proof shows the notice right away.
  const fresh = sharedStorage();
  const open = openTab({ storage: fresh, locks: originLocks(), panelOpen: true });
  await settle();
  assert.equal(open.shown(), false, 'recovery is still pending');
  open.prove();
  await settle();
  assert.equal(open.shown(), true);
  assert.equal(fresh.data[CLAIM]?.version, open.running);
});

test('two tabs of one origin that both recorded silently show the proven notice once, only where it is visible', async () => {
  const storage = sharedStorage();
  const locks = originLocks();
  const first = openTab({ storage, locks, panelOpen: true });
  const second = openTab({ storage, locks, panelOpen: true });
  await settle();
  first.prove();
  second.prove();
  await settle();
  assert.deepEqual([first.shown(), second.shown()].filter(Boolean), [true],
    JSON.stringify([first.shown(), second.shown()]));

  // A closed panel loses to the visible tab, even after it opens.
  const shared = sharedStorage();
  const sharedLocks = originLocks();
  const closed = openTab({ storage: shared, locks: sharedLocks, panelOpen: false });
  const visible = openTab({ storage: shared, locks: sharedLocks, panelOpen: true });
  await settle();
  closed.prove();
  visible.prove();
  await settle();
  assert.equal(visible.shown(), true);
  assert.equal(closed.shown(), false);
  closed.openPanel();
  await settle();
  assert.equal(closed.shown(), false);
});

test('visibility is checked again under the lock: a panel closed while the claim waited claims nothing', async () => {
  const storage = sharedStorage();
  const locks = originLocks();
  const tab = openTab({ storage, locks, panelOpen: true });
  await settle();
  const release = locks.hold();
  tab.prove();
  await settle();
  tab.closePanel();
  release();
  await settle();
  assert.equal(tab.shown(), false);
  assert.equal(storage.data[CLAIM], undefined, 'nothing is claimed for a panel the user closed');
  tab.openPanel();
  await settle();
  assert.equal(tab.shown(), true, 'the notice still shows once the user can see it');
});
