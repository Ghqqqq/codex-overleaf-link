'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { mock, test } = require('node:test');

const spawn = mock.method(require('node:child_process'), 'spawn', (command, args, options) => options.env.fakePeer);
const { MAX_ACP_FRAME_CHARS } = require('../native-host/src/antigravityAcpClient');
spawn.mock.restore();
const { handleRequest } = require('../native-host/src/taskRunnerRuntime');
const AgentTranscript = require('../extension/src/shared/agentTranscript');
const FailureReasons = require('../extension/src/shared/failureReasons');
const I18n = require('../extension/src/shared/i18n');

function runWithPeer(context, {
  stall, switchModel, attachments, image = true, threadId, promptError,
  paddedChoices, initialModel, modelMetadata, finishOnCancel, finalConfig, onNewSession,
  model = 'gemini-4-neon', requestedModel = model, idleTimeoutMs = stall ? '100' : ''
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-turn-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionId = 'test-session';
  const peer = new EventEmitter();
  peer.stdout = new PassThrough();
  peer.stderr = new PassThrough();
  const send = (...frames) => peer.stdout.write(frames.map(frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n').join(''));
  const update = (value, target = sessionId) => ({ method: 'session/update', params: { sessionId: target, update: value } });
  const choice = value => ({ value: paddedChoices ? ` ${value} ` : value });
  const configOptions = currentValue => [
    { id: 'mode', currentValue: 'default', options: [choice('default')] },
    { id: 'model', currentValue, options: [choice(model), choice('gemini-4-carbon')] },
    { id: 'thought_level', currentValue: 'high', options: [choice('high'), choice('low')] }
  ];
  const state = { methods: [], configIds: [], selections: [], bound: false, completed: false };
  let delayedUpdate;
  let promptId;
  let promptReady;
  const prompted = new Promise(resolve => { promptReady = resolve; });
  const finish = () => send(
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } }),
    { id: promptId, result: { stopReason: 'end_turn' } }
  );
  peer.stdin = Object.assign(new EventEmitter(), {
    writable: true, writableLength: 0,
    write(frame) {
      const { method, id, params } = JSON.parse(frame);
      state.methods.push(method);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image } } } });
      } else if (method === 'session/new' && onNewSession) {
        onNewSession({ send, update, id, sessionId });
      } else if (method === 'session/new' || method === 'session/resume') {
        send({ id, result: { sessionId, configOptions: configOptions(initialModel || model) } });
      } else if (method === 'session/set_config_option') {
        state.configIds.push(params.configId);
        state.selections.push(params.value);
        const result = modelMetadata
          ? { models: { currentModelId: modelMetadata } }
          : { configOptions: configOptions(paddedChoices ? ` ${model}-low ` : model) };
        const response = { id, result: params.configId === 'thought_level' && finalConfig ? finalConfig : result };
        if (switchModel && params.configId === 'thought_level') {
          const reroute = update({ sessionUpdate: 'config_option_update', configOptions: configOptions('gemini-4-carbon') });
          if (switchModel === 'delayed') {
            send(response);
            delayedUpdate = setTimeout(() => send(reroute), 5);
          } else {
            send(response, reroute);
          }
        } else {
          send(response);
        }
      } else if (method === 'session/prompt') {
        promptId = id;
        state.bytes = Buffer.byteLength(frame);
        state.images = params.prompt.filter(block => block.type === 'image').map(block => block.data.length);
        promptReady();
        if (promptError) send({ id, error: promptError });
        else if (!stall) finish();
      } else if (method === 'session/cancel') {
        if (finishOnCancel) finish();
        else send({ id: promptId, result: { stopReason: 'cancelled' } });
      }
    },
    end() {
      clearTimeout(delayedUpdate);
      peer.exitCode = 0;
      peer.emit('close', 0);
    }
  });
  const projectId = 'acp-turn';
  const result = handleRequest({
    method: 'codex.run', id: 'acp-run',
    params: {
      projectId, mode: 'ask', task: 'Inspect "图".\n', model: requestedModel, reasoningEffort: 'low', attachments, threadId,
      providerSelection: { providerId: 'antigravity', providerRevision: 0 },
      project: {
        id: projectId, projectId, activePath: 'main.tex',
        capabilities: { fullProjectSnapshot: true, pathIdentityComplete: true, contentComplete: true, method: 'overleaf-zip' },
        files: [{ path: 'main.tex', kind: 'text', content: 'Hello' }]
      }
    }
  }, {
    HOME: root, PATH: root, CODEX_OVERLEAF_MIRROR_ROOT: path.join(root, 'mirrors'),
    CODEX_OVERLEAF_PROVIDER_STORE_DIR: path.join(root, 'providers'),
    CODEX_OVERLEAF_ANTIGRAVITY_BIN: process.execPath, fakePeer: peer,
    CODEX_OVERLEAF_CODEX_IDLE_TIMEOUT_MS: idleTimeoutMs
  }, event => {
    if (event.type === 'codex.turn.bound') state.bound = true;
    if (event.detail?.method === 'turn/completed' && event.status === 'completed') state.completed = true;
  });
  return { result, state, peer, send, update, prompted, finish };
}

