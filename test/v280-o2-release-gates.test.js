'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const project = 'https://www.overleaf.com/project/abc';
const shellOnly = { skip: process.platform === 'win32' && 'Release runs under Bash on Ubuntu' };
const workflowShell = { skip: shellOnly.skip || (spawnSync('jq', ['--version']).error?.code === 'ENOENT' && 'jq unavailable') };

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

test('generated RC installers pass the checkout ref to Managed installation', shellOnly, async context => {
  const { writeVersionPinnedInstallScript, writeVersionPinnedPowerShellInstallScript } = await import('../scripts/build-release.mjs');
  const cwd = temporaryDirectory(context);
  const releaseRef = `v${pkg.version}-rc.7`;
  const generate = (writeScript, name) => {
    const targetPath = path.join(cwd, name);
    writeScript({ sourcePath: path.join(root, name), targetPath, releaseRef });
    return targetPath;
  };
  const installer = generate(writeVersionPinnedInstallScript, 'install.sh');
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
  const powershell = fs.readFileSync(generate(writeVersionPinnedPowerShellInstallScript, 'install.ps1'), 'utf8');
  assert.ok(powershell.includes(`$DefaultRef = '${releaseRef}'`));
  const checked = [...powershell.matchAll(/^\s*git (?:-C \$InstallDir )?(\w+)[^\n]*\n\s*if \(\$LASTEXITCODE -ne 0\) \{\s*throw /gm)];
  assert.deepEqual(checked.map(match => match[1]), ['clone', 'fetch', 'checkout']);
  assert.ok(checked.at(-1).index < powershell.indexOf('& npm ci'));
  assert.match(powershell, /\$env:CODEX_OVERLEAF_RELEASE_REF\s*=\s*\$Ref\s*}\s*\$ManagedInstallJson\s*=\s*\(& node/);
});

function releaseWorkflow() {
  const source = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
  const concurrency = source.match(/^concurrency:\n((?:  .+\n)+)/m)?.[1];
  const jobs = {};
  for (const job of source.split(/^jobs:\n/m)[1].split(/^  (?=[\w-]+:\n)/m).filter(Boolean)) {
    const [header, ...blocks] = job.split(/^      - /m);
    const steps = blocks.map(block => {
      const run = block.match(/(?:^|\n        )run: (.*)\n?([\s\S]*)/);
      return {
        if: block.match(/^        if: (.+)$/m)?.[1],
        run: run?.[1] === '|' ? run[2].replace(/^          /gm, '') : run?.[1]
      };
    });
    jobs[header.split(':')[0]] = { needs: header.match(/^    needs: (.+)$/m)?.[1], steps };
  }
  return { jobs, concurrency: concurrency && {
    group: concurrency.match(/^  group: (.+)$/m)[1],
    'cancel-in-progress': JSON.parse(concurrency.match(/^  cancel-in-progress: (.+)$/m)[1])
  } };
}

const sha = '1'.repeat(40);
function runGate(script, env = {}) {
  const result = spawnSync('bash', ['-e', '-c', `
    git() {
      echo "git $*" >&3
      if [[ "$1" == rev-parse ]]; then echo "$TAG_SHA"; else return "$ANCESTRY_STATUS"; fi
    }
    gh() {
      echo "gh $*" >&3
      case "$1 $2" in
        'release upload'|'release create'|'release edit') return 0 ;;
        'release download') cp "$REMOTE_DIR"/* "$5/"; return ;;
      esac
      echo "$RESPONSE"
      return "$GH_STATUS"
    }
    npm() {
      echo "npm $*" >&3
      if [[ "$1" == view ]]; then printf '%s\\n' "$NPM_METADATA"; return "$NPM_STATUS"; fi
    }
    ${script}
  `], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, GITHUB_ENV: os.devNull, GITHUB_REF_NAME: `v${pkg.version}`,
      RELEASE_DIR: 'artifacts', RELEASE_ASSET_TAG: `v${pkg.version}`, LOCAL_TGZ: 'local.tgz',
      RELEASE_PRERELEASE: 'false', CREATE_DRAFT: 'false', TAG_SHA: sha, ANCESTRY_STATUS: '0',
      GH_STATUS: '0', RESPONSE: JSON.stringify({ isDraft: true, assets: [] }), PACKAGE_VERSION: pkg.version, ...env
    }
  });
  return { status: result.status, calls: result.output[3], error: result.stderr };
}

