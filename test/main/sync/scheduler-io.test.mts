import test from 'node:test';
import assert from 'node:assert';
import {
  makeRunEffects,
  makeVerifyEligible,
  makeSession,
  makeSchedulerIo,
  applySchedulerEvent,
  conditionForReason,
  StatusSink,
} from '#built/main/ipc/scheduler-io.js';
import type { SchedulerDeps } from '#built/main/ipc/scheduler-io.js';
import type { SchedulerEvent, SchedulerIo } from '#built/main/sync/sync-scheduler.js';
import type { SyncRunSpec } from '#built/daemon/protocol.js';
import { SyncStatusHub } from '#built/main/sync/sync-status-hub.js';
import { STATE } from '#built/main/sync/sync-status-model.js';

// A hub with one configured vault; assert the PER-VAULT computed state after applying each event, so
// the mapping is checked by its observable consequence in the real status model.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// The fakes below supply only the dependencies the case exercises; the code under test never reads the rest.
const partialDeps = (deps: object) => deps as SchedulerDeps;
// makeSchedulerIo's result with the optional members the real one always fills in.
const fullIo = (io: ReturnType<typeof makeSchedulerIo>) =>
  io as Required<Pick<SchedulerIo, 'runState' | 'session' | 'helperReady' | 'vaultHasPassword'>> &
    typeof io;
// An Error carrying the extra field the server client attaches.
const errorWith = (message: string, extra: object) => Object.assign(new Error(message), extra);
function hubWithVault() {
  const hub = new SyncStatusHub({ locked: false, online: true });
  hub.setVaults(['v1']);
  return hub;
}
const vaultOf = (hub: SyncStatusHub) => {
  const v = hub.current().vaults.find((x) => x.vault === 'v1');
  if (!v) throw new Error('no v1 in the status');
  return v;
};

test('run effects map the scheduler spec onto the helper call; a resync is ALWAYS a resync call', async () => {
  const seen: SyncRunSpec[] = [];
  const daemon = {
    runSync: async (spec: SyncRunSpec) => {
      seen.push(spec);
      return { ok: true, ran: true, result: 'ok' };
    },
  };
  const fx = makeRunEffects(daemon);
  await fx.runSync({ vaultId: 'v1', local: '/l', remotePath: 'V1' });
  await fx.runResync({ vaultId: 'v1', local: '/l', remotePath: 'V1' });
  assert.deepStrictEqual(
    seen[0],
    { vault: 'v1', local: '/l', remotePath: 'V1' },
    'a normal run carries no resync',
  );
  assert.strictEqual(seen[0].resync, undefined);
  assert.deepStrictEqual(
    seen[1],
    { vault: 'v1', local: '/l', remotePath: 'V1', resync: true },
    'a resync run is sent as a resync',
  );
});

const remotePathForVault = (name) => {
  const parts = String(name)
    .split(/[\\/]+/)
    .filter(Boolean);
  if (parts.length !== 1 || parts[0] === '..') throw new Error('one segment only');
  return parts[0];
};

test('verifyEligible re-fetches fresh, finds the vault, and re-derives the remote from the CURRENT name', async () => {
  const verify = makeVerifyEligible({
    fetchStandard: async () => ({ vaults: [{ vaultId: 'v1', vaultName: 'Renamed' }] }),
    remotePathForVault,
  });
  const r = await verify('v1');
  assert.deepStrictEqual(
    r,
    { ok: true, remotePath: 'Renamed', vaultName: 'Renamed' },
    'remote follows the current name, not a stored one',
  );
});

test('verifyEligible fails closed when the vault is absent (re-tiered to zero-knowledge / removed)', async () => {
  const verify = makeVerifyEligible({
    fetchStandard: async () => ({ vaults: [{ vaultId: 'other', vaultName: 'Other' }] }),
    remotePathForVault,
  });
  assert.deepStrictEqual(await verify('v1'), { ok: false, reason: 'not-standard-or-removed' });
});

test('verifyEligible fails closed when the fresh fetch fails (never syncs on a stale/absent list)', async () => {
  const verify = makeVerifyEligible({
    fetchStandard: async () => {
      throw errorWith('401', { reason: 'no-session' });
    },
    remotePathForVault,
  });
  assert.deepStrictEqual(await verify('v1'), { ok: false, reason: 'no-session' });
});

