const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const modulePath = path.join(repoRoot, 'content', 'manual-email-verification.js');

function loadModule() {
  delete require.cache[require.resolve(modulePath)];
  return require(modulePath);
}

function createElement(tagName = 'div') {
  const attributes = new Map();
  const children = [];
  const listeners = new Map();
  return {
    tagName: String(tagName).toUpperCase(),
    style: {},
    children,
    parentNode: null,
    textContent: '',
    setAttribute(name, value) {
      attributes.set(String(name), String(value));
    },
    getAttribute(name) {
      return attributes.get(String(name)) || null;
    },
    appendChild(child) {
      child.parentNode = this;
      children.push(child);
      return child;
    },
    remove() {
      if (!this.parentNode) return;
      const index = this.parentNode.children.indexOf(this);
      if (index >= 0) this.parentNode.children.splice(index, 1);
      this.parentNode = null;
    },
    addEventListener(type, handler) {
      listeners.set(type, handler);
    },
    click() {
      const handler = listeners.get('click');
      if (handler) handler({ type: 'click', target: this });
    },
    matches(selector) {
      return selector.split(',').some((part) => {
        const trimmed = part.trim().toLowerCase();
        if (trimmed === this.tagName.toLowerCase()) return true;
        return trimmed === `[data-testid="${this.getAttribute('data-testid')}"]`;
      });
    },
  };
}

function createFakeDocument() {
  const body = createElement('body');
  const documentElement = createElement('html');
  const queriedSelectors = [];
  return {
    body,
    documentElement,
    queriedSelectors,
    createElement,
    querySelector(selector) {
      queriedSelectors.push(String(selector));
      return null;
    },
    querySelectorAll(selector) {
      queriedSelectors.push(String(selector));
      return [];
    },
  };
}

function flattenElements(root) {
  const elements = [];
  const visit = (node) => {
    elements.push(node);
    for (const child of node.children || []) visit(child);
  };
  visit(root);
  return elements;
}

function findManualBanner(document) {
  return flattenElements(document.body).filter((element) => (
    element.getAttribute?.('data-manual-email-verification-banner') === '1'
  ));
}

function createRuntime() {
  const sent = [];
  const listeners = [];
  const completionResponses = [];
  return {
    sent,
    listeners,
    completionResponses,
    onMessage: {
      addListener(listener) {
        listeners.push(listener);
      },
      removeListener(listener) {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      },
    },
    sendMessage(message, callback) {
      sent.push(message);
      if (message?.type === 'MANUAL_EMAIL_VERIFICATION_COMPLETE') {
        const next = completionResponses.length ? completionResponses.shift() : { mode: 'promise', response: { ok: true } };
        if (next.mode === 'reject') {
          return Promise.reject(next.error || new Error('completion rejected'));
        }
        const response = next.response;
        if (next.mode === 'callback-last-error') {
          this.lastError = next.error || { message: 'runtime callback failed' };
          if (typeof callback === 'function') callback(response);
          this.lastError = null;
          return undefined;
        }
        if (next.mode === 'callback') {
          if (typeof callback === 'function') callback(response);
          return undefined;
        }
        return Promise.resolve(response);
      }
      if (typeof callback === 'function') callback({ active: false });
      return undefined;
    },
    emit(message) {
      for (const listener of listeners) {
        listener(message, {}, () => {});
      }
    },
  };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function createController(options = {}) {
  const document = createFakeDocument();
  const runtime = createRuntime();
  const intervals = [];
  const observers = [];
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      this.callback([]);
    }
  }
  let signupState = { verificationVisible: true, invalidCode: false, successState: '' };
  let passwordState = { state: 'email_verification_page' };
  const api = loadModule();
  const controller = api.createManualEmailVerificationContentController({
    document,
    runtime,
    MutationObserver: FakeMutationObserver,
    setInterval(callback) {
      intervals.push(callback);
      return intervals.length;
    },
    clearInterval() {},
    pageStateAdapter: {
      getSignupVerificationPostSubmitState: () => ({ ...signupState }),
      getSetGptPasswordPageState: () => ({ ...passwordState }),
    },
    ...options,
  });

  return {
    controller,
    document,
    runtime,
    intervals,
    observers,
    setSignupState: (next) => {
      signupState = { ...signupState, ...next };
    },
    setPasswordState: (next) => {
      passwordState = { ...passwordState, ...next };
    },
    tick: () => {
      for (const interval of intervals) interval();
      for (const observer of observers) observer.trigger();
    },
  };
}

