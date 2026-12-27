'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { updateError } = require('./updateTrust');
const { MUTATION_LOCK_STALE_MS, removeStaleUpdateFileLock } = require('./updateManager');

class UnsafeInstallFileError extends Error {}

function checkInstallFile(filename) {
  const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    const reason = stat.isSymbolicLink()
      ? 'Remove the symbolic link and retry the installation.'
      : 'Move the existing entry aside and retry the installation.';
    throw new UnsafeInstallFileError('Expected a regular file at ' + filename + '. ' + reason);
  }
  return stat;
}

function snapshotInstallFile(filename) {
  const stat = checkInstallFile(filename);
  if (!stat) return { filename, bytes: null };
  // Pin the checked file for the read. Some platforms lack O_NOFOLLOW.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(filename, flags);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new UnsafeInstallFileError('Managed installation file changed during backup: ' + filename);
    }
    return { filename, bytes: fs.readFileSync(fd), mode: Number(opened.mode) & 0o777 };
  } finally { fs.closeSync(fd); }
}

function replaceInstallFile(filename, bytes, mode) {
  const existing = checkInstallFile(filename);
  if (mode === undefined && existing) mode = Number(existing.mode) & 0o777;
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temp = filename + '.tmp-' + crypto.randomUUID();
  const fd = fs.openSync(temp, 'wx', mode === undefined ? 0o666 : 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      if (mode !== undefined) fs.fchmodSync(fd, mode);
    } finally { fs.closeSync(fd); }
    // A concurrent replacement must never redirect a write or chmod.
    checkInstallFile(filename);
    fs.renameSync(temp, filename);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

// A full install changes one Native version and a small fixed set of files.
// Retain just those destinations until registration and journal settlement
// succeed; this is in-process compensation, not crash recovery for the disk.
function createInstallRestorePoint({ nativeRoot, version, files }) {
  const rootWasAbsent = !fs.existsSync(nativeRoot);
  let existed = false;
  const backup = path.join(path.dirname(nativeRoot), '.native.rollback-' + crypto.randomUUID());
  const target = path.join(nativeRoot, 'versions', version);
  let targetExisted = false;
  let snapshots = [];
  let lock = null;
  try {
    lock = acquireInstallLock(nativeRoot);
    existed = fs.existsSync(path.join(nativeRoot, '.codex-overleaf-managed-native.json'));
    if (!existed && (fs.readdirSync(nativeRoot).some(name => name !== 'updates')
      || fs.readdirSync(path.join(nativeRoot, 'updates')).some(name => name !== 'mutation.lock'))) {
      throw new Error('Refusing to replace an unmarked managed native root: ' + nativeRoot);
    }
    targetExisted = fs.existsSync(target);
    snapshots = files.map(snapshotInstallFile);
    if (targetExisted) fs.cpSync(target, backup, { recursive: true });
  } catch (error) {
    if (lock) releaseInstallLock(lock);
    fs.rmSync(backup, { recursive: true, force: true });
    if (rootWasAbsent) {
      // Only remove directories still empty after our failed initialization;
      // never remove another creator's lock, marker or runtime files.
      try { fs.rmdirSync(path.join(nativeRoot, 'updates')); fs.rmdirSync(nativeRoot); } catch (_) { /* retained */ }
    }
    throw error;
  }
  return {
    nativeExisted: existed,
    restore() {
      assertInstallLock(lock);
      const errors = [];
      const attempt = action => { try { action(); } catch (error) { errors.push(error); } };
      attempt(() => {
        fs.rmSync(target, { recursive: true, force: true });
        if (targetExisted) fs.renameSync(backup, target);
      });
      for (const snapshot of snapshots) attempt(() => {
        if (snapshot.bytes === null) {
          if (checkInstallFile(snapshot.filename)) fs.unlinkSync(snapshot.filename);
          return;
        }
        // A failed rename can leave the original file intact and still busy.
        try {
          const current = snapshotInstallFile(snapshot.filename);
          if (current.mode === snapshot.mode && current.bytes?.equals(snapshot.bytes)) return;
        } catch (error) {
          if (error instanceof UnsafeInstallFileError || ['ELOOP', 'EISDIR', 'ENOTDIR'].includes(error.code)) throw error;
          // Comparison is optional. A file we cannot read may still be
          // replaceable, and replaceInstallFile checks the path again.
        }
        replaceInstallFile(snapshot.filename, snapshot.bytes, snapshot.mode);
      });
      if (errors.length) throw updateError('managed_install_restore_failed',
        'Managed installation failed and the previous installation could not be fully restored.', { cause: errors[0] });
    },
    finish({ rollback = false } = {}) {
      let removeEmptyRoot = false;
      try {
        // A successful restore consumes the backup by rename. Retain it if
        // that failed, even when another part of compensation also failed.
        if (!rollback) fs.rmSync(backup, { recursive: true, force: true });
        else if (!existed) {
          assertInstallLock(lock);
          // Clean up our first install under the lock even if restoring an
          // external registration file or registry value failed.
          for (const name of fs.readdirSync(nativeRoot)) {
            if (name !== 'updates') fs.rmSync(path.join(nativeRoot, name), { recursive: true, force: true });
          }
          for (const name of fs.readdirSync(path.join(nativeRoot, 'updates'))) {
            if (name !== 'mutation.lock') fs.rmSync(path.join(nativeRoot, 'updates', name), { recursive: true, force: true });
          }
          removeEmptyRoot = true;
        }
      }
      finally { if (lock) releaseInstallLock(lock); }
      if (removeEmptyRoot) {
        // After release another installer may own these paths. Empty-only
        // removal cannot delete its new lock, metadata, runtime or bridge.
        for (const directory of [path.join(nativeRoot, 'updates'), nativeRoot]) {
          try { fs.rmdirSync(directory); }
          catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
        }
      }
    }
  };
}

function assertInstallLock(lock) {
  let owner;
  try { owner = JSON.parse(fs.readFileSync(lock.filename, 'utf8')); } catch (_) { /* unknown */ }
  if (owner?.token !== lock?.token) {
    throw updateError('managed_install_restore_failed', 'The installation no longer owns its recovery lock.');
  }
}

function acquireInstallLock(nativeRoot) {
  const filename = path.join(nativeRoot, 'updates', 'mutation.lock');
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const token = crypto.randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let descriptor;
    try {
      descriptor = fs.openSync(filename, 'wx', 0o600);
      fs.writeFileSync(descriptor, JSON.stringify({ token, pid: process.pid, operationId: '',
        createdAt: Date.now(), expiresAt: Date.now() + MUTATION_LOCK_STALE_MS }));
      fs.closeSync(descriptor);
      return { filename, token };
    } catch (error) {
      if (descriptor !== undefined) { fs.closeSync(descriptor); fs.rmSync(filename, { force: true }); throw error; }
      if (error.code !== 'EEXIST') throw error;
      if (!removeStaleUpdateFileLock(filename)) {
        throw updateError('update_busy', 'A managed update is in progress. Retry installation after it settles.');
      }
    }
  }
  throw updateError('update_busy', 'A managed update is in progress. Retry installation after it settles.');
}

function releaseInstallLock(lock) {
  try {
    if (JSON.parse(fs.readFileSync(lock.filename, 'utf8')).token === lock.token) fs.rmSync(lock.filename);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

module.exports = { checkInstallFile, createInstallRestorePoint, replaceInstallFile };
