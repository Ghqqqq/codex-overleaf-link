(function initCodexOverleafWritebackController(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shared/undoOperations'), require('../shared/failureReasons'));
  } else {
    root.CodexOverleafModuleRegistry.define('WritebackController', ['UndoOperations', 'FailureReasons'], factory);
  }
})(typeof window !== 'undefined' ? window : globalThis, function writebackControllerFactory(Undo, FailureReasons) {
  'use strict';

  function buildSyncApplyOperations(syncChanges = [], project = {}) {
    const existingPaths = new Set((project.files || []).map(file => file.path));
    return (syncChanges || []).map(change => {
      // Keep an old Native move distinct so preflight can reject it safely.
      // Falling through would turn a move into an empty create operation.
      if (change.type === 'move') {
        return { type: 'move', path: change.path, to: change.to,
          moveProof: change.moveProof && typeof change.moveProof === 'object' ? { ...change.moveProof } : undefined,
          reason: 'Move the existing Overleaf file while preserving its identity.' };
      }
      if (change.type === 'binary-create' || change.type === 'overwrite-binary') {
        return {
          type: change.type,
          path: change.path,
          contentBase64: change.contentBase64 || '',
          assetRef: change.assetRef && typeof change.assetRef === 'object' ? { ...change.assetRef } : undefined,
          sha256: change.sha256 || change.assetRef?.sha256 || '',
          mimeType: change.mimeType || change.assetRef?.mimeType || '',
          size: Number.isFinite(Number(change.size)) ? Number(change.size) : undefined,
          previousExists: change.previousExists === true,
          previousKind: change.previousKind || '',
          previousSize: Number.isFinite(Number(change.previousSize)) ? Number(change.previousSize) : undefined,
          ...(typeof change.previousSha256 === 'string' ? { previousSha256: change.previousSha256 } : {}),
          // Reports localize through reasonKey; this English text is the stored fallback.
          reasonKey: change.type === 'overwrite-binary' ? 'localWorkspaceBinaryOverwrite' : 'localWorkspaceBinaryCreate',
          reason: change.type === 'overwrite-binary'
            ? 'Replaced this file with the local workspace version.'
            : 'Uploaded a new file from the local workspace.'
        };
      }
      if (change.type === 'delete') {
        return {
          type: 'delete',
          path: change.path,
          reasonKey: 'localWorkspaceDelete',
          reason: 'Local workspace deleted this file.'
        };
      }
      if (change.type === 'write' && existingPaths.has(change.path)) {
        const patches = getSyncChangePatches(change);
        if (patches.length) {
          return {
            type: 'edit',
            path: change.path,
            patches,
            reasonKey: 'localWorkspacePatch',
            reasonParams: { count: patches.length },
            reason: `Synced ${patches.length} local workspace edit${patches.length === 1 ? '' : 's'}.`
          };
        }
        return {
          type: 'edit',
          path: change.path,
          replaceAll: String(change.content ?? ''),
          reasonKey: 'localWorkspaceContent',
          reason: 'Synced file content from the local workspace.'
        };
      }
      return {
        type: 'create',
        path: change.path,
        content: change.content || '',
        reasonKey: 'localWorkspaceCreate',
        reason: 'Synced a new file from the local workspace.'
      };
    }).map((operation, sequence) => ({ ...operation, sequence })).filter(operation => operation.path);
  }

  function getSyncChangePatches(change = {}) {
    const normalized = normalizeTextPatches(change.patches);
    if (normalized.length) {
      return normalized;
    }
    if (typeof change.previousContent === 'string' && typeof change.content === 'string') {
      return computeSingleTextPatch(change.previousContent, change.content);
    }
    return [];
  }

  function normalizeTextPatches(patches) {
    const normalized = [];
    for (const patch of patches || []) {
      const from = Number(patch?.from);
      const to = Number(patch?.to);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) {
        continue;
      }
      normalized.push({
        from,
        to,
        expected: String(patch.expected ?? ''),
        insert: String(patch.insert ?? '')
      });
    }
    return normalized.sort((left, right) => left.from - right.from);
  }

  function computeSingleTextPatch(oldText, newText) {
    if (oldText === newText) {
      return [];
    }
    let prefix = 0;
    const sharedLength = Math.min(oldText.length, newText.length);
    while (prefix < sharedLength && oldText[prefix] === newText[prefix]) {
      prefix += 1;
    }

    let oldEnd = oldText.length;
    let newEnd = newText.length;
    while (oldEnd > prefix && newEnd > prefix && oldText[oldEnd - 1] === newText[newEnd - 1]) {
      oldEnd -= 1;
      newEnd -= 1;
    }

    return [
      {
        from: prefix,
        to: oldEnd,
        expected: oldText.slice(prefix, oldEnd),
        insert: newText.slice(prefix, newEnd)
      }
    ];
  }

  function getAppliedOperationPaths(applied = {}) {
    const paths = [];
    for (const item of getAppliedEntries(applied)) {
      const operation = item?.operation || {};
      if (operation.path) {
        paths.push(operation.path);
      }
      if ((operation.type === 'rename' || operation.type === 'move') && operation.to) {
        paths.push(operation.to);
      }
    }
    return Array.from(new Set(paths.filter(Boolean)));
  }

  function getAppliedEntries(applied = {}) {
    return Array.isArray(applied?.applied) ? applied.applied : [];
  }

  function mergeVerifiedAppliedFiles(freshProject = {}, originalProject = {}, applied = {}) {
    const filesByPath = new Map((freshProject.files || []).map(file => [file.path, { ...file }]));
    const originalByPath = new Map((originalProject.files || []).map(file => [file.path, file]));

    for (const item of getAppliedEntries(applied)) {
      const operation = item?.operation || {};
      const result = item?.result || {};
      if (!operation.path) {
        continue;
      }

      if (operation.type === 'delete') {
        filesByPath.delete(operation.path);
        continue;
      }

      if ((operation.type === 'rename' || operation.type === 'move') && operation.to) {
        const previous = filesByPath.get(operation.path) || originalByPath.get(operation.path);
        const destination = filesByPath.get(operation.to);
        const binary = operation.moveProof?.kind === 'binary' || previous?.kind === 'binary';
        filesByPath.delete(operation.path);
        filesByPath.set(operation.to, {
          ...(previous || {}),
          ...(destination || {}),
          path: operation.to,
          kind: binary ? 'binary' : 'text',
          ...(!binary ? { content: result.verifiedContent ?? destination?.content ?? previous?.content ?? '' } : {}),
          source: 'verified-writeback'
        });
        if (binary) delete filesByPath.get(operation.to).content;
        continue;
      }

      if (operation.type === 'create') {
        filesByPath.set(operation.path, {
          path: operation.path,
          kind: 'text',
          content: result.verifiedContent || operation.content || '',
          source: 'verified-writeback'
        });
        continue;
      }

      if (operation.type === 'edit' && typeof result.verifiedContent === 'string') {
        filesByPath.set(operation.path, {
          ...(filesByPath.get(operation.path) || originalByPath.get(operation.path) || {}),
          path: operation.path,
          kind: 'text',
          content: result.verifiedContent,
          source: 'verified-writeback'
        });
      }
    }

    return {
      ...freshProject,
      files: Array.from(filesByPath.values())
    };
  }

  function formatUnsupportedLocalChangeSummary(changes = [], locale = 'en') {
    if (!changes.length) {
      return '';
    }
    const isEnglish = locale === 'en';
    const notice = changes.find(change => change.reason === 'native_response_payload_exceeds_native_message_limit');
    const files = notice ? changes.filter(change => change !== notice) : changes;
    if (notice?.omittedWriteCount === 0 && !files.length) {
      return isEnglish
        ? 'The response exceeded the native message size limit. There were no pending file changes.'
        : '本轮返回的数据超过了本地消息大小限制。没有待写入的文件改动。';
    }
    const visibleChanges = files.slice(0, 5);
    const lines = [
      notice ? formatUnsupportedLocalChangeReason(notice, locale) : isEnglish
        ? 'Codex generated these local files, but the extension did not sync them back to Overleaf:'
        : 'Codex 在本地生成了这些文件，但扩展没有同步回 Overleaf：',
      ...visibleChanges.map(change => {
        const path = change.path || (isEnglish ? 'unnamed file' : '未命名文件');
        const reason = formatUnsupportedLocalChangeReason(change, locale);
        return isEnglish ? `- ${path}: ${reason}` : `- ${path}：${reason}`;
      })
    ];
    const hiddenCount = files.length - visibleChanges.length + (notice?.omittedWriteCount || 0);
    if (hiddenCount > 0) {
      lines.push(isEnglish
        ? `${hiddenCount} more file${hiddenCount === 1 ? '' : 's'} not shown.`
        : `另外 ${hiddenCount} 个文件未显示。`);
    }
    return lines.join('\n');
  }

  function formatUnsupportedLocalChangeReason(changeOrReason, locale = 'en') {
    const isEnglish = locale === 'en';
    const change = typeof changeOrReason === 'object' && changeOrReason
      ? changeOrReason
      : { reason: changeOrReason };
    const reason = change.reason;
    if (reason === 'snapshot_content_unavailable') {
      return isEnglish
        ? 'Current Overleaf content was not read; local changes were withheld until the file can be refreshed.'
        : '未读取该文件当前的 Overleaf 内容；刷新取得内容前，本地改动不会写回。';
    }
    if (reason === 'selection_scope_violation') {
      return isEnglish
        ? 'This local change exceeded the captured selection and was withheld. Independently valid selection changes may still be written.'
        : '该项本地改动超出了已附加的选区，已阻止写回；独立且合法的选区内改动仍可写入。';
    }
    if (reason === 'generated_artifact') {
      return isEnglish
        ? 'LaTeX build artifact; not written back by default.'
        : 'LaTeX 构建产物，默认不写回。';
    }
    if (reason === 'unsupported_non_text_file') {
      if (change.detail === 'overleaf_text_type_unsupported') {
        return isEnglish
          ? 'Overleaf cannot create this file as a text file (unsupported file type or name), so it was not uploaded. It stays in the local copy until the next full refresh.'
          : 'Overleaf 无法以文本文件形式创建此文件（文件类型或名称不受支持），未上传；它会保留在本地副本中，直到下一次完整刷新。';
      }
      return isEnglish
        ? 'Non-text file; automatic writeback is not supported yet.'
        : '非文本文件，暂不支持自动写回。';
    }
    if (reason === 'native_response_payload_exceeds_native_message_limit') {
      return isEnglish
        ? 'Nothing was written because the response exceeded the native message size limit.'
        : '本轮返回的数据超过了本地消息大小限制，未向 Overleaf 写入任何改动。';
    }
    if (reason === 'text_payload_exceeds_native_message_limit') {
      return isEnglish
        ? 'This change was not applied because the response exceeded the native message size limit.'
        : '本轮返回的数据超过了本地消息大小限制，这项修改未写入 Overleaf。';
    }
    if (reason === 'binary_payload_exceeds_native_message_limit') {
      return formatBinaryPayloadLimitReason(change, locale);
    }
    if (reason === 'subagent_unfinished_output') {
      return isEnglish
        ? 'The subagent did not finish; the main agent must review and adopt this file before it can sync.'
        : '子代理未正常完成，主代理需核对并接管该文件后才能同步。';
    }
    if (reason === 'subagent_unauthorized_edit') {
      return isEnglish
        ? "A subagent's change to this file was withheld from Overleaf — it either fell outside the subagent's assigned files or the subagent did not finish cleanly."
        : '子代理对该文件的改动未写回 Overleaf——它可能超出了被分配的文件范围，或没有正常完成。';
    }
    return isEnglish
      ? 'This file type is not supported for automatic writeback yet.'
      : '当前类型暂不支持自动写回。';
  }

  function formatBinaryPayloadLimitReason(change = {}, locale = 'en') {
    const isEnglish = locale === 'en';
    const size = formatBytes(change.size);
    const limit = formatBytes(change.limit || change.aggregateLimit || change.nativeOutputLimit);
    if (isEnglish) {
      const sizeText = size ? ` (${size})` : '';
      const limitText = limit ? ` or reduce it below ${limit}` : '';
      return `Binary change is too large to send through native messaging${sizeText}. Upload it in Overleaf${limitText}.`;
    }
    const sizeText = size ? `（${size}）` : '';
    const limitText = limit ? `，或减小到 ${limit} 以下` : '';
    return `二进制改动过大，无法通过 Native Messaging 返回${sizeText}。请在 Overleaf 中手动上传${limitText}。`;
  }

  function formatBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) {
      return '';
    }
    if (bytes < 1024) {
      return `${bytes} bytes`;
    }
    const kib = bytes / 1024;
    if (kib < 1024) {
      return `${formatByteNumber(kib)} KB`;
    }
    return `${formatByteNumber(kib / 1024)} MB`;
  }

  function formatByteNumber(value) {
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }

  function getAppliedSyncChanges(syncChanges = [], applied = {}) {
    const written = getAppliedEntries(applied).filter(item => item.result?.alreadyPresent !== true
      && item.result?.changedDocument !== false).map(item => item.operation).filter(Boolean);
    return (syncChanges || []).filter((change, index) => {
      const match = written.findIndex(operation => {
        if (operation.path !== change.path) return false;
        if (Number.isSafeInteger(operation.sequence)) return operation.sequence === index;
        if (operation.type !== 'edit') return operation.type === change.type;
        if (change.type !== 'write') return false;
        return operation.patches?.length
          ? JSON.stringify(normalizeTextPatches(operation.patches)) === JSON.stringify(getSyncChangePatches(change))
          : operation.replaceAll === change.content;
      });
      if (match < 0) return false;
      written.splice(match, 1);
      return true;
    });
  }


  // Verify the server revision independently of editor overlays, without
  // replaying any mutation.
  function buildSavedWritebackExpectations(applied = {}, project = {}) {
    const expected = new Map();
    const original = new Map((project.files || []).map(file => [file.path, file]));
    const unsupported = [];
    for (const entry of getAppliedEntries(applied)) {
      const operation = entry?.operation || {};
      const result = entry?.result || {};
      const path = operation.path;
      if (!path || result.ok === false) { unsupported.push(path || 'unknown'); continue; }
      if (operation.type === 'delete') { expected.set(path, { absent: true }); continue; }
      if (operation.type === 'rename' || operation.type === 'move') {
        const moveProof = result.moveProof || operation.moveProof;
        if (moveProof?.v === 1 && moveProof.kind === 'binary' && /^[a-f0-9]{64}$/i.test(moveProof.sha256 || '')) {
          if (!operation.to || (operation.moveProof?.sha256 && operation.moveProof.sha256 !== moveProof.sha256)) { unsupported.push(path); continue; }
          if (operation.to !== path) expected.set(path, { absent: true });
          expected.set(operation.to, { sha256: moveProof.sha256.toLowerCase() });
          continue;
        }
        const content = typeof result.verifiedContent === 'string'
          ? result.verifiedContent : original.get(path)?.content;
        if (!operation.to || typeof content !== 'string') { unsupported.push(path); continue; }
        if (operation.to !== path) expected.set(path, { absent: true });
        expected.set(operation.to, { content });
        continue;
      }
      if (operation.type === 'binary-create' || operation.type === 'overwrite-binary') {
        const hash = operation.sha256 || operation.assetRef?.sha256;
        if (/^[a-f0-9]{64}$/i.test(hash || '')) expected.set(path, { sha256: hash.toLowerCase() });
        else if (typeof operation.contentBase64 === 'string'
          && (operation.contentBase64 || !operation.assetRef || operation.size === 0)) {
          expected.set(path, { contentBase64: operation.contentBase64.replace(/\s/g, '') });
        } else unsupported.push(path);
        continue;
      }
      const content = typeof result.verifiedContent === 'string' ? result.verifiedContent
        : operation.type === 'create' && typeof operation.content === 'string' ? operation.content
          : operation.type === 'edit' && typeof operation.replaceAll === 'string' ? operation.replaceAll : undefined;
      if (typeof content === 'string') expected.set(path, { content });
      else unsupported.push(path);
    }
    return { expected, unsupported };
  }

  function isServerSnapshot(snapshot, projectId) {
    return Boolean(projectId && snapshot?.id === projectId && snapshot.ok !== false
      && snapshot.capabilities?.method === 'overleaf-zip' && snapshot.capabilities.fullProjectSnapshot === true
      && Array.isArray(snapshot.files) && snapshot.files.every(file => file?.source === 'overleaf-zip'));
  }

  // A ZIP can settle an independent edit with two distinct, exact images.
  // It cannot tell which of several operations on the same path ran, or
  // reconstruct the editor's rebased coordinates after concurrent changes.
  function missingEditImages(applied, project, projectId) {
    const skipped = applied?.skipped || [];
    const targets = new Map();
    if (project?.id !== projectId) return targets;
    const entries = [...getAppliedEntries(applied), ...skipped];
    for (const entry of skipped) {
      const { operation, result } = entry;
      if (result?.missingResultProjectId !== projectId || operation?.type !== 'edit' || !operation.path) continue;
      const path = operation.path;
      if (entries.some(other => other !== entry && (other.operation?.path === path || other.operation?.to === path))) continue;
      const originals = (project.files || []).filter(file => file?.path === path);
      const before = originals[0]?.content;
      if (originals.length !== 1 || originals[0].kind === 'binary' || typeof before !== 'string') continue;
      const after = operation.patches?.length ? Undo.applyTextPatches(before, operation.patches).text : operation.replaceAll;
      if (typeof after === 'string' && after !== before) targets.set(entry, { before, after });
    }
    return targets;
  }

  function reconcileMissingEdits(applied, targets, snapshot) {
    const recoveredEdits = [], skipped = [];
    let resolved = 0;
    for (const entry of applied.skipped) {
      const images = targets.get(entry), operation = entry.operation;
      const files = images && snapshot.files.filter(file => file.path === operation.path);
      const file = files?.length === 1 && files[0].kind !== 'binary'
        && !snapshot.capabilities.skipped?.some(item => item?.path === operation.path) ? files[0] : null;
      if (!file || (file.content !== images.before && file.content !== images.after)) {
        skipped.push(entry);
        continue;
      }
      resolved++;
      if (file.content === images.after) {
        // Server bytes prove the saved text, never any Reviewing IDs.
        recoveredEdits.push({ operation, result: { ok: true, changedDocument: true, verified: true,
          verifiedContent: images.after, verification: 'overleaf-zip', trackedChanges: [] } });
      } else {
        const result = { ok: false, changedDocument: false, code: 'write_operation_failed',
          evidence: { source: 'overleaf-zip', observedIsBefore: true } };
        result.failure = FailureReasons.normalizeWritebackFailure(result, operation);
        skipped.push({ operation, result });
      }
    }
    if (!resolved) return null;
    const applyResult = { ...applied, applied: [...getAppliedEntries(applied), ...recoveredEdits], skipped, ok: !skipped.length };
    if (!skipped.some(entry => entry.result?.missingResultProjectId || entry.result?.changedDocument === true
      || entry.result?.failure?.changedDocument === true || entry.result?.receiptUnconfirmed)) {
      applyResult.receiptUnconfirmed = false;
      if (['page_bridge_timeout', 'page_bridge_dispatch_failed', 'writeback_result_unconfirmed'].includes(applyResult.code)) {
        for (const key of ['code', 'error', 'failure', 'receiptState', 'recoveryError']) delete applyResult[key];
      }
    }
    return { applyResult, recoveredEdits };
  }

  async function matchSavedWritebackSnapshot(snapshot, expectations, projectId) {
    if (!isServerSnapshot(snapshot, projectId)) {
      return { matched: false, reason: 'authoritative_snapshot_unavailable' };
    }
    if (!expectations.expected.size || expectations.unsupported.length) {
      return { matched: false, reason: 'expected_content_unavailable' };
    }
    const byPath = new Map(snapshot.files.map(file => [file.path, file]));
    for (const [path, expected] of expectations.expected) {
      const file = byPath.get(path);
      if (expected.absent) {
        if (file || snapshot.capabilities.skipped?.length) return { matched: false, reason: 'server_content_mismatch', path };
        continue;
      }
      if (!file) return { matched: false, reason: 'server_content_mismatch', path };
      if (typeof expected.content === 'string') {
        if (file.content !== expected.content) return { matched: false, reason: 'server_content_mismatch', path };
      } else {
        if (typeof file.contentBase64 !== 'string') return { matched: false, reason: 'server_binary_unavailable', path };
        if (expected.contentBase64 !== undefined) {
          if (file.contentBase64.replace(/\s/g, '') !== expected.contentBase64) return { matched: false, reason: 'server_content_mismatch', path };
        } else {
          const hash = await binaryDigest(file.contentBase64);
          if (!hash) return { matched: false, reason: 'binary_digest_unavailable', path };
          if (hash !== expected.sha256) return { matched: false, reason: 'server_content_mismatch', path };
        }
      }
    }
    return { matched: true };
  }

  // A save can land seconds after the first ZIP read, and a slow server export
  // needs time to recover, so later reads wait first. A pause that would leave
  // less than SAVE_CHECK_MIN_READ_MS of the deadline is skipped. Returns the
  // pause waited, 0 when none.
  const SAVE_CHECK_PAUSE_MS = Object.freeze([0, 2000, 5000]);
  const SAVE_CHECK_MIN_READ_MS = 1000;

  async function pauseBeforeSaveRead(attempt, deadline, options) {
    const pauseMs = SAVE_CHECK_PAUSE_MS[attempt] || 0;
    const now = options.now || Date.now;
    if (!pauseMs || deadline - now() - pauseMs < SAVE_CHECK_MIN_READ_MS) return 0;
    const delay = options.delay || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    await delay(pauseMs);
    return pauseMs;
  }

  async function confirmPostWriteSave(options = {}) {
    const { applied, project, runProjectId, assertCurrent, readSaveState, readSnapshot } = options;
    if (!runProjectId || typeof assertCurrent !== 'function') {
      return { verification: { ok: false, state: 'unavailable', signal: 'context_missing' } };
    }
    const now = options.now || Date.now;
    const deadline = now() + 90000;
    const attempts = [];
    const isInterruption = error => ['codex_cancelled', 'aborted_project_changed', 'editor_project_id_unavailable'].includes(error?.code)
      || error?.name === 'AbortError';
    const probe = async duration => {
      assertCurrent();
      try {
        const result = await readSaveState({ deadlineMs: Math.max(0, Math.min(duration, deadline - now())), requirePositiveSignal: true });
        assertCurrent();
        return result || { ok: false, state: 'unavailable', signal: 'unavailable' };
      } catch (error) {
        if (isInterruption(error)) throw error;
        assertCurrent();
        return { ok: false, state: 'unavailable', signal: 'unavailable', reason: String(error?.message || error).slice(0, 800) };
      }
    };
    const expectations = buildSavedWritebackExpectations(applied, project);
    const targets = missingEditImages(applied, project, runProjectId);
    assertCurrent();
    if (!targets.size && !getAppliedEntries(applied).length) return { verification: { ok: false, state: 'not_checked' } };
    const receiptsMatch = await receiptsConfirmExpectedFiles(applied, expectations, runProjectId);
    assertCurrent();
    const primary = receiptsMatch ? { ok: true, state: 'verified_saved', source: 'server-receipts' } : await probe(1500);
    const confirmed = primary.ok === true && primary.state === 'verified_saved';
    // An indicator or a sibling's receipt proves nothing about a missing edit.
    // Reuse ordinary save reads, or perform just one read if none were needed.
    const maxReads = !confirmed && expectations.expected.size && !expectations.unsupported.length ? 3 : targets.size ? 1 : 0;
    let reconciliation;
    let lastReason = '';
    if (primary.signal !== 'offline') {
      for (let attempt = 0; attempt < maxReads && deadline - now() > SAVE_CHECK_MIN_READ_MS; attempt++) {
        const pauseMs = await pauseBeforeSaveRead(attempt, deadline, options);
        assertCurrent();
        // The read's ZIP timing, kept as returned for the diagnostics export,
        // also when the snapshot itself was unavailable.
        let snapshot;
        const timing = () => {
          const zipTiming = snapshot?.capabilities?.diagnostics?.zipTiming;
          return zipTiming ? { zipTiming } : {};
        };
        try {
          snapshot = await readSnapshot({
            force: true, maxAgeMs: 0, zipOnly: true, serverOnly: true,
            includeBinaryFiles: true, allowEditorNavigation: false, requireFullProject: true,
            zipTimeoutMs: Math.max(1, Math.min(30000, deadline - now())),
            saveCheckId: String(now()) + '-' + attempt + '-' + Math.random().toString(36).slice(2, 8)
          });
          assertCurrent();
          // A later unavailable ZIP cannot erase files examined successfully.
          // A newer authoritative ZIP supersedes the earlier comparison.
          if (targets.size && isServerSnapshot(snapshot, runProjectId) && snapshot.capabilities.pathIdentityComplete !== false) {
            reconciliation = reconcileMissingEdits(applied, targets, snapshot);
          }
          const combined = reconciliation ? buildSavedWritebackExpectations(reconciliation.applyResult, project) : expectations;
          const match = await matchSavedWritebackSnapshot(snapshot, combined, runProjectId);
          assertCurrent();
          attempts.push({ attempt: attempt + 1, result: match.matched ? 'matched' : match.reason, path: match.path || '',
            pauseMs, ...timing() });
          if (match.matched) return {
            verification: { ok: true, state: 'verified_saved', source: 'overleaf-zip', recovered: true,
              primary: { state: primary.state, signal: primary.signal, reason: primary.reason }, attempts },
            snapshot, ...reconciliation
          };
          lastReason = match.reason;
        } catch (error) {
          if (isInterruption(error)) throw error;
          assertCurrent();
          lastReason = String(error?.message || error).slice(0, 800);
          attempts.push({ attempt: attempt + 1, result: 'snapshot_unavailable', reason: lastReason, pauseMs, ...timing() });
        }
      }
    }
    if (targets.size && !getAppliedEntries(applied).length && !reconciliation?.recoveredEdits.length) {
      return { verification: { ok: false, state: 'not_checked', attempts }, ...reconciliation };
    }
    if (confirmed) return { verification: { ...primary, source: receiptsMatch ? 'server-receipts' : 'save-indicator',
      ...(attempts.length ? { attempts } : {}) }, ...reconciliation };
    const final = primary.signal === 'offline' ? primary : await probe(2000);
    if (final.ok === true && final.state === 'verified_saved') {
      return { verification: { ...final, source: 'save-indicator', recovered: true, attempts }, ...reconciliation };
    }
    return { ...reconciliation, verification: {
      ok: false, state: final.state === 'unavailable' ? 'unavailable' : 'unknown_timeout',
      signal: final.signal || primary.signal || 'unavailable',
      reason: final.reason || primary.reason || 'No positive save evidence was available.',
      recoveryReason: lastReason || (expectations.unsupported.length ? 'expected_content_unavailable' : ''),
      attempts
    } };
  }

  async function buildMirrorWritebackConfirmation(applied = {}) {
    const entries = Array.isArray(applied.applied) ? applied.applied : [];
    if (!entries.length) return null;
    const postImages = new Map();
    for (const entry of entries) {
      const operation = entry?.operation, result = entry?.result;
      if (operation?.type !== 'edit' || typeof operation.path !== 'string' || !operation.path || result?.ok !== true
        || result.verified !== true || typeof result.verifiedContent !== 'string') return null;
      // Several edits can target one file; the last verified readback is its post-image.
      postImages.set(operation.path, result.verifiedContent);
    }
    try {
      const expectedFiles = [];
      for (const [path, content] of postImages) {
        const sha256 = await textDigest(content);
        if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
        expectedFiles.push({ path, sha256 });
      }
      return { paths: expectedFiles.map(file => file.path), expectedFiles };
    } catch (_error) {
      return null; // No digest evidence: use the authoritative snapshot fallback.
    }
  }

  async function bytesDigest(bytes) {
    if (!globalThis.crypto?.subtle) return '';
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function textDigest(content) {
    return typeof TextEncoder === 'function' ? bytesDigest(new TextEncoder().encode(content)) : '';
  }

  async function binaryDigest(contentBase64) {
    if (typeof contentBase64 !== 'string' || typeof atob !== 'function') return '';
    let bytes;
    try { bytes = Uint8Array.from(atob(contentBase64.replace(/\s/g, '')), value => value.charCodeAt(0)); }
    catch (_error) { return ''; }
    return bytesDigest(bytes);
  }

  async function receiptsConfirmExpectedFiles(applied, expectations, projectId) {
    if (!expectations.expected.size || expectations.unsupported.length) return false;
    const entries = getAppliedEntries(applied);
    for (const [path, expected] of expectations.expected) {
      if (typeof expected.content !== 'string') return false;
      const receipt = [...entries].reverse().find(entry => entry.operation?.path === path)?.result?.saveReceipt;
      if (receipt?.v !== 1 || receipt.source !== 'overleaf-zip' || receipt.projectId !== projectId
        || receipt.path !== path || !Number.isFinite(Date.parse(receipt.verifiedAt || ''))
        || !/^[a-f0-9]{64}$/.test(receipt.sha256 || '') || receipt.sha256 !== await textDigest(expected.content)) return false;
    }
    return true;
  }

  async function buildSaveCheck(applied, project, owner) {
    const expectations = buildSavedWritebackExpectations(applied, project);
    if (expectations.unsupported.length) return null;
    const files = [];
    for (const [path, expected] of expectations.expected) {
      if (expected.absent) files.push({ path, absent: true });
      else if (typeof expected.content === 'string') {
        const sha256 = await textDigest(expected.content);
        if (!sha256) return null;
        files.push({ path, sha256, kind: 'text' });
      } else {
        const sha256 = expected.sha256 || await binaryDigest(expected.contentBase64);
        if (!sha256) return null;
        files.push({ path, sha256, kind: 'binary' });
      }
    }
    return files.length ? { ...owner, v: 1, files } : null;
  }

  async function confirmSaveCheck(check, options) {
    if (!check?.projectId || !Array.isArray(check.files) || !check.files.length
      || check.files.some(file => !file?.path || (file.absent !== true && !/^[a-f0-9]{64}$/i.test(file.sha256 || '')))) {
      return { ok: false, state: 'unavailable', reason: 'expected_content_unavailable' };
    }
    const now = options.now || Date.now, deadline = now() + 90000;
    let reason = 'server_snapshot_unavailable';
    for (let attempt = 0; attempt < 3 && now() < deadline; attempt++) {
      await pauseBeforeSaveRead(attempt, deadline, options);
      options.assertCurrent();
      let snapshot;
      try {
        snapshot = await options.readSnapshot({ force: true, maxAgeMs: 0, zipOnly: true, serverOnly: true,
          includeBinaryFiles: true, allowEditorNavigation: false, requireFullProject: true,
          zipTimeoutMs: Math.min(30000, Math.max(1, deadline - now())), saveCheckId: String(now()) + '-' + attempt });
      } catch (error) {
        if (['codex_cancelled', 'aborted_project_changed', 'editor_project_id_unavailable'].includes(error?.code)
          || error?.name === 'AbortError') throw error;
        options.assertCurrent();
        continue;
      }
      options.assertCurrent();
      if (snapshot?.ok === false || snapshot?.id !== check.projectId
        || snapshot.capabilities?.fullProjectSnapshot !== true
        || snapshot.capabilities?.method !== 'overleaf-zip' || !Array.isArray(snapshot.files)) continue;
      const files = new Map(snapshot.files.map(file => [file.path, file]));
      let matched = true;
      for (const expected of check.files) {
        const file = files.get(expected.path);
        if (expected.absent) { if (file || snapshot.capabilities.skipped?.length) matched = false; continue; }
        if (!file || file.source !== 'overleaf-zip') { matched = false; continue; }
        const kind = typeof file.content === 'string' ? 'text'
          : typeof file.contentBase64 === 'string' ? 'binary' : '';
        if (!kind || (expected.kind && expected.kind !== kind)) { matched = false; continue; }
        const hash = kind === 'binary' ? await binaryDigest(file.contentBase64) : await textDigest(file.content);
        if (!hash || hash !== expected.sha256.toLowerCase()) matched = false;
      }
      options.assertCurrent();
      if (matched) return { ok: true, state: 'verified_saved', source: 'overleaf-zip' };
      reason = 'server_content_mismatch';
    }
    return { ok: false, state: 'unknown_timeout', reason };
  }

  return {
    confirmPostWriteSave,
    buildMirrorWritebackConfirmation,
    buildSaveCheck,
    confirmSaveCheck,
    buildSavedWritebackExpectations,
    matchSavedWritebackSnapshot,
    buildSyncApplyOperations,
    computeSingleTextPatch,
    formatUnsupportedLocalChangeSummary,
    formatUnsupportedLocalChangeReason,
    getAppliedOperationPaths,
    getAppliedSyncChanges,
    getSyncChangePatches,
    mergeVerifiedAppliedFiles,
    normalizeTextPatches
  };
});
