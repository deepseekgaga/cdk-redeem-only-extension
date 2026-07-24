# Step 4 Risk Forces Step 6 Manual Verification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cap Step 4 at two actual automatic verification-code submissions per email, switch the second failed/ambiguous attempt to manual verification, and force Step 6 manual verification when Step 4 used two submissions or manual recovery.

**Architecture:** Keep one runtime-only `step4VerificationRisk` record in session state. The shared verification resend controller delegates reservation and retry-budget bookkeeping to `background/verification/step4-submit-budget.js`, which counts each Step 4 `FILL_CODE` send before transport, blocks any third send, and returns a manual-fallback result that both custom and standard mailbox resolvers propagate. The Step 4 executor marks all manual paths, while the Step 6 executor checks the same-email risk record before touching mailbox automation.

**Tech Stack:** Chrome MV3 background scripts, browser-global JavaScript modules, Node.js `node:test`, CommonJS test harnesses.

---

### Task 1: Lock the Step 4 two-submission boundary with failing controller tests

**Files:**
- Create: `scripts/test-step4-verification-submit-limit.cjs`
- Test: `background/verification/resend-controller.js`

- [ ] **Step 1: Add a stateful controller harness and a failing test for two actual sends**

Create a focused harness that keeps mutable session state and records `FILL_CODE`, resend, fetch, and state-update calls. The first regression test must submit two invalid codes through `resolveCustomEmailVerificationStep(4, ...)` and assert that the second rejection returns manual fallback without resend, mailbox fetch, or a third `FILL_CODE`:

```js
test('custom Step 4 allows two sends then returns manual fallback without a third fetch or resend', async () => {
  const harness = createHarness({
    fetchedCodes: ['111111', '222222', '333333'],
    submitResults: [
      { invalidCode: true, errorText: 'Incorrect code' },
      { invalidCode: true, errorText: 'Incorrect code' },
    ],
  });

  const result = await harness.controller.resolveCustomEmailVerificationStep(4, {
    email: 'User@Example.com',
  }, { maxSubmitAttempts: 5 });

  assert.equal(result.manualFallbackRequired, true);
  assert.equal(result.reason, 'automatic_submit_limit');
  assert.equal(harness.calls.fillCodes.length, 2);
  assert.deepEqual(harness.calls.fetchedCodes, ['111111', '222222']);
  assert.equal(harness.calls.resends.length, 1);
  assert.deepEqual(harness.state.step4VerificationRisk, {
    email: 'user@example.com',
    submitCount: 2,
    manualUsed: false,
  });
});
```

- [ ] **Step 2: Add a failing same-code replay test**

Configure `STEP4_STUCK_VERIFICATION_RESUBMIT_LIMIT` above zero and return an ambiguous pending result from the content-script send. Assert that two replay sends consume the full allowance and the controller returns manual fallback instead of sending a third time:

```js
test('ambiguous same-code replay consumes the two-send allowance', async () => {
  const harness = createHarness({
    replayLimit: 3,
    submitResults: [{ success: false }, { success: false }],
  });

  const result = await harness.controller.submitVerificationCode(4, '111111', {
    verificationState: { email: 'user@example.com' },
  });

  assert.equal(result.manualFallbackRequired, true);
  assert.equal(result.reason, 'automatic_submit_limit');
  assert.equal(harness.calls.fillCodes.length, 2);
  assert.equal(harness.state.step4VerificationRisk.submitCount, 2);
});
```

- [ ] **Step 3: Add failing standard-provider and polling-count tests**

Test the standard resolver with two invalid submissions and assert one resend followed by manual fallback. Add a separate case where mailbox polling retries before the first code is returned and assert `submitCount` remains zero until the first `FILL_CODE` send:

```js
test('standard Step 4 stops after the second rejected submission', async () => {
  const harness = createHarness({
    pollCodes: ['111111', '222222', '333333'],
    submitResults: [
      { invalidCode: true, errorText: 'Incorrect code' },
      { invalidCode: true, errorText: 'Incorrect code' },
    ],
  });

  const result = await harness.controller.resolveVerificationStep(
    4,
    { email: 'user@example.com' },
    { provider: 'hotmail', label: 'Hotmail' },
    { maxResendRequests: 5 }
  );

  assert.equal(result.manualFallbackRequired, true);
  assert.equal(harness.calls.fillCodes.length, 2);
  assert.equal(harness.calls.resends.length, 1);
});

test('mailbox polling does not consume a Step 4 submission', async () => {
  const harness = createHarness({ pollFailuresBeforeCode: 2 });
  await harness.controller.resolveVerificationStep(
    4,
    { email: 'user@example.com' },
    { provider: 'hotmail', label: 'Hotmail' }
  );

  assert.equal(harness.calls.fillCodes.length, 1);
  assert.equal(harness.state.step4VerificationRisk.submitCount, 1);
});
```

