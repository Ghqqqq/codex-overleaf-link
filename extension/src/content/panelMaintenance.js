(function initCodexOverleafPanelMaintenance() {
  'use strict';

  // Panel maintenance — carved out of contentRuntime.js in v1.8.0
  // (structural-debt phase 8): the recovery-action handlers injected into the
  // run timeline (retry refill / open file / open storage settings), the
  // change-history read path, the history & storage settings card, and the
  // aggressive-compaction notice. Code moved with mutable runtime state
  // (panel, state, currentRunView, settingsPanelInstance) rewritten to the
  // injected getter/setter accessors, matching the earlier carves.
  function create(deps = {}) {
    const {
      tx,
      showPluginToast,
      showPluginConfirm,
      sendBackgroundNative,
      callPageBridge,
      getCurrentProjectId,
      saveState,
      saveStateSoon,
      autosizeTaskTextarea,
      syncComposerSendAvailability,
      applyStateToPanel,
      normalizePanelState,
      openCustomInstructionsSettings,
      onHistoryRowJump,
      resetProjectNameCache,
      clearHistoryComposer,
      getPanel,
      getState,
      setState,
      getCurrentRunView,
      getSettingsPanelInstance,
      prepareRetryReplacement,
      ChatQuotes,
      StorageDb
    } = deps;

  // Read-only projection over scoped audit/session records. Prompt redaction
  // remains owned by the audit writer; this view never persists task text.
  const historyView = deps.ChangeHistoryView.create({
    tx, StorageDb, getState, getCurrentProjectId, getSettingsPanelInstance,
    getAccountScopeId: deps.getAccountScopeId,
    sanitizeText: deps.sanitizeText,
    onHistoryRowJump
  });
  function renderAuditHistoryPanel() { return historyView.load(); }
  function applyAuditHistoryFilter() { historyView.filter(); }

  // --- History & storage (v1.7.5): usage summary + clear-all in Settings ---
  let storageUsageRequestId = 0;
  function refreshStorageUsageSummary() {
    const host = getSettingsPanelInstance()?.container;
    const node = host?.querySelector('[data-storage-usage]');
    if (!node) return;
    const estimateNode = host.querySelector('[data-storage-estimate]') || node;
    const requestId = ++storageUsageRequestId;
    const projectId = getCurrentProjectId?.();
    const accountScopeId = deps.getAccountScopeId?.();
    const settingsScope = getPanel?.()?.dataset?.settingsScope;
    const isCurrent = () => requestId === storageUsageRequestId
      && projectId === getCurrentProjectId?.()
      && accountScopeId === deps.getAccountScopeId?.()
      && settingsScope === getPanel?.()?.dataset?.settingsScope
      && getSettingsPanelInstance()?.container?.querySelector('[data-storage-usage]') === node;
    const current = getState();
    const sessions = Array.isArray(current?.sessions) ? current.sessions : [];
    const runIds = new Set(sessions.flatMap(session => session.id === current.activeSessionId
      ? current.runs || [] : session.runs || []).map(run => run?.id).filter(Boolean));
    const counts = settingsScope === 'account'
      ? tx('Saved history across projects in this browser', '当前浏览器中跨项目保存的历史')
      : tx(sessions.length + ' loaded sessions · ' + runIds.size + ' runs in this project',
        '本项目已加载 ' + sessions.length + ' 个会话 · ' + runIds.size + ' 轮运行');
    node.removeAttribute?.('data-i18n');
    node.textContent = counts;
    estimateNode.removeAttribute?.('data-i18n');
    if (estimateNode !== node) estimateNode.textContent = tx('Estimating site storage…', '正在估算站点占用…');
    const showEstimate = value => {
      if (isCurrent()) estimateNode.textContent = estimateNode === node ? counts + ' · ' + value : value;
    };
    let timer;
    const estimate = Promise.resolve().then(() => navigator.storage?.estimate?.());
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 2000); });
    return Promise.race([estimate, deadline]).then(info => {
      if (!isCurrent()) return;
      const usage = info?.usage;
      if (!Number.isFinite(usage) || usage < 0) {
        showEstimate(tx('Site storage estimate unavailable; saved history is still accessible.', '暂无法估算站点容量，仍可查看已保存的历史。'));
        return;
      }
      const mb = usage / (1024 * 1024);
      const size = usage === 0 ? '0 KB' : mb >= 1 ? mb.toFixed(1) + ' MB' : Math.max(1, Math.round(usage / 1024)) + ' KB';
      showEstimate(tx('Site total ~' + size + ' (includes Overleaf data; not extension-only usage).',
        '本站点总占用约 ' + size + '，包含 Overleaf 数据，并非扩展单独占用。'));
    }).catch(() => showEstimate(tx('Site storage estimate unavailable.', '暂无法估算站点容量。')))
      .finally(() => clearTimeout(timer));
  }

  function classifyNativeClearFailure(failure) {
    if (!failure) {
      return { kind: 'unreachable' };
    }
    const err = failure.error && typeof failure.error === 'object' ? failure.error : failure;
    const code = String(err?.code || '').trim();
    const message = String(err?.message || '').trim();
    if (code === 'history_clear_busy' || code === 'project_locked' || code === 'update_applying') {
      return { kind: 'busy', code, message };
    }
    if (
      code === 'method_not_found'
      || code === 'native_connection_failed'
      || code === 'native_bridge_unavailable'
      || code === 'native_request_timeout'
      || code === 'native_update_required'
      || err?.requestDispatched === false
    ) {
      return { kind: 'unreachable', code, message };
    }
    if (!code && !Object.prototype.hasOwnProperty.call(failure, 'ok') && /receiving end does not exist|extension context invalidated|message port closed|disconnected|not connected|connectnative|native messaging host|unreachable|unknown method|method_not_found/i.test(message)) {
      return { kind: 'unreachable', code, message };
    }
    return { kind: 'error', code, message };
  }

  let clearingHistory = false;
  const runBusy = () => getCurrentRunView() || deps.getRunSubmissionPending?.();
  async function clearAllHistoryWithConfirm() {
    if (clearingHistory) return;
    if (runBusy()) {
      showPluginToast(tx('A run is in progress — wait for it to finish (or cancel it) before clearing history.', '有任务正在运行——请先等它结束（或取消）再清空历史。'));
      return;
    }
    const scope = { accountScopeId: deps.getAccountScopeId?.() || '', projectId: getCurrentProjectId(),
      generation: deps.getRouteGeneration?.(), confirmedAt: Date.now() };
    const assertCurrent = () => {
      if (scope.accountScopeId !== (deps.getAccountScopeId?.() || '')
        || scope.projectId !== getCurrentProjectId() || scope.generation !== deps.getRouteGeneration?.()) {
        throw Object.assign(new Error(tx('History view or account changed. Reopen the history list before deleting sessions.',
          '历史视图或账号已变化，请重新打开历史列表后再清理会话。')), { code: 'history_cleanup_scope_changed' });
      }
      if (runBusy()) throw Object.assign(new Error('history_clear_busy'), { code: 'history_clear_busy' });
    };
    const confirmed = await showPluginConfirm({
      title: tx('Clear local history?', '清理本地历史？'),
      message: !scope.accountScopeId ? tx(
        'This permanently removes only legacy sessions with no associated account. The account could not be verified, so account-scoped shared history, saved attachment drafts, audit logs, other site records, recent project names and agent history on this computer will be kept. Overleaf files are unchanged. Removed history cannot be recovered.',
        '仅永久清理未关联账号的旧版会话。因无法确认当前账号，将保留账号关联的共享历史、已保存的附件草稿、审计日志、其他本站记录、最近项目名称和本机代理历史。Overleaf 文件保持不变。清理后的历史无法恢复。'
      ) : tx(
        'This permanently removes saved sessions, run and change records, undo data, recent projects for ALL projects in this browser, and the extension\'s local Codex and Antigravity session history on this computer. Overleaf project files are not deleted or reverted. Sign-in, keys, project settings, rules, and writing styles are kept. Removed history cannot be recovered.',
        '将永久清理当前浏览器中所有项目的会话、运行与修改记录、撤销数据、最近项目，以及扩展在本机保存的 Codex 与 Antigravity 会话历史。Overleaf 项目文件不会被删除或还原；登录状态、密钥、项目设置、规则与写作风格均会保留。清理后的历史无法恢复。'
      ),
      confirmLabel: tx('Clear local history', '清理本地历史'),
      destructive: true
    });
    if (!confirmed || clearingHistory) return;
    clearingHistory = true;
    try {
      assertCurrent();
      await clearConfirmedHistory({ ...scope, assertCurrent });
    } catch (error) {
      showPluginToast(error.code === 'history_clear_busy'
        ? tx('A run is in progress or started during confirmation. Finish or cancel it before clearing history.', '有任务正在运行或在确认期间启动，请先完成或取消任务后再清理历史。')
        : tx(`Could not clear history: ${error.message}`, `清空历史失败：${error.message}`), { status: 'warning', sticky: true });
    } finally {
      clearingHistory = false;
    }
  }

  async function clearConfirmedHistory(scope) {
    await StorageDb.preflightClearAllStores(scope);
    scope.assertCurrent();
    let nativeUnreachable = false;
    if (scope.accountScopeId && typeof sendBackgroundNative === 'function') {
      let nativeFailure = null;
      try {
        const nativeResponse = await sendBackgroundNative({
          method: 'codex.history.clearPlugin',
          params: { scope: 'all' }
        }, { assertCurrent: scope.assertCurrent });
        if (!nativeResponse?.ok) {
          nativeFailure = classifyNativeClearFailure(nativeResponse);
        }
      } catch (error) {
        nativeFailure = classifyNativeClearFailure(error);
      }
      if (nativeFailure) {
        scope.assertCurrent();
        if (nativeFailure.kind === 'busy') {
          showPluginToast(tx(
            'A task is running in another tab or project — wait for it to finish (or cancel it) before clearing history.',
            '有任务正在其他标签页或项目中运行——请先等它结束（或取消）再清理历史。'
          ), { status: 'warning', sticky: true });
          return;
        }
        if (nativeFailure.kind !== 'unreachable') {
          const detail = nativeFailure.message || tx('The local host reported an error.', '本地主机返回了错误。');
          showPluginToast(tx(`Could not clear local history: ${detail}`, `清理本地历史失败：${detail}`), { status: 'warning', sticky: true });
          return;
        }
        nativeUnreachable = true;
      }
    } else {
      nativeUnreachable = true;
    }
    try {
      scope.assertCurrent();
      await StorageDb.clearAllStores(scope);
      scope.assertCurrent();
    } catch (error) {
      if (nativeUnreachable) throw error;
      showPluginToast(tx(
        'Agent history on this computer was cleared, but browser history cleanup could not be confirmed. Check the account and any active runs before retrying.',
        '本机代理历史已清理，但无法确认浏览器历史是否清理完成。请检查当前账号和正在运行的任务后再重试。'
      ), { status: 'warning', sticky: true });
      return;
    }
    deps.onHistoryCleared?.(scope.accountScopeId);
    const historyClearedAt = Date.now();
    historyView.invalidate();
    const cleanupErrors = [];
    try {
      // Project names live outside the history store. Failure here must not
      // leave deleted history in memory for a later autosave to replay.
      if (scope.accountScopeId) await resetProjectNameCache?.(scope);
    } catch (error) {
      cleanupErrors.push(error.message);
    }
    // Clear the compatibility mirror as well as the session list; otherwise
    // normalization can reconstruct old summary runs and the Native thread.
    scope.assertCurrent();
    const clearedState = normalizePanelState({
      ...getState(), session: null, sessions: [], runs: [], activeSessionId: '',
      task: '', focusFiles: [], selectionContext: null, chatQuotes: [], composerAttachments: []
    });
    const freshSession = clearedState.sessions[0];
    // The shared store rejects createdAt <= its clear marker. A new session
    // in the same millisecond needs the next tick, at most 1 ms ahead of now.
    freshSession.createdAt = freshSession.updatedAt = new Date(Math.max(Date.now(), historyClearedAt + 1)).toISOString();
    setState(clearedState);
    try {
      clearHistoryComposer?.();
      if (scope.accountScopeId && scope.projectId && await saveState({ requireDurable: true }) !== true) {
        throw new Error(tx('The blank session save was not confirmed.', '空白会话的保存结果尚未确认。'));
      }
    } catch (error) {
      cleanupErrors.push(error.message);
    }
    // The store has already been cleared, including when the fresh-session
    // save fails. Always remove old cards and draft inputs from the panel.
    scope.assertCurrent();
    applyStateToPanel();
    refreshStorageUsageSummary();
    void renderAuditHistoryPanel();
    if (!scope.accountScopeId) {
      showPluginToast(tx(
        'Only legacy sessions with no associated account were cleared. Account-scoped shared history could not be cleared because the account was unavailable. Saved attachment drafts, audit logs, other site records, recent project names and agent history on this computer were kept.',
        '仅清理了未关联账号的旧版会话。因无法确认账号，未能清理账号关联的共享历史。已保存的附件草稿、审计日志、其他本站记录、最近项目名称和本机代理历史均已保留。'
      ), { status: 'warning', sticky: true });
    } else if (nativeUnreachable) {
      showPluginToast(cleanupErrors.length
        ? tx(
          `Browser history was removed, but the agent history on this computer was not cleared and blank-session saving needs attention: ${cleanupErrors.join('; ')}`,
          `已清理浏览器中的历史，但本机上的代理历史未清理，且后续保存仍有问题：${cleanupErrors.join('；')}`
        )
        : tx(
          'Browser history cleared, but the agent history on this computer was not cleared because the local host was unreachable or out of date.',
          '浏览器中的历史已清理，但无法连接本地主机或本地主机版本较旧，本机上的代理历史未清理。'
        ), { status: 'warning', sticky: true });
    } else {
      showPluginToast(cleanupErrors.length
        ? tx(`Saved history was removed, but cleanup or blank-session saving needs attention: ${cleanupErrors.join('; ')}`, `已删除保存的历史，但清理或空白会话保存仍有问题：${cleanupErrors.join('；')}`)
        : tx('Local history cleared. Overleaf files are unchanged.', '本地历史已清理，Overleaf 文件保持不变。'));
    }
    getPanel()?.querySelector('[data-task]')?.focus();
  }

  // One toast per page load: aggressive compaction silently halves history
  // limits; the user deserves to know trimming is happening and where to act.
  let aggressiveCompactionNoticeShown = false;
  function notifyAggressiveCompactionOnce() {
    if (aggressiveCompactionNoticeShown) {
      return;
    }
    aggressiveCompactionNoticeShown = true;
    showPluginToast(tx(
      'Storage is tight: older history is being trimmed harder so saving keeps working. You can clear old history in Settings.',
      '存储空间紧张：正在更积极地精简较旧历史以保证保存成功。可在设置的「历史与存储」中清理。'
    ));
  }

  // --- Recovery-action handlers (v1.7.5) — injected into runTimelineView ---
  // Retry deliberately refills the composer instead of re-running directly:
  // the failed task usually needs a tweak before it is worth resending.
  function refillComposerForRetry(run, textOverride) {
    const input = getPanel()?.querySelector('[data-task]');
    if (input?.readOnly) return;
    const task = typeof textOverride === 'string' && textOverride.trim()
      ? textOverride
      : String(run?.task || '');
    if (!input || !task.trim()) {
      showPluginToast(tx('Nothing to refill: the original task text is unavailable.', '无法回填：原任务文本不可用。'), { status: 'warning' });
      return;
    }
    const draftQuotes = getState().chatQuotes;
    const differentQuotes = run && draftQuotes?.length && !ChatQuotes.sameList(draftQuotes, run.executionSnapshot?.chatQuotes);
    if ((input.value.trim() && input.value.trim() !== task.trim()) || differentQuotes) {
      showPluginToast(tx('Kept your draft. Clear the composer, then try again to refill this task.', '已保留你的草稿。清空输入框后再试一次，即可回填这条任务。'), { status: 'warning' });
      return;
    }
    if (prepareRetryReplacement?.(run || null, task) === false) return;
    input.value = task;
    getState().task = task;
    autosizeTaskTextarea();
    syncComposerSendAvailability();
    saveStateSoon(0);
    input.focus({ preventScroll: true });
    input.scrollIntoView?.({ block: 'nearest' });
    try {
      input.setSelectionRange(task.length, task.length);
    } catch (error) {
      // Non-text inputs throw; cursor placement is best-effort.
    }
    if (Array.isArray(run?.attachments) && run.attachments.length) {
      showPluginToast(tx('Task refilled. Attachments are not restored — re-add them via ＋.', '任务已回填。附件不会自动恢复，请在 ＋ 中重新添加。'));
    } else {
      showPluginToast(tx('Task refilled — edit and resend.', '任务已回填，修改后可直接重发。'));
    }
  }

  // jumpToPosition opens the file via the page-side editor bridge; 0..0 lands
  // at the top without selecting anything. An optional `from` places the cursor.
  async function openProjectFileForFailure(path, position = {}) {
    const target = String(path || '').trim();
    if (!target) {
      return;
    }
    const from = Number.isInteger(position?.from) && position.from >= 0 ? position.from : 0;
    try {
      return await callPageBridge('jumpToPosition', {
        path: target,
        from,
        to: from,
        runProjectId: getCurrentProjectId()
      });
    } catch (error) {
      showPluginToast(tx(`Could not open ${target}: ${error.message}`, `无法打开 ${target}：${error.message}`), { status: 'failed' });
    }
  }

  let undoFileSelectSequence = 0;

  // Per-file undo selection (v1.8.0 C3). A destructive-confirm variant with
  // one checkbox per written file, all checked by default. Resolves with the
  // selected paths, or null on cancel. Re-undoing an already-undone file is
  // safe: the page-side base-content check skips it, so the modal never has
  // to track which files a previous partial undo already restored.
  function showUndoFileSelection({ title, task, confirmLabel, cancelLabel, selectAllLabel, paths }) {
    const host = getPanel();
    if (!host || !Array.isArray(paths) || !paths.length) {
      return Promise.resolve(null);
    }
    return new Promise(resolve => {
      host.querySelector('[data-undo-file-select]')?.remove();
      // Closing returns focus to the control that opened the picker.
      const returnFocus = document.activeElement;
      const overlay = document.createElement('div');
      overlay.className = 'codex-plugin-confirm codex-undo-file-select';
      overlay.setAttribute('data-undo-file-select', '');
      // Announced like the generic confirmation: a modal dialog named by its
      // title and described by the task line.
      const dialogId = `codex-undo-file-select-${++undoFileSelectSequence}`;
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      const box = document.createElement('div');
      box.className = 'codex-plugin-confirm-card';
      const heading = document.createElement('div');
      heading.className = 'codex-plugin-confirm-title';
      heading.id = `${dialogId}-title`;
      heading.textContent = title;
      overlay.setAttribute('aria-labelledby', heading.id);
      const taskLine = document.createElement('div');
      taskLine.className = 'codex-plugin-confirm-body';
      taskLine.textContent = task || '';
      if (taskLine.textContent) {
        taskLine.id = `${dialogId}-body`;
        overlay.setAttribute('aria-describedby', taskLine.id);
      }
      const list = document.createElement('div');
      list.className = 'codex-undo-file-list';
      const boxes = [];
      const allToggle = document.createElement('label');
      const allInput = document.createElement('input');
      allInput.type = 'checkbox';
      allInput.checked = true;
      allToggle.append(allInput, document.createTextNode(` ${selectAllLabel}`));
      allToggle.className = 'codex-undo-file-item codex-undo-file-item--all';
      allInput.addEventListener('change', () => {
        for (const input of boxes) {
          input.checked = allInput.checked;
        }
      });
      list.append(allToggle);
      for (const path of paths) {
        const item = document.createElement('label');
        item.className = 'codex-undo-file-item';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = true;
        input.value = path;
        input.addEventListener('change', () => {
          allInput.checked = boxes.every(box => box.checked);
        });
        boxes.push(input);
        item.append(input, document.createTextNode(` ${path}`));
        list.append(item);
      }
      const actions = document.createElement('div');
      actions.className = 'codex-plugin-confirm-actions';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = cancelLabel;
      const confirm = document.createElement('button');
      confirm.type = 'button';
      confirm.className = 'codex-plugin-confirm-confirm';
      confirm.dataset.destructive = 'true';
      confirm.textContent = confirmLabel;
      let settled = false;
      // Keyboard like the generic confirmation (panelRenderer): Escape cancels,
      // and Tab / Shift+Tab cycle through the checkboxes and buttons.
      const onKeydown = event => {
        if (!overlay.isConnected) {
          document.removeEventListener?.('keydown', onKeydown, true);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          finish(null);
        } else if (event.key === 'Tab') {
          event.preventDefault();
          const order = [allInput, ...boxes, cancel, confirm].filter(control => !control.disabled);
          const index = order.indexOf(event.target);
          const next = index < 0
            ? (event.shiftKey ? order.length - 1 : 0)
            : (index + (event.shiftKey ? order.length - 1 : 1)) % order.length;
          order[next]?.focus();
        }
      };
      const finish = value => {
        if (settled) return;
        settled = true;
        document.removeEventListener?.('keydown', onKeydown, true);
        overlay.remove();
        returnFocus?.focus?.();
        resolve(value);
      };
      cancel.addEventListener('click', () => finish(null));
      confirm.addEventListener('click', () => {
        const selected = boxes.filter(input => input.checked).map(input => input.value);
        finish(selected.length ? selected : null);
      });
      actions.append(cancel, confirm);
      box.append(heading, taskLine, list, actions);
      overlay.append(box);
      host.append(overlay);
      document.addEventListener('keydown', onKeydown, true);
      cancel.focus();
    });
  }

  // Change history first-class entry (v1.8.0): callers jump straight to the
  // Settings history card, expanded and loaded.
  function openChangeHistory() {
    openCustomInstructionsSettings();
    // The workbench shows one page at a time; switch to the page holding the card.
    const card = getSettingsPanelInstance()?.revealGroup?.('history')
      || getSettingsPanelInstance()?.container?.querySelector('[data-history-card]');
    if (card) {
      if (!card.open) {
        card.open = true;
      }
      renderAuditHistoryPanel();
      card.scrollIntoView({ block: 'start' });
    }
  }

  function openStorageSettings() {
    openCustomInstructionsSettings();
    const card = getSettingsPanelInstance()?.revealGroup?.('storage')
      || getPanel()?.querySelector('[data-storage-card]');
    if (card) {
      card.open = true;
      card.scrollIntoView({ block: 'center' });
    }
  }
    return {
      showUndoFileSelection,
      openChangeHistory,
      renderAuditHistoryPanel,
      applyAuditHistoryFilter,
      refreshStorageUsageSummary,
      clearAllHistoryWithConfirm,
      isClearingHistory: () => clearingHistory,
      notifyAggressiveCompactionOnce,
      refillComposerForRetry,
      openProjectFileForFailure,
      openStorageSettings
    };
  }

  window.CodexOverleafPanelMaintenance = { create };
})();
