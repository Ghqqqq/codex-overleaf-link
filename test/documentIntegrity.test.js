'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const Files = require('../extension/src/shared/projectFiles');
const Stale = require('../extension/src/shared/staleGuard');
const Writeback = require('../extension/src/content/writebackController');
const Router = require('../extension/src/page/writebackRouter');
const Journal = require('../extension/src/page/writebackReceiptJournal');
const Editor = require('../extension/src/page/overleafEditor');
const Guard = require('../extension/src/page/writeGuard');
const Capture = require('../extension/src/page/trackedChangeCapture');
const Lifecycle = require('../extension/src/page/trackedChangesLifecycle');
const Undo = require('../extension/src/shared/undoOperations');
const Settlement = require('../extension/src/shared/writebackSettlement');
const Transcript = require('../extension/src/shared/agentTranscript');
const Completion = require('../extension/src/content/runCompletionMeta');
const { computeTextPatches } = require('../native-host/src/textPatch');
const PROJECT = 'document-integrity';
const Tree = require('../extension/src/page/treeOperations');
const OtText = require('../extension/src/shared/otText');
const idFor = path => require('node:crypto').createHash('sha256').update(path).digest('hex').slice(0, 24);
const evidence = (path, actualPath, text, projectId = PROJECT) => ({ version: 1, source: 'cm-ranges-v1',
  projectId, path, targetDocumentId: idFor(path), documentId: idFor(actualPath), contentSha256: OtText.hashText(text) });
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

function contentSnapshotCallbacks() {
  // Capture the real runtime callbacks at its composition boundary. The panel
  // and service controllers are external I/O; no runtime function is extracted.
  let callbacks;
  const stop = new Error('fixture composition complete');
  const window = {}, document = {}, chrome = { runtime: { id: 'fixture', getManifest: () => ({}) } };
  const stub = { create: () => ({}) };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/diagnosticsPanel'), 'utf8'), { window });
  const modules = new Proxy({ ProjectFiles: Files,
    DiagnosticsPanel: window.CodexOverleafDiagnosticsPanel,
    PageBridgeClient: { create: () => ({ start() {} }) },
    OtWarmMirror: { create(value) { callbacks = value; throw stop; } }
  }, { get: (target, key) => target[key] || stub });
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/contentRuntime'), 'utf8'),
    { window, document, chrome, crypto: {} });
  assert.throws(() => window.CodexOverleafContentRuntime.init({ modules }), error => error === stop);
  return callbacks;
}

function contentOverlayTransport(project, focusFiles = []) {
  const callbacks = contentSnapshotCallbacks();
  const sanitized = callbacks.sanitizeRunProjectSnapshot(project);
  const overlays = callbacks.buildSnapshotFileOverlays(sanitized, focusFiles);
  const params = require('../extension/src/content/runController').buildCodexRunParams({ currentProjectId: project.id,
    useExistingMirror: true, fileOverlays: overlays });
  return JSON.parse(JSON.stringify(params.fileOverlays));
}

// Only the external editor, file navigation and server snapshot are substituted.
// Production code owns patching, identity/freshness checks, readback and Undo.
function harness(t, initial, options = {}) {
  let active = Object.keys(initial)[0], selected = active, clock = 1000, reviewing = false;
  if (options.reportedPath) selected = options.reportedPath;
  const files = new Map(Object.entries(initial)), views = new Map(), writes = [];
  t.mock.method(Date, 'now', () => clock);
  for (const path of files.keys()) {
    const doc = { toString: () => files.get(path), get length() { return files.get(path).length; } };
    views.set(path, { state: { doc, values: [{ ranges: { docId: idFor(path), changes: structuredClone(options.changes?.[path] || []), comments: [] }, threads: {} }] },
      dispatch({ changes }) {
        let next = files.get(path);
        for (const change of (Array.isArray(changes) ? changes : [changes]).slice().sort((a, b) => b.from - a.from))
          next = next.slice(0, change.from) + change.insert + next.slice(change.to);
        files.set(path, options.corruptWrite ? next + 'unexpected' : next);
        writes.push(path);
        options.afterDispatch?.(api);
      }
    });
  }
  const win = { _ide: { project: { _id: PROJECT, rootFolder: projectTree([...files.keys()]) } },
    location: { pathname: '/project/' + PROJECT }, document: { querySelector: selector => selector === 'meta[name="ol-csrfToken"]' ? { getAttribute: () => 'fixture-csrf' } : null },
    AbortController, setTimeout, clearTimeout,
    CodexOverleafProjectFiles: Files, CodexOverleafStaleGuard: Stale, CodexOverleafWriteGuard: Guard,
    CodexOverleafTrackedChangeCapture: Capture, CodexOverleafTrackedChangesLifecycle: Lifecycle };
  win.fetch = async (_url, init) => {
    const ids = new Set(JSON.parse(init.body).change_ids);
    const ledger = views.get(active).state.values[0].ranges;
    ledger.changes = ledger.changes.filter(change => !ids.has(change.id));
    return { ok: true };
  };
  const identity = Tree.create({ window: win, document: { querySelectorAll: () => [] },
    normalizePath: Files.normalizeSafeProjectPath, getCodeMirrorEditorView: () => views.get(active) });
  const capture = Capture.create({ getCodeMirrorEditorView: () => views.get(active),
    getTrackedChangeDocumentId: idFor, getActiveFilePath: () => active });
  const adapter = Editor.create({ getCodeMirrorEditorView: () => views.get(active),
    getCodeMirrorDocText: view => view.state.doc.toString(), getCodeMirrorDocLength: view => view.state.doc.length,
    normalizeTextPatches: patches => ({ ok: true, patches: Writeback.normalizeTextPatches(patches) }) });
  const router = Router.create({ ...adapter, window: win,
    captureEditorDocument: identity.captureEditorDocument, resolveTargetDocument: identity.resolveTargetDocument,
    getCodeMirrorEditorView: () => views.get(active), getTrackedChangeDocumentId: idFor,
    getActiveEditorIdentity: () => ({ type: 'codemirror-view', view: views.get(active), state: views.get(active).state, doc: views.get(active).state.doc }),
    activeEditorIdentityChanged: previous => previous?.view !== views.get(active)
      || previous.state !== views.get(active).state || previous.doc !== views.get(active).state.doc,
    normalizeSafeProjectPath: Files.normalizeSafeProjectPath,
    readWriteCancellationSequence: options.readWriteCancellationSequence,
    writebackOpenSettleMs: options.settleMs ?? 0, delay: async ms => { clock += ms; return options.onDelay?.(api, ms); },
    compileBridge: { markSourceEdited() {} },
    getReviewingState: () => { options.onReviewState?.(api); return { reviewing: { ok: reviewing } }; },
    isReviewingConfirmedForWrite: state => state.reviewing.ok,
    isEditingConfirmedForNoTraceUndo: state => !state.reviewing.ok,
    ensureEditing: async () => { reviewing = false; return { ok: true }; },
    ensureReviewing: options.ensureReviewing || (async () => { reviewing = true; return { ok: true }; }),
    setReviewingEnabled: async enabled => { reviewing = enabled; return { ok: true, enabled }; },
    collectElements: () => [], isInsideCodexPanel: () => false,
    waitForSaveState: async () => ({ ok: true, state: 'verified_saved' }),
    treeOperations: {
      getProjectId: identity.getProjectId, getActiveFilePath: () => selected, contentSignature: identity.contentSignature,
      projectPathExists: path => files.has(path),
      async openFileByPath(path, openOptions) {
        selected = path;
        if (!options.stuckEditor) active = path;
        return options.onOpen?.(api, path, openOptions) ?? { ok: true, method: 'dom-click' };
      },
      async waitForActiveEditorText(path) { return { ok: true, path, text: files.get(active) }; }
    }
  });
  const snapshot = () => ({ id: PROJECT, capabilities: { fullProjectSnapshot: true, method: 'overleaf-zip', skipped: [] },
    files: [...files].map(([path, content]) => ({ path, content, source: 'overleaf-zip' })) });
  const api = { router, files, writes, win, views, identity, snapshot,
    setActive: path => { active = selected = path; },
    select: path => { selected = path; },
    advance: ms => { clock += ms; },
    refs: () => capture.prepareTrackedChangeCapture(active).refs,
    apply(baseFiles, operations, extra = {}) {
      return router.applyOperations({ runProjectId: PROJECT, requireEditing: true, baseFiles, operations, ...extra });
    }
  };
  return api;
}

function writeOutcome(operations, applyResult) {
  const outcome = applyResult.skipped.length ? 'partial_sync' : 'synced';
  const status = applyResult.skipped.length ? 'failed' : 'completed';
  const conclusionSource = { origin: 'product', key: 'writeback', outcome, prefixLength: 0 };
  const report = Transcript.buildHumanCompletionReport({ mode: 'auto', status,
    includeWriteResult: true, operations, applyResults: [applyResult], conclusionSource,
    conclusion: Transcript.projectProductConclusion({ origin: 'product', key: outcome }, 'en') });
  return Completion.projectFinishedRun({ mode: 'auto', status,
    settlement: Settlement.settle({ operations, applyResult }).facts,
    events: [{ kind: 'report', status: report.status, detail: report.text, detailStructured: report.structured }]
  }, 'en', { projectRunSettlement: Settlement.projectRunSettlement });
}

test('edits outside a Native insertion rebase without corruption and Undo preserves the concurrent text', async t => {
  const base = '\\documentclass{article}\n\\begin{document}\nBody text.\n\\bibliography{sample}\n\\end{document}\n';
  const intended = base.replace('\\end{document}', '% acceptance-probe\n\\end{document}');
  const prefix = '% manual-edit\n';
  assert.equal(prefix.length, 14);
  for (const side of ['before', 'after']) {
    const current = side === 'before' ? prefix + base : base + prefix;
    const expected = side === 'before' ? prefix + intended : intended + prefix;
    const h = harness(t, { 'main.tex': base });
    const snapshot = h.snapshot();
    const changes = [{ type: 'write', path: 'main.tex', previousContent: base, content: intended,
      patches: computeTextPatches(base, intended) }];
    const operations = Writeback.buildSyncApplyOperations(changes, snapshot);
    h.files.set('main.tex', current); // The user edits after the model's snapshot.
    const result = await h.apply(snapshot.files, operations);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(h.files.get('main.tex'), expected);
    assert.equal(result.applied[0].result.verifiedContent, expected);
    assert.equal(result.applied[0].result.appliedPatches[0].from,
      operations[0].patches[0].from + (side === 'before' ? prefix.length : 0));
    assert.deepEqual(h.writes, ['main.tex']);
    assert.equal(writeOutcome(operations, result), null, 'successful writes use the ordinary completed card');
    const checkpoint = JSON.parse(JSON.stringify(Undo.buildUndoCheckpoint(snapshot,
      result.applied.map(({ operation, result }) => Settlement.attachVerifiedContentToOperation(operation, result)))));
    assert.equal((await h.apply(checkpoint.undoBaseFiles, checkpoint.undoOperations, { reviewingPolicy: 'no-trace-undo' })).ok, true);
    assert.equal(h.files.get('main.tex'), current);
  }
});

test('a legacy half-surrogate patch cannot combine with a collaborator’s character', async context => {
  const path = 'main.tex', base = 'Equation:\n𝔸', current = 'Equation:\n🔸';
  const editor = harness(context, { [path]: current });
  const files = [{ path, content: base }];
  const operations = Writeback.buildSyncApplyOperations([{ type: 'write', path, previousContent: base, content: 'Equation:\n𝔹',
    patches: [{ from: 11, to: 12, expected: '\udd38', insert: '\udd39' }] }], { files });
  const result = await editor.apply(files, operations);
  assert.equal(editor.files.get(path), current);
  assert.deepEqual(editor.writes, []);
  assert.equal(result.skipped[0].result.failure.code, 'stale_source_changed');
});

test('surrogate pairs bound the changed envelope and cannot be split elsewhere during rebase', () => {
  const path = 'main.tex', base = '𝔸x';
  const lookup = Stale.buildBaseFileLookup([{ path, content: base }]);
  for (const [current, from, to] of [['𝔹x', 0, 0], ['🔸x', 2, 2], ['𝔸y', 0, 1], ['y𝔸x', 1, 2]]) {
    const operation = { type: 'edit', path, patches: [{ from, to, expected: base.slice(from, to), insert: '!' }] };
    assert.equal(Stale.checkOperationFreshness(operation, current, lookup).code, 'stale_snapshot');
  }
});

