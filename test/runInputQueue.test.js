'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createNetwork, deferred } = require('./_helpers/sharedSessionServiceHarness');
const Queue = require('../extension/src/shared/runInputQueue');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const Transaction = require('../extension/src/shared/scopedPersistenceTransaction');
const Panel = require('../extension/src/content/scopedPersistencePanelState');
const Sessions = require('../extension/src/content/sessionPersistence');
const ActiveTurn = require('../extension/src/content/activeTurnControl');
const Scheduler = require('../extension/src/content/runQueueScheduler');
const PendingView = require('../extension/src/content/pendingInputView');
const ViewSync = require('../extension/src/content/sharedSessionViewSync');

test('pausing and claiming near the byte limit retain every admitted request through storage', () => {
  let queue = [];
  for (let index = 0; index < 4; index++) {
    const input = { id: `item-${index}`, text: '文'.repeat(Queue.MAX_TEXT_CHARS) };
    if (index === 3) {
      const sample = Queue.enqueue(queue, { ...input, text: 'x' });
      const bytes = Queue.MAX_QUEUE_BYTES - 11 - Queue.estimateLegacyBytes(sample.queue) + 1;
      input.text = '文'.repeat(Math.floor(bytes / 3)) + 'x'.repeat(bytes % 3);
    }
    const result = Queue.enqueue(queue, input);
    assert.equal(result.ok, true);
    queue = result.queue;
  }
  assert.equal(Queue.estimateLegacyBytes(queue), Queue.MAX_QUEUE_BYTES - 11);
  const ids = items => items.map(item => item.id);
  const overflow = Queue.enqueue(queue, { id: 'overflow', text: 'one more' });
  assert.equal(overflow.error?.code, 'queue_too_large');
  assert.deepEqual(ids(overflow.queue), ids(queue));
  const claimed = Queue.claimNext(queue, { randomUUID: () => crypto.randomUUID() });
  assert.equal(claimed.ok, true);
  const roundTrip = items => Queue.normalizeQueue(Db.buildSessionRecord({ id: 'session',
    pendingInputs: Queue.normalizeQueue(items) }).pendingInputs);
  const paused = roundTrip(Queue.pauseAll(queue, 'failed'));
  const promoted = roundTrip(claimed.queue);
  assert.deepEqual([ids(paused), ids(promoted)], [ids(queue), ids(queue)]);
  assert.ok(paused.every(item => item.status === 'paused' && item.pauseReason === 'failed'));
  assert.equal(promoted[0].claimToken, claimed.item.claimToken);
  assert.deepEqual(promoted.map(item => item.text), queue.map(item => item.text));
});

async function openTab(network, tabId) {
  const { bridge, scope } = network.client(tabId);
  const db = bridge.decorate(Db);
  const transaction = Transaction.createCoordinator({ writerId: `tab-${tabId}`, adapter: {
    read: bridge.readMeta, write: bridge.writeMeta,
    withLock: (key, work) => bridge.withLock('state', key, work)
  } });
  await transaction.beginHydration(scope);
  const sessions = await db.claimSessionsForAccount(scope.projectId, scope.accountScopeId);
  const state = State.normalizePanelState({ sessions: sessions.length ? sessions : [{ id: 'session', task: 'Draft' }] },
    { restoreRunningRuns: false });
  const session = State.getActiveSession(state);
  async function save(options = {}) {
    const view = await transaction.captureCommitView(scope);
    const result = await transaction.commit(view, persistenceContext => Panel.persistPanelState({
      state, compactState: State.prepareStateForStorage(state), projectId: scope.projectId, persistenceContext,
      recoveryRuns: options.recoveryRuns,
      StorageDb: db, SessionPersistence: Sessions, Migration: { savePrefs: async () => {}, loadSessionTombstones: async () => ({}) },
      normalizeExperimentalOtByProject: value => value || {}, normalizeGovernanceRulesByProject: value => value || {},
      normalizeCustomInstructionsByProject: value => value || {}
    }), { rebase: true, ...options });
    if (!result.ok) throw Object.assign(new Error(result.reason), { code: result.reason });
    if (options.requireDurable) return true;
  }
  return { scope, bridge, db, session, save };
}

