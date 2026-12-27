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
const WritebackSettlement = require('../extension/src/shared/writebackSettlement');
const SettlementFacts = require('../extension/src/shared/settlementFacts');
const ProjectFiles = require('../extension/src/shared/projectFiles');
const Snapshot = require('../extension/src/page/snapshotRouter');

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

test('diagnostics export summarizes writeback skips, save checks and ZIP timings without content or identifiers', async () => {
  const projectId = '65f0c0ffee0123456789abcd';
  const docId = '65f0d0cdeadbeef012345678';
  const secretPath = 'chapters/secret-name.tex';
  const documentText = '\\section{Hidden Results} The confidential finding is 42.';
  const fileContent = 'CONFIDENTIAL-FILE-BODY';
  const email = 'alice.writer@example.edu';
  const zipUrl = `https://www.overleaf.com/project/${projectId}/download/zip?codex_save_check=1`;
  const operations = [
    { type: 'edit', path: secretPath, docId, patches: [{ from: 0, to: 4, text: documentText }] },
    { type: 'edit', path: 'sections/intro.tex', patches: [{ from: 0, to: 0, text: documentText }] },
    { type: 'create', path: 'appendix/refs.bib', content: fileContent }
  ];
  const identityFailure = {
    code: 'document_identity_mismatch', stage: 'preflight', severity: 'blocked', retryable: true, nextAction: 'Retry.',
    userMessage: `User-visible sentence about ${secretPath}`, technicalMessage: `Technical detail for ${docId}`,
    file: secretPath, operationType: 'edit', changedDocument: false,
    evidence: { writeStarted: false, identityReason: 'doc_id_changed', identityState: 'mismatch', elapsedMs: 1834,
      reopenAttempted: true, docId, projectId, matchedPath: secretPath, text: documentText,
      originalReason: `Reason mentioning ${email}`, originalCode: secretPath, predecessorCode: docId }
  };
  const uploadMessage = `Upload of ${fileContent} failed`;
  const applied = { ok: false,
    applied: [{ operation: operations[1], result: { ok: true, verified: true, verifiedContent: documentText } }],
    skipped: [
      { operation: operations[0], result: { ok: false, code: identityFailure.code, reason: identityFailure.userMessage,
        failure: identityFailure } },
      { operation: operations[2], result: { ok: false, code: 'write_operation_failed', reason: uploadMessage,
        failure: { code: 'write_operation_failed', stage: 'write', severity: 'error', retryable: true, nextAction: 'Retry.',
          userMessage: uploadMessage, file: 'appendix/refs.bib', operationType: 'create', changedDocument: false } } }
    ] };
  const zipTiming = { totalMs: 30412, timeoutBudgetMs: 30000, attempts: [
    { endpoint: zipUrl, error: `${zipUrl} failed: Overleaf ZIP download timed out`, timeToHeadersMs: 812, elapsedMs: 30002 },
    { endpoint: `https://www.overleaf.com/download/project/${projectId}`, status: 200, elapsedMs: 410.7,
      timeToHeadersMs: 90, downloadMs: 300, extractMs: 20, bytes: 48213 }
  ] };
  // WritebackController.confirmPostWriteSave result without positive save
  // evidence; ZIP timings use snapshotRouter's `zipTiming` name when recorded.
  const saveVerification = { ok: false, state: 'unknown_timeout', signal: 'unavailable',
    reason: `Save reason sentence for ${email}`, recoveryReason: 'server_content_mismatch', zipTiming,
    primary: { state: 'unavailable', signal: 'unavailable', reason: `Primary reason for ${email}` },
    attempts: [
      { attempt: 1, result: 'snapshot_unavailable', reason: `GET ${zipUrl} failed`, pauseMs: 0, elapsedMs: 30002,
        zipTiming },
      { attempt: 2, result: 'server_content_mismatch', path: secretPath, pauseMs: 2000 }
    ] };
  const record = {
    errorCode: '',
    appliedOperations: [{ type: 'edit', path: 'sections/intro.tex', content: documentText }],
    retryWriteback: { operations: [operations[2]] },
    saveCheck: { files: [{ path: 'sections/intro.tex', content: fileContent }] },
    events: [
      { kind: 'activity', title: 'Overleaf writeback returned its result.', status: 'warning',
        activity: { v: 1, kind: 'sync', state: 'warning', paths: [secretPath], written: 1, skipped: 2 } },
      { kind: 'technical', title: 'Post-write save confirmation', status: 'info', detail: saveVerification },
      { kind: 'report', title: 'Task report', status: 'failed', detail: documentText,
        failure: WritebackSettlement.selectPrimaryFailure(WritebackSettlement.collectFailuresFromResult(applied)) }
    ]
  };
  Object.assign(record, WritebackSettlement.applySettlementTransition(record,
    WritebackSettlement.settle({ operations, applyResult: applied, saveVerification })));
  const { serialized, bundle } = await exportBundle({
    mirror: { status: 'ready' },
    runOverrides: record,
    auditOverrides: { saveVerification: { status: 'ok' } }
  });

  for (const leaked of [projectId, docId, 'secret-name', 'sections/intro.tex', 'refs.bib', 'Hidden Results',
    'confidential finding', fileContent, 'alice.writer', 'example.edu', 'overleaf.com', 'download/zip',
    'User-visible sentence', 'Technical detail', 'Reason mentioning', 'Save reason sentence', 'Upload of']) {
    assert.equal(serialized.includes(leaked), false, `bundle leaked ${leaked}`);
  }
  const writeback = bundle.run.writeback;
  assert.deepEqual(bundle.recentRuns[0].writeback, writeback);
  assert.equal(writeback.appliedCount, 1);
  assert.equal(writeback.skippedCount, 2);
  assert.equal(writeback.evidence.applied, 'partial');
  assert.deepEqual(writeback.skipped.map(item => [item.code, item.stage, item.opType, item.fileExt, item.retryable,
    item.changedDocument]), [
    ['document_identity_mismatch', 'preflight', 'edit', 'tex', true, false],
    ['write_operation_failed', 'write', 'create', 'bib', true, false]
  ]);
  assert.deepEqual(writeback.skipped[0].evidence, { writeStarted: false, reopenAttempted: true, elapsedMs: 1834,
    identityReason: 'doc_id_changed', identityState: 'mismatch' });
  for (const item of writeback.skipped) {
    assert.deepEqual(writeback.files[item.fileIndex].failureCodes, [item.code]);
  }
  assert.deepEqual([writeback.retryOperationCount, writeback.saveCheckFileCount], [1, 1]);
  const zip = { totalMs: 30412, timeoutBudgetMs: 30000, attempts: [
    { endpoint: 'project-download-zip', timeToHeadersMs: 812, elapsedMs: 30002, errorCategory: 'timeout' },
    { endpoint: 'download-project', status: 200, elapsedMs: 410, timeToHeadersMs: 90, downloadMs: 300, extractMs: 20,
      bytes: 48213 }
  ] };
  assert.deepEqual(writeback.saveVerification, { ok: false, state: 'unknown_timeout', signal: 'unavailable',
    recoveryReason: 'server_content_mismatch', primary: { state: 'unavailable', signal: 'unavailable' }, attempts: [
      { attempt: 1, result: 'snapshot_unavailable', pauseMs: 0, elapsedMs: 30002, zip },
      { attempt: 2, result: 'server_content_mismatch', pauseMs: 2000 }
    ] });
  assert.deepEqual(writeback.zip, zip);

  // Storage digests an object `detail`. Both compactors keep the allowlisted
  // `saveVerification` copy, and hydration and re-compaction preserve it.
  const session = { id: 's', projectId, accountScopeId: 'account-1',
    runs: [{ ...record, id: 'stored', runProjectId: projectId, status: 'failed' }] };
  const hydrate = stored => State.normalizePanelState({ activeSessionId: 's',
    sessions: [JSON.parse(JSON.stringify(stored))] });
  const toPrimary = stored => Db.buildSessionRecord(stored, { preserveRunActionPayload: true });
  const toFallback = stored => State.prepareStateForStorage(hydrate(stored)).sessions[0];
  for (const chain of [[toPrimary, toFallback], [toFallback, toPrimary]]) {
    let stored = session;
    for (const persist of chain) {
      stored = persist(stored);
      const copy = JSON.stringify(stored.runs[0].events.find(event => event.kind === 'technical').saveVerification)
        || '';
      for (const leaked of [projectId, 'secret-name', 'alice.writer', 'overleaf.com', 'download/zip', 'GET ',
        'Save reason sentence', 'Primary reason']) {
        assert.equal(copy.includes(leaked), false, `stored save confirmation leaked ${leaked}`);
      }
      const restored = AuditRecords.buildDiagnosticBundle({ excludeContent: true, run: hydrate(stored).runs[0] })
        .run.writeback;
      assert.deepEqual([restored.saveVerification, restored.zip], [writeback.saveVerification, zip]);
    }
  }
});

