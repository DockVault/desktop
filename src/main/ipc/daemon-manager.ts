/*
 * Supervises the forked sync daemon from the main process.
 *
 * The daemon runs as a Node utility child (crash-isolated from the window and from the main process's
 * event loop). The main process is the only holder of the OS keychain, so it unwraps the database key
 * and hands it to the daemon ONCE, at startup, over the private parent↔child channel — not a listening
 * port, not reachable by other local processes — then zeroizes its own copy. The key is never logged
 * and never placed in the child's arguments or environment.
 *
 * The supervisor restarts the daemon with capped exponential backoff if it exits unexpectedly, so a
 * crash never leaves sync silently dead, and stops it cleanly on app quit.
 */

import { utilityProcess, safeStorage } from 'electron';
import type { UtilityProcess } from 'electron';
import path from 'node:path';
import type {
  ChildMessage,
  ParentMessage,
  RunStateEntry,
  SafeDetail,
  SftpCredBundle,
  SyncRunSpec,
} from '../../daemon/protocol';
import * as stateDb from '../utils/state-db';
import { killHelperChildren } from './helper-kill';

// The helper and the rclone it started (helper-kill.ts). The helper's own kill always follows, so a missing tool
// or a helper with no pid ends it exactly as before.
function killHelper(child: Pick<UtilityProcess, 'pid' | 'kill'>): void {
  killHelperChildren(child.pid, () => {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  });
}

/** The rclone this app ships with, or null when it has none. */
export interface RcloneConfig {
  bin: string;
  version?: string | null;
  sha256?: string | null;
}

export interface DaemonManagerOptions {
  now?: () => number;
  maxRestarts?: number;
  crashWindowMs?: number;
}

/** The helper's answer about itself. `sub` is set when it answered "not ready", `reason` when nothing answered. */
export interface HelperStatus {
  ok: boolean;
  version: string | null;
  sub?: string | null;
  installed?: string | null;
  pinned?: string | null;
  reason?: string;
}

export interface CredReply {
  ok: boolean;
  sub?: string | null;
  installed?: string | null;
  pinned?: string | null;
  reason?: string;
}

/** A finished run, or why it did not run. */
export interface RunReply {
  ok: boolean;
  ran: boolean;
  result?: string | null;
  reason?: string | null;
  resyncRequired?: boolean;
  needsAttention?: boolean;
  code?: number | null;
  preserved?: number | null;
  refused?: string | null;
  detail?: SafeDetail | null;
  error?: string;
  errorName?: string;
  errorCode?: string;
  errorSub?: string;
}

export type RunStatesReply = { ok: true; states: Record<string, RunStateEntry> } | { ok: false };

/** What the manager announces, and what each announcement carries. */
export interface DaemonEvents {
  ready: Extract<ChildMessage, { type: 'ready' }>;
  exit: { code: number; backoff: number };
  'crash-loop': { code: number; restarts: number };
  resume: object;
  error: Extract<ChildMessage, { type: 'error' }>;
  'sync-progress': { vault: string } & ReturnType<typeof progressFields>;
}

/** Authorises and mints one credential for a step of the run in flight. */
export type CredProvider = (
  vault: string,
) => Promise<{ ok: boolean; reason?: string | null } | null | undefined>;

interface Waiter<T> {
  resolve: (value: T) => void;
  timer: NodeJS.Timeout;
}

const DAEMON_ENTRY = path.join(__dirname, '..', '..', 'daemon', 'index.js');
const MAX_BACKOFF_MS = 30000;
// Crash-loop ceiling: after this many unexpected exits inside the window, the supervisor stops
// restarting and reports a stuck helper rather than churning forever. A helper that cannot stay up
// is surfaced as a sync problem the person must act on, never retried silently to exhaustion.
const MAX_RESTARTS = 5;
const CRASH_WINDOW_MS = 3 * 60 * 1000;
// A single resync run's per-process credential requests are bounded: enumerate + compare + one preserve per
// conflicting file + the baseline. This ceiling covers a large conflict set with generous slack while still
// stopping a looping helper from minting without bound (each mint is a server credential row + an audit line).
const MAX_CRED_REQUESTS_PER_RUN = 512;

