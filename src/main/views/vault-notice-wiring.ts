/*
 * The Electron side of the vault's call and message notices (vault-notices.ts): OS notices, the taskbar flash, and
 * a click that brings the window to the front and opens the conversation. It also holds whether the vault page is
 * in a call, which the tray shows.
 */

import { Notification } from 'electron';
import type { BrowserWindow } from 'electron';
import { appState } from '../core/app-state';
import { createVaultNotices, openConversationJs } from './vault-notices';
import type { ShownNotice } from './vault-notices';

const shown = new Map<string, Notification>();

function mainWindow(): BrowserWindow | null {
  const win = appState.mainWindow;
  return win && !win.isDestroyed() ? win : null;
}

function bringForward(conversation: string | null): void {
  const win = mainWindow();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  const js = conversation ? openConversationJs(conversation) : null;
  if (js) win.webContents.executeJavaScript(js, true).catch(() => {});
}

function close(key: string): void {
  const n = shown.get(key);
  shown.delete(key);
  try {
    n?.close();
  } catch {
    /* already gone */
  }
}

function show(n: ShownNotice): void {
  close(n.key);
  if (!Notification.isSupported()) return;
  const note = new Notification({
    title: n.title,
    body: n.body,
    urgency: n.ringing ? 'critical' : 'normal',
    timeoutType: n.ringing ? 'never' : 'default',
  });
  note.on('click', () => {
    if (shown.get(n.key) === note) shown.delete(n.key);
    bringForward(n.conversation);
  });
  note.on('close', () => {
    if (shown.get(n.key) === note) shown.delete(n.key);
  });
  shown.set(n.key, note);
  note.show();
}

export const vaultNotices = createVaultNotices({
  show,
  close,
  closeAll: () => {
    for (const key of [...shown.keys()]) close(key);
  },
  flash: () => {
    const win = mainWindow();
    if (win && !win.isFocused()) win.flashFrame(true);
  },
  inFront: () => {
    const win = mainWindow();
    return !!win && win.isVisible() && !win.isMinimized() && win.isFocused();
  },
  locked: () => {
    const phase = appState.lockPhase;
    if (phase === 'locking' || phase === 'locked' || phase === 'lock-error') return true;
    try {
      return !!appState.lockState && appState.lockState.snapshot().appLocked;
    } catch {
      return true; // cannot tell: name nobody
    }
  },
});

/** A new main window: the flash stops when it comes to the front, and its notices go with it. */
let inCall = false;
let onCallChange: () => void = () => {};

/** Whether the vault page in the main window is in a call, as it last said. */
export function isInCall(): boolean {
  return inCall;
}

/** Record what the vault page says about its call, and tell the watcher when it changes. */
export function setInCall(active: boolean): void {
  if (active === inCall) return;
  inCall = active;
  try {
    onCallChange();
  } catch {
    /* the tray is best-effort */
  }
}

/** The one watcher of the call state: index.ts sets it to refresh the tray. */
export function watchCallState(fn: () => void): void {
  onCallChange = fn;
}

export function wireVaultNoticeWindow(win: BrowserWindow): void {
  win.on('focus', () => {
    if (!win.isDestroyed()) win.flashFrame(false);
  });
  // A page that goes cannot say its call is over, so a new page, a crashed one or a closed window ends it here.
  win.webContents.on('did-navigate', () => setInCall(false));
  win.webContents.on('render-process-gone', () => setInCall(false));
  win.on('closed', () => {
    vaultNotices.clear();
    setInCall(false);
  });
}
