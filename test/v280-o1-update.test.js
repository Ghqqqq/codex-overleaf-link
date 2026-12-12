'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createUpdateBundleArchive, extractVerifiedUpdateBundle } = require('../native-host/src/updateArchive');

function archiveFixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-archive-test-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'source');
  fs.writeFileSync(sourcePath, '{}');
  const required = ['extension-runtime/runtime-manifest.json', 'native-runtime/package.json',
    'native-runtime/native-host/src/index.js'];
  function archive(count) {
    const entries = Array.from({ length: count }, (_, index) => ({
      archivePath: required[index] || `extension-runtime/src/asset-${index}.js`, sourcePath
    }));
    return createUpdateBundleArchive({ outputPath: path.join(root, `${count}.tar.gz`), entries }).outputPath;
  }
  return { archive, root };
}

test('the update extractor accepts 4000 entries and rejects entry 4001', context => {
  const { archive, root } = archiveFixture(context);
  const extract = count => extractVerifiedUpdateBundle({
    archivePath: archive(count), destinationRoot: path.join(root, `extracted-${count}`)
  });
  assert.equal(extract(4000).files.length, 4000);
  assert.throws(() => extract(4001), { code: 'update_archive_file_count_limit' });
});

test('release builds still enforce the v2.7.6 extractor budget on the packed tar', async context => {
  const { assertUpdateBundleBudget } = await import('../scripts/build-release.mjs');
  const { archive } = archiveFixture(context);
  assertUpdateBundleBudget(archive(600));
  assert.throws(() => assertUpdateBundleBudget(archive(601)), error =>
    error.cause?.code === 'update_archive_file_count_limit' && /v2\.7\.6.*600 entries/.test(error.message));
});

test('release provenance rejects a dirty update policy before building artifacts', context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-release-index-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, GIT_INDEX_FILE: path.join(root, 'index'), CODEX_OVERLEAF_ALLOW_DIRTY_RELEASE_INPUTS: '0',
      CODEX_OVERLEAF_RELEASE_REF: '', CODEX_OVERLEAF_TEST_IMPORT: '0' }
  };
  const git = (...args) => execFileSync('git', args, options).trim();
  git('read-tree', 'HEAD');
  const otherBlob = git('rev-parse', 'HEAD:package.json');
  git('update-index', '--add', '--cacheinfo', `100644,${otherBlob},scripts/update-hop-manifest.mjs`);
  const output = path.join(root, 'candidate');
  const result = spawnSync(process.execPath, ['scripts/build-release.mjs', '--output', output], options);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Tracked release input files have uncommitted changes:[\s\S]*- scripts\/update-hop-manifest\.mjs/);
  assert.equal(fs.existsSync(output), false);
});

