'use strict';
// v2.8.5 WRITE-A: the outcome and Next text after a partial or declined write
// name the Undo button the card renders, and a Retry sync keeps Codex's
// original answer in one merged report. Not-written, save-pending and blocked
// cards keep their v2.8.2 copy.
const test = require('node:test');
const assert = require('node:assert/strict');
const Transcript = require('../extension/src/shared/agentTranscript');
const Session = require('../extension/src/shared/sessionState');
const Storage = require('../extension/src/shared/storageDb');
const Settlement = require('../extension/src/shared/writebackSettlement');
const Failures = require('../extension/src/shared/failureReasons');
const I18n = require('../extension/src/shared/i18n');
const Undo = require('../extension/src/shared/undoOperations');
const Completion = require('../extension/src/content/runCompletionMeta');

const LOCALES = ['en', 'zh'];
const before = 'Original.\n', after = 'Original.\n% added\n';
const ANSWER = 'I tightened the introduction and fixed the citation.';
const productText = (key, locale = 'en') => Transcript.projectProductConclusion({ origin: 'product', key }, locale);
const label = (locale, key) => I18n.t(locale, key);
const outcomeOf = (run, locale = 'en') => Completion.projectFinishedRun(run, locale, {
  projectRunSettlement: Settlement.projectRunSettlement
});
const metaOf = (run, locale = 'en') => Completion.projectCompletionMeta(run.events.at(-1).detailStructured.meta, run, {
  tx: (en, zh) => locale === 'zh' ? zh : en, getLocale: () => locale,
  isTrackedChangeLifecycleRun: value => Boolean(value.trackedChangeStatus || value.undoTrackedChanges?.length),
  projectRunSettlement: Settlement.projectRunSettlement
});

// Persist and reload like the panel does, so the fixtures carry stored shapes.
function roundtrip(run) {
  const state = Session.normalizePanelState({ activeSessionId: 's', sessions: [{ id: 's', projectId: 'p', runs: [run] }] });
  const row = Storage.buildSessionRecord(Session.prepareStateForStorage(state).sessions[0], { preserveRunActionPayload: true });
  return Session.normalizePanelState({ activeSessionId: 's', sessions: [JSON.parse(JSON.stringify(row))] }).sessions[0].runs[0];
}

function reportEvent(input) {
  const report = Transcript.buildHumanCompletionReport({ includeWriteResult: true, undoCount: 0, ...input });
  return { kind: 'report', title: report.title, status: report.status, detail: report.text,
    detailStructured: report.structured, failure: input.failure };
}

// intro.tex is written (with an Undo checkpoint); main.tex fails a retryable write.
function partialRun({ locale = 'en', answer = ANSWER, fields = {} } = {}) {
  const ops = ['intro.tex', 'main.tex'].map(path => ({ type: 'edit', path, replaceAll: after }));
  const failure = Failures.normalizeWritebackFailure({ ok: false, code: 'write_operation_failed' }, ops[1]);
  const applyResult = { applied: [{ operation: ops[0], result: { ok: true, changedDocument: true, verified: true, verifiedContent: after } }],
    skipped: [{ operation: ops[1], result: { ok: false, code: 'write_operation_failed', failure } }] };
  const conclusion = answer ? `${answer}\n\n${productText('partial_sync_note', locale)}` : productText('partial_sync', locale);
  const event = reportEvent({ locale, status: 'failed', failure, operations: ops, applyResults: [applyResult], undoCount: 1,
    checked: ['main.tex structure'], conclusion,
    conclusionSource: { origin: 'product', key: 'writeback', outcome: 'partial_sync', prefixLength: answer.length } });
  const applied = [{ type: 'edit', path: 'intro.tex', replaceAll: after, verifiedContent: after }];
  return { ops, failure, run: { id: 'partial', mode: 'auto', status: 'failed', partialWriteback: true,
    settlement: Settlement.settle({ operations: ops, applyResult }).facts,
    ...Undo.buildUndoCheckpoint({ files: [{ path: 'intro.tex', content: before }] }, applied),
    events: [event], ...fields } };
}
const tracked = { trackedChangeStatus: 'pending', undoTrackedChanges: [{ key: 'native:doc:c1', id: 'c1', path: 'intro.tex' }] };