async function recover(tab, { owners = [], journals = [], persist = tab.save, beforeApply } = {}) {
  const { session, bridge, scope } = tab;
  const acknowledged = [];
  const control = ActiveTurn.create({ chrome: { runtime: { async sendMessage(message) {
    if (message.type.endsWith('/list')) return { ok: true, journals };
    if (message.type.endsWith('/ack')) { acknowledged.push(message.requestId); return { ok: true }; }
    assert.equal(message.type, 'codex-overleaf/run-journal/known');
    const known = message.owners.filter(candidate => owners.some(owner =>
      ['requestId', 'projectKey', 'sessionId', 'clientRunId'].every(key => candidate[key] === owner[key])));
    return { ok: true, ownersChecked: true, preDispatchChecked: true, known: known.map(owner => owner.requestId) };
  } } } });
  try {
    const result = await control.recoverJournals({ projectKey: scope.projectId, accountScopeId: scope.accountScopeId,
      requireOwnerLost: true, listSessions: () => [session], findSession: id => id === session.id ? session : null,
      pauseSessionQueue: (current, reason) => { current.pendingInputs = Queue.pauseAll(current.pendingInputs, reason); },
      readQueueMeta: bridge.readMeta, getQueueOwner: Scheduler.getQueueOwner, beforeApply, persist });
    assert.deepEqual(acknowledged, result.acknowledgeIds);
    return result;
  } finally { control.destroy(); }
}

function assertNotScheduled(session) {
  let starts = 0;
  const scheduler = Scheduler.create({ getQueue: () => session.pendingInputs, start: () => { starts++; } });
  assert.equal(scheduler.scheduleOne(session.id), false);
  assert.equal(starts, 0);
}

test('an active queue head blocks promotion and Resume without changing the peer’s queue revision', async () => {
  for (const status of ['claimed', 'steering', 'executing']) {
    let queue = Queue.normalizeQueue([{ id: 'first', text: 'First', status, claimToken: 'owner' },
      { id: 'second', text: 'Second', status: 'paused' }, { id: 'third', text: 'Third' }]);
    const original = structuredClone(queue);
    let writes = 0;
    const scheduler = Scheduler.create({ getQueue: () => queue, setQueue: (_id, items) => { queue = items; },
      persist: () => { writes++; } });
    assert.equal(Queue.claimNext(queue).ok, false);
    assert.deepEqual(Queue.resumeAll(queue), original);
    assert.equal(scheduler.scheduleOne('session'), false);
    await scheduler.resume('session');
    assert.equal(writes, 0);
    assert.deepEqual(queue, original);
  }
});

test('a peer claim arriving during provider preparation is not paused or overtaken', async () => {
  let queue = Queue.normalizeQueue([{ id: 'first', text: 'First' }, { id: 'second', text: 'Second' }]);
  let writes = 0;
  const scheduler = Scheduler.create({ getQueue: () => queue, setQueue: (_id, items) => { queue = items; },
    prepareClaim: async () => { queue = Queue.claimNext(queue).queue; }, persist: () => { writes++; } });
  assert.equal(scheduler.scheduleOne('session'), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes, 0);
  assert.deepEqual(queue.map(item => item.status), ['claimed', 'queued']);
});

for (const [status, continueQueue, delivered, expected] of [
  ['completed', false, true, ['next']],
  ['cancelled', true, true, ['next']],
  ['completed', false, false, ['guide']],
  ['cancelled', false, true, []]
]) {
  test(`late Guide ${delivered ? 'receipt' : 'refusal'} after ${status} (continueQueue=${continueQueue}) respects FIFO and settlement`, async () => {
    const session = { id: 'session', pendingInputs: Queue.normalizeQueue([
      { id: 'guide', text: 'Guide' }, { id: 'next', text: 'Next' }
    ]) };
    let run = { sessionId: session.id, recordId: 'run', activeTurn: { threadId: 'thread', turnId: 'turn' } };
    const dispatched = deferred(), receipt = deferred(), starts = [];
    const coordinator = Scheduler.createCoordinator({ getSession: () => session, getActiveSession: () => session,
      getCurrentRun: () => run, setQueue: (_id, items) => { session.pendingInputs = Queue.normalizeQueue(items); },
      save: async ({ requireDurable }) => requireDurable,
      sendSteer: () => { dispatched.resolve(); return receipt.promise; }, run: item => starts.push(item.id) });
    const pending = coordinator.guide('guide');
    await dispatched.promise;
    run = null;
    await coordinator.scheduler.afterSettlement({ sessionId: session.id, status, continueQueue });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(starts, []);
    receipt.resolve({ ok: delivered });
    await pending;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(starts, expected);
    if (!expected.length) assert.equal(session.pendingInputs[0].status, 'paused');
  });
}

