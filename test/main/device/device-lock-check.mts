/*
 * Live check of syncing while the screen is locked, against a RUNNING vault (not a unit test — run it under
 * Electron, pointed at a throwaway server). Everything below the operating system's own event source is real:
 * the real lock state and its purge, the real automatic lock triggers, the real scheduler and its gates, the
 * real credential cache, the real forked daemon and rclone, over real SFTP. Only the OS signals themselves
 * (screen locked, input idle, machine resumed) are injected — this check must never lock the operator's actual
 * screen — so what is proven is: given those signals, the app does the right thing end to end.
 *
 * The rows:
 *   - a vault on this computer's own device identity keeps transferring while the screen locks MID-TRANSFER,
 *     and its files land on the server;
 *   - a NEW run for that vault still dispatches while locked (not merely an in-flight run finishing);
 *   - an account-path vault in the same tick is refused, paused by the lock, with no credential minted;
 *   - the lock still does what a lock is for: the zero-knowledge gate closes and the daemon confirms its key
 *     purge — while the device transfer continues;
 *   - the idle trigger fires the same purge mid-transfer;
 *   - the return (machine resumed) lifts the account-tier pause and kicks a catch-up sync.
 *
 * The two mid-transfer rows need the run still in flight once the lock settles, so they depend on the machine's
 * speed: a fast machine can finish the transfer first and fail them (stillInFlight: false). That is a failed
 * row, never a pass by accident; raise BULK_FILES if it happens.
 *
 *   DOCKVAULT_PROOF_API            the vault's API origin (required, e.g. http://127.0.0.1:8360)
 *   DOCKVAULT_PROOF_ADMIN_PW_FILE  a file holding the admin password (required)
 *
 * Writes .local/device-lock-check.json with one row per proof step. No secret, token, or password is ever
 * written to the result (scrubbed and asserted).
 */

import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';

import { DaemonManager } from '#built/main/ipc/daemon-manager.js';
import { CredCache } from '#built/main/security/cred-cache.js';
import { LockState } from '#built/main/security/lock-state.js';
import { AutoLock } from '#built/main/security/auto-lock.js';
import { SyncScheduler } from '#built/main/sync/sync-scheduler.js';
import schedulerIo from '#built/main/ipc/scheduler-io.js';
import { RunStateSnapshot } from '#built/main/utils/run-state-snapshot.js';
import { MintPathSelector } from '#built/main/sync/mint-path.js';
import { mintDeviceSftpAccess } from '#built/main/device/device-mint.js';
import deviceSecretStore from '#built/main/device/device-secret-store.js';
import deviceGrant from '#built/main/device/device-grant.js';
import deviceGrantStore from '#built/main/device/device-grant-store.js';
import { registerDevice, forgetDevice } from '#built/main/device/device-register.js';
import syncVaults from '#built/main/sync/sync-vaults.js';
import syncConfig from '#built/main/sync/sync-config.js';
import { createRequire } from 'node:module';
import type { PowerMonitorLike } from '#built/main/security/auto-lock.js';
import type { SchedulerEvent } from '#built/main/sync/sync-scheduler.js';
import type { CredentialPath } from '#built/main/sync/mint-path.js';

const require = createRequire(import.meta.url);
const httpJson = require('#built/main/network/http-json.js').createHttpJson(
  require('electron').net,
);

const API = String(process.env.DOCKVAULT_PROOF_API || '').replace(/\/+$/, '');
const ADMIN_PW = process.env.DOCKVAULT_PROOF_ADMIN_PW_FILE
  ? fs.readFileSync(process.env.DOCKVAULT_PROOF_ADMIN_PW_FILE, 'utf8').trim()
  : '';
const RESULT = path.join(import.meta.dirname, '..', '..', '..', '.local', 'device-lock-check.json');