test('a save-check ZIP endpoint that sends no response exports its attempt as a timeout', async t => {
  const projectId = '65f0c0ffee0123456789abcd';
  const timers = [];
  let requests = 0;
  // The first endpoint never answers; the fallback endpoint answers 503.
  t.mock.method(globalThis, 'fetch', async (_url, init) => ++requests > 1 ? new Response('', { status: 503 })
    : new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))));
  const router = Snapshot.create({
    window: { location: { origin: 'https://www.overleaf.com' }, CodexOverleafProjectFiles: ProjectFiles,
      setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout() {} },
    treeOperations: { getProjectId: () => projectId }
  });
  const read = router.fetchProjectZipSnapshot({ serverOnly: true, saveCheckId: 'check', zipTimeoutMs: 30000 });
  await new Promise(resolve => setImmediate(resolve));
  timers.sort((a, b) => a.ms - b.ms)[0].fn(); // the first endpoint's response wait expires
  const zipTiming = (await read).diagnostics;
  // As WritebackController.confirmPostWriteSave records an unavailable read.
  const detail = { ok: false, state: 'unknown_timeout', signal: 'unavailable', recoveryReason: 'authoritative_snapshot_unavailable',
    attempts: [{ attempt: 1, result: 'authoritative_snapshot_unavailable', path: '', pauseMs: 0, zipTiming }] };
  const { bundle } = await exportBundle({ mirror: { status: 'ready' }, runOverrides: { errorCode: '',
    events: [{ kind: 'technical', title: 'Post-write save confirmation', status: 'info', detail }] } });
  const [attempt] = bundle.run.writeback.saveVerification.attempts;
  assert.deepEqual(attempt.zip.attempts.map(({ endpoint, status, errorCategory }) => [endpoint, status, errorCategory]),
    [['project-download-zip', undefined, 'timeout'], ['download-project', 503, undefined]]);
});

