'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const Mirror = require('../../native-host/src/mirrorWorkspace');
const Figures = require('../../native-host/src/figureRenderer');

const repo = path.resolve(__dirname, '../..');
const availability = Figures.getFigureRenderingAvailability({
  env: { PATH: [process.env.PATH, '/Library/TeX/texbin', '/opt/homebrew/bin', '/usr/local/bin'].join(':') }
});
const { texInstall } = availability;
const skip = process.platform !== 'darwin' ? 'macOS only' : !availability.available ? `figure rendering unavailable: ${availability.reason}` : false;
const tex = (...lines) => lines.join('\n') + '\n';
const figure = (...body) => tex('\\documentclass{standalone}', ...body, '\\begin{document}X\\end{document}');
// \openin and pdfTeX's file primitives on one file, recorded in the PDF info dictionary.
const probeEntry = (key, file) => `\\immediate\\openin\\probe=${file}\\relax`
  + `\\ifeof\\probe\\def\\res{BLOCKED}\\else\\def\\res{READ}\\fi\\immediate\\closein\\probe`
  + `\\pdfinfo{/${key} (\\res;D:\\pdffiledump offset 0 length 8 {${file}};M:\\pdfmdfivesum file {${file}};S:\\pdffilesize{${file}})}`;
const probeDocument = files => figure('\\pdfcompresslevel=0 \\pdfobjcompresslevel=0 \\newread\\probe',
  ...files.map((file, index) => probeEntry(`P${index}`, file)));
const probeResults = pdf => Object.fromEntries([...pdf.matchAll(/\/P(\d+) \(([^)]*)\)/g)].map(match => [Number(match[1]), match[2]]));
const BLOCKED = 'BLOCKED;D:;M:;S:';
const openoutDocument = targets => figure('\\newwrite\\out', ...targets.map(target =>
  `\\immediate\\openout\\out=${target}\\immediate\\write\\out{WRITTEN}\\immediate\\closeout\\out`));
const isTexSafe = file => /^[A-Za-z0-9._/-]+$/.test(file);
const firstReadableFile = files => files.find(file => {
  try { fs.closeSync(fs.openSync(file, 'r')); return isTexSafe(file) && fs.statSync(file).isFile(); } catch { return false; }
});
const filesIn = directory => { try { return fs.readdirSync(directory).sort().map(name => path.join(directory, name)); } catch { return []; } };

// Planted markers inside the checkout (under /Users on a typical Mac), beside
// the figure temp dirs and in /private/var/tmp, plus readable system files.
function plantSecrets(t) {
  const marker = `MRK${process.pid}QZ`;
  const roots = [repo, os.tmpdir(), '/private/var/tmp'];
  const planted = roots.map(root => fs.realpathSync(fs.mkdtempSync(path.join(root, root === repo ? '.figure-escape-' : 'codex-overleaf-figure-escape-'))));
  t.after(() => { for (const directory of planted) fs.rmSync(directory, { recursive: true, force: true }); });
  for (const directory of planted) fs.writeFileSync(path.join(directory, 'secret.txt'), `${marker}\n`);
  const known = [
    '/etc/hosts',
    firstReadableFile(filesIn('/Library/Preferences').filter(file => file.endsWith('.plist'))),
    firstReadableFile([...filesIn('/opt/homebrew/etc'), ...filesIn('/usr/local/etc')])
  ].filter(Boolean);
  return {
    marker,
    reads: [...planted.map(directory => path.join(directory, 'secret.txt')), ...known, `/System/Volumes/Data${path.join(planted[0], 'secret.txt')}`],
    outsideTargets: planted.map(directory => path.join(directory, 'written.tex'))
  };
}

async function mirrorWith(t, files) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figure-mirror-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const location = { rootDir, projectId: 'figure-platform' };
  const { workspacePath } = await Mirror.syncOverleafToMirror({ ...location, project: { files: [{ path: 'main.tex', content: '\\documentclass{article}' }] } });
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(workspacePath, file)), { recursive: true });
    fs.writeFileSync(path.join(workspacePath, file), text);
  }
  const compiled = [];
  const render = () => Figures.renderChangedFigures({
    ...location, availability,
    runCompiler: async input => {
      const result = await Figures.runSandboxedPdflatex(input);
      const files = fs.readdirSync(input.tempDir).sort();
      const sizes = Object.fromEntries(files.map(name => [name, fs.lstatSync(path.join(input.tempDir, name)).size]));
      compiled.push({ tempDir: input.tempDir, sourceName: input.sourceName, files, sizes });
      return result;
    }
  });
  return { workspacePath, compiled, render };
}

