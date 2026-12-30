'use strict';
// v2.8.5 WRITE-A: runtime behaviour of the recovery actions, driven through the
// real content runtime with only external I/O substituted (as in
// reviewOwnership.test.js): Force-release asks first, and Retry sync keeps
// Codex's original answer in the run's report.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const Undo = require('../extension/src/shared/undoOperations');
const Settlement = require('../extension/src/shared/writebackSettlement');
const Transcript = require('../extension/src/shared/agentTranscript');
const I18n = require('../extension/src/shared/i18n');
const Completion = require('../extension/src/content/runCompletionMeta');

const before = 'Original manuscript.\n', after = before + '% added\n';
const ANSWER = 'I added the missing citation and tightened the abstract.';

// The real confirmation dialog, on a small DOM that tracks focus and keys.
function confirmDom() {
  const doc = { activeElement: null, keydown: [],
    addEventListener(type, fn) { if (type === 'keydown') doc.keydown.push(fn); },
    removeEventListener(type, fn) { if (type === 'keydown') doc.keydown = doc.keydown.filter(item => item !== fn); },
    press(key) { for (const fn of [...doc.keydown]) fn({ key, target: doc.activeElement, shiftKey: false, preventDefault() {} }); },
    createElement: tag => element(tag) };
  function element(tag) {
    const node = { tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, listeners: {}, textContent: '',
      setAttribute(name, value) { node.attributes[name] = value; },
      append(...nodes) { for (const child of nodes) { child.parentNode = node; node.children.push(child); } },
      addEventListener(type, fn) { (node.listeners[type] ||= []).push(fn); },
      click() { for (const fn of node.listeners.click || []) fn({ target: node }); },
      focus() { doc.activeElement = node; },
      remove() { if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(child => child !== node); },
      querySelector: () => null };
    return node;
  }
  const panel = element('aside');
  panel.ownerDocument = doc;
  const sandbox = { window: {}, document: doc, setTimeout, clearTimeout, setInterval, clearInterval };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/panelRenderer'), 'utf8'), sandbox);
  const dialog = () => panel.children.find(child => child.attributes['data-plugin-confirm']);
  const buttons = () => dialog()?.children[0].children[2].children || [];
  return { doc, panel, dialog, buttons, Renderer: sandbox.window.CodexOverleafPanelRenderer };
}

