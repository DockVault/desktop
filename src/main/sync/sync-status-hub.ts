/*
 * The main-process owner of the live sync status. It gathers the raw signals as they change — the
 * supervised helper's lifecycle and crash-loop state, whether the app is locked, network
 * reachability, and each configured vault's last outcome and in-flight flag — folds them through the
 * one status model, and, only when the picture actually changes, hands out the computed result:
 *   - onStatus(model): the tray glance and the read-only status channel both render this. The model
 *     is cred-free by construction — it carries states, labels, and symbolic reasons, never a
 *     credential, host key, token, or any raw helper output.
 *   - onNotify(item): a single must-act notification when an unresolved item first appears (a
 *     conflict to review, a repair or sign-in that is owed, a stuck helper). De-duplicated so the
 *     same unresolved item is announced once, not on every recompute, and re-announced only if it
 *     clears and then recurs.
 *
 * The hub holds no key material and performs no IO; the scheduler feeds it outcomes and the app
 * feeds it lock/posture, keeping one source of truth that the tray, notifications, and channel share.
 */

import * as model from './sync-status-model';
import type {
  OutcomeDetail,
  SyncState,
  SyncStatus,
  TransferProgress,
  VaultCondition,
  VaultState,
} from './sync-status-model';
import type { CredentialPath } from './mint-path';
import type { DaemonManager } from '../ipc/daemon-manager';

/** The transfer numbers a helper reports. Each is checked before use. */
export interface ProgressReport {
  files?: unknown;
  filesTotal?: unknown;
  bytes?: unknown;
  bytesTotal?: unknown;
  percent?: unknown;
  transferring?: unknown;
  fileProgress?: unknown;
}

/** The supervised helper, as far as the hub listens to it. */
export type HelperEvents = Pick<DaemonManager, 'on'>;

/** Something a person has to act on. */
export type MustActItem =
  | {
      scope: 'vault';
      vault: string;
      state: SyncState;
      reason: string | null;
      detail: OutcomeDetail | null;
      retryAt: number | null;
      resyncRequired: boolean;
      sub: string | null;
      installed: string | null;
    }
  | { scope: 'daemon'; state: SyncState; reason: string }
  // The sync helper itself is not ready: one shared binary, so one item for the whole app, not one per vault.
  | {
      scope: 'helper';
      state: SyncState;
      reason: 'helper-not-ready';
      sub: string | null;
      installed: string | null;
    };

export interface StatusHubDeps {
  daemon?: HelperEvents | null;
  onStatus?: (status: SyncStatus) => void;
  onNotify?: (item: MustActItem) => void;
  onToast?: (toast: { scope: 'vault'; vault: string; kind: 'first-success' }) => void;
  now?: () => number;
  hasSecureStore?: boolean;
  locked?: boolean;
  online?: boolean;
  deviceLive?: boolean;
}

/** A completed run, as the scheduler reports it. */
export interface OutcomeReport {
  result?: string | null | undefined;
  resyncRequired?: boolean | null | undefined;
  detail?: OutcomeDetail | null | undefined;
  retryAt?: number | null | undefined;
}

/** A dispatch that was refused, paused or skipped for a lasting reason. */
export interface ConditionReport {
  state?: VaultState | undefined;
  reason?: string | null | undefined;
  sub?: string | null | undefined;
  installed?: string | null | undefined;
}

interface VaultEntry {
  running: boolean;
  transferring: boolean;
  progress: TransferProgress | null;
  lastResult: string | null;
  resyncRequired: boolean;
  condition: VaultCondition | null;
  detail: OutcomeDetail | null;
  retryAt: number | null;
  lastSyncedAt: number | null;
  everSucceeded: boolean;
  via?: CredentialPath | null;
}

// The states that require a deliberate person to act — the ones that earn a must-act notification.
const MUST_ACT = new Set<SyncState>([model.STATE.NEEDS_DECISION, model.STATE.SYNC_PROBLEM]);

class SyncStatusHub {
  private readonly _daemon: HelperEvents | null;
  private readonly _onStatus: NonNullable<StatusHubDeps['onStatus']>;
  private readonly _onNotify: NonNullable<StatusHubDeps['onNotify']>;
  private readonly _onToast: NonNullable<StatusHubDeps['onToast']>;
  private readonly _now: () => number;
  private readonly _sig: {
    hasSecureStore: boolean;
    locked: boolean;
    online: boolean;
    deviceLive: boolean;
    daemon: string;
    crashLoopLatched: boolean;
  };
  private _vaults: Map<string, VaultEntry>;
  private _lastSnapshot: string | null;
  private _activeMustAct: Set<string>;

