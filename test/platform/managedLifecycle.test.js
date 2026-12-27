'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { managedFixture, loadWithFs, pingInstalled, stageLocalUpdate } = require('../helpers/managedUpdateFixture');
const { readManagedRuntimeEvidence } = require('../../native-host/src/managedRuntimeEvidence');
const updater = require('../../native-host/src/updateManager');
const targetVersion = require('../../package.json').version;
const sourceVersion = '0.0.1';

test('the PowerShell installer passes its pinned ref to Managed and stops on a failed Git operation', async context => {
  const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const shellArgs = ['-NoProfile', '-NonInteractive', '-Command'];
  if (spawnSync(shell, [...shellArgs, 'exit 0']).error?.code === 'ENOENT') {
    return context.skip('PowerShell unavailable; run the installer contract on Windows or a host with pwsh');
  }
  const { writeVersionPinnedPowerShellInstallScript } = await import('../../scripts/build-release.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'col-installer-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const releaseRef = `v${targetVersion}-rc.7`, override = `v${targetVersion}-rc.8`;
  const targetPath = path.join(home, 'install.ps1');
  writeVersionPinnedPowerShellInstallScript({ sourcePath: path.resolve(__dirname, '../../install.ps1'), targetPath, releaseRef });
  const source = path.join(home, 'source');
  fs.mkdirSync(path.join(source, '.git'), { recursive: true });
  for (const [failure, ref] of [['', ''], ['', override], ['clone', ''], ['fetch', ''], ['checkout', '']]) {
    const result = spawnSync(shell, [...shellArgs, `
      $env:PATH = $env:HOME
      function git {
        $global:LASTEXITCODE = if ($env:FAIL_GIT -and ($args -contains $env:FAIL_GIT)) { 23 } else { 0 }
      }
      function npm { $global:LASTEXITCODE = if ($env:FAIL_GIT) { 24 } else { 0 } }
      function node { [Console]::Error.WriteLine($env:CODEX_OVERLEAF_RELEASE_REF); $global:LASTEXITCODE = 42 }
      try { & $env:INSTALLER } catch { exit $global:LASTEXITCODE }
    `], { cwd: home, encoding: 'utf8', env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, LOCALAPPDATA: home,
      TEMP: home, TMP: home, INSTALLER: targetPath, FAIL_GIT: failure, CODEX_OVERLEAF_REF: ref,
      CODEX_OVERLEAF_INSTALL_DIR: failure === 'clone' ? path.join(home, 'fresh') : source
    } });
    assert.equal(result.status, failure ? 23 : 42, result.stderr);
    assert.equal(result.stderr.trim(), failure ? '' : ref || releaseRef);
  }
});

// Synthetic version numbers exercise filesystem/process behavior. Compatibility
// with an actual published predecessor is checked by verify:update-hop.
function linkToUserFile(t, root, link) {
  const target = path.join(root, 'user-file');
  fs.writeFileSync(target, 'untouched', { mode: 0o600 });
  const mode = fs.statSync(target).mode;
  fs.mkdirSync(path.dirname(link), { recursive: true });
  try { fs.symlinkSync(target, link, 'file'); }
  catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('File symlinks require Windows permission');
    throw error;
  }
  return destination => {
    assert.equal(fs.readlinkSync(destination), target);
    assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');
    assert.equal(fs.statSync(target).mode, mode);
  };
}

for (const name of ['bridge', 'manifest']) {
  test('Managed install refuses a symlink at the registration ' + name, t => {
    const f = managedFixture(t);
    const destination = name === 'bridge' ? f.bridge : f.registration.manifestPath;
    const checkLink = linkToUserFile(t, f.root, destination);
    if (!checkLink) return;
    assert.throws(() => f.install(targetVersion), error => {
      assert.ok(error.message.includes(destination));
      assert.match(error.message, /remove .*link/i);
      return true;
    });
    checkLink(destination);
    assert.equal(fs.existsSync(name === 'bridge' ? f.registration.manifestPath : f.bridge), false);
    assert.equal(fs.existsSync(f.managedRoot), false);
    assert.equal(f.registry.size, 0);
  });
}

function installerWithRename(f, renameSync) {
  const recovery = loadWithFs('native-host/src/managedInstallRecovery.js', { ...fs, renameSync });
  return f.loadInstaller({ './managedInstallRecovery': recovery });
}

