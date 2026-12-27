'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const Mirror = require('../native-host/src/mirrorWorkspace');

// Keep the bytes identical across extensions to isolate the upload type check.
const original = Buffer.from([0x00, 0x01, 0xfe, 0xff]);

async function syncFigure(context, filePath) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overleaf-mirror-'));
  context.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const location = { rootDir, projectId: '0123456789abcdef01234567' };
  const project = { files: [
    { path: 'main.tex', content: '\\documentclass{article}' },
    { path: filePath, kind: 'binary', contentBase64: original.toString('base64') }
  ] };
  const { workspacePath } = await Mirror.syncOverleafToMirror({ ...location, project });
  const target = path.join(workspacePath, filePath);
  assert.deepEqual(fs.readFileSync(target), original);
  return {
    target,
    collect: () => Mirror.collectMirrorChangesDetailed({ ...location, markDirtyReason: 'codex_run_local_changes' }),
    status: () => Mirror.getMirrorStatus(location.projectId, location)
  };
}

function testUnchangedFigure(filePath) {
  test(`unchanged ${filePath} leaves the mirror clean`, async context => {
    const mirror = await syncFigure(context, filePath);
    const { changes, unsupportedChanges } = await mirror.collect();
    const { dirty } = mirror.status();
    assert.deepEqual({ changes, unsupportedChanges, dirty }, { changes: [], unsupportedChanges: [], dirty: false },
      unsupportedChanges.map(change => `Unchanged ${change.path} was reported as ${change.reason}`).join('\n'));
  });
}

testUnchangedFigure('figures/plot.eps');
testUnchangedFigure('figures/plot.gif');

test('a same-size edit to figures/plot.eps is still reported as unsupported', async context => {
  const filePath = 'figures/plot.eps';
  const mirror = await syncFigure(context, filePath);
  fs.writeFileSync(mirror.target, Buffer.from([0x00, 0x02, 0xfe, 0xff]));
  const { changes, unsupportedChanges } = await mirror.collect();
  assert.deepEqual(changes, []);
  assert.deepEqual(unsupportedChanges.map(change => [change.path, change.reason, change.previousKind]),
    [[filePath, 'unsupported_non_text_file', 'binary']]);
  assert.equal(mirror.status().dirty, true);
});

testUnchangedFigure('figures/plot.png');

test('an EPS grown beyond the binary size limit is still reported as unsupported', async context => {
  const filePath = 'figures/plot.eps';
  const mirror = await syncFigure(context, filePath);
  fs.truncateSync(mirror.target, Mirror.MAX_BINARY_FILE_BYTES + 1);
  const { changes, unsupportedChanges } = await mirror.collect();
  assert.deepEqual(changes, []);
  assert.deepEqual(unsupportedChanges.map(change => [change.path, change.reason]),
    [[filePath, 'unsupported_non_text_file']]);
  assert.equal(mirror.status().dirty, true);
});

test('renaming an EPS reports both the deleted baseline and the new unsupported path', async context => {
  const filePath = 'figures/plot.eps';
  const mirror = await syncFigure(context, filePath);
  fs.renameSync(mirror.target, path.join(path.dirname(mirror.target), 'renamed.eps'));
  const { changes, unsupportedChanges } = await mirror.collect();
  assert.deepEqual(changes, []);
  assert.deepEqual(unsupportedChanges.map(change => [change.path, change.reason]), [
    [filePath, 'binary_delete_unsupported'],
    ['figures/renamed.eps', 'unsupported_non_text_file']
  ]);
  assert.equal(mirror.status().dirty, true);
});

test('an unreadable EPS is reported without losing an unrelated text edit', {
  skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'Requires POSIX read permissions enforced for a non-root user'
}, async context => {
  const filePath = 'figures/plot.eps';
  const mirror = await syncFigure(context, filePath);
  fs.writeFileSync(path.join(path.dirname(mirror.target), '..', 'main.tex'), 'edited');
  fs.chmodSync(mirror.target, 0o000);
  try {
    assert.throws(() => fs.readFileSync(mirror.target), { code: 'EACCES' });
    const { changes, unsupportedChanges } = await mirror.collect();
    assert.deepEqual(changes.map(change => [change.path, change.type, change.content]), [['main.tex', 'write', 'edited']]);
    assert.deepEqual(unsupportedChanges.map(change => [change.path, change.reason]),
      [[filePath, 'unsupported_non_text_file']]);
  } finally {
    fs.chmodSync(mirror.target, 0o600);
  }
});

test('an EPS with a different size is reported without opening or reading it', async context => {
  const filePath = 'figures/plot.eps';
  const mirror = await syncFigure(context, filePath);
  fs.appendFileSync(mirror.target, '!');
  const open = context.mock.method(fs, 'openSync');
  const read = context.mock.method(fs, 'readFileSync');
  const { changes, unsupportedChanges } = await mirror.collect();
  assert.deepEqual(changes, []);
  assert.deepEqual(unsupportedChanges.map(change => [change.path, change.reason]),
    [[filePath, 'unsupported_non_text_file']]);
  for (const spy of [open, read]) {
    assert.equal(spy.mock.calls.some(call => call.arguments[0] === mirror.target), false);
  }
});

test('an EPS growing during comparison is reported after at most one extra byte, even with short reads', async context => {
  const filePath = 'figures/plot.eps';
  const mirror = await syncFigure(context, filePath);
  const { dev, ino } = fs.statSync(mirror.target);
  const { readSync } = fs;
  let bytesRead = 0;
  context.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    const stat = fs.fstatSync(fd);
    if (stat.dev !== dev || stat.ino !== ino) return readSync(fd, buffer, offset, length, position);
    if (!bytesRead) fs.appendFileSync(mirror.target, Buffer.alloc(16));
    const count = readSync(fd, buffer, offset, Math.min(length, 2), position);
    bytesRead += count;
    return count;
  });
  const { changes, unsupportedChanges } = await mirror.collect();
  assert.ok(bytesRead > 0 && bytesRead <= original.length + 1);
  assert.deepEqual(changes, []);
  assert.deepEqual(unsupportedChanges.map(change => [change.path, change.reason]),
    [[filePath, 'unsupported_non_text_file']]);
});
