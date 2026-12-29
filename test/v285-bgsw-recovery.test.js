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
function page(options) {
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
    const node = {
      ownerDocument: document, tagName: tag.toUpperCase(), dataset: {}, style: { setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, toggle() {}, contains: key => node.className?.split(' ').includes(key) },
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
    return node;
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
      const result = method !== 'getProjectSnapshot' ? { ok: true }
        : options.failSnapshot ? { ok: false, error: 'Snapshot unavailable' } : { ok: true, id: projectId, files: [{
        path: 'main.tex', kind: 'text', source: 'overleaf-zip',
        content: 'Introduction. Entropy describes the uncertainty of a random variable. '.repeat(5)
      }], capabilities: { fullProjectSnapshot: true } };
      const deliver = () => window.emit('message', { source: window.window, origin: window.location.origin,
        data: { source: 'codex-overleaf/page', id, result, pageBridgeVersion: manifest.version,
          pageBridgeRevision: window.CodexOverleafPageRpcContract.REVISION } });
      if (method === 'getProjectSnapshot' && options.holdSnapshot) options.resume = deliver;
      else queueMicrotask(deliver);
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
    query: async () => [...tabs.keys()].map(id => ({ id, url })).concat({ id: 30, url: url + 'f' }),
    sendMessage: (id, message) => new Promise(resolve => {
      if (message.type.endsWith('/owner-lost')) notices.push({ id, message: structuredClone(message) });
      tabs.get(id)?.emit(structuredClone(message), { id: runtime.id }, resolve);
      resolve();
    })
  } };
  function startWorker() {
    const background = vm.createContext({ ...globals, chrome, indexedDB: db.indexedDB, IDBKeyRange: db.ranges,
      setTimeout(fn, delay) { workerTimers.set(fn, delay); return fn; }, clearTimeout(fn) { workerTimers.delete(fn); },
      importScripts: file => script(file.replace(extensionUrl + 'src/', '')).runInContext(background) });
    script('background.js').runInContext(background);
  }
  startWorker();

  async function open(tabId, options = {}) {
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
        if (message.type.endsWith('/ack') && run) entry.atAck = db.peek('sessions', [accountScopeId, run.params.clientSessionId])?.record;
        if (message.method === 'meta-write' && Object.keys(message.meta.queueTombstones || {}).length && run)
          entry.atRemoval = db.peek('sessions', [accountScopeId, run.params.clientSessionId])?.record;
        if (options.holdTerminal && message.method === 'put' && message.entries.some(({ record }) =>
          record.runs?.some(item => item.id === run.params.clientRunId && item.status === 'completed'))) {
          options.terminalHeld = true;
          return new Promise(() => {}); // The document disappears before this write reaches the worker.
        }
        if ((options.rejectFirstSave || options.failure) && ['put', 'put-compressed'].includes(message.method)) {
          options.rejectFirstSave = false;
          entry.response = { ok: false, error: options.failure || { code: 'shared_session_conflict', message: 'Concurrent save' } };
          return Promise.resolve(entry.response);
        }
        return new Promise(resolve => runtime.onMessage.emit(entry.message, sender, async response => {
          if (message.method === 'get' && !message.lockToken && options.holdUnlockedGet === message.id) {
            options.holdUnlockedGet = null;
            await new Promise(resume => { options.resumeGet = resume; });
          }
          entry.response = structuredClone(response);
          resolve(entry.response);
        }));
      }
    };
    tabs.set(tabId, tab.onMessage);
    const window = page(options);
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
      options, send: tab.sendMessage,
      confirm: () => window.document.emit('keydown', { key: 'Enter' }),
      type(value) { task.value = value; task.emit('input'); },
      submit() { window.querySelector('[data-composer-form]').emit('submit'); },
      blur() { task.emit('change'); },
      toasts: () => window.querySelector('[data-toast-region]').children
        .filter(item => ['failed', 'warning'].includes(item.dataset.status)).map(item => item.dataset),
      receive: (message, source = { id: runtime.id }) => tab.onMessage.emit(message, source, () => {}),
      card: () => window.querySelector('[data-log]').children.find(item => item.dataset.runId === run?.params.clientRunId),
      tick(ms) { for (const [fn, delay] of [...timers]) if (delay <= ms) { timers.delete(fn); fn(); } },
      disconnectWorker() { for (const port of ports) port.disconnect(); },
      close() { tabs.delete(tabId); for (const port of ports) port.disconnect(); timers.clear(); },
      read: id => window.CodexOverleafStorageDb.getRecord('sessions', id, { adopt: false })
    };
  }
  return { open, session, native, notices, events: chrome.tabs, journalStore: storage.session, get run() { return run; },
    restart(...clients) {
      for (const tab of clients) tab.disconnectWorker();
      workerTimers.clear();
      for (const channel of [runtime.onConnect, runtime.onMessage, chrome.tabs.onRemoved, chrome.tabs.onUpdated,
        native.onMessage, native.onDisconnect]) channel.clear();
      startWorker();
    },
    editStored(edit) {
      const row = db.peek('sessions', [accountScopeId, run.params.clientSessionId]);
      edit(row.record);
      db.seed('sessions', row);
    },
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

async function saveDraft(tab, text) {
  tab.type(text);
  tab.blur();
  await new Promise(resolve => setImmediate(resolve));
  await until(tab.idle, 'Draft save did not drain');
}

async function complete(h, owner, text = answer, threadId = '') {
  const { id } = h.run;
  h.native.onMessage.emit({ id, ok: true, result: { assistantMessage: text, threadId, syncChanges: [] } });
  await until(() => owner.released.has(id) && owner.idle(), 'Native completion did not settle');
}

async function collide(h, owner) {
  const peer = await h.open(2);
  await saveDraft(peer, 'Peer follow-up');
  await until(() => h.stored().task === 'Peer follow-up', 'Peer draft not durable');
  owner.type('Different owner draft');
  return peer;
}

const prefix = 'codex-overleaf:run-journal:';
const journalList = tab => tab.send({ type: 'codex-overleaf/run-journal/list', projectKey: projectId, accountScopeId });

test('reload follows a verified new-thread retry when the durable run still names the failed request', async () => {
  const { h, owner, id } = await startTurn();
  await complete(h, owner, 'Initial answer', 'old-thread');
  owner.type('Resume this task');
  owner.submit();
  await until(() => h.run.id !== id, 'Resume request missing');
  const first = h.run;
  assert.equal(first.params.threadId, 'old-thread');
  const current = () => h.stored().runs.find(item => item.id === first.params.clientRunId);
  owner.tick(200);
  await until(() => current()?.nativeRequestId === first.id && owner.idle(), 'Resume request not durable');
  await collide(h, owner);
  h.native.onMessage.emit({ id: first.id, ok: false, error: { code: 'thread_resume_failed', message: 'Unavailable' } });
  await new Promise(resolve => setImmediate(resolve));
  owner.confirm();
  await until(() => h.run.id !== first.id, 'New thread was not dispatched');
  assert.equal(h.run.params.clientRunId, first.params.clientRunId);
  await complete(h, owner);
  assert.equal(current().nativeRequestId, first.id);
  assert.ok(h.session[prefix + h.run.id]?.pendingRecovery);
  owner.close();
  // A different request with the same four IDs has no retry provenance.
  h.session[prefix + 'unrelated'] = { ...h.session[prefix + h.run.id], requestId: 'unrelated',
    createdAt: '2000-01-01', supersedes: undefined, final: { ok: true, assistantMessage: 'Unrelated' } };
  const reload = await h.open(1);
  await h.drain();
  await until(reload.idle, 'Retry recovery did not drain');
  assert.equal(current().nativeRequestId, h.run.id);
  assert.notEqual(current().status, 'running');
  assert.equal(answers(current()).length, 1);
  assert.equal(h.stored().task, 'Peer follow-up');
  assert.ok(!h.session[prefix + h.run.id]);
  assert.ok(h.session[prefix + 'unrelated']);
  assert.ok(!current().events.some(event => event.detailStructured?.conclusion === 'Unrelated'));
  reload.close();
  await h.open(1);
  assert.equal(answers(current()).length, 1);
  assert.equal(h.stored().history.filter(item => item.result === summary).length, 1);
});

test('recovery keeps a long completed stream lossless before acknowledging its journal', async () => {
  const { h, owner, id, findRun, key } = await startTurn();
  const long = 'text '.repeat(12880) + 'END';
  h.native.onMessage.emit({ id, event: { type: 'codex.session.event', detail: { method: 'item/completed',
    params: { item: { id: 'long', type: 'agentMessage', text: long, phase: 'final_answer' } } } } });
  await h.drain();
  owner.tick(1000);
  await until(() => owner.idle() && findRun(h.stored()).events.some(event => event.title === long), 'Missing full stream');
  await collide(h, owner);
  await complete(h, owner, long);
  assert.ok(h.session[key]?.pendingRecovery);
  owner.close();
  const reload = await h.open(1);
  await until(() => !h.session[key] && reload.idle(), 'Long answer was not recovered');
  const ack = reload.messages.find(entry => entry.message.type.endsWith('/ack'));
  reload.close();
  const next = await h.open(1);
  await saveDraft(next, 'Continue after recovery');
  for (const record of [ack.atAck, h.stored()]) {
    const texts = findRun(record).events.map(event => event.detailStructured?.conclusion || event.title);
    assert.equal(texts.filter(text => text === long).length, 1, 'A compacted receipt must not replace a longer answer');
  }
});

test('an observer startup recheck cannot recover ahead of a delayed loss notice', async () => {
  const { h, owner, key, findRun } = await startTurn();
  const peer = await h.open(2);
  owner.close();
  // An actual new document can start up during the disconnect grace.
  const fresh = await h.open(3);
  const query = h.events.query;
  let deliver;
  h.events.query = () => new Promise(resolve => { deliver = () => resolve(query()); });
  await h.drain();
  assert.ok(h.session[key].ownerLost);
  const start = peer.messages.length;
  peer.tick(1000);
  await h.drain();
  await until(peer.idle, 'Observer recheck did not drain');
  assert.deepEqual(peer.messages.slice(start).filter(({ message }) => message.method?.startsWith('put')
    || message.type.endsWith('/ack')).map(({ message }) => message.method || message.type), []);
  assert.equal(findRun(h.stored()).status, 'running');
  assert.ok(h.session[key]);
  assert.notEqual(peer.card().dataset.status, 'running');
  deliver();
  await h.drain();
  assert.notEqual(peer.card().dataset.status, 'running');
  h.events.query = query;
  fresh.tick(1000);
  await until(() => fresh.idle() && !h.session[key], 'A fresh view could not recover the abandoned turn');
  assert.equal(findRun(h.stored()).status, 'interrupted');
  peer.tick(1000);
  await h.drain();
  await until(peer.idle, 'Terminal snapshot did not arrive');
  assert.notEqual(peer.card().querySelector('[data-run-status]').textContent, i18n.t('en', 'runOwnerLost'));
});

test('an owner-loss notice arriving before the running snapshot survives hydration', async () => {
  const h = fixture(), owner = await h.open(1);
  await saveDraft(owner, question);
  const peer = await h.open(2);
  owner.submit();
  await until(() => h.run, 'Native request missing');
  owner.tick(200);
  await until(() => h.stored()?.runs.some(run => run.nativeRequestId === h.run.id) && owner.idle(), 'No running snapshot');
  assert.ok(!peer.card());
  owner.close();
  await h.drain();
  assert.equal(h.notices.length, 1);
  const start = peer.messages.length;
  peer.tick(1000);
  await h.drain();
  await until(peer.idle, 'Observer did not finish its first recheck');
  assert.ok(!peer.messages.slice(start).some(({ message }) => message.method?.startsWith('put') || message.type.endsWith('/ack')));
  peer.tick(1500);
  await until(() => peer.card() && peer.idle(), 'Observer did not hydrate the shared record');
  assert.equal(peer.card().querySelector('[data-run-status]').textContent, i18n.t('en', 'runOwnerLost'));
  assert.ok(!peer.messages.slice(start).some(({ message }) => message.method?.startsWith('put') || message.type.endsWith('/ack')));
});

test('an unrelated third-tab draft cannot revive a lost running indicator', async () => {
  const { h, owner } = await startTurn();
  const peer = await h.open(2), third = await h.open(3);
  owner.close();
  await h.drain();
  assert.notEqual(peer.card().dataset.status, 'running');
  await saveDraft(third, 'Other tab draft');
  peer.tick(400);
  await until(() => peer.draft === 'Other tab draft' && peer.idle(), 'Third-tab change did not arrive');
  assert.notEqual(peer.card().dataset.status, 'running');
  assert.equal(peer.card().querySelector('[data-run-status]').textContent, i18n.t('en', 'runOwnerLost'));
});

test('later verified saves release every quota failure journal across 18 turns', async () => {
  const { h, owner } = await startTurn();
  for (let index = 0; index < 18; index++) {
    if (index) {
      const previous = h.run;
      owner.type('Next question ' + index);
      owner.submit();
      await until(() => h.run !== previous, 'The next turn could not start');
    }
    const { id, params } = h.run;
    owner.options.failure = { code: 'storage_quota_exceeded', message: 'Quota exceeded' };
    await complete(h, owner);
    assert.ok(h.session[prefix + id]?.pendingRecovery);
    owner.options.failure = null;
    await saveDraft(owner, 'Save after freeing space ' + index);
    await h.drain();
    assert.equal(answers(h.stored().runs.find(run => run.id === params.clientRunId))?.length, 1);
    assert.equal(Boolean(h.session[prefix + id]), false);
    assert.deepEqual(owner.toasts(), []);
  }
});

function seedPending(h, count) {
  for (let i = 0; i < count; i++) {
    const at = new Date(1700000000000 + i).toISOString();
    h.session[prefix + i] = { accountScopeId, projectKey: projectId, sessionId: 'absent', clientRunId: 'run-' + i,
      requestId: String(i), createdAt: at, updatedAt: at, ownerLost: true, pendingRecovery: true, terminal: true,
      events: [], final: { ok: true, assistantMessage: 'Saved answer ' + i } };
  }
}

test('an overfull recovery inventory evicts the oldest pending journals visibly and never refuses dispatch', async () => {
  const h = fixture();
  seedPending(h, 22);
  const owner = await h.open(1);
  owner.type(question);
  owner.submit();
  await until(() => h.run || owner.toasts().some(item => item.toastKey === 'bgsw-journal-capacity'), 'Dispatch stalled');
  assert.ok(h.run);
  const { journals } = await journalList(owner);
  assert.equal(journals.length, 16);
  assert.equal(journals[0].requestId, '6');
  assert.equal(Boolean(h.session[prefix + '0']), false);
  assert.ok(owner.toasts().some(item => item.sticky === 'true' && item.toastKey === 'bgsw-journal-evicted'));
});

test('a scoped journal list never exposes an account-less legacy answer', async () => {
  const h = fixture();
  seedPending(h, 18);
  delete h.session[prefix + '0'].accountScopeId;
  for (let i = 1; i <= 16; i++) h.session[prefix + i].accountScopeId = 'different-account';
  h.session[prefix + '17'].projectKey = 'different-project';
  const owner = await h.open(1);
  const response = await journalList(owner);
  assert.deepEqual(response.journals, []);
  owner.type(question);
  owner.submit();
  await until(() => h.run, 'Unrelated identities consumed this project’s capacity');
});

test('a pre-dispatch conflict and terminal conflict share one dismissible run notice', async () => {
  const h = fixture();
  const owner = await h.open(1, { holdSnapshot: true });
  await saveDraft(owner, question);
  owner.submit();
  await until(() => owner.options.resume, 'Project snapshot was not requested');
  owner.tick(200);
  await until(owner.idle, 'Initial save did not drain');
  const peer = await h.open(2);
  await saveDraft(peer, 'Peer follow-up');
  await saveDraft(owner, 'Different draft');
  await until(() => owner.messages.some(entry => entry.response?.error?.code === 'shared_session_conflict'),
    'Expected an early conflict');
  owner.options.resume();
  await until(() => h.run, 'Native request missing');
  await complete(h, owner);
  const keys = owner.toasts().map(item => item.toastKey);
  assert.deepEqual(keys, ['bgsw-save-conflict:' + h.run.params.clientRunId]);
  await saveDraft(owner, 'Peer follow-up');
  await until(() => !h.session[prefix + h.run.id], 'Journal still pending after save');
  assert.deepEqual(owner.toasts(), []);
});

const linkAnswer = 'See [a paper](https://example.org/paper?id=1#part) and http://example.org/more.';
const conclusions = run => run?.events.filter(event => event.kind === 'report').map(event => event.detailStructured?.conclusion);

test('URL answers survive a normal save and a conflicting reload with a single authoritative receipt', async () => {
  const ordinary = await startTurn();
  await complete(ordinary.h, ordinary.owner, linkAnswer);
  assert.ok(conclusions(ordinary.findRun(ordinary.h.stored())).includes(linkAnswer));
  const { h, owner, key, findRun } = await startTurn();
  await collide(h, owner);
  await complete(h, owner, linkAnswer);
  const pending = structuredClone(h.session[key]);
  owner.close();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt === 1) h.session[key] = pending; // A lost acknowledgement after a durable commit.
    const reload = await h.open(1);
    await h.drain();
    await until(reload.idle, 'URL receipt did not settle');
    assert.ok(!h.session[key]);
    assert.notEqual(reload.card().dataset.status, 'running');
    assert.equal(conclusions(findRun(h.stored())).filter(text => text === linkAnswer).length, 1);
    assert.equal(reload.messages.filter(entry => entry.message.type.endsWith('/ack')).length, attempt === 2 ? 0 : 1);
    assert.equal(findRun(h.stored()).finishedAt, pending.updatedAt);
    reload.close();
  }
});

