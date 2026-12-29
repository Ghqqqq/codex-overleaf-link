(function initCodexOverleafComposerPanel() {
  'use strict';

  function create(options = {}) {
    const container = options.container;
    if (!container) {
      throw new Error('CodexOverleafComposerPanel requires a container');
    }
    const instance = {
      container,
      callbacks: options.callbacks || {},
      i18n: options.i18n || {},
      attachmentController: options.attachmentController || null,
      listeners: []
    };
    const icon = name => options.icons?.svg(name) || '';

    container.innerHTML = `
      <div class="codex-pending-inputs" data-pending-inputs hidden></div>
      <form class="codex-composer" data-composer-form>
        <div class="codex-attachment-strip codex-attachment-preview-list" data-attachment-strip hidden></div>
        <div class="codex-composer-selection" data-composer-selection hidden></div>
        <div class="codex-composer-skill-context" data-composer-skill-context hidden>
          <span class="codex-composer-skill-icon" aria-hidden="true">${icon('sparkle')}</span>
          <span data-composer-skill-label></span>
          <button type="button" data-composer-skill-clear title="Clear skill" aria-label="Clear skill">${icon('close')}</button>
        </div>
        <button type="button" class="codex-composer-style-chip" data-composer-writing-style hidden></button>
        <div class="codex-composer-quotes" data-composer-quotes hidden></div>
        <textarea data-task rows="3" placeholder="Ask Codex anything. Type @ to add context"></textarea>
        <div class="codex-context-summary" data-context-summary hidden></div>
        <div class="codex-mode-row">
          <span class="codex-mode-label" data-i18n="mode">Mode</span>
          <div class="codex-mode-switch" role="group" aria-label="Write mode">
            <button type="button" data-mode-choice="ask" aria-pressed="false" title="Read and analyze only. Do not write to Overleaf.">Ask</button>
            <button type="button" data-mode-choice="auto" aria-pressed="false" title="Write directly after authorization. Deletes still require confirmation.">Auto</button>
          </div>
          <select data-mode aria-label="Mode" hidden>
            <option value="ask">Ask</option>
            <option value="auto">Auto</option>
          </select>
          <div class="codex-write-preferences">
            <label class="codex-review-toggle" title="When enabled, Codex checks or switches Overleaf Reviewing/Track Changes before writing. Deletes still require confirmation.">
              <input type="checkbox" data-require-reviewing>
              ${options.icons?.svg('track', 'codex-composer-option-icon') || ''}
              <span class="codex-review-label" data-i18n="requireReviewing">Track</span>
              <svg class="codex-composer-option-check" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="m3.5 8 3 3 6-6"></path>
              </svg>
            </label>
            <label class="codex-recompile-toggle" title="Automatically recompile in Overleaf after Codex writes and record the result. Toggling this setting does not compile immediately. Ask mode does not trigger compilation.">
              <input type="checkbox" data-auto-recompile>
              ${options.icons?.svg('compile', 'codex-composer-option-icon') || ''}
              <span class="codex-recompile-label" data-i18n="autoCompile">Auto compile</span>
              <svg class="codex-composer-option-check" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="m3.5 8 3 3 6-6"></path>
              </svg>
            </label>
          </div>
        </div>
        <div class="codex-composer-toolbar">
          <button type="button" data-add-context title="Choose files as @ context" aria-label="Choose files as @ context" aria-expanded="false">${icon('plus')}</button>
          <button type="button" class="codex-attach-button" data-attach-file title="Attach files (PDF, images)" aria-label="Attach files (PDF, images)">${icon('attach')}</button>
          <input type="file" data-attach-input multiple hidden>
          <div class="codex-model-config" data-model-config>
            <div class="codex-context-usage" data-context-usage data-unknown="true">
              <button type="button" class="codex-context-usage-button" data-context-usage-toggle aria-expanded="false">
                <svg class="codex-context-usage-ring" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <circle class="codex-context-usage-track" cx="8" cy="8" r="6.4" pathLength="100"></circle>
                  <circle class="codex-context-usage-fill" cx="8" cy="8" r="2.55" pathLength="100"></circle>
                  <circle class="codex-context-usage-orbit" cx="8" cy="8" r="6.4" pathLength="100"></circle>
                </svg>
              </button>
              <div class="codex-context-usage-popover" data-context-usage-popover role="region" tabindex="0" hidden>
                <div class="codex-context-usage-head">
                  <svg class="codex-context-usage-empty-ring" data-context-usage-empty-ring viewBox="0 0 26 26" aria-hidden="true" focusable="false"><circle cx="13" cy="13" r="10.5"></circle><circle class="codex-context-usage-empty-dot" cx="13" cy="13" r="2"></circle></svg>
                  <div class="codex-context-usage-head-text">
                    <div class="codex-context-usage-title" data-context-usage-title></div>
                    <div class="codex-context-usage-amount" data-context-usage-amount></div>
                  </div>
                  <div class="codex-context-usage-figure" data-context-usage-figure>
                    <span class="codex-context-usage-spinner" data-context-usage-spinner hidden>${icon('spin')}</span>
                    <span class="codex-context-usage-chip" data-context-usage-chip hidden></span>
                    <span class="codex-context-usage-percent" data-context-usage-percent-wrap><span data-context-usage-percent></span><small data-context-usage-percent-sign>%</small></span>
                    <span class="codex-context-usage-level" data-context-usage-level hidden></span>
                  </div>
                </div>
                <div class="codex-context-usage-note" data-context-usage-note hidden>${icon('compact')}<span data-context-usage-note-text></span></div>
                <div class="codex-context-usage-bar" data-context-usage-bar aria-hidden="true"><i data-seg="cached"></i><i data-seg="input"></i><i data-seg="output"></i></div>
                <div class="codex-context-usage-legend" data-context-usage-breakdown hidden>
                  <div class="codex-context-usage-row"><i class="codex-context-usage-swatch" data-seg="input"></i><span data-context-usage-input-label></span><b data-context-usage-input></b><em data-context-usage-input-share></em></div>
                  <div class="codex-context-usage-row" data-sub data-context-usage-cache><i class="codex-context-usage-swatch" data-seg="cached"></i><span data-context-usage-cached-label></span><b data-context-usage-cached></b><em data-context-usage-cache-rate></em></div>
                  <div class="codex-context-usage-row"><i class="codex-context-usage-swatch" data-seg="output"></i><span data-context-usage-output-label></span><b data-context-usage-output></b><em data-context-usage-output-share></em></div>
                </div>
                <div class="codex-context-usage-foot" data-context-usage-foot>
                  <span data-context-usage-reported hidden></span>
                  <button type="button" class="codex-context-usage-compact" data-context-usage-compact>${icon('compact')}<span data-context-usage-compact-label></span></button>
                </div>
              </div>
            </div>
            <button type="button" class="codex-model-config-button" data-model-config-toggle aria-haspopup="menu" aria-expanded="false">
              <span class="codex-model-speed-indicator" data-speed-indicator hidden aria-hidden="true">
                <svg viewBox="0 0 16 16" focusable="false">
                  <path d="M8.9 1.8 3.8 8.8h3.3l-.5 5.4 5.5-7.5H8.8z"></path>
                </svg>
              </span>
              <span data-model-display>5.4</span>
              <span data-reasoning-display>Medium</span>
            </button>
            <div class="codex-model-config-popover" data-model-config-popover role="menu" hidden>
              <div class="codex-model-config-section" data-reasoning-choice-list></div>
              <div class="codex-model-config-divider"></div>
              <div class="codex-model-config-section" data-model-choice-list></div>
              <div class="codex-model-config-divider"></div>
              <div class="codex-model-config-section" data-speed-choice-list></div>
              <div class="codex-model-config-inputs" hidden>
                <select data-model aria-label="Model">
                  <option value="gpt-5.5">GPT-5.5</option>
                  <option value="gpt-5.4">GPT-5.4</option>
                  <option value="gpt-5.4-mini">GPT-5.4 Mini</option>
                  <option value="gpt-5.3-codex">GPT-5.3 Codex</option>
                  <option value="gpt-5.3-codex-spark">GPT-5.3 Codex Spark</option>
                  <option value="gpt-5.2">GPT-5.2</option>
                </select>
                <select data-reasoning aria-label="Reasoning">
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="xhigh">XHigh</option>
                </select>
                <select data-speed aria-label="Speed">
                  <option value="standard">Std</option>
                  <option value="fast">Fast</option>
                </select>
              </div>
            </div>
          </div>
          <button type="button" class="codex-stop-run" data-stop-run title="Stop current task" aria-label="Stop current task" hidden>${icon('stop')}</button>
          <button type="submit" data-run data-action="send" title="Send" aria-label="Send">
            <span class="codex-run-glyph" data-run-glyph="send">${icon('send')}</span>
            <span class="codex-run-glyph" data-run-glyph="cancel">${icon('stop')}</span>
            <span class="codex-run-glyph" data-run-glyph="sending">${icon('spin')}</span>
          </button>
        </div>
        <div class="codex-slash-menu" data-slash-menu hidden>
          <button type="button" data-slash-command="install-skill" data-slash-command-kind="installer">
            <span data-i18n="slashInstallSkillTitle">Install skill</span>
            <small data-i18n="slashInstallSkillSubtitle">Use the Codex skill installer with natural language.</small>
          </button>
        </div>
        <div class="codex-context-tray" data-context-tray hidden>
          <div class="codex-context-head">
            <span data-i18n="contextTitle">@ Context</span>
            <span class="codex-context-actions">
              <span class="codex-context-sync-status" data-context-sync-status data-state="idle" role="status" aria-live="polite">
                <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
                  <circle class="codex-context-sync-ring" cx="10" cy="10" r="6.5"></circle>
                  <path class="codex-context-sync-check" d="M6.1 10.2 8.7 12.8 14.2 7.3"></path>
                  <path class="codex-context-sync-alert" d="M10 6.2v5.1M10 14h.01"></path>
                </svg>
                <span class="codex-context-sync-copy" data-context-sync-copy></span>
              </span>
              <button type="button" data-context-refresh title="Refresh file list" aria-label="Refresh file list">${icon('refresh')}</button>
            </span>
          </div>
          <div class="codex-context-selection" data-context-selection></div>
          <div class="codex-context-status" data-context-status>Choose files to focus on. For a section, name it in your request.</div>
          <div class="codex-context-files" data-context-file-list></div>
        </div>
      </form>
    `;

    bindEvents(instance);
    bindMenuLayout(instance);

    return {
      setRunning: running => setRunning(instance, running),
      setSessionTransition: pending => setSessionTransition(instance, pending),
      setModels: models => setModels(instance, models),
      setMode: mode => setMode(instance, mode),
      focus: () => focus(instance),
      destroy: () => destroy(instance),
      _instance: instance
    };
  }

  function bindEvents(instance) {
    const form = instance.container.querySelector('[data-composer-form]');
    const task = instance.container.querySelector('[data-task]');
    bind(instance, form, 'submit', event => {
      event.preventDefault();
      instance.callbacks.onSubmit?.();
    });
    bind(instance, task, 'paste', event => instance.callbacks.onPaste?.(event));
    bind(instance, form, 'dragover', event => instance.callbacks.onDragOver?.(event));
    bind(instance, form, 'dragleave', event => instance.callbacks.onDragLeave?.(event));
    bind(instance, form, 'drop', event => instance.callbacks.onDrop?.(event));
    bind(instance, instance.container.querySelector('[data-run]'), 'click', event => {
      event.preventDefault();
      if (instance.container.querySelector('[data-run]')?.dataset.action === 'cancel') {
        instance.callbacks.onCancel?.();
        return;
      }
      form?.requestSubmit?.();
    });
    // Stop stays reachable while the box holds a follow-up; it uses the same cancel path.
    bind(instance, instance.container.querySelector('[data-stop-run]'), 'click', event => {
      event.preventDefault();
      instance.callbacks.onCancel?.();
    });
    bind(instance, task, 'keydown', event => instance.callbacks.onTaskKeydown?.(event));
    bind(instance, task, 'input', event => {
      if (acceptTaskInput(instance, task)) instance.callbacks.onTaskInput?.(event);
    });
    bind(instance, task, 'compositionstart', () => {
      const composition = { scope: instance.callbacks.getTaskScope?.() };
      composition.done = new Promise(resolve => { composition.resolve = resolve; });
      instance.composition = composition;
    });
    bind(instance, task, 'compositionend', event => {
      const composition = instance.composition;
      if (acceptTaskInput(instance, task)) instance.callbacks.onInputChange?.(event);
      // Chrome may emit the final input after compositionend. Keep its original
      // owner until that event batch has finished, before a session can change.
      if (composition) setTimeout(() => {
        if (instance.composition === composition) instance.composition = null;
        composition.resolve();
      }, 0);
    });
    bind(instance, instance.container.querySelector('[data-slash-menu]'), 'click', event => instance.callbacks.onSlashMenuClick?.(event));
    bind(instance, instance.container.querySelector('[data-composer-skill-clear]'), 'click', () => instance.callbacks.onClearSkillInvocation?.());
    bind(instance, instance.container.querySelector('[data-add-context]'), 'click', () => instance.callbacks.onAddContext?.());
    bind(instance, instance.container.querySelector('[data-attach-file]'), 'click', () => instance.callbacks.onAttachClick?.());
    bind(instance, instance.container.querySelector('[data-attach-input]'), 'change', event => instance.callbacks.onAttachInput?.(event));
    bind(instance, instance.container.querySelector('[data-context-refresh]'), 'click', () => instance.callbacks.onContextRefresh?.());
    bind(instance, instance.container.querySelector('[data-model-config-toggle]'), 'click', event => {
      event.preventDefault();
      instance.callbacks.onModelConfigToggle?.(event);
    });
    bind(instance, instance.container.querySelector('[data-model-config-popover]'), 'click', event => instance.callbacks.onModelConfigChoiceClick?.(event));
    for (const button of instance.container.querySelectorAll('[data-mode-choice]')) {
      bind(instance, button, 'click', () => instance.callbacks.onModeChoice?.(button.dataset.modeChoice));
    }
    for (const selector of ['[data-model]', '[data-reasoning]', '[data-speed]', '[data-mode]', '[data-task]', '[data-require-reviewing]', '[data-auto-recompile]']) {
      const element = instance.container.querySelector(selector);
      const changed = event => {
        if (element !== task || acceptTaskInput(instance, task)) instance.callbacks.onInputChange?.(event);
      };
      bind(instance, element, 'change', changed);
      bind(instance, element, 'input', changed);
    }
  }

  function bind(instance, target, type, listener) {
    if (!target?.addEventListener) {
      return;
    }
    target.addEventListener(type, listener);
    instance.listeners.push({ target, type, listener });
  }

  function bindMenuLayout(instance) {
    const view = instance.container.ownerDocument?.defaultView || window;
    const update = () => instance.callbacks.onMenuLayoutChange?.();
    bind(instance, view, 'resize', update);
    bind(instance, view.visualViewport, 'resize', update);
    bind(instance, view.visualViewport, 'scroll', update);
    const form = instance.container.querySelector('[data-composer-form]');
    if (form && typeof view.ResizeObserver === 'function') {
      instance.menuResizeObserver = new view.ResizeObserver(update);
      instance.menuResizeObserver.observe(form);
      instance.menuResizeObserver.observe(instance.container);
      const panel = instance.container.closest?.('#codex-overleaf-panel');
      if (panel && panel !== instance.container) instance.menuResizeObserver.observe(panel);
    }
  }

  function acceptTaskInput(instance, task) {
    if (instance.composition && instance.composition.scope !== instance.callbacks.getTaskScope?.()) {
      task.value = instance.callbacks.getTaskValue?.() || '';
      return false;
    }
    return !instance.sessionTransition || Boolean(instance.composition);
  }

  function setSessionTransition(instance, pending) {
    const task = instance.container.querySelector('[data-task]');
    if (pending && !instance.sessionTransition) instance.previousReadOnly = task?.readOnly === true;
    instance.sessionTransition = pending;
    const composition = instance.composition;
    if (pending && composition) task?.blur();
    if (task) task.readOnly = pending || instance.previousReadOnly === true;
    setRunning(instance, Boolean(instance.callbacks.isRunning?.()));
    return pending ? composition?.done : undefined;
  }

  function setRunning(target, running) {
    const instance = target?._instance || target;
    const runButton = instance?.container?.querySelector('[data-run]');
    if (!runButton) {
      return;
    }
    const hasInput = Boolean(String(instance?.container?.querySelector('[data-task]')?.value || '').trim());
    const controls = resolveSendControls({
      running, runningHere: running, hasInput, transitioning: Boolean(instance.sessionTransition)
    });
    const label = t(instance, controls.labelKey);
    applySendControls(instance.container, controls, { label });
  }

  // Composer send/stop state. Pure, so the content runtime and this panel agree
  // and tests can cover it. `running` is any active run; `runningHere` is a run
  // in the visible session. With an empty box the primary button cancels; once
  // the box has text it sends or queues, and a separate Stop stays visible.
  function resolveSendControls(state = {}) {
    const hasInput = state.hasInput === true;
    const transitioning = state.transitioning === true;
    const runningHere = state.runningHere === true;
    const cancelling = state.cancelling === true;
    if (runningHere && (!hasInput || transitioning)) {
      return { action: 'cancel', labelKey: 'cancelRun', disabled: cancelling, submitting: false,
        stopHidden: true, stopDisabled: true };
    }
    const submitting = state.submitting === true;
    const attachmentsLoading = state.attachmentsLoading === true;
    const labelKey = submitting
      ? 'composerSending'
      : attachmentsLoading
        ? 'attachmentsLoading'
        : state.running === true && hasInput
          ? 'queueNextInput'
          : 'send';
    return {
      action: 'send',
      labelKey,
      disabled: submitting || !hasInput || transitioning || attachmentsLoading
        || (state.writebackRetry === true && hasInput),
      submitting,
      stopHidden: !runningHere,
      stopDisabled: cancelling
    };
  }

  function applySendControls(root, controls, labels = {}) {
    const runButton = root?.querySelector?.('[data-run]');
    if (!runButton || !controls) return;
    const label = labels.label || '';
    runButton.dataset.action = controls.action;
    runButton.dataset.submitting = controls.submitting ? 'true' : 'false';
    runButton.disabled = controls.disabled === true;
    runButton.title = labels.title || label;
    runButton.setAttribute('aria-label', label);
    if (controls.submitting) runButton.setAttribute('aria-busy', 'true');
    else runButton.removeAttribute?.('aria-busy');
    const stop = root.querySelector('[data-stop-run]');
    if (stop) {
      stop.hidden = controls.stopHidden !== false;
      stop.disabled = controls.stopDisabled === true;
    }
  }

  // Enter sends (or queues during a run). Cmd/Ctrl+Enter during a run in the
  // visible session steers that run right away. Shift+Enter and IME input stay text.
  function resolveEnterKey(event = {}, state = {}) {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return null;
    return (event.metaKey || event.ctrlKey) && state.runningHere === true ? 'steer' : 'submit';
  }

  // An Enter the composer acts on. Cmd/Ctrl+Enter is also Overleaf's Recompile
  // shortcut, so a handled one must not bubble to the page. Plain Enter only
  // loses its default (no newline).
  function claimEnterKey(event = {}) {
    event.preventDefault?.();
    if (event.metaKey || event.ctrlKey) event.stopPropagation?.();
  }

  // What one composer submission does. While the submitted draft is still being
  // handed off (`submitting`) every further submission is ignored, so a second
  // Enter or click can never queue the same draft again.
  function routeSubmit(state = {}) {
    if (state.compact && (state.running || state.startPending)) return 'compactBusy';
    if (state.submitting) return 'ignore';
    if (state.running) return state.steer ? 'steer' : 'queue';
    return state.startPending ? 'ignore' : 'start';
  }

  // One composer hand-off at a time, owned by the session it was sent from.
  function createSubmitGate() {
    let active = null;
    return {
      begin(owner) {
        active = { owner };
        return active;
      },
      end(token) {
        if (!token || active !== token) return false;
        active = null;
        return true;
      },
      current() {
        return active;
      },
      blocks(owner) {
        return Boolean(active) && active.owner === owner;
      }
    };
  }

  // Queue the draft, then steer exactly the item it created into the running
  // turn. One steer at a time: while the turn cannot take a steer yet, or
  // another queued message is still being steered or started, the item stays
  // queued. The Steer path itself keeps items with quotes, a skill or a
  // selection queued, so they run as the next message.
  const ACTIVE_QUEUE_STATUSES = new Set(['claimed', 'steering', 'executing']);
  function queueAndSteer(deps = {}) {
    const before = new Set((deps.readQueue?.() || []).map(item => item?.id));
    deps.queue?.();
    const queue = deps.readQueue?.() || [];
    const item = queue.find(entry => entry?.id && !before.has(entry.id));
    if (!item) return { queued: false, steered: false };
    const busy = queue.some(entry => entry !== item && ACTIVE_QUEUE_STATUSES.has(entry?.status));
    if (busy || deps.canSteer?.() === false) {
      deps.onNotReady?.(item);
      return { queued: true, steered: false, itemId: item.id };
    }
    return { queued: true, steered: true, itemId: item.id, result: deps.steer?.(item.id) };
  }

  function steerShortcutModifier(platform) {
    const value = platform ?? (typeof navigator === 'undefined'
      ? '' : navigator.userAgentData?.platform || navigator.platform || '');
    return /mac|iphone|ipad|ipod/i.test(String(value)) ? '⌘' : 'Ctrl+';
  }

  function setModels(target, models = []) {
    const instance = target?._instance || target;
    const modelSelect = instance?.container?.querySelector('[data-model]');
    if (!modelSelect || !Array.isArray(models)) {
      return;
    }
    modelSelect.textContent = '';
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model.id || model.value || '';
      option.textContent = model.label || model.id || model.value || '';
      modelSelect.append(option);
    }
  }

  function setMode(target, mode) {
    const instance = target?._instance || target;
    const select = instance?.container?.querySelector('[data-mode]');
    if (select) {
      select.value = mode;
    }
  }

  function setState(target, state = {}) {
    const instance = target?._instance || target;
    if (Object.prototype.hasOwnProperty.call(state, 'running')) {
      setRunning(instance, state.running);
    }
    if (state.mode) {
      setMode(instance, state.mode);
    }
    if (Object.prototype.hasOwnProperty.call(state, 'compileEnabled')) {
      const checkbox = instance?.container?.querySelector('[data-auto-recompile]');
      if (checkbox) {
        checkbox.checked = state.compileEnabled !== false;
      }
    }
    if (Object.prototype.hasOwnProperty.call(state, 'trackEnabled')) {
      const checkbox = instance?.container?.querySelector('[data-require-reviewing]');
      if (checkbox) {
        checkbox.checked = state.trackEnabled === true;
      }
    }
  }

  function focus(target) {
    const instance = target?._instance || target;
    instance?.container?.querySelector('[data-task]')?.focus?.();
  }

  function t(instance, key, params) {
    if (typeof instance?.i18n === 'function') {
      return instance.i18n(key, params);
    }
    if (typeof instance?.i18n?.tr === 'function') {
      return instance.i18n.tr(key, params);
    }
    if (typeof instance?.i18n?.t === 'function') {
      return instance.i18n.t(key, params);
    }
    return key;
  }

  function destroy(instance) {
    instance.composition?.resolve();
    instance.menuResizeObserver?.disconnect();
    for (const { target, type, listener } of instance.listeners.splice(0)) {
      target.removeEventListener?.(type, listener);
    }
    instance.container.textContent = '';
  }

  window.CodexOverleafComposerPanel = {
    create,
    setState,
    setModels,
    resolveSendControls,
    applySendControls,
    resolveEnterKey,
    claimEnterKey,
    routeSubmit,
    createSubmitGate,
    queueAndSteer,
    steerShortcutModifier
  };
})();