// The progress fields, each re-coerced: a finite number or null; the per-file list to at most 8 integers 0..100.
function progressFields(
  m: Partial<Extract<ChildMessage, { type: 'sync-progress' }>> | null | undefined,
) {
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  const list = Array.isArray(m && m.fileProgress)
    ? (m?.fileProgress ?? []).filter((x) => Number.isInteger(x) && x >= 0 && x <= 100).slice(0, 8)
    : [];
  return {
    files: num(m && m.files),
    filesTotal: num(m && m.filesTotal),
    bytes: num(m && m.bytes),
    bytesTotal: num(m && m.bytesTotal),
    percent: num(m && m.percent),
    transferring: num(m && m.transferring) || 0,
    fileProgress: list,
  };
}

// The outcome DETAIL, admitted here field by field. Everything the helper sends crosses this boundary as a
// message, so what an outcome may CARRY is stated once, in one place: a single base file name (bounded, no
// separators, no control characters) and two sizes. The helper already builds and re-checks exactly this
// shape; repeating the check on the receiving side means a change on either side of the boundary cannot
// quietly widen what the main process will accept. Anything else — an extra field, a path, a wrong type — is
// dropped, and the human copy falls back to wording that needs no detail.
// eslint-disable-next-line no-control-regex -- control characters are exactly what it rejects
const RUN_DETAIL_NAME = /^[^\u0000-\u001f\u007f\\/:*?"<>|]{1,80}$/;
const RUN_DETAIL_MAX_BYTES = 1024 ** 5;
function runDetail(raw: unknown): SafeDetail | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const d = raw as { [K in keyof SafeDetail]?: unknown };
  const size = (v: unknown): number | null =>
    typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= RUN_DETAIL_MAX_BYTES
      ? v
      : null;
  const file = typeof d.file === 'string' && RUN_DETAIL_NAME.test(d.file) ? d.file : null;
  const maxBytes = size(d.maxBytes);
  const bytes = size(d.bytes);
  return file || maxBytes || bytes ? { file, maxBytes, bytes } : null;
}

class DaemonManager {
  dir: string;
  rcloneConfig: RcloneConfig | null;
  child: UtilityProcess | null;
  stopping: boolean;
  restarts: number;
  status: string;
  crashLoopLatched: boolean;
  private readonly _listeners: [string, (data: unknown) => void][];
  private _restartTimer: NodeJS.Timeout | null;
  private readonly _now: () => number;
  private readonly _maxRestarts: number;
  private readonly _crashWindowMs: number;
  private _restartTimes: number[];
  private _epoch: number;
  private _pingSeq: number;
  private readonly _pending: Map<number, (alive: boolean) => void>;
  private _lockSeq: number;
  private readonly _lockPending: Map<number, Waiter<boolean>>;
  private _statusSeq: number;
  private readonly _statusPending: Map<number, Waiter<HelperStatus>>;
  private _credSeq: number;
  private readonly _credPending: Map<number, Waiter<CredReply>>;
  private _syncSeq: number;
  private readonly _syncPending: Map<number, Waiter<RunReply>>;
  private _runStateSeq: number;
  private readonly _runStatePending: Map<number, Waiter<RunStatesReply>>;
  private _credProvider: CredProvider | null;
  private _credRequestsThisRun: number;

  constructor(
    userDataDir: string,
    rcloneConfig: RcloneConfig | null = null,
    opts: DaemonManagerOptions = {},
  ) {
    this.dir = userDataDir;
    this.rcloneConfig = rcloneConfig; // { bin, version, sha256 } for standard-vault sync, or null
    this.child = null;
    this.stopping = false;
    this.restarts = 0;
    this.status = 'stopped';
    this._listeners = [];
    this._restartTimer = null;
    // Crash-loop ceiling state (clock injectable for tests).
    this._now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this._maxRestarts = opts.maxRestarts || MAX_RESTARTS;
    this._crashWindowMs = opts.crashWindowMs || CRASH_WINDOW_MS;
    this._restartTimes = [];
    this.crashLoopLatched = false; // true once the ceiling is hit; cleared only by a deliberate restart()
    // A monotonic CHILD epoch, bumped on every spawn. A credential is minted while one child is current; if a
    // restart replaces that child before the mint is delivered, the send is refused (bound to the mint-time
    // epoch) so a credential minted for the OLD child is never handed to a NEW one.
    this._epoch = 0;
    this._pingSeq = 0;
    this._pending = new Map(); // ping id -> resolve
    this._lockSeq = 0;
    this._lockPending = new Map(); // zk-lock id -> resolve
    this._statusSeq = 0;
    this._statusPending = new Map(); // sync-status id -> { resolve, timer }
    this._credSeq = 0;
    this._credPending = new Map(); // sftp-cred id -> { resolve, timer }
    this._syncSeq = 0;
    this._syncPending = new Map(); // sync-run id -> { resolve, timer }
    this._runStateSeq = 0;
    this._runStatePending = new Map(); // run-state id -> { resolve, timer }
    // The helper may REQUEST a fresh single-use credential per rclone process of a resync (the daemon->main
    // 'need-sftp-cred' direction). Main AUTHORISES each such request — it never executes it: an injected
    // provider applies the in-flight-vault + unlock + account checks and mints, and a per-run counter bounds
    // how many a single run may ask for, so a looping helper cannot mint without bound.
    this._credProvider = null;
    this._credRequestsThisRun = 0;
  }

