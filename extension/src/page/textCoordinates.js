(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CodexOverleafTextCoordinates = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // Only navigation uses these ranges. Never pass them to the patch writer.
  function resolveJumpToPositionRange(params, text, filePath) {
    const base = resolveOriginalRange(params, text, filePath);
    if (!base.ok || !params.sentenceJump || !/\.(?:tex|latex|txt|md)$/i.test(filePath)) return base;
    const result = resolveSentenceRange(params, String(text || ''), base);
    // A column can point outside prose. Keep a visible selection for single-line citations.
    if (params.line !== undefined && params.endLine === undefined && result.from === result.to) {
      return resolveOriginalRange({ ...params, selectLine: true }, text, filePath);
    }
    return result;
  }

  function resolveSentenceRange(params, source, base) {
    const isHunk = params.line === undefined;
    const start = isHunk ? Number(params.sentenceAnchor) : base.from;
    if (!Number.isInteger(start) || start < 0 || start > source.length) return base;
    if (isHunk && (start < base.from || start > base.to || base.to > source.length)) return base;
    const at = (from, to) => ({ ok: true, from, to });
    // Limit scanning to local prose, never cross a blank line or a structural command.
    const left = Math.max(0, start - 8192);
    const right = Math.min(source.length, Math.max(start, base.to) + 8192);
    if (right - left > 32768) return base;
    const slice = source.slice(left, right);
    const hardBreak = /(?:\r?\n[ \t]*\r?\n|^[ \t]*\\item\b[ \t]*|^[ \t]*(?:%|\\(?:begin|end|(?:sub)*section|chapter|part|paragraph|label|bibliography|documentclass|usepackage|newcommand)\b|\\[\[\]])[^\n\r]*)/gm;
    let begin = left, end = right;
    for (const match of slice.matchAll(hardBreak)) {
      const a = left + match.index, b = a + match[0].length;
      if (b <= start) begin = b;
      else if (a > start) { end = a; break; }
      else if (/^[ \t]*\\item\b/.test(match[0])) begin = b;
      else return base;
    }
    const spans = [];
    let first = begin, math = '', depth = 0;
    function finish(pos) {
      let a = first, b = pos;
      while (a < b && /\s/.test(source[a])) a++;
      while (b > a && /\s/.test(source[b-1])) b--;
      if (a < b) spans.push({ from: a, to: b });
      first = pos;
    }
    for (let i = begin; i < end; i++) {
      const ch = source[i], next = source[i+1];
      if (ch === '\\') {
        if (!math && (next === '(' || next === '[')) math = next === '(' ? ')' : ']';
        else if (math && next === math) math = '';
        else if (!math && next === '\\') finish(i + 2);
        i++;
        continue;
      }
      if (ch === '$') {
        const token = next === '$' ? '$$' : '$';
        if (math === token) math = '';
        else if (!math) math = token;
        if (token === '$$') i++;
        continue;
      }
      if (math) continue;
      if (ch === '%') {
        finish(i);
        while (i < end && !/[\r\n]/.test(source[i])) i++;
        first = i;
        continue;
      }
      if (ch === '{') { depth++; continue; }
      if (ch === '}') { depth = Math.max(0, depth-1); continue; }
      if (depth || !/[.!?。！？]/.test(ch)) continue;
      if (ch === '.') {
        const prefix = source.slice(Math.max(first, i-16), i+1);
        if (/\b(?:e\.g|i\.e|cf|vs|figs?|eqs?|refs?|secs?|nos?|dr|prof|mr|mrs|ms|theorem|thm|alg|resp|approx)\.$/i.test(prefix)) continue;
        if (/\bet al\.$/i.test(prefix) && /^(?:[ ~]*\\cite|\s+[a-z])/.test(source.slice(i+1,i+18))) continue;
        if (/(?:^|\s)[A-Z]\.$/.test(prefix) && /^\s+[A-Z][a-z]/.test(source.slice(i+1,i+16))) continue;
      }
      let j = i + 1;
      while (j < end && /[.!?。！？"'\u201d\u2019）)」』]/.test(source[j])) j++;
      if (j < end && /[.!?]/.test(ch) && !/\s/.test(source[j]) && !/[\u3400-\u9fff]/.test(source[j])) continue;
      finish(j);
      i = j - 1;
    }
    finish(end);
    const contains = pos => spans.find(s => s.from <= pos && pos < s.to);
    const usable = s => s && !(s.from === left && left > 0) && !(s.to === right && right < source.length);
    if (isHunk) {
      const s = contains(start) || spans.find(x => x.from >= start && x.from < base.to);
      return usable(s) && params.sentenceLast <= s.to ? at(s.from,s.to) : base;
    }
    const column = params.column !== undefined;
    const lo = column ? Math.max(source.lastIndexOf('\n',start-1),source.lastIndexOf('\r',start-1))+1 : base.from;
    const lineEnd = source.slice(start).search(/[\r\n]/);
    const hi = column ? (lineEnd < 0 ? source.length : start + lineEnd) : base.to;
    const candidates = spans.filter(s => s.from < hi && s.to > lo && usable(s));
    // A unique literal quote near the link can disambiguate older line-only references.
    const hits = new Set();
    for (const phrase of (Array.isArray(params.sentenceQuotes) ? params.sentenceQuotes : []).slice(0,6)) {
      if (typeof phrase !== 'string' || phrase.length < 4 || phrase.length > 320) continue;
      const needle = phrase.replace(/\s+/g,' ').trim();
      if (needle.length < 4) continue;
      const matches = candidates.filter(s => source.slice(s.from,s.to).replace(/\s+/g,' ').includes(needle));
      if (matches.length === 1) hits.add(matches[0]);
    }
    if (column && start > lo && contains(start) && usable(contains(start))) {
      const s = contains(start);
      return at(s.from,s.to);
    }
    if (hits.size === 1) {
      const s = [...hits][0];
      return at(s.from,s.to);
    }
    if (params.endLine !== undefined) return base;
    if (column) {
      const s = contains(start) || candidates.find(x => x.from >= start);
      return usable(s) ? at(s.from,s.to) : base;
    }
    if (candidates.length === 1) return at(candidates[0].from,candidates[0].to);
    return base;
  }

  function resolveOriginalRange(params, text, filePath) {
    if (params.line === undefined && params.column === undefined && params.endLine === undefined) {
      return {
        ok: true,
        from: params.from,
        to: params.to
      };
    }

    const lines = collectTextLineRanges(String(text || ''));
    const lineCount = lines.length;
    const lineNumber = Number(params.line);
    const lineMetadata = { lineCount };
    if (params.line !== undefined) {
      lineMetadata.line = Number.isInteger(lineNumber) ? lineNumber : params.line;
    }
    if (!Number.isInteger(lineNumber) || lineNumber < 1) {
      return jumpPositionOutOfRange('line_out_of_range', filePath, lineMetadata);
    }

    const line = lines[lineNumber - 1];
    if (!line) {
      return jumpPositionOutOfRange('line_out_of_range', filePath, {
        line: lineNumber,
        lineCount
      });
    }

    if (params.endLine !== undefined) {
      const endLineNumber = Number(params.endLine);
      if (!Number.isInteger(endLineNumber) || endLineNumber < lineNumber) {
        return jumpPositionOutOfRange('line_out_of_range', filePath, {
          line: lineNumber,
          endLine: Number.isInteger(endLineNumber) ? endLineNumber : params.endLine,
          lineCount
        });
      }
      return {
        ok: true,
        from: line.start,
        to: lines[Math.min(endLineNumber, lineCount) - 1].end
      };
    }

    const lineLength = line.end - line.start;
    if (params.selectLine === true) {
      return {
        ok: true,
        from: line.start,
        to: line.end
      };
    }

    if (params.column !== undefined) {
      const columnNumber = Number(params.column);
      const maxColumn = lineLength + 1;
      if (!Number.isInteger(columnNumber) || columnNumber < 1 || columnNumber > maxColumn) {
        return jumpPositionOutOfRange('column_out_of_range', filePath, {
          line: lineNumber,
          column: Number.isInteger(columnNumber) ? columnNumber : params.column,
          lineLength
        });
      }
      const offset = line.start + columnNumber - 1;
      return {
        ok: true,
        from: offset,
        to: offset
      };
    }

    return {
      ok: true,
      from: line.start,
      to: line.start
    };
  }

  function jumpPositionOutOfRange(code, filePath, metadata = {}) {
    return {
      ok: false,
      code,
      reason: 'Requested jumpToPosition location is out of range',
      path: filePath,
      ...metadata
    };
  }

  function collectTextLineRanges(text) {
    const lines = [];
    let start = 0;

    for (let index = 0; index < text.length; index += 1) {
      if (text[index] === '\r') {
        lines.push({ start, end: index });
        if (text[index + 1] === '\n') {
          index += 1;
        }
        start = index + 1;
      } else if (text[index] === '\n') {
        lines.push({ start, end: index });
        start = index + 1;
      }
    }

    lines.push({ start, end: text.length });
    return lines;
  }

  return { create: () => ({ resolveJumpToPositionRange }), resolveJumpToPositionRange, collectTextLineRanges };
});