test('verifyEligible fails closed when the current name is no longer a single safe segment', async () => {
  const verify = makeVerifyEligible({
    fetchStandard: async () => ({ vaults: [{ vaultId: 'v1', vaultName: '../escape' }] }),
    remotePathForVault,
  });
  assert.deepStrictEqual(await verify('v1'), { ok: false, reason: 'bad-vault-name' });
});

test('verifyEligible: a genuine transport failure is a retryable vault-list-unavailable', async () => {
  const verify = makeVerifyEligible({
    fetchStandard: async () => {
      throw errorWith('server down', { status: 503 });
    },
    remotePathForVault,
  });
  assert.deepStrictEqual(await verify('v1'), { ok: false, reason: 'vault-list-unavailable' });
});

test('verifyEligible: a 401/403 on the vault list reads as no-session (sign-in), not a generic transport failure', async () => {
  for (const status of [401, 403]) {
    const verify = makeVerifyEligible({
      fetchStandard: async () => {
        throw errorWith(`could not load the vault list (status ${status})`, { status });
      },
      remotePathForVault,
    });
    // The status alone would read as a transport failure; the 401/403 split must win so the person is shown
    // "sign in", not "vault list unavailable" — and conditionForReason maps no-session to sign-in-needed.
    assert.deepStrictEqual(
      await verify('v1'),
      { ok: false, reason: 'no-session' },
      `status ${status}`,
    );
  }
});

test('verifyEligible: a CODE fault (no status, no network code) is a non-retryable internal-error, not a retryable list-unavailable', async () => {
  const verify = makeVerifyEligible({
    fetchStandard: async () => {
      throw new TypeError('x is not a function');
    }, // a bug in our own path
    remotePathForVault,
  });
  assert.deepStrictEqual(await verify('v1'), { ok: false, reason: 'internal-error' });
});

test('applySchedulerEvent: a dispatched run is quiet until it transfers; a transfer shows syncing; done records the outcome', () => {
  const hub = hubWithVault();
  applySchedulerEvent(hub, 'v1', { phase: 'running' });
  assert.strictEqual(
    vaultOf(hub).running,
    true,
    'the running flag is set at dispatch (it drives the Sync-now affordance)',
  );
  assert.notStrictEqual(
    vaultOf(hub).state,
    STATE.SYNCING,
    'a dispatched-but-scanning run does NOT read syncing — quiet until bytes move',
  );
  hub.recordProgress('v1', { files: 2, bytes: 1048576 });
  assert.strictEqual(vaultOf(hub).state, STATE.SYNCING, 'once real bytes move, it reads syncing');
  assert.deepStrictEqual(
    { files: vaultOf(hub).progress?.files, bytes: vaultOf(hub).progress?.bytes },
    { files: 2, bytes: 1048576 },
    'carrying the two aggregate counts',
  );
  applySchedulerEvent(hub, 'v1', {
    phase: 'done',
    outcome: { result: 'ok', resyncRequired: false },
  });
  assert.strictEqual(vaultOf(hub).state, STATE.UP_TO_DATE);
  assert.strictEqual(vaultOf(hub).running, false);
  assert.strictEqual(vaultOf(hub).progress, null, 'progress is cleared when the run completes');
});

test('applySchedulerEvent: a conflict outcome reads needs-decision, not up-to-date', () => {
  const hub = hubWithVault();
  applySchedulerEvent(hub, 'v1', {
    phase: 'done',
    outcome: { result: 'conflict-keep-both', resyncRequired: false },
  });
  assert.strictEqual(vaultOf(hub).state, STATE.NEEDS_DECISION);
});

test('applySchedulerEvent: an error reads as a sync problem and is never left running', () => {
  const hub = hubWithVault();
  applySchedulerEvent(hub, 'v1', { phase: 'running' });
  applySchedulerEvent(hub, 'v1', { phase: 'error', reason: 'run-failed' });
  assert.strictEqual(vaultOf(hub).state, STATE.SYNC_PROBLEM);
  assert.strictEqual(vaultOf(hub).running, false);
});

test('applySchedulerEvent: a code fault (internal-error / provider-error) is a distinct non-retrying sync problem, in any phase', () => {
  // Pre-dispatch: an eligibility or mint code fault surfaces as a refused/paused reason.
  let hub = hubWithVault();
  applySchedulerEvent(hub, 'v1', { phase: 'refused', reason: 'internal-error' });
  assert.strictEqual(vaultOf(hub).state, STATE.SYNC_PROBLEM);
  assert.strictEqual(
    vaultOf(hub).reason,
    'sync-error',
    'a distinct sync-error, not the generic retryable error',
  );
  // Run-time: the per-step credential provider threw, surfacing as a skipped reason mid-resync.
  hub = hubWithVault();
  applySchedulerEvent(hub, 'v1', { phase: 'skipped', reason: 'provider-error' });
  assert.strictEqual(vaultOf(hub).state, STATE.SYNC_PROBLEM);
  assert.strictEqual(vaultOf(hub).reason, 'sync-error');
});

