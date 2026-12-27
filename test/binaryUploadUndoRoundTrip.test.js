'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, webcrypto } = require('node:crypto');
const { deflateSync, deflateRawSync } = require('node:zlib');
const Native = require('../native-host/src/nativeAssetTransfer');
const Mirror = require('../native-host/src/mirrorWorkspace');
const Broker = require('../extension/src/content/assetTransferBroker');
const Uploader = require('../extension/src/page/binaryAssetUploader');
const Creator = require('../extension/src/page/textFileCreator');
const Tree = require('../extension/src/page/treeOperations');
const Snapshot = require('../extension/src/page/snapshotRouter');
const Files = require('../extension/src/shared/projectFiles');
const Writeback = require('../extension/src/content/writebackController');
const Undo = require('../extension/src/shared/undoOperations');
const Router = require('../extension/src/page/writebackRouter');
const StaleGuard = require('../extension/src/shared/staleGuard');
const Guard = require('../extension/src/page/writeGuard');
const Settlement = require('../extension/src/shared/writebackSettlement');

const PROJECT = 'binary-roundtrip-project';
const TARGET = 'probe.png';
const PNG = makePng();
// A collaborator's root figure that shares the nested upload's file name.
const DECOY = Buffer.concat([PNG, Buffer.from('collaborator')]);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const before = { id: PROJECT, capabilities: { fullProjectSnapshot: true }, files: [
  { path: 'main.tex', content: 'main original' },
  { path: 'figures/seed.tex', content: 'nested original' }
] };

for (const [textTree, target, expectedClicks, existingFolder, expectedDirectories = []] of [
  ['legacy', 'references.bib', ['Upload']],
  ['collapsed', 'elegantpaper.cls', ['Add', 'Upload']],
  ['expanded', 'figures/TEMPLATE.md', ['Upload']],
  ['chinese', 'docs/templates/TEMPLATE.md', ['Add', 'New folder', 'Add', 'New folder', 'Add', 'Upload'],
    undefined, ['docs', 'docs/templates']],
  ['collapsed', 'references.bib', ['Add', 'Upload'], 'Upload'],
  ['collapsed', 'docs/TEMPLATE.md', ['Add', 'New folder', 'Add', 'Upload'], 'New folder', ['docs']],
  ['legacy', 'references.bib', ['Upload'], 'Upload']
]) {
  const folderContext = existingFolder ? ` with a folder named "${existingFolder}"` : '';
  test(`text creation through the ${textTree} file tree${folderContext} saves ${target} at the exact path`, async t => {
    const h = textHarness(t, { textTree, existingFolder });
    const content = 'second line follows\r\n你好\n';
    const result = await h.create(target, content);
    assert.equal(result.ok, true, JSON.stringify({ result, clicks: h.clicks }));
    const [entry] = result.applied;
    assert.equal(entry.result.saveReceipt.sha256, sha256(content));
    assert.deepEqual(h.clicks, expectedClicks);
    assert.deepEqual(h.submissions.map(entry => entry.path), [target]);
    assert.equal(h.server.get(target).toString(), content);
    assert.deepEqual(entry.result.createdDirectories.map(dir => dir.path), expectedDirectories);
    const undo = Undo.buildCreatedFileUndoCheckpoint(before, [Settlement.attachVerifiedContentToOperation(entry.operation, entry.result)]);
    assert.deepEqual(undo.undoBaseFiles, [{ path: target, content }]);
    assert.equal(undo.undoOperations[0].path, target);
    const directories = undo.undoOperations[0].undoCreatedFile.createdDirectories || [];
    assert.deepEqual(directories, entry.result.createdDirectories);
    assert.ok(directories.every(dir => dir.ownershipConfirmed === false));
    assert.equal(h.server.get('main.tex').toString(), 'main original');
  });
}

for (const [textTree, code, expectedClicks] of [
  ['missing-trigger', 'file_tree_controls_unavailable', []],
  ['foreign-trigger', 'file_tree_controls_unavailable', []],
  ['disabled-trigger', 'file_tree_controls_unavailable', []],
  ['unrelated-menu', 'file_tree_controls_unavailable', ['Add']],
  ['duplicate-menu', 'file_tree_controls_unavailable', ['Add']],
  ['duplicate-item', 'file_tree_controls_unavailable', ['Add']],
  ['unstable', 'file_tree_controls_unavailable', ['Add']],
  ['parent-changed', 'file_tree_controls_unavailable', ['Add']],
  ['no-dialog', 'file_tree_controls_unavailable', ['Add', 'Upload']],
  ['project-changed', 'aborted_project_changed', ['Add']],
  ['cancelled', 'codex_cancelled', ['Add']]
]) {
  test(`text creation stops before submission with ${textTree}`, async t => {
    const h = textHarness(t, { textTree });
    const target = 'references.bib';
    const result = await h.create(target, '@article{key}');
    assert.equal(result.ok, false);
    assert.equal(result.skipped[0].result.code, code);
    assert.equal(result.skipped[0].result.changedDocument, false);
    assert.deepEqual(h.clicks, expectedClicks);
    assert.equal(h.submissions.length, 0);
    assert.equal(h.server.has(target), false);
  });
}

