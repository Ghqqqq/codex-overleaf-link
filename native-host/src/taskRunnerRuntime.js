'use strict';

const { buildCodexRuntimeEvent } = require('./codexRuntimeIdentity');

const { runOwnedNativeHelper } = require('./nativeHelperLifecycle');
const { stopCodexAppServer, throwIfAborted } = require('./codexSessionTiming');
const { spawn } = require('node:child_process');
const { normalizeSafeProjectPath } = require('../../extension/src/shared/projectFiles');
const { createHash, randomUUID } = require('node:crypto');
const ChatQuotes = require('../../extension/src/shared/chatQuotes');
const NativeRequestIdentity = require('../../extension/src/shared/nativeRequestIdentity');
const { buildOperationSummary, splitDeletePlan } = require('../../extension/src/shared/summary');
const {
  MIN_COMPATIBLE_EXTENSION_VERSION,
  REQUIRED_CAPABILITIES,
  SUPPORTED_NATIVE_PROTOCOL
} = require('../../extension/src/shared/compatibility');
const { runCodexSession } = require('./codexSessionRunner');
const WritingStyleRuntime = require('./writingStyleRuntime');
const { resolveCodexModels } = require('./codexModels');
const providerRuntime = require('./providerRuntime');
const {
  handleProviderRequest,
  isProviderMethod,
  providerErrorResponse,
  resolveProviderModels,
  resolveRunProviderForRun
} = providerRuntime;
const { isAntigravityThreadId } = require('./antigravityRuntime');
const { clearPluginCodexHistory } = require('./codexHome');
const { forkCodexThread } = require('./codexThreadFork');
const { readAssetChunk, releaseAsset } = require('./nativeAssetTransfer');
const { logDebug, truncateText } = require('./debugLog');
const { sanitizeProviderMessage } = require('./providerRedaction');
const { HOST_NAME } = require('./manifest');
const { getNativeRuntimePlatform, summarizeNativeEnvironment, refreshCodexRuntimeEnv } = require('./nativeEnvironment');
const { formatModelUpgradeError } = require('./codexModelRecovery');
const {
  NATIVE_REQUEST_QUOTAS,
  firstQuotaViolation,
  getRequestQuotaViolation,
  validateOperationListQuota,
  validateOperationPayloadQuota
} = require('./nativeTransportEnvelope');
const { version: PACKAGE_VERSION } = require('../../package.json');

const processStopBarrier = require('./processStopBarrier');
const runLifecycle = require('./nativeRunLifecycle');
const activeProjectLocks = new Map();
const activeRunControllers = new Map();
const activeRunEntries = new Map();
// Parallel index of active runs by projectKey so codex.cancel can find a
// controller even when the original request id is unknown (e.g. after the
// Overleaf tab was reloaded — the requestId lived in content-side JS state
// and is gone, but the native-host-side controller is still running).
const activeRunByProject = new Map();
const CODEX_RUN_PASSTHROUGH_ERROR_CODES = new Set(['thread_resume_failed', 'codex_no_usable_result', 'codex_context_limit', 'codex_timeout', 'codex_process_stop_unconfirmed', 'selected_context_unresolved', 'codex_local_skill_unavailable', 'document_identity_mismatch', 'project_path_unrepresentable', 'provider_model_not_found', 'provider_model_not_configured', 'antigravity_not_found', 'antigravity_auth_required', 'antigravity_rate_limited', 'antigravity_mode_unavailable', 'antigravity_unsupported_operation']);

async function handleRequest(request, env = process.env, emit = () => {}) {
  if (!request || typeof request !== 'object') {
    return errorResponse(undefined, 'invalid_request', 'Request must be an object');
  }

  const quotaError = getRequestQuotaViolation(request);
  if (quotaError) {
    return quotaErrorResponse(request.id, quotaError);
  }

  // Refuse invalid quotes before CLI discovery or the project stop-barrier check.
  if (request.method === 'codex.run' && request.params?.chatQuotes !== undefined) {
    const params = request.params;
    const validated = ChatQuotes.validateList(params.chatQuotes);
    if (!validated.ok) {
      return errorResponse(request.id, validated.code, validated.message);
    }
    if (validated.quotes.length
      && (params.operation === 'compact' || isSkillInstallerRun(params) || params.writingStyleBuild != null)) {
      return chatQuotesUnsupportedResponse(request.id);
    }
    request = { ...request, params: { ...params, chatQuotes: validated.quotes } };
  }

  if (['bridge.ping', 'codex.run', 'codex.models', 'codex.thread.fork'].includes(request.method)) {
    env = refreshCodexRuntimeEnv(env);
  }

  if (request.method === 'bridge.ping') {
    return okResponse(request.id, {
      host: HOST_NAME,
      platform: getNativeRuntimePlatform({ env }),
      protocolVersion: 2,
      supportedProtocol: { ...SUPPORTED_NATIVE_PROTOCOL },
      capabilities: {
        ...Object.fromEntries(REQUIRED_CAPABILITIES.map(capability => [capability, true])),
        ownerBoundForceRelease: true,
        literalProjectPaths: true,
        threadCompact: true,
        antigravityRuntime: true,
        chatQuotes: true
      },
      minExtensionVersion: MIN_COMPATIBLE_EXTENSION_VERSION,
      version: PACKAGE_VERSION,
      environment: summarizeNativeEnvironment(env)
    });
  }

  if (['codex.run', 'mirror.sync', 'mirror.patchFiles', 'mirror.confirmWriteback'].includes(request.method)
    && processStopBarrier.isBlocked(resolveProjectKey(request.params || {}), env.CODEX_OVERLEAF_MIRROR_ROOT)) {
    return errorResponse(request.id, 'codex_process_stop_unconfirmed',
      'The previous Codex process has not exited. This project remains isolated until exit is confirmed.');
  }

  if (request.method === 'mirror.sync') {
    return handleMirrorSync(request, env);
  }

  if (request.method === 'mirror.patchFiles') {
    return handleMirrorPatchFiles(request, env);
  }

  if (request.method === 'mirror.confirmWriteback') {
    return handleMirrorConfirmWriteback(request, env);
  }

  if (request.method === 'mirror.status') {
    return handleMirrorStatus(request, env);
  }

  if (request.method === 'mirror.invalidate') {
    return handleMirrorInvalidate(request, env);
  }

  if (request.method === 'mirror.scanSensitive') {
    return handleMirrorScanSensitive(request, env);
  }

  if (isProviderMethod(request.method)) {
    return handleProviderRequest(request, env, emit);
  }

  if (request.method === 'codex.models') {
    try {
      return okResponse(request.id, await resolveProviderModels(
        request.params || {},
        env,
        resolveCodexModels
      ));
    } catch (error) {
      return providerErrorResponse(request.id, error);
    }
  }

  if (request.method === 'codex.run') {
    return handleCodexRun(request, env, emit);
  }

  if (request.method === 'codex.steer') {
    return handleCodexSteer(request);
  }

  if (request.method === 'codex.cancel') {
    return handleCodexCancel(request, env);
  }

  if (request.method === 'codex.history.clearPlugin') {
    return handleCodexHistoryClear(request, env);
  }

  if (request.method === 'codex.thread.fork') {
    const forkParams = request.params || {};
    if (forkParams.providerSelection?.providerId === 'antigravity'
      || forkParams.providerId === 'antigravity'
      || isAntigravityThreadId(forkParams.threadId)) {
      return errorResponse(request.id, 'antigravity_unsupported_operation', 'Conversation forking is not supported for Antigravity sessions.');
    }
    try {
      return okResponse(request.id, await forkCodexThread(forkParams, env));
    } catch (error) {
      return errorResponse(request.id, error.code || 'codex_thread_fork_failed', error.message);
    }
  }

  if (request.method === 'asset.readChunk') {
    try {
      return okResponse(request.id, readAssetChunk(request.params || {}));
    } catch (error) {
      return errorResponse(request.id, error.code || 'asset_chunk_read_failed', error.message);
    }
  }

  if (request.method === 'asset.release') {
    return okResponse(request.id, releaseAsset(request.params || {}));
  }

  if (request.method === 'writing-style.get' || request.method === 'writing-style.set') {
    try {
      const params = request.params || {};
      const result = request.method === 'writing-style.get'
        ? await WritingStyleRuntime.get(params, env, id => activeRunEntries.has(id))
        : await WritingStyleRuntime.set(params, env);
      return okResponse(request.id, result);
    } catch (error) {
      return errorResponse(request.id, error.code || 'writing_style_failed', error.message);
    }
  }

  if (request.method === 'skills.list') {
    return handleSkillsList(request, env);
  }

  if (request.method === 'skills.install') {
    return handleSkillsInstall(request, env);
  }

  if (request.method === 'skills.remove') {
    return handleSkillsRemove(request, env);
  }

  if (request.method === 'task.run') {
    return handleTaskRun(request, env, emit);
  }

  if (request.method === 'task.confirm') {
    return errorResponse(request.id, 'suggest_mode_removed', 'Suggest mode has been removed. Reload the extension and choose Ask or Auto.');
  }

  return errorResponse(request.id, 'method_not_found', `Unknown method: ${request.method}`);
}

