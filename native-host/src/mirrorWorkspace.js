'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getHomeDir } = require('./nativeHostPlatform');
const { assertProjectPathsForPlatform } = require('./projectPathPlatform');
const { isTextProjectPath } = require('../../extension/src/shared/projectFiles');
const { assessDocumentProvenance } = require('../../extension/src/shared/staleGuard');

const BASELINE_FILE = 'baseline.json';
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_BINARY_FILE_BYTES = 10 * 1024 * 1024;
const NATIVE_OUTPUT_LIMIT_BYTES = 1024 * 1024;
const SAFE_INLINE_BINARY_CHANGE_BYTES = 512 * 1024;
const SAFE_NATIVE_RESPONSE_PAYLOAD_BYTES = NATIVE_OUTPUT_LIMIT_BYTES - (64 * 1024);
const TURN_ATTACHMENTS_DIR = '.codex-overleaf-attachments';
// Page/editor records are a partial view, including in mirrors written by older
// versions that incorrectly promoted them to a full project snapshot.
const PAGE_SNAPSHOT_METHODS = new Set([
  'overleaf-doc-fetch-lightweight', 'overleaf-doc-fetch',
  'page-text-files-lightweight', 'open-file-tree-text-files',
  'active-editor-lightweight', 'active-editor'
]);
// Control plane for the parallel-subagents broker (v1.6). Lives inside the
// workspace so the sandboxed model can write jobs, but is excluded from the
// mirror scan so queue/result/log files can never enter Overleaf writeback.
const SUBAGENT_QUEUE_DIR = '.codex-overleaf-subagents';

const CASE_INSENSITIVE_DIR_CACHE = new Map();

