'use strict';

// Renders standalone TikZ/pgfplots figures whose source or sibling data an
// Antigravity Auto turn created or changed. `agy` may run only read-only commands, so
// Native compiles each figure once, after the turn, inside a macOS seatbelt
// sandbox, from a private copy of the source. The resulting PDF is written
// beside the source and then uploaded by the ordinary mirror collection.

const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isExecutableFile } = require('./codexCommand');
const { resolveExecutable } = require('./nativeEnvironment');
const {
  MAX_BINARY_FILE_BYTES, SUBAGENT_QUEUE_DIR, TURN_ATTACHMENTS_DIR, listWorkspaceFilesWithBaseline, writeWorkspaceFileBytes
} = require('./mirrorWorkspace');
const { redactLocalPaths } = require('../../extension/src/shared/pathRedaction');

const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec';
const MAX_FIGURES_PER_TURN = 8;
const MAX_FIGURE_SOURCE_BYTES = 256 * 1024;
const MAX_FIGURE_DATA_FILES = 20;
const MAX_FIGURE_DATA_FILE_BYTES = 2 * 1024 * 1024;
const FIGURE_DATA_EXTENSIONS = new Set(['.csv', '.dat', '.tsv', '.txt']);
const FIGURE_TIMEOUT_MS = 60_000;
const FIGURE_TOTAL_BUDGET_MS = 180_000;
const FIGURE_LOG_TAIL_LINES = 15;
const FIGURE_SOURCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.tex$/;
// Directories Native owns inside the mirror; never figure sources or data.
const RESERVED_TOP_DIRECTORIES = new Set([TURN_ATTACHMENTS_DIR, SUBAGENT_QUEUE_DIR]);
// A TeX installation below these roots holds user or temporary data and is not granted to the compiler.
const USER_DATA_ROOTS = ['/Users', '/Volumes', '/private', '/tmp', '/var', '/etc', '/System/Volumes/Data'];
// Read-only OS runtime: libraries, frameworks and the dyld shared cache locations.
const SYSTEM_READ_ROOTS = ['/System/Library', '/System/Volumes/Preboot/Cryptexes', '/System/Cryptexes', '/usr/lib'];
// Shell script for RLIMIT_FSIZE. It is a fixed literal: every variable value
// travels as a positional argument. macOS /bin/sh (bash 3.2) counts 1024-byte
// blocks, so 32768 is 32 MiB; dash or zsh as /bin/sh count 512-byte blocks (16 MiB).
// -t bounds CPU time even if Native dies and the detached group outlives its
// timeout and watchdog; -n bounds open descriptors.
const FILE_SIZE_LIMIT_SCRIPT = 'ulimit -f 32768 && ulimit -t 120 && ulimit -n 256 && exec "$@"';
const FIGURE_OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;
const FIGURE_OUTPUT_LIMIT_ENTRIES = 200;
const FIGURE_WATCHDOG_INTERVAL_MS = 250;
const KILL_GRACE_MS = 5_000;

function getFigureRenderingAvailability({ env = process.env, platform = process.platform } = {}) {
  const unavailable = reason => ({ available: false, reason, pdflatexPath: '', texInstall: null });
  if (platform !== 'darwin') return unavailable('unsupported_platform');
  if (!isExecutableFile(SANDBOX_EXEC_PATH, platform)) return unavailable('sandbox_unavailable');
  const discovered = String(env.CODEX_OVERLEAF_PDFLATEX_PATH || '');
  const pdflatexPath = path.isAbsolute(discovered) && isExecutableFile(discovered, platform)
    ? discovered
    : resolveExecutable('pdflatex', env.PATH || '', { platform, env });
  if (!pdflatexPath) return unavailable('pdflatex_not_found');
  let realPath;
  try { realPath = fs.realpathSync(pdflatexPath); } catch { return unavailable('pdflatex_not_found'); }
  const texInstall = describeTexInstall(pdflatexPath, realPath);
  // Only a recognized, specific TeX tree outside user and temporary data can be granted to the sandbox.
  if (!texInstall) return unavailable('pdflatex_location_unsupported');
  return { available: true, reason: '', pdflatexPath, texInstall };
}