function startPending(fixture, status = {}) {
  fixture.controller.start();
  fixture.runtime.emit({
    type: 'MANUAL_EMAIL_VERIFICATION_STATUS',
    active: true,
    step: 4,
    tabId: 77,
    ...status,
  });
}

test('renders one non-blocking manual-code banner and avoids duplicate banners', () => {
  const fixture = createController();
  startPending(fixture);
  fixture.runtime.emit({ type: 'MANUAL_EMAIL_VERIFICATION_STATUS', active: true, step: 4, tabId: 77 });

  const banners = findManualBanner(fixture.document);
  assert.equal(banners.length, 1);
  assert.match(banners[0].textContent, /需要人工取码/);
  assert.match(banners[0].textContent, /页面现有验证码输入框/);
  assert.match(banners[0].textContent, /CONTINUE/);
  assert.equal(banners[0].style.position, 'fixed');
  assert.equal(banners[0].style.pointerEvents, 'none');
});

test('inactive status removes the banner and resets pending completion', () => {
  const fixture = createController();
  startPending(fixture);
  fixture.runtime.emit({ type: 'MANUAL_EMAIL_VERIFICATION_STATUS', active: false });

  assert.equal(findManualBanner(fixture.document).length, 0);
  fixture.setSignupState({ successState: 'step5' });
  fixture.tick();
  assert.equal(
    fixture.runtime.sent.some((message) => message.type === 'MANUAL_EMAIL_VERIFICATION_COMPLETE'),
    false,
  );
});

test('creates no input or button and never queries OTP/code selectors', () => {
  const fixture = createController();
  startPending(fixture);

  const elements = flattenElements(fixture.document.body);
  assert.equal(elements.some((element) => element.matches('input, button, textarea')), false);
  assert.equal(
    fixture.document.queriedSelectors.some((selector) => /otp|one.?time|code|verification/i.test(selector)),
    false,
  );
});

test('verification and invalid states keep waiting even after user clicks page continue', () => {
  const fixture = createController();
  startPending(fixture);

  fixture.tick();
  fixture.setSignupState({ verificationVisible: true, invalidCode: true, successState: '' });
  fixture.tick();

  assert.equal(
    fixture.runtime.sent.some((message) => message.type === 'MANUAL_EMAIL_VERIFICATION_COMPLETE'),
    false,
  );
});

test('Step 4 terminal page transitions send one completion with mapped pageState and no code', () => {
  const mappings = [
    ['step5', 'profile'],
    ['passkey_enrollment', 'passkey'],
    ['logged_in_home', 'home'],
    ['email_already_verified_page', 'already_verified'],
    ['already_verified', 'already_verified'],
  ];

  for (const [successState, pageState] of mappings) {
    const fixture = createController();
    startPending(fixture);
    fixture.setSignupState({ verificationVisible: false, invalidCode: false, successState });
    fixture.tick();
    fixture.tick();

    const completions = fixture.runtime.sent.filter((message) => message.type === 'MANUAL_EMAIL_VERIFICATION_COMPLETE');
    assert.equal(completions.length, 1, successState);
    assert.deepEqual(completions[0], {
      type: 'MANUAL_EMAIL_VERIFICATION_COMPLETE',
      step: 4,
      pageState,
    });
    assert.equal(Object.hasOwn(completions[0], 'code'), false);
    assert.equal(Object.hasOwn(completions[0], 'tabId'), false);
  }
});

test('completion retries after rejected or unsuccessful acknowledgement', async () => {
  const cases = [
    { mode: 'reject', error: new Error('runtime closed') },
    { mode: 'promise', response: { ok: false } },
    { mode: 'promise', response: { error: 'not accepted' } },
    { mode: 'callback-last-error', error: { message: 'Receiving end does not exist' }, response: { ok: true } },
  ];

  for (const failedResponse of cases) {
    const fixture = createController();
    fixture.runtime.completionResponses.push(failedResponse, { mode: 'promise', response: { ok: true } });
    startPending(fixture);
    fixture.setSignupState({ verificationVisible: false, invalidCode: false, successState: 'step5' });

    fixture.tick();
    await flushPromises();
    fixture.tick();
    await flushPromises();

    const completions = fixture.runtime.sent.filter((message) => message.type === 'MANUAL_EMAIL_VERIFICATION_COMPLETE');
    assert.equal(completions.length, 2, failedResponse.mode);
  }
});