test('writeback diagnostics are omitted without writeback evidence and capped for large runs', () => {
  const plain = AuditRecords.buildDiagnosticBundle({ run: { id: 'ask-run', status: 'completed',
    events: [{ kind: 'report', title: 'Task report', status: 'completed' }] } });
  assert.equal('writeback' in plain.run, false);

  const day = 24 * 60 * 60 * 1000;
  const failures = Array.from({ length: 60 }, (_, index) => ({ code: 'write_operation_failed', stage: 'write',
    retryable: true, changedDocument: false, file: `chapters/part-${index}.tex`, operationType: 'edit' }));
  const fileSettlements = failures.map(failure => ({ path: failure.file, applied: 'failed', failureCodes: [failure.code] }));
  const attempts = Array.from({ length: 15 }, (_, index) => ({ attempt: index + 1, result: 'snapshot_unavailable',
    elapsedMs: 1e12 }));
  const zipAttempts = Array.from({ length: 12 }, () => ({ endpoint: 'https://host/project/abc/download/zip',
    elapsedMs: Infinity, bytes: -1 }));
  const { writeback } = AuditRecords.buildDiagnosticBundle({ run: { id: 'large-run',
    settlement: { failures, fileSettlements, compaction: { omittedFailures: 5 } },
    events: [{ kind: 'technical', title: 'Post-write save confirmation', status: 'info',
      detail: { ok: false, state: 'unknown_timeout', attempts, zipTiming: { totalMs: 1e15, attempts: zipAttempts } } }]
  } }).run;
  assert.deepEqual([writeback.skipped.length, writeback.skippedTruncated, writeback.skippedOmittedCount,
    writeback.skippedCount], [50, true, 15, 65]);
  assert.deepEqual([writeback.files.length, writeback.filesTruncated, writeback.filesOmittedCount], [50, true, 10]);
  const save = writeback.saveVerification;
  assert.deepEqual([save.attempts.length, save.attemptsTruncated, save.attempts[0].elapsedMs], [10, true, day]);
  assert.deepEqual([writeback.zip.attempts.length, writeback.zip.attemptsTruncated, writeback.zip.totalMs], [10, true, day]);
  assert.deepEqual(writeback.zip.attempts[0], { endpoint: 'project-download-zip' });
});

