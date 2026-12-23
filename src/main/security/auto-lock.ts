/*
 * Automatic lock triggers (main process). The lock STATE and the atomic key purge live in
 * lock-state.js; this module decides only WHEN to lock and drives the unattended-window escalation.
 * It holds no key material.
 *
 * Triggers:
 *  - Idle: a visibility-INDEPENDENT timer. It samples the OS input-idle time (via powerMonitor), NOT
 *    window focus or visibility, so a hidden, minimised, or tray-only window still locks. After the
 *    deployment's idle policy (minutes) with no OS input, the zero-knowledge key is dropped.
 *  - OS signals: system suspend and screen-lock drop the key immediately — the user has stepped away.
 *
 * Unattended-window escalation (required): a soft in-place purge leaves the reused UI process alive,
 * so an UNATTENDED lock (idle / suspend / screen-lock — never a present user's manual lock) arms a
 * short bounded timer; if the window is still live and still locked when it expires, the renderer is
 * destroyed (a hard purge), closing the walked-away-window-left-open gap. A present user's manual lock
 * stays soft: they are there, at the lock screen.
 *
 * The idle timer only fires while the app is actually unlocked (a zero-knowledge key is present). Until
 * the unlock flow exists (a later phase), nothing marks the app unlocked, so these triggers are wired
 * and exercised but drop nothing yet; the unlock flow makes them live without any change here.
 */

import type { PowerMonitor } from 'electron';
import type { LockState } from './lock-state';

type Interval = ReturnType<typeof setInterval>;
type Timeout = ReturnType<typeof setTimeout>;

/** The slice of Electron's `powerMonitor` the triggers use. */
export type PowerMonitorLike = Pick<PowerMonitor, 'getSystemIdleTime' | 'on'>;

export interface AutoLockDeps {
  powerMonitor: PowerMonitorLike;
  /** The LockState source of truth. */
  lockState: Pick<
    LockState,
    'lock' | 'isUnlocked' | 'isAccountUsable' | 'resumeAccount' | 'snapshot'
  >;
  /** The live UI window, or null. */
  getWindow?: () => { isDestroyed(): boolean; destroy(): void } | null;
  /** Told once if the OS idle clock is unavailable. */
  onDegraded?: (code: string) => void;
  onResume?: () => void;
  /** Idle-lock policy in ms (deployment override; default 15 min). */
  idleThresholdMs?: number | null | undefined;
  timers?: { idlePollMs?: number; escalateAfterMs?: number };
  setIntervalFn?: (fn: () => void, ms: number) => Interval;
  clearIntervalFn?: (timer: Interval) => void;
  setTimeoutFn?: (fn: () => void, ms: number) => Timeout;
  clearTimeoutFn?: (timer: Timeout) => void;
}

const DEFAULTS = {
  idlePollMs: 30000, // how often the OS input-idle time is sampled
  idleThresholdMs: 15 * 60000, // idle-lock policy (minutes) used when the deployment sets none
  escalateAfterMs: 2 * 60000, // an unattended, still-locked live window is destroyed after this
};
const UNATTENDED = new Set<string | null>(['idle', 'sleep', 'os-lock']);

class AutoLock {
  private readonly power: PowerMonitorLike;
  private readonly lockState: AutoLockDeps['lockState'];
  private readonly getWindow: NonNullable<AutoLockDeps['getWindow']>;
  private readonly onDegraded: (code: string) => void;
  private readonly _onResume: () => void;
  private readonly _degraded: Set<string>;
  readonly idlePollMs: number;
  readonly idleThresholdMs: number;
  readonly escalateAfterMs: number;
  private readonly _setInterval: NonNullable<AutoLockDeps['setIntervalFn']>;
  private readonly _clearInterval: NonNullable<AutoLockDeps['clearIntervalFn']>;
  private readonly _setTimeout: NonNullable<AutoLockDeps['setTimeoutFn']>;
  private readonly _clearTimeout: NonNullable<AutoLockDeps['clearTimeoutFn']>;
  private _pollTimer: Interval | null;
  private _escalateTimer: Timeout | null;
  private _started: boolean;
  private _idleLatched: boolean;

