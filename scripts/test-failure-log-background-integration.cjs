const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const rootDir = path.join(__dirname, '..');
const backgroundSource = fs.readFileSync(path.join(rootDir, 'background.js'), 'utf8');

delete globalThis.MultiPageBackgroundLoggingStatus;
delete require.cache[require.resolve('../background/logging-status.js')];
require('../background/logging-status.js');
const loggingStatusApi = globalThis.MultiPageBackgroundLoggingStatus;

function createLoggingHarness(onLogEntry) {
  const state = { logs: [], nodeStatuses: {} };
  const observed = [];
  let observedStateLogCount = 0;
  const service = loggingStatusApi.createLoggingStatus({
    chrome: {
      runtime: {
        sendMessage: async () => ({}),
      },
    },
    DEFAULT_STATE: { nodeStatuses: {} },
    getStepIdByNodeIdForState: () => null,
    getState: async () => state,
    isRecoverableStep9AuthFailure: () => false,
    LOG_PREFIX: '',
    setState: async (patch) => Object.assign(state, patch),
    STOP_ERROR_MESSAGE: 'stopped',
    onLogEntry: async (entry) => {
      observed.push(entry);
      observedStateLogCount = state.logs.length;
      if (onLogEntry) {
        await onLogEntry(entry);
      }
    },
  });
  return {
    observed,
    getObservedStateLogCount: () => observedStateLogCount,
    service,
    state,
  };
}

test('logging status observes an error only after committing it to state', async () => {
  const harness = createLoggingHarness();

  await harness.service.addLog('失败：registration blocked', 'error', {
    nodeId: 'fetch-signup-code',
  });

  assert.equal(harness.state.logs.length, 1);
  assert.equal(harness.observed.length, 1);
  assert.equal(harness.observed[0].level, 'error');
  assert.equal(harness.observed[0].nodeId, 'fetch-signup-code');
  assert.equal(harness.getObservedStateLogCount(), 1);
});

test('logging status swallows diagnostic observer failures', async () => {
  const harness = createLoggingHarness(async () => {
    throw new Error('diagnostic recorder unavailable');
  });

  await assert.doesNotReject(() => harness.service.addLog('failure', 'error'));
  assert.equal(harness.state.logs.length, 1);
});

test('background imports and injects the automatic failure recorder', () => {
  assert.match(backgroundSource, /background\/failure-log-recorder\.js/);
  assert.match(
    backgroundSource,
    /const failureLogRecorder = self\.MultiPageBackgroundFailureLogRecorder\?\.createFailureLogRecorder\(\{[\s\S]*?chrome,[\s\S]*?getState,[\s\S]*?\}\);/
  );
  assert.match(
    backgroundSource,
    /onLogEntry:\s*\(entry\)\s*=>\s*failureLogRecorder\?\.recordLogEntry\(entry\)/
  );
});

test('Cloudflare handler records the raw failure before requestStop replaces its context', () => {
  const start = backgroundSource.indexOf('async function handleCloudflareSecurityBlocked');
  const end = backgroundSource.indexOf('async function handleBrowserSwitchRequired');
  assert.ok(start >= 0 && end > start, 'Cloudflare handler must exist');
  const handlerSource = backgroundSource.slice(start, end);
  const recordIndex = handlerSource.indexOf('recordFailure');
  const stopIndex = handlerSource.indexOf('requestStop');

  assert.ok(recordIndex >= 0, 'Cloudflare handler must record the raw failure');
  assert.ok(stopIndex >= 0, 'Cloudflare handler must retain requestStop');
  assert.ok(recordIndex < stopIndex, 'raw failure capture must happen before requestStop');
  assert.match(handlerSource, /kind:\s*'cloudflare'/);
  assert.match(handlerSource, /error,/);
});
