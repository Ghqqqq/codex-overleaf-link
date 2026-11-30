'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

const { handleRequest } = require('../native-host/src/taskRunnerRuntime');
const {
  buildAntigravityContinuationPrompt,
  decideAntigravityPermission,
  describeDeclinedPermissionForPrompt,
  evaluateAntigravityCommand,
  evaluateMirrorWorkspacePath
} = require('../native-host/src/antigravityRuntime');
const FailureReasons = require('../extension/src/shared/failureReasons');

const SCRIPTED_FAKE_AGY_SOURCE = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('agy 1.5.18\\n');
  process.exit(0);
}
if (argv[0] !== 'acp') {
  process.stderr.write('Unexpected subcommand\\n');
  process.exit(2);
}

const scriptSpec = JSON.parse(fs.readFileSync(process.env.FAKE_AGY_SCRIPT_FILE, 'utf8'));
const stateFile = process.env.FAKE_AGY_STATE_FILE;
const state = { prompts: [], decisions: [], sessionsCreated: [] };
const saveState = () => {
  if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
};

let currentModel = 'gemini-4-neon';
let currentThought = 'high';
let currentMode = 'auto';
let nextServerReqId = 2000;
const pendingPermissions = new Map();
let promptCycle = 0;

function send(payload) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\\n');
}

function sendUpdate(sessionId, update) {
  send({ method: 'session/update', params: { sessionId, update } });
}

function buildConfigOptions() {
  return [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }
      ]
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      currentValue: currentThought,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' }
      ]
    },
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: currentMode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' }
      ]
    }
  ];
}

function requestPermission(sessionId, toolCall) {
  const id = nextServerReqId++;
  send({
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall,
      options: [
        { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject-1', kind: 'reject_once', name: 'Reject once' }
      ]
    }
  });
  return new Promise(resolve => pendingPermissions.set(id, resolve));
}

function isApproved(result) {
  return result?.outcome?.outcome === 'selected' && result.outcome.optionId === 'allow-1';
}

