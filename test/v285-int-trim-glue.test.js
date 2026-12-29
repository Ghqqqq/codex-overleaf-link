'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const SessionState = require('../extension/src/shared/sessionState');

function events(count) {
  return Array.from({ length: count }, (_, index) => ({ title: `Step ${index + 1}`, status: 'completed', kind: 'activity', timestamp: '2026-12-29T00:00:00.000Z' }));
}

function storedRun(count, extra = {}) {
  const state = SessionState.normalizePanelState({
    activeSessionId: 's1',
    sessions: [{ id: 's1', projectId: 'p', title: 'Session', runs: [{ id: 'r1', task: 'Task', status: 'completed', events: events(count), ...extra }] }]
  });
  const stored = SessionState.prepareStateForStorage(state);
  return stored.sessions[0].runs[0];
}

test('storage compaction that drops events records the trim fact', () => {
  const run = storedRun(200);
  assert.ok(run.events.length < 200, 'the default storage limit keeps fewer than 200 events');
  assert.equal(run.eventsTrimmed, true);
});

test('storage compaction that keeps every event does not invent a trim fact', () => {
  const run = storedRun(10);
  assert.equal(run.events.length, 10);
  assert.equal(run.eventsTrimmed, undefined);
});

test('an existing trim fact survives storage compaction', () => {
  assert.equal(storedRun(10, { eventsTrimmed: true }).eventsTrimmed, true);
});