test('a later successful URL save cleans up a quota journal using the stored answer projection', async () => {
  const { h, owner, key, findRun } = await startTurn();
  owner.options.failure = { code: 'storage_quota_exceeded', message: 'Quota exceeded' };
  await complete(h, owner, linkAnswer);
  assert.ok(h.session[key]?.pendingRecovery);
  owner.options.failure = null;
  await saveDraft(owner, 'Space available');
  assert.ok(!h.session[key]);
  assert.ok(conclusions(findRun(h.stored())).includes(linkAnswer));
  assert.deepEqual(owner.toasts(), []);
});

async function fullHistory() {
  const { h, owner } = await startTurn();
  await complete(h, owner);
  owner.close();
  h.editStored(session => {
    session.runs = Array.from({ length: 20 }, (_, index) => ({
      ...session.runs[0], id: 'old-' + index, nativeRequestId: 'old-request-' + index
    }));
  });
  return h;
}

test('full history retains the submitted run during preparation and 24 pending journals do not block dispatch', async () => {
  const h = await fullHistory();
  const original = h.stored().runs, { id } = h.run;
  seedPending(h, 24);
  const next = await h.open(1, { holdSnapshot: true });
  next.type('Start another turn');
  next.submit();
  await until(() => next.options.resume || next.toasts().some(item => item.toastKey === 'bgsw-journal-capacity'),
    'The next submission did not reach preparation');
  next.tick(300);
  await h.drain();
  await until(next.idle, 'Pre-dispatch save did not settle');
  assert.deepEqual(h.stored().runs.slice(0, -1).map(run => run.id), original.slice(1).map(run => run.id));
  assert.ok(h.stored().runs.slice(0, -1).every(run => answers(run).length === 1));
  assert.equal(h.stored().runs.at(-1).task, 'Start another turn');
  assert.equal(h.stored().runs.at(-1).status, 'running');
  assert.ok(next.toasts().some(item => item.toastKey === 'bgsw-journal-evicted'));
  next.options.resume();
  await until(() => h.run.id !== id, 'New dispatch was blocked');
  assert.equal(h.stored().runs.length, 20);
});

