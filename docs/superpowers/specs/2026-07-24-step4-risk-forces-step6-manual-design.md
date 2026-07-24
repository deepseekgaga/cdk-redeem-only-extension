# Step 4 Risk Forces Step 6 Manual Verification Design

## Goal

Prevent OpenAI/Cloudflare verification-attempt exhaustion in Step 6 when the same account has already consumed multiple verification attempts during Step 4. Step 6 must use manual email verification whenever Step 4 submitted a verification code at least twice or entered manual email verification for the current email address.

## Evidence and Root Cause

- Step 6 currently permits up to five automatic code submissions and up to two resend requests.
- The observed failure entered Cloudflare `Too many attempts` immediately after Step 6 submission `3/5`.
- Step 4 can explicitly replay the same code when the page remains on verification without a clear error.
- No current state connects Step 4 submission/manual history to the Step 6 decision, so Step 6 assumes a fresh risk budget even when Step 4 already consumed it.

## Chosen Design

Store a per-email Step 4 verification risk record in session state:

```js
step4VerificationRisk: {
  email: '',
  submitCount: 0,
  manualUsed: false,
}
```

The record is runtime-only and is not a persisted user setting.

### Step 4 Submission Counting

Immediately before every explicit Step 4 `FILL_CODE` send, update the risk record:

- Normalize the current registration email to lowercase.
- If the stored risk email differs, start a new record with `submitCount: 1` and `manualUsed: false`.
- If the email matches, increment `submitCount` by one and preserve `manualUsed`.
- Count the attempt before the message is sent. A transport failure remains a consumed attempt because the extension cannot safely prove the page did not receive or submit the code.
- Explicit same-code replay attempts are counted independently.

### Step 4 Manual Marker

Immediately before Step 4 starts waiting for manual email verification:

- Normalize the current registration email.
- Create or update the matching risk record with `manualUsed: true`.
- Preserve the existing submission count for the same email.
- Mark manual use for every reason, including the manual checkbox, stale/untrusted timestamp, mailbox polling failure, and automatic fallback.

### Step 6 Decision

After the reset-password flow is prepared and only when a verification-code page is still required, Step 6 reads the latest state and compares the risk record with the current account email.

Step 6 must force manual verification when either condition is true:

```js
risk.submitCount >= 2 || risk.manualUsed === true
```

In the forced-manual path Step 6 must:

1. Log the exact reason: Step 4 submit count, manual use, or both.
2. Call the existing manual email verification coordinator with reason `step4_risk`.
3. Skip `getMailConfig()`.
4. Skip automatic mailbox preparation and polling.
5. Skip resend requests.
6. Skip `SUBMIT_SET_GPT_PASSWORD_CODE`.
7. Resume the existing password-setting flow after the user completes verification and clicks Continue.

If Step 6 is already on the new-password page, no verification code is required and password submission continues normally.

## Email Isolation and Reset Behavior

Risk applies only when the normalized risk email equals the normalized Step 6 account email. A different email is treated as having no Step 4 risk. The next Step 4 submission/manual event for a different email replaces the record, which prevents one account from forcing another account into manual mode.

The ordinary state reset returns the risk record to its default empty value.

## Existing Manual Setting

The user-facing `manualEmailVerificationEnabled` setting remains authoritative. Step 6 enters manual mode when either the setting is enabled or the Step 4 risk rule requires it. The risk rule does not change or persist the user's setting.

## Error Handling

- Failure to read the latest state falls back to the executor's supplied state.
- Risk bookkeeping must use the existing session state setter and must not throw away a valid verification result.
- If the current email is empty, the risk record is not reused across accounts.
- Manual coordinator stop/cancellation behavior remains unchanged.

## Testing

Add regression coverage for:

- each explicit Step 4 code send increments the current email's count;
- Step 4 same-code replay increments the count again;
- Step 4 manual verification records `manualUsed: true` before waiting;
- Step 4 manual marking preserves an existing same-email count;
- Step 6 forces manual mode for `submitCount >= 2`;
- Step 6 forces manual mode for `manualUsed: true`;
- the forced-manual path performs no mailbox configuration, fetch, resend, or automatic code submission;
- a risk record for another email does not force manual mode;
- one Step 4 submission without manual use keeps Step 6 automatic;
- an already-open new-password page bypasses the code-stage rule;
- registry wiring passes the state setter into Step 4;
- default/reset state contains an empty risk record.

Verification will run focused Step 4/Step 6 tests, syntax checks, and the complete `node --test scripts/test-*.cjs` suite.
