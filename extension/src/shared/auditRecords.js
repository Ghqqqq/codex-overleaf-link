(function initAuditRecords(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CodexOverleafAuditRecords = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function auditRecordsFactory() {
  'use strict';

  const MAX_SUMMARY_CHARS = 240;
  const REDACTED_SECRET = '[REDACTED_SECRET]';
  const SECRET_REDACTION_PATTERNS = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gi,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\b(?:sk|pk)-[A-Za-z0-9][A-Za-z0-9_-]{7,}\b/g
  ];
  const URL_QUERY_SECRET_PATTERN = /([?&#](?:amp;)?(?:x-amz-security-token|x-amz-credential|x-amz-signature|x-goog-signature|refresh_token|client_secret|access_token|api[_-]?key|signature|password|id_token|apikey|token|auth|key|sig)=)(?:\[REDACTED_SECRET\](?=[&#\s)\]`"'<>]|$)|[^&#\s)\]`"'<>]+)/gi;
  const SECRET_KEY_VALUE_PATTERN = /\b(refresh_token|client_secret|access_token|api[_-]?key|id_token|apikey|token|password|passwd|secret)\b(\s*[:=]\s*)(?:\[REDACTED_SECRET\](?=[\s,;&#)\]"'<>]|$)|["']?[^"'\s,;]+["']?)/gi;
  const CONTENT_LIKE_KEY_PATTERN = /^(stdout|stderr|output|commandOutput|raw|compileLog|diff|fullDiff|content|fileBody|text|body|message|prompt|task)$/i;
  const WRITEBACK_SKIPPED_LIMIT = 50;
  const WRITEBACK_ATTEMPT_LIMIT = 10;
  const DIAGNOSTIC_MS_LIMIT = 24 * 60 * 60 * 1000;
  const DIAGNOSTIC_COUNT_LIMIT = 1000000;
  const DIAGNOSTIC_BYTES_LIMIT = 64 * 1024 * 1024 * 1024;
  // Closed sets produced by WritebackController.matchSavedWritebackSnapshot,
  // confirmPostWriteSave and the orchestrator's cancelled save check. Anything
  // else in these fields can be an exception message and exports as a category.
  const SAVE_MATCH_REASONS = ['authoritative_snapshot_unavailable', 'expected_content_unavailable',
    'server_content_mismatch', 'server_binary_unavailable', 'binary_digest_unavailable'];
  const SAVE_RECOVERY_REASONS = new Set([...SAVE_MATCH_REASONS, 'codex_cancelled']);
  const SAVE_ATTEMPT_RESULTS = new Set([...SAVE_MATCH_REASONS, 'matched', 'snapshot_unavailable']);
  const ZIP_ENDPOINT_CATEGORIES = new Set(['project-download-zip', 'download-project', 'other']);
  const FAILURE_EVIDENCE_TOKEN_FIELDS = ['identityReason', 'firstIdentityReason', 'identityState', 'predecessorCode',
    'originalCode'];

  function buildAuditDraftRecord(input = {}) {
    const now = new Date().toISOString();
    return {
      id: input.id || generateId('aud'),
      accountScopeId: redactSecretLikeText(stringField(input.accountScopeId)),
      projectId: redactSecretLikeText(stringField(input.projectId)),
      sessionId: redactSecretLikeText(stringField(input.sessionId)),
      turnId: redactSecretLikeText(stringField(input.turnId)),
      createdAt: redactSecretLikeText(stringField(input.createdAt)) || now,
      completedAt: '',
      mode: redactSecretLikeText(stringField(input.mode)),
      requireReviewing: typeof input.requireReviewing === 'boolean' ? input.requireReviewing : undefined,
      trackingDecision: ['continue', 'disable'].includes(input.trackingDecision) ? input.trackingDecision : '',
      providerId: redactSecretLikeText(stringField(input.providerId)) || 'builtin',
      providerName: redactSecretLikeText(stringField(input.providerName)),
      providerRevision: finiteNumber(input.providerRevision) || 0,
      providerEndpointHost: redactSecretLikeText(stringField(input.providerEndpointHost)),
      model: redactSecretLikeText(stringField(input.model)),
      reasoningEffort: redactSecretLikeText(stringField(input.reasoningEffort)),
      speedTier: redactSecretLikeText(stringField(input.speedTier)),
      promptSummary: summarizePrompt(input.promptSummary || input.task || input.prompt),
      focusFiles: normalizePathList(input.focusFiles),
      selectedSkillIds: normalizeStringList(input.selectedSkillIds),
      sensitiveFindings: normalizeSensitiveFindings(input.sensitiveFindings),
      changedFiles: [],
      diffSummary: normalizeDiffSummary(input.diffSummary),
      blockedFiles: [],
      appliedFiles: [],
      skippedFiles: [],
      resultStatus: 'draft',
      saveVerification: normalizeObjectSummary(input.saveVerification)
    };
  }

  function buildAuditFinalRecord(input = {}) {
    const draft = input.draft && typeof input.draft === 'object' ? input.draft : {};
    return Object.assign({}, draft, {
      completedAt: stringField(input.completedAt) || new Date().toISOString(),
      changedFiles: normalizeFileSummaries(input.changedFiles),
      diffSummary: normalizeDiffSummary(input.diffSummary),
      blockedFiles: normalizeFileSummaries(input.blockedFiles),
      appliedFiles: normalizeFileSummaries(input.appliedFiles),
      ...normalizeAuditSkips(input),
      resultStatus: redactSecretLikeText(stringField(input.resultStatus)) || 'completed',
      saveVerification: normalizeObjectSummary(input.saveVerification)
    });
  }

  function buildDiagnosticBundle(input = {}) {
    return {
      createdAt: new Date().toISOString(),
      compatibility: summarizeCompatibility(input.compatibility),
      platform: summarizePlatform(input.platform),
      nativeEnvironment: summarizeNativeEnvironment(input.nativeEnvironment),
      mirror: summarizeMirror(input.mirror),
      auditLogs: summarizeAuditLogList(input.auditLogs),
      run: summarizeRun(input.run),
      ...(Array.isArray(input.recentRuns) ? { recentRuns: input.recentRuns.slice(0, 8).map(summarizeRun) } : {}),
      governance: summarizeGovernance(input.governance),
      projectIdHash: hashString(stringField(input.projectId))
    };
  }

  function normalizeAuditLogRecord(input = {}) {
    return {
      id: redactSecretLikeText(stringField(input.id)) || generateId('aud'),
      accountScopeId: redactSecretLikeText(stringField(input.accountScopeId)),
      projectId: redactSecretLikeText(stringField(input.projectId)),
      sessionId: redactSecretLikeText(stringField(input.sessionId)),
      turnId: redactSecretLikeText(stringField(input.turnId)),
      createdAt: redactSecretLikeText(stringField(input.createdAt)) || new Date().toISOString(),
      completedAt: redactSecretLikeText(stringField(input.completedAt)),
      mode: redactSecretLikeText(stringField(input.mode)),
      providerId: redactSecretLikeText(stringField(input.providerId)) || 'builtin',
      providerName: redactSecretLikeText(stringField(input.providerName)),
      providerRevision: finiteNumber(input.providerRevision) || 0,
      providerEndpointHost: redactSecretLikeText(stringField(input.providerEndpointHost)),
      model: redactSecretLikeText(stringField(input.model)),
      reasoningEffort: redactSecretLikeText(stringField(input.reasoningEffort)),
      speedTier: redactSecretLikeText(stringField(input.speedTier)),
      promptSummary: summarizePrompt(input.promptSummary),
      focusFiles: normalizePathList(input.focusFiles),
      selectedSkillIds: normalizeStringList(input.selectedSkillIds),
      sensitiveFindings: normalizeSensitiveFindings(input.sensitiveFindings),
      changedFiles: normalizeFileSummaries(input.changedFiles),
      diffSummary: normalizeDiffSummary(input.diffSummary),
      blockedFiles: normalizeFileSummaries(input.blockedFiles),
      appliedFiles: normalizeFileSummaries(input.appliedFiles),
      ...normalizeAuditSkips(input),
      resultStatus: redactSecretLikeText(stringField(input.resultStatus)) || 'draft',
      saveVerification: normalizeObjectSummary(input.saveVerification)
    };
  }

  function normalizeSensitiveFindings(findings) {
    return (Array.isArray(findings) ? findings : []).map(finding => ({
      detectorId: redactSecretLikeText(stringField(finding.detectorId)),
      path: normalizePath(finding.path),
      source: redactSecretLikeText(stringField(finding.source)),
      preview: summarizePrompt(finding.preview)
    })).map(removeEmptyFields);
  }

  // The writeback plan passes one pathless aggregate through skippedFiles.
  // Store its count separately so the file list contains no invented names.
  function normalizeAuditSkips(input) {
    const files = Array.isArray(input.skippedFiles) ? input.skippedFiles : [];
    const aggregate = files.find(file => file?.reason === 'native_response_payload_exceeds_native_message_limit'
      && !file.path && Number.isSafeInteger(file.omittedWriteCount) && file.omittedWriteCount > 0);
    const count = aggregate?.omittedWriteCount ?? input.omittedSkippedCount;
    return {
      skippedFiles: normalizeFileSummaries(aggregate ? files.filter(file => file !== aggregate) : files),
      ...(Number.isSafeInteger(count) && count >= 0 ? { omittedSkippedCount: Math.min(count, DIAGNOSTIC_COUNT_LIMIT) } : {})
    };
  }

  function normalizeFileSummaries(files) {
    return (Array.isArray(files) ? files : []).map(file => {
      if (typeof file === 'string') {
        return { path: normalizePath(file) };
      }
      return removeEmptyFields({
        path: normalizePath(file && file.path),
        destinationPath: normalizePath(file && file.destinationPath),
        type: redactSecretLikeText(stringField(file && file.type)),
        reason: redactSecretLikeText(stringField(file && file.reason)),
        status: redactSecretLikeText(stringField(file && file.status)),
        size: Number.isFinite(Number(file && file.size)) ? Number(file.size) : undefined
      });
    });
  }

  function normalizeDiffSummary(summary = {}) {
    const result = {};
    for (const key of ['filesChanged', 'additions', 'deletions', 'binaryFilesChanged']) {
      if (Object.prototype.hasOwnProperty.call(summary, key)) {
        result[key] = nonNegativeInteger(summary[key]);
      }
    }
    return result;
  }

  function normalizeObjectSummary(value) {
    if (!value || typeof value !== 'object') {
      return null;
    }
    return summarizeVerificationObject(value);
  }

  function normalizeAuditLogList(records) {
    return (Array.isArray(records) ? records : []).map(normalizeAuditLogRecord);
  }

  function summarizeCompatibility(compatibility = {}) {
    const native = compatibility && typeof compatibility.native === 'object' ? compatibility.native : {};
    return removeEmptySummaryFields({
      status: redactSecretLikeText(stringField(compatibility.status)),
      extensionVersion: redactSecretLikeText(stringField(compatibility.extensionVersion)),
      extension: removeEmptySummaryFields({
        version: redactSecretLikeText(stringField(compatibility.extension && compatibility.extension.version)),
        protocolVersion: finiteNumber(compatibility.extension && compatibility.extension.protocolVersion)
      }),
      native: removeEmptySummaryFields({
        status: redactSecretLikeText(stringField(native.status)),
        version: redactSecretLikeText(stringField(native.version)),
        protocolVersion: finiteNumber(native.protocolVersion),
        minExtensionVersion: redactSecretLikeText(stringField(native.minExtensionVersion)),
        supportedProtocol: summarizeProtocol(native.supportedProtocol)
      }),
      modelDiscovery: summarizeStatusObject(compatibility.modelDiscovery)
    });
  }

  function summarizeProtocol(protocol) {
    if (!protocol || typeof protocol !== 'object') {
      return undefined;
    }
    return removeEmptySummaryFields({
      min: finiteNumber(protocol.min),
      max: finiteNumber(protocol.max)
    });
  }

  function summarizePlatform(platform = {}) {
    return removeEmptySummaryFields({
      status: redactSecretLikeText(stringField(platform.status)),
      errorCode: redactSecretLikeText(stringField(platform.errorCode)),
      host: redactSecretLikeText(stringField(platform.host)),
      platform: redactSecretLikeText(stringField(platform.platform)),
      os: redactSecretLikeText(stringField(platform.os)),
      arch: redactSecretLikeText(stringField(platform.arch)),
      version: redactSecretLikeText(stringField(platform.version)),
      protocolVersion: finiteNumber(platform.protocolVersion)
    });
  }

  function summarizeNativeEnvironment(environment = {}) {
    return removeEmptySummaryFields({
      status: redactSecretLikeText(stringField(environment.status)),
      errorCode: redactSecretLikeText(stringField(environment.errorCode)),
      codex: summarizeCodexTool(environment.codex),
      latex: summarizeLatexTools(environment.latex),
      pathPreviewCount: Array.isArray(environment.pathPreview) ? environment.pathPreview.length : undefined
    });
  }

  function summarizeCodexTool(codex = {}) {
    if (!codex || typeof codex !== 'object') {
      return undefined;
    }
    return removeEmptySummaryFields({
      ok: typeof codex.ok === 'boolean' ? codex.ok : undefined,
      pathPresent: typeof codex.path === 'string' && codex.path.trim().length > 0,
      version: redactSecretLikeText(stringField(codex.version)),
      errorCode: redactSecretLikeText(stringField(codex.errorCode)),
      errorCategory: categorizeError(codex.errorCode || codex.message || codex.error)
    });
  }

  function summarizeLatexTools(latex = {}) {
    if (!latex || typeof latex !== 'object') {
      return undefined;
    }
    const available = normalizeToolList(latex.available);
    const missing = normalizeToolList(latex.missing);
    const tools = summarizeToolAvailability(latex.tools);
    return removeEmptySummaryFields({
      ok: typeof latex.ok === 'boolean' ? latex.ok : undefined,
      available,
      missing,
      availableCount: available.length || undefined,
      missingCount: missing.length || undefined,
      tools,
      errorCode: redactSecretLikeText(stringField(latex.errorCode)),
      errorCategory: categorizeError(latex.errorCode || latex.message || latex.error)
    });
  }

  function summarizeToolAvailability(tools) {
    if (!tools || typeof tools !== 'object' || Array.isArray(tools)) {
      return undefined;
    }
    const result = {};
    for (const name of Object.keys(tools).sort()) {
      const tool = normalizeToolName(name);
      if (tool) {
        result[tool] = Boolean(tools[name]);
      }
    }
    return removeEmptySummaryFields(result);
  }

  function summarizeMirror(mirror = {}) {
    mirror = mirror ?? { status: 'unavailable' };
    const files = Array.isArray(mirror.files) ? mirror.files : [];
    const skippedFiles = Array.isArray(mirror.skippedFiles) ? mirror.skippedFiles : [];
    return removeEmptySummaryFields({
      status: redactSecretLikeText(stringField(mirror.status)),
      rootStatus: redactSecretLikeText(stringField(mirror.rootStatus)),
      fileCount: files.length || finiteNumber(mirror.fileCount),
      skippedCount: skippedFiles.length || finiteNumber(mirror.skippedCount),
      byteCount: finiteNumber(mirror.byteCount) || sumFileBytes(files),
      skippedByteCount: finiteNumber(mirror.skippedByteCount) || sumFileBytes(skippedFiles),
      binaryFileCount: countBinaryFiles(files),
      errorCode: redactSecretLikeText(stringField(mirror.errorCode)),
      errorCategory: categorizeError(mirror.errorCode || mirror.message || mirror.error)
    });
  }

  function summarizeRun(run = {}) {
    run = run && typeof run === 'object' && !Array.isArray(run) ? run : {};
    const captures = Array.isArray(run.trackedChangeCaptures) ? run.trackedChangeCaptures : [];
    return removeEmptySummaryFields({
      id: redactSecretLikeText(stringField(run.id)),
      status: redactSecretLikeText(stringField(run.status)),
      startedAt: redactSecretLikeText(stringField(run.startedAt)),
      finishedAt: redactSecretLikeText(stringField(run.finishedAt)),
      requireReviewing: typeof run.executionSnapshot?.requireReviewing === 'boolean'
        ? run.executionSnapshot.requireReviewing : undefined,
      trackedChangeStatus: diagnosticToken(run.trackedChangeStatus),
      undoStatus: diagnosticToken(run.undoStatus),
      appliedOperationCount: Array.isArray(run.appliedOperations) ? run.appliedOperations.length : undefined,
      undoTrackedChangeCount: Array.isArray(run.undoTrackedChanges) ? run.undoTrackedChanges.length : undefined,
      captureCount: Array.isArray(run.trackedChangeCaptures) ? captures.length : undefined,
      capturesTruncated: captures.length > 20 ? true : undefined,
      trackedChangeCaptures: captures.slice(0, 20).map(summarizeTrackedCapture),
      errorCode: redactSecretLikeText(stringField(run.errorCode)),
      errorCategory: categorizeError(run.errorCode || run.message || run.error),
      writeback: summarizeWriteback(run),
      events: (Array.isArray(run.events) ? run.events : []).map(event => removeEmptyFields({
        titlePreview: summarizeRedactedPreview(event.title),
        status: redactSecretLikeText(stringField(event.status)),
        errorCode: redactSecretLikeText(stringField(event.errorCode)),
        errorCategory: categorizeError(event.errorCode || event.message || event.error),
        kind: redactSecretLikeText(stringField(event.kind))
      }))
    });
  }

  // Export only proof metadata, never document text, prompts, labels or raw IDs.
  function diagnosticToken(value) {
    const text = redactSecretLikeText(stringField(value));
    return /^[a-z][a-z0-9_]{0,79}$/.test(text) ? text : undefined;
  }

  function diagnosticNumbers(value, keys) {
    const source = value && typeof value === 'object' ? value : {};
    const result = {};
    for (const key of keys) {
      if (Number.isSafeInteger(source[key]) && source[key] >= 0) result[key] = source[key];
    }
    return result;
  }

  function diagnosticFingerprint(value) {
    return typeof value === 'string' && /^\d{1,16}:[a-f0-9]{1,8}:[a-f0-9]{1,8}$/.test(value)
      ? value : undefined;
  }

  function summarizeTrackedCapture(value) {
    const capture = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const before = Array.isArray(capture.before) ? capture.before : [];
    const refs = Array.isArray(capture.refs) ? capture.refs : [];
    const ranges = Array.isArray(capture.ranges) ? capture.ranges : [];
    const diagnostics = capture.diagnostics || {};
    const refSummary = ref => removeEmptySummaryFields({
      idHash: stringField(ref?.id) ? hashString(ref.id) : undefined,
      kind: diagnosticToken(ref?.kind),
      ...diagnosticNumbers(ref, ['from', 'to', 'textLength']),
      textHash: diagnosticFingerprint(ref?.textHash)
    });
    return removeEmptySummaryFields({
      pathHash: stringField(capture.path) ? hashString(capture.path) : undefined,
      nativeDocIdHash: stringField(capture.nativeDocId) ? hashString(capture.nativeDocId) : undefined,
      state: diagnosticToken(capture.state), reason: diagnosticToken(capture.reason),
      source: diagnosticToken(capture.source),
      ...diagnosticNumbers(capture, ['startedAt', 'expiresAt']),
      expectedFingerprint: diagnosticFingerprint(capture.expected),
      beforeCount: before.length, refCount: refs.length, rangeCount: ranges.length,
      truncated: before.length > 1200 || refs.length > 1200 || ranges.length > 1000 ? true : undefined,
      before: before.slice(0, 1200).map(refSummary),
      refs: refs.slice(0, 1200).map(refSummary),
      ranges: ranges.slice(0, 1000).map(range => removeEmptySummaryFields({
        ...diagnosticNumbers(range, ['from', 'to', 'start', 'end', 'removedLength']),
        removedHash: diagnosticFingerprint(range?.removedHash)
      })),
      diagnostics: removeEmptySummaryFields({
        ...diagnosticNumbers(diagnostics, ['beforeCount', 'afterCount', 'capturedCount',
          'filteredCount', 'polls', 'elapsedMs', 'waitMs']),
        reason: diagnosticToken(diagnostics.reason),
        source: diagnosticToken(diagnostics.source),
        sourceReason: diagnosticToken(diagnostics.sourceReason)
      })
    });
  }

  // Writeback proof for one run: settlement facts, the latest sync counts and
  // the latest post-write save confirmation. Strings survive only as machine
  // code tokens; file paths become a per-run index plus an extension, and
  // messages, reasons, IDs, URLs and document text are never read.
  function summarizeWriteback(run) {
    const settlement = [run.settlement, run.settlementFacts].find(isPlainObject);
    const events = (Array.isArray(run.events) ? run.events : []).filter(isPlainObject);
    const syncSeen = events.some(event => event.activity?.kind === 'sync');
    const sync = lastMatch(events, event => event.activity?.kind === 'sync'
      && (Number.isSafeInteger(event.activity.written) || Number.isSafeInteger(event.activity.skipped)))?.activity;
    const save = lastMatch(events.map(eventSaveVerification), Boolean);
    if (!settlement && !syncSeen && !save) return undefined;
    const failures = (Array.isArray(settlement?.failures) ? settlement.failures
      : [settlement?.primaryFailure]).filter(isPlainObject);
    const omitted = boundedInteger(settlement?.compaction?.omittedFailures, DIAGNOSTIC_COUNT_LIMIT) || 0;
    const hidden = Math.max(0, failures.length - WRITEBACK_SKIPPED_LIMIT) + omitted;
    const files = (Array.isArray(settlement?.fileSettlements) ? settlement.fileSettlements : []).filter(isPlainObject);
    const omittedFiles = Object.values(isPlainObject(settlement?.compaction?.omittedFileSettlements)
      ? settlement.compaction.omittedFileSettlements : {})
      .reduce((total, value) => total + (boundedInteger(value, DIAGNOSTIC_COUNT_LIMIT) || 0), 0);
    const hiddenFiles = Math.max(0, files.length - WRITEBACK_SKIPPED_LIMIT) + omittedFiles;
    // Paths stay inside this function: they only link failures to file entries.
    const fileIndex = new Map(files.slice(0, WRITEBACK_SKIPPED_LIMIT).map((file, index) => [normalizeKeyPart(file.path), index]));
    const eventEvidence = new Map();
    for (const event of events) {
      if (isPlainObject(event.failure?.evidence)) eventEvidence.set(failureKey(event.failure), event.failure.evidence);
    }
    return removeEmptySummaryFields({
      appliedCount: boundedInteger(sync?.written, DIAGNOSTIC_COUNT_LIMIT),
      skippedCount: boundedInteger(sync?.skipped, DIAGNOSTIC_COUNT_LIMIT)
        ?? (settlement ? Math.min(failures.length + omitted, DIAGNOSTIC_COUNT_LIMIT) : undefined),
      documentEffect: codeToken(settlement?.documentEffect),
      evidence: summarizeTokenFields(settlement?.evidence, ['applied', 'readBack', 'saved', 'mirrored', 'compiled', 'settled']),
      skipped: failures.slice(0, WRITEBACK_SKIPPED_LIMIT).map((failure, index) => summarizeWritebackFailure(
        failure, index, fileIndex.get(normalizeKeyPart(failure.file)), eventEvidence.get(failureKey(failure)))),
      skippedTruncated: hidden > 0 ? true : undefined,
      skippedOmittedCount: hidden > 0 ? Math.min(hidden, DIAGNOSTIC_COUNT_LIMIT) : undefined,
      files: files.slice(0, WRITEBACK_SKIPPED_LIMIT).map((file, index) => removeEmptySummaryFields({
        index,
        fileExt: fileExtension(file.path),
        ...summarizeTokenFields(file, ['applied', 'documentEffect', 'readBack', 'recoveryKind']),
        failureCodes: (Array.isArray(file.failureCodes) ? file.failureCodes : []).map(codeToken).filter(Boolean)
          .slice(0, WRITEBACK_ATTEMPT_LIMIT)
      })),
      filesTruncated: hiddenFiles > 0 ? true : undefined,
      filesOmittedCount: hiddenFiles > 0 ? Math.min(hiddenFiles, DIAGNOSTIC_COUNT_LIMIT) : undefined,
      retryOperationCount: Array.isArray(run.retryWriteback?.operations)
        ? boundedInteger(run.retryWriteback.operations.length, DIAGNOSTIC_COUNT_LIMIT) : undefined,
      saveCheckFileCount: Array.isArray(run.saveCheck?.files)
        ? boundedInteger(run.saveCheck.files.length, DIAGNOSTIC_COUNT_LIMIT) : undefined,
      saveConfirmed: stringField(run.saveConfirmedAt) ? true : undefined,
      saveVerification: save ? summarizeSaveVerification(save) : undefined,
      zip: summarizeZipTiming(save?.zipTiming)
    });
  }

  function summarizeWritebackFailure(failure, index, fileIndex, eventEvidence) {
    return removeEmptySummaryFields({
      index,
      fileIndex,
      opType: codeToken(failure.operationType),
      fileExt: fileExtension(failure.file),
      code: codeToken(failure.code),
      stage: codeToken(failure.stage),
      severity: codeToken(failure.severity),
      retryable: typeof failure.retryable === 'boolean' ? failure.retryable : undefined,
      changedDocument: typeof failure.changedDocument === 'boolean' ? failure.changedDocument : undefined,
      mayHaveMutated: failure.mayHaveMutated === true ? true : undefined,
      terminalState: codeToken(failure.terminalState),
      // A run event failure matches by code, operation type and file, so it
      // can belong to a sibling failure on the same file: it only fills gaps.
      // The settlement's token-only `diagnostic` copy wins over raw `evidence`.
      evidence: summarizeFailureEvidence([eventEvidence, failure.evidence, failure.diagnostic])
    });
  }

  // Each source is validated on its own, in ascending precedence; an invalid
  // or missing value never erases a valid one from a lower-precedence source.
  function summarizeFailureEvidence(sources) {
    const result = {};
    for (const source of sources) {
      if (!isPlainObject(source)) continue;
      for (const key of ['writeStarted', 'reopenAttempted']) {
        if (typeof source[key] === 'boolean') result[key] = source[key];
      }
      const elapsedMs = boundedInteger(source.elapsedMs, DIAGNOSTIC_MS_LIMIT);
      if (elapsedMs !== undefined) result.elapsedMs = elapsedMs;
      Object.assign(result, summarizeTokenFields(source, FAILURE_EVIDENCE_TOKEN_FIELDS));
    }
    return result;
  }

  // Values outside a closed set export only as an error category.
  function summarizeClosedCode(key, value, allowed) {
    if (typeof value !== 'string' || !value) return {};
    if (allowed.has(value)) return { [key]: value };
    const category = categorizeError(value);
    return category ? { [key + 'Category']: category } : {};
  }

  // Storage digests an object `detail`, so a stored event carries the
  // allowlisted copy from SettlementFacts.compactEventSaveVerification instead.
  function eventSaveVerification(event) {
    if (event.kind !== 'technical') return undefined;
    return isSaveVerificationDetail(event.detail) ? event.detail
      : isSaveVerificationDetail(event.saveVerification) ? event.saveVerification : undefined;
  }

  function isSaveVerificationDetail(detail) {
    return isPlainObject(detail) && typeof detail.state === 'string' && (Array.isArray(detail.attempts)
      || typeof detail.signal === 'string' || typeof detail.source === 'string');
  }

  function summarizeSaveVerification(value) {
    const attempts = (Array.isArray(value.attempts) ? value.attempts : []).filter(isPlainObject);
    return removeEmptySummaryFields({
      ok: typeof value.ok === 'boolean' ? value.ok : undefined,
      ...summarizeTokenFields(value, ['state', 'signal', 'source']),
      recovered: typeof value.recovered === 'boolean' ? value.recovered : undefined,
      ...summarizeClosedCode('recoveryReason', value.recoveryReason, SAVE_RECOVERY_REASONS),
      primary: summarizeTokenFields(value.primary, ['state', 'signal']),
      attempts: attempts.slice(0, WRITEBACK_ATTEMPT_LIMIT).map(attempt => removeEmptySummaryFields({
        attempt: boundedInteger(attempt.attempt, DIAGNOSTIC_COUNT_LIMIT),
        ...summarizeClosedCode('result', attempt.result, SAVE_ATTEMPT_RESULTS),
        ...summarizeIntegerFields(attempt, ['elapsedMs', 'waitMs', 'pauseMs'], DIAGNOSTIC_MS_LIMIT),
        zip: summarizeZipTiming(attempt.zipTiming)
      })),
      attemptsTruncated: attempts.length > WRITEBACK_ATTEMPT_LIMIT || value.attemptsTruncated === true ? true : undefined
    });
  }

  // Shape of snapshotRouter's ZIP `diagnostics` (exposed as `zipTiming`).
  function summarizeZipTiming(value) {
    if (!isPlainObject(value)) return undefined;
    const attempts = (Array.isArray(value.attempts) ? value.attempts : []).filter(isPlainObject);
    return removeEmptySummaryFields({
      ...summarizeIntegerFields(value, ['totalMs', 'timeoutBudgetMs'], DIAGNOSTIC_MS_LIMIT),
      attempts: attempts.slice(0, WRITEBACK_ATTEMPT_LIMIT).map(attempt => removeEmptySummaryFields({
        endpoint: zipEndpointCategory(attempt.endpoint),
        status: boundedInteger(attempt.status, 999),
        ...summarizeIntegerFields(attempt, ['elapsedMs', 'timeToHeadersMs', 'downloadMs', 'extractMs'], DIAGNOSTIC_MS_LIMIT),
        bytes: boundedInteger(attempt.bytes, DIAGNOSTIC_BYTES_LIMIT),
        errorCategory: categorizeError(attempt.error)
      })),
      attemptsTruncated: attempts.length > WRITEBACK_ATTEMPT_LIMIT || value.attemptsTruncated === true ? true : undefined
    });
  }

  // ZIP endpoints are URLs containing the project ID; export only one of three
  // fixed kinds, never text derived from the input. A stored copy already
  // holds one of these kinds.
  function zipEndpointCategory(value) {
    const text = stringField(value);
    if (!text) return undefined;
    if (ZIP_ENDPOINT_CATEGORIES.has(text)) return text;
    if (/\/project\/[^/?#]+\/download\/zip(?:[/?#]|$)/i.test(text)) return 'project-download-zip';
    if (/\/download\/project\/[^/?#]+(?:[/?#]|$)/i.test(text)) return 'download-project';
    return 'other';
  }

  // A code token is a short machine identifier: a letter, then letters, digits,
  // `_` or `-`. No `.` or `:` (file names, hosts, ports, URNs), and no run of
  // 16+ hex characters or UUID anywhere (prefixed document or project IDs).
  function codeToken(value) {
    return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(value) && !/[a-f0-9]{16}/i.test(value)
      && !/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i.test(value) ? value : undefined;
  }

  function summarizeTokenFields(value, keys) {
    const result = {};
    for (const key of keys) {
      const token = isPlainObject(value) ? codeToken(value[key]) : undefined;
      if (token) result[key] = token;
    }
    return result;
  }

  function summarizeIntegerFields(value, keys, max) {
    const result = {};
    for (const key of keys) {
      const number = boundedInteger(value[key], max);
      if (number !== undefined) result[key] = number;
    }
    return result;
  }

  function boundedInteger(value, max) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.min(Math.floor(value), max) : undefined;
  }

  function fileExtension(value) {
    const name = stringField(value).replace(/\\/g, '/').split('/').pop();
    const dot = name.lastIndexOf('.');
    const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    return /^[a-z0-9]{1,8}$/.test(extension) ? extension : undefined;
  }

  function failureKey(failure) {
    return [failure.code, failure.operationType, failure.file].map(normalizeKeyPart).join('\n');
  }

  function normalizeKeyPart(value) {
    return stringField(value).trim().replace(/\\/g, '/');
  }

  function lastMatch(items, predicate) {
    for (let index = items.length - 1; index >= 0; index--) {
      if (predicate(items[index])) return items[index];
    }
    return undefined;
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function summarizeGovernance(rules = {}) {
    return {
      readonlyPatternCount: Array.isArray(rules.readonlyPatterns) ? rules.readonlyPatterns.length : 0,
      writablePatternCount: Array.isArray(rules.writablePatterns) ? rules.writablePatterns.length : 0,
      sensitiveCheckEnabled: rules.sensitiveCheckEnabled === true,
      sensitiveConfirmAllowed: rules.sensitiveConfirmAllowed === true
    };
  }

  function summarizeAuditLogList(records) {
    return (Array.isArray(records) ? records : []).map(summarizeAuditLogRecord);
  }

  function summarizeAuditLogRecord(input = {}) {
    const record = normalizeAuditLogRecord(input);
    const changedFiles = Array.isArray(record.changedFiles) ? record.changedFiles : [];
    const blockedFiles = Array.isArray(record.blockedFiles) ? record.blockedFiles : [];
    const appliedFiles = Array.isArray(record.appliedFiles) ? record.appliedFiles : [];
    const skippedFiles = Array.isArray(record.skippedFiles) ? record.skippedFiles : [];
    return removeEmptySummaryFields({
      id: record.id,
      sessionId: record.sessionId,
      turnId: record.turnId,
      createdAt: record.createdAt,
      completedAt: record.completedAt,
      mode: record.mode,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
      speedTier: record.speedTier,
      promptPreview: summarizeRedactedPreview(input.promptSummary || input.task || input.prompt),
      focusFileCount: Array.isArray(record.focusFiles) ? record.focusFiles.length : 0,
      selectedSkillCount: Array.isArray(record.selectedSkillIds) ? record.selectedSkillIds.length : 0,
      sensitiveFindingCount: Array.isArray(record.sensitiveFindings) ? record.sensitiveFindings.length : 0,
      changedFileCount: changedFiles.length,
      changedByteCount: sumFileBytes(changedFiles),
      blockedFileCount: blockedFiles.length,
      appliedFileCount: appliedFiles.length,
      skippedFileCount: skippedFiles.length + (record.omittedSkippedCount || 0),
      skippedByteCount: sumFileBytes(skippedFiles),
      diffSummary: record.diffSummary,
      resultStatus: record.resultStatus,
      saveVerification: summarizeStatusObject(input.saveVerification)
    });
  }

  function redactContent(value) {
    if (Array.isArray(value)) {
      return value.map(redactContent);
    }
    if (typeof value === 'string') {
      return redactSecretLikeText(value);
    }
    if (!value || typeof value !== 'object') {
      return value;
    }

    const result = {};
    for (const key of Object.keys(value)) {
      if (isContentKey(key)) {
        continue;
      }
      result[key] = redactContent(value[key]);
    }
    return result;
  }

  function isContentKey(key) {
    return CONTENT_LIKE_KEY_PATTERN.test(key);
  }

  function normalizePathList(paths) {
    return normalizeStringList(paths).map(normalizePath);
  }

  function normalizePath(value) {
    return redactSecretLikeText(stringField(value)).replace(/\\/g, '/').replace(/^\/+/, '');
  }

  function normalizeStringList(values) {
    const seen = new Set();
    const result = [];
    for (const value of Array.isArray(values) ? values : []) {
      const text = redactSecretLikeText(stringField(value)).trim();
      if (!text || seen.has(text)) {
        continue;
      }
      seen.add(text);
      result.push(text);
    }
    return result;
  }

  function summarizePrompt(value) {
    const text = redactSecretLikeText(stringField(value)).replace(/\s+/g, ' ').trim();
    if (!text) {
      return '';
    }
    return `[prompt omitted; chars=${text.length}; hash=${hashString(text)}]`;
  }

  function summarizeStatusObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }
    return removeEmptySummaryFields({
      state: redactSecretLikeText(stringField(value.state)),
      status: redactSecretLikeText(stringField(value.status)),
      ok: typeof value.ok === 'boolean' ? value.ok : undefined,
      errorCode: redactSecretLikeText(stringField(value.errorCode || value.code)),
      errorCategory: redactSecretLikeText(stringField(value.errorCategory)) ||
        categorizeError(value.errorCode || value.code || value.message || value.error)
    });
  }

  function summarizeVerificationObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    const summary = {
      state: redactSecretLikeText(stringField(value.state)),
      status: redactSecretLikeText(stringField(value.status)),
      ok: typeof value.ok === 'boolean' ? value.ok : undefined,
      errorCode: redactSecretLikeText(stringField(value.errorCode || value.code)),
      errorCategory: categorizeError(value.errorCode || value.code || value.reason || value.message || value.error)
    };
    if (value.diagnostics && typeof value.diagnostics === 'object' && !Array.isArray(value.diagnostics)) {
      summary.diagnostics = summarizeStatusObject(value.diagnostics);
    }
    return removeEmptySummaryFields(summary);
  }

  function summarizeRedactedPreview(value) {
    const text = stringField(value);
    if (!text) {
      return undefined;
    }
    return {
      redacted: true,
      chars: text.length,
      hash: hashString(text)
    };
  }

  function normalizeToolList(values) {
    const seen = new Set();
    const result = [];
    for (const value of Array.isArray(values) ? values : []) {
      const name = normalizeToolName(value);
      if (!name || seen.has(name)) {
        continue;
      }
      seen.add(name);
      result.push(name);
    }
    return result;
  }

  function normalizeToolName(value) {
    const text = redactSecretLikeText(stringField(value)).replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
    return text.replace(/[^a-zA-Z0-9_.+-]/g, '').slice(0, 48);
  }

  function sumFileBytes(files) {
    let total = 0;
    for (const file of Array.isArray(files) ? files : []) {
      const explicitSize = finiteNumber(file && (file.size ?? file.byteLength ?? file.bytes));
      if (explicitSize !== undefined) {
        total += explicitSize;
      } else if (typeof file?.content === 'string') {
        total += file.content.length;
      }
    }
    return total || undefined;
  }

  function countBinaryFiles(files) {
    let count = 0;
    for (const file of Array.isArray(files) ? files : []) {
      if (file?.binary === true || file?.type === 'binary' || file?.kind === 'binary') {
        count += 1;
      }
    }
    return count || undefined;
  }

  function categorizeError(value) {
    const text = redactSecretLikeText(stringField(value)).toLowerCase();
    if (!text) {
      return undefined;
    }
    if (/timeout|timed out|etimedout/.test(text)) {
      return 'timeout';
    }
    if (/permission|denied|eacces|eperm/.test(text)) {
      return 'permission';
    }
    if (/not found|missing|enoent|unavailable/.test(text)) {
      return 'missing';
    }
    if (/quota|too large|limit/.test(text)) {
      return 'quota';
    }
    return 'error';
  }

  function finiteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.floor(number) : undefined;
  }

  function redactSecretLikeText(value) {
    let redacted = stringField(value);
    URL_QUERY_SECRET_PATTERN.lastIndex = 0;
    redacted = redacted.replace(URL_QUERY_SECRET_PATTERN, `$1${REDACTED_SECRET}`);
    for (const pattern of SECRET_REDACTION_PATTERNS) {
      pattern.lastIndex = 0;
      redacted = redacted.replace(pattern, REDACTED_SECRET);
    }
    SECRET_KEY_VALUE_PATTERN.lastIndex = 0;
    redacted = redacted.replace(SECRET_KEY_VALUE_PATTERN, `$1$2${REDACTED_SECRET}`);
    return redacted;
  }

  function stringField(value) {
    return typeof value === 'string' ? value : '';
  }

  function nonNegativeInteger(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
  }

  function removeEmptyFields(value) {
    const result = {};
    for (const key of Object.keys(value)) {
      if (value[key] !== undefined && value[key] !== '') {
        result[key] = value[key];
      }
    }
    return result;
  }

  function removeEmptySummaryFields(value) {
    const result = {};
    for (const key of Object.keys(value)) {
      const item = value[key];
      if (item === undefined || item === '' || item === null) {
        continue;
      }
      if (Array.isArray(item) && item.length === 0) {
        continue;
      }
      if (
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        Object.keys(item).length === 0
      ) {
        continue;
      }
      result[key] = item;
    }
    return result;
  }

  function hashString(value) {
    let hash = 2166136261;
    const text = String(value || '');
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function generateId(prefix) {
    return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  return {
    buildAuditDraftRecord,
    buildAuditFinalRecord,
    buildDiagnosticBundle,
    normalizeAuditLogRecord,
    normalizeSensitiveFindings,
    normalizeFileSummaries,
    normalizeDiffSummary,
    redactContent,
    redactDiagnosticText: redactSecretLikeText,
    hashString
  };
});