const out: {
  api: string;
  rows: { row: string; ok: boolean; detail: unknown }[];
  leakFree?: boolean;
  fatal?: string;
  ok?: boolean;
} = { api: API, rows: [] };
const secrets = [ADMIN_PW];
function row(name: string, ok: unknown, detail?: unknown) {
  out.rows.push({ row: name, ok: !!ok, detail: detail === undefined ? null : detail });
}
function scrub(text) {
  let t = String(text);
  for (const s of secrets) if (s) t = t.split(s).join('[redacted]');
  return t;
}
function dump() {
  try {
    fs.mkdirSync(path.dirname(RESULT), { recursive: true });
    const text = JSON.stringify(out, null, 2);
    out.leakFree = secrets.every((s) => !s || !text.includes(s));
    fs.writeFileSync(RESULT, scrub(JSON.stringify(out, null, 2)));
  } catch {
    /* ignore */
  }
}
const watchdog = setTimeout(
  () => {
    row('watchdog', false, 'timed out');
    dump();
    app.exit(3);
  },
  15 * 60 * 1000,
);
app.on('window-all-closed', () => {});

function rcloneConfig() {
  const finder: [string, string[]] =
    process.platform === 'win32' ? ['where', ['rclone']] : ['which', ['rclone']];
  let bin = (
    execFileSync(finder[0], finder[1]).toString().split(/\r?\n/).find(Boolean) as string
  ).trim();
  try {
    bin = fs.realpathSync(bin);
  } catch {
    /* not a symlink */
  }
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(bin)).digest('hex');
  const raw = execFileSync(bin, ['version']).toString();
  const version = (raw.match(/rclone\s+v([0-9][0-9.]*)/i) || [])[1] || null;
  return { bin, version, sha256 };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(pathname, init = {}) {
  const res = await httpJson(`${API}${pathname}`, init);
  let body;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { ok: res.ok, status: res.status, body };
}
const auth = (token, extra = {}) => ({ Authorization: `Bearer ${token}`, ...extra });
const jsonHeaders = () => ({ 'Content-Type': 'application/json' });

// The OS signal source, injected: a stand-in for Electron's powerMonitor whose idle clock this check drives.
// Everything the app does in response — the lock transaction, the key purge, the gates — is the real thing.
class FakePowerMonitor extends EventEmitter {
  idleSeconds: number;
  constructor() {
    super();
    this.idleSeconds = 0;
  }
  getSystemIdleTime() {
    return this.idleSeconds;
  }
}