test('release requires a successful main push Test on the exact reachable tag commit', shellOnly, () => {
  const { jobs } = releaseWorkflow();
  const gate = jobs[jobs.checks.needs];
  assert.ok(gate && jobs.release.needs === 'checks');
  const script = gate.steps.find(step => step.run?.includes('gh run list')).run;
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
  assert.match(concurrency?.group || '', /\$\{\{\s*github\.ref_name\s*\}\}/);
  assert.equal(concurrency['cancel-in-progress'], false);
  const { steps } = jobs.release;
  const preflight = steps.find(step => step.run?.includes('gh release view'));
  const upload = steps.find(step => step.run?.includes('gh release upload'));
  assert.ok(steps.indexOf(preflight) < steps.indexOf(upload));
  assert.equal(runGate(preflight.run, { RESPONSE: 'release not found', GH_STATUS: '1' }).status, 0);
  assert.equal(runGate(preflight.run).status, 0);
  for (const fault of [
    { RESPONSE: '{"isDraft":false,"assets":[]}' }, { RESPONSE: '{"isDraft":true}' },
    { RESPONSE: '{"isDraft":true,"assets":null}' }, { RESPONSE: '' },
    { RESPONSE: 'network error', GH_STATUS: '1' }, { RESPONSE: 'release not found', GH_STATUS: '2' }
  ]) {
    assert.notEqual(runGate(preflight.run, fault).status, 0);
    const blocked = runGate(upload.run, fault);
    assert.notEqual(blocked.status, 0);
    assert.doesNotMatch(blocked.calls, /gh release upload/);
  }
  const populated = runGate(upload.run, { RESPONSE: '{"isDraft":true,"assets":[{}]}' });
  assert.notEqual(populated.status, 0);
  assert.doesNotMatch(populated.calls, /gh release upload/);
  const ready = runGate(upload.run, { CREATE_DRAFT: 'true' });
  assert.equal(ready.status, 0, ready.error);
  assert.match(ready.calls, /gh release create .*--draft.*\ngh release view .*isDraft.*\ngh release upload /);
  assert.doesNotMatch(ready.calls, /--clobber/);
});

