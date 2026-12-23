import test from 'node:test';
import assert from 'node:assert';
import { SyncStatusHub } from '#built/main/sync/sync-status-hub.js';
import type { HelperEvents, MustActItem, StatusHubDeps } from '#built/main/sync/sync-status-hub.js';
import { STATE } from '#built/main/sync/sync-status-model.js';
import type { SyncStatus } from '#built/main/sync/sync-status-model.js';
import { mustActBody } from '#built/main/views/tray-presentation.js';

function fakeDaemon() {
  const ls: [string, (d: unknown) => void][] = [];
  return {
    on(e: string, cb: (d: unknown) => void) {
      ls.push([e, cb]);
      return this;
    },
    emit(e: string, d: unknown) {
      for (const [ev, cb] of ls) if (ev === e) cb(d);
    },
  };
}

type Toast = Parameters<NonNullable<StatusHubDeps['onToast']>>[0];

function harness(deps: StatusHubDeps = {}) {
  const statuses: SyncStatus[] = [];
  const notifies: MustActItem[] = [];
  const toasts: Toast[] = [];
  const daemon = fakeDaemon();
  const hub = new SyncStatusHub({
    // The fake implements only the 'on' subscription the hub uses (typed loosely as an emitter).
    daemon: daemon as unknown as HelperEvents,
    onStatus: (m) => statuses.push(m),
    onNotify: (n) => notifies.push(n),
    onToast: (t) => toasts.push(t),
    hasSecureStore: true,
    online: true,
    ...deps,
  });
  return { hub, daemon, statuses, notifies, toasts };
}

test('emits the computed status on change and suppresses no-op re-emits', () => {
  // A fixed clock so two identical successes stamp the same last-synced time: an unchanged picture must
  // not re-emit. (A success at a genuinely later instant SHOULD re-emit — that is covered separately.)
  const { hub, daemon, statuses } = harness({ now: () => 5000 });
  daemon.emit('ready', { encrypted: true }); // the helper is up (until then, sync is honestly paused)
  hub.setVaults(['a']);
  hub.recordOutcome('a', { result: 'ok', resyncRequired: false });
  const n = statuses.length;
  hub.recordOutcome('a', { result: 'ok', resyncRequired: false }); // same picture, same instant
  assert.strictEqual(statuses.length, n, 'an unchanged recompute does not re-emit');
  assert.strictEqual(statuses[statuses.length - 1].state, STATE.UP_TO_DATE);
});

test('the locked glance honours the LIVE device identity: a device vault keeps its state only while deviceLive, else paused-locked', () => {
  const { hub, daemon } = harness();
  daemon.emit('ready', { encrypted: true });
  hub.setVaults(['d']);
  hub.setRunning('d', true, 'device'); // stamp the device credential path
  hub.recordOutcome('d', { result: 'ok' }); // up to date; via stays 'device'
  hub.setLocked(true);
  hub.setDeviceLive(true);
  assert.strictEqual(
    hub.current().vaults.find((v) => v.vault === 'd')?.state,
    STATE.UP_TO_DATE,
    'a live device vault keeps its state under the lock',
  );
  hub.setDeviceLive(false);
  const d = hub.current().vaults.find((v) => v.vault === 'd');
  assert.ok(d);
  assert.deepStrictEqual(
    [d.state, d.reason],
    [STATE.PAUSED, 'locked'],
    'a device vault with no live identity reads paused-locked, not a stale green',
  );
});

test('daemon lifecycle drives the state: crash -> paused(reconnecting), crash-loop -> sync problem, resume -> starting', () => {
  const { hub, daemon, statuses, notifies } = harness();
  hub.setVaults(['a']);
  hub.recordOutcome('a', { result: 'ok' });
  daemon.emit('exit', { code: 1 });
  assert.strictEqual(hub.current().state, STATE.PAUSED);
  assert.strictEqual(hub.current().reason, 'reconnecting');
  daemon.emit('crash-loop', { restarts: 5 });
  assert.strictEqual(hub.current().state, STATE.SYNC_PROBLEM);
  assert.ok(
    notifies.some((x) => x.scope === 'daemon' && x.reason === 'sync-stopped'),
    'a stuck helper raises one must-act notification',
  );
  daemon.emit('resume', {});
  assert.strictEqual(hub.current().reason, 'reconnecting'); // starting again, below the ceiling
  assert.ok(statuses.length > 0);
});