function isCaseInsensitiveFilesystem(rootDir, platform = process.platform) {
  if (platform === 'win32') return true;
  const fallback = platform === 'darwin';
  let directory = path.resolve(rootDir || '.');
  while (!fs.existsSync(directory)) {
    const parent = path.dirname(directory);
    if (parent === directory) return fallback;
    directory = parent;
  }
  try {
    if (!fs.statSync(directory).isDirectory()) directory = path.dirname(directory);
    const resolvedDir = fs.realpathSync(directory);
    if (CASE_INSENSITIVE_DIR_CACHE.has(resolvedDir)) {
      return CASE_INSENSITIVE_DIR_CACHE.get(resolvedDir);
    }
    const name = `.codex-case-probe-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
    const target = path.join(resolvedDir, name);
    fs.writeFileSync(target, '', { flag: 'wx' });
    let caseInsensitive;
    try {
      caseInsensitive = fs.existsSync(path.join(resolvedDir, name.toUpperCase()));
    } finally {
      fs.rmSync(target, { force: true });
    }
    if (CASE_INSENSITIVE_DIR_CACHE.size >= 64) CASE_INSENSITIVE_DIR_CACHE.clear();
    CASE_INSENSITIVE_DIR_CACHE.set(resolvedDir, caseInsensitive);
    return caseInsensitive;
  } catch (_error) {
    return fallback;
  }
}

function getProjectMirror(projectId, options = {}) {
  const rootDir = path.resolve(options.rootDir || getDefaultMirrorRoot(options));
  const projectKey = normalizeProjectKey(projectId);
  const projectRoot = path.join(rootDir, projectKey);
  return {
    projectKey,
    projectRoot,
    workspacePath: path.join(projectRoot, 'workspace'),
    metadataPath: path.join(projectRoot, 'metadata'),
    baselinePath: path.join(projectRoot, 'metadata', BASELINE_FILE)
  };
}

function getDefaultMirrorRoot(options = {}) {
  return path.join(getHomeDir(options), '.codex-overleaf', 'projects');
}

async function syncOverleafToMirror({ projectId, project, rootDir, evidenceProjectId }) {
  const fullSnapshotStartedAt = new Date().toISOString();
  const mirror = getProjectMirror(projectId, { rootDir });
  const normalized = normalizeProjectFilesDetailed(project?.files || []);
  const files = normalized.files;
  const previous = readBaseline(mirror.baselinePath);
  // Page already admits evidence-free snapshot text against its own saved
  // references, which may no longer be present after editor/writeback merging.
  for (const file of project?.files || []) {
    if (file.kind === 'binary' || typeof file.content !== 'string') continue;
    if (file.documentIdentity !== undefined) {
      assertDocumentProvenance(file.path, file.content, undefined, file.documentIdentity,
        project?.id !== undefined && project.id !== evidenceProjectId ? undefined : evidenceProjectId);
    }
  }
  const fullProjectSnapshot = project?.capabilities?.fullProjectSnapshot !== false;
  const skippedFiles = resolveUnreadSnapshotFiles(project, normalized, previous, fullProjectSnapshot);
  // Runtime platform is authoritative; request fields cannot opt out of this check.
  const incomingPaths = new Set(files.map(file => file.path));
  const retainedBaselinePaths = fullProjectSnapshot ? [] : [
    ...(previous.files || []).map(file => file.path),
    ...(previous.unreadFiles || []).map(file => file.path)
  ].filter(filePath => filePath && !incomingPaths.has(filePath));
  const caseInsensitive = isCaseInsensitiveFilesystem(path.dirname(mirror.projectRoot), process.platform);
  assertProjectPathsForPlatform(
    [...retainedBaselinePaths, ...files.map(file => file.path), ...skippedFiles.map(file => file.path)],
    process.platform,
    { caseInsensitive }
  );
  const unreadPaths = new Set(skippedFiles.map(file => file.path));
  const nextPaths = new Set([...files.map(file => file.path), ...unreadPaths]);
  if (fullProjectSnapshot) {
    const capabilities = project?.capabilities || {};
    // An optional editor overlay can fail while the ZIP still covers the project.
    const unexplainedContent = capabilities.contentComplete === false && (!unreadPaths.size
      || (Array.isArray(capabilities.skipped) ? capabilities.skipped : [])
        .some(file => !nextPaths.has(file?.path)
          && !(capabilities.method === 'overleaf-zip' && file?.source === 'active-editor')));
    if (capabilities.pathIdentityComplete === false || PAGE_SNAPSHOT_METHODS.has(capabilities.method) || unexplainedContent) {
      const error = new Error('A complete Overleaf project snapshot is required before replacing the local workspace.');
      error.code = 'mirror_sync_requires_full_project';
      throw error;
    }
  }
  const completeContents = fullProjectSnapshot && !unreadPaths.size;
  const previousCoverageUnknown = hasUnverifiedPageBaseline(previous);

  const mirrorRoot = path.dirname(mirror.projectRoot);
  assertSafeMirrorPathBeforeCreate(mirror.workspacePath, mirrorRoot);
  assertSafeMirrorPathBeforeCreate(mirror.metadataPath, mirrorRoot);
  fs.mkdirSync(mirror.workspacePath, { recursive: true });
  fs.mkdirSync(mirror.metadataPath, { recursive: true });
  assertSafeMirrorPathBeforeCreate(mirror.workspacePath, mirrorRoot);
  assertSafeMirrorPathBeforeCreate(mirror.metadataPath, mirrorRoot);

  if (fullProjectSnapshot) {
    const workspace = listWorkspaceEntries(mirror.workspacePath);
    // Overleaf has no links. A full reset unlinks agent-created ones without
    // touching their targets, so the writes below land in real directories.
    for (const linkPath of workspace.links) {
      unlinkWorkspaceLink(mirror.workspacePath, linkPath);
    }
    // Overleaf names never hold a backslash on disk (paths are normalized), so these are agent-made.
    for (const unsafePath of workspace.unsafeNames) {
      removeUnsafeWorkspaceEntry(mirror.workspacePath, unsafePath);
    }
    for (const filePath of workspace.files) {
      if (nextPaths.has(filePath)) {
        continue;
      }
      const target = resolveWorkspacePath(mirror.workspacePath, filePath);
      if (fs.existsSync(target)) {
        assertSafeWorkspaceTarget(mirror.workspacePath, target, filePath);
        fs.rmSync(target, { force: true });
        removeEmptyParents(path.dirname(target), mirror.workspacePath);
      }
    }
  }

  let writtenCount = 0;
  const previousByPath = new Map((previous.files || []).map(f => [f.path, f]));

  for (const file of files) {
    const target = resolveWorkspacePath(mirror.workspacePath, file.path);
    assertSafeWorkspaceTarget(mirror.workspacePath, target, file.path);
    const prev = previousByPath.get(file.path);
    const nextHash = hashProjectFile(file);
    if (prev && prev.hash === nextHash && workspaceFileMatchesBaseline(target, prev)) {
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeProjectFile(target, file);
    writtenCount++;
  }

  const now = new Date().toISOString();
  const nextBaselineFiles = fullProjectSnapshot
    ? [...files.map(file => buildBaselineFile(file)), ...(previous.files || []).filter(file => unreadPaths.has(file.path))]
    : mergePartialBaselineFiles(previous.files || [], files);

  writeBaseline(mirror.baselinePath, {
    ...previous,
    projectKey: mirror.projectKey,
    capturedAt: completeContents ? now : (previous.capturedAt || ''),
    ...(completeContents ? { fullSnapshotStartedAt } : {}),
    lastFullSyncAt: completeContents ? now : previous.lastFullSyncAt,
    lastPartialSyncAt: completeContents ? previous.lastPartialSyncAt : now,
    lastSyncSource: fullProjectSnapshot ? (project?.capabilities?.method || 'snapshot') : previous.lastSyncSource,
    otResyncRequired: !completeContents && previous.otResyncRequired === true,
    lastOtErrorCode: completeContents ? '' : previous.lastOtErrorCode || '',
    lastFileCount: files.length,
    dirty: unreadPaths.size > 0 || (!completeContents && (previous.dirty === true || previousCoverageUnknown)),
    dirtyReason: unreadPaths.size ? 'snapshot_content_unavailable' : completeContents ? ''
      : previousCoverageUnknown ? 'snapshot_inventory_unverified' : previous.dirtyReason || '',
    dirtyAt: unreadPaths.size ? now : completeContents ? '' : previous.dirtyAt || (previousCoverageUnknown ? now : ''),
    unreadFiles: skippedFiles,
    files: nextBaselineFiles
  });

  return {
    ...mirror,
    fileCount: files.length,
    writtenCount,
    skippedFiles,
    contentComplete: completeContents,
    partialSnapshot: !fullProjectSnapshot
  };
}

function hasUnverifiedPageBaseline(baseline) {
  return PAGE_SNAPSHOT_METHODS.has(baseline?.lastSyncSource);
}

// A ZIP skip establishes that a path exists, without establishing its current
// bytes. Keep its last known bytes/baseline, but never promote them to fresh.
function resolveUnreadSnapshotFiles(project, normalized, previous, fullProjectSnapshot) {
  const filesByPath = new Map();
  const candidates = [
    ...(fullProjectSnapshot ? [] : previous.unreadFiles || []),
    ...(Array.isArray(project?.capabilities?.skipped) ? project.capabilities.skipped : []),
    ...normalized.skippedFiles
  ];
  for (const file of candidates) {
    if (!['binary_file_too_large', 'binary_project_too_large'].includes(file?.reason) || typeof file.path !== 'string') continue;
    const filePath = normalizeRelativePath(file.path);
    filesByPath.set(filePath, { path: filePath, kind: 'binary', reason: file.reason,
      ...(Number.isFinite(Number(file.size)) && Number(file.size) >= 0 ? { size: Number(file.size) } : {}) });
  }
  for (const file of normalized.files) filesByPath.delete(file.path);
  return Array.from(filesByPath.values());
}

async function collectMirrorChanges({ projectId, rootDir }) {
  return (await collectMirrorChangesDetailed({ projectId, rootDir })).changes;
}

async function collectMirrorChangesDetailed({ projectId, rootDir, markDirtyReason = '' }) {
  const mirror = getProjectMirror(projectId, { rootDir });
  let baselineBytes = null;
  if (markDirtyReason) {
    // Mark before scanning so a collection that throws still forces a full
    // resync; an unchanged workspace gets its exact prior baseline back below.
    try { baselineBytes = fs.readFileSync(mirror.baselinePath); } catch { baselineBytes = null; }
    markMirrorDirty({ projectId, rootDir, reason: markDirtyReason });
  }
  const baseline = readBaseline(mirror.baselinePath);
  const baselineByPath = new Map((baseline.files || []).map(file => [file.path, file]));
  const unreadPaths = new Set((baseline.unreadFiles || []).map(file => file.path));
  const workspace = listWorkspaceEntries(mirror.workspacePath);
  const currentPaths = new Set(workspace.files);
  const currentByPath = new Map();
  const unsupportedChanges = [];
  // Fold only for baseline lookup and missing paths. A distinct spelling
  // in the workspace inventory may be a real file alongside the link.
  // Lowercasing can itself produce decomposed text (e.g. J + caron).
  const linkIdentity = filePath => filePath.normalize('NFC').toLowerCase().normalize('NFC');
  const linkKeys = workspace.links.map(linkIdentity);
  const isLinkedPath = (filePath, links) => links.some(link => filePath === link || filePath.startsWith(link + '/'));

  // A link is never followed. Paths at or below it are withheld, not deleted.
  for (const linkPath of workspace.links) {
    const linkKey = linkIdentity(linkPath);
    const previous = baselineByPath.get(linkPath)
      || (baseline.files || []).find(file => typeof file?.path === 'string' && linkIdentity(file.path) === linkKey);
    unsupportedChanges.push({ type: 'unsupported-local-file', path: linkPath, reason: 'mirror_symlink_unsupported',
      previousExists: Boolean(previous), previousKind: previous?.kind || '' });
  }
  // A name with a backslash is reported as is and never read.
  for (const unsafePath of workspace.unsafeNames) {
    unsupportedChanges.push({ type: 'unsupported-local-file', path: unsafePath, reason: 'unsupported_path_name',
      previousExists: false, previousKind: '' });
  }

  for (const filePath of currentPaths) {
    // Listing never descends into a link; this also holds if that ever changes.
    if (isLinkedPath(filePath, workspace.links)) {
      continue;
    }
    const previous = baselineByPath.get(filePath);
    const target = resolveWorkspacePath(mirror.workspacePath, filePath);
    const stat = fs.statSync(target);
    if (unreadPaths.has(filePath)) {
      if (!previous || !workspaceFileMatchesBaseline(target, previous)) {
        unsupportedChanges.push({ type: 'unsupported-local-file', path: filePath,
          reason: 'snapshot_content_unavailable', size: stat.size, previousExists: true,
          previousKind: previous?.kind || 'binary' });
      }
      continue;
    }
    if (isGeneratedArtifactPath(filePath, baselineByPath)) {
      if (!previous || !workspaceFileMatchesBaseline(target, previous)) {
        unsupportedChanges.push({
          type: 'unsupported-local-file',
          path: filePath,
          reason: 'generated_artifact',
          size: stat.size
        });
      }
      continue;
    }
    if (isSupportedBinaryAssetPath(filePath)) {
      if (stat.size > MAX_BINARY_FILE_BYTES) {
        unsupportedChanges.push({
          type: 'unsupported-local-file',
          path: filePath,
          reason: 'binary_file_too_large',
          size: stat.size,
          previousExists: Boolean(previous),
          previousKind: previous?.kind || ''
        });
        continue;
      }
      if (previous?.kind === 'binary') {
        const bytes = fs.readFileSync(target);
        if (hashBytes(bytes) === previous.hash) {
          continue;
        }
        currentByPath.set(filePath, {
          binary: true,
          sha256: hashBytes(bytes),
          size: stat.size,
          previous
        });
        continue;
      }
      if (!previous) {
        const bytes = fs.readFileSync(target);
        currentByPath.set(filePath, {
          binary: true,
          sha256: hashBytes(bytes),
          size: stat.size,
          previous
        });
        continue;
      }
    }
    if (previous?.kind === 'binary') {
      if (unsupportedBinaryMatchesBaseline(target, stat.size, previous)) {
        continue;
      }
      unsupportedChanges.push({
        type: 'unsupported-local-file',
        path: filePath,
        reason: 'unsupported_non_text_file',
        size: stat.size,
        previousExists: true,
        previousKind: 'binary',
        previousSize: previous.size
      });
      continue;
    }
    if (!previous) {
      const pageSupportsText = isTextProjectPath(filePath);
      if (!pageSupportsText || !isTextMirrorPath(filePath)) {
        unsupportedChanges.push({
          type: 'unsupported-local-file',
          path: filePath,
          reason: 'unsupported_non_text_file',
          ...(!pageSupportsText ? { detail: 'overleaf_text_type_unsupported' } : {}),
          size: stat.size
        });
        continue;
      }
    }
    const bytes = fs.readFileSync(target);
    try {
      currentByPath.set(filePath, UTF8_DECODER.decode(bytes));
    } catch {
      unsupportedChanges.push({
        type: 'unsupported-local-file', path: filePath, reason: 'unsupported_non_text_file',
        detail: 'invalid_utf8', size: stat.size, previousExists: Boolean(previous), previousKind: previous?.kind || ''
      });
    }
  }

  const changes = [];
  for (const [filePath, contentOrBinary] of currentByPath) {
    const previous = baselineByPath.get(filePath);
    if (contentOrBinary && typeof contentOrBinary === 'object' && contentOrBinary.binary === true) {
      changes.push({
        type: previous ? 'overwrite-binary' : 'binary-create',
        path: filePath,
        assetSourcePath: filePath,
        sha256: contentOrBinary.sha256,
        previousExists: Boolean(previous),
        previousKind: previous?.kind || '',
        previousSize: previous?.size,
        previousSha256: previous?.kind === 'binary' ? previous.hash : undefined,
        size: contentOrBinary.size
      });
      continue;
    }
    const content = contentOrBinary;
    if (!previous || previous.content !== content) {
      changes.push({
        type: 'write',
        path: filePath,
        content,
        previousContent: previous?.content || '',
        previousExists: Boolean(previous)
      });
    }
  }

  for (const [filePath, previous] of baselineByPath) {
    if (linkKeys.length && !currentPaths.has(filePath) && isLinkedPath(linkIdentity(filePath), linkKeys)) {
      continue;
    }
    if (unreadPaths.has(filePath)) {
      if (!currentPaths.has(filePath)) {
        unsupportedChanges.push({ type: 'unsupported-local-file', path: filePath,
          reason: 'snapshot_content_unavailable', previousExists: true, previousKind: previous.kind });
      }
      continue;
    }
    if (previous.kind === 'binary') {
      if (!currentPaths.has(filePath)) {
        unsupportedChanges.push({
          type: 'unsupported-local-file',
          path: filePath,
          reason: 'binary_delete_unsupported',
          previousExists: true,
          previousKind: 'binary',
          previousSize: previous.size
        });
      }
      continue;
    }
    if (!currentPaths.has(filePath)) {
      changes.push({
        type: 'delete',
        path: filePath,
        previousContent: previous.content || '',
        previousExists: true
      });
    }
  }

  const budgeted = enforceNativeResponsePayloadBudget({
    changes,
    unsupportedChanges,
    mirror
  });

  if (baselineBytes && !budgeted.changes.length && !budgeted.unsupportedChanges.length) {
    fs.writeFileSync(mirror.baselinePath, baselineBytes);
  }
  return {
    changes: budgeted.changes.sort(compareSyncChanges),
    unsupportedChanges: budgeted.unsupportedChanges.sort((left, right) => left.path.localeCompare(right.path))
  };
}

function enforceNativeResponsePayloadBudget({ changes, unsupportedChanges, mirror }) {
  const nextChanges = [...changes];
  const nextUnsupportedChanges = [...unsupportedChanges];
  while (
    estimateNativeResponsePayloadBytes(nextChanges, nextUnsupportedChanges, mirror) > SAFE_NATIVE_RESPONSE_PAYLOAD_BYTES
  ) {
    const index = findLargestInlineBinaryChangeIndex(nextChanges);
    if (index < 0) {
      break;
    }
    const [change] = nextChanges.splice(index, 1);
    nextUnsupportedChanges.push(buildOversizedBinaryPayloadChange({
      filePath: change.path,
      size: change.size,
      previousExists: change.previousExists === true,
      previousKind: change.previousKind || '',
      previousSize: change.previousSize,
      attemptedChangeType: change.type,
      aggregateBudgetExceeded: true
    }));
  }
  return {
    changes: nextChanges,
    unsupportedChanges: nextUnsupportedChanges
  };
}

function estimateNativeResponsePayloadBytes(changes, unsupportedChanges, mirror = {}) {
  return Buffer.byteLength(JSON.stringify({
    status: 'completed',
    projectId: mirror.projectKey || '',
    workspacePath: mirror.workspacePath || '',
    assistantMessage: '',
    threadId: '',
    syncChanges: changes,
    unsupportedChanges
  }), 'utf8');
}

function findLargestInlineBinaryChangeIndex(changes) {
  let largestIndex = -1;
  let largestSize = -1;
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];
    if (
      (change?.type !== 'binary-create' && change?.type !== 'overwrite-binary')
      || typeof change.contentBase64 !== 'string'
    ) {
      continue;
    }
    const size = Number.isFinite(Number(change.size)) ? Number(change.size) : estimateBase64Size(change.contentBase64);
    if (size > largestSize) {
      largestSize = size;
      largestIndex = index;
    }
  }
  return largestIndex;
}

function buildOversizedBinaryPayloadChange({
  filePath,
  size,
  previous,
  previousExists,
  previousKind,
  previousSize,
  attemptedChangeType,
  aggregateBudgetExceeded = false
}) {
  const resolvedPreviousExists = typeof previousExists === 'boolean' ? previousExists : Boolean(previous);
  const resolvedAttemptedChangeType = attemptedChangeType || (resolvedPreviousExists ? 'overwrite-binary' : 'binary-create');
  const guidancePrefix = aggregateBudgetExceeded
    ? `The ${resolvedAttemptedChangeType} payload would exceed the native messaging response budget when combined with other changes.`
    : `The ${resolvedAttemptedChangeType} payload is too large for native messaging.`;
  return {
    type: 'unsupported-local-file',
    path: filePath,
    reason: 'binary_payload_exceeds_native_message_limit',
    size,
    attemptedChangeType: resolvedAttemptedChangeType,
    previousExists: resolvedPreviousExists,
    previousKind: previousKind ?? previous?.kind ?? '',
    previousSize: previousSize ?? previous?.size,
    limit: SAFE_INLINE_BINARY_CHANGE_BYTES,
    aggregateLimit: SAFE_NATIVE_RESPONSE_PAYLOAD_BYTES,
    nativeOutputLimit: NATIVE_OUTPUT_LIMIT_BYTES,
    guidance: `${guidancePrefix} Update ${filePath} in Overleaf directly or reduce it below ${SAFE_INLINE_BINARY_CHANGE_BYTES} bytes.`
  };
}

function normalizeProjectFiles(files) {
  return normalizeProjectFilesDetailed(files).files;
}

function normalizeProjectFilesDetailed(files) {
  const normalized = [];
  const skippedFiles = [];
  for (const file of files) {
    const result = normalizeProjectFile(file);
    if (result?.file) {
      normalized.push(result.file);
    } else if (result?.skipped) {
      skippedFiles.push(result.skipped);
    }
  }
  return {
    files: normalized,
    skippedFiles
  };
}

function normalizeProjectFile(file) {
  if (!file || typeof file.path !== 'string') {
    return null;
  }
  const normalizedPath = normalizeRelativePath(file.path);
  if (typeof file.content === 'string') {
    return {
      file: {
        path: normalizedPath,
        kind: 'text',
        content: file.content
      }
    };
  }
  if (typeof file.contentBase64 === 'string') {
    const size = Number.isFinite(Number(file.size)) ? Number(file.size) : estimateBase64Size(file.contentBase64);
    if (size > MAX_BINARY_FILE_BYTES) {
      return {
        skipped: {
          path: normalizedPath,
          kind: 'binary',
          size,
          reason: 'binary_file_too_large'
        }
      };
    }
    return {
      file: {
        path: normalizedPath,
        kind: 'binary',
        contentBase64: file.contentBase64,
        size
      }
    };
  }
  return null;
}

function estimateBase64Size(value) {
  const clean = String(value || '').replace(/\s+/g, '');
  if (!clean) {
    return 0;
  }
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(clean.length * 3 / 4) - padding);
}

function writeProjectFile(target, file) {
  if (file.kind === 'binary') {
    fs.writeFileSync(target, decodeBase64File(file.contentBase64));
    return;
  }
  fs.writeFileSync(target, file.content, 'utf8');
}

function buildBaselineFile(file) {
  const baseline = {
    path: file.path,
    kind: file.kind,
    hash: hashProjectFile(file)
  };
  if (file.kind === 'binary') {
    baseline.size = file.size;
  } else {
    baseline.content = file.content;
  }
  return baseline;
}

function workspaceFileMatchesBaseline(target, baselineFile = {}) {
  if (!fs.existsSync(target)) {
    return false;
  }
  return hashBytes(fs.readFileSync(target)) === baselineFile.hash;
}

function unsupportedBinaryMatchesBaseline(target, size, previous) {
  if (size !== previous.size || size > MAX_BINARY_FILE_BYTES) return false;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    const fd = fs.openSync(target, flags);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size !== size) return false;
      // Probe one byte beyond the baseline in case the file grows after fstat.
      const buffer = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
        if (!count) break;
        offset += count;
      }
      return offset === size && hashBytes(buffer.subarray(0, size)) === previous.hash
        && fs.fstatSync(fd).size === size;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // An unverified binary must still be reported without losing other changes.
    return false;
  }
}

function mergePartialBaselineFiles(previousFiles, overlayFiles) {
  const filesByPath = new Map((previousFiles || []).map(file => [file.path, file]));
  for (const file of overlayFiles || []) {
    filesByPath.set(file.path, buildBaselineFile(file));
  }
  return Array.from(filesByPath.values()).sort((left, right) => left.path.localeCompare(right.path));
}

function mergePatchedBaselineFiles(previousFiles, patchedFilesByPath) {
  const filesByPath = new Map((previousFiles || []).map(file => [file.path, file]));
  for (const [filePath, file] of patchedFilesByPath) {
    filesByPath.set(filePath, file);
  }
  return Array.from(filesByPath.values()).sort((left, right) => left.path.localeCompare(right.path));
}

function hashProjectFile(file) {
  return hashBytes(getProjectFileBytes(file));
}

function getProjectFileBytes(file) {
  if (file.kind === 'binary') {
    return decodeBase64File(file.contentBase64);
  }
  return Buffer.from(String(file.content || ''), 'utf8');
}

function decodeBase64File(contentBase64) {
  return Buffer.from(String(contentBase64 || ''), 'base64');
}

function normalizeProjectKey(projectId) {
  const raw = String(projectId || '').trim();
  const fromProjectUrl = raw.match(/\/project\/([^/?#]+)/)?.[1];
  const candidate = fromProjectUrl || raw.split(/[/?#]/).filter(Boolean).pop() || 'unknown-project';
  const safe = candidate.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '');
  if (safe) {
    return safe.slice(0, 80);
  }
  return hashText(raw || 'unknown-project').slice(0, 16);
}

function normalizeRelativePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.split('/').some(part => part === '..' || part === '.')) {
    throw new Error(`Unsafe project path: ${filePath}`);
  }
  return normalized;
}

function resolveWorkspacePath(workspacePath, filePath) {
  const relative = normalizeRelativePath(filePath);
  const target = path.resolve(workspacePath, relative);
  const root = path.resolve(workspacePath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Unsafe project path: ${filePath}`);
  }
  return target;
}

