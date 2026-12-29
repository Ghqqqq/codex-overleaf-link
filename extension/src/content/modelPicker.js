(function initCodexOverleafModelPicker() {
  'use strict';

  // Model picker — the model/reasoning/speed catalog, discovery, selects, and
  // config popover carved out of contentRuntime.js (v1.4.8 structural-debt
  // phase 4). Code moved verbatim; runtime collaborators are factory-injected
  // and mutable runtime state is read through lazy getters. The model
  // discovery status lives here with the code that maintains it; the runtime
  // reads it for the diagnostics bundle via getModelDiscovery().
  function create(deps = {}) {
    const {
      tr,
      tx,
      getLocale,
      sendBackgroundNative,
      getProviderSelection,
      readSelectedSpeedInput,
      getRenderedModelEntries,
      persistPanelInputs,
      closeDiagnosticsMenu,
      closeCustomInstructionsSettings,
      closeContextTray,
      closeSlashMenu,
      getPanel,
      getState
    } = deps;
    const Support = deps.Support;
    const {
      formatCompactModelLabel,
      normalizeModelOptionId,
      normalizeReasoningEffortsForSelect,
      normalizeSpeedTiersForSelect,
      retainSelectedModel
    } = Support;

  let modelDiscovery = { status: 'fallback', source: 'fallback', fetchedAt: '', provisional: true };
  let modelLoadGeneration = 0;
  // The service name from the last model-list response. Kept outside
  // modelDiscovery so the diagnostics bundle keeps its existing fields.
  let discoveredProvider = { id: '', name: '' };
  const CHOICE_DATASET_KEYS = ['reasoningChoice', 'modelChoice', 'speedChoice'];
  const MENU_ITEM_SELECTOR = '.codex-model-config-choice, [data-model-provider-settings]';

  function getModelDiscovery() {
    return modelDiscovery;
  }

  function getActiveElement() {
    return typeof document !== 'undefined' ? document.activeElement || null : null;
  }

  function isFocusLost(active) {
    return !active || (typeof document !== 'undefined' && active === document.body);
  }

  function getModelConfigMenuItems(popover) {
    return Array.from(popover?.querySelectorAll?.(MENU_ITEM_SELECTOR) || []).filter(item => {
      if (item.disabled) return false;
      for (let node = item; node && node !== popover; node = node.parentElement) {
        if (node.hidden) return false;
      }
      return true;
    });
  }

  // Escape closes and returns focus to the trigger; arrows, Home and End move
  // within the menu items. Installed on the document by the runtime.
  function handleModelConfigKeydown(event) {
    const popover = getPanel()?.querySelector('[data-model-config-popover]');
    const button = getPanel()?.querySelector('[data-model-config-toggle]');
    if (!popover || !button || popover.hidden || !event) {
      return false;
    }
    const active = getActiveElement();
    const inPopover = Boolean(active && popover.contains(active));
    if (event.key === 'Escape') {
      closeModelConfigPopover();
      if (inPopover || active === button || isFocusLost(active)) {
        button.focus?.();
      }
      return true;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || (!inPopover && active !== button)) {
      return false;
    }
    const items = getModelConfigMenuItems(popover);
    if (!items.length) {
      return false;
    }
    const index = inPopover ? items.indexOf(active) : -1;
    let next;
    if (event.key === 'Home' || (event.key === 'ArrowDown' && index < 0)) next = items[0];
    else if (event.key === 'End' || (event.key === 'ArrowUp' && index < 0)) next = items[items.length - 1];
    else if (event.key === 'ArrowDown') next = items[(index + 1) % items.length];
    else next = items[(index - 1 + items.length) % items.length];
    event.preventDefault?.();
    next.focus?.();
    return true;
  }

  // A re-render replaces the choice buttons. Keep keyboard focus on the
  // option with the same value instead of dropping it to the page.
  function captureFocusedModelChoice() {
    const popover = getPanel()?.querySelector('[data-model-config-popover]');
    const active = getActiveElement();
    if (!popover || !active || !popover.contains(active)) {
      return null;
    }
    const key = CHOICE_DATASET_KEYS.find(name => active.dataset?.[name] !== undefined);
    return key ? { popover, element: active, key, value: active.dataset[key] } : null;
  }

  function restoreFocusedModelChoice(snapshot) {
    if (!snapshot || snapshot.popover.hidden || snapshot.popover.contains(snapshot.element)) {
      return;
    }
    // Leave a focus the user has moved elsewhere in the meantime.
    const active = getActiveElement();
    if (active && active !== snapshot.element && !isFocusLost(active)) {
      return;
    }
    const items = getModelConfigMenuItems(snapshot.popover);
    const target = items.find(item => item.dataset?.[snapshot.key] === snapshot.value)
      || items.find(item => item.dataset?.[snapshot.key] !== undefined)
      || items[0]
      || getPanel()?.querySelector('[data-model-config-toggle]');
    target?.focus?.();
  }

  function toggleModelConfigPopover() {
    const popover = getPanel()?.querySelector('[data-model-config-popover]');
    const button = getPanel()?.querySelector('[data-model-config-toggle]');
    if (!popover || !button) {
      return;
    }

    const open = popover.hidden;
    if (open) {
      closeDiagnosticsMenu();
      closeContextTray();
      closeCustomInstructionsSettings();
      if (typeof closeSlashMenu === 'function') {
        closeSlashMenu();
      }
      renderModelConfigChoices();
    }
    popover.hidden = !open;
    button.dataset.active = open ? 'true' : 'false';
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function closeModelConfigPopover() {
    const popover = getPanel()?.querySelector('[data-model-config-popover]');
    const button = getPanel()?.querySelector('[data-model-config-toggle]');
    if (!popover || !button) {
      return;
    }
    popover.hidden = true;
    button.dataset.active = 'false';
    button.setAttribute('aria-expanded', 'false');
  }

  async function handleModelConfigChoiceClick(event) {
    if (event.target?.closest?.('[data-model-provider-settings]')) {
      event.preventDefault();
      closeModelConfigPopover();
      // The provider settings pane shows its own load errors.
      try {
        Promise.resolve(deps.openProviderSettings?.()).catch(() => {});
      } catch (_error) {
        // Same as a rejected open: nothing more to report here.
      }
      return;
    }
    const choice = event.target?.closest?.('[data-reasoning-choice], [data-model-choice], [data-speed-choice]');
    if (!choice || choice.disabled) {
      return;
    }
    event.preventDefault();

    const modelSelect = getPanel()?.querySelector('[data-model]');
    const reasoningSelect = getPanel()?.querySelector('[data-reasoning]');
    const speedSelect = getPanel()?.querySelector('[data-speed]');
    const changedInput = choice.dataset.reasoningChoice ? reasoningSelect
      : choice.dataset.modelChoice ? modelSelect : choice.dataset.speedChoice ? speedSelect : null;
    const value = choice.dataset.reasoningChoice || choice.dataset.modelChoice || choice.dataset.speedChoice;
    const option = Array.from(changedInput?.options || []).find(item => item.value === value);
    if (!changedInput || changedInput.disabled || !option || option.disabled) return;

    changedInput.value = value;
    if (changedInput === modelSelect) {
      renderReasoningOptions(getRenderedModelEntries());
      renderSpeedOptions(getRenderedModelEntries());
    }

    renderModelConfigChoices();
    updateModelDisplay();
    await persistPanelInputs({ type: 'change', target: changedInput });
  }
  async function loadModelOptions(providerSelection, options = {}) {
    const generation = ++modelLoadGeneration;
    const selection = providerSelection || getProviderSelection?.() || null;
    const selectedModel = resolveSelectedModel();
    const modelCatalog = getModelCatalog();
    const fallbackModels = modelCatalog.FALLBACK_MODELS;

    try {
      const response = await sendBackgroundNative({
        method: 'codex.models',
        params: selection ? { providerSelection: selection } : {}
      });
      if (generation !== modelLoadGeneration) {
        return { stale: true };
      }
      options.assertCurrent?.();
      const responseProviderId = response?.result?.providerId || '';
      if (selection?.providerId && responseProviderId && responseProviderId !== selection.providerId) {
        return { stale: true };
      }
      if (response?.ok && selection?.providerId && selection.providerId !== 'builtin'
        && Number(response?.result?.providerRevision) !== Number(selection.providerRevision)) {
        return { stale: true };
      }
      const currentSelectedModel = resolveSelectedModel() || selectedModel;
      const hasDiscoveredModels = response?.ok
        && Array.isArray(response.result?.models)
        && response.result.models.length > 0;
      if (!hasDiscoveredModels && !Support.shouldUseBuiltInFallback(response)) {
        applyUnavailableModelOptions(response?.error, selection?.providerId);
        return { stale: false, error: response?.error || { code: 'provider_models_unavailable' } };
      }
      const sourceModels = hasDiscoveredModels ? response.result.models : fallbackModels;
      const preserveBuiltin = (selection?.providerId || 'builtin') === 'builtin' && (getState()?.providerId || 'builtin') === 'builtin';
      const retainedSelectedModel = retainSelectedModel(sourceModels, currentSelectedModel, { preserveUnavailable: preserveBuiltin })
        || (responseProviderId && responseProviderId !== 'builtin'
          ? retainSelectedModel(sourceModels, response.result?.defaultModelId) : '');
      const normalized = modelCatalog.normalizeDiscoveredModels({ models: sourceModels, selectedModel: retainedSelectedModel });
      if (normalized.usedFallback && response.result?.providerId && response.result.providerId !== 'builtin') {
        applyUnavailableModelOptions({ code: 'provider_model_catalog_invalid', message: 'The active provider returned no usable models.' }, response.result?.providerId);
        return {
          stale: false,
          error: { code: 'provider_model_catalog_invalid', message: 'The active provider returned no usable models.' }
        };
      }
      const renderedModels = preserveBuiltin
        ? Support.preserveSelectedCapabilities(normalized.models, retainedSelectedModel, getState(), !hasDiscoveredModels || response.result?.source === 'fallback')
        : normalized.models;
      discoveredProvider = {
        id: String(responseProviderId || selection?.providerId || ''),
        name: typeof response?.result?.providerName === 'string' ? response.result.providerName.trim() : ''
      };
      renderModelOptions(renderedModels, retainedSelectedModel, { allowUnknownSelected: false });
      modelDiscovery = {
        status: hasDiscoveredModels && !normalized.usedFallback && response.result?.source !== 'fallback' ? 'discovered' : 'fallback',
        source: hasDiscoveredModels ? response.result?.source || 'unknown' : 'fallback',
        fetchedAt: hasDiscoveredModels ? response.result?.fetchedAt || '' : '',
        errorCode: hasDiscoveredModels ? '' : response?.error?.code || '',
        errorMessage: hasDiscoveredModels ? '' : response?.error?.message || '',
        providerId: responseProviderId || selection?.providerId || 'builtin',
        providerRevision: Number(response?.result?.providerRevision || selection?.providerRevision || 0)
      };
      updateModelDisplay();
      if (options.persist !== false) {
        await persistPanelInputs();
      }
      return {
        stale: false,
        providerId: modelDiscovery.providerId,
        selectedModel: resolveSelectedModel()
      };
    } catch (error) {
      if (generation !== modelLoadGeneration) {
        return { stale: true };
      }
      options.assertCurrent?.();
      applyUnavailableModelOptions(error, selection?.providerId);
      return { stale: false, error };
    }
  }

  function applyUnavailableModelOptions(error, providerId = '') {
    const selectedModel = resolveSelectedModel();
    const modelSelect = getPanel()?.querySelector('[data-model]');
    if (modelSelect) {
      modelSelect.textContent = '';
      const option = document.createElement('option');
      option.value = selectedModel;
      option.textContent = tx('Models unavailable', '模型不可用');
      option.disabled = true;
      modelSelect.append(option);
      modelSelect.value = selectedModel;
      modelSelect.disabled = true;
    }
    modelDiscovery = {
      status: 'unavailable',
      source: providerId === 'antigravity' ? 'antigravity' : 'custom-provider',
      fetchedAt: '',
      errorCode: error?.code || '',
      errorMessage: error?.message || (error ? String(error) : '')
    };
    const pendingModels = Support.preserveSelectedCapabilities(
      [{ id: selectedModel, unverified: true }], selectedModel, getState(), true
    );
    renderReasoningOptions(pendingModels);
    renderSpeedOptions(pendingModels);
    for (const selector of ['[data-reasoning]', '[data-speed]']) {
      const input = getPanel()?.querySelector(selector);
      if (input) input.disabled = true;
    }
    renderModelConfigChoices();
    updateModelDisplay();
  }

  function applyFallbackModelOptions(selectedModel, error) {
    const modelCatalog = getModelCatalog();
    const fallbackModels = modelCatalog.FALLBACK_MODELS;
    const sourceModels = fallbackModels;
    const retainedSelectedModel = retainSelectedModel(sourceModels, selectedModel, { preserveUnavailable: (getState()?.providerId || 'builtin') === 'builtin' });
    const normalized = modelCatalog.normalizeDiscoveredModels({ models: sourceModels, selectedModel: retainedSelectedModel });
    renderModelOptions(Support.preserveSelectedCapabilities(normalized.models, retainedSelectedModel, getState(), true), retainedSelectedModel);
    modelDiscovery = {
      status: 'fallback',
      source: 'fallback',
      fetchedAt: '',
      errorCode: error?.code || '',
      errorMessage: error?.message || (error ? String(error) : '')
    };
    updateModelDisplay();
  }

  function getModelCatalog() {
    return Support.getModelCatalog({ getPanel });
  }

  function renderModelOptions(models, selectedModel, options = {}) {
    const modelSelect = getPanel()?.querySelector('[data-model]');
    if (!modelSelect) {
      return;
    }

    const selectedId = normalizeModelOptionId(selectedModel);
    if (options.provisionalSelected === true) {
      models = [...(Array.isArray(models) ? models : [])];
      if (selectedId && !models.some(model => normalizeModelOptionId(model?.id) === selectedId)) {
        models.push({ id: selectedId, label: selectedId, unverified: true });
      }
      models = Support.preserveSelectedCapabilities(models, selectedId, getState(), true);
    }
    modelSelect.textContent = '';
    modelSelect.disabled = false;
    let renderedSelected = false;
    let firstModelId = '';

    for (const model of Array.isArray(models) ? models : []) {
      const id = normalizeModelOptionId(model?.id);
      if (!id) {
        continue;
      }
      if (!firstModelId) {
        firstModelId = id;
      }
      const option = document.createElement('option');
      option.value = id;
      option.textContent = model.unverified && model.label === `${id} (custom)` ? tx(`${id} (custom)`, `${id}（自定义）`) : model.label;
      option.dataset.reasoningEfforts = normalizeReasoningEffortsForSelect(model.reasoningEfforts).join(',');
      option.dataset.defaultReasoningEffort = model.defaultReasoningEffort || '';
      option.dataset.reasoningPresentation = model.reasoningPresentation || '';
      option.dataset.speedTiers = normalizeSpeedTiersForSelect(model.speedTiers).join(',');
      option.dataset.defaultSpeedTier = model.defaultSpeedTier || 'standard';
      if (model.unverified) {
        option.dataset.unverified = 'true';
      }
      modelSelect.append(option);
      if (id === selectedId) {
        renderedSelected = true;
      }
    }

    if (selectedId && !renderedSelected && options.allowUnknownSelected !== false) {
      const option = document.createElement('option');
      option.value = selectedId;
      option.textContent = tx(`${selectedId} (custom)`, `${selectedId}（自定义）`);
      option.dataset.reasoningEfforts = '';
      option.dataset.defaultReasoningEffort = '';
      option.dataset.reasoningPresentation = 'none';
      option.dataset.speedTiers = 'standard';
      option.dataset.defaultSpeedTier = 'standard';
      option.dataset.unverified = 'true';
      modelSelect.append(option);
      renderedSelected = true;
    }

    if (selectedId && renderedSelected) {
      modelSelect.value = selectedId;
    } else if (firstModelId) {
      modelSelect.value = firstModelId;
    }
    renderReasoningOptions(models);
    renderSpeedOptions(models);
    renderModelConfigChoices();
    updateModelDisplay();
  }

  function renderSpeedOptions(models) {
    const speedSelect = getPanel()?.querySelector('[data-speed]');
    const modelSelect = getPanel()?.querySelector('[data-model]');
    if (!speedSelect || !modelSelect) {
      return;
    }

    const selectedModel = normalizeModelOptionId(modelSelect.value);
    const model = (Array.isArray(models) ? models : []).find(item => normalizeModelOptionId(item?.id) === selectedModel);
    const speedTiers = normalizeSpeedTiersForSelect(model?.speedTiers);
    const selectedSpeed = speedTiers.includes(getState()?.speedTier) ? getState().speedTier : (model?.defaultSpeedTier || 'standard');
    speedSelect.textContent = '';
    for (const tier of speedTiers) {
      const option = document.createElement('option');
      option.value = tier;
      option.textContent = formatSpeedTierLabel(tier);
      speedSelect.append(option);
    }
    speedSelect.value = speedTiers.includes(selectedSpeed) ? selectedSpeed : 'standard';
    speedSelect.disabled = speedTiers.length <= 1;
    speedSelect.title = speedSelect.disabled
      ? tx('Fast mode is not available for this model.', '当前模型不支持 Fast 模式。')
      : tx('Codex speed tier. Fast mode uses extra credits.', 'Codex 速度档；Fast 会消耗额外 credits。');
    renderModelConfigChoices();
  }

  function renderReasoningOptions(models) {
    const reasoningSelect = getPanel()?.querySelector('[data-reasoning]');
    const modelSelect = getPanel()?.querySelector('[data-model]');
    if (!reasoningSelect || !modelSelect) {
      return;
    }

    const selectedModel = normalizeModelOptionId(modelSelect.value);
    const model = (Array.isArray(models) ? models : []).find(item => normalizeModelOptionId(item?.id) === selectedModel);
    const presentation = model?.reasoningPresentation || 'effort';
    let efforts = normalizeReasoningEffortsForSelect(model?.reasoningEfforts);
    if (!efforts.length) {
      efforts = presentation === 'none' ? ['none'] : ['low', 'medium', 'high', 'xhigh'];
    }
    const current = getState()?.reasoningEffort || reasoningSelect.value || '';
    const fallback = efforts.includes(model?.defaultReasoningEffort)
      ? model.defaultReasoningEffort
      : efforts.includes('high') ? 'high' : efforts[0];

    reasoningSelect.textContent = '';
    for (const effort of efforts) {
      const option = document.createElement('option');
      option.value = effort;
      option.textContent = formatReasoningEffortLabel(effort, presentation);
      reasoningSelect.append(option);
    }
    reasoningSelect.value = efforts.includes(current) ? current : fallback;
    reasoningSelect.disabled = presentation === 'none';
    reasoningSelect.dataset.presentation = presentation;
  }

  function renderModelConfigChoices() {
    const focused = captureFocusedModelChoice();
    renderReasoningChoices();
    renderModelChoices();
    renderSpeedChoices();
    renderModelServiceRow();
    syncModelConfigChoices();
    restoreFocusedModelChoice(focused);
  }

  // Each section is a labelled group; the visible header repeats the label.
  function appendModelConfigGroupHeader(list, labelKey) {
    const label = tr(labelKey);
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', label);
    const header = document.createElement('div');
    header.className = 'codex-model-config-group';
    header.dataset.modelConfigGroup = labelKey;
    header.setAttribute('aria-hidden', 'true');
    header.textContent = label;
    list.append(header);
  }

  function getProviderDisplayName() {
    const providerId = String(getState()?.providerId || 'builtin').trim() || 'builtin';
    if (providerId === 'builtin') {
      return tr('modelServiceBuiltin');
    }
    let name = '';
    try {
      name = String(deps.getProviderName?.(providerId) || '').trim();
    } catch (_error) {
      name = '';
    }
    if (!name && discoveredProvider.id === providerId) {
      name = discoveredProvider.name;
    }
    if (name) {
      return name;
    }
    return providerId === 'antigravity' ? 'Antigravity' : tr('modelServiceCustom');
  }

  // Last row: the current model service by name, and the way to its settings.
  function renderModelServiceRow() {
    const popover = getPanel()?.querySelector('[data-model-config-popover]');
    if (!popover) {
      return;
    }
    let row = popover.querySelector('[data-model-service-row]');
    if (!row) {
      const divider = document.createElement('div');
      divider.className = 'codex-model-config-divider';
      row = document.createElement('div');
      row.className = 'codex-model-config-section codex-model-config-service';
      row.dataset.modelServiceRow = '';
      row.setAttribute('role', 'group');
      const header = document.createElement('div');
      header.className = 'codex-model-config-group';
      header.dataset.modelConfigGroup = 'modelServiceLabel';
      header.setAttribute('aria-hidden', 'true');
      const line = document.createElement('div');
      line.className = 'codex-model-config-service-line';
      const name = document.createElement('span');
      name.className = 'codex-model-config-service-name';
      name.dataset.modelServiceName = '';
      name.setAttribute('aria-hidden', 'true');
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'codex-model-config-service-action';
      action.dataset.modelProviderSettings = '';
      action.setAttribute('role', 'menuitem');
      line.append(name, action);
      row.append(header, line);
      const inputs = popover.querySelector('.codex-model-config-inputs');
      if (inputs && inputs.parentElement === popover) {
        popover.insertBefore(divider, inputs);
        popover.insertBefore(row, inputs);
      } else {
        popover.append(divider, row);
      }
    }
    const providerName = getProviderDisplayName();
    const label = tr('modelServiceLabel');
    row.setAttribute('aria-label', `${label}: ${providerName}`);
    const header = row.querySelector('[data-model-config-group]');
    if (header) header.textContent = label;
    const name = row.querySelector('[data-model-service-name]');
    if (name) {
      name.textContent = providerName;
      name.title = tr('modelServiceTitle', { name: providerName });
    }
    const action = row.querySelector('[data-model-provider-settings]');
    if (action) action.textContent = tr('modelServiceSettings');
  }

  function renderReasoningChoices() {
    const list = getPanel()?.querySelector('[data-reasoning-choice-list]');
    const reasoningSelect = getPanel()?.querySelector('[data-reasoning]');
    if (!list || !reasoningSelect) {
      return;
    }
    list.textContent = '';
    const hidden = reasoningSelect.dataset.presentation === 'none';
    list.hidden = hidden;
    if (list.nextElementSibling?.classList?.contains('codex-model-config-divider')) {
      list.nextElementSibling.hidden = hidden;
    }
    appendModelConfigGroupHeader(list, 'reasoningLabel');
    for (const option of Array.from(reasoningSelect.options || [])) {
      list.append(createModelConfigChoice({
        value: option.value,
        label: formatReasoningEffortLabel(option.value, reasoningSelect.dataset.presentation),
        datasetName: 'reasoningChoice',
        disabled: reasoningSelect.disabled || option.disabled
      }));
    }
  }

  function renderModelChoices() {
    const list = getPanel()?.querySelector('[data-model-choice-list]');
    const modelSelect = getPanel()?.querySelector('[data-model]');
    if (!list || !modelSelect) {
      return;
    }
    list.textContent = '';
    appendModelConfigGroupHeader(list, 'modelLabel');
    for (const option of Array.from(modelSelect.options || [])) {
      if (option.dataset.unverified === 'true' && [`${option.value} (custom)`, `${option.value}（自定义）`].includes(option.textContent)) option.textContent = tx(`${option.value} (custom)`, `${option.value}（自定义）`);
      const choice = createModelConfigChoice({
        value: option.value,
        label: option.textContent || option.value,
        datasetName: 'modelChoice',
        disabled: modelSelect.disabled || option.disabled
      });
      choice.title = option.textContent || option.value;
      list.append(choice);
    }
  }

  function renderSpeedChoices() {
    const list = getPanel()?.querySelector('[data-speed-choice-list]');
    const speedSelect = getPanel()?.querySelector('[data-speed]');
    if (!list || !speedSelect) {
      return;
    }
    list.textContent = '';
    // A single speed tier is no choice: hide the section and its divider.
    const options = Array.from(speedSelect.options || []);
    const hidden = options.length <= 1;
    list.hidden = hidden;
    if (list.previousElementSibling?.classList?.contains('codex-model-config-divider')) {
      list.previousElementSibling.hidden = hidden;
    }
    if (hidden) {
      return;
    }
    appendModelConfigGroupHeader(list, 'speedLabel');
    for (const option of options) {
      const choice = createModelConfigChoice({
        value: option.value,
        label: formatSpeedTierLabel(option.value),
        datasetName: 'speedChoice',
        disabled: speedSelect.disabled || option.disabled
      });
      list.append(choice);
    }
  }

  function createModelConfigChoice({ value, label, datasetName, disabled = false }) {
    const button = document.createElement('button');
    button.type = 'button';
    button.disabled = disabled;
    button.className = 'codex-model-config-choice';
    button.dataset[datasetName] = value;
    button.setAttribute('role', 'menuitemradio');
    button.setAttribute('aria-checked', 'false');

    const text = document.createElement('span');
    text.className = 'codex-model-config-choice-label';
    text.textContent = label;
    button.append(text);

    const check = document.createElement('span');
    check.className = 'codex-model-config-check';
    check.innerHTML = '<svg class="codex-glyph" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="m3.5 8 3 3 6-6"/></svg>';
    check.setAttribute('aria-hidden', 'true');
    button.append(check);
    return button;
  }

  function syncModelConfigChoices() {
    const selectedModel = getPanel()?.querySelector('[data-model]')?.value || '';
    const selectedReasoning = getPanel()?.querySelector('[data-reasoning]')?.value || '';
    const selectedSpeed = getPanel()?.querySelector('[data-speed]')?.value || 'standard';
    syncChoiceGroup('[data-model-choice]', selectedModel);
    syncChoiceGroup('[data-reasoning-choice]', selectedReasoning);
    syncChoiceGroup('[data-speed-choice]', selectedSpeed);
  }

  function syncChoiceGroup(selector, selectedValue) {
    for (const button of getPanel()?.querySelectorAll(selector) || []) {
      const value = button.dataset.modelChoice || button.dataset.reasoningChoice || button.dataset.speedChoice || '';
      const active = value === selectedValue;
      button.dataset.active = active ? 'true' : 'false';
      button.setAttribute('aria-checked', active ? 'true' : 'false');
    }
  }

  function formatSpeedTierLabel(tier) {
    return tier === 'fast' ? tx('Fast', '快速') : tx('Standard', '标准');
  }

  function formatReasoningEffortLabel(effort, presentation = '') {
    if (presentation === 'toggle') {
      return effort === 'none' ? tx('Off', '关闭') : tx('On', '开启');
    }
    if (presentation === 'deepseek') {
      if (effort === 'none') return tx('Off', '关闭');
      if (effort === 'xhigh') return 'Max';
    }
    const labels = getLocale() === 'zh'
      ? { none: '关闭', minimal: '最小', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大', ultra: '极限' }
      : { none: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra' };
    return labels[effort] || effort || '';
  }

  function resolveSelectedModel() {
    return getPanel()?.querySelector('[data-model]')?.value || getState()?.model || '';
  }

  // Names the model service; the raw discovery source token (for example
  // custom-provider or codex-cache) stays in diagnostics only.
  function getModelDiscoverySourceLabel() {
    const name = getProviderDisplayName();
    if (modelDiscovery.errorCode || modelDiscovery.errorMessage) {
      const status = modelDiscovery.status === 'fallback'
        ? `${tr('modelSourceFailed')} · ${tr('modelSourceFallback')}`
        : tr('modelSourceFailed');
      return tr('modelServiceStatus', { name, status });
    }
    if (modelDiscovery.source === 'fallback') {
      return tr('modelServiceStatus', { name, status: tr('modelSourceFallback') });
    }
    return name;
  }

  function updateModelDisplay() {
    const modelSelect = getPanel()?.querySelector('[data-model]');
    const modelDisplay = getPanel()?.querySelector('[data-model-display]');
    const reasoningDisplay = getPanel()?.querySelector('[data-reasoning-display]');
    const speedIndicator = getPanel()?.querySelector('[data-speed-indicator]');
    const configButton = getPanel()?.querySelector('[data-model-config-toggle]');
    if (!modelSelect || !modelDisplay) {
      return;
    }
    const fullLabel = modelSelect.options[modelSelect.selectedIndex]?.textContent || modelSelect.value;
    modelDisplay.textContent = formatCompactModelLabel(fullLabel);
    const sourceTitle = tr('modelDisplayTitle', {
      label: fullLabel,
      source: getModelDiscoverySourceLabel()
    });
    modelDisplay.title = sourceTitle;
    if (reasoningDisplay) {
      const reasoningSelect = getPanel()?.querySelector('[data-reasoning]');
      const presentation = reasoningSelect?.dataset.presentation || '';
      reasoningDisplay.hidden = presentation === 'none';
      reasoningDisplay.textContent = presentation === 'none'
        ? ''
        : formatReasoningEffortLabel(reasoningSelect?.value || getState()?.reasoningEffort || '', presentation);
    }
    if (speedIndicator) {
      speedIndicator.hidden = readSelectedSpeedInput() !== 'fast';
    }
    if (configButton) {
      configButton.title = [
        sourceTitle,
        reasoningDisplay?.textContent ? `${tx('Reasoning', '推理')}: ${reasoningDisplay.textContent}` : '',
        readSelectedSpeedInput() === 'fast' ? tx('Fast mode', '快速模式') : tx('Standard speed', '标准速度')
      ].filter(Boolean).join(' · ');
    }
    deps.onSelectionRendered?.();
  }

    return {
      getModelDiscovery,
      toggleModelConfigPopover,
      closeModelConfigPopover,
      handleModelConfigChoiceClick,
      handleModelConfigKeydown,
      loadModelOptions,
      applyFallbackModelOptions,
      applyUnavailableModelOptions,
      getModelCatalog,
      renderModelOptions,
      renderReasoningOptions,
      renderSpeedOptions,
      renderModelConfigChoices,
      resolveSelectedModel,
      normalizeModelOptionId,
      updateModelDisplay
    };
  }

  window.CodexOverleafModelPicker = { create };
})();
