const assert = require('node:assert/strict');
const test = require('node:test');

require('../background/verification/code-freshness.js');
require('../background/steps/set-gpt-password.js');
const registryApi = require('../background/bootstrap/signup-executor-registry.js');

const { createSetGptPasswordExecutor } = globalThis.MultiPageBackgroundSetGptPassword;
const { validateVerificationCodeFreshness } = globalThis.CdkVerificationCodeFreshness;

function createStep6Harness(options = {}) {
  const calls = {
    completed: [],
    fetched: [],
    getMailConfig: [],
    logs: [],
    manualWaits: [],
    messages: [],
    preparedMail: [],
    statePatches: [],
    tabUpdates: [],
  };
  const now = Date.now();
  const stopError = Object.assign(new Error('stopped'), { code: 'STOP' });
  const stateSnapshots = Array.isArray(options.stateSnapshots)
    ? [...options.stateSnapshots]
    : [{ manualEmailVerificationEnabled: false }];
  const getState = async () => (
    stateSnapshots.length > 1 ? stateSnapshots.shift() : (stateSnapshots[0] || {})
  );
  const mail = options.mail || {
    provider: 'hotmail',
    label: 'Hotmail',
    source: 'hotmail',
    url: 'https://mail.example',
  };
  const messageResponses = {
    START_SET_GPT_PASSWORD_RESET: options.startResult || { ready: true },
    PREPARE_SET_GPT_PASSWORD: options.prepareResult || { ready: true },
    SUBMIT_SET_GPT_PASSWORD_CODE: options.submitCodeResult || { requiresNewPasswordNavigation: true },
    SET_GPT_PASSWORD: options.passwordResult || { success: true, gptPasswordSet: true },
    READ_SET_GPT_PASSWORD_PAGE_STATE: options.pageStateResult || { state: 'new_password_page' },
    READ_CHATGPT_SESSION_EXPORT_DATA: options.sessionResult || { email: 'user@example.com' },
  };
  const executor = createSetGptPasswordExecutor({
    addLog: async (message, level = 'info') => calls.logs.push({ message, level }),
    chrome: {
      tabs: {
        async get(tabId) {
          return { id: tabId, url: options.currentUrl || 'https://auth.openai.com/reset-password/new-password' };
        },
        async update(tabId, patch) {
          calls.tabUpdates.push({ tabId, patch });
          return { id: tabId, ...patch };
        },
      },
    },
    completeNodeFromBackground: async (nodeId, payload = {}) => calls.completed.push({ nodeId, payload }),
    ensureContentScriptReadyOnTab: async () => {},
    ensureMail2925MailboxSession: async () => calls.preparedMail.push({ provider: '2925' }),
    fetchVerificationCodeOnly: async (...args) => {
      calls.fetched.push(args);
      if (options.fetchError === 'stop') throw stopError;
      if (options.fetchError) throw options.fetchError;
      return options.codeResult || {
        handled: true,
        code: '123456',
        emailTimestamp: now,
        timestampTrusted: true,
      };
    },
    generatePassword: () => 'GeneratedPass123!',
    getMailConfig: (state) => {
      calls.getMailConfig.push(state);
      if (options.mailError) return { error: options.mailError };
      return mail;
    },
    getState,
    getTabId: async () => 44,
    getVerificationCodeStateKey: () => 'lastStep8Code',
    HOTMAIL_PROVIDER: 'hotmail',
    ICLOUD_API_PROVIDER: 'icloud-api',
    isStopError: (error) => error?.code === 'STOP',
    isTabAlive: async () => false,
    LUCKMAIL_PROVIDER: 'luckmail',
    reuseOrCreateTab: async () => 44,
    sendToContentScriptResilient: async (_source, message) => {
      calls.messages.push(message);
      if (options.messageError?.type === message.type) {
        throw options.messageError.error;
      }
      return messageResponses[message.type] || {};
    },
    setPasswordState: async (password, identity) => calls.statePatches.push({ password, ...identity }),
    setState: async (patch) => calls.statePatches.push(patch),
    sleepWithStop: async () => {},
    throwIfStopped: () => {},
    validateVerificationCodeFreshness,
    waitForManualEmailVerification: async (request) => {
      calls.manualWaits.push(request);
      if (options.manualError === 'stop') throw stopError;
      return options.manualResult || { pageState: 'new_password' };
    },
    waitForTabStableComplete: async () => {},
  });
  return { calls, executor, stopError };
}

