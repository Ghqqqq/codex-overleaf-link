'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createSubagentBroker, SUBAGENT_QUEUE_DIR } = require('../native-host/src/subagentBroker');
const { createSubagentWorkspace } = require('../native-host/src/subagentWorkspace');

const limit = 32 * 1024;

function workspace(t) {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'col-queue-'));
  t.after(() => fs.rmSync(workspacePath, { recursive: true, force: true }));
  const queue = path.join(workspacePath, SUBAGENT_QUEUE_DIR);
  fs.mkdirSync(path.join(queue, 'jobs'), { recursive: true });
  return { workspacePath, queue, file: path.join(queue, 'jobs', 'edit.json') };
}

test('the broker parses a UTF-8 job at the byte limit and rejects one extra byte', async t => {
  const { workspacePath, queue, file } = workspace(t);
  const calls = [];
  const broker = createSubagentBroker({ workspacePath, runWorkerTask: async job => { calls.push(job); } });
  fs.writeFileSync(path.join(workspacePath, 'main.tex'), 'x');
  broker.start();
  try {
    const job = JSON.stringify({ id: 'edit', task: '校对 main.tex', files: ['main.tex'] });
    const text = job + ' '.repeat(limit - Buffer.byteLength(job));
    fs.writeFileSync(file, text);
    fs.writeFileSync(path.join(queue, 'jobs', 'large.json'), text + ' ');
    broker.pollOnce();
  } finally {
    await broker.stop();
  }
  assert.deepEqual(calls.map(job => job.jobId), ['edit']);
  assert.match(calls[0].prompt, /校对 main\.tex/);
  const receipt = JSON.parse(fs.readFileSync(path.join(queue, 'results', 'large.json'), 'utf8'));
  assert.deepEqual([receipt.status, receipt.reason], ['rejected', 'job_too_large']);
});

test('a queue file growing after fstat is rejected after at most one extra byte, even with short reads', t => {
  const { workspacePath, file } = workspace(t);
  const { readQueueFile } = createSubagentWorkspace({ workspacePath });
  fs.writeFileSync(file, '{}');
  const { fstatSync, readSync } = fs;
  t.mock.method(fs, 'fstatSync', fd => {
    const stat = fstatSync(fd);
    fs.appendFileSync(file, ' '.repeat(2 * limit));
    return stat;
  }, { times: 1 });
  let bytes = 0;
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    const count = readSync(fd, buffer, offset, Math.min(length, 1024), position);
    bytes += count;
    return count;
  });
  const result = readQueueFile(file, limit);
  assert.ok(result === null, 'oversized content must be refused');
  assert.equal(bytes, limit + 1);
});

test('a FIFO swapped in just before the queue file opens is refused without a writer', {
  skip: process.platform === 'win32', timeout: 5000
}, t => {
  const { workspacePath, file } = workspace(t);
  fs.writeFileSync(file, '{}');
  const fifo = file + '.fifo';
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  if (made.error?.code === 'ENOENT') return t.skip('mkfifo unavailable');
  assert.equal(made.status, 0, made.stderr);
  // A test-runner timer alone cannot interrupt a blocking synchronous open.
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const [modulePath, workspacePath, file, fifo] = process.argv.slice(1);
    const { readQueueFile } = require(modulePath).createSubagentWorkspace({ workspacePath });
    const open = fs.openSync;
    fs.openSync = (target, ...args) => {
      if (target === file) fs.renameSync(fifo, file);
      return open(target, ...args);
    };
    assert.throws(() => readQueueFile(file, ${limit}), { code: 'subagent_queue_unsafe' });
    assert.ok(fs.lstatSync(file).isFIFO());
  `, require.resolve('../native-host/src/subagentWorkspace'), workspacePath, file, fifo],
  { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL' });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});
