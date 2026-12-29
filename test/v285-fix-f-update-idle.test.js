'use strict';

const assert = require('node:assert/strict');
const { createHash, webcrypto: crypto } = require('node:crypto');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { createNetwork, event } = require('./_helpers/sharedSessionServiceHarness');
const { createDom } = require('./_helpers/v285FixbRuntime');
const { mergeValue } = require('../extension/src/backgroundSharedSessions');
const SessionState = require('../extension/src/shared/sessionState');
const manifest = require('../extension/manifest.json');
const Compatibility = require('../extension/src/shared/compatibility');
const source = file => fs.readFileSync(require.resolve('../extension/' + file), 'utf8');
const bundle = new vm.Script(source('src/content/generated/content.bundle.js'));
const projectId = '0123456789abcdef01234567';
const url = 'https://www.overleaf.com/project/' + projectId;
const email = 'test@example.org';
const accountScopeId = createHash('sha256').update(email).digest('hex').slice(0, 16);
const tick = () => new Promise(resolve => setImmediate(resolve));

async function until(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(message);
    await tick();
  }
}

// Stable composer controls and toast buttons for the actual content bundle.
// Supply the read-only page RPCs independently of answer persistence.
function page() {
  const controls = new Map(), document = {};
  function control(selector) {
    if (selector === '[data-writing-style-settings]') return null;
    if (!controls.has(selector)) controls.set(selector, element('div'));
    return controls.get(selector);
  }
  function element(tag) {
    const events = new Map(), attributes = new Map();
    const node = {
      ownerDocument: document, tagName: tag.toUpperCase(), dataset: {}, style: { setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, toggle() {}, contains: key => node.className?.split(' ').includes(key) },
      value: '', hidden: true, textContent: '', children: [], options: [], isConnected: true,
      setAttribute: (name, value) => attributes.set(name, value), removeAttribute: name => attributes.delete(name),
      getAttribute: name => attributes.get(name) ?? null, matches: () => false,
      querySelector: control, querySelectorAll: () => [], closest: () => null, contains: () => false,
      append(...nodes) {
        for (const item of nodes) if (item?.tagName) {
          item.remove(); item.parentElement = this; this.children.push(item); item.onload?.();
        }
      },
      get childNodes() { return this.children; },
      get firstChild() { return this.children[0]; }, get firstElementChild() { return this.children[0]; },
      get lastChild() { return this.children.at(-1); },
      appendChild(item) { this.append(item); return item; }, cloneNode: () => element(tag),
      get nextSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1]; },
      insertBefore(item, before) {
        if (!before) return this.append(item);
        item.remove();
        item.parentElement = this;
        this.children.splice(this.children.indexOf(before), 0, item);
      },
      prepend() {}, after() {}, before() {}, focus() {}, select() {}, replaceWith() {},
      replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
      remove() {
        if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(item => item !== this);
        this.parentElement = null;
      },
      getBoundingClientRect: () => ({ width: 380, height: 40, top: 0, bottom: 40 }),
      addEventListener(type, fn) { if (!events.has(type)) events.set(type, event()); events.get(type).addListener(fn); },
      removeEventListener(type, fn) { events.get(type)?.removeListener(fn); },
      emit(type, fields = {}) { events.get(type)?.emit({ type, target: this, preventDefault() {}, ...fields }); }
    };
    if (tag === 'dialog') document.dialog = node;
    return node;
  }
  Object.assign(document, element('document'), {
    compatMode: 'CSS1Compat', dispatchEvent() {}, documentElement: element('html'), body: element('body'),
    createElement: element, createElementNS: (_, tag) => element(tag),
    createTextNode: text => Object.assign(element('text'), { textContent: text }),
    createDocumentFragment: () => element('fragment'), getElementById: () => null,
    querySelector: selector => selector.includes('ol-user-email') ? { getAttribute: () => email } : null
  });
  const window = { ...element('window'), document, location: new URL(url), innerWidth: 1200, navigator: {},
    requestAnimationFrame: () => 1, cancelAnimationFrame() {}, history: { pushState() {}, replaceState() {} },
    postMessage({ id, method }) {
      const result = method === 'waitForSaveState' ? { ok: true, state: 'verified_saved' }
        : method !== 'getProjectSnapshot' ? { ok: true } : { ok: true, id: projectId, files: [{
          path: 'main.tex', kind: 'text', source: 'overleaf-zip', content: 'A short example. '.repeat(20)
        }], capabilities: { fullProjectSnapshot: true } };
      queueMicrotask(() => window.emit('message', { source: window.window, origin: window.location.origin,
        data: { source: 'codex-overleaf/page', id, result, pageBridgeVersion: manifest.version,
          pageBridgeRevision: window.CodexOverleafPageRpcContract.REVISION } }));
    }
  };
  document.defaultView = window;
  return window;
}

function siteDb() {
  function request(result) {
    const req = { result };
    queueMicrotask(() => req.onsuccess?.({ target: req }));
    return req;
  }
  return { open: () => request({ transaction() {
    const tx = { objectStore: () => ({
      get: () => request(), put: record => request(record.id), getAll: () => request([]), clear: () => request()
    }) };
    setImmediate(() => tx.oncomplete?.());
    return tx;
  } }) };
}

