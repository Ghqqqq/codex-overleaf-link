'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { logDebug } = require('./debugLog');
const { isAbsoluteExecutablePath } = require('./codexCommand');
const {
  buildCodexRuntimeIdentity,
  discoverCodexCandidates,
  executableExtensions,
  getCodexRuntimeIdentityFromEnv,
  isExecutableFile,
  resolveCodexPath,
  serializeCodexRuntimeIdentity
} = require('./codexRuntimeIdentity');

const TOOL_NAMES = ['codex', 'latexmk', 'pdflatex', 'xelatex', 'lualatex', 'bibtex', 'biber'];
const LATEX_TOOL_NAMES = ['latexmk', 'pdflatex', 'xelatex', 'lualatex', 'bibtex', 'biber'];
const SUPPORTED_PLATFORMS = new Set(['darwin', 'linux', 'win32']);

function buildNativeRuntimeEnv(baseEnv = process.env, options = {}) {
  const env = { ...baseEnv };
  const explicitCodexPath = String(baseEnv.CODEX_OVERLEAF_CODEX_PATH || '').trim();
  const runtimeOptions = { ...options, platform: getNativeRuntimePlatform(options) };
  const loginShellEnv = options.readLoginShellEnv
    ? options.readLoginShellEnv(baseEnv, runtimeOptions)
    : readLoginShellEnv(baseEnv, runtimeOptions);
  const defaultPathSegments = Object.hasOwn(options, 'defaultPathSegments')
    ? options.defaultPathSegments
    : getDefaultPathSegments(baseEnv, runtimeOptions);
  const pathSegments = [
    ...getPathValues(loginShellEnv, runtimeOptions),
    ...getPathValues(baseEnv, runtimeOptions),
    ...defaultPathSegments
  ];

  env.PATH = mergePathSegments(pathSegments, runtimeOptions);
  normalizePathKeys(env, env.PATH, runtimeOptions);
  env.CODEX_OVERLEAF_ENV_READY = '1';
  env.CODEX_OVERLEAF_PLATFORM = runtimeOptions.platform;

  for (const tool of TOOL_NAMES) {
    env[getToolEnvName(tool)] = resolveExecutable(tool, env.PATH, { ...runtimeOptions, env }) || '';
  }
  const startupContext = getCodexRuntimeRefreshContext({
    ...env,
    CODEX_OVERLEAF_CODEX_PATH: explicitCodexPath || env.CODEX_OVERLEAF_CODEX_PATH,
    CODEX_OVERLEAF_CODEX_RUNTIME_JSON: ''
  }, runtimeOptions);
  const codexRuntime = buildCodexRuntimeIdentity({
    selectedPath: explicitCodexPath || env.CODEX_OVERLEAF_CODEX_PATH,
    selectionPolicy: explicitCodexPath ? 'explicit-path' : 'newest-version',
    pathValue: env.PATH,
    delimiter: runtimeOptions.delimiter,
    env,
    platform: runtimeOptions.platform
  });
  env.CODEX_OVERLEAF_CODEX_PATH = codexRuntime.selected?.path || '';
  env.CODEX_OVERLEAF_CODEX_RUNTIME_JSON = serializeCodexRuntimeIdentity(codexRuntime);
  env.CODEX_OVERLEAF_CODEX_VERSION = codexRuntime.selected?.version || '';
  env.CODEX_OVERLEAF_CODEX_SOURCE = codexRuntime.selected?.source || '';

  const { key, pathValue, signatures } = getCodexRuntimeRefreshContext(env, runtimeOptions);
  // Selection can reorder candidates, but discovery must not cache changed files.
  if (pathValue === startupContext.pathValue
    && signatures.length === startupContext.signatures.length
    && signatures.every(signature => startupContext.signatures.some(before => JSON.stringify(before) === JSON.stringify(signature)))) {
    cacheCodexRuntimeIdentity(key, codexRuntime);
  }

  return env;
}

const codexRuntimeRefreshCache = new Map();