test('partial Next names Retry sync only when it is offered and Undo by the label its button shows', () => {
  for (const locale of LOCALES) {
    const untracked = partialRun({ locale }).run;
    const retryWriteback = { operations: [{ type: 'edit', path: 'main.tex', replaceAll: after }] };
    const cases = [
      { run: untracked, retry: false, undo: 'undoPartialRun' },
      { run: { ...untracked, retryWriteback }, retry: true, undo: 'undoPartialRun' },
      { run: { ...untracked, ...tracked }, retry: false, undo: 'undoRun' },
      { run: { ...untracked, ...tracked, retryWriteback }, retry: true, undo: 'undoRun' },
      // Accepted Track changes and an applied Undo leave no Undo button to name.
      { run: { ...untracked, ...tracked, trackedChangeStatus: 'accepted' }, retry: false, undo: '' },
      { run: { ...untracked, retryWriteback, undoStatus: 'applied' }, retry: false, undo: '' }
    ];
    for (const { run, retry, undo } of cases) {
      const outcome = outcomeOf(run, locale);
      assert.equal(outcome.kind, 'partly-written');
      assert.equal(outcome.nextStep.includes(label(locale, 'runOutcomePartialRetryNext')), retry, `${locale} retry ${retry}`);
      assert.equal(outcome.nextStep.includes(label(locale, 'runOutcomePartialNext')), !retry);
      for (const key of ['undoRun', 'undoPartialRun']) {
        assert.equal(outcome.nextStep.includes(`${label(locale, key)}`), key === undo,
          `${locale}: Next ${key === undo ? 'names' : 'must not name'} ${label(locale, key)}: ${outcome.nextStep}`);
      }
    }
  }
});

test('a retryable skip with nothing written keeps the v2.8.2 Next, with or without Retry sync', () => {
  for (const locale of LOCALES) {
    const op = { type: 'edit', path: 'main.tex', replaceAll: after };
    const failure = Failures.normalizeWritebackFailure({ ok: false, code: 'write_operation_failed', changedDocument: false }, op);
    const applyResult = { applied: [], skipped: [{ operation: op, result: { ok: false, code: 'write_operation_failed', changedDocument: false, failure } }] };
    const run = roundtrip({ id: 'not-written', mode: 'auto', status: 'failed',
      settlement: Settlement.settle({ operations: [op], applyResult }).facts,
      events: [reportEvent({ locale, status: 'failed', failure, operations: [op], applyResults: [applyResult],
        conclusion: productText('partial_sync', locale), conclusionSource: { origin: 'product', key: 'writeback', outcome: 'partial_sync', prefixLength: 0 } })] });
    const plain = outcomeOf(run, locale);
    assert.equal(plain.kind, 'not-written');
    assert.equal(plain.nextStep, label(locale, 'failureReason_write_operation_failed_next'));
    const retry = outcomeOf({ ...run, retryWriteback: { operations: [op] } }, locale);
    assert.equal(retry.nextStep, plain.nextStep, 'the toolbar icon is the Retry sync entry point; Next is unchanged');
  }
});

