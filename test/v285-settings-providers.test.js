'use strict';

// v2.8.5 SETTINGS E1/E8/E10: the Models & providers page states its mixed
// scope, the experimental badge is hidden for Built-in Codex, provider errors
// read as localized text plus a sanitized reason, the Base URL is checked
// before saving, and a blocked "Save and use" points at the disclosure.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ProviderProfiles = require('../extension/src/shared/providerProfiles');
const I18n = require('../extension/src/shared/i18n');
const SettingsWorkbench = require('../extension/src/content/settingsWorkbench');

const ROOT = path.join(__dirname, '..');

function loadBrowserModule(relPath, extraGlobals = {}) {
  const filename = path.join(ROOT, relPath);
  const windowObj = {};
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    window: windowObj, globalThis: windowObj, setTimeout, clearTimeout, queueMicrotask, URL, ...extraGlobals
  }, { filename });
  return windowObj;
}

class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = String(tagName).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.dataset = {};
    this.className = '';
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.title = '';
    this._text = '';
    this._html = '';
    this._listeners = new Map();
    this.focused = 0;
    this.scrolled = [];
    this.classList = {
      add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/), ...names].filter(Boolean))].join(' '); },
      remove: (...names) => { this.className = this.className.split(/\s+/).filter(n => n && !names.includes(n)).join(' '); },
      contains: name => this.className.split(/\s+/).includes(name)
    };
  }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  get innerHTML() { return this._html; }
  // Flat parse: every tag becomes a direct child carrying its class and data-* attributes.
  set innerHTML(value) {
    this._html = String(value ?? '');
    this.children = [];
    this._text = '';
    for (const match of this._html.matchAll(/<([a-z0-9-]+)([^>]*)>/gi)) {
      const [, tag, attrs] = match;
      if (['svg', 'path', 'circle', 'rect', 'g'].includes(tag.toLowerCase())) continue;
      const child = new FakeElement(tag);
      const cls = /\bclass="([^"]*)"/.exec(attrs);
      if (cls) child.className = cls[1];
      for (const data of attrs.matchAll(/\b(data-[a-z0-9-]+)(?:="([^"]*)")?/gi)) child.setAttribute(data[1], data[2] ?? '');
      if (/\schecked\b/.test(attrs)) child.checked = true;
      child.parentElement = this;
      this.children.push(child);
    }
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      if (typeof node === 'string') { this._text += node; continue; }
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
  after(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    let index = parent.children.indexOf(this) + 1;
    for (const node of nodes) { node.remove(); node.parentElement = parent; parent.children.splice(index++, 0, node); }
  }
  before(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    for (const node of nodes) { node.remove(); node.parentElement = parent; parent.children.splice(parent.children.indexOf(this), 0, node); }
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }
  contains(node) { for (let cur = node; cur; cur = cur.parentElement) if (cur === this) return true; return false; }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, listener) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(listener);
  }
  removeEventListener() {}
  dispatchEvent(event) { for (const listener of this._listeners.get(event.type) || []) listener(event); }
  focus() { this.focused += 1; }
  scrollIntoView(options) { this.scrolled.push(options); }
  matches(selector) {
    return selector.split(',').map(part => part.trim()).some(part => {
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      if (part.startsWith('#')) return this.id === part.slice(1);
      const attr = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(part);
      if (attr) {
        if (!attr[1].startsWith('data-')) return this.attributes.has(attr[1]) && (attr[2] === undefined || this.attributes.get(attr[1]) === attr[2]);
        const key = attr[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        return key in this.dataset && (attr[2] === undefined || this.dataset[key] === attr[2]);
      }
      return this.tagName.toLowerCase() === part.toLowerCase();
    });
  }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = node => node.children.forEach(child => { if (child.matches(selector)) found.push(child); walk(child); });
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function createFakeDocument() {
  const doc = { createElement: tag => new FakeElement(tag), createElementNS: (_ns, tag) => new FakeElement(tag) };
  doc.documentElement = doc.createElement('html');
  doc.querySelector = () => null;
  return doc;
}

// ---------------------------------------------------------------- E1 scope line

function mountWorkbench({ locale = 'en', pathname = '/project/abc123', projectName = 'Thesis draft' } = {}) {
  const doc = createFakeDocument();
  const win = {
    location: { pathname },
    MutationObserver: class { observe() {} disconnect() {} },
    Event: class { constructor(type) { this.type = type; } }
  };
  doc.defaultView = win;
  const panel = doc.createElement('div');
  panel.id = 'codex-overleaf-panel';
  const container = doc.createElement('div');
  container.ownerDocument = doc;
  const settings = doc.createElement('div');
  settings.setAttribute('data-project-settings-panel', '');
  container.append(settings);
  panel.append(container);
  const instance = {
    container,
    i18n: { tr: key => I18n.t(locale, key) },
    getProjectName: () => projectName,
    callbacks: {}
  };
  const workbench = SettingsWorkbench.mount(instance);
  assert.ok(workbench, 'workbench mounted');
  const scopeLine = id => container.querySelector(`[data-workbench-page="${id}"]`).querySelector('.codex-wb-page-scope');
  return { workbench, win, scopeLine };
}

for (const locale of ['en', 'zh']) {
  test(`the providers page states the shared list and the per-project selection (${locale})`, () => {
    const { workbench, win, scopeLine } = mountWorkbench({ locale });
    const line = scopeLine('providers');
    assert.ok(line.textContent.startsWith(I18n.t(locale, 'settingsPageScopeProviders')));
    assert.equal(line.querySelector('b').textContent, 'Thesis draft');
    assert.ok(!line.textContent.includes(I18n.t(locale, 'settingsPageScopeGlobal')));
    // Pages that really are global keep their line.
    assert.equal(scopeLine('appearance').textContent, I18n.t(locale, 'settingsPageScopeGlobal'));

    // Outside a project there is no selection to name.
    win.location.pathname = '/project';
    workbench.refresh();
    assert.equal(scopeLine('providers').textContent, I18n.t(locale, 'settingsPageScopeProvidersNoProject'));
    workbench.destroy();
  });
}

test('the providers scope line omits the name when the project has none', () => {
  const { scopeLine, workbench } = mountWorkbench({ projectName: '' });
  assert.equal(scopeLine('providers').textContent, I18n.t('en', 'settingsPageScopeProviders'));
  assert.equal(scopeLine('providers').querySelector('b'), null);
  workbench.destroy();
});

// ---------------------------------------------------------------- dialog harness

const CUSTOM = {
  id: 'custom-1', kind: 'custom', revision: 2, name: 'Gateway', baseUrl: 'https://api.example.com/v1',
  wireApiPreference: 'chat', authMode: 'bearer', models: [{ id: 'm1' }], defaultModelId: 'm1'
};

function createDialog({ tx = en => en, currentProvider = 'builtin', onSave } = {}) {
  const doc = createFakeDocument();
  const dialogWin = loadBrowserModule('extension/src/content/providerSettingsDialog.js', { document: doc });
  const saves = [];
  const dialog = dialogWin.CodexOverleafProviderSettingsDialog.create({
    document: doc,
    ProviderProfiles,
    tx,
    callbacks: {
      hasCurrentProject: () => true,
      hasAntigravityRuntime: () => false,
      getCurrentProjectProviderId: () => currentProvider,
      onSave: onSave || ((context, options) => saves.push({ context, options }))
    }
  });
  const root = dialog._instance.root;
  const slots = {
    title: doc.createElement('h2'), experimental: doc.createElement('span'), subtitle: doc.createElement('p'),
    list: doc.createElement('aside'), detail: doc.createElement('main'), status: doc.createElement('div'),
    footer: doc.createElement('div')
  };
  slots.title.setAttribute('data-provider-dialog-title', '');
  slots.experimental.setAttribute('data-provider-dialog-experimental', '');
  slots.subtitle.setAttribute('data-provider-dialog-subtitle', '');
  slots.list.setAttribute('data-provider-list', '');
  slots.detail.setAttribute('data-provider-detail', '');
  slots.status.setAttribute('data-provider-status', '');
  slots.footer.setAttribute('data-provider-footer-actions', '');
  const modelEditor = root.querySelector('[data-provider-model-editor]');
  root.replaceChildren(...Object.values(slots), modelEditor);
  const click = (action, extra = {}) => {
    const button = doc.createElement('button');
    button.setAttribute('data-provider-action', action);
    Object.entries(extra).forEach(([key, value]) => button.setAttribute(key, value));
    root.append(button);
    root.dispatchEvent({ type: 'click', target: button, preventDefault() {}, stopPropagation() {} });
    button.remove();
  };
  const field = name => slots.detail.querySelector(`[data-provider-field="${name}"]`);
  const clickData = (name, value) => {
    const target = doc.createElement('button');
    target.setAttribute(name, value);
    root.append(target);
    root.dispatchEvent({ type: 'click', target, preventDefault() {}, stopPropagation() {} });
    target.remove();
  };
  return { dialog, root, slots, saves, click, clickData, field, modelEditor, instance: dialog._instance };
}

function catalog(...extra) {
  return { activeProviderId: 'builtin', providers: [{ id: 'builtin', kind: 'builtin' }, ...extra] };
}

test('the third-party experimental badge is hidden while Built-in Codex is selected', () => {
  const { dialog, slots } = createDialog();
  dialog.open(catalog(CUSTOM));
  dialog.setCatalog(catalog(CUSTOM), 'builtin');
  assert.equal(slots.experimental.hidden, true);
  dialog.setCatalog(catalog(CUSTOM), 'custom-1');
  assert.equal(slots.experimental.hidden, false);
  assert.equal(slots.experimental.textContent, 'Third-party experimental');
  dialog.destroy();
});

// ---------------------------------------------------------------- E8 errors

const coordinatorWindow = loadBrowserModule('extension/src/content/providerSettingsCoordinator.js', {
  document: createFakeDocument()
});
const formatProviderError = coordinatorWindow.CodexOverleafProviderSettingsCoordinator.formatProviderError;
const zh = (_english, chinese) => chinese;

function nativeError(code, message) {
  const error = new Error(`[${code}] ${message}`);
  error.code = code;
  error.details = { code, message: `[${code}] ${message}` };
  return error;
}

test('quota errors map to a localized message plus the sanitized Native reason, without the [code] prefix', () => {
  const error = nativeError('provider_quota_exceeded', 'Insufficient account balance for this request.');
  const en = formatProviderError(error);
  assert.equal(en, 'The provider account has run out of quota or balance. Check its plan or billing, then retry. '
    + 'Reason: Insufficient account balance for this request.');
  const chinese = formatProviderError(error, zh);
  assert.ok(chinese.startsWith('模型服务账户的配额或余额已用尽。'));
  assert.ok(chinese.endsWith('原因：Insufficient account balance for this request.'));
  for (const text of [en, chinese]) assert.doesNotMatch(text, /\[provider_/);
});

test('new Native provider codes have localized messages', () => {
  for (const code of ['provider_base_url_invalid', 'provider_base_url_insecure', 'provider_test_spawn_failed', 'provider_quota_exceeded']) {
    const plainError = { code, message: `[${code}] x` };
    const en = formatProviderError(plainError);
    const chinese = formatProviderError(plainError, zh);
    assert.ok(en && !en.includes('['), `${code}: ${en}`);
    assert.ok(/[\u4e00-\u9fff]/.test(chinese), `${code} zh`);
    assert.notEqual(en, 'Provider operation failed.');
  }
});

test('a reason that only repeats the message, or a generic Native default, is not appended', () => {
  assert.equal(formatProviderError(nativeError('provider_auth_rejected', 'The provider rejected the API key.')),
    'The provider rejected the API key.');
  assert.equal(formatProviderError(nativeError('provider_auth_rejected', 'The provider rejected the API key.'), zh),
    '模型服务拒绝了 API 密钥。');
  assert.equal(formatProviderError(nativeError('provider_operation_failed', 'Provider operation failed.')),
    'Provider operation failed.');
});

test('unmapped Native codes show the generic message and the reason; client errors keep their wording', () => {
  assert.equal(formatProviderError(nativeError('provider_new_thing', 'Upstream said no.')),
    'Provider operation failed. Reason: Upstream said no.');
  assert.equal(formatProviderError(nativeError('provider_new_thing', 'Upstream said no.'), zh),
    '模型服务操作失败。原因：Upstream said no.');
  const clientError = Object.assign(new Error('Open a project before choosing a provider.'), { code: 'provider_project_required' });
  assert.equal(formatProviderError(clientError), 'Open a project before choosing a provider.');
  assert.equal(formatProviderError({ code: 'x', message: '[x] Leftover prefix' }), 'Leftover prefix');
});

test('the shown reason never carries credentials, control characters or unbounded text', () => {
  const text = formatProviderError(nativeError('provider_auth_rejected',
    'Authorization: Bearer sk-live-abcdefghijklmnop failed\u0007; api_key=topsecret123 ' + 'x'.repeat(600)));
  assert.doesNotMatch(text, /sk-live-abcdefghijklmnop|topsecret123|\u0007/);
  assert.match(text, /\[redacted\]/);
  assert.ok(text.length < 420, String(text.length));
});

test('Antigravity and ACP codes still never leak bracketed codes', () => {
  const text = formatProviderError(nativeError('ACP_internal', '[ACP_internal] session crashed'), zh);
  assert.doesNotMatch(text, /\[ACP_|\[antigravity_/);
  assert.ok(text.startsWith('Antigravity 无法完成此操作'));
});

test('model rows show a localized failure label instead of the raw code', () => {
  for (const [tx, expected] of [[en => en, 'Failed in this dialog · Quota or balance used up'], [zh, '本次测试失败 · 配额或余额已用尽']]) {
    const { dialog, slots } = createDialog({ tx });
    dialog.open(catalog(CUSTOM));
    dialog.setCatalog(catalog(CUSTOM), 'custom-1');
    const status = slots.detail.querySelector('[data-provider-model-status="m1"]');
    assert.ok(status, 'model status element rendered');
    dialog.setVerificationFailure({ modelId: 'm1', errorCode: 'provider_quota_exceeded' });
    assert.equal(status.textContent, expected);
    dialog.setVerificationFailure({ modelId: 'm1', errorCode: 'provider_brand_new_code' });
    assert.doesNotMatch(status.textContent, /provider_/);
    dialog.destroy();
  }
});

// ---------------------------------------------------------------- E8 URL validation

test('validateBaseUrl mirrors the Native Host Base URL rules', () => {
  const cases = [
    ['https://api.example.com/v1', true, ''],
    ['http://localhost:11434/v1', true, ''],
    ['http://127.0.0.1:8080', true, ''],
    ['http://[::1]:8080/v1', true, ''],
    ['', false, 'missing'],
    ['api.example.com/v1', false, 'invalid'],
    ['ftp://api.example.com', false, 'invalid'],
    ['https://user:pass@api.example.com/v1', false, 'credentials'],
    ['https://api.example.com/v1?key=1', false, 'query'],
    ['https://api.example.com/v1#frag', false, 'query'],
    ['http://api.example.com/v1', false, 'insecure']
  ];
  for (const [url, ok, reason] of cases) {
    const result = ProviderProfiles.validateBaseUrl(url);
    assert.equal(result.ok, ok, url);
    assert.equal(result.reason, reason, url);
    if (!ok) assert.equal(result.code, reason === 'insecure' ? 'provider_base_url_insecure' : 'provider_base_url_invalid', url);
  }
});

test('saving with an invalid Base URL is blocked in the form with a specific message', () => {
  const { dialog, slots, saves, click, field } = createDialog();
  dialog.open(catalog(CUSTOM));
  dialog.setCatalog(catalog(CUSTOM), 'custom-1');
  field('name').value = 'Gateway';
  field('baseUrl').value = 'http://api.example.com/v1';
  click('save');
  assert.equal(saves.length, 0);
  assert.equal(slots.status.dataset.tone, 'failed');
  assert.equal(slots.status.textContent, 'Use an https:// Base URL. Plain http:// is allowed only for localhost.');
  assert.equal(field('baseUrl').focused, 1);

  field('baseUrl').value = 'https://api.example.com/v1?x=1';
  click('save');
  assert.match(slots.status.textContent, /query string/);
  assert.equal(saves.length, 0);

  field('baseUrl').value = 'https://api.example.com/v1';
  click('save');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].context.draft.baseUrl, 'https://api.example.com/v1');
  dialog.destroy();
});

// ---------------------------------------------------------------- E10

test('example model IDs follow the chosen shortcut or a recognized preset address', () => {
  assert.equal(ProviderProfiles.getExampleModelId({ presetId: 'deepseek' }), 'deepseek-chat');
  assert.equal(ProviderProfiles.getExampleModelId({ presetId: 'kimi' }), 'kimi-k2-turbo-preview');
  assert.equal(ProviderProfiles.getExampleModelId({ presetId: 'glm' }), 'glm-4.6');
  assert.equal(ProviderProfiles.getExampleModelId({ presetId: 'openai-compatible' }), 'gpt-4.1');
  assert.equal(ProviderProfiles.getExampleModelId({ presetId: 'anthropic-compatible' }), 'claude-sonnet-4-5');
  assert.equal(ProviderProfiles.getExampleModelId({ baseUrl: 'https://api.deepseek.com/anthropic/' }), 'deepseek-chat');
  assert.equal(ProviderProfiles.getExampleModelId({ baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }), 'glm-4.6');
  assert.equal(ProviderProfiles.getExampleModelId({ presetId: 'custom', baseUrl: 'https://x.example/v1' }), '');
  assert.equal(ProviderProfiles.getExampleModelId({}), '');
  // Every shortcut except the blank custom one has an example.
  for (const preset of ProviderProfiles.getProviderPresets()) {
    if (preset.id !== 'custom') assert.ok(ProviderProfiles.getExampleModelId({ presetId: preset.id }), preset.id);
  }
});

test('the empty model list shows the example for a recognized preset', () => {
  const { dialog, root } = createDialog();
  const deepseek = { ...CUSTOM, id: 'custom-2', baseUrl: 'https://api.deepseek.com/anthropic', models: [], defaultModelId: '' };
  dialog.open(catalog(deepseek));
  dialog.setCatalog(catalog(deepseek), 'custom-2');
  const section = root.querySelector('[data-provider-model-section]');
  assert.ok(section, 'model section rendered');
  assert.match(section.innerHTML, /For example: deepseek-chat/);
  dialog.destroy();
});

test('the model ID placeholder shows the example for the chosen shortcut or preset address', () => {
  const { dialog, clickData, field, modelEditor } = createDialog();
  const deepseek = { ...CUSTOM, id: 'custom-2', baseUrl: 'https://api.deepseek.com/anthropic', models: [], defaultModelId: '' };
  dialog.open(catalog(deepseek));
  dialog.setCatalog(catalog(deepseek), 'custom-2');
  field('baseUrl').value = 'https://api.deepseek.com/anthropic';
  clickData('data-provider-model-action', 'add');
  assert.match(modelEditor.innerHTML, /placeholder="Exact model ID from the provider, e\.g\. deepseek-chat"/);

  // A new connection from the Kimi shortcut uses the shortcut's example.
  const fresh = createDialog({ tx: (_en, chinese) => chinese });
  fresh.dialog.open(catalog());
  fresh.dialog.setCatalog(catalog(), '__new__');
  fresh.clickData('data-provider-template', 'kimi');
  assert.equal(fresh.instance.presetId, 'kimi');
  fresh.clickData('data-provider-model-action', 'add');
  assert.match(fresh.modelEditor.innerHTML, /填写服务商提供的模型 ID，例如 kimi-k2-turbo-preview/);
  dialog.destroy();
  fresh.dialog.destroy();
});

test('"Save and use" blocked by the unchecked disclosure scrolls to, focuses and marks it', () => {
  const { dialog, slots, saves, click, field } = createDialog();
  dialog.open(catalog(CUSTOM));
  dialog.setCatalog(catalog(CUSTOM), 'custom-1');
  // Restore the label → checkbox nesting the flat parser drops.
  const label = slots.detail.querySelector('.codex-provider-disclosure');
  const checkbox = slots.detail.querySelector('[data-provider-disclosure]');
  label.append(checkbox);
  checkbox.checked = false;
  field('name').value = 'Gateway';
  field('baseUrl').value = 'https://api.example.com/v2';

  click('save-use');
  assert.equal(saves.length, 0);
  assert.equal(slots.status.textContent, 'Confirm the endpoint disclosure before activating this provider.');
  assert.equal(label.dataset.attention, 'true');
  assert.deepEqual(JSON.parse(JSON.stringify(label.scrolled)), [{ block: 'center', behavior: 'smooth' }]);
  assert.equal(checkbox.focused, 1);

  // Checking it clears the mark, and Save and use goes through.
  checkbox.checked = true;
  slots.detail.dispatchEvent({ type: 'change', target: checkbox });
  dialog._instance.root.dispatchEvent({ type: 'change', target: checkbox });
  assert.equal(label.dataset.attention, undefined);
  click('save-use');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].options.activate, true);
  dialog.destroy();
});
