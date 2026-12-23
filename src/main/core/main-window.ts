/*
 * The main window: creating and reopening it, close-to-tray, its saved size and place, and the account
 * session the vault's interface keeps inside it.
 */

import { app, BrowserWindow, dialog, safeStorage } from 'electron';
import type { Rectangle } from 'electron';
import { APP_ORIGIN } from './config';
import * as schemeMod from '../network/scheme';
import * as selftest from '../security/selftest';
import * as tokenStore from '../utils/token-store';
import type { LockEvent } from '../security/lock-state';
import { readState, writeState } from './shell-state';
import { appState } from './app-state';
import type { SessionBundle } from './app-state';
import { APP_ICON, SECURE_WEB_PREFERENCES, SMOKE, SETUP_PAGE, FAIL_PAGE } from './shell-constants';
import { status } from './app-state';
import type { RendererProbe } from './app-state';
import { messageOf } from './dialogs';
import { serverConfigState } from '../network/server-switch';
import { closeDuringCall, createQuitGuard } from './call-guard';
import { wireVaultNoticeWindow } from '../views/vault-notice-wiring';

// The keys the reused UI keeps its account session under in localStorage; only the bearer is secret, the
// rest is session metadata. The bundle they make up is appState.sessionBundle.
const SESSION_KEYS = ['authToken', 'currentUser', 'userPermissions', 'isScopedTemp'] as const;
// Whether the UI carried an account session at the LAST successful capture, so a sign-in can be told apart from
// the steady state of being signed in. null until the first successful read; a read that throws leaves it alone.
let hadAccountSession: boolean | null = null;
let restored = false; // the session is seeded once per run (on the first window); tray reopens keep it

// Read the account session the UI keeps in its storage and mirror it to the encrypted store, so a
// full quit does not force a re-login. Persists only while a bearer is present; clears the store
// when the UI has none (e.g. after sign-out). Never logs the token; best-effort.
export async function captureSession(): Promise<void> {
  const win = appState.mainWindow;
  if (!win || win.isDestroyed()) return;
  const dir = app.getPath('userData');
  try {
    const bundle: SessionBundle | null = await win.webContents.executeJavaScript(
      `(() => { const keys = ${JSON.stringify(SESSION_KEYS)}, o = {};` +
        ` for (const k of keys) { const v = localStorage.getItem(k); if (v != null) o[k] = v; } return o; })()`,
      true,
    );
    const signedIn = !!(bundle && bundle.authToken);
    // A genuine sign-IN — there was no account session a moment ago and now there is. Where the door turned the
    // CREDENTIAL away, it was answering about one minted from a session that has since ended, so it says nothing
    // about the one being presented now: forget those windows and let the next tick actually try. This is the
    // "signing in lets it try at once" our own status sentence promises; without it that sentence was simply
    // untrue, and a person told to sign in would watch nothing happen.
    //
    // Only the credential refusals, though — a server that is limiting attempts is left alone, because a fresh
    // sign-in does not change its mind and the retry would just spend another credential against the limit
    // doing the refusing (which is, word for word, what we tell the person in that state). And only the EDGE
    // acts: the steady state of being signed in changes nothing, so a poll every half minute cannot walk
    // credentials out through it. A read that failed leaves `hadAccountSession` untouched (the catch below), so
    // a window in which the page could not be asked never reads as a sign-out and then a sign-in.
    if (signedIn && hadAccountSession === false && appState.syncScheduler)
      appState.syncScheduler.clearCredentialRefusals();
    hadAccountSession = signedIn;
    if (signedIn) {
      // BOTH, and the pair is the point. The sign-OUT branch below drops the in-memory snapshot, so
      // the sign-IN branch has to set it, or the two edges are not symmetric and everything that
      // reads the snapshot first stays on whatever boot loaded until this has been to disk and back.
      tokenStore.persistSession(safeStorage, dir, bundle);
      appState.sessionBundle = bundle;
    } else {
      // Sign-out: the account session ended, so the SFTP credential derived from it is now invalid — clear
      // the persisted session AND the sync credential (main cache + the helper's prepared config), and drop
      // the in-memory session snapshot so the scheduler reads "signed out" and never mints against a dead session.
      tokenStore.clearSession(dir);
      appState.sessionBundle = null;
      if (appState.credCache) appState.credCache.clear();
      if (appState.daemon) void appState.daemon.clearSftpCred();
    }
  } catch {
    /* best effort; the token is never logged */
  }
}

