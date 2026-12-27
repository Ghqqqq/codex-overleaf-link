'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTick } = require('node:timers/promises');
const { fakeProcess, loadNative } = require('./helpers/nativeProcessFixture');
const {
  MAX_NATIVE_INPUT_MESSAGE_BYTES, MAX_NATIVE_OUTPUT_MESSAGE_BYTES,
  createFrameDecoder, decodeFrames, encodeMessage
} = require('../native-host/src/nativeMessaging');
const { encodeOutputFrame } = require('../native-host/src/nativeTransportEnvelope');

test('Native framing preserves Unicode messages across complete and fragmented frames', () => {
  const first = { id: 'first', text: '正文🙂' }, second = { id: 'second', result: '' };
  const frame = encodeMessage(first), next = encodeMessage(second);
  assert.equal(frame.readUInt32LE(0), frame.length - 4);
  const read = decodeFrames(Buffer.concat([frame, next.subarray(0, 7)]));
  assert.deepEqual(read.messages, [first]);
  assert.deepEqual(decodeFrames(Buffer.concat([read.remainder, next.subarray(7)])).messages, [second]);
});

test('malformed and oversized frames fail before an invalid message reaches its consumer', () => {
  const payload = Buffer.from('not-json'), malformed = Buffer.alloc(4 + payload.length);
  malformed.writeUInt32LE(payload.length); payload.copy(malformed, 4);
  assert.throws(() => decodeFrames(malformed));
  const oversized = Buffer.alloc(4); oversized.writeUInt32LE(MAX_NATIVE_INPUT_MESSAGE_BYTES + 1);
  assert.throws(() => decodeFrames(oversized));
  assert.throws(() => encodeMessage({ value: 'x'.repeat(MAX_NATIVE_OUTPUT_MESSAGE_BYTES + 1) }));
});

function bootNativeIndex() {
  const received = [], written = [], host = new EventEmitter();
  Object.assign(host, { env: {}, stdin: new EventEmitter(), exit() {}, stdout: Object.assign(new EventEmitter(), {
    write(frame) { written.push(...decodeFrames(frame).messages); return true; } }) });
  const dependencies = {
    './nativeMessaging': { createFrameDecoder },
    './nativeTransportEnvelope': { encodeOutputFrame },
    './debugLog': { logDebug() {} },
    './taskRunner': { handleRequest(message) { received.push(message); return new Promise(() => {}); } },
    './taskRunnerRuntime': {},
    './updateManager': { isUpdateMethod: () => false, assertBootstrapBusinessAvailable() {} },
    './nativeEnvironment': { buildNativeRuntimeEnv: () => ({}), summarizeNativeEnvironment: () => ({}) }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../native-host/src/index.js'), 'utf8'),
    { process: host, require: name => dependencies[name], setTimeout, clearTimeout });
  return { send: chunk => host.stdin.emit('data', chunk), received, written };
}

test('Native stdin delivers identical requests for any chunking and recovers after an invalid frame', () => {
  const requests = [{ id: 'unicode', method: 'bridge.ping', params: { text: '正文🙂' } },
    { id: 'empty', method: 'bridge.ping', params: { text: '' } },
    { id: 'large', method: 'bridge.ping', params: { text: 'x'.repeat(70000) } }];
  const stream = Buffer.concat(requests.map(encodeMessage));
  // One chunk with every frame, single bytes, header splits, and chunks spanning frame boundaries.
  for (const sizes of [[stream.length], [1], [2, 3], [7, 65536, 1, 4096]]) {
    const host = bootNativeIndex();
    for (let offset = 0, index = 0; offset < stream.length; offset += sizes[index++ % sizes.length]) {
      host.send(stream.subarray(offset, offset + sizes[index % sizes.length]));
    }
    assert.deepEqual(host.received, requests, `chunk sizes ${sizes}`);
    assert.deepEqual(host.written, []);
  }
  const host = bootNativeIndex(), malformed = Buffer.from('\x04\x00\x00\x00oops', 'latin1');
  const oversized = Buffer.alloc(4); oversized.writeUInt32LE(MAX_NATIVE_INPUT_MESSAGE_BYTES + 1);
  for (const invalid of [malformed, oversized]) {
    host.send(invalid.subarray(0, 2)); host.send(invalid.subarray(2));
    host.send(encodeMessage(requests[0]));
  }
  assert.deepEqual(host.written.map(response => [response.ok, response.error.code]),
    [[false, 'invalid_native_message'], [false, 'invalid_native_message']]);
  assert.deepEqual(host.received, [requests[0], requests[0]]);
});

