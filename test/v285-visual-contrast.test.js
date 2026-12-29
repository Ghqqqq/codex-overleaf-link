'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

// Reads the panel stylesheet as the browser cascades these flat rules: the
// last rule naming the exact selector and property wins. Comments are dropped.
const css = fs.readFileSync(path.join(__dirname, '../extension/styles/panel.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({
  selectors: selectors.split(',').map(selector => selector.trim().replace(/\s+/g, ' ')),
  decls: Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)].map(([, name, value]) => [name, value.trim()]))
}));
const PANEL = '#codex-overleaf-panel';
const LIGHT = '#codex-overleaf-panel[data-theme="light"]';

function declaration(selector, property) {
  return rules.findLast(rule => rule.selectors.includes(selector) && property in rule.decls)?.decls[property];
}
const tokenBlock = selector => rules.find(rule => rule.selectors.includes(selector) && '--tl-fg-1' in rule.decls).decls;
const THEMES = { dark: tokenBlock(PANEL), light: { ...tokenBlock(PANEL), ...tokenBlock(LIGHT) } };

function resolve(value, theme) {
  const match = /^var\((--[\w-]+)(?:,\s*([^)]+))?\)$/.exec(String(value).trim());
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

const INFORMATIVE_SMALL_TEXT = [
  '.run-presence-timer', '.run-peek-result', '.run-workflow-thought-lead', '.run-setup-time', '.run-setup-calm',
  '.run-written-file-dir', '.run-written-hunk', '.run-written-note', '.run-written-gap',
  '.codex-pending-count', '.codex-pending-number', '.codex-pending-hint',
  '.codex-composer textarea::placeholder', '.run-empty-tip-next'
];

test('informative small text meets WCAG AA (4.5:1) on every panel surface in both themes', () => {
  for (const selector of INFORMATIVE_SMALL_TEXT) {
    const color = declaration(`${PANEL} ${selector}`, 'color');
    assert.ok(color, selector);
    for (const [name, theme] of Object.entries(THEMES)) {
      for (const surface of ['--tl-surface-0', '--tl-surface-1', '--tl-surface-2']) {
        const ratio = contrast(resolve(color, theme), theme[surface]);
        assert.ok(ratio >= 4.5, `${selector} ${name} on ${surface}: ${ratio.toFixed(2)}:1`);
      }
    }
  }
});

// Translucent ink as the browser paints it: blended over the surface in sRGB.
function composite(fg, bg, alpha) {
  const channels = hex => hex.replace('#', '').match(/../g).map(part => parseInt(part, 16));
  const [f, b] = [channels(fg), channels(bg)];
  return '#' + f.map((value, index) => Math.round(value * alpha + b[index] * (1 - alpha)).toString(16).padStart(2, '0')).join('');
}

test('the Skills search placeholder meets WCAG AA on its field in both themes', () => {
  const WORKBENCH = '.codex-settings-workbench';
  const wbTokens = selector => rules.find(rule => rule.selectors.includes(selector) && '--wb-muted' in rule.decls).decls;
  const themes = {
    dark: { ...THEMES.dark, ...wbTokens(`${PANEL} ${WORKBENCH}`) },
    light: { ...THEMES.light, ...wbTokens(`${PANEL} ${WORKBENCH}`), ...wbTokens(`${LIGHT} ${WORKBENCH}`) }
  };
  const field = `${PANEL} ${WORKBENCH} .codex-skills-search`;
  const placeholder = `${field} .codex-skills-search-input::placeholder`;
  for (const [name, theme] of Object.entries(themes)) {
    const surface = resolve(declaration(field, 'background'), theme);
    const opacity = parseFloat(declaration(placeholder, 'opacity') ?? '1');
    const ink = composite(resolve(declaration(placeholder, 'color'), theme), surface, opacity);
    const ratio = contrast(ink, surface);
    assert.ok(ratio >= 4.5, `Skills search placeholder ${name}: ${ratio.toFixed(2)}:1`);
  }
});