test('applySchedulerEvent: helper-not-ready is a non-retrying sync problem even for an UNKNOWN sub, carrying the sub detail', () => {
  const hub = hubWithVault();
  // The gate sets reason='helper-not-ready' unconditionally; an unknown/new sub must NOT fall through to the
  // calm paused/retrying default — it stays a fail-closed SYNC_PROBLEM, the sub carried ONLY as a detail.
  applySchedulerEvent(hub, 'v1', {
    phase: 'refused',
    reason: 'helper-not-ready',
    sub: 'some-brand-new-sub',
    installed: '1.60.0',
  });
  const v = vaultOf(hub);
  assert.strictEqual(
    v.state,
    STATE.SYNC_PROBLEM,
    'never the calm paused/retrying — fail-closed at the condition edge',
  );
  assert.strictEqual(v.reason, 'helper-not-ready');
  assert.strictEqual(
    v.sub,
    'some-brand-new-sub',
    'the sub rides as a detail, never as the state-deciding reason',
  );
  assert.strictEqual(v.installed, '1.60.0');
});

test('applySchedulerEvent: blocked marks the resync-owed latch (needs a decision), does no work', () => {
  const hub = hubWithVault();
  applySchedulerEvent(hub, 'v1', { phase: 'blocked', reason: 'needs-repair' });
  assert.strictEqual(vaultOf(hub).state, STATE.NEEDS_DECISION);
  assert.strictEqual(vaultOf(hub).resyncRequired, true);
  assert.strictEqual(vaultOf(hub).running, false);
});

test('applySchedulerEvent: genuinely transient skips keep the last honest state (never a false "syncing")', () => {
  const transient: SchedulerEvent[] = [
    { phase: 'queued' },
    { phase: 'paused', reason: 'waiting-to-reconnect' },
    { phase: 'skipped', reason: 'paused-locked' },
    { phase: 'skipped', reason: 'state-uncertain' },
  ];
  for (const ev of transient) {
    const hub = hubWithVault();
    applySchedulerEvent(hub, 'v1', { phase: 'running' });
    applySchedulerEvent(hub, 'v1', ev);
    assert.strictEqual(
      vaultOf(hub).running,
      false,
      `${ev.phase}/${ev.reason || ''} clears running`,
    );
    assert.strictEqual(
      vaultOf(hub).state,
      STATE.WAITING,
      `${ev.phase}/${ev.reason || ''} keeps the calm waiting state`,
    );
  }
});

test('applySchedulerEvent: a PERSISTENT refusal never keeps a stale green — it surfaces a cant-run condition', () => {
  const cases: [SchedulerEvent, string, string][] = [
    [
      { phase: 'refused', reason: 'not-standard-or-removed' },
      STATE.NEEDS_DECISION,
      'vault-unavailable',
    ],
    [{ phase: 'refused', reason: 'bad-vault-name' }, STATE.NEEDS_DECISION, 'vault-unavailable'],
    [{ phase: 'refused', reason: 'folder-insecure' }, STATE.NEEDS_DECISION, 'folder-insecure'],
    [{ phase: 'refused', reason: 'folder-rejected' }, STATE.NEEDS_DECISION, 'folder-rejected'],
    [{ phase: 'refused', reason: 'folder-problem' }, STATE.NEEDS_DECISION, 'folder-problem'],
    [{ phase: 'skipped', reason: 'no-session' }, STATE.NEEDS_DECISION, 'sign-in-needed'],
  ];
  for (const [ev, state, reason] of cases) {
    const hub = hubWithVault();
    applySchedulerEvent(hub, 'v1', {
      phase: 'done',
      outcome: { result: 'ok', resyncRequired: false },
    });
    assert.strictEqual(vaultOf(hub).state, STATE.UP_TO_DATE, 'starts up-to-date');
    applySchedulerEvent(hub, 'v1', ev);
    assert.strictEqual(
      vaultOf(hub).state,
      state,
      `${ev.reason} -> ${state} (never left reading up-to-date)`,
    );
    assert.strictEqual(vaultOf(hub).reason, reason);
  }
});