// The sandbox grants reads of the TeX tree alone, so pdflatex runs by its name
// inside the tree's own bin directory: links that led there (such as MacTeX's
// /Library/TeX/texbin) need no grant. Recognized layouts are TeX Live's
// <root>/bin/<arch>/ with <root>/texmf-dist (plus a real sibling texmf-local)
// and Homebrew's .../Cellar/texlive/<version>/bin/ with share/texmf-dist.
function describeTexInstall(pdflatexPath, realPath) {
  const binDir = path.dirname(realPath);
  const execPath = path.join(binDir, path.basename(pdflatexPath));
  let roots = null;
  try {
    if (fs.realpathSync(execPath) !== realPath) return null;
    const texLiveRoot = path.dirname(path.dirname(binDir));
    const kegRoot = path.dirname(binDir);
    if (path.basename(path.dirname(binDir)) === 'bin' && isRealDirectory(path.join(texLiveRoot, 'texmf-dist'))) {
      const local = path.join(path.dirname(texLiveRoot), 'texmf-local');
      roots = [texLiveRoot, ...(isRealDirectory(local) ? [local] : [])];
    } else if (path.basename(binDir) === 'bin' && path.basename(path.dirname(kegRoot)) === 'texlive'
      && path.basename(path.dirname(path.dirname(kegRoot))) === 'Cellar' && isRealDirectory(path.join(kegRoot, 'share', 'texmf-dist'))) {
      roots = [kegRoot];
    }
  } catch {
    return null;
  }
  if (!roots || !roots.every(isGrantableTexRoot)) return null;
  return { execPath, realPath, roots };
}

function isGrantableTexRoot(root) {
  if (!path.isAbsolute(root) || root.split('/').filter(Boolean).length < 3) return false;
  const tmpRoots = [os.tmpdir()];
  try { tmpRoots.push(fs.realpathSync(os.tmpdir())); } catch { /* the lexical root still applies */ }
  return ![...USER_DATA_ROOTS, ...tmpRoots].some(denied => isWithin(root, path.resolve(denied)) || isWithin(path.resolve(denied), root));
}

function isRealDirectory(target) {
  try { return fs.lstatSync(target).isDirectory(); } catch { return false; }
}