// Drive the actual runtime callbacks. Only external I/O and unrelated UI
// controllers are substituted; no runtime source is extracted.
async function runtime({ answer = ANSWER, write } = {}) {
  let inert;
  inert = new Proxy(function () { return inert; }, { get(_target, key) {
    if (key === 'then') return undefined;
    if (key === Symbol.toPrimitive) return () => '';
    if (key === Symbol.iterator) return function* () {};
    return inert;
  } });
  const withInert = value => new Proxy(value, { get: (target, key) => target[key] || inert });
  const callbacks = {}, snapshots = [], sent = [], mounted = new Error('composer callbacks captured');
  const confirm = confirmDom();
  const projectId = '0123456789abcdef01234567';
  const button = { disabled: false, setAttribute() {} };
  const panel = { dataset: {}, querySelector: selector =>
    ['[data-new-session]', '[data-diagnostics-snapshot]'].includes(selector) ? button : null, querySelectorAll: () => [] };
  const document = { addEventListener() {}, querySelector: selector => selector.includes('meta[name="ol-user-email"]')
    ? { getAttribute: () => 'qa@example.org' } : null };
  const window = { location: { pathname: '/project/' + projectId, href: 'https://www.overleaf.com/project/' + projectId },
    document, CodexOverleafModuleRegistry: { resolve: () => inert }, addEventListener() {}, setTimeout: () => 1 };
  const harness = { callbacks, snapshots, sent, confirm, projectId };
  const modules = withInert({
    SessionState: State, WritebackIntent: require('../extension/src/shared/writebackIntent'), WritebackSettlement: Settlement,
    AgentBrand: require('../extension/src/shared/agentBrand'), FailureReasons: require('../extension/src/shared/failureReasons'),
    WritebackController: require('../extension/src/content/writebackController'), AgentTranscript: Transcript, UndoOperations: Undo,
    TrackedChangeCaptureController: require('../extension/src/content/trackedChangeCaptureController'),
    RunRecoveryActions: require('../extension/src/content/runRecoveryActions'),
    I18n, RunActivityModel: require('../extension/src/shared/runActivityModel'), StorageDb: Db,
    PageBridgeClient: { create: () => ({ start() {}, call: async () => ({ ok: true }) }) },
    SessionManager: { create(options) { callbacks.sessions = options; return withInert({
      findSessionById: id => options.getState()?.sessions.find(session => session.id === id), isTransitioning: () => false }); } },
    // The timeline's Track predicate (runTimelineView.isTrackedChangeLifecycleRun).
    RunTimelineView: { create(options) { callbacks.timeline = options; return withInert({
      isTrackedChangeLifecycleRun: run => Boolean(run?.trackedChangeStatus) || run?.undoTrackedChanges?.length > 0 }); } },
    NativeCompatibilityController: { create(options) { callbacks.native = options; return withInert({
      sendBackgroundNative: async payload => { sent.push(payload); return { ok: true, result: { lockReleased: true } }; } }); } },
    GlobalPreferencesController: { create: () => ({ initialize: () => new Promise(() => {}) }) },
    PanelRenderer: withInert({ create: () => ({ panelEl: panel }),
      createConfirmController: options => confirm.Renderer.createConfirmController({ ...options, getPanel: () => confirm.panel }) }),
    ComposerPanel: { create(options) { callbacks.composer = options; throw mounted; } },
    MarkdownText: { create: () => withInert({ sanitizeAssistantVisibleText: value => value, sanitizeAssistantVisibleValue: value => value }) },
    WritebackOrchestrator: { create(options) { callbacks.writeback = options; return {
      getPendingMirrorRefresh: () => null, applySyncChangesToOverleaf: (...args) => write(harness, ...args) }; } },
    ActiveTurnControl: { create: () => ({ bindBrowserRun: async () => true, release() {} }) },
    ScopedPersistenceCoordinator: {
      createController: () => ({ async commit(id, _options, persist) {
        await persist({ scope: { projectId: id, accountScopeId: window.codexOverleafDeriveAccountScopeId() } }); return { ok: true };
      } }),
      async persistPanelState(options) { snapshots.push(JSON.parse(JSON.stringify(options.state))); return options.state.sessions; }
    },
    RunSettlementPersistence: require('../extension/src/content/runSettlementPersistence')
  });
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/contentRuntime'), 'utf8'), {
    window, document, chrome: { runtime: { id: 'fixture', getManifest: () => ({}), getURL: path => path, onMessage: { addListener() {} } } },
    crypto: require('node:crypto').webcrypto, navigator: {}, Blob, URL, TextEncoder, AbortController,
    setTimeout: () => 1, clearTimeout() {}
  });
  window.CodexOverleafContentRuntime.init({ modules });
  const accountScopeId = await window.__codexOverleafLifecycle.refreshAccountScopeId();
  const project = { id: projectId, files: ['first.tex', 'main.tex'].map(path => ({ path, content: before })) };
  const operations = project.files.map(file => ({ type: 'edit', path: file.path, replaceAll: after, verifiedContent: after }));
  const applied = { ok: false, applied: [{ operation: operations[0], result: { ok: true, verified: true, verifiedContent: after } }],
    skipped: [{ operation: operations[1], result: { ok: false, code: 'write_operation_failed', changedDocument: false,
      failure: { code: 'write_operation_failed', stage: 'navigation', changedDocument: false, file: 'main.tex' } } }] };
  const note = Transcript.projectProductConclusion({ origin: 'product', key: 'partial_sync_note' }, 'en');
  const report = Transcript.buildHumanCompletionReport({ mode: 'auto', status: 'failed', includeWriteResult: true, undoCount: 1,
    operations, applyResults: [applied], findings: ['The abstract repeated the introduction'],
    conclusionSource: { origin: 'product', key: 'writeback', outcome: 'partial_sync', prefixLength: answer.length },
    conclusion: answer ? `${answer}\n\n${note}` : Transcript.projectProductConclusion({ origin: 'product', key: 'partial_sync' }, 'en') });
  const run = { id: 'r', runProjectId: projectId, mode: 'auto', status: 'failed',
    executionSnapshot: { requireReviewing: false }, ...Undo.buildUndoCheckpoint(project, [operations[0]]),
    undoExpectedFiles: [project.files[0]], partialWriteback: true,
    settlement: Settlement.settle({ operations, applyResult: applied }).facts,
    events: [{ kind: 'report', title: report.title, status: report.status, timestamp: new Date().toISOString(),
      detail: report.text, detailStructured: report.structured }],
    retryWriteback: { v: 1, id: 'retry', projectId, accountScopeId, sessionId: 's', runId: 'r', createdAt: new Date().toISOString(),
      operations: [operations[1]], baseFiles: project.files } };
  harness.setSessions = sessions => callbacks.sessions.setState(State.normalizePanelState({ activeSessionId: 's',
    sessions: sessions.map(session => ({ projectId, accountScopeId, ...session })) }));
  harness.setSessions([{ id: 's', runs: [run] }]);
  assert.throws(() => callbacks.native.ensurePanelOpen(), error => error === mounted);
  Object.assign(harness, { project, operation: operations[1],
    run: () => callbacks.timeline.findRunRecord('r', 's'), retry: () => callbacks.timeline.retryWriteback('r'),
    saved: () => State.normalizePanelState(snapshots.at(-1)).sessions.find(session => session.id === 's').runs[0] });
  return harness;
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const observedLock = { lockOwnerToken: 'owner-token' };

