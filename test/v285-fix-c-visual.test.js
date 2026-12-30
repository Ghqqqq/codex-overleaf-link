'use strict';
// v2.8.5 FIX-C: run-card, code-block and model-popover styles. Informative
// muted text uses the AA token, the answer's icon actions stay visible, the
// code copy button has its own room, and the model popover divider shows.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

// Flat rules as the browser cascades them: the last rule naming the exact
// selector and property wins. Selector lists split outside parentheses.
const css = fs.readFileSync(path.join(__dirname, '../extension/styles/panel.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
function splitSelectors(list) {
  const parts = [];
  let depth = 0, current = '';
  for (const ch of list) {
    if (ch === ',' && depth === 0) { parts.push(current); current = ''; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    current += ch;
  }
  return [...parts, current].map(selector => selector.trim().replace(/\s+/g, ' '));
}
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({
  selectors: splitSelectors(selectors),
  decls: Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)].map(([, name, value]) => [name, value.trim()]))
}));
const PANEL = '#codex-overleaf-panel';
const LIGHT = '#codex-overleaf-panel[data-theme="light"]';
const declaration = (selector, property) => rules.findLast(rule => rule.selectors.includes(`${PANEL} ${selector}`) && property in rule.decls)?.decls[property];
const tokenBlock = selector => rules.find(rule => rule.selectors.includes(selector) && '--tl-fg-1' in rule.decls).decls;
const THEMES = { dark: tokenBlock(PANEL), light: { ...tokenBlock(PANEL), ...tokenBlock(LIGHT) } };
const SURFACES = ['--tl-surface-0', '--tl-surface-1', '--tl-surface-2'];

function resolve(value, theme) {
  const match = /^var\((--[\w-]+)(?:,\s*([^)]+))?\)/.exec(String(value).trim());
  if (!match) return String(value).trim();
  return resolve(theme[match[1]] ?? match[2], theme);
}
function luminance(hex) {
  const channels = hex.replace('#', '').match(/../g).map(part => parseInt(part, 16) / 255)
    .map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
function assertContrast(selector, minimum) {
  const color = declaration(selector, 'color');
  assert.ok(color, selector);
  for (const [name, theme] of Object.entries(THEMES)) {
    for (const surface of SURFACES) {
      const ratio = contrast(resolve(color, theme), theme[surface]);
      assert.ok(ratio >= minimum, `${selector} ${name} on ${surface}: ${ratio.toFixed(2)}:1`);
    }
  }
}

// Text a reader needs: counts, hints, plan state and timings.
const INFORMATIVE_TEXT = [
  '.run-history-truncated', '.codex-session-empty-hint', '.empty-runs-hint',
  '.run-peek-row[data-state="failed"][data-muted="true"] :is(.run-peek-glyph, .run-peek-result)',
  '.run-peek-row[data-kind="thought"] .run-peek-lead', '.run-peek-more',
  '.run-workflow-plan-step[data-status="completed"]', '.run-final-answer__facts-more',
  '.codex-context-usage[data-unknown="true"] .codex-context-usage-percent', '.codex-diff-hunk-location',
  '.run-compaction-time'
];

test('informative muted text uses the AA token (4.5:1) on every panel surface in both themes', () => {
  for (const selector of INFORMATIVE_TEXT) {
    assert.equal(declaration(selector, 'color'), 'var(--tl-fg-3)', selector);
    assertContrast(selector, 4.5);
  }
});

test('the answer\'s Copy and Fork icons stay at least 3:1 and the copied check matches their weight', () => {
  for (const selector of ['.run-copy-action', '.run-fork-action', ':is(.run-copy-action, .run-fork-action)']) assertContrast(selector, 3);
  assert.equal(declaration('.run-copy-action svg.codex-glyph', 'stroke-width'), '1.35');
  assert.equal(declaration('.run-copy-action svg', 'stroke-width'), '1.7', 'the 20-unit icons keep their stroke');
});

test('the code copy button has its own room beside the first line', () => {
  const px = value => Number(/^(\d+(?:\.\d+)?)px$/.exec(String(value || ''))?.[1]);
  const padding = px(declaration('.run-code-block-wrap > .run-code-block', 'padding-right'));
  const room = px(declaration('.run-code-copy', 'width')) + px(declaration('.run-code-copy', 'right'));
  assert.ok(Number.isFinite(padding) && Number.isFinite(room), 'measured');
  assert.ok(padding >= room, `padding ${padding}px for a ${room}px button`);
});

test('the model popover divider is visible against the popover in both themes', () => {
  const divider = declaration('.codex-model-config-divider', 'background');
  const popover = declaration('.codex-model-config-popover', 'background');
  for (const [name, theme] of Object.entries(THEMES)) {
    const ratio = contrast(resolve(divider, theme), resolve(popover, theme));
    assert.ok(ratio >= 1.3, `${name}: ${ratio.toFixed(2)}:1`);
  }
});

test('a declined run\'s header stays neutral and the action row keeps its v2.8.2 styles', () => {
  assert.equal(declaration('.run-status[data-presence="declined"]', 'color'), 'var(--tl-fg-2) !important');
  // No note beside Accept and Undo, and the buttons are the v2.8.2 accent and review fills.
  assert.doesNotMatch(css, /run-action-note/);
  assert.equal(declaration('.run-turn-meta [data-run-accept]', 'background'), 'var(--tl-accent)');
  assert.equal(declaration('.run-turn-meta [data-run-accept]', 'min-height'), '30px');
  assert.equal(declaration('[data-run-undo]', 'background'), 'var(--tl-review)');
  assert.equal(declaration('[data-run-undo]', 'min-height'), '30px');
});
