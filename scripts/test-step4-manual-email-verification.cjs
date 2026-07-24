const assert = require('node:assert/strict');
const test = require('node:test');

require('../background/verification/resend-controller.js');
require('../background/verification/code-freshness.js');
require('../background/steps/fetch-signup-code.js');
const registryApi = require('../background/bootstrap/signup-executor-registry.js');

const { createVerificationResendController } = globalThis.MultiPageVerificationResendController;
const { createStep4Executor } = globalThis.MultiPageBackgroundStep4;
const { validateVerificationCodeFreshness } = globalThis.CdkVerificationCodeFreshness;

function createResolverController(overrides = {}) {
  const submitted = [];
  const stored = [];
  const completed = [];
  const logs = [];
  const now = Date.now();
  const controller = createVerificationResendController({
    constants: {
      DEFAULT_SIGNUP_VERIFICATION_CODE_WAIT_SECONDS: 0,
      MAX_SIGNUP_VERIFICATION_CODE_WAIT_SECONDS: 300,
      POST_SUBMIT_CONFIRM_TIMEOUT_MS: 100,
      POST_SUBMIT_CONFIRM_POLL_INTERVAL_MS: 10,
      STEP4_STUCK_VERIFICATION_RESUBMIT_LIMIT: 0,
    },
    addLog: async (message, level) => logs.push({ message, level }),
    chrome: { tabs: { async get() { return { id: 7, url: 'https://auth.openai.com/email-verification' }; } } },
    completeNodeFromBackground: async (nodeId, payload) => completed.push({ nodeId, payload }),
    fetchCustomEmailVerificationCode: async () => ({
      handled: true,
      code: '123456',
      emailTimestamp: now,
      timestampTrusted: true,
      verificationUrl: 'https://mail.example/code',
    }),
    getHotmailVerificationPollConfig: () => ({}),
    getHotmailVerificationRequestTimestamp: () => 0,
    getNodeIdForStep: async () => 'fetch-signup-code',
    getState: async () => ({}),
    getTabId: async () => 7,
    HOTMAIL_PROVIDER: 'hotmail',
    ICLOUD_API_PROVIDER: 'icloud-api',
    isAssurivoEmptyFeedVerificationFetchError: () => false,
    isMail2925LimitReachedError: () => false,
    isRetryableCustomEmailVerificationFetchError: () => false,
    isRetryableVerificationTransportError: () => false,
    isStopError: (error) => error?.code === 'STOP',
    LUCKMAIL_PROVIDER: 'luckmail',
    pollHotmailVerificationCode: async () => ({
      code: '654321',
      emailTimestamp: now,
      timestampTrusted: true,
    }),
    sendToContentScriptResilient: async (_source, message) => {
      submitted.push(message);
      if (message.type === 'FILL_CODE') return { success: true };
      return {};
    },
    setState: async (patch) => stored.push(patch),
    sleepWithStop: async () => {},
    throwIfStopped: () => {},
    VERIFICATION_POLL_MAX_ROUNDS: 1,
    ...overrides,
  });
  return { controller, submitted, stored, completed, logs };
}

test('custom resolver hook diverts invalid fetched code before submit or state write', async () => {
  const { controller, submitted, stored, completed } = createResolverController();

  const result = await controller.resolveCustomEmailVerificationStep(4, {}, {
    validateFetchedCodeResult: () => ({ ok: false, reason: 'stale_timestamp' }),
  });

  assert.deepEqual(result, {
    handled: true,
    manualFallbackRequired: true,
    reason: 'stale_timestamp',
    emailTimestamp: result.emailTimestamp,
  });
  assert.equal(submitted.length, 0);
  assert.equal(stored.length, 0);
  assert.equal(completed.length, 0);
});

test('standard resolver hook diverts invalid fetched code before logging code or submit', async () => {
  const { controller, submitted, stored, completed, logs } = createResolverController();

  const result = await controller.resolveVerificationStep(4, {}, { provider: 'hotmail', label: 'Hotmail' }, {
    validateFetchedCodeResult: () => ({ ok: false, reason: 'missing_timestamp' }),
  });

  assert.deepEqual(result, {
    handled: true,
    manualFallbackRequired: true,
    reason: 'missing_timestamp',
    emailTimestamp: result.emailTimestamp,
  });
  assert.equal(submitted.length, 0);
  assert.equal(stored.length, 0);
  assert.equal(completed.length, 0);
  assert.equal(logs.some((entry) => String(entry.message).includes('654321')), false);
});

