'use strict';
// v2.8.5 fix-e S4: a remembered close never hides a journal recovery outcome.
// Reloading with the remembered-close preference opens the panel by itself
// for a recovered answer and for an answer that could not be restored (history
// full) or only in part, although run IDs and statuses stay the same. A plain
// reload keeps the panel closed, and a close by the user afterwards wins.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const I18n = require('../extension/src/shared/i18n');
const SessionState = require('../extension/src/shared/sessionState');
const AgentBrand = require('../extension/src/shared/agentBrand');
const PanelIcons = require('../extension/src/shared/panelIcons');
const { createDom } = require('./_helpers/v285FixbRuntime');

const RUNTIME = fs.readFileSync(path.join(__dirname, '../extension/src/content/contentRuntime.js'), 'utf8');
const flush = async (rounds = 30) => { for (let index = 0; index < rounds; index++) await new Promise(resolve => setImmediate(resolve)); };

// The production runtime over a small DOM. The side button had closed the panel
// before the reload; the journal read finishes once the panel exists, then
// `outcome` plays one recovery result through the runtime's own callbacks.
async function reload(outcome) {
  const { document } = createDom();
  const createElement = document.createElement;
  document.createElement = tag => Object.assign(createElement(tag), { style: {}, options: [] });
  let inert;
  inert = new Proxy(() => inert, { get(_target, key) {
    if (key === 'then') return undefined;
    if (key === Symbol.toPrimitive) return () => '';
    if (key === Symbol.iterator) return function* () {};
    return inert;
  } });
  const withInert = value => new Proxy(value, { get: (target, key) => key in target ? target[key] : inert });
  const panel = document.createElement('div');
  panel.id = 'codex-overleaf-panel';
  const region = document.createElement('div');
  region.className = 'codex-toast-region';
  region.dataset.toastRegion = '';
  panel.append(region);
  // Composer controls the runtime fills in; this test only watches visibility.
  const ownQuery = panel.querySelector.bind(panel), spare = new Map();
  panel.querySelector = selector => ownQuery(selector) || spare.get(selector)
    || spare.set(selector, document.createElement('div')).get(selector);
  const log = { visible: [], remembered: [], recoveries: 0 };
  let callbacks = null, journalsListed;
  const listed = new Promise(resolve => { journalsListed = resolve; });
  const timers = [];
  const modules = withInert({
    SessionState, I18n, AgentBrand, PanelIcons,
    GlobalPreferencesController: { create: () => withInert({ initialize: async () => {}, overlay: value => value }) },
    PanelRenderer: withInert({
      create(options) { callbacks = options.callbacks; return { panelEl: panel, settingsSlot: document.createElement('div') }; },
      readPanelClosedPreference: async () => true,
      needsPanelOnLoad: () => false,
      setVisible(_target, visible) { log.visible.push(visible); panel.classList.toggle('is-open', Boolean(visible)); },
      rememberPanelClosed(_target, closed) { log.remembered.push(closed); }
    }),
    ActiveTurnControl: withInert({ create: () => withInert({
      async recoverJournals(options) {
        log.recoveries += 1;
        await listed;
        return outcome(options, log.recoveries) || { changed: false, acknowledgeIds: [], recoveredRuns: [] };
      }
    }) })
  });
  const fakeSetTimeout = (callback, delay = 0) => timers.push({ callback, delay });
  const window = { document, location: document.defaultView.location, history: { pushState() {}, replaceState() {} },
    addEventListener() {}, setTimeout: fakeSetTimeout, clearTimeout() {}, CodexOverleafModuleRegistry: { resolve: () => inert } };
  vm.runInNewContext(RUNTIME, {
    window, document, crypto: require('node:crypto').webcrypto, navigator: {}, Blob, URL, TextEncoder, AbortController,
    setTimeout: fakeSetTimeout, clearTimeout() {}, Date, console,
    chrome: { runtime: { id: 'fixture', getManifest: () => ({}), onMessage: { addListener() {} }, sendMessage: async () => ({ ok: false }) },
      storage: { local: { get: async () => ({}), set: async () => {} } } }
  });
  window.CodexOverleafContentRuntime.init({ modules });
  await flush();
  assert.ok(callbacks, 'the panel was built (closed) before the journal read finished');
  assert.deepEqual(log.visible, [], 'the remembered close holds while the journals are read');
  journalsListed();
  await flush();
  const toasts = () => region.children.filter(node => node.classList.contains('codex-toast'))
    .map(node => node.querySelector('[data-toast-text]')?.textContent || node.textContent);
  // The 900 ms second recovery pass the runtime schedules after load.
  const recheck = async () => { for (const timer of timers.splice(0).filter(item => item.delay === 900)) timer.callback(); await flush(); };
  return { log, panel, toasts, recheck, closeByUser: () => callbacks.onClosePanel() };
}

const isOpen = runtime => runtime.panel.classList.contains('is-open');

test('a plain reload with nothing to show keeps a remembered close', async () => {
  const runtime = await reload(() => null);
  assert.equal(isOpen(runtime), false);
  assert.deepEqual(runtime.log.visible, []);
  await runtime.recheck();
  assert.equal(runtime.log.recoveries, 2);
  assert.equal(isOpen(runtime), false);
});

test('an answer that cannot be restored because the session is full opens the closed panel', async () => {
  const runtime = await reload(options => { options.onHistoryFull('run-21'); });
  assert.equal(isOpen(runtime), true, 'the failure must not stay inside a closed panel');
  assert.ok(runtime.toasts().some(text => /This session is full/.test(text)), JSON.stringify(runtime.toasts()));
  // An automatic open does not forget the user's remembered close.
  assert.deepEqual(runtime.log.remembered, []);
});

test('a partly recovered answer and a recovered answer with unchanged run statuses open the closed panel', async () => {
  const truncated = await reload(options => { options.onTruncated('run-7'); });
  assert.equal(isOpen(truncated), true);
  assert.ok(truncated.toasts().some(text => /Only part of this answer could be recovered/.test(text)), JSON.stringify(truncated.toasts()));

  const recovered = await reload(() => ({ changed: false, acknowledgeIds: [], recoveredRuns: [{ sessionId: 's1', runId: 'run-7', answer: 'Done.' }] }));
  assert.equal(isOpen(recovered), true);
});

test('a close by the user after the automatic open is respected by later recovery passes', async () => {
  const runtime = await reload(options => { options.onHistoryFull('run-21'); });
  assert.equal(isOpen(runtime), true);
  runtime.closeByUser();
  assert.equal(isOpen(runtime), false);
  assert.deepEqual(runtime.log.remembered, [true], 'the user\'s close is remembered');
  await runtime.recheck();
  assert.equal(runtime.log.recoveries, 2, 'the second pass reported the same failure again');
  assert.equal(isOpen(runtime), false, 'the user\'s choice wins');
});
