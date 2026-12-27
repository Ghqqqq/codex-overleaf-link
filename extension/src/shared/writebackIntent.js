(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./undoOperations'));
  else root.CodexOverleafModuleRegistry.define('WritebackIntent', ['UndoOperations'], factory);
})(typeof globalThis !== 'undefined' ? globalThis : window, function (Undo) {
  'use strict';
  const MAX_BYTES = 300 * 1024;
  const VERSION = 2;
  const types = new Set(['edit', 'create', 'delete', 'rename', 'move', 'binary-create', 'overwrite-binary']);
  const path = value => typeof value === 'string' && value && !value.startsWith('/')
    && !/^[A-Za-z]:/.test(value) && !value.replace(/\\/g, '/').split('/').some(part => !part || part === '.' || part === '..');
  function normalize(value) {
    if (!value || typeof value !== 'object' || !value.id || !value.projectId || !value.accountScopeId
      || !value.sessionId || !value.runId || !Array.isArray(value.operations) || value.operations.length > 100) return null;
    const operations = [];
    for (const input of value.operations) {
      if (!types.has(input?.type) || !path(input.path) || (input.to && !path(input.to))) return null;
      const op = { type: input.type, path: input.path };
      for (const key of ['to', 'content', 'replaceAll', 'find', 'replace', 'sha256', 'mimeType']) {
        if (typeof input[key] === 'string') op[key] = input[key];
      }
      if (Number.isSafeInteger(input.size)) op.size = input.size;
      if (input.moveProof !== undefined) {
        const proof = input.moveProof;
        if (input.type !== 'move' || proof?.v !== 1 || !['text', 'binary'].includes(proof.kind)
          || !/^[a-f0-9]{64}$/i.test(proof.sha256 || '')) return null;
        op.moveProof = { v: 1, kind: proof.kind, sha256: proof.sha256.toLowerCase() };
        if (proof.entityType !== undefined) {
          if (!['doc', 'file'].includes(proof.entityType)) return null;
          op.moveProof.entityType = proof.entityType;
        }
        for (const key of ['sourceEntityId', 'targetEntityId']) {
          if (proof[key] !== undefined) {
            if (typeof proof[key] !== 'string' || !proof[key] || proof[key].length > 160 || /[\0\r\n]/.test(proof[key])) return null;
            op.moveProof[key] = proof[key];
          }
        }
      }
      if (Array.isArray(input.patches)) {
        if (input.patches.length > 1000) return null;
        op.patches = input.patches.map(p => ({ from: p.from, to: p.to, expected: String(p.expected ?? ''), insert: String(p.insert ?? '') }));
        if (op.patches.some(p => !Number.isSafeInteger(p.from) || !Number.isSafeInteger(p.to) || p.from < 0 || p.to < p.from)) return null;
      }
      operations.push(op);
    }
    const paths = new Set(operations.flatMap(op => [op.path, op.to].filter(Boolean)));
    const baseFiles = (Array.isArray(value.baseFiles) ? value.baseFiles : [])
      .filter(file => paths.has(file?.path) && typeof file.content === 'string')
      .map(file => ({ path: file.path, content: file.content }));
    const result = { v: value.v === VERSION ? VERSION : 1, id: String(value.id).slice(0, 160), projectId: String(value.projectId).slice(0, 160),
      accountScopeId: String(value.accountScopeId).slice(0, 160), sessionId: String(value.sessionId).slice(0, 160),
      runId: String(value.runId).slice(0, 160), createdAt: String(value.createdAt || '').slice(0, 64),
      requireReviewing: value.requireReviewing === true, operations, baseFiles };
    if (typeof value.requestId === 'string') result.requestId = value.requestId.slice(0, 160);
    const size = typeof TextEncoder === 'function' ? new TextEncoder().encode(JSON.stringify(result)).length : JSON.stringify(result).length * 2;
    return size <= MAX_BYTES ? result : null;
  }
  function partitionRetry({ v, operations, baseFiles }) {
    if (v === VERSION) return { operations, baseFiles, withheld: [] };
    const withheld = new Map();
    const histories = new Map();
    for (const operation of operations) {
      const { path, type, patches, replaceAll, content } = operation;
      if (!histories.has(path)) histories.set(path, { seen: new Set() });
      const history = histories.get(path);
      const edit = patches?.length ? [...patches].sort((left, right) => left.from - right.from) : replaceAll;
      const payload = JSON.stringify([type, type === 'edit' ? edit : content]);
      if (type === 'edit' && history.previous === payload) continue;
      if (history.seen.has(payload)) withheld.set(path, operation);
      history.seen.add(payload);
      history.previous = payload;
    }
    return { operations: operations.filter(operation => !withheld.has(operation.path)),
      baseFiles: baseFiles.filter(file => !withheld.has(file.path)), withheld: [...withheld.values()] };
  }
  function expectedFiles(value) {
    return Undo.buildExpectedFilesAfterOperations({ files: value.baseFiles }, value.operations.filter(op => !op.type.includes('binary')));
  }
  function retainableSkip({ operation, result }, dependent) {
    const failure = result?.failure;
    if (result?.confirmOnly || failure?.changedDocument !== false || result.changedDocument === true
      || result.mayHaveMutated || failure.mayHaveMutated) return false;
    if (operation.type === 'delete') return failure.code === 'source_zip_unavailable';
    if (operation.type !== 'edit') return false;
    if (failure.stage === 'navigation' || failure.code === 'write_operation_failed') return true;
    // An unconfirmed editor identity is checked before any dispatch.
    if (failure.code === 'document_identity_mismatch' && failure.evidence?.writeStarted === false) return true;
    return dependent && failure.evidence?.writeStarted === false && (failure.code === 'prior_edit_failed'
      || (failure.code === 'stale_source_changed' && failure.operationType === 'retry-edit'));
  }
  function replayBase(preceding, originals) {
    let content = originals.length === 1 ? originals[0].content : undefined;
    for (const { operation, result } of preceding) {
      if (operation.type !== 'edit' || result?.ok !== true || result.verified !== true
        || typeof result.verifiedContent !== 'string') return;
      if (result.confirmOnly) {
        if (!result.alreadyPresent || result.verifiedContent !== content) return;
        continue;
      }
      if (typeof result.sourceContent === 'string') {
        content = result.sourceContent;
        continue;
      }
      if (operation.patches?.length && typeof content === 'string') {
        const applied = Undo.applyTextPatches(content, operation.patches);
        if (!applied.ok || applied.text !== result.verifiedContent) return;
      } else if (operation.patches?.length || operation.replaceAll !== result.verifiedContent) return;
      content = result.verifiedContent;
    }
    return content;
  }
  function remainingEdits(receipt, files = []) {
    const skipped = (receipt.skipped || []).filter(entry => entry.operation?.path)
      .sort((left, right) => left.operation.sequence - right.operation.sequence);
    const bases = new Map();
    for (const path of new Set(skipped.map(entry => entry.operation.path))) {
      const touchesPath = entry => entry.operation?.path === path || entry.operation?.to === path;
      const preceding = (receipt.applied || []).filter(touchesPath);
      const remaining = skipped.filter(touchesPath);
      if (!remaining.every((entry, index) => retainableSkip(entry, index > 0 && remaining[0].operation.type === 'edit'))) continue;
      const ordered = [...preceding, ...remaining].map(entry => entry.operation);
      if (ordered.length > 1 && ordered.some(({ sequence }, index) => !Number.isSafeInteger(sequence)
        || (index > 0 && sequence <= ordered[index - 1].sequence))) continue;
      const content = replayBase(preceding, files.filter(file => file?.path === path));
      if (typeof content === 'string') bases.set(path, content);
    }
    return { baseFiles: [...bases].map(([path, content]) => ({ path, content })),
      operations: skipped.map(entry => entry.operation).filter(operation => bases.has(operation.path)) };
  }
  function normalizeSaveCheck(value) {
    if (!value?.projectId || !value.accountScopeId || !value.sessionId || !value.runId
      || !Array.isArray(value.files) || value.files.length > 1000) return null;
    const files = [];
    for (const file of value.files) {
      if (!path(file?.path)) return null;
      if (file.absent === true) files.push({ path: file.path, absent: true });
      else if (/^[a-f0-9]{64}$/i.test(file.sha256 || '')) {
        if (file.kind !== undefined && !['text', 'binary'].includes(file.kind)) return null;
        files.push({ path: file.path, sha256: file.sha256.toLowerCase(),
          ...(file.kind ? { kind: file.kind } : {}) });
      }
      else return null;
    }
    return files.length ? { v: 1, projectId: String(value.projectId).slice(0, 160),
      accountScopeId: String(value.accountScopeId).slice(0, 160), sessionId: String(value.sessionId).slice(0, 160),
      runId: String(value.runId).slice(0, 160), createdAt: String(value.createdAt || '').slice(0, 64), files } : null;
  }
  return { normalize, normalizeSaveCheck, expectedFiles, remainingEdits, partitionRetry, MAX_BYTES, VERSION };
});
