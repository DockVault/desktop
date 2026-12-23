# Synced folders

[Back to the architecture overview](../README.md)

## What the person sees

A synced folder is known by a small hidden marker file in its root, written when the sync is set up, not
by where the folder happens to sit. If the person renames or moves the folder anywhere under their home
folder, the sync follows it.

If the folder cannot be found, or a different folder now sits where it was, that vault pauses. The tray
and the Computers window offer two ways forward: point DockVault at the folder, which it accepts only if
it is the same folder, or stop syncing it on this computer. Nothing is ever written into a folder whose
identity is in doubt, and nothing in the folder is touched meanwhile.

The marker stays on this computer and is never uploaded to the vault. It is a small hidden file named
`.dockvault-sync`. Deleting it makes DockVault ask about the folder next time.

A change in the folder starts a sync soon after the changes stop.

## Where it starts

- `resolveFolderFor` in `src/main/folder/synced-folder.ts`, called by the scheduler before every run
  (step 5 in [running a sync](running-a-sync.md)).
- `relocateFolder`, from the tray, the Computers window and Troubleshoot.
- `createFolderWatch` in `folder/folder-watch.ts`, set up by `startSyncScheduler`.

## The files

| File                    | What it does                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `folder-marker.ts`      | Reads, writes and searches for the `.dockvault-sync` marker.                                     |
| `folder-identity.ts`    | `resolveSyncFolder` and `checkRelocation`: pure decisions over an injected IO.                   |
| `synced-folder.ts`      | The wiring: builds the IO, re-points the configuration, asks the person.                         |
| `folder-secure.ts`      | Makes a folder owner-only, and checks it before each run.                                        |
| `folder-permissions.ts` | The system calls behind `folder-secure.ts`: `icacls` and `whoami` on Windows, `chmod` elsewhere. |
| `folder-watch.ts`       | One recursive `fs.watch` per synced folder.                                                      |
| `watch-gate.ts`         | Decides when a change should start a sync.                                                       |
| `relocate-copy.ts`      | The text for the relocate dialogs and for a failed settings write.                               |

## Control flow

### Marking

`markFolderFor(folder, vaultId)` runs in the last step of the wizard. It keeps a marker that already
belongs to the same vault and otherwise writes a new one with a new sync id. It returns the sync id and
the marker's file identity, which go into the sync entry.

### Before every run

`resolveFolderFor(cfg)` builds a `FolderIdentityIo` and calls `folderIdentity.resolveSyncFolder`:

1. The marker at the remembered path matches the entry: run there.
2. The path is gone or holds a different folder: search for the marked folder under the home folder with
   `findFolderByMarker`. The full search runs at most every 10 minutes per folder.
   - found once: the new place must pass the same placement rules as at setup (`classifyFolderFor`, which
     calls `syncConfig.classifyLocalTarget`). Then `repoint` saves the new path, keeps the old one in
     `movedFrom` so the daemon can carry its listings over, refreshes the tray and calls
     `notifyManageChanged`
   - found twice: pause and ask which
   - not found: pause and offer to relocate or stop
3. An entry from before markers existed, with no sync id, is adopted: the folder gets its marker now.

The scheduler then runs `secureFolder` and `classify` on the resolved path before anything is synced.

### Relocating

`relocateFolder(vaultId)` takes `syncFlowBusy`, then:

1. Looks once more, in case the folder came back.
2. Shows the choice, with the text from `relocate-copy.ts`.
3. Find: the native picker, then `folderIdentity.checkRelocation` accepts the pick only if its marker
   matches. A refusal says why and offers another try.
4. Stop: asks for confirmation, removes the marker where the folder is known to be, removes the entry,
   and calls `forgetVaultHistory`, which tells the daemon to drop the vault's run history and listings
   (`daemon.forgetVault`). A forget asked for during a run waits for that run to end.

### Watching for changes

1. `createFolderWatch` re-checks which folders are synced every 30 seconds (`DEFAULT_RECONCILE_MS`) and
   keeps one recursive `fs.watch` per folder. A folder that cannot be watched is left to the 5-minute
   tick.
2. Each event goes to the `WatchGate`, which applies four rules:
   - loop guard: a change during a run for that vault, or in the short settle window after it, is ignored
   - quiet period: a burst of events costs one sync, after the folder goes quiet
   - minimum interval: a vault cannot become due more often than a fixed ceiling
   - our own files: the marker and rclone's temporary files are not a person's change
3. Every second (`DEFAULT_TICK_MS`) the watch asks the gate what is due. `onDue` calls `requestSync`
   with `manual: false`, so every scheduler rule still applies.

## Rules the code enforces

- Only a folder whose marker matches is synced.
- A moved folder is followed only after it passes the same placement rules as at setup.
- Nothing is written anywhere while the folder's identity is in doubt.
- The marker is never uploaded.
- A change in the folder asks the scheduler like the timer does. It cannot bypass a refusal or a back-off.

## Tests

- `test/main/folder/folder-identity.test.mts`, `test/main/folder/folder-marker.test.mts`,
  `test/main/folder/folder-secure.test.mts`, `test/main/folder/folder-watch.test.mts`,
  `test/main/device/watch-gate.test.mts`, `test/main/sync/relink.test.mts`,
  `test/main/network/remote-path-carry.test.mts`.
