'use strict';

// v2.8.5 polish, terminology pass: panel copy says session/会话 and
// extension/扩展, titles use sentence case, and reports saved with the old
// wording still re-localize.
const assert = require('node:assert/strict');
const test = require('node:test');
const I18n = require('../extension/src/shared/i18n');
const AgentBrand = require('../extension/src/shared/agentBrand');
const Transcript = require('../extension/src/shared/agentTranscript');
const Completion = require('../extension/src/content/runCompletionMeta');

const OLD_TERMS = /conversation|对话|plugin|插件/i;
// Exact substrings that may contain an old term without naming the concept.
// 对话框 is a dialog box, not a conversation.
const ALLOWED = ['对话框'];

test('neither i18n table uses conversation, 对话, plugin or 插件 in its copy', () => {
  for (const locale of ['en', 'zh']) {
    const hits = Object.entries(I18n.MESSAGES[locale])
      .filter(([, value]) => typeof value === 'string')
      .filter(([, value]) => OLD_TERMS.test(ALLOWED.reduce((text, allowed) => text.split(allowed).join(''), value)))
      .map(([key, value]) => `${locale}.${key}: ${value}`);
    assert.deepEqual(hits, []);
  }
});

test('renamed copy says session/会话 and keeps sentence case', () => {
  const expected = {
    newSession: ['New session', '新建会话'],
    newSessionFallback: ['New session', '新会话'],
    forkRunDone: ['Forked session created.', '已创建分叉会话。'],
    compactCompleted: ['Session context compacted.', '会话上下文已压缩。'],
    recentProjects_sessions_action: ['All sessions', '全部会话'],
    technicalDetails: ['Technical details', null],
    diagnosticsNativeTitle: ['Check local connection', null],
    diagnosticsExportTitle: ['Export diagnostics', null],
    experimentalOtConfirmTitle: ['Enable OT mirror?', null],
    governanceRulesTitle: ['Governance rules', null],
    sensitiveConfirmTitle: ['Sensitive content found', null]
  };
  for (const [key, [en, zh]] of Object.entries(expected)) {
    assert.equal(I18n.t('en', key), en, key);
    if (zh) assert.equal(I18n.t('zh', key), zh, key);
  }
  // The diagnostics title names the local Codex CLI, which stays required
  // when Antigravity is the selected agent.
  assert.equal(AgentBrand.brandText('Codex unavailable', 'antigravity'), 'Codex unavailable');
});

const OLD_RELOAD = {
  en: 'The plugin reloaded while this run was still marked in progress. It has been marked interrupted to avoid showing a stale status — run the task again to continue.',
  zh: '插件重新加载时发现这轮任务还标记为处理中。为了避免继续显示过期状态，已把它标记为中断；可以重新运行任务。'
};

function reportRun(conclusion, key, extra = {}) {
  const event = { kind: 'report', status: 'completed', title: 'Task report', detail: conclusion,
    detailStructured: { conclusion, conclusionSource: { origin: 'product', key }, meta: [] }, ...extra };
  return { event, run: { id: 'r', status: 'completed', events: [event] } };
}

test('reports saved with the old conclusion wording still re-localize', () => {
  const compacted = reportRun('Conversation context compacted.', 'context_compacted');
  assert.equal(Completion.projectCompletionConclusion(compacted.event, compacted.run, 'zh'), '会话上下文已压缩。');
  assert.equal(Completion.projectCompletionConclusion(compacted.event, compacted.run, 'en'), 'Session context compacted.');

  for (const [from, to] of [['en', 'zh'], ['zh', 'en']]) {
    const saved = reportRun(OLD_RELOAD[from], 'reload_interrupted', { status: 'failed' });
    assert.equal(Completion.projectCompletionConclusion(saved.event, saved.run, to), I18n.t(to, 'restoredRunStoppedDetail'));
  }

  const reasoning = reportRun('这轮没有继续：当前 Codex 模型不支持插件请求的推理摘要参数。', 'error:reasoning_unsupported');
  assert.equal(Completion.projectCompletionConclusion(reasoning.event, reasoning.run, 'en'),
    'This run did not continue: the selected Codex model does not support the requested reasoning summary parameter.');

  // A model answer that only resembles the old text keeps its words.
  const lookalike = reportRun('Conversation context compacted!', 'context_compacted');
  assert.equal(Completion.projectCompletionConclusion(lookalike.event, lookalike.run, 'zh'), 'Conversation context compacted!');
});

test('the flat reload notice saved with the old wording still re-localizes', () => {
  for (const [from, to] of [['en', 'zh'], ['zh', 'en']]) {
    const event = { kind: 'report', status: 'failed', title: I18n.t(from, 'restoredRunStoppedTitle'), detail: OLD_RELOAD[from],
      failure: { code: 'native_request_failed', source: 'panel_reload' } };
    const run = { id: 'r', status: 'failed', events: [event] };
    assert.equal(Completion.projectCompletionConclusion(event, run, to, { flat: true, text: OLD_RELOAD[from] }),
      I18n.t(to, 'restoredRunStoppedDetail'));
  }
});

test('next steps saved with the old wording re-localize to the current copy', () => {
  const nextIn = (value, locale) => Completion.projectCompletionMeta([{ key: 'nextStep', label: 'Next', value }],
    { id: 'r', status: 'failed', events: [] }, { getLocale: () => locale, isTrackedChangeLifecycleRun: () => false })[0].value;
  const cases = [
    ['Retry the task. If the context limit is reached again, use /compact or start a new conversation with less context.',
      I18n.t('zh', 'failureReason_codex_context_limit_next'), 'zh'],
    ['Reload the extension and run again; the plugin will omit incompatible parameters based on model capability.',
      '请刷新扩展并重新运行；扩展会按模型能力自动去掉不兼容参数。', 'zh'],
    ['请刷新扩展并重新运行；插件会按模型能力自动去掉不兼容参数。',
      'Reload the extension and run again; it will omit incompatible parameters based on model capability.', 'en'],
    ["Open Technical Details to inspect the error. Codex's answer is preserved in the conversation.",
      '请打开技术详情查看错误。Codex 的回答仍保留在会话中。', 'zh'],
    ['Continue the conversation or run the next task.', '可以继续追问，或运行下一项任务。', 'zh'],
    ['可以继续追问，或运行下一项任务。', 'Continue the session or run the next task.', 'en'],
    ['可以继续追问，或切换到自动写入后让 Codex 修改文件。', 'Continue the session, or switch to Auto to let Codex edit files.', 'en'],
    ['可以继续追问，或调整 @context 后重新运行。', 'You can continue the session, or adjust @context and run again.', 'en']
  ];
  for (const [saved, expected, locale] of cases) assert.equal(nextIn(saved, locale), expected, saved);
  assert.match(I18n.t('en', 'failureReason_codex_context_limit_next'), /new session/);
});

test('the zh writeback reason translates with both the old 插件 and the new 扩展 wording', () => {
  for (const actor of ['插件', '扩展']) {
    const reason = `Codex 在本地生成了这些文件，但${actor}没有同步回 Overleaf：fig.png：非文本文件，暂不支持自动写回。`;
    const report = Transcript.buildHumanCompletionReport({ locale: 'en', unchangedReason: reason });
    const row = report.structured.meta.find(item => item.key === 'unchangedReason');
    assert.equal(row.value,
      'Codex generated these local files, but the extension did not sync them back to Overleaf:fig.png: Non-text file; automatic writeback is not supported yet.');
  }
});
