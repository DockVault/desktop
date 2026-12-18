/*
 * The Computers window and the sync status window, and the steps the Computers window drives.
 */

import { app, BrowserWindow, safeStorage } from 'electron';
import { APP_ORIGIN } from '../core/config';
import * as schemeMod from '../network/scheme';
import * as serverConfig from '../network/server-config';
import * as tokenStore from '../utils/token-store';
import type { PublicStatus, SyncStatus } from '../sync/sync-status-model';
import * as trayPresentation from './tray-presentation';
import { appState } from '../core/app-state';
import * as serverProbe from '../network/server-probe';
import * as syncConfig from '../sync/sync-config';
import * as folderMarker from '../folder/folder-marker';
import * as syncConfigStore from '../sync/sync-config-store';
import * as deviceSecretStore from '../device/device-secret-store';
import * as deviceRegister from '../device/device-register';
import * as deviceGrant from '../device/device-grant';
import * as deviceGrantStore from '../device/device-grant-store';
import * as devicePending from '../device/device-pending-grant';
import { createManageView } from './manage-view';
import type { ManageViewIo } from './manage-view';
import { createStatusView } from './status-view';
import { deviceRemotePath } from '../sync/mint-path';
import type { ManageRequest, ManageResult } from '../../preload/types';
import { APP_ICON, UI_PARTITION, PRELOAD, STATUS_PAGE, MANAGE_PAGE } from '../core/shell-constants';
import { storedConfig, resolveAccountToken, mainHttpJson } from '../core/main-io';
import { refreshSessionBeforeOpening } from '../core/main-window';
import { forgetVaultHistory, relocateFolder } from '../folder/synced-folder';
import {
  syncIdentityChanged,
  deviceIdentityLive,
  invalidateMigrationView,
} from '../device/device-setup';
import { syncVaultNow, tickSync } from '../sync/sync-runner';
import { refreshTray } from './tray';

let manageReasonIo: ManageViewIo | null = null; // the Computers view's io, kept for composing the live card sentence (built lazily)