test('an oversized response preserves request identity and reports failure in a receivable frame', () => {
  const frame = encodeOutputFrame({ id: 'request', ok: true,
    result: { payload: 'x'.repeat(MAX_NATIVE_OUTPUT_MESSAGE_BYTES + 1) } });
  assert.ok(frame.length <= MAX_NATIVE_OUTPUT_MESSAGE_BYTES + 4);
  const [response] = decodeFrames(frame).messages;
  assert.equal(response.id, 'request');
  assert.equal(response.ok, false);
  assert.equal(response.error.code, 'native_response_too_large');
});

function clock() {
  let now = 0, nextId = 0;
  const timers = new Map();
  return {
    timers,
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++nextId;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.fn();
        }
      }
    }
  };
}

function nativeEnvironmentFixture(timing, onVersionRead = () => {}) {
  const candidates = Array.from({ length: 4 }, (_, index) => path.posix.join('/fixture', `candidate-${index}`, 'codex'));
  const files = new Map(candidates.map(candidate => [candidate, { version: '1.2.3', signature: 1 }]));
  let versionReads = 0;
  function getFile(candidate) {
    if (!files.has(candidate)) throw Object.assign(new Error('Fixture path absent'), { code: 'ENOENT' });
    return files.get(candidate);
  }
  const dependencies = {
    'node:path': path.posix,
    'node:fs': {
      constants: { X_OK: 1, F_OK: 0 },
      statSync(candidate) {
        const file = getFile(candidate);
        return { isFile: () => true, size: 100, mtimeMs: file.signature, ctimeMs: file.signature };
      },
      accessSync: getFile,
      realpathSync(candidate) { getFile(candidate); return candidate; }
    },
    'node:os': { homedir: () => '/fixture/home' },
    'node:child_process': { spawnSync(candidate, args) {
      assert.deepEqual(Array.from(args), ['--version']);
      versionReads++;
      const version = getFile(candidate).version;
      onVersionRead({ files, versionReads });
      timing.advance(2700);
      return { status: 0, stdout: `codex ${version}\n`, stderr: '' };
    } },
    './debugLog': { logDebug() {} }
  };
  function load(name) {
    const filename = path.join(__dirname, '../native-host/src', `${name}.js`);
    const nativeRequire = require('node:module').createRequire(filename);
    const context = { module: { exports: {} }, Date: { now: timing.now },
      process: { platform: 'darwin', execPath: '/fixture/node', env: {} },
      require: dependency => dependencies[dependency] || nativeRequire(dependency) };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    return context.module.exports;
  }
  dependencies['./codexRuntimeIdentity'] = load('codexRuntimeIdentity');
  const environment = dependencies['./nativeEnvironment'] = load('nativeEnvironment');
  return { environment, handleRequest: load('taskRunnerRuntime').handleRequest, files,
    base: { PATH: candidates.map(candidate => path.posix.dirname(candidate)).join(path.posix.delimiter), CODEX_OVERLEAF_DISABLE_SHELL_ENV: '1' },
    reads: () => versionReads };
}