test('a conflicting Resume restores only unchanged paused rows and the next click starts the head', async () => {
  const session = { id: 'session', pendingInputs: Queue.pauseAll([
    { id: 'first', text: 'First' }, { id: 'changed', text: 'Changed' }, { id: 'removed', text: 'Removed' }
  ], 'steer_delivery_unknown') };
  const first = structuredClone(session.pendingInputs[0]);
  const starts = [], renders = [];
  let transitions = 0;
  const scheduler = Scheduler.create({ getQueue: () => session.pendingInputs,
    setQueue: (_id, items) => { session.pendingInputs = Queue.normalizeQueue(items); },
    onChange: () => renders.push(session.pendingInputs[0].status), start: item => starts.push(item.id),
    persist: async ({ queueMutation, requireDurable }) => {
      if (queueMutation.type !== 'transition' || ++transitions !== 1) return requireDurable;
      session.pendingInputs = Queue.remove(session.pendingInputs, 'removed');
      session.pendingInputs[1].text = 'Newer text';
      session.pendingInputs = Queue.enqueue(session.pendingInputs, { id: 'added', text: 'Added' }).queue;
      throw Object.assign(new Error('conflict'), { code: 'queue_revision_conflict' });
    } });
  await assert.rejects(scheduler.resume(session.id), { code: 'queue_revision_conflict' });
  assert.deepEqual(session.pendingInputs[0], first);
  assert.deepEqual(session.pendingInputs.slice(1).map(item => [item.text, item.status]), [['Newer text', 'queued'], ['Added', 'queued']]);
  assert.equal(renders.at(-1), 'paused');
  assert.deepEqual(starts, []);
  await scheduler.resume(session.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(transitions, 2);
  assert.deepEqual(starts, ['first']);
});

test('a shared pre-start claim waits for expiry, then reload releases it to paused without replay', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const writer = await openTab(network, 1);
  const { queue, item } = Queue.enqueue([], { id: 'next', text: 'Keep my request' });
  writer.session.pendingInputs = queue;
  await writer.save({ queueMutation: { type: 'enqueue', sessionId: writer.session.id, itemId: item.id } });
  const starting = deferred(), blocked = deferred();
  const coordinator = Scheduler.createCoordinator({ getSession: () => writer.session, getGuideScope: () => writer.scope,
    setQueue: (_id, items) => { writer.session.pendingInputs = Queue.normalizeQueue(items); }, save: writer.save,
    applyQueuedInput: () => { starting.resolve(); return blocked.promise; }
  });
  assert.equal(coordinator.scheduler.scheduleOne(writer.session.id), true);
  await starting.promise;
  const reader = await openTab(network, 2);
  const initial = await recover(reader);
  assert.equal(reader.session.pendingInputs[0].status, 'claimed');
  context.mock.timers.tick(61000);
  await recover(reader, { owners: coordinator.getQueueOwners?.() });
  assert.equal(reader.session.pendingInputs[0].status, 'claimed');
  const reopened = await openTab(network, 3);
  await recover(reopened);
  assert.equal(reopened.session.pendingInputs[0].status, 'paused');
  assert.ok(initial.recheckAfterMs > 0 && initial.recheckAfterMs <= 61000);
  assertNotScheduled(reopened.session);
  assert.equal((await reopened.bridge.readMeta(reopened.scope)).queueClaims[item.id], undefined);
  const stored = (await openTab(network, 4)).session.pendingInputs[0];
  assert.deepEqual([stored.status, stored.text, stored.claimToken], ['paused', item.text, '']);
});

test('a stale steering reader cannot release a live peer’s expired pre-start claim', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const writer = await openTab(network, 1);
  const { session, scope, bridge } = writer;
  session.pendingInputs = Queue.normalizeQueue([{ id: 'guide', text: 'Guide', status: 'steering' }]);
  await writer.save();
  const reader = await openTab(network, 2);
  session.pendingInputs = Queue.returnToQueue(session.pendingInputs, 'guide');
  const starting = deferred(), blocked = deferred();
  const coordinator = Scheduler.createCoordinator({ getSession: () => session, getGuideScope: () => scope,
    setQueue: (_id, items) => { session.pendingInputs = items; }, save: writer.save,
    applyQueuedInput: () => { starting.resolve(); return blocked.promise; } });
  coordinator.scheduler.scheduleOne(session.id);
  await starting.promise;
  await reader.save();
  assert.equal(reader.session.pendingInputs[0].status, 'steering');
  const claim = (await bridge.readMeta(scope)).queueClaims.guide;
  context.mock.timers.tick(61000);
  const result = await recover(reader, { owners: coordinator.getQueueOwners() });
  blocked.resolve();
  assert.deepEqual(result.queueMutations, []);
  assert.deepEqual((await bridge.readMeta(scope)).queueClaims.guide, claim);
  assert.equal((await openTab(network, 3)).session.pendingInputs[0].status, 'claimed');
});

