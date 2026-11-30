'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { handleRequest } = require('../native-host/src/taskRunnerRuntime');
const Compatibility = require('../extension/src/shared/compatibility');
const NativeRequestIdentity = require('../extension/src/shared/nativeRequestIdentity');

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    timers,
    setTimeout(fn, ms = 0) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
            earliest = entry;
            earliestId = id;
          }
        }
        if (!earliest) break;
        timers.delete(earliestId);
        now = earliest.at;
        earliest.fn();
      }
      now = target;
    }
  };
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

async function waitForCondition(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

function writeFakeLoginAgy(dir) {
  const scriptPath = path.join(dir, process.platform === 'win32' ? 'fake-login-agy.cmd' : 'fake-login-agy.js');
  const nodeScriptPath = path.join(dir, 'fake-login-agy-impl.js');
  fs.writeFileSync(nodeScriptPath, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const argv = process.argv.slice(2);",
    "if (argv.includes('--version') || argv.includes('-v')) {",
    "  process.stdout.write('agy 1.5.18\\n');",
    "  process.exit(0);",
    "}",
    "const stateFile = process.env.FAKE_LOGIN_AGY_STATE;",
    "const mode = process.env.FAKE_LOGIN_AGY_MODE || 'hang';",
    "const keepAlive = setInterval(() => {}, 1000);",
    "const record = patch => {",
    "  if (!stateFile) return;",
    "  let prev = {};",
    "  try { prev = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}",
    "  fs.writeFileSync(stateFile, JSON.stringify({ ...prev, ...patch }));",
    "};",
    "record({ spawnedPid: process.pid });",
    "const send = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\\n');",
    "let buf = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', chunk => {",
    "  buf += chunk;",
    "  const lines = buf.split('\\n');",
    "  buf = lines.pop() || '';",
    "  for (const raw of lines) {",
    "    if (!raw.trim()) continue;",
    "    const msg = JSON.parse(raw);",
    "    if (msg.method === 'initialize') {",
    "      send({",
    "        id: msg.id,",
    "        result: {",
    "          protocolVersion: 1,",
    "          agentInfo: { name: 'antigravity', version: '1.5.18' },",
    "          agentCapabilities: { sessionCapabilities: { close: {} } },",
    "          authMethods: [{ id: 'oauth-personal', name: 'Google' }]",
    "        }",
    "      });",
    "    } else if (msg.method === 'authenticate') {",
    "      record({ authenticatePid: process.pid, authenticateMethodId: msg.params?.methodId || '' });",
    "      if (mode === 'succeed') {",
    "        send({",
    "          id: msg.id,",
    "          result: { _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'pro' } } } }",
    "        });",
    "      }",
    "      // In 'hang' mode, never reply so only cancellation settles login.",
    "    } else if (msg.method === 'session/new') {",
    "      send({",
    "        id: msg.id,",
    "        result: {",
    "          sessionId: 'sess-login-1',",
    "          _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'pro' } } }",
    "        }",
    "      });",
    "    } else if (msg.method === 'session/close') {",
    "      clearInterval(keepAlive);",
    "      send({ id: msg.id, result: {} });",
    "    }",
    "  }",
    "});"
  ].join('\n'), { mode: 0o755 });

  if (process.platform === 'win32') {
    fs.writeFileSync(scriptPath, `@echo off\r\n"${process.execPath}" "${nodeScriptPath}" %*\r\n`);
    return scriptPath;
  }
  fs.writeFileSync(nodeScriptPath, `#!/usr/bin/env node\n${fs.readFileSync(nodeScriptPath, 'utf8')}`, { mode: 0o755 });
  return nodeScriptPath;
}

function createEnv(tempRoot, binPath, stateFile, extra = {}) {
  const mirrorRoot = path.join(tempRoot, 'mirrors');
  const providerStoreDir = path.join(tempRoot, 'provider-store');
  const antigravityHome = path.join(tempRoot, 'agy-gemini-home');
  fs.mkdirSync(mirrorRoot, { recursive: true });
  fs.mkdirSync(providerStoreDir, { recursive: true });
  return {
    HOME: tempRoot,
    USERPROFILE: tempRoot,
    PATH: process.env.PATH || '/usr/bin:/bin',
    CODEX_OVERLEAF_ENV_READY: '1',
    CODEX_OVERLEAF_DISABLE_SHELL_ENV: '1',
    CODEX_OVERLEAF_CODEX_PATH: '',
    CODEX_OVERLEAF_MIRROR_ROOT: mirrorRoot,
    CODEX_OVERLEAF_PROVIDER_STORE_DIR: providerStoreDir,
    CODEX_OVERLEAF_ANTIGRAVITY_HOME: antigravityHome,
    CODEX_OVERLEAF_ANTIGRAVITY_BIN: binPath,
    CODEX_OVERLEAF_ANTIGRAVITY_LOGIN_TIMEOUT_MS: '300000',
    FAKE_LOGIN_AGY_STATE: stateFile,
    ...extra
  };
}

