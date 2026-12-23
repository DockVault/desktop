/*
 * Choosing the server: the setup screen, and switching an existing install to another server.
 */

import { app, net, safeStorage } from 'electron';
import { APP_ORIGIN } from '../core/config';
import * as schemeMod from './scheme';
import * as serverConfig from './server-config';
import * as tokenStore from '../utils/token-store';
import * as trayPresentation from '../views/tray-presentation';
import { appState } from '../core/app-state';
import * as serverProbe from './server-probe';
import * as serverSetupMod from './server-setup';
import type { SetupArgs } from './server-setup';
import * as syncConfigStore from '../sync/sync-config-store';
import { createHttpJson } from './http-json';
import * as deviceSecretStore from '../device/device-secret-store';
import * as deviceRegister from '../device/device-register';
import * as deviceGrantStore from '../device/device-grant-store';
import * as devicePending from '../device/device-pending-grant';
import * as sftpEndpoint from './sftp-endpoint';
import * as hostName from '../core/host-name';
import { SETUP_PAGE } from '../core/shell-constants';
import { showMessageBox, infoBox } from '../core/dialogs';
import { mainHttpJson, resolveAccountToken, storedConfig } from '../core/main-io';
import { showOrCreateWindow } from '../core/main-window';
import { syncIdentityChanged, invalidateMigrationView } from '../device/device-setup';
import { refreshTray } from '../views/tray';

// ---------------------------------------------------------------------------------------------
// The server setting: which server is in force, the setup screen, and switching servers. Main owns the
// route, the normalisation, and the write; the screen only ever sees a kind and a host.
let changeHost: string | null = null; // the old server's host, kept in memory only to pre-fill the field during a switch
let changeSftp: string | null = null; // likewise the old server's SFTP address ("host:port")

export function serverConfigState(): ReturnType<typeof serverConfig.readServerConfigState> {
  try {
    return serverConfig.readServerConfigState(app.getPath('userData'));
  } catch {
    return {
      status: 'unreadable',
      origin: null,
      envOrigin: null,
      fileOrigin: null,
      envOverrides: false,
      sftp: null,
    };
  }
}

// The screen's two intents, answered by server-setup.js (the probe, the unreadable-confirm rule, the
// atomic write, the degraded hold); this file only supplies the window-side effects.
let serverSetupInstance: ReturnType<typeof serverSetupMod.createServerSetup> | null = null;
function serverSetup() {
  if (!serverSetupInstance) {
    serverSetupInstance = serverSetupMod.createServerSetup({
      dir: app.getPath('userData'),
      httpJson: mainHttpJson,
      mode: () => appState.setupMode,
      changeHost: () => changeHost,
      changeSftp: () => changeSftp,
      // Saving the server opens the sign-in page and nothing else: sync is set up separately, from its
      // own flow, and only when the person asks for it.
      onSaved: () => {
        appState.setupMode = null;
        changeHost = null;
        changeSftp = null;
        refreshTray();
        void openSignInAfterSetup();
      },
    });
  }
  return serverSetupInstance;
}
export function serverScreenState() {
  return serverSetup().state();
}
export function checkServer(args: SetupArgs) {
  return serverSetup().check(args);
}
export function connectServer(args: SetupArgs) {
  return serverSetup().connect(args);
}

// Swap the setup screen for the real UI through the one normal path (session seed, renderer probe, lock
// state), so a first run and a later run look the same from here on.
async function openSignInAfterSetup(): Promise<void> {
  const win = appState.mainWindow;
  if (win && !win.isDestroyed()) {
    try {
      win.destroy();
    } catch {
      /* already gone */
    }
  }
  appState.mainWindow = null;
  try {
    await showOrCreateWindow();
  } catch {
    /* the tray still offers Open DockVault */
  }
}

