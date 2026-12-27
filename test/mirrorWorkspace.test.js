'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const Mirror = require('../native-host/src/mirrorWorkspace');
const { hashText } = require('../extension/src/shared/otText');
const otController = require('../extension/src/content/otWarmMirrorController');
const mirrorHealth = require('../extension/src/content/mirrorHealth');

function workspace(context) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overleaf-mirror-'));
  context.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  return { rootDir, projectId: '0123456789abcdef01234567' };
}

test('invalid UTF-8 in a mirror is unsupported, never a replacement write or deletion', async context => {
  const location = workspace(context);
  const project = { files: [{ path: 'main.tex', content: 'café' }, { path: 'bom.tex', content: '\uFEFForiginal' }] };
  const { workspacePath } = await Mirror.syncOverleafToMirror({ ...location, project });
  const target = path.join(workspacePath, 'main.tex');
  fs.writeFileSync(target, Buffer.from('636166e9', 'hex'));
  fs.writeFileSync(path.join(workspacePath, 'new.tex'), Buffer.from([0xff]));
  fs.writeFileSync(path.join(workspacePath, 'bom.tex'), '\uFEFFvalid �');
  const { changes, unsupportedChanges } = await Mirror.collectMirrorChangesDetailed(location);
  assert.deepEqual(changes.map(change => [change.path, change.content]), [['bom.tex', '\uFEFFvalid �']]);
  assert.deepEqual(unsupportedChanges.map(change => [change.path, change.type, change.reason, change.detail]), [
    ['main.tex', 'unsupported-local-file', 'unsupported_non_text_file', 'invalid_utf8'],
    ['new.tex', 'unsupported-local-file', 'unsupported_non_text_file', 'invalid_utf8']
  ]);
  const confirmed = await Mirror.confirmWritebackFiles({ ...location, paths: ['main.tex'],
    expectedFiles: [{ path: 'main.tex', sha256: hashText('caf�') }] });
  assert.equal(confirmed.ok, false);
  project.files[0].content = 'caf�';
  await Mirror.syncOverleafToMirror({ ...location, project });
  fs.writeFileSync(target, Buffer.from('636166e9', 'hex'));
  assert.equal(Mirror.getMirrorStatus(location.projectId, location).exists, false);
  await Mirror.syncOverleafToMirror({ ...location, project });
  assert.deepEqual(fs.readFileSync(target), Buffer.from('caf�'));
});

test('mirror text creates follow the page file types without blocking baseline edits or binary creates', async context => {
  const location = workspace(context);
  const project = { files: [{ path: 'existing.csv', content: 'old' }] };
  const { workspacePath } = await Mirror.syncOverleafToMirror({ ...location, project });
  const unsupported = ['cfg.json', 'figures/data.csv', 'scripts/plot.py'];
  for (const file of [...unsupported, 'existing.csv', 'figures/data.txt', 'sec/new.tex']) {
    const target = path.join(workspacePath, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'café');
  }
  fs.writeFileSync(path.join(workspacePath, 'figures/p.pdf'), '%PDF-1.5\n');
  const { changes, unsupportedChanges } = await Mirror.collectMirrorChangesDetailed(location);
  assert.deepEqual(unsupportedChanges, unsupported.map(file => ({
    type: 'unsupported-local-file', path: file, reason: 'unsupported_non_text_file',
    detail: 'overleaf_text_type_unsupported', size: Buffer.byteLength('café')
  })));
  assert.deepEqual(changes.map(change => [change.path, change.type, change.previousExists, change.content]), [
    ['existing.csv', 'write', true, 'café'],
    ['figures/data.txt', 'write', false, 'café'],
    ['sec/new.tex', 'write', false, 'café'],
    ['figures/p.pdf', 'binary-create', false, undefined]
  ]);
});

// Directory junctions need no privilege on Windows; file links are POSIX-only here.
const DIRECTORY_LINK = process.platform === 'win32' ? 'junction' : 'dir';

function outsideDirectory(context) {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'overleaf-outside-'));
  context.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  return outside;
}