- [ ] **Step 4: Run the focused test and verify RED**

Run:

```powershell
node --test scripts/test-step4-verification-submit-limit.cjs
```

Expected: FAIL because Step 4 currently performs more than two sends and does not return `automatic_submit_limit`.

- [ ] **Step 5: Commit the failing regression tests**

```powershell
git add scripts/test-step4-verification-submit-limit.cjs
git commit -m "Expose the unsafe third registration verification attempt" -m "Tested: node --test scripts/test-step4-verification-submit-limit.cjs (expected RED)"
```

### Task 2: Implement the Step 4 submission reservation and hard stop

**Files:**
- Create: `background/verification/step4-submit-budget.js`
- Modify: `background/verification/resend-controller.js:8-50`
- Modify: `background/verification/resend-controller.js:1267-1516`
- Modify: `background/verification/resend-controller.js:1546-1715`
- Modify: `background/verification/resend-controller.js:1772-1948`
- Test: `scripts/test-step4-verification-submit-limit.cjs`

- [ ] **Step 1: Add normalized risk helpers inside the resend controller**

Add a fixed two-send constant and internal helpers that merge the supplied verification state with the latest session state, resolve the current email, read the matching risk record, and reserve one send before transport:

```js
const STEP4_AUTOMATIC_SUBMIT_LIMIT = 2;

function normalizeVerificationEmail(value = '') {
  return String(value || '').trim().toLowerCase();
}

function resolveStep4VerificationEmail(state = {}) {
  return normalizeVerificationEmail(
    state.email
    || state.registrationEmailState?.current
    || (String(state.accountIdentifierType || '').toLowerCase() === 'email' ? state.accountIdentifier : '')
  );
}

async function getStep4RiskSnapshot(verificationState = {}) {
  const latestState = typeof getState === 'function'
    ? await getState().catch(() => null)
    : null;
  const mergedState = latestState && typeof latestState === 'object'
    ? { ...verificationState, ...latestState }
    : verificationState;
  const email = resolveStep4VerificationEmail(mergedState);
  const risk = mergedState.step4VerificationRisk && typeof mergedState.step4VerificationRisk === 'object'
    ? mergedState.step4VerificationRisk
    : {};
  const sameEmail = Boolean(email && normalizeVerificationEmail(risk.email) === email);
  return { email, risk, sameEmail };
}

async function reserveStep4AutomaticSubmit(verificationState = {}) {
  const snapshot = await getStep4RiskSnapshot(verificationState);
  const submitCount = snapshot.sameEmail
    ? Math.max(0, Math.floor(Number(snapshot.risk.submitCount) || 0))
    : 0;
  if (!snapshot.email || submitCount >= STEP4_AUTOMATIC_SUBMIT_LIMIT) {
    return { allowed: false, email: snapshot.email, submitCount };
  }
  const nextRisk = {
    email: snapshot.email,
    submitCount: submitCount + 1,
    manualUsed: snapshot.sameEmail && snapshot.risk.manualUsed === true,
  };
  await setState({ step4VerificationRisk: nextRisk });
  return { allowed: true, ...nextRisk };
}
```

- [ ] **Step 2: Reserve immediately before every Step 4 `FILL_CODE` send**

Wrap the actual content-script send in `sendStep4VerificationCode()`. If reservation is denied, return a manual-fallback result. Attach `step4SubmitCount` to every success, rejection, recovery, and ambiguous result so outer resolvers can make the same decision:

```js
const buildStep4SubmitLimitFallback = (submitCount = STEP4_AUTOMATIC_SUBMIT_LIMIT) => ({
  handled: true,
  manualFallbackRequired: true,
  reason: 'automatic_submit_limit',
  step4SubmitCount: submitCount,
});

const reservation = await reserveStep4AutomaticSubmit(options.verificationState || {});
if (!reservation.allowed) {
  return buildStep4SubmitLimitFallback(reservation.submitCount);
}

response = await sendToContentScriptResilient('signup-page', message, sendOptions);
response = { ...(response || {}), step4SubmitCount: reservation.submitCount };
```

