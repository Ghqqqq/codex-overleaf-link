'use strict';
// v2.8.5 fix-j, item 1: the per-file Undo picker is a modal dialog, so it
// behaves like the generic confirmation: Escape cancels, Tab and Shift+Tab
// stay inside it, and closing returns focus to the control that opened it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDom, loadWindowModule } = require('./_helpers/v285SessionDom');

function openPicker() {
  const dom = createDom();
  dom.document.createTextNode = value => String(value);
  const panel = new dom.FakeElement('aside');
  const opener = new dom.FakeElement('button');
  opener.textContent = 'Undo';
  dom.root.append(panel);
  panel.append(opener);
  opener.focus();
  const Maintenance = loadWindowModule('extension/src/content/panelMaintenance.js', { document: dom.document })
    .CodexOverleafPanelMaintenance;
  const maintenance = Maintenance.create({ tx: en => en, getPanel: () => panel,
    ChangeHistoryView: { create: () => ({ load() {}, filter() {} }) } });
  const pending = maintenance.showUndoFileSelection({ title: 'Undo this run\u2019s changes?', task: 'Polish the abstract',
    confirmLabel: 'Undo', cancelLabel: 'Cancel', selectAllLabel: 'All files', paths: ['main.tex', 'intro.tex'] });
  const dialog = panel.querySelector('[data-undo-file-select]');
  const checkboxes = dialog.querySelectorAll('input');
  const [cancel, confirm] = dialog.querySelectorAll('button');
  return { dom, panel, opener, pending, dialog, checkboxes, cancel, confirm };
}

test('Escape closes the Undo picker as Cancel and returns focus to its opener', async () => {
  const { dom, panel, opener, pending, cancel } = openPicker();
  assert.equal(dom.activeElement, cancel, 'Cancel has the initial focus');
  const event = dom.keydown('Escape');
  assert.equal(event.defaultPrevented, true);
  assert.equal(await pending, null, 'Escape resolves like Cancel');
  assert.equal(panel.querySelector('[data-undo-file-select]'), null, 'the picker is gone');
  assert.equal(dom.activeElement, opener, 'focus returns to the Undo button');
  // The handler is gone with the picker: a later Escape is not taken.
  assert.equal(dom.keydown('Escape').defaultPrevented, false);
});

test('Tab and Shift+Tab cycle through the picker\u2019s checkboxes and buttons only', async () => {
  const { dom, opener, pending, checkboxes, cancel, confirm } = openPicker();
  const order = [...checkboxes, cancel, confirm];
  assert.equal(order.length, 5, 'All files, two files, Cancel and Undo');
  assert.equal(dom.activeElement, cancel);
  assert.equal(dom.keydown('Tab').defaultPrevented, true);
  assert.equal(dom.activeElement, confirm);
  dom.keydown('Tab');
  assert.equal(dom.activeElement, checkboxes[0], 'Tab wraps from the last control to the first');
  dom.keydown('Tab', { shiftKey: true });
  assert.equal(dom.activeElement, confirm, 'Shift+Tab wraps from the first control to the last');
  for (let index = 0; index < order.length; index += 1) dom.keydown('Tab');
  assert.equal(dom.activeElement, confirm, 'a full cycle comes back to the same control');
  // Unchecking a file is still possible, and Undo then returns the rest; focus goes home.
  checkboxes[1].checked = false;
  confirm.click();
  assert.deepEqual([...await pending], ['intro.tex']);
  assert.equal(dom.activeElement, opener);
});