for (const name of ['bridge', 'manifest']) {
  test('first Managed install can retry after a persistent busy ' + name, t => {
    const f = managedFixture(t);
    const files = [f.bridge, f.registration.manifestPath];
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'previous ' + path.basename(file), { mode: 0o600 });
    }
    const busy = name === 'bridge' ? f.bridge : f.registration.manifestPath;
    const faulty = installerWithRename(f, (source, target) => {
      if (target === busy) throw Object.assign(new Error('Registration busy'), { code: 'EBUSY' });
      return fs.renameSync(source, target);
    });
    let failure;
    try { f.install(targetVersion, faulty); } catch (error) { failure = error; }
    for (const file of files) {
      assert.equal(fs.readFileSync(file, 'utf8'), 'previous ' + path.basename(file));
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    assert.equal(f.install(targetVersion).action, 'installed');
    assert.equal(failure?.code, 'EBUSY');
  });
}

test('first Managed install can retry after a late registration symlink prevents recovery', t => {
  const f = managedFixture(t);
  const link = path.join(f.root, 'replacement');
  const checkLink = linkToUserFile(t, f.root, link);
  if (!checkLink) return;
  const faulty = installerWithRename(f, (source, target) => {
    if (target === f.registration.manifestPath) {
      fs.renameSync(link, f.bridge);
      throw new Error('Registration unavailable');
    }
    return fs.renameSync(source, target);
  });
  assert.throws(() => f.install(targetVersion, faulty), { code: 'managed_install_restore_failed' });
  checkLink(f.bridge);
  fs.unlinkSync(f.bridge);
  assert.equal(f.install(targetVersion).action, 'installed');
});

test('Managed install atomically replaces regular registration files without modifying their old inodes', async t => {
  const f = managedFixture(t);
  const files = [f.bridge, f.registration.manifestPath];
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'previous', { mode: 0o600 });
    fs.linkSync(file, file + '.original');
  }
  const replaced = new Set();
  const installer = installerWithRename(f, (source, target) => {
    if (files.includes(target)) {
      assert.equal(path.dirname(source), path.dirname(target));
      assert.equal(fs.readFileSync(target, 'utf8'), 'previous');
      if (process.platform !== 'win32') assert.equal(fs.statSync(source).mode & 0o777, target === f.bridge ? 0o755 : 0o600);
      replaced.add(target);
    }
    return fs.renameSync(source, target);
  });
  const installed = f.install(targetVersion, installer);
  assert.deepEqual(replaced, new Set(files));
  for (const file of files) {
    assert.equal(fs.readFileSync(file + '.original', 'utf8'), 'previous');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file + '.original').mode & 0o777, 0o600);
  }
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(f.bridge).mode & 0o777, 0o755);
    assert.equal(fs.statSync(f.registration.manifestPath).mode & 0o777, 0o600);
  }
  const manifest = JSON.parse(fs.readFileSync(f.registration.manifestPath));
  assert.equal(manifest.path, f.bridge);
  assert.deepEqual(manifest.allowed_origins, [installed.allowedOrigin]);
  assert.equal((await pingInstalled(f)).result.version, targetVersion);
});

test('Managed recovery leaves a late bridge symlink alone and restores the regular manifest', t => {
  const f = managedFixture(t);
  const link = path.join(f.root, 'replacement');
  const checkLink = linkToUserFile(t, f.root, link);
  if (!checkLink) return;
  f.install(sourceVersion);
  const manifest = f.registration.manifestPath;
  fs.writeFileSync(manifest, 'previous registration');
  const mode = fs.statSync(manifest).mode;
  const faulty = f.loadInstaller({ './updateManager': { settleReinstalledUpdate() {
    fs.renameSync(link, f.bridge);
    throw new Error('Settlement failed');
  } } });
  assert.throws(() => f.install(targetVersion, faulty), { code: 'managed_install_restore_failed' });
  checkLink(f.bridge);
  assert.equal(fs.readFileSync(manifest, 'utf8'), 'previous registration');
  assert.equal(fs.statSync(manifest).mode, mode);
});

function failManifestReplacement(f) {
  let failed = false;
  return installerWithRename(f, (source, target) => {
    if (!failed && target === f.registration.manifestPath) {
      failed = true;
      throw Object.assign(new Error('Registration unavailable'), { code: 'EACCES' });
    }
    return fs.renameSync(source, target);
  });
}