test('accepted completion acknowledgement prevents duplicate sends', async () => {
  const fixture = createController();
  fixture.runtime.completionResponses.push({ mode: 'promise', response: { ok: true } });
  startPending(fixture);
  fixture.setSignupState({ verificationVisible: false, invalidCode: false, successState: 'step5' });

  fixture.tick();
  await flushPromises();
  fixture.tick();
  await flushPromises();

  const completions = fixture.runtime.sent.filter((message) => message.type === 'MANUAL_EMAIL_VERIFICATION_COMPLETE');
  assert.equal(completions.length, 1);
});

test('stop removes the runtime listener and start re-adds exactly one listener', () => {
  const fixture = createController();

  fixture.controller.start();
  assert.equal(fixture.runtime.listeners.length, 1);
  fixture.controller.start();
  assert.equal(fixture.runtime.listeners.length, 1);

  fixture.controller.stop();
  assert.equal(fixture.runtime.listeners.length, 0);

  fixture.controller.start();
  assert.equal(fixture.runtime.listeners.length, 1);
});

test('Step 6 terminal page transitions send mapped completion states', () => {
  const mappings = [
    ['new_password_page', 'new_password'],
    ['email_already_verified_page', 'already_verified'],
  ];

  for (const [state, pageState] of mappings) {
    const fixture = createController();
    startPending(fixture, { step: 6 });
    fixture.setPasswordState({ state });
    fixture.tick();
    fixture.tick();

    const completions = fixture.runtime.sent.filter((message) => message.type === 'MANUAL_EMAIL_VERIFICATION_COMPLETE');
    assert.equal(completions.length, 1, state);
    assert.deepEqual(completions[0], {
      type: 'MANUAL_EMAIL_VERIFICATION_COMPLETE',
      step: 6,
      pageState,
    });
  }
});

test('invalid or unknown states do not complete manual verification', () => {
  const cases = [
    { step: 4, signup: { verificationVisible: false, invalidCode: false, successState: 'unknown' } },
    { step: 6, password: { state: 'email_verification_page' } },
    { step: 6, password: { state: 'unknown' } },
  ];

  for (const scenario of cases) {
    const fixture = createController();
    startPending(fixture, { step: scenario.step });
    if (scenario.signup) fixture.setSignupState(scenario.signup);
    if (scenario.password) fixture.setPasswordState(scenario.password);
    fixture.tick();

    assert.equal(
      fixture.runtime.sent.some((message) => message.type === 'MANUAL_EMAIL_VERIFICATION_COMPLETE'),
      false,
    );
  }
});

test('requests current manual email verification status at startup', () => {
  const fixture = createController();
  fixture.controller.start();

  assert.deepEqual(fixture.runtime.sent[0], { type: 'GET_MANUAL_EMAIL_VERIFICATION_STATUS' });
});

test('manifest and dynamic registry inject manual verification after signup-page and only once', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'manifest.json'), 'utf8'));
  const authScripts = manifest.content_scripts[0].js;
  assert.ok(authScripts.includes('content/signup-page.js'));
  assert.ok(authScripts.includes('content/manual-email-verification.js'));
  assert.equal(authScripts.indexOf('content/signup-page.js') < authScripts.indexOf('content/manual-email-verification.js'), true);
  assert.equal(new Set(authScripts).size, authScripts.length);

  const registry = require('../background/bootstrap/content-script-registry.js').createContentScriptRegistry();
  const files = registry.getSignupPageInjectFiles();
  assert.ok(files.includes('content/signup-page.js'));
  assert.ok(files.includes('content/manual-email-verification.js'));
  assert.equal(files.indexOf('content/signup-page.js') < files.indexOf('content/manual-email-verification.js'), true);
  assert.equal(new Set(files).size, files.length);
});
