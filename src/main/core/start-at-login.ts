/*
 * Start at login: the first-run choice, the tray toggle, and the note shown after an install.
 */

import { app, Notification } from 'electron';
import fs from 'node:fs';
import * as trayPresentation from '../views/tray-presentation';
import { appState } from './app-state';
import * as loginItemMod from '../utils/login-item';
import type { LoginItem } from '../utils/login-item';
import { showOrCreateWindow } from './main-window';
import { refreshTray } from '../views/tray';

// ---------------------------------------------------------------------------------------------
// Start at login. One honest fact, read from the platform every time (login-item.js); the person's
// explicit choice lives in the data folder and only decides whether the app may register itself
// unasked (an installed app's first launch), never what the checkbox shows.
let loginItemInstance: LoginItem | null = null;
export function loginItem(): LoginItem {
  if (!loginItemInstance) {
    loginItemInstance = loginItemMod.createLoginItem({
      app,
      platform: process.platform,
      fs,
      homeDir: app.getPath('home'),
      env: process.env,
      execPath: process.execPath,
      // A portable copy registers nothing, and the guard lives in the object so EVERY caller gets it -
      // the tray switch as much as the first-launch registration. See login-item.js for why.
      isPortable: appState.isPortable,
    });
  }
  return loginItemInstance;
}
function loginChoice() {
  return loginItemMod.createLoginChoiceStore({ fs, dir: app.getPath('userData') });
}

export function maybeRegisterLoginItem(): void {
  try {
    const store = loginChoice();
    const d = loginItemMod.decideOnLaunch({
      storedChoice: store.read(),
      isPackaged: app.isPackaged,
      isPortable: appState.isPortable,
    });
    if (!d.register) return;
    // The read-back, not the intent: a platform that refuses without throwing leaves it off, and the
    // notice then points at the switch rather than claiming it will start. The choice is stored either
    // way so this never runs unasked again.
    const registered = loginItem().setEnabled(true) === true;
    store.write(registered);
    refreshTray();
    if (d.notify) notifyInstalled(registered);
  } catch {
    /* the checkbox keeps showing the real state; nothing else to do */
  }
}

export function toggleLoginItem(): void {
  // A portable run owns no registration and must not record a preference about one. The menu item is drawn
  // disabled so this is not reachable by clicking, but the guard belongs here too: setEnabled was already
  // refused by the login item itself, while the WRITE below went through regardless — leaving a
  // login-item.json in the portable data folder claiming a start-at-login the app had deliberately refused
  // to arrange. A stored preference nothing honours is a lie the next reader has to work out.
  if (!loginItem().canChange()) return;
  try {
    const on = !loginItem().isEnabled();
    loginItem().setEnabled(on);
    loginChoice().write(on);
  } catch {
    /* leave the real state to the menu */
  }
  refreshTray();
}

// The one notification of an installed app's first launch: the visible result of a silent one-click
// install AND the disclosure of the login item, with where to turn it off. Best-effort, like every toast.
function notifyInstalled(registered: boolean): void {
  try {
    if (!Notification || !Notification.isSupported || !Notification.isSupported()) return;
    const msg = trayPresentation.installedNotification(process.platform, registered);
    const n = new Notification({ title: msg.title, body: msg.body });
    n.on('click', () => {
      void showOrCreateWindow();
    });
    n.show();
  } catch {
    /* notifications are best-effort */
  }
}