function getCodexRuntimeRefreshContext(baseEnv, options) {
  const runtimeOptions = { ...options, platform: getNativeRuntimePlatform({ ...options, env: baseEnv }) };
  const previous = getCodexRuntimeIdentityFromEnv(baseEnv, runtimeOptions.platform);
  const selectedPath = previous.pinnedPath || previous.selected?.path || String(baseEnv.CODEX_OVERLEAF_CODEX_PATH || '');
  const pinned = Boolean(previous.pinnedPath) || previous.selectedBy === 'explicit-path'
    || (previous.selectedBy === 'legacy-path' && Boolean(selectedPath));
  const pathValue = mergePathSegments([
    ...getPathValues(baseEnv, runtimeOptions),
    ...getDefaultPathSegments(baseEnv, runtimeOptions)
  ], runtimeOptions);
  const candidates = discoverCodexCandidates(pathValue, { ...runtimeOptions, env: baseEnv });
  const selectedFile = resolveCodexPath(selectedPath, baseEnv, runtimeOptions.platform, {
    pathValue, delimiter: runtimeOptions.delimiter, fs
  });
  const paths = [...new Set([selectedFile, ...candidates].filter(Boolean))];
  const signatures = paths.map(candidate => {
    try {
      const resolved = fs.realpathSync(candidate);
      const stat = fs.statSync(resolved);
      return [candidate, resolved, stat.size, stat.mtimeMs, stat.ctimeMs];
    } catch (_) { return [candidate, 'missing']; }
  });
  const key = JSON.stringify([runtimeOptions.platform, pinned ? selectedPath : '', pathValue, signatures]);
  return { runtimeOptions, previous, selectedPath, pinned, pathValue, signatures, key };
}

function cacheCodexRuntimeIdentity(key, identity) {
  codexRuntimeRefreshCache.set(key, { identity, createdAt: Date.now() });
  while (codexRuntimeRefreshCache.size > 4) {
    codexRuntimeRefreshCache.delete(codexRuntimeRefreshCache.keys().next().value);
  }
}

function refreshCodexRuntimeEnv(baseEnv = process.env, options = {}) {
  const { runtimeOptions, previous, selectedPath, pinned, pathValue, key } = getCodexRuntimeRefreshContext(baseEnv, options);
  const cached = codexRuntimeRefreshCache.get(key);
  let identity = cached?.identity;
  if (options.force || !cached || Date.now() - cached.createdAt > 30000) {
    identity = buildCodexRuntimeIdentity({
      selectedPath,
      selectionPolicy: pinned ? 'explicit-path' : 'newest-version',
      pathValue,
      delimiter: runtimeOptions.delimiter,
      env: { ...baseEnv, PATH: pathValue },
      platform: runtimeOptions.platform
    });
    cacheCodexRuntimeIdentity(key, identity);
    if (identity.selected?.path !== previous.selected?.path
      || identity.selected?.version !== previous.selected?.version) {
      logDebug('codex.runtime.refreshed', {
        previousVersion: previous.selected?.version || '',
        selectedVersion: identity.selected?.version || '',
        selectedPath: identity.selected?.displayPath || '',
        selectedBy: identity.selectedBy,
        reason: options.force ? 'model_version_rejection' : 'before_request'
      });
    }
  }
  // Keep each in-flight run on its own environment snapshot.
  const env = {
    ...baseEnv,
    CODEX_OVERLEAF_ENV_READY: '1',
    CODEX_OVERLEAF_PLATFORM: runtimeOptions.platform,
    CODEX_OVERLEAF_CODEX_PATH: identity.selected?.path || '',
    CODEX_OVERLEAF_CODEX_RUNTIME_JSON: serializeCodexRuntimeIdentity(identity),
    CODEX_OVERLEAF_CODEX_VERSION: identity.selected?.version || '',
    CODEX_OVERLEAF_CODEX_SOURCE: identity.selected?.source || ''
  };
  normalizePathKeys(env, pathValue, runtimeOptions);
  env.PATH = pathValue;
  return env;
}

function readLoginShellEnv(baseEnv = process.env, options = {}) {
  if (getNativeRuntimePlatform(options) === 'win32') {
    return null;
  }
  if (baseEnv.CODEX_OVERLEAF_DISABLE_SHELL_ENV === '1') {
    return null;
  }

  const shell = selectLoginShell(baseEnv, options);
  if (!shell) {
    return null;
  }

  const command = [
    'printf "__CODEX_OVERLEAF_ENV_START__\\n"',
    'printf "PATH=%s\\n" "$PATH"',
    'printf "__CODEX_OVERLEAF_ENV_END__\\n"'
  ].join('; ');
  const args = shouldUseLoginFlag(shell) ? ['-l', '-i', '-c', command] : ['-c', command];
  const result = spawnSync(shell, args, {
    env: {
      ...baseEnv,
      PATH: baseEnv.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'
    },
    encoding: 'utf8',
    timeout: 1500,
    maxBuffer: 64 * 1024
  });

  if (result.error || result.status !== 0) {
    return null;
  }

  return parseMarkedShellEnv(result.stdout || '');
}

function parseMarkedShellEnv(output) {
  const match = String(output).match(/__CODEX_OVERLEAF_ENV_START__\n([\s\S]*?)\n__CODEX_OVERLEAF_ENV_END__/);
  if (!match) {
    return null;
  }

  const env = {};
  for (const line of match[1].split(/\r?\n/)) {
    const index = line.indexOf('=');
    if (index <= 0) {
      continue;
    }
    env[line.slice(0, index)] = line.slice(index + 1);
  }
  return env;
}

