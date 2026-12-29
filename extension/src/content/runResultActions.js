(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./runCompletionMeta'), require('../shared/panelIcons'));
  else root.CodexOverleafModuleRegistry.define('RunResultActions', ['RunCompletionMeta', 'PanelIcons'], factory);
})(typeof window !== 'undefined' ? window : globalThis, function (RunCompletionMeta, SharedPanelIcons) {
  'use strict';

  const { splitFlatCompletionReport, projectNotStartedRun, projectFinishedRun, projectCompletionConclusion, projectCompletionBody, projectCompletionMeta, summarizeCompletionMeta } = RunCompletionMeta;


  const QUOTE_EXCLUSIONS = [
    '.run-outcome', '.run-outcome-details', '.run-final-heading',
    '.run-final-answer__meta', '.run-final-answer__facts', '.run-system-label',
    '.run-change-summary', '.run-change-receipts',
    'button', '[role="button"]', '.codex-line-reference', '[data-code-copy-status]'
  ].join(', ');
  const VERBATIM = 'pre, code, [data-quote-source="user"]';
  const tagOf = node => node.tagName?.toLowerCase();

  function elementFor(node) {
    return node?.nodeType === 1 ? node : node?.parentElement;
  }

  function isQuoteExcluded(node) {
    return Boolean(elementFor(node)?.closest(QUOTE_EXCLUSIONS));
  }

  function extractNodeText(node) {
    return extractText(node, null);
  }

  function extractRangeText(range) {
    if (!range || range.collapsed || isQuoteExcluded(range.commonAncestorContainer)) return '';
    const common = range.commonAncestorContainer;
    const element = elementFor(common);
    // Use the enclosing formula or table to retain TeX and cell/row separators.
    // Keep a selection within one cell rooted at its original ancestor.
    const tableBoundary = element?.closest('td, th, table');
    const root = element?.closest('.run-math') || (tableBoundary?.matches('table') ? tableBoundary : common);
    return extractText(root, range, Boolean(element?.closest(VERBATIM)));
  }

  function extractText(node, range, verbatim = false) {
    if (range && (!range.intersectsNode(node) || node.matches?.(QUOTE_EXCLUSIONS))) return '';
    if (node.nodeType === 3) {
      const text = String(node.textContent || '');
      const start = range?.startContainer === node ? range.startOffset : 0;
      const end = range?.endContainer === node ? range.endOffset : text.length;
      const selected = text.slice(Math.max(0, Math.min(start, text.length)), Math.max(0, Math.min(end, text.length)));
      return verbatim ? selected : selected.replace(/\s+/g, ' ');
    }
    // A code block's "Copied" announcement is not part of the answer.
    if (node.dataset && 'codeCopyStatus' in node.dataset) return '';
    const tag = tagOf(node);
    if (tag === 'br') return '\n';
    if (tag === 'pre' || tag === 'code') {
      if (!range) return node.textContent || '';
      verbatim = true;
    }
    if (node.classList?.contains('run-math')) {
      const source = node.dataset.mathRendered === 'false'
        ? node.textContent || ''
        : node.querySelector('annotation[encoding="application/x-tex"]')?.textContent || '';
      const delimiter = node.dataset.mathDisplay === 'block' ? '$$' : '$';
      return source ? `${delimiter}${source}${delimiter}` : '';
    }
    const children = Array.from(node.childNodes || []);
    const read = child => extractText(child, range, verbatim);
    if (tag === 'ul' || tag === 'ol') {
      const start = Number(node.getAttribute('start') || 1);
      return children.filter(child => tagOf(child) === 'li')
        .map((child, index) => {
          const value = read(child);
          if (range && !value) return null;
          return `${tag === 'ol' ? `${start + index}. ` : '- '}${value}`;
        }).filter(item => item !== null).join('\n');
    }
    if (tag === 'table') {
      return Array.from(node.querySelectorAll('tr'), row => {
        if (!range) return Array.from(row.children, read).join('\t');
        if (!range.intersectsNode(row) || isQuoteExcluded(row)) return null;
        return Array.from(row.children).filter(cell => range.intersectsNode(cell) && !isQuoteExcluded(cell))
          .map(read).join('\t');
      }).filter(row => row !== null).join('\n');
    }
    // The synced-files header is chrome; each change chip copies as its
    // "file: operation" line rather than the glued visible parts.
    if (node.classList?.contains('run-change-summary')) return '';
    if (node.classList?.contains('run-change-receipt') && node.getAttribute?.('aria-label')) {
      return node.getAttribute('aria-label');
    }
    let text = '';
    let previousBlock = false;
    for (const child of children) {
      const value = read(child);
      if (!value) continue;
      const block = /^(p|h[1-6]|blockquote|ul|ol|pre|table|div)$/.test(tagOf(child))
        || child.dataset?.mathDisplay === 'block';
      if (text && (previousBlock || block)) {
        const newlines = (text.match(/\n*$/)?.[0].length || 0) + (value.match(/^\n*/)?.[0].length || 0);
        text += '\n'.repeat(Math.max(0, 2 - newlines));
      }
      text += value;
      previousBlock = block;
    }
    return text;
  }

  function isAntigravityRun(run) {
    return Boolean(
      run?.executionSnapshot?.providerId === 'antigravity'
      || run?.providerId === 'antigravity'
      || String(run?.codexThreadId || '').startsWith('agy:')
    );
  }

  function create(deps = {}) {
    const {
      tr,
      forkRunFromNode,
      getActiveProviderId,
      PanelIcons = SharedPanelIcons,
      showPluginToast,
      document: documentRef = globalThis.document,
      navigator: navigatorRef = globalThis.navigator,
      setTimeout: setTimer = globalThis.setTimeout,
      clearTimeout: clearTimer = globalThis.clearTimeout
    } = deps;
    const COPY_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><g transform="translate(.75 .75)"><rect x="6.5" y="6.5" width="9" height="9" rx="2"/><path d="M13.5 6.5V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6.5a2 2 0 0 0 2 2h1.5"/></g></svg>';
    const COPIED_ICON = () => PanelIcons.svg('check');
    const COPIED_MS = 1500;
    const copiedTimers = new WeakMap();
    const copyStatus = new WeakMap();

    function configureResultActions(root, run) {
      const actions = root.querySelector('.run-result-actions');
      const reports = root.querySelectorAll('.run-completion-report');
      const report = reports[reports.length - 1];
      if (!actions || !report) return;
      // Share one row with the facts summary when it exists; the expandable
      // details list stays below both.
      const factsToggle = report.querySelector(':scope > .run-final-answer__facts > .run-final-answer__facts-sum');
      if (factsToggle) factsToggle.after(actions);
      else {
        // Without a facts summary, the report's own Details toggle shares the row.
        const details = report.querySelector(':scope > .run-outcome-details, :scope > .run-outcome-footer > .run-outcome-details');
        if (details) {
          let footer = details.parentElement.matches('.run-outcome-footer') ? details.parentElement : null;
          if (!footer) {
            footer = documentRef.createElement('div');
            footer.className = 'run-outcome-footer';
            details.before(footer);
            footer.append(details);
          }
          footer.append(actions);
        } else report.append(actions);
      }
      actions.hidden = false;
      configureCopyButton(root);
      configureForkButton(root, run);
    }

    function configureForkButton(root, run) {
      const existing = root.querySelector('[data-run-fork]');
      const button = existing.cloneNode(true);
      existing.replaceWith(button);
      const antigravityTurn = isAntigravityRun(run);
      const antigravity = antigravityTurn || getActiveProviderId?.() === 'antigravity';
      const available = !antigravity
        && run.forkSnapshot !== true
        && run.status !== 'running'
        && Boolean(run.codexTurnId)
        && typeof forkRunFromNode === 'function';
      button.hidden = false;
      button.disabled = !available;
      button.title = tr(available ? 'forkRunTitle'
        : antigravityTurn ? 'forkRunUnsupportedAntigravityTurn'
          : antigravity ? 'forkRunUnsupportedAntigravity' : 'forkRunUnavailable');
      button.setAttribute('aria-label', button.title);
      button.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path transform="translate(.5 0)" d="M3 10h3.5c3.5 0 4.2-4 7.5-4h2m-2.5-2.5L16 6l-2.5 2.5M6.5 10c3.5 0 4.2 4 7.5 4h2m-2.5-2.5L16 14l-2.5 2.5"/></svg>';
      if (!available) return;
      button.addEventListener('click', async event => {
        event.stopPropagation();
        button.disabled = true;
        button.classList.add('is-running');
        try {
          await forkRunFromNode(run.id);
        } catch (_error) { /* The fork path already showed why. */ } finally {
          // Also after a cancelled cap dialog or a superseded fork (null):
          // the button never stays disabled and marked running.
          button.disabled = false;
          button.classList.remove('is-running');
        }
      });
    }

    function configureCopyButton(root) {
      const existing = root.querySelector('[data-run-copy]');
      const button = existing.cloneNode(true);
      existing.replaceWith(button);
      const available = Boolean(readConclusionText(root).trim());
      button.hidden = false;
      button.disabled = !available;
      // A polite status beside the button announces "Copied"; it exists before
      // any click so screen readers report the change.
      let status = button.parentElement?.querySelector?.('[data-run-copy-status]');
      if (!status && button.parentElement) {
        status = documentRef.createElement('span');
        status.className = 'codex-sr-only';
        status.dataset.runCopyStatus = '';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        button.after(status);
      }
      copyStatus.set(button, status || null);
      showCopyIdle(button);
      if (!available) return;
      button.addEventListener('click', async event => {
        event.stopPropagation();
        try {
          const copyText = readConclusionText(root);
          if (!copyText.trim()) return;
          await writeClipboardText(copyText);
        } catch (_error) {
          showCopyIdle(button);
          showPluginToast?.(tr('copyConclusionFailed'), { status: 'failed' });
          return;
        }
        showCopied(button);
      });
    }

    function showCopyIdle(button) {
      clearTimer?.(copiedTimers.get(button));
      copiedTimers.delete(button);
      delete button.dataset.copied;
      button.title = tr('copyConclusionTitle');
      button.setAttribute('aria-label', button.title);
      button.innerHTML = COPY_ICON;
      // Cleared between copies, so a second copy is announced again.
      const status = copyStatus.get(button);
      if (status) status.textContent = '';
    }

    // A check and "Copied" for a moment, then the copy icon again.
    function showCopied(button) {
      clearTimer?.(copiedTimers.get(button));
      button.dataset.copied = 'true';
      button.title = tr('copied');
      button.setAttribute('aria-label', button.title);
      button.innerHTML = COPIED_ICON();
      const status = copyStatus.get(button);
      if (status) status.textContent = tr('copied');
      copiedTimers.set(button, setTimer(() => {
        copiedTimers.delete(button);
        if (button.dataset.copied === 'true') showCopyIdle(button);
      }, COPIED_MS));
    }

    function readConclusionText(root) {
      const answer = root.querySelector('.run-completion-report .run-final-answer');
      if (!answer) return '';
      return extractNodeText(answer).replace(/\u200b/g, '').replace(/[ \t]+$/gm, '').trim();
    }

    async function writeClipboardText(text) {
      if (navigatorRef?.clipboard?.writeText) {
        await navigatorRef.clipboard.writeText(text);
        return;
      }
      const textarea = documentRef.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      documentRef.body.append(textarea);
      textarea.select();
      const copied = documentRef.execCommand('copy');
      textarea.remove();
      if (!copied) throw new Error('clipboard_copy_failed');
    }

    return Object.freeze({ configureResultActions, projectUndoAvailability, splitFlatCompletionReport, projectNotStartedRun, projectFinishedRun, projectCompletionConclusion, projectCompletionBody, projectCompletionMeta, summarizeCompletionMeta });
  }


  function projectUndoAvailability(run, projectRunSettlement) {
    const payload = run.recoveryPayload && typeof run.recoveryPayload === 'object'
      ? run.recoveryPayload : run;
    if (!Array.isArray(payload.appliedOperations)) return projectRunSettlement(run);
    // Forward creation/asset writes alone do not provide a rollback. Filter them only for
    // display; preserve the canonical settlement and every real recovery field.
    const appliedOperations = payload.appliedOperations.filter(operation =>
      operation?.type !== 'create' && operation?.type !== 'binary-create' && operation?.type !== 'overwrite-binary');
    if (appliedOperations.length === payload.appliedOperations.length) return projectRunSettlement(run);
    return projectRunSettlement({
      ...run,
      recoveryPayload: { ...payload, appliedOperations }
    });
  }

  return Object.freeze({ create, extractNodeText, extractRangeText });
});
