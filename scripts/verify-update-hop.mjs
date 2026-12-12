#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  createEphemeralReleaseSignature,
  replaceTrustedUpdateKeySource
} from './update-hop-test-signing.mjs';
import { downloadReleaseAsset } from './update-hop-download.mjs';
import { assertBootstrapSnapshot, isolatedHopEnvironment, startNativeSession,
  stopHopWatchdogs, writeTestTrustPreload } from './update-hop-runtime.mjs';
import { confirmThroughInstalledBootstrap } from './update-hop-bootstrap-harness.mjs';
import { managedRuntimeAssets, OLDEST_UPDATE_BASE } from './update-hop-manifest.mjs';

const require = createRequire(import.meta.url);
const { isNewerStableVersion, parseSemver } = require('../native-host/src/updateTrust.js');
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const currentVersion = pkg.version;
const currentTag = `v${currentVersion}`;
const releaseDir = path.join(rootDir, 'dist', 'releases', currentTag);

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cliOptions = parseArgs(process.argv.slice(2));
  const baseRef = process.env.CODEX_OVERLEAF_UPDATE_BASE_REF;
  const bases = updateHopBases({ version: currentVersion, baseRef, additionalBases: cliOptions.additionalBases,
    previousTag: baseRef ? undefined : findPreviousStableTag() });
  for (const baseTag of bases) await runBase(baseTag, cliOptions);
}

export function updateHopBases({ version, baseRef, previousTag, additionalBases = [] }) {
  const primary = baseRef || previousTag;
  if (!primary) throw new Error('No previous stable tag is available for the managed update hop rehearsal.');
  const bases = [primary];
  if (!baseRef && isNewerStableVersion(version, OLDEST_UPDATE_BASE.tag.slice(1))) {
    bases.push(OLDEST_UPDATE_BASE.tag);
  }
  return [...new Set([...bases, ...additionalBases])];
}

