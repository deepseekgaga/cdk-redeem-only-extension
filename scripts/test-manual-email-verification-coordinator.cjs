const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const MODULE_PATH = path.join(__dirname, '..', 'background', 'verification', 'manual-email-coordinator.js');

function loadCoordinatorFactory() {
  delete globalThis.createManualEmailVerificationCoordinator;
  delete require.cache[MODULE_PATH];
  require(MODULE_PATH);
  assert.equal(typeof globalThis.createManualEmailVerificationCoordinator, 'function');
  return globalThis.createManualEmailVerificationCoordinator;
}

function loadTerminalPageStateDetector() {
  loadCoordinatorFactory();
  assert.equal(typeof globalThis.detectManualEmailVerificationTerminalPageState, 'function');
  return globalThis.detectManualEmailVerificationTerminalPageState;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function rejectsWithin(promise, matcher) {
  await assert.rejects(Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for rejection')), 50)),
  ]), matcher);
}

function createHarness(initialState = {}) {
  const factory = loadCoordinatorFactory();
  const broadcasts = [];
  const resumeCalls = [];
  const state = {
    manualEmailVerification: { active: false, step: 0, tabId: 0, reason: '', startedAt: 0 },
    ...initialState,
  };
  const coordinator = factory({
    getState: () => state,
    setState: async (patch) => Object.assign(state, patch),
    broadcast: (payload) => broadcasts.push(payload),
    resumeAutoRun: async (payload) => resumeCalls.push(payload),
    now: () => 1700000000000,
  });
  return { coordinator, state, broadcasts, resumeCalls };
}

test('manual email coordinator exposes the requested browser global factory', () => {
  const factory = loadCoordinatorFactory();

  const coordinator = factory({
    getState: () => ({}),
    setState: async () => {},
    broadcast: () => {},
    resumeAutoRun: async () => {},
  });

  assert.equal(typeof coordinator.waitForManualEmailVerification, 'function');
  assert.equal(typeof coordinator.completeManualEmailVerification, 'function');
  assert.equal(typeof coordinator.cancelManualEmailVerification, 'function');
  assert.equal(typeof coordinator.getManualEmailVerificationStatus, 'function');
  assert.equal(typeof coordinator.restorePendingManualEmailVerification, 'function');
});

test('full-page redirects map to the terminal state for the matching manual step', () => {
  const detectTerminalPageState = loadTerminalPageStateDetector();

  assert.equal(detectTerminalPageState(4, 'https://chatgpt.com/'), 'home');
  assert.equal(detectTerminalPageState(4, 'https://chatgpt.com/auth/login'), '');
  assert.equal(
    detectTerminalPageState(6, 'https://auth.openai.com/reset-password/new-password'),
    'new_password'
  );
  assert.equal(detectTerminalPageState(6, 'https://auth.openai.com/reset-password'), '');
});

test('wait persists the exact active manual email verification record and returns a cloned status', async () => {
  const { coordinator, state, broadcasts } = createHarness();

  const waitPromise = coordinator.waitForManualEmailVerification({
    step: 4,
    tabId: 123,
    reason: 'manual checkpoint',
  });

  await flushAsync();
  assert.deepEqual(state.manualEmailVerification, {
    active: true,
    step: 4,
    tabId: 123,
    reason: 'manual checkpoint',
    startedAt: 1700000000000,
  });
  assert.deepEqual(broadcasts.at(-1), state.manualEmailVerification);

  const status = coordinator.getManualEmailVerificationStatus();
  status.step = 99;
  assert.equal(coordinator.getManualEmailVerificationStatus().step, 4);

  await coordinator.cancelManualEmailVerification('cleanup');
  await assert.rejects(waitPromise, /manual email verification cancelled/i);
});

test('live completion validates step and tab, clears state, broadcasts, and resolves without accepting code values', async () => {
  const { coordinator, state, broadcasts, resumeCalls } = createHarness();
  const waitPromise = coordinator.waitForManualEmailVerification({
    step: 4,
    tabId: 321,
    reason: 'signup verification',
  });

  assert.equal(await coordinator.completeManualEmailVerification({
    step: 5,
    tabId: 321,
    pageState: { state: 'profile' },
  }), false);
  assert.equal(await coordinator.completeManualEmailVerification({
    step: 4,
    tabId: 321,
    pageState: { state: 'verification_code', code: '123456' },
  }), false);
  assert.equal(state.manualEmailVerification.active, true);

  assert.equal(await coordinator.completeManualEmailVerification({
    step: 4,
    tabId: 321,
    pageState: { state: 'profile', code: '654321', verificationCode: '111111' },
  }), true);

  assert.deepEqual(state.manualEmailVerification, {
    active: false,
    step: 0,
    tabId: 0,
    reason: '',
    startedAt: 0,
  });
  assert.deepEqual(await waitPromise, { step: 4, tabId: 321, pageState: 'profile' });
  assert.equal(JSON.stringify({ state, broadcasts }).includes('654321'), false);
  assert.equal(JSON.stringify({ state, broadcasts }).includes('111111'), false);
  assert.equal(resumeCalls.length, 0);
  assert.deepEqual(broadcasts.at(-1), state.manualEmailVerification);
});

