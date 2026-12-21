import test from 'node:test';
import assert from 'node:assert';
import { AutoLock, UNATTENDED } from '#built/main/security/auto-lock.js';
import type { AutoLockDeps, PowerMonitorLike } from '#built/main/security/auto-lock.js';

// The fakes are deliberately partial stand-ins for Electron's powerMonitor and the LockState class.
const asPower = (p: object) => p as unknown as PowerMonitorLike;
const asLock = (l: object) => l as unknown as AutoLockDeps['lockState'];
const asTimer = (t: object) => t as unknown as ReturnType<typeof setTimeout>;

function fakePower() {
  return {
    idle: 0,
    _h: {} as Record<string, (() => void)[]>,
    on(ev: string, cb: () => void) {
      (this._h[ev] = this._h[ev] || []).push(cb);
    },
    emit(ev: string) {
      (this._h[ev] || []).forEach((f) => f());
    },
    getSystemIdleTime() {
      return this.idle;
    },
  };
}
function fakeLock() {
  return {
    unlocked: true,
    appLocked: false,
    reasons: [] as string[],
    lastReason: null as string | null,
    resumes: undefined as number | undefined,
    isUnlocked() {
      return this.unlocked;
    },
    isAccountUsable() {
      return !this.appLocked;
    },
    resumeAccount() {
      this.appLocked = false;
      this.resumes = (this.resumes || 0) + 1;
    },
    snapshot() {
      return { unlocked: this.unlocked, appLocked: this.appLocked, reason: this.lastReason };
    },
    lock(r: string) {
      this.reasons.push(r);
      this.unlocked = false;
      this.appLocked = true;
      this.lastReason = r;
      return Promise.resolve(true);
    },
  };
}
function fakeWin() {
  return {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    destroy() {
      this.destroyed = true;
    },
  };
}

// Injected timers: capture the poll callback and the escalation callback so tests drive them by hand.
interface HarnessExtra {
  power?: ReturnType<typeof fakePower>;
  lock?: ReturnType<typeof fakeLock>;
  getWindow?: () => ReturnType<typeof fakeWin> | null;
  overrides?: Partial<AutoLockDeps>;
}
function harness(extra: HarnessExtra = {}) {
  const captured = { poll: () => {}, esc: null as (() => void) | null };
  const power = extra.power || fakePower();
  const lock = extra.lock || fakeLock();
  const deps: AutoLockDeps = {
    powerMonitor: asPower(power),
    lockState: asLock(lock),
    getWindow: extra.getWindow || (() => null),
    idleThresholdMs: 1000,
    timers: { idlePollMs: 10, escalateAfterMs: 100 },
    setIntervalFn: (fn) => {
      captured.poll = fn;
      return asTimer({ id: 'poll' });
    },
    clearIntervalFn: () => {},
    setTimeoutFn: (fn) => {
      captured.esc = fn;
      return asTimer({ id: 'esc' });
    },
    clearTimeoutFn: () => {
      captured.esc = null;
    },
    ...extra.overrides,
  };
  const al = new AutoLock(deps);
  return { al, captured, power, lock };
}

test('idle poll locks once OS input-idle crosses the threshold, and latches (no re-fire while idle)', () => {
  const { al, captured, power, lock } = harness();
  al.start();
  power.idle = 0;
  captured.poll();
  assert.deepStrictEqual(lock.reasons, [], 'not idle enough -> no lock');
  power.idle = 2;
  captured.poll();
  assert.deepStrictEqual(lock.reasons, ['idle'], 'idle past threshold -> a single idle lock');
  captured.poll();
  assert.deepStrictEqual(lock.reasons, ['idle'], 'still idle -> latched, not re-fired');
});

test('the idle timer is visibility-independent: it reads OS idle time, not window state', () => {
  // No window is provided at all; the idle lock must still fire from the OS input-idle signal.
  const { al, captured, power, lock } = harness({ getWindow: () => null });
  al.start();
  power.idle = 5;
  captured.poll();
  assert.deepStrictEqual(lock.reasons, ['idle']);
});