test('a folder created before an upload that never starts keeps its file-tree failure through normalization', async t => {
  const FailureReasons = require('../extension/src/shared/failureReasons');
  const h = textHarness(t, { textTree: 'no-dialog' });
  const result = await h.create('docs/TEMPLATE.md', '# Template');
  assert.deepEqual(h.clicks, ['Add', 'New folder', 'Add', 'Upload']);
  assert.equal(h.submissions.length, 0);
  const [entry] = result.skipped;
  assert.equal(entry.result.code, 'file_tree_operation_unverified');
  assert.equal(entry.result.fileUploadAttempted, false);
  const failure = FailureReasons.normalizeWritebackFailure(entry.result, entry.operation);
  assert.equal(failure.code, 'file_tree_operation_unverified');
  assert.equal(failure.changedDocument, true, 'the created folder remains a possible change');
  assert.equal(FailureReasons.isUnconfirmedWriteFailure(failure), true);
});

test('text creation preserves a concurrent name collision without clicking Replace', async t => {
  const h = textHarness(t, { textTree: 'conflict' });
  const target = 'references.bib';
  const result = await h.create(target, '@article{key}');
  assert.equal(result.ok, false);
  assert.equal(result.skipped[0].result.code, 'file_upload_unconfirmed');
  assert.equal(result.skipped[0].result.fileUploadAttempted, true);
  assert.deepEqual(h.clicks, ['Add', 'Upload']);
  assert.equal(h.server.get(target).toString(), 'concurrent content');
  assert.equal(h.submissions.length, 1);
});

test('text creation needs server ZIP confirmation and Retry sync never resubmits matching bytes', async t => {
  const h = textHarness(t, { textTree: 'unconfirmed' });
  const target = 'references.bib', content = '@article{key}';
  const result = await h.create(target, content);
  assert.equal(result.ok, false);
  assert.equal(result.skipped[0].result.code, 'file_upload_unconfirmed');
  assert.equal(result.skipped[0].result.fileUploadAttempted, true);
  assert.equal(result.skipped[0].result.saveReceipt, undefined);
  assert.equal(h.submissions.length, 1);
  assert.equal(h.rows.has(target), true);
  assert.equal(h.server.has(target), false);

  h.server.set(target, Buffer.from(content));
  const retry = await h.create(target, content, { retryCreates: true });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.applied[0].result.idempotent, true);
  assert.equal(retry.applied[0].result.changedDocument, false);
  assert.equal(retry.applied[0].result.saveReceipt.sha256, sha256(content));
  assert.equal(h.submissions.length, 1);
});

function textHarness(t, options) {
  const h = overleafHarness(t, options);
  const router = Router.create({ window: h.win, treeOperations: h.tree,
    createTextFile: h.creator.createFile, beginTextCreateBatch: h.creator.beginCreateBatch,
    finishTextCreateBatch: h.creator.finishCreateBatch, readWriteCancellationSequence: h.readCancellation });
  return { ...h, create: (path, content, options) => router.applyOperations([{ type: 'create', path, content }],
    { ...options, runProjectId: PROJECT, baseFiles: before.files }) };
}

for (const target of [TARGET, 'figures/' + TARGET]) {
  test(`binary upload, server save proof and repeated Undo preserve exact bytes and paths for ${target}`, async t => {
    // The nested figure has no text path or doc record; Undo binds its row by native ancestry only.
    const nested = target.includes('/');
    const h = await harness(t, { compression: 8, target, rootDecoy: nested });
    const applied = await h.upload();
    const snapshot = await h.snapshot();
    const check = await Writeback.buildSaveCheck(applied, h.before, { projectId: PROJECT });
    const saved = await Writeback.confirmSaveCheck(check, { assertCurrent: h.assertCurrent, readSnapshot: h.snapshot });
    const undone = await h.undo(applied);
    assert.equal(applied.ok, true);
    assert.equal(saved.ok, true, JSON.stringify({ saved, undone, paths: snapshot.files.map(file => file.path) }));
    assert.equal(undone.ok, true, JSON.stringify(undone));
    assert.deepEqual([undone.changedDocument, undone.verified, undone.verification], [true, true, 'overleaf-zip']);
    const actual = snapshot.files.find(file => file.path === target);
    assert.deepEqual(Buffer.from(actual.contentBase64, 'base64'), PNG);
    assert.equal(check.files[0].sha256, sha256(PNG));
    assert.equal(h.server.has(target), false);
    assert.equal(h.deletions(), 1);
    if (nested) assert.deepEqual(h.server.get(TARGET), DECOY, 'the same-named root file is not deleted');
    else assert.equal(h.server.has('figures/' + TARGET), false);
    assert.equal(h.server.get('main.tex').toString(), 'main original');
    assert.equal(h.server.get('figures/seed.tex').toString(), 'nested original');
    assert.equal(h.submissions.length, 1);
    assert.equal(h.submissions[0].path, target);
    assert.ok(h.chunkReads() > 1, 'Exercise actual native chunk assembly');
    const repeated = await h.undo(applied);
    assert.equal(repeated.ok, true);
    assert.equal(repeated.idempotent, true);
    assert.equal(repeated.changedDocument, false);
  });
}