function buildFigureSandboxProfile({ tempDir, texInstall }) {
  const quote = value => {
    if (!path.isAbsolute(value) || /["\\\0-\x1f]/.test(value)) throw new Error('Unsupported figure sandbox path.');
    return `"${value}"`;
  };
  const literals = values => values.map(value => `(literal ${quote(value)})`).join(' ');
  const subpaths = values => values.map(value => `(subpath ${quote(value)})`).join(' ');
  const ancestors = new Set();
  for (const root of texInstall.roots) {
    for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
      ancestors.add(dir);
      if (dir === path.dirname(dir)) break;
    }
  }
  return [
    '(version 1)',
    '(deny default)',
    // sandbox-exec applies the profile and then execs pdflatex. Nothing else
    // may run: without process-fork no shell or kpathsea mktex helper starts.
    `(allow process-exec ${literals([texInstall.execPath, texInstall.realPath])})`,
    '(allow signal (target self))',
    '(allow process-info* (target self))',
    // dyld and libSystem read the root directory at startup; any process aborts without it.
    '(allow file-read-data (literal "/"))',
    // kpathsea lstat()s each ancestor of its own location to find the TeX tree.
    `(allow file-read-metadata ${literals([...ancestors].sort())})`,
    `(allow file-read* ${subpaths([...SYSTEM_READ_ROOTS, ...texInstall.roots, tempDir])} (literal "/dev/null"))`,
    `(allow file-write* ${subpaths([tempDir])})`,
    '(allow file-write-data (literal "/dev/null"))'
  ].join('\n');
}

function buildFigureEnv({ texInstall, tempDir }) {
  return {
    PATH: [path.dirname(texInstall.execPath), '/usr/bin', '/bin'].join(':'),
    HOME: tempDir,
    TMPDIR: tempDir,
    TEXMFOUTPUT: tempDir,
    TEXMFHOME: path.join(tempDir, 'texmf-home'),
    TEXMFVAR: path.join(tempDir, 'texmf-var'),
    TEXMFCONFIG: path.join(tempDir, 'texmf-config'),
    openin_any: 'p',
    openout_any: 'p',
    shell_escape: 'f',
    // kpathsea never starts a font or format generator.
    MKTEXPK: '0',
    MKTEXTFM: '0',
    MKTEXFMT: '0',
    MKTEXMF: '0',
    MKTEXTEX: '0',
    MKTEXOCP: '0',
    MKTEXOFM: '0',
    // Unwrapped log lines keep the temp-dir redaction exact.
    max_print_line: '1000'
  };
}

function runSandboxedPdflatex({ texInstall, tempDir, sourceName, timeoutMs, signal }) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn('/bin/sh', [
        '-c', FILE_SIZE_LIMIT_SCRIPT, 'sh',
        SANDBOX_EXEC_PATH, '-p', buildFigureSandboxProfile({ tempDir, texInstall }),
        texInstall.execPath, '-no-shell-escape', '-no-mktex=tex', '-no-mktex=tfm', '-no-mktex=pk', '-no-mktex=fmt',
        '-interaction=nonstopmode', '-halt-on-error', sourceName
      ], { cwd: tempDir, env: buildFigureEnv({ texInstall, tempDir }), detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, output: String(error?.message || error) });
      return;
    }
    let output = '';
    let timedOut = false;
    let aborted = false;
    let outputLimited = false;
    let settled = false;
    const collect = chunk => { output = (output + chunk).slice(-8192); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const killGroup = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already exited */ } }
    };
    let graceTimer = null;
    const stop = () => {
      killGroup();
      graceTimer ||= setTimeout(() => finish(null), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, Math.max(1, timeoutMs));
    // RLIMIT_FSIZE bounds each file; this bounds the temp dir's total size and entry count.
    const watchdog = setInterval(() => {
      if (!outputLimited && exceedsOutputLimit(tempDir)) { outputLimited = true; stop(); }
    }, FIGURE_WATCHDOG_INTERVAL_MS);
    const onAbort = () => { aborted = true; stop(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.on('error', error => { collect(String(error?.message || error)); finish(null); });
    child.on('close', (code, signalName) => {
      if (signalName === 'SIGXFSZ') outputLimited = true;
      finish(code);
    });
    function finish(code) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      clearInterval(watchdog);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, timedOut, aborted, outputLimited, output });
    }
  });
}

// Walks at most FIGURE_OUTPUT_LIMIT_ENTRIES entries without following links.
function exceedsOutputLimit(root) {
  let entries = 0;
  let bytes = 0;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    let handle;
    try { handle = fs.opendirSync(directory); } catch { continue; }
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        entries += 1;
        if (entries > FIGURE_OUTPUT_LIMIT_ENTRIES) return true;
        const target = path.join(directory, entry.name);
        let stat;
        try { stat = fs.lstatSync(target); } catch { continue; }
        if (stat.isDirectory()) pending.push(target);
        else bytes += stat.size;
        if (bytes > FIGURE_OUTPUT_LIMIT_BYTES) return true;
      }
    } catch {
      // A directory removed mid-walk counts as empty.
    } finally {
      try { handle.closeSync(); } catch { /* cleanup must not stop the watchdog */ }
    }
  }
  return false;
}