test('settlement facts keep a token-only diagnostic copy of every failure for export', () => {
  const docId = '65f0d0cdeadbeef012345678';
  const identityFailure = (path, evidence) => ({ code: 'document_identity_mismatch', stage: 'preflight', severity: 'blocked',
    retryable: true, nextAction: 'Retry.', userMessage: `Could not confirm ${path}`, file: path, operationType: 'edit',
    changedDocument: false, evidence });
  const operations = [{ type: 'edit', path: 'chapters/one.tex' }, { type: 'edit', path: 'chapters/two.tex' }];
  const skipped = [
    identityFailure('chapters/one.tex', { writeStarted: false, reopenAttempted: true, elapsedMs: 1834.9,
      identityReason: 'doc_id_changed', firstIdentityReason: 'editor_not_ready', identityState: 'mismatch', docId,
      matchedPath: 'chapters/secret-name.tex' }),
    identityFailure('chapters/two.tex', { writeStarted: false, reopenAttempted: false, elapsedMs: 9e12,
      identityReason: 'editor_identity_unavailable', identityState: 'unavailable',
      firstIdentityReason: 'Waiting for chapters/secret-name.tex', predecessorCode: 'chapters/secret-name.tex',
      originalCode: 'Overleaf showed a different document' })
  ].map((failure, index) => ({ operation: operations[index], result: { ok: false, code: failure.code, failure } }));
  const record = { id: 'identity-run', events: [] };
  Object.assign(record, WritebackSettlement.applySettlementTransition(record,
    WritebackSettlement.settle({ operations, applyResult: { ok: false, applied: [], skipped } })));

  const day = 24 * 60 * 60 * 1000;
  assert.deepEqual(record.settlement.failures.map(failure => failure.diagnostic), [
    { writeStarted: false, reopenAttempted: true, elapsedMs: 1834, identityReason: 'doc_id_changed',
      firstIdentityReason: 'editor_not_ready', identityState: 'mismatch' },
    { writeStarted: false, reopenAttempted: false, elapsedMs: day, identityReason: 'editor_identity_unavailable',
      identityState: 'unavailable' }
  ]);
  assert.equal(record.settlement.failures.some(failure => 'evidence' in failure), false);
  const stored = JSON.stringify(record.settlement);
  for (const leaked of [docId, 'secret-name', 'Waiting for', 'different document']) {
    assert.equal(stored.includes(leaked), false, `settlement kept ${leaked}`);
  }
  // Reload and storage re-run compaction on the stored facts.
  assert.deepEqual(SettlementFacts.compactSettlementFacts(record.settlement), record.settlement);
  const { writeback } = AuditRecords.buildDiagnosticBundle({ run: record }).run;
  assert.deepEqual(writeback.skipped.map(item => [item.code, item.evidence.identityReason,
    item.evidence.firstIdentityReason, item.evidence.elapsedMs]), [
    ['document_identity_mismatch', 'doc_id_changed', 'editor_not_ready', 1834],
    ['document_identity_mismatch', 'editor_identity_unavailable', undefined, day]
  ]);

  // The narrow semantic `evidence` copy is unchanged beside the diagnostic one.
  const [pendingUndo] = SettlementFacts.compactSettlementFacts({ failures: [{ code: 'undo_operation_failed', stage: 'undo',
    severity: 'error', changedDocument: false,
    evidence: { originalCode: 'native_untracked_undo_pending_changes', writeStarted: false } }] }).failures;
  assert.deepEqual(pendingUndo.evidence, { originalCode: 'native_untracked_undo_pending_changes' });
  assert.deepEqual(pendingUndo.diagnostic, { writeStarted: false, originalCode: 'native_untracked_undo_pending_changes' });
});

