'use strict';

// v2.8.5 fix-k, item 8: the toast's dismiss button is a 24 x 24px target
// (WCAG 2.5.8) and still fits the toast's 22px close column, so the toast
// layout does not move. The Skills placeholder contrast is covered by
// v285-visual-contrast.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '../extension/styles/panel.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({
  selectors: selectors.split(',').map(selector => selector.trim().replace(/\s+/g, ' ')),
  decls: Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)].map(([, name, value]) => [name, value.trim()]))
}));
const PANEL = '#codex-overleaf-panel';
const declaration = (selector, property) =>
  rules.findLast(rule => rule.selectors.includes(selector) && property in rule.decls)?.decls[property];

test('the toast dismiss button is at least 24 x 24px and keeps the toast\'s close column', () => {
  const close = `${PANEL} .codex-toast-close`;
  const margin = parseFloat(declaration(close, 'margin') ?? '0');
  for (const property of ['width', 'height']) {
    const size = parseFloat(declaration(close, property));
    assert.ok(size >= 24, `${property}: ${size}px`);
  }
  // The button's layout box (size plus margins) still fits the last grid track
  // of every toast layout (plain, and with the warning/error glyph).
  const width = parseFloat(declaration(close, 'width'));
  const layouts = rules.filter(rule => 'grid-template-columns' in rule.decls
    && (rule.selectors[0] === `${PANEL} .codex-toast` || rule.selectors[0].startsWith(`${PANEL} .codex-toast:is(`)));
  assert.equal(layouts.length, 2);
  for (const rule of layouts) {
    const track = parseFloat(rule.decls['grid-template-columns'].split(/\s+/).at(-1));
    assert.ok(width + 2 * margin <= track, `${rule.selectors[0]}: ${width}px + 2 x ${margin}px in a ${track}px track`);
  }
});
