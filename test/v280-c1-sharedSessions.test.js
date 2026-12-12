'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createNetwork, deferred } = require('./_helpers/sharedSessionServiceHarness');
const Db = require('../extension/src/shared/storageDb');
const State = require('../extension/src/shared/sessionState');
const Transaction = require('../extension/src/shared/scopedPersistenceTransaction');
const Queue = require('../extension/src/shared/runInputQueue');
const Scheduler = require('../extension/src/content/runQueueScheduler');
const Panel = require('../extension/src/content/scopedPersistencePanelState');
const SessionPersistence = require('../extension/src/content/sessionPersistence');

const scope = { accountScopeId: 'account-one', projectId: 'project-one' };
const normalize = value => value || {};
const Migration = { loadPrefs: async () => ({}), savePrefs: async () => {}, loadSessionTombstones: async () => ({}) };

function seed(network, id, fields = {}) {
  const record = Db.buildSessionRecord({ ...scope, id, task: 'Original draft', title: 'Paper',
    createdAt: '2025-01-01T00:00:00Z', updatedAt: '2025-01-02T00:00:00Z', ...fields },
    { preserveRunActionPayload: true });
  network.db.seed('sessions', { ...scope, id, record, revision: 1 });
}

async function page(network, tabId, migration = Migration) {
  const { bridge } = network.client(tabId);
  const StorageDb = bridge.decorate(Db);
  const coordinator = Transaction.createCoordinator({ writerId: `writer-${tabId}`, adapter: {
    read: bridge.readMeta, write: bridge.writeMeta,
    withLock: (value, work) => bridge.withLock('state', value, work)
  } });
  await coordinator.beginHydration(scope);
  const sessions = await StorageDb.claimSessionsForAccount(scope.projectId, scope.accountScopeId);
  const view = {
    tabId, readMeta: () => bridge.readMeta(scope),
    StorageDb, state: State.normalizePanelState({ sessions, activeSessionId: 's00' }),
    async save(options = {}) {
      const state = view.state;
      const token = await coordinator.captureCommitView(scope);
      const result = await coordinator.commit(token, async persistenceContext => {
        await Panel.persistPanelState({ state, compactState: State.prepareStateForStorage(state),
          projectId: scope.projectId, StorageDb, SessionPersistence, Migration: migration, persistenceContext,
          deletedSessionIds: options.deletedSessionIds, recoveryRuns: options.recoveryRuns,
          normalizeExperimentalOtByProject: normalize, normalizeGovernanceRulesByProject: normalize,
          normalizeCustomInstructionsByProject: normalize });
      }, { rebase: true, sessionTombstones: options.deletedSessionIds, ...options });
      if (!result.ok) throw Object.assign(new Error(result.reason), { code: result.reason });
      if (options.requireDurable) return true;
    },
    async remove() {
      view.state.sessions[0].pendingInputs = [];
      await view.save({ queueMutation: { type: 'remove', sessionId: 's00', itemId: 'job' } });
    }
  };
  return view;
}

const queued = () => Queue.enqueue([], { id: 'job', text: 'Follow up', payload: { mode: 'auto' } }).queue;
const stored = (network, id = 's00') => network.db.peek('sessions', [scope.accountScopeId, id]);

test('queue cleanup does not make unseen peer runs, Undo and draft the next autosave baseline', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued(), runs: [
    { id: 'run', task: 'Edit paper', status: 'running', mode: 'auto', runProjectId: scope.projectId }
  ] });
  const local = await page(network, 1), peer = await page(network, 2);
  const remote = peer.state.sessions[0];
  remote.updatedAt = '2025-01-03T00:00:00Z';
  remote.task = 'Peer draft';
  Object.assign(remote.runs[0], { status: 'completed',
    events: [{ kind: 'report', title: 'Answer', detail: 'Peer answer', status: 'completed' }],
    appliedOperations: [{ type: 'edit', path: 'main.tex', replaceAll: 'after' }],
    undoOperations: [{ type: 'edit', path: 'main.tex', replaceAll: 'before' }],
    undoBaseFiles: [{ path: 'main.tex', content: 'before' }], undoExpectedFiles: [{ path: 'main.tex', content: 'after' }] });
  await peer.save();
  const completed = stored(network).record.runs[0];
  assert.equal(completed.undoOperations.length, 1);
  await local.remove();
  assert.deepEqual(stored(network).record.pendingInputs, []);
  assert.equal(stored(network).record.task, 'Peer draft');
  const session = local.state.sessions[0];
  Object.assign(session, { title: 'Local rename', titleSource: 'manual', updatedAt: '2025-01-04T00:00:00Z' });
  await local.save();
  const saved = stored(network).record;
  assert.equal(saved.title, 'Local rename');
  assert.deepEqual(saved.runs, [completed]);
  assert.equal(saved.task, 'Peer draft');
  assert.deepEqual(saved.pendingInputs, []);
});