test('applySchedulerEvent: consent-declined reads as calm WAITING (a re-offerable choice), not an alert', () => {
  const hub = hubWithVault();
  applySchedulerEvent(hub, 'v1', { phase: 'skipped', reason: 'consent-declined' });
  assert.strictEqual(vaultOf(hub).state, STATE.WAITING);
  assert.strictEqual(vaultOf(hub).reason, 'consent-needed');
});

test('a consent-declined skip raises NO must-act — so a declined manual press is the one safe zero-toast path', () => {
  // The manual-completion hook stays silent on consent-declined (don't nag a decline). That is only safe if the
  // same skip raises no hub must-act either — otherwise dropping it would leave the press with zero answer AND
  // a swallowed must-act. WAITING is not in the hub's must-act set, so onNotify is never called for it.
  const notifies: unknown[] = [];
  const hub = new SyncStatusHub({ locked: false, online: true, onNotify: (n) => notifies.push(n) });
  hub.setVaults(['v1']);
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'skipped', reason: 'consent-declined' });
  assert.strictEqual(
    vaultOf(hub).state,
    STATE.WAITING,
    'a declined press reads WAITING, and says why',
  );
  assert.deepStrictEqual(
    notifies,
    [],
    'and raises no must-act — nothing for the manual hook to drop; the intentional silence is safe',
  );
});

test('applySchedulerEvent: a host-key-mismatch from ANY phase takes the must-act path, not a calm retry', () => {
  const mismatches: SchedulerEvent[] = [
    { phase: 'paused', reason: 'host-key-mismatch' },
    { phase: 'refused', reason: 'host-key-mismatch' },
  ];
  for (const ev of mismatches) {
    const hub = hubWithVault();
    applySchedulerEvent(hub, 'v1', {
      phase: 'done',
      outcome: { result: 'ok', resyncRequired: false },
    });
    applySchedulerEvent(hub, 'v1', ev);
    assert.strictEqual(
      vaultOf(hub).state,
      STATE.SYNC_PROBLEM,
      `${ev.phase} host-key-mismatch -> sync problem`,
    );
    assert.strictEqual(vaultOf(hub).reason, 'host-key-mismatch');
  }
});

test('applySchedulerEvent: a cant-run condition clears once the vault actually runs again', () => {
  const hub = hubWithVault();
  applySchedulerEvent(hub, 'v1', { phase: 'skipped', reason: 'no-session' });
  assert.strictEqual(vaultOf(hub).state, STATE.NEEDS_DECISION);
  applySchedulerEvent(hub, 'v1', { phase: 'running' });
  assert.notStrictEqual(
    vaultOf(hub).state,
    STATE.NEEDS_DECISION,
    'a real run clears the sign-in condition',
  );
  assert.strictEqual(
    vaultOf(hub).state,
    STATE.WAITING,
    'now scanning (not yet transferring), so calm waiting, not syncing',
  );
  applySchedulerEvent(hub, 'v1', {
    phase: 'done',
    outcome: { result: 'ok', resyncRequired: false },
  });
  assert.strictEqual(vaultOf(hub).state, STATE.UP_TO_DATE);
});

test('applySchedulerEvent: a transient skip does NOT erase a persistent condition (no flip back to green)', () => {
  const hub = hubWithVault();
  applySchedulerEvent(hub, 'v1', {
    phase: 'done',
    outcome: { result: 'ok', resyncRequired: false },
  });
  applySchedulerEvent(hub, 'v1', { phase: 'refused', reason: 'not-standard-or-removed' }); // persistent -> condition
  assert.strictEqual(vaultOf(hub).state, STATE.NEEDS_DECISION);
  applySchedulerEvent(hub, 'v1', { phase: 'skipped', reason: 'paused-locked' }); // a transient tick in between
  assert.strictEqual(
    vaultOf(hub).state,
    STATE.NEEDS_DECISION,
    'the condition survives a lock — never flips back to up-to-date',
  );
  assert.strictEqual(vaultOf(hub).reason, 'vault-unavailable');
});

test('applySchedulerEvent: an older/unverifiable server reads calm cannot-verify-yet, not a bare retry', () => {
  const hub = hubWithVault();
  applySchedulerEvent(hub, 'v1', { phase: 'paused', reason: 'host-key-unavailable' });
  assert.strictEqual(vaultOf(hub).state, STATE.PAUSED);
  assert.strictEqual(vaultOf(hub).reason, 'cannot-verify-yet');
});

