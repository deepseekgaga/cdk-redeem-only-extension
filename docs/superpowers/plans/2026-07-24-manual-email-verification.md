# Step 4/6 Manual Email Verification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent stale or untrusted mailbox codes from being submitted during primary registration Steps 4 and 6, while providing a durable manual-code fallback that hands control back to automation only after the user submits the page's existing form and a real page transition is detected.

**Architecture:** Add a small pure freshness policy and a background-owned manual-verification coordinator. Step 4 and Step 6 keep their current automatic retry/resend behavior, but validate provider timestamps before submission and enter the coordinator on manual mode, stale/missing timestamps, or terminal mailbox failure. A content module renders the auth-page warning and detects successful navigation; persisted background state lets the extension recover after Manifest V3 service-worker suspension.

**Tech Stack:** Chrome Extension Manifest V3, plain JavaScript, Chrome runtime/storage APIs, Node.js built-in test runner (`node:test`), existing sidepanel/content/background module patterns.

---

## File Structure

- `background/verification/code-freshness.js`: pure fail-closed receive-time validation for the three-minute window and one-minute future skew.
- `background/verification/manual-email-coordinator.js`: persisted pending state, in-memory waiters, completion/cancellation, and service-worker recovery signals.
- `content/manual-email-verification.js`: auth-page banner plus Step 4/6 post-submit transition detection; never reads or transmits the typed code.
- `sidepanel/manual-email-verification-status.js`: renders the synchronized waiting status without adding a second code input.
- Existing Step 4/6 executors: choose automatic versus manual flow and invoke the coordinator.
- Existing settings/bootstrap/router files: persist the checkbox and route start/complete/cancel/status messages.
- `scripts/test-*.cjs`: behavior-focused tests for every new boundary and both step integrations.

### Task 1: Verification-code freshness policy

**Files:**
- Create: `background/verification/code-freshness.js`
- Create: `scripts/test-verification-code-freshness.cjs`
- Modify: `background.js` import list near verification modules

- [ ] **Step 1: Write the failing freshness-policy tests**

Create a Node VM test that loads the browser-style module and asserts this public API:

```js
const result = api.validateVerificationCodeFreshness({
  receivedAt: now - 180_000,
  now,
});
assert.deepEqual(result, { ok: true, ageMs: 180_000, reason: '' });
```

Cover these independent cases: exactly three minutes old accepted; older than three minutes rejected as `stale`; exactly sixty seconds in the future accepted; farther in the future rejected as `future`; `0`, missing, `NaN`, and unparseable text rejected as `missing_timestamp`; ISO date text parsed; a result explicitly marked `timestampTrusted: false` rejected as `untrusted_timestamp`.

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/test-verification-code-freshness.cjs`

Expected: FAIL because `background/verification/code-freshness.js` or `validateVerificationCodeFreshness` does not exist.

- [ ] **Step 3: Implement the minimal pure module**

Expose the module through `globalThis.CdkVerificationCodeFreshness` and implement constants plus one validator:

```js
const MAX_AGE_MS = 3 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 60 * 1000;

