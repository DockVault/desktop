# DockVault Desktop architecture

This folder explains how the code in `src` fits together, how the build and the scripts work, and what
the code does from the moment a person clicks something to the moment a process acts on it.

## Table of contents

1. [Overview of the code](#1-overview-of-the-code)
   1. [The four parts of `src`](#11-the-four-parts-of-src)
   2. [How the parts talk to each other](#12-how-the-parts-talk-to-each-other)
   3. [Inside `src/main`](#13-inside-srcmain)
   4. [Scripts, build and tests](#14-scripts-build-and-tests)
2. [Overview of the workflows](#2-overview-of-the-workflows)
3. [The workflows, one page each](#3-the-workflows-one-page-each)
4. [Reference pages](#4-reference-pages)

## 1. Overview of the code

DockVault Desktop is an Electron app that lives in the system tray. It shows the vault's own web
interface in a window, and it syncs Standard vaults to a local folder with a bundled copy of rclone.
Everything is TypeScript. `scripts/build.mts` compiles `src` into `built`, and `built` is what Electron
runs, what the tests load and what the installers ship.

### 1.1 The four parts of `src`

| Folder         | What it is                                                                                                                                                                            | Process                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `src/main`     | The Electron main process. It owns the keychain, every window, the tray, the network, the lock state and the sync scheduler. About 70 modules in nine folders, plus `index.ts`.       | Main process                             |
| `src/preload`  | One script, `index.ts`, that exposes `window.dockvault` to pages through `contextBridge`, and `types.ts`, which lists every message between a page and main.                          | Runs inside each window, before the page |
| `src/renderer` | DockVault's own pages: server setup, the sync wizard, Computers, sync status, Troubleshoot, and the self-test failure page. Plain browser scripts with no imports and no Node access. | Renderer process, one per window         |
| `src/daemon`   | The sync daemon. It runs rclone, parses what rclone says and keeps the sync state database. It has no Electron APIs.                                                                  | A utility child process that main forks  |

Two more folders hold code that the app uses:

- `vendor/vault` is the vault's web interface, a git submodule pinned to a release. It is read-only here.
  Main serves it to the main window, and it is not part of `src`.
- `build/` holds the installer resources: the icon, the macOS entitlements, the Windows installer
  script and `rclone.json`, which pins the rclone release and its hashes.

The main window shows the vault's own interface from `vendor/vault`. Every other window shows one of the
pages in `src/renderer`. Both kinds load the same preload script.

### 1.2 How the parts talk to each other

```text
   vault web UI (vendor/vault)         shell pages (src/renderer)
          │  fetch to dockvault://app          │  window.dockvault.*
          │                                    │
          ▼                                    ▼
   network/scheme.ts ──► proxy            preload/index.ts  (contextBridge)
   (serves files, forwards API)                │  ipcRenderer.invoke / on
          │                                    ▼
          │                         main: ipcMain.handle in index.ts
          │                         (one sender gate per page)
          ▼                                    │
   the DockVault server  ◄────────── main modules (area files, views, sync, device)
                                               │  parentPort messages
                                               ▼
                                     src/daemon  ──►  rclone (one-shot child)
                                                          │ SFTP
                                                          ▼
                                                  the DockVault server
```

- **Page to main.** A page calls a method on `window.dockvault`. The preload sends one fixed channel name
  with `ipcRenderer.invoke`. Main answers in `registerIpc()` in `src/main/index.ts`, and only after a
  sender check that names the window and the page the message must come from. The channel list and the
  shape of each message are in `src/preload/types.ts`.
- **Main to page.** Main sends `dockvault:evt:<name>` events to the windows that listen. There are five:
  `deeplink`, `lockstate`, `syncstatus`, `wizard` and `manage`.
- **Main to the vault interface.** The main window loads `dockvault://app/`. `network/scheme.ts` serves
  the interface files from `vendor/vault/static` and forwards every other path to the configured server
  through `network/proxy.ts`.
- **Main to the daemon.** `ipc/daemon-manager.ts` forks the daemon and exchanges typed messages over its
  private parent port. The messages are listed in `src/daemon/protocol.ts`. The daemon gets one scoped,
  single-use SFTP credential per run and the database key once at startup. It never sees the account
  session.
- **Daemon to rclone.** The daemon starts rclone as a one-shot child process for each operation. There is
  no resident rclone and no control port.

The rules that make this safe are the same everywhere. A secret goes in and never comes out through the
preload. A page names a choice and main decides what to do with it. The daemon replies with typed facts,
never raw output, paths or credentials.

### 1.3 Inside `src/main`

`index.ts` runs the startup. The other files sit in folders by area of concern. A folder is a group of
modules that change together, not a layer, so dependencies run across folders. The detail, and the rules
that keep it manageable, are in [code-structure.md](code-structure.md).

| Folder      | What it holds                                                                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/`     | App identity, build stamp, portable mode, shared state (`app-state.ts`), the main window, dialogs, start at login, startup self-checks.                   |
| `security/` | The lock state, the automatic lock triggers, key protection, the boot self-test, the content security policy, the credential cache, the application menu. |
| `network/`  | The `dockvault://` scheme, the API proxy, the JSON client, the server setting, server and SFTP probes, the SFTP credential mint, switching servers.       |
| `device/`   | This computer's sync identity: registering it, storing its secret, granting vaults to it, minting credentials with it, rotating it, moving old set-ups.   |
| `sync/`     | The scheduler, the status model and hub, the wizard and enable flow, the sync configuration, the choice between the device and account credential path.   |
| `folder/`   | Marking a synced folder, finding it again when it moves, making it owner-only, watching it for changes.                                                   |
| `views/`    | The tray and its text, notifications, and one module per window: wizard, Computers, sync status, Troubleshoot.                                            |
| `ipc/`      | The daemon manager, which supervises the daemon, and the scheduler's testable input and output.                                                           |
| `utils/`    | Small shared pieces: the encrypted state database, the account token store, the login item, the rclone locator, vault space.                              |

### 1.4 Scripts, build and tests

- `scripts/` holds the tools that build, package and try the app. They are TypeScript files that Node runs
  directly. [scripts-and-build.md](scripts-and-build.md) explains each one, the build, the packaging, the
  pinned rclone and the CI workflows.
- `test/` holds the tests. Most run under `node --test` against the compiled code in `built`. The files
  that end in `-check.mts` are functional checks that run under Electron by hand. The same page lists them.

## 2. Overview of the workflows

A workflow here is something a person starts, or a timer starts, that crosses more than one module. Each
row links to a page with the control flow at code level.

| Workflow                                                                         | Starts with                                      | Main files                                                                                             |
| -------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| [Startup and shutdown](workflows/startup-and-shutdown.md)                        | Launching the app                                | `index.ts`, `core/portable.ts`, `core/main-window.ts`, `ipc/daemon-manager.ts`                         |
| [The vault interface and the account session](workflows/vault-ui-and-session.md) | Opening the main window, signing in              | `network/scheme.ts`, `network/proxy.ts`, `core/main-window.ts`, `utils/token-store.ts`                 |
| [Lock and unlock](workflows/lock-and-unlock.md)                                  | Idle time, sleep, screen lock, Lock now          | `security/lock-state.ts`, `security/auto-lock.ts`, `views/tray.ts`                                     |
| [Server setup and switching](workflows/server-setup.md)                          | First launch, Change server in the tray          | `network/server-setup.ts`, `core/setup-verify.ts`, `network/server-switch.ts`                          |
| [Setting up sync](workflows/sync-setup.md)                                       | Set up sync in the tray                          | `views/sync-wizard-window.ts`, `sync/sync-wizard.ts`, `sync/sync-enable.ts`, `device/device-enable.ts` |
| [Running a sync](workflows/running-a-sync.md)                                    | A timer, Sync now, a folder change, an unlock    | `sync/sync-runner.ts`, `sync/sync-scheduler.ts`, `ipc/daemon-manager.ts`, `src/daemon/*`               |
| [Sync status and notifications](workflows/sync-status-and-notifications.md)      | Any run event or signal change                   | `sync/sync-status-hub.ts`, `sync/sync-status-model.ts`, `views/tray.ts`, `views/notifications.ts`      |
| [This computer's sync identity](workflows/computer-identity.md)                  | A timer, a refused credential, Reset in the tray | `device/device-setup.ts`, `device/device-refresh.ts`, `device/device-secret-store.ts`                  |
| [The Computers and sync status windows](workflows/computers-window.md)           | Computers and synced folders in the tray         | `views/manage-window.ts`, `views/manage-view.ts`, `views/status-view.ts`                               |
| [Synced folders](workflows/synced-folders.md)                                    | Every sync run, a moved folder, a change on disk | `folder/synced-folder.ts`, `folder/folder-identity.ts`, `folder/folder-watch.ts`                       |
| [Troubleshoot](workflows/troubleshoot.md)                                        | Troubleshoot in the tray                         | `views/troubleshoot-window.ts`, `views/troubleshoot.ts`                                                |

## 3. The workflows, one page each

Every page has the same parts: what the person sees, where the flow starts, the control flow in numbered
steps with the file and function for each, the rules the code enforces, and the tests that cover it.

1. [Startup and shutdown](workflows/startup-and-shutdown.md)
2. [The vault interface and the account session](workflows/vault-ui-and-session.md)
3. [Lock and unlock](workflows/lock-and-unlock.md)
4. [Server setup and switching](workflows/server-setup.md)
5. [Setting up sync](workflows/sync-setup.md)
6. [Running a sync](workflows/running-a-sync.md)
7. [Sync status and notifications](workflows/sync-status-and-notifications.md)
8. [This computer's sync identity](workflows/computer-identity.md)
9. [The Computers and sync status windows](workflows/computers-window.md)
10. [Synced folders](workflows/synced-folders.md)
11. [Troubleshoot](workflows/troubleshoot.md)

## 4. Reference pages

- [code-structure.md](code-structure.md): how `src/main` is organised, which way dependencies run, and the
  patterns the modules follow.
- [scripts-and-build.md](scripts-and-build.md): the scripts, the build, packaging and signing, the pinned
  rclone, CI, the test server and the tests.

Function and file names in these pages are checked against the code at the time of writing. When a name
here no longer exists, the code changed first and the page needs the same change.
