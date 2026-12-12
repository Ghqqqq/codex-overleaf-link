'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const shellOnly = { skip: process.platform === 'win32' && 'Release runs under Bash on Ubuntu' };
const workflow = { skip: shellOnly.skip || (spawnSync('ruby', ['--version']).error?.code === 'ENOENT' && 'Ruby YAML reader unavailable') };
const workflowShell = { skip: workflow.skip || (spawnSync('jq', ['--version']).error?.code === 'ENOENT' && 'jq unavailable') };

function temporaryDirectory(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gates-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('npm verification requires Managed runtime trees, installers and transitive imports independently of files', context => {
  const cwd = temporaryDirectory(context);
  for (const entry of ['package.json', 'bin', 'scripts', 'native-host/src', 'extension']) {
    fs.cpSync(path.join(root, entry), path.join(cwd, entry), { recursive: true });
  }
  const verify = (...args) => spawnSync(process.execPath, ['scripts/verify-npm-package.mjs', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, npm_config_offline: 'true', npm_config_update_notifier: 'false' }
  });
  const writePackage = files => fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ ...pkg, files }));
  for (const required of ['scripts/install-managed.mjs', 'extension/styles/', 'extension/vendor/', 'extension/assets/']) {
    writePackage(pkg.files.filter(entry => entry !== required));
    const missing = verify();
    assert.equal(missing.status, 1, `${required}: ${missing.stdout}`);
    assert.ok(missing.stderr.includes(required), missing.stderr);
  }

  writePackage(pkg.files);
  fs.appendFileSync(path.join(cwd, 'scripts/install-managed.mjs'), "\nimport './new-dependency.mjs';\n");
  fs.writeFileSync(path.join(cwd, 'scripts/new-dependency.mjs'), '');
  const transitive = verify();
  assert.equal(transitive.status, 1, transitive.stdout);
  assert.match(transitive.stderr, /scripts\/new-dependency\.mjs/);

  writePackage([...pkg.files, 'scripts/new-dependency.mjs']);
  fs.appendFileSync(path.join(cwd, pkg.bin[pkg.name]), `\nif (process.cwd() !== ${JSON.stringify(cwd)}) throw new Error('packed CLI failed');\n`);
  const broken = verify('--pack');
  assert.equal(broken.status, 1, broken.stdout);
  assert.match(broken.stderr, /packed CLI failed/);
});

test('the generated Bash installer passes the checkout ref to Managed installation', shellOnly, async context => {
  const { writeVersionPinnedInstallScript } = await import('../scripts/build-release.mjs');
  const cwd = temporaryDirectory(context);
  const releaseRef = `v${pkg.version}-rc.7`;
  const installer = path.join(cwd, 'install.sh');
  writeVersionPinnedInstallScript({ sourcePath: path.join(root, 'install.sh'), targetPath: installer, releaseRef });
  fs.mkdirSync(path.join(cwd, 'source/.git'), { recursive: true });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(cwd, 'source/package.json'));
  const overrideRef = `v${pkg.version}-rc.8`;
  for (const [script, override, expected, failGit] of [
    [installer, '', releaseRef], [installer, overrideRef, overrideRef], [path.join(root, 'install.sh'), '', ''],
    [installer, '', '', 'fetch'], [installer, '', '', 'checkout']
  ]) {
    const result = spawnSync('bash', ['-c', `
      git() { if [[ "$3" == "$FAIL_GIT" ]]; then return 23; fi; }
      npm() { if [[ -n "$FAIL_GIT" ]]; then return 24; fi; }
      node() {
        if [[ "$1" == '-' ]]; then return 0; fi
        printf '%s\\n' "$CODEX_OVERLEAF_RELEASE_REF" >&2
        return 42
      }
      source "$1"
    `, 'bash', script], {
      encoding: 'utf8', cwd, env: {
        PATH: process.env.PATH, HOME: cwd, CODEX_OVERLEAF_INSTALL_DIR: path.join(cwd, 'source'),
        CODEX_OVERLEAF_EXTENSION_ID: override ? 'test-id' : '', CODEX_OVERLEAF_REF: override,
        CODEX_OVERLEAF_RELEASE_REF: override ? 'unrelated-ref' : '', FAIL_GIT: failGit || ''
      }
    });
    assert.equal(result.status, failGit ? 23 : 42, result.stderr);
    assert.equal(result.stderr.trim(), expected);
  }
});

function releaseWorkflow() {
  const result = spawnSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))',
    path.join(root, '.github/workflows/release.yml')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function releaseStep(steps, name) {
  const step = steps.find(item => name.test(item.name));
  assert.ok(step?.run, `Release step not found: ${name}`);
  return step;
}

