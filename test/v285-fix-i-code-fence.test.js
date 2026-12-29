'use strict';
// v2.8.5 FIX-I: a final answer keeps the layout of its fenced code. The report
// conclusion cleanup trims prose lines, but fenced blocks (``` or ~~~, any info
// string) pass through verbatim, so `\centering` stays indented in the panel,
// in Copy code and in Copy answer (both read the rendered <pre>).
const test = require('node:test');
const assert = require('node:assert/strict');
const Transcript = require('../extension/src/shared/agentTranscript');
const markdownit = require('../extension/vendor/markdown-it/markdown-it.min.js');

function conclusionOf(conclusion, locale = 'en') {
  const report = Transcript.buildHumanCompletionReport({ locale, status: 'completed', conclusion, includeWriteResult: false });
  return { structured: report.structured.conclusion, text: report.text };
}

function fences(markdown) {
  return markdownit({ html: false }).parse(markdown, {}).filter(token => token.type === 'fence')
    .map(token => ({ info: token.info, content: token.content }));
}

const LATEX = [
  '\\begin{table}[t]',
  '  \\centering',
  '  \\resizebox{\\linewidth}{!}{%',
  '    \\begin{tabular}{lcc}',
  '\t\tModel & NDCG@10 & MRR \\\\',
  '',
  '',
  '',
  '    \\end{tabular}}',
  '\\end{table}'
].join('\n');

test('a fenced block keeps leading spaces, tabs and blank lines through the report', () => {
  const raw = `Wrap   the table:\n\n\`\`\`latex\n${LATEX}\n\`\`\`\n\nNo other table needs this.`;
  const { structured, text } = conclusionOf(raw);
  assert.equal(structured, `Wrap the table:\n\n\`\`\`latex\n${LATEX}\n\`\`\`\n\nNo other table needs this.`);
  assert.ok(text.includes(`\`\`\`latex\n${LATEX}\n\`\`\``), 'the flat report text keeps the block too');
  // What the panel renders, and what Copy code / Copy answer read back.
  assert.deepEqual(fences(structured), [{ info: 'latex', content: `${LATEX}\n` }]);
});

test('tilde fences, long fences and fences without an info string are kept as well', () => {
  const tilde = conclusionOf('Run:\n~~~ sh\n  make  all\n~~~').structured;
  assert.equal(tilde, 'Run:\n~~~ sh\n  make  all\n~~~');
  const plain = conclusionOf('Code:\n```\n    indented()\n```').structured;
  assert.deepEqual(fences(plain), [{ info: '', content: '    indented()\n' }]);
  // A shorter or different marker inside a longer fence does not close it.
  const nested = conclusionOf('Example:\n````md\n```js\n  a();\n```\n~~~\n````\n  done  ').structured;
  assert.equal(nested, 'Example:\n````md\n```js\n  a();\n```\n~~~\n````\ndone');
  assert.deepEqual(fences(nested), [{ info: 'md', content: '```js\n  a();\n```\n~~~\n' }]);
});

test('an indented fence keeps the indentation relative to its opening fence', () => {
  const raw = '1. Replace the float:\n   ```latex\n   \\begin{figure}\n     \\centering\n   \\end{figure}\n   ```\n2. Recompile.';
  const { structured } = conclusionOf(raw);
  assert.equal(structured, '1. Replace the float:\n```latex\n\\begin{figure}\n  \\centering\n\\end{figure}\n```\n2. Recompile.');
});

test('prose outside fences is still cleaned exactly as before', () => {
  const raw = '  First   line\t\twith  gaps  \r\n\r\n\r\n\r\n   Second\u00a0line  \n\n\n- item   one\n    - nested\n';
  const { structured } = conclusionOf(raw);
  assert.equal(structured, 'First line with gaps\n\nSecond line\n\n- item one\n- nested');
  // Inline triple backticks are not a fence (CommonMark), so the next line is prose.
  assert.equal(conclusionOf('Use ```x``` inline\n    then   this').structured, 'Use ```x``` inline\nthen this');
  // Prose after a closed fence is trimmed and its blank lines collapse again.
  assert.equal(conclusionOf('A\n```\n  x\n```\n\n\n\n   B   b').structured, 'A\n```\n  x\n```\n\nB b');
});

test('an unterminated fence keeps its code to the end and drops only trailing whitespace', () => {
  const { structured } = conclusionOf('Start:\n\n```python\ndef f():\n    return 1\n\n\n    \n');
  assert.equal(structured, 'Start:\n\n```python\ndef f():\n    return 1');
  assert.deepEqual(fences(structured), [{ info: 'python', content: 'def f():\n    return 1' }]);
});

test('a report rebuilt from a stored conclusion is unchanged (the cleanup is idempotent)', () => {
  const first = conclusionOf(`Fix:\n\n\`\`\`tex\n${LATEX}\n\`\`\`\n`, 'zh').structured;
  const userReport = { conclusion: first, checked: [], findings: [], plannedChanges: [], appliedChanges: [], unchangedReason: '', nextStep: '' };
  const again = Transcript.buildHumanCompletionReport({ locale: 'zh', status: 'completed', userReport }).structured.conclusion;
  assert.equal(again, first);
});
