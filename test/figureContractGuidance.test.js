'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildCodexDeveloperInstructions, formatFigureGuidance } = require('../native-host/src/codexPromptAssembly');
const { buildCodexTurnPrompt, runCodexSession } = require('../native-host/src/codexSessionRunner');

test('both figure workflows guard the PDF reference and describe which sources and data reach Overleaf', () => {
  const codex = formatFigureGuidance({ provider: 'codex' });
  const antigravity = formatFigureGuidance({ provider: 'antigravity', figureRendering: { available: true } });
  const guarded = '\\IfFileExists{figures/<name>.pdf}{\\includegraphics{figures/<name>.pdf}}{\\fbox{Figure not available}}';
  for (const guidance of [codex, antigravity]) {
    assert.ok(guidance.includes(guarded));
    assert.doesNotMatch(guidance.replace(guarded, ''), /\\includegraphics/);
    assert.match(guidance, /graphicx/);
    assert.match(guidance, /upload can fail or be declined/i);
    assert.match(guidance, /when the turn says only the focus files are written back.*separate figure files and PDFs are not uploaded.*inline as TikZ\/pgfplots in a focus file/i);
  }
  assert.doesNotMatch(antigravity, /\.(csv|dat|tsv)\b|uploads both/i);
  assert.match(antigravity, /\.txt files in the same directory/);
  assert.ok(antigravity.includes('\\addplot table {figures/<name>-data.txt}'));
  assert.match(antigravity, /source syncs as text.*PDF is uploaded.*user confirms/i);
  assert.match(codex, /plotting scripts.*\.py.*\.csv.*\.dat.*stay in the local workspace.*not uploaded/i);
  assert.match(codex, /\.txt.*data.*Overleaf/i);
  assert.match(codex, /root PDF.*only if.*root \.tex.*existed before the turn.*or.*main\.pdf.*output\.pdf/i);
  assert.match(codex, /excludes .*\.aux.*\.log/i);
});

test('the developer instructions keep the focus exception across turns for both providers', () => {
  for (const providerId of ['codex', 'antigravity']) {
    const build = restrictToFocusFiles => buildCodexDeveloperInstructions({
      params: { providerSelection: { providerId }, restrictToFocusFiles },
      figureRendering: { available: true }
    });
    assert.equal(build(true), build(false));
    assert.match(build(true), /separate figure files and PDFs are not uploaded/i);
  }
});

test('only a focus-restricted turn adds the inline figure rule to the existing prompt', () => {
  const params = { mode: 'auto', focusFiles: ['main.tex'], task: 'Draw a plot' };
  const previous = [
    'Mode for this turn: auto',
    'Write expectation for this turn:\n- Decide from the request whether it asks for changes. If it asks you to fix, revise, polish, rewrite, apply or otherwise change the project, edit the workspace files directly instead of only suggesting; if it asks a question, answer it without editing. If you intentionally leave files unchanged for a change request, explain the blocker.',
    'Current Overleaf workspace:\n- The local workspace was synced from Overleaf before this turn; trust the files over conflicting session history.',
    'Focus files:\n- main.tex',
    'Current user request:\nDraw a plot'
  ].join('\n\n');
  assert.equal(buildCodexTurnPrompt(params), previous);
  assert.equal(buildCodexTurnPrompt({ ...params, restrictToFocusFiles: false }), previous);
  const restricted = buildCodexTurnPrompt({ ...params, restrictToFocusFiles: true });
  assert.match(restricted, /- main\.tex\n+Only the focus files are written back this turn.*inline as TikZ\/pgfplots inside a focus file.*separate figure files and PDFs will not be uploaded/i);
  const installer = { ...params, skillInvocation: { id: 'skill-installer' } };
  assert.equal(buildCodexTurnPrompt({ ...installer, restrictToFocusFiles: true }), buildCodexTurnPrompt(installer));
});

function runFigureTurn(t, { restrictToFocusFiles = false, renderChangedFigures, signal, events = [] }) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figure-turn-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  return runCodexSession({
    params: {
      projectId: 'paper', mode: 'auto', task: 'Draw a plot',
      providerSelection: { providerId: 'antigravity', providerRevision: 0 },
      project: {
        capabilities: { fullProjectSnapshot: !restrictToFocusFiles },
        files: [{ path: 'main.tex', kind: 'text', content: 'Original' }]
      },
      focusFiles: ['main.tex'], focusFilesAreLiteral: true, restrictToFocusFiles
    },
    rootDir, signal, env: { HOME: rootDir }, emit: event => events.push(event),
    executeCodex: async ({ task, workspacePath }) => {
      assert.equal(task.includes('inline as TikZ/pgfplots'), restrictToFocusFiles);
      fs.writeFileSync(path.join(workspacePath, 'main.tex'), 'Edited');
      fs.mkdirSync(path.join(workspacePath, 'figures'));
      fs.writeFileSync(path.join(workspacePath, 'figures/plot.tex'), '\\documentclass{standalone}');
      return { assistantMessage: 'Edited the paper.', threadId: 'agy:session-1' };
    },
    figureRenderer: { getFigureRenderingAvailability: () => ({ available: true }), renderChangedFigures }
  });
}

test('a focused partial snapshot skips Native rendering and returns only the focus edit', async t => {
  const renderChangedFigures = t.mock.fn();
  const result = await runFigureTurn(t, { restrictToFocusFiles: true, renderChangedFigures });
  assert.equal(renderChangedFigures.mock.callCount(), 0);
  assert.deepEqual(result.syncChanges.map(change => change.path), ['main.tex']);
  assert.ok(result.unsupportedChanges.some(change => change.path === 'figures/plot.tex'
    && change.reason === 'out_of_focus_partial_snapshot'));
});

test('a thrown renderer error warns with a bounded redacted message and preserves text changes', async t => {
  const events = [];
  const result = await runFigureTurn(t, { events, renderChangedFigures: async () => {
    throw new Error('Cannot render /Users/fixture/private/plot.tex ' + 'x'.repeat(1000));
  } });
  const warnings = events.filter(event => event.type === 'overleaf.figure.render_error');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].status, 'warning');
  assert.match(warnings[0].detail.message, /Cannot render <local-path>/);
  assert.doesNotMatch(JSON.stringify(warnings[0]), /fixture/);
  assert.ok(warnings[0].detail.message.length <= 300);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.syncChanges.map(change => [change.path, change.content]),
    [['figures/plot.tex', '\\documentclass{standalone}'], ['main.tex', 'Edited']]);
});

test('an abort during rendering propagates the stop reason without warning or collecting changes', async t => {
  const controller = new AbortController();
  const reason = new Error('Stop requested');
  const events = [];
  await assert.rejects(runFigureTurn(t, { signal: controller.signal, events, renderChangedFigures: async () => {
    controller.abort(reason);
    throw new Error('Interrupted compiler');
  } }), error => error === reason);
  assert.ok(!events.some(event => ['overleaf.figure.render_error', 'overleaf.sync.changes'].includes(event.type)));
});
