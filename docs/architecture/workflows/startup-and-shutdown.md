# Startup and shutdown

[Back to the architecture overview](../README.md)

## What the person sees

DockVault lives in the system tray. Closing its window keeps it running in the background. The first
launch after installing registers DockVault to start when the person signs in and says so. The tray
menu's "Start at login" switch shows the real state and turns it off or on. That entry points at where
DockVault was when the switch was turned on. If the app moves, for example the AppImage, turn the switch
off and on again. On macOS and Linux, turn it off before deleting the app, because nothing else removes
it. The Windows uninstaller removes it.

A second launch does not start a second copy. It shows the window of the copy that is already running.

## Where it starts

`src/main/index.ts`. Its top level runs before Electron is ready, and `boot()` runs once
`app.whenReady()` resolves.

## Control flow

### Before Electron is ready

1. `trayPresentation.setPackaged`, `serverConfig.setEnvOverrideAllowed`, `app.disableHardwareAcceleration`
   and `setAppUserModelId` set the process-wide flags.
2. `portable.applyDataDir` (`core/portable.ts`) picks the data folder. A portable copy keeps its data
   beside the `.exe`, or falls back to a folder under `%LOCALAPPDATA%`. `portable.reportDemotion`
   records the outcome, and `index.ts` sets `appState.isPortable`. When no folder is usable, the app shows
   `dialog.showErrorBox` and calls `app.exit(1)`.
3. `schemeMod.registerPrivileged()` (`network/scheme.ts`) registers `dockvault://` as a privileged scheme.
   Electron accepts this only before it is ready.
4. `app.requestSingleInstanceLock()`. A second instance quits. The first one gets `second-instance` and
   calls `showOrCreateWindow`.
5. App handlers: `second-instance` and `activate` call `showOrCreateWindow`. `before-quit` asks about a
   call, then stops the automatic lock and the daemon. `open-url` is refused.
6. `app.whenReady().then(boot)`.

### `boot()`, the window and the tray

1. `selftest.runInMain` (`security/selftest.ts`) checks the cryptography and the platform. A failure is
   remembered and the window later loads the failure page instead of the app.
2. `installApplicationMenu` (`security/app-menu.ts` builds the template).
3. The portable demotion notice, if `reportDemotion` produced one.
4. `session.fromPartition(UI_PARTITION)` and `hardenSession` (`security/session-hardening.ts`). The
   session grants the microphone, the camera and speaker selection to the vault page in the main window
   alone (`security/media-permission.ts`), refuses every other permission, and cancels `ws://app/*`.
5. `tokenStore.loadSession` (`utils/token-store.ts`) reads the saved account session from the keychain.
6. A 30-second interval runs `captureSession`. See
   [the vault interface and the account session](vault-ui-and-session.md).
7. `keyProtect.detectMode` (`security/key-protection.ts`) decides how secrets are protected on this
   computer.
8. `schemeMod.installHandler(STATIC_ROOT, policy builder, origin reader, uiSession)` installs the
   `dockvault://` responder on the UI session. The policy is built for each document, so its
   `connect-src` names the configured server's socket origin.
9. `registerIpc()` registers every `ipcMain.handle` with its sender gate.
10. `setupTray` (`views/tray.ts`) builds the tray icon and menu.
11. `maybeRegisterLoginItem` (`core/start-at-login.ts`) registers start at login on the first launch of
    an installed copy. A portable copy never registers.
12. `await showOrCreateWindow()` (`core/main-window.ts`) opens the main window.

### `boot()`, sync and locking

1. With a secure secret store: `resolveRcloneConfig`, then `new DaemonManager(...).start()`
   (`ipc/daemon-manager.ts`). The manager forks `built/daemon/index.js` as a utility process and sends
   `init`.
2. `new SyncStatusHub({ onStatus, onNotify, onToast })` (`sync/sync-status-hub.ts`). `onStatus` calls
   `pushSyncStatus` and `refreshTray`, `onNotify` calls `notifyMustAct`, and `onToast` calls
   `notifyFirstSuccess`. `setVaults` loads the configured vaults.
3. `refreshTray`, `resolveUserSid` and `startSyncScheduler` (`sync/sync-runner.ts`). See
   [running a sync](running-a-sync.md).
4. `new LockState({ onChange })` (`security/lock-state.ts`). See [lock and unlock](lock-and-unlock.md).
5. `new AutoLock({ powerMonitor, onResume: tickSync }).start()` (`security/auto-lock.ts`).
6. A first sync kick after `BOOT_SYNC_KICK_MS` (2 seconds).
7. `finishSmokeIfNeeded` and `finishTraySelftestIfNeeded` (`core/startup-checks.ts`). They do nothing
   unless `DOCKVAULT_SMOKE` or the tray self-test flag is set.

### Shutdown

Closing the window destroys its page and keeps the app in the tray (`wireCloseToTray`). During a call it
asks first, and ends the call before the page goes (`core/call-guard.ts`); a page that does not answer
never holds the close up. "Quit" in the tray calls `app.quit()`. `before-quit` first runs
`holdQuitForCall` (`createQuitGuard` in `core/call-guard.ts`): with the main window open it holds the quit
while it asks the page about a call. During a call it asks "End the call and quit?"; keeping the call
keeps the app, and going ahead ends the call and quits again. Then `before-quit` stops `AutoLock` and
calls `daemon.stop()`, which sends `shutdown` to the daemon and then kills the child process.

## Rules the code enforces

- One running copy per data folder.
- A failed boot self-test shows the failure page and never loads the vault interface.
- The daemon only starts when secrets can be stored securely.
- A portable copy never uses an installed copy's data and never registers at login.

## Tests

- `test/main/security/portable*.test.mts`, `test/main/security/selftest.test.mts`,
  `test/main/core/login-item.test.mts`, `test/main/core/app-menu.test.mts`,
  `test/main/core/call-guard.test.mts`.
- Source checks over the wiring files use `test/main/main-source.mts`.
- By hand under Electron: `DOCKVAULT_SMOKE=1` and the tray self-test. See
  [scripts-and-build.md](../scripts-and-build.md#9-tests).
