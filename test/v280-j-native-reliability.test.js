'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const { createReadProgressGuard } = require('../native-host/src/readProgressGuard');
const { buildCodexInvocation, resolveCodexCommand } = require('../native-host/src/codexCommand');
const { formatModelUpgradeError } = require('../native-host/src/codexModelRecovery');

function loadNative(name, stubs, runtime = process) {
  const filename = path.join(__dirname, '../native-host/src', `${name}.js`);
  const nativeRequire = createRequire(filename);
  const context = {
    module: { exports: {} }, process: runtime, Buffer, setTimeout, clearTimeout, AbortController,
    require: dependency => stubs[dependency] || nativeRequire(dependency)
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

function barrierHosts(platform = 'linux') {
  const root = path.resolve('mirrors');
  const directory = path.join(root, 'paper');
  const legacyFile = path.join(directory, '.codex-stop-barrier.json');
  const files = new Map();
  const disk = {
    mkdirSync() {},
    openSync: file => file,
    writeFileSync: (file, data) => files.set(file, data),
    fsyncSync() {}, closeSync() {},
    renameSync(source, target) {
      files.set(target, files.get(source));
      files.delete(source);
    },
    statSync(file) {
      if (!files.has(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { size: files.get(file).length };
    },
    readFileSync: file => files.get(file),
    readdirSync(folder) {
      if (folder === root) return [{ name: 'paper', isDirectory: () => true }];
      assert.equal(folder, directory);
      return [...files.keys()].map(file => path.basename(file));
    },
    unlinkSync(file) {
      if (!files.delete(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }
  };
  const runtime = { pid: 42, platform, kill(group, signal) {
    assert.equal(signal, 0);
    if (group === -101) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  } };
  return {
    root, disk, legacyFile,
    host: () => loadNative('processStopBarrier', { 'node:fs': disk }, { ...runtime, pid: runtime.pid++ }),
    legacy: records => files.set(legacyFile, JSON.stringify(records)),
    readLegacy: () => files.has(legacyFile) ? JSON.parse(files.get(legacyFile)) : null
  };
}

test('pruning one stop barrier cannot erase a second Host’s concurrent publication', () => {
  const { host, root, readLegacy } = barrierHosts();
  const first = host();
  const second = host();
  let published = false;
  let exited = false;
  first.record('paper', root, { processId: 101, isStopped() {
    if (!published) {
      published = true;
      second.record('paper', root, { processId: 102, isStopped: () => exited });
    }
    return true;
  } });
  const blocked = first.isBlocked('paper', root);
  assert.equal(published, true);
  assert.equal(host().isBlocked('paper', root), true);
  assert.equal(blocked, true);
  assert.equal(first.getBlockedProjectCount(root), 1);
  assert.deepEqual(readLegacy().map(entry => entry.processId), [102]);
  exited = true;
  assert.equal(second.isBlocked('paper', root), false);
  assert.equal(host().getBlockedProjectCount(root), 0);
  assert.deepEqual(readLegacy(), []);
});

test('confirmed legacy groups are removed before PID reuse; cleanup errors fail closed', () => {
  const { host, root, disk, legacy, readLegacy } = barrierHosts();
  const stopped = { processId: 101, processGroup: true, platform: 'linux' };
  legacy([stopped]);
  const rename = disk.renameSync;
  disk.renameSync = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  assert.equal(host().isBlocked('paper', root), true);
  assert.deepEqual(readLegacy(), [stopped]);
  disk.renameSync = rename;
  assert.equal(host().isBlocked('paper', root), false);
  assert.deepEqual(readLegacy(), []);
});

test('a late rollback rename cannot resurrect a retired non-group identity', () => {
  const { host, root, disk, legacyFile, legacy, readLegacy } = barrierHosts();
  const first = host(), second = host();
  let exited = false;
  first.record('paper', root, { processId: 101, processGroup: false, isStopped: () => true });
  const stale = readLegacy();
  const rename = disk.renameSync;
  let blockedDuringRename;
  disk.renameSync = (source, target) => {
    if (target === legacyFile && disk.renameSync !== rename) {
      disk.renameSync = rename;
      blockedDuringRename = first.isBlocked('paper', root);
    }
    rename(source, target);
  };
  second.record('paper', root, { processId: 102, isStopped: () => exited });
  assert.equal(blockedDuringRename, true);
  assert.deepEqual(readLegacy().map(entry => entry.processId), [102]);
  exited = true;
  assert.equal(second.isBlocked('paper', root), false);
  legacy(stale);
  assert.equal(host().getBlockedProjectCount(root), 0);
  assert.deepEqual(readLegacy(), stale);
  assert.equal(host().isBlocked('paper', root), false);
  assert.deepEqual(readLegacy(), []);
});

test('an empty legacy array is not rewritten or unlinked over a concurrent legacy publication', () => {
  const { host, root, disk, legacyFile, legacy, readLegacy } = barrierHosts();
  const live = { processId: 102, processGroup: false, platform: 'linux' };
  legacy([]);
  const unlink = disk.unlinkSync, rename = disk.renameSync;
  let writes = 0;
  disk.unlinkSync = file => {
    if (file === legacyFile) { writes++; legacy([live]); }
    unlink(file);
  };
  disk.renameSync = (source, target) => {
    if (target === legacyFile) { writes++; legacy([live]); }
    rename(source, target);
  };
  host().isBlocked('paper', root);
  if (!writes) legacy([live]);
  assert.deepEqual(readLegacy(), [live]);
  assert.equal(writes, 0);
  assert.equal(host().isBlocked('paper', root), true);
});

test('legacy publication during mirror staging survives the projection replacement', () => {
  const { host, root, disk, legacyFile, legacy, readLegacy } = barrierHosts();
  const live = { processId: 102, processGroup: false, platform: 'linux' };
  legacy([]);
  disk.fsyncSync = file => {
    if (!file.startsWith(`${legacyFile}.`)) return;
    disk.fsyncSync = () => {};
    legacy([live]);
  };
  const owner = host();
  owner.record('paper', root, { processId: 103, isStopped: () => true });
  assert.deepEqual(readLegacy().map(entry => entry.processId), [102, 103]);
  assert.equal(owner.isBlocked('paper', root), true);
  assert.deepEqual(readLegacy(), [live]);
});

test('an older Host appending an untagged entry does not require a reorder-only mirror write', () => {
  const { host, root, legacy, readLegacy } = barrierHosts();
  host().record('paper', root, { processId: 103 });
  const appended = [...readLegacy(), { processId: 102, processGroup: false, platform: 'linux' }];
  legacy(appended);
  assert.equal(host().isBlocked('paper', root), true);
  assert.deepEqual(readLegacy(), appended);
});

test('a late rollback rename to empty reconciles a concurrent Host’s live UUID', () => {
  const { host, root, disk, legacyFile, readLegacy } = barrierHosts();
  const first = host(), second = host();
  first.record('paper', root, { processId: 101, isStopped: () => true });
  const rename = disk.renameSync;
  let interleaved = false;
  disk.renameSync = (source, target) => {
    if (target === legacyFile && !interleaved) {
      interleaved = true;
      second.record('paper', root, { processId: 102 });
    }
    rename(source, target);
  };
  assert.equal(first.isBlocked('paper', root), true);
  assert.equal(interleaved, true);
  assert.deepEqual(readLegacy()?.map(entry => entry.processId), [102]);
  assert.equal(host().isBlocked('paper', root), true);
});

test('UUID publication and retirement tolerate transient sharing errors across Hosts', () => {
  const { host, root, disk, legacyFile, readLegacy } = barrierHosts();
  const owner = host();
  const rename = disk.renameSync, unlink = disk.unlinkSync;
  const publishErrors = ['EPERM', 'EBUSY'], retireErrors = ['EACCES', 'EBUSY'];
  disk.renameSync = (source, target) => {
    if (target !== legacyFile && publishErrors.length) throw Object.assign(new Error('busy'), { code: publishErrors.shift() });
    rename(source, target);
  };
  let exited = false;
  const error = { processId: 103, isStopped: () => exited };
  owner.record('paper', root, error);
  assert.equal(error.stopBarrierPersistenceError, undefined);
  assert.equal(host().isBlocked('paper', root), true);
  exited = true;
  const stat = disk.statSync;
  disk.statSync = file => {
    if (file === legacyFile) return stat(file);
    disk.statSync = stat;
    throw Object.assign(new Error('locked'), { code: 'EACCES' });
  };
  assert.equal(owner.getBlockedProjectCount(root), 0);
  disk.unlinkSync = file => {
    if (file.endsWith('.json') && file !== legacyFile && retireErrors.length) throw Object.assign(new Error('busy'), { code: retireErrors.shift() });
    unlink(file);
  };
  assert.equal(owner.isBlocked('paper', root), false);
  assert.equal(host().isBlocked('paper', root), false);
  assert.deepEqual(readLegacy(), []);
  assert.deepEqual(disk.readdirSync(path.dirname(legacyFile)), [path.basename(legacyFile)]);
});

test('exhausted UUID publication reports loss of durability and keeps the local quarantine', () => {
  const { host, root, disk } = barrierHosts();
  const owner = host();
  let exited = false;
  const error = Object.assign(new Error('Unconfirmed exit.'), { processId: 102, isStopped: () => exited });
  disk.renameSync = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  owner.record('paper', root, error);
  assert.equal(error.stopBarrierPersistenceError, 'busy');
  assert.match(error.message, /persist/i);
  assert.equal(owner.isBlocked('paper', root), true);
  assert.equal(owner.getBlockedProjectCount(root), 1);
  exited = true;
  assert.equal(owner.isBlocked('paper', root), false);
});

test('failed retirement preserves exit evidence for the next admission or publication', () => {
  for (const next of ['isBlocked', 'record']) {
    const { host, root, disk, readLegacy } = barrierHosts();
    const owner = host();
    let confirmed = true;
    owner.record('paper', root, { processId: 103, isStopped: () => confirmed });
    const unlink = disk.unlinkSync;
    disk.unlinkSync = () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); };
    assert.equal(owner.isBlocked('paper', root), true);
    assert.equal(host().isBlocked('paper', root), true);
    confirmed = false;
    disk.unlinkSync = unlink;
    if (next === 'record') owner.record('paper', root, { processId: 104 });
    else assert.equal(owner.isBlocked('paper', root), false);
    assert.deepEqual(readLegacy().map(entry => entry.processId), next === 'record' ? [104] : []);
    assert.equal(host().isBlocked('paper', root), next === 'record');
  }
});

test('disconnect completion retries a pending retirement before relinquishing ownership', () => {
  const { host, root, disk } = barrierHosts();
  const lifecycle = loadNative('nativeRunLifecycle', { './processStopBarrier': host(), './debugLog': { logDebug() {} } });
  const run = lifecycle.register({ controller: new AbortController(), projectKey: 'paper', rootDir: root });
  run.trackProcess({ processId: 103, isStopped: () => true });
  assert.equal(lifecycle.quarantineActiveOperations().length, 0);
  const unlink = disk.unlinkSync;
  let locked = true;
  disk.unlinkSync = file => {
    if (locked) {
      locked = false;
      throw new Error('temporarily unavailable');
    }
    unlink(file);
  };
  run.complete();
  assert.equal(host().isBlocked('paper', root), false);
});

test('Windows disconnect retires a confirmed non-group UUID after a one-shot read failure', () => {
  const { host, root, disk, legacyFile, readLegacy } = barrierHosts('win32');
  const lifecycle = loadNative('nativeRunLifecycle', { './processStopBarrier': host(), './debugLog': { logDebug() {} } });
  const run = lifecycle.register({ controller: new AbortController(), projectKey: 'paper', rootDir: root });
  let exited = false;
  run.trackProcess({ processId: 103, processGroup: false, isStopped: () => exited });
  assert.equal(lifecycle.quarantineActiveOperations().length, 0);
  assert.equal(host().getBlockedProjectCount(root), 1);
  const read = disk.readFileSync;
  let failed = false;
  disk.readFileSync = file => {
    if (file !== legacyFile && !failed) {
      failed = true;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return read(file);
  };
  exited = true;
  run.complete();
  assert.equal(failed, true);
  assert.equal(host().getBlockedProjectCount(root), 0);
  assert.equal(host().isBlocked('paper', root), false);
  assert.deepEqual(readLegacy(), []);
});

test('Windows disconnect rechecks local exits and keeps unreadable UUIDs pending until validated', () => {
  const { host, root, disk, legacyFile, readLegacy } = barrierHosts('win32');
  const owner = host();
  const lifecycle = loadNative('nativeRunLifecycle', { './processStopBarrier': owner, './debugLog': { logDebug() {} } });
  const run = lifecycle.register({ controller: new AbortController(), projectKey: 'paper', rootDir: root });
  let confirmed = true, checks = 0;
  run.trackProcess({ processId: 103, isStopped: () => confirmed });
  run.trackProcess({ processId: 104, isStopped: () => ++checks > 1 });
  assert.equal(lifecycle.quarantineActiveOperations().length, 0);
  const locked = readLegacy().find(entry => entry.processId === 103);
  const directory = path.dirname(legacyFile);
  const name = `.codex-stop-barrier.${locked.recordId}.json`;
  const read = disk.readFileSync;
  disk.readFileSync = file => {
    if (file === path.join(directory, name)) throw Object.assign(new Error('locked'), { code: 'EACCES' });
    return read(file);
  };
  run.complete();
  assert.deepEqual(disk.readdirSync(directory).filter(file => file !== path.basename(legacyFile)), [name]);
  assert.equal(host().getBlockedProjectCount(root), 1);
  confirmed = false;
  disk.readFileSync = read;
  owner.record('paper', root, { processId: 105 });
  assert.deepEqual(readLegacy().map(entry => entry.processId), [105]);
});

test('rollback rename retries transient Windows sharing errors without losing existing identities', () => {
  const { host, root, disk, legacyFile, readLegacy } = barrierHosts();
  host().record('paper', root, { processId: 101 });
  const rename = disk.renameSync;
  const errors = ['EPERM', 'EACCES'];
  disk.renameSync = (source, target) => {
    if (target === legacyFile && errors.length) throw Object.assign(new Error('busy'), { code: errors.shift() });
    rename(source, target);
  };
  host().record('paper', root, { processId: 102 });
  assert.deepEqual(readLegacy().map(entry => entry.processId).sort(), [101, 102]);
  assert.equal(disk.readdirSync(path.dirname(legacyFile)).some(name => name.endsWith('.tmp')), false);
});

test('rollback sees live records and the owning Host can retire only its tagged copy', () => {
  const { host, root, legacy, readLegacy } = barrierHosts();
  const other = { processId: 102, processGroup: true, platform: 'linux' };
  legacy([other]);
  const owner = host();
  let exited = false;
  owner.record('paper', root, { processId: 103, isStopped: () => exited });
  assert.deepEqual(readLegacy().map(entry => entry.processId), [102, 103]);
  assert.ok(readLegacy()[1].recordId);
  exited = true;
  assert.equal(owner.isBlocked('paper', root), true);
  assert.deepEqual(readLegacy(), [other]);
  assert.equal(host().isBlocked('paper', root), true);
});

test('a full legacy array cannot invalidate quarantine or become unreadable when a new Host publishes', () => {
  const { host, root, legacy, readLegacy } = barrierHosts();
  legacy(Array(64).fill({ processId: 101, processGroup: true, platform: 'linux' }));
  const owner = host();
  let exited = false;
  owner.record('paper', root, { processId: 103, isStopped: () => exited });
  assert.equal(host().isBlocked('paper', root), true);
  assert.deepEqual(readLegacy().map(entry => entry.processId), [103]);
  assert.equal(host().getBlockedProjectCount(root), 1);
  exited = true;
  assert.equal(owner.isBlocked('paper', root), false);
});

test('legacy stop arrays, unknown records and failed publications stay quarantined until proven stopped', () => {
  const { host, root, legacy, readLegacy, disk } = barrierHosts();
  const stopped = { processId: 101, processGroup: true, platform: 'linux' };
  legacy([stopped, { ...stopped, processId: 102 }]);
  assert.equal(host().isBlocked('paper', root), true);
  legacy([null]);
  assert.equal(host().getBlockedProjectCount(root), 1);
  legacy([{ recordId: { toString: null } }]);
  assert.equal(host().isBlocked('paper', root), true);
  const malformed = { processId: 102, processGroup: false, recordId: 'a'.repeat(36) };
  legacy([malformed]);
  assert.equal(host().isBlocked('paper', root), true);
  assert.deepEqual(readLegacy(), [malformed]);
  legacy([stopped]);
  const owner = host();
  assert.equal(owner.isBlocked('paper', root), false);
  disk.openSync = () => { throw new Error('disk full'); };
  let exited = false;
  const error = { processId: 103, isStopped: () => exited };
  owner.record('paper', root, error);
  assert.equal(error.stopBarrierPersistenceError, 'disk full');
  assert.equal(owner.isBlocked('paper', root), true);
  assert.equal(owner.getBlockedProjectCount(root), 1);
  exited = true;
  assert.equal(owner.isBlocked('paper', root), false);
});

function fakeProcess({ stop = async () => {}, close = async () => {} } = {}) {
  const launches = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  });
  const stubs = {
    'node:child_process': { spawn(file, args, options) { launches.push({ file, args, options }); return child; } },
    './codexHome': { buildCodexHomeEnv: env => env },
    './codexSessionTiming': { ...require('../native-host/src/codexSessionTiming'), stopCodexAppServer: stop },
    './codexProviderLaunch': {
      ...require('../native-host/src/codexProviderLaunch'),
      prepareProviderLaunch: async launch => ({ launch, close })
    },
    './debugLog': { logDebug() {}, truncateText: value => value }
  };
  return { child, launches, load: name => loadNative(name, stubs) };
}

const nextTick = () => new Promise(resolve => setImmediate(resolve));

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

function toolDiscovery(platform = 'win32') {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const bin = windows ? 'C:\\Users\\First Last\\npm & %other%!' : '/fixture/tools';
  const command = paths.join(bin, windows ? 'codex.cmd' : 'codex');
  const files = new Set([command, paths.join(bin, 'codex'), paths.join(bin, 'codex.ps1')]);
  const probes = [];
  const stubs = {
    'node:path': paths,
    'node:fs': {
      constants: fs.constants, realpathSync: file => file,
      statSync: file => ({ isFile: () => files.has(file) }),
      accessSync(file) { if (!files.has(file)) throw new Error('missing'); }
    },
    'node:child_process': { spawnSync(file, args, options) {
      probes.push({ file, args, options });
      return { stdout: 'codex-cli 1.2.3' };
    } }
  };
  const commands = loadNative('codexCommand', stubs);
  stubs['./codexCommand'] = commands;
  const identity = loadNative('codexRuntimeIdentity', stubs);
  const environment = loadNative('nativeEnvironment', { ...stubs, './codexRuntimeIdentity': identity });
  const env = { PATH: bin, PATHEXT: '.PS1;.COM;.EXE;.BAT;.CMD' };
  const options = { platform, env, defaultPathSegments: [], readLoginShellEnv: () => null };
  return { bin, command, commands, files, probes, identity, environment, env, options, paths };
}

function assertBatchLaunch({ file, args, options }, command, suffix) {
  assert.equal(file, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(options.env.NoDefaultCurrentDirectoryInExePath, '1');
  assert.equal(options.shell, false);
  assert.equal(options.windowsVerbatimArguments, true);
  assert.deepEqual(Array.from(args).slice(0, 4), ['/d', '/v:off', '/s', '/c']);
  assert.ok(args[4].startsWith('""%CODEX_OVERLEAF_CLI_COMMAND%" '));
  assert.ok(args[4].endsWith(`${suffix}"`));
  assert.equal(args[4].includes(command), false);
  assert.equal(options.env.CODEX_OVERLEAF_CLI_COMMAND, command);
}

test('both Windows discovery paths and the selected command use the npm cmd shim, not a POSIX shim', () => {
  const { bin, command, files, probes, identity, environment, env, options } = toolDiscovery();
  assert.deepEqual([...identity.discoverCodexCandidates(bin, options)], [command]);
  assert.equal(environment.resolveExecutable('codex', bin, options), command);
  const startup = environment.buildNativeRuntimeEnv(env, options);
  assert.equal(resolveCodexCommand(startup), command);
  assert.equal(probes.length, 1);
  assertBatchLaunch(probes[0], command, '--version');
  files.delete(command);
  assert.equal(identity.discoverCodexCandidates(bin, options).length, 0);
  assert.equal(environment.resolveExecutable('codex', bin, options), '');
});

test('explicit and legacy Windows paths resolve runnable siblings even with unsupported PATHEXT', () => {
  const { bin, command, files, probes, identity, environment, env, options } = toolDiscovery();
  const bare = path.win32.join(bin, 'codex');
  const alternate = 'C:\\other\\codex.exe';
  files.add(alternate);
  const pinned = { ...env, PATH: 'C:\\other', PATHEXT: '.PS1;.JS', CODEX_OVERLEAF_CODEX_PATH: bare,
    CODEX_OVERLEAF_PLATFORM: 'win32' };
  assert.equal(environment.resolveExecutable('codex', bin, { ...options, env: pinned }), command);
  const built = environment.buildNativeRuntimeEnv(pinned, options);
  assert.equal(identity.getCodexRuntimeIdentityFromEnv(built).selected.path, command);
  assert.equal(built.CODEX_OVERLEAF_CODEX_PATH, command);
  assert.equal(environment.refreshCodexRuntimeEnv(pinned, options).CODEX_OVERLEAF_CODEX_PATH, command);
  assert.equal(environment.refreshCodexRuntimeEnv(built, options).CODEX_OVERLEAF_CODEX_PATH, command);
  assert.ok(probes.every(probe => probe.file !== bare));
  const executable = probes.find(probe => probe.file === alternate);
  assert.equal(executable.options.shell, false);
  assert.deepEqual(Array.from(executable.args), ['--version']);
  files.delete(command);
  for (const invalid of [bare, `${bare}.ps1`, `${bare}.exe`]) {
    const missing = environment.buildNativeRuntimeEnv({ ...pinned, CODEX_OVERLEAF_CODEX_PATH: invalid }, options);
    assert.equal(missing.CODEX_OVERLEAF_CODEX_PATH, '');
    assert.equal(environment.refreshCodexRuntimeEnv(missing, options).CODEX_OVERLEAF_CODEX_PATH, '');
  }
});

test('Windows discovery excludes working-directory paths and refuses relative pins without falling back', () => {
  const { bin, command, files, identity, environment, env, options } = toolDiscovery();
  const relative = ['.', 'tools', 'C:tools', '\\tools'];
  for (const folder of relative) files.add(path.win32.join(folder, 'codex.cmd'));
  const pathValue = `;  ;${relative.join(';')};  ${bin}  ;`;
  assert.deepEqual([...identity.discoverCodexCandidates(pathValue, options)], [command]);
  assert.equal(environment.resolveExecutable('codex', pathValue, options), command);
  for (const folder of relative) {
    const pinned = { ...env, CODEX_OVERLEAF_PLATFORM: 'win32', CODEX_OVERLEAF_CODEX_PATH: `${folder}\\codex.cmd` };
    assert.equal(resolveCodexCommand(pinned), '');
    assert.equal(environment.buildNativeRuntimeEnv(pinned, options).CODEX_OVERLEAF_CODEX_PATH, '');
    assert.equal(environment.refreshCodexRuntimeEnv(pinned, options).CODEX_OVERLEAF_CODEX_PATH, '');
  }
});

for (const platform of ['linux', 'darwin', 'win32']) {
  test(`${platform} bare CLI pins follow absolute PATH entries at startup, refresh and launch`, () => {
    const { bin, command, commands, files, identity, environment, env, options, paths } = toolDiscovery(platform);
    const names = platform === 'win32' ? ['codex', 'codex.cmd'] : ['codex'];
    const basename = paths.basename(command);
    for (const folder of ['.', 'tools']) files.add(paths.join(folder, basename));
    const other = paths.join(bin, 'second');
    files.add(paths.join(other, basename));
    for (const name of names) {
      const pinned = { ...env, PATH: ['', '.', 'tools', bin, other].join(paths.delimiter),
        CODEX_OVERLEAF_PLATFORM: platform, CODEX_OVERLEAF_CODEX_PATH: name };
      const built = environment.buildNativeRuntimeEnv(pinned, options);
      assert.equal(built.CODEX_OVERLEAF_CODEX_PATH, command);
      assert.equal(identity.getCodexRuntimeIdentityFromEnv(built).pinnedPath, name);
      assert.equal(commands.resolveCodexCommand(pinned), command);
      assert.equal(environment.refreshCodexRuntimeEnv(pinned, options).CODEX_OVERLEAF_CODEX_PATH, command);
      const moved = { ...built, PATH: other };
      assert.equal(environment.refreshCodexRuntimeEnv(moved, options).CODEX_OVERLEAF_CODEX_PATH, paths.join(other, basename));
      assert.equal(commands.resolveCodexCommand({ ...pinned, PATH: ['.', 'tools'].join(paths.delimiter) }), '');
    }
  });

  test(`${platform} LaTeX and Antigravity discovery skip relative PATH directories`, () => {
    const { bin, files, environment, env, options, paths } = toolDiscovery(platform);
    const suffix = platform === 'win32' ? '.exe' : '';
    const relative = ['', '.', 'tools'];
    for (const folder of [...relative, bin]) {
      for (const name of ['latexmk', 'agy']) files.add(paths.join(folder, name + suffix));
    }
    for (const absolute of [false, true]) {
      const PATH = [...relative, absolute ? bin : ''].join(paths.delimiter);
      const built = environment.buildNativeRuntimeEnv({ ...env, PATH }, options);
      assert.equal(built.CODEX_OVERLEAF_LATEXMK_PATH, absolute ? paths.join(bin, `latexmk${suffix}`) : '');
      assert.equal(environment.resolveAntigravityExecutable({ ...env, PATH }, options), absolute ? paths.join(bin, `agy${suffix}`) : '');
    }
  });
}

test('Windows batch launches honor mixed-case system variables and disable default CWD search', () => {
  const env = { sYstEMrOOt: 'D:\\Win', NODEFAULTCURRENTDIRECTORYINEXEPATH: '0' };
  const launch = () => buildCodexInvocation('D:\\bin\\codex.cmd', ['--version'], env, 'win32');
  const invocation = launch();
  assert.equal(invocation.command, 'D:\\Win\\System32\\cmd.exe');
  assert.equal(invocation.options.env.NoDefaultCurrentDirectoryInExePath, '1');
  assert.equal(invocation.options.env.NODEFAULTCURRENTDIRECTORYINEXEPATH, undefined);
  assert.equal(env.NODEFAULTCURRENTDIRECTORYINEXEPATH, '0');
  env.cOmSpEC = 'E:\\system\\cmd.exe';
  assert.equal(launch().command, env.cOmSpEC);
});

test('missing CLI pins still receive pinned upgrade guidance', () => {
  const { environment, env, options } = toolDiscovery();
  const missing = environment.buildNativeRuntimeEnv({ ...env, CODEX_OVERLEAF_CODEX_PATH: 'C:\\missing\\codex.cmd' }, options);
  assert.equal(missing.CODEX_OVERLEAF_CODEX_PATH, '');
  const error = formatModelUpgradeError({ status: 400, type: 'invalid_request_error',
    message: "The 'fixture' model requires a newer version of Codex" }, missing);
  assert.equal(error.details.pinned, true);
});

test('legacy runtime events use the selected snapshot without probing the live filesystem', () => {
  const probes = [];
  const identity = loadNative('codexRuntimeIdentity', { 'node:fs': {
    statSync(file) { probes.push(file); throw new Error('no longer available'); },
    realpathSync(file) { probes.push(file); throw new Error('no longer available'); }
  } });
  const env = { CODEX_OVERLEAF_PLATFORM: 'win32', CODEX_OVERLEAF_CODEX_PATH: 'C:\\bin\\codex.cmd',
    CODEX_OVERLEAF_CODEX_VERSION: '1.2.3' };
  const event = identity.buildCodexRuntimeEvent(env);
  assert.deepEqual(probes, []);
  assert.equal(event.detail.path, env.CODEX_OVERLEAF_CODEX_PATH);
  assert.equal(event.detail.version, env.CODEX_OVERLEAF_CODEX_VERSION);
});

test('Windows app-server, fork and skills pass batch paths and dynamic TOML without shell interpolation', async () => {
  const providerName = 'First "Last" & | < > ^ (x) %other% ! C:\\folder\\';
  for (const operation of ['session', 'fork', 'skills']) {
    const { child, launches, load } = fakeProcess();
    const command = `C:\\First Last\\npm & %other%!\\codex.${operation === 'fork' ? 'bat' : 'cmd'}`;
    const env = { CODEX_OVERLEAF_PLATFORM: 'win32', CODEX_OVERLEAF_CODEX_PATH: command };
    const running = operation === 'session'
      ? load('codexSessionRunner').runCodexAppServerSession({ env, speedTier: 'fast', emit() {},
        providerLaunch: { providerName, modelId: 'model', baseUrl: 'https://example.com', wireApi: 'responses' } })
      : operation === 'fork' ? load('codexThreadFork').forkCodexThread({ threadId: 'thread', lastTurnId: 'turn' }, env)
        : load('codexLocalSkills').listCodexLocalSkills({ env });
    await nextTick();
    try {
      assert.equal(launches.length, 1);
      assertBatchLaunch(launches[0], command, 'app-server --listen stdio://');
      if (operation === 'session') {
        const { args, options } = launches[0];
        assert.doesNotMatch(args[4], /First|other|service_tier|model_providers/);
        const configs = [...args[4].matchAll(/-c "%([^%]+)%"/g)].map(match => options.env[match[1]]);
        assert.ok(configs.every(value => !/[&|<>^()%!\r\n]/.test(value)));
        const name = configs.find(value => value.startsWith('model_providers.codex_overleaf_custom.name='));
        assert.equal(JSON.parse(name.split('=')[1].replaceAll('\\"', '"')), providerName);
        assert.ok(configs.includes('service_tier=\\"fast\\"'));
      }
      assert.equal(env.CODEX_OVERLEAF_CLI_COMMAND, undefined);
    } finally {
      child.emit('error', new Error('end fixture'));
      await assert.rejects(running);
    }
  }
});

test('executable search skips POSIX directories and non-executable files', () => {
  const stubs = {
    'node:path': path.posix,
    'node:fs': {
      constants: fs.constants,
      statSync: file => ({ isFile: () => file !== '/dir/codex' }),
      accessSync(file, mode) { if (mode === fs.constants.X_OK && file === '/text/codex') throw new Error('not executable'); }
    }
  };
  const identity = loadNative('codexRuntimeIdentity', stubs);
  const environment = loadNative('nativeEnvironment', { ...stubs, './codexRuntimeIdentity': identity });
  assert.equal(environment.resolveExecutable('codex', '/dir:/text:/bin', { platform: 'linux' }), '/bin/codex');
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

function read(command, aggregatedOutput, extra = {}) {
  return { type: 'commandExecution', status: 'completed', exitCode: 0, command, aggregatedOutput, ...extra };
}

test('truncated or unobserved broad reads do not make disjoint chunks redundant', () => {
  const lines = 'line\n'.repeat(100);
  for (const broad of [read('head -n 1000 main.tex', `${lines}...output truncated...\n${lines}`),
    read('head -n 1000 main.tex', `${lines}part…4200 tokens truncated…tail\n${lines.repeat(8)}`),
    read('head -n 1000 main.tex', lines.repeat(10), { truncated: true }), read('head -n 1000 main.tex')]) {
    const guard = createReadProgressGuard();
    guard.observe(broad);
    const actions = [];
    let overlap = 0;
    for (let start = 101; start <= 701; start += 100) {
      const decision = guard.observe(read(`sed -n '${start},${start + 99}p' main.tex`, lines));
      overlap += decision.evidence.overlapRatio;
      if (decision.action !== 'none') actions.push([decision.evidence.readCount, decision.action]);
      if (decision.action === 'steer') guard.acknowledgeSteer();
    }
    assert.deepEqual(actions, []);
    assert.equal(overlap, 0);
  }
});

test('progress guard still steers and aborts exact repeats and credits only visible lines', () => {
  const guard = createReadProgressGuard();
  const repeated = read('head -n 1000 main.tex');
  for (let count = 1; count <= 8; count++) {
    const decision = guard.observe(repeated);
    assert.equal(decision.action, count === 6 ? 'steer' : count === 8 ? 'abort' : 'none');
    if (decision.action === 'steer') guard.acknowledgeSteer();
  }
  const coverage = createReadProgressGuard();
  coverage.observe(read('head -n 1000 main.tex', 'line\n'.repeat(100)));
  assert.equal(coverage.observe(read("sed -n '1,100p' main.tex")).evidence.overlapRatio, 1);
  assert.equal(coverage.observe(read("sed -n '101,200p' main.tex")).evidence.overlapRatio, 0);
});

test('ordinary truncation prose counts as coverage and only the prefix before a tool marker is credited', () => {
  const lines = 'Truncated SVD: tokens truncated to 512\n'.repeat(100);
  for (const [output, flags] of [[lines, {}], [`${lines}...output truncated...\n${lines}`, {}],
    [`${lines}…123 tokens truncated…\n${lines}`, { aggregatedOutputTruncated: true }]]) {
    const guard = createReadProgressGuard();
    guard.observe(read('head -n 1000 main.tex', output, flags));
    assert.equal(guard.observe(read("sed -n '1,100p' main.tex")).evidence.overlapRatio, 1);
    assert.equal(guard.observe(read("sed -n '101,200p' main.tex")).evidence.overlapRatio, 0);
  }
});

test('LaTeX captions and inline bare markers are content, not tool truncation', () => {
  const lines = '\\caption[Truncated]{A truncated normal distribution}\nThe result …truncated… is discussed.\n'.repeat(50);
  for (const marker of ['', '[... output truncated ...]', '…truncated…', '[truncated]', '...output truncated...']) {
    const guard = createReadProgressGuard();
    guard.observe(read('head -n 1000 main.tex', marker ? `${lines}  ${marker}  \r\n${lines}` : lines));
    assert.equal(guard.observe(read("sed -n '1,100p' main.tex")).evidence.overlapRatio, 1);
    assert.equal(guard.observe(read("sed -n '101,200p' main.tex")).evidence.overlapRatio, 0);
  }
});

test('inline and standalone CLI middle truncation markers exclude the partial line and the entire suffix', () => {
  const lines = 'Truncated SVD: tokens truncated to 512\r\n'.repeat(100);
  for (const marker of ['…4200 tokens truncated…', '...42 chars truncated...', '… 6 bytes truncated …', '...12 lines truncated...']) {
    for (const fragment of ['', 'first half']) {
      const guard = createReadProgressGuard();
      guard.observe(read('head -n 1000 main.tex', `${lines}${fragment}${marker}${fragment}\r\n${lines}`));
      assert.equal(guard.observe(read("sed -n '1,100p' main.tex")).evidence.overlapRatio, 1);
      assert.equal(guard.observe(read("sed -n '101,200p' main.tex")).evidence.overlapRatio, 0);
    }
  }
});