test('a distinct whole-character edit rebases across CRLF without splitting the dispatched surrogate pair', async context => {
  const path = 'main.tex', base = 'Equation:\r\n𝔸 𝔹', current = 'Equation:\n🔸 𝔹';
  const editor = harness(context, { [path]: current });
  const result = await editor.apply([{ path, content: base }], [{ type: 'edit', path,
    patches: [{ from: base.length - 2, to: base.length, expected: '𝔹', insert: '𝔺' }] }]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(editor.files.get(path), 'Equation:\n🔸 𝔺');
  assert.deepEqual(result.applied[0].result.appliedPatches,
    [{ from: current.length - 2, to: current.length, expected: '𝔹', insert: '𝔺' }]);
});

test('an identical collaborator edit is synced without writing, capturing Track or claiming Undo', async context => {
  const path = 'main.tex', sentence = 'Repeated sentence.', twice = sentence + ' ' + sentence;
  const lifecycle = Lifecycle.create;
  context.mock.method(Lifecycle, 'create', deps => ({ ...lifecycle(deps),
    prepareTrackedChangeCapture() { assert.fail('must not capture an existing change'); },
    captureTrackedWrite() { assert.fail('must not claim an existing change'); } }));
  for (const [base, intended] of [[sentence, twice], [twice, sentence],
    ['word\r\nkeep\r\nword\r\n', 'words\r\nkeep\r\nwords\r\n'], ['', sentence], [sentence, '']]) {
    const current = intended.replace(/\r\n/g, '\n');
    const editor = harness(context, { [path]: current });
    const project = { files: [{ path, content: base }] };
    const operations = Writeback.buildSyncApplyOperations([{ type: 'write', path,
      patches: computeTextPatches(base, intended) }], project);
    const applied = await editor.apply(project.files, operations, { requireReviewing: true, requireEditing: false });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.deepEqual(editor.writes, []);
    assert.equal(editor.files.get(path), current);
    assert.deepEqual(applied.trackedChangeCaptures, []);
    assert.deepEqual(applied.trackedChanges, []);
    const entry = applied.applied[0];
    assert.equal(entry.result.alreadyPresent, true);
    assert.equal(entry.result.changedDocument, false);
    assert.equal(entry.result.verifiedContent, current);
    assert.equal(entry.result.appliedPatches, undefined);
    const checkpoint = Undo.buildUndoCheckpoint(project, applied.applied.map(item =>
      Settlement.attachVerifiedContentToOperation(item.operation, item.result)).filter(Boolean));
    assert.deepEqual(checkpoint.undoOperations, []);
    assert.deepEqual(checkpoint.appliedOperations, []);
    const facts = Settlement.settle({ operations, applyResult: applied }).facts;
    assert.equal(facts.documentEffect, 'unchanged');
    assert.equal(facts.evidence.applied, 'complete');
    assert.equal(facts.evidence.readBack, 'exact');
    assert.equal(facts.evidence.settled, 'complete');
    assert.equal(facts.recoveryAvailability.legacyBaseline, false);
    assert.equal(Settlement.projectRunSettlement({ ...checkpoint, settlement: facts }).canUndo, false);
    assert.equal(writeOutcome(operations, applied), null);
  }
});

test('clearing a file cannot be confirmed by a missing editor or an empty comment textarea', async context => {
  const path = 'main.tex', base = 'word';
  let clock = 1000, selected = 'old.tex', surface = { tagName: 'TEXTAREA', value: 'old' };
  context.mock.method(Date, 'now', () => clock);
  const adapter = Editor.create({ findEditorTextArea: () => surface });
  const router = Router.create({ ...adapter, window: { CodexOverleafWriteGuard: Guard, CodexOverleafStaleGuard: Stale },
    treeOperations: { getProjectId: () => PROJECT, getActiveFilePath: () => selected,
      async openFileByPath() { selected = path; if (surface?.value === 'old') surface = null; return { ok: true }; } },
    captureEditorDocument: () => ({ ok: false, identityState: 'unavailable', reason: 'identity_unavailable' }),
    getActiveEditorIdentity: () => surface ? { type: 'textarea', node: surface } : null,
    activeEditorIdentityChanged: previous => previous?.node !== surface,
    delay: async ms => { clock += ms; }, writebackOpenSettleMs: 0,
    ensureEditing: async () => ({ ok: true }), isEditingConfirmedForNoTraceUndo: () => true,
    replaceActiveEditorPatches() { return { ok: false, changedDocument: false, code: 'editor_unavailable' }; } });
  const clear = () => router.applyOperations({ runProjectId: PROJECT, requireEditing: true, baseFiles: [{ path, content: base }],
    operations: [{ type: 'edit', path, patches: computeTextPatches(base, '') }] });
  const missing = await clear();
  assert.equal(adapter.detectEditor().ok, false);
  assert.equal(missing.applied.length, 0);
  assert.equal(missing.skipped[0].result.failure.changedDocument, false);
  surface = { tagName: 'TEXTAREA', value: '', isConnected: true };
  assert.equal((await clear()).applied.length, 0);
  const editor = harness(context, { [path]: '' });
  assert.equal((await editor.apply([{ path, content: base }], [{ type: 'edit', path,
    patches: computeTextPatches(base, '') }])).applied[0].result.alreadyPresent, true);
});

test('Undo keeps an already-present pre-image before a same-file whole-document write', async context => {
  const path = 'main.tex', project = { files: [{ path, content: 'word' }] };
  const editor = harness(context, { [path]: 'words' });
  const result = await editor.apply(project.files, [{ type: 'edit', path, patches: computeTextPatches('word', 'words') },
    { type: 'edit', path, replaceAll: 'words!' }]);
  assert.equal(result.ok, true);
  assert.deepEqual(editor.writes, [path]);
  const receipts = result.applied.map(entry => Settlement.attachVerifiedContentToOperation(entry.operation, entry.result)).filter(Boolean);
  const checkpoint = Undo.buildUndoCheckpoint(project, receipts);
  assert.equal(checkpoint.appliedOperations.length, 1);
  assert.equal(checkpoint.undoOperations.length, 1);
  assert.equal(checkpoint.undoOperations[0].replaceAll, 'words');
  checkpoint.undoExpectedFiles = Undo.selectExpectedFilesForTrackedUndo(project, receipts);
  assert.deepEqual(checkpoint.undoExpectedFiles, [{ path, content: 'words' }]);
  const undo = Undo.buildSnapshotRestoreUndo(JSON.parse(JSON.stringify(checkpoint)));
  assert.equal((await editor.apply(checkpoint.undoBaseFiles, undo.operations, { reviewingPolicy: 'no-trace-undo' })).ok, true);
  assert.equal(editor.files.get(path), 'words');
});

test('intentional line-ending conversions dispatch when the raw editor still matches the source', async context => {
  const path = 'run.sh';
  for (const [base, intended] of [['one\ntwo\n', 'one\r\ntwo\r\n'], ['one\r\ntwo\r\n', 'one\ntwo\n'],
    ['one\r\ntwo\n', 'one\ntwo\r\n']]) {
    const editor = harness(context, { [path]: base });
    const apply = () => editor.apply([{ path, content: base }], [{ type: 'edit', path, patches: computeTextPatches(base, intended) }]);
    assert.equal((await apply()).ok, true);
    assert.deepEqual(editor.writes, [path]);
    assert.equal(editor.files.get(path), intended);
    assert.equal((await apply()).applied[0].result.alreadyPresent, true);
    assert.deepEqual(editor.writes, [path]);
  }
});

test('a mapped CRLF conversion that changes no editor bytes has no dispatch or inverse', async context => {
  const path = 'main.tex', base = 'one\r\ntwo\r\n', current = 'one\ntwo\n';
  const project = { files: [{ path, content: base }] }, editor = harness(context, { [path]: current });
  const result = await editor.apply(project.files, [{ type: 'edit', path, patches: computeTextPatches(base, 'one\ntwo\r\n') }]);
  assert.deepEqual(editor.writes, []);
  assert.equal(result.applied[0].result.alreadyPresent, true);
  const receipts = result.applied.map(item => Settlement.attachVerifiedContentToOperation(item.operation, item.result));
  assert.deepEqual(Undo.buildUndoCheckpoint(project, receipts).undoOperations, []);
});

test('Retry refuses a changed base even when a distant edit would allow a forward rebase', async context => {
  const path = 'main.tex', sentence = 'Repeated sentence.\n', end = '\\end{document}\n';
  const base = 'Title v1\n' + sentence.repeat(2) + end, intended = 'Title v1\n' + sentence + end;
  for (const current of [base.replace('v1', 'v2'), intended.replace('v1', 'v2'),
    base.replaceAll('\n', '\r\n'), intended.replaceAll('\n', '\r\n')]) {
    const editor = harness(context, { [path]: current });
    const result = await editor.apply([{ path, content: base }], [{ type: 'edit', path, patches: computeTextPatches(base, intended) }],
      { retryCreates: true });
    assert.deepEqual(editor.writes, []);
    assert.equal(result.skipped[0].result.failure.code, 'stale_source_changed');
    assert.equal(result.skipped[0].result.failure.evidence.writeStarted, false);
    assert.equal(result.skipped[0].result.reasonKey, 'retrySourceChanged');
  }
  const editor = harness(context, { [path]: intended });
  const result = await editor.apply([{ path, content: base }], [{ type: 'edit', path, replaceAll: intended }], { retryCreates: true });
  assert.equal(result.applied[0].result.alreadyPresent, true);
  assert.deepEqual(editor.writes, []);
});

test('a duplicated retry remains confirmation-only across other files even if its first change is reverted', async context => {
  const path = 'main.tex', other = 'other.tex';
  const editor = harness(context, { [path]: 'word', [other]: 'old' }, {
    onOpen({ files, writes }) { if (writes.length === 1) files.set(path, 'word'); }
  });
  const edit = { type: 'edit', path, patches: computeTextPatches('word', 'words') };
  const result = await editor.apply(editor.snapshot().files, [edit,
    { type: 'edit', path: other, patches: computeTextPatches('old', 'new') }, edit], { retryCreates: true });
  assert.deepEqual(editor.writes, [path, other]);
  assert.equal(editor.files.get(path), 'word');
  assert.equal(result.skipped[0].result.failure.code, 'stale_source_changed');
  assert.equal(result.skipped[0].result.failure.evidence.writeStarted, false);
});

test('a distant title change cannot hide a repeated insertion or deletion at a rebased position', async context => {
  const path = 'main.tex';
  for (const newline of ['\n', '\r\n']) {
    const source = text => text.replace(/\n/g, newline);
    for (const [prefix, expected, insert, suffix, current] of [
      ['Title v1\nBody.\n', '', 'New paragraph.\n', '\\end{document}\n', 'Title v2\nBody.\nNew paragraph.\n\\end{document}\n'],
      ['Title v1\ndup\ndup\n', 'dup\n', '', '', 'Title v2\ndup\ndup\n'],
      ['Title v1\nBody.\n', 'word', 'words', '\n', 'Title v2\nBody.\nwords\n'],
      ['Title v1\ndup\n', 'dup\n', '', '\\end{document}\n', 'Title v2\ndup\n\\end{document}\n'],
      ['', 'word', 'words', 's\nTitle v1', 'wordss\nTitle v2'],
      ['', 'dup\n', '', 'dup\nTitle v1', 'dup\ndup\ndup\nTitle v2']
    ]) {
      const base = source(prefix + expected + suffix), from = source(prefix).length;
      const patch = { from, to: from + source(expected).length, expected: source(expected), insert: source(insert) };
      const editor = harness(context, { [path]: current });
      const result = await editor.apply([{ path, content: base }], [{ type: 'edit', path, patches: [patch] }]);
      assert.deepEqual(editor.writes, []);
      assert.equal(result.skipped[0].result.failure.code, 'stale_source_changed');
      assert.equal(result.skipped[0].result.failure.evidence.writeStarted, false);
    }
  }
  for (const [current, insert] of [['Title v2\nBody.\n', 'New paragraph.\n'], ['Title v1\nBody.\n', 'Body.\n']]) {
    const base = 'Title v1\nBody.\n', editor = harness(context, { [path]: current });
    const result = await editor.apply([{ path, content: base }], [{ type: 'edit', path,
      patches: [{ from: base.length, to: base.length, expected: '', insert }] }]);
    assert.equal(result.ok, true);
    assert.equal(editor.files.get(path), current + insert);
  }
});

test('initial rebase refuses shared replacement lines, periodic rows and partial wrap edits', async context => {
  const path = 'main.tex';
  for (const [base, intended, current] of [
    ['Equation:\r\n𝔸 𝔸', 'Equation:\r\n𝔸 𝔹', 'Equation:\n🔸 𝔸'],
    ['We use Adam.\nSeeds: 5.\n', 'We use Adam.\nWe set lr=1e-3.\nWe average over five random seeds.\n',
      'We use AdamW.\nWe set lr=1e-3.\nSeeds: 5.\n'],
    ['Title v1\nDup.\nDup.\nOld.\n', 'Title v1\nDup.\nNew.\n', 'Title v2\nDup.\nOld.\n'],
    ['Title v1\nrow\nrow\nend\n', 'Title v1\nhdr\nrow\nrow\nend\n', 'Title v2\nhdr\nrow\nrow\nrow\nend\n'],
    ['Title v1\nB\nC\n', 'Title v1\nA\nB\nD\nC\n', 'Title v2\nA\nB\nD\nB\nC\n']
  ]) {
    const editor = harness(context, { [path]: current });
    const result = await editor.apply([{ path, content: base }], [{ type: 'edit', path, patches: computeTextPatches(base, intended) }]);
    assert.deepEqual(editor.writes, [], base);
    assert.equal(result.skipped[0].result.failure.code, 'stale_source_changed');
    assert.equal(result.skipped[0].result.failure.evidence.writeStarted, false);
  }
});

test('initial writeback never applies a successor in the coordinates of a refused edit', async context => {
  const path = 'main.tex';
  const insert = (from, text) => ({ patches: [{ from, to: from, expected: '', insert: text }] });
  const titles = 'Title v1\nBody.\nTitle v2\nLong enough footer.\n', changed = titles.replace('v1', 'v2');
  const base = 'Header\nB\nC\nD\n', source = base.replace('D', 'Done');
  for (const [name, content, current, expected, edits] of [
    ['ambiguous title', titles, changed, changed, [insert(23, ' extra'), insert(30, 'Note.\n')]],
    ['stale replacement after rebase', base, base.replace('Header', 'Header!'), source.replace('Header', 'Header!'),
      [{ patches: computeTextPatches(base, source) }, { replaceAll: source.replace('C', 'New\nC') }, insert(13, 'Z\n')]]
  ]) await context.test(name, async scenario => {
    const editor = harness(scenario, { [path]: current });
    const operations = edits.map((edit, sequence) => ({ type: 'edit', path, sequence, ...edit }));
    const result = await editor.apply([{ path, content }], operations);
    assert.equal(result.skipped[0].result.failure.code, 'stale_source_changed');
    assert.equal(editor.files.get(path), expected);
    assert.deepEqual(editor.writes, expected === current ? [] : [path]);
    const { failure } = result.skipped[1].result;
    assert.equal(failure.code, 'prior_edit_failed');
    assert.equal(failure.changedDocument, false);
    assert.equal(failure.evidence.writeStarted, false);
    assert.equal(failure.evidence.predecessorCode, 'stale_source_changed');
  });
});

test('initial rebase checks complete lines even when Native or the guard trims shared characters', async context => {
  const path = 'main.tex';
  for (const [base, intended, current] of [
    ['Title v1\nDup.\nDup.\nOld.\n', 'Title v1\nDup.\nDifferent.\n', 'Title v2\nDup.\nOld.\n'],
    ...['five', '5'].map(count => [`We use Adam.\nWe use ${count} seeds.\n`,
      `We use Adam.\nWe set lr=1e-3.\nWe average over ${count} random seeds.\n`,
      `We use AdamW.\nWe set lr=1e-3.\nWe use ${count} seeds.\n`])
  ]) await context.test(base.trim().split('\n').at(-1), async scenario => {
    const editor = harness(scenario, { [path]: current });
    const result = await editor.apply([{ path, content: base }], [{ type: 'edit', path, patches: computeTextPatches(base, intended) }]);
    assert.deepEqual(editor.writes, []);
    assert.equal(editor.files.get(path), current);
    assert.equal(result.skipped[0].result.failure.code, 'stale_source_changed');
  });
});

test('an unchanged character padding a distant title edit does not block a math insertion', async context => {
  const path = 'main.tex', base = 'Title v1\n' + 'Unrelated line.\n'.repeat(10) + '$x$\n';
  const current = base.replace('v1', 'v2'), intended = base.replace('$x$', '$vx$');
  const editor = harness(context, { [path]: current });
  const result = await editor.apply([{ path, content: base }], [{ type: 'edit', path, patches: computeTextPatches(base, intended) }]);
  assert.equal(result.ok, true);
  assert.equal(editor.files.get(path), intended.replace('v1', 'v2'));
});

test('initial rebase preserves legitimate blank-line runs after an unrelated title edit', async context => {
  const path = 'main.tex';
  for (const [before, after] of [[2, 3], [3, 2]]) {
    const base = 'Title v1\nBody.' + '\n'.repeat(before) + 'End.\n';
    const intended = 'Title v1\nBody.' + '\n'.repeat(after) + 'End.\n';
    const editor = harness(context, { [path]: base.replace('v1', 'v2') });
    const result = await editor.apply([{ path, content: base }], [{ type: 'edit', path, patches: computeTextPatches(base, intended) }]);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(editor.files.get(path), intended.replace('v1', 'v2'));
  }
});

test('forward replacements need a gap from both envelope edges, including mapped CRLF offsets', async context => {
  const path = 'main.tex';
  for (const newline of ['\n', '\r\n']) {
    const base = 'head' + newline + 'left OLD right';
    const operation = { type: 'edit', path, patches: computeTextPatches(base, base.replace('OLD', 'NEW')) };
    for (const [line, allowed] of [['left !OLD right', false], ['left OLD! right', false],
      ['left! OLD right', true], ['left OLD !right', true]]) {
      const current = 'head\n' + line;
      const editor = harness(context, { [path]: current });
      const result = await editor.apply([{ path, content: base }], [operation]);
      assert.equal(result.ok, allowed, JSON.stringify(result));
      assert.equal(editor.files.get(path), allowed ? current.replace('OLD', 'NEW') : current);
      assert.deepEqual(editor.writes, allowed ? [path] : []);
      if (!allowed) {
        const failure = result.skipped[0].result.failure;
        assert.equal(failure.code, 'stale_source_changed');
        assert.equal(failure.evidence.writeStarted, false);
      }
    }
  }
});

test('an adjacent stored inverse retains its no-trace Undo mapping across CRLF', async context => {
  const path = 'main.tex', base = 'Equation:\r\n𝔸𝔹', current = 'Equation:\n🔸𝔹';
  const editor = harness(context, { [path]: current });
  const result = await editor.apply([{ path, content: base }], [{ type: 'edit', path,
    patches: [{ from: base.length - 2, to: base.length, expected: '𝔹', insert: '𝔸' }] }], { reviewingPolicy: 'no-trace-undo' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(editor.files.get(path), 'Equation:\n🔸𝔸');
});

test('literal whitespace in project paths keeps repeated-text edits on their own baseline', async context => {
  const path = 'a b.tex', sibling = 'a  b.tex';
  const base = 'Source OLD notes\nClient OLD notes\n', other = 'Client OLD notes\n';
  const editor = harness(context, { [path]: base, [sibling]: other });
  const snapshot = editor.snapshot();
  const operation = { type: 'edit', path, patches: [{ from: 7, to: 10, expected: 'OLD', insert: 'NEW' }] };
  for (const prefix of ['', 'manual\n']) {
    editor.files.set(path, prefix + base);
    const result = await editor.apply(snapshot.files, [operation]);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(editor.files.get(path), prefix + 'Source NEW notes\nClient OLD notes\n');
    assert.equal(editor.files.get(sibling), other);
  }
  const lookup = Stale.buildBaseFileLookup(snapshot.files);
  assert.equal(lookup.get(path), base);
  assert.equal(lookup.get(sibling), other);
  Stale.removeExpectedFile(lookup, path);
  assert.equal(Stale.checkOperationFreshness(operation, other, lookup).code, 'missing_base_file');
  assert.equal(Stale.prepareOperationPatches(operation, other, lookup).code, 'missing_base_file');
  assert.equal(lookup.get(sibling), other);
});

test('overlapping ranges, insertion boundaries and a spanning envelope block the entire file edit', async t => {
  const base = 'head\ntarget\nend\n', from = base.indexOf('target');
  const replace = { from, to: from + 6, expected: 'target', insert: 'replacement' };
  const current = base.replace('target', 'taXget');
  const cases = [
    { current, patches: [replace] },
    { current: '% before\n' + base + '% after\n', patches: [replace] },
    { current, patches: [{ from: 1, to: 1, expected: '', insert: 'safe' }, replace] },
    ...[from + 2, from + 3].map(offset => ({ current,
      patches: [{ from: offset, to: offset, expected: '', insert: 'probe' }] })),
    { current: base.slice(0, from) + 'manual' + base.slice(from),
      patches: [{ from, to: from, expected: '', insert: 'probe' }] }
  ];
  for (const spec of cases) {
    const h = harness(t, { 'main.tex': spec.current });
    const operations = [{ type: 'edit', path: 'main.tex', patches: spec.patches }];
    const result = await h.apply([{ path: 'main.tex', content: base }], operations);
    assert.equal(result.ok, false);
    assert.equal(result.skipped[0].result.failure.code, 'stale_source_changed');
    assert.equal(result.skipped[0].result.failure.changedDocument, false);
    assert.equal(h.files.get('main.tex'), spec.current);
    assert.deepEqual(h.writes, []);
    assert.equal(writeOutcome(operations, result).kind, 'not-written');
  }
});

test('whole-file replacement and find/replace still require a fresh full source', async t => {
  const base = 'target\n', current = '% manual\n' + base;
  for (const fields of [{ replaceAll: 'replacement\n' }, { find: 'target', replace: 'replacement' }]) {
    const h = harness(t, { 'main.tex': current });
    const result = await h.apply([{ path: 'main.tex', content: base }], [{ type: 'edit', path: 'main.tex', ...fields }]);
    assert.equal(result.skipped[0].result.failure.code, 'stale_source_changed');
    assert.equal(h.files.get('main.tex'), current);
    assert.deepEqual(h.writes, []);
  }
});

test('combined inverses map across edits between successful entries or visibly withhold the unsafe file', async t => {
  for (const overlap of [false, true]) {
    const base = 'header\nrepeat\nrepeat\nend\n', first = base.slice(0, 7) + base.slice(13);
    const concurrentAt = overlap ? 7 : 0, concurrent = 'manual\n';
    const insertManual = text => text.slice(0, concurrentAt) + concurrent + text.slice(concurrentAt);
    const h = harness(t, { 'main.tex': base, 'safe.tex': 'original\n' }), snapshot = h.snapshot();
    const operations = Writeback.buildSyncApplyOperations([
      { type: 'write', path: 'main.tex', previousContent: base, content: first,
        patches: [{ from: 7, to: 13, expected: 'repeat', insert: '' }] },
      { type: 'write', path: 'main.tex', previousContent: first, content: first.replace('end', 'END') },
      { type: 'write', path: 'safe.tex', previousContent: 'original\n', content: 'updated\n' }
    ], snapshot);
    let writes = 0;
    const result = await h.apply(snapshot.files, operations, { onOperationResult: ({ result }) => {
      if (result.ok && ++writes === 1) h.files.set('main.tex', insertManual(first));
    } });
    assert.equal(result.applied.length, 3, JSON.stringify(result));
    assert.equal(h.files.get('main.tex'), insertManual(first).replace('end', 'END'));
    const checkpoint = Undo.buildUndoCheckpoint(snapshot,
      result.applied.map(({ operation, result }) => Settlement.attachVerifiedContentToOperation(operation, result)));
    const run = { id: 'r', mode: 'auto', status: 'completed', ...JSON.parse(JSON.stringify(checkpoint)),
      undoExpectedFiles: Undo.selectExpectedFilesForTrackedUndo(snapshot, checkpoint.appliedOperations, [], snapshot.files) };
    assert.equal(Settlement.projectRunSettlement(run).canUndo, true, 'safe sibling remains undoable');
    if (overlap) {
      assert.deepEqual(Undo.getUndoUnavailableFiles(run), [{ path: 'main.tex', code: 'stale_source_changed' }]);
      assert.deepEqual(run.undoExpectedFiles, [{ path: 'safe.tex', content: 'original\n' }]);
    } else {
      assert.deepEqual(Undo.getUndoUnavailableFiles(run), []);
      assert.equal(run.undoExpectedFiles.find(file => file.path === 'main.tex').content, insertManual(base));
    }
    const beforeUndo = h.files.get('main.tex'), writesBeforeUndo = h.writes.length;
    const restore = Undo.buildSnapshotRestoreUndo(Undo.prepareRunUndo(run));
    if (!overlap) {
      const checkpointBefore = JSON.stringify(run);
      const target = restore.operations.filter(operation => operation.path === 'main.tex');
      h.files.set('main.tex', 'later change\n' + beforeUndo);
      const stale = await h.apply(run.undoBaseFiles, target, { reviewingPolicy: 'no-trace-undo' });
      assert.equal(stale.skipped[0].result.failure.code, 'stale_source_changed');
      assert.equal(h.writes.length, writesBeforeUndo, 'Undo must still check the current full checkpoint');
      assert.equal(JSON.stringify(run), checkpointBefore, 'failed admission retains recovery evidence');
      h.files.set('main.tex', beforeUndo);
    }
    const undone = await h.apply(run.undoBaseFiles, restore.operations, { reviewingPolicy: 'no-trace-undo' });
    assert.equal(undone.ok, true, JSON.stringify(undone));
    assert.equal(h.files.get('main.tex'), overlap ? beforeUndo : insertManual(base));
    assert.equal(h.files.get('safe.tex'), 'original\n');
    if (overlap) {
      assert.deepEqual(h.writes.slice(writesBeforeUndo), ['safe.tex']);
      const progressed = Undo.advanceUndoCheckpoint(run, undone, file =>
        undone.applied.some(entry => entry.operation.path === file.path && entry.result.verifiedContent === file.content));
      const settled = Settlement.applySettlementTransition(progressed, Settlement.settleLegacyUndo({
        run: progressed, status: 'applied', result: undone }));
      assert.equal(settled.undoStatus, 'partial');
      assert.equal(Settlement.projectRunSettlement(settled).canUndo, false);
      const I18n = require('../extension/src/shared/i18n');
      const meta = Completion.projectCompletionMeta([{ key: 'writeResult', value: 'wrote 3 items, skipped 0 items' }], settled,
        { tx: en => en, tr: key => I18n.t('en', key), isTrackedChangeLifecycleRun: () => false,
          projectRunSettlement: Settlement.projectRunSettlement });
      assert.ok(meta.some(row => row.undoUnavailable && row.value.includes('main.tex')));
      assert.equal(meta[0].value, 'wrote 3 items, skipped 0 items', 'recovery must not rewrite write evidence');
      assert.equal(Completion.summarizeCompletionMeta(meta, settled, { tx: en => en }).open, true);
      const retry = Undo.buildSnapshotRestoreUndo(Undo.prepareRunUndo(settled));
      assert.deepEqual(retry.operations, []);
      const count = h.writes.length;
      await h.apply(settled.undoBaseFiles, retry.operations, { reviewingPolicy: 'no-trace-undo' });
      assert.equal(h.writes.length, count, 'withheld Undo cannot dispatch a shifted inverse');
    }
  }
});

test('two-file Track write reserves time for a slow switch and replies inside the real client budget', async t => {
  const Contract = require('../extension/src/shared/pageRpcContract');
  const Client = require('../extension/src/content/pageBridgeClient');
  const initial = { 'main.tex': 'body', 'ref.bib': 'refs' };
  let whileSwitching;
  const editor = harness(t, initial, { onOpen(api, path) {
    if (path === 'ref.bib') {
      whileSwitching = journal.get({ requestId: 'track-batch', runProjectId: PROJECT });
      api.advance(23000);
    }
  } });
  const journal = Journal.create({ getProjectId: editor.identity.getProjectId, applyOperations: editor.router.applyOperations });
  let listener, timeout, deadline;
  const window = {
    location: { origin: 'https://www.overleaf.com' },
    addEventListener(_name, fn) { listener = fn; }, removeEventListener() {},
    setTimeout(fn, ms) { timeout = fn; deadline = Date.now() + ms; return 1; }, clearTimeout() {},
    async postMessage({ id, params }) {
      const result = await journal.apply({ ...params, writebackRequestId: id });
      if (Date.now() >= deadline) return timeout();
      listener({ source: window, origin: window.location.origin, data: { id, result, source: 'codex-overleaf/page',
        pageBridgeRevision: Contract.REVISION, pageBridgeVersion: 'fixture' } });
    }
  };
  const client = Client.create({ window, contract: Contract, compatibility: { BUILD_TARGET_VERSION: 'fixture' },
    crypto: { randomUUID: () => 'track-batch' } });
  const project = editor.snapshot();
  const operations = Writeback.buildSyncApplyOperations(project.files.map(({ path, content }) => ({
    type: 'write', path, previousContent: content, content: content + '!'
  })), project);
  const result = await client.send('applyOperations', { runProjectId: PROJECT, requireReviewing: true,
    operations, baseFiles: project.files });
  assert.equal(result.ok, true, result.code);
  assert.equal(whileSwitching.result.applied.length, 1, 'the first final entry replaces its provisional result');
  assert.equal(whileSwitching.result.trackedChangeCaptures.length, 1);
  assert.equal(whileSwitching.result.trackedChangeCaptures[0].state, 'needs_review');
  assert.deepEqual(editor.writes, Object.keys(initial));
  assert.deepEqual(result.applied.map(entry => entry.result.verifiedContent), ['body!', 'refs!']);
  assert.equal(result.trackedChangeCaptures.at(-1).state, 'pending');
  assert.deepEqual(result.trackedChanges, []);
  assert.ok(Date.now() < deadline);
});

test('a running Track receipt exposes verified bytes and Undo while attribution is pending, without replay', async t => {
  const Broker = require('../extension/src/content/assetTransferBroker');
  let release, paused, work, dispatches = 0;
  const entered = new Promise(resolve => { paused = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const editor = harness(t, { 'main.tex': 'body' }, { onDelay(api, ms) {
    if (ms === 180 && api.writes.length) { paused(); return hold; }
  } });
  const project = editor.snapshot(), operations = Writeback.buildSyncApplyOperations([
    { type: 'write', path: 'main.tex', previousContent: 'body', content: 'body!' }
  ], project);
  const journal = Journal.create({ getProjectId: editor.identity.getProjectId, applyOperations: editor.router.applyOperations });
  const requestId = 'capture-pending', runProjectId = PROJECT;
  const broker = Broker.create({ receiptTimeoutMs: 0, async callPageBridge(method, params) {
    if (method === 'getWritebackReceipt') return journal.get(params);
    assert.equal(method, 'applyOperations');
    dispatches++;
    work = journal.apply({ ...params, writebackRequestId: requestId });
    await entered;
    return { ok: false, code: 'page_bridge_timeout', requestId };
  } });
  try {
    const result = await broker.applyOperations({ operations, baseFiles: project.files, requireReviewing: true, runProjectId });
    const receipt = journal.get({ requestId, runProjectId });
    assert.equal(receipt.state, 'running');
    assert.equal(receipt.result.applied.length, 1);
    assert.equal(receipt.result.applied[0].operationIndex, 0);
    assert.equal(result.ok, true);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.trackedChangeCaptures[0].state, 'pending');
    assert.deepEqual(result.trackedChanges, []);
    const [entry] = result.applied;
    assert.equal(entry.result.verifiedContent, 'body!');
    assert.deepEqual(entry.result.appliedPatches, operations[0].patches);
    const checkpoint = Undo.buildUndoCheckpoint(project, [Settlement.attachVerifiedContentToOperation(entry.operation, entry.result)]);
    assert.equal(checkpoint.undoBaseFiles[0].content, 'body!');
    const confirmation = await Writeback.confirmPostWriteSave({ applied: result, project, runProjectId, assertCurrent() {},
      readSaveState: async () => ({ ok: false }), readSnapshot: async () => editor.snapshot() });
    assert.equal(confirmation.verification.state, 'verified_saved');
    assert.equal(dispatches, 1);
  } finally { release(); await work; }
  const final = journal.get({ requestId, runProjectId });
  assert.equal(final.state, 'completed');
  assert.equal(final.result.applied.length, 1);
  assert.equal(final.result.trackedChangeCaptures.length, 1);
  assert.equal(final.result.trackedChangeCaptures[0].state, 'needs_review');
  assert.deepEqual(editor.writes, ['main.tex']);
});

test('two-file write, server save verification and persisted Undo restore and save-check all original bytes including an empty file', async t => {
  const initial = { 'main.tex': 'Original 正文\n', 'nested/empty.tex': '' }, h = harness(t, initial);
  const before = h.snapshot();
  h.files.set('nested/empty.tex', 'collaborator content');
  const stale = await h.apply(before.files, [{ type: 'edit', path: 'nested/empty.tex', replaceAll: 'model content' }]);
  assert.equal(stale.ok, false);
  assert.equal(h.files.get('nested/empty.tex'), 'collaborator content');
  assert.deepEqual(h.writes, []);
  h.files.set('nested/empty.tex', '');
  const operations = Writeback.buildSyncApplyOperations(Object.entries(initial).map(([path, content]) => ({
    type: 'write', path, content: content + '% unique edit\n'
  })), before);
  const result = await h.apply(before.files, operations);
  assert.equal(result.ok, true, JSON.stringify(result));
  for (const [path, content] of Object.entries(initial)) assert.equal(h.files.get(path), content + '% unique edit\n');
  const check = JSON.parse(JSON.stringify(await Writeback.buildSaveCheck(result, before, { projectId: PROJECT })));
  const pauses = [];
  assert.equal((await Writeback.confirmSaveCheck(check, { assertCurrent() {}, readSnapshot: async () => before,
    delay: async ms => { pauses.push(ms); h.advance(ms); } })).ok, false,
    'editor readback alone cannot prove the server saved the new content');
  assert.deepEqual(pauses, [2000, 5000], 'later server reads wait for a late save instead of reading back to back');
  assert.equal((await Writeback.confirmSaveCheck(check, { assertCurrent() {}, readSnapshot: async () => h.snapshot() })).ok, true);
  const checkpoint = JSON.parse(JSON.stringify(Undo.buildUndoCheckpoint(before, result.applied.map(entry => entry.operation))));
  const restored = Undo.buildSnapshotRestoreUndo(checkpoint);
  const undone = await h.apply(checkpoint.undoBaseFiles, restored.operations, { reviewingPolicy: 'no-trace-undo' });
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.deepEqual(Object.fromEntries(h.files), initial);

  // Undo's save check: a large project's server ZIP takes 12 s to build, a
  // small one's 0.5 s. Either way at most three exports are started. `server`
  // gives the saved files, or a function of the time elapsed when a read starts.
  const SaveState = require('../extension/src/page/saveState');
  const preImages = Object.entries(initial).map(([path, content]) => ({ path, content }));
  const run = { ...checkpoint, undoExpectedFiles: preImages };
  const saveCheck = async (server, readMs) => {
    const reads = [], started = Date.now();
    const checked = await SaveState.confirmReviewWriteback({ params: { runProjectId: PROJECT, expectedFiles: preImages },
      result: undone, getProjectId: () => PROJECT, delay: async ms => h.advance(ms),
      readSnapshot: async options => {
        reads.push(options);
        const files = typeof server === 'function' ? server(Date.now() - started) : server;
        h.advance(Math.min(readMs, options.zipTimeoutMs));
        return options.zipTimeoutMs < readMs ? { ok: false, reason: 'Overleaf ZIP download timed out' } : { ok: true,
          files: Object.entries(files).map(([path, content]) => ({ path, content, source: 'overleaf-zip' })) };
      } });
    assert.ok(reads.length && reads.length <= 3, 'at most three server ZIP exports per Undo save check');
    assert.ok(reads.every(read => read.serverOnly === true && read.zipTimeoutMs <= 30000));
    assert.equal(new Set(reads.map(read => read.saveCheckId)).size, reads.length, 'every read is cache-busted');
    assert.ok(Date.now() - started <= 60000, 'the Undo save check stays bounded');
    const progressed = Undo.advanceUndoCheckpoint(run, checked,
      file => Settlement.isUndoVerifiedContentMatching({ undoExpectedFiles: [file] }, checked));
    return { checked, reads: reads.length, kept: progressed.undoExpectedFiles.map(file => file.path) };
  };
  const saved = await saveCheck(initial, 12000);
  assert.equal(saved.checked.saveVerification.state, 'verified_saved');
  assert.deepEqual(saved.kept, [], 'confirmed Undo consumes both files');
  const written = Object.fromEntries(Object.entries(initial).map(([path, content]) => [path, content + '% unique edit\n']));
  const late = await saveCheck(elapsed => elapsed >= 7000 ? initial : written, 500);
  assert.equal(late.reads, 3);
  assert.equal(late.checked.saveVerification.state, 'verified_saved', 'the third read catches a save 7 s late');
  assert.deepEqual(late.kept, []);
  for (const [server, unconfirmed] of [[written, Object.keys(initial)],
    [{ ...written, 'main.tex': initial['main.tex'] }, ['nested/empty.tex']]]) {
    const { checked, reads, kept } = await saveCheck(server, 500);
    assert.equal(reads, 3, 'a mismatching server stops at the read cap, not the deadline');
    assert.equal(checked.ok, false);
    assert.deepEqual(checked.skipped.map(entry => [entry.trackedChange.path, entry.result.failure.code]),
      unconfirmed.map(path => [path, 'undo_not_verified']));
    assert.deepEqual(kept, unconfirmed, 'each unconfirmed file keeps its recovery material');
  }
  let lateReads = 0;
  const expired = await SaveState.confirmReviewWriteback({ result: undone, getProjectId: () => PROJECT, delay: async () => {},
    params: { runProjectId: PROJECT, expectedFiles: preImages, deadlineAt: Date.now() + 500 },
    readSnapshot: async () => { lateReads++; return { ok: false }; } });
  assert.equal(lateReads, 0, 'no export starts with under 1 s left');
  assert.deepEqual(expired.skipped.map(entry => entry.trackedChange.path), Object.keys(initial), 'no read reports every file');
  let guarded = false, guardedReads = 0;
  const guardStarted = Date.now();
  const stopped = await SaveState.confirmReviewWriteback({ result: undone, getProjectId: () => PROJECT,
    delay: async ms => h.advance(ms), params: { runProjectId: PROJECT, expectedFiles: preImages, reviewGuard: () => guarded },
    readSnapshot: async () => { guardedReads++; guarded = true; throw new Error('Overleaf ZIP download failed'); } });
  assert.deepEqual([guardedReads, Date.now() - guardStarted, stopped.saveVerification.state], [1, 0, 'unknown_timeout'],
    'a tripped review guard ends the check without waiting for a read that cannot start');
});

test('post-write save checks pause between ZIP reads only while the deadline still leaves a read', async () => {
  const project = { id: PROJECT, files: [{ path: 'main.tex', content: 'before\n' }] };
  const applied = { ok: true, skipped: [], applied: [{ operation: { type: 'edit', path: 'main.tex', replaceAll: 'after\n' },
    result: { ok: true, verified: true, verifiedContent: 'after\n' } }] };
  const zipTiming = read => ({ totalMs: 400 + read, timeoutBudgetMs: 30000,
    attempts: [{ endpoint: `/project/${PROJECT}/download/zip`, status: 200, elapsedMs: 400 + read, timeToHeadersMs: 90 }] });
  const timings = [];
  const server = (content, read) => {
    timings.push(zipTiming(read));
    const diagnostics = { zipTiming: timings.at(-1) };
    // The first read finds the export unavailable, as the Page reports it, with its timing.
    return read === 1 ? { id: PROJECT, files: [], capabilities: { fullProjectSnapshot: false, method: 'overleaf-zip-unavailable', diagnostics } }
      : { id: PROJECT, capabilities: { fullProjectSnapshot: true, method: 'overleaf-zip', skipped: [], diagnostics },
        files: [{ path: 'main.tex', content, source: 'overleaf-zip' }] };
  };
  const confirm = async (readMs, savedOnRead) => {
    let clock = 0, reads = 0;
    const pauses = [];
    timings.length = 0;
    const { verification } = await Writeback.confirmPostWriteSave({ applied, project, runProjectId: PROJECT, assertCurrent() {},
      now: () => clock, delay: async ms => { pauses.push(ms); clock += ms; },
      readSaveState: async () => ({ ok: false, state: 'unavailable', signal: 'unavailable' }),
      readSnapshot: async params => {
        assert.ok(params.zipTimeoutMs >= 1 && params.zipTimeoutMs <= 30000 && params.serverOnly === true);
        clock += readMs;
        return server(++reads >= savedOnRead ? 'after\n' : 'before\n', reads);
      } });
    return { verification, pauses, reads };
  };
  const late = await confirm(500, 3);
  assert.equal(late.verification.state, 'verified_saved', 'the third read catches a save that landed late');
  assert.deepEqual(late.pauses, [2000, 5000]);
  assert.equal(late.verification.attempts.length, 3);
  assert.deepEqual(late.verification.attempts.map(({ result, pauseMs }) => [result, pauseMs]),
    [['authoritative_snapshot_unavailable', 0], ['server_content_mismatch', 2000], ['matched', 5000]]);
  late.verification.attempts.forEach((attempt, index) => assert.equal(attempt.zipTiming, timings[index],
    'each attempt keeps the ZIP timing its read returned, unchanged, for the diagnostics export'));
  // 42 s reads leave 4 s before the third read: its 5 s pause is skipped, the read is not.
  const slow = await confirm(42000, Infinity);
  assert.equal(slow.verification.ok, false);
  assert.deepEqual(slow.pauses, [2000]);
  assert.equal(slow.reads, 3);
  assert.deepEqual(slow.verification.attempts.map(attempt => attempt.pauseMs), [0, 2000, 0], 'a skipped pause records 0');
});

test('line-ending conversion still writes and undoes the exact editor bytes', async t => {
  const base = 'first\r\nlast\r\n', original = 'first\nlast\n', content = 'first\r\ninserted\r\nlast\r\n';
  const h = harness(t, { 'main.tex': original }), snapshot = { files: [{ path: 'main.tex', content: base }] };
  const operations = Writeback.buildSyncApplyOperations([{ type: 'write', path: 'main.tex', previousContent: base,
    content, patches: computeTextPatches(base, content) }], snapshot);
  const result = await h.apply(snapshot.files, operations);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(h.files.get('main.tex'), content.replace(/\r\n/g, '\n'));
  const checkpoint = Undo.buildUndoCheckpoint(snapshot, result.applied.map(({ operation, result }) => ({ ...operation, verifiedContent: result.verifiedContent })));
  assert.equal((await h.apply(checkpoint.undoBaseFiles, checkpoint.undoOperations, { reviewingPolicy: 'no-trace-undo' })).ok, true);
  assert.equal(h.files.get('main.tex'), original);
});

test('a stored inverse for a previously shifted insertion still removes only that insertion', async t => {
  const base = 'body\n\\bibliography{sample}\n\\end{document}\n', prefix = '% manual-edit\n';
  const from = base.indexOf('\\end{document}'), insert = '% acceptance-probe\n';
  const before = prefix + base;
  const written = before.slice(0, from) + insert + before.slice(from);
  const checkpoint = JSON.parse(JSON.stringify(Undo.buildUndoCheckpoint({ files: [{ path: 'main.tex', content: base }] },
    [{ type: 'edit', path: 'main.tex', patches: [{ from, to: from, expected: '', insert }], verifiedContent: written }])));
  const h = harness(t, { 'main.tex': written });
  const result = await h.apply(checkpoint.undoBaseFiles, checkpoint.undoOperations, { reviewingPolicy: 'no-trace-undo' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(h.files.get('main.tex'), before);
});

test('selecting a different file without switching its editor never writes to the old document', async t => {
  for (const target of ['', 'root body']) {
    const initial = { 'main.tex': 'root body', 'nested/target.tex': target }, h = harness(t, initial, { stuckEditor: true });
    const result = await h.apply(h.snapshot().files, [{ type: 'edit', path: 'nested/target.tex', replaceAll: 'new body' }]);
    assert.equal(result.ok, false);
    assert.deepEqual(Object.fromEntries(h.files), initial);
    assert.deepEqual(h.writes, [], 'even matching baseline bytes cannot confirm a document switch');
  }
});

function pendingNavigation(context, options = {}) {
  const target = 'nested/target.tex', opens = [], receipts = [];
  const editor = harness(context, { 'main.tex': 'same', [target]: 'same' }, {
    ...options, stuckEditor: true,
    onOpen(api, path, openOptions) { opens.push(path); return options.onOpen?.(api, opens.length, openOptions); }
  });
  editor.views.get('main.tex').state.values = [];
  const apply = extra => editor.apply(editor.snapshot().files, [{ type: 'edit', path: target, replaceAll: 'updated' }],
    { onOperationResult: entry => receipts.push(entry), ...extra });
  return { ...editor, apply, target, opens, receipts };
}

test('a guarded reopen waits for the pinned ranges after a late mount and records one write', async context => {
  for (const inactive of [false, true]) {
    let rangesAt;
    const editor = pendingNavigation(context, {
      onOpen(api, attempt) {
        if (attempt === 1 && inactive) api.setActive('main.tex');
        if (attempt === 2) rangesAt = Date.now() + 2000;
      },
      onDelay(api, ms) {
        if (ms === 1200 && !inactive) api.setActive(editor.target);
        if (Date.now() === rangesAt) {
          if (inactive) api.setActive(editor.target);
          api.views.get(editor.target).state.values = values;
        }
      }
    });
    const values = editor.views.get(editor.target).state.values;
    editor.views.get(editor.target).state.values = [];
    const result = await editor.apply();
    assert.deepEqual(editor.opens, [editor.target, editor.target]);
    assert.deepEqual(editor.writes, [editor.target]);
    assert.equal(editor.files.get('main.tex'), 'same');
    assert.equal(editor.files.get(editor.target), 'updated');
    assert.equal(result.ok, true);
    assert.deepEqual(editor.receipts, result.applied);
  }
});

test('queued edits share one reopen delay and do not overwrite a file changed during it', async context => {
  const paths = ['first.tex', 'second.tex'], opens = [];
  let delays = 0;
  const editor = harness(context, { 'main.tex': 'same', 'first.tex': 'same', 'second.tex': 'same' }, {
    stuckEditor: true,
    onOpen(api, path) { opens.push(path); if (opens.length > paths.length) api.setActive(path); },
    onDelay(api, ms) {
      if (ms !== 1200) return;
      delays++;
      api.files.set('second.tex', 'collaborator');
    }
  });
  editor.views.get('main.tex').state.values = [];
  const result = await editor.apply(editor.snapshot().files, paths.map(path => ({ type: 'edit', path, replaceAll: 'updated' })));
  assert.equal(delays, 1);
  assert.deepEqual(opens, [...paths, ...paths]);
  assert.deepEqual(editor.writes, ['first.tex']);
  assert.equal(editor.files.get('second.tex'), 'collaborator');
  assert.equal(result.skipped[0].result.failure.code, 'stale_source_changed');
});

test('a tree selection left by a failed switch cannot prove readiness on reopen', async context => {
  const editor = pendingNavigation(context);
  const started = Date.now();
  const result = await editor.apply();
  assert.deepEqual(editor.opens, [editor.target, editor.target]);
  assert.deepEqual(editor.writes, []);
  // The reopen keeps waiting through its whole navigation window.
  assert.equal(Date.now() - started, 9000 + 1200 + 19000);
  assert.equal(result.skipped.length, 1);
  assert.deepEqual(editor.receipts, result.skipped);
  const skipped = result.skipped[0].result;
  assert.equal(skipped.code, 'editor_document_not_switched');
  assert.equal(skipped.failure.code, 'target_editor_not_ready');
  assert.equal(skipped.failure.stage, 'navigation');
  assert.equal(skipped.failure.changedDocument, false);
  assert.deepEqual(skipped.failure.evidence, { initialActivePath: editor.target, lastActivePath: editor.target,
    openedMethod: 'dom-click', elapsedMs: 19000, writeStarted: false });
});

test('a late tree selection after a failed opener cannot authorize a write to the old document', async context => {
  const editor = pendingNavigation(context, {
    onOpen(api, attempt) {
      if (attempt === 1) {
        api.select('main.tex');
        return { ok: false, reason: 'click timed out' };
      }
    },
    onDelay(api, ms) { if (ms === 1200) api.select(editor.target); }
  });
  const result = await editor.apply();
  assert.equal(editor.opens.length, 2);
  assert.deepEqual(editor.writes, []);
  assert.equal(result.skipped[0].result.failure.code, 'target_editor_not_ready');
});

test('neither navigation attempt mistakes CodeMirror state or view churn for a new document', async context => {
  for (const replaceView of [false, true]) {
    const editor = pendingNavigation(context, { onOpen(api) {
      const view = api.views.get('main.tex');
      if (replaceView) api.views.set('main.tex', { ...view });
      else view.state = { ...view.state };
    } });
    const result = await editor.apply();
    assert.equal(editor.opens.length, 2);
    assert.deepEqual(editor.writes, []);
    assert.equal(result.skipped[0].result.failure.code, 'target_editor_not_ready');
  }
});

test('without range IDs a new equal-byte document is switch evidence only on the first attempt', async context => {
  for (const mount of ['first', 'recreated', 'delayed']) {
    const editor = pendingNavigation(context, {
      onOpen(api) { if (mount === 'first') api.setActive(editor.target); },
      onDelay(api, ms) {
        if (ms !== 1200) return;
        if (mount === 'delayed') api.setActive(editor.target);
        else {
          const state = api.views.get('main.tex').state;
          state.doc = Object.create(state.doc);
        }
      }
    });
    editor.views.get(editor.target).state.values = [];
    const result = await editor.apply();
    assert.deepEqual(editor.writes, mount === 'first' ? [editor.target] : [], mount);
    assert.equal(editor.opens.length, mount === 'first' ? 1 : 2);
    if (mount !== 'first') assert.equal(result.skipped[0].result.failure.code, 'target_editor_not_ready');
  }
});

test('even a distinct target signature on reopen cannot substitute for range IDs', async context => {
  for (const targetText of ['original', 'intervening', 'distinct']) {
    const target = 'target.tex';
    let attempts = 0;
    const editor = harness(context, { 'main.tex': 'original', 'other.tex': 'intervening', [target]: targetText }, {
      stuckEditor: true,
      onOpen(api) {
        if (++attempts === 1) return { ok: false, reason: 'click timed out' };
        api.setActive(target);
      },
      onDelay(api, ms) { if (ms === 1200) api.setActive('other.tex'); }
    });
    editor.views.get(target).state.values = [];
    const result = await editor.apply(editor.snapshot().files, [{ type: 'edit', path: target, replaceAll: 'updated' }]);
    assert.equal(attempts, 2);
    assert.deepEqual(editor.writes, [], targetText);
    assert.equal(result.skipped[0].result.failure.code, 'target_editor_not_ready');
    assert.equal(result.skipped[0].result.failure.evidence.writeStarted, false);
  }
});

test('a collaborator prefix on the stuck source cannot authorize a rebased patch on reopen', async context => {
  const editor = pendingNavigation(context, { onDelay(api, ms) {
    if (ms === 1200) api.files.set('main.tex', '% collaborator\nsame');
  } });
  editor.views.get(editor.target).state.values = [];
  const result = await editor.apply({ operations: [{ type: 'edit', path: editor.target,
    patches: [{ from: 2, to: 4, expected: 'me', insert: 'fe' }] }] });
  assert.equal(editor.opens.length, 2);
  assert.deepEqual(editor.writes, []);
  assert.equal(editor.files.get('main.tex'), '% collaborator\nsame');
  assert.equal(editor.files.get(editor.target), 'same');
  const { failure } = result.skipped[0].result;
  assert.equal(failure.code, 'target_editor_not_ready');
  assert.equal(failure.changedDocument, false);
  assert.equal(failure.evidence.writeStarted, false);
});

test('a late target label cannot authorize a write to an equal-byte intervening document on reopen', async context => {
  const target = 'target.tex', initial = { 'main.tex': 'original', 'other.tex': 'same', [target]: 'same' };
  let attempts = 0;
  const editor = harness(context, initial, {
    stuckEditor: true,
    onOpen(api) { if (++attempts === 1) api.setActive('other.tex'); },
    onDelay(api, ms) { if (ms === 1200) api.select(target); }
  });
  for (const view of editor.views.values()) view.state.values = [];
  const result = await editor.apply(editor.snapshot().files, [{ type: 'edit', path: target, replaceAll: 'updated' }]);
  assert.equal(attempts, 2);
  assert.deepEqual(editor.writes, []);
  assert.deepEqual(Object.fromEntries(editor.files), initial);
  const { failure } = result.skipped[0].result;
  assert.equal(failure.code, 'target_file_not_active');
  assert.equal(failure.changedDocument, false);
  assert.equal(failure.evidence.lastActivePath, 'other.tex');
  assert.equal(failure.evidence.writeStarted, false);
});

test('a positive readiness capture cannot downgrade to equal-byte fallback during Undo confirmation', async context => {
  for (const mount of ['immediate', 'final', 'retry']) {
    let openedAt, mounted = false;
    const editor = pendingNavigation(context, {
      onOpen(api, attempt) {
        openedAt = Date.now();
        mounted = mount === 'immediate' || (mount === 'retry' && attempt === 2);
        if (mounted) api.setActive(editor.target);
      },
      onDelay(api, ms) {
        if (mount === 'final' && Date.now() - openedAt === 9000) {
          mounted = true;
          api.setActive(editor.target);
        } else if (mounted && ms === 180) {
          api.setActive('main.tex');
          api.select(editor.target);
        }
      }
    });
    const result = await editor.apply({ reviewingPolicy: 'no-trace-undo' });
    assert.deepEqual(editor.writes, [], mount);
    assert.equal(editor.opens.length, 2, 'a lost binding gets the single reopen');
    assert.equal(result.skipped[0].result.failure.code, 'document_identity_mismatch');
    assert.equal(result.skipped[0].result.failure.evidence.writeStarted, false);
    assert.equal(result.skipped[0].result.failure.evidence.reopenAttempted, true);
  }
});

test('a positive reopen cannot lose its range binding during freshness and provenance waits', async context => {
  let restored = false;
  const editor = pendingNavigation(context, {
    onOpen(api, attempt) {
      if (attempt !== 2) return;
      api.setActive(editor.target);
      api.files.set(editor.target, 'loading');
    },
    onDelay(api, ms) {
      if (ms === 60) {
        api.files.set(editor.target, 'same');
        api.views.get(editor.target).state.values = [];
      }
      if (ms === 50) {
        restored = true;
        api.setActive('main.tex');
        api.select(editor.target);
      }
    }
  });
  const result = await editor.apply();
  assert.equal(restored, true);
  assert.deepEqual(editor.writes, []);
  assert.equal(result.skipped[0].result.failure.code, 'document_identity_mismatch');
  assert.equal(result.skipped[0].result.failure.evidence.writeStarted, false);
});

test('a replacement at the same path during the delay cannot replace the pinned target ID', async context => {
  const editor = pendingNavigation(context, { onDelay(api, ms) {
    if (ms !== 1200) return;
    const replacementId = idFor('replacement.tex');
    api.win._ide.project.rootFolder.folders[0].docs[0]._id = replacementId;
    api.views.get(editor.target).state.values[0].ranges.docId = replacementId;
    api.setActive(editor.target);
  } });
  const result = await editor.apply();
  assert.deepEqual(editor.writes, []);
  assert.equal(result.skipped[0].result.failure.code, 'document_identity_mismatch');
  assert.equal(result.skipped[0].result.failure.evidence.writeStarted, false);
  assert.equal(result.skipped[0].result.failure.evidence.identityReason, 'target_changed');
  assert.equal(result.skipped[0].result.failure.evidence.reopenAttempted, true);
});

const lateStoreHint = (editor, id) => {
  editor.win.overleaf = { unstable: { store: { get: key => key === 'editor.open_doc_id' ? id() : undefined } } };
};

test('an unconfirmed identity gets one reopen and writes once the target document is confirmed', async context => {
  let hint = idFor('main.tex');
  const editor = pendingNavigation(context, {
    onOpen(api) { api.setActive(editor.target); },
    // Overleaf's navigation hint catches up during the shared reopen delay.
    onDelay(_api, ms) { if (ms === 1200) hint = idFor(editor.target); }
  });
  lateStoreHint(editor, () => hint);
  const result = await editor.apply();
  assert.equal(result.ok, true);
  assert.deepEqual(editor.opens, [editor.target, editor.target]);
  assert.deepEqual(editor.writes, [editor.target]);
  assert.equal(editor.files.get(editor.target), 'updated');
  assert.equal(editor.files.get('main.tex'), 'same');
  assert.deepEqual(editor.receipts, result.applied);
});

test('a persistent identity conflict is reopened once, then blocks the path with content-free evidence', async context => {
  const editor = pendingNavigation(context, { onOpen(api) { api.setActive(editor.target); } });
  lateStoreHint(editor, () => idFor('main.tex'));
  const operations = ['first', 'second'].map(replaceAll => ({ type: 'edit', path: editor.target, replaceAll }));
  const result = await editor.apply({ operations });
  assert.deepEqual(editor.opens, [editor.target, editor.target]);
  assert.deepEqual(editor.writes, []);
  assert.deepEqual(result.skipped.map(entry => entry.result.failure.code), ['document_identity_mismatch', 'prior_edit_failed']);
  const skipped = result.skipped[0].result;
  assert.equal(skipped.code, 'document_identity_mismatch');
  assert.equal(skipped.changedDocument, false);
  assert.equal(skipped.reason, skipped.failure.userMessage);
  assert.deepEqual(skipped.failure.evidence, { writeStarted: false, identityReason: 'navigation_conflict',
    firstIdentityReason: 'navigation_conflict', identityState: 'unavailable', elapsedMs: 9000 + 19000, reopenAttempted: true });
  assert.match(skipped.debug.stage, /navigation_conflict$/);
  assert.equal(skipped.debug.elapsedMs, 9000 + 19000);
  assert.equal(skipped.debug.identityState, 'unavailable');
  assert.equal(skipped.debug.reopenAttempted, true);
  assert.equal('firstIdentityReason' in skipped.debug, false, 'debug names a first reason only when it differs');
  assert.equal(result.skipped[1].result.failure.evidence.predecessorCode, 'document_identity_mismatch');
});

test('a slow switch that confirms identity late in the reopen window writes once, within the caller deadline', async context => {
  // Identity becomes confirmable 12 s into the reopen, after a full first readiness window.
  const confirmAt = 9000 + 1200 + 12000;
  for (const budget of [Infinity, 11000]) {
    const editor = pendingNavigation(context, { onOpen(api) { api.setActive(editor.target); } });
    const started = Date.now();
    lateStoreHint(editor, () => idFor(Date.now() - started >= confirmAt ? editor.target : 'main.tex'));
    const result = await editor.apply(budget === Infinity ? {} : { deadlineAt: started + 9000 + 1200 + budget });
    assert.deepEqual(editor.opens, [editor.target, editor.target]);
    if (budget === Infinity) {
      assert.equal(result.ok, true);
      assert.equal(Date.now() - started, confirmAt);
      assert.deepEqual(editor.writes, [editor.target]);
      assert.equal(editor.files.get(editor.target), 'updated');
      assert.equal(editor.files.get('main.tex'), 'same');
      assert.deepEqual(editor.receipts, result.applied);
      continue;
    }
    assert.equal(Date.now() - started, 9000 + 1200 + budget);
    assert.deepEqual(editor.writes, []);
    assert.deepEqual(result.skipped[0].result.failure.evidence, { writeStarted: false, identityReason: 'navigation_conflict',
      firstIdentityReason: 'navigation_conflict', identityState: 'unavailable', elapsedMs: 9000 + budget, reopenAttempted: true });
  }
});

test('identity evidence keeps the first unconfirmed cause next to the cause at the deadline', async context => {
  const editor = pendingNavigation(context, { onOpen(api) {
    // The mounted view first carries the previous document's ranges.
    api.setActive(editor.target);
    api.views.get(editor.target).state.values[0].ranges.docId = idFor('main.tex');
  } });
  const started = Date.now();
  lateStoreHint(editor, () => Date.now() - started >= 3000 ? idFor('main.tex') : undefined);
  const result = await editor.apply();
  assert.deepEqual(editor.writes, []);
  const { evidence } = result.skipped[0].result.failure;
  assert.equal(evidence.firstIdentityReason, 'identity_conflict');
  assert.equal(evidence.identityReason, 'navigation_conflict');
  assert.equal(evidence.reopenAttempted, true);
  assert.equal(result.skipped[0].result.debug.firstIdentityReason, 'identity_conflict');
});

test('a target document replaced during the first attempt is never reopened', async context => {
  const editor = pendingNavigation(context, { onOpen(api) {
    const replacementId = idFor('replacement.tex');
    api.win._ide.project.rootFolder.folders[0].docs[0]._id = replacementId;
    api.views.get(editor.target).state.values[0].ranges.docId = replacementId;
    api.setActive(editor.target);
  } });
  const operations = ['first', 'second'].map(replaceAll => ({ type: 'edit', path: editor.target, replaceAll }));
  const result = await editor.apply({ operations });
  assert.deepEqual(editor.opens, [editor.target]);
  assert.deepEqual(editor.writes, []);
  assert.deepEqual(result.skipped.map(entry => entry.result.failure.code), ['document_identity_mismatch', 'prior_edit_failed']);
  assert.equal(result.skipped[0].result.failure.evidence.identityReason, 'target_changed');
  assert.equal(result.skipped[0].result.failure.evidence.reopenAttempted, false);
});

test('edits on one path wait behind a failed navigation and write in original order', async context => {
  let reopened = false;
  const editor = pendingNavigation(context, {
    onDelay(_api, ms) { if (ms === 1200) reopened = true; },
    onOpen(api, attempt) { if (attempt > 1) api.setActive(editor.target); }
  });
  const operations = ['first', 'second'].map(replaceAll => ({ type: 'edit', path: editor.target, replaceAll }));
  const result = await editor.apply({ operations });
  assert.equal(reopened, true);
  assert.equal(result.ok, true);
  assert.deepEqual(editor.receipts.map(entry => entry.operation.replaceAll), ['first', 'second']);
  assert.deepEqual(editor.writes, [editor.target, editor.target]);
  assert.equal(editor.files.get(editor.target), 'second');
});

test('a queued successor shares the head’s reopen allowance and gets no independent retry', async context => {
  let delays = 0;
  const editor = pendingNavigation(context, {
    onDelay(_api, ms) { if (ms === 1200) delays++; },
    onOpen(api, attempt) {
      if (attempt === 2) api.setActive(editor.target);
      if (attempt === 3) return { ok: false, reason: 'second edit could not open' };
    }
  });
  const operations = ['first', 'second', 'third'].map(replaceAll => ({ type: 'edit', path: editor.target, replaceAll }));
  const result = await editor.apply({ operations });
  assert.equal(delays, 1);
  assert.equal(editor.opens.length, 3);
  assert.deepEqual(editor.writes, [editor.target]);
  assert.equal(editor.files.get(editor.target), 'first');
  assert.deepEqual(result.skipped.map(entry => entry.result.failure.code), ['target_file_open_failed', 'prior_edit_failed']);
  assert.deepEqual(editor.receipts, [...result.applied, ...result.skipped]);
});

test('when a reopen fails, dependent edits are skipped without opening or writing', async context => {
  const FailureReasons = require('../extension/src/shared/failureReasons');
  const I18n = require('../extension/src/shared/i18n');
  const editor = pendingNavigation(context);
  const operations = ['first', 'second', 'third'].map(replaceAll => ({ type: 'edit', path: editor.target, replaceAll }));
  const result = await editor.apply({ operations });
  assert.equal(editor.opens.length, 2);
  assert.deepEqual(editor.writes, []);
  assert.deepEqual(editor.receipts, result.skipped);
  assert.deepEqual(result.skipped.map(entry => entry.operation.replaceAll), ['first', 'second', 'third']);
  for (const { result: skipped } of result.skipped.slice(1)) {
    assert.equal(skipped.failure.code, 'prior_edit_failed');
    assert.equal(skipped.failure.changedDocument, false);
    assert.deepEqual(skipped.failure.evidence, { writeStarted: false, predecessorPath: editor.target,
      predecessorCode: 'target_editor_not_ready' });
  }
  const failure = result.skipped[1].result.failure;
  assert.equal(FailureReasons.validateFailureReason(failure).ok, true);
  for (const locale of ['en', 'zh']) {
    const display = FailureReasons.formatFailureReasonForDisplay(failure, locale, key => I18n.t(locale, key));
    assert.equal(display.localized, true);
    assert.ok(display.message.includes(editor.target));
    assert.ok(display.nextAction);
  }
});

test('a later file operation on either endpoint prevents retrying earlier edits across it', async context => {
  for (const type of ['move', 'rename', 'create', 'delete']) {
    let delays = 0;
    const editor = pendingNavigation(context, { onDelay(_api, ms) { if (ms === 1200) delays++; } });
    const edit = { type: 'edit', path: editor.target, replaceAll: 'first' };
    const structural = type === 'move' ? { type, path: 'main.tex', to: editor.target }
      : type === 'rename' ? { type, path: editor.target, to: 'other.tex' } : { type, path: editor.target };
    const result = await editor.apply({ operations: [edit, { ...edit, replaceAll: 'second' }, structural] });
    assert.equal(delays, 0, type);
    assert.deepEqual(editor.writes, []);
    assert.deepEqual(result.skipped.filter(entry => entry.operation.type === 'edit').map(entry => entry.result.failure.code),
      ['target_editor_not_ready', 'prior_edit_failed']);
  }
});

test('cancellation or an IDE or URL project switch during the reopen delay preserves the untouched failure', async context => {
  for (const stop of ['cancel', 'ide', 'url']) {
    let sequence = 0;
    const editor = pendingNavigation(context, { readWriteCancellationSequence: () => sequence,
      onDelay(api) {
        if (Date.now() - started <= 9000) return;
        if (stop === 'cancel') sequence++;
        else if (stop === 'ide') api.win._ide.project._id = 'different-project';
        else api.win.location.pathname = '/project/different-project';
      } });
    const started = Date.now();
    const result = await editor.apply();
    assert.equal(Date.now() - started, 9000 + 1200);
    assert.deepEqual(editor.opens, [editor.target]);
    assert.deepEqual(editor.writes, []);
    assert.equal(result.skipped[0].result.failure.code, 'target_editor_not_ready');
    assert.deepEqual(editor.receipts, result.skipped);
  }
});

test('a URL switch after the retried head prevents opening the queued successor even if the IDE lags', async context => {
  const editor = pendingNavigation(context, { onOpen(api, attempt) {
    if (attempt === 2) api.setActive(editor.target);
  } });
  const operations = ['first', 'second'].map(replaceAll => ({ type: 'edit', path: editor.target, replaceAll }));
  const result = await editor.apply({ operations, onOperationResult({ result }) {
    if (result.ok) editor.win.location.pathname = '/project/different-project';
  } });
  assert.equal(editor.opens.length, 2);
  assert.deepEqual(editor.writes, [editor.target]);
  assert.equal(result.skipped[0].result.code, 'aborted_project_changed');
});

test('cancellation or deadline at the first navigation records the queued path in order before tail skips', async context => {
  for (const cancel of [true, false]) {
    let sequence = 0;
    const editor = pendingNavigation(context, { readWriteCancellationSequence: () => sequence,
      onDelay() { if (cancel && Date.now() - started === 9000) sequence++; } });
    const started = Date.now();
    const operations = ['first', 'second', 'third'].map(replaceAll => ({ type: 'edit', path: editor.target, replaceAll }));
    operations.push({ type: 'edit', path: 'main.tex', replaceAll: 'tail' });
    const result = await editor.apply({ operations, deadlineAt: started + (cancel ? 30000 : 9000) });
    assert.deepEqual(editor.writes, []);
    assert.equal(editor.opens.length, 1);
    assert.deepEqual(result.skipped.map(entry => entry.operation.replaceAll), ['first', 'second', 'third', 'tail']);
    assert.deepEqual(editor.receipts, result.skipped.slice(0, 3));
    assert.deepEqual(editor.receipts.map(entry => entry.result.failure.code),
      ['target_editor_not_ready', 'prior_edit_failed', 'prior_edit_failed']);
    assert.equal(result.skipped[3].result.code, cancel ? 'codex_cancelled' : 'writeback_deadline_exceeded');
  }
});

test('the batch deadline bounds both the reopen delay and the second readiness wait', async context => {
  for (const budget of [9400, 10500]) {
    const editor = pendingNavigation(context);
    const deadlineAt = Date.now() + budget;
    const result = await editor.apply({ deadlineAt });
    assert.ok(Date.now() <= deadlineAt);
    assert.equal(editor.opens.length, budget === 9400 ? 1 : 2);
    assert.deepEqual(editor.writes, []);
    assert.equal(result.skipped[0].result.failure.evidence.elapsedMs, budget === 9400 ? 9000 : 300);
  }
});

test('the last readiness sample after a late timer accepts a mounted target and reopens conflicting identity only once', async context => {
  for (const switched of [true, false]) {
    const editor = pendingNavigation(context, { onDelay(api) {
      if (Date.now() - started !== 9000) return;
      api.advance(573);
      if (switched) api.setActive(editor.target);
      else api.win._ide.editor = { open_doc_id: idFor('main.tex') };
    } });
    const started = Date.now();
    const result = await editor.apply();
    assert.deepEqual(editor.opens, switched ? [editor.target] : [editor.target, editor.target]);
    assert.equal(result.ok, switched);
    assert.deepEqual(editor.writes, switched ? [editor.target] : []);
    if (!switched) {
      assert.equal(result.skipped[0].result.failure.code, 'document_identity_mismatch');
      assert.equal(result.skipped[0].result.failure.evidence.identityReason, 'navigation_conflict');
      assert.equal(result.skipped[0].result.failure.evidence.reopenAttempted, true);
    }
  }
});

test('a single late wake cannot confirm a switch from fallback evidence alone', async context => {
  const editor = pendingNavigation(context, { onDelay(api) {
    if (Date.now() - started !== 9000) return;
    api.advance(573);
    api.setActive(editor.target);
  } });
  editor.views.get(editor.target).state.values = [];
  const started = Date.now();
  const result = await editor.apply({ deadlineAt: started + 10000 });
  assert.deepEqual(editor.writes, []);
  assert.equal(result.skipped[0].result.failure.code, 'target_editor_not_ready');
});

test('an inconclusive last sample preserves the preceding identity mismatch through its single reopen', async context => {
  const editor = pendingNavigation(context, { onDelay(api) {
    if (Date.now() - started === 8900) api.win._ide.editor = { open_doc_id: idFor('main.tex') };
    if (Date.now() - started === 9000) delete api.win._ide.editor;
  } });
  const started = Date.now();
  const result = await editor.apply();
  assert.deepEqual(editor.opens, [editor.target, editor.target]);
  assert.deepEqual(editor.writes, []);
  assert.equal(result.skipped[0].result.failure.code, 'document_identity_mismatch');
  assert.equal(result.skipped[0].result.failure.evidence.identityReason, 'navigation_conflict');
  assert.equal(result.skipped[0].result.failure.evidence.reopenAttempted, true);
  // The reopen ended without a switch; the wait covers both attempts.
  assert.equal(result.skipped[0].result.failure.evidence.elapsedMs, 9000 + 19000);
  assert.equal(result.skipped[0].result.debug.elapsedMs, 9000 + 19000);
  assert.equal(result.skipped[0].result.debug.reopenAttempted, true);
});

test('the retry shares a bounded navigation deadline between the tree opener and editor wait', async context => {
  for (const remaining of [Infinity, 750]) {
    const editor = pendingNavigation(context, { onOpen(api, attempt, options) {
      if (attempt !== 2) return;
      assert.equal(options.deadlineAt - Date.now(), Math.min(19000, remaining));
      api.advance(options.deadlineAt - Date.now() - 150);
    } });
    const result = await editor.apply({ deadlineAt: Date.now() + 9000 + 1200 + remaining });
    assert.equal(editor.opens.length, 2);
    assert.equal(result.skipped[0].result.failure.evidence.elapsedMs, 150);
    assert.deepEqual(editor.writes, []);
  }
});

test('a deadline stops follow-up tree activations and manager attempts without changing ordinary opens', async context => {
  let clock = 1000, activations = 0, managerAttempts = 0;
  context.mock.method(Date, 'now', () => clock);
  const row = { getAttribute: key => ({ 'data-path': 'nested/target.tex', role: 'treeitem' })[key],
    focus() { activations++; } };
  const tree = Tree.create({ window: { CodexOverleafProjectFiles: Files,
    setTimeout(callback, ms) { clock += ms; callback(); },
    _ide: { fileTreeManager: { openDoc() { managerAttempts++; }, openFile() { managerAttempts++; } } } },
    document: { querySelectorAll: selector => selector.includes('.file-tree *') ? [row] : [] },
    normalizePath: Files.normalizeSafeProjectPath, getActiveFilePathFromEditorStore: () => 'main.tex' });
  const target = 'nested/target.tex';
  for (const budget of [0, 275, 9400]) {
    const deadlineAt = clock + budget;
    const result = await tree.openFileByPath(target, { deadlineAt });
    assert.equal(result.ok, false);
    assert.equal(clock, deadlineAt);
    assert.equal(activations, budget === 0 ? 0 : budget === 275 ? 1 : 2);
    assert.equal(managerAttempts, budget === 9400 ? 1 : 0);
    activations = managerAttempts = 0;
  }
  await tree.openFileByPath(target);
  assert.equal(activations, 2);
  assert.equal(managerAttempts, 2);
});

test('an unsettled tree manager cannot hold the initial or retry receipt past its deadline or resume a late write', async context => {
  for (const settlement of ['initial', 'resolve', 'reject', 'never']) {
    let finish, calls = 0;
    const timers = new Map();
    const editor = pendingNavigation(context, { onOpen(api, attempt, options) {
      if (attempt === (settlement === 'initial' ? 1 : 2)) return api.identity.openFileByPath(editor.target, options);
    } });
    editor.win.setTimeout = (callback, ms) => { timers.set(callback, Date.now() + ms); return callback; };
    editor.win.clearTimeout = callback => timers.delete(callback);
    editor.win._ide.fileTreeManager = { openDoc() {
      calls++;
      return new Promise((resolve, reject) => { finish = settlement === 'reject' ? reject : resolve; });
    } };
    const journal = Journal.create({ getProjectId: editor.identity.getProjectId, applyOperations: editor.router.applyOperations });
    const deadlineAt = Date.now() + 10500;
    const request = { writebackRequestId: 'slow', runProjectId: PROJECT, requireEditing: true, deadlineAt,
      baseFiles: editor.snapshot().files, operations: [{ type: 'edit', path: editor.target, replaceAll: 'updated' }] };
    const pending = journal.apply(request);
    await new Promise(setImmediate);
    assert.equal(calls, 1);
    editor.advance(deadlineAt - Date.now());
    for (const [callback, until] of timers) if (until <= deadlineAt) callback();
    await new Promise(setImmediate);
    const receipt = () => journal.get({ requestId: 'slow', runProjectId: PROJECT });
    assert.equal(receipt().state, 'completed');
    const result = await pending;
    assert.equal(result.skipped[0].result.failure.code, 'target_file_open_failed');
    assert.equal(result.skipped[0].result.failure.evidence.writeStarted, false);
    const next = await journal.apply({ writebackRequestId: 'next', runProjectId: PROJECT, operations: [] });
    assert.equal(next.ok, true);
    if (settlement !== 'never' && settlement !== 'initial') {
      editor.setActive(editor.target);
      finish(new Error('late settlement'));
      await new Promise(setImmediate);
    }
    assert.equal(calls, 1);
    assert.deepEqual(editor.writes, []);
    assert.deepEqual(receipt().result, result);
  }
});

test('D1: a contradictory overlay batch never reaches the mirror or its baseline', async t => {
  const path = require('node:path');
  const Mirror = require('../native-host/src/mirrorWorkspace');
  const rootDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'document-provenance-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const files = [{ path: 'main.tex', content: 'document body\n' }, { path: 'sample.bib', content: '@book{reference}\n' }];
  const mirror = await Mirror.syncOverleafToMirror({ projectId: PROJECT, rootDir,
    project: { files, capabilities: { fullProjectSnapshot: true } } });
  const baseline = fs.readFileSync(mirror.baselinePath);
  const good = { path: 'sample.bib', content: '@book{legitimate unsaved edit}\n' };
  const bad = { path: 'main.tex', content: files[1].content };
  await assert.rejects(Mirror.applyFileOverlays({ projectId: PROJECT, rootDir, overlays: [
    good, bad
  ] }), { code: 'document_identity_mismatch' });
  const overlays = [{ ...good, documentIdentity: evidence(good.path, good.path, good.content) },
    { ...bad, documentIdentity: evidence(bad.path, 'sample.bib', bad.content) }];
  await assert.rejects(Mirror.applyFileOverlays({ projectId: PROJECT, evidenceProjectId: PROJECT, rootDir, overlays }),
    { code: 'document_identity_mismatch' });
  await assert.rejects(Mirror.syncOverleafToMirror({ projectId: PROJECT, evidenceProjectId: PROJECT, rootDir,
    project: { id: PROJECT, files: overlays, capabilities: { fullProjectSnapshot: true } } }), { code: 'document_identity_mismatch' });
  for (const invalid of [null, { version: 2 }, { projectId: 'other-project' }, { path: 'other.tex' },
    { documentId: idFor('main.tex').toUpperCase() }, { contentSha256: '0'.repeat(64) }]) {
    const documentIdentity = invalid === null ? null : { ...overlays[0].documentIdentity, ...invalid };
    await assert.rejects(Mirror.applyFileOverlays({ projectId: PROJECT, evidenceProjectId: PROJECT, rootDir,
      overlays: [{ ...overlays[0], documentIdentity }] }), { code: 'document_identity_mismatch' });
    await assert.rejects(Mirror.syncOverleafToMirror({ projectId: PROJECT, evidenceProjectId: PROJECT, rootDir,
      project: { id: PROJECT, files: [{ ...overlays[0], documentIdentity }], capabilities: { fullProjectSnapshot: true } } }),
    { code: 'document_identity_mismatch' });
  }
  await assert.rejects(Mirror.applyFileOverlays({ projectId: PROJECT, rootDir, overlays: [overlays[0]] }),
    { code: 'document_identity_mismatch' }, 'missing raw request identity cannot validate evidence');
  for (const file of files) assert.equal(fs.readFileSync(path.join(mirror.workspacePath, file.path), 'utf8'), file.content);
  assert.deepEqual(fs.readFileSync(mirror.baselinePath), baseline);
});

test('D1: a persistent same-path report with another document mounted never dispatches', async t => {
  const initial = { 'sample.bib': '@book{reference}\n', 'main.tex': 'document body\n' };
  const h = harness(t, initial, { stuckEditor: true, reportedPath: 'main.tex' });
  // An insertion outside the differing envelope can pass freshness alone.
  const result = await h.apply(h.snapshot().files, [{ type: 'edit', path: 'main.tex',
    patches: [{ from: initial['main.tex'].length, to: initial['main.tex'].length, expected: '', insert: '% addition\n' }] }]);
  assert.equal(result.ok, false);
  assert.equal(result.skipped[0].result.failure.code, 'document_identity_mismatch');
  assert.equal(result.skipped[0].result.failure.changedDocument, false);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(Object.fromEntries(h.files), initial);
});

test('a cleared editor beside an empty sibling reaches the snapshot and Native overlay as empty text', async t => {
  const Tree = require('../extension/src/page/treeOperations');
  const Snapshot = require('../extension/src/page/snapshotRouter');
  const Mirror = require('../native-host/src/mirrorWorkspace');
  const path = require('node:path');
  const rootDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'document-empty-overlay-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const original = 'Original manuscript paragraph. '.repeat(8) + '\n';
  // Stored ZIP response containing main.tex (original) and empty.tex (empty).
  const zip = Buffer.from('UEsDBBQAAAAAAORYW13sZkCJ+QAAAPkAAAAIAAAAbWFpbi50ZXhPcmlnaW5hbCBtYW51c2NyaXB0IHBhcmFncmFwaC4gT3JpZ2luYWwgbWFudXNjcmlwdCBwYXJhZ3JhcGguIE9yaWdpbmFsIG1hbnVzY3JpcHQgcGFyYWdyYXBoLiBPcmlnaW5hbCBtYW51c2NyaXB0IHBhcmFncmFwaC4gT3JpZ2luYWwgbWFudXNjcmlwdCBwYXJhZ3JhcGguIE9yaWdpbmFsIG1hbnVzY3JpcHQgcGFyYWdyYXBoLiBPcmlnaW5hbCBtYW51c2NyaXB0IHBhcmFncmFwaC4gT3JpZ2luYWwgbWFudXNjcmlwdCBwYXJhZ3JhcGguIApQSwMEFAAAAAAA5FhbXQAAAAAAAAAAAAAAAAkAAABlbXB0eS50ZXhQSwECFAMUAAAAAADkWFtd7GZAifkAAAD5AAAACAAAAAAAAAAAAAAAgAEAAAAAbWFpbi50ZXhQSwECFAMUAAAAAADkWFtdAAAAAAAAAAAAAAAACQAAAAAAAAAAAAAAgAEfAQAAZW1wdHkudGV4UEsFBgAAAAACAAIAbQAAAEYBAAAAAA==', 'base64');
  let clock = 1000;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200,
    headers: { get: () => 'application/zip' },
    arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) }));
  const win = { location: { pathname: '/project/' + PROJECT, origin: 'https://fixture.invalid',
    href: 'https://fixture.invalid/project/' + PROJECT }, CodexOverleafProjectFiles: Files,
    setTimeout(fn, ms) { if (ms < 1000) { clock += ms; queueMicrotask(fn); } return 1; }, clearTimeout() {} };
  win._ide = { project: { _id: PROJECT, rootFolder: projectTree(['main.tex', 'empty.tex']) } };
  const doc = { toString: () => '', length: 0 };
  const view = { state: { doc, values: [{ ranges: { docId: idFor('main.tex'), changes: [], comments: [] }, threads: {} }] }, dispatch() {} };
  const tree = Tree.create({ window: win, document: { querySelectorAll: () => [] },
    getCodeMirrorEditorView: () => view,
    getActiveFilePathFromEditorStore: () => 'main.tex', readActiveEditorText: () => '',
    getActiveEditorIdentity: () => ({ type: 'codemirror-view', view, doc }) });
  const snapshot = await Snapshot.create({ window: win, treeOperations: tree }).buildProjectSnapshot({ zipOnly: true });
  const cleared = snapshot.files.find(file => file.path === 'main.tex');
  assert.equal(cleared.content, '');
  assert.equal(cleared.source, 'active-editor');
  assert.deepEqual(snapshot.capabilities.skipped, []);
  assert.equal(snapshot.files.find(file => file.path === 'empty.tex').content, '');

  const mirror = await Mirror.syncOverleafToMirror({ projectId: PROJECT, rootDir, project: {
    files: [{ path: 'main.tex', content: original }, { path: 'empty.tex', content: '' }],
    capabilities: { fullProjectSnapshot: true } } });
  const overlays = contentOverlayTransport(snapshot);
  assert.equal(overlays.length, 1);
  assert.deepEqual(overlays[0].documentIdentity, evidence('main.tex', 'main.tex', ''));
  await Mirror.applyFileOverlays({ projectId: PROJECT, evidenceProjectId: PROJECT, rootDir, overlays });
  for (const filePath of ['main.tex', 'empty.tex']) {
    assert.equal(fs.readFileSync(path.join(mirror.workspacePath, filePath), 'utf8'), '');
    assert.equal(JSON.parse(fs.readFileSync(mirror.baselinePath)).files.find(file => file.path === filePath).content, '');
  }
});

test('an edit equal to a sibling baseline retains its own similar provenance through Page and Native', async t => {
  const Mirror = require('../native-host/src/mirrorWorkspace');
  const path = require('node:path');
  const base = '\\section{Methods}\n' + 'We present a carefully controlled experiment.\n'.repeat(12);
  const revised = base.replace('controlled', 'repeated');
  const files = [{ path: 'main.tex', content: base }, { path: 'backup.tex', content: revised }];
  const h = harness(t, { 'main.tex': revised, 'backup.tex': revised });
  const result = await h.apply(files, [{ type: 'edit', path: 'main.tex',
    patches: [{ from: 0, to: 0, expected: '', insert: '% requested\n' }] }]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(h.files.get('main.tex'), '% requested\n' + revised);
  assert.equal(result.applied[0].result.verifiedContent, '% requested\n' + revised);
  assert.deepEqual(h.writes, ['main.tex']);

  const rootDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'document-similar-overlay-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const mirror = await Mirror.syncOverleafToMirror({ projectId: PROJECT, rootDir,
    project: { files, capabilities: { fullProjectSnapshot: true } } });
  const overlays = contentOverlayTransport({ id: PROJECT, activePath: 'main.tex', files: [
    { path: 'main.tex', content: revised, source: 'active-editor', documentIdentity: evidence('main.tex', 'main.tex', revised) }
  ] });
  await Mirror.applyFileOverlays({ projectId: PROJECT, evidenceProjectId: PROJECT, rootDir, overlays });
  assert.equal(fs.readFileSync(path.join(mirror.workspacePath, 'main.tex'), 'utf8'), revised);
  assert.equal(JSON.parse(fs.readFileSync(mirror.baselinePath)).files.find(file => file.path === 'main.tex').content, revised);

  const previous = 'Entirely unrelated previous draft.';
  const rewritten = harness(t, { 'main.tex': previous, 'backup.tex': revised });
  const sequential = await rewritten.apply(rewritten.snapshot().files, [
    { type: 'edit', path: 'main.tex', replaceAll: revised },
    { type: 'edit', path: 'main.tex', replaceAll: revised + '% next edit\n' }
  ]);
  assert.equal(sequential.ok, true, JSON.stringify(sequential));
  assert.equal(rewritten.files.get('main.tex'), revised + '% next edit\n');
  assert.equal(rewritten.files.get('backup.tex'), revised);
  assert.deepEqual(rewritten.writes, ['main.tex', 'main.tex']);
  await Mirror.syncOverleafToMirror({ projectId: PROJECT, rootDir, project: {
    files: [{ path: 'main.tex', content: previous }, files[1]], capabilities: { fullProjectSnapshot: true } } });
  await Mirror.applyFileOverlays({ projectId: PROJECT, evidenceProjectId: PROJECT, rootDir, overlays });
  assert.equal(fs.readFileSync(path.join(mirror.workspacePath, 'main.tex'), 'utf8'), revised);

  // Full snapshots retain Page's evidence-free admission. The saved target
  // reference may have been replaced by its editor overlay before transport.
  const fallbackProject = { id: PROJECT, files: [
    { path: 'main.tex', content: revised, source: 'active-editor' },
    { path: 'backup.tex', content: revised, source: 'overleaf-zip' }
  ], capabilities: { fullProjectSnapshot: true } };
  const first = await Mirror.syncOverleafToMirror({ projectId: PROJECT + '-first-sync', evidenceProjectId: PROJECT,
    rootDir, project: fallbackProject });
  for (const file of fallbackProject.files)
    assert.equal(fs.readFileSync(path.join(first.workspacePath, file.path), 'utf8'), revised);
  const fresh = { ...fallbackProject, files: [...fallbackProject.files,
    { path: 'copy.tex', content: revised, source: 'active-editor', documentIdentity: evidence('copy.tex', 'copy.tex', revised) }] };
  const merged = require('../extension/src/content/writebackController').mergeVerifiedAppliedFiles(fresh, fallbackProject,
    { applied: [{ operation: { type: 'create', path: 'copy.tex', content: revised },
      result: { ok: true, verified: true, verifiedContent: revised } }] });
  const refreshed = await Mirror.syncOverleafToMirror({ projectId: PROJECT + '-first-sync', evidenceProjectId: PROJECT,
    rootDir, project: merged });
  assert.equal(fs.readFileSync(path.join(refreshed.workspacePath, 'copy.tex'), 'utf8'), revised);
  assert.equal(JSON.parse(fs.readFileSync(refreshed.baselinePath)).files.find(file => file.path === 'copy.tex').content, revised);
});

test('mounted identity survives equal-text switches while stale cache, dispatch and readback bindings cannot succeed', async t => {
  const Snapshot = require('../extension/src/page/snapshotRouter');
  const Cache = require('../extension/src/page/overleafProjectSnapshot');
  let clock = 1000, active = 'b.tex', hint = 'b.tex', mountAt = 1450;
  const state = name => ({ doc: { length: 4, toString: () => 'same' },
    values: [{ ranges: { docId: idFor(name), changes: [], comments: [] }, threads: {} }] });
  const view = { state: state('a.tex'), dispatch() {} };
  t.mock.method(Date, 'now', () => clock);
  const win = { location: { pathname: '/project/' + PROJECT, origin: 'https://fixture.invalid' },
    _ide: { project: { _id: PROJECT, rootFolder: projectTree(['a.tex', 'b.tex']) } },
    overleaf: { unstable: { store: { get: key => key === 'editor.open_doc_id' ? idFor(hint) : undefined } } },
    CodexOverleafProjectFiles: Files,
    setTimeout(fn, ms) { clock += ms; if (mountAt && clock >= mountAt) { view.state = state('b.tex'); mountAt = 0; } queueMicrotask(fn); return 1; },
    clearTimeout() {} };
  const tree = Tree.create({ window: win, document: { querySelectorAll: () => [] }, normalizePath: Files.normalizeSafeProjectPath,
    getCodeMirrorEditorView: () => view, getActiveFilePathFromEditorStore: () => active,
    getActiveEditorIdentity: () => ({ type: 'codemirror-view', view, state: view.state, doc: view.state.doc }),
    readActiveEditorText: () => view.state.doc.toString() });
  assert.equal(tree.captureEditorDocument({ path: active }).identityState, 'unavailable');
  const ready = await tree.waitForActiveEditorText(active, 1500, { allowEmpty: true, notSignature: tree.contentSignature('same') });
  assert.equal(ready.ok, true);
  assert.equal(ready.documentIdentity.documentId, idFor('b.tex'));
  assert.ok(clock >= 1750, 'the mounted logical document must settle, even when bytes are identical');

  const snapshotRouter = Snapshot.create({ window: win, treeOperations: tree });
  let finish, captured, builds = 0;
  const built = new Promise(resolve => { captured = resolve; });
  const pending = new Promise(resolve => { finish = resolve; });
  const cache = Cache.create({ window: win, ...tree,
    getSnapshotEditorCaptures: snapshotRouter.getSnapshotEditorCaptures,
    async buildProjectSnapshot(params) { builds++; const result = await snapshotRouter.buildProjectSnapshot(params); captured(); await pending; return result; }
  });
  const params = { preferLightweight: true, allowZipFallback: false, allowEditorNavigation: false, restrictToRequestedPathsOnly: true };
  const first = cache.getProjectSnapshot(params), second = cache.getProjectSnapshot(params);
  await built;
  active = hint = 'a.tex'; view.state = state('a.tex'); finish();
  for (const snapshot of await Promise.all([first, second])) {
    assert.equal(snapshot.files.length, 0);
    assert.equal(snapshot.capabilities.fullProjectSnapshot, false);
  }
  assert.equal(builds, 1);
  const fresh = await cache.getProjectSnapshot({ ...params, force: true });
  assert.equal(fresh.files[0].documentIdentity.documentId, idFor('a.tex'));
  const reused = await cache.getProjectSnapshot(params);
  assert.equal(reused.files[0].documentIdentity.documentId, idFor('a.tex'));
  assert.equal(builds, 2);

  let opened = false;
  const dispatch = harness(t, { 'main.tex': 'same', 'other.tex': 'same' }, {
    onOpen() { opened = true; }, onReviewState(h) { if (opened) h.setActive('other.tex'); }
  });
  const blocked = await dispatch.apply(dispatch.snapshot().files, [{ type: 'edit', path: 'main.tex', replaceAll: 'after' }]);
  assert.equal(blocked.skipped[0].result.failure.code, 'document_identity_mismatch');
  assert.deepEqual(dispatch.writes, []);
  const readback = harness(t, { 'main.tex': 'before', 'other.tex': 'after' }, { afterDispatch: h => h.setActive('other.tex') });
  const unverified = await readback.apply(readback.snapshot().files, [{ type: 'edit', path: 'main.tex', replaceAll: 'after' }]);
  assert.deepEqual(readback.writes, ['main.tex']);
  assert.equal(unverified.skipped[0].result.failure.code, 'write_observed_mismatch');
  assert.equal(unverified.skipped[0].result.failure.changedDocument, true);

  let openedAt;
  const slow = harness(t, { 'a.tex': 'same', 'b.tex': 'same' }, { stuckEditor: true, settleMs: 1200,
    onOpen() { openedAt = Date.now(); }, onDelay(h) { if (Date.now() - openedAt >= 1300) h.setActive('b.tex'); } });
  const switched = await slow.apply(slow.snapshot().files, [{ type: 'edit', path: 'b.tex', replaceAll: 'after' }]);
  assert.equal(switched.ok, true);
  assert.deepEqual(slow.writes, ['b.tex']);
  assert.equal(slow.files.get('a.tex'), 'same');

  let writtenAt;
  const returning = harness(t, { 'main.tex': 'before', 'other.tex': 'after' }, {
    afterDispatch(h) { writtenAt = Date.now(); h.setActive('other.tex'); },
    onDelay(h) { if (writtenAt !== undefined && Date.now() - writtenAt >= 450) h.setActive('main.tex'); }
  });
  const recovered = await returning.apply(returning.snapshot().files, [{ type: 'edit', path: 'main.tex', replaceAll: 'after' }]);
  assert.equal(recovered.ok, true);
  assert.deepEqual(returning.writes, ['main.tex']);
});

test('unavailable ranges and stale navigation hints use the bounded strict fallback without granting identity', async t => {
  let clock = 1000;
  t.mock.method(Date, 'now', () => clock);
  const text = '@book{reference}\n';
  const view = { state: { doc: { toString: () => text, length: text.length }, values: [] }, dispatch() {} };
  const win = { location: { pathname: '/project/' + PROJECT }, CodexOverleafProjectFiles: Files,
    _ide: { project: { _id: PROJECT, rootFolder: projectTree(['main.tex', 'sample.bib']) }, editor: {} },
    setTimeout(fn, ms) { clock += ms; queueMicrotask(fn); return 1; }, clearTimeout() {} };
  const tree = Tree.create({ window: win, document: { querySelectorAll: () => [] },
    getCodeMirrorEditorView: () => view, readActiveEditorText: () => text,
    getActiveFilePathFromEditorStore: () => 'main.tex',
    getActiveEditorIdentity: () => ({ type: 'codemirror-view', view, doc: view.state.doc }) });
  for (const staleRanges of [false, true]) {
    view.state.values = staleRanges ? [{ ranges: { docId: idFor('main.tex'), changes: [], comments: [] }, threads: {} }] : [];
    win._ide.editor.open_doc_id = staleRanges ? idFor('sample.bib') : '';
    assert.equal(tree.captureEditorDocument({ path: 'main.tex' }).identityState, 'unavailable');
    const startedAt = clock;
    const rejected = await tree.waitForActiveEditorText('main.tex', 900, {
      references: new Map([['main.tex', 'document body\n'], ['sample.bib', text]]) });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'document_identity_mismatch');
    assert.equal(clock - startedAt, 900, 'a conflict must retain the caller navigation deadline');
    if (staleRanges) {
      const equal = await tree.waitForActiveEditorText('main.tex', 1500, { references: new Map([['main.tex', text]]) });
      assert.equal(equal.ok, false, 'persistent conflicting signals cannot be excused by equal baseline bytes');
      assert.equal(equal.code, 'document_identity_mismatch');
      const mismatch = harness(t, { 'main.tex': text, 'sample.bib': text });
      mismatch.win._ide.editor = { open_doc_id: idFor('sample.bib') };
      const writeStartedAt = Date.now();
      const write = await mismatch.apply(mismatch.snapshot().files, [{ type: 'edit', path: 'main.tex', replaceAll: 'changed' }]);
      assert.equal(write.skipped[0].result.failure.code, 'document_identity_mismatch');
      assert.equal(write.skipped[0].result.failure.evidence.identityReason, 'navigation_conflict');
      assert.deepEqual(mismatch.writes, []);
      // The caller deadline bounds each attempt; the conflict gets the single reopen.
      assert.equal(Date.now() - writeStartedAt, 9000 + 1200 + 19000);
      t.mock.method(Date, 'now', () => clock);
    }
  }
  view.state.values = []; win._ide.editor.open_doc_id = '';
  const before = clock;
  const admitted = await tree.waitForActiveEditorText('main.tex', 1500, { references: new Map([['main.tex', text]]) });
  assert.equal(admitted.ok, true);
  assert.equal(admitted.identityState, 'fallback');
  assert.equal(admitted.documentIdentity, undefined);
  assert.ok(clock - before >= Tree.ACTIVE_EDITOR_STABILITY_MS);
});

