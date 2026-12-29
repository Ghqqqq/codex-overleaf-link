'use strict';
// v2.8.5 fix-h, E14 (part): the subagent view and the quoted-excerpt error say
// session / 会话, not conversation / 对话.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const SubagentActivityModel = require('../extension/src/shared/subagentActivityModel');
const RunActivityModel = require('../extension/src/shared/runActivityModel');
const { createDom } = require('./_helpers/v285SessionDom');

function loadView() {
  let factory = null;
  const root = { CodexOverleafModuleRegistry: { define: (_name, _deps, value) => { factory = value; } } };
  const file = path.join(__dirname, '../extension/src/content/subagentActivityView.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { globalThis: root, window: root }, { filename: file });
  return factory(SubagentActivityModel, RunActivityModel);
}

// Every visible string and accessible name the view rendered.
function wording(node) {
  const own = [node._text, node.getAttribute?.('aria-label'), node.title].filter(Boolean);
  return own.concat(...node.children.map(wording));
}

function render(locale, { failRender = false } = {}) {
  const dom = createDom();
  const panel = new dom.FakeElement('aside');
  dom.root.append(panel);
  const log = new dom.FakeElement('div');
  log.setAttribute('data-log', '');
  const events = new dom.FakeElement('div');
  events.before = node => log.insertBefore(node, events);
  log.append(events);
  panel.append(log);
  const view = loadView().create({
    tx: (en, zh) => (locale === 'zh' ? zh : en), getPanel: () => panel, plain: value => String(value || ''), plainThought: value => value,
    make: (tag, className) => Object.assign(new dom.FakeElement(tag), { className }), icon: () => new dom.FakeElement('span'),
    formatElapsed: () => '1s', renderBlocks: () => { if (failRender) throw new Error('render failed'); }
  });
  const card = { id: 'card', events, run: { status: 'running', events: [],
    subagents: [{ key: 'k1', title: 'Reviewer', status: 'running', task: 'Check citations', events: [] }] } };
  view.update(card);
  log.querySelector('.run-subagent-row').click();
  return wording(panel);
}

test('the subagent view names the child a session in English and Chinese', () => {
  const en = render('en');
  assert.ok(en.includes('Subagent session'), JSON.stringify(en));
  assert.ok(en.includes('Continue the session in the main task.'));
  assert.ok(en.some(text => text.endsWith(', Open session')));
  const zh = render('zh');
  assert.ok(zh.includes('子代理会话'), JSON.stringify(zh));
  assert.ok(zh.includes('后续会话在主任务中继续。'));
  assert.ok(zh.some(text => text.endsWith('查看子会话')));
  const failedEn = render('en', { failRender: true });
  assert.ok(failedEn.includes('Unable to display this subagent session. Return to the main task and reopen it.'));
  const failedZh = render('zh', { failRender: true });
  assert.ok(failedZh.includes('暂时无法显示子代理会话，请返回主任务后重新打开。'));
  for (const text of [...en, ...zh, ...failedEn, ...failedZh]) {
    assert.doesNotMatch(text, /conversation|对话/i);
  }
});

test('the quoted-excerpt compatibility error says session', () => {
  const source = fs.readFileSync(path.join(__dirname, '../extension/src/content/contentRuntime.js'), 'utf8');
  const message = /code: 'codex_chat_quotes_unsupported',\s*message: '([^']+)'/.exec(source)?.[1] || '';
  assert.equal(message, 'This Native host does not support quoted session excerpts. Update Codex Overleaf Link and try again.');
});
