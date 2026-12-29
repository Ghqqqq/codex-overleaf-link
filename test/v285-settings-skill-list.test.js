'use strict';

// v2.8.5 SETTINGS E3/E6/E7: one localized skill table for Settings and the
// slash menu, per-catalog switches and counts, cached rows that survive a
// refresh or a failed refresh, search, and capped bulk toggles.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SkillCatalog = require('../extension/src/shared/skillCatalog');
const I18n = require('../extension/src/shared/i18n');
const LocalSkillsPanel = require('../extension/src/content/localSkillsPanel');

const ROOT = path.join(__dirname, '..');
const plain = value => JSON.parse(JSON.stringify(value));

class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = String(tagName).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.dataset = {};
    this.className = '';
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.title = '';
    this.placeholder = '';
    this._text = '';
    this._html = '';
    this._listeners = new Map();
    this.classList = {
      add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/), ...names].filter(Boolean))].join(' '); },
      remove: (...names) => { this.className = this.className.split(/\s+/).filter(n => n && !names.includes(n)).join(' '); },
      contains: name => this.className.split(/\s+/).includes(name)
    };
  }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  get innerHTML() { return this._html; }
  set innerHTML(value) { this._html = String(value ?? ''); this.children = []; }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      if (typeof node === 'string') { this._text += node; continue; }
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  addEventListener(type, listener) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(listener);
  }
  dispatch(type, extra = {}) {
    const event = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra };
    for (const listener of this._listeners.get(type) || []) listener(event);
  }
  matches(selector) {
    return selector.split(',').map(part => part.trim()).some(part => {
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      if (part.startsWith('#')) return this.id === part.slice(1);
      const attr = /^\[data-([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(part);
      if (attr) {
        const key = attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        return key in this.dataset && (attr[2] === undefined || this.dataset[key] === attr[2]);
      }
      return this.tagName.toLowerCase() === part.toLowerCase();
    });
  }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = node => node.children.forEach(child => { if (child.matches(selector)) found.push(child); walk(child); });
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

const doc = { createElement: tag => new FakeElement(tag) };

function el(tag, data = {}, className = '') {
  const node = new FakeElement(tag);
  node.className = className;
  for (const [key, value] of Object.entries(data)) node.setAttribute('data-' + key, value);
  return node;
}

// Mirrors the Manage skills screen markup in settingsPanel.js.
function createSkillsScreen() {
  const panel = el('div');
  panel.id = 'codex-overleaf-panel';
  const search = el('input', { 'skills-search': '' });
  const overleafCount = el('span', { 'skills-count': 'codex-overleaf' });
  const overleafToggle = el('input', { 'load-codex-overleaf-skills': '' });
  const overleafList = el('div', { 'local-skill-list': '' });
  const localCount = el('span', { 'skills-count': 'codex-local' });
  const localToggle = el('input', { 'load-codex-local-skills': '' });
  const enableAll = el('button', { 'skills-bulk': 'enable' });
  const disableAll = el('button', { 'skills-bulk': 'disable' });
  const localList = el('div', { 'codex-local-skill-list': '' });
  const overleafCatalog = el('div', { 'skills-catalog': 'codex-overleaf' });
  overleafCatalog.append(overleafCount, overleafToggle, overleafList);
  const localCatalog = el('div', { 'skills-catalog': 'codex-local' });
  localCatalog.append(localCount, localToggle, enableAll, disableAll, localList);
  panel.append(search, overleafCatalog, localCatalog);
  return { panel, search, overleafCount, overleafToggle, overleafList, localCount, localToggle, enableAll, disableAll, localList };
}

const OFFICIAL = [
  { id: 'annotated-rewrite', title: 'annotated-rewrite', description: 'raw skill description', removable: false },
  { id: 'parallel-subagents', title: 'parallel-subagents', removable: false },
  { id: 'reviewer-response', title: 'reviewer-response', removable: false }
];

function localeDeps(locale) {
  return {
    tr: (key, vars) => I18n.t(locale, key, vars),
    tx: (english, chinese) => (locale === 'zh' ? chinese : english)
  };
}

function createPanel({ locale = 'en', state = { codexOverleafSkills: OFFICIAL }, localSkills = [], ...overrides } = {}) {
  const screen = createSkillsScreen();
  let currentState = state;
  let currentLocalSkills = localSkills;
  const localMap = {};
  const calls = { bulk: [], native: [] };
  const controller = LocalSkillsPanel.createLocalSkillsPanelController({
    document: doc,
    getPanel: () => screen.panel,
    getState: () => currentState,
    setState: next => { currentState = next; },
    getCodexLocalSkills: () => currentLocalSkills,
    isCodexLocalSkillEnabled: (id, skill) => (Object.hasOwn(localMap, id) ? localMap[id] : skill?.enabled !== false),
    setCodexLocalSkillEnabled: (changes, enabled) => {
      calls.bulk.push(typeof changes === 'string' ? { [changes]: enabled } : { ...changes });
      Object.assign(localMap, typeof changes === 'string' ? { [changes]: enabled } : changes);
      return { changed: Object.keys(changes).length, skipped: 0 };
    },
    getSkillLoadingSettings: () => ({ loadCodexOverleafSkills: true, loadCodexLocalSkills: true }),
    ...localeDeps(locale),
    ...overrides
  });
  return {
    ...screen,
    controller,
    calls,
    getState: () => currentState,
    setLocalSkills: next => { currentLocalSkills = next; }
  };
}

const rowsOf = list => list.children.filter(child => child.dataset.skillId);
const titleOf = row => row.querySelector('.codex-local-skill-name').textContent;
const descriptionOf = row => row.querySelector('.codex-local-skill-description').textContent;
const flush = () => new Promise(resolve => setImmediate(resolve));

// Runs the real getSlashCommands from contentRuntime.js against stub state.
function runSlashCommands({ locale, skills, enabledMap = {} }) {
  const source = fs.readFileSync(path.join(ROOT, 'extension/src/content/contentRuntime.js'), 'utf8');
  const start = source.indexOf('  function getSlashCommands() {');
  const end = source.indexOf('\n  }\n', start);
  assert.ok(start > 0 && end > start, 'getSlashCommands not found');
  const sandbox = {
    state: { providerId: 'builtin' },
    slashCodexOverleafSkills: skills,
    Modules: { SkillCatalog },
    isAntigravityProvider: id => id === 'antigravity',
    getSkillLoadingSettings: () => ({ loadCodexOverleafSkills: true, loadCodexLocalSkills: true }),
    isSafeSkillId: id => /^[a-z0-9][a-z0-9._-]*$/i.test(id),
    isCodexOverleafSkillEnabled: id => SkillCatalog.isSkillEnabled(enabledMap, id),
    getCodexLocalSkillsCatalog: () => [],
    isCodexLocalSkillEnabled: () => true,
    ...localeDeps(locale)
  };
  return plain(vm.runInNewContext(source.slice(start, end + 4) + '\ngetSlashCommands();', sandbox));
}

test('the shared table names and describes every bundled skill in English and Chinese', () => {
  const expected = {
    'annotated-rewrite': ['Annotated rewrite', '批注式改写'],
    'parallel-subagents': ['Parallel subagents', '并行子代理'],
    'reviewer-response': ['Reviewer response', '审稿回复']
  };
  assert.deepEqual([...SkillCatalog.OFFICIAL_SKILL_IDS].sort(), Object.keys(expected).sort());
  for (const [id, [en, zh]] of Object.entries(expected)) {
    assert.equal(SkillCatalog.localizeSkill({ id }, 'en').title, en);
    assert.equal(SkillCatalog.localizeSkill({ id }, 'zh').title, zh);
    assert.ok(SkillCatalog.localizeSkill({ id }, 'en').description);
    assert.ok(SkillCatalog.localizeSkill({ id }, 'zh').description);
    assert.notEqual(SkillCatalog.localizeSkill({ id }, 'zh').description, SkillCatalog.localizeSkill({ id }, 'en').description);
  }
  // Annotated Rewrite explains the comment blocks and how to switch it.
  for (const locale of ['en', 'zh']) {
    const copy = SkillCatalog.localizeSkill({ id: 'annotated-rewrite' }, locale);
    assert.match(copy.description, /% \[original\]/);
    assert.match(copy.note, locale === 'zh' ? /默认关闭/ : /Off by default/);
  }
  // Skills outside the table keep their own metadata.
  assert.deepEqual(plain(SkillCatalog.localizeSkill({ id: 'x', title: '  My   skill ', description: 'Does x' }, 'zh')),
    { id: 'x', official: false, title: 'My skill', description: 'Does x', note: '' });
});

for (const locale of ['en', 'zh']) {
  test(`Settings rows and the slash menu read the same localized table (${locale})`, () => {
    const harness = createPanel({ locale });
    harness.controller.renderLocalSkillList();
    const rows = rowsOf(harness.overleafList);
    assert.equal(rows.length, 3);
    const enabledMap = { 'annotated-rewrite': true };
    const slash = runSlashCommands({ locale, skills: OFFICIAL, enabledMap })
      .filter(command => command.kind === 'codex-overleaf-skill');
    assert.equal(slash.length, 3);
    for (const row of rows) {
      const id = row.dataset.skillId;
      const copy = SkillCatalog.localizeSkill({ id }, locale);
      assert.equal(titleOf(row), copy.title);
      assert.equal(descriptionOf(row), copy.description);
      const command = slash.find(item => item.skillId === id);
      assert.equal(command.title, titleOf(row), `slash title for ${id}`);
      assert.equal(command.subtitle, copy.description, `slash subtitle for ${id}`);
    }
    // The note on Annotated Rewrite says how to switch it.
    const note = rows.find(row => row.dataset.skillId === 'annotated-rewrite').querySelector('[data-skill-note]');
    assert.equal(note.textContent, SkillCatalog.localizeSkill({ id: 'annotated-rewrite' }, locale).note);
  });
}

test('the slash menu hides Annotated Rewrite until it is turned on, like Settings', () => {
  const ids = runSlashCommands({ locale: 'en', skills: OFFICIAL })
    .filter(command => command.kind === 'codex-overleaf-skill').map(command => command.skillId);
  assert.deepEqual(ids, ['parallel-subagents', 'reviewer-response']);
  const source = fs.readFileSync(path.join(ROOT, 'extension/src/content/contentRuntime.js'), 'utf8');
  const body = source.slice(source.indexOf('  function getSlashCommands() {'), source.indexOf('async function refreshCodexOverleafSkillsForSlashMenu'));
  assert.doesNotMatch(body, /Reviewer response/);
});

test('Settings rows follow the default: Annotated Rewrite off, others on, catalog count "2 of 3 enabled"', () => {
  const harness = createPanel({ isCodexOverleafSkillEnabled: id => SkillCatalog.isSkillEnabled({}, id) });
  harness.controller.renderLocalSkillList();
  const toggles = Object.fromEntries(rowsOf(harness.overleafList).map(row => [row.dataset.skillId, row.querySelector('input').checked]));
  assert.deepEqual(toggles, { 'annotated-rewrite': false, 'parallel-subagents': true, 'reviewer-response': true });
  assert.equal(harness.overleafCount.textContent, I18n.t('en', 'skillsCatalogCount', { enabled: 2, total: 3 }));
  assert.equal(harness.overleafCount.hidden, false);
  // The controller's own default (no dependency injected) uses the same table.
  const bare = createPanel({});
  bare.controller.renderLocalSkillList();
  assert.equal(rowsOf(bare.overleafList).find(row => row.dataset.skillId === 'annotated-rewrite').querySelector('input').checked, false);
});

test('each catalog switch and count lives in its own section; the local count reads "N of M enabled"', () => {
  const harness = createPanel({ localSkills: [{ id: 'a', title: 'Alpha' }, { id: 'b', title: 'Beta', enabled: false }] });
  harness.controller.renderLocalSkillList();
  assert.equal(harness.localCount.textContent, I18n.t('en', 'skillsCatalogCount', { enabled: 1, total: 2 }));
  assert.equal(harness.overleafToggle.closest('[data-skills-catalog]').dataset.skillsCatalog, 'codex-overleaf');
  assert.equal(harness.localToggle.closest('[data-skills-catalog]').dataset.skillsCatalog, 'codex-local');

  const markup = fs.readFileSync(path.join(ROOT, 'extension/src/content/settingsPanel.js'), 'utf8');
  const overleafSection = markup.slice(markup.indexOf('data-skills-catalog="codex-overleaf"'), markup.indexOf('data-skills-catalog="codex-local"'));
  const localSection = markup.slice(markup.indexOf('data-skills-catalog="codex-local"'), markup.indexOf('</section>', markup.indexOf('data-skills-catalog="codex-local"')));
  assert.match(overleafSection, /data-load-codex-overleaf-skills/);
  assert.match(overleafSection, /data-skills-count="codex-overleaf"/);
  assert.match(localSection, /data-load-codex-local-skills/);
  assert.match(localSection, /data-skills-count="codex-local"/);
  // Only one switch per catalog exists in the markup; the Skills card holds none.
  assert.equal(markup.match(/<input[^>]*data-load-codex-local-skills/g).length, 1);
  assert.equal(markup.match(/<input[^>]*data-load-codex-overleaf-skills/g).length, 1);
  const card = markup.slice(markup.indexOf('data-skills-antigravity-note'), markup.indexOf('data-skills-entry>'));
  assert.doesNotMatch(card, /data-load-codex-(local|overleaf)-skills/);
  // Names are consistent: the switch labels match the catalog titles.
  for (const locale of ['en', 'zh']) {
    assert.match(I18n.t(locale, 'loadCodexOverleafSkills'), locale === 'zh' ? /Codex Overleaf 技能/ : /Codex Overleaf skills/);
    assert.match(I18n.t(locale, 'loadCodexLocalSkills'), locale === 'zh' ? /Codex 本地技能/ : /local Codex skills/);
    assert.doesNotMatch(I18n.t(locale, 'codexOverleafSkillsTitle'), /专属/);
  }
});

test('the parent Skills card counts enabled skills with the shared default', () => {
  const filename = path.join(ROOT, 'extension/src/content/projectSettingsCoordinator.js');
  const windowObj = {};
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { window: windowObj }, { filename });
  let summary = '';
  const coordinator = windowObj.CodexOverleafProjectSettingsCoordinator.create({
    window: { CodexOverleafSkillCatalog: SkillCatalog },
    getState: () => ({ codexOverleafSkills: OFFICIAL, codexOverleafSkillEnabled: {}, codexLocalSkillEnabled: {} }),
    getCodexLocalSkills: () => [{ id: 'a' }, { id: 'b', enabled: false }],
    getSettingsPanelInstance: () => ({}),
    SettingsPanel: { setSkillsSummary: (_instance, text) => { summary = text; } },
    tr: (key, vars) => I18n.t('en', key, vars)
  });
  coordinator.updateSkillsEntrySummary();
  assert.equal(summary, I18n.t('en', 'codexOverleafSkillsSummaryCount', { count: 3 }));
});

test('refresh keeps cached rows on screen and never blanks the list to "Loading skills"', async () => {
  let rejectList;
  const harness = createPanel({
    localSkills: [{ id: 'cached-local', title: 'Cached local' }],
    sendBackgroundNative: () => new Promise((_resolve, reject) => { rejectList = reject; }),
    refreshCodexLocalSkills: () => new Promise(() => {})
  });
  harness.controller.renderLocalSkillList();
  const refreshing = harness.controller.refreshLocalSkills();
  assert.equal(rowsOf(harness.overleafList).length, 3, 'cached Codex Overleaf rows stay during refresh');
  assert.equal(rowsOf(harness.localList).length, 1, 'cached local rows stay during refresh');
  const loading = I18n.t('en', 'codexOverleafSkillsLoading');
  assert.ok(!harness.overleafList.textContent.includes(loading));
  assert.ok(!harness.localList.textContent.includes(loading));

  rejectList(new Error('native unavailable'));
  await assert.rejects(refreshing, /native unavailable/);
  assert.equal(rowsOf(harness.overleafList).length, 3, 'cached rows stay after a failed refresh');
  const error = harness.overleafList.querySelector('[data-skills-list-error]');
  assert.ok(error, 'inline error shown');
  assert.equal(error.dataset.tone, 'failed');
  assert.equal(error.textContent, I18n.t('en', 'codexOverleafSkillsRefreshFailed'));
});

test('with nothing cached, the list shows loading and then a load error', async () => {
  let rejectList;
  const harness = createPanel({
    state: {},
    sendBackgroundNative: () => new Promise((_resolve, reject) => { rejectList = reject; })
  });
  const refreshing = harness.controller.refreshLocalSkills();
  assert.equal(harness.overleafList.textContent, I18n.t('en', 'codexOverleafSkillsLoading'));
  rejectList(new Error('down'));
  await assert.rejects(refreshing);
  assert.equal(harness.overleafList.querySelector('[data-skills-list-error]').textContent, I18n.t('en', 'codexOverleafSkillsLoadFailed'));
});

test('the Codex Overleaf list renders without waiting for local discovery', async () => {
  const harness = createPanel({
    state: {},
    localSkills: null,
    sendBackgroundNative: async () => ({ ok: true, result: { skills: OFFICIAL } }),
    refreshCodexLocalSkills: () => new Promise(() => {}) // local discovery never finishes
  });
  harness.controller.refreshLocalSkills();
  await flush();
  assert.equal(rowsOf(harness.overleafList).length, 3);
  assert.deepEqual(plain(harness.getState().codexOverleafSkills.map(skill => skill.id)), OFFICIAL.map(skill => skill.id));
  assert.equal(harness.localList.textContent, I18n.t('en', 'codexOverleafSkillsLoading'));
});

test('a failed local refresh keeps cached local rows and shows an inline error', async () => {
  const harness = createPanel({
    localSkills: [{ id: 'cached-local', title: 'Cached local' }],
    sendBackgroundNative: async () => ({ ok: true, result: { skills: OFFICIAL } }),
    refreshCodexLocalSkills: async () => { throw new Error('local discovery failed'); }
  });
  await assert.rejects(harness.controller.refreshLocalSkills(), /local discovery failed/);
  assert.equal(rowsOf(harness.localList).length, 1);
  assert.equal(harness.localList.querySelector('[data-skills-list-error]').textContent, I18n.t('en', 'codexLocalSkillsRefreshFailed'));
  assert.equal(rowsOf(harness.overleafList).length, 3);
  assert.equal(harness.overleafList.querySelector('[data-skills-list-error]'), null);
});

test('search filters both lists by the shown name, id or description, in either language', () => {
  const harness = createPanel({
    locale: 'zh',
    localSkills: [{ id: 'bib-check', title: 'Bibliography check', description: 'Checks citations' }, { id: 'figs', title: 'Figures' }]
  });
  harness.controller.renderLocalSkillList();
  const visible = list => rowsOf(list).filter(row => !row.hidden).map(row => row.dataset.skillId);

  harness.search.value = '审稿';
  harness.search.dispatch('input');
  assert.deepEqual(visible(harness.overleafList), ['reviewer-response']);
  assert.deepEqual(visible(harness.localList), []);
  assert.equal(harness.localList.querySelector('[data-skills-no-match]').textContent, I18n.t('zh', 'skillsSearchNoResults'));

  harness.search.value = 'CITATIONS';
  harness.search.dispatch('input');
  assert.deepEqual(visible(harness.localList), ['bib-check']);
  assert.deepEqual(visible(harness.overleafList), []);
  assert.equal(harness.localList.querySelector('[data-skills-no-match]'), null);

  harness.search.value = '';
  harness.search.dispatch('input');
  assert.equal(visible(harness.overleafList).length, 3);
  assert.equal(visible(harness.localList).length, 2);
  assert.equal(harness.search.placeholder, I18n.t('zh', 'skillsSearchPlaceholder'));
});

test('bulk enable/disable sends one change map for the matching local skills', () => {
  const localSkills = [
    { id: 'bib-check', title: 'Bibliography check' },
    { id: 'bib-format', title: 'Bibliography format' },
    { id: 'figs', title: 'Figures' },
    { id: 'off-one', title: 'Already off', enabled: false }
  ];
  const harness = createPanel({ localSkills });
  harness.controller.renderLocalSkillList();
  assert.equal(harness.disableAll.textContent, I18n.t('en', 'skillsBulkDisable'));
  assert.equal(harness.disableAll.disabled, false);

  harness.search.value = 'bibliography';
  harness.search.dispatch('input');
  assert.equal(harness.disableAll.textContent, I18n.t('en', 'skillsBulkDisableMatches'));
  harness.disableAll.dispatch('click');
  assert.deepEqual(harness.calls.bulk.at(-1), { 'bib-check': false, 'bib-format': false });

  harness.search.value = '';
  harness.search.dispatch('input');
  harness.enableAll.dispatch('click');
  assert.deepEqual(harness.calls.bulk.at(-1), { 'bib-check': true, 'bib-format': true, 'off-one': true });
  assert.equal(harness.calls.bulk.length, 2);
});

test('bulk controls are inert when the local catalog is off or Antigravity is active', () => {
  const localSkills = [{ id: 'a', title: 'A' }];
  const off = createPanel({ localSkills, getSkillLoadingSettings: () => ({ loadCodexOverleafSkills: true, loadCodexLocalSkills: false }) });
  off.controller.renderLocalSkillList();
  assert.equal(off.disableAll.disabled, true);
  assert.equal(off.controller.bulkSetLocalSkills(false), null);
  assert.equal(off.localCount.textContent, I18n.t('en', 'codexOverleafSkillsSummaryOff'));

  const agy = createPanel({ localSkills, isAntigravityActive: () => true });
  agy.controller.renderLocalSkillList();
  assert.equal(agy.disableAll.disabled, true);
  assert.equal(agy.localToggle.disabled, true);
  assert.equal(agy.overleafToggle.disabled, true);
  assert.equal(agy.controller.bulkSetLocalSkills(false), null);
});

test('every new Settings string has English and Chinese copy', () => {
  const keys = [
    'codexLocalSkillsRefreshFailed', 'codexOverleafSkillsLoadFailed', 'codexOverleafSkillsRefreshFailed',
    'codexOverleafSkillsCatalogHelp', 'skillsCardHelp', 'skillsSearchPlaceholder', 'skillsSearchNoResults',
    'skillsCatalogCount', 'skillsBulkEnable', 'skillsBulkDisable', 'skillsBulkEnableMatches', 'skillsBulkDisableMatches',
    'skillsPreferenceLimit', 'settingsPageScopeProviders', 'settingsPageScopeProvidersNoProject'
  ];
  for (const key of keys) {
    assert.ok(I18n.MESSAGES.en[key], 'en ' + key);
    assert.ok(I18n.MESSAGES.zh[key], 'zh ' + key);
    assert.notEqual(I18n.MESSAGES.en[key], I18n.MESSAGES.zh[key], key);
  }
});
