(function initCodexOverleafPanelRenderer() {
  'use strict';

  const ROOT_CLASS = 'codex-overleaf-panel-mounted';
  const RESIZE_CLASS = 'codex-overleaf-panel-resizing';
  const RESIZE_THRESHOLD_PX = 3;
  const COMPACT_CLASS = 'codex-overleaf-panel-compact';
  const LAUNCHER_VISIBILITY_STORAGE_KEY = 'codex-overleaf:launcher-visible';
  const PANEL_CLOSED_STORAGE_KEY = 'codex-overleaf:panel-closed';
  const RESIZE_KEY_STEP_PX = 16;
  const RESIZE_KEY_PERSIST_DELAY_MS = 400;
  // Queued inputs run on their own; paused ones wait for the user.
  const RUNNABLE_INPUT_STATUSES = new Set(['queued', 'claimed', 'executing', 'steering']);
  // Update phases the panel must show: in progress, rolling back or failed.
  const UPDATE_PANEL_STATES = new Set(['downloading', 'staged', 'waiting_for_idle', 'applying', 'awaiting_health',
    'rolling_back', 'failed', 'rolled_back']);
  let confirmSequence = 0;

  function codexIcon(name) {
    const icons = {
      refresh: '<path d="M4.2 5.3A5 5 0 1 1 3.6 10"/><path d="M4.2 2.2v3.1H1.1"/>',
      plus: '<path d="M8 3.2v9.6"/><path d="M3.2 8h9.6"/>',
      panel: '<rect x="2.3" y="2.3" width="11.4" height="11.4" rx="2"/><path d="M9.2 2.5v11"/><path d="M5.1 6.1h1.5M5.1 8h1.5M5.1 9.9h1.5"/>',
      collapse: '<path d="m6.1 3.3 4.7 4.7-4.7 4.7"/>',
      chevronDown: '<path d="m4.4 6.4 3.6 3.6 3.6-3.6"/>',
      settings: '<path d="M3.4 5.2h5.9"/><path d="M11.7 5.2h.9"/><path d="M10.1 3.6v3.2"/><path d="M3.4 10.8h1"/><path d="M6.8 10.8h5.8"/><path d="M5.9 9.2v3.2"/>'
    };
    const safeName = Object.prototype.hasOwnProperty.call(icons, name) ? name : 'settings';
    return `<span class="codex-icon codex-icon-${safeName}" aria-hidden="true"><svg viewBox="0 0 16 16" focusable="false">${icons[safeName]}</svg></span>`;
  }

  function create(options = {}) {
    const doc = options.document || document;
    const container = options.container || doc.documentElement;
    const panelEl = doc.createElement('aside');
    const launcherEl = doc.createElement('button');
    const callbacks = options.callbacks || {};
    const instance = {
      panelEl,
      launcherEl,
      callbacks,
      defaultWidth: options.defaultWidth || 380,
      minWidth: options.minWidth || 340,
      maxWidth: options.maxWidth || 760,
      pageMinWidth: options.pageMinWidth || 520,
      lastDesktopWidth: options.initialWidth || options.defaultWidth || 380,
      listeners: [],
      document: doc,
      window: options.window || window,
      chromeApi: options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null),
      storageChangeListener: null
    };

    launcherEl.id = 'codex-overleaf-launcher';
    launcherEl.type = 'button';
    launcherEl.title = options.launcherLabel || 'Show or hide Codex panel';
    launcherEl.setAttribute('aria-label', launcherEl.title);
    launcherEl.setAttribute('aria-expanded', 'false');
    launcherEl.innerHTML = codexIcon('panel');

    panelEl.id = options.panelId || 'codex-overleaf-panel';
    panelEl.dataset.view = 'session';
    panelEl.innerHTML = `
      <div class="codex-panel-resize-handle" data-panel-resize-handle title="Drag or use the arrow keys to resize the Codex panel. Double-click to reset." aria-label="Drag or use the arrow keys to resize the Codex panel. Double-click to reset." role="separator" aria-orientation="vertical" tabindex="0"></div>
      <div class="codex-vscode-head" data-panel-header>
        <div class="codex-vscode-title">CODEX</div>
        <div class="codex-thread-title codex-head-session" data-session-label>
          <button type="button" class="codex-thread-title-trigger" data-session-menu-trigger aria-haspopup="dialog" aria-expanded="false">
            <span class="codex-thread-title-text" data-session-label-text></span>
            <span class="codex-thread-title-chevron">${codexIcon('chevronDown')}</span>
          </button>
          <input type="text" class="codex-thread-title-input" data-session-rename-input maxlength="80" hidden>
          <div class="codex-session-menu" data-session-menu role="dialog" hidden></div>
        </div>
        <div class="codex-vscode-head-actions" aria-label="Codex actions">
          <div data-diagnostics-slot></div>
          <button type="button" data-new-session title="New Session" aria-label="New Session">${codexIcon('plus')}</button>
          <button type="button" data-custom-instructions-settings title="Project Settings" aria-label="Project Settings" aria-expanded="false">${codexIcon('settings')}</button>
          <button type="button" data-close-panel title="Close Codex panel" aria-label="Close Codex panel">${codexIcon('collapse')}</button>
        </div>
      </div>
      <div data-settings-slot></div>
      <div class="codex-vscode-main" data-main>
        <div data-session-slot></div>
        <div class="codex-toast-region" data-toast-region aria-live="polite" aria-atomic="false"></div>
        <section class="codex-thread-section">
          <div class="col-log" data-log></div>
        </section>
      </div>
      <div class="codex-probe-line" data-probe-status>Checking Overleaf state...</div>
      <div data-composer-slot></div>
    `;

    container.append(panelEl);
    container.append(launcherEl);
    doc.documentElement.classList.add(ROOT_CLASS);

    instance.headerEl = panelEl.querySelector('[data-panel-header]');
    instance.bodyEl = panelEl.querySelector('[data-main]');
    instance.diagnosticsSlot = panelEl.querySelector('[data-diagnostics-slot]');
    instance.settingsSlot = panelEl.querySelector('[data-settings-slot]');
    instance.sessionSlot = panelEl.querySelector('[data-session-slot]');
    instance.composerSlot = panelEl.querySelector('[data-composer-slot]');

    bind(instance, panelEl, 'click', event => event.stopPropagation());
    bind(instance, panelEl, 'mousedown', event => event.stopPropagation());
    bind(instance, panelEl.querySelector('[data-new-session]'), 'click', () => callbacks.onNewSession?.());
    bind(instance, panelEl.querySelector('[data-custom-instructions-settings]'), 'click', () => callbacks.onSettingsClick?.());
    bind(instance, panelEl.querySelector('[data-close-panel]'), 'click', () => callbacks.onClosePanel?.());
    bind(instance, launcherEl, 'click', () => callbacks.onLauncherToggle?.());
    bind(instance, panelEl.querySelector('[data-panel-resize-handle]'), 'pointerdown', event => startResize(instance, event));
    bind(instance, panelEl.querySelector('[data-panel-resize-handle]'), 'dblclick', event => {
      event?.preventDefault?.();
      setWidth(instance, instance.defaultWidth, { notify: false });
      callbacks.onWidthChange?.(instance.defaultWidth, { persist: true });
    });
    bind(instance, panelEl.querySelector('[data-panel-resize-handle]'), 'keydown', event => resizeWithKeyboard(instance, event));
    bind(instance, instance.window, 'resize', () => {
      setWidth(instance, instance.lastDesktopWidth || instance.defaultWidth, { notify: true, persist: false });
    });

    setWidth(instance, options.initialWidth || instance.defaultWidth, { notify: false });
    initializeLauncherVisibility(instance);

    return {
      panelEl,
      launcherEl,
      headerEl: instance.headerEl,
      bodyEl: instance.bodyEl,
      diagnosticsSlot: instance.diagnosticsSlot,
      settingsSlot: instance.settingsSlot,
      sessionSlot: instance.sessionSlot,
      composerSlot: instance.composerSlot,
      setView: view => { panelEl.dataset.view = view; },
      setLocale: labels => {
        launcherEl.title = labels.launcher;
        launcherEl.setAttribute('aria-label', labels.launcher);
        const close = panelEl.querySelector('[data-close-panel]');
        if (close) { close.title = labels.close; close.setAttribute('aria-label', labels.close); }
      },
      destroy: () => destroy(instance),
      _instance: instance
    };
  }

  function bind(instance, target, type, listener, options) {
    if (!target?.addEventListener) {
      return;
    }
    target.addEventListener(type, listener, options);
    instance.listeners.push({ target, type, listener, options });
  }

  function startResize(instance, event) {
    if (event.button !== undefined && event.button !== 0) {
      return;
    }
    event.preventDefault();
    if (isCompactViewport(instance)) {
      return;
    }
    const doc = instance.document;
    const startX = event.clientX;
    const startWidth = instance.panelEl?.getBoundingClientRect?.().width || instance.defaultWidth;
    const handle = event.currentTarget;
    let desiredWidth;

    doc.documentElement.classList.add(RESIZE_CLASS);
    handle?.setPointerCapture?.(event.pointerId);

    const onPointerMove = moveEvent => {
      if (moveEvent.pointerId !== event.pointerId) return;
      const delta = startX - moveEvent.clientX;
      if (desiredWidth === undefined && Math.abs(delta) <= RESIZE_THRESHOLD_PX) return;
      desiredWidth = Math.round(Math.min(instance.maxWidth, Math.max(instance.minWidth, startWidth + delta)));
      setWidth(instance, desiredWidth, { notify: false });
    };
    const onPointerUp = endEvent => {
      if (endEvent.pointerId !== event.pointerId) return;
      doc.removeEventListener('pointermove', onPointerMove, true);
      doc.removeEventListener('pointerup', onPointerUp, true);
      doc.removeEventListener('pointercancel', onPointerUp, true);
      doc.documentElement.classList.remove(RESIZE_CLASS);
      if (desiredWidth === undefined) return;
      if (endEvent.type === 'pointercancel') {
        setWidth(instance, startWidth, { persist: false });
        return;
      }
      instance.callbacks.onWidthChange?.(desiredWidth, { persist: true });
    };

    doc.addEventListener('pointermove', onPointerMove, true);
    doc.addEventListener('pointerup', onPointerUp, true);
    doc.addEventListener('pointercancel', onPointerUp, true);
  }

  // Keyboard resizing for the focusable separator. The panel is docked on the
  // right, so moving its edge left (ArrowLeft) widens it.
  function resizeWithKeyboard(instance, event) {
    if (!['ArrowLeft', 'ArrowRight'].includes(event?.key) || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    event.preventDefault?.();
    if (isCompactViewport(instance)) {
      return;
    }
    const step = event.shiftKey ? RESIZE_KEY_STEP_PX * 4 : RESIZE_KEY_STEP_PX;
    const current = instance.lastDesktopWidth || instance.defaultWidth;
    const width = setWidth(instance, current + (event.key === 'ArrowLeft' ? step : -step), { notify: false });
    // Persist once the keys come to rest, as a drag persists on release.
    clearTimeout(instance.keyboardResizeTimer);
    instance.keyboardResizeTimer = setTimeout(() => {
      instance.keyboardResizeTimer = null;
      instance.callbacks.onWidthChange?.(width, { persist: true });
    }, RESIZE_KEY_PERSIST_DELAY_MS);
  }

  function syncResizeHandle(instance, width) {
    const handle = instance.panelEl?.querySelector?.('[data-panel-resize-handle]');
    if (typeof handle?.setAttribute !== 'function') {
      return;
    }
    handle.setAttribute('aria-valuemin', String(instance.minWidth));
    handle.setAttribute('aria-valuemax', String(Math.max(instance.minWidth, maxDesktopWidth(instance))));
    handle.setAttribute('aria-valuenow', String(width));
  }

  function maxDesktopWidth(instance) {
    const viewportWidth = Number(instance.window?.innerWidth);
    return Number.isFinite(viewportWidth)
      ? Math.min(instance.maxWidth, Math.max(instance.minWidth, viewportWidth - instance.pageMinWidth))
      : instance.maxWidth;
  }

  function setWidth(target, width, options = {}) {
    const instance = target?._instance || target;
    if (!instance) {
      return 0;
    }
    const nextWidth = clampWidth(instance, width);
    const compact = updateCompactMode(instance);
    instance.document.documentElement.style.setProperty('--codex-overleaf-panel-width', `${nextWidth}px`);
    syncResizeHandle(instance, nextWidth);
    if (!compact) {
      instance.lastDesktopWidth = nextWidth;
    }
    if (options.notify !== false) {
      instance.callbacks.onWidthChange?.(nextWidth, { persist: !compact && options.persist !== false });
    }
    return nextWidth;
  }

  function clampWidth(instance, width) {
    const viewportWidth = Number(instance.window?.innerWidth);
    if (isCompactViewport(instance)) {
      const overlayMax = Number.isFinite(viewportWidth)
        ? Math.max(240, viewportWidth - 24)
        : instance.minWidth;
      const numericCompactWidth = Number(width);
      const compactWidth = Number.isFinite(numericCompactWidth)
        ? numericCompactWidth
        : instance.lastDesktopWidth || instance.defaultWidth;
      return Math.round(Math.min(instance.maxWidth, overlayMax, Math.max(Math.min(instance.minWidth, overlayMax), compactWidth)));
    }
    const viewportMax = Number.isFinite(viewportWidth)
      ? Math.max(instance.minWidth, viewportWidth - instance.pageMinWidth)
      : instance.maxWidth;
    const maxWidth = Math.min(instance.maxWidth, viewportMax);
    const numericWidth = Number(width);
    if (!Number.isFinite(numericWidth)) {
      return instance.defaultWidth;
    }
    return Math.round(Math.min(maxWidth, Math.max(instance.minWidth, numericWidth)));
  }

  function isCompactViewport(instance) {
    const viewportWidth = Number(instance.window?.innerWidth);
    return Number.isFinite(viewportWidth) && viewportWidth < instance.minWidth + instance.pageMinWidth;
  }

  function updateCompactMode(instance) {
    const compact = isCompactViewport(instance);
    instance.document.documentElement.classList.toggle(COMPACT_CLASS, compact);
    if (!compact) {
      instance.document.documentElement.classList.remove(COMPACT_CLASS);
    }
    return compact;
  }

  function setVisible(target, visible) {
    const instance = target?._instance;
    const panelEl = instance?.panelEl || target;
    if (visible && instance) updateCompactMode(instance);
    panelEl?.classList?.toggle('is-open', Boolean(visible));
    document.documentElement.classList.toggle(ROOT_CLASS, Boolean(visible));
    const launcherEl = panelEl?.ownerDocument?.getElementById?.('codex-overleaf-launcher');
    launcherEl?.classList?.toggle('is-panel-open', Boolean(visible));
    launcherEl?.setAttribute?.('aria-expanded', visible ? 'true' : 'false');
    if (launcherEl) {
      launcherEl.hidden = Boolean(visible) || launcherEl.dataset.enabled === 'false';
      launcherEl.setAttribute('aria-hidden', launcherEl.hidden ? 'true' : 'false');
    }
    if (!visible) {
      document.documentElement.classList.remove(RESIZE_CLASS, COMPACT_CLASS);
    }
  }

  function initializeLauncherVisibility(instance) {
    const storage = instance.chromeApi?.storage;
    if (!storage?.local?.get) {
      setLauncherVisible(instance, true, { persist: false });
      return;
    }
    Promise.resolve(storage.local.get({ [LAUNCHER_VISIBILITY_STORAGE_KEY]: true }))
      .then(values => applyLauncherVisibility(instance, values?.[LAUNCHER_VISIBILITY_STORAGE_KEY]))
      .catch(() => applyLauncherVisibility(instance, true));
    if (storage.onChanged?.addListener) {
      instance.storageChangeListener = (changes, areaName) => {
        if (areaName === 'local' && changes?.[LAUNCHER_VISIBILITY_STORAGE_KEY]) {
          applyLauncherVisibility(instance, changes[LAUNCHER_VISIBILITY_STORAGE_KEY].newValue);
        }
      };
      storage.onChanged.addListener(instance.storageChangeListener);
    }
  }

  function applyLauncherVisibility(instance, value) {
    const visible = value !== false;
    setLauncherVisible(instance, visible, { persist: false });
    instance.callbacks.onLauncherVisibilityChange?.(visible);
  }

  function setLauncherVisible(target, visible, options = {}) {
    const instance = target?._instance || target;
    const launcherEl = instance?.launcherEl;
    if (!launcherEl) return false;
    const nextVisible = Boolean(visible);
    launcherEl.dataset.enabled = nextVisible ? 'true' : 'false';
    launcherEl.hidden = !nextVisible || instance.panelEl?.classList?.contains('is-open') === true;
    launcherEl.setAttribute('aria-hidden', launcherEl.hidden ? 'true' : 'false');
    if (options.persist === true) {
      Promise.resolve(instance.chromeApi?.storage?.local?.set?.({
        [LAUNCHER_VISIBILITY_STORAGE_KEY]: nextVisible,
        // Without the side button a remembered close could hide the panel for good.
        ...(nextVisible ? {} : { [PANEL_CLOSED_STORAGE_KEY]: false })
      })).catch(() => {});
      if (!nextVisible) instance.rememberedPanelClosed = false;
    }
    return nextVisible;
  }

  // A close is remembered only while the side button can reopen the panel;
  // without the button the panel keeps opening on load so it cannot be lost.
  function rememberPanelClosed(target, closed) {
    const instance = target?._instance || target;
    if (!instance) return false;
    const remembered = Boolean(closed) && isLauncherVisible(instance);
    const storage = instance.chromeApi?.storage?.local;
    if (storage?.set && instance.rememberedPanelClosed !== remembered) {
      instance.rememberedPanelClosed = remembered;
      Promise.resolve(storage.set({ [PANEL_CLOSED_STORAGE_KEY]: remembered })).catch(() => {});
    }
    return remembered;
  }

  async function readPanelClosedPreference(chromeApi) {
    const storage = chromeApi?.storage?.local;
    if (typeof storage?.get !== 'function') return false;
    try {
      const values = await storage.get({ [PANEL_CLOSED_STORAGE_KEY]: false, [LAUNCHER_VISIBILITY_STORAGE_KEY]: true });
      return values?.[PANEL_CLOSED_STORAGE_KEY] === true && values?.[LAUNCHER_VISIBILITY_STORAGE_KEY] !== false;
    } catch (_error) {
      return false;
    }
  }

  // Work the user must see opens the panel even after a remembered close: an
  // active or recovering run, queued input, or an update in progress or failed.
  function needsPanelOnLoad({ sessions, runActive = false, updateView = null } = {}) {
    if (runActive) return true;
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if ((Array.isArray(session?.runs) ? session.runs : []).some(run => run?.status === 'running')) return true;
      if ((Array.isArray(session?.pendingInputs) ? session.pendingInputs : [])
        .some(item => RUNNABLE_INPUT_STATUSES.has(item?.status))) return true;
    }
    const update = updateView?.state;
    return Boolean(updateView?.showPanel && update
      && (UPDATE_PANEL_STATES.has(update.state) || update.recoveryPending || update.cancelRequested));
  }

  function isLauncherVisible(target) {
    const instance = target?._instance || target;
    return Boolean(instance?.launcherEl && instance.launcherEl.dataset.enabled !== 'false');
  }

  function setBadge(headerEl, badge = {}) {
    const actions = headerEl?.querySelector?.('.codex-vscode-head-actions');
    if (!actions) {
      return;
    }
    actions.querySelector('[data-panel-header-badge]')?.remove();
    if (!badge || badge.type === 'none') {
      return;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.panelHeaderBadge = badge.type || 'info';
    button.dataset.tone = badge.tone || (badge.type === 'update' ? 'warn' : 'info');
    button.title = badge.tooltip || '';
    button.setAttribute('aria-label', badge.tooltip || badge.type || 'status');
    // Header buttons draw icons at font-size 0, so a text glyph would be invisible.
    const alertIcon = window.CodexOverleafPanelIcons?.svg?.('alert');
    if (alertIcon) button.innerHTML = alertIcon; // Static, repository-owned icon path.
    else button.textContent = badge.type === 'update' ? '!' : '?';
    if (typeof badge.onClick === 'function') {
      button.addEventListener('click', badge.onClick);
    }
    actions.prepend(button);
  }

  function createConfirmController(options = {}) {
    let activeResolve = null;

    function isOpen() {
      return Boolean(activeResolve);
    }

    function dismiss(value = false) {
      activeResolve?.(value);
    }

    function show(config = {}) {
      const current = options.getPanel?.();
      // A confirm needs a visible panel even after the user closed it.
      if (!current || current.classList?.contains?.('is-open') === false) {
        options.ensurePanelOpen?.({ reason: 'confirm' });
      }
      const panel = options.getPanel?.();
      if (!panel) {
        return Promise.resolve(config.choices?.length ? 'cancel' : false);
      }
      dismiss(false);
      const tr = options.tr || (key => key);
      const title = config.title || tr('confirmDefaultTitle');
      const message = config.message || '';
      const confirmLabel = config.confirmLabel || tr('confirmDefaultConfirm');
      const cancelLabel = config.cancelLabel || tr('confirmDefaultCancel');
      const destructive = config.destructive === true;
      const choices = Array.isArray(config.choices) && config.choices.length ? config.choices : null;
      const cancelled = choices ? 'cancel' : false;
      const doc = panel.ownerDocument || document;

      return new Promise(resolve => {
        let settled = false;
        const returnFocus = doc.activeElement;
        const overlay = doc.createElement('dialog');
        overlay.className = 'codex-plugin-confirm';
        overlay.setAttribute('data-plugin-confirm', 'true');
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', title);
        // The settings workbench is a centered top-layer dialog; center over it instead of the sidebar.
        if (panel.querySelector?.('.codex-settings-workbench[open]')) {
          overlay.dataset.context = 'workbench';
        }

        const card = doc.createElement('section');
        card.className = 'codex-plugin-confirm-card';
        const head = doc.createElement('div');
        head.className = 'codex-plugin-confirm-head';
        const icon = doc.createElement('img');
        icon.className = 'codex-plugin-confirm-icon';
        icon.alt = '';
        icon.setAttribute('aria-hidden', 'true');
        // A dialog about one record (config.brandId) wears that record's agent
        // brand; otherwise the panel's.
        icon.src = options.getIconUrl?.(config.brandId) || '';
        const titleWrap = doc.createElement('div');
        const brand = doc.createElement('div');
        brand.className = 'codex-plugin-confirm-brand';
        brand.textContent = (config.brandId && options.getBrandLabel?.(config.brandId)) || tr('confirmBrand');
        const titleEl = doc.createElement('div');
        titleEl.className = 'codex-plugin-confirm-title';
        titleEl.textContent = title;
        titleWrap.append(brand, titleEl);
        head.append(icon, titleWrap);

        const body = doc.createElement('div');
        body.className = 'codex-plugin-confirm-body';
        body.textContent = String(message);
        if (body.textContent) {
          body.id = `codex-plugin-confirm-body-${++confirmSequence}`;
          overlay.setAttribute('aria-describedby', body.id);
        }
        const actions = doc.createElement('div');
        actions.className = 'codex-plugin-confirm-actions';
        const buttons = (choices || [
          { value: false, label: cancelLabel }, { value: true, label: confirmLabel }
        ]).map(choice => {
          const button = doc.createElement('button');
          button.type = 'button';
          const cancel = choice.value === false || choice.value === 'cancel';
          // Only one primary action: other affirmative choices can ask for the secondary style.
          button.className = cancel || choice.secondary === true ? 'codex-plugin-confirm-cancel' : 'codex-plugin-confirm-confirm';
          if (destructive && !cancel) button.dataset.destructive = 'true';
          button.textContent = choice.label;
          button.addEventListener('click', () => cleanup(choice.value));
          actions.append(button);
          return button;
        });
        card.append(head, body, actions);
        overlay.append(card);
        panel.append(overlay);
        overlay.showModal?.();

        let timeout, ownerCheck, removalObserver;
        const onAbort = () => cleanup(cancelled);
        const cleanup = value => {
          if (settled) return;
          settled = true;
          activeResolve = null;
          doc.removeEventListener('keydown', onKeydown, true);
          config.signal?.removeEventListener('abort', onAbort);
          clearTimeout(timeout);
          clearInterval(ownerCheck);
          removalObserver?.disconnect();
          overlay.close?.();
          overlay.remove();
          returnFocus?.focus?.();
          resolve(choices && !choices.some(choice => choice.value === value) ? cancelled : value);
        };
        activeResolve = cleanup;
        const onKeydown = event => {
          if (event.key === 'Escape') {
            event.preventDefault(); cleanup(cancelled);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            if (buttons.includes(event.target)) event.target.click();
            else if (!choices && !destructive) cleanup(true);
          } else if (event.key === 'Tab') {
            event.preventDefault();
            const index = buttons.indexOf(event.target);
            buttons[(index + (event.shiftKey ? buttons.length - 1 : 1)) % buttons.length].focus();
          }
        };
        overlay.addEventListener('click', event => { if (event.target === overlay) cleanup(cancelled); });
        overlay.addEventListener('cancel', event => { event.preventDefault(); cleanup(cancelled); });
        overlay.addEventListener('close', () => cleanup(cancelled));
        doc.addEventListener('keydown', onKeydown, true);
        config.signal?.addEventListener('abort', onAbort, { once: true });
        if (config.timeoutMs > 0) timeout = setTimeout(onAbort, config.timeoutMs);
        if (config.isCurrent) ownerCheck = setInterval(() => { if (!config.isCurrent()) onAbort(); }, 100);
        const Observer = doc.defaultView?.MutationObserver;
        if (choices && Observer) {
          removalObserver = new Observer(() => { if (!overlay.isConnected) onAbort(); });
          removalObserver.observe(panel, { childList: true });
        }
        (choices ? buttons[0] : buttons[destructive ? 0 : 1]).focus();
        if (config.signal?.aborted || config.isCurrent?.() === false) onAbort();
      });
    }

    return { dismiss, isOpen, show };
  }

  function destroy(instance) {
    clearTimeout(instance.keyboardResizeTimer);
    for (const { target, type, listener, options } of instance.listeners.splice(0)) {
      target.removeEventListener?.(type, listener, options);
    }
    instance.panelEl?.remove?.();
    instance.launcherEl?.remove?.();
    if (instance.storageChangeListener) {
      instance.chromeApi?.storage?.onChanged?.removeListener?.(instance.storageChangeListener);
    }
    instance.document.documentElement.classList.remove(ROOT_CLASS, RESIZE_CLASS, COMPACT_CLASS);
  }

  window.CodexOverleafPanelRenderer = {
    PANEL_CLOSED_STORAGE_KEY,
    create,
    createConfirmController,
    setVisible,
    setLauncherVisible,
    isLauncherVisible,
    rememberPanelClosed,
    readPanelClosedPreference,
    needsPanelOnLoad,
    setBadge,
    setWidth
  };
})();