test('idle re-arms after OS input resumes and the app is unlocked again', () => {
  const { al, captured, power, lock } = harness();
  al.start();
  power.idle = 2;
  captured.poll();
  assert.deepStrictEqual(lock.reasons, ['idle']);
  power.emit('resume');
  power.idle = 0;
  captured.poll(); // input came back
  lock.unlocked = true; // the unlock flow re-armed the key (a later phase)
  power.idle = 2;
  captured.poll();
  assert.deepStrictEqual(lock.reasons, ['idle', 'idle'], 'a fresh idle stretch locks again');
});

test('system suspend and screen-lock drop the key immediately', () => {
  const { al, power, lock } = harness();
  al.start();
  power.emit('suspend');
  power.emit('lock-screen');
  assert.deepStrictEqual(lock.reasons, ['sleep', 'os-lock']);
});

test('an unattended lock escalates: a still-locked live window is destroyed after the bounded interval', () => {
  const win = fakeWin();
  const { al, captured, power, lock } = harness({ getWindow: () => win });
  al.start();
  power.emit('suspend'); // unattended -> arms escalation
  assert.ok(captured.esc, 'the escalation timer is armed for an unattended lock');
  lock.unlocked = false; // still locked when the interval expires
  captured.esc(); // fire the escalation
  assert.strictEqual(win.destroyed, true, 'the lingering renderer is hard-purged');
});

test('escalation is cancelled by return: an unlocked-again window is left alone', () => {
  const win = fakeWin();
  const { al, captured, power, lock } = harness({ getWindow: () => win });
  al.start();
  power.emit('lock-screen'); // unattended -> arms escalation
  lock.unlocked = true; // the user came back and unlocked before it expired
  captured.esc?.();
  assert.strictEqual(win.destroyed, false, 'an actively-used window is not destroyed');
});

test('idle locks also arm the unattended escalation', () => {
  const win = fakeWin();
  const { al, captured, power } = harness({ getWindow: () => win });
  al.start();
  power.idle = 2;
  captured.poll();
  assert.ok(captured.esc, 'an idle lock arms the escalation too');
});

test('reverse edge: idle fires the lock for an account-only user (no ZK key), and input-resumed reverses it', () => {
  const lock = fakeLock();
  lock.unlocked = false;
  lock.appLocked = false; // account-only: signed in, no ZK key, active
  const { al, captured, power } = harness({ lock });
  al.start();
  power.idle = 2;
  captured.poll(); // idle crosses -> fires via the ACCOUNT tier (isUnlocked() is false)
  assert.deepStrictEqual(lock.reasons, ['idle'], 'the idle lock fires for an account-only user');
  assert.strictEqual(lock.isAccountUsable(), false, 'account-tier sync is paused by the idle lock');
  power.idle = 0;
  captured.poll(); // input resumed below the threshold -> the reverse edge
  assert.strictEqual(lock.isAccountUsable(), true, 'input-resumed re-enables account-tier sync');
  assert.ok((lock.resumes || 0) >= 1, 'resumeAccount ran on the reverse edge');
});

test('reverse edge: a manual lock is NOT auto-resumed by an OS resume signal (waits for the explicit Resume item)', () => {
  const kicks: number[] = [];
  const lock = fakeLock();
  lock.unlocked = false;
  lock.appLocked = false;
  const { al, power } = harness({ lock, overrides: { onResume: () => kicks.push(1) } });
  al.start();
  lock.lock('manual'); // a deliberate manual pause
  assert.strictEqual(lock.isAccountUsable(), false);
  power.emit('resume'); // an OS resume must NOT auto-resume a manual lock — it only kicks a sync
  assert.strictEqual(
    lock.isAccountUsable(),
    false,
    'a manual lock stays paused until the explicit Resume item',
  );
  assert.strictEqual(
    kicks.length,
    1,
    'the OS resume kicked a sync (device-path catch-up), never resumed the account tier',
  );
});