function validateVerificationCodeFreshness({ receivedAt, timestampTrusted = true, now = Date.now() } = {}) {
  if (!timestampTrusted) return { ok: false, ageMs: null, reason: 'untrusted_timestamp' };
  const timestamp = typeof receivedAt === 'string' && receivedAt.trim()
    ? Date.parse(receivedAt)
    : Number(receivedAt);
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return { ok: false, ageMs: null, reason: 'missing_timestamp' };
  }
  const ageMs = Number(now) - timestamp;
  if (ageMs < -MAX_FUTURE_SKEW_MS) return { ok: false, ageMs, reason: 'future' };
  if (ageMs > MAX_AGE_MS) return { ok: false, ageMs, reason: 'stale' };
  return { ok: true, ageMs, reason: '' };
}
```

- [ ] **Step 4: Verify GREEN and syntax**

Run: `node --test scripts/test-verification-code-freshness.cjs`

Expected: all freshness cases PASS.

Run: `node --check background/verification/code-freshness.js`

Expected: exit 0.

- [ ] **Step 5: Commit the policy**

Use a Lore-format commit with intent `Reject mailbox codes whose receive time cannot be trusted` and `Tested: node --test scripts/test-verification-code-freshness.cjs`.

### Task 2: Durable manual-verification coordinator

**Files:**
- Create: `background/verification/manual-email-coordinator.js`
- Create: `scripts/test-manual-email-verification-coordinator.cjs`
- Modify: `background.js` import list and dependency wiring

- [ ] **Step 1: Write failing coordinator tests**

Load the factory in a VM with fake `getState`, `setState`, `broadcast`, and `resumeAutoRun` dependencies. Define the pending record exactly as:

```js
{
  active: true,
  step: 4,
  tabId: 17,
  reason: 'stale',
  startedAt: 1234,
}
```

Test that `waitForManualEmailVerification` persists and broadcasts this record; `completeManualEmailVerification` resolves a live waiter and clears state; completion without a live waiter clears state then calls `resumeAutoRun`; a mismatched step/tab completion is ignored; `cancelManualEmailVerification` rejects/settles the waiter and clears state; `getManualEmailVerificationStatus` returns a cloned record rather than the mutable storage object.

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/test-manual-email-verification-coordinator.cjs`

Expected: FAIL because the coordinator factory does not exist.

- [ ] **Step 3: Implement the coordinator factory**

Expose `globalThis.createManualEmailVerificationCoordinator`. Keep one in-memory waiter and use injected persistence/broadcast functions. The public surface is:

```js
{
  waitForManualEmailVerification({ step, tabId, reason }),
  completeManualEmailVerification({ step, tabId, pageState }),
  cancelManualEmailVerification(reason),
  getManualEmailVerificationStatus(),
  restorePendingManualEmailVerification(),
}
```

`completeManualEmailVerification` must only accept terminal states supplied by the content detector: Step 4 `profile`, `passkey`, `home`, or `already_verified`; Step 6 `new_password` or `already_verified`. It must never receive a code value.

- [ ] **Step 4: Verify GREEN and syntax**

Run: `node --test scripts/test-manual-email-verification-coordinator.cjs`

Expected: all coordinator lifecycle cases PASS.

Run: `node --check background/verification/manual-email-coordinator.js`

Expected: exit 0.

- [ ] **Step 5: Commit the coordinator**

Use a Lore-format commit with intent `Keep manual verification resumable across service-worker suspension`.

### Task 3: Persisted “人工接码” setting

**Files:**
- Modify: `background/bootstrap/settings-defaults.js`
- Modify: `background.js` setting normalization
- Modify: `sidepanel/sidepanel.html`
- Modify: `sidepanel/dom-bindings.js`
- Modify: `sidepanel/sidepanel-app-controller.js`
- Modify: `scripts/test-background-settings-defaults.cjs`
- Create: `scripts/test-manual-email-setting-wiring.cjs`

- [ ] **Step 1: Write failing setting tests**

Assert the default object contains `manualEmailVerificationEnabled: false`; the background boolean normalizer includes the key; the sidepanel HTML has checkbox id `manual-email-verification-enabled` and visible label `人工接码`; DOM bindings export `manualEmailVerificationEnabled`; settings state application assigns `.checked`; the save payload contains the boolean.

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/test-background-settings-defaults.cjs scripts/test-manual-email-setting-wiring.cjs`

Expected: FAIL on missing default/DOM/wiring.

- [ ] **Step 3: Add the minimum setting wiring**

Insert the checkbox immediately after the existing Step 4/6 code-wait setting:

```html
<label class="setting-checkbox-row" for="manual-email-verification-enabled">
  <input type="checkbox" id="manual-email-verification-enabled" />
  <span>人工接码</span>
