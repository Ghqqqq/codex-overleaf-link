'use strict';

// v2.8.5 SETTINGS E2/E7: Annotated Rewrite is off unless explicitly turned on,
// and skill preference writes never exceed the global store's per-map cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SkillCatalog = require('../extension/src/shared/skillCatalog');
const GlobalPreferences = require('../extension/src/shared/globalPreferences');
const I18n = require('../extension/src/shared/i18n');

// Values created inside the vm context have their own prototypes.
const plain = value => JSON.parse(JSON.stringify(value));

function loadProjectSettingsCoordinator() {
  const filename = path.join(__dirname, '..', 'extension/src/content/projectSettingsCoordinator.js');
  const windowObj = { CodexOverleafSkillCatalog: SkillCatalog };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { window: windowObj, console }, { filename });
  return windowObj.CodexOverleafProjectSettingsCoordinator;
}

function createCoordinator({ state: initialState = {}, localSkills = [], updateGlobalPreferences } = {}) {
  let state = { ...initialState };
  const statuses = [];
  const patches = [];
  let renders = 0;
  const Coordinator = loadProjectSettingsCoordinator();
  const coordinator = Coordinator.create({
    window: { CodexOverleafSkillCatalog: SkillCatalog, location: { pathname: '/project/p1' } },
    getState: () => state,
    setState: next => { state = next; },
    saveStateSoon: () => {},
    tr: (key, vars) => I18n.t('en', key, vars),
    tx: english => english,
    getLocalSkillsPanel: () => ({ renderLocalSkillList: () => { renders += 1; }, refreshLocalSkills: async () => {} }),
    getSettingsPanelInstance: () => null,
    SettingsPanel: { setStatus: (_instance, text, status) => statuses.push({ text, status }) },
    getCodexLocalSkills: () => localSkills,
    updateGlobalPreferences: updateGlobalPreferences || (patch => { patches.push(patch); return Promise.resolve(); })
  });
  return { coordinator, getState: () => state, setState: next => { state = next; }, statuses, patches, renders: () => renders };
}

test('Annotated Rewrite is off without a stored choice; other bundled skills stay on', () => {
  assert.equal(SkillCatalog.isEnabledByDefault('annotated-rewrite'), false);
  assert.equal(SkillCatalog.isEnabledByDefault('reviewer-response'), true);
  assert.equal(SkillCatalog.isEnabledByDefault('parallel-subagents'), true);
  assert.equal(SkillCatalog.isEnabledByDefault('some-installed-skill'), true);

  const { coordinator } = createCoordinator({ state: { codexOverleafSkillEnabled: {} } });
  assert.equal(coordinator.isCodexOverleafSkillEnabled('annotated-rewrite'), false);
  assert.equal(coordinator.isCodexOverleafSkillEnabled('reviewer-response'), true);
  assert.equal(coordinator.isCodexOverleafSkillEnabled('parallel-subagents'), true);
  assert.equal(coordinator.isCodexOverleafSkillEnabled('some-installed-skill'), true);
});

test('an explicit stored true keeps Annotated Rewrite on, and explicit false still turns others off', () => {
  const { coordinator } = createCoordinator({
    state: { codexOverleafSkillEnabled: { 'annotated-rewrite': true, 'reviewer-response': false } }
  });
  assert.equal(coordinator.isCodexOverleafSkillEnabled('annotated-rewrite'), true);
  assert.equal(coordinator.isCodexOverleafSkillEnabled('reviewer-response'), false);
  assert.equal(coordinator.isCodexOverleafSkillEnabled('parallel-subagents'), true);
  // A non-boolean value is not an explicit choice.
  assert.equal(SkillCatalog.isSkillEnabled({ 'annotated-rewrite': 'yes' }, 'annotated-rewrite'), false);
});

test('turning Annotated Rewrite on stores an explicit true; turning it back off stores false', () => {
  const harness = createCoordinator({ state: { codexOverleafSkillEnabled: {} } });
  harness.coordinator.setCodexOverleafSkillEnabled('annotated-rewrite', true);
  assert.deepEqual(plain(harness.getState().codexOverleafSkillEnabled), { 'annotated-rewrite': true });
  assert.deepEqual(plain(harness.patches.at(-1)), { codexOverleafSkillEnabled: { 'annotated-rewrite': true } });
  assert.equal(harness.coordinator.isCodexOverleafSkillEnabled('annotated-rewrite'), true);

  harness.coordinator.setCodexOverleafSkillEnabled('annotated-rewrite', false);
  assert.deepEqual(plain(harness.getState().codexOverleafSkillEnabled), { 'annotated-rewrite': false });
  assert.deepEqual(plain(harness.patches.at(-1)), { codexOverleafSkillEnabled: { 'annotated-rewrite': false } });
  assert.equal(harness.coordinator.isCodexOverleafSkillEnabled('annotated-rewrite'), false);

  // Turning another bundled skill off still stores its explicit choice.
  harness.coordinator.setCodexOverleafSkillEnabled('reviewer-response', false);
  assert.equal(harness.getState().codexOverleafSkillEnabled['reviewer-response'], false);
  assert.equal(harness.coordinator.isCodexOverleafSkillEnabled('reviewer-response'), false);
});