  constructor(deps: StatusHubDeps = {}) {
    this._daemon = deps.daemon || null;
    this._onStatus = typeof deps.onStatus === 'function' ? deps.onStatus : () => {};
    this._onNotify = typeof deps.onNotify === 'function' ? deps.onNotify : () => {};
    // A single positive notification the FIRST time each vault syncs successfully this session. Distinct
    // from onNotify (which is for must-act items) — it is the only "good news" toast, and it is fired at
    // most once per vault, never on later successes.
    this._onToast = typeof deps.onToast === 'function' ? deps.onToast : () => {};
    this._now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    this._sig = {
      hasSecureStore: deps.hasSecureStore !== false,
      locked: !!deps.locked,
      online: deps.online !== false,
      deviceLive: !!deps.deviceLive,
      daemon: 'starting',
      crashLoopLatched: false,
    };
    this._vaults = new Map(); // vault -> { running, lastResult, resyncRequired }
    this._lastSnapshot = null; // serialized last-emitted model, to suppress no-op emits
    this._activeMustAct = new Set(); // must-act keys currently outstanding, for notify de-dup
    if (this._daemon && typeof this._daemon.on === 'function') this._wireDaemon(this._daemon);
  }

  private _wireDaemon(daemon: HelperEvents): void {
    daemon.on('ready', (m) => {
      const reason = m && m.reason;
      if (reason === 'db-key-unreadable' || reason === 'db-unreadable') {
        // The saved sync state EXISTS on this machine but cannot be unlocked/opened (the wrapped key won't
        // unwrap, or the database itself won't open). This is NOT a benign no-store — it is a real problem
        // the person must resolve, and it must never present as a calm 'starting' that retries every tick.
        // The store is present (it just can't be opened), so this is a sync PROBLEM, not an "unavailable"
        // (no-keychain) — force hasSecureStore true so the problem surfaces instead of reading unavailable.
        this._sig.daemon = 'init-failed';
        this._sig.hasSecureStore = true;
      } else if (m && m.encrypted === false) {
        // A benign no-store: no secure keychain backend. Nothing durable to sync => unavailable.
        this._sig.daemon = 'ready-no-store';
        this._sig.hasSecureStore = false;
      } else {
        this._sig.daemon = 'ready';
      }
      this._sig.crashLoopLatched = false;
      this._recompute();
    });
    daemon.on('exit', () => {
      this._sig.daemon = 'crashed';
      this._recompute();
    });
    daemon.on('crash-loop', () => {
      this._sig.daemon = 'crash-looped';
      this._sig.crashLoopLatched = true;
      this._recompute();
    });
    daemon.on('resume', () => {
      this._sig.daemon = 'starting';
      this._sig.crashLoopLatched = false;
      this._recompute();
    });
    daemon.on('error', () => {
      this._recompute();
    });
    // In-flight transfer progress from the helper: integers only (counts, totals, the percentage, the in-flight
    // files' percentages) for a vault, never a path. Drives the "syncing" glance so it shows only while bytes
    // actually move.
    daemon.on('sync-progress', (p) => {
      if (p && p.vault) this.recordProgress(p.vault, p);
    });
  }

  // ---- signal setters (the app + the scheduler drive these) ----
  setLocked(locked: boolean): void {
    this._sig.locked = !!locked;
    this._recompute();
  }
  setOnline(online: boolean): void {
    this._sig.online = online !== false;
    this._recompute();
  }
  // Whether this computer holds a LIVE device identity for the configured server — read by the per-vault lock
  // overlay so a device vault keeps its real state under the lock ONLY while the identity is still live (a
  // wiped/absent identity since the vault's last device run reads paused-locked, not a stale "up to date").
  setDeviceLive(live: boolean): void {
    this._sig.deviceLive = !!live;
    this._recompute();
  }
  setSecureStore(has: boolean): void {
    this._sig.hasSecureStore = has !== false;
    this._recompute();
  }

  /** Declare which vaults are configured for sync (drops any no longer configured). */
  setVaults(list: string[] | null | undefined): void {
    const next = new Map<string, VaultEntry>();
    for (const v of Array.isArray(list) ? list : []) {
      const prev = this._vaults.get(v) || {
        running: false,
        transferring: false,
        progress: null,
        lastResult: null,
        resyncRequired: false,
        condition: null,
        detail: null,
        retryAt: null,
        lastSyncedAt: null,
        everSucceeded: false,
      };
      next.set(v, prev);
    }
    this._vaults = next;
    this._recompute();
  }