function hubWithNotify() {
  const notes: unknown[] = [];
  const hub = new SyncStatusHub({ locked: false, online: true, onNotify: (n) => notes.push(n) });
  hub.setVaults(['v1']);
  return { hub, notes };
}

test('StatusSink: a run error below the threshold reads calm "retrying" with no notification', () => {
  const { hub, notes } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'error', reason: 'run-failed' });
  sink.apply('v1', { phase: 'error', reason: 'run-failed' });
  assert.strictEqual(vaultOf(hub).state, STATE.PAUSED);
  assert.strictEqual(vaultOf(hub).reason, 'retrying');
  assert.deepStrictEqual(notes, [], 'a single timeout / flap never toasts');
});

test('StatusSink: the threshold-th consecutive error escalates to a sync problem + one must-act', () => {
  const { hub, notes } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'error', reason: 'x' });
  sink.apply('v1', { phase: 'error', reason: 'x' });
  sink.apply('v1', { phase: 'error', reason: 'x' }); // 3rd -> sync problem
  assert.strictEqual(vaultOf(hub).state, STATE.SYNC_PROBLEM);
  assert.strictEqual(notes.length, 1, 'the must-act fires once at escalation');
});

test('StatusSink: any completed run resets the streak', () => {
  const { hub } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'error', reason: 'x' });
  sink.apply('v1', { phase: 'error', reason: 'x' }); // streak 2
  sink.apply('v1', { phase: 'done', outcome: { result: 'ok', resyncRequired: false } }); // reset
  assert.strictEqual(vaultOf(hub).state, STATE.UP_TO_DATE);
  sink.apply('v1', { phase: 'error', reason: 'x' }); // streak back to 1 -> retrying, not a problem
  assert.strictEqual(vaultOf(hub).state, STATE.PAUSED);
  assert.strictEqual(vaultOf(hub).reason, 'retrying');
});

test('StatusSink: a host-key-mismatch is an immediate alert, never thresholded as a retry', () => {
  const { hub } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'paused', reason: 'host-key-mismatch' });
  assert.strictEqual(vaultOf(hub).state, STATE.SYNC_PROBLEM);
  assert.strictEqual(vaultOf(hub).reason, 'host-key-mismatch');
});

test('StatusSink: non-error events map straight through (running sets the flag; a transfer shows syncing)', () => {
  const { hub } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'running' });
  assert.strictEqual(
    vaultOf(hub).running,
    true,
    'a running event maps straight through (not thresholded like a failure)',
  );
  hub.recordProgress('v1', { files: 1, bytes: 2048 });
  assert.strictEqual(vaultOf(hub).state, STATE.SYNCING, 'once it transfers, it reads syncing');
});

test('StatusSink: persistent PRE-DISPATCH failures escalate too (a mint outage never reads calm forever)', () => {
  const { hub, notes } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'paused', reason: 'mint-failed' });
  sink.apply('v1', { phase: 'paused', reason: 'mint-failed' });
  assert.strictEqual(vaultOf(hub).state, STATE.PAUSED, 'the first couple read calm retrying');
  assert.deepStrictEqual(notes, []);
  sink.apply('v1', { phase: 'refused', reason: 'vault-list-unavailable' }); // same streak, mixed pre-dispatch causes
  assert.strictEqual(vaultOf(hub).state, STATE.SYNC_PROBLEM);
  assert.strictEqual(vaultOf(hub).reason, 'not-syncing');
  assert.strictEqual(notes.length, 1, 'one calm "not syncing" notification at escalation');
});

// The down-helper lane (a daemon crash/wedge) is RETRYABLE: a couple of ticks read calm ('helper-unavailable',
// shown as reconnecting), but a helper that stays down must NOT read "reconnecting" forever — it escalates to
// 'sync-stopped'/restart, the ONE honest remedy for a crashed OR wedged helper, never 'not-syncing'/"check your
// connection" (which misattributes the cause and offers no working fix). It never reaches the env-var dialog.
test('StatusSink: a persistent DOWN helper (helper-unavailable) reads calm (reconnecting) then escalates to sync-stopped/restart, never not-syncing', () => {
  const { hub, notes } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'paused', reason: 'helper-unavailable' });
  sink.apply('v1', { phase: 'paused', reason: 'helper-unavailable' });
  assert.strictEqual(vaultOf(hub).state, STATE.PAUSED, 'the first couple read calm');
  assert.strictEqual(
    vaultOf(hub).reason,
    'helper-unavailable',
    'reason is helper-unavailable (shown as reconnecting), never helper-not-ready',
  );
  assert.deepStrictEqual(notes, [], 'no alarm while it is still a calm reconnect');
  sink.apply('v1', { phase: 'paused', reason: 'helper-unavailable' });
  assert.strictEqual(vaultOf(hub).state, STATE.SYNC_PROBLEM, 'a persistent down helper escalates');
  assert.strictEqual(
    vaultOf(hub).reason,
    'sync-stopped',
    'to sync-stopped/restart — NOT not-syncing/"check your connection", and never the env-var dialog',
  );
  assert.strictEqual(notes.length, 1, 'one escalation notification');
});

