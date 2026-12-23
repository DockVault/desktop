import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The daemon wires itself to process.parentPort at require time and replies through it. We provide a mock
// parentPort BEFORE requiring, capture the registered message handler once, and drive a single 'init'
// message per test — no Electron, no real utilityProcess. This exercises onInit's honest-failure handling
// directly: the fix for a total silent sync outage, where an openStateDb throw used to escape onInit as a
// {type:'error'} that main dropped, leaving the supervisor stuck 'starting' forever.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
interface DaemonReply {
  type?: string;
  encrypted?: boolean;
  reason?: string;
}
type DaemonHandler = (msg: { data: unknown }) => void;
let daemonHandler = null as DaemonHandler | null;
const port: { postMessage: (m: DaemonReply) => void; on: (e: string, cb: DaemonHandler) => void } =
  {
    postMessage: () => {},
    on: (e, cb) => {
      if (e === 'message') daemonHandler = cb;
    },
  };
Object.defineProperty(process, 'parentPort', { value: port, configurable: true, writable: true });
require('#built/daemon/index.js');

const stateDb = require('#built/main/utils/state-db.js');

// Drive one message through the daemon's real handler and collect everything it replied.
function drive(msg: object) {
  const captured: DaemonReply[] = [];
  port.postMessage = (m) => {
    captured.push(m);
  };
  try {
    daemonHandler?.({ data: msg });
  } finally {
    port.postMessage = () => {};
  }
  return captured;
}
function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dv-dae-'));
}

test('the daemon registered a message handler at require time', () => {
  assert.strictEqual(typeof daemonHandler, 'function');
});

test('onInit: an openStateDb failure replies a typed ready(db-unreadable), never a dropped error', () => {
  const orig = stateDb.openStateDb;
  stateDb.openStateDb = () => {
    throw new Error('cannot open (wrong key / corrupt DB)');
  };
  const dir = tmp();
  try {
    // A key WAS handed in (32 bytes) but the database will not open. onInit must CATCH and reply a typed,
    // bounded ready reason — never let the throw escape and be dropped, which stuck sync silently.
    const out = drive({ type: 'init', dir, dbk: new Uint8Array(32) });
    const ready = out.find((x) => x && x.type === 'ready');
    assert.ok(ready, 'onInit replied ready instead of letting the throw escape');
    assert.strictEqual(ready.encrypted, false);
    assert.strictEqual(ready.reason, 'db-unreadable');
    assert.ok(!out.some((x) => x && x.type === 'error'), 'no dropped {type:error} reply');
  } finally {
    stateDb.openStateDb = orig;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('onInit: no key + a db-key-unreadable reason replies ready(db-key-unreadable), distinct from no-secure-store', () => {
  const dir = tmp();
  try {
    // main handed no key (loadOrMintDBK threw on an existing-but-undecryptable key) but a distinct reason.
    // The daemon must surface THAT (case 3 — the saved state is present but locked), never collapse it to
    // the insecure-backend 'no-secure-store' (case 2), because only case 3 is offered a reset.
    const out = drive({ type: 'init', dir, dbk: null, keyReason: 'db-key-unreadable' });
    const ready = out.find((x) => x && x.type === 'ready');
    assert.ok(ready);
    assert.strictEqual(ready.encrypted, false);
    assert.strictEqual(ready.reason, 'db-key-unreadable');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('onInit: no key and no reason is the benign insecure-backend case (no-secure-store)', () => {
  const dir = tmp();
  try {
    const out = drive({ type: 'init', dir, dbk: null });
    const ready = out.find((x) => x && x.type === 'ready');
    assert.ok(ready);
    assert.strictEqual(ready.encrypted, false);
    assert.strictEqual(ready.reason, 'no-secure-store');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A forget asked for while a run is in flight (a server switch mid-sync) waits for the run to end instead of being
// dropped, and runs after it, so the run's own history write cannot undo it. The run is held by a stubbed engine.
test('sync-forget during a run waits for the run to end, then removes the vault listings', async () => {
  const { RcloneRunner } = require('#built/daemon/rclone-runner.js');
  const syncRun = require('#built/daemon/sync-run.js');
  const syncEngine = require('#built/daemon/sync-engine.js');
  const saved = {
    ready: RcloneRunner.prototype.ready,
    obscure: RcloneRunner.prototype.obscure,
    isVerified: RcloneRunner.prototype.isVerified,
    run: syncRun.runVaultSync,
  };
  RcloneRunner.prototype.ready = async () => ({ version: '1.75.0', raw: '' });
  RcloneRunner.prototype.obscure = async () => 'OBSCURED';
  RcloneRunner.prototype.isVerified = () => true;
  let endRun: (r: object) => void = () => {};
  let runStarted = false;
  syncRun.runVaultSync = () =>
    new Promise((resolve) => {
      runStarted = true;
      endRun = resolve;
    });
  const replies: (DaemonReply & { ok?: boolean })[] = [];
  port.postMessage = (m) => {
    replies.push(m);
  };
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setImmediate(r));
    assert.ok(cond(), 'the daemon answered');
  };
  const dir = tmp();
  try {
    daemonHandler?.({ data: { type: 'init', dir, dbk: null, rclone: { bin: 'rclone' } } });
    daemonHandler?.({
      data: {
        type: 'sftp-cred',
        id: 1,
        bundle: {
          host: 'sync.example',
          port: 2222,
          user: 'u',
          password: 'p',
          hostKeys: 'ssh-ed25519 AAAA',
        },
      },
    });
    await until(() => replies.some((r) => r.type === 'sftp-cred-ack'));
    const workdir = syncEngine.bisyncWorkdir(path.join(dir, 'rclone'), 'v1');
    fs.mkdirSync(workdir, { recursive: true });
    fs.writeFileSync(path.join(workdir, 'listing.lst'), 'x');
    const local = path.join(dir, 'local');
    fs.mkdirSync(local);
    daemonHandler?.({
      data: {
        type: 'sync-run',
        id: 2,
        spec: { vault: 'v1', local, remotePath: 'p', resync: true },
      },
    });
    await until(() => runStarted);

    daemonHandler?.({ data: { type: 'sync-forget', id: 3, vault: 'v1' } });
    const forgot = replies.find((r) => r.type === 'sync-forget-result');
    assert.strictEqual(forgot?.ok, true, 'accepted, not refused');
    assert.ok(fs.existsSync(workdir), 'nothing is removed while the run is in flight');

    endRun({ ran: true, result: 'ok', resyncRequired: false, needsAttention: false, code: 0 });
    await until(() => replies.some((r) => r.type === 'sync-run-result'));
    assert.ok(!fs.existsSync(workdir), 'the listings went once the run ended');
  } finally {
    RcloneRunner.prototype.ready = saved.ready;
    RcloneRunner.prototype.obscure = saved.obscure;
    RcloneRunner.prototype.isVerified = saved.isVerified;
    syncRun.runVaultSync = saved.run;
    port.postMessage = () => {};
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
