/*
 * Finding each vault's synced folder on disk, marking it, and moving it to a new place.
 */

import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { appState } from '../core/app-state';
import * as syncConfig from '../sync/sync-config';
import type { FolderVerdict, SyncConfigEntry } from '../sync/sync-config';
import * as folderMarker from './folder-marker';
import * as folderIdentity from './folder-identity';
import type { FolderEntry, FolderIdentityIo, ResolveResult } from './folder-identity';
import * as syncConfigStore from '../sync/sync-config-store';
import type { FolderMark } from '../sync/sync-enable';
import * as deviceGrantStore from '../device/device-grant-store';
import * as devicePending from '../device/device-pending-grant';
import { configWriteTrouble, relocateDetail, findVerb, relocateRefusal } from './relocate-copy';
import { showMessageBox, infoBox, showOpenDialog } from '../core/dialogs';
import { storedConfig } from '../core/main-io';
import { tickSync } from '../sync/sync-runner';
import { refreshTray } from '../views/tray';
import { notifyManageChanged } from '../views/manage-window';

// ---------------------------------------------------------------------------------------------
// The synced folder's identity (folder-marker.js / folder-identity.js): the marker is written at set-up, read
// before every run, followed when the folder moves, and — when the folder cannot be found — the person is
// offered to point at it or to stop. Nothing below ever writes into a folder whose marker does not match.

// Hide the marker on Windows (a dot-name is already hidden elsewhere). Best-effort, asynchronous, never awaited.
function hideFile(p: string): void {
  if (process.platform !== 'win32') return;
  const attrib = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'attrib.exe'); // by full path: never resolved through the cwd or PATH
  try {
    execFile(attrib, ['+h', String(p)], { windowsHide: true }, () => {
      /* the marker works unhidden too */
    });
  } catch {
    /* best-effort */
  }
}

export function markFolderFor(folder: string, vaultId: string): FolderMark {
  const m = folderMarker.readMarker(folder);
  const same = m.kind === 'ok' && m.vaultId === String(vaultId).toLowerCase();
  const syncId = same ? m.syncId : folderMarker.newSyncId();
  if (!same) folderMarker.writeMarker(folder, { syncId, vaultId }, { hide: hideFile });
  return { syncId, markerId: folderMarker.markerIdentity(folder) };
}

// A search for a moved folder walks the disk with a budget; it is not repeated on every routine tick. A
// deliberate action (Sync now, the relocate offer, a set-up) clears the throttle so the next look is fresh.
const FOLDER_SEARCH_EVERY_MS = 10 * 60 * 1000;
const folderSearchAt = new Map<string, number>(); // syncId -> when the last full search ran
export function forgetFolderSearches(): void {
  folderSearchAt.clear();
}

export function resolveFolderFor(cfg: FolderEntry): Promise<ResolveResult> {
  const dir = app.getPath('userData');
  const home = app.getPath('home');
  const io: FolderIdentityIo = {
    readMarker: (folder) => folderMarker.readMarker(folder),
    writeMarker: (folder, ids) => folderMarker.writeMarker(folder, ids, { hide: hideFile }),
    markerIdentity: (folder) => folderMarker.markerIdentity(folder),
    find: ({ syncId, vaultId, lastPath }) => {
      const last = folderSearchAt.get(syncId) || 0;
      if (Date.now() - last < FOLDER_SEARCH_EVERY_MS)
        return { kind: 'not-found', exhausted: false };
      folderSearchAt.set(syncId, Date.now());
      return folderMarker.findFolderByMarker({ syncId, vaultId, lastPath, roots: [home] });
    },
    classify: (folder, vaultId) => classifyFolderFor(folder, vaultId),
    repoint: (entry, { localFolder, syncId, markerId, movedFrom }) => {
      const next: FolderEntry = { ...entry, localFolder, syncId };
      if (markerId) next.markerId = markerId;
      if (movedFrom) next.movedFrom = movedFrom;
      const list = syncConfig.upsertEntry(storedConfig(), syncConfig.makeConfigEntry(next));
      syncConfigStore.saveConfig(safeStorage, dir, list); // throws CONFIG_UNREADABLE rather than clobber
      folderSearchAt.delete(syncId);
      if (localFolder !== entry.localFolder) {
        try {
          console.log('[sync] a synced folder was found at its new location and is followed');
        } catch {
          /* ignore */
        }
      }
      refreshTray();
      notifyManageChanged();
    },
  };
  return folderIdentity.resolveSyncFolder(cfg, io);
}

