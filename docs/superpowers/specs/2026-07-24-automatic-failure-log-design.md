# Automatic Failure Log Capture Design

## Goal

Preserve enough diagnostic evidence to explain registration failures after the extension stops, resets, or replaces a raw Cloudflare error with a user-facing warning. Every runtime `error` log and every terminal Cloudflare block must create a durable, automatically downloaded JSON report without requiring a button click.

## Constraints

- The extension is Manifest V3, so the background service worker may be suspended at any time.
- Chrome extensions cannot silently choose an arbitrary absolute Windows desktop path. `chrome.downloads.download()` writes below Chrome's configured download directory; users who require the physical Desktop must configure Chrome's download directory as Desktop.
- The repository already has the `downloads` permission and uses `chrome.storage.local` for durable snapshots.
- Diagnostic files must not expose passwords, email verification codes, access tokens, cookies, authorization headers, or other credentials.
- A repeated failure loop must not create an unbounded number of files or storage records.

## Chosen Design

Create a focused background module, `background/failure-log-recorder.js`, responsible for failure detection, sanitization, durable storage, and automatic downloads. `background/logging-status.js` will notify the recorder after an `error` entry has been committed to the in-memory/session log. The Cloudflare terminal handler will call the recorder directly before `requestStop()` so the original prefixed error is captured before it is converted to a shorter warning.

The recorder will:

1. Build a versioned snapshot containing the trigger, the most recent logs, and a whitelist of workflow state fields.
2. Sanitize both structured values and free-form log text.
3. Save snapshots in `chrome.storage.local` under a dedicated key, retaining only the newest bounded set.
4. Download the same JSON using `chrome.downloads.download()` with `saveAs: false` and a relative filename under `CDK-REDEEM-ONLY-logs/`.
5. Suppress only duplicate captures of the same trigger within a short debounce interval; distinct error events remain separate files.
6. Treat persistence and download failures as non-fatal so diagnostic logging cannot break the account workflow.

## Trigger Rules

- Any log entry whose normalized level is `error` triggers a report.
- Any error passed through the terminal Cloudflare handler triggers a `cloudflare` report before workflow shutdown.
- The ordinary warning emitted by `requestStop()` must not create a second Cloudflare report.
- Duplicate detection uses a fingerprint derived from failure kind, sanitized message, node ID, and step, combined with a short time window.

## Snapshot Schema

Each downloaded file contains:

```json
{
  "schemaVersion": 1,
  "id": "failure-<timestamp>-<sequence>",
  "savedAt": 0,
  "kind": "error",
  "trigger": {
    "message": "...",
    "level": "error",
    "timestamp": 0,
    "step": 4,
    "stepKey": "...",
    "nodeId": "..."
  },
  "runtime": {
    "currentNodeId": "...",
    "nodeStatuses": {},
    "autoRunning": false,
    "autoRunPhase": "...",
    "autoRunCurrentRun": 0,
    "autoRunTotalRuns": 0,
    "autoRunAttemptRun": 0,
    "autoRunSessionId": 0,
    "stopRequested": false
  },
  "logs": [],
  "logCount": 0,
  "originalLogCount": 0,
  "truncated": false
}
```

Only explicitly approved workflow fields are copied. The full extension state is never serialized.

## Sanitization

The sanitizer recursively handles strings, arrays, and objects. Keys associated with passwords, tokens, cookies, secrets, authorization data, session credentials, refresh tokens, and verification codes are replaced with `[REDACTED]`. Free-form strings redact common credential assignments, bearer tokens, cookie headers, and standalone 4-8 digit verification-code values when introduced by code/OTP/验证码 wording. Messages are length-limited before persistence.

Sanitization happens before fingerprinting, local storage, and download serialization. The original raw Cloudflare error is preserved semantically, including its diagnostic prefix, but any embedded secrets are redacted.

## Storage and File Naming

- Storage key: `failureLogSnapshots`
- Maximum stored reports: 20
- Maximum logs per report: 200
- Maximum normalized message length: 2,000 characters
- Download path pattern: `CDK-REDEEM-ONLY-logs/YYYY-MM-DD_HH-mm-ss-SSS-<kind>.json`
- Download conflict behavior: `uniquify`

If the initial `chrome.storage.local.set()` fails because older records are too large, the recorder retries with a compact history. A download failure does not discard the local snapshot.

## Error Handling and Ordering

For ordinary errors, the log entry is first committed to the normal log ring and then captured, ensuring the triggering entry appears in the report. For Cloudflare, the recorder receives the raw error and current state before `requestStop()` mutates stop state and emits the simplified warning. Recorder failures are caught internally and never thrown into the main workflow.

## Testing

Focused Node tests will cover:

- sanitization of passwords, tokens, cookies, authorization values, and verification codes;
- preservation of non-secret diagnostic text;
- bounded log selection and storage retention;
- deterministic Cloudflare/error filename generation;
- automatic download arguments and local-storage fallback behavior;
- duplicate suppression;
- `logging-status` integration for `error` entries;
- static/background integration proving the Cloudflare recorder runs before `requestStop()`.

Verification will include syntax checks, the focused new tests, the repository smoke audit, and the full `node --test scripts/test-*.cjs` suite.
