(function initCodexOverleafRunController(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shared/projectFiles'));
  } else {
    root.CodexOverleafRunController = factory(root.CodexOverleafProjectFiles);
  }
})(typeof window !== 'undefined' ? window : globalThis, function runControllerFactory(ProjectFiles) {
  'use strict';

  const DEFAULT_EXPECTED_MIRROR_FRESHNESS_MS = 5 * 60 * 1000;

  function captureSessionContext(state = {}) {
    // This is the prompt projection, not the mutable visible-session alias.
    const session = state.session;
    return session ? JSON.parse(JSON.stringify(session)) : null;
  }

  function isSubmittedComposerUnchanged(submitted, current) {
    return ['task', 'attachments', 'skillInvocation', 'selectionContext'].every(key =>
      JSON.stringify(submitted[key] ?? null) === JSON.stringify(current[key] ?? null))
      && JSON.stringify(submitted.chatQuotes ?? []) === JSON.stringify(current.chatQuotes ?? []);
  }

  async function readProjectSnapshot({ projectId, focusFiles = [], ordinaryRead = false, zipTimeoutMs, callPageBridge, sanitizeProject }) {
    const read = async params => sanitizeProject(await callPageBridge('getProjectSnapshot', {
      projectId,
      force: true,
      maxAgeMs: 0,
      preferLightweight: true,
      allowEditorNavigation: false,
      requireFullProject: true,
      focusFiles,
      ...params
    }), projectId);
    // Only a literal, explicitly scoped text task may take the partial-snapshot path.
    // Keep the original native partial sync, document checks and writeback scope.
    if (ordinaryRead && focusFiles.length && focusFiles.every(path =>
      ProjectFiles.normalizeSafeProjectPath(path) === path && ProjectFiles.isTextProjectPath(path))) {
      const partial = await read({ requireFullProject: false, allowZipFallback: false,
        includeBinaryFiles: false, restrictToRequestedPathsOnly: true, focusedTextRead: true });
      if (partial?.id != null && partial.id !== projectId) return partial;
      const caps = partial?.capabilities;
      if (partial?.id === projectId && partial.ok !== false && caps?.fullProjectSnapshot === false &&
          caps.pathIdentityComplete !== false && !caps.diagnostics?.enumerationTruncated &&
          !caps.skipped?.length && Array.isArray(partial.files) &&
          focusFiles.every(path => partial.files.some(file => file.path === path &&
            (file.source === 'active-editor' || file.source === 'overleaf-doc-fetch') &&
            ProjectFiles.isUsableProjectFileContent(file.content)))) {
        const files = partial.files.filter(file => focusFiles.includes(file.path));
        return { ...partial, files, activePath: focusFiles.includes(partial.activePath) ? partial.activePath : '',
          capabilities: { ...caps, fullProjectSnapshot: false, contentComplete: false } };
      }
    }
    const project = await read({ allowZipFallback: true, includeBinaryFiles: true, zipOnly: true, zipTimeoutMs, interactiveZip: ordinaryRead });
    if ((project?.id != null && project.id !== projectId) || project?.capabilities?.fullProjectSnapshot
      || project?.capabilities?.pathIdentityComplete === false) {
      return project;
    }

    const pageProject = await read({ allowZipFallback: false, includeBinaryFiles: false });
    if (pageProject?.id !== projectId) return pageProject;
    // Keep the latest Page reads for focused/overlay admission, without promoting
    // their coverage or restoring an earlier editor capture rejected by this read.
    return {
      ...pageProject,
      capabilities: {
        ...pageProject.capabilities,
        fullProjectSnapshot: false,
        contentComplete: false,
        skipped: [...(project?.capabilities?.skipped || []), ...(pageProject.capabilities?.skipped || [])],
        diagnostics: { ...project?.capabilities?.diagnostics, ...pageProject.capabilities?.diagnostics }
      }
    };
  }

  function buildCodexRunParams({
    currentProjectId,
    state = {},
    locale = state.locale,
    task,
    project,
    useExistingMirror,
    fileOverlays,
    focusFiles,
    otWarmStart,
    codexThreadId,
    customInstructions,
    skillLoadingSettings,
    enabledCodexOverleafSkillIds,
    enabledCodexLocalSkillIds,
    attachments,
    skillInvocation,
    compileLogContext,
    submittedMode,
    restrictToFocusFiles
  } = {}) {
    const normalizedCustomInstructions = String(customInstructions || '').trim();
    const normalizedAttachments = normalizeComposerAttachments(attachments);
    const normalizedSkillInvocation = normalizeSkillInvocation(skillInvocation);
    const normalizedEnabledSkillIds = Array.isArray(enabledCodexOverleafSkillIds)
      ? enabledCodexOverleafSkillIds.filter(id => typeof id === 'string' && id.trim())
      : undefined;
    const params = {
      projectId: currentProjectId,
      mode: submittedMode || state.mode,
      task,
      project: useExistingMirror ? undefined : project,
      useExistingMirror: useExistingMirror || undefined,
      fileOverlays: useExistingMirror ? fileOverlays : undefined,
      expectedMirrorFreshness: useExistingMirror ? DEFAULT_EXPECTED_MIRROR_FRESHNESS_MS : undefined,
      otWarmStart: useExistingMirror && otWarmStart ? true : undefined,
      warmStartStrategy: useExistingMirror && otWarmStart ? 'ot-warm-mirror' : undefined,
      focusFiles,
      focusFilesAreLiteral: true,
      restrictToFocusFiles: restrictToFocusFiles || undefined,
      model: state.model,
      reasoningEffort: state.reasoningEffort,
      speedTier: state.speedTier,
      locale: locale === 'zh' ? 'zh' : 'en',
      session: state.session,
      threadId: codexThreadId || undefined,
      customInstructions: normalizedCustomInstructions || undefined,
      loadCodexLocalSkills: skillLoadingSettings?.loadCodexLocalSkills !== false,
      loadCodexOverleafSkills: skillLoadingSettings?.loadCodexOverleafSkills !== false,
      enabledCodexOverleafSkillIds: normalizedEnabledSkillIds,
      enabledCodexLocalSkillIds: Array.isArray(enabledCodexLocalSkillIds)
        ? [...new Set(enabledCodexLocalSkillIds.filter(id => typeof id === 'string' && isSafeSkillId(id)))]
        : undefined,
      skillInvocation: normalizedSkillInvocation || undefined,
      attachments: normalizedAttachments.length ? normalizedAttachments : undefined
    };

    if (compileLogContext?.available) {
      params.compileLog = compileLogContext.log;
      params.compileErrors = compileLogContext.errors || [];
      params.compileWarnings = compileLogContext.warnings || [];
      params.compileLogFresh = compileLogContext.fresh;
      params.compileLogCompiledAt = compileLogContext.compiledAt;
    }

    return params;
  }

  function buildSessionHistoryResult({ assistantMessage = '', syncOutcome = {}, syncChanges = [], locale = 'en' } = {}) {
    const parts = [];
    const finalAnswer = truncateSessionHistoryText(assistantMessage, 1600);
    if (finalAnswer) {
      parts.push(finalAnswer);
    }

    const changedFiles = Array.from(new Set((syncChanges || [])
      .map(change => change?.path)
      .filter(Boolean)));
    if (changedFiles.length) {
      const visibleFiles = changedFiles.slice(0, 8).join(', ');
      parts.push(locale === 'en'
        ? `Files changed: ${visibleFiles}${changedFiles.length > 8 ? ' and more' : ''}`
        : `涉及文件：${visibleFiles}${changedFiles.length > 8 ? ' 等' : ''}`);
    }

    if (!parts.length) {
      return truncateSessionHistoryText(syncOutcome.summaryLine || 'completed', 1600);
    }
    return truncateSessionHistoryText(parts.join('\n'), 2000);
  }

  function truncateSessionHistoryText(value, maxLength) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length <= maxLength) {
      return text;
    }
    return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
  }

  function canUseFocusedPartialSnapshot({
    project = {},
    snapshotWarnings = {},
    focusFiles = [],
    focusFilesAreLiteral = false,
    isUsableProjectFileContent = defaultIsUsableProjectFileContent
  } = {}) {
    const blocking = Array.isArray(snapshotWarnings.blocking) ? snapshotWarnings.blocking : [];
    if (!blocking.length || !blocking.some(isFullSnapshotWarning)) {
      return false;
    }
    const normalizedFocusFiles = normalizeFocusFiles(focusFiles, focusFilesAreLiteral === true);
    if (!normalizedFocusFiles.length) {
      return false;
    }
    if (project?.capabilities?.fullProjectSnapshot !== false) {
      return false;
    }

    const textFilesByPath = new Map((project.files || [])
      .filter(file => file && typeof file.path === 'string' && typeof file.content === 'string')
      .map(file => [normalizeFocusPath(file.path, true), file]));

    return normalizedFocusFiles.every(filePath => {
      const file = textFilesByPath.get(filePath);
      return file && isUsableProjectFileContent(file.content);
    });
  }

  function shouldRestrictWritebackToFocus({ focusFiles = [], focusedPartialSnapshot = false, otWarmStart = false } = {}) {
    return normalizeFocusFiles(focusFiles).length > 0 && (focusedPartialSnapshot === true || otWarmStart === true);
  }

  function isFullSnapshotWarning(warning) {
    return /Full project snapshot was not captured/i.test(String(warning || ''));
  }

  function normalizeFocusFiles(value, literal = false) {
    const seen = new Set();
    const files = [];
    for (const item of Array.isArray(value) ? value : []) {
      const filePath = normalizeFocusPath(item, literal);
      if (!filePath || seen.has(filePath)) {
        continue;
      }
      seen.add(filePath);
      files.push(filePath);
    }
    return files;
  }

  function normalizeFocusPath(value, literal = false) {
    if (literal) return ProjectFiles.normalizeSafeProjectPath(value);
    return String(value || '')
      .replace(/^@file:/i, '')
      .replace(/\\/g, '/')
      .trim()
      .replace(/^\/+/, '');
  }

  function normalizeComposerAttachments(value) {
    const result = [];
    for (const item of Array.isArray(value) ? value : []) {
      const name = normalizeAttachmentName(item?.name);
      const contentBase64 = normalizeAttachmentBase64(item?.contentBase64);
      if (!name || !contentBase64) {
        continue;
      }
      const size = Number(item?.size);
      result.push({
        name,
        mimeType: String(item?.mimeType || '').trim().slice(0, 120),
        size: Number.isFinite(size) && size >= 0 ? size : estimateBase64Size(contentBase64),
        contentBase64
      });
      if (result.length >= 8) {
        break;
      }
    }
    return result;
  }

  function normalizeSkillInvocation(value) {
    const id = String(value?.id || '').trim();
    if (!isSafeSkillId(id)) {
      return null;
    }
    const installer = id === 'skill-installer' && (value?.scope == null || value.scope === 'builtin');
    const fallbackTitle = installer ? 'Skill Installer' : id;
    const title = String(value?.title || fallbackTitle).trim().slice(0, 80) || fallbackTitle;
    if (installer) {
      return { id, title };
    }
    if (!['codex-overleaf', 'codex-local'].includes(value?.scope)) {
      return null;
    }
    return { id, title, scope: value.scope };
  }

  function isSafeSkillId(id) {
    return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(String(id || ''))
      && !String(id || '').includes('..')
      && !['__proto__', 'prototype', 'constructor'].includes(id);
  }

  function normalizeAttachmentName(value) {
    return String(value || '')
      .replace(/\0/g, '')
      .replace(/\\/g, '/')
      .split('/')
      .filter(Boolean)
      .pop()
      ?.trim()
      .slice(0, 180) || '';
  }

  function normalizeAttachmentBase64(value) {
    const clean = String(value || '').replace(/\s+/g, '');
    if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
      return '';
    }
    return clean;
  }

  function estimateBase64Size(value) {
    const clean = String(value || '').replace(/\s+/g, '');
    const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor(clean.length * 3 / 4) - padding);
  }

  function defaultIsUsableProjectFileContent(content) {
    return String(content || '').trim().length > 0;
  }

  function isRetryReplacementEligible(run = {}, projection = {}) {
    if (run.retryWriteback || run.saveCheck) return false;
    if (!run.id || run.forkSnapshot === true
      || !['failed', 'interrupted', 'cancelled', 'rejected'].includes(run.status)) return false;
    if (run.trackedChangeStatus || run.undoStatus) return false;
    if (['undoOperations', 'undoTrackedChanges', 'undoExpectedFiles', 'undoBaseFiles', 'appliedOperations']
      .some(field => Array.isArray(run[field]) && run[field].length)) return false;
    if (projection.canAccept || projection.canUndo || projection.changedDocument === true) return false;
    if (projection.failureTerminalState === 'needs_review' || projection.terminalState === 'needs_review') return false;
    return projection.changedDocument === false || run.mode === 'ask' || hasZeroWriteReport(run.events);
  }

  function hasZeroWriteReport(events = []) {
    return (Array.isArray(events) ? events : []).some(event => {
      const rows = Array.isArray(event?.detailStructured?.meta) ? event.detailStructured.meta : [];
      return rows.some(row => row?.key === 'writeResult'
        && /(?:wrote|写入)\s*0\b[\s\S]*(?:skipped|跳过)\s*0\b/i.test(String(row.value || '')));
    });
  }

  function resolveRetryReplacement({ candidate, activeSessionId, runs, projectRunSettlement } = {}) {
    if (!candidate?.runId || candidate.sessionId !== activeSessionId) return '';
    const source = (Array.isArray(runs) ? runs : []).find(run => run?.id === candidate.runId);
    if (!source) return '';
    const projection = typeof projectRunSettlement === 'function' ? projectRunSettlement(source) : {};
    return isRetryReplacementEligible(source, projection) ? source.id : '';
  }

  function replaceRunForRetry(runs, sourceRunId, nextRun, maxRuns = 20) {
    const retained = (Array.isArray(runs) ? runs : [])
      .filter(run => !sourceRunId || run?.id !== sourceRunId);
    return [...retained, nextRun].slice(-Math.max(1, maxRuns));
  }

  function resolveRunSkillScope({
    queuedInput = null,
    queuedSnapshot = null,
    panelProviderId = 'builtin',
    submittedEnabledSkillIds = [],
    submittedEnabledLocalSkillIds = [],
    submittedSkillInvocation = null
  } = {}) {
    const providerId = String(
      queuedSnapshot?.providerId
      || queuedInput?.payload?.executionSnapshot?.providerId
      || queuedInput?.payload?.providerId
      || panelProviderId
      || 'builtin'
    ).trim() || 'builtin';
    const antigravityRun = providerId === 'antigravity';
    return {
      providerId,
      antigravityRun,
      enabledCodexOverleafSkillIds: antigravityRun ? [] : submittedEnabledSkillIds,
      enabledCodexLocalSkillIds: antigravityRun ? [] : submittedEnabledLocalSkillIds,
      skillInvocation: antigravityRun ? null : submittedSkillInvocation,
      blockedSkillInvocation: antigravityRun && submittedSkillInvocation ? submittedSkillInvocation : null
    };
  }

  return {
    captureSessionContext,
    isSubmittedComposerUnchanged,
    readProjectSnapshot,
    buildCodexRunParams,
    canUseFocusedPartialSnapshot,
    shouldRestrictWritebackToFocus,
    buildSessionHistoryResult,
    isRetryReplacementEligible,
    replaceRunForRetry,
    resolveRetryReplacement,
    resolveRunSkillScope,
    truncateSessionHistoryText,
    normalizeComposerAttachments,
    normalizeSkillInvocation
  };
});
