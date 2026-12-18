# src Level Codemap: DockVault Desktop Architecture

## ⚠️ CRITICAL: Current Structure Has Major Organizational Issues

**See `CRITICAL_ISSUES.md` for detailed analysis**

### Current (Broken) State

```
src/
├── main/                    # ❌ 70+ files in ONE directory (CRITICAL)
│   ├── index.ts             # Entry point
│   ├── app-identity.ts      # App identity
│   ├── device-grant.ts      # Device grants (of 10+ device files)
│   ├── sync-scheduler.ts    # Scheduler
│   ├── folder-secure.ts     # Folder security
│   ├── state-db.ts          # State management (cross-cutting)
│   ├── http-json.ts         # HTTP helpers (cross-cutting)
│   ├── csp.ts               # CSP builder (cross-cutting)
│   └── ...                  # 65+ more unrelated files
├── daemon/                  # ✅ ~12 files (manageable)
├── preload/                 # ✅ 2 files
├── renderer/                # ✅ 5 files
└── scripts/                 # ✅ Utility scripts
```

### Ideal (Proposed) State

```
src/
├── main/
│   ├── index.ts                    # Entry point
│   ├── core/                       # App lifecycle
│   │   ├── app-identity.ts
│   │   ├── config.ts
│   │   ├── build-stamp.ts
│   │   ├── portable.ts
│   │   └── host-name.ts
│   ├── security/                   # Security & keys
│   │   ├── key-protection.ts
│   │   ├── lock-state.ts
│   │   ├── auto-lock.ts
│   │   ├── csp.ts
│   │   ├── sftp-cred.ts
│   │   ├── token-store.ts
│   │   └── cred-cache.ts
│   ├── device/                     # Device lifecycle
│   │   ├── device-register.ts
│   │   ├── device-grant.ts
│   │   ├── device-mint.ts
│   │   ├── device-refresh.ts
│   │   ├── device-migrate.ts
│   │   ├── device-enable.ts
│   │   └── device-http.ts
│   ├── sync/                       # Sync engine
│   │   ├── sync-scheduler.ts
│   │   ├── sync-status-hub.ts
│   │   ├── sync-config.ts
│   │   ├── sync-config-store.ts
│   │   ├── sync-vaults.ts
│   │   ├── sync-capability.ts
│   │   ├── sync-enable.ts
│   │   └── sync-wizard.ts
│   ├── daemon/                     # Background daemon
│   │   ├── daemon-manager.ts
│   │   └── scheduler-io.ts
│   ├── folder/                     # Folder security
│   │   ├── folder-secure.ts
│   │   ├── folder-identity.ts
│   │   ├── folder-marker.ts
│   │   └── folder-watch.ts
│   ├── views/                      # UI views
│   │   ├── manage-view.ts
│   │   ├── status-view.ts
│   │   ├── troubleshoot.ts
│   │   └── app-menu.ts
│   ├── network/                    # Network & server
│   │   ├── server-config.ts
│   │   ├── server-probe.ts
│   │   ├── server-setup.ts
│   │   ├── sftp-endpoint.ts
│   │   ├── sftp-probe.ts
│   │   └── http-json.ts
│   ├── utils/                      # Utilities
│   │   ├── state-db.ts
│   │   ├── proxy.ts
│   │   ├── login-item.ts
│   │   ├── watch-gate.ts
│   │   ├── enable-copy.ts
│   │   ├── manual-sync-copy.ts
│   │   ├── relink.ts
│   │   ├── mint-path.ts
│   │   ├── run-state-snapshot.ts
│   │   ├── selftest.ts
│   │   └── setup-verify.ts
│   └── docs/
├── daemon/                        # Background sync
├── preload/                       # Security boundary
└── renderer/                      # DOM rendering
```

---

## Architecture Overview (Once Reorganized)

The DockVault desktop client uses a **multi-context Electron architecture**:

### 1. Main Process (`src/main/`)

**Role**: Trusted Node.js environment, orchestration hub

| Subdirectory    | Responsibility                             | Files                 |
| --------------- | ------------------------------------------ | --------------------- |
| **Entry Point** | Boot sequence, IPC registration            | `index.ts`            |
| **Core**        | App identity, config, build metadata       | `core/` (5 files)     |
| **Security**    | Key management, CSP, lock state, secrets   | `security/` (8 files) |
| **Device**      | Registration, grants, minting, rotation    | `device/` (8 files)   |
| **Sync**        | Scheduling, status, configuration, vaults  | `sync/` (9 files)     |
| **Daemon**      | Daemon supervision, scheduler I/O          | `daemon/` (2 files)   |
| **Folder**      | ACL enforcement, folder identity, watching | `folder/` (4 files)   |
| **Views**       | Manage, status, troubleshoot, wizard views | `views/` (4 files)    |
| **Network**     | Server config, probing, SFTP, HTTP         | `network/` (6 files)  |
| **Utils**       | Various helpers and utilities              | `utils/` (13 files)   |