function quotaErrorResponse(id, violation) {
  return errorResponse(
    id,
    'native_request_quota_exceeded',
    `Native request quota exceeded: ${violation.reason} (${violation.actual}/${violation.limit}).`,
    {
      field: violation.field,
      limit: violation.limit,
      actual: violation.actual
    }
  );
}

async function handleCodexRun(request, env, emit) {
  const identity = NativeRequestIdentity.validate(request.id);
  if (!identity.ok) return errorResponse(request.id, identity.error.code, identity.error.message, identity.error.details);
  let params = request.params || {};
  if (params.operation === 'compact') {
    if (typeof params.threadId !== 'string' || !params.threadId.trim() || params.threadId.length > 160
      || typeof params.projectId !== 'string' || !params.projectId.trim()) {
      return errorResponse(request.id, 'codex_compact_thread_required', 'Compaction requires an existing project conversation.');
    }
    params = { ...params, threadId: params.threadId.trim(), mode: 'ask', writingStyleBuild: undefined };
  }
  if (params.writingStyleBuild != null) {
    if (typeof params.writingStyleBuild !== 'object' || Array.isArray(params.writingStyleBuild)) {
      return errorResponse(request.id, 'writing_style_invalid_build', 'Writing style build settings must be an object.');
    }
    params = {
      ...params,
      mode: 'ask',
      useExistingMirror: false,
      fileOverlays: [],
      writingStyle: null,
      writingStyleBuild: { ...params.writingStyleBuild, requestId: String(request.id) }
    };
  }
  const antigravitySelected = params.providerSelection?.providerId === 'antigravity';
  const unconfirmedAntigravityActive = !params.providerSelection?.providerId
    && typeof providerRuntime.isAntigravityActive === 'function'
    && providerRuntime.isAntigravityActive(env);
  if (antigravitySelected || (params.operation === 'compact' && isAntigravityThreadId(params.threadId))) {
    if (params.operation === 'compact') {
      return errorResponse(request.id, 'antigravity_unsupported_operation', 'Context compaction is not supported for Antigravity sessions.');
    }
    if (isSkillInstallerRun(params)) {
      return errorResponse(request.id, 'antigravity_unsupported_operation', 'Skill installation requires Codex CLI and is not supported with Antigravity.');
    }
  } else if (!unconfirmedAntigravityActive) {
    if (isCodexMissing(env)) {
      return errorResponse(
        request.id,
        'codex_not_found',
        'Codex CLI was not found. Install Codex or make sure the `codex` command is available in your login shell.'
      );
    }
    const codexRuntimeEvent = buildCodexRuntimeEvent(env);
    if (codexRuntimeEvent && typeof emit === 'function') {
      emit(codexRuntimeEvent);
    }
  }

  const projectKey = resolveProjectKey(params);
  const lockToken = acquireProjectLock(projectKey);
  if (!lockToken) {
    // Keep the live recovery token out of the error saved in run history.
    return {
      ...errorResponse(request.id, 'project_locked', `Project ${projectKey} is currently in use by codex.run`),
      lockOwnerToken: activeProjectLocks.get(projectKey)
    };
  }
  const abortController = new AbortController();
  const lifetime = runLifecycle.register({ controller: abortController, projectKey, rootDir: env.CODEX_OVERLEAF_MIRROR_ROOT });
  const activeEntry = {
    id: request.id,
    projectKey,
    providerId: antigravitySelected ? 'antigravity' : '',
    controller: abortController,
    control: null
  };
  activeRunControllers.set(request.id, abortController);
  activeRunEntries.set(request.id, activeEntry);
  activeRunByProject.set(projectKey, activeEntry);
  let providerResolution;
  try {
    try {
      providerResolution = await resolveRunProviderForRun(params, env, {
        signal: abortController.signal,
        emit
      });
      activeEntry.providerId = providerResolution.providerSelection?.providerId || activeEntry.providerId;
      params = {
        ...params,
        model: providerResolution.modelId,
        reasoningEffort: providerResolution.reasoningEffort,
        providerSelection: providerResolution.providerSelection
      };
    } catch (error) {
      return providerErrorResponse(request.id, error);
    }

    abortController.signal.throwIfAborted();
    // Compaction only updates the captured thread; it neither refreshes the
    // project mirror nor accepts document overlays as part of this request.
    if (params.operation !== 'compact' && params.useExistingMirror) {
      const { getMirrorStatus, applyFileOverlays } = require('./mirrorWorkspace');
      const rootDir = env.CODEX_OVERLEAF_MIRROR_ROOT;
      const status = getMirrorStatus(projectKey, { rootDir });
      const maxFreshness = params.expectedMirrorFreshness || 15000;
      const mirrorMissingOrStale = !status.exists || !Number.isFinite(status.ageMs) || status.ageMs > maxFreshness;

      if (isOtWarmMirrorReuseRequest(params)) {
        const otWarmMirrorReuse = validateOtFocusedWarmMirrorReuse(params, status);
        if (!otWarmMirrorReuse.ok) {
          return errorResponse(
            request.id,
            'mirror_stale',
            otWarmMirrorReuse.message || `Mirror is ${status.ageMs}ms old (max ${maxFreshness}ms)`
          );
        }
      } else if (mirrorMissingOrStale) {
        return errorResponse(
          request.id,
          'mirror_stale',
          `Mirror is ${status.ageMs}ms old (max ${maxFreshness}ms)`
        );
      }

      // OT overlays prove that the current page agrees with the trusted OT
      // baseline; they must not rewrite it or supply a replacement hash.
      if (!isOtWarmMirrorReuseRequest(params) && Array.isArray(params.fileOverlays) && params.fileOverlays.length) {
        await applyFileOverlays({ projectId: projectKey, evidenceProjectId: params.projectId, overlays: params.fileOverlays, rootDir });
      }
    } else if (params.operation !== 'compact' && !params.writingStyleBuild && !isSnapshotlessSkillInstallerRun(params) && !hasRunnableProjectSnapshotEvidence(params)) {
      return errorResponse(
        request.id,
        'codex_run_requires_snapshot_evidence',
        'codex.run requires an explicit full project snapshot or a focused partial snapshot'
      );
    }

    const result = await runCodexSession({
      params: params.useExistingMirror ? { ...params, skipMirrorSync: true } : params,
      env,
      emit,
      rootDir: env.CODEX_OVERLEAF_MIRROR_ROOT,
      providerLaunch: providerResolution.providerLaunch,
      onStopUnconfirmed: error => processStopBarrier.record(projectKey, env.CODEX_OVERLEAF_MIRROR_ROOT, error),
      onProcessStarted: lifetime.trackProcess,
      onControlReady: control => {
        activeEntry.control = control;
      },
      signal: abortController.signal
    });
    const syncChanges = Array.isArray(result.syncChanges) ? result.syncChanges : [];
    return okResponse(request.id, {
      ...result,
      syncChanges
    });
  } catch (error) {
    if (isCancellationError(error)) {
      logDebug('codex.run.cancelled', {
        code: error.code,
        message: error.message
      });
      return errorResponse(request.id, 'codex_cancelled', 'Codex run was cancelled by the user');
    }
    const modelUpgradeError = formatModelUpgradeError(error, env, {
      model: params.model, locale: params.locale
    });
    if (modelUpgradeError) {
      logDebug('codex.run.model_version_rejected', modelUpgradeError.details);
      return errorResponse(request.id, modelUpgradeError.code, modelUpgradeError.message, modelUpgradeError.details);
    }
    if (shouldPassthroughCodexRunError(error)) {
      const safeMessage = sanitizeProviderMessage(error.message || 'Codex run failed.', [], 12000);
      logDebug('codex.run.passthrough_failed', {
        code: error.code,
        message: safeMessage,
        stack: error.stack ? sanitizeProviderMessage(error.stack, [], 12000) : undefined
      });
      const details = error.code === 'project_path_unrepresentable' && typeof error.path === 'string' && error.path
        ? { path: error.path } : {};
      return errorResponse(request.id, error.code, truncateText(safeMessage, 12000), details);
    }
    const safeMessage = sanitizeProviderMessage(error.message || 'Codex run failed.', [], 12000);
    logDebug('codex.run.failed', {
      code: error.code,
      message: safeMessage,
      stack: error.stack ? sanitizeProviderMessage(error.stack, [], 12000) : undefined
    });
    return errorResponse(request.id, 'codex_run_failed', truncateText(safeMessage, 12000));
  } finally {
    if (activeRunControllers.get(request.id) === abortController) {
      activeRunControllers.delete(request.id);
    }
    if (activeRunEntries.get(request.id) === activeEntry) {
      activeRunEntries.delete(request.id);
    }
    if (activeRunByProject.get(projectKey)?.controller === abortController) {
      activeRunByProject.delete(projectKey);
    }
    releaseProjectLock(projectKey, lockToken);
    lifetime.complete();
  }
}

