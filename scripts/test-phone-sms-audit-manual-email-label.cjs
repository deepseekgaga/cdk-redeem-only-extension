const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const rootDir = path.join(__dirname, '..');

test('phone SMS audit allows the exact manual email verification label', () => {
  const result = spawnSync(process.execPath, ['scripts/audit-no-phone-sms.mjs'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  assert.equal(
    result.status,
    0,
    result.stderr || result.stdout
  );
  assert.match(result.stdout, /No phone SMS signup remnants found\./);
});
