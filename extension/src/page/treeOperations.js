(function initCodexOverleafTreeOperations(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shared/staleGuard'), require('../shared/otText'));
  } else {
    root.CodexOverleafTreeOperations = factory(root.CodexOverleafStaleGuard, root.CodexOverleafOtText);
  }
})(typeof window !== 'undefined' ? window : globalThis, function treeOperationsFactory(StaleGuard, OtText) {
  'use strict';

  const TEXT_PATH_EXTENSION_PATTERN = '(?:tex|bib|sty|cls|bst|bbx|cbx|lbx|cfg|def|clo|ist|txt|md|latex)';
  const ACTIVE_EDITOR_STABILITY_MS = 300;
  const INITIAL_MANAGER_WAIT_MS = 10000;

  function create({
    window: windowDep,
    document: documentDep,
    normalizePath = fallbackNormalizeSafeProjectPath,
    readActiveEditorText = () => '',
    getActiveEditorIdentity = () => null,
    getCodeMirrorEditorView = () => getActiveEditorIdentity()?.view,
    getCodeMirrorEditorViews = () => [getCodeMirrorEditorView()].filter(Boolean),
    activeEditorIdentityChanged = () => false,
    getActiveFilePathFromEditorStore: readActiveFilePathFromEditorStore = () => ''
  } = {}) {
    const window = windowDep || (typeof globalThis !== 'undefined' ? globalThis : {});
    const document = documentDep || window.document || {};
    const normalizeSafeProjectPath = normalizePath;
    const NodeCtor = window.Node || (typeof Node !== 'undefined' ? Node : null);
    const EventTargetCtor = window.EventTarget || (typeof EventTarget !== 'undefined' ? EventTarget : null);
    let internalDocPathByIdCache = null;
    let internalDocPathByIdCacheTime = 0;
    let domProjectPathCache = null;
    let domProjectPathCacheTime = 0;
    let lastFileTreeSelection = null;

  function collectElements(selector, limit) {
    const result = [];
    const roots = collectSearchRoots();
    for (let rootIndex = 0; rootIndex < roots.length && result.length < limit; rootIndex += 1) {
      let nodes = [];
      try {
        nodes = Array.from(roots[rootIndex].querySelectorAll(selector));
      } catch (_error) {
        nodes = [];
      }
      for (const node of nodes) {
        result.push(node);
        if (result.length >= limit) {
          break;
        }
      }
    }
    return result;
  }

  function collectSearchRoots() {
    const roots = [];
    const seenRoots = new Set();
    const queue = [document];

    for (let index = 0; index < queue.length && roots.length < 80; index += 1) {
      const root = queue[index];
      if (!root || seenRoots.has(root)) {
        continue;
      }
      seenRoots.add(root);
      roots.push(root);

      let allNodes = [];
      try {
        allNodes = Array.from(root.querySelectorAll('*')).slice(0, 4000);
      } catch (_error) {
        allNodes = [];
      }

      for (const node of allNodes) {
        if (node.shadowRoot && !seenRoots.has(node.shadowRoot)) {
          queue.push(node.shadowRoot);
        }
        if (node.tagName === 'IFRAME') {
          try {
            if (node.contentDocument && !seenRoots.has(node.contentDocument)) {
              queue.push(node.contentDocument);
            }
          } catch (_error) {
            // Cross-origin frames cannot be inspected from the page context.
          }
        }
      }
    }

    return roots;
  }

  function uniqueNodes(nodes) {
    return Array.from(new Set(nodes));
  }

  function getProjectId() {
    const match = (window.location?.pathname || '').match(/\/project\/([^/]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  }

  function normalizeDocumentId(value) {
    return typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value) ? value.toLowerCase() : '';
  }

  // Navigation's broad scanners and cached basename maps are deliberately not
  // evidence. Only the scoped project tree and literal native doc rows qualify.
  const TARGET_DOCUMENT_RECORD_LIMIT = 1000;
  const TARGET_DOCUMENT_TREE_DEPTH = 16;
  function resolveTargetDocument(path, { projectId = getProjectId() } = {}) {
    const failure = (status, reason) => ({ status, projectId, path, reason });
    if (!path || normalizeSafeProjectPath(path) !== path || !projectId || getProjectId() !== projectId)
      return failure('ambiguous', 'project_changed');
    const records = [];
    // The project tree and the DOM rows are judged separately: an unreadable
    // DOM row only matters when it could be the target or nothing else vouches.
    let treeTruncated = false, treeWalked = false, domTruncated = false;
    const unreadableDomIds = new Set();
    const seen = new Set();
    function walk(folder, prefix, depth) {
      if (!folder || typeof folder !== 'object') return;
      if (depth > TARGET_DOCUMENT_TREE_DEPTH || seen.has(folder) || records.length >= TARGET_DOCUMENT_RECORD_LIMIT) { treeTruncated = true; return; }
      seen.add(folder);
      const docs = folder.docs || [], folders = folder.folders || [];
      if (!Array.isArray(docs) || !Array.isArray(folders)) { treeTruncated = true; return; }
      if (docs.length > TARGET_DOCUMENT_RECORD_LIMIT || folders.length > TARGET_DOCUMENT_RECORD_LIMIT) treeTruncated = true;
      for (const doc of docs.slice(0, TARGET_DOCUMENT_RECORD_LIMIT)) {
        if (records.length >= TARGET_DOCUMENT_RECORD_LIMIT) { treeTruncated = true; break; }
        const name = doc?.name, id = normalizeDocumentId(doc?._id);
        const filePath = typeof name === 'string' && !/[/\\]/.test(name) ? normalizeSafeProjectPath(prefix + name) : '';
        if (!filePath || !id) { treeTruncated = true; continue; }
        records.push({ path: filePath, id, source: 'project-tree' });
      }
      for (const child of folders.slice(0, TARGET_DOCUMENT_RECORD_LIMIT)) {
        const name = child?.name;
        if (typeof name !== 'string' || /[/\\]/.test(name) || !normalizeSafeProjectPath(prefix + name)) {
          treeTruncated = true;
          continue;
        }
        walk(child, prefix + name + '/', depth + 1);
      }
    }
    const project = window._ide?.project;
    if (project?._id && project._id !== projectId) return failure('ambiguous', 'project_changed');
    const editorProjectId = document.querySelector?.('[data-project-id]')?.getAttribute?.('data-project-id');
    if (editorProjectId && editorProjectId !== projectId) return failure('ambiguous', 'project_changed');
    if (project?._id === projectId && project.rootFolder) {
      treeWalked = true;
      const roots = Array.isArray(project.rootFolder) ? project.rootFolder : [project.rootFolder];
      if (roots.length !== 1) treeTruncated = true;
      for (const root of roots.slice(0, 1)) walk(root, '', 0);
    }
    const root = document.querySelector?.('[data-testid="file-tree-list-root"]');
    const nodes = root?.querySelectorAll?.('[data-file-type="doc"][data-file-id]') || [];
    if (nodes.length >= TARGET_DOCUMENT_RECORD_LIMIT) domTruncated = true;
    for (let index = 0; index < Math.min(nodes.length, TARGET_DOCUMENT_RECORD_LIMIT); index += 1) {
      const node = nodes[index];
      const row = node.closest?.('[role="treeitem"]');
      if (!row || row.querySelector?.('[data-file-type="doc"][data-file-id]') !== node) continue;
      const filePath = readNativeTreePath(node), id = normalizeDocumentId(node.getAttribute?.('data-file-id'));
      if (!filePath || !id) { unreadableDomIds.add(id); continue; }
      records.push({ path: filePath, id, source: 'native-tree' });
    }
    const matches = records.filter(record => record.path === path);
    const ids = new Set(matches.map(record => record.id));
    if (ids.size > 1 || matches.some(match => records.some(record => record.id === match.id && record.path !== path)))
      return failure('ambiguous', 'identity_conflict');
    if (treeTruncated || ids.size !== 1) return failure('unavailable', 'identity_unavailable');
    const targetId = matches[0].id;
    // A complete project tree vouches for the target, so an unreadable row
    // with another known id (an unrelated rename row or wrapper) is ignored.
    // The target's own unreadable row (mid-rename), a row without a readable
    // id, or a DOM-only match with any unreadable row still fails closed.
    const treeVouches = treeWalked && matches.some(match => match.source === 'project-tree');
    if (domTruncated || unreadableDomIds.has('') || unreadableDomIds.has(targetId)
      || (unreadableDomIds.size && !treeVouches))
      return failure('unavailable', 'identity_unavailable');
    return { status: 'known', projectId, path, documentId: targetId, source: matches[0].source };
  }

  const navigationIds = values => values.filter(value => typeof value === 'string' && value.length).map(value => value.toLowerCase());
  const legacyNavigationDocumentIds = () => navigationIds([window._ide?.editor?.open_doc_id, window._ide?.editor?.openDocId]);

  // Returns the navigation hints that can veto a capture. Newer Overleaf UIs can
  // leave the legacy `_ide.editor` ID at the document open at page load, so it
  // vetoes only when the store reports no hint.
  function readNavigationDocumentIds() {
    const store = window.overleaf?.unstable?.store || window.Overleaf?.unstable?.store;
    const values = [];
    for (const key of ['editor.open_doc_id', 'editor.openDocId']) {
      try { values.push(store?.get?.(key)); } catch (_error) { /* No positive evidence from a store hint. */ }
    }
    const storeIds = navigationIds(values);
    return storeIds.length ? storeIds : legacyNavigationDocumentIds();
  }

  // A replaced EditorView can stay referenced after its DOM is detached; it
  // cannot be the mounted editor, so it never makes a capture ambiguous.
  const connectedEditorViews = () => [...new Set(getCodeMirrorEditorViews())].filter(view => view?.dom?.isConnected !== false);

  function captureEditorDocument({ path, projectId = getProjectId() } = {}) {
    const fail = (identityState, reason) => ({ ok: false, code: 'document_identity_mismatch', identityState, reason });
    try {
      const target = resolveTargetDocument(path, { projectId });
      if (target.status === 'ambiguous') return fail('mismatch', target.reason);
      const hints = readNavigationDocumentIds();
      if (new Set(hints).size > 1 || (target.status === 'known' && hints.some(id => id !== target.documentId)))
        return fail('unavailable', 'navigation_conflict');
      const views = connectedEditorViews();
      if (views.length > 1) return fail('mismatch', 'identity_ambiguous');
      const view = views[0], state = view?.state, doc = state?.doc;
      if (!view || view.dom?.isConnected === false || typeof view.dispatch !== 'function' || !doc)
        return fail('unavailable', 'identity_unavailable');
      if (!Array.isArray(state.values)) return fail('unavailable', 'identity_unavailable');
      if (state.values.length > 2048) return fail('mismatch', 'identity_ambiguous');
      const entries = state.values.filter(value => value && typeof value === 'object'
        && Object.prototype.hasOwnProperty.call(value, 'ranges') && value.ranges != null
        && Object.prototype.hasOwnProperty.call(value, 'threads'));
      if (!entries.length) return fail('unavailable', 'identity_unavailable');
      if (entries.length !== 1) return fail('mismatch', 'identity_ambiguous');
      const entry = entries[0], documentId = normalizeDocumentId(entry.ranges?.docId);
      if (!Object.prototype.hasOwnProperty.call(entry, 'threads') || !Array.isArray(entry.ranges?.changes)
        || !Array.isArray(entry.ranges?.comments) || !documentId) return fail('mismatch', 'identity_conflict');
      // Overleaf installs ranges asynchronously. A stale switch timeout may
      // attach a previous document's ranges to a newly mounted state's text.
      if (readNavigationDocumentIds().some(id => id !== documentId)) return fail('unavailable', 'navigation_conflict');
      if (target.status !== 'known') return fail('unavailable', target.reason);
      const documentIdentity = { version: 1, source: 'cm-ranges-v1', projectId, path,
        targetDocumentId: target.documentId, documentId };
      const decision = StaleGuard.assessDocumentProvenance({ path, projectId, documentIdentity });
      if (!decision.ok) return { ...decision, reason: 'identity_conflict' };
      const text = doc.toString();
      if (typeof text !== 'string' || !Number.isSafeInteger(doc.length) || doc.length !== text.length)
        return fail('unavailable', 'unread_document');
      // The target resolution and text read are synchronous. Emission and
      // dispatch resolve again; retain the cheap local capture checks here.
      const currentViews = connectedEditorViews();
      if (currentViews.length !== 1 || currentViews[0] !== view || view.state !== state || state.doc !== doc
        || getProjectId() !== projectId
        || readNavigationDocumentIds().some(id => id !== documentId)) return fail('unavailable', 'capture_changed');
      // A disagreeing legacy hint that the store overrode is kept as evidence.
      const legacyHintIgnored = legacyNavigationDocumentIds().some(id => id !== documentId);
      return { ok: true, identityState: 'match', text, documentIdentity, view, state, doc,
        ...(legacyHintIgnored ? { legacyHintIgnored: true } : {}) };
    } catch (_error) {
      return fail('unavailable', 'unread_document');
    }
  }

  function isCaptureCurrent(capture) {
    if (!capture?.ok || !capture.documentIdentity) return false;
    const current = captureEditorDocument(capture.documentIdentity);
    return current.ok && current.view === capture.view && current.state === capture.state && current.doc === capture.doc
      && current.text === capture.text && current.documentIdentity.documentId === capture.documentIdentity.documentId;
  }

  function serializeEditorCapture(capture) {
    if (!capture?.ok || typeof capture.text !== 'string')
      return { ok: false, code: 'document_identity_mismatch', identityState: 'unavailable' };
    const contentSha256 = OtText.hashText(capture.text);
    if (!isCaptureCurrent(capture)) return { ok: false, code: 'document_identity_mismatch', identityState: 'unavailable' };
    return { ok: true, documentIdentity: { ...capture.documentIdentity, contentSha256 } };
  }

  function readNativeTreePath(node) {
    const row = node?.closest?.('[role="treeitem"]');
    const root = document.querySelector?.('[data-testid="file-tree-list-root"]');
    if (!row || !root?.contains?.(row) || !row.querySelector?.('[data-file-type="doc"][data-file-id]')) return '';
    const parts = [row.getAttribute('aria-label')];
    let group = row.closest('[role="tree"]');
    const seen = new Set();
    while (group && group !== root) {
      if (seen.has(group)) return '';
      seen.add(group);
      const folder = group.previousElementSibling;
      if (folder?.getAttribute?.('role') !== 'treeitem' || !folder.querySelector?.('[data-file-type="folder"]')) return '';
      parts.unshift(folder.getAttribute('aria-label'));
      group = group.parentElement?.closest?.('[role="tree"]');
    }
    if (group !== root || parts.some(part => !part || /[/\\]/.test(part))) return '';
    return normalizeSafeProjectPath(parts.join('/'));
  }

  function getActiveFilePath() {
    const editorStorePath = getEditorStoreFilePath({ disambiguateBasename: true });
    if (editorStorePath && window.CodexOverleafProjectFiles.isTextProjectPath(editorStorePath) && !hasMultipleTextPathExtensions(editorStorePath)) {
      return editorStorePath;
    }

    const breadcrumbPath = readActiveFilePathFromEditorBreadcrumb();
    if (breadcrumbPath) {
      return breadcrumbPath;
    }

    const selectors = [
      '[aria-selected="true"][role="treeitem"]',
      '[aria-selected="true"][role="row"]',
      '.selected[role="treeitem"]',
      '.selected[role="row"]',
      '.file-tree .selected',
      '.project-tree .selected'
    ];

    const candidates = [];
    for (const selector of selectors) {
      const nodes = Array.from(document.querySelectorAll?.(selector) || []);
      for (const node of nodes) {
        const path = node ? readNativeTreePath(node) || readProjectPathFromNode(node) : '';
        if (isActiveFilePathCandidate(path, node)) {
          candidates.push({
            node,
            path,
            score: scoreActiveFilePathCandidate(path, node)
          });
        }
      }
    }

    if (candidates.length) {
      candidates.sort((left, right) => right.score - left.score);
      return candidates[0].path;
    }

    return '';
  }

  function getEditorStoreFilePath(options = {}) {
    return normalizeSafeProjectPath(readActiveFilePathFromEditorStore(options));
  }

  function scoreActiveFilePathCandidate(path, node) {
    let score = 0;
    const selected = getSettledRecentFileTreeSelection();
    if (selected?.path === path) {
      score += 1000;
    }
    if (node?.getAttribute?.('aria-selected') === 'true') {
      score += 100;
    }
    const className = normalizeDomText(node?.className || '');
    if (/\b(?:active|current|selected)\b/i.test(className)) {
      score += 50;
    }
    if (isVisibleNode(node)) {
      score += 10;
    }
    return score;
  }

  function getSettledRecentFileTreeSelection() {
    if (!lastFileTreeSelection?.path) {
      return null;
    }
    const elapsedMs = Date.now() - lastFileTreeSelection.time;
    if (elapsedMs < 0 || elapsedMs > 60000) {
      return null;
    }
    if (lastFileTreeSelection.editorIdentityBefore && activeEditorIdentityChanged(lastFileTreeSelection.editorIdentityBefore)) {
      return lastFileTreeSelection;
    }
    const beforeSignature = lastFileTreeSelection.editorTextSignatureBefore || '';
    if (beforeSignature && contentSignature(readActiveEditorText()) !== beforeSignature) {
      return lastFileTreeSelection;
    }
    return null;
  }

  function isVisibleNode(node) {
    if (!node) {
      return false;
    }
    if (typeof node.getClientRects === 'function' && node.getClientRects().length > 0) {
      return true;
    }
    return node.offsetParent != null;
  }

  async function openFileByPath(filePath, options = {}) {
    const normalizedPath = normalizeSafeProjectPath(filePath);
    if (!normalizedPath) {
      return {
        ok: false,
        reason: 'Invalid file path'
      };
    }

    if (options.force !== true && getActiveFilePath() === normalizedPath) {
      return {
        ok: true,
        method: 'already-active'
      };
    }

    const diagnostics = {
      path: normalizedPath,
      initialActivePath: getActiveFilePath(),
      initialDomNodeFound: false,
      ancestorFolders: [],
      postExpandDomNodeFound: false,
      domClickActivePath: '',
      managerMethods: []
    };
    const deadlineAt = Number.isFinite(options.deadlineAt) ? options.deadlineAt : Infinity;
    const expired = () => deadlineAt !== Infinity && Date.now() >= deadlineAt;
    const failed = () => ({ ok: false, reason: `Could not open ${normalizedPath}; ${formatOpenDiagnostics(diagnostics)}`, diagnostics });
    const waitForActivation = async timeoutMs => {
      if (deadlineAt === Infinity) return waitForActiveFile(normalizedPath, timeoutMs);
      const until = Math.min(deadlineAt, Date.now() + timeoutMs);
      while (Date.now() < until) {
        if (getActiveFilePath() === normalizedPath) return true;
        await delay(Math.max(0, Math.min(100, until - Date.now())));
      }
      return !expired() && getActiveFilePath() === normalizedPath;
    };
    const managerSettled = async opening => {
      let timer;
      try {
        const timeout = new Promise(resolve => {
          const remaining = Math.max(0, deadlineAt - Date.now());
          const wait = options.expandAncestors || deadlineAt === Infinity ? Math.min(remaining, INITIAL_MANAGER_WAIT_MS) : remaining;
          timer = window.setTimeout(() => resolve(false), wait);
        });
        return await Promise.race([Promise.resolve(opening).then(() => true), timeout]);
      } finally {
        if (timer != null) window.clearTimeout?.(timer);
      }
    };

    if (expired()) return failed();
    let node = findFileTreeNode(normalizedPath, { invalidateCache: true });
    diagnostics.initialDomNodeFound = Boolean(node);
    if (!node && normalizedPath.includes('/') && (options.expandAncestors || deadlineAt === Infinity)) {
      diagnostics.ancestorFolders = await ensureAncestorFoldersVisible(normalizedPath, deadlineAt);
      node = findFileTreeNode(normalizedPath, { invalidateCache: true });
      diagnostics.postExpandDomNodeFound = Boolean(node);
    }
    if (node) {
      if (expired()) return failed();
      dispatchFileTreeOpenClick(node);
      if (expired()) return failed();
      await delay(Math.min(250, deadlineAt - Date.now()));
      const active = await waitForActivation(options.activeWaitMs ?? 5000);
      diagnostics.domClickActivePath = getActiveFilePath();
      if (active) {
        return {
          ok: true,
          method: 'dom-click'
        };
      }
      // Overleaf can drop a click while the previous document is still
      // settling (e.g. right after a multi-file write). Re-resolve the row,
      // activate the row itself plus a keyboard Enter, and wait once more.
      const retryNode = findFileTreeNode(normalizedPath, { invalidateCache: true }) || node;
      if (expired()) return failed();
      dispatchActivationSequence(retryNode);
      if (expired()) return failed();
      dispatchKeyboardOpen(findFileTreeOpenClickTarget(retryNode) || retryNode);
      const retried = await waitForActivation(options.retryWaitMs ?? 4000);
      diagnostics.domRetryActivePath = getActiveFilePath() || 'unknown';
      if (retried) {
        return {
          ok: true,
          method: 'dom-click-retry'
        };
      }
    }

    if (expired()) return failed();
    const manager = findFileTreeManager();
    const openMethods = ['openDoc', 'openFile', 'selectFile', 'selectEntity'];
    const openArgs = buildManagerOpenArgs(normalizedPath);

    for (const methodName of openMethods) {
      const method = manager?.[methodName];
      if (typeof method !== 'function') {
        continue;
      }

      for (const openArg of openArgs) {
        if (expired()) return failed();
        const methodDiagnostics = {
          method: methodName,
          argType: openArg.type,
          ok: false,
          activePath: ''
        };
        try {
          const opening = method.call(manager, openArg.value);
          if (typeof opening?.then !== 'function') await opening;
          else if (!await managerSettled(opening)) return failed();
          if (expired()) return failed();
          const active = await waitForActivation(5000);
          methodDiagnostics.ok = active;
          methodDiagnostics.activePath = getActiveFilePath();
          diagnostics.managerMethods.push(methodDiagnostics);
          if (active) {
            return {
              ok: true,
              method: `fileTreeManager.${methodName}:${openArg.type}`
            };
          }
        } catch (error) {
          methodDiagnostics.error = error?.message || String(error || '');
          methodDiagnostics.activePath = getActiveFilePath();
          diagnostics.managerMethods.push(methodDiagnostics);
        }
      }
    }

    return failed();
  }

  function buildManagerOpenArgs(filePath) {
    const normalizedPath = normalizeSafeProjectPath(filePath);
    const record = collectDocRecords({ includeWindowGlobals: true }).find(item => item.path === normalizedPath);
    const args = [
      { type: 'path', value: normalizedPath }
    ];
    if (record?.id) {
      args.unshift({ type: 'doc-id', value: record.id });
      args.push({ type: 'doc-record', value: { ...record } });
      args.push({ type: 'doc-record-with-path', value: { ...record, path: normalizedPath, name: normalizedPath.split('/').pop() || normalizedPath } });
    }
    return args;
  }

  function formatOpenDiagnostics(diagnostics = {}) {
    const folders = (diagnostics.ancestorFolders || [])
      .map(item => `${item.path}:found=${item.found ? 'yes' : 'no'},expanded=${item.expandedBefore ? 'yes' : 'no'},visible=${item.visibleAfter ? 'yes' : 'no'}`)
      .join('|') || 'none';
    const managers = (diagnostics.managerMethods || [])
      .map(item => `${item.method}/${item.argType}:ok=${item.ok ? 'yes' : 'no'},active=${item.activePath || 'unknown'}${item.error ? ',error=' + item.error : ''}`)
      .slice(0, 8)
      .join('|') || 'none';
    return `open diagnostics initial=${diagnostics.initialActivePath || 'unknown'}, initialNode=${diagnostics.initialDomNodeFound ? 'yes' : 'no'}, folders=${folders}, postExpandNode=${diagnostics.postExpandDomNodeFound ? 'yes' : 'no'}, domClickActive=${diagnostics.domClickActivePath || 'unknown'}, domRetryActive=${diagnostics.domRetryActivePath || 'none'}, manager=${managers}`;
  }

  function dispatchFileTreeOpenClick(node) {
    const path = readProjectPathFromNode(node);
    if (isActiveFilePathCandidate(path, node)) {
      recordFileTreeSelection(path, 'script');
    }
    const target = findFileTreeOpenClickTarget(node) || node;
    dispatchActivationSequence(target);
  }

  function dispatchActivationSequence(node) {
    if (!node) {
      return;
    }
    try {
      node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    } catch (_error) {
      // Ignore scroll failures in synthetic DOM test harnesses.
    }
    try {
      node.focus?.({ preventScroll: true });
    } catch (_error) {
      try {
        node.focus?.();
      } catch (_nestedError) {
        // Ignore focus failures.
      }
    }
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
      try {
        node.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      } catch (_error) {
        // Keep trying the rest of the activation sequence.
      }
    }
  }

  function dispatchKeyboardOpen(node) {
    for (const type of ['keydown', 'keyup']) {
      try {
        node?.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      } catch (_error) {
        // KeyboardEvent may be unavailable in synthetic harnesses.
      }
    }
  }

  function findFileTreeOpenClickTarget(node) {
    const selectors = [
      '.file-tree-entity-details',
      '.item-name',
      '.entity-name',
      '.file-tree-entity-button',
      '[role="button"]',
      'button'
    ];
    for (const selector of selectors) {
      let candidates = [];
      try {
        candidates = Array.from(node.querySelectorAll?.(selector) || []);
      } catch (_error) {
        candidates = [];
      }
      const candidate = candidates.find(item => !isFileTreeMenuControl(item));
      if (candidate) {
        return candidate;
      }
    }
    return node;
  }

  function isFileTreeMenuControl(node) {
    if (!node || typeof node.getAttribute !== 'function') {
      return false;
    }
    const role = node.getAttribute('role') || '';
    if (/^(?:treeitem|row)$/i.test(role)) {
      return false;
    }
    const signal = [
      node?.id || '',
      node?.className || '',
      node?.getAttribute?.('aria-label') || '',
      node?.getAttribute?.('title') || ''
    ].join(' ');
    if (/\b(?:menu|more_vert|action)\b/i.test(signal)) {
      return true;
    }
    const text = normalizeDomText(node.textContent || '');
    return /^(?:more_vert|menu|action menu)$/i.test(text);
  }

  function installFileTreeSelectionTracking() {
    const handlerKey = '__codexOverleafFileTreeSelectionHandler';
    if (typeof window.removeEventListener === 'function' && typeof window[handlerKey] === 'function') {
      window.removeEventListener('click', window[handlerKey], true);
    }
    const handler = event => {
      const path = readFileTreePathFromClickEvent(event);
      if (path) {
        recordFileTreeSelection(path, event?.isTrusted === true ? 'user' : 'script');
      }
    };
    window[handlerKey] = handler;
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('click', handler, true);
    }
  }

  function readFileTreePathFromClickEvent(event) {
    const pathNodes = typeof event?.composedPath === 'function'
      ? event.composedPath()
      : [];
    if (pathNodes.some(node => node?.id === 'codex-overleaf-panel')
      || event?.target?.closest?.('#codex-overleaf-panel')) return '';
    const insideTree = pathNodes.some(node => /(?:^|\s)(?:file-tree|project-tree|file-tree-list)(?:\s|$)/.test(String(node?.className || '')))
      || event?.target?.closest?.('.file-tree, .project-tree, .file-tree-list');
    if (!insideTree) return '';
    for (const node of pathNodes) {
      if (!node || typeof node.getAttribute !== 'function') {
        continue;
      }
      const path = readProjectPathFromNode(node);
      if (isActiveFilePathCandidate(path, node)) {
        return path;
      }
      if (isFileTreeMenuControl(node)) {
        return '';
      }
    }

    const targetNode = event?.target;
    const treeNode = targetNode?.closest?.('[role="treeitem"], [role="row"], .file-tree li, .project-tree li');
    if (treeNode && !isFileTreeMenuControl(targetNode)) {
      const path = readProjectPathFromNode(treeNode);
      if (isActiveFilePathCandidate(path, treeNode)) {
        return path;
      }
    }
    return '';
  }

  function recordFileTreeSelection(path, source) {
    const normalizedPath = normalizeSafeProjectPath(path);
    if (!window.CodexOverleafProjectFiles.isTextProjectPath(normalizedPath)) {
      return;
    }
    lastFileTreeSelection = {
      path: normalizedPath,
      source,
      time: Date.now(),
      editorIdentityBefore: getActiveEditorIdentity(),
      editorTextSignatureBefore: contentSignature(readActiveEditorText())
    };
  }

  function getRecentFileTreeSelectionPath() {
    return getSettledRecentFileTreeSelection()?.path || '';
  }

  function readActiveFilePathFromEditorBreadcrumb() {
    const roots = document.querySelectorAll?.(
      '.ol-cm-breadcrumbs, [data-testid="editor-breadcrumbs"], .editor-breadcrumbs'
    ) || [];
    for (const root of roots) {
      const path = readProjectPathFromBreadcrumbRoot(root);
      if (path) {
        return path;
      }
    }
    return '';
  }

  function readProjectPathFromBreadcrumbRoot(root) {
    const rawParts = Array.from(root.querySelectorAll?.('*') || [])
      .map(node => normalizeDomText(node.innerText || node.textContent || ''))
      .filter(Boolean);
    const parts = [];
    for (const part of rawParts) {
      if (isBreadcrumbIconText(part)) {
        continue;
      }
      if (parts[parts.length - 1] === part) {
        continue;
      }
      parts.push(part);
    }
    if (!parts.length) {
      return '';
    }
    for (let start = 0; start < parts.length; start += 1) {
      const candidate = normalizeSafeProjectPath(parts.slice(start).join('/'));
      if (window.CodexOverleafProjectFiles.isTextProjectPath(candidate) && !hasMultipleTextPathExtensions(candidate)) {
        return candidate;
      }
    }
    return '';
  }

  function isBreadcrumbIconText(text) {
    return /^(?:chevron_right|description|book_5|image|insert_drive_file|article|folder|expand_more|keyboard_arrow_down)$/i
      .test(String(text || '').trim());
  }

  function findFileTreeNode(filePath, options = {}) {
    const normalizedPath = normalizeSafeProjectPath(filePath);
    if (!normalizedPath) {
      return null;
    }
    if (normalizedPath.includes('/') && options.invalidateCache === true) {
      invalidateDomProjectPathCache();
    }
    const fileName = normalizedPath.split('/').pop();
    const allowBasenameFallback = !normalizedPath.includes('/');
    const basenameMatches = [];
    let firstPathMatch = null;
    const candidates = document.querySelectorAll('[role="treeitem"], [role="row"], .file-tree *, .project-tree *');
    for (const node of candidates) {
      const path = readProjectPathFromNode(node);
      const text = normalizeDomText(node.textContent || '');
      if (path === normalizedPath || text === normalizedPath) {
        const role = node.getAttribute?.('role') || '';
        if (/^(treeitem|row)$/i.test(role)) {
          return node;
        }
        if (!firstPathMatch) {
          firstPathMatch = node;
        }
      }
      if (allowBasenameFallback && (path === fileName || text === fileName)) {
        basenameMatches.push(node);
      }
    }
    if (firstPathMatch) {
      return firstPathMatch;
    }
    if (basenameMatches.length === 1) {
      return basenameMatches[0];
    }
    if (normalizedPath.includes('/')) {
      return findFileTreeNodeByDocId(normalizedPath, fileName);
    }
    return null;
  }

  function findFileTreeNodeByDocId(filePath, fileName) {
    const record = collectDocRecords({ includeWindowGlobals: true }).find(item => item.path === filePath);
    if (!record?.id) {
      return null;
    }
    const idSelectors = [
      `[data-entity-id="${record.id}"]`,
      `[data-doc-id="${record.id}"]`,
      `[data-file-id="${record.id}"]`,
      `[data-id="${record.id}"]`
    ];
    for (const selector of idSelectors) {
      let nodes = [];
      try {
        nodes = Array.from(document.querySelectorAll(selector));
      } catch (_error) {
        continue;
      }
      for (const node of nodes) {
        const role = node.getAttribute?.('role') || '';
        if (/^(treeitem|row)$/i.test(role)) {
          return node;
        }
      }
      if (nodes.length) {
        return nodes[0];
      }
    }
    const allNodes = document.querySelectorAll('[role="treeitem"], [role="row"], .file-tree *, .project-tree *');
    for (const node of allNodes) {
      const nodeId = readDomDocId(node);
      if (nodeId === record.id) {
        return node;
      }
    }
    return null;
  }

  async function ensureAncestorFoldersVisible(filePath, deadlineAt = Infinity) {
    const parts = String(filePath || '').split('/').filter(Boolean);
    const diagnostics = [];
    if (parts.length < 2) {
      return diagnostics;
    }

    let folderPath = '';
    for (const folderName of parts.slice(0, -1)) {
      if (Date.now() >= deadlineAt) break;
      folderPath = folderPath ? `${folderPath}/${folderName}` : folderName;
      const folderNode = findFolderTreeNode(folderPath);
      const entry = {
        path: folderPath,
        found: Boolean(folderNode),
        expandedBefore: folderNode ? isFolderExpanded(folderNode) : false,
        visibleAfter: false
      };
      if (!folderNode || isFolderExpanded(folderNode)) {
        entry.visibleAfter = hasVisibleFolderDescendant(folderPath);
        diagnostics.push(entry);
        continue;
      }
      dispatchFolderExpandClick(folderNode);
      invalidateDomProjectPathCache();
      const visible = await waitForFolderVisible(folderPath, Math.min(2000, deadlineAt - Date.now()));
      entry.visibleAfter = visible;
      if (!visible && Date.now() < deadlineAt) {
        const refreshedFolderNode = findFolderTreeNode(folderPath) || folderNode;
        if (refreshedFolderNode && refreshedFolderNode !== folderNode) {
          dispatchFolderExpandClick(refreshedFolderNode);
        } else {
          dispatchActivationSequence(folderNode);
        }
        invalidateDomProjectPathCache();
        entry.visibleAfter = await waitForFolderVisible(folderPath, Math.min(2500, deadlineAt - Date.now()));
      }
      diagnostics.push(entry);
    }
    return diagnostics;
  }

  function findFolderTreeNode(folderPath) {
    const normalizedPath = normalizeSafeProjectPath(folderPath);
    if (!normalizedPath || window.CodexOverleafProjectFiles.isTextProjectPath(normalizedPath)) {
      return null;
    }
    const folderName = normalizedPath.split('/').pop() || '';
    const matches = [];
    const candidates = document.querySelectorAll('[role="treeitem"], [role="row"], .file-tree li, .project-tree li');
    for (const node of candidates) {
      const name = readFolderNameFromNode(node);
      if (name !== folderName) {
        continue;
      }
      const inferredPath = inferFolderPathFromTreeAncestors(node, name) || name;
      if (inferredPath === normalizedPath) {
        return node;
      }
      if (name === folderName) {
        matches.push(node);
      }
    }
    return matches.length === 1 ? matches[0] : null;
  }

  function isFolderExpanded(node) {
    const expanded = node?.getAttribute?.('aria-expanded');
    if (expanded === 'true') {
      return true;
    }
    if (expanded === 'false') {
      return false;
    }
    const signal = normalizeDomText(node?.textContent || '');
    return /expand_more|folder_open/i.test(signal);
  }

  function dispatchFolderExpandClick(node) {
    const target = findFolderExpandClickTarget(node) || node;
    dispatchActivationSequence(target);
  }

  function findFolderExpandClickTarget(node) {
    const selectors = [
      '.file-tree-entity-button',
      '.item-name',
      '.entity-name',
      '[role="button"]',
      'button'
    ];
    for (const selector of selectors) {
      let candidates = [];
      try {
        candidates = Array.from(node.querySelectorAll?.(selector) || []);
      } catch (_error) {
        candidates = [];
      }
      const candidate = candidates.find(item => !isFileTreeMenuControl(item));
      if (candidate) {
        return candidate;
      }
    }
    return node;
  }

  async function waitForFolderVisible(folderPath, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const folderNode = findFolderTreeNode(folderPath);
      if (!folderNode || isFolderExpanded(folderNode) || hasVisibleFolderDescendant(folderPath)) {
        return true;
      }
      await delay(Math.min(100, Math.max(0, deadline - Date.now())));
    }
    return hasVisibleFolderDescendant(folderPath);
  }

  function hasVisibleFolderDescendant(folderPath) {
    const prefix = `${folderPath}/`;
    return collectDomProjectPaths().some(path => path.startsWith(prefix));
  }

  function projectPathExists(filePath) {
    if (!filePath) {
      return false;
    }
    const normalizedPath = normalizeSafeProjectPath(filePath);
    if (!normalizedPath) {
      return false;
    }
    if (getActiveFilePath() === normalizedPath) {
      return true;
    }
    if (findFileTreeNode(normalizedPath)) {
      return true;
    }
    return collectDocRecords().some(record => record.path === normalizedPath);
  }

  function collectProjectTextPaths(activePath) {
    const docRecords = collectDocRecords();
    const rawPaths = [
      activePath,
      ...docRecords.map(record => record.path),
      ...collectInternalProjectPaths(),
      ...collectDomProjectPaths()
    ];
    const paths = window.CodexOverleafProjectFiles.collectUniqueTextPaths(rawPaths, 80);
    if (docRecords.truncated) {
      paths.truncated = true;
    }
    return paths;
  }

  function collectDocRecords(options = {}) {
    const seen = new Set();
    const records = [];
    for (const record of [...collectInternalDocRecords(options), ...collectDomDocRecords()]) {
      if (!record?.id || !window.CodexOverleafProjectFiles.isTextProjectPath(record.path)) {
        continue;
      }
      const key = `${record.path}:${record.id}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      records.push(record);
      if (records.length >= 120) {
        // The internal collector also stops here, so exhaustion is unproven.
        records.truncated = true;
        break;
      }
    }
    return records;
  }

  function collectInternalDocRecords(options = {}) {
    const records = [];
    const seenObjects = new WeakSet();
    const seenRecords = new Set();
    const roots = collectInternalRoots(options);

    for (const root of roots) {
      walkInternalDocTree(root, '', 0);
      if (records.length >= 120) {
        break;
      }
    }

    return records;

    function walkInternalDocTree(value, folderPath, depth) {
      if (!value || depth > 7 || records.length >= 120 || typeof value !== 'object') {
        return;
      }
      if (isDomLikeObject(value) || seenObjects.has(value)) {
        return;
      }
      seenObjects.add(value);

      if (Array.isArray(value)) {
        for (const item of value.slice(0, 250)) {
          walkInternalDocTree(item, folderPath, depth + 1);
        }
        return;
      }

      const ownName = readObjectPathName(value);
      const ownId = readObjectDocId(value);
      const normalizedOwnName = normalizeSafeProjectPath(ownName);
      const ownPath = normalizedOwnName && normalizedOwnName.includes('/')
        ? normalizedOwnName
        : joinPath(folderPath, normalizedOwnName);

      if (ownId && window.CodexOverleafProjectFiles.isTextProjectPath(ownPath)) {
        const key = `${ownPath}:${ownId}`;
        if (!seenRecords.has(key)) {
          seenRecords.add(key);
          records.push({
            path: ownPath,
            id: ownId
          });
        }
      }

      const nextFolderPath = normalizedOwnName && !window.CodexOverleafProjectFiles.isTextProjectPath(normalizedOwnName)
        ? joinPath(folderPath, normalizedOwnName)
        : folderPath;

      for (const key of Object.keys(value).slice(0, 220)) {
        if (!/project|root|folder|folders|children|entities|entity|docs|doc|file|files|tree|scope|state|data|metadata|meta/i.test(key)) {
          continue;
        }
        let child;
        try {
          child = value[key];
        } catch (_error) {
          continue;
        }
        walkInternalDocTree(child, nextFolderPath, depth + 1);
      }
    }
  }

  function collectInternalRoots(options = {}) {
    const roots = [window._ide, window.Overleaf, window.overleaf, window.OL].filter(Boolean);
    if (options.includeWindowGlobals === false) {
      return uniqueNodes(roots);
    }
    for (const key of Object.keys(window).slice(0, 2500)) {
      if (!/ide|overleaf|sharelatex|project|root|folder|doc|file|entity|state|meta|bootstrap|ol/i.test(key)) {
        continue;
      }
      try {
        const value = window[key];
        if (value && typeof value === 'object') {
          roots.push(value);
        }
      } catch (_error) {
        // Ignore guarded globals.
      }
    }
    return uniqueNodes(roots);
  }

  function collectInternalRootKeys() {
    return Object.keys(window)
      .filter(key => /ide|overleaf|sharelatex|project|root|folder|doc|file|entity|state|meta|bootstrap|ol/i.test(key))
      .slice(0, 40);
  }

  function collectDomDocRecords() {
    const selectors = [
      '[role="treeitem"]',
      '[role="row"]',
      '.file-tree *',
      '.project-tree *',
      '[data-entity-id]',
      '[data-doc-id]',
      '[data-id]',
      '[data-file-id]'
    ];
    const nodes = uniqueNodes(selectors.flatMap(selector => Array.from(document.querySelectorAll(selector)).slice(0, 600)));
    const records = [];
    const seen = new Set();

    for (const node of nodes) {
      const path = readProjectPathFromNode(node);
      const id = readDomDocId(node);
      if (!path || !id) {
        continue;
      }
      const key = `${path}:${id}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      records.push({
        path,
        id,
        source: 'dom'
      });
    }

    return records;
  }

  function readDomDocId(node) {
    let current = node;
    for (let depth = 0; current && depth < 5; depth += 1) {
      for (const attr of ['data-entity-id', 'data-doc-id', 'data-id', 'data-file-id', 'data-ol-id', 'id']) {
        const value = current.getAttribute?.(attr) || '';
        const match = value.match(/[a-f0-9]{24}/i);
        if (match) {
          return match[0];
        }
      }
      current = current.parentElement;
    }
    return '';
  }

  function readObjectPathName(value) {
    for (const key of ['path', 'pathname', 'filePath', 'name', 'fileName', 'displayName']) {
      const candidate = value?.[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate;
      }
    }
    return '';
  }

  function readObjectDocId(value) {
    for (const key of ['_id', 'id', 'docId', 'doc_id', 'entityId']) {
      const candidate = value?.[key];
      if (typeof candidate === 'string' && /^[a-f0-9]{24}$/i.test(candidate)) {
        return candidate;
      }
    }
    return '';
  }

  function isDomLikeObject(value) {
    return value === window
      || value === document
      || (NodeCtor && value instanceof NodeCtor)
      || (EventTargetCtor && value instanceof EventTargetCtor && value.constructor?.name !== 'Object');
  }

  function joinPath(folderPath, name) {
    const cleanName = normalizeSafeProjectPath(name);
    const cleanFolder = normalizeSafeProjectPath(folderPath);
    if (!cleanName) {
      return cleanFolder;
    }
    return cleanFolder ? `${cleanFolder}/${cleanName}` : cleanName;
  }


  function collectInternalProjectPaths() {
    const paths = [];
    const roots = [window._ide, window.Overleaf, window.overleaf, window.OL].filter(Boolean);
    for (const root of roots) {
      collectPathLikeValues(root, paths, 0);
      if (paths.length >= 200) {
        break;
      }
    }
    return paths;
  }

  function collectPathLikeValues(value, paths, depth) {
    if (!value || depth > 3 || paths.length >= 200) {
      return;
    }

    if (typeof value === 'string') {
      if (window.CodexOverleafProjectFiles.isTextProjectPath(value)) {
        paths.push(value);
      }
      return;
    }

    if (typeof value !== 'object') {
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value.slice(0, 80)) {
        collectPathLikeValues(item, paths, depth + 1);
      }
      return;
    }

    for (const key of Object.keys(value).slice(0, 100)) {
      const child = value[key];
      if (/path|name|file|doc/i.test(key)) {
        collectPathLikeValues(child, paths, depth + 1);
      } else if (child && typeof child === 'object' && /project|file|doc|root|entities|tree/i.test(key)) {
        collectPathLikeValues(child, paths, depth + 1);
      }
    }
  }

  function collectDomProjectPaths() {
    const selectors = [
      '[role="treeitem"]',
      '[role="row"]',
      '.file-tree li',
      '.file-tree [data-entity-id]',
      '.file-tree [data-testid]',
      '.project-tree li',
      '.project-tree [data-entity-id]'
    ];
    const candidates = [];
    for (const selector of selectors) {
      candidates.push(...Array.from(document.querySelectorAll(selector)).slice(0, 500));
    }

    return Array.from(new Set(candidates.map(node => readProjectPathFromNode(node)).filter(Boolean)));
  }

  function readProjectPathFromNode(node) {
    const explicitAttrPath = [
      node.getAttribute('data-path'),
      node.getAttribute('data-file-path')
    ].map(normalizeProjectPathCandidate).find(Boolean);
    if (explicitAttrPath) {
      if (explicitAttrPath.includes('/')) {
        return explicitAttrPath;
      }
      return resolveProjectPathFromDomDocId(node, explicitAttrPath)
        || inferPathFromTreeAncestors(node, explicitAttrPath)
        || (node.parentElement ? resolveProjectPathFromDomTree(node, explicitAttrPath) : '')
        || explicitAttrPath;
    }

    const attrPath = normalizeProjectPathCandidate(node.getAttribute('data-name'));
    if (attrPath) {
      if (!attrPath.includes('/')) {
        return inferPathFromTreeAncestors(node, attrPath)
          || resolveProjectPathFromDomDocId(node, attrPath)
          || resolveProjectPathFromDomTree(node, attrPath)
          || attrPath;
      }
      return attrPath;
    }

    const labelPath = [
      node.getAttribute('aria-label'),
      node.getAttribute('title')
    ].map(normalizeProjectPathCandidate).find(Boolean);
    if (labelPath) {
      if (!labelPath.includes('/')) {
        return inferPathFromTreeAncestors(node, labelPath)
          || resolveProjectPathFromDomDocId(node, labelPath)
          || resolveProjectPathFromDomTree(node, labelPath)
          || labelPath;
      }
      return labelPath;
    }

    const textPath = normalizeProjectPathCandidate(readFileTreeNodeText(node));
    if (!textPath) {
      const docIdPath = resolveProjectPathFromDomDocId(node);
      const domTreePath = resolveProjectPathFromDomTree(node);
      return docIdPath || domTreePath;
    }
    if (!textPath.includes('/')) {
      return inferPathFromTreeAncestors(node, textPath)
        || resolveProjectPathFromDomDocId(node, textPath)
        || resolveProjectPathFromDomTree(node, textPath)
        || textPath;
    }
    return textPath;
  }

  function isActiveFilePathCandidate(path, node) {
    if (!path || !window.CodexOverleafProjectFiles.isTextProjectPath(path)) {
      return false;
    }
    if (hasMultipleTextPathExtensions(path)) {
      return false;
    }
    if (isFolderTreeNode(node)) {
      return false;
    }
    const text = normalizeDomText(node?.textContent || '');
    return !hasMultipleTextPathExtensions(text);
  }

  function isFolderTreeNode(node) {
    const expanded = node?.getAttribute?.('aria-expanded');
    return (expanded === 'true' || expanded === 'false') && Boolean(readFolderNameFromNode(node));
  }

  function resolveProjectPathFromDomTree(node, pathHint = '') {
    const cache = getDomProjectPathCache();
    const normalizedHint = normalizeSafeProjectPath(pathHint);
    let current = node || null;
    for (let depth = 0; current && depth < 8; depth += 1) {
      const resolvedPath = cache.get(current) || '';
      if (resolvedPath && pathMatchesHint(resolvedPath, normalizedHint)) {
        return resolvedPath;
      }
      current = current.parentElement;
    }
    return '';
  }

  function pathMatchesHint(path, hint) {
    if (!hint) {
      return true;
    }
    if (hint.includes('/')) {
      return path === hint;
    }
    return (path.split('/').pop() || '') === hint;
  }

  function getDomProjectPathCache() {
    const now = Date.now();
    if (domProjectPathCache && now - domProjectPathCacheTime < 1000) {
      return domProjectPathCache;
    }

    const pathByNode = new WeakMap();
    const visited = new WeakSet();
    const roots = uniqueNodes([
      ...collectElements('.file-tree', 20),
      ...collectElements('.project-tree', 20),
      ...collectElements('.file-tree-inner', 20),
      ...collectElements('[role="tree"]', 40)
    ]);
    for (const root of roots) {
      walkDomProjectTree(root, '', 0, pathByNode, visited);
    }

    domProjectPathCache = pathByNode;
    domProjectPathCacheTime = now;
    return domProjectPathCache;
  }

  function walkDomProjectTree(node, folderPath, depth, pathByNode, visited) {
    if (!node || depth > 60 || visited.has(node)) {
      return;
    }
    visited.add(node);

    const filePath = readFilePathFromTreeNodeSelf(node, folderPath);
    const folderName = filePath ? '' : readFolderNameFromNode(node);
    const nextFolderPath = folderName ? joinPath(folderPath, folderName) : folderPath;
    if (filePath) {
      pathByNode.set(node, filePath);
    }

    const children = Array.from(node.children || []);
    let pendingSiblingFolderPath = '';
    for (const child of children) {
      const childFilePath = readFilePathFromTreeNodeSelf(child, nextFolderPath);
      const childFolderName = childFilePath ? '' : readFolderNameFromNode(child);
      const childIsNestedList = isNestedFolderListNode(child);
      const childFolderPath = childIsNestedList && pendingSiblingFolderPath
        ? pendingSiblingFolderPath
        : nextFolderPath;
      walkDomProjectTree(child, childFolderPath, depth + 1, pathByNode, visited);

      if (childFolderName) {
        pendingSiblingFolderPath = joinPath(nextFolderPath, childFolderName);
      } else if (!childIsNestedList && childFilePath) {
        pendingSiblingFolderPath = '';
      } else if (childIsNestedList && pendingSiblingFolderPath) {
        pendingSiblingFolderPath = '';
      }
    }
  }

  function isNestedFolderListNode(node) {
    const className = String(node?.className || '');
    const role = node?.getAttribute?.('role') || '';
    return /file-tree-folder-list/i.test(className)
      || (role === 'tree' && !/file-tree-list/i.test(className));
  }

  function readFilePathFromTreeNodeSelf(node, folderPath) {
    const candidates = [
      node.getAttribute?.('data-path'),
      node.getAttribute?.('data-file-path'),
      node.getAttribute?.('data-name'),
      node.getAttribute?.('aria-label'),
      node.getAttribute?.('title'),
      readFileTreeNodeText(node)
    ];
    for (const value of candidates) {
      const path = normalizeProjectPathCandidate(value);
      if (!path) {
        continue;
      }
      const resolvedPath = path.includes('/') ? path : joinPath(folderPath, path);
      if (window.CodexOverleafProjectFiles.isTextProjectPath(resolvedPath)) {
        return resolvedPath;
      }
    }
    return '';
  }

  function resolveProjectPathFromDomDocId(node, pathHint = '') {
    const id = readDomDocId(node);
    if (!id) {
      return '';
    }
    const resolvedPath = getInternalDocPathByIdMap().get(id) || '';
    if (!resolvedPath) {
      return '';
    }
    const normalizedHint = normalizeSafeProjectPath(pathHint);
    if (!normalizedHint) {
      return resolvedPath;
    }
    if (normalizedHint.includes('/')) {
      return resolvedPath === normalizedHint ? resolvedPath : '';
    }
    const resolvedName = resolvedPath.split('/').pop() || '';
    return resolvedName === normalizedHint ? resolvedPath : '';
  }

  function getInternalDocPathByIdMap() {
    const now = Date.now();
    if (internalDocPathByIdCache && now - internalDocPathByIdCacheTime < 1000) {
      return internalDocPathByIdCache;
    }

    const byId = new Map();
    const ambiguousIds = new Set();
    for (const record of collectInternalDocRecords({ includeWindowGlobals: false })) {
      if (!record?.id || !window.CodexOverleafProjectFiles.isTextProjectPath(record.path)) {
        continue;
      }
      const existingPath = byId.get(record.id);
      if (existingPath && existingPath !== record.path) {
        ambiguousIds.add(record.id);
        continue;
      }
      byId.set(record.id, record.path);
    }
    for (const id of ambiguousIds) {
      byId.delete(id);
    }
    internalDocPathByIdCache = byId;
    internalDocPathByIdCacheTime = now;
    return internalDocPathByIdCache;
  }

  function normalizeProjectPathCandidate(value) {
    const text = String(value || '').trim();
    if (!text || hasMultipleTextPathExtensions(text)) {
      return '';
    }
    const normalized = normalizeSafeProjectPath(text);
    return normalized && window.CodexOverleafProjectFiles.isTextProjectPath(normalized) ? normalized : '';
  }

  function normalizeDomText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function hasMultipleTextPathExtensions(value) {
    const text = normalizeDomText(value);
    const pattern = new RegExp(`\\.${TEXT_PATH_EXTENSION_PATTERN}`, 'gi');
    const matches = text.match(pattern) || [];
    if (matches.length > 1) {
      return true;
    }
    return false;
  }

  function readFileTreeNodeText(node) {
    // Icon ligatures can be valid filename prefixes; use the actual label.
    const names = Array.from(node.querySelectorAll?.('.item-name') || []);
    if (names.length > 1) return '';
    return names.length === 1 ? names[0].textContent || '' : node.textContent || '';
  }

  function inferPathFromTreeAncestors(node, fileName) {
    const folders = [];
    let current = node?.parentElement || null;
    for (let depth = 0; current && depth < 8; depth += 1) {
      const folderName = readFolderNameFromNode(current);
      if (folderName) {
        folders.unshift(folderName);
      }
      current = current.parentElement;
    }
    if (!folders.length) {
      return '';
    }
    const path = normalizeSafeProjectPath([...folders, fileName].join('/'));
    return window.CodexOverleafProjectFiles.isTextProjectPath(path) ? path : '';
  }

  function inferFolderPathFromTreeAncestors(node, folderName) {
    const folders = [];
    let current = node?.parentElement || null;
    for (let depth = 0; current && depth < 8; depth += 1) {
      const parentFolderName = readFolderNameFromNode(current);
      if (parentFolderName) {
        folders.unshift(parentFolderName);
      }
      current = current.parentElement;
    }
    const path = normalizeSafeProjectPath([...folders, folderName].join('/'));
    return path && !window.CodexOverleafProjectFiles.isTextProjectPath(path) ? path : '';
  }

  function invalidateDomProjectPathCache() {
    domProjectPathCache = null;
    domProjectPathCacheTime = 0;
  }

  function readFolderNameFromNode(node) {
    const candidates = [
      node.getAttribute?.('data-name'),
      node.getAttribute?.('aria-label'),
      node.getAttribute?.('title')
    ];
    for (const value of candidates) {
      const folderName = normalizeFolderName(value);
      if (folderName) {
        return folderName;
      }
    }
    return '';
  }

  function normalizeFolderName(value) {
    const text = normalizeDomText(value);
    if (!text || /[\\/]/.test(text) || window.CodexOverleafProjectFiles.isTextProjectPath(text)) {
      return '';
    }
    if (new RegExp(`\\.${TEXT_PATH_EXTENSION_PATTERN}\\b`, 'i').test(text)) {
      return '';
    }
    if (/^(?:description|article|book_5|insert_drive_file|draft|text_snippet|note|chevron_right|expand_more|folder_open|folder|expand|collapse|open|close|menu)\b/i.test(text)) {
      return '';
    }
    if (/(?:more_vert|action menu|Menu)$/i.test(text)) {
      return '';
    }
    if (!/^[\w .@+-]+$/.test(text) || text.length > 80) {
      return '';
    }
    return text;
  }

  async function waitForActiveFile(filePath, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (getActiveFilePath() === filePath) {
        return true;
      }
      await delay(100);
    }
    return getActiveFilePath() === filePath;
  }

  async function waitForActiveEditorText(filePath, timeoutMs, options = {}) {
    const deadline = Date.now() + timeoutMs;
    const projectId = options.projectId || getProjectId();
    const identityDeadline = Math.min(deadline, Date.now() + ACTIVE_EDITOR_STABILITY_MS);
    let lastText = '';
    let stableView = null, stablePath = '', stableDocumentId = '', stableSince = 0, mismatch = null;
    while (Date.now() < deadline) {
      if (getProjectId() !== projectId) return { ok: false, code: 'document_identity_mismatch', reason: 'project_changed' };
      const activePath = options.passive ? getEditorStoreFilePath({ passive: true }) : getActiveFilePath();
      const activeFileMatches = Boolean(activePath) && (!filePath || activePath === filePath);
      const capture = captureEditorDocument({ path: filePath || activePath, projectId });
      mismatch = capture.identityState === 'mismatch' || capture.reason === 'navigation_conflict'
        ? { ...capture, identityState: 'mismatch' } : null;
      let text, identity, observed;
      try {
        identity = getActiveEditorIdentity();
        text = capture.ok ? capture.text : readActiveEditorText();
        if (identity?.type === 'codemirror-view') observed = identity.doc?.toString?.();
        else if (identity?.type === 'textarea') observed = identity.node?.value;
        else if (identity?.type === 'contenteditable') observed = identity.node?.innerText ?? identity.node?.textContent;
      } catch (_error) { text = undefined; }
      const view = capture.ok ? capture.view : identity?.view || identity?.node;
      lastText = text;
      const knownEmptyEditor = options.allowEmpty === true && typeof text === 'string' && !text.trim()
        && typeof observed === 'string' && observed === text;
      const textReady = options.requireEmpty === true ? knownEmptyEditor
        : knownEmptyEditor || window.CodexOverleafProjectFiles.isUsableProjectFileContent(text);
      const signatureChanged = capture.ok || !options.notSignature || contentSignature(text) !== options.notSignature;
      const identityReady = capture.ok || (capture.identityState === 'unavailable' && capture.reason !== 'navigation_conflict'
        && Date.now() >= identityDeadline);
      if (activeFileMatches && view && textReady && signatureChanged && identityReady) {
        const documentId = capture.documentIdentity?.documentId || '';
        if (view !== stableView || activePath !== stablePath || documentId !== stableDocumentId) {
          stableView = view; stablePath = activePath; stableDocumentId = documentId; stableSince = Date.now();
        } else if (Date.now() - stableSince >= ACTIVE_EDITOR_STABILITY_MS) {
          const provenance = StaleGuard.assessDocumentProvenance({ path: activePath, text, references: options.references,
            projectId, documentIdentity: capture.documentIdentity });
          if (provenance.ok) {
            if (!capture.ok) return { ok: true, text, identityState: 'fallback' };
            const serialized = serializeEditorCapture(capture);
            if (serialized.ok) return { ok: true, text, capture, documentIdentity: serialized.documentIdentity, identityState: 'match' };
            mismatch = serialized;
            stableView = null;
          } else {
            mismatch = provenance;
          }
        }
      } else {
        stableView = null;
      }
      await delay(Math.max(0, Math.min(150, deadline - Date.now())));
    }
    return {
      ok: false,
      text: lastText,
      ...(mismatch || {}),
      reason: mismatch?.code || `Editor content was not ready for ${filePath || 'active file'}; last length ${String(lastText || '').length}`
    };
  }

  function contentSignature(content) {
    const text = String(content || '');
    return `${text.length}:${text.slice(0, 120)}:${text.slice(-120)}`;
  }

  function findFileTreeManager() {
    const roots = [window._ide, window.Overleaf, window.overleaf, window.OL].filter(Boolean);
    for (const root of roots) {
      for (const key of Object.keys(root)) {
        if (/file.*tree|tree.*file|file.*manager|entity.*manager/i.test(key) && root[key] && typeof root[key] === 'object') {
          return root[key];
        }
      }
    }
    return window._ide?.fileTreeManager || window._ide?.fileTree || null;
  }

  function findHistoryObject() {
    const roots = [window._ide, window.Overleaf, window.overleaf, window.OL].filter(Boolean);
    for (const root of roots) {
      for (const key of Object.keys(root)) {
        if (/history/i.test(key) && root[key] && typeof root[key] === 'object') {
          return root[key];
        }
      }
    }
    return null;
  }

  function delay(ms) {
    return new Promise(resolve => window.setTimeout(resolve, ms));
  }

    async function navigateToFile(filePath, options = {}) {
      const normalizedPath = normalizeSafeProjectPath(filePath);
      if (!normalizedPath) {
        return {
          loaded: false,
          editorReady: false,
          reason: 'Invalid file path'
        };
      }
      const opened = await openFileByPath(normalizedPath);
      if (!opened.ok) {
        return {
          loaded: false,
          editorReady: false,
          reason: opened.reason || 'Could not open file'
        };
      }
      const ready = await waitForActiveEditorText(normalizedPath, resolveTimeoutMs(options, 2500));
      return {
        loaded: true,
        editorReady: ready.ok === true,
        method: opened.method,
        reason: ready.ok ? '' : ready.reason
      };
    }

    async function createFile(filePath, content, options = {}) {
      return callFileTreeMutation({
        type: 'create',
        path: filePath,
        content
      }, options);
    }

    async function renameFile(fromPath, toPath, options = {}) {
      return callFileTreeMutation({
        type: 'rename',
        path: fromPath,
        to: toPath
      }, options);
    }

    async function deleteFile(filePath, options = {}) {
      return callFileTreeMutation({
        type: 'delete',
        path: filePath
      }, options);
    }

    async function callFileTreeMutation(rawOperation, options = {}) {
      const operation = {
        ...rawOperation,
        path: normalizeSafeProjectPath(rawOperation.path),
        to: rawOperation.to ? normalizeSafeProjectPath(rawOperation.to) : rawOperation.to
      };
      if (!operation.path || ((operation.type === 'rename' || operation.type === 'move') && !operation.to)) {
        return buildTreeContractResult(operation, false, 'Invalid file-tree path');
      }

      const manager = findFileTreeManager();
      for (const methodName of fileTreeMethodNames(operation.type)) {
        const method = manager?.[methodName];
        if (typeof method !== 'function') {
          continue;
        }
        try {
          if (operation.type === 'create') {
            await method.call(manager, operation.path, normalizeCreateFileContent(operation.path, operation.content));
          } else if (operation.type === 'rename' || operation.type === 'move') {
            await method.call(manager, operation.path, operation.to);
          } else if (operation.type === 'delete') {
            await method.call(manager, operation.path);
          }
          await delay(120);
          return buildTreeContractResult(operation, verifyTreeMutation(operation), '', 'fileTreeManager.' + methodName);
        } catch (_error) {
          // Try the next known Overleaf file-tree method.
        }
      }
      return buildTreeContractResult(operation, false, 'No supported Overleaf file-tree method was detected');
    }

    function normalizeCreateFileContent(filePath, content) {
      if (content instanceof Uint8Array) {
        const fileName = String(filePath || '').split('/').filter(Boolean).pop() || 'asset';
        if (typeof File === 'function') {
          return new File([content], fileName);
        }
        return new Blob([content]);
      }
      return String(content || '');
    }

    function verifyTreeMutation(operation) {
      if (operation.type === 'delete') {
        return !projectPathExists(operation.path);
      }
      if (operation.type === 'rename' || operation.type === 'move') {
        return Boolean(operation.to && projectPathExists(operation.to) && !projectPathExists(operation.path));
      }
      return projectPathExists(operation.path);
    }

    function buildTreeContractResult(operation, ok, reason = '', method = '') {
      if (operation.type === 'delete') {
        return {
          deleted: ok,
          reason: ok ? '' : reason,
          method
        };
      }
      if (operation.type === 'rename' || operation.type === 'move') {
        return {
          renamed: ok,
          reason: ok ? '' : reason,
          method
        };
      }
      return {
        created: ok,
        reason: ok ? '' : reason,
        method
      };
    }

    function resolveTimeoutMs(options = {}, fallback) {
      const value = Number(options.timeoutMs);
      return Number.isFinite(value) && value >= 0 ? value : fallback;
    }

    installFileTreeSelectionTracking();

    return {
      collectDocRecords,
      collectDomProjectPaths,
      collectInternalRootKeys,
      collectProjectTextPaths,
      contentSignature,
      invalidateDomProjectPathCache,
      createFile,
      deleteFile,
      fileTreeMethodNames,
      findFileTreeManager,
      findFileTreeNode,
      findHistoryObject,
      getActiveFilePath,
      getEditorStoreFilePath,
      getRecentFileTreeSelectionPath,
      getProjectId,
      resolveTargetDocument,
      captureEditorDocument,
      isCaptureCurrent,
      serializeEditorCapture,
      navigateToFile,
      openFileByPath,
      projectPathExists,
      readProjectPathFromNode,
      renameFile,
      waitForActiveEditorText,
      waitForActiveFile
    };
  }

  function fallbackNormalizeSafeProjectPath(value) {
    const text = String(value || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '').trim();
    if (!text || text.split('/').some(part => !part || part === '.' || part === '..')) {
      return '';
    }
    return text;
  }

  function fileTreeMethodNames(type) {
    return {
      create: ['createDoc', 'createFile', 'addDoc', 'addFile'], rename: ['renameEntity', 'renameFile', 'renameDoc'],
      move: ['moveEntity', 'moveFile', 'moveDoc'], delete: ['deleteEntity', 'deleteFile', 'deleteDoc', 'removeEntity']
    }[type] || [];
  }
  return { create, fileTreeMethodNames, ACTIVE_EDITOR_STABILITY_MS };
});
