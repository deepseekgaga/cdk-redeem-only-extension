const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const rootDir = path.join(__dirname, '..');
const MODULE_PATH = path.join(rootDir, 'sidepanel', 'manual-email-verification-status.js');

function loadModule() {
  delete globalThis.SidepanelManualEmailVerificationStatus;
  delete require.cache[MODULE_PATH];
  return require(MODULE_PATH);
}

function createElement(tagName = 'div') {
  return {
    tagName: tagName.toUpperCase(),
    hidden: false,
    textContent: '',
    children: [],
    style: {},
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    querySelector(selector) {
      if (selector === 'input' || selector === 'button') {
        return this.children.find((child) => child.tagName.toLowerCase() === selector) || null;
      }
      return null;
    },
  };
}

function createHarness() {
  const bar = createElement('div');
  bar.hidden = true;
  const text = createElement('span');
  const elements = new Map([
    ['manual-email-verification-status', bar],
    ['manual-email-verification-status-text', text],
  ]);
  const listeners = [];
  const sent = [];
  const runtime = {
    lastError: null,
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
      if (typeof callback === 'function') {
        callback({ active: false });
      }
      return Promise.resolve({ active: false });
    },
  };
  const controller = loadModule().createManualEmailVerificationStatusController({
    document: {
      getElementById(id) {
        return elements.get(id) || null;
      },
    },
    chromeApi: { runtime },
  });
  return { bar, text, listeners, sent, runtime, controller };
}

test('manual email verification status controller exposes the browser global factory', () => {
  const moduleApi = loadModule();

  assert.equal(typeof moduleApi.createManualEmailVerificationStatusController, 'function');
  assert.equal(
    globalThis.SidepanelManualEmailVerificationStatus.createManualEmailVerificationStatusController,
    moduleApi.createManualEmailVerificationStatusController
  );
});

test('inactive status hides and clears the compact status row', () => {
  const { bar, text, controller } = createHarness();

  controller.renderStatus({ active: true, step: 4, reason: 'manual' });
  assert.equal(bar.hidden, false);
  assert.match(text.textContent, /第4步等待人工取码/);

  controller.renderStatus({ active: false });

  assert.equal(bar.hidden, true);
  assert.equal(bar.style.display, 'none');
  assert.equal(text.textContent, '');
});

test('active Step 4 and Step 6 states render localized wait labels and concise reasons', () => {
  const { bar, text, controller } = createHarness();

  controller.renderStatus({ active: true, step: 4, reason: 'manual' });
  assert.equal(bar.hidden, false);
  assert.equal(bar.style.display, 'flex');
  assert.equal(text.textContent, '第4步等待人工取码：人工取码模式');

  controller.renderStatus({ active: true, step: 6, reason: 'stale_timestamp' });
  assert.equal(text.textContent, '第6步等待人工取码：验证码时间过旧');

  controller.renderStatus({ active: true, step: 4, reason: 'future_timestamp' });
  assert.equal(text.textContent, '第4步等待人工取码：验证码时间超前');

  controller.renderStatus({ active: true, step: 4, reason: 'missing_timestamp' });
  assert.equal(text.textContent, '第4步等待人工取码：缺少收信时间');

  controller.renderStatus({ active: true, step: 4, reason: 'untrusted_timestamp' });
  assert.equal(text.textContent, '第4步等待人工取码：收信时间不可信');

  controller.renderStatus({ active: true, step: 6, reason: 'fetch_failed' });
  assert.equal(text.textContent, '第6步等待人工取码：自动取码失败');
});

test('status row never creates an input or continue button', () => {
  const { bar, controller } = createHarness();

  controller.renderStatus({ active: true, step: 4, reason: 'manual' });

  assert.equal(bar.querySelector('input'), null);
  assert.equal(bar.querySelector('button'), null);
});

test('start registers one listener, requests current status, and stop removes it', () => {
  const { listeners, sent, controller } = createHarness();

  controller.start();
  controller.start();

  assert.equal(listeners.length, 1);
  assert.deepEqual(sent[0], { type: 'GET_MANUAL_EMAIL_VERIFICATION_STATUS', source: 'sidepanel' });

  controller.stop();
  assert.equal(listeners.length, 0);
});

test('runtime status broadcasts update the bar and ignore other messages', () => {
  const { listeners, text, controller } = createHarness();

  controller.start();
  listeners[0]({ type: 'IGNORED', active: true, step: 4, reason: 'manual' });
  assert.equal(text.textContent, '');

  listeners[0]({ type: 'MANUAL_EMAIL_VERIFICATION_STATUS', active: true, step: 6, reason: 'manual' });
  assert.equal(text.textContent, '第6步等待人工取码：人工取码模式');
});

test('startup request handles callback, promise, and runtime.lastError without throwing', async () => {
  const moduleApi = loadModule();
  const listeners = [];
  const sent = [];
  const runtime = {
    lastError: null,
    onMessage: {
      addListener(listener) {
        listeners.push(listener);
      },
      removeListener() {},
    },
    sendMessage(message, callback) {
      sent.push(message);
      runtime.lastError = { message: 'worker unavailable' };
      if (typeof callback === 'function') callback(undefined);
      runtime.lastError = null;
      return Promise.resolve({ active: true, step: 4, reason: 'fetch_failed' });
    },
  };
  const bar = createElement('div');
  const text = createElement('span');
  const controller = moduleApi.createManualEmailVerificationStatusController({
    document: {
      getElementById(id) {
        return id === 'manual-email-verification-status' ? bar : text;
      },
    },
    chromeApi: { runtime },
  });

  controller.start();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(sent.length, 1);
  assert.equal(text.textContent, '第4步等待人工取码：自动取码失败');
});

test('sidepanel html places status markup after status bar and before auto-continue without controls', () => {
  const html = fs.readFileSync(path.join(rootDir, 'sidepanel', 'sidepanel.html'), 'utf8');
  const statusIndex = html.indexOf('id="status-bar"');
  const manualIndex = html.indexOf('id="manual-email-verification-status"');
  const manualTextIndex = html.indexOf('id="manual-email-verification-status-text"');
  const autoContinueIndex = html.indexOf('id="auto-continue-bar"');
  const manualBlock = html.slice(manualIndex, autoContinueIndex);

  assert.ok(statusIndex >= 0);
  assert.ok(manualIndex > statusIndex);
  assert.ok(manualTextIndex > manualIndex);
  assert.ok(autoContinueIndex > manualIndex);
  assert.doesNotMatch(manualBlock, /<input\b/i);
  assert.doesNotMatch(manualBlock, /<button\b/i);
});

test('sidepanel html includes the status script after runtime messages and before app controller', () => {
  const html = fs.readFileSync(path.join(rootDir, 'sidepanel', 'sidepanel.html'), 'utf8');
  const runtimeIndex = html.indexOf('src="runtime-message-controller.js"');
  const statusIndex = html.indexOf('src="manual-email-verification-status.js"');
  const appIndex = html.indexOf('src="sidepanel-app-controller.js"');

  assert.ok(runtimeIndex >= 0);
  assert.ok(statusIndex > runtimeIndex);
  assert.ok(appIndex > statusIndex);
});