async function runStep6(executor, state = {}) {
  return executor.executeSetGptPassword({
    email: 'user@example.com',
    nodeId: 'set-gpt-password',
    ...state,
  });
}

function messageTypes(calls) {
  return calls.messages.map((message) => message.type);
}

test('manual setting skips mailbox preparation and waits without sending or storing a code', async () => {
  const { calls, executor } = createStep6Harness({
    stateSnapshots: [
      { manualEmailVerificationEnabled: true },
      { manualEmailVerificationEnabled: true },
    ],
  });

  await runStep6(executor);

  assert.equal(calls.getMailConfig.length, 0);
  assert.equal(calls.preparedMail.length, 0);
  assert.equal(calls.fetched.length, 0);
  assert.deepEqual(calls.manualWaits, [{ step: 6, tabId: 44, reason: 'manual' }]);
  assert.equal(messageTypes(calls).includes('SUBMIT_SET_GPT_PASSWORD_CODE'), false);
  assert.equal(calls.statePatches.some((patch) => patch.lastStep8Code), false);
  assert.equal(calls.logs.some((entry) => String(entry.message).includes('123456')), false);
  assert.equal(messageTypes(calls).includes('SET_GPT_PASSWORD'), true);
  assert.equal(calls.completed.length, 1);
});

test('matching Step 4 two-submit risk forces Step 6 manual before mailbox access', async () => {
  const { calls, executor } = createStep6Harness({
    stateSnapshots: [{
      email: 'user@example.com',
      manualEmailVerificationEnabled: false,
      step4VerificationRisk: {
        email: 'USER@example.com',
        submitCount: 2,
        manualUsed: false,
      },
    }],
  });

  await runStep6(executor);

  assert.deepEqual(calls.manualWaits, [{ step: 6, tabId: 44, reason: 'step4_risk' }]);
  assert.equal(calls.getMailConfig.length, 0);
  assert.equal(calls.preparedMail.length, 0);
  assert.equal(calls.fetched.length, 0);
  assert.equal(messageTypes(calls).includes('SUBMIT_SET_GPT_PASSWORD_CODE'), false);
  assert.equal(messageTypes(calls).includes('SET_GPT_PASSWORD'), true);
  assert.equal(calls.logs.some((entry) => String(entry.message).includes('步骤 4')), true);
});

test('matching Step 4 manual-use risk forces Step 6 manual without automatic code work', async () => {
  const { calls, executor } = createStep6Harness({
    stateSnapshots: [{
      email: 'user@example.com',
      manualEmailVerificationEnabled: false,
      step4VerificationRisk: {
        email: 'user@example.com',
        submitCount: 0,
        manualUsed: true,
      },
    }],
  });

  await runStep6(executor);

  assert.deepEqual(calls.manualWaits, [{ step: 6, tabId: 44, reason: 'step4_risk' }]);
  assert.equal(calls.getMailConfig.length, 0);
  assert.equal(calls.fetched.length, 0);
  assert.equal(messageTypes(calls).includes('SUBMIT_SET_GPT_PASSWORD_CODE'), false);
});

