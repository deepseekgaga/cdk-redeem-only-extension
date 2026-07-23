# Step 4/6 Manual Email Verification Design

## Goal

Prevent the primary registration workflow from automatically submitting stale or unverifiable email codes, while allowing a user to complete the existing verification form manually and letting automation resume after the page confirms success.

## Scope

This change applies only to the primary registration workflow:

- Step 4, `fetch-signup-code`
- Step 6, `set-gpt-password`

Secondary account-login verification in `background/membership/login-session-executor.js` remains unchanged.

## User Setting

Add a persisted side-panel toggle named `manualEmailVerificationEnabled` with the visible label `人工接码`.

- Default: `false`
- Placement: directly below the existing `第4/6步取码等待` setting
- Import/export: included through the existing persisted-settings pipeline
- When enabled: Step 4 and Step 6 skip automatic mailbox polling and enter manual verification immediately
- When disabled: automatic retrieval remains the default, with manual verification as the fail-closed fallback

## Verification Freshness Policy

Automatic code submission is allowed only when the selected mail result contains a trustworthy receive timestamp.

The policy uses millisecond timestamps rather than comparing only displayed minute values:

- Maximum age: 3 minutes (`180000` ms)
- Maximum future clock skew: 60 seconds (`60000` ms)
- Missing, zero, non-finite, or unparseable timestamps: reject
- Older than 3 minutes: reject
- More than 60 seconds in the future: reject
- Exactly on either accepted boundary: accept

The validator returns a structured result with an acceptance flag, normalized timestamp, age, and reason code. No rejected code is sent to the content script.

Reason codes:

- `manual_mode`
- `missing_timestamp`
- `invalid_timestamp`
- `stale_timestamp`
- `future_timestamp`
- `fetch_failed`

The shared verification controller receives an optional freshness callback. Step 4 enables it; all other callers keep existing behavior. Step 6 validates the result returned by `fetchVerificationCodeOnly` before sending `SUBMIT_SET_GPT_PASSWORD_CODE`.

## Automatic Failure Fallback

When manual mode is disabled, existing provider retries and resend behavior run first. The workflow enters manual verification instead of failing the registration round when:

- a candidate code violates the freshness policy;
- the provider returns no trustworthy receive time;
- mailbox polling exhausts its normal retry budget;
- the provider produces a terminal retrieval error for the current step.

The fallback never types the rejected or unverified code into the page.

## Manual Verification State

Persist a single runtime object named `manualEmailVerification`:

```js
{
  pending: true,
  nodeId: 'fetch-signup-code' | 'set-gpt-password',
  step: 4 | 6,
  email: 'user@example.test',
  reason: 'manual_mode' | 'missing_timestamp' | 'invalid_timestamp' |
    'stale_timestamp' | 'future_timestamp' | 'fetch_failed',
  startedAt: 0,
  authTabId: 0,
  lastObservedUrl: ''
}
```

The manually entered code is never read from the page, sent through extension messages, logged, or persisted.

There is no automatic timeout. The state remains pending until verification succeeds or the user stops the workflow.

## Page and Side-Panel Interaction

Use the approved dual-surface design:

1. The authentication page shows a non-blocking warning banner.
2. The side panel shows a synchronized `等待人工取码` status card.

Both surfaces include the step, target email, reason, and the instruction:

> 请在当前页面输入邮箱验证码，然后手动点击 CONTINUE。

The page banner must not cover or disable the website's verification input or submit button.

The side panel keeps the normal Stop action available. It does not add a second verification input or a fake Continue button.

## Completion Detection

Clicking `CONTINUE` is not itself success. The content script and background confirm the resulting page state.

Step 4 succeeds only when the page reaches one of the existing accepted post-verification states:

- profile entry;
- passkey enrollment;
- ChatGPT/home success;
- explicit already-verified state.

Step 6 succeeds only when the page reaches:

- the new-password page; or
- an explicit already-verified state that leads to the new-password page.

If the verification page remains visible or reports an invalid code, manual waiting continues and the prompt remains visible.

## MV3 Suspension and Resume

Manual waiting is durable across background service-worker suspension:

- the pending object is stored through the existing state store;
- the content script checks pending state when it initializes on an authentication page;
- page-state changes send a completion message to the background;
- if the original executor promise is alive, its waiter resolves immediately;
- if the service worker restarted, the auto-run resumes in `continue` mode from the first unfinished node;
- Step 4 and Step 6 reuse their existing page-state recovery so re-entry does not request or submit another code after the page has already advanced.

Stopping the workflow clears the pending object, removes the page banner, clears any in-memory waiter, and leaves the node stopped under existing workflow semantics.

## Components

- `background/verification/code-freshness.js`: pure freshness validator and reason metadata
- `background/verification/manual-email-coordinator.js`: pending state, waiter lifecycle, page prompt messages, completion and stop cleanup
- `background/verification/resend-controller.js`: optional freshness callback before automatic Step 4 submission
- `background/steps/fetch-signup-code.js`: Step 4 manual-mode entry and fallback routing
- `background/steps/set-gpt-password.js`: Step 6 manual-mode entry, freshness validation, fallback routing, and resume behavior
- `content/signup-page.js` and its orchestrator: banner lifecycle and verified page-state completion signal
- side-panel settings/state modules: toggle persistence and waiting status presentation
- bootstrap/router modules: dependency injection and runtime completion route

## Error Handling

- Strict fail-closed behavior takes precedence over auto-completion.
- Invalid or stale automatic candidates are logged without logging the code value.
- Provider errors retain their diagnostic text in logs, while the UI receives a user-safe reason.
- Failure to render the page banner does not cancel manual waiting; the side panel remains the second surface.
- Failure to render the side-panel card does not permit automatic submission; the page prompt and persisted state remain authoritative.
- A closed auth tab leaves the workflow waiting and reports that the verification page must be reopened; it does not silently mark the step failed or completed.

## Testing

Add focused Node tests before implementation for:

- 3-minute freshness boundaries and 60-second future skew;
- missing, invalid, stale, and future timestamps;
- Step 4 never submitting a rejected candidate;
- Step 6 never sending `SUBMIT_SET_GPT_PASSWORD_CODE` for a rejected candidate;
- manual mode bypassing provider polling in both steps;
- provider exhaustion entering manual wait instead of failing the round;
- persisted setting default, save, restore, import, and export behavior;
- page banner show/hide behavior;
- invalid manual code remaining in waiting state;
- successful Step 4 and Step 6 page transitions resuming automation;
- stop clearing persisted and in-memory manual state;
- service-worker restart recovery from persisted pending state.

Verification commands:

```powershell
node --check background.js
node --check background/steps/fetch-signup-code.js
node --check background/steps/set-gpt-password.js
node --check content/signup-page.js
node --test scripts/test-*.cjs
node scripts/audit-smoke-tests.mjs
```

The repository currently has two unrelated baseline smoke-audit size-guard failures. This change must not introduce new smoke-audit failures and must report those two baseline failures separately.
