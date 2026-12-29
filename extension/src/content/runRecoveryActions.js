(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./runCompletionMeta'), require('../shared/writebackIntent'));
  else root.CodexOverleafModuleRegistry.define('RunRecoveryActions', ['RunCompletionMeta', 'WritebackIntent'], factory);
})(typeof window !== 'undefined' ? window : globalThis, function (RunCompletionMeta, WritebackIntent) {
  'use strict';

  // The one run this page most recently saw blocked by the project lock. Only
  // it can offer a live Force-release: a newer blocked run replaces it, a newly
  // started run clears it, and a card restored from storage or history never
  // has it.
  let liveBlockedRun = null;
  function markLiveBlockedRun(runId, lockOwnerToken) {
    // An older host cannot identify the lock. Keep Edit & resend only, and
    // supersede any previous card even when this block has no token.
    liveBlockedRun = typeof runId === 'string' && runId && typeof lockOwnerToken === 'string' && lockOwnerToken.trim()
      ? { runId, lockOwnerToken } : null;
  }
  function clearLiveBlockedRun() {
    liveBlockedRun = null;
  }

  // Toast status for a Force-release outcome: a failed request is an error, a
  // release that is not confirmed is a warning.
  function forceCancelOutcomeStatus(response) {
    if (response?.ok !== true) return 'failed';
    const result = response.result || response;
    if (result.lockReleased === true) return 'success';
    return result.cancelled === true ? 'info' : 'warning';
  }

  // The edits a Retry sync will actually send: older (v1) intents withhold
  // ambiguous repeated operations (writebackIntent.partitionRetry).
  function retrySyncEditCount(run) {
    const operations = run?.retryWriteback?.operations;
    if (!Array.isArray(operations)) return 0;
    const intent = WritebackIntent?.normalize?.(run.retryWriteback);
    if (!intent || typeof WritebackIntent.partitionRetry !== 'function') return operations.length;
    return WritebackIntent.partitionRetry(intent).operations.length;
  }

  function formatForceCancelOutcome(response, tx) {
    if (response?.ok !== true) return tx('Release failed — refresh the tab, then try again.', '释放失败，请刷新页面后重试。');
    const result = response.result || response;
    if (result.lockReleased === true) return tx('Force-released — you can retry the run.', '已释放，可以重试本轮任务。');
    if (result.cancelled === true) return tx('Cancellation requested. Wait for the task to stop before retrying.', '已请求取消，请等待任务停止后再重试。');
    if (result.cancelled === false) return tx('No active task matched the release request.', '没有发现与释放请求匹配的活动任务。');
    if (result.sent === true) return tx('Cancellation request sent; release is not yet confirmed.', '取消请求已发送，释放状态尚未确认。');
    return tx('Release is not yet confirmed. Check the current task before retrying.', '释放状态尚未确认，请检查当前任务后再重试。');
  }

  function create(deps = {}) {
    const { tx, failureNotice, refillComposerForRetry, openProjectFileForFailure, showNativeSetupGuidance,
      openStorageSettings, openProviderSettings, forceCancelStuckTaskForCurrentProject,
      retryWriteback, getCurrentRunView, getState } = deps;
    const document = deps.document || globalThis.document;
    const window = deps.window || globalThis.window;

  // Antigravity and custom-provider codes join only when resending the same
  // task is the documented next step (wait, shrink the message, or switch
  // model); sign-in, key, model ID and protocol fixes stay in Settings.
  const RETRYABLE_FAILURE_CODES = new Set([
    'native_request_failed', 'codex_timeout', 'codex_no_usable_result',
    'codex_output_limit', 'codex_context_limit', 'stale_source_changed', 'patch_anchor_not_found',
    'target_editor_not_ready', 'write_timeout', 'partial_write_needs_review',
    'write_operation_failed',
    'antigravity_rate_limited', 'antigravity_prompt_too_large', 'antigravity_runtime_error',
    'provider_rate_limited', 'provider_quota_exceeded', 'provider_connection_timeout',
    // The task never started; once the other task ends, sending it again is the fix.
    'codex_project_locked',
    // Nothing was sent and nothing was found; sending again reruns the check.
    'sensitive_scan_unavailable'
  ]);
  const NATIVE_SETUP_FAILURE_CODES = new Set([
    'native_bridge_unavailable', 'native_protocol_incompatible'
  ]);
  const OPEN_FILE_FAILURE_CODES = new Set([
    'target_file_not_active', 'target_file_open_failed', 'target_file_not_found'
  ]);
  const STORAGE_FAILURE_CODES = new Set([
    'storage_quota_exceeded', 'run_state_persist_failed'
  ]);
  // Sign-in, key, model ID and protocol fixes happen in Settings > Models & connections.
  const PROVIDER_SETTINGS_FAILURE_CODES = new Set([
    'antigravity_auth_required', 'provider_auth_rejected', 'provider_model_not_found',
    'provider_model_not_configured', 'provider_protocol_unverified', 'provider_protocol_incompatible',
    'provider_request_rejected', 'provider_not_found'
  ]);
  // A missing `codex` binary is fixed in the terminal, not the panel — the
  // action opens the README troubleshooting section (PATH / login checks).
  const CODEX_INSTALL_FAILURE_CODES = new Set(['codex_not_found']);
  const CODEX_CLI_TROUBLESHOOTING_URL = 'https://github.com/Ghqqqq/codex-overleaf-link#faq-and-troubleshooting';

  function buildRecoveryButton(failureCode, label, title) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'run-final-answer__recovery-action';
    button.dataset.recoveryFor = failureCode;
    button.textContent = label;
    if (title) {
      button.title = title;
    }
    return button;
  }

  function appendEditAndResend(report, run, actionKey) {
    const retry = buildRecoveryButton(actionKey,
      tx('Edit & resend', '编辑后重发'),
      tx('Put this run\u2019s task back into the composer so you can adjust and resend it.', '把本轮任务填回输入框，修改后可直接重发。'));
    retry.dataset.recoveryAction = 'edit-resend';
    retry.addEventListener('click', clickEvent => {
      clickEvent.stopPropagation();
      refillComposerForRetry(run || null);
    });
    report.append(retry);
  }

  // Retry sync writes the run's skipped edits; Check save confirms a pending
  // save without uploading again. Both use the run's own writeback recovery,
  // with the same availability rules as the Next text (runCompletionMeta).
  function appendWritebackAction(report, run) {
    if (typeof retryWriteback !== 'function' || !run?.id) return '';
    const retry = Boolean(RunCompletionMeta?.canRetrySync?.(run));
    if (!retry && !RunCompletionMeta?.canCheckSave?.(run)) return '';
    // The label counts only the edits the retry will send; when every saved
    // edit is withheld, the retry only records that and the label has no count.
    const count = retry ? retrySyncEditCount(run) : 0;
    const button = retry
      ? buildRecoveryButton('retry_sync', count
        ? tx(`Retry sync (${count} edit${count === 1 ? '' : 's'})`, `重试同步（${count} 处修改）`) : tx('Retry sync', '重试同步'),
        tx('Write the skipped edits to Overleaf again. Edits that were already written are not repeated.', '把跳过的修改重新写入 Overleaf，已写入的修改不会重复写入。'))
      : buildRecoveryButton('save_check', tx('Check save', '检查保存状态'),
        tx('Check whether Overleaf saved the written files. Nothing is uploaded again.', '检查 Overleaf 是否已保存写入的文件，不会重复上传。'));
    button.dataset.recoveryAction = retry ? 'retry-sync' : 'check-save';
    button.disabled = Boolean(getCurrentRunView?.());
    button.addEventListener('click', clickEvent => {
      clickEvent.stopPropagation();
      if (!getCurrentRunView?.()) void retryWriteback(run.id);
    });
    report.append(button);
    return button.dataset.recoveryAction;
  }

  // Offer recovery only for the newest run of the session, when it is the
  // run this page most recently saw blocked and no other run here is active.
  function canOfferForceRelease(run) {
    if (!run?.id || run.id !== liveBlockedRun?.runId || typeof forceCancelStuckTaskForCurrentProject !== 'function') return false;
    const runs = getState?.()?.runs;
    if (!Array.isArray(runs) || runs.at(-1)?.id !== run.id) return false;
    const active = getCurrentRunView?.();
    return !active || active.recordId === run.id;
  }

  function appendForceRelease(report, run, failureCode) {
    const blocked = liveBlockedRun;
    const isStillEligible = () => liveBlockedRun === blocked && canOfferForceRelease(run);
    const button = buildRecoveryButton(failureCode, tx('Force-release the stuck task', '强制释放卡住的任务'), tx(
      'Requests cancellation of the task that blocked this run, even if it is in another tab.',
      '请求取消阻止本轮运行的任务，即使该任务在其他标签页中。'
    ));
    button.dataset.recoveryAction = 'force-release';
    // A stale card hides the button. Focus on it (or already lost to <body>
    // after the disabled button's confirmation closed) moves to the card.
    const retire = () => {
      const active = document?.activeElement;
      button.hidden = true;
      if (active && active !== button && active !== document.body) return;
      if (!report.hasAttribute?.('tabindex')) report.setAttribute?.('tabindex', '-1');
      report.focus?.({ preventScroll: true });
    };
    // A timeline redraw during confirmation must follow the same decision
    // rather than offering a second release or leaving a stale button behind.
    const showPending = () => {
      button.disabled = true;
      button.textContent = tx('Releasing…', '正在释放…');
      blocked.pending.then(result => {
        if (result?.reason === 'not_confirmed') {
          button.disabled = false;
          button.textContent = tx('Force-release the stuck task', '强制释放卡住的任务');
          return;
        }
        if (result?.reason === 'stale') {
          if (liveBlockedRun === blocked && result.error) clearLiveBlockedRun();
          retire();
          return;
        }
        button.textContent = formatForceCancelOutcome(result, tx);
        button.disabled = result?.ok === true;
        // The lock this card observed is gone: a redraw must not offer it again.
        if (result?.ok === true && liveBlockedRun === blocked) clearLiveBlockedRun();
      }).catch(() => {
        button.disabled = false;
        button.textContent = tx('Release failed — refresh the tab, then try again.', '释放失败，请刷新页面后重试。');
      });
    };
    if (blocked.pending) showPending();
    button.addEventListener('click', event => {
      event.stopPropagation();
      if (!isStillEligible()) {
        retire();
        return;
      }
      if (blocked.pending) return;
      blocked.pending = forceCancelStuckTaskForCurrentProject({ lockOwnerToken: blocked.lockOwnerToken, isStillEligible })
        .finally(() => { blocked.pending = null; });
      showPending();
    });
    report.append(button);
  }

  function appendRecoveryActionForFailure(report, event, run) {
    const recovery = failureNotice?.prepareRecovery(report, { openFile: openProjectFileForFailure });
    const failure = recovery?.failure || event?.failure;
    const failureCode = failure?.code || '';
    report = recovery?.target || report;
    // Retry sync replays only the skipped edits. Resending the task would ask
    // Codex again and could repeat the written part, so it replaces Edit & resend.
    const writebackAction = appendWritebackAction(report, run);
    if (recovery?.handled) return;
    if (failureCode === 'codex_project_locked') {
      if (typeof refillComposerForRetry === 'function') appendEditAndResend(report, run, failureCode);
      if (canOfferForceRelease(run)) appendForceRelease(report, run, failureCode);
      return;
    }
    if (RETRYABLE_FAILURE_CODES.has(failureCode) && typeof refillComposerForRetry === 'function') {
      if (writebackAction !== 'retry-sync') appendEditAndResend(report, run, failureCode);
      return;
    }
    if (NATIVE_SETUP_FAILURE_CODES.has(failureCode) && typeof showNativeSetupGuidance === 'function') {
      const fix = buildRecoveryButton(failureCode,
        tx('Fix the native host', '修复 native host'),
        tx('Opens the install/update guidance with the copyable command.', '打开安装/更新指引（含可复制命令）。'));
      fix.addEventListener('click', clickEvent => {
        clickEvent.stopPropagation();
        showNativeSetupGuidance();
      });
      report.append(fix);
      return;
    }
    if (OPEN_FILE_FAILURE_CODES.has(failureCode) && failure?.file && typeof openProjectFileForFailure === 'function') {
      const open = buildRecoveryButton(failureCode,
        tx(`Open ${failure.file} in Overleaf`, `在 Overleaf 打开 ${failure.file}`), '');
      open.addEventListener('click', clickEvent => {
        clickEvent.stopPropagation();
        openProjectFileForFailure(failure.file);
      });
      report.append(open);
      return;
    }
    if (STORAGE_FAILURE_CODES.has(failureCode) && typeof openStorageSettings === 'function') {
      const clean = buildRecoveryButton(failureCode,
        tx('Open history & storage cleanup', '打开历史与存储清理'), '');
      clean.addEventListener('click', clickEvent => {
        clickEvent.stopPropagation();
        openStorageSettings();
      });
      report.append(clean);
      return;
    }
    if (PROVIDER_SETTINGS_FAILURE_CODES.has(failureCode) && typeof openProviderSettings === 'function') {
      const settings = buildRecoveryButton(failureCode, tx('Models & connections', '模型与连接'), '');
      settings.dataset.recoveryAction = 'provider-settings';
      settings.addEventListener('click', clickEvent => {
        clickEvent.stopPropagation();
        // The settings pane shows its own load errors.
        Promise.resolve(openProviderSettings()).catch(() => {});
      });
      report.append(settings);
      return;
    }
    if (CODEX_INSTALL_FAILURE_CODES.has(failureCode)) {
      const guide = buildRecoveryButton(failureCode,
        tx('Codex CLI troubleshooting guide', '查看 Codex CLI 排查指引'),
        tx('Opens the README section on fixing a missing `codex` command (PATH / login).', '打开 README 中「找不到 codex 命令」的排查说明（PATH／登录）。'));
      guide.addEventListener('click', clickEvent => {
        clickEvent.stopPropagation();
        window.open(CODEX_CLI_TROUBLESHOOTING_URL, '_blank', 'noopener');
      });
      report.append(guide);
      return;
    }
  }

    return { buildRecoveryButton, appendRecoveryActionForFailure, canOfferForceRelease };
  }
  return { create, formatForceCancelOutcome, forceCancelOutcomeStatus, markLiveBlockedRun, clearLiveBlockedRun, retrySyncEditCount,
    mergeRetryReport: (...args) => RunCompletionMeta.mergeRetryReport(...args) };
});
