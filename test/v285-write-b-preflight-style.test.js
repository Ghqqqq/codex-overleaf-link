'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Preflight = require('../extension/src/content/sensitivePreflight');
const Completion = require('../extension/src/content/runCompletionMeta');
const Transcript = require('../extension/src/shared/agentTranscript');
const Settlement = require('../extension/src/shared/writebackSettlement');
const Session = require('../extension/src/shared/sessionState');
const Storage = require('../extension/src/shared/storageDb');
const I18n = require('../extension/src/shared/i18n');

function preflightFixture(locale, { findings = [], mirror } = {}) {
  const events = [], confirms = [], reports = [];
  const preflight = Preflight.create({
    SensitiveScan: { scanSensitiveInputs: () => findings }, normalizeGovernanceRules: rules => rules,
    isTextSnapshotFile: () => true, getCurrentProjectId: () => 'project',
    sendBackgroundNative: mirror || (async () => ({ ok: true, result: { findings: [] } })),
    appendRunEvent: event => events.push(event), appendCompletionReport: report => reports.push(report),
    showPluginConfirm: async options => { confirms.push(options); return false; },
    tx: (en, zh) => locale === 'zh' ? zh : en, tr: key => I18n.t(locale, key)
  });
  return { preflight, events, confirms, reports };
}
function roundtrip(run) {
  const state = Session.normalizePanelState({ activeSessionId: 's', sessions: [{ id: 's', projectId: 'p', runs: [run] }] });
  const row = Storage.buildSessionRecord(Session.prepareStateForStorage(state).sessions[0], { preserveRunActionPayload: true });
  return Session.normalizePanelState({ activeSessionId: 's', sessions: [JSON.parse(JSON.stringify(row))] }).sessions[0].runs[0];
}
function reportRun(input, locale, fields = {}) {
  const report = Transcript.buildHumanCompletionReport({ includeWriteResult: true, undoCount: 0, ...input, locale });
  return { id: 'run', mode: 'auto', status: report.status, ...fields, events: [{ kind: 'report', title: report.title,
    status: report.status, detail: report.text, detailStructured: report.structured, failure: input.failure }] };
}

test('sensitive findings name the detector and source in plain words', async () => {
  const findings = [
    { detectorId: 'api-token', source: 'task', preview: 'key [REDACTED]' },
    { detectorId: 'aws-access-key', source: 'project-file', path: 'secrets.tex', preview: '[REDACTED]' },
    { detectorId: 'unknown-detector', source: 'quote', preview: '[REDACTED]' }
  ];
  for (const locale of ['en', 'zh']) {
    for (const sensitiveConfirmAllowed of [false, true]) {
      const { preflight, events, confirms } = preflightFixture(locale, { findings });
      const result = await preflight.run({ task: 'fixture', project: { files: [] }, rules: { sensitiveConfirmAllowed } });
      assert.equal(result.blocked, true);
      const [event] = events;
      const rows = event.detail.map(row => Object.values(row));
      assert.deepEqual(rows.map(row => row[0]), locale === 'zh'
        ? ['你的消息', 'secrets.tex', '引用内容'] : ['Your message', 'secrets.tex', 'Quoted text']);
      assert.deepEqual(rows.map(row => row[1]), ['sensitiveFinding_api_token', 'sensitiveFinding_aws_access_key', 'sensitiveFinding_mixed']
        .map(key => I18n.t(locale, key)));
      const shown = JSON.stringify(event.detail) + (confirms[0]?.message || '');
      assert.doesNotMatch(shown, /api-token|aws-access-key|unknown-detector|"task"|project-file/);
      if (sensitiveConfirmAllowed) {
        assert.equal(confirms[0].title, I18n.t(locale, 'sensitiveConfirmTitle'));
        assert.ok(confirms[0].message.includes(I18n.t(locale, 'sensitiveFinding_api_token')));
      }
    }
  }
});

