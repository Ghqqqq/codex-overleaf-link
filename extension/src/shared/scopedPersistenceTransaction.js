(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./scopedPersistenceQueuePolicy'),
      require('./scopedPersistenceBrowserAdapter'),
      require('./scopedPersistenceReceipt')
    );
  } else {
    root.CodexOverleafModuleRegistry.define('ScopedPersistenceTransaction', [
      'ScopedPersistenceQueuePolicy',
      'ScopedPersistenceBrowserAdapter',
      'ScopedPersistenceReceipt'
    ], factory);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (QueuePolicy, BrowserAdapter, Receipt) {
  'use strict';

  var applyQueueMutations = QueuePolicy.applyQueueMutations;
  var cleanPart = QueuePolicy.cleanPart;
  var createQueueClaim = QueuePolicy.createQueueClaim;
  var isClaimCurrent = QueuePolicy.isClaimCurrent;
  var mergeTombstones = QueuePolicy.mergeTombstones;
  var normalizeMeta = QueuePolicy.normalizeMeta;
  var normalizeQueueMutations = QueuePolicy.normalizeQueueMutations;
  var normalizeRevision = QueuePolicy.normalizeRevision;
  var createBrowserAdapter = BrowserAdapter.createBrowserAdapter;
  var normalizeScope = BrowserAdapter.normalizeScope;
  var scopeKey = BrowserAdapter.scopeKey;

  function sameScope(left, right) {
    return Boolean(left && right
      && left.accountScopeId === right.accountScopeId
      && left.projectId === right.projectId);
  }


  function createCoordinator(options) {
    options = options || {};
    var adapter = options.adapter || createBrowserAdapter(options);
    var writerId = cleanPart(options.writerId) || randomId();
    var generation = 0;
    var active = null;

    async function beginHydration(inputScope) {
      var scope = normalizeScope(inputScope);
      generation += 1;
      var tokenGeneration = generation;
      active = tokenFromMeta(scope, tokenGeneration, false, {});
      var meta = await strictRead(adapter, scope);
      var token = tokenFromMeta(scope, tokenGeneration, false, meta);
      if (active && active.generation === tokenGeneration && sameScope(active, token)) active = token;
      return token;
    }

    async function captureCommitView(inputScope, captureOptions) {
      var scope = normalizeScope(inputScope);
      var detached = Boolean(captureOptions && captureOptions.detached);
      if (!detached && active && active.projectId === scope.projectId) {
        scope = normalizeScope({
          accountScopeId: active.accountScopeId,
          projectId: scope.projectId
        });
      }
      if (!detached && active && sameScope(active, scope)) {
        return tokenFromMeta(scope, active.generation, false, active);
      }
      var meta = await strictRead(adapter, scope);
      return tokenFromMeta(scope, detached ? 0 : generation, detached, meta);
    }

    function isCurrent(token) {
      return Boolean(token && active && token.detached !== true
        && token.generation === active.generation && sameScope(token, active));
    }

    async function commit(token, action, commitOptions) {
      if (!token || typeof action !== 'function' || !token.projectId) {
        return { ok: false, reason: 'invalid_commit' };
      }
      var scope = normalizeScope(token);
      if (!token.detached && !isCurrent(token)) return { ok: false, reason: 'stale_view' };
      return adapter.withLock(scope, async function () {
        if (!token.detached && !isCurrent(token)) return { ok: false, reason: 'stale_view' };
        var currentMeta = await strictRead(adapter, scope);
        if (!token.detached && !isCurrent(token)) return { ok: false, reason: 'stale_view' };
        var conflict = currentMeta.revision !== normalizeRevision(token.revision);
        if (conflict && !(commitOptions && commitOptions.rebase === true)) {
          return {
            ok: false,
            reason: 'revision_conflict',
            expectedRevision: token.revision,
            actualRevision: currentMeta.revision
          };
        }
        var queueMutations = normalizeQueueMutations(commitOptions);
        if (queueMutations.length
          && currentMeta.queueRevision !== normalizeRevision(token.queueRevision)) {
          if (!token.detached && isCurrent(token)) {
            active = tokenFromMeta(scope, token.generation, false, currentMeta);
          }
          return {
            ok: false,
            reason: 'queue_revision_conflict',
            expectedRevision: token.queueRevision,
            actualRevision: currentMeta.queueRevision,
            actualStateRevision: currentMeta.revision
          };
        }
        var projected = applyQueueMutations(currentMeta, queueMutations, writerId);
        if (!projected.ok) return projected;
        var claimsToVerify = [];
        for (var claim of queueMutations) {
          if (cleanPart(claim.type) !== 'claim') continue;
          var owner = projected.meta.queueClaims[claim.itemId];
          if (!owner || owner.ownerId !== writerId || owner.sessionId !== claim.sessionId
            || owner.claimToken !== claim.claimToken || projected.meta.queueTombstones[claim.itemId]) {
            return { ok: false, reason: 'queue_claim_conflict', itemId: claim.itemId };
          }
          claimsToVerify.push(owner);
        }
        var nextMeta = Receipt.createFenceMeta({
          ...projected.meta,
          sessionTombstones: mergeTombstones(
            projected.meta.sessionTombstones,
            commitOptions && commitOptions.sessionTombstones,
            200
          )
        }, currentMeta, writerId);
        await adapter.write(scope, nextMeta);
        if (!token.detached && isCurrent(token)) {
          active = tokenFromMeta(scope, token.generation, false, nextMeta);
        }
        var value;
        try {
          value = await action({
            scope: scope,
            baseRevision: currentMeta.revision,
            durableRevision: currentMeta.durableRevision,
            conflict: conflict,
            previousCommitIncomplete: Boolean(currentMeta.pendingCommit),
            needsProjectCleanup: Boolean(currentMeta.pendingCommit || commitOptions?.sessionTombstones?.length)
              || queueMutations.some(mutation => cleanPart(mutation.type) === 'remove')
              || Object.values(nextMeta.queueClaims).some(claim => claim.ownerId !== writerId && !QueuePolicy.isExpiredClaim(claim)),
            writerId: writerId,
            queueSessionIds: queueMutations.filter(mutation => cleanPart(mutation.type) !== 'remove')
              .map(mutation => cleanPart(mutation.sessionId)).filter(Boolean),
            claimsToVerify: claimsToVerify,
            currentMeta: currentMeta,
            nextMeta: nextMeta
          });
        } catch (error) {
          if (queueMutations.some(function (mutation) {
            return ['claim', 'remove', 'release', 'restore'].includes(cleanPart(mutation.type));
          })) {
            var recoveredMeta = Receipt.createRecoveredMeta(currentMeta, nextMeta, writerId);
            recoveredMeta.sessionTombstones = nextMeta.sessionTombstones;
            try {
              await adapter.write(scope, recoveredMeta);
              if (!token.detached && isCurrent(token)) {
                active = tokenFromMeta(scope, token.generation, false, recoveredMeta);
              }
            } catch (recoveryError) {
              if (error && typeof error === 'object') {
                error.persistenceRecoveryError = recoveryError.message || String(recoveryError);
              }
            }
          }
          throw error;
        }
        var committedMeta = Receipt.createCommittedMeta(nextMeta);
        try {
          await adapter.write(scope, committedMeta);
        } catch (error) {
          throw Receipt.decorateReceiptError(error, nextMeta.revision);
        }
        if (!token.detached && isCurrent(token)) {
          active = tokenFromMeta(scope, token.generation, false, committedMeta);
        }
        return {
          ok: true,
          value: value,
          revision: committedMeta.revision,
          durableRevision: committedMeta.durableRevision,
          queueRevision: committedMeta.queueRevision,
          queueClaims: committedMeta.queueClaims,
          rebased: conflict,
          recoveredIncompleteCommit: Boolean(currentMeta.pendingCommit),
          superseded: !token.detached && !isCurrent(token)
        };
      });
    }

    return Object.freeze({
      beginHydration: beginHydration,
      captureCommitView: captureCommitView,
      commit: commit,
      getActiveView: function () {
        return active ? tokenFromMeta(active, active.generation, false, active) : null;
      },
      getWriterId: function () { return writerId; },
      invalidate: function () {
        generation += 1;
        active = null;
      },
      isCurrent: isCurrent
    });
  }

  function makeToken(
    scope,
    tokenGeneration,
    revision,
    detached,
    queueRevision,
    durableRevision,
    pendingCommit
  ) {
    return Object.freeze({
      accountScopeId: scope.accountScopeId,
      projectId: scope.projectId,
      generation: normalizeRevision(tokenGeneration),
      revision: normalizeRevision(revision),
      durableRevision: normalizeRevision(durableRevision),
      pendingCommit: pendingCommit && typeof pendingCommit === 'object'
        ? Object.freeze({ ...pendingCommit })
        : null,
      queueRevision: normalizeRevision(queueRevision),
      detached: detached === true
    });
  }

  function tokenFromMeta(scope, tokenGeneration, detached, meta) {
    return makeToken(scope, tokenGeneration, meta.revision, detached, meta.queueRevision,
      meta.durableRevision, meta.pendingCommit);
  }

  async function strictRead(adapter, scope) {
    return normalizeMeta(await adapter.read(scope));
  }

  function randomId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'writer-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  return Object.freeze({
    createBrowserAdapter: createBrowserAdapter,
    createCoordinator: createCoordinator,
    createQueueClaim: createQueueClaim,
    isClaimCurrent: isClaimCurrent,
    mergeTombstones: mergeTombstones,
    normalizeScope: normalizeScope,
    sameScope: sameScope,
    scopeKey: scopeKey
  });
});