async function runBase(baseTag, cliOptions) {
  const baseVersion = baseTag.slice(1);
  if (!baseTag.startsWith('v') || !parseSemver(baseVersion) || !isNewerStableVersion(currentVersion, baseVersion)) {
    throw new Error(`Expected a stable update base older than ${currentTag}, got ${baseTag}.`);
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-update-hop-'));
  const nativeRoot = path.join(tempRoot, 'managed', 'native');
  const session = { baseTag, baseVersion, tempRoot, nativeRoot };
  try {
    await rehearseUpdateHop(session, cliOptions);
  } finally {
    try { await session.native?.close(); }
    finally {
      try { await stopHopWatchdogs(nativeRoot); }
      finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
    }
  }
}

async function rehearseUpdateHop(session, cliOptions) {
  const { baseTag, baseVersion, tempRoot, nativeRoot } = session;
  const baseExtensionZip = path.join(tempRoot, `extension-${baseVersion}.zip`);
  const baseNativeTar = path.join(tempRoot, `native-${baseVersion}.tar.gz`);
  await loadBaseAsset(baseTag, `codex-overleaf-link-extension-v${baseVersion}.zip`, baseExtensionZip, cliOptions);
  await loadBaseAsset(baseTag, `codex-overleaf-native-host-v${baseVersion}.tar.gz`, baseNativeTar, cliOptions);

  const extensionRoot = path.join(tempRoot, 'managed', 'extension');
  const oldSourceRoot = path.join(tempRoot, 'old-source');
  fs.mkdirSync(extensionRoot, { recursive: true });
  fs.mkdirSync(oldSourceRoot, { recursive: true });
  run('unzip', ['-q', baseExtensionZip, '-d', extensionRoot]);
  run('tar', ['-xzf', baseNativeTar, '-C', oldSourceRoot]);
  if (JSON.parse(fs.readFileSync(path.join(extensionRoot, 'manifest.json'), 'utf8')).version !== baseVersion
    || JSON.parse(fs.readFileSync(path.join(oldSourceRoot, 'package.json'), 'utf8')).version !== baseVersion) {
    throw new Error(`Base extension and Native artifacts must both identify ${baseTag}.`);
  }

  const bootstrapHashesBefore = hashDirectory(path.join(extensionRoot, 'bootstrap'));
  const manifestBytes = fs.readFileSync(path.join(releaseDir, 'release-manifest.json'));
  const targetManifest = JSON.parse(manifestBytes);
  const migration = targetManifest.bootstrapMigration;
  let signatureBytes;
  let testKey;
  if (cliOptions.localTestKey) {
    const signed = createEphemeralReleaseSignature(manifestBytes);
    testKey = signed;
    const trustPath = path.join(oldSourceRoot, 'native-host', 'src', 'updateTrust.js');
    const trustSource = fs.readFileSync(trustPath, 'utf8');
    fs.writeFileSync(trustPath, replaceTrustedUpdateKeySource(trustSource, {
      keyId: signed.keyId,
      publicKeyPem: signed.publicKeyPem
    }));
    signatureBytes = signed.signatureBytes;
  } else {
    signatureBytes = fs.readFileSync(path.join(releaseDir, 'release-manifest.sig'));
  }

  const oldVersionRoot = path.join(nativeRoot, 'versions', baseVersion);
  fs.mkdirSync(path.dirname(oldVersionRoot), { recursive: true });
  fs.cpSync(oldSourceRoot, oldVersionRoot, { recursive: true });
  fs.writeFileSync(path.join(nativeRoot, 'active-version'), `${baseVersion}\n`);
  const extensionMarkerPath = path.join(extensionRoot, '.codex-overleaf-managed-extension.json');
  const installedExtensionMarker = fs.existsSync(extensionMarkerPath)
    ? JSON.parse(fs.readFileSync(extensionMarkerPath, 'utf8'))
    : null;
  const baseBootstrapProtocol = Number(installedExtensionMarker?.bootstrapProtocol || 1);
  writeJson(
    path.join(nativeRoot, '.codex-overleaf-managed-native.json'),
    marker('native', baseVersion, baseBootstrapProtocol)
  );
  if (!fs.existsSync(extensionMarkerPath)) {
    writeJson(extensionMarkerPath, marker('extension', baseVersion, baseBootstrapProtocol));
  }

  const bundlePath = path.join(releaseDir, `codex-overleaf-update-v${currentVersion}.tar.gz`);
  const bundleBytes = fs.readFileSync(bundlePath);
  const releaseInputsBefore = hashReleaseInputs();
  const oldUpdateManager = require(path.join(oldSourceRoot, 'native-host', 'src', 'updateManager.js'));
  const env = {
    ...isolatedHopEnvironment(tempRoot),
    CODEX_OVERLEAF_MANAGED: '1',
    CODEX_OVERLEAF_MANAGED_EXTENSION_ROOT: extensionRoot,
    CODEX_OVERLEAF_MANAGED_NATIVE_ROOT: nativeRoot
  };
  const fetch = createReleaseFetch({ manifestBytes, signatureBytes, bundleBytes });
  const invokeRaw = (method, params = {}) => oldUpdateManager.handleUpdateRequest({
    id: crypto.randomUUID(),
    method,
    params
  }, {
      env,
      fetch,
      getWorkState: () => ({ projectLocks: 0, runControllers: 0 })
    });
  const invoke = async (method, params = {}) => {
    const response = await invokeRaw(method, params);
    if (!response?.ok) throw new Error(`${method} failed: ${response?.error?.code}: ${response?.error?.message}`);
    return response.result;
  };

  if (targetManifest.bootstrapProtocol !== baseBootstrapProtocol) {
    if (targetManifest.bootstrapProtocol !== baseBootstrapProtocol + 1) {
      throw new Error(`Bootstrap migrations must increase by one: ${baseBootstrapProtocol} -> ${targetManifest.bootstrapProtocol}.`);
    }
    const rejected = await invokeRaw('update.check', { currentVersion: baseVersion });
    // Updaters up to v2.4.x fail with an error; v2.5.0 and later report the
    // release as manual_install_required so the panel can tell the user.
    const reportedManual = rejected?.ok && rejected.result?.reason === 'manual_install_required'
      && rejected.result.latestVersion === currentVersion && rejected.result.available === false;
    if (!reportedManual && (rejected?.ok || rejected?.error?.code !== 'update_bootstrap_upgrade_required')) {
      throw new Error('Previous updater did not fail closed for the declared Bootstrap protocol migration.');
    }
    const staged = await invokeRaw('update.stage');
    if (staged?.ok) throw new Error('Previous updater staged a release that needs a Bootstrap migration.');
    console.log(
      `Managed update baseline migration passed: ${baseTag} protocol ${baseBootstrapProtocol} rejects ` +
      `${currentTag} protocol ${targetManifest.bootstrapProtocol} and requires managed reinstall.`
    );
  } else {
    const checked = await invoke('update.check', { currentVersion: baseVersion });
    if (!checked.available || checked.latestVersion !== currentVersion) {
      throw new Error('Previous updater did not accept the current signed candidate.');
    }
    const authorizationId = crypto.randomUUID();
    await invoke('update.authorize', { authorizationId, currentVersion: baseVersion, targetVersion: currentVersion });
    const staged = await invoke('update.stage');
    const applied = await invoke('update.apply', { transactionId: staged.transactionId });
    if (applied.state !== 'awaiting_health') {
      throw new Error(`Previous updater ended in unexpected state: ${applied.state}`);
    }

    const activeVersion = fs.readFileSync(path.join(nativeRoot, 'active-version'), 'utf8').trim();
    const extensionManifest = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'manifest.json'), 'utf8'));
    if (activeVersion !== currentVersion || extensionManifest.version !== currentVersion) {
      throw new Error(`Managed pair did not activate together: extension=${extensionManifest.version}, native=${activeVersion}.`);
    }
    if (extensionManifest.background?.service_worker !== 'bootstrap/background.js') {
      throw new Error('Managed update replaced the immutable bootstrap entry point.');
    }
    const runtimeRoot = path.join(extensionRoot, 'runtime');
    const runtimeManifest = JSON.parse(fs.readFileSync(path.join(runtimeRoot, 'runtime-manifest.json'), 'utf8'));
    for (const asset of managedRuntimeAssets(runtimeManifest)) {
      if (!fs.statSync(path.join(runtimeRoot, asset)).isFile()) throw new Error(`Invalid installed runtime asset: ${asset}`);
    }
    // The old updater installs only runtimes. Compatible fixed-layer migration
    // begins after the original launcher starts the target Native process.
    if (migration) assertBootstrapSnapshot(extensionRoot, migration, 'source');
    else assertUnchangedBootstrap(extensionRoot, bootstrapHashesBefore);
    const updatedExtensionMarker = JSON.parse(fs.readFileSync(extensionMarkerPath, 'utf8'));
    if (Number(updatedExtensionMarker.bootstrapProtocol) !== baseBootstrapProtocol) {
      throw new Error(
        `Managed update changed Bootstrap protocol: ${baseBootstrapProtocol} -> ` +
        `${updatedExtensionMarker.bootstrapProtocol}.`
      );
    }
    const launcherPath = path.join(nativeRoot, 'launcher', 'managed-runtime.js');
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    fs.copyFileSync(path.join(oldSourceRoot, 'native-host', 'src', 'managedLauncherRuntime.js'), launcherPath);
    const targetRoot = path.join(nativeRoot, 'versions', currentVersion);
    const targetNativeBefore = hashDirectory(targetRoot);
    if (testKey) {
      const preload = writeTestTrustPreload({ tempRoot, targetRoot, ...testKey });
      env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
    }
    const native = startNativeSession({ launcherPath, env });
    session.native = native;
    const ping = await native.invoke('bridge.ping');
    if (ping.version !== currentVersion) throw new Error('The original launcher did not start the target Native version.');
    const status = await native.invoke('update.status');
    if (status.activeVersion !== currentVersion || status.runtimeVersion !== currentVersion || status.installedAligned !== true) {
      throw new Error('The running target Native did not observe an aligned installation.');
    }
    if (migration) {
      if (status.transaction?.id !== staged.transactionId || status.transaction.state !== 'bootstrap_pending') {
        throw new Error('The target Native did not require its signed Bootstrap migration.');
      }
      const advanced = await native.invoke('update.bootstrap', { transactionId: staged.transactionId, bootstrapRevision: '' });
      if (advanced.state !== 'reload_required') throw new Error('Bootstrap migration did not require the new entry point to load.');
      assertBootstrapSnapshot(extensionRoot, migration, 'target');
    }
    const health = await confirmThroughInstalledBootstrap({ extensionRoot, native,
      transactionId: staged.transactionId, targetVersion: currentVersion });
    if (migration) {
      if (health.revision !== migration.targetRevision) throw new Error('Loaded Bootstrap revision differs from the signed migration.');
      assertBootstrapSnapshot(extensionRoot, migration, 'target');
      console.log(`Loaded Bootstrap ${health.revision} confirmed the actual target Native and migrated file hashes.`);
    } else {
      assertUnchangedBootstrap(extensionRoot, bootstrapHashesBefore);
    }
    if (JSON.stringify(hashDirectory(targetRoot)) !== JSON.stringify(targetNativeBefore)) {
      throw new Error('Update-hop rehearsal modified target Native package bytes.');
    }
    if (JSON.stringify(hashReleaseInputs()) !== JSON.stringify(releaseInputsBefore)) {
      throw new Error('Update-hop rehearsal modified the release manifest, signature, or bundle.');
    }
    const signingMode = cliOptions.localTestKey ? 'ephemeral local signature' : 'production signature';
    console.log(
      `Managed update hop passed with the real ${baseTag} updater and ${signingMode}: ` +
      `${baseVersion} -> ${currentVersion}.`
    );
  }
}

