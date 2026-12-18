/*
 * The state that several parts of the main process share: the open windows, the background services, and the
 * flags that one part sets and another reads. There is one object, and everyone reads its fields live, so do
 * not copy a field into a local and use it after an await unless you mean to keep the old value.
 *
 * A value that only one module uses stays private to that module. The services are null until boot creates
 * them, and stay null when boot does not (no secure store, or a smoke run), so a
 * reader has to allow for null.
 */

import type { BrowserWindow, Session, Tray } from 'electron';
import type { SelfTestResult } from '../security/selftest';
import type { KeyMode } from '../security/key-protection';
import type { LockEvent, LockState } from '../security/lock-state';
import type { AutoLock } from '../security/auto-lock';
import type { CredCache } from '../security/cred-cache';
import type { DaemonManager } from '../ipc/daemon-manager';
import type { BundledRclone } from '../utils/rclone-bundle';
import type { SyncStatusHub } from '../sync/sync-status-hub';
import type { SyncScheduler } from '../sync/sync-scheduler';
import type { createFolderWatch } from '../folder/folder-watch';

/** The account session as the vault's own interface keeps it in localStorage. Only the bearer is secret. */
export interface SessionBundle {
  authToken?: string;
  currentUser?: string;
  userPermissions?: string;
  isScopedTemp?: string;
}

export interface AppState {
  // --- Windows and tray ---
  mainWindow: BrowserWindow | null;
  wizardWindow: BrowserWindow | null;
  manageWindow: BrowserWindow | null;
  statusWindow: BrowserWindow | null;
  troubleshootWindow: BrowserWindow | null;
  tray: Tray | null;
  trayAvailable: boolean;
  /** Set on a real quit, so closing the window does not turn into close-to-tray. */
  isQuitting: boolean;
  /** Whether this is a portable run, with its own data folder. Set once at startup, before anything reads it. */
  isPortable: boolean;

  // --- Session and security ---
  /** The in-memory session every window of the vault's interface runs on. */
  uiSession: Session | null;
  /**
   * The account session bundle the shell restores on a fresh launch (loaded from the encrypted store). The
   * UI's own boot check validates it against the server again.
   */
  sessionBundle: SessionBundle | null;
  /** The OS key-protection posture: 'A' software / 'B' hardware / 'C' none (refuse). */
  keyMode: KeyMode | null;
  /** Cached for the process lifetime; not re-run per window. */
  bootSelfTest: SelfTestResult | null;
  /** The single source of truth for lock state (main-owned). */
  lockState: LockState | null;
  /** The lock machine's last phase; only the transients colour the glance (see effectiveLockPhase). */
  lockPhase: LockEvent | null;
  /** The automatic lock triggers (idle timer + OS suspend/screen-lock). */
  autoLock: AutoLock | null;
  /** Per-vault SFTP credential cache (mint via the account session, send to the daemon). */
  credCache: CredCache | null;

  // --- Sync ---
  /** The supervised background sync daemon (a forked utility child). */
  daemon: DaemonManager | null;
  /** The pinned rclone; `version` is the pin shown for a helper version-mismatch. */
  rcloneCfg: BundledRclone | null;
  /** The main-owned computed sync status (feeds the tray, notifications, channel). */
  syncHub: SyncStatusHub | null;
  /** The background scheduler (decides when/whether each vault syncs). */
  syncScheduler: SyncScheduler | null;
  /** Near-live sync: a watcher per synced folder, feeding routine requests to the scheduler. */
  folderWatch: ReturnType<typeof createFolderWatch> | null;
  /** Single-flight guard: one enable/stop-sync flow at a time (no dialog races). */
  syncFlowBusy: boolean;
  /**
   * The vaultId whose manual-completion toast is guaranteed to fire in the CURRENT onEvent callback — set for
   * exactly that synchronous window so notifyMustAct can drop the redundant hub toast for the same event
   * without ever silencing a must-act raised outside a press's terminal event.
   */
  manualHookPending: string | null;

  // --- This computer's sync identity ---
  /**
   * Set when a rotation's answer was lost (the refresh refused the held secret as retired, or the server rotated
   * but the new secret could not be kept here): the identity is STALE — presenting it past the server's grace
   * would suspend this computer, so the mint path refuses with the server's own literal until the computer is set
   * up again. The durable record is the store's stale MARKER (markDeviceSecretStale), read back with the identity
   * after a restart; this flag is the in-process fallback for a marker that could not be written.
   */
  deviceIdentityStale: boolean;
  /** A rotation is in flight, so a second one must not start. */
  deviceRefreshBusy: boolean;
  /** Consecutive ticks that read the identity UNREADABLE; see DEVICE_UNREADABLE_RESET_THRESHOLD. */
  deviceUnreadableStreak: number;
  /**
   * The last device-sync support answer for the CURRENT server, cached from the migration probe so the tray door
   * can be derived on every refresh without a network call. Keyed by origin so a server switch never reads a stale
   * 'ok'/'too-old'; null until the first probe (the door simply waits, like an unprobed server).
   */
  deviceMigrateSupport: { origin: string; reason: string } | null;

  // --- Server setup ---
  /** 'change' while the person is switching servers; null otherwise. */
  setupMode: 'change' | null;
}

const appState: AppState = {
  mainWindow: null,
  wizardWindow: null,
  manageWindow: null,
  statusWindow: null,
  troubleshootWindow: null,
  tray: null,
  trayAvailable: false,
  isQuitting: false,
  isPortable: false,

  uiSession: null,
  sessionBundle: null,
  keyMode: null,
  bootSelfTest: null,
  lockState: null,
  lockPhase: null,
  autoLock: null,
  credCache: null,

  daemon: null,
  rcloneCfg: null,
  syncHub: null,
  syncScheduler: null,
  folderWatch: null,
  syncFlowBusy: false,
  manualHookPending: null,

  deviceIdentityStale: false,
  deviceRefreshBusy: false,
  deviceUnreadableStreak: 0,
  deviceMigrateSupport: null,

  setupMode: null,
};

/** The page's answer to the crypto self-test. */
export interface RendererProbe {
  ok: boolean;
  code?: string;
  detail?: string;
  isSecureContext?: boolean;
}

/** What the smoke check reports about this start. */
interface StartStatus {
  mainSelfTest: SelfTestResult | null;
  rendererProbe: RendererProbe | null;
  shown: boolean;
  failCode: string | null;
  keyMode: KeyMode | null;
}

export const status: StartStatus = {
  mainSelfTest: null,
  rendererProbe: null,
  shown: false,
  failCode: null,
  keyMode: null,
};

export { appState };
