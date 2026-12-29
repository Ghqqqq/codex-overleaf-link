(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../shared/selectionContext'));
  else root.CodexOverleafModuleRegistry.define('SelectionContextView', ['SelectionContext'], factory);
})(typeof globalThis !== 'undefined' ? globalThis : window, function (SelectionContext) {
  'use strict';

  // The chip shared by the composer and sent messages: file:lines, the edit-only
  // scope label, and the selected text behind a disclosure.
  function buildChip(selection, { document: doc = globalThis.document, tx = en => en, expanded = false } = {}) {
    const lines = selection.lineStart === selection.lineEnd
      ? String(selection.lineStart) : selection.lineStart + '-' + selection.lineEnd;
    const location = selection.path + ':' + lines;
    const details = doc.createElement('details');
    details.open = expanded;
    const summary = doc.createElement('summary');
    summary.title = location;
    summary.setAttribute('aria-label', tx('Preview selection from ' + location, '预览选区：' + location));
    const file = doc.createElement('span');
    file.className = 'codex-selection-file';
    file.textContent = selection.path.split('/').pop();
    const range = doc.createElement('span');
    range.className = 'codex-selection-range';
    range.textContent = ':' + lines;
    summary.append(file, range);
    if (selection.mode === 'edit') {
      const scope = doc.createElement('span');
      scope.className = 'codex-selection-scope';
      scope.textContent = tx('Selection only', '仅此处');
      summary.append(scope);
    }
    const source = doc.createElement('pre');
    source.textContent = selection.text;
    details.append(summary, source);
    return details;
  }

  function samePassage(left, right) {
    return ['projectId', 'path', 'from', 'to', 'documentHash'].every(key => left[key] === right[key]);
  }

  // Read-only chip for a sent message: the selection travels with the run's
  // execution snapshot, so the bubble keeps showing what was attached.
  function renderSent(host, value, options = {}) {
    if (!host) return;
    const selection = SelectionContext.normalize(value);
    host.replaceChildren();
    host.hidden = !selection;
    if (selection) host.append(buildChip(selection, options));
  }

  function create(deps = {}) {
    let generation = 0;
    let probeGeneration = 0;
    let timer = null;
    let controller = null;
    let toolbar = null;
    let candidate = null;
    let pointerSelecting = false;
    let pointerEditor = null;
    const resetEvent = 'codex-overleaf-selection-ui-reset';
    const tx = (en, zh) => deps.tx ? deps.tx(en, zh) : en;

    function capture() {
      const selection = SelectionContext.normalize(deps.getState()?.selectionContext);
      return selection?.projectId === deps.getProjectId() ? selection : null;
    }

    function clear() {
      generation += 1;
      hideFloating();
      deps.setSelection(null);
      render();
    }

    function render() {
      const panel = deps.getPanel();
      if (toolbar && !toolbar.hidden) syncFloatingAppearance();
      const host = panel?.querySelector('[data-composer-selection]');
      if (!host) return;
      const selection = capture();
      const id = selection ? [selection.projectId, selection.path, selection.from, selection.to,
        selection.documentHash, selection.capturedAt, selection.mode].join(':') : '';
      const expanded = Boolean(id && host.dataset.selectionId === id && host.querySelector('details')?.open);
      host.replaceChildren();
      host.dataset.selectionId = id;
      host.hidden = !selection;
      if (!selection) return;

      host.append(buildChip(selection, { document, tx, expanded }));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'codex-selection-remove';
      const icon = deps.icons?.svg?.('close');
      if (icon) remove.innerHTML = icon;
      else remove.textContent = '\u00d7';
      remove.title = tx('Remove selection', '移除选区');
      remove.setAttribute('aria-label', remove.title);
      remove.addEventListener('click', clear);
      host.append(remove);
    }

    async function attach(mode = 'reference', selected = null) {
      const request = ++generation;
      const projectId = deps.getProjectId();
      const sessionId = deps.getState()?.activeSessionId;
      if (selected && (selected.projectId !== projectId || selected.sessionId !== sessionId)) return null;
      hideFloating();
      try {
        const response = selected
          ? { ok: true, selection: selected.selection }
          : await deps.callPageBridge('getSelectionContext', { runProjectId: projectId });
        if (request !== generation || projectId !== deps.getProjectId()
          || sessionId !== deps.getState()?.activeSessionId) return null;
        const selection = SelectionContext.normalize({
          ...(response?.selection || response), mode: mode === 'edit' ? 'edit' : 'reference'
        });
        if (response?.ok !== true || !selection || selection.projectId !== projectId) {
          deps.toast?.(response?.code === 'selection_too_large'
            ? tx('Select a shorter passage (up to 20,000 characters).', '请选择较短的片段，最多 20,000 个字符。')
            : tx('Select text in the source editor first.', '请先在源码编辑器中选中文字。'));
          return null;
        }
        await deps.openComposer?.();
        if (request !== generation || projectId !== deps.getProjectId()
          || sessionId !== deps.getState()?.activeSessionId) return null;
        // A message carries one selection: say so when a different passage replaces it.
        const previous = capture();
        deps.setSelection(selection, { edit: selection.mode === 'edit' });
        render();
        if (previous && !samePassage(previous, selection)) {
          deps.toast?.(tx('Replaced the earlier selection (one selection per message).',
            '已替换之前的选区（每条消息只附带一个选区）。'), { status: 'info', key: 'selection-replaced' });
        }
        const panel = deps.getPanel();
        const tray = panel?.querySelector('[data-context-tray]');
        if (tray) tray.hidden = true;
        panel?.querySelector('[data-add-context]')?.setAttribute('aria-expanded', 'false');
        panel?.querySelector('[data-task]')?.focus();
        return selection;
      } catch (_) {
        if (request === generation && projectId === deps.getProjectId()
          && sessionId === deps.getState()?.activeSessionId) {
          deps.toast?.(tx('Could not attach the selection. Select it again and retry.', '未能添加选区，请重新选取后再试。'));
        }
        return null;
      }
    }

    async function attachInstruction(action, selected) {
      const selection = await attach('edit', selected);
      if (!selection) return;
      const task = deps.getPanel()?.querySelector('[data-task]');
      if (!task) return;
      if (task.value.trim()) {
        deps.toast?.(tx('Kept your draft. The selection is attached for editing.', '已保留你的草稿，选区已附上，仅编辑此处。'));
        return;
      }
      const instructions = {
        polish: tx('Polish the selected passage for clarity and flow. Keep the meaning, citations, labels and math unchanged.',
          '润色选中段落，让表达更清晰流畅，保持原意以及引用、标签、公式不变。'),
        shorten: tx('Shorten the selected passage by about 20%. Keep citations, labels, math and the main claim unchanged.',
          '将选中段落精简约 20%，保留引用、标签、公式和核心论点不变。'),
        translate: tx('Translate the selected passage into English. Keep LaTeX commands, citations, labels and math unchanged.',
          '将选中段落翻译成英文，保留 LaTeX 命令、引用、标签和公式不变。')
      };
      task.value = instructions[action];
      task.setSelectionRange(task.value.length, task.value.length);
      task.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function editorFor(node) {
      const element = node?.nodeType === 1 ? node : node?.parentElement;
      const editor = element?.closest?.('.cm-editor');
      return editor && !editor.closest('#codex-overleaf-panel') ? editor : null;
    }

    function hideFloating() {
      probeGeneration += 1;
      clearTimeout(timer);
      timer = null;
      candidate = null;
      if (!toolbar) return;
      if (typeof toolbar.hidePopover === 'function' && toolbar.matches(':popover-open')) toolbar.hidePopover();
      toolbar.hidden = true;
    }

    function syncFloatingAppearance() {
      if (!toolbar) return;
      const panel = deps.getPanel();
      const computed = panel ? window.getComputedStyle(panel) : null;
      const theme = deps.getState()?.theme;
      // Match Overleaf: the panel already carries the theme detected from the
      // editor (or the system's when none can be read), like auto does.
      const resolved = theme === 'overleaf' ? panel?.getAttribute?.('data-theme') : theme;
      const dark = resolved === 'dark' || (resolved !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      const colors = dark
        ? ['#26282b', '#f1f2f4', '#adb4be', '#454b53', '#353a41', '#91b7e1']
        : ['#ffffff', '#24292f', '#67717e', '#d8dde3', '#f0f3f6', '#2f73b8'];
      ['--tl-surface-0', '--tl-fg-1', '--tl-fg-3', '--tl-border-strong', '--tl-hover', '--tl-accent']
        .forEach((name, index) => toolbar.style.setProperty(name, computed?.getPropertyValue(name).trim() || colors[index]));
      if (computed?.fontFamily) toolbar.style.fontFamily = computed.fontFamily;
      toolbar.setAttribute('aria-label', tx('Selected text actions', '选区操作'));
      toolbar.querySelector('[data-selection-action="reference"]').textContent = tx('Add to session', '添加到会话');
      toolbar.querySelector('[data-selection-action="edit"]').textContent = tx('Edit selection', '仅编辑此处');
      toolbar.querySelector('[data-selection-action="polish"]').textContent = tx('Polish', '润色');
      toolbar.querySelector('[data-selection-action="shorten"]').textContent = tx('Shorten', '精简');
      toolbar.querySelector('[data-selection-action="translate"]').textContent = tx('Translate', '翻译');
    }

    function ensureToolbar() {
      if (toolbar) return;
      toolbar = document.createElement('div');
      toolbar.className = 'codex-selection-actions';
      toolbar.setAttribute('data-codex-selection-actions', '');
      toolbar.setAttribute('role', 'toolbar');
      toolbar.hidden = true;
      if (typeof toolbar.showPopover === 'function') toolbar.setAttribute('popover', 'manual');
      for (const mode of ['reference', 'edit', 'polish', 'shorten', 'translate']) {
        if (mode === 'edit' || mode === 'polish') {
          const divider = document.createElement('span');
          divider.className = 'codex-selection-action-divider';
          divider.setAttribute('aria-hidden', 'true');
          toolbar.append(divider);
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.selectionAction = mode;
        button.addEventListener('click', () => {
          const selected = candidate;
          if (!selected) return;
          if (mode === 'reference' || mode === 'edit') void attach(mode, selected);
          else void attachInstruction(mode, selected);
        });
        toolbar.append(button);
      }
      document.body.append(toolbar);
      syncFloatingAppearance();
    }

    function showFloating(anchor) {
      ensureToolbar();
      syncFloatingAppearance();
      toolbar.hidden = false;
      if (typeof toolbar.showPopover === 'function' && !toolbar.matches(':popover-open')) toolbar.showPopover();
      const rect = toolbar.getBoundingClientRect();
      const width = window.innerWidth, height = window.innerHeight;
      const left = Math.max(8, Math.min(width - rect.width - 8,
        (anchor.left + anchor.right) / 2 - rect.width / 2));
      const preferredTop = anchor.top - rect.height - 8;
      const top = Math.max(8, Math.min(height - rect.height - 8,
        preferredTop >= 8 ? preferredTop : anchor.bottom + 8));
      toolbar.style.left = left + 'px';
      toolbar.style.top = top + 'px';
    }

    function schedule(editor) {
      hideFloating();
      if (!controller || pointerSelecting || !editor) return;
      const request = ++probeGeneration;
      timer = setTimeout(() => { timer = null; void probe(editor, request); }, 90);
    }

    async function probe(editor, request) {
      if (!controller || request !== probeGeneration || document.hidden
        || !editor.isConnected || !editor.contains(document.activeElement)) return;
      const projectId = deps.getProjectId();
      const sessionId = deps.getState()?.activeSessionId;
      try {
        const response = await deps.callPageBridge('getSelectionContext', { runProjectId: projectId });
        if (request !== probeGeneration || projectId !== deps.getProjectId()
          || sessionId !== deps.getState()?.activeSessionId || !editor.isConnected
          || !editor.contains(document.activeElement)) return;
        const selection = SelectionContext.normalize(response?.selection || response);
        const anchor = response?.anchor;
        if (!response?.ok || !selection || selection.projectId !== projectId || !anchor
          || !['left', 'right', 'top', 'bottom'].every(key => Number.isFinite(anchor[key]))
          || anchor.bottom < 0 || anchor.top > window.innerHeight) return;
        candidate = { selection, anchor, projectId, sessionId };
        showFloating(anchor);
      } catch (_) { /* Transient editor states do not interrupt ordinary selection. */ }
    }

    function start() {
      if (controller) return;
      // Replacing a content runtime retires the old selection listener set.
      document.dispatchEvent(new Event(resetEvent));
      controller = new AbortController();
      const options = { capture: true, signal: controller.signal };
      document.addEventListener(resetEvent, destroy, options);
      document.addEventListener('pointerdown', event => {
        if (toolbar?.contains(event.target)) {
          if (event.button === 0) event.preventDefault();
          return;
        }
        hideFloating();
        pointerEditor = editorFor(event.target);
        pointerSelecting = Boolean(pointerEditor && event.button === 0);
      }, options);
      document.addEventListener('pointerup', () => {
        if (!pointerSelecting) return;
        pointerSelecting = false;
        const editor = pointerEditor;
        pointerEditor = null;
        schedule(editor);
      }, options);
      document.addEventListener('pointercancel', () => {
        pointerSelecting = false;
        pointerEditor = null;
        hideFloating();
      }, options);
      document.addEventListener('selectionchange', () => {
        if (pointerSelecting || toolbar?.contains(document.activeElement)) return;
        schedule(editorFor(document.activeElement));
      }, options);
      document.addEventListener('keyup', event => {
        if (event.key !== 'Escape' && editorFor(event.target)) schedule(editorFor(event.target));
      }, options);
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape') hideFloating();
      }, options);
      document.addEventListener('scroll', hideFloating, { ...options, passive: true });
      document.addEventListener('visibilitychange', () => { if (document.hidden) hideFloating(); }, options);
      window.addEventListener('resize', hideFloating, { ...options, passive: true });
      window.addEventListener('blur', hideFloating, options);
      window.addEventListener('pagehide', event => { if (event.persisted) hideFloating(); else destroy(); }, options);
    }

    function destroy() {
      generation += 1;
      hideFloating();
      controller?.abort();
      controller = null;
      pointerSelecting = false;
      pointerEditor = null;
      toolbar?.remove();
      toolbar = null;
    }

    return { attach, capture, clear, render, start, destroy, getRevision: () => generation };
  }

  return { create, buildChip, renderSent };
});

// Register both views from one file to stay within the installed updater's archive file limit.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports.ChatQuoteView = factory(require('../shared/chatQuotes'), require('./runResultActions'));
  } else root.CodexOverleafModuleRegistry.define('ChatQuoteView', ['ChatQuotes', 'RunResultActions'], factory);
})(typeof globalThis !== 'undefined' ? globalThis : window, function (ChatQuotes, RunResultActions) {
  'use strict';

  const MAIN_LOG = '[data-main] .codex-thread-section > .col-log[data-log]';
  const SELECTION_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
  const THEME_TOKENS = ['--tl-surface-1', '--tl-fg-1', '--tl-border-strong', '--tl-hover', '--tl-accent', '--tl-text-md'];

  function buildCard(quote, { document: doc, tx, expanded = false }) {
    const card = doc.createElement('div');
    card.className = 'codex-quote-card';
    card.dataset.quoteId = quote.id;
    const details = doc.createElement('details');
    details.open = expanded;
    const summary = doc.createElement('summary');
    const glyph = doc.createElement('span');
    glyph.className = 'codex-quote-glyph';
    glyph.textContent = '“';
    glyph.setAttribute('aria-hidden', 'true');
    const source = doc.createElement('span');
    source.className = 'codex-quote-source';
    source.textContent = quote.source === 'assistant' ? tx('Answer', '回答') : tx('You', '我');
    const snippet = doc.createElement('span');
    snippet.className = 'codex-quote-snippet';
    snippet.textContent = quote.text;
    summary.append(glyph, source, snippet);
    const body = doc.createElement('pre');
    body.textContent = quote.text;
    details.append(summary, body);
    card.append(details);
    return card;
  }

  function renderSent(host, value, { document: doc = host?.ownerDocument, tx = en => en } = {}) {
    if (!host) return;
    const quotes = ChatQuotes.normalizeList(value);
    host.replaceChildren(...quotes.map(quote => buildCard(quote, { document: doc, tx })));
    host.hidden = !quotes.length;
  }

  function create(deps) {
    const { getPanel, getQuotes, addQuote, removeQuote, canQuote, isQuotableRun, getScopeKey, toast, tx, icons } = deps;
    let controller = null;
    let toolbar = null;
    let candidate = null;
    let selectionNodes = [];
    let selectionTimer = null;
    let selectingPointer = null;
    let composer = null;

    function activeTimeline() {
      const panel = getPanel();
      if (!panel || !canQuote() || document.hidden
        || panel.querySelector('dialog[open]')) return null;
      const log = panel.querySelector(MAIN_LOG);
      return log && !log.closest('[hidden], [inert]') ? log : null;
    }

    function render() {
      if (candidate && (candidate.scopeKey !== getScopeKey() || !activeTimeline() || !isQuotableRun(candidate.runId))) dismiss();
      if (candidate) showToolbar(candidate.rect);
      const host = getPanel()?.querySelector('[data-composer-quotes]');
      if (!host) return;
      const quotes = ChatQuotes.normalizeList(getQuotes());
      const language = tx('en', 'zh');
      if (composer?.host === host && composer.language === language
        && ChatQuotes.sameList(composer.quotes, quotes)) return;

      const expanded = new Set(Array.from(composer?.host.querySelectorAll('.codex-quote-card > details[open]') || [],
        details => details.parentElement.dataset.quoteId));
      const doc = host.ownerDocument;
      const cards = quotes.map((quote, index) => {
        const card = buildCard(quote, { document: doc, tx, expanded: expanded.has(quote.id) });
        const remove = doc.createElement('button');
        remove.type = 'button';
        remove.className = 'codex-quote-remove';
        remove.title = tx('Remove quote', '移除引用');
        remove.setAttribute('aria-label', remove.title);
        const icon = icons?.svg?.('close');
        if (icon) remove.innerHTML = icon;
        else remove.textContent = '×';
        remove.addEventListener('click', () => {
          const hadFocus = doc.activeElement === remove;
          removeQuote(quote.id);
          render();
          if (hadFocus && !host.contains(remove)) {
            const buttons = host.querySelectorAll('.codex-quote-remove');
            const next = buttons[Math.min(index, buttons.length - 1)] || getPanel()?.querySelector('[data-task]');
            next?.focus();
          }
        });
        card.append(remove);
        return card;
      });
      host.replaceChildren(...cards);
      host.hidden = !quotes.length;
      composer = { host, quotes, language };
    }

    function clearSelectionTimer() {
      clearTimeout(selectionTimer);
      selectionTimer = null;
    }

    function dismiss() {
      clearSelectionTimer();
      candidate = null;
      selectionNodes = [];
      if (!toolbar) return;
      if (typeof toolbar.hidePopover === 'function' && toolbar.matches(':popover-open')) toolbar.hidePopover();
      toolbar.hidden = true;
    }

    function syncToolbarAppearance() {
      const style = window.getComputedStyle(getPanel());
      for (const name of THEME_TOKENS) toolbar.style.setProperty(name, style.getPropertyValue(name).trim());
      toolbar.style.fontFamily = style.fontFamily;
      toolbar.textContent = tx('Quote', '引用');
    }

    function quoteError(code) {
      const number = value => value.toLocaleString('en-US');
      switch (code) {
        case 'quote_limit_count':
          return tx(`You can quote up to ${ChatQuotes.MAX_QUOTES} passages per message.`, `每条消息最多引用 ${ChatQuotes.MAX_QUOTES} 段。`);
        case 'quote_too_long': {
          const limit = number(ChatQuotes.MAX_QUOTE_TEXT);
          return tx(`Quote a shorter passage (up to ${limit} characters).`, `请引用较短的片段，最多 ${limit} 个字符。`);
        }
        case 'quote_total_too_long': {
          const limit = number(ChatQuotes.MAX_TOTAL_TEXT);
          return tx(`Quoted passages can total at most ${limit} characters.`, `引用片段总计最多 ${limit} 个字符。`);
        }
        case 'quote_duplicate':
          return tx('This passage is already quoted.', '此片段已引用。');
        case 'quote_empty':
        case 'quote_invalid':
        default:
          return tx('Select text in an answer or your message to quote.', '请选择回答或你发送的消息中的文字进行引用。');
      }
    }

    function commitQuote(event) {
      event.stopPropagation();
      const selected = candidate;
      dismiss();
      if (!selected || selected.scopeKey !== getScopeKey() || !activeTimeline() || !isQuotableRun(selected.runId)) return;
      const { source, runId, text } = selected;
      const result = addQuote({ source, runId, text });
      if (!result.ok) {
        toast(quoteError(result.code));
        return;
      }
      window.getSelection()?.removeAllRanges();
      render();
      getPanel()?.querySelector('[data-task]')?.focus();
    }

    function showToolbar(rect) {
      if (!toolbar) {
        toolbar = document.createElement('button');
        toolbar.type = 'button';
        toolbar.className = 'codex-quote-action';
        toolbar.hidden = true;
        if (typeof toolbar.showPopover === 'function') toolbar.setAttribute('popover', 'manual');
        toolbar.addEventListener('click', commitQuote);
        toolbar.addEventListener('wheel', dismiss, { passive: true });
        document.body.append(toolbar);
      }
      syncToolbarAppearance();
      toolbar.hidden = false;
      if (typeof toolbar.showPopover === 'function' && !toolbar.matches(':popover-open')) toolbar.showPopover();
      const { width, height } = toolbar.getBoundingClientRect();
      const inset = 8;
      const left = (rect.left + rect.right - width) / 2;
      const above = rect.top - height - inset;
      const top = above >= inset ? above : rect.bottom + inset;
      toolbar.style.left = `${Math.max(inset, Math.min(left, window.innerWidth - width - inset))}px`;
      toolbar.style.top = `${Math.max(inset, Math.min(top, window.innerHeight - height - inset))}px`;
    }

    function readSelection(log, range, scopeKey) {
      if (!range || range.collapsed) return null;
      function regionFor(node) {
        const element = node.nodeType === 1 ? node : node.parentElement;
        return element?.closest('[data-quote-source]');
      }
      const region = regionFor(range.startContainer);
      if (!region || region !== regionFor(range.endContainer)
        || !log.contains(region) || region.closest('.codex-subagent-view')) return null;
      const { quoteSource: source, quoteRunId: runId } = region.dataset;
      if (!ChatQuotes.SOURCES.includes(source) || !runId || !isQuotableRun(runId)) return null;
      const text = RunResultActions.extractRangeText(range);
      if (!text.trim()) return null;
      const rect = range.getBoundingClientRect();
      if (rect.bottom <= 0 || rect.top >= window.innerHeight
        || rect.right <= 0 || rect.left >= window.innerWidth) return null;
      return { source, runId, text, scopeKey, rect };
    }

    function captureSelection(scopeKey, { fallback = false } = {}) {
      clearSelectionTimer();
      const log = activeTimeline();
      if (!log || scopeKey !== getScopeKey() || (candidate && candidate.scopeKey !== scopeKey)) {
        dismiss();
        return;
      }
      // Streaming and report renders can move the live range to a different
      // ancestor. A selectionchange from that replacement cannot replace
      // the snapshot taken at pointerup or keyup.
      if (fallback && selectionNodes.some(node => !node.isConnected)) return;
      const selection = window.getSelection();
      const range = selection?.rangeCount === 1 ? selection.getRangeAt(0) : null;
      const selected = readSelection(log, range, scopeKey);
      if (!selected) {
        dismiss();
        return;
      }
      candidate = selected;
      selectionNodes = [
        range.startContainer.childNodes[range.startOffset] || range.startContainer,
        range.endContainer.childNodes[range.endOffset - 1] || range.endContainer
      ];
      showToolbar(candidate.rect);
    }

    function start() {
      if (controller) return;
      controller = new AbortController();
      const options = { capture: true, signal: controller.signal };
      document.addEventListener('pointerdown', event => {
        if (toolbar?.contains(event.target)) {
          if (event.button === 0) event.preventDefault();
          return;
        }
        dismiss();
        selectingPointer = event.button === 0 ? event.pointerId : null;
      }, options);
      document.addEventListener('pointerup', event => {
        if (event.pointerId === selectingPointer) selectingPointer = null;
        if (event.button === 0 && getPanel()?.querySelector(MAIN_LOG)?.contains(event.target)) {
          captureSelection(getScopeKey());
        }
      }, options);
      document.addEventListener('pointercancel', () => {
        selectingPointer = null;
        dismiss();
      }, options);
      document.addEventListener('selectionchange', event => {
        if (event.target !== document || selectingPointer !== null || document.activeElement === toolbar) return;
        if (!candidate) {
          const anchor = window.getSelection()?.anchorNode;
          if (!anchor || !getPanel()?.querySelector(MAIN_LOG)?.contains(anchor)) return;
        }
        clearSelectionTimer();
        const scopeKey = getScopeKey();
        selectionTimer = setTimeout(() => captureSelection(scopeKey, { fallback: true }), 70);
      }, options);
      document.addEventListener('keyup', event => {
        const selectAll = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a';
        if ((SELECTION_KEYS.includes(event.key) || selectAll) && event.target !== toolbar
          && !event.target.closest?.('input, textarea, select, [contenteditable="true"]')) {
          captureSelection(getScopeKey());
        }
      }, options);
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape') dismiss();
      }, options);
      document.addEventListener('focusin', () => {
        if (candidate && !activeTimeline()) dismiss();
      }, options);
      document.addEventListener('scroll', event => {
        if (!candidate) return;
        const log = getPanel()?.querySelector(MAIN_LOG);
        if (log?.contains(event.target)) dismiss();
      }, { ...options, passive: true });
      document.addEventListener('visibilitychange', () => { if (document.hidden) dismiss(); }, options);
      window.addEventListener('resize', dismiss, { ...options, passive: true });
      window.addEventListener('blur', event => {
        if (event.target !== window) return;
        selectingPointer = null;
        dismiss();
      }, options);
      window.addEventListener('pagehide', event => { if (event.persisted) dismiss(); else destroy(); }, options);
    }

    function destroy() {
      dismiss();
      controller?.abort();
      controller = null;
      selectingPointer = null;
      composer = null;
      toolbar?.remove();
      toolbar = null;
    }

    return { start, destroy, render, dismiss };
  }

  return { create, renderSent };
});
