'use strict';
// v2.8.5 fix-h, E10: the first-run setup prompt is remembered per browser
// profile (extension storage), not per Overleaf origin, and a run the user
// starts shows the setup guidance even when a required skill read fails first.
const test = require('node:test');
const assert = require('node:assert/strict');
const NativeCompatibilityController = require('../extension/src/content/nativeCompatibilityController');
const { createDom } = require('./_helpers/v285SessionDom');
const { bootComposer, settle } = require('./_helpers/v285ComposerRuntime');

function extensionStorage(values = {}) {
  return { values,
    async get(keys) { return Object.fromEntries([].concat(keys).filter(key => key in values).map(key => [key, values[key]])); },
    async set(items) { Object.assign(values, items); } };
}
function pageStorage(values = new Map()) {
  return { values, getItem: key => (values.has(key) ? values.get(key) : null), setItem: (key, value) => values.set(key, String(value)) };
}

// One Overleaf page: its own localStorage (origin), the profile's extension storage.
function page({ localStorage = pageStorage(), chromeStorage = extensionStorage(), status = 'native_missing' } = {}) {
  const dom = createDom();
  const panel = new dom.FakeElement('aside');
  panel.classList.add('is-open');
  dom.root.append(panel);
  const compatibility = status === 'ok'
    ? { status: 'ok', classification: 'compatible', native: { version: '2.8.5' } }
    : { status, classification: 'incompatible', native: {} };
  const controller = NativeCompatibilityController.create({
    compatibility: { evaluateNativeCompatibility: () => compatibility, isNativeMethodAllowed: (_method, value) => value.status === 'ok',
      buildBridgePingParams: () => ({}) },
    nativeChannel: { sendBackgroundNative: async () => ({ ok: true }), sendNative: async () => ({ ok: true }) },
    gatedMethods: new Set(['codex.run', 'codex.models', 'skills.list']),
    getExtensionCompatibilityMetadata: () => ({ version: '2.8.5' }),
    fallbackNativeCompatibility: () => ({ status: 'native_missing', classification: 'incompatible', native: {} }),
    getNativeCompatibilityClassification: value => value.classification,
    getCurrentRunView: () => null, showPluginToast() {}, getPanel: () => panel, ensurePanelOpen() {},
    getPanelRendererInstance: () => ({ headerEl: {} }), setBadge() {}, setDiagnosticsHealth() {},
    localStorage, chromeApi: { storage: { local: chromeStorage } }, document: dom.document,
    navigator: { clipboard: { writeText: async () => {} } }, setTimeout: () => 0,
    tr: key => key, tx: english => english
  });
  return { controller, localStorage, chromeStorage, dialog: () => panel.querySelector('[data-native-update-guidance]') };
}

test('the first-run prompt opens once per browser profile, across Overleaf origins', async () => {
  const profile = extensionStorage();
  const www = page({ chromeStorage: profile });
  await www.controller.sendBackgroundNative({ method: 'codex.models' });
  assert.ok(www.dialog(), 'the first page of the profile opens the prompt');
  assert.equal(profile.values.codexOverleafSetupPromptShown, true, 'the prompt flag is stored in extension storage');

  // Another supported origin has its own localStorage but the same profile.
  const other = page({ chromeStorage: profile });
  await other.controller.sendBackgroundNative({ method: 'codex.models' });
  await other.controller.sendBackgroundNative({ method: 'skills.list' });
  assert.equal(other.dialog(), null, 'another origin of the same profile stays quiet');
  await other.controller.sendNative({ method: 'codex.run' });
  assert.ok(other.dialog(), 'a run the user starts still shows the guidance');
});

test('a prompt flag saved in page localStorage by an earlier version still counts', async () => {
  const profile = extensionStorage();
  const legacy = page({ chromeStorage: profile, localStorage: pageStorage(new Map([['codexOverleafSetupPromptShown', 'true']])) });
  await legacy.controller.sendBackgroundNative({ method: 'codex.models' });
  assert.equal(legacy.dialog(), null, 'users are not prompted again after the update');
  // The mark is copied to the profile, so the other origins stay quiet too.
  assert.equal(profile.values.codexOverleafSetupPromptShown, true);
  const other = page({ chromeStorage: profile });
  await other.controller.sendBackgroundNative({ method: 'codex.models' });
  assert.equal(other.dialog(), null);
});

test('a host that worked once is remembered for the whole profile', async () => {
  const profile = extensionStorage();
  const www = page({ chromeStorage: profile, status: 'ok' });
  await www.controller.refreshBadge();
  assert.equal(profile.values.codexOverleafNativeEverOk, true, 'the mark is stored in extension storage');
  assert.equal(www.localStorage.values.get('codexOverleafNativeEverOk'), 'true', 'and still in localStorage for an older version');
});

test('a run the user starts shows the setup guidance when a required skill read is blocked first', async () => {
  const gates = [];
  const blocked = { ok: false, error: { code: 'native_update_required', message: 'nativeCompatibilityBlockedMissing' } };
  const h = await bootComposer({ modules: ({ withInert }) => ({
    RunController: require('../extension/src/content/runController'),
    NativeCompatibilityController: { create: () => withInert({
      // The automatic dialog was already dismissed on this page: the catalog read fails quietly.
      sendBackgroundNative: async payload => (payload.method === 'skills.list' ? blocked : { ok: false }),
      ensureForMethod: async (method, context = {}) => { gates.push({ method, userInitiated: context.userInitiated === true });
        return { ok: false, compatibility: { status: 'native_missing' }, response: blocked }; }
    }) }
  }) });
  await h.type('Tighten the abstract');
  h.callbacks.composer.onSubmit();
  await settle(40);
  assert.deepEqual(gates.filter(gate => gate.method === 'codex.run'), [{ method: 'codex.run', userInitiated: true }],
    'the run asks for the setup guidance');
  const notices = h.panel.querySelector('[data-toast-region]').children.map(item => item.textContent);
  assert.ok(!notices.some(text => /Could not start Codex task|Could not load/.test(text)), JSON.stringify(notices));
});