test('a claim replaced between owner inventory and recovery is not released using the newer generation', async () => {
  const session = { id: 'session', pendingInputs: Queue.normalizeQueue([{ id: 'guide', text: 'Guide', status: 'steering' }]) };
  const scope = { projectId: 'project', accountScopeId: 'account' };
  const claim = { itemId: 'guide', sessionId: session.id, ownerId: 'peer', claimedAt: '2020-01-01', queueRevision: 1, claimToken: 'old' };
  for (const replacement of [{ claimToken: 'new' }, { queueRevision: 2 }]) {
    let current = claim;
    const bridge = { async readMeta() { return { queueClaims: { guide: { ...current } } }; } };
    const result = await recover({ session, scope, bridge }, { beforeApply: () => { current = { ...claim, ...replacement }; },
      persist: () => assert.fail('unprobed claim released') });
    assert.equal(result.changed, false);
    assert.equal(session.pendingInputs[0].status, 'steering');
  }
});

async function saveClaim(tab, rest = []) {
  const { session } = tab;
  const queued = Queue.enqueue([], { id: 'claim', text: 'Keep me' });
  session.pendingInputs = [...queued.queue, ...rest];
  await tab.save({ requireDurable: true, queueMutation: { type: 'enqueue', sessionId: session.id, itemId: queued.item.id } });
  const { item, queue } = Queue.claimNext(session.pendingInputs);
  session.pendingInputs = queue;
  await tab.save({ requireDurable: true,
    queueMutation: { type: 'claim', sessionId: session.id, itemId: item.id, claimToken: item.claimToken } });
}

test('a peer that starts and tombstones a recovered input prevents a second start on stale Resume', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const reader = await openTab(network, 1);
  await saveClaim(reader);
  context.mock.timers.tick(61000);
  const starts = [];
  async function resume(tab) {
    const { session } = tab;
    const finished = deferred();
    const scheduler = Scheduler.create({ getQueue: () => session.pendingInputs,
      setQueue: (_id, items) => { session.pendingInputs = items; },
      async persist(options) {
        const receipt = await tab.save(options);
        if (options.queueMutation.type === 'release') finished.resolve();
        return receipt;
      },
      start(item) {
        starts.push(item.id);
        finished.resolve(scheduler.markExecuting(session.id, item.id));
      } });
    await scheduler.resume(session.id);
    await finished.promise;
  }
  await recover(reader, { persist: async options => {
    const receipt = await reader.save(options);
    const peer = await openTab(network, 2);
    await resume(peer);
    return receipt;
  } });
  assert.deepEqual(starts, ['claim']);
  assert.equal(reader.session.pendingInputs[0].status, 'paused');
  await reader.save();
  network.messages.length = 0;
  await resume(reader);
  assert.equal(reader.session.pendingInputs[0].pauseReason, 'queue_claim_conflict');
  assert.deepEqual(starts, ['claim']);
  assert.equal(network.messages.some(({ message }) => message.meta?.queueClaims?.claim), false);
  const meta = await reader.bridge.readMeta(reader.scope);
  assert.ok(meta.queueTombstones.claim);
  assert.deepEqual(meta.queueClaims, {});
  assert.deepEqual((await reader.db.getRecord('sessions', reader.session.id)).pendingInputs, []);
});

test('a peer draft edit during claim grace survives the stale reader’s durable recovery', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const writer = await openTab(network, 1);
  await saveClaim(writer);
  const reader = await openTab(network, 2);
  const initial = await recover(reader);
  assert.equal(initial.recheckAfterMs, 60001);
  context.mock.timers.tick(30000);
  writer.session.task = 'Peer draft';
  writer.session.updatedAt = new Date().toISOString();
  await writer.save();
  context.mock.timers.tick(initial.recheckAfterMs - 30000);
  await recover(reader);
  const stored = (await openTab(network, 3)).session;
  assert.equal(stored.task, 'Peer draft');
  assert.equal(stored.pendingInputs[0].status, 'paused');
  assert.ok(Date.parse(reader.session.updatedAt) > Date.parse(writer.session.updatedAt));
  assertNotScheduled(stored);
});

function lostJournal(session) {
  return { requestId: 'native', sessionId: session.id, clientRunId: 'run', ownerLost: true, terminal: true, events: [] };
}

