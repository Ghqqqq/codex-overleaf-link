'use strict';
// v2.8.5 fix-h, E15: a run card says earlier steps were trimmed only when the
// run really dropped events. The code that trims at 300 records eventsTrimmed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ActivityModel = require('../extension/src/shared/runActivityModel');
const Session = require('../extension/src/shared/sessionState');
const Storage = require('../extension/src/shared/storageDb');
const { createDom } = require('./_helpers/v285SessionDom');

function patchDom(dom) {
  const proto = dom.FakeElement.prototype;
  proto.before = function (...nodes) { for (const node of nodes) this.parentElement.insertBefore(node, this); };
  proto.after = function (...nodes) {
    const parent = this.parentElement;
    const next = parent.children[parent.children.indexOf(this) + 1] || null;
    for (const node of nodes) parent.insertBefore(node, next);
  };
  Object.defineProperty(proto, 'firstChild', { configurable: true, get() { return this.children[0] || null; } });
  Object.defineProperty(proto, 'lastChild', { configurable: true, get() { return this.children.at(-1) || null; } });
  return dom;
}

// Mount a settled run card with its step list open and return the trim note.
function trimNote(run) {
  const dom = patchDom(createDom());
  const window = { sessionStorage: { getItem: () => null, setItem() {} } };
  const file = path.join(__dirname, '../extension/src/content/runActivitySummary.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { window, document: dom.document, globalThis: window }, { filename: file });
  const view = window.CodexOverleafRunActivitySummary.create({ RunActivityModel: ActivityModel, tx: en => en, rawTx: en => en,
    formatElapsed: () => '1s', formatEventTime: () => '', renderMarkdownBlockText(node, value) { node.textContent = value; },
    findRunRecord: () => run, presence: { paintRunning() {}, paintSettled() {} } });
  const root = new dom.FakeElement('section');
  dom.root.append(root);
  root.dataset.runId = run.id;
  const process = new dom.FakeElement('details');
  process.setAttribute('data-run-process', '');
  const summary = new dom.FakeElement('summary');
  summary.setAttribute('data-run-process-summary', '');
  const status = new dom.FakeElement('span');
  status.setAttribute('data-run-status', '');
  summary.append(status);
  process.append(summary);
  const events = new dom.FakeElement('div');
  events.setAttribute('data-run-events', '');
  const report = new dom.FakeElement('div');
  report.setAttribute('data-run-report', '');
  root.append(process, events, report);
  view.mount(root, run);
  process.open = true;
  for (const listener of process._listeners.get('toggle') || []) listener({ type: 'toggle', target: process });
  return root.querySelector('.run-workflow-trimmed');
}

const event = index => ({ kind: 'activity', title: 'Step ' + index, status: 'completed', timestamp: '2026-12-29T10:00:00.000Z' });
const events = count => Array.from({ length: count }, (_, index) => event(index));
const run = (id, extra) => ({ id, mode: 'ask', status: 'completed', task: 'Long run', events: events(300), ...extra });

function roundtrip(value) {
  const state = Session.normalizePanelState({ activeSessionId: 's', sessions: [{ id: 's', projectId: 'p', runs: [value] }] });
  const normalized = state.sessions[0].runs[0];
  const stored = Session.prepareStateForStorage(state).sessions[0];
  const row = Storage.buildSessionRecord(stored, { preserveRunActionPayload: true });
  const reloaded = Session.normalizePanelState({ activeSessionId: 's', sessions: [JSON.parse(JSON.stringify(row))] }).sessions[0].runs[0];
  return { normalized, stored: stored.runs[0], row: row.runs[0], reloaded };
}

test('a run with exactly 300 events that never dropped one shows no trim note', () => {
  const untouched = run('exact');
  assert.equal(trimNote(untouched)?.hidden, true, 'no note for an untrimmed 300-event run');
  const { normalized } = roundtrip(untouched);
  assert.equal(normalized.events.length, 300);
  assert.notEqual(normalized.eventsTrimmed, true, 'normalizing keeps all 300 and invents no fact');
  assert.equal(trimNote(normalized)?.hidden, true);
});

test('appending past the cap records the fact; appending below it does not', () => {
  const window = {};
  const file = path.join(__dirname, '../extension/src/content/runGuidanceController.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { window }, { filename: file });
  const full = { id: 'full', status: 'running', events: events(300) };
  const room = { id: 'room', status: 'running', events: events(299) };
  const records = { full, room };
  const guidance = window.CodexOverleafRunGuidanceController.create({ maxRunEvents: 300,
    findRunRecord: id => records[id], getCurrentRunView: () => null });
  guidance.upsert('Also check the bibliography', { sessionId: 's', recordId: 'room', guidanceId: 'g1' });
  assert.equal(room.events.length, 300);
  assert.notEqual(room.eventsTrimmed, true, 'reaching the cap drops nothing');
  guidance.upsert('Also check the bibliography', { sessionId: 's', recordId: 'full', guidanceId: 'g2' });
  assert.equal(full.events.length, 300);
  assert.equal(full.eventsTrimmed, true, 'the 301st event drops the oldest one');
  assert.equal(trimNote(full)?.hidden, false);
});