test('step 6 completion accepts only terminal password states', async () => {
  const { coordinator } = createHarness();
  const waitPromise = coordinator.waitForManualEmailVerification({
    step: 6,
    tabId: 44,
    reason: 'set password verification',
  });

  assert.equal(await coordinator.completeManualEmailVerification({
    step: 6,
    tabId: 44,
    pageState: { state: 'profile' },
  }), false);
  assert.equal(await coordinator.completeManualEmailVerification({
    step: 6,
    tabId: 44,
    pageState: { state: 'new_password' },
  }), true);
  assert.deepEqual(await waitPromise, { step: 6, tabId: 44, pageState: 'new_password' });
});

test('persisted completion after restart clears, broadcasts, and resumes auto-run without a live waiter', async () => {
  const { coordinator, state, broadcasts, resumeCalls } = createHarness({
    manualEmailVerification: {
      active: true,
      step: 4,
      tabId: 7,
      reason: 'service worker restarted',
      startedAt: 1600000000000,
    },
  });

  assert.equal(await coordinator.completeManualEmailVerification({
    step: 4,
    tabId: 7,
    pageState: { state: 'already_verified' },
  }), true);

  assert.deepEqual(state.manualEmailVerification, {
    active: false,
    step: 0,
    tabId: 0,
    reason: '',
    startedAt: 0,
  });
  assert.deepEqual(broadcasts.at(-1), state.manualEmailVerification);
  assert.equal(resumeCalls.length, 1);
  assert.deepEqual(resumeCalls[0], { reason: 'manual_email_verification_completed', step: 4, tabId: 7, pageState: 'already_verified' });
});

test('concurrent completion signals are serialized and resume auto-run only once', async () => {
  const { coordinator, resumeCalls } = createHarness({
    manualEmailVerification: {
      active: true,
      step: 4,
      tabId: 7,
      reason: 'duplicate completion signals',
      startedAt: 1600000000000,
    },
  });

  const results = await Promise.all([
    coordinator.completeManualEmailVerification({ step: 4, tabId: 7, pageState: 'home' }),
    coordinator.completeManualEmailVerification({ step: 4, tabId: 7, pageState: 'home' }),
  ]);

  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(resumeCalls.length, 1);
});

test('mismatched or nonterminal persisted completion returns false and preserves pending state', async () => {
  const pending = {
    active: true,
    step: 6,
    tabId: 88,
    reason: 'pending password',
    startedAt: 1600000000000,
  };
  const { coordinator, state, broadcasts, resumeCalls } = createHarness({
    manualEmailVerification: { ...pending },
  });

  assert.equal(await coordinator.completeManualEmailVerification({
    step: 6,
    tabId: 89,
    pageState: { state: 'new_password' },
  }), false);
  assert.equal(await coordinator.completeManualEmailVerification({
    step: 6,
    tabId: 88,
    pageState: { state: 'profile' },
  }), false);

  assert.deepEqual(state.manualEmailVerification, pending);
  assert.equal(broadcasts.length, 0);
  assert.equal(resumeCalls.length, 0);
});

test('cancel rejects the live waiter with a recognizable stopped cancellation error and clears state', async () => {
  const { coordinator, state, broadcasts } = createHarness();
  const waitPromise = coordinator.waitForManualEmailVerification({ step: 4, tabId: 5, reason: 'manual' });

  await coordinator.cancelManualEmailVerification('operator stopped');

  await assert.rejects(waitPromise, (error) => {
    assert.equal(error.name, 'ManualEmailVerificationCancelledError');
    assert.equal(error.isStopError, true);
    assert.match(error.message, /operator stopped/);
    return true;
  });
  assert.deepEqual(state.manualEmailVerification, {
    active: false,
    step: 0,
    tabId: 0,
    reason: '',
    startedAt: 0,
  });
  assert.deepEqual(broadcasts.at(-1), state.manualEmailVerification);
});

test('starting a new wait settles the previous in-memory waiter before replacing it', async () => {
  const { coordinator, state } = createHarness();
  const firstWait = coordinator.waitForManualEmailVerification({ step: 4, tabId: 10, reason: 'first' });

  const secondWait = coordinator.waitForManualEmailVerification({ step: 6, tabId: 11, reason: 'second' });

  await assert.rejects(firstWait, /replaced by a newer manual email verification wait/i);
  assert.deepEqual(state.manualEmailVerification, {
    active: true,
    step: 6,
    tabId: 11,
    reason: 'second',
    startedAt: 1700000000000,
  });

  await coordinator.cancelManualEmailVerification('cleanup');
  await assert.rejects(secondWait, /cleanup/);
});

test('restore returns a cloned pending status and broadcasts only when persisted state is active', async () => {
  const { coordinator, broadcasts, resumeCalls } = createHarness({
    manualEmailVerification: {
      active: true,
      step: 4,
      tabId: 12,
      reason: 'pending',
      startedAt: 1600000000000,
    },
  });

  const restored = await coordinator.restorePendingManualEmailVerification();
  restored.step = 99;

  assert.deepEqual(coordinator.getManualEmailVerificationStatus(), {
    active: true,
    step: 4,
    tabId: 12,
    reason: 'pending',
    startedAt: 1600000000000,
  });
  assert.deepEqual(broadcasts.at(-1), coordinator.getManualEmailVerificationStatus());
  assert.equal(resumeCalls.length, 0);
});