// The down lane's classification: a NO-ANSWER transport failure is a CALM, PAUSED, RETRYABLE reason — never the
// non-retrying helper-not-ready SYNC_PROBLEM that drives the "how to fix the sync helper" env-var dialog.
test('conditionForReason: helper-unavailable is a calm PAUSED lane, distinct from the helper-not-ready SYNC_PROBLEM', () => {
  assert.deepStrictEqual(conditionForReason('paused', 'helper-unavailable'), {
    state: STATE.PAUSED,
    reason: 'helper-unavailable',
  });
  assert.deepStrictEqual(conditionForReason('refused', 'helper-not-ready'), {
    state: STATE.SYNC_PROBLEM,
    reason: 'helper-not-ready',
  });
  assert.notStrictEqual(
    conditionForReason('paused', 'helper-unavailable')?.state,
    STATE.SYNC_PROBLEM,
    'a down helper is never a must-act sync problem',
  );
});

test('conditionForReason: device-being-rechecked is a calm PAUSED wait, distinct from the terminal device-secret-stale set-up-again', () => {
  assert.deepStrictEqual(conditionForReason('paused', 'device-being-rechecked'), {
    state: STATE.PAUSED,
    reason: 'device-being-rechecked',
  });
  assert.deepStrictEqual(conditionForReason('refused', 'device-secret-stale'), {
    state: STATE.NEEDS_DECISION,
    reason: 'device-not-recognized',
  });
  assert.notStrictEqual(
    conditionForReason('paused', 'device-being-rechecked')?.state,
    STATE.NEEDS_DECISION,
    'a re-check in progress is never a must-act set-up-again',
  );
});

test('StatusSink: a lock between failures does NOT count toward the streak', () => {
  const { hub } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'paused', reason: 'mint-failed' }); // 1
  sink.apply('v1', { phase: 'skipped', reason: 'paused-locked' }); // not a failure — does not advance
  sink.apply('v1', { phase: 'paused', reason: 'mint-failed' }); // 2
  assert.strictEqual(
    vaultOf(hub).state,
    STATE.PAUSED,
    'still just retrying — a lock did not push it over',
  );
});

test('StatusSink: a completed run resets a pre-dispatch failure streak', () => {
  const { hub } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'paused', reason: 'mint-failed' });
  sink.apply('v1', { phase: 'paused', reason: 'mint-failed' });
  sink.apply('v1', { phase: 'done', outcome: { result: 'ok', resyncRequired: false } });
  assert.strictEqual(vaultOf(hub).state, STATE.UP_TO_DATE);
  sink.apply('v1', { phase: 'paused', reason: 'mint-failed' }); // back to 1 -> retrying, not a problem
  assert.strictEqual(vaultOf(hub).state, STATE.PAUSED);
});

test('StatusSink: an escalated "not-syncing" does not MASK a later, more specific reason', () => {
  const { hub } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'paused', reason: 'mint-failed' });
  sink.apply('v1', { phase: 'paused', reason: 'mint-failed' });
  sink.apply('v1', { phase: 'paused', reason: 'mint-failed' }); // escalates -> not-syncing
  assert.strictEqual(vaultOf(hub).reason, 'not-syncing');
  sink.apply('v1', { phase: 'skipped', reason: 'no-session' }); // a more specific persistent cause arrives
  assert.strictEqual(vaultOf(hub).state, STATE.NEEDS_DECISION);
  assert.strictEqual(
    vaultOf(hub).reason,
    'sign-in-needed',
    'the actionable "sign in" replaces "check your connection"',
  );
});

