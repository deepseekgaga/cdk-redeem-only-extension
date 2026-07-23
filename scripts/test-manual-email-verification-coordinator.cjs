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

test('wait persists the exact active manual email verification record and returns a cloned status', async () => {
  const { coordinator, state, broadcasts } = createHarness();

  const waitPromise = coordinator.waitForManualEmailVerification({
    step: 4,
    tabId: 123,
    reason: 'manual checkpoint',
  });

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
