# Daemon Folder Codemap

## Module Architecture

```
src/daemon/
│
├── index.ts                    ← MAIN ENTRY POINT (191 lines)
│   └── runVaultSync()         ← Single dispatch for all sync operations
│
├── types.ts                    ← MISSING (should be created)
│   └── [Expected: type definitions]
│
├── sync-engine.ts             ← Bidirectional sync core (98 symbols)
│   ├── runBisync()            ← Core bisync execution
│   ├── buildBisyncArgs()      ← Command-line arg builder
│   ├── carryListings()        ← Listing state persistence
│   └── credPrepareOutcome()   ← Credential failure mapping
│
├── rclone-runner.ts           ← Process executor (71 symbols)
│   ├── RcloneRunner           ← Main class
│   │   ├── _launch()          ← Spawns rclone process
│   │   ├── run()              ← Executes command
│   │   ├── version()          ← Gets rclone version
│   │   └── obscure()          ← Hides stdin
│   └── BoundedOutput          ← Limits stdout/stderr
│
├── sync-run.ts                ← Run coordinator (372 lines)
│   └── runVaultSync()         ← DELEGATES TO helper (export missing)
│
├── helper-sub.ts              ← Credential sub-reason (14 lines)
│   └── deriveCredSub()        ← Maps errors to bounded reasons (export missing)
│
├── rclone-log.ts              ← Log parser (212 lines)
│   ├── parseLogRecord()       ← Parses structured JSON logs
│   ├── isVerdictLevel()       ← Checks if level = error|critical|alert|emergency (export missing)
│   ├── recordLine()           ← Formats record for signatures
│   └── [many helpers]
│
├── bisync-outcome.ts          ← Outcome classifier (165 symbols)
│   ├── classifyBisyncOutcome() ← Main classifier
│   ├── classifyConnectionFailure() ← Connection error detection
│   ├── RESULT                 ← Enum: OK, RESYNC_OK, CONFLICT_KEEP_BOTH, etc.
│   └── [signal detectors]
│
├── resync-zeroloss.ts         ← Zero-loss repair (209 lines)
│   ├── zeroLossResync()       ← Main repair function
│   ├── parseLsf()             ← Parses server listing
│   └── parseCheckDiffering()  ← Compares file contents
│
├── resync-plan.ts             ← Preservation planner (64 lines)
│   └── planPreservation()     ← Plans local preservation copies
│
├── keepboth-name.ts           ← Name generator (70 lines)
│   └── keepBothName()         ← Generates "(conflicting copy from...)" names
│
├── ephemeral-config.ts        ← Temp config handler (122 lines)
│   ├── withEphemeralConfig()  ← Creates temp rclone config
│   ├── rewriteEphemeralConfig() ← Refreshes config mid-run
│   └── sweepStaleConfigs()    ← Cleans crash orphans
│
└── stats-parse.ts             ← Progress parser (91 symbols)
    ├── StatsStderrParser      ← Streaming parser class
    ├── counts()               ← Returns aggregate stats
    ├── records()              ← Returns structured records
    └── [helpers for parsing]
```

## Data Flow

```
User initiates sync
    │
    ▼
index.ts:runVaultSync()
    │ (dispatches based on resync flag)
    │
    ├─→ resync-zeroloss.ts:zeroLossResync()
    │   ├── ephemeral-config.ts:withEphemeralConfig()
    │   ├── rclone-runner.ts:RcloneRunner.run()
    │   ├── bisync-outcome.ts:classifyBisyncOutcome()
    │   └── resync-plan.ts:planPreservation()
    │
    └─→ sync-engine.ts:runBisync()
        ├── rclone-runner.ts:RcloneRunner.run()
        ├── stats-parse.ts:StatsStderrParser
        └── bisync-outcome.ts:classifyBisyncOutcome()
```

## Key Interfaces

### Sync Result (shared across modules)

```typescript
{
  ran: boolean;
  result: string;           // e.g., "OK", "CONFLICT_KEEP_BOTH"
  resyncRequired: boolean;
  needsAttention: boolean;
  code?: number;
  preserved?: number;       // zero-loss resync only
  detail?: string;
  atUtc?: number;
}
```

### Bisync Options

```typescript
{
  runner: RcloneRunner;
  db: object|null;
  vault: string;
  local: string;
  remote: string;           // "vault:<name>"
  workdir: string;
  config: string;
  resync?: boolean;
  prepareCred?: () => Promise<{ok: boolean, reason?: string}>;
  onProgress?: (stats: {files, bytes, filesTotal, bytesTotal, percent}) => void;
  now?: () => number;
  timeoutMs?: number;
}
```

## ⚠️ Missing Exports

| File               | Missing Export   | Line |
| ------------------ | ---------------- | ---- |
| `rclone-log.ts`    | `isVerdictLevel` | 207  |
| `rclone-log.ts`    | `recordLine`     | 196  |
| `rclone-runner.ts` | `RcloneRunner`   | 128+ |
| `helper-sub.ts`    | `deriveCredSub`  | 9    |
| `sync-run.ts`      | `runVaultSync`   | 26+  |
| `types.ts`         | **FILE MISSING** | -    |

## Safety Invariants

1. **Never bare `--resync`** - All resynces go through zero-loss path
2. **Fail-closed enumeration** - Missing files = throw, never proceed
3. **Exclusive-create preservation** - `O_EXCL` prevents clobbering
4. **Path-contained** - Preserved copies stay within target dir
5. **Single-use credentials** - Each process gets fresh credential
6. **Bounded output** - Stdout/stderr limited to prevent memory exhaustion

## Module Dependencies

```
sync-engine.ts
  ├── rclone-runner.ts
  ├── bisync-outcome.ts
  └── stats-parse.ts

rclone-runner.ts
  └── [none - standalone]

bisync-outcome.ts
  └── [none - standalone]

resync-zeroloss.ts
  ├── sync-engine.ts
  ├── resync-plan.ts
  ├── keepboth-name.ts
  ├── bisync-outcome.ts
  └── ephemeral-config.ts

resync-plan.ts
  └── keepboth-name.ts

keepboth-name.ts
  └── [standalone utility]

ephemeral-config.ts
  └── [standalone utility]

rclone-log.ts
  └── [standalone utility]

stats-parse.ts
  └── [standalone utility]

helper-sub.ts
  └── [standalone utility]
```

## Summary

The daemon folder implements a **safe, bounded bidirectional sync** system with:

- **Core sync engine** (`sync-engine.ts`) for normal operations
- **Zero-loss repair** (`resync-zeroloss.ts`) for data recovery
- **Process execution** (`rclone-runner.ts`) with output limits
- **Outcome classification** (`bisync-outcome.ts`, `rclone-log.ts`)
- **Credential management** (`helper-sub.ts`, `ephemeral-config.ts`)
- **Stats parsing** (`stats-parse.ts`) for progress tracking

### Action Needed

1. Create `src/daemon/types.ts` with proper type definitions
2. Update all module exports to match the codemap
3. Add type annotations to functions accepting raw `any` parameters
