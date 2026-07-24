const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

require('../background/verification/resend-controller.js');

const { createVerificationResendController } = globalThis.MultiPageVerificationResendController;

const EMPTY_STEP4_RISK_PATTERN = /(?:updates\.)?step4VerificationRisk\s*[:=]\s*\{\s*email:\s*'',\s*submitCount:\s*0,\s*manualUsed:\s*false,?\s*\}/s;

function createHarness(options = {}) {
  const calls = {
    fetchedCodes: [],
    fillCodes: [],
    resends: [],
    statePatches: [],
  };
  const fetchedCodes = [...(options.fetchedCodes || ['111111', '222222', '333333'])];
  const pollCodes = [...(options.pollCodes || ['444444', '555555', '666666'])];
  const submitResults = [...(options.submitResults || [])];
  const state = {
    email: 'user@example.com',
    manualEmailVerificationEnabled: false,
    ...(options.state || {}),
  };
  const mergeState = (patch = {}) => {
    Object.assign(state, patch);
    calls.statePatches.push(patch);
  };

  const controller = createVerificationResendController({
    constants: {
      DEFAULT_SIGNUP_VERIFICATION_CODE_WAIT_SECONDS: 0,
      MAX_SIGNUP_VERIFICATION_CODE_WAIT_SECONDS: 300,
      POST_SUBMIT_CONFIRM_TIMEOUT_MS: 100,
      POST_SUBMIT_CONFIRM_POLL_INTERVAL_MS: 10,
      STEP4_ASSURIVO_RESEND_CONFIRM_TIMEOUT_MS: 60000,
      STEP4_ASSURIVO_EMPTY_FEED_WAIT_MS: 60000,
      STEP4_STUCK_VERIFICATION_RESUBMIT_LIMIT: options.replayLimit || 0,
    },
    addLog: async () => {},
    chrome: {
      tabs: {
        async get() {
          return { id: 7, status: 'complete', url: 'https://auth.openai.com/email-verification' };
        },
        async update() {},
      },
    },
    completeNodeFromBackground: async () => {},
    fetchCustomEmailVerificationCode: async () => {
      const code = fetchedCodes.shift();
      calls.fetchedCodes.push(code);
      return {
        handled: true,
        code,
        emailTimestamp: Date.now(),
        timestampTrusted: true,
      };
    },
    getHotmailVerificationPollConfig: () => ({}),
    getHotmailVerificationRequestTimestamp: () => 0,
    getNodeIdForStep: async () => 'fetch-signup-code',
    getState: async () => ({ ...state }),
    getTabId: async () => 7,
    HOTMAIL_PROVIDER: 'hotmail',
    ICLOUD_API_PROVIDER: 'icloud-api',
    isAssurivoEmptyFeedVerificationFetchError: () => false,
    isMail2925LimitReachedError: () => false,
    isRetryableCustomEmailVerificationFetchError: () => false,
    isRetryableVerificationTransportError: () => false,
    isStopError: () => false,
    LUCKMAIL_PROVIDER: 'luckmail',
    pollHotmailVerificationCode: async () => {
      const code = pollCodes.shift();
      calls.fetchedCodes.push(code);
      return {
        code,
        emailTimestamp: Date.now(),
        timestampTrusted: true,
      };
    },
    sendToContentScript: async (_source, message) => {
      if (message.type === 'RESEND_VERIFICATION_CODE') {
        calls.resends.push(message);
        return { success: true };
      }
      return {};
    },
    sendToContentScriptResilient: async (_source, message) => {
      if (message.type === 'PREPARE_SIGNUP_VERIFICATION') {
        return { ready: true };
      }
      if (message.type === 'FILL_CODE') {
        calls.fillCodes.push(message.payload.code);
        return submitResults.shift() || { success: true };
      }
      if (message.type === 'GET_SIGNUP_VERIFICATION_POST_SUBMIT_STATE') {
        return options.postSubmitState || { state: 'email_verification' };
      }
      return {};
    },
    setState: async (patch) => mergeState(patch),
    sleepWithStop: async () => {},
    throwIfStopped: () => {},
    VERIFICATION_POLL_MAX_ROUNDS: 1,
  });

  return { calls, controller, state };
}