for (const [mismatch, changeTree] of [
  ['its row is missing while a root file has the same name', h => h.rows.delete('figures/' + TARGET)],
  ['its folder row was renamed', h => h.rows.get('figures').rename('figs')]
]) {
  test(`nested binary Undo deletes nothing when ${mismatch}`, async t => {
    const h = await harness(t, { target: 'figures/' + TARGET, rootDecoy: true });
    const applied = await h.upload();
    assert.equal(applied.ok, true, JSON.stringify(applied));
    changeTree(h);
    const result = await h.undo(applied);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'file_tree_controls_unavailable');
    assert.equal(result.changedDocument, false);
    assert.equal(h.deletions(), 0);
    assert.deepEqual(h.server.get('figures/' + TARGET), PNG);
    assert.deepEqual(h.server.get(TARGET), DECOY);
  });
}

test('native-tree basename fallback cannot certify a misplaced PNG or replay its upload', async t => {
  const h = await harness(t, { forceWrongParent: true });
  const applied = await h.upload();
  const actual = 'figures/' + TARGET;
  assert.deepEqual(h.server.get(actual), PNG);
  assert.equal(applied.ok, false, 'Remote byte equality alone cannot prove the requested project path');
  assert.equal(applied.applied.length, 0);
  assert.equal(applied.skipped[0].result.changedDocument, true);
  assert.equal(h.submissions.length, 1, 'An uncertain upload must not be submitted again');
  assert.equal(h.posts(), 0);
  assert.equal(h.server.has(TARGET), false);
});

for (const interference of ['bytes', 'project']) {
  test('real PNG Undo fails closed when ' + interference + ' changes before confirmation', async t => {
    const h = await harness(t, { interference });
    const applied = await h.upload();
    assert.equal(applied.ok, true, JSON.stringify(applied));
    const result = await h.undo(applied);
    assert.equal(result.ok, false);
    assert.equal(result.changedDocument, false);
    assert.equal(h.server.has(TARGET), true);
    assert.equal(h.deletions(), 0);
    if (interference === 'bytes') assert.notEqual(sha256(h.server.get(TARGET)), sha256(PNG));
  });
}

