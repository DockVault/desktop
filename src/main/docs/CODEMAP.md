# src/main Code Map

## Overview

`src/main` is the **Electron main process** for DockVault. It orchestrates the desktop application's lifecycle, manages windows, handles IPC, runs background sync, and serves as the security boundary between the renderer and system resources.

---

## Core Responsibilities

| Category               | Responsibility                                                        |
| ---------------------- | --------------------------------------------------------------------- |
| **App Lifecycle**      | Boot sequence, single-instance, tray-resident, window management      |
| **Security**           | CSP enforcement, sandboxed windows, hardened sessions, key protection |
| **Sync Orchestration** | Background daemon supervision, scheduler coordination, vault status   |
| **Device Management**  | Registration, grants, migration, refresh, secret storage              |
| **UI Rendering**       | Wizard, manage, status, troubleshoot views                            |
| **Network**            | Server probe, config, connection management                           |

---

## Module Architecture

### Entry Point: `index.ts`

`index.ts` runs the startup: the portable data folder, the single-instance lock, `boot()`, `registerIpc()` and the
application menu. Nothing imports it.

The Electron wiring for each area lives in its own file. These files import each other, so every call between them
happens inside a function, never while a module loads. State that several of them share is in `core/app-state.ts`.

| File                           | What it wires                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `core/shell-constants.ts`      | File paths, page names, the UI partition, and the smoke and tray self-test flags |
| `core/dialogs.ts`              | Message and folder dialogs, attached to the main window while it is open         |
| `core/main-io.ts`              | Saved sync settings, the account token, the online check, the shared JSON client |
| `core/main-window.ts`          | The main window, close-to-tray, saved bounds, and saving the account session     |
| `core/start-at-login.ts`       | The start-at-login choice and the tray toggle                                    |
| `core/startup-checks.ts`       | The smoke check and the tray self-test                                           |
| `network/server-switch.ts`     | The server setup screen and switching servers                                    |
| `folder/synced-folder.ts`      | Finding, marking and moving each vault's synced folder                           |
| `device/device-setup.ts`       | This computer's sync identity: setup, rotation, reset, grants, migration         |
| `sync/sync-runner.ts`          | The scheduler and its timers, vault passwords, manual syncs, enable-sync         |
| `views/tray.ts`                | The tray icon and menu, and the must-act actions                                 |
| `views/notifications.ts`       | Sync notifications and the status pushed to open windows                         |
| `views/sync-wizard-window.ts`  | The Set up sync window                                                           |
| `views/manage-window.ts`       | The Computers and sync status windows                                            |
| `views/troubleshoot-window.ts` | The Troubleshoot window                                                          |

---

## Module Groups

### 1. App Identity & Configuration

| Module             | Purpose                                                           |
| ------------------ | ----------------------------------------------------------------- |
| `app-identity.ts`  | App ID, login item name (shared with installer)                   |
| `config.ts`        | App origin, base URL, environment config                          |
| `server-config.ts` | Server host/port, SFTP credentials, env overrides                 |
| `host-name.ts`     | Hostname resolution                                               |
| `portable.ts`      | Portable mode detection                                           |
| `build-stamp.ts`   | Build version/hash                                                |
| `about.ts`         | Running build's stamp and the About box                           |
| `shell-state.ts`   | Saved window bounds and one-time offer flags                      |
| `app-state.ts`     | State the main-process modules share: windows, services and flags |

### 2. Security & Keys

| Module                   | Purpose                                 |
| ------------------------ | --------------------------------------- |
| `key-protection.ts`      | Key management, encryption/decryption   |
| `lock-state.ts`          | App lock state (locked/unlocked)        |
| `auto-lock.ts`           | Automatic locking (idle timer, suspend) |
| `csp.ts`                 | Content Security Policy builder         |
| `scheme.ts`              | Custom secure scheme registration       |
| `sftp-cred.ts`           | SFTP credential minting/cache           |
| `cred-cache.ts`          | Credential caching                      |
| `device-secret-store.ts` | Device secret storage                   |
| `token-store.ts`         | Token persistence                       |

### 3. Sync Engine

| Module                 | Purpose                                                                  |
| ---------------------- | ------------------------------------------------------------------------ |
| `sync-scheduler.ts`    | **Core scheduler** — decides WHEN to sync, global mutex for cred minting |
| `sync-status-hub.ts`   | Aggregates sync status, triggers notifications                           |
| `sync-status-model.ts` | Status computation, state transitions                                    |
| `sync-config.ts`       | Sync configuration storage                                               |
| `sync-config-store.ts` | Persistent sync config                                                   |
| `sync-vaults.ts`       | Vault enumeration                                                        |
| `sync-enable.ts`       | Enable sync wizard flow                                                  |
| `sync-wizard.ts`       | First-time sync setup UI                                                 |
| `sync-capability.ts`   | Feature capability detection                                             |

### 4. Background Daemon

| Module              | Purpose                                                 |
| ------------------- | ------------------------------------------------------- |
| `daemon-manager.ts` | **Daemon supervisor** — crash recovery, restart backoff |
| `scheduler-io.ts`   | Scheduler I/O coordination                              |

### 5. Folder Security

