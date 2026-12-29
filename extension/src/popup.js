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
      applyPopupPreferences(stored.codexOverleafGlobalPrefsV1?.values
        || (stored.codexOverleafPrefs !== undefined ? stored.codexOverleafPrefs || {} : seedNewProfilePreferences()));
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

  // A profile without stored or legacy preferences starts the way the
  // background store seeds it (globalPreferences.js): in the browser's
  // language and matching Overleaf, which the popup shows as the system theme.
  function seedNewProfilePreferences() {
    let language = '';
    try {
      language = String(chrome.i18n?.getUILanguage?.() || '');
    } catch (_error) { /* fall back to English */ }
    return { theme: 'overleaf', locale: /^zh(?:[-_]|$)/i.test(language) ? 'zh' : 'en' };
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

  // Where a managed update stands, in one quiet row. Installing, cancelling
  // and restoring stay in the Overleaf panel (Settings > Software updates),
  // so the popup never starts or stops an update itself.
  const UPDATE_STATE_STORAGE_KEY = 'codex-overleaf-managed-update-state-v1';
  const UPDATE_CONSENT_STORAGE_KEY = 'codex-overleaf-update-consent-v1';

  function scheduleConsentUpdateUi() {
    const start = () => {
      if (typeof document.querySelector !== 'function') return;
      document.querySelector('.updates')?.remove();
      document.body?.classList?.remove('consent-update-focus');
      if (!isManagedInstall || typeof chrome.runtime?.sendMessage !== 'function') return;
      let view = null;
      let readSequence = 0;
      const refresh = async () => {
        const sequence = ++readSequence;
        try {
          const response = await chrome.runtime.sendMessage({ type: 'codex-overleaf/consent-update-get-state' });
          if (sequence !== readSequence) return;
          view = response?.ok ? response.result : null;
        } catch (_error) {
          if (sequence !== readSequence) return;
          view = null;
        }
        renderUpdateStatus(view);
      };
      chrome.storage?.onChanged?.addListener((changes, area) => {
        if (area === 'local' && (changes[UPDATE_STATE_STORAGE_KEY] || changes[UPDATE_CONSENT_STORAGE_KEY])) void refresh();
      });
      // The language preference is applied to <html lang>; redraw in it.
      if (typeof MutationObserver === 'function') {
        new MutationObserver(() => renderUpdateStatus(view))
          .observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
      }
      void refresh();
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      Promise.resolve().then(start);
    }
  }

  function renderUpdateStatus(view) {
    let row = document.querySelector('[data-popup-update]');
    const copy = getUpdateCopy(view);
    if (!copy) {
      row?.remove();
      return;
    }
    if (!row) {
      row = document.createElement('section');
      row.className = 'popup-note';
      row.dataset.popupUpdate = '';
      row.setAttribute('role', 'status');
      row.setAttribute('aria-live', 'polite');
      (nativeInstall || status).insertAdjacentElement('afterend', row);
    }
    row.setAttribute('aria-label', utx('Updates', '更新'));
    row.dataset.state = view.state.state;
    const heading = document.createElement('div');
    const title = document.createElement('strong');
    title.style.color = 'var(--popup-text)';
    title.textContent = copy.title;
    heading.append(title);
    if (copy.link) {
      const link = document.createElement('a');
      link.href = CodexOverleafCompatibility?.buildReleaseUrl?.(copy.link)
        || 'https://github.com/Ghqqqq/codex-overleaf-link/releases/tag/v' + copy.link;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.style.color = 'var(--popup-text)';
      link.style.textUnderlineOffset = '2px';
      link.textContent = utx("What's new", '更新内容');
      heading.append(' · ', link);
    }
    const lines = [copy.detail, copy.note, copy.hint].filter(Boolean).map(text => {
      const line = document.createElement('div');
      line.textContent = text;
      return line;
    });
    row.replaceChildren(heading, ...lines);
  }

  // The same phase wording as the panel notice (UpdateNotice.getCopy).
  function getUpdateCopy(view) {
    const state = view?.state;
    if (!state?.state) return null;
    const version = String(state.latestVersion || '');
    const target = version ? 'v' + version : '';
    const panelHint = utx('Manage it from the Codex panel in Overleaf: Settings > Software updates.',
      '可在 Overleaf 的 Codex 面板中处理：设置 > 软件更新。');
    const installsWhenIdle = utx('Installs once Overleaf is saved and idle, then refreshes saved, idle Overleaf tabs.',
      '会在 Overleaf 已保存且空闲时安装，随后刷新已保存且空闲的 Overleaf 标签页。');
    // Optional view fields. Rollback: fromVersion is the release being left,
    // restoreVersion the one coming back. Commit: fromVersion is the source.
    const stable = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) ? value : '';
    const from = stable(state.fromVersion);
    const restore = stable(state.restoreVersion);
    const reloadBlockers = formatBlockers(Array.isArray(state.blockers) && state.blockers.length ? state.blockers : [state.blocker]);
    if (state.cancelRequested) {
      return { title: utx('Cancelling update', '正在取消更新'),
        detail: utx('Stopping this update and clearing its authorization.', '正在停止本次更新并清理更新授权。') };
    }
    if (state.recoveryPending) {
      return { title: utx('Checking update recovery', '正在确认更新恢复状态'),
        detail: formatUpdateFailure(state) || utx('Waiting for the installed version to be confirmed.', '正在确认实际安装的版本。'), hint: panelHint };
    }
    switch (state.state) {
      case 'update_available':
        return view.available === false ? null : { title: utx(`Update ${target} available`, `${target} 可更新`), link: version,
          detail: utx('Installs once Overleaf is saved and idle, then refreshes saved, idle Overleaf tabs. Sessions and settings are kept.',
            '会在 Overleaf 已保存且空闲时安装，随后刷新已保存且空闲的 Overleaf 标签页。会话和设置都会保留。'),
          hint: utx('Install it from the Codex panel in Overleaf: Settings > Software updates.', '可在 Overleaf 的 Codex 面板中安装：设置 > 软件更新。') };
      case 'manual_install_required':
        return view.manualInstall === false ? null : { title: utx(`${target} needs a one-time reinstall`, `${target} 需要重新安装一次`), link: version,
          detail: utx(state.manualReason?.en || state.manualReason?.zh || 'Update now cannot apply this release.',
            state.manualReason?.zh || state.manualReason?.en || '这一版无法通过“立即更新”完成。'),
          hint: utx('The Codex panel in Overleaf shows the command to run.', 'Overleaf 的 Codex 面板会显示需要运行的命令。') };
      case 'downloading':
        return { title: utx(`Downloading ${target}`, `正在下载 ${target}`), link: version,
          detail: utx('Downloading and verifying the signed update. You can keep working.', '正在下载并验证签名更新，你可以继续工作。') };
      case 'staged':
        return { title: utx(`${target} is ready to install`, `${target} 准备安装`), link: version, detail: installsWhenIdle };
      case 'waiting_for_idle':
        return { title: utx(`${target} is waiting to install`, `${target} 等待安装`), link: version,
          detail: reloadBlockers || formatBlocker(state.blocker), note: installsWhenIdle };
      case 'applying':
        return { title: utx(`Installing ${target}`, `正在安装 ${target}`), link: version,
          detail: utx('Installing the extension and Native Host. Saved, idle Overleaf tabs refresh next.', '正在安装扩展和 Native Host，随后会刷新已保存且空闲的 Overleaf 标签页。') };
      case 'awaiting_health':
        return { title: utx('Refreshing Overleaf tabs', '正在刷新 Overleaf 标签页'), link: version,
          detail: utx('The extension restarts and saved, idle Overleaf tabs are refreshed, then both components are checked.', '扩展正在重启，已保存且空闲的 Overleaf 标签页会被刷新，随后检查两个组件。') };
      case 'committed':
        return { title: utx(`Updated to ${target}`, `已更新到 ${target}`), link: version,
          detail: from ? utx(`Updated from v${from}. Sessions and settings were kept.`, `已从 v${from} 更新。会话和设置均已保留。`)
            : utx('Sessions and settings were kept.', '会话和设置均已保留。') };
      case 'rolling_back':
        return { title: restore ? utx(`Restoring v${restore}`, `正在恢复到 v${restore}`) : utx('Restoring previous version', '正在恢复上一版本'),
          detail: from
            ? utx(`Leaving v${from} and returning to the previous version. The extension then reloads, and saved, idle Overleaf tabs are refreshed.`, `正在退出 v${from} 并恢复到上一版本，随后扩展会重新加载，已保存且空闲的 Overleaf 标签页会被刷新。`)
            : utx('Returning to the previous version. The extension then reloads, and saved, idle Overleaf tabs are refreshed.', '正在恢复到上一版本，随后扩展会重新加载，已保存且空闲的 Overleaf 标签页会被刷新。') };
      case 'rolled_back':
        return { title: restore ? utx(`Restored v${restore}`, `已恢复到 v${restore}`) : utx('Previous version restored', '已恢复上一版本'),
          detail: state.code === 'update_user_rollback'
            ? from
              ? utx(`You left v${from} and restored the previous version. Automatic reminders for v${from} are paused for 24 hours.`, `你已退出 v${from} 并恢复到上一版本，v${from} 将暂停自动提醒 24 小时。`)
              : utx('You restored the previous version. Automatic reminders for this version are paused for 24 hours.', '已恢复到上一版本，刚才退出的版本将暂停自动提醒 24 小时。')
            : from
              ? utx(`The update to v${from} did not pass its health check, so the previous version was restored. Sessions and settings are kept.`, `v${from} 更新未通过健康检查，已恢复上一版本。会话和设置都会保留。`)
              : utx('The update did not pass its health check, so the previous version was restored. Sessions and settings are kept.', '更新未通过健康检查，已恢复上一版本。会话和设置都会保留。') };
      case 'reload_required':
        return { title: utx(`${target} installed, reload needed`, `${target} 已安装，需要重新加载`), link: version,
          detail: reloadBlockers || utx('Reload the extension when Overleaf is saved and idle; saved, idle Overleaf tabs are then refreshed.', '请在 Overleaf 已保存且空闲时重新加载扩展，随后会刷新已保存且空闲的 Overleaf 标签页。'), hint: panelHint };
      case 'reload_tabs_required':
        return { title: utx(`${target} is ready`, `${target} 已就绪`), link: version,
          detail: reloadBlockers || utx('Refresh the saved, idle Overleaf tabs to load the updated panel.', '刷新已保存且空闲的 Overleaf 标签页以加载新版面板。'), hint: panelHint };
      case 'failed':
        return view.showPanel ? { title: utx('Update could not continue', '更新无法继续'),
          detail: formatUpdateFailure(state) || utx('Review the update details and retry.', '请查看更新详情后重试。'), hint: panelHint } : null;
      default:
        return null;
    }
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
    // Coordinator messages are English-only; only show them in English.
    return /^zh\b/i.test(document.documentElement?.lang || '') ? '' : state.message || '';
  }

  function formatBlocker(blocker) {
    const labels = {
      unsaved: utx('Overleaf has not confirmed that this document is saved.', 'Overleaf 尚未确认当前文档已保存。'),
      unsaved_answer: utx('An answer in an Overleaf tab is not saved. Reload that tab only if the warning says the answer can be recovered. You can also copy the answer and choose “I\'ve copied it”.',
        '某个 Overleaf 标签页中有未保存的回答。仅当警告提示刷新可恢复回答时，才可刷新该标签页。也可以复制回答后点击“我已复制”。'),
      active_run: utx('A Codex task is still running.', 'Codex 任务仍在运行。'),
      run: utx('A Codex task is still running in an Overleaf tab.', '某个 Overleaf 标签页中的 Codex 任务仍在运行。'),
      cancelling: utx('Cancellation is still settling.', '取消操作仍在收尾。'),
      storage_write: utx('Extension state is still being saved.', '扩展状态仍在保存。'),
      storage: utx('Extension state is still being saved.', '扩展状态仍在保存。'),
      review_action: utx('Accept or Undo is still running.', '接受或撤销操作仍在进行。'),
      reviewAction: utx('Accept or Undo is still running.', '接受或撤销操作仍在进行。'),
      dialog_open: utx('A confirmation dialog is open.', '确认对话框仍处于打开状态。'),
      dialog: utx('A confirmation dialog is open.', '确认对话框仍处于打开状态。'),
      recent_user_activity: utx('Waiting briefly after the latest editor activity.', '正在等待最近一次编辑操作稳定下来。'),
      save_state_not_stable: utx('The saved state is being confirmed.', '正在确认稳定的已保存状态。'),
      save_state_unverified: utx('An Overleaf tab has not verified its saved state yet.', '某个 Overleaf 标签页尚未验证已保存状态。'),
      tab_probe_timeout: utx('An Overleaf tab did not answer the safety check. Reload that tab if this persists.', '某个 Overleaf 标签页未响应安全检查；若持续出现，请刷新该标签页。'),
      tab_probe_unavailable: utx('An Overleaf tab needs to be reloaded before it can join the safety check.', '某个 Overleaf 标签页需要刷新后才能参与安全检查。'),
      tab_unavailable: utx('An Overleaf tab is unavailable for the safety check.', '某个 Overleaf 标签页当前无法完成安全检查。'),
      idle_probe_failed: utx('The Overleaf safety check failed. Reload the affected tab and retry.', 'Overleaf 安全检查失败；请刷新受影响的标签页后重试。'),
      native_project_locked: utx('Native Host still holds a project lock.', 'Native Host 仍持有项目锁。'),
      native_process_stop_unconfirmed: utx('A previous Codex process has not yet confirmed its exit.', '前一次 Codex 进程尚未确认退出。'),
      native_run_active: utx('Native Host is still processing a task.', 'Native Host 仍在处理任务。'),
      busy: utx('The extension or Native Host is still busy.', '扩展或 Native Host 仍在忙碌。'),
      overleaf_tab_required: utx('Open Overleaf (the project list or a project). The update installs once every open project is saved and idle.', '请打开 Overleaf（项目列表或任一项目）。所有已打开的项目都保存并空闲后，即会安装更新。')
    };
    return labels[blocker] || utx('Waiting until every Overleaf tab is saved and idle.', '正在等待所有 Overleaf 标签页完成保存并进入空闲状态。');
  }

  // Every structured blocker, each said once; '' when there are none.
  function formatBlockers(blockers = []) {
    return [...new Set(blockers.filter(Boolean).map(formatBlocker))].join(' ');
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
})();
