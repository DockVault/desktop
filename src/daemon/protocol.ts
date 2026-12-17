/*
 * The messages between the main process and the sync daemon, over the private parent port. The daemon's
 * header comment (index.ts) says what each one means; this file says what each one carries.
 *
 * Types only. Nothing here exists when the app runs, so each side still checks what it receives.
 * The daemon replies only with summarised, typed facts: never a credential, a raw error message or a path.
 */

import type { ProgressCounts } from './stats-parse';

/** A per-run scoped SFTP credential, handed over once and never written anywhere. */
export interface SftpCredBundle {
  host: string;
  port: number | string;
  user: string;
  password: string;
  hostKeys: string;
}

/** What to run for one vault. */
export interface SyncRunSpec {
  vault: string;
  local: string;
  /** The directory on the server, one safe segment. */
  remotePath: string;
  /** Where the folder was before it moved, so its baseline follows it. */
  movedFrom?: string;
  /** The server directory the vault used before it switched between the account and device paths. */
  remoteMovedFrom?: string;
  resync?: boolean;
}

/** Main to the daemon. */
export type ParentMessage =
  | {
      type: 'init';
      dir: string;
      /** The database key. Absent means the daemon runs without an encrypted store. */
      dbk?: Uint8Array | null;
      keyReason?: string;
      rclone?: { bin: string; version?: string | null; sha256?: string | null };
    }
  | { type: 'ping'; t: number }
  | { type: 'sync-status'; id: string }
  | { type: 'sftp-cred'; id: string; bundle?: SftpCredBundle }
  | { type: 'sftp-cred-clear'; id: string }
  | { type: 'need-sftp-cred-result'; id: string; ok?: boolean; reason?: string | null }
  | { type: 'run-state'; id: string; vaults?: unknown[] }
  | { type: 'sync-run'; id: string; spec?: Partial<SyncRunSpec> }
  | { type: 'sync-forget'; id: string; vault?: string }
  | { type: 'zk-lock'; id: string }
  | { type: 'shutdown' };

/** A vault's last run, or null when it never ran, or 'unknown' when it cannot be told. */
export type RunStateEntry = { lastResult: string; resyncRequired: boolean } | null | 'unknown';

/** The failing file's checked base name and sizes, as the daemon re-validates them before sending. */
export interface SafeDetail {
  file: string | null;
  maxBytes: number | null;
  bytes: number | null;
}

/** The daemon to main. */
export type ChildMessage =
  | { type: 'hello' }
  | { type: 'ready'; encrypted: boolean; reason?: string }
  | { type: 'pong'; t: number }
  | { type: 'sync-status'; id: string; ok: boolean; version?: string | null; sub?: string; installed?: string | null; pinned?: string | null }
  | { type: 'sftp-cred-ack'; id: string; ok: boolean; sub?: string; installed?: string | null; pinned?: string | null }
  | { type: 'need-sftp-cred'; id: string; vault: string }
  | { type: 'sync-forget-result'; id: string; ok: boolean }
  | { type: 'run-state-result'; id: string; states: Record<string, RunStateEntry> }
  | {
      type: 'sync-run-result';
      id: string;
      ok: boolean;
      ran?: boolean | undefined;
      result?: string | null | undefined;
      reason?: string | null | undefined;
      refused?: 'already-running';
      resyncRequired?: boolean | null | undefined;
      needsAttention?: boolean | undefined;
      code?: number | null | undefined;
      preserved?: number | undefined;
      detail?: SafeDetail | null;
      errorName?: string;
      errorCode?: string | null;
      errorSub?: string | null;
    }
  | ({ type: 'sync-progress'; vault: string } & ProgressCounts)
  | { type: 'zk-locked'; id: string }
  | { type: 'bye' }
  | { type: 'error'; op: string };
