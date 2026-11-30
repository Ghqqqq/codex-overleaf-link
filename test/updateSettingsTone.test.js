'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

function element() {
  return { dataset: {}, hidden: false, textContent: '', disabled: false,
    setAttribute() {}, addEventListener() {}, remove() {}, replaceChildren() {}, append() {}, querySelector: () => null };
}

test('update settings notes carry a tone, and only failures use it to look like errors', async () => {
  const listeners = [];
  const status = element(), summary = element(), button = element();
  const panel = { prepend() {}, querySelector: selector => ({
    '[data-update-settings-summary]': summary,
    '[data-update-settings-state]': status,
    '[data-check-updates]': button
  })[selector] || null };
  const previous = { document: globalThis.document, chrome: globalThis.chrome };
  globalThis.document = { createElement: element, documentElement: { lang: 'en' }, activeElement: null };
  globalThis.chrome = { runtime: {
    getManifest: () => ({ version: '2.7.5' }),
    onMessage: { addListener: listener => listeners.push(listener) },
    sendMessage: async () => ({ ok: false })
  } };
  try {
    // The projection publishes a browser global rather than module.exports.
    const projectionPath = require.resolve('../extension/src/shared/managedUpdateProjection');
    require(projectionPath);
    require.cache[projectionPath].exports = globalThis.CodexOverleafManagedUpdateProjection;
    const UpdateNotice = require('../extension/src/content/updateNotice');
    UpdateNotice.mount(panel, { getLocale: () => 'en' });
    const show = state => {
      for (const listener of listeners) listener({ type: 'codex-overleaf/consent-update-state',
        view: { showPanel: false, state: { currentVersion: '2.7.5', latestVersion: '2.7.6', ...state } } });
      return { tone: status.dataset.tone, text: status.textContent, hidden: status.hidden };
    };
    const latest = show({ state: 'idle', latestVersion: '2.7.5', lastCheckedAt: Date.now() });
    assert.match(latest.text, /latest stable version/);
    assert.equal(latest.tone, 'neutral');
    assert.equal(show({ state: 'committed' }).tone, 'neutral');
    assert.equal(show({ state: 'checking' }).tone, 'info');
    assert.equal(show({ state: 'update_available' }).tone, 'info');
    assert.equal(show({ state: 'idle', code: 'update_skipped_after_rollback' }).tone, 'info');
    assert.equal(show({ state: 'idle', code: 'update_cooldown', cooldownUntil: Date.now() + 60000 }).tone, 'warn');
    assert.equal(show({ state: 'manual_install_required' }).tone, 'warn');
    assert.equal(show({ state: 'reload_required' }).tone, 'warn');
    assert.equal(show({ state: 'failed', code: 'update_failed' }).tone, 'fail');
    assert.equal(show({ state: 'rolled_back' }).tone, 'fail');
  } finally {
    globalThis.document = previous.document;
    globalThis.chrome = previous.chrome;
  }
});

test('the update-settings note uses the fail colour only for the fail tone', () => {
  const css = fs.readFileSync(path.join(__dirname, '../extension/styles/panel.css'), 'utf8');
  const rules = css.split('\n').filter(line => line.includes('[data-update-settings] .codex-set-note'));
  const failColoured = rules.filter(line => /color:\s*var\(--tl-fail\)/.test(line));
  assert.equal(failColoured.length, 1);
  assert.match(failColoured[0], /\[data-tone="fail"\]/);
});
