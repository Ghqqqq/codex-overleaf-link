'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Mirror = require('../../native-host/src/mirrorWorkspace');
const { MAX_FIGURES_PER_TURN, renderChangedFigures } = require('../../native-host/src/figureRenderer');

const figure = '\\documentclass{standalone}\n\\begin{document}X\\end{document}\n';

async function mirrorWith(t, baseline = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figure-mirror-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const location = { rootDir, projectId: 'figure-test' };
  const sync = (files, skipped = []) => Mirror.syncOverleafToMirror({
    ...location, project: {
      files: Object.entries({ 'main.tex': '\\documentclass{article}', ...files }).map(([path, content]) => ({ path, content })),
      capabilities: { skipped }
    }
  });
  const { workspacePath } = await sync(baseline);
  const write = (file, bytes) => {
    const target = path.join(workspacePath, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  };
  const render = (runCompiler, options = {}) => renderChangedFigures({
    ...location, availability: { available: true }, runCompiler, ...options
  });
  return { location, workspacePath, write, sync, render };
}

function compile({ tempDir, sourceName }) {
  fs.writeFileSync(path.join(tempDir, sourceName.replace(/\.tex$/, '.pdf')), '%PDF-1.5\n');
  return { code: 0 };
}

test('a cleanup error preserves the result and a compiler exception fails only its own figure', async t => {
  const { write, render } = await mirrorWith(t);
  for (const name of ['a', 'b', 'c']) write(`fig/${name}.tex`, figure);
  const remove = fs.rmSync;
  let busyDir, cleanupAttempts = 0;
  t.after(() => { if (busyDir) remove(busyDir, { recursive: true, force: true }); });
  t.mock.method(fs, 'rmSync', (target, options) => {
    if (target !== busyDir) return remove(target, options);
    cleanupAttempts++;
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  const summary = await render(input => {
    if (input.sourceName === 'a.tex') busyDir = input.tempDir;
    if (input.sourceName === 'b.tex') throw new Error('unexpected compiler error');
    return compile(input);
  });
  assert.ok(cleanupAttempts > 0);
  assert.deepEqual(summary.rendered, ['fig/a.pdf', 'fig/c.pdf']);
  assert.deepEqual(summary.failed, [{ path: 'fig/b.tex', reason: 'render_error' }]);
});

test('unread sibling paths block staging even if the mirror still holds old data', async t => {
  const { location, workspacePath, sync, write, render } = await mirrorWith(t, { 'fig/data.csv': 'stale' });
  await sync({}, [{ path: 'fig/data.csv', reason: 'binary_project_too_large' }]);
  assert.equal(fs.readFileSync(path.join(workspacePath, 'fig/data.csv'), 'utf8'), 'stale');
  write('fig/plot.tex', figure);
  const compiler = t.mock.fn(compile);
  const summary = await render(compiler);
  assert.equal(compiler.mock.callCount(), 0);
  assert.deepEqual(summary.skipped, [{ path: 'fig/plot.tex', reason: 'figure_data_unavailable' }]);
  assert.deepEqual(Mirror.listWorkspaceFilesWithBaseline(location).unreadPaths, new Set(['fig/data.csv']));
});

test('a failed baseline read skips rendering with one warning instead of using retained data', async t => {
  const { location, workspacePath, sync, write, render } = await mirrorWith(t, { 'fig/data.csv': 'stale' });
  await sync({}, [{ path: 'fig/data.csv', reason: 'binary_project_too_large' }]);
  write('fig/plot.tex', figure);
  const { baselinePath } = Mirror.getProjectMirror(location.projectId, location);
  const readFile = fs.readFileSync;
  let failOnce = true;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === baselinePath && failOnce) {
      failOnce = false;
      throw Object.assign(new Error('read failed'), { code: 'EIO' });
    }
    return readFile(target, ...args);
  });
  const compiler = t.mock.fn(compile);
  const warnings = [];
  const summary = await render(compiler, {
    emit: (type, title, detail, status) => warnings.push([type, status, detail.reason])
  });
  assert.equal(compiler.mock.callCount(), 0);
  assert.deepEqual(warnings, [['overleaf.figure.skipped', 'warning', 'baseline_unavailable']]);
  assert.deepEqual(summary, { rendered: [], failed: [], skipped: [], aborted: false });
  assert.equal(fs.existsSync(path.join(workspacePath, 'fig/plot.pdf')), false);
});