for (const queued of [false, true]) {
  test('reload at 20 runs recovers the ' + (queued ? 'promoted follow-up' : 'submitted draft') + ' during preparation', async () => {
    const h = await fullHistory();
    const owner = await h.open(1);
    const prompt = 'Explain the second definition';
    let itemId;
    if (queued) {
      const previous = h.run;
      owner.type('First question');
      owner.submit();
      await until(() => h.run !== previous, 'First question did not start');
      owner.type(prompt);
      owner.submit();
      owner.tick(300);
      await until(() => owner.idle() && h.stored().pendingInputs?.[0]?.text === prompt, 'Follow-up was not saved');
      itemId = h.stored().pendingInputs[0].id;
      owner.options.holdSnapshot = true;
      await complete(h, owner);
    } else {
      await saveDraft(owner, prompt);
      assert.equal(h.stored().task, prompt);
      owner.options.holdSnapshot = true;
      owner.submit();
    }
    await until(() => owner.options.resume, 'Project snapshot was not requested');
    owner.tick(300);
    await h.drain();
    await until(owner.idle, 'Preparation save did not settle');
    assert.equal(h.stored().task, '');
    assert.equal(h.stored().pendingInputs.length, 0);
    assert.equal(h.stored().runs.length, 20);
    owner.close();
    await h.drain();
    // Let the startup-owner grace expire without waiting a real minute.
    h.editStored(session => { session.runs.at(-1).startedAt = '2020-01-01T00:00:00.000Z'; });
    const reload = await h.open(1);
    await h.drain();
    await until(reload.idle, 'Interrupted preparation did not settle');
    const recovered = h.stored().runs.filter(run => run.task === prompt);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].status, 'interrupted');
    assert.equal(recovered[0].nativeRequestId, '');
    if (queued) {
      assert.equal(recovered[0].queueItemId, itemId);
      const handoff = owner.messages.find(({ message }) => message.meta?.queueTombstones?.[itemId]).atRemoval;
      assert.equal(handoff.pendingInputs[0].status, 'claimed');
      assert.equal(handoff.runs.at(-1).queueItemId, itemId, 'The run must already be durable when the claim is removed');
    }
  });
}