// The worker writes real terminal journals to the in-memory session store.
// Inject a conflict at the shared put boundary and a separate storage failure.
async function runAnswer({ conflict = false, failJournal = false, holdHistory = false, answer = 'Full answer',
  nativeError, streamPhase, streamEvents, beforeRetry, saveAttempt, fullHistory = false, locale = 'en' } = {}) {
  const { db, chromeApi, local } = createNetwork();
  db.seed('migrations', { accountScopeId, origin: new URL(url).origin, complete: true });
  local.codexOverleafPrefs = { locale, loadCodexLocalSkills: false, loadCodexOverleafSkills: false, preloadProjectContext: false };
  const session = {}, timers = new Map(), onMessage = event();
  const reads = { history: 0, inventory: 0 };
  let run, retained, released, resumeHistory, finishing = false, failedWrites = 0, now = Date.now();
  const native = { onMessage: event(), onDisconnect: event(), postMessage(request) {
    if (request.method === 'codex.run') { run = request; return; }
    const result = request.method === 'bridge.ping' ? { version: manifest.version,
      protocolVersion: Compatibility.EXTENSION_PROTOCOL_VERSION,
      capabilities: Object.fromEntries(Compatibility.REQUIRED_CAPABILITIES.map(key => [key, true])) } : {};
    queueMicrotask(() => native.onMessage.emit({ id: request.id, ok: true, result }));
  } };
  const storage = { ...chromeApi.storage, local: {
    ...chromeApi.storage.local,
    async get(keys, callback) {
      const result = await chromeApi.storage.local.get(keys);
      callback?.(result);
      return result;
    }
  }, session: {
    async get(keys) {
      return structuredClone(keys == null ? session : Object.fromEntries([keys].flat().map(k => [k, session[k]])));
    },
    async set(patch) {
      if (failJournal && Object.values(patch).some(item => item.terminal)) {
        failedWrites++;
        throw new Error('Quota exceeded');
      }
      Object.assign(session, structuredClone(patch));
    },
    async remove(key) { delete session[key]; }
  } };
  const extension = 'chrome-extension://' + chromeApi.runtime.id + '/';
  const runtime = { id: chromeApi.runtime.id, getManifest: () => manifest, getURL: file => extension + file,
    onMessage: event(), onConnect: event(), connectNative: () => native };
  const sender = { id: runtime.id, tab: { id: 1, url }, url, frameId: 0, documentId: crypto.randomUUID() };
  const peer = { ...sender, tab: { id: 2, url }, documentId: crypto.randomUUID() };
  const send = (message, from = sender) => new Promise(resolve => runtime.onMessage.emit(structuredClone(message), from, resolve));
  const globals = { crypto, console, URL, Event, TextEncoder, TextDecoder, Blob, AbortController, structuredClone,
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} };
  const chrome = { storage, runtime, tabs: { onRemoved: event(), onUpdated: event(), query: async () => [sender.tab],
    sendMessage: (_id, message) => new Promise(resolve => { onMessage.emit(message, { id: runtime.id }, resolve); resolve(); }) } };
  const worker = vm.createContext({ ...globals, chrome, indexedDB: db.indexedDB, IDBKeyRange: db.ranges,
    importScripts: file => vm.runInContext(source('src/' + file.replace(extension + 'src/', '')), worker) });
  vm.runInContext(source('src/background.js'), worker);
  const tab = { ...runtime, onMessage,
    connect({ name }, from = sender) {
      const client = { name, onMessage: event(), onDisconnect: event() };
      const server = { ...client, sender: from, onMessage: event() };
      client.postMessage = value => queueMicrotask(() => {
        server.onMessage.emit(structuredClone(value));
        if (value.type === 'release') released = value.requestId;
      });
      server.postMessage = value => queueMicrotask(() => {
        if (value.type === 'retained') retained = value;
        client.onMessage.emit(structuredClone(value));
      });
      client.disconnect = server.disconnect = () => client.onDisconnect.emit();
      runtime.onConnect.emit(server);
      return client;
    },
    sendMessage(message) {
      if (finishing && conflict && ['put', 'put-compressed'].includes(message.method)) {
        const code = fullHistory ? 'storage_quota_exceeded' : 'shared_session_conflict';
        return Promise.resolve({ ok: false, error: { code, message: 'Terminal save failed' } });
      }
      if (message.type === 'codex-overleaf/run-journal/list') reads.inventory++;
      if (message.method === 'get' && !message.lockToken) {
        reads.history++;
        if (reads.failure) return Promise.reject(new Error('Shared history unavailable'));
        if (reads.malformed) return send(message).then(response => {
          response.result.runs = reads.malformed;
          return response;
        });
      }
      if (holdHistory && !resumeHistory && retained?.ok && message.method === 'get' && !message.lockToken) {
        const snapshot = send(message);
        return new Promise(resolve => { resumeHistory = () => resolve(snapshot); });
      }
      return send(message);
    }
  };
  const window = page();
  const context = vm.createContext(Object.assign(window, globals, { indexedDB: siteDb(), chrome: { storage, runtime: tab },
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, delay) { timers.set(fn, delay); return fn; }, clearTimeout(fn) { timers.delete(fn); } }));
  window.window = vm.runInContext('globalThis', context);
  bundle.runInContext(context);
  await until(() => window.__codexOverleafLifecycle.getActiveProjectId() === projectId, 'Project not loaded');
  const task = window.querySelector('[data-task]');
  task.value = 'Explain the example';
  task.emit('input');
  window.querySelector('[data-composer-form]').emit('submit');
  await until(() => run, 'Native request missing');
  const record = () => db.peek('sessions', [accountScopeId, run.params.clientSessionId])?.record.runs
    .find(item => item.id === run.params.clientRunId);
  const toasts = () => window.querySelector('[data-toast-region]').children;
  const probe = () => new Promise(resolve => onMessage.emit({ type: 'codex-overleaf/update-idle-probe' }, { id: runtime.id }, resolve));
  const fireTimers = ms => {
    for (const [fn, delay] of [...timers]) if (delay <= ms) { timers.delete(fn); fn(); }
  };
  fireTimers(200);
  await until(() => record()?.nativeRequestId === run.id, 'Missing running snapshot');
  if (fullHistory) {
    const stored = db.peek('sessions', [accountScopeId, run.params.clientSessionId]);
    stored.record.runs = Array.from({ length: 20 }, (_, i) => ({ id: 'other-' + i, status: 'completed', events: [] }));
    db.seed('sessions', stored);
  }
  const emitStreams = async events => {
    for (const detail of events) {
      native.onMessage.emit({ id: run.id, event: { type: 'codex.session.event', detail } });
      await tick();
    }
  };
  if (beforeRetry) {
    const first = run;
    await emitStreams(beforeRetry);
    if (saveAttempt) {
      fireTimers(1000);
      await until(() => record()?.nativeEventSeq === beforeRetry.length, 'Missing first attempt stream snapshot');
    }
    native.onMessage.emit({ id: first.id, ok: false, error: { code: 'thread_resume_failed', message: 'Invalid thread' } });
    await until(() => window.document.dialog?.className === 'codex-plugin-confirm', 'Missing retry prompt');
    window.document.emit('keydown', { key: 'Enter' });
    await until(() => run.id !== first.id, 'Missing retry request');
    assert.equal(run.params.clientRunId, first.params.clientRunId);
    if (saveAttempt === 'retry') {
      fireTimers(200);
      await until(() => record()?.nativeRequestId === run.id, 'Missing snapshot before the first retry event');
    }
  }
  await emitStreams(streamEvents || (streamPhase ? [{ method: 'item/completed',
    params: { item: { id: 'message', type: 'agentMessage', text: answer, phase: streamPhase } } }] : []));
  finishing = true;
  native.onMessage.emit(nativeError ? { id: run.id, ok: false, error: nativeError }
    : { id: run.id, ok: true, result: { assistantMessage: answer, syncChanges: [] } });
  await until(() => released === run.id && (!conflict || retained), 'Run did not settle');
  await tick();
  if (failJournal) assert.ok(failedWrites > 0 && !retained.ok);
  if (holdHistory) await until(() => resumeHistory, 'Missing history check');
  else if (conflict && !nativeError) await until(() => toasts().some(item => item.dataset.status === 'failed'), 'Terminal warning missing');
  now += 31000;
  const children = node => node.children.flatMap(child => [child, ...children(child)]);
  const goTo = path => {
    window.location.pathname = path;
    sender.tab.url = sender.url = window.location.href;
    window.emit('popstate');
    fireTimers(0);
  };
  const confirmDeletion = async button => {
    button.emit('click', { stopPropagation() {} });
    await until(() => window.document.dialog?.className === 'codex-plugin-confirm', 'Missing deletion confirmation');
    window.document.dialog.children[0].children.at(-1).children.at(-1).emit('click');
  };
  const list = window.querySelector('[data-session-list]');
  const emptyList = () => !list.children.some(row => row.className === 'codex-session-row');
  return {
    record, toasts, probe, retained, fireTimers, session, reads,
    setStoredRuns(runs) {
      const stored = db.peek('sessions', [accountScopeId, run.params.clientSessionId]);
      stored.record.runs = runs;
      db.seed('sessions', stored);
    },
    workflow: () => window.querySelector('[data-run-events]').children.map(row => ({
      kind: row.dataset.kind, text: [row, ...children(row)].map(node => node.textContent).join('')
    })),
    get resumeHistory() { return resumeHistory; },
    pauseHistory() { holdHistory = true; },
    journal: () => session['codex-overleaf:run-journal:' + run.id],
    copyAction: () => toasts().flatMap(item => item.children).flatMap(item => item.children)
      .find(item => item.className === 'codex-toast-action'),
    async failPassiveRender() {
      const model = window.querySelector('[data-model]');
      let renders = 0, value = model.value;
      Object.defineProperty(model, 'value', {
        get: () => value,
        set(next) {
          if (++renders === 1) throw new Error('Synthetic passive render failure');
          value = next;
        }
      });
      storage.onChanged.emit({ 'codex-overleaf-shared-sessions-changed-v1': {
        newValue: { clientId: 'peer', accountScopeId, projectId }
      } }, 'local');
      fireTimers(250);
      await until(() => renders >= 2, 'Passive refresh did not render and roll back');
    },
    peerList: () => send({ type: 'codex-overleaf/run-journal/list', projectKey: projectId, accountScopeId }, peer),
    async peerRecovery() {
      const other = page();
      const client = { ...tab, onMessage: event(), connect: options => tab.connect(options, peer), sendMessage: msg => send(msg, peer) };
      const context = vm.createContext(Object.assign(other, globals, { indexedDB: siteDb(), chrome: { storage, runtime: client } }));
      other.window = vm.runInContext('globalThis', context);
      bundle.runInContext(context);
      await until(() => !this.journal() && record()?.status === 'interrupted', 'Peer did not replay and acknowledge the journal');
    },
    async deleteSession() {
      const button = list.children.flatMap(row => row.children).find(item => item.className === 'codex-session-delete');
      await confirmDeletion(button);
      await until(() => !record() && emptyList(), 'Session was not deleted');
    },
    async clearHistory(action) {
      if (action === 'settings') {
        await confirmDeletion(window.querySelector('[data-clear-all-history]'));
      } else {
        goTo('/project');
        const dashboard = window.querySelector('[data-recent-projects-root]');
        const button = () => children(dashboard).find(item => item.getAttribute(action) !== null);
        await until(button, 'Dashboard action missing');
        await confirmDeletion(button());
        await until(() => !record(), 'Dashboard did not delete the session');
        goTo('/project/' + projectId);
      }
      await until(() => !record() && emptyList() && window.__codexOverleafLifecycle.getActiveProjectId() === projectId,
        'Cleared history still present in the editor');
    },
    async navigate(beforeHydration) {
      const next = 'abcdef0123456789abcdef01';
      goTo('/project/' + next);
      if (beforeHydration) {
        assert.ok(list.children.some(row => row.className === 'codex-session-row'));
        await beforeHydration();
      }
      await until(() => window.__codexOverleafLifecycle.getActiveProjectId() === next
        && emptyList(), 'New project did not hydrate');
    },
    async stableProbe() { await probe(); now += 4000; return probe(); },
    saveComposer() {
      conflict = false;
      task.value = 'Next question';
      task.emit('input');
      task.emit('change');
    },
    async retrySave() {
      this.saveComposer();
      await until(() => record()?.status === 'completed' && !toasts().some(item => item.dataset.status === 'failed'), 'Save retry failed');
    }
  };
}