test('failed registration preserves an installed pair that can still start', async t => {
  const f = managedFixture(t);
  f.install(sourceVersion);
  const manifestPath = path.join(f.context.extensionRoot, 'manifest.json');
  const original = fs.readFileSync(manifestPath);
  if (process.platform !== 'win32') fs.chmodSync(f.bridge, 0o700);
  const originalMode = fs.statSync(f.bridge).mode;
  const registrationDir = path.dirname(f.registration.manifestPath);
  const previousFiles = fs.readdirSync(registrationDir);
  assert.throws(() => f.install(targetVersion, failManifestReplacement(f)), /Registration unavailable/);
  assert.deepEqual(fs.readdirSync(registrationDir), previousFiles);
  assert.equal(fs.statSync(f.bridge).mode, originalMode);
  assert.deepEqual(fs.readFileSync(manifestPath), original);
  assert.equal(f.registry.get(f.registration.registryKey), f.registration.manifestPath);
  assert.equal((await pingInstalled(f)).result.version, sourceVersion);
  assert.equal((await pingInstalled(f, 'update.status')).result.installedAligned, true);
});

test('rollback restores the active Native pointer when its comparison read is denied', async t => {
  const f = managedFixture(t);
  f.install(sourceVersion);
  const pointer = path.join(f.context.nativeRoot, 'active-version');
  const settlementError = new Error('Settlement failed');
  let rollingBack = false;
  let denied = false;
  const recovery = loadWithFs('native-host/src/managedInstallRecovery.js', { ...fs, openSync(file, ...args) {
    if (rollingBack && file === pointer) {
      denied = true;
      throw Object.assign(new Error('Pointer unreadable'), { code: 'EACCES' });
    }
    return fs.openSync(file, ...args);
  } });
  const faulty = f.loadInstaller({
    './managedInstallRecovery': recovery,
    './updateManager': { settleReinstalledUpdate() {
      rollingBack = true;
      throw settlementError;
    } }
  });
  let failure;
  try { f.install(targetVersion, faulty); } catch (error) { failure = error; }
  assert.equal(denied, true);
  assert.equal(fs.readFileSync(pointer, 'utf8').trim(), sourceVersion);
  assert.equal(failure, settlementError);
  assert.equal((await pingInstalled(f)).result.version, sourceVersion);
});

test('failed same-version reinstall retains the previous executable bytes', async t => {
  const f = managedFixture(t);
  const originalPackage = f.packageFor(targetVersion);
  const sentinel = 'native-host/src/install-sentinel.txt';
  fs.writeFileSync(path.join(originalPackage, sentinel), 'original');
  f.install(targetVersion);
  const replacement = f.packageFor(targetVersion, '-replacement');
  fs.writeFileSync(path.join(replacement, sentinel), 'replacement');
  assert.throws(() => f.install(targetVersion, failManifestReplacement(f), '-replacement'), /Registration unavailable/);
  assert.equal(fs.readFileSync(path.join(f.context.nativeRoot, 'versions', targetVersion, sentinel), 'utf8'), 'original');
  assert.equal((await pingInstalled(f)).result.version, targetVersion);
});