  /**
   * Wire the authoriser for a helper-initiated per-step credential request. `fn(vault)` must itself enforce
   * the in-flight-vault, unlock and account checks and then mint+send (it returns { ok, reason }). The per-run
   * COUNT bound is enforced here, in main, independently of anything the helper says.
   */
  setCredProvider(fn: CredProvider | null): void {
    this._credProvider = fn;
  }

  start(): this {
    if (!this.child) this._spawn();
    return this;
  }

  private _spawn(): void {
    this.status = 'starting';
    const child = utilityProcess.fork(DAEMON_ENTRY, [], { serviceName: 'dockvault-sync' });
    this.child = child;
    this._epoch += 1; // a fresh child: any credential minted for a prior epoch must not be delivered to this one
    // CLOSE OVER this child and drop any event from a REPLACED one (`this.child !== child`). Without this, a
    // restart's kill-old/spawn-new lets the old child's late 'exit' respawn a SECOND daemon and its late
    // 'message' (an ack, a status, or a 'need-sftp-cred') route into the new child's pending maps — a phantom
    // resolve, or a phantom mint on the old child's behalf. A genuine event from the CURRENT child still runs
    // (its handle IS this.child).
    child.on('message', (m: ChildMessage | null) => {
      if (this.child !== child) return;
      this._onMessage(m || ({} as ChildMessage));
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this._onExit(code);
    });
  }

