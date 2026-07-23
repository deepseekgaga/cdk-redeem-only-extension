(function attachCdkVerificationCodeFreshness(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.CdkVerificationCodeFreshness = api;
})(typeof self !== 'undefined' ? self : globalThis, function createCdkVerificationCodeFreshnessModule() {
  const MAX_VERIFICATION_CODE_AGE_MS = 180000;
  const MAX_VERIFICATION_CODE_FUTURE_SKEW_MS = 60000;

  function parseReceivedAtMs(value) {
    if (typeof value === 'number') {
      return Number.isFinite(value) && value > 0 ? value : 0;
    }
    if (typeof value !== 'string') {
      return 0;
    }
    const text = value.trim();
    if (!text) {
      return 0;
    }
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) {
      return 0;
    }
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  function normalizeNow(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : Date.now();
  }

  function validateVerificationCodeFreshness(options = {}) {
    if (options?.timestampTrusted === false) {
      return { ok: false, ageMs: null, reason: 'untrusted_timestamp' };
    }

    const receivedAt = parseReceivedAtMs(options?.receivedAt);
    if (!(receivedAt > 0)) {
      return { ok: false, ageMs: null, reason: 'missing_timestamp' };
    }

    const ageMs = normalizeNow(options?.now) - receivedAt;
    if (ageMs > MAX_VERIFICATION_CODE_AGE_MS) {
      return { ok: false, ageMs, reason: 'stale_timestamp' };
    }
    if (ageMs < -MAX_VERIFICATION_CODE_FUTURE_SKEW_MS) {
      return { ok: false, ageMs, reason: 'future_timestamp' };
    }
    return { ok: true, ageMs, reason: '' };
  }

  return {
    MAX_VERIFICATION_CODE_AGE_MS,
    MAX_VERIFICATION_CODE_FUTURE_SKEW_MS,
    validateVerificationCodeFreshness,
  };
});