test('Native codex.providers.antigravity.login.cancel aborts hung login quickly, stops child process, and ignores unknown operationIds', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-agy-cancel-'));
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  const binPath = writeFakeLoginAgy(tempRoot);
  const stateFile = path.join(tempRoot, 'fake-state.json');
  const env = createEnv(tempRoot, binPath, stateFile, { FAKE_LOGIN_AGY_MODE: 'hang' });

  // Cancelling unknown or missing operationIds before any login starts is a harmless no-op.
  const unknownBefore = await handleRequest({
    id: 'cancel-unknown-1',
    method: 'codex.providers.antigravity.login.cancel',
    params: { operationId: 'does-not-exist' }
  }, env);
  assert.equal(unknownBefore.ok, true);
  assert.equal(unknownBefore.result.cancelled, false);
  assert.equal(unknownBefore.result.reason, 'not_found');

  const emptyCancel = await handleRequest({
    id: 'cancel-empty',
    method: 'codex.providers.antigravity.login.cancel',
    params: {}
  }, env);
  assert.equal(emptyCancel.ok, true);
  assert.equal(emptyCancel.result.cancelled, false);

  // Start a login that hangs indefinitely inside ACP authenticate.
  const operationId = `op-${crypto.randomUUID()}`;
  let loginSettled = false;
  const loginPromise = handleRequest({
    id: 'login-hang-1',
    method: 'codex.providers.antigravity.login',
    params: { operationId }
  }, env).then(res => {
    loginSettled = true;
    return res;
  });

  const startedState = await waitForCondition(() => {
    if (!fs.existsSync(stateFile)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return parsed.authenticatePid ? parsed : null;
    } catch {
      return null;
    }
  });
  const childPid = startedState.authenticatePid;
  assert.equal(startedState.authenticateMethodId, 'oauth-personal');
  assert.equal(isProcessAlive(childPid), true);
  assert.equal(loginSettled, false);

  // Cancelling a different operationId leaves the active login running.
  const wrongIdCancel = await handleRequest({
    id: 'cancel-wrong-id',
    method: 'codex.providers.antigravity.login.cancel',
    params: { operationId: 'other-operation-id' }
  }, env);
  assert.equal(wrongIdCancel.ok, true);
  assert.equal(wrongIdCancel.result.cancelled, false);
  assert.equal(isProcessAlive(childPid), true);
  assert.equal(loginSettled, false);

  // Cancel the active operationId: login settles quickly with cancelled code and stops the child.
  const cancelStartedAt = Date.now();
  const cancelRes = await handleRequest({
    id: 'cancel-active-1',
    method: 'codex.providers.antigravity.login.cancel',
    params: { operationId }
  }, env);
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.result.cancelled, true);

  const loginRes = await loginPromise;
  const elapsedMs = Date.now() - cancelStartedAt;
  assert.ok(elapsedMs < 5000, `Expected cancelled login to settle quickly, took ${elapsedMs}ms`);
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.result.cancelled, true);
  assert.equal(loginRes.result.signedIn, false);
  assert.equal(loginRes.result.error?.code, 'antigravity_login_cancelled');
  assert.equal(isProcessAlive(childPid), false, 'Spawned agy child process must be stopped');

  // Cancelling the same operationId again after completion is a harmless no-op.
  const repeatCancel = await handleRequest({
    id: 'cancel-after-done',
    method: 'codex.providers.antigravity.login.cancel',
    params: { operationId }
  }, env);
  assert.equal(repeatCancel.ok, true);
  assert.equal(repeatCancel.result.cancelled, false);

  // Subsequent login attempt succeeds cleanly.
  const stateFile2 = path.join(tempRoot, 'fake-state-2.json');
  const succeedEnv = createEnv(tempRoot, binPath, stateFile2, { FAKE_LOGIN_AGY_MODE: 'succeed' });
  const nextLogin = await handleRequest({
    id: 'login-succeed-2',
    method: 'codex.providers.antigravity.login',
    params: { operationId: `op-${crypto.randomUUID()}` }
  }, succeedEnv);
  assert.equal(nextLogin.ok, true);
  assert.equal(nextLogin.result.signedIn, true);
  assert.equal(nextLogin.result.cancelled, undefined);
  assert.equal(nextLogin.result.error, null);
  assert.equal(nextLogin.result.tier?.name, 'Google AI Pro');
});