</label>
```

Use the exact property `manualEmailVerificationEnabled` throughout defaults, normalization, apply-state, and save payload so existing import/export logic includes it automatically.

- [ ] **Step 4: Verify GREEN**

Run: `node --test scripts/test-background-settings-defaults.cjs scripts/test-manual-email-setting-wiring.cjs`

Expected: all setting tests PASS.

- [ ] **Step 5: Commit the setting**

Use a Lore-format commit with intent `Let operators choose manual registration code entry up front`.

### Task 4: Auth-page banner and transition detector

**Files:**
- Create: `content/manual-email-verification.js`
- Create: `scripts/test-manual-email-verification-content.cjs`
- Modify: `manifest.json`

- [ ] **Step 1: Write failing content tests**

Test pure/factory behavior with a small fake DOM and fake runtime. Required behavior: a pending state creates one non-blocking banner containing `需要人工取码`; repeated status messages do not duplicate it; clearing pending removes it; the module never queries or reads OTP input values; clicking `CONTINUE` while the verification page remains does not send completion; a subsequent Step 4 profile/passkey/home state sends `MANUAL_EMAIL_VERIFICATION_COMPLETE`; a subsequent Step 6 new-password state sends completion; invalid-code/still-verification states keep monitoring.

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/test-manual-email-verification-content.cjs`

Expected: FAIL because the content module and manifest entry do not exist.

- [ ] **Step 3: Implement the isolated content module**

Expose a factory for tests and auto-start it in the page. Listen for `MANUAL_EMAIL_VERIFICATION_STATUS`, request current state on startup, render a fixed warning banner with no input/button, and use DOM/page-state observation after the user's existing Continue click. Completion messages contain only `{ step, tabId, pageState }`.

- [ ] **Step 4: Register the module before the signup orchestrator**

Add `content/manual-email-verification.js` to the auth-domain content-script list in `manifest.json` after the page detector helpers and before `content/signup-page-orchestrator.js`.

- [ ] **Step 5: Verify GREEN and syntax**

Run: `node --test scripts/test-manual-email-verification-content.cjs`

Run: `node --check content/manual-email-verification.js`

Expected: all PASS / exit 0.

- [ ] **Step 6: Commit the content behavior**

Use a Lore-format commit with intent `Keep manual code entry on the real authentication form`.

### Task 5: Sidepanel synchronized waiting status

**Files:**
- Create: `sidepanel/manual-email-verification-status.js`
- Create: `scripts/test-sidepanel-manual-email-verification-status.cjs`
- Modify: `sidepanel/sidepanel.html`
- Modify: `sidepanel/dom-bindings.js`
- Modify: `sidepanel/sidepanel-app-controller.js`

- [ ] **Step 1: Write failing status-renderer tests**

Test that inactive state hides the row; Step 4 renders `第4步等待人工取码`; Step 6 renders `第6步等待人工取码`; stale/failed/manual reasons render a concise explanation; no code input or Continue button is created; clearing state hides and resets the status.

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/test-sidepanel-manual-email-verification-status.cjs`

Expected: FAIL because the renderer is missing.

- [ ] **Step 3: Implement and wire the status renderer**

Add a compact hidden status row near the existing status bar:

```html
<div id="manual-email-verification-status" class="auto-continue-bar" hidden>
  <span id="manual-email-verification-status-text"></span>
</div>
```

Route background status broadcasts to the small renderer from the existing sidepanel runtime-message path. Do not add an input or action button.

- [ ] **Step 4: Verify GREEN and syntax**

Run: `node --test scripts/test-sidepanel-manual-email-verification-status.cjs`

Run: `node --check sidepanel/manual-email-verification-status.js sidepanel/sidepanel-app-controller.js`

Expected: all PASS / exit 0.

- [ ] **Step 5: Commit the sidepanel status**

Use a Lore-format commit with intent `Show when automation is waiting for the operator's verification submission`.

### Task 6: Step 4 strict automatic fetch and manual fallback

