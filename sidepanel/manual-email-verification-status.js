(function attachSidepanelManualEmailVerificationStatus(globalScope) {
  const STATUS_MESSAGE_TYPE = 'MANUAL_EMAIL_VERIFICATION_STATUS';
  const GET_STATUS_MESSAGE_TYPE = 'GET_MANUAL_EMAIL_VERIFICATION_STATUS';

  const REASON_TEXT = Object.freeze({
    manual: '人工取码模式',
    manual_mode: '人工取码模式',
    stale_timestamp: '验证码时间过旧',
    future_timestamp: '验证码时间超前',
    missing_timestamp: '缺少收信时间',
    untrusted_timestamp: '收信时间不可信',
    fetch_failed: '自动取码失败',
    automatic_failed: '自动取码失败',
    automatic_fetch_failed: '自动取码失败',
  });

  function normalizeStatus(message) {
    const source = message?.payload && typeof message.payload === 'object' ? message.payload : message;
    return {
      active: Boolean(source?.active),
      step: Number(source?.step) || 0,
      reason: String(source?.reason || ''),
    };
  }

  function getReasonText(reason) {
    return REASON_TEXT[reason] || '';
  }

  function getStepText(step) {
    if (step === 4) return '第4步等待人工取码';
    if (step === 6) return '第6步等待人工取码';
    return '';
  }

  function setVisible(element, visible) {
    if (!element) return;
    element.hidden = !visible;
    element.style.display = visible ? 'flex' : 'none';
  }

  function createManualEmailVerificationStatusController(context = {}) {
    const document = context.document || globalScope.document;
    const chromeApi = context.chromeApi || globalScope.chrome;
    const statusBar = context.statusBar || document?.getElementById?.('manual-email-verification-status');
    const statusText = context.statusText || document?.getElementById?.('manual-email-verification-status-text');
    let started = false;

    function clearStatus() {
      setVisible(statusBar, false);
      if (statusText) statusText.textContent = '';
    }

    function renderStatus(rawStatus = {}) {
      const status = normalizeStatus(rawStatus);
      const stepText = getStepText(status.step);
      if (!status.active || !stepText) {
        clearStatus();
        return;
      }

      const reasonText = getReasonText(status.reason);
      if (statusText) {
        statusText.textContent = reasonText ? `${stepText}：${reasonText}` : stepText;
      }
      setVisible(statusBar, true);
    }

    function handleMessage(message) {
      if (message?.type !== STATUS_MESSAGE_TYPE) {
        return false;
      }
      renderStatus(message);
      return false;
    }

    function handleStartupResponse(response) {
      if (chromeApi?.runtime?.lastError) {
        return;
      }
      if (response) {
        renderStatus(response);
      }
    }

    function requestCurrentStatus() {
      const sendMessage = chromeApi?.runtime?.sendMessage;
      if (typeof sendMessage !== 'function') {
        return;
      }
      try {
        const maybePromise = sendMessage.call(
          chromeApi.runtime,
          { type: GET_STATUS_MESSAGE_TYPE, source: 'sidepanel' },
          handleStartupResponse
        );
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(handleStartupResponse, () => {});
        }
      } catch (_error) {
        // The background route is added later; the sidepanel should stay quiet until broadcasts arrive.
      }
    }

    function start() {
      if (started) {
        return;
      }
      started = true;
      chromeApi?.runtime?.onMessage?.addListener?.(handleMessage);
      requestCurrentStatus();
    }

    function stop() {
      if (!started) {
        return;
      }
      started = false;
      chromeApi?.runtime?.onMessage?.removeListener?.(handleMessage);
    }

    clearStatus();

    return {
      renderStatus,
      start,
      stop,
    };
  }

  const api = { createManualEmailVerificationStatusController };
  globalScope.SidepanelManualEmailVerificationStatus = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (globalScope.document && globalScope.chrome?.runtime && !globalScope.__sidepanelManualEmailVerificationStatusController) {
    const controller = createManualEmailVerificationStatusController();
    globalScope.__sidepanelManualEmailVerificationStatusController = controller;
    controller.start();
  }
})(typeof window !== 'undefined' ? window : globalThis);