async function handleCodexSteer(request) {
  const params = request.params || {};
  if (Object.hasOwn(params, 'chatQuotes')) {
    return chatQuotesUnsupportedResponse(request.id);
  }
  const entry = findActiveRunEntry(params);
  if (params.providerSelection?.providerId === 'antigravity'
    || isAntigravityThreadId(params.threadId)
    || entry?.providerId === 'antigravity'
    || entry?.control?.providerId === 'antigravity'
    || isAntigravityThreadId(entry?.control?.threadId)) {
    return errorResponse(request.id, 'antigravity_unsupported_operation', 'In-turn steering is not supported for Antigravity runs.');
  }
  if (!entry?.control) {
    return errorResponse(request.id, 'codex_turn_not_ready', 'The active Codex turn is not ready for guidance.');
  }
  if (entry.control.operation === 'compact') {
    return errorResponse(request.id, 'codex_compact_not_steerable', 'Wait for context compaction to finish before sending a message.');
  }
  const expectedThreadId = String(params.threadId || '');
  const expectedTurnId = String(params.expectedTurnId || params.turnId || '');
  if ((expectedThreadId && expectedThreadId !== entry.control.threadId)
    || (expectedTurnId && expectedTurnId !== entry.control.turnId)) {
    return errorResponse(request.id, 'codex_turn_mismatch', 'The active Codex turn changed before the guidance was delivered.');
  }
  const inputText = String(
    params.text
      || (Array.isArray(params.input)
        ? params.input.filter(item => item?.type === 'text').map(item => item.text || '').join('\n')
        : '')
  ).trim();
  if (!inputText) {
    return errorResponse(request.id, 'codex_steer_empty', 'Guidance input is empty.');
  }
  if (inputText.length > 12000) {
    return errorResponse(request.id, 'codex_steer_too_large', 'Guidance input exceeds the 12000 character limit.');
  }
  try {
    await entry.control.steer({
      input: [{ type: 'text', text: inputText }],
      clientUserMessageId: String(params.clientUserMessageId || '').slice(0, 160) || undefined
    });
    return okResponse(request.id, {
      accepted: true,
      requestId: entry.id,
      threadId: entry.control.threadId,
      turnId: entry.control.turnId
    });
  } catch (error) {
    if (error?.code === 'antigravity_unsupported_operation') {
      return errorResponse(request.id, error.code, truncateText(error.message, 4000));
    }
    return errorResponse(request.id, 'codex_steer_failed', truncateText(error.message, 4000));
  }
}