test('settlement compaction drops failure diagnostics before any existing field', () => {
  const settlement = count => ({
    documentEffect: 'unchanged',
    evidence: { applied: 'none', readBack: 'unavailable' },
    capturedAt: '2026-12-27T00:00:00.000Z',
    fileSettlements: Array.from({ length: count }, (_, index) => ({ path: `chapters/part-${index}.tex`, applied: 'failed',
      readBack: 'unavailable', failureCodes: ['document_identity_mismatch'] })),
    failures: Array.from({ length: count }, (_, index) => ({ code: 'document_identity_mismatch', stage: 'preflight',
      severity: 'blocked', retryable: true, userMessage: 'm'.repeat(600), nextAction: 'n'.repeat(400),
      file: `chapters/part-${index}.tex`, operationType: 'edit', changedDocument: false,
      evidence: { writeStarted: false, reopenAttempted: true, elapsedMs: 1000 + index, identityReason: 'doc_id_changed',
        identityState: 'mismatch' } }))
  });
  const withoutEvidence = value => ({ ...value, failures: value.failures.map(({ evidence, ...failure }) => failure) });
  const bytes = value => Buffer.byteLength(JSON.stringify(value));

  const large = settlement(80);
  const compacted = SettlementFacts.compactSettlementFacts(large);
  assert.ok(bytes(compacted) <= SettlementFacts.SETTLEMENT_FACTS_MAX_BYTES);
  assert.deepEqual(compacted, SettlementFacts.compactSettlementFacts(withoutEvidence(large)));
  assert.equal(compacted.failures.length, 80);
  assert.ok(compacted.failures.every(failure => failure.code === 'document_identity_mismatch' && failure.file
    && failure.stage === 'preflight' && !('diagnostic' in failure)));

  const small = settlement(3);
  assert.ok(SettlementFacts.compactSettlementFacts(small).failures.every(failure => failure.diagnostic));
  const plain = SettlementFacts.compactSettlementFacts(withoutEvidence(small));
  // A budget that fits only without diagnostics drops them and nothing else.
  assert.deepEqual(SettlementFacts.compactSettlementFacts(small, bytes(plain)), plain);
  assert.equal(plain.compaction, undefined);
  assert.equal(plain.fileSettlements.length, 3);
});

