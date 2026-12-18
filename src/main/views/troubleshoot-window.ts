/*
 * The Troubleshoot window.
 */

import { BrowserWindow } from 'electron';
import { APP_ORIGIN } from '../core/config';
import * as schemeMod from '../network/scheme';
import { appState } from '../core/app-state';
import * as folderMarker from '../folder/folder-marker';
import { createTroubleshoot } from './troubleshoot';
import { verifySetup } from '../core/setup-verify';
import { APP_ICON, UI_PARTITION, PRELOAD, TROUBLESHOOT_PAGE } from '../core/shell-constants';
import { mainHttpJson, storedConfig } from '../core/main-io';
import { showOrCreateWindow } from '../core/main-window';
import { serverConfigState, changeServer } from '../network/server-switch';

// ---------------------------------------------------------------------------------------------
// The Troubleshoot view: a window of checks a person runs from this computer (troubleshoot.js owns the checks
// and their words); this is the window and the io over the saved server setting and the real network.
export let troubleshootInstance: ReturnType<typeof createTroubleshoot> | null = null;

export function closeTroubleshoot(): void {
  const win = appState.troubleshootWindow;
  if (win && !win.isDestroyed()) {
    try {
      win.close();
    } catch {
      /* gone */
    }
  }
}

export async function openTroubleshoot(): Promise<void> {
  const existing = appState.troubleshootWindow;
  if (existing && !existing.isDestroyed()) {
    try {
      existing.show();
      existing.focus();
    } catch {
      /* gone */
    }
    return;
  }
  let win: BrowserWindow | null = null;
  try {
    win = new BrowserWindow({
      width: 860,
      height: 680,
      minWidth: 640,
      minHeight: 480,
      show: false,
      title: 'DockVault — Troubleshoot',
      icon: APP_ICON,
      backgroundColor: '#0a0f18',
      autoHideMenuBar: true,
      webPreferences: {
        partition: UI_PARTITION,
        preload: PRELOAD,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: false,
      },
    });
    appState.troubleshootWindow = win;
    troubleshootInstance = createTroubleshoot({
      serverState: () => serverConfigState(),
      // The same verify the setup screen runs, over main's request helper and the real SSH probe; it reads the
      // saved addresses main itself passed in and contacts nothing else.
      verify: (fields) => verifySetup(fields, { httpJson: mainHttpJson }),
      // The folders this computer syncs, and what is actually at each one. Local only - this check reaches
      // no network at all, so it answers whether or not anyone is signed in, which is the state a person
      // with a missing folder is often in.
      syncedFolders: () => {
        try {
          return storedConfig()
            .filter((e) => e.enabled !== false)
            .map((e) => ({
              vaultId: e.vaultId,
              name: e.vaultName || e.vaultId,
              folder: e.localFolder || '',
            }));
        } catch {
          return [];
        }
      },
      inspectFolder: async (folder, vaultId) => {
        try {
          if (!folder) return { kind: 'folder-missing' };
          const m = folderMarker.readMarker(folder);
          if (m.kind === 'folder-missing') return { kind: 'folder-missing' };
          if (m.kind === 'unreadable') return { kind: 'folder-marker-unreadable' };
          if (m.kind !== 'ok') return { kind: 'folder-marker-missing' };
          const mine = String(m.vaultId || '').toLowerCase() === String(vaultId).toLowerCase();
          return { kind: mine ? 'ok' : 'folder-other-vault' };
        } catch {
          return { kind: 'not-checked' };
        }
      },
    });
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.on('closed', () => {
      if (appState.troubleshootWindow === win) {
        appState.troubleshootWindow = null;
        troubleshootInstance = null;
      }
    });
    await win.loadURL(schemeMod.shellPageUrl(APP_ORIGIN, TROUBLESHOOT_PAGE));
    win.show();
  } catch {
    try {
      if (win && !win.isDestroyed()) win.close();
    } catch {
      /* best-effort */
    }
  }
}

// The one fix the view offers: reach the server setup — the change-server flow when a server is in force,
// the setup screen itself when none is. The view closes only once the setup is really taking over: a consent
// declined leaves the person exactly where they were, with the checks still in front of them.
export async function openServerSetupFromTroubleshoot(): Promise<void> {
  const s = serverConfigState();
  if (s.origin && s.status !== 'env') {
    await changeServer({ onConsent: closeTroubleshoot });
    return;
  }
  closeTroubleshoot();
  await showOrCreateWindow();
}