### 2. Preload Script (`src/preload/`)

**Role**: Security boundary - exposes `window.dockvault` API to renderers

| File       | Purpose                              |
| ---------- | ------------------------------------ |
| `index.ts` | ContextBridge API exposure           |
| `types.ts` | IPC types, event channel definitions |

### 3. Renderer Process (`src/renderer/`)

**Role**: DOM rendering for main window - receives data via `window.dockvault`

| File              | Purpose                                 |
| ----------------- | --------------------------------------- |
| `manage.ts`       | Vault list, status bars, action buttons |
| `status.ts`       | Real-time sync progress                 |
| `server-setup.ts` | Server/SFTP validation                  |
| `sync-wizard.ts`  | Setup wizard UI                         |
| `troubleshoot.ts` | Diagnostic checks                       |

### 4. Web UI (`vendor/vault/static/`)

**Role**: The vault's own web interface, shown in the main window. It comes from the pinned submodule, and `src/main/network/scheme.ts` serves it.

### 5. Daemon (`src/daemon/`)

**Role**: Background rclone sync execution

| File                  | Purpose                                |
| --------------------- | -------------------------------------- |
| `index.ts`            | Entry point, `runVaultSync()` dispatch |
| `sync-engine.ts`      | Core bidirectional sync                |
| `rclone-runner.ts`    | Process execution, output bounding     |
| `resync-zeroloss.ts`  | Zero-loss repair                       |
| `bisync-outcome.ts`   | Outcome classification                 |
| `rclone-log.ts`       | Log parsing                            |
| `stats-parse.ts`      | Progress parsing                       |
| `ephemeral-config.ts` | Temp rclone config                     |
| `resync-plan.ts`      | Preservation planning                  |
| `keepboth-name.ts`    | Conflict naming                        |

### 6. Scripts (`src/scripts/`)

**Role**: Utility scripts, cron jobs, helpers

| File       | Purpose                 |
| ---------- | ----------------------- |
| `types.ts` | Script types with JSDoc |

---

## IPC Architecture

### Channel Types

| Channel          | Direction       | Purpose              |
| ---------------- | --------------- | -------------------- |
| `app:*`          | Main → Renderer | App info, deep links |
| `lockstate`      | Main → Renderer | Lock/unlock state    |
| `server:*`       | Main ↔ Renderer | Server configuration |
| `status:*`       | Main → Renderer | Sync status updates  |
| `wizard:*`       | Main → Renderer | Setup wizard         |
| `manage:*`       | Main → Renderer | Vault management     |
| `troubleshoot:*` | Main → Renderer | Diagnostics          |

---

## Cross-Cutting Concerns

These modules are **shared utilities** used across multiple parts of the application:

| Module                      | Purpose                         | Used By                  |
| --------------------------- | ------------------------------- | ------------------------ |
| **`state-db.ts`**           | Centralized state management    | Main, Daemon, Web UI     |
| **`http-json.ts`**          | HTTP/JSON helpers               | Main, Daemon             |
| **`net-errors.ts`**         | Network error classification    | Main, Daemon             |
| **`csp.ts`**                | Content Security Policy builder | Main, Renderer           |
| **`proxy.ts`**              | Proxy configuration             | Main                     |
| **`folder-watch.ts`**       | Filesystem watching             | Main, Daemon             |
| **`run-state-snapshot.ts`** | Run state snapshots             | Main                     |
| **`device-http.ts`**        | Device HTTP communication       | Main (device operations) |

---

## Critical Flows (Once Reorganized)

### Boot Sequence

```
core/app-identity → core/config → utils/selftest → core/login-item
    ↓
    ├─ Setup needed → views/sync-wizard
    ├─ Signed in → views/manage-view / views/status-view
    └─ No session → network/server-setup
```

### Sync Flow

```
sync/sync-scheduler (global mutex)
    ↓
folder/folder-secure (owner-only ACL)
    ↓
device/device-mint / utils/cred-cache
    ↓
daemon/daemon (background sync)
    ↓
sync/sync-status-hub → notifications
```

### Device Registration

```
device/device-register → device/device-grant → device/device-grant-store
    ↓
device/device-mint (via device-http)
    ↓
device/device-refresh (rotation)
```

---