test('a terminal owner-lost journal is acknowledged without replaying it or pausing subsequent inputs', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const writer = await openTab(network, 1);
  writer.session.runs = [{ id: 'run', status: 'completed', task: 'Original', runProjectId: writer.scope.projectId }];
  writer.session.pendingInputs = Queue.enqueue([], { id: 'next', text: 'Next' }).queue;
  await writer.save();
  const reader = await openTab(network, 2);
  const result = await recover(reader, { journals: [lostJournal(reader.session)], persist: () => assert.fail('unexpected save') });
  assert.deepEqual(result.acknowledgeIds, ['native']);
  assert.deepEqual(result.recoveredRuns, []);
  assert.equal(result.changed, false);
  assert.equal(reader.session.pendingInputs[0].status, 'queued');
});

for (const source of ['owner-lost journal', 'orphan inventory']) {
  test(`${source} persists a run-only interruption after a peer advances the draft`, async context => {
    const network = createNetwork();
    context.after(() => network.close());
    const writer = await openTab(network, 1);
    writer.session.runs = [{ id: 'run', task: 'Original', status: 'running', nativeRequestId: 'native',
      runProjectId: writer.scope.projectId, startedAt: new Date(Date.now() - 61000).toISOString() }];
    await writer.save();
    const reader = await openTab(network, 2);
    const previous = reader.session.updatedAt;
    writer.session.task = 'Peer draft';
    writer.session.updatedAt = new Date(Date.now() + 90000).toISOString();
    await writer.save();
    await recover(reader, { journals: source === 'owner-lost journal' ? [lostJournal(reader.session)] : [] });
    assert.ok(Date.parse(reader.session.updatedAt) > Date.parse(previous));
    const stored = (await openTab(network, 3)).session;
    assert.equal(stored.task, 'Peer draft');
    assert.equal(stored.runs[0].status, 'interrupted');
  });

  test(`${source} settles the run before pausing queued, claimed and uncertain Guide rows`, async context => {
    const network = createNetwork();
    context.after(() => network.close());
    context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const writer = await openTab(network, 1);
    writer.session.runs = [{ id: 'run', task: 'Original', status: 'running', nativeRequestId: 'native',
      queueItemId: 'claim', runProjectId: writer.scope.projectId, startedAt: new Date().toISOString() }];
    await saveClaim(writer, Queue.normalizeQueue([
      { id: 'guide', text: 'Guide', status: 'steering', sourceRunId: 'run' },
      { id: 'next', text: 'Next', status: 'queued' },
      { id: 'paused', text: 'Earlier', status: 'paused', pauseReason: 'failed' }
    ]));
    context.mock.timers.tick(61000);
    const reader = await openTab(network, 2);
    const journals = source === 'owner-lost journal' ? [lostJournal(reader.session)] : [];
    const result = await recover(reader, { journals });
    const stored = (await openTab(network, 3)).session;
    assert.equal(stored.runs[0].status, 'interrupted');
    assert.deepEqual(stored.pendingInputs.map(item => [item.status, item.pauseReason]), [
      ['paused', 'page_reload'], ['paused', 'steer_delivery_unknown'], ['paused', 'page_reload'], ['paused', 'failed']
    ]);
    assert.ok(result.queueMutations.some(mutation => mutation.type === 'transition' && mutation.itemId === 'next'));
    assert.equal((await reader.bridge.readMeta(reader.scope)).queueClaims.claim, undefined);
    assertNotScheduled(stored);
  });
}

test('legacy and pruned Guide sources recover and stale claims release without bypassing fresh claims', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const writer = await openTab(network, 1);
  const { session, bridge, scope } = writer;
  session.runs = [{ id: 'replacement', status: 'completed', task: 'Edited' }];
  await saveClaim(writer, Queue.normalizeQueue([
    { id: 'legacy', text: 'Legacy', status: 'steering' },
    { id: 'pruned', text: 'Pruned', status: 'steering', sourceRunId: 'removed' },
    { id: 'expired', text: 'Expired', status: 'steering', sourceRunId: 'replacement' },
    { id: 'fresh', text: 'Fresh', status: 'claimed', claimToken: 'old-token' }
  ]));
  await bridge.withLock('state', scope, async () => {
    const meta = await bridge.readMeta(scope);
    const claims = meta.queueClaims;
    claims.fresh = { ...claims.claim, itemId: 'fresh' };
    claims.expired = { ...claims.claim, itemId: 'expired', claimedAt: new Date(Date.now() - 61000).toISOString() };
    claims.claim.claimedAt = 'invalid';
    await bridge.writeMeta(scope, meta);
  });
  const reader = await openTab(network, 2);
  const result = await recover(reader);
  assert.deepEqual((await openTab(network, 3)).session.pendingInputs.map(item => item.pauseReason),
    ['page_reload', 'steer_delivery_unknown', 'steer_delivery_unknown', 'steer_delivery_unknown', '']);
  assert.deepEqual(Object.keys((await bridge.readMeta(scope)).queueClaims), ['fresh']);
  assert.equal(reader.session.pendingInputs.at(-1).status, 'claimed');
  assert.equal(result.recheckAfterMs, 60001);
  context.mock.timers.tick(result.recheckAfterMs);
  await recover(reader);
  assert.equal((await openTab(network, 4)).session.pendingInputs.at(-1).status, 'paused');
  assert.deepEqual((await bridge.readMeta(scope)).queueClaims, {});
});