  setRunning(vault: string, running: boolean, via?: CredentialPath | null): void {
    const e = this._vaults.get(vault);
    if (!e) return;
    e.running = !!running;
    // Which credential path the run in flight took ('device' | 'account'), kept through its outcome so the
    // glance can say which kind of sync last ran; a run that starts without one clears the stale value.
    if (e.running) e.via = via === 'device' || via === 'account' ? via : null;
    // Transfer motion is per-run: starting or ending a run clears any prior counts, so a fresh run begins
    // with no "syncing" motion (it surfaces only once bytes move) and a finished one trails none.
    e.transferring = false;
    e.progress = null;
    if (e.running) e.condition = null; // a run actually starting clears any prior can't-run reason
    this._recompute();
  }

  /**
   * Record in-flight transfer progress for a vault: the integers the daemon extracted from rclone's stats
   * (files + bytes transferred, their totals, rclone's percentage, how many files are in flight and the
   * percentage of each — never a path). Motion, and so the "syncing" glance, is shown ONLY when something is
   * really moving (a positive count, or a file in flight); a run that is merely scanning reports nothing and
   * keeps the vault quiet at its last real state.
   */
  recordProgress(vault: string, p: ProgressReport = {}): void {
    const e = this._vaults.get(vault);
    if (!e || !e.running) return; // only the run in flight has progress
    const num = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? v : null;
    const f = num(p.files);
    const b = num(p.bytes);
    const inFlight = num(p.transferring) || 0;
    if (!((f != null && f > 0) || (b != null && b > 0) || inFlight > 0)) return; // a zero/empty report is not motion — stay quiet
    e.transferring = true;
    e.progress = {
      files: f,
      filesTotal: num(p.filesTotal),
      bytes: b,
      bytesTotal: num(p.bytesTotal),
      percent: num(p.percent),
      transferring: inFlight,
      fileProgress: Array.isArray(p.fileProgress)
        ? (p.fileProgress as number[])
            .filter((x) => Number.isInteger(x) && x >= 0 && x <= 100)
            .slice(0, 8)
        : [],
    };
    this._recompute();
  }

  /**
   * Record a completed run's typed outcome for a vault (from the scheduler).
   *
   * `detail` (a bounded { file, maxBytes, limitBytes, freeBytes } — numbers and one checked base file name) and
   * `retryAt` (when a refused door will be tried again) are what let the human line say WHICH file, WHICH limit,
   * and HOW LONG instead of a generic "couldn't sync". They belong to THIS outcome, so they are replaced
   * wholesale every time one lands and cleared with it — a detail from a previous, different failure must never
   * trail a new one and name the wrong file.
   */
  recordOutcome(
    vault: string,
    { result, resyncRequired, detail, retryAt }: OutcomeReport = {},
  ): void {
    const e = this._vaults.get(vault);
    if (!e) return;
    e.lastResult = result != null ? result : e.lastResult;
    if (typeof resyncRequired === 'boolean') e.resyncRequired = resyncRequired;
    // The detail belongs to a RESULT, so it is replaced only when a result actually lands. The blocked latch
    // re-records `resyncRequired` on every later tick with no result of its own, and clearing the detail there
    // would quietly strip the file name and the sizes off a failure that is still exactly the one being shown
    // — the honest sentence would decay into its no-detail version a few minutes after the failure, which is
    // when a person is most likely to look.
    if (result != null) {
      e.detail = detail || null;
      e.retryAt = typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : null;
    }
    e.running = false;
    e.transferring = false; // the run is over — no motion trails it
    e.progress = null;
    e.condition = null; // a completed run supersedes any prior can't-run reason
    // Success-ONLY bookkeeping: a run counts as a success exactly when it lands the vault at "up to date"
    // (an 'ok'/'resync-ok' outcome with nothing unresolved outranking it). Reuse the one status model so
    // there is no second, drifting notion of success. A failed, blocked, or conflicted outcome stamps
    // nothing and never toasts.
    const landed = model.vaultState({
      vault,
      running: false,
      lastResult: e.lastResult,
      resyncRequired: e.resyncRequired,
      condition: null,
    });
    let firstSuccess = false;
    if (landed.state === model.STATE.UP_TO_DATE) {
      e.lastSyncedAt = this._now(); // "Last synced" advances only on a real success
      if (!e.everSucceeded) {
        e.everSucceeded = true;
        firstSuccess = true;
      }
    }
    this._recompute();
    if (firstSuccess) {
      try {
        this._onToast({ scope: 'vault', vault, kind: 'first-success' });
      } catch {
        /* a consumer error is not ours */
      }
    }
  }