test('an agent-created link is withheld, never followed, and unlinked by the next full sync', async context => {
  const location = workspace(context);
  const outside = outsideDirectory(context);
  fs.writeFileSync(path.join(outside, 'secret.tex'), 'outside');
  const project = { files: [{ path: 'main.tex', content: 'a' }, { path: 'sections/intro.tex', content: 'b' }] };
  const { workspacePath } = await Mirror.syncOverleafToMirror({ ...location, project });
  const status = () => Mirror.getMirrorStatus(location.projectId, location);
  const collect = () => Mirror.collectMirrorChangesDetailed({ ...location, markDirtyReason: 'codex_run_local_changes' });
  assert.deepEqual(await collect(), { changes: [], unsupportedChanges: [] });
  assert.equal(status().exists, true);
  fs.writeFileSync(path.join(workspacePath, 'main.tex'), 'edited');
  fs.rmSync(path.join(workspacePath, 'sections'), { recursive: true });
  fs.symlinkSync(outside, path.join(workspacePath, 'sections'), DIRECTORY_LINK);
  assert.equal(status().exists, false);
  const { changes, unsupportedChanges } = await collect();
  assert.deepEqual(changes.map(change => [change.type, change.path, change.content]), [['write', 'main.tex', 'edited']]);
  assert.deepEqual(unsupportedChanges.map(change => [change.path, change.reason]), [['sections', 'mirror_symlink_unsupported']]);
  assert.equal(status().dirty, true);
  await Mirror.syncOverleafToMirror({ ...location, project });
  assert.equal(fs.lstatSync(path.join(workspacePath, 'sections')).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(workspacePath, 'sections/intro.tex'), 'utf8'), 'b');
  assert.deepEqual(fs.readdirSync(outside), ['secret.tex']);
  assert.equal(status().exists, true);
  if (process.platform === 'win32') return;
  // A differently cased link still withholds the baseline paths beneath it.
  fs.rmSync(path.join(workspacePath, 'sections'), { recursive: true });
  fs.symlinkSync(outside, path.join(workspacePath, 'Sections'), DIRECTORY_LINK);
  const cased = await collect();
  assert.deepEqual([cased.changes, cased.unsupportedChanges.map(change => [change.path, change.reason])],
    [[], [['Sections', 'mirror_symlink_unsupported']]]);
});

for (const [variant, directory, linkName] of [
  ['Unicode normalization', 'café', 'cafe\u0301'],
  ['case', 'sections', 'Sections']
]) {
  test('a separate link differing by ' + variant + ' leaves real directory edits visible', async context => {
    const location = workspace(context);
    const file = directory + '/a.tex';
    const project = { files: [{ path: file, content: 'before' }, { path: 'main.tex', content: 'original' }] };
    const { workspacePath } = await Mirror.syncOverleafToMirror({ ...location, project });
    fs.writeFileSync(path.join(workspacePath, file), 'edited');
    fs.writeFileSync(path.join(workspacePath, 'main.tex'), 'updated');
    try {
      fs.symlinkSync(outsideDirectory(context), path.join(workspacePath, linkName), DIRECTORY_LINK);
    } catch (error) {
      if (error.code === 'EEXIST') return context.skip('This filesystem does not distinguish names differing by ' + variant);
      throw error;
    }
    const { changes, unsupportedChanges } = await Mirror.collectMirrorChangesDetailed(location);
    assert.deepEqual(changes.map(change => [change.type, change.path, change.content]).sort(),
      [['write', file, 'edited'], ['write', 'main.tex', 'updated']].sort());
    assert.deepEqual(unsupportedChanges.map(change => [change.path, change.reason]),
      [[linkName, 'mirror_symlink_unsupported']]);
  });
}

test('links with equivalent Unicode spellings withhold baseline paths and preserve file identity', {
  skip: process.platform === 'win32' && 'POSIX links only'
}, async context => {
  const location = workspace(context);
  const outside = outsideDirectory(context);
  const project = { files: [{ path: 'café/a.tex', content: 'original' }] };
  const { workspacePath } = await Mirror.syncOverleafToMirror({ ...location, project });
  fs.rmSync(path.join(workspacePath, 'café'), { recursive: true });
  for (const name of ['café', 'cafe\u0301', 'CAFE\u0301']) {
    const link = path.join(workspacePath, name);
    fs.symlinkSync(outside, link, DIRECTORY_LINK);
    const { changes, unsupportedChanges } = await Mirror.collectMirrorChangesDetailed(location);
    assert.deepEqual(changes, []);
    assert.deepEqual(unsupportedChanges.map(change => [change.path.normalize('NFC'), change.reason]),
      [[name.normalize('NFC'), 'mirror_symlink_unsupported']]);
    fs.unlinkSync(link);
  }
  // Only the lowercase j with caron composes in NFC. Keep the case match after folding.
  const file = 'café-j\u030c.tex';
  await Mirror.syncOverleafToMirror({ ...location, project: { files: [{ path: file, content: 'original' }] } });
  fs.unlinkSync(path.join(workspacePath, file));
  fs.symlinkSync(path.join(outside, 'missing.tex'), path.join(workspacePath, 'CAFE\u0301-J\u030c.tex'));
  const { changes, unsupportedChanges } = await Mirror.collectMirrorChangesDetailed(location);
  assert.deepEqual(changes, []);
  assert.deepEqual(unsupportedChanges.map(change => [change.reason, change.previousExists, change.previousKind]),
    [['mirror_symlink_unsupported', true, 'text']]);
});

for (const entry of ['link', 'backslash name']) {
  test('full sync replaces a directory emptied by removing a ' + entry, {
    skip: entry === 'backslash name' && process.platform === 'win32' && 'POSIX names only'
  }, async context => {
    const location = workspace(context);
    const { workspacePath } = await Mirror.syncOverleafToMirror({ ...location, project: { files: [] } });
    const target = path.join(workspacePath, 'sec');
    fs.mkdirSync(target);
    if (entry === 'link') {
      fs.symlinkSync(outsideDirectory(context), path.join(target, 'link'), DIRECTORY_LINK);
    } else {
      fs.writeFileSync(path.join(target, 'bad\\name'), 'local');
    }
    const project = { files: [{ path: 'sec', content: 'replacement' }] };
    await Mirror.syncOverleafToMirror({ ...location, project });
    assert.equal(fs.readFileSync(target, 'utf8'), 'replacement');
    assert.deepEqual(await Mirror.collectMirrorChangesDetailed(location), { changes: [], unsupportedChanges: [] });
  });
}

