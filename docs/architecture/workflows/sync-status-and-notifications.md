# Sync status and notifications

[Back to the architecture overview](../README.md)

## What the person sees

Each synced folder shows its own state on its card in the Computers window and in the tray: up to date,
waiting, syncing, paused, or a problem to look at. While a transfer is underway the card shows how far
along it is: a percentage, how much has moved of how much is queued, and how many files are in flight.
These numbers come from what the transfer itself reports, and no file name ever leaves this computer.

The tray tooltip sums up all vaults. A notification appears when a vault needs a decision or has a
problem, once per new problem. Another appears the first time a vault syncs successfully. "Sync now"
says when the request was turned away and when a manual run finished.

## Where it starts

The `SyncStatusHub` in `src/main/sync/sync-status-hub.ts`, created in `boot()`. It is the one place the
sync state is computed. Everything that shows a state reads it from the hub.

## Control flow

### Signals in

The hub keeps the inputs, not the result:

| Input                                                            | From                                                                                       |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| The `hasSecureStore` option                                      | `boot()`, from `keyProtect.hasSecureStore`.                                                |
| `setLocked`                                                      | The lock `onChange` callback. See [lock and unlock](lock-and-unlock.md).                   |
| `setDeviceLive`                                                  | The lock callback, `tickSync`, and the identity, wizard, Computers and server switch code. |
| `setOnline`                                                      | `tickSync` and `syncVaultNow`.                                                             |
| `setVaults`                                                      | `boot()`, the wizard, the Computers window, `synced-folder.ts` and switching servers.      |
| `setRunning`, `recordOutcome`, `recordCondition`                 | The scheduler's events, through `ipc/scheduler-io.ts`.                                     |
| `recordProgress`                                                 | The daemon's `sync-progress` messages.                                                     |
| The daemon's `ready`, `exit`, `crash-loop`, `resume` and `error` | `_wireDaemon`, which listens on the `DaemonManager`.                                       |

### Computing the state

1. Every input calls `_recompute`, which calls `current()`.
2. `current()` calls `computeStatus` in `sync/sync-status-model.ts`. The model is pure. It ranks each
   vault's signals into one of the states in `STATE`: `up-to-date`, `waiting`, `syncing`, `paused`,
   `needs-decision`, `sync-problem`, `unavailable` or `not-configured`. `applyLockOverlay` adjusts a
   vault for the lock, keeping a vault that syncs on this computer's own identity running.
3. When the result differs from the last one, the hub calls `onStatus`.
4. `_diffNotifications` compares the vaults in `MUST_ACT` (`needs-decision` and `sync-problem`) with the
   last set and calls `onNotify` once for each new one.
5. `recordOutcome` calls `onToast` the first time a vault finishes a sync.

### Out to the person

The callbacks passed in `boot()`:

1. `onStatus` calls `pushSyncStatus` and `refreshTray`.
   - `pushSyncStatus` (`views/notifications.ts`) sends `dockvault:evt:syncstatus` to the main window with
     `publicStatus(model)`, which drops the `detail` fields. The Computers window gets the same with
     reason text added by `withReasonText` (`views/manage-window.ts`).
   - `refreshTray` (`views/tray.ts`) sets the tooltip and the menu from `trayPresentation.tooltip` and the
     menu builder. `views/tray-presentation.ts` holds all the tray text and has no Electron imports.
     During a call in the main window the tooltip starts with "In a call" (`withCall`) and the menu starts
     with "Back to the call", which brings the window forward (see
     [the vault interface](vault-ui-and-session.md#notices-of-calls-and-messages)).
2. `onNotify` calls `notifyMustAct`, which builds the text with `trayPresentation.mustActBody`. A click
   opens the main window.
3. `onToast` calls `notifyFirstSuccess`.
4. `notifyTurnedAway` (from the tray's "Sync now" and repair items) and `notifyManualComplete` (from the
   scheduler's events for a manual run) do not go through the hub.

## Rules the code enforces

- One source of truth: no window or tray computes a state by itself.
- A state that is not known is never shown as fine. Uncertain inputs lead to a non-running state.
- A problem notifies once, not on every recompute.
- File names and paths stay on this computer. Progress is numbers only.
- Notifications are best effort. A failure to show one never affects sync.

## Tests

- `test/main/sync/sync-status-hub.test.mts`, `test/main/sync/sync-status-model.test.mts`,
  `test/main/sync/sync-progress.test.mts`, `test/main/views/tray-presentation.test.mts`,
  `test/main/security/honest-reasons.test.mts`, `test/main/device/device-sync-states.test.mts`.
- By hand under Electron: `test/main/sync/sync-status-check.mts`,
  `test/main/security/honest-reasons-check.mts`, and the tray self-test.