test('a failed terminal save and failed replay write block Managed reload until the warning is acknowledged', async () => {
  const h = await runAnswer({ conflict: true, failJournal: true });
  assert.equal(h.record().events.filter(event => event.kind === 'report').length, 0);
  const result = await h.stableProbe();
  assert.equal(result.saved, true);
  assert.ok(result.blockers.includes('unsaved_answer'));
  assert.equal(result.idle, false);
  const coordinator = {};
  vm.runInNewContext(source('bootstrap/updateStatus'), coordinator);
  const blockers = coordinator.CodexOverleafUpdateStatus.collectBlockers([result], { ok: true, result: { idle: true } });
  assert.ok(blockers.includes('unsaved_answer'));
  // An ordinary close can hide the toast, but the next probe must still offer the action.
  h.toasts().find(item => item.dataset.status === 'failed').children.find(item => item.className === 'codex-toast-close').emit('click');
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
  const action = h.copyAction();
  assert.ok(action);
  action.emit('click');
  const after = await h.probe();
  assert.ok(!after.blockers.includes('unsaved_answer'));
  assert.equal(after.idle, false, 'the editor save must become stable again');
  assert.equal((await h.stableProbe()).idle, true);
});

test('a later verified save of the same answer releases the update without a click', async () => {
  const h = await runAnswer({ conflict: true, failJournal: true });
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  await h.retrySave();
  assert.equal((await h.stableProbe()).idle, true);
});

