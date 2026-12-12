'use strict';

// A stop acknowledgement is not proof of process exit. This quarantine survives
// Native Host restarts and only permits work after positive exit evidence.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { getProjectMirror, getDefaultMirrorRoot } = require('./mirrorWorkspace');
const pending = new Map();
const RETIREMENT_PENDING = Symbol('retirementPending');
const RECORD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_RECORDS = 64;
const MAX_BYTES = 65536;
const MAX_MIRROR_WRITES = 3;
const MAX_IO_ATTEMPTS = 3;
const retrySignal = new Int32Array(new SharedArrayBuffer(4));

function location(projectId, rootDir) {
  const mirror = getProjectMirror(projectId, { rootDir });
  return path.join(path.dirname(mirror.workspacePath), '.codex-stop-barrier.json');
}

function readRecords(file) {
  try {
    const json = retrySharingViolation(() => {
      if (fs.statSync(file).size > MAX_BYTES) throw new Error('Oversized stop barrier');
      return fs.readFileSync(file, 'utf8');
    });
    const value = JSON.parse(json);
    if (!Array.isArray(value) || value.length > MAX_RECORDS) throw new Error('Invalid stop barrier');
    return value.map(record => record && typeof record === 'object' ? record : { unknown: true });
  } catch (error) {
    return error.code === 'ENOENT' ? null : [{ unknown: true }];
  }
}