test('normalization during owner inventory and typing during a failed save preserve identity and rollback', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const writer = await openTab(network, 1);
  const { scope, bridge } = writer;
  writer.session.pendingInputs = Queue.normalizeQueue([{ id: 'guide', text: 'Guide', status: 'steering' }]);
  await writer.save();
  let state = State.normalizePanelState({ sessions: [writer.session] }, { restoreRunningRuns: false });
  const current = () => State.getActiveSession(state);
  const control = ActiveTurn.create({ chrome: { runtime: { async sendMessage(message) {
    if (message.type.endsWith('/list')) return { ok: true, journals: [] };
    state = State.normalizePanelState(structuredClone(state), { restoreRunningRuns: false });
    return { ok: true, ownersChecked: true, known: [] };
  } } } });
  context.after(() => control.destroy());
  let draftTime;
  await assert.rejects(control.recoverJournals({ projectKey: scope.projectId, accountScopeId: scope.accountScopeId,
    requireOwnerLost: true, listSessions: () => state.sessions, findSession: current,
    readQueueMeta: bridge.readMeta, getQueueOwner: Scheduler.getQueueOwner,
    persist: async () => {
      assert.equal(current().pendingInputs[0].status, 'paused');
      state = State.updateActiveSessionDraft(state, 'Newer draft');
      state = State.normalizePanelState(structuredClone(state), { restoreRunningRuns: false });
      draftTime = current().updatedAt;
      throw new Error('save failed');
    } }), /save failed/);
  assert.equal(current().pendingInputs[0].status, 'steering');
  assert.equal(current().task, 'Newer draft');
  assert.equal(current().updatedAt, draftTime);
});

test('queue recovery advances even a future timestamp and rolls it back with the row on failure', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const writer = await openTab(network, 1);
  const previous = new Date(Date.now() + 90000).toISOString();
  writer.session.updatedAt = previous;
  writer.session.runs = [{ id: 'run', status: 'completed', task: 'Original' }];
  writer.session.pendingInputs = Queue.normalizeQueue([{ id: 'guide', text: 'Guide', status: 'steering', sourceRunId: 'run' }]);
  await writer.save();
  const reader = await openTab(network, 2);
  await assert.rejects(recover(reader, { persist: async () => { throw new Error('save failed'); } }), /save failed/);
  assert.equal(reader.session.updatedAt, previous);
  assert.equal(reader.session.pendingInputs[0].status, 'steering');
  await recover(reader);
  assert.equal(Date.parse(reader.session.updatedAt), Date.parse(previous) + 1);
});

test('a queue revision conflict permits one recheck without losing a journal-less interruption', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const writer = await openTab(network, 1);
  writer.session.runs = [{ id: 'run', status: 'running', task: 'Original', startedAt: new Date(Date.now() - 61000).toISOString() }];
  writer.session.pendingInputs = Queue.enqueue([], { id: 'next', text: 'Next' }).queue;
  await writer.save();
  const reader = await openTab(network, 2);
  const { session, scope } = reader;
  const mirroredRuns = session.runs;
  const control = ActiveTurn.create({ chrome: { runtime: { async sendMessage(message) {
    if (message.type.endsWith('/list')) return { ok: true, journals: [] };
    return { ok: true, ownersChecked: true, preDispatchChecked: true, known: [] };
  } } } });
  context.after(() => control.destroy());
  const retry = deferred();
  let attempts = 0;
  const options = { projectKey: scope.projectId, accountScopeId: scope.accountScopeId, requireOwnerLost: true,
    findSession: id => id === session.id ? session : null, listSessions: () => [session],
    persist: async commit => {
      assert.equal(commit.requireDurable, true);
      if (++attempts === 1) await writer.save({ queueMutation: { type: 'transition', sessionId: session.id } });
      await reader.save(commit);
    },
    onRecheck: nextRetry => retry.resolve(control.recoverJournals({ ...options, retry: nextRetry })) };
  const initial = await control.recoverJournals(options);
  assert.equal(initial.changed, false);
  assert.equal(session.runs[0].status, 'running');
  assert.equal(mirroredRuns[0].status, 'running');
  assert.equal(session.pendingInputs[0].status, 'queued');
  const rechecked = await retry.promise;
  assert.equal(rechecked.changed, true);
  assert.equal(attempts, 2);
  const stored = (await openTab(network, 3)).session;
  assert.equal(stored.runs[0].status, 'interrupted');
  assert.equal(stored.pendingInputs[0].status, 'paused');
});