async function schedule(view, { save = view.save, start, prepareClaim, resume = false } = {}) {
  const finished = deferred();
  const scheduler = Scheduler.create({
    getQueue: () => view.state.sessions[0].pendingInputs,
    setQueue: (_sessionId, queue) => { view.state.sessions[0].pendingInputs = queue; },
    prepareClaim,
    randomUUID: () => `claim-${view.tabId}-${resume ? 'resume' : 'first'}`,
    async persist(options) {
      if (resume && options.queueMutation.type === 'transition') return save(options);
      try { return await save(options); }
      finally { if (options.queueMutation.type !== 'claim') finished.resolve(null); }
    },
    start: start || (item => finished.resolve(item))
  });
  if (resume) await scheduler.resume('s00');
  else assert.equal(scheduler.scheduleOne('s00'), true);
  return finished.promise;
}

function expireClaim(context) {
  const later = Date.now() + 61_000;
  context.mock.method(Date, 'now', () => later);
}

test('the tab that lost a claim can resume and start once the other writer expires', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const owner = await page(network, 1), local = await page(network, 2);
  const first = await schedule(owner);
  assert.equal(await schedule(local), null);
  const paused = local.state.sessions[0].pendingInputs[0];
  assert.equal(paused.status, 'paused');
  assert.equal(paused.pauseReason, 'queue_revision_conflict');
  assert.equal(stored(network).record.pendingInputs[0].claimToken, first.claimToken);
  expireClaim(context);
  const started = await schedule(local, { resume: true });
  assert.equal(started?.id, 'job', local.state.sessions[0].pendingInputs[0].pauseReason);
  assert.notEqual(started.claimToken, first.claimToken);
  const saved = stored(network).record.pendingInputs[0];
  assert.equal(saved.status, 'claimed');
  assert.equal(saved.claimToken, started.claimToken);
  const meta = await local.readMeta();
  assert.equal(meta.queueClaims.job.ownerId, 'writer-2');
  assert.equal(meta.queueClaims.job.claimToken, started.claimToken);
});

test('saving a draft during a foreign claim still permits removal after expiry', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const owner = await page(network, 1), local = await page(network, 2);
  Object.assign(owner.state.sessions[0], { title: 'Peer rename', titleSource: 'manual' });
  const first = await schedule(owner);
  local.state = State.updateActiveSessionDraft(local.state, 'Local draft');
  await local.save();
  assert.equal(local.state.sessions[0].pendingInputs[0].status, 'queued');
  assert.equal(stored(network).record.pendingInputs[0].claimToken, first.claimToken);
  expireClaim(context);
  await local.remove();
  assert.deepEqual(stored(network).record.pendingInputs, []);
  assert.equal(stored(network).record.task, 'Local draft');
  assert.equal(stored(network).record.title, 'Peer rename');
  const meta = await local.readMeta();
  assert.ok(meta.queueTombstones.job);
  assert.deepEqual(meta.queueClaims, {});
});

test('removing a stale queued copy after rebase deletes the peer-paused item, not the newer draft', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const peer = await page(network, 1), local = await page(network, 2);
  const remote = peer.state.sessions[0];
  remote.pendingInputs = Queue.pauseAll(remote.pendingInputs, 'session_inactive');
  await peer.save({ queueMutation: { type: 'transition', sessionId: remote.id } });
  peer.state = State.updateActiveSessionDraft(peer.state, 'Newer peer draft');
  await peer.save();
  await local.save();
  assert.equal(stored(network).record.pendingInputs[0].status, 'paused');
  assert.equal(local.state.sessions[0].pendingInputs[0].status, 'queued');
  await local.remove();
  assert.deepEqual(stored(network).record.pendingInputs, []);
  assert.equal(stored(network).record.task, 'Newer peer draft');
  const meta = await local.readMeta();
  assert.ok(meta.queueTombstones.job);
  assert.equal(meta.pendingCommit, null);
});

