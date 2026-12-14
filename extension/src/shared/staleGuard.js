(function initStaleGuard(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./projectFiles'));
  } else {
    root.CodexOverleafStaleGuard = factory(root.CodexOverleafProjectFiles);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function staleGuardFactory(ProjectFiles) {
  'use strict';

  const DOCUMENT_PROVENANCE_OTHER_MIN = 0.9;
  const DOCUMENT_PROVENANCE_CLAIMED_MAX = 0.5;
  const DOCUMENT_PROVENANCE_EDGE_LIMIT = 64 * 1024;

  function assessDocumentProvenance(input = {}) {
    const { path, projectId, documentIdentity } = input || {};
    if (documentIdentity !== undefined) {
      const valid = documentIdentity && typeof documentIdentity === 'object' && !Array.isArray(documentIdentity)
        && documentIdentity.version === 1 && documentIdentity.source === 'cm-ranges-v1'
        && typeof projectId === 'string' && projectId.length > 0 && documentIdentity.projectId === projectId
        && typeof path === 'string' && path.length > 0 && documentIdentity.path === path
        && typeof documentIdentity.documentId === 'string' && typeof documentIdentity.targetDocumentId === 'string'
        && /^[a-f0-9]{24}$/.test(documentIdentity.documentId)
        && /^[a-f0-9]{24}$/.test(documentIdentity.targetDocumentId)
        && documentIdentity.documentId === documentIdentity.targetDocumentId;
      return valid ? { ok: true, identityState: 'match' }
        : { ok: false, code: 'document_identity_mismatch', identityState: 'mismatch' };
    }
    try {
      const { path, text, references } = input || {};
      if (typeof text !== 'string' || !references) return { ok: true, identityState: 'fallback' };
      const entries = references instanceof Map ? references : Object.entries(references);
      const claimed = references instanceof Map ? references.get(path)
        : Object.prototype.hasOwnProperty.call(references, path) ? references[path] : undefined;
      if (text === claimed) return { ok: true, identityState: 'fallback' };
      let matchedPath, bestScore = -1;
      for (const [otherPath, reference] of entries) {
        if (otherPath === path || typeof reference !== 'string') continue;
        if (text === reference) return { ok: false, code: 'document_identity_mismatch', identityState: 'fallback', matchedPath: otherPath };
        const score = documentSimilarity(text, reference);
        if (score > bestScore) { bestScore = score; matchedPath = otherPath; }
      }
      if (bestScore >= DOCUMENT_PROVENANCE_OTHER_MIN
        && (typeof claimed !== 'string' || documentSimilarity(text, claimed) < DOCUMENT_PROVENANCE_CLAIMED_MAX)) {
        return { ok: false, code: 'document_identity_mismatch', identityState: 'fallback', matchedPath };
      }
    } catch (_error) {
      // Unavailable references supply no contradictory evidence.
    }
    return { ok: true, identityState: 'fallback' };
  }

  // Shared prefix + non-overlapping suffix / longer length. For large files,
  // sample at most 64 Ki UTF-16 units at each edge and cap the denominator at
  // twice that limit. Exact equality above still compares the complete text.
  // No token arrays or quadratic diff: total work is O(total reference text),
  // with bounded per-reference similarity work and constant auxiliary memory.
  function documentSimilarity(left, right) {
    const length = Math.min(left.length, right.length);
    let prefix = 0, suffix = 0;
    while (prefix < Math.min(length, DOCUMENT_PROVENANCE_EDGE_LIMIT) && left[prefix] === right[prefix]) prefix++;
    while (suffix < Math.min(length - prefix, DOCUMENT_PROVENANCE_EDGE_LIMIT)
      && left[left.length - suffix - 1] === right[right.length - suffix - 1]) suffix++;
    const denominator = Math.min(Math.max(left.length, right.length), 2 * DOCUMENT_PROVENANCE_EDGE_LIMIT);
    return denominator ? (prefix + suffix) / denominator : 1;
  }

  function buildBaseFileLookup(files) {
    if (!Array.isArray(files) || files.length === 0) {
      return null;
    }

    const lookup = new Map();
    for (const file of files) {
      if (typeof file?.path === 'string') {
        const path = normalizePath(file.path);
        if (path) {
          // Patch offsets refer to this exact UTF-16 string. Normalize only
          // for comparisons, never discard the source coordinate system.
          lookup.set(path, String(file.content ?? ''));
        }
      }
    }
    return lookup.size ? lookup : null;
  }

  function checkOperationFreshness(operation, currentContent, baseFileLookup, options = {}) {
    if (operation?.type !== 'edit' || (!baseFileLookup && !options.retryReplay)) return { ok: true };
    const filePath = normalizePath(operation.path);
    const base = baseFileLookup?.get(filePath);
    if (!filePath || typeof base !== 'string') return options.retryReplay ? staleSourceChanged(filePath, true) : missingBaseFile(filePath);
    const patches = Array.isArray(operation.patches) ? operation.patches : [];
    const canConfirm = !options.noTraceUndo && typeof currentContent === 'string' && typeof options.patchedBase === 'string'
      && !patches.some(patch => splitsCodePoint(base, patch?.from) || splitsCodePoint(base, patch?.to));
    if (options.retryReplay) {
      if (canConfirm && currentContent === options.patchedBase) return { ok: true, alreadyPresent: true };
      return !options.confirmOnly && currentContent === base ? { ok: true } : staleSourceChanged(filePath, true);
    }
    const baseContent = normalizeText(base);
    const current = normalizeText(currentContent);
    if (canConfirm && patches.length && (currentContent === options.patchedBase
      || (current !== baseContent && current === normalizeText(options.patchedBase)))) {
      return { ok: true, alreadyPresent: true };
    }
    if (current !== baseContent) {
      if (patches.length) {
        const preparedPatches = prepareOperationPatches(operation, currentContent, baseFileLookup, options);
        if (preparedPatches.ok) return { ok: true, reconciled: true, strategy: 'change-envelope', preparedPatches };
      }
      return staleSourceChanged(filePath);
    }

    return { ok: true };
  }

  function missingBaseFile(filePath) {
    return {
      ok: false,
      code: 'missing_base_file',
      reasonKey: 'missingBaseFile',
      reasonParams: { filePath },
      reason: `${filePath || '这个文件'} 在任务开始时没有被 Codex 读到。Codex 没有覆盖它；请刷新项目内容后重试。`
    };
  }

  function staleSourceChanged(filePath, retryReplay = false) {
    return {
      ok: false,
      code: retryReplay ? 'stale_source_changed' : 'stale_snapshot',
      reasonKey: retryReplay ? 'retrySourceChanged' : 'staleSnapshot',
      reasonParams: retryReplay ? { file: filePath } : { filePath },
      reason: retryReplay ? `${filePath} 自上次同步失败后已被修改，未重复写入。请重新运行任务。`
        : `${filePath} 在任务执行期间被你或协作者改过，Codex 没有覆盖它。请查看差异后重试。`
    };
  }

  // Rebase only ranges wholly in a common prefix/suffix. All patches use the
  // same envelope before any of them are applied to the editor.
  function prepareOperationPatches(operation, currentContent, baseFileLookup, options = {}) {
    const path = normalizePath(operation?.path), base = baseFileLookup?.get(path);
    if (options.retryReplay && (options.confirmOnly || typeof base !== 'string' || base !== currentContent)) {
      return staleSourceChanged(path, true);
    }
    if (baseFileLookup && (!path || typeof base !== 'string')) return missingBaseFile(path);
    const current = String(currentContent ?? '');
    const envelope = typeof base === 'string' ? changedEnvelope(normalizeText(base), normalizeText(current)) : null;
    if (envelope && options.noTraceUndo === true) envelope.allowAdjacentRanges = true;
    if (envelope && Array.isArray(operation.patches) && operation.patches.some(patch =>
      splitsCodePoint(base, patch?.from) || splitsCodePoint(base, patch?.to))) return staleSourceChanged(path);
    const prepared = mapOperationPatches(operation, current, baseFileLookup, envelope);
    return !prepared.ok && envelope ? staleSourceChanged(path) : prepared;
  }

  function splitsCodePoint(text, offset) {
    return text.codePointAt(offset - 1) > 0xffff;
  }

  function changedEnvelope(base, current) {
    if (base === current) return null;
    let prefix = 0, suffix = 0;
    while (prefix < base.length && prefix < current.length && base[prefix] === current[prefix]) prefix++;
    if (splitsCodePoint(base, prefix) || splitsCodePoint(current, prefix)) prefix--;
    while (suffix < base.length - prefix && suffix < current.length - prefix
      && base[base.length - suffix - 1] === current[current.length - suffix - 1]) suffix++;
    if (splitsCodePoint(base, base.length - suffix) || splitsCodePoint(current, current.length - suffix)) suffix--;
    return { prefix, end: base.length - suffix, delta: current.length - base.length };
  }

  function mapEnvelopeRange(from, to, envelope, insertion = from === to) {
    if (!envelope) return { from, to };
    if ((insertion || !envelope.allowAdjacentRanges) && (to === envelope.prefix || from === envelope.end)) return null;
    if (to <= envelope.prefix) return { from, to };
    if (from >= envelope.end) return { from: from + envelope.delta, to: to + envelope.delta };
    return null;
  }

  function adjacentCopies(text, start, end, unit) {
    let count = 0;
    for (let offset = start; offset >= unit.length && text.endsWith(unit, offset); offset -= unit.length) count++;
    for (let offset = end; text.startsWith(unit, offset); offset += unit.length) count++;
    return count;
  }

  function sharesChange(text, prefix, end, unit) {
    if (prefix >= end) return false;
    const padding = unit.length - 1;
    return text.slice(Math.max(0, prefix - padding), end + padding).includes(unit);
  }

  function lineRange(text, from, to) {
    const start = from ? text.lastIndexOf('\n', from - 1) + 1 : 0;
    const newline = text.indexOf('\n', to);
    return { start, end: newline < 0 ? text.length : newline + 1 };
  }

  function sharesChangedLine(text, prefix, end, lines, target) {
    if (prefix >= end) return false;
    let start = prefix ? text.lastIndexOf('\n', prefix - 1) + 1 : 0;
    while (start < end) {
      const newline = text.indexOf('\n', start);
      if ((start < target.start || start >= target.end) && lines.has(text.slice(start, newline < 0 ? text.length : newline))) return true;
      if (newline < 0) break;
      start = newline + 1;
    }
    return false;
  }

  function ambiguousRebase(base, current, envelope, from, mappedFrom, expected, insert) {
    const change = changedEnvelope(expected, insert);
    if (!change) return false;
    const removed = expected.slice(change.prefix, change.end);
    const added = insert.slice(change.prefix, change.end + change.delta);
    const lines = new Set();
    for (const unit of [removed, added]) {
      if (!unit) continue;
      if (adjacentCopies(base, from + change.prefix, from + change.end, unit)
        !== adjacentCopies(current, mappedFrom + change.prefix, mappedFrom + change.end, unit)) return true;
      if (unit.trim() && (sharesChange(base, envelope.prefix, envelope.end, unit)
        || sharesChange(current, envelope.prefix, envelope.end + envelope.delta, unit))) return true;
      if (unit.includes('\n')) for (const line of unit.split('\n')) if (line.trim()) lines.add(line);
    }
    const to = from + expected.length;
    const original = lineRange(base, from, to), mapped = lineRange(current, mappedFrom, mappedFrom + expected.length);
    const before = base.slice(original.start, original.end).split('\n');
    const after = (base.slice(original.start, from) + insert + base.slice(to, original.end)).split('\n');
    while (before.length && before.at(-1) === after.at(-1)) {
      before.pop();
      after.pop();
    }
    let first = 0;
    while (first < before.length && before[first] === after[first]) first++;
    for (const line of [...before.slice(first), ...after.slice(first)]) if (line.trim()) lines.add(line);
    for (const line of lines) {
      const unit = line + '\n';
      if (adjacentCopies(base, original.start, original.end, unit)
        !== adjacentCopies(current, mapped.start, mapped.end, unit)) return true;
    }
    return sharesChangedLine(base, envelope.prefix, envelope.end, lines, original)
      || sharesChangedLine(current, envelope.prefix, envelope.end + envelope.delta, lines, mapped);
  }

  // Historical checkpoints already refer to observed applied offsets. This
  // compatibility converter never authorizes a new forward write or rebase.
  function prepareStoredInversePatches(operation, currentContent, baseFileLookup) {
    return mapOperationPatches(operation, currentContent, baseFileLookup, null);
  }

  // Logical LF offsets bridge raw Native and editor coordinates. Expand split
  // CRLF edges before dispatch; keep unchanged editor line endings intact.
  function mapOperationPatches(operation, currentContent, baseFileLookup, envelope) {
    const patches = Array.isArray(operation?.patches) ? operation.patches : [];
    const current = String(currentContent ?? '');
    const path = normalizePath(operation?.path);
    const base = baseFileLookup?.get(path);
    if (!patches.length || typeof base !== 'string' || base === current) {
      return { ok: true, patches };
    }
    const baseMap = lineEndingMap(base);
    const currentMap = lineEndingMap(current);
    const forwardRebase = envelope && !envelope.allowAdjacentRanges;
    const logicalBase = forwardRebase ? normalizeText(base) : '';
    const logicalCurrent = forwardRebase ? normalizeText(current) : '';
    function mapPatch(from, to, patch) {
      const logicalFrom = baseMap.toLogical(from);
      const range = mapEnvelopeRange(logicalFrom, baseMap.toLogical(to), envelope, from === to);
      if (range && forwardRebase && ambiguousRebase(logicalBase, logicalCurrent, envelope, logicalFrom, range.from,
        normalizeText(patch.expected), normalizeText(patch.insert))) return null;
      return range;
    }
    if (!baseMap.removed.length && !currentMap.removed.length) {
      if (!envelope) return { ok: true, patches };
      const mapped = [];
      let previousTo = 0;
      for (const patch of patches) {
        const from = Number(patch?.from), to = Number(patch?.to), expected = String(patch?.expected ?? '');
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < previousTo || to < from || to > base.length
          || base.slice(from, to) !== expected) return patchMappingFailure('stale_patch');
        previousTo = to;
        const range = mapPatch(from, to, patch);
        if (!range || current.slice(range.from, range.to) !== expected) return patchMappingFailure('stale_patch');
        mapped.push({ ...range, expected, insert: String(patch.insert ?? '') });
      }
      return { ok: true, patches: mapped };
    }

    const groups = [];
    let previousTo = 0;
    for (const patch of patches) {
      const from = Number(patch?.from), to = Number(patch?.to);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < previousTo || to < from || to > base.length) {
        return patchMappingFailure('invalid_patch');
      }
      if (base.slice(from, to) !== String(patch.expected ?? '')) return patchMappingFailure('stale_patch');
      previousTo = to;
      // Check each patch boundary before CRLF expansion can merge it with
      // an adjacent range and hide an unsafe insertion or deletion.
      if (!mapPatch(from, to, patch)) {
        return patchMappingFailure('stale_patch');
      }
      // Expand only a split CRLF or a new pair formed across an edit edge.
      // Other neighbouring newlines belong to the editor and stay untouched.
      let start = from, end = to;
      const insert = String(patch.insert ?? '');
      if (base[from - 1] === '\r' && (base[from] === '\n' || insert.startsWith('\n') || (!insert && base[to] === '\n'))) start -= 1;
      if (base[to] === '\n' && (base[to - 1] === '\r' || insert.endsWith('\r') || (!insert && base[from - 1] === '\r'))) end += 1;
      const previous = groups[groups.length - 1];
      if (previous && start <= previous.end) {
        previous.end = Math.max(previous.end, end);
        previous.patches.push({ ...patch, from, to });
      } else groups.push({ start, end, patches: [{ ...patch, from, to }] });
    }

    const mapped = [], sourceChanges = [];
    for (const group of groups) {
      const range = mapEnvelopeRange(baseMap.toLogical(group.start), baseMap.toLogical(group.end), envelope);
      if (!range || range.from < 0 || range.to > currentMap.length) return patchMappingFailure('stale_patch');
      const from = currentMap.toRaw(range.from), to = currentMap.toRaw(range.to);
      const expected = current.slice(from, to);
      if (normalizeText(expected) !== normalizeText(base.slice(group.start, group.end))) {
        return patchMappingFailure('stale_patch');
      }
      let insert = base.slice(group.start, group.end);
      for (const patch of group.patches.slice().sort((left, right) => right.from - left.from)) {
        if (insert.slice(patch.from - group.start, patch.to - group.start) !== String(patch.expected ?? '')) {
          return patchMappingFailure('stale_patch');
        }
        insert = insert.slice(0, patch.from - group.start) + String(patch.insert ?? '') + insert.slice(patch.to - group.start);
      }
      sourceChanges.push({ from: group.start, to: group.end, insert });
      const sourceEnding = nearestLineEnding(base, group.start);
      const editorEnding = nearestLineEnding(current, from);
      if (sourceEnding && editorEnding && sourceEnding !== editorEnding) {
        insert = normalizeText(insert).replace(/\n/g, editorEnding);
      }
      // Leave equal surrounding text out of the dispatch/Track range.
      const { prefix, end, delta } = changedEnvelope(expected, insert) || { prefix: expected.length, end: expected.length, delta: 0 };
      mapped.push({ from: from + prefix, to: from + end, expected: expected.slice(prefix, end), insert: insert.slice(prefix, end + delta) });
    }
    let sourceContent = base;
    for (const patch of sourceChanges.reverse()) {
      sourceContent = sourceContent.slice(0, patch.from) + patch.insert + sourceContent.slice(patch.to);
    }
    return { ok: true, patches: mapped, ...(!envelope ? { sourceContent } : {}) };
  }

  function patchMappingFailure(code) {
    return { ok: false, code, reason: 'Codex 要修改的位置已经无法和当前 Overleaf 内容对齐，所以没有写入。请重新运行任务。' };
  }

  function lineEndingMap(text) {
    const removed = [];
    for (let index = 0; index < text.length - 1; index += 1) {
      if (text[index] === '\r' && text[index + 1] === '\n') removed.push(index);
    }
    function countBefore(offset, logical) {
      let low = 0, high = removed.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (removed[middle] - (logical ? middle : 0) < offset) low = middle + 1;
        else high = middle;
      }
      return low;
    }
    return { removed, length: text.length - removed.length,
      toLogical: offset => offset - countBefore(offset, false),
      toRaw: offset => offset + countBefore(offset, true) };
  }

  function nearestLineEnding(text, offset) {
    let newline = text.indexOf('\n', offset);
    if (newline < 0) newline = text.lastIndexOf('\n', offset - 1);
    return newline < 0 ? '' : text[newline - 1] === '\r' ? '\r\n' : '\n';
  }

  function updateExpectedFileContent(baseFileLookup, filePath, content) {
    const path = normalizePath(filePath);
    if (!baseFileLookup || !path) {
      return;
    }
    baseFileLookup.set(path, String(content ?? ''));
  }

  function removeExpectedFile(baseFileLookup, filePath) {
    const path = normalizePath(filePath);
    if (!baseFileLookup || !path) {
      return;
    }
    baseFileLookup.delete(path);
  }

  function moveExpectedFile(baseFileLookup, fromPath, toPath) {
    const from = normalizePath(fromPath);
    const to = normalizePath(toPath);
    if (!baseFileLookup || !from || !to) {
      return;
    }
    if (!baseFileLookup.has(from)) {
      return;
    }
    const content = baseFileLookup.get(from);
    baseFileLookup.delete(from);
    baseFileLookup.set(to, content);
  }

  function normalizeText(value) {
    return String(value ?? '').replace(/\r\n/g, '\n');
  }

  function normalizePath(value) {
    return ProjectFiles.normalizeSafeProjectPath(value);
  }

  return {
    assessDocumentProvenance,
    buildBaseFileLookup,
    checkOperationFreshness,
    prepareOperationPatches,
    prepareStoredInversePatches,
    updateExpectedFileContent,
    removeExpectedFile,
    moveExpectedFile,
    normalizePath
  };
});