  private _onMessage(m: ChildMessage): void {
    switch (m.type) {
      case 'hello':
        this._sendInit();
        break;
      case 'ready':
        this.status = m.encrypted ? 'ready' : 'ready-no-store';
        // A clean start breaks any crash loop: forget the recent-exit history and the backoff.
        this.restarts = 0;
        this._restartTimes = [];
        this.crashLoopLatched = false;
        this._emit('ready', m);
        break;
      case 'pong': {
        const r = this._pending.get(m.t);
        if (r) {
          this._pending.delete(m.t);
          r(true);
        }
        break;
      }
      case 'zk-locked': {
        const e = this._lockPending.get(m.id);
        if (e) {
          this._lockPending.delete(m.id);
          clearTimeout(e.timer);
          e.resolve(true);
        }
        break;
      }
      case 'sync-status': {
        const e = this._statusPending.get(m.id);
        if (e) {
          this._statusPending.delete(m.id);
          clearTimeout(e.timer);
          e.resolve({
            ok: !!m.ok,
            version: m.version || null,
            sub: m.sub || null,
            installed: m.installed || null,
            pinned: m.pinned || null,
          });
        }
        break;
      }
      case 'sftp-cred-ack': {
        const e = this._credPending.get(m.id);
        // Carry the typed reason enum (`sub`) plus the non-secret version strings (installed/pinned, for the
        // "update the sync helper X→Y" remedy) — NEVER a free-text error (which could carry a host or path).
        if (e) {
          this._credPending.delete(m.id);
          clearTimeout(e.timer);
          e.resolve({
            ok: !!m.ok,
            sub: m.sub || null,
            installed: m.installed || null,
            pinned: m.pinned || null,
          });
        }
        break;
      }
      case 'sync-run-result': {
        const e = this._syncPending.get(m.id);
        if (e) {
          this._syncPending.delete(m.id);
          clearTimeout(e.timer);
          const tok = (v: unknown, re: RegExp): string | null =>
            typeof v === 'string' && re.test(v) ? v : null; // bounded bare tokens only — never a message or a path
          const diag: Pick<RunReply, 'errorName' | 'errorCode' | 'errorSub'> = {}; // a failed run's error class / platform code / typed sub — bounded bare tokens, only when present
          for (const [k, re] of [
            ['errorName', /^[A-Za-z]{1,40}$/],
            ['errorCode', /^[A-Z][A-Z0-9_]{1,31}$/],
            ['errorSub', /^[a-z-]{1,40}$/],
          ] as const) {
            const v = tok(m[k], re);
            if (v) diag[k] = v;
          }
          e.resolve({
            ok: !!m.ok,
            ran: !!m.ran,
            result: m.result || null,
            reason: m.reason || null,
            resyncRequired: !!m.resyncRequired,
            needsAttention: !!m.needsAttention,
            code: typeof m.code === 'number' ? m.code : null,
            preserved: typeof m.preserved === 'number' ? m.preserved : null,
            refused: m.refused || null,
            detail: runDetail(m.detail),
            ...diag,
          });
        }
        break;
      }
      // Unsolicited in-flight progress: integers only (counts, totals, the percentage, the in-flight files'
      // percentages) for a vault. Emitted as an event for the status hub. It is not a reply (no id) and carries no
      // path — every field is re-coerced here so nothing but a number, null, or a short list of integers can pass
      // on, whatever the helper sent.
      case 'sync-progress':
        this._emit('sync-progress', { vault: m.vault, ...progressFields(m) });
        break;
      // The helper asks main to mint+send a fresh single-use credential for the CURRENT resync's next process.
      case 'need-sftp-cred':
        void this._onNeedSftpCred(m);
        break;
      case 'run-state-result': {
        const e = this._runStatePending.get(m.id);
        if (e) {
          this._runStatePending.delete(m.id);
          clearTimeout(e.timer);
          e.resolve({ ok: true, states: m.states && typeof m.states === 'object' ? m.states : {} });
        }
        break;
      }
      case 'error':
        // Surface the FACT of a daemon-side error for diagnosis — the op only, never the message (which can
        // carry a path or host). Init failures no longer arrive here (they come back as a typed ready reply);
        // this catches the rest so none is silently dropped.
        try {
          console.error('[sync] daemon error op=' + ((m && m.op) || 'unknown'));
        } catch {
          /* ignore */
        }
        this._emit('error', m);
        break;
      default:
        break;
    }
  }

  // Unwrap the DB key with the keychain and hand it in once. Fail-closed: a null key tells the daemon
  // to run without an encrypted store. The main-side copies are zeroized immediately after sending.
  private _sendInit(): void {
    let dbk: Buffer | null = null;
    let keyReason: string | null = null; // a bounded reason when a wrapped key exists but could not be unwrapped
    try {
      dbk = stateDb.loadOrMintDBK(safeStorage, this.dir);
    } catch (e) {
      // A wrapped key exists on disk but did not unwrap (a transient keychain error, or a corrupt/rotated
      // key). loadOrMintDBK deliberately did NOT overwrite it — the existing database is intact but locked.
      // Start the daemon WITHOUT a key and carry the typed reason so it reports an honest, non-retrying
      // problem, rather than silently minting a fresh key (which would orphan the database).
      keyReason = (e as { reason?: string } | null)?.reason || 'db-key-unreadable';
    }
    const view = dbk ? new Uint8Array(dbk) : null;
    try {
      this.child?.postMessage({
        type: 'init',
        dir: this.dir,
        dbk: view,
        keyReason,
        rclone: this.rcloneConfig,
      } satisfies ParentMessage);
    } finally {
      if (dbk) dbk.fill(0);
      if (view) view.fill(0);
    }
  }

