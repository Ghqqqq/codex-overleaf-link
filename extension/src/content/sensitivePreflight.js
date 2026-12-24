(function initCodexOverleafSensitivePreflight(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CodexOverleafSensitivePreflight = factory();
  }
})(typeof window !== 'undefined' ? window : globalThis, function sensitivePreflightFactory() {
  'use strict';

  // Report evidence admits detector identities only, never matched text or previews.
  const REPORT_DETECTOR_IDS = new Set(['private-key', 'bearer-token', 'api-token', 'aws-access-key',
    'google-api-key', 'huggingface-token', 'gitlab-token', 'stripe-live-secret', 'jwt-token', 'secret-assignment']);

  function create({
    SensitiveScan, normalizeGovernanceRules, isTextSnapshotFile, sendBackgroundNative,
    getCurrentProjectId, appendRunEvent, appendCompletionReport, showPluginConfirm, tr, tx
  }) {
    async function runSensitivePreflight(options) {
      options = options || {};
      const { task, chatQuotes, project, rules, useExistingMirror = false, guidance = false } = options;
      const normalizedRules = normalizeGovernanceRules(rules);
      if (normalizedRules.sensitiveCheckEnabled === false) {
        return { blocked: false, findings: [] };
      }
      if (!SensitiveScan?.scanSensitiveInputs && !useExistingMirror) {
        return { blocked: false, findings: [] };
      }
      let findings = SensitiveScan?.scanSensitiveInputs
        ? SensitiveScan.scanSensitiveInputs({
          task,
          chatQuotes,
          files: guidance ? [] : (project?.files || []).filter(isTextSnapshotFile)
        })
        : [];
      if (useExistingMirror && !guidance) {
        findings = dedupeSensitiveFindings([
          ...findings,
          ...await scanNativeMirrorSensitiveFindings()
        ]);
      }
      if (!findings.length) {
        return { blocked: false, findings: [] };
      }
      // The scan can outlive a stopped run; its findings must not reach the
      // run view or confirm dialog of a later run.
      options.assertCurrent?.();
      appendRunEvent({
        title: tx(
          `Sensitive content check found ${findings.length} item(s).`,
          `敏感内容检查发现 ${findings.length} 项。`
        ),
        status: 'failed',
        detail: findings.slice(0, 8).map(finding => ({
          [tr('detailFile')]: finding.path || finding.source || 'task',
          [tr('detailReason')]: finding.detectorId,
          [tx('Preview', '预览')]: finding.preview || '[REDACTED]'
        }))
      });
      if (normalizedRules.sensitiveConfirmAllowed === true) {
        const approved = await showPluginConfirm({
          title: tr('sensitiveConfirmTitle'),
          message: formatSensitiveConfirmMessage(findings),
          confirmLabel: guidance ? tx('Send guidance', '发送指导') : tr('sensitiveConfirmRun'),
          cancelLabel: tr('confirmDefaultCancel'),
          destructive: true,
          // Stop or a change of owner closes the dialog as a rejection.
          signal: options.signal,
          isCurrent: options.isCurrent
        });
        options.assertCurrent?.();
        return { blocked: !approved, findings };
      }
      // Blocking an extra message must not finish the task already in progress.
      if (guidance) return { blocked: true, findings };
      const detectorIds = [...new Set(findings.map(finding => finding?.detectorId))];
      appendCompletionReport({ conclusionKey: 'sensitive_blocked',
        conclusion: tx(
          'This run was blocked before Codex received project context because sensitive content was detected.',
          '检测到敏感内容，本轮已在向 Codex 发送项目上下文前阻止。'
        ),
        status: 'blocked',
        unchangedReason: tx('Sensitive content was found before sending.', '发送前发现了敏感内容。'),
        failure: { code: 'sensitive_content_blocked', stage: 'preflight', severity: 'blocked',
          retryable: false, changedDocument: false,
          evidence: {
            // An unknown type makes the cause generic, even alongside one known type.
            detectorIds: detectorIds.every(id => REPORT_DETECTOR_IDS.has(id)) ? detectorIds.slice(0, 5) : [],
            findingCount: findings.length
          } },
        operations: [],
        applyResults: [],
        nextStep: tx(
          'Remove the sensitive content, narrow @context, or enable explicit sensitive confirmation in Project Settings.',
          '请移除敏感内容、缩小 @context，或在项目设置里允许敏感内容显式确认。'
        )
      });
      return { blocked: true, findings };
    }

    function formatSensitiveConfirmMessage(findings = []) {
      const visible = findings.slice(0, 8).map(finding => {
        const path = finding.path || finding.source || 'task';
        return `${path}: ${finding.detectorId || 'sensitive'} (${finding.preview || '[REDACTED]'})`;
      });
      return [
        tr('sensitiveConfirmMessage'),
        '',
        ...visible,
        findings.length > visible.length ? tx(`${findings.length - visible.length} more finding(s).`, `另有 ${findings.length - visible.length} 项。`) : ''
      ].filter(Boolean).join('\n');
    }

    async function scanNativeMirrorSensitiveFindings() {
      try {
        const response = await sendBackgroundNative({
          method: 'mirror.scanSensitive',
          params: { projectId: getCurrentProjectId() }
        });
        if (response?.ok) {
          return Array.isArray(response.result?.findings) ? response.result.findings : [];
        }
        return [{
          detectorId: 'mirror-sensitive-scan-unavailable',
          source: 'local-mirror',
          preview: response?.error?.message || 'Could not scan the local mirror before Codex runs.'
        }];
      } catch (error) {
        return [{
          detectorId: 'mirror-sensitive-scan-unavailable',
          source: 'local-mirror',
          preview: error?.message || 'Could not scan the local mirror before Codex runs.'
        }];
      }
    }

    function dedupeSensitiveFindings(findings = []) {
      const seen = new Set();
      const deduped = [];
      for (const finding of findings || []) {
        const key = [
          finding?.detectorId || '',
          finding?.source || '',
          finding?.path || '',
          finding?.preview || ''
        ].join('\u0000');
        if (seen.has(key) && finding?.source !== 'quote') {
          continue;
        }
        seen.add(key);
        deduped.push(finding);
      }
      return deduped;
    }

    return { run: runSensitivePreflight };
  }

  return { create };
});
