(function initCodexOverleafMarkdownDomRenderer(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.CodexOverleafMarkdownDomRenderer = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function markdownDomRendererFactory() {
  'use strict';

  const DEFAULT_LIMITS = Object.freeze({
    maxChars: 1_000_000,
    maxTokens: 25_000,
    maxNesting: 32
  });
  const BLOCK_TAGS = new Set([
    'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'blockquote', 'ul', 'ol', 'li',
    'table', 'thead', 'tbody', 'tr', 'th', 'td'
  ]);
  const INLINE_TAGS = new Map([
    ['em_open', 'em'],
    ['strong_open', 'strong'],
    ['s_open', 's']
  ]);
  const probedFontDocuments = new WeakSet();
  let cachedMarkdownIt = null;
  let cachedMathText = null;
  let cachedMaxNesting = null;
  let cachedParser = null;

  function renderMarkdown(target, value, options = {}) {
    if (!target || typeof target.replaceChildren !== 'function') {
      throw rendererError('markdown_target_invalid', 'Markdown target is unavailable.');
    }
    const document = options.document || target.ownerDocument;
    if (!document || typeof document.createDocumentFragment !== 'function') {
      throw rendererError('markdown_document_invalid', 'Markdown document is unavailable.');
    }
    const source = stripEmptyHtmlComments(String(value || ''));
    const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
    if (source.length > limits.maxChars) {
      throw rendererError('markdown_source_too_large', `Markdown source exceeds ${limits.maxChars} UTF-16 code units.`);
    }

    const parser = options.parser || getParser({
      markdownIt: options.markdownIt,
      mathText: options.mathText,
      maxNesting: limits.maxNesting
    });
    const tokens = parser.parse(source, {});
    const tokenCount = countTokens(tokens);
    if (tokenCount > limits.maxTokens) {
      throw rendererError('markdown_token_limit', `Markdown token count exceeds ${limits.maxTokens}.`);
    }

    const fragment = document.createDocumentFragment();
    const context = {
      document,
      renderTextNodes: options.renderTextNodes || (text => [document.createTextNode(text)]),
      renderLinkNodes: options.renderLinkNodes || (label => [document.createTextNode(label)]),
      renderCodeNodes: options.renderCodeNodes,
      createCodeCopyButton: options.createCodeCopyButton,
      sanitizeText: options.sanitizeText || (text => String(text || '')),
      createMathNode: options.createMathNode,
      recordDiagnostic: options.recordDiagnostic,
      mathRendered: false
    };
    renderBlockTokens(tokens, fragment, context);
    target.replaceChildren(fragment);
    if (context.mathRendered) {
      probeMathFonts(document, context.recordDiagnostic);
    }
    return { tokenCount };
  }

  function getParser({ markdownIt, mathText, maxNesting }) {
    if (typeof markdownIt !== 'function') {
      throw rendererError('markdown_parser_missing', 'The vendored Markdown parser is unavailable.');
    }
    if (!mathText || typeof mathText.matchMathAt !== 'function') {
      throw rendererError('markdown_math_rule_missing', 'The shared math delimiter matcher is unavailable.');
    }
    if (
      cachedParser &&
      cachedMarkdownIt === markdownIt &&
      cachedMathText === mathText &&
      cachedMaxNesting === maxNesting
    ) {
      return cachedParser;
    }
    const parser = markdownIt({
      html: false,
      linkify: false,
      typographer: false,
      breaks: false,
      maxNesting
    });
    installMathRules(parser, mathText);
    cachedMarkdownIt = markdownIt;
    cachedMathText = mathText;
    cachedMaxNesting = maxNesting;
    cachedParser = parser;
    return parser;
  }

  function installMathRules(parser, mathText) {
    parser.inline.ruler.before('escape', 'codex_math_inline', (state, silent) => {
      const match = mathText.matchMathAt(state.src, state.pos);
      if (!match) {
        return false;
      }
      if (!silent) {
        const token = state.push('math_inline', 'span', 0);
        token.content = match.value;
        token.markup = match.raw.slice(0, 2);
        token.meta = { display: match.display, raw: match.raw };
      }
      state.pos = match.end;
      return true;
    });

    parser.block.ruler.before('lheading', 'codex_math_block', (state, startLine, endLine, silent) => {
      const start = state.bMarks[startLine] + state.tShift[startLine];
      const match = mathText.matchMathAt(state.src, start);
      if (!match || !match.display) {
        return false;
      }
      let lastLine = startLine;
      while (lastLine < endLine && state.eMarks[lastLine] < match.end) {
        lastLine += 1;
      }
      if (lastLine >= endLine || state.src.slice(match.end, state.eMarks[lastLine]).trim()) {
        return false;
      }
      if (silent) {
        return true;
      }
      const token = state.push('math_block', 'div', 0);
      token.block = true;
      token.content = match.value;
      token.map = [startLine, lastLine + 1];
      token.markup = match.raw.slice(0, 2);
      token.meta = { display: true, raw: match.raw };
      state.line = lastLine + 1;
      return true;
    }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  }

  function renderBlockTokens(tokens, rootNode, context) {
    const stack = [{ node: rootNode, closeType: '' }];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      const parent = stack[stack.length - 1].node;

      if (
        token.type === 'paragraph_open' &&
        tokens[index + 1]?.type === 'inline' &&
        tokens[index + 2]?.type === 'paragraph_close'
      ) {
        const children = tokens[index + 1].children || [];
        if (token.hidden) {
          renderInlineTokens(children, parent, context);
        } else {
          renderParagraphFlow(children, parent, context);
        }
        index += 2;
        continue;
      }

      if (token.type === 'inline') {
        renderInlineTokens(token.children || [], parent, context);
        continue;
      }
      if (token.type === 'fence' || token.type === 'code_block') {
        appendCodeBlock(parent, token, context);
        continue;
      }
      if (token.type === 'math_block') {
        parent.append(createMathNode(token, context, true));
        continue;
      }
      if (token.type === 'hr') {
        parent.append(context.document.createElement('hr'));
        continue;
      }
      if (token.nesting === 1) {
        const node = createBlockContainer(token, context);
        parent.append(node);
        stack.push({
          node,
          closeType: token.type.replace(/_open$/, '_close')
        });
        continue;
      }
      if (token.nesting === -1) {
        const frame = stack.pop();
        if (!frame || frame.closeType !== token.type || stack.length === 0) {
          throw rendererError('markdown_structure_invalid', `Unexpected closing token: ${token.type}.`);
        }
        continue;
      }
      throw rendererError('markdown_token_unsupported', `Unsupported Markdown token: ${token.type}.`);
    }
    if (stack.length !== 1) {
      throw rendererError('markdown_structure_invalid', 'Markdown token nesting did not close cleanly.');
    }
  }

  function createBlockContainer(token, context) {
    const tag = String(token.tag || '').toLowerCase();
    if (!BLOCK_TAGS.has(tag)) {
      throw rendererError('markdown_block_unsupported', `Unsupported Markdown container: ${tag || token.type}.`);
    }
    const node = context.document.createElement(tag);
    if (tag === 'table') {
      node.className = 'run-markdown-table';
    }
    if (tag === 'blockquote') {
      node.className = 'run-markdown-quote';
    }
    if (tag === 'ol') {
      const start = Number(token.attrGet?.('start'));
      if (Number.isSafeInteger(start) && start > 1) {
        node.setAttribute('start', String(start));
      }
    }
    if (tag === 'th' || tag === 'td') {
      const alignment = String(token.attrGet?.('style') || '').match(/text-align:\s*(left|center|right)/i)?.[1];
      if (alignment) {
        node.classList.add(`is-align-${alignment.toLowerCase()}`);
      }
    }
    return node;
  }

  function appendCodeBlock(parent, token, context) {
    const pre = context.document.createElement('pre');
    pre.className = 'run-code-block';
    const code = context.document.createElement('code');
    code.textContent = context.sanitizeText(token.content || '');
    const language = String(token.info || '').trim().split(/\s+/)[0].replace(/[^a-z0-9_-]/gi, '');
    if (language) {
      code.className = `language-${language}`;
    }
    pre.append(code);
    // The copy control sits beside <pre>, never inside it, so copied and quoted code stays exact.
    const copyButton = typeof context.createCodeCopyButton === 'function' ? context.createCodeCopyButton(code) : null;
    if (!copyButton) {
      parent.append(pre);
      return;
    }
    const wrap = context.document.createElement('div');
    wrap.className = 'run-code-block-wrap';
    wrap.append(pre, copyButton);
    parent.append(wrap);
  }

  function renderParagraphFlow(tokens, parent, context) {
    let segment = [];
    const flush = () => {
      if (!segment.length) {
        return;
      }
      const paragraph = context.document.createElement('p');
      const meaningful = segment.filter(token => token.type !== 'softbreak' && (
        token.type !== 'text' || String(token.content || '').trim()
      ));
      renderInlineTokens(segment, paragraph, context, {
        standaloneCode: meaningful.length === 1 && meaningful[0].type === 'code_inline'
      });
      if (paragraphHasContent(paragraph)) {
        parent.append(paragraph);
      }
      segment = [];
    };
    let nesting = 0;
    for (const token of tokens) {
      if (token.nesting === 1) nesting += 1;
      if (token.type === 'math_inline' && token.meta?.display && nesting === 0) {
        flush();
        parent.append(createMathNode(token, context, true));
        continue;
      }
      segment.push(token);
      if (token.nesting === -1) nesting = Math.max(0, nesting - 1);
    }
    flush();
  }

  function paragraphHasContent(node) {
    return Boolean(node.childNodes?.length || String(node.textContent || '').trim());
  }

  function renderInlineTokens(tokens, rootNode, context, renderOptions = {}) {
    const stack = [{ node: rootNode, closeType: '' }];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      const parent = stack[stack.length - 1].node;
      if (token.type === 'text' || token.type === 'html_inline') {
        appendNodes(parent, context.renderTextNodes(context.sanitizeText(token.content || '')));
        continue;
      }
      if (token.type === 'softbreak') {
        parent.append(context.document.createTextNode(' '));
        continue;
      }
      if (token.type === 'hardbreak') {
        parent.append(context.document.createElement('br'));
        continue;
      }
      if (token.type === 'code_inline') {
        if (renderOptions.standaloneCode && typeof context.renderCodeNodes === 'function') {
          appendNodes(parent, context.renderCodeNodes(context.sanitizeText(token.content || '')));
          continue;
        }
        const code = context.document.createElement('code');
        code.className = 'run-inline-code';
        code.textContent = context.sanitizeText(token.content || '');
        parent.append(code);
        continue;
      }
      if (token.type === 'math_inline') {
        parent.append(createMathNode(token, context, Boolean(token.meta?.display)));
        continue;
      }
      if (token.type === 'image') {
        appendNodes(parent, context.renderTextNodes(context.sanitizeText(token.content || token.attrGet?.('alt') || '')));
        continue;
      }
      if (token.type === 'link_open') {
        const closeIndex = findMatchingInlineClose(tokens, index, 'link_open', 'link_close');
        const label = extractInlineText(tokens.slice(index + 1, closeIndex));
        const href = String(token.attrGet?.('href') || '');
        appendNodes(parent, context.renderLinkNodes(context.sanitizeText(label), href));
        index = closeIndex;
        continue;
      }
      if (INLINE_TAGS.has(token.type)) {
        const node = context.document.createElement(INLINE_TAGS.get(token.type));
        parent.append(node);
        stack.push({ node, closeType: token.type.replace(/_open$/, '_close') });
        continue;
      }
      if (token.nesting === -1) {
        const frame = stack.pop();
        if (!frame || frame.closeType !== token.type || stack.length === 0) {
          throw rendererError('markdown_inline_structure_invalid', `Unexpected inline closing token: ${token.type}.`);
        }
        continue;
      }
      throw rendererError('markdown_inline_unsupported', `Unsupported inline Markdown token: ${token.type}.`);
    }
    if (stack.length !== 1) {
      throw rendererError('markdown_inline_structure_invalid', 'Inline Markdown token nesting did not close cleanly.');
    }
  }

  function findMatchingInlineClose(tokens, start, openType, closeType) {
    let depth = 0;
    for (let index = start; index < tokens.length; index += 1) {
      if (tokens[index].type === openType) depth += 1;
      if (tokens[index].type === closeType) depth -= 1;
      if (depth === 0) return index;
    }
    throw rendererError('markdown_link_unclosed', 'Markdown link did not close cleanly.');
  }

  function extractInlineText(tokens) {
    return tokens.map(token => {
      if (token.type === 'image') return token.content || token.attrGet?.('alt') || '';
      if (token.children) return extractInlineText(token.children);
      return token.content || '';
    }).join('');
  }

  function createMathNode(token, context, forceDisplay) {
    if (typeof context.createMathNode !== 'function') {
      throw rendererError('markdown_math_renderer_missing', 'The KaTeX node renderer is unavailable.');
    }
    const display = Boolean(forceDisplay || token.meta?.display);
    const raw = token.meta?.raw || (display ? `$$${token.content}$$` : `$${token.content}$`);
    const node = context.createMathNode({
      type: 'math',
      raw,
      value: token.content,
      display
    });
    if (!node) {
      throw rendererError('markdown_math_node_invalid', 'The KaTeX node renderer returned no node.');
    }
    context.mathRendered = true;
    return node;
  }

  function appendNodes(parent, value) {
    const nodes = Array.isArray(value) ? value : (value ? [value] : []);
    for (const node of nodes) {
      if (node) parent.append(node);
    }
  }

  function countTokens(tokens) {
    let total = 0;
    const visit = list => {
      for (const token of list || []) {
        total += 1;
        if (token.children?.length) visit(token.children);
      }
    };
    visit(tokens);
    return total;
  }

  function stripEmptyHtmlComments(value) {
    return String(value || '').replace(/<!--\s*-->/g, '');
  }

  function probeMathFonts(document, recordDiagnostic) {
    const fonts = document.fonts;
    if (!fonts || typeof fonts.load !== 'function' || probedFontDocuments.has(document)) {
      return;
    }
    probedFontDocuments.add(document);
    const families = ['KaTeX_Main', 'KaTeX_Math', 'KaTeX_AMS', 'KaTeX_Size1'];
    Promise.allSettled(families.map(family => fonts.load(`16px "${family}"`)))
      .then(async results => {
        await Promise.resolve(fonts.ready);
        const missing = results.flatMap((result, index) => (
          result.status === 'rejected' || !result.value?.length ? [families[index]] : []
        ));
        if (missing.length && typeof recordDiagnostic === 'function') {
          recordDiagnostic({
            code: 'katex_font_load_incomplete',
            detail: `KaTeX font families did not load: ${missing.join(', ')}`
          });
        }
      })
      .catch(() => {
        if (typeof recordDiagnostic === 'function') {
          recordDiagnostic({
            code: 'katex_font_probe_failed',
            detail: 'KaTeX font readiness could not be verified.'
          });
        }
      });
  }

  function rendererError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function decorateCompletionReport(container, options = {}) {
    const tx = typeof options.tx === 'function' ? options.tx : en => en;
    const document = container?.ownerDocument || globalThis.document;
    if (!container || !document) return;

    for (const block of Array.from(container.children || [])) {
      const textNode = Array.from(block.childNodes || [])
        .find(node => node?.nodeType === 3 && String(node.textContent || '').trim());
      if (!textNode) continue;
      const text = String(textNode.textContent || '');
      const match = text.match(/^(\s*)(Conclusion:|结论：|Changes:|修改：)(\s*)/);
      if (!match || !textNode.parentNode) continue;
      // The answer speaks for itself: older stored reports still begin with a
      // "Conclusion:" prefix, which is dropped rather than labelled.
      if (['Conclusion:', '结论：'].includes(match[2])) {
        textNode.textContent = `${match[1]}${text.slice(match[0].length)}`;
        if (!String(block.textContent || '').trim()) block.remove?.();
        continue;
      }
      const label = document.createElement('span');
      label.className = 'run-system-label';
      label.dataset.systemLabel = 'changes';
      label.textContent = `${match[2]}${match[3]}`;
      textNode.textContent = `${match[1]}${text.slice(match[0].length)}`;
      textNode.parentNode.insertBefore(label, textNode);
    }
    decorateChangeReceipts(container, document, tx, options);
  }

  // Operation words a product "Changes" line may carry, mapped to the stored
  // operation type. Raw binary type names come from reports saved before the
  // upload/replace labels existed.
  const RECEIPT_OPERATION_TYPES = Object.freeze({
    edit: 'edit', create: 'create', rename: 'rename', move: 'move', delete: 'delete',
    upload: 'binary-create', replace: 'overwrite-binary',
    'binary-create': 'binary-create', 'overwrite-binary': 'overwrite-binary',
    编辑: 'edit', 新建: 'create', 重命名: 'rename', 移动: 'move', 删除: 'delete',
    上传: 'binary-create', 替换: 'overwrite-binary'
  });
  const RECEIPT_LINE_EN = /^(.+?):\s+(edit|create|rename|move|delete|upload|replace|binary-create|overwrite-binary)(?:\s+\((.+)\))?$/i;
  const RECEIPT_LINE_ZH = /^(.+?)：\s*(编辑|新建|重命名|移动|删除|上传|替换|binary-create|overwrite-binary)(?:（(.+)）)?$/;
  // Only failures to open the file are reported; an editor that is slow to
  // focus (for example a figure preview) still opened the file.
  const RECEIPT_OPEN_FAILURES = new Set(['invalid_path', 'path_not_found', 'file_open_failed']);

  function parseChangeReceipt(text) {
    const original = String(text || '').trim();
    const en = original.match(RECEIPT_LINE_EN);
    const match = en || original.match(RECEIPT_LINE_ZH);
    if (!match) return null;
    return { original, file: match[1], type: RECEIPT_OPERATION_TYPES[match[2].toLowerCase()], reason: match[3] || '', zh: !en };
  }

  function receiptAppliedOperations(run) {
    const own = Array.isArray(run?.appliedOperations) ? run.appliedOperations : [];
    const recovery = Array.isArray(run?.recoveryPayload?.appliedOperations) ? run.recoveryPayload.appliedOperations : [];
    return (own.length ? own : recovery).filter(operation => operation && typeof operation === 'object');
  }

  // Where a chip opens. Live runs keep patch offsets; stored runs compact
  // them away, so those chips open the file without a position.
  function resolveReceiptTarget(receipt, operations, undone, used) {
    if (receipt.type === 'delete') return null;
    // Undo removed created files and moved renamed files back.
    if (undone) return ['create', 'binary-create'].includes(receipt.type) ? null : { path: receipt.file };
    // Lines follow the applied order, so the nth line for a file takes its nth operation.
    const operation = operations.find(item => !used.has(item) && item.path === receipt.file && item.type === receipt.type)
      || operations.find(item => item.path === receipt.file) || null;
    if (operation) used.add(operation);
    if (receipt.type === 'rename' || receipt.type === 'move') {
      return typeof operation?.to === 'string' && operation.to ? { path: operation.to } : null;
    }
    const patches = Array.isArray(operation?.appliedPatches) && operation.appliedPatches.length
      ? operation.appliedPatches : Array.isArray(operation?.patches) ? operation.patches : [];
    const offsets = patches.map(patch => patch?.from).filter(from => Number.isInteger(from) && from >= 0);
    return { path: receipt.file, patches, operation, ...(offsets.length ? { from: Math.min(...offsets) } : {}) };
  }

  function decorateChangeReceipts(container, document, tx, options = {}) {
    const formatOperationType = typeof options.formatOperationType === 'function' ? options.formatOperationType : type => type;
    const openChangedFile = typeof options.openChangedFile === 'function' ? options.openChangedFile : null;
    const label = container.querySelector?.('.run-system-label[data-system-label="changes"]');
    const list = label?.closest?.('p')?.nextElementSibling;
    if (!list || !['UL', 'OL'].includes(list.tagName)) return;

    // A line this parser does not know stays a plain list item; it no longer
    // takes the header and every recognized chip down with it.
    const receipts = [];
    for (const item of Array.from(list.children || [])) {
      const receipt = parseChangeReceipt(item.textContent);
      if (receipt) receipts.push({ ...receipt, item });
    }
    if (!receipts.length) return;

    const run = options.run || null;
    const undone = run?.undoStatus === 'applied' || run?.trackedChangeStatus === 'rejected';
    const syncedFiles = new Set(receipts.map(receipt => receipt.file)).size;
    const summary = document.createElement('div');
    summary.className = 'run-change-summary';
    const text = document.createElement('span');
    const synced = tx(
      `${syncedFiles} ${syncedFiles === 1 ? 'file' : 'files'} synced`,
      `已同步 ${syncedFiles} 个文件`
    );
    // After Undo the header stays as history, in a neutral tone and without the check.
    if (undone) {
      summary.dataset.state = 'undone';
      text.textContent = `${synced}${tx(' · undone', ' · 已撤销')}`;
      summary.append(text);
    } else {
      const check = document.createElement('span');
      check.className = 'run-change-summary__check';
      check.setAttribute('aria-hidden', 'true');
      check.innerHTML = '<svg class="codex-glyph" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="m3.5 8 3 3 6-6"/></svg>';
      text.textContent = synced;
      summary.append(check, text);
    }
    list.parentNode?.insertBefore(summary, list);
    list.classList.add('run-change-receipts');

    const operations = openChangedFile ? receiptAppliedOperations(run) : [];
    const usedOperations = new Set();
    const make = (tag, className, value) => {
      const node = document.createElement(tag);
      node.className = className;
      if (value !== undefined) node.textContent = value;
      return node;
    };
    for (const receipt of receipts) {
      const operationLabel = formatOperationType(receipt.type);
      // The text node between the spans keeps copied and read-out text from
      // gluing the file name to its operation.
      const parts = [make('span', 'run-change-receipt__file', receipt.file), document.createTextNode(' '),
        make('span', 'run-change-receipt__operation', operationLabel)];
      const target = openChangedFile ? resolveReceiptTarget(receipt, operations, undone, usedOperations) : null;
      const lines = target?.patches?.length && typeof options.countPatchLines === 'function'
        ? options.countPatchLines({ patches: target.patches,
          ...(typeof target.operation?.verifiedContent === 'string' ? { content: target.operation.verifiedContent } : {}) })
        : null;
      if (lines && (lines.added || lines.removed)) {
        const counts = make('span', 'run-change-receipt__lines');
        counts.append(make('span', 'run-written-add', `+${lines.added}`), document.createTextNode(' '),
          make('span', 'run-written-del', `\u2212${lines.removed}`));
        parts.push(document.createTextNode(' '), counts);
      }
      const serialized = receipt.zh
        ? `${receipt.file}：${operationLabel}${receipt.reason ? `（${receipt.reason}）` : ''}`
        : `${receipt.file}: ${operationLabel}${receipt.reason ? ` (${receipt.reason})` : ''}`;
      receipt.item.classList.add('run-change-receipt');
      receipt.item.dataset.operation = receipt.type;
      receipt.item.setAttribute('aria-label', serialized);
      receipt.item.title = serialized;
      if (!target) {
        receipt.item.replaceChildren(...parts);
        continue;
      }
      const button = make('button', 'run-change-receipt__open');
      button.type = 'button';
      const hint = tx('Open in the editor', '在编辑器中打开');
      button.title = `${serialized}\n${hint}`;
      button.append(...parts);
      button.addEventListener('click', async event => {
        event.stopPropagation?.();
        delete button.dataset.status;
        button.title = `${serialized}\n${hint}`;
        let result;
        try {
          result = await (target.from === undefined
            ? openChangedFile(target.path)
            : openChangedFile(target.path, { from: target.from }));
        } catch (_error) {
          result = { ok: false, code: 'file_open_failed' };
        }
        if (result?.ok === false && RECEIPT_OPEN_FAILURES.has(result.code)) {
          // Like a failed line reference: say why in a warning, not only in the tooltip.
          // The path is filled in after translation so a file name is never rebranded.
          const message = (result.code === 'path_not_found'
            ? tx('{path} was not found in this Overleaf project.', '当前 Overleaf 项目中找不到 {path}。')
            : tx('Could not open {path} in the editor.', '无法在编辑器中打开 {path}。')).replace('{path}', () => target.path);
          button.dataset.status = 'failed';
          button.title = message;
          options.showToast?.(message, { status: 'warning', key: 'run-change-receipt-open' });
        }
      });
      receipt.item.replaceChildren(button);
    }
  }

  return {
    DEFAULT_LIMITS,
    countTokens,
    decorateCompletionReport,
    renderMarkdown,
    stripEmptyHtmlComments
  };
});