## Security Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                    SECURITY LAYERING                             │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  L1: PRELOAD (src/preload)                                      │
│  ├─ contextBridge.exposeInMainWorld("dockvault")                │
│  ├─ Validates all channel names against EVENT_CHANNELS          │
│  ├─ No secrets in IPC responses                                 │
│  └─ Type-safe callbacks via EventChannelTypes                   │
│                                                                  │
│  L2: MAIN PROCESS (src/main/)                                   │
│  ├─ Security subdirectory (key-protection, csp, lock-state)     │
│  ├─ Core subdirectory (config, app-identity)                    │
│  ├─ Device subdirectory (device-secret-store)                   │
│  ├─ Folder subdirectory (folder-secure)                         │
│  ├─ Sync subdirectory (sync-scheduler)                          │
│  └─ Utils subdirectory (proxy, watch-gate)                      │
│                                                                  │
│  L3: RENDERER (src/renderer)                                    │
│  ├─ textContent only (no innerHTML)                             │
│  ├─ No direct filesystem access                                 │
│  └─ Can only use exposed window.dockvault API                   │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

---

## File Organization Summary (Proposed)

```
src/
├── main/                          # Main process (trusted Node.js)
│   ├── index.ts                   # Entry point, IPC registration
│   ├── docs/                      # Main process codemap
│   ├── core/                      # App identity & config (5 files)
│   ├── security/                  # Keys, CSP, lock state (8 files)
│   ├── device/                    # Device lifecycle (8 files)
│   ├── sync/                      # Sync engine (9 files)
│   ├── daemon/                    # Daemon supervision (2 files)
│   ├── folder/                    # Folder security (4 files)
│   ├── views/                     # UI views (4 files)
│   ├── network/                   # Server & network (6 files)
│   └── utils/                     # Utilities (13 files)
│
├── preload/                       # Security boundary (contextBridge)
│   ├── index.ts                   # Exposes window.dockvault API
│   ├── types.ts                   # IPC response types
│   └── docs/                      # Preload codemap
│
├── renderer/                      # Main window DOM rendering
│   ├── manage.ts                  # Vault management view
│   ├── status.ts                  # Sync status view
│   ├── server-setup.ts            # Server configuration
│   ├── sync-wizard.ts             # Setup wizard
│   ├── troubleshoot.ts            # Diagnostics
│   └── docs/                      # Renderer codemap
│
├── daemon/                        # Background rclone sync
│   ├── index.ts                   # Entry point
│   ├── sync-engine.ts             # Core sync logic
│   ├── rclone-runner.ts           # Process execution
│   ├── resync-zeroloss.ts         # Zero-loss repair
│   ├── bisync-outcome.ts          # Outcome classification
│   ├── rclone-log.ts              # Log parsing
│   ├── stats-parse.ts             # Progress parsing
│   ├── ephemeral-config.ts        # Temp config
│   ├── resync-plan.ts             # Preservation planning
│   ├── keepboth-name.ts           # Conflict naming
│   └── docs/                      # Daemon codemap
│
├── scripts/                       # Utility scripts
│   ├── types.ts                   # Script types
│   └── docs/                      # Scripts codemap
│
└── docs/                          # Root-level documentation
    ├── CODEMAP.md                 # This file
    └── CRITICAL_ISSUES.md         # Current structural problems
```

---

## Testing Strategy (With Proper Organization)

| Layer        | Test Approach     | Test Location                  |
| ------------ | ----------------- | ------------------------------ |
| **Core**     | Unit tests        | `src/main/core/__tests__/`     |
| **Security** | Unit tests        | `src/main/security/__tests__/` |
| **Device**   | Integration tests | `src/main/device/__tests__/`   |
| **Sync**     | Integration tests | `src/main/sync/__tests__/`     |
| **Daemon**   | E2E tests         | `src/daemon/__tests__/`        |
| **Preload**  | API tests         | `src/preload/__tests__/`       |
| **Renderer** | Functional tests  | `src/renderer/__tests__/`      |

---

## Summary

The DockVault desktop client **currently has a critical organizational flaw** in `src/main/` containing 70+ files in a single directory. This violates all principles of good software organization.

**Once reorganized** into feature-based subdirectories:

1. **Main process** will have clear feature boundaries
2. **Cross-cutting concerns** will be properly grouped
3. **Testing** will have clear boundaries
4. **Onboarding** will be significantly easier
5. **Maintenance** will be dramatically improved

**Immediate action required**: Reorganize `src/main/` into subdirectories as outlined above.

See `CRITICAL_ISSUES.md` for detailed impact analysis and migration plan.