test('new and edited sources take priority over data-only siblings before the figure cap', async t => {
  const siblings = Array.from({ length: MAX_FIGURES_PER_TURN }, (_, index) => `fig/a${index}`);
  const { write, render } = await mirrorWith(t, Object.fromEntries(siblings.map(stem => [`${stem}.tex`, figure])));
  write('fig/loss_curve.tex', figure);
  write('fig/loss_curve.txt', 'values');
  const added = await render(compile);
  assert.deepEqual(added.rendered, ['fig/loss_curve.pdf', ...siblings.slice(0, -1).map(stem => `${stem}.pdf`)]);
  assert.deepEqual(added.skipped, [{ path: `${siblings.at(-1)}.tex`, reason: 'figure_limit' }]);

  write(`${siblings.at(-1)}.tex`, figure + '% edited\n');
  const edited = await render(compile);
  assert.deepEqual(edited.rendered, [`${siblings.at(-1)}.pdf`, 'fig/loss_curve.pdf', ...siblings.slice(0, -2).map(stem => `${stem}.pdf`)]);
  assert.deepEqual(edited.skipped, [{ path: `${siblings.at(-2)}.tex`, reason: 'figure_limit' }]);
});

test('only new or changed data within staging limits rerenders unchanged sibling sources', async t => {
  const baseline = {
    'changed/plot.tex': figure, 'changed/data.txt': 'old', 'added/plot.tex': figure,
    'other/plot.tex': figure, 'other/data.txt': 'unchanged', 'full/plot.tex': figure
  };
  for (let index = 0; index < 20; index++) baseline[`full/${index}.txt`] = 'same';
  const { write, render } = await mirrorWith(t, baseline);
  write('changed/data.txt', 'new');
  write('added/data.csv', 'added');
  write('other/large.dat', Buffer.alloc(2 * 1024 * 1024 + 1));
  write('full/z.tsv', 'beyond count limit');
  const staged = [];
  const summary = await render(input => {
    for (const name of fs.readdirSync(input.tempDir)) {
      if (name !== input.sourceName) staged.push([name, fs.readFileSync(path.join(input.tempDir, name), 'utf8')]);
    }
    return compile(input);
  });
  assert.deepEqual(summary.rendered, ['added/plot.pdf', 'changed/plot.pdf']);
  assert.deepEqual(staged, [['data.csv', 'added'], ['data.txt', 'new']]);
  assert.deepEqual(summary.failed, []);
  assert.deepEqual(summary.skipped, []);
});

test('staging reduces the compiler timeout and can exhaust the turn budget before launch', async t => {
  const { write, render } = await mirrorWith(t);
  write('fig/a.tex', figure);
  write('fig/b.tex', figure);
  write('fig/data.txt', 'values');
  let clock = 0;
  t.mock.method(Date, 'now', () => clock);
  const writeFile = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    writeFile(target, ...args);
    if (path.basename(target) === 'data.txt') clock += 5;
  });
  const compiler = t.mock.fn(compile);
  const summary = await render(compiler, { timeoutMs: 100, totalBudgetMs: 10 });
  assert.equal(compiler.mock.callCount(), 1);
  assert.equal(compiler.mock.calls[0].arguments[0].timeoutMs, 5);
  assert.deepEqual(summary.rendered, ['fig/a.pdf']);
  assert.deepEqual(summary.skipped, [{ path: 'fig/b.tex', reason: 'time_budget' }]);
  assert.deepEqual(summary.failed, []);
});

test('empty and blank logs retain redacted compiler output', async t => {
  const { write, render } = await mirrorWith(t);
  write('fig/a.tex', figure);
  write('fig/b.tex', figure);
  const tails = [];
  await render(({ tempDir, sourceName }) => {
    fs.writeFileSync(path.join(tempDir, sourceName.replace(/\.tex$/, '.log')), sourceName === 'a.tex' ? '' : ' \n\t');
    return { code: 1, output: `compiler failed in ${tempDir}` };
  }, { emit: (type, title, detail) => { if (type === 'overleaf.figure.failed') tails.push(detail.logTail); } });
  assert.deepEqual(tails, ['compiler failed in <figure>', 'compiler failed in <figure>']);
});

test('a partial temporary write leaves the original PDF intact and no mirror debris', async t => {
  const { location, workspacePath, write } = await mirrorWith(t);
  write('fig/plot.pdf', 'original');
  const writeFile = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, bytes, options) => {
    writeFile(target, bytes.subarray(0, 2), options);
    throw Object.assign(new Error('out of space'), { code: 'ENOSPC' });
  });
  assert.throws(() => Mirror.writeWorkspaceFileBytes({
    ...location, filePath: 'fig/plot.pdf', bytes: Buffer.from('%PDF-1.5')
  }), { code: 'ENOSPC' });
  assert.deepEqual(fs.readdirSync(path.join(workspacePath, 'fig')), ['plot.pdf']);
  assert.equal(fs.readFileSync(path.join(workspacePath, 'fig/plot.pdf'), 'utf8'), 'original');
});