When a pending/transport-uncertain result has consumed the second send, return `buildStep4SubmitLimitFallback(2)` before any replay. A first uncertain send may use the existing replay path once; the reservation blocks all later sends.

- [ ] **Step 3: Propagate the hard stop through both mailbox resolvers**

Pass the current attempt state into `submitVerificationCode` and return manual fallback before invalid-code resend logic:

```js
const submitResult = await submitVerificationCode(step, result.code, {
  ...options,
  verificationState: attemptState,
});
if (submitResult.manualFallbackRequired) {
  return submitResult;
}
if (step === 4 && submitResult.invalidCode && submitResult.step4SubmitCount >= STEP4_AUTOMATIC_SUBMIT_LIMIT) {
  return buildStep4SubmitLimitFallback(submitResult.step4SubmitCount);
}
```

For the standard resolver, use `{ ...options, verificationState: state }`. Before initial resends or mailbox fetching, read the matching risk state and return manual fallback if the count is already two, so a resumed flow cannot fetch or resend after the limit.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run:

```powershell
node --test scripts/test-step4-verification-submit-limit.cjs
```

Expected: PASS with exactly two `FILL_CODE` calls and no post-limit resend/fetch.

- [ ] **Step 5: Run existing Step 4 regression tests**

Run:

```powershell
node --test scripts/test-step4-manual-email-verification.cjs scripts/test-step4-verification-input-recovery.cjs
```

Expected: PASS.

- [ ] **Step 6: Commit the controller implementation**

```powershell
git add background/verification/resend-controller.js scripts/test-step4-verification-submit-limit.cjs
git commit -m "Conserve registration verification attempts before manual recovery" -m "Constraint: No third Step 4 FILL_CODE send is permitted" -m "Tested: focused Step 4 submit-limit and recovery tests"
```

### Task 3: Mark every Step 4 manual path in per-email runtime state

**Files:**
- Modify: `scripts/test-step4-manual-email-verification.cjs`
- Modify: `background/steps/fetch-signup-code.js:8-45`
- Modify: `background/steps/fetch-signup-code.js:234-254`
- Modify: `background/bootstrap/signup-executor-registry.js:162-199`

- [ ] **Step 1: Extend the Step 4 harness and write failing manual-marker tests**

Add mutable state and `calls.statePatches`, then assert the marker is written before the manual coordinator runs and preserves an existing same-email count:

```js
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
```

Update the registry test to supply `setState` and assert `step4Deps.setState === setState`.

- [ ] **Step 2: Run the Step 4 test and verify RED**

Run:

```powershell
node --test scripts/test-step4-manual-email-verification.cjs
```

Expected: FAIL because the executor does not yet receive or call `setState`.

- [ ] **Step 3: Implement manual risk marking**

Destructure `setState = async () => {}`. Add a helper that reloads the latest state, resolves the normalized current email with the existing Step 4 identity precedence, preserves only a matching-email count, and writes `manualUsed: true`:

```js
async function markStep4ManualVerificationUsed() {
  const latestState = typeof getState === 'function'
    ? await getState().catch(() => ({}))
    : {};
  const email = resolvePasswordAccountIdentity(latestState).email.trim().toLowerCase();
  if (!email) return;
  const risk = latestState.step4VerificationRisk || {};
  const sameEmail = String(risk.email || '').trim().toLowerCase() === email;
  await setState({
    step4VerificationRisk: {
      email,
      submitCount: sameEmail ? Math.max(0, Math.floor(Number(risk.submitCount) || 0)) : 0,
      manualUsed: true,
    },
  });
}
```

Call it at the beginning of `waitForManualStep4Verification()` before logging or invoking the manual coordinator. Pass `setState: deps.setState` into the Step 4 executor registry.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run:

```powershell
node --test scripts/test-step4-manual-email-verification.cjs
```

Expected: PASS.

- [ ] **Step 5: Commit the manual marker**

```powershell
git add scripts/test-step4-manual-email-verification.cjs background/steps/fetch-signup-code.js background/bootstrap/signup-executor-registry.js
git commit -m "Carry registration manual recovery into later verification" -m "Tested: node --test scripts/test-step4-manual-email-verification.cjs"
```