test('a stale legacy hint or detached view cannot block identity that the store hint and ranges confirm', async t => {
  let clock = 1000;
  t.mock.method(Date, 'now', () => clock);
  const text = 'body\n';
  const ranges = name => [{ ranges: { docId: idFor(name), changes: [], comments: [] }, threads: {} }];
  const live = { dom: { isConnected: true }, state: { doc: { toString: () => text, length: text.length }, values: ranges('main.tex') },
    dispatch() {} };
  const detached = { dom: { isConnected: false }, state: { ...live.state, values: ranges('sample.bib') }, dispatch() {} };
  let views = [live], store = {};
  const win = { location: { pathname: '/project/' + PROJECT }, CodexOverleafProjectFiles: Files,
    _ide: { project: { _id: PROJECT, rootFolder: projectTree(['main.tex', 'sample.bib']) },
      editor: { open_doc_id: idFor('sample.bib') } },
    overleaf: { unstable: { store: { get: key => store[key] } } },
    setTimeout(fn, ms) { clock += ms; queueMicrotask(fn); return 1; }, clearTimeout() {} };
  const tree = Tree.create({ window: win, document: { querySelectorAll: () => [] },
    getCodeMirrorEditorViews: () => views, readActiveEditorText: () => text, getActiveFilePathFromEditorStore: () => 'main.tex',
    getActiveEditorIdentity: () => ({ type: 'codemirror-view', view: live, doc: live.state.doc }) });
  const capture = () => tree.captureEditorDocument({ path: 'main.tex' });
  assert.equal(capture().reason, 'navigation_conflict', 'without a store hint the legacy ID still vetoes');
  store = { 'editor.open_doc_id': idFor('main.tex') };
  const admitted = capture();
  assert.equal(admitted.ok, true);
  assert.equal(admitted.documentIdentity.documentId, idFor('main.tex'));
  assert.equal(admitted.legacyHintIgnored, true);
  const ready = await tree.waitForActiveEditorText('main.tex', 1500);
  assert.equal(ready.identityState, 'match');
  assert.equal(ready.documentIdentity.documentId, idFor('main.tex'));
  for (const hints of [{ 'editor.open_doc_id': idFor('sample.bib') },
    { 'editor.open_doc_id': idFor('main.tex'), 'editor.openDocId': idFor('sample.bib') }]) {
    store = hints;
    assert.equal(capture().reason, 'navigation_conflict');
  }
  store = { 'editor.open_doc_id': idFor('main.tex') };
  live.state.values = ranges('sample.bib');
  assert.equal(capture().reason, 'navigation_conflict', 'stale ranges still conflict with the store hint');
  live.state.values = ranges('main.tex');
  views = [detached, live];
  assert.equal(capture().ok, true, 'a detached view is not a mounted editor');
  views = [live, { ...live, state: { ...live.state } }];
  assert.equal(capture().reason, 'identity_ambiguous', 'two connected views stay ambiguous');

  // The page-load document is written first; the legacy ID then lags behind the store.
  const initial = { 'Figures/figure.tex': 'figure body', 'main.tex': 'main body' };
  let opened = 'Figures/figure.tex';
  const h = harness(t, initial, { onOpen(_api, path) { opened = path; } });
  h.win._ide.editor = { open_doc_id: idFor('Figures/figure.tex') };
  h.win.overleaf = { unstable: { store: { get: key => key === 'editor.open_doc_id' ? idFor(opened) : undefined } } };
  const result = await h.apply(h.snapshot().files, [{ type: 'edit', path: 'Figures/figure.tex', replaceAll: 'figure new' },
    { type: 'edit', path: 'main.tex', replaceAll: 'main new' }]);
  assert.equal(result.ok, true, JSON.stringify(result.skipped));
  assert.deepEqual(h.writes, ['Figures/figure.tex', 'main.tex']);
  assert.equal(h.files.get('main.tex'), 'main new');
});