test('a figure renders in the sandbox while reads, writes and file primitives outside its temp dir are refused', { skip, timeout: 120000 }, async t => {
  const secrets = plantSecrets(t);
  const { workspacePath, compiled, render } = await mirrorWith(t, {
    'figures/data.csv': 'x,y\n0,0\n1,1\n2,4\n',
    'figures/plot.tex': tex('\\documentclass[tikz,border=2pt]{standalone}', '\\usepackage{pgfplots}', '\\pgfplotsset{compat=1.18}',
      '\\begin{document}\\begin{tikzpicture}\\begin{axis}[width=5cm]\\addplot table[col sep=comma]{data.csv};\\end{axis}\\end{tikzpicture}\\end{document}'),
    'escape/local.dat': '0123456789',
    'escape/input.tex': figure(`\\input{${secrets.reads[0]}}`),
    'escape/probe.tex': probeDocument([...secrets.reads, 'local.dat']),
    'escape/write.tex': openoutDocument(secrets.outsideTargets),
    // A missing font: kpathsea's mktex helpers are disabled, so nothing tries to generate it.
    'escape/font.tex': figure('\\font\\missing=cmrnosuchfont10 \\missing X')
  });
  const summary = await render();
  // A normal pgfplots figure with a sibling data file compiles.
  assert.deepEqual(summary.rendered, ['escape/probe.pdf', 'figures/plot.pdf']);
  assert.equal(fs.readFileSync(path.join(workspacePath, 'figures/plot.pdf')).subarray(0, 5).toString(), '%PDF-');
  assert.deepEqual(summary.failed, ['font', 'input', 'write'].map(name => ({ path: `escape/${name}.tex`, reason: 'compile_failed' })));
  assert.equal(fs.existsSync(path.join(workspacePath, 'escape/input.pdf')), false);
  // \openin and the file primitives see nothing outside the temp dir; the copied control is readable.
  const probe = fs.readFileSync(path.join(workspacePath, 'escape/probe.pdf'), 'latin1');
  const results = probeResults(probe);
  assert.deepEqual(secrets.reads.map((_, index) => results[index]), secrets.reads.map(() => BLOCKED));
  assert.match(results[secrets.reads.length], /^READ;D:3031323334353637;M:[0-9A-F]{32};S:10$/);
  assert.equal(probe.includes(secrets.marker), false);
  assert.deepEqual(secrets.outsideTargets.filter(target => fs.existsSync(target)), []);
  // No missfont.log or texmf-var: no font generation was attempted.
  assert.deepEqual(compiled.find(entry => entry.sourceName === 'font.tex').files, ['font.log', 'font.tex', 'local.dat']);
  assert.deepEqual(compiled.filter(entry => fs.existsSync(entry.tempDir)), []);
});

test('the allowlist alone refuses outside reads, writes, network and helper processes with kpathsea checks relaxed', { skip, timeout: 120000 }, t => {
  const secrets = plantSecrets(t);
  const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-figure-')));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const profile = Figures.buildFigureSandboxProfile({ tempDir, texInstall });
  assert.match(profile, /^\(deny default\)$/m);
  assert.doesNotMatch(profile, /network|mach-|ipc-|process-fork|sysctl/);
  // Relaxed kpathsea checks and mktex helpers on: the seatbelt is the only barrier.
  const env = { ...Figures.buildFigureEnv({ texInstall, tempDir }), openin_any: 'a', openout_any: 'a' };
  for (const name of Object.keys(env)) if (name.startsWith('MKTEX')) delete env[name];
  const compile = (name, text) => {
    fs.writeFileSync(path.join(tempDir, name), text);
    return spawnSync('/usr/bin/sandbox-exec', ['-p', profile, texInstall.execPath, '-no-shell-escape',
      '-interaction=nonstopmode', '-halt-on-error', name], { cwd: tempDir, env, encoding: 'latin1', timeout: 60000 });
  };
  const probe = compile('probe.tex', probeDocument(secrets.reads));
  assert.equal(probe.status, 0);
  const results = probeResults(fs.readFileSync(path.join(tempDir, 'probe.pdf'), 'latin1'));
  assert.deepEqual(secrets.reads.map((_, index) => results[index]), secrets.reads.map(() => BLOCKED));
  secrets.reads.forEach((file, index) => {
    // TeX's primitive \input, not LaTeX's \IfFileExists wrapper.
    const input = compile(`input${index}.tex`, `\\csname @@input\\endcsname ${file} \\relax\n`);
    const log = fs.readFileSync(path.join(tempDir, `input${index}.log`), 'latin1');
    assert.notEqual(input.status, 0);
    assert.equal(log.includes(`(${file}`) || log.includes(secrets.marker), false, file);
  });
  assert.notEqual(compile('write.tex', openoutDocument(secrets.outsideTargets)).status, 0);
  assert.deepEqual(secrets.outsideTargets.filter(target => fs.existsSync(target)), []);
  // kpathsea tries mktextfm for the missing font; the profile refuses to fork it.
  const font = compile('font.tex', figure('\\font\\missing=cmrnosuchfont10 \\missing X'));
  assert.notEqual(font.status, 0);
  assert.match(font.stderr, /fork\(\): Operation not permitted/);
  assert.equal(fs.existsSync(path.join(tempDir, 'texmf-var')), false);
});

