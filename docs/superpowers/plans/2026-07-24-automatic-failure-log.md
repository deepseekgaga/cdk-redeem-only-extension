# Automatic Failure Log Capture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Automatically preserve and download a sanitized diagnostic report whenever the extension logs an error or stops because of Cloudflare security blocking.

**Architecture:** Add a standalone background recorder that owns sanitization, snapshot construction, bounded `chrome.storage.local` persistence, duplicate suppression, and `chrome.downloads` export. Inject it into the existing logging service for generic errors, and invoke it explicitly before the Cloudflare stop handler replaces the raw error with a user-facing message.

**Tech Stack:** Plain JavaScript, Chrome Manifest V3 APIs, Node.js `node:test`, existing UMD/global module pattern.

---

## File Structure

- Create `background/failure-log-recorder.js`: pure helpers plus the stateful recorder factory.
- Modify `background/logging-status.js`: invoke an injected log-entry observer after committing a log.
- Modify `background.js`: import/instantiate the recorder and capture Cloudflare errors before shutdown.
- Create `scripts/test-failure-log-recorder.cjs`: focused unit tests for sanitization, persistence, download, bounds, and debounce.
- Create `scripts/test-failure-log-background-integration.cjs`: static and runtime integration coverage for logging and Cloudflare ordering.
- Modify `scripts/audit-smoke-tests.mjs`: include the new background module in repository smoke expectations.

### Task 1: Lock Recorder Behavior with Failing Unit Tests

**Files:**
- Create: `scripts/test-failure-log-recorder.cjs`
- Test: `scripts/test-failure-log-recorder.cjs`

- [ ] **Step 1: Write the failing sanitization and filename tests**

Create a Node test that imports `../background/failure-log-recorder.js` and asserts:

```js
const assert = require('node:assert/strict');
const test = require('node:test');
const recorderApi = require('../background/failure-log-recorder.js');

test('diagnostic sanitizer removes credentials but preserves failure context', () => {
  const sanitized = recorderApi.sanitizeDiagnosticValue({
    password: 'secret-password',
    accessToken: 'eyJhbGciOiJIUzI1NiJ9.payload.signature',
    cookie: 'session=private',
    message: 'Cloudflare max_check_attempts; 验证码: 123456; email=user@example.test',
  });
  assert.equal(sanitized.password, '[REDACTED]');
  assert.equal(sanitized.accessToken, '[REDACTED]');
  assert.equal(sanitized.cookie, '[REDACTED]');
  assert.match(sanitized.message, /Cloudflare max_check_attempts/);
  assert.doesNotMatch(JSON.stringify(sanitized), /secret-password|123456|eyJhbGci/);
});

test('failure filename uses the diagnostic folder and normalized failure kind', () => {
  const fileName = recorderApi.buildFailureLogFileName('cloudflare', new Date(2026, 6, 24, 15, 44, 35, 123));
  assert.equal(fileName, 'CDK-REDEEM-ONLY-logs/2026-07-24_15-44-35-123-cloudflare.json');
});
```

- [ ] **Step 2: Write the failing storage/download/debounce test**

Use an in-memory `chrome.storage.local` mock and a downloads call recorder. Create a recorder with a fixed clock and state containing 205 logs. Call `recordFailure()` twice with the same error inside the debounce window, then assert:

```js
assert.equal(result.saved, true);
assert.equal(duplicate.duplicate, true);
assert.equal(downloadCalls.length, 1);
assert.equal(stored.failureLogSnapshots.length, 1);
assert.equal(stored.failureLogSnapshots[0].logs.length, 200);
assert.equal(stored.failureLogSnapshots[0].originalLogCount, 205);
assert.equal(stored.failureLogSnapshots[0].trigger.message, 'CF_SECURITY_BLOCKED::blocked');
assert.equal(downloadCalls[0].saveAs, false);
assert.equal(downloadCalls[0].conflictAction, 'uniquify');
assert.match(downloadCalls[0].url, /^data:application\/json;charset=utf-8,/);
```

- [ ] **Step 3: Run the focused test and verify RED**

Run:

```powershell
node --test scripts/test-failure-log-recorder.cjs
```

Expected: FAIL because `background/failure-log-recorder.js` does not exist.

### Task 2: Implement the Failure Recorder

**Files:**
- Create: `background/failure-log-recorder.js`
- Test: `scripts/test-failure-log-recorder.cjs`

- [ ] **Step 1: Add the UMD/CommonJS module boundary and constants**

Expose the following API from both `self.MultiPageBackgroundFailureLogRecorder` and `module.exports`:

