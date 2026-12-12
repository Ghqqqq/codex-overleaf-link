'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const AuditRecords = require('../extension/src/shared/auditRecords');
const PathRedaction = require('../extension/src/shared/pathRedaction');
const DiagnosticsExport = require('../extension/src/content/diagnosticsExport');
const Db = require('../extension/src/shared/storageDb');
const State = require('../extension/src/shared/sessionState');

class CaptureBlob {
  static last;

  constructor(parts) {
    this.textValue = parts.join('');
    CaptureBlob.last = this;
  }
}

function makeExporter({ nativeResponse, nativeError, mirror, runOverrides = {}, auditOverrides = {}, DiagnosticsExportModule = DiagnosticsExport, AuditRecordsModule = AuditRecords }) {
  const projectId = 'project-1';
  const accountScopeId = 'account-1';
  const run = Object.assign({
    id: 'run-1',
    runProjectId: projectId,
    accountScopeId,
    status: 'failed',
    errorCode: 'native_unavailable chapters/intro.tex ratio 1/2 /Users/alice/x/main.tex C:\\Users\\alice\\AppData\\x.exe \\\\server\\share\\paper\\main.tex',
    events: [
      {
        kind: 'error',
        status: 'failed',
        errorCode: 'sections/var/intro.tex file:///Users/alice/x //server/share/paper.tex https://example.com/a/b https://host/p?token=tok1&api_key=ak1&apikey=ak2&sig=sg1&signature=sg2&auth=au1&password=pw1&ok=1'
      }
    ]
  }, runOverrides);
  const audit = Object.assign({
    id: 'audit-1',
    projectId,
    accountScopeId,
    sessionId: 'session-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    focusFiles: ['chapters/intro.tex'],
    saveVerification: {
      status: 'failed',
      errorCode: 'chapters/intro.tex file:///Users/alice/x https://host/p?access_token=abc&key=def&ok=1'
    }
  }, auditOverrides);
  const state = {
    activeSessionId: 'session-1',
    sessions: [{ id: 'session-1', accountScopeId }],
    runs: [run]
  };
  const document = {
    body: { append() {} },
    createElement() {
      return { click() {}, remove() {} };
    }
  };
  const url = {
    createObjectURL() { return 'blob:diagnostics'; },
    revokeObjectURL() {}
  };
  const exporter = DiagnosticsExportModule.create({
    root: {},
    window: { setTimeout(callback) { callback(); } },
    document,
    Blob: CaptureBlob,
    URL: url,
    TextEncoder,
    AuditRecords: AuditRecordsModule,
    StorageDb: { getAllByIndex: async () => [audit] },
    CodexOverleafCompatibility: null,
    getState: () => state,
    getCurrentRunView: () => ({ recordId: run.id, sessionId: 'session-1' }),
    getAccountScopeId: () => accountScopeId,
    getCurrentProjectId: () => projectId,
    findRunRecord: () => run,
    getMirrorFreshness: async () => {
      if (mirror instanceof Error) throw mirror;
      return mirror;
    },
    getExtensionCompatibilityMetadata: () => ({ version: '2.7.5', protocolVersion: 2 }),
    getModelDiscovery: () => ({ status: 'ready' }),
    getGovernanceRulesForCurrentProject: () => ({}),
    sendBackgroundNative: async () => {
      if (nativeError) throw nativeError;
      return nativeResponse;
    },
    fallbackNativeCompatibility: () => ({}),
    isNativeCompatibilityCompatible: () => true,
    getNativeCompatibilityClassification: () => 'compatible',
    callPageBridge: async () => ({}),
    showPluginToast() {},
    tr: () => 'done',
    RUN_SNAPSHOT_ZIP_TIMEOUT_MS: 1000
  });
  return { exporter, run, audit };
}

async function exportBundle(options) {
  const { exporter, run, audit } = makeExporter(options);
  await exporter.exportDiagnosticsBundle();
  const serialized = CaptureBlob.last.textValue;
  return { serialized, bundle: JSON.parse(serialized), run, audit };
}