test('a stored skipped-write Next is re-projected for the buttons the run shows now', () => {
  const legacy = ['Review the skipped reasons. You can use "Undo written parts" to roll back what already reached Overleaf, then fix conflicts and retry.',
    '请查看跳过原因。已写入的部分可以点击“撤销已写入部分”回退，处理冲突后再重试。'];
  for (const [index, locale] of LOCALES.entries()) {
    const { run } = partialRun({ locale });
    const stored = structuredClone(run);
    stored.events[0].detailStructured.meta.find(row => row.key === 'nextStep').value = legacy[index];
    for (const viewLocale of LOCALES) {
      const trackedNext = metaOf({ ...stored, ...tracked }, viewLocale).find(row => row.key === 'nextStep').value;
      assert.ok(trackedNext.includes(label(viewLocale, 'undoRun')), trackedNext);
      assert.equal(trackedNext.includes(label(viewLocale, 'undoPartialRun')), false, trackedNext);
      const undone = metaOf({ ...stored, undoStatus: 'applied' }, viewLocale).find(row => row.key === 'nextStep').value;
      assert.equal(undone, label(viewLocale, 'runOutcomePartialNext'));
    }
  }
});

test('a skipped-write Next saved by v2.8.5 is re-projected in the v2.8.2 wording', () => {
  const saved = [['Review the skipped files, then send again. To roll back what was written, use "Undo written parts".',
    '请检查跳过的文件后重新发送。如需回退已写入的部分，请点击“撤销已写入部分”。'],
  ['Use "Retry sync" to write the skipped edits.', '点击“重试同步”写入跳过的修改。']];
  for (const [index, locale] of LOCALES.entries()) {
    for (const pair of saved) {
      const { run } = partialRun({ locale });
      run.events[0].detailStructured.meta.find(row => row.key === 'nextStep').value = pair[index];
      for (const viewLocale of LOCALES) {
        assert.equal(metaOf({ ...run, ...tracked }, viewLocale).find(row => row.key === 'nextStep').value,
          viewLocale === 'zh' ? '请检查跳过的文件后重新发送。也可以点击上方的“撤销改动”。'
            : 'Review the skipped files, then send again. You can also use "Undo changes" above.');
        assert.equal(metaOf(run, viewLocale).find(row => row.key === 'nextStep').value,
          viewLocale === 'zh' ? '请检查跳过的文件后重新发送。也可以点击上方的“撤销已写入部分”。'
            : 'Review the skipped files, then send again. You can also use "Undo written parts" above.');
      }
    }
  }
});

test('a save-pending run keeps its stored Next and shows the pending Save row, as in v2.8.2', () => {
  assert.equal(Completion.canCheckSave, undefined, 'no labelled Check save action is offered');
  for (const locale of LOCALES) {
    const op = { type: 'edit', path: 'main.tex', replaceAll: after };
    const applyResult = { ok: true, applied: [{ operation: op, result: { ok: true, changedDocument: true, verified: true } }], skipped: [] };
    const event = reportEvent({ locale, status: 'completed', operations: [op], applyResults: [applyResult],
      nextStep: locale === 'zh' ? '请在 Overleaf 中查看同步后的文件。' : 'Review the synced file in Overleaf.',
      saveVerification: { state: 'unknown_timeout' }, conclusion: productText('synced', locale),
      conclusionSource: { origin: 'product', key: 'writeback', outcome: 'synced', prefixLength: 0 } });
    const saveCheck = { v: 1, files: [{ path: 'main.tex' }] };
    const run = { id: 'save', mode: 'auto', status: 'completed', events: [event], saveCheck,
      settlement: Settlement.settle({ operations: [op], applyResult }).facts };
    for (const viewLocale of LOCALES) {
      const meta = metaOf(run, viewLocale);
      assert.equal(meta.find(row => row.key === 'nextStep').value,
        viewLocale === 'zh' ? '请在 Overleaf 中查看同步后的文件。' : 'Review the synced file in Overleaf.');
      assert.equal(meta.find(row => row.key === 'saveState').value, viewLocale === 'zh' ? '待确认' : 'Pending confirmation');
    }
  }
});