test('Native UI deadlines allow healthy cold starts, settle once and preserve active execution and mirror writes', async () => {
  const timing = clock(), ports = [];
  const context = {
    URL, console, crypto: require('node:crypto'), setTimeout: timing.setTimeout, clearTimeout: timing.clearTimeout,
    chrome: {
      runtime: {
        getManifest: () => ({ background: { service_worker: 'src/background.js' } }),
        onMessage: { addListener() {} }, onConnect: { addListener() {} },
        connectNative() {
          const port = { sent: [], disconnected: false,
            onMessage: { addListener(fn) { port.receive = fn; } },
            onDisconnect: { addListener(fn) { port.lost = fn; } },
            postMessage(message) { port.sent.push(message); },
            disconnect() { port.disconnected = true; port.lost(); } };
          ports.push(port);
          return port;
        }
      },
      storage: { session: { get: async () => ({}), set: async () => {} } }
    },
    CodexOverleafCompatibility: require('../extension/src/shared/compatibility'),
    CodexOverleafNativeRequestIdentity: require('../extension/src/shared/nativeRequestIdentity'),
    CodexOverleafGlobalPreferences: { installBackground() {} },
    CodexOverleafSharedSessionsBackground: { installBackground() {} },
    CodexOverleafBackgroundUpdateSafety: { create: () => ({}) },
    CodexOverleafUpdateCoordinator: { init() {} }
  };
  for (const name of ['ManagedUpdateProjection', 'StorageRunActions', 'SharedSessionTransfer',
    'UpdateRuntimeIdentity', 'BootstrapMigration', 'UpdateConsent', 'UpdateRevocation']) {
    context[`CodexOverleaf${name}`] = {};
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/src/background.js'), 'utf8'), context);
  const bridge = context.CodexOverleafNativeBridge;
  const send = (id, method) => bridge.requestInternal({ id, method, params: {} });
  const startupPing = send('startup-ping', 'bridge.ping');
  const native = nativeEnvironmentFixture(timing);
  const [, newestCandidate] = native.files.keys();
  native.files.get(newestCandidate).version = '1.3.0';
  const built = native.environment.buildNativeRuntimeEnv(native.base, { platform: 'darwin', defaultPathSegments: [] });
  ports[0].receive(await native.handleRequest({ id: 'startup-ping', method: 'bridge.ping' }, built));
  assert.equal((await startupPing).ok, true, 'healthy startup must answer its first ping before the background deadline');
  assert.equal(native.reads(), 4, 'the first ping reuses startup discovery');
  assert.equal(ports[0].disconnected, false);
  const selected = native.files.get(built.CODEX_OVERLEAF_CODEX_PATH);
  selected.signature++;
  selected.version = '2.0.0';
  const changed = native.environment.refreshCodexRuntimeEnv(built);
  assert.equal(changed.CODEX_OVERLEAF_CODEX_VERSION, '2.0.0', 'candidate replacement invalidates startup discovery');
  selected.version = '3.0.0';
  assert.equal(native.environment.refreshCodexRuntimeEnv(changed).CODEX_OVERLEAF_CODEX_VERSION, '2.0.0');
  assert.equal(native.environment.refreshCodexRuntimeEnv(changed, { force: true }).CODEX_OVERLEAF_CODEX_VERSION, '3.0.0');
  const replacing = nativeEnvironmentFixture(timing, ({ files, versionReads }) => {
    if (versionReads !== 2) return;
    const first = files.values().next().value;
    first.signature++;
    first.version = '3.0.0';
  });
  const [firstCandidate, secondCandidate] = replacing.files.keys();
  replacing.files.get(secondCandidate).version = '2.0.0';
  const stale = replacing.environment.buildNativeRuntimeEnv(replacing.base, { platform: 'darwin', defaultPathSegments: [] });
  assert.equal(stale.CODEX_OVERLEAF_CODEX_PATH, secondCandidate);
  const replacementPing = await replacing.handleRequest({ id: 'replacement-ping', method: 'bridge.ping' }, stale);
  assert.equal(replacementPing.ok, true);
  assert.equal(replacementPing.result.environment.codex.path, firstCandidate);
  assert.equal(replacementPing.result.environment.codex.version, '3.0.0', 'replacement during discovery must invalidate its cached selection');
  assert.equal(replacing.reads(), 8);
  const reads = ['mirror.status', 'codex.models', 'codex.providers.upsert'].map(method => send(method, method));
  const unboundedMethods = ['codex.run', 'codex.steer', 'codex.providers.test', 'codex.thread.fork',
    'task.run', 'task.confirm', 'codex.cancel', 'mirror.sync', 'mirror.patchFiles',
    'mirror.confirmWriteback', 'mirror.invalidate', 'mirror.scanSensitive'];
  const unbounded = unboundedMethods.map(method => send(method, method));
  timing.advance(59999);
  assert.equal(bridge.getPendingState().totalRequests, reads.length + unbounded.length);
  timing.advance(1);
  for (const response of await Promise.all(reads)) {
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'native_request_timeout');
  }
  assert.equal(bridge.getPendingState().totalRequests, unbounded.length);
  assert.equal(timing.timers.size, 0, 'execution and mirror preparation/writeback have no deadline');
  for (const method of unboundedMethods) ports[0].receive({ id: method, ok: true, result: {} });
  for (const response of await Promise.all(unbounded)) assert.equal(response.ok, true);
  for (const method of ['codex.run', 'mirror.sync']) {
    let settled = false;
    const active = send('active', method).then(response => {
      settled = true;
      return response;
    }, error => {
      settled = true;
      return { ok: false, error };
    });
    const busyPing = send('busy-ping', 'bridge.ping');
    const sent = ports[0].sent.length;
    timing.advance(20000);
    assert.equal((await busyPing).error.code, 'native_request_timeout');
    assert.equal(settled, false, `${method} must remain pending after a diagnostic timeout`);
    assert.equal(ports[0].disconnected, false);
    assert.equal(bridge.getPendingState().totalRequests, 1);
    assert.equal(timing.timers.size, 0);
    const read = send('during-work', 'mirror.status');
    assert.equal(ports.length, 1, 'the next request must reuse the active port');
    assert.equal(ports[0].sent.length, sent + 1, 'active work must not be replayed');
    ports[0].receive({ id: 'during-work', ok: true, result: {} });
    assert.equal((await read).ok, true);
    ports[0].receive({ id: 'active', ok: true, result: {} });
    assert.equal((await active).ok, true, 'the original operation must still consume its response');
  }
  const interrupted = send('interrupted', 'mirror.status').catch(error => error);
  const ping = send('ping', 'bridge.ping');
  const sent = ports[0].sent.length;
  timing.advance(19999);
  assert.equal(ports[0].disconnected, false);
  timing.advance(1);
  assert.equal((await ping).error.code, 'native_request_timeout');
  assert.equal((await interrupted).code, 'native_connection_failed');
  assert.equal(ports[0].disconnected, true);
  assert.equal(ports.length, 1, 'expiry must not reconnect or replay pending work');
  assert.equal(ports[0].sent.length, sent);
  assert.equal(bridge.getPendingState().totalRequests, 0);
  assert.equal(timing.timers.size, 0, 'retiring an idle port clears other read deadlines');
  const next = send('next', 'bridge.ping');
  ports[0].receive({ id: 'next', ok: true, result: 'late old port' });
  assert.equal(bridge.getPendingState().totalRequests, 1);
  ports[1].receive({ id: 'next', ok: true, result: 'new port' });
  assert.equal((await next).result, 'new port');
  assert.equal(timing.timers.size, 0, 'a normal response clears its deadline');
  const retried = send('retry', 'mirror.status');
  timing.advance(30000);
  ports[1].lost();
  assert.equal(ports[2].sent.length, 1, 'an actual disconnect retains the existing safe-read retry');
  timing.advance(30000);
  assert.equal((await retried).error.code, 'native_request_timeout');
  assert.equal(bridge.getPendingState().totalRequests, 0);
  assert.equal(timing.timers.size, 0);
});

