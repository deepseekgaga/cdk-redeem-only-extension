(function attachManualEmailVerificationCoordinator(root) {
  const CLEAR_STATUS = Object.freeze({
    active: false,
    step: 0,
    tabId: 0,
    reason: '',
    startedAt: 0,
  });
  const STEP_TERMINAL_STATES = Object.freeze({
    4: new Set(['profile', 'passkey', 'home', 'already_verified']),
    6: new Set(['new_password', 'already_verified']),
  });
  const CHATGPT_HOME_HOSTS = new Set(['chatgpt.com', 'www.chatgpt.com', 'chat.openai.com']);
  const AUTH_HOSTS = new Set(['auth.openai.com', 'auth0.openai.com', 'accounts.openai.com']);

  function cloneStatus(status) {
    return {
      active: Boolean(status?.active),
      step: Number(status?.step) || 0,
      tabId: Number(status?.tabId) || 0,
      reason: String(status?.reason || ''),
      startedAt: Number(status?.startedAt) || 0,
    };
  }

  function clearStatus() {
    return { ...CLEAR_STATUS };
  }

  function normalizePositiveInteger(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
  }

  function normalizeStep(value) {
    const step = normalizePositiveInteger(value);
    return step === 4 || step === 6 ? step : 0;
  }

  function normalizePageState(pageState) {
    if (typeof pageState === 'string') {
      return pageState.trim();
    }
    if (pageState && typeof pageState === 'object') {
      return String(pageState.state || pageState.pageState || pageState.status || '').trim();
    }
    return '';
  }

  function isTerminalPageState(step, pageState) {
    const terminalStates = STEP_TERMINAL_STATES[step];
    return Boolean(terminalStates && terminalStates.has(pageState));
  }

  function detectManualEmailVerificationTerminalPageState(step, rawUrl = '') {
    const normalizedStep = normalizeStep(step);
    const url = String(rawUrl || '').trim();
    if (!normalizedStep || !url) {
      return '';
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return '';
    }

    const host = String(parsed.hostname || '').toLowerCase();
    const path = String(parsed.pathname || '');
    if (normalizedStep === 4 && CHATGPT_HOME_HOSTS.has(host)) {
      if (/^\/(?:auth|create-account|email-verification|log-in|login)(?:[/?#]|$)/i.test(path)) {
        return '';
      }
      return 'home';
    }
    if (normalizedStep === 6 && AUTH_HOSTS.has(host) && /\/reset-password\/new-password(?:[/?#]|$)/i.test(path)) {
      return 'new_password';
    }
    return '';
  }

  function createCancellationError(reason) {
    const suffix = reason ? `: ${String(reason)}` : '';
    const error = new Error(`Manual email verification cancelled${suffix}`);
    error.name = 'ManualEmailVerificationCancelledError';
    error.code = 'MANUAL_EMAIL_VERIFICATION_CANCELLED';
    error.isStopError = true;
    return error;
  }

  function settleRejected(waiter, error) {
    if (!waiter) {
      return;
    }
    setTimeout(() => waiter.reject(error), 0);
  }

  function createManualEmailVerificationCoordinator(context = {}) {
    const getState = typeof context.getState === 'function' ? context.getState : () => ({});
    const setState = typeof context.setState === 'function' ? context.setState : async () => {};
    const broadcast = typeof context.broadcast === 'function' ? context.broadcast : () => {};
    const resumeAutoRun = typeof context.resumeAutoRun === 'function' ? context.resumeAutoRun : async () => {};
    const now = typeof context.now === 'function' ? context.now : () => Date.now();
    let waiter = null;
    let lastKnownStatus = clearStatus();
    let persistenceChain = Promise.resolve();
    let completionChain = Promise.resolve();
    let persistenceGeneration = 0;

    function getPersistedStatusFromSnapshot(snapshot) {
      return cloneStatus(snapshot?.manualEmailVerification || CLEAR_STATUS);
    }

    async function readPersistedStatus() {
      lastKnownStatus = getPersistedStatusFromSnapshot(await getState());
      return { ...lastKnownStatus };
    }

    function getManualEmailVerificationStatus() {
      let snapshot = null;
      try {
        snapshot = getState();
      } catch (_error) {
        return { ...lastKnownStatus };
      }
      if (snapshot && typeof snapshot.then === 'function') {
        snapshot.then((resolvedSnapshot) => {
          lastKnownStatus = getPersistedStatusFromSnapshot(resolvedSnapshot);
        }, () => {});
      } else if (snapshot) {
        lastKnownStatus = getPersistedStatusFromSnapshot(snapshot);
      }
      return { ...lastKnownStatus };
    }

    function persistStatus(status, generation) {
      const nextStatus = cloneStatus(status);
      const writeTask = persistenceChain.then(async () => {
        if (generation !== persistenceGeneration) {
          return null;
        }
        await setState({ manualEmailVerification: nextStatus });
        if (generation !== persistenceGeneration) {
          return null;
        }
        lastKnownStatus = { ...nextStatus };
        broadcast({ ...nextStatus });
        return nextStatus;
      });
      persistenceChain = writeTask.catch(() => {});
      return writeTask;
    }

    async function clearPersistedStatus(generation) {
      return persistStatus(clearStatus(), generation);
    }

    function waitForManualEmailVerification(options = {}) {
      if (waiter) {
        const previousWaiter = waiter;
        waiter = null;
        settleRejected(previousWaiter, createCancellationError('replaced by a newer manual email verification wait'));
      }

      const generation = persistenceGeneration + 1;
      persistenceGeneration = generation;
      const status = {
        active: true,
        step: normalizeStep(options.step),
        tabId: normalizePositiveInteger(options.tabId),
        reason: String(options.reason || ''),
        startedAt: normalizePositiveInteger(now()),
      };

      const promise = new Promise((resolve, reject) => {
        waiter = { step: status.step, tabId: status.tabId, generation, resolve, reject };
      });
      persistStatus(status, generation).catch((error) => {
        if (waiter && waiter.generation === generation) {
          const activeWaiter = waiter;
          waiter = null;
          activeWaiter.reject(error);
        }
      });
      return promise;
    }

    async function completeManualEmailVerificationInternal(options = {}) {
      const step = normalizeStep(options.step);
      const tabId = normalizePositiveInteger(options.tabId);
      const pageState = normalizePageState(options.pageState);
      const pendingStatus = await readPersistedStatus();

      if (
        !pendingStatus.active
        || pendingStatus.step !== step
        || pendingStatus.tabId !== tabId
        || !isTerminalPageState(step, pageState)
      ) {
        return false;
      }

      const activeWaiter = waiter;
      const hadLiveWaiter = Boolean(activeWaiter && activeWaiter.step === step && activeWaiter.tabId === tabId);
      if (activeWaiter && !hadLiveWaiter) {
        return false;
      }

      waiter = null;
      const generation = persistenceGeneration + 1;
      persistenceGeneration = generation;
      await clearPersistedStatus(generation);
      const completion = { step, tabId, pageState };
      if (hadLiveWaiter) {
        activeWaiter.resolve(completion);
      } else {
        await resumeAutoRun({
          reason: 'manual_email_verification_completed',
          step,
          tabId,
          pageState,
        });
      }
      return true;
    }

    function completeManualEmailVerification(options = {}) {
      const completionTask = completionChain.then(() => completeManualEmailVerificationInternal(options));
      completionChain = completionTask.catch(() => {});
      return completionTask;
    }

    async function cancelManualEmailVerification(reason = '') {
      const activeWaiter = waiter;
      waiter = null;
      const generation = persistenceGeneration + 1;
      persistenceGeneration = generation;
      await clearPersistedStatus(generation);
      settleRejected(activeWaiter, createCancellationError(reason));
      return true;
    }

    async function restorePendingManualEmailVerification() {
      const pendingStatus = await readPersistedStatus();
      if (pendingStatus.active) {
        broadcast({ ...pendingStatus });
      }
      return pendingStatus;
    }

    return {
      waitForManualEmailVerification,
      completeManualEmailVerification,
      cancelManualEmailVerification,
      getManualEmailVerificationStatus,
      restorePendingManualEmailVerification,
    };
  }

  root.createManualEmailVerificationCoordinator = createManualEmailVerificationCoordinator;
  root.detectManualEmailVerificationTerminalPageState = detectManualEmailVerificationTerminalPageState;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      createManualEmailVerificationCoordinator,
      detectManualEmailVerificationTerminalPageState,
    };
  }
})(typeof self !== 'undefined' ? self : globalThis);
