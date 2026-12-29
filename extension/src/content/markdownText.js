(function initCodexOverleafMarkdownText() {
  'use strict';

  // Source-quote hints for single-line citations. Only explicit quotation
  // marks count; code, bold, and emphasis are not evidence of a quotation.
  const SOURCE_QUOTE_PATTERNS = [/“([^“”]*)”/g, /"([^"]*)"/g, /「([^「」]*)」/g];
  const SOURCE_QUOTE_BLOCK_SELECTOR = 'p, li, td, th, blockquote, h1, h2, h3, h4, h5, h6';
  const SOURCE_QUOTE_INLINE_TAGS = new Set(['SPAN', 'STRONG', 'EM', 'S']);
  const SOURCE_QUOTE_BOUNDARY_SELECTOR = [
    '.codex-line-reference', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'ul', 'ol', 'pre', 'table', 'blockquote', 'div', 'hr'
  ].join(', ');
  // A quote right after a citation belongs to it (see the Native citation rule).
  const SOURCE_QUOTE_ATTACHED_PREFIX = /^[\s:,()\-—–：，（）]*$/;
  const SOURCE_QUOTE_MATH_MASK = '\uFFFC';
  const SOURCE_QUOTE_WINDOW = 240;
  const SOURCE_QUOTE_LIMIT = 4;
  const SOURCE_QUOTE_MIN_LENGTH = 6;
  const SOURCE_QUOTE_MAX_LENGTH = 300;

  // Assistant-text rendering, sanitizers, and line-reference controls.
  // Runtime collaborators are factory-injected.
  function create(deps = {}) {
    const {
      LineReferences,
      MathText,
      tx,
      callPageBridge, getCurrentProjectId,
      getCurrentProjectReferenceFiles,
      getCurrentProjectMathSources,
      showPluginToast,
      PanelIcons
    } = deps;

  function renderMarkdownInlineText(target, value) {
    target.replaceChildren(...buildMarkdownInlineNodes(value));
  }
  function getMathMacros() { return MathText?.buildMathMacros?.(getCurrentProjectMathSources?.() || []) || {}; }

  function sanitizeAssistantVisibleText(value) {
    if (typeof value !== 'string' || !value) {
      return '';
    }
    if (LineReferences?.sanitizeLocalReferences) {
      try {
        return LineReferences.sanitizeLocalReferences(value, {
          projectFiles: getCurrentProjectReferenceFiles(),
          context: 'render'
        });
      } catch (_error) {
        return fallbackSanitizeLocalReferences(value);
      }
    }
    return fallbackSanitizeLocalReferences(value);
  }

  function sanitizeAssistantVisibleValue(value, depth = 0) {
    if (typeof value === 'string') {
      return sanitizeAssistantVisibleText(value);
    }
    if (value === undefined || value === null || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    if (depth > 12) {
      return '[redacted nested value]';
    }
    if (Array.isArray(value)) {
      return value.map(item => sanitizeAssistantVisibleValue(item, depth + 1));
    }
    if (typeof value === 'object') {
      const result = {};
      for (const key of Object.keys(value)) {
        const safeKey = sanitizeAssistantVisibleText(key) || key;
        result[safeKey] = sanitizeAssistantVisibleValue(value[key], depth + 1);
      }
      return result;
    }
    return value;
  }

  function buildMarkdownInlineNodes(value) {
    const source = String(value || '');
    const mathText = MathText;
    if (!mathText?.buildMathNodes) {
      return buildMarkdownInlineNodesWithoutMath(source);
    }
    return mathText.buildMathNodes(source, { document, katex: window.katex,
      macros: getMathMacros(), renderText: buildMarkdownInlineNodesWithoutMath });
  }

  function buildParsedTextNodes(value) {
    const source = String(value || '');
    if (!MathText?.buildMathNodes) {
      return buildLineReferenceInlineNodes(source);
    }
    return MathText.buildMathNodes(source, { document, katex: window.katex,
      macros: getMathMacros(), renderText: buildLineReferenceInlineNodes });
  }

  function buildMarkdownInlineNodesWithoutMath(value) {
    const source = String(value || '');
    const nodes = [];
    let index = 0;

    while (index < source.length) {
      const next = findNextInlineMarkdown(source, index);
      if (!next) {
        nodes.push(...buildLineReferenceInlineNodes(source.slice(index)));
        break;
      }

      if (next.start > index) {
        nodes.push(...buildLineReferenceInlineNodes(source.slice(index, next.start)));
      }

      if (next.type === 'strong') {
        const strong = document.createElement('strong');
        strong.append(...buildMarkdownInlineNodes(next.text));
        nodes.push(strong);
      } else if (next.type === 'code') {
        nodes.push(...buildInlineCodeNodes(next.text));
      } else if (next.type === 'link') {
        nodes.push(...buildMarkdownLinkNodes(next.text, next.href));
      }

      index = next.end;
    }

    return groupLineReferenceNodes(nodes);
  }

  function buildInlineCodeNodes(value) {
    const source = String(value || '');
    const trimmed = source.trim();
    const standaloneMath = MathText?.parseStandaloneMath?.(trimmed);
    if (standaloneMath && MathText?.createMathNode) return [MathText.createMathNode(
      standaloneMath, { document, katex: window.katex, macros: getMathMacros() }
    )];
    const refs = trimmed ? parseRuntimeLineReferences(trimmed, 'plain-text-token') : [];
    const ref = refs.length === 1 && refs[0]?.rawText === trimmed ? refs[0] : null;
    if (ref && !isRuntimeLocalPathLike(ref.rawPath)) {
      const resolved = resolveRuntimeLineReference(ref);
      if (resolved) {
        return [createLineReferenceButton(resolved)];
      }
    }
    const code = document.createElement('code');
    code.textContent = sanitizeAssistantVisibleText(source);
    return [code];
  }

  function buildLineReferenceInlineNodes(value) {
    const source = String(value || '');
    if (!source) {
      return [];
    }
    const refs = parseRuntimeLineReferences(source, 'plain-text-token');
    if (!refs.length) {
      return [document.createTextNode(sanitizeAssistantVisibleText(source))];
    }
    const nodes = [];
    let cursor = 0;
    for (const ref of refs) {
      const rawText = String(ref.rawText || '');
      if (!rawText) {
        continue;
      }
      const start = source.indexOf(rawText, cursor);
      if (start < cursor) {
        continue;
      }
      appendSanitizedTextNode(nodes, source.slice(cursor, start));
      const resolved = resolveRuntimeLineReference(ref);
      if (resolved) {
        nodes.push(createLineReferenceButton(resolved));
      } else {
        appendSanitizedTextNode(nodes, rawText);
      }
      cursor = start + rawText.length;
    }
    appendSanitizedTextNode(nodes, source.slice(cursor));
    return groupLineReferenceNodes(nodes);
  }

  function buildMarkdownLinkNodes(text, href) {
    const target = String(href || '').trim();
    if (isHttpMarkdownHref(target)) {
      const link = document.createElement('a');
      link.href = formatMarkdownHref(target);
      link.textContent = formatHttpMarkdownLinkLabel(text);
      link.title = link.href;
      link.target = '_blank';
      link.rel = 'noreferrer';
      return [link];
    }

    const resolved = resolveMarkdownLineReference(text, target);
    if (resolved) {
      return [createLineReferenceButton(resolved)];
    }

    return [document.createTextNode(sanitizeAssistantVisibleText(text))];
  }

  function formatHttpMarkdownLinkLabel(text) {
    const label = sanitizeAssistantVisibleText(text).trim();
    return label || 'link';
  }

  function appendSanitizedTextNode(nodes, value) {
    const text = sanitizeAssistantVisibleText(value);
    if (text) {
      nodes.push(document.createTextNode(text));
    }
  }

  function groupLineReferenceNodes(nodes) {
    const grouped = [];
    for (const node of nodes) {
      const previous = grouped[grouped.length - 1];
      if (node.classList?.contains('codex-line-reference') && previous?.nodeType === 3 &&
          previous.textContent.endsWith('(')) {
        previous.textContent = previous.textContent.slice(0, -1);
        const group = document.createElement('span');
        group.className = 'codex-line-reference-group';
        group.append(document.createTextNode('('), node);
        grouped.push(group);
      } else {
        grouped.push(node);
      }
    }
    return grouped;
  }

  function resolveMarkdownLineReference(text, href) {
    const candidates = [
      { value: href, mode: 'markdown-link-target' },
      { value: text, mode: 'markdown-link-label' }
    ];
    for (const candidate of candidates) {
      for (const ref of parseRuntimeLineReferences(candidate.value, candidate.mode)) {
        const resolved = resolveRuntimeLineReference(ref);
        if (resolved) {
          return resolved;
        }
      }
    }
    return null;
  }

  function isRuntimeLocalPathLike(value) {
    if (LineReferences?.isLocalPathLike) {
      try {
        return LineReferences.isLocalPathLike(value);
      } catch (_error) {
        return true;
      }
    }
    return fallbackLooksLikeLocalPath(value);
  }

  function parseRuntimeLineReferences(text, mode) {
    if (!LineReferences?.parseLineReferencesFromText) {
      return [];
    }
    try {
      return LineReferences.parseLineReferencesFromText({ text: String(text || ''), mode }) || [];
    } catch (_error) {
      return [];
    }
  }

  function resolveRuntimeLineReference(ref) {
    if (!LineReferences?.resolveProjectReference) {
      return null;
    }
    const line = Number(ref?.line);
    const endLine = ref?.endLine === undefined ? null : Number(ref.endLine);
    const column = ref?.column === null || ref?.column === undefined || ref?.column === ''
      ? null
      : Number(ref.column);
    if (!Number.isSafeInteger(line) || line < 1 || (column !== null && (!Number.isSafeInteger(column) || column < 1))) {
      return null;
    }
    if (endLine !== null && (!Number.isSafeInteger(endLine) || endLine < line)) {
      return null;
    }
    let resolved;
    try {
      resolved = LineReferences.resolveProjectReference({
        rawPath: ref.rawPath,
        projectFiles: getCurrentProjectReferenceFiles()
      });
    } catch (_error) {
      return null;
    }
    if (!resolved?.path || resolved.file?.kind === 'binary') {
      return null;
    }
    return {
      path: resolved.path,
      line,
      ...(endLine > line ? { endLine } : {}),
      column
    };
  }

  function createLineReferenceButton(reference) {
    const button = document.createElement('button');
    button.className = 'codex-line-reference';
    button.type = 'button';
    button.textContent = formatLineReferenceText(reference);
    button.dataset.path = reference.path;
    button.dataset.line = String(reference.line);
    if (reference.endLine) {
      button.dataset.endLine = String(reference.endLine);
    }
    if (reference.column) {
      button.dataset.column = String(reference.column);
    }
    const ariaLabel = fillTemplate(reference.endLine
      ? tx('Open {path} lines {line} to {endLine}', '打开 {path} 第 {line}–{endLine} 行')
      : reference.column
      ? tx('Open {path} line {line} column {column}', '打开 {path} 第 {line} 行第 {column} 列')
      : tx('Open {path} line {line}', '打开 {path} 第 {line} 行'), reference);
    button.setAttribute('aria-label', ariaLabel);
    button.title = ariaLabel;
    button.addEventListener('click', async event => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      const params = {
        path: reference.path,
        line: reference.line,
        selectLine: !reference.column
      };
      if (reference.endLine) {
        params.endLine = reference.endLine;
        params.selectLine = true;
      } else if (reference.column) {
        params.column = reference.column;
        params.selectLine = false;
      }
      if (!reference.endLine) {
        const sourceQuotes = collectSourceQuotes(button);
        if (sourceQuotes.length) {
          params.sourceQuotes = sourceQuotes;
        }
      }
      button.disabled = true;
      button.dataset.status = 'pending';
      try {
        const result = await callPageBridge('jumpToPosition', { ...params, runProjectId: getCurrentProjectId?.() || '' });
        if (result?.ok === false) {
          const message = describeLineReferenceFailure(result, reference);
          button.dataset.status = 'failed';
          button.title = message;
          showPluginToast?.(message, {
            status: 'warning'
          });
          return;
        }
        delete button.dataset.status;
        button.title = ariaLabel;
      } catch (_error) {
        button.dataset.status = 'failed';
        button.title = tx('Could not open that referenced line.', '无法打开引用的行。');
        showPluginToast?.(tx('Could not open that referenced line.', '无法打开引用的行。'), {
          status: 'warning'
        });
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  // Template text goes through tx; paths and numbers are filled in afterwards so
  // a file name is never rebranded.
  function fillTemplate(template, values) {
    return String(template).replace(/\{(\w+)\}/g, (match, name) => values[name] === undefined ? match : String(values[name]));
  }

  // The page returns line_out_of_range (with line and lineCount), path_not_found
  // and editor_not_ready for a jump; other failures keep the generic message.
  function describeLineReferenceFailure(result = {}, reference = {}) {
    const path = typeof result.path === 'string' && result.path ? result.path : reference.path;
    const line = Number.isSafeInteger(Number(result.line)) ? Number(result.line) : reference.line;
    const lineCount = Number(result.lineCount);
    if (result.code === 'line_out_of_range' && Number.isSafeInteger(lineCount) && lineCount >= 0) {
      return fillTemplate(tx(lineCount === 1 ? 'Line {line} is past the end of {path}, which has 1 line.'
        : 'Line {line} is past the end of {path}, which has {lineCount} lines.',
      '第 {line} 行超出了 {path} 的范围（共 {lineCount} 行）。'), { line, path, lineCount });
    }
    if (result.code === 'line_out_of_range') {
      return fillTemplate(tx('Line {line} is not in {path}.', '{path} 中没有第 {line} 行。'), { line, path });
    }
    if (result.code === 'path_not_found') {
      return fillTemplate(tx('{path} was not found in this Overleaf project.', '当前 Overleaf 项目中找不到 {path}。'), { path });
    }
    if (result.code === 'editor_not_ready') {
      return fillTemplate(tx('{path} opened, but the Overleaf editor was not ready in time. Try again.',
        '{path} 已打开，但 Overleaf 编辑器没有及时就绪，请重试。'), { path });
    }
    return tx('Could not open that referenced line.', '无法打开引用的行。');
  }

  // Hover copy control for a fenced code block; same copied feedback as Copy answer.
  const CODE_COPY_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><g transform="translate(.75 .75)"><rect x="6.5" y="6.5" width="9" height="9" rx="2"/><path d="M13.5 6.5V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6.5a2 2 0 0 0 2 2h1.5"/></g></svg>';
  const codeCopyStatus = new WeakMap();
  // A polite status beside the button announces "Copied", as Copy answer does.
  // It is placed once the button is in its block, before any click.
  function attachCodeCopyStatus(button) {
    const status = codeCopyStatus.get(button);
    if (status && !status.parentNode && button.parentNode) button.after(status);
    return status || null;
  }
  function createCodeCopyButton(code) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'run-code-copy';
    const status = document.createElement('span');
    status.className = 'codex-sr-only';
    status.dataset.codeCopyStatus = '';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    codeCopyStatus.set(button, status);
    let timer = null;
    const idle = () => {
      delete button.dataset.copied;
      button.title = tx('Copy code', '复制代码');
      button.setAttribute('aria-label', button.title);
      button.innerHTML = CODE_COPY_ICON;
      // Cleared between copies, so a second copy is announced again.
      status.textContent = '';
    };
    idle();
    button.addEventListener('click', async event => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      clearTimeout(timer);
      attachCodeCopyStatus(button);
      try {
        if (!globalThis.navigator?.clipboard?.writeText) throw new Error('clipboard_unavailable');
        await globalThis.navigator.clipboard.writeText(code.textContent || '');
      } catch (_error) {
        idle();
        showPluginToast?.(tx('Could not copy the code.', '无法复制代码。'), { status: 'failed' });
        return;
      }
      button.dataset.copied = 'true';
      button.title = tx('Copied', '已复制');
      button.setAttribute('aria-label', button.title);
      button.innerHTML = PanelIcons?.svg?.('check') || '';
      status.textContent = button.title;
      timer = setTimeout(idle, 1500);
    });
    return button;
  }

  // Quotations near a single-line citation in its own block: those after the
  // button in reading order, then those before it nearest-first. Neighboring
  // citations and nested blocks bound the search so another citation's quote
  // is not borrowed. Collection failures leave the jump unchanged.
  function collectSourceQuotes(button) {
    try {
      const block = findSourceQuoteBlock(button);
      return block ? collectSourceQuotesInBlock(block, button) : [];
    } catch (_error) {
      return [];
    }
  }

  function findSourceQuoteBlock(button) {
    let node = button.parentElement;
    while (node && SOURCE_QUOTE_INLINE_TAGS.has(node.tagName)) {
      node = node.parentElement;
    }
    return node?.matches(SOURCE_QUOTE_BLOCK_SELECTOR) ? node : null;
  }

  function collectSourceQuotesInBlock(block, button) {
    const { before, after, beforeFollowsCitation } = readSourceQuoteSegments(block, button);
    const quotesAfter = findQuotedSpans(after)
      .filter(quote => quote.start <= SOURCE_QUOTE_WINDOW)
      .sort((left, right) => left.start - right.start);
    const quotesBefore = findQuotedSpans(before)
      .filter(quote => before.text.length - quote.end <= SOURCE_QUOTE_WINDOW)
      .filter(quote => !beforeFollowsCitation || !isQuoteAttachedToSegmentStart(before, quote))
      .sort((left, right) => right.end - left.end);
    const unique = new Set([...quotesAfter, ...quotesBefore].map(quote => quote.text));
    return Array.from(unique).slice(0, SOURCE_QUOTE_LIMIT);
  }

  // After a citation, a quote preceded only by whitespace or light punctuation
  // is that citation's quote.
  function isQuoteAttachedToSegmentStart(segment, quote) {
    return SOURCE_QUOTE_ATTACHED_PREFIX.test(segment.text.slice(0, quote.start));
  }

  // Walks the block in reading order and keeps two segments: from the previous
  // boundary to the button, and from the button to the next boundary. Text
  // nodes contribute their text, <br> a line break, and formulas their TeX as
  // $...$ or $$...$$ (as RunResultActions extracts them) instead of KaTeX's
  // rendered copies. Masked copies hide TeX so its quote marks never pair.
  function readSourceQuoteSegments(block, button) {
    const state = {
      before: createSourceQuoteSegment(),
      after: null,
      beforeFollowsCitation: false,
      done: false
    };
    const visit = node => {
      if (state.done) {
        return;
      }
      const segment = state.after || state.before;
      if (node === button) {
        state.after = createSourceQuoteSegment();
        return;
      }
      if (node.nodeType === 3) {
        appendSourceQuoteText(segment, node.data, node.data);
        return;
      }
      if (node.nodeType !== 1) {
        return;
      }
      if (node.matches(SOURCE_QUOTE_BOUNDARY_SELECTOR) && !node.contains(button)) {
        if (state.after) {
          state.done = true;
        } else {
          state.before = createSourceQuoteSegment();
          state.beforeFollowsCitation = node.matches('.codex-line-reference');
        }
        return;
      }
      if (node.tagName === 'BR') {
        appendSourceQuoteText(segment, '\n', '\n');
        return;
      }
      if (node.classList.contains('run-math')) {
        const tex = readMathSourceText(node);
        appendSourceQuoteText(segment, tex, SOURCE_QUOTE_MATH_MASK.repeat(tex.length));
        return;
      }
      Array.from(node.childNodes).forEach(visit);
    };
    Array.from(block.childNodes).forEach(visit);
    return {
      before: state.before,
      after: state.after || createSourceQuoteSegment(),
      beforeFollowsCitation: state.beforeFollowsCitation
    };
  }

  function createSourceQuoteSegment() {
    return {
      text: '',
      masked: ''
    };
  }

  function appendSourceQuoteText(segment, text, masked) {
    segment.text += text;
    segment.masked += masked;
  }

  function readMathSourceText(node) {
    const source = node.dataset.mathRendered === 'false'
      ? node.textContent || ''
      : node.querySelector('annotation[encoding="application/x-tex"]')?.textContent || '';
    // Promoted inline formulas render as blocks but were written as $...$.
    const writtenAsDisplay = node.dataset.mathDisplay === 'block' && !node.classList.contains('run-math--promoted');
    const delimiter = writtenAsDisplay ? '$$' : '$';
    return source ? `${delimiter}${source}${delimiter}` : '';
  }

  // Pairs quote marks within one segment only, so stray marks elsewhere in the
  // block cannot invert pairing. Offsets index both segment strings. Quoted
  // text must hug its marks: edge whitespace means the pair closes one
  // quotation and opens the next, as when the citation sits inside a quote.
  function findQuotedSpans(segment) {
    const spans = [];
    for (const pattern of SOURCE_QUOTE_PATTERNS) {
      for (const match of segment.masked.matchAll(pattern)) {
        const start = match.index;
        const end = start + match[0].length;
        const content = segment.text.slice(start + 1, end - 1);
        const usable = content === content.trim()
          && !/[\r\n]/.test(content)
          && content.length >= SOURCE_QUOTE_MIN_LENGTH
          && content.length <= SOURCE_QUOTE_MAX_LENGTH;
        if (usable) {
          spans.push({
            start,
            end,
            text: content
          });
        }
      }
    }
    return spans;
  }

  function formatLineReferenceText(reference) {
    return `${reference.path}:${reference.line}${reference.endLine ? `–${reference.endLine}` : reference.column ? `:${reference.column}` : ''}`;
  }

  function normalizeReferencePathForRuntime(value) {
    if (LineReferences?.normalizeReferencePath) {
      return LineReferences.normalizeReferencePath(value);
    }
    return String(value || '')
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(/^\/+/, '')
      .replace(/^\.\//, '')
      .trim();
  }

  function hasUnsafeRuntimePathSegments(path) {
    return normalizeReferencePathForRuntime(path)
      .split('/')
      .some(segment => segment === '.' || segment === '..');
  }

  function isHttpMarkdownHref(href) {
    try {
      const parsed = new URL(String(href || '').trim());
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_error) {
      return false;
    }
  }

  function containsLocalPathText(value) {
    return /(?:file:\/\/\/?|[A-Za-z]:[\\/]|\/(?:Users|home|private|var|tmp)\/|[\\/]\.codex-overleaf[\\/]projects[\\/])/i.test(String(value || ''));
  }

  function fallbackSanitizeLocalReferences(value) {
    return String(value || '')
      .replace(/\[([^\]]*)\]\(([^)]*)\)/g, (_raw, label, target) => {
        const safeLabel = fallbackSanitizeBareLocalPaths(label);
        return /^https?:\/\//i.test(String(target || '').trim())
          ? `[${safeLabel}](${target})`
          : `[${safeLabel}]`;
      })
      .replace(/(?:file:\/\/\/?[^\s)\]]+|[A-Za-z]:[\\/][^\s)\]]+|\/(?:Users|home|private|var|tmp)\/[^\s)\]]+|[^\s)\]]*[\\/]\.codex-overleaf[\\/]projects[\\/][^\s)\]]+)/gi, rawPath => {
        const line = String(rawPath || '').match(/:(\d+)(?::\d+)?(?:[.,;!?])?$/)?.[1];
        return line ? `[local path:${line}]` : '[local path]';
      });
  }

  function fallbackSanitizeBareLocalPaths(value) {
    return String(value || '').replace(/(?:file:\/\/\/?[^\s)\]]+|[A-Za-z]:[\\/][^\s)\]]+|\/(?:Users|home|private|var|tmp)\/[^\s)\]]+|[^\s)\]]*[\\/]\.codex-overleaf[\\/]projects[\\/][^\s)\]]+)/gi, rawPath => {
      const line = String(rawPath || '').match(/:(\d+)(?::\d+)?(?:[.,;!?])?$/)?.[1];
      return line ? `[local path:${line}]` : '[local path]';
    });
  }

  function findNextInlineMarkdown(source, index) {
    const candidates = [
      findStrongMarkdown(source, index),
      findCodeMarkdown(source, index),
      findLinkMarkdown(source, index)
    ].filter(Boolean);
    candidates.sort((left, right) => left.start - right.start);
    return candidates[0] || null;
  }

  function findStrongMarkdown(source, index) {
    const start = source.indexOf('**', index);
    if (start === -1) {
      return null;
    }
    const end = source.indexOf('**', start + 2);
    if (end === -1) {
      return null;
    }
    return {
      type: 'strong',
      start,
      end: end + 2,
      text: source.slice(start + 2, end)
    };
  }

  function findCodeMarkdown(source, index) {
    const start = source.indexOf('`', index);
    if (start === -1) {
      return null;
    }
    const end = source.indexOf('`', start + 1);
    if (end === -1) {
      return null;
    }
    return {
      type: 'code',
      start,
      end: end + 1,
      text: source.slice(start + 1, end)
    };
  }

  function findLinkMarkdown(source, index) {
    const linkPattern = /\[([^\]]+)\]\(([^)]+)\)/g;
    linkPattern.lastIndex = index;
    const match = linkPattern.exec(source);
    if (!match) {
      return null;
    }
    return {
      type: 'link',
      start: match.index,
      end: match.index + match[0].length,
      text: match[1],
      href: match[2]
    };
  }

  function formatMarkdownLinkLabel(text, href) {
    const source = String(text || '');
    const target = String(href || '');
    const resolved = resolveMarkdownLineReference(source, target);
    if (resolved) {
      return formatLineReferenceText(resolved);
    }
    const workspaceMatch = target.match(/\/workspace\/([^:)]+)(?::(\d+))?/);
    if (workspaceMatch) {
      const fileLabel = sanitizeAssistantVisibleText(workspaceMatch[1]);
      const line = workspaceMatch[2];
      return line ? `workspace/${fileLabel}:${line}` : `workspace/${fileLabel}`;
    }
    return sanitizeAssistantVisibleText(source || target);
  }

  function formatMarkdownHref(href) {
    const target = String(href || '').trim();
    if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) {
      return '#';
    }
    try {
      const parsed = new URL(target);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        if (containsLocalPathText(parsed.href)) {
          parsed.search = '';
          parsed.hash = '';
        }
        return parsed.href;
      }
    } catch (_error) {
      // Fall through to inert link for malformed URLs.
    }
    return '#';
  }

  const renderingDiagnosticKeys = new Set();

  function renderMarkdownBlockText(target, value, renderOptions = {}) {
    const rawSource = String(value || '').trim();
    if (!rawSource) {
      target.replaceChildren();
      return;
    }

    if (!renderOptions.streaming) {
      const runtimeRoot = typeof window !== 'undefined' ? window : globalThis;
      const domRenderer = runtimeRoot.CodexOverleafMarkdownDomRenderer;
      try {
        if (!domRenderer?.renderMarkdown || typeof runtimeRoot.markdownit !== 'function') {
          const dependencyError = new Error('The vendored Markdown DOM renderer is unavailable.');
          dependencyError.code = 'markdown_dom_dependency_missing';
          throw dependencyError;
        }
        domRenderer.renderMarkdown(target, rawSource, {
          document,
          markdownIt: runtimeRoot.markdownit,
          mathText: runtimeRoot.CodexOverleafMathText,
          renderTextNodes: buildParsedTextNodes,
          renderLinkNodes: buildMarkdownLinkNodes,
          renderCodeNodes: text => buildInlineCodeNodes(text),
          createCodeCopyButton,
          sanitizeText: sanitizeAssistantVisibleText,
          createMathNode: segment => runtimeRoot.CodexOverleafMathText.createMathNode(segment,
            { document, katex: runtimeRoot.katex, macros: getMathMacros(),
              renderText: text => buildMarkdownInlineNodes(text) }),
          recordDiagnostic: recordRenderingDiagnostic
        });
        // The DOM renderer emits text and links from separate Markdown tokens.
        const parents = new Set(Array.from(target.querySelectorAll('.codex-line-reference'), button => button.parentNode)
          .filter(parent => !parent.classList.contains('codex-line-reference-group')));
        for (const parent of parents) {
          parent.replaceChildren(...groupLineReferenceNodes(Array.from(parent.childNodes)));
        }
        for (const button of target.querySelectorAll('button.run-code-copy')) attachCodeCopyStatus(button);
        return;
      } catch (error) {
        recordRenderingDiagnostic({
          code: error?.code || 'markdown_dom_fallback',
          detail: String(error?.message || 'Markdown DOM rendering failed.')
        });
      }
    }

    const source = normalizeInlineOrderedLists(rawSource);
    target.replaceChildren();
    const lines = source.split(/\r?\n/);
    let index = 0;

    while (index < lines.length) {
      const line = lines[index];
      if (!line.trim()) {
        index++;
        continue;
      }

      if (isMarkdownFenceLine(line)) {
        const codeLines = [];
        index++;
        while (index < lines.length && !isMarkdownFenceLine(lines[index])) {
          codeLines.push(lines[index]);
          index++;
        }
        if (index < lines.length && isMarkdownFenceLine(lines[index])) {
          index++;
        }
        const pre = document.createElement('pre');
        pre.className = 'run-code-block';
        const code = document.createElement('code');
        code.textContent = sanitizeAssistantVisibleText(codeLines.join('\n'));
        pre.append(code);
        target.append(pre);
        continue;
      }

      if (isMarkdownHeadingLine(line)) {
        const heading = document.createElement('p');
        heading.className = 'run-final-heading';
        heading.append(...buildMarkdownInlineNodes(line.replace(/^\s*#{1,6}\s+/, '').trim()));
        target.append(heading);
        index++;
        continue;
      }

      if (isMarkdownListLine(line)) {
        const ordered = isMarkdownOrderedListLine(line);
        const list = ordered ? document.createElement('ol') : document.createElement('ul');
        while (index < lines.length && isSameMarkdownListKind(lines[index], ordered)) {
          const item = document.createElement('li');
          item.append(...buildMarkdownInlineNodes(stripMarkdownListMarker(lines[index])));
          list.append(item);
          index++;
        }
        target.append(list);
        continue;
      }

      const paragraphLines = [];
      while (
        index < lines.length &&
        lines[index].trim() &&
        !isMarkdownListLine(lines[index]) &&
        !isMarkdownHeadingLine(lines[index]) &&
        !isMarkdownFenceLine(lines[index])
      ) {
        paragraphLines.push(lines[index].trim());
        index++;
      }

      appendMarkdownParagraphFlow(target, paragraphLines.join(' '));
    }
  }

  function recordRenderingDiagnostic(diagnostic = {}) {
    const code = String(diagnostic.code || 'markdown_rendering_diagnostic');
    const detail = String(diagnostic.detail || '').slice(0, 240);
    const key = `${code}:${detail}`;
    if (renderingDiagnosticKeys.has(key)) {
      return;
    }
    renderingDiagnosticKeys.add(key);
    try {
      if (typeof deps.recordRenderingDiagnostic === 'function') deps.recordRenderingDiagnostic({ code, detail });
    } catch (_error) { /* A diagnostic sink must not interrupt rendering. */ }
  }

  function appendMarkdownParagraphFlow(target, value) {
    const nodes = buildMarkdownInlineNodes(value);
    let paragraph = null;
    let paragraphHasContent = false;
    const flushParagraph = () => {
      if (paragraph && paragraphHasContent) {
        target.append(paragraph);
      }
      paragraph = null;
      paragraphHasContent = false;
    };

    for (const node of nodes) {
      if (node?.dataset?.mathDisplay === 'block') {
        flushParagraph();
        target.append(node);
        continue;
      }
      if (!paragraph) {
        paragraph = document.createElement('p');
      }
      paragraph.append(node);
      paragraphHasContent = true;
    }
    flushParagraph();
  }

  function isMarkdownFenceLine(line) {
    return /^\s*```/.test(String(line || ''));
  }

  function isMarkdownListLine(line) {
    return isMarkdownUnorderedListLine(line) || isMarkdownOrderedListLine(line);
  }

  function isMarkdownUnorderedListLine(line) {
    return /^\s*-\s+/.test(line);
  }

  function isMarkdownOrderedListLine(line) {
    return /^\s*\d+\.\s+/.test(line);
  }

  function isSameMarkdownListKind(line, ordered) {
    return ordered ? isMarkdownOrderedListLine(line) : isMarkdownUnorderedListLine(line);
  }

  function stripMarkdownListMarker(line) {
    return String(line || '').replace(/^\s*(?:-\s+|\d+\.\s+)/, '');
  }

  function normalizeInlineOrderedLists(source) {
    return String(source || '').split(/\r?\n/).map(line => {
      if (isMarkdownListLine(line) || !/\s1\.\s+\S/.test(line) || !/\s2\.\s+\S/.test(line)) {
        return line;
      }

      const markers = [];
      const pattern = /(^|\s)(\d{1,2})\.\s+(?=\S)/g;
      let match;
      while ((match = pattern.exec(line)) !== null) {
        markers.push({
          number: Number(match[2]),
          start: match.index + match[1].length
        });
      }
      if (markers.length < 2 || markers[0].number !== 1) {
        return line;
      }
      for (let index = 1; index < markers.length; index++) {
        if (markers[index].number !== markers[index - 1].number + 1) {
          return line;
        }
      }

      const parts = [];
      const prefix = line.slice(0, markers[0].start).trim();
      if (prefix) {
        parts.push(prefix);
      }
      for (let index = 0; index < markers.length; index++) {
        const start = markers[index].start;
        const end = index + 1 < markers.length ? markers[index + 1].start : line.length;
        parts.push(line.slice(start, end).trim());
      }
      return parts.join('\n');
    }).join('\n');
  }

  function isMarkdownHeadingLine(line) {
    return /^\s*(#{1,6}\s+\S.*|\*\*[^*]+\*\*:?\s*)$/.test(line);
  }


    return {
      renderMarkdownInlineText,
      renderMarkdownBlockText,
      sanitizeAssistantVisibleText,
      sanitizeAssistantVisibleValue,
      buildMarkdownInlineNodes,
      normalizeReferencePathForRuntime,
      hasUnsafeRuntimePathSegments
    };
  }

  window.CodexOverleafMarkdownText = { create };
})();
