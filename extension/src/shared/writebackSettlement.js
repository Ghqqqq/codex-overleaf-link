(function initCodexOverleafWritebackSettlement(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./failureReasons'),
      require('./settlementFacts'),
      require('./writebackEvidenceProjection'),
      require('./writebackOperationEvidence'),
      require('./undoOperations')
    );
  } else {
    root.CodexOverleafModuleRegistry.define('WritebackSettlement', [
      'FailureReasons',
      'SettlementFacts',
      'WritebackEvidenceProjection',
      'WritebackOperationEvidence',
      'UndoOperations'
    ], factory);
  }
})(typeof window !== 'undefined' ? window : globalThis, function writebackSettlementFactory(
  DefaultFailureReasons,
  SettlementFacts,
  EvidenceProjection,
  OperationEvidence,
  UndoOperations
) {
  'use strict';

  const SETTLEMENT_FACTS_MAX_BYTES = SettlementFacts.SETTLEMENT_FACTS_MAX_BYTES;
  const RECOVERY_FIELDS = SettlementFacts.RECOVERY_FIELDS;
  const compactSettlementFacts = SettlementFacts.compactSettlementFacts;
  function projectRunSettlement(run = {}) {
    const projection = SettlementFacts.projectRunSettlement(run);
    const undoUnavailable = UndoOperations.getUndoUnavailableFiles(run);
    if (!undoUnavailable.length) return projection;
    const payload = UndoOperations.withAvailableUndo(run.recoveryPayload || run);
    // Forward receipts remain audit evidence, not fallback Undo authority for
    // a run whose inverse checkpoint could not be safely composed.
    const available = SettlementFacts.projectRunSettlement({ ...run,
      recoveryPayload: { ...payload, appliedOperations: [] } });
    return { ...projection, canUndo: available.canUndo, undoUnavailable,
      actions: { ...projection.actions, undo: available.canUndo } };
  }
  const deriveLegacyProjection = SettlementFacts.deriveLegacyProjection;
  const aggregateFileSettlements = EvidenceProjection.aggregateFileSettlements;
  const deriveAppliedEvidence = EvidenceProjection.deriveAppliedEvidence;
  const deriveApplyResultReadbacks = EvidenceProjection.deriveApplyResultReadbacks;
  const deriveDocumentEffect = EvidenceProjection.deriveDocumentEffect;
  const deriveReadbackEvidence = EvidenceProjection.deriveReadbackEvidence;
  const normalizeFileReadbackEvidence = EvidenceProjection.normalizeFileReadbackEvidence;
  const normalizeFailure = OperationEvidence.normalizeFailure;
  const normalizeOperationEvidence = OperationEvidence.normalizeOperationEvidence;
  const normalizeTrackedChanges = OperationEvidence.normalizeTrackedChanges;
  const ACCEPT_NEEDS_REVIEW_CODES = new Set([
    'tracked_changes_remain',
    'accept_not_verified',
    'tracked_changes_created_unexpectedly',
    'accept_replay_created_tracked_changes',
    'write_observed_mismatch'
  ]);
  const REJECT_NEEDS_REVIEW_CODES = new Set([
    'undo_not_verified',
    'undo_operation_failed',
    'undo_reviewing_restore_unverified',
    'tracked_change_nodes_not_identified',
    'tracked_changes_remain',
    'write_observed_mismatch'
  ]);
  const CONTENT_FAILURE_CATALOG = {
    project_snapshot_unavailable: {
      stage: 'context', severity: 'error', defaultRetryable: true,
      fallbackUserMessage: 'Codex could not read the Overleaf project snapshot.',
      fallbackNextAction: 'Refresh Overleaf, then rerun the task.'
    },
    selected_context_unresolved: {
      stage: 'context', severity: 'warning', defaultRetryable: true,
      fallbackUserMessage: 'Codex could not resolve the requested selection or context.',
      fallbackNextAction: 'Select the target again or specify the file/section explicitly.'
    },
    codex_no_usable_result: {
      stage: 'codex', severity: 'error', defaultRetryable: true,
      fallbackUserMessage: 'Local Codex returned no usable final report or operations.',
      fallbackNextAction: 'Open Technical Details and resolve the local Codex error.'
    },
    codex_project_locked: {
      stage: 'codex', severity: 'blocked', defaultRetryable: true,
      fallbackUserMessage: 'Another Codex task is already running for this Overleaf project.',
      fallbackNextAction: 'Wait for the active task to finish, or cancel it before retrying.'
    },
    storage_quota_exceeded: {
      stage: 'storage', severity: 'warning', defaultRetryable: true,
      fallbackUserMessage: 'Browser storage quota was exceeded.',
      fallbackNextAction: 'Clear old run history or reduce attachments.'
    },
    native_bridge_unavailable: {
      stage: 'native', severity: 'blocked', defaultRetryable: true,
      fallbackUserMessage: 'Extension cannot connect to the Codex native host.',
      fallbackNextAction: 'Run install-native or reload the extension.'
    },
    undo_not_verified: {
      stage: 'undo', severity: 'warning', defaultRetryable: true,
      fallbackUserMessage: 'Undo ran, but Codex could not prove the file returned to pre-run content.',
      fallbackNextAction: 'Inspect the file manually before continuing.'
    },
    accept_not_verified: {
      stage: 'accept', severity: 'warning', defaultRetryable: true,
      fallbackUserMessage: 'Accept appeared to run but Codex could not prove final content/state.',
      fallbackNextAction: 'Inspect Overleaf Reviewing before continuing.'
    }
  };
  const ACCEPT_DIAGNOSTIC_TITLE_KEYS = Object.freeze({
    editorUndo: 'runAcceptTrackedStepEditorUndo',
    modeBefore: 'runAcceptTrackedStepModeBefore',
    forceEditing: 'runAcceptTrackedStepForceEditing',
    replayStart: 'runAcceptTrackedStepReplayStart',
    replayDone: 'runAcceptTrackedStepReplayDone',
    restoreReviewing: 'runAcceptTrackedStepRestoreReviewing'
  });

  function settle(input = {}) {
    const operationEvidence = normalizeOperationEvidence(input.operations, input.applyResult);
    const readbacks = input.readbacks === undefined
      ? deriveApplyResultReadbacks(input.applyResult)
      : input.readbacks;
    const fileSettlements = aggregateFileSettlements(operationEvidence, readbacks);
    const failures = operationEvidence.flatMap(entry => entry.failures);
    const failureReasons = input.failureReasons || DefaultFailureReasons;
    const primaryFailure = selectPrimaryFailure(failures, failureReasons);
    const documentEffect = deriveDocumentEffect(operationEvidence);
    const recovery = preserveRecovery();
    const facts = compactSettlementFacts({
      schemaVersion: 1,
      documentEffect,
      evidence: {
        applied: deriveAppliedEvidence(input.operations, operationEvidence),
        readBack: deriveReadbackEvidence(fileSettlements, readbacks),
        saved: normalizeSaveEvidence(input.saveVerification).confidence,
        mirrored: normalizeMirrorEvidence(input.mirror),
        compiled: normalizeCompileEvidence(input.compile),
        settled: deriveSettledEvidence(primaryFailure, fileSettlements)
      },
      fileSettlements,
      failures,
      recoveryAvailability: deriveRecoveryAvailability(input.recovery, operationEvidence),
      recoveryDisposition: projectRecoveryDisposition(recovery),
      capturedAt: normalizeTimestamp(input.capturedAt)
    });
    return {
      schemaVersion: 1,
      statePatch: {},
      recovery,
      facts
    };
  }

  function normalizeSaveEvidence(value = {}) {
    if (value?.state === 'verified_saved') {
      return { state: 'verified_saved', confidence: 'verified' };
    }
    if (value?.state === 'verified_quiet' || (value?.ok === true && !value?.state)) {
      return { state: 'verified_quiet', confidence: 'quiet-observed' };
    }
    const state = normalizeText(value?.state);
    if (state === 'not_required' || state === 'not-required') {
      return { state, confidence: 'not-required' };
    }
    if (state === 'unavailable') {
      return { state, confidence: 'unavailable' };
    }
    if (value?.ok === false) {
      return { state: state || 'failed', confidence: 'failed' };
    }
    if (!state) {
      return { state: 'not_started', confidence: 'not-attempted' };
    }
    return {
      state,
      confidence: 'unavailable'
    };
  }

  function normalizeAuxiliaryEvidence(value = {}) {
    if (!value || typeof value !== 'object') {
      return { state: 'not_started' };
    }
    return {
      state: normalizeText(value.state || value.status) || 'unknown',
      reason: normalizeText(value.reason)
    };
  }

  function normalizeMirrorEvidence(value = {}) {
    const state = normalizeText(value?.state || value?.status);
    if (state === 'pending') return 'not-attempted';
    return ['not-attempted', 'complete', 'partial', 'failed', 'unknown'].includes(state)
      ? state
      : (state === 'not_started' || !state ? 'not-attempted' : 'unknown');
  }

  function normalizeCompileEvidence(value = {}) {
    const state = normalizeText(value?.state || value?.status);
    if (state === 'success' || state === 'completed') return 'succeeded';
    return ['not-attempted', 'succeeded', 'failed', 'unknown'].includes(state)
      ? state
      : (state === 'not_started' || !state ? 'not-attempted' : 'unknown');
  }

  // A Retry sync re-settles only the files it replays: merge them over the run's original facts.
  function mergeRetrySettlement(previous, retryFacts, failureReasons = DefaultFailureReasons) {
    return mergeRetryOutcome(previous, retryFacts, { failureReasons }).facts;
  }

  function withholdAmbiguousRetry(previous, operations) {
    const code = 'ambiguous_retry_history';
    const skipped = operations.map(operation => ({ operation, result: { ok: false, code, changedDocument: false } }));
    const blocked = settle({ operations, applyResult: { skipped } }).facts;
    if (!previous) return blocked;
    const files = new Map((previous.fileSettlements || []).map(file => [file.path, file]));
    for (const file of blocked.fileSettlements) {
      const original = files.get(file.path);
      files.set(file.path, original ? { ...original, applied: original.applied === 'complete' ? 'partial' : original.applied,
        failureCodes: [...new Set([code, ...(original.failureCodes || [])])] } : file);
    }
    return compactSettlementFacts({ ...previous, fileSettlements: [...files.values()],
      failures: [...blocked.failures, ...(previous.failures || [])],
      evidence: { ...previous.evidence, applied: previous.evidence?.applied === 'complete' ? 'partial' : previous.evidence?.applied,
        settled: previous.evidence?.settled === 'needs-review' ? 'needs-review' : 'partial' } });
  }

  function retrySteps(operations, receipt) {
    const entries = [...(receipt?.applied || []), ...(receipt?.skipped || [])];
    const steps = new Map();
    for (const [sequence, { path, type }] of operations.entries()) {
      const matches = entries.filter(({ operation }) => operation?.path === path && operation.type === type
        && (operation.sequence === sequence || (operation.sequence === undefined
          && operations.filter(item => item.path === path).length === 1)));
      const result = matches.length === 1 && matches[0].result;
      if (result?.confirmOnly) continue;
      if (!steps.has(path)) steps.set(path, []);
      steps.get(path).push(result ? type : null);
    }
    return steps;
  }

  function mergeRetryOutcome(previous, retryFacts, { operations, receipt, failureReasons = DefaultFailureReasons } = {}) {
    if (!retryFacts || typeof retryFacts !== 'object') return { facts: previous || null, unresolved: previous?.failures || [] };
    if (!previous || typeof previous !== 'object') return { facts: retryFacts, unresolved: [] };
    const retried = new Map((retryFacts.fileSettlements || []).map(file => [file.path, file]));
    const coverage = operations ? retrySteps(operations, receipt)
      : new Map([...retried].map(([path, file]) => [path, file.operationIds?.length ? ['unknown'] : []]));
    const unresolved = (previous.failures || []).filter(failure => {
      const step = coverage.get(failure.file)?.shift();
      const type = failure.operationType === 'retry-edit' ? 'edit' : failure.operationType;
      return !step || (step !== 'unknown' && type && type !== step);
    });
    const fileSettlements = [...(previous.fileSettlements || []).map(file => {
      const retry = retried.get(file.path);
      if (!retry) return file;
      const merged = file.documentEffect === 'changed' && retry.documentEffect === 'unchanged'
        ? { ...file, applied: retry.applied === 'failed' ? 'partial' : retry.applied,
          readBack: retry.readBack, failureCodes: retry.failureCodes } : retry;
      const pending = unresolved.filter(failure => failure.file === file.path);
      return !pending.length ? merged : { ...merged, applied: merged.applied === 'complete' ? 'partial' : merged.applied,
        failureCodes: [...new Set([...(merged.failureCodes || []), ...pending.map(failure => failure.code)])] };
    }),
      ...[...retried.values()].filter(file => !(previous.fileSettlements || []).some(old => old.path === file.path))];
    const failures = [...(retryFacts.failures || []), ...unresolved];
    const all = (key, value) => fileSettlements.every(file => file[key] === value);
    const any = (key, value) => fileSettlements.some(file => file[key] === value);
    const incomplete = failures.length || previous.compaction?.omittedFailures;
    const applied = !incomplete && all('applied', 'complete') ? 'complete'
      : any('applied', 'complete') || any('applied', 'partial') ? 'partial' : 'none';
    const settled = deriveSettledEvidence(selectPrimaryFailure(failures, failureReasons), fileSettlements);
    const facts = compactSettlementFacts({ ...previous, fileSettlements, failures, documentEffect: retryFacts.documentEffect === 'changed' ? 'changed' : previous.documentEffect,
      evidence: { ...previous.evidence, saved: retryFacts.evidence?.saved || previous.evidence?.saved,
        applied,
        readBack: all('readBack', 'exact') ? 'exact' : any('readBack', 'mismatch') ? 'mismatch' : 'partial',
        settled: incomplete && settled === 'complete' ? 'partial' : settled },
      capturedAt: retryFacts.capturedAt || previous.capturedAt });
    return { facts, unresolved };
  }

  function deriveSettledEvidence(primaryFailure, fileSettlements = []) {
    if (primaryFailure?.terminalState === 'needs_review' || DefaultFailureReasons.isUnconfirmedWriteFailure?.(primaryFailure)
      || fileSettlements.some(file => file.readBack === 'mismatch')) {
      return 'needs-review';
    }
    if (primaryFailure) return 'partial';
    return 'complete';
  }

  function deriveRecoveryAvailability(recovery = {}, operationEvidence = []) {
    const value = recovery && typeof recovery === 'object' ? recovery : {};
    return {
      trackedChanges: hasItems(value.undoTrackedChanges)
        || operationEvidence.some(entry => entry.trackedChanges.length > 0),
      editorHistory: hasItems(value.undoOperations)
        || hasItems(value.appliedOperations)
        || operationEvidence.some(entry => entry.undoIds.length > 0),
      legacyBaseline: hasItems(value.undoBaseFiles)
        || hasItems(value.undoExpectedFiles)
        || operationEvidence.some(entry => entry.baseAvailable || entry.expectedAvailable)
    };
  }

  function projectRecoveryDisposition(recovery = {}) {
    return Object.fromEntries(RECOVERY_FIELDS.map(field => [
      field,
      recovery[field]?.kind === 'clear' ? 'clear' : 'preserve'
    ]));
  }

  function hasItems(value) {
    if (Array.isArray(value)) return value.length > 0;
    return Boolean(value && typeof value === 'object' && Object.keys(value).length);
  }

  function settlePostNavigation(input = {}) {
    if (input.navigation?.occurred !== true) return null;
    if (input.navigation?.identityGuardFailed === true) {
      return 'abandoned_after_navigation';
    }
    const skipped = collectRunResultSkipped(input.runResult);
    if (skipped.some(entry => {
      const code = entry?.result?.code || entry?.result?.failure?.code || entry?.failure?.code;
      return code === 'aborted_project_changed' || code === 'editor_project_id_unavailable';
    })) {
      return 'abandoned_after_navigation';
    }
    if (input.runResult?.hasSkippedOperations === true || skipped.length > 0) {
      return 'needs_review_after_navigation';
    }
    return 'background_completed';
  }

  function collectRunResultSkipped(value = {}) {
    return [
      ...(Array.isArray(value?.applied?.skipped) ? value.applied.skipped : []),
      ...(Array.isArray(value?.skipped) ? value.skipped : [])
    ].filter(Boolean);
  }

  function settleTrackedChangeLifecycle(input = {}) {
    const kind = input.kind === 'reject' ? 'reject' : 'accept';
    const failures = collectFailuresFromResult(input.result, input.failureReasons);
    const primary = selectPrimaryFailure(failures, input.failureReasons);
    if (primary?.terminalState === 'blocked' || primary?.severity === 'blocked') {
      return {
        decision: 'blocked',
        statePatch: {},
        recovery: preserveRecovery(),
        facts: {
          documentEffect: primary?.changedDocument === true ? 'possibly-changed' : 'unknown',
          failures,
          evidence: { settled: 'needs-review' },
          recoveryAvailability: deriveRecoveryAvailability(input.run),
          recoveryDisposition: projectRecoveryDisposition(preserveRecovery())
        }
      };
    }
    const successful = isSuccessfulTrackedChangeSettlement(input.result);
    const reviewCodes = kind === 'accept' ? ACCEPT_NEEDS_REVIEW_CODES : REJECT_NEEDS_REVIEW_CODES;
    // Both actions cover every targeted file. Partial success must retain
    // the original recovery material for unresolved siblings.
    const incomplete = collectRunResultSkipped(input.result).length > 0
      || input.result?.ok === false
      || (kind === 'reject' && UndoOperations.getUndoUnavailableFiles(input.run).length > 0);
    const needsReview = incomplete || !successful || failures.some(failure =>
      failure.terminalState === 'needs_review' || reviewCodes.has(failure.code)
    );
    const status = needsReview ? 'needs_review' : kind === 'accept' ? 'accepted' : 'rejected';
    return {
      decision: status,
      statePatch: { trackedChangeStatus: status },
      recovery: status === 'accepted' || status === 'rejected'
        ? terminalTrackedChangeRecovery()
        : preserveRecovery(),
      facts: {
        documentEffect: failures.some(failure => failure?.changedDocument === true)
          ? 'possibly-changed'
          : 'unknown',
        failures,
        evidence: { settled: needsReview ? 'needs-review' : 'complete' },
        recoveryAvailability: deriveRecoveryAvailability(input.run),
        recoveryDisposition: projectRecoveryDisposition(
          status === 'accepted' || status === 'rejected'
            ? terminalTrackedChangeRecovery()
            : preserveRecovery()
        )
      }
    };
  }

  function transitionTrackedChangeStatus(status) {
    const recovery = status === 'accepted' || status === 'rejected'
      ? terminalTrackedChangeRecovery()
      : preserveRecovery();
    return {
      statePatch: { trackedChangeStatus: status },
      recovery,
      facts: {
        evidence: { settled: status === 'needs_review' ? 'needs-review' : 'complete' },
        recoveryDisposition: projectRecoveryDisposition(recovery)
      }
    };
  }

  function settleLegacyUndo(input = {}) {
    const status = input.status === 'applied'
      && !UndoOperations.getUndoUnavailableFiles(input.run).length
      && isUndoResultEffectivelyApplied(input.run, input.result, input.run?.undoOperations) ? 'applied' : 'partial';
    const recovery = preserveRecovery();
    return {
      statePatch: { undoStatus: status },
      recovery,
      facts: {
        documentEffect: status === 'applied' ? 'changed' : 'possibly-changed',
        failures: collectFailuresFromResult(input.result, input.failureReasons),
        evidence: { settled: status === 'applied' ? 'complete' : 'needs-review' },
        recoveryAvailability: deriveRecoveryAvailability(input.run),
        recoveryDisposition: projectRecoveryDisposition(recovery)
      }
    };
  }

  function transitionPostNavigationStatus(input = {}) {
    const status = normalizeText(input.status);
    const recovery = preserveRecovery();
    return {
      statePatch: {
        status,
        statusText: normalizeText(input.statusText),
        finishedAt: normalizeText(input.finishedAt)
      },
      recovery,
      facts: {
        evidence: {
          settled: status === 'background_completed' ? 'complete' : 'needs-review'
        },
        recoveryDisposition: projectRecoveryDisposition(recovery)
      }
    };
  }

  function applySettlementTransition(currentRun = {}, settlementResult = {}) {
    const next = cloneValue(currentRun);
    const patch = settlementResult.statePatch && typeof settlementResult.statePatch === 'object'
      ? settlementResult.statePatch
      : {};
    Object.assign(next, cloneValue(patch));
    const recovery = settlementResult.recovery || {};
    for (const field of RECOVERY_FIELDS) {
      const disposition = recovery[field] || { kind: 'preserve' };
      if (disposition.kind === 'clear') {
        next[field] = Array.isArray(next[field]) ? [] : '';
      } else if (disposition.kind === 'replace') {
        next[field] = cloneValue(disposition.value);
      }
    }
    if (next.undoStatus === 'applied' || next.trackedChangeStatus === 'rejected') Object.assign(next, { saveCheck: null, retryWriteback: null });
    if (settlementResult.facts) {
      const existingSettlement = next.settlement && typeof next.settlement === 'object'
        ? next.settlement
        : next.settlementFacts;
      next.settlement = compactSettlementFacts({
        ...(existingSettlement && typeof existingSettlement === 'object' ? existingSettlement : {}),
        ...settlementResult.facts,
        evidence: {
          ...(existingSettlement?.evidence || {}),
          ...(settlementResult.facts.evidence || {})
        },
        recoveryAvailability: {
          ...(existingSettlement?.recoveryAvailability || {}),
          ...(settlementResult.facts.recoveryAvailability || {})
        },
        recoveryDisposition: {
          ...(existingSettlement?.recoveryDisposition || {}),
          ...(settlementResult.facts.recoveryDisposition || {})
        }
      });
      delete next.settlementFacts;
    }
    return next;
  }

  function attachUndoNotVerifiedFailure(run, result, options = {}) {
    if (!result || typeof result !== 'object' || result.ok === false) return result;
    if (Array.isArray(result.skipped) && result.skipped.length > 0) return result;
    const expectedFiles = Array.isArray(run?.undoExpectedFiles) ? run.undoExpectedFiles : [];
    if (!expectedFiles.length || isUndoVerifiedContentMatching(run, result, options)) return result;
    const path = expectedFiles.find(entry => typeof entry?.path === 'string')?.path || '';
    appendSyntheticFailure(result, options.buildFailure?.('undo_not_verified', { path, type: 'undo' }, {
      changedDocument: true,
      terminalState: 'needs_review',
      evidence: { undoApplied: true, verified: false, expectedFileCount: expectedFiles.length }
    }), path, 'undo_not_verified', 'undo');
    return result;
  }

  function isUndoVerifiedContentMatching(run, result, options = {}) {
    const expectedByPath = new Map((run?.undoExpectedFiles || [])
      .filter(file => typeof file?.path === 'string' && typeof file?.content === 'string')
      .map(file => [normalizeSettlementPath(file.path), file.content])
      .filter(([path]) => path));
    if (!expectedByPath.size) return true;
    const postByPath = new Map((Array.isArray(options?.postFiles) ? options.postFiles : [])
      .filter(file => typeof file?.path === 'string' && typeof file?.content === 'string')
      .map(file => [normalizeSettlementPath(file.path), file.content]));
    const applied = Array.isArray(result?.applied) ? result.applied : [];
    return Array.from(expectedByPath).every(([path, expected]) =>
      applied.some(entry => isVerifiedUndoEntryForPath(entry, path, expected, postByPath.get(path)))
    );
  }

  function isUndoResultEffectivelyApplied(run, result, undoOperations = []) {
    if (result?.saveVerification?.ok === false || result?.receiptUnconfirmed === true) return false;
    if (!result?.skipped?.length) return result?.ok === true;
    const expectedByPath = new Map((run?.undoExpectedFiles || [])
      .filter(file => file?.path && typeof file.content === 'string')
      .map(file => [normalizeSettlementPath(file.path), file.content])
      .filter(([path]) => path));
    if (!expectedByPath.size) return false;
    const editPaths = Array.from(new Set((Array.isArray(undoOperations) ? undoOperations : [])
      .filter(operation =>
        operation?.type === 'edit'
        && operation.path
        && expectedByPath.has(normalizeSettlementPath(operation.path))
      )
      .map(operation => normalizeSettlementPath(operation.path))));
    return editPaths.length > 0 && editPaths.every(path => (result.applied || []).some(item =>
      isVerifiedUndoEntryForPath(item, path, expectedByPath.get(path))
    ));
  }

  function isVerifiedUndoEntryForPath(entry, path, expectedContent, postContent) {
    const inner = entry?.result || {};
    if (inner.ok === false) return false;
    const normalizedPath = normalizeSettlementPath(path);
    const operationPath = normalizeSettlementPath(entry?.operation?.path);
    if (entry?.operation?.type === 'edit' && operationPath === normalizedPath) {
      return inner.verifiedContent === expectedContent;
    }
    const trackedPath = normalizeSettlementPath(entry?.trackedChange?.path);
    if (trackedPath !== normalizedPath) return false;
    const key = String(entry?.trackedChange?.key || '');
    if (['overleaf-review-reject', 'overleaf-review-reject-sweep'].includes(inner.method))
      return /^(?:id:|pos:|sig:)/.test(key) && inner.verified === true
        && inner.verifiedContent === expectedContent;
    if (key === `editor-undo:${normalizedPath}`) {
      return inner.method === 'overleaf-editor-undo'
        && inner.verified === true
        && inner.verifiedContent === expectedContent;
    }
    if (key === `snapshot-undo:${normalizedPath}`) {
      if (inner.verifiedContent === expectedContent) return true;
      const proof = inner.undoRebaseProof, before = proof?.beforeUndoContent;
      if (inner.verified !== true || proof?.version !== 1
        || normalizeSettlementPath(proof.path) !== normalizedPath
        || typeof before !== 'string' || typeof postContent !== 'string' || !postContent
        || typeof inner.verifiedContent !== 'string') return false;
      // The page observed prefix + post + suffix before Undo. Prove that only
      // this run's post-image became its pre-image, preserving both envelopes.
      const start = before.indexOf(postContent);
      if (start < 0 || before.indexOf(postContent, start + 1) >= 0) return false;
      return inner.verifiedContent === before.slice(0, start) + expectedContent
        + before.slice(start + postContent.length);
    }
    return false;
  }
  function normalizeSettlementPath(value) {
    return String(value || '')
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(/^\/+|\/+$/g, '');
  }
  function attachAcceptNotVerifiedFailure(run, result, options = {}) {
    if (!result || typeof result !== 'object' || result.ok === false) return result;
    if (Array.isArray(result.skipped) && result.skipped.length > 0) return result;
    if (isAcceptResultEffectivelyVerified(run, result)) return result;
    const expectedFiles = Array.isArray(run?.undoExpectedFiles) ? run.undoExpectedFiles : [];
    const path = expectedFiles.find(entry => typeof entry?.path === 'string')?.path
      || (run?.undoTrackedChanges || []).find(change => typeof change?.path === 'string')?.path
      || '';
    appendSyntheticFailure(result, options.buildFailure?.('accept_not_verified', { path, type: 'accept' }, {
      changedDocument: true,
      terminalState: 'needs_review',
      evidence: {
        acceptApplied: true,
        verified: false,
        expectedFileCount: expectedFiles.length,
        trackedChangeCount: Array.isArray(run?.undoTrackedChanges) ? run.undoTrackedChanges.length : 0
      }
    }), path, 'accept_not_verified', 'accept');
    return result;
  }

  function isAcceptResultEffectivelyVerified(run, result) {
    if (!result || typeof result !== 'object') return true;
    const expectedFiles = Array.isArray(run?.undoExpectedFiles) ? run.undoExpectedFiles : [];
    if (!expectedFiles.length || result.verified === true) return true;
    const trackedChanges = Array.isArray(run?.undoTrackedChanges) ? run.undoTrackedChanges : [];
    if (!trackedChanges.length) return true;
    const applied = Array.isArray(result.applied) ? result.applied : [];

    // The current Accept lifecycle first removes this run's tracked writeback,
    // then replays each changed file in Editing mode. Its successful evidence
    // is therefore file-scoped (`accept-replay:<path>`), while
    // `undoTrackedChanges` contains the many node-scoped refs captured before
    // the replay. Requiring every original node key to reappear in `applied`
    // produces a false accept_not_verified result even when the page verified
    // the final replayed content.
    const normalizePath = value => String(value || '')
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(/^\/+|\/+$/g, '');
    const replayEntries = applied.filter(entry =>
      String(entry?.trackedChange?.key || '').startsWith('accept-replay:')
    );
    if (replayEntries.length > 0) {
      const expectedPaths = Array.from(new Set(expectedFiles
        .map(file => normalizePath(file?.path))
        .filter(Boolean)));
      return expectedPaths.length > 0 && expectedPaths.every(path =>
        replayEntries.some(entry => {
          const inner = entry?.result || {};
          return normalizePath(entry?.trackedChange?.path) === path
            && inner.ok !== false
            && (inner.verified === true || typeof inner.verifiedContent === 'string');
        })
      );
    }

    // Compatibility path for the earlier direct-node Accept implementation.
    return trackedChanges.every(change => {
      const key = change?.key || change?.id || change?.label;
      return Boolean(key) && applied.some(entry => {
        const ref = entry?.trackedChange;
        return (ref?.key || ref?.id || ref?.label) === key && entry?.result?.ok !== false;
      });
    });
  }

  function collectFailuresFromResult(result, failureReasons = DefaultFailureReasons) {
    const failures = [];
    const applied = collectTrackedChangeAppliedEntries(result);
    const skipped = collectRunResultSkipped(result);
    const failedEntries = [
      ...skipped,
      ...applied.filter(item => (item?.result || item)?.ok === false)
    ];
    if (result?.ok === false && failedEntries.length === 0) failedEntries.push(result);
    for (const entry of failedEntries) {
      const inner = entry?.result || entry;
      if (!inner || inner.ok === true) continue;
      const operation = entry?.operation || (entry?.trackedChange ? { path: entry.trackedChange.path } : undefined);
      const normalize = failureReasons?.normalizeWritebackFailure || failureReasons?.normalizeFailureReason;
      failures.push(normalize instanceof Function
        ? normalize(inner, operation)
        : normalizeFailure(inner, operation));
    }
    return failures.filter(Boolean);
  }

  function collectTrackedChangeAppliedEntries(result) { return Array.isArray(result?.applied) ? result.applied : (Array.isArray(result?.applied?.applied) ? result.applied.applied : []); }

  function isSuccessfulTrackedChangeSettlement(result) {
    if (!result || typeof result !== 'object') return false;
    const hasSuccessfulAppliedEntry = collectTrackedChangeAppliedEntries(result).some(entry => {
      const inner = entry?.result || entry;
      return !inner || inner.ok !== false;
    });
    if (hasSuccessfulAppliedEntry) return true;
    return result.ok === true;
  }

  function buildContentFailure(code, operation = {}, overrides = {}, failureReasons = DefaultFailureReasons) {
    const entry = CONTENT_FAILURE_CATALOG[code] || failureReasons?.FAILURE_CODE_CATALOG?.[code];
    if (!entry) return null;
    const failure = {
      code,
      stage: entry.stage,
      severity: entry.severity,
      userMessage: overrides.userMessage || entry.fallbackUserMessage,
      retryable: overrides.retryable === undefined ? entry.defaultRetryable : overrides.retryable === true,
      nextAction: overrides.nextAction || entry.fallbackNextAction
    };
    const file = overrides.file !== undefined ? overrides.file : operation?.path;
    const operationType = overrides.operationType !== undefined ? overrides.operationType : operation?.type;
    if (file) failure.file = file;
    if (operationType) failure.operationType = operationType;
    for (const field of [
      'activeFile',
      'terminalState',
      'technicalMessage',
      'evidence'
    ]) {
      if (overrides[field] !== undefined) failure[field] = overrides[field];
    }
    if (overrides.changedDocument !== undefined) {
      failure.changedDocument = overrides.changedDocument === true;
    }
    return failure;
  }

  function attachVerifiedContentToOperation(operation, result) {
    if (result?.alreadyPresent === true) {
      return operation?.type === 'edit' && result.ok === true && result.verified === true
        && result.changedDocument === false && typeof result.verifiedContent === 'string'
        ? { type: 'edit', path: operation.path, patches: operation.patches, replaceAll: operation.replaceAll,
          alreadyPresent: true, verifiedContent: result.verifiedContent } : null;
    }
    if (!operation || typeof operation !== 'object') return operation;
    const createdDirectories = (Array.isArray(result?.createdDirectories) ? result.createdDirectories
      : Array.isArray(result?.moveProof?.createdDirectories) ? result.moveProof.createdDirectories : [])
      .filter(proof => proof?.v === 1 && typeof proof.projectId === 'string' && proof.projectId
        && typeof proof.path === 'string' && proof.path && !proof.path.split('/').some(part => !part || part === '.' || part === '..')
        && typeof proof.nativeFolderId === 'string')
      .map(proof => ({ v: 1, projectId: proof.projectId, path: proof.path, nativeFolderId: proof.nativeFolderId,
        ownershipConfirmed: false, observedAfterCreate: proof.observedAfterCreate === true }));
    const rawMove = result?.moveProof;
    const moveProof = rawMove?.v === 1 && ['text', 'binary'].includes(rawMove.kind) && /^[a-f0-9]{64}$/i.test(rawMove.sha256 || '')
      && typeof rawMove.sourceEntityId === 'string' && rawMove.sourceEntityId
      && typeof rawMove.targetEntityId === 'string' && rawMove.targetEntityId
      ? { v: 1, kind: rawMove.kind, sha256: rawMove.sha256.toLowerCase(), sourceEntityId: rawMove.sourceEntityId,
        targetEntityId: rawMove.targetEntityId, ...(['doc', 'file'].includes(rawMove.entityType) ? { entityType: rawMove.entityType } : {}), ...(createdDirectories.length ? { createdDirectories } : {}) } : null;
    if (!(operation.type === 'edit' && typeof result?.verifiedContent === 'string') && !createdDirectories.length && !moveProof) return operation;
    return { ...operation, ...(operation.type === 'edit' && typeof result?.verifiedContent === 'string' ? {
      verifiedContent: result.verifiedContent,
      ...(result.ok === true && result.verified === true && Array.isArray(result.appliedPatches)
        ? { appliedPatches: result.appliedPatches.map(patch => ({ from: patch.from, to: patch.to,
          expected: String(patch.expected ?? ''), insert: String(patch.insert ?? '') })) } : {})
    } : {}),
      ...(createdDirectories.length ? { createdDirectories } : {}), ...(moveProof ? { moveProof } : {}) };
  }

  function selectExpectedFilesForTrackedUndo(
    project,
    operations = [],
    trackedChanges = [],
    previousExpectedFiles = []
  ) {
    return UndoOperations.selectExpectedFilesForTrackedUndo(project, operations, trackedChanges, previousExpectedFiles);
  }

  function acceptDiagnosticStatus(step, info) {
    if (step === 'modeBefore' || step === 'replayStart') return 'info';
    if (step === 'editorUndo'
      || step === 'forceEditing'
      || step === 'restoreReviewing'
      || step === 'replayDone') {
      return info?.ok === true ? 'info' : 'failed';
    }
    return 'info';
  }

  function selectPrimaryFailure(failures, failureReasons = DefaultFailureReasons) {
    const select = failureReasons?.selectPrimaryWritebackFailure || failureReasons?.selectPrimaryFailure;
    return select instanceof Function ? select(failures) : failures[0] || null;
  }

  function appendSyntheticFailure(result, failure, path, code, type) {
    const normalized = failure || {
      code,
      stage: type,
      severity: 'warning',
      userMessage: code,
      retryable: true,
      file: path,
      changedDocument: true,
      terminalState: 'needs_review'
    };
    if (!Array.isArray(result.skipped)) result.skipped = [];
    result.skipped.push({
      operation: { path, type },
      result: { ok: false, code, reason: normalized.userMessage, failure: normalized }
    });
    result.ok = false;
  }

  function preserveRecovery() {
    return Object.fromEntries(RECOVERY_FIELDS.map(field => [field, { kind: 'preserve' }]));
  }

  function terminalTrackedChangeRecovery() {
    const recovery = preserveRecovery();
    recovery.undoTrackedChanges = { kind: 'clear' };
    recovery.undoExpectedFiles = { kind: 'clear' };
    return recovery;
  }

  function cloneValue(value) {
    if (value === undefined) return undefined;
    return JSON.parse(JSON.stringify(value));
  }

  function normalizeText(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function normalizeTimestamp(value) {
    return typeof value === 'string' && value ? value : new Date().toISOString();
  }

  return {
    ACCEPT_DIAGNOSTIC_TITLE_KEYS,
    RECOVERY_FIELDS,
    SETTLEMENT_FACTS_MAX_BYTES,
    aggregateFileSettlements,
    applySettlementTransition,
    mergeRetryOutcome,
    mergeRetrySettlement,
    withholdAmbiguousRetry,
    acceptDiagnosticStatus,
    attachVerifiedContentToOperation,
    attachAcceptNotVerifiedFailure,
    attachUndoNotVerifiedFailure,
    collectFailuresFromResult,
    collectRunResultSkipped,
    compactSettlementFacts,
    deriveApplyResultReadbacks,
    deriveLegacyProjection,
    buildContentFailure,
    isAcceptResultEffectivelyVerified,
    isSuccessfulTrackedChangeSettlement,
    isUndoResultEffectivelyApplied,
    isUndoVerifiedContentMatching,
    normalizeApplyTrackedChanges: normalizeTrackedChanges,
    normalizeFileReadbackEvidence,
    normalizeOperationEvidence,
    normalizeSaveEvidence,
    projectRunSettlement,
    selectPrimaryFailure,
    selectExpectedFilesForTrackedUndo,
    settle,
    settleLegacyUndo,
    settlePostNavigation,
    settleTrackedChangeLifecycle,
    transitionPostNavigationStatus,
    transitionTrackedChangeStatus
  };
});