test('Antigravity idle timeout ignores stderr, blank frames and unrelated ACP traffic but honors session updates', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { result, state, peer, send, update, prompted, finish } = runWithPeer(context, { stall: true });
  await prompted;
  context.mock.timers.tick(80);
  const progress = { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking' } };
  send(update(progress));
  for (let tick = 0; tick < 9; tick++) {
    context.mock.timers.tick(10);
    peer.stderr.write('diagnostic\n');
    peer.stdout.write(' \r\n');
    send(update(progress, 'other-session'), { id: 999, result: {} });
  }
  assert.equal(state.methods.includes('session/cancel'), false);
  context.mock.timers.tick(11);
  if (!state.methods.includes('session/cancel')) finish();
  const response = await result;
  assert.equal(state.methods.includes('session/cancel'), true);
  assert.match(response.error.message, /idle watchdog/i);
  assert.equal(response.error.code, 'codex_timeout');
  assert.equal(AgentTranscript.translateRawError(response.error.message, {
    code: response.error.code, providerId: 'antigravity'
  }).failureCode, 'codex_timeout');
  assert.equal((await runWithPeer(context).result).ok, true);
});

test('Antigravity counts active-session image and session-info updates even when not rendered', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { result, state, send, update, prompted, finish } = runWithPeer(context, { stall: true });
  await prompted;
  context.mock.timers.tick(80);
  send(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: 'AAAA' } }));
  context.mock.timers.tick(80);
  send(update({ sessionUpdate: 'session_info_update', title: 'Working' }));
  context.mock.timers.tick(80);
  finish();
  assert.equal((await result).ok, true);
  assert.equal(state.methods.includes('session/cancel'), false);
});

test('Antigravity does not charge the host configuration settle against a short idle timeout', async context => {
  const fast = runWithPeer(context, { idleTimeoutMs: '15' });
  assert.equal((await fast.result).ok, true);
  const rerouted = runWithPeer(context, { idleTimeoutMs: '15', switchModel: 'delayed' });
  assert.equal((await rerouted.result).error?.code, 'provider_model_not_found');
  assert.equal(rerouted.state.bound, false);
});