test('overlapping journal recovery coalesces behind the save and rolls back by ID on both conflicts', async context => {
  const saving = deferred(), release = deferred();
  let session = { id: 'session', updatedAt: '2020-01-01', runs: [{ id: 'run', status: 'running' }],
    pendingInputs: Queue.enqueue([], { id: 'next', text: 'Next' }).queue };
  let inventories = 0, writes = 0, acknowledgements = 0, retries = 0;
  const control = ActiveTurn.create({ chrome: { runtime: { async sendMessage(message) {
    if (message.type.endsWith('/ack')) { acknowledgements++; return { ok: true }; }
    inventories++;
    return { ok: true, journals: [lostJournal(session)] };
  } } } });
  context.after(() => control.destroy());
  const options = { projectKey: 'project', accountScopeId: 'account', requireOwnerLost: true,
    findSession: () => session, listSessions: () => [session], onRecheck: () => { retries++; },
    beforeApply: async () => {
      assert.equal(session.runs[0].status, 'running');
      assert.equal(session.pendingInputs[0].status, 'queued');
      session = structuredClone(session);
    },
    persist: async commit => {
      assert.equal(commit.recoveryRuns[0].runId, 'run');
      assert.equal(commit.queueMutations[0].itemId, 'next');
      if (++writes === 1) { saving.resolve(); await release.promise; }
      session = structuredClone(session);
      throw Object.assign(new Error('conflict'), { code: 'queue_revision_conflict' });
    } };
  const flight = control.recoverJournals(options);
  await saving.promise;
  const second = control.recoverJournals(options), third = control.recoverJournals(options);
  assert.equal(inventories, 1);
  release.resolve();
  await Promise.all([flight, second, third].map(pending => assert.rejects(pending, { code: 'queue_revision_conflict' })));
  assert.deepEqual([inventories, writes, acknowledgements, retries], [2, 2, 0, 0]);
  assert.deepEqual([session.runs[0].status, session.pendingInputs[0].status, session.updatedAt], ['running', 'queued', '2020-01-01']);
});

test('a post-claim render error clears the startup owner before the item can start', async () => {
  const session = { id: 'session', pendingInputs: Queue.enqueue([], { id: 'claim', text: 'Keep me' }).queue };
  const released = deferred();
  let rendered = false;
  const coordinator = Scheduler.createCoordinator({ getSession: () => session, getActiveSession: () => session,
    getGuideScope: () => ({ accountScopeId: 'account', projectId: 'project' }),
    setQueue: (_id, items) => { session.pendingInputs = items; },
    getContainer: () => ({}), createView: () => ({ render() {
      if (!rendered) { rendered = true; throw new Error('render failed'); }
    } }),
    save: async ({ queueMutation, requireDurable }) => {
      if (queueMutation.type === 'release') released.resolve();
      return requireDurable;
    }
  });
  assert.equal(coordinator.scheduler.scheduleOne(session.id), true);
  await released.promise;
  assert.deepEqual(coordinator.getQueueOwners(), []);
  assert.equal(session.pendingInputs[0].status, 'paused');
});

async function pendingGuide(network) {
  const tab = await openTab(network, 1);
  const { session, scope } = tab;
  const record = { id: 'run', task: 'Original task', status: 'running', nativeRequestId: 'native', runProjectId: scope.projectId };
  session.runs = [record];
  session.pendingInputs = Queue.enqueue([], { id: 'guide', text: 'Please clarify', sourceRunId: 'prior-run' }).queue;
  let run = { recordId: record.id, sessionId: session.id, nativeRequestId: record.nativeRequestId,
    runProjectId: scope.projectId, activeTurn: { threadId: 'thread', turnId: 'turn' } };
  const dispatched = deferred(), receipt = deferred();
  const coordinator = Scheduler.createCoordinator({ getSession: () => session, getActiveSession: () => session,
    getCurrentRun: () => run, getGuideScope: () => scope, save: tab.save,
    setQueue: (_id, items) => { session.pendingInputs = Queue.normalizeQueue(items); },
    sendSteer: () => { dispatched.resolve(); return receipt.promise; }
  });
  const pending = coordinator.guide('guide');
  await dispatched.promise;
  run = null;
  record.status = 'completed';
  record.finishedAt = new Date().toISOString();
  await tab.save();
  return { coordinator, receipt, pending };
}

