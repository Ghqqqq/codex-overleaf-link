(function (root, factory) {
  const api = typeof module === 'object' && module.exports
    ? factory(require('./shared/sharedSessionTransfer'), require('./shared/chatQuotes'))
    : factory(root.CodexOverleafSharedSessionTransfer, root.CodexOverleafChatQuotes);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CodexOverleafSharedSessionsBackground = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Transfer, ChatQuotes) {
  'use strict';
  const MESSAGE = 'codex-overleaf/shared-sessions-v1';
  const LOCK_PORT = 'codex-overleaf/shared-session-lock-v1';
  const REVIEW_LEASE_PREFIX = 'codex-overleaf-review-lease-v1:';
  const CHANGE_KEY = 'codex-overleaf-shared-sessions-changed-v1';
  const HOSTS = ['overleaf.com', 'www.overleaf.com', 'cn.overleaf.com'];
  const META_PREFIX = 'codex-overleaf-scoped-persistence-v1:';
  const MAX_BYTES = 8 * 1024 * 1024;
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
  const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function sameRecord(left, right) {
    if (left === right) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object'
      || Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every(key => own(right, key) && sameRecord(left[key], right[key]));
  }
  const failure = (code, message) => Object.assign(new Error(message), { code });
  const conflict = () => failure('shared_session_conflict', 'The same session was edited in another tab. Refresh its history before retrying; the local draft was kept.');
  function part(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\0\r\n]/.test(value))
      throw failure('shared_store_scope_invalid', 'The shared session identity is invalid.');
    return value;
  }
  function scope(input) {
    return { accountScopeId: part(input?.accountScopeId), projectId: typeof input?.projectId === 'string' ? input.projectId : '', ...(input?.runId ? { runId: part(input.runId) } : {}) };
  }
  function keyFor(kind, value) {
    return kind === 'review' ? 'review:' + JSON.stringify([value.accountScopeId, part(value.projectId), part(value.runId)])
      : kind === 'preferences' ? 'preferences'
      : 'state:' + encodeURIComponent(value.accountScopeId);
  }
  function metaKey(value) {
    return META_PREFIX + encodeURIComponent(value.accountScopeId) + ':' + encodeURIComponent(value.projectId);
  }

  // Three-way merge preserves changes made by another tab to untouched fields.
  // Conflicting edits fail closed; removed records are never silently revived.
  function mergeValue(base, current, incoming, field = '') {
    if (equal(incoming, base)) return clone(current);
    if (equal(current, base) || equal(current, incoming)) return clone(incoming);
    if (field === 'updatedAt' || field === 'lastActivityAt')
      return (Date.parse(current) || 0) >= (Date.parse(incoming) || 0) ? current : incoming;
    if (Array.isArray(base) && Array.isArray(current) && Array.isArray(incoming)) {
      if (['runs', 'pendingInputs'].includes(field)
        && [base, current, incoming].every(items => items.every(item => item && typeof item.id === 'string')
          && new Set(items.map(item => item.id)).size === items.length)) {
        const before = new Map(base.map(item => [item.id, item]));
        const latest = new Map(current.map(item => [item.id, item]));
        const proposed = new Map(incoming.map(item => [item.id, item]));
        const ids = [...current.map(item => item.id), ...incoming.map(item => item.id).filter(id => !latest.has(id))];
        return ids.map(id => mergeValue(before.get(id), latest.get(id), proposed.get(id)))
          .filter(item => item !== undefined);
      }
      const extendsBase = items => items.length >= base.length && base.every((item, i) => equal(item, items[i]));
      if (extendsBase(current) && extendsBase(incoming)) {
        const result = clone(current), seen = new Set(result.map(item => JSON.stringify(item)));
        for (const item of incoming.slice(base.length)) {
          const key = JSON.stringify(item);
          if (!seen.has(key)) { result.push(clone(item)); seen.add(key); }
        }
        return result;
      }
    }
    if (base && current && incoming && !Array.isArray(base) && !Array.isArray(current) && !Array.isArray(incoming)
      && [base, current, incoming].every(value => typeof value === 'object')) {
      const result = {};
      for (const key of new Set([...Object.keys(base), ...Object.keys(current), ...Object.keys(incoming)])) {
        if (key === 'sharedRevision') continue;
        const value = mergeValue(base[key], current[key], incoming[key], key);
        if (value !== undefined) Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
      }
      return result;
    }
    throw conflict();
  }

  function titleValue(record) {
    return { title: record.title || '', titleSource: record.titleSource === 'manual' ? 'manual' : 'auto' };
  }
  function manualTitleChange(base, next) {
    return next.titleSource === 'manual' ? next.title !== base.title : base.titleSource === 'manual';
  }
  function mergeTitle(base, current, incoming) {
    const before = titleValue(base), stored = titleValue(current), proposed = titleValue(incoming);
    if (equal(proposed, before)) return stored;
    if (equal(stored, before) || equal(stored, proposed)) return proposed;
    // Auto derivations (including legacy normalization) carry no rename intent.
    if (!manualTitleChange(before, proposed)) return stored;
    if (!manualTitleChange(before, stored)) return proposed;
    // The pair is one intent; merging its scalar members separately could
    // combine a peer rename with this page's reset to auto.
    throw conflict();
  }
  function draftConsumption(record) {
    const marker = record.draftConsumption;
    return record.task === '' && typeof marker?.task === 'string' && marker.task
      && typeof marker.runId === 'string' && marker.runId
      && (record.runs || []).some(run => run.id === marker.runId && !run.forkSnapshot
        && run.runProjectId === record.projectId) ? marker : null;
  }
  function mergeChatQuotes(base, current, incoming) {
    const proposed = ChatQuotes.normalizeList(incoming);
    const baseIds = new Set(ChatQuotes.normalizeList(base).map(quote => quote.id));
    const proposedIds = new Set(proposed.map(quote => quote.id));
    // A draft clear removes the quotes the tab saw. Keep additions from peers.
    const retained = ChatQuotes.normalizeList(current).filter(quote => !baseIds.has(quote.id) || proposedIds.has(quote.id));
    const retainedIds = new Set(retained.map(quote => quote.id));
    const added = proposed.filter(quote => !baseIds.has(quote.id) && !retainedIds.has(quote.id));
    const result = ChatQuotes.validateList([...retained, ...added]);
    if (!result.ok) throw conflict();
    return result.quotes;
  }
  function mergeSession(base, current, incoming) {
    const currentConsumption = draftConsumption(current), incomingConsumption = draftConsumption(incoming);
    const consumed = marker => marker && marker.task === base.task && !equal(marker, base.draftConsumption);
    let task;
    if (equal(incoming.task, base.task)) task = current.task;
    else if (equal(current.task, base.task) || equal(current.task, incoming.task)) task = incoming.task;
    else if (consumed(incomingConsumption)) task = current.task;
    else if (consumed(currentConsumption)) task = incoming.task;
    else task = mergeValue(base.task, current.task, incoming.task, 'task');

    const result = { ...mergeTitle(base, current, incoming) };
    if (task !== undefined) result.task = clone(task);
    // Summaries are derived metadata, never a second draft edit. Prefer the
    // stored summary when both sides have the winning task (including legacy forms).
    const taskOwner = equal(task, current.task) ? current : incoming;
    if (taskOwner.safeTaskSummary !== undefined) result.safeTaskSummary = clone(taskOwner.safeTaskSummary);
    if (task === '' && (incomingConsumption || currentConsumption))
      result.draftConsumption = clone(consumed(incomingConsumption)
        ? incomingConsumption : currentConsumption || incomingConsumption);
    const chatQuotes = mergeChatQuotes(base.chatQuotes, current.chatQuotes, incoming.chatQuotes);
    if (chatQuotes.length) result.chatQuotes = chatQuotes;
    const derived = new Set(['title', 'titleSource', 'task', 'safeTaskSummary', 'draftConsumption', 'chatQuotes', 'sharedRevision']);
    for (const key of new Set([...Object.keys(base), ...Object.keys(current), ...Object.keys(incoming)])) {
      if (derived.has(key)) continue;
      const value = mergeValue(base[key], current[key], incoming[key], key);
      if (value !== undefined) Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
    }
    return result;
  }

  function createService(options = {}) {
    const chromeApi = options.chromeApi, idb = options.indexedDB, ranges = options.IDBKeyRange;
    const locks = new Map(), queues = new Map();
    // Account-wide writes serialize cross-project clears and shared preference saves.
    // IndexedDB transactions still provide the atomic boundary for session batches.
    let opening;
    function openDb() {
      if (!opening) opening = new Promise((resolve, reject) => {
        const request = idb.open('codex-overleaf-shared-sessions', 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          const sessions = db.createObjectStore('sessions', { keyPath: ['accountScopeId', 'id'] });
          sessions.createIndex('account', 'accountScopeId');
          sessions.createIndex('project', ['accountScopeId', 'projectId']);
          db.createObjectStore('tombstones', { keyPath: ['accountScopeId', 'id'] });
          db.createObjectStore('migrations', { keyPath: ['accountScopeId', 'origin'] });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => { opening = null; reject(request.error); };
      });
      return opening;
    }
    const readRequest = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const finished = tx => new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error || failure('shared_store_transaction_failed', 'The shared session transaction failed.'));
    });
    async function readOne(store, key) {
      const db = await openDb();
      return readRequest(db.transaction(store, 'readonly').objectStore(store).get(key));
    }
    function senderOrigin(sender) {
      const url = new URL(sender?.url || sender?.tab?.url || '');
      if (sender?.id !== chromeApi.runtime.id || !sender.tab || (sender.frameId != null && sender.frameId !== 0)
        || url.protocol !== 'https:' || !HOSTS.includes(url.hostname) || !/^\/project(?:\/|$)/.test(url.pathname))
        throw failure('forbidden_sender', 'Shared sessions require an authorized Overleaf project page.');
      return url.origin;
    }
    function ensureLock(message, value, sender) {
      const held = locks.get(keyFor('state', value));
      if (!held || held.disconnected || held.token !== message.lockToken || held.tabId !== sender.tab.id)
        throw failure('storage_lock_lost', 'The shared persistence lock was lost.');
    }
    async function notify(value, clientId) {
      // A missed refresh notification must not turn a committed write into a failure.
      await chromeApi.storage.local.set({ [CHANGE_KEY]: {
        accountScopeId: value.accountScopeId, projectId: value.projectId,
        clientId, nonce: crypto.randomUUID(), at: Date.now()
      } }).catch(() => {});
    }
    async function list(value, after = '') {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const result = []; let bytes = 0, last = after;
        const cursor = db.transaction('sessions', 'readonly').objectStore('sessions')
          .openCursor(ranges.bound([value.accountScopeId, after], [value.accountScopeId, '\uffff'], Boolean(after), false));
        cursor.onerror = () => reject(cursor.error);
        cursor.onsuccess = () => {
          const item = cursor.result;
          if (!item) { resolve({ records: result, next: '' }); return; }
          const stored = item.value;
          if (value.projectId && stored.projectId !== value.projectId) { item.continue(); return; }
          const record = { ...stored.record, sharedRevision: stored.revision };
          const size = Transfer.byteLength(JSON.stringify(record));
          if (result.length && (result.length >= 8 || bytes + size > MAX_BYTES)) {
            resolve({ records: result, next: last }); return;
          }
          result.push(record); bytes += size; last = stored.id; item.continue();
        };
      });
    }
    async function legacyDeleted(record) {
      const key = 'codexOverleafSessionTombstone:v2:' + encodeURIComponent(record.projectId) + ':' + encodeURIComponent(record.id);
      const meta = metaKey(record);
      const stored = await chromeApi.storage.local.get([key, meta, 'codexOverleafSessionTombstones']);
      return Boolean(stored[key] || stored[meta]?.sessionTombstones?.[record.id]
        || stored.codexOverleafSessionTombstones?.[record.projectId]?.includes(record.id));
    }
    function recoveryCopy(record, origin) {
      const suffix = origin.replace(/^https:\/\//, '').replace(/\W/g, '-');
      return { ...record, id: record.id.slice(0, 200) + ':recovered:' + suffix, codexThreadId: '', pendingInputs: [],
        titleSource: 'manual', title: (record.title || 'Recovered session') + ' [' + suffix + ']',
        runs: (record.runs || []).map(run => ({ ...run, forkSnapshot: true, codexThreadId: '',
          status: run.status === 'running' ? 'interrupted' : run.status,
          undoOperations: [], undoBaseFiles: [], undoExpectedFiles: [], undoTrackedChanges: [],
          appliedOperations: [], trackedChangeCaptures: [], undoStatus: '' })) };
    }
    async function writeMany(message, value, importing, origin, sender) {
      // Reject a lost owner before doing any bounded decompression work.
      ensureLock(message, value, sender);
      const entries = (await Transfer.decode(message)).map(entry => ({ record: clone(entry.record), base: clone(entry.base) }));
      for (const { record, base } of entries) {
        if (!record || record.accountScopeId !== value.accountScopeId || record.projectId !== value.projectId)
          throw failure('shared_store_scope_mismatch', 'The session does not belong to the captured account and project.');
        part(record.id); part(record.projectId);
        delete record.sharedRevision;
        if (base && (base.id !== record.id || base.accountScopeId !== value.accountScopeId || base.projectId !== value.projectId))
          throw failure('shared_store_scope_mismatch', 'The session baseline belongs to a different scope.');
      }
      if (importing && await legacyDeleted(entries[0].record)) return [];
      ensureLock(message, value, sender);
      const db = await openDb();
      // Recheck after opening the database; a disconnected owner cannot commit.
      ensureLock(message, value, sender);
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['sessions', 'tombstones', 'migrations'], 'readwrite');
        const store = tx.objectStore('sessions'), deleted = tx.objectStore('tombstones');
        const results = []; let caught;
        const abort = error => { caught = error; tx.abort(); };
        tx.oncomplete = () => resolve(results);
        tx.onabort = tx.onerror = () => reject(caught || tx.error || failure('shared_store_write_failed', 'The session could not be saved.'));
        const marker = tx.objectStore('migrations').get([value.accountScopeId, '*']);
        marker.onsuccess = () => {
          for (const entry of entries) {
            if (marker.result?.clearedAt && (importing || (Date.parse(entry.record.createdAt) || 0) <= marker.result.clearedAt)) {
              if (importing) continue;
              abort(failure('shared_session_deleted', 'This history was cleared and cannot be restored by a stale tab.'));
              return;
            }
            putAt(entry.record, entry.base);
          }
        };
        function appendResult(record, revision) {
          // Merge may grow beyond either input. Reject inside this transaction,
          // before returning success or committing any sibling record.
          Transfer.validateRecord(record);
          const result = { ...record, sharedRevision: revision };
          Transfer.validateResponse([...results, result]);
          results.push(result);
        }
        function putAt(candidate, base, copy = false) {
          const key = [value.accountScopeId, candidate.id];
          const tombstone = deleted.get(key);
          tombstone.onsuccess = () => {
            if (tombstone.result) {
              if (importing) return;
              abort(failure('shared_session_deleted', 'This session was deleted in another tab.')); return;
            }
            const request = store.get(key);
            request.onsuccess = () => {
              try {
                const existing = request.result;
                if (existing && existing.projectId !== candidate.projectId)
                  throw failure('shared_store_scope_mismatch', 'Session identity conflicts with another project.');
                let next = candidate;
                if (importing && existing) {
                  if (equal(existing.record, candidate) || copy) {
                    appendResult(existing.record, existing.revision); return;
                  }
                  putAt(recoveryCopy(candidate, origin), null, true); return;
                }
                if (existing) {
                  if (!base) throw failure('shared_session_conflict', 'Reload the session before updating existing history.');
                  if (sameRecord(candidate, existing.record)) {
                    appendResult(existing.record, existing.revision); return;
                  }
                  // Keep the established first-durable-review-decision policy.
                  const reviewed = options.mergeSessionReviewState?.(candidate, existing.record, message.reviewRunIds || []) || candidate;
                  next = mergeSession(base, existing.record, reviewed);
                  if (sameRecord(next, existing.record)) {
                    appendResult(existing.record, existing.revision); return;
                  }
                } else if (base && !importing) {
                  throw failure('shared_session_deleted', 'The session no longer exists.');
                }
                const revision = (existing?.revision || 0) + 1;
                appendResult(next, revision);
                store.put({ accountScopeId: value.accountScopeId, projectId: value.projectId,
                  id: next.id, record: next, revision });
              } catch (error) { abort(error); }
            };
          };
        }
      });
    }
    async function erase(value, id, all, message, sender) {
      if ((all || message.expectedAccountScopeId !== undefined) && message.expectedAccountScopeId !== value.accountScopeId)
        throw failure('account_scope_unavailable', 'A stable matching Overleaf account is required for shared history.');
      if (message.expectedProjectId !== undefined && message.expectedProjectId !== value.projectId)
        throw failure('shared_store_scope_invalid', 'The shared session identity is invalid.');
      const preflight = message.method === 'preflight-clear-account';
      const db = await openDb();
      if (!preflight) ensureLock(message, value, sender);
      const tx = preflight ? db.transaction('sessions', 'readonly')
        : db.transaction(['sessions', 'tombstones', 'migrations'], 'readwrite');
      const done = finished(tx), sessions = tx.objectStore('sessions');
      const busy = record => record.pendingInputs?.some(item => item?.status === 'claimed'
          || (id && ['queued', 'executing', 'steering'].includes(item?.status)))
        || record.runs?.some(run => run?.status === 'running' || (id && run?.status === 'queued')
          || run?.undoStatus === 'running' || run?.retryingWriteback
          || (Number.isFinite(message.confirmedAt) && Date.parse(run?.startedAt) >= message.confirmedAt));
      let rejected;
      if (id) {
        const request = sessions.get([value.accountScopeId, id]);
        request.onsuccess = () => {
          const existing = request.result;
          if ((existing && (value.projectId || message.expectedProjectId !== undefined) && existing.projectId !== value.projectId)
            || (message.expectedRevision !== undefined && existing?.revision !== message.expectedRevision)) {
            rejected = conflict(); tx.abort(); return;
          }
          if (existing && busy(existing.record)) {
            rejected = failure('history_clear_busy', 'A run is in progress.'); tx.abort(); return;
          }
          tx.objectStore('tombstones').put({ accountScopeId: value.accountScopeId, id, deletedAt: Date.now() });
          sessions.delete([value.accountScopeId, id]);
        };
      } else {
        const cursor = sessions.index('account').openCursor(ranges.only(value.accountScopeId));
        cursor.onsuccess = () => {
          const item = cursor.result;
          if (!item) return;
          if (all || item.value.projectId === value.projectId) {
            if (all && busy(item.value.record)) {
              rejected = failure('history_clear_busy', 'A run is in progress or started during confirmation.');
              tx.abort(); return;
            }
            if (!preflight) {
              tx.objectStore('tombstones').put({ accountScopeId: value.accountScopeId, id: item.value.id, deletedAt: Date.now() });
              item.delete();
            }
          }
          item.continue();
        };
        if (all && !preflight) tx.objectStore('migrations').put({ accountScopeId: value.accountScopeId, origin: '*', clearedAt: Date.now() });
      }
      await done.catch(error => { throw rejected || error; });
    }
    const reviewLeaseKey = (key, token) => REVIEW_LEASE_PREFIX + key + ':' + token;
    async function activeReviewLease(key) {
      const prefix = REVIEW_LEASE_PREFIX + key + ':', records = await chromeApi.storage.local.get(null);
      const active = [], expired = [];
      for (const [id, lease] of Object.entries(records)) {
        if (!id.startsWith(prefix)) continue;
        const valid = lease && typeof lease.token === 'string' && lease.token.length > 0 && lease.token.length <= 256
          && id === reviewLeaseKey(key, lease.token) && Number.isSafeInteger(lease.deadlineAt) && lease.deadlineAt > 0;
        if (!valid) throw failure('review_lease_invalid', 'Undo ownership storage could not be verified.');
        if (lease.deadlineAt > Date.now()) active.push(lease); else expired.push(id);
      }
      // Immutable token rows can only be removed by their exact expired key.
      await Promise.all(expired.map(id => chromeApi.storage.local.remove(id).catch(() => {})));
      return active.sort((a, b) => b.deadlineAt - a.deadlineAt)[0];
    }
    async function handle(message, sender) {
      const origin = senderOrigin(sender), value = scope(message.scope);
      const method = message.method;
      if (method === 'review-dispatched') {
        const key = keyFor('review', { ...value, runId: part(message.runId) }), held = locks.get(key);
        if (!held || held.disconnected || held.token !== message.reviewToken || held.tabId !== sender.tab.id)
          throw failure('storage_lock_lost', 'The shared Undo owner was lost before dispatch.');
        const deadlineAt = held.deadlineAt || (held.deadlineAt = Date.now() + 120000);
        held.inFlight += 1;
        try {
          await chromeApi.storage.local.set({ [reviewLeaseKey(key, held.token)]: { token: held.token, deadlineAt } });
          if (held.disconnected) throw failure('storage_lock_lost', 'The shared Undo owner disconnected before dispatch.');
          return { deadlineAt };
        } finally { held.inFlight -= 1; if (held.disconnected && !held.inFlight) held.release(); }
      }
      if (method === 'review-owner') {
        const key = keyFor('review', { ...value, runId: part(message.runId) });
        const lease = await activeReviewLease(key);
        return { busy: locks.has(key) || lease?.deadlineAt > Date.now(), deadlineAt: lease?.deadlineAt || 0 };
      }
      if (method === 'list') return list(value, typeof message.after === 'string' ? message.after : '');
      if (method === 'get') {
        const record = await readOne('sessions', [value.accountScopeId, part(message.id)]);
        return record && (!value.projectId || value.projectId === record.projectId)
          ? { ...record.record, sharedRevision: record.revision } : null;
      }
      if (method === 'migration-status') {
        const cleared = await readOne('migrations', [value.accountScopeId, '*']);
        return cleared?.clearedAt ? { complete: true, clearedAt: cleared.clearedAt }
          : await readOne('migrations', [value.accountScopeId, origin]) || { complete: false };
      }
      if (method === 'migration-complete') {
        ensureLock(message, value, sender);
        const db = await openDb(), tx = db.transaction('migrations', 'readwrite'), done = finished(tx);
        tx.objectStore('migrations').put({ ...value, origin, complete: true, at: Date.now() });
        await done; return { complete: true };
      }
      if (method === 'put' || method === 'put-compressed' || method === 'import') {
        const result = await writeMany(message, value, method === 'import', origin, sender);
        if (result.length) await notify(value, message.clientId);
        return result;
      }
      if (method === 'preflight-clear-account') {
        await erase(value, '', true, message, sender);
        return true;
      }
      if (method === 'delete' || method === 'clear-project' || method === 'clear-account') {
        if (method === 'clear-project') part(value.projectId);
        await erase(value, method === 'delete' ? part(message.id) : '', method === 'clear-account', message, sender);
        await notify(value, message.clientId); return true;
      }
      if (method === 'meta-read' || method === 'meta-write') {
        const key = metaKey(value);
        if (method === 'meta-read') return (await chromeApi.storage.local.get(key))[key] || {};
        const held = locks.get(keyFor('state', value));
        if (!held || held.token !== message.lockToken || held.tabId !== sender.tab.id)
          throw failure('storage_lock_lost', 'The shared persistence lock was lost.');
        await chromeApi.storage.local.set({ [key]: message.meta }); return message.meta;
      }
      throw failure('shared_store_method_invalid', 'Unsupported shared session operation.');
    }
    function connect(port) {
      if (port.name !== LOCK_PORT) return;
      try { senderOrigin(port.sender); } catch (_error) { port.disconnect(); return; }
      let heldKey = '', job = null, closed = false;
      function pump(key) {
        if (locks.has(key)) return;
        const queue = queues.get(key);
        while (queue?.length) {
          const next = queue.shift();
          if (next.closed()) continue;
          const token = crypto.randomUUID();
          const held = { token, tabId: next.tabId, port: next.port, inFlight: 0, disconnected: false,
            release() {
              if (locks.get(key) !== held) return;
              locks.delete(key); pump(key);
            }
          };
          locks.set(key, held);
          next.grant(token); return;
        }
        queues.delete(key);
      }
      function close() {
        if (closed) return;
        closed = true;
        const held = locks.get(heldKey);
        if (held?.port === port) {
          held.disconnected = true;
          if (!held.inFlight) held.release();
        } else if (heldKey) pump(heldKey);
      }
      function disconnect() {
        if (closed) return;
        close();
        port.disconnect();
      }
      async function reviewStorage(held, work) {
        held.inFlight += 1;
        try { return await work(); }
        finally {
          held.inFlight -= 1;
          if (held.disconnected && !held.inFlight) held.release();
        }
      }
      port.onMessage.addListener(message => {
        if (closed) return;
        if (message?.type === 'release-review') {
          const held = locks.get(heldKey);
          if (held?.port !== port || held.token !== message.token || !heldKey.startsWith('review:')) return;
          void reviewStorage(held, () => chromeApi.storage.local.remove(reviewLeaseKey(heldKey, held.token))).then(() => {
            if (closed) return;
            close();
            port.postMessage({ type: 'released' });
          }).catch(disconnect);
          return;
        }
        if (message?.type === 'ping') { port.postMessage({ type: 'pong' }); return; }
        if (message?.type !== 'acquire' || job) return;
        try {
          const value = scope(message.scope), kind = message.kind === 'review' ? 'review' : message.kind === 'preferences' ? 'preferences' : 'state';
          heldKey = keyFor(kind, value);
          if (kind === 'review' && locks.has(heldKey)) { port.postMessage({ type: 'busy' }); return; }
          job = { port, tabId: port.sender.tab.id, closed: () => closed, grant: token => {
            if (kind !== 'review') { port.postMessage({ type: 'granted', token }); return; }
            void reviewStorage(locks.get(heldKey), () => activeReviewLease(heldKey)).then(existing => {
              if (closed) return;
              if (existing?.deadlineAt > Date.now()) { close(); port.postMessage({ type: 'busy' }); return; }
              port.postMessage({ type: 'granted', token });
            }).catch(disconnect);
          } };
          if (!queues.has(heldKey)) queues.set(heldKey, []);
          queues.get(heldKey).push(job);
          pump(heldKey);
        } catch (_error) { disconnect(); }
      });
      port.onDisconnect.addListener(close);
    }
    function install() {
      chromeApi.runtime.onConnect.addListener(connect);
      chromeApi.runtime.onMessage.addListener((message, sender, respond) => {
        if (message?.type !== MESSAGE) return undefined;
        let held;
        try {
          const candidate = locks.get(keyFor('state', scope(message.scope)));
          if (candidate?.token === message.lockToken && candidate.tabId === sender?.tab?.id) {
            held = candidate; held.inFlight += 1;
          }
        } catch (_error) { /* The handler returns the scoped validation error. */ }
        handle(message, sender).then(result => respond({ ok: true, result }),
          error => respond({ ok: false, error: { code: error.code || 'shared_store_unavailable',
            message: error.code ? error.message : 'Shared session storage is unavailable.' } }))
          .finally(() => {
            if (!held) return;
            held.inFlight -= 1;
            if (held.disconnected && !held.inFlight) held.release();
          });
        return true;
      });
    }
    return { install, handle };
  }
  function installBackground(chromeApi) {
    const service = createService({ chromeApi, indexedDB, IDBKeyRange,
      mergeSessionReviewState: globalThis.CodexOverleafStorageRunActions?.mergeSessionReviewState });
    service.install(); return service;
  }
  return { createService, installBackground, mergeValue };
});