test('fatal Native events quarantine before abort, await cleanup, and exit within a guarded deadline', async () => {
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    for (const outcome of ['drained', 'deadline', 'reentrant']) {
      const timing = clock(), calls = [], host = new EventEmitter();
      let finish;
      const drained = new Promise(resolve => { finish = resolve; });
      Object.assign(host, { env: {}, stdin: new EventEmitter(), stdout: new EventEmitter(),
        exit: code => calls.push(['exit', code]) });
      const dependencies = {
        './nativeMessaging': { createFrameDecoder },
        './nativeTransportEnvelope': { encodeOutputFrame },
        './debugLog': { logDebug() {} },
        './taskRunner': { handleRequest() {} },
        './taskRunnerRuntime': {
          quarantineActiveOperations() { calls.push('quarantine'); return []; },
          abortAllActiveOperations() { calls.push('abort'); return drained; }
        },
        './updateManager': {},
        './nativeEnvironment': { buildNativeRuntimeEnv: () => ({}), summarizeNativeEnvironment: () => ({}) }
      };
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../native-host/src/index.js'), 'utf8'), {
        Buffer, process: host, require: name => dependencies[name],
        setTimeout: timing.setTimeout, clearTimeout: timing.clearTimeout
      });
      host.emit(event, new Error('synthetic fatal error'));
      assert.deepEqual(calls, ['quarantine', 'abort']);
      assert.equal(host.exitCode, 1);
      if (outcome === 'drained') {
        finish();
        await new Promise(setImmediate);
        assert.deepEqual(calls.at(-1), ['exit', 1]);
        assert.equal(timing.timers.size, 0);
      } else if (outcome === 'deadline') {
        timing.advance(2999);
        assert.deepEqual(calls, ['quarantine', 'abort']);
        timing.advance(1);
        assert.deepEqual(calls.slice(-2), ['quarantine', ['exit', 1]]);
      } else {
        host.emit(event, new Error('second fatal error'));
        assert.deepEqual(calls, ['quarantine', 'abort', ['exit', 1]]);
      }
    }
  }
});

