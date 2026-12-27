(function initCodexOverleafSessionPersistence(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shared/storageMigration'));
  } else {
    root.CodexOverleafModuleRegistry.define('SessionPersistence', ['StorageMigration'], factory);
  }
})(typeof window !== 'undefined' ? window : globalThis, function sessionPersistenceFactory(Migration) {
  'use strict';

  const confirmedDeletions = new WeakMap();

  function migration() {
    return Migration;
  }

  async function loadTombstones() {
    return migration()?.loadSessionTombstones?.() || {};
  }

  async function getDeletedSessionIds(projectId) {
    const Migration = migration();
    return Migration?.getDeletedSessionIds?.(await loadTombstones(), projectId) || [];
  }

  async function addTombstones(projectId, sessionIds) {
    return migration()?.addSessionTombstones?.(projectId, sessionIds) || loadTombstones();
  }

  function isVisibleRecord(record, deletedIds, accountScopeId) {
    return Boolean(record)
      && !(deletedIds || []).includes(record.id)
      && Boolean(accountScopeId)
      && record.accountScopeId === accountScopeId;
  }

  async function flushPendingQueueSave(pending, inFlight, flush) {
    if (!inFlight && !pending?.queueMutation && !pending?.queueMutations?.length) return;
    if (inFlight) await inFlight;
    await flush({ requireDurable: true });
  }

  async function writeSessions(options = {}) {
    const { StorageDb, projectId } = options;
    const accountScopeId = typeof options.accountScopeId === 'string'
      ? options.accountScopeId.trim()
      : '';
    if (!accountScopeId) {
      throw Object.assign(new Error('Session persistence requires an account identity.'), {
        code: 'account_scope_unavailable'
      });
    }
    const Migration = options.Migration || migration();
    const requested = (Array.isArray(options.deletedSessionIds) ? options.deletedSessionIds : [])
      .filter(id => typeof id === 'string' && id);
    const tombstones = requested.length && Migration?.addSessionTombstones
      ? await Migration.addSessionTombstones(projectId, requested)
      : await Migration?.loadSessionTombstones?.() || {};
    const deleted = new Set(requested);
    for (const id of Migration?.getDeletedSessionIds?.(tombstones, projectId) || []) deleted.add(id);
    const queueTombstones = options.queueTombstones && typeof options.queueTombstones === 'object'
      ? options.queueTombstones
      : {};
    const shared = StorageDb.sharedSessionsEnabled?.() === true;
    const reviewRunIds = new Set(options.reviewRunIds || []);
    const claims = options.claimsToVerify || [];
    const required = new Set([...claims, ...(options.recoveryRuns || [])].map(item => item.sessionId));
    for (const id of options.queueSessionIds || []) required.add(id);
    let unchangedActive;
    const rawSessionRecords = (options.sessionRecords || []).filter(record => {
      if (deleted.has(record.id) || record.accountScopeId !== accountScopeId) return false;
      if (!shared || required.has(record.id) || record.runs?.some(run => reviewRunIds.has(run.id))
        || !StorageDb.matchesSharedSessionBaseline?.(record)) return true;
      if (record.id === options.activeSessionId) unchangedActive = record;
      return false;
    });
    const lookups = unchangedActive ? [...rawSessionRecords, unchangedActive] : rawSessionRecords;
    const needsCleanup = options.needsProjectCleanup ?? (deleted.size > 0 || Object.keys(queueTombstones).length > 0
      || Object.keys(options.queueClaims || {}).length > 0);
    const confirmed = confirmedDeletions.get(StorageDb);
    const single = shared && lookups.length === 1 && !needsCleanup && (!deleted.size
      || (confirmed?.accountScopeId === accountScopeId && confirmed.projectId === projectId
        && [...deleted].every(id => confirmed.ids.has(id))));
    const stored = single ? [await StorageDb.getRecord('sessions', lookups[0].id, { adopt: false })]
      : await StorageDb.getAllByIndex('sessions', 'projectId', projectId);
    const rawExistingSessions = stored.filter(record => record?.accountScopeId === accountScopeId && record.projectId === projectId);
    const rawExistingById = new Map(rawExistingSessions.map(record => [record.id, record]));
    if (unchangedActive && !rawExistingById.has(unchangedActive.id)) {
      throw Object.assign(new Error('The session no longer exists.'), { code: 'shared_session_deleted' });
    }
    for (const claim of claims) {
      const existing = rawExistingById.get(claim.sessionId), proposed = rawSessionRecords.find(record => record.id === claim.sessionId);
      if (queueTombstones[claim.itemId] || !existing?.pendingInputs?.some(item => item?.id === claim.itemId)
        || !hasClaim(proposed, claim)) throw claimError();
    }
    const sessionRecords = rawSessionRecords
      .map(record => applyQueuePolicy(
        record,
        rawExistingById.get(record.id),
        options,
        queueTombstones
      ));
    const existingSessions = rawExistingSessions
      .map(record => applyQueuePolicy(record, record, options, queueTombstones));
    const deletedExisting = rawExistingSessions.filter(record => deleted.has(record.id));
    const settlements = [];
    let cleanupPending = false;
    if (deletedExisting.length) {
      // Recovery of earlier tombstones can encounter a row that still exists.
      // A refused cleanup must neither block unrelated saves nor enable the
      // single-row shortcut until another scan confirms the deletion.
      if (shared) confirmedDeletions.delete(StorageDb);
      await Promise.all(deletedExisting.map(async record => {
        if (!shared) return StorageDb.deleteRecord('sessions', record.id);
        if (!Number.isSafeInteger(record.sharedRevision) || record.sharedRevision < 1) {
          cleanupPending = true;
          return;
        }
        try {
          await StorageDb.deleteRecord('sessions', record.id, { accountScopeId, projectId, expectedRevision: record.sharedRevision });
        } catch (error) {
          if (!['history_clear_busy', 'shared_session_conflict'].includes(error?.code)) throw error;
          cleanupPending = true;
          if (error.code === 'history_clear_busy') {
            const settlement = pendingDeletionSettlement(record, options.sessionRecords, queueTombstones);
            if (settlement) settlements.push(settlement);
          }
        }
      }));
    }
    const existingById = new Map(existingSessions
      .filter(record => !deleted.has(record.id))
      .map(record => [record.id, record]));
    const mergedRecords = sessionRecords.map(record => StorageDb.mergeSessionReviewState?.(
      record, existingById.get(record.id), options.reviewRunIds, { shared }
    ) || record);
    // Shared storage merges local edits and explicitly requested Undo markers
    // against the page baseline. Legacy and ordinary stale saves keep the age guard.
    const writable = mergedRecords.filter(record => {
      const existing = existingById.get(record.id);
      if (!existing) return true;
      return (Date.parse(record.updatedAt || '') || 0) >= (Date.parse(existing.updatedAt || '') || 0)
        || (shared
          && (required.has(record.id) || StorageDb.hasUnpersistedSharedSession?.(record) === true
            || (record.runs || []).some(run => reviewRunIds.has(run.id) && run.undoOwnerProtocol === 1)));
    });
    const writableIds = new Set([...writable, ...settlements].map(record => record.id));
    const cleanedExisting = existingSessions.filter((record, index) =>
      record !== rawExistingSessions[index] && !deleted.has(record.id) && !writableIds.has(record.id)
    );
    let written = [];
    if (cleanedExisting.length || writable.length || settlements.length) {
      const reviewReceipts = [];
      if (shared && reviewRunIds.size) {
        for (const record of writable) {
          const ids = (record.runs || []).filter(run => reviewRunIds.has(run.id)).map(run => run.id);
          if (ids.length) reviewReceipts.push(await StorageDb.putSessionReviewState(record, ids));
        }
      }
      try {
        written = await StorageDb.putRecords('sessions', [...cleanedExisting, ...writable, ...settlements], {
          reviewRunIds: options.reviewRunIds, reviewReceipts,
          submittedViews: new Map(sessionRecords.filter(record => writableIds.has(record.id)).map(record => [record.id, record]))
        });
      } catch (error) {
        if (error.code === 'shared_session_conflict' && reviewReceipts.length)
          Object.defineProperty(error, 'reviewReceipts', { value: reviewReceipts, configurable: true });
        throw error;
      }
    }
    for (const claim of claims) {
      if (!written.some(record => record.accountScopeId === accountScopeId && record.projectId === projectId
        && hasClaim(record, claim))) throw claimError();
    }
    const receipts = written.filter(record => writableIds.has(record.id));
    if (unchangedActive) {
      const current = written.find(record => record.id === unchangedActive.id) || rawExistingById.get(unchangedActive.id);
      if ((Date.parse(unchangedActive.updatedAt) || 0) >= (Date.parse(current.updatedAt) || 0)) receipts.push(current);
    }
    if (shared && !single && !cleanupPending) confirmedDeletions.set(StorageDb, { accountScopeId, projectId, ids: deleted });
    return receipts;
  }

  // The stored row passed the revision check but is still busy. Start from
  // that row, never from a deleted session's possibly stale draft or queue.
  function pendingDeletionSettlement(stored, proposals, queueTombstones) {
    const proposed = proposals?.find(record => record.id === stored.id && record.createdAt === stored.createdAt
      && record.accountScopeId === stored.accountScopeId && record.projectId === stored.projectId);
    // Only the scoped queue policy can authorize removal, including recovery
    // of a removal whose tombstone committed before the session write.
    const previousInputs = stored.pendingInputs || [];
    const pendingInputs = previousInputs.filter(item => !item?.id || !Object.hasOwn(queueTombstones, item.id));
    let changed = pendingInputs.length !== previousInputs.length;
    const runs = (stored.runs || []).map(run => {
      if (run?.status !== 'running' || !run.id || run.forkSnapshot || run.runProjectId !== stored.projectId) return run;
      const next = proposed?.runs?.find(item => item.id === run.id);
      if (!next || next.forkSnapshot || next.runProjectId !== stored.projectId || next.startedAt !== run.startedAt
        || !['completed', 'failed', 'cancelled', 'interrupted'].includes(next.status)
        || ['nativeRequestId', 'codexThreadId', 'codexTurnId', 'queueItemId'].some(key => run[key] && next[key] !== run[key])
        || (next.nativeEventSeq || 0) < (run.nativeEventSeq || 0)) return run;
      changed = true;
      return next;
    });
    return changed ? { ...stored, pendingInputs, runs } : null;
  }

  function hasClaim(record, claim) {
    return record?.id === claim.sessionId && record.pendingInputs?.some(item => item?.id === claim.itemId
      && item.status === 'claimed' && item.claimToken === claim.claimToken);
  }

  function claimError() {
    return Object.assign(new Error('The queued input claim was not durably saved.'), { code: 'queue_claim_conflict' });
  }

  function applyQueuePolicy(record, existingRecord, options, queueTombstones) {
    const original = Array.isArray(record?.pendingInputs) ? record.pendingInputs : [];
    let pendingInputs = original.filter(item => item?.id && !queueTombstones[item.id]);
    const existingById = new Map(
      (Array.isArray(existingRecord?.pendingInputs) ? existingRecord.pendingInputs : [])
        .filter(item => item?.id && !queueTombstones[item.id])
        .map(item => [item.id, item])
    );
    const claims = options.queueClaims && typeof options.queueClaims === 'object'
      ? options.queueClaims
      : {};
    for (const claim of Object.values(claims)) {
      if (!claim?.itemId || claim.ownerId === options.writerId) continue;
      const index = pendingInputs.findIndex(item => item.id === claim.itemId);
      const authoritative = existingById.get(claim.itemId);
      if (authoritative && index >= 0) pendingInputs[index] = authoritative;
      else if (authoritative) pendingInputs.push(authoritative);
      else if (index >= 0) pendingInputs.splice(index, 1);
    }
    const unchanged = pendingInputs.length === original.length
      && pendingInputs.every((item, index) => item === original[index]);
    return unchanged ? record : { ...record, pendingInputs };
  }

  return {
    loadTombstones,
    getDeletedSessionIds,
    addTombstones,
    isVisibleRecord,
    flushPendingQueueSave,
    writeSessions
  };
});