async function renderChangedFigures({
  projectId, rootDir, signal, emit = () => {}, env = process.env,
  availability = getFigureRenderingAvailability({ env }),
  runCompiler = runSandboxedPdflatex,
  timeoutMs = FIGURE_TIMEOUT_MS, totalBudgetMs = FIGURE_TOTAL_BUDGET_MS
} = {}) {
  const summary = { rendered: [], failed: [], skipped: [], aborted: false };
  if (!availability?.available) return summary;
  let selection;
  try {
    selection = selectFigureCandidates({ projectId, rootDir });
  } catch {
    const message = 'Skipped figure rendering because the mirror baseline or workspace could not be read.';
    emit('overleaf.figure.skipped', message,
      { reason: 'baseline_unavailable', files: [], logTail: message }, 'warning');
    return summary;
  }
  const { candidates, skipped } = selection;
  summary.skipped.push(...skipped, ...candidates.slice(MAX_FIGURES_PER_TURN).map(candidate => ({ path: candidate.path, reason: 'figure_limit' })));
  const deadline = Date.now() + totalBudgetMs;
  const queue = candidates.slice(0, MAX_FIGURES_PER_TURN);
  for (let index = 0; index < queue.length; index += 1) {
    const candidate = queue[index];
    if (signal?.aborted) { summary.aborted = true; return summary; }
    if (Date.now() >= deadline) {
      summary.skipped.push(...queue.slice(index).map(item => ({ path: item.path, reason: 'time_budget' })));
      break;
    }
    const outcome = await renderFigure(candidate, {
      projectId, rootDir, signal, texInstall: availability.texInstall, runCompiler, timeoutMs, deadline
    });
    if (outcome.aborted || signal?.aborted) { summary.aborted = true; return summary; }
    if (outcome.skipped) {
      summary.skipped.push({ path: candidate.path, reason: outcome.reason });
    } else if (outcome.ok) {
      summary.rendered.push(outcome.pdfPath);
      emit('overleaf.figure.rendered', `Rendered figure ${outcome.pdfPath}`,
        { source: candidate.path, path: outcome.pdfPath, size: outcome.size }, 'completed');
    } else {
      summary.failed.push({ path: candidate.path, reason: outcome.reason });
      emit('overleaf.figure.failed', `Figure ${candidate.path} was not rendered; its source still syncs`,
        { source: candidate.path, path: outcome.pdfPath, reason: outcome.reason, logTail: outcome.logTail || '' }, 'warning');
    }
  }
  if (summary.skipped.length) {
    emit('overleaf.figure.skipped', `Skipped ${summary.skipped.length} figure source(s)`,
      { count: summary.skipped.length, files: summary.skipped }, 'warning');
  }
  return summary;
}

// Preserve path order within each group, giving source edits first use of the turn limit.
function selectFigureCandidates({ projectId, rootDir }) {
  const { workspacePath, files, baselineHashes, unreadPaths } = listWorkspaceFilesWithBaseline({ projectId, rootDir });
  const dataByDirectory = new Map();
  // The workspace inventory is sorted. Include unread paths even when the
  // last snapshot left no local copy, and never read their retained bytes.
  for (const filePath of [...files, ...unreadPaths]) {
    const name = path.posix.basename(filePath);
    if (name.startsWith('.') || name.includes('\\') || !FIGURE_DATA_EXTENSIONS.has(path.posix.extname(name).toLowerCase())) continue;
    const directory = path.posix.dirname(filePath);
    if (!dataByDirectory.has(directory)) dataByDirectory.set(directory, { names: [], unavailable: false });
    const data = dataByDirectory.get(directory);
    if (unreadPaths.has(filePath)) data.unavailable = true;
    else data.names.push(name);
  }
  const sourceChanges = [];
  const dataOnlyChanges = [];
  const skipped = [];
  for (const filePath of files) {
    if (!filePath.includes('/') || !filePath.endsWith('.tex') || filePath.includes('\\')) continue;
    if (RESERVED_TOP_DIRECTORIES.has(filePath.split('/')[0])) continue;
    if (!hasRealParentDirectories(workspacePath, filePath)) continue;
    const absolute = path.join(workspacePath, ...filePath.split('/'));
    const read = readRegularFile(absolute, MAX_FIGURE_SOURCE_BYTES);
    if (!read || !declaresStandaloneClass(read.bytes.toString('utf8'))) continue;
    const whole = read.truncated ? readRegularFile(absolute, MAX_BINARY_FILE_BYTES) : read;
    const directory = path.posix.dirname(filePath);
    const data = dataByDirectory.get(directory);
    const sourceUnchanged = whole && !whole.truncated && baselineHashes.get(filePath) === sha256(whole.bytes);
    if (sourceUnchanged) {
      if (!data) continue;
      data.changed ??= hasChangedFigureData(path.dirname(absolute), directory, data.names, baselineHashes);
      if (!data.changed) continue;
    }
    if (read.truncated) skipped.push({ path: filePath, reason: 'source_too_large' });
    else if (!FIGURE_SOURCE_NAME_RE.test(path.posix.basename(filePath))) skipped.push({ path: filePath, reason: 'unsupported_name' });
    else if (data?.unavailable) skipped.push({ path: filePath, reason: 'figure_data_unavailable' });
    else {
      const group = sourceUnchanged ? dataOnlyChanges : sourceChanges;
      group.push({ path: filePath, workspacePath, absolute, bytes: read.bytes, dataNames: data?.names || [] });
    }
  }
  return { candidates: sourceChanges.concat(dataOnlyChanges), skipped };
}