test('a slow or failed baseline read is retryable and unavailable; only a real change reports changed', async () => {
  const FailureReasons = require('../extension/src/shared/failureReasons');
  const original = Buffer.from('original figure bytes'), replacement = Buffer.from('replacement figure bytes');
  const overwrite = async baselineRead => {
    const timers = [], responses = {};
    const win = { crypto: webcrypto, File, FormData, atob, btoa,
      setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
      clearTimeout(id) { if (timers[id - 1]) timers[id - 1].cleared = true; },
      async fetch(url, init) {
        assert.match(String(url), /\/file\/file-1$/, 'nothing is submitted before the original bytes are proven');
        return baselineRead({ init, expire: () => setImmediate(() => timers.find(timer => !timer.cleared).fn()) });
      } };
    const uploader = Uploader.create({ window: win, document: { querySelector: () => null, querySelectorAll: () => [] },
      treeOperations: { getProjectId: () => PROJECT, findFileTreeManager: () => null },
      snapshotRouter: { buildProjectFileList: async () => ({ ok: true, files: [{ path: TARGET, id: 'file-1' }] }) } });
    const broker = Broker.create({ sendBackgroundNative: async () => ({ ok: true }),
      async callPageBridge(method, params) {
        const handler = { binaryUploadBegin: 'begin', binaryUploadAppend: 'append', binaryUploadCommit: 'commit' }[method];
        assert.ok(handler, 'a refused overwrite needs no receipt polling or abort');
        return (responses[method] = await uploader[handler](params));
      } });
    const result = await broker.applyOperations({ runProjectId: PROJECT, operations: [{ type: 'overwrite-binary', path: TARGET,
      size: replacement.length, sha256: sha256(replacement), contentBase64: replacement.toString('base64'),
      previousSha256: sha256(original), previousSize: 3 * 1024 * 1024 }] });
    const [entry] = result.skipped;
    return { result, entry, failure: FailureReasons.normalizeWritebackFailure(entry.result, entry.operation),
      waits: timers.map(timer => timer.ms), commitBudgetMs: responses.binaryUploadBegin.commitBudgetMs };
  };
  const hang = ({ init, expire }) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    expire();
  });
  for (const baselineRead of [hang, async () => { throw new TypeError('Failed to fetch'); },
    async () => new Response('busy', { status: 503 })]) {
    const { result, entry, failure, waits, commitBudgetMs } = await overwrite(baselineRead);
    assert.equal(result.ok, false);
    assert.equal(entry.result.code, 'binary_asset_baseline_unavailable');
    assert.equal(failure.code, 'binary_asset_baseline_unavailable');
    assert.equal(failure.retryable, true);
    assert.equal(failure.changedDocument, false);
    assert.equal(failure.evidence.writeStarted, false);
    assert.equal(result.receiptUnconfirmed, false);
    // 3 MiB of original bytes: 8 s plus 1 s per 512 KiB.
    assert.deepEqual(waits, [14000]);
    assert.ok(commitBudgetMs >= 2 * 14000 + 2 * Uploader.confirmationTimeoutMs(replacement.length),
      'Content keeps polling the receipt for at least the Page baseline and confirmation waits');
  }
  for (const baselineRead of [async () => new Response(Buffer.from('collaborator figure bytes')),
    async () => new Response('gone', { status: 404 })]) {
    const { entry, failure } = await overwrite(baselineRead);
    assert.equal(entry.result.code, 'binary_asset_baseline_changed');
    assert.equal(failure.changedDocument, false);
    assert.notEqual(failure.code, 'binary_asset_baseline_unavailable');
  }
  assert.equal(Uploader.baselineReadTimeoutMs(10 * 1024 * 1024), 28000);
  assert.equal(Uploader.confirmationTimeoutMs(10 * 1024 * 1024), 32000);
  assert.equal(Uploader.confirmationTimeoutMs(1), 14000);
  // Each parent folder may have to be created and expanded; deep paths stay bounded.
  const flat = Uploader.commitBudgetMs({ size: 1, path: 'fig.png' });
  assert.equal(Uploader.commitBudgetMs({ size: 1, path: 'figures/plots/fig.png' }), flat + 2 * 25000);
  assert.equal(Uploader.commitBudgetMs({ size: 1, path: 'a/b/c/d/e/f/fig.png' }), flat + 100000);
});