test('a stale tab cannot claim or start a deleted Auto item after a normal save rebases the queue', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const local = await page(network, 1), peer = await page(network, 2);
  await peer.remove();
  local.state = State.updateActiveSessionDraft(local.state, 'Local edit');
  await local.save();
  assert.equal(local.state.sessions[0].pendingInputs[0].executionSnapshot.mode, 'auto');
  assert.deepEqual(stored(network).record.pendingInputs, []);
  network.messages.length = 0;
  const started = await schedule(local);
  assert.equal(network.messages.some(({ message }) => message.meta?.queueClaims?.job), false);
  assert.equal(started, null);
  assert.deepEqual(stored(network).record.pendingInputs, []);
});

test('promotion requires a durable claim receipt and matching queued item', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const skipped = await page(network, 1);
  assert.equal(await schedule(skipped, { save: async () => undefined }), null);
  const missing = await page(network, 3);
  missing.StorageDb.putRecords = async () => [stored(network).record];
  assert.equal(await schedule(missing), null);
  const owner = await page(network, 2);
  const item = await schedule(owner);
  assert.equal(item.id, 'job');
  const saved = stored(network).record.pendingInputs[0];
  assert.equal(saved.status, 'claimed');
  assert.equal(saved.claimToken, item.claimToken);
});

test('promotion merges a durable claim into a newer peer draft without reverting it', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const local = await page(network, 1), peer = await page(network, 2);
  peer.state = State.updateActiveSessionDraft(peer.state, 'Newer peer draft');
  Object.assign(peer.state.sessions[0], { title: 'Peer rename', titleSource: 'manual' });
  await peer.save();
  const draft = stored(network).record;
  assert.ok(Date.parse(draft.updatedAt) > Date.parse(local.state.sessions[0].updatedAt));
  const started = await schedule(local);
  assert.equal(started?.id, 'job');
  const saved = stored(network).record;
  assert.equal(saved.pendingInputs[0].status, 'claimed');
  assert.equal(saved.pendingInputs[0].claimToken, started.claimToken);
  assert.equal(saved.task, 'Newer peer draft');
  assert.equal(saved.title, 'Peer rename');
  assert.equal(saved.updatedAt, draft.updatedAt);
});

test('a follow-up queued during cancellation is saved before immediate promotion', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const local = await page(network, 1), finished = deferred();
  const session = local.state.sessions[0];
  let currentRun = { recordId: 'cancelling' }, pending;
  const coordinator = Scheduler.createCoordinator({
    getCurrentRun: () => currentRun, getSession: () => session, getActiveSession: () => session,
    getTask: () => 'Follow up', capturePayload: () => ({ mode: 'auto' }),
    randomUUID: () => pending ? 'claim-token' : 'job',
    setQueue: (_sessionId, queue) => { session.pendingInputs = queue; },
    saveSoon: options => { pending = { queueMutations: [options.queueMutation] }; },
    prepareClaim: async () => SessionPersistence.flushPendingQueueSave(pending, null, async options => {
      assert.equal(options.requireDurable, true);
      await local.save({ ...pending, ...options });
    }),
    async save(options) {
      try { return await local.save(options); }
      finally { if (options.queueMutation.type === 'transition' || options.queueMutation.type === 'release') finished.resolve(null); }
    },
    run: item => finished.resolve(item)
  });
  coordinator.queueComposerInput();
  assert.deepEqual(stored(network).record.pendingInputs, []);
  currentRun = null;
  await coordinator.scheduler.afterSettlement({ sessionId: session.id, status: 'cancelled', continueQueue: true });
  const started = await finished.promise;
  assert.equal(started?.id, 'job');
  assert.equal(started.sourceRunId, 'cancelling');
  const saved = stored(network).record.pendingInputs[0];
  assert.equal(saved.status, 'claimed');
  assert.equal(saved.claimToken, started.claimToken);
  assert.deepEqual(network.messages.flatMap(({ message }) => (message.entries || [])
    .map(entry => entry.record.pendingInputs[0]?.status)), ['queued', 'claimed']);
});

test('a failed durable flush after an in-flight save pauses the follow-up before claiming', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const local = await page(network, 1), inFlight = deferred();
  local.state.sessions[0].pendingInputs = queued();
  let flushed = false;
  const result = schedule(local, { prepareClaim: () => SessionPersistence.flushPendingQueueSave(null, inFlight.promise,
    async () => {
      flushed = true;
      throw Object.assign(new Error('Flush failed'), { code: 'flush_failed' });
    }) });
  assert.equal(flushed, false);
  inFlight.resolve();
  assert.equal(await result, null);
  assert.equal(flushed, true);
  assert.equal(network.messages.some(({ message }) => message.meta?.queueClaims?.job), false);
  const saved = stored(network).record.pendingInputs[0];
  assert.equal(saved.status, 'paused');
  assert.equal(saved.pauseReason, 'flush_failed');
});