test('unconfirmed stop is reported once before a provider cleanup failure and remains the primary error', async () => {
  const stopError = Object.assign(new Error('still running'), { code: 'codex_process_stop_unconfirmed', processId: 101 });
  const cleanupError = Object.assign(new Error('catalog busy'), { code: 'EBUSY' });
  const events = [];
  const { child, load } = fakeProcess({
    stop: async () => { throw stopError; },
    close: async () => { events.push('close'); throw cleanupError; }
  });
  const running = load('codexSessionRunner').runCodexSession({
    params: { projectId: 'paper', operation: 'compact', threadId: 'thread' }, env: {},
    onStopUnconfirmed: error => events.push(error)
  });
  await nextTick();
  child.emit('error', new Error('child failed'));
  await assert.rejects(running, error => {
    assert.equal(error, stopError);
    assert.equal(error.cleanupError, cleanupError);
    return true;
  });
  assert.deepEqual(events, [stopError, 'close']);
});

test('a null app-server line cannot escape the session listener or hide a subsequent child error', async () => {
  const { child, load } = fakeProcess();
  const running = load('codexSessionRunner').runCodexAppServerSession({ env: {}, emit() {} });
  await nextTick();
  const failure = new Error('child failed');
  try { assert.doesNotThrow(() => child.stdout.write('null\n')); }
  finally {
    child.emit('error', failure);
    await assert.rejects(running, error => error === failure);
  }
});

test('a session event handler error rejects only the affected operation', async () => {
  const { child, load } = fakeProcess();
  const failure = new Error('event handler failed');
  const running = load('codexSessionRunner').runCodexAppServerSession({ env: {}, emit() { throw failure; } });
  await nextTick();
  try { assert.doesNotThrow(() => child.stdout.write('{"method":"turn/started","params":{}}\n')); }
  finally {
    child.emit('close', 1);
    await assert.rejects(running, error => error === failure);
  }
});

test('a fork ignores a null line and still consumes the next RPC response', async () => {
  const { child, load } = fakeProcess();
  const running = load('codexThreadFork').forkCodexThread({ threadId: 'thread', lastTurnId: 'turn' }, {});
  try {
    assert.doesNotThrow(() => child.stdout.write('null\n{"id":1,"result":{}}\n'));
    await nextTick();
    child.stdout.write('{"id":2,"result":{"threadId":"fork"}}\n');
    assert.equal((await running).threadId, 'fork');
  } finally {
    child.emit('close', 1);
    await running.catch(() => {});
  }
});