test('a backslash name never aliases a path through a link; it is reported unread and cleared by a full sync', { skip: process.platform === 'win32' && 'POSIX names only' }, async context => {
  const location = workspace(context);
  const outside = outsideDirectory(context);
  fs.writeFileSync(path.join(outside, 'fig.tex'), 'outside');
  const project = { files: [{ path: 'main.tex', content: 'a' }] };
  const { workspacePath } = await Mirror.syncOverleafToMirror({ ...location, project });
  const status = () => Mirror.getMirrorStatus(location.projectId, location);
  const unsafe = path.join(workspacePath, 'escape\\fig.tex');
  fs.symlinkSync(outside, path.join(workspacePath, 'escape'), DIRECTORY_LINK);
  fs.writeFileSync(unsafe, 'inside');
  const { changes, unsupportedChanges } = await Mirror.collectMirrorChangesDetailed({ ...location, markDirtyReason: 'codex_run_local_changes' });
  assert.deepEqual(changes, []);
  assert.deepEqual(unsupportedChanges.map(change => [change.path, change.reason]),
    [['escape', 'mirror_symlink_unsupported'], ['escape\\fig.tex', 'unsupported_path_name']]);
  await Mirror.syncOverleafToMirror({ ...location, project });
  assert.deepEqual([fs.existsSync(unsafe), fs.existsSync(path.join(workspacePath, 'escape')), fs.readdirSync(outside)], [false, false, ['fig.tex']]);
  assert.equal(status().exists, true);
  // The name alone keeps a clean mirror dirty and not reusable.
  fs.writeFileSync(unsafe, 'inside');
  assert.deepEqual([status().exists, status().dirtyReason, status().dirtyPath], [false, 'unsupported_path_name', 'escape\\fig.tex']);
});

test('figure rendering compiles private copies of new or changed standalone sources below the root, never links', async context => {
  const { renderChangedFigures, MAX_FIGURES_PER_TURN } = require('../native-host/src/figureRenderer');
  const location = workspace(context);
  const outside = outsideDirectory(context);
  const figure = body => `% \\documentclass{article}\n\\documentclass[tikz]{standalone}\n\\begin{document}${body}\\end{document}\n`;
  const project = { files: [{ path: 'main.tex', content: '\\documentclass{article}' },
    { path: 'figures/data.csv', content: 'x,y\n1,2\n' },
    { path: 'figures/same.tex', content: figure('same') }, { path: 'figures/edited.tex', content: figure('old') }] };
  const { workspacePath } = await Mirror.syncOverleafToMirror({ ...location, project });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(workspacePath, file)), { recursive: true });
    fs.writeFileSync(path.join(workspacePath, file), text);
  };
  write('root.tex', figure('root'));
  write('figures/edited.tex', figure('new'));
  write('figures/article.tex', '% \\documentclass{standalone}\n\\documentclass{article}\n');
  write('figures/notes.md', 'not copied');
  for (let index = 0; index < MAX_FIGURES_PER_TURN; index += 1) write(`plots/p${index}.tex`, figure(String(index)));
  if (process.platform !== 'win32') {
    fs.writeFileSync(path.join(outside, 'secret.tex'), figure('outside'));
    fs.symlinkSync(path.join(outside, 'secret.tex'), path.join(workspacePath, 'figures/linked.tex'));
    fs.symlinkSync(outside, path.join(workspacePath, 'linked'), DIRECTORY_LINK);
  }
  const compiled = [];
  const events = [];
  const summary = await renderChangedFigures({
    ...location, availability: { available: true, pdflatexPath: '/fake/pdflatex' },
    emit: (type, title, detail, status) => events.push({ type, detail, status }),
    runCompiler: async ({ tempDir, sourceName }) => {
      compiled.push({ tempDir, sourceName, files: fs.readdirSync(tempDir).sort() });
      const stem = sourceName.replace(/\.tex$/, '');
      if (sourceName === 'p1.tex') {
        fs.writeFileSync(path.join(tempDir, `${stem}.log`), `(${tempDir}/p1.tex\n! Undefined control sequence.\n`);
        return { code: 1 };
      }
      fs.writeFileSync(path.join(tempDir, `${stem}.pdf`), '%PDF-1.5\n%fake\n');
      return { code: 0 };
    }
  });
  const rendered = ['figures/edited.tex', ...Array.from({ length: MAX_FIGURES_PER_TURN - 1 }, (_, index) => `plots/p${index}.tex`)];
  assert.deepEqual(compiled.map(entry => entry.sourceName), rendered.map(file => path.posix.basename(file)));
  assert.deepEqual(compiled[0].files, ['data.csv', 'edited.tex']);
  assert.ok(compiled.every(entry => !fs.existsSync(entry.tempDir)));
  assert.deepEqual(summary.skipped, [{ path: `plots/p${MAX_FIGURES_PER_TURN - 1}.tex`, reason: 'figure_limit' }]);
  assert.deepEqual(events.map(event => [event.type, event.status, event.detail.source]),
    rendered.map(file => file === 'plots/p1.tex'
      ? ['overleaf.figure.failed', 'warning', file] : ['overleaf.figure.rendered', 'completed', file])
      .concat([['overleaf.figure.skipped', 'warning', undefined]]));
  const failure = events.find(event => event.type === 'overleaf.figure.failed').detail;
  assert.match(failure.logTail, /<figure>\/p1\.tex/);
  assert.ok(!failure.logTail.includes(compiled[2].tempDir));
  const { changes } = await Mirror.collectMirrorChangesDetailed(location);
  assert.deepEqual(changes.filter(change => change.type === 'binary-create').map(change => change.path),
    rendered.filter(file => file !== 'plots/p1.tex').map(file => file.replace(/\.tex$/, '.pdf')).sort());
  assert.deepEqual(fs.readdirSync(outside).sort(), process.platform === 'win32' ? [] : ['secret.tex']);
});