test('failed start releases the durable claim as paused even after a newer peer draft', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { pendingInputs: queued() });
  const local = await page(network, 1), peer = await page(network, 2);
  peer.state = State.updateActiveSessionDraft(peer.state, 'Newer peer draft');
  await peer.save();
  let attempts = 0;
  await schedule(local, { start: () => {
    attempts++;
    throw Object.assign(new Error('Start failed'), { code: 'start_failed' });
  } });
  assert.equal(attempts, 1);
  const saved = stored(network).record;
  assert.equal(saved.pendingInputs[0].status, 'paused');
  assert.equal(saved.pendingInputs[0].claimToken, '');
  assert.equal(saved.task, 'Newer peer draft');
  assert.deepEqual(network.messages.filter(({ message }) => message.method === 'meta-write').at(-1).message.meta.queueClaims, {});
});

test('journal recovery persists run progress alongside a newer peer draft', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00', { runs: [{ id: 'run', runProjectId: scope.projectId, task: 'Read', status: 'running' }] });
  const local = await page(network, 1), peer = await page(network, 2);
  peer.state = State.updateActiveSessionDraft(peer.state, 'Newer peer draft');
  await peer.save();
  local.state.sessions[0].runs[0].nativeEventSeq = 42;
  await local.save({ recoveryRuns: [{ ...scope, sessionId: 's00', runId: 'run' }] });
  const saved = stored(network).record;
  assert.equal(saved.runs[0].nativeEventSeq, 42);
  assert.equal(saved.task, 'Newer peer draft');
});

test('deletions and interrupted cleanup scan unseen sessions, but historical tombstones do not', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const local = await page(network, 1);
  seed(network, 's01', { pendingInputs: queued() });
  seed(network, 's02');
  await local.save({ queueMutation: { type: 'remove', sessionId: 's01', itemId: 'job' } });
  assert.deepEqual(stored(network, 's01').record.pendingInputs, []);
  const remove = local.StorageDb.deleteRecord;
  local.StorageDb.deleteRecord = async () => { throw new Error('Interrupted deletion'); };
  await assert.rejects(local.save({ deletedSessionIds: ['s02'] }), /Interrupted deletion/);
  local.StorageDb.deleteRecord = remove;
  await local.save();
  assert.equal(stored(network, 's02'), undefined);
  network.messages.length = 0;
  local.state = State.updateActiveSessionDraft(local.state, 'After cleanup');
  await local.save();
  const reads = network.messages.filter(({ message }) => ['get', 'list'].includes(message.method));
  assert.deepEqual(reads.map(({ message }) => [message.method, message.id]), [['get', 's00']]);
  assert.equal(stored(network).record.task, 'After cleanup');
});

test('a recovered queue transaction and dashboard tombstones retry incomplete session deletions', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const deleted = new Set();
  const migration = { ...Migration, getDeletedSessionIds: () => [...deleted],
    async addSessionTombstones(_projectId, ids) { for (const id of ids) deleted.add(id); } };
  seed(network, 's00', { pendingInputs: queued() });
  const local = await page(network, 1, migration);
  seed(network, 's01');
  seed(network, 's02');
  const remove = local.StorageDb.deleteRecord;
  local.StorageDb.deleteRecord = async () => { throw new Error('Interrupted deletion'); };
  await assert.rejects(local.save({ deletedSessionIds: ['s01'],
    queueMutation: { type: 'remove', sessionId: 's00', itemId: 'job' } }), /Interrupted deletion/);
  assert.equal(deleted.has('s01'), true);
  const recovered = network.messages.filter(({ message }) => message.method === 'meta-write').at(-1).message.meta;
  assert.ok(recovered.sessionTombstones.s01);
  assert.equal(recovered.pendingCommit, null);
  assert.deepEqual(recovered.queueTombstones, {});
  local.StorageDb.deleteRecord = remove;
  await local.save();
  assert.equal(stored(network, 's01'), undefined);
  assert.equal(stored(network).record.pendingInputs[0].id, 'job');
  deleted.add('s02');
  await local.save();
  assert.equal(stored(network, 's02'), undefined);
  network.messages.length = 0;
  await local.save();
  assert.equal(network.messages.some(({ message }) => message.method === 'list'), false);
});

