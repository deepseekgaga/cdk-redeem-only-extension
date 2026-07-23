const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rootDir = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(rootDir, 'sidepanel/sidepanel.html'), 'utf8');
const domBindingsSource = fs.readFileSync(path.join(rootDir, 'sidepanel/dom-bindings.js'), 'utf8');
const controllerSource = fs.readFileSync(path.join(rootDir, 'sidepanel/sidepanel-app-controller.js'), 'utf8');
const manualEmailLabel = '\u4eba\u5de5\u63a5\u7801';

test('manual email toggle appears immediately after the Step4/6 code wait setting', () => {
  const waitInputIndex = html.indexOf('id="input-signup-verification-code-wait-seconds"');
  const toggleLabelIndex = html.indexOf(manualEmailLabel, waitInputIndex);
  const listStartIndex = html.indexOf('<div class="icloud-card">', waitInputIndex);

  assert.notEqual(waitInputIndex, -1);
  assert.notEqual(toggleLabelIndex, -1);
  assert.ok(toggleLabelIndex < listStartIndex);

  const rowSnippet = html.slice(waitInputIndex, listStartIndex);
  assert.match(rowSnippet, /id="input-manual-email-verification-enabled"/);
  assert.match(rowSnippet, /type="checkbox"/);
  assert.ok(rowSnippet.includes(manualEmailLabel));
});

test('DOM bindings expose the manual email verification input', () => {
  assert.match(
    domBindingsSource,
    /const inputManualEmailVerificationEnabled = document\.getElementById\('input-manual-email-verification-enabled'\);/
  );
  assert.match(domBindingsSource, /\binputManualEmailVerificationEnabled,\s*\r?\n/);
});

test('app controller wires manual email setting through state, payload, and generic autosave', () => {
  const destructuringStart = controllerSource.indexOf('const {', controllerSource.indexOf('function buildRuntimeMessageControllerScopeValues'));
  const destructuringEnd = controllerSource.indexOf('} = buildRuntimeMessageControllerScopeValues();', destructuringStart);
  const destructuringSource = controllerSource.slice(destructuringStart, destructuringEnd);
  assert.match(destructuringSource, /\binputManualEmailVerificationEnabled,/);

  const applyStart = controllerSource.indexOf('function applySettingsState');
  const restoreStart = controllerSource.indexOf('async function restoreState', applyStart);
  const applySource = controllerSource.slice(applyStart, restoreStart);
  assert.match(
    applySource,
    /inputManualEmailVerificationEnabled\.checked = Boolean\(normalizedState\.manualEmailVerificationEnabled\);/
  );

  const collectStart = controllerSource.indexOf('function collectSettingsPayload');
  const normalizeStart = controllerSource.indexOf('function normalizeLocalCpaStep9Mode', collectStart);
  const collectSource = controllerSource.slice(collectStart, normalizeStart);
  assert.match(
    collectSource,
    /manualEmailVerificationEnabled:\s*typeof inputManualEmailVerificationEnabled !== 'undefined' && inputManualEmailVerificationEnabled\s*\?\s*Boolean\(inputManualEmailVerificationEnabled\.checked\)\s*:\s*false,/
  );

  assert.match(
    controllerSource,
    /settingsFieldBindings\.bindChange\(inputManualEmailVerificationEnabled,\s*{\s*key: 'manualEmailVerificationEnabled',\s*normalize: \(value\) => Boolean\(value\),\s*}\);/
  );
});