export async function loadBaseAsset(tag, name, destination, options) {
  if (options.baseReleasesDir) {
    const localPath = path.join(options.baseReleasesDir, tag, name);
    if (fs.statSync(localPath, { throwIfNoEntry: false })) {
      fs.copyFileSync(localPath, destination);
      return;
    }
    console.log(`Missing local base asset ${localPath}; falling back to the published ${tag} download.`);
  }
  await downloadReleaseAsset(tag, name, destination, options);
}

function assertUnchangedBootstrap(extensionRoot, before) {
  if (JSON.stringify(hashDirectory(path.join(extensionRoot, 'bootstrap'))) !== JSON.stringify(before)) {
    throw new Error('Runtime-only update changed immutable Bootstrap files.');
  }
}

function hashReleaseInputs() {
  return Object.fromEntries(['release-manifest.json', 'release-manifest.sig',
    `codex-overleaf-update-v${currentVersion}.tar.gz`].map(name => {
    const filename = path.join(releaseDir, name);
    return [name, fs.existsSync(filename) ? crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex') : null];
  }));
}

function createReleaseFetch({ manifestBytes, signatureBytes, bundleBytes }) {
  return async (url, options = {}) => {
    const value = String(url || '');
    if (options.method === 'HEAD') {
      return response(Buffer.alloc(0), `https://github.com/Ghqqqq/codex-overleaf-link/releases/tag/${currentTag}`, 200);
    }
    if (value.endsWith('/release-manifest.json')) return response(manifestBytes, value, 200);
    if (value.endsWith('/release-manifest.sig')) return response(signatureBytes, value, 200);
    if (value.endsWith(`/codex-overleaf-update-v${currentVersion}.tar.gz`)) return response(bundleBytes, value, 200);
    return response(Buffer.alloc(0), value, 404);
  };
}

function response(bytes, url, status) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: { get: name => String(name).toLowerCase() === 'content-length' ? String(bytes.length) : '' },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  };
}

