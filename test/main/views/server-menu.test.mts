// The tray tells the truth about which server is in force, and a server change asks first in words
// that say what ends and what stays.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  serverMenuItems,
  changeServerConsent,
  stillListedNotice,
} from '#built/main/views/tray-presentation.js';
import { mainSource } from '../main-source.mts';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// The tray is handed the whole config state; the menu reads only the fields its type names.
const menu = (state: object | null) =>
  serverMenuItems(state as Parameters<typeof serverMenuItems>[0]);
test('a saved server silently overridden by the environment is named in the menu, and cannot be "changed" into a file the variable would ignore', () => {
  const items = menu({
    status: 'env',
    origin: 'https://env.example.com',
    envOrigin: 'https://env.example.com',
    fileOrigin: 'https://saved.example.com',
    envOverrides: true,
  });
  assert.deepEqual(
    items.map((i) => i.kind),
    ['server-note'],
  );
  assert.equal(items[0].label, 'Using DOCKVAULT_SERVER override');
  assert.equal(items[0].enabled, false);
});

test('an environment value equal to the saved one, or with nothing saved, needs no note and offers no change', () => {
  const same = menu({
    status: 'env',
    origin: 'https://a.example.com',
    envOrigin: 'https://a.example.com',
    fileOrigin: 'https://a.example.com',
    envOverrides: false,
  });
  assert.deepEqual(same, []);
  const saved = menu({
    status: 'ok',
    origin: 'https://a.example.com',
    envOrigin: null,
    fileOrigin: 'https://a.example.com',
    envOverrides: false,
  });
  assert.deepEqual(
    saved.map((i) => i.label),
    ['Change server…'],
  );
});

test('with no server in force the tray offers the setup screen, never a blank state', () => {
  assert.deepEqual(
    menu({
      status: 'absent',
      origin: null,
      envOrigin: null,
      fileOrigin: null,
      envOverrides: false,
    }),
    [{ kind: 'setup-server', label: 'Set up server…' }],
  );
  assert.deepEqual(
    menu({
      status: 'unreadable',
      origin: null,
      envOrigin: null,
      fileOrigin: null,
      envOverrides: false,
    }),
    [{ kind: 'setup-server', label: 'Set up server…' }],
  );
  assert.deepEqual(menu(null), []);
  const { tooltip } = require('#built/main/views/tray-presentation.js');
  const model = { state: 'idle', condition: 'not-configured' };
  assert.equal(
    tooltip(model, 'unlocked', null, { server: { origin: null } }),
    'DockVault — Not connected',
  );
  assert.equal(
    tooltip(model, 'unlocked', null, { server: { origin: 'https://a.example.com' } }),
    'DockVault',
  );
});

test('the change-server consent names the old server, what ends, and that files stay', () => {
  const c = changeServerConsent('vault.example.com');
  assert.equal(
    c.message,
    'Switching servers signs you out and removes this computer from sync on vault.example.com. Files already synced stay in their folders.',
  );
  assert.deepEqual(c.buttons, ['Cancel', 'Switch server']);
  assert.match(changeServerConsent('').message, /on the current server\./);
});

test('a switch that could not remove this computer from the old server says so and names the server', () => {
  const n = stillListedNotice('vault.example.com');
  assert.match(n.detail, /couldn't confirm that vault\.example\.com removed this computer/);
  assert.match(n.detail, /remove it from that server/);
});

// The consent promises that the switch removes this computer from the old server. That step was once an empty
// function, so this reads the app's own switch and checks the order it needs.
test('switching servers removes this computer from the old server', () => {
  const main = mainSource().replace(/\r\n/g, '\n');
  const bodyOf = (name) => {
    const at = main.indexOf(`async function ${name}(`);
    assert.ok(at > 0, name);
    return main.slice(at, main.indexOf('\n}\n', at));
  };
  const inOrder = (body, steps) =>
    steps.reduce((from, step) => {
      const at = body.indexOf(step, from);
      assert.ok(at >= from, `in order: ${step}`);
      return at + step.length;
    }, 0);
  inOrder(bodyOf('changeServer'), [
    'await forgetServerRelationship(s.origin)',
    'if (stillListedOn)',
    'stillListedNotice(',
  ]);
  inOrder(bodyOf('forgetServerRelationship'), [
    'await resolveAccountToken()',
    'tokenStore.clearSession(dir)',
    'storedConfig().map(',
    'syncConfigStore.saveConfig(safeStorage, dir, [])',
    'for (const vaultId of vaultIds)',
    'appState.daemon.forgetVault(vaultId)',
    'await forgetDeviceOn(origin, token)',
  ]);
  inOrder(bodyOf('forgetDeviceOn'), [
    'await deviceRegister.leaveServer(',
    'deviceRegister.forgetDevice(',
    'deviceSecretStore.clearDeviceSecret(dir)',
    'return stillListedOn',
  ]);
});

test('with no server in force the glance says so even while the app is locked — the lock cannot outrank a server that was never set', () => {
  const { tooltip } = require('#built/main/views/tray-presentation.js');
  const { STATE } = require('#built/main/sync/sync-status-model.js');
  // A paused-locked model is the strongest competing glance; without a server nothing behind it can be
  // true, so "Not connected" wins. The two inputs are named, so neither can slide into the other's slot.
  const pausedLocked = {
    state: STATE.PAUSED,
    reason: 'locked',
    condition: null,
    online: true,
    label: 'Paused',
    vaults: [{ vault: 'v1', state: STATE.PAUSED, reason: 'locked' }],
  };
  assert.equal(
    tooltip(pausedLocked, null, null, { server: { origin: null }, lockReason: 'os-lock' }),
    'DockVault — Not connected',
  );
  // With a server in force the same model reads as the lock, so the precedence is a rule and not an accident.
  assert.equal(
    tooltip(pausedLocked, null, null, {
      server: { origin: 'https://a.example.com' },
      lockReason: 'os-lock',
    }),
    'DockVault — Locked',
  );
  // The options are order-independent and each is optional.
  assert.equal(
    tooltip(pausedLocked, null, null, { lockReason: 'sleep' }),
    'DockVault — Sync paused since sleep — Resume sync to continue',
  );
});