test('two saves serialize each unchanged view once and reuse raw and projected baselines', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  seed(network, 's01');
  seed(network, 's02', { runs: [{ id: 'run', task: 'Read', runProjectId: scope.projectId, status: 'completed' }] });
  const local = await page(network, 1);
  const canonical = local.state.sessions.find(session => session.id === 's01');
  local.StorageDb.adoptSharedSessionBaseline([Db.buildSessionRecord({ ...canonical, ...scope }, { preserveRunActionPayload: true })]);
  const stringify = JSON.stringify, normalizePanel = State.normalizePanelState, build = Db.buildSessionRecord;
  const counts = { s01: 0, s02: 0 }, projections = [];
  let building = false;
  context.mock.method(Db, 'buildSessionRecord', (...args) => {
    building = true;
    try { return build(...args); } finally { building = false; }
  });
  context.mock.method(State, 'normalizePanelState', (input, ...args) => {
    if (input.sessions?.length === 1) projections.push(input.sessions[0].id);
    return normalizePanel(input, ...args);
  });
  context.mock.method(JSON, 'stringify', (value, ...args) => {
    if (!building && Object.hasOwn(counts, value?.id) && value.accountScopeId === scope.accountScopeId) counts[value.id]++;
    return stringify(value, ...args);
  });
  local.state = State.updateActiveSessionDraft(local.state, 'First edit');
  await local.save();
  const first = { ...counts };
  counts.s01 = counts.s02 = 0;
  local.state = State.updateActiveSessionDraft(local.state, 'Second edit');
  await local.save();
  assert.deepEqual(counts, { s01: 1, s02: 1 });
  assert.deepEqual(first, { s01: 2, s02: 3 });
  assert.deepEqual(projections, ['s02']);
});

async function countSessionPuts(network) {
  const database = await new Promise(resolve => {
    const request = network.db.indexedDB.open();
    request.onsuccess = () => resolve(request.result);
  });
  const ids = [], transaction = database.transaction;
  database.transaction = (...args) => {
    const tx = transaction(...args), objectStore = tx.objectStore;
    tx.objectStore = name => {
      const store = objectStore(name), put = store.put;
      if (name === 'sessions') store.put = row => { ids.push(row.id); return put(row); };
      return store;
    };
    return tx;
  };
  return ids;
}

test('one draft edit submits and writes only its session, leaving the other 19 revisions intact', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const ids = Array.from({ length: 20 }, (_, index) => 's' + String(index).padStart(2, '0'));
  for (const id of ids) seed(network, id, { runs: [{ id: `run-${id}`, task: 'Read paper',
    runProjectId: scope.projectId, status: 'completed' }] });
  const local = await page(network, 1);
  assert.equal(local.state.sessions.length, ids.length);
  const puts = await countSessionPuts(network);
  network.messages.length = 0;
  local.state = State.updateActiveSessionDraft(local.state, 'One edited draft');
  await local.save();
  const submitted = network.messages.flatMap(({ message }) => (message.entries || []).map(entry => entry.record.id));
  context.diagnostic(`RPCs: ${network.messages.length}, rows submitted: ${submitted.length}, session puts: ${puts.length}`);
  assert.deepEqual(submitted, ['s00']);
  assert.deepEqual(puts, ['s00']);
  assert.equal(stored(network).record.task, 'One edited draft');
  for (const id of ids.slice(1)) assert.equal(stored(network, id).revision, 1);
  puts.length = 0;
  await local.save();
  assert.deepEqual(puts, []);
  local.state.sessions[1].runs[0].nativeEventSeq = 42;
  await local.save();
  assert.deepEqual(puts, ['s01']);
  assert.equal(stored(network, 's01').record.runs[0].nativeEventSeq, 42);
});

test('a no-op shared batch gives a durable receipt without rewriting an unchanged row', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  seed(network, 's00');
  const legacy = { ...scope, id: 'legacy', task: 'Earlier draft' };
  network.db.seed('sessions', { ...scope, id: legacy.id, record: legacy, revision: 1 });
  const { StorageDb } = await page(network, 1);
  const puts = await countSessionPuts(network);
  const existing = await StorageDb.getRecord('sessions', 's00');
  const [saved, earlier] = await StorageDb.putRecords('sessions', [existing, await StorageDb.getRecord('sessions', legacy.id)]);
  assert.equal(saved.sharedRevision, existing.sharedRevision);
  assert.equal(earlier.sharedRevision, 1);
  assert.deepEqual(puts, []);
  const peer = await page(network, 2);
  peer.state = State.updateActiveSessionDraft(peer.state, 'New peer draft');
  await peer.save();
  puts.length = 0;
  const merged = await StorageDb.putRecord('sessions', existing);
  assert.equal(merged.task, 'New peer draft');
  assert.equal(merged.sharedRevision, 2);
  assert.deepEqual(puts, []);
});