test('diagnostics export redacts local paths and URL query secrets without mutating stored records', async () => {
  const nativeResponse = {
    ok: true,
    result: {
      host: 'native-host',
      platform: 'darwin',
      version: '2.7.5',
      protocolVersion: 2,
      environment: {
        pathPreview: ['/Users/alice/x/main.tex', '/home/bob/.local/bin/latexmk'],
        codex: {
          ok: true,
          path: '/Users/alice/.local/bin/codex',
          version: 'codex-cli 0.1.0 (/home/bob/.local/bin/latexmk)',
          errorCode: 'C:\\Users\\alice\\AppData\\x.exe'
        },
        latex: {
          ok: true,
          available: ['latexmk'],
          missing: ['pdflatex'],
          tools: {
            latexmk: '/home/bob/.local/bin/latexmk',
            pdflatex: ''
          },
          errorCode: 'file:///Users/alice/x https://host/p?access_token=abc&key=def&ok=1'
        }
      }
    }
  };
  const { serialized, bundle, run, audit } = await exportBundle({
    nativeResponse,
    mirror: new Error('mirror failed for /Users/alice/x/main.tex and chapters/intro.tex')
  });

  for (const leaked of ['alice', 'bob', 'server', 'abc', 'def', 'tok1', 'ak1', 'ak2', 'sg1', 'sg2', 'au1', 'pw1']) {
    assert.equal(serialized.includes(leaked), false, `bundle leaked ${leaked}`);
  }
  assert.equal(serialized.includes('ok=1'), true);
  assert.equal(bundle.platform.platform, 'darwin');
  assert.equal(bundle.platform.version, '2.7.5');
  assert.equal(bundle.compatibility.extension.version, '2.7.5');
  assert.equal(bundle.nativeEnvironment.pathPreviewCount, 2);
  assert.equal(bundle.nativeEnvironment.codex.pathPresent, true);
  assert.equal(bundle.nativeEnvironment.codex.version, 'codex-cli 0.1.0 ([REDACTED_LOCAL_PATH])');
  assert.equal(bundle.nativeEnvironment.codex.errorCode, '[REDACTED_LOCAL_PATH]');
  assert.equal(bundle.nativeEnvironment.latex.tools.latexmk, true);
  assert.equal(
    bundle.nativeEnvironment.latex.errorCode,
    '[REDACTED_LOCAL_PATH] https://host/p?access_token=[REDACTED_SECRET]&key=[REDACTED_SECRET]&ok=1'
  );
  assert.equal(
    bundle.mirror.errorCode,
    'mirror failed for [REDACTED_LOCAL_PATH] and chapters/intro.tex'
  );
  assert.equal(
    bundle.run.errorCode,
    'native_unavailable chapters/intro.tex ratio 1/2 [REDACTED_LOCAL_PATH] [REDACTED_LOCAL_PATH] [REDACTED_LOCAL_PATH]'
  );
  assert.equal(
    bundle.recentRuns[0].events[0].errorCode,
    'sections/var/intro.tex [REDACTED_LOCAL_PATH] [REDACTED_LOCAL_PATH] https://example.com/a/b https://host/p?token=[REDACTED_SECRET]&api_key=[REDACTED_SECRET]&apikey=[REDACTED_SECRET]&sig=[REDACTED_SECRET]&signature=[REDACTED_SECRET]&auth=[REDACTED_SECRET]&password=[REDACTED_SECRET]&ok=1'
  );
  assert.equal(bundle.auditLogs[0].focusFileCount, 1);
  assert.equal(
    bundle.auditLogs[0].saveVerification.errorCode,
    'chapters/intro.tex [REDACTED_LOCAL_PATH] https://host/p?access_token=[REDACTED_SECRET]&key=[REDACTED_SECRET]&ok=1'
  );

  // Stored records and upstream response objects must remain untouched.
  assert.equal(run.errorCode.includes('/Users/alice/x/main.tex'), true);
  assert.equal(run.events[0].errorCode.includes('password=pw1'), true);
  assert.equal(audit.saveVerification.errorCode.includes('access_token=abc'), true);
  assert.equal(nativeResponse.result.environment.pathPreview[0], '/Users/alice/x/main.tex');
});