test('standalone content scripts referenced by extension loaders survive update trimming', async () => {
  const { managedRuntimeAssets } = await import('../scripts/update-hop-manifest.mjs');
  const assets = new Set(managedRuntimeAssets(require('../extension/runtime-manifest.json')));
  const root = path.resolve(__dirname, '../extension');
  const references = new Set();
  for (const relativePath of fs.readdirSync(root, { recursive: true })) {
    const name = relativePath.replaceAll('\\', '/');
    if (!/^(?:(?:src|bootstrap)\/.*|[^/]+)\.(?:[cm]?js|html|json)$/.test(name)
      || name.startsWith('src/content/generated/')) continue;
    const source = fs.readFileSync(path.join(root, name), 'utf8');
    for (const match of source.matchAll(/(?:['"`/])content\/([\w.-]+\.js)(?=['"`?#])/g)) {
      const asset = `src/content/${match[1]}`;
      references.add(asset);
      assert.ok(assets.has(asset), `${name} references ${asset} outside the Managed runtime asset list`);
      assert.ok(fs.statSync(path.join(root, asset)).isFile(), `${asset} is not a runtime file`);
    }
  }
  assert.ok(references.size > 0, 'Expected standalone content loader references');
});

test('default update hops include the oldest supported base once unless explicitly overridden', async () => {
  const { updateHopBases } = await import('../scripts/verify-update-hop.mjs');
  const candidate = { version: '2.8.0', previousTag: 'v2.7.7' };
  assert.deepEqual(updateHopBases(candidate), ['v2.7.7', 'v2.7.6']);
  assert.deepEqual(updateHopBases({ version: '2.7.7', previousTag: 'v2.7.6' }), ['v2.7.6']);
  assert.deepEqual(updateHopBases({ version: '2.7.6', previousTag: 'v2.7.5' }), ['v2.7.5']);
  assert.deepEqual(updateHopBases({ ...candidate, baseRef: 'v2.7.5' }), ['v2.7.5']);
  assert.deepEqual(updateHopBases({ ...candidate, baseRef: 'v2.7.5', additionalBases: ['v2.7.6', 'v2.7.5'] }),
    ['v2.7.5', 'v2.7.6']);
});

test('update hops download missing local base assets and prefer available local files', async context => {
  const { loadBaseAsset } = await import('../scripts/verify-update-hop.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-base-assets-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const downloads = [];
  const options = { baseReleasesDir: root, fetchImpl: async url => {
    downloads.push(url);
    return new Response('published');
  } };
  const destination = path.join(root, 'staged');
  await loadBaseAsset('v2.7.6', 'base.zip', destination, options);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'published');
  fs.mkdirSync(path.join(root, 'v2.7.6'));
  fs.writeFileSync(path.join(root, 'v2.7.6', 'base.zip'), 'local');
  await loadBaseAsset('v2.7.6', 'base.zip', destination, options);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'local');
  assert.equal(downloads.length, 1);
  assert.ok(downloads[0].endsWith('/releases/download/v2.7.6/base.zip'));
});

test('Native updates retain transitive createRequire dependencies and reject dynamic script requires', async context => {
  const { nativeUpdateFiles } = await import('../scripts/build-release.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-native-graph-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function fixture(relativePath, source) {
    const sourcePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, source);
    return { sourcePath, relativePath };
  }
  const binding = `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`;
  const script = fixture('scripts/codex-json-agent.mjs', `${binding} require('../extension/src/shared/direct');`);
  const direct = fixture('extension/src/shared/direct.js', `module.exports = require('./nested');`);
  const nested = fixture('extension/src/shared/nested.js', 'module.exports = true;');
  const unused = fixture('extension/src/shared/unused.js', 'module.exports = false;');
  const files = [script, direct, nested, unused];
  assert.deepEqual(nativeUpdateFiles(root, files), [script, direct, nested]);
  fs.writeFileSync(script.sourcePath, `${binding} require(process.argv[2]);`);
  assert.throws(() => nativeUpdateFiles(root, files), /literal require/);
});

test('Managed release validation rejects CSS-only manifests and invalid Bootstrap matches or asset paths', async () => {
  const { managedRuntimeAssets } = await import('../scripts/update-hop-manifest.mjs');
  const manifest = require('../extension/runtime-manifest.json');
  assert.ok(managedRuntimeAssets(manifest).includes('src/content/generated/content.bundle.js'));
  for (const runAt of [undefined, 'document_start', 'document_end', 'document_idle']) {
    managedRuntimeAssets({ ...manifest, runAt, matches: [...manifest.matches, 'https://extra.overleaf.com/project/*'] });
  }
  for (const invalid of [
    { js: [] }, { js: ['src/contentScript.js'] }, { schemaVersion: 2 }, { css: null },
    { runAt: null }, { runAt: 'document_ready' }, { matches: [] }, { matches: manifest.matches.slice(1) },
    { matches: [...manifest.matches, 'https://overleaf.com.example/project/*'] },
    { css: ['styles/a..b.css'] }, { css: ['./a.css'] }, { css: ['a//b.css'] }
  ]) {
    assert.throws(() => managedRuntimeAssets({ ...manifest, ...invalid }), /Managed runtime/);
  }
});
