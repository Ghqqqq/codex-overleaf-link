(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./runRecoveryActions'), require('../shared/agentBrand'));
  else root.CodexOverleafModuleRegistry.define('RunTimelineView', ['RunRecoveryActions', 'AgentBrand'], factory);
})(typeof window !== 'undefined' ? window : globalThis, function (RunRecoveryActions, AgentBrand) {
  'use strict';


  // Owns scroll, cards, reports and mature run actions. The optional activity
  // presenter projects stored events without taking ownership of settlement.
  function create(deps = {}) {
    const {
      RunActivitySummary,
      RunPresence,
      PanelIcons,
      RunActivityModel,
      SubagentActivityView,
      RunGuidanceView,
      getPendingGuidance = () => [],
      RunResultActions,
      RunScrollLayout,
      RunFailureNotice,
      I18n,
      FailureReasons,
      projectContextLimitEvent = value => value,
      localizeVisibleReason = value => value,
      localizeCompileReason = value => value,
      tr,
      tx,
      rawTr,
      rawTx,
      getPanelBrandId,
      getLocale,
      formatElapsed,
      findRunRecord,
      forceCancelStuckTaskForCurrentProject,
      formatEventDetail,
      formatEventTime,
      renderAttachmentPreviewList,
      renderSentSelection,
      renderSentQuotes,
      undoRun,
      acceptRun,
      getRunUndoCount,
      cssEscape,
      renderMarkdownInlineText,
      renderMarkdownBlockText,
      decorateCompletionReport,
      sanitizeAssistantVisibleText,
      sanitizeAssistantVisibleValue,
      stripEmptyHtmlCommentPlaceholders = value => value,
      buildMarkdownInlineNodes,
      getPanel,
      getState,
      getCurrentRunView,
      refillComposerForRetry,
      canEditRun,
      retryWriteback,
      showNativeSetupGuidance,
      openProjectFileForFailure,
      openStorageSettings,
      openProviderSettings,
      trackedChangeInFlight,
      projectRunSettlement,
      isRunReviewedInOverleaf,
      requestReviewSync,
      getCurrentProjectId,
      getAccountScopeId,
      getProjectName
    } = deps;

  let logAutoFollow = true;
  let userScrollIntentUntil = 0;
  let userScrollExtent = '';
  // Scroll engine: a single rAF coalesces a burst of scroll requests into one
  // write per frame (streaming can fire ~25/sec); `scrollLogPendingForce`
  // survives that coalesce so a forced scroll is never lost. `unreadSinceDetach`
  // drives the floating "jump to latest" button's counter.
  let scrollLogRafId = 0;
  let scrollLogPendingForce = false;
  let pendingGuidanceReveal = null;
  let jumpToLatestButton = null;
  let unreadSinceDetach = 0;
  // Elapsed time belongs to the run; tool rows retain their own lifecycle.
  let runElapsedTimer = null;
  const scrollLayout = RunScrollLayout?.create({
    getScroller: getLogScrollContainer,
    isFollowing: () => logAutoFollow,
    onLayoutChange: scroller => logAutoFollow ? scrollLogToBottom() : updateJumpToLatestButton(scroller)
  });
  const resolvePanelBrand = () => getPanelBrandId?.() || AgentBrand?.brandIdForProvider?.(getState?.()?.providerId) || 'codex';
  const brandForRun = run => {
    const providerId = run?.executionSnapshot?.providerId || run?.providerId;
    if (providerId) return AgentBrand?.brandIdForProvider?.(providerId) || (String(providerId).trim() === 'antigravity' ? 'antigravity' : 'codex');
    return String(run?.codexThreadId || '').trim().startsWith('agy:') ? 'antigravity' : 'codex';
  };
  const brandCopy = (text, brand) => (brand === 'antigravity' && AgentBrand?.brandText ? AgentBrand.brandText(text, brand) : text);
  const baseTx = (en, zh) => (typeof rawTx === 'function' ? rawTx(en, zh) : (getLocale?.() === 'zh' ? zh : en));
  const runTx = (run, en, zh) => brandCopy(baseTx(en, zh), brandForRun(run));
  const runTr = (run, key, params) => {
    const brand = brandForRun(run);
    if (I18n?.t) {
      const template = I18n.t(getLocale?.() || 'en', key);
      const branded = brandCopy(template, brand);
      if (!params || typeof params !== 'object') return branded;
      let out = branded;
      for (const name of Object.keys(params)) {
        const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(`\\{${escaped}\\}`, 'g'), () => String(params[name]));
      }
      return out;
    }
    const text = typeof rawTr === 'function' ? rawTr(key, params) : tr(key, params);
    return brandCopy(text, brand);
  };
  const failureNotice = RunFailureNotice?.create({ tr, I18n, getLocale, projectRunSettlement, sanitizeText: sanitizeAssistantVisibleText });
  const { buildRecoveryButton, appendRecoveryActionForFailure, canOfferForceRelease } = RunRecoveryActions.create({
    document: typeof document === 'undefined' ? undefined : document,
    window: typeof window === 'undefined' ? undefined : window,
    tx, failureNotice, refillComposerForRetry, openProjectFileForFailure, showNativeSetupGuidance,
    openStorageSettings, openProviderSettings, forceCancelStuckTaskForCurrentProject,
    retryWriteback, getCurrentRunView, getState
  });
  const presence = RunPresence?.create({ tx: baseTx, getLocale, formatElapsed });
  const getNotStartedRun = run => RunResultActions.projectNotStartedRun?.(run, getLocale());
  // The reviewed-in-Overleaf projection is transient: it shapes the Next text, never saved history.
  const getFinishedRun = run => RunResultActions.projectFinishedRun?.(run, getLocale(), { projectRunSettlement,
    reviewedInOverleaf: isRunReviewedInOverleaf?.(run) === true });
  const displayRun = run => RunFailureNotice?.projectResolvedUndo?.(run) || run;
  const displayLocalizedRun = run => {
    const displayed = displayRun(run);
    return displayed ? { ...displayed, events: (displayed.events || []).map(event => sanitizeRunEventForRender(event, displayed)) } : displayed;
  };
  const activitySummary = RunActivitySummary?.create({ RunActivityModel, RunGuidanceView, getPendingGuidance, SubagentActivityView, PanelIcons, AgentBrand, tx: baseTx, rawTx: baseTx, getRunBrand: brandForRun, findRunRecord: (...args) => displayLocalizedRun(findRunRecord(...args)), getPanel, cssEscape,
    projectReviewResultEvent: (event, run) => sanitizeRunEventForRender(event, run),
    formatReviewResultFailure,
    formatEventTime, formatElapsed, renderMarkdownBlockText, renderRunEvent, formatEventDetail,
    presence, getNotStartedRun, getFinishedRun, classifyStatus: classifyRunPresence, getProjectId: () => getCurrentProjectId?.() || '',
    summarizeCommand: RunPresence?.commandSummary,
    isGuidance: event => Boolean(RunGuidanceView.getGuidanceText(event)), sanitizeAssistantVisibleText });

  // Re-arm auto-follow (called by the runtime when a new run starts, so the
  // log snaps back to following the live stream).
  function resetAutoFollow() {
    logAutoFollow = true;
    userScrollIntentUntil = 0;
    pendingGuidanceReveal = null;
  }

  function bindLogAutoFollow() {
    const scroller = getLogScrollContainer();
    scrollLayout?.bind(scroller);
    if (!scroller || scroller.dataset.autoFollowBound === 'true') {
      return;
    }
    scroller.dataset.autoFollowBound = 'true';
    scroller.addEventListener('wheel', markUserScrollIntent, { passive: true });
    scroller.addEventListener('touchmove', markUserScrollIntent, { passive: true });
    scroller.addEventListener('pointerdown', markUserScrollIntent, { passive: true });
    scroller.addEventListener('keydown', event => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
        markUserScrollIntent(event);
      }
    });
    scroller.addEventListener('scroll', () => {
      if (Date.now() <= userScrollIntentUntil && userScrollExtent === `${scroller.scrollHeight}:${scroller.clientHeight}`) {
        logAutoFollow = isLogNearBottom(scroller);
      }
      scrollLayout?.captureAnchor();
      // Reveal / hide the floating "jump to latest" button the instant the
      // user detaches from or re-reaches the bottom.
      updateJumpToLatestButton(scroller);
    }, { passive: true });
  }

  // Floating "↓ latest" affordance. Lives in the non-scrolling thread section
  // (sibling layer above the scroll container) so it stays pinned while the
  // user reads backscroll. Shown only while detached from the bottom.
  function ensureJumpToLatestButton() {
    if (jumpToLatestButton && jumpToLatestButton.isConnected) {
      return jumpToLatestButton;
    }
    const scroller = getLogScrollContainer();
    const host = scroller?.closest?.('.codex-thread-section') || scroller?.parentElement;
    if (!host) {
      return null;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tl-jump-latest';
    button.hidden = true;
    button.addEventListener('click', event => {
      event.stopPropagation();
      unreadSinceDetach = 0;
      scrollLogToBottom({ force: true });
    });
    host.append(button);
    jumpToLatestButton = button;
    return button;
  }

  function updateJumpToLatestButton(scroller) {
    const el = scroller || getLogScrollContainer();
    if (!el) {
      return;
    }
    if (el.dataset) el.dataset.logAutoFollow = logAutoFollow ? 'true' : 'false';
    const button = ensureJumpToLatestButton();
    if (!button) {
      return;
    }
    if (isLogNearBottom(el)) {
      unreadSinceDetach = 0;
      button.hidden = true;
      return;
    }
    button.hidden = false;
    button.textContent = unreadSinceDetach > 0
      ? tx(`↓ Latest · ${unreadSinceDetach}`, `↓ 最新 · ${unreadSinceDetach}`)
      : tx('↓ Latest', '↓ 最新');
    button.setAttribute('aria-label', unreadSinceDetach > 0
      ? tx(`Jump to latest, ${unreadSinceDetach} new step${unreadSinceDetach === 1 ? '' : 's'}`, `跳到最新，${unreadSinceDetach} 个新步骤`)
      : tx('Jump to latest', '跳到最新'));
  }

  // Called by the event-append path so the unread counter only counts discrete
  // steps (activity / report) while the user is scrolled up — streaming deltas
  // that update an existing line in place do not inflate the count.
  function bumpUnreadIfDetached() {
    const el = getLogScrollContainer();
    if (el && !isLogNearBottom(el)) {
      unreadSinceDetach += 1;
    }
  }

  function getLogScrollContainer() {
    return getPanel()?.querySelector('[data-log]') || getPanel()?.querySelector('[data-main]');
  }

  function markUserScrollIntent(event) {
    const scroller = getLogScrollContainer();
    if (!scroller || (event?.type === 'pointerdown' && event.target !== scroller)) return;
    if (event?.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    userScrollIntentUntil = Date.now() + 1200;
    userScrollExtent = `${scroller.scrollHeight}:${scroller.clientHeight}`;
    if ((event?.type === 'wheel' && event.deltaY < 0) || ['ArrowUp', 'PageUp', 'Home'].includes(event?.key)) {
      logAutoFollow = false;
      scrollLogPendingForce = false;
      pendingGuidanceReveal = null;
    }
  }

  function isLogNearBottom(log) {
    if (!log) {
      return true;
    }
    return log.scrollHeight - log.scrollTop - log.clientHeight < 48;
  }

  function scrollLogToBottom(options = {}) {
    if (activitySummary?.isSubagentViewOpen?.()) return;
    const scroller = getLogScrollContainer();
    if (!scroller) {
      return;
    }
    const force = options.force === true;
    if (force) {
      // A forced scroll (user submitted a run, clicked "jump to latest", etc.)
      // re-arms auto-follow and clears any stale user-scroll intent.
      logAutoFollow = true;
      userScrollIntentUntil = 0;
      unreadSinceDetach = 0;
      scrollLogPendingForce = true;
      pendingGuidanceReveal = null;
    } else if (!logAutoFollow) {
      // The user has scrolled up: do not yank them. Just keep the jump button
      // state current.
      updateJumpToLatestButton(scroller);
      return;
    }

    const writeNow = () => {
      const el = getLogScrollContainer();
      if (!el) {
        return;
      }
      // Re-check intent AT PAINT TIME: a user who flicked up between schedule
      // and paint must not be snapped back down (closes the one-frame fight).
      if (scrollLogPendingForce || logAutoFollow) {
        setLogScrollPosition(el);
      }
      scrollLogPendingForce = false;
      updateJumpToLatestButton(el);
    };

    if (typeof window.requestAnimationFrame !== 'function') {
      writeNow();
      return;
    }
    // Coalesce a burst into one write per frame (no more double reflow).
    if (scrollLogRafId) {
      return;
    }
    scrollLogRafId = window.requestAnimationFrame(() => {
      scrollLogRafId = 0;
      writeNow();
    });
  }
  function revealGuidance(row) {
    if (!logAutoFollow || activitySummary?.isSubagentViewOpen?.() || !getLogScrollContainer()?.contains?.(row)) return false;
    pendingGuidanceReveal = row;
    scrollLogToBottom();
    return true;
  }
  function setLogScrollPosition(scroller) {
    const reveal = pendingGuidanceReveal;
    pendingGuidanceReveal = null;
    const result = reveal && scrollLayout?.revealGuidance(reveal);
    if (result) {
      logAutoFollow = result.following;
      if (!logAutoFollow) scrollLayout.captureAnchor(true);
      return;
    }
    scroller.scrollTop = scroller.scrollHeight;
  }
  function collapseRunProcess(view, statusText) {
    const record = view?.recordId ? displayLocalizedRun(findRunRecord(view.recordId, view.sessionId)) : null;
    if (record && getFinishedRun(record)) refreshCompletionView(view.root, view.report, record);
    if (activitySummary) { activitySummary.settle(view, statusText); return; }
    const runProcess = view?.runProcess || view?.root?.querySelector('[data-run-process]');
    if (runProcess) {
      runProcess.open = false;
    }
    const statusEl = view?.status || view?.root?.querySelector('[data-run-status]');
    if (statusEl) {
      // Append the step count to the collapsed header ("Processed 18s · 6 steps")
      // so the user sees how much work the run did without expanding it.
      const record = view?.recordId ? findRunRecord(view.recordId, view.sessionId) : null;
      const stepCount = (record?.events || []).filter(event => (event.kind || 'activity') === 'activity').length;
      statusEl.textContent = stepCount > 0
        ? `${statusText} · ${tx(`${stepCount} step${stepCount === 1 ? '' : 's'}`, `${stepCount} 步`)}`
        : statusText;
    }
  }

  function refreshCompletionView(root, report, run) {
    const event = (run.events || []).filter(item => item.kind === 'report').at(-1);
    if (!root || !report || !event) return;
    // Result actions may already live inside the previous report's facts row.
    const actions = root.querySelector('.run-result-actions');
    report.replaceChildren(renderCompletionReport(event, run));
    if (actions) report.append(actions);
    RunResultActions.configureResultActions(root, run);
    configureEditButton(root, run);
  }

  // Keep elapsed labels live without creating new activity records.
  function startRunElapsedTick() {
    stopRunElapsedTick();
    if (typeof window.setInterval !== 'function') {
      return;
    }
    runElapsedTimer = window.setInterval(() => {
      if (!getCurrentRunView()) {
        stopRunElapsedTick();
        return;
      }
      if (activitySummary?.update(getCurrentRunView()) && presence) return;
      const statusEl = getCurrentRunView().status
        || getCurrentRunView().root?.querySelector('[data-run-status]');
      if (statusEl) {
        statusEl.textContent = tr('processing', {
          elapsed: formatElapsed(Date.now() - getCurrentRunView().startedAt)
        });
      }
    }, 1000);
  }

  function stopRunElapsedTick() {
    if (runElapsedTimer && typeof window.clearInterval === 'function') {
      window.clearInterval(runElapsedTimer);
    }
    runElapsedTimer = null;
  }

  function classifyRunPresence(run = {}) {
    if (run.retryingWriteback) return 'plain';
    if (run.status === 'completed') return 'done';
    if (run.status === 'cancelled' || run.status === 'rejected') return 'stopped';
    return run.status === 'failed' || run.status === 'abandoned_after_navigation' ? 'failed' : 'plain';
  }

  function formatProcessedSummary(status, elapsedMs) {
    const elapsed = formatElapsed(elapsedMs);
    if (status === 'failed') {
      return tr('processedFailed', { elapsed });
    }
    if (status === 'rejected' || status === 'cancelled') {
      return tr('processedCancelled', { elapsed });
    }
    if (status === 'running') {
      return tr('processing', { elapsed });
    }
    return tr('processed', { elapsed });
  }
  function renderRunHistory(options = {}) {
    activitySummary?.closeSubagentView?.();
    const log = getPanel()?.querySelector('[data-log]');
    if (!log) {
      return;
    }
    const reading = options.preserveScroll === true && !logAutoFollow
      ? scrollLayout?.snapshot() || { scrollTop: log.scrollTop } : null;
    log.replaceChildren();
    if (!getState().runs?.length) {
      const panelBrand = resolvePanelBrand();
      const empty = document.createElement('div');
      empty.className = 'empty-runs';
      const icon = document.createElement('img');
      icon.className = 'codex-empty-icon';
      icon.alt = '';
      icon.setAttribute('aria-hidden', 'true');
      const getRuntimeUrl = typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function'
        ? path => chrome.runtime.getURL(path) : null;
      icon.src = AgentBrand?.iconUrl
        ? AgentBrand.iconUrl(panelBrand, 'empty', getRuntimeUrl)
        : (getRuntimeUrl ? getRuntimeUrl('assets/icons/codex-overleaf-icon.png') : 'assets/icons/codex-overleaf-icon.png');
      const label = document.createElement('div');
      label.textContent = tr('emptyRunLabel');
      const hint = document.createElement('div');
      hint.className = 'empty-runs-hint';
      hint.textContent = tr('emptyRunsHint');
      label.className = 'empty-runs-title';
      empty.append(icon, label, hint);
      if (presence) {
        icon.remove();
        presence.decorateEmpty(empty, { projectName: getProjectName?.() || '', brand: panelBrand });
      }
      log.append(empty);
      return;
    }
    const runs = getState().runs;
    if (runs.length >= 20) {
      const truncated = document.createElement('div');
      truncated.className = 'run-history-truncated';
      truncated.textContent = tr('runsTruncatedNote');
      log.append(truncated);
    }
    for (const run of runs) {
      log.append(renderRunCard(run));
    }
    if (reading) { log.scrollTop = reading.scrollTop; scrollLayout?.restore(reading); updateJumpToLatestButton(log); }
    else scrollLogToBottom({ force: true });
  }

  function renderRunCard(run) {
    run = displayLocalizedRun(run);
    const root = document.createElement('section');
    root.className = 'transcript-turn run-card';
    root.dataset.status = run.status || 'completed';
    root.dataset.runId = run.id;
    root.dataset.brand = brandForRun(run);
    // No card-wide tooltip: it covered the prompt and answer. The workflow header
    // ([data-run-status]) carries the run's mode and model details instead.
    root.innerHTML = `
      <div class="transcript-turn-main">
        <div class="run-attachments codex-attachment-preview-list" data-run-attachments hidden></div>
        <div class="run-selection" data-run-selection hidden></div>
        <div class="run-quotes" data-run-quotes hidden></div>
        <div class="run-prompt" data-run-task></div>
        <div class="run-guidance-list" data-run-guidance></div>
        <div class="run-turn-meta">
          <button type="button" data-run-accept hidden title="Accept this run's tracked changes in Overleaf">Accept changes</button>
          <button type="button" data-run-undo hidden title="Undo this run's writes to Overleaf">Undo</button>
          <button type="button" class="run-copy-action run-edit-action" data-run-edit hidden></button>
          <button type="button" class="run-copy-action run-sync-action" data-run-sync-retry hidden></button>
        </div>
        <details class="run-process" data-run-process>
          <summary data-run-process-summary>
            <span class="run-status" data-run-status></span>
            <span class="run-scan" aria-hidden="true"></span>
          </summary>
        </details>
        <div class="run-activity-list" data-run-events></div>
        <div class="run-result-actions" hidden>
          <button type="button" class="run-copy-action" data-run-copy hidden></button>
          <button type="button" class="run-fork-action" data-run-fork hidden></button>
        </div>
        <div class="run-report" data-run-report aria-live="polite" hidden></div>
      </div>
    `;

    renderAttachmentPreviewList(run.attachments, root.querySelector('[data-run-attachments]'), { readonly: true });
    renderSentSelection?.(root.querySelector('[data-run-selection]'), run.executionSnapshot?.selectionContext, { document, tx });
    renderSentQuotes?.(root.querySelector('[data-run-quotes]'), run.executionSnapshot?.chatQuotes, { document, tx });
    const runTask = root.querySelector('[data-run-task]');
    runTask.classList.add('run-user-message');
    runTask.textContent = run.task || '';
    if (run.operation !== 'compact') markQuoteSource(runTask, 'user', run.id);
    root.querySelector('[data-run-status]').textContent = getRunStatusText(run);
    const process = root.querySelector('[data-run-process]');
    process.open = run.status === 'running';

    const guidance = root.querySelector('[data-run-guidance]');
    const events = root.querySelector('[data-run-events]');
    const eventListId = `codex-run-events-${String(run.id || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    events.id = eventListId;
    root.querySelector('[data-run-process-summary]')?.setAttribute('aria-controls', eventListId);
    const report = root.querySelector('[data-run-report]');
    // The workflow view renders its own trim note (mounting clears this list).
    if (!activitySummary && (run.events || []).length >= 300) {
      const truncated = document.createElement('div');
      truncated.className = 'run-history-truncated';
      truncated.textContent = tr('eventsTruncatedNote');
      events.append(truncated);
    }
    if (!activitySummary) RunGuidanceView.reconcileGuidance?.(guidance, (run.events || []).concat(getPendingGuidance(run)), tx, { active: run.status === 'running' });
    for (const event of run.events || []) {
      if (event.kind === 'report') {
        report.hidden = false;
        report.replaceChildren(renderCompletionReport(event, run));
      } else if (getNotStartedRun(run) || activitySummary || event.kind === 'technical') {
        continue;
      } else if (RunGuidanceView.getGuidanceText(event)) {
        continue;
      } else if (event.kind === 'stream') {
        upsertStreamEvent({ events }, event);
      } else {
        appendActivityDetail({ events }, renderRunEvent(event), event);
      }
    }

    RunResultActions.configureResultActions(root, run);
    configureAcceptButton(root, run);
    configureUndoButton(root, run);
    configureEditButton(root, run);
    configureWritebackButton(root, run);
    activitySummary?.mount(root, run);
    return root;
  }

  function getRunStatusText(run = {}) {
    const notStarted = getNotStartedRun(run);
    if (notStarted) return notStarted.status;
    const outcome = getFinishedRun(run);
    if (outcome?.status) return outcome.status;
    if (run.retryingWriteback) return tx('Checking file sync', '正在检查文件同步');
    if (['Stopped tracking after a page refresh', '页面刷新后已停止跟踪'].includes(run.statusText)) return tr('restoredRunStoppedStatus');
    const knownStatus = /^(?:Done|Failed|Cancelled|Running|已处理|处理失败|已取消|处理中)(?:\s+[\d.]+(?:ms|s|m|h|秒|分钟)(?:\s+[\d.]+(?:ms|s|m|h|秒|分钟))*)?$/.test(run.statusText || '');
    if (knownStatus) {
      const elapsed = String(run.statusText).replace(/^(?:Done|Failed|Cancelled|Running|已处理|处理失败|已取消|处理中)\s*/, '');
      const key = run.status === 'running' ? 'processing' : run.status === 'failed' ? 'processedFailed'
        : ['rejected', 'cancelled'].includes(run.status) ? 'processedCancelled' : 'processed';
      return tr(key, { elapsed }).trim();
    }
    if (run.statusText) {
      return run.statusText;
    }
    if (run.status === 'running') {
      return tr('processing', { elapsed: '' }).trim();
    }
    if (run.startedAt && run.finishedAt) {
      return formatProcessedSummary(run.status || 'completed', new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime());
    }
    if (run.status === 'rejected' || run.status === 'cancelled') {
      return tx('Cancelled', '已取消');
    }
    return run.status === 'failed' ? tx('Failed', '处理失败') : tx('Done', '已处理');
  }

  function renderRunEvent(event) {
    const normalized = sanitizeRunEventForRender(event);
    const guidanceText = RunGuidanceView.getGuidanceText(normalized);
    return guidanceText
      ? RunGuidanceView.renderGuidanceMessage(normalized, guidanceText, tx)
      : renderActivityLine(normalized);
  }

  function upsertStreamEvent(view, event) {
    if (!view?.events) {
      return;
    }
    if (activitySummary?.update(view, event)) return;
    const streamKey = event.streamKey || event.streamRole || 'codex-stream';
    const selector = `[data-stream-key="${cssEscape(streamKey)}"]`;
    const existing = view.events.querySelector(selector);
    if (existing) {
      existing.dataset.status = event.status || 'running';
      existing.dataset.streamRole = event.streamRole || '';
      const text = existing.querySelector('[data-stream-text]');
      if (text) {
        if (event.streamRole === 'assistant') {
          renderMarkdownBlockText(text, event.title || '', { streaming: event.status === 'running' });
        } else {
          renderMarkdownInlineText(text, event.title || '');
        }
      }
      return;
    }
    appendActivityDetail(view, renderStreamEvent({ ...event, streamKey }), event);
  }

  function appendActivityDetail(view, row, event) {
    if (activitySummary) activitySummary.appendDetail(view, row, event);
    else view.events.append(row);
  }

  function renderStreamEvent(input) {
    const event = sanitizeRunEventForRender(input);
    const row = document.createElement('div');
    row.className = 'run-stream';
    row.dataset.status = event.status || 'running';
    row.dataset.streamKey = event.streamKey || event.streamRole || 'codex-stream';
    row.dataset.streamRole = event.streamRole || '';

    const text = document.createElement('div');
    text.className = 'run-stream-text';
    text.dataset.streamText = '';
    if (event.streamRole === 'assistant') {
      renderMarkdownBlockText(text, event.title || '', { streaming: event.status === 'running' });
    } else {
      renderMarkdownInlineText(text, event.title || '');
    }

    row.append(text);
    return row;
  }

  function markQuoteSource(element, source, runId) {
    if (!runId) return;
    element.dataset.quoteSource = source;
    element.dataset.quoteRunId = runId;
  }

  function sanitizeRunEventForRender(event = {}, run = null) {
    event = projectContextLimitEvent(event);
    const streamRole = sanitizeAssistantVisibleText(event.streamRole);
    const title = sanitizeAssistantVisibleText(event.title);
    const activity = !streamRole && (!event.kind || event.kind === 'activity') && !event.guidanceId;
    const localized = activity ? localizeProductActivity(title, sanitizeAssistantVisibleValue(event.detail), run) : null;
    return {
      ...event,
      ...(activity && event.activity?.kind === 'compile' ? { activity: { ...event.activity, output: localizeCompileReason(event.activity.output) } } : {}),
      title: streamRole === 'reasoning'
        ? stripEmptyHtmlCommentPlaceholders(title)
        : localized?.title || title,
      status: sanitizeAssistantVisibleText(event.status),
      detail: localized?.detail ?? sanitizeAssistantVisibleValue(event.detail),
      technicalDetail: sanitizeAssistantVisibleValue(event.technicalDetail),
      streamKey: sanitizeAssistantVisibleText(event.streamKey),
      streamRole
    };
  }

  function localizeProductActivity(title, detail, run = null) {
    let known = false, nextTitle = title;
    const trRun = (key, params) => run ? runTr(run, key, params) : tr(key, params);
    const txRun = (en, zh) => run ? runTx(run, en, zh) : tx(en, zh);
    // Superseded keys (undoNoTraceTitle, undoTrackedStarted, undoTrackedResult, ...) stay listed
    // with their original templates so stored history still re-localizes.
    const keys = ['undoUnsafeFullFileTitle', 'undoNoTraceTitle', 'undoFileSelectTitle', 'undoNoTraceStarted', 'undoTrackedTitle', 'undoNativeTitle', 'undoTrackedStarted', 'undoNativeStarted', 'undoSwitchedEditing', 'undoReviewingRestoreUnverified', 'runAcceptTrackedStarted', 'runAcceptTrackedFailed', 'undoResult', 'undoTrackedResult', 'undoNativeResult', 'runAcceptTrackedResult', 'undoFailedTitle', 'runReviewedInOverleafEvent'];
    if (I18n?.t) outer: for (const key of keys) for (const locale of ['en', 'zh']) {
      const template = I18n.t(locale, key, { applied: '__APPLIED__', skipped: '__SKIPPED__' });
      const pattern = template.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('__APPLIED__', '(\\d+)').replace('__SKIPPED__', '(\\d+)');
      const match = new RegExp('^' + pattern + '$').exec(title);
      if (match) { known = true; nextTitle = trRun(key, { applied: match[1], skipped: match[2] }); break outer; }
    }
    let countedTitle;
    const writeResult = /^(?:Write result: wrote (\d+) item\(s\), skipped (\d+)|写入结果：已写入 (\d+) 项，跳过 (\d+) 项)$/.exec(title);
    const governance = /^(?:Project governance blocked (\d+) write\(s\) before review\.|项目治理规则在审核前阻止了 (\d+) 项写入。)$/.exec(title);
    if (writeResult) {
      const applied = writeResult[1] ?? writeResult[3], skipped = writeResult[2] ?? writeResult[4];
      countedTitle = txRun(`Write result: wrote ${applied} item(s), skipped ${skipped}`, `写入结果：已写入 ${applied} 项，跳过 ${skipped} 项`);
    } else if (governance) {
      const count = governance[1] ?? governance[2];
      countedTitle = txRun(`Project governance blocked ${count} write(s) before review.`, `项目治理规则在审核前阻止了 ${count} 项写入。`);
    }
    const labels = ['detailAccepted', 'detailRejected', 'detailUndone', 'detailSkipped', 'detailFile', 'detailRecord', 'detailReason'];
    const project = (value, reason = false) => {
      if (typeof value === 'string') return reason ? localizeVisibleReason(value) : value;
      if (Array.isArray(value)) return value.map(item => project(item, reason));
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).map(([key, child]) => {
        const label = labels.find(id => ['en', 'zh'].some(locale => I18n?.t?.(locale, id) === key));
        return [label ? trRun(label) : key, project(child, label === 'detailReason')];
      }));
    };
    return { title: countedTitle || (known ? nextTitle : localizeCompileReason(localizeVisibleReason(title))),
      detail: typeof detail === 'string' ? localizeVisibleReason(detail) : known ? project(detail) : detail };
  }
  function formatReviewResultFailure(failure, run = null) {
    const trRun = (key, params) => run ? runTr(run, key, params) : tr(key, params);
    if (failure?.code === 'unknown_legacy_failure' && (!failure.evidence?.originalCode || failure.evidence.originalCode === 'unknown_legacy_failure')
      && ['Unknown reason', '未知原因'].includes(failure.userMessage)) {
      failure = { ...failure, userMessage: trRun('unknownReason') };
    }
    return FailureReasons?.formatFailureReasonForDisplay(failure, getLocale?.(), key => { const value = trRun(key, failure?.file ? undefined : { file: trRun('unknownFile'), activeFile: trRun('unknownFile') }); return value && value !== key ? value : undefined; });
  }
  function renderActivityLine(input) {
    const event = sanitizeRunEventForRender(input);
    const row = document.createElement('div');
    row.className = 'run-activity';
    row.dataset.status = event.status || 'info';
    row.dataset.kind = event.kind || 'activity';
    if (event.subagent === true) {
      row.dataset.subagent = 'true';
    }
    row.title = sanitizeAssistantVisibleText(buildActivityTooltip(event));

    const marker = document.createElement('span');
    marker.className = 'run-activity-dot';
    marker.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.className = 'run-activity-title';
    label.append(...buildMarkdownInlineNodes(event.title || 'Event'));

    const time = document.createElement('time');
    time.className = 'run-activity-time';
    time.textContent = event.timestamp ? formatEventTime(event.timestamp) : '';

    row.append(marker, label, time);
    return row;
  }




  function buildActivityTooltip(event) {
    return [
      event?.title || '',
      event?.timestamp ? formatEventTime(event.timestamp) : ''
    ].filter(Boolean).join('\n');
  }

  // The result presenter owns parsing and current lifecycle metadata.
  const splitFlatCompletionReport = text => RunResultActions.splitFlatCompletionReport(text, tx);
  const projectCompletionMeta = (meta, run) => RunResultActions.projectCompletionMeta(meta, run, {
    tx, getLocale, tr, trackedChangeInFlight, isTrackedChangeLifecycleRun, projectRunSettlement,
    projectId: getCurrentProjectId?.(), accountScopeId: getAccountScopeId?.(),
    reviewedInOverleaf: isRunReviewedInOverleaf?.(run) === true
  });

  // The user's own open/closed choice per run survives card re-renders.
  const metaOpenChoices = new Map();

  // The completion time lives with the other run facts, not in the action row.
  // `classed` matches lists whose rows carry the meta label/value classes.
  function appendFinishedRow(list, run, { classed = false } = {}) {
    const finishedAt = new Date(String(run?.finishedAt || ''));
    if (!Number.isFinite(finishedAt.getTime())) return;
    const dt = Object.assign(document.createElement('dt'), { textContent: tx('Finished', '完成于') });
    dt.dataset.metaKey = 'finishedAt';
    const dd = Object.assign(document.createElement('dd'), {
      textContent: new Intl.DateTimeFormat(getLocale(), { hour: 'numeric', minute: '2-digit' }).format(finishedAt),
      title: finishedAt.toLocaleString(getLocale()) });
    if (classed) {
      dt.className = 'run-final-answer__meta-label';
      dd.className = 'run-final-answer__meta-value';
    }
    list.append(dt, dd);
  }

  // Renders the run-metadata rows (Why nothing changed / Write result / Undo /
  // Next) behind a one-line summary beneath the answer. Shared by the
  // structured and flat-fallback render paths so both demote identically.
  function appendCompletionMetaBlock(report, meta, run, { quiet = false } = {}) {
    if (!Array.isArray(meta) || !meta.length) {
      return;
    }
    const noWrites = getFinishedRun(run)?.noWrites;
    // Suggestions handled in Overleaf's Review panel leave nothing to undo here.
    const reviewed = reviewedInOverleaf(run);
    const rows = projectCompletionMeta(meta, run).filter(row => row?.label && row.value
      && !(noWrites && ['writeResult', 'undo'].includes(row.key)))
      .map(row => reviewed && row.key === 'undo' ? { ...row, value: runTr(run, 'runReviewedInOverleaf') } : row)
      .map(row => ({ ...row, shown: failureNotice?.formatMetaValue(report, row) ?? row.value }));
    if (!rows.length) return;
    const summary = RunResultActions.summarizeCompletionMeta(rows, run, {
      tx, failed: report.dataset.status === 'failed' && !noWrites, unconfirmed: rows.some(row => row.shown !== row.value),
      changeSummary: Boolean(report.querySelector?.('.run-change-summary')), reviewed
    });
    const metaBlock = document.createElement('dl');
    metaBlock.className = 'run-final-answer__meta';
    appendFinishedRow(metaBlock, run, { classed: true });
    metaBlock.id = `codex-run-meta-${String(run?.id || 'report').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    for (const row of rows) {
      const dt = document.createElement('dt');
      dt.className = 'run-final-answer__meta-label';
      dt.textContent = row.label;
      if (row.key) dt.dataset.metaKey = row.key;
      const dd = document.createElement('dd');
      dd.className = 'run-final-answer__meta-value';
      dd.textContent = row.shown;
      if (summary.warnKeys.has(row.key)) dt.dataset.tone = dd.dataset.tone = 'warn';
      metaBlock.append(dt, dd);
    }
    if (quiet) {
      const details = createOutcomeDetails(run);
      details.querySelector('.run-outcome-details-content').append(metaBlock);
      report.append(details);
      return;
    }
    const facts = document.createElement('div');
    facts.className = 'run-final-answer__facts';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'run-final-answer__facts-sum';
    toggle.setAttribute('aria-controls', metaBlock.id);
    summary.facts.forEach((fact, index) => {
      if (index) toggle.append(Object.assign(document.createElement('span'), { className: 'run-final-answer__facts-sep', textContent: '·' }));
      const item = Object.assign(document.createElement('span'), { className: 'run-final-answer__fact', textContent: fact.text });
      if (fact.tone) item.dataset.tone = fact.tone;
      item.dataset.fact = fact.key;
      toggle.append(item);
    });
    const more = Object.assign(document.createElement('span'), { className: 'run-final-answer__facts-more' });
    // The chevron stays with the last fact, so a narrow row never leaves it alone on a line.
    const tail = Object.assign(document.createElement('span'), { className: 'run-final-answer__facts-tail' });
    if (toggle.lastElementChild) tail.append(toggle.lastElementChild);
    tail.append(more);
    toggle.append(tail);
    const setOpen = open => {
      facts.dataset.open = String(open);
      metaBlock.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      // The facts are the toggle; the chevron and the tooltip carry its state.
      toggle.title = open ? tx('Hide details', '收起详情') : tx('Show details', '展开详情');
      more.innerHTML = `<svg class="codex-glyph" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="m6 4 4 4-4 4"/></svg>`;
    };
    setOpen(metaOpenChoices.get(run?.id) ?? summary.open);
    toggle.addEventListener('click', event => {
      event.stopPropagation();
      const open = facts.dataset.open !== 'true';
      if (run?.id) metaOpenChoices.set(run.id, open);
      setOpen(open);
    });
    facts.append(toggle, metaBlock);
    report.append(facts);
  }

  function createOutcomeDetails(run) {
    const details = document.createElement('details');
    details.className = 'run-outcome-details';
    details.open = metaOpenChoices.get(run?.id) ?? false;
    details.append(Object.assign(document.createElement('summary'), { textContent: tr('runOutcomeDetails') }));
    details.append(Object.assign(document.createElement('div'), { className: 'run-outcome-details-content' }));
    details.addEventListener('toggle', () => { if (run?.id) metaOpenChoices.set(run.id, details.open); });
    return details;
  }

  function renderOutcomeCard(report, event, run, outcome) {
    const card = document.createElement('div');
    card.className = 'run-outcome';
    card.dataset.outcome = outcome.kind;
    const main = document.createElement('div');
    main.className = 'run-final-answer';
    const title = document.createElement('div');
    title.className = 'run-final-heading';
    title.textContent = sanitizeAssistantVisibleText(outcome.title);
    main.append(title);
    if (outcome.body) main.append(Object.assign(document.createElement('p'), {
      className: 'run-outcome-body', textContent: sanitizeAssistantVisibleText(outcome.body)
    }));
    if (outcome.files.length) {
      const files = document.createElement('ul');
      files.className = 'run-outcome-files';
      for (const item of outcome.files) {
        const row = document.createElement('li');
        const mark = document.createElement('span');
        mark.className = 'run-outcome-file-icon';
        mark.dataset.written = String(item.written);
        mark.innerHTML = RunPresence.icon(item.written ? 'written' : 'skipped');
        mark.setAttribute('aria-label', tr(item.written ? 'runOutcomeWritten' : 'runOutcomeSkipped'));
        row.append(mark, Object.assign(document.createElement('span'), {
          className: 'run-outcome-file-name', textContent: sanitizeAssistantVisibleText(item.file)
        }));
        if (item.reason) row.append(Object.assign(document.createElement('span'), {
          className: 'run-outcome-file-reason', textContent: sanitizeAssistantVisibleText(item.reason)
        }));
        files.append(row);
      }
      main.append(files);
    }
    const next = document.createElement('dl');
    next.className = 'run-outcome-next';
    next.append(Object.assign(document.createElement('dt'), { textContent: tr('detailNext') }),
      Object.assign(document.createElement('dd'), { textContent: sanitizeAssistantVisibleText(outcome.nextStep) }));
    card.append(main, next);
    report.append(card);
    failureNotice?.append(report, event, run, card);
    appendRecoveryActionForFailure(report, event, run);

    const details = createOutcomeDetails(run);
    // Like the facts path: suggestions handled in Overleaf leave nothing to undo here.
    const reviewed = reviewedInOverleaf(run);
    const rows = projectCompletionMeta(event.detailStructured.meta || [], run)
      .filter(row => row?.value && row.key !== 'nextStep'
        && !(outcome.noWrites && ['writeResult', 'undo'].includes(row.key)))
      .map(row => reviewed && row.key === 'undo' ? { ...row, value: runTr(run, 'runReviewedInOverleaf') } : row);
    if (outcome.failure?.code) rows.unshift({ label: tr('runOutcomeCode'), value: outcome.failure.code });
    if (outcome.failure?.stage) rows.push({ label: tr('runOutcomeStage'), value: outcome.failure.stage });
    if (outcome.identityCheck) rows.push({ label: tr('identityCheckLabel'), value: outcome.identityCheck });
    if (outcome.noWrites) rows.push({ label: tr('runOutcomeWrites'), value: tr('runOutcomeNoneAttempted') });
    const meta = document.createElement('dl');
    meta.className = 'run-final-answer__meta';
    appendFinishedRow(meta, run);
    for (const row of rows) {
      const label = Object.assign(document.createElement('dt'), { textContent: row.label });
      if (row.key) label.dataset.metaKey = row.key;
      meta.append(label, Object.assign(document.createElement('dd'), {
        textContent: sanitizeAssistantVisibleText(failureNotice?.formatMetaValue(report, row) ?? row.value)
      }));
    }
    const detailContent = details.querySelector('.run-outcome-details-content');
    detailContent.append(meta);
    // Preserve the original report body as optional context without repeating
    // its skipped-item prose in the default outcome view.
    if (event.detailStructured.body) {
      const body = document.createElement('div');
      renderMarkdownBlockText(body, RunResultActions.projectCompletionBody(event.detailStructured.body, tx));
      detailContent.append(body);
    }
    card.append(details);
  }

  function formatCompileErrorNames(errors, totalCount) {
    const names = [...new Set(errors.map(error => String(error)
      .trim().replace(/^!\s*/, '').replace(/^(?:[A-Za-z]:)?[^:\r\n]+:\d+:\s*/, '').replace(/^!\s*/, '')
      .split(/[ \t]+l\.\d+\b|[\r\n]/, 1)[0]
      .trim().replace(/\.$/, '').replace(/\s+/g, ' ').trim()).filter(Boolean))];
    const shown = names.slice(0, 3);
    // History may retain fewer diagnostics than the original count. Preserve
    // that omitted count without inventing names or changing the repair draft.
    const more = Math.max(0, names.length - shown.length) + Math.max(0, totalCount - errors.length);
    if (more) shown.push(tx(`+${more} more`, `另 ${more} 个`));
    return shown.join(tx('; ', '；'));
  }

  function renderCompletionReport(input, run) {
    const event = sanitizeRunEventForRender(input);
    const report = document.createElement('section');
    report.className = 'run-completion-report';
    report.dataset.status = event.status || 'completed';
    const notStarted = getNotStartedRun(run);
    if (notStarted) {
      report.dataset.status = 'not-started';
      const card = document.createElement('div');
      card.className = 'run-outcome';
      const main = document.createElement('div');
      main.className = 'run-final-answer';
      const title = document.createElement('div');
      title.className = 'run-final-heading';
      title.textContent = notStarted.title;
      const body = document.createElement('p');
      body.className = 'run-outcome-body';
      body.textContent = notStarted.body;
      main.append(title, body);
      const next = document.createElement('dl');
      next.className = 'run-outcome-next';
      next.append(Object.assign(document.createElement('dt'), {
        textContent: tr('detailNext')
      }), Object.assign(document.createElement('dd'), {
        textContent: notStarted.nextStep
      }));
      card.append(main, next);
      report.append(card);
      return report;
    }
    // Compile errors captured post-write get a one-click fix loop: the
    // structured error list rides on the report event (compileErrors).
    const appendCompileFix = target => {
      const compileErrors = Array.isArray(event.compileErrors) ? event.compileErrors.filter(Boolean) : [];
      if (!compileErrors.length || typeof refillComposerForRetry !== 'function') {
        return;
      }
      const fix = buildRecoveryButton('compile_errors',
        tx(`Fix ${compileErrors.length} compile error${compileErrors.length === 1 ? '' : 's'}`, `修复 ${compileErrors.length} 个编译错误`),
        tx('Prefills a task with @compile-log and the captured errors.', '自动组一条带 @compile-log 和错误列表的任务。'));
      fix.addEventListener('click', clickEvent => {
        clickEvent.stopPropagation();
        const lines = compileErrors.slice(0, 5).map(item => `- ${item}`).join('\n');
        refillComposerForRetry(null, tx(
          `@compile-log Fix these LaTeX compile errors:\n${lines}`,
          `@compile-log 请修复以下 LaTeX 编译错误：\n${lines}`
        ));
      });
      target.append(fix);
    };
    // Rejected-hunk redo: quote what was dropped during review back into the
    // composer so the next turn can try a different approach.
    const appendRejectedRedo = target => {
      const rejectedHunks = Array.isArray(event.rejectedHunks) ? event.rejectedHunks.filter(item => item?.path) : [];
      if (!rejectedHunks.length || typeof refillComposerForRetry !== 'function') {
        return;
      }
      const redo = buildRecoveryButton('rejected_hunks',
        tx(`Redo ${rejectedHunks.length} rejected change(s) differently`, `换种方式重做 ${rejectedHunks.length} 处被拒改动`),
        tx('Prefills a task quoting each rejected change so Codex can try another approach.', '自动组一条任务，引用每处被拒的改动，让 Codex 换一种实现。'));
      redo.addEventListener('click', clickEvent => {
        clickEvent.stopPropagation();
        const lines = rejectedHunks.map(item => `- ${item.path}${item.summary ? ` (${item.summary})` : ''}`).join('\n');
        refillComposerForRetry(null, tx(
          `I rejected these proposed changes in review. Please take a different approach for:\n${lines}`,
          `以下改动在评审中被我拒绝了，请换一种方式重新实现：\n${lines}`
        ));
      });
      target.append(redo);
    };

    // Structured path: conclusion + body render as the Codex answer; meta
    // rows (Why nothing changed / Write result / Undo / Next) render as a
    // visually demoted block beneath, with a separator and muted color so
    // they read as run metadata rather than part of the answer.
    const structured = event.detailStructured;
    const outcome = getFinishedRun(run);
    if (outcome && !['cancelled', 'compile-errors'].includes(outcome.kind)) {
      renderOutcomeCard(report, event, run, outcome);
      appendCompileFix(report);
      appendRejectedRedo(report);
      return report;
    }
    const hasStructured = structured
      && (structured.conclusion || structured.body || (Array.isArray(structured.meta) && structured.meta.length));
    if (hasStructured) {
      const main = document.createElement('div');
      main.className = 'run-final-answer';
      const mainSections = [];
      if (structured.conclusion) {
        mainSections.push(outcome?.kind === 'compile-errors' ? outcome.conclusion
          : RunResultActions.projectCompletionConclusion?.(event, run, tx('en', 'zh'), { localizeCompileReason }) ?? String(structured.conclusion));
      }
      if (structured.body) {
        mainSections.push(RunResultActions.projectCompletionBody?.(structured.body, tx) ?? structured.body);
      }
      if (mainSections.length) {
        renderMarkdownBlockText(main, mainSections.join('\n\n'));
        decorateCompletionReport(main, { tx, run });
        const source = structured.conclusionSource;
        // Writeback can render a model prefix and a status in the same
        // paragraph. Keep the rendered passage selectable as a unit.
        if (source?.origin !== 'product'
          || (source.key === 'writeback' && !source.prefixKey && source.prefixLength > 0)) {
          markQuoteSource(main, 'assistant', run?.id);
        }
        report.append(main);
      }

      failureNotice?.append(report, event, run);
      if (outcome?.kind === 'compile-errors') {
        const compile = document.createElement('div');
        compile.className = 'run-outcome run-outcome-compile';
        const capturedErrors = Array.isArray(event.compileErrors) ? event.compileErrors.filter(Boolean) : [];
        compile.append(Object.assign(document.createElement('strong'), { className: 'run-final-heading', textContent: outcome.title }),
          Object.assign(document.createElement('p'), { className: 'run-outcome-body',
            textContent: formatCompileErrorNames(capturedErrors.length ? capturedErrors : outcome.compileErrors, outcome.compileCount) }));
        appendCompileFix(compile);
        report.append(compile);
        appendCompletionMetaBlock(report, structured.meta, run, { quiet: true });
      } else {
        appendCompletionMetaBlock(report, structured.meta, run);
        appendCompileFix(report);
      }
      appendRejectedRedo(report);
      appendRecoveryActionForFailure(report, event, run);
      return report;
    }

    // Legacy fallback: events persisted before structured payloads were added
    // (and the recovered-history shape that uses `detail: { '结论': result }`).
    // Even without a structured payload, split the trailing status sections out
    // of the flat text so Write result / Undo / Next demote into the muted meta
    // block instead of reading as part of the answer.
    const flatText = formatEventDetail(event.detail || {});
    const split = splitFlatCompletionReport(flatText);
    const body = document.createElement('div');
    body.className = 'run-final-answer';
    const locale = tx('en', 'zh');
    const options = { flat: true, text: split.body || flatText, localizeCompileReason };
    const conclusion = RunResultActions.projectCompletionConclusion?.(event, run, locale, options);
    renderMarkdownBlockText(body, conclusion ?? options.text);
    decorateCompletionReport(body, { tx, run });
    // Only the existing legacy product projection can translate a flat
    // cancellation across languages. Matching wording alone proves nothing.
    const localizedCancellation = run?.status === 'cancelled' && conclusion !==
      RunResultActions.projectCompletionConclusion?.(event, run, locale === 'zh' ? 'en' : 'zh', options);
    if (split.body && !localizedCancellation && event.failure?.source !== 'panel_reload') {
      markQuoteSource(body, 'assistant', run?.id);
    }
    report.append(body);
    appendCompileFix(report);
    appendRejectedRedo(report);
    failureNotice?.append(report, event, run);
    appendCompletionMetaBlock(report, split.meta, run);
    appendRecoveryActionForFailure(report, event, run);
    return report;
  }

  // For failure codes that have an actionable recovery path the user can
  // invoke directly from the run card, append a button inside the completion
  // report. Today's only consumer is codex_project_locked → "Force-release
  // the stuck task" (covers the page-refresh-then-locked-out scenario where
  // the normal cancel button is hidden because currentRunView is null).
  // Recovery-action registry: failure codes whose "next step" is executable
  // from the panel get a button, not prose. One primary action per failure.
  // A run belongs to the tracked-change lifecycle iff trackedChangeStatus is set
  // or it still has tracked-change refs. Every other run is a legacy-undo run.
  function isTrackedChangeLifecycleRun(run) {
    if (!run) {
      return false;
    }
    if (typeof run.trackedChangeStatus === 'string' && run.trackedChangeStatus) {
      return true;
    }
    return Array.isArray(run.undoTrackedChanges) && run.undoTrackedChanges.length > 0;
  }

  function configureEditButton(root, run, options = {}) {
    const existing = root.querySelector('[data-run-edit]');
    if (!existing) return;
    const button = existing.cloneNode(true);
    existing.replaceWith(button);
    const available = ['cancelled', 'rejected'].includes(run?.status)
      && Boolean(String(run?.task || '').trim())
      && typeof canEditRun === 'function' && canEditRun(run)
      && typeof refillComposerForRetry === 'function';
    const cardHasEdit = Boolean(root.querySelector('.run-outcome [data-recovery-action="edit-resend"]'));
    button.hidden = !available || cardHasEdit;
    if (!available) return;
    button.disabled = typeof options.running === 'boolean'
      ? options.running : Boolean(getCurrentRunView?.());
    button.title = tx('Edit & resend', '编辑后重发');
    button.setAttribute('aria-label', button.title);
    button.innerHTML = PanelIcons?.svg('pencil') || '';
    button.addEventListener('click', event => {
      event.stopPropagation();
      if (getCurrentRunView?.()) return;
      refillComposerForRetry(run);
    });
  }

  function configureWritebackButton(root, run, options = {}) {
    const existing = root.querySelector('[data-run-sync-retry]');
    if (!existing) return;
    const button = existing.cloneNode(true);
    existing.replaceWith(button);
    const count = run?.retryWriteback?.operations?.length || 0;
    const available = !run?.forkSnapshot && (count || run?.saveCheck?.files?.length)
      && run.undoStatus !== 'applied' && run.trackedChangeStatus !== 'rejected' && typeof retryWriteback === 'function';
    const running = typeof options.running === 'boolean' ? options.running : Boolean(getCurrentRunView?.());
    // The card's labelled Retry sync / Check save is the one entry point; the
    // icon remains only for a card that could not render it.
    const cardActions = root.querySelectorAll('[data-recovery-action="retry-sync"], [data-recovery-action="check-save"]');
    for (const action of cardActions) action.disabled = running;
    // A newer run or active task makes a blocked card's Force-release stale.
    for (const action of root.querySelectorAll('[data-recovery-action="force-release"]')) {
      if (!canOfferForceRelease?.(run)) action.hidden = true;
    }
    button.hidden = !available || cardActions.length > 0;
    if (button.hidden) return;
    button.disabled = running;
    // The same count as the labelled Retry sync: only the edits the retry will send.
    const edits = count ? RunRecoveryActions.retrySyncEditCount?.(run) ?? count : 0;
    button.title = count
      ? (edits ? tx(`Retry sync (${edits} edit${edits === 1 ? '' : 's'})`, `重试同步（${edits} 处修改）`) : tx('Retry sync', '重试同步'))
      : tx('Check save status', '检查保存状态');
    button.setAttribute('aria-label', button.title);
    button.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16.5 7A7 7 0 0 0 4 5L2 7m0-4v4h4M3.5 13A7 7 0 0 0 16 15l2-2m0 4v-4h-4"/></svg>';
    button.addEventListener('click', event => { event.stopPropagation(); if (!getCurrentRunView?.()) void retryWriteback(run.id); });
  }

  // Suggestions already accepted or rejected in Overleaf's Review panel (a
  // read-only Page check, projected by the review controller).
  const reviewedInOverleaf = run => isRunReviewedInOverleaf?.(run) === true;

  function configureUndoButton(root, run) {
    const existing = root.querySelector('[data-run-undo]');
    const button = existing.cloneNode(true);
    existing.replaceWith(button);
    configureUndoButtonState(button, run);
    // Every render path configures Undo after Accept; the shared note sits after Undo.
    configureActionNote(root, run, button);
    requestReviewSync?.(run);
  }

  function configureUndoButtonState(button, run) {
    if (run.forkSnapshot === true || reviewedInOverleaf(run)) {
      button.hidden = true;
      return;
    }

    if (isTrackedChangeLifecycleRun(run)) {
      configureLifecycleUndoButton(button, run);
      return;
    }

    const projection = RunResultActions.projectUndoAvailability(run, projectRunSettlement);
    if (!projection.canUndo && run.undoStatus !== 'applied' && !projection.undoUnavailable?.length) {
      button.hidden = true;
      return;
    }

    button.hidden = false;
    const inFlight = trackedChangeInFlight?.get(run.id) === 'reject';
    const applied = run.undoStatus === 'applied' && !inFlight;
    button.disabled = !projection.canUndo || inFlight || (run.undoStatus === 'running' && !run.undoRecoveryCheckRequired) || run.undoStatus === 'applied';
    button.textContent = applied
      ? runTr(run, 'undoApplied')
      : (run.partialWriteback ? runTr(run, 'undoPartialRun') : runTr(run, 'undoRun'));
    button.title = applied
      ? runTr(run, 'undoAppliedTitle')
      : (run.partialWriteback ? runTr(run, 'undoPartialRunTitle') : runTr(run, 'undoRunTitle'));
    if (run.undoRecoveryUnavailable) button.title = runTx(run, 'Undo recovery checks are unavailable. Reload this page after the connection recovers.', '撤销恢复检查暂不可用，请在连接恢复后重新加载此页面。');
    if (projection.undoUnavailable?.length) button.title = runTr(run, 'failureReason_snapshot_undo_unavailable_user')
      + ' ' + projection.undoUnavailable.map(item => item.path).join(', ');
    button.addEventListener('click', event => {
      event.stopPropagation();
      undoRun(run.id);
    });
  }

  // Renders the Undo button for a tracked-change-lifecycle run from
  // trackedChangeStatus. At a terminal status both buttons stay visible but
  // disabled: `rejected` shows the disabled "Undone" label, `accepted` keeps
  // Undo present but greyed. `pending` is actionable. `needs_review` is an
  // internal retryable proof state, but the primary UI still renders it as the
  // same executable state as `pending`.
  function configureLifecycleUndoButton(button, run) {
    const status = run.trackedChangeStatus || '';
    const inFlight = trackedChangeInFlight.get(run.id);
    const projection = projectRunSettlement(run);
    const undoTitle = projection.undoUnavailable?.length
      ? runTr(run, 'failureReason_snapshot_undo_unavailable_user') + ' ' + projection.undoUnavailable.map(item => item.path).join(', ')
      : runTr(run, 'undoRunTitle');
    // §7 settlement matrix: needs_review keeps BOTH controls visible AND
    // actionable. Branch placed before the terminal branches so a
    // needs_review run is never treated as terminal.
    if (status === 'needs_review') {
      button.hidden = false;
      button.disabled = !projection.canUndo || inFlight === 'reject' || inFlight === 'accept';
      button.textContent = tr('undoRun');
      button.title = undoTitle;
      button.addEventListener('click', event => {
        event.stopPropagation();
        undoRun(run.id);
      });
      return;
    }
    if (status === 'rejected' && !inFlight) {
      button.hidden = false;
      button.disabled = true;
      button.textContent = tr('undoApplied');
      button.title = tr('undoAppliedTitle');
      return;
    }
    if (status === 'accepted' && !inFlight) {
      // The run was accepted — terminal. Undo stays visible but greyed so the
      // card shows both controls disabled, never removed.
      button.hidden = false;
      button.disabled = true;
      button.textContent = tr('undoRun');
      button.title = tr('undoAcceptedTitle');
      return;
    }
    if (status !== 'pending' && !inFlight) {
      button.hidden = true;
      return;
    }
    button.hidden = false;
    button.disabled = !projection.canUndo || inFlight === 'reject' || inFlight === 'accept';
    button.textContent = tr('undoRun');
    button.title = undoTitle;
    button.addEventListener('click', event => {
      event.stopPropagation();
      undoRun(run.id);
    });
  }

  // The blue Accept All control. For legacy-undo runs it stays hidden — Accept
  // All only exists in the tracked-change lifecycle. Mirrors configureUndoButton's
  // clone-and-replace pattern, rendering from trackedChangeStatus.
  function configureAcceptButton(root, run) {
    // A re-render can fire mid-confirm, while wireAcceptInlineConfirm's
    // Confirm/Cancel pair is showing. Those are separate siblings, not the
    // [data-run-accept] node this rebuilds, so drop any stale pair first to
    // start every render from a clean state.
    for (const stale of root.querySelectorAll('[data-run-accept-confirm], [data-run-accept-cancel]')) {
      stale.remove();
    }

    const existing = root.querySelector('[data-run-accept]');
    const button = existing.cloneNode(true);
    existing.replaceWith(button);

    if (run.forkSnapshot === true || reviewedInOverleaf(run)) {
      button.hidden = true;
      return;
    }

    if (!isTrackedChangeLifecycleRun(run)) {
      const captures = unconfirmedCaptures(run);
      button.hidden = !captures.length; button.disabled = true;
      button.textContent = tr('runAcceptTracked');
      button.title = captures.length ? describeUnconfirmedCaptures(run, captures) : tr('runAcceptTrackedTitle');
      return;
    }

    const status = run.trackedChangeStatus || '';
    const inFlight = trackedChangeInFlight.get(run.id);
    const projection = projectRunSettlement(run);
    // §7 settlement matrix: needs_review keeps BOTH controls visible AND
    // actionable. It remains an internal retryable proof state, while the
    // primary button label stays in the same executable state as `pending`.
    if (status === 'needs_review') {
      button.hidden = false;
      button.disabled = !projection.canAccept || inFlight === 'accept' || inFlight === 'reject';
      if (inFlight === 'accept') {
        button.textContent = tr('runAcceptTrackedConfirming');
        button.title = tr('runAcceptTrackedConfirming');
        return;
      }
      button.textContent = tr('runAcceptTracked');
      button.title = tr('runAcceptTrackedTitle');
      wireAcceptInlineConfirm(button, run.id);
      return;
    }
    if (status === 'accepted' && !inFlight) {
      button.hidden = false;
      button.disabled = true;
      button.textContent = tr('runAcceptTrackedDone');
      button.title = tr('runAcceptTrackedDoneTitle');
      return;
    }
    if (status === 'rejected' && !inFlight) {
      // The run was rejected — terminal. Accept All stays visible but greyed so
      // the card shows both controls disabled, never removed.
      button.hidden = false;
      button.disabled = true;
      button.textContent = tr('runAcceptTracked');
      button.title = tr('undoAppliedTitle');
      return;
    }
    if (status !== 'pending' && !inFlight) {
      button.hidden = true;
      return;
    }

    button.hidden = false;
    button.disabled = !projection.canAccept || inFlight === 'accept' || inFlight === 'reject';
    if (inFlight === 'accept') {
      button.textContent = tr('runAcceptTrackedConfirming');
      button.title = tr('runAcceptTrackedConfirming');
      return;
    }
    button.textContent = tr('runAcceptTracked');
    button.title = tr('runAcceptTrackedTitle');
    wireAcceptInlineConfirm(button, run.id);
  }

  const unconfirmedCaptures = run => run.undoStatus !== 'applied' && Array.isArray(run.trackedChangeCaptures)
    ? run.trackedChangeCaptures.filter(capture => capture && capture.state !== 'observed') : [];

  // Capture reasons come from trackedChangeCaptureController and the Page capture.
  function describeCaptureReason(run, reason) {
    const text = String(reason || '');
    if (['capture_expired', 'capture_timeout'].includes(text)) return runTx(run, 'Overleaf did not show the tracked changes in time.', 'Overleaf 没有及时显示留痕改动。');
    if (text === 'capture_superseded') return runTx(run, 'A newer run started before the changes were confirmed.', '确认完成前已开始了更新的一轮。');
    if (text === 'capture_cancelled') return runTx(run, 'The run was cancelled before the changes were confirmed.', '确认完成前本轮已被取消。');
    if (text === 'capture_bridge_unavailable') return runTx(run, 'The connection to the Overleaf page was unavailable.', '与 Overleaf 页面的连接不可用。');
    if (text === 'capture_context_changed') return runTx(run, 'The file changed or was closed during the check.', '检查期间文件已改动或被关闭。');
    if (text === 'preexisting_change_overlap') return runTx(run, 'The changes overlap earlier tracked changes.', '这些改动与之前的留痕改动重叠。');
    if (text === 'capture_merged_scope_unavailable') return runTx(run, 'The changes merged with an earlier tracked change.', '这些改动与之前的留痕改动合并在了一起。');
    if (text === 'capture_view_not_active') return runTx(run, 'The file is not open in the editor.', '该文件没有在编辑器中打开。');
    if (/^capture_(?:baseline|invalid)/.test(text)) return runTx(run, 'Codex could not compare the file with its content before this run.', 'Codex 无法将文件与本轮之前的内容比对。');
    if (/^native_/.test(text)) return runTx(run, 'Overleaf\'s change list was not ready.', 'Overleaf 的改动列表尚未就绪。');
    return runTx(run, 'The changes could not be matched to this run.', '无法将这些改动与本轮对应。');
  }

  function describeUnconfirmedCaptures(run, captures) {
    if (captures.every(capture => capture.state === 'pending')) {
      return runTx(run, 'Confirming which tracked changes belong to this run…', '正在确认哪些留痕改动属于本轮…');
    }
    const lines = captures.filter(capture => capture.state !== 'pending')
      .map(capture => (capture.path ? capture.path + ': ' : '') + describeCaptureReason(run, capture.reason));
    return [runTx(run, 'Accept is unavailable: Codex could not confirm which tracked changes belong to this run. Review them in Overleaf\'s Review panel.',
      '无法在此接受：Codex 未能确认哪些留痕改动属于本轮。请在 Overleaf 的审阅面板中处理。'), ...new Set(lines)].join('\n');
  }

  // A copied run keeps no undo material; only stored write evidence shows that
  // the original run had actions worth pointing to.
  function copiedRunHadActions(run) {
    const effect = run.settlement?.documentEffect || run.settlementFacts?.documentEffect;
    if (run.changedDocument === true || ['changed', 'possibly-changed'].includes(effect)
      || run.retryWriteback?.operations?.length || run.saveCheck?.files?.length) return true;
    return (run.events || []).some(event => event?.kind === 'report' && (event.detailStructured?.meta || []).some(row =>
      row?.key === 'writeResult' && /wrote [1-9]\d* items?|已写入 [1-9]\d* 项/.test(String(row.value || ''))));
  }

  // One muted note beside the actions: why they are missing (copied run,
  // reviewed in Overleaf) or why Accept is disabled. The note is a disclosure,
  // so the full explanation is reachable by keyboard and screen readers, not
  // only by hovering; a disabled Accept is described by the same text.
  function configureActionNote(root, run, anchor) {
    let note = root.querySelector('[data-run-action-note]');
    let detail = root.querySelector('[data-run-action-note-detail]');
    const accept = root.querySelector('[data-run-accept]');
    let kind = '', text = '', title = '';
    if (run.forkSnapshot === true) {
      if (copiedRunHadActions(run)) {
        kind = 'copied'; text = runTr(run, 'runForkActionsNote'); title = runTr(run, 'runForkActionsNoteTitle');
      }
    } else if (reviewedInOverleaf(run)) {
      kind = 'reviewed'; text = runTr(run, 'runReviewedInOverleaf'); title = runTr(run, 'runReviewedInOverleafTitle');
    } else if (!isTrackedChangeLifecycleRun(run)) {
      const captures = unconfirmedCaptures(run);
      if (captures.length && captures.every(capture => capture.state === 'needs_review')) {
        kind = 'unconfirmed';
        text = runTx(run, 'Accept unavailable — review in Overleaf', '无法在此接受，请在 Overleaf 中审阅');
        title = describeUnconfirmedCaptures(run, captures);
      }
    }
    if (!kind) {
      if (note) note.hidden = true;
      if (detail) detail.hidden = true;
      accept?.removeAttribute?.('aria-describedby');
      return;
    }
    if (!note) {
      note = document.createElement('button');
      note.type = 'button';
      note.className = 'run-action-note';
      note.dataset.runActionNote = '';
      note.dataset.expanded = 'false';
      note.addEventListener('click', event => {
        event.stopPropagation();
        const open = note.dataset.expanded !== 'true';
        note.dataset.expanded = String(open);
        note.setAttribute('aria-expanded', String(open));
        const shown = root.querySelector('[data-run-action-note-detail]');
        if (shown) shown.hidden = !open;
      });
      anchor.parentElement?.insertBefore(note, anchor.nextSibling);
    }
    if (!detail) {
      detail = document.createElement('span');
      detail.className = 'run-action-note-detail';
      detail.dataset.runActionNoteDetail = '';
      detail.id = `codex-run-action-note-${String(run.id || 'run').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
      note.parentElement?.insertBefore(detail, note.nextSibling);
    }
    note.hidden = false;
    note.dataset.kind = kind;
    note.textContent = text;
    note.title = title;
    note.setAttribute('aria-expanded', note.dataset.expanded === 'true' ? 'true' : 'false');
    note.setAttribute('aria-controls', detail.id);
    detail.textContent = title;
    detail.hidden = note.dataset.expanded !== 'true';
    // A cloned Accept keeps its attributes; describe it only while it is disabled for this reason.
    if (kind === 'unconfirmed' && accept && !accept.hidden) accept.setAttribute('aria-describedby', detail.id);
    else accept?.removeAttribute?.('aria-describedby');
  }

  // The inline confirm flow: the first click swaps Accept All for an inline
  // "Confirm accept / Cancel" pair; the accept dispatches only on Confirm.
  function wireAcceptInlineConfirm(button, runId) {
    button.addEventListener('click', event => {
      event.stopPropagation();
      // A Review-panel decision in Overleaf replaces this card's actions.
      requestReviewSync?.({ id: runId }, { force: true });
      const meta = button.parentElement;
      if (!meta) {
        return;
      }
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.dataset.runAcceptConfirm = '';
      confirmBtn.textContent = tr('runAcceptTrackedConfirm');
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.dataset.runAcceptCancel = '';
      cancelBtn.textContent = tr('runAcceptTrackedCancel');

      button.hidden = true;
      meta.insertBefore(confirmBtn, button);
      meta.insertBefore(cancelBtn, button);

      cancelBtn.addEventListener('click', cancelEvent => {
        cancelEvent.stopPropagation();
        confirmBtn.remove();
        cancelBtn.remove();
        button.hidden = false;
      });
      confirmBtn.addEventListener('click', confirmEvent => {
        confirmEvent.stopPropagation();
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        acceptRun(runId);
      });
    });
  }

  function refreshRunCard(runId) {
    const log = getPanel()?.querySelector('[data-log]');
    const existing = log?.querySelector(`[data-run-id="${cssEscape(runId)}"]`);
    const run = findRunRecord(runId);
    if (!log || !existing || !run || (displayRun(run) === run && !getFinishedRun(run))) {
      return false;
    }
    const reading = scrollLayout?.snapshot(), open = existing.querySelector('[data-run-process]')?.open;
    const next = renderRunCard(run);
    const process = next.querySelector('[data-run-process]');
    if (process && typeof open === 'boolean') process.open = open;
    existing.replaceWith(next);
    if (reading) scrollLayout?.restore(reading);
    return true;
  }

  function refreshLocale() {
    const log = getPanel()?.querySelector('[data-log]');
    if (!log) return;
    if (!getState().runs?.length) { renderRunHistory({ preserveScroll: true }); return; }
    const reading = scrollLayout?.snapshot() || { scrollTop: log.scrollTop };
    for (const run of getState().runs) {
      const existing = log.querySelector(`[data-run-id="${cssEscape(run.id)}"]`);
      if (!existing) continue;
      const current = getCurrentRunView();
      if (current?.root === existing) {
        // Streaming owners retain their DOM references and buffered model text.
        const status = existing.querySelector('[data-run-status]');
        if (status) status.textContent = getRunStatusText(run);
        configureAcceptButton(existing, run); configureUndoButton(existing, run);
        configureEditButton(existing, run); configureWritebackButton(existing, run);
        RunResultActions.configureResultActions(existing, run);
        const reportEvent = (run.events || []).filter(event => event.kind === 'report').at(-1);
        const report = current.report || existing.querySelector('[data-run-report]');
        if (reportEvent && report) refreshCompletionView(existing, report, displayLocalizedRun(run));
        activitySummary?.update(current);
        if (!activitySummary) RunGuidanceView.reconcileGuidance?.(existing.querySelector('[data-run-guidance]'),
          (run.events || []).concat(getPendingGuidance(run)), tx, { active: run.status === 'running' });
        continue;
      }
      const open = existing.querySelector('[data-run-process]')?.open;
      const next = renderRunCard(run);
      const process = next.querySelector('[data-run-process]');
      if (process && typeof open === 'boolean') process.open = open;
      existing.replaceWith(next);
    }
    log.scrollTop = reading.scrollTop;
    scrollLayout?.restore(reading);
    updateJumpToLatestButton(log);
  }

    return {
      refreshLocale,
      refreshResolvedUndo: refreshRunCard,
      refreshActivitySummary: activitySummary?.update,
      appendActivityDetail,
      resetAutoFollow,
      bindLogAutoFollow,
      bumpUnreadIfDetached,
      scrollLogToBottom,
      revealGuidance,
      collapseRunProcess,
      startRunElapsedTick,
      stopRunElapsedTick,
      formatProcessedSummary,
      renderRunHistory,
      renderRunCard,
      getRunStatusText,
      renderRunEvent,
      upsertStreamEvent,
      renderCompletionReport,
      isTrackedChangeLifecycleRun,
      configureEditButton,
      configureWritebackButton,
      configureUndoButton,
      configureAcceptButton
    };
  }

  return { create };
});