test('mirror and native-ping rejections prefer error.code and redact fallback exception messages', async () => {
  const codedNativeError = Object.assign(
    new Error('spawn /Users/alice/x/main.tex https://host/p?access_token=abc&key=def&ok=1'),
    { code: 'native_unavailable' }
  );
  const codedMirrorError = Object.assign(
    new Error('read failed /home/bob/.local/bin/latexmk'),
    { code: 'mirror_unavailable' }
  );
  const coded = await exportBundle({
    nativeError: codedNativeError,
    mirror: codedMirrorError,
    runOverrides: { errorCode: 'native_unavailable', events: [] },
    auditOverrides: { saveVerification: { status: 'ok' } }
  });
  for (const leaked of ['alice', 'bob', 'abc', 'def']) {
    assert.equal(coded.serialized.includes(leaked), false, `coded bundle leaked ${leaked}`);
  }
  assert.equal(coded.bundle.platform.errorCode, 'native_unavailable');
  assert.equal(coded.bundle.nativeEnvironment.errorCode, 'native_unavailable');
  assert.equal(coded.bundle.mirror.errorCode, 'mirror_unavailable');

  const uncoded = await exportBundle({
    nativeError: new Error(
      'ping failed: /Users/alice/x/main.tex /home/bob/.local/bin/latexmk C:\\Users\\alice\\AppData\\x.exe file:///Users/alice/x https://host/p?access_token=abc&key=def&ok=1'
    ),
    mirror: new Error('mirror failed: C:\\Users\\alice\\AppData\\x.exe'),
    runOverrides: { errorCode: 'native_unavailable', events: [] },
    auditOverrides: { saveVerification: { status: 'ok' } }
  });
  for (const leaked of ['alice', 'bob', 'abc', 'def']) {
    assert.equal(uncoded.serialized.includes(leaked), false, `uncoded bundle leaked ${leaked}`);
  }
  assert.equal(
    uncoded.bundle.platform.errorCode,
    'ping failed: [REDACTED_LOCAL_PATH] [REDACTED_LOCAL_PATH] [REDACTED_LOCAL_PATH] [REDACTED_LOCAL_PATH] https://host/p?access_token=[REDACTED_SECRET]&key=[REDACTED_SECRET]&ok=1'
  );
  assert.equal(uncoded.bundle.nativeEnvironment.errorCode, uncoded.bundle.platform.errorCode);
  assert.equal(uncoded.bundle.mirror.errorCode, 'mirror failed: [REDACTED_LOCAL_PATH]');

  const failedResponse = await exportBundle({
    nativeResponse: {
      ok: false,
      error: { code: 'native_unavailable', message: '/Users/alice/x/main.tex' }
    },
    mirror: { status: 'ready' },
    runOverrides: { errorCode: 'native_unavailable', events: [] },
    auditOverrides: { saveVerification: { status: 'ok' } }
  });
  assert.equal(failedResponse.serialized.includes('alice'), false);
  assert.equal(failedResponse.bundle.platform.errorCode, 'native_unavailable');
  assert.equal(failedResponse.bundle.nativeEnvironment.errorCode, 'native_unavailable');
});