const sha = '1'.repeat(40);
function runGate(step, env = {}) {
  const variables = { RELEASE_PRERELEASE: 'false', REUSE_DRAFT: 'false', ...env };
  if (step.if) {
    const condition = /^env\.(\w+)\s*(==|!=)\s*'([^']*)'$/.exec(step.if);
    assert.ok(condition, `Unsupported release condition: ${step.if}`);
    const [, key, operator, expected] = condition;
    if ((variables[key] === expected) !== (operator === '==')) return { status: 0, calls: '', skipped: true };
  }
  const result = spawnSync('bash', ['-e', '-c', `
    git() {
      echo "git $*" >&3
      if [[ "$1" == rev-parse ]]; then echo "$TAG_SHA"; else return "$ANCESTRY_STATUS"; fi
    }
    gh() {
      echo "gh $*" >&3
      case "$1 $2" in
        'release create') RESPONSE="\${CREATED_DRAFT:-$RESPONSE}"; return 0 ;;
        'release upload'|'release edit') return 0 ;;
        'release download') cp "$REMOTE_DIR"/* "$5/"; return ;;
      esac
      echo "$RESPONSE"
      return "$GH_STATUS"
    }
    npm() {
      echo "npm $*" >&3
      if [[ "$1 $2" == 'run verify:release-artifacts' ]]; then return "\${VERIFY_STATUS:-0}"; fi
      if [[ "$1" == view ]]; then printf '%s\\n' "$NPM_METADATA"; return "$NPM_STATUS"; fi
    }
    node() {
      if [[ "$1" == scripts/verify-npm-package.mjs ]]; then echo "node $*" >&3; return 0; fi
      command node "$@"
    }
    ${step.run}
  `], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, GITHUB_ENV: os.devNull, GITHUB_REF_NAME: `v${pkg.version}`,
      RELEASE_DIR: 'artifacts', RELEASE_ASSET_TAG: `v${pkg.version}`, LOCAL_TGZ: 'local.tgz',
      npm_config_offline: 'true', CREATE_DRAFT: 'false', TAG_SHA: sha, ANCESTRY_STATUS: '0',
      GH_STATUS: '0', RESPONSE: JSON.stringify({ isDraft: true, assets: [] }), PACKAGE_VERSION: pkg.version, ...variables
    }
  });
  return { status: result.status, calls: result.output[3], error: result.stderr };
}

test('release requires a successful main push Test on the exact reachable tag commit', workflow, () => {
  const { jobs } = releaseWorkflow();
  const gate = jobs[jobs.checks.needs];
  assert.ok(gate && jobs.release.needs === 'checks');
  const script = gate.steps.find(step => step.run);
  const success = runGate(script, { RESPONSE: sha });
  assert.equal(success.status, 0, success.error);
  assert.ok(success.calls.includes(`git merge-base --is-ancestor ${sha} origin/main`));
  for (const option of [`--commit ${sha}`, '--workflow test.yml', '--branch main', '--event push', '--status success']) {
    assert.ok(success.calls.includes(option), option);
  }
  for (const fault of [{ ANCESTRY_STATUS: '1' }, { GH_STATUS: '1' }, { RESPONSE: '' }, { RESPONSE: '2'.repeat(40) }]) {
    assert.notEqual(runGate(script, { RESPONSE: sha, ...fault }).status, 0);
  }
});

test('release serializes by tag, fails closed and rechecks the draft before non-replacing upload', workflowShell, () => {
  const { jobs, concurrency } = releaseWorkflow();
  const group = tag => concurrency.group.replace(/\$\{\{\s*github\.ref_name\s*\}\}/g, tag);
  assert.notEqual(group('v1.0.0'), group('v1.0.1'));
  assert.equal(concurrency['cancel-in-progress'], false);
  const { steps } = jobs.release;
  const preflight = releaseStep(steps, /unpublished/);
  const upload = releaseStep(steps, /empty draft/);
  assert.equal(runGate(preflight, { RESPONSE: 'release not found', GH_STATUS: '1' }).status, 0);
  assert.equal(runGate(preflight).status, 0);
  for (const fault of [
    { RESPONSE: '{"isDraft":false,"assets":[]}' }, { RESPONSE: '{"isDraft":true}' },
    { RESPONSE: '{"isDraft":true,"assets":null}' }, { RESPONSE: '' },
    { RESPONSE: 'network error', GH_STATUS: '1' }, { RESPONSE: 'release not found', GH_STATUS: '2' }
  ]) {
    assert.notEqual(runGate(preflight, fault).status, 0);
    const blocked = runGate(upload, fault);
    assert.notEqual(blocked.status, 0);
    assert.doesNotMatch(blocked.calls, /gh release upload/);
  }
  const populated = '{"isDraft":true,"assets":[{}]}';
  for (const state of [{ RESPONSE: populated }, { CREATE_DRAFT: 'true', CREATED_DRAFT: populated }]) {
    const blocked = runGate(upload, state);
    assert.notEqual(blocked.status, 0);
    assert.doesNotMatch(blocked.calls, /gh release upload/);
  }
  const ready = runGate(upload, { CREATE_DRAFT: 'true' });
  assert.equal(ready.status, 0, ready.error);
  assert.match(ready.calls, /gh release create .*--draft/);
  assert.match(ready.calls, /gh release view .*isDraft/);
  assert.match(ready.calls, /gh release upload /);
  assert.doesNotMatch(ready.calls, /--clobber/);
});