test('reload at 20 runs retains a failed project snapshot attempt', async () => {
  const h = await fullHistory();
  const owner = await h.open(1, { failSnapshot: true });
  const prompt = 'Explain the failed snapshot';
  await saveDraft(owner, prompt);
  owner.submit();
  await until(() => owner.released.size && owner.idle(), 'The failed snapshot did not settle');
  owner.close();
  const reload = await h.open(1);
  const saved = await reload.read(h.run.params.clientSessionId);
  assert.equal(saved.runs.length, 20);
  assert.equal(saved.runs.at(-1).task, prompt);
  assert.equal(saved.runs.at(-1).status, 'failed');
});

test('a terminal conflict with no free history slot does not promise recovery on reload', async () => {
  const h = await fullHistory();
  const owner = await h.open(1), previous = h.run;
  await saveDraft(owner, 'Question without a saved run');
  owner.submit();
  await until(() => h.run !== previous, 'The new turn did not dispatch');
  owner.options.failure = { code: 'shared_session_conflict', message: 'Concurrent save' };
  await complete(h, owner);
  await h.drain();
  assert.ok(h.session[prefix + h.run.id]?.pendingRecovery);
  assert.ok(!h.stored().runs.some(run => run.id === h.run.params.clientRunId));
  const notice = owner.toasts().find(item => item.toastKey === 'bgsw-save-conflict:' + h.run.params.clientRunId);
  assert.ok(notice?.status === 'failed' && notice.baseText !== i18n.t('en', 'terminalSaveConflict'));
});

