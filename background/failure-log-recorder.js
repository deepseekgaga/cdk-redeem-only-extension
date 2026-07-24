(function attachBackgroundFailureLogRecorder(root, factory) {
  const api = factory();
  if (root) {
    root.MultiPageBackgroundFailureLogRecorder = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof self !== 'undefined' ? self : globalThis, function createBackgroundFailureLogRecorderModule() {
  const FAILURE_LOG_SNAPSHOT_STORAGE_KEY = 'failureLogSnapshots';
  const FAILURE_LOG_SNAPSHOT_MAX_ITEMS = 20;
  const FAILURE_LOG_SNAPSHOT_COMPACT_ITEMS = 10;
  const FAILURE_LOG_SNAPSHOT_MAX_LOGS = 200;
  const FAILURE_LOG_SNAPSHOT_COMPACT_LOGS = 60;
  const FAILURE_LOG_MESSAGE_MAX_LENGTH = 2000;
  const FAILURE_LOG_DUPLICATE_WINDOW_MS = 5000;

  const SENSITIVE_KEY_PATTERN = /(?:password|passcode|passwd|secret|token|cookie|authorization|credential|verification[_-]?(?:code|token)|otp|one[-_ ]?time[-_ ]?password|access[_-]?key|client[_-]?secret|验证码|注册码|登录码)/i;
  const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
  const CREDENTIAL_ASSIGNMENT_PATTERN = /((?:password|passcode|passwd|secret|token|cookie|authorization|credential|verification[_-]?(?:code|token)|otp|access[_-]?key|client[_-]?secret)\s*[:=：]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
  const VERIFICATION_CODE_PATTERN = /((?:验证码|verification\s*code|one[-_ ]?time\s*code|otp|注册码|登录码)\s*[:=：]?\s*)\d{4,8}\b/gi;

  function truncateMessage(value) {
    const text = String(value ?? '');
    if (text.length <= FAILURE_LOG_MESSAGE_MAX_LENGTH) {
      return text;
    }
    return `${text.slice(0, FAILURE_LOG_MESSAGE_MAX_LENGTH)}...`;
  }

  function isSensitiveKey(key) {
    return SENSITIVE_KEY_PATTERN.test(String(key || '').replace(/[\s_-]+/g, ''));
  }

  function sanitizeString(value) {
    return truncateMessage(value)
      .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
      .replace(CREDENTIAL_ASSIGNMENT_PATTERN, '$1[REDACTED]')
      .replace(VERIFICATION_CODE_PATTERN, '$1[REDACTED]');
  }

  function sanitizeDiagnosticValue(value, key = '', seen = new WeakSet()) {
    if (isSensitiveKey(key)) {
      return '[REDACTED]';
    }
    if (typeof value === 'string') {
      return sanitizeString(value);
    }
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    if (typeof value !== 'object') {
      return sanitizeString(value);
    }
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeDiagnosticValue(item, '', seen));
    }
    const sanitized = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      sanitized[childKey] = sanitizeDiagnosticValue(childValue, childKey, seen);
    }
    return sanitized;
  }

  function normalizeFailureKind(kind) {
    const normalized = String(kind || 'error')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return normalized || 'error';
  }

  function padDatePart(value, width = 2) {
    return String(value).padStart(width, '0');
  }

  function buildFailureLogFileName(kind, date = new Date()) {
    const timestamp = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const datePart = [
      timestamp.getFullYear(),
      padDatePart(timestamp.getMonth() + 1),
      padDatePart(timestamp.getDate()),
    ].join('-');
    const timePart = [
      padDatePart(timestamp.getHours()),
      padDatePart(timestamp.getMinutes()),
      padDatePart(timestamp.getSeconds()),
      padDatePart(timestamp.getMilliseconds(), 3),
    ].join('-');
    return `CDK-REDEEM-ONLY-logs/${datePart}_${timePart}-${normalizeFailureKind(kind)}.json`;
  }

  function normalizeLogEntry(entry = {}) {
    const step = Math.floor(Number(entry?.step) || 0);
    return {
      message: sanitizeString(entry?.message),
      level: String(entry?.level || 'info'),
      timestamp: Number(entry?.timestamp) || Date.now(),
      step: step > 0 ? step : null,
      stepKey: String(entry?.stepKey || '').trim(),
      nodeId: String(entry?.nodeId || entry?.nodeKey || '').trim(),
    };
  }

  function getRawErrorMessage(error) {
    if (typeof error === 'string') {
      return error;
    }
    if (error && typeof error === 'object') {
      return String(error.message || error.name || error.toString?.() || '');
    }
    return String(error || '');
  }

  function getSafeRuntimeState(state = {}) {
    return {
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
  }

  function selectLogs(state = {}) {
    const rawLogs = Array.isArray(state.logs) ? state.logs : [];
    const normalizedLogs = rawLogs.map((entry) => normalizeLogEntry(entry));
    return {
      logs: normalizedLogs.slice(-FAILURE_LOG_SNAPSHOT_MAX_LOGS),
      originalLogCount: normalizedLogs.length,
      truncated: normalizedLogs.length > FAILURE_LOG_SNAPSHOT_MAX_LOGS,
    };
  }

  function makeFingerprint(kind, trigger) {
    return [
      normalizeFailureKind(kind),
      trigger?.message || '',
      trigger?.step || '',
      trigger?.stepKey || '',
      trigger?.nodeId || '',
    ].join('|');
  }

  function buildTrigger(payload = {}, state = {}, timestamp = Date.now()) {
    const error = payload.error;
    const errorMessage = getRawErrorMessage(error);
    const entry = payload.entry && typeof payload.entry === 'object' ? payload.entry : {};
    const trigger = normalizeLogEntry({
      ...entry,
      message: errorMessage || entry.message || payload.message || 'Unknown failure',
      level: entry.level || 'error',
      timestamp: entry.timestamp || timestamp,
      nodeId: entry.nodeId || state.currentNodeId,
    });
    const stack = error && typeof error === 'object' ? String(error.stack || '') : '';
    if (stack) {
      trigger.stack = sanitizeString(stack);
    }
    return trigger;
  }

  function buildSnapshot(payload, state, now, sequence) {
    const selected = selectLogs(state);
    const trigger = buildTrigger(payload, state, now);
    const kind = normalizeFailureKind(payload?.kind || 'error');
    return {
      schemaVersion: 1,
      id: `failure-${now}-${sequence}`,
      savedAt: now,
      kind,
      fingerprint: makeFingerprint(kind, trigger),
      trigger: sanitizeDiagnosticValue(trigger),
      runtime: getSafeRuntimeState(state),
      logs: selected.logs,
      logCount: selected.logs.length,
      originalLogCount: selected.originalLogCount,
      truncated: selected.truncated,
    };
  }

  function compactSnapshot(snapshot) {
    return {
      ...snapshot,
      logs: Array.isArray(snapshot?.logs)
        ? snapshot.logs.slice(-FAILURE_LOG_SNAPSHOT_COMPACT_LOGS)
        : [],
      logCount: Math.min(
        Math.max(0, Number(snapshot?.logCount) || 0),
        FAILURE_LOG_SNAPSHOT_COMPACT_LOGS
      ),
      truncated: true,
    };
  }

  function createFailureLogRecorder(deps = {}) {
    const chromeApi = deps.chrome || {};
    const getState = typeof deps.getState === 'function' ? deps.getState : async () => ({});
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const recentFingerprints = new Map();
    let sequence = 0;
    let queue = Promise.resolve();

    async function getStoredSnapshots() {
      const storage = chromeApi.storage?.local;
      if (!storage?.get) {
        return [];
      }
      const payload = await storage.get([FAILURE_LOG_SNAPSHOT_STORAGE_KEY]).catch(() => ({}));
      const snapshots = payload?.[FAILURE_LOG_SNAPSHOT_STORAGE_KEY];
      return Array.isArray(snapshots)
        ? snapshots.filter((snapshot) => snapshot && typeof snapshot === 'object')
        : [];
    }

    async function saveStoredSnapshots(snapshots) {
      const storage = chromeApi.storage?.local;
      if (!storage?.set) {
        return false;
      }
      await storage.set({
        [FAILURE_LOG_SNAPSHOT_STORAGE_KEY]: snapshots,
      });
      return true;
    }

    async function persistSnapshot(snapshot) {
      const previous = await getStoredSnapshots();
      const next = [...previous, snapshot].slice(-FAILURE_LOG_SNAPSHOT_MAX_ITEMS);
      try {
        await saveStoredSnapshots(next);
        return { saved: true, compacted: false };
      } catch (_) {
        const compacted = next
          .slice(-FAILURE_LOG_SNAPSHOT_COMPACT_ITEMS)
          .map((item) => compactSnapshot(item));
        try {
          await saveStoredSnapshots(compacted);
          return { saved: true, compacted: true };
        } catch (error) {
          return { saved: false, compacted: true, error };
        }
      }
    }

    async function downloadSnapshot(snapshot) {
      if (typeof chromeApi.downloads?.download !== 'function') {
        return false;
      }
      const content = JSON.stringify(snapshot, null, 2);
      const url = `data:application/json;charset=utf-8,${encodeURIComponent(content)}`;
      try {
        await chromeApi.downloads.download({
          url,
          filename: buildFailureLogFileName(snapshot.kind, new Date(snapshot.savedAt)),
          saveAs: false,
          conflictAction: 'uniquify',
        });
        return true;
      } catch (_) {
        return false;
      }
    }

    async function captureFailure(payload = {}) {
      let state = {};
      try {
        state = await getState();
      } catch (_) {
        state = {};
      }
      const timestamp = Number(now()) || Date.now();
      const snapshot = buildSnapshot(payload, state, timestamp, sequence += 1);
      const previousTimestamp = recentFingerprints.get(snapshot.fingerprint) || 0;
      if (timestamp - previousTimestamp < FAILURE_LOG_DUPLICATE_WINDOW_MS) {
        return {
          duplicate: true,
          saved: false,
          downloaded: false,
          snapshot,
        };
      }
      recentFingerprints.set(snapshot.fingerprint, timestamp);
      for (const [fingerprint, capturedAt] of recentFingerprints.entries()) {
        if (timestamp - capturedAt >= FAILURE_LOG_DUPLICATE_WINDOW_MS) {
          recentFingerprints.delete(fingerprint);
        }
      }
      const persistence = await persistSnapshot(snapshot);
      const downloaded = await downloadSnapshot(snapshot);
      return {
        duplicate: false,
        saved: persistence.saved,
        compacted: persistence.compacted,
        downloaded,
        snapshot,
      };
    }

    function enqueue(payload) {
      const operation = queue.then(() => captureFailure(payload));
      queue = operation.catch(() => null);
      return operation.catch(() => ({
        duplicate: false,
        saved: false,
        downloaded: false,
      }));
    }

    async function recordFailure(payload = {}) {
      return enqueue(payload);
    }

    async function recordLogEntry(entry = {}) {
      const level = String(entry?.level || '').trim().toLowerCase();
      if (level !== 'error') {
        return { captured: false };
      }
      const result = await recordFailure({
        kind: 'error',
        entry,
      });
      return {
        ...result,
        captured: true,
      };
    }

    return {
      recordFailure,
      recordLogEntry,
    };
  }

  return {
    buildFailureLogFileName,
    createFailureLogRecorder,
    sanitizeDiagnosticValue,
  };
});