// Restore a stored session once per run, before the UI loads: load a minimal same-origin seed page,
// write the session into the origin's storage, then let showOrCreateWindow load the real UI (same
// origin, so the storage carries over and the UI's boot picks it up + re-validates against the
// server). Only on the first window of the run; tray reopens keep the in-memory partition's copy.
async function seedRestoredSession(win: BrowserWindow): Promise<void> {
  if (restored || !appState.sessionBundle || !appState.sessionBundle.authToken) return;
  const seed: SessionBundle = {};
  for (const k of SESSION_KEYS)
    if (typeof appState.sessionBundle[k] === 'string') seed[k] = appState.sessionBundle[k];
  try {
    await win.loadURL(`${APP_ORIGIN}${schemeMod.SEED_PATH}`);
    await win.webContents.executeJavaScript(
      `(() => { const s = ${JSON.stringify(seed)}; for (const k of Object.keys(s)) localStorage.setItem(k, s[k]); return true; })()`,
      true,
    );
    restored = true;
  } catch {
    /* best effort; a failed restore just shows the sign-in screen */
  }
}

// Everything that asks "is someone signed in?" reads a snapshot that a THIRTY-SECOND poll keeps up to
// date (captureSession, scheduled at boot). That is fine for a background question and wrong for a
// window someone just opened: sign in, open the Computers window within that window of time, and it
// says to sign in — which is the one screen that is certainly false, because they just did. The owner
// hit exactly this and watched it correct itself half a minute later.
// So a window that gates on the session asks the page for it first. It is the same read the poll makes,
// simply made now instead of up to thirty seconds from now; best-effort, because a window failing to
// open would be a worse answer than a stale one.
export async function refreshSessionBeforeOpening(): Promise<void> {
  try {
    await captureSession();
  } catch {
    /* the poll will catch up; never block the window */
  }
}

// ---------------------------------------------------------------------------------------------
export async function showOrCreateWindow(): Promise<BrowserWindow> {
  if (appState.mainWindow && !appState.mainWindow.isDestroyed()) {
    if (appState.mainWindow.isMinimized()) appState.mainWindow.restore();
    appState.mainWindow.show();
    appState.mainWindow.focus();
    return appState.mainWindow;
  }

  // Only the four numbers, each only when it is one: shell-state.json is a file on disk, and nothing else in it
  // may reach the window's options (kiosk, frame, alwaysOnTop and the like).
  const saved: Partial<Rectangle> = readState().bounds || {};
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const win = new BrowserWindow({
    width: finite(saved.width) && saved.width > 0 ? saved.width : 1280,
    height: finite(saved.height) && saved.height > 0 ? saved.height : 860,
    ...(finite(saved.x) ? { x: saved.x } : {}),
    ...(finite(saved.y) ? { y: saved.y } : {}),
    show: false,
    icon: APP_ICON, // taskbar + minimized (+ title-bar on Windows/Linux) show the DockVault icon
    backgroundColor: '#0a0f18',
    webPreferences: SECURE_WEB_PREFERENCES,
  });
  appState.mainWindow = win;

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); // no popups
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(APP_ORIGIN)) {
      e.preventDefault();
      return;
    }
    // The shell's own pages are reached only through the main process: content the server supplied
    // may never navigate INTO them (so it cannot even show the setup screen), and a shell page never
    // navigates AWAY on its own (so a frame that passed the sender check cannot be repurposed).
    const shell = APP_ORIGIN + schemeMod.SHELL_PATH;
    let current: string;
    try {
      current = win.webContents.getURL() || '';
    } catch {
      current = '';
    }
    if (url.startsWith(shell) || current.startsWith(shell)) e.preventDefault();
  });

  if (!appState.bootSelfTest || !appState.bootSelfTest.ok) {
    status.failCode = (appState.bootSelfTest && appState.bootSelfTest.code) || 'UNKNOWN';
    await loadFailInto(win, status.failCode);
    if (!SMOKE) win.show();
    return win;
  }

  // With no real OS secret store the app still loads and is fully interactive (memory-only): at-rest
  // persistence and background sync are withheld elsewhere, not the interface. The session store
  // already returned nothing to seed in that case, so a fresh sign-in is required each launch.
  // No server known (nothing saved, or a saved setting that cannot be read), or the person chose to
  // switch: the setup screen is what opens, never a web UI with nowhere to send its calls. The smoke
  // check keeps the plain path so it asserts the UI load as before.
  const srv = serverConfigState();
  if (!SMOKE && (appState.setupMode === 'change' || !srv.origin)) {
    await win.loadURL(schemeMod.shellPageUrl(APP_ORIGIN, SETUP_PAGE));
    win.show();
    wireCloseToTray(win);
    wireBoundsPersistence(win);
    return win;
  }

  await seedRestoredSession(win);
  await win.loadURL(`${APP_ORIGIN}/`);

  let probe: RendererProbe | null;
  try {
    probe = await win.webContents.executeJavaScript(selftest.rendererProbeExpression(), true);
  } catch (e) {
    probe = { ok: false, code: 'RENDERER_PROBE_THREW', detail: messageOf(e) };
  }
  status.rendererProbe = probe;

  if (!probe || !probe.ok || probe.isSecureContext !== true) {
    status.failCode = (probe && probe.code) || 'RENDERER_UNKNOWN';
    await loadFailInto(win, status.failCode);
    if (!SMOKE) win.show();
    return win;
  }

  status.shown = true;
  if (!SMOKE) win.show(); // in smoke mode the window stays hidden; only that it would show is asserted
  wireCloseToTray(win);
  wireBoundsPersistence(win);
  wireVaultNoticeWindow(win);
  // A freshly (re-)created window starts from the authoritative state. It carries no zero-knowledge key
  // (the renderer's key is memory-only and died with any prior window), so re-showing requires re-auth
  // until an unlock flow marks it unlocked; the renderer is told the current state so it never assumes.
  if (appState.lockState)
    pushLockState(appState.lockState.isUnlocked() ? 'unlocked' : 'locked', null);
  return win;
}

