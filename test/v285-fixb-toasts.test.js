'use strict';

// v2.8.5 fix-b: toast glue in the production runtime. A keyed group keeps its
// list, Settings carries live toasts in and hands them back within the limit,
// failures read as failures in the panel language, and the diagnostics export
// offers its issue link through the toast action.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const I18n = require('../extension/src/shared/i18n');
const FailureReasons = require('../extension/src/shared/failureReasons');
const AuditRecords = require('../extension/src/shared/auditRecords');
const SettingsWorkbench = require('../extension/src/content/settingsWorkbench');
const DiagnosticsExport = require('../extension/src/content/diagnosticsExport');
const { createRuntime } = require('./_helpers/v285FixbRuntime');

const ROOT = path.resolve(__dirname, '..');
const runtimeSource = fs.readFileSync(path.join(ROOT, 'extension/src/content/contentRuntime.js'), 'utf8');

function loadApplyResultFormatters() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'extension/src/content/applyResultFormatters.js'), 'utf8'), { window });
  return window.CodexOverleafApplyResultFormatters;
}

test('a keyed toast in a group keeps every item it gathered', () => {
  const { show, toasts } = createRuntime();
  const notice = item => show('Native host is not connected.', {
    status: 'failed', key: 'native-compatibility', groupKey: 'native-compatibility', groupItem: item,
    groupSummary: count => `${count} features unavailable`
  });
  for (const item of ['Models', 'Skills', 'Project sync', 'Skills']) notice(item);
  assert.equal(toasts().length, 1);
  const [toast] = toasts();
  const items = toast.querySelector('[data-toast-group-items]').children.map(node => node.textContent);
  assert.deepEqual(items, ['Models', 'Skills', 'Project sync']);
  assert.equal(toast.querySelector('.codex-toast-group summary').textContent, '3 features unavailable');
  // A different group under the same key starts its own list.
  show('Another problem.', { status: 'warning', key: 'native-compatibility', groupKey: 'other', groupItem: 'Undo',
    groupSummary: count => `${count} affected` });
  assert.deepEqual(toasts()[0].querySelector('[data-toast-group-items]').children.map(node => node.textContent), ['Undo']);
});

function openSettings(runtime) {
  const { document, panel, settingsSlot, callbacks } = runtime;
  const settings = document.createElement('div');
  settings.dataset.projectSettingsPanel = '';
  const status = document.createElement('div');
  status.dataset.projectSettingsStatus = '';
  settings.append(status);
  settingsSlot.append(settings);
  // The runtime's own Settings callbacks, as SettingsPanel passes them to the workbench.
  const workbench = SettingsWorkbench.mount({ container: settingsSlot, i18n: { tr: key => key },
    callbacks: callbacks.settingsPanel.callbacks, getProjectName: () => 'Paper' });
  panel.dataset.view = 'settings';
  return workbench;
}

function settingsRuntime() {
  return createRuntime(({ callbacks, withInert }) => ({
    SettingsPanel: { create(options) { callbacks.settingsPanel = options; return withInert({}); } }
  }));
}

test('opening Settings brings live toasts into the dialog; closing hands them back within the limit', () => {
  const runtime = settingsRuntime();
  const { settingsSlot, region, show, toasts, text } = runtime;
  show('Could not refresh models.', { status: 'failed', sticky: true });
  show('Diagnostics exported.', { status: 'warning', sticky: true });
  show('Storage is almost full.', { status: 'warning', sticky: true });
  const workbench = openSettings(runtime);
  workbench.show();
  const inDialog = settingsSlot.querySelector('[data-settings-toast-region]');
  assert.deepEqual(toasts(inDialog).map(text), ['Could not refresh models.', 'Diagnostics exported.', 'Storage is almost full.'],
    'toasts already showing are not left behind the modal backdrop');
  assert.deepEqual(toasts(region), []);
  show('History cleared.', { status: 'success', sticky: true });
  show('Could not clear history.', { status: 'failed', sticky: true });
  assert.equal(toasts(inDialog).length, 3);
  workbench.hide();
  assert.deepEqual(toasts(region).map(text), ['Storage is almost full.', 'History cleared.', 'Could not clear history.']);
  assert.deepEqual(toasts(inDialog), []);
});

test('a region that receives moved toasts applies the usual limit', () => {
  const runtime = settingsRuntime();
  const { region, show, toasts, text, callbacks } = runtime;
  assert.equal(typeof callbacks.settingsPanel.callbacks.onToastsMoved, 'function');
  show('Kept', { status: 'failed', sticky: true });
  show('Moved one', { status: 'info' });
  show('Moved two', { status: 'info' });
  // Park these three elsewhere, let the region fill again, then hand them back.
  const elsewhere = runtime.document.createElement('div');
  elsewhere.append(...toasts(region));
  show('Older one', { status: 'info' });
  show('Older two', { status: 'info' });
  region.append(...toasts(elsewhere));
  assert.equal(toasts(region).length, 5);
  callbacks.settingsPanel.callbacks.onToastsMoved(region);
  // The sticky toast stays; the oldest transient ones go.
  assert.deepEqual(toasts(region).map(text), ['Kept', 'Moved one', 'Moved two']);
});

