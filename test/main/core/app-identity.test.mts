// The identity the running app reports and the identity the installers are built with are the same
// values, read from the same place; the installer hook removes exactly the login item the app creates.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { APP_ID, LOGIN_ITEM_NAME } from '#built/main/core/app-identity.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..', '..', '..');

test('the build configuration uses the shared application id', () => {
  const config = require(path.join(root, 'electron-builder.ts'));
  assert.equal(config.appId, APP_ID);
  assert.match(
    APP_ID,
    /^[a-z]+([.][a-z0-9-]+)+$/,
    'reverse-domain form, as macOS and Windows expect',
  );
});

test('the Windows uninstaller removes exactly the login item the app registers', () => {
  const nsh = fs.readFileSync(path.join(root, 'build', 'installer.nsh'), 'utf8');
  const runKey = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  const approvedKey =
    'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
  assert.ok(
    nsh.includes(`DeleteRegValue HKCU "${runKey}" "${LOGIN_ITEM_NAME}"`),
    'Run value removed by the shared name',
  );
  assert.ok(
    nsh.includes(`DeleteRegValue HKCU "${approvedKey}" "${LOGIN_ITEM_NAME}"`),
    'startup-approval flag removed by the shared name',
  );
  // No other value name is touched, so the hook cannot drift to a stale name.
  const names = [...nsh.matchAll(/DeleteRegValue HKCU "[^"]+" "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(names)], [LOGIN_ITEM_NAME]);
  // An install over an existing one runs this same uninstaller with the updated flag first; the login item
  // must survive that, so both removals sit inside the not-updated guard and nowhere else.
  const guarded = nsh.match(/\$\{ifNot\} \$\{isUpdated\}([\s\S]*?)\$\{endIf\}/);
  assert.ok(guarded, 'the removals are wrapped in the not-updated guard');
  assert.equal(
    (guarded[1].match(/DeleteRegValue/g) || []).length,
    2,
    'both removals are inside the guard',
  );
  assert.equal(
    (nsh.match(/DeleteRegValue/g) || []).length,
    2,
    'and there are no removals outside it',
  );
});

test('the uninstaller names the real data folder, which follows the package name', () => {
  const nsh = fs.readFileSync(path.join(root, 'build', 'installer.nsh'), 'utf8');
  const { name } = require(path.join(root, 'package.json'));
  // Electron derives the user-data folder from the package name. The hook used to spell that folder
  // out, which meant a rename of the package would leave the uninstaller pointing at, and offering to
  // delete, a folder that no longer existed. It now goes through the define electron-builder fills
  // from that same package name (-DAPP_PACKAGE_NAME), so the two cannot drift apart — and this asserts
  // there is no hand-copied name left to drift.
  const targets = [...nsh.matchAll(/\$APPDATA\\(\$\{APP_PACKAGE_NAME\}|[^"\s\\]+)/g)].map(
    (m) => m[1],
  );
  assert.ok(targets.length > 0, 'the uninstaller says something about the data folder');
  assert.deepEqual(
    [...new Set(targets)],
    ['${APP_PACKAGE_NAME}'],
    'every mention goes through the define',
  );
  // What this last line does NOT do is prove the define equals the package name. That link is
  // electron-builder's — it passes -DAPP_PACKAGE_NAME from the app's name, which is this field —
  // and is not ours to assert. What it pins is the literal the rest of the repo spells out: the
  // folder the app really writes to, and the one the README tells people about. A rename then has
  // to be a deliberate edit here rather than a silent divergence.
  assert.equal(name, 'dockvault-desktop');
});

test('the login-item name is a plain registry value name, and it is the app id Electron reads it under', () => {
  assert.match(LOGIN_ITEM_NAME, /^[A-Za-z0-9. ]+$/);
  assert.equal(LOGIN_ITEM_NAME, APP_ID);
});
