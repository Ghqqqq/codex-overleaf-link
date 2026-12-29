'use strict';
// v2.8.5 FIX-I: visual defects from the local preview. Buttons inside the
// diagnostics popover (which lives in the header actions) do not inherit the
// header's 26px icon square, and the light theme's success green, the
// experimental-provider badge and the popup's muted text meet WCAG AA 4.5:1.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '../extension/styles', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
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
// Flat rules in source order; the last rule naming a selector and property wins.
function parse(css) {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body], index) => ({
    index,
    selectors: splitSelectors(selectors),
    decls: Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)].map(([, name, value]) => [name, value.trim()]))
  }));
}
const panelRules = parse(read('panel.css'));
const popupRules = parse(read('popup.css'));
const PANEL = '#codex-overleaf-panel';
const LIGHT = '#codex-overleaf-panel[data-theme="light"]';
const lastRule = (rules, selector, property) => rules.findLast(rule => rule.selectors.includes(selector) && property in rule.decls);
const tokenBlock = selector => panelRules.find(rule => rule.selectors.includes(selector) && '--tl-fg-1' in rule.decls).decls;
const THEMES = { dark: tokenBlock(PANEL), light: { ...tokenBlock(PANEL), ...tokenBlock(LIGHT) } };
const SURFACES = ['--tl-surface-0', '--tl-surface-1', '--tl-surface-2'];