function findActiveRunEntry(params = {}) {
  const targetId = params.requestId ?? params.id;
  if (activeRunEntries.has(targetId)) {
    return activeRunEntries.get(targetId);
  }
  const projectKey = String(params.projectKey || '');
  return projectKey ? activeRunByProject.get(projectKey) : null;
}

// Ordinary Stop targets a request ID, with the legacy ID-less project fallback.
// Force-release is bound to the exact lock observed by a blocked codex.run.
function handleCodexCancel(request, env = process.env) {
  const params = request.params || {};
  const targetId = params.requestId ?? params.id;
  const projectKey = typeof params.projectKey === 'string' ? params.projectKey : '';
  const force = params.force === true;

  // Check before either abort path or orphan-lock removal. Request IDs can
  // be reused, so a forced abort always uses the controller for this project.
  if (force && (typeof params.lockOwnerToken !== 'string' || !params.lockOwnerToken.trim())) {
    // Legacy callers expect a cancellation receipt. A request without an
    // observed owner is always a no-op, even if its request ID is active.
    return okResponse(request.id, { cancelled: false, reason: 'codex_project_lock_owner_unavailable' });
  }
  if (force && (!projectKey || activeProjectLocks.get(projectKey) !== params.lockOwnerToken
    || (targetId != null && activeRunByProject.get(projectKey)?.id !== targetId))) {
    return errorResponse(request.id, 'codex_project_lock_owner_changed',
      'The original project lock could not be matched. Nothing was stopped.');
  }

  if (!force && activeRunControllers.has(targetId)) {
    activeRunControllers.get(targetId).abort(createCancellationError());
    return okResponse(request.id, {
      cancelled: true,
      requestId: targetId
    });
  }

  if (targetId != null && !force) {
    return okResponse(request.id, {
      cancelled: false,
      reason: 'request_not_active'
    });
  }

  if (projectKey) {
    const entry = activeRunByProject.get(projectKey);
    if (entry?.controller) {
      entry.controller.abort(createCancellationError());
      return okResponse(request.id, {
        cancelled: true,
        projectKey,
        requestId: entry.id
      });
    }
    if (processStopBarrier.isBlocked(projectKey, env.CODEX_OVERLEAF_MIRROR_ROOT)) {
      return errorResponse(request.id, 'codex_process_stop_unconfirmed',
        'Cancellation was requested, but process exit is not yet confirmed.');
    }
    if (force && activeProjectLocks.has(projectKey)) {
      activeProjectLocks.delete(projectKey);
      activeRunByProject.delete(projectKey);
      logDebug('codex.cancel.force_released_zombie_lock', { projectKey });
      return okResponse(request.id, {
        cancelled: false,
        lockReleased: true,
        projectKey,
        reason: 'No active controller; force-released the project lock entry'
      });
    }
  }

  return okResponse(request.id, {
    cancelled: false,
    reason: 'No active Codex run matched the cancellation request'
  });
}

function hasActiveNativeRun() {
  return activeRunControllers.size > 0 || activeRunEntries.size > 0 || activeRunByProject.size > 0;
}

function handleCodexHistoryClear(request, env) {
  const params = request.params || {};
  if (params.scope === 'all' && !String(params.threadId || '').trim() && hasActiveNativeRun()) {
    return errorResponse(
      request.id,
      'history_clear_busy',
      'Cannot clear local history while a task is running.'
    );
  }
  try {
    return okResponse(request.id, clearPluginCodexHistory(params, env));
  } catch (error) {
    return errorResponse(request.id, 'codex_history_clear_failed', error.message);
  }
}

async function handleSkillsList(request, env) {
  try {
    if (request.params?.scope === 'codex-local') return okResponse(request.id,
      await require('./codexLocalSkills').listCodexLocalSkills({ env }));
    const { CODEX_OVERLEAF_SKILL_SCOPE, listCodexOverleafSkills, listProjectSkills } = require('./localSkills');
    if (request.params?.scope === CODEX_OVERLEAF_SKILL_SCOPE) {
      // Install/restore official skills before listing so newly shipped ones
      // (e.g. parallel-subagents) appear in the Skills UI right after a
      // runtime update instead of only after the next codex run (v1.6.1).
      try {
        require('./codexHome').ensureDefaultCodexOverleafSkills({ env });
      } catch (_error) { /* listing still proceeds */ }
      return okResponse(request.id, listCodexOverleafSkills({ env }));
    }
    return okResponse(request.id, listProjectSkills({
      projectId: request.params?.projectId,
      rootDir: env.CODEX_OVERLEAF_MIRROR_ROOT
    }));
  } catch (error) {
    return errorResponse(request.id, 'skills_list_failed', error.message);
  }
}
function handleSkillsInstall(request, env) {
  try {
    if (request.params?.scope === 'codex-local') throw new Error('Local Codex skills are managed by Codex.');
    const { CODEX_OVERLEAF_SKILL_SCOPE, installCodexOverleafSkill, installProjectSkill } = require('./localSkills');
    if (request.params?.scope === CODEX_OVERLEAF_SKILL_SCOPE) {
      return okResponse(request.id, installCodexOverleafSkill({
        skillId: request.params?.skillId || request.params?.id,
        content: request.params?.content,
        env
      }));
    }
    return okResponse(request.id, installProjectSkill({
      projectId: request.params?.projectId,
      skillId: request.params?.skillId || request.params?.id,
      content: request.params?.content,
      rootDir: env.CODEX_OVERLEAF_MIRROR_ROOT
    }));
  } catch (error) {
    return errorResponse(request.id, 'skills_install_failed', error.message);
  }
}
function handleSkillsRemove(request, env) {
  try {
    if (request.params?.scope === 'codex-local') throw new Error('Local Codex skills are managed by Codex.');
    const { CODEX_OVERLEAF_SKILL_SCOPE, removeCodexOverleafSkill, removeProjectSkill } = require('./localSkills');
    if (request.params?.scope === CODEX_OVERLEAF_SKILL_SCOPE) {
      return okResponse(request.id, removeCodexOverleafSkill({
        skillId: request.params?.skillId || request.params?.id,
        env
      }));
    }
    return okResponse(request.id, removeProjectSkill({
      projectId: request.params?.projectId,
      skillId: request.params?.skillId || request.params?.id,
      rootDir: env.CODEX_OVERLEAF_MIRROR_ROOT
    }));
  } catch (error) {
    return errorResponse(request.id, 'skills_remove_failed', error.message);
  }
}