// The placement rules for a folder standing in for `vaultId`'s (its own current entry is not an overlap).
function classifyFolderFor(folder: string, vaultId: unknown): FolderVerdict {
  const dir = app.getPath('userData');
  const home = app.getPath('home');
  const ctx = {
    home,
    userData: dir,
    refuseRoots: syncConfig.platformRefuseRoots(process.platform, process.env),
    existingFolders: storedConfig()
      .filter((e) => e.vaultId !== vaultId)
      .map((e) => e.localFolder),
    caseInsensitive: process.platform === 'win32' || process.platform === 'darwin',
  };
  try {
    return syncConfig.classifyLocalTarget(realFolderPath(folder), ctx);
  } catch {
    return { ok: false, reason: 'folder-rejected' };
  }
}
function realFolderPath(folder: string): string {
  const real = fs.realpathSync.native || fs.realpathSync;
  try {
    return real(folder);
  } catch {
    try {
      return fs.realpathSync(folder);
    } catch {
      return path.resolve(folder);
    }
  }
}

// The relocate-or-stop offer for a vault whose folder cannot be found. Native dialogs, main-driven: the person
// either points at the folder (only the one carrying THIS sync's marker is accepted — a look-alike is refused
// with the reason and the offer stays), stops syncing it here (the local pointer is dropped; files are never
// touched), or leaves it paused. Shares the single-flight with the other set-up flows.
export async function relocateFolder(vaultId: string): Promise<void> {
  if (appState.syncFlowBusy) return;
  appState.syncFlowBusy = true;
  try {
    const dir = app.getPath('userData');
    let entry: SyncConfigEntry | null;
    try {
      entry = storedConfig().find((e) => e.vaultId === vaultId) || null;
    } catch {
      entry = null;
    }
    if (!entry) return;
    const name = entry.vaultName || 'this vault';
    forgetFolderSearches();
    // One more look before asking — the folder may have come back (a drive plugged in, a rename undone).
    let found: ResolveResult | null;
    try {
      found = await resolveFolderFor(entry);
    } catch {
      found = null;
    }
    if (found && found.ok) {
      refreshTray();
      notifyManageChanged();
      void tickSync({ manual: true });
      return;
    }
    const reason = (found && found.reason) || 'folder-missing';
    const candidates = found && Array.isArray(found.folders) ? found.folders : [];
    const placement = (found && found.placement) || null;
    const findLabel = findVerb(reason);
    const detail = relocateDetail(name, entry.localFolder, reason, candidates, placement);
    for (;;) {
      let res;
      try {
        res = await showMessageBox({
          type: 'warning',
          title: `Where is ${name}'s folder?`,
          noLink: true,
          message: `The folder for ${name} can't be synced right now`,
          detail,
          buttons: ['Not now', 'Stop syncing here', findLabel],
          defaultId: 2,
          cancelId: 0,
        });
      } catch {
        return;
      }
      if (!res || res.response === 0) return;
      if (res.response === 1) {
        // Stop: confirmed like the card's own button, then the local pointer goes; the files stay wherever they are.
        let sure;
        try {
          sure = await showMessageBox({
            type: 'question',
            title: 'Stop syncing',
            noLink: true,
            message: `Stop syncing ${name} on this computer?`,
            detail: `The files stay where they are, and the vault on the server is untouched. To sync ${name} here again, run Set up sync… from the tray.`,
            buttons: ['Cancel', 'Stop syncing'],
            defaultId: 0,
            cancelId: 0,
          });
        } catch {
          return;
        }
        if (!sure || sure.response !== 1) continue;
        try {
          syncConfigStore.saveConfig(
            safeStorage,
            dir,
            syncConfig.removeEntry(storedConfig(), vaultId),
          );
        } catch (e) {
          await infoBox('Stop syncing', configWriteTrouble(e));
          continue;
        }
        // The marker belonged to this sync: take it off wherever the folder is known to be (the old place, or the copies found).
        if (entry.syncId)
          for (const f of [entry.localFolder, ...candidates]) {
            try {
              folderMarker.removeMarker(f, entry.syncId);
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
        try {
          if (appState.syncHub) appState.syncHub.setVaults(storedConfig().map((e) => e.vaultId));
        } catch {
          /* best-effort */
        }
        refreshTray();
        notifyManageChanged();
        return;
      }
      // Find: the OS picker, then the marker must match. A refusal offers another try or a way out, without
      // re-reading the whole offer each time.
      for (;;) {
        let picked: string | null;
        try {
          const r = await showOpenDialog({
            title: `Choose ${name}'s folder`,
            ...(candidates[0] ? { defaultPath: candidates[0] } : {}),
            properties: ['openDirectory'],
          });
          picked = r.canceled || !r.filePaths || !r.filePaths[0] ? null : r.filePaths[0];
        } catch {
          picked = null;
        }
        if (!picked) break; // back to the offer
        picked = realFolderPath(picked); // the real place, after any link — what set-up records too
        const check = folderIdentity.checkRelocation(entry, picked, {
          readMarker: (f) => folderMarker.readMarker(f),
          markerIdentity: (f) => folderMarker.markerIdentity(f),
          classify: (f, v) => classifyFolderFor(f, v),
        });
        if (!check.ok) {
          const words = relocateRefusal(name, check.reason);
          let again;
          try {
            again = await showMessageBox({
              type: 'info',
              title: words.title,
              noLink: true,
              message: words.title,
              detail: words.detail,
              buttons: ['Not now', 'Try another folder'],
              defaultId: 1,
              cancelId: 0,
            });
          } catch {
            return;
          }
          if (!again || again.response !== 1) return;
          continue;
        }
        try {
          // The old path rides along until a run completes at the new one, so the engine carries its listings over.
          const next = {
            ...entry,
            localFolder: picked,
            movedFrom: entry.movedFrom || entry.localFolder,
          };
          if (check.markerId) next.markerId = check.markerId; // the person confirmed this one: it is the folder from here on
          const list = syncConfig.upsertEntry(storedConfig(), syncConfig.makeConfigEntry(next));
          syncConfigStore.saveConfig(safeStorage, dir, list);
        } catch (e) {
          await infoBox('Find the folder', configWriteTrouble(e));
          return;
        }
        // The copies that were NOT chosen stop being recognised as this sync's folder, so a stray copy is never followed later.
        if (entry.syncId)
          for (const c of candidates) {
            if (realFolderPath(c) !== picked) {
              try {
                folderMarker.removeMarker(c, entry.syncId);
              } catch {
                /* best-effort */
              }
            }
          }
        refreshTray();
        notifyManageChanged();
        void tickSync({ manual: true });
        return;
      }
    }
  } finally {
    appState.syncFlowBusy = false;
  }
}

// A sync stopped here: the helper forgets the vault's run history and listings, so a later set-up starts with
// a fresh baseline rather than a repair against state from a folder that is gone.
export function forgetVaultHistory(vaultId: string): void {
  try {
    if (appState.daemon) appState.daemon.forgetVault(vaultId);
  } catch {
    /* best-effort */
  }
}
