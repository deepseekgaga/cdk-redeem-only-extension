const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const rootDir = path.join(__dirname, '..');
const backgroundSource = fs.readFileSync(path.join(rootDir, 'background.js'), 'utf8');
const messageRouterSource = fs.readFileSync(path.join(rootDir, 'background', 'message-router.js'), 'utf8');
const dispatcherApi = require('../background/router/message-dispatcher.js');
const broadcasterApi = require('../background/verification/manual-email-status-broadcaster.js');

function createDispatcherHarness(options = {}) {
  const state = {
    manualEmailVerification: {
      active: true,
      step: 4,
      tabId: 77,
      reason: 'manual',
      startedAt: 1700000000000,
    },
    ...options.state,
  };
  const completeCalls = [];
  const coordinator = {
    getManualEmailVerificationStatus: () => ({ ...state.manualEmailVerification }),
    completeManualEmailVerification: async (payload) => {
      completeCalls.push(payload);
      return Boolean(options.acceptCompletion);
    },
  };
  const dispatcher = dispatcherApi.createRouterMessageDispatcher({
    getState: async () => state,
    normalizeNodeProtocolMessage: async (message) => message,
    routeHandlers: {},
    registerTab: async () => {},
    flushCommand: () => {},
    addLog: async () => {},
    getSourceLabel: (source) => source,
    manualEmailVerificationCoordinator: coordinator,
    deps: {},
  });
  return { dispatcher, completeCalls, coordinator, state };
}

test('background wires one global coordinator before signup executor registry and injects its wait wrapper', () => {
  const coordinatorIndex = backgroundSource.indexOf('const manualEmailVerificationCoordinator = self.createManualEmailVerificationCoordinator');
  const registryIndex = backgroundSource.indexOf('const signupExecutorRegistry = self.MultiPageBackgroundSignupExecutorRegistry.createSignupExecutorRegistry');
  assert.ok(coordinatorIndex >= 0, 'background should instantiate the coordinator');
  assert.ok(registryIndex > coordinatorIndex, 'coordinator should be created before signup executor registry');
  assert.match(backgroundSource, /manualEmailVerificationCoordinator:\s*manualEmailVerificationCoordinator/);
  assert.match(backgroundSource, /waitForManualEmailVerification:\s*\(\.\.\.args\)\s*=>\s*waitForManualEmailVerification\(\.\.\.args\)/);
});