test('a baseline read that fails after the file was handed to Overleaf stays a write that needs review', async t => {
  const FailureReasons = require('../extension/src/shared/failureReasons');
  const original = Buffer.from('original figure bytes'), replacement = Buffer.from('replacement figure bytes');
  let clock = 1000, fileReads = 0, replaceShown = false;
  const timers = [], clicks = [];
  t.mock.method(Date, 'now', () => clock);
  const win = { crypto: webcrypto, File, atob, btoa,
    DataTransfer: class { constructor() { const files = []; this.files = files; this.items = { add: file => files.push(file) }; } },
    Event: class { constructor(type) { this.type = type; } },
    setTimeout(fn, ms) {
      const timer = { fn, ms };
      timers.push(timer);
      // Short UI pauses pass at once; a baseline read's timer only fires when the read hangs.
      if (ms < 1000) setImmediate(() => { if (!timer.cleared) { clock += ms; fn(); } });
      return timers.length;
    },
    clearTimeout(id) { if (timers[id - 1]) timers[id - 1].cleared = true; },
    async fetch(url, init) {
      assert.match(String(url), /\/file\/file-1$/);
      // The second baseline read, at the Replace dialog, never answers.
      if (++fileReads !== 2) return new Response(original);
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        setImmediate(() => {
          const timer = timers.find(entry => !entry.cleared && !entry.fired && entry.ms >= 8000);
          timer.fired = true; clock += timer.ms; timer.fn();
        });
      });
    } };
  const input = { className: 'uppy-Dashboard-input', disabled: false, isConnected: true, closest: () => null, getAttribute: () => '',
    dispatchEvent(event) { if (event.type === 'change') replaceShown = true; } };
  const dialog = { textContent: `Replace ${TARGET}?` };
  const replace = { textContent: 'Replace', isConnected: true, click: () => clicks.push('Replace'),
    closest: selector => selector === '[role="dialog"]' ? dialog : null };
  const documentRef = { querySelector: () => null,
    querySelectorAll: selector => selector === 'input[type="file"]' ? [input]
      : selector === '[role="dialog"] button' && replaceShown ? [replace] : [] };
  const uploader = Uploader.create({ window: win, document: documentRef,
    treeOperations: { getProjectId: () => PROJECT, findFileTreeManager: () => null,
      findFileTreeNode: () => null, projectPathExists: () => true },
    snapshotRouter: { buildProjectFileList: async () => ({ ok: true, files: [{ path: TARGET, id: 'file-1' }] }) },
    prepareUploadParent: async () => ({ parent: 'root' }), isUploadParentCurrent: () => true });
  const broker = Broker.create({ now: () => clock, delay: async ms => { clock += ms; },
    sendBackgroundNative: async () => ({ ok: true }),
    callPageBridge(method, params) {
      const handler = { binaryUploadBegin: 'begin', binaryUploadAppend: 'append', binaryUploadCommit: 'commit',
        binaryUploadStatus: 'status' }[method];
      assert.ok(handler, method);
      return Promise.resolve(uploader[handler](params));
    } });
  const result = await broker.applyOperations({ runProjectId: PROJECT, operations: [{ type: 'overwrite-binary', path: TARGET,
    size: replacement.length, sha256: sha256(replacement), contentBase64: replacement.toString('base64'),
    previousSha256: sha256(original), previousSize: original.length }] });
  const [entry] = result.skipped;
  const failure = FailureReasons.normalizeWritebackFailure(entry.result, entry.operation);
  assert.equal(replaceShown, true, 'the file was handed to Overleaf before the second read');
  assert.deepEqual(clicks, [], 'Replace is never confirmed without a proven baseline');
  assert.equal(result.receiptUnconfirmed, true);
  assert.equal(entry.result.changedDocument, true);
  assert.equal(entry.result.code, 'binary_asset_baseline_changed');
  assert.notEqual(failure.code, 'binary_asset_baseline_unavailable');
  assert.equal(failure.changedDocument, true);
  assert.equal(failure.retryable, false);
  assert.equal(FailureReasons.isUnconfirmedWriteFailure(failure), true);
  // Defense in depth: the retryable code never reads as a safe preflight once the document may have changed.
  const late = FailureReasons.normalizeWritebackFailure({ ok: false, code: 'binary_asset_baseline_unavailable', reason: 'timed out',
    changedDocument: true, failure: { code: 'binary_asset_baseline_unavailable', stage: 'write', file: TARGET, changedDocument: true } },
  { type: 'overwrite-binary', path: TARGET });
  assert.deepEqual([late.stage, late.retryable, FailureReasons.isUnconfirmedWriteFailure(late)], ['write', false, true]);
});

async function harness(t, options = {}) {
  const { target = TARGET } = options;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'col-binary-roundtrip-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  await Mirror.syncOverleafToMirror({ projectId: PROJECT, rootDir, project: before });
  const mirror = Mirror.getProjectMirror(PROJECT, { rootDir });
  fs.mkdirSync(path.dirname(path.join(mirror.workspacePath, target)), { recursive: true });
  fs.writeFileSync(path.join(mirror.workspacePath, target), PNG);
  const prepared = Native.prepareBinaryAssetChanges({ projectId: PROJECT, rootDir, changes: [
    { type: 'binary-create', path: target, size: PNG.length, sha256: sha256(PNG) }
  ] });
  assert.deepEqual(prepared.unsupportedChanges, []);
  const ref = prepared.changes[0].assetRef;
  ref.chunkSize = 37;
  t.after(() => Native.releaseAsset({ token: ref.token }));

  const h = overleafHarness(t, options);
  const { win, documentRef, tree, snapshotRouter, creator, clock, isCurrent } = h;
  let chunkReads = 0;
  const uploader = Uploader.create({ window: win, document: documentRef, treeOperations: tree, snapshotRouter,
    prepareUploadParent: creator.prepareUploadParent, isUploadParentCurrent: creator.isUploadParentCurrent, findFolderNode: creator.findFolderNode });
  const broker = Broker.create({
    now: () => clock.value, delay: async ms => { clock.value += ms; },
    callPageBridge(method, params) {
      const handler = { binaryUploadBegin: 'begin', binaryUploadAppend: 'append',
        binaryUploadCommit: 'commit', binaryUploadStatus: 'status', binaryUploadAbort: 'abort' }[method];
      assert.ok(handler, 'Only the real binary upload RPCs are expected');
      return Promise.resolve(uploader[handler](params));
    },
    async sendBackgroundNative({ method, params }) {
      if (method === 'asset.readChunk') { chunkReads++; return { ok: true, result: Native.readAssetChunk(params) }; }
      assert.equal(method, 'asset.release');
      return { ok: true, result: Native.releaseAsset(params) };
    }
  });
  return {
    ...h, before, chunkReads: () => chunkReads,
    assertCurrent() { assert.equal(isCurrent(), true); },
    snapshot: options => snapshotRouter.buildProjectSnapshot({ ...options, serverOnly: true, includeBinaryFiles: true }),
    upload: () => broker.applyOperations({ runProjectId: PROJECT,
      operations: Writeback.buildSyncApplyOperations(prepared.changes, before) }),
    undo(applied) {
      const checkpoint = Undo.buildCreatedFileUndoCheckpoint(before, applied.applied.map(entry => entry.operation));
      assert.equal(checkpoint.undoOperations.length, 1);
      const operation = checkpoint.undoOperations[0];
      return creator.deleteFile(operation, { undoCreatedFile: true, expectedSha256: operation.undoCreatedFile.sha256,
        isCurrent, canDelete: isCurrent });
    }
  };
}

