(function initPopup() {
  'use strict';

  // Keep only copy produced by this popup eligible for a language refresh.
  const popupCopyPairs = new Map();
  let newSiteCopyNodes = [];

  const popupScriptUrl = document.currentScript?.src || chrome.runtime.getURL('src/popup.js');
  ensureMinimalPopupShell();
  const CodexOverleafCompatibility = window.CodexOverleafCompatibility;
  const isManagedInstall = chrome.runtime.getManifest()?.background?.service_worker === 'bootstrap/background.js'
    || window.__CODEX_OVERLEAF_RUNTIME_PREFIX__ === 'runtime/';
  let installIdentity = { managed: isManagedInstall };
  const DEFAULT_INSTALL_COMMAND = isManagedInstall ? '' : CodexOverleafCompatibility?.buildInstallCommand?.(
    undefined,
    undefined,
    getCurrentExtensionId()
  ) || 'curl -fsSL https://raw.githubusercontent.com/Ghqqqq/codex-overleaf-link/main/install.sh | bash -s -- --extension-id <chrome-extension-id>';
  const launcherToggle = document.getElementById('launcher-toggle');
  const status = document.getElementById('status');
  const connectionToggle = document.getElementById('connection-toggle');
  const connectionDetails = document.getElementById('connection-details');
  const connectionLabel = document.getElementById('connection-label');
  const compatStatusIcon = document.getElementById('compat-status-icon');
  const extensionVersionLabel = document.getElementById('extension-version');
  const nativeVersionLabel = document.getElementById('native-version');
  const nativeInstall = document.getElementById('native-install');
  const nativeStatusMessage = document.getElementById('native-status-message');
  const installCommand = document.getElementById('install-command');
  const copyInstallCommand = document.getElementById('copy-install-command');
  const copyFeedback = document.getElementById('copy-feedback');
  let activeOverleafTab = null;
  let currentInstallCommand = DEFAULT_INSTALL_COMMAND;
  let lastCompatibility = null;
  let launcherVisible = false;
  let launcherReady = false;
  let tabActionCopyNodes = [];
  const OVERLEAF_PROJECTS_URL = 'https://www.overleaf.com/project';

  installCommand.textContent = currentInstallCommand;
  setVersionStatus({ status: 'checking', extensionVersion: getExtensionCompatibilityMetadata().version });

  connectionToggle.addEventListener('click', () => {
    connectionDetails.hidden = !connectionDetails.hidden;
    connectionToggle.setAttribute('aria-expanded', String(!connectionDetails.hidden));
  });

  launcherToggle.addEventListener('change', async () => {
    const desired = launcherToggle.checked;
    launcherToggle.disabled = true;
    setLauncherStatus('');
    try {
      const tab = await getActiveOverleafProjectTab();
      if (!tab?.id) throw new Error(utx('Open an Overleaf project tab first.', '请先打开 Overleaf 项目页。'));
      activeOverleafTab = tab;
      const before = await chrome.tabs.sendMessage(tab.id, { type: 'codex-overleaf/get-panel-state' });
      if (typeof before?.launcherVisible !== 'boolean') {
        throw new Error(utx('Refresh the Overleaf tab, then reopen this popup.', '请刷新 Overleaf 页面，再打开此弹窗。'));
      }
      // Keep the existing visibility contract. Do not open or close the panel.
      if (before.launcherVisible !== desired) {
        const response = await chrome.tabs.sendMessage(tab.id, { type: 'codex-overleaf/toggle-launcher' });
        if (response?.ok === false) throw new Error(response.error?.message || response.error
          || utx('The side button could not be changed.', '侧边入口设置未能修改。'));
      }
      const after = await chrome.tabs.sendMessage(tab.id, { type: 'codex-overleaf/get-panel-state' });
      if (typeof after?.launcherVisible !== 'boolean' || after.launcherVisible !== desired) {
        throw new Error(utx('The side button state could not be confirmed. Reopen this popup to retry.',
          '未能确认侧边入口状态，请重新打开此弹窗后重试。'));
      }
      launcherVisible = after.launcherVisible;
      launcherReady = true;
    } catch (error) {
      launcherReady = false;
      setLauncherStatus(error?.message || utx('Refresh the Overleaf tab and try again.', '请刷新 Overleaf 页面后重试。'), true);
    } finally {
      launcherToggle.checked = launcherVisible;
      launcherToggle.disabled = !launcherReady;
    }
  });

  copyInstallCommand.addEventListener('click', async () => {
    if (!currentInstallCommand) return;
    copyInstallCommand.disabled = true;
    copyFeedback.hidden = true;
    try {
      await navigator.clipboard.writeText(currentInstallCommand);
      copyInstallCommand.textContent = utx('Copied', '已复制');
      setTimeout(() => { copyInstallCommand.textContent = utx('Copy install command', '复制安装命令'); }, 1400);
    } catch (_error) {
      copyFeedback.textContent = utx('Copy failed. Select the command above to copy it.', '复制失败，可选中上方命令复制。');
      copyFeedback.hidden = false;
    } finally {
      copyInstallCommand.disabled = !currentInstallCommand;
    }
  });

  initPopupState();
  scheduleConsentUpdateUi();

  // Older managed installations keep their bootstrap HTML across runtime
  // updates. Upgrade only this popup's shell, leaving runtime behavior shared.
  function ensureMinimalPopupShell() {
    document.documentElement.classList.add('popup-minimal-root');
    document.body.classList.add('popup-minimal');
    if (!document.getElementById('launcher-toggle')) {
      const shell = document.createElement('div');
      shell.innerHTML = "<main id=\"popup-shell\">\n  <header class=\"popup-header\">\n    <img id=\"brand-icon\" class=\"popup-icon\" src=\"assets/icons/icon128.png\" width=\"32\" height=\"32\" alt=\"\">\n    <div class=\"popup-brand\">\n      <h1>Codex Overleaf Link</h1>\n      <button id=\"connection-toggle\" class=\"connection-toggle\" type=\"button\" aria-expanded=\"false\" aria-controls=\"connection-details\">\n        <span id=\"compat-status-icon\" class=\"status-icon pending\" aria-hidden=\"true\"></span>\n        <span id=\"connection-label\">Checking connection...</span>\n        <span class=\"connection-chevron\" aria-hidden=\"true\"></span>\n      </button>\n    </div>\n  </header>\n  <section id=\"connection-details\" class=\"connection-details\" aria-label=\"Version details\" hidden>\n    <dl id=\"version-pair\">\n      <div><dt id=\"extension-version-label\">Extension</dt><dd id=\"extension-version\">Unknown</dd></div>\n      <div><dt>Native Host</dt><dd id=\"native-version\">Checking...</dd></div>\n    </dl>\n  </section>\n  <label class=\"launcher-setting\" for=\"launcher-toggle\">\n    <span class=\"launcher-copy\">\n      <strong id=\"launcher-label\">Show Codex side button</strong>\n      <small id=\"launcher-description\">When the panel is closed</small>\n    </span>\n    <input id=\"launcher-toggle\" class=\"launcher-toggle\" type=\"checkbox\" aria-describedby=\"launcher-description\" disabled>\n  </label>\n  <p id=\"status\" class=\"popup-note\" role=\"status\" aria-live=\"polite\" hidden></p>\n  <section id=\"native-install\" class=\"install\" aria-labelledby=\"native-install-title\" hidden>\n    <strong id=\"native-install-title\">Native host attention required</strong>\n    <p id=\"native-status-message\"></p>\n    <code id=\"install-command\"></code>\n    <button id=\"copy-install-command\" class=\"copy-command\" type=\"button\">Copy install command</button>\n    <p id=\"copy-feedback\" class=\"copy-feedback\" role=\"status\" hidden></p>\n  </section>\n</main>";
      for (const element of Array.from(document.body.children)) {
        if (element.tagName !== 'SCRIPT') element.remove();
      }
      document.body.prepend(shell.firstElementChild);
    }
    document.getElementById('brand-icon').src = chrome.runtime.getURL('assets/icons/icon128.png');
    let stylesheet = document.getElementById('popup-styles');
    if (!stylesheet) {
      stylesheet = document.createElement('link');
      stylesheet.id = 'popup-styles';
      stylesheet.rel = 'stylesheet';
      document.head.append(stylesheet);
    }
    stylesheet.href = new URL('../styles/popup.css', popupScriptUrl).href;
  }

  async function initPopupState() {
    try {
      const stored = await chrome.storage.local.get(['codexOverleafGlobalPrefsV1', 'codexOverleafPrefs']);
      applyPopupPreferences(stored.codexOverleafGlobalPrefsV1?.values || stored.codexOverleafPrefs || {});
    } catch (_error) { applyPopupPreferences({}); }
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes.codexOverleafGlobalPrefsV1?.newValue?.values) {
        applyPopupPreferences(changes.codexOverleafGlobalPrefsV1.newValue.values);
      }
    });
    await Promise.all([checkNativeHost(), refreshPanelButtonState(), offerNewSites()]);
  }

  // A runtime update can list an Overleaf site the install did not grant.
  // Chrome only grants it from a click here; nothing changes until then.
  async function offerNewSites() {
    if (!chrome.permissions?.contains || !chrome.permissions?.request) return;
    let matches = [];
    try {
      const url = new URL('../runtime-manifest.json', popupScriptUrl).href;
      matches = (await (await fetch(url, { cache: 'no-store' })).json()).matches || [];
    } catch (_error) { return; }
    const missing = [];
    for (const value of matches) {
      if (!/^https:\/\/(?:[a-z0-9-]+\.)*overleaf\.com\/project(?:\/\*)?$/.test(value)) continue;
      if (!(await chrome.permissions.contains({ origins: [value] }).catch(() => true))) missing.push(value);
    }
    if (!missing.length) return;
    const hosts = [...new Set(missing.map(value => new URL(value.replace(/\*$/, '')).host))];
    const section = document.createElement('section');
    section.className = 'install';
    section.dataset.newSites = '';
    const title = document.createElement('strong');
    title.textContent = utx('This version supports another Overleaf site', '这一版支持新的 Overleaf 站点');
    const detail = document.createElement('p');
    detail.textContent = utx(`Allow access to ${hosts.join(', ')} to use Codex there. Chrome will ask you to confirm.`,
      `允许访问 ${hosts.join('、')} 后即可在那里使用 Codex，Chrome 会请你确认。`);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-command';
    button.textContent = utx('Allow', '允许');
    button.addEventListener('click', async () => {
      const granted = await chrome.permissions.request({ origins: missing }).catch(() => false);
      if (granted) section.remove();
    });
    newSiteCopyNodes = [title, detail, button];
    section.append(title, detail, button);
    document.getElementById('popup-shell')?.append(section);
  }

  function applyPopupPreferences(preferences) {
    document.documentElement.lang = preferences.locale === 'zh' ? 'zh-CN' : 'en';
    // The popup is not beside an Overleaf editor, so "Match Overleaf" follows the system.
    document.documentElement.dataset.popupTheme = preferences.theme === 'overleaf' ? 'auto'
      : ['light', 'dark', 'auto'].includes(preferences.theme) ? preferences.theme : 'dark';
    document.getElementById('launcher-label').textContent = utx('Show Codex side button', '显示 Codex 侧边入口');
    document.getElementById('launcher-description').textContent = utx('When the panel is closed', '面板关闭时显示');
    document.getElementById('extension-version-label').textContent = utx('Extension', '扩展');
    document.getElementById('native-install-title').textContent = utx('Local connection needs attention', '本地连接需要处理');
    connectionDetails.setAttribute('aria-label', utx('Version details', '版本信息'));
    connectionToggle.title = utx('Show or hide version details', '展开或收起版本信息');
    copyInstallCommand.textContent = utx('Copy install command', '复制安装命令');
    [status, copyFeedback, ...newSiteCopyNodes, ...tabActionCopyNodes].forEach(refreshPopupCopy);
    if (lastCompatibility) {
      setVersionStatus(lastCompatibility);
      if (!nativeInstall.hidden) showNativeInstallGuide(lastCompatibility);
    }
  }

  function setLauncherStatus(message, failed = false) {
    status.textContent = message;
    status.hidden = !message;
    status.setAttribute('role', failed ? 'alert' : 'status');
  }

  async function refreshPanelButtonState() {
    launcherReady = false;
    launcherToggle.disabled = true;
    setTabAction('');
    try {
      const tab = await getActiveOverleafProjectTab();
      activeOverleafTab = tab;
      if (!tab?.id) {
        setLauncherStatus(utx('Open an Overleaf project to change this preference.', '打开 Overleaf 项目页后可设置侧边入口。'));
        if (!(await isActiveTabOnOverleaf())) setTabAction('open-overleaf');
        return;
      }
      const response = await chrome.tabs.sendMessage(tab.id, { type: 'codex-overleaf/get-panel-state' });
      if (typeof response?.launcherVisible !== 'boolean') throw new Error('Panel state unavailable');
      launcherVisible = response.launcherVisible;
      launcherReady = true;
      launcherToggle.checked = launcherVisible;
      launcherToggle.disabled = false;
      setLauncherStatus('');
    } catch (_error) {
      // Tabs opened before install (or before an update) run no panel until reloaded.
      setLauncherStatus(utx('The panel is not running in this tab yet. Refresh the tab to load it.',
        '此标签页还没有运行面板。刷新标签页即可加载。'));
      if (activeOverleafTab?.id) setTabAction('refresh', activeOverleafTab);
    }
  }

  async function isActiveTabOnOverleaf() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return /^https:\/\/(?:[a-z0-9-]+\.)*overleaf\.com(?:[/?#]|$)/i.test(String(tab?.url || ''));
    } catch (_error) {
      return false;
    }
  }

  // One action under the note: reload an Overleaf tab that has no panel, or
  // open Overleaf from any other tab. The popup closes once it has acted.
  function setTabAction(kind, tab) {
    document.getElementById('popup-tab-action')?.remove();
    tabActionCopyNodes = [];
    if (!kind) return;
    const wrap = document.createElement('div');
    wrap.id = 'popup-tab-action';
    wrap.className = 'popup-tab-action';
    wrap.style.padding = '0 18px 12px';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-command';
    button.dataset.popupTabAction = kind;
    button.textContent = kind === 'refresh'
      ? utx('Refresh this tab', '刷新此标签页')
      : utx('Open Overleaf', '打开 Overleaf');
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        if (kind === 'refresh') await chrome.tabs.reload(tab.id);
        else await chrome.tabs.create({ url: OVERLEAF_PROJECTS_URL });
        window.close();
      } catch (_error) {
        button.disabled = false;
      }
    });
    tabActionCopyNodes = [button];
    wrap.append(button);
    status.insertAdjacentElement('afterend', wrap);
  }

  async function getActiveOverleafProjectTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab?.id && isOverleafProjectUrl(tab.url) ? tab : null;
  }

  function isOverleafProjectUrl(url) {
    return /^https:\/\/(?:(?:www|cn)\.)?overleaf\.com\/project\//.test(String(url || ''));
  }

  async function checkNativeHost() {
    await readInstallIdentity();
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'codex-overleaf/native-request',
        payload: {
          id: crypto.randomUUID(),
          method: 'bridge.ping',
          params: CodexOverleafCompatibility?.buildBridgePingParams?.(getExtensionCompatibilityMetadata()) || {}
        }
      });
      const compatibility = evaluateNativeCompatibility(response);
      setVersionStatus(compatibility);
      if (getCompatibilityClassification(compatibility) === 'compatible') {
        nativeInstall.hidden = true;
        return;
      }
      showNativeInstallGuide(compatibility);
    } catch (_error) {
      const compatibility = {
        status: 'native_missing', classification: 'incompatible',
        installCommand: DEFAULT_INSTALL_COMMAND, updateCommand: DEFAULT_INSTALL_COMMAND,
        extensionVersion: getExtensionCompatibilityMetadata().version
      };
      setVersionStatus(compatibility);
      showNativeInstallGuide(compatibility);
    }
  }

  async function readInstallIdentity() {
    if (!isManagedInstall) return;
    try {
      const response = await fetch(chrome.runtime.getURL('.codex-overleaf-managed-extension.json'));
      const marker = response.ok ? await response.json() : null;
      if (marker?.managedBy === 'codex-overleaf-link' && marker.kind === 'extension'
        && marker.installIdentity?.extensionId === getCurrentExtensionId()) {
        installIdentity = { ...marker.installIdentity, managed: true };
      }
    } catch (_) { /* Older markers cannot prove the original root or browser. */ }
  }

  function showNativeInstallGuide(compatibility = {}) {
    nativeInstall.hidden = false;
    currentInstallCommand = getCompatibilityUpdateCommand(compatibility);
    installCommand.textContent = currentInstallCommand;
    copyInstallCommand.disabled = !currentInstallCommand;
    nativeStatusMessage.textContent = !currentInstallCommand && isManagedInstall
      ? utx('Repair this Managed installation using its original managed root, browser and extension ID. Rerun the original install-managed command with those parameters.',
        '修复此托管安装需要原管理根目录、浏览器和扩展 ID。请使用这些原参数重新运行 install-managed 安装命令。')
      : getNativeStatusMessage(compatibility.status, getCompatibilityClassification(compatibility))
        + ((compatibility.native?.platform || installIdentity.platform) === 'win32' && isManagedInstall
          ? utx(' Run the command in PowerShell.', ' 请在 PowerShell 中运行该命令。') : '');
  }

  function evaluateNativeCompatibility(response) {
    if (CodexOverleafCompatibility?.evaluateNativeCompatibility) {
      return CodexOverleafCompatibility.evaluateNativeCompatibility(response, getExtensionCompatibilityMetadata());
    }
    return response?.ok
      ? {
          status: 'ok',
          classification: 'compatible',
          native: response.result,
          nativeVersion: response.result?.version,
          currentNativeVersion: response.result?.version,
          installCommand: DEFAULT_INSTALL_COMMAND,
          updateCommand: DEFAULT_INSTALL_COMMAND,
          extensionVersion: getExtensionCompatibilityMetadata().version
        }
      : {
          status: 'native_missing',
          classification: 'incompatible',
          native: response,
          installCommand: DEFAULT_INSTALL_COMMAND,
          updateCommand: DEFAULT_INSTALL_COMMAND,
          extensionVersion: getExtensionCompatibilityMetadata().version
        };
  }

  function setVersionStatus(compatibility = {}) {
    lastCompatibility = compatibility;
    const pending = compatibility.status === 'checking';
    const classification = pending ? 'pending' : getCompatibilityClassification(compatibility);
    const extensionVersion = compatibility.extensionVersion || getExtensionCompatibilityMetadata().version;
    const nativeVersion = compatibility.currentNativeVersion || compatibility.nativeVersion || compatibility.native?.version;
    extensionVersionLabel.textContent = formatVersion(extensionVersion);
    nativeVersionLabel.textContent = pending ? utx('Checking...', '正在检查...') : formatVersion(nativeVersion);
    let label = utx('Update required', '需要更新');
    if (pending) label = utx('Checking connection...', '正在检查连接...');
    else if (classification === 'compatible') label = utx('Connected', '已连接');
    else if (classification === 'update-available') label = utx('Update available', '有可用更新');
    else if (compatibility.status === 'native_missing') label = utx('Not connected', '未连接');
    else if (compatibility.status === 'native_unhealthy') label = utx('Needs attention', '需要处理');
    connectionLabel.textContent = label;
    connectionToggle.setAttribute('aria-label', label + '. ' + utx('Version details', '版本信息'));
    compatStatusIcon.textContent = '';
    compatStatusIcon.className = 'status-icon ' + classification;
    compatStatusIcon.title = label;
    compatStatusIcon.dataset.status = classification;
  }

  function getExtensionCompatibilityMetadata() {
    return {
      version: CodexOverleafCompatibility?.BUILD_TARGET_VERSION ||
        chrome.runtime.getManifest?.().version ||
        '',
      extensionId: getCurrentExtensionId(),
      ...(isManagedInstall ? { installIdentity } : {})
    };
  }

  function getCurrentExtensionId() {
    return typeof chrome === 'object' && chrome?.runtime?.id
      ? chrome.runtime.id
      : '';
  }

  function getCompatibilityClassification(compatibility = {}) {
    const classification = compatibility.classification || compatibility.status;
    switch (classification) {
      case 'compatible':
      case 'update-available':
      case 'incompatible':
        return classification;
      case 'ok':
        return 'compatible';
      default:
        return 'incompatible';
    }
  }

  function getCompatibilityUpdateCommand(compatibility = {}) {
    return CodexOverleafCompatibility?.buildInstallCommand?.(
      compatibility.recommendedVersion || CodexOverleafCompatibility.BUILD_TARGET_VERSION,
      compatibility.native?.platform || compatibility.platform,
      getCurrentExtensionId(),
      installIdentity
    ) || (isManagedInstall ? '' : compatibility.updateCommand || compatibility.installCommand || DEFAULT_INSTALL_COMMAND);
  }

  function getStatusIconText(classification) {
    switch (classification) {
      case 'compatible':
        return '';
      case 'update-available':
        return '';
      default:
        return '';
    }
  }

  function getCompatibilityStatusTitle(classification) {
    switch (classification) {
      case 'compatible':
        return 'Native host compatible';
      case 'update-available':
        return 'Native host update available';
      default:
        return 'Native host incompatible';
    }
  }

  function formatVersion(version) {
    const value = String(version || '').trim();
    if (!value) {
      return utx('Unknown', '未知');
    }
    return value.startsWith('v') ? value : `v${value}`;
  }

  function getNativeStatusMessage(statusValue, classification) {
    if (classification === 'update-available') {
      return utx('An update is available for the local bridge. Run the command below, then reload the extension.',
        '本地桥接程序有可用更新。运行下方命令后重新加载扩展。');
    }
    switch (statusValue) {
      case 'native_too_old':
        return utx('Update the local bridge with the command below, then reload the extension.',
          '运行下方命令更新本地桥接程序，然后重新加载扩展。');
      case 'protocol_unsupported':
        return utx('The extension and local bridge use different protocols. Update both components together.',
          '扩展与本地桥接程序的协议不匹配，请一并更新。');
      case 'extension_too_old':
        return utx('Update the Chrome extension before running Codex.', '运行 Codex 前需要更新 Chrome 扩展。');
      case 'native_unhealthy':
        return utx('The local bridge is connected, but Codex needs attention. Check diagnostics in the side panel.',
          '本地桥接已连接，Codex 状态需要处理。请查看侧边栏中的诊断。');
      case 'native_missing':
        return utx('Run this command in Terminal, then reload the extension.', '在终端运行下方命令，然后重新加载扩展。');
      default:
        return utx('Update the local bridge with the command below, then reload the extension.',
          '运行下方命令更新本地桥接程序，然后重新加载扩展。');
    }
  }

  function scheduleConsentUpdateUi() {
    const start = () => {
      if (typeof document.querySelector !== 'function') return;
      document.querySelector('.updates')?.remove();
      document.body?.classList?.remove('consent-update-focus');
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      Promise.resolve().then(start);
    }
  }

  function ensureUpdateSection() {
    let section = document.querySelector('.updates');
    if (!section) {
      section = document.createElement('section');
      section.className = 'updates';
      section.setAttribute('aria-label', 'Stable updates');
      (nativeInstall || status).insertAdjacentElement('afterend', section);
    }
    section.classList.add('consent-updates');
    section.replaceChildren();
    return section;
  }