test('Antigravity checks the encoded image prompt before session setup and sends a just-under-limit frame', async context => {
  const images = bytes => ['first.png', 'second.png'].map(name => ({
    name, mimeType: 'image/png', contentBase64: Buffer.alloc(bytes).toString('base64')
  }));
  const attachments = images(7 * 1024 * 1024);
  const oversized = runWithPeer(context, { attachments });
  const { error } = await oversized.result;
  assert.equal(error.code, 'antigravity_prompt_too_large');
  assert.match(error.message, /image/i);
  assert.deepEqual(oversized.state.methods, ['initialize']);
  assert.equal(oversized.state.bound, false);
  const failure = FailureReasons.normalizeFailureReason(error);
  assert.equal(failure.code, error.code);
  for (const locale of ['en', 'zh']) {
    const translated = AgentTranscript.translateRawError(error.message, { code: error.code, locale });
    const display = FailureReasons.formatFailureReasonForDisplay(failure, locale, key => I18n.t(locale, key));
    assert.equal(translated.failureCode, error.code);
    assert.match(translated.nextStep, locale === 'zh' ? /图片/ : /image/i);
    assert.match(display.nextAction, locale === 'zh' ? /图片/ : /image/i);
    assert.ok(I18n.MESSAGES[locale][`runOutcomeCause_${error.code}`]);
  }
  const textOnly = runWithPeer(context, { attachments, image: false });
  assert.equal((await textOnly.result).ok, true);
  assert.deepEqual(textOnly.state.images, []);

  const probe = runWithPeer(context, { attachments: images(1_000_002) });
  assert.equal((await probe.result).ok, true);
  const overhead = probe.state.bytes - probe.state.images[0] - probe.state.images[1];
  const perImage = Math.floor((MAX_ACP_FRAME_CHARS - overhead - 1) / 8) * 3;
  const near = runWithPeer(context, { attachments: images(perImage) });
  assert.equal((await near.result).ok, true);
  assert.equal(near.state.images.length, 2);
  assert.ok(near.state.bytes < MAX_ACP_FRAME_CHARS && near.state.bytes >= MAX_ACP_FRAME_CHARS - 8);
  const over = runWithPeer(context, { attachments: images(perImage + 6), threadId: 'agy:test-session' });
  assert.equal((await over.result).error.code, error.code);
  assert.deepEqual(over.state.methods, ['initialize']);
});

test('Antigravity uses only the matching early configuration before applying session/new metadata', async context => {
  const options = (id, currentValue = 'default') => [{
    id, category: 'mode', currentValue, options: [{ value: 'default' }, { value: 'auto' }]
  }];
  for (const newerOptions of [false, true]) {
    const { result, state } = runWithPeer(context, {
      modelMetadata: 'gemini-4-neon-low',
      onNewSession({ send, update, id, sessionId }) {
        send(update({ sessionUpdate: 'config_option_update', configOptions: options('permission_mode', 'auto') }));
        send(update({ sessionUpdate: 'current_mode_update', currentModeId: 'default' }),
          update({ sessionUpdate: 'config_option_update', configOptions: options('other_mode') }, 'other-session'),
          { id, result: newerOptions ? { sessionId, configOptions: options('new_mode') } : { sessionId } });
      }
    });
    const response = await result;
    assert.equal(state.configIds[0], newerOptions ? 'new_mode' : 'permission_mode');
    assert.equal(response.ok, true);
  }
});

test('Antigravity ignores pending configuration chatter for the session/new idle deadline', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let creating;
  const started = new Promise(resolve => { creating = resolve; });
  const { result, send, update, state } = runWithPeer(context, { onNewSession: creating, idleTimeoutMs: '100' });
  await started;
  context.mock.timers.tick(80);
  send(update({ sessionUpdate: 'config_option_update', configOptions: [] }),
    update({ sessionUpdate: 'current_mode_update', currentModeId: 'default' }));
  context.mock.timers.tick(21);
  assert.equal((await result).error?.code, 'codex_timeout');
  assert.deepEqual(state.methods, ['initialize', 'session/new']);
});

test('Antigravity verifies the model update following the last set_config_option response in one chunk', async context => {
  const { state, result } = runWithPeer(context, { switchModel: true });
  const response = await result;
  assert.equal(response.error?.code, 'provider_model_not_found');
  assert.match(response.error.message, /gemini-4-carbon/);
  assert.equal(state.bound, false);
  assert.equal(state.methods.includes('session/prompt'), false);
});

test('Antigravity checks a separate stdout chunk after the last configuration response before binding', async context => {
  const { state, result } = runWithPeer(context, { switchModel: 'delayed', threadId: 'agy:test-session' });
  assert.equal((await result).error?.code, 'provider_model_not_found');
  assert.equal(state.bound, false);
  assert.equal(state.methods.includes('session/prompt'), false);
});

