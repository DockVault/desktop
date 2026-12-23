# The Computers and sync status windows

[Back to the architecture overview](../README.md)

## What the person sees

"Computers & synced folders…" in the tray opens the account's list of computers set up to sync. This
computer is marked, and it is the only one whose vault cards show the local side: the folder, the live
sync state, when it last synced, and which identity it runs under. Other computers show when they were
added and last seen. The vaults they sync, and their folders, are managed on those computers, and folder
paths never leave the computer they belong to.

From here the person can:

- sync a vault now
- stop syncing it on this computer
- revoke a computer's permission for one vault
- revoke a whole computer, or remove it

Each asks first, and each takes effect on the server before anything changes locally. A vault whose
permission was taken away, or a computer that was removed, is shown as such, never as still syncing.

The sync status window shows one row per synced folder: its state, a sentence on what that state means,
how far a transfer has got, and when it last finished.

## Where it starts

- `openManageView` and `openStatusView` in `src/main/views/manage-window.ts`, from the tray.
- The Computers page can also open the status window and the sync wizard.

The pages are `src/renderer/manage.ts` and `src/renderer/status.ts`.

## How the pages and main talk

| Channel                                               | Gate                      | Main side                                 |
| ----------------------------------------------------- | ------------------------- | ----------------------------------------- |
| `dockvault:manage.model`                              | `fromManagePage`          | `manageModel()`                           |
| `dockvault:manage.act`                                | `fromManagePage`          | `manageAct(args)`                         |
| `dockvault:manage.open-setup`, `open-status`, `close` | `fromManagePage`          | `openSyncWizard`, `openStatusView`, close |
| `dockvault:status.model`                              | `fromStatusPage`          | `statusModel()`                           |
| `dockvault:evt:syncstatus` (to the Computers page)    | sent to that window       | `pushSyncStatus`, with `withReasonText`   |
| `dockvault:evt:manage` (to both pages)                | sent to these two windows | `notifyManageChanged`                     |

## Control flow

### Opening

1. `openManageView` calls `refreshSessionBeforeOpening`, then shows the open window or creates a
   sandboxed one on the `manage.html` shell page.
2. `createManageView(buildManageIo())` (`views/manage-view.ts`) holds the logic. `buildManageIo` in
   `manage-window.ts` supplies the Electron and network side: `listDevices`, `myIdentity`, `myGrants`,
   `liveStatus`, `revokeGrant`, `revokeDevice`, `deleteDevice`, `dropLocalVault`, `dropLocalIdentity`,
   `syncNow`, `relocateFolder` and others.
3. `openStatusView` does the same for `status.html` with `createStatusView` (`views/status-view.ts`).

### Building the model

1. The Computers model lists the account's devices from the server. It puts this computer first, then
   active computers, then by name.
2. Only this computer gets vault cards. Each card joins the server's grant, the local grant record, the
   local sync entry and the live state from the status hub. `standingOf` names how the vault stands:
   `device` (granted to this computer), `account` (synced through the sign-in), `withdrawn` (the grant
   was taken away), `removed` (the computer was removed) or `identity` (the identity cannot be read).
3. When this computer is not in the server's list, the model shows its local vaults on their own with the
   reason.
4. The status model asks nothing of the network. It reads the hub and the local configuration.
5. Both use the same `reasonText` function for the sentence that explains a state. The sentence is made in
   main, because it can name a file, and `publicStatus` strips those details from anything the vault
   interface could read.

### Acting

1. The page sends `{ kind, deviceId?, vaultId? }` to `dockvault:manage.act`.
2. `manageAct` takes `appState.syncFlowBusy` for the kinds that change the identity or the configuration:
   `revoke-grant`, `revoke-computer`, `remove-computer` and `stop-sync`. If it is taken, the answer is
   `busy`.
3. `doAct` in `manage-view.ts` checks the ids with `isDeviceId` and `isUuid`. Then:

   | Kind              | Server first                    | Then locally, when it is this computer                            |
   | ----------------- | ------------------------------- | ----------------------------------------------------------------- |
   | `revoke-grant`    | `io.revokeGrant(device, vault)` | `io.dropLocalVault(vault)`                                        |
   | `revoke-computer` | `io.revokeDevice(device)`       | `io.dropLocalIdentity()`                                          |
   | `remove-computer` | `io.deleteDevice(device)`       | `io.dropLocalIdentity()`                                          |
   | `stop-sync`       | nothing                         | `io.dropLocalVault(vault)`                                        |
   | `sync-now`        | nothing                         | `io.syncNow(vault)`, which may answer `cooldown` or `backing-off` |
   | `relocate-folder` | nothing                         | `relocateFolder`. See [synced folders](synced-folders.md)         |

4. A refusal from the server stops the action. Nothing local changes.
5. After a change, `io.afterChange()` updates the hub's vault list and device-live flag, refreshes the
   tray and runs `tickSync`. The Computers page applies each `dockvault:evt:syncstatus` to its cards as it arrives.
   Both pages ask for a new model on `dockvault:evt:manage`, which `notifyManageChanged` sends when the
   wizard or the folder code changes something.

## Rules the code enforces

- The page sends ids, never paths. Every id is checked before use.
- The server acts first. A local change follows only a server success.
- Folder paths are shown only for this computer and never leave it.
- Actions that change the identity or the configuration never run beside another sync flow.
- File names reach only these two windows, never the vault interface.

## Tests

- `test/main/core/manage-view.test.mts`, `test/main/views/status-view.test.mts`.
- By hand under Electron: `test/main/core/manage-check.mts`.
