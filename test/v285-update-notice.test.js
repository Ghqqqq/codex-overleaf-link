'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const tick = () => new Promise(resolve => setImmediate(resolve));
const source = name => fs.readFileSync(require.resolve('../extension/src/' + name), 'utf8');
const CJK = /[\u4e00-\u9fff]/;

function element(tag) {
  return {
    tag, dataset: {}, style: {}, attributes: {}, children: [], listeners: {}, hidden: false, textContent: '', className: '',
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name]; },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    remove() {}, focus() {}, closest() { return this; }, querySelector: () => null,
    get firstElementChild() { return this.children[0]; }
  };
}

const allNodes = node => [node, ...(node.children || []).flatMap(allNodes)];

// Loads a fresh UpdateNotice with a minimal DOM and chrome stub.
function loadNotice({ view = idleView(), stored, visibility = 'visible', confirm } = {}) {
  const calls = [];
  const storage = { data: stored === undefined ? {} : { 'codex-overleaf-last-seen-version-v1': stored },
    async get(key) { return { [key]: this.data[key] }; },
    async set(values) { Object.assign(this.data, values); } };
  const docListeners = {};
  const context = {
    document: { createElement: element, documentElement: { lang: 'en' }, activeElement: null, visibilityState: visibility,
      addEventListener(type, listener) { docListeners[type] = listener; }, removeEventListener(type) { delete docListeners[type]; } },
    setTimeout: () => 0, clearTimeout() {}, navigator: {},
    confirm() { throw new Error('window.confirm must not be used when a panel confirm is injected'); },
    chrome: {
      storage: { local: storage },
      runtime: { id: 'abcdefghijklmnopabcdefghijklmnop', getManifest: () => ({ version: '0.0.1' }),
        onMessage: { addListener: listener => { context.broadcast = listener; } },
        sendMessage: async ({ type }) => { calls.push(type); return { ok: true, result: context.currentView }; } }
    }
  };
  context.window = context;
  context.currentView = view;
  for (const name of ['content/moduleRegistryKernel', 'shared/managedUpdateProjection', 'shared/compatibility', 'content/updateNotice']) {
    vm.runInNewContext(source(name), context);
  }
  let notice;
  let releaseLink = null;
  const settings = { summary: element('p'), status: element('p'), check: element('button'), restore: element('button') };
  settings.check.after = node => { releaseLink = node; };
  const panel = {
    prepend(node) { notice = node; },
    querySelector: selector => ({
      '[data-update-settings-summary]': settings.summary, '[data-update-settings-state]': settings.status,
      '[data-check-updates]': settings.check, '[data-restore-previous-version]': settings.restore,
      '[data-update-settings-release-notes]': releaseLink
    })[selector] || null
  };
  let locale = 'en';
  const UpdateNotice = context.CodexOverleafUpdateNotice;
  UpdateNotice.mount(panel, { getLocale: () => locale, ...(confirm ? { confirm } : {}) });
  const Compatibility = context.CodexOverleafCompatibility;
  return {
    calls, storage, settings, Compatibility, docListeners, context,
    running: Compatibility.BUILD_TARGET_VERSION,
    notice: () => notice,
    releaseLink: () => releaseLink,
    setLocale(value) { locale = value; UpdateNotice.refreshLocale(); },
    push(next) { context.currentView = next; context.broadcast({ type: 'codex-overleaf/consent-update-state', view: next }); },
    part: className => allNodes(notice).find(node => node.className === className),
    action: id => allNodes(notice).find(node => node.dataset?.updateNoticeAction === id),
    link: () => allNodes(notice).find(node => node.dataset?.updateNoticeLink === 'release-notes')
  };
}

function idleView(state = {}) {
  return { showPanel: false, actions: {}, state: { state: 'idle', currentVersion: '2.8.4', latestVersion: '2.8.4', ...state } };
}

function shownView(state, extra = {}) {
  return { showPanel: true, actions: {}, progress: { value: 50, determinate: true },
    ...extra, state: { currentVersion: '2.8.4', latestVersion: '9.1.0', ...state } };
}

