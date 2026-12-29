(function initCodexOverleafProviderSettingsCoordinator() {
  'use strict';

  function create(options = {}) {
    const Profiles = options.ProviderProfiles;
    const Dialog = options.ProviderSettingsDialog;
    if (!Profiles || !Dialog?.create) {
      throw new Error('Provider settings require explicit profile and dialog dependencies.');
    }
    const statusTranslations = new Map();
    const translate = options.tx || (english => english);
    const instance = {
      Profiles,
      tx: (english, chinese) => {
        statusTranslations.set(english, [english, chinese]); statusTranslations.set(chinese, [english, chinese]);
        return translate(english, chinese);
      },
      sendBackgroundNative: options.sendBackgroundNative,
      getSettingsPanelInstance: options.getSettingsPanelInstance || (() => null),
      getSelectedModel: options.getSelectedModel || (() => ''),
      getSelectedProviderId: options.getSelectedProviderId || (() => 'builtin'),
      getSelectedProviderRevision: options.getSelectedProviderRevision || (() => undefined),
      hasCurrentProject: options.hasCurrentProject || (() => true),
      hasAntigravityRuntime: typeof options.hasAntigravityRuntime === 'function' ? options.hasAntigravityRuntime : null,
      setSelectedProviderId: options.setSelectedProviderId || (() => {}),
      confirmProviderSwitch: options.confirmProviderSwitch || (() => true),
      assertProviderSwitchAllowed: options.assertProviderSwitchAllowed || (() => {}),
      clearSelectedModel: options.clearSelectedModel || (() => {}),
      refreshModelOptions: options.refreshModelOptions || (() => {}),
      persistInputs: options.persistInputs || (() => {}),
      catalog: Profiles.normalizeCatalog({}),
      loaded: false,
      loadPromise: null,
      testOperationId: '',
      antigravityStatusGeneration: 0,
      antigravityLoggingIn: false,
      antigravityLoginOperationId: '',
      boundSettingsDialog: null,
      channel: null,
      dialog: null
    };
    const projectProviderChanged = options.onProviderChanged
      || ((catalog, change) => reconcileProviderSelection(instance, catalog, change));
    instance.onProviderChanged = async (catalog, change) => {
      const previousProviderId = instance.getSelectedProviderId() || 'builtin';
      const result = await projectProviderChanged(catalog, change);
      const nextProviderId = instance.getSelectedProviderId() || 'builtin';
      updateSettingsSummary(instance);
      if (previousProviderId !== nextProviderId && instance.dialog?.isOpen?.()) {
        instance.dialog.setCatalog(instance.catalog, nextProviderId);
      }
      return result;
    };
    instance.dialog = Dialog.create({
      document: options.document || document,
      tx: instance.tx,
      translateStatusText: text => statusTranslations.has(text) ? translate(...statusTranslations.get(text)) : text,
      ProviderProfiles: Profiles,
      callbacks: {
        hasCurrentProject: instance.hasCurrentProject,
        hasAntigravityRuntime: () => isAntigravitySupported(instance),
        getCurrentProjectProviderId: () => instance.getSelectedProviderId() || 'builtin',
        onTest: context => testProvider(instance, context),
        onCancelTest: () => cancelProviderTest(instance),
        onSave: (context, action) => saveProvider(instance, context, action),
        onActivate: context => activateProvider(instance, context),
        onClearSecret: context => clearProviderSecret(instance, context),
        onDelete: context => deleteProvider(instance, context),
        onActivateBuiltin: () => activateBuiltin(instance),
        onActivateAntigravity: () => activateAntigravity(instance),
        onSelectAntigravity: () => refreshAntigravityStatus(instance),
        onAntigravityRefresh: () => refreshAntigravityStatus(instance, { force: true }),
        onAntigravityLogin: () => loginAntigravity(instance),
        onCancelAntigravityLogin: options => cancelAntigravityLogin(instance, options),
        onReload: () => open(instance, { refresh: true })
      }
    });
    setupCrossTabRefresh(instance, options.window || window);
    return {
      open: () => open(instance),
      refreshSummary: () => refreshSummary(instance),
      renderSummary: () => updateSettingsSummary(instance),
      refreshLocale: () => instance.dialog.refreshLocale?.(),
      refreshAntigravityStatus: options => refreshAntigravityStatus(instance, options),
      loginAntigravity: () => loginAntigravity(instance),
      cancelAntigravityLogin: options => cancelAntigravityLogin(instance, options),
      activateAntigravity: () => activateAntigravity(instance),
      ensureLoaded: () => ensureLoaded(instance),
      getRunSelection: providerId => instance.loaded
        ? Profiles.buildRunSelection(instance.catalog, providerId || instance.getSelectedProviderId())
        : null,
      getProviderSnapshot: providerId => getProviderSnapshot(instance, providerId),
      isProviderAvailable: providerId => Boolean(Profiles.getProviderById(instance.catalog, providerId)),
      syncSessionProvider: () => syncSessionProvider(instance),
      getCatalog: () => instance.catalog,
      destroy: () => destroy(instance),
      _instance: instance
    };
  }

  async function open(instance, options = {}) {
    const settings = instance.getSettingsPanelInstance();
    const host = settings?.openProviderPage?.() || null;
    const preserveDraft = Boolean(host && instance.dialog.isOpen());
    if (host) {
      settings.setProviderCloseGuard?.(async () => {
        if (!instance.dialog.isOpen()) return true;
        // A native confirmation must be opened from a visible provider section,
        // even when the user has since navigated to another settings category.
        if (instance.dialog.hasUnsavedChanges()) settings.openProviderPage();
        return instance.dialog.close();
      });
      const outerDialog = host.closest?.('dialog') || null;
      if (outerDialog && instance.boundSettingsDialog !== outerDialog) {
        instance.boundSettingsDialog = outerDialog;
        outerDialog.addEventListener?.('close', () => {
          if (instance.antigravityLoggingIn) {
            void cancelAntigravityLogin(instance, { reason: 'close' });
          }
        });
      }
    }
    instance.dialog.open(instance.catalog, { container: host, preserveDraft });
    if (preserveDraft && !options.refresh) return;
    instance.dialog.setBusy('loading', instance.tx('Loading providers…', '正在加载模型服务…'));
    try {
      await refresh(instance, { updateDialog: true, source: preserveDraft ? 'cross-tab' : 'open' });
      instance.dialog.setBusy('', '');
      if (isAntigravitySupported(instance) && instance.dialog._instance?.selectedId === 'antigravity') {
        refreshAntigravityStatus(instance).catch(() => {});
      }
    } catch (_error) {
      // Keep the embedded editor available, with its original error projection.
    }
  }

  async function refresh(instance, options = {}) {
    try {
      const result = await request(instance, 'codex.providers.list');
      return applyCatalog(instance, result, options);
    } catch (error) {
      updateSettingsSummary(instance, {
        summary: instance.tx('Provider settings unavailable', '模型服务设置不可用'),
        tone: 'failed'
      });
      if (options.updateDialog) {
        instance.dialog.setBusy('failed', formatError(instance, error));
      }
      throw error;
    }
  }

  async function ensureLoaded(instance) {
    if (instance.loaded) {
      return instance.catalog;
    }
    if (!instance.loadPromise) {
      instance.loadPromise = refresh(instance).finally(() => {
        instance.loadPromise = null;
      });
    }
    await instance.loadPromise;
    return instance.catalog;
  }

  async function ensureLoadedWithRetry(instance) {
    try {
      return await ensureLoaded(instance);
    } catch (_firstError) {
      // Extension reloads can race the first Native Messaging connection.
      // Keep the persisted project selection visible, then retry once after
      // the service worker and Native Host have had a chance to reconnect.
      updateSettingsSummary(instance);
      await new Promise(resolve => setTimeout(resolve, 800));
      try {
        const result = await refresh(instance);
        return result?.catalog || instance.catalog;
      } catch (error) {
        updateSettingsSummary(instance);
        throw error;
      }
    }
  }

  async function refreshSummary(instance) {
    // Project state hydrates before the Native Host catalog is guaranteed to
    // be ready. Project the persisted selection immediately so Settings never
    // claims Built-in Codex (or stays on a loading placeholder) while the
    // authoritative catalog request is still pending.
    updateSettingsSummary(instance);
    try {
      await ensureLoadedWithRetry(instance);
    } catch (_error) {
      // This card describes the project's saved selection. Native connection
      // failures are surfaced when Configure is opened, without replacing the
      // selection with a misleading Built-in/unavailable state.
    }
    updateSettingsSummary(instance);
    return instance.catalog;
  }

  async function syncSessionProvider(instance) {
    try {
      await ensureLoadedWithRetry(instance);
    } catch (_error) {
      return instance.refreshModelOptions(
        instance.Profiles.buildRunSelection(instance.catalog, instance.getSelectedProviderId())
      );
    }
    return reconcileProviderSelection(instance, instance.catalog, { forceSessionRefresh: true });
  }

  async function reconcileProviderSelection(instance, catalog, change = {}) {
    const previousProviderId = instance.getSelectedProviderId() || 'builtin';
    let requestedProviderId = typeof change.sessionProviderId === 'string' && change.sessionProviderId
      ? change.sessionProviderId
      : previousProviderId;
    const requestedProviderAvailable = requestedProviderId === 'builtin'
      || Boolean(instance.Profiles.getProviderById(catalog, requestedProviderId));
    const selectedProviderWasRemoved = !requestedProviderAvailable;
    if (selectedProviderWasRemoved) {
      requestedProviderId = 'builtin';
    }
    const projectProviderChanged = requestedProviderId !== previousProviderId;
    if (projectProviderChanged && !selectedProviderWasRemoved && change.providerSwitchApproved !== true) {
      const requestedProvider = instance.Profiles.getProviderById(catalog, requestedProviderId);
      const approved = await instance.confirmProviderSwitch({
        providerId: requestedProviderId,
        providerName: requestedProvider?.name || requestedProviderId
      });
      if (!approved) {
        return { cancelled: true };
      }
    }
    const changedProviderIds = Array.isArray(change.changedProviderIds) ? change.changedProviderIds : [];
    const selectedRevision = instance.getSelectedProviderRevision();
    const providerConfigurationChanged = changedProviderIds.includes(requestedProviderId)
      || (requestedProviderId === previousProviderId && selectedRevision !== undefined
        && Number(selectedRevision) !== Number(instance.Profiles.getProviderById(catalog, requestedProviderId)?.revision || 0));
    if (!change.forceSessionRefresh && !projectProviderChanged && !providerConfigurationChanged) {
      return;
    }
    if (projectProviderChanged || providerConfigurationChanged) instance.assertProviderSwitchAllowed();
    const loadResult = change.modelsPreloaded === true
      ? { stale: false, selectedModel: change.preloadedModelId || '' }
      : await instance.refreshModelOptions(
        instance.Profiles.buildRunSelection(catalog, requestedProviderId),
        { persist: false, ...(projectProviderChanged || providerConfigurationChanged
          ? { assertCurrent: instance.assertProviderSwitchAllowed } : {}) }
      );
    if (loadResult?.stale || loadResult?.error) {
      const error = createClientError(
        loadResult?.error?.code || 'provider_model_catalog_unavailable',
        loadResult?.error?.message || 'The provider model catalog could not be loaded.'
      );
      error.details = loadResult?.error || {};
      throw error;
    }
    if (projectProviderChanged || providerConfigurationChanged) {
      await instance.setSelectedProviderId(requestedProviderId, loadResult?.selectedModel || '');
    }
    await instance.persistInputs();
    updateSettingsSummary(instance);
    return { providerId: requestedProviderId, selectedModel: loadResult?.selectedModel || '' };
  }

  async function prepareProviderActivation(instance, providerId) {
    requireCurrentProject(instance);
    instance.assertProviderSwitchAllowed();
    const previousProviderId = instance.getSelectedProviderId() || 'builtin';
    const provider = instance.Profiles.getProviderById(instance.catalog, providerId);
    if (providerId !== previousProviderId) {
      const approved = await instance.confirmProviderSwitch({
        providerId,
        providerName: provider?.name || providerId
      });
      if (!approved) {
        return { cancelled: true, previousProviderId };
      }
    }
    instance.assertProviderSwitchAllowed();
    const result = await instance.refreshModelOptions(
      instance.Profiles.buildRunSelection(instance.catalog, providerId),
      { persist: false, assertCurrent: instance.assertProviderSwitchAllowed }
    );
    if (result?.stale || result?.error) {
      if (providerId !== previousProviderId) {
        await instance.refreshModelOptions(
          instance.Profiles.buildRunSelection(instance.catalog, previousProviderId),
          { persist: false }
        ).catch(() => {});
      }
      const error = createClientError(
        result?.error?.code || 'provider_model_catalog_unavailable',
        result?.error?.message || 'The provider model catalog could not be loaded.'
      );
      error.details = result?.error || {};
      throw error;
    }
    instance.assertProviderSwitchAllowed();
    return {
      cancelled: false,
      previousProviderId,
      selectedModel: result?.selectedModel || ''
    };
  }

  async function testProvider(instance, context) {
    const operationId = crypto.randomUUID();
    instance.testOperationId = operationId;
    instance.dialog.setBusy('testing', instance.tx('Preparing compatibility test…', '正在准备兼容性测试…'));
    try {
      const result = await request(instance, 'codex.providers.test', {
        operationId,
        profileId: context.profileId,
        expectedRevision: context.expectedRevision,
        draft: context.draft,
        secretMutation: context.secretMutation,
        modelId: context.testModelId,
        totalBudgetMs: 120000
      }, event => {
        if (instance.testOperationId === operationId && event?.type === 'provider.test.progress') {
          instance.dialog.setTestProgress(event);
        }
      });
      if (instance.testOperationId !== operationId) {
        return;
      }
      instance.dialog.setBusy('', '');
      instance.dialog.setVerification(result);
    } catch (error) {
      if (instance.testOperationId !== operationId) {
        return;
      }
      instance.dialog.setBusy('failed', formatError(instance, error));
      instance.dialog.setVerificationFailure({
        modelId: context.testModelId,
        errorCode: error?.code || error?.details?.code || ''
      });
      instance.dialog.setStatus({ tone: 'failed', title: formatError(instance, error) });
    } finally {
      if (instance.testOperationId === operationId) {
        instance.testOperationId = '';
      }
    }
  }

  async function cancelProviderTest(instance) {
    const operationId = instance.testOperationId;
    instance.testOperationId = '';
    instance.dialog.setBusy('', '');
    if (!operationId) {
      return;
    }
    try {
      await request(instance, 'codex.providers.test.cancel', { operationId });
    } catch (_error) {
      // Closing the dialog remains immediate; the test process has its own timeout.
    }
  }

  async function saveProvider(instance, context, action = {}) {
    instance.dialog.setBusy('saving', instance.tx('Saving provider…', '正在保存模型服务…'));
    try {
      if (action.activate === true) {
        requireCurrentProject(instance);
        instance.assertProviderSwitchAllowed();
      }
      const result = await request(instance, 'codex.providers.upsert', {
        profileId: context.profileId,
        expectedRevision: context.expectedRevision,
        draft: context.draft,
        secretMutation: context.secretMutation,
        activate: action.activate === true,
        disclosureHost: context.disclosureHost,
        disclosureBaseUrl: context.disclosureBaseUrl,
        diagnostics: context.verifications
      });
      const previousCatalog = instance.catalog;
      const applied = applyCatalog(instance, result, {
        updateDialog: true,
        selectedId: result.savedProviderId
      });
      await notifyChanged(instance, applied.change, action.activate === true
        ? {
          sessionProviderId: result.savedProviderId,
          providerSwitchApproved: true,
          requireProjection: true
        }
        : {});
      instance.dialog.setBusy('', '');
      const fellBackToBuiltin = previousCatalog.activeProviderId === result.savedProviderId
        && result.activeProviderId === 'builtin'
        && action.activate !== true;
      instance.dialog.setStatus({
        tone: fellBackToBuiltin ? 'warning' : 'success',
        title: fellBackToBuiltin
          ? instance.tx(
              'Provider saved. Its endpoint changed, so the Native Host default is Built-in Codex. The project provider is unchanged; approve the new endpoint before using it.',
              '模型服务已保存。端点变更使 Native Host 默认项回退到内置 Codex，当前项目的服务选择保持不变；使用新端点前仍需确认披露。'
            )
          : action.activate
          ? instance.tx('Provider saved and activated.', '模型服务已保存并启用。')
          : instance.tx('Provider saved.', '模型服务已保存。')
      });
    } catch (error) {
      instance.dialog.setBusy('failed', formatError(instance, error));
      instance.dialog.setStatus({ tone: 'failed', title: formatError(instance, error) });
    }
  }

  async function clearProviderSecret(instance, context) {
    instance.dialog.setBusy('saving', instance.tx('Removing stored API key…', '正在删除已存储的 API 密钥…'));
    try {
      const result = await request(instance, 'codex.providers.clear-secret', {
        providerId: context.profileId,
        expectedRevision: context.expectedRevision
      });
      const applied = applyCatalog(instance, result, {
        updateDialog: true,
        selectedId: context.profileId
      });
      await notifyChanged(instance, applied.change);
      instance.dialog.setBusy('', '');
      instance.dialog.setStatus({
        tone: 'success',
        title: result.activeProviderId === 'builtin'
          ? instance.tx('API key removed. The Native Host default is Built-in Codex; the project provider is unchanged.', 'API 密钥已删除。Native Host 默认项为内置 Codex，当前项目的服务选择保持不变。')
          : instance.tx('Stored API key removed.', '已删除存储的 API 密钥。')
      });
    } catch (error) {
      instance.dialog.setBusy('failed', formatError(instance, error));
    }
  }

  async function deleteProvider(instance, context) {
    instance.dialog.setBusy('deleting', instance.tx('Deleting provider…', '正在删除模型服务…'));
    try {
      if (context.profileId === instance.getSelectedProviderId()) instance.assertProviderSwitchAllowed();
      const result = await request(instance, 'codex.providers.delete', {
        providerId: context.profileId,
        expectedRevision: context.expectedRevision
      });
      const applied = applyCatalog(instance, result, { updateDialog: true });
      await notifyChanged(instance, applied.change);
      instance.dialog.setBusy('', '');
      instance.dialog.setStatus({ tone: 'success', title: instance.tx('Provider deleted.', '模型服务已删除。') });
    } catch (error) {
      instance.dialog.setBusy('failed', formatError(instance, error));
    }
  }

  async function activateProvider(instance, context) {
    let preparation;
    try {
      preparation = await prepareProviderActivation(instance, context.profileId);
      if (preparation.cancelled) {
        return;
      }
      instance.dialog.setBusy('saving', instance.tx('Activating provider…', '正在启用模型服务…'));
      const result = await request(instance, 'codex.providers.activate', {
        providerId: context.profileId,
        expectedRevision: context.expectedRevision,
        disclosureHost: context.disclosureHost,
        disclosureBaseUrl: context.disclosureBaseUrl
      });
      const applied = applyCatalog(instance, result, {
        updateDialog: true,
        selectedId: context.profileId
      });
      await notifyChanged(instance, applied.change, {
        sessionProviderId: context.profileId,
        providerSwitchApproved: true,
        modelsPreloaded: true,
        preloadedModelId: preparation.selectedModel,
        requireProjection: true
      });
      instance.dialog.setBusy('', '');
      instance.dialog.setStatus({
        tone: 'success',
        title: instance.tx('Provider activated.', '模型服务已启用。')
      });
    } catch (error) {
      if (preparation?.previousProviderId && preparation.previousProviderId !== context.profileId) {
        await instance.refreshModelOptions(
          instance.Profiles.buildRunSelection(instance.catalog, preparation.previousProviderId),
          { persist: false }
        ).catch(() => {});
      }
      instance.dialog.setBusy('failed', formatError(instance, error));
      instance.dialog.setStatus({ tone: 'failed', title: formatError(instance, error) });
    }
  }

  async function activateBuiltin(instance) {
    let preparation;
    try {
      preparation = await prepareProviderActivation(instance, 'builtin');
      if (preparation.cancelled) {
        return;
      }
      instance.dialog.setBusy('saving', instance.tx('Activating built-in Codex…', '正在启用内置 Codex…'));
      const result = await request(instance, 'codex.providers.activate', {
        providerId: 'builtin',
        expectedRevision: 0
      });
      const applied = applyCatalog(instance, result, { updateDialog: true, selectedId: 'builtin' });
      await notifyChanged(instance, applied.change, {
        sessionProviderId: 'builtin',
        providerSwitchApproved: true,
        modelsPreloaded: true,
        preloadedModelId: preparation.selectedModel,
        requireProjection: true
      });
      instance.dialog.setBusy('', '');
      instance.dialog.setStatus({ tone: 'success', title: instance.tx('Built-in Codex is active.', '已启用内置 Codex。') });
    } catch (error) {
      if (preparation?.previousProviderId && preparation.previousProviderId !== 'builtin') {
        await instance.refreshModelOptions(
          instance.Profiles.buildRunSelection(instance.catalog, preparation.previousProviderId),
          { persist: false }
        ).catch(() => {});
      }
      instance.dialog.setBusy('failed', formatError(instance, error));
    }
  }

  function isAntigravitySupported(instance, rawCatalog = null) {
    if (typeof instance.hasAntigravityRuntime === 'function') {
      return Boolean(instance.hasAntigravityRuntime());
    }
    const providers = rawCatalog?.providers || instance.catalog?.providers || [];
    return providers.some(provider => provider?.id === 'antigravity');
  }

  async function refreshAntigravityStatus(instance) {
    if (!isAntigravitySupported(instance)) {
      return null;
    }
    const generation = ++instance.antigravityStatusGeneration;
    instance.dialog.setAntigravityStatus?.({ loading: true, error: '' });
    try {
      const status = await request(instance, 'codex.providers.antigravity.status', {});
      if (generation !== instance.antigravityStatusGeneration) {
        return null;
      }
      instance.dialog.setAntigravityStatus?.({ loading: false, loaded: true, status, error: '' });
      return status;
    } catch (error) {
      if (generation !== instance.antigravityStatusGeneration) {
        return null;
      }
      instance.dialog.setAntigravityStatus?.({
        loading: false,
        loaded: true,
        status: null,
        error: formatError(instance, error)
      });
      throw error;
    }
  }

  function isCancelledAntigravityLoginResult(result) {
    return result?.cancelled === true || result?.error?.code === 'antigravity_login_cancelled';
  }

  async function loginAntigravity(instance) {
    if (!isAntigravitySupported(instance) || instance.antigravityLoggingIn) {
      return null;
    }
    const operationId = crypto.randomUUID();
    instance.antigravityLoggingIn = true;
    instance.antigravityLoginOperationId = operationId;
    instance.antigravityStatusGeneration += 1;
    instance.dialog.setAntigravityStatus?.({ loading: false, loggingIn: true, error: '' });
    instance.dialog.setBusy(
      'antigravity-login',
      instance.tx('Waiting for Google sign-in in your browser…', '正在浏览器中等待 Google 登录…')
    );
    try {
      const loginResult = await request(instance, 'codex.providers.antigravity.login', { operationId });
      if (instance.antigravityLoginOperationId !== operationId) {
        return null;
      }
      instance.antigravityLoggingIn = false;
      instance.antigravityLoginOperationId = '';
      instance.dialog.setBusy('', '');
      if (isCancelledAntigravityLoginResult(loginResult)) {
        instance.dialog.setAntigravityStatus?.({ loggingIn: false, error: '' });
        instance.dialog.setStatus({
          tone: '',
          title: instance.tx('Sign-in cancelled', '已取消登录')
        });
        return loginResult;
      }
      instance.dialog.setAntigravityStatus?.({ loggingIn: false, loaded: true, status: loginResult, error: '' });
      const refreshed = await refreshAntigravityStatus(instance).catch(() => loginResult);
      if (instance.antigravityLoggingIn) {
        return refreshed;
      }
      if (refreshed?.signedIn === true) {
        instance.dialog.setStatus({
          tone: 'success',
          title: instance.tx('Signed in to Antigravity.', '已登录 Antigravity。')
        });
        if (instance.getSelectedProviderId() === 'antigravity') {
          instance.refreshModelOptions(
            instance.Profiles.buildRunSelection(instance.catalog, 'antigravity')
          ).catch(() => {});
        }
      } else if (refreshed?.error?.message || refreshed?.error?.code) {
        instance.dialog.setStatus({
          tone: 'failed',
          title: formatError(instance, refreshed.error)
        });
      } else {
        instance.dialog.setStatus({
          tone: 'warning',
          title: instance.tx('Google sign-in did not complete.', 'Google 登录尚未完成。')
        });
      }
      return refreshed;
    } catch (error) {
      if (instance.antigravityLoginOperationId !== operationId) {
        return null;
      }
      instance.antigravityLoggingIn = false;
      instance.antigravityLoginOperationId = '';
      if (error?.code === 'antigravity_login_cancelled') {
        instance.dialog.setBusy('', '');
        instance.dialog.setAntigravityStatus?.({ loggingIn: false, error: '' });
        instance.dialog.setStatus({
          tone: '',
          title: instance.tx('Sign-in cancelled', '已取消登录')
        });
        return null;
      }
      instance.dialog.setAntigravityStatus?.({ loggingIn: false });
      await refreshAntigravityStatus(instance).catch(() => {});
      if (instance.antigravityLoggingIn) {
        return null;
      }
      const message = formatError(instance, error);
      instance.dialog.setBusy('failed', message);
      instance.dialog.setStatus({ tone: 'failed', title: message });
      return null;
    } finally {
      if (instance.antigravityLoginOperationId === operationId) {
        instance.antigravityLoginOperationId = '';
        instance.antigravityLoggingIn = false;
      }
    }
  }

  async function cancelAntigravityLogin(instance, options = {}) {
    const operationId = instance.antigravityLoginOperationId;
    const wasLoggingIn = instance.antigravityLoggingIn || Boolean(operationId);
    instance.antigravityLoginOperationId = '';
    instance.antigravityLoggingIn = false;
    instance.dialog.setAntigravityStatus?.({ loggingIn: false, loading: false, error: '' });
    instance.dialog.setBusy('', '');
    if (wasLoggingIn && options?.reason !== 'close') {
      instance.dialog.setStatus({
        tone: '',
        title: instance.tx('Sign-in cancelled', '已取消登录')
      });
    }
    if (!operationId) {
      return null;
    }
    try {
      return await request(instance, 'codex.providers.antigravity.login.cancel', { operationId });
    } catch (_error) {
      // Closing or cancelling remains immediate even if Native disconnected.
      return null;
    }
  }

  async function activateAntigravity(instance) {
    if (!isAntigravitySupported(instance) || !instance.Profiles.getProviderById(instance.catalog, 'antigravity')) {
      const message = instance.tx('Native host update required to use Antigravity.', '需要更新 Native Host 才能使用 Antigravity。');
      instance.dialog.setBusy('failed', message);
      instance.dialog.setStatus({ tone: 'failed', title: message });
      return;
    }
    let preparation;
    try {
      preparation = await prepareProviderActivation(instance, 'antigravity');
      if (preparation.cancelled) {
        return;
      }
      instance.dialog.setBusy('saving', instance.tx('Activating Antigravity…', '正在启用 Antigravity…'));
      const result = await request(instance, 'codex.providers.activate', {
        providerId: 'antigravity',
        expectedRevision: 0
      });
      const applied = applyCatalog(instance, result, { updateDialog: true, selectedId: 'antigravity' });
      await notifyChanged(instance, applied.change, {
        sessionProviderId: 'antigravity',
        providerSwitchApproved: true,
        modelsPreloaded: true,
        preloadedModelId: preparation.selectedModel,
        requireProjection: true
      });
      instance.dialog.setBusy('', '');
      instance.dialog.setStatus({ tone: 'success', title: instance.tx('Antigravity is active.', '已启用 Antigravity。') });
    } catch (error) {
      if (preparation?.previousProviderId && preparation.previousProviderId !== 'antigravity') {
        await instance.refreshModelOptions(
          instance.Profiles.buildRunSelection(instance.catalog, preparation.previousProviderId),
          { persist: false }
        ).catch(() => {});
      }
      const message = formatError(instance, error);
      instance.dialog.setBusy('failed', message);
      instance.dialog.setStatus({ tone: 'failed', title: message });
    }
  }

  async function request(instance, method, params = {}, onEvent) {
    if (typeof instance.sendBackgroundNative !== 'function') {
      throw createClientError('native_unavailable', 'Native Host request channel is unavailable.');
    }
    const response = await instance.sendBackgroundNative({ method, params }, onEvent);
    if (!response?.ok) {
      const error = createClientError(
        response?.error?.code || 'provider_request_failed',
        response?.error?.message || 'Provider request failed.'
      );
      error.details = response?.error || {};
      throw error;
    }
    return response.result || {};
  }

  function applyCatalog(instance, result, options = {}) {
    let nextCatalog = instance.Profiles.normalizeCatalog(result);
    if (!isAntigravitySupported(instance, nextCatalog)) {
      const providers = nextCatalog.providers.filter(provider => provider.id !== 'antigravity');
      nextCatalog = instance.Profiles.normalizeCatalog({
        ...nextCatalog,
        providers,
        activeProviderId: nextCatalog.activeProviderId === 'antigravity' ? 'builtin' : nextCatalog.activeProviderId
      });
    }
    if (instance.loaded && nextCatalog.storeRevision < instance.catalog.storeRevision) {
      return { applied: false, change: emptyCatalogChange() };
    }
    const previousCatalog = instance.catalog;
    instance.catalog = nextCatalog;
    instance.loaded = true;
    updateSettingsSummary(instance);
    if (options.updateDialog && instance.dialog.isOpen()) {
      if (options.source === 'cross-tab') {
        instance.dialog.offerCatalog(instance.catalog, options.selectedId);
      } else {
        instance.dialog.setCatalog(instance.catalog, options.selectedId);
      }
    }
    return { applied: true, change: describeCatalogChange(instance, previousCatalog, nextCatalog) };
  }

  function updateSettingsSummary(instance, override = {}) {
    if (!instance.hasCurrentProject()) {
      instance.getSettingsPanelInstance()?.setProviderSummary?.({ summary: instance.tx(
        'Shared model API profiles · open a project to select a provider',
        '共享模型 API 配置 · 进入项目后选择使用的服务'), tone: 'info' });
      return;
    }
    const selectedProviderId = instance.getSelectedProviderId() || 'builtin';
    const catalogProvider = instance.Profiles.getProviderById(
      instance.catalog,
      selectedProviderId
    );
    const selectedProvider = catalogProvider?.id === selectedProviderId
      ? catalogProvider
      : (selectedProviderId === 'builtin'
        ? instance.Profiles.getActiveProvider(instance.catalog)
        : {
          id: selectedProviderId,
          name: selectedProviderId === 'antigravity' ? 'Antigravity' : selectedProviderId,
          kind: selectedProviderId === 'antigravity' ? 'antigravity' : 'custom',
          defaultModelId: instance.getSelectedModel() || '',
          wireApiPreference: '',
          resolvedWireApi: ''
        });
    const summary = override.summary || (selectedProvider.kind === 'builtin'
      ? instance.tx('Built-in Codex · current project', '内置 Codex · 当前项目')
      : `${selectedProvider.name} · ${instance.getSelectedModel() || selectedProvider.defaultModelId || instance.tx('No model', '未配置模型')} · ${instance.tx('Current project', '当前项目')}`);
    instance.getSettingsPanelInstance()?.setProviderSummary?.({
      summary,
      tone: override.tone || (selectedProvider.kind === 'custom'
        && selectedProvider.wireApiPreference === 'auto'
        && !selectedProvider.resolvedWireApi ? 'warning' : 'ok')
    });
  }

  async function notifyChanged(instance, change = emptyCatalogChange(), localChange = {}) {
    try {
      instance.channel?.postMessage?.({ type: 'provider-settings-changed', change, at: Date.now() });
    } catch (_error) {
      // Revision checks remain authoritative when BroadcastChannel is unavailable.
    }
    try {
      await instance.onProviderChanged(instance.catalog, { ...change, ...localChange });
    } catch (error) {
      if (localChange.requireProjection === true) {
        throw error;
      }
      // The authoritative catalog is already saved. A later refresh can retry
      // the local model projection without rolling back the provider change.
    }
  }

  function setupCrossTabRefresh(instance, targetWindow) {
    try {
      instance.channel = new targetWindow.BroadcastChannel('codex-overleaf-provider-settings-v1');
      instance.channel.addEventListener('message', event => {
        if (event.data?.type !== 'provider-settings-changed') {
          return;
        }
        refresh(instance, { updateDialog: instance.dialog.isOpen(), source: 'cross-tab' })
          .then(applied => applied.applied && instance.onProviderChanged(instance.catalog, applied.change))
          .catch(() => {});
      });
    } catch (_error) {
      instance.channel = null;
    }
  }

  function describeCatalogChange(instance, previous, next) {
    const previousActive = instance.Profiles.getActiveProvider(previous);
    const nextActive = instance.Profiles.getActiveProvider(next);
    const providerIds = new Set([
      ...(previous.providers || []).map(provider => provider.id),
      ...(next.providers || []).map(provider => provider.id)
    ]);
    const changedProviderIds = Array.from(providerIds).filter(providerId => {
      const previousProvider = instance.Profiles.getProviderById(previous, providerId);
      const nextProvider = instance.Profiles.getProviderById(next, providerId);
      return modelCatalogSignature(previousProvider) !== modelCatalogSignature(nextProvider);
    });
    return {
      activeProviderChanged: previousActive.id !== nextActive.id,
      activeModelCatalogChanged: modelCatalogSignature(previousActive) !== modelCatalogSignature(nextActive),
      changedProviderIds
    };
  }

  function modelCatalogSignature(provider = {}) {
    provider = provider || {};
    return JSON.stringify({
      id: provider.id || '',
      revision: Number(provider.revision || 0),
      baseUrl: provider.baseUrl || '',
      wireApiPreference: provider.wireApiPreference || '',
      resolvedWireApi: provider.resolvedWireApi || '',
      defaultModelId: provider.defaultModelId || '',
      reasoningAdapter: provider.reasoningAdapter || '',
      reasoningCapability: provider.reasoningCapability || '',
      models: (provider.models || []).map(model => ({
        id: model.id,
        label: model.label,
        reasoningEfforts: model.reasoningEfforts || []
      }))
    });
  }

  function requireCurrentProject(instance) {
    if (!instance.hasCurrentProject()) throw createClientError(
      'provider_project_required', instance.tx('Open an Overleaf project before selecting its provider.', '请先进入 Overleaf 项目，再选择该项目使用的模型服务。'));
  }

  function emptyCatalogChange() {
    return { activeProviderChanged: false, activeModelCatalogChanged: false, changedProviderIds: [] };
  }

  function getProviderSnapshot(instance, providerId) {
    const requestedId = providerId || instance.getSelectedProviderId() || 'builtin';
    const provider = instance.Profiles.getProviderById(instance.catalog, requestedId);
    if (!provider) {
      return {
        providerId: requestedId,
        providerName: 'Unavailable provider',
        providerRevision: 0,
        providerEndpointHost: ''
      };
    }
    let endpointHost = '';
    try {
      endpointHost = provider.baseUrl ? new URL(provider.baseUrl).host : '';
    } catch (_error) {
      endpointHost = '';
    }
    return {
      providerId: provider.id,
      providerName: provider.name || provider.id,
      providerRevision: provider.revision || 0,
      providerEndpointHost: endpointHost
    };
  }

  // Localized message for the error code, followed by the specific reason the
  // Native Host gave (without its "[code] " prefix) when that adds information.
  function formatError(instance, error) {
    const code = error?.code || error?.details?.code || '';
    const english = {};
    const tx = (en, zh) => { english[zh] = en; english[en] = en; return instance.tx(en, zh); };
    const messages = {
      provider_auth_rejected: tx('The provider rejected the API key.', '模型服务拒绝了 API 密钥。'),
      provider_model_not_found: tx('The configured model was not found.', '未找到所配置的模型。'),
      provider_protocol_incompatible: tx('The endpoint is incompatible with the selected API protocol.', '端点与所选 API 协议不兼容。'),
      provider_request_rejected: tx('The provider rejected the probe request. Review the model and compatibility settings.', '模型服务拒绝了探测请求，请检查模型和兼容设置。'),
      provider_agent_tools_incompatible: tx('The model answered, but it could not complete the Codex tool-call loop.', '模型能够回答，但无法完成 Codex 工具调用闭环。'),
      provider_stream_tool_parse_failed: tx('Streaming tool calls were malformed. Test again with Auto or Buffered upstream responses.', '流式工具调用解析异常，请使用“自动”或“缓冲上游响应”后重新测试。'),
      provider_response_invalid: tx('The provider completed without usable text or tool calls.', '模型服务结束了请求，但没有返回可用文本或工具调用。'),
      provider_configuration_invalid: tx('Review the endpoint, authentication, headers, and compatibility settings.', '请检查端点、鉴权、请求头和兼容设置。'),
      provider_connection_timeout: tx('The provider connection timed out.', '连接模型服务超时。'),
      provider_revision_conflict: tx('This provider changed in another tab. Reload it and retry.', '此模型服务已在其他标签页发生变化，请刷新后重试。'),
      provider_protocol_negotiation_required: tx('The Auto protocol could not be negotiated for this model.', '无法为此模型自动协商 API 协议。')
    };
    Object.assign(messages, {
      provider_store_busy: tx('Provider settings are being updated by another Native Host. Retry shortly.', '其他 Native Host 正在更新模型服务设置，请稍后重试。'),
      provider_store_too_large: tx('Provider settings exceed the storage limit. Reduce the configuration and retry.', '模型服务设置超过存储上限，请精简配置后重试。'),
      provider_store_unavailable: tx('Provider settings could not be read or saved. Check the local service and retry.', '无法读取或保存模型服务设置，请检查本机服务后重试。'),
      provider_store_corrupt: tx('Stored provider settings are inconsistent or invalid. Repair the local configuration before retrying.', '已存储的模型服务设置不一致或无效，请修复本机配置后重试。'),
      provider_not_found: tx('The selected provider no longer exists. Refresh the provider list.', '所选模型服务已不存在，请刷新服务列表。'),
      provider_dns_failed: tx('The provider hostname could not be resolved. Check the endpoint and network.', '无法解析模型服务域名，请检查端点和网络。'),
      provider_tls_failed: tx('A secure connection to the provider could not be established. Check the endpoint certificate.', '无法与模型服务建立安全连接，请检查端点证书。'),
      provider_rate_limited: tx('The provider is rate limiting requests. Retry later.', '模型服务已限制请求频率，请稍后重试。'),
      provider_quota_exceeded: tx('The provider account has run out of quota or balance. Check its plan or billing, then retry.', '模型服务账户的配额或余额已用尽。请检查套餐或账单后重试。'),
      provider_base_url_invalid: tx('The Base URL is not valid. Enter a full http(s) address without a user name, password, query string or fragment.', '基础 URL 无效。请填写完整的 http(s) 地址，不要包含用户名、密码、查询参数或片段。'),
      provider_base_url_insecure: tx('The Base URL must use HTTPS. Plain HTTP is allowed only for localhost.', '基础 URL 必须使用 HTTPS；仅 localhost 允许使用 HTTP。'),
      provider_test_spawn_failed: tx('The connection test could not start local Codex. Check that the Codex CLI is installed and runs, then retry.', '连接测试无法启动本机 Codex。请确认 Codex CLI 已安装并可运行后重试。'),
      provider_model_not_configured: tx('The selected model is not configured for this provider.', '当前模型服务未配置所选模型。'),
      provider_selection_unavailable: tx('The selected provider or model is unavailable. Review the project selection.', '所选模型服务或模型不可用，请检查当前项目的选择。'),
      provider_disclosure_required: tx('Confirm the provider endpoint before activation.', '启用前请确认模型服务端点。'),
      provider_secret_invalid: tx('The API key change could not be accepted. Review the key settings.', '无法接受此次 API 密钥变更，请检查密钥设置。'),
      provider_model_catalog_unavailable: tx('The provider model catalog could not be loaded. Retry shortly.', '无法加载模型服务的模型目录，请稍后重试。'),
      antigravity_not_found: tx('Antigravity CLI (agy) was not found on this machine. Install agy and retry.', '本机未找到 Antigravity CLI（agy），请安装 agy 后重试。'),
      antigravity_auth_required: tx('Sign in with Google in Antigravity before activating or loading models.', '请先在 Antigravity 中完成 Google 登录，再启用或加载模型。'),
      antigravity_unsupported_operation: tx('This operation is not supported while Antigravity is selected.', '使用 Antigravity 时不支持此操作。'),
      antigravity_login_timeout: tx('Google sign-in for Antigravity timed out. Click Sign in with Google to try again.', 'Antigravity 的 Google 登录超时，请重新点击“使用 Google 登录”。'),
      antigravity_login_cancelled: tx('Sign-in cancelled', '已取消登录'),
      antigravity_login_failed: tx('Google sign-in for Antigravity failed. Check your browser and network, then retry.', 'Antigravity 的 Google 登录失败，请检查浏览器和网络后重试。'),
      antigravity_status_failed: tx('Could not check Antigravity status. Confirm agy works locally and refresh status.', '无法检查 Antigravity 状态，请确认本机可以运行 agy 后刷新状态。'),
      antigravity_models_unavailable: tx('Antigravity could not load the Gemini model list. Check sign-in status and retry.', 'Antigravity 无法加载 Gemini 模型列表，请检查登录状态后重试。'),
      antigravity_mode_unavailable: tx('Antigravity could not switch to the required permission mode. Update agy and retry.', 'Antigravity 无法切换到所需的权限模式，请更新 agy 后重试。'),
      antigravity_rate_limited: tx('Antigravity reached a request rate or quota limit. Wait briefly and retry.', 'Antigravity 触发了请求频率或配额限制，请稍候重试。'),
      antigravity_runtime_error: tx('Antigravity could not complete this operation. Refresh status and retry.', 'Antigravity 无法完成此操作，请刷新状态后重试。'),
      native_unavailable: tx('The local service is unavailable. Check the Native Host connection.', '本机服务不可用，请检查 Native Host 连接。'),
      provider_request_failed: tx('The provider operation failed. Review the settings and retry.', '模型服务操作失败，请检查设置后重试。')
    });
    const rawMessage = String(error?.details?.message || error?.message || '');
    const message = messages[code]
      || (/^(?:antigravity_|ACP_)/i.test(code) || /\[(?:antigravity_|ACP_)[^\]]*\]/i.test(rawMessage)
        ? messages.antigravity_runtime_error : '');
    // Only Native responses carry a reason; client-side errors are already worded for the user.
    const nativeReason = error?.details?.message ? sanitizeProviderReason(error.details.message) : '';
    const generic = tx('Provider operation failed.', '模型服务操作失败。');
    const genericReason = GENERIC_NATIVE_REASONS.has(comparableText(nativeReason));
    if (!message) {
      if (nativeReason) return genericReason ? generic : reasonText(instance, generic, nativeReason);
      return sanitizeProviderReason(error?.message) || generic;
    }
    const redundant = !nativeReason || genericReason
      || comparableText(nativeReason) === comparableText(english[message] || message);
    return redundant ? message : reasonText(instance, message, nativeReason);
  }

  // Native defaults that add nothing to a localized message.
  const GENERIC_NATIVE_REASONS = new Set(['provider operation failed', 'provider request failed']);

  function reasonText(instance, message, reason) {
    return message + instance.tx(' Reason: ', '原因：') + reason;
  }

  function comparableText(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  // Native already redacts provider messages; this keeps the display copy short
  // and strips internal "[code]" markers and any credential-looking token.
  function sanitizeProviderReason(value) {
    let text = String(value || '')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/^(?:\s*\[[A-Za-z0-9_.:-]+\])+\s*/, '')
      .replace(/\[(?:provider_|antigravity_|ACP_)[A-Za-z0-9_.:-]*\]\s*/gi, '')
      .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
      .replace(/\b(api[_ -]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length > 300) text = text.slice(0, 299).trimEnd() + '…';
    return text;
  }

  function createClientError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function destroy(instance) {
    instance.channel?.close?.();
    instance.dialog?.destroy?.();
  }

  window.CodexOverleafProviderSettingsCoordinator = {
    create,
    formatProviderError: (error, tx = english => english) => formatError({ tx }, error)
  };
})();