test('wait wrapper persists manual status, parks active auto-run as waiting_email, and restores running for a live waiter only', () => {
  assert.match(backgroundSource, /async function waitForManualEmailVerification\(options = \{\}\)/);
  assert.match(backgroundSource, /manualEmailVerificationCoordinator\.waitForManualEmailVerification\(options\)/);
  assert.match(backgroundSource, /broadcastAutoRunStatus\('waiting_email'/);
  assert.match(backgroundSource, /broadcastAutoRunStatus\('running'/);
  assert.match(backgroundSource, /Boolean\(autoRunActive \|\| waitState\?\.autoRunning\)/);
  assert.match(backgroundSource, /\[\s*'running',\s*'waiting_step',\s*'retrying'\s*\]\.includes\(String\(waitState\?\.autoRunPhase/);
});

test('no-live-waiter resume resets the unfinished manual node from running to pending before resumeAutoRun', () => {
  assert.match(backgroundSource, /async function resumeAutoRunAfterManualEmailVerificationRestart\(/);
  assert.match(backgroundSource, /4:\s*'fetch-signup-code'/);
  assert.match(backgroundSource, /6:\s*'set-gpt-password'/);
  assert.match(backgroundSource, /nodeStatuses\?\.\[manualNodeId\]\)\s*===\s*'running'/);
  assert.match(backgroundSource, /await setNodeStatus\(manualNodeId,\s*'pending'\)/);
  assert.match(backgroundSource, /state\?\.autoRunning && !isAutoRunPausedState\(state\)/);
  assert.match(backgroundSource, /await broadcastAutoRunStatus\('waiting_email'/);
  assert.match(backgroundSource, /return resumeAutoRun\(\)/);
  const recoverySource = backgroundSource.slice(
    backgroundSource.indexOf('async function resumeAutoRunAfterManualEmailVerificationRestart'),
    backgroundSource.indexOf('async function waitForManualEmailVerification')
  );
  assert.ok(recoverySource.indexOf("await setNodeStatus(manualNodeId, 'pending')") < recoverySource.indexOf("await broadcastAutoRunStatus('waiting_email'"));
  assert.ok(recoverySource.indexOf("await broadcastAutoRunStatus('waiting_email'") < recoverySource.indexOf('return resumeAutoRun()'));
});

test('tab navigation completes pending manual verification after a full-page redirect', () => {
  assert.match(backgroundSource, /function handleTrackedTabUpdated\(tabId, changeInfo, tab\) \{[\s\S]*completeManualEmailVerificationAfterTabNavigation/);
  assert.match(backgroundSource, /detectManualEmailVerificationTerminalPageState\(/);
  assert.match(backgroundSource, /completeManualEmailVerification\(\{[\s\S]*pageState/);
});

test('completed nodes do not become failed when post-completion side effects throw', () => {
  const completionSource = backgroundSource.slice(
    backgroundSource.indexOf('async function completeNodeFromBackground'),
    backgroundSource.indexOf('async function failNodeFromBackground')
  );
  const nonLastStart = Math.max(
    completionSource.lastIndexOf('  try {\n    await runCompletedNodeSideEffects'),
    completionSource.lastIndexOf('  try {\r\n    await runCompletedNodeSideEffects')
  );
  const nonLastSource = completionSource.slice(nonLastStart);
  assert.match(nonLastSource, /try\s*\{\s*await runCompletedNodeSideEffects/);
  assert.match(nonLastSource, /catch\s*\(error\)\s*\{[\s\S]*reportCompletedNodeSideEffectError\(normalizedNodeId, error\)/);
  assert.match(nonLastSource, /notifyNodeComplete\(normalizedNodeId, payload\)/);
});

test('manual verification broadcasts omit OTP fields and send inactive clears to the captured content tab', () => {
  const broadcasterSource = fs.readFileSync(path.join(rootDir, 'background', 'verification', 'manual-email-status-broadcaster.js'), 'utf8');
  assert.match(backgroundSource, /function broadcastManualEmailVerificationStatus\(status = \{\}\)/);
  assert.match(backgroundSource, /manualEmailVerificationStatusBroadcaster\.broadcastStatus\(status\)/);
  assert.match(broadcasterSource, /type:\s*'MANUAL_EMAIL_VERIFICATION_STATUS'/);
  assert.match(broadcasterSource, /chromeApi\?\.runtime\?\.sendMessage\?\.\(message\)/);
  assert.match(broadcasterSource, /chromeApi\?\.tabs\?\.sendMessage\?\.\(targetTabId,\s*message\)/);
  assert.doesNotMatch(backgroundSource, /MANUAL_EMAIL_VERIFICATION_STATUS[\s\S]{0,400}(?:otp|code|verificationCode):/i);
  assert.doesNotMatch(broadcasterSource, /(?:otp|code|verificationCode):/i);
});

test('stop and takeover cancel the manual email coordinator with the stop message', () => {
  assert.match(backgroundSource, /manualEmailVerificationCoordinator\?\.cancelManualEmailVerification\?\.\(STOP_ERROR_MESSAGE\)/);
  assert.match(backgroundSource, /error\?\.isStopError/);
  assert.match(backgroundSource, /error\?\.code\s*===\s*'MANUAL_EMAIL_VERIFICATION_CANCELLED'/);
  assert.match(dispatcherApi.createRouterMessageDispatcher.toString(), /case 'TAKEOVER_AUTO_RUN':[\s\S]*requestStop/);
});

test('startup restores and broadcasts pending manual status after runtime listeners register', () => {
  const registerIndex = backgroundSource.indexOf('runtimeListenerRegistrar.registerRuntimeListeners();');
  const restoreIndex = backgroundSource.indexOf('restoreManualEmailVerificationOnStartup().catch');
  assert.ok(registerIndex >= 0);
  assert.ok(restoreIndex > registerIndex);
  assert.match(backgroundSource, /manualEmailVerificationCoordinator\.restorePendingManualEmailVerification\(\)/);
});

test('message router passes manual verification dependencies through to dispatcher', () => {
  assert.match(messageRouterSource, /manualEmailVerificationCoordinator/);
  assert.match(messageRouterSource, /STOP_ERROR_MESSAGE/);
});

test('dispatcher GET returns direct status and content senders from the wrong tab receive inactive status', async () => {
  const { dispatcher } = createDispatcherHarness();

  assert.deepEqual(await dispatcher.handleMessage({ type: 'GET_MANUAL_EMAIL_VERIFICATION_STATUS' }, {}), {
    active: true,
    step: 4,
    tabId: 77,
    reason: 'manual',
    startedAt: 1700000000000,
  });

  assert.deepEqual(
    await dispatcher.handleMessage({ type: 'GET_MANUAL_EMAIL_VERIFICATION_STATUS' }, { tab: { id: 99 } }),
    { active: false, step: 0, tabId: 0, reason: '', startedAt: 0 }
  );
});

test('dispatcher COMPLETE binds tab id to sender, preserves top-level step/pageState, and returns ack', async () => {
  const { dispatcher, completeCalls } = createDispatcherHarness({ acceptCompletion: true });

  const result = await dispatcher.handleMessage({
    type: 'MANUAL_EMAIL_VERIFICATION_COMPLETE',
    step: 4,
    tabId: 999,
    pageState: { state: 'profile', code: '123456' },
  }, { tab: { id: 77 } });

  assert.deepEqual(result, { ok: true, accepted: true });
  assert.deepEqual(completeCalls, [{ step: 4, tabId: 77, pageState: { state: 'profile', code: '123456' } }]);
});

test('restart stop primes persisted manual tab so inactive clear reaches content without code fields', () => {
  const runtimeMessages = [];
  const tabMessages = [];
  const broadcaster = broadcasterApi.createManualEmailVerificationStatusBroadcaster({
    chromeApi: {
      runtime: {
        sendMessage(message) {
          runtimeMessages.push(message);
          return Promise.resolve();
        },
      },
      tabs: {
        sendMessage(tabId, message) {
          tabMessages.push({ tabId, message });
          return Promise.resolve();
        },
      },
    },
  });

  broadcaster.primePendingStatus({
    active: true,
    step: 4,
    tabId: 88,
    reason: 'manual',
    startedAt: 1700000000000,
    code: '123456',
    otp: '654321',
  });
  broadcaster.broadcastStatus({
    active: false,
    step: 0,
    tabId: 0,
    reason: '',
    startedAt: 0,
    verificationCode: '111111',
  });

  assert.deepEqual(runtimeMessages, [{
    type: 'MANUAL_EMAIL_VERIFICATION_STATUS',
    active: false,
    step: 0,
    tabId: 0,
    reason: '',
    startedAt: 0,
  }]);
  assert.deepEqual(tabMessages, [{
    tabId: 88,
    message: {
      type: 'MANUAL_EMAIL_VERIFICATION_STATUS',
      active: false,
      step: 0,
      tabId: 0,
      reason: '',
      startedAt: 0,
    },
  }]);
  assert.equal(JSON.stringify({ runtimeMessages, tabMessages }).includes('123456'), false);
  assert.equal(JSON.stringify({ runtimeMessages, tabMessages }).includes('654321'), false);
  assert.equal(JSON.stringify({ runtimeMessages, tabMessages }).includes('111111'), false);
});
