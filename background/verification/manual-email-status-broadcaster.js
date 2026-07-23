(function attachManualEmailStatusBroadcaster(root) {
  function normalizePositiveInteger(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
  }

  function sanitizeStatus(status = {}) {
    return {
      active: Boolean(status?.active),
      step: Number(status?.step) || 0,
      tabId: normalizePositiveInteger(status?.tabId),
      reason: String(status?.reason || ''),
      startedAt: Number(status?.startedAt) || 0,
    };
  }

  function createManualEmailVerificationStatusBroadcaster(options = {}) {
    const chromeApi = options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
    let capturedTabId = 0;

    function primePendingStatus(status = {}) {
      const sanitized = sanitizeStatus(status);
      if (sanitized.active && sanitized.tabId > 0) {
        capturedTabId = sanitized.tabId;
      }
      return sanitized;
    }

    function broadcastStatus(status = {}) {
      const sanitized = sanitizeStatus(status);
      if (sanitized.active && sanitized.tabId > 0) {
        capturedTabId = sanitized.tabId;
      }
      const targetTabId = sanitized.tabId > 0 ? sanitized.tabId : capturedTabId;
      if (!sanitized.active) {
        capturedTabId = 0;
      }
      const message = {
        type: 'MANUAL_EMAIL_VERIFICATION_STATUS',
        ...sanitized,
      };
      chromeApi?.runtime?.sendMessage?.(message)?.catch?.(() => {});
      if (targetTabId > 0) {
        chromeApi?.tabs?.sendMessage?.(targetTabId, message)?.catch?.(() => {});
      }
      return message;
    }

    return {
      primePendingStatus,
      broadcastStatus,
      sanitizeStatus,
    };
  }

  const api = {
    createManualEmailVerificationStatusBroadcaster,
    sanitizeManualEmailVerificationStatus: sanitizeStatus,
  };
  root.MultiPageManualEmailVerificationStatusBroadcaster = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof self !== 'undefined' ? self : globalThis);