| Module                  | Purpose                                                  |
| ----------------------- | -------------------------------------------------------- |
| `folder-secure.ts`      | Owner-only ACL enforcement before sync                   |
| `folder-marker.ts`      | Folder identity markers                                  |
| `folder-identity.ts`    | Folder identity management                               |
| `folder-watch.ts`       | Folder filesystem watching                               |
| `folder-secure.ts`      | Secure folder classification                             |
| `folder-permissions.ts` | icacls, whoami and chmod calls behind `folder-secure.ts` |
| `relocate-copy.ts`      | Wording for a synced folder that moved or went missing   |

### 6. Device Lifecycle

| Module                    | Purpose                |
| ------------------------- | ---------------------- |
| `device-register.ts`      | Device registration    |
| `device-grant.ts`         | Grant management       |
| `device-grant-store.ts`   | Grant persistence      |
| `device-grant-resume.ts`  | Resume pending grants  |
| `device-pending-grant.ts` | Pending grant tracking |
| `device-mint.ts`          | Credential minting     |
| `device-refresh.ts`       | Identity rotation      |
| `device-migrate.ts`       | Device migration       |
| `device-enable.ts`        | Device enable flow     |
| `device-secret-store.ts`  | Device secrets         |

### 7. Views & UI

| Module                 | Purpose            |
| ---------------------- | ------------------ |
| `sync-wizard.ts`       | Setup wizard       |
| `manage-view.ts`       | Computers view     |
| `status-view.ts`       | Sync status view   |
| `troubleshoot.ts`      | Troubleshooting UI |
| `app-menu.ts`          | Application menu   |
| `tray-presentation.ts` | Tray icon/title    |

### 8. Server & Network

| Module             | Purpose                      |
| ------------------ | ---------------------------- |
| `server-probe.ts`  | Server connectivity probe    |
| `server-setup.ts`  | Server configuration wizard  |
| `server-config.ts` | Server settings              |
| `http-json.ts`     | HTTP/JSON helpers            |
| `net-errors.ts`    | Network error classification |

### 9. Self-Test & Diagnostics

| Module             | Purpose                    |
| ------------------ | -------------------------- |
| `selftest.ts`      | Boot self-test             |
| `setup-verify.ts`  | Setup verification         |
| `rclone-bundle.ts` | Rclone binary verification |
| `troubleshoot.ts`  | Troubleshooting mode       |

### 10. Utilities

| Module                  | Purpose                |
| ----------------------- | ---------------------- |
| `app-menu.ts`           | Menu bar               |
| `state-db.ts`           | State database         |
| `run-state-snapshot.ts` | Run state snapshots    |
| `manual-sync-copy.ts`   | Manual sync completion |
| `enable-copy.ts`        | Copy enable flow       |
| `relink.ts`             | Relink logic           |
| `mint-path.ts`          | Mint path selection    |
| `watch-gate.ts`         | Watch gate             |
| `lock-state.ts`         | Lock state             |
| `status-view.ts`        | Status view            |
| `vault-space.ts`        | Vault space tracking   |
| `proxy.ts`              | Proxy configuration    |
| `selftest.ts`           | Self-test              |
| `troubleshoot.ts`       | Troubleshooting        |

---

## Critical Flows

### Boot Sequence

```
app-identity → config → selftest → tray → daemon-manager → sync-config
    ↓
    ├─ If setup needed: open wizard
    ├─ If signed in: open manage/status
    └─ If no session: show server setup
```

### Sync Flow

```
sync-scheduler (global mutex)
    ↓
folder-secure (owner-only ACL)
    ↓
device-mint / cred-cache (credential)
    ↓
daemon (background sync)
    ↓
sync-status-hub → notifications
```

### Device Registration

```
device-register → device-grant → device-grant-store
    ↓
device-mint (credential)
    ↓
device-refresh (rotation)
```

---

## Key Invariants

1. **Global Mutex**: Only ONE credential minting operation at a time (across ALL vaults)
2. **Fail-Closed**: If ANY precondition fails, sync does NOT proceed
3. **Owner-Only ACL**: Folders must be secured BEFORE sync
4. **Daemon Supervision**: Crashed daemons auto-restart with backoff
5. **Key Handoff**: OS key never in child process (only parent→daemon once)
6. **No Network in Main**: Network calls go through scheduler/probe, not direct

---

## IPC Channels (index.ts registerIpc)

| Source Page      | Purpose                  |
| ---------------- | ------------------------ |
| `fromSetupPage`  | Server setup actions     |
| `fromWizardPage` | Sync wizard interactions |
| `fromManagePage` | Computer management      |
| `fromStatusPage` | Sync status updates      |
| `fromShellPage`  | Shell commands           |

---

## Missing Exports (if any)

All modules in `src/main` export their main classes/functions via destructuring in `index.ts`. No dedicated `types.ts` file needed — types are inline in the implementation.

---

## File Organization

```
src/main/
├─ index.ts                    # Entry point, wires everything together
├─ docs/                       # This codemap
├─ *.ts                        # All modules grouped by responsibility
└─ preload/                    # Separate (renderer ↔ main bridge)
```

---

## TypeScript Status

- All modules use inline types (no separate types.ts)
- Function parameters are properly typed
- No `any` types in critical paths
- Classes export named exports (e.g., `class SyncStatusHub`)