test('the subagent broker never writes or reads through links planted in its queue', async context => {
  const { createSubagentBroker, SUBAGENT_QUEUE_DIR } = require('../native-host/src/subagentBroker');
  const outside = outsideDirectory(context);
  const job = id => JSON.stringify({ id, task: 'Edit main.tex', files: ['main.tex'] });
  let workerCalls = 0;
  const startBroker = runWorkerTask => {
    const workspacePath = workspace(context).rootDir;
    fs.writeFileSync(path.join(workspacePath, 'main.tex'), 'x');
    const broker = createSubagentBroker({ workspacePath, limits: { pollIntervalMs: 3600000 },
      runWorkerTask: () => { workerCalls++; return runWorkerTask(); } });
    broker.start();
    return { broker, queue: path.join(workspacePath, SUBAGENT_QUEUE_DIR) };
  };
  for (const [linked, runWorkerTask] of [
    ['results', async () => ({ assistantMessage: 'done' })],
    ['logs', async () => { throw new Error('worker failed'); }]
  ]) {
    const { broker, queue } = startBroker(runWorkerTask);
    fs.rmSync(path.join(queue, linked), { recursive: true });
    fs.symlinkSync(outside, path.join(queue, linked), DIRECTORY_LINK);
    fs.writeFileSync(path.join(queue, 'jobs', 'edit.json'), job('edit'));
    broker.pollOnce();
    const stopped = await broker.stop().then(() => 'stopped', error => error.code);
    assert.equal(stopped, linked === 'results' ? 'subagent_io_failed' : 'stopped');
    assert.equal(broker.getAuditSummary().jobs[0].status, 'failed');
    assert.deepEqual(fs.readdirSync(outside), []);
  }
  if (process.platform === 'win32') return;
  workerCalls = 0;
  const { broker, queue } = startBroker(async () => ({ assistantMessage: 'done' }));
  fs.writeFileSync(path.join(outside, 'leak.json'), job('leak'));
  fs.symlinkSync(path.join(outside, 'leak.json'), path.join(queue, 'jobs', 'leak.json'));
  broker.pollOnce();
  await broker.stop();
  assert.equal(workerCalls, 0);
  const receipt = JSON.parse(fs.readFileSync(path.join(queue, 'results', 'leak.json'), 'utf8'));
  assert.deepEqual([receipt.status, receipt.reason], ['rejected', 'unsafe_job_file']);
});