function openUpdateCenter(action = '') {
  const url = new URL(chrome.runtime.getURL('bootstrap/update.html'));
  if (action) url.searchParams.set('action', action);
  const opened = window.open(
    url.href,
    'codex-overleaf-update-center',
    'popup,width=420,height=540,resizable=yes,scrollbars=yes'
  );
  if (opened) {
    opened.focus();
    return;
  }
  window.location.assign(url.href);
}

async function sendConsentAction(action) {
  if (action === 'install' || action === 'retry' || action === 'center') {
    openUpdateCenter(action === 'center' ? '' : action);
    action = 'get';
  }
  const type = {
      get: 'codex-overleaf/consent-update-get-state',
      check: 'codex-overleaf/consent-update-check',
      install: 'codex-overleaf/consent-update-install',
      later: 'codex-overleaf/consent-update-later',
      dismiss: 'codex-overleaf/consent-update-dismiss',
      retry: 'codex-overleaf/consent-update-check'
    }[action];
    const response = await chrome.runtime.sendMessage({ type });
    if (!response?.ok) {
      const error = new Error(response?.error?.message || 'Update action failed.');
      error.code = response?.error?.code || 'update_failed';
      throw error;
    }
    return response.result;
  }

  function failedUpdateView(view, error) {
    return {
      ...(view || {}),
      state: {
        ...(view?.state || {}),
        state: 'failed',
        code: error?.code || 'update_failed',
        message: error?.message || 'Update failed.'
      },
      progress: { value: 0, determinate: true, phase: 'failed' },
      actions: { retry: true }
    };
  }

  function renderUpdateSection(section, view = {}, options = {}) {
    const focusedAction = document.activeElement?.dataset?.updateAction || '';
    const state = view?.state || { state: 'idle' };
    const progress = view?.progress || { value: 0, determinate: true, phase: 'idle' };
    const copy = getUpdateCopy(state, view);
    const stateName = state.state || 'idle';
    const focusMode = Boolean(
      options.busyAction === 'install' ||
      view.execution ||
      ['committed', 'rolled_back', 'failed'].includes(stateName)
    );
    section.classList.toggle('is-quiet', stateName === 'idle');
    section.classList.toggle('is-offer', stateName === 'update_available');
    section.classList.toggle('is-focus', focusMode);
    section.classList.toggle('is-result', ['committed', 'rolled_back', 'failed'].includes(stateName));
    document.body.classList.toggle('consent-update-focus', focusMode);
    const card = document.createElement('div');
    card.className = 'consent-update-card state-' + stateName;

    const head = document.createElement('div');
    head.className = 'consent-update-head';
    const title = document.createElement('strong');
    title.textContent = copy.title;
    const version = document.createElement('span');
    version.textContent = copy.version;
    head.append(title, version);

    const route = document.createElement('div');
    route.className = 'consent-update-route';
    const currentVersion = state.currentVersion ? 'v' + state.currentVersion : '';
    const latestVersion = state.latestVersion ? 'v' + state.latestVersion : '';
    route.textContent = currentVersion && latestVersion && currentVersion !== latestVersion
      ? currentVersion + ' → ' + latestVersion
      : latestVersion || currentVersion;

    const detail = document.createElement('p');
    detail.className = 'consent-update-detail';
    detail.textContent = copy.detail;

    const progressEl = document.createElement('div');
    progressEl.className = 'consent-update-progress' + (progress.determinate ? '' : ' is-indeterminate');
    progressEl.setAttribute('role', 'progressbar');
    progressEl.setAttribute('aria-label', copy.phase);
    progressEl.setAttribute('aria-valuemin', '0');
    progressEl.setAttribute('aria-valuemax', '100');
    progressEl.setAttribute('aria-valuetext', copy.phase);
    if (progress.determinate) progressEl.setAttribute('aria-valuenow', String(progress.value || 0));
    const progressFill = document.createElement('span');
    progressFill.style.width = Math.max(0, Math.min(100, Number(progress.value || 0))) + '%';
    progressEl.append(progressFill);

    const phase = document.createElement('div');
    phase.className = 'consent-update-phase';
    phase.textContent = copy.phase;
    const showPhaseText = Boolean(copy.phase && copy.phase !== copy.detail);
    const steps = createUpdateSteps(stateName);
    const footnote = createUpdateFootnote(stateName);

    const actions = document.createElement('div');
    actions.className = 'consent-update-actions';
    for (const action of getVisibleActions(view, options.busyAction)) {
      const actionButton = document.createElement('button');
      actionButton.type = 'button';
      actionButton.dataset.updateAction = action.id;
      actionButton.className = action.primary ? 'update-primary' : 'update-secondary';
      actionButton.textContent = action.label;
      actionButton.disabled = Boolean(options.busyAction) || action.disabled;
      actions.append(actionButton);
    }

    const live = document.createElement('div');
    live.className = 'consent-update-live';
    live.setAttribute('aria-live', 'polite');
    live.textContent = ['committed', 'rolled_back', 'failed'].includes(state.state) ? copy.phase : '';

    card.append(head);
    if ((focusMode || stateName === 'update_available') && route.textContent) card.append(route);
    card.append(detail);
    if (!['idle', 'update_available'].includes(state.state) || options.busyAction === 'check') {
      card.append(progressEl);
      if (showPhaseText) card.append(phase);
    }
    if (steps) card.append(steps);
    if (footnote) card.append(footnote);
    card.append(actions, live);
    if (state.state === 'failed' && (state.code || state.message)) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = utx('Technical details', '技术详情');
      const code = document.createElement('code');
      code.textContent = [state.code, formatUpdateFailure(state)].filter(Boolean).join(': ');
      details.append(summary, code);
      card.append(details);
    }
    section.replaceChildren(card);
    if (focusedAction) {
      section.querySelector('[data-update-action="' + focusedAction + '"]:not(:disabled)')?.focus();
    }
  }

  function createUpdateSteps(state) {
    const activeIndex = {
      downloading: 0,
      staged: 1,
      waiting_for_idle: 1,
      applying: 2,
      awaiting_health: 2,
      committed: 3,
      rolled_back: 2
    }[state];
    if (!Number.isInteger(activeIndex)) return null;
    const labels = [
      utx('Download and verify', '下载并验证'),
      utx('Wait for a safe point', '等待安全时机'),
      utx('Restart and health check', '重启并健康检查')
    ];
    const list = document.createElement('ol');
    list.className = 'consent-update-steps';
    labels.forEach((label, index) => {
      const item = document.createElement('li');
      const status = state === 'committed'
        ? 'done'
        : state === 'rolled_back' && index === 2
          ? 'error'
          : index < activeIndex
            ? 'done'
            : index === activeIndex
              ? 'active'
              : 'pending';
      item.className = 'is-' + status;
      const marker = document.createElement('span');
      marker.className = 'consent-update-step-marker';
      marker.textContent = String(index + 1);
      const text = document.createElement('span');
      text.textContent = label;
      item.append(marker, text);
      list.append(item);
    });
    return list;
  }

  function createUpdateFootnote(state) {
    if (!['downloading', 'staged', 'waiting_for_idle', 'applying', 'awaiting_health'].includes(state)) return null;
    const note = document.createElement('p');
    note.className = 'consent-update-footnote';
    note.textContent = ['applying', 'awaiting_health'].includes(state)
      ? utx('This popup may close briefly while the extension restarts.', '扩展重启时此窗口可能会短暂关闭。')
      : utx('You can close this popup. The update continues in the background.', '可以关闭此窗口，更新会在后台继续。');
    return note;
  }

  function getVisibleActions(view = {}, busyAction = '') {
    const state = view.state?.state || 'idle';
    if (busyAction) {
      return [{ id: busyAction, label: getBusyLabel(busyAction), primary: true, disabled: true }];
    }
    if (state === 'update_available') {
      return [
        { id: 'later', label: utx('Later', '稍后提醒'), primary: false },
        { id: 'install', label: utx('Update now', '立即更新'), primary: true }
      ];
    }
    if (['staged', 'waiting_for_idle'].includes(state)) {
      return [{ id: 'later', label: utx('Later', '稍后提醒'), primary: false }];
    }
    if (['downloading', 'applying', 'awaiting_health', 'checking'].includes(state)) return [];
    if (state === 'committed') {
      return [{ id: 'dismiss', label: utx('Done', '完成'), primary: true }];
    }
    if (['failed', 'rolled_back'].includes(state)) {
      return [{ id: 'retry', label: utx('Retry', '重试'), primary: true }];
    }
    return [{ id: 'check', label: utx('Check latest', '检查更新'), primary: false }];
  }

  function getBusyLabel(action) {
    return {
      check: utx('Checking...', '正在检查...'),
      retry: utx('Checking...', '正在检查...'),
      install: utx('Starting update...', '正在启动更新...'),
      later: utx('Saving...', '正在保存...')
      , dismiss: utx('Closing...', '正在关闭...')
    }[action] || utx('Working...', '处理中...');
  }

  function getUpdateCopy(state, view) {
    const current = state.currentVersion ? 'v' + state.currentVersion : '';
    const latest = state.latestVersion ? 'v' + state.latestVersion : '';
    const blocker = formatBlocker(state.blocker);
    const map = {
      idle: [utx('Updates', '更新'), utx('Up to date', '已是最新版'), utx('Signed stable channel.', '签名稳定版通道。')],
      checking: [utx('Checking for updates', '正在检查更新'), '', utx('Checking the latest signed stable release', '正在检查最新签名稳定版本')],
      update_available: [utx('Update available', '发现新版本'), latest, view.snoozed ? utx('Reminder paused. Update remains ready here.', '提醒已暂停，仍可随时从这里更新。') : utx('Signed stable update for the extension and Native Host.', '扩展与 Native Host 的签名稳定更新。')],
      downloading: [utx('Downloading update', '正在下载更新'), latest, utx('Downloading and verifying the coordinated update', '正在下载并验证协调更新')],
      staged: [utx('Update ready', '更新已就绪'), latest, utx('Verified and ready to install at a safe point.', '已完成验证，将在安全时机安装。')],
      waiting_for_idle: [utx('Waiting for a safe point', '正在等待安全时机'), latest, blocker],
      applying: [utx('Installing update', '正在安装更新'), latest, utx('Installing extension and Native Host', '正在安装扩展与 Native Host')],
      awaiting_health: [utx('Checking updated components', '正在检查更新后的组件'), latest, utx('Restarting and checking both components', '正在重启并检查两个组件')],
      committed: [utx('Update complete', '更新完成'), latest || current, utx('Extension and Native Host are healthy.', '扩展与 Native Host 均运行正常。')],
      rolled_back: [utx('Previous version restored', '已恢复上一版本'), current, utx('Health check failed, so the previous coordinated pair was restored.', '健康检查失败，已恢复上一组协调版本。')],
      failed: [utx('Update could not continue', '更新无法继续'), latest, formatUpdateFailure(state) || utx('Check the details and retry.', '请查看详情后重试。')]
    };
    const value = map[state.state] || map.idle;
    return { title: value[0], version: value[1], detail: value[2], phase: value[2] };
  }

  function formatUpdateFailure(state = {}) {
    const code = String(state.code || '');
    if (code === 'update_recovery_pending') return utx('The update result is being checked. Recovery has not been confirmed.', '正在确认更新结果，恢复状态尚未确认。');
    if (['update_bootstrap_health_timeout', 'update_bootstrap_reload_failed'].includes(code)) return utx('The updated startup components did not finish restarting and confirming. Check recovery before retrying.', '更新后的启动组件未能完成重启和确认，请先检查恢复状态。');
    if (['update_bootstrap_source_mismatch', 'update_bootstrap_source_version_mismatch'].includes(code)) return utx('The installed startup files do not match a supported update source. Restore the previous version in Settings, or reinstall once.', '已安装的启动文件与支持的升级来源不一致。请在设置中恢复到上一版本，或重新安装一次。');
    if (['update_bootstrap_record_missing', 'update_bootstrap_record_invalid', 'update_bootstrap_backup_mismatch', 'update_bootstrap_already_restoring'].includes(code)) return utx('The startup recovery material could not be confirmed. The update result remains unconfirmed.', '尚未确认启动组件的恢复材料有效，更新结果仍待确认。');
    if (['update_bootstrap_confirmation_pending', 'update_bootstrap_native_restart_required'].includes(code)) return utx('Waiting for the updated startup components and Native Host to finish restarting and confirming.', '正在等待更新后的启动组件和本机服务完成重启及确认。');
    if (code === 'update_bootstrap_monitor_unavailable') return utx('The update recovery monitor could not start. Check recovery before retrying.', '更新恢复监护程序未能启动，请先检查恢复状态。');
    if (['update_bootstrap_transaction_mismatch', 'update_bootstrap_transaction_invalid'].includes(code)) return utx('The startup update transaction could not be matched. Check recovery before retrying.', '未能匹配启动组件的更新事务，请先检查恢复状态。');
    if (code.startsWith('update_bootstrap_')) return utx('The startup update package or installed files could not be verified. Check recovery before retrying.', '无法验证启动组件更新包或已安装文件，请先检查恢复状态。');
    if (['update_health_failed', 'update_request_failed', 'update_failed'].includes(code)) return utx('The updated components could not be confirmed. Check recovery before retrying.', '尚未确认更新后的组件正常，请先检查恢复状态。');
    return state.message || '';
  }

  function formatBlocker(blocker) {
    const labels = {
      unsaved: utx('Overleaf has not confirmed that this document is saved.', 'Overleaf 尚未确认当前文档已保存。'),
      active_run: utx('A Codex task is still running.', 'Codex 任务仍在运行。'),
      cancelling: utx('Cancellation is still settling.', '取消操作仍在收尾。'),
      storage_write: utx('Extension state is still being saved.', '扩展状态仍在保存。'),
      review_action: utx('Accept or Undo is still running.', '接受或撤销操作仍在进行。'),
      dialog_open: utx('A confirmation dialog is open.', '确认对话框仍处于打开状态。'),
      native_project_locked: utx('Native Host still holds a project lock.', 'Native Host 仍持有项目锁。'),
      native_run_active: utx('Native Host is still processing a task.', 'Native Host 仍在处理任务。'),
      overleaf_tab_required: utx('Open Overleaf (the project list or a project). The update installs once every open project is saved and idle.', '请打开 Overleaf（项目列表或任一项目）。所有已打开的项目都保存并空闲后，即会安装更新。')
    };
    return labels[blocker] || utx('Waiting until every Overleaf tab is saved and idle.', '正在等待所有 Overleaf 标签页完成保存并进入空闲状态。');
  }

  function refreshPopupCopy(element) {
    const pair = popupCopyPairs.get(element?.textContent);
    if (pair) element.textContent = utx(...pair);
  }

  function utx(english, chinese) {
    const pair = [english, chinese];
    popupCopyPairs.set(english, pair);
    popupCopyPairs.set(chinese, pair);
    const locale = document.documentElement?.lang || 'en';
    return /^zh\b/i.test(locale) ? chinese : english;
  }

  function injectConsentUpdateStyles() {
    if (document.getElementById('codex-overleaf-consent-update-styles')) return;
    const style = document.createElement('style');
    style.id = 'codex-overleaf-consent-update-styles';
    style.textContent = [
      'html { overflow:hidden; background:#171918; }',
      'body { width:344px; padding:16px; background:#171918; color:#eceeec; font-family:"Avenir Next","Segoe UI",sans-serif; }',
      'h1 { font-size:16px; letter-spacing:-.01em; }',
      '.version-status { color:#a8ada9; }',
      '.status-icon { min-width:10px; min-height:10px; width:10px; height:10px; box-shadow:0 0 0 3px rgba(255,255,255,.04); }',
      '.status-icon.compatible { background:#7fd58a; } .status-icon.update-available { background:#d7b96e; } .status-icon.incompatible { background:#d87972; }',
      '#open-panel { border-color:#39403c; background:#242825; color:#dfe4df; font-weight:600; }',
      '#status { color:#9ba19c; font-size:12px; }',
      '.consent-updates { margin-top:14px; padding-top:13px; border-top:1px solid #303431; }',
      '.consent-update-card { padding-top:1px; }',
      '.consent-update-head { display:flex; align-items:baseline; justify-content:space-between; gap:12px; }',
      '.consent-update-head strong { font-size:13px; color:#f0f2f0; } .consent-update-head span { color:#85d99a; font-size:11px; font-weight:700; }',
      '.consent-update-detail,.consent-update-phase { color:#a9aea9; font-size:12px; line-height:1.45; }',
      '.consent-update-progress { position:relative; height:4px; margin:12px 0 8px; overflow:hidden; border-radius:999px; background:#2c312e; }',
      '.consent-update-progress span { display:block; height:100%; border-radius:inherit; background:#4f9ee8; transition:width .25s ease; }',
      '.consent-update-progress.is-indeterminate span { width:42% !important; animation:consent-progress 1.25s ease-in-out infinite; }',
      '.consent-update-actions { display:flex; justify-content:flex-end; gap:8px; margin-top:12px; }',
      '.consent-update-actions button { width:auto; min-width:92px; margin:0; padding:7px 12px; font-weight:650; }',
      '.consent-update-actions .update-primary { border-color:#4a91d7; background:#3578bd; }',
      '.consent-update-actions .update-secondary { border-color:#3c433f; background:transparent; color:#d5dad6; }',
      '.consent-update-actions button:focus-visible { outline:2px solid #79b8f2; outline-offset:2px; }',
      '.consent-update-live { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); }',
      '.consent-update-card details { margin-top:10px; color:#a9aea9; font-size:11px; } .consent-update-card details code { background:#202320; color:#c9ceca; }',
      'body .consent-updates { margin-top:16px; padding:13px 0 0; border:0; border-top:1px solid #303733; border-radius:0; background:transparent; }',
      'body .consent-update-card { border:0; padding:0; background:transparent; box-shadow:none; }',
      'body .consent-updates.is-quiet .consent-update-card { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:6px 12px; }',
      'body .consent-updates.is-quiet .consent-update-detail { display:none; }',
      'body .consent-updates.is-quiet .consent-update-actions { grid-column:2; grid-row:1; margin:0; }',
      'body .consent-updates.is-quiet .consent-update-actions button { width:auto; min-width:0; padding:5px 9px; border-color:transparent; background:transparent; color:#aeb7b1; }',
      'body .consent-updates.is-offer, body .consent-updates.is-focus { padding-top:0; border-top:0; }',
      'body .consent-updates.is-offer .consent-update-card { padding:15px; border:1px solid #34433b; border-radius:12px; background:linear-gradient(145deg,#202622,#1b201d); box-shadow:0 12px 32px rgba(0,0,0,.16); }',
      'body.consent-update-focus { width:340px; min-height:340px; padding:20px; }',
      'body.consent-update-focus > .version-status, body.consent-update-focus > #open-panel, body.consent-update-focus > #status, body.consent-update-focus > .install { display:none !important; }',
      'body.consent-update-focus > h1 { margin-bottom:18px; }',
      'body.consent-update-focus .consent-updates { margin-top:0; padding:0; border:0; }',
      'body.consent-update-focus .consent-update-card { min-height:274px; padding:18px; border:1px solid #35443d; border-radius:14px; background:radial-gradient(circle at 95% 0,rgba(79,158,232,.12),transparent 42%),linear-gradient(150deg,#202522,#1a1e1c); box-shadow:0 18px 42px rgba(0,0,0,.24); }',
      '.consent-update-route { margin:9px 0 0; color:#d9e6dd; font:600 13px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing:-.02em; }',
      '.consent-update-steps { display:grid; gap:10px; margin:16px 0 0; padding:0; list-style:none; }',
      '.consent-update-steps li { display:grid; grid-template-columns:24px minmax(0,1fr); align-items:center; gap:9px; color:#8f9892; font-size:12px; }',
      '.consent-update-step-marker { display:inline-flex; width:22px; height:22px; align-items:center; justify-content:center; border:1px solid #3a413d; border-radius:999px; color:#89918c; font:700 10px/1 ui-monospace,monospace; }',
      '.consent-update-steps li.is-done { color:#aeb9b2; }',
      '.consent-update-steps li.is-done .consent-update-step-marker { border-color:#42694f; color:#8bd79e; background:#21392a; }',
      '.consent-update-steps li.is-active { color:#edf2ef; }',
      '.consent-update-steps li.is-active .consent-update-step-marker { border-color:#68a8e2; color:#eef7ff; background:#2d669a; box-shadow:0 0 0 3px rgba(98,168,232,.12); }',
      '.consent-update-steps li.is-error .consent-update-step-marker { border-color:#9d554f; color:#ffd9d5; background:#542b28; }',
      '.consent-update-footnote { margin:15px 0 0; padding-top:12px; border-top:1px solid #303733; color:#929b95; font-size:11px; }',
      'body .consent-updates.is-result .consent-update-progress { margin-top:18px; }',
      'body .consent-updates.is-focus .consent-update-actions { margin-top:18px; }',
      '@keyframes consent-progress { 0% { transform:translateX(-110%); } 100% { transform:translateX(240%); } }',
      '@media (prefers-reduced-motion:reduce) { .consent-update-progress.is-indeterminate span { animation:none; width:65% !important; } }'
    ].join('\n');
    document.head.append(style);
  }
})();