function declinedRun({ locale = 'en', decline = 'binary', withWrite = true, legacy = false, extraFailure = false } = {}) {
  const written = { type: 'edit', path: 'main.tex', replaceAll: after };
  const declined = decline === 'binary' ? { type: 'binary-create', path: 'figures/plot.pdf' } : { type: 'delete', path: 'old.tex' };
  const code = decline === 'binary' ? 'binary_confirmation_rejected' : 'delete_confirmation_rejected';
  const reason = decline === 'binary' ? 'Binary asset writeback requires explicit confirmation and was skipped.'
    : 'Delete requires explicit confirmation and was skipped.';
  const skipped = [{ operation: declined, result: { ok: false, code, reason } }];
  if (extraFailure) skipped.push({ operation: { type: 'edit', path: 'refs.bib', replaceAll: after },
    result: { ok: false, code: 'patch_anchor_not_found', changedDocument: false } });
  const applyResult = { applied: withWrite ? [{ operation: written, result: { ok: true, changedDocument: true, verified: true } }] : [], skipped };
  const operations = [...(withWrite ? [written] : []), ...skipped.map(entry => entry.operation)];
  const facts = Settlement.settle({ operations, applyResult }).facts;
  if (legacy) {
    // Before the code joined the catalog, a declined upload settled as a legacy failure.
    facts.failures = facts.failures.map(failure => failure.file === declined.path
      ? { code: 'unknown_legacy_failure', stage: 'unknown', file: declined.path, userMessage: reason, diagnostic: { originalCode: code } } : failure);
  }
  const conclusion = withWrite ? productText('partial_sync', locale) : productText('no_approved_changes', locale);
  const event = reportEvent({ locale, status: 'failed', operations, applyResults: [applyResult], conclusion,
    ...(withWrite ? { conclusionSource: { origin: 'product', key: 'writeback', outcome: 'partial_sync', prefixLength: 0 } }
      : { conclusionKey: 'no_approved_changes' }) });
  return roundtrip({ id: `declined-${decline}`, mode: 'auto', status: 'failed', settlement: facts, events: [event] });
}

test('a declined upload or deletion is a neutral outcome with localized copy', () => {
  for (const locale of LOCALES) {
    for (const [decline, reasonKey] of [['binary', 'runOutcomeDeclinedUpload'], ['delete', 'runOutcomeDeclinedDelete']]) {
      for (const legacy of [false, true]) {
        const outcome = outcomeOf(declinedRun({ locale, decline, legacy }), locale);
        assert.equal(outcome.kind, 'declined', `${locale} ${decline} legacy=${legacy}`);
        assert.equal(outcome.tone, 'neutral');
        assert.equal(outcome.status, label(locale, 'runOutcomeDeclined'));
        assert.equal(outcome.title, I18n.t(locale, 'runOutcomeDeclinedTitle').replace('{wrote}', '1').replace('{total}', '2'));
        assert.equal(outcome.nextStep, label(locale, 'runOutcomeDeclinedNext'));
        const row = outcome.files.find(item => !item.written);
        assert.equal(row.declined, true);
        assert.equal(row.reason, label(locale, reasonKey));
      }
      const none = outcomeOf(declinedRun({ locale, decline, withWrite: false }), locale);
      assert.equal(none.kind, 'declined');
      assert.equal(none.title, label(locale, 'runOutcomeDeclinedNoneTitle'));
    }
    // A real skip next to a declined one still needs attention.
    assert.equal(outcomeOf(declinedRun({ locale, extraFailure: true }), locale).kind, 'partly-written');
  }
});