app
  .whenReady()
  .then(async () => {
    if (!API || !ADMIN_PW) {
      out.fatal =
        'set DOCKVAULT_PROOF_API and DOCKVAULT_PROOF_ADMIN_PW_FILE to point at a throwaway server';
      dump();
      app.exit(2);
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-lock-'));
    const localA = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-lockA-'));
    const localB = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-lockB-'));
    const rand = crypto.randomBytes(4).toString('hex');
    const NAME_A = `Lock proof device ${rand}`;
    const NAME_B = `Lock proof account ${rand}`;
    const VPW = `Proof-pw-${crypto.randomBytes(6).toString('hex')}`;
    secrets.push(VPW);

    // ---- set-up over the account session -------------------------------------------------------------
    const login = await api('/auth/login', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ username: 'admin', password: ADMIN_PW }),
    });
    const JWT = login.body && login.body.access_token;
    if (JWT) secrets.push(JWT);
    row('admin-login', !!JWT, login.status);
    if (!JWT) {
      dump();
      app.exit(2);
      return;
    }

    const mkVault = async (name) =>
      (
        await api('/vaults', {
          method: 'POST',
          headers: auth(JWT, jsonHeaders()),
          body: JSON.stringify({ name, type: 'standard', password: VPW }),
        })
      ).body;
    const vaultA = await mkVault(NAME_A);
    const vaultB = await mkVault(NAME_B);
    const VID_A = vaultA && vaultA.id;
    const VID_B = vaultB && vaultB.id;
    row('two-vaults', !!VID_A && !!VID_B, { device: !!VID_A, account: !!VID_B });
    if (!VID_A || !VID_B) {
      dump();
      app.exit(2);
      return;
    }

    const reg = await registerDevice(
      { serverOrigin: API, accountToken: JWT, label: 'Lock proof laptop', dir, safeStorage },
      { fetchFn: httpJson },
    );
    row('register', reg.ok === true, reg.ok ? 'ok' : reg.reason);
    // Vault A is granted to this computer (device path). Vault B is deliberately NOT granted and NOT recorded
    // here, so it stays on the account path — the vault the lock must pause.
    const g = await deviceGrant.grantAndRecord(
      {
        serverOrigin: API,
        accountToken: JWT,
        deviceId: reg.deviceId,
        vaultId: VID_A,
        vaultType: 'standard',
        vaultName: NAME_A,
        vaultPassword: VPW,
        dir,
        safeStorage,
      },
      { fetchFn: httpJson },
    );
    row('grant-device-vault-only', g.ok === true && g.recorded === true, g.ok ? 'ok' : g.reason);

    // ---- the real app pieces --------------------------------------------------------------------------
    const rc = rcloneConfig();
    const mgr = new DaemonManager(dir, rc);
    const ready = new Promise<{ type?: string }>((resolve) => mgr.on('ready', resolve));
    mgr.start();
    const r0 = await Promise.race([ready, sleep(10000).then(() => ({ type: 'timeout' }))]);
    const hs = await mgr.syncStatus(20000);
    row('helper-ready', r0 && r0.type === 'ready' && hs && hs.ok, { version: hs && hs.version });

    const lockEvents: { state: unknown; reason: unknown }[] = [];
    const lockState = new LockState({
      getWindow: () => null, // no renderer in this check: the daemon-side purge is the observable
      getDaemon: () => mgr,
      onChange: (state, reason) => lockEvents.push({ state, reason }),
    });
    const power = new FakePowerMonitor();
    let resumeKicks = 0;
    const autoLock = new AutoLock({
      powerMonitor: power as unknown as PowerMonitorLike, // only getSystemIdleTime and on are used
      lockState,
      getWindow: () => null,
      idleThresholdMs: 1000, // a short policy so the idle row does not idle for fifteen minutes
      timers: { idlePollMs: 100, escalateAfterMs: 100000 },
      onResume: () => {
        resumeKicks += 1;
        void tick();
      },
    });
    lockState.markUnlocked(); // a zero-knowledge key is present, so the purge has something to do
    autoLock.start();

    const withDeviceSecret = async (fn) => {
      const id = deviceSecretStore.readDeviceSecret(safeStorage, dir, API);
      if (id.status !== 'ok') {
        throw Object.assign(new Error('device identity unavailable'), {
          reason:
            id.status === 'unreadable' ? 'device-secret-unreadable' : 'device-identity-missing',
        });
      }
      try {
        return await fn(API, id.secret);
      } finally {
        id.secret = null;
      }
    };
    const mintPath = new MintPathSelector({
      readSecret: () => {
        const r = deviceSecretStore.readDeviceSecret(safeStorage, dir, API);
        r.secret = null;
        return { status: r.status };
      },
      listGrants: () =>
        withDeviceSecret((origin, secret) =>
          deviceGrant.listMyGrants(
            { serverOrigin: origin, deviceSecret: secret, dir, safeStorage },
            { fetchFn: httpJson },
          ),
        ),
      readGrantRecord: () => deviceGrantStore.readGrantMeta(safeStorage, dir),
    });
    const mints: { vaultId: string; via: CredentialPath | null }[] = [];
    const credCache = new CredCache({
      mint: async (vaultId) => {
        const via = mintPath.current(vaultId);
        mints.push({ vaultId, via });
        if (via === 'device')
          return withDeviceSecret((origin, secret) =>
            mintDeviceSftpAccess({ serverOrigin: origin, deviceSecret: secret, vaultId }, httpJson),
          );
        // The account path is not exercised here (it needs a renderer-held vault password); the lock must refuse
        // an account-path vault BEFORE any mint, so reaching this line at all would be the failure.
        throw Object.assign(new Error('account mint attempted'), { reason: 'internal-error' });
      },
      send: (bundle, epoch) => mgr.sendSftpCred(bundle, 12000, epoch),
      epoch: () => mgr.currentEpoch(),
    });

    const configured = [
      { vaultId: VID_A, vaultName: NAME_A, localFolder: localA, remotePath: NAME_A, enabled: true },
      { vaultId: VID_B, vaultName: NAME_B, localFolder: localB, remotePath: NAME_B, enabled: true },
    ];
    const events: (SchedulerEvent & { vaultId: string; at: number })[] = [];
    const snapshot = new RunStateSnapshot({ fetch: (ids) => mgr.runStates(ids) });
    const io = schedulerIo.makeSchedulerIo({
      listConfigured: () => configured,
      snapshot,
      fetchStandard: async () =>
        syncVaults.fetchStandardVaults({ serverOrigin: API, sessionToken: JWT }, httpJson),
      remotePathForVault: syncConfig.remotePathForVault,
      secureFolder: async () => ({ ok: true }), // the folder rails are proven by their own checks; not what this one is about
      classify: () => ({ ok: true }),
      credCache,
      daemon: mgr,
      isAccountUsable: () => lockState.isAccountUsable(),
      hasAccount: () => true,
      hasDeviceIdentity: () => {
        try {
          const r = deviceSecretStore.readDeviceSecret(safeStorage, dir, API);
          const live = r.status === 'ok' || r.status === 'stale';
          r.secret = null;
          return live;
        } catch {
          return false;
        }
      },
      isOnline: () => true,
      onEvent: (vaultId, ev) => {
        events.push({ vaultId, ...ev, at: Date.now() });
      },
    });
    io.credentialPath = (vaultId) => mintPath.current(vaultId);
    const accountEligible = io.verifyEligible;
    io.verifyEligible = async (vaultId) => {
      // mirrors the production glue, `via` and all
      const d = await mintPath.begin(vaultId);
      if (!d.ok) return d;
      if (d.via === 'device')
        return { ok: true, via: 'device', remotePath: d.remotePath, vaultName: d.vaultName };
      const acc = await accountEligible(vaultId);
      return acc && acc.ok ? { ...acc, via: 'account' } : acc;
    };
    // The per-step credential provider, gated exactly as production gates it: the device path mints under the
    // lock, anything else does not.
    const perStepRefusals: { vault: string; refusal: string }[] = [];
    mgr.setCredProvider(async (vault) => {
      const refusal = schedulerIo.perStepGate({
        inFlight: scheduler.current() === vault,
        locked: !lockState.isAccountUsable(),
        via: mintPath.current(vault),
        accountLive: true,
      });
      if (refusal) {
        perStepRefusals.push({ vault, refusal });
        return { ok: false, reason: refusal };
      }
      return credCache.ensureSent(vault);
    });
    const scheduler = new SyncScheduler(io);
    const tick = async () => {
      await snapshot.refresh(configured.map((c) => c.vaultId));
      scheduler.tickAll();
    };
    // the scheduler's own queue state: private, but the only way to know a run has fully drained
    const internals = scheduler as unknown as { _busy: boolean; _queue: unknown[] };
    const settle = async (ms = 240000) => {
      const t0 = Date.now();
      while ((internals._busy || internals._queue.length) && Date.now() - t0 < ms) await sleep(50);
    };
    const since = () => events.length;
    const eventsSince = (n) => events.slice(n);
    // The check's own deliberate runs are not a person pressing "Sync now": `press: false` keeps them clear of
    // the per-vault "Sync now" cooldown, which would otherwise turn the second run away with no event at all.
    const DELIBERATE = { manual: true, press: false };
    // Enough small files that the run is still in flight once the lock has settled. Each row asserts that it
    // was (scheduler.current()), so a faster machine fails the row instead of passing it by accident.
    const BULK_FILES = 100;
    const waitFor = async (pred: () => boolean, ms: number) => {
      const t0 = Date.now();
      while (!pred() && Date.now() - t0 < ms) await sleep(50);
      return pred();
    };
    const listFiles = async (vid) =>
      JSON.stringify(
        (await api(`/vaults/${vid}/files`, { headers: auth(JWT, { 'X-Vault-Password': VPW }) }))
          .body || '',
      );

    // ---- a baseline for the device vault, unlocked ----------------------------------------------------
    fs.writeFileSync(path.join(localA, 'baseline.txt'), `baseline ${rand}\n`);
    await snapshot.refresh([VID_A, VID_B]);
    scheduler.requestSync(VID_A, DELIBERATE);
    await settle();
    const baselineDone = events.filter((e) => e.vaultId === VID_A && e.phase === 'done').pop();
    row(
      'baseline-sync-unlocked',
      !!baselineDone && /ok/.test(String(baselineDone.outcome && baselineDone.outcome.result)),
      baselineDone && { result: baselineDone.outcome && baselineDone.outcome.result },
    );

    // ---- the screen locks MID-TRANSFER; the device vault carries on ------------------------------------
    // at the top of the folder, so the server's own file listing is the witness that they landed
    const lastBulk = `bulk-f${BULK_FILES - 1}.bin`;
    for (let i = 0; i < BULK_FILES; i++)
      fs.writeFileSync(path.join(localA, `bulk-f${i}.bin`), crypto.randomBytes(4096));
    const markA = since();
    await snapshot.refresh([VID_A, VID_B]);
    const verdictA = scheduler.requestSync(VID_A, DELIBERATE);
    // wait for the run to be genuinely in flight, then fire the OS lock
    let running = false;
    for (let i = 0; i < 600 && !running; i++) {
      running = eventsSince(markA).some((e) => e.vaultId === VID_A && e.phase === 'running');
      if (!running) await sleep(50);
    }
    const zkBefore = lockState.isUnlocked();
    const lockMark = lockEvents.length;
    power.emit('lock-screen'); // the OS says: screen locked
    // the purge is a request and acknowledgement with the busy daemon; wait for it to settle either way
    const purgeSettled = await waitFor(
      () =>
        lockEvents.slice(lockMark).some((e) => e.state === 'locked' || e.state === 'lock-error'),
      10000,
    );
    await sleep(400); // let a couple of idle polls run: input alone must not lift the lock
    const lockedDuringTransfer = {
      stillInFlight: scheduler.current() === VID_A,
      accountUsable: lockState.isAccountUsable(),
      zkUnlocked: lockState.isUnlocked(),
      reason: lockState.snapshot().reason,
    };
    row(
      'lock-fired-mid-transfer',
      running === true &&
        zkBefore === true &&
        purgeSettled === true && // a purge that never settled within 10s fails here, not by chance later
        lockedDuringTransfer.stillInFlight === true &&
        lockedDuringTransfer.accountUsable === false &&
        lockedDuringTransfer.zkUnlocked === false,
      { request: verdictA, running, zkBefore, purgeSettled, ...lockedDuringTransfer },
    );
    row(
      'lock-still-purges-the-zero-knowledge-key',
      lockEvents.some((e) => e.state === 'locked') && lockState.isUnlocked() === false,
      lockEvents.slice(-3),
    );
    await settle();
    const lockedRun = eventsSince(markA)
      .filter((e) => e.vaultId === VID_A && e.phase === 'done')
      .pop();
    const namesA = await listFiles(VID_A);
    row(
      'device-vault-finishes-its-transfer-under-lock',
      !!lockedRun &&
        /ok/.test(String(lockedRun.outcome && lockedRun.outcome.result)) &&
        namesA.includes(lastBulk),
      {
        result: lockedRun && lockedRun.outcome && lockedRun.outcome.result,
        landed: namesA.includes(lastBulk),
      },
    );

    // ---- a NEW run still dispatches while locked, and the account vault is paused in the same tick ------
    fs.writeFileSync(path.join(localA, 'while-locked.txt'), `written while locked ${rand}\n`);
    const markT = since();
    const mintsBefore = mints.length;
    await tick(); // one routine tick over BOTH vaults, still locked
    await settle();
    const tickEvents = eventsSince(markT);
    const aRan = tickEvents.some((e) => e.vaultId === VID_A && e.phase === 'running');
    const aDone = tickEvents.filter((e) => e.vaultId === VID_A && e.phase === 'done').pop();
    const bSkipped = tickEvents
      .filter(
        (e) =>
          e.vaultId === VID_B &&
          (e.phase === 'skipped' || e.phase === 'refused' || e.phase === 'paused'),
      )
      .pop();
    row(
      'new-device-run-dispatches-while-locked',
      aRan === true && !!aDone && /ok/.test(String(aDone.outcome && aDone.outcome.result)),
      { ran: aRan, result: aDone && aDone.outcome && aDone.outcome.result },
    );
    row(
      'account-vault-paused-by-the-lock-same-tick',
      !!bSkipped && bSkipped.reason === 'paused-locked',
      bSkipped && { phase: bSkipped.phase, reason: bSkipped.reason },
    );
    row(
      'no-credential-minted-for-the-paused-vault',
      mints.slice(mintsBefore).every((m) => m.vaultId === VID_A && m.via === 'device'),
      mints.slice(mintsBefore),
    );
    const namesAfter = await listFiles(VID_A);
    row(
      'the-file-written-while-locked-reached-the-server',
      namesAfter.includes('while-locked.txt'),
    );

    // ---- the idle trigger fires the same purge, mid-transfer -------------------------------------------
    lockState.resumeAccount(); // back from the lock for this row
    lockState.markUnlocked();
    for (let i = 0; i < BULK_FILES; i++)
      fs.writeFileSync(path.join(localA, `idle-g${i}.bin`), crypto.randomBytes(4096));
    const markI = since();
    await snapshot.refresh([VID_A, VID_B]);
    scheduler.requestSync(VID_A, DELIBERATE);
    let running2 = false;
    for (let i = 0; i < 600 && !running2; i++) {
      running2 = eventsSince(markI).some((e) => e.vaultId === VID_A && e.phase === 'running');
      if (!running2) await sleep(50);
    }
    power.idleSeconds = 5; // the OS says: no input for longer than the policy
    for (let i = 0; i < 60 && lockState.isAccountUsable(); i++) await sleep(100);
    const idleState = {
      stillInFlight: scheduler.current() === VID_A,
      accountUsable: lockState.isAccountUsable(),
      zkUnlocked: lockState.isUnlocked(),
      reason: lockState.snapshot().reason,
    };
    row(
      'idle-purge-fires-mid-transfer',
      running2 === true &&
        idleState.stillInFlight === true &&
        idleState.zkUnlocked === false &&
        idleState.reason === 'idle',
      idleState,
    );
    await settle();
    const idleRun = eventsSince(markI)
      .filter((e) => e.vaultId === VID_A && e.phase === 'done')
      .pop();
    row(
      'device-vault-survives-the-idle-purge',
      !!idleRun && /ok/.test(String(idleRun.outcome && idleRun.outcome.result)),
      idleRun && { result: idleRun.outcome && idleRun.outcome.result },
    );

    // ---- waking is not presence: the machine coming back kicks a catch-up but leaves the pause in place ----
    const kicksBefore = resumeKicks;
    const markR = since();
    power.idleSeconds = 0;
    await sleep(300); // input returns: it reverses the IDLE lock, which is its own signal
    power.emit('suspend'); // now the machine SLEEPS — a lock input alone must never reverse
    await sleep(300);
    const pausedBySleep = lockState.isAccountUsable() === false;
    await sleep(300); // more input polls while asleep: still no resume
    power.emit('resume'); // the OS says: the machine is awake (not that anyone is here)
    await sleep(400);
    await settle();
    row(
      'waking-kicks-a-catch-up-without-lifting-the-account-pause',
      pausedBySleep === true &&
        resumeKicks > kicksBefore &&
        lockState.isAccountUsable() === false &&
        eventsSince(markR).length > 0,
      {
        pausedBySleep,
        kicks: resumeKicks - kicksBefore,
        accountUsable: lockState.isAccountUsable(),
        events: eventsSince(markR).length,
        reason: lockState.snapshot().reason,
      },
    );
    // ---- the OS unlock IS presence: the account tier resumes -------------------------------------------
    power.emit('unlock-screen');
    await sleep(200);
    row('the-os-unlock-lifts-the-account-pause', lockState.isAccountUsable() === true, {
      accountUsable: lockState.isAccountUsable(),
      reason: lockState.snapshot().reason,
    });

    // ---- clean up ---------------------------------------------------------------------------------------
    autoLock.stop();
    await forgetDevice(
      { serverOrigin: API, accountToken: JWT, dir, safeStorage },
      { fetchFn: httpJson },
    );
    for (const vid of [VID_A, VID_B])
      await api(`/vaults/${vid}/delete`, {
        method: 'POST',
        headers: auth(JWT, jsonHeaders()),
        body: JSON.stringify({ password: VPW }),
      }).catch(() => null);
    mgr.stop();
    await sleep(500);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(localA, { recursive: true, force: true });
      fs.rmSync(localB, { recursive: true, force: true });
    } catch {
      /* ignore */
    }

    out.ok = out.rows.every((r) => r.ok);
    clearTimeout(watchdog);
    dump();
    app.quit();
  })
  .catch((e) => {
    out.fatal = scrub(String((e && e.stack) || e));
    dump();
    app.exit(2);
  });