test('reverse edge: a bare OS resume kicks a sync but leaves an unattended lock paused — the ZK key and the account tier resume only on real presence', () => {
  const kicks: number[] = [];
  const lock = fakeLock();
  const { al, power } = harness({ lock, overrides: { onResume: () => kicks.push(1) } });
  al.start();
  power.emit('suspend'); // an unattended lock (sleep): account paused, ZK key dropped
  assert.strictEqual(lock.isAccountUsable(), false);
  assert.strictEqual(lock.isUnlocked(), false);
  power.emit('resume'); // waking is not proof of presence
  assert.strictEqual(kicks.length, 1, 'the resume kicked a sync so a device-path vault catches up');
  assert.strictEqual(
    lock.isAccountUsable(),
    false,
    'the account tier stays paused across a bare resume (waits for real presence)',
  );
  assert.strictEqual(lock.isUnlocked(), false, 'the ZK key stays purged across a resume');
  assert.strictEqual(lock.resumes || 0, 0, 'a bare resume never calls resumeAccount');
});

test('reverse edge: an OS session unlock (real presence) auto-resumes an unattended lock', () => {
  const lock = fakeLock();
  const { al, power } = harness({ lock });
  al.start();
  power.emit('suspend'); // unattended lock
  assert.strictEqual(lock.isAccountUsable(), false);
  power.emit('unlock-screen'); // the user unlocked the OS session — real presence
  assert.strictEqual(lock.isAccountUsable(), true, 'an OS unlock resumes account-tier sync');
  assert.ok((lock.resumes || 0) >= 1, 'resumeAccount ran on the OS-unlock edge');
});

test('an unavailable OS idle clock surfaces a one-time degraded posture (not silent)', () => {
  const codes: string[] = [];
  const power = fakePower();
  power.getSystemIdleTime = () => {
    throw new Error('no idle clock on this desktop');
  };
  const al = new AutoLock({
    powerMonitor: asPower(power),
    lockState: asLock(fakeLock()),
    onDegraded: (c) => codes.push(c),
    idleThresholdMs: 1000,
    timers: { idlePollMs: 10, escalateAfterMs: 100 },
    setIntervalFn: () => asTimer({ id: 'poll' }),
    clearIntervalFn: () => {},
    setTimeoutFn: () => asTimer({ id: 'esc' }),
    clearTimeoutFn: () => {},
  });
  al.start();
  assert.deepStrictEqual(
    codes,
    ['idle-clock-unavailable'],
    'the degraded posture is reported once at start',
  );
  // The OS suspend/screen-lock triggers still work even with no idle clock.
  power.emit('suspend');
  assert.deepStrictEqual(
    (al as unknown as { lockState: ReturnType<typeof fakeLock> }).lockState.reasons,
    ['sleep'],
  );
});

test('only unattended reasons escalate (a present-user manual lock never destroys the window)', () => {
  // Guard the policy directly: manual is not in the unattended set that arms escalation.
  assert.ok(UNATTENDED.has('idle') && UNATTENDED.has('sleep') && UNATTENDED.has('os-lock'));
  assert.ok(!UNATTENDED.has('manual'), 'a present user manual lock stays soft');
});