test('a delayed unlocked history read cannot suppress the terminal conflict notice', async () => {
  const h = await fullHistory();
  const owner = await h.open(1), previous = h.run;
  await saveDraft(owner, 'Question without a saved run');
  owner.submit();
  await until(() => h.run !== previous, 'The new turn did not dispatch');
  await collide(h, owner);
  const { id, params: { clientRunId, clientSessionId } } = h.run;
  owner.options.holdUnlockedGet = clientSessionId;
  h.native.onMessage.emit({ id, ok: true, result: { assistantMessage: answer, syncChanges: [] } });
  await until(() => owner.options.resumeGet, 'No unlocked history read after the conflict');
  assert.ok(h.session[prefix + id]?.pendingRecovery);
  assert.ok(!h.stored().runs.some(run => run.id === clientRunId));
  const notice = () => owner.toasts().find(item => item.toastKey === 'bgsw-save-conflict:' + clientRunId);
  assert.equal(notice()?.status, 'warning');
  owner.tick(1500);
  await h.drain();
  assert.equal(notice()?.status, 'failed');
  assert.equal(notice().sticky, 'true');
  assert.match(notice().baseText, /copy .*before closing/i);
  owner.options.resumeGet();
  await until(owner.idle, 'The delayed read did not drain');
  assert.equal(notice()?.status, 'failed');
});