  constructor(deps: AutoLockDeps) {
    this.power = deps.powerMonitor;
    this.lockState = deps.lockState;
    this.getWindow = deps.getWindow || (() => null);
    this.onDegraded = deps.onDegraded || (() => {}); // surfaced once if the OS idle clock is unavailable
    this._onResume = deps.onResume || (() => {}); // kick a sync when the OS wakes — device-path only under lock; never resumes the account tier
    this._degraded = new Set();
    const t = deps.timers || {};
    this.idlePollMs = t.idlePollMs || DEFAULTS.idlePollMs;
    // `??`, not `||`: a deployment policy of 0 means "lock the moment the machine goes idle", and `||` read
    // that as "unset" and quietly substituted the fifteen-minute default — the opposite of what was asked
    // for, and silently. Only an absent or null value takes the default.
    this.idleThresholdMs = deps.idleThresholdMs ?? DEFAULTS.idleThresholdMs;
    this.escalateAfterMs = t.escalateAfterMs || DEFAULTS.escalateAfterMs;
    this._setInterval = deps.setIntervalFn || setInterval;
    this._clearInterval = deps.clearIntervalFn || clearInterval;
    this._setTimeout = deps.setTimeoutFn || setTimeout;
    this._clearTimeout = deps.clearTimeoutFn || clearTimeout;
    this._pollTimer = null;
    this._escalateTimer = null;
    this._started = false;
    this._idleLatched = false; // set once idle fires; cleared when OS input resumes (no re-fire spam)
  }

  start(): this {
    if (this._started) return this;
    this._started = true;
    if (this.power && typeof this.power.on === 'function') {
      // The user has stepped away — drop the key immediately, then arm the unattended escalation.
      this.power.on('suspend', () => this._trigger('sleep'));
      this.power.on('lock-screen', () => this._trigger('os-lock'));
      // Waking from sleep is NOT proof the user is present (the machine may wake to a locked screen, or on a
      // timer): the zero-knowledge key stays purged and the account tier stays paused until a real presence signal.
      // Re-arm the idle timer and KICK a sync so a device-path vault — which keeps syncing under the lock on its
      // own identity — catches up after the freeze; the kick runs through the same gate, so an account-path vault
      // stays paused there. It never resumes the account tier or re-derives the ZK key.
      this.power.on('resume', () => {
        this._idleLatched = false;
        this._onResume();
      });
      // The OS session was unlocked — the user IS present: re-arm the idle timer and auto-resume account-tier sync
      // an OS/idle lock paused (never a manual "Lock now", which waits for the explicit Resume item).
      this.power.on('unlock-screen', () => {
        this._idleLatched = false;
        this._maybeAutoResume();
      });
    }
    // The idle poll is installed only if the OS input-idle clock is actually usable. If it is not, the
    // degraded posture is surfaced once (not silent): the OS suspend/screen-lock triggers and the reused
    // UI's own in-window idle-lock still stand, but the shell's hidden-window backstop is unavailable.
    if (
      this.power &&
      typeof this.power.getSystemIdleTime === 'function' &&
      this._idleClockUsable()
    ) {
      this._pollTimer = this._setInterval(() => this._pollIdle(), this.idlePollMs);
      if (this._pollTimer && this._pollTimer.unref) this._pollTimer.unref();
    } else {
      this._reportDegraded('idle-clock-unavailable');
    }
    return this;
  }

  private _idleClockUsable(): boolean {
    try {
      return typeof this.power.getSystemIdleTime() === 'number';
    } catch {
      return false;
    }
  }

  private _reportDegraded(code: string): void {
    if (this._degraded.has(code)) return;
    this._degraded.add(code);
    try {
      this.onDegraded(code);
    } catch {
      /* reporter must never break the trigger */
    }
  }

