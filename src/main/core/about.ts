/*
 * Which build is running, and the About box that says so. The rules for the words are in build-stamp.ts;
 * this is the part that reads the app's own metadata and shows the dialog.
 */

import fs from 'node:fs';
import path from 'node:path';
import { app, clipboard, dialog } from 'electron';
import * as buildStamp from './build-stamp';

// The package metadata at the app's root, seen from built/main/core.
const PACKAGE_JSON = path.join(__dirname, '..', '..', '..', 'package.json');

// Which build is this? The app's package metadata carries what the build baked in (build-stamp.js
// explains the whole path); read once, because a build's identity cannot change while it runs.
// The version comes from Electron rather than the file, so the app can never name a version other
// than the one it is actually running as. A metadata read that fails leaves an unstamped stamp —
// the honest answer — instead of throwing inside a menu or an IPC reply.
let cachedStamp: buildStamp.Stamp | null = null;
function appStamp(): buildStamp.Stamp {
  if (!cachedStamp) {
    let meta: { version?: unknown };
    try {
      meta = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')) as { version?: unknown };
    } catch {
      meta = {};
    }
    let version: string | null;
    try {
      version = app.getVersion();
    } catch {
      version = null;
    }
    cachedStamp = buildStamp.readStamp({ ...meta, version: version || meta.version });
  }
  return cachedStamp;
}

// "About DockVault" — the direct answer to "which build am I running?". It hangs off the tray, so it
// does not need a window open or anyone signed in. KNOWN GAP: on a desktop with no usable tray the app
// falls back to a window and there is no menu to hang this on, so neither this nor the Computers window
// (also reached from the tray) is reachable there — the one environment where the question is most
// likely to be asked. An app menu is where that belongs, and there is not one yet.
// The copy button is the point of the box: the reason to open it is almost always to paste what it says.
async function showAbout(): Promise<void> {
  try {
    const about = buildStamp.aboutDialog(appStamp(), {
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
    });
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: about.title,
      message: about.message,
      detail: about.detail,
      buttons: about.buttons,
      defaultId: about.defaultIndex,
      cancelId: about.closeIndex,
      noLink: true,
    });
    if (response === about.copyIndex) clipboard.writeText(about.copyText);
  } catch {
    /* an About box that cannot be shown is never worth failing anything for */
  }
}

export { appStamp, showAbout };