function createStep4Harness(options = {}) {
  const calls = {
    completed: [],
    custom: [],
    standard: [],
    manualWaits: [],
    logs: [],
    mailOpened: [],
    sequence: [],
    statePatches: [],
  };
  const stopError = Object.assign(new Error('stopped'), { code: 'STOP' });
  const stateSnapshots = Array.isArray(options.stateSnapshots)
    ? [...options.stateSnapshots]
    : [{ manualEmailVerificationEnabled: false }];
  let mutableState = {};
  const getState = async () => {
    const snapshot = stateSnapshots.length > 1 ? stateSnapshots.shift() : (stateSnapshots[0] || {});
    mutableState = { ...mutableState, ...snapshot };
    return { ...mutableState };
  };
  const executor = createStep4Executor({
    addLog: async (message, level = 'info') => calls.logs.push({ message, level }),
    chrome: { tabs: { async update() {} } },
    completeNodeFromBackground: async (nodeId, payload = {}) => calls.completed.push({ nodeId, payload }),
    confirmCustomVerificationStepBypass: async () => {},
    generatePassword: () => 'GeneratedPass123!',
    generateRandomBirthday: () => ({ year: 1990, month: 1, day: 2 }),
    generateRandomName: () => ({ firstName: 'Jane', lastName: 'Doe' }),
    getMailConfig: () => options.mail || {
      provider: 'hotmail',
      label: 'Hotmail',
      source: 'hotmail',
      url: 'https://mail.example',
    },
    getState,
    getTabId: async () => 44,
    HOTMAIL_PROVIDER: 'hotmail',
    ICLOUD_API_PROVIDER: 'icloud-api',
    isVerificationMailPollingError: options.isVerificationMailPollingError || (() => false),
    isStopError: (error) => error?.code === 'STOP',
    isTabAlive: async () => false,
    LUCKMAIL_PROVIDER: 'luckmail',
    resolveCustomEmailVerificationStep: async (...args) => {
      calls.custom.push(args);
      if (options.customError) throw options.customError;
      return options.customResult || { handled: false };
    },
    resolveVerificationStep: async (...args) => {
      calls.standard.push(args);
      if (options.standardError === 'stop') throw stopError;
      if (options.standardError instanceof Error) throw options.standardError;
      if (options.standardError) throw new Error(options.standardError);
      return options.standardResult || {};
    },
    reuseOrCreateTab: async (source) => calls.mailOpened.push(source),
    sendToContentScript: async (_source, message) => {
      if (message.type === 'GET_LOGIN_AUTH_STATE') return options.loginAuthState || { state: 'email_verification' };
      if (message.type === 'PREPARE_SIGNUP_VERIFICATION') return options.prepareResult || { ready: true };
      throw new Error(`unexpected message: ${message.type}`);
    },
    setPasswordState: async () => {},
    setState: async (patch) => {
      calls.sequence.push('setState');
      calls.statePatches.push(patch);
      mutableState = { ...mutableState, ...patch };
    },
    shouldUseCustomRegistrationEmail: () => false,
    STANDARD_MAIL_VERIFICATION_RESEND_INTERVAL_MS: 5000,
    throwIfStopped: () => {},
    validateVerificationCodeFreshness,
    waitForManualEmailVerification: async (request) => {
      calls.sequence.push('manualWait');
      calls.manualWaits.push(request);
      if (options.manualError === 'stop') throw stopError;
      return options.manualResult || { pageState: 'profile' };
    },
  });
  return { calls, executor, stopError };
}

test('manual setting after prepare skips mailbox resolvers and completes after manual wait', async () => {
  const { calls, executor } = createStep4Harness({
    stateSnapshots: [
      { manualEmailVerificationEnabled: true },
      { manualEmailVerificationEnabled: true },
    ],
    manualResult: { pageState: 'home' },
  });

  await executor.executeStep4({});

  assert.equal(calls.custom.length, 0);
  assert.equal(calls.standard.length, 0);
  assert.deepEqual(calls.manualWaits, [{ step: 4, tabId: 44, reason: 'manual' }]);
  assert.deepEqual(calls.completed, [{
    nodeId: 'fetch-signup-code',
    payload: { manualEmailVerification: true, pageState: 'home', skipProfileStep: true },
  }]);
});

test('Step 4 marks same-email manual use before waiting and preserves submit count', async () => {
  const { calls, executor } = createStep4Harness({
    stateSnapshots: [{
      email: 'User@Example.com',
      manualEmailVerificationEnabled: true,
      step4VerificationRisk: {
        email: 'user@example.com',
        submitCount: 2,
        manualUsed: false,
      },
    }],
  });

  await executor.executeStep4({ email: 'User@Example.com' });

  assert.deepEqual(calls.statePatches[0], {
    step4VerificationRisk: {
      email: 'user@example.com',
      submitCount: 2,
      manualUsed: true,
    },
  });
  assert.equal(calls.manualWaits.length, 1);
  assert.equal(calls.sequence.indexOf('setState') < calls.sequence.indexOf('manualWait'), true);
});

test('already verified prepare response completes without manual wait', async () => {
  const { calls, executor } = createStep4Harness({
    prepareResult: { alreadyVerified: true, skipProfileStep: true },
    stateSnapshots: [{ manualEmailVerificationEnabled: true }],
  });

  await executor.executeStep4({});

  assert.equal(calls.manualWaits.length, 0);
  assert.equal(calls.custom.length, 0);
  assert.equal(calls.standard.length, 0);
  assert.deepEqual(calls.completed, [{
    nodeId: 'fetch-signup-code',
    payload: { skipProfileStep: true },
  }]);
});

