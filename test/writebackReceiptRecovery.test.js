const test = require('node:test');
const assert = require('node:assert/strict');
const Journal = require('../extension/src/page/writebackReceiptJournal');
const Broker = require('../extension/src/content/assetTransferBroker');
const Client = require('../extension/src/content/pageBridgeClient');
const Contract = require('../extension/src/shared/pageRpcContract');
const version = require('../package.json').version;

const ops = [
  ...['a.tex', 'b.tex', 'c.tex'].map(name => ({ type: 'create', path: 'Figures/QA/' + name, content: '% QA' })),
  { type: 'create', path: 'Style/qa.sty', content: '% QA' },
  { type: 'edit', path: 'notes.tex', patches: [{ from: 0, to: 0, insert: '% QA\n' }] },
  { type: 'edit', path: 'sub/nested.tex', patches: [{ from: 0, to: 0, insert: '% QA\n' }] }
];
function deferred() {
  let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve };
}
const tick = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };

function harness(execute, options = {}) {
  let project = 'project-a', nextId = 0, timerId = 0, now = 0, executions = 0;
  const listeners = new Set(), timers = new Map(), calls = [], serverCalls = [];
  const journal = Journal.create({
    getProjectId: () => project,
    prepareEditor: async () => ({ ok: true }),
    applyOperations: async (operations, params) => {
      executions++;
      return execute(operations, params);
    }
  });
  const window = {
    location: { origin: 'https://www.overleaf.com' },
    addEventListener(_type, fn) { listeners.add(fn); },
    removeEventListener(_type, fn) { listeners.delete(fn); },
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    queueMicrotask,
    postMessage(message) {
      calls.push(message);
      const deliver = result => {
        if (options.dropApplyReply && message.method === 'applyOperations') return;
        for (const listener of [...listeners]) listener({
          source: window, origin: window.location.origin, data: {
            source: 'codex-overleaf/page', pageBridgeVersion: version,
            pageBridgeRevision: Contract.REVISION, id: message.id, result
          }
        });
      };
      if (message.method === 'applyOperations') {
        const work = journal.apply({ ...message.params, writebackRequestId: message.id }).then(deliver);
        serverCalls.push(work);
      } else if (message.method === 'getWritebackReceipt') {
        options.onReceipt?.({ journal, message, setProject: value => { project = value; } });
        deliver(options.receiptResponse || journal.get(message.params));
      } else throw new Error('Unexpected method ' + message.method);
    }
  };
  const client = Client.create({ window, document: {}, chromeApi: { runtime: { getURL: value => value } },
    crypto: { randomUUID: () => 'rpc-' + (++nextId) }, contract: Contract,
    compatibility: { BUILD_TARGET_VERSION: version } });
  const broker = Broker.create({
    callPageBridge: (method, params) => client.send(method, params,
      Contract.resolveDispatchPolicy(method, { writeback: 45, default: 8 })),
    sendBackgroundNative: async () => { throw new Error('No native asset reads expected'); },
    now: () => now, delay: async () => { now++; await tick(); },
    receiptTimeoutMs: 4, receiptPollMs: 1
  });
  return { journal, broker, calls, serverCalls, get executions() { return executions; },
    timeout() {
      const pending = [...timers.values()].find(timer => timer.ms === 45);
      assert.ok(pending, 'the real client must have its initial write timeout armed');
      pending.fn();
    }
  };
}
function report(operation, params) {
  const result = { ok: true, verifiedContent: '% QA\n',
    ...(operation.type === 'edit' ? { trackedChanges: [{ key: 'native:' + operation.path, path: operation.path }] } : {}) };
  params.onOperationResult({ operation, result });
  return { operation, result };
}
function success(applied) {
  return { ok: true, applied, skipped: [], trackedChanges: applied.flatMap(entry => entry.result.trackedChanges || []) };
}

