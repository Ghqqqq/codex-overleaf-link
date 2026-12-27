'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { crc32 } = require('node:zlib');
const Files = require('../extension/src/shared/projectFiles');
const Snapshot = require('../extension/src/page/snapshotRouter');
const Tree = require('../extension/src/page/treeOperations');
const Quotas = require('../native-host/src/nativeQuotas');

const PROJECT = '0123456789abcdef01234567';
const MIB = 1024 * 1024;
const idFor = path => require('node:crypto').createHash('sha256').update(path).digest('hex').slice(0, 24);

// Stored (method 0) entries keep the fixture fast while exercising the real
// central-directory walk and extraction in snapshotRouter.
function storedZip(entries) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, bytes] of entries) {
    const fileName = Buffer.from(name), crc = crc32(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(fileName.length, 26);
    local.push(header, fileName, bytes);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6);
    directory.writeUInt32LE(crc, 16); directory.writeUInt32LE(bytes.length, 20);
    directory.writeUInt32LE(bytes.length, 24); directory.writeUInt16LE(fileName.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, fileName);
    offset += header.length + fileName.length + bytes.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

async function readZipProject(t, figureCount, figureBytes) {
  const entries = [['main.tex', Buffer.from('\\documentclass{article}\n')]];
  for (let index = 0; index < figureCount; index += 1)
    entries.push([`figures/f${index}.png`, Buffer.alloc(figureBytes, index + 1)]);
  const zip = storedZip(entries);
  t.mock.method(globalThis, 'fetch', async () => new Response(zip, { headers: { 'content-type': 'application/zip' } }));
  const router = Snapshot.create({
    window: { location: { origin: 'https://fixture.invalid', href: 'https://fixture.invalid/project/' + PROJECT },
      setTimeout, clearTimeout, btoa: globalThis.btoa, CodexOverleafProjectFiles: Files },
    treeOperations: { getProjectId: () => PROJECT }
  });
  const snapshot = await router.fetchProjectZipSnapshot({ includeBinaryFiles: true });
  assert.equal(snapshot.ok, true);
  return snapshot;
}

function assertWithinNativeQuota(files) {
  const project = { id: PROJECT, files };
  assert.equal(Quotas.validateNativeRequestQuotas({ method: 'codex.run', params: { project } }), null);
  assert.equal(Quotas.validateNativeRequestQuotas({ method: 'mirror.sync', params: { project } }), null);
}

for (const [label, count, size] of [['35 MiB', 5, 7 * MIB], ['90 MiB', 10, 9 * MIB]]) {
  test(`a ${label} figure set is trimmed to the 28 MiB read cap and fits the Native quota`, async t => {
    const snapshot = await readZipProject(t, count, size);
    const binaries = snapshot.files.filter(file => file.kind === 'binary');
    const included = binaries.reduce((sum, file) => sum + file.size, 0);
    assert.ok(included <= 28 * MIB, `included ${included} bytes`);
    assert.equal(binaries.length, Math.floor(28 * MIB / size));
    assert.equal(snapshot.skipped.length, count - binaries.length);
    assert.ok(snapshot.skipped.every(file => file.reason === 'binary_project_too_large' && file.size === size));
    assert.ok(snapshot.files.some(file => file.path === 'main.tex' && file.kind === 'text'));
    assertWithinNativeQuota(snapshot.files);
  });
}

test('a figure set under the cap is read in full', async t => {
  const snapshot = await readZipProject(t, 3, 8 * MIB);
  assert.equal(snapshot.files.filter(file => file.kind === 'binary').length, 3);
  assert.deepEqual(snapshot.skipped, []);
  assertWithinNativeQuota(snapshot.files);
});

test('a save check tries the second ZIP endpoint when the first sends nothing, only while 5 s remain', async t => {
  const zip = storedZip([['main.tex', Buffer.from('saved text\n')]]);
  let clock = 1000, requested = [], serve;
  t.mock.method(Date, 'now', () => clock);
  const archive = () => new Response(zip, { headers: { 'content-type': 'application/zip' } });
  const silent = init => new Promise((_resolve, reject) =>
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  // By default the first endpoint never answers; any later one serves the archive.
  const firstSilent = (count, init) => count > 1 ? archive() : silent(init);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requested.push(new URL(url).pathname);
    return serve(requested.length, init);
  });
  const start = (zipTimeoutMs, serverOnly = true, serveWith = firstSilent) => {
    const timers = [];
    requested = [];
    serve = serveWith;
    const router = Snapshot.create({
      window: { location: { origin: 'https://fixture.invalid' }, CodexOverleafProjectFiles: Files,
        setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
        clearTimeout(id) { if (timers[id - 1]) timers[id - 1].cleared = true; } },
      treeOperations: { getProjectId: () => PROJECT }
    });
    const pending = router.fetchProjectZipSnapshot({ serverOnly, saveCheckId: 'check', zipTimeoutMs });
    // Expire the earliest live timer: an endpoint's response wait, or its whole budget.
    const expire = async () => {
      await new Promise(resolve => setImmediate(resolve));
      const next = timers.filter(timer => !timer.cleared && !timer.fired).sort((a, b) => a.ms - b.ms)[0];
      next.fired = true;
      clock += next.ms;
      next.fn();
      return next.ms;
    };
    return { pending, expire };
  };
  const run = async (zipTimeoutMs, serverOnly = true) => {
    const { pending, expire } = start(zipTimeoutMs, serverOnly);
    const waited = await expire();
    return { read: await pending, requested, waited };
  };
  const fallback = await run(30000);
  assert.equal(fallback.waited, 19500, 'an unanswered first endpoint gets at most 65% of the budget');
  assert.equal(fallback.read.ok, true);
  assert.deepEqual(fallback.requested, ['/project/' + PROJECT + '/download/zip', '/download/project/' + PROJECT]);
  assert.deepEqual(fallback.read.diagnostics.attempts.map(({ endpoint, elapsedMs }) => [new URL(endpoint).pathname, elapsedMs]),
    [['/project/' + PROJECT + '/download/zip', 19500], ['/download/project/' + PROJECT, 0]]);
  const short = await run(10000);
  assert.equal(short.read.ok, false, 'a 3.5 s remainder is too short for another endpoint');
  assert.equal(short.requested.length, 1);
  const ordinary = await run(30000, false);
  assert.equal(ordinary.waited, 30000, 'other reads keep the whole budget for their first endpoint');
  assert.equal(ordinary.requested.length, 1);

  // Headers before the 65% mark: the download keeps going past it and is not abandoned.
  let body;
  const streaming = start(30000, true, () => new Response(new ReadableStream({ start(controller) { body = controller; } }),
    { headers: { 'content-type': 'application/zip' } }));
  assert.equal(await streaming.expire(), 19500);
  body.enqueue(new Uint8Array(zip));
  body.close();
  const streamed = await streaming.pending;
  assert.equal(streamed.ok, true, 'a response that is already downloading keeps the whole budget');
  assert.equal(requested.length, 1);
  assert.equal(streamed.diagnostics.attempts[0].elapsedMs, 19500);

  // Both endpoints silent: the second only gets what remains, so the total stays inside the budget.
  const exhausted = start(30000, true, (_count, init) => silent(init));
  assert.deepEqual([await exhausted.expire(), await exhausted.expire()], [19500, 10500]);
  const none = await exhausted.pending;
  assert.equal(none.ok, false);
  assert.equal(requested.length, 2);
  assert.ok(none.diagnostics.totalMs <= 30000, `took ${none.diagnostics.totalMs} ms`);
  assert.deepEqual(none.diagnostics.attempts.map(attempt => attempt.elapsedMs), [19500, 10500]);
});