function marker(kind, version, bootstrapProtocol) {
  return { managedBy: 'codex-overleaf-link', kind, version, bootstrapProtocol, updatedAt: new Date().toISOString() };
}

function writeJson(target, value) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
}

function hashDirectory(root) {
  const hashes = {};
  for (const filePath of walkFiles(root)) {
    const relativePath = path.relative(root, filePath).replace(/\\/g, '/');
    hashes[relativePath] = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  }
  return Object.fromEntries(Object.entries(hashes).sort(([left], [right]) => left.localeCompare(right)));
}

function walkFiles(root) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

function parseArgs(argv) {
  const options = { localTestKey: false, additionalBases: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--local-test-key') {
      options.localTestKey = true;
    } else if (arg === '--also-base' || arg === '--base-releases-dir') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}.`);
      if (arg === '--also-base') options.additionalBases.push(value);
      else options.baseReleasesDir = path.resolve(value);
    } else {
      throw new Error(`Unknown update-hop option: ${arg}`);
    }
  }
  return options;
}

function findPreviousStableTag() {
  return git(['tag', '--merged', 'HEAD', '--sort=-v:refname'])
    .split('\n')
    .map(value => value.trim())
    .find(value => /^v\d+\.\d+\.\d+$/.test(value) && value !== currentTag) || '';
}

function git(args) {
  const result = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
}