test('D1: a legitimate same-file write rebases over unsaved editor changes', async t => {
  const base = 'header\nbody\nend\n', unsaved = '% unsaved\n' + base;
  const h = harness(t, { 'main.tex': unsaved, 'sample.bib': '@book{reference}\n' });
  const intended = base.replace('end', 'END');
  const result = await h.apply([{ path: 'main.tex', content: base }, { path: 'sample.bib', content: '@book{reference}\n' }],
    [{ type: 'edit', path: 'main.tex', patches: computeTextPatches(base, intended) }]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(h.writes, ['main.tex']);
  assert.equal(h.files.get('main.tex'), '% unsaved\n' + intended);
  assert.equal(result.applied[0].result.verifiedContent, '% unsaved\n' + intended);
});

test('a changed project identity blocks the Page mutation', async t => {
  const h = harness(t, { 'main.tex': 'original' });
  h.win._ide.project._id = 'other-project';
  const result = await h.apply(h.snapshot().files, [{ type: 'edit', path: 'main.tex', replaceAll: 'new' }]);
  assert.equal(result.ok, false);
  assert.equal(h.files.get('main.tex'), 'original');
  assert.deepEqual(h.writes, []);
});

test('an editor readback mismatch cannot become a successful write', async t => {
  for (const rebased of [false, true]) {
    const h = harness(t, { 'main.tex': rebased ? 'manual\noriginal' : 'original' }, { corruptWrite: true });
    const operations = [{ type: 'edit', path: 'main.tex', ...(rebased
      ? { patches: [{ from: 4, to: 4, expected: '', insert: 'probe' }] } : { replaceAll: 'new' }) }];
    const result = await h.apply([{ path: 'main.tex', content: 'original' }], operations);
    assert.equal(result.ok, false);
    assert.equal(result.applied.length, 0);
    assert.equal(result.skipped[0].result.failure.changedDocument, true);
    assert.equal(writeOutcome(operations, result).kind, 'check-overleaf');
  }
});

test('Track Accept uses persisted ownership after refresh and preserves text and unrelated changes', async t => {
  const content = 'before edited\n';
  const h = harness(t, { 'main.tex': content }, { changes: { 'main.tex': [
    { id: 'owned', op: { p: 6, i: ' edited' } }, { id: 'collaborator', op: { p: 0, d: 'removed text' } }
  ] } });
  const owned = h.refs().filter(ref => ref.id === 'owned');
  const unrelated = h.refs().filter(ref => ref.id === 'collaborator');
  assert.equal(owned.length, 1);
  const checkpoint = JSON.parse(JSON.stringify({ runProjectId: PROJECT, trackedChanges: owned,
    expectedFiles: [{ path: 'main.tex', content: 'before\n' }],
    postFiles: [{ path: 'main.tex', content }] }));
  const accepted = await h.router.acceptTrackedChanges(checkpoint);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(h.files.get('main.tex'), content);
  assert.deepEqual(h.refs(), unrelated);
  assert.deepEqual(h.writes, [], 'Accept cannot rewrite the document to clear unrelated tracking');
});

const Reviewing = require('../extension/src/shared/reviewing');
const Failures = require('../extension/src/shared/failureReasons');
const Snapshots = require('../extension/src/shared/runExecutionSnapshot');
const State = require('../extension/src/shared/sessionState');
const Migration = require('../extension/src/shared/storageMigration');
const fs = require('node:fs');
const vm = require('node:vm');

// Minimal external DOM fixture. Production owns modal detection, polling, dismissal,
// dialog choices and policy. Real selector matching still needs browser acceptance.
function reviewingDom() {
  class Element extends EventTarget {
    constructor(tag, doc) { super(); this.tagName = tag; this.ownerDocument = doc; this.children = []; this.dataset = {}; this.attrs = {}; this.isConnected = true; }
    append(...children) { this.children.push(...children); for (const child of children) child.parent = this; }
    setAttribute(key, value) { this.attrs[key] = value; }
    getAttribute(key) { return this.attrs[key]; }
    getClientRects() { return this.isConnected ? [{}] : []; }
    closest() { return this.modal || null; }
    querySelector(selector) { return selector.includes('.modal-header') ? this.closeButton : null; }
    remove() { this.isConnected = false; if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
    click() { this.dispatchEvent(new Event('click')); }
    focus() { this.ownerDocument.activeElement = this; }
    showModal() {}
    close() { this.dispatchEvent(new Event('close')); }
  }
  const doc = new EventTarget();
  doc.createElement = tag => new Element(tag, doc);
  doc.defaultView = { getComputedStyle: () => ({}), KeyboardEvent: class extends Event { constructor(type, props) { super(type); this.key = props.key; } } };
  const panel = doc.createElement('aside'), modal = doc.createElement('div'), body = doc.createElement('div');
  body.modal = modal;
  modal.isConnected = false;
  modal.closeButton = doc.createElement('button');
  modal.closeButton.addEventListener('click', () => { modal.isConnected = false; });
  doc.querySelectorAll = () => modal.isConnected ? [body] : [];
  const globals = { window: {}, document: doc, setTimeout, clearTimeout, setInterval, clearInterval };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/panelRenderer'), 'utf8'), globals);
  const confirm = globals.window.CodexOverleafPanelRenderer.createConfirmController({ getPanel: () => panel });
  return { doc, panel, modal, confirm, buttons: () => panel.children[0].children[0].children[2].children };
}
function pageModeFixture(dom, { existingModal = false, escapeOnly = false } = {}) {
  let clicks = 0, menuOpen = false;
  dom.modal.isConnected = existingModal;
  if (escapeOnly) {
    dom.modal.closeButton = null;
    dom.modal.addEventListener('keydown', event => { if (event.key === 'Escape') dom.modal.isConnected = false; });
  }
  const control = {}, option = {};
  const deps = { document: dom.doc, assertCurrent() {}, delay: async () => {},
    getState: () => ({ reviewing: { ok: false } }), isConfirmed: () => false,
    findControls: () => [control], findOption: () => menuOpen ? option : null,
    click(node) { clicks++; if (node === control) menuOpen = true; else dom.modal.isConnected = true; },
    buildFailure: (code, overrides) => ({ ...Failures.normalizeFailureReason({ code }), ...overrides }) };
  return { toggle: () => Reviewing.toggleMode(true, { waitMs: 240 }, deps), clicks: () => clicks, deps };
}

test('Page mode activation stops at the upgrade modal, dismisses only it and preserves the canonical failure', async () => {
  for (const options of [{}, { existingModal: true }, { escapeOnly: true }]) {
    const dom = reviewingDom(), page = pageModeFixture(dom, options);
    const creator = require('../extension/src/page/textFileCreator').create({
      window: {}, document: dom.doc, treeOperations: {},
      findUpgradeModal: () => Reviewing.findUpgradeModal(dom.doc), ensureReviewing: page.toggle,
      collectElements() { throw new Error('An existing paywall must be handled before editor preparation'); }
    });
    const result = options.existingModal ? await creator.ensureWriteMode(true, { runProjectId: PROJECT }) : await page.toggle();
    assert.equal(result.code, 'reviewing_unavailable');
    assert.deepEqual(result.evidence, { upgradeModal: true, dismissed: true });
    assert.equal(result.failure.stage, 'reviewing');
    assert.equal(result.failure.retryable, false);
    assert.equal(result.failure.changedDocument, false);
    assert.equal(page.clicks(), options.existingModal ? 0 : 2);
    assert.equal(dom.modal.isConnected, false);
    assert.equal(dom.panel.isConnected, true);
  }
});

test('a Page upgrade failure reaches each blocked write unchanged and never mutates document bytes', async t => {
  const dom = reviewingDom(), page = pageModeFixture(dom, { existingModal: true });
  // No working close control: failure must retain the unsuccessful dismissal evidence.
  dom.modal.closeButton = null;
  const pageResult = await page.toggle();
  assert.equal(pageResult.evidence.dismissed, false);
  const h = harness(t, { 'main.tex': 'original' }, { ensureReviewing: async params => {
    assert.equal(params.runProjectId, PROJECT);
    return pageResult;
  } });
  const result = await h.apply(h.snapshot().files, [{ type: 'edit', path: 'main.tex', replaceAll: 'new' }], { requireReviewing: true });
  assert.equal(result.ok, false);
  assert.equal(result.skipped[0].result.code, 'reviewing_unavailable');
  assert.deepEqual(result.skipped[0].result.evidence, pageResult.evidence);
  assert.deepEqual(result.skipped[0].result.failure, pageResult.failure);
  assert.deepEqual(h.writes, []);
  assert.equal(page.clicks(), 0);
});

const policyChoices = [{ value: 'continue', label: 'Continue' }, { value: 'disable', label: 'Disable' }, { value: 'cancel', label: 'Cancel' }];

test('unavailable Track Cancel, dismissal and timeout do not dispatch a write or lower the run policy', async t => {
  const h = harness(t, { 'main.tex': 'original' });
  for (const choice of ['cancel', 'dismiss', 'timeout']) {
    const dom = reviewingDom(), page = pageModeFixture(dom);
    let snapshot = Snapshots.create({ mode: 'auto', requireReviewing: true });
    let lowers = 0;
    const result = await Reviewing.resolveWritePolicy({ requireReviewing: true }, {
      assertCurrent() {}, ensureMode: page.toggle, observe() {}, applyUntracked() { lowers++; },
      choose: () => {
        const promise = dom.confirm.show({ choices: policyChoices, timeoutMs: choice === 'timeout' ? 5 : 1000 });
        if (choice === 'cancel') dom.buttons()[2].click();
        if (choice === 'dismiss') dom.confirm.dismiss();
        return promise;
      }
    });
    if (result.ok) await h.apply(h.snapshot().files, [{ type: 'edit', path: 'main.tex', replaceAll: 'new' }]);
    assert.equal(result.code, 'reviewing_unavailable');
    assert.equal(snapshot.requireReviewing, true);
    assert.equal(lowers, 0);
    assert.equal(dom.confirm.isOpen(), false);
  }
  assert.deepEqual(h.writes, []);
  assert.equal(h.files.get('main.tex'), 'original');
});

test('an explicit untracked choice persists the effective policy and keeps an ordinary recoverable Undo checkpoint', async t => {
  const h = harness(t, { 'main.tex': 'original' }), before = h.snapshot();
  const dom = reviewingDom(), page = pageModeFixture(dom);
  let snapshot = Snapshots.create({ mode: 'auto', requireReviewing: true });
  const record = { id: 'untracked-run', ...Snapshots.toRunCompatibilityTuple(snapshot) };
  const submitted = snapshot, view = { recordId: record.id, executionSnapshot: snapshot };
  const checks = [];
  const result = await Reviewing.resolveWritePolicy({ requireReviewing: true }, {
    assertCurrent() {}, observe() {},
    ensureMode: required => { checks.push(required); return required ? page.toggle() : { ok: true }; },
    choose: () => {
      const promise = dom.confirm.show({ choices: policyChoices });
      dom.buttons()[0].click(); return promise;
    },
    applyUntracked(choice) { snapshot = Snapshots.applyUntrackedDecision(view, record, choice); }
  });
  assert.equal(result.ok, true);
  assert.equal(result.requireReviewing, false);
  assert.deepEqual(checks, [true, false]);
  assert.equal(submitted.requireReviewing, true);
  assert.equal(view.executionSnapshot.requireReviewing, false);
  assert.equal(record.requireReviewing, false);
  const restoredPolicy = State.normalizePanelState({ activeSessionId: 's', sessions: [{ id: 's', runs: [record] }] }).runs[0].executionSnapshot;
  assert.equal(restoredPolicy.requireReviewing, false);
  const applied = await h.apply(before.files, [{ type: 'edit', path: 'main.tex', replaceAll: 'new' }], {
    requireReviewing: restoredPolicy.requireReviewing, requireEditing: !restoredPolicy.requireReviewing
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const checkpoint = JSON.parse(JSON.stringify(Undo.buildUndoCheckpoint(before, applied.applied.map(entry => entry.operation))));
  assert.equal(checkpoint.undoOperations.length, 1);
  const undone = await h.apply(checkpoint.undoBaseFiles, Undo.buildSnapshotRestoreUndo(checkpoint).operations, { reviewingPolicy: 'no-trace-undo' });
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.equal(h.files.get('main.tex'), 'original');
});

test('run-bound choice abort or changed ownership cannot authorize an untracked write; boolean confirms stay boolean', async () => {
  const dom = reviewingDom(), abort = new AbortController();
  const pending = dom.confirm.show({ choices: policyChoices, signal: abort.signal });
  abort.abort();
  assert.equal(await pending, 'cancel');
  assert.equal(dom.confirm.isOpen(), false);
  const ordinary = dom.confirm.show();
  dom.buttons()[1].click();
  assert.equal(await ordinary, true);
  const cancelled = dom.confirm.show(); dom.confirm.dismiss(); assert.equal(await cancelled, false);
  let current = true, lowers = 0;
  await assert.rejects(Reviewing.resolveWritePolicy({ requireReviewing: true, knownUnavailable: true }, {
    assertCurrent() { if (!current) throw new Error('owner changed'); },
    ensureMode() { throw new Error('remembered unavailability must skip activation'); },
    observe() {}, choose() { current = false; return 'continue'; }, applyUntracked() { lowers++; }
  }), /owner changed/);
  assert.equal(lowers, 0);
});

test('Track capability memory scopes and expires failures; retry and positive evidence survive stale saves', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = {};
  const originalChrome = globalThis.chrome;
  t.after(() => { if (originalChrome === undefined) delete globalThis.chrome; else globalThis.chrome = originalChrome; });
  globalThis.chrome = { storage: { local: {
    async get() { return structuredClone(store); }, async set(values) { Object.assign(store, structuredClone(values)); }
  } } };
  let state = {}, projectId = 'p1';
  const globals = { window: {}, Date };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/projectSettingsCoordinator'), 'utf8'), globals);
  const coordinator = globals.window.CodexOverleafProjectSettingsCoordinator.create({
    getState: () => state, setState: next => { state = next; }, getCurrentProjectId: () => projectId, saveStateSoon() {}
  });
  coordinator.observeReviewingAvailability('unavailable', 'upgrade_modal');
  const unavailable = structuredClone(state.reviewingAvailabilityByProject);
  await Migration.savePrefs(state, 'account-a', projectId);
  const loaded = await Migration.loadPrefs('account-a', projectId);
  assert.equal(Reviewing.knownUnavailable(loaded.reviewingAvailabilityByProject.p1), true);
  assert.equal(Reviewing.knownUnavailable(loaded.reviewingAvailabilityByProject.p1, loaded.reviewingAvailabilityByProject.p1.observedAt + Reviewing.UNAVAILABLE_TTL_MS), false);
  assert.equal((await Migration.loadPrefs('account-b', projectId)).reviewingAvailabilityByProject.p1, undefined);
  assert.equal((await Migration.loadPrefs('account-a', 'p2')).reviewingAvailabilityByProject.p2, undefined);
  let activations = 0;
  const remembered = await Reviewing.resolveWritePolicy({ requireReviewing: true, knownUnavailable: true }, {
    assertCurrent() {}, ensureMode() { activations++; }, observe() {}, choose: () => 'cancel', applyUntracked() {}
  });
  assert.equal(remembered.code, 'reviewing_unavailable');
  assert.equal(activations, 0);

  // A retry is an observation, not a deletion. Even within the same millisecond
  // it must outrank the failure still held by another tab.
  coordinator.observeReviewingAvailability('unknown', 'user_retry');
  const retry = structuredClone(coordinator.getReviewingAvailability());
  assert.equal(retry.status, 'unknown');
  assert.equal(retry.evidence, 'user_retry');
  assert.ok(retry.observedAt > unavailable.p1.observedAt);
  assert.equal(Reviewing.knownUnavailable(retry), false);
  await Promise.all([
    Migration.savePrefs(state, 'account-a', projectId),
    Migration.savePrefs({ reviewingAvailabilityByProject: unavailable }, 'account-a', projectId)
  ]);
  assert.deepEqual((await Migration.loadPrefs('account-a', projectId)).reviewingAvailabilityByProject.p1, retry);

  now += 100;
  const available = await Reviewing.resolveWritePolicy({ requireReviewing: true,
    knownUnavailable: Reviewing.knownUnavailable(coordinator.getReviewingAvailability()) }, {
    assertCurrent() {}, ensureMode: async () => { activations++; return { ok: true }; },
    observe: coordinator.observeReviewingAvailability,
    choose() { throw new Error('positive evidence must not prompt'); }
  });
  assert.equal(activations, 1);
  assert.equal(available.requireReviewing, true);
  await Migration.savePrefs(state, 'account-a', projectId);
  assert.equal((await Migration.loadPrefs('account-a', projectId)).reviewingAvailabilityByProject.p1.status, 'available');
  unavailable.p1.observedAt -= 1000;
  await Migration.savePrefs({ reviewingAvailabilityByProject: unavailable }, 'account-a', projectId);
  assert.equal((await Migration.loadPrefs('account-a', projectId)).reviewingAvailabilityByProject.p1.status, 'available');

  now += 100;
  coordinator.observeReviewingAvailability('unavailable', 'upgrade_modal');
  coordinator.observeReviewingAvailability('unknown', 'user_retry');
  now += 100;
  let choices = 0;
  const stillUnavailable = await Reviewing.resolveWritePolicy({ requireReviewing: true,
    knownUnavailable: Reviewing.knownUnavailable(coordinator.getReviewingAvailability()) }, {
    assertCurrent() {}, ensureMode: async () => { activations++; return { ok: false, code: 'reviewing_unavailable' }; },
    observe: coordinator.observeReviewingAvailability,
    choose: () => { choices++; return 'cancel'; },
    applyUntracked() { throw new Error('Cancel must preserve the requested Track policy'); }
  });
  assert.equal(stillUnavailable.code, 'reviewing_unavailable');
  assert.equal(activations, 2);
  assert.equal(choices, 1);
  assert.equal(Reviewing.knownUnavailable(coordinator.getReviewingAvailability()), true);
  await Migration.savePrefs(state, 'account-a', projectId);
  await Migration.savePrefs({ reviewingAvailabilityByProject: { p1: retry } }, 'account-a', projectId);
  assert.equal((await Migration.loadPrefs('account-a', projectId)).reviewingAvailabilityByProject.p1.status, 'unavailable');
});

test('ZIP fallback retains selected text and failure evidence without replacing an incomplete project inventory', async t => {
  const Snapshot = require('../extension/src/page/snapshotRouter');
  const RunController = require('../extension/src/content/runController');
  const Mirror = require('../native-host/src/mirrorWorkspace');
  const path = require('node:path');
  const rootDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'snapshot-fallback-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  // A real stored ZIP with nested TeX files and an exact one-pixel PNG.
  const zip = Buffer.from('UEsDBBQAAAAAAGO9cV2P7U6/bgAAAG4AAAAIAAAAbWFpbi50ZXhNYWluIG1hbnVzY3JpcHQgdGV4dC4KTWFpbiBtYW51c2NyaXB0IHRleHQuCk1haW4gbWFudXNjcmlwdCB0ZXh0LgpNYWluIG1hbnVzY3JpcHQgdGV4dC4KTWFpbiBtYW51c2NyaXB0IHRleHQuClBLAwQUAAAAAABjvXFdKwtUvm4AAABuAAAAEgAAAHNlY3Rpb25zL2ludHJvLnRleEludHJvZHVjdGlvbiBzZWN0aW9uLgpJbnRyb2R1Y3Rpb24gc2VjdGlvbi4KSW50cm9kdWN0aW9uIHNlY3Rpb24uCkludHJvZHVjdGlvbiBzZWN0aW9uLgpJbnRyb2R1Y3Rpb24gc2VjdGlvbi4KUEsDBBQAAAAAAGO9cV3NvLAbaQAAAGkAAAAbAAAAc2VjdGlvbnMvbWV0aG9kL2RldGFpbHMudGV4TmVzdGVkIG1ldGhvZHMgdGV4dC4KTmVzdGVkIG1ldGhvZHMgdGV4dC4KTmVzdGVkIG1ldGhvZHMgdGV4dC4KTmVzdGVkIG1ldGhvZHMgdGV4dC4KTmVzdGVkIG1ldGhvZHMgdGV4dC4KUEsDBBQAAAAAAGO9cV2CwIvfZAAAAGQAAAASAAAAdGFibGVzL3Jlc3VsdHMudGV4UmVzdWx0cyB0YWJsZSB0ZXh0LgpSZXN1bHRzIHRhYmxlIHRleHQuClJlc3VsdHMgdGFibGUgdGV4dC4KUmVzdWx0cyB0YWJsZSB0ZXh0LgpSZXN1bHRzIHRhYmxlIHRleHQuClBLAwQUAAAAAABjvXFdi+N6nUQAAABEAAAAEQAAAHBpY3R1cmVzL3Bsb3QucG5niVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYIJQSwECFAMUAAAAAABjvXFdj+1Ov24AAABuAAAACAAAAAAAAAAAAAAAgAEAAAAAbWFpbi50ZXhQSwECFAMUAAAAAABjvXFdKwtUvm4AAABuAAAAEgAAAAAAAAAAAAAAgAGUAAAAc2VjdGlvbnMvaW50cm8udGV4UEsBAhQDFAAAAAAAY71xXc28sBtpAAAAaQAAABsAAAAAAAAAAAAAAIABMgEAAHNlY3Rpb25zL21ldGhvZC9kZXRhaWxzLnRleFBLAQIUAxQAAAAAAGO9cV2CwIvfZAAAAGQAAAASAAAAAAAAAAAAAACAAdQBAAB0YWJsZXMvcmVzdWx0cy50ZXhQSwECFAMUAAAAAABjvXFdi+N6nUQAAABEAAAAEQAAAAAAAAAAAAAAgAFoAgAAcGljdHVyZXMvcGxvdC5wbmdQSwUGAAAAAAUABQA+AQAA2wIAAAAA', 'base64');
  const source = new Map([
    ['main.tex', 'Main manuscript text.\n'.repeat(5)],
    ['sections/intro.tex', 'Introduction section.\n'.repeat(5)],
    ['sections/method/details.tex', 'Nested methods text.\n'.repeat(5)],
    ['tables/results.tex', 'Results table text.\n'.repeat(5)]
  ]);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=', 'base64');
  let zipAvailable = true;
  t.mock.method(globalThis, 'fetch', async url => {
    const filePath = [...source.keys()].find(name => String(url).endsWith('/doc/' + idFor(name)));
    if (filePath) return new Response(JSON.stringify({ content: source.get(filePath) }), { headers: { 'content-type': 'application/json' } });
    return zipAvailable ? new Response(zip, { headers: { 'content-type': 'application/zip' } }) : new Response('', { status: 503 });
  });
  const win = { location: { pathname: '/project/' + PROJECT, origin: 'https://fixture.invalid',
    href: 'https://fixture.invalid/project/' + PROJECT }, setTimeout, clearTimeout,
    btoa: value => Buffer.from(value, 'binary').toString('base64'),
    CodexOverleafProjectFiles: Files, _ide: { project: { _id: PROJECT, rootFolder: projectTree([...source.keys()]) } } };
  const tree = Tree.create({ window: win, document: { querySelectorAll: () => [], querySelector: () => null },
    getActiveFilePathFromEditorStore: () => 'main.tex' });
  const router = Snapshot.create({ window: win, treeOperations: { ...tree,
    waitForActiveEditorText: async () => ({ ok: true, text: source.get('main.tex') }),
    openFileByPath: async () => { throw new Error('Run snapshots must not navigate the editor'); }
  } });
  const callbacks = contentSnapshotCallbacks();
  const read = () => RunController.readProjectSnapshot({ projectId: PROJECT, focusFiles: ['sections/intro.tex'],
    zipTimeoutMs: 1000, sanitizeProject: callbacks.sanitizeRunProjectSnapshot,
    callPageBridge: async (method, params) => {
      assert.equal(method, 'getProjectSnapshot');
      return router.buildProjectSnapshot(params);
    } });
  const full = await read();
  assert.equal(full.capabilities.fullProjectSnapshot, true);
  assert.equal(full.capabilities.contentComplete, true);
  assert.deepEqual(full.files.map(file => file.path).sort(), [...source.keys(), 'pictures/plot.png'].sort());
  assert.deepEqual(Buffer.from(full.files.find(file => file.path === 'pictures/plot.png').contentBase64, 'base64'), png);
  const mirror = await Mirror.syncOverleafToMirror({ projectId: PROJECT, rootDir, project: {
    ...full, files: [...full.files, { path: 'obsolete.tex', content: 'Removed on the server after the previous sync.' }]
  } });
  const baseline = JSON.parse(fs.readFileSync(mirror.baselinePath));

  zipAvailable = false;
  // Every discovered path is readable, but the Page has only a partial view.
  win._ide.project.rootFolder = projectTree(['main.tex', 'sections/intro.tex']);
  const partial = await read();
  assert.equal(partial.capabilities.fullProjectSnapshot, false);
  assert.equal(partial.capabilities.contentComplete, false);
  assert.equal(partial.capabilities.requestedPathsComplete, true);
  assert.deepEqual(partial.files.map(file => file.path).sort(), ['main.tex', 'sections/intro.tex']);
  assert.ok(partial.capabilities.skipped.some(file => file.path === 'project.zip' && /503/.test(file.reason)));
  assert.ok(partial.capabilities.diagnostics.zipTiming.attempts.some(attempt => attempt.status === 503));
  const warnings = callbacks.getProjectSnapshotWarnings(partial);
  assert.ok(warnings.blocking.some(warning => /Full project snapshot/.test(warning)));
  assert.equal(RunController.canUseFocusedPartialSnapshot({ project: partial, snapshotWarnings: warnings, focusFiles: [] }), false);
  assert.equal(RunController.canUseFocusedPartialSnapshot({ project: partial, snapshotWarnings: warnings,
    focusFiles: ['sections/intro.tex'], focusFilesAreLiteral: true }), true);
  assert.equal(RunController.canUseFocusedPartialSnapshot({ project: partial, snapshotWarnings: warnings,
    focusFiles: ['tables/results.tex'], focusFilesAreLiteral: true }), false);
  const synced = await Mirror.syncOverleafToMirror({ projectId: PROJECT, rootDir, project: partial });
  assert.equal(synced.partialSnapshot, true);
  assert.equal(synced.contentComplete, false);
  assert.equal(JSON.parse(fs.readFileSync(mirror.baselinePath)).lastFullSyncAt, baseline.lastFullSyncAt);
  for (const [name, text] of source) assert.equal(fs.readFileSync(path.join(mirror.workspacePath, name), 'utf8'), text);
  assert.deepEqual(fs.readFileSync(path.join(mirror.workspacePath, 'pictures/plot.png')), png);
  assert.equal(fs.existsSync(path.join(mirror.workspacePath, 'obsolete.tex')), true);
  assert.equal(Mirror.getMirrorStatus(PROJECT, { rootDir }).exists, true, 'a previously trusted full mirror remains reusable');

  // A complete metadata tree can still lose deep records in the heuristic scan.
  win._ide.project.rootFolder = projectTree([...source.keys()]);
  const deepPartial = await read();
  assert.equal(deepPartial.capabilities.fullProjectSnapshot, false);
  assert.equal(deepPartial.files.some(file => file.path === 'sections/method/details.tex'), false);
  assert.equal(deepPartial.capabilities.diagnostics.enumerationTruncated, false);

  zipAvailable = true;
  const recovered = await Mirror.syncOverleafToMirror({ projectId: PROJECT, rootDir, project: await read() });
  assert.equal(recovered.contentComplete, true);
  assert.equal(fs.existsSync(path.join(mirror.workspacePath, 'obsolete.tex')), false);
  assert.deepEqual(fs.readFileSync(path.join(mirror.workspacePath, 'pictures/plot.png')), png);

  let reads = 0;
  const ambiguous = { id: PROJECT, files: [full.files[0]], capabilities: { fullProjectSnapshot: false,
    pathIdentityComplete: false, skipped: [{ path: 'sections/intro.tex', reason: 'zip_path_duplicate' }] } };
  const rejected = await RunController.readProjectSnapshot({ projectId: PROJECT,
    sanitizeProject: callbacks.sanitizeRunProjectSnapshot,
    callPageBridge: async () => { reads++; return ambiguous; } });
  assert.equal(reads, 1, 'known ZIP path ambiguity cannot be repaired by heuristic Page paths');
  assert.equal(rejected.capabilities.pathIdentityComplete, false);

  const timeout = { ok: false, error: 'Page bridge timed out' };
  let recoveryReads = 0;
  const recoveredTransport = await RunController.readProjectSnapshot({ projectId: PROJECT,
    focusFiles: ['sections/intro.tex'], sanitizeProject: callbacks.sanitizeRunProjectSnapshot,
    callPageBridge: async (_method, params) => {
      assert.equal(params.projectId, PROJECT);
      return ++recoveryReads === 1 ? timeout : router.buildProjectSnapshot(params);
    } });
  assert.equal(recoveryReads, 2, 'a transport failure without a project ID still permits the existing Page recovery read');
  assert.equal(recoveredTransport.capabilities.fullProjectSnapshot, false);
  assert.equal(RunController.canUseFocusedPartialSnapshot({ project: recoveredTransport,
    snapshotWarnings: callbacks.getProjectSnapshotWarnings(recoveredTransport),
    focusFiles: ['sections/intro.tex'], focusFilesAreLiteral: true }), true);
  assert.ok(recoveredTransport.capabilities.skipped.some(file => file.reason === timeout.error));
  assert.equal(recoveredTransport.capabilities.skipped.some(file => file.reason === 'document_identity_mismatch'), false);
  let failedReads = 0;
  const transportUnavailable = await RunController.readProjectSnapshot({ projectId: PROJECT,
    sanitizeProject: callbacks.sanitizeRunProjectSnapshot,
    callPageBridge: async () => { failedReads++; return timeout; } });
  assert.equal(failedReads, 2);
  assert.equal(transportUnavailable.files.length, 0);
  assert.equal(RunController.canUseFocusedPartialSnapshot({ project: transportUnavailable,
    snapshotWarnings: callbacks.getProjectSnapshotWarnings(transportUnavailable), focusFiles: ['sections/intro.tex'] }), false);
  for (const mismatchedRead of [1, 2]) {
    let identityReads = 0;
    const wrongProject = await RunController.readProjectSnapshot({ projectId: PROJECT,
      sanitizeProject: callbacks.sanitizeRunProjectSnapshot,
      callPageBridge: async () => ++identityReads === mismatchedRead ? { ...full, id: 'another-project' } : timeout });
    assert.equal(identityReads, mismatchedRead);
    assert.equal(wrongProject.files.length, 0, 'neither source may admit files from an explicitly different project');
    assert.equal(wrongProject.capabilities.fullProjectSnapshot, false);
  }
});

test('page fallback honors disabled editor navigation while retaining explicit navigation reads', async t => {
  const Snapshot = require('../extension/src/page/snapshotRouter');
  const source = new Map([['main.tex', 'Main manuscript text.\n'.repeat(5)], ['sections/intro.tex', 'Introduction.\n'.repeat(10)]]);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  for (const allowEditorNavigation of [false, true, undefined]) {
    let active = 'main.tex';
    const opens = [];
    const win = { location: { pathname: '/project/' + PROJECT, origin: 'https://fixture.invalid' },
      setTimeout, clearTimeout, CodexOverleafProjectFiles: Files,
      _ide: { project: { _id: PROJECT, rootFolder: projectTree([...source.keys()]) } } };
    const tree = Tree.create({ window: win, document: { querySelectorAll: () => [], querySelector: () => null },
      getActiveFilePathFromEditorStore: () => active });
    const snapshot = await Snapshot.create({ window: win, treeOperations: { ...tree,
      async openFileByPath(filePath) { opens.push(filePath); active = filePath; return { ok: true }; },
      waitForActiveFile: async filePath => active === filePath,
      waitForActiveEditorText: async filePath => ({ ok: active === filePath, text: source.get(active) })
    } }).buildProjectSnapshot({ preferLightweight: true, allowZipFallback: false, allowEditorNavigation });
    assert.equal(snapshot.capabilities.fullProjectSnapshot, false);
    assert.equal(snapshot.capabilities.contentComplete, false);
    assert.equal(active, 'main.tex');
    if (allowEditorNavigation === false) {
      assert.deepEqual(opens, []);
      assert.deepEqual(snapshot.files.map(file => file.path), ['main.tex']);
    } else {
      assert.deepEqual(opens, ['sections/intro.tex', 'main.tex']);
      assert.deepEqual(snapshot.files.map(file => file.path), ['main.tex', 'sections/intro.tex']);
    }
  }
});

test('capped page snapshots preserve omitted mirror documents and their recovery baselines', async t => {
  const Tree = require('../extension/src/page/treeOperations');
  const Snapshot = require('../extension/src/page/snapshotRouter');
  const Mirror = require('../native-host/src/mirrorWorkspace');
  const path = require('node:path');
  const rootDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'snapshot-enumeration-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  for (const docLimit of [false, true]) {
    const files = Array.from({ length: docLimit ? 2 : 81 }, (_, index) => ({
      path: `chapter${index}.tex`, content: `Chapter ${index} manuscript text.\n`.repeat(8)
    }));
    const docs = (docLimit ? Array(120).fill(files[0]).concat(files[1]) : files)
      .map((file, index) => ({ name: file.path, _id: index.toString(16).padStart(24, '0') }));
    const win = { location: { pathname: '/project/' + PROJECT, origin: 'https://fixture.invalid',
      href: 'https://fixture.invalid/project/' + PROJECT }, setTimeout, clearTimeout,
      CodexOverleafProjectFiles: Files, _ide: { project: { _id: PROJECT, rootFolder: { docs } } } };
    const tree = Tree.create({ window: win, document: { querySelectorAll: () => [], querySelector: () => null },
      getActiveFilePathFromEditorStore: () => files[0].path, readActiveEditorText: () => files[0].content });
    t.mock.method(globalThis, 'fetch', async url => {
      const record = docs.find(doc => String(url).endsWith('/doc/' + doc._id));
      return record
        ? { ok: true, json: async () => ({ content: files.find(file => file.path === record.name).content }) }
        : { ok: false, status: 503, headers: { get: () => '' } };
    });
    const snapshot = await Snapshot.create({ window: win, treeOperations: {
      ...tree, waitForActiveEditorText: async () => ({ ok: true, text: files[0].content })
    } }).buildProjectSnapshot({ preferLightweight: true, allowZipFallback: false,
      allowEditorNavigation: false, requireFullProject: true });
    assert.equal(snapshot.files.length, docLimit ? 1 : 80);
    assert.equal(snapshot.capabilities.fullProjectSnapshot, false);
    const projectId = PROJECT + (docLimit ? '-doc-limit' : '-path-limit');
    const mirror = await Mirror.syncOverleafToMirror({ projectId, rootDir,
      project: { files, capabilities: { fullProjectSnapshot: true } } });
    const baseline = JSON.parse(fs.readFileSync(mirror.baselinePath));
    const synced = await Mirror.syncOverleafToMirror({ projectId, rootDir, project: snapshot });
    assert.equal(synced.partialSnapshot, true);
    for (const file of files) {
      assert.equal(fs.readFileSync(path.join(mirror.workspacePath, file.path), 'utf8'), file.content);
    }
    const after = JSON.parse(fs.readFileSync(mirror.baselinePath));
    assert.deepEqual(new Map(after.files.map(file => [file.path, file])),
      new Map(baseline.files.map(file => [file.path, file])));
    assert.equal(after.lastFullSyncAt, baseline.lastFullSyncAt);
  }
});

test('full snapshot admission preserves the mirror on contradictions and retains legitimate unread assets', async t => {
  const Mirror = require('../native-host/src/mirrorWorkspace'), path = require('node:path');
  const rootDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'snapshot-admission-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const projectId = PROJECT + '-snapshot-admission';
  const asset = Buffer.from('original figure bytes');
  const files = [{ path: 'main.tex', content: 'Main manuscript.\n'.repeat(8) },
    { path: 'sections/intro.tex', content: 'Nested introduction.\n'.repeat(8) },
    { path: 'pictures/figure.pdf', kind: 'binary', size: asset.length, contentBase64: asset.toString('base64') }];
  const capabilities = { fullProjectSnapshot: true, pathIdentityComplete: true, contentComplete: true, method: 'overleaf-zip' };
  const sync = project => Mirror.syncOverleafToMirror({ projectId, rootDir, project });
  const mirror = await sync({ files, capabilities });
  const read = file => fs.readFileSync(path.join(mirror.workspacePath, file));
  const before = fs.readFileSync(mirror.baselinePath);
  for (const contradiction of [{ pathIdentityComplete: false }, { method: 'active-editor-lightweight' },
    { contentComplete: false }, { contentComplete: false, skipped: [
      { path: 'deleted.tex', reason: 'document_identity_mismatch', source: 'active-editor' }
    ] }, { contentComplete: false, skipped: [
      { path: files[2].path, reason: 'binary_file_too_large' },
      { path: files[1].path, reason: 'document_identity_mismatch' }
    ] }]) {
    await assert.rejects(sync({ files: [{ ...files[0], content: 'untrusted replacement' }],
      capabilities: { ...capabilities, ...contradiction } }), { code: 'mirror_sync_requires_full_project' });
    assert.deepEqual(fs.readFileSync(mirror.baselinePath), before);
    assert.equal(read(files[0].path).toString(), files[0].content);
    assert.equal(read(files[1].path).toString(), files[1].content);
    assert.deepEqual(read(files[2].path), asset);
  }
  // Compact fixture of a real ZIP: both text files and an 11 MiB zero-filled asset.
  const zip = require('node:zlib').inflateSync(Buffer.from('eNrt2r9Kw0AcB/CL10rIoKBdhTiLKb6BkwihcosPUJKrHNg05C7gZkEQcRAHH8JBrJuzz+AgDm6O0uIDVP1dpAZLnC3l+wmX+/uDu/XuJ0Jea7Bv6+z1Znx4Ri1bXCrdtkoCI49aVPvddpLrKFOpCbx/GhC/dpuO+NY1tWxZoaJlZFQv0U2VmKxn970ntZGxX/TjvJgNvBkcnJzLLc51tfbeetywZ7xjq/RPVWTyTOpmRx1QHaRx5+3BcWimf/kxGLoeAwAAAAAAAIA5138+4fYygPmfTztiHwAAAAAAAADmnVpe2rV3AbXx8cvFdh23IwAAAAAAM/iGN2AidBYa/O9c7J+lxVvfJDN7Omo6J7qMumVVGdJlfHXucRl/6lRmIouwvmgXcPruqT7ftL0vJukSeA==', 'base64'));
  t.mock.method(globalThis, 'fetch', async () => new Response(zip, { headers: { 'content-type': 'application/zip' } }));
  let activePath;
  const snapshotRouter = require('../extension/src/page/snapshotRouter').create({
    window: { location: { origin: 'https://fixture.invalid', href: 'https://fixture.invalid/project/' + projectId },
      setTimeout, clearTimeout, CodexOverleafProjectFiles: Files },
    treeOperations: { getProjectId: () => projectId, getEditorStoreFilePath: () => activePath,
      waitForActiveEditorText: async () => ({ ok: false, code: 'document_identity_mismatch' }) }
  });
  for (activePath of [files[0].path, 'deleted.tex']) {
    const snapshot = await snapshotRouter.buildProjectSnapshot({ zipOnly: true, includeBinaryFiles: true,
      allowEditorNavigation: false, requireFullProject: true });
    assert.equal(snapshot.capabilities.fullProjectSnapshot, true);
    assert.equal(snapshot.capabilities.contentComplete, false);
    assert.deepEqual(snapshot.capabilities.skipped.find(file => file.path === activePath), {
      path: activePath, reason: 'document_identity_mismatch', source: 'active-editor'
    });
    assert.equal(snapshot.capabilities.skipped.find(file => file.path === files[2].path).size, 11 * 1024 * 1024);
    const quota = await sync(snapshot);
    assert.equal(quota.contentComplete, false);
    assert.deepEqual(quota.skippedFiles.map(file => file.path), [files[2].path]);
    assert.equal(fs.existsSync(path.join(mirror.workspacePath, 'deleted.tex')), false);
  }
  assert.equal(read(files[0].path).toString(), files[0].content);
  assert.deepEqual(read(files[2].path), asset);
  const retained = JSON.parse(fs.readFileSync(mirror.baselinePath));
  const original = JSON.parse(before);
  assert.deepEqual(retained.files.find(file => file.path === files[2].path), original.files.find(file => file.path === files[2].path));
  assert.equal(retained.lastFullSyncAt, original.lastFullSyncAt);
  assert.equal(Mirror.getMirrorStatus(projectId, { rootDir }).dirty, true);
  assert.equal(Mirror.getMirrorStatus(projectId, { rootDir }).exists, false);
  assert.equal((await sync({ files, capabilities })).contentComplete, true);
  assert.equal(Mirror.getMirrorStatus(projectId, { rootDir }).exists, true);
  assert.equal(Mirror.getMirrorStatus(projectId, { rootDir }).dirty, false);
  await sync({ files: files.slice(0, 2), capabilities });
  assert.equal(fs.existsSync(path.join(mirror.workspacePath, files[2].path)), false);
  assert.deepEqual(await Mirror.collectMirrorChanges({ projectId, rootDir }), []);
});

test('a stored ZIP entry whose declared size runs past the archive fails closed without clamped bytes', async t => {
  const Snapshot = require('../extension/src/page/snapshotRouter');
  // One stored (method 0) entry; its local and central sizes claim bytes beyond the end of the archive.
  const name = Buffer.from('main.tex'), data = Buffer.from('Partial manuscript text.\n');
  const claimed = data.length + 4096;
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt32LE(claimed, 18);
  local.writeUInt32LE(claimed, 22);
  local.writeUInt16LE(name.length, 26);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(claimed, 20);
  central.writeUInt32LE(claimed, 24);
  central.writeUInt16LE(name.length, 28);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  const zip = Buffer.concat([local, name, data, central, name, end]);
  t.mock.method(globalThis, 'fetch', async () => new Response(zip, { headers: { 'content-type': 'application/zip' } }));
  const router = Snapshot.create({
    window: { location: { origin: 'https://fixture.invalid', href: 'https://fixture.invalid/project/' + PROJECT },
      setTimeout, clearTimeout, CodexOverleafProjectFiles: Files },
    treeOperations: { getProjectId: () => PROJECT, getEditorStoreFilePath: () => '' }
  });
  const read = await router.fetchProjectZipSnapshot({ includeBinaryFiles: true, zipTimeoutMs: 1000 });
  assert.equal(read.ok, false);
  assert.ok(read.diagnostics.attempts.length > 0);
  assert.ok(read.diagnostics.attempts.every(attempt => attempt.error === 'Truncated ZIP entry'));
  const snapshot = await router.buildProjectSnapshot({ zipOnly: true, includeBinaryFiles: true,
    allowEditorNavigation: false, requireFullProject: true });
  assert.equal(snapshot.capabilities.fullProjectSnapshot, false);
  assert.deepEqual(snapshot.files, []);
});

test('legacy page mirrors remain unverified through partial updates until a full ZIP restores reuse', async t => {
  const Mirror = require('../native-host/src/mirrorWorkspace'), path = require('node:path');
  const rootDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'snapshot-legacy-page-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const projectId = PROJECT + '-legacy-page';
  const files = [{ path: 'main.tex', content: 'Main manuscript content.\n'.repeat(8) },
    { path: 'sections/intro.tex', content: 'Nested introduction section.\n'.repeat(8) }];
  const full = { files, capabilities: { fullProjectSnapshot: true, method: 'overleaf-zip' } };
  const mirror = await Mirror.syncOverleafToMirror({ projectId, rootDir, project: full });
  const baseline = JSON.parse(fs.readFileSync(mirror.baselinePath));
  baseline.lastSyncSource = 'overleaf-doc-fetch-lightweight';
  fs.writeFileSync(mirror.baselinePath, JSON.stringify(baseline));
  const state = () => Mirror.getMirrorStatus(projectId, { rootDir });
  assert.equal(state().exists, false);
  assert.equal(state().dirtyReason, 'snapshot_inventory_unverified');
  const overlays = [{ path: files[0].path, content: files[0].content + 'Current editor overlay.\n' }];
  await assert.rejects(Mirror.applyFileOverlays({ projectId, rootDir, overlays }), { code: 'mirror_stale' });
  const confirmation = await Mirror.confirmWritebackFiles({ projectId, rootDir, paths: [files[0].path],
    expectedFiles: [{ path: files[0].path, sha256: OtText.hashText(files[0].content) }] });
  assert.equal(confirmation.ok, false);
  assert.equal(confirmation.reason, 'snapshot_inventory_unverified');
  const patched = await Mirror.patchMirrorFiles({ projectId, rootDir, files: [{ path: files[0].path,
    baseHash: OtText.hashText(files[0].content), nextContent: overlays[0].content }] });
  assert.equal(patched.appliedCount, 0);
  assert.equal(patched.skippedFiles[0].reason, 'dirty_mirror');
  const partial = await Mirror.syncOverleafToMirror({ projectId, rootDir, project: { files: [files[0]],
    capabilities: { fullProjectSnapshot: false, method: 'active-editor-lightweight' } } });
  assert.equal(partial.contentComplete, false);
  assert.equal(state().exists, false);
  assert.equal(state().dirty, true);
  const afterPartial = JSON.parse(fs.readFileSync(mirror.baselinePath));
  assert.equal(afterPartial.lastFullSyncAt, baseline.lastFullSyncAt);
  assert.equal(afterPartial.lastSyncSource, baseline.lastSyncSource);
  for (const file of files) assert.equal(fs.readFileSync(path.join(mirror.workspacePath, file.path), 'utf8'), file.content);
  await Mirror.syncOverleafToMirror({ projectId, rootDir, project: full });
  assert.equal(state().exists, true);
  assert.equal(state().dirty, false);
  await Mirror.applyFileOverlays({ projectId, rootDir, overlays });
  assert.equal(fs.readFileSync(path.join(mirror.workspacePath, files[0].path), 'utf8'), overlays[0].content);
  const confirmed = await Mirror.confirmWritebackFiles({ projectId, rootDir, paths: [files[0].path],
    expectedFiles: [{ path: files[0].path, sha256: OtText.hashText(overlays[0].content) }] });
  assert.equal(confirmed.ok, true);
  assert.equal(state().exists, true);
  assert.equal(state().lastSyncSource, 'writeback-confirm');
});

test('case-insensitive mirror volumes reject file and folder case collisions before mutating the mirror', async t => {
  const path = require('node:path');
  const os = require('node:os');
  const Mirror = require('../native-host/src/mirrorWorkspace');
  const ProjectPaths = require('../native-host/src/projectPathPlatform');
  const TaskRunner = require('../native-host/src/taskRunnerRuntime');
  const FailureReasons = require('../extension/src/shared/failureReasons');
  const I18n = require('../extension/src/shared/i18n');

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-case-collision-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const probed = Mirror.isCaseInsensitiveFilesystem(rootDir);
  const verifyProbe = path.join(rootDir, '.case-verify-probe');
  fs.writeFileSync(verifyProbe, '');
  const volumeCaseInsensitive = fs.existsSync(path.join(rootDir, '.CASE-VERIFY-PROBE'));
  fs.rmSync(verifyProbe, { force: true });
  assert.equal(probed, volumeCaseInsensitive);
  assert.deepEqual(fs.readdirSync(rootDir), [], 'case probe must remove its temporary file');
  assert.equal(Mirror.isCaseInsensitiveFilesystem(path.join(rootDir, 'uncreated', 'projects')), volumeCaseInsensitive);
  assert.equal(fs.existsSync(path.join(rootDir, 'uncreated')), false);
  if (process.platform === 'win32') assert.equal(probed, true);

  // Fallback when the probe cannot write: darwin is conservative case-insensitive, other POSIX is case-sensitive.
  const unwritableDir = fs.mkdtempSync(path.join(rootDir, 'probe-fallback-'));
  t.mock.method(fs, 'writeFileSync', (...args) => {
    if (String(args[0] || '').includes('.codex-case-probe-')) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return fs.writeFileSync.mock.original.apply(fs, args);
  });
  assert.equal(Mirror.isCaseInsensitiveFilesystem(unwritableDir, 'win32'), true);
  assert.equal(Mirror.isCaseInsensitiveFilesystem(unwritableDir, 'darwin'), true);
  assert.equal(Mirror.isCaseInsensitiveFilesystem(unwritableDir, 'linux'), false);
  t.mock.restoreAll();
  fs.rmSync(unwritableDir, { recursive: true, force: true });

  // Direct platform and option rules.
  for (const invalidWin of ['a:b.tex', 'con.tex', 'nested/NUL.tex', 'com1', 'main.tex.', 'main.tex ', 'a<b.tex', 'a'.repeat(256)]) {
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform([invalidWin], 'win32'),
      { code: 'project_path_unrepresentable', path: invalidWin });
  }
  assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['Main.tex', 'main.tex'], 'win32'),
    { code: 'project_path_unrepresentable', path: 'main.tex' });
  assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['Main.tex', 'main.tex'], 'win32', { caseInsensitive: false }),
    { code: 'project_path_unrepresentable', path: 'main.tex' });
  // NTFS preserves distinct NFC/NFD names; win32 keeps plain toLowerCase() without NFD folding.
  assert.doesNotThrow(() => ProjectPaths.assertProjectPathsForPlatform(['caf\u00e9.tex', 'cafe\u0301.tex'], 'win32'));
  for (const posix of ['darwin', 'linux']) {
    assert.doesNotThrow(() => ProjectPaths.assertProjectPathsForPlatform(['sec:1.tex', 'con.tex', 'main.tex'], posix, { caseInsensitive: true }));
    assert.doesNotThrow(() => ProjectPaths.assertProjectPathsForPlatform(['Main.tex', 'main.tex'], posix, { caseInsensitive: false }));
    assert.doesNotThrow(() => ProjectPaths.assertProjectPathsForPlatform(['Figures/a.png', 'figures/b.png'], posix, { caseInsensitive: false }));
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['Main.tex', 'main.tex'], posix, { caseInsensitive: true }),
      { code: 'project_path_unrepresentable', path: 'main.tex' });
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['Figures/a.png', 'figures/b.png'], posix, { caseInsensitive: true }),
      { code: 'project_path_unrepresentable', path: 'figures/b.png' });
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['Chapters/intro.tex', 'chapters/outro.tex'], posix, { caseInsensitive: true }),
      { code: 'project_path_unrepresentable', path: 'chapters/outro.tex' });
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['\u03c3.tex', '\u03c2.tex'], posix, { caseInsensitive: true }),
      { code: 'project_path_unrepresentable', path: '\u03c2.tex' });
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['stra\u00dfe.tex', 'STRASSE.tex'], posix, { caseInsensitive: true }),
      { code: 'project_path_unrepresentable', path: 'STRASSE.tex' });
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['\u1e9e.tex', '\u00df.tex'], posix, { caseInsensitive: true }),
      { code: 'project_path_unrepresentable', path: '\u00df.tex' });
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['\u1e9e.tex', 'ss.tex'], posix, { caseInsensitive: true }),
      { code: 'project_path_unrepresentable', path: 'ss.tex' });
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['\ufb01.tex', 'fi.tex'], posix, { caseInsensitive: true }),
      { code: 'project_path_unrepresentable', path: 'fi.tex' });
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['\u212a.tex', 'k.tex'], posix, { caseInsensitive: true }),
      { code: 'project_path_unrepresentable', path: 'k.tex' });
    assert.throws(() => ProjectPaths.assertProjectPathsForPlatform(['caf\u00e9.tex', 'cafe\u0301.tex'], posix, { caseInsensitive: true }),
      { code: 'project_path_unrepresentable', path: 'cafe\u0301.tex' });
  }

  // Projects without collisions sync normally, including POSIX colon names on non-win32.
  const projectId = PROJECT + '-case-sync';
  const capabilities = { fullProjectSnapshot: true, pathIdentityComplete: true, contentComplete: true, method: 'overleaf-zip' };
  const initialFiles = [
    { path: 'main.tex', content: 'Original main.\n' },
    { path: 'sections/intro.tex', content: 'Original intro.\n' },
    ...(process.platform === 'win32' ? [] : [{ path: 'sec:1.tex', content: 'Colon path.\n' }])
  ];
  const mirror = await Mirror.syncOverleafToMirror({ projectId, rootDir, project: { files: initialFiles, capabilities } });
  const baselineBefore = fs.readFileSync(mirror.baselinePath);
  const snapshotTree = dir => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? snapshotTree(full) : [[path.relative(mirror.workspacePath, full), fs.readFileSync(full)]];
    });
  const workspaceBefore = snapshotTree(mirror.workspacePath);
  if (process.platform !== 'win32') {
    assert.equal(fs.readFileSync(path.join(mirror.workspacePath, 'sec:1.tex'), 'utf8'), 'Colon path.\n');
  }

  const pngBase64 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=', 'base64').toString('base64');
  const collisions = [
    { files: [{ path: 'Main.tex', content: 'Upper.\n' }, { path: 'main.tex', content: 'Lower.\n' }], expectedPath: 'main.tex' },
    { files: [
      { path: 'Figures/a.png', kind: 'binary', contentBase64: pngBase64 },
      { path: 'figures/b.png', kind: 'binary', contentBase64: pngBase64 }
    ], expectedPath: 'figures/b.png' },
    { files: [
      { path: 'Chapters/intro.tex', content: 'Intro.\n' },
      { path: 'chapters/outro.tex', content: 'Outro.\n' }
    ], expectedPath: 'chapters/outro.tex' },
    ...(process.platform === 'win32' ? [] : [
      { files: [
        { path: '\u03c3.tex', content: 'Sigma.\n' },
        { path: '\u03c2.tex', content: 'Final sigma.\n' }
      ], expectedPath: '\u03c2.tex' },
      { files: [
        { path: 'stra\u00dfe.tex', content: 'Sharp s.\n' },
        { path: 'STRASSE.tex', content: 'Upper ss.\n' }
      ], expectedPath: 'STRASSE.tex' }
    ])
  ];

  if (volumeCaseInsensitive) {
    for (const { files, expectedPath } of collisions) {
      await assert.rejects(Mirror.syncOverleafToMirror({ projectId, rootDir, project: { files, capabilities } }),
        { code: 'project_path_unrepresentable', path: expectedPath });
      assert.deepEqual(fs.readFileSync(mirror.baselinePath), baselineBefore);
      assert.deepEqual(snapshotTree(mirror.workspacePath), workspaceBefore);
    }

    // Partial sync must check incoming paths against retained baseline paths before mutating the mirror.
    await assert.rejects(Mirror.syncOverleafToMirror({ projectId, rootDir, project: {
      files: [{ path: 'Main.tex', content: 'UPPER.\n' }],
      capabilities: { fullProjectSnapshot: false, method: 'active-editor-lightweight' }
    } }), { code: 'project_path_unrepresentable', path: 'Main.tex' });
    assert.deepEqual(fs.readFileSync(mirror.baselinePath), baselineBefore);
    assert.deepEqual(snapshotTree(mirror.workspacePath), workspaceBefore);
    await assert.rejects(Mirror.syncOverleafToMirror({ projectId, rootDir, project: {
      files: [{ path: 'Sections/other.tex', content: 'Colliding folder.\n' }],
      capabilities: { fullProjectSnapshot: false, method: 'active-editor-lightweight' }
    } }), { code: 'project_path_unrepresentable', path: 'Sections/other.tex' });
    assert.deepEqual(fs.readFileSync(mirror.baselinePath), baselineBefore);
    assert.deepEqual(snapshotTree(mirror.workspacePath), workspaceBefore);

    // Overlays must reject case-colliding file or folder paths against the baseline without mutating the mirror.
    await assert.rejects(Mirror.applyFileOverlays({ projectId, rootDir,
      overlays: [{ path: 'MAIN.TEX', content: 'UPPER.\n' }] }),
      { code: 'project_path_unrepresentable', path: 'MAIN.TEX' });
    assert.deepEqual(fs.readFileSync(mirror.baselinePath), baselineBefore);
    assert.deepEqual(snapshotTree(mirror.workspacePath), workspaceBefore);
    await assert.rejects(Mirror.applyFileOverlays({ projectId, rootDir,
      overlays: [{ path: 'safe.tex', content: 'Safe.\n' }, { path: 'Sections/new.tex', content: 'Colliding folder.\n' }] }),
      { code: 'project_path_unrepresentable', path: 'Sections/new.tex' });
    assert.deepEqual(fs.readFileSync(mirror.baselinePath), baselineBefore);
    assert.deepEqual(snapshotTree(mirror.workspacePath), workspaceBefore);

    const freshProjectId = PROJECT + '-case-fresh';
    const freshMirror = Mirror.getProjectMirror(freshProjectId, { rootDir });
    await assert.rejects(Mirror.syncOverleafToMirror({ projectId: freshProjectId, rootDir,
      project: { files: collisions[0].files, capabilities } }), { code: 'project_path_unrepresentable', path: 'main.tex' });
    assert.equal(fs.existsSync(freshMirror.projectRoot), false, 'rejected fresh mirror must not create directories');

    // Extension-facing Native RPC responses carry project_path_unrepresentable and path; other errors stay mirror_sync_failed.
    const env = { ...process.env, HOME: rootDir, USERPROFILE: rootDir, CODEX_OVERLEAF_MIRROR_ROOT: rootDir,
      CODEX_OVERLEAF_CODEX_PATH: process.execPath, CODEX_OVERLEAF_ENV_READY: '1' };
    const syncReply = await TaskRunner.handleRequest({ id: 'mirror-case-1', method: 'mirror.sync',
      params: { projectId, project: { files: collisions[0].files, capabilities } } }, env);
    assert.equal(syncReply.ok, false);
    assert.equal(syncReply.error.code, 'project_path_unrepresentable');
    assert.equal(syncReply.error.path, 'main.tex');
    assert.deepEqual(fs.readFileSync(mirror.baselinePath), baselineBefore);
    assert.deepEqual(snapshotTree(mirror.workspacePath), workspaceBefore);

    const runReply = await TaskRunner.handleRequest({ id: 'codex-case-1', method: 'codex.run',
      params: { projectId, mode: 'ask', task: 'check project',
        providerSelection: { providerId: 'builtin', providerRevision: 0 },
        project: { files: collisions[1].files, capabilities } } }, env);
    assert.equal(runReply.ok, false);
    assert.equal(runReply.error.code, 'project_path_unrepresentable');
    assert.equal(runReply.error.path, 'figures/b.png');

    const overlayRunReply = await TaskRunner.handleRequest({ id: 'codex-overlay-case-1', method: 'codex.run',
      params: { projectId, mode: 'ask', task: 'check project', useExistingMirror: true,
        providerSelection: { providerId: 'builtin', providerRevision: 0 },
        fileOverlays: [{ path: 'MAIN.TEX', content: 'UPPER.\n' }] } }, env);
    assert.equal(overlayRunReply.ok, false);
    assert.equal(overlayRunReply.error.code, 'project_path_unrepresentable');
    assert.equal(overlayRunReply.error.path, 'MAIN.TEX');
    assert.deepEqual(fs.readFileSync(mirror.baselinePath), baselineBefore);
    assert.deepEqual(snapshotTree(mirror.workspacePath), workspaceBefore);

    const otherSyncError = await TaskRunner.handleRequest({ id: 'mirror-other-1', method: 'mirror.sync',
      params: { projectId, project: { files: initialFiles, capabilities: { fullProjectSnapshot: true, method: 'active-editor-lightweight' } } } }, env);
    assert.equal(otherSyncError.ok, false);
    assert.equal(otherSyncError.error.code, 'mirror_sync_failed');

    const validReply = await TaskRunner.handleRequest({ id: 'mirror-ok-1', method: 'mirror.sync',
      params: { projectId, project: { files: initialFiles, capabilities } } }, env);
    assert.equal(validReply.ok, true);
  }

  // EN/ZH user-facing presentation preserves the colliding path and omits raw placeholders.
  const failure = Settlement.buildContentFailure('project_path_unrepresentable', { path: 'figures/b.png' });
  assert.equal(failure.code, 'project_path_unrepresentable');
  assert.equal(failure.file, 'figures/b.png');
  assert.equal(FailureReasons.validateFailureReason(failure).ok, true);
  assert.equal(failure.userMessage.includes('{file}'), false);
  const noFileFailure = Settlement.buildContentFailure('project_path_unrepresentable', null);
  for (const locale of ['en', 'zh']) {
    const translated = Transcript.translateRawError(
      'Project path cannot be represented faithfully on darwin: figures/b.png',
      { code: 'project_path_unrepresentable', path: 'figures/b.png', locale }
    );
    assert.equal(translated.failureCode, 'project_path_unrepresentable');
    assert.ok(translated.conclusion.includes('figures/b.png'));
    assert.ok(translated.nextStep.length > 0);
    const display = FailureReasons.formatFailureReasonForDisplay(failure, locale, key => I18n.t(locale, key));
    assert.equal(display.localized, true);
    assert.ok(display.message.includes('figures/b.png'));
    assert.equal(display.message.includes('{file}'), false);
    assert.ok(display.nextAction && display.nextAction.length > 0);
    const noFileDisplay = FailureReasons.formatFailureReasonForDisplay(noFileFailure, locale, key => I18n.t(locale, key));
    assert.equal(noFileDisplay.message.includes('{file}'), false);
    assert.ok(noFileDisplay.message.length > 0);
  }
  const enTranslated = Transcript.translateRawError('', { code: 'project_path_unrepresentable', path: 'main.tex', locale: 'en' });
  const zhTranslated = Transcript.translateRawError('', { code: 'project_path_unrepresentable', path: 'main.tex', locale: 'zh' });
  assert.notEqual(enTranslated.conclusion, zhTranslated.conclusion);
});