test('a truncated terminal answer blocks reload even with a successful history write', async () => {
  const h = await runAnswer({ answer: 'text '.repeat(26320) + 'END' });
  assert.ok(h.record().events.some(event => event.detailStructured?.conclusion?.length === 131072));
  const result = await h.stableProbe();
  assert.ok(result.blockers.includes('unsaved_answer'));
  assert.equal(result.idle, false);
});

test('a rolled-back passive refresh cannot release the full answer after rendering a clipped record', async () => {
  const h = await runAnswer({ answer: 'text '.repeat(26320) + 'END' });
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
  await h.failPassiveRender();
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  assert.ok(h.copyAction());
});

test('saved answers allow updates without recovery reads', async () => {
  const saved = await runAnswer();
  assert.ok(saved.record().events.some(event => event.detailStructured?.conclusion === 'Full answer'));
  const before = { ...saved.reads };
  assert.equal((await saved.stableProbe()).idle, true);
  assert.deepEqual(saved.reads, before);
});

test('retention alone cannot release an answer, but acknowledging a copy can, without deleting the journal', async () => {
  const h = await runAnswer({ conflict: true });
  assert.equal(h.retained.ok, true);
  const before = h.reads.inventory;
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  assert.equal(h.reads.inventory, before);
  assert.ok(h.copyAction());
  h.copyAction().emit('click');
  assert.equal((await h.stableProbe()).idle, true);
  assert.ok(h.journal().pendingRecovery);
});

test('a retained quota failure journal cannot authorize reload into full history missing the run', async () => {
  const h = await runAnswer({ conflict: true, fullHistory: true });
  assert.equal(h.retained.ok, true);
  assert.equal(h.record(), undefined);
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  assert.ok(h.copyAction());
});

test('a retained journal cannot allow reload while the history check is pending or timed out', async () => {
  const h = await runAnswer({ conflict: true, holdHistory: true });
  assert.equal(h.retained.ok, true);
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  h.fireTimers(1500);
  await tick();
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
});

