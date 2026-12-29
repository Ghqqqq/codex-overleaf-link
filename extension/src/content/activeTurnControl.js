(function initCodexOverleafActiveTurnControl(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CodexOverleafActiveTurnControl = factory();
  }
})(typeof window !== 'undefined' ? window : globalThis, function activeTurnControlFactory() {
  'use strict';

  const CLAIM_TTL_MS = 60 * 1000;
  const QUEUE_OWNER_RECHECK_MS = 5000;

  // Startup has an owner before a Native request exists. This identity is only
  // for ownership probes; nativeRequestId remains reserved for the actual RPC.
  function getStartupRequestId(sessionId, runId) {
    return `startup:${encodeURIComponent(sessionId)}:${encodeURIComponent(runId)}`;
  }

  // Item IDs and journal sequence numbers restart with each Native request.
  // Keep failed attempts visible without letting a retry upsert their rows.
  function switchNativeRequest(record, requestId) {
    if (!requestId || record.nativeRequestId === requestId) return;
    if (record.nativeRequestId && Array.isArray(record.events)) {
      for (const event of record.events) {
        if (event?.kind === 'stream' && event.streamRole === 'assistant' && event.streamKey?.startsWith('agent:')) {
          event.streamKey = record.nativeRequestId + ':' + event.streamKey;
        }
      }
    }
    record.nativeRequestId = requestId;
    record.nativeEventSeq = 0;
  }

  function queueRecoveryDelay(session, item, scope, meta, options, now, checkRuns = true) {
    if (!['claimed', 'steering'].includes(item.status) || !session.id || !item.id
      || meta.sessionTombstones?.[session.id] || meta.queueTombstones?.[item.id]
      || (session.projectId && session.projectId !== scope.projectId)
      || (session.accountScopeId && session.accountScopeId !== scope.accountScopeId)) return Infinity;
    const claimed = item.status === 'claimed';
    const linkedId = claimed ? item.linkedRunId : item.sourceRunId;
    for (const run of checkRuns ? session.runs || [] : []) {
      if (!(linkedId && run.id === linkedId) && !(claimed && run.queueItemId === item.id)) continue;
      if (run.status === 'running' || (!claimed && run.status === 'pending') || options.isLiveRun?.(run, session)
        || (run.runProjectId && run.runProjectId !== scope.projectId)
        || (run.runAccountScopeId && run.runAccountScopeId !== scope.accountScopeId)) return Infinity;
    }
    const claim = meta.queueClaims?.[item.id];
    if ((claim?.sessionId && claim.sessionId !== session.id) || (claim?.itemId && claim.itemId !== item.id)) return Infinity;
    const claimedAt = Date.parse(claim ? claim.claimedAt || '' : claimed ? item.updatedAt : '');
    return claimedAt ? Math.max(0, claimedAt + CLAIM_TTL_MS + 1 - now) : 0;
  }

  function sameQueueClaim(observed, current) {
    if (!observed || !current) return !observed && !current;
    return ['ownerId', 'sessionId', 'queueRevision', 'claimToken', 'claimedAt'].every(key => observed[key] === current[key]);
  }

  function create(options = {}) {
    const runtime = options.chrome?.runtime;
    const openedAt = Date.now();
    const observerRuns = new Set();
    const observedLosses = new Map();
    const runKey = (account, project, session, run) => JSON.stringify([account, project, session, run]);
    let port = null;
    let binding = null;
    let reconnectTimer = null;
    let destroyed = false;
    let bindingWaiter = null;
    let bindingSequence = 0;
    let recoveryTimer = null;
    let recoveryGeneration = 0;
    let recoveryFlight = null;
    const inventoryRetries = new Map();

    function connect() {
      if (destroyed || port || typeof runtime?.connect !== 'function') {
        return;
      }
      try {
        const nextPort = runtime.connect({ name: 'codex-overleaf/run-owner' });
        port = nextPort;
        nextPort.onMessage?.addListener?.(message => {
          if (port !== nextPort || message?.type !== 'bound' || !bindingWaiter || !binding) return;
          if (['requestId', 'projectKey', 'clientRunId', 'sessionId'].every(key => message[key] === binding[key])
            && message.browserOnly === true && message.ownerToken === binding.ownerToken) {
            bindingWaiter(message.ok !== false);
          }
        });
        nextPort.onDisconnect?.addListener?.(() => {
          if (port === nextPort) {
            port = null;
          }
          if (!destroyed) {
            reconnectTimer = setTimeout(connect, 50);
          }
        });
        if (binding) {
          postBinding('bind', binding);
        }
      } catch (_error) {
        port = null;
      }
    }

    function postBinding(type, value) {
      try {
        port?.postMessage?.({ type, ...value });
      } catch (_error) {
        port = null;
      }
    }

    function bind(value = {}, deferPost = false) {
      bindingWaiter?.(false);
      binding = {
        requestId: String(value.requestId || ''),
        accountScopeId: String(value.accountScopeId || options.getAccountScopeId?.() || ''),
        projectKey: String(value.projectKey || ''),
        clientRunId: String(value.clientRunId || ''),
        sessionId: String(value.sessionId || ''),
        ...(value.browserOnly === true ? { browserOnly: true, ownerToken: String(value.ownerToken || `browser-${++bindingSequence}`) } : {})
      };
      connect();
      if (!deferPost) postBinding('bind', binding);
    }

    async function bindBrowserRun(value) {
      bind({ ...value, browserOnly: true }, true);
      if (destroyed || !port) return false;
      return new Promise(resolve => {
        const timeout = setTimeout(() => complete(false), 5000);
        const complete = ok => {
          clearTimeout(timeout);
          if (bindingWaiter === complete) bindingWaiter = null;
          resolve(ok);
        };
        bindingWaiter = complete;
        postBinding('bind', binding);
      });
    }

    async function boundedRead(operation) {
      let timer;
      try {
        return await Promise.race([operation, new Promise(resolve => { timer = setTimeout(() => resolve(null), 1500); })]);
      } catch (_error) { return null; }
      finally { clearTimeout(timer); }
    }

    async function prepareRetry() {
      if (!binding || binding.browserOnly) return false;
      const result = await boundedRead(runtime.sendMessage({ ...binding, type: 'codex-overleaf/run-journal/prepare-retry' }));
      return result?.ok === true;
    }

    function release(requestId, ownerToken, pendingRecovery = false) {
      if (!binding || (requestId && binding.requestId !== requestId)
        || (ownerToken && ownerToken !== binding.ownerToken)) {
        return;
      }
      bindingWaiter?.(false);
      const released = binding, connection = port;
      binding = null;
      if (!pendingRecovery) return postBinding('release', released);
      observerRuns.add(runKey(released.accountScopeId, released.projectKey, released.sessionId, released.clientRunId));
      // Do not promise reload recovery until storage.session accepted the
      // terminal snapshot including its pending marker.
      let receive;
      const receipt = new Promise(resolve => {
        receive = message => {
          if (message?.type !== 'retained' || message.requestId !== requestId) return;
          resolve(message.ok === true);
          if (message.evicted) options.onEvicted?.(released.accountScopeId, released.projectKey);
        };
        connection?.onMessage?.addListener(receive);
        postBinding('release', { ...released, pendingRecovery: true });
      });
      return boundedRead(receipt).finally(() => connection?.onMessage?.removeListener?.(receive));
    }

    // Project only a display copy. A stale observer has no authority to
    // settle the shared run or to replay its journal on a scheduled recheck.
    function observedOwnerChange(message, sender, { accountScopeId, projectId, session, liveRun, statusText }) {
      const returned = message?.type === 'codex-overleaf/run-journal/owner-returned';
      if ((!returned && message?.type !== 'codex-overleaf/run-journal/owner-lost') || !runtime?.id
        || sender?.id !== runtime.id || sender.tab || !accountScopeId || !projectId || !session?.id
        || message.accountScopeId !== accountScopeId || message.projectId !== projectId
        || message.sessionId !== session.id || !message.runId
        || (session.accountScopeId && session.accountScopeId !== accountScopeId)
        || (session.projectId && session.projectId !== projectId)
        || (liveRun?.recordId === message.runId && liveRun.sessionId === session.id)
        || (binding?.clientRunId === message.runId && binding.sessionId === session.id)) return null;
      const run = session.runs?.find(item => item.id === message.runId);
      const key = runKey(accountScopeId, projectId, session.id, message.runId);
      if (observedLosses.get(key)) return null; // Late notifications cannot undo terminal evidence.
      if (returned) {
        observerRuns.add(key);
        return observedLosses.delete(key) && run?.status === 'running' ? run : null;
      }
      // A late broadcast may reach a fresh document opened during the
      // disconnect grace. Inventory determines journal eligibility separately.
      observedLosses.set(key, null);
      return run && displayRun(run, key, projectId, accountScopeId, statusText);
    }

    function displayRun(run, key, projectId, accountScopeId, statusText) {
      if (!observedLosses.has(key) || run.forkSnapshot || (run.runProjectId && run.runProjectId !== projectId)
        || (run.runAccountScopeId && run.runAccountScopeId !== accountScopeId)) return null;
      if (run.status === 'running') return observedLosses.get(key)
        || { ...run, status: 'interrupted', statusText, retryingWriteback: false };
      if (run.status !== 'pending') observedLosses.delete(key);
      return null;
    }

    // A draft can defer full hydration indefinitely. Read just the affected
    // session without adopting its baseline, and update the display copy only.
    async function refreshObservedRun({ accountScopeId, projectId }, session, read) {
      const key = run => runKey(accountScopeId, projectId, session?.id, run.id);
      const watching = session?.runs?.filter(run => run.status === 'running' && !observedLosses.get(key(run))
        && (observedLosses.has(key(run)) || observerRuns.has(key(run))));
      if (!watching?.length) return false;
      const stored = await boundedRead(read(session.id));
      if (!stored || stored.id !== session.id || stored.accountScopeId !== accountScopeId || stored.projectId !== projectId) return false;
      let changed = false;
      for (const run of watching) {
        const terminal = stored.runs?.find(item => item.id === run.id && !item.forkSnapshot
          && item.runProjectId === projectId && item.startedAt === run.startedAt && item.finishedAt
          && !['running', 'pending'].includes(item.status));
        if (terminal && !observedLosses.get(key(run))) {
          observedLosses.set(key(run), terminal);
          changed = true;
        }
      }
      return changed;
    }

    // Render from the scoped override on every redraw. Draft and review
    // writers must continue to see the unmodified shared record.
    function timelineState(state, account, project, statusText) {
      if (!observedLosses.size || !state?.runs?.length) return state;
      return { ...state, runs: state.runs.map(run =>
        displayRun(run, runKey(account, project, state.activeSessionId, run.id), project, account, statusText) || run) };
    }

    async function listJournals(projectKey, accountScopeId) {
      if (typeof runtime?.sendMessage !== 'function') {
        return [];
      }
      const response = await runtime.sendMessage({
        type: 'codex-overleaf/run-journal/list',
        projectKey: String(projectKey || ''), accountScopeId
      });
      if (response?.evicted) options.onEvicted?.(accountScopeId, projectKey);
      // Capture live owners even before the shared card has hydrated. A
      // scheduled recheck of this document never promotes it to recovery.
      if (response?.ok) for (const owner of response.owners || []) {
        observerRuns.add(runKey(accountScopeId, projectKey, owner.sessionId, owner.clientRunId));
      }
      return response?.ok && Array.isArray(response.journals) ? response.journals : [];
    }

    async function acknowledge(requestId) {
      if (!requestId || typeof runtime?.sendMessage !== 'function') {
        return false;
      }
      const response = await runtime.sendMessage({
        type: 'codex-overleaf/run-journal/ack',
        requestId
      });
      return response?.ok === true;
    }

    async function knownJournals(requestIds, owners = [], onRetry) {
      if (typeof runtime?.sendMessage !== 'function') return null;
      const known = new Set();
      for (let offset = 0; offset < requestIds.length; offset += 64) {
        const ids = requestIds.slice(offset, offset + 64);
        const response = await runtime.sendMessage({ type: 'codex-overleaf/run-journal/known',
          requestIds: ids, owners: owners.slice(offset, offset + 64) });
        // An older background cannot rule out browser-only owners.
        const needsStartupInventory = owners.slice(offset, offset + 64).some(owner => owner.preDispatch === true);
        if (!response?.ok || !Array.isArray(response.known) || response.ownersChecked !== true
          || (needsStartupInventory && response.preDispatchChecked !== true)) {
          if (Number.isFinite(response?.retryAfterMs) && response.retryAfterMs > 0) onRetry?.(response.retryAfterMs);
          return null;
        }
        for (const id of response.known) if (ids.includes(id)) known.add(id);
      }
      return known;
    }

    async function readOwners(owners, key, result) {
      const known = await knownJournals(owners.map(owner => owner.requestId), owners, delay => {
        const attempts = inventoryRetries.get(key) || 0;
        if (attempts >= 3) return;
        inventoryRetries.set(key, attempts + 1);
        result.recheckAfterMs = Math.min(result.recheckAfterMs ?? Infinity, delay);
      }).catch(() => null);
      if (known) inventoryRetries.delete(key);
      return known;
    }

    // Native journals and live browser-only owners are separate evidence. A
    // missing journal alone cannot establish that another page stopped retrying.
    async function readOrphanedRuns(projectKey, options, result, isCurrent) {
      const now = Date.now(), owners = [];
      let recheckAfterMs = Infinity;
      const sessions = () => options.listSessions?.() || [];
      const requestIdFor = (session, record) => record.nativeRequestId || getStartupRequestId(session.id, record.id);
      const eligible = (session, record) => record.status === 'running' && session.id && record.id
        && !options.isLiveRun?.(record, session)
        && !observerRuns.has(runKey(options.accountScopeId, projectKey, session.id, record.id))
        && !observedLosses.has(runKey(options.accountScopeId, projectKey, session.id, record.id))
        && !(options.requireOwnerLost && Date.parse(record.startedAt) > openedAt)
        && (!session.projectId || session.projectId === projectKey)
        && (!options.accountScopeId || !session.accountScopeId || session.accountScopeId === options.accountScopeId)
        && (!record.runProjectId || record.runProjectId === projectKey);
      for (const session of sessions()) {
        for (const record of session.runs || []) {
          if (!eligible(session, record)) continue;
          const started = Date.parse(record.startedAt);
          if (!Number.isFinite(started)) continue;
          const remaining = started + (options.orphanGraceMs ?? 60000) - now;
          if (remaining > 0) { recheckAfterMs = Math.min(recheckAfterMs, remaining); continue; }
          owners.push({ requestId: requestIdFor(session, record), projectKey, accountScopeId: options.accountScopeId,
            clientRunId: record.id, sessionId: session.id,
            ...(!record.nativeRequestId ? { preDispatch: true } : {}) });
        }
      }
      result.recheckAfterMs = Number.isFinite(recheckAfterMs) ? recheckAfterMs : null;
      if (!owners.length) return;
      const known = await readOwners(owners, `${options.accountScopeId || ''}:${projectKey}`, result);
      if (!known || !isCurrent()) return;
      return touch => {
        for (const { sessionId, clientRunId, requestId } of owners) {
          const session = sessions().find(value => value.id === sessionId);
          const record = session?.runs?.find(run => run.id === clientRunId);
          if (!record || !eligible(session, record) || requestIdFor(session, record) !== requestId
            || known.has(requestId)) continue;
          touch(session, record.id);
          if (!record.runProjectId) record.runProjectId = projectKey;
          options.normalizeInterruptedRun?.(record);
          record.status = 'interrupted';
          record.interruptedDraft = { requestId, threadId: session.codexThreadId || '',
            turnId: record.codexTurnId || '', lastEventSeq: record.nativeEventSeq || 0, reason: 'extension_reloaded' };
          if (!options.requireOwnerLost) options.pauseSessionQueue?.(session, 'page_reload');
          result.recoveredRuns.push({ sessionId, runId: record.id, projectId: projectKey, accountScopeId: options.accountScopeId });
        }
      };
    }

    async function readQueueOwners(projectKey, options, result, isCurrent) {
      const scope = { projectId: projectKey, accountScopeId: options.accountScopeId };
      const sessions = () => options.listSessions?.() || [];
      const candidates = new Map(), probes = new Map();
      let meta, known, refreshMeta;
      function probe(sessionId, itemId, status) {
        const owner = options.getQueueOwner(scope, sessionId, itemId, status);
        probes.set(owner.requestId, owner);
        return owner.requestId;
      }
      const ready = (session, item, checkRuns) => {
        const delay = queueRecoveryDelay(session, item, scope, meta, options, Date.now(), checkRuns);
        if (delay > 0 && Number.isFinite(delay)) result.recheckAfterMs = Math.min(result.recheckAfterMs ?? Infinity, delay);
        return delay === 0;
      };
      if (scope.accountScopeId && options.getQueueOwner && options.readQueueMeta
        && sessions().some(session => session.pendingInputs?.some(item => ['claimed', 'steering'].includes(item.status)))) {
        meta = await options.readQueueMeta(scope).catch(() => null);
        if (!isCurrent()) return;
        for (const session of meta ? sessions() : []) {
          for (const item of session.pendingInputs || []) {
            if (!ready(session, item, false)) continue;
            const requestId = probe(session.id, item.id, item.status);
            const claim = meta.queueClaims?.[item.id];
            candidates.set(requestId, { createdAt: item.createdAt, claimToken: item.claimToken,
              claim: claim && { ...claim }, claimRequestId: claim && probe(claim.sessionId || session.id, item.id, 'claimed') });
          }
        }
        if (candidates.size) {
          const owners = [...probes.values()];
          known = await readOwners(owners, `queue:${scope.accountScopeId}:${projectKey}`, result);
          if (!isCurrent()) return;
          if (known && owners.some(owner => !known.has(owner.requestId))) {
            refreshMeta = async () => { meta = await options.readQueueMeta(scope).catch(() => null); };
          }
        }
      }
      return { refreshMeta, reconcile };
      function reconcile(touch) {
        const recovered = new Set(result.recoveredRuns.map(run => run.sessionId));
        for (const session of sessions()) {
          const inputs = (session.pendingInputs || []).map(item => {
            let staleClaim;
            if (item.status === 'queued') {
              if (!recovered.has(session.id)) return item;
            } else {
              if (!meta || !known || !ready(session, item, true)) return item;
              const { requestId } = options.getQueueOwner(scope, session.id, item.id, item.status);
              const candidate = candidates.get(requestId);
              if (!candidate || candidate.createdAt !== item.createdAt || candidate.claimToken !== item.claimToken) return item;
              if (known.has(requestId) || known.has(candidate.claimRequestId)
                || !sameQueueClaim(candidate.claim, meta.queueClaims?.[item.id])) {
                result.recheckAfterMs = Math.min(result.recheckAfterMs ?? Infinity, QUEUE_OWNER_RECHECK_MS);
                return item;
              }
              staleClaim = candidate.claim;
            }
            const change = touch(session);
            change.inputs.set(item.id, item);
            result.queueMutations.push({ sessionId: session.id, itemId: item.id,
              ...(staleClaim ? { type: 'release', claimToken: staleClaim.claimToken } : { type: 'transition' }) });
            return { ...item, status: 'paused', claimToken: '', linkedRunId: '', updatedAt: change.updatedAt,
              pauseReason: item.status === 'steering' ? 'steer_delivery_unknown' : 'page_reload' };
          });
          if (inputs.some((item, index) => item !== session.pendingInputs[index])) session.pendingInputs = inputs;
        }
      }
    }

    function cancelRecovery() {
      recoveryGeneration++;
      recoveryFlight = null;
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }

    function recoverJournals(options = {}) {
      if (recoveryFlight) {
        recoveryFlight.rerun = true;
        return recoveryFlight.promise;
      }
      const flight = recoveryFlight = { retry: options.retry };
      flight.promise = (async () => {
        let result, changed = false;
        do {
          flight.rerun = false;
          result = await recoverOnce(options, flight);
          changed ||= result.changed;
        } while (flight.rerun && recoveryFlight === flight && options.isCurrent?.() !== false);
        return { ...result, changed };
      })().finally(() => {
        if (recoveryFlight === flight) recoveryFlight = null;
      });
      return flight.promise;
    }

    async function recoverOnce(options, flight) {
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
      const generation = recoveryGeneration;
      const isCurrent = () => !destroyed && generation === recoveryGeneration && options.isCurrent?.() !== false;
      const projectKey = String(options.projectKey || '');
      const result = { changed: false, acknowledgeIds: [], recoveredRuns: [], queueMutations: [], recheckAfterMs: null };
      if (!projectKey || !isCurrent()) return result;
      const journals = await listJournals(projectKey, options.accountScopeId).catch(() => []);
      if (!isCurrent()) return result;
      for (const journal of journals) {
        if (!journal?.ownerLost || (journal.accountScopeId && journal.accountScopeId !== options.accountScopeId)
          || (journal.projectKey && journal.projectKey !== projectKey)) continue;
        const key = runKey(options.accountScopeId, projectKey, journal.sessionId, journal.clientRunId);
        if ((journal.ownerLostAt || Date.parse(journal.updatedAt)) > openedAt) observerRuns.add(key);
        if (observerRuns.has(key) && !journal.pendingRecovery && !observedLosses.has(key)) {
          observedLosses.set(key, null);
          result.displayChanged = true;
        }
      }
      const settleOrphans = await readOrphanedRuns(projectKey, options, result, isCurrent);
      if (!isCurrent()) return result;
      const queueRecovery = options.requireOwnerLost && await readQueueOwners(projectKey, options, result, isCurrent);
      if (!isCurrent()) return result;
      await options.beforeApply?.();
      if (!isCurrent()) return result;
      if (queueRecovery?.refreshMeta) await queueRecovery.refreshMeta();
      if (!isCurrent()) return result;
      const changes = new Map();
      function touch(session, runId) {
        if (!changes.has(session.id)) {
          const updatedAt = new Date(Math.max(Date.now(), (Date.parse(session.updatedAt) || 0) + 1)).toISOString();
          changes.set(session.id, { previous: session.updatedAt, updatedAt, task: session.task,
            threadId: session.codexThreadId, contextUsage: session.contextUsage, inputs: new Map(), runs: new Map() });
          session.updatedAt = updatedAt;
          result.changed = true;
        }
        const change = changes.get(session.id);
        if (runId && !change.runs.has(runId)) {
          const original = session.runs?.find(run => run.id === runId);
          change.runs.set(runId, original ? structuredClone(original) : null);
        }
        return change;
      }
      function rollback() {
        if (!isCurrent()) return;
        for (const session of options.listSessions?.() || []) {
          const change = changes.get(session.id);
          if (!change) continue;
          if (change.inputs.size) session.pendingInputs = (session.pendingInputs || []).map(item => {
            const original = change.inputs.get(item.id);
            return original && item.status === 'paused' && item.createdAt === original.createdAt
              && item.updatedAt === change.updatedAt && item.text === original.text ? original : item;
          });
          if (change.runs.size && session.runs) {
            const restored = session.runs.map(run => change.runs.has(run.id) && run.status === 'interrupted'
              && !options.isLiveRun?.(run, session) ? change.runs.get(run.id) : run).filter(Boolean);
            session.runs.splice(0, session.runs.length, ...restored);
            if (session.codexThreadId === change.appliedThreadId) session.codexThreadId = change.threadId;
            if (session.contextUsage?.observedAt === change.appliedUsageAt) session.contextUsage = change.contextUsage;
            // Panel normalization can replace the array while a save awaits I/O.
            if (change.appliedHistory && JSON.stringify(session.history) === JSON.stringify(change.appliedHistory)) {
              session.history = change.history;
            }
          }
          if (session.updatedAt === change.updatedAt && session.task === change.task) session.updatedAt = change.previous;
        }
      }
      const { acknowledgeIds, recoveredRuns } = result;
      for (const journal of journals) {
        if (!journal?.terminal && !journal?.ownerLost) {
          continue;
        }
        // Native completion can precede the owner's writeback and durable
        // session save. A passive shared-history reader must not settle it.
        if (options.requireOwnerLost === true && journal.ownerLost !== true) {
          continue;
        }
        // A conflict requires fresh hydration. A tab already open before
        // the release may still have a stale draft or unsaved terminal run.
        if ((journal.accountScopeId && journal.accountScopeId !== options.accountScopeId)
          || (journal.projectKey && journal.projectKey !== projectKey)
          || observerRuns.has(runKey(options.accountScopeId, projectKey, journal.sessionId, journal.clientRunId))) continue;
        const session = options.findSession?.(journal.sessionId);
        if (!session || (session.projectId && session.projectId !== projectKey)
          || (options.accountScopeId && session.accountScopeId && session.accountScopeId !== options.accountScopeId)) {
          continue;
        }
        const existing = (session.runs || []).find(run => run.id === journal.clientRunId);
        const record = existing || (journal.clientRunId && options.createInterruptedRun?.(journal, projectKey));
        if (!record || options.isLiveRun?.(record, session)) {
          continue;
        }
        if (record.forkSnapshot || (record.runProjectId && record.runProjectId !== projectKey)
          || (record.runAccountScopeId && record.runAccountScopeId !== options.accountScopeId)) continue;
        const replaced = record.nativeRequestId && record.nativeRequestId !== journal.requestId;
        if (replaced && (!Array.isArray(journal.supersedes) || !journal.supersedes.includes(record.nativeRequestId)
          || journal.accountScopeId !== options.accountScopeId || journal.projectKey !== projectKey)) continue;
        const rawAnswer = journal.ownerLost && journal.final?.ok && journal.final.assistantMessage;
        const answer = rawAnswer && (options.projectAnswer?.(rawAnswer) ?? rawAnswer);
        const truncated = journal.final?.answerTruncated === true;
        if (truncated) options.onTruncated?.(record.id);
        // An orphan decision proves only that the owner was absent. A later
        // scoped terminal answer can still replace the reload placeholder.
        const orphanAnswer = record.status === 'interrupted' && record.interruptedDraft?.reason === 'extension_reloaded'
          && journal.terminal && answer && journal.accountScopeId === options.accountScopeId && journal.projectKey === projectKey;
        if (options.requireOwnerLost && existing && !orphanAnswer && !['running', 'pending'].includes(record.status)) {
          if (answer && !record.events?.some(event => event.detailStructured?.conclusion === answer
            || (event.streamRole === 'assistant' && event.title === answer))) continue;
          if (!truncated) acknowledgeIds.push(journal.requestId);
          continue;
        }
        if (!existing && session.runs?.length >= 20) {
          options.onHistoryFull?.(record.id);
          continue;
        }
        const change = touch(session, record.id);
        if (!existing) {
          session.runs ||= [];
          session.runs.push(record);
        }
        if (!record.runProjectId) record.runProjectId = projectKey;
        switchNativeRequest(record, journal.requestId);
        if (journal.operation === 'compact') {
          record.operation = 'compact';
          if (!record.codexThreadId) record.codexThreadId = String(journal.threadId || '');
          if (session.contextUsage?.threadId === record.codexThreadId
            && Date.parse(session.contextUsage.observedAt || '') < Date.parse(record.startedAt || '')) {
            session.contextUsage = null;
          }
        }
        if (record.status === 'running') {
          options.normalizeInterruptedRun?.(record);
        }
        const reloadReports = (record.events || []).filter(event => event?.failure?.source === 'panel_reload');
        record.events = (record.events || []).filter(event => event?.failure?.source !== 'panel_reload');
        const replaceThread = journal.failedThreadId && session.codexThreadId === journal.failedThreadId;
        const lastSequence = Number(record.nativeEventSeq || 0);
        for (const entry of Array.isArray(journal.events) ? journal.events : []) {
          const sequence = Number(entry?.sequence || 0);
          if (sequence <= lastSequence) {
            continue;
          }
          const raw = entry?.event || {};
          if (raw.type === 'codex.turn.bound') {
            if (!journal.failedThreadId && (!journal.pendingRecovery || !session.codexThreadId)) {
              session.codexThreadId = String(raw.detail?.threadId || session.codexThreadId || '');
            }
            record.codexThreadId = String(raw.detail?.threadId || record.codexThreadId || '');
            record.codexTurnId = String(raw.detail?.turnId || record.codexTurnId || '');
            record.nativeEventSeq = sequence;
            continue;
          }
          // Non-display state (for example context usage) must also recover
          // from the journal, after the owning thread/turn has been bound.
          options.onRawEvent?.(raw, { record, session, sequence, journal });
          const recovered = options.mapEvent?.(raw, journal);
          if (recovered) {
            if (recovered.kind === 'stream') {
              options.upsertStream?.(record, recovered);
            } else {
              const events = [...(record.events || []), recovered];
              if (events.length > (options.maxEvents || 300)) record.eventsTrimmed = true;
              record.events = events.slice(-(options.maxEvents || 300));
            }
          }
          record.nativeEventSeq = sequence;
        }
        if (journal.failedThreadId) {
          record.codexThreadId = journal.final?.threadId || (record.codexThreadId !== journal.failedThreadId && record.codexThreadId) || '';
          if (replaceThread) session.codexThreadId = record.codexThreadId;
        }
        let recoveredAnswer;
        if (answer && options.recoverAnswer) {
          // Native completion proves the answer, not the outcome of any page
          // writes. Retain the interrupted state and restore the answer once.
          const recovered = options.recoverAnswer(session, record, answer, journal.updatedAt);
          // The completed stream collapses whitespace. Compare that projection
          // only for deduplication and keep the original Markdown in the report.
          const conclusion = recovered.report.detailStructured.conclusion;
          recoveredAnswer = conclusion;
          const streamText = conclusion.replace(/\s+/g, ' ').trim();
          record.events = record.events.filter(event => {
            if (event.streamRole !== 'assistant') return true;
            const text = event.title?.replace(/\s+/g, ' ').trim();
            return text !== streamText && !(truncated && streamText.endsWith('…')
              && text?.startsWith(streamText.slice(0, -1)));
          });
          if (!record.events.some(event => event.kind === 'report' && event.detailStructured?.conclusion === conclusion)) {
            if (record.events.length + 1 > (options.maxEvents || 300)) record.eventsTrimmed = true;
            record.events = [...record.events, recovered.report].slice(-(options.maxEvents || 300));
          }
          if (!change.appliedHistory) change.history = session.history;
          change.appliedHistory = session.history = recovered.history;
        } else if (reloadReports.length) {
          const events = [...(record.events || []), ...reloadReports];
          if (events.length > (options.maxEvents || 300)) record.eventsTrimmed = true;
          record.events = events.slice(-(options.maxEvents || 300));
        }
        if (record.status === 'running' || record.status === 'interrupted' || (journal.pendingRecovery && record.status === 'pending')) {
          record.status = 'interrupted';
          record.finishedAt = journal.updatedAt || new Date().toISOString();
          record.interruptedDraft = {
            requestId: journal.requestId,
            threadId: journal.failedThreadId ? record.codexThreadId : session.codexThreadId || '',
            turnId: record.codexTurnId || '',
            lastEventSeq: record.nativeEventSeq || 0,
            reason: journal.ownerLost ? 'page_owner_lost' : 'page_reload'
          };
        }
        if (!options.requireOwnerLost) options.pauseSessionQueue?.(session, 'page_reload');
        change.appliedThreadId = session.codexThreadId;
        change.appliedUsageAt = session.contextUsage?.observedAt;
        if (!truncated) acknowledgeIds.push(journal.requestId);
        recoveredRuns.push({ sessionId: session.id, runId: record.id,
          ...(recoveredAnswer ? { answer: recoveredAnswer, requestId: journal.requestId } : {}),
          projectId: projectKey, accountScopeId: options.accountScopeId });
      }
      settleOrphans?.(touch);
      if (queueRecovery) queueRecovery.reconcile(touch);
      function scheduleRecheck(delay, retry = false) {
        if (!isCurrent() || typeof options.onRecheck !== 'function') return;
        clearTimeout(recoveryTimer);
        recoveryTimer = setTimeout(() => {
          recoveryTimer = null;
          if (isCurrent()) Promise.resolve(options.onRecheck(retry)).catch(() => {});
        }, Math.min(delay, 2147483647));
      }
      if (result.changed && options.persist) {
        try {
          await options.persist({ recoveryRuns: recoveredRuns, queueMutations: result.queueMutations, requireDurable: true });
        } catch (error) {
          rollback();
          if (error?.code !== 'queue_revision_conflict' || flight.retry) throw error;
          flight.retry = true;
          if (!flight.rerun) scheduleRecheck(250, true);
          return { changed: false, acknowledgeIds: [] };
        }
      }
      if (options.persist) for (const requestId of acknowledgeIds) {
        if (!isCurrent()) break;
        await acknowledge(requestId).catch(() => false);
      }
      if (result.recheckAfterMs !== null) scheduleRecheck(result.recheckAfterMs);
      return result;
    }

    function destroy() {
      destroyed = true;
      cancelRecovery();
      bindingWaiter?.(false);
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      try {
        port?.disconnect?.();
      } catch (_error) {
        // Best effort.
      }
      port = null;
      binding = null;
    }

    connect();
    return { acknowledge, bind, bindBrowserRun, cancelRecovery, destroy, getOwner: () => binding ? { ...binding } : null,
      knownJournals, listJournals, observedOwnerChange, refreshObservedRun, timelineState, prepareRetry, recoverJournals, release };
  }

  function createInterruptedRun(journal, projectKey, statusText) {
    return { id: journal.clientRunId, task: journal.task || 'interrupted task', mode: journal.mode || 'ask',
      ...(journal.operation === 'compact' ? { operation: 'compact', codexThreadId: String(journal.threadId || '') } : {}),
      model: journal.model || '', status: 'interrupted', statusText, runProjectId: projectKey,
      startedAt: journal.createdAt || new Date().toISOString(), finishedAt: journal.updatedAt || new Date().toISOString(),
      events: [], attachments: [], undoOperations: [], undoTrackedChanges: [], undoExpectedFiles: [] };
  }

  function mapRecoveredEvent(raw, journal, options) {
    const activity = options.mapActivity(raw);
    if (!activity?.visible || activity.kind === 'technical') return null;
    return { kind: activity.kind || 'activity', title: options.sanitizeText(activity.title) || 'Event',
      status: activity.status || 'running', detail: options.sanitizeValue(activity.detail),
      timestamp: raw.timestamp || journal.updatedAt || new Date().toISOString(),
      streamKey: options.sanitizeText(activity.streamKey), streamRole: options.sanitizeText(activity.streamRole),
      appendText: options.sanitizeText(activity.appendText), replaceText: activity.replaceText };
  }

  return { create, createInterruptedRun, mapRecoveredEvent, getStartupRequestId, switchNativeRequest };
});
