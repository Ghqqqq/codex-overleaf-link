'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Capture = require('../extension/src/page/trackedChangeCapture');
const { normalizeSafeProjectPath } = require('../extension/src/shared/projectFiles');

// Insert x after each of the first few tracked a's. Some get a new ID,
// while the rest extend the adjacent insertion without changing its ID.
async function captureWrite({ beforeCount = 278, rangeCount = 24, newCount = 9, arrival = () => 720 } = {}) {
  const path = 'main.tex', runProjectId = 'project';
  const beforeContent = 'a '.repeat(beforeCount);
  const postContent = 'ax '.repeat(rangeCount) + 'a '.repeat(beforeCount - rangeCount);
  const patches = Array.from({ length: rangeCount }, (_, i) => ({ from: 2 * i + 1, to: 2 * i + 1, insert: 'x' }));
  const before = Array.from({ length: beforeCount }, (_, i) => ({ id: 'old-' + i, op: { p: 2 * i, i: 'a' } }));
  const shifted = before.map(({ id }, i) => ({ id, op: {
    p: 2 * i + Math.min(i, rangeCount), i: i >= newCount && i < rangeCount ? 'ax' : 'a'
  } }));
  const additions = Array.from({ length: newCount }, (_, i) => ({ id: 'new-' + i, op: { p: 3 * i + 1, i: 'x' } }));
  const ranges = { docId: 'doc', changes: before, comments: [] };
  const state = { doc: beforeContent, values: [{ ranges, threads: {} }] };
  let clock = 0, provisional;
  const page = Capture.create({
    now: () => clock,
    delay: async ms => {
      clock += ms;
      ranges.changes = shifted.concat(additions.filter((_, i) => clock >= arrival(i)));
    },
    getActiveFilePath: () => path, getProjectId: () => runProjectId, normalizeSafeProjectPath,
    readActiveEditorText: () => state.doc, getTrackedChangeDocumentId: () => ranges.docId,
    getCodeMirrorEditorView: () => ({ state })
  });
  const captureBaseline = page.prepareTrackedChangeCapture(path);
  state.doc = postContent;
  ranges.changes = shifted;
  const result = await page.captureTrackedWrite({ captureBaseline, trackedBefore: captureBaseline.refs,
    operation: { path, patches }, beforeContent, postContent, runProjectId, waitMs: 35000,
    onPending: capture => { provisional = capture; } });
  assert.equal(provisional.state, 'pending');
  return { ...result, elapsed: clock, reconcile: () => page.reconcileTrackedChangeCapture({
    capture: result.capture, runProjectId, expectedContent: postContent
  }) };
}

test('a stable large native ledger with only 9 of 24 ranges attributed ends in review after the minimum wait', async () => {
  const { capture, elapsed, trackedChanges, reconcile } = await captureWrite();
  assert.ok(elapsed >= 5000 && elapsed <= 7500, `capture took ${elapsed} ms`);
  assert.equal(capture.before.length, 278);
  assert.equal(capture.ranges.length, 24);
  assert.equal(capture.refs.length, 9);
  assert.equal(capture.state, 'needs_review');
  assert.equal(capture.reason, 'capture_scope_unprovable');
  assert.deepEqual(trackedChanges, []);
  const original = structuredClone(capture);
  const later = await reconcile();
  assert.equal(later.capture.state, 'needs_review');
  assert.deepEqual(later.trackedChanges, []);
  assert.deepEqual(capture, original);
});

test('a growing native ledger waits for two quiet seconds after the last change at 9 s', async () => {
  const { capture, elapsed, trackedChanges } = await captureWrite({ beforeCount: 128, arrival: i => (i + 1) * 1000 });
  assert.ok(elapsed >= 11000 && elapsed <= 11500, `capture took ${elapsed} ms`);
  assert.equal(capture.state, 'needs_review');
  assert.equal(capture.reason, 'capture_scope_unprovable');
  assert.deepEqual(trackedChanges, []);
});

test('a small native ledger keeps waiting for late IDs that cover the scope', async () => {
  const { capture, trackedChanges } = await captureWrite({ beforeCount: 3, rangeCount: 3, newCount: 3, arrival: () => 7200 });
  assert.equal(capture.state, 'observed');
  assert.equal(trackedChanges.length, 3);
});

test('a large native ledger with full coverage still uses the normal observed wait', async () => {
  const { capture, trackedChanges, elapsed } = await captureWrite({ newCount: 24, arrival: () => 4320 });
  assert.equal(capture.state, 'observed');
  assert.equal(trackedChanges.length, 24);
  assert.ok(elapsed >= 5000 && elapsed < 6000);
});

test('a merged insertion proof remains available at the native ledger limit', async () => {
  const { capture, trackedChanges } = await captureWrite({ beforeCount: 128, newCount: 0 });
  assert.equal(capture.state, 'observed');
  assert.equal(trackedChanges.length, 1);
  assert.match(trackedChanges[0].key, /^native-merge:/);
});
