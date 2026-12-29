'use strict';
// v2.8.5 fix-e S6/E9: the one-time "Updated to vX" notice is claimed only when
// the user can see it (tab visible and panel open). A closed panel defers it
// until the panel opens, like the panel's other non-urgent notices. The claim
// is a read-check-write under a Web Lock, so two tabs of one origin never both
// show it, however their storage reads interleave.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async (rounds = 40) => { for (let index = 0; index < rounds; index++) await tick(); };
const LAST_SEEN = 'codex-overleaf-last-seen-version-v1';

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
function sharedStorage(initial) {
  const later = async () => { await tick(); await tick(); };
  return {
    data: { ...initial },
    async get(key) { const value = this.data[key]; await later(); return { [key]: value }; },
    async set(values) { await later(); Object.assign(this.data, values); }
  };
}

// navigator.locks of one origin: callbacks for one name run one at a time.
function originLocks() {
  let chain = Promise.resolve();
  const names = [];
  return { names, request(name, callback) {
    names.push(name);
    const run = chain.then(() => callback({ name }));
    chain = run.catch(() => {});
    return run;
  } };
}

const settledView = running => ({ showPanel: false, actions: {},
  state: { state: 'committed', currentVersion: running, latestVersion: running, lastCheckedAt: 1 } });

// One Overleaf tab's UpdateNotice, in its own context, with the panel open or closed.
function openTab({ storage, locks, panelOpen = true, view = null }) {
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
  context.currentView = view?.(running) || settledView(running);
  let notice = null, open = panelOpen;
  const panel = { prepend(node) { notice = node; }, querySelector: () => null };
  const UpdateNotice = context.CodexOverleafUpdateNotice;
  UpdateNotice.mount(panel, { getLocale: () => 'en', isPanelVisible: () => open });
  return {
    running,
    shown: () => Boolean(notice && !notice.hidden && notice.dataset.state === 'updated'),
    openPanel() { open = true; UpdateNotice.panelShown(); },
    closePanel() { open = false; }
  };
}

test('a closed panel defers "Updated to vX" without claiming it, and the notice shows once the user can see it', async () => {
  const storage = sharedStorage({ [LAST_SEEN]: '1.0.0' });
  const closed = openTab({ storage, panelOpen: false });
  await settle();
  assert.equal(closed.shown(), false);
  assert.equal(storage.data[LAST_SEEN], '1.0.0', 'nothing is consumed while the panel is closed');

  // Reloading with the panel open still shows the notice, exactly once.
  const reloaded = openTab({ storage, panelOpen: true });
  await settle();
  assert.equal(reloaded.shown(), true);
  assert.equal(storage.data[LAST_SEEN], reloaded.running);
  const again = openTab({ storage, panelOpen: true });
  await settle();
  assert.equal(again.shown(), false);

  // Opening the panel later shows a deferred notice in the same tab.
  const later = sharedStorage({ [LAST_SEEN]: '1.0.0' });
  const tab = openTab({ storage: later, panelOpen: false });
  await settle();
  assert.equal(tab.shown(), false);
  tab.openPanel();
  await settle();
  assert.equal(tab.shown(), true);
  assert.equal(later.data[LAST_SEEN], tab.running);
  // The panel closing and reopening neither hides an unread notice for good nor claims twice.
  tab.closePanel();
  tab.openPanel();
  await settle();
  assert.equal(tab.shown(), true);
});

test('two visible tabs of one origin show the notice once, whatever order their storage reads land in', async () => {
  const storage = sharedStorage({ [LAST_SEEN]: '1.0.0' });
  const locks = originLocks();
  const first = openTab({ storage, locks });
  const second = openTab({ storage, locks });
  await settle();
  assert.deepEqual([first.shown(), second.shown()].filter(Boolean), [true], JSON.stringify([first.shown(), second.shown()]));
  assert.equal(storage.data[LAST_SEEN], first.running);
  assert.ok(locks.names.length >= 1 && locks.names.every(name => name === 'codex-overleaf-last-seen-version-v1'));

  // A tab whose panel was closed loses to the tab that showed it, even after it opens.
  const shared = sharedStorage({ [LAST_SEEN]: '1.0.0' });
  const sharedLocks = originLocks();
  const hidden = openTab({ storage: shared, locks: sharedLocks, panelOpen: false });
  const visible = openTab({ storage: shared, locks: sharedLocks, panelOpen: true });
  await settle();
  assert.equal(visible.shown(), true);
  hidden.openPanel();
  await settle();
  assert.equal(hidden.shown(), false);
});

test('a first installation records the version silently and a downgrade shows nothing', async () => {
  const fresh = sharedStorage({});
  const idle = running => ({ showPanel: false, actions: {}, state: { state: 'idle', currentVersion: running, latestVersion: running } });
  const tab = openTab({ storage: fresh, locks: originLocks(), view: idle });
  await settle();
  // The coordinator's view does not record an update to this version: a first install.
  assert.equal(tab.shown(), false);
  assert.equal(fresh.data[LAST_SEEN], tab.running);
  const newer = sharedStorage({ [LAST_SEEN]: '999.0.0' });
  const downgraded = openTab({ storage: newer, locks: originLocks() });
  await settle();
  assert.equal(downgraded.shown(), false);
  assert.equal(newer.data[LAST_SEEN], downgraded.running);
});
