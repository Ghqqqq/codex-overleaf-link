(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../shared/pathRedaction'));
  else root.CodexOverleafModuleRegistry.define('DiagnosticsExport', ['PathRedaction'], factory);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (PathRedaction) {
  'use strict';

  function create(deps = {}) {
    const { root, window, document, Blob, URL, TextEncoder, AuditRecords, StorageDb, CodexOverleafCompatibility, getState, getCurrentRunView, getCurrentProjectId, findRunRecord, getMirrorFreshness, getExtensionCompatibilityMetadata, getModelDiscovery, getGovernanceRulesForCurrentProject, sendBackgroundNative, fallbackNativeCompatibility, isNativeCompatibilityCompatible, getNativeCompatibilityClassification, callPageBridge, showPluginToast, tr, RUN_SNAPSHOT_ZIP_TIMEOUT_MS } = deps;
    const pathRedaction = deps.PathRedaction || PathRedaction;
    const ISSUE_URL = 'https://github.com/Ghqqqq/codex-overleaf-link/issues';

  function exposeSmokeHelper() {
    const helper = Object.freeze({
      probeNative: smokeProbeNative,
      probeProject: smokeProbeProject,
      getProjectSnapshotMetrics: smokeProbeProject
    });
    try {
      Object.defineProperty(root, 'CodexOverleafSmoke', {
        configurable: true,
        enumerable: false,
        value: helper
      });
    } catch (_error) {
      root.CodexOverleafSmoke = helper;
    }
  }

  async function smokeProbeNative() {
    try {
      const params = CodexOverleafCompatibility?.buildBridgePingParams
        ? CodexOverleafCompatibility.buildBridgePingParams(getExtensionCompatibilityMetadata())
        : {};
      const response = await sendBackgroundNative({ method: 'bridge.ping', params });
      const compatibility = CodexOverleafCompatibility?.evaluateNativeCompatibility
        ? CodexOverleafCompatibility.evaluateNativeCompatibility(response, getExtensionCompatibilityMetadata())
        : fallbackNativeCompatibility(response);
      return {
        supported: true,
        ok: response?.ok === true && isNativeCompatibilityCompatible(compatibility),
        status: compatibility?.status || (response?.ok ? 'ok' : 'native_missing'),
        classification: getNativeCompatibilityClassification(compatibility),
        errorCode: response?.error?.code || compatibility?.status || '',
        nativeCompatibility: summarizeSmokeNativeCompatibility(compatibility, response)
      };
    } catch (_error) {
      return {
        supported: true,
        ok: false,
        status: 'native_probe_failed',
        errorCode: 'native_probe_failed'
      };
    }
  }

  async function smokeProbeProject(options = {}) {
    try {
      const project = await callPageBridge('getProjectSnapshot', {
        force: Boolean(options.force),
        preferLightweight: true,
        allowZipFallback: true,
        allowEditorNavigation: false,
        requireFullProject: false,
        includeBinaryFiles: true,
        includeContent: false,
        zipTimeoutMs: RUN_SNAPSHOT_ZIP_TIMEOUT_MS
      });
      const files = Array.isArray(project?.files) ? project.files : [];
      const skipped = Array.isArray(project?.capabilities?.skipped) ? project.capabilities.skipped : [];
      const bytes = summarizeSmokeProjectBytes(files);
      const ok = project?.ok !== false && files.length > 0;
      return {
        supported: true,
        ok,
        status: ok ? 'ok' : 'project_snapshot_unavailable',
        errorCode: ok ? '' : project?.code || 'project_snapshot_unavailable',
        counts: {
          files: files.length,
          skipped: skipped.length
        },
        bytes,
        method: project?.capabilities?.method || ''
      };
    } catch (_error) {
      return {
        supported: true,
        ok: false,
        status: 'project_probe_failed',
        errorCode: 'project_probe_failed',
        counts: {
          files: 0,
          skipped: 0
        },
        bytes: {
          text: 0,
          binary: 0
        }
      };
    }
  }

  function summarizeSmokeNativeCompatibility(compatibility = {}, response = {}) {
    const native = compatibility?.native || response?.result || {};
    return {
      status: compatibility?.status || (response?.ok ? 'ok' : 'native_missing'),
      classification: getNativeCompatibilityClassification(compatibility),
      nativeVersion: compatibility?.nativeVersion || native.version || '',
      version: compatibility?.version || native.version || '',
      minimumNativeVersion: compatibility?.minimumNativeVersion || compatibility?.minNativeVersion || '',
      protocolVersion: compatibility?.protocolVersion || native.protocolVersion || '',
      supportedProtocol: compatibility?.supportedProtocol || native.supportedProtocol || ''
    };
  }

  function summarizeSmokeProjectBytes(files = []) {
    return files.reduce((bytes, file) => {
      let size = Number(file?.size || file?.byteLength || 0);
      if ((!Number.isFinite(size) || size <= 0) && typeof file?.content === 'string') {
        size = new TextEncoder().encode(file.content).byteLength;
      }
      if (!Number.isFinite(size) || size <= 0) {
        return bytes;
      }
      if (file?.kind === 'binary') {
        bytes.binary += size;
      } else {
        bytes.text += size;
      }
      return bytes;
    }, {
      text: 0,
      binary: 0
    });
  }

  async function exportDiagnosticsBundle() {
    if (!AuditRecords?.buildDiagnosticBundle) {
      throw new Error('Audit diagnostics helper is unavailable');
    }
    const projectId = getCurrentProjectId();
    const accountScopeId = deps.getAccountScopeId?.() || '';
    if (!accountScopeId) throw new Error('Account identity is unavailable; reopen the project before exporting diagnostics.');
    const hasHistoryScope = typeof deps.getHistoryScope === 'function';
    const historyMatches = () => {
      const panelState = getState();
      const session = panelState.sessions?.find(item => item.id === panelState.activeSessionId);
      const hydrated = deps.getHistoryScope?.();
      return Boolean(projectId && (!panelState.accountScopeId || panelState.accountScopeId === accountScopeId)
        && (!session?.accountScopeId || session.accountScopeId === accountScopeId)
        && (!session?.projectId || session.projectId === projectId)
        && (hasHistoryScope ? hydrated?.projectId === projectId && hydrated.accountScopeId === accountScopeId
          : session?.accountScopeId === accountScopeId));
    };
    const historyReady = historyMatches();
    const [auditLogs, mirror, nativeDiagnostics] = await Promise.all([
      getRecentAuditLogsForCurrentProject({ projectId, accountScopeId }),
      getMirrorFreshness().catch(error => ({ status: 'unavailable', errorCode: formatDiagnosticErrorCode(error) })),
      getNativeDiagnosticsSummaryForBundle()
    ]);
    if (getCurrentProjectId() !== projectId) throw new Error('Project changed during diagnostics export; export again.');
    if (deps.getAccountScopeId?.() !== accountScopeId) throw new Error('Account changed during diagnostics export; export again.');
    const includeHistory = historyReady && historyMatches();
    const owned = record => record?.runProjectId === projectId && (!record.projectId || record.projectId === projectId)
      && (hasHistoryScope || record.runAccountScopeId || record.accountScopeId)
      && (!record.runAccountScopeId || record.runAccountScopeId === accountScopeId)
      && (!record.accountScopeId || record.accountScopeId === accountScopeId);
    const currentRunView = includeHistory && getCurrentRunView();
    const activeRecord = currentRunView && (!currentRunView.runAccountScopeId || currentRunView.runAccountScopeId === accountScopeId)
      && (!currentRunView.runProjectId || currentRunView.runProjectId === projectId)
      && findRunRecord(currentRunView.recordId, currentRunView.sessionId);
    const runs = includeHistory ? getState().runs || [] : [];
    const recentRuns = runs.filter(owned).reverse()
      .sort((left, right) => (Date.parse(right.startedAt) || 0) - (Date.parse(left.startedAt) || 0)).slice(0, 8);
    const active = owned(activeRecord) ? activeRecord : recentRuns[0];
    const bundle = redactDiagnosticStrings(AuditRecords.buildDiagnosticBundle({
      excludeContent: true,
      compatibility: {
        extension: getExtensionCompatibilityMetadata(),
        modelDiscovery: getModelDiscovery()
      },
      platform: nativeDiagnostics.platform,
      nativeEnvironment: nativeDiagnostics.nativeEnvironment,
      mirror: mirror ?? { status: 'unavailable' },
      auditLogs,
      run: active || {},
      recentRuns,
      governance: includeHistory ? getGovernanceRulesForCurrentProject() : {},
      projectId
    }));
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const fileName = `codex-overleaf-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    link.href = url;
    link.download = fileName;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    const omitted = !includeHistory || (!active && runs.length > 0);
    // Name the file and its place, state the redaction, and offer the next step.
    showPluginToast(tr(omitted ? 'diagnosticsExportWithoutHistory' : 'diagnosticsExportDone', { file: fileName }), {
      status: omitted ? 'warning' : 'success', sticky: true, key: 'diagnostics-export',
      title: tr('diagnosticsExportDoneTitle')
    });
    appendReportIssueLink(fileName);
  }

  // Toasts carry text only; the export notice gains its issue link in place.
  function appendReportIssueLink(fileName) {
    const region = document?.querySelector?.('#codex-overleaf-panel [data-toast-region]');
    const toast = Array.from(region?.children || []).reverse()
      .find(item => String(item?.textContent || '').includes(fileName));
    if (!toast || toast.querySelector?.('[data-diagnostics-report-issue]')) return;
    const issueLink = document.createElement('a');
    issueLink.className = 'codex-diagnostics-report-link';
    issueLink.dataset.diagnosticsReportIssue = 'true';
    issueLink.href = ISSUE_URL;
    issueLink.target = '_blank';
    issueLink.rel = 'noopener noreferrer';
    issueLink.textContent = tr('diagnosticsReportIssue');
    (toast.querySelector?.('.codex-toast-body') || toast).append(issueLink);
  }

  function redactDiagnosticString(value) {
    if (typeof value !== 'string' || !value) {
      return typeof value === 'string' ? value : '';
    }
    const localPathRedacted = pathRedaction?.redactLocalPaths
      ? pathRedaction.redactLocalPaths(value, '[REDACTED_LOCAL_PATH]')
      : value;
    return AuditRecords?.redactDiagnosticText
      ? AuditRecords.redactDiagnosticText(localPathRedacted)
      : localPathRedacted;
  }

  function formatDiagnosticErrorCode(error, fallback = '') {
    const code = typeof error?.code === 'string' ? error.code.trim() : '';
    if (code) {
      return redactDiagnosticString(code);
    }
    const message = typeof error?.message === 'string'
      ? error.message
      : (typeof error === 'string' ? error : '');
    const redacted = message ? redactDiagnosticString(message) : '';
    return redacted || fallback;
  }

  function redactDiagnosticStrings(value) {
    if (Array.isArray(value)) {
      return value.map(redactDiagnosticStrings);
    }
    if (typeof value === 'string') {
      return redactDiagnosticString(value);
    }
    if (!value || typeof value !== 'object') {
      return value;
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDiagnosticStrings(item)]));
  }

  async function getNativeDiagnosticsSummaryForBundle() {
    try {
      const params = CodexOverleafCompatibility?.buildBridgePingParams
        ? CodexOverleafCompatibility.buildBridgePingParams(getExtensionCompatibilityMetadata())
        : {};
      const response = await sendBackgroundNative({ method: 'bridge.ping', params });
      if (!response?.ok) {
        const rawCode = typeof response?.error?.code === 'string' ? response.error.code.trim() : '';
        const errorCode = rawCode ? redactDiagnosticString(rawCode) : 'native_unavailable';
        return {
          platform: { status: 'unavailable', errorCode },
          nativeEnvironment: { status: 'unavailable', errorCode }
        };
      }
      return {
        platform: {
          host: response.result?.host || '',
          platform: response.result?.platform || '',
          version: response.result?.version || '',
          protocolVersion: response.result?.protocolVersion || ''
        },
        nativeEnvironment: response.result?.environment || {}
      };
    } catch (error) {
      const errorCode = formatDiagnosticErrorCode(error, 'native_unavailable');
      return {
        platform: { status: 'unavailable', errorCode },
        nativeEnvironment: { status: 'unavailable', errorCode }
      };
    }
  }

  async function getRecentAuditLogsForCurrentProject(scope, limit = 12) {
    if (!StorageDb?.getAllByIndex) {
      return [];
    }
    const records = await StorageDb.getAllByIndex('auditLogs', 'projectId', scope.projectId);
    return (records || [])
      // Legacy unowned audits remain stored but cannot be assigned to whichever
      // account happens to export next, even when a session ID looks familiar.
      .filter(record => record?.projectId === scope.projectId && record.accountScopeId === scope.accountScopeId)
      .slice()
      .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')))
      .slice(0, limit);
  }

    return { exposeSmokeHelper, exportDiagnosticsBundle, smokeProbeNative, smokeProbeProject, summarizeSmokeProjectBytes };
  }

  return { create };
});