test('the Managed bridge Node path prefers stable links and skips ephemeral PATH entries', {
  skip: process.platform === 'win32' && 'Symlinked Node layouts are a macOS and Linux concern'
}, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'col-node-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = relative => path.join(root, relative);
  const place = (relative, target) => {
    fs.mkdirSync(path.dirname(at(relative)), { recursive: true });
    if (target) fs.symlinkSync(target, at(relative)); else fs.writeFileSync(at(relative), '');
    return at(relative);
  };
  const brewNode = place('brew/Cellar/node/1.0.0/bin/node'), fnmNode = place('fnm/node-versions/v1/installation/bin/node');
  place('other/node');
  place('stale/node', at('brew/Cellar/node/0.9.0/bin/node'));
  place('brew/bin/node', brewNode);
  place('brew/opt/node', at('brew/Cellar/node/1.0.0'));
  place('fnm_multishells/1_2/bin/node', fnmNode);
  place('proj/node_modules/.bin/node', fnmNode);
  place('proj/node_modules-tools/bin/node', fnmNode);
  // On a case-insensitive volume the lowercase fixture already supplies this link.
  if (!fs.existsSync(at('proj/Node_Modules/.bin/node'))) place('proj/Node_Modules/.bin/node', fnmNode);
  place('proj/bin-alias', at('proj/node_modules/.bin'));
  const { resolveStableNodePath } = require('../../native-host/src/managedInstall');
  // This fixture sits in the temporary folder, so most cases clear that rule to isolate the others.
  const resolve = (execPath, entries, options = { ephemeralRoots: [] }) => resolveStableNodePath({
    execPath, env: { PATH: entries.map(at).join(path.delimiter) }, platform: process.platform, ...options });
  assert.equal(resolve(brewNode, ['stale', 'other', 'brew/bin']), at('brew/opt/node/bin/node'), 'the Homebrew opt link precedes PATH');
  assert.equal(resolve(fnmNode, ['fnm_multishells/1_2/bin', 'other']), fnmNode, 'a per-shell fnm link is skipped');
  assert.equal(resolve(fnmNode, ['proj/node_modules/.bin']), fnmNode, 'a project dependency cannot supply the bridge link');
  assert.equal(resolve(fnmNode, ['proj/Node_Modules/.bin']), fnmNode, 'a mixed-case dependency directory is skipped');
  assert.equal(resolve(fnmNode, ['proj/bin-alias', 'proj/node_modules-tools/bin']), at('proj/node_modules-tools/bin/node'),
    'a directory link into node_modules is skipped in favor of the next eligible link');
  assert.equal(resolve(fnmNode, ['proj/node_modules/.bin', 'proj/node_modules-tools/bin']), at('proj/node_modules-tools/bin/node'),
    'the next matching link is eligible when only part of its directory name matches');
  fs.rmSync(at('brew/opt/node'));
  assert.equal(resolve(brewNode, ['stale', 'other', 'brew/bin']), at('brew/bin/node'), 'a lasting PATH link to the same binary is used');
  assert.equal(resolve(brewNode, ['stale', 'other', 'brew/bin'], {}), brewNode, 'temporary-folder PATH entries are skipped');
  assert.equal(resolve(brewNode, ['stale', 'other']), brewNode, 'without a stable link the resolved binary is kept');
});

test('signed update activates the paired runtimes and the installed Native confirms health', async t => {
  const f = managedFixture(t);
  f.install(sourceVersion);
  const staged = await stageLocalUpdate(f, targetVersion);
  updater.applyStagedUpdate(f.context, { transactionId: staged.transactionId });
  const extension = JSON.parse(fs.readFileSync(path.join(f.context.extensionRoot, 'manifest.json')));
  const ping = await pingInstalled(f);
  assert.equal(extension.version, targetVersion);
  assert.equal(ping.result.version, targetVersion);
  assert.equal((await pingInstalled(f, 'update.status')).result.installedAligned, true);
  const confirmed = await pingInstalled(f, 'update.confirm', {
    transactionId: staged.transactionId, extensionVersion: extension.version, nativeVersion: ping.result.version
  });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed.error));
  assert.equal(confirmed.result.state, 'committed');
  assert.equal((await pingInstalled(f, 'update.status')).result.transaction.state, 'committed');
});

test('superseded recovery skips pruning on an unreadable active or previous pointer, including late reads', async t => {
  const f = managedFixture(t);
  f.install(sourceVersion);
  await stageLocalUpdate(f, targetVersion);
  f.install(targetVersion);
  const versions = path.join(f.context.nativeRoot, 'versions');
  fs.mkdirSync(path.join(versions, '0.0.0'));
  const before = fs.readdirSync(versions).sort();
  for (const [pointer, attempt] of [['active-version', 1], ['previous-version', 1], ['active-version', 2], ['active-version', 3]]) {
    await t.test(pointer + ' read ' + attempt, async () => {
      let reads = 0;
      const faulty = loadWithFs('native-host/src/updateManager.js', { ...fs, readFileSync(file, ...args) {
        if (file === path.join(f.context.nativeRoot, pointer) && ++reads === attempt) {
          throw Object.assign(new Error('Pointer read failed'), { code: 'EIO' });
        }
        return fs.readFileSync(file, ...args);
      } });
      const status = await faulty.handleUpdateRequest({ method: 'update.status' }, f.context);
      assert.deepEqual(fs.readdirSync(versions).sort(), before);
      assert.equal(status.ok, true, JSON.stringify(status.error));
    });
  }
  const recovered = (await pingInstalled(f, 'update.status')).result;
  assert.equal(recovered.transaction.state, 'superseded');
  assert.equal(recovered.installedAligned, true);
  assert.deepEqual(fs.readdirSync(versions).sort(), [sourceVersion, targetVersion].sort());
});