test('a lost final reply is recovered without executing an already completed batch again', async () => {
  const h = harness(async (operations, params) => success(operations.map(operation => report(operation, params))),
    { dropApplyReply: true });
  const pending = h.broker.applyOperations({ operations: ops, runProjectId: 'project-a' });
  await tick(); h.timeout();
  const result = await pending;
  assert.equal(result.applied.length, 6);
  assert.equal(result.ok, true);
  assert.equal(h.executions, 1);
});

test('expired recovery retains confirmed writes, root error and uncertainty for the tail', async () => {
  const started = deferred(), release = deferred();
  const h = harness(async (operations, params) => {
    const applied = [report(operations[0], params)];
    started.resolve(); await release.promise;
    applied.push(...operations.slice(1).map(operation => report(operation, params)));
    return success(applied);
  });
  const pending = h.broker.applyOperations({ operations: ops, runProjectId: 'project-a' });
  await started.promise; h.timeout();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.applied.length, 1);
  assert.equal(result.skipped.length, 5);
  assert.equal(result.code, 'page_bridge_timeout');
  assert.equal(result.receiptState, 'running');
  assert.ok(result.skipped.every(entry => entry.result.failure.changedDocument === true));
  assert.ok(result.skipped.every(entry => entry.result.failure.retryable === false));
  const blocked = await h.broker.applyOperations({ operations: [ops[0]], runProjectId: 'project-a' });
  assert.equal(blocked.code, 'writeback_in_progress');
  assert.equal(h.executions, 1, 'a new run must not overlap an unsettled page write');
  release.resolve(); await Promise.all(h.serverCalls);
});

test('missing or wrong-project receipts never cause replay or false success', async () => {
  for (const receiptResponse of [
    { ok: false, code: 'writeback_receipt_missing', error: 'missing' },
    { ok: true, requestId: 'foreign', runProjectId: 'other-project', state: 'completed', result: success([]) }
  ]) {
    const started = deferred(), release = deferred();
    const h = harness(async (operations, params) => {
      started.resolve(); await release.promise;
      return success(operations.map(operation => report(operation, params)));
    }, { receiptResponse });
    const pending = h.broker.applyOperations({ operations: ops, runProjectId: 'project-a' });
    await started.promise; h.timeout();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.skipped.length, 6);
    assert.equal(result.applied.length, 0);
    assert.equal(h.executions, 1);
    release.resolve(); await Promise.all(h.serverCalls);
  }
});

test('the applyOperations RPC waits for the work its batch carries, up to a cap', async () => {
  const edit = path => ({ type: 'edit', path, patches: [{ from: 0, to: 0, insert: '% QA\n' }] });
  assert.equal(Contract.writebackTimeoutMs([edit('main.tex')]), 45000, 'one edit keeps the original budget');
  // Two edited paths, two file-tree creates, one binary and a mode switch.
  const mixed = [edit('main.tex'), edit('main.tex'), edit('sub/nested.tex'), ops[0], ops[3],
    { type: 'overwrite-binary', path: 'fig.png' }];
  assert.equal(Contract.writebackTimeoutMs(mixed, { trackChanges: true }), 45000 + 30000 + 30000 + 40000 + 15000);
  assert.equal(Contract.writebackTimeoutMs(Array.from({ length: 30 }, (_, index) => edit(index + '.tex')),
    { trackChanges: true }), 300000, 'a large batch stays bounded');

  // The real client dispatch arms exactly that budget for the request.
  const listeners = new Set(), armed = [], dispatched = [];
  let nextId = 0;
  const window = {
    location: { origin: 'https://www.overleaf.com' },
    addEventListener(_type, fn) { listeners.add(fn); },
    removeEventListener(_type, fn) { listeners.delete(fn); },
    setTimeout(_fn, ms) { armed.push(ms); return armed.length; },
    clearTimeout() {},
    postMessage(message) {
      if (message.method === 'applyOperations') dispatched.push(armed.at(-1));
      const result = message.method === 'applyOperations' ? success([]) : { ok: true };
      queueMicrotask(() => { for (const listener of [...listeners]) listener({ source: window, origin: window.location.origin,
        data: { source: 'codex-overleaf/page', pageBridgeVersion: version, pageBridgeRevision: Contract.REVISION, id: message.id, result } }); });
    }
  };
  const client = Client.create({ window, chromeApi: { runtime: { getURL: value => value } },
    document: { getElementById: () => null, createElement: () => ({ remove() {} }), head: { append(script) { script.onload(); } } },
    crypto: { randomUUID: () => 'rpc-' + (++nextId) }, contract: Contract, compatibility: { BUILD_TARGET_VERSION: version } });
  const result = await client.call('applyOperations', { operations: mixed, requireEditing: true, runProjectId: 'project-a' });
  assert.equal(result.ok, true);
  assert.deepEqual(dispatched, [160000]);
});