// Every directory from the workspace root to the file's parent must be a real
// directory (lstat, never a link) whose real path stays inside the workspace.
function hasRealParentDirectories(workspacePath, filePath) {
  try {
    let current = workspacePath;
    for (const segment of path.posix.dirname(filePath).split('/')) {
      current = path.join(current, segment);
      if (!fs.lstatSync(current).isDirectory()) return false;
    }
    return isWithin(fs.realpathSync(current), fs.realpathSync(workspacePath));
  } catch {
    return false;
  }
}

function declaresStandaloneClass(source) {
  const uncommented = String(source).split(/\r\n|\r|\n/)
    .map(line => line.replace(/(^|[^\\])((?:\\\\)*)%.*$/, '$1$2'))
    .join('\n');
  const match = /\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/.exec(uncommented);
  return Boolean(match) && match[1].trim() === 'standalone';
}

async function renderFigure(candidate, { projectId, rootDir, signal, texInstall, runCompiler, timeoutMs, deadline }) {
  const sourceName = path.posix.basename(candidate.path);
  const stem = sourceName.slice(0, -'.tex'.length);
  const pdfPath = `${path.posix.dirname(candidate.path)}/${stem}.pdf`;
  let tempDir = '';
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-figure-'));
    tempDir = fs.realpathSync(tempDir);
    // The compiler sees only these copies, never the mirror itself.
    fs.writeFileSync(path.join(tempDir, sourceName), candidate.bytes, { flag: 'wx' });
    // Recheck the directory before opening any sibling data.
    if (!hasRealParentDirectories(candidate.workspacePath, candidate.path)) return { ok: false, reason: 'unsafe_source', pdfPath, logTail: '' };
    for (const { name, bytes } of readFigureDataFiles(path.dirname(candidate.absolute), candidate.dataNames)) {
      fs.writeFileSync(path.join(tempDir, name), bytes, { flag: 'wx' });
    }
    if (signal?.aborted) return { aborted: true };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { skipped: true, reason: 'time_budget' };
    const result = await runCompiler({ texInstall, tempDir, sourceName, timeoutMs: Math.min(timeoutMs, remaining), signal });
    if (result?.aborted || signal?.aborted) return { aborted: true };
    const failure = reason => ({ ok: false, reason, pdfPath, logTail: readLogTail(tempDir, `${stem}.log`, result?.output) });
    if (result?.outputLimited) return failure('output_limit');
    if (result?.timedOut) return failure('timeout');
    if (result?.code !== 0) return failure('compile_failed');
    const pdf = readRegularFile(path.join(tempDir, `${stem}.pdf`), MAX_BINARY_FILE_BYTES);
    if (!pdf) return failure('pdf_missing');
    if (pdf.truncated) return failure('pdf_too_large');
    if (!pdf.bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) return failure('pdf_invalid');
    try {
      writeWorkspaceFileBytes({ projectId, rootDir, filePath: pdfPath, bytes: pdf.bytes });
    } catch {
      return { ok: false, reason: 'unsafe_target', pdfPath, logTail: '' };
    }
    return { ok: true, pdfPath, size: pdf.bytes.length };
  } catch (error) {
    return { ok: false, reason: 'render_error', pdfPath, logTail: redactFigureText(String(error?.message || ''), tempDir) };
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* cleanup must not replace the outcome */ }
    }
  }
}