function resolve(value, theme) {
  const match = /^var\((--[\w-]+)(?:,\s*([^)]+))?\)/.exec(String(value).trim());
  if (!match) return String(value).trim();
  return resolve(theme[match[1]] ?? match[2], theme);
}
function rgba(value) {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) return [...hex[1].match(/../g).map(part => parseInt(part, 16)), 1];
  const fn = /^rgba?\(([^)]+)\)$/.exec(value);
  assert.ok(fn, `colour ${value}`);
  const parts = fn[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
}
// Composite a (possibly translucent) colour over an opaque one.
function over(top, bottom) {
  const [r, g, b, a] = rgba(top);
  const base = rgba(bottom);
  return [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a), 1];
}
function luminance(color) {
  const channels = (Array.isArray(color) ? color : rgba(color)).slice(0, 3).map(part => part / 255)
    .map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('buttons inside the diagnostics popover never take the 26px header icon square', () => {
  const header = `${PANEL} .codex-vscode-head-actions button`;
  assert.equal(lastRule(panelRules, header, 'width').decls.width, '26px', 'the header icon buttons keep their square');
  assert.equal(lastRule(panelRules, header, 'font-size').decls['font-size'], '0');
  // Same specificity as the header rule, so the later rule wins the cascade.
  const effective = (selector, property) => [lastRule(panelRules, header, property), lastRule(panelRules, `${PANEL} ${selector}`, property)]
    .filter(Boolean).sort((a, b) => a.index - b.index).at(-1).decls[property];
  for (const selector of ['.codex-diagnostics-menu button', '.codex-diagnostics-result-head button',
    '.codex-diagnostics-result-actions button', '.codex-install-command button']) {
    assert.ok(lastRule(panelRules, `${PANEL} ${selector}`, 'width'), `${selector} sets its own width`);
    assert.ok(lastRule(panelRules, `${PANEL} ${selector}`, 'height'), `${selector} sets its own height`);
    assert.notEqual(effective(selector, 'width'), '26px', selector);
    assert.notEqual(effective(selector, 'height'), '26px', selector);
  }
  // "Check again" / 重新检查 is a text button: it sizes to its label and reads at 12px.
  assert.equal(effective('.codex-diagnostics-result-actions button', 'width'), 'auto');
  assert.equal(effective('.codex-diagnostics-result-actions button', 'height'), 'auto');
  assert.equal(effective('.codex-diagnostics-result-actions button', 'white-space'), 'nowrap');
  assert.notEqual(effective('.codex-diagnostics-result-actions button', 'font-size'), '0');
});

test('light-theme success text reaches 4.5:1 wherever it sits', () => {
  const light = THEMES.light;
  const color = selector => resolve(lastRule(panelRules, `${PANEL} ${selector}`, 'color').decls.color, light);
  const textOnSurfaces = {
    'checked Auto compile': '.codex-recompile-toggle:has(input:checked)',
    'Synced N files': '.run-final-answer .run-change-summary',
    '+N line count': '.run-written-add'
  };
  for (const [label, selector] of Object.entries(textOnSurfaces)) {
    for (const surface of SURFACES) {
      const ratio = contrast(color(selector), light[surface]);
      assert.ok(ratio >= 4.5, `${label} on ${surface}: ${ratio.toFixed(2)}:1`);
    }
  }
  // The empty-state project chip draws its own green wash under 11px text.
  const chip = lastRule(panelRules, `${PANEL} .run-empty-project`, 'background').decls;
  for (const surface of SURFACES) {
    const ratio = contrast(resolve(chip.color, light), over(resolve(chip.background, light), light[surface]));
    assert.ok(ratio >= 4.5, `project chip on ${surface}: ${ratio.toFixed(2)}:1`);
  }
  // White label on the solid green Restore button of the confirm dialog.
  const confirm = lastRule(panelRules, `${PANEL} .codex-plugin-confirm-confirm`, 'background').decls;
  const ratio = contrast(resolve(confirm.color, light), resolve(confirm.background, light));
  assert.ok(ratio >= 4.5, `Restore button: ${ratio.toFixed(2)}:1`);
  // The dark baseline keeps its pastel green and stays readable.
  for (const surface of SURFACES) assert.ok(contrast(resolve('var(--tl-ok)', THEMES.dark), THEMES.dark[surface]) >= 4.5);
});

test('the third-party experimental badge is readable in the light Settings panel', () => {
  const rule = lastRule(panelRules, `${LIGHT} .codex-provider-experimental-badge`, 'color');
  assert.ok(rule, 'the light override also reaches the badge in Settings > Models');
  assert.ok(rule.selectors.includes('.codex-provider-dialog-root[data-theme="light"] .codex-provider-experimental-badge'),
    'the provider dialog keeps the same light badge');
  const workbench = panelRules.find(item => item.selectors.includes(`${LIGHT} .codex-settings-workbench`) && '--wb-surface' in item.decls).decls;
  for (const surface of [workbench['--wb-surface'], workbench['--wb-rail'], ...SURFACES.map(name => THEMES.light[name])]) {
    const ratio = contrast(rule.decls.color, over(rule.decls.background, surface));
    assert.ok(ratio >= 4.5, `badge on ${surface}: ${ratio.toFixed(2)}:1`);
  }
  // The dark base badge is unchanged by the light fix.
  assert.ok(contrast(lastRule(panelRules, '.codex-provider-experimental-badge', 'color').decls.color, THEMES.dark['--tl-surface-1']) >= 4.5);
});

test('popup muted text and version labels reach 4.5:1 in light, dark unchanged in kind', () => {
  const root = popupRules.find(rule => rule.selectors.includes(':root') && '--popup-muted' in rule.decls).decls;
  const pair = name => /^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/.exec(root[name]).slice(1);
  const [mutedLight, mutedDark] = pair('--popup-muted');
  const [bgLight, bgDark] = pair('--popup-bg');
  const [surfaceLight, surfaceDark] = pair('--popup-surface');
  for (const [label, background] of [['bg', bgLight], ['surface', surfaceLight]]) {
    const ratio = contrast(mutedLight, background);
    assert.ok(ratio >= 4.5, `light muted on ${label}: ${ratio.toFixed(2)}:1`);
  }
  for (const background of [bgDark, surfaceDark]) assert.ok(contrast(mutedDark, background) >= 4.5);
});