function trackedChangeRuntime() {
  return createRuntime(({ callbacks, withInert }) => ({
    FailureReasons,
    ApplyResultFormatters: loadApplyResultFormatters(),
    RunTimelineView: { create(options) { callbacks.timeline = options; return withInert({}); } },
    RunReviewController: { create(options) {
      return withInert({ isReviewedInOverleaf: () => { options.getTrackedChangeCaptureController(); return false; } });
    } },
    TrackedChangeCaptureController: { create(options) { callbacks.trackedChanges = options; return withInert({}); } }
  }));
}

test('an unavailable tracked-change confirmation is a localized warning, not a neutral note', () => {
  const runtime = trackedChangeRuntime();
  const { callbacks, toasts, text } = runtime;
  callbacks.timeline.isRunReviewedInOverleaf({ id: 'run' });
  assert.equal(typeof callbacks.trackedChanges?.onError, 'function');
  const error = Object.assign(new Error('snapshot rpc failed: ZIP 503 at /project/abc/download/zip'), { code: 'project_snapshot_unavailable' });
  callbacks.trackedChanges.onError(error);
  const [toast] = toasts();
  assert.equal(toast.dataset.status, 'warning');
  const catalog = FailureReasons.formatFailureReasonForDisplay({ code: error.code, userMessage: error.message }, 'en',
    key => { const value = I18n.t('en', key); return value !== key ? value : undefined; }).message;
  assert.ok(catalog && !catalog.includes('ZIP 503'));
  assert.equal(text(toast), `Tracked-change confirmation unavailable: ${catalog}`);
  // Any other detail keeps its own words.
  callbacks.trackedChanges.onError(new Error('Editor not ready.'));
  assert.equal(text(toasts().at(-1)), 'Tracked-change confirmation unavailable: Editor not ready.');
  assert.equal(toasts().at(-1).dataset.status, 'warning');
});

test('Retry sync, the OT mirror and attachment restore report failures as failures, in the panel language', () => {
  // Retry sync: a localized reason with a failed status and its own key, never the raw error alone.
  assert.doesNotMatch(runtimeSource, /showPluginToast\(error\.message \|\| String\(error\)\)/);
  assert.match(runtimeSource, /describeFailureForToast\(error, tx\('Sync failed\. Try again\.', '同步失败，请重试。'\)\)/);
  assert.match(runtimeSource, /status: cancelled \? 'info' : 'failed', key: `retry-sync:\$\{runId\}`/);
  // The OT warm mirror: the reason is localized and the toast is a warning.
  assert.match(runtimeSource, /const detail = describeFailureForToast\(error, tx\('Unknown error\.', '未知错误。'\)\);\s*appendPlainLog\(tx\(`Failed to sync OT warm mirror: \$\{detail\}`, `同步 OT 预热镜像失败：\$\{detail\}`\), 'warning'\);/);
  // Saved attachments that cannot be restored need action before sending: a warning.
  assert.match(runtimeSource, /appendPlainLog\(tx\('Saved attachments could not be restored\. Reattach the files before sending\.',\s*'已保存的附件无法恢复，请在发送前重新添加文件。'\), 'warning'\)/);
});

test('history jumps no longer claim sessions are kept to the last 20', () => {
  assert.doesNotMatch(runtimeSource, /history keeps the last 20/);
  assert.doesNotMatch(runtimeSource, /历史仅保留最近 20 个会话/);
  assert.match(runtimeSource, /tx\('That session is no longer stored\. It may have been deleted\.', '该会话已不在存储中，可能已被删除。'\), \{ status: 'warning' \}/);
});

test('the diagnostics export offers "Report an issue" as the toast action and the panel renders it', async () => {
  const runtime = createRuntime();
  const opened = [], notices = [];
  const exporter = DiagnosticsExport.create({
    AuditRecords, window: { setTimeout() {}, open: (...args) => opened.push(args) }, document: runtime.document,
    Blob: class { constructor(parts) { this.parts = parts; } },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    getState: () => ({ sessions: [], runs: [] }), getCurrentRunView: () => null, findRunRecord: () => null,
    getAccountScopeId: () => 'account', getCurrentProjectId: () => 'project', getHistoryScope: () => null,
    getMirrorFreshness: async () => ({}), sendBackgroundNative: async () => ({ ok: false }),
    getExtensionCompatibilityMetadata: () => ({}), getModelDiscovery: () => ({}), getGovernanceRulesForCurrentProject: () => ({}),
    tr: (key, params) => I18n.t('en', key, params),
    showPluginToast: (message, options) => { notices.push({ message, options }); runtime.show(message, options); }
  });
  await exporter.exportDiagnosticsBundle();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].options.action.label, I18n.t('en', 'diagnosticsReportIssue'));
  const [toast] = runtime.toasts();
  assert.equal(toast.querySelector('[data-diagnostics-report-issue]'), null, 'no link is appended to the toast DOM');
  const action = toast.querySelector('.codex-toast-action');
  assert.equal(action.textContent, I18n.t('en', 'diagnosticsReportIssue'));
  action.click();
  assert.deepEqual(opened, [['https://github.com/Ghqqqq/codex-overleaf-link/issues', '_blank', 'noopener,noreferrer']]);
});