test('different-email Step 4 risk does not force Step 6 manual mode', async () => {
  const { calls, executor } = createStep6Harness({
    stateSnapshots: [{
      email: 'user@example.com',
      manualEmailVerificationEnabled: false,
      step4VerificationRisk: {
        email: 'other@example.com',
        submitCount: 2,
        manualUsed: true,
      },
    }],
  });

  await runStep6(executor);

  assert.equal(calls.manualWaits.length, 0);
  assert.equal(calls.getMailConfig.length, 1);
  assert.equal(messageTypes(calls).includes('SUBMIT_SET_GPT_PASSWORD_CODE'), true);
});

test('one Step 4 submission without manual use keeps Step 6 automatic', async () => {
  const { calls, executor } = createStep6Harness({
    stateSnapshots: [{
      email: 'user@example.com',
      manualEmailVerificationEnabled: false,
      step4VerificationRisk: {
        email: 'user@example.com',
        submitCount: 1,
        manualUsed: false,
      },
    }],
  });

  await runStep6(executor);

  assert.equal(calls.manualWaits.length, 0);
  assert.equal(calls.getMailConfig.length, 1);
  assert.equal(messageTypes(calls).includes('SUBMIT_SET_GPT_PASSWORD_CODE'), true);
});

test('already-open new-password page bypasses Step 4 code-stage risk', async () => {
  const { calls, executor } = createStep6Harness({
    startResult: { ready: true, alreadyOnNewPasswordPage: true },
    stateSnapshots: [{
      email: 'user@example.com',
      manualEmailVerificationEnabled: false,
      step4VerificationRisk: {
        email: 'user@example.com',
        submitCount: 2,
        manualUsed: true,
      },
    }],
  });

  await runStep6(executor);

  assert.equal(calls.manualWaits.length, 0);
  assert.equal(calls.getMailConfig.length, 0);
  assert.equal(messageTypes(calls).includes('SUBMIT_SET_GPT_PASSWORD_CODE'), false);
  assert.equal(messageTypes(calls).includes('SET_GPT_PASSWORD'), true);
});

test('fresh trusted automatic code reaches page submission and is stored', async () => {
  const { calls, executor } = createStep6Harness();

  await runStep6(executor);

  assert.equal(calls.manualWaits.length, 0);
  assert.equal(messageTypes(calls).filter((type) => type === 'SUBMIT_SET_GPT_PASSWORD_CODE').length, 1);
  assert.equal(calls.statePatches.some((patch) => patch.lastStep8Code === '123456'), true);
});

test('stale, missing, future, untrusted, and iCloud timestamps wait manually before code submit or storage', async (t) => {
  const cases = [
    ['stale', { emailTimestamp: Date.now() - 180001, timestampTrusted: true }, 'stale_timestamp', 'hotmail'],
    ['missing', { timestampTrusted: true }, 'missing_timestamp', 'hotmail'],
    ['future', { emailTimestamp: Date.now() + 120000, timestampTrusted: true }, 'future_timestamp', 'hotmail'],
    ['untrusted', { emailTimestamp: Date.now(), timestampTrusted: false }, 'untrusted_timestamp', 'hotmail'],
    ['icloud', { emailTimestamp: Date.now(), timestampTrusted: true }, 'untrusted_timestamp', 'icloud-api'],
  ];

  for (const [name, codeResult, reason, provider] of cases) {
    await t.test(name, async () => {
      const { calls, executor } = createStep6Harness({
        mail: { provider, label: provider, source: provider, url: 'https://mail.example' },
        codeResult: { handled: true, code: '654321', ...codeResult },
      });

      await runStep6(executor);

      assert.deepEqual(calls.manualWaits, [{ step: 6, tabId: 44, reason }]);
      assert.equal(messageTypes(calls).includes('SUBMIT_SET_GPT_PASSWORD_CODE'), false);
      assert.equal(calls.statePatches.some((patch) => patch.lastStep8Code), false);
      assert.equal(calls.logs.some((entry) => String(entry.message).includes('654321')), false);
      assert.equal(messageTypes(calls).includes('SET_GPT_PASSWORD'), true);
    });
  }
});