async function retryThread({ restart = false, peerThread = '' } = {}) {
  const { h, owner, id } = await startTurn();
  await complete(h, owner, 'Earlier response', 'failed-thread');
  owner.type('Continue');
  owner.submit();
  await until(() => h.run.id !== id, 'Missing resumed request');
  const first = h.run;
  owner.tick(200);
  await until(() => h.stored().runs.at(-1)?.nativeRequestId === first.id && owner.idle(), 'Missing durable R1');
  const peer = await collide(h, owner);
  h.native.onMessage.emit({ id: first.id, ok: false, error: { code: 'thread_resume_failed', message: 'Invalid thread' } });
  await h.drain();
  if (restart) h.restart(owner, peer);
  owner.confirm();
  await until(() => h.run.id !== first.id, 'Missing replacement request');
  h.native.onMessage.emit({ id: h.run.id, event: { type: 'codex.turn.bound',
    detail: { threadId: 'new-thread', turnId: 'turn-2' } } });
  await h.drain();
  await complete(h, owner, answer, 'new-thread');
  assert.equal(h.stored().runs.at(-1).nativeRequestId, first.id);
  if (peerThread) h.editStored(session => { session.codexThreadId = peerThread; });
  owner.close();
  const reload = await h.open(1);
  await h.drain();
  await until(reload.idle, 'Retry recovery did not settle');
  return { h, reload };
}

