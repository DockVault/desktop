'use strict';

// The main process's own wiring: index.ts and the area files split out of it. The tests that read source search
// this text, because a piece of wiring can sit in any of these files.

const fs = require('node:fs');
const path = require('node:path');

const MAIN = path.join(__dirname, '..', '..', 'src', 'main');

// index.ts first, so a check that one thing comes before another in the startup code still holds.
const MAIN_FILES = [
  'index.ts',
  'core/app-state.ts',
  'core/shell-constants.ts',
  'core/dialogs.ts',
  'core/main-io.ts',
  'core/main-window.ts',
  'core/start-at-login.ts',
  'core/startup-checks.ts',
  'network/server-switch.ts',
  'folder/synced-folder.ts',
  'device/device-setup.ts',
  'sync/sync-runner.ts',
  'views/tray.ts',
  'views/notifications.ts',
  'views/sync-wizard-window.ts',
  'views/manage-window.ts',
  'views/troubleshoot-window.ts',
];

function mainSource() {
  return MAIN_FILES.map((f) =>
    fs.readFileSync(path.join(MAIN, f), 'utf8').replace(/\r\n/g, '\n'),
  ).join('\n');
}

module.exports = { MAIN_FILES, mainSource };
