'use strict';
// v2.8.5 fix-h, E21 (part): the session-delete and queued-message remove
// controls have 24 px targets without moving their glyphs, and the per-file
// Undo picker is announced like the generic confirmation dialog.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDom, loadWindowModule } = require('./_helpers/v285SessionDom');

const css = fs.readFileSync(path.join(__dirname, '../extension/styles/panel.css'), 'utf8');
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp('^' + escaped + '\\s*\\{([^}]*)\\}', 'm').exec(css);
  assert.ok(match, 'missing rule ' + selector);
  return Object.fromEntries(match[1].split(';').map(part => part.split(':').map(value => value?.trim()))
    .filter(([name, value]) => name && value));
}
const px = value => Number(/^(-?\d+(?:\.\d+)?)px$/.exec(value || '')?.[1]);

test('the session-delete and pending-input-remove controls are at least 24 px', () => {
  const remove = rule('#codex-overleaf-panel .codex-pending-input-remove');
  for (const name of ['width', 'min-width', 'height', 'min-height']) assert.ok(px(remove[name]) >= 24, `${name}: ${remove[name]}`);
  // The negative margin keeps its 22 px share of the row, so the list does not move.
  assert.equal(px(remove.width) + 2 * px(remove.margin), 22);

  const del = rule('#codex-overleaf-panel .codex-session-menu-item-delete');
  assert.ok(px(del.width) >= 24 && px(del.height) >= 24, `${del.width} x ${del.height}`);
  assert.equal(del.position, 'absolute', 'it overlays the row and takes no layout space');
  // The glyph stays where it was: 4 px + 11 px from the row's right edge before.
  assert.equal(px(del.right) + px(del.width) / 2, 15);

  // No theme override shrinks either control.
  for (const selector of ['codex-pending-input-remove', 'codex-session-menu-item-delete']) {
    const overrides = css.split('\n').filter(line => line.includes(selector) && /data-theme/.test(line));
    for (const line of overrides) assert.doesNotMatch(line, /\b(?:min-)?(?:width|height)\s*:\s*(?:1\d|2[0-3])px/);
  }
});

function findById(node, id) {
  if (node.id === id) return node;
  for (const child of node.children) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

test('the per-file Undo picker is a labelled modal dialog with Cancel focused', async () => {
  const dom = createDom();
  dom.document.createTextNode = value => String(value);
  const panel = new dom.FakeElement('aside');
  dom.root.append(panel);
  const Maintenance = loadWindowModule('extension/src/content/panelMaintenance.js', { document: dom.document })
    .CodexOverleafPanelMaintenance;
  const maintenance = Maintenance.create({ tx: en => en, getPanel: () => panel,
    ChangeHistoryView: { create: () => ({ load() {}, filter() {} }) } });
  const pending = maintenance.showUndoFileSelection({ title: 'Undo this run\u2019s changes?', task: 'Polish the abstract',
    confirmLabel: 'Undo', cancelLabel: 'Cancel', selectAllLabel: 'All files', paths: ['main.tex', 'intro.tex'] });
  const dialog = panel.querySelector('[data-undo-file-select]');
  assert.ok(dialog);
  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  const title = findById(dialog, dialog.getAttribute('aria-labelledby'));
  assert.equal(title?.textContent, 'Undo this run\u2019s changes?');
  const description = findById(dialog, dialog.getAttribute('aria-describedby'));
  assert.equal(description?.textContent, 'Polish the abstract');
  assert.equal(dom.activeElement?.textContent, 'Cancel', 'Cancel has the initial focus');
  dom.activeElement.click();
  assert.equal(await pending, null);
});