function fillJournal(h, createdAt = '2099-01-01T00:00:00.000Z') {
  for (let i = 0; i < 16; i++) {
    h.session['codex-overleaf:run-journal:' + i] = {
      accountScopeId, projectKey: projectId, sessionId: 'other', clientRunId: 'other-' + i, requestId: String(i),
      createdAt, ownerLost: true, pendingRecovery: true, terminal: true, events: []
    };
  }
}

test('eviction of a previously retained answer in this tab blocks a later update', async () => {
  const h = await runAnswer({ conflict: true });
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  fillJournal(h);
  h.fireTimers(900);
  await until(() => h.toasts().some(item => item.dataset.toastKey === 'bgsw-journal-evicted'), 'Missing eviction notice');
  await tick();
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
});

test('a peer can evict the only replay copy without notifying this tab', async () => {
  const h = await runAnswer({ conflict: true });
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  fillJournal(h);
  assert.equal((await h.peerList()).evicted, 1);
  assert.equal(h.journal(), undefined);
  assert.equal(h.record().status, 'running');
  const result = await h.probe();
  assert.equal(result.idle, false);
  assert.ok(result.blockers.includes('unsaved_answer'));
});

test('a peer eviction during the probe’s history read cannot allow reload', async () => {
  const h = await runAnswer({ conflict: true });
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  h.pauseHistory();
  const probe = h.probe();
  await until(() => h.resumeHistory, 'Probe did not start its history read');
  fillJournal(h);
  assert.equal((await h.peerList()).evicted, 1);
  assert.equal(h.journal(), undefined);
  h.resumeHistory();
  const result = await probe;
  assert.equal(result.idle, false);
  assert.ok(result.blockers.includes('unsaved_answer'));
});

test('a timed-out or rejected history read keeps the copy action until a verified local save', async () => {
  const h = await runAnswer({ conflict: true });
  h.pauseHistory();
  const probe = h.probe();
  await until(() => h.resumeHistory, 'Probe did not request shared history');
  h.fireTimers(1500);
  const result = await probe;
  assert.equal(result.idle, false);
  assert.ok(result.blockers.includes('unsaved_answer'));
  assert.ok(!result.blockers.includes('storage'));
  h.reads.failure = true;
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
  assert.ok(h.copyAction());
  h.reads.failure = false;
  await h.retrySave();
  h.resumeHistory();
  assert.equal((await h.stableProbe()).idle, true);
});

test('malformed persisted runs, reports and journal bodies cannot release an answer or reject the probe', async () => {
  const h = await runAnswer({ conflict: true });
  h.journal().final.assistantMessage = { wrong: true };
  h.reads.malformed = { wrong: true };
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
  h.reads.malformed = [null, { ...h.record(), events: [null, { kind: 'report', detailStructured: { conclusion: 42 } }] }];
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
  h.reads.malformed = [{ ...h.record(), events: { wrong: true } }];
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
  assert.ok(h.copyAction());
});

test('a matching report dropped by reload normalization cannot retire the copy warning', async () => {
  const h = await runAnswer({ conflict: true, failJournal: true });
  const report = { kind: 'report', detailStructured: { conclusion: 'Full answer' } };
  h.reads.malformed = [{ ...h.record(), status: 'interrupted', events: [report] }];
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
  assert.ok(h.copyAction());
  report.title = 'Recovered answer';
  assert.equal((await h.stableProbe()).idle, true);
  assert.ok(!h.copyAction());
});

test('a merged answer outside the last 20 runs cannot release the reload gate', async () => {
  const h = await runAnswer({ conflict: true, failJournal: true });
  const original = h.record();
  const recovered = { ...original, status: 'interrupted', events: [
    { kind: 'report', title: 'Recovered answer', detailStructured: { conclusion: 'Full answer' } }
  ] };
  const newer = Array.from({ length: 20 }, (_, i) => ({ id: 'newer-' + i, status: 'completed', events: [] }));
  const merged = mergeValue([original], [recovered, ...newer.slice(0, 19)], [original, newer[19]], 'runs');
  assert.equal(merged.length, 21);
  assert.ok(!SessionState.normalizeRuns(merged).some(run => run.id === original.id));
  h.setStoredRuns(merged);
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  assert.ok(h.copyAction());
  h.setStoredRuns(merged.slice(0, 20));
  assert.equal((await h.stableProbe()).idle, true);
  assert.ok(!h.copyAction());
});

test('an eviction notice does not inspect a malformed surviving journal or reject asynchronously', async () => {
  const h = await runAnswer({ conflict: true });
  h.journal().final.assistantMessage = 42;
  fillJournal(h, '2000-01-01T00:00:00.000Z');
  h.fireTimers(900);
  await until(() => h.toasts().some(item => item.dataset.toastKey === 'bgsw-journal-evicted'), 'Missing eviction notice');
  await tick();
  assert.ok(h.journal());
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
});

test('a local eviction keeps a probe blocked while it waits on shared history', async () => {
  const h = await runAnswer({ conflict: true });
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  h.pauseHistory();
  const probe = h.probe();
  await until(() => h.resumeHistory, 'Probe did not start its history read');
  fillJournal(h);
  h.fireTimers(900);
  await until(() => !h.journal(), 'Journal was not evicted');
  h.resumeHistory();
  assert.equal((await probe).idle, false);
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
  await h.navigate();
  assert.ok(!h.toasts().some(item => item.dataset.toastKey === 'bgsw-journal-evicted'
    || item.dataset.toastKey?.startsWith('bgsw-save-conflict:')));
});