// Switching servers is a relationship end: the session, the sync credential, the sync setup and this
// computer's registration all belong to the old server, so they are forgotten BEFORE the new address is
// asked for. Every step is best-effort — a person who chose to leave is never left stuck on the old server.
// Resolves true once the person consented (the switch is then under way), false when they did not.
// `onConsent` runs right after the consent, before the old relationship is forgotten — for a caller with a
// window of its own to take down.
export async function changeServer({
  onConsent = null,
}: { onConsent?: (() => void) | null } = {}): Promise<boolean> {
  const s = serverConfigState();
  const asciiHost = s.origin ? serverProbe.hostOf(s.origin) : '';
  // The consent names the server readable, with its ASCII form beside it when the two differ.
  const consent = trayPresentation.changeServerConsent(hostName.addressWithAscii(asciiHost));
  let res;
  try {
    res = await showMessageBox({
      type: 'question',
      title: consent.title,
      noLink: true,
      message: consent.message,
      buttons: consent.buttons,
      defaultId: 0,
      cancelId: 0,
    });
  } catch {
    return false;
  }
  if (!res || res.response !== 1) return false;
  if (onConsent) {
    try {
      onConsent();
    } catch {
      /* the caller's window is not load-bearing */
    }
  }
  // Pre-fills for the setup screen, in the readable form alone (a field holds an address, not a note): whatever
  // is typed back goes through the verify again.
  changeHost = hostName.toDisplayAddress(asciiHost) || null;
  changeSftp = s.sftp ? sftpEndpoint.displaySftpEndpoint(s.sftp) : null;
  const stillListedOn = await forgetServerRelationship(s.origin);
  appState.setupMode = 'change';
  refreshTray();
  if (stillListedOn) {
    const notice = trayPresentation.stillListedNotice(
      hostName.addressWithAscii(serverProbe.hostOf(stillListedOn)),
    );
    await infoBox(notice.title, notice.detail);
  }
  const win = appState.mainWindow;
  if (win && !win.isDestroyed()) {
    try {
      await win.loadURL(schemeMod.shellPageUrl(APP_ORIGIN, SETUP_PAGE));
      win.show();
      win.focus();
      return true;
    } catch {
      /* recreate below */
    }
  }
  await showOrCreateWindow();
  return true;
}

// Returns the server that may still list this computer, or null when none does.
async function forgetServerRelationship(origin: string | null): Promise<string | null> {
  const dir = app.getPath('userData');
  const token = await resolveAccountToken(); // read before the session is cleared: removing this computer needs it
  try {
    tokenStore.clearSession(dir);
  } catch {
    /* best effort */
  }
  appState.sessionBundle = null;
  try {
    if (appState.credCache) appState.credCache.clear();
  } catch {
    /* best effort */
  }
  try {
    if (appState.daemon) await appState.daemon.clearSftpCred();
  } catch {
    /* best effort */
  }
  let vaultIds: string[] = [];
  try {
    vaultIds = storedConfig().map((e) => e.vaultId); // read before the list is emptied below
  } catch {
    /* best effort */
  }
  try {
    syncConfigStore.saveConfig(safeStorage, dir, []);
  } catch {
    /* best effort */
  }
  try {
    if (appState.syncHub) appState.syncHub.setVaults([]);
  } catch {
    /* best effort */
  }
  // Each vault's run history and listings go with the server. Kept, a later set-up of the same vault against a
  // copy that lacks newer files would bisync against them and delete those files on the server.
  for (const vaultId of vaultIds) {
    try {
      if (appState.daemon) appState.daemon.forgetVault(vaultId);
    } catch {
      /* best effort */
    }
  }
  try {
    if (appState.uiSession) await appState.uiSession.clearStorageData();
  } catch {
    /* best effort */
  }
  // The saved address goes too, so a quit and relaunch mid-switch lands on the setup screen with the
  // tray reading "Not connected", never back on the old server's sign-in.
  try {
    serverConfig.removeServerOrigin(dir);
  } catch {
    /* best effort */
  }
  const stillListedOn = await forgetDeviceOn(origin, token);
  // Everything this computer synced through that server is gone, identity included. Whatever its door said
  // about a credential belongs to it, so it must not hold a vault set up against whatever comes next.
  syncIdentityChanged();
  return stillListedOn;
}

// How long the old server gets to answer. Short, because a server that stopped answering is a common reason to switch.
const LEAVE_SERVER_TIMEOUT_MS = 5000;

// Remove this computer from the server being left, then drop its identity and the records that belong to it.
// Returns the server that may still list this computer, or null when none does.
async function forgetDeviceOn(
  origin: string | null,
  accountToken: string | null,
): Promise<string | null> {
  const dir = app.getPath('userData');
  // leaveServer never throws, so the local clear below always runs.
  const stillListedOn = await deviceRegister.leaveServer(
    () =>
      deviceRegister.forgetDevice(
        { serverOrigin: origin, accountToken, dir, safeStorage },
        { fetchFn: createHttpJson(net, { timeoutMs: LEAVE_SERVER_TIMEOUT_MS }) },
      ),
    origin,
  );
  // forgetDevice keeps the id of a computer it could not remove, for another try on the same server. There is no
  // other try here, and on the next server the leftover id would read as an identity that cannot be opened.
  deviceSecretStore.clearDeviceSecret(dir);
  try {
    devicePending.clearAllPending(safeStorage, dir);
  } catch {
    /* best effort */
  }
  try {
    for (const vaultId of Object.keys(deviceGrantStore.readGrantMeta(safeStorage, dir).meta))
      deviceGrantStore.removeGrantMeta(safeStorage, dir, vaultId);
  } catch {
    /* best effort */
  }
  appState.deviceIdentityStale = false;
  appState.deviceUnreadableStreak = 0;
  appState.deviceMigrateSupport = null;
  invalidateMigrationView();
  if (appState.syncHub) appState.syncHub.setDeviceLive(false);
  return stillListedOn;
}
