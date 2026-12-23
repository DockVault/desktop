# Code structure

How the code in `src` is organised, which way the dependencies run, and the patterns the modules follow.
The [overview](README.md) has the picture. This page has the rules and the reasons.

## Contents

1. [The four parts and what they may import](#1-the-four-parts-and-what-they-may-import)
2. [How the TypeScript is compiled](#2-how-the-typescript-is-compiled)
3. [Inside `src/main`: three kinds of module](#3-inside-srcmain-three-kinds-of-module)
4. [The wiring files and their import cycles](#4-the-wiring-files-and-their-import-cycles)
5. [Shared state](#5-shared-state)
6. [The IPC boundary](#6-the-ipc-boundary)
7. [Patterns that every module follows](#7-patterns-that-every-module-follows)
8. [Where new code goes](#8-where-new-code-goes)

## 1. The four parts and what they may import

```text
src/renderer ──(types only)──► src/preload/types.ts ◄──(types only)── src/main
                                       ▲                                 │  ▲
                                       │                      (types)    │  │ (state-db, a value)
                                  src/preload/index.ts                   ▼  │
                                                                   src/daemon/protocol.ts
                                                                           ▲
                                                                       src/daemon
```

| From           | May import                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `src/renderer` | Nothing at run time. A page is a plain script. It names a type with `import('../preload/types').Name`.    |
| `src/preload`  | `electron` and its own `types.ts`.                                                                        |
| `src/main`     | Everything in `src/main`, the types in `src/preload/types.ts`, and the types in `src/daemon/protocol.ts`. |
| `src/daemon`   | Node, its own files, and `src/main/utils/state-db.ts`.                                                    |

The last row is the one exception to a clean split. The encrypted state database lives in
`src/main/utils/state-db.ts`, and the daemon opens it. The main process never opens it. It only reads the
daemon's summary of it. Moving `state-db.ts` into `src/daemon` would make the folders independent. It
would be a rename, and nothing else depends on its place.

Both messaging contracts are types only. `src/preload/types.ts` and `src/daemon/protocol.ts` produce no
code, so each side still checks everything it receives. A type that says a field is a string does not make
it one at run time.

## 2. How the TypeScript is compiled

Two TypeScript projects compile `src`, and `scripts/build.mts` runs them in this order.

1. `src/renderer/tsconfig.json` compiles the pages and `preload/types.ts`. It targets the browser: module
   `ES2022`, the `DOM` library, no Node types.
2. `tsconfig.build.json` compiles `main`, `preload` and `daemon`. It targets Node: module `NodeNext`, and
   the package is `"type": "commonjs"`, so the output is CommonJS. It excludes `src/renderer`.

`preload/types.ts` is in both projects. The second run overwrites the first copy, so `built` keeps the
CommonJS one that main needs. The `.html` pages are copied as they are. `npm run typecheck` runs both
projects with `--noEmit`.

The output keeps the shape of `src`, so a path a module works out from its own location, such as
`../../vendor`, means the same thing in `src` and in `built`.

## 3. Inside `src/main`: three kinds of module

Every module in `src/main` is one of three kinds. Knowing which kind a file is tells you how to change it
and how to test it. Only the second and third kind import `electron` at run time. That is 20 files, and
the rest use it for types or not at all.

**Pure modules take their effects as arguments.** They hold the rules, the order of steps and the
decisions. They take an object of functions, usually called `io`, for everything that touches the
operating system, the network or Electron, and they return plain values. Examples:

| Module                      | What it decides                                       | Effects it takes                                    |
| --------------------------- | ----------------------------------------------------- | --------------------------------------------------- |
| `sync/sync-scheduler.ts`    | When and whether a vault syncs                        | `SchedulerIo`: credentials, daemon, folder checks   |
| `sync/sync-wizard.ts`       | The questions of the setup wizard and their order     | `SyncWizardIo`: dialogs, folder picker, registering |
| `sync/sync-enable.ts`       | The safety order of enabling one vault                | `EnableFlowIo`                                      |
| `device/device-enable.ts`   | Register this computer, grant a vault, switch servers | `DeviceSetupIo`                                     |
| `views/manage-view.ts`      | The Computers model and the actions                   | `ManageViewIo`                                      |
| `views/troubleshoot.ts`     | The checks and their wording                          | `TroubleshootIo`                                    |
| `views/vault-notices.ts`    | Which call and message notices show, and their words  | `NoticeDeps`: show, close, flash, window, lock      |
| `network/server-setup.ts`   | What the setup screen may know and what may be saved  | probes and writers                                  |
| `sync/sync-status-model.ts` | One honest status from many signals                   | none, it is a function                              |

A pure module imports `electron` only for types, or not at all, and it never imports a wiring file. The
tests exercise it without a window and without a network.

**Electron-bound services are small modules that wrap one Electron feature.** There are four:

| File                    | What it wraps                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------- |
| `ipc/daemon-manager.ts` | `utilityProcess`: forks the daemon, restarts it with a backoff, and speaks its protocol |
| `network/scheme.ts`     | `protocol`: the `dockvault://` scheme and its responder                                 |
| `core/shell-state.ts`   | A small file in the data folder: window bounds and which one-time offers were shown     |
| `core/about.ts`         | The About dialog and the app's own package metadata                                     |

They have no `io` argument. The parts of them that need no Electron are tested directly, and the rest is covered by the Electron functional checks.

**Wiring files connect the pure modules to the real world.** They are the third kind. They create the `io` objects, hold the window
instances and call Electron. After the split of `index.ts` they are these files:

| File                           | What it wires                                                             |
| ------------------------------ | ------------------------------------------------------------------------- |
| `index.ts`                     | Startup, `boot()`, `registerIpc()`, the application menu                  |
| `core/shell-constants.ts`      | File paths, page names, the UI partition, the test flags                  |
| `core/dialogs.ts`              | Message and folder dialogs, attached to the main window when it is open   |
| `core/main-io.ts`              | Saved sync settings, the account token, the online check, the JSON client |
| `core/main-window.ts`          | The main window, close-to-tray, saved bounds, the account session capture |
| `core/start-at-login.ts`       | The start-at-login choice and the tray switch                             |
| `core/startup-checks.ts`       | The smoke check and the tray self-test                                    |
| `network/server-switch.ts`     | The setup screen and switching servers                                    |
| `folder/synced-folder.ts`      | Finding, marking and moving each synced folder                            |
| `device/device-setup.ts`       | This computer's identity: set-up, rotation, reset, grants, migration      |
| `sync/sync-runner.ts`          | The scheduler, its timers, vault passwords, manual syncs, enable-sync     |
| `views/tray.ts`                | The tray icon and menu and what each must-act item does                   |
| `views/notifications.ts`       | Operating system notifications and the status pushed to open windows      |
| `views/sync-wizard-window.ts`  | The Set up sync window                                                    |
| `views/manage-window.ts`       | The Computers window and the sync status window                           |
| `views/troubleshoot-window.ts` | The Troubleshoot window                                                   |
| `views/vault-notice-wiring.ts` | Call and message notices, the taskbar flash, whether a call is going on   |

The wording of what a person reads sits in pure modules next to the wiring: `views/tray-presentation.ts`,
`sync/enable-copy.ts`, `sync/manual-sync-copy.ts` and `folder/relocate-copy.ts`. They return strings from
facts, so a test can check every sentence.

## 4. The wiring files and their import cycles

The wiring files import each other. For example `views/tray.ts` opens windows from `views/manage-window.ts`,
and `views/manage-window.ts` refreshes the tray from `views/tray.ts`. A check of the import graph finds 21
cycles among them. Pure modules never import a wiring file, so the cycles stay inside this group.

This works because of one rule: **no wiring file uses another wiring file's value while it loads.** Every
call between them happens inside a function that runs later, after all the modules have loaded. The only
code that runs at load time is in `index.ts` (the portable data folder, the scheme registration, the
single-instance lock and the `app.on` handlers) and one line in `core/main-io.ts` that builds the JSON
client from `electron`'s `net`.

Keep that rule when you add code. A constant that one wiring file reads from another at load time can
come out `undefined`, because the other file has not finished loading. If a value is needed at load
time, put it in `core/shell-constants.ts` or `core/app-state.ts`, which import no other wiring file.

Breaking the cycles for good would mean routing the calls through a small registry or event object in
`app-state.ts`, so that `tray.ts` says "refresh" without importing the module that does it. That is a
possible later change. Nothing needs it today.

## 5. Shared state

State that more than one wiring file reads or writes is in one object, `appState`, in
`core/app-state.ts`. It holds the open windows, the tray, the services that `boot()` creates (daemon,
status hub, scheduler, lock state, credential cache, folder watcher) and the flags one part sets and
another reads.

- Read fields where you use them. Do not copy a field into a local and use it after an `await`, because
  another part may have changed it.
- Services start as `null` and stay `null` when `boot()` does not create them: with no secure store, or in
  a smoke run. Every reader allows for `null`.
- A value that only one module uses stays private to that module, as a `let` next to its functions.
  `core/main-window.ts` does this with `hadAccountSession`, and `sync/sync-runner.ts` with the timers.

`core/app-state.ts` also holds the start-up `status` that the smoke check reports.

## 6. The IPC boundary

Every page-to-main call goes through `registerIpc()` in `index.ts`. Each window has its own sender
check, built with `serverSetupMod.isTrustedSetupSender`:

| Check                  | Window it accepts       | Page it accepts     |
| ---------------------- | ----------------------- | ------------------- |
| `fromSetupPage`        | the main window         | `server-setup.html` |
| `fromWizardPage`       | the wizard window       | `sync-wizard.html`  |
| `fromManagePage`       | the Computers window    | `manage.html`       |
| `fromStatusPage`       | the sync status window  | `status.html`       |
| `fromTroubleshootPage` | the Troubleshoot window | `troubleshoot.html` |
| `isVaultPageSender`    | the main window         | the vault page      |

A message passes only when three things match: the sender is that window's `webContents`, the sender
frame is the window's main frame, and the frame's URL is exactly `dockvault://app/__dv_shell__/<page>`.
The vault's own interface runs at a different path of the same origin, so it fails all three checks.
`isVaultPageSender` is the one gate for the vault page: it accepts the main window's main frame at
`dockvault://app/` or `/index.html`, and only for `dockvault:vault.notice` and `dockvault:vault.in-call`. The
shell serves `__dv_shell__` from its own files before the proxy is consulted, so the server cannot
supply content there.

A handler that fails the check answers with a refusal value, such as `null` or `false`, and does nothing.
`dockvault:app.info` and `dockvault:sync.status` have no gate. They return facts only, and
`app.info` adds the build details only for a shell page.

## 7. Patterns that every module follows

- **Fail closed.** When a fact is unknown, the module takes the safe answer. An unreadable store is not
  "empty", an unknown lock state is "locked", and a failed refresh of the run states is "not fresh", not
  "never ran".
- **Typed results, never raw errors.** A function returns a small object such as `{ ok: false, reason }`
  with a reason from a fixed list. Raw messages, paths and tokens do not cross a module boundary, the
  preload, or the daemon channel.
- **Secrets stay in the part that needs them.** The account token stays in main. A vault password is held
  briefly and is never given to the daemon or rclone. The device secret is read, used and set to `null`
  in the same function.
- **Each run decides its credential path once.** `sync/mint-path.ts` fixes the path for a run and keeps
  it until the run ends.
- **Single flight.** `appState.syncFlowBusy` allows one set-up or stop-sync flow at a time. The scheduler
  runs one vault at a time. The daemon refuses a second run while one is in flight.
- **Best effort around the edges.** A notification that cannot be shown, a hidden file that cannot be
  hidden or a log line that cannot be written never stops the work it sits beside. These are written as
  `catch { /* best-effort */ }`.

## 8. Where new code goes

| You are adding                                    | Put it in                                                                               |
| ------------------------------------------------- | --------------------------------------------------------------------------------------- |
| A rule, a decision or a sequence of steps         | A pure module in the folder for its area, taking an `io` object                         |
| The words a person reads                          | A copy module beside it, returning strings from facts                                   |
| The call that makes a rule act on the real system | The wiring file for that area                                                           |
| A new window                                      | A `views/<name>-window.ts`, a page in `src/renderer`, a sender check in `registerIpc()` |
| A new page-to-main message                        | `src/preload/types.ts`, `src/preload/index.ts`, then the handler in `registerIpc()`     |
| A new daemon message                              | `src/daemon/protocol.ts`, `src/daemon/index.ts`, then `ipc/daemon-manager.ts`           |
| State that two wiring files share                 | A field on `appState`                                                                   |

A new page-to-main message needs all four edits, in that order. The types come first because a channel
that is not in `IpcRequests` does not compile in the preload.