function overleafHarness(t, options) {
  const { textTree, existingFolder } = options;
  const server = new Map(before.files.map(file => [file.path, Buffer.from(file.content)]));
  const rows = new Map();
  const submissions = [], clicks = [], groups = new Map(), clock = { value: 1000 };
  let selected, menu = null, dialog = null, cancellation = 0;
  let uploadPending = Promise.resolve(), posts = 0, deletions = 0;
  t.mock.method(Date, 'now', () => clock.value);
  const visible = value => ({ disabled: false, closest: () => null,
    getClientRects: () => [{}], getAttribute: () => '', ...value });
  const button = (name, click) => visible({ textContent: name, click,
    matches: selector => selector === 'button' });
  const allRows = () => Array.from(rows.values());
  const root = {
    children: [], parentElement: null, dataset: {},
    contains: node => allRows().includes(node),
    getAttribute: key => key === 'role' ? 'tree' : '',
    querySelector: () => null, querySelectorAll: () => allRows(),
    closest: selector => selector === '[role="tree"]' ? root : null
  };
  // Rows follow current Overleaf: a treeitem labelled with its basename holds an entity with
  // data-file-id and data-file-type, and a folder's children sit in a sibling [role="tree"] group.
  // No doc record or window global names a binary file.
  function makeRow(filePath, type) {
    const parent = groups.get(filePath.split('/').slice(0, -1).join('/')) || root;
    const entity = { dataset: { fileId: 'id-' + filePath, fileType: type },
      getAttribute: key => key === 'data-file-id' ? entity.dataset.fileId : '' };
    const label = visible({
      textContent: filePath.split('/').pop(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 }),
      matches: selector => selector === 'button' || selector === '.file-tree-entity-button',
      closest(selector) {
        const selectors = selector.split(',').map(part => part.trim());
        if (selectors.includes('.file-tree-entity-button')) return label;
        if (selectors.includes('[role="treeitem"]')) return row;
        return selectors.includes('.file-tree') ? treePane : null;
      },
      click() {
        if (filePath === existingFolder) clicks.push(`Select ${filePath}`);
        selected = row;
      },
      dispatchEvent(event) {
        if (event.type !== 'contextmenu') return;
        menu = visible({ closest: () => null, querySelectorAll: () => [button('Delete', () => {
          menu = null;
          if (options.interference === 'bytes') {
            const changed = Buffer.from(server.get(filePath)); changed[changed.length - 1] ^= 1; server.set(filePath, changed);
          }
          if (options.interference === 'project') win.location.pathname = '/project/other';
          dialog = visible({ querySelectorAll: selector => selector === 'li'
            ? [visible({ textContent: label.textContent })]
            : [button('Cancel', () => { dialog = null; }), button('Delete', () => {
              deletions++; server.delete(filePath); rows.delete(filePath); selected = null; dialog = null;
            })] });
        })] });
      }
    });
    const row = visible({
      textContent: label.textContent, parentElement: parent, dataset: {}, entity, type,
      classList: { contains: () => false },
      rename(name) { label.textContent = row.textContent = name; },
      getAttribute: key => ({ role: 'treeitem', 'aria-label': label.textContent,
        'aria-selected': selected === row ? 'true' : 'false', 'aria-expanded': type === 'folder' ? 'true' : '' }[key] || ''),
      querySelectorAll: selector => selector === '.item-name' ? [label] : [],
      querySelector(selector) {
        if (selector.includes('entity-button') || selector.includes('entity-details') || selector.includes('.item-name')) return label;
        if (selector.includes('[data-file-type=')) return selector.includes('[data-file-type="' + type + '"]') ? entity : null;
        return selector.includes('[data-file-id]') ? entity : null;
      },
      closest: selector => selector === '[role="treeitem"]' ? row : selector === '[role="tree"]' ? parent : null
    });
    rows.set(filePath, row);
    parent.children.push(row);
    if (type === 'folder') {
      const group = { children: [], parentElement: parent, dataset: {}, previousElementSibling: row,
        getAttribute: key => key === 'role' ? 'tree' : '', querySelectorAll: () => [],
        closest: selector => selector === '[role="tree"]' ? group : null };
      row.nextElementSibling = group;
      parent.children.push(group);
      groups.set(filePath, group);
    }
    return row;
  }
  makeRow('main.tex', 'doc');
  const folder = makeRow('figures', 'folder');
  makeRow('figures/seed.tex', 'doc');
  if (existingFolder) makeRow(existingFolder, 'folder');
  if (options.rootDecoy) { server.set(TARGET, DECOY); makeRow(TARGET, 'file'); }
  selected = folder;
  const input = visible({
    className: 'uppy-Dashboard-input', isConnected: true, multiple: true,
    closest: selector => selector.includes('uppy') ? {} : null,
    dispatchEvent(event) {
      if (event.type !== 'change') return;
      const file = input.files[0];
      const parent = options.forceWrongParent ? 'figures' : selectedParent();
      const filePath = (parent ? parent + '/' : '') + file.name;
      submissions.push({ path: filePath, file });
      if (textTree === 'conflict') {
        server.set(filePath, Buffer.from('concurrent content'));
        dialog = visible({ innerText: 'Replace this file?', querySelectorAll: () => [button('Replace', () => clicks.push('Replace'))] });
        return;
      }
      uploadPending = file.arrayBuffer().then(buffer => {
        if (textTree !== 'unconfirmed') server.set(filePath, Buffer.from(buffer));
        makeRow(filePath, 'file');
        dialog = null;
      });
    }
  });
  function selectedParent() {
    const selectedPath = Array.from(rows).find(([, row]) => row === selected)?.[0] || '';
    return selected?.type === 'folder' ? selectedPath : selectedPath.split('/').slice(0, -1).join('/');
  }
  const openUpload = () => {
    clicks.push('Upload');
    closeAddMenu();
    if (textTree !== 'no-dialog') dialog = visible({ querySelectorAll: selector =>
      selector === 'input[type="file"]' ? [input] : [button('Cancel', () => { dialog = null; })] });
  };
  class NameInput { set value(name) { this.name = name; } }
  const openFolder = () => {
    clicks.push('New folder');
    closeAddMenu();
    const nameInput = Object.assign(new NameInput(), visible({ dispatchEvent() {} }));
    dialog = visible({ querySelectorAll: selector => selector.startsWith('input') ? [nameInput] : [button('创建', () => {
      const parent = selectedParent();
      makeRow(parent ? parent + '/' + nameInput.name : nameInput.name, 'folder');
      dialog = null;
    })] });
  };
  // The modern popup is rendered elsewhere in the document, bound to the toolbar by ID.
  const triggerId = 'file-tree-add-dropdown-btn';
  let expandAt = textTree === 'expanded' ? 0 : Infinity, mountAt = expandAt, collapseAt = Infinity;
  const menuMounted = () => clock.value >= mountAt && clock.value < collapseAt;
  const expanded = () => clock.value >= expandAt && clock.value < collapseAt ? 'true' : 'false';
  function closeAddMenu() { expandAt = mountAt = Infinity; }
  const upload = button(textTree === 'chinese' ? '上传' : 'Upload', openUpload);
  upload.getAttribute = key => key === 'role' ? 'menuitem' : '';
  const newFolder = button(textTree === 'chinese' ? '新建文件夹' : 'New folder', openFolder);
  const menuItems = [upload, newFolder, button('Upload folder', () => clicks.push('wrong action'))];
  if (textTree === 'duplicate-item') menuItems.push(button('Upload', openUpload));
  const addMenu = visible({
    getAttribute: key => ({ role: 'menu', 'aria-labelledby': textTree === 'unrelated-menu' ? 'another-menu-button' : triggerId })[key] || '',
    querySelectorAll: () => menuItems
  });
  for (const item of menuItems) item.closest = selector => selector === '[role="menu"]' ? addMenu : null;
  const trigger = button('addAdd', () => {
    clicks.push('Add');
    expandAt = clock.value + 150;
    mountAt = clock.value + 250;
    if (textTree === 'cancelled') cancellation++;
    if (textTree === 'project-changed') win.location.pathname = '/project/other';
    if (textTree === 'unstable') collapseAt = clock.value + 350;
    if (textTree === 'parent-changed') selected = folder;
  });
  trigger.disabled = textTree === 'disabled-trigger';
  trigger.getAttribute = key => ({ id: triggerId, 'aria-expanded': expanded() })[key] || '';
  const directUpload = button('Upload', openUpload);
  const toolbarButtons = textTree && !['missing-trigger', 'foreign-trigger'].includes(textTree) ? [trigger] : [];
  if (textTree === 'legacy') toolbarButtons.push(directUpload);
  const treeButtons = () => [...toolbarButtons, ...allRows().map(row => row.querySelector('.file-tree-entity-button'))];
  const treePane = visible({
    contains: node => allRows().includes(node) || treeButtons().includes(node),
    querySelectorAll: selector => selector.includes('button') ? treeButtons() : []
  });
  for (const control of toolbarButtons) control.closest = selector => selector.includes('.file-tree') ? treePane : null;
  const menus = () => menuMounted() ? [addMenu, ...(textTree === 'duplicate-menu' ? [visible({ ...addMenu })] : [])] : [];
  const documentRef = {
    querySelector: selector => selector.includes('file-tree-list-root') ? root
      : selector.includes('ide-rail-tabs-tabpane-file-tree') ? treePane : null,
    querySelectorAll(selector) {
      if (selector === 'input[type="file"]') return textTree && !dialog ? [] : [input];
      if (selector === '[role="dialog"]') return dialog ? [dialog] : [];
      if (selector === '[role="menu"]') return menu ? [menu, ...menus()] : menus();
      if (selector === '#' + triggerId) return textTree && textTree !== 'missing-trigger' ? [trigger] : [];
      if (selector.includes('[aria-labelledby') && selector.includes(triggerId)) {
        return menus().filter(node => node.getAttribute('aria-labelledby') === triggerId);
      }
      if (selector.includes('ide-rail-tabs-tabpane-file-tree')) return [treePane];
      if (selector.includes('aria-selected')) return selected ? [selected] : [];
      if (selector.includes('[role="treeitem"]')) return allRows();
      return [];
    }
  };
  const win = {
    location: { origin: 'https://www.overleaf.com', pathname: '/project/' + PROJECT, href: 'https://www.overleaf.com/project/' + PROJECT },
    document: documentRef, File, FormData, Event, atob, btoa, crypto: webcrypto,
    MouseEvent: class { constructor(type) { this.type = type; } },
    CodexOverleafProjectFiles: Files, CodexOverleafStaleGuard: StaleGuard, CodexOverleafWriteGuard: Guard,
    HTMLInputElement: NameInput,
    setTimeout(callback, ms) {
      if (ms >= 1000 && !textTree) return setTimeout(callback, ms);
      clock.value += ms; return setImmediate(callback);
    },
    clearTimeout,
    DataTransfer: class { constructor() { this.files = []; this.items = { add: file => this.files.push(file) }; } },
    async fetch(url, init = {}) {
      await uploadPending;
      if (init.method === 'POST') { posts++; return new Response('rejected', { status: 422 }); }
      const id = decodeURIComponent(String(url).split('/').pop());
      const entry = Array.from(rows).find(([, row]) => row.entity.dataset.fileId === id);
      return new Response(entry && server.get(entry[0]), { status: entry ? 200 : 404 });
    }
  };
  const tree = Tree.create({ window: win, document: documentRef,
    getActiveFilePathFromEditorStore: () => 'main.tex' });
  const snapshotRouter = Snapshot.create({ window: win, treeOperations: tree });
  t.mock.method(globalThis, 'fetch', async url => {
    assert.match(String(url), /\/(?:download\/zip|download\/project\/)/);
    await uploadPending;
    return new Response(makeZip(server, options.compression || 0), { headers: { 'content-type': 'application/zip' } });
  });
  const creator = Creator.create({ window: win, document: documentRef, treeOperations: tree, snapshotRouter, uploadHelpers: Uploader });
  return { win, documentRef, server, rows, tree, snapshotRouter, creator, clicks, submissions, clock,
    isCurrent: () => tree.getProjectId() === PROJECT, readCancellation: () => cancellation,
    posts: () => posts, deletions: () => deletions };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePng() {
  const chunk = (type, data) => {
    const name = Buffer.from(type), out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length); name.copy(out, 4); data.copy(out, 8);
    out.writeUInt32BE(crc32(Buffer.concat([name, data])), out.length - 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16); ihdr.writeUInt32BE(16, 4); ihdr[8] = 8; ihdr[9] = 6;
  const pixels = Buffer.alloc(16 * 65);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) pixels.set([x * 17, y * 17, 137, 255], y * 65 + 1 + x * 4);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

// Unlike the text-only storedZip helper, preserve raw PNG bytes and actual CRCs.
function makeZip(entries, method) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, bytes] of entries) {
    const fileName = Buffer.from(name), body = method ? deflateRawSync(bytes) : bytes;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc32(bytes), 14); header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(fileName.length, 26);
    local.push(header, fileName, body);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(method, 10); directory.writeUInt32LE(crc32(bytes), 16);
    directory.writeUInt32LE(body.length, 20); directory.writeUInt32LE(bytes.length, 24);
    directory.writeUInt16LE(fileName.length, 28); directory.writeUInt32LE(offset, 42);
    central.push(directory, fileName);
    offset += header.length + fileName.length + body.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.size, 8); end.writeUInt16LE(entries.size, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