test('a failed local scan is a retryable check failure, not a sensitive finding', async () => {
  const unavailable = [async () => ({ ok: false, error: { message: 'mirror unavailable' } }),
    async () => { throw new Error('native gone'); }];
  for (const locale of ['en', 'zh']) {
    for (const mirror of unavailable) {
      const { preflight, events, reports } = preflightFixture(locale, { mirror });
      const result = await preflight.run({ task: 'fixture', project: { files: [] }, rules: {}, useExistingMirror: true });
      assert.equal(result.blocked, true);
      assert.equal(result.scanFailed, true);
      // The audit still records which check failed.
      assert.deepEqual(result.findings.map(finding => finding.detectorId), ['mirror-sensitive-scan-unavailable']);
      assert.equal(events.length, 1);
      assert.doesNotMatch(events[0].title, /found|发现/);
      assert.doesNotMatch(JSON.stringify(events[0]), /mirror-sensitive-scan-unavailable|local-mirror/);
      const [input] = reports;
      assert.equal(input.conclusionKey, 'sensitive_scan_unavailable');
      assert.equal(input.failure.code, 'sensitive_scan_unavailable');
      assert.equal(input.failure.retryable, true);
      assert.equal(input.nextStep, I18n.t(locale, 'failureReason_sensitive_scan_unavailable_next'));
      const live = reportRun(input, locale);
      for (const run of [live, roundtrip(live)]) {
        for (const to of ['en', 'zh']) {
          const outcome = Completion.projectFinishedRun(run, to, { projectRunSettlement: Settlement.projectRunSettlement });
          assert.equal(outcome.kind, 'didnt-finish');
          assert.equal(outcome.title, I18n.t(to, 'runOutcomeCause_sensitive_scan_unavailable'));
          assert.equal(outcome.nextStep, I18n.t(to, 'failureReason_sensitive_scan_unavailable_next'));
          assert.doesNotMatch(outcome.title, /Possible|疑似/);
        }
      }
    }
    // With confirmation allowed, the dialog names the failed check, not a finding.
    const { preflight, confirms } = preflightFixture(locale, { mirror: unavailable[0] });
    await preflight.run({ task: 'fixture', project: { files: [] }, rules: { sensitiveConfirmAllowed: true }, useExistingMirror: true });
    assert.equal(confirms[0].title, I18n.t(locale, 'runOutcomeCause_sensitive_scan_unavailable'));
    assert.doesNotMatch(confirms[0].message, /mirror-sensitive-scan-unavailable|local-mirror/);
    assert.ok(!confirms[0].message.includes(I18n.t(locale, 'sensitiveConfirmMessage')));
  }
  // A real finding next to a failed scan still blocks as a finding.
  const { preflight, reports } = preflightFixture('en', { findings: [{ detectorId: 'api-token', source: 'task' }], mirror: unavailable[0] });
  await preflight.run({ task: 'fixture', project: { files: [] }, rules: {}, useExistingMirror: true });
  assert.equal(reports[0].failure.code, 'sensitive_content_blocked');
  assert.deepEqual(reports[0].failure.evidence, { detectorIds: ['api-token'], findingCount: 1 });
});

test('the blocked Next step points to the exact setting', () => {
  for (const locale of ['en', 'zh']) {
    const next = I18n.t(locale, 'failureReason_sensitive_content_blocked_next');
    assert.ok(next.includes(I18n.t(locale, 'sensitiveConfirmAllowed')));
    assert.ok(next.includes(I18n.t(locale, 'settingsWorkbenchProtection')));
  }
});

test('the run details name the writing style only when one applied', () => {
  const snapshot = { accountScopeId: 'account', projectId: 'project', version: '0123abcd-0123-4abc-8def-0123456789ab',
    bundleHash: 'a'.repeat(64), label: 'Contrast-led explanatory prose' };
  for (const locale of ['en', 'zh']) {
    const tx = (en, zh) => locale === 'zh' ? zh : en;
    for (const writingStyle of [snapshot, null]) {
      const live = reportRun({ conclusion: 'Done.' }, locale, { executionSnapshot: { mode: 'auto', writingStyle } });
      for (const run of [live, roundtrip(live)]) {
        const rows = Completion.projectCompletionMeta(run.events[0].detailStructured.meta, run, {
          tx, getLocale: () => locale, isTrackedChangeLifecycleRun: () => false, projectRunSettlement: Settlement.projectRunSettlement });
        const row = rows.find(item => item.key === 'writingStyle');
        if (!writingStyle) {
          assert.equal(row, undefined);
          continue;
        }
        assert.deepEqual(row, { key: 'writingStyle', label: tx('Writing style', '写作风格'), value: snapshot.label });
      }
    }
  }
});

test('interrupted runs use the review colour through one effective rule', () => {
  const css = fs.readFileSync(path.join(__dirname, '../extension/styles/panel.css'), 'utf8');
  const rules = css.match(/[^{}]*\[data-status="interrupted"\] \.run-status[^{]*\{[^}]*\}/g) || [];
  assert.equal(rules.length, 1);
  assert.match(rules[0], /color: var\(--tl-review\) !important;/);
});