test('StatusSink: a noop (already-running refusal) leaves the in-flight, transferring run reading syncing', () => {
  const { hub } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'running' });
  hub.recordProgress('v1', { files: 1, bytes: 2048 }); // the live run is actually transferring
  assert.strictEqual(vaultOf(hub).state, STATE.SYNCING);
  sink.apply('v1', { phase: 'noop', reason: 'already-running' });
  assert.strictEqual(
    vaultOf(hub).state,
    STATE.SYNCING,
    'still syncing — the guard refusal did not disturb the live run',
  );
  assert.strictEqual(vaultOf(hub).running, true);
  assert.deepStrictEqual(
    { files: vaultOf(hub).progress?.files, bytes: vaultOf(hub).progress?.bytes },
    { files: 1, bytes: 2048 },
    'progress preserved across the noop',
  );
});

test('StatusSink: a noop neither increments nor resets the failure streak', () => {
  const { hub } = hubWithNotify();
  const sink = new StatusSink(hub);
  sink.apply('v1', { phase: 'error' });
  sink.apply('v1', { phase: 'noop', reason: 'already-running' }); // must not reset
  sink.apply('v1', { phase: 'error' });
  sink.apply('v1', { phase: 'noop', reason: 'already-running' }); // must not count
  sink.apply('v1', { phase: 'error' }); // 3rd REAL error -> escalate (the noops changed nothing)
  assert.strictEqual(
    vaultOf(hub).reason,
    'not-syncing',
    'the noops did not reset the streak; 3 real errors still escalate',
  );
});

test('makeSession: a fresh snapshot yields the three eligibility booleans; not-fresh yields state-uncertain', () => {
  const base = { isAccountUsable: () => true, hasAccount: () => true, isOnline: () => true };
  assert.deepStrictEqual(makeSession({ ...base, snapshotFresh: () => true })(), {
    locked: false,
    accountLive: true,
    deviceLive: false,
    online: true,
  });
  const stale = makeSession({ ...base, snapshotFresh: () => false })();
  assert.strictEqual(
    typeof stale.locked,
    'undefined',
    'no booleans when the run-state view is stale (scheduler reads state-uncertain)',
  );
  assert.strictEqual(stale.uncertain, true);
});

test('makeSession reflects lock / account / online state', () => {
  const s = makeSession({
    isAccountUsable: () => false,
    hasAccount: () => false,
    isOnline: () => false,
    snapshotFresh: () => true,
  })();
  assert.deepStrictEqual(s, { locked: true, accountLive: false, deviceLive: false, online: false });
});

test('makeSchedulerIo assembles the io: run-state from the snapshot, resync routing, refreshCred, verifyEligible', async () => {
  const calls: { ensureSent: string[]; runSync: SyncRunSpec[] } = { ensureSent: [], runSync: [] };
  const snapshot = {
    get: (v: string) => (v === 'v1' ? { lastResult: 'ok', resyncRequired: false } : null),
    fresh: () => true,
  };
  const credCache = {
    ensureSent: async (v: string) => {
      calls.ensureSent.push(v);
      return { ok: true };
    },
  };
  const daemon = {
    runSync: async (spec: SyncRunSpec) => {
      calls.runSync.push(spec);
      return { ok: true, ran: true };
    },
  };
  const io = fullIo(
    makeSchedulerIo(
      partialDeps({
        listConfigured: () => [{ vaultId: 'v1' }],
        snapshot,
        fetchStandard: async () => ({ vaults: [{ vaultId: 'v1', vaultName: 'V1' }] }),
        remotePathForVault: (n) => n,
        secureFolder: () => ({ ok: true }),
        classify: () => ({ ok: true }),
        credCache,
        daemon,
        confirmFirstUpload: async () => true,
        isAccountUsable: () => true,
        hasAccount: () => true,
        vaultHasPassword: (id) => id === 'v1',
        isOnline: () => true,
        onEvent: () => {},
      }),
    ),
  );
  assert.deepStrictEqual(io.runState('v1'), { lastResult: 'ok', resyncRequired: false });
  assert.strictEqual(io.runState('other'), null, 'unknown vault -> never-run');
  assert.deepStrictEqual(io.session(), {
    locked: false,
    accountLive: true,
    deviceLive: false,
    online: true,
  });
  // The per-step credential provider (index.ts) gates on io.hasAccount() before minting each fresh
  // credential; it must be EXPOSED on the io, not only threaded into session — otherwise io.hasAccount()
  // throws a TypeError on every per-step (first-run/resync) request while the dispatch path works.
  assert.strictEqual(typeof io.hasAccount, 'function', 'hasAccount is exposed on the io');
  assert.strictEqual(
    io.hasAccount(),
    true,
    'io.hasAccount() reflects the injected account presence',
  );
  // Same class: the scheduler's auth-failed -> needs-unlock reroute reads io.vaultHasPassword behind a
  // typeof guard, so if it is not exposed the reroute silently dies. It must be on the io, not just a dep.
  assert.strictEqual(
    typeof io.vaultHasPassword,
    'function',
    'vaultHasPassword is exposed on the io',
  );
  assert.strictEqual(
    io.vaultHasPassword('v1'),
    true,
    'io.vaultHasPassword() reflects the injected predicate',
  );
  assert.deepStrictEqual(await io.verifyEligible('v1'), {
    ok: true,
    remotePath: 'V1',
    vaultName: 'V1',
  });
  await io.refreshCred('v1');
  assert.deepStrictEqual(calls.ensureSent, ['v1'], 'refreshCred -> the credential cache');
  await io.runResync({ vaultId: 'v1', local: '/l', remotePath: 'V1' });
  assert.strictEqual(calls.runSync[0].resync, true, 'runResync routes to the resync call');
});