test('a malformed optional pointer blocks only pruning and a same-version reinstall clears it', async t => {
  const f = managedFixture(t);
  f.install(sourceVersion);
  const previous = path.join(f.context.nativeRoot, 'previous-version');
  fs.writeFileSync(previous, 'broken\n');
  const status = await pingInstalled(f, 'update.status');
  assert.equal(status.ok, true, JSON.stringify(status.error));
  assert.equal(status.result.installedAligned, true);
  assert.equal(status.result.previousVersion, '');
  const staged = await stageLocalUpdate(f, targetVersion);
  updater.applyStagedUpdate(f.context, { transactionId: staged.transactionId });
  updater.rollbackUpdate(f.context, { transactionId: staged.transactionId });
  fs.writeFileSync(previous, 'broken\n');
  assert.equal((await pingInstalled(f, 'update.status')).result.installedAligned, true);
  assert.equal(fs.existsSync(path.join(f.context.nativeRoot, 'versions', targetVersion)), true);
  f.install(sourceVersion);
  assert.equal(fs.existsSync(previous), false);
  assert.equal((await pingInstalled(f, 'update.status')).result.installedAligned, true);
});

test('Bootstrap recovery keeps the source Native when activation fails after the rollback journal', async t => {
  const f = managedFixture(t);
  f.install(sourceVersion);
  const { transactionId } = await stageLocalUpdate(f, targetVersion);
  updater.applyStagedUpdate(f.context, { transactionId });
  // An expired migration before its first Bootstrap file write has no backup plan.
  const journalPath = path.join(f.context.updatesRoot, 'transaction.json');
  fs.writeFileSync(journalPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(journalPath)),
    state: 'bootstrap_pending', bootstrapMigration: { phase: 'pending', targetRevision: '3.1', deadline: 1 } }));
  const active = path.join(f.context.nativeRoot, 'active-version');
  const faulty = loadWithFs('native-host/src/updateManager.js', { ...fs, renameSync(from, to) {
    if (to === active) throw new Error('Activation failed');
    return fs.renameSync(from, to);
  } });
  const status = await faulty.handleUpdateRequest({ method: 'update.status' }, f.context);
  assert.equal(status.ok, true, JSON.stringify(status.error));
  assert.equal(JSON.parse(fs.readFileSync(journalPath)).sourceActivationPending, true);
  assert.equal(status.result.activeVersion, targetVersion);
  assert.equal(fs.existsSync(path.join(f.context.nativeRoot, 'versions', sourceVersion)), true);
  const recovered = await pingInstalled(f, 'update.status');
  assert.equal(recovered.result.activeVersion, sourceVersion);
  assert.equal(recovered.result.restoredPair.nativeVersion, sourceVersion);
  assert.equal((await pingInstalled(f)).result.version, sourceVersion);
});

async function committedUpdate(t) {
  const f = managedFixture(t);
  f.install(sourceVersion);
  const { transactionId } = await stageLocalUpdate(f, targetVersion);
  updater.applyStagedUpdate(f.context, { transactionId });
  updater.confirmUpdate(f.context, { transactionId, extensionVersion: targetVersion, nativeVersion: targetVersion });
  return { f, manifest: path.join(f.context.extensionRoot, 'manifest.json'),
    params: { transactionId, expectedState: 'committed', reasonCode: 'update_user_rollback' } };
}