function selectLoginShell(env = process.env, options = {}) {
  if (getNativeRuntimePlatform(options) === 'win32') {
    return '';
  }

  const candidates = [
    env.SHELL,
    '/bin/zsh',
    '/bin/bash',
    '/bin/sh'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) {
      continue;
    }
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next common shell.
    }
  }
  return '';
}

function shouldUseLoginFlag(shell) {
  return ['zsh', 'bash'].includes(path.basename(shell));
}

function getDefaultPathSegments(env = process.env, options = {}) {
  const platform = getNativeRuntimePlatform(options);
  const platformPath = platform === 'win32' ? path.win32 : path.posix;
  const home = env.HOME || os.homedir();
  const commonSegments = [
    path.dirname(process.execPath),
    platformPath.join(home, '.local/bin'),
    platformPath.join(home, '.npm-global/bin'),
    platformPath.join(home, 'bin'),
    '/usr/local/bin',
    '/usr/local/sbin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ];
  if (platform === 'linux') {
    return [
      ...commonSegments.slice(0, 4),
      '/usr/local/texlive/2026/bin/x86_64-linux',
      '/usr/local/texlive/2025/bin/x86_64-linux',
      '/usr/local/texlive/bin/x86_64-linux',
      ...commonSegments.slice(4)
    ];
  }

  if (platform === 'win32') {
    return commonSegments;
  }

  return [
    ...commonSegments.slice(0, 4),
    platformPath.join(home, 'Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS'),
    platformPath.join(home, 'Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS'),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS',
    '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS',
    platformPath.join(home, 'Applications/ChatGPT.app/Contents/Resources'),
    platformPath.join(home, 'Applications/Codex.app/Contents/Resources'),
    '/Applications/ChatGPT.app/Contents/Resources',
    '/Applications/Codex.app/Contents/Resources',
    '/Library/TeX/texbin',
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    ...commonSegments.slice(4)
  ];
}

function mergePathSegments(values, options = {}) {
  const delimiter = getPathDelimiter(options);
  const seen = new Set();
  const merged = [];
  for (const value of values) {
    for (const segment of splitPathValue(value, delimiter)) {
      const clean = segment.trim();
      if (!clean || seen.has(clean)) {
        continue;
      }
      seen.add(clean);
      merged.push(clean);
    }
  }
  return merged.join(delimiter);
}

function resolveExecutable(name, pathValue, options = {}) {
  const delimiter = getPathDelimiter(options);
  const platform = getNativeRuntimePlatform(options);
  const executableNames = getExecutableCandidates(name, options);
  for (const segment of splitPathValue(pathValue, delimiter)) {
    const directory = segment.trim();
    if (!isAbsoluteExecutablePath(directory, platform)) continue;
    for (const executableName of executableNames) {
      const candidate = path.join(directory, executableName);
      if (isExecutableFile(candidate, platform, fs)) return candidate;
    }
  }
  return '';
}

function summarizeNativeEnvironment(env = process.env, options = {}) {
  const codexRuntime = getCodexRuntimeIdentityFromEnv(env);
  const selectedCodex = codexRuntime.selected || {};
  const runtimeOptions = { ...options, platform: getNativeRuntimePlatform({ ...options, env }) };
  const availableLatex = LATEX_TOOL_NAMES.filter(tool => Boolean(env[getToolEnvName(tool)]));
  const missingLatex = LATEX_TOOL_NAMES.filter(tool => !env[getToolEnvName(tool)]);
  const antigravityPath = resolveAntigravityExecutable(env, runtimeOptions);
  return {
    codex: {
      ok: Boolean(env.CODEX_OVERLEAF_CODEX_PATH),
      path: env.CODEX_OVERLEAF_CODEX_PATH || '',
      version: selectedCodex.version || '',
      source: selectedCodex.source || '',
      selectedBy: codexRuntime.selectedBy || 'not-found',
      multipleInstallations: codexRuntime.multipleInstallations === true,
      candidates: codexRuntime.candidates.map(candidate => ({
        path: candidate.displayPath || candidate.path || '',
        version: candidate.version || '',
        source: candidate.source || 'path',
        selected: candidate.selected === true
      }))
    },
    antigravity: {
      ok: Boolean(antigravityPath),
      path: antigravityPath || ''
    },
    latex: {
      ok: availableLatex.length > 0,
      available: availableLatex,
      missing: missingLatex,
      tools: Object.fromEntries(LATEX_TOOL_NAMES.map(tool => [tool, env[getToolEnvName(tool)] || '']))
    },
    pathPreview: splitPathValue(env.PATH, getPathDelimiter(runtimeOptions)).filter(Boolean).slice(0, 12)
  };
}

function getToolEnvName(tool) {
  return `CODEX_OVERLEAF_${String(tool).replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}_PATH`;
}

function getNativeRuntimePlatform(options = {}) {
  return validateNativeRuntimePlatform(options.platform)
    || validateNativeRuntimePlatform(options.env?.CODEX_OVERLEAF_PLATFORM)
    || validateNativeRuntimePlatform(process.platform)
    || 'linux';
}

function validateNativeRuntimePlatform(platform) {
  return SUPPORTED_PLATFORMS.has(platform) ? platform : '';
}

function getPathDelimiter(options = {}) {
  if (options.delimiter) {
    return options.delimiter;
  }
  return getNativeRuntimePlatform(options) === 'win32' ? ';' : ':';
}

function getPathValues(env, options = {}) {
  if (!env) {
    return [];
  }
  if (getNativeRuntimePlatform(options) !== 'win32') {
    return [env.PATH];
  }

  const values = [];
  if (Object.hasOwn(env, 'Path')) {
    values.push(env.Path);
  }
  if (Object.hasOwn(env, 'PATH')) {
    values.push(env.PATH);
  }
  if (!values.length) {
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() === 'path') {
        values.push(value);
      }
    }
  }
  return values;
}