test('recovery reuses the original signed assets only for a complete matching draft', workflowShell, async context => {
  const { createEphemeralReleaseSignature } = await import('../scripts/update-hop-test-signing.mjs');
  const { writeTestTrustPreload } = await import('../scripts/update-hop-runtime.mjs');
  const { UPDATE_REPOSITORY, BOOTSTRAP_PROTOCOL } = require('../native-host/src/updateTrust.js');
  const { steps } = releaseWorkflow().jobs.release;
  const recover = releaseStep(steps, /Recover original/);
  const inventory = releaseStep(steps, /signed release inventory/);
  const verify = releaseStep(steps, /Verify release artifact/);
  const publish = releaseStep(steps, /Publish prepared/);
  const build = releaseStep(steps, /Build release/);
  const sign = releaseStep(steps, /Sign coordinated/);
  const upload = releaseStep(steps, /empty draft/);
  const npmPublish = releaseStep(steps, /Publish npm/);

  const tempRoot = temporaryDirectory(context);
  const remote = path.join(tempRoot, 'remote');
  const local = path.join(tempRoot, 'recovered');
  fs.mkdirSync(remote);
  const tag = `v${pkg.version}`;
  const bundle = `codex-overleaf-update-${tag}.tar.gz`;
  const tgz = `${pkg.name}-${pkg.version}.tgz`;
  function put(name, bytes) {
    fs.writeFileSync(path.join(remote, name), bytes);
    return { name, size: Buffer.byteLength(bytes), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }
  const artifacts = [bundle, tgz, `codex-overleaf-link-extension-${tag}.zip`, `codex-overleaf-native-host-${tag}.tar.gz`,
    'install.sh', 'install.ps1', 'uninstall-native-host.mjs', 'nativeHostPlatform.js', 'manifest.js', 'runtimeInstaller.js']
    .map(name => put(name, `original ${name}`));
  const manifest = JSON.stringify({ schemaVersion: 2, repository: UPDATE_REPOSITORY, bootstrapProtocol: BOOTSTRAP_PROTOCOL,
    channel: 'stable', version: pkg.version, tag, gitCommit: sha, createdAt: '2025-01-01T00:00:00Z', updateBundle: artifacts[0], artifacts });
  const signed = createEphemeralReleaseSignature(manifest);
  const preload = writeTestTrustPreload({ tempRoot, targetRoot: root, ...signed });
  const assets = [...artifacts, put('release-manifest.json', manifest), put('release-manifest.sig', signed.signatureBytes),
    put('release-notes.md', 'notes')];
  assets.push(put('SHA256SUMS', assets.map(asset => `${asset.sha256}  ${asset.name}\n`).join('')));
  const response = rows => JSON.stringify({ isDraft: true, assets: rows.map(({ name, size, sha256 }) => ({ name, size, digest: `sha256:${sha256}` })) });
  const env = { RUNNER_TEMP: tempRoot, TMPDIR: tempRoot, REMOTE_DIR: remote, RELEASE_DIR: local,
    GITHUB_ENV: path.join(tempRoot, 'env'), RESPONSE: response(assets), NODE_OPTIONS: `--require="${preload}"` };
  const preflight = runGate(releaseStep(steps, /unpublished/), env);
  assert.equal(preflight.status, 0, preflight.error);
  Object.assign(env, Object.fromEntries(fs.readFileSync(env.GITHUB_ENV, 'utf8').trim().split('\n').map(line => line.split('='))));
  assert.equal(env.REUSE_DRAFT, 'true');
  assert.equal(env.CREATE_DRAFT, 'false');
  env.LOCAL_TGZ = path.join(local, tgz);
  env.NPM_METADATA = '{"error":{"code":"E404"}}';
  env.NPM_STATUS = '1';
  const selected = new Set([recover, build, sign, inventory, verify, upload, npmPublish, publish]);
  const attempts = [];
  for (const step of steps.filter(item => selected.has(item))) {
    const result = runGate(step, { ...env, VERIFY_STATUS: '23' });
    attempts.push(result.calls);
    if (result.status) {
      assert.equal(result.status, 23, result.error);
      break;
    }
  }
  const calls = attempts.join('');
  assert.match(calls, /gh release download/);
  assert.match(calls, /npm run verify:release-artifacts .*--require-signature/);
  assert.doesNotMatch(calls, /npm run (build:release|sign:release)|npm publish|gh release (upload|edit)/);
  assert.ok(fs.statSync(path.join(tempRoot, 'verified-assets.json')).isFile());
  const verified = runGate(verify, env);
  assert.equal(verified.status, 0, verified.error);
  assert.ok(verified.calls.includes(`node scripts/verify-npm-package.mjs --tarball ${env.LOCAL_TGZ}`));
  for (const step of [build, sign, upload]) assert.equal(runGate(step, env).skipped, true);
  const check = overrides => runGate(inventory, { ...env, ...overrides });
  const valid = check();
  assert.equal(valid.status, 0, valid.error);
  assert.notEqual(check({ TAG_SHA: '0'.repeat(40) }).status, 0);
  assert.notEqual(check({ GITHUB_REF_NAME: `${tag}-rc.1` }).status, 0);
  assert.notEqual(check({ NODE_OPTIONS: '' }).status, 0);
  for (const rows of [assets.slice(1), [...assets, assets[0]], [{ ...assets[0], size: 0 }, ...assets.slice(1)],
    [{ ...assets[0], sha256: '0'.repeat(64) }, ...assets.slice(1)]]) {
    fs.writeFileSync(path.join(tempRoot, 'draft.json'), response(rows));
    assert.notEqual(check().status, 0);
  }
  fs.writeFileSync(path.join(tempRoot, 'draft.json'), env.RESPONSE);
  const published = runGate(publish, env);
  assert.equal(published.status, 0, published.error);
  assert.match(published.calls, /gh release edit/);
  for (const state of [response(assets.slice(1)), '{"isDraft":true,"assets":null}', '{"isDraft":false,"assets":[]}']) {
    const blocked = runGate(publish, { ...env, RESPONSE: state });
    assert.notEqual(blocked.status, 0);
    assert.doesNotMatch(blocked.calls, /gh release edit/);
  }
  put(tgz, `modified ${tgz}`);
  const changed = runGate(publish, env);
  assert.notEqual(changed.status, 0);
  assert.doesNotMatch(changed.calls, /gh release edit/);
  for (const name of ['release-notes.md', tgz]) {
    fs.writeFileSync(path.join(local, name), 'changed');
    assert.notEqual(check().status, 0);
    if (name === 'release-notes.md') fs.writeFileSync(path.join(local, name), 'notes');
  }
  fs.unlinkSync(path.join(local, tgz));
  assert.notEqual(check().status, 0);
});

test('npm recovery accepts matching integrity or one well-formed E404 and rejects ambiguous lookup results', workflowShell, context => {
  const publish = releaseStep(releaseWorkflow().jobs.release.steps, /Publish npm/);
  const tarball = path.join(temporaryDirectory(context), 'package.tgz');
  fs.writeFileSync(tarball, 'original');
  const lookup = (metadata, status = '1') => runGate(publish, { LOCAL_TGZ: tarball, NPM_METADATA: metadata, NPM_STATUS: status });
  const match = JSON.stringify(`sha512-${crypto.createHash('sha512').update('original').digest('base64')}`);
  const resumed = lookup(match, '0');
  assert.equal(resumed.status, 0, resumed.error);
  assert.doesNotMatch(resumed.calls, /npm publish/);
  const absent = '{"error":{"code":"E404"}}';
  const fresh = lookup(absent);
  assert.equal(fresh.status, 0, fresh.error);
  assert.match(fresh.calls, /npm publish/);
  for (const result of [lookup(''), lookup(`${absent}\n{`), lookup(`${absent}\n{}`), lookup('{"error":{"code":"ETIMEOUT"}}'),
    lookup('"different"', '0'), lookup(`${match}\nnull`, '0')]) {
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.calls, /npm publish/);
  }
});