test('pathRedaction preserves URL authority, relative paths, and ratios while redacting local, UNC, and file-authority paths', () => {
  const redactedCases = [
    ['/Users/bob/x', '<P>'],
    ['/home/bob/work/main.tex', '<P>'],
    ['C:\\Users\\bob\\AppData\\x.exe', '<P>'],
    ['\\\\server\\share', '<P>'],
    ['\\\\server\\share\\paper\\main.tex', '<P>'],
    ['//server/share', '<P>'],
    ['//server/share/paper/main.tex', '<P>'],
    ['file:///Users/bob/paper.tex', '<P>'],
    ['/System/Volumes/Data/Users/bob/paper/main.tex', '/System<P>'],
    ['open /data/home/bob/x', 'open /data<P>'],
    ['-I/Users/bob/include', '-I<P>'],
    ['-L/home/bob/lib', '-L<P>'],
    ['/gpfs/home/bob/work/main.tex', '/gpfs<P>'],
    ['/scratch/users/bob/paper.tex', '/scratch<P>'],
    ['/nfs/home/bob/x', '/nfs<P>'],
    ['=/Users/bob/x', '=<P>'],
    ['(/Users/bob/x)', '(<P>)'],
    ['"/Users/bob/x"', '"<P>"'],
    ["'/Users/bob/x'", "'<P>'"],
    ['vscode://file/Users/alice/main.tex', 'vscode://file<P>'],
    ['cursor://file/Users/alice/main.tex', 'cursor://file<P>'],
    ['open vscode://file/Users/alice/main.tex', 'open vscode://file<P>']
  ];
  for (const [input, expected] of redactedCases) {
    const actual = PathRedaction.redactLocalPaths(input, '<P>');
    assert.equal(actual, expected, `unexpected redaction for ${input}`);
    assert.equal(actual.includes('bob'), false, `leaked bob for ${input}`);
    assert.equal(actual.includes('alice'), false, `leaked alice for ${input}`);
    assert.equal(actual.includes('server'), false, `leaked server for ${input}`);
  }

  const preservedCases = [
    'https://example.com/a/b',
    'https://example.com/home/x',
    'https://file.example.com/home/x',
    'http://localhost:8080/Users/bob/x',
    'chapters/intro.tex',
    'chapters/var/a.tex',
    '1/2',
    'completed 1/2 edits in chapters/intro.tex'
  ];
  for (const input of preservedCases) {
    assert.equal(PathRedaction.redactLocalPaths(input, '<P>'), input, `over-redacted ${input}`);
  }
});

test('AuditRecords.redactDiagnosticText redacts URL query secrets while preserving keys and non-secret parameters', () => {
  const url = 'https://host/p?access_token=at1&token=t1&key=k1&api_key=ak1&apikey=ak2&sig=s1&signature=s2&refresh_token=rt1&client_secret=cs1&password=pw1&id_token=it1&auth=au1&x-amz-signature=as1&x-amz-security-token=ast1&x-amz-credential=ac1&x-goog-signature=gs1&ok=1';
  const redacted = AuditRecords.redactDiagnosticText(url);
  assert.equal(
    redacted,
    'https://host/p?access_token=[REDACTED_SECRET]&token=[REDACTED_SECRET]&key=[REDACTED_SECRET]&api_key=[REDACTED_SECRET]&apikey=[REDACTED_SECRET]&sig=[REDACTED_SECRET]&signature=[REDACTED_SECRET]&refresh_token=[REDACTED_SECRET]&client_secret=[REDACTED_SECRET]&password=[REDACTED_SECRET]&id_token=[REDACTED_SECRET]&auth=[REDACTED_SECRET]&x-amz-signature=[REDACTED_SECRET]&x-amz-security-token=[REDACTED_SECRET]&x-amz-credential=[REDACTED_SECRET]&x-goog-signature=[REDACTED_SECRET]&ok=1'
  );
  assert.equal(AuditRecords.redactDiagnosticText('https://example.com/a/b chapters/intro.tex 1/2'), 'https://example.com/a/b chapters/intro.tex 1/2');
});

