# Lock and unlock

[Back to the architecture overview](../README.md)

## What the person sees

DockVault locks when the computer is idle for 15 minutes, goes to sleep or locks its screen, and when
the person picks "Lock now" in the tray. A lock clears every zero-knowledge key from the window and the
daemon and pauses sync on the account. A computer that is set up to sync on its own identity keeps
syncing while locked.

An idle lock lifts when the person uses the computer again, and a screen or sleep lock lifts when the
screen unlocks. A "Lock now" lock waits for "Resume sync" in the tray. If the computer stays locked and
unattended for two minutes, the main window is destroyed.

## Where it starts

- `AutoLock` in `src/main/security/auto-lock.ts`, from `powerMonitor` events and an idle poll.
- "Lock now" and "Resume sync" in `src/main/views/tray.ts`.

Both act on the one `LockState` in `src/main/security/lock-state.ts`, created in `boot()`.

## The two gates

`LockState` keeps two separate flags:

- `unlocked` says whether a zero-knowledge key may be in use. It starts `false`. `markUnlocked()` sets it,
  but nothing calls it yet. The unlock flow for zero-knowledge keys is a later phase.
- `appLocked` says whether the account may be used for sync. `isAccountUsable()` returns its opposite.
  `lock()` sets it and `resumeAccount()` clears it.

Sync never depends on `unlocked`. It only reads the account gate and whether this computer's own
identity is live.

## Control flow

### Locking

1. A trigger calls `lockState.lock(reason)`. The reason is `idle`, `sleep`, `os-lock` or `manual`.
   - `AutoLock._pollIdle` samples `powerMonitor.getSystemIdleTime()` every 30 seconds and fires `idle`
     once the threshold passes. It fires only once until input resumes.
   - `suspend` fires `sleep`, and `lock-screen` fires `os-lock`.
   - "Lock now" calls `lock('manual')`.
2. `lock()` closes both gates at once and reports `locking`.
3. `_purgeRenderer` runs a short script in the main window that ends any call (`Calls.end` and
   `GroupCalls.end`, see `core/call-guard.ts`), then drops the zero-knowledge keys and the vault password. If it does not answer within 2 seconds, the window is destroyed instead.
4. `_purgeDaemon` calls `daemon.zkLock()` up to three times and waits for the acknowledgement.
5. Both purges confirmed: `onChange('locked')`. Otherwise `onChange('lock-error')`.
6. For an unattended reason (`idle`, `sleep`, `os-lock`), `AutoLock._armEscalation` starts a two-minute
   timer. If nothing has resumed by then, the main window is destroyed.

### What `onChange` does

The callback passed to `new LockState(...)` in `src/main/index.ts`:

1. `pushLockState` sends `dockvault:evt:lockstate` to the window, and `appState.lockPhase` records it.
2. `syncHub.setLocked` and `syncHub.setDeviceLive` update the sync status. See
   [sync status](sync-status-and-notifications.md).
3. On `locked`: `credCache.clear()` and `daemon.clearSftpCred()`. No minted credential outlives a lock.
4. On `account-active`: reset `appState.deviceUnreadableStreak`, `syncScheduler.releaseHolds()`,
   `maybeOfferSyncSetup()`, `maybeOfferDeviceMigration()` and `tickSync()`.
5. The tray is rebuilt, so it shows "Resume sync" or "Lock now".

### Resuming

1. `AutoLock._maybeAutoResume` runs when idle time drops below the threshold (only for an `idle` lock)
   and on `unlock-screen` (for any unattended lock). It never lifts a `manual` lock.
2. "Resume sync" in the tray calls `resumeAccount()` directly.
3. `resumeAccount()` clears `appLocked` and reports `account-active`.
4. On `resume` from sleep, `AutoLock` calls `onResume`, which is `tickSync`. Only a computer with its own
   live identity can sync before the account resumes.

## Rules the code enforces

- A lock reports `locked` only after both the window and the daemon confirm the purge.
- A lock ends any call, so no microphone or camera stays on behind it.
- A lock clears every minted SFTP credential.
- Returning input lifts only an idle lock. A manual lock waits for the person.
- Resuming lifts the holds but keeps the per-vault refusal back-off. A server that is turning this
  computer away is not asked again just because the person came back.

## Tests

- `test/main/sync/lock-state.test.mts`, `test/main/security/auto-lock.test.mts`,
  `test/main/sync/backoff-survives-resume.test.mts`.
- By hand under Electron: `test/main/security/autolock-check.mts`, `test/main/device/device-lock-check.mts`,
  `test/main/device/lockstate-push-check.mts`.