test('a Reviewing or Editing switch RPC outlasts the confirmation wait it asks the Page for', () => {
  for (const method of ['ensureReviewing', 'ensureEditing']) {
    assert.equal(Contract.resolveTimeoutMs(method, {}, { waitMs: 5000, runProjectId: 'project-a' }), 11000);
    assert.equal(Contract.resolveTimeoutMs(method, {}, { runProjectId: 'project-a' }), 8000);
    assert.equal(Contract.resolveTimeoutMs(method, {}, { waitMs: 1800 }), 8000, 'a short wait keeps the class default');
    assert.equal(Contract.resolveDispatchPolicy(method, {}, { waitMs: 5000 }).timeoutMs, 11000);
    assert.equal(Contract.resolveTimeoutMs(method, { default: 2500 }, { waitMs: 5000 }), 2500, 'an explicit class override still wins');
  }
  assert.equal(Contract.resolveTimeoutMs('ensureReviewing', {}, { waitMs: -1 }), 8000);
  assert.equal(Contract.resolveTimeoutMs('ensureReviewing', {}, { waitMs: 600000 }), 30000, 'a long wait stays bounded');
  assert.equal(Contract.resolveTimeoutMs('getWritebackReceipt', {}, { waitMs: 5000 }), 8000, 'other default-class RPCs keep their budget');
});

test('a binary commit RPC outlasts the commit budget its begin reported, up to a cap', () => {
  const commit = params => Contract.resolveTimeoutMs('binaryUploadCommit', {}, params);
  assert.equal(commit({ transferId: 'asset_1', runProjectId: 'project-a' }), 45000, 'without a budget the writeback class stands');
  assert.equal(commit({ commitBudgetMs: 10000 }), 45000);
  assert.equal(commit({ commitBudgetMs: 152000 }), 167000);
  assert.equal(commit({ commitBudgetMs: 900000 }), 300000);
  assert.equal(Contract.resolveDispatchPolicy('binaryUploadCommit', {}, { commitBudgetMs: 152000 }).timeoutMs, 167000);
  assert.equal(Contract.resolveTimeoutMs('binaryUploadCommit', { writeback: 5000 }, { commitBudgetMs: 152000 }), 5000,
    'an explicit class override still wins');
});