test('Antigravity uses newer model-only metadata instead of stale session options', async context => {
  const mismatch = runWithPeer(context, { modelMetadata: 'gemini-4-carbon-low' });
  assert.equal((await mismatch.result).error?.code, 'provider_model_not_found');
  assert.equal(mismatch.state.bound, false);
  const confirmed = runWithPeer(context, { initialModel: 'gemini-4-carbon', modelMetadata: 'gemini-4-neon-low' });
  assert.equal((await confirmed.result).ok, true);
});

test('Antigravity replaces confirmations on full configuration snapshots and honors same-response metadata', async context => {
  const mode = { id: 'mode', currentValue: 'default' };
  const model = { id: 'model', currentValue: 'gemini-4-neon' };
  for (const [configOptions, code] of [
    [[model], 'antigravity_mode_unavailable'], [[mode], 'provider_model_not_configured'], [[], 'antigravity_mode_unavailable']
  ]) {
    const { result, state } = runWithPeer(context, { finalConfig: { configOptions } });
    assert.equal((await result).error?.code, code);
    assert.equal(state.bound, false);
    assert.equal(state.methods.includes('session/prompt'), false);
  }
  const confirmed = runWithPeer(context, {
    finalConfig: { configOptions: [], modes: { currentModeId: 'default' }, models: { currentModelId: 'gemini-4-neon-low' } }
  });
  assert.equal((await confirmed.result).ok, true);
});

test('Antigravity falls back from blank option confirmations only to same-response metadata', async context => {
  const configOptions = [{ id: 'mode', currentValue: 'default' }, { id: 'model', currentValue: '  ' }];
  const unconfirmed = runWithPeer(context, { finalConfig: { configOptions } });
  assert.equal((await unconfirmed.result).error?.code, 'provider_model_not_configured');
  assert.equal(unconfirmed.state.bound, false);
  const confirmed = runWithPeer(context, {
    finalConfig: { configOptions, models: { currentModelId: ' gemini-4-neon-low ' } }
  });
  const response = await confirmed.result;
  assert.equal(response.error?.code, undefined);
  assert.equal(response.ok, true);
  const blankMode = runWithPeer(context, {
    finalConfig: {
      configOptions: [{ id: 'mode', currentValue: '' }, { id: 'model', currentValue: 'gemini-4-neon' }],
      modes: { currentModeId: 'default' }
    }
  });
  assert.equal((await blankMode.result).ok, true);
});

test('Antigravity accepts exact suffixed catalog IDs for explicit and default selections but rejects a different base', async context => {
  const model = 'gemini-4-neon-low';
  for (const requestedModel of [model, '']) {
    const { result, state } = runWithPeer(context, { model, requestedModel });
    assert.equal((await result).ok, true);
    assert.equal(state.selections[1], model);
  }
  const base = runWithPeer(context, { model, modelMetadata: 'gemini-4-neon' });
  assert.equal((await base.result).ok, true);
  const different = runWithPeer(context, { model, modelMetadata: 'gemini-4-carbon-low' });
  assert.equal((await different.result).error?.code, 'provider_model_not_found');
  assert.equal(different.state.bound, false);
});

test('Antigravity trims choices and accepts effort-suffixed model confirmations', async context => {
  const { state, result } = runWithPeer(context, { paddedChoices: true });
  assert.equal((await result).ok, true);
  assert.deepEqual(state.selections, ['default', 'gemini-4-neon', 'low']);
});

