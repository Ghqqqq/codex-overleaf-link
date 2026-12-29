'use strict';
// v2.8.5 fix-e S7: a disposed Match Overleaf watcher never overrides a newly
// selected theme. The 2 s poll used to clear the settle timeout's handle
// without cancelling it, so dispose could not cancel the pending check.
const test = require('node:test');
const assert = require('node:assert/strict');
const Theme = require('../extension/src/content/themeController');

const DARK = 'rgb(30, 32, 36)', LIGHT = 'rgb(250, 250, 250)';

// A page whose body background the test sets; timers are Node's mocked ones.
function overleafPage() {
  const backgrounds = new Map();
  const observers = [];
  const view = {
    setTimeout: (...args) => setTimeout(...args), clearTimeout: id => clearTimeout(id),
    setInterval: (...args) => setInterval(...args), clearInterval: id => clearInterval(id),
    getComputedStyle: node => ({ backgroundColor: backgrounds.get(node) || 'rgba(0, 0, 0, 0)' }),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.live = false; observers.push(this); }
      observe() { this.live = true; }
      disconnect() { this.live = false; }
    }
  };
  const element = () => ({ nodeType: 1 });
  const doc = { hidden: false, defaultView: view, documentElement: element(), body: element(), querySelectorAll: () => [] };
  const attributes = {};
  const panel = { ownerDocument: doc, setAttribute: (name, value) => { attributes[name] = String(value); }, getAttribute: name => attributes[name] ?? null };
  return {
    panel,
    theme: () => attributes['data-theme'],
    // Overleaf switches its look: the page attribute change reaches the observer.
    overleaf(color) {
      backgrounds.set(doc.body, color);
      for (const observer of observers) if (observer.live) observer.callback([]);
    },
    liveObservers: () => observers.filter(observer => observer.live).length
  };
}

test('selecting Dark while a Match Overleaf check is pending keeps Dark', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const page = overleafPage();
  page.overleaf(DARK);
  // The user's preference is Match Overleaf (projectSettingsCoordinator.applyPanelTheme).
  assert.equal(Theme.applyTheme('overleaf', page.panel), 'dark');
  let dispose = Theme.watchAuto('overleaf', page.panel);

  t.mock.timers.tick(1900);
  page.overleaf(LIGHT); // schedules the settle check for 2050 ms
  t.mock.timers.tick(100); // the 2000 ms poll applies Light first
  assert.equal(page.theme(), 'light');

  t.mock.timers.tick(20); // 2020 ms: the user selects Dark
  dispose();
  Theme.applyTheme('dark', page.panel);
  dispose = Theme.watchAuto('dark', page.panel);
  assert.equal(page.theme(), 'dark');
  assert.equal(page.liveObservers(), 0);

  t.mock.timers.tick(30); // 2050 ms: the old settle check is due
  assert.equal(page.theme(), 'dark', 'the disposed watcher must not restore Light');
  t.mock.timers.tick(10000);
  assert.equal(page.theme(), 'dark');
  dispose();
});

test('a live watcher still follows Overleaf through the settle check and the poll', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const page = overleafPage();
  page.overleaf(DARK);
  Theme.applyTheme('overleaf', page.panel);
  const changes = [];
  const dispose = Theme.watchAuto('overleaf', page.panel, resolved => changes.push(resolved));
  page.overleaf(LIGHT);
  t.mock.timers.tick(149);
  assert.equal(page.theme(), 'dark', 'the page settles first');
  t.mock.timers.tick(1);
  assert.equal(page.theme(), 'light');
  // A mutation right before a poll: the poll applies it, the settle check finds nothing to do.
  t.mock.timers.tick(1700);
  page.overleaf(DARK);
  t.mock.timers.tick(150);
  assert.equal(page.theme(), 'dark');
  t.mock.timers.tick(150);
  assert.deepEqual(changes, ['light', 'dark']);
  // The settle timer is free again for the next page change.
  page.overleaf(LIGHT);
  t.mock.timers.tick(150);
  assert.equal(page.theme(), 'light');
  dispose();
  page.overleaf(DARK);
  t.mock.timers.tick(5000);
  assert.equal(page.theme(), 'light', 'nothing runs after dispose');
});