function hasRunnableProjectSnapshotEvidence(params = {}) {
  if (params.project?.capabilities?.fullProjectSnapshot === true) {
    return true;
  }
  if (params.project?.capabilities?.fullProjectSnapshot !== false) {
    return false;
  }
  if (params.restrictToFocusFiles !== true) {
    return false;
  }
  const normalizedFocusFiles = normalizeSnapshotEvidencePaths(params.focusFiles, params.focusFilesAreLiteral === true);
  if (!normalizedFocusFiles.length || !Array.isArray(params.project?.files)) {
    return false;
  }
  const evidenceFiles = new Map();
  for (const file of params.project.files) {
    const filePath = normalizeSafeProjectPath(file?.path);
    if (!filePath || !isUsableSnapshotEvidenceContent(file?.content)) {
      continue;
    }
    evidenceFiles.set(filePath, file);
  }
  return normalizedFocusFiles.every(filePath => evidenceFiles.has(filePath));
}

function isSnapshotlessSkillInstallerRun(params = {}) {
  return params.skipMirrorSync === true && isSkillInstallerRun(params);
}

function isSkillInstallerRun(params) {
  return String(params.skillInvocation?.id || '').trim() === 'skill-installer'
    && (!params.skillInvocation?.scope || params.skillInvocation.scope === 'builtin');
}

function validateOtFocusedWarmMirrorReuse(params = {}, status = {}) {
  if (!isOtWarmMirrorReuseRequest(params)) {
    return { ok: false };
  }
  if (status?.exists !== true) {
    return {
      ok: false,
      message: 'OT warm mirror reuse requires an existing trusted mirror'
    };
  }
  if (params.restrictToFocusFiles !== true) {
    return {
      ok: false,
      message: 'OT warm mirror reuse requires restrictToFocusFiles=true'
    };
  }
  const normalizedFocusFiles = normalizeSnapshotEvidencePaths(params.focusFiles, params.focusFilesAreLiteral === true);
  if (!normalizedFocusFiles.length) {
    return {
      ok: false,
      message: 'OT warm mirror reuse requires focused files'
    };
  }

  const freshFiles = new Map();
  for (const file of Array.isArray(status.otFreshFiles) ? status.otFreshFiles : []) {
    if (file?.state !== 'fresh') {
      continue;
    }
    const filePath = normalizeSafeProjectPath(file.path);
    if (filePath) {
      freshFiles.set(filePath, file);
    }
  }
  const missingFiles = normalizedFocusFiles.filter(filePath => !freshFiles.has(filePath));
  if (missingFiles.length) {
    return {
      ok: false,
      message: `OT warm mirror focused files are not OT-fresh: ${missingFiles.join(', ')}`
    };
  }

  if (Array.isArray(params.fileOverlays) && params.fileOverlays.length) {
    const overlays = new Set();
    for (const overlay of params.fileOverlays) {
      const filePath = normalizeSafeProjectPath(overlay?.path);
      if (!normalizedFocusFiles.includes(filePath) || overlays.has(filePath)
        || typeof overlay?.content !== 'string' || !/^[a-f0-9]{64}$/i.test(freshFiles.get(filePath)?.sha256 || '')
        || createHash('sha256').update(overlay.content).digest('hex') !== freshFiles.get(filePath).sha256.toLowerCase()) {
        return { ok: false, message: 'OT warm mirror overlay does not match the current focused OT baseline' };
      }
      overlays.add(filePath);
    }
    if (normalizedFocusFiles.some(filePath => !overlays.has(filePath))) {
      return { ok: false, message: 'OT warm mirror overlays do not cover all focused files' };
    }
  }

  return { ok: true };
}

function isOtWarmMirrorReuseRequest(params = {}) {
  return params.otWarmStart === true || params.warmStartStrategy === 'ot-warm-mirror';
}

function isUsableSnapshotEvidenceContent(content) {
  if (typeof content !== 'string') {
    return false;
  }
  const text = content.trim();
  return Boolean(text) && !/^(loading|loading\.{3}|loading…)$/i.test(text);
}

function normalizeSnapshotEvidencePaths(value, literal = false) {
  const seen = new Set();
  const paths = [];
  for (const item of Array.isArray(value) ? value : []) {
    const filePath = literal ? normalizeSafeProjectPath(item) : normalizeSnapshotEvidencePath(item);
    if (!filePath || seen.has(filePath)) {
      continue;
    }
    seen.add(filePath);
    paths.push(filePath);
  }
  return paths;
}

function normalizeSnapshotEvidencePath(value) {
  return String(value || '')
    .replace(/^@file:/i, '')
    .replace(/\\/g, '/')
    .trim()
    .replace(/^\/+/, '');
}

function createCancellationError() {
  const error = new Error('Codex run was cancelled by the user');
  error.code = 'codex_cancelled';
  return error;
}

function isCancellationError(error = {}) {
  if (['codex_turn_failed', 'codex_turn_status_invalid', 'codex_context_limit'].includes(error.code)) return false;
  return error.code === 'codex_cancelled'
    || error.name === 'AbortError'
    || /cancelled by the user|was cancelled/i.test(error.message || '');
}

function shouldPassthroughCodexRunError(error = {}) {
  return CODEX_RUN_PASSTHROUGH_ERROR_CODES.has(error.code) || String(error.code || '').startsWith('codex_compact_')
    || String(error.code || '').startsWith('antigravity_');
}

function isCodexMissing(env = process.env) {
  return (
    env.CODEX_OVERLEAF_ENV_READY === '1' ||
    Object.prototype.hasOwnProperty.call(env, 'CODEX_OVERLEAF_CODEX_PATH')
  ) && !env.CODEX_OVERLEAF_CODEX_PATH;
}

async function handleMirrorSync(request, env) {
  const { syncOverleafToMirror } = require('./mirrorWorkspace');
  const params = request.params || {};
  const projectId = params.projectId || 'unknown';
  const projectKey = resolveProjectKey(params);
  const rootDir = env.CODEX_OVERLEAF_MIRROR_ROOT;

  const lockToken = acquireProjectLock(projectKey);
  if (!lockToken) {
    return errorResponse(request.id, 'project_locked', `Project ${projectKey} is currently in use by codex.run`);
  }
  if (params.project?.capabilities?.fullProjectSnapshot !== true) {
    releaseProjectLock(projectKey, lockToken);
    return errorResponse(
      request.id,
      'mirror_sync_requires_full_project',
      'mirror.sync requires an explicit full project snapshot'
    );
  }

  try {
    const result = await syncOverleafToMirror({
      projectId,
      evidenceProjectId: params.projectId,
      project: params.project || { files: [] },
      rootDir
    });
    return okResponse(request.id, {
      fileCount: result.fileCount,
      writtenCount: result.writtenCount || 0,
      projectKey: result.projectKey
    });
  } catch (error) {
    if (error?.code === 'project_path_unrepresentable') {
      return errorResponse(request.id, error.code, error.message, typeof error.path === 'string' && error.path ? { path: error.path } : {});
    }
    return errorResponse(request.id, 'mirror_sync_failed', error.message);
  } finally {
    releaseProjectLock(projectKey, lockToken);
  }
}

