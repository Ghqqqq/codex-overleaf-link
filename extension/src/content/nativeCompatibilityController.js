(function initCodexOverleafNativeCompatibilityController(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CodexOverleafNativeCompatibilityController = api;
})(typeof window !== 'undefined' ? window : globalThis, function nativeCompatibilityControllerFactory() {
  'use strict';

  // Methods the user starts directly. A blocked one always explains itself;
  // background reads (catalogs, skills, mirror status) share one automatic
  // explanation per page load.
  const USER_ACTION_METHODS = new Set(['codex.run', 'task.run']);
  // Notices name the feature the user lost, never the native method.
  const FEATURE_KEYS = [
    [/^(?:codex\.run|task\.run|codex\.steer)$/, 'nativeFeatureRuns'],
    [/^codex\.models$/, 'nativeFeatureModels'],
    [/^codex\.providers\./, 'nativeFeatureProviders'],
    [/^mirror\./, 'nativeFeatureProjectSync'],
    [/^skills\./, 'nativeFeatureSkills'],
    [/^writing-style\./, 'nativeFeatureWritingStyle'],
    [/^codex\.thread\.fork$/, 'nativeFeatureSessionFork'],
    [/^codex\.history\./, 'nativeFeatureHistory'],
    [/^asset\./, 'nativeFeatureAssets']
  ];
  const FIRST_RUN_PROMPT_KEY = 'codexOverleafSetupPromptShown';
  // The page that wrote the stored token owns the first-run prompt.
  const FIRST_RUN_CLAIM_KEY = 'codexOverleafSetupPromptClaim';
  // Serializes the read-check-write of the prompt flag across this origin's tabs.
  const FIRST_RUN_LOCK = 'codex-overleaf-setup-prompt-v1';
  const NATIVE_EVER_OK_KEY = 'codexOverleafNativeEverOk';
  const NOTICE_KEY = 'native-compatibility';

  function featureKeyForMethod(method) {
    const name = String(method || '');
    return FEATURE_KEYS.find(([pattern]) => pattern.test(name))?.[1] || 'nativeFeatureGeneric';
  }

  function isEditableElement(element) {
    if (!element || typeof element !== 'object') return false;
    if (element.isContentEditable === true) return true;
    const tag = String(element.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag !== 'INPUT') return false;
    return !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']
      .includes(String(element.type || 'text').toLowerCase());
  }

  function create(options = {}) {
    const Compatibility = options.compatibility;
    const nativeChannel = options.nativeChannel;
    const gatedMethods = options.gatedMethods || new Set();
    const tx = options.tx;
    const tr = options.tr;

    let installIdentity = options.getExtensionCompatibilityMetadata?.()?.installIdentity || {};
    let lastCompatibility = null;
    // Per page load: one automatic dialog and one notice per unavailable feature.
    let automaticGuidanceShown = false;
    let nativeEverOkMarked = false;
    const announcedFeatures = new Set();
    let activeGuidance = null;
    let guidanceSequence = 0;
    function resolveInstallCommand(compatibility = {}) {
      const metadata = options.getExtensionCompatibilityMetadata?.() || {};
      installIdentity = { ...installIdentity, ...(metadata.installIdentity || {}), ...(compatibility.installIdentity || {}) };
      if (installIdentity.managed) return Compatibility?.buildInstallCommand?.(
        compatibility.recommendedVersion || Compatibility?.BUILD_TARGET_VERSION,
        compatibility.native?.platform || compatibility.platform || installIdentity.platform,
        metadata.extensionId, installIdentity
      ) || '';
      return compatibility.updateCommand || compatibility.installCommand || options.installCommand || '';
    }

    function sendNative(payload) {
      return dispatch(payload, 'sendNative');
    }

    function sendBackgroundNative(payload, context = {}) {
      return dispatch(payload, 'sendBackgroundNative', context);
    }

    async function dispatch(payload, channelMethod, context = {}) {
      let compatibilityGate;
      try {
        compatibilityGate = await ensureForMethod(payload?.method, context);
        if (!compatibilityGate.ok) return compatibilityGate.response;
        // Catalog reads belong to the selected session, not a retained cancelled run.
        const independentCatalog = payload?.method === 'codex.models'
          || payload?.method === 'codex.providers.list'
          || payload?.method === 'codex.providers.antigravity.status';
        // Post-Undo cache bookkeeping must survive the ended run's cancellation.
        if (gatedMethods.has(payload?.method) && payload.method !== 'mirror.invalidate' && !independentCatalog) {
          options.throwIfCancellationRequested?.();
        }
        context.assertCurrent?.();
      } catch (error) {
        if (context.assertCurrent && error && typeof error === 'object') error.requestDispatched = false;
        throw error;
      }
      return nativeChannel[channelMethod](
        attachEvidence(payload, compatibilityGate.compatibility)
      );
    }

    async function ensureForMethod(method, { assertCurrent, userInitiated } = {}) {
      const metadata = options.getExtensionCompatibilityMetadata?.() || {};
      const params = Compatibility?.buildBridgePingParams
        ? Compatibility.buildBridgePingParams(metadata)
        : {};
      const response = await nativeChannel.sendBackgroundNative({
        method: 'bridge.ping',
        params
      });
      // A retired run must not publish even a compatibility failure into a successor.
      assertCurrent?.();
      const compatibility = Compatibility?.evaluateNativeCompatibility
        ? Compatibility.evaluateNativeCompatibility(response, metadata)
        : options.fallbackNativeCompatibility(response);
      lastCompatibility = compatibility;
      const installCommand = resolveInstallCommand(compatibility);
      const allowed = !gatedMethods.has(method) ||
        (Compatibility?.isNativeMethodAllowed
          ? Compatibility.isNativeMethodAllowed(method, compatibility)
          : compatibility.status === 'ok');
      if (allowed) return { ok: true, compatibility };

      const message = formatBlockedMessage(method, compatibility);
      const error = {
        code: 'native_update_required',
        message,
        status: compatibility.status || 'unknown_native',
        classification: options.getNativeCompatibilityClassification(compatibility),
        installIdentity,
        installCommand,
        updateCommand: installCommand,
        currentNativeVersion: compatibility.currentNativeVersion
          || compatibility.nativeVersion
          || compatibility.native?.version
          || '',
        requiredVersion: compatibility.requiredVersion || Compatibility?.BUILD_TARGET_VERSION || '',
        releaseUrl: compatibility.releaseUrl || ''
      };
      await notifyBlocked(error, compatibility, method, userInitiated === true || USER_ACTION_METHODS.has(method));
      return { ok: false, compatibility, response: { ok: false, error } };
    }

    function attachEvidence(payload = {}, compatibility) {
      if (!compatibility || !gatedMethods.has(payload?.method)) return payload;
      return {
        ...payload,
        params: {
          ...(payload.params || {}),
          nativeCompatibility: compatibility
        }
      };
    }

    async function notifyBlocked(error, compatibility = {}, method, userInitiated = false) {
      const message = error?.message || String(error || '');
      // The status pill always reflects the blocked connection.
      const classification = options.getNativeCompatibilityClassification?.(compatibility);
      options.setDiagnosticsHealth?.(classification === 'update-available' ? 'warn' : 'fail');
      const runView = options.getCurrentRunView?.();
      if (runView) options.appendRunEvent?.({ title: message, status: 'failed' });
      if (userInitiated || await claimAutomaticGuidance(compatibility)) showUpdateGuidance(compatibility);
      if (!runView) announceUnavailableFeature(compatibility, method, userInitiated);
    }

    // Background reads may open the guidance once per page load. A profile
    // whose host was never installed follows the first-run prompt instead:
    // it opens once automatically and its dismissal is final.
    async function claimAutomaticGuidance(compatibility = {}) {
      if (automaticGuidanceShown) return false;
      // Reserved before the storage reads, so concurrent calls open one dialog.
      automaticGuidanceShown = true;
      if (await isFirstRunSetup(compatibility) && !await claimFirstRunPrompt()) {
        automaticGuidanceShown = false;
        return false;
      }
      return true;
    }

    // The first-run prompt and the "host has worked" mark belong to the browser
    // profile, so they live in extension storage, shared by every Overleaf
    // origin. A mark saved in page localStorage by an earlier version still
    // counts, and is still written there for an older version after a restore.
    function hasProfileStorage() {
      return Boolean(options.localStorage || options.chromeApi?.storage?.local);
    }

    async function readProfileFlag(key) {
      try {
        if (options.localStorage?.getItem(key) === 'true') return true;
      } catch (_storageError) {}
      try {
        const stored = await options.chromeApi?.storage?.local?.get?.([key]);
        return stored?.[key] === true;
      } catch (_storageError) {
        return false;
      }
    }

    function writeProfileFlag(key) {
      try {
        options.localStorage?.setItem(key, 'true');
      } catch (_storageError) {}
      try {
        Promise.resolve(options.chromeApi?.storage?.local?.set?.({ [key]: true })).catch(() => {});
      } catch (_storageError) {}
    }

    // Copy marks an earlier version kept in this origin's localStorage into
    // extension storage, so the other Overleaf origins of the profile see them.
    function migrateProfileFlags() {
      const local = options.chromeApi?.storage?.local;
      if (typeof local?.get !== 'function' || typeof local.set !== 'function') return;
      const keys = [FIRST_RUN_PROMPT_KEY, NATIVE_EVER_OK_KEY].filter(key => {
        try {
          return options.localStorage?.getItem(key) === 'true';
        } catch (_storageError) {
          return false;
        }
      });
      if (!keys.length) return;
      Promise.resolve().then(() => local.get(keys)).then(stored => {
        const missing = keys.filter(key => stored?.[key] !== true);
        if (missing.length) return local.set(Object.fromEntries(missing.map(key => [key, true])));
        return undefined;
      }).catch(() => {});
    }
    migrateProfileFlags();

    async function isFirstRunSetup(compatibility = {}) {
      if (!hasProfileStorage() || nativeVersionOf(compatibility)) return false;
      return !await readProfileFlag(NATIVE_EVER_OK_KEY);
    }

    // Exactly one page of the profile opens the first-run prompt. Web Locks make
    // the read-check-write atomic across this origin's tabs; across origins
    // (no shared lock) the tab whose token is still stored after its own write
    // owns the prompt, which narrows the race as the update notice does.
    async function claimFirstRunPrompt() {
      if (!hasProfileStorage()) return false;
      const local = options.chromeApi?.storage?.local;
      const attempt = async () => {
        if (await readProfileFlag(FIRST_RUN_PROMPT_KEY)) return false;
        try {
          options.localStorage?.setItem(FIRST_RUN_PROMPT_KEY, 'true');
        } catch (_storageError) {}
        if (typeof local?.get !== 'function' || typeof local.set !== 'function') return true;
        const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        try {
          await local.set({ [FIRST_RUN_PROMPT_KEY]: true, [FIRST_RUN_CLAIM_KEY]: token });
          return (await local.get([FIRST_RUN_CLAIM_KEY]))?.[FIRST_RUN_CLAIM_KEY] === token;
        } catch (_storageError) {
          // Nothing could be recorded: this page still opens the prompt, as before.
          return true;
        }
      };
      const locks = options.navigator?.locks;
      if (typeof locks?.request === 'function') {
        try {
          return await locks.request(FIRST_RUN_LOCK, attempt) === true;
        } catch (_lockError) { /* No lock for this page: claim with the token alone. */ }
      }
      return attempt();
    }

    function nativeVersionOf(compatibility = {}) {
      return compatibility.currentNativeVersion || compatibility.nativeVersion || compatibility.native?.version || '';
    }

    // One grouped, transient notice. Background reads announce each lost
    // feature once per page load; a user action always gets its notice.
    function announceUnavailableFeature(compatibility = {}, method, userInitiated) {
      const featureKey = featureKeyForMethod(method);
      if (!userInitiated && announcedFeatures.has(featureKey)) return;
      announcedFeatures.add(featureKey);
      const notice = getNoticeKeys(compatibility.status);
      const classification = options.getNativeCompatibilityClassification?.(compatibility);
      options.showPluginToast?.(tr(notice.text), {
        status: classification === 'update-available' ? 'warning' : 'failed',
        sticky: false,
        key: NOTICE_KEY,
        title: tr(notice.title),
        groupKey: NOTICE_KEY,
        groupItem: tr(featureKey),
        groupSummary: count => tr('nativeCompatibilityUnavailableFeatures', { count })
      });
    }

    function getNoticeKeys(status) {
      switch (status || 'unknown_native') {
        case 'native_missing':
          return { title: 'nativeCompatibilityMissingTitle', text: 'nativeCompatibilityMissingGuidance' };
        case 'native_too_old':
          return { title: 'nativeCompatibilityNativeTooOldTitle', text: 'nativeCompatibilityNativeTooOldGuidance' };
        case 'extension_too_old':
          return { title: 'nativeCompatibilityExtensionTooOldTitle', text: 'nativeCompatibilityExtensionTooOldGuidance' };
        case 'protocol_unsupported':
          return { title: 'nativeCompatibilityProtocolTitle', text: 'nativeCompatibilityProtocolGuidance' };
        case 'native_unhealthy':
          return { title: 'nativeCompatibilityUnhealthyTitle', text: 'nativeCompatibilityUnhealthyGuidance' };
        default:
          return { title: 'nativeCompatibilityGenericTitle', text: 'nativeCompatibilityGenericGuidance' };
      }
    }

    async function probeCompatibility() {
      const metadata = options.getExtensionCompatibilityMetadata?.() || {};
      const params = Compatibility?.buildBridgePingParams
        ? Compatibility.buildBridgePingParams(metadata)
        : {};
      const response = await sendBackgroundNative({ method: 'bridge.ping', params });
      const compatibility = Compatibility?.evaluateNativeCompatibility
        ? Compatibility.evaluateNativeCompatibility(response, metadata)
        : options.fallbackNativeCompatibility(response);
      lastCompatibility = compatibility;
      resolveInstallCommand(compatibility);
      return compatibility;
    }

    function markCompatible(renderer) {
      if (renderer?.headerEl) options.setBadge?.(renderer.headerEl, { type: 'none' });
      options.setDiagnosticsHealth?.('ok');
      // A later breakage is announced again.
      announcedFeatures.clear();
      if (!nativeEverOkMarked) {
        nativeEverOkMarked = true;
        writeProfileFlag(NATIVE_EVER_OK_KEY);
      }
    }

    async function refreshBadge() {
      const renderer = options.getPanelRendererInstance?.();
      if (!renderer?.headerEl || !Compatibility?.evaluateNativeCompatibility) return;
      try {
        const compatibility = await probeCompatibility();
        const classification = options.getNativeCompatibilityClassification(compatibility);
        if (classification === 'compatible') {
          markCompatible(renderer);
          return;
        }
        const updateAvailable = classification === 'update-available';
        options.setDiagnosticsHealth?.(updateAvailable ? 'warn' : 'fail');
        options.setBadge?.(renderer.headerEl, {
          type: 'update',
          tone: updateAvailable ? 'warn' : 'fail',
          tooltip: tr(badgeTooltipKey(compatibility, classification)),
          onClick: () => showUpdateGuidance(compatibility)
        });
        if (!compatibility?.native?.version) await maybePromptFirstRunSetup();
      } catch (_error) {
        options.setDiagnosticsHealth?.('fail');
        options.setBadge?.(renderer.headerEl, {
          type: 'update',
          tone: 'fail',
          tooltip: tr('nativeBadgeNotResponding'),
          onClick: () => showUpdateGuidance(options.fallbackNativeCompatibility({ ok: false }))
        });
        await maybePromptFirstRunSetup().catch(() => {});
      }
    }

    // The badge names what is wrong; only an optional update is not a failure.
    function badgeTooltipKey(compatibility, classification) {
      if (classification === 'update-available') return 'nativeBadgeUpdateAvailable';
      if (compatibility?.status === 'native_missing') {
        return compatibility.native?.error?.code === 'native_request_timeout' ? 'nativeBadgeNotResponding' : 'nativeBadgeMissing';
      }
      if (compatibility?.status === 'native_unhealthy') return 'nativeBadgeUnhealthy';
      return 'nativeBadgeIncompatible';
    }

    async function maybePromptFirstRunSetup() {
      const compatibility = options.fallbackNativeCompatibility({ ok: false });
      if (!await isFirstRunSetup(compatibility) || !await claimAutomaticGuidance(compatibility)) return;
      showUpdateGuidance(compatibility);
    }

    function closeGuidance({ restoreFocus = true } = {}) {
      const current = activeGuidance;
      if (!current) return;
      activeGuidance = null;
      options.document.removeEventListener?.('keydown', current.onKeydown);
      const hadFocus = current.overlay.contains?.(options.document.activeElement) === true;
      current.overlay.remove();
      if (restoreFocus && hadFocus && current.returnFocus?.isConnected !== false) {
        current.returnFocus?.focus?.({ preventScroll: true });
      }
    }

    // A blocked call never moves focus out of a field the user is typing in;
    // the dialog then waits beside it and Escape still closes it.
    function showUpdateGuidance(compatibility = {}, guidanceOptions = {}) {
      let panel = options.getPanel?.();
      if (!panel || panel.classList?.contains?.('is-open') === false) {
        options.ensurePanelOpen?.({ reason: 'guidance' });
        panel = options.getPanel?.();
      }
      if (!panel) return;
      const doc = options.document;
      const previousFocus = doc.activeElement;
      const previous = activeGuidance;
      const returnFocus = previous?.overlay.contains?.(previousFocus) ? previous.returnFocus : previousFocus;
      closeGuidance({ restoreFocus: false });
      panel.querySelector('[data-native-update-guidance]')?.remove();
      const native = compatibility.native || {};
      const extensionVersion = compatibility.extensionVersion || Compatibility?.BUILD_TARGET_VERSION || '';
      const nativeVersion = compatibility.currentNativeVersion
        || compatibility.nativeVersion
        || native.version
        || tx('missing', '未安装');
      const codexUnavailable = compatibility.status === 'native_unhealthy';
      const resolvedCommand = resolveInstallCommand(compatibility);
      const command = codexUnavailable ? '' : resolvedCommand;
      const releaseUrl = compatibility.releaseUrl || '';
      const overlay = doc.createElement('div');
      overlay.className = 'codex-plugin-confirm';
      overlay.dataset.nativeUpdateGuidance = 'true';
      overlay.setAttribute('role', 'dialog');
      const nativeMissing = !native.version;
      overlay.setAttribute(
        'aria-label',
        codexUnavailable
          ? tx('Codex unavailable', 'Codex 不可用')
          : nativeMissing
          ? tx('Set up the native host', '安装 Native host')
          : tx('Native host update available', 'Native host 可更新')
      );
      const card = doc.createElement('section');
      card.className = 'codex-plugin-confirm-card';
      const head = doc.createElement('div');
      head.className = 'codex-plugin-confirm-head';
      const icon = doc.createElement('img');
      icon.className = 'codex-plugin-confirm-icon';
      icon.alt = '';
      icon.setAttribute('aria-hidden', 'true');
      icon.src = options.getIconUrl?.() || '';
      const titleWrap = doc.createElement('div');
      const brand = doc.createElement('div');
      brand.className = 'codex-plugin-confirm-brand';
      brand.textContent = 'Codex Overleaf Link';
      const title = doc.createElement('div');
      title.className = 'codex-plugin-confirm-title';
      title.textContent = codexUnavailable
        ? tx('Codex unavailable', 'Codex 不可用')
        : nativeMissing
        ? tx('One step left: install the native host', '还差一步：安装 Native host')
        : tx('Native host update available', 'Native host 可更新');
      titleWrap.append(brand, title);
      head.append(icon, titleWrap);
      const body = doc.createElement('div');
      body.className = 'codex-plugin-confirm-body';
      body.id = `codex-native-guidance-body-${++guidanceSequence}`;
      overlay.setAttribute('aria-describedby', body.id);
      body.textContent = codexUnavailable ? [
        tx('The extension reached the native host, but local Codex was not found, so tasks cannot start.', '扩展已经连上 native host，但没有找到本机 Codex，所以不能启动任务。'),
        tx('Make sure codex works in Terminal, then reload the extension.', '请确认终端里可以运行 codex，然后重新加载扩展。')
      ].join('\n\n') : [
        nativeMissing
          ? tx(
            `Extension v${extensionVersion} is ready; Codex still needs its local bridge to read and edit this project.`,
            `扩展 v${extensionVersion} 已就绪；Codex 还需要本地桥接程序才能读写这个项目。`
          )
          : tx(
            `Extension v${extensionVersion} / Native v${nativeVersion}`,
            `扩展 v${extensionVersion} / Native v${nativeVersion}`
          ),
        !command && installIdentity.managed
          ? tx('Repair Managed using the original managed root, browser and extension ID with install-managed.',
            '请使用原管理根目录、浏览器及扩展 ID，通过 install-managed 修复托管安装。')
          : tx('Run the command below, reload the extension, then refresh Overleaf.', '运行下面的命令，重新加载扩展，然后刷新 Overleaf。')
            + (installIdentity.managed && (native.platform || installIdentity.platform) === 'win32'
              ? tx(' Use PowerShell.', ' 请使用 PowerShell。') : '')
      ].join('\n\n');
      const commandCode = doc.createElement('code');
      commandCode.className = 'codex-native-guidance-command';
      commandCode.textContent = command;
      if (!codexUnavailable) body.append(commandCode);
      if (!codexUnavailable && releaseUrl) {
        const link = doc.createElement('a');
        link.className = 'codex-native-guidance-link';
        link.href = releaseUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = tx('Open GitHub release', '打开 GitHub Release');
        body.append(link);
      }
      const status = doc.createElement('p');
      status.className = 'codex-native-guidance-status';
      status.setAttribute('role', 'status');
      status.textContent = guidanceOptions.statusText || '';
      status.hidden = !status.textContent;
      body.append(status);
      const actions = doc.createElement('div');
      actions.className = 'codex-plugin-confirm-actions';
      const copy = doc.createElement('button');
      copy.type = 'button';
      copy.className = 'codex-plugin-confirm-confirm';
      copy.textContent = tx('Copy command', '复制命令');
      copy.disabled = !command;
      copy.addEventListener('click', async () => {
        if (!command) return;
        await options.navigator.clipboard.writeText(command);
        copy.textContent = tx('Copied', '已复制');
      });
      const close = doc.createElement('button');
      close.type = 'button';
      close.className = 'codex-plugin-confirm-cancel';
      close.textContent = tx('Close', '关闭');
      close.addEventListener('click', () => closeGuidance());
      const check = doc.createElement('button');
      check.type = 'button';
      check.className = codexUnavailable ? 'codex-plugin-confirm-confirm' : 'codex-plugin-confirm-cancel';
      check.dataset.nativeGuidanceCheck = 'true';
      check.textContent = tr('nativeCompatibilityCheckAgain');
      check.addEventListener('click', () => {
        checkAgain(check, status).catch(() => {});
      });
      actions.append(close, check);
      if (!codexUnavailable) actions.append(copy);
      card.append(head, body, actions);
      overlay.append(card);
      overlay.addEventListener('click', event => {
        if (event.target === overlay) closeGuidance();
      });
      const onKeydown = event => {
        if (event.key !== 'Escape' || event.defaultPrevented || activeGuidance?.overlay !== overlay) return;
        event.preventDefault?.();
        closeGuidance();
      };
      activeGuidance = { overlay, returnFocus, onKeydown };
      doc.addEventListener?.('keydown', onKeydown);
      panel.append(overlay);
      // Modal only when it takes focus; beside an active field it stays non-modal.
      const takeFocus = !isEditableElement(previousFocus);
      overlay.setAttribute('aria-modal', takeFocus ? 'true' : 'false');
      if (takeFocus) {
        const target = guidanceOptions.focus === 'check' ? check : (command ? copy : close);
        target.focus?.({ preventScroll: true });
      }
    }

    // "Check again" pings the host; a working connection closes the dialog,
    // otherwise the dialog reflects what the host reports now.
    async function checkAgain(button, status) {
      const overlay = activeGuidance?.overlay;
      button.disabled = true;
      button.textContent = tr('nativeCompatibilityChecking');
      status.hidden = true;
      let compatibility;
      try {
        compatibility = await probeCompatibility();
      } catch (_error) {
        compatibility = options.fallbackNativeCompatibility({ ok: false });
      }
      if (activeGuidance?.overlay !== overlay) return;
      const classification = options.getNativeCompatibilityClassification?.(compatibility)
        || (compatibility.status === 'ok' ? 'compatible' : 'incompatible');
      if (classification === 'compatible') {
        markCompatible(options.getPanelRendererInstance?.());
        closeGuidance();
        options.showPluginToast?.(tr('nativeCompatibilityRecovered'), { status: 'success', key: NOTICE_KEY });
        return;
      }
      options.setDiagnosticsHealth?.(classification === 'update-available' ? 'warn' : 'fail');
      showUpdateGuidance(compatibility, { statusText: tr('nativeCompatibilityStillBlocked'), focus: 'check' });
    }

    function scheduleFirstUseOnboardingTip() {
      options.setTimeout(() => {
        maybeShowFirstUseOnboardingTip().catch(() => {});
      }, 250);
    }

    async function maybeShowFirstUseOnboardingTip() {
      const panel = options.getPanel?.();
      if (!panel || (options.getState?.()?.sessions || []).length > 0) return;
      const key = options.onboardingTipStorageKey;
      const stored = await options.chromeApi.storage.local.get([key]);
      if (stored?.[key]) return;
      const modeSelect = panel.querySelector('[data-mode]');
      if (!modeSelect) return;
      const tip = options.document.createElement('div');
      tip.className = 'codex-onboarding-tip';
      tip.dataset.onboardingTip = 'true';
      tip.setAttribute('role', 'status');
      tip.textContent = tx(
        'Tip: Start with Ask mode to explore safely. Switch to Auto only when you want Codex to edit files.',
        '提示：先用 Ask 模式安全探索；只有需要 Codex 修改文件时才切换到 Auto。'
      );
      Object.assign(tip.style, {
        position: 'absolute',
        zIndex: '2147483647',
        maxWidth: '280px'
      });
      panel.append(tip);
      const panelRect = panel.getBoundingClientRect();
      const modeRect = modeSelect.getBoundingClientRect();
      tip.style.left = `${Math.max(12, modeRect.left - panelRect.left)}px`;
      tip.style.bottom = `${Math.max(72, panelRect.bottom - modeRect.top + 8)}px`;
      const dismiss = () => {
        tip.remove();
        options.chromeApi.storage.local.set({ [key]: true }).catch?.(() => {});
        panel.removeEventListener('click', dismiss, true);
        panel.removeEventListener('keydown', dismiss, true);
      };
      panel.addEventListener('click', dismiss, true);
      panel.addEventListener('keydown', dismiss, true);
      options.setTimeout(dismiss, 8000);
    }

    function formatBlockedMessage(method, compatibility = {}) {
      const params = { feature: tr(featureKeyForMethod(method)) };
      switch (compatibility.status || 'unknown_native') {
        case 'native_too_old':
          return tr('nativeCompatibilityBlockedNativeTooOld', params);
        case 'extension_too_old':
          return tr('nativeCompatibilityBlockedExtensionTooOld', params);
        case 'protocol_unsupported':
          return tr('nativeCompatibilityBlockedProtocol', params);
        case 'native_unhealthy':
          return tr('nativeCompatibilityBlockedUnhealthy', params);
        case 'native_missing':
          return tr('nativeCompatibilityBlockedMissing', params);
        default:
          return tr('nativeCompatibilityBlockedGeneric', params);
      }
    }

    return Object.freeze({
      attachEvidence,
      ensureForMethod,
      getLastCompatibility: () => lastCompatibility,
      hasCapability: name => Boolean(name && lastCompatibility?.native?.capabilities?.[name] === true),
      refreshBadge,
      scheduleFirstUseOnboardingTip,
      sendBackgroundNative,
      sendNative,
      showUpdateGuidance
    });
  }

  return Object.freeze({ create });
});