test('Force-release asks first, Cancel is the default, and declining sends nothing', async () => {
  const h = await runtime({ write: async () => { throw new Error('no write expected'); } });
  const pending = h.callbacks.timeline.forceCancelStuckTaskForCurrentProject(observedLock);
  await tick();
  const dialog = h.confirm.dialog();
  assert.ok(dialog, 'the confirmation opens before anything is sent');
  const [cancel, confirm] = h.confirm.buttons();
  assert.equal(cancel.textContent, I18n.t('en', 'confirmDefaultCancel'));
  assert.equal(confirm.textContent, I18n.t('en', 'forceReleaseConfirmAction'));
  assert.equal(confirm.dataset.destructive, 'true');
  assert.equal(h.confirm.doc.activeElement, cancel, 'Cancel has focus');
  assert.ok(dialog.children[0].children[1].textContent.includes(I18n.t('en', 'forceReleaseConfirmMessage')));
  assert.equal(h.sent.length, 0);
  h.confirm.doc.press('Enter');
  // Objects from the runtime's realm compare by value through JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(await pending)), { ok: false, reason: 'not_confirmed' });
  assert.equal(h.sent.length, 0, 'Cancel sends no cancel request');

  const confirmed = h.callbacks.timeline.forceCancelStuckTaskForCurrentProject(observedLock);
  await tick();
  h.confirm.buttons()[1].click();
  assert.equal((await confirmed).ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.sent)), [{ method: 'codex.cancel', params: { projectKey: h.projectId, force: true, ...observedLock } }]);
});

test('the Force-release confirmation names a task running in another tab', async () => {
  const h = await runtime({ write: async () => { throw new Error('no write expected'); } });
  const elsewhere = { id: 'other-tab-run', runProjectId: h.projectId, mode: 'auto', status: 'running', events: [] };
  h.setSessions([{ id: 's', runs: [h.run()] }, { id: 'shared', runs: [elsewhere] }]);
  assert.equal(h.callbacks.sessions.getState().sessions.find(session => session.id === 'shared').runs[0].status, 'running');
  const pending = h.callbacks.timeline.forceCancelStuckTaskForCurrentProject(observedLock);
  await tick();
  const message = h.confirm.dialog().children[0].children[1].textContent;
  assert.ok(message.startsWith(I18n.t('en', 'runOutcomeLockedOtherTab')), message);
  h.confirm.doc.press('Escape');
  assert.equal((await pending).reason, 'not_confirmed');
  assert.equal(h.sent.length, 0);
});

async function retryWith(written) {
  const seen = {};
  const h = await runtime({ write: async (runtime, changes, project, options) => {
    const writeback = runtime.callbacks.writeback;
    const operations = writeback.buildSyncApplyOperations(changes, project);
    const applied = written
      ? { ok: true, skipped: [], applied: operations.map(operation => ({ operation, result: { ok: true, verified: true, verifiedContent: after } })) }
      : { ok: false, applied: [], skipped: operations.map(operation => ({ operation, result: { ok: false, code: 'write_operation_failed', changedDocument: false,
        failure: { code: 'write_operation_failed', stage: 'navigation', changedDocument: false, file: operation.path } } })) };
    const saveVerification = { ok: true, state: 'verified_saved' };
    await writeback.recordUndoFromApply(project, applied);
    await writeback.settleWritebackRecovery(applied, project, saveVerification, writeback.getCurrentRunView(), false);
    // The skipped-write Next names only the buttons this untracked partial run renders.
    seen.next = writeback.formatWritebackSkippedNextStep({ applied: [{ operation: operations[0] }], skipped: [{ operation: operations[0], result: { ok: false } }] });
    seen.declinedNext = writeback.formatWritebackSkippedNextStep({ applied: [], skipped: [
      { operation: { type: 'delete', path: 'old.tex' }, result: { ok: false, code: 'delete_confirmation_rejected' } },
      { operation: { type: 'binary-create', path: 'fig.pdf' }, result: { ok: false, code: 'binary_confirmation_rejected' } }] });
    writeback.appendCompletionReport({ operations, applyResults: [applied], mode: 'auto', status: written ? 'completed' : 'failed',
      nextStep: written ? 'Review the synced file in Overleaf.' : undefined, saveVerification,
      conclusion: written ? options.assistantMessage : `${options.assistantMessage}\n\n${Transcript.projectProductConclusion({ origin: 'product', key: 'partial_sync_note' }, 'en')}`,
      conclusionSource: { origin: 'product', key: 'writeback', outcome: written ? 'synced' : 'partial_sync',
        prefixKey: options.assistantMessageKey, prefixLength: options.assistantMessage.length } });
    return { operations, applied, hasSkippedOperations: !written, settlement: Settlement.settle({ operations, applyResult: applied, saveVerification }) };
  } });
  await h.retry();
  const saved = h.saved();
  return { h, saved, report: saved.events.filter(event => event.kind === 'report').at(-1), seen };
}