// The agent can create links in its writable workspace, but the host is not
// sandboxed: links are listed separately and never descended into or read.
// Outside Windows a backslash is an ordinary name character, so normalizing
// `escape\fig.tex` would alias `escape/fig.tex` (perhaps through a link named
// `escape`); such names are listed separately as `unsafeNames`, never read.
function listWorkspaceEntries(workspacePath) {
  const files = [];
  const links = [];
  const unsafeNames = [];
  if (fs.existsSync(workspacePath)) {
    walk(workspacePath, '');
  }
  return { files: files.sort(), links: links.sort(), unsafeNames: unsafeNames.sort() };

  function walk(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.DS_Store' || entry.name === TURN_ATTACHMENTS_DIR || entry.name === SUBAGENT_QUEUE_DIR) {
        continue;
      }
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(dir, entry.name);
      if (process.platform !== 'win32' && entry.name.includes('\\')) {
        unsafeNames.push(relative);
      } else if (entry.isSymbolicLink()) {
        links.push(normalizeRelativePath(relative));
      } else if (entry.isDirectory()) {
        walk(absolute, relative);
      } else if (entry.isFile()) {
        files.push(normalizeRelativePath(relative));
      }
    }
  }
}

function unlinkWorkspaceLink(workspacePath, linkPath) {
  const target = resolveWorkspacePath(workspacePath, linkPath);
  const parent = path.dirname(target);
  const realRoot = fs.realpathSync(workspacePath);
  const realParent = fs.realpathSync(parent);
  if (!fs.lstatSync(target).isSymbolicLink()
    || (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep))) {
    throw new Error(`Unsafe mirror path: ${linkPath}`);
  }
  try {
    fs.unlinkSync(target);
  } catch (error) {
    // Windows removes directory links and junctions with rmdir; the target is untouched.
    if (process.platform !== 'win32' || !['EPERM', 'EISDIR', 'EACCES'].includes(error?.code)) throw error;
    fs.rmdirSync(target);
  }
  removeEmptyParents(parent, workspacePath);
}

