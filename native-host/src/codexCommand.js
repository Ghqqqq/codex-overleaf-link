'use strict';

const fs = require('node:fs');
const path = require('node:path');

function isAbsoluteExecutablePath(candidate, platform) {
  if (!candidate) return false;
  if (platform !== 'win32') return path.posix.isAbsolute(candidate);
  return path.win32.isAbsolute(candidate) && path.win32.parse(candidate).root.length > 1;
}

function executableExtensions(env, platform) {
  if (platform !== 'win32') return [''];
  const configured = String(env.PATHEXT || '')
    .split(';')
    .map(value => value.trim())
    .filter(value => /^\.(?:com|exe|bat|cmd)$/i.test(value));
  const extensions = configured.length ? configured : ['.COM', '.EXE', '.BAT', '.CMD'];
  return [...new Set(extensions.flatMap(value => [value.toLowerCase(), value.toUpperCase(), value]))];
}

function isExecutableFile(candidate, platform, fileSystem = fs) {
  try {
    if (!fileSystem.statSync(candidate).isFile()) return false;
    fileSystem.accessSync(candidate, platform === 'win32' ? fileSystem.constants.F_OK : fileSystem.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveCodexPath(candidate, env, platform, options = {}) {
  if (!candidate) return '';
  const absolute = isAbsoluteExecutablePath(candidate, platform);
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  if (!absolute && (/[\\/:]/.test(candidate) || candidate === '.' || candidate === '..')) return '';
  const extension = paths.extname(candidate);
  if (windows && extension && !/^\.(?:com|exe|bat|cmd)$/i.test(extension)) return '';
  const suffixes = windows && !extension ? executableExtensions(env, platform) : [''];
  const pathValue = options.pathValue ?? (windows ? env.Path ?? env.PATH : env.PATH);
  const directories = absolute ? [''] : String(pathValue || '').split(options.delimiter || paths.delimiter);
  for (const segment of directories) {
    const directory = segment.trim();
    if (!absolute && !isAbsoluteExecutablePath(directory, platform)) continue;
    const base = absolute ? candidate : paths.join(directory, candidate);
    for (const suffix of suffixes) {
      const file = base + suffix;
      if (isExecutableFile(file, platform, options.fs)) return file;
    }
  }
  return '';
}

function resolveCodexCommand(env = process.env) {
  if (
    env.CODEX_OVERLEAF_ENV_READY === '1' ||
    Object.prototype.hasOwnProperty.call(env, 'CODEX_OVERLEAF_CODEX_PATH')
  ) {
    const candidate = String(env.CODEX_OVERLEAF_CODEX_PATH || '').trim();
    const platform = env.CODEX_OVERLEAF_PLATFORM || process.platform;
    return isAbsoluteExecutablePath(candidate, platform) ? candidate : resolveCodexPath(candidate, env, platform);
  }
  return 'codex';
}

function shouldUseShellForCommand(command, env = process.env, platform = env.CODEX_OVERLEAF_PLATFORM || process.platform) {
  if (platform !== 'win32') {
    return false;
  }
  const text = String(command || '');
  return text === 'codex' || /\.(?:cmd|bat)$/i.test(text);
}

function buildCodexInvocation(command, args, env, platform) {
  if (!shouldUseShellForCommand(command, env, platform)) {
    return { command, args, options: { env, shell: false } };
  }
  if (/["\r\n\0]/.test(command)) throw new Error('Invalid Codex command path.');
  const childEnv = { ...env, CODEX_OVERLEAF_CLI_COMMAND: command };
  let comSpec, systemRoot;
  for (const [key, value] of Object.entries(env)) {
    const name = key.toLowerCase();
    if (name === 'comspec') comSpec = value;
    if (name === 'systemroot') systemRoot = value;
    if (name === 'nodefaultcurrentdirectoryinexepath') delete childEnv[key];
  }
  childEnv.NoDefaultCurrentDirectoryInExePath = '1';
  const root = isAbsoluteExecutablePath(systemRoot, 'win32') ? systemRoot : 'C:\\Windows';
  const tokens = args.map((value, index) => {
    if (args[index - 1] === '-c') {
      const key = `CODEX_OVERLEAF_CLI_CONFIG_${index}`;
      childEnv[key] = encodeBatchToml(value);
      return `"%${key}%"`;
    }
    if (!/^[a-zA-Z0-9_:/.-]+$/.test(value)) throw new Error('Unsupported Codex batch argument.');
    return value;
  });
  return {
    command: isAbsoluteExecutablePath(comSpec, 'win32') ? comSpec : path.win32.join(root, 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', `""%CODEX_OVERLEAF_CLI_COMMAND%" ${tokens.join(' ')}"`],
    options: { env: childEnv, shell: false, windowsVerbatimArguments: true }
  };
}

function encodeBatchToml(value) {
  return value.replace(/\\[\\"]|[&|<>^()%!\x00-\x20]/g, token =>
    `\\u${token.charCodeAt(token.length - 1).toString(16).padStart(4, '0')}`
  ).replaceAll('"', '\\"');
}

module.exports = {
  buildCodexInvocation,
  executableExtensions,
  isAbsoluteExecutablePath,
  isExecutableFile,
  resolveCodexCommand,
  resolveCodexPath,
  shouldUseShellForCommand
};