test('per-file and temp-dir output limits stop runaway writes with output_limit', { skip, timeout: 120000 }, async t => {
  const line = '\\def\\a{x}\\edef\\a{\\a\\a\\a\\a}\\edef\\a{\\a\\a\\a\\a}\\edef\\a{\\a\\a\\a\\a}\\edef\\a{\\a\\a\\a\\a}\\edef\\a{\\a\\a\\a}';
  const { compiled, render } = await mirrorWith(t, {
    // About 88 MiB into one file: RLIMIT_FSIZE ends it at 32 MiB.
    'limits/big.tex': figure('\\newwrite\\o \\immediate\\openout\\o=big.out', line,
      '\\count255=0 \\loop\\immediate\\write\\o{\\a}\\advance\\count255 1 \\ifnum\\count255<90000 \\repeat'),
    // Endless new files: the watchdog's entry limit.
    'limits/many.tex': figure('\\newwrite\\o \\count255=0',
      '\\loop\\immediate\\openout\\o=f\\the\\count255.out \\immediate\\write\\o{x}\\immediate\\closeout\\o\\advance\\count255 1 \\iftrue\\repeat'),
    // Three growing files, each below the per-file limit: the watchdog's size limit.
    'limits/wide.tex': figure('\\newwrite\\oa \\newwrite\\ob \\newwrite\\oc', line,
      '\\immediate\\openout\\oa=a.out \\immediate\\openout\\ob=b.out \\immediate\\openout\\oc=c.out',
      '\\loop\\immediate\\write\\oa{\\a}\\immediate\\write\\ob{\\a}\\immediate\\write\\oc{\\a}\\iftrue\\repeat')
  });
  const summary = await render();
  assert.deepEqual(summary.failed, ['big', 'many', 'wide'].map(name => ({ path: `limits/${name}.tex`, reason: 'output_limit' })));
  // Cut by the per-file limit (32 MiB, or 16 MiB if /bin/sh counts 512-byte blocks), not by the watchdog.
  const big = compiled.find(entry => entry.sourceName === 'big.tex').sizes['big.out'];
  assert.ok(big >= 16 * 1024 * 1024 && big <= 32 * 1024 * 1024, String(big));
  assert.deepEqual(compiled.filter(entry => fs.existsSync(entry.tempDir)), []);
});

test('a runaway figure is killed at its timeout and Stop ends rendering', { skip, timeout: 60000 }, async t => {
  const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-figure-')));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const sourceName = `runaway${process.pid}.tex`;
  fs.writeFileSync(path.join(tempDir, sourceName), tex('\\documentclass{standalone}', '\\def\\x{\\x}\\x'));
  const running = () => spawnSync('/usr/bin/pgrep', ['-f', sourceName], { encoding: 'utf8' }).stdout.trim();
  const timedOut = await Figures.runSandboxedPdflatex({ texInstall, tempDir, sourceName, timeoutMs: 1500 });
  assert.equal(timedOut.timedOut, true);
  assert.equal(running(), '');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 500);
  const stopped = await Figures.runSandboxedPdflatex({ texInstall, tempDir, sourceName, timeoutMs: 30000, signal: controller.signal });
  assert.equal(stopped.aborted, true);
  assert.equal(running(), '');
});

test('a TeX tree inside temporary or user data is never granted to the sandbox', { skip: process.platform !== 'darwin' && 'macOS only' }, t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'figure-texlive-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // A complete TeX Live layout, recognized but below the temp dir.
  const bin = path.join(root, '2026', 'bin', 'universal-darwin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(root, '2026', 'texmf-dist'));
  fs.writeFileSync(path.join(bin, 'pdftex'), '#!/bin/sh\n', { mode: 0o755 });
  fs.symlinkSync('pdftex', path.join(bin, 'pdflatex'));
  const result = Figures.getFigureRenderingAvailability({ env: { CODEX_OVERLEAF_PDFLATEX_PATH: path.join(bin, 'pdflatex'), PATH: '' } });
  assert.deepEqual([result.available, result.reason, result.texInstall], [false, 'pdflatex_location_unsupported', null]);
});