test('eviction during a history read leaves an actionable warning before the next probe', async () => {
  const h = await runAnswer({ conflict: true, holdHistory: true });
  fillJournal(h);
  h.fireTimers(900);
  await until(() => h.toasts().some(item => item.dataset.toastKey === 'bgsw-journal-evicted'), 'Missing eviction notice');
  assert.equal(h.journal(), undefined);
  h.resumeHistory();
  await until(() => h.toasts().some(item => item.dataset.status === 'failed' && item.dataset.toastKey.startsWith('bgsw-save-conflict:')),
    'Missing terminal notice');
  assert.ok(h.copyAction());
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
});

for (const [eviction, locale] of [['peer', 'en'], ['local', 'zh']]) {
  test(eviction + ' eviction during the initial read keeps copy-first guidance after dismissal', async () => {
    const h = await runAnswer({ conflict: true, holdHistory: true, locale });
    fillJournal(h);
    if (eviction === 'peer') await h.peerList();
    else h.fireTimers(900);
    await until(() => !h.journal(), 'Journal was not evicted');
    h.resumeHistory();
    await until(h.copyAction, 'Missing copy action');
    const warning = () => h.toasts().find(item => item.dataset.toastKey?.startsWith('bgsw-save-conflict:'));
    const guidance = locale === 'en' ? /copy.*before.*reload/i : /(?:刷新.*前.*复制|先复制.*刷新)/;
    assert.match(warning().dataset.baseText, guidance);
    warning().children.find(item => item.className === 'codex-toast-close').emit('click');
    assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
    assert.match(warning().dataset.baseText, guidance);
  });
}

test('peer replay clears the copy warning despite the changed status and timestamps', async () => {
  const h = await runAnswer({ conflict: true, holdHistory: true });
  h.fireTimers(1500);
  await tick();
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  await h.peerRecovery();
  assert.ok(h.record().events.some(event => event.detailStructured?.conclusion === 'Full answer'));
  h.reads.failure = true;
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
  h.reads.failure = false;
  assert.equal((await h.stableProbe()).idle, true);
  assert.ok(!h.toasts().some(item => item.dataset.toastKey?.startsWith('bgsw-save-conflict:')));
});

test('a mismatched journal projection cannot release the warning before or after peer replay', async () => {
  const h = await runAnswer({ conflict: true });
  assert.equal(h.retained.ok, true);
  h.journal().final.assistantMessage = 'Different answer';
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  await h.peerRecovery();
  assert.ok(h.record().events.some(event => event.detailStructured?.conclusion === 'Different answer'));
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
});

test('confirmed session deletion retires the full-answer copy warning', async () => {
  const h = await runAnswer({ answer: 'text '.repeat(26320) + 'END' });
  assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
  await h.deleteSession();
  assert.equal((await h.stableProbe()).idle, true);
  assert.ok(!h.toasts().some(item => item.dataset.toastKey?.startsWith('bgsw-truncated:')));
});

for (const action of ['settings', 'data-session-delete-dash', 'data-project-clear']) {
  test('confirmed history removal through ' + action + ' releases the deleted answer', async () => {
    const h = await runAnswer({ answer: 'text '.repeat(26320) + 'END' });
    assert.ok((await h.probe()).blockers.includes('unsaved_answer'));
    await h.clearHistory(action);
    const reads = h.reads.history;
    const result = await h.stableProbe();
    assert.ok(!result.blockers.includes('unsaved_answer'));
    assert.equal(h.reads.history, reads);
    assert.ok(!h.copyAction());
  });
}

test('a replacement project does not display or count a previous project’s copy warning', async () => {
  const h = await runAnswer({ answer: 'text '.repeat(26320) + 'END' });
  const warning = () => h.toasts().find(item => item.dataset.toastKey?.startsWith('bgsw-truncated:'));
  warning().children.find(item => item.className === 'codex-toast-close').emit('click');
  await h.navigate(async () => {
    assert.ok((await h.probe()).blockers.includes('unsaved_answer'), 'Previous answer is still in memory');
    assert.ok(!warning());
  });
  const result = await h.stableProbe();
  assert.ok(!warning());
  assert.ok(!result.blockers.includes('unsaved_answer'));
});

test('an error-only Native response has no answer to protect even when both writes fail', async () => {
  const h = await runAnswer({ conflict: true, failJournal: true,
    nativeError: { code: 'provider_auth_rejected', message: 'Access rejected' } });
  assert.equal((await h.stableProbe()).idle, true);
  assert.ok(!h.copyAction());
});

test('only a final assistant stream warrants a copy action after a Native failure', async () => {
  const nativeError = { code: 'provider_auth_rejected', message: 'Access rejected' };
  const commentary = await runAnswer({ conflict: true, streamPhase: 'commentary', nativeError });
  assert.equal((await commentary.stableProbe()).idle, true);
  assert.ok(!commentary.copyAction());
  const final = await runAnswer({ conflict: true, streamPhase: 'final_answer', nativeError });
  assert.ok((await final.stableProbe()).blockers.includes('unsaved_answer'));
  assert.ok(final.copyAction());
});