test('Native patches preserve both code-point boundaries and UTF-16 offsets', () => {
  for (const prefix of ['Equation:\n', '😀 Equation:\n', 'A long expression with \\']) {
    for (const replacement of ['𝔹', '🔸']) {
      const before = prefix + '𝔸', after = prefix + replacement;
      const patches = computeTextPatches(before, after);
      let applied = before;
      for (const patch of patches.slice().reverse()) {
        assert.equal(before.slice(patch.from, patch.to), patch.expected);
        assert.ok(patch.expected.includes('𝔸') && patch.insert.includes(replacement));
        applied = applied.slice(0, patch.from) + patch.insert + applied.slice(patch.to);
      }
      assert.equal(applied, after);
      if (prefix.endsWith('\n')) assert.deepEqual(patches, [
        { from: prefix.length, to: before.length, expected: '𝔸', insert: replacement }
      ]);
    }
  }
});

test('Native patches do not trim a shared low surrogate from the suffix', () => {
  const prefix = '𝔸 Equation:\n';
  for (const original of ['🛠', '🛠️']) {
    const before = prefix + original, after = prefix + '🫠';
    const patches = computeTextPatches(before, after);
    assert.deepEqual(patches, [{ from: prefix.length, to: before.length, expected: original, insert: '🫠' }]);
    const [patch] = patches;
    assert.equal(before.slice(0, patch.from) + patch.insert + before.slice(patch.to), after);
  }
});
