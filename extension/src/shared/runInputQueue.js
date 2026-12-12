(function initCodexOverleafRunInputQueue(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./runExecutionSnapshot'));
  } else {
    root.CodexOverleafModuleRegistry.define('RunInputQueue', ['RunExecutionSnapshot'], factory);
  }
})(typeof window !== 'undefined' ? window : globalThis, function runInputQueueFactory(RunExecutionSnapshot) {
  'use strict';

  const MAX_ITEMS = 20;
  const MAX_TEXT_CHARS = 12000;
  const MAX_QUEUE_BYTES = 128 * 1024;
  const MAX_PERSISTED_QUEUE_BYTES = 512 * 1024;
  const MAX_CUSTOM_INSTRUCTIONS_CHARS = 12000;
  const ACTIVE_STATUSES = new Set(['claimed', 'executing', 'steering']);
  const VALID_STATUSES = new Set(['queued', 'paused', ...ACTIVE_STATUSES]);

  function normalizeQueue(items, options = {}) {
    const seen = new Set();
    const normalized = [];
    for (const raw of Array.isArray(items) ? items : []) {
      const text = String(raw?.text || '').trim().slice(0, MAX_TEXT_CHARS);
      const id = String(raw?.id || '').trim();
      if (!id || !text || seen.has(id)) {
        continue;
      }
      seen.add(id);
      let status = VALID_STATUSES.has(raw.status) ? raw.status : 'queued';
      if (options.recoverActive === true && ACTIVE_STATUSES.has(status)) {
        status = 'paused';
      }
      const executionSnapshot = normalizeExecutionSnapshot(raw, options.fallbackInput);
      normalized.push({
        id,
        clientUserMessageId: String(raw.clientUserMessageId || id),
        text,
        status,
        createdAt: normalizeTimestamp(raw.createdAt),
        updatedAt: normalizeTimestamp(raw.updatedAt),
        sourceRunId: String(raw.sourceRunId || ''),
        linkedRunId: status === 'executing' ? String(raw.linkedRunId || '') : '',
        claimToken: status === 'claimed' || status === 'executing' ? String(raw.claimToken || '') : '',
        pauseReason: status === 'paused' ? String(raw.pauseReason || '') : '',
        executionSnapshot: RunExecutionSnapshot.cloneSnapshot(executionSnapshot),
        payload: buildPayload(executionSnapshot, raw.payload?.submissionContext)
      });
      if (normalized.length >= MAX_ITEMS) {
        break;
      }
    }
    return normalized;
  }

  function enqueue(items, input = {}, deps = {}) {
    const queue = normalizeQueue(items);
    const text = String(input.text || '').trim();
    if (!text) {
      return failure(queue, 'empty_input');
    }
    if (text.length > MAX_TEXT_CHARS) {
      return failure(queue, 'input_too_long');
    }
    if (queue.length >= MAX_ITEMS) {
      return failure(queue, 'queue_full');
    }
    const idFactory = deps.randomUUID || (() => 'pending_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8));
    const nowFactory = deps.now || (() => new Date().toISOString());
    const id = String(input.id || idFactory());
    const timestamp = String(nowFactory());
    const executionSnapshot = normalizeExecutionSnapshot(input, input.fallbackInput);
    const item = {
      id,
      clientUserMessageId: String(input.clientUserMessageId || id),
      text,
      status: input.status === 'paused' ? 'paused' : 'queued',
      createdAt: timestamp,
      updatedAt: timestamp,
      sourceRunId: String(input.sourceRunId || ''),
      linkedRunId: '',
      claimToken: '',
      pauseReason: input.status === 'paused' ? String(input.pauseReason || '') : '',
      executionSnapshot: RunExecutionSnapshot.cloneSnapshot(executionSnapshot),
      payload: buildPayload(executionSnapshot, input.payload?.submissionContext)
    };
    const next = [...queue, item];
    if (exceedsBudget(next)) {
      return failure(queue, 'queue_too_large');
    }
    return { ok: true, queue: next, item };
  }

  function remove(items, id) {
    return normalizeQueue(items).filter(item => item.id !== id);
  }

  function markSteering(items, id, sourceRunId) {
    return update(items, id, item => ({
      ...item,
      status: 'steering',
      sourceRunId: sourceRunId || item.sourceRunId,
      updatedAt: new Date().toISOString(),
      pauseReason: ''
    }));
  }

  function returnToQueue(items, id, reason = '') {
    return update(items, id, item => ({
      ...item,
      status: 'queued',
      updatedAt: new Date().toISOString(),
      linkedRunId: '',
      claimToken: '',
      pauseReason: String(reason || '')
    }));
  }

  function claimNext(items, deps = {}) {
    const queue = normalizeQueue(items);
    if (queue[0]?.status !== 'queued') {
      return { ok: false, queue, item: null };
    }
    const tokenFactory = deps.randomUUID || (() => 'claim_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8));
    let item = {
      ...queue[0],
      status: 'claimed',
      claimToken: String(tokenFactory()),
      updatedAt: new Date().toISOString(),
      pauseReason: ''
    };
    try {
      const captured = RunExecutionSnapshot.normalizeSnapshot(
        item.executionSnapshot || item.payload?.executionSnapshot || item.payload,
        { source: item.executionSnapshot?.source || item.payload?.executionSnapshot?.source || 'submitted' }
      );
      const snapshot = deps.resolveExecutionSnapshot instanceof Function
        ? deps.resolveExecutionSnapshot(captured)
        : captured;
      item = {
        ...item,
        executionSnapshot: RunExecutionSnapshot.cloneSnapshot(snapshot),
        payload: buildPayload(snapshot, item.payload?.submissionContext)
      };
    } catch (error) {
      return {
        ok: false,
        queue,
        item: null,
        error: {
          code: error?.code || 'provider_revision_conflict',
          message: error?.message || ''
        }
      };
    }
    queue[0] = item;
    return { ok: true, queue, item };
  }

  function markExecuting(items, id, linkedRunId) {
    return update(items, id, item => ({
      ...item,
      status: 'executing',
      linkedRunId: String(linkedRunId || ''),
      updatedAt: new Date().toISOString()
    }));
  }

  function pauseAll(items, reason = '') {
    return normalizeQueue(items).map(item => ({
      ...item,
      status: 'paused',
      linkedRunId: '',
      claimToken: '',
      pauseReason: String(reason || ''),
      updatedAt: new Date().toISOString()
    }));
  }

  function hasActive(items) {
    return Array.isArray(items) && items.some(item => ACTIVE_STATUSES.has(item?.status));
  }

  function resumeAll(items) {
    if (hasActive(items)) return items;
    return normalizeQueue(items).map(item => item.status !== 'paused' ? item : ({
      ...item,
      status: 'queued',
      linkedRunId: '',
      claimToken: '',
      pauseReason: '',
      updatedAt: new Date().toISOString()
    }));
  }

  function update(items, id, updater) {
    return normalizeQueue(items).map(item => item.id === id ? updater(item) : item);
  }

  function normalizeExecutionSnapshot(raw = {}, fallbackInput = {}) {
    return RunExecutionSnapshot.captureRawQueueTuple(raw, fallbackInput);
  }

  function normalizePayload(payload = {}, fallbackInput = {}) {
    return RunExecutionSnapshot.toQueuePayload(
      RunExecutionSnapshot.captureRawQueueTuple(payload, fallbackInput)
    );
  }

  // Queue inputs persist only these submitted extras. Attachments stay unsupported,
  // and older items must not acquire a later draft's one-turn context on promotion.
  function normalizeSubmissionContext(value = {}, helpers = {}) {
    const input = value && typeof value === 'object' ? value : {};
    const normalizeText = (value, maxChars) => {
      const text = typeof value === 'string' ? value : '';
      return String(helpers.normalizeDisplay ? helpers.normalizeDisplay(text, maxChars) : text).slice(0, maxChars);
    };
    const safeId = value => typeof value === 'string'
      && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(value) && !value.includes('..')
      && !['__proto__', 'prototype', 'constructor'].includes(value);
    const rawSkill = input.skillInvocation;
    const installer = rawSkill?.id === 'skill-installer' && (rawSkill.scope == null || rawSkill.scope === 'builtin');
    const skillInvocation = safeId(rawSkill?.id)
      && (installer || ['codex-overleaf', 'codex-local'].includes(rawSkill.scope))
      ? { id: rawSkill.id, title: normalizeText(rawSkill.title || rawSkill.id, 80),
          ...(installer ? {} : { scope: rawSkill.scope }) }
      : null;
    return {
      customInstructions: normalizeText(input.customInstructions, MAX_CUSTOM_INSTRUCTIONS_CHARS),
      skillLoadingSettings: {
        loadCodexLocalSkills: input.skillLoadingSettings?.loadCodexLocalSkills === true,
        loadCodexOverleafSkills: input.skillLoadingSettings?.loadCodexOverleafSkills === true
      },
      skillInvocation,
      ...(Array.isArray(input.enabledCodexLocalSkillIds) ? {
        enabledCodexLocalSkillIds: [...new Set(input.enabledCodexLocalSkillIds.filter(safeId))]
      } : {}),
      enabledCodexOverleafSkillIds: [...new Set((Array.isArray(input.enabledCodexOverleafSkillIds)
        ? input.enabledCodexOverleafSkillIds : []).filter(safeId))]
    };
  }

  function buildPayload(snapshot, submissionContext, helpers) {
    const payload = RunExecutionSnapshot.toQueuePayload(snapshot);
    // Keep legacy absence compact; safe defaults are applied only at execution.
    if (submissionContext == null) return payload;
    return { ...payload, submissionContext: normalizeSubmissionContext(submissionContext, helpers) };
  }

  function normalizeTimestamp(value) {
    return typeof value === 'string' && value ? value : new Date().toISOString();
  }

  function exceedsBudget(items) {
    const submitted = items.map(item => ({
      ...item, status: 'queued', updatedAt: item.createdAt, linkedRunId: '', claimToken: '', pauseReason: ''
    }));
    return estimateLegacyBytes(submitted) > MAX_QUEUE_BYTES
      || estimateBytes(submitted.map(toPersistedItem)) > MAX_PERSISTED_QUEUE_BYTES;
  }

  function estimateBytes(value) {
    const text = JSON.stringify(value);
    return typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(text).length
      : text.length * 2;
  }

  function estimateLegacyBytes(items) {
    return estimateBytes((Array.isArray(items) ? items : []).map(item => {
      const legacyItem = { ...(item || {}) };
      delete legacyItem.executionSnapshot;
      return {
        ...legacyItem,
        payload: item?.payload && typeof item.payload === 'object'
          ? {
              mode: item.payload.mode,
              providerId: item.payload.providerId,
              providerRevision: item.payload.providerRevision,
              model: item.payload.model,
              reasoningEffort: item.payload.reasoningEffort,
              speedTier: item.payload.speedTier,
              autoRecompile: item.payload.autoRecompile,
              requireReviewing: item.payload.requireReviewing,
              focusFiles: item.payload.focusFiles,
              submissionContext: item.payload.submissionContext
            }
          : {}
      };
    }));
  }

  function toPersistedItem(item) {
    const executionSnapshot = { ...item.executionSnapshot };
    const payload = { ...item.payload, executionSnapshot: { ...item.payload.executionSnapshot } };
    // The durable item snapshot owns the quotes. The payload keeps its legacy
    // configuration fields, and hydration reconstructs the in-memory copies.
    if (!executionSnapshot.chatQuotes.length) delete executionSnapshot.chatQuotes;
    delete payload.chatQuotes;
    delete payload.executionSnapshot.chatQuotes;
    return { ...item, executionSnapshot, payload };
  }

  function compactForStorage(items, helpers = {}) {
    const normalizeField = helpers.normalizeField || (value => String(value || ''));
    const normalizeDisplay = helpers.normalizeDisplay || normalizeField;
    const normalizePaths = helpers.normalizePaths || (value => normalizePayload({ focusFiles: value }).focusFiles);
    return (Array.isArray(items) ? items : [])
      .slice(-MAX_ITEMS)
      .map(item => {
        const payload = item?.payload && typeof item.payload === 'object' ? item.payload : {};
        const snapshot = RunExecutionSnapshot.captureRawQueueTuple(item, payload);
        const compactSnapshot = RunExecutionSnapshot.cloneSnapshot({
          ...snapshot,
          focusFiles: normalizePaths(snapshot.focusFiles)
        });
        return toPersistedItem({
          id: normalizeField(item?.id, 160),
          clientUserMessageId: normalizeField(item?.clientUserMessageId, 160),
          text: normalizeDisplay(item?.text, MAX_TEXT_CHARS),
          status: VALID_STATUSES.has(item?.status) ? item.status : 'queued',
          createdAt: typeof item?.createdAt === 'string' ? item.createdAt : '',
          updatedAt: typeof item?.updatedAt === 'string' ? item.updatedAt : '',
          sourceRunId: normalizeField(item?.sourceRunId, 160),
          linkedRunId: normalizeField(item?.linkedRunId, 160),
          claimToken: normalizeField(item?.claimToken, 160),
          pauseReason: normalizeField(item?.pauseReason, 160),
          executionSnapshot: compactSnapshot,
          payload: buildPayload(compactSnapshot, payload.submissionContext, { normalizeDisplay })
        });
      })
      .filter(item => item.id && item.text);
  }

  function failure(queue, code) {
    return { ok: false, queue, item: null, error: { code } };
  }

  return {
    MAX_ITEMS,
    MAX_QUEUE_BYTES,
    MAX_PERSISTED_QUEUE_BYTES,
    MAX_TEXT_CHARS,
    claimNext,
    compactForStorage,
    enqueue,
    estimateBytes,
    estimateLegacyBytes,
    hasActive,
    markExecuting,
    markSteering,
    normalizeQueue,
    normalizeSubmissionContext,
    pauseAll,
    remove,
    resumeAll,
    returnToQueue
  };
});