function splitPathValue(value, delimiter) {
  return String(value || '').split(delimiter);
}

function getExecutableCandidates(name, options = {}) {
  if (name.toLowerCase() === 'codex') {
    return executableExtensions(options.env || process.env, getNativeRuntimePlatform(options))
      .map(extension => `${name}${extension}`);
  }
  const candidates = [name];
  if (getNativeRuntimePlatform(options) !== 'win32' || path.extname(name)) {
    return candidates;
  }

  for (const extension of getWindowsPathExtensions(options.env || process.env)) {
    candidates.push(`${name}${extension}`);
  }
  return [...new Set(candidates)];
}

function getWindowsPathExtensions(env) {
  const raw = env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
  const extensions = [];
  for (const extension of String(raw).split(';')) {
    const clean = extension.trim();
    if (!clean) {
      continue;
    }
    extensions.push(clean.toLowerCase(), clean.toUpperCase(), clean);
  }
  return [...new Set(extensions)];
}

function normalizePathKeys(env, pathValue, options = {}) {
  if (getNativeRuntimePlatform(options) !== 'win32') {
    return;
  }

  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') {
      delete env[key];
    }
  }
  env.PATH = pathValue;
}

function resolveAntigravityExecutable(env = process.env, options = {}) {
  const runtimeOptions = { ...options, env, platform: getNativeRuntimePlatform({ ...options, env }) };
  const isWin = runtimeOptions.platform === 'win32';
  const checkCandidateFile = candidate => {
    try {
      if (!fs.statSync(candidate).isFile()) return false;
      fs.accessSync(candidate, isWin ? fs.constants.F_OK : fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (Object.prototype.hasOwnProperty.call(env, 'CODEX_OVERLEAF_ANTIGRAVITY_BIN')) {
    const explicit = String(env.CODEX_OVERLEAF_ANTIGRAVITY_BIN || '').trim();
    if (!explicit) return '';
    if (explicit.includes('/') || (isWin && explicit.includes('\\'))) {
      const baseCandidate = path.isAbsolute(explicit) ? explicit : path.resolve(explicit);
      for (const name of getExecutableCandidates(path.basename(baseCandidate), runtimeOptions)) {
        const candidate = path.join(path.dirname(baseCandidate), name);
        if (checkCandidateFile(candidate)) return candidate;
      }
      return '';
    }
    const fromPath = resolveExecutable(explicit, env.PATH || '', runtimeOptions);
    return fromPath && checkCandidateFile(fromPath) ? fromPath : '';
  }

  const pathValue = mergePathSegments(getPathValues(env, runtimeOptions), runtimeOptions);
  const fromPath = resolveExecutable('agy', pathValue, runtimeOptions);
  if (fromPath && checkCandidateFile(fromPath)) {
    return fromPath;
  }

  const home = env.HOME || env.USERPROFILE || os.homedir();
  const fallbackDirs = isWin
    ? (home ? [path.win32.join(home, '.local', 'bin')] : [])
    : [
        home ? path.posix.join(home, '.local/bin') : '',
        '/opt/homebrew/bin',
        '/usr/local/bin'
      ].filter(Boolean);
  const fallbackMatch = resolveExecutable('agy', fallbackDirs.join(getPathDelimiter(runtimeOptions)), runtimeOptions);
  return fallbackMatch && checkCandidateFile(fallbackMatch) ? fallbackMatch : '';
}

module.exports = {
  buildNativeRuntimeEnv,
  getDefaultPathSegments,
  getNativeRuntimePlatform,
  mergePathSegments,
  parseMarkedShellEnv,
  readLoginShellEnv,
  refreshCodexRuntimeEnv,
  resolveAntigravityExecutable,
  resolveExecutable,
  summarizeNativeEnvironment
};