async function warmFixture(context, bridge = {}) {
  const location = workspace(context);
  const { projectId } = location;
  const files = [{ path: 'a.tex', content: '10%' }, { path: 'b.tex', content: 'Appendix' }];
  const full = { id: projectId, files, capabilities: { fullProjectSnapshot: true, method: 'overleaf-zip' } };
  await Mirror.syncOverleafToMirror({ ...location, project: full });
  const status = () => Mirror.getMirrorStatus(projectId, location);
  const observedAt = Date.now() - 1000;
  const previousSync = new Date(observedAt - 1000).toISOString();
  const recent = { ...status(), lastFullSyncAt: previousSync, fullSnapshotStartedAt: previousSync };
  let currentProject = projectId, elapsed = 0, freshnessCalls = 0, freshness = () => recent;
  let state = { mode: 'ask', experimentalOtByProject: { [projectId]: true } };
  const timers = new Set(), events = [], receipts = [], prefetches = [], syncs = [];
  const window = {
    setTimeout(callback, delay) {
      const timer = { callback, delay };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); }
  };
  async function tick(delay) {
    const timer = [...timers].find(item => item.delay === delay);
    assert.ok(timer, `expected timer for ${delay} ms`);
    timers.delete(timer);
    timer.callback();
    await new Promise(resolve => setImmediate(resolve));
  }
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/otWarmMirror'), 'utf8'), {
    window, Date: class extends Date { static now() { return observedAt + elapsed; } }
  });
  const warm = window.CodexOverleafOtWarmMirror.create({
    otWarmMirrorController: otController, mirrorHealth, getCurrentProjectId: () => currentProject,
    getState: () => state, setState: next => { state = next; },
    getPanel: () => null, getCurrentRunView: () => null, updateProbeStatusOtSuffix() {},
    getMirrorFreshness: async options => { freshnessCalls++; return freshness(options); }, buildSnapshotFileOverlays: project => project.files,
    normalizeSnapshotPath: value => value, syncCustomInstructionsEditorForProject() {},
    sanitizeRunProjectSnapshot: project => project,
    async callPageBridge(method, params) {
      if (bridge[method]) return bridge[method](params);
      if (method === 'drainOtEvents') return { events: events.splice(0) };
      if (method === 'getProjectSnapshot' && params.zipOnly) {
        prefetches.push(params);
        return full;
      }
      if (method === 'getProjectSnapshot') return { id: projectId, files: [files[1]] };
      return { ok: true, status: 'observing' };
    },
    async sendBackgroundNative({ method, params }) {
      if (method === 'mirror.sync') {
        syncs.push(params);
        return { ok: true, result: await Mirror.syncOverleafToMirror({ ...location, ...params }) };
      }
      assert.equal(method, 'mirror.patchFiles');
      const result = await Mirror.patchMirrorFiles({ ...location, ...params });
      receipts.push(result);
      return { ok: true, result };
    }
  });
  await warm.syncOtWarmMirrorController();
  async function capture(file, base, nextContent) {
    events.push({ path: file.path, baseHash: hashText(base), nextContent, nextHash: hashText(nextContent), observedAt });
    await tick(receipts.length ? otController.OT_POLL_INTERVAL_MS : 0);
    assert.equal(warm.getOtWarmMirrorState().patchQueue.length, 1);
  }
  return { location, warm, files, full, status, recent, receipts, capture, tick, prefetches, syncs,
    navigate: next => { currentProject = next; },
    advance: ms => { elapsed += ms; }, freshnessCalls: () => freshnessCalls, setFreshness: next => { freshness = next; },
    flush: () => tick(otController.OT_PATCH_DEBOUNCE_MS) };
}

test('run-start pause cannot discard a captured edit and reuse the stale mirror', async context => {
  const { warm, files, receipts, capture, recent } = await warmFixture(context);
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, true);
  await capture(files[0], '10%', '30%');
  await warm.pauseOtWarmMirror('run-start');
  const admission = await warm.resolveWarmRunStart();
  assert.equal(admission.useExistingMirror, false);
  assert.equal(receipts.length, 0);
  Object.assign(recent, { lastSyncSource: 'writeback-confirm', lastFullSyncAt: new Date().toISOString() });
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, false);
});

async function pageFixture(context, commitOnStop = false) {
  const listeners = new Map();
  let content = '10%';
  const observer = require('../extension/src/page/overleafRealtimeObserver').create({
    document: { addEventListener: (type, listener) => listeners.set(type, listener), removeEventListener: type => listeners.delete(type) },
    getActiveFilePath: () => 'a.tex', readActiveEditorText: () => content, now: () => Date.now() - (commitOnStop ? 0 : 5000)
  });
  const fixture = await warmFixture(context, {
    startOtObserver: observer.start, getOtStatus: observer.getStatus,
    stopOtObserver() {
      if (commitOnStop) {
        listeners.get('input')();
        content = '30%';
      }
      return observer.stop();
    },
    drainOtEvents: () => ({ ok: true, events: observer.drainEvents() })
  });
  if (!commitOnStop) {
    content = '30%';
    listeners.get('input')();
    assert.equal(observer.getStatus().queuedEventCount, 1);
    assert.equal(fixture.warm.getOtWarmMirrorState().patchQueue.length, 0);
  }
  return { ...fixture, observer };
}

test('run-start drains edits still in the Page observer before stop clears them', async context => {
  const { warm, observer } = await pageFixture(context);
  await warm.pauseOtWarmMirror('run-start');
  assert.equal(observer.getStatus().running, false);
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, false);
});

test('stop samples an editor commit after the final drain and capture-phase input', async context => {
  const { warm, observer } = await pageFixture(context, true);
  await warm.pauseOtWarmMirror('run-start');
  assert.equal(observer.getStatus().running, false);
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, false);
});

for (const transition of ['disable', 'restart', 'leave and return', 'switch projects and return']) {
  test(`an unpolled Page edit prevents stale reuse after OT ${transition}`, async context => {
    const { warm, observer, full, navigate, recent } = await pageFixture(context);
    if (transition === 'disable') warm.setExperimentalOtEnabledForProject(full.id, false);
    if (transition === 'leave and return') {
      navigate('');
      warm.clearOtEventPolling({ clearPatchQueue: true });
      warm.releaseOtWarmMirrorProject(full.id);
      navigate(full.id);
    }
    if (transition === 'switch projects and return') {
      const otherId = '1123456789abcdef01234567';
      navigate(otherId);
      warm.setExperimentalOtEnabledForProject(otherId, true);
      warm.scheduleMirrorPrefetch({ delayMs: 1 });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(warm.requiresMirrorResync(otherId, recent), false);
      navigate(full.id);
    }
    await warm.syncOtWarmMirrorController();
    assert.equal(observer.getStatus().queuedEventCount, 0);
    assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, false);
  });
}