test('a manifest temp-write failure leaves a committed user rollback available for retry', async t => {
  const { f, manifest, params } = await committedUpdate(t);
  const target = readManagedRuntimeEvidence(f.context, targetVersion);
  const original = fs.readFileSync(manifest);
  let manifestFd;
  const faulty = loadWithFs('native-host/src/updateManager.js', { ...fs, openSync(file, ...args) {
    const fd = fs.openSync(file, ...args);
    if (file.startsWith(manifest + '.tmp-')) manifestFd = fd;
    return fd;
  }, writeFileSync(file, ...args) {
    if (file === manifestFd) {
      manifestFd = undefined;
      throw Object.assign(new Error('Manifest write failed'), { code: 'EIO' });
    }
    return fs.writeFileSync(file, ...args);
  } });
  assert.throws(() => faulty.rollbackUpdate(f.context, params), /Manifest write failed/);
  assert.deepEqual(readManagedRuntimeEvidence(f.context, targetVersion), target);
  assert.deepEqual(fs.readFileSync(manifest), original);
  assert.equal(fs.readdirSync(f.context.extensionRoot).some(file => file.startsWith('manifest.json.tmp-')), false);
  const status = (await pingInstalled(f, 'update.status')).result;
  assert.equal(status.installedAligned, true);
  assert.equal(status.rollbackAvailable.transactionId, params.transactionId);
  const retried = await pingInstalled(f, 'update.rollback', params);
  assert.equal(retried.result.state, 'rolled_back');
  const restored = (await pingInstalled(f, 'update.status')).result;
  assert.equal(restored.transaction.reasonCode, params.reasonCode);
  assert.equal(restored.activeVersion, sourceVersion);
  assert.equal(restored.installedAligned, true);
  assert.deepEqual(restored.restoredPair, retried.result.restoredPair);
  assert.equal((await pingInstalled(f)).result.version, sourceVersion);
});

test('a post-move manifest rename failure returns an update error until Managed repair', async t => {
  const { f, manifest, params } = await committedUpdate(t);
  const faulty = loadWithFs('native-host/src/updateManager.js', { ...fs, renameSync(from, to) {
    if (to === manifest) throw new Error('Manifest rename failed');
    return fs.renameSync(from, to);
  } });
  assert.throws(() => faulty.rollbackUpdate(f.context, params), /Manifest rename failed/);
  assert.equal(readManagedRuntimeEvidence(f.context, sourceVersion).extensionVersion, sourceVersion);
  assert.equal(JSON.parse(fs.readFileSync(manifest)).version, targetVersion);
  const status = await pingInstalled(f, 'update.status');
  assert.equal(status.ok, false);
  assert.equal(status.error.code, 'update_rollback_source_unavailable');
  f.install(targetVersion);
  const repaired = (await pingInstalled(f, 'update.status')).result;
  assert.equal(repaired.installedAligned, true);
  assert.equal(repaired.transaction.state, 'superseded');
  assert.equal(repaired.reinstalledPair.nativeVersion, targetVersion);
});

test('a failed active-version rename after the source manifest returns an update error until Managed repair', async t => {
  const { f, manifest, params } = await committedUpdate(t);
  const pointer = path.join(f.context.nativeRoot, 'active-version');
  const faulty = loadWithFs('native-host/src/updateManager.js', { ...fs, renameSync(from, to) {
    if (to === pointer) throw new Error('Pointer rename failed');
    return fs.renameSync(from, to);
  } });
  assert.throws(() => faulty.rollbackUpdate(f.context, params), /Pointer rename failed/);
  assert.equal(JSON.parse(fs.readFileSync(manifest)).version, sourceVersion);
  assert.equal(fs.readFileSync(pointer, 'utf8').trim(), targetVersion);
  const status = await pingInstalled(f, 'update.status');
  assert.equal(status.ok, false);
  assert.equal(status.error.code, 'update_rollback_source_unavailable');
  f.install(targetVersion);
  const repaired = (await pingInstalled(f, 'update.status')).result;
  assert.equal(repaired.installedAligned, true);
  assert.equal(repaired.transaction.state, 'superseded');
});

test('a full Managed downgrade after a committed update reports the lower version as aligned', async t => {
  const { f } = await committedUpdate(t);
  f.install(sourceVersion);
  const status = await pingInstalled(f, 'update.status');
  assert.equal(status.ok, true, JSON.stringify(status.error));
  assert.equal(status.result.activeVersion, sourceVersion);
  assert.equal(status.result.runtimeVersion, sourceVersion);
  assert.equal(status.result.installedAligned, true);
});

test('failed update restoration remains retryable and restores a runnable source pair', async t => {
  const f = managedFixture(t);
  f.install(sourceVersion);
  const staged = await stageLocalUpdate(f, targetVersion);
  updater.applyStagedUpdate(f.context, { transactionId: staged.transactionId });
  const runtime = path.join(f.context.extensionRoot, 'runtime');
  const faulty = loadWithFs('native-host/src/updateManager.js', { ...fs, renameSync(source, target) {
    if (target === runtime) throw new Error('Restore unavailable');
    return fs.renameSync(source, target);
  } });
  assert.throws(() => faulty.rollbackUpdate(f.context, { transactionId: staged.transactionId }), /Restore unavailable/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.context.updatesRoot, 'transaction.json'))).state, 'awaiting_health');
  const restored = updater.rollbackUpdate(f.context, { transactionId: staged.transactionId });
  assert.equal(restored.restoredPair.nativeVersion, sourceVersion);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.context.extensionRoot, 'manifest.json'))).version, sourceVersion);
  assert.equal((await pingInstalled(f)).result.version, sourceVersion);
});