  // Resolve every in-flight request as if the daemon is gone: a ping as false; a zk-lock ack as confirmed-clean
  // (a dead process holds no key); status/cred/run as the bounded 'daemon-exited' reason; a run-state query as a
  // FAILURE (ok:false, distinct from an empty snapshot, so the caller fails closed). Never hang a caller on a
  // dead/replaced child. Called on an exit AND by restart() BEFORE it kills the old child (so the scheduler slot
  // clears immediately, and a late reply from the replaced child finds nothing left to resolve).
  private _drainPending(): void {
    for (const r of this._pending.values()) r(false);
    this._pending.clear();
    for (const e of this._lockPending.values()) {
      clearTimeout(e.timer);
      e.resolve(true);
    }
    this._lockPending.clear();
    for (const e of this._statusPending.values()) {
      clearTimeout(e.timer);
      e.resolve({ ok: false, version: null, reason: 'daemon-exited' });
    }
    this._statusPending.clear();
    for (const e of this._credPending.values()) {
      clearTimeout(e.timer);
      e.resolve({ ok: false, reason: 'daemon-exited' });
    }
    this._credPending.clear();
    for (const e of this._syncPending.values()) {
      clearTimeout(e.timer);
      e.resolve({ ok: false, ran: false, reason: 'daemon-exited' });
    }
    this._syncPending.clear();
    for (const e of this._runStatePending.values()) {
      clearTimeout(e.timer);
      e.resolve({ ok: false });
    }
    this._runStatePending.clear();
  }

  private _onExit(code: number): void {
    this.child = null;
    this._drainPending();
    if (this.stopping) {
      this.status = 'stopped';
      return;
    }
    // Record this exit and keep only those inside the window. Once too many land in the window the
    // ceiling is hit: stop restarting, latch the stuck state, and surface it — never a silent storm.
    const now = this._now();
    this._restartTimes.push(now);
    this._restartTimes = this._restartTimes.filter((t) => now - t < this._crashWindowMs);
    if (this._restartTimes.length >= this._maxRestarts) {
      this.crashLoopLatched = true;
      this.status = 'crash-looped';
      this._emit('crash-loop', { code, restarts: this._restartTimes.length });
      return; // no restart scheduled: a deliberate restart() is required to try again
    }
    this.status = 'crashed';
    const backoff = Math.min(MAX_BACKOFF_MS, 500 * 2 ** this.restarts);
    this.restarts += 1;
    this._emit('exit', { code, backoff });
    this._restartTimer = setTimeout(() => {
      if (!this.stopping) this._spawn();
    }, backoff);
    if (this._restartTimer.unref) this._restartTimer.unref();
  }

  /**
   * The deliberate "Restart sync" action. Recovers the helper in BOTH stuck shapes: a crash-LOOPED helper
   * (the ceiling was hit — latched, no live child) AND a WEDGED helper (a live child that stopped responding
   * but never exited, so there is NO latch — the case a persistent 'helper-unavailable' escalates to). It
   * clears any latch, backoff, and pending respawn, drains in-flight requests, KILLS a live child if there is
   * one, and spawns exactly ONE fresh helper DIRECTLY — never a second concurrent one, because the replaced
   * child's late exit is ignored by the handle guard and so cannot spawn a second. It never no-ops on a wedge —
   * otherwise "Restart sync" would be a phantom for the likelier stuck shape (a wedged process has no latch, so
   * the old latched-only resume did nothing for it).
   */
  restart(): true {
    const old = this.child;
    // Resolve every in-flight request as 'daemon-exited' BEFORE the kill, so the scheduler's slot/mutex clears
    // immediately (never waits on the async exit) and a late reply from the old child finds nothing to resolve.
    // stopping guards a synchronous exit during kill() (it would be a no-op stop); the handle guard in _spawn
    // makes the old child's LATER exit/message a no-op regardless, so replacing the child cannot spawn a second
    // daemon or route a stray 'need-sftp-cred' into the new one.
    this.stopping = true;
    this._drainPending();
    // The old helper goes with the rclone it started (see helper-kill.ts). The kill finishes after this returns;
    // the handle guard in _spawn already ignores the old child, and the new helper cannot start a run before
    // it has said hello, been initialised and been sent a credential.
    if (old) killHelper(old);
    this.stopping = false;
    this.crashLoopLatched = false;
    this.restarts = 0;
    this._restartTimes = [];
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    this._emit('resume', {});
    this._spawn(); // exactly one fresh helper — its handle becomes this.child, so the old one's late events drop
    return true;
  }

  /** Health check: resolves true on a matching pong, false on timeout or a dead child. */
  ping(timeoutMs = 2000): Promise<boolean> {
    return new Promise((resolve) => {
      if (!this.child) return resolve(false);
      const t = ++this._pingSeq;
      this._pending.set(t, resolve);
      try {
        this.child.postMessage({ type: 'ping', t } satisfies ParentMessage);
      } catch {
        this._pending.delete(t);
        return resolve(false);
      }
      const timer = setTimeout(() => {
        if (this._pending.delete(t)) resolve(false);
      }, timeoutMs);
      if (timer.unref) timer.unref();
    });
  }

