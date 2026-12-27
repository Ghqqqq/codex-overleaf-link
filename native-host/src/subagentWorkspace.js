'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { SUBAGENT_QUEUE_DIR } = require('./mirrorWorkspace');
const { safeWorkspaceRelativePath } = require('./subagentWorkspacePath');
const { formatOverleafWorkspaceRules } = require('./overleafWorkspaceRules');

const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;
const NON_BLOCK = fs.constants.O_NONBLOCK || 0;

function isInside(root, target) {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

// Filesystem evidence and worker context are separate from scheduling policy.
function createSubagentWorkspace({ workspacePath, logsDir }) {
  const queueRoot = path.join(workspacePath, SUBAGENT_QUEUE_DIR);

  // The sandboxed agent can replace any queue entry, but the host is not
  // sandboxed: its queue I/O follows only real directories inside the real
  // queue root, and never an existing link or non-file at the final name.
  function assertQueueDirectory(dir) {
    if (!isInside(queueRoot, dir)) throw unsafeQueuePath(dir);
    let current = queueRoot;
    for (const part of [''].concat(path.relative(queueRoot, dir).split(path.sep).filter(Boolean))) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafeQueuePath(current);
    }
    const realRoot = fs.realpathSync(queueRoot);
    if (!isInside(fs.realpathSync(workspacePath), realRoot) || !isInside(realRoot, fs.realpathSync(dir))) {
      throw unsafeQueuePath(dir);
    }
  }

  function assertQueueFile(target) {
    assertQueueDirectory(path.dirname(target));
    let stat = null;
    try { stat = fs.lstatSync(target); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    if (stat && !stat.isFile()) throw unsafeQueuePath(target);
  }

  function unsafeQueuePath(target) {
    return Object.assign(new Error(`Unsafe subagent queue path: ${path.relative(workspacePath, target)}`), {
      code: 'subagent_queue_unsafe'
    });
  }

  // False only when the directory is absent; a linked or replaced one throws.
  function hasQueueDirectory(dir) {
    try { fs.lstatSync(dir); } catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return false; throw error; }
    assertQueueDirectory(dir);
    return true;
  }

  // Returns null when the file exceeds maxBytes.
  function readQueueFile(file, maxBytes) {
    assertQueueFile(file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw unsafeQueuePath(file);
      if (stat.size > maxBytes) return null;
      // The file may grow after fstat. Probe one byte past the limit, even across short reads.
      const buffer = Buffer.alloc(maxBytes + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
        if (count === 0) break;
        bytes += count;
      }
      return bytes > maxBytes ? null : buffer.toString('utf8', 0, bytes);
    } finally {
      fs.closeSync(fd);
    }
  }

  function atomicWrite(target, text) {
    const tmp = path.join(path.dirname(target), `.tmp-${crypto.randomUUID()}`);
    assertQueueFile(target);
    try {
      fs.writeFileSync(tmp, text, { flag: 'wx' });
      // Recheck before publishing so a directory swapped mid-write is refused.
      assertQueueFile(target);
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch (_cleanupError) { /* the original error is reported */ }
      throw error;
    }
  }

  function appendLog(jobId, text) {
    let fd = null;
    try {
      const target = path.join(logsDir, `${jobId}.log`);
      assertQueueFile(target);
      fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NO_FOLLOW);
      fs.writeSync(fd, `${new Date().toISOString()} ${text}\n`);
    } catch (_error) { /* logs are best-effort; unsafe targets are skipped */ } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch (_error) { /* already reported as best-effort */ }
    }
  }

  function adoptionHash(file) {
    try {
      const safe = safeWorkspaceRelativePath(file);
      if (!safe) return '';
      const absolute = path.join(workspacePath, safe);
      const stat = fs.lstatSync(absolute);
      const relative = path.relative(fs.realpathSync(workspacePath), fs.realpathSync(absolute));
      if (!stat.isFile() || stat.size > 32 * 1024 * 1024 || path.isAbsolute(relative)
        || relative === '..' || relative.startsWith('..' + path.sep)) return '';
      return crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
    } catch (_error) { return ''; }
  }

  function hashWorkspace() {
    const hashes = new Map();
    walk(workspacePath, '');
    return hashes;

    function walk(dir, prefix) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (_error) {
        return;
      }
      for (const entry of entries) {
        // The whole queue zone (incl. the work/ slice scratch) stays out of
        // wave hashing: scratch can never reach Overleaf, same-wave slices
        // are all in the owned union anyway, and a lead staggering slice
        // creation mid-wave must not read as a violation (v1.6.1).
        if (entry.name === '.DS_Store' || entry.name === SUBAGENT_QUEUE_DIR || entry.name === '.codex-overleaf-attachments') {
          continue;
        }
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const absolute = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(absolute, relative);
        } else if (entry.isFile()) {
          hashes.set(relative, hashFile(absolute));
        }
      }
    }
  }

  function hashPaths(files) {
    const hashes = new Map();
    for (const file of files) {
      hashes.set(file, hashFile(path.join(workspacePath, file)));
    }
    return hashes;
  }

  // A worker can plant a link, FIFO or device in place of an owned file, and
  // reading one could follow it or stall the host. Only a regular file is
  // hashed; anything else gets a fresh sentinel that never equals another
  // result, so it always reads as changed. An absent path stays 'missing'.
  function hashFile(absolute) {
    let fd = null;
    try {
      if (!fs.lstatSync(absolute).isFile()) return `unsafe:${crypto.randomUUID()}`;
      // A swap after lstat can neither be followed nor block on a FIFO.
      fd = fs.openSync(absolute, fs.constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
      if (!fs.fstatSync(fd).isFile()) return `unsafe:${crypto.randomUUID()}`;
      return crypto.createHash('sha1').update(fs.readFileSync(fd)).digest('hex');
    } catch (error) {
      return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? 'missing' : `unsafe:${crypto.randomUUID()}`;
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch (_error) { /* read-only descriptor */ }
    }
  }

  function buildWorkerPrompt(job) {
    const readOnly = job.readOnlyContext.length
      ? `- You may read these for context but must not modify them: ${job.readOnlyContext.join(', ')}.\n`
      : '';
    return [
      'You are a subagent working on one slice of a larger task.',
      formatOverleafWorkspaceRules(),
      'HARD CONSTRAINTS:',
      `- You may modify ONLY these files: ${job.files.join(', ')}.`,
      readOnly + '- Do not modify, create, or delete any other file. Inside .codex-overleaf-subagents/ you may touch ONLY the slice files listed above (if any).',
      '- Work fully autonomously; nobody can answer questions.',
      '',
      job.task
    ].join('\n');
  }


  return { atomicWrite, appendLog, hasQueueDirectory, readQueueFile, adoptionHash, hashWorkspace, hashPaths, hashFile,
    buildWorkerPrompt };
}
module.exports = { createSubagentWorkspace };