test("daemon 'ready' with an unreadable-state reason is a non-retrying sync problem, not a benign no-store", () => {
  const { hub, daemon } = harness();
  hub.setVaults(['a']);
  // The wrapped key won't unwrap on this machine: the saved state EXISTS but is locked. A sync PROBLEM,
  // never a calm 'starting'/'reconnecting', and never a benign 'unavailable'.
  daemon.emit('ready', { encrypted: false, reason: 'db-key-unreadable' });
  assert.strictEqual(hub.current().state, STATE.SYNC_PROBLEM);
  assert.strictEqual(hub.current().reason, 'state-unreadable');
  // The database itself won't open — same honest problem.
  daemon.emit('ready', { encrypted: false, reason: 'db-unreadable' });
  assert.strictEqual(hub.current().state, STATE.SYNC_PROBLEM);
  assert.strictEqual(hub.current().reason, 'state-unreadable');
  // A later clean start clears it (the store recovered).
  daemon.emit('ready', { encrypted: true });
  assert.notStrictEqual(hub.current().state, STATE.SYNC_PROBLEM);
});

test("daemon 'ready' encrypted:false with a no-secure-store reason is a benign unavailable, not a problem", () => {
  const { hub, daemon } = harness();
  hub.setVaults(['a']);
  daemon.emit('ready', { encrypted: false, reason: 'no-secure-store' });
  assert.strictEqual(hub.current().state, STATE.UNAVAILABLE);
});

test('the notification says what is wrong, from exactly what the hub hands over', () => {
  const { hub, daemon, notifies } = harness();
  hub.setVaults(['a']);
  const textOf = (reason: string) =>
    mustActBody(notifies.find((n) => n.reason === reason) as MustActItem, {
      name: 'Finance',
      pinned: '1.70.0',
    });

  daemon.emit('crash-loop', { restarts: 5 });
  assert.strictEqual(
    textOf('sync-stopped'),
    'Sync stopped working. Your files are safe. Use Restart sync in the DockVault tray menu.',
  );
  daemon.emit('resume', {});
  daemon.emit('ready', {});

  hub.recordCondition('a', {
    state: STATE.SYNC_PROBLEM,
    reason: 'helper-not-ready',
    sub: 'version-mismatch',
    installed: '1.60.0',
  });
  assert.strictEqual(
    textOf('helper-not-ready'),
    'The sync helper (rclone) is version 1.60.0, but this app needs 1.70.0.',
  );

  hub.recordCondition('a', { state: STATE.NEEDS_DECISION, reason: 'folder-missing' });
  assert.match(
    textOf('folder-missing'),
    /^The folder for Finance can't be found .* Nothing was changed; your vault on the server is untouched\.$/,
  );

  hub.recordCondition('a', { state: STATE.NEEDS_DECISION, reason: 'needs-unlock' });
  assert.strictEqual(textOf('needs-unlock'), 'Unlock Finance to sync it. Your files are safe.');
});

test('a helper that is not ready raises ONE notification for the app, however many vaults refuse on it', () => {
  const { hub, notifies } = harness();
  hub.setVaults(['a', 'b', 'c']);
  const notReady = { state: STATE.SYNC_PROBLEM, reason: 'helper-not-ready', sub: 'binary-missing' };
  for (const v of ['a', 'b', 'c']) hub.recordCondition(v, notReady);
  // A vault-specific problem next to it still gets its own.
  hub.recordCondition('c', { state: STATE.NEEDS_DECISION, reason: 'needs-unlock' });
  const helper = notifies.filter((n) => n.reason === 'helper-not-ready');
  assert.strictEqual(helper.length, 1, 'one notice, not one per vault');
  assert.strictEqual(helper[0].scope, 'helper');
  assert.match(mustActBody(helper[0]), /sync helper file is missing/);
  assert.ok(notifies.some((n) => n.scope === 'vault' && n.reason === 'needs-unlock'));
  // One vault clearing does not re-notify while another still refuses on it.
  hub.recordOutcome('a', { result: 'ok' });
  hub.recordCondition('a', notReady);
  assert.strictEqual(notifies.filter((n) => n.reason === 'helper-not-ready').length, 1);
  // Once every vault is clear of it, a return is a new notice. ('c' already shows needs-unlock instead.)
  for (const v of ['a', 'b']) hub.recordOutcome(v, { result: 'ok' });
  hub.recordCondition('b', notReady);
  assert.strictEqual(notifies.filter((n) => n.reason === 'helper-not-ready').length, 2);
});

test('a must-act item notifies once, not on every recompute, and re-notifies only after it clears and recurs', () => {
  const { hub, notifies } = harness();
  hub.setVaults(['a']);
  hub.recordOutcome('a', { result: 'conflict-keep-both' });
  assert.strictEqual(notifies.length, 1);
  hub.setRunning('a', true); // a recompute that keeps the conflict outstanding
  hub.setRunning('a', false);
  assert.strictEqual(notifies.length, 1, 'still just the one notification');
  hub.recordOutcome('a', { result: 'ok' }); // cleared
  hub.recordOutcome('a', { result: 'conflict-keep-both' }); // recurs
  assert.strictEqual(notifies.length, 2, 're-announced after clearing and recurring');
});

