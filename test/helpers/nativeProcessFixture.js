'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const vm = require('node:vm');

function loadNative(name, stubs, runtime = process) {
  const filename = path.join(__dirname, '../../native-host/src', `${name}.js`);
  const nativeRequire = createRequire(filename);
  const context = {
    module: { exports: {} }, process: runtime, Buffer, setTimeout, clearTimeout, AbortController,
    require: dependency => stubs[dependency] || nativeRequire(dependency)
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

function fakeProcess({ stop = async () => {}, close = async () => {} } = {}) {
  const launches = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  });
  const stubs = {
    'node:child_process': { spawn(file, args, options) { launches.push({ file, args, options }); return child; } },
    './codexHome': { buildCodexHomeEnv: env => env },
    './codexSessionTiming': { ...require('../../native-host/src/codexSessionTiming'), stopCodexAppServer: stop },
    './codexProviderLaunch': {
      ...require('../../native-host/src/codexProviderLaunch'),
      prepareProviderLaunch: async launch => ({ launch, close })
    },
    './debugLog': { logDebug() {}, truncateText: value => value }
  };
  return { child, launches, load: name => loadNative(name, stubs) };
}

module.exports = { loadNative, fakeProcess };
