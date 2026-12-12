#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FORBIDDEN_NPM_PACKAGE_PATH_PATTERNS = [
  /(^|\/)(docs|specs|superpowers|private|test|tests|fixtures|dist|\.github|node_modules)(\/|$)/,
  /(^|\/)scripts\/npm-package-files-v[^/]+\.txt$/,
  /(\.env(?:\.[^/]*)?|\.pem|\.key|\.p12)$/
];

const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(scriptPath);
const repoRoot = path.resolve(scriptDir, '..');
const INSTALLERS = ['scripts/install-managed.mjs', 'scripts/install-native-host.mjs'];

export function normalizePackagePathList(paths) {
  const normalized = new Set();

  for (const rawPath of paths) {
    if (typeof rawPath !== 'string') {
      continue;
    }

    let packagePath = rawPath.trim().replace(/\\/g, '/');
    packagePath = packagePath.replace(/^\.\//, '').replace(/^\/+/, '');
    packagePath = packagePath.replace(/\/+$|\r$/g, '');

    if (!packagePath) {
      continue;
    }

    if (!packagePath.startsWith('package/')) {
      packagePath = `package/${packagePath}`;
    }

    normalized.add(packagePath);
  }

  return [...normalized].sort();
}

export function findForbiddenNpmPackagePaths(paths) {
  return normalizePackagePathList(paths).filter((packagePath) => (
    FORBIDDEN_NPM_PACKAGE_PATH_PATTERNS.some((pattern) => pattern.test(packagePath))
  ));
}

export function compareExactManifest(actualPaths, expectedPaths) {
  const actual = normalizePackagePathList(actualPaths);
  const expected = normalizePackagePathList(expectedPaths);
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);

  return {
    missing: expected.filter((packagePath) => !actualSet.has(packagePath)),
    extra: actual.filter((packagePath) => !expectedSet.has(packagePath))
  };
}

export function readExpectedManifest(manifestPath) {
  if (!manifestPath) {
    return buildExpectedManifestFromPackageFiles();
  }
  return normalizePackagePathList(
    fs.readFileSync(manifestPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
  );
}

function buildExpectedManifestFromPackageFiles() {
  const packageJson = readPackageMetadata();
  const expected = new Set(['package/package.json']);
  collectManagedExtensionFiles(expected);
  const bins = packageJson.bin;
  if (!bins?.['codex-overleaf-link']) {
    throw new Error('Missing codex-overleaf-link npm CLI entry point.');
  }
  for (const entry of [...Object.values(bins), ...INSTALLERS, 'scripts/codex-json-agent.mjs', 'native-host/src/index.js']) {
    collectRuntimeImports(path.resolve(repoRoot, entry), expected);
  }

  for (const implicitPath of ['README.md', 'LICENSE']) {
    if (fs.existsSync(path.join(repoRoot, implicitPath))) {
      expected.add(`package/${implicitPath}`);
    }
  }

  for (const rawEntry of packageJson.files || []) {
    const entry = String(rawEntry).replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!entry || entry.includes('\0') || entry.split('/').includes('..')) {
      continue;
    }
    collectPackageFileEntry(entry, expected);
  }

  return normalizePackagePathList([...expected]);
}

function collectManagedExtensionFiles(expected) {
  const readManifest = entry => {
    expected.add(`package/extension/${entry}`);
    return JSON.parse(fs.readFileSync(path.join(repoRoot, 'extension', entry), 'utf8'));
  };
  const runtime = readManifest('runtime-manifest.json');
  const bootstrap = readManifest('bootstrap/manifest.template.json');
  for (const entry of [...runtime.js, ...runtime.css, bootstrap.background.service_worker,
    bootstrap.action.default_popup, ...Object.values(bootstrap.icons), ...Object.values(bootstrap.action.default_icon)]) {
    expected.add(`package/extension/${entry}`);
  }
  for (const directory of ['assets', 'bootstrap', 'src', 'styles', 'vendor']) {
    collectPackageFileEntry(`extension/${directory}`, expected);
  }
}