async function handleMirrorPatchFiles(request, env) {
  const { patchMirrorFiles } = require('./mirrorWorkspace');
  const params = request.params || {};
  const projectId = params.projectId || 'unknown';
  const projectKey = resolveProjectKey(params);
  const rootDir = env.CODEX_OVERLEAF_MIRROR_ROOT;

  const lockToken = acquireProjectLock(projectKey);
  if (!lockToken) {
    return errorResponse(request.id, 'project_locked', `Project ${projectKey} is currently in use by codex.run`);
  }

  try {
    const result = await patchMirrorFiles({
      projectId,
      files: params.files,
      rootDir,
      source: params.source || 'ot'
    });
    return okResponse(request.id, result);
  } catch (error) {
    return errorResponse(request.id, error.code === 'document_identity_mismatch' ? error.code : 'mirror_patch_files_failed', error.message);
  } finally {
    releaseProjectLock(projectKey, lockToken);
  }
}

async function handleMirrorConfirmWriteback(request, env) {
  const { confirmWritebackFiles } = require('./mirrorWorkspace');
  const params = request.params || {};
  const projectId = params.projectId || 'unknown';
  const projectKey = resolveProjectKey(params);
  const rootDir = env.CODEX_OVERLEAF_MIRROR_ROOT;

  const lockToken = acquireProjectLock(projectKey);
  if (!lockToken) {
    return errorResponse(request.id, 'project_locked', `Project ${projectKey} is currently in use by codex.run`);
  }

  try {
    const result = await confirmWritebackFiles({
      projectId,
      paths: params.paths,
      expectedFiles: params.expectedFiles,
      rootDir
    });
    return okResponse(request.id, result);
  } catch (error) {
    return errorResponse(request.id, 'mirror_confirm_writeback_failed', error.message);
  } finally {
    releaseProjectLock(projectKey, lockToken);
  }
}

function handleMirrorInvalidate(request, env) {
  const projectId = request.params?.projectId;
  if (typeof projectId !== 'string' || !projectId.trim()) {
    return errorResponse(request.id, 'invalid_project_id', 'Mirror invalidation requires an explicit project id.');
  }
  const projectKey = resolveProjectKey({ projectId });
  const lockToken = acquireProjectLock(projectKey);
  if (!lockToken) {
    return errorResponse(request.id, 'project_locked', `Project ${projectKey} is currently in use by codex.run`);
  }
  try {
    const { markMirrorDirty } = require('./mirrorWorkspace');
    markMirrorDirty({ projectId, rootDir: env.CODEX_OVERLEAF_MIRROR_ROOT, reason: 'overleaf_undo' });
    return okResponse(request.id, { invalidated: true, projectKey });
  } catch (error) {
    return errorResponse(request.id, 'mirror_invalidation_failed', error.message);
  } finally {
    releaseProjectLock(projectKey, lockToken);
  }
}

function handleMirrorStatus(request, env) {
  const { getMirrorStatus } = require('./mirrorWorkspace');
  const params = request.params || {};
  const projectId = params.projectId || 'unknown';
  const rootDir = env.CODEX_OVERLEAF_MIRROR_ROOT;
  const status = getMirrorStatus(projectId, { rootDir });
  return okResponse(request.id, status);
}

function handleMirrorScanSensitive(request, env) {
  try {
    const { scanMirrorSensitiveFiles } = require('./mirrorSensitiveScan');
    const params = request.params || {};
    return okResponse(request.id, scanMirrorSensitiveFiles({
      projectId: params.projectId || 'unknown',
      rootDir: env.CODEX_OVERLEAF_MIRROR_ROOT
    }));
  } catch (error) {
    return errorResponse(request.id, 'mirror_sensitive_scan_failed', error.message);
  }
}

async function handleTaskRun(request, env, emit) {
  const params = request.params || {};
  const mode = params.mode;

  if (mode === 'confirm') {
    return errorResponse(request.id, 'suggest_mode_removed', 'Suggest mode has been removed. Choose Ask or Auto.');
  }
  if (!['ask', 'auto'].includes(mode)) {
    return errorResponse(request.id, 'invalid_mode', 'Mode must be "ask" or "auto"');
  }

  if (mode === 'auto' && !params.checkpoint?.ok && !isVerifiedReviewing(params.reviewing)) {
    return errorResponse(request.id, 'safety_required', 'Auto Mode requires an Overleaf checkpoint or verified Reviewing/Track Changes');
  }

  const fileCount = Array.isArray(params.project?.files) ? params.project.files.length : 0;
  const totalChars = Array.isArray(params.project?.files)
    ? params.project.files.reduce((sum, file) => sum + String(file?.content || '').length, 0)
    : 0;
  emitTaskEvent(emit, 'native.task.received', 'Native bridge received task', {
    mode,
    model: params.model,
    reasoningEffort: params.reasoningEffort,
    speedTier: params.speedTier,
    fileCount,
    totalChars
  });

  let agentSpec;
  try {
    agentSpec = resolveExternalAgent(env);
  } catch (error) {
    return errorResponse(request.id, 'invalid_agent_command', error.message);
  }

  if (agentSpec) {
    try {
      logDebug('agent.run.start', {
        command: agentSpec.label,
        mode,
        model: params.model,
        reasoningEffort: params.reasoningEffort,
        speedTier: params.speedTier,
        fileCount
      });
      emitTaskEvent(emit, 'agent.command.started', 'Codex agent command started', {
        mode,
        model: params.model,
        reasoningEffort: params.reasoningEffort,
        speedTier: params.speedTier,
        fileCount
      });
      const result = await runExternalAgent(agentSpec, params, emit, {
        env,
        timeoutMs: parseOptionalPositiveInteger(env.CODEX_OVERLEAF_AGENT_TIMEOUT_MS),
        outputMaxBytes: parsePositiveInteger(env.CODEX_OVERLEAF_AGENT_OUTPUT_MAX_BYTES, 1024 * 1024)
      });
      logDebug('agent.run.ok', {
        status: result?.status,
        operationCount: Array.isArray(result?.operations) ? result.operations.length : 0
      });
      emitTaskEvent(emit, 'agent.command.completed', 'Codex agent command completed', {
        status: result?.status || 'completed',
        operationCount: Array.isArray(result?.operations) ? result.operations.length : 0
      }, 'completed');
      const normalized = normalizeAgentResult(mode, result, params);
      const resultQuotaError = validateTaskResultOperationQuotas(normalized);
      if (resultQuotaError) {
        return quotaErrorResponse(request.id, resultQuotaError);
      }
      return okResponse(request.id, prepareResultForResponse(mode, normalized));
    } catch (error) {
      logDebug('agent.run.failed', {
        message: error.message,
        stack: error.stack
      });
      emitTaskEvent(emit, 'agent.command.failed', 'Codex agent command failed', {
        message: error.message
      }, 'failed');
      return errorResponse(request.id, 'agent_failed', truncateText(error.message, 12000));
    }
  }

  const operations = params.proposedOperations || [];
  const result = buildDefaultTaskResult(mode, operations, params);
  const resultQuotaError = validateTaskResultOperationQuotas(result);
  if (resultQuotaError) {
    return quotaErrorResponse(request.id, resultQuotaError);
  }
  return okResponse(request.id, prepareResultForResponse(mode, result));
}