test('every visible update phase explains itself in English and Chinese', async () => {
  const states = [
    ['checking'], ['update_available'], ['manual_install_required'], ['downloading'], ['staged'],
    ['waiting_for_idle', { blockers: ['recent_user_activity'] }], ['applying'], ['awaiting_health'], ['committed'],
    ['rolling_back'], ['rolled_back', { code: 'update_user_rollback' }], ['rolled_back', { code: 'update_rolled_back' }],
    ['failed', { code: 'update_failed' }], ['reload_required'], ['reload_tabs_required'],
    ['downloading', { cancelRequested: true }], ['failed', { recoveryPending: true }]
  ];
  for (const [state, extra] of states) {
    const notice = loadNotice({ view: shownView({ state, ...extra }) });
    await tick();
    const label = state + JSON.stringify(extra || {});
    assert.equal(notice.notice().hidden, false, label);
    const english = ['codex-update-notice-eyebrow', 'codex-update-notice-detail'].map(name => notice.part(name).textContent);
    for (const text of english) assert.ok(text && !CJK.test(text), label + ' en: ' + text);
    notice.setLocale('zh');
    const chinese = ['codex-update-notice-eyebrow', 'codex-update-notice-detail'].map(name => notice.part(name).textContent);
    for (const text of chinese) assert.ok(CJK.test(text), label + ' zh: ' + text);
  }
});

test('the available notice says when it installs, what refreshes and what is kept, and links the target release', async () => {
  const notice = loadNotice({ view: shownView({ state: 'update_available' }) });
  await tick();
  const detail = notice.part('codex-update-notice-detail').textContent;
  assert.match(detail, /saved and idle/);
  assert.match(detail, /refreshes saved, idle Overleaf tabs/);
  assert.match(detail, /Sessions and settings are kept/);
  assert.equal(notice.link().href, notice.Compatibility.buildReleaseUrl('9.1.0'));
  assert.equal(notice.link().target, '_blank');
  assert.deepEqual(allNodes(notice.part('codex-update-notice-actions')).filter(node => node.dataset.updateNoticeAction)
    .map(node => [node.dataset.updateNoticeAction, node.className]), [['later', ''], ['install', 'is-primary']]);
  assert.equal(notice.releaseLink().href, notice.Compatibility.buildReleaseUrl('9.1.0'));
  assert.match(notice.settings.status.textContent, /refreshes saved, idle Overleaf tabs/);
  notice.setLocale('zh');
  assert.match(notice.part('codex-update-notice-detail').textContent, /刷新已保存且空闲的 Overleaf 标签页/);
  assert.equal(notice.link().textContent, '更新内容');
});

test('Updated to vX shows once after a version change and never on first install', async () => {
  const updated = loadNotice({ stored: '1.0.0' });
  await tick();
  assert.equal(updated.notice().hidden, false);
  assert.equal(updated.notice().dataset.state, 'updated');
  assert.ok(allNodes(updated.notice()).some(node => node.textContent === `Updated to v${updated.running}`));
  assert.equal(updated.link().href, updated.Compatibility.buildReleaseUrl(updated.running));
  assert.equal(updated.storage.data['codex-overleaf-last-seen-version-v1'], updated.running);
  await updated.notice().listeners.click({ target: updated.action('dismiss-updated') });
  assert.equal(updated.notice().hidden, true);
  assert.deepEqual(updated.calls, ['codex-overleaf/consent-update-get-state']);

  const again = loadNotice({ stored: updated.running });
  await tick();
  assert.notEqual(again.notice().dataset.state, 'updated');
  assert.equal(again.notice().hidden, true);

  const firstInstall = loadNotice();
  await tick();
  assert.equal(firstInstall.notice().hidden, true);
  assert.equal(firstInstall.storage.data['codex-overleaf-last-seen-version-v1'], firstInstall.running);

  const downgraded = loadNotice({ stored: '999.0.0' });
  await tick();
  assert.equal(downgraded.notice().hidden, true);
});

