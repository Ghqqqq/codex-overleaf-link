'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { formatDoctorHuman } = require('../native-host/src/nativeDoctor');
const { version } = require('../package.json');

const nextSteps = body => formatDoctorHuman(body).split('\n').filter(line => line.startsWith('Next step: '));

test('doctor prints the repair command and reload step for a broken installation', () => {
  for (const status of ['missing_install', 'invalid_manifest', 'missing_bridge', 'native_stale', 'execution_failure']) {
    const steps = nextSteps({ status, ok: false });
    assert.ok(steps.some(line => line.includes(`npm exec --yes codex-overleaf-link@${version} -- install-managed`)), status);
  }
  assert.ok(nextSteps({ status: 'missing_install' }).some(line => line.includes('chrome://extensions')));
});

test('doctor points a missing Codex CLI to its install and sign-in', () => {
  const steps = nextSteps({ status: 'ok', ok: true, codex: { ok: false } });
  assert.equal(steps.length, 1);
  assert.match(steps[0], /codex login/);
});

test('a healthy doctor report has no next steps', () => {
  assert.deepEqual(nextSteps({ status: 'ok', ok: true, codex: { ok: true, path: '/bin/codex' }, ping: { ok: true } }), []);
  // Several detected Codex CLIs are reported above as a warning, not as a repair step.
  assert.deepEqual(nextSteps({ status: 'ok', ok: true, codex: { ok: true, multipleInstallations: true, candidates: [] }, ping: { ok: true } }), []);
});
