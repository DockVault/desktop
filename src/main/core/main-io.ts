/*
 * The reads most of the main process needs: the saved sync settings, the account token, whether the
 * computer is online, and the one JSON client every request goes through.
 */

// net: the OS's own answer to whether this computer is online, for the sync scheduler (no network request).
import { app, net, safeStorage } from 'electron';
import * as tokenStore from '../utils/token-store';
import { appState } from './app-state';
import type { SyncConfigEntry } from '../sync/sync-config';
import * as syncConfigStore from '../sync/sync-config-store';
import { createHttpJson } from '../network/http-json';

export function storedConfig(): SyncConfigEntry[] {
  return syncConfigStore.loadConfig(safeStorage, app.getPath('userData'));
}

// The account-session vault list is fetched through the shared JSON GET, which conforms to the
// injected-fetch (url, init) contract the sync modules call with — so the Authorization header they set
// in init.headers is actually sent. Used only to list the account's vaults; never carries a credential.
// Every main-process request goes through Electron's network layer, so certificate trust is the
// operating system's store — the same one the interface's proxied requests use. See http-json.js.
export const mainHttpJson = createHttpJson(net);

// Re-resolve the account session at the moment a flow needs it — never the boot-time snapshot, which
// goes stale (a first-run user who just signed in would otherwise get a false "not signed in" until a
// restart). Prefer the LIVE token from the open window's storage, then the persisted session, then the
// boot bundle.
export async function resolveAccountToken(): Promise<string | null> {
  const win = appState.mainWindow;
  if (win && !win.isDestroyed()) {
    try {
      const t = await win.webContents.executeJavaScript("localStorage.getItem('authToken')", true);
      if (typeof t === 'string' && t) return t;
    } catch {
      /* fall through to the persisted copy */
    }
  }
  try {
    const s = tokenStore.loadSession(safeStorage, app.getPath('userData'));
    if (s && s.authToken) return s.authToken;
  } catch {
    /* fall through */
  }
  return (appState.sessionBundle && appState.sessionBundle.authToken) || null;
}

// The saved sync settings, or none when they cannot be read.
export function syncConfigList(): SyncConfigEntry[] {
  try {
    return storedConfig();
  } catch {
    return [];
  }
}
export function syncConfiguredIds(): string[] {
  return syncConfigList().map((e) => e.vaultId);
}

// The one online reader — the scheduler's dispatch gate and the status hub's glance both read it, so they
// can never disagree. Fail-closed: an unknown state is a calm offline (never a false "syncing"/"up to date").
export function isOnlineNow(): boolean {
  try {
    return net.isOnline();
  } catch {
    return false;
  }
}
