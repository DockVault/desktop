# Running a sync

[Back to the architecture overview](../README.md)

## What the person sees

Synced vaults sync on their own, every few minutes and soon after a file in the folder changes. "Sync
now" in the tray or the Computers window runs one at once. The first upload into an empty vault, and a
repair, ask before they start.

When the file transfer server cannot be reached, DockVault says so plainly rather than looking like a
sign-in or permission problem. It stops asking the server for new one-time access while the server is
out of reach. It waits, checks again on a widening interval, and checks at once when the person presses
"Sync now". It says whether the address cannot be reached, is not answering as a file transfer server,
or has a changed identity. Troubleshoot's connection check tests the server and file transfer addresses
separately, so the person can see which one to fix.

## Where it starts

`tickSync` and `startSyncScheduler` in `src/main/sync/sync-runner.ts`. A run is requested by:

- the 5-minute timer (`SYNC_TICK_MS`)
- the boot kick after `BOOT_SYNC_KICK_MS`
- `account-active` after a lock lifts, and `resume` after sleep
- a change in the folder, through the folder watch
- "Sync now", through `syncVaultNow`, which calls `requestSync` with `manual: true`

## Control flow

### Setting up the scheduler (once, in `boot()`)

`startSyncScheduler`:

1. Creates `RunStateSnapshot` (`utils/run-state-snapshot.ts`), which caches the daemon's per-vault run
   state, and `MintPathSelector` (`sync/mint-path.ts`), which picks the device or the account credential
   path per vault.
2. Creates the `CredCache` (`security/cred-cache.ts`):
   - its mint is `mintAtAdvertisedEndpoint`. The device path calls `mintDeviceSftpAccess`
     (`device/device-mint.ts`). The account path calls `mintSftpAccess` (`network/sftp-cred.ts`), with the
     vault password from `pullVaultPasswordForMint` when the vault has one
   - its send is `daemon.sendSftpCred`
3. Creates the `StatusSink` and `makeSchedulerIo` (`ipc/scheduler-io.ts`). The `onEvent` callback folds
   each scheduler event into the status hub and handles marker and identity changes.
4. `new SyncScheduler(io)` (`sync/sync-scheduler.ts`).
5. `createFolderWatch` (`folder/folder-watch.ts`) with a `WatchGate`. Its `onDue` calls `requestSync`
   with `manual: false`. See [synced folders](synced-folders.md).
6. `daemon.setCredProvider`, which answers the daemon's `need-sftp-cred` requests after the per-step gate
   and `credCache.ensureSent`.
7. Starts the timers: `tickSync` every `SYNC_TICK_MS` (5 minutes), `tickDeviceRefresh` every
   `DEVICE_REFRESH_TICK_MS` (1 hour), and a first `tickDeviceRefresh` 17 seconds after it starts.

### A tick

`tickSync({ manual })`:

1. Updates the hub's online flag, the device-live flag and the unreadable streak.
2. May call `tickDeviceRefresh` and `maybeOfferDeviceMigration`. See
   [this computer's sync identity](computer-identity.md).
3. `clearWaitsAnsweredByAnUnlock` and `runStateSnapshot.refresh`.
4. A manual tick calls `requestSync` for each enabled vault. Otherwise `tickAll`.
5. `maybeResumeDeviceGrants`.

### One run, in `SyncScheduler._dispatch`

The scheduler runs one vault at a time from a queue. Manual requests go after the last manual request
and ahead of the automatic ones. A vault already in the queue is not added twice. `requestSync` can also
turn a request away with no run, for example inside the "Sync now" cooldown or while the server is
refusing this vault. For each vault it runs, `_dispatch` checks, in this order, and emits an event at the
first check that fails:

1. The vault is configured.
2. The session state: known, not locked unless this computer's identity is live, signed in or with a
   live identity, and not waiting to reconnect.
3. The daemon's run state for the vault: not uncertain, and not blocked with `needs-repair`.
4. `verifyEligible`: fetches the account's Standard vaults again, confirms this vault is still among
   them, and derives the remote path from the vault's current name. It also latches the credential path
   for the run.
5. `resolveFolder`: the folder is the marked one. See [synced folders](synced-folders.md).
6. `secureFolder`: the folder is owner-only.
7. `classify`: the folder is still an allowed target.
8. `helperReady`: the daemon and rclone are ready.
9. The endpoint gate (`_endpointGate`). After a connection failure, an automatic run waits until the
   back-off ends. A manual run probes the SFTP address at once. A changed host key is `refused`, anything
   else is `paused`.
10. `confirmFirstUpload` for a first upload or a repair.
11. `refreshCred`: make sure the daemon holds a current credential for this vault.
12. Emit `running`, then `runResync` or `runSync`.
13. Emit the outcome: done, error, `noop` when another run is in flight, or `paused` with `retrying`.

### In the daemon

1. `io.runSync` calls `daemon.runSync(spec)` in `ipc/daemon-manager.ts`, which posts `sync-run` to the
   daemon.
2. `onSyncRun` in `src/daemon/index.ts` refuses when rclone is not configured, when no credential is
   prepared, when the spec is malformed, or when a run is already in flight.
3. It finds the vault's work folder with `syncEngine.bisyncWorkdir` and moves the old listings with
   `carryListings` when the folder or the remote path moved.
4. `needsZeroLossBaseline` decides whether a resync is needed.
5. `withEphemeralConfig` (`src/daemon/ephemeral-config.ts`) writes the rclone configuration with the
   credential to a temporary file for this run only.
6. `runVaultSync` (`src/daemon/sync-run.ts`) runs the zero-loss resync (`resync-zeroloss.ts`) or
   `runBisync` (`sync-engine.ts`). `RcloneRunner` (`rclone-runner.ts`) starts rclone as a one-shot child.
7. A resync that needs a new credential mid-run asks main with `need-sftp-cred` (`prepareFreshCred`).
8. Progress goes back as `sync-progress` messages. The daemon manager passes them to
   `hub.recordProgress`.
9. The result goes back as `sync-run-result`, with typed reasons and no raw rclone output.

## Rules the code enforces

- One run at a time in the scheduler, and one in the daemon.
- No run without a verified, owner-only, marked folder.
- No run against a server whose SFTP host key changed.
- The credential is scoped to one vault, held only in memory, and written to disk only for one run.
- An unreachable SFTP server stops new credential requests until the back-off ends or the person asks.
- The daemon never sends paths, credentials or raw output back to main.

## Tests

- `test/main/sync/sync-scheduler.test.mts`, `test/main/sync/scheduler-io.test.mts`,
  `test/main/sync/sync-run.test.mts`, `test/main/sync/sync-engine.test.mts`,
  `test/main/sync/resync-zeroloss.test.mts`, `test/main/sync/resync-plan.test.mts`,
  `test/main/sync/bisync-outcome.test.mts`, `test/main/sync/rclone-runner.test.mts`,
  `test/main/sync/sync-cooldown.test.mts`, `test/main/sync/sync-progress.test.mts`,
  `test/main/network/endpoint-gate.test.mts`, `test/main/security/cred-cache.test.mts`,
  `test/main/security/daemon-manager.test.mts`, `test/main/core/mint-path.test.mts`,
  `test/main/core/run-state-snapshot.test.mts`.
- By hand under Electron: `test/main/sync/rclone-runner-check.mts`, `test/main/sync/sync-cooldown-check.mts`,
  `test/main/device/device-sync-check.mts`, `test/main/security/daemon-check.mts`.
