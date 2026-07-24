(function attachStep4VerificationSubmitBudget(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.MultiPageStep4VerificationSubmitBudget = api;
})(typeof self !== 'undefined' ? self : globalThis, function createStep4VerificationSubmitBudgetModule() {
  const DEFAULT_LIMIT = 2;

  function normalizeEmail(value = '') {
    return String(value || '').trim().toLowerCase();
  }

  function resolveEmail(state = {}) {
    const identifierType = String(state?.accountIdentifierType || '').trim().toLowerCase();
    return normalizeEmail(
      state?.email
      || state?.registrationEmailState?.current
      || (identifierType === 'email' ? state?.accountIdentifier : '')
    );
  }

  function createStep4VerificationSubmitBudget(options = {}) {
    const getState = options.getState;
    const setState = options.setState;
    const limit = Math.max(1, Math.floor(Number(options.limit) || DEFAULT_LIMIT));

    async function getSnapshot(verificationState = {}) {
      const latestState = typeof getState === 'function'
        ? await getState().catch(() => null)
        : null;
      const state = latestState && typeof latestState === 'object'
        ? { ...verificationState, ...latestState }
        : verificationState;
      const email = resolveEmail(state);
      const risk = state?.step4VerificationRisk && typeof state.step4VerificationRisk === 'object'
        ? state.step4VerificationRisk
        : {};
      return {
        email,
        risk,
        sameEmail: Boolean(email && normalizeEmail(risk.email) === email),
      };
    }

    function getSubmitCount(snapshot = {}) {
      return snapshot.sameEmail
        ? Math.max(0, Math.floor(Number(snapshot.risk?.submitCount) || 0))
        : 0;
    }

    function buildLimitFallback(submitCount = limit) {
      return {
        handled: true,
        manualFallbackRequired: true,
        reason: 'automatic_submit_limit',
        step4SubmitCount: Math.max(0, Math.floor(Number(submitCount) || 0)),
      };
    }

    async function getLimitFallback(verificationState = {}) {
      const snapshot = await getSnapshot(verificationState);
      const submitCount = getSubmitCount(snapshot);
      return submitCount >= limit ? buildLimitFallback(submitCount) : null;
    }

    async function reserve(verificationState = {}) {
      const snapshot = await getSnapshot(verificationState);
      const submitCount = getSubmitCount(snapshot);
      if (!snapshot.email || submitCount >= limit || typeof setState !== 'function') {
        return { allowed: false, email: snapshot.email, submitCount };
      }
      const risk = {
        email: snapshot.email,
        submitCount: submitCount + 1,
        manualUsed: snapshot.sameEmail && snapshot.risk?.manualUsed === true,
      };
      await setState({ step4VerificationRisk: risk });
      return { allowed: true, ...risk };
    }

    async function submit(config = {}) {
      const maxReplayAttempts = Math.max(0, Math.floor(Number(config.maxReplayAttempts) || 0));
      for (let replayAttempt = 0; replayAttempt <= maxReplayAttempts; replayAttempt += 1) {
        const reservation = await reserve(config.verificationState || {});
        if (!reservation.allowed) return buildLimitFallback(reservation.submitCount);
        let response = null;
        try {
          response = await config.send();
        } catch (error) {
          if (config.isRetryableTransportError?.(error)) {
            const recovered = await config.recover?.();
            if (recovered) return { ...recovered, step4SubmitCount: reservation.submitCount };
            if (reservation.submitCount >= limit) return buildLimitFallback(reservation.submitCount);
            if (replayAttempt < maxReplayAttempts) {
              await config.onTransportReplay?.({ replayAttempt, reservation });
              continue;
            }
          }
          throw error;
        }
        if (response?.error) throw new Error(response.error);
        if (!config.isPending?.(response)) return { ...(response || {}), step4SubmitCount: reservation.submitCount };
        const recovered = await config.recover?.();
        if (recovered) return { ...recovered, step4SubmitCount: reservation.submitCount };
        if (reservation.submitCount >= limit) return buildLimitFallback(reservation.submitCount);
        if (replayAttempt < maxReplayAttempts) {
          await config.onReplay?.({ replayAttempt, reservation });
          continue;
        }
        return { ...(response || {}), step4SubmitCount: reservation.submitCount };
      }
      return {};
    }

    return {
      limit,
      buildLimitFallback,
      getLimitFallback,
      isLimitReached: (result = {}) => Number(result.step4SubmitCount) >= limit,
      submit,
    };
  }

  return { createStep4VerificationSubmitBudget };
});