function hasChangedFigureData(sourceDir, directory, names, baselineHashes) {
  for (const { name, bytes } of readFigureDataFiles(sourceDir, names)) {
    if (baselineHashes.get(`${directory}/${name}`) !== sha256(bytes)) return true;
  }
  return false;
}

// Selection and staging use the same bounded set, without retaining data
// buffers for every directory while the queue waits for the compiler.
function* readFigureDataFiles(sourceDir, names) {
  let count = 0;
  for (const name of names) {
    if (count >= MAX_FIGURE_DATA_FILES) break;
    const target = path.join(sourceDir, name);
    let stat;
    try { stat = fs.lstatSync(target); } catch { continue; }
    if (!stat.isFile() || stat.size > MAX_FIGURE_DATA_FILE_BYTES) continue;
    const read = readRegularFile(target, MAX_FIGURE_DATA_FILE_BYTES);
    if (!read || read.truncated) continue;
    yield { name, bytes: read.bytes };
    count += 1;
  }
}

// Reads at most maxBytes (the last maxBytes with fromEnd) of a regular,
// singly linked file without following a final link.
function readRegularFile(filePath, maxBytes, { fromEnd = false } = {}) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1) return null;
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes));
    const start = fromEnd ? stat.size - buffer.length : 0;
    let offset = 0;
    while (offset < buffer.length) {
      const read = fs.readSync(descriptor, buffer, offset, buffer.length - offset, start + offset);
      if (!read) break;
      offset += read;
    }
    return { bytes: buffer.subarray(0, offset), truncated: stat.size > maxBytes };
  } catch {
    return null;
  } finally {
    try { fs.closeSync(descriptor); } catch { /* preserve the read outcome */ }
  }
}

function readLogTail(tempDir, logName, fallback = '') {
  const read = readRegularFile(path.join(tempDir, logName), 64 * 1024, { fromEnd: true });
  const log = read?.bytes.toString('utf8');
  const text = log?.trim() ? log : String(fallback || '');
  const lines = text.split(/\r\n|\r|\n/);
  // Drop TeX's indented memory statistics so the tail keeps the error lines.
  const stats = lines.findLastIndex(line => line.startsWith('Here is how much of TeX\'s memory you used:'));
  if (stats >= 0) {
    let end = stats + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end])) end += 1;
    lines.splice(stats, end - stats);
  }
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  // Redact before truncating so a temp path cut at the column limit cannot escape redaction.
  return lines.slice(-FIGURE_LOG_TAIL_LINES).map(line => redactFigureText(line, tempDir).slice(0, 240)).join('\n');
}

function redactFigureText(text, tempDir) {
  let value = String(text || '');
  if (tempDir) {
    const variants = new Set([tempDir, tempDir.replace(/^\/private\/var\//, '/var/'), tempDir.replace(/^\/private\/tmp\//, '/tmp/')]);
    for (const variant of [...variants].sort((left, right) => right.length - left.length)) value = value.split(variant).join('<figure>');
  }
  return redactLocalPaths(value, '<local-path>').slice(0, 4000);
}

function isWithin(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

module.exports = {
  MAX_FIGURES_PER_TURN,
  buildFigureEnv,
  buildFigureSandboxProfile,
  getFigureRenderingAvailability,
  renderChangedFigures,
  runSandboxedPdflatex
};