test('Settings and embedded provider placeholders meet WCAG AA on their fields in both themes', () => {
  const WORKBENCH = '.codex-settings-workbench';
  const wbTokens = selector => rules.find(rule => rule.selectors.includes(selector) && '--wb-muted' in rule.decls).decls;
  const themes = {
    dark: { ...THEMES.dark, ...wbTokens(`${PANEL} ${WORKBENCH}`) },
    light: { ...THEMES.light, ...wbTokens(`${PANEL} ${WORKBENCH}`), ...wbTokens(`${LIGHT} ${WORKBENCH}`) }
  };
  // The embedded fields' rule lists selectors with inner commas, which this
  // flat reader cannot split; those fields paint var(--wb-surface).
  const EMBEDDED = `${PANEL} .codex-provider-dialog-root[data-embedded="true"]`;
  const settingsField = declaration(`${PANEL} ${WORKBENCH} .codex-custom-instructions-input`, 'background');
  assert.equal(settingsField, 'var(--wb-surface)');
  const cases = [
    [settingsField, `${PANEL} ${WORKBENCH} textarea::placeholder`],
    ['var(--wb-surface)', `${EMBEDDED} input::placeholder`],
    ['var(--wb-surface)', `${EMBEDDED} textarea::placeholder`]
  ];
  for (const [background, placeholder] of cases) {
    for (const [name, theme] of Object.entries(themes)) {
      const surface = resolve(background, theme);
      const opacity = parseFloat(declaration(placeholder, 'opacity') ?? '1');
      const ink = composite(resolve(declaration(placeholder, 'color'), theme), surface, opacity);
      const ratio = contrast(ink, surface);
      assert.ok(ratio >= 4.5, `${placeholder} ${name}: ${ratio.toFixed(2)}:1`);
    }
  }
});

test('the Send icon ink meets WCAG AA on the accent fill in both themes', () => {
  const selector = `${PANEL} .codex-composer-toolbar [data-run]`;
  for (const [name, theme] of Object.entries(THEMES)) {
    const ratio = contrast(resolve(declaration(selector, 'color'), theme), resolve(declaration(selector, 'background'), theme));
    assert.ok(ratio >= 4.5, `${name}: ${ratio.toFixed(2)}:1`);
  }
});

test('every popover shares the popover radius and shadow tokens, so light theme gets the light shadow', () => {
  assert.notEqual(THEMES.light['--tl-shadow-pop'], THEMES.dark['--tl-shadow-pop']);
  assert.ok(THEMES.dark['--tl-r-pop']);
  const popovers = ['.codex-diagnostics-menu', '.codex-session-menu', '.codex-slash-menu',
    '.codex-context-usage-popover', '.codex-model-config-popover', '.codex-context-tray'];
  for (const popover of popovers) {
    assert.equal(declaration(`${PANEL} ${popover}`, 'border-radius'), 'var(--tl-r-pop)', popover);
    assert.equal(declaration(`${PANEL} ${popover}`, 'box-shadow'), 'var(--tl-shadow-pop)', popover);
    for (const property of ['border-radius', 'box-shadow']) {
      assert.equal(declaration(`${LIGHT} ${popover}`, property), undefined, `${popover} light ${property}`);
    }
  }
});

test('small close and next-tip controls keep their visual size but expose a 24px hit area', () => {
  for (const selector of ['.codex-context-summary-remove', '.codex-composer-skill-context button', '.run-empty-tip-next']) {
    const base = `${PANEL} ${selector}`;
    assert.equal(declaration(base, 'position'), 'relative', selector);
    const inset = -parseFloat(declaration(`${base}::before`, 'inset'));
    for (const property of ['width', 'height']) {
      const visual = parseFloat(declaration(base, property));
      assert.ok(visual < 24 && visual + 2 * inset >= 24, `${selector} ${property}: ${visual}px + 2 x ${inset}px`);
    }
  }
});