async function handlePrompt(id, params) {
  const sessionId = params.sessionId;
  const cwd = process.cwd();
  const cycleIndex = promptCycle++;
  state.prompts.push({ cycleIndex, sessionId, prompt: params.prompt });
  saveState();

  const steps = Array.isArray(scriptSpec.cycles?.[cycleIndex]) ? scriptSpec.cycles[cycleIndex] : [];
  for (const step of steps) {
    if (step.type === 'message') {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        ...(step.messageId ? { messageId: step.messageId } : {}),
        content: { type: 'text', text: step.text }
      });
      continue;
    }
    if (step.type === 'execute') {
      const toolCall = {
        toolCallId: step.id || \`exec-\${cycleIndex}\`,
        kind: 'execute',
        title: step.title || step.command,
        rawInput: { CommandLine: step.command }
      };
      sendUpdate(sessionId, { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });
      const reply = await requestPermission(sessionId, toolCall);
      const allowed = isApproved(reply);
      state.decisions.push({ id: toolCall.toolCallId, cycleIndex, kind: 'execute', allowed });
      saveState();
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolCall.toolCallId,
        status: allowed ? 'completed' : 'failed'
      });
      continue;
    }
    if (step.type === 'read') {
      const targetPath = step.absolute ? step.path : path.join(cwd, step.path);
      const toolCall = {
        toolCallId: step.id || \`read-\${cycleIndex}\`,
        kind: 'read',
        title: \`Read \${step.path}\`,
        locations: [{ path: targetPath }],
        rawInput: { Path: targetPath }
      };
      const reply = await requestPermission(sessionId, toolCall);
      const allowed = isApproved(reply);
      state.decisions.push({ id: toolCall.toolCallId, cycleIndex, kind: 'read', path: step.path, allowed });
      saveState();
      continue;
    }
    if (step.type === 'edit') {
      const targetPath = step.absolute ? step.path : path.join(cwd, step.path);
      const toolCall = {
        toolCallId: step.id || \`edit-\${cycleIndex}\`,
        kind: 'edit',
        title: \`Edit \${step.path}\`,
        locations: [{ path: targetPath }],
        rawInput: { Path: targetPath }
      };
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        ...toolCall,
        status: 'pending',
        content: [{ type: 'diff', path: targetPath, oldText: step.oldText ?? '', newText: step.content }]
      });
      const reply = await requestPermission(sessionId, toolCall);
      const allowed = isApproved(reply);
      if (allowed && typeof step.content === 'string') {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, step.content, 'utf8');
      }
      state.decisions.push({ id: toolCall.toolCallId, cycleIndex, kind: 'edit', path: step.path, allowed });
      saveState();
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolCall.toolCallId,
        status: allowed ? 'completed' : 'failed'
      });
    }
  }

  send({
    id,
    result: {
      stopReason: 'end_turn',
      usage: { inputTokens: 120, outputTokens: 20, totalTokens: 140 }
    }
  });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  const lines = buf.split('\\n');
  buf = lines.pop() || '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && !msg.method && pendingPermissions.has(msg.id)) {
      const resolver = pendingPermissions.get(msg.id);
      pendingPermissions.delete(msg.id);
      resolver(msg.result);
      continue;
    }
    if (msg.method === 'initialize') {
      send({
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'antigravity', version: '1.5.18' },
          agentCapabilities: {
            sessionCapabilities: { resume: {}, close: {} },
            promptCapabilities: { image: true }
          },
          authMethods: [{ id: 'oauth-personal', name: 'Google' }]
        }
      });
      continue;
    }
    if (msg.method === 'session/new') {
      const sessionId = 'sess-gate-1';
      state.sessionsCreated.push({ sessionId, cwd: msg.params?.cwd });
      saveState();
      send({
        id: msg.id,
        result: {
          sessionId,
          models: {
            currentModelId: \`\${currentModel}-\${currentThought}\`,
            availableModels: [
              { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              { modelId: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' }
            ]
          },
          configOptions: buildConfigOptions()
        }
      });
      continue;
    }
    if (msg.method === 'session/set_config_option') {
      const { configId, value } = msg.params || {};
      if (configId === 'mode') currentMode = value;
      if (configId === 'model') currentModel = value;
      if (configId === 'thought_level') currentThought = value;
      send({
        id: msg.id,
        result: {
          configOptions: buildConfigOptions(),
          modes: { currentModeId: currentMode },
          models: { currentModelId: \`\${currentModel}-\${currentThought}\` }
        }
      });
      continue;
    }
    if (msg.method === 'session/prompt') {
      void handlePrompt(msg.id, msg.params || {});
    }
  }
});
`;

function createScriptedHarness(t, scriptSpec = { cycles: [] }) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-overleaf-agy-gate-'));
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const mirrorRoot = path.join(tempRoot, 'mirrors');
  const providerStoreDir = path.join(tempRoot, 'provider-store');
  const antigravityHome = path.join(tempRoot, 'agy-gemini-home');
  const stateFile = path.join(tempRoot, 'fake-agy-state.json');
  const scriptFile = path.join(tempRoot, 'fake-agy-script.json');
  fs.mkdirSync(mirrorRoot, { recursive: true });
  fs.mkdirSync(providerStoreDir, { recursive: true });
  fs.writeFileSync(scriptFile, JSON.stringify(scriptSpec, null, 2), 'utf8');

  const jsBin = path.join(tempRoot, 'scripted-fake-agy.js');
  fs.writeFileSync(jsBin, SCRIPTED_FAKE_AGY_SOURCE, { mode: 0o755 });
  let agyExecutable = jsBin;
  if (process.platform === 'win32') {
    const cmdBin = path.join(tempRoot, 'scripted-fake-agy.cmd');
    fs.writeFileSync(cmdBin, `@echo off\r\n"${process.execPath}" "${jsBin}" %*\r\n`, 'utf8');
    agyExecutable = cmdBin;
  } else {
    fs.chmodSync(jsBin, 0o755);
  }

  const env = {
    HOME: tempRoot,
    USERPROFILE: tempRoot,
    PATH: process.env.PATH || '/usr/bin:/bin',
    CODEX_OVERLEAF_ENV_READY: '1',
    CODEX_OVERLEAF_DISABLE_SHELL_ENV: '1',
    CODEX_OVERLEAF_CODEX_PATH: '',
    CODEX_OVERLEAF_CODEX_RUNTIME_JSON: JSON.stringify({
      schemaVersion: 1,
      selected: null,
      candidates: [],
      multipleInstallations: false,
      selectedBy: 'explicit-path'
    }),
    CODEX_OVERLEAF_MIRROR_ROOT: mirrorRoot,
    CODEX_OVERLEAF_PROVIDER_STORE_DIR: providerStoreDir,
    CODEX_OVERLEAF_ANTIGRAVITY_HOME: antigravityHome,
    CODEX_OVERLEAF_ANTIGRAVITY_BIN: agyExecutable,
    FAKE_AGY_SCRIPT_FILE: scriptFile,
    FAKE_AGY_STATE_FILE: stateFile
  };

  const readState = () => (fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    : { prompts: [], decisions: [] });

  return { tempRoot, mirrorRoot, env, readState };
}

function buildSnapshot(files = [
  { path: 'main.tex', kind: 'text', content: '\\documentclass{article}\n\\begin{document}\nHello \\cite{x}.\n\\end{document}\n' }
]) {
  return {
    id: 'proj-gate-1',
    projectId: 'proj-gate-1',
    activePath: 'main.tex',
    capabilities: {
      fullProjectSnapshot: true,
      pathIdentityComplete: true,
      contentComplete: true,
      method: 'overleaf-zip'
    },
    files
  };
}

const PERMISSION_OPTIONS = [
  { optionId: 'allow-1', kind: 'allow_once' },
  { optionId: 'reject-1', kind: 'reject_once' }
];

test('Non-shell file read/edit tools allow 100%.tex and cost$.tex inside the workspace while keeping containment and shell gates strict', async t => {
  const { tempRoot, env, readState } = createScriptedHarness(t, {
    cycles: [
      [
        { type: 'read', id: 'r-pct', path: '100%.tex' },
        { type: 'read', id: 'r-dlr', path: 'cost$.tex' },
        { type: 'edit', id: 'e-pct', path: '100%.tex', oldText: 'Old 100%\n', content: 'Updated 100% content.\n' },
        { type: 'edit', id: 'e-dlr', path: 'cost$.tex', oldText: 'Old $a$b$\n', content: 'Updated $a$b$ content.\n' },
        { type: 'message', text: 'Updated both special-character files.' }
      ]
    ]
  });

  // 1. Unit checks across read/edit/move, args+locations agreement, file:// URL, Ask-mode, outside, traversal, symlink, and shell isolation
  const workspacePath = path.join(tempRoot, 'unit-ws');
  const outsideDir = path.join(tempRoot, 'outside-dir');
  fs.mkdirSync(path.join(workspacePath, 'chapters'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const pctFile = path.join(workspacePath, '100%.tex');
  const dlrFile = path.join(workspacePath, 'cost$.tex');
  const outsideSecret = path.join(outsideDir, '100%.tex');
  fs.writeFileSync(pctFile, 'pct\n', 'utf8');
  fs.writeFileSync(dlrFile, 'dlr\n', 'utf8');
  fs.writeFileSync(outsideSecret, 'outside\n', 'utf8');

  const checkPerm = (toolCall, mode = 'auto') => decideAntigravityPermission({
    mode,
    workspacePath,
    toolCall,
    options: PERMISSION_OPTIONS,
    env
  });

  for (const relName of ['100%.tex', 'cost$.tex', 'chapters/100%.tex', 'chapters/cost$.tex']) {
    assert.equal(checkPerm({ kind: 'read', rawInput: { Path: relName } }, 'ask').allowed, true, `read ${relName} in ask`);
    assert.equal(checkPerm({ kind: 'read', rawInput: { Path: path.join(workspacePath, relName) } }, 'auto').allowed, true, `abs read ${relName}`);
    assert.equal(checkPerm({ kind: 'edit', rawInput: { Path: relName } }, 'auto').allowed, true, `edit ${relName} in auto`);
    assert.equal(checkPerm({ kind: 'edit', rawInput: { Path: relName } }, 'ask').reason, 'ask_mode_read_only', `edit ${relName} blocked in ask`);
    assert.equal(checkPerm({
      kind: 'edit',
      args: { path: relName },
      locations: [{ path: path.join(workspacePath, relName) }]
    }, 'auto').allowed, true, `args+locations agreement on ${relName}`);
  }
  assert.equal(checkPerm({ kind: 'read', rawInput: { uri: pathToFileURL(pctFile).href } }, 'ask').allowed, true);
  assert.equal(checkPerm({ kind: 'read', rawInput: { uri: pathToFileURL(dlrFile).href } }, 'ask').allowed, true);

  // Containment, traversal, reserved dirs, and symlinks remain fail-closed even when allowEnvChars is active
  for (const bad of [
    outsideSecret,
    path.join(outsideDir, 'cost$.tex'),
    '../100%.tex',
    '../cost$.tex',
    'chapters/../../100%.tex',
    '~other/100%.tex'
  ]) {
    assert.equal(checkPerm({ kind: 'read', rawInput: { Path: bad } }, 'ask').allowed, false, `must reject ${bad}`);
    assert.equal(checkPerm({ kind: 'edit', rawInput: { Path: bad } }, 'auto').allowed, false, `must reject edit ${bad}`);
  }
  for (const reserved of ['.git/100%.tex', '.codex-overleaf-attachments/cost$.tex']) {
    assert.equal(checkPerm({ kind: 'edit', rawInput: { Path: reserved } }, 'auto').reason, 'reserved_workspace_directory');
  }
  if (process.platform !== 'win32') {
    const symlinkEscape = path.join(workspacePath, 'escape-100%.tex');
    fs.symlinkSync(outsideSecret, symlinkEscape);
    assert.equal(checkPerm({ kind: 'read', rawInput: { Path: symlinkEscape } }, 'ask').reason, 'outside_mirror_workspace');
    assert.equal(checkPerm({ kind: 'edit', rawInput: { Path: symlinkEscape } }, 'auto').reason, 'outside_mirror_workspace');
  }

  // Default evaluateMirrorWorkspacePath (used by shell checks) and shell execute commands must NOT inherit $/% relaxation
  assert.equal(evaluateMirrorWorkspacePath('100%.tex', workspacePath, { env }).ok, false);
  assert.equal(evaluateMirrorWorkspacePath('cost$.tex', workspacePath, { env }).ok, false);
  for (const shellCmd of ['cat 100%.tex', 'cat cost$.tex', 'rg text "100%.tex"', "rg text 'cost$.tex'"]) {
    assert.equal(evaluateAntigravityCommand(shellCmd, workspacePath, null, env).reason, 'command_shell_operator_forbidden');
    assert.equal(checkPerm({ kind: 'execute', rawInput: { CommandLine: shellCmd } }, 'auto').allowed, false);
  }

  // 2. End-to-end codex.run in Auto mode reads and edits both 100%.tex and cost$.tex
  const runRes = await handleRequest({
    id: 'gate-special-paths-1',
    method: 'codex.run',
    params: {
      projectId: 'proj-gate-1',
      mode: 'auto',
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
      providerSelection: { providerId: 'antigravity', providerRevision: 0 },
      task: 'Update 100%.tex and cost$.tex.',
      project: buildSnapshot([
        { path: 'main.tex', kind: 'text', content: 'Main.\n' },
        { path: '100%.tex', kind: 'text', content: 'Old 100%\n' },
        { path: 'cost$.tex', kind: 'text', content: 'Old $a$b$\n' }
      ])
    }
  }, env);

  assert.equal(runRes.ok, true);
  assert.equal(runRes.result.assistantMessage, 'Updated both special-character files.');
  const changedPaths = runRes.result.syncChanges.map(item => item.path).sort();
  assert.deepEqual(changedPaths, ['100%.tex', 'cost$.tex']);
  assert.ok(readState().decisions.every(entry => entry.allowed === true));
});

test('Shell command gate denies %USERPROFILE% and backslash LaTeX rg, names forbidden characters, suggests rg -F, and restates truncated userTask', async t => {
  const workspacePath = os.tmpdir();

  // Acceptance 2: `rg secret %USERPROFILE%` is denied and the reason names `%`
  const winEnvCmd = 'rg secret %USERPROFILE%';
  const winVerdict = evaluateAntigravityCommand(winEnvCmd, workspacePath);
  assert.deepEqual(winVerdict, { ok: false, reason: 'command_shell_operator_forbidden' });

  const winDecision = decideAntigravityPermission({
    mode: 'ask',
    workspacePath,
    toolCall: { kind: 'execute', rawInput: { CommandLine: winEnvCmd } },
    options: PERMISSION_OPTIONS
  });
  assert.equal(winDecision.allowed, false);
  assert.equal(winDecision.reason, 'command_shell_operator_forbidden');
  const winDescribed = describeDeclinedPermissionForPrompt(
    winDecision,
    { kind: 'execute', rawInput: { CommandLine: winEnvCmd } },
    workspacePath
  );
  assert.match(winDescribed.plainReason, /%/);
  assert.doesNotMatch(winDescribed.target, /USERPROFILE/);

  const { env: winRunEnv, readState: readWinRunState } = createScriptedHarness(t, {
    cycles: [
      [{ type: 'execute', id: 'cmd-pct', command: winEnvCmd }],
      [{ type: 'message', text: 'Used built-in search instead.' }]
    ]
  });
  const winRunRes = await handleRequest({
    id: 'gate-win-pct-1',
    method: 'codex.run',
    params: {
      projectId: 'proj-gate-1',
      mode: 'ask',
      model: 'gemini-3.8-flash',
      reasoningEffort: 'low',
      providerSelection: { providerId: 'antigravity', providerRevision: 0 },
      task: 'Check references without leaving the workspace.',
      project: buildSnapshot()
    }
  }, winRunEnv);
  assert.equal(winRunRes.ok, true);
  const winState = readWinRunState();
  assert.equal(winState.decisions[0].allowed, false);
  assert.match(winState.prompts[1].prompt[0].text, /%/);

  // Acceptance 3 & 4: `rg '\cite{x}' main.tex` is denied, names backslash/!/%/$/pipes/chaining, suggests `rg -F`,
  // and the continuation prompt includes the userTask truncated to ~600 chars with an ellipsis plus the hint.
  const latexCmd = "rg '\\cite{x}' main.tex";
  const latexVerdict = evaluateAntigravityCommand(latexCmd, workspacePath);
  assert.deepEqual(latexVerdict, { ok: false, reason: 'command_shell_operator_forbidden' });

  const longPrefix = 'Verify every \\cite{x} occurrence in main.tex and explain the bibliography context: ';
  const filler = 'section-check '.repeat(45);
  const tailMarker = 'TAIL_PAST_SIX_HUNDRED_CHARS_DO_NOT_INCLUDE';
  const longUserTask = `${longPrefix}${filler}${tailMarker}`;
  assert.ok(longUserTask.length > 650);

  const { env: latexEnv, readState: readLatexState } = createScriptedHarness(t, {
    cycles: [
      [{ type: 'execute', id: 'cmd-backslash', command: latexCmd }],
      [
        { type: 'execute', id: 'cmd-fixed', command: "rg -F 'cite{x}' main.tex" },
        { type: 'message', text: 'Found cite{x} on line 3 via fixed-string search.' }
      ]
    ]
  });

  const latexRunRes = await handleRequest({
    id: 'gate-latex-rg-1',
    method: 'codex.run',
    params: {
      projectId: 'proj-gate-1',
      mode: 'ask',
      model: 'gemini-3.8-flash',
      reasoningEffort: 'low',
      providerSelection: { providerId: 'antigravity', providerRevision: 0 },
      task: longUserTask,
      project: buildSnapshot()
    }
  }, latexEnv);

  assert.equal(latexRunRes.ok, true);
  assert.equal(latexRunRes.result.assistantMessage, 'Found cite{x} on line 3 via fixed-string search.');

  const latexState = readLatexState();
  assert.deepEqual(
    latexState.decisions.map(d => ({ id: d.id, allowed: d.allowed })),
    [
      { id: 'cmd-backslash', allowed: false },
      { id: 'cmd-fixed', allowed: true }
    ]
  );

  // Initial developer policy note also documents the forbidden characters and rg -F recovery tip
  const initialPromptText = latexState.prompts[0].prompt[0].text;
  assert.match(initialPromptText, /backslash/i);
  assert.match(initialPromptText, /rg -F/);

  const continuationPromptText = latexState.prompts[1].prompt[0].text;
  assert.match(continuationPromptText, /backslash/i);
  assert.match(continuationPromptText, /!/);
  assert.match(continuationPromptText, /%/);
  assert.match(continuationPromptText, /\$/);
  assert.match(continuationPromptText, /pipes/i);
  assert.match(continuationPromptText, /chaining/i);
  assert.match(continuationPromptText, /rg -F/);
  assert.match(continuationPromptText, /read tool/i);
  assert.ok(continuationPromptText.includes(longPrefix.trim()));
  assert.match(continuationPromptText, /\.\.\."/);
  assert.equal(continuationPromptText.includes(tailMarker), false);

  // Direct helper check for exact 600-char truncation + ellipsis
  const directPrompt = buildAntigravityContinuationPrompt(
    [describeDeclinedPermissionForPrompt(
      { kind: 'execute', reason: 'command_shell_operator_forbidden' },
      { kind: 'execute', rawInput: { CommandLine: latexCmd } },
      workspacePath
    )],
    'ask',
    'x'.repeat(620) + 'NEVER_SEEN'
  );
  assert.ok(directPrompt.includes(`"${'x'.repeat(600)}..."`));
  assert.equal(directPrompt.includes('NEVER_SEEN'), false);
});

test('Continuation cycle with empty end_turn and no edits fails with retryable codex_no_usable_result instead of cycle-0 preamble', async t => {
  for (const mode of ['ask', 'auto']) {
    const { env } = createScriptedHarness(t, {
      cycles: [
        [
          { type: 'message', text: 'Let me search the manuscript for citations...' },
          { type: 'execute', id: 'denied-0', command: "rg '\\cite{x}' main.tex" }
        ],
        []
      ]
    });

    const events = [];
    const res = await handleRequest({
      id: `empty-cont-${mode}`,
      method: 'codex.run',
      params: {
        projectId: 'proj-gate-1',
        mode,
        model: 'gemini-3.8-flash',
        reasoningEffort: 'low',
        providerSelection: { providerId: 'antigravity', providerRevision: 0 },
        task: 'Explain where \\cite{x} is used.',
        project: buildSnapshot()
      }
    }, env, event => events.push(event));

    assert.equal(res.ok, false, `mode ${mode} should fail when final cycle is empty with no changes`);
    assert.equal(res.error.code, 'codex_no_usable_result');
    assert.equal(FailureReasons.FAILURE_CODE_CATALOG[res.error.code]?.defaultRetryable, true);
    assert.doesNotMatch(res.error.message, /Let me search/);
    assert.equal(events.filter(e => e.type === 'antigravity.turn.continued').length, 1);
  }
});

test('Continuation cycle that edits a file without text succeeds with neutral summary and never leaks cycle-0 preamble, while single-cycle runs stay unchanged', async t => {
  const updatedTex = '\\documentclass{article}\n\\begin{document}\nHello \\cite{smith2026}.\n\\end{document}\n';

  for (const locale of ['en', 'zh']) {
    const { env } = createScriptedHarness(t, {
      cycles: [
        [
          { type: 'message', text: 'Let me search for \\cite{x} before editing...' },
          { type: 'execute', id: 'denied-0', command: "rg '\\cite{x}' main.tex" }
        ],
        [
          {
            type: 'edit',
            id: 'edit-1',
            path: 'main.tex',
            oldText: 'Hello \\cite{x}.',
            content: updatedTex
          }
        ]
      ]
    });

    const res = await handleRequest({
      id: `edit-empty-cont-${locale}`,
      method: 'codex.run',
      params: {
        projectId: 'proj-gate-1',
        mode: 'auto',
        locale,
        model: 'gemini-3.8-flash',
        reasoningEffort: 'low',
        providerSelection: { providerId: 'antigravity', providerRevision: 0 },
        task: 'Replace \\cite{x} with \\cite{smith2026} in main.tex.',
        project: buildSnapshot()
      }
    }, env);

    assert.equal(res.ok, true);
    assert.equal(res.result.syncChanges.length, 1);
    assert.equal(res.result.syncChanges[0].path, 'main.tex');
    assert.match(res.result.syncChanges[0].content, /smith2026/);
    assert.ok(res.result.assistantMessage.length > 0);
    assert.doesNotMatch(res.result.assistantMessage, /Let me search/);
    if (locale === 'zh') {
      assert.match(res.result.assistantMessage, /Antigravity.*未生成文字总结/);
    } else {
      assert.equal(res.result.assistantMessage, 'Antigravity changed files but did not write a summary.');
    }
  }

  // Control: single-cycle run without continuation behaves identically to before
  const { env: singleEnv } = createScriptedHarness(t, {
    cycles: [
      [
        { type: 'message', text: 'Direct single-cycle answer.' }
      ]
    ]
  });
  const singleRes = await handleRequest({
    id: 'single-cycle-control',
    method: 'codex.run',
    params: {
      projectId: 'proj-gate-1',
      mode: 'ask',
      model: 'gemini-3.8-flash',
      reasoningEffort: 'low',
      providerSelection: { providerId: 'antigravity', providerRevision: 0 },
      task: 'Summarize main.tex.',
      project: buildSnapshot()
    }
  }, singleEnv);
  assert.equal(singleRes.ok, true);
  assert.equal(singleRes.result.assistantMessage, 'Direct single-cycle answer.');
});