function projectTree(paths) {
  const root = { docs: [], folders: [] };
  for (const path of paths) {
    const parts = path.split('/'), name = parts.pop();
    let folder = root;
    for (const part of parts) {
      let child = folder.folders.find(item => item.name === part);
      if (!child) { child = { name: part, docs: [], folders: [] }; folder.folders.push(child); }
      folder = child;
    }
    folder.docs.push({ name, _id: idFor(path) });
  }
  return root;
}

// Top-level native file-tree rows. A readable row names its file through
// aria-label; an unreadable row sits outside the tree root, as an inline
// rename input or foreign wrapper does.
function fileTreeDom(rows) {
  const root = { contains: row => row.readable };
  const nodes = rows.map(({ name, id, readable = true }) => {
    const node = { getAttribute: key => key === 'data-file-id' ? id : null };
    const row = { readable, getAttribute: key => key === 'aria-label' ? name : null,
      closest: selector => selector === '[role="tree"]' ? root : null,
      querySelector: () => node };
    node.closest = selector => selector === '[role="treeitem"]' ? row : null;
    return node;
  });
  root.querySelectorAll = () => nodes;
  return { querySelector: selector => selector === '[data-testid="file-tree-list-root"]' ? root : null };
}

function identity({ paths = [], rows = [], tree = true } = {}) {
  const window = { location: { pathname: '/project/' + PROJECT },
    _ide: tree ? { project: { _id: PROJECT, rootFolder: projectTree(paths) } } : undefined };
  return Tree.create({ window, document: fileTreeDom(rows), normalizePath: Files.normalizeSafeProjectPath });
}