  /**
   * Record a live reason a vault could NOT run this dispatch (refused/paused/skipped for a persistent
   * cause), so it stops reading as its stale last state. Distinct from a completed outcome — it leaves
   * lastResult/resyncRequired untouched and is cleared once the vault actually runs or completes.
   */
  recordCondition(vault: string, { state, reason, sub, installed }: ConditionReport = {}): void {
    const e = this._vaults.get(vault);
    if (!e || !state) return;
    // `sub`/`installed` are the helper-not-ready DETAIL (a bounded enum + a non-secret version string) — carried
    // for the tray's per-sub message only; they never affect the state, which the reason alone decides.
    e.condition = { state, reason: reason || null, sub: sub || null, installed: installed || null };
    // A live can't-run condition replaces the last outcome's face, so the last outcome's detail (the file it
    // named, the size it stated) no longer describes what is being shown — drop it rather than let it trail
    // onto an unrelated reason. The refusal's retryAt survives: the door is still refusing, and the wait is
    // still the honest thing to say while a condition holds the vault.
    e.detail = null;
    e.running = false;
    e.transferring = false; // a vault that cannot run is not transferring
    e.progress = null;
    this._recompute();
  }

  /** The current computed model (also what the read-only channel returns on demand). */
  current(): SyncStatus {
    return model.computeStatus({
      hasSecureStore: this._sig.hasSecureStore,
      locked: this._sig.locked,
      online: this._sig.online,
      deviceLive: this._sig.deviceLive,
      daemon: this._sig.daemon,
      crashLoopLatched: this._sig.crashLoopLatched,
      vaults: [...this._vaults.entries()].map(([vault, e]) => ({ vault, ...e })),
    });
  }

  private _recompute(): void {
    const m = this.current();
    const snap = JSON.stringify(m);
    if (snap !== this._lastSnapshot) {
      this._lastSnapshot = snap;
      try {
        this._onStatus(m);
      } catch {
        /* a consumer error is not ours */
      }
    }
    this._diffNotifications(m);
  }

  // Fire a must-act notification the first time each unresolved item appears; forget it once cleared.
  private _diffNotifications(m: SyncStatus): void {
    const nowActive = new Map<string, MustActItem>(); // key -> notification payload
    if (m.condition == null) {
      for (const v of m.vaults) {
        // 'sync-stopped' is a GLOBAL helper condition (the shared daemon is down/wedged), not a per-vault one — a
        // persistent down helper escalates every vault to it. It is surfaced ONCE as the daemon item below, so it
        // must NOT also fire a per-vault must-act, or one down helper would raise a notification per vault.
        // `detail`/`retryAt` ride along so the notification can be composed from the SAME copy source as the
        // tray menu. Without them the one message a person gets without opening anything would fall back to a
        // generic "something needs your attention" while every other surface named the real cause — the exact
        // divergence honest reasons exist to close. `sub`/`installed` say what is wrong with the sync helper.
        // 'helper-not-ready' is the same kind of thing: one shared helper binary, so every vault refuses with the
        // same words. It is raised once as the helper item below.
        if (MUST_ACT.has(v.state) && v.reason !== 'sync-stopped' && v.reason !== 'helper-not-ready')
          nowActive.set(`${v.vault}:${v.state}:${v.reason || ''}`, {
            scope: 'vault',
            vault: v.vault,
            state: v.state,
            reason: v.reason || null,
            detail: v.detail || null,
            retryAt: v.retryAt != null ? v.retryAt : null,
            resyncRequired: !!v.resyncRequired,
            sub: v.sub || null,
            installed: v.installed || null,
          });
      }
      // A stuck helper is one global must-act item (crash-looped OR a persistent per-vault down-helper escalation).
      // Fire it whenever the aggregate is sync-stopped OR ANY vault escalated to it — never only when it wins the
      // aggregate, or a co-present rank-6 vault ordered first would steal the glance and drop the daemon alert.
      if (m.reason === 'sync-stopped' || m.vaults.some((v) => v.reason === 'sync-stopped')) {
        nowActive.set('daemon:sync-stopped', {
          scope: 'daemon',
          state: model.STATE.SYNC_PROBLEM,
          reason: 'sync-stopped',
        });
      }
      // A helper that is not ready: one item for the app, carrying what is wrong with it (the first vault's sub and
      // installed version; every vault reads the same helper). The tray already folds it into one menu line.
      const hnr = m.vaults.find((v) => MUST_ACT.has(v.state) && v.reason === 'helper-not-ready');
      if (hnr) {
        nowActive.set('helper:helper-not-ready', {
          scope: 'helper',
          state: hnr.state,
          reason: 'helper-not-ready',
          sub: hnr.sub || null,
          installed: hnr.installed || null,
        });
      }
    }
    for (const [key, payload] of nowActive) {
      if (!this._activeMustAct.has(key)) {
        try {
          this._onNotify(payload);
        } catch {
          /* consumer error */
        }
      }
    }
    this._activeMustAct = new Set(nowActive.keys());
  }
}

export { SyncStatusHub, MUST_ACT };