  private _pollIdle(): void {
    let idleSec: number;
    try {
      idleSec = this.power.getSystemIdleTime();
    } catch {
      this._reportDegraded('idle-clock-unavailable');
      return;
    }
    const idleMs = idleSec * 1000;
    // The poll is the finest this can be seen at: a threshold below one interval would fire on a reading
    // taken while someone is typing, resume on the next, and lock again on the one after — a lock/resume
    // cycle every poll, each resume drawing a fresh credential. "Lock as soon as it goes idle" therefore
    // means "idle for as long as it takes to notice", which is what an idle poller can honestly promise.
    const threshold = Math.max(this.idleThresholdMs, this.idlePollMs);
    if (idleMs >= threshold) {
      // Fire the idle lock when EITHER tier is active: the ZK key present, OR the account tier usable. A Standard-only
      // user has no ZK key (isUnlocked() is always false), so without the account-tier condition the idle lock would
      // never fire for them and account sync + its credential would live on unattended. lock() is safe with no ZK key
      // (the purge no-ops) and still pauses dispatch + drops the account credential via onChange('locked').
      if (!this._idleLatched && (this.lockState.isUnlocked() || this.lockState.isAccountUsable()))
        this._trigger('idle');
      this._idleLatched = true; // don't re-fire until OS input resumes
    }
    if (idleMs < threshold) {
      this._idleLatched = false;
      // Input is happening again. That reverses an IDLE lock — the idle clock is exactly what armed it. It must NOT
      // reverse a screen lock or a sleep: input at a lock screen (a person typing their password, or anything else
      // the OS counts while the session is still locked) resets the same clock, and reading that as "the user is
      // back" would resume account-tier sync — and re-mint its credential — while the screen is still locked. Those
      // two have their own authoritative return signal, the OS unlock, which calls the reverse edge with no filter.
      this._maybeAutoResume('idle');
    }
  }

  /**
   * Reverse edge for the account tier: re-enable Standard-vault sync once the person is back. Never reverses a manual
   * "Lock now" (a deliberate pause, waiting for the explicit Resume item). Idempotent: acts only while sync is paused.
   * @param only  when given, reverse ONLY a lock with that reason. The idle poll passes it, because
   *   returning input proves presence for an idle lock but says nothing about a locked screen or a sleeping machine;
   *   the OS unlock calls this with no filter, being authoritative for every unattended lock.
   */
  private _maybeAutoResume(only?: 'idle'): void {
    try {
      if (this.lockState.isAccountUsable()) return; // already active — nothing to resume
      const reason = this.lockState.snapshot().reason;
      if (!UNATTENDED.has(reason)) return; // a manual lock waits for the Resume item
      if (only && reason !== only) return; // input alone never reverses a screen lock or a sleep
      this.lockState.resumeAccount();
    } catch {
      /* the SoT surfaces its own errors; never break the poll */
    }
  }

  private _trigger(reason: string): void {
    // Fire the atomic purge; the SoT owns confirmation and fail-closed. Escalate only when unattended.
    void Promise.resolve(this.lockState.lock(reason)).catch(() => {
      /* SoT surfaces lock-error */
    });
    if (UNATTENDED.has(reason)) this._armEscalation();
  }

  private _armEscalation(): void {
    if (this._escalateTimer) return; // one pending escalation is enough
    this._escalateTimer = this._setTimeout(() => {
      this._escalateTimer = null;
      if (this.lockState.isUnlocked() || this.lockState.isAccountUsable()) return; // came back (ZK unlock OR account resume) -> leave the window
      const win = this.getWindow();
      if (win && !win.isDestroyed() && typeof win.destroy === 'function') {
        try {
          win.destroy();
        } catch {
          /* already gone */
        }
      }
    }, this.escalateAfterMs);
    if (this._escalateTimer && this._escalateTimer.unref) this._escalateTimer.unref();
  }

  /** Cancel a pending unattended escalation — called by the unlock flow (a later phase) on unlock. */
  cancelEscalation(): void {
    if (this._escalateTimer) {
      this._clearTimeout(this._escalateTimer);
      this._escalateTimer = null;
    }
  }

  stop(): void {
    if (this._pollTimer) this._clearInterval(this._pollTimer);
    if (this._escalateTimer) this._clearTimeout(this._escalateTimer);
    this._pollTimer = null;
    this._escalateTimer = null;
    this._started = false;
  }
}

// A copy, so nothing outside can change the values the class reads.
const PUBLISHED_DEFAULTS = { ...DEFAULTS };

export { AutoLock, PUBLISHED_DEFAULTS as DEFAULTS, UNATTENDED };
