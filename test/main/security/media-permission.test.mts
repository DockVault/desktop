/*
 * Calls in the vault page may use the microphone, the camera and a chosen speaker; nothing else gets anything.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { grantsRequest, passesCheck } from '#built/main/security/media-permission.js';

const APP = 'dockvault://app';
const VAULT = 'dockvault://app/';
const call = {
  permission: 'media',
  requestingUrl: VAULT,
  isMainFrame: true,
  mediaTypes: ['audio', 'video'],
  fromMainWindow: true,
};

test('a call in the vault page gets the microphone and the camera', () => {
  assert.equal(grantsRequest(call, APP), true);
  assert.equal(grantsRequest({ ...call, mediaTypes: ['audio'] }, APP), true);
  assert.equal(
    grantsRequest({ ...call, requestingUrl: 'dockvault://app/index.html#chat' }, APP),
    true,
  );
  assert.equal(
    grantsRequest({ ...call, permission: 'speaker-selection', mediaTypes: null }, APP),
    true,
  );
});

test('anything else asking is refused', () => {
  const refused: [string, object][] = [
    ['another permission', { permission: 'notifications' }],
    ['screen sharing', { permission: 'display-capture' }],
    ['geolocation', { permission: 'geolocation' }],
    ['a frame inside the page', { isMainFrame: false }],
    ['another window', { fromMainWindow: false }],
    ["the shell's own page", { requestingUrl: 'dockvault://app/__dv_shell__/server-setup.html' }],
    ['the session seed page', { requestingUrl: 'dockvault://app/__dv_session_seed__' }],
    ['another origin', { requestingUrl: 'https://vault.example.com/' }],
    ['a blob frame', { requestingUrl: 'blob:dockvault://app/1234' }],
    ['no address', { requestingUrl: null }],
    ['nothing to capture', { mediaTypes: [] }],
    ['no media types at all', { mediaTypes: null }],
    ['something besides sound and picture', { mediaTypes: ['audio', 'screen'] }],
  ];
  for (const [name, change] of refused)
    assert.equal(grantsRequest({ ...call, ...change }, APP), false, name);
});

test('checks pass for the vault page in the main window only, for media and speakers', () => {
  const check = {
    permission: 'media',
    requestingOrigin: APP,
    requestingUrl: VAULT,
    isMainFrame: true,
    fromMainWindow: true,
  };
  assert.equal(passesCheck(check, APP), true);
  assert.equal(passesCheck({ ...check, requestingUrl: null }, APP), true, 'by origin alone');
  assert.equal(passesCheck({ ...check, mediaTypes: ['audio'] }, APP), true);
  assert.equal(passesCheck({ ...check, mediaTypes: ['unknown'] }, APP), true);
  assert.equal(passesCheck({ ...check, permission: 'speaker-selection' }, APP), true);
  const failed: [string, object][] = [
    ['another permission', { permission: 'notifications' }],
    ['clipboard', { permission: 'clipboard-read' }],
    ['another window', { fromMainWindow: false }],
    ['a frame inside', { isMainFrame: false }],
    ['another origin', { requestingOrigin: 'https://vault.example.com', requestingUrl: null }],
    ["the shell's own page", { requestingUrl: 'dockvault://app/__dv_shell__/server-setup.html' }],
  ];
  for (const [name, change] of failed)
    assert.equal(passesCheck({ ...check, ...change }, APP), false, name);
});
