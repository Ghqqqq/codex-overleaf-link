'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');

const pkg = require('../package.json');
const project = 'https://www.overleaf.com/project/abc';

test('smoke tab discovery matches origin and project id, not prefixes or arbitrary projects', async context => {
  const { waitForTarget } = await import('../scripts/smoke-extension.mjs');
  const page = url => ({ type: 'page', url, webSocketDebuggerUrl: 'mock' });
  const pages = [page(`${project}123`), page('https://cn.overleaf.com/project/abc'), page(`${project}?view=editor`)];
  context.mock.method(globalThis, 'fetch', async () => ({ json: async () => pages }));
  assert.equal((await waitForTarget(1, project, 100)).url, pages[2].url);
  pages.pop();
  await assert.rejects(waitForTarget(1, project, 20), /timed out/i);
});

function mockTab({ url = project, redirect, digest, version = pkg.version, staleError }) {
  const location = { href: url };
  const window = {};
  window.top = window;
  const document = {
    documentElement: { getAttribute: name => name === 'data-codex-overleaf-source-digest' ? digest : null },
    getElementById() {
      if (redirect) location.href = redirect;
      return {};
    }
  };
  const content = {
    location, document, window, chrome: { runtime: { id: 'test' } }, CodexOverleafCompatibility: { BUILD_TARGET_VERSION: version },
    CodexOverleafSmoke: { probeNative() {}, probeProject() {} }
  };
  const listeners = new Map();
  return {
    listeners,
    on(method, callback) {
      listeners.set(method, callback);
      return () => listeners.delete(method);
    },
    async send(method, params) {
      if (method === 'Runtime.enable') {
        const create = id => listeners.get('Runtime.executionContextCreated')({ context: { id, auxData: { type: 'isolated' } } });
        if (staleError) {
          create(4);
          listeners.get('Runtime.executionContextsCleared')?.({});
          create(5);
          listeners.get('Runtime.executionContextDestroyed')?.({ executionContextId: 5 });
          create(6);
        }
        return create(7);
      }
      if (method === 'Browser.getVersion') return { product: 'Chrome' };
      if ([4, 5].includes(params.contextId)) throw new Error('Probed an already removed context');
      if (params.contextId === 6) throw staleError;
      const world = params.contextId === 7 ? content : { location, document };
      return { result: { value: vm.runInNewContext(params.expression, world) } };
    }
  };
}

test('smoke skips only vanished isolated contexts and propagates transport and evaluation failures', async () => {
  const { collectSmokeResult } = await import('../scripts/smoke-extension.mjs');
  const { sourceDigest } = require('../extension/src/content/generated/content.bundle.meta.json');
  for (const message of ['Cannot find context with specified id', 'Execution context was destroyed.',
    'Chrome debugger disconnected.', 'Timed out waiting for Chrome debugger: Runtime.evaluate.', 'Evaluation failed']) {
    const staleError = new Error(message);
    const client = mockTab({ digest: sourceDigest, staleError });
    const smoke = collectSmokeResult(client, { url: project, timeoutMs: 100, probes: ['panel'] });
    if (/context/i.test(message)) assert.equal((await smoke).probes.panel.status, 'passed');
    else await assert.rejects(smoke, error => error === staleError);
    assert.equal(client.listeners.size, 0);
  }
});

test('smoke rejects redirects and missing, stale or mismatched loaded builds', async () => {
  const { collectSmokeResult } = await import('../scripts/smoke-extension.mjs');
  const { sourceDigest } = require('../extension/src/content/generated/content.bundle.meta.json');
  const smoke = settings => collectSmokeResult(mockTab({ digest: sourceDigest, ...settings }), {
    url: project, timeoutMs: 100, probes: ['panel']
  });
  const other = `${project}123`;
  for (const fault of [{ url: other }, { redirect: other }, { redirect: 'https://www.overleaf.com/login' }]) {
    await assert.rejects(smoke(fault), /requested Overleaf project/);
  }
  for (const fault of [{ digest: null }, { digest: '0'.repeat(64) }, { version: '0.0.0' }]) {
    await assert.rejects(smoke(fault), /loaded extension/);
  }
  const result = await smoke({ url: `${project}?view=editor` });
  assert.equal(result.probes.panel.status, 'passed');
  assert.equal(result.extensionVersion, pkg.version);
  assert.equal(result.sourceDigest, sourceDigest);
  assert.equal(result.urlOrigin, new URL(project).origin);
  assert.doesNotMatch(JSON.stringify(result), /project\/abc/);
});

function mockSocket(context) {
  const original = globalThis.WebSocket;
  let socket;
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    constructor() { super(); socket = this; }
    send() {}
    close() { this.dispatchEvent(new Event('close')); }
  };
  context.after(() => { globalThis.WebSocket = original; });
  return () => socket;
}

test('CDP deadlines include opening the socket and waiting for a response', { timeout: 1500 }, async context => {
  const { createCdpClient } = await import('../scripts/smoke-extension.mjs');
  const socket = mockSocket(context);
  const client = createCdpClient('mock', 20);
  await assert.rejects(client.send('Runtime.enable'), /timed out/i);
  socket().readyState = 1;
  socket().dispatchEvent(new Event('open'));
  await assert.rejects(client.send('Runtime.evaluate'), /timed out/i);
  client.close();
});

test('CDP disconnect rejects all pending and subsequent requests', { timeout: 1500 }, async context => {
  const { createCdpClient } = await import('../scripts/smoke-extension.mjs');
  const socket = mockSocket(context);
  for (const event of ['close', 'error']) {
    const client = createCdpClient('mock', 500);
    socket().readyState = 1;
    const pending = [client.send('Runtime.evaluate'), client.send('Browser.getVersion')];
    socket().dispatchEvent(new Event(event));
    pending.push(client.send('Runtime.enable'));
    await Promise.all(pending.map(request => assert.rejects(request, /disconnected/i)));
  }
});
