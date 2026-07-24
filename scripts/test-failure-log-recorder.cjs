const assert = require('node:assert/strict');
const test = require('node:test');

const recorderApi = require('../background/failure-log-recorder.js');

function createChromeHarness(options = {}) {
  const stored = { ...(options.stored || {}) };
  const downloadCalls = [];
  let setCalls = 0;
  const chrome = {
    storage: {
      local: {
        async get(keys) {
          const keyList = Array.isArray(keys) ? keys : Object.keys(keys || {});
          return Object.fromEntries(keyList.map((key) => [key, stored[key]]));
        },
        async set(payload) {
          setCalls += 1;
          if (setCalls <= Number(options.failSetCalls || 0)) {
            throw new Error('QUOTA_BYTES quota exceeded');
          }
          Object.assign(stored, payload);
        },
      },
    },
    downloads: {
      async download(payload) {
        downloadCalls.push(payload);
        if (options.downloadError) {
          throw options.downloadError;
        }
        return downloadCalls.length;
      },
    },
  };
  return {
    chrome,
    downloadCalls,
    getSetCalls: () => setCalls,
    stored,
  };
}

function createLogs(count) {
  return Array.from({ length: count }, (_, index) => ({
    message: index === count - 1
      ? '邮箱验证码: 123456; request failed'
      : `diagnostic line ${index + 1}`,
    level: index === count - 1 ? 'error' : 'info',
    timestamp: 1700000000000 + index,
    step: 4,
    stepKey: 'fetch-signup-code',
    nodeId: 'fetch-signup-code',
  }));
}

test('diagnostic sanitizer removes credentials but preserves failure context', () => {
  const circular = { label: 'kept' };
  circular.self = circular;
  const sanitized = recorderApi.sanitizeDiagnosticValue({
    password: 'secret-password',
    accessToken: 'eyJhbGciOiJIUzI1NiJ9.payload.signature',
    cookie: 'session=private',
    authorization: 'Bearer private-token',
    message: 'Cloudflare max_check_attempts; 验证码: 123456; email=user@example.test',
    nested: circular,
  });

  assert.equal(sanitized.password, '[REDACTED]');
  assert.equal(sanitized.accessToken, '[REDACTED]');
  assert.equal(sanitized.cookie, '[REDACTED]');
  assert.equal(sanitized.authorization, '[REDACTED]');
  assert.match(sanitized.message, /Cloudflare max_check_attempts/);
  assert.match(sanitized.message, /email=user@example\.test/);
  assert.equal(sanitized.nested.self, '[Circular]');
  assert.doesNotMatch(
    JSON.stringify(sanitized),
    /secret-password|123456|eyJhbGci|private-token|session=private/
  );
});

test('free-form sanitizer removes credential assignments and bearer tokens', () => {
  const sanitized = recorderApi.sanitizeDiagnosticValue(
    'password=hunter2 token: abc.def.ghi Authorization: Bearer bearer-secret OTP 654321 reason=blocked'
  );

  assert.match(sanitized, /reason=blocked/);
  assert.doesNotMatch(sanitized, /hunter2|abc\.def\.ghi|bearer-secret|654321/);
});

test('failure filename uses the diagnostic folder and local timestamp', () => {
  const fileName = recorderApi.buildFailureLogFileName(
    'CloudFlare / blocked',
    new Date(2026, 6, 24, 15, 44, 35, 123)
  );

  assert.equal(fileName, 'CDK-REDEEM-ONLY-logs/2026-07-24_15-44-35-123-cloudflare-blocked.json');
});