test('only a clean observer stop permits warm reuse after an empty drain', async context => {
  const stopped = { status: 'off', lastEventAt: null, lastErrorCode: '' };
  const { warm } = await warmFixture(context, { stopOtObserver: () => stopped });
  await warm.pauseOtWarmMirror('run-start');
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, true);
  await warm.resumeOtWarmMirror();
  stopped.lastEventAt = new Date().toISOString();
  await warm.pauseOtWarmMirror('run-start');
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, false);
});

test('a failed final Page drain forces resync and still stops the observer', async context => {
  let stopped = false;
  const { warm } = await warmFixture(context, {
    drainOtEvents() { throw new Error('bridge unavailable'); },
    stopOtObserver() { stopped = true; return { ok: true }; }
  });
  await warm.pauseOtWarmMirror('run-start');
  assert.equal(stopped, true);
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, false);
});

test('an in-flight status poll cannot lose edits at run-start', async context => {
  let resolveStatus;
  const pending = new Promise(resolve => { resolveStatus = resolve; });
  let polling = false;
  const { warm, tick } = await warmFixture(context, { getOtStatus() {
    if (polling) return { status: 'observing' };
    polling = true;
    return pending;
  } });
  await tick(0);
  assert.equal(polling, true);
  await warm.pauseOtWarmMirror('run-start');
  resolveStatus({ status: 'observing' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, false);
});

test('observer overflow blocks ordinary mirror reuse even with an empty drain', async context => {
  const { warm, tick } = await warmFixture(context, {
    getOtStatus: () => ({ status: 'unavailable', lastErrorCode: 'ot_queue_limit' })
  });
  await tick(0);
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, false);
});

test('a successful forced full prefetch clears the resync requirement', async context => {
  const { warm, full, files, recent, tick, prefetches, capture } = await warmFixture(context);
  await capture(files[0], '10%', '30%');
  await warm.pauseOtWarmMirror('run-start');
  files[0].content = '30%';
  warm.scheduleMirrorPrefetch({ delayMs: 1 });
  await tick(1);
  await warm.settleMirrorPrefetchBeforeRun();
  assert.equal(prefetches[0].force, true);
  assert.equal(prefetches[0].maxAgeMs, 0);
  assert.equal(warm.requiresMirrorResync(full.id, recent), false);
});

test('edit then send before debounce: a full run sync restores observing and normal prefetch', async context => {
  const { warm, location, full, files, recent, status, capture, tick, prefetches } = await warmFixture(context);
  await capture(files[0], '10%', '30%');
  await warm.pauseOtWarmMirror('run-start');
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, false);
  files[0].content = '30%';
  await Mirror.syncOverleafToMirror({ ...location, project: full });
  Object.assign(recent, status());
  await warm.resumeOtWarmMirror('run-settled');
  assert.equal(warm.requiresMirrorResync(full.id), false);
  recent.ageMs = mirrorHealth.MIRROR_REUSE_MAX_AGE_MS;
  assert.equal(warm.getCurrentOtStatus(), 'observing');
  warm.scheduleMirrorPrefetch({ delayMs: 1 });
  await tick(1);
  assert.equal(prefetches[0].force, false);
  assert.equal(prefetches[0].maxAgeMs, 30000);
});

test('a full refresh after settlement retires the latch without delaying observation', async context => {
  const { warm, location, full, files, recent, status, capture } = await warmFixture(context);
  await capture(files[0], '10%', '30%');
  await warm.pauseOtWarmMirror('run-start');
  let complete;
  const refresh = new Promise(resolve => { complete = resolve; });
  await warm.resumeOtWarmMirror('run-settled', refresh);
  assert.equal(warm.getCurrentOtStatus(), 'stale');
  assert.equal(warm.canPollOtWarmMirror(full.id), true);
  files[0].content = '30%';
  await Mirror.syncOverleafToMirror({ ...location, project: full });
  Object.assign(recent, status());
  complete('complete');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warm.getCurrentOtStatus(), 'observing');
  assert.equal(warm.requiresMirrorResync(full.id), false);
});

test('only a newer complete snapshot counts, including after a later writeback confirmation', async context => {
  const { warm, location, full, files, recent, status, capture } = await warmFixture(context);
  await capture(files[0], '10%', '30%');
  await warm.pauseOtWarmMirror('run-start');
  const newer = new Date().toISOString();
  assert.equal(warm.requiresMirrorResync(full.id, { ...recent, lastFullSyncAt: newer, fullSnapshotStartedAt: undefined }), true);
  assert.equal(warm.requiresMirrorResync(full.id, { ...recent, lastFullSyncAt: newer }), true);
  files[0].content = '30%';
  await Mirror.syncOverleafToMirror({ ...location, project: full });
  const started = status().fullSnapshotStartedAt;
  assert.ok(Number.isFinite(Date.parse(started)));
  const confirmation = await Mirror.confirmWritebackFiles({ ...location, paths: ['b.tex'],
    expectedFiles: [{ path: 'b.tex', sha256: hashText(files[1].content) }] });
  assert.equal(confirmation.ok, true);
  Object.assign(recent, status());
  assert.equal(recent.lastSyncSource, 'writeback-confirm');
  assert.equal(recent.fullSnapshotStartedAt, started);
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, true);
});

