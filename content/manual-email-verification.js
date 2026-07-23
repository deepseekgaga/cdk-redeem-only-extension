// content/manual-email-verification.js - Manual email code entry prompt and completion monitor.
(function attachManualEmailVerificationContent(root) {
  const BANNER_ATTRIBUTE = 'data-manual-email-verification-banner';
  const STATUS_MESSAGE_TYPE = 'MANUAL_EMAIL_VERIFICATION_STATUS';
  const GET_STATUS_MESSAGE_TYPE = 'GET_MANUAL_EMAIL_VERIFICATION_STATUS';
  const COMPLETE_MESSAGE_TYPE = 'MANUAL_EMAIL_VERIFICATION_COMPLETE';
  const MONITOR_INTERVAL_MS = 1200;

  function normalizeStep(value) {
    const step = Number(value) || 0;
    return step === 4 || step === 6 ? step : 0;
  }

  function getRuntime(context) {
    return context.runtime || root.chrome?.runtime || null;
  }

  function getPageStateAdapter(context) {
    return context.pageStateAdapter
      || root.MultiPageManualEmailVerificationPageStateAdapter
      || root.ManualEmailVerificationPageStateAdapter
      || {};
  }

  function createBanner(documentRef) {
    const banner = documentRef.createElement('div');
    banner.setAttribute(BANNER_ATTRIBUTE, '1');
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');
    banner.textContent = '需要人工取码：请把邮箱验证码输入页面现有验证码输入框，然后手动点击 CONTINUE。';
    Object.assign(banner.style, {
      position: 'fixed',
      top: '12px',
      left: '50%',
      transform: 'translateX(-50%)',
      zIndex: '2147483647',
      maxWidth: 'min(720px, calc(100vw - 32px))',
      padding: '10px 14px',
      border: '1px solid #f59e0b',
      borderRadius: '6px',
      background: '#fffbeb',
      color: '#111827',
      fontSize: '14px',
      lineHeight: '1.4',
      boxShadow: '0 8px 20px rgba(0, 0, 0, 0.16)',
      pointerEvents: 'none',
    });
    return banner;
  }

  function mapStep4PageState(snapshot = {}) {
    if (snapshot.invalidCode || snapshot.verificationVisible) return '';
    if (snapshot.emailAlreadyVerified) return 'already_verified';
    switch (String(snapshot.successState || snapshot.state || '')) {
      case 'step5':
      case 'profile':
        return 'profile';
      case 'passkey_enrollment':
      case 'passkey':
        return 'passkey';
      case 'logged_in_home':
      case 'home':
        return 'home';
      case 'email_already_verified_page':
      case 'already_verified':
        return 'already_verified';
      default:
        return '';
    }
  }

  function mapStep6PageState(snapshot = {}) {
    switch (String(snapshot.state || snapshot.pageState || '')) {
      case 'new_password_page':
      case 'new_password':
        return 'new_password';
      case 'email_already_verified_page':
      case 'already_verified':
        return 'already_verified';
      default:
        return '';
    }
  }

  function createManualEmailVerificationContentController(context = {}) {
    const documentRef = context.document || root.document;
    const runtime = getRuntime(context);
    const pageStateAdapter = getPageStateAdapter(context);
    const MutationObserverRef = context.MutationObserver || root.MutationObserver;
    const setIntervalRef = context.setInterval || root.setInterval?.bind(root);
    const clearIntervalRef = context.clearInterval || root.clearInterval?.bind(root);
    let pendingStatus = null;
    let banner = null;
    let intervalId = null;
    let observer = null;
    let started = false;
    let completedPendingKey = '';
    let inFlightCompletionKey = '';

    function getPendingKey(status) {
      return [
        normalizeStep(status?.step),
        Number(status?.tabId) || 0,
        Number(status?.startedAt) || 0,
      ].join(':');
    }

    function removeBanner() {
      if (banner?.remove) banner.remove();
      banner = null;
    }

    function renderBanner() {
      if (!documentRef?.body || banner) return;
      banner = createBanner(documentRef);
      documentRef.body.appendChild(banner);
    }

    function stopMonitoring() {
      if (intervalId !== null && clearIntervalRef) {
        clearIntervalRef(intervalId);
      }
      intervalId = null;
      if (observer) observer.disconnect();
      observer = null;
    }

    function clearPending() {
      pendingStatus = null;
      completedPendingKey = '';
      inFlightCompletionKey = '';
      removeBanner();
      stopMonitoring();
    }

    function sendRuntimeMessage(message) {
      return new Promise((resolve, reject) => {
        if (!runtime?.sendMessage) {
          reject(new Error('runtime.sendMessage is unavailable'));
          return;
        }
        let settled = false;
        const settle = (handler, value) => {
          if (settled) return;
          settled = true;
          handler(value);
        };
        try {
          const maybePromise = runtime.sendMessage(message, (response) => {
            const lastError = runtime.lastError || root.chrome?.runtime?.lastError || null;
            if (lastError) {
              settle(reject, new Error(lastError.message || String(lastError)));
              return;
            }
            settle(resolve, response);
          });
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise.then(
              (response) => settle(resolve, response),
              (error) => settle(reject, error),
            );
          }
        } catch (error) {
          settle(reject, error);
        }
      });
    }

    function isAcceptedCompletionResponse(response) {
      if (response === true) return true;
      if (!response || typeof response !== 'object') return false;
      if (response.error || response.ok === false || response.accepted === false) return false;
      return response.ok === true || response.accepted === true;
    }

    function sendCompletion(step, pageState, pendingKey) {
      inFlightCompletionKey = pendingKey;
      sendRuntimeMessage({
        type: COMPLETE_MESSAGE_TYPE,
        step,
        pageState,
      }).then((response) => {
        if (!isAcceptedCompletionResponse(response)) return;
        if (getPendingKey(pendingStatus) === pendingKey) {
          completedPendingKey = pendingKey;
        }
      }).catch(() => {
        // The monitor retries on the next DOM/interval check while the pending record remains active.
      }).finally(() => {
        if (inFlightCompletionKey === pendingKey) {
          inFlightCompletionKey = '';
        }
      });
    }

    function readMappedPageState(step) {
      try {
        if (step === 4 && typeof pageStateAdapter.getSignupVerificationPostSubmitState === 'function') {
          return mapStep4PageState(pageStateAdapter.getSignupVerificationPostSubmitState());
        }
        if (step === 6 && typeof pageStateAdapter.getSetGptPasswordPageState === 'function') {
          return mapStep6PageState(pageStateAdapter.getSetGptPasswordPageState());
        }
      } catch (error) {
        console.warn('[ManualEmailVerification] failed to inspect page state:', error?.message || error);
      }
      return '';
    }

    function checkForCompletion() {
      const step = normalizeStep(pendingStatus?.step);
      if (!pendingStatus?.active || !step) return;
      const pendingKey = getPendingKey(pendingStatus);
      if (completedPendingKey === pendingKey) return;
      if (inFlightCompletionKey === pendingKey) return;
      const pageState = readMappedPageState(step);
      if (!pageState) return;
      sendCompletion(step, pageState, pendingKey);
    }

    function startMonitoring() {
      if (intervalId === null && setIntervalRef) {
        intervalId = setIntervalRef(checkForCompletion, MONITOR_INTERVAL_MS);
      }
      if (!observer && MutationObserverRef && documentRef?.documentElement) {
        observer = new MutationObserverRef(checkForCompletion);
        observer.observe(documentRef.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
        });
      }
      checkForCompletion();
    }

    function applyStatus(status = {}) {
      if (!status?.active) {
        clearPending();
        return;
      }
      const step = normalizeStep(status.step);
      if (!step) {
        clearPending();
        return;
      }
      const nextStatus = {
        active: true,
        step,
        tabId: Number(status.tabId) || 0,
        reason: String(status.reason || ''),
        startedAt: Number(status.startedAt) || 0,
      };
      if (getPendingKey(nextStatus) !== getPendingKey(pendingStatus)) {
        completedPendingKey = '';
      }
      pendingStatus = nextStatus;
      renderBanner();
      startMonitoring();
    }

    function handleMessage(message = {}) {
      if (message?.type === STATUS_MESSAGE_TYPE) {
        applyStatus(message);
      }
    }

    function requestInitialStatus() {
      if (!runtime?.sendMessage) return;
      try {
        const maybePromise = runtime.sendMessage({ type: GET_STATUS_MESSAGE_TYPE }, (response) => {
          if (response) applyStatus(response);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then((response) => {
            if (response) applyStatus(response);
          }, () => {});
        }
      } catch (_error) {
        // The page can still receive a later MANUAL_EMAIL_VERIFICATION_STATUS broadcast.
      }
    }

    function start() {
      if (started) return;
      started = true;
      if (runtime?.onMessage?.addListener) {
        runtime.onMessage.addListener(handleMessage);
      }
      requestInitialStatus();
    }

    function stop() {
      clearPending();
      if (started && runtime?.onMessage?.removeListener) {
        runtime.onMessage.removeListener(handleMessage);
      }
      started = false;
    }

    return {
      start,
      stop,
      applyStatus,
      checkForCompletion,
    };
  }

  root.createManualEmailVerificationContentController = createManualEmailVerificationContentController;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      createManualEmailVerificationContentController,
      mapStep4PageState,
      mapStep6PageState,
    };
  } else {
    const controller = createManualEmailVerificationContentController();
    controller.start();
  }
})(typeof self !== 'undefined' ? self : globalThis);