test('run submission uses the same default as Settings (contentRuntime filter reads the catalog)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'extension/src/content/contentRuntime.js'), 'utf8');
  assert.match(source, /\.filter\(id => id && Modules\.SkillCatalog\.isSkillEnabled\(submittedSkillEnabled, id\)\)/);
  assert.doesNotMatch(source, /submittedSkillEnabled\[id\] !== false/);
});

test('the catalog cap matches the global preference store cap', () => {
  const full = Object.fromEntries(Array.from({ length: SkillCatalog.MAX_SKILL_PREFERENCES }, (_, i) => ['s' + i, false]));
  assert.doesNotThrow(() => GlobalPreferences.normalizeSkillEnabledMap(full));
  assert.throws(() => GlobalPreferences.normalizeSkillEnabledMap({ ...full, extra: false }), /Too many skill preferences/);
});

test('planSkillPreferencePatch updates existing entries, skips defaults, and never grows past the cap', () => {
  const current = Object.fromEntries(Array.from({ length: 198 }, (_, i) => ['kept-' + i, false]));
  const changes = { 'kept-0': true, 'kept-1': false, 'new-a': false, 'new-b': false, 'new-c': false, 'new-d': true };
  const { patch, skipped } = SkillCatalog.planSkillPreferencePatch(current, changes);
  // kept-0 changed; kept-1 unchanged; new-d equals the default (on) so needs no entry.
  assert.deepEqual(patch, { 'kept-0': true, 'new-a': false, 'new-b': false });
  assert.deepEqual(skipped, ['new-c']);
  assert.equal(Object.keys({ ...current, ...patch }).length, 200);
  assert.doesNotThrow(() => GlobalPreferences.applyPatch({ codexLocalSkillEnabled: current }, { codexLocalSkillEnabled: patch }));
});

test('bulk local-skill changes write one capped patch that the real global store accepts', async () => {
  const stored = Object.fromEntries(Array.from({ length: 195 }, (_, i) => ['old-' + i, false]));
  const localSkills = Array.from({ length: 20 }, (_, i) => ({ id: 'local-' + i, enabled: true }));
  const storage = {
    data: {
      [GlobalPreferences.STORAGE_KEY]: {
        schemaVersion: 1,
        revision: 1,
        values: {
          theme: 'dark', locale: 'en', preloadProjectContext: true, loadCodexLocalSkills: true,
          loadCodexOverleafSkills: true, codexOverleafSkillEnabled: {}, codexLocalSkillEnabled: stored
        }
      }
    },
    async get() { return { ...this.data }; },
    async set(values) { Object.assign(this.data, values); }
  };
  const store = GlobalPreferences.createStore(storage);
  const pending = [];
  const harness = createCoordinator({
    state: { codexLocalSkillEnabled: { ...stored } },
    localSkills,
    updateGlobalPreferences: patch => { const write = store.patch(patch); pending.push(write); return write; }
  });

  const changes = Object.fromEntries(localSkills.map(skill => [skill.id, false]));
  const result = harness.coordinator.setCodexLocalSkillEnabled(changes);
  assert.deepEqual(plain(result), { changed: 5, skipped: 15 });
  await Promise.all(pending);
  const snapshot = await store.read();
  assert.equal(Object.keys(snapshot.values.codexLocalSkillEnabled).length, 200);
  assert.equal(harness.statuses.at(-1).status, 'failed');
  assert.equal(harness.statuses.at(-1).text,
    I18n.t('en', 'skillsPreferenceLimit', { count: 15, max: 200 }));

  // The global preference listener mirrors the stored map into panel state.
  harness.setState({ ...harness.getState(), codexLocalSkillEnabled: { ...snapshot.values.codexLocalSkillEnabled } });
  // Enabling them again only rewrites the entries that exist; nothing new is added.
  const again = harness.coordinator.setCodexLocalSkillEnabled(Object.fromEntries(localSkills.map(skill => [skill.id, true])));
  assert.deepEqual(plain(again), { changed: 5, skipped: 0 });
});

test('a single local toggle still works and returns its result', () => {
  const harness = createCoordinator({ state: { codexLocalSkillEnabled: {} }, localSkills: [{ id: 'one', enabled: true }] });
  const result = harness.coordinator.setCodexLocalSkillEnabled('one', false);
  assert.deepEqual(plain(result), { changed: 1, skipped: 0 });
  assert.deepEqual(plain(harness.patches.at(-1)), { codexLocalSkillEnabled: { one: false } });
});