test('fresh trusted automatic result reaches standard resolver without manual wait', async () => {
  const { calls, executor } = createStep4Harness();

  await executor.executeStep4({});

  assert.equal(calls.standard.length, 1);
  const options = calls.standard[0][3];
  assert.equal(typeof options.validateFetchedCodeResult, 'function');
  const validation = options.validateFetchedCodeResult({
    emailTimestamp: Date.now(),
    timestampTrusted: true,
  });
  assert.equal(validation.ok, true);
  assert.equal(validation.reason, '');
  assert.equal(calls.manualWaits.length, 0);
});

test('stale, missing, untrusted, future, and iCloud timestamps require manual fallback', async (t) => {
  const cases = [
    ['stale', { emailTimestamp: Date.now() - 180001, timestampTrusted: true }, 'stale_timestamp', 'hotmail'],
    ['missing', { timestampTrusted: true }, 'missing_timestamp', 'hotmail'],
    ['untrusted', { emailTimestamp: Date.now(), timestampTrusted: false }, 'untrusted_timestamp', 'hotmail'],
    ['future', { emailTimestamp: Date.now() + 120000, timestampTrusted: true }, 'future_timestamp', 'hotmail'],
    ['icloud', { emailTimestamp: Date.now(), timestampTrusted: true }, 'untrusted_timestamp', 'icloud-api'],
  ];

  for (const [name, result, expectedReason, provider] of cases) {
    await t.test(name, async () => {
      const { calls, executor } = createStep4Harness({
        mail: { provider, label: provider, source: provider, url: 'https://mail.example' },
        standardResult: {
          handled: true,
          manualFallbackRequired: true,
          reason: expectedReason,
          emailTimestamp: result.emailTimestamp,
        },
      });

      await executor.executeStep4({});

      const options = calls.standard[0][3];
      assert.equal(options.validateFetchedCodeResult(result).ok, false);
      assert.equal(options.validateFetchedCodeResult(result).reason, expectedReason);
      assert.deepEqual(calls.manualWaits, [{ step: 4, tabId: 44, reason: expectedReason }]);
      assert.equal(calls.completed[0].payload.manualEmailVerification, true);
    });
  }
});

test('automatic provider failure after prepare enters manual wait, but stop rethrows', async () => {
  const terminal = createStep4Harness({
    standardError: 'mailbox exhausted',
    isVerificationMailPollingError: () => true,
  });
  await terminal.executor.executeStep4({});
  assert.deepEqual(terminal.calls.manualWaits, [{ step: 4, tabId: 44, reason: 'automatic_failed' }]);
  assert.equal(terminal.calls.completed[0].payload.manualEmailVerification, true);

  const stopped = createStep4Harness({ standardError: 'stop' });
  await assert.rejects(() => stopped.executor.executeStep4({}), /stopped/);
  assert.equal(stopped.calls.manualWaits.length, 0);
});

test('non-mail automatic step 4 error rethrows without manual fallback', async () => {
  const configError = new TypeError('mail config shape is invalid');
  const broken = createStep4Harness({
    standardError: configError,
    isVerificationMailPollingError: () => false,
  });

  await assert.rejects(() => broken.executor.executeStep4({}), /mail config shape is invalid/);

  assert.equal(broken.calls.manualWaits.length, 0);
  assert.equal(broken.calls.completed.length, 0);
});

test('manual fallback wait stop is not recaught as automatic failure', async () => {
  const stopped = createStep4Harness({
    manualError: 'stop',
    standardResult: {
      handled: true,
      manualFallbackRequired: true,
      reason: 'stale_timestamp',
      emailTimestamp: Date.now() - 180001,
    },
  });

  await assert.rejects(() => stopped.executor.executeStep4({}), /stopped/);

  assert.deepEqual(stopped.calls.manualWaits, [{ step: 4, tabId: 44, reason: 'stale_timestamp' }]);
  assert.equal(stopped.calls.completed.length, 0);
});

test('signup registry passes manual verification and freshness deps into step 4', () => {
  let step4Deps = null;
  const getState = async () => ({});
  const setState = async () => {};
  const waitForManualEmailVerification = async () => {};
  const root = {
    MultiPageBackgroundVerificationFlow: {
      createVerificationFlowHelpers: () => ({
        confirmCustomVerificationStepBypass: () => {},
        resolveCustomEmailVerificationStep: () => {},
        resolveVerificationStep: () => {},
      }),
    },
    MultiPageBackgroundStep4: {
      createStep4Executor: (deps) => {
        step4Deps = deps;
        return { executeStep4: async () => {} };
      },
    },
  };

  registryApi.createSignupExecutorRegistry({
    root,
    getState,
    setState,
    isStopError: () => false,
    isVerificationMailPollingError: () => false,
    validateVerificationCodeFreshness,
    waitForManualEmailVerification,
  });

  assert.equal(step4Deps.getState, getState);
  assert.equal(step4Deps.setState, setState);
  assert.equal(step4Deps.waitForManualEmailVerification, waitForManualEmailVerification);
  assert.equal(step4Deps.validateVerificationCodeFreshness, validateVerificationCodeFreshness);
  assert.equal(typeof step4Deps.isStopError, 'function');
  assert.equal(typeof step4Deps.isVerificationMailPollingError, 'function');
});
