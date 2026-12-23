/*
 * Where the main process finds its files and pages, the web preferences its windows share, and the flags a
 * test run sets.
 */

import path from 'node:path';
import type { WebPreferences } from 'electron';

export const STATIC_ROOT = path.resolve(__dirname, '..', '..', '..', 'vendor', 'vault', 'static');
export const PRELOAD = path.join(__dirname, '..', '..', 'preload', 'index.js');
// The shell's own pages, served over the app scheme (a packaged app keeps them inside its archive,
// which the file protocol cannot read). Names under src/renderer; see scheme.js SHELL_PATH.
export const FAIL_PAGE = 'selftest-fail.html';
export const SETUP_PAGE = 'server-setup.html'; // the first thing an installed app shows
export const WIZARD_PAGE = 'sync-wizard.html'; // the in-app "Set up sync" window
export const MANAGE_PAGE = 'manage.html'; // the in-app "Computers" window
export const TROUBLESHOOT_PAGE = 'troubleshoot.html'; // the in-app Troubleshoot window
export const STATUS_PAGE = 'status.html'; // the in-app dedicated sync-status window
export const APP_ICON = path.join(__dirname, '..', '..', '..', 'build', 'icon.png'); // the DockVault window + tray icon
export const SMOKE = process.env.DOCKVAULT_SMOKE === '1';
// A second in-module self-test flag, modelled on SMOKE above: DOCKVAULT_TRAY_SELFTEST=1 boots the app, forces
// the device-sync tray assembly into one drawn menu and drives its click handlers, then writes
// .local/tray-selftest.json and exits. It exists so the two SILENT merge modes the main process has hit — a
// migration/pending/reset assembly dropped from the drawn menu (render), and a click bound to a function the
// merge deleted (a ReferenceError) — are caught by an autonomous check, not only a person at the OS tray.
// Honoured ONLY in an unpackaged run or an explicitly-overridden user-data dir (asserted where it runs), never
// a real profile. See finishTraySelftestIfNeeded in startup-checks.ts.
export const TRAY_SELFTEST = process.env.DOCKVAULT_TRAY_SELFTEST === '1';
// A NON-persistent (in-memory) partition, held by the main process for the app's lifetime: the UI's
// web storage never touches disk (so the account bearer the UI keeps in localStorage is never at
// rest on disk), yet it survives window destroy -> recreate on close-to-tray, resetting only on a
// full quit/relaunch. Durable session persistence is handled separately by the encrypted store.
export const UI_PARTITION = 'dockvault-ui';
// The web preferences every first-party window opens with: the shared UI partition and preload, an isolated
// sandboxed renderer without Node, and no insecure content. Frozen, because every window shares this one object.
export const SECURE_WEB_PREFERENCES: Readonly<WebPreferences> = Object.freeze({
  partition: UI_PARTITION,
  preload: PRELOAD,
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  spellcheck: false,
});