test('background.js classifies test.cancel and antigravity.login.cancel as best_effort with NATIVE_REQUEST_TIMEOUT_MS', async () => {
  const timing = createFakeTimers();
  const ports = [];
  let onMessageListener = null;
  const context = {
    URL,
    console,
    crypto,
    setTimeout: timing.setTimeout,
    clearTimeout: timing.clearTimeout,
    chrome: {
      runtime: {
        id: 'ext-cancel-test',
        getURL: p => `chrome-extension://ext-cancel-test/${p}`,
        getManifest: () => ({ background: { service_worker: 'src/background.js' } }),
        onMessage: { addListener(fn) { onMessageListener = fn; } },
        onConnect: { addListener() {} },
        connectNative() {
          const port = {
            sent: [],
            disconnected: false,
            onMessage: { addListener(fn) { port.receive = fn; } },
            onDisconnect: { addListener(fn) { port.lost = fn; } },
            postMessage(message) { port.sent.push(message); },
            disconnect() { port.disconnected = true; port.lost?.(); }
          };
          ports.push(port);
          return port;
        }
      },
      storage: { session: { get: async () => ({}), set: async () => {} } }
    },
    CodexOverleafCompatibility: Compatibility,
    CodexOverleafNativeRequestIdentity: NativeRequestIdentity,
    CodexOverleafGlobalPreferences: { installBackground() {} },
    CodexOverleafSharedSessionsBackground: { installBackground() {} },
    CodexOverleafBackgroundUpdateSafety: { create: () => ({}) },
    CodexOverleafUpdateCoordinator: { init() {} }
  };
  for (const name of [
    'ManagedUpdateProjection', 'StorageRunActions', 'SharedSessionTransfer',
    'UpdateRuntimeIdentity', 'BootstrapMigration', 'UpdateConsent', 'UpdateRevocation'
  ]) {
    context[`CodexOverleaf${name}`] = {};
  }
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '../extension/src/background.js'), 'utf8'),
    context
  );

  const bridge = context.CodexOverleafNativeBridge;
  const sender = {
    id: 'ext-cancel-test',
    tab: { id: 11, url: 'https://www.overleaf.com/project/65f000000000000000000001' }
  };
  const compatibleEvidence = {
    status: 'ok',
    classification: 'compatible',
    native: {
      version: Compatibility.BUILD_TARGET_VERSION,
      protocolVersion: Compatibility.EXTENSION_PROTOCOL_VERSION,
      capabilities: {
        ...Object.fromEntries(Compatibility.REQUIRED_CAPABILITIES.map(cap => [cap, true])),
        antigravityRuntime: true
      }
    }
  };
  const sendFromContent = payload => new Promise(resolve => {
    onMessageListener({ type: 'codex-overleaf/native-request', payload }, sender, resolve);
  });

  const cancelMethods = [
    'codex.providers.test.cancel',
    'codex.providers.antigravity.login.cancel'
  ];

  // 1. Both cancel methods are in COMPATIBILITY_REQUIRED_METHODS (rejected without compatibility evidence).
  for (const method of cancelMethods) {
    const blocked = await sendFromContent({ id: `no-compat-${method}`, method, params: { operationId: 'op-1' } });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'native_update_required');
  }

  // 2. Retry class is 'best_effort': pending requests do NOT count as 'no_silent_retry' executionRequests,
  //    and disconnect fails with 'native_connection_failed' without replaying (unlike safe_read_retry)
  //    or 'native_execution_interrupted' (unlike no_silent_retry).
  const disconnectChecks = cancelMethods.map((method, idx) => sendFromContent({
    id: `disc-${idx}`,
    method,
    params: { operationId: `op-${idx}`, nativeCompatibility: compatibleEvidence }
  }));
  assert.equal(bridge.getPendingState().totalRequests, 2);
  assert.equal(bridge.getPendingState().executionRequests, 0, 'best_effort cancel requests must not count as executionRequests');
  assert.equal(ports.length, 1);
  assert.equal(ports[0].sent.length, 2);

  ports[0].lost();
  const disconnectResponses = await Promise.all(disconnectChecks);
  assert.equal(ports.length, 1, 'best_effort requests must not reconnect/replay on port disconnect');
  for (const res of disconnectResponses) {
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'native_connection_failed');
  }
  assert.equal(timing.timers.size, 0, 'disconnect clears request deadlines');

  // 3. Timeout is NATIVE_REQUEST_TIMEOUT_MS (60,000ms) for both cancel methods.
  const timeoutChecks = cancelMethods.map((method, idx) => sendFromContent({
    id: `timeout-${idx}`,
    method,
    params: { operationId: `op-t-${idx}`, nativeCompatibility: compatibleEvidence }
  }));
  timing.advance(59999);
  assert.equal(bridge.getPendingState().totalRequests, 2, 'must still be pending at 59,999ms');
  timing.advance(1);
  const timeoutResponses = await Promise.all(timeoutChecks);
  for (const res of timeoutResponses) {
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'native_request_timeout');
  }
  assert.equal(bridge.getPendingState().totalRequests, 0);
});
