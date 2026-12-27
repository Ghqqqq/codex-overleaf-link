(function initCodexOverleafSettlementFacts(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./failureReasons'));
  } else {
    root.CodexOverleafModuleRegistry.define('SettlementFacts', ['FailureReasons'], factory);
  }
})(typeof window !== 'undefined' ? window : globalThis, function settlementFactsFactory(DefaultFailureReasons) {
  'use strict';

  const SETTLEMENT_FACTS_MAX_BYTES = 32 * 1024;
  const SESSION_SETTLEMENT_DETAIL_MAX_BYTES = 512 * 1024;
  const DIAGNOSTIC_ELAPSED_MS_MAX = 24 * 60 * 60 * 1000;
  const SAVE_VERIFICATION_ATTEMPT_LIMIT = 10;
  const SAVE_VERIFICATION_TEXT_MAX_CHARS = 200;
  const ZIP_ENDPOINT_KINDS = Object.freeze(['project-download-zip', 'download-project', 'other']);
  const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
  const RECOVERY_FIELDS = Object.freeze([
    'appliedOperations', 'undoOperations', 'undoBaseFiles', 'undoTrackedChanges',
    'undoExpectedFiles', 'undoStatus', 'interruptedDraft'
  ]);

  function compactSettlementFacts(value = {}, maxBytes = SETTLEMENT_FACTS_MAX_BYTES) {
    const legacyFailures = value.primaryFailure && typeof value.primaryFailure === 'object'
      ? [value.primaryFailure]
      : [];
    const facts = {
      schemaVersion: 1,
      documentEffect: normalizeDocumentEffect(
        value.documentEffect || (value.changedDocument === true ? 'changed' : '')
      ),
      evidence: normalizeEvidence(value),
      fileSettlements: normalizeFiles(value.fileSettlements),
      failures: normalizeFailures(Array.isArray(value.failures) ? value.failures : legacyFailures),
      recoveryAvailability: normalizeAvailability(value.recoveryAvailability),
      recoveryDisposition: normalizeDisposition(value.recoveryDisposition),
      capturedAt: typeof value.capturedAt === 'string' ? value.capturedAt : ''
    };
    if (value.compaction && typeof value.compaction === 'object') {
      facts.compaction = normalizeCompaction(value.compaction);
    }
    if (estimateBytes(facts) <= maxBytes) return facts;
    // Diagnostic copies go first, so every existing field compacts exactly as
    // it did before they existed.
    if (facts.failures.some(failure => failure.diagnostic)) {
      facts.failures = facts.failures.map(withoutFailureDiagnostic);
      if (estimateBytes(facts) <= maxBytes) return facts;
    }

    const files = facts.fileSettlements;
    files.sort((left, right) => importance(left) - importance(right)
      || left.path.localeCompare(right.path));
    const omitted = {
      failureOrRecovery: Number(facts.compaction?.omittedFileSettlements?.failureOrRecovery || 0),
      changed: Number(facts.compaction?.omittedFileSettlements?.changed || 0),
      unchangedOrUnknown: Number(facts.compaction?.omittedFileSettlements?.unchangedOrUnknown || 0)
    };
    facts.compaction = {
      ...(facts.compaction || {}),
      omittedFileSettlements: omitted,
      omittedFailures: Number(facts.compaction?.omittedFailures || 0)
    };
    while (files.length && estimateBytes(facts) > maxBytes) {
      omitted[category(files.shift())]++;
    }
    facts.fileSettlements = files.sort((left, right) => left.path.localeCompare(right.path));
    if (estimateBytes(facts) > maxBytes) {
      const primaryFailure = selectPrimaryFailure(facts.failures);
      facts.failures = facts.failures.map(compactFailure);
      if (primaryFailure) {
        const primaryIndex = facts.failures.findIndex(item =>
          item.code === primaryFailure.code
          && item.stage === primaryFailure.stage
          && item.severity === primaryFailure.severity
          && item.file === primaryFailure.file
        );
        if (primaryIndex > 0) {
          facts.failures.unshift(facts.failures.splice(primaryIndex, 1)[0]);
        }
      }
      while (facts.failures.length > 1 && estimateBytes(facts) > maxBytes) {
        facts.failures.pop();
        facts.compaction.omittedFailures++;
      }
    }
    return facts;
  }

  function compactSessionSettlementFacts(runs = [], options = {}) {
    const sanitize = options.sanitize instanceof Function ? options.sanitize : cloneValue;
    const measure = options.estimateBytes instanceof Function ? options.estimateBytes : estimateBytes;
    const maxDetailBytes = Number.isFinite(options.maxDetailBytes)
      ? Math.max(0, options.maxDetailBytes)
      : SESSION_SETTLEMENT_DETAIL_MAX_BYTES;
    const entries = (Array.isArray(runs) ? runs : [])
      .filter(run => run?.id && (
        (run.settlement && typeof run.settlement === 'object')
        || (run.settlementFacts && typeof run.settlementFacts === 'object')
      ))
      .map((run, index) => ({
        id: run.id,
        protected: run.status === 'running'
          || run.trackedChangeStatus === 'pending'
          || run.trackedChangeStatus === 'needs_review'
          || index === runs.length - 1,
        facts: sanitize(run.settlement && typeof run.settlement === 'object'
          ? run.settlement
          : run.settlementFacts)
      }));
    const detailBytes = () => entries.reduce((total, entry) =>
      total + measure(entry.facts.fileSettlements || []), 0);
    const candidates = [
      ...entries.filter(entry => !entry.protected),
      ...entries.filter(entry => entry.protected)
    ];
    for (const entry of candidates) {
      if (detailBytes() <= maxDetailBytes) break;
      compactSettlementFileDetails(entry.facts, () => detailBytes() <= maxDetailBytes);
    }
    return new Map(entries.map(entry => [entry.id, entry.facts]));
  }

  function compactSettlementFileDetails(facts, budgetSatisfied) {
    const files = Array.isArray(facts?.fileSettlements) ? [...facts.fileSettlements] : [];
    files.sort((left, right) => importance(left) - importance(right)
      || String(left?.path || '').localeCompare(String(right?.path || '')));
    const omitted = {
      failureOrRecovery: positive(facts?.compaction?.omittedFileSettlements?.failureOrRecovery),
      changed: positive(facts?.compaction?.omittedFileSettlements?.changed),
      unchangedOrUnknown: positive(facts?.compaction?.omittedFileSettlements?.unchangedOrUnknown)
    };
    while (files.length && !budgetSatisfied()) {
      omitted[category(files.shift())]++;
      facts.fileSettlements = [...files].sort((left, right) =>
        String(left?.path || '').localeCompare(String(right?.path || '')));
      facts.compaction = { ...(facts.compaction || {}), omittedFileSettlements: omitted };
    }
  }

  function projectRunSettlement(run = {}) {
    const storedFacts = run.settlement && typeof run.settlement === 'object'
      ? run.settlement
      : run.settlementFacts;
    const facts = storedFacts && typeof storedFacts === 'object'
      ? compactSettlementFacts(storedFacts)
      : null;
    const primaryFailure = selectPrimaryFailure(facts?.failures || []);
    const status = text(run.trackedChangeStatus);
    const actionable = status === 'pending' || status === 'needs_review';
    const terminal = status === 'accepted' || status === 'rejected';
    const payload = run.recoveryPayload && typeof run.recoveryPayload === 'object'
      ? run.recoveryPayload
      : run;
    const tracked = hasItems(payload.undoTrackedChanges);
    const anyRecovery = tracked
      || hasItems(payload.undoOperations)
      || hasItems(payload.undoBaseFiles)
      || hasItems(payload.undoExpectedFiles)
      || hasItems(payload.appliedOperations);
    const canAccept = actionable && tracked;
    const canUndo = !terminal
      && run.undoStatus !== 'applied'
      && (actionable ? anyRecovery : (!status && anyRecovery));
    const failureTerminalState = normalizeTerminalState(primaryFailure?.terminalState);
    return {
      changedDocument: projectDocumentEffect(facts?.documentEffect, run.changedDocument),
      primaryFailure,
      failureTerminalState,
      canAccept,
      canUndo,
      canRetry: Boolean(primaryFailure?.retryable),
      requiresWriteReview: Boolean(facts && (facts.documentEffect === 'possibly-changed'
        || facts.evidence?.settled === 'needs-review'
        || facts.failures.some(failure => DefaultFailureReasons.isUnconfirmedWriteFailure?.(failure)))),
      terminalState: failureTerminalState || '',
      actions: { accept: canAccept, undo: canUndo }
    };
  }

  function deriveLegacyProjection(run = {}) {
    return projectRunSettlement({ ...run, settlement: null, settlementFacts: null });
  }

  function normalizeEvidence(value = {}) {
    const evidence = value.evidence && typeof value.evidence === 'object' ? value.evidence : {};
    const legacySave = value.save && typeof value.save === 'object' ? value.save : {};
    const savedCandidate = evidence.saved
      || (legacySave.confidence === 'verified' ? 'verified'
        : legacySave.confidence === 'quiet-observed' ? 'quiet-observed' : '');
    return {
      applied: allowed(evidence.applied, ['none', 'partial', 'complete', 'unknown'], 'unknown'),
      readBack: allowed(evidence.readBack, ['not-attempted', 'exact', 'partial', 'mismatch', 'unavailable'], 'not-attempted'),
      saved: allowed(savedCandidate, ['not-attempted', 'not-required', 'quiet-observed', 'verified', 'failed', 'unavailable'], 'not-attempted'),
      mirrored: normalizeMirror(evidence.mirrored || value.mirror?.state),
      compiled: normalizeCompile(evidence.compiled || value.compile?.state),
      settled: allowed(evidence.settled, ['unsettled', 'partial', 'complete', 'needs-review'], 'unsettled')
    };
  }

  function normalizeFiles(value) {
    return (Array.isArray(value) ? value : []).map(file => ({
      path: safePath(file?.path),
      operationIds: strings(file?.operationIds, 100),
      relatedPaths: strings(file?.relatedPaths, 20).map(safePath).filter(Boolean),
      applied: allowed(file?.applied, ['none', 'partial', 'complete', 'failed', 'unknown'],
        file?.applied === true ? 'complete' : 'unknown'),
      documentEffect: normalizeDocumentEffect(file?.documentEffect),
      readBack: normalizeReadback(file?.readBack),
      recoveryKind: allowed(file?.recoveryKind,
        ['tracked-changes', 'editor-history', 'legacy-baseline', 'mixed', 'none'], 'none'),
      failureCodes: strings(file?.failureCodes, 40)
    })).filter(file => file.path);
  }

  function normalizeFailures(value) {
    return (Array.isArray(value) ? value : []).filter(item => item && typeof item === 'object')
      .map(item => withFailureDiagnostic({
        code: text(item.code).slice(0, 120),
        stage: text(item.stage).slice(0, 40),
        severity: text(item.severity).slice(0, 40),
        userMessage: text(item.userMessage).slice(0, 1000),
        retryable: item.retryable === true,
        nextAction: text(item.nextAction).slice(0, 1000),
        file: safePath(item.file),
        operationType: text(item.operationType).slice(0, 80),
        changedDocument: item.changedDocument === true,
        ...(item.mayHaveMutated === true ? { mayHaveMutated: true } : {}),
        ...(item.evidence?.originalCode === 'native_untracked_undo_pending_changes'
          && item.changedDocument !== true && item.mayHaveMutated !== true && item.evidence.writeStarted !== true
          ? { evidence: { originalCode: 'native_untracked_undo_pending_changes' } } : {}),
        terminalState: normalizeTerminalState(item.terminalState)
      }, item));
  }

  // Diagnostics-only copy of allowlisted failure evidence for the exported
  // writeback summary. `evidence` keeps its narrow semantic role above; no
  // settlement decision reads `diagnostic`. Re-compaction reads the stored copy.
  function withFailureDiagnostic(failure, item) {
    const diagnostic = {};
    for (const source of [item.diagnostic, item.evidence]) {
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      for (const key of ['writeStarted', 'reopenAttempted']) {
        if (typeof source[key] === 'boolean') diagnostic[key] = source[key];
      }
      if (typeof source.elapsedMs === 'number' && Number.isFinite(source.elapsedMs) && source.elapsedMs >= 0) {
        diagnostic.elapsedMs = Math.min(Math.floor(source.elapsedMs), DIAGNOSTIC_ELAPSED_MS_MAX);
      }
      for (const key of ['identityReason', 'firstIdentityReason', 'identityState', 'predecessorCode', 'originalCode']) {
        if (isCodeToken(source[key])) diagnostic[key] = source[key];
      }
    }
    return Object.keys(diagnostic).length ? { ...failure, diagnostic } : failure;
  }

  function withoutFailureDiagnostic(failure) {
    const { diagnostic, ...rest } = failure;
    return rest;
  }

  // Diagnostics-only copy of a post-write save confirmation, kept in the
  // event's own `saveVerification` field because both storage compactors digest
  // an object `detail`. It holds only what AuditRecords.summarizeWriteback
  // reads; nothing renders it and no settlement decision reads it. The raw
  // detail wins; a stored copy is re-compacted on every later save.
  function compactEventSaveVerification(event, normalizeString) {
    if (!isPlainObject(event) || event.kind !== 'technical') return undefined;
    const raw = isSaveVerificationShape(event.detail);
    return compactSaveVerification(raw ? event.detail : event.saveVerification, normalizeString);
  }

  function compactSaveVerification(value, normalizeString) {
    if (!isSaveVerificationShape(value)) return undefined;
    const copy = withoutUndefined({
      ok: typeof value.ok === 'boolean' ? value.ok : undefined,
      state: diagnosticText(value.state, normalizeString),
      signal: diagnosticText(value.signal, normalizeString),
      source: diagnosticText(value.source, normalizeString),
      recovered: typeof value.recovered === 'boolean' ? value.recovered : undefined,
      recoveryReason: diagnosticText(value.recoveryReason, normalizeString),
      primary: isPlainObject(value.primary) ? nonEmpty(withoutUndefined({
        state: diagnosticText(value.primary.state, normalizeString),
        signal: diagnosticText(value.primary.signal, normalizeString)
      })) : undefined,
      zipTiming: compactZipTiming(value.zipTiming, normalizeString),
      ...compactAttempts(value, attempt => withoutUndefined({
        attempt: diagnosticNumber(attempt.attempt),
        result: diagnosticText(attempt.result, normalizeString),
        ...diagnosticNumbers(attempt, ['pauseMs', 'elapsedMs', 'waitMs']),
        zipTiming: compactZipTiming(attempt.zipTiming, normalizeString)
      }))
    });
    return isSaveVerificationShape(copy) ? copy : undefined;
  }

  // snapshotRouter's ZIP `diagnostics`. An endpoint is a URL with the project
  // ID, so only AuditRecords' three export kinds are stored.
  function compactZipTiming(value, normalizeString) {
    if (!isPlainObject(value)) return undefined;
    const copy = withoutUndefined({
      ...diagnosticNumbers(value, ['totalMs', 'timeoutBudgetMs']),
      ...compactAttempts(value, attempt => withoutUndefined({
        endpoint: zipEndpointKind(attempt.endpoint),
        ...diagnosticNumbers(attempt, ['status', 'elapsedMs', 'timeToHeadersMs', 'downloadMs', 'extractMs', 'bytes']),
        error: diagnosticText(attempt.error, normalizeString)
      }))
    });
    return nonEmpty(copy);
  }

  function compactAttempts(value, compactAttempt) {
    if (!Array.isArray(value.attempts)) return {};
    const attempts = value.attempts.filter(isPlainObject);
    return {
      attempts: attempts.slice(0, SAVE_VERIFICATION_ATTEMPT_LIMIT).map(compactAttempt),
      attemptsTruncated: attempts.length > SAVE_VERIFICATION_ATTEMPT_LIMIT || value.attemptsTruncated === true
        ? true : undefined
    };
  }

  // Same shape check as AuditRecords.isSaveVerificationDetail.
  function isSaveVerificationShape(value) {
    return isPlainObject(value) && typeof value.state === 'string' && (Array.isArray(value.attempts)
      || typeof value.signal === 'string' || typeof value.source === 'string');
  }

  function zipEndpointKind(value) {
    if (typeof value !== 'string' || !value) return undefined;
    if (ZIP_ENDPOINT_KINDS.includes(value)) return value;
    if (/\/project\/[^/?#]+\/download\/zip(?:[/?#]|$)/i.test(value)) return 'project-download-zip';
    if (/\/download\/project\/[^/?#]+(?:[/?#]|$)/i.test(value)) return 'download-project';
    return 'other';
  }

  // URLs go first, then the caller's stored-text redaction and the bound.
  function diagnosticText(value, normalizeString) {
    if (typeof value !== 'string') return undefined;
    const withoutUrls = value.replace(URL_PATTERN, '[url]');
    const text = typeof normalizeString === 'function' ? normalizeString(withoutUrls) : withoutUrls;
    if (typeof text !== 'string' || !text) return undefined;
    return text.length > SAVE_VERIFICATION_TEXT_MAX_CHARS
      ? text.slice(0, SAVE_VERIFICATION_TEXT_MAX_CHARS - 1) + '…' : text;
  }

  function diagnosticNumbers(value, keys) {
    return Object.fromEntries(keys.map(key => [key, diagnosticNumber(value[key])]));
  }

  function diagnosticNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  }

  function withoutUndefined(value) {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
  }

  function nonEmpty(value) {
    return Object.keys(value).length ? value : undefined;
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  // Same rule as AuditRecords' export tokens: a letter, then letters, digits,
  // `_` or `-`. No `.` or `:` (file names, hosts, ports, URNs), and no run of
  // 16+ hex characters or UUID anywhere (prefixed document or project IDs).
  function isCodeToken(value) {
    return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(value) && !/[a-f0-9]{16}/i.test(value)
      && !/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i.test(value);
  }

  function normalizeDocumentEffect(value) {
    return allowed(value === 'possible' ? 'possibly-changed' : text(value),
      ['unchanged', 'changed', 'possibly-changed', 'unknown'], 'unknown');
  }

  function normalizeReadback(value) {
    if (value === 'match') return 'exact';
    if (value === 'missing' || value === 'unknown') return 'unavailable';
    return allowed(value, ['not-attempted', 'exact', 'mismatch', 'unavailable'], 'not-attempted');
  }

  function normalizeMirror(value) {
    if (value === 'not_started' || !value) return 'not-attempted';
    if (value === 'pending') return 'not-attempted';
    return allowed(value, ['not-attempted', 'complete', 'partial', 'failed', 'unknown'], 'unknown');
  }

  function normalizeCompile(value) {
    if (value === 'success' || value === 'completed') return 'succeeded';
    if (value === 'not_started' || !value) return 'not-attempted';
    return allowed(value, ['not-attempted', 'succeeded', 'failed', 'unknown'], 'unknown');
  }

  function normalizeAvailability(value = {}) {
    return {
      trackedChanges: value?.trackedChanges === true,
      editorHistory: value?.editorHistory === true,
      legacyBaseline: value?.legacyBaseline === true
    };
  }

  function normalizeDisposition(value = {}) {
    return Object.fromEntries(RECOVERY_FIELDS.map(field => [
      field, value?.[field] === 'clear' ? 'clear' : 'preserve'
    ]));
  }

  function normalizeCompaction(value = {}) {
    const omitted = value.omittedFileSettlements || {};
    return {
      omittedFileSettlements: {
        failureOrRecovery: positive(omitted.failureOrRecovery),
        changed: positive(omitted.changed),
        unchangedOrUnknown: positive(omitted.unchangedOrUnknown)
      },
      omittedFailures: positive(value.omittedFailures)
    };
  }

  function projectDocumentEffect(effect, legacy) {
    if (effect === 'changed') return true;
    if (effect === 'unchanged') return false;
    if (effect === 'possibly-changed' || effect === 'unknown') return null;
    return legacy === true ? true : legacy === false ? false : null;
  }

  function category(file = {}) {
    if (file.failureCodes?.length || (file.recoveryKind && file.recoveryKind !== 'none')) return 'failureOrRecovery';
    return file.documentEffect === 'changed' || file.documentEffect === 'possibly-changed'
      ? 'changed'
      : 'unchangedOrUnknown';
  }

  function importance(file) {
    const value = category(file);
    return value === 'unchangedOrUnknown' ? 1 : value === 'changed' ? 2 : 3;
  }

  function compactFailure(item = {}) {
    const { userMessage, nextAction, ...compact } = item;
    return compact;
  }

  function selectPrimaryFailure(failures) {
    const select = DefaultFailureReasons?.selectPrimaryWritebackFailure || DefaultFailureReasons?.selectPrimaryFailure;
    return select instanceof Function
      ? select(failures)
      : failures[0] || null;
  }

  function normalizeTerminalState(value) {
    return allowed(text(value), ['failed', 'blocked', 'degraded', 'needs_review'], null);
  }

  function safePath(value) {
    const path = text(value).replace(/\\/g, '/');
    if (!path || path.startsWith('/') || /^[A-Za-z]:\//.test(path) || path.split('/').includes('..')) return '';
    return path.slice(0, 300);
  }

  function strings(value, limit) {
    return (Array.isArray(value) ? value : []).map(text).filter(Boolean).slice(0, limit);
  }

  function hasItems(value) {
    return Array.isArray(value)
      ? value.length > 0
      : Boolean(value && typeof value === 'object' && Object.keys(value).length);
  }

  function estimateBytes(value) {
    const serialized = JSON.stringify(value);
    return typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(serialized).length
      : serialized.length * 2;
  }

  function cloneValue(value) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (_error) {
      return {};
    }
  }

  function allowed(value, values, fallback) {
    return values.includes(value) ? value : fallback;
  }

  function positive(value) {
    return Math.max(0, Number(value) || 0);
  }

  function text(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  return {
    RECOVERY_FIELDS,
    SESSION_SETTLEMENT_DETAIL_MAX_BYTES,
    SETTLEMENT_FACTS_MAX_BYTES,
    compactEventSaveVerification,
    compactSaveVerification,
    compactSessionSettlementFacts,
    compactSettlementFacts,
    deriveLegacyProjection,
    projectRunSettlement
  };
});