### Task 4: Force Step 6 manual verification for matching Step 4 risk

**Files:**
- Modify: `scripts/test-step6-manual-email-verification.cjs`
- Modify: `background/steps/set-gpt-password.js:139-156`
- Modify: `background/steps/set-gpt-password.js:1307-1330`

- [ ] **Step 1: Add failing Step 6 risk-routing tests**

Add cases for two submissions, manual use, different email, one safe submission, and already-open new-password page:

```js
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
  assert.equal(calls.fetched.length, 0);
  assert.equal(messageTypes(calls).includes('SUBMIT_SET_GPT_PASSWORD_CODE'), false);
  assert.equal(messageTypes(calls).includes('SET_GPT_PASSWORD'), true);
});
```

Repeat with `manualUsed: true` and `submitCount: 0`. Assert that another email and `{ submitCount: 1, manualUsed: false }` remain automatic. Set `prepareResult: { ready: true, alreadyOnNewPasswordPage: true }` and assert the risk record does not invoke manual verification because no code page exists.

- [ ] **Step 2: Run the Step 6 test and verify RED**

Run:

```powershell
node --test scripts/test-step6-manual-email-verification.cjs
```

Expected: FAIL because Step 6 currently checks only `manualEmailVerificationEnabled`.

- [ ] **Step 3: Implement the matching-email risk decision**

Add a helper near `resolveAccountEmail()`:

```js
function getMatchingStep4VerificationRisk(state = {}, email = '') {
  const normalizedEmail = normalizeEmail(email);
  const risk = state.step4VerificationRisk && typeof state.step4VerificationRisk === 'object'
    ? state.step4VerificationRisk
    : {};
  if (!normalizedEmail || normalizeEmail(risk.email) !== normalizedEmail) return null;
  return {
    email: normalizedEmail,
    submitCount: Math.max(0, Math.floor(Number(risk.submitCount) || 0)),
    manualUsed: risk.manualUsed === true,
  };
}
```

After refreshing `runtimeState` and only inside `!prepareResult?.alreadyOnNewPasswordPage`, compute the risk and route to the existing manual coordinator before `getMailConfig()`:

```js
const step4Risk = getMatchingStep4VerificationRisk(runtimeState, email);
const step4RiskRequiresManual = Boolean(
  step4Risk && (step4Risk.submitCount >= 2 || step4Risk.manualUsed)
);
if (runtimeState.manualEmailVerificationEnabled === true || step4RiskRequiresManual) {
  if (step4RiskRequiresManual) {
    await addStepLog(
      visibleStep,
      `设置 GPT 密码：步骤 4 已提交 ${step4Risk.submitCount} 次验证码${step4Risk.manualUsed ? '并使用过人工接码' : ''}，本步骤强制人工接码以避免触发次数限制。`,
      'warn'
    );
  }
  const reason = step4RiskRequiresManual ? 'step4_risk' : 'manual';
  const manualResult = await waitForManualStep6Verification(authTabId, visibleStep, reason);
  authTabId = manualResult.tabId || authTabId;
} else {
  const mail = typeof getMailConfig === 'function' ? getMailConfig(runtimeState) : null;
  if (mail?.error) {
    throw new Error(mail.error);
  }
  await prepareMailProviderForPolling(mail, runtimeState, visibleStep);
}
```

The remainder of the current automatic polling/submission block stays inside this `else` branch unchanged; the new decision must occur before the displayed `getMailConfig()` call.

- [ ] **Step 4: Run the focused test and verify GREEN**

Run:

```powershell
node --test scripts/test-step6-manual-email-verification.cjs
```

Expected: PASS.

- [ ] **Step 5: Commit Step 6 routing**

```powershell
git add scripts/test-step6-manual-email-verification.cjs background/steps/set-gpt-password.js
git commit -m "Protect password setup after risky registration verification" -m "Constraint: Matching Step 4 risk must bypass all Step 6 mailbox automation" -m "Tested: node --test scripts/test-step6-manual-email-verification.cjs"
```

### Task 5: Add default/reset state and prove per-email isolation

**Files:**
- Modify: `background.js:737-765`
- Modify: `background.js:1654-1690`
- Modify: `background.js:8981-9044`
- Modify: `scripts/test-step4-verification-submit-limit.cjs`
- Modify: `scripts/test-step6-manual-email-verification.cjs`

