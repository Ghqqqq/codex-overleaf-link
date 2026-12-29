'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const PanelIcons = require('../extension/src/shared/panelIcons');
const DiffPanel = require('../extension/src/content/diffReviewPanel');
const Timeline = require('../extension/src/content/runTimelineView');
const { computeLineDiff } = require('../native-host/src/diffEngine');
const { computeTextPatches } = require('../native-host/src/textPatch');

// Minimal element: enough DOM for the composer markup, the edit button and diff hunk actions.
class Element extends EventTarget {
  constructor(tag) {
    super();
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.className = '';
    this.innerHTML = '';
    this.text = '';
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  append(...nodes) { this.children.push(...nodes.filter(node => node && typeof node === 'object')); }
  prepend(...nodes) { this.children.unshift(...nodes.filter(node => node && typeof node === 'object')); }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { this.children = []; this.text = ''; this.append(...nodes); }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  walk() { return [this, ...this.children.flatMap(child => child.walk())]; }
}

const ICON_NAMES = ['track', 'compile', 'jump', 'pencil'];

test('Track, Auto compile, hunk jump and the edit pencil are 16-unit PanelIcons glyphs', () => {
  for (const name of ICON_NAMES) {
    const svg = PanelIcons.svg(name);
    assert.match(svg, /^<svg class="codex-glyph" viewBox="0 0 16 16"[^>]*aria-hidden="true"/, name);
    assert.match(svg, /<path d="/, name);
  }
  assert.match(PanelIcons.svg('track', 'codex-composer-option-icon'), /^<svg class="codex-glyph codex-composer-option-icon"/);
});

test('the composer draws Track and Auto compile from PanelIcons, with no 24-unit icons left', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/src/content/composerPanel'), 'utf8'), { window, setTimeout });
  const container = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [], closest: () => null };
  window.CodexOverleafComposerPanel.create({ container, icons: PanelIcons }).destroy();
  // destroy() clears the container, so capture the markup through a second instance.
  window.CodexOverleafComposerPanel.create({ container, icons: PanelIcons });
  const markup = container.innerHTML;
  const review = markup.slice(markup.indexOf('codex-review-toggle'), markup.indexOf('codex-review-label'));
  const compile = markup.slice(markup.indexOf('codex-recompile-toggle'), markup.indexOf('codex-recompile-label'));
  assert.ok(review.includes(PanelIcons.svg('track', 'codex-composer-option-icon')));
  assert.ok(compile.includes(PanelIcons.svg('compile', 'codex-composer-option-icon')));
  assert.doesNotMatch(markup, /viewBox="0 0 24 24"/);
});

test('Edit & resend reuses the shared PanelIcons pencil', () => {
  const placeholder = new Element('button');
  placeholder.setAttribute('data-run-edit', '');
  let button = null;
  placeholder.cloneNode = () => (button = new Element('button'));
  placeholder.replaceWith = () => {};
  const root = { querySelector: selector => (selector === '[data-run-edit]' ? placeholder : null) };
  const timeline = Timeline.create({ PanelIcons, tx: en => en, canEditRun: () => true,
    refillComposerForRetry() {}, getCurrentRunView: () => null });
  timeline.configureEditButton(root, { id: 'run', status: 'cancelled', task: 'Tighten the abstract.' });
  assert.equal(button.hidden, false);
  assert.equal(button.innerHTML, PanelIcons.svg('pencil'));
});

test('the hunk jump button shows the PanelIcons arrow instead of a text glyph', () => {
  const previousContent = 'Alpha line.\nBeta line.\nGamma line.\n';
  const content = 'Alpha line.\nBeta line, revised.\nGamma line.\n';
  const change = { type: 'write', path: 'main.tex', previousExists: true, previousContent, content,
    diff: computeLineDiff(previousContent, content, 3, 'en'), patches: computeTextPatches(previousContent, content) };
  const document = { createElement: tag => new Element(tag) };
  const panel = DiffPanel.createDiffReviewPanelController({ document, tr: key => key });
  const review = panel.createDiffReviewElement([change]);
  const jumps = review.container.walk().filter(node => node.hasAttribute('data-diff-hunk-jump'));
  assert.ok(jumps.length >= 1);
  for (const jump of jumps) {
    assert.equal(jump.innerHTML, PanelIcons.svg('jump'));
    assert.equal(jump.text, '');
    assert.equal(jump.getAttribute('aria-label'), 'diffHunkJump');
  }
});
