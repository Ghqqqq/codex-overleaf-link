(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CodexOverleafTextCoordinates = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const SOURCE_QUOTE_LIMIT = 4;
  const SOURCE_QUOTE_MIN_LENGTH = 6;
  const SOURCE_QUOTE_MAX_LENGTH = 300;
  // Cheap bound checked before trimming so oversized input is never scanned.
  const SOURCE_QUOTE_MAX_RAW_LENGTH = 1200;

  function resolveJumpToPositionRange(params, text, filePath) {
    if (params.line === undefined && params.column === undefined && params.endLine === undefined) {
      return {
        ok: true,
        from: params.from,
        to: params.to
      };
    }

    const sourceText = String(text || '');
    const lines = collectTextLineRanges(sourceText);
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

    // Single-line citations may carry answer quotations; a quotation found
    // exactly once in the cited line selects just that text, ahead of
    // selectLine and column. Otherwise the results below are unchanged.
    const quotedRange = findUniqueSourceQuoteRange(sourceText, line, params.sourceQuotes);
    if (quotedRange) {
      return {
        ok: true,
        from: quotedRange.from,
        to: quotedRange.to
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

  function findUniqueSourceQuoteRange(text, line, sourceQuotes) {
    const needles = collectSourceQuoteNeedles(sourceQuotes);
    if (!needles.length) {
      return null;
    }
    const lineText = normalizeQuoteWhitespace(text.slice(line.start, line.end));
    for (const needle of needles) {
      const index = findOnlyOccurrence(lineText.text, needle);
      if (index === -1) {
        continue;
      }
      return {
        from: line.start + lineText.starts[index],
        to: line.start + lineText.ends[index + needle.length - 1]
      };
    }
    return null;
  }

  function collectSourceQuoteNeedles(sourceQuotes) {
    if (!Array.isArray(sourceQuotes)) {
      return [];
    }
    const needles = [];
    for (const quote of sourceQuotes.slice(0, SOURCE_QUOTE_LIMIT)) {
      if (typeof quote !== 'string' || quote.length > SOURCE_QUOTE_MAX_RAW_LENGTH) {
        continue;
      }
      const trimmed = quote.trim();
      if (trimmed.length < SOURCE_QUOTE_MIN_LENGTH || trimmed.length > SOURCE_QUOTE_MAX_LENGTH) {
        continue;
      }
      const needle = normalizeQuoteWhitespace(trimmed).text.trim();
      if (needle.length >= SOURCE_QUOTE_MIN_LENGTH) {
        needles.push(needle);
      }
    }
    return needles;
  }

  // Collapses each run of whitespace or LaTeX ties (~) to one space. starts[i]
  // and ends[i] give the source span behind normalized character i.
  function normalizeQuoteWhitespace(value) {
    const starts = [];
    const ends = [];
    let text = '';
    for (let index = 0; index < value.length; index += 1) {
      if (!isQuoteWhitespace(value[index])) {
        text += value[index];
        starts.push(index);
        ends.push(index + 1);
        continue;
      }
      const runStart = index;
      while (index + 1 < value.length && isQuoteWhitespace(value[index + 1])) {
        index += 1;
      }
      text += ' ';
      starts.push(runStart);
      ends.push(index + 1);
    }
    return {
      text,
      starts,
      ends
    };
  }

  function isQuoteWhitespace(character) {
    return character === '~' || /\s/.test(character);
  }

  function findOnlyOccurrence(haystack, needle) {
    const first = haystack.indexOf(needle);
    if (first === -1 || haystack.indexOf(needle, first + 1) !== -1) {
      return -1;
    }
    return first;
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