test('recovery reuses the original signed assets only for a complete matching draft', workflowShell, async context => {
  const { createEphemeralReleaseSignature } = await import('../scripts/update-hop-test-signing.mjs');
  const { writeTestTrustPreload } = await import('../scripts/update-hop-runtime.mjs');
  const { UPDATE_REPOSITORY, BOOTSTRAP_PROTOCOL } = require('../native-host/src/updateTrust.js');
  const { steps } = releaseWorkflow().jobs.release;
  const step = command => steps.find(item => item.run?.includes(command));
  const recover = step('gh release download');
  const inventory = step('verifySignedReleaseManifest');
  const verify = step('verify:release-artifacts');
  const publish = step('gh release edit');
  assert.equal(recover.if, "env.REUSE_DRAFT == 'true'");
  for (const command of ['npm run build:release', 'npm run sign:release', 'gh release upload']) {
    assert.equal(step(command).if, "env.REUSE_DRAFT != 'true'");
  }
  assert.ok(steps.indexOf(recover) < steps.indexOf(inventory) && steps.indexOf(inventory) < steps.indexOf(verify));
  assert.ok(!inventory.if && !verify.if && steps.indexOf(verify) < steps.indexOf(step('npm view')));
  assert.match(verify.run, /verify:release-artifacts -- --require-signature/);
  assert.match(verify.run, /--tarball "\$LOCAL_TGZ"/);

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
  const preflight = runGate(step('gh release view').run, env);
  assert.equal(preflight.status, 0, preflight.error);
  Object.assign(env, Object.fromEntries(fs.readFileSync(env.GITHUB_ENV, 'utf8').trim().split('\n').map(line => line.split('='))));
  assert.equal(env.REUSE_DRAFT, 'true');
  assert.equal(env.CREATE_DRAFT, 'false');
  const downloaded = runGate(recover.run, env);
  assert.equal(downloaded.status, 0, downloaded.error);
  const check = overrides => runGate(inventory.run, { ...env, ...overrides });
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
  const published = runGate(publish.run, env);
  assert.equal(published.status, 0, published.error);
  assert.match(published.calls, /gh release edit/);
  for (const state of [response(assets.slice(1)), '{"isDraft":true,"assets":null}', '{"isDraft":false,"assets":[]}']) {
    const blocked = runGate(publish.run, { ...env, RESPONSE: state });
    assert.notEqual(blocked.status, 0);
    assert.doesNotMatch(blocked.calls, /gh release edit/);
  }
  put(tgz, `modified ${tgz}`);
  const changed = runGate(publish.run, env);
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
  const { run } = releaseWorkflow().jobs.release.steps.find(step => step.run?.includes('npm view'));
  const tarball = path.join(temporaryDirectory(context), 'package.tgz');
  fs.writeFileSync(tarball, 'original');
  const lookup = (metadata, status = '1') => runGate(run, { LOCAL_TGZ: tarball, NPM_METADATA: metadata, NPM_STATUS: status });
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

test('smoke tab discovery matches origin and project id, not prefixes or arbitrary projects', async context => {
  const { waitForTarget } = await import('../scripts/smoke-extension.mjs');
  const page = url => ({ type: 'page', url, webSocketDebuggerUrl: 'mock' });
  const pages = [page(`${project}123`), page('https://cn.overleaf.com/project/abc'), page(`${project}?view=editor`)];
  context.mock.method(globalThis, 'fetch', async () => ({ json: async () => pages }));
  assert.equal((await waitForTarget(1, project, 100)).url, pages[2].url);
  pages.pop();
  await assert.rejects(waitForTarget(1, project, 20), /timed out/i);
});

function mockTab({ url = project, redirect, digest, version = pkg.version, staleError }) {
  const location = { href: url };
  const window = {};
  window.top = window;
  const document = {
    documentElement: { getAttribute: name => name === 'data-codex-overleaf-source-digest' ? digest : null },
    getElementById() {
      if (redirect) location.href = redirect;
      return {};
    }
  };
  const content = {
    location, document, window, chrome: { runtime: { id: 'test' } }, CodexOverleafCompatibility: { BUILD_TARGET_VERSION: version },
    CodexOverleafSmoke: { probeNative() {}, probeProject() {} }
  };
  const listeners = new Map();
  return {
    listeners,
    on(method, callback) {
      listeners.set(method, callback);
      return () => listeners.delete(method);
    },
    async send(method, params) {
      if (method === 'Runtime.enable') {
        const create = id => listeners.get('Runtime.executionContextCreated')({ context: { id, auxData: { type: 'isolated' } } });
        if (staleError) {
          create(4);
          listeners.get('Runtime.executionContextsCleared')?.({});
          create(5);
          listeners.get('Runtime.executionContextDestroyed')?.({ executionContextId: 5 });
          create(6);
        }
        return create(7);
      }
      if (method === 'Browser.getVersion') return { product: 'Chrome' };
      if ([4, 5].includes(params.contextId)) throw new Error('Probed an already removed context');
      if (params.contextId === 6) throw staleError;
      const world = params.contextId === 7 ? content : { location, document };
      return { result: { value: vm.runInNewContext(params.expression, world) } };
    }
  };
}

test('smoke skips only vanished isolated contexts and propagates transport and evaluation failures', async () => {
  const { collectSmokeResult } = await import('../scripts/smoke-extension.mjs');
  const { sourceDigest } = require('../extension/src/content/generated/content.bundle.meta.json');
  for (const message of ['Cannot find context with specified id', 'Execution context was destroyed.',
    'Chrome debugger disconnected.', 'Timed out waiting for Chrome debugger: Runtime.evaluate.', 'Evaluation failed']) {
    const staleError = new Error(message);
    const client = mockTab({ digest: sourceDigest, staleError });
    const smoke = collectSmokeResult(client, { url: project, timeoutMs: 100, probes: ['panel'] });
    if (/context/i.test(message)) assert.equal((await smoke).probes.panel.status, 'passed');
    else await assert.rejects(smoke, error => error === staleError);
    assert.equal(client.listeners.size, 0);
  }
});

test('smoke rejects redirects and missing, stale or mismatched loaded builds', async () => {
  const { collectSmokeResult } = await import('../scripts/smoke-extension.mjs');
  const { sourceDigest } = require('../extension/src/content/generated/content.bundle.meta.json');
  const smoke = settings => collectSmokeResult(mockTab({ digest: sourceDigest, ...settings }), {
    url: project, timeoutMs: 100, probes: ['panel']
  });
  const other = `${project}123`;
  for (const fault of [{ url: other }, { redirect: other }, { redirect: 'https://www.overleaf.com/login' }]) {
    await assert.rejects(smoke(fault), /requested Overleaf project/);
  }
  for (const fault of [{ digest: null }, { digest: '0'.repeat(64) }, { version: '0.0.0' }]) {
    await assert.rejects(smoke(fault), /loaded extension/);
  }
  const result = await smoke({ url: `${project}?view=editor` });
  assert.equal(result.probes.panel.status, 'passed');
  assert.equal(result.extensionVersion, pkg.version);
  assert.equal(result.sourceDigest, sourceDigest);
  assert.equal(result.urlOrigin, new URL(project).origin);
  assert.doesNotMatch(JSON.stringify(result), /project\/abc/);
});

function mockSocket(context) {
  const original = globalThis.WebSocket;
  let socket;
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    constructor() { super(); socket = this; }
    send() {}
    close() { this.dispatchEvent(new Event('close')); }
  };
  context.after(() => { globalThis.WebSocket = original; });
  return () => socket;
}

test('CDP deadlines include opening the socket and waiting for a response', { timeout: 1500 }, async context => {
  const { createCdpClient } = await import('../scripts/smoke-extension.mjs');
  const socket = mockSocket(context);
  const client = createCdpClient('mock', 20);
  await assert.rejects(client.send('Runtime.enable'), /timed out/i);
  socket().readyState = 1;
  socket().dispatchEvent(new Event('open'));
  await assert.rejects(client.send('Runtime.evaluate'), /timed out/i);
  client.close();
});

test('CDP disconnect rejects all pending and subsequent requests', { timeout: 1500 }, async context => {
  const { createCdpClient } = await import('../scripts/smoke-extension.mjs');
  const socket = mockSocket(context);
  for (const event of ['close', 'error']) {
    const client = createCdpClient('mock', 500);
    socket().readyState = 1;
    const pending = [client.send('Runtime.evaluate'), client.send('Browser.getVersion')];
    socket().dispatchEvent(new Event(event));
    pending.push(client.send('Runtime.enable'));
    await Promise.all(pending.map(request => assert.rejects(request, /disconnected/i)));
  }
});