  /**
   * Tell the daemon to drop its in-memory ZK sync key (part of the atomic lock purge) and AWAIT its
   * ack (request->ack, bounded timeout). Resolves true once the daemon confirms the key is gone, or
   * true when there is no running daemon (a non-existent process holds no key). Resolves false only
   * on a send failure or an ack timeout while the daemon is alive — the caller treats that as
   * NOT-confirmed and fails closed (never reports "locked" while a key might still live).
   */
  zkLock(timeoutMs = 2000): Promise<boolean> {
    return new Promise((resolve) => {
      if (!this.child) return resolve(true); // no daemon => no daemon-side key to purge
      const id = ++this._lockSeq;
      // The timeout stays ref'd for its bounded window: a lock purge is a foreground security
      // operation we actively wait on. It is cleared the instant an ack (or exit) settles the purge.
      const timer = setTimeout(() => {
        if (this._lockPending.delete(id)) resolve(false);
      }, timeoutMs);
      this._lockPending.set(id, { resolve, timer });
      try {
        this.child.postMessage({ type: 'zk-lock', id } satisfies ParentMessage);
      } catch {
        this._lockPending.delete(id);
        clearTimeout(timer);
        return resolve(false);
      }
    });
  }

  /**
   * Ask the daemon to verify + report the standard-vault sync runner (pinned rclone binary + version)
   * and round-trip its version. Resolves { ok, version, sub?, reason? }: ok=false when rclone is unconfigured,
   * the daemon is dead, verification fails closed, or the request times out. A helper-answered not-ready carries
   * a typed `sub`; a no-answer transport failure carries a bounded `reason` (no-daemon / timeout / send-failed) —
   * never a free-text error.
   */
  syncStatus(timeoutMs = 12000): Promise<HelperStatus> {
    return new Promise((resolve) => {
      if (!this.child) return resolve({ ok: false, version: null, reason: 'no-daemon' });
      const id = ++this._statusSeq;
      const timer = setTimeout(() => {
        if (this._statusPending.delete(id))
          resolve({ ok: false, version: null, reason: 'timeout' });
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this._statusPending.set(id, { resolve, timer });
      try {
        this.child.postMessage({ type: 'sync-status', id } satisfies ParentMessage);
      } catch {
        this._statusPending.delete(id);
        clearTimeout(timer);
        return resolve({ ok: false, version: null, reason: 'send-failed' });
      }
    });
  }

  /**
   * Forget one vault's run history in the helper (a sync stopped here): its next set-up starts with a fresh
   * baseline. Fire-and-forget; best-effort: one asked for during a run waits for it to end (vault-forget.ts), and
   * with no helper running the history stays on disk.
   */
  forgetVault(vault: string): void {
    if (!this.child || typeof vault !== 'string' || !vault) return;
    try {
      this.child.postMessage({
        type: 'sync-forget',
        id: ++this._statusSeq,
        vault,
      } satisfies ParentMessage);
    } catch {
      /* best-effort */
    }
  }

  /** The current child epoch — bumped on every spawn; a credential is bound to the epoch it was minted for. */
  currentEpoch(): number {
    return this._epoch;
  }

  /**
   * Hand the daemon a per-run scoped SFTP credential bundle over the PRIVATE parent<->child channel
   * (in-memory, like the DB key) — never disk, argv, or environment. The daemon obscures the password
   * just-in-time and holds only the prepared config; the ack reports readiness, never the credential.
   * Resolves { ok, sub?, reason? } — ok=false when unconfigured, dead, prepare failed, the request timed out, or
   * the child was replaced since the credential was minted for it (boundEpoch mismatch -> 'daemon-exited'). A
   * helper-answered prepare failure carries a typed `sub`; a transport/binding failure carries a bounded `reason`.
   */
  sendSftpCred(
    bundle: SftpCredBundle,
    timeoutMs = 12000,
    boundEpoch: number | null = null,
  ): Promise<CredReply> {
    return new Promise((resolve) => {
      // A credential is bound to the child epoch it was minted for. If a restart replaced that child (this._epoch
      // moved on) before we could deliver, DO NOT hand the NEW child a credential minted for the OLD one: zeroize
      // the bundle's plaintext and resolve 'daemon-exited', never a misdelivered/phantom credential.
      if (boundEpoch != null && boundEpoch !== this._epoch) {
        if (bundle && typeof bundle.password === 'string') bundle.password = '';
        return resolve({ ok: false, reason: 'daemon-exited' });
      }
      if (!this.child) return resolve({ ok: false, reason: 'no-daemon' });
      const id = ++this._credSeq;
      const timer = setTimeout(() => {
        if (this._credPending.delete(id)) resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this._credPending.set(id, { resolve, timer });
      try {
        this.child.postMessage({ type: 'sftp-cred', id, bundle } satisfies ParentMessage);
      } catch {
        this._credPending.delete(id);
        clearTimeout(timer);
        return resolve({ ok: false, reason: 'send-failed' });
      }
    });
  }

  /**
   * Tell the daemon to drop its prepared SFTP config (on app lock / session end). Resolves { ok } — and
   * ok=true when there is no daemon, since "no daemon holds no credential" already satisfies the caller's
   * goal (nothing to clear). Acked so the lock flow can confirm the daemon holds nothing.
   */
  clearSftpCred(timeoutMs = 12000): Promise<CredReply> {
    return new Promise((resolve) => {
      if (!this.child) return resolve({ ok: true }); // no daemon => nothing is held; the clear is vacuously done
      const id = ++this._credSeq;
      const timer = setTimeout(() => {
        if (this._credPending.delete(id)) resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this._credPending.set(id, { resolve, timer });
      try {
        this.child.postMessage({ type: 'sftp-cred-clear', id } satisfies ParentMessage);
      } catch {
        this._credPending.delete(id);
        clearTimeout(timer);
        return resolve({ ok: false, reason: 'send-failed' });
      }
    });
  }

  /**
   * Ask the daemon to run one bisync for a vault, using the config prepared by the last sendSftpCred().
   * The daemon enforces delete-safety + the first-run/blocked resync gate; this only relays a summarized
   * outcome. `spec` = { vault, local, remotePath, resync? }. Resolves { ok, ran, result, resyncRequired,
   * code, error }: ok=false when unconfigured, no cred is prepared, the daemon is dead, or it timed out.
   * The daemon self-bounds a run by inactivity plus its own generous hard ceiling, so this timeout sits
   * ABOVE that ceiling — it is only a backstop for a wedged daemon, never a shorter cap that would give up
   * on a long-but-live run and release the run mutex while the daemon is still working (which could then
   * start a second run on the same vault).
   */
  runSync(spec: SyncRunSpec, timeoutMs = 6 * 60 * 60 * 1000 + 10 * 60 * 1000): Promise<RunReply> {
    return new Promise((resolve) => {
      if (!this.child) return resolve({ ok: false, ran: false, reason: 'no-daemon' });
      this._credRequestsThisRun = 0; // a fresh per-run budget for this run's per-step credential requests
      const id = ++this._syncSeq;
      // A runSync backstop timeout means the bisync WEDGED while the daemon is still alive (it did NOT exit, so
      // the supervisor's crash-loop/restart never fires and syncStatus may still answer green). It must ESCALATE,
      // never collapse into the calm keep-last-state skip — so it stays on the error lane (an `error`, not a
      // transport `reason`). The daemon-GONE cases (no-daemon / daemon-exited / send-failed) self-recover and skip.
      const timer = setTimeout(() => {
        if (this._syncPending.delete(id)) resolve({ ok: false, ran: false, error: 'timeout' });
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this._syncPending.set(id, { resolve, timer });
      try {
        this.child.postMessage({ type: 'sync-run', id, spec } satisfies ParentMessage);
      } catch {
        this._syncPending.delete(id);
        clearTimeout(timer);
        return resolve({ ok: false, ran: false, reason: 'send-failed' });
      }
    });
  }

  // Authorise (never blindly execute) a helper-initiated request to mint+send a fresh single-use credential
  // for the current resync's next process. Main holds the say: the per-run COUNT is bounded here, and the
  // injected provider re-checks that `vault` is the in-flight one and that the app is unlocked with a live
  // account before it mints. The reply carries NO credential — only { ok, reason }; the credential itself
  // travels on the existing sftp-cred -> sftp-cred-ack path, which the helper confirms arrived before it uses it.
  private async _onNeedSftpCred(
    m: Extract<ChildMessage, { type: 'need-sftp-cred' }>,
  ): Promise<void> {
    const epoch = this._epoch; // the REQUESTING child's epoch — the result (and the minted cred) are bound to it
    const id = m && m.id;
    const vault = m && typeof m.vault === 'string' && m.vault ? m.vault : null;
    // Post the result ONLY while the requesting child is still current. After a restart the request belongs to a
    // child that is gone (its run was drained), so a late result must not reach the fresh child in its place.
    const done = (ok: boolean, reason?: string | null): void => {
      if (this._epoch !== epoch) return;
      try {
        if (this.child)
          this.child.postMessage({
            type: 'need-sftp-cred-result',
            id,
            ok: !!ok,
            reason: reason || null,
          } satisfies ParentMessage);
      } catch {
        /* child gone */
      }
    };
    if (id == null || !vault) return done(false, 'bad-request');
    this._credRequestsThisRun += 1;
    if (this._credRequestsThisRun > MAX_CRED_REQUESTS_PER_RUN) return done(false, 'cap-exceeded');
    if (!this._credProvider) return done(false, 'no-provider');
    let r: Awaited<ReturnType<CredProvider>>;
    try {
      r = await this._credProvider(vault);
    } catch (err) {
      const e = err as { name?: string; code?: unknown } | null;
      // The provider itself threw (a code error, not a mint/network failure). Do NOT swallow it as the
      // generic retryable 'mint-failed' — that hid a real bug behind an endless per-tick retry. Surface a
      // DISTINCT typed reason and note the error class only (leak-safe: class/code, never a message/path).
      try {
        console.error(
          '[sync] credential provider error:',
          (e && e.name) || 'Error',
          (e && e.code) || '',
        );
      } catch {
        /* ignore */
      }
      r = { ok: false, reason: 'provider-error' };
    }
    return done(!!(r && r.ok), r && r.reason);
  }

  /**
   * Query the daemon for each vault's run-state (operational metadata only — no credential). Resolves
   * `{ ok:true, states }` on a real answer — states = { vaultId: { lastResult, resyncRequired } | null |
   * 'unknown' }, null for a genuinely never-run vault (a real missing row), 'unknown' for a vault whose state
   * could NOT be read (a throwing store, or no state DB this session) so the caller skips it as
   * state-uncertain, and an EMPTY states means every vault is genuinely never-run. Resolves `{ ok:false }` on
   * no daemon, a timeout, or a send failure — DISTINCT from an empty success, so the caller can fail closed
   * (a failed query, or an unknown per-vault state, must never read as "every vault never-run") and never hangs.
   * @param {string[]} vaults
   */
  runStates(vaults: string[], timeoutMs = 5000): Promise<RunStatesReply> {
    return new Promise((resolve) => {
      if (!this.child) return resolve({ ok: false });
      const id = ++this._runStateSeq;
      const timer = setTimeout(() => {
        if (this._runStatePending.delete(id)) resolve({ ok: false });
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this._runStatePending.set(id, { resolve, timer });
      try {
        this.child.postMessage({
          type: 'run-state',
          id,
          vaults: Array.isArray(vaults) ? vaults : [],
        } satisfies ParentMessage);
      } catch {
        this._runStatePending.delete(id);
        clearTimeout(timer);
        return resolve({ ok: false });
      }
    });
  }

  stop(): void {
    this.stopping = true;
    if (this._restartTimer) clearTimeout(this._restartTimer);
    if (this.child) {
      try {
        this.child.postMessage({ type: 'shutdown' } satisfies ParentMessage);
      } catch {
        /* ignore */
      }
      // Only the helper: a sync it started finishes on its own. Ending that rclone mid-run makes bisync ask for a
      // Repair once its lock expires (bisync-lock-check.mts), so a quit leaves it be. restart() ends it instead.
      try {
        this.child.kill();
      } catch {
        /* ignore */
      }
      this.child = null;
    }
    this.status = 'stopped';
  }

  on<K extends keyof DaemonEvents>(event: K, cb: (data: DaemonEvents[K]) => void): this {
    this._listeners.push([event, cb as (data: unknown) => void]);
    return this;
  }
  private _emit<K extends keyof DaemonEvents>(event: K, data: DaemonEvents[K]): void {
    for (const [e, cb] of this._listeners)
      if (e === event) {
        try {
          cb(data);
        } catch {
          /* listener error is not ours */
        }
      }
  }
}

export { DaemonManager, DAEMON_ENTRY };