```js
return {
  buildFailureLogFileName,
  createFailureLogRecorder,
  sanitizeDiagnosticValue,
};
```

Use these limits:

```js
const FAILURE_LOG_SNAPSHOT_STORAGE_KEY = 'failureLogSnapshots';
const FAILURE_LOG_SNAPSHOT_MAX_ITEMS = 20;
const FAILURE_LOG_SNAPSHOT_COMPACT_ITEMS = 10;
const FAILURE_LOG_SNAPSHOT_MAX_LOGS = 200;
const FAILURE_LOG_SNAPSHOT_COMPACT_LOGS = 60;
const FAILURE_LOG_MESSAGE_MAX_LENGTH = 2000;
const FAILURE_LOG_DUPLICATE_WINDOW_MS = 5000;
```

- [ ] **Step 2: Implement recursive sanitization**

Implement `sanitizeDiagnosticValue(value, key = '', seen = new WeakSet())` with these exact rules:

- redact values whose keys match password/passcode/secret/token/cookie/authorization/credential/verification-code/OTP patterns;
- redact bearer tokens and credential assignments inside strings;
- redact 4-8 digit values introduced by `验证码`, `verification code`, `OTP`, `注册码`, or `登录码`;
- truncate strings at 2,000 characters;
- preserve numbers, booleans, null, arrays, and non-sensitive object fields;
- return `[Circular]` for circular object references.

- [ ] **Step 3: Implement snapshot construction and safe runtime selection**

Normalize log entries to `{ message, level, timestamp, step, stepKey, nodeId }`, retain only the newest 200 logs, and copy only these runtime fields:

```js
const runtime = {
  currentNodeId: String(state.currentNodeId || ''),
  nodeStatuses: sanitizeDiagnosticValue(state.nodeStatuses || {}),
  autoRunning: Boolean(state.autoRunning),
  autoRunPhase: String(state.autoRunPhase || ''),
  autoRunCurrentRun: Math.max(0, Number(state.autoRunCurrentRun) || 0),
  autoRunTotalRuns: Math.max(0, Number(state.autoRunTotalRuns) || 0),
  autoRunAttemptRun: Math.max(0, Number(state.autoRunAttemptRun) || 0),
  autoRunSessionId: Math.max(0, Number(state.autoRunSessionId) || 0),
  stopRequested: Boolean(state.stopRequested),
};
```

The trigger must use the raw `error.message` when present and include a sanitized stack when available.

- [ ] **Step 4: Implement durable persistence with compact retry**

Read `failureLogSnapshots`, append the new snapshot, and retain the latest 20. If the first write fails, retry with the latest 10 snapshots and at most 60 logs per snapshot. Return a storage status rather than throwing into the workflow.

- [ ] **Step 5: Implement automatic download and duplicate suppression**

Serialize with `JSON.stringify(snapshot, null, 2)`, build a UTF-8 data URL with `encodeURIComponent`, and call:

```js
chrome.downloads.download({
  url,
  filename: buildFailureLogFileName(snapshot.kind, new Date(snapshot.savedAt)),
  saveAs: false,
  conflictAction: 'uniquify',
});
```

Use a fingerprint of kind, sanitized trigger message, step, and node ID. Suppress an identical fingerprint only when it was captured in the previous 5 seconds. Keep recorder operations in a promise queue so simultaneous failures cannot overwrite stored history.

- [ ] **Step 6: Run the focused test and verify GREEN**

Run:

```powershell
node --check background/failure-log-recorder.js
node --test scripts/test-failure-log-recorder.cjs
```

Expected: syntax check exits 0 and all recorder tests pass.

- [ ] **Step 7: Commit the recorder and unit tests**

Commit with a Lore message explaining the privacy boundary, the Chrome download-directory constraint, and the compact-storage fallback.

### Task 3: Lock Background Integration with Failing Tests

**Files:**
- Create: `scripts/test-failure-log-background-integration.cjs`
- Test: `scripts/test-failure-log-background-integration.cjs`

- [ ] **Step 1: Add logging observer runtime coverage**

Load `background/logging-status.js`, create the service with an `onLogEntry` spy, and assert that an error log is committed before the observer executes:

```js
await service.addLog('失败：registration blocked', 'error', { nodeId: 'fetch-signup-code' });
assert.equal(state.logs.length, 1);
assert.equal(observed.length, 1);
assert.equal(observed[0].level, 'error');
assert.equal(observedStateLogCount, 1);
```

Also assert that an observer exception is swallowed and does not reject `addLog()`.

- [ ] **Step 2: Add static Cloudflare ordering coverage**

Read `background.js` as text and assert:

```js
assert.match(backgroundSource, /background\/failure-log-recorder\.js/);
assert.match(backgroundSource, /const failureLogRecorder = self\.MultiPageBackgroundFailureLogRecorder/);
assert.match(backgroundSource, /onLogEntry:\s*\(entry\)\s*=>\s*failureLogRecorder\?\.recordLogEntry\(entry\)/);

const handler = backgroundSource.slice(
  backgroundSource.indexOf('async function handleCloudflareSecurityBlocked'),
  backgroundSource.indexOf('async function handleBrowserSwitchRequired')
);
assert.ok(handler.indexOf('recordFailure') >= 0);
assert.ok(handler.indexOf('recordFailure') < handler.indexOf('requestStop'));
```

- [ ] **Step 3: Run the integration test and verify RED**

Run:

```powershell
node --test scripts/test-failure-log-background-integration.cjs
```

Expected: FAIL because logging observer and background recorder wiring are absent.

### Task 4: Wire Generic Errors and Cloudflare Failures

**Files:**
- Modify: `background/logging-status.js`
- Modify: `background.js`
- Modify: `scripts/audit-smoke-tests.mjs`
- Test: `scripts/test-failure-log-background-integration.cjs`

- [ ] **Step 1: Add the optional logging observer**

Read `onLogEntry` from `createLoggingStatus(deps)`. After `setState({ logs })` and the `LOG_ENTRY` broadcast, call it inside a guarded block:

```js
if (typeof onLogEntry === 'function') {
  try {
    await onLogEntry(entry);
  } catch (_) {
    // Diagnostic capture must never break the workflow log path.
  }
}
```

- [ ] **Step 2: Import and instantiate the recorder**

Add `background/failure-log-recorder.js` before `background/logging-status.js` in `importScripts()`. Instantiate it before `loggingStatus`:

```js
const failureLogRecorder = self.MultiPageBackgroundFailureLogRecorder?.createFailureLogRecorder({
  chrome,
  getState,
});
```

Inject this observer:

```js
onLogEntry: (entry) => failureLogRecorder?.recordLogEntry(entry),
```

- [ ] **Step 3: Capture Cloudflare before shutdown mutation**

At the start of `handleCloudflareSecurityBlocked(error)`, before `requestStop()`:

```js
await failureLogRecorder?.recordFailure({
  kind: 'cloudflare',
  error,
}).catch(() => null);
```

Keep the existing user-facing alert and stop behavior unchanged.

- [ ] **Step 4: Extend the smoke audit**

Read `background/failure-log-recorder.js` in `scripts/audit-smoke-tests.mjs` and assert the module factory, storage key, `chrome.storage.local`, `chrome.downloads.download`, `saveAs: false`, and `conflictAction: 'uniquify'` are present.

- [ ] **Step 5: Run integration tests and syntax checks**

Run:

```powershell
node --check background.js
node --check background/logging-status.js
node --check background/failure-log-recorder.js
node --test scripts/test-failure-log-recorder.cjs scripts/test-failure-log-background-integration.cjs
node scripts/audit-smoke-tests.mjs
```

Expected: all commands exit 0.

- [ ] **Step 6: Commit the integration**

Commit with a Lore message recording that Cloudflare capture must remain before `requestStop()` and that recorder failures are intentionally non-fatal.

### Task 5: Full Regression Verification and Desktop Delivery

**Files:**
- Verify all changed files.

- [ ] **Step 1: Run repository-wide syntax and tests**

Run:

```powershell
node --check background.js
node --check background/logging-status.js
node --check background/failure-log-recorder.js
node scripts/audit-smoke-tests.mjs
node --test scripts/test-*.cjs
```

Expected: all syntax checks pass, smoke audit passes, and every Node test passes.

- [ ] **Step 2: Inspect the final diff for secrets and accidental runtime artifacts**

Run:

```powershell
git diff --check
git status --short
git diff HEAD~2 -- manifest.json background.js background/logging-status.js background/failure-log-recorder.js scripts/test-failure-log-recorder.cjs scripts/test-failure-log-background-integration.cjs scripts/audit-smoke-tests.mjs
```

Expected: no whitespace errors, no real credentials, and no generated diagnostic JSON files committed.

- [ ] **Step 3: Record final verification in a Lore commit if verification required fixes**

Only create an additional commit when verification caused code changes. Otherwise report the existing implementation commits and exact passing commands.

- [ ] **Step 4: Confirm desktop location and usage**

Confirm the updated repository remains at `C:\Users\HE\Desktop\小桥 AUTH 群\cdk-redeem-only-PRO`. Explain that automatic files are written below Chrome's configured download directory and appear directly on Desktop when that directory is configured as Desktop.