function isVerifiedReviewing(reviewing) {
  return reviewing?.ok === true && reviewing.status !== 'manual-override';
}

function buildDefaultTaskResult(mode, operations, params = {}) {
  if (mode === 'ask') {
    return {
      status: 'completed',
      summary: buildOperationSummary([]),
      notes: '',
      userReport: buildDefaultUserReport(mode, [], params),
      operations: []
    };
  }

  const summary = buildOperationSummary(operations);

  const split = splitDeletePlan(operations);
  if (split.needsConfirmation.length > 0) {
    return {
      status: 'delete_plan_required',
      summary: buildOperationSummary(split.immediate),
      notes: '',
      userReport: buildDefaultUserReport(mode, operations, params),
      operations: split.immediate,
      deletePlan: buildOperationSummary(split.needsConfirmation).deletePlan,
      pendingOperations: split.needsConfirmation
    };
  }

  return {
    status: 'completed',
    summary,
    notes: '',
    userReport: buildDefaultUserReport(mode, operations, params),
    operations
  };
}

function normalizeAgentResult(mode, result, params = {}) {
  const operations = Array.isArray(result.operations) ? result.operations : [];
  if (mode === 'ask') {
    return {
      status: 'completed',
      summary: buildOperationSummary([]),
      notes: typeof result.notes === 'string' ? result.notes : '',
      userReport: normalizeUserReport(result.userReport, buildDefaultUserReport(mode, [], params)),
      operations: []
    };
  }

  const normalized = {
    ...result,
    summary: result.summary || buildOperationSummary(operations),
    notes: typeof result.notes === 'string' ? result.notes : '',
    userReport: normalizeUserReport(result.userReport, buildDefaultUserReport(mode, collectResultOperations(result), params)),
    operations
  };

  if (!normalized.status) {
    normalized.status = 'completed';
  }

  return normalized;
}

function prepareResultForResponse(mode, result) {
  if (mode === 'auto') {
    const operations = collectResultOperations(result);
    const split = splitDeletePlan(operations);
    if (split.needsConfirmation.length > 0) {
      return {
        ...result,
        status: 'delete_plan_required',
        summary: buildOperationSummary(split.immediate),
        operations: split.immediate,
        deletePlan: buildOperationSummary(split.needsConfirmation).deletePlan,
        pendingOperations: split.needsConfirmation
      };
    }
  }

  return result;
}

function validateTaskResultOperationQuotas(result = {}) {
  const operations = collectResultOperations(result);
  return firstQuotaViolation([
    validateOperationListQuota(operations, 'operations'),
    validateOperationPayloadQuota(operations, 'operations')
  ]);
}

function buildDefaultUserReport(mode, operations = [], params = {}) {
  const locale = normalizeReportLocale(params.locale);
  const checked = (params.project?.files || [])
    .map(file => file?.path)
    .filter(path => typeof path === 'string' && path.length > 0)
    .slice(0, 20);
  const hasOperations = operations.length > 0;

  return {
    conclusion: hasOperations
      ? reportText(locale, 'Codex prepared changes for writeback.', 'Codex 已准备好写回修改。')
      : reportText(locale, 'This task completed without writing Overleaf files.', '这轮任务已完成，没有写入 Overleaf 文件。'),
    checked,
    findings: [],
    plannedChanges: hasOperations ? operations.map(operation => formatOperationForUserReport(operation, locale)) : [],
    appliedChanges: [],
    unchangedReason: hasOperations
      ? ''
      : (mode === 'ask' ? reportText(locale, 'This run was Ask mode.', '这轮是只问不改。') : ''),
    nextStep: hasOperations
      ? reportText(locale, 'Review the written changes in Overleaf.', '请在 Overleaf 中检查写入的修改。')
      : reportText(locale, 'Continue the conversation, or add more @context and run another check.', '可以继续追问，或加入更多 @context 后再检查。')
  };
}

function normalizeReportLocale(locale) {
  return locale === 'zh' ? 'zh' : 'en';
}

function reportText(locale, english, chinese) {
  return locale === 'zh' ? chinese : english;
}

function normalizeUserReport(value, fallback) {
  if (!value || typeof value !== 'object') {
    return fallback;
  }
  return {
    conclusion: typeof value.conclusion === 'string' ? value.conclusion : fallback.conclusion,
    checked: normalizeStringArray(value.checked, fallback.checked),
    findings: normalizeStringArray(value.findings, fallback.findings),
    plannedChanges: normalizeStringArray(value.plannedChanges, fallback.plannedChanges),
    appliedChanges: normalizeStringArray(value.appliedChanges, fallback.appliedChanges),
    unchangedReason: typeof value.unchangedReason === 'string' ? value.unchangedReason : fallback.unchangedReason,
    nextStep: typeof value.nextStep === 'string' ? value.nextStep : fallback.nextStep
  };
}

function normalizeStringArray(value, fallback = []) {
  if (!Array.isArray(value)) {
    return fallback;
  }
  return value.filter(item => typeof item === 'string');
}

function formatOperationForUserReport(operation, locale = 'en') {
  const labels = locale === 'zh'
    ? { edit: '编辑', create: '新建', rename: '重命名', move: '移动', delete: '删除' }
    : { edit: 'edit', create: 'create', rename: 'rename', move: 'move', delete: 'delete' };
  const label = labels[operation?.type] || operation?.type || reportText(locale, 'change', '处理');
  const filePath = operation?.path || operation?.to || reportText(locale, 'unknown file', '未知文件');
  return locale === 'zh' ? `${filePath}：${label}` : `${filePath}: ${label}`;
}

function collectResultOperations(result) {
  const operations = Array.isArray(result.operations) ? result.operations : [];
  const pendingOperations = Array.isArray(result.pendingOperations) ? result.pendingOperations : [];
  if (!pendingOperations.length) {
    return operations;
  }

  const seen = new Set();
  const combined = [];
  for (const operation of [...operations, ...pendingOperations]) {
    const key = JSON.stringify(operation);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    combined.push(operation);
  }
  return combined;
}