function load(file) {
  const current = readRecords(file);
  const legacy = (current || []).filter(record => typeof record.recordId !== 'string' || !RECORD_ID.test(record.recordId));
  const diskRecords = new Map();
  const identities = new Map(pending.get(file));
  const directory = path.dirname(file);
  try {
    for (const name of retrySharingViolation(() => fs.readdirSync(directory)).sort()) {
      const match = /^\.codex-stop-barrier\.([a-f0-9-]{36})\.json$/.exec(name);
      if (!match) continue;
      const identity = path.join(directory, name);
      const records = readRecords(identity);
      if (!records) continue;
      const local = identities.get(identity);
      if (!RECORD_ID.test(match[1]) || records.length !== 1 || records[0].recordId !== match[1]
        || (local && JSON.stringify(local) !== JSON.stringify(records[0]))) {
        identities.set(identity, { unknown: true });
      } else {
        diskRecords.set(identity, records[0]);
        if (!local) identities.set(identity, records[0]);
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      legacy.push({ unknown: true });
      for (const identity of identities.keys()) identities.set(identity, { unknown: true });
    }
  }
  return { current, legacy, diskRecords, identities };
}

function retrySharingViolation(operation) {
  for (let attempt = 1; ; attempt++) {
    try { return operation(); }
    catch (error) {
      if (attempt >= MAX_IO_ATTEMPTS || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(retrySignal, 0, 0, 5 * attempt + Math.random() * 5);
    }
  }
}

function projectionKey(records) {
  return (records || []).map(record => JSON.stringify(record)).sort().join('\n');
}

function persist(file, records, expectedMirror) {
  const json = JSON.stringify(records);
  if (records.length > MAX_RECORDS || Buffer.byteLength(json) > MAX_BYTES) throw new Error('Oversized stop barrier');
  retrySharingViolation(() => publish(file, json, expectedMirror));
}

function publish(file, json, expectedMirror) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'w', 0o600);
  let published = false;
  try {
    try {
      fs.writeFileSync(fd, json);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (expectedMirror !== undefined && projectionKey(readRecords(file)) !== expectedMirror) return;
    fs.renameSync(temp, file);
    published = true;
  } finally {
    if (!published) {
      try { fs.unlinkSync(temp); } catch {}
    }
  }
}

function stopped(record) {
  if (typeof record.isStopped === 'function') {
    try { return record.isStopped() === true; } catch (_) { return false; }
  }
  // Recovered POSIX process-group identities can be checked without signalling
  // or killing anything. Unknown/Windows trees remain quarantined.
  if (record.processGroup !== true || record.platform !== process.platform
    || !Number.isInteger(record.processId) || record.processId <= 0) return false;
  try { process.kill(-record.processId, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

function mirrorForRollback(file) {
  for (let attempt = 0; attempt <= MAX_MIRROR_WRITES; attempt++) {
    const snapshot = load(file);
    const { current, legacy, diskRecords, identities } = snapshot;
    if (legacy.some(entry => entry.unknown) || Array.from(identities.values()).some(entry => entry.unknown)) return null;
    const desired = [...legacy.filter(entry => !stopped(entry)), ...diskRecords.values()];
    const expectedMirror = projectionKey(current);
    if (expectedMirror === projectionKey(desired)) return snapshot;
    if (attempt === MAX_MIRROR_WRITES) break;
    try {
      persist(file, desired, expectedMirror);
    } catch (error) {
      if (error.code !== 'ENOENT') return null;
    }
  }
  return null;
}

function remember(file, identity, entry) {
  if (!pending.has(file)) pending.set(file, new Map());
  pending.get(file).set(identity, entry);
}

function record(projectId, rootDir, error) {
  const file = location(projectId, rootDir);
  const recordId = randomUUID();
  const identity = path.join(path.dirname(file), `.codex-stop-barrier.${recordId}.json`);
  const entry = {
    recordId, processId: error.processId, processGroup: error.processGroup === true,
    platform: process.platform, createdAt: new Date().toISOString()
  };
  Object.defineProperty(entry, 'isStopped', { value: error.isStopped });
  try {
    persist(identity, [entry]);
    if (typeof entry.isStopped === 'function') remember(file, identity, entry);
  } catch (failure) {
    remember(file, identity, entry);
    error.stopBarrierPersistenceError = failure.message || 'Stop barrier persistence failed.';
    error.message = `${error.message || 'Process exit is unconfirmed.'} Failed to persist the stop barrier; only this Native Host is guaranteed to block the project.`;
  }
  retryPendingRetirements(file);
  mirrorForRollback(file);
}

function hasUnconfirmed({ legacy, identities }) {
  return legacy.some(value => !stopped(value)) || Array.from(identities.values()).some(value => value[RETIREMENT_PENDING] || !stopped(value));
}

function retireConfirmed(file, { identities, diskRecords }, pendingOnly = false) {
  for (const [identity, snapshot] of identities) {
    const entry = pending.get(file)?.get(identity) || snapshot;
    if (!entry[RETIREMENT_PENDING] && (pendingOnly || !stopped(entry))) continue;
    if (snapshot.unknown) {
      entry[RETIREMENT_PENDING] = true;
      continue;
    }
    try {
      if (diskRecords.has(identity)) retrySharingViolation(() => fs.unlinkSync(identity));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        entry[RETIREMENT_PENDING] = true;
        remember(file, identity, entry);
        continue;
      }
    }
    pending.get(file)?.delete(identity);
  }
  if (!pending.get(file)?.size) pending.delete(file);
}

function retryPendingRetirements(file) {
  const entries = pending.get(file);
  if (entries && Array.from(entries.values()).some(entry => entry[RETIREMENT_PENDING])) {
    retireConfirmed(file, load(file), true);
  }
}

function isBlocked(projectId, rootDir, options = {}) {
  const file = location(projectId, rootDir);
  const snapshot = load(file);
  if (!snapshot.current && !snapshot.legacy.length && !snapshot.identities.size) return false;
  retireConfirmed(file, snapshot);
  if (options.retryPending && pending.has(file)) retireConfirmed(file, load(file));
  const reconciled = mirrorForRollback(file);
  return !reconciled || hasUnconfirmed(reconciled);
}

// Update safety observes the existing project quarantine. It neither searches
// unrelated OS processes nor mutates a project's recovery records.
function getBlockedProjectCount(rootDir, options = {}) {
  const root = path.resolve(rootDir || getDefaultMirrorRoot(options));
  const files = new Set();
  let unknown = 0;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) files.add(path.join(root, entry.name, '.codex-stop-barrier.json'));
      else if (entry.isSymbolicLink()) unknown += 1;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') unknown += 1;
  }
  // Include failed persistence owned by this Host, even if its directory was
  // never created. A disk inventory alone cannot release that quarantine.
  for (const file of pending.keys()) {
    if (path.dirname(path.dirname(file)) === root) files.add(file);
  }
  for (const file of files) {
    if (hasUnconfirmed(load(file))) unknown += 1;
  }
  return unknown;
}

module.exports = { record, isBlocked, getBlockedProjectCount };