test('all configured terminal states are accepted for their matching steps', async () => {
  for (const pageState of ['profile', 'passkey', 'home', 'already_verified']) {
    const { coordinator } = createHarness();
    const waitPromise = coordinator.waitForManualEmailVerification({ step: 4, tabId: 9, reason: pageState });
    assert.equal(await coordinator.completeManualEmailVerification({ step: 4, tabId: 9, pageState: { state: pageState } }), true);
    assert.deepEqual(await waitPromise, { step: 4, tabId: 9, pageState });
  }

  for (const pageState of ['new_password', 'already_verified']) {
    const { coordinator } = createHarness();
    const waitPromise = coordinator.waitForManualEmailVerification({ step: 6, tabId: 9, reason: pageState });
    assert.equal(await coordinator.completeManualEmailVerification({ step: 6, tabId: 9, pageState: { state: pageState } }), true);
    assert.deepEqual(await waitPromise, { step: 6, tabId: 9, pageState });
  }
});

test('wait does not broadcast or expose active status until persistence succeeds', async () => {
  const factory = loadCoordinatorFactory();
  const persisted = createDeferred();
  const broadcasts = [];
  const state = {
    manualEmailVerification: { active: false, step: 0, tabId: 0, reason: '', startedAt: 0 },
  };
  const coordinator = factory({
    getState: () => state,
    setState: async (patch) => {
      await persisted.promise;
      Object.assign(state, patch);
    },
    broadcast: (payload) => broadcasts.push(payload),
    resumeAutoRun: async () => {},
    now: () => 1700000000000,
  });

  const waitPromise = coordinator.waitForManualEmailVerification({
    step: 4,
    tabId: 77,
    reason: 'deferred storage',
  });

  assert.deepEqual(coordinator.getManualEmailVerificationStatus(), {
    active: false,
    step: 0,
    tabId: 0,
    reason: '',
    startedAt: 0,
  });
  assert.equal(broadcasts.length, 0);

  persisted.resolve();
  await flushAsync();

  assert.deepEqual(state.manualEmailVerification, {
    active: true,
    step: 4,
    tabId: 77,
    reason: 'deferred storage',
    startedAt: 1700000000000,
  });
  assert.deepEqual(coordinator.getManualEmailVerificationStatus(), state.manualEmailVerification);
  assert.deepEqual(broadcasts.at(-1), state.manualEmailVerification);

  await coordinator.cancelManualEmailVerification('cleanup');
  await assert.rejects(waitPromise, /cleanup/);
});

test('wait persistence rejection rejects the waiter without an unhandled rejection', async () => {
  const factory = loadCoordinatorFactory();
  const storageFailure = new Error('manual storage failed');
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const coordinator = factory({
    getState: () => ({ manualEmailVerification: { active: false, step: 0, tabId: 0, reason: '', startedAt: 0 } }),
    setState: async () => {
      throw storageFailure;
    },
    broadcast: () => {},
    resumeAutoRun: async () => {},
    now: () => 1700000000000,
  });

  try {
    const waitPromise = coordinator.waitForManualEmailVerification({ step: 4, tabId: 78, reason: 'fail storage' });

    await rejectsWithin(waitPromise, /manual storage failed/);
    await flushAsync();

    assert.equal(unhandled.length, 0);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('overlapping waits cannot let an older deferred write overwrite the newer pending record', async () => {
  const factory = loadCoordinatorFactory();
  const firstWrite = createDeferred();
  const secondWrite = createDeferred();
  const state = {
    manualEmailVerification: { active: false, step: 0, tabId: 0, reason: '', startedAt: 0 },
  };
  const writes = [];
  const coordinator = factory({
    getState: () => state,
    setState: async (patch) => {
      writes.push(patch);
      if (patch.manualEmailVerification.step === 4) {
        await firstWrite.promise;
      } else {
        await secondWrite.promise;
      }
      Object.assign(state, patch);
    },
    broadcast: () => {},
    resumeAutoRun: async () => {},
    now: () => 1700000000000 + writes.length,
  });

  const firstWait = coordinator.waitForManualEmailVerification({ step: 4, tabId: 90, reason: 'first' });
  const secondWait = coordinator.waitForManualEmailVerification({ step: 6, tabId: 91, reason: 'second' });

  await assert.rejects(firstWait, /replaced by a newer manual email verification wait/i);

  secondWrite.resolve();
  await flushAsync();

  firstWrite.resolve();
  await flushAsync();

  assert.deepEqual(state.manualEmailVerification, {
    active: true,
    step: 6,
    tabId: 91,
    reason: 'second',
    startedAt: 1700000000000,
  });

  await coordinator.cancelManualEmailVerification('cleanup');
  await assert.rejects(secondWait, /cleanup/);
});
