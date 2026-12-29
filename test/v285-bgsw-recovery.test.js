'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto: crypto, createHash } = require('node:crypto');
const { createNetwork, event } = require('./_helpers/sharedSessionServiceHarness');
const manifest = require('../extension/manifest.json');
const Compatibility = require('../extension/src/shared/compatibility');
const i18n = require('../extension/src/shared/i18n');

const projectId = '0123456789abcdef01234567';
const url = 'https://www.overleaf.com/project/' + projectId;
const email = 'fixture@example.org';
const accountScopeId = createHash('sha256').update(email).digest('hex').slice(0, 16);
const question = 'What does the introduction define?';
const answer = 'The introductory paragraph defines entropy.\n\nIt quantifies uncertainty.';
const summary = answer.replace(/\s+/g, ' ');
const sourceRoot = path.join(__dirname, '../extension/src');
const script = file => new vm.Script(fs.readFileSync(path.join(sourceRoot, file), 'utf8'), { filename: file });
const globals = { crypto, console, URL, Event, TextEncoder, TextDecoder, Blob, AbortController, structuredClone,
  setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} };

const content = script('content/generated/content.bundle.js');

async function until(predicate, reason) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(reason);
    await new Promise(resolve => setImmediate(resolve));
  }
}

// Keep the composer controls stable across panel renders. The bundle installs
// the actual listeners. Only the read-only Page RPC boundary supplies a project.
function page() {
  const controls = new Map(), document = {};
  function querySelector(selector) {
    if (selector === '[data-writing-style-settings]') return null;
    const runId = selector.match(/^\[data-run-id="([^"]+)"\]$/)?.[1];
    if (runId) return querySelector('[data-log]').children.find(card => card.dataset.runId === runId);
    if (!controls.has(selector)) controls.set(selector, element('div', selector));
    return controls.get(selector);
  }
  function element(tag, selector) {
    const listeners = new Map();
    const status = tag === 'section' && element('span');
    return {
      ownerDocument: document, tagName: tag.toUpperCase(), dataset: {}, style: { setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      value: '', hidden: true, textContent: '', children: [], options: [], isConnected: true,
      setAttribute() {}, removeAttribute() {}, getAttribute: () => null, matches: value => value === selector,
      querySelector: key => status && key === '[data-run-status]' ? status : querySelector(key),
      querySelectorAll: () => [], closest: () => null, contains: () => false,
      append(...nodes) {
        for (const node of nodes) if (node?.tagName) {
          node.remove(); node.parentElement = this; this.children.push(node); node.onload?.();
        }
      },
      get firstChild() { return this.children[0]; },
      get firstElementChild() { return this.children[0]; },
      get lastChild() { return this.children.at(-1); },
      appendChild(node) { this.append(node); return node; }, cloneNode: () => element(tag, selector),
      prepend() {}, after() {}, before() {}, insertBefore() {}, focus() {}, select() {},
      replaceWith(next) {
        if (!this.parentElement) return;
        const parent = this.parentElement;
        parent.children.splice(parent.children.indexOf(this), 1, next);
        next.parentElement = parent;
        this.parentElement = null;
      },
      replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
      remove() {
        if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(e => e !== this);
        this.parentElement = null;
      },
      getBoundingClientRect: () => ({ width: 380, height: 40, top: 0, bottom: 40 }),
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      emit(type, data = {}) {
        for (const fn of listeners.get(type) || []) fn({ type, target: this, preventDefault() {}, ...data });
      }
    };
  }
  Object.assign(document, element('document'), {
    compatMode: 'CSS1Compat', dispatchEvent() {}, documentElement: element('html'), body: element('body'),
    createElement: element, createElementNS: (_, tag) => element(tag), createTextNode: text => ({ textContent: text }),
    createDocumentFragment: () => element('fragment'), getElementById: () => null,
    querySelector: selector => selector.includes('ol-user-email') ? { getAttribute: () => email } : null
  });
  const window = { ...element('window'), document, location: new URL(url), innerWidth: 1200, navigator: {},
    requestAnimationFrame: () => 1, cancelAnimationFrame() {}, history: { pushState() {}, replaceState() {} },
    postMessage({ id, method }) {
      const result = method === 'getProjectSnapshot' ? { ok: true, id: projectId, files: [{
        path: 'main.tex', kind: 'text', source: 'overleaf-zip',
        content: 'Introduction. Entropy describes the uncertainty of a random variable. '.repeat(5)
      }], capabilities: { fullProjectSnapshot: true } } : { ok: true };
      queueMicrotask(() => window.emit('message', { source: window.window, origin: window.location.origin,
        data: { source: 'codex-overleaf/page', id, result, pageBridgeVersion: manifest.version,
          pageBridgeRevision: window.CodexOverleafPageRpcContract.REVISION } }));
    }
  };
  document.defaultView = window;
  return window;
}

// Page-origin IndexedDB handles attachment drafts and audits. All sessions go
// through the shared-session bridge and the worker's separate IndexedDB.
function siteDb() {
  const records = new Map();
  function request(result) {
    const req = { result };
    queueMicrotask(() => req.onsuccess?.({ target: req }));
    return req;
  }
  return { open: () => request({ transaction(name) {
    const tx = { objectStore: () => ({
      get: id => request(structuredClone(records.get(name + id))),
      put(record) { records.set(name + record.id, structuredClone(record)); return request(record.id); }
    }) };
    setImmediate(() => tx.oncomplete?.());
    return tx;
  } }) };
}

function fixture() {
  const indexedDB = siteDb();
  // Reuse just the storage backends. background.js installs its own listeners.
  const { db, chromeApi, local } = createNetwork();
  db.seed('migrations', { accountScopeId, origin: new URL(url).origin, complete: true });
  local.codexOverleafPrefs = { loadCodexLocalSkills: false, loadCodexOverleafSkills: false, preloadProjectContext: false };
  const session = {}, tabs = new Map(), notices = [], workerTimers = new Map();
  const storage = { ...chromeApi.storage, session: {
    async get(keys) {
      if (keys == null) return structuredClone(session);
      return structuredClone(Object.fromEntries([keys].flat().filter(k => k in session).map(k => [k, session[k]])));
    },
    async set(patch) { Object.assign(session, structuredClone(patch)); },
    async remove(key) { delete session[key]; }
  } };
  let run;
  const native = { onMessage: event(), onDisconnect: event(), postMessage(request) {
    if (request.method === 'codex.run') { run = request; return; }
    const result = request.method === 'bridge.ping' ? { version: manifest.version,
      protocolVersion: Compatibility.EXTENSION_PROTOCOL_VERSION,
      capabilities: Object.fromEntries(Compatibility.REQUIRED_CAPABILITIES.map(key => [key, true])) } : {};
    queueMicrotask(() => native.onMessage.emit({ id: request.id, ok: true, result }));
  } };
  const extensionUrl = 'chrome-extension://' + chromeApi.runtime.id + '/';
  const runtime = { id: chromeApi.runtime.id, getManifest: () => manifest, getURL: file => extensionUrl + file,
    onMessage: event(), onConnect: event(), connectNative: () => native };
  const chrome = { storage, runtime, tabs: {
    onRemoved: event(), onUpdated: event(),
    query: async () => [...tabs.keys()].map(id => ({ id, url })).concat({ id: 3, url: url + 'f' }),
    sendMessage: (id, message) => new Promise(resolve => {
      if (message.type.endsWith('/owner-lost')) notices.push({ id, message: structuredClone(message) });
      tabs.get(id)?.emit(structuredClone(message), { id: runtime.id }, resolve);
      resolve();
    })
  } };
  const background = vm.createContext({ ...globals, chrome, indexedDB: db.indexedDB, IDBKeyRange: db.ranges,
    setTimeout(fn, delay) { workerTimers.set(fn, delay); return fn; }, clearTimeout(fn) { workerTimers.delete(fn); },
    importScripts: file => script(file.replace(extensionUrl + 'src/', '')).runInContext(background) });
  script('background.js').runInContext(background);

  async function open(tabId, { rejectFirstSave = false } = {}) {
    const sender = { id: runtime.id, tab: { id: tabId, url }, url, frameId: 0, documentId: crypto.randomUUID() };
    const messages = [], ports = new Set(), released = new Set(), timers = new Map();
    const tab = { ...runtime, onMessage: event(),
      connect({ name }) {
        const client = { name, onMessage: event(), onDisconnect: event() };
        const server = { ...client, sender, onMessage: event() };
        client.postMessage = value => queueMicrotask(() => {
          server.onMessage.emit(structuredClone(value));
          if (value.type === 'release') released.add(value.requestId);
        });
        server.postMessage = value => queueMicrotask(() => client.onMessage.emit(structuredClone(value)));
        client.disconnect = server.disconnect = () => { if (ports.delete(client)) client.onDisconnect.emit(); };
        ports.add(client);
        runtime.onConnect.emit(server);
        return client;
      },
      sendMessage(message) {
        const entry = { message: structuredClone(message) };
        messages.push(entry);
        if (message.type.endsWith('/ack')) entry.atAck = db.peek('sessions', [accountScopeId, run.params.clientSessionId])?.record;
        if (rejectFirstSave && message.method === 'put') {
          rejectFirstSave = false;
          entry.response = { ok: false, error: { code: 'shared_session_conflict', message: 'Concurrent save' } };
          return Promise.resolve(entry.response);
        }
        return new Promise(resolve => runtime.onMessage.emit(entry.message, sender, response => {
          entry.response = structuredClone(response);
          resolve(entry.response);
        }));
      }
    };
    tabs.set(tabId, tab.onMessage);
    const window = page();
    const context = vm.createContext(Object.assign(window, globals, { indexedDB, chrome: { storage, runtime: tab },
      setTimeout(fn, delay) { timers.set(fn, delay); return fn; }, clearTimeout(fn) { timers.delete(fn); } }));
    window.window = vm.runInContext('globalThis', context);
    content.runInContext(context);
    const idle = () => ![...ports].some(port => port.name === 'codex-overleaf/shared-session-lock-v1')
      && messages.every(entry => entry.message.payload?.method === 'codex.run' || 'response' in entry);
    await until(() => window.__codexOverleafLifecycle.getActiveProjectId() === projectId && idle()
      || window.__codexOverleafContentRuntimeState.initFailed, 'Content startup and recovery did not finish');
    assert.ok(window.__codexOverleafContentRuntimeState.ok, window.__codexOverleafContentRuntimeState.message);
    assert.ok(messages.some(({ message, response }) => message.type === 'codex-overleaf/run-journal/list' && response.ok),
      'A fresh page must check the background journal');
    const task = window.querySelector('[data-task]');
    return {
      messages, idle, released, get draft() { return task.value; },
      type(value) { task.value = value; task.emit('input'); },
      submit() { window.querySelector('[data-composer-form]').emit('submit'); },
      blur() { task.emit('change'); },
      toasts: () => window.querySelector('[data-toast-region]').children
        .filter(item => ['failed', 'warning'].includes(item.dataset.status)).map(item => item.dataset),
      receive: (message, source = { id: runtime.id }) => tab.onMessage.emit(message, source, () => {}),
      card: () => window.querySelector('[data-log]').children.find(item => item.dataset.runId === run.params.clientRunId),
      tick(ms) { for (const [fn, delay] of [...timers]) if (delay <= ms) { timers.delete(fn); fn(); } },
      close() { tabs.delete(tabId); for (const port of ports) port.disconnect(); timers.clear(); },
      read: id => window.CodexOverleafStorageDb.getRecord('sessions', id, { adopt: false })
    };
  }
  return { open, session, native, notices, events: chrome.tabs, get run() { return run; },
    async drain() {
      for (const [fn, delay] of [...workerTimers]) if (delay <= 150) { workerTimers.delete(fn); fn(); }
      await new Promise(resolve => setImmediate(resolve));
    },
    stored: () => db.peek('sessions', [accountScopeId, run.params.clientSessionId])?.record };
}

const answers = run => run?.events.filter(event => (event.streamRole === 'assistant' && event.title.replace(/\s+/g, ' ') === summary)
  || (event.kind === 'report' && event.detailStructured?.conclusion === answer));

async function startTurn() {
  const h = fixture();
  const owner = await h.open(1);
  owner.type(question);
  owner.submit();
  await until(() => h.run, 'The composer did not dispatch the Ask turn to Native');
  const { id, params: { clientRunId, clientSessionId } } = h.run;
  const findRun = session => session?.runs.find(run => run.id === clientRunId);
  owner.tick(200);
  await until(() => findRun(h.stored())?.nativeRequestId === id && owner.idle(), 'Running snapshot was not saved');
  assert.equal(findRun(h.stored()).status, 'running');
  assert.equal(h.stored().task, '', 'Both tabs must start with the submitted draft consumed');
  return { h, owner, id, clientRunId, clientSessionId, findRun, key: 'codex-overleaf:run-journal:' + id };
}

async function conflictingTurn(streamed) {
  const turn = await startTurn();
  const { h, owner, id, findRun, key } = turn;
  const peer = await h.open(2);
  peer.type('Peer follow-up');
  peer.blur();
  await until(() => h.stored().task === 'Peer follow-up' && peer.idle(), 'The peer draft did not save');
  owner.tick(300);
  owner.type('Owner follow-up');
  const peerRecord = structuredClone(h.stored());
  if (streamed) {
    h.native.onMessage.emit({ id, event: { type: 'codex.session.event', detail: { method: 'item/completed',
      params: { item: { id: 'answer', type: 'agentMessage', text: answer, phase: 'final_answer' } } } } });
  }
  h.native.onMessage.emit({ id, ok: true, result: { assistantMessage: answer, syncChanges: [] } });
  await until(() => owner.released.has(id) && owner.idle(), 'The owner did not settle the run');
  const saves = owner.messages.filter(({ message }) => message.method === 'put' && message.entries.some(({ record }) =>
    findRun(record)?.status === 'completed' && answers(findRun(record)).length));
  assert.ok(saves.length >= 2, 'Both the initial and final attempts must save the terminal answer');
  assert.ok(saves.every(({ response }) => response?.error?.code === 'shared_session_conflict'));
  assert.deepEqual(h.stored(), peerRecord);
  assert.equal(owner.messages.some(({ message }) => message.type.endsWith('/ack')), false);
  assert.ok(h.session[key]?.terminal);
  assert.equal(h.session[key].final.assistantMessage, answer);
  owner.tick(6000);
  await until(owner.idle, 'Trailing draft save did not drain');
  assert.deepEqual(owner.toasts().map(toast => [toast.status, toast.baseText]),
    [['failed', i18n.t('en', 'terminalSaveConflict')]]);
  assert.ok(h.session[key], 'The old view must not acknowledge the failed save on its startup recheck');
  return turn;
}

for (const streamed of [true, false]) {
  test('a conflicting terminal save retains the ' + (streamed ? 'streamed' : 'response-only') + ' answer until reload', async () => {
    const { h, owner, key, findRun, clientSessionId } = await conflictingTurn(streamed);
    owner.close();
    const reload = await h.open(1, { rejectFirstSave: streamed });
    if (streamed) {
      await until(() => reload.messages.some(entry => entry.response?.error?.code === 'shared_session_conflict')
        && reload.idle(), 'The first recovery attempt did not encounter the second conflict');
      assert.ok(h.session[key], 'Failed recovery must keep the journal for the scheduled recheck');
      reload.tick(1000);
    }
    await until(() => !h.session[key] && reload.idle(), 'Reload recovery did not acknowledge the journal');
    const ack = reload.messages.find(({ message }) => message.type.endsWith('/ack'));
    assert.equal(answers(findRun(ack.atAck)).length, 1, 'The primary record must have the answer before acknowledgement');
    reload.tick(1000);
    await until(reload.idle, 'The scheduled recheck did not drain');
    const saved = await reload.read(clientSessionId);
    assert.equal(saved.task, 'Peer follow-up');
    assert.notEqual(findRun(saved).status, 'running');
    assert.equal(answers(findRun(saved)).length, 1);
    assert.equal(saved.history.filter(row => row.task === question && row.result === summary).length, 1);
    assert.deepEqual(reload.toasts(), []);
  });
}

test('a subsequent successful save of the same run clears its sticky conflict notice and journal', async () => {
  const { h, owner, key, findRun } = await conflictingTurn(false);
  owner.type('Peer follow-up');
  owner.blur();
  await until(() => !h.session[key] && owner.idle(), 'A saved answer did not clear the journal');
  assert.equal(findRun(h.stored()).status, 'completed');
  assert.equal(answers(findRun(h.stored())).length, 1);
  assert.deepEqual(owner.toasts(), []);
});

test('owner removal replaces only the matching observer card, without replaying or changing the shared run', async () => {
  const { h, owner, clientSessionId, clientRunId, findRun } = await startTurn();
  const peer = await h.open(2);
  owner.type('Saved just before closing');
  owner.blur();
  await until(() => h.stored().task === 'Saved just before closing' && owner.idle(), 'The owner draft did not save');
  const notice = { type: 'codex-overleaf/run-journal/owner-lost', accountScopeId, projectId,
    sessionId: clientSessionId, runId: clientRunId };
  const before = peer.card();
  assert.equal(before.dataset.status, 'running');
  for (const key of ['accountScopeId', 'projectId', 'sessionId', 'runId']) {
    peer.receive({ ...notice, [key]: 'other' });
  }
  peer.receive(notice, { id: 'other-extension' });
  assert.equal(peer.card(), before);
  h.events.onUpdated.emit(1, { url: url + '/editor?view=source' });
  await h.drain();
  assert.deepEqual(h.notices, []);
  const messages = peer.messages.length;
  h.events.onRemoved.emit(1);
  await h.drain();
  assert.deepEqual(h.notices, [{ id: 2, message: notice }]);
  assert.notEqual(peer.card().dataset.status, 'running');
  assert.equal(peer.card().querySelector('[data-run-status]').textContent, i18n.t('en', 'runOwnerLost'));
  assert.equal(peer.messages.length, messages, 'The notice must not trigger recovery or a save');
  assert.equal(findRun(h.stored()).status, 'running');
  peer.tick(1000);
  await until(() => peer.draft === 'Saved just before closing' && peer.idle(), 'Observer refresh did not finish');
  assert.equal(findRun(h.stored()).status, 'running', 'A scheduled check must not settle the ownerless run here');
  assert.notEqual(peer.card().dataset.status, 'running');
});

test('the owner can return after leaving the project and ordinary shared refresh replaces the notice', async () => {
  const { h, owner, id, key } = await startTurn();
  const peer = await h.open(2);
  h.events.onUpdated.emit(1, { url: url + '/settings' });
  await h.drain();
  assert.equal(h.notices.length, 0);
  h.events.onUpdated.emit(1, { url: new URL('/project', url).href });
  await h.drain();
  assert.equal(h.notices.length, 1);
  assert.notEqual(peer.card().dataset.status, 'running');
  h.events.onUpdated.emit(1, { url });
  owner.type('Draft after returning');
  owner.blur();
  await until(() => h.stored().task === 'Draft after returning' && owner.idle(), 'The owner could not save after returning');
  peer.tick(400);
  await until(() => peer.card()?.dataset.status === 'running', 'Shared refresh did not replace the notice');
  h.native.onMessage.emit({ id, ok: true, result: { assistantMessage: answer, syncChanges: [] } });
  await until(() => owner.released.has(id) && !h.session[key], 'Successful run did not release');
  owner.close();
  await h.drain();
  assert.equal(h.notices.length, 1, 'A normal release must not signal owner loss');
});

test('port disconnection also notifies observers after the existing reconnect grace', async () => {
  const { h, owner } = await startTurn();
  await h.open(2);
  owner.close();
  await h.drain();
  assert.equal(h.notices.length, 1);
});
