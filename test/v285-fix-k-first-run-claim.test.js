'use strict';

// v2.8.5 fix-k, item 6: two fresh Overleaf tabs that load at the same time
// and share the profile's extension storage open the first-run setup prompt
// once between them. Same-origin tabs serialize the claim with Web Locks;
// tabs without a shared lock fall back to a claim token re-read in
// chrome.storage.local, the pattern the "Updated to vX" notice uses.
const test = require('node:test');
const assert = require('node:assert/strict');
const NativeCompatibilityController = require('../extension/src/content/nativeCompatibilityController');
const { createDom } = require('./_helpers/v285SessionDom');

const tick = () => new Promise(resolve => setImmediate(resolve));

// chrome.storage.local shared by every tab: each call takes effect a few turns
// after it is sent, so a read sees every write sent before it.
function extensionStorage(values = {}) {
  const later = async () => { await tick(); await tick(); };
  return { values,
    async get(keys) { await later(); return Object.fromEntries([].concat(keys).filter(key => key in values).map(key => [key, values[key]])); },
    async set(items) { await later(); Object.assign(values, items); } };
}
function pageStorage(values = new Map()) {
  return { values, getItem: key => (values.has(key) ? values.get(key) : null), setItem: (key, value) => values.set(key, String(value)) };
}
// navigator.locks of one origin: callbacks for one name run one at a time.
function originLocks() {
  let chain = Promise.resolve();
  return { request(name, callback) { const run = chain.then(() => callback({ name })); chain = run.catch(() => {}); return run; } };
}

// A fresh page whose Native host was never installed.
function page({ chromeStorage, localStorage = pageStorage(), locks }) {
  const dom = createDom();
  const panel = new dom.FakeElement('aside');
  panel.classList.add('is-open');
  dom.root.append(panel);
  const compatibility = { status: 'native_missing', classification: 'incompatible', native: {} };
  const controller = NativeCompatibilityController.create({
    compatibility: { evaluateNativeCompatibility: () => compatibility, isNativeMethodAllowed: () => false, buildBridgePingParams: () => ({}) },
    nativeChannel: { sendBackgroundNative: async () => ({ ok: true }), sendNative: async () => ({ ok: true }) },
    gatedMethods: new Set(['codex.models']),
    getExtensionCompatibilityMetadata: () => ({ version: '2.8.5' }),
    fallbackNativeCompatibility: () => compatibility,
    getNativeCompatibilityClassification: value => value.classification,
    getCurrentRunView: () => null, showPluginToast() {}, getPanel: () => panel, ensurePanelOpen() {},
    getPanelRendererInstance: () => ({ headerEl: {} }), setBadge() {}, setDiagnosticsHealth() {},
    localStorage, chromeApi: { storage: { local: chromeStorage } }, document: dom.document,
    navigator: { clipboard: { writeText: async () => {} }, ...(locks ? { locks } : {}) },
    setTimeout: () => 0, tr: key => key, tx: english => english
  });
  return { controller, dialog: () => panel.querySelector('[data-native-update-guidance]') };
}

async function loadTogether(options) {
  const profile = extensionStorage();
  const tabs = [page({ chromeStorage: profile, ...options() }), page({ chromeStorage: profile, ...options() })];
  await Promise.all(tabs.map(tab => tab.controller.sendBackgroundNative({ method: 'codex.models' })));
  return { profile, opened: tabs.filter(tab => tab.dialog()).length };
}

test('two fresh tabs of one origin open the first-run prompt once', async () => {
  const locks = originLocks();
  const localStorage = pageStorage();
  const { profile, opened } = await loadTogether(() => ({ locks, localStorage }));
  assert.equal(opened, 1);
  assert.equal(profile.values.codexOverleafSetupPromptShown, true);
});

// Without a shared lock (another Overleaf origin), both tabs may read the flag
// unset; the last token written wins, so only one of them opens the prompt.
test('two fresh tabs without a shared lock still open the first-run prompt once', async () => {
  const { profile, opened } = await loadTogether(() => ({}));
  assert.equal(opened, 1);
  assert.equal(profile.values.codexOverleafSetupPromptShown, true);
});