// The pushed model plus, per vault, the one plain sentence for its current reason — composed by the same
// `reasonText` the Computers window's own model uses, so a live patch and a full reload say the same thing.
export function withReasonText(safe: PublicStatus, model: SyncStatus) {
  // The same io the Computers view itself is built from — built once, lazily, so both agree by construction.
  const io = manageReasonIo || (manageReasonIo = buildManageIo());
  if (!io || typeof io.reasonText !== 'function') return safe;
  let names: Record<string, string> = {};
  try {
    for (const e of storedConfig()) names[e.vaultId] = e.vaultName;
  } catch {
    names = {};
  }
  const byId = new Map((model.vaults || []).map((v) => [v.vault, v]));
  return {
    ...safe,
    vaults: safe.vaults.map((v) => {
      const full = byId.get(v.vault);
      if (!full || !full.reason) return { ...v, reasonText: null };
      let text: string | null;
      try {
        text = io.reasonText(full, names[v.vault] || null);
      } catch {
        text = null;
      }
      return { ...v, reasonText: text || null };
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// The Computers view: an in-app window listing the account's registered computers and this computer's synced
// vaults, with the actions that end a sync. The model and the action rules are manage-view.js; this is the
// window, the io over the real stores and routes, and the refresh push.
let manageInstance: ReturnType<typeof createManageView> | null = null;

/*
 * The dedicated sync-status window's model. Built from the SAME io the Computers view is built from — the
 * one cached above — so the two windows cannot describe one vault differently. That is not tidiness: two
 * surfaces disagreeing about a vault is the failure this whole area has been fighting, and the only fix that
 * survives contact is one source rather than two careful ones.
 *
 * `lastSyncedLabel` is the tray's own, for the same reason.
 */
export function statusModel() {
  const io = manageReasonIo || (manageReasonIo = buildManageIo());
  if (!io) return null;
  try {
    return createStatusView({
      configured: io.configured,
      liveStatus: io.liveStatus,
      reasonText: io.reasonText,
      lastSyncedLabel: (ts) => trayPresentation.lastSyncedLabel(ts),
      // Which folders are actually being watched. A watcher the operating system drops turns near-live sync
      // off for that folder and says so nowhere; this is the one surface where that becomes visible.
      watchedLive: () => (appState.folderWatch ? appState.folderWatch.watching() : null),
    }).model();
  } catch {
    return null;
  }
}

export function closeManageView(): void {
  const win = appState.manageWindow;
  if (win && !win.isDestroyed()) {
    try {
      win.close();
    } catch {
      /* gone */
    }
  }
}
export function manageModel() {
  return manageInstance ? manageInstance.model() : null;
}
export async function manageAct(
  args: Partial<ManageRequest> | null | undefined,
): Promise<ManageResult> {
  if (!manageInstance) return { ok: false, reason: 'refused' };
  const kind = args && args.kind;
  const touchesIdentity =
    kind === 'revoke-grant' ||
    kind === 'revoke-computer' ||
    kind === 'remove-computer' ||
    kind === 'stop-sync';
  if (!touchesIdentity) return manageInstance.act(args);
  // The same single-flight the wizard and the other sync flows share: a revoke never runs while a set-up is
  // between registering and recording, and vice versa.
  if (appState.syncFlowBusy) return { ok: false, reason: 'busy' };
  appState.syncFlowBusy = true;
  try {
    return await manageInstance.act(args);
  } finally {
    appState.syncFlowBusy = false;
  }
}
// Tell an open Computers window that what it shows may have changed (a sync ran, a set-up finished).
export function notifyManageChanged(): void {
  // BOTH first-party windows that show sync state, not just the Computers one. The status window subscribes
  // to this same event and was never sent it, so it was carried entirely by its own five-second poll while
  // its code claimed to be pushed to. A window that says it is live and is not is worse than one that says
  // it polls: the claim is what stops anyone looking.
  const at = Date.now();
  for (const win of [appState.manageWindow, appState.statusWindow]) {
    if (win && !win.isDestroyed()) {
      try {
        win.webContents.send('dockvault:evt:manage', { at });
      } catch {
        /* gone */
      }
    }
  }
}

/*
 * The dedicated sync-status window. Its own window, its own page, its own gated channel — the same shape
 * every other first-party page here has, and the reason the shared preload is not a hole: it is the
 * per-page sender check, not the preload, that keeps the vault's own web interface out of these channels.
 *
 * It needs no session and makes no network call, deliberately. The Computers view fetches the account's
 * devices and grants and can answer "sign in first"; the person watching a sync misbehave is very often the
 * person whose session or server is the problem, and a status window that refuses them in that moment is
 * worth nothing. Everything here comes from local configuration and the status the scheduler already
 * publishes.
 */
export async function openStatusView(): Promise<void> {
  const existing = appState.statusWindow;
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
      width: 620,
      height: 640,
      minWidth: 460,
      minHeight: 360,
      show: false,
      title: 'DockVault — Sync status',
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
    appState.statusWindow = win;
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.on('closed', () => {
      if (appState.statusWindow === win) appState.statusWindow = null;
    });
    await win.loadURL(schemeMod.shellPageUrl(APP_ORIGIN, STATUS_PAGE));
    win.show();
  } catch {
    try {
      if (win && !win.isDestroyed()) win.close();
    } catch {
      /* best-effort */
    }
  }
}

export async function openManageView(): Promise<void> {
  await refreshSessionBeforeOpening();
  const existing = appState.manageWindow;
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
      width: 760,
      height: 720,
      minWidth: 560,
      minHeight: 480,
      show: false,
      title: 'DockVault — Computers & synced folders',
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
    appState.manageWindow = win;
    manageInstance = createManageView(buildManageIo());
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.on('closed', () => {
      if (appState.manageWindow === win) {
        appState.manageWindow = null;
        manageInstance = null;
      }
    });
    await win.loadURL(schemeMod.shellPageUrl(APP_ORIGIN, MANAGE_PAGE));
    win.show();
  } catch {
    try {
      if (win && !win.isDestroyed()) win.close();
    } catch {
      /* best-effort */
    }
  }
}

function buildManageIo(): ManageViewIo {
  const dir = app.getPath('userData');
  const origin = () => serverConfig.readServerOrigin(dir);
  const metaDeviceId = () => {
    try {
      const m = deviceSecretStore.readIdentityMeta(safeStorage, dir);
      return m && typeof m.deviceId === 'string' ? m.deviceId : null;
    } catch {
      return null;
    }
  };
  const hasIdentityBlob = () => {
    try {
      return !!deviceSecretStore.readDeviceIdHint(dir);
    } catch {
      return false;
    }
  }; // the advisory sidecar survives an undecryptable blob
  const accountCall = async (
    method: string,
    pathname: string,
  ): Promise<{ ok: boolean; reason?: string }> => {
    const o = origin();
    const token = await resolveAccountToken();
    if (!o || !token) return { ok: false, reason: 'no-session' };
    let res;
    try {
      res = await mainHttpJson(`${o}${pathname}`, deviceRegister.accountInit(token, method));
    } catch {
      return { ok: false, reason: 'network' };
    }
    const s = (res && res.status) || 0;
    if (s === 200) {
      // Only a 200 carrying the route's JSON object confirms the change: a front that answers 200 with a page for
      // a route it does not know must never be read as "revoked" (the same rule the capability probe applies).
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return body && typeof body === 'object' && !Array.isArray(body)
        ? { ok: true }
        : { ok: false, reason: 'indeterminate' };
    }
    if (s >= 200 && s < 300) return { ok: false, reason: 'indeterminate' };
    return {
      ok: false,
      reason: s === 404 ? 'not-found' : s === 401 || s === 403 ? 'auth' : 'refused',
    };
  };
  const dropLocalVault = (vaultId: string) => {
    // The local pointer: the sync entry (may throw CONFIG_UNREADABLE rather than clobber), the grant record,
    // and any pending marker. The folder and its files are left alone — except its hidden identity marker,
    // which belonged to this sync and goes with it (only when it is this sync's own; best-effort).
    const gone = storedConfig().find((e) => e.vaultId === vaultId);
    syncConfigStore.saveConfig(safeStorage, dir, syncConfig.removeEntry(storedConfig(), vaultId));
    if (gone && gone.syncId) {
      try {
        folderMarker.removeMarker(gone.localFolder, gone.syncId);
      } catch {
        /* best-effort */
      }
    }
    forgetVaultHistory(vaultId);
    try {
      deviceGrantStore.removeGrantMeta(safeStorage, dir, vaultId);
    } catch {
      /* best-effort */
    }
    try {
      devicePending.clearPending(safeStorage, dir, vaultId);
    } catch {
      /* best-effort */
    }
    try {
      if (appState.credCache) appState.credCache.clear();
    } catch {
      /* best-effort */
    }
  };
  return {
    signedIn: () => {
      try {
        return !!(
          origin() &&
          ((appState.sessionBundle && appState.sessionBundle.authToken) ||
            (tokenStore.loadSession(safeStorage, dir) || {}).authToken)
        );
      } catch {
        return false;
      }
    },
    listDevices: async () => {
      const o = origin();
      const token = await resolveAccountToken();
      if (!o || !token) return { ok: false, reason: 'auth' };
      const r = await deviceRegister.checkDeviceSyncSupported(
        { serverOrigin: o, accountToken: token },
        mainHttpJson,
      );
      if (!r.supported) return { ok: false, reason: r.reason };
      appState.deviceMigrateSupport = { origin: o, reason: 'ok' };
      return { ok: true, devices: r.devices ?? [] };
    },
    // The identity's status and id from the NON-SECRET read (the meta decrypts nothing the menu path would not),
    // so building the view never materialises the device secret; only myGrants presents it, briefly.
    myIdentity: () => {
      const o = origin();
      if (!o) return { status: 'absent', deviceId: null };
      try {
        if (deviceSecretStore.hasRotatingMarker(dir))
          return { status: 'rechecking', deviceId: metaDeviceId() };
        if (deviceSecretStore.isMarkedStale(dir) || appState.deviceIdentityStale)
          return { status: 'stale', deviceId: metaDeviceId() };
        const meta = deviceSecretStore.readIdentityMeta(safeStorage, dir);
        if (!meta) return { status: hasIdentityBlob() ? 'unreadable' : 'absent', deviceId: null };
        if (!deviceSecretStore.sameOrigin(meta.serverOrigin, o))
          return { status: 'absent-for-this-server', deviceId: null };
        return { status: 'ok', deviceId: typeof meta.deviceId === 'string' ? meta.deviceId : null };
      } catch {
        return { status: 'unreadable', deviceId: null };
      }
    },
    grantRecord: () => {
      const gm = deviceGrantStore.readGrantMeta(safeStorage, dir);
      if (deviceGrantStore.isUnreadable(gm.status))
        return { status: 'unreadable', has: () => false };
      const meta = (gm && gm.meta) || {};
      return {
        status: gm.status === 'absent' ? 'absent' : 'ok',
        has: (id) => Object.prototype.hasOwnProperty.call(meta, id),
      };
    },
    reasonText: (live, name) => {
      // The card's sentence comes from the SAME copy source as the tray, so the two can never tell different
      // stories about one vault. Three layers, most specific first:
      //   1. the enriched sentence, when this reason has one — it names the file, the size the server stated,
      //      the room the vault has left, or how long the wait is, from THIS vault's own outcome detail. It is
      //      tried for EVERY state, not just the alarming ones: the calm paused reasons (a server limiting
      //      attempts, a server with no room) are precisely the ones a short glance-suffix under-explains.
      //   2. a decision or a problem: the actionable must-act line, so the card says what to do rather than
      //      leaving a calm restatement while the tray offers the next step.
      //   3. the short glance suffix, as a sentence.
      // A reason with none of the three yields null and the card simply shows no note — never a raw token.
      const rich = trayPresentation.reasonSentence(live.reason, {
        name,
        detail: live.detail,
        retryAt: live.retryAt,
        repairOwed: !!live.resyncRequired,
      });
      if (rich) return rich;
      if (live.state === 'needs-decision' || live.state === 'sync-problem') {
        const item = trayPresentation.itemForVault(
          {
            vault: live.vault,
            reason: live.reason,
            detail: live.detail,
            retryAt: live.retryAt,
            resyncRequired: live.resyncRequired,
          },
          name ? { [live.vault]: name } : {},
        );
        if (item && item.label) return item.label;
      }
      const detail = trayPresentation.REASON_DETAIL[live.reason ?? ''];
      if (detail) return detail.charAt(0).toUpperCase() + detail.slice(1) + '.';
      return null;
    },
    myGrants: async () => {
      if (appState.deviceIdentityStale) return { ok: false, reason: 'device-secret-stale' };
      let id;
      try {
        id = deviceSecretStore.readDeviceSecret(safeStorage, dir, origin());
      } catch {
        return { ok: false, reason: 'device-secret-unreadable' };
      }
      if (!id || id.status !== 'ok') {
        if (id && id.secret) {
          try {
            deviceSecretStore.zeroizeSecret(id.secret);
          } catch {
            /* best-effort */
          }
          id.secret = null;
        }
        return { ok: false, reason: 'device-identity-missing' };
      }
      try {
        return await deviceGrant.listMyGrants(
          { serverOrigin: origin(), deviceSecret: id.secret, dir, safeStorage },
          { fetchFn: mainHttpJson },
        );
      } finally {
        try {
          deviceSecretStore.zeroizeSecret(id.secret);
        } catch {
          /* best-effort */
        }
        id.secret = null;
      }
    },
    configured: () =>
      storedConfig().map((e) => ({
        vaultId: e.vaultId,
        vaultName: e.vaultName,
        localFolder: e.localFolder,
        enabled: e.enabled !== false,
      })),
    liveStatus: () => (appState.syncHub ? appState.syncHub.current() : { vaults: [] }),
    // The ASCII forms, as saved: the Computers page shows each readable with its ASCII form beside it (manage-view.js).
    endpoint: () => {
      const o = origin();
      return {
        serverHost: o ? serverProbe.hostOf(o) : '',
        sftp: serverConfig.readSftpEndpoint(dir) || null,
      };
    },
    remotePathFor: (vaultId, via, vaultName) =>
      via === 'device'
        ? deviceRemotePath(vaultId)
        : vaultName
          ? syncConfig.remotePathForVault(vaultName)
          : null,
    revokeGrant: (deviceId, vaultId) =>
      accountCall(
        'POST',
        `/devices/${encodeURIComponent(deviceId)}/grants/${encodeURIComponent(vaultId)}/revoke`,
      ),
    revokeDevice: (deviceId) =>
      accountCall('POST', `/devices/${encodeURIComponent(deviceId)}/revoke`),
    deleteDevice: (deviceId) => accountCall('DELETE', `/devices/${encodeURIComponent(deviceId)}`),
    dropLocalVault,
    relocateFolder: (vaultId) => {
      void relocateFolder(vaultId);
    },
    dropLocalIdentity: () => {
      // This computer's identity ended on the server: it can never be presented again, so clear it here along with
      // the records that belong to it. The sync entries stay (the honest "removed — set it up again" state), the
      // synced files are untouched.
      try {
        deviceSecretStore.clearDeviceSecret(dir);
      } catch {
        /* best-effort */
      }
      try {
        devicePending.clearAllPending(safeStorage, dir);
      } catch {
        /* best-effort */
      }
      try {
        if (appState.credCache) appState.credCache.clear();
      } catch {
        /* best-effort */
      }
      appState.deviceIdentityStale = false;
      appState.deviceUnreadableStreak = 0;
      syncIdentityChanged();
    },
    syncNow: (vaultId) => syncVaultNow(vaultId),
    afterChange: () => {
      try {
        if (appState.syncHub) appState.syncHub.setVaults(storedConfig().map((e) => e.vaultId));
      } catch {
        /* config unreadable */
      }
      try {
        if (appState.syncHub) appState.syncHub.setDeviceLive(deviceIdentityLive());
      } catch {
        /* best-effort */
      }
      invalidateMigrationView();
      refreshTray();
      void tickSync();
    },
  };
}