// Removes an entry whose own name holds a backslash. Its parents are real
// directories with plain names (listing descends into nothing else), and a
// link or directory is removed itself; a link target is never touched.
function removeUnsafeWorkspaceEntry(workspacePath, unsafePath) {
  const segments = unsafePath.split('/');
  const name = segments.pop();
  const parent = segments.length ? resolveWorkspacePath(workspacePath, segments.join('/')) : path.resolve(workspacePath);
  const realRoot = fs.realpathSync(workspacePath);
  const realParent = fs.realpathSync(parent);
  if (!name.includes('\\') || (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep))) {
    throw new Error(`Unsafe mirror path: ${unsafePath}`);
  }
  fs.rmSync(path.join(parent, name), { recursive: true, force: true });
  removeEmptyParents(parent, workspacePath);
}

function readBaseline(baselinePath) {
  try {
    return JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  } catch {
    return { files: [] };
  }
}

function writeBaseline(baselinePath, baseline) {
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2), 'utf8');
}

function removeEmptyParents(startDir, stopDir) {
  let current = startDir;
  const stop = path.resolve(stopDir);
  while (current.startsWith(stop) && current !== stop) {
    try {
      fs.rmdirSync(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

function compareSyncChanges(left, right) {
  if (left.type !== right.type) {
    return left.type === 'write' ? -1 : 1;
  }
  return left.path.localeCompare(right.path);
}

function isGeneratedArtifactPath(filePath, baselineByPath) {
  const normalized = normalizeRelativePath(filePath).toLowerCase();
  const basename = path.posix.basename(normalized);
  if (basename === '.latexmkrc') {
    return false;
  }
  if (/^(?:\.|__latexindent_temp)/.test(basename)) {
    return true;
  }
  if (/\.pdf$/i.test(normalized)) {
    return !normalized.includes('/') && hasMatchingRootSourceFile(normalized, baselineByPath);
  }
  return /\.(aux|bbl|bcf|blg|brf|fdb_latexmk|fls|lof|log|lot|out|run\.xml|synctex(?:\.gz)?|toc|xdv)$/i.test(normalized);
}

function hasMatchingRootSourceFile(normalizedPdfPath, baselineByPath) {
  if (!baselineByPath || typeof baselineByPath.has !== 'function') {
    return true;
  }
  const stem = normalizedPdfPath.replace(/\.pdf$/i, '');
  const sourcePath = `${stem}.tex`;
  const hasMatchingSource = baselineByPath.has(sourcePath)
    || Array.from(baselineByPath.keys()).some(filePath =>
      normalizeRelativePath(filePath).toLowerCase() === sourcePath
    );
  return hasMatchingSource || stem === 'main' || stem === 'output';
}

function isSupportedBinaryAssetPath(filePath) {
  return /\.(?:pdf|png|jpe?g|svg)$/i.test(normalizeRelativePath(filePath));
}

function isTextMirrorPath(filePath) {
  const normalized = normalizeRelativePath(filePath).toLowerCase();
  const basename = path.posix.basename(normalized);
  if (basename === '.latexmkrc') {
    return true;
  }
  return /\.(tex|bib|bst|cls|sty|clo|cfg|def|bbx|cbx|lbx|ist|tikz|pgf|asy|txt|md|csv|tsv|dat|json|ya?ml|py|r|m|sh)$/i.test(normalized);
}

function hashText(text) {
  return hashBytes(Buffer.from(String(text || ''), 'utf8'));
}

function hashBytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function getMirrorStatus(projectId, options = {}) {
  const mirror = getProjectMirror(projectId, options);
  const baseline = readBaseline(mirror.baselinePath);
  const unreadContents = (baseline.unreadFiles || []).length > 0;
  const coverageUnknown = hasUnverifiedPageBaseline(baseline);
  const otResyncReason = baseline.otResyncRequired === true ? baseline.lastOtErrorCode || 'ot_resync_required' : '';
  if (!baseline.lastFullSyncAt) {
    return {
      exists: false,
      projectKey: mirror.projectKey,
      fileCount: 0,
      ageMs: Infinity,
      baselineCapturedAt: baseline.capturedAt || '',
      lastFullSyncAt: '',
      lastPartialSyncAt: baseline.lastPartialSyncAt || '',
      lastSyncSource: baseline.lastSyncSource || '',
      lastFileCount: Number.isFinite(Number(baseline.lastFileCount)) ? Number(baseline.lastFileCount) : (baseline.files || []).length,
      dirty: unreadContents || coverageUnknown || baseline.dirty === true || Boolean(otResyncReason),
      dirtyReason: unreadContents ? 'snapshot_content_unavailable'
        : coverageUnknown ? 'snapshot_inventory_unverified' : baseline.dirtyReason || otResyncReason,
      workspacePath: mirror.workspacePath,
      ...buildOtStatusFields(baseline, false)
    };
  }
  if (unreadContents || coverageUnknown || baseline.dirty === true || otResyncReason) {
    return {
      exists: false,
      projectKey: mirror.projectKey,
      fileCount: 0,
      ageMs: Infinity,
      baselineCapturedAt: baseline.capturedAt || baseline.lastFullSyncAt || '',
      lastFullSyncAt: '',
      lastPartialSyncAt: baseline.lastPartialSyncAt || '',
      lastSyncSource: baseline.lastSyncSource || '',
      lastFileCount: Number.isFinite(Number(baseline.lastFileCount)) ? Number(baseline.lastFileCount) : (baseline.files || []).length,
      dirty: true,
      dirtyReason: unreadContents ? 'snapshot_content_unavailable'
        : coverageUnknown ? 'snapshot_inventory_unverified' : baseline.dirtyReason || otResyncReason || 'dirty_mirror',
      workspacePath: mirror.workspacePath,
      ...buildOtStatusFields(baseline, false)
    };
  }
  const lastFullSyncAt = baseline.lastFullSyncAt;
  const lastFullSyncTime = new Date(lastFullSyncAt).getTime();
  if (!Number.isFinite(lastFullSyncTime)) {
    return {
      exists: false,
      projectKey: mirror.projectKey,
      fileCount: 0,
      ageMs: Infinity,
      baselineCapturedAt: lastFullSyncAt,
      lastFullSyncAt: '',
      lastPartialSyncAt: baseline.lastPartialSyncAt || '',
      lastSyncSource: baseline.lastSyncSource || '',
      lastFileCount: Number.isFinite(Number(baseline.lastFileCount)) ? Number(baseline.lastFileCount) : (baseline.files || []).length,
      dirty: false,
      dirtyReason: '',
      workspacePath: mirror.workspacePath,
      ...buildOtStatusFields(baseline, false)
    };
  }
  const integrity = verifyWorkspaceMatchesBaseline(mirror.workspacePath, baseline.files || []);
  if (!integrity.ok) {
    return {
      exists: false,
      projectKey: mirror.projectKey,
      fileCount: 0,
      ageMs: Infinity,
      baselineCapturedAt: lastFullSyncAt,
      lastFullSyncAt: '',
      lastPartialSyncAt: baseline.lastPartialSyncAt || '',
      lastSyncSource: baseline.lastSyncSource || '',
      lastFileCount: Number.isFinite(Number(baseline.lastFileCount)) ? Number(baseline.lastFileCount) : (baseline.files || []).length,
      dirty: true,
      dirtyReason: integrity.reason,
      dirtyPath: integrity.path || '',
      workspacePath: mirror.workspacePath,
      ...buildOtStatusFields(baseline, false)
    };
  }
  const ageMs = Date.now() - lastFullSyncTime;
  return {
    exists: true,
    projectKey: mirror.projectKey,
    fileCount: (baseline.files || []).length,
    ageMs: Math.max(0, ageMs),
    baselineCapturedAt: lastFullSyncAt,
    lastFullSyncAt,
    ...(baseline.fullSnapshotStartedAt ? { fullSnapshotStartedAt: baseline.fullSnapshotStartedAt } : {}),
    lastPartialSyncAt: baseline.lastPartialSyncAt || '',
    lastSyncSource: baseline.lastSyncSource || '',
    lastFileCount: Number.isFinite(Number(baseline.lastFileCount)) ? Number(baseline.lastFileCount) : (baseline.files || []).length,
    dirty: false,
    dirtyReason: '',
    workspacePath: mirror.workspacePath,
    ...buildOtStatusFields(baseline, true)
  };
}

function normalizeObservedPatchTime(value, fallback) {
  const candidate = value == null ? fallback : value;
  const timestamp = typeof candidate === 'number'
    ? candidate
    : typeof candidate === 'string' ? Date.parse(candidate) : NaN;
  return Number.isFinite(timestamp) && Math.abs(timestamp) <= 8640000000000000
    ? new Date(timestamp).toISOString()
    : '';
}

function isFreshOtObservation(freshness) {
  const timestamp = Date.parse(freshness?.observedAt ?? freshness?.lastPatchAt ?? '');
  const ageMs = Date.now() - timestamp;
  return Number.isFinite(timestamp) && ageMs >= 0 && ageMs <= 30000;
}

function buildOtStatusFields(baseline = {}, trusted) {
  const metadata = {
    lastOtPatchAt: baseline.lastOtPatchAt || '',
    lastOtErrorCode: baseline.lastOtErrorCode || ''
  };
  if (!trusted) {
    return {
      ...metadata,
      otFreshFileCount: 0,
      otStaleFileCount: 0,
      otFreshFiles: []
    };
  }
  const textFiles = (baseline.files || []).filter(file => file?.kind === 'text');
  const freshFiles = textFiles
    .filter(file => file.freshness?.source === 'ot' && file.freshness?.state === 'fresh'
      && isFreshOtObservation(file.freshness))
    .map(file => ({
      path: file.path,
      sha256: file.hash,
      source: file.freshness.source,
      state: file.freshness.state,
      lastFullSyncAt: file.freshness.lastFullSyncAt || '',
      lastPatchAt: file.freshness.lastPatchAt || '',
      observedAt: file.freshness.observedAt ?? file.freshness.lastPatchAt ?? '',
      observedVersion: file.freshness.observedVersion ?? null
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
  return {
    ...metadata,
    otFreshFileCount: freshFiles.length,
    otStaleFileCount: textFiles.length - freshFiles.length,
    otFreshFiles: freshFiles
  };
}

async function applyFileOverlays({ projectId, overlays, rootDir, evidenceProjectId }) {
  const mirror = getProjectMirror(projectId, { rootDir });
  const baseline = readBaseline(mirror.baselinePath);
  if (hasUnverifiedPageBaseline(baseline)) {
    const error = new Error('The local workspace needs a full Overleaf project snapshot before it can be reused.');
    error.code = 'mirror_stale';
    throw error;
  }
  const filesByPath = new Map((baseline.files || []).map(f => [f.path, f]));
  const unreadPaths = new Set((baseline.unreadFiles || []).map(file => file.path));
  const overlayPaths = [];
  for (const overlay of overlays || []) {
    if (!overlay?.path || typeof overlay.content !== 'string') continue;
    const normalizedPath = normalizeRelativePath(overlay.path);
    if (!unreadPaths.has(normalizedPath)) overlayPaths.push(normalizedPath);
  }
  const existingPaths = [
    ...(baseline.files || []).map(file => file.path),
    ...(baseline.unreadFiles || []).map(file => file.path)
  ].filter(Boolean);
  const caseInsensitive = isCaseInsensitiveFilesystem(path.dirname(mirror.projectRoot), process.platform);
  assertProjectPathsForPlatform([...existingPaths, ...overlayPaths], process.platform, { caseInsensitive });
  const references = baselineTextReferences(baseline);
  // Validate the entire request against the unchanged baseline before any file
  // or baseline write. An earlier overlay cannot hide a later misattribution.
  for (const overlay of overlays || []) {
    if (!overlay?.path || typeof overlay.content !== 'string') continue;
    const normalizedPath = normalizeRelativePath(overlay.path);
    if (!unreadPaths.has(normalizedPath))
      assertDocumentProvenance(normalizedPath, overlay.content, references, overlay.documentIdentity, evidenceProjectId);
  }

  for (const overlay of overlays || []) {
    if (!overlay?.path || typeof overlay.content !== 'string') {
      continue;
    }
    const normalizedPath = normalizeRelativePath(overlay.path);
    if (unreadPaths.has(normalizedPath)) continue;
    const target = resolveWorkspacePath(mirror.workspacePath, normalizedPath);
    assertSafeWorkspaceTarget(mirror.workspacePath, target, normalizedPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, overlay.content, 'utf8');

    filesByPath.set(normalizedPath, {
      path: normalizedPath,
      kind: 'text',
      hash: hashText(overlay.content),
      content: overlay.content
    });
  }

  // Write baseline preserving lastFullSyncAt unchanged
  writeBaseline(mirror.baselinePath, {
    ...baseline,
    files: Array.from(filesByPath.values())
  });
}

function baselineTextReferences(baseline) {
  return new Map((baseline.files || []).filter(file => file.kind === 'text' && typeof file.content === 'string')
    .map(file => [file.path, file.content]));
}

function assertDocumentProvenance(path, text, references, documentIdentity, projectId) {
  const result = documentIdentity !== undefined
    && (!documentIdentity || documentIdentity.contentSha256 !== hashText(text))
    ? { ok: false, code: 'document_identity_mismatch' }
    : assessDocumentProvenance({ path, text, references, documentIdentity, projectId });
  if (result.ok) return;
  const error = new Error('Codex could not confirm that the editor content belongs to the target file, so it was not used.');
  error.code = result.code;
  error.path = path;
  error.matchedPath = result.matchedPath;
  throw error;
}

// v1.8.0: after a VERIFIED writeback, the workspace already holds the exact
// content that landed in Overleaf only while its hashes match the page's
// verified post-images. Check every target before updating any baseline.
// Missing or mismatched evidence falls back to a full syncOverleafToMirror.
async function confirmWritebackFiles({ projectId, paths, expectedFiles, rootDir }) {
  const mirror = getProjectMirror(projectId, { rootDir });
  const baseline = readBaseline(mirror.baselinePath);
  if (hasUnverifiedPageBaseline(baseline)) {
    return { ok: false, reason: 'snapshot_inventory_unverified' };
  }
  if ((baseline.unreadFiles || []).length) {
    return { ok: false, reason: 'snapshot_content_unavailable' };
  }
  if (!baseline.lastFullSyncAt) {
    return { ok: false, reason: 'no_baseline' };
  }
  if (baseline.dirty === true || baseline.otResyncRequired === true) {
    return { ok: false, reason: 'dirty_mirror' };
  }
  const filesByPath = new Map((baseline.files || []).map(file => [file.path, file]));
  const confirmed = [];
  const requestedPaths = Array.isArray(paths) ? paths : [];
  const seenPaths = new Set();
  const expectedByPath = new Map();
  if (Array.isArray(expectedFiles) && expectedFiles.length === requestedPaths.length) {
    for (const file of expectedFiles) {
      if (typeof file?.path !== 'string' || !/^[a-f0-9]{64}$/i.test(file?.sha256 || '')) {
        return { ok: false, reason: 'postimage_proof_invalid' };
      }
      const normalizedPath = normalizeRelativePath(file.path);
      if (expectedByPath.has(normalizedPath)) return { ok: false, reason: 'postimage_proof_invalid' };
      expectedByPath.set(normalizedPath, file.sha256.toLowerCase());
    }
  }
  for (const rawPath of requestedPaths) {
    const normalizedPath = normalizeRelativePath(rawPath);
    if (seenPaths.has(normalizedPath)) return { ok: false, reason: 'postimage_proof_invalid' };
    seenPaths.add(normalizedPath);
    const baselineFile = filesByPath.get(normalizedPath);
    if (!baselineFile) {
      return { ok: false, reason: 'missing_baseline_file', path: normalizedPath };
    }
    if (baselineFile.kind !== 'text') {
      return { ok: false, reason: 'not_text', path: normalizedPath };
    }
    if (!expectedByPath.has(normalizedPath)) {
      return { ok: false, reason: 'postimage_proof_required', path: normalizedPath };
    }
    let target;
    try {
      target = resolveWorkspacePath(mirror.workspacePath, normalizedPath);
    } catch (error) {
      return { ok: false, reason: 'unsafe_path', path: normalizedPath };
    }
    if (!isSafeWorkspaceWriteTarget(mirror.workspacePath, target)) {
      return { ok: false, reason: 'unsafe_path', path: normalizedPath };
    }
    let content;
    try {
      content = UTF8_DECODER.decode(fs.readFileSync(target));
    } catch (error) {
      return { ok: false, reason: 'workspace_read_failed', path: normalizedPath };
    }
    const hash = hashText(content);
    if (hash !== expectedByPath.get(normalizedPath)) {
      return { ok: false, reason: 'postimage_mismatch', path: normalizedPath };
    }
    filesByPath.set(normalizedPath, { ...baselineFile, hash, content });
    confirmed.push({ path: normalizedPath, hash });
  }
  if (!confirmed.length) {
    return { ok: false, reason: 'no_paths' };
  }
  const now = new Date().toISOString();
  writeBaseline(mirror.baselinePath, {
    ...baseline,
    lastFullSyncAt: now,
    lastSyncSource: 'writeback-confirm',
    files: Array.from(filesByPath.values())
  });
  return { ok: true, confirmed, lastFullSyncAt: now };
}

async function patchMirrorFiles({ projectId, files, rootDir, source = 'ot' }) {
  const mirror = getProjectMirror(projectId, { rootDir });
  const baseline = readBaseline(mirror.baselinePath);
  const unreadContents = (baseline.unreadFiles || []).length > 0;
  const coverageUnknown = hasUnverifiedPageBaseline(baseline);
  const baselineByPath = new Map((baseline.files || []).map(file => [file.path, file]));
  const patchedFilesByPath = new Map();
  const appliedFiles = [];
  const skippedFiles = [];
  const patchSource = typeof source === 'string' && source ? source : 'ot';
  let lastOtPatchAt = baseline.lastOtPatchAt || '';
  let lastOtErrorCode = baseline.otResyncRequired === true ? baseline.lastOtErrorCode || '' : '';
  let patchBatchAt = '';
  const references = baselineTextReferences(baseline);
  for (const patch of Array.isArray(files) ? files : []) {
    const normalized = normalizePatchPath(patch, mirror.workspacePath);
    if (normalized.ok && baselineByPath.get(normalized.path)?.kind === 'text' && typeof patch?.nextContent === 'string') {
      assertDocumentProvenance(normalized.path, patch.nextContent, references);
    }
  }

  for (const patch of Array.isArray(files) ? files : []) {
    const normalized = normalizePatchPath(patch, mirror.workspacePath);
    if (!normalized.ok) {
      skippedFiles.push({ path: normalized.path, reason: 'unsafe_path' });
      lastOtErrorCode = 'unsafe_path';
      continue;
    }

    const baselineFile = baselineByPath.get(normalized.path);
    if (!baselineFile) {
      skippedFiles.push({ path: normalized.path, reason: 'missing_baseline' });
      lastOtErrorCode = 'missing_baseline';
      continue;
    }
    if (baselineFile.kind !== 'text') {
      skippedFiles.push({ path: normalized.path, reason: 'not_text' });
      lastOtErrorCode = 'not_text';
      continue;
    }
    if (typeof patch?.nextContent !== 'string') {
      skippedFiles.push({ path: normalized.path, reason: 'missing_content' });
      lastOtErrorCode = 'missing_content';
      continue;
    }
    if (typeof patch.baseHash !== 'string' || !patch.baseHash) {
      skippedFiles.push({ path: normalized.path, reason: 'missing_base_hash' });
      lastOtErrorCode = 'missing_base_hash';
      continue;
    }
    const nextHash = hashText(patch.nextContent);
    if (patch.baseHash !== baselineFile.hash) {
      if (nextHash === baselineFile.hash) {
        if (unreadContents || coverageUnknown || baseline.dirty === true) {
          skippedFiles.push({ path: normalized.path, reason: 'dirty_mirror' });
          lastOtErrorCode = 'dirty_mirror';
          continue;
        }
        if (!isSafeWorkspaceWriteTarget(mirror.workspacePath, normalized.target)) {
          skippedFiles.push({ path: normalized.path, reason: 'unsafe_path' });
          lastOtErrorCode = 'unsafe_path';
          continue;
        }
        if (!workspaceFileMatchesBaseline(normalized.target, baselineFile)) {
          skippedFiles.push({ path: normalized.path, reason: 'workspace_mismatch' });
          lastOtErrorCode = 'workspace_mismatch';
          continue;
        }
        appliedFiles.push({
          path: normalized.path,
          hash: baselineFile.hash,
          observedVersion: patch.observedVersion ?? null,
          idempotent: true
        });
        continue;
      }
      skippedFiles.push({ path: normalized.path, reason: 'base_hash_mismatch' });
      lastOtErrorCode = 'base_hash_mismatch';
      continue;
    }
    if (unreadContents || coverageUnknown || baseline.dirty === true) {
      skippedFiles.push({ path: normalized.path, reason: 'dirty_mirror' });
      lastOtErrorCode = 'dirty_mirror';
      continue;
    }
    if (!isSafeWorkspaceWriteTarget(mirror.workspacePath, normalized.target)) {
      skippedFiles.push({ path: normalized.path, reason: 'unsafe_path' });
      lastOtErrorCode = 'unsafe_path';
      continue;
    }
    if (!workspaceFileMatchesBaseline(normalized.target, baselineFile)) {
      skippedFiles.push({ path: normalized.path, reason: 'workspace_mismatch' });
      lastOtErrorCode = 'workspace_mismatch';
      continue;
    }

    patchBatchAt ||= new Date().toISOString();
    lastOtPatchAt = patchBatchAt;
    fs.writeFileSync(normalized.target, patch.nextContent, 'utf8');

    const nextBaselineFile = {
      ...baselineFile,
      path: normalized.path,
      kind: 'text',
      hash: nextHash,
      content: patch.nextContent,
      freshness: {
        source: patchSource,
        state: 'fresh',
        lastFullSyncAt: baseline.lastFullSyncAt || '',
        lastPatchAt: patchBatchAt,
        observedAt: normalizeObservedPatchTime(patch.observedAt, patchBatchAt),
        observedVersion: patch.observedVersion ?? null
      }
    };
    patchedFilesByPath.set(normalized.path, nextBaselineFile);
    baselineByPath.set(normalized.path, nextBaselineFile);
    appliedFiles.push({
      path: normalized.path,
      hash: nextHash,
      observedVersion: patch.observedVersion ?? null
    });
  }

  if (appliedFiles.length || skippedFiles.length) {
    writeBaseline(mirror.baselinePath, {
      ...baseline,
      lastOtPatchAt,
      lastOtErrorCode,
      otResyncRequired: baseline.otResyncRequired === true || skippedFiles.length > 0,
      files: mergePatchedBaselineFiles(baseline.files || [], patchedFilesByPath)
    });
  }

  return {
    ...mirror,
    appliedCount: appliedFiles.length,
    skippedCount: skippedFiles.length,
    appliedFiles,
    skippedFiles
  };
}

function normalizePatchPath(patch, workspacePath) {
  const rawPath = typeof patch?.path === 'string' ? patch.path : '';
  try {
    const normalizedPath = normalizeRelativePath(rawPath);
    return {
      ok: true,
      path: normalizedPath,
      target: resolveWorkspacePath(workspacePath, normalizedPath)
    };
  } catch {
    return { ok: false, path: rawPath };
  }
}

function isSafeWorkspaceWriteTarget(workspacePath, target) {
  const root = path.resolve(workspacePath);
  const resolvedTarget = path.resolve(target);
  if (resolvedTarget === root || !resolvedTarget.startsWith(root + path.sep)) {
    return false;
  }
  try {
    const rootStat = fs.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return false;
    }
    const rootRealPath = fs.realpathSync(root);
    let current = root;
    const parts = path.relative(root, resolvedTarget).split(path.sep).filter(Boolean);
    for (let index = 0; index < parts.length; index++) {
      current = path.join(current, parts[index]);
      let stat;
      try {
        stat = fs.lstatSync(current);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          break;
        }
        return false;
      }
      if (stat.isSymbolicLink()) {
        return false;
      }
      if (index < parts.length - 1 && !stat.isDirectory()) {
        return false;
      }
      if (index === parts.length - 1 && !stat.isFile()) {
        return false;
      }
      const realPath = fs.realpathSync(current);
      if (realPath !== rootRealPath && !realPath.startsWith(rootRealPath + path.sep)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function assertSafeWorkspaceTarget(workspacePath, target, filePath = '') {
  if (!isSafeWorkspaceWriteTarget(workspacePath, target)) {
    throw new Error(`Unsafe mirror path: ${filePath || target}`);
  }
}

function assertSafeMirrorPathBeforeCreate(target, boundary) {
  const root = path.resolve(boundary);
  const resolvedTarget = path.resolve(target);
  if (resolvedTarget === root || !resolvedTarget.startsWith(root + path.sep)) {
    throw new Error(`Unsafe mirror root path: ${target}`);
  }
  let current = root;
  const parts = path.relative(root, resolvedTarget).split(path.sep).filter(Boolean);
  for (let index = -1; index < parts.length; index += 1) {
    if (index >= 0) {
      current = path.join(current, parts[index]);
    }
    if (!fs.existsSync(current)) {
      continue;
    }
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) {
      throw new Error(`Unsafe mirror root path: ${current}`);
    }
  }
}

// Regular workspace files (links are never listed or followed) with the
// baseline hash of each synchronized path, for post-turn helpers that must
// distinguish files the agent created or changed.
function listWorkspaceFilesWithBaseline({ projectId, rootDir }) {
  const mirror = getProjectMirror(projectId, { rootDir });
  // An empty fallback would treat retained unread data as fresh input.
  const baseline = JSON.parse(UTF8_DECODER.decode(fs.readFileSync(mirror.baselinePath)));
  const baselineHashes = new Map((baseline.files || [])
    .filter(file => typeof file?.path === 'string' && typeof file.hash === 'string')
    .map(file => [file.path, file.hash]));
  const unreadPaths = new Set((baseline.unreadFiles || []).map(file => file.path));
  return { workspacePath: mirror.workspacePath, files: listWorkspaceEntries(mirror.workspacePath).files, baselineHashes, unreadPaths };
}

// Native writes generated bytes beside agent files. The target must be absent
// or a regular file and no parent may be a link; a fresh exclusive sibling is
// renamed over it, so an existing link or hard link is replaced, not written through.
function writeWorkspaceFileBytes({ projectId, rootDir, filePath, bytes }) {
  const mirror = getProjectMirror(projectId, { rootDir });
  const target = resolveWorkspacePath(mirror.workspacePath, filePath);
  assertSafeWorkspaceTarget(mirror.workspacePath, target, filePath);
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let written = false;
  try {
    fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o644 });
    written = true;
    assertSafeWorkspaceTarget(mirror.workspacePath, target, filePath);
    fs.renameSync(temporary, target);
  } catch (error) {
    // A failed exclusive open owns nothing. A later failure may leave partial bytes.
    if (written || error?.code !== 'EEXIST') {
      try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the write error */ }
    }
    throw error;
  }
}

function markMirrorDirty({ projectId, rootDir, reason = 'dirty_mirror' }) {
  const mirror = getProjectMirror(projectId, { rootDir });
  const baseline = readBaseline(mirror.baselinePath);
  writeBaseline(mirror.baselinePath, {
    ...baseline,
    projectKey: mirror.projectKey,
    dirty: true,
    dirtyReason: reason,
    dirtyAt: new Date().toISOString()
  });
}

function verifyWorkspaceMatchesBaseline(workspacePath, baselineFiles = []) {
  const workspace = listWorkspaceEntries(workspacePath);
  if (workspace.links.length) {
    return { ok: false, reason: 'mirror_symlink_unsupported', path: workspace.links[0] };
  }
  if (workspace.unsafeNames.length) {
    return { ok: false, reason: 'unsupported_path_name', path: workspace.unsafeNames[0] };
  }
  const baselinePaths = new Set();
  for (const file of baselineFiles || []) {
    if (!file?.path) {
      continue;
    }
    baselinePaths.add(file.path);
    const target = resolveWorkspacePath(workspacePath, file.path);
    if (!fs.existsSync(target)) {
      return { ok: false, reason: 'workspace_mismatch', path: file.path };
    }
    if (!isSafeWorkspaceWriteTarget(workspacePath, target)) {
      return { ok: false, reason: 'unsafe_path', path: file.path };
    }
    if (hashBytes(fs.readFileSync(target)) !== file.hash) {
      return { ok: false, reason: 'workspace_mismatch', path: file.path };
    }
  }
  for (const filePath of workspace.files) {
    if (baselinePaths.has(filePath)) {
      continue;
    }
    if (isTextMirrorPath(filePath) && !isGeneratedArtifactPath(filePath)) {
      return { ok: false, reason: 'workspace_extra_file', path: filePath };
    }
  }
  return { ok: true };
}

module.exports = {
  SUBAGENT_QUEUE_DIR,
  TURN_ATTACHMENTS_DIR,
  MAX_BINARY_FILE_BYTES,
  NATIVE_OUTPUT_LIMIT_BYTES,
  SAFE_INLINE_BINARY_CHANGE_BYTES,
  SAFE_NATIVE_RESPONSE_PAYLOAD_BYTES,
  applyFileOverlays,
  confirmWritebackFiles,
  collectMirrorChangesDetailed,
  collectMirrorChanges,
  getDefaultMirrorRoot,
  getMirrorStatus,
  getProjectMirror,
  isCaseInsensitiveFilesystem,
  listWorkspaceFilesWithBaseline,
  markMirrorDirty,
  patchMirrorFiles,
  syncOverleafToMirror,
  writeWorkspaceFileBytes
};