test('diagnostics export redacts non-URL special-character passwords, prefixed Unix paths, and extended URL query secrets', async () => {
  const { serialized, bundle } = await exportBundle({
    nativeResponse: {
      ok: true,
      result: {
        host: 'native-host',
        platform: 'linux',
        version: '2.7.5',
        protocolVersion: 2,
        environment: {
          codex: {
            ok: false,
            errorCode: 'password=p&ss)w0rd -I/Users/bob/include -L/home/bob/lib /System/Volumes/Data/Users/bob/paper/main.tex /gpfs/home/bob/a /scratch/users/bob/b /nfs/home/bob/x open /data/home/bob/x'
          },
          latex: {
            ok: false,
            errorCode: 'https://example.com/home/x http://localhost:8080/Users/other/x chapters/var/a.tex https://storage.example.com/obj?refresh_token=rt1&id_token=it1&client_secret=cs1&X-Amz-Signature=amzsig1&X-Amz-Security-Token=amztok1&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261202%2Fus-east-1%2Fs3%2Faws4_request&X-Goog-Signature=googsig1&ok=1'
          }
        }
      }
    },
    mirror: { status: 'ready' },
    runOverrides: {
      errorCode: 'https://auth.example.com/cb?REFRESH_TOKEN=rt2&ID_TOKEN=it2&CLIENT_SECRET=cs2&x-amz-signature=amzsig2&x-amz-security-token=amztok2&x-amz-credential=amzcred2&x-goog-signature=googsig2&ok=1',
      events: []
    },
    auditOverrides: { saveVerification: { status: 'ok' } }
  });

  for (const leaked of [
    'p&ss)w0rd', 'ss)w0rd', 'bob',
    'rt1', 'it1', 'cs1', 'amzsig1', 'amztok1', 'AKIAIOSFODNN7EXAMPLE', 'googsig1',
    'rt2', 'it2', 'cs2', 'amzsig2', 'amztok2', 'amzcred2', 'googsig2'
  ]) {
    assert.equal(serialized.includes(leaked), false, `bundle leaked ${leaked}`);
  }
  assert.equal(
    bundle.nativeEnvironment.codex.errorCode,
    'password=[REDACTED_SECRET] -I[REDACTED_LOCAL_PATH] -L[REDACTED_LOCAL_PATH] /System[REDACTED_LOCAL_PATH] /gpfs[REDACTED_LOCAL_PATH] /scratch[REDACTED_LOCAL_PATH] /nfs[REDACTED_LOCAL_PATH] open /data[REDACTED_LOCAL_PATH]'
  );
  assert.equal(
    bundle.nativeEnvironment.latex.errorCode,
    'https://example.com/home/x http://localhost:8080/Users/other/x chapters/var/a.tex https://storage.example.com/obj?refresh_token=[REDACTED_SECRET]&id_token=[REDACTED_SECRET]&client_secret=[REDACTED_SECRET]&X-Amz-Signature=[REDACTED_SECRET]&X-Amz-Security-Token=[REDACTED_SECRET]&X-Amz-Credential=[REDACTED_SECRET]&X-Goog-Signature=[REDACTED_SECRET]&ok=1'
  );
  assert.equal(
    bundle.run.errorCode,
    'https://auth.example.com/cb?REFRESH_TOKEN=[REDACTED_SECRET]&ID_TOKEN=[REDACTED_SECRET]&CLIENT_SECRET=[REDACTED_SECRET]&x-amz-signature=[REDACTED_SECRET]&x-amz-security-token=[REDACTED_SECRET]&x-amz-credential=[REDACTED_SECRET]&x-goog-signature=[REDACTED_SECRET]&ok=1'
  );
});

test('DiagnosticsExport resolves PathRedaction through the browser module registry and redacts bundles', async () => {
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    globalThis: windowObj,
    TextEncoder,
    URL,
    setTimeout,
    clearTimeout
  };
  for (const relPath of [
    'extension/src/content/moduleRegistryKernel.js',
    'extension/src/shared/pathRedaction.js',
    'extension/src/shared/auditRecords.js',
    'extension/src/content/diagnosticsExport.js'
  ]) {
    const filename = path.join(__dirname, '..', relPath);
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
  }
  const RegistryDiagnosticsExport = windowObj.CodexOverleafModuleRegistry.resolve('DiagnosticsExport');
  const RegistryAuditRecords = windowObj.CodexOverleafAuditRecords;
  const { serialized, bundle } = await exportBundle({
    DiagnosticsExportModule: RegistryDiagnosticsExport,
    AuditRecordsModule: RegistryAuditRecords,
    nativeResponse: {
      ok: true,
      result: {
        host: 'native-host',
        platform: 'darwin',
        version: '2.7.5',
        environment: {
          codex: { ok: false, errorCode: 'vscode://file/Users/alice/main.tex \\\\server\\share\\x' }
        }
      }
    },
    mirror: { status: 'ready' },
    runOverrides: { errorCode: 'https://example.com/a/b chapters/intro.tex 1/2', events: [] },
    auditOverrides: { saveVerification: { status: 'ok' } }
  });
  assert.equal(serialized.includes('alice'), false);
  assert.equal(serialized.includes('server'), false);
  assert.equal(bundle.nativeEnvironment.codex.errorCode, 'vscode://file[REDACTED_LOCAL_PATH] [REDACTED_LOCAL_PATH]');
  assert.equal(bundle.run.errorCode, 'https://example.com/a/b chapters/intro.tex 1/2');
});

