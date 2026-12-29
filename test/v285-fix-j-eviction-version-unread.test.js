'use strict';
// v2.8.5 fix-j, item 6: when the session cap dialog could not read a listed
// session's stored version, the delete is still refused at confirm. Nothing was
// sent, so the notice says exactly that and is not the sticky "Could not
// confirm session deletion" warning for an uncertain outcome.
const test = require('node:test');
const assert = require('node:assert/strict');

const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const { createSessionManager } = require('./_helpers/v285SessionDom');

const plain = value => JSON.parse(JSON.stringify(value));
const day = n => `2026-11-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const scope = { accountScopeId: 'account-one', projectId: 'project-one', generation: 1 };
const UNVERIFIED = {
  en: 'Could not check this session before deleting. Nothing was deleted. Try again.',
  zh: '删除前无法确认该会话的状态，未删除任何内容。请重试。'
};
const UNCONFIRMED = 'Could not confirm session deletion. Refresh the page and check your history.';

function sessions(count) {
  return Array.from({ length: count }, (_, index) => {
    const id = `s${String(index).padStart(2, '0')}`;
    return { id, title: `Session ${id}`, titleSource: 'manual', createdAt: day(1), updatedAt: day(1), codexThreadId: `thread-${id}`,
      runs: [{ id: `run-${id}`, task: 'Read paper', status: 'completed', startedAt: day(2 + index), finishedAt: day(2 + index),
        codexThreadId: `thread-${id}`, codexTurnId: `turn-${id}` }] };
  });
}

// A shared store whose record reads fail while the cap dialog is prepared.
function unreadableStore() {
  const writes = [];
  return {
    writes,
    sharedSessionsEnabled: () => true,
    derivePrimaryStatusBadge: Db.derivePrimaryStatusBadge,
    getAllByIndex: async () => [],
    getRecord: async () => { throw new Error('IndexedDB read failed'); },
    wasSharedSessionStored: () => true,
    withSharedLock: async () => { writes.push('lock'); throw new Error('unexpected shared lock'); },
    deleteRecord: async (...args) => { writes.push(['delete', ...args]); return true; },
    discardUnstoredSession: async (...args) => { writes.push(['discard', ...args]); }
  };
}

test('an unreadable version refuses the delete and says nothing was deleted, in English and Chinese', async () => {
  for (const locale of ['en', 'zh']) {
    const store = unreadableStore();
    const items = sessions(20);
    const { manager, calls, view } = createSessionManager({
      locale, StorageDb: store, getScope: () => scope, confirm: () => 'delete',
      state: State.normalizePanelState({ sessions: items, activeSessionId: 's19' })
    });
    await manager.startNewSession();

    assert.equal(calls.confirms.length, 1, 'the cap dialog named a session');
    assert.ok(calls.confirms[0].message.includes('Session s00'));
    // The refusal is kept: nothing was deleted, stored, cleared or created.
    assert.deepEqual(store.writes, []);
    assert.deepEqual(plain(calls.native), []);
    assert.deepEqual(plain(calls.saves), []);
    assert.equal(view.state.sessions.length, 20);
    assert.ok(view.state.sessions.some(item => item.id === 's00'));
    assert.equal(view.state.activeSessionId, 's19');
    // An accurate, non-sticky notice under the session's delete key.
    assert.deepEqual(plain(calls.toasts), [{ message: UNVERIFIED[locale], status: 'warning', sticky: false, key: 'delete-session:s00' }]);
    assert.ok(calls.toasts.every(toast => toast.message !== UNCONFIRMED));
  }
});
