'use strict';

// v2.8.5 fix-k, item 9: a Next step saved before v2.8.5 with "conversation"
// renders with the current session wording when the panel stays in English,
// not only when it re-localizes to Chinese. Antigravity runs keep their brand.
const assert = require('node:assert/strict');
const test = require('node:test');
const Completion = require('../extension/src/content/runCompletionMeta');

const nextIn = (value, locale, run = { id: 'r', status: 'completed', events: [] }) =>
  Completion.projectCompletionMeta([{ key: 'nextStep', label: 'Next', value }], run,
    { getLocale: () => locale, isTrackedChangeLifecycleRun: () => false })[0].value;

const LEGACY = [
  ['You can continue the conversation, or adjust @context and run again.',
    'You can continue the session, or adjust @context and run again.', '可以继续追问，或调整 @context 后重新运行。'],
  ['Continue the conversation, or switch to Auto to let Codex edit files.',
    'Continue the session, or switch to Auto to let Codex edit files.', '可以继续追问，或切换到自动写入后让 Codex 修改文件。'],
  ['Continue the conversation or run the next task.',
    'Continue the session or run the next task.', '可以继续追问，或运行下一项任务。']
];

test('Next steps saved with "conversation" render the current English wording in English', () => {
  for (const [saved, english, chinese] of LEGACY) {
    assert.equal(nextIn(saved, 'en'), english, saved);
    assert.doesNotMatch(nextIn(saved, 'en'), /conversation/i);
    // The current text and both languages still map as before.
    assert.equal(nextIn(english, 'en'), english);
    assert.equal(nextIn(saved, 'zh'), chinese);
    assert.equal(nextIn(chinese, 'en'), english);
  }
});

test('an Antigravity run\'s saved "conversation" Next step keeps its brand in English', () => {
  const agyRun = { id: 'a', status: 'completed', events: [], codexThreadId: 'agy:thread-1' };
  const saved = 'Continue the conversation, or switch to Auto to let Antigravity edit files.';
  assert.equal(nextIn(saved, 'en', agyRun), 'Continue the session, or switch to Auto to let Antigravity edit files.');
  assert.equal(nextIn(LEGACY[1][0], 'en', agyRun), 'Continue the session, or switch to Auto to let Antigravity edit files.');
});