test('terminal retryable fetch failure waits manually while non-mail and stop errors rethrow', async () => {
  const terminal = createStep6Harness({
    fetchError: new Error('HTTP 500 Gateway Time-out'),
  });
  await runStep6(terminal.executor, { setGptPasswordCodeMaxAttempts: 1 });
  assert.deepEqual(terminal.calls.manualWaits, [{ step: 6, tabId: 44, reason: 'automatic_failed' }]);

  const nonMail = createStep6Harness({
    fetchError: new TypeError('programming failure'),
  });
  await assert.rejects(() => runStep6(nonMail.executor, { setGptPasswordCodeMaxAttempts: 1 }), /programming failure/);
  assert.equal(nonMail.calls.manualWaits.length, 0);

  const stopped = createStep6Harness({ fetchError: 'stop' });
  await assert.rejects(() => runStep6(stopped.executor, { setGptPasswordCodeMaxAttempts: 1 }), /stopped/);
  assert.equal(stopped.calls.manualWaits.length, 0);
});

test('invalid automatic submission exhaustion falls back to manual wait', async () => {
  const { calls, executor } = createStep6Harness({
    submitCodeResult: { invalidCode: true, errorText: 'invalid code' },
  });

  await runStep6(executor, { setGptPasswordCodeMaxAttempts: 1 });

  assert.deepEqual(calls.manualWaits, [{ step: 6, tabId: 44, reason: 'automatic_failed' }]);
  assert.equal(messageTypes(calls).includes('SET_GPT_PASSWORD'), true);
});

test('manual already verified opens the new password page before password submission', async () => {
  const { calls, executor } = createStep6Harness({
    stateSnapshots: [{ manualEmailVerificationEnabled: true }],
    manualResult: { pageState: 'already_verified' },
  });

  await runStep6(executor);

  assert.deepEqual(calls.manualWaits, [{ step: 6, tabId: 44, reason: 'manual' }]);
  assert.equal(calls.tabUpdates.some((entry) => entry.patch?.url === 'https://auth.openai.com/reset-password/new-password'), true);
  assert.equal(messageTypes(calls).includes('SET_GPT_PASSWORD'), true);
});

test('manual wait stop is not recaught as automatic failure', async () => {
  const { calls, executor } = createStep6Harness({
    stateSnapshots: [{ manualEmailVerificationEnabled: true }],
    manualError: 'stop',
  });

  await assert.rejects(() => runStep6(executor), /stopped/);

  assert.deepEqual(calls.manualWaits, [{ step: 6, tabId: 44, reason: 'manual' }]);
  assert.equal(calls.completed.length, 0);
});

test('signup registry passes manual verification, freshness, and stop deps into set GPT password executor', () => {
  let setGptPasswordDeps = null;
  const getState = async () => ({});
  const waitForManualEmailVerification = async () => {};
  const root = {
    MultiPageBackgroundVerificationFlow: {
      createVerificationFlowHelpers: () => ({
        fetchVerificationCodeOnly: async () => {},
        getVerificationCodeStateKey: () => 'lastStep8Code',
      }),
    },
    MultiPageBackgroundSetGptPassword: {
      createSetGptPasswordExecutor: (deps) => {
        setGptPasswordDeps = deps;
        return { executeSetGptPassword: async () => {} };
      },
    },
  };

  registryApi.createSignupExecutorRegistry({
    root,
    getState,
    isStopError: () => false,
    validateVerificationCodeFreshness,
    waitForManualEmailVerification,
  });

  assert.equal(setGptPasswordDeps.getState, getState);
  assert.equal(setGptPasswordDeps.waitForManualEmailVerification, waitForManualEmailVerification);
  assert.equal(setGptPasswordDeps.validateVerificationCodeFreshness, validateVerificationCodeFreshness);
  assert.equal(typeof setGptPasswordDeps.isStopError, 'function');
});