function collectRuntimeImports(file, expected) {
  const relative = path.relative(repoRoot, file).replace(/\\/g, '/');
  if (relative.startsWith('../') || path.isAbsolute(relative)) {
    throw new Error(`Runtime import escapes npm package: ${relative}`);
  }
  const entry = `package/${relative}`;
  if (expected.has(entry)) return;
  expected.add(entry);
  if (!/\.[cm]?js$/.test(file)) return;

  const resolve = createRequire(file).resolve;
  const source = fs.readFileSync(file, 'utf8');
  const localImports = /\b(?:(?:require(?:\.resolve)?|import)\s*\(\s*|(?:import|from)\s*)['"](\.{1,2}\/[^'"\r\n]+)['"]/g;
  for (const [, specifier] of source.matchAll(localImports)) {
    collectRuntimeImports(resolve(specifier), expected);
  }
}

function collectPackageFileEntry(entry, expected) {
  const fullPath = path.join(repoRoot, entry);
  if (!fs.existsSync(fullPath)) {
    return;
  }

  const stat = fs.statSync(fullPath);
  if (stat.isFile()) {
    expected.add(`package/${entry}`);
    return;
  }

  if (!stat.isDirectory()) {
    return;
  }

  for (const child of fs.readdirSync(fullPath, { withFileTypes: true })) {
    if (child.name === 'node_modules' || child.name.startsWith('.')) {
      continue;
    }
    collectPackageFileEntry(`${entry}/${child.name}`, expected);
  }
}

export function verifyPackagePaths(actualPaths, expectedPaths = readExpectedManifest()) {
  const actual = normalizePackagePathList(actualPaths);
  const expected = normalizePackagePathList(expectedPaths);
  const forbidden = findForbiddenNpmPackagePaths(actual);
  const { missing, extra } = compareExactManifest(actual, expected);
  const errors = [];

  if (forbidden.length > 0) {
    errors.push(`Forbidden npm package paths:\n${forbidden.map((packagePath) => `  - ${packagePath}`).join('\n')}`);
  }
  if (missing.length > 0) {
    errors.push(`Missing npm package manifest entries:\n${missing.map((packagePath) => `  - ${packagePath}`).join('\n')}`);
  }
  if (extra.length > 0) {
    errors.push(`Extra npm package manifest entries:\n${extra.map((packagePath) => `  - ${packagePath}`).join('\n')}`);
  }

  return {
    ok: errors.length === 0,
    actual,
    expected,
    forbidden,
    missing,
    extra,
    errors
  };
}

function readPackageMetadata(directory = repoRoot) {
  return JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
}

function runNpm(args) {
  const result = process.platform === 'win32'
    ? spawnSync(`npm.cmd ${args.map(quoteWindowsShellArg).join(' ')}`, {
        cwd: repoRoot,
        encoding: 'utf8',
        shell: true,
        windowsHide: true
      })
    : spawnSync('npm', args, {
        cwd: repoRoot,
        encoding: 'utf8',
        windowsHide: true
      });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `npm ${args.join(' ')} exited with status ${result.status}`);
  }

  return result.stdout;
}