test('custom Step 4 allows two sends then returns manual fallback without a third fetch or resend', async () => {
  const harness = createHarness({
    fetchedCodes: ['111111', '222222', '333333'],
    submitResults: [
      { invalidCode: true, errorText: 'Incorrect code' },
      { invalidCode: true, errorText: 'Incorrect code' },
      { success: true },
    ],
  });

  const result = await harness.controller.resolveCustomEmailVerificationStep(4, {
    email: 'User@Example.com',
  }, { maxSubmitAttempts: 5 });

  assert.equal(result.manualFallbackRequired, true);
  assert.equal(result.reason, 'automatic_submit_limit');
  assert.deepEqual(harness.calls.fillCodes, ['111111', '222222']);
  assert.deepEqual(harness.calls.fetchedCodes, ['111111', '222222']);
  assert.equal(harness.calls.resends.length, 1);
  assert.deepEqual(harness.state.step4VerificationRisk, {
    email: 'user@example.com',
    submitCount: 2,
    manualUsed: false,
  });
});

test('ambiguous same-code replay consumes the two-send allowance', async () => {
  const harness = createHarness({
    replayLimit: 3,
    submitResults: [
      { invalidCode: true, errorText: '提交后仍停留在验证码页面' },
      { invalidCode: true, errorText: '提交后仍停留在验证码页面' },
      { success: true },
    ],
  });

  const result = await harness.controller.submitVerificationCode(4, '111111', {
    verificationState: { email: 'user@example.com' },
  });

  assert.equal(result.manualFallbackRequired, true);
  assert.equal(result.reason, 'automatic_submit_limit');
  assert.deepEqual(harness.calls.fillCodes, ['111111', '111111']);
  assert.equal(harness.state.step4VerificationRisk.submitCount, 2);
});

test('standard Step 4 stops after the second rejected submission', async () => {
  const harness = createHarness({
    pollCodes: ['111111', '222222', '333333'],
    submitResults: [
      { invalidCode: true, errorText: 'Incorrect code' },
      { invalidCode: true, errorText: 'Incorrect code' },
      { success: true },
    ],
  });

  const result = await harness.controller.resolveVerificationStep(
    4,
    { email: 'user@example.com' },
    { provider: 'hotmail', label: 'Hotmail' },
    { maxResendRequests: 5 }
  );

  assert.equal(result.manualFallbackRequired, true);
  assert.equal(result.reason, 'automatic_submit_limit');
  assert.deepEqual(harness.calls.fillCodes, ['111111', '222222']);
  assert.deepEqual(harness.calls.fetchedCodes, ['111111', '222222']);
  assert.equal(harness.calls.resends.length, 1);
});

test('mailbox fetch starts before the first Step 4 submission is counted', async () => {
  const harness = createHarness({
    pollCodes: ['111111'],
    submitResults: [{ success: true }],
  });
  let riskBeforeFetch = null;

  await harness.controller.resolveVerificationStep(
    4,
    { email: 'user@example.com' },
    { provider: 'hotmail', label: 'Hotmail' },
    {
      beforeFetchAttempt: () => {
        riskBeforeFetch = harness.state.step4VerificationRisk || null;
      },
    }
  );

  assert.equal(riskBeforeFetch, null);
  assert.equal(harness.calls.fillCodes.length, 1);
  assert.equal(harness.state.step4VerificationRisk.submitCount, 1);
});

test('background defaults and registration resets clear Step 4 verification risk', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const defaultSection = source.slice(
    source.indexOf('const DEFAULT_STATE = {'),
    source.indexOf('const settingsNormalizers')
  );
  const clearEmailSection = source.slice(
    source.indexOf('async function clearCurrentRegistrationEmailRuntimeState'),
    source.indexOf('function getCustomEmailPoolEmailForRun')
  );
  const resetSection = source.slice(
    source.indexOf('function getDownstreamStateResets'),
    source.indexOf('async function invalidateDownstreamAfterStepRestart')
  );

  assert.match(defaultSection, EMPTY_STEP4_RISK_PATTERN);
  assert.match(clearEmailSection, EMPTY_STEP4_RISK_PATTERN);

  const stepOneReset = resetSection.slice(
    resetSection.indexOf('if (step <= 1)'),
    resetSection.indexOf('if (step === 2)')
  );
  const stepTwoReset = resetSection.slice(
    resetSection.indexOf('if (step === 2)'),
    resetSection.indexOf('if (step === 3 || step === 4)')
  );
  const stepFourReset = resetSection.slice(
    resetSection.indexOf('if (step === 3 || step === 4)'),
    resetSection.indexOf('if (step === 5 || step === 6 || step === 7 || step === 8)')
  );
  const stepSixReset = resetSection.slice(
    resetSection.indexOf('if (step === 5 || step === 6 || step === 7 || step === 8)')
  );

  assert.match(stepOneReset, EMPTY_STEP4_RISK_PATTERN);
  assert.match(stepTwoReset, EMPTY_STEP4_RISK_PATTERN);
  assert.match(stepFourReset, EMPTY_STEP4_RISK_PATTERN);
  assert.doesNotMatch(stepSixReset, EMPTY_STEP4_RISK_PATTERN);
});