**Files:**
- Modify: `background/verification/resend-controller.js`
- Modify: `background/verification-flow.js`
- Modify: `background/steps/fetch-signup-code.js`
- Modify: `background/bootstrap/signup-executor-registry.js`
- Create: `scripts/test-step4-manual-email-verification.cjs`

- [ ] **Step 1: Write failing Step 4 tests**

Build on the existing VM executor pattern. Assert: enabled manual setting skips provider polling/submission and calls the coordinator with `{ step: 4, reason: 'manual' }`; a fresh trusted code continues current submission; stale/missing/untrusted timestamps never reach `submitVerificationCode` and enter manual wait; terminal provider error/exhausted retries enters manual wait instead of returning a failed registration result; already-verified/profile/passkey/home re-entry completes without waiting.

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/test-step4-manual-email-verification.cjs`

Expected: FAIL because Step 4 has no manual policy/coordinator dependency.

- [ ] **Step 3: Add an optional pre-submit result validator**

Extend the shared verification resolver with an optional callback used only by primary Step 4:

```js
const validation = validateFetchedCodeResult?.(fetchResult);
if (validation && validation.ok === false) {
  return { success: false, manualFallbackRequired: true, reason: validation.reason };
}
```

Call it after the provider returns the candidate and before any content submission message. Preserve existing behavior when no callback is supplied.

- [ ] **Step 4: Integrate Step 4**

Read `manualEmailVerificationEnabled` from settings. In manual mode call `waitForManualEmailVerification` immediately. In automatic mode validate `emailTimestamp` plus `timestampTrusted !== false`; on rejected result or terminal automatic failure, call the same wait method. After the promise resolves, re-run the existing page-state preparation so already-verified/profile/passkey/home handling remains the source of truth.

- [ ] **Step 5: Verify GREEN and existing Step 4 regressions**

Run: `node --test scripts/test-step4-manual-email-verification.cjs scripts/test-step4-verification-input-recovery.cjs scripts/test-verification-flow-split.cjs`

Expected: all PASS.

- [ ] **Step 6: Commit Step 4 integration**

Use a Lore-format commit with intent `Prevent Step 4 from submitting stale registration codes`.

### Task 7: Step 6 strict automatic fetch and manual fallback

**Files:**
- Modify: `background/steps/set-gpt-password.js`
- Modify: `background/bootstrap/signup-executor-registry.js`
- Create: `scripts/test-step6-manual-email-verification.cjs`

- [ ] **Step 1: Write failing Step 6 tests**

Assert: manual setting skips `fetchVerificationCodeOnly` and calls the coordinator with `{ step: 6, reason: 'manual' }`; fresh trusted result reaches `SUBMIT_SET_GPT_PASSWORD_CODE`; stale/missing/untrusted results never send that message and enter manual wait; terminal fetch exhaustion/error enters manual wait; invalid code does not complete the waiter; new-password/already-verified re-entry proceeds to the existing password submission flow.

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/test-step6-manual-email-verification.cjs`

Expected: FAIL because Step 6 does not validate receive time or use the coordinator.

- [ ] **Step 3: Integrate Step 6 before submission**

Validate the `fetchVerificationCodeOnly` result immediately before `SUBMIT_SET_GPT_PASSWORD_CODE`. Use the same policy and coordinator as Step 4. After manual completion, loop through the existing `GET_SET_GPT_PASSWORD_PAGE_STATE` logic so only `new_password`/already-verified state advances.

- [ ] **Step 4: Verify GREEN and existing Step 6 regressions**

Run: `node --test scripts/test-step6-manual-email-verification.cjs scripts/test-set-gpt-password-resend.cjs`

Expected: all PASS.

- [ ] **Step 5: Commit Step 6 integration**

Use a Lore-format commit with intent `Prevent Step 6 from submitting stale password-setup codes`.

### Task 8: Runtime routing, stop cleanup, and MV3 recovery