test('after run acknowledgement a lost Guide receipt becomes actionable and delivery-unknown on shared reload', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  await pendingGuide(network);
  const reader = await openTab(network, 2);
  const { session, scope } = reader;
  assert.equal(session.runs[0].status, 'completed');
  assert.equal(session.pendingInputs[0].status, 'steering');
  await recover(reader);
  const [item] = session.pendingInputs;
  assert.deepEqual([item.status, item.pauseReason], ['paused', 'steer_delivery_unknown']);
  assertNotScheduled(session);
  assert.equal((await openTab(network, 3)).session.pendingInputs[0].pauseReason, 'steer_delivery_unknown');

  const buttons = [];
  function element(tag) {
    const node = { dataset: {}, append() {}, setAttribute() {}, replaceChildren() {},
      addEventListener(type, listener) { this[type] = listener; } };
    if (tag === 'button') buttons.push(node);
    return node;
  }
  const previous = global.document;
  global.document = { createElement: element, createElementNS: () => element('svg') };
  context.after(() => { if (previous) global.document = previous; else delete global.document; });
  const task = { value: '', dispatchEvent() {}, focus() {} };
  const container = { ...element('div'), parentElement: { querySelector: () => task } };
  const coordinator = Scheduler.createCoordinator({ getSession: () => session, getActiveSession: () => session,
    getGuideScope: () => scope, getContainer: () => container, createView: PendingView.create, tr: key => key,
    setQueue: (_id, items) => { session.pendingInputs = items; } });
  session.pendingInputs.unshift({ id: 'active', text: 'Claimed by peer', status: 'claimed' });
  coordinator.render();
  assert.equal(buttons.find(button => button.textContent === 'queuedInputResume').disabled, true);
  session.pendingInputs.shift();
  buttons.length = 0;
  coordinator.render();
  const enabled = buttons.filter(button => !button.disabled);
  assert.ok(enabled.some(button => button.textContent === 'queuedInputResume'));
  assert.ok(enabled.some(button => button.dataset.action === 'remove'));
  enabled.find(button => button.textContent === item.text).click();
  assert.equal(task.value, item.text);
  assert.equal(session.pendingInputs.length, 0);
});

test('another tab awaiting a live Guide receipt keeps its steering row until the receipt consumes it', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const { coordinator, receipt, pending } = await pendingGuide(network);
  const reader = await openTab(network, 2);
  const initial = await recover(reader, { owners: coordinator.getQueueOwners() });
  assert.equal(initial.changed, false);
  assert.equal(reader.session.pendingInputs[0].status, 'steering');
  const result = await recover(reader, { owners: coordinator.getQueueOwners(), journals: [lostJournal(reader.session)] });
  assert.deepEqual(result.acknowledgeIds, ['native']);
  assert.deepEqual(result.queueMutations, []);
  assert.equal(reader.session.pendingInputs[0].status, 'steering');
  assert.equal((await openTab(network, 4)).session.pendingInputs[0].status, 'steering');
  receipt.resolve({ ok: true });
  await pending;
  assert.deepEqual(coordinator.getQueueOwners(), []);
  assert.equal((await openTab(network, 3)).session.pendingInputs.length, 0);
});

test('resuming the oldest of 21 shared sessions preserves that selection through a passive refresh', async context => {
  const network = createNetwork();
  context.after(() => network.close());
  const { bridge, scope } = network.client(1);
  const db = bridge.decorate(Db);
  const records = Array.from({ length: 21 }, (_, index) => ({ ...scope, id: `session-${String(index).padStart(2, '0')}`,
    task: `Draft ${index}` }));
  await db.putRecords('sessions', records);
  const sessions = await db.claimSessionsForAccount(scope.projectId, scope.accountScopeId);
  const selected = records[0].id;
  let state = State.normalizePanelState({ sessions, activeSessionId: selected }, { restoreRunningRuns: false });
  const check = () => {
    assert.equal(state.activeSessionId, selected);
    assert.equal(state.task, records[0].task);
    assert.deepEqual(state.sessions.map(session => session.id), [selected, ...records.slice(-19).map(record => record.id)]);
  };
  check();
  ViewSync.applySnapshot({ getState: () => state, setState: next => { state = next; }, getScope: () => scope,
    normalize: State.normalizePanelState, render() {} }, await db.readSharedProjectSnapshot(scope.projectId));
  check();
});
