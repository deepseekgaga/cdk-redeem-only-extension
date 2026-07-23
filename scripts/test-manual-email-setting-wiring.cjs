const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rootDir = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(rootDir, 'sidepanel/sidepanel.html'), 'utf8');
const domBindingsSource = fs.readFileSync(path.join(rootDir, 'sidepanel/dom-bindings.js'), 'utf8');
const controllerSource = fs.readFileSync(path.join(rootDir, 'sidepanel/sidepanel-app-controller.js'), 'utf8');
const manualEmailLabel = '\u4eba\u5de5\u63a5\u7801';

test('manual email toggle appears immediately after the global Step4/6 code wait setting', () => {
  const toggleMatches = [...html.matchAll(/id="input-manual-email-verification-enabled"/g)];
  assert.equal(toggleMatches.length, 1);

  const waitRowIndex = html.indexOf('id="row-set-gpt-password-verification-wait-seconds"');
  const waitRowEnd = html.indexOf('</div>', waitRowIndex);
  const nextRowStart = html.indexOf('<div', waitRowEnd + '</div>'.length);
  const nextRowEnd = html.indexOf('</div>', nextRowStart);
  const customPoolRowIndex = html.indexOf('id="row-custom-email-pool"');
  const tempEmailRowIndex = html.indexOf('id="row-temp-email-base-url"', customPoolRowIndex);
  const customPoolSection = html.slice(customPoolRowIndex, tempEmailRowIndex);

  assert.notEqual(waitRowIndex, -1);
  assert.notEqual(nextRowStart, -1);
  assert.notEqual(customPoolRowIndex, -1);
  assert.notEqual(tempEmailRowIndex, -1);

  const rowSnippet = html.slice(nextRowStart, nextRowEnd);
  assert.match(rowSnippet, /id="input-manual-email-verification-enabled"/);
  assert.match(rowSnippet, /type="checkbox"/);
  assert.ok(rowSnippet.includes(manualEmailLabel));
  assert.doesNotMatch(customPoolSection, /id="input-manual-email-verification-enabled"/);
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