// The scheduler gates BEFORE minting a credential: it asks io.helperReady() and refuses the run if the helper
// isn't ready, so no temp credential is ever produced for a run that can't happen. That guard is `typeof
// io.helperReady === 'function' ? await io.helperReady() : {ok:true}` — so a missing helperReady silently fails
// OPEN (mints anyway). It must be exposed on the io and must forward to the daemon's own readiness report.
test('makeSchedulerIo exposes helperReady, forwarding to the daemon readiness report (the gate-before-mint io contract)', async () => {
  let asked = 0;
  const daemon = {
    runSync: async () => ({ ok: true }),
    syncStatus: async () => {
      asked += 1;
      return { ok: false, sub: 'checksum-mismatch', installed: null };
    },
  };
  const io = fullIo(
    makeSchedulerIo(
      partialDeps({
        snapshot: { get: () => null, fresh: () => true },
        credCache: {},
        daemon,
        isAccountUsable: () => true,
        hasAccount: () => true,
        isOnline: () => true,
      }),
    ),
  );
  assert.strictEqual(
    typeof io.helperReady,
    'function',
    'helperReady is exposed on the io — else the gate fails open and mints anyway',
  );
  const r = await io.helperReady();
  assert.strictEqual(asked, 1, 'helperReady forwards to daemon.syncStatus');
  assert.deepStrictEqual(
    r,
    { ok: false, sub: 'checksum-mismatch', installed: null },
    'the daemon readiness verdict passes through untouched',
  );
});

test('makeSchedulerIo: session reports uncertain when the snapshot is not fresh (fail-closed carried through)', () => {
  const io = fullIo(
    makeSchedulerIo(
      partialDeps({
        snapshot: { get: () => null, fresh: () => false },
        credCache: {},
        daemon: {},
        isAccountUsable: () => true,
        hasAccount: () => true,
        isOnline: () => true,
      }),
    ),
  );
  assert.strictEqual((io.session() as { uncertain?: true } | null)?.uncertain, true);
});

test('conditionForReason: every way of losing the folder is its own needs-decision, never a calm retry', () => {
  const { STATE } = require('#built/main/sync/sync-status-model.js');
  for (const reason of [
    'folder-missing',
    'folder-marker-missing',
    'folder-other-vault',
    'folder-marker-unreadable',
    'folder-ambiguous',
    'folder-moved-rejected',
    'folder-found-elsewhere',
    'folder-marker-unwritable',
    'config-unwritable',
  ]) {
    assert.deepStrictEqual(conditionForReason('paused', reason), {
      state: STATE.NEEDS_DECISION,
      reason,
    });
  }
});

test('makeRunEffects forwards movedFrom to the helper only when the scheduler set it', async () => {
  const seen: SyncRunSpec[] = [];
  const fx = makeRunEffects({
    runSync: async (spec: SyncRunSpec) => {
      seen.push(spec);
      return {};
    },
  });
  await fx.runSync({ vaultId: 'v', local: '/l', remotePath: 'p', movedFrom: '/old' });
  await fx.runSync({ vaultId: 'v', local: '/l', remotePath: 'p' });
  assert.deepStrictEqual(seen, [
    { vault: 'v', local: '/l', remotePath: 'p', movedFrom: '/old' },
    { vault: 'v', local: '/l', remotePath: 'p' },
  ]);
});
