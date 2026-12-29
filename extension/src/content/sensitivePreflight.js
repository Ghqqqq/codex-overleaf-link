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
  // A local scan that could not run is a check failure, not a finding.
  const SCAN_UNAVAILABLE_ID = 'mirror-sensitive-scan-unavailable';

  function create({
    SensitiveScan, normalizeGovernanceRules, isTextSnapshotFile, sendBackgroundNative,
    getCurrentProjectId, appendRunEvent, appendCompletionReport, showPluginConfirm, tr, tx
  }) {
    // Detector names reuse the blocked card's labels; unknown detectors stay generic.
    function detectorName(detectorId) {
      const key = /^[a-z]+(?:-[a-z]+)+$/.test(String(detectorId || ''))
        ? `sensitiveFinding_${detectorId.replace(/-/g, '_')}` : '';
      const label = key ? tr(key) : '';
      return label && label !== key ? label : tr('sensitiveFinding_mixed');
    }

    function sourceName(finding) {
      if (finding?.path) return finding.path;
      const source = finding?.source;
      if (source === 'quote') return tx('Quoted text', '引用内容');
      if (source === 'project-file' || source === 'mirror-file') return tx('Project file', '项目文件');
      if (source === 'local-mirror') return tx('Local workspace', '本地工作区');
      return tx('Your message', '你的消息');
    }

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
      // The returned list keeps scan failures for the audit record; only the
      // user-facing copy separates them from real findings.
      const detected = findings.filter(finding => finding?.detectorId !== SCAN_UNAVAILABLE_ID);
      const scanFailure = findings.find(finding => finding?.detectorId === SCAN_UNAVAILABLE_ID) || null;
      if (detected.length) {
        appendRunEvent({
          title: tx(
            `Sensitive content check found ${detected.length} item(s).`,
            `敏感内容检查发现 ${detected.length} 项。`
          ),
          status: 'failed',
          detail: detected.slice(0, 8).map(finding => ({
            [tr('detailFile')]: sourceName(finding),
            [tx('Type', '类型')]: detectorName(finding.detectorId),
            [tx('Preview', '预览')]: finding.preview || '[REDACTED]'
          }))
        });
      }
      if (scanFailure) {
        appendRunEvent({
          title: tx('The sensitive content check could not scan the local workspace.', '敏感内容检查无法扫描本地工作区。'),
          status: 'failed',
          detail: {
            [tr('detailReason')]: scanFailure.preview || tx('The local scan did not run.', '本地扫描没有运行。'),
            [tr('detailNext')]: tr('failureReason_sensitive_scan_unavailable_next')
          }
        });
      }
      if (normalizedRules.sensitiveConfirmAllowed === true) {
        const approved = await showPluginConfirm({
          title: detected.length ? tr('sensitiveConfirmTitle') : tr('runOutcomeCause_sensitive_scan_unavailable'),
          message: formatSensitiveConfirmMessage(detected, scanFailure),
          confirmLabel: guidance ? tx('Send guidance', '发送指导') : tr('sensitiveConfirmRun'),
          cancelLabel: tr('confirmDefaultCancel'),
          destructive: true,
          // Stop or a change of owner closes the dialog as a rejection.
          signal: options.signal,
          isCurrent: options.isCurrent
        });
        options.assertCurrent?.();
        return { blocked: !approved, findings, ...(scanFailure ? { scanFailed: true } : {}) };
      }
      // Blocking an extra message must not finish the task already in progress.
      if (guidance) return { blocked: true, findings, ...(scanFailure ? { scanFailed: true } : {}) };
      if (!detected.length) {
        // Nothing was found; the check itself failed, so a later send can retry it.
        appendCompletionReport({ conclusionKey: 'sensitive_scan_unavailable',
          conclusion: tx(
            'This run stopped before Codex received project context because the sensitive content check could not scan the local workspace.',
            '敏感内容检查无法扫描本地工作区，本轮已在向 Codex 发送项目上下文前停止。'
          ),
          status: 'blocked',
          unchangedReason: tx('The sensitive content check could not run before sending.', '发送前敏感内容检查未能运行。'),
          failure: { code: 'sensitive_scan_unavailable', stage: 'preflight', severity: 'blocked',
            retryable: true, changedDocument: false,
            userMessage: tr('failureReason_sensitive_scan_unavailable_user'),
            nextAction: tr('failureReason_sensitive_scan_unavailable_next'),
            evidence: { findingCount: 0 } },
          operations: [],
          applyResults: [],
          nextStep: tr('failureReason_sensitive_scan_unavailable_next')
        });
        return { blocked: true, findings, scanFailed: true };
      }
      const detectorIds = [...new Set(detected.map(finding => finding?.detectorId))];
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
            findingCount: detected.length
          } },
        operations: [],
        applyResults: [],
        nextStep: tr('failureReason_sensitive_content_blocked_next')
      });
      return { blocked: true, findings, ...(scanFailure ? { scanFailed: true } : {}) };
    }

    function formatSensitiveConfirmMessage(findings = [], scanFailure = null) {
      const visible = findings.slice(0, 8).map(finding =>
        `${sourceName(finding)}${tx(': ', '：')}${detectorName(finding.detectorId)} ${tx(`(${finding.preview || '[REDACTED]'})`, `（${finding.preview || '[REDACTED]'}）`)}`);
      return [
        findings.length ? tr('sensitiveConfirmMessage') : '',
        ...visible,
        findings.length > visible.length ? tx(`${findings.length - visible.length} more finding(s).`, `另有 ${findings.length - visible.length} 项。`) : '',
        scanFailure ? tx(
          'The local workspace could not be scanned, so it may contain sensitive content that was not checked. Continue only if this project context may be sent.',
          '本地工作区未能完成扫描，其中可能有未检查的敏感内容。只有在确认可以发送这些项目上下文时才继续。'
        ) : ''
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
          detectorId: SCAN_UNAVAILABLE_ID,
          source: 'local-mirror',
          preview: response?.error?.message || tx('Could not scan the local workspace.', '无法扫描本地工作区。')
        }];
      } catch (error) {
        return [{
          detectorId: SCAN_UNAVAILABLE_ID,
          source: 'local-mirror',
          preview: error?.message || tx('Could not scan the local workspace.', '无法扫描本地工作区。')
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