test('a binary commit receipt is read past transient status failures, inside a bounded window', async () => {
  const run = async (statuses, commitBudgetMs = 54000) => {
    let now = 0, commits = 0;
    const reads = [], pauses = [], commitParams = [];
    const broker = Broker.create({
      now: () => now, delay: async ms => { pauses.push(ms); now += ms; },
      async callPageBridge(method, params) {
        if (method === 'binaryUploadBegin') return { ok: true, transferId: params.transferId, commitBudgetMs };
        if (method === 'binaryUploadAppend') return { ok: true };
        if (method === 'binaryUploadCommit') {
          commits++; commitParams.push(params); now += 45000; return { ok: false, error: 'Page bridge timed out' };
        }
        assert.equal(method, 'binaryUploadStatus', 'status reads never upload again');
        reads.push(now);
        const next = statuses.length > 1 ? statuses.shift() : statuses[0];
        if (next instanceof Error) throw next;
        return typeof next === 'function' ? next(params) : next;
      },
      sendBackgroundNative: async () => ({ ok: true })
    });
    const result = await broker.applyOperations({ runProjectId: 'project-a', operations: [{ type: 'binary-create',
      path: 'fig.png', size: 3, sha256: 'a'.repeat(64), contentBase64: 'AAAA' }] });
    return { result, commits, reads, pauses, commitParams };
  };
  const timedOut = { ok: false, error: 'Page bridge timed out' };
  const receipt = (state, result, changedDocument = true) => params => ({ ok: true, transferId: params.transferId,
    runProjectId: 'project-a', state, result, changedDocument });
  const recovered = await run([timedOut, Object.assign(new Error('Page bridge transport closed'), { code: 'page_bridge_transport_error' }),
    receipt('running', null), receipt('completed', { ok: true, written: true, path: 'fig.png', changedDocument: true })]);
  assert.equal(recovered.result.ok, true);
  assert.equal(recovered.result.receiptRecoveries[0].recovered, true);
  assert.equal(recovered.commits, 1);
  assert.equal(recovered.reads.length, 4);
  assert.ok(recovered.pauses.length === 3 && recovered.pauses.every(ms => ms > 0 && ms <= 500), 'a short pause separates reads');

  const unanswered = await run([timedOut]);
  assert.equal(unanswered.result.ok, false);
  assert.equal(unanswered.result.receiptUnconfirmed, true);
  assert.equal(unanswered.result.skipped[0].result.changedDocument, true);
  assert.equal(unanswered.commits, 1);
  assert.ok(unanswered.reads.length > 1 && unanswered.reads.at(-1) - unanswered.reads[0] <= 54000,
    'polling continues past failures but stops at the Page commit budget');
  assert.equal(unanswered.commitParams[0].commitBudgetMs, 54000, 'the commit RPC carries the budget that sizes its wait');
  // The status window follows the Page budget, clamped to 30 s through 5 min.
  for (const [budget, windowMs] of [[1000, 30000], [10000000, 300000]]) {
    const { reads } = await run([timedOut], budget);
    const span = reads.at(-1) - reads[0];
    assert.ok(span <= windowMs && span >= windowMs - 500, `${budget} ms polls for ${span} ms`);
  }
  // Once the Page reports the commit completed, only 30 s more are spent waiting on its result.
  const completed = await run([timedOut, receipt('completed', { ok: false, code: 'binary_upload_unavailable', changedDocument: true })], 300000);
  const firstCompleted = completed.reads[1];
  assert.ok(completed.reads.at(-1) - firstCompleted <= 30000 && completed.reads.at(-1) - firstCompleted >= 29500);
  assert.equal(completed.result.receiptUnconfirmed, true);

  // A completed commit that changed nothing reports the Page's own failure, not the lost reply.
  const refused = await run([receipt('completed', { ok: false, code: 'binary_asset_baseline_unavailable',
    reason: 'Reading the original binary file timed out after 14000ms.', changedDocument: false,
    createdDirectories: [], folderChanged: false, fileUploadAttempted: false, directoryCleanupRequired: false }, false)]);
  const [refusedEntry] = refused.result.skipped;
  assert.equal(refused.reads.length, 1);
  assert.equal(refused.result.receiptUnconfirmed, false);
  assert.equal(refused.result.code, 'binary_asset_baseline_unavailable');
  assert.equal(refusedEntry.result.code, 'binary_asset_baseline_unavailable');
  assert.equal(refusedEntry.result.reason, 'Reading the original binary file timed out after 14000ms.');
  assert.deepEqual(refusedEntry.result.createdDirectories, []);
  assert.equal(refusedEntry.result.changedDocument, false);
  assert.equal(refusedEntry.result.evidence.writeStarted, false);

  const missing = await run([{ ok: false, code: 'binary_upload_receipt_missing', reason: 'Asset upload receipt is unavailable.' }]);
  assert.equal(missing.reads.length, 1, 'a missing receipt is not a transient failure');
  assert.equal(missing.result.receiptUnconfirmed, true);
});