test('worker reconstruction during the new-thread prompt preserves authenticated retry provenance', async () => {
  const { h } = await retryThread({ restart: true });
  const last = h.stored().runs.at(-1);
  assert.equal(last.nativeRequestId, h.run.id);
  assert.notEqual(last.status, 'running');
  assert.equal(answers(last).length, 1);
  assert.ok(!h.session[prefix + h.run.id]);
});

test('retry recovery advances the failed thread and preserves a genuinely newer peer thread', async () => {
  for (const peerThread of ['', 'peer-thread']) {
    const { h, reload } = await retryThread({ peerThread });
    assert.equal(h.stored().codexThreadId, peerThread || 'new-thread');
    assert.equal(h.stored().runs.at(-1).interruptedDraft.threadId, 'new-thread');
    const previous = h.run;
    reload.type('Follow up');
    reload.submit();
    await until(() => h.run !== previous, 'Follow-up did not start');
    assert.equal(h.run.params.threadId, peerThread || 'new-thread');
  }
});

test('overflow is visible and a 131603-character stream has only one partial projection and no full receipt', async () => {
  const { h, owner, id, findRun, key } = await startTurn();
  const long = 'text '.repeat(26320) + 'END';
  h.native.onMessage.emit({ id, event: { type: 'codex.session.event', detail: { method: 'item/completed',
    params: { item: { id: 'long', type: 'agentMessage', text: long, phase: 'final_answer' } } } } });
  await h.drain();
  owner.tick(1000);
  await until(() => owner.idle() && findRun(h.stored()).events.some(event => event.title.length === 131072), 'Missing stream');
  await collide(h, owner);
  await complete(h, owner, long);
  assert.equal(h.session[key]?.final?.answerTruncated, true);
  assert.ok(owner.toasts().some(item => item.toastKey?.startsWith('bgsw-truncated:')));
  owner.close();
  const reload = await h.open(1);
  await h.drain();
  await until(reload.idle, 'Overflow recovery did not drain');
  assert.equal(findRun(h.stored()).events.filter(event =>
    (event.detailStructured?.conclusion || event.title).length >= 131071).length, 1);
  assert.ok(!reload.messages.some(entry => entry.message.type.endsWith('/ack')));
  assert.ok(h.session[key] && reload.toasts().some(item => item.toastKey?.startsWith('bgsw-truncated:')));
});

test('a terminal shared record replaces an owner-loss notice without hydrating the observer draft', async () => {
  const { h, owner } = await startTurn();
  const peer = await h.open(2);
  h.events.onUpdated.emit(1, { url: new URL('/project', url).href });
  await h.drain();
  assert.equal(peer.card().dataset.status, 'interrupted');
  peer.type('Unsaved local draft');
  const start = peer.messages.length;
  const query = h.events.query;
  let deliver;
  h.events.query = () => new Promise(resolve => { deliver = () => resolve(query()); });
  h.events.onUpdated.emit(1, { url });
  h.events.query = query;
  await complete(h, owner);
  peer.tick(400);
  await h.drain();
  await until(peer.idle, 'Observer did not drain');
  assert.equal(peer.card().dataset.status, 'completed');
  assert.equal(peer.draft, 'Unsaved local draft');
  assert.ok(!peer.messages.slice(start).some(({ message }) => message.method?.startsWith('put') || message.type.endsWith('/ack')));
  deliver();
});

async function disconnectBeforeTerminalSave() {
  const turn = await startTurn();
  const { h, owner, key, id, findRun } = turn;
  h.editStored(session => { findRun(session).startedAt = '2020-01-01T00:00:00.000Z'; });
  owner.options.holdTerminal = true;
  h.native.onMessage.emit({ id, event: { type: 'codex.session.event', detail: { method: 'item/completed',
    params: { item: { id: 'answer', type: 'agentMessage', text: answer, phase: 'final_answer' } } } } });
  await h.drain();
  h.native.onMessage.emit({ id, ok: true, result: { assistantMessage: answer, syncChanges: [] } });
  await until(() => owner.options.terminalHeld, 'The terminal save was not attempted');
  assert.ok(h.session[key].terminal && !h.session[key].ownerLost);
  owner.close();
  return turn;
}