test('interrupted terminal rollback settles only its authorization after verifying the restored files', async t => {
  const f = managedFixture(t);
  f.install(sourceVersion);
  const staged = await stageLocalUpdate(f, targetVersion);
  updater.applyStagedUpdate(f.context, { transactionId: staged.transactionId });
  const journalPath = path.join(f.context.updatesRoot, 'transaction.json');
  const authorizationPath = path.join(f.context.updatesRoot, 'authorization.json');
  const faulty = loadWithFs('native-host/src/updateManager.js', { ...fs, renameSync(source, target) {
    const result = fs.renameSync(source, target);
    if (target === journalPath && JSON.parse(fs.readFileSync(target)).state === 'rolled_back') {
      throw new Error('Interrupted after rollback journal');
    }
    return result;
  } });
  assert.throws(() => faulty.rollbackUpdate(f.context, { transactionId: staged.transactionId,
    reasonCode: 'update_user_rollback' }), /Interrupted after rollback journal/);
  const journal = JSON.parse(fs.readFileSync(journalPath));
  const authorization = JSON.parse(fs.readFileSync(authorizationPath));
  assert.equal(authorization.state, 'bound');
  assert.equal(fs.existsSync(journal.stageRoot), true);
  const compatibility = path.join(f.context.extensionRoot, 'runtime/src/shared/compatibility.js');
  const original = fs.readFileSync(compatibility);
  fs.appendFileSync(compatibility, '\n');
  const changed = (await pingInstalled(f, 'update.status')).result;
  assert.equal(changed.restoredPair, null);
  assert.equal(changed.authorization.state, 'bound');
  assert.equal(fs.existsSync(journal.stageRoot), true);
  fs.writeFileSync(compatibility, original);
  const unrelated = { ...authorization, transactionId: require('node:crypto').randomUUID() };
  fs.writeFileSync(authorizationPath, JSON.stringify(unrelated));
  await pingInstalled(f, 'update.status');
  assert.deepEqual(JSON.parse(fs.readFileSync(authorizationPath)), unrelated);
  assert.equal(fs.existsSync(journal.stageRoot), false);
  fs.writeFileSync(authorizationPath, JSON.stringify(authorization));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const recovered = (await pingInstalled(f, 'update.status')).result;
    assert.equal(recovered.transaction.state, 'rolled_back');
    assert.deepEqual(recovered.restoredPair, journal.rollbackEvidence);
    assert.equal(recovered.authorization, null);
  }
  assert.equal((await pingInstalled(f)).result.version, sourceVersion);
  const next = await stageLocalUpdate(f, targetVersion);
  assert.notEqual(next.transactionId, staged.transactionId);
});

test('early interrupted apply ignores a stale previous slot only when the current source files verify', async t => {
  const f = managedFixture(t);
  f.install(sourceVersion);
  const currentVersion = '0.0.2';
  const previous = await stageLocalUpdate(f, currentVersion);
  updater.applyStagedUpdate(f.context, { transactionId: previous.transactionId });
  assert.equal((await pingInstalled(f, 'update.confirm', { transactionId: previous.transactionId,
    extensionVersion: currentVersion, nativeVersion: currentVersion })).ok, true);
  const staged = await stageLocalUpdate(f, targetVersion);
  const journalPath = path.join(f.context.updatesRoot, 'transaction.json');
  const faulty = loadWithFs('native-host/src/updateManager.js', { ...fs, renameSync(source, target) {
    const result = fs.renameSync(source, target);
    if (target === journalPath && JSON.parse(fs.readFileSync(target)).state === 'applying') {
      throw new Error('Interrupted before source backup');
    }
    return result;
  } });
  assert.throws(() => faulty.applyStagedUpdate(f.context, { transactionId: staged.transactionId }),
    /Interrupted before source backup/);
  const asset = path.join(f.context.extensionRoot, 'runtime/src/content/generated/content.bundle.js');
  const original = fs.readFileSync(asset);
  fs.rmSync(asset);
  const unavailable = await pingInstalled(f, 'update.status');
  assert.equal(unavailable.error?.code, 'update_rollback_source_unavailable');
  assert.equal(JSON.parse(fs.readFileSync(journalPath)).state, 'applying');
  fs.writeFileSync(asset, original);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const recovered = (await pingInstalled(f, 'update.status')).result;
    assert.equal(recovered.transaction.state, 'rolled_back');
    assert.equal(recovered.restoredPair.extensionVersion, currentVersion);
    assert.equal(recovered.restoredPair.nativeVersion, currentVersion);
    assert.deepEqual(recovered.restoredPair, JSON.parse(fs.readFileSync(journalPath)).rollbackEvidence);
    assert.equal(recovered.authorization, null);
  }
  assert.equal((await pingInstalled(f)).result.version, currentVersion);
});