test('skills metadata ignores non-objects and contains a failed RPC response write', async () => {
  const { child, load } = fakeProcess();
  const running = load('codexLocalSkills').listCodexLocalSkills({ env: {} });
  await nextTick();
  try {
    assert.doesNotThrow(() => child.stdout.emit('data', 'null\n[]\nfalse\n'));
    child.stdin.write = () => { throw new Error('write failed'); };
    assert.doesNotThrow(() => child.stdout.emit('data', '{"id":3,"method":"unknown"}\n'));
    await assert.rejects(running, { code: 'codex_local_skills_failed' });
  } finally {
    child.emit('close', 1);
    await running.catch(() => {});
  }
});

test('skills.list keeps every local skill selectable in a single Native frame for a large Unicode catalog', async t => {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'local-skills-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const skills = Array.from({ length: 350 }, (_, index) => {
    const name = `skill-${String(index).padStart(3, '0')}`;
    const directory = path.join(home, 'skills', name);
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'SKILL.md');
    fs.writeFileSync(file, name);
    return { name, path: file, scope: 'user', enabled: index % 2 === 0,
      interface: { displayName: `Title ${index}` }, description: '稿'.repeat(900) };
  });
  const env = { HOME: home, CODEX_HOME: home };
  const catalog = loadNative('codexLocalSkills', {
    './codexHome': { buildCodexHomeEnv: env => env, getUserCodexHome: () => home },
    'node:child_process': { spawn() {
      const { child } = fakeProcess();
      child.stdin.on('data', chunk => {
        const { id, method } = JSON.parse(chunk);
        if (id == null) return;
        const result = method === 'skills/list' ? { data: [{ skills, errors: [{}] }] } : {};
        child.stdout.write(JSON.stringify({ id, result }) + '\n');
      });
      return child;
    } }
  });
  const { handleRequest } = loadNative('taskRunnerRuntime', { './codexLocalSkills': catalog });
  const request = { id: 'local-skills', method: 'skills.list', params: { scope: 'codex-local' } };
  const frame = encodeOutputFrame(await handleRequest(request, env));
  const [response] = decodeFrames(frame).messages;
  assert.equal(response.ok, true, `${response.error?.code} ${response.error?.message}`);
  assert.ok(frame.readUInt32LE(0) < MAX_NATIVE_OUTPUT_MESSAGE_BYTES);
  assert.equal(response.result.skills.length, skills.length);
  assert.deepEqual(response.result.discoveryWarnings, [{ code: 'codex_local_skills_skipped', count: 1 }]);
  for (const [index, item] of response.result.skills.entries()) {
    const source = skills[index];
    assert.equal(item.id, catalog.createCodexLocalSkillIdentity(source, env));
    assert.equal(item.name, source.name);
    assert.equal(item.title, source.interface.displayName);
    assert.equal(item.scope, 'codex-local');
    assert.equal(item.enabled, source.enabled);
    assert.equal(item.sourceKind, 'user');
    assert.ok(item.description && item.preview);
    assert.equal(Object.hasOwn(item, 'path'), false);
  }

  // The same long Unicode description fits unmodified in a small catalog.
  skills.length = 1;
  skills[0].interface.shortDescription = '自定义预览';
  const small = await handleRequest(request, env);
  assert.equal(small.result.skills[0].description, skills[0].description);
  assert.equal(small.result.skills[0].preview, skills[0].interface.shortDescription);
});

test('legacy task events ignore non-objects in streamed and trailing stderr', async () => {
  const { child, load } = fakeProcess();
  const events = [];
  const running = load('taskRunnerRuntime').handleRequest({ id: 'run', method: 'task.run', params: { mode: 'ask' } },
    { CODEX_OVERLEAF_AGENT_FILE: 'fixture' }, event => events.push(event.type));
  try {
    assert.doesNotThrow(() => child.stderr.write('CODEX_OVERLEAF_EVENT null\nCODEX_OVERLEAF_EVENT {"type":"valid"}\nCODEX_OVERLEAF_EVENT null'));
    child.stdout.write('{}');
    assert.doesNotThrow(() => child.emit('close', 0));
    assert.equal((await running).ok, true);
    assert.ok(events.includes('valid'));
  } finally {
    child.emit('error', new Error('end fixture'));
    await running;
  }
});