async function loadFailInto(win: BrowserWindow, code: string): Promise<void> {
  await win.loadURL(schemeMod.shellPageUrl(APP_ORIGIN, FAIL_PAGE));
  try {
    await win.webContents.executeJavaScript(
      `document.getElementById('code').textContent = ${JSON.stringify(String(code))};`,
      true,
    );
  } catch {
    /* the screen still reads correctly without the code */
  }
  console.error(`crypto self-test failed SELFTEST-${code} — failing closed`);
}

function wireBoundsPersistence(win: BrowserWindow): void {
  const save = () => {
    if (!win.isDestroyed()) writeState({ bounds: win.getNormalBounds() });
  };
  win.on('resize', save);
  win.on('move', save);
}

// Push the authoritative lock state to the live renderer (main -> renderer). The renderer only observes
// this — it never sources its own unlocked state — and the payload carries no key material.
export function pushLockState(state: LockEvent, reason: string | null | undefined): void {
  if (appState.mainWindow && !appState.mainWindow.isDestroyed()) {
    try {
      appState.mainWindow.webContents.send('dockvault:evt:lockstate', {
        state,
        reason: reason || null,
      });
    } catch {
      /* window gone mid-send */
    }
  }
}

function wireCloseToTray(win: BrowserWindow): void {
  let closing = false; // a second close while the first is still deciding does nothing
  win.on('close', (e) => {
    if (appState.isQuitting) return;
    e.preventDefault();
    if (!appState.trayAvailable) {
      win.minimize();
      return;
    } // no tray: keep the app reachable
    if (closing) return;
    closing = true;
    // Destroying the page skips its own goodbye to a call, so a call is asked about and ended here first.
    void closeDuringCall(win.webContents, () => askToEndCall(win, 'close'))
      .then((answer) => {
        if (answer === 'keep' || win.isDestroyed()) return;
        maybeExplainCloseToTray();
        // Mirror the session to the encrypted store before the renderer is reclaimed, then destroy.
        return captureSession().finally(() => {
          if (!win.isDestroyed()) win.destroy(); // reclaim the renderer; the tray "Open" item recreates it
          appState.mainWindow = null;
        });
      })
      .finally(() => {
        closing = false;
      });
  });
}

/**
 * Run from before-quit: true while the quit is held to ask about a call. Quitting destroys the page like a close
 * does, so a quit during a call asks first and ends the call cleanly. Keeping the call keeps the app running;
 * before-quit clears isQuitting while the quit is held, which the tray's and the menu's Quit set before quitting.
 */
export const holdQuitForCall = createQuitGuard({
  page: () => {
    const win = appState.mainWindow;
    return win && !win.isDestroyed() ? win.webContents : null;
  },
  ask: () => {
    const win = appState.mainWindow;
    return win && !win.isDestroyed() ? askToEndCall(win, 'quit') : Promise.resolve(true);
  },
  quit: () => {
    app.quit();
  },
});

async function askToEndCall(win: BrowserWindow, action: 'close' | 'quit'): Promise<boolean> {
  try {
    const r = await dialog.showMessageBox(win, {
      type: 'question',
      title: "You're in a call",
      message: "You're in a call",
      detail:
        action === 'close'
          ? 'Closing this window ends the call. DockVault keeps running in the tray, but a call needs the window open.'
          : 'Quitting DockVault ends the call.',
      buttons: [
        'Keep the call',
        action === 'close' ? 'End the call and close' : 'End the call and quit',
      ],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return r.response === 1;
  } catch {
    return false; // no answer: the call is kept
  }
}

function maybeExplainCloseToTray(): void {
  const st = readState();
  if (st.closeExplainerShown) return;
  writeState({ closeExplainerShown: true });
  try {
    dialog.showMessageBox({
      type: 'info',
      title: 'DockVault is still running',
      message: 'DockVault keeps running in the background',
      detail:
        'Closing this window keeps DockVault in your system tray so sync can continue. Use the tray icon to reopen it, or choose Quit from the tray menu to exit completely.',
      buttons: ['Got it'],
      defaultId: 0,
      noLink: true,
    });
  } catch {
    /* the explainer is best-effort */
  }
}