test('a final stream stays visible beside an error notice unless the report includes the answer', async () => {
  const nativeError = { code: 'provider_auth_rejected', message: 'Access rejected' };
  for (const conflict of [false, true]) {
    const h = await runAnswer({ conflict, streamPhase: 'final_answer', nativeError });
    const rows = h.workflow();
    assert.deepEqual(rows.map(row => row.kind), ['message', 'notice']);
    assert.equal(rows[0].text, 'Full answer');
    assert.equal((await h.stableProbe()).blockers.includes('unsaved_answer'), conflict);
    assert.equal(Boolean(h.copyAction()), conflict);
  }
  const answer = 'First paragraph.\n\nSecond paragraph.';
  const success = await runAnswer({ streamPhase: 'final_answer', answer });
  assert.ok(success.record().events.some(event => event.detailStructured?.conclusion === answer));
  assert.ok(!success.workflow().some(row => row.kind === 'message'));
});

test('a final Markdown delta without an item snapshot appears only in the successful report', async () => {
  const answer = 'Summary  of changes:\n\n    first    line\n    second  line';
  const h = await runAnswer({ answer, streamEvents: [
    { method: 'item/agentMessage/delta', params: { itemId: 'answer', phase: 'final_answer', delta: answer } },
    { method: 'turn/completed', params: {} }
  ] });
  const report = h.record().events.find(event => event.kind === 'report');
  assert.equal(report.detailStructured.conclusion.replace(/\s+/g, ' '), answer.replace(/\s+/g, ' '));
  assert.ok(!h.workflow().some(row => row.kind === 'message'));
});

test('a retry reusing a commentary item ID protects its unphased answer after a Native failure', async () => {
  const h = await runAnswer({ conflict: true, failJournal: true,
    nativeError: { code: 'provider_auth_rejected', message: 'Access rejected' },
    beforeRetry: [
      { method: 'item/started', params: { item: { type: 'agentMessage', id: 'same', phase: 'commentary', text: '' } } },
      { method: 'item/agentMessage/delta', params: { itemId: 'same', delta: 'Checking files' } }
    ],
    streamEvents: [
      { method: 'item/completed', params: { item: { type: 'agentMessage', id: 'same', text: 'Answer from retry' } } }
    ] });
  assert.ok(h.workflow().some(row => row.kind === 'message' && row.text === 'Answer from retry'));
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  assert.ok(h.copyAction());
});

const priorCommentary = [
  { method: 'item/started', params: { item: { type: 'agentMessage', id: 'same', phase: 'commentary', text: '' } } },
  { method: 'item/agentMessage/delta', params: { itemId: 'same', delta: 'Checking files' } }
];
const retryAnswer = { method: 'item/completed', params: { item: { type: 'agentMessage', id: 'same', text: 'Answer from retry' } } };
const retryError = { code: 'provider_auth_rejected', message: 'Access rejected' };
const assistantRows = h => h.record().events.filter(event => event.streamRole === 'assistant');

test('only the retry answer is tracked for a later composer save and used for an empty terminal report', async () => {
  const h = await runAnswer({ conflict: true, failJournal: true, nativeError: retryError,
    beforeRetry: [{ method: 'item/completed', params: { item: {
      type: 'agentMessage', id: 'same', phase: 'final_answer', text: 'Earlier answer'
    } } }], streamEvents: [retryAnswer] });
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  assert.ok(h.copyAction());
  h.saveComposer();
  await until(() => h.record()?.status === 'failed', 'Failed run was not saved with the new draft');
  assert.deepEqual(assistantRows(h).map(event => event.title), ['Earlier answer', 'Answer from retry']);
  assert.equal((await h.stableProbe()).idle, true);
  assert.ok(!h.copyAction());

  const success = await runAnswer({ answer: '', beforeRetry: priorCommentary, streamEvents: [retryAnswer] });
  const report = success.record().events.find(event => event.kind === 'report');
  assert.equal(report.detailStructured.conclusion, 'Answer from retry');
  assert.ok(!success.workflow().some(row => row.kind === 'message' && row.text === 'Answer from retry'));
});

test('an earlier attempt\'s visible final answer stays protected when the retry ends without one', async () => {
  const h = await runAnswer({ conflict: true, failJournal: true, nativeError: retryError, streamEvents: [],
    beforeRetry: [{ method: 'item/completed', params: { item: {
      type: 'agentMessage', id: 'same', phase: 'final_answer', text: 'Earlier distinct final answer'
    } } }] });
  assert.ok(h.workflow().some(row => row.text.includes('Earlier distinct final answer')));
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  assert.ok(h.copyAction());
  h.saveComposer();
  await until(() => h.record()?.status === 'failed', 'Failed run was not saved with the new draft');
  assert.deepEqual(assistantRows(h).map(event => event.title), ['Earlier distinct final answer']);
  assert.equal((await h.stableProbe()).idle, true);
  assert.ok(!h.copyAction());
});

test('distinct answers from both attempts stay protected until a saved run keeps both', async () => {
  const h = await runAnswer({ conflict: true, nativeError: retryError,
    beforeRetry: [{ method: 'item/completed', params: { item: {
      type: 'agentMessage', id: 'same', phase: 'final_answer', text: 'Earlier distinct final answer'
    } } }], streamEvents: [{ method: 'item/completed', params: { item: {
      type: 'agentMessage', id: 'same', phase: 'final_answer', text: 'New answer'
    } } }] });
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  await h.peerRecovery();
  assert.deepEqual(assistantRows(h).map(event => event.title), ['New answer']);
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  assert.ok(h.copyAction());
});

