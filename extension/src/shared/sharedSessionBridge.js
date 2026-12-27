(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./sharedSessionTransfer'), require('./chatQuotes'), require('./sessionState'));
  else root.CodexOverleafModuleRegistry.define('SharedSessionBridge', ['SharedSessionTransfer', 'ChatQuotes', 'SessionState'], factory);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Transfer, ChatQuotes, SessionState) {
  'use strict';
  const MESSAGE = 'codex-overleaf/shared-sessions-v1';
  const LOCK_PORT = 'codex-overleaf/shared-session-lock-v1';
  const CHANGE_KEY = 'codex-overleaf-shared-sessions-changed-v1';
  const BASE = Symbol('shared-session-base');
  const failure = (code, message) => Object.assign(new Error(message), { code });
  const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
  const clean = record => {
    const result = clone(record);
    if (result) delete result.sharedRevision;
    return result;
  };

  function createBridge(environment = globalThis) {
    const chromeApi = environment.chrome;
    const clientId = environment.crypto?.randomUUID?.() || 'page-' + Date.now() + '-' + Math.random();
    const migrations = new Map(), baselines = new Map(), heldLocks = new Map();
    const storedIds = new Set(), discardedDrafts = new Set();
    const serializedBaselines = new WeakMap();
    let legacy, wrapped;
    function enabled() {
      return Boolean(chromeApi?.runtime?.sendMessage && chromeApi?.runtime?.connect
        && environment.location?.protocol === 'https:'
        && ['overleaf.com', 'www.overleaf.com', 'cn.overleaf.com'].includes(environment.location?.hostname)
        && /^\/project(?:\/|$)/.test(environment.location?.pathname || ''));
    }
    function capture(projectId = '', accountScopeId) {
      const current = environment.codexOverleafDeriveAccountScopeId?.();
      if (!current || (accountScopeId && current !== accountScopeId))
        throw failure('account_scope_unavailable', 'A stable matching Overleaf account is required for shared history.');
      return { accountScopeId: current, projectId };
    }
    function assertScope(value) { capture(value.projectId, value.accountScopeId); }
    const cacheKey = (value, id) => value.accountScopeId + ':' + id;
    const draftKey = ({ accountScopeId, projectId, id, createdAt }) => JSON.stringify([accountScopeId, projectId, id, createdAt]);
    const lockKey = (kind, value) => kind === 'review' ? 'review:' + JSON.stringify([value.accountScopeId, value.projectId, value.runId]) : kind === 'preferences' ? 'preferences' : 'state:' + value.accountScopeId;
    async function request(method, value, args = {}) {
      assertScope(value);
      const lock = heldLocks.get(lockKey('state', value));
      if (lock?.lost) throw failure('storage_lock_lost', 'The background storage connection was lost.');
      const response = await chromeApi.runtime.sendMessage({
        ...args, type: MESSAGE, method, scope: value, clientId, lockToken: lock?.token || ''
      });
      assertScope(value);
      if (!response?.ok)
        throw failure(response?.error?.code || 'shared_store_unavailable',
          response?.error?.message || 'Shared history is unavailable. Reload the extension and this page.');
      // Reads and write receipts establish existence even when the visible
      // merge baseline must stay unchanged (including reads inside a lock).
      const rows = method === 'get' ? [response.result] : method === 'list' ? response.result.records
        : ['put', 'put-compressed', 'import'].includes(method) ? response.result : [];
      for (const row of rows) {
        if (row?.id && row.accountScopeId === value.accountScopeId) storedIds.add(cacheKey(value, row.id));
      }
      return response.result;
    }

    // Live ports own the locks. Worker/page termination releases them without
    // allowing a stale client to silently fall back to an origin-local lock.
    async function acquire(kind, value, work, { onLost, readOnly } = {}) {
      assertScope(value);
      const key = lockKey(kind, value), port = chromeApi.runtime.connect({ name: LOCK_PORT });
      let timer, heartbeat, released = false, lock = null, rejectGrant;
      const granted = new Promise((resolve, reject) => {
        rejectGrant = reject;
        port.onMessage.addListener(message => {
          if (message?.type === 'busy') { reject(failure('review_busy', 'Another page is reviewing this run. Wait for it to finish.')); return; }
          if (message?.type !== 'granted' || lock || released) return;
          clearTimeout(timer);
          lock = { token: message.token, deadlineAt: message.deadlineAt, lost: false };
          // A local discard's absence check has no nested writes. Other
          // same-page writers must queue behind it instead of borrowing it.
          if (!readOnly) heldLocks.set(key, lock);
          resolve();
        });
        port.onDisconnect.addListener(() => {
          // Read lastError to consume the runtime's disconnected-port warning.
          void chromeApi.runtime.lastError;
          if (lock) { lock.lost = true; if (!released) onLost?.(lock.token); }
          if (!released) reject(failure('storage_lock_lost', 'The shared history lock disconnected.'));
        });
        timer = environment.setTimeout(() => reject(failure('storage_lock_timeout',
          'Another page is saving history. Retry after it finishes.')), 20000);
      });
      try {
        heartbeat = environment.setInterval(() => {
          try { port.postMessage({ type: 'ping' }); }
          catch (_error) {
            if (lock) lock.lost = true;
            rejectGrant(failure('storage_lock_lost', 'The shared history lock disconnected.'));
          }
        }, 15000);
        port.postMessage({ type: 'acquire', kind, scope: value });
        await granted;
        assertScope(value);
        const assertOwner = () => { assertScope(value); if (lock.lost) throw failure('storage_lock_lost', 'The shared review owner disconnected.'); };
        assertOwner.token = lock.token;
        assertOwner.markDispatched = async () => {
          assertOwner();
          const lease = await request('review-dispatched', value, { runId: value.runId, reviewToken: lock.token });
          assertOwner(); assertOwner.deadlineAt = lease.deadlineAt; return lease.deadlineAt;
        };
        const result = await work(assertOwner);
        assertScope(value);
        if (lock.lost) throw failure('storage_lock_lost', 'The shared history lock was lost before completion.');
        return result;
      } finally {
        released = true;
        if (kind === 'review' && lock && !lock.lost) {
          await new Promise(resolve => {
            const done = message => { if (message?.type === 'released') { port.onMessage.removeListener(done); environment.clearTimeout(releaseTimer); resolve(); } };
            const releaseTimer = environment.setTimeout(resolve, 2000);
            port.onMessage.addListener(done);
            try { port.postMessage({ type: 'release-review', token: lock.token }); } catch (_) { resolve(); }
          });
        }
        environment.clearTimeout(timer);
        environment.clearInterval(heartbeat);
        if (heldLocks.get(key) === lock) heldLocks.delete(key);
        port.disconnect();
      }
    }
    async function migrate(value) {
      const account = value.accountScopeId;
      if (!migrations.has(account)) {
        const pending = (async () => {
          const status = await request('migration-status', value);
          if (status.complete) return;
          if (!legacy) throw failure('shared_store_unavailable', 'Legacy history storage is not ready.');
          // Read the original site DB once. Only explicitly owned records may
          // cross origins. Unknown-account rows remain untouched for recovery.
          const records = (await legacy.getAllSessions())
            .filter(record => record?.accountScopeId === account && record.projectId && record.id);
          await acquire('state', value, async () => {
            for (const record of records) {
              const recordScope = capture(record.projectId, account);
              await request('import', recordScope, {
                record: legacy.buildSessionRecord(record, { preserveRunActionPayload: true })
              });
            }
            await request('migration-complete', value);
          });
        })();
        migrations.set(account, pending);
        pending.catch(() => { if (migrations.get(account) === pending) migrations.delete(account); });
      }
      await migrations.get(account);
      assertScope(value);
    }
    async function withLock(kind, input, work, options) {
      const value = capture(input.projectId, input.accountScopeId);
      await migrate(value); // Before acquiring either lock: no migration/lock cycle.
      return acquire(kind, value, work, options);
    }
    async function withWrite(value, work) {
      await migrate(value);
      const held = heldLocks.get(lockKey('state', value));
      if (held) {
        if (held.lost) throw failure('storage_lock_lost', 'The shared history lock was lost.');
        return work();
      }
      return acquire('state', value, work);
    }
    function tag(record, value, adopt) {
      if (!record) return record;
      const base = clean(record);
      if (adopt) baselines.set(cacheKey(value, record.id), base);
      Object.defineProperty(record, BASE, { value: base, enumerable: true });
      return record;
    }
    // List reads keep a per-record merge base without changing the visible view's
    // baseline. Hydration explicitly adopts; passive refresh adopts after apply.
    async function list(projectId = '', adopt = false) {
      const value = capture(projectId);
      await migrate(value);
      const result = []; let after = '';
      do {
        const page = await request('list', value, { after });
        for (const record of page.records) {
          result.push(tag(record, value, adopt && !heldLocks.has(lockKey('state', value))));
        }
        after = page.next;
      } while (after);
      return result;
    }
    function adopt(records) {
      const value = capture();
      for (const record of records) {
        if (record.accountScopeId === value.accountScopeId) {
          storedIds.add(cacheKey(value, record.id));
          baselines.set(cacheKey(value, record.id), clean(record));
        }
      }
    }
    function hasLocalChanges(session) {
      const base = baselines.get(cacheKey(capture(), session.id));
      return Boolean(base && (session.updatedAt !== base.updatedAt || session.task !== base.task
        || JSON.stringify(ChatQuotes.normalizeList(session.chatQuotes)) !== JSON.stringify(ChatQuotes.normalizeList(base.chatQuotes))));
    }
    function wasStored(id) { return storedIds.has(cacheKey(capture(), id)); }
    async function discardUnstoredSession(id, expectedScope) {
      // Queue behind earlier snapshots. A first write that landed during
      // confirmation is a change, not permission to delete the new row.
      return withLock('state', expectedScope, async assertOwner => {
        expectedScope.assertCurrent();
        const latest = await get(id, { adopt: false });
        assertOwner();
        expectedScope.assertCurrent();
        if (latest !== null || wasStored(id))
          throw failure('shared_session_conflict', 'The session changed during confirmation.');
        discardedDrafts.add(draftKey({ ...expectedScope, id }));
      }, { readOnly: true });
    }
    function matchesBaseline(record) {
      const base = baselines.get(cacheKey(capture(record.projectId, record.accountScopeId), record.id));
      if (!base || base.projectId !== record.projectId || record.updatedAt !== base.updatedAt || record.task !== base.task) return false;
      const { sharedRevision, ...view } = record;
      const proposed = JSON.stringify(view);
      let cached = serializedBaselines.get(base);
      if (!cached) {
        cached = { raw: JSON.stringify(base) };
        serializedBaselines.set(base, cached);
      }
      if (proposed === cached.raw) return true;
      if (cached.projected === undefined) {
        const session = SessionState.normalizePanelState({ sessions: [base] }).sessions[0];
        cached.projected = JSON.stringify(legacy.buildSessionRecord({ ...session, projectId: base.projectId,
          accountScopeId: base.accountScopeId }, { preserveRunActionPayload: true }));
      }
      return proposed === cached.projected;
    }
    function acknowledgeReviewBaseline(base, record, receipt, runIds) {
      if (!base || !receipt) return base;
      // Only this caller's acknowledged review fields have been submitted.
      // The envelope base still describes its own view, never the latest read.
      return { ...base, runs: (base.runs || []).map(run => {
        const proposed = record.runs?.find(item => item.id === run.id);
        const saved = receipt.runs?.find(item => item.id === run.id);
        return runIds.includes(run.id) && proposed && saved
          && legacy.reviewStateSnapshot(proposed) === legacy.reviewStateSnapshot(saved)
          ? legacy.copyRunReviewState(run, proposed) : run;
      }) };
    }
    async function put(records, options = {}) {
      if (!records.length) return [];
      const value = capture(records[0].projectId, records[0].accountScopeId);
      if (records.some(record => record.projectId !== value.projectId || record.accountScopeId !== value.accountScopeId))
        throw failure('shared_store_scope_mismatch', 'A session batch must belong to one account and project.');
      return withWrite(value, async () => {
        // A page snapshot can have been captured before a local-only discard
        // and queued behind its final absence check. Keep unrelated rows.
        if (discardedDrafts.size) records = records.filter(record => !discardedDrafts.has(draftKey(record)));
        if (!records.length) return [];
        const entries = records.map(record => {
          let base = record[BASE] || baselines.get(cacheKey(value, record.id)) || null;
          const receipt = options.reviewReceipts?.find(saved => saved.id === record.id
            && saved.projectId === record.projectId && saved.accountScopeId === record.accountScopeId);
          base = acknowledgeReviewBaseline(base, record, receipt, options.reviewRunIds || []);
          return { record: clean(record), base };
        });
        const transfer = await Transfer.encode(entries);
        const written = await request(transfer.method, value, { ...transfer.payload, reviewRunIds: options.reviewRunIds || [] });
        // Keep the caller's submitted view as its merge baseline. A merged
        // remote change has not necessarily been applied to the visible UI.
        if (options.adopt !== false) {
          for (const entry of entries) {
            const view = options.submittedViews ? options.submittedViews.get(entry.record.id) : entry.record;
            if (view) baselines.set(cacheKey(value, view.id), clean(view));
          }
        }
        return written;
      });
    }
    async function get(id, options = {}) {
      const value = capture();
      await migrate(value);
      const record = await request('get', value, { id });
      return tag(record, value, options.adopt !== false && !heldLocks.has(lockKey('state', value)));
    }
    async function putSessionReviewState(record, runIds) {
      const value = capture(record.projectId, record.accountScopeId);
      const ids = new Set(runIds);
      const assertOwners = () => {
        assertScope(value);
        for (const runId of ids) {
          const owner = heldLocks.get(lockKey('review', { ...value, runId }));
          if (!owner || owner.lost) throw failure('storage_lock_lost', 'The shared review owner disconnected.');
        }
      };
      assertOwners();
      return withWrite(value, async () => {
        assertOwners();
        const latest = await request('get', value, { id: record.id });
        if (!latest) throw failure('shared_session_deleted', 'The session no longer exists.');
        if (latest.projectId !== value.projectId || latest.accountScopeId !== value.accountScopeId)
          throw failure('shared_store_scope_mismatch', 'The session does not belong to the captured account and project.');
        const proposed = new Map((record.runs || []).map(run => [run.id, run]));
        const identity = run => {
          const snapshot = run.executionSnapshot;
          const { chatQuotes, ...metadata } = snapshot ?? {};
          return JSON.stringify([
            ...['id', 'runProjectId', 'runAccountScopeId', 'startedAt', 'nativeEventSeq',
              'codexThreadId', 'codexTurnId', 'forkSnapshot'].map(key => run[key] ?? null),
            snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? metadata : snapshot ?? null,
            ChatQuotes.normalizeList(Object.hasOwn(run, 'chatQuotes') ? run.chatQuotes : chatQuotes)
          ]);
        };
        for (const id of ids) {
          const current = latest.runs?.find(run => run.id === id), incoming = proposed.get(id);
          if (!current || !incoming || incoming.runProjectId !== value.projectId
            || (incoming.runAccountScopeId && incoming.runAccountScopeId !== value.accountScopeId)
            || identity(current) !== identity(incoming))
            throw failure('review_context_changed', 'The shared review run is no longer available in its original scope.');
        }
        const next = { ...clean(latest), runs: latest.runs.map(run => {
          if (!ids.has(run.id) || run.undoStatus === 'applied' || ['accepted', 'rejected'].includes(run.trackedChangeStatus)) return run;
          return legacy.copyRunReviewState(run, proposed.get(run.id));
        }) };
        const transfer = await Transfer.encode([{ record: next, base: clean(latest) }]);
        assertOwners();
        await request(transfer.method, value, { ...transfer.payload, reviewRunIds: [...ids] });
        const saved = await request('get', value, { id: record.id });
        assertOwners();
        if (!saved || saved.projectId !== value.projectId || saved.accountScopeId !== value.accountScopeId
          || [...ids].some(id => {
            const run = saved.runs?.find(run => run.id === id);
            return !run || identity(run) !== identity(proposed.get(id))
              || legacy.reviewStateSnapshot(run) !== legacy.reviewStateSnapshot(proposed.get(id));
          })) throw failure('review_state_not_persisted', 'The review outcome was not durably saved. Check Overleaf before retrying.');
        // A later envelope retry must also recognize the review already saved,
        // without adopting any peer envelope fields from this readback.
        const key = cacheKey(value, record.id), base = baselines.get(key);
        if (base) baselines.set(key, acknowledgeReviewBaseline(base, record, saved, [...ids]));
        return saved;
      });
    }
    async function erase(method, projectId = '', id, expectedScope) {
      if (method === 'clear-account' && !expectedScope?.accountScopeId)
        throw failure('account_scope_unavailable', 'A stable matching Overleaf account is required for shared history.');
      const value = capture(projectId, expectedScope?.accountScopeId);
      return withWrite(value, () => {
        expectedScope?.assertCurrent?.();
        return request(method, value, { id, expectedAccountScopeId: expectedScope?.accountScopeId,
          expectedProjectId: method === 'delete' ? expectedScope?.projectId : undefined,
          expectedRevision: expectedScope?.expectedRevision, confirmedAt: expectedScope?.confirmedAt });
      });
    }
    function decorate(api) {
      legacy = api;
      wrapped = { ...api };
      const route = (name, shared) => {
        wrapped[name] = function (...args) {
          return enabled() ? shared(...args) : api[name](...args);
        };
      };
      route('buildSessionRecord', (input, options) => {
        const record = api.buildSessionRecord(input, options);
        const base = input[BASE] || baselines.get(cacheKey({ accountScopeId: record.accountScopeId }, record.id));
        if (base) Object.defineProperty(record, BASE, { value: base, enumerable: true });
        return record;
      });
      route('getAllSessions', () => list());
      route('getRecord', (store, id, options) => store === 'sessions' ? get(id, options) : api.getRecord(store, id));
      route('getAllByIndex', async (store, index, value) => {
        if (store !== 'sessions') return api.getAllByIndex(store, index, value);
        const records = await list(index === 'projectId' ? value : '');
        return records.filter(record => record[index] === value);
      });
      route('claimSessionsForAccount', async (projectId, accountScopeId, deleted = []) => {
        capture(projectId, accountScopeId);
        return (await list(projectId, true)).filter(record => !deleted.includes(record.id));
      });
      route('putRecord', async (store, record, options) =>
        store === 'sessions' ? (await put([record], options))[0] : api.putRecord(store, record));
      route('putRecords', (store, records, options) =>
        store === 'sessions' ? put(records, options) : api.putRecords(store, records));
      route('deleteRecord', (store, id, expectedScope) =>
        store === 'sessions' ? erase('delete', expectedScope?.projectId || '', id, expectedScope)
          : api.deleteRecord(store, id));
      route('deleteByIndex', async (store, index, value) => {
        if (store !== 'sessions') return api.deleteByIndex(store, index, value);
        if (index === 'projectId') return erase('clear-project', value);
        for (const record of (await list()).filter(record => record[index] === value))
          await erase('delete', record.projectId, record.id);
      });
      route('clearStore', (store, expectedScope) =>
        store === 'sessions' ? erase('clear-account', '', undefined, expectedScope) : api.clearStore(store));
      async function clearHistory(expectedScope, preflight) {
        const accountScopeId = expectedScope?.accountScopeId;
        const assertCurrent = () => {
          if (!enabled() || typeof accountScopeId !== 'string' || accountScopeId !== (environment.codexOverleafDeriveAccountScopeId?.() || ''))
            throw failure('account_scope_unavailable', 'A stable matching Overleaf account is required for shared history.');
          expectedScope.assertCurrent?.();
        };
        assertCurrent();
        const records = (await api.getAllSessions()).filter(record => (record.accountScopeId || '') === accountScopeId);
        assertCurrent();
        const { confirmedAt } = expectedScope;
        const busyBackups = records.filter(record => record.pendingInputs?.some(item => item?.status === 'claimed')
          || record.runs?.some(run => run?.status === 'running' || run?.undoStatus === 'running' || run?.retryingWriteback));
        const superseded = accountScopeId && busyBackups.length && busyBackups.every(record => record.id && record.projectId)
          && (await request('migration-status', capture('', accountScopeId)))?.complete === true;
        assertCurrent();
        if ((busyBackups.length && !superseded) || (Number.isFinite(confirmedAt)
          && records.some(record => record.runs?.some(run => Date.parse(run?.startedAt) >= confirmedAt))))
          throw failure('history_clear_busy', 'A run is in progress or started during confirmation.');
        if (preflight) {
          if (accountScopeId && await request('preflight-clear-account', capture('', accountScopeId), {
            expectedAccountScopeId: accountScopeId, confirmedAt
          }) !== true) throw failure('shared_store_unavailable', 'Shared history could not be verified.');
          assertCurrent();
          return;
        }
        if (accountScopeId) await erase('clear-account', '', undefined, expectedScope);
        for (const record of records) {
          assertCurrent();
          await api.deleteRecord('sessions', record.id);
        }
        assertCurrent();
        if (!accountScopeId) return;
        await api.clearAuxiliaryStores();
        assertCurrent();
        baselines.clear();
      }
      wrapped.preflightClearAllStores = expectedScope => clearHistory(expectedScope, true);
      wrapped.clearAllStores = expectedScope => clearHistory(expectedScope, false);
      route('listRecentProjectsAcrossAccount', async options => {
        if (!options?.accountScopeId) return [];
        capture('', options.accountScopeId);
        return api.filterRecentProjectsAcrossAccount(await list(), options);
      });
      Object.assign(wrapped, {
        sharedSessionsEnabled: enabled,
        withSharedReviewLock: async (input, work) => {
          const value = { ...capture(input.projectId, input.accountScopeId), runId: input.runId };
          return acquire('review', value, work, { onLost: input.onLost });
        },
        hasSharedReviewOwner: input => request('review-owner', capture(input.projectId, input.accountScopeId), { runId: input.runId }),
        withSharedLock: withLock,
        readSharedProjectSnapshot: projectId => list(projectId, false),
        adoptSharedSessionBaseline: adopt,
        hasUnpersistedSharedSession: hasLocalChanges,
        matchesSharedSessionBaseline: matchesBaseline,
        wasSharedSessionStored: wasStored,
        discardUnstoredSession,
        putSessionReviewState
      });
      return wrapped;
    }
    function subscribe(listener) {
      if (!enabled() || !chromeApi.storage?.onChanged) return () => {};
      const onChange = (changes, area) => {
        const change = changes[CHANGE_KEY]?.newValue;
        if (area !== 'local' || !change || change.clientId === clientId) return;
        const account = environment.codexOverleafDeriveAccountScopeId?.();
        if (account && change.accountScopeId === account) listener(change);
      };
      chromeApi.storage.onChanged.addListener(onChange);
      return () => chromeApi.storage.onChanged.removeListener(onChange);
    }
    return { enabled, decorate, withLock, subscribe,
      async readMeta(input) {
        const value = capture(input.projectId, input.accountScopeId);
        await migrate(value);
        return request('meta-read', value);
      },
      async writeMeta(input, meta) {
        const value = capture(input.projectId, input.accountScopeId);
        return request('meta-write', value, { meta });
      }
    };
  }
  return { createBridge, ...createBridge() };
});
