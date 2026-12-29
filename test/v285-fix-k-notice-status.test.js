'use strict';

// v2.8.5 fix-k, item 7: two failure notices that used the default info logger
// are failures (labelled, at least ten seconds), and each carries one stable
// key, so a repeat replaces the earlier notice in place instead of stacking:
// - storage quota exhaustion during a background save (no run view), and
// - a completed run that could not be saved to its original project after
//   the user navigated away.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { bootComposer, settle } = require('./_helpers/v285ComposerRuntime');

const toastsIn = panel => panel.querySelector('[data-toast-region]').children
  .filter(item => String(item.className).split(/\s+/).includes('codex-toast'));

test('storage quota exhaustion in a background save is a keyed failure notice, not an info line', async () => {
  const quota = Object.assign(new Error('QUOTA_BYTES quota exceeded'), { name: 'QuotaExceededError' });
  const h = await bootComposer({ modules: ({ withInert }) => ({
    StorageMigration: withInert({
      runMigrationIfNeeded: async () => ({ prefs: { locale: 'en' }, sessions: [{ id: 's', runs: [], pendingInputs: [] }], activeSessionId: 's' }),
      getProjectPreferenceBaseline: () => { throw quota; }
    })
  }) });
  await h.callbacks.sessions.saveState();
  await settle();
  const notice = toastsIn(h.panel).find(item => item.textContent.includes('Storage quota exceeded'));
  assert.ok(notice, JSON.stringify(toastsIn(h.panel).map(item => item.textContent)));
  assert.equal(notice.dataset.status, 'failed');
  assert.ok(Number(notice.dataset.duration) >= 10000, notice.dataset.duration);
  assert.equal(notice.dataset.toastKey, 'storage-quota-exceeded');
});

// persistPostNavigationRunStatus runs only at the end of a full sync run that
// outlived its project's page, so it is exercised on its own here, with the
// runtime's own toast contract recorded.
const RUNTIME_SOURCE = fs.readFileSync(require.resolve('../extension/src/content/contentRuntime'), 'utf8');
function postNavigationPersistence() {
  const start = RUNTIME_SOURCE.indexOf('  async function persistPostNavigationRunStatus(');
  const end = RUNTIME_SOURCE.indexOf('  function getPostNavigationRunStatusText(', start);
  assert.ok(start > 0 && end > start);
  const notices = [];
  const context = {
    notices,
    currentRunView: { runProjectId: 'original', runAccountScopeId: 'account', sessionId: 's', recordId: 'r' },
    activeProjectId: 'other', cachedAccountScopeId: 'account',
    WritebackSettlement: { applySettlementTransition: (_run, next) => next, transitionPostNavigationStatus: value => value },
    Modules: { PostNavigationSettlementPersistence: { persistRequired: async () => {
      throw Object.assign(new Error('Stored session changed.'), { reason: 'record_changed' });
    } } },
    getScopedPersistenceCoordinator: () => null,
    getPostNavigationRunStatusText: () => 'Completed in background',
    saveStateSoon() {},
    tx: en => en,
    // The runtime's own default: an untyped line is a neutral note.
    showPluginToast: (text, options = {}) => notices.push({ text, ...options }),
    appendPlainLog: (text, status = 'info') => notices.push({ text, status })
  };
  vm.runInNewContext(`${RUNTIME_SOURCE.slice(start, end)}\nthis.persist = persistPostNavigationRunStatus;`, context);
  return { persist: context.persist, notices };
}

test('a run that could not be saved to its original project after navigation reports a keyed failure', async () => {
  const { persist, notices } = postNavigationPersistence();
  for (const id of ['r1', 'r2']) {
    const result = await persist({ id, finishedAt: '2026-12-29T00:00:00.000Z' }, 'background_completed', {});
    assert.deepEqual({ ...result }, { ok: false, reason: 'record_changed' });
  }
  assert.equal(notices.length, 2);
  for (const notice of notices) {
    assert.match(notice.text, /Could not persist the completed run to its original project \(record_changed\)/);
    assert.equal(notice.status, 'failed');
    assert.equal(notice.key, 'post-navigation-persistence', 'a repeat replaces the earlier notice in place');
  }
});
