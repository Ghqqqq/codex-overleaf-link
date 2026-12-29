'use strict';

// v2.8.5 D9/D12: the dashboard rename starts from the visible title, and the
// dashboard rows are real links whose modified/middle clicks are left to the
// browser after the selected conversation is recorded for the new tab.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const I18n = require('../extension/src/shared/i18n');
const State = require('../extension/src/shared/sessionState');
const Db = require('../extension/src/shared/storageDb');
const Sessions = require('../extension/src/content/sessionPersistence');

const ACCOUNT = 'account-one';
const PROJECT_A = '0123456789abcdef01234567';
const PROJECT_B = '89abcdef0123456789abcdef';
const ORIGIN = 'https://cn.overleaf.com';

// Minimal DOM: enough element behaviour for the dashboard renderer.
class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.listeners = {};
    this.dataset = {};
    this.className = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.value = '';
    this.classList = {
      add: (...names) => {
        this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(' ');
      }
    };
  }
  get childNodes() { return this.children; }
  appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
  insertBefore(child, before) {
    child.parentElement = this;
    const index = this.children.indexOf(before);
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  set innerHTML(_value) { this.children = []; }
  focus() {}
  select() {}
  matches(selector) {
    const attribute = selector.match(/^\[([\w-]+)\]$/);
    return attribute ? this.attributes.has(attribute[1]) : this.tagName === selector.toUpperCase();
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = node => node.children.forEach(child => {
      if (child.matches(selector)) found.push(child);
      walk(child);
    });
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function byClass(root, className) {
  const queue = [...root.children];
  while (queue.length) {
    const node = queue.shift();
    if (node.className.split(/\s+/).includes(className)) return node;
    queue.push(...node.children);
  }
  return null;
}

function fire(target, type, init = {}) {
  const event = {
    type, target, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: '',
    defaultPrevented: false, ...init,
    preventDefault() { this.defaultPrevented = true; }
  };
  for (const listener of target.listeners[type] || []) listener(event);
  return event;
}

const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
const at = minutes => new Date(Date.UTC(2026, 11, 29, 12, minutes)).toISOString();

function conversation(id, projectId, minutes, fields = {}) {
  return { id, projectId, accountScopeId: ACCOUNT, title: '', titleSource: 'auto', createdAt: at(minutes),
    updatedAt: at(minutes), lastActivityAt: at(minutes), runs: [], history: [], ...fields };
}

function completedRun(id, task) {
  return { id, task, mode: 'ask', status: 'completed', runProjectId: '', events: [] };
}

async function renderDashboard() {
  const records = [
    conversation('featured', PROJECT_A, 50, { title: 'Camera-ready pass', titleSource: 'manual',
      runs: [completedRun('r1', 'Prepare the camera-ready version')] }),
    conversation('auto-derived', PROJECT_B, 40, { runs: [completedRun('r2', 'Tighten the related work section')] }),
    conversation('auto-titled', PROJECT_A, 30, { title: 'Fix the bibliography warnings',
      runs: [completedRun('r3', 'Why does BibTeX warn about missing fields?')] }),
    conversation('manual', PROJECT_B, 20, { title: 'Reviewer 2 replies', titleSource: 'manual',
      runs: [completedRun('r4', 'Draft replies to reviewer 2')] }),
    conversation('empty-draft', PROJECT_B, 10)
  ];
  const stored = new Map(records.map(record => [record.id, record]));
  const log = [];
  const owner = { accountScopeId: ACCOUNT };
  const panel = new FakeElement('section');
  panel.dataset.view = 'recent-projects';
  const windowObj = {
    location: { pathname: '/project', href: ORIGIN + '/project', assign: href => log.push(['assign', href]) },
    codexOverleafDeriveAccountScopeId: () => owner.accountScopeId
  };
  const sandbox = {
    window: windowObj,
    document: { createElement: tag => new FakeElement(tag), querySelectorAll: () => [], visibilityState: 'visible' },
    chrome: { storage: { local: {
      get: (_key, callback) => { callback?.({}); return Promise.resolve({}); },
      set: (_value, callback) => { callback?.(); return Promise.resolve(); }
    } } },
    URL, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, queueMicrotask
  };
  const file = path.join(__dirname, '..', 'extension', 'src', 'content', 'recentProjects.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  const view = windowObj.CodexOverleafRecentProjects.create({
    tr: (key, params) => I18n.t('en', key, params),
    tx: english => english,
    getPanel: () => panel,
    getCachedAccountScopeId: () => owner.accountScopeId,
    showPluginConfirm: async () => false,
    showPluginToast: (text, options) => log.push(['toast', text, options?.status]),
    sendBackgroundNative: async () => ({ ok: true }),
    PANEL_STATE_BASE_KEY: 'panel',
    PROJECT_EDITOR_RESERVED_IDS: new Set(),
    STATUS_BADGE_CLASS: { completed: 'badge-completed', pending: 'badge-pending' },
    ProjectSessionCleanup: { create: () => ({}) },
    SessionState: State,
    SessionPersistence: { loadTombstones: async () => ({}), getDeletedSessionIds: async () => [],
      isVisibleRecord: Sessions.isVisibleRecord },
    StorageKeys: { getProjectStorageKey: () => 'panel-state' },
    StorageDb: {
      getAllSessions: async () => structuredClone([...stored.values()]),
      getAllByIndex: async (_store, _index, projectId) =>
        structuredClone([...stored.values()].filter(record => record.projectId === projectId)),
      derivePrimaryStatusBadge: Db.derivePrimaryStatusBadge,
      buildSessionRecord: Db.buildSessionRecord,
      putRecord: async record => { log.push(['put', record.id]); stored.set(record.id, record); return record; }
    },
    StorageMigration: {
      loadPrefs: async (accountScopeId, projectId) => {
        log.push(['loadPrefs', accountScopeId, projectId]);
        return { activeSessionByProject: { [projectId]: 'previous', [PROJECT_A + '-other']: 'kept' } };
      },
      savePrefs: async (prefs, accountScopeId, projectId) => {
        log.push(['savePrefs', structuredClone(prefs), accountScopeId, projectId]);
        return prefs;
      }
    }
  });
  await view.renderRecentProjectsVariant();
  const drafts = panel.querySelector('[data-unstarted-conversations]');
  drafts.open = true;
  fire(drafts, 'toggle');
  const row = id => panel.querySelectorAll('[data-project-session-row]')
    .find(candidate => candidate.getAttribute('data-project-session-row') === id);
  return { panel, log, owner, row };
}

function savedSelections(log) {
  return log.filter(entry => entry[0] === 'savePrefs')
    .map(([, prefs, accountScopeId, projectId]) => [projectId, prefs.activeSessionByProject[projectId], accountScopeId]);
}

test('dashboard rename starts from the title each row shows', async () => {
  const { log, row } = await renderDashboard();
  for (const id of ['featured', 'auto-derived', 'auto-titled', 'manual']) {
    const sessionRow = row(id);
    const shown = byClass(sessionRow, 'recent-projects-session-title').textContent;
    assert.ok(shown, id);
    fire(sessionRow.querySelector('[data-session-rename-dash]'), 'click');
    const input = sessionRow.querySelector('input');
    assert.equal(input.value, shown, id);
    // Committing the untouched seed is a cancel: nothing is rewritten.
    fire(input, 'keydown', { key: 'Enter' });
    await settle();
    assert.equal(sessionRow.querySelector('input'), null, id);
  }
  assert.deepEqual(log.filter(entry => entry[0] === 'put'), []);

  // A draft with nothing to show yet keeps the panel's empty box rather than
  // seeding the placeholder title.
  const draft = row('empty-draft');
  assert.ok(byClass(draft, 'recent-projects-session-title').textContent);
  fire(draft.querySelector('[data-session-rename-dash]'), 'click');
  assert.equal(draft.querySelector('input').value, '');
  fire(draft.querySelector('input'), 'keydown', { key: 'Escape' });
});

test('dashboard rows are links: modified and middle clicks are left to the browser after recording the session', async () => {
  const { panel, log, owner, row } = await renderDashboard();
  const historyRow = row('auto-derived');
  const link = historyRow.querySelector('[data-session-link]');
  assert.equal(link.tagName, 'A');
  assert.equal(link.getAttribute('href'), ORIGIN + '/project/' + PROJECT_B);
  assert.equal(historyRow.getAttribute('role'), null);
  const resume = row('featured').querySelector('[data-session-resume]');
  assert.equal(resume.tagName, 'A');
  assert.equal(resume.getAttribute('href'), ORIGIN + '/project/' + PROJECT_A);
  const draftLink = row('empty-draft').querySelector('[data-session-link]');
  assert.equal(draftLink.getAttribute('href'), ORIGIN + '/project/' + PROJECT_B);

  const newTabGestures = {
    'Cmd-click': [['mousedown', { metaKey: true }], ['click', { metaKey: true }]],
    'Ctrl-click': [['mousedown', { ctrlKey: true }], ['click', { ctrlKey: true }]],
    'Shift-click': [['mousedown', { shiftKey: true }], ['click', { shiftKey: true }]],
    'middle click': [['mousedown', { button: 1 }], ['auxclick', { button: 1 }]],
    'Ctrl+Enter': [['click', { ctrlKey: true }]]
  };
  for (const [gesture, events] of Object.entries(newTabGestures)) {
    for (const [target, id, projectId] of [[link, 'auto-derived', PROJECT_B], [resume, 'featured', PROJECT_A]]) {
      log.length = 0;
      const [firstType, firstInit] = events[0];
      const first = fire(target, firstType, firstInit);
      // The write starts on the first event, before the browser opens the tab.
      assert.deepEqual(log[0], ['loadPrefs', ACCOUNT, projectId], gesture);
      const rest = events.slice(1).map(([type, init]) => fire(target, type, init));
      await settle();
      for (const event of [first, ...rest]) assert.equal(event.defaultPrevented, false, gesture);
      assert.deepEqual(savedSelections(log), [[projectId, id, ACCOUNT]], gesture);
      const saved = log.find(entry => entry[0] === 'savePrefs')[1].activeSessionByProject;
      assert.equal(saved[PROJECT_A + '-other'], 'kept', gesture);
      assert.equal(log.some(entry => entry[0] === 'assign'), false, gesture);
    }
  }

  // A right-button press is not a new-tab gesture and records nothing.
  log.length = 0;
  fire(link, 'mousedown', { button: 2 });
  await settle();
  assert.deepEqual(log, []);

  // Another account signed in since the render: never write its preferences.
  owner.accountScopeId = 'account-two';
  fire(link, 'mousedown', { button: 1 });
  fire(link, 'auxclick', { button: 1 });
  await settle();
  assert.deepEqual(log, []);
  owner.accountScopeId = ACCOUNT;
  assert.equal(panel.dataset.view, 'recent-projects');
});

test('a plain click, Enter or Space keeps opening the selected session in this tab', async () => {
  const { log, row } = await renderDashboard();
  const historyRow = row('auto-derived');
  const link = historyRow.querySelector('[data-session-link]');
  const href = ORIGIN + '/project/' + PROJECT_B;

  for (const [type, init] of [['click', {}], ['keydown', { key: ' ' }]]) {
    log.length = 0;
    const event = fire(link, type, { target: link, ...init });
    assert.equal(event.defaultPrevented, true, type);
    await settle();
    assert.deepEqual(log.map(entry => entry[0]), ['loadPrefs', 'savePrefs', 'assign'], type);
    assert.deepEqual(savedSelections(log), [[PROJECT_B, 'auto-derived', ACCOUNT]], type);
    assert.equal(log.at(-1)[1], href, type);
    assert.equal(historyRow.getAttribute('aria-busy'), null, type);
  }

  log.length = 0;
  fire(row('featured').querySelector('[data-session-resume]'), 'click');
  await settle();
  assert.deepEqual(savedSelections(log), [[PROJECT_A, 'featured', ACCOUNT]]);
  assert.equal(log.at(-1)[1], ORIGIN + '/project/' + PROJECT_A);

  // "Open project" is a link too; it opens the project without choosing a session.
  const openProject = historyRow.querySelector('[data-project-open]');
  assert.equal(openProject.tagName, 'A');
  assert.equal(openProject.getAttribute('href'), href);
  log.length = 0;
  const modified = fire(openProject, 'click', { metaKey: true });
  assert.equal(modified.defaultPrevented, false);
  const plain = fire(openProject, 'click');
  assert.equal(plain.defaultPrevented, true);
  await settle();
  assert.deepEqual(log, [['assign', href]]);
});

test('a history row link is inert while its title is being renamed', async () => {
  const { log, row } = await renderDashboard();
  const historyRow = row('auto-titled');
  const link = historyRow.querySelector('[data-session-link]');
  const href = link.getAttribute('href');
  fire(historyRow.querySelector('[data-session-rename-dash]'), 'click');
  const input = historyRow.querySelector('input');
  assert.equal(link.getAttribute('href'), null);
  for (const [type, init] of [['mousedown', { button: 1 }], ['click', {}], ['click', { metaKey: true }]]) {
    fire(link, type, { target: input, ...init });
  }
  await settle();
  assert.deepEqual(log, []);
  fire(input, 'keydown', { key: 'Escape' });
  assert.equal(link.getAttribute('href'), href);
});