test('the runtime separates an uncertain write from a confirmed unwritten edit in the partial warning', async () => {
  let warning;
  const h = await runtime({ write: async runtime => {
    const writeback = runtime.callbacks.writeback;
    const skipped = ['unknown.tex', 'unchanged.tex'].map((path, index) => ({
      operation: { type: 'edit', path },
      result: index ? { ok: false, code: 'write_operation_failed', changedDocument: false }
        : { ok: false, code: 'page_bridge_timeout', changedDocument: true,
          failure: { code: 'page_bridge_timeout', stage: 'write', severity: 'warning', terminalState: 'needs_review',
            changedDocument: true, retryable: false } }
    }));
    writeback.appendPartialWritebackWarning({ applied: [], skipped });
    warning = runtime.run().events.at(-1);
    return { applied: { skipped }, hasSkippedOperations: true };
  } });
  await h.retry();
  assert.deepEqual(warning.title.match(/\d+/g), ['1', '1']);
  const groups = Object.values(warning.detail).filter(value => Array.isArray(value) && value.length);
  assert.deepEqual(groups.map(group => group.length), [1, 1]);
  assert.match(JSON.stringify(groups[0]), /unchanged\.tex/);
  assert.match(JSON.stringify(groups[1]), /unknown\.tex/);
});

test('a successful Retry sync keeps Codex\'s answer and Changes, and adds what the retry wrote', async () => {
  const { saved, report, seen } = await retryWith(true);
  const { conclusion, conclusionSource, body, meta } = report.detailStructured;
  assert.equal(saved.status, 'completed');
  assert.ok(conclusion.startsWith(ANSWER), conclusion);
  assert.equal(Completion.projectCompletionConclusion(report, saved, 'zh'), ANSWER, 'the answer renders in any panel language');
  assert.equal(conclusionSource.prefixLength, ANSWER.length);
  assert.ok(body.includes('The abstract repeated the introduction'), 'original findings stay');
  const changes = /Changes:\n((?:- .+\n?)+)/.exec(body)[1];
  assert.ok(changes.includes('first.tex') && changes.includes('main.tex'), body);
  assert.ok(body.endsWith('Retry sync wrote 1 edit.'), body);
  assert.equal(meta.find(row => row.key === 'writeResult').value, 'wrote 2 items, skipped 0 items');
  assert.match(meta.find(row => row.key === 'undo').value, /\b2\b/);
  assert.equal(saved.undoOperations.length, 2, 'both files stay undoable');
  assert.ok(report.detail.includes(ANSWER), 'the flat report keeps the answer');
  assert.equal(report.failure, undefined);
  // During the retry the run had Undo but no remaining retryable edits.
  assert.equal(seen.next, I18n.t('en', 'runOutcomePartialNext') + ' '
    + I18n.t('en', 'runOutcomePartialUndoNext').replace('{undo}', I18n.t('en', 'undoPartialRun')));
  assert.equal(seen.declinedNext, I18n.t('en', 'runOutcomeDeclinedNext'));
});

test('an incomplete Retry sync keeps the answer and counts writes across both attempts', async () => {
  const { saved, report } = await retryWith(false);
  const { conclusion, body, meta } = report.detailStructured;
  assert.equal(saved.status, 'failed');
  assert.ok(conclusion.startsWith(ANSWER), conclusion);
  assert.ok(body.includes('Changes:\n- first.tex'), body);
  assert.ok(body.includes('Skipped:\n- main.tex'), body);
  assert.equal(meta.find(row => row.key === 'writeResult').value, 'wrote 1 item, skipped 1 item');
  const outcome = Completion.projectFinishedRun(saved, 'en', { projectRunSettlement: Settlement.projectRunSettlement });
  assert.equal(outcome.kind, 'partly-written');
  assert.equal(outcome.wrote, 1);
});