for (const late of [false, true]) {
  test(late ? 'a verified late answer replaces an orphan placeholder exactly once'
    : 'a fresh page during disconnect grace waits for the terminal answer and recovers it once', async () => {
    const { h, key, id, findRun } = await disconnectBeforeTerminalSave();
    let delayed;
    if (late) {
      await h.drain();
      delayed = h.session[key];
      delete h.session[key];
      h.restart();
    }
    const fresh = await h.open(1);
    await until(fresh.idle, 'Initial inventory did not settle');
    if (late) {
      assert.equal(findRun(h.stored()).interruptedDraft.reason, 'extension_reloaded');
      h.session[key] = delayed;
    } else {
      assert.equal(h.session[key].ownerLost, false);
      assert.equal(findRun(h.stored()).status, 'running');
      await h.drain();
    }
    assert.equal(h.session[key].ownerLost, true);
    fresh.tick(1000);
    await h.drain();
    await until(fresh.idle, 'Recovery recheck did not settle');
    const acks = fresh.messages.filter(({ message }) => message.type.endsWith('/ack') && message.requestId === id);
    assert.equal(acks.length, 1);
    assert.equal(answers(findRun(acks[0].atAck)).length, 1);
    assert.ok(!h.session[key]);
    fresh.close();
    await h.open(1);
    const record = findRun(h.stored());
    assert.equal(record.status, 'interrupted');
    assert.equal(answers(record).length, 1);
    assert.deepEqual(conclusions(record), [answer]);
    assert.equal(h.stored().history.filter(row => row.result === summary).length, 1);
  });
}

test('withheld legacy bodies cannot pin orphaned runs after live-owner inventory', async () => {
  const { h, owner, key, findRun } = await startTurn();
  owner.close();
  await h.drain();
  h.editStored(session => { findRun(session).startedAt = '2020-01-01T00:00:00.000Z'; });
  delete h.session[key].accountScopeId;
  h.session[key].final = { ok: true, assistantMessage: 'Private legacy answer' };
  h.restart();
  const reload = await h.open(1);
  await h.drain();
  await until(reload.idle, 'Orphan recovery did not drain');
  assert.equal(findRun(h.stored()).status, 'interrupted');
  assert.ok(!JSON.stringify(reload.messages).includes('Private legacy answer'));
  assert.ok(h.session[key]);
});

test('failed terminal journal writes never promise that reload can recover the answer', async () => {
  const { h, owner, key, id } = await startTurn();
  await collide(h, owner);
  let writes = 0;
  const save = h.journalStore.set;
  h.journalStore.set = async patch => {
    if (patch[key]?.terminal) { writes++; throw new Error('Quota exceeded'); }
    await save(patch);
  };
  await complete(h, owner);
  await h.drain();
  assert.ok(writes > 0 && writes <= 2);
  assert.ok(!h.session[key]?.pendingRecovery);
  assert.ok(owner.toasts().some(item => item.sticky === 'true' && /unavailable/i.test(item.baseText)));
  assert.ok(!owner.toasts().some(item => item.baseText === i18n.t('en', 'terminalSaveConflict')));
  assert.ok(!owner.messages.some(entry => entry.message.type.endsWith('/ack') && entry.message.requestId === id));
});

test('normal overflow keeps one clipped answer and never issues a full journal acknowledgement', async () => {
  const { h, owner, id, findRun, key } = await startTurn();
  const long = 'text '.repeat(26320) + 'END';
  h.native.onMessage.emit({ id, event: { type: 'codex.session.event', detail: { method: 'item/completed',
    params: { item: { id: 'long', type: 'agentMessage', text: long, phase: 'final_answer' } } } } });
  await h.drain();
  await complete(h, owner, long);
  const texts = findRun(h.stored()).events.map(event => event.detailStructured?.conclusion || event.title);
  assert.equal(texts.filter(text => text.length === 131072).length, 1);
  assert.ok(owner.toasts().some(item => item.toastKey?.startsWith('bgsw-truncated:')));
  assert.ok(h.session[key]?.final?.answerTruncated);
  assert.ok(!owner.messages.some(entry => entry.message.type.endsWith('/ack')));
});

test('a missing pending marker on readback also suppresses the recovery promise', async () => {
  const { h, owner, key } = await startTurn();
  await collide(h, owner);
  const save = h.journalStore.set;
  h.journalStore.set = async patch => {
    if (!patch[key]?.pendingRecovery) await save(patch);
  };
  await complete(h, owner);
  await h.drain();
  assert.ok(h.session[key].terminal && !h.session[key].pendingRecovery);
  assert.ok(owner.toasts().some(item => item.sticky === 'true' && /unavailable/i.test(item.baseText)));
});