test('input alone never un-pauses a SCREEN LOCK or a SLEEP: only the OS unlock does, while an idle lock still reverses on input', () => {
  // A person presses the lock-screen shortcut, then types at the lock screen: the OS idle clock resets, but the
  // session is still locked, so account-tier sync must stay paused (and its credential un-minted) until the unlock.
  for (const reason of ['os-lock', 'sleep']) {
    const { al, power, lock, captured } = harness();
    al.start();
    power.emit(reason === 'os-lock' ? 'lock-screen' : 'suspend');
    assert.strictEqual(lock.isAccountUsable(), false, `${reason} pauses account-tier sync`);
    power.idle = 0; // input at the lock screen / a wake-on-timer keystroke
    captured.poll();
    assert.strictEqual(lock.isAccountUsable(), false, `${reason} is NOT reversed by input alone`);
    captured.poll();
    assert.strictEqual(lock.isAccountUsable(), false, 'still paused after repeated input');
    power.emit('unlock-screen'); // the authoritative return signal
    assert.strictEqual(lock.isAccountUsable(), true, `${reason} is reversed by the OS unlock`);
  }
  // An idle lock is the one the idle clock armed, so returning input is exactly the right signal to reverse it.
  const { al, power, lock, captured } = harness();
  al.start();
  power.idle = 999;
  captured.poll();
  assert.strictEqual(lock.isAccountUsable(), false, 'the idle lock paused account-tier sync');
  power.idle = 0;
  captured.poll();
  assert.strictEqual(lock.isAccountUsable(), true, 'returning input reverses the idle lock');
});

test('an explicit "lock the moment it goes idle" policy is honoured, not read as unset', () => {
  // 0 is a real policy — lock as soon as the machine is idle at all — and it is falsy, so reading it with `||`
  // silently substituted the fifteen-minute default: the opposite of what was asked for, and with no complaint.
  // A deployment that asked for the strictest setting would have quietly got the loosest.
  const { al, captured, power, lock } = harness({ overrides: { idleThresholdMs: 0 } });
  al.start();
  // A reading taken while someone is typing must NOT lock. Nothing finer than the poll can be observed, so
  // firing below that would lock, resume on the next reading, and lock again on the one after — a cycle every
  // poll, each resume drawing a fresh credential.
  power.idle = 0;
  captured.poll();
  assert.deepStrictEqual(lock.reasons, [], 'a machine in active use is not idle');
  // But the moment it has actually been idle for as long as it takes to notice, it locks.
  power.idle = 1;
  captured.poll();
  assert.deepStrictEqual(lock.reasons, ['idle'], 'idle for a whole poll fires the lock at once');

  // And the default still applies when nothing was asked for.
  const bare = harness({ overrides: { idleThresholdMs: undefined } });
  bare.al.start();
  bare.power.idle = 60; // a minute idle, far short of the default
  bare.captured.poll();
  assert.deepStrictEqual(bare.lock.reasons, [], 'with no policy given, the default still waits');
});

test('"lock the moment it goes idle" still notices when the person comes back', () => {
  // Honouring 0 is only half of it. The reverse edge used to be "the idle reading is UNDER the threshold", and
  // with a threshold of 0 no reading ever is — so the strictest policy would have meant "lock now, and never
  // resume on its own again". What actually says someone is here is the OS idle clock resetting.
  const { al, captured, power, lock } = harness({ overrides: { idleThresholdMs: 0 } });
  al.start();
  power.idle = 5;
  captured.poll();
  assert.deepStrictEqual(lock.reasons, ['idle'], 'idle at all -> locked');
  assert.strictEqual(lock.appLocked, true);

  power.idle = 0;
  captured.poll(); // a key pressed: the OS clock resets
  assert.ok(
    (lock.resumes || 0) >= 1,
    'the reverse edge fires on the clock dropping, not on being under a threshold',
  );
  assert.strictEqual(lock.appLocked, false, 'and the person is back at their computer');

  // Still latched correctly afterwards: a fresh idle stretch locks again, exactly once.
  power.idle = 9;
  captured.poll();
  assert.deepStrictEqual(lock.reasons, ['idle', 'idle'], 'a new idle stretch locks again');
  power.idle = 12;
  captured.poll();
  assert.deepStrictEqual(
    lock.reasons,
    ['idle', 'idle'],
    'and does not re-fire while it stays idle',
  );
});
