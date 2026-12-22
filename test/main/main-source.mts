// The main process's own wiring: index.ts and the area files split out of it. The tests that read source search
// this text, because a piece of wiring can sit in any of these files.

import fs from 'node:fs';
import path from 'node:path';

const MAIN = path.join(import.meta.dirname, '..', '..', 'src', 'main');

// index.ts first, so a check that one thing comes before another in the startup code still holds.
export const MAIN_FILES = [
  'index.ts',
  'core/about.ts',
  'core/app-state.ts',
  'core/shell-constants.ts',
  'core/dialogs.ts',
  'core/main-io.ts',
  'core/main-window.ts',
  'core/shell-state.ts',
  'core/start-at-login.ts',
  'core/startup-checks.ts',
  'network/server-switch.ts',
  'folder/synced-folder.ts',
  'folder/folder-permissions.ts',
  'folder/relocate-copy.ts',
  'device/device-setup.ts',
  'sync/sync-runner.ts',
  'views/tray.ts',
  'views/notifications.ts',
  'views/sync-wizard-window.ts',
  'views/manage-window.ts',
  'views/troubleshoot-window.ts',
];

export function mainSource(): string {
  return MAIN_FILES.map((f) =>
    fs.readFileSync(path.join(MAIN, f), 'utf8').replace(/\r\n/g, '\n'),
  ).join('\n');
}