**Files:**
- Modify: `background.js`
- Modify: `sidepanel/runtime-message-controller.js` if that is the established status routing boundary
- Create: `scripts/test-manual-email-verification-runtime.cjs`

- [ ] **Step 1: Write failing runtime tests**

Assert routing for `GET_MANUAL_EMAIL_VERIFICATION_STATUS` and `MANUAL_EMAIL_VERIFICATION_COMPLETE`; content completion wakes and resolves a live waiter; a persisted pending record with no waiter clears then calls the existing `resumeAutoRun`; stop/cancel clears pending state and broadcasts inactive status; auto-run restart sees the unfinished node rather than marking it completed; messages contain no `code` field.

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/test-manual-email-verification-runtime.cjs`

Expected: FAIL because runtime routes and stop cleanup do not exist.

- [ ] **Step 3: Wire the coordinator into background lifecycle**

Instantiate it after auto-run state helpers are available, route status/completion messages, invoke cancellation from the existing Stop path, and restore/broadcast any persisted pending record during startup. If completion arrives after service-worker restart, call the existing resume entry point so the current unfinished workflow node is re-entered.

- [ ] **Step 4: Verify GREEN and syntax**

Run: `node --test scripts/test-manual-email-verification-runtime.cjs`

Run: `node --check background.js`

Expected: PASS / exit 0.

- [ ] **Step 5: Commit runtime recovery**

Use a Lore-format commit with intent `Resume registration after manual verification even when the worker restarts`.

### Task 9: Full verification, review, and delivery

**Files:**
- Review all modified files
- Update the design/plan checkboxes only if repository conventions require it

- [ ] **Step 1: Run targeted tests**

Run:

```powershell
node --test scripts/test-verification-code-freshness.cjs scripts/test-manual-email-verification-coordinator.cjs scripts/test-manual-email-setting-wiring.cjs scripts/test-manual-email-verification-content.cjs scripts/test-sidepanel-manual-email-verification-status.cjs scripts/test-step4-manual-email-verification.cjs scripts/test-step6-manual-email-verification.cjs scripts/test-manual-email-verification-runtime.cjs
```

Expected: zero failures.

- [ ] **Step 2: Run the complete automated suite**

Run: `node --test scripts/test-*.cjs`

Expected: zero failures.

- [ ] **Step 3: Run syntax and smoke verification**

Run:

```powershell
node --check background.js
node --check background/verification/code-freshness.js
node --check background/verification/manual-email-coordinator.js
node --check background/verification/resend-controller.js
node --check background/steps/fetch-signup-code.js
node --check background/steps/set-gpt-password.js
node --check content/manual-email-verification.js
node --check sidepanel/manual-email-verification-status.js
node --check sidepanel/sidepanel-app-controller.js
node scripts/audit-smoke-tests.mjs
```

Expected: syntax checks exit 0. Smoke output must introduce no new failure beyond the documented baseline size guards for `sidepanel/sidepanel-app-controller.js` and `background/steps/upi-redeem/free-entry.js`.

- [ ] **Step 4: Inspect the final diff and security properties**

Run: `git diff --check` and `git diff --stat b78fd30...HEAD`.

Confirm manually from the diff: no OTP value is read/logged/stored/sent; only Steps 4/6 use the policy; secondary membership/login email OTP is unchanged; rejected timestamps cannot reach a submit message; Stop clears pending state.

- [ ] **Step 5: Commit any final integration-only adjustments**

Use a Lore-format commit whose `Tested:` trailers list the fresh full-suite and syntax commands, and whose `Not-tested:` trailer records that real provider/auth-domain interaction still requires the user's isolated environment.

- [ ] **Step 6: Sync verified commits to the requested Desktop repository**

Fast-forward or cherry-pick the verified branch into `C:\Users\HE\Desktop\小桥 AUTH 群\cdk-redeem-only-PRO`, then rerun `git status --short --branch`, the targeted tests, and syntax checks from that exact path. Do not claim completion until the Desktop repository contains the commits and the fresh verification evidence is read.