- [ ] **Step 1: Add failing default/reset assertions**

Read `background.js` as source text in the focused risk test and assert the empty default record exists and Step 4-or-earlier runtime resets clear it:

```js
test('background runtime defaults and Step 4 reset clear verification risk', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  assert.match(source, /step4VerificationRisk:\s*\{\s*email:\s*'',\s*submitCount:\s*0,\s*manualUsed:\s*false\s*\}/s);
  assert.match(source, /if \(step === 3 \|\| step === 4\)[\s\S]*step4VerificationRisk:\s*\{\s*email:\s*'',\s*submitCount:\s*0,\s*manualUsed:\s*false\s*\}/);
});
```

Keep the Step 6 different-email test from Task 4 as the behavioral proof that one account cannot force another into manual mode.

- [ ] **Step 2: Run focused tests and verify RED**

Run:

```powershell
node --test scripts/test-step4-verification-submit-limit.cjs scripts/test-step6-manual-email-verification.cjs
```

Expected: FAIL only on missing default/reset state.

- [ ] **Step 3: Add the runtime default and resets**

Add this record beside `lastSignupCode` in `DEFAULT_STATE`:

```js
step4VerificationRisk: {
  email: '',
  submitCount: 0,
  manualUsed: false,
},
```

Clear it when the current registration identity is invalidated and in the step reset branches for Steps 1-4. Do not clear it in Step 5/6 resets because Step 6 must retain the Step 4 risk for the same account.

- [ ] **Step 4: Run focused tests and verify GREEN**

Run:

```powershell
node --test scripts/test-step4-verification-submit-limit.cjs scripts/test-step4-manual-email-verification.cjs scripts/test-step6-manual-email-verification.cjs
```

Expected: PASS.

- [ ] **Step 5: Commit default/reset behavior**

```powershell
git add background.js scripts/test-step4-verification-submit-limit.cjs scripts/test-step6-manual-email-verification.cjs
git commit -m "Reset verification risk only when registration identity resets" -m "Directive: Preserve Step 4 risk through Step 6 for the same email" -m "Tested: focused Step 4 and Step 6 risk tests"
```

### Task 6: Full verification and final review

**Files:**
- Verify: all modified files

- [ ] **Step 1: Run syntax checks**

```powershell
node --check background/verification/resend-controller.js
node --check background/steps/fetch-signup-code.js
node --check background/steps/set-gpt-password.js
node --check background/bootstrap/signup-executor-registry.js
node --check background.js
```

Expected: all commands exit 0 with no output.

- [ ] **Step 2: Run focused verification tests**

```powershell
node --test scripts/test-step4-verification-submit-limit.cjs scripts/test-step4-manual-email-verification.cjs scripts/test-step4-verification-input-recovery.cjs scripts/test-step6-manual-email-verification.cjs scripts/test-signup-executor-registry.cjs
```

Expected: all tests pass.

- [ ] **Step 3: Run the complete regression suite**

```powershell
node --test scripts/test-*.cjs
```

Expected: at least the 380-test clean baseline plus the new risk tests, with zero failures.

- [ ] **Step 4: Inspect the final diff and run whitespace validation**

```powershell
git diff --check
git status --short
git diff --stat main...HEAD
git diff main...HEAD -- background/verification/resend-controller.js background/steps/fetch-signup-code.js background/steps/set-gpt-password.js background/bootstrap/signup-executor-registry.js background.js scripts/test-step4-verification-submit-limit.cjs scripts/test-step4-manual-email-verification.cjs scripts/test-step6-manual-email-verification.cjs
```

Expected: no whitespace errors; only planned files changed; no unrelated user edits overwritten.

- [ ] **Step 5: Commit any final test-only corrections using Lore trailers**

```powershell
git add background.js background/verification/resend-controller.js background/steps/fetch-signup-code.js background/steps/set-gpt-password.js background/bootstrap/signup-executor-registry.js scripts/test-step4-verification-submit-limit.cjs scripts/test-step4-manual-email-verification.cjs scripts/test-step6-manual-email-verification.cjs
git commit -m "Verify the registration attempt safety boundary" -m "Confidence: high" -m "Scope-risk: moderate" -m "Tested: syntax checks, focused verification tests, complete node test suite" -m "Not-tested: Live OpenAI/Cloudflare behavior is not exercised by the isolated test harness"
```