test('writeback diagnostics drop path-, host- and ID-shaped values and categorize free-text save reasons', () => {
  const hostile = ['secret-name.tex', 'secret-name.tex:42', 'doc_65f0d0cdeadbeef012345678',
    'run-123e4567-e89b-12d3-a456-426614174000', 'www.overleaf.com:443', 'paper.2026', 'notes.confidential', '10.0.0.5:8080'];
  const evidence = value => Object.fromEntries(['identityReason', 'firstIdentityReason', 'identityState', 'predecessorCode',
    'originalCode'].map(key => [key, value]));
  const stored = SettlementFacts.compactSettlementFacts({ failures: hostile.map(value => ({ code: 'document_identity_mismatch',
    stage: 'preflight', severity: 'blocked', file: 'chapters/one.tex', operationType: 'edit', evidence: evidence(value) })) });
  assert.equal(stored.failures.some(failure => 'diagnostic' in failure), false);

  const save = (recoveryReason, results) => ({ kind: 'technical', title: 'Post-write save confirmation', status: 'info',
    detail: { ok: false, state: 'unknown_timeout', signal: 'www.overleaf.com:443', source: 'doc_65f0d0cdeadbeef012345678',
      recoveryReason, attempts: results.map((result, index) => ({ attempt: index + 1, result })),
      zipTiming: { attempts: [...hostile, 'custom-zip-label'].map(endpoint => ({ endpoint, code: endpoint, elapsedMs: 5 })) } } });
  const run = { id: 'hostile-run',
    settlement: { documentEffect: 'www.overleaf.com:443', evidence: { applied: 'secret-name.tex', saved: 'paper.2026' },
      failures: hostile.map(value => ({ code: value, stage: value, severity: value, operationType: value, terminalState: value,
        file: 'chapters/one.tex', retryable: true, diagnostic: evidence(value), evidence: evidence(value) })),
      fileSettlements: hostile.map((value, index) => ({ path: `chapters/${index}.tex`, applied: value, readBack: value,
        failureCodes: [value] })) },
    events: [save('NetworkError', ['Overleaf ZIP download timed out after 30000ms', 'NetworkError', 'server_content_mismatch'])]
  };
  const { writeback } = AuditRecords.buildDiagnosticBundle({ run }).run;
  const serialized = JSON.stringify(writeback);
  for (const value of hostile) {
    assert.equal(serialized.includes(value), false, `exported ${value}`);
  }
  assert.deepEqual(writeback.skipped, hostile.map((_, index) => ({ index, fileExt: 'tex', retryable: true })));
  assert.deepEqual(writeback.files, hostile.map((_, index) => ({ index, fileExt: 'tex' })));
  assert.equal('documentEffect' in writeback || 'evidence' in writeback, false);
  assert.deepEqual(writeback.saveVerification, { ok: false, state: 'unknown_timeout', recoveryReasonCategory: 'error',
    attempts: [
      { attempt: 1, resultCategory: 'timeout' },
      { attempt: 2, resultCategory: 'error' },
      { attempt: 3, result: 'server_content_mismatch' }
    ] });
  assert.deepEqual(writeback.zip, { attempts: [...hostile, 'custom-zip-label'].map(() => ({ endpoint: 'other', elapsedMs: 5 })) });

  const timedOut = AuditRecords.buildDiagnosticBundle({ run: { id: 'timeout-run',
    events: [save('Overleaf ZIP download timed out after 30000ms', [])] } }).run.writeback.saveVerification;
  assert.equal(timedOut.recoveryReasonCategory, 'timeout');
  assert.equal('recoveryReason' in timedOut, false);
});

test('writeback evidence keeps each failure\'s own diagnostic and uses run-event evidence only as a fallback', () => {
  const failure = (diagnostic, evidence) => ({ code: 'document_identity_mismatch', stage: 'preflight', severity: 'blocked',
    retryable: true, changedDocument: false, file: 'chapters/same.tex', operationType: 'edit', diagnostic, evidence });
  const run = { id: 'same-file-run',
    settlement: { failures: [
      failure({ writeStarted: false, elapsedMs: 120, identityReason: 'navigation_conflict' }),
      failure({ writeStarted: false, elapsedMs: 480, identityReason: 'identity_ambiguous' },
        { identityReason: 'Invalid file path', firstIdentityReason: 'doc_65f0d0cdeadbeef012345678', elapsedMs: -1 })
    ] },
    events: [{ kind: 'report', title: 'Task report', status: 'failed', failure: { code: 'document_identity_mismatch',
      operationType: 'edit', file: 'chapters/same.tex', evidence: { writeStarted: true, elapsedMs: 9999,
        identityReason: 'target_changed', firstIdentityReason: 'fallback_text_match', identityState: 'fallback',
        reopenAttempted: 'yes' } } }]
  };
  const { skipped } = AuditRecords.buildDiagnosticBundle({ run }).run.writeback;
  assert.deepEqual(skipped.map(item => item.evidence), [
    { writeStarted: false, elapsedMs: 120, identityReason: 'navigation_conflict',
      firstIdentityReason: 'fallback_text_match', identityState: 'fallback' },
    { writeStarted: false, elapsedMs: 480, identityReason: 'identity_ambiguous',
      firstIdentityReason: 'fallback_text_match', identityState: 'fallback' }
  ]);
});