test('the one-time notice waits behind an active update and for a visible tab', async () => {
  const running = loadNotice().running;
  const health = shownView({ state: 'awaiting_health', latestVersion: running });
  const behind = loadNotice({ stored: '1.0.0', view: health });
  await tick();
  assert.equal(behind.notice().dataset.state, 'awaiting_health');
  behind.push(idleView({ state: 'committed', currentVersion: running, latestVersion: running, lastCheckedAt: 1 }));
  assert.equal(behind.notice().dataset.state, 'updated');

  // A release without the stored key counts only with the coordinator's record of this update.
  const legacy = loadNotice({ view: health });
  await tick();
  assert.equal(legacy.notice().dataset.state, 'awaiting_health');
  legacy.push(idleView({ state: 'committed', currentVersion: running, latestVersion: running, lastCheckedAt: 1 }));
  assert.equal(legacy.notice().dataset.state, 'updated');

  const hidden = loadNotice({ stored: '1.0.0', visibility: 'hidden' });
  await tick();
  assert.equal(hidden.storage.data['codex-overleaf-last-seen-version-v1'], '1.0.0');
  assert.equal(hidden.notice().hidden, true);
  hidden.context.document.visibilityState = 'visible';
  hidden.docListeners.visibilitychange();
  await tick();
  assert.equal(hidden.notice().dataset.state, 'updated');
});

test('Checked at names today, yesterday or the date', async () => {
  const at = daysAgo => { const date = new Date(); date.setDate(date.getDate() - daysAgo); date.setHours(12, 0, 0, 0); return date; };
  const statusFor = async (date, locale) => {
    const notice = loadNotice({ view: idleView({ lastCheckedAt: Math.min(date.getTime(), Date.now()) }) });
    await tick();
    notice.setLocale(locale);
    return notice.settings.status.textContent;
  };
  assert.match(await statusFor(new Date(), 'en'), /Checked today at /);
  assert.match(await statusFor(at(1), 'en'), /Checked yesterday at /);
  const older = at(3);
  const text = await statusFor(older, 'en');
  assert.doesNotMatch(text, /today|yesterday/);
  assert.ok(text.includes(String(older.getDate())), text);
  assert.match(await statusFor(at(1), 'zh'), /昨天/);
  assert.doesNotMatch(await statusFor(older, 'zh'), /今天|昨天/);
});

test('Restore previous asks the injected panel confirm with Cancel first, and Cancel sends nothing', async () => {
  const requests = [];
  let answer = 'cancel';
  const view = shownView({ state: 'committed', latestVersion: '2.8.5' },
    { actions: { restorePrevious: true }, restorePrevious: { version: '2.8.4' } });
  const notice = loadNotice({ view, confirm: async options => { requests.push(options); return answer; } });
  await tick();
  const restore = notice.action('restore-previous');
  assert.ok(restore);
  await notice.notice().listeners.click({ target: restore });
  assert.equal(requests.length, 1);
  assert.deepEqual(Array.from(requests[0].choices, choice => choice.value), ['cancel', 'restore']);
  assert.match(requests[0].message, /saved, idle Overleaf tabs are refreshed/);
  assert.equal(notice.calls.includes('codex-overleaf/consent-update-rollback'), false);

  await notice.settings.restore.listeners.click();
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(notice.calls.includes('codex-overleaf/consent-update-rollback'), false);

  answer = 'restore';
  await notice.notice().listeners.click({ target: notice.action('restore-previous') });
  assert.equal(notice.calls.filter(type => type === 'codex-overleaf/consent-update-rollback').length, 1);
});

test('the header connection badge draws the alert icon instead of an invisible text glyph', () => {
  let button;
  const actions = { querySelector: () => null, prepend(node) { button = node; } };
  const context = { document: { createElement: element } };
  context.window = context;
  context.CodexOverleafPanelIcons = require('../extension/src/shared/panelIcons');
  vm.runInNewContext(source('content/panelRenderer'), context);
  context.CodexOverleafPanelRenderer.setBadge({ querySelector: () => actions }, { type: 'update', tooltip: 'Local connection needs attention' });
  assert.match(button.innerHTML, /^<svg class="codex-glyph"/);
  assert.equal(button.textContent, '');
  assert.equal(button.dataset.tone, 'warn');
});