test('recordFailure stores a bounded sanitized snapshot, downloads it, and suppresses an immediate duplicate', async () => {
  const harness = createChromeHarness();
  let now = 1700000100000;
  const state = {
    logs: createLogs(205),
    currentNodeId: 'fetch-signup-code',
    nodeStatuses: { 'fetch-signup-code': 'running' },
    autoRunning: true,
    autoRunPhase: 'running',
    autoRunCurrentRun: 2,
    autoRunTotalRuns: 5,
    autoRunAttemptRun: 1,
    autoRunSessionId: 77,
    stopRequested: false,
    password: 'must-never-be-copied',
  };
  const recorder = recorderApi.createFailureLogRecorder({
    chrome: harness.chrome,
    getState: async () => state,
    now: () => now,
  });

  const result = await recorder.recordFailure({
    kind: 'cloudflare',
    error: new Error('CF_SECURITY_BLOCKED::blocked'),
  });
  now += 1000;
  const duplicate = await recorder.recordFailure({
    kind: 'cloudflare',
    error: new Error('CF_SECURITY_BLOCKED::blocked'),
  });

  assert.equal(result.saved, true);
  assert.equal(result.downloaded, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(harness.downloadCalls.length, 1);
  assert.equal(harness.stored.failureLogSnapshots.length, 1);

  const snapshot = harness.stored.failureLogSnapshots[0];
  assert.equal(snapshot.logs.length, 200);
  assert.equal(snapshot.originalLogCount, 205);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.trigger.message, 'CF_SECURITY_BLOCKED::blocked');
  assert.equal(snapshot.runtime.currentNodeId, 'fetch-signup-code');
  assert.equal(snapshot.runtime.autoRunSessionId, 77);
  assert.equal(Object.hasOwn(snapshot.runtime, 'password'), false);
  assert.doesNotMatch(JSON.stringify(snapshot), /123456|must-never-be-copied/);

  const download = harness.downloadCalls[0];
  assert.equal(download.saveAs, false);
  assert.equal(download.conflictAction, 'uniquify');
  assert.match(download.filename, /^CDK-REDEEM-ONLY-logs\/.+-cloudflare\.json$/);
  assert.match(download.url, /^data:application\/json;charset=utf-8,/);
});

test('recordLogEntry captures only error entries after the triggering log is present in state', async () => {
  const harness = createChromeHarness();
  const state = { logs: [] };
  const recorder = recorderApi.createFailureLogRecorder({
    chrome: harness.chrome,
    getState: async () => state,
    now: () => 1700000200000,
  });

  const infoResult = await recorder.recordLogEntry({
    message: 'ordinary progress',
    level: 'info',
    timestamp: 1700000199000,
  });
  state.logs.push({
    message: '失败：registration failed',
    level: 'error',
    timestamp: 1700000200000,
    nodeId: 'signup-openai',
  });
  const errorResult = await recorder.recordLogEntry(state.logs[0]);

  assert.equal(infoResult.captured, false);
  assert.equal(errorResult.saved, true);
  assert.equal(harness.downloadCalls.length, 1);
  assert.equal(harness.stored.failureLogSnapshots[0].logs.at(-1).message, '失败：registration failed');
});

test('storage retry compacts history and download failure does not discard the local snapshot', async () => {
  const previous = Array.from({ length: 20 }, (_, index) => ({
    id: `old-${index}`,
    savedAt: 1600000000000 + index,
    logs: createLogs(100),
  }));
  const harness = createChromeHarness({
    stored: { failureLogSnapshots: previous },
    failSetCalls: 1,
    downloadError: new Error('download service unavailable'),
  });
  const recorder = recorderApi.createFailureLogRecorder({
    chrome: harness.chrome,
    getState: async () => ({ logs: createLogs(3) }),
    now: () => 1700000300000,
  });

  const result = await recorder.recordFailure({
    kind: 'error',
    error: new Error('registration failed'),
  });

  assert.equal(result.saved, true);
  assert.equal(result.downloaded, false);
  assert.equal(harness.getSetCalls(), 2);
  assert.equal(harness.stored.failureLogSnapshots.length, 10);
  assert.ok(harness.stored.failureLogSnapshots.every((snapshot) => snapshot.logs.length <= 60));
  assert.equal(harness.stored.failureLogSnapshots.at(-1).trigger.message, 'registration failed');
});

test('stored failure history retains only the newest twenty distinct reports', async () => {
  const harness = createChromeHarness();
  let now = 1700000400000;
  const recorder = recorderApi.createFailureLogRecorder({
    chrome: harness.chrome,
    getState: async () => ({ logs: [] }),
    now: () => now,
  });

  for (let index = 0; index < 22; index += 1) {
    await recorder.recordFailure({
      kind: 'error',
      error: new Error(`distinct failure ${index}`),
    });
    now += 6000;
  }

  const snapshots = harness.stored.failureLogSnapshots;
  assert.equal(snapshots.length, 20);
  assert.equal(snapshots[0].trigger.message, 'distinct failure 2');
  assert.equal(snapshots.at(-1).trigger.message, 'distinct failure 21');
});