function quoteWindowsShellArg(arg) {
  const value = String(arg);
  if (/^[A-Za-z0-9._=:/-]+$/.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}

function parsePackJsonText(text) {
  const parsed = JSON.parse(text);
  const packuments = Array.isArray(parsed) ? parsed : [parsed];
  return packuments;
}

function getFilePathsFromPackuments(packuments) {
  return packuments.flatMap((packument) => (
    Array.isArray(packument?.files) ? packument.files.map((file) => file.path) : []
  ));
}

function readPackJsonFile(filePath) {
  return getFilePathsFromPackuments(parsePackJsonText(fs.readFileSync(filePath, 'utf8')));
}

function runNpmPackDryRun() {
  return parsePackJsonText(runNpm(['pack', '--offline', '--ignore-scripts', '--dry-run', '--json']));
}

function readNewlineFileList(filePath) {
  return fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
}

function assertVerified(result, label) {
  if (!result.ok) {
    throw new Error(`${label} failed:\n${result.errors.join('\n')}`);
  }
  return result;
}

function verifyActualPaths(actualPaths, label) {
  return assertVerified(verifyPackagePaths(actualPaths), label);
}

function verifyPackuments(packuments, label) {
  return verifyActualPaths(getFilePathsFromPackuments(packuments), label);
}

export function verifyNpmPackDryRun() {
  return verifyPackuments(runNpmPackDryRun(), 'npm pack --dry-run --json verification');
}

function verifyTarball(tarballPath) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-package-'));
  const options = { cwd: tempDir, encoding: 'utf8', timeout: 30000, windowsHide: true };
  try {
    const entries = execFileSync('tar', ['-tzf', tarballPath], options).split(/\r?\n/);
    const result = verifyActualPaths(entries, 'npm tarball verification');
    execFileSync('tar', ['-xzf', tarballPath], options);
    const pkg = readPackageMetadata();
    const cwd = path.join(tempDir, 'package');
    const packed = readPackageMetadata(cwd);
    const cli = packed.bin?.['codex-overleaf-link'];
    if (packed.name !== pkg.name || packed.version !== pkg.version || cli !== pkg.bin['codex-overleaf-link']) {
      throw new Error('Packed npm identity or CLI entry differs from package.json.');
    }
    const run = (entry, ...args) => execFileSync(process.execPath, [entry, ...args], { ...options, cwd });
    const version = JSON.parse(run(cli, 'version', '--json'));
    if (version.packageVersion !== pkg.version) throw new Error('Packed CLI version differs from package.json.');
    for (const installer of INSTALLERS) run(installer, '--help');
    const { buildManagedExtensionTree } = createRequire(path.join(cwd, 'package.json'))('./native-host/src/managedInstall.js');
    buildManagedExtensionTree({ packageRoot: cwd, targetRoot: path.join(tempDir, 'managed-extension') });
    return result;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function packAndVerifyNpmPackage() {
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-pack-'));
  try {
    const dryRunResult = verifyNpmPackDryRun();
    const packuments = parsePackJsonText(runNpm(['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', destination]));

    if (packuments.length !== 1 || !packuments[0]?.filename) {
      throw new Error('Expected exactly one npm package artifact.');
    }
    const tarballPath = path.join(destination, path.basename(packuments[0].filename));
    verifyTarball(tarballPath);

    return {
      dryRun: dryRunResult,
      packages: packuments.map((packument) => ({
        name: packument.name,
        version: packument.version,
        filename: packument.filename,
        size: packument.size,
        shasum: packument.shasum,
        integrity: packument.integrity
      })),
      tarballs: [tarballPath]
    };
  } finally {
    fs.rmSync(destination, { recursive: true, force: true });
  }
}

function printUsage() {
  console.error([
    'Usage:',
    '  node scripts/verify-npm-package.mjs',
    '  node scripts/verify-npm-package.mjs --pack',
    '  node scripts/verify-npm-package.mjs --tarball <path>',
    '  node scripts/verify-npm-package.mjs --pack-json <path>',
    '  node scripts/verify-npm-package.mjs --file-list <path>'
  ].join('\n'));
}

function getMode(args) {
  if (args.length === 0) {
    return { mode: '--dry-run' };
  }
  if (args.length === 1 && args[0] === '--pack') {
    return { mode: '--pack' };
  }
  if (args.length !== 2) {
    return null;
  }
  const [mode, filePath] = args;
  if (!['--pack-json', '--file-list', '--tarball'].includes(mode)) {
    return null;
  }
  return { mode, filePath };
}

function readActualPathsForMode(mode, filePath) {
  if (mode === '--dry-run') {
    return getFilePathsFromPackuments(runNpmPackDryRun());
  }
  if (mode === '--pack-json') {
    return readPackJsonFile(filePath);
  }
  if (mode === '--file-list') {
    return readNewlineFileList(filePath);
  }
  throw new Error(`Unsupported mode: ${mode}`);
}

async function main() {
  const mode = getMode(process.argv.slice(2));
  if (!mode) {
    printUsage();
    process.exitCode = 2;
    return;
  }

  try {
    if (mode.mode === '--tarball') {
      const result = verifyTarball(path.resolve(mode.filePath));
      console.log(`Verified packed CLI, installers and ${result.actual.length} package files.`);
      return;
    }
    if (mode.mode === '--pack') {
      const result = packAndVerifyNpmPackage();
      console.log(`Verified npm pack dry-run manifest with ${result.dryRun.actual.length} files.`);
      for (const packageInfo of result.packages) {
        const details = [
          `${packageInfo.name}@${packageInfo.version}`,
          `filename=${packageInfo.filename}`
        ];
        if (Number.isFinite(packageInfo.size)) {
          details.push(`size=${packageInfo.size}`);
        }
        if (packageInfo.shasum) {
          details.push(`shasum=${packageInfo.shasum}`);
        }
        if (packageInfo.integrity) {
          details.push(`integrity=${packageInfo.integrity}`);
        }
        console.log(`Created npm package ${details.join(' ')}`);
      }
      console.log('Removed generated npm tarball.');
      return;
    }

    const result = verifyActualPaths(readActualPathsForMode(mode.mode, mode.filePath), 'npm package manifest verification');
    console.log(`Verified npm package manifest with ${result.actual.length} files.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  await main();
}