test('Antigravity cancels a mid-turn model or mode change even if the peer returns success', async context => {
  const modelUpdate = currentValue => ({
    sessionUpdate: 'config_option_update',
    configOptions: [{ id: 'mode', currentValue: 'default' }, { id: 'model', currentValue }]
  });
  for (const [reroute, code] of [
    [modelUpdate('gemini-4-carbon-low'), 'provider_model_not_found'],
    [{ sessionUpdate: 'current_mode_update', currentModeId: 'auto' }, 'antigravity_mode_unavailable'],
    [{ sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', currentValue: 'auto' }] }, 'antigravity_mode_unavailable'],
    [{ sessionUpdate: 'config_option_update', configOptions: [] }, 'antigravity_mode_unavailable'],
    [{ sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', currentValue: 'default' }] }, 'provider_model_not_found']
  ]) {
    const { state, result, send, update, prompted, finish } = runWithPeer(context, { stall: true, finishOnCancel: true });
    await prompted;
    send(update(reroute, 'other-session'), update(modelUpdate('gemini-4-neon-low')));
    assert.equal(state.methods.includes('session/cancel'), false);
    send(update(reroute));
    if (!state.methods.includes('session/cancel')) finish();
    const response = await result;
    assert.equal(response.error?.code, code);
    assert.equal(response.result, undefined);
    assert.equal(state.completed, false);
    assert.equal(state.methods.at(-1), 'session/cancel');
  }
});

test('Antigravity maps agent-side prompt size errors without changing quota or context failures', async context => {
  for (const error of [
    { code: 413 }, { data: { httpStatus: 413 } }, { message: 'HTTP 413' },
    { message: 'Payload too large' }, { data: { message: 'Request entity too large' } },
    { message: 'Prompt is too long' }
  ]) {
    const promptError = { code: -32000, message: 'Request failed', ...error };
    const response = await runWithPeer(context, { promptError }).result;
    assert.equal(response.error?.code, 'antigravity_prompt_too_large');
    assert.match(response.error.message, /image/i);
  }
  for (const [message, code] of [
    ['Quota exceeded', 'antigravity_rate_limited'],
    ['Prompt is too long: context window exceeded', 'codex_context_limit']
  ]) {
    const response = await runWithPeer(context, { promptError: { code: -32000, message } }).result;
    assert.equal(response.error?.code, code);
  }
});

test('Antigravity prefers rate-limit and auth evidence over prompt size wording', async context => {
  for (const [data, message, code] of [
    [{ status: 429 }, 'Request too large for tokens per minute; rate limit exceeded', 'antigravity_rate_limited'],
    [{ httpStatus: 429 }, 'Payload too large', 'antigravity_rate_limited'],
    [{ authRequired: true }, 'Request entity too large', 'antigravity_auth_required'],
    [{ statusCode: 401 }, 'Prompt is too long', 'antigravity_auth_required']
  ]) {
    const { result } = runWithPeer(context, { promptError: { code: -32000, message, data } });
    assert.equal((await result).error?.code, code);
  }
});

test('Antigravity prioritizes auth and rate evidence over conflicting HTTP 413 and size wording', async context => {
  for (const [promptError, expected] of [
    [{ code: 413, message: 'Payload too large', data: { authRequired: true } }, 'antigravity_auth_required'],
    [{ code: -32000, message: 'Request failed', data: { httpStatus: 413, status: 429 } }, 'antigravity_rate_limited'],
    [{ code: -32000, message: 'HTTP 429: Payload too large' }, 'antigravity_rate_limited'],
    [{ code: -32000, message: 'HTTP 401: Prompt is too long' }, 'antigravity_auth_required']
  ]) {
    await context.test(promptError.message, async subtest => {
      const response = await runWithPeer(subtest, { promptError }).result;
      assert.equal(response.error?.code, expected);
    });
  }
});

test('Antigravity does not infer prompt size from child stderr or unattributed RPC errors', async context => {
  for (const childExit of [true, false]) {
    const { result, peer, prompted, send } = runWithPeer(context, { stall: true });
    await prompted;
    if (childExit) {
      peer.stderr.write('Earlier tool upload failed: HTTP 413 Payload Too Large\n');
      peer.exitCode = 1;
      peer.emit('close', 1);
    } else {
      send({ id: null, error: { code: 413, message: 'Payload too large' } });
    }
    assert.equal((await result).error?.code, 'codex_run_failed');
  }
});