test('tampered signed inputs cannot stage or replace the installed pair', async t => {
  const f = managedFixture(t);
  f.install(sourceVersion);
  const manifestPath = path.join(f.context.extensionRoot, 'manifest.json');
  const original = fs.readFileSync(manifestPath);
  for (const [tamper, code] of [
    ['signature', 'update_signature_invalid'],
    ['archive', 'update_bundle_hash_mismatch']
  ]) {
    await assert.rejects(stageLocalUpdate(f, targetVersion, { tamper }), { code });
    assert.deepEqual(fs.readFileSync(manifestPath), original);
    assert.equal(fs.existsSync(path.join(f.context.updatesRoot, 'transaction.json')), false);
    assert.equal((await pingInstalled(f)).result.version, sourceVersion);
    assert.equal((await pingInstalled(f, 'update.status')).result.installedAligned, true);
  }
});

test('managed install offers a visible Load unpacked shortcut and uninstall removes only that shortcut', {
  skip: !['darwin', 'linux'].includes(process.platform) && 'The visible shortcut is a macOS and Linux convenience'
}, t => {
  const f = managedFixture(t);
  const link = path.join(f.env.HOME, 'Codex Overleaf Link Extension');
  const installer = f.loadInstaller();
  const install = () => installer.installManagedDistribution({ ...f.options(targetVersion), visibleExtensionLink: true });

  // A custom managed root (development and tests) never touches the home folder by default.
  installer.installManagedDistribution(f.options(targetVersion));
  assert.equal(fs.existsSync(link), false);

  const first = install();
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(link), fs.realpathSync(first.extensionRoot));
  assert.equal(first.loadUnpackedPath, link);
  assert.equal(first.visibleExtensionLink, link);
  assert.equal(install().loadUnpackedPath, link);

  const removed = installer.uninstallManagedDistribution({ managedRoot: f.managedRoot, env: f.env, platform: process.platform });
  assert.equal(removed.visibleExtensionLinkRemoved, link);
  assert.equal(fs.existsSync(link), false);
});

test('managed install leaves a folder or foreign shortcut at the visible path untouched', {
  skip: !['darwin', 'linux'].includes(process.platform) && 'The visible shortcut is a macOS and Linux convenience'
}, t => {
  const f = managedFixture(t);
  const link = path.join(f.env.HOME, 'Codex Overleaf Link Extension');
  const installer = f.loadInstaller();
  const install = () => installer.installManagedDistribution({ ...f.options(targetVersion), visibleExtensionLink: true });

  fs.mkdirSync(link);
  fs.writeFileSync(path.join(link, 'keep.txt'), 'user data');
  const blocked = install();
  assert.equal(blocked.loadUnpackedPath, blocked.extensionRoot);
  assert.equal(blocked.visibleExtensionLink, undefined);
  assert.match(blocked.warning, /already exists/);
  assert.equal(fs.readFileSync(path.join(link, 'keep.txt'), 'utf8'), 'user data');
  fs.rmSync(link, { recursive: true });

  const elsewhere = path.join(f.root, 'other-extension');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, link, 'dir');
  const foreign = install();
  assert.equal(foreign.loadUnpackedPath, foreign.extensionRoot);
  assert.equal(fs.readlinkSync(link), elsewhere);
  installer.uninstallManagedDistribution({ managedRoot: f.managedRoot, env: f.env, platform: process.platform });
  assert.equal(fs.readlinkSync(link), elsewhere);
});