test('v2.7.7 Native reads a baseline with fullSnapshotStartedAt without modifying it', async context => {
  const location = workspace(context);
  const project = { files: [{ path: 'main.tex', content: '10%' }] };
  const { baselinePath } = await Mirror.syncOverleafToMirror({ ...location, project });
  const baseline = fs.readFileSync(baselinePath, 'utf8');
  assert.ok(Number.isFinite(Date.parse(JSON.parse(baseline).fullSnapshotStartedAt)));
  const base = '27e1a541b9acb119d6a891c65aa6f47ccc6c09af';
  const cwd = path.resolve(__dirname, '..');
  const gitOptions = { cwd, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } };
  const legacy = path.join(location.rootDir, 'v2.7.7');
  for (const file of ['native-host/src/mirrorWorkspace.js', 'native-host/src/nativeHostPlatform.js',
    'native-host/src/manifest.js', 'native-host/src/projectPathPlatform.js', 'extension/src/shared/staleGuard.js']) {
    if (spawnSync('git', ['cat-file', '-e', `${base}:${file}`], gitOptions).status !== 0) {
      return context.skip(`v2.7.7 history unavailable for ${file}`);
    }
    const target = path.join(legacy, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, execFileSync('git', ['show', `${base}:${file}`], gitOptions));
  }
  const oldStatus = require(path.join(legacy, 'native-host/src/mirrorWorkspace.js')).getMirrorStatus(location.projectId, location);
  assert.equal(oldStatus.exists, true);
  assert.equal(oldStatus.fileCount, 1);
  assert.equal(oldStatus.lastFullSyncAt, JSON.parse(baseline).lastFullSyncAt);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), baseline);
});

// The real content runtime around a warm fixture. Only composition-root collaborators are
// stubbed; the runtime's own callbacks are captured where they enter OtWarmMirror.
function runtimeFixture({ warm, full, recent }, getFence = () => null) {
  const document = { addEventListener() {}, querySelector: () => null };
  const window = { document, location: { pathname: '/project/' + full.id }, addEventListener() {} };
  let inert, mirrorDeps;
  inert = new Proxy(() => inert, { get: (_target, key) => key === 'then' ? undefined : inert });
  window.CodexOverleafModuleRegistry = { resolve: () => inert };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/diagnosticsPanel'), 'utf8'), { window });
  const modules = new Proxy({
    DiagnosticsPanel: window.CodexOverleafDiagnosticsPanel,
    ProjectFiles: require('../extension/src/shared/projectFiles'), MirrorHealth: mirrorHealth,
    OtWarmMirror: { create: deps => { mirrorDeps = deps; return warm; } },
    GlobalPreferencesController: { create: () => ({ initialize: () => new Promise(() => {}) }) },
    WritebackOrchestrator: { create: () => ({ refreshMirrorReuseFence: async () => getFence() }) },
    NativeCompatibilityController: { create: () => ({ sendBackgroundNative: async () => ({ ok: true, result: recent }) }) }
  }, { get: (target, key) => target[key] || inert });
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/contentRuntime'), 'utf8'), {
    window, document, chrome: { runtime: { id: 'fixture', getManifest: () => ({}), onMessage: { addListener() {} } } },
    crypto: require('node:crypto').webcrypto, navigator: {}, Blob, URL, TextEncoder, AbortController, setTimeout: () => 1
  });
  window.CodexOverleafContentRuntime.init({ modules });
  return { lifecycle: window.__codexOverleafLifecycle, getMirrorFreshness: mirrorDeps.getMirrorFreshness };
}

test('the runtime snapshot fallback refuses an otherwise reusable mirror while resync is required', async context => {
  const fixture = await warmFixture(context);
  const { warm, full, files, capture } = fixture;
  const { lifecycle } = runtimeFixture(fixture);
  const fallback = () => lifecycle.resolveWarmMirrorReuse(full, { mode: 'auto', focusFiles: ['b.tex'] });
  assert.equal((await fallback()).useExistingMirror, true);
  await capture(files[0], '10%', '30%');
  await warm.pauseOtWarmMirror('run-start');
  assert.equal((await fallback()).useExistingMirror, false);
});

test('a missing OT baseline prevents Native reuse and writeback confirmation until full sync', async context => {
  const { location, files, full, status } = await warmFixture(context);
  const patch = { path: 'new.tex', baseHash: hashText(''), nextContent: 'new' };
  const result = await Mirror.patchMirrorFiles({ ...location, files: [patch] });
  assert.equal(result.skippedFiles[0].reason, 'missing_baseline');
  const confirm = () => Mirror.confirmWritebackFiles({ ...location, paths: ['b.tex'],
    expectedFiles: [{ path: 'b.tex', sha256: hashText(files[1].content) }] });
  assert.equal(status().exists, false);
  assert.equal(status().dirtyReason, 'missing_baseline');
  assert.deepEqual(await confirm(), { ok: false, reason: 'dirty_mirror' });
  files.push({ path: patch.path, content: patch.nextContent });
  await Mirror.syncOverleafToMirror({ ...location, project: full });
  assert.equal(status().exists, true);
  assert.equal((await confirm()).ok, true);
});