test('diagnostics omit stale hydration and unowned recovered runs while preserving verified history', async () => {
  const scope = { accountScopeId: 'account-one', projectId: 'project-one' };
  const stored = Db.buildSessionRecord({ ...scope, id: 'current', runs: [
    { id: 'active', runProjectId: scope.projectId, runAccountScopeId: scope.accountScopeId, startedAt: '2026-01-01T00:00:00Z' },
    { id: 'recent', runProjectId: scope.projectId, startedAt: '2026-01-02T00:00:00Z' },
    { id: 'unrelated', runProjectId: 'project-two' }
  ] });
  const recovered = Db.buildSessionRecord({ ...scope, id: 'previous', history: [{ task: 'private', result: 'previous answer' }] });
  const state = State.normalizePanelState({ activeSessionId: stored.id, sessions: [stored, recovered] });
  assert.equal(state.sessions[0].accountScopeId, undefined);
  assert.equal(state.runs[0].runAccountScopeId, undefined);
  const previous = state.sessions.find(session => session.id === recovered.id).runs[0];
  assert.ok(previous.id.startsWith('recovered_'));
  let active = state.runs.find(run => run.id === 'active');
  let historyScope = { ...scope, accountScopeId: 'account-two' }, bundle, toast, duringRead;
  const exporter = DiagnosticsExport.create({ AuditRecords, getHistoryScope: () => historyScope,
    getState: () => state, getCurrentRunView: () => ({ recordId: active.id }), findRunRecord: () => active,
    getAccountScopeId: () => scope.accountScopeId, getCurrentProjectId: () => scope.projectId,
    getMirrorFreshness: async () => { duringRead?.(); return {}; }, sendBackgroundNative: async () => ({ ok: false }),
    getExtensionCompatibilityMetadata: () => ({}), getModelDiscovery: () => ({}), getGovernanceRulesForCurrentProject: () => ({}),
    document: { body: { append() {} }, createElement: () => ({ click() {}, remove() {} }) },
    window: { setTimeout() {} }, Blob: class { constructor(parts) { bundle = JSON.parse(parts.join('')); } },
    URL: { createObjectURL: () => 'blob:test' }, tr: key => key, showPluginToast: message => { toast = message; }
  });
  for (const hydration of [historyScope, null, { ...scope, projectId: 'other-project' }, scope]) {
    historyScope = hydration;
    if (hydration === scope) duringRead = () => { historyScope = null; };
    await exporter.exportDiagnosticsBundle();
    assert.deepEqual(bundle.recentRuns, []);
    assert.deepEqual(bundle.run, {});
    assert.equal(toast, 'diagnosticsExportWithoutHistory');
  }
  historyScope = scope;
  duringRead = null;
  await exporter.exportDiagnosticsBundle();
  assert.deepEqual(bundle.recentRuns.map(run => run.id), ['recent', 'active']);
  assert.equal(bundle.run.id, 'active');
  assert.equal(toast, 'diagnosticsExportDone');
  active.runAccountScopeId = 'account-two';
  active.accountScopeId = scope.accountScopeId;
  await exporter.exportDiagnosticsBundle();
  assert.deepEqual(bundle.recentRuns.map(run => run.id), ['recent']);
  assert.equal(bundle.run.id, 'recent');
  active = previous;
  Object.assign(state, State.normalizePanelState({ activeSessionId: recovered.id, sessions: [recovered] }));
  await exporter.exportDiagnosticsBundle();
  assert.deepEqual(bundle.recentRuns, []);
  assert.deepEqual(bundle.run, {});
  assert.equal(toast, 'diagnosticsExportWithoutHistory');
});