test('peer replay switches from the failed request without appending to or replacing its commentary', async () => {
  const delta = { method: 'item/agentMessage/delta', params: { itemId: 'same', delta: 'Answer from retry' } };
  for (const event of [delta, retryAnswer]) {
    const h = await runAnswer({ conflict: true, nativeError: retryError, beforeRetry: priorCommentary,
      saveAttempt: 'first', streamEvents: [event] });
    assert.ok(h.journal().supersedes.includes(h.record().nativeRequestId));
    assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
    await h.peerRecovery();
    const rows = assistantRows(h);
    assert.deepEqual(rows.map(row => row.title), ['Checking files', 'Answer from retry']);
    assert.equal(rows[0].streamPhase, 'commentary');
    assert.notEqual(rows[1].streamPhase, 'commentary');
    assert.equal((await h.stableProbe()).idle, true);
    assert.ok(!h.copyAction());
  }
});

test('peer replay restores sequence one after the retry request was saved before its first event', async () => {
  const h = await runAnswer({ conflict: true, nativeError: retryError, beforeRetry: priorCommentary, saveAttempt: 'retry',
    streamEvents: [retryAnswer] });
  assert.equal(h.record().nativeRequestId, h.journal().requestId);
  assert.equal(h.journal().events[0].sequence, 1);
  assert.ok((await h.stableProbe()).blockers.includes('unsaved_answer'));
  await h.peerRecovery();
  assert.deepEqual(assistantRows(h).map(event => event.title), ['Checking files', 'Answer from retry']);
  assert.equal(h.record().nativeEventSeq, 1);
  assert.equal((await h.stableProbe()).idle, true);
  assert.ok(!h.copyAction());
});

test('an empty commentary snapshot keeps its phase across unphased deltas on the same item', async () => {
  const h = await runAnswer({ conflict: true, failJournal: true,
    nativeError: { code: 'provider_auth_rejected', message: 'Access rejected' },
    streamEvents: [
      { method: 'item/started', params: { item: { type: 'agentMessage', id: 'note', phase: 'commentary', text: '' } } },
      { method: 'item/agentMessage/delta', params: { itemId: 'note', delta: 'Checking ' } },
      { method: 'item/agentMessage/delta', params: { itemId: 'note', delta: 'files' } }
    ] });
  assert.equal(h.workflow().find(row => row.kind === 'message')?.text, 'Checking files');
  const reads = { ...h.reads };
  assert.equal((await h.stableProbe()).idle, true);
  assert.deepEqual(h.reads, reads);
  assert.ok(!h.copyAction());
});

async function updateCopy(locale) {
  const { document, Element } = createDom();
  document.createElement = tag => Object.assign(new Element(tag), { style: {} });
  const panel = document.createElement('div');
  for (const name of ['update-settings-summary', 'update-settings-state', 'check-updates']) {
    const item = document.createElement('div');
    item.setAttribute('data-' + name, '');
    panel.append(item);
  }
  // A different tab may have supplied the first blocker.
  const view = { showPanel: true, state: { state: 'waiting_for_idle', latestVersion: '9.0.0',
    blocker: 'run', blockers: ['run', 'unsaved_answer'] } };
  const chrome = {
    runtime: { id: 'fixture', getURL: path => 'chrome-extension://fixture/' + path, onMessage: event(),
      getManifest: () => ({ version: manifest.version, background: { service_worker: 'bootstrap/background.js' } }),
      sendMessage: async ({ type }) => type.endsWith('consent-update-get-state') ? { ok: true, result: view } : { ok: false } },
    storage: { local: { get: async () => ({ codexOverleafPrefs: { locale } }) } },
    tabs: { query: async () => [{ id: 1, url }], sendMessage: async () => ({ launcherVisible: true }) }
  };
  const context = vm.createContext({ document, chrome, URL, crypto, navigator: {}, setTimeout, clearTimeout });
  context.window = context;
  for (const name of ['content/moduleRegistryKernel', 'shared/managedUpdateProjection', 'shared/compatibility', 'content/updateNotice']) {
    vm.runInContext(source('src/' + name), context);
  }
  context.CodexOverleafUpdateNotice.mount(panel, { getLocale: () => locale });
  const elements = new Map();
  document.getElementById = id => {
    if (!elements.has(id)) elements.set(id, document.createElement('div'));
    return elements.get(id);
  };
  document.getElementById('native-install').insertAdjacentElement = (_, row) => document.body.append(row);
  vm.runInContext(source('src/popup'), context);
  await tick();
  return {
    notice: panel.querySelector('.codex-update-notice-detail').textContent,
    settings: panel.querySelector('[data-update-settings-state]').textContent,
    popup: document.body.querySelector('[data-popup-update]').textContent
  };
}

test('the panel, Settings and popup explain how to release an unsaved answer blocker in both languages', async () => {
  for (const locale of ['en', 'zh']) {
    const guidance = locale === 'en' ? /answer.*not saved.*reload.*recover.*copy.*copied/i : /未保存的回答.*刷新.*恢复.*复制.*我已复制/;
    for (const [surface, text] of Object.entries(await updateCopy(locale))) {
      assert.match(text, guidance, surface + ' ' + locale);
    }
  }
});