test('lock pauses a clean vault (no notification) but never hides an unresolved item', () => {
  const { hub, notifies } = harness();
  hub.setVaults(['a']);
  hub.recordOutcome('a', { result: 'ok' });
  hub.setLocked(true);
  assert.strictEqual(hub.current().state, STATE.PAUSED);
  assert.strictEqual(notifies.length, 0, 'a plain locked-and-clean vault is not a must-act');
  hub.recordOutcome('a', { result: 'conflict-keep-both' });
  assert.strictEqual(
    hub.current().state,
    STATE.NEEDS_DECISION,
    'a locked vault with a conflict is a decision, not merely paused',
  );
  assert.strictEqual(notifies.length, 1);
});

test('no secure store => unavailable; no vaults => not-configured', () => {
  const a = harness({ hasSecureStore: false });
  assert.strictEqual(a.hub.current().state, STATE.UNAVAILABLE);
  const b = harness();
  assert.strictEqual(b.hub.current().state, STATE.NOT_CONFIGURED);
});

test('"Last synced" is stamped only by a successful run, and advances with each later success', () => {
  let clock = 1000;
  const { hub } = harness({ now: () => clock });
  hub.setVaults(['a']);
  const at = () => hub.current().vaults.find((v) => v.vault === 'a')?.lastSyncedAt;
  assert.strictEqual(at(), null, 'never synced yet -> no last-synced time');
  hub.recordOutcome('a', { result: 'error' });
  assert.strictEqual(at(), null, 'a failed run does not stamp a last-synced time');
  hub.recordOutcome('a', { result: 'conflict-keep-both' });
  assert.strictEqual(at(), null, 'a conflict (needs a decision) does not stamp a last-synced time');
  clock = 2000;
  hub.recordOutcome('a', { result: 'ok' });
  assert.strictEqual(at(), 2000, 'a success stamps the time');
  hub.recordOutcome('a', { result: 'needs-resync', resyncRequired: true });
  assert.strictEqual(
    at(),
    2000,
    'a later blocked run leaves the last SUCCESS time untouched, not cleared',
  );
  clock = 3000;
  hub.recordOutcome('a', { result: 'resync-ok', resyncRequired: false });
  assert.strictEqual(at(), 3000, 'a later success advances it');
});

test('the first successful sync of a vault toasts once; failures never toast, later successes do not re-toast', () => {
  const { hub, toasts } = harness({ now: () => 42 });
  hub.setVaults(['a', 'b']);
  hub.recordOutcome('a', { result: 'error' });
  hub.recordOutcome('a', { result: 'auth-failed' });
  assert.strictEqual(toasts.length, 0, 'no toast until a real success');
  hub.recordOutcome('a', { result: 'resync-ok' });
  assert.deepStrictEqual(
    toasts,
    [{ scope: 'vault', vault: 'a', kind: 'first-success' }],
    'the first success toasts once, naming the vault (so the layer can offer Open folder)',
  );
  hub.recordOutcome('a', { result: 'ok' });
  assert.strictEqual(toasts.length, 1, 'a later success does not re-toast');
  hub.recordOutcome('b', { result: 'ok' });
  assert.strictEqual(toasts.length, 2, 'a different vault gets its own first-success toast');
  assert.strictEqual(toasts[1].vault, 'b');
});

test('a first-success toast carries no file count and no credential-shaped field', () => {
  const { hub, toasts } = harness();
  hub.setVaults(['a']);
  hub.recordOutcome('a', { result: 'ok' });
  const blob = JSON.stringify(toasts);
  for (const forbidden of ['count', 'files', 'password', 'hostKeys', 'token', 'path']) {
    assert.strictEqual(blob.includes(forbidden), false, `the toast carries no "${forbidden}"`);
  }
});

test('the emitted model is cred-free (no credential, host key, token, or user field anywhere)', () => {
  const { hub, statuses } = harness();
  hub.setVaults(['a']);
  hub.recordOutcome('a', { result: 'auth-failed' });
  const blob = JSON.stringify(statuses);
  for (const forbidden of [
    'password',
    'hostKeys',
    'host',
    'token',
    'obscured',
    'credential',
    'expiresAt',
    'secret',
  ]) {
    assert.strictEqual(blob.includes(forbidden), false, `no "${forbidden}" on the status surface`);
  }
});