test('a skipped OT hash mismatch blocks ordinary and focused reuse through unrelated success until full sync', async context => {
  const { location, warm, files, full, status, recent, receipts, capture, flush } = await warmFixture(context);
  await capture(files[0], '20%', '30%');
  await flush();
  assert.equal(receipts[0].skippedFiles[0].reason, 'base_hash_mismatch');
  const rejected = await warm.resolveWarmRunStart();
  await capture(files[1], 'Appendix', 'Appendix B');
  await flush();
  assert.equal(receipts[1].appliedFiles[0].path, 'b.tex');
  const statusAfterSuccess = warm.getCurrentOtStatus();
  files[1].content = 'Appendix B';
  recent.otFreshFiles = [{ path: 'b.tex', state: 'fresh', observedAt: new Date().toISOString() }];
  await warm.pauseOtWarmMirror('run-start');
  const ordinary = await warm.resolveWarmRunStart();
  const focused = await warm.resolveWarmRunStart({ focusFiles: ['b.tex'] });
  assert.deepEqual([rejected.useExistingMirror, ordinary.useExistingMirror, focused.useExistingMirror], [false, false, false]);
  assert.equal(statusAfterSuccess, 'stale');
  assert.equal(status().exists, false);
  assert.equal(status().dirtyReason, 'base_hash_mismatch');
  await Mirror.syncOverleafToMirror({ ...location, project: { files: [files[1]], capabilities: { fullProjectSnapshot: false } } });
  assert.equal(status().exists, false);
  files[0].content = '30%';
  await Mirror.syncOverleafToMirror({ ...location, project: full });
  Object.assign(recent, status());
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, true);
});

test('normal composer prefetch avoids a full ZIP while a complete mirror remains reusable or reuse is fenced', async context => {
  const fixture = await warmFixture(context);
  const { warm, files, recent, tick, prefetches, syncs, capture, advance, freshnessCalls, setFreshness } = fixture;
  let fence = { generations: ['cancelled-writeback'] };
  const runtime = runtimeFixture(fixture, () => fence);
  setFreshness(options => runtime.getMirrorFreshness(options));
  assert.equal(mirrorHealth.classifyMirrorHealth(recent).reusable, true);
  const prefetch = async () => {
    advance(mirrorHealth.PREFETCH_DEBOUNCE_MS);
    warm.scheduleMirrorPrefetch({ reason: 'composer-input', delayMs: 1 });
    await tick(1);
    await warm.settleMirrorPrefetchBeforeRun();
  };
  // A fenced run never reuses the mirror and a plain prefetch sync cannot clear the fence.
  // The skip is neither a retained error nor a current mirror: each attempt reads again.
  let statusReads = freshnessCalls();
  await prefetch();
  await prefetch();
  assert.equal(freshnessCalls(), statusReads + 2);
  assert.deepEqual([prefetches.length, syncs.length], [0, 0]);
  // Run start and other status readers still see an unknown status while fenced.
  assert.equal(await runtime.getMirrorFreshness(), null);
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, false);
  fence = null;
  assert.equal((await warm.resolveWarmRunStart()).useExistingMirror, true);
  statusReads = freshnessCalls();
  await prefetch();
  assert.equal(prefetches.length, 0);
  assert.equal(freshnessCalls(), statusReads + 1);
  // A confirmed current mirror skips the next ordinary prefetch without another workspace verification.
  await prefetch();
  assert.equal(freshnessCalls(), statusReads + 1);
  assert.equal(prefetches.length, 0);
  // A required OT resync still prefetches inside that cooldown.
  await capture(files[0], '10%', '30%');
  await warm.pauseOtWarmMirror('run-start');
  await prefetch();
  assert.equal(prefetches.length, 1);
  assert.equal(prefetches[0].force, true);
});

test('a blocked Native status or an incomplete prefetch ZIP is retained as a prefetch error', async context => {
  for (const blocked of [true, false]) {
    let zipReads = 0;
    const { warm, tick, advance, freshnessCalls, setFreshness } = await warmFixture(context, {
      getProjectSnapshot: params => {
        zipReads += params.zipOnly ? 1 : 0;
        return { id: params.projectId, files: [], capabilities: { fullProjectSnapshot: false } };
      }
    });
    setFreshness(() => blocked ? { blocked: true, error: { code: 'native_update_required', message: 'Update required' } } : null);
    const prefetch = async () => {
      advance(mirrorHealth.PREFETCH_DEBOUNCE_MS);
      warm.scheduleMirrorPrefetch({ reason: 'composer-input', delayMs: 1 });
      await tick(1);
      await warm.settleMirrorPrefetchBeforeRun();
    };
    const statusReads = freshnessCalls();
    await prefetch();
    assert.equal(zipReads, blocked ? 0 : 1);
    // The retained error suppresses the next attempt before another status read or ZIP.
    await prefetch();
    assert.equal(freshnessCalls(), statusReads + 1);
    assert.equal(zipReads, blocked ? 0 : 1);
  }
});