function resolveProjectKey(params = {}) {
  const projectId = params.projectId || params.project?.projectId || params.project?.id || params.project?.url || 'unknown';
  const raw = String(projectId).trim();
  const fromUrl = raw.match(/\/project\/([^/?#]+)/)?.[1];
  const candidate = fromUrl || raw.split(/[/?#]/).filter(Boolean).pop() || 'unknown';
  return candidate.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'unknown';
}

function acquireProjectLock(projectKey) {
  if (activeProjectLocks.has(projectKey)) {
    return null;
  }
  const token = randomUUID();
  activeProjectLocks.set(projectKey, token);
  return token;
}

function releaseProjectLock(projectKey, token) {
  if (activeProjectLocks.get(projectKey) === token) {
    activeProjectLocks.delete(projectKey);
  }
}

function isProjectLocked(projectKey) {
  return activeProjectLocks.has(projectKey);
}

function resolveExternalAgent(env) {
  if (env.CODEX_OVERLEAF_AGENT_FILE) {
    const args = parseAgentArgsJson(env.CODEX_OVERLEAF_AGENT_ARGS_JSON);
    return {
      file: env.CODEX_OVERLEAF_AGENT_FILE,
      args,
      label: [env.CODEX_OVERLEAF_AGENT_FILE, ...args].join(' ')
    };
  }

  return null;
}

function parseAgentArgsJson(value) {
  if (!value) {
    return [];
  }
  const parsed = JSON.parse(value);
  if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) {
    throw new Error('CODEX_OVERLEAF_AGENT_ARGS_JSON must be a JSON array of strings');
  }
  return parsed;
}

function runExternalAgent(agentSpec, params, emit = () => {}, options = {}) {
  return runOwnedNativeHelper(signal => new Promise((resolve, reject) => {
    throwIfAborted(signal);
    const child = spawn(agentSpec.file, agentSpec.args || [], {
      env: options.env || process.env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const timeoutMs = parseOptionalPositiveInteger(options.timeoutMs);
    const outputMaxBytes = parsePositiveInteger(options.outputMaxBytes, 1024 * 1024);
    let stdout = '';
    let stderr = '';
    let stderrRemainder = '';
    let outputBytes = 0;
    let settled = false;
    const onAbort = () => fail(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });

    const timeout = timeoutMs
      ? setTimeout(() => {
        fail(new Error(`Agent command timed out after ${timeoutMs}ms`));
      }, timeoutMs)
      : null;

    function trackOutputBytes(chunk) {
      outputBytes += Buffer.byteLength(String(chunk), 'utf8');
      if (outputBytes > outputMaxBytes) {
        fail(new Error(`Agent output limit exceeded (${outputBytes}/${outputMaxBytes} bytes)`));
        return false;
      }
      return true;
    }

    function fail(error) {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      signal.removeEventListener('abort', onAbort);
      stopCodexAppServer(child, { processGroup: process.platform !== 'win32', reason: error }).then(() => reject(error), reject);
    }

    function succeed(result) {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      signal.removeEventListener('abort', onAbort);
      stopCodexAppServer(child, { processGroup: process.platform !== 'win32' }).then(() => resolve(result), reject);
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (!trackOutputBytes(chunk) || settled) {
        return;
      }
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      if (!trackOutputBytes(chunk) || settled) {
        return;
      }
      handleEventLines(`${stderrRemainder}${chunk}`);
    });
    function handleEventLines(text) {
      try {
        const parsed = parseAgentEventLines(text);
        stderrRemainder = parsed.remainder;
        stderr += parsed.stderr;
        for (const event of parsed.events) {
          emitTaskEvent(emit, event.type || 'agent.progress', event.title || event.type || 'Agent progress', event.detail || {}, event.status || 'running');
        }
      } catch (error) { fail(error); }
    }
    child.stdin.on('error', fail);
    child.on('error', fail);
    child.on('close', code => {
      if (settled) {
        return;
      }
      if (stderrRemainder) {
        handleEventLines(`${stderrRemainder}\n`);
        if (settled) return;
      }

      if (code !== 0) {
        fail(new Error(truncateText(stderr || `Agent command exited with code ${code}`, 12000)));
        return;
      }

      try {
        succeed(JSON.parse(stdout || '{}'));
      } catch (error) {
        fail(new Error(`Agent returned invalid JSON: ${error.message}. stdout=${truncateText(stdout, 4000)}`));
      }
    });

    child.stdin.end(JSON.stringify(params));
  }));
}

function parsePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseOptionalPositiveInteger(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseAgentEventLines(text) {
  const lines = text.split(/\r?\n/);
  const remainder = lines.pop() || '';
  const events = [];
  const stderrLines = [];

  for (const line of lines) {
    if (!line.startsWith('CODEX_OVERLEAF_EVENT ')) {
      stderrLines.push(line);
      continue;
    }

    try {
      const event = JSON.parse(line.slice('CODEX_OVERLEAF_EVENT '.length));
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('Expected an event object');
      events.push(event);
    } catch (error) {
      stderrLines.push(`Invalid agent event: ${error.message}`);
    }
  }

  return {
    events,
    stderr: stderrLines.length ? `${stderrLines.join('\n')}\n` : '',
    remainder
  };
}

function emitTaskEvent(emit, type, title, detail = {}, status = 'running') {
  if (typeof emit !== 'function') {
    return;
  }

  emit({
    type,
    title,
    status,
    detail,
    timestamp: new Date().toISOString()
  });
}

function okResponse(id, result) {
  return {
    id,
    ok: true,
    result
  };
}

function errorResponse(id, code, message, details = {}) {
  return {
    id,
    ok: false,
    error: {
      code,
      message,
      ...details
    }
  };
}

function chatQuotesUnsupportedResponse(id) {
  return errorResponse(id, 'chat_quotes_unsupported_operation', 'Quoted session excerpts cannot be sent with this operation.');
}

function getActiveNativeWorkState(env = process.env) {
  return {
    projectLocks: activeProjectLocks.size,
    processStopBarriers: processStopBarrier.getBlockedProjectCount(env.CODEX_OVERLEAF_MIRROR_ROOT, { env }),
    runControllers: activeRunControllers.size,
    activeTurnControls: Array.from(activeRunEntries.values()).filter(entry => entry.control).length
  };
}

module.exports = {
  NATIVE_REQUEST_QUOTAS,
  abortAllActiveOperations: runLifecycle.abortAllActiveOperations,
  quarantineActiveOperations: runLifecycle.quarantineActiveOperations,
  buildDefaultTaskResult,
  getActiveNativeWorkState,
  handleRequest,
  parseAgentEventLines
};