// The writeback pipeline itself, with only the dialog and Page I/O substituted.
async function declineEverything(syncChanges, { assistantMessage = ANSWER } = {}) {
  const Controller = require('../extension/src/content/writebackController');
  const Files = require('../extension/src/shared/projectFiles');
  const tx = en => en;
  const confirms = [];
  const plan = require('../extension/src/content/writebackPlan').create({ tx, tr: key => key,
    normalizeSafeProjectPath: Files.normalizeSafeProjectPath, showPluginConfirm: async config => { confirms.push(config.title); return false; },
    formatOperationFiles: operations => operations.map(operation => operation.path).join(', '),
    GovernanceRules: require('../extension/src/shared/governanceRules'), getGovernanceRulesForCurrentProject: () => ({}),
    getAppliedEntries: value => value.applied || [], getSkippedEntries: value => value.skipped || [] });
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/writebackOrchestrator'), 'utf8'),
    { window, Function, setTimeout, clearTimeout });
  let input = null;
  const api = window.CodexOverleafWritebackOrchestrator.create({ ...plan, tx, tr: key => key, getLocale: () => 'en',
    getState: () => ({ mode: 'auto', autoRecompile: false }), getCurrentRunView: () => ({ runProjectId: 'example', sessionId: 's', recordId: 'r' }),
    getCurrentProjectId: () => 'example', cleanFinalAnswer: value => value || '', getAssistantAnswerForCurrentRun: () => '',
    writebackController: Controller, writebackSettlement: Settlement,
    buildSyncApplyOperations: Controller.buildSyncApplyOperations, getAppliedOperationPaths: Controller.getAppliedOperationPaths,
    getAppliedSyncChanges: Controller.getAppliedSyncChanges, getSkippedEntries: value => value.skipped || [],
    hasApplyResultEntries: value => value.applied.length + value.skipped.length > 0,
    showPluginConfirm: async config => { confirms.push(config.title); return false; },
    formatOperationFiles: operations => operations.map(operation => operation.path).join(', '),
    formatWritebackSkippedNextStep: () => I18n.t('en', 'runOutcomeDeclinedNext'),
    appendRunEvent() {}, appendRunRecordEvent() {}, appendOperationsPreview() {}, appendApplyResult() {},
    appendPartialWritebackWarning() {}, renderReadOnlyDiffReview() {}, appendUnsupportedLocalChanges() {},
    appendCompletionReport: value => { input = value; },
    assetTransferBroker: { async applyOperations() { assert.fail('declined changes must not be sent'); } }
  });
  const project = { id: 'example', files: [{ path: 'old.tex', content: 'old' }] };
  const result = await api.applySyncChangesToOverleaf(syncChanges, project, { mode: 'auto', requireReviewing: false, assistantMessage });
  return { input, result, confirms };
}

test('declining every upload or deletion after a Codex answer settles as a neutral outcome', async () => {
  for (const change of [{ type: 'binary-create', path: 'figures/plot.pdf', contentBase64: 'JVBERi0=', size: 5 },
    { type: 'delete', path: 'old.tex' }]) {
    const { input, result, confirms } = await declineEverything([change]);
    assert.equal(confirms.length, 1, 'the user was asked once');
    const report = Transcript.buildHumanCompletionReport({ includeWriteResult: true, undoCount: 0, ...input });
    const run = { id: `declined-${change.type}`, mode: 'auto', status: 'failed', settlement: result.settlement.facts,
      events: [{ kind: 'report', title: report.title, status: report.status, detail: report.text,
        detailStructured: report.structured, failure: input.failure }] };
    for (const locale of ['en', 'zh']) {
      const outcome = Completion.projectFinishedRun(run, locale, { projectRunSettlement: Settlement.projectRunSettlement });
      assert.equal(outcome?.kind, 'declined', `${change.type} ${locale}`);
      assert.equal(outcome.tone, 'neutral');
      assert.equal(outcome.files[0].reason, I18n.t(locale, change.type === 'delete' ? 'runOutcomeDeclinedDelete' : 'runOutcomeDeclinedUpload'));
      // Codex's answer stays the leading text of the report.
      assert.ok(Completion.projectCompletionConclusion(run.events[0], run, locale).startsWith(ANSWER));
    }
  }
});