const chapters = count => Array.from({ length: count }, (_, index) => `chapters/ch${String(index).padStart(3, '0')}.tex`);

test('a 250-document project tree still resolves the target document', () => {
  const paths = chapters(250);
  const target = paths[240];
  assert.deepEqual(identity({ paths }).resolveTargetDocument(target),
    { status: 'known', projectId: PROJECT, path: target, documentId: idFor(target), source: 'project-tree' });
});

test('an unreadable unrelated file-tree row does not void a complete project-tree match', () => {
  const paths = ['main.tex', 'intro.tex'];
  const result = identity({ paths, rows: [
    { name: 'main.tex', id: idFor('main.tex') },
    { name: '', id: idFor('intro.tex'), readable: false }
  ] }).resolveTargetDocument('main.tex');
  assert.equal(result.status, 'known');
  assert.equal(result.documentId, idFor('main.tex'));
});

test('the target row being unreadable, for example mid-rename, keeps identity unavailable', () => {
  const result = identity({ paths: ['main.tex', 'intro.tex'], rows: [
    { name: '', id: idFor('main.tex'), readable: false }
  ] }).resolveTargetDocument('main.tex');
  assert.equal(result.reason, 'identity_unavailable');
});

test('an unreadable row without a readable id, or with no project tree to vouch, fails closed', () => {
  assert.equal(identity({ paths: ['main.tex'], rows: [{ name: '', id: 'not-an-id', readable: false }] })
    .resolveTargetDocument('main.tex').reason, 'identity_unavailable');
  assert.equal(identity({ tree: false, rows: [
    { name: 'main.tex', id: idFor('main.tex') },
    { name: '', id: idFor('intro.tex'), readable: false }
  ] }).resolveTargetDocument('main.tex').reason, 'identity_unavailable');
});

test('a readable file-tree row that contradicts the project tree is still a conflict', () => {
  const result = identity({ paths: ['main.tex', 'intro.tex'], rows: [
    { name: 'main.tex', id: idFor('intro.tex') }
  ] }).resolveTargetDocument('main.tex');
  assert.equal(result.reason, 'identity_conflict');
});

test('a project tree beyond 1000 documents fails closed', () => {
  const paths = chapters(1001);
  assert.equal(identity({ paths }).resolveTargetDocument(paths[0]).reason, 'identity_unavailable');
});
