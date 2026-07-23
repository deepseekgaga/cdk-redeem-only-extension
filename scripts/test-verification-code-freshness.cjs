const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const MODULE_PATH = path.join(__dirname, '..', 'background', 'verification', 'code-freshness.js');

function loadFreshnessModule() {
  delete globalThis.CdkVerificationCodeFreshness;
  delete require.cache[MODULE_PATH];
  try {
    require(MODULE_PATH);
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND') {
      throw error;
    }
  }
  return globalThis.CdkVerificationCodeFreshness;
}

function getValidator() {
  const freshness = loadFreshnessModule();
  assert.equal(typeof freshness?.validateVerificationCodeFreshness, 'function');
  return freshness.validateVerificationCodeFreshness;
}

test('verification code freshness validator is exposed on the background global', () => {
  const freshness = loadFreshnessModule();

  assert.equal(typeof freshness?.validateVerificationCodeFreshness, 'function');
});

test('verification code freshness accepts timestamps at the maximum age and future skew boundaries', () => {
  const validateVerificationCodeFreshness = getValidator();
  const nowMs = Date.UTC(2026, 0, 1, 0, 3, 0);

  assert.deepEqual(
    validateVerificationCodeFreshness({ timestamp: nowMs - 180000, nowMs }),
    { ok: true, ageMs: 180000, reason: '' }
  );
  assert.deepEqual(
    validateVerificationCodeFreshness({ timestamp: new Date(nowMs + 60000).toISOString(), nowMs }),
    { ok: true, ageMs: -60000, reason: '' }
  );
});

test('verification code freshness rejects missing or invalid timestamps fail-closed', () => {
  const validateVerificationCodeFreshness = getValidator();

  for (const timestamp of [undefined, null, 0, '0', Number.NaN, 'not a timestamp']) {
    assert.deepEqual(
      validateVerificationCodeFreshness({ timestamp }),
      { ok: false, ageMs: null, reason: 'missing_timestamp' }
    );
  }
});

test('verification code freshness rejects explicitly untrusted timestamps', () => {
  const validateVerificationCodeFreshness = getValidator();

  assert.deepEqual(
    validateVerificationCodeFreshness({ timestamp: Date.UTC(2026, 0, 1), timestampTrusted: false }),
    { ok: false, ageMs: null, reason: 'untrusted_timestamp' }
  );
});

test('verification code freshness rejects stale and excessively future timestamps', () => {
  const validateVerificationCodeFreshness = getValidator();
  const nowMs = Date.UTC(2026, 0, 1, 0, 3, 0);

  assert.deepEqual(
    validateVerificationCodeFreshness({ timestamp: nowMs - 180001, nowMs }),
    { ok: false, ageMs: 180001, reason: 'stale_timestamp' }
  );
  assert.deepEqual(
    validateVerificationCodeFreshness({ timestamp: nowMs + 60001, nowMs }),
    { ok: false, ageMs: -60001, reason: 'future_timestamp' }
  );
});