test('the declined-upload failure code has its own catalog entry and en/zh copy', () => {
  const failure = Failures.normalizeFailureReason({ ok: false, code: 'binary_confirmation_rejected',
    reason: 'Binary asset writeback requires explicit confirmation and was skipped.' }, { type: 'binary-create', path: 'fig.pdf' });
  assert.equal(failure.code, 'binary_confirmation_rejected');
  assert.equal(failure.retryable, false);
  assert.equal(Failures.isUserDeclinedFailure(failure), true);
  assert.equal(Failures.isUserDeclinedFailure({ code: 'delete_confirmation_rejected' }), true);
  assert.equal(Failures.isUserDeclinedFailure({ code: 'write_operation_failed' }), false);
  const shown = LOCALES.map(locale => Failures.formatFailureReasonForDisplay(failure, locale, key => {
    const value = I18n.t(locale, key);
    return value === key ? undefined : value;
  }));
  for (const [index, locale] of LOCALES.entries()) {
    assert.equal(shown[index].localized, true, locale);
    assert.equal(shown[index].userMessage, label(locale, 'failureReason_binary_confirmation_rejected_user'));
    assert.equal(shown[index].nextAction, label(locale, 'failureReason_binary_confirmation_rejected_next'));
  }
  assert.notEqual(shown[0].userMessage, shown[1].userMessage);
  // The stored skip reasons relocalize as well.
  for (const locale of LOCALES) {
    const lookup = key => { const value = I18n.t(locale, key); return value === key ? undefined : value; };
    assert.equal(Failures.localizeFailureMessage('Delete requires explicit confirmation and was skipped.', locale, lookup),
      label(locale, 'failureReason_delete_confirmation_rejected_user'));
    assert.equal(Failures.localizeFailureMessage('二进制资源写回需要显式确认，已跳过。', locale, lookup),
      label(locale, 'failureReason_binary_confirmation_rejected_user'));
  }
});

function lockedRun({ locale = 'en', runningElsewhere }) {
  const translated = Transcript.translateRawError('project_locked', { locale });
  const failure = Settlement.buildContentFailure('codex_project_locked', { path: 'codex.run' }, {
    technicalMessage: 'project_locked', evidence: { errorCode: 'project_locked', runningElsewhere } }, Failures);
  const event = reportEvent({ locale, status: 'blocked', operations: [], applyResults: [], failure,
    conclusion: translated.conclusion, conclusionKey: translated.conclusionKey, nextStep: translated.nextStep });
  return roundtrip({ id: 'locked', mode: 'auto', status: 'failed', events: [event] });
}

test('a project-locked run keeps the v2.8.2 Didn\'t finish card', () => {
  for (const locale of LOCALES) {
    for (const runningElsewhere of [true, false]) {
      const outcome = outcomeOf(lockedRun({ locale, runningElsewhere }), locale);
      assert.equal(outcome.kind, 'didnt-finish');
      assert.equal(outcome.title, label(locale, 'runOutcomeIncomplete'));
      assert.equal(outcome.body, label(locale, 'failureReason_codex_project_locked_user'));
      assert.equal(outcome.nextStep, label(locale, 'failureReason_codex_project_locked_next'));
    }
  }
});

function retryReport({ locale = 'en', path = 'main.tex', written = true, undoCount = 2 } = {}) {
  const op = { type: 'edit', path, replaceAll: after };
  const prefix = productText('retry_sync', locale);
  const applyResult = written ? { ok: true, applied: [{ operation: op, result: { ok: true, verified: true } }], skipped: [] }
    : { ok: false, applied: [], skipped: [{ operation: op, result: { ok: false, code: 'write_operation_failed', changedDocument: false } }] };
  return Transcript.buildHumanCompletionReport({ locale, includeWriteResult: true, undoCount, status: written ? 'completed' : 'failed',
    operations: [op], applyResults: [applyResult], nextStep: written ? 'Review the synced file in Overleaf.' : undefined,
    conclusion: written ? prefix : `${prefix}\n\n${productText('partial_sync_note', locale)}`,
    conclusionSource: { origin: 'product', key: 'writeback', outcome: written ? 'synced' : 'partial_sync', prefixKey: 'retry_sync', prefixLength: prefix.length } }).structured;
}

test('a merged Retry sync report keeps the original answer and Changes and counts the retried edits', () => {
  for (const locale of LOCALES) {
    const { run } = partialRun({ locale: 'en' });
    const original = run.events[0].detailStructured;
    const merged = Completion.mergeRetryReport(original, retryReport({ locale }), { locale });
    const { conclusion, conclusionSource, body, meta } = merged.structured;
    assert.ok(conclusion.startsWith(ANSWER), conclusion);
    // The merged conclusion still verifies as the original answer plus a product status.
    assert.equal(Transcript.projectProductConclusion(conclusionSource, 'en', undefined, conclusion), ANSWER);
    assert.ok(body.includes('main.tex structure'), 'the original Checked list stays');
    const changes = /Changes:\n((?:- .+\n?)+)/.exec(body)[1];
    assert.ok(changes.includes('intro.tex'), 'the original Changes stay');
    assert.ok(changes.includes('main.tex'), 'the retried edit joins Changes');
    assert.equal(body.includes('Skipped:'), false, 'the retry resolved the only skip');
    assert.ok(body.endsWith(locale === 'zh' ? '重试同步已写入 1 处修改。' : 'Retry sync wrote 1 edit.'), body);
    // Rendering relocalizes the product line but keeps everything else.
    const zhBody = Completion.projectCompletionBody(body, (en, zh) => zh);
    assert.ok(zhBody.endsWith('重试同步已写入 1 处修改。') && zhBody.includes('修改：\n'), zhBody);
    assert.equal(meta.find(row => row.key === 'writeResult').value,
      locale === 'zh' ? '已写入 2 项，跳过 0 项' : 'wrote 2 items, skipped 0 items');
    assert.match(meta.find(row => row.key === 'undo').value, /\b2\b/);
    // The flat text carries the same report for history and transcripts.
    const split = Completion.splitFlatCompletionReport(merged.text);
    assert.ok(split.body.includes(ANSWER));
    assert.deepEqual(split.meta.map(row => row.key), meta.map(row => row.key).sort((a, b) =>
      ['writeResult', 'undo', 'nextStep', 'saveState'].indexOf(a) - ['writeResult', 'undo', 'nextStep', 'saveState'].indexOf(b)));
    // A complete merged run is no longer an outcome that asks for recovery.
    const done = { ...run, status: 'completed', partialWriteback: false, events: [{ ...run.events[0], status: 'completed', failure: undefined,
      detailStructured: merged.structured }], settlement: undefined };
    assert.equal(outcomeOf(done, locale), null);
  }
});

test('an incomplete Retry sync keeps the answer, the cumulative write count and the remaining skips', () => {
  const { run } = partialRun();
  const original = run.events[0].detailStructured;
  const merged = Completion.mergeRetryReport(original, retryReport({ written: false, undoCount: 1 }), { locale: 'en' });
  const { conclusion, body, meta } = merged.structured;
  assert.ok(conclusion.startsWith(ANSWER) && conclusion.endsWith(productText('partial_sync_note')), conclusion);
  assert.ok(body.includes('Skipped:\n- main.tex'), body);
  assert.equal(/Retry sync wrote/.test(body), false, 'nothing new was written');
  assert.equal(meta.find(row => row.key === 'writeResult').value, 'wrote 1 item, skipped 1 item');
});

test('a merged report without a Codex answer keeps the retry conclusion, and a second retry does not stack lines', () => {
  const { run } = partialRun({ answer: '' });
  const first = Completion.mergeRetryReport(run.events[0].detailStructured, retryReport({ written: false, undoCount: 1 }), { locale: 'en' });
  assert.ok(first.structured.conclusion.startsWith(productText('retry_sync')));
  const second = Completion.mergeRetryReport(first.structured, retryReport(), { locale: 'en' });
  assert.equal(second.structured.body.match(/Retry sync wrote/g).length, 1);
  assert.equal(second.structured.meta.find(row => row.key === 'writeResult').value, 'wrote 2 items, skipped 0 items');
});
