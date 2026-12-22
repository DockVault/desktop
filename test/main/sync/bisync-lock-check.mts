/*
 * Live check of the bisync lock limit (not part of `npm test`: it waits out the real lock, about two minutes).
 * The real pinned helper, two real folders, and the exact argv the app builds — no server needed.
 *
 *   1. A baseline, then a slow run that is killed partway, the way a crash, a quit or a power cut ends one. It
 *      leaves the folder pair's lock file behind.
 *   2. A run straight after is refused by that lock, and the refusal classifies as 'pair-locked' (the calm
 *      "waiting for an earlier sync to clear"), not as the generic error.
 *   3. Once the lock's own recorded expiry has passed (--max-lock 2m), a run is no longer refused by it. What
 *      bisync then says about the interrupted run is recorded as found: a clean run, or a repair it asks for.
 *
 * Writes .local/bisync-lock-check.json (one row per step) and prints one PASS/FAIL line. Exit 0 = PASS.
 *
 *   npm run build && node test/main/sync/bisync-lock-check.mts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

import rcloneBundle from '#built/main/utils/rclone-bundle.js';
import { buildBisyncArgs } from '#built/daemon/sync-engine.js';
import { StatsStderrParser } from '#built/daemon/stats-parse.js';
import { classifyBisyncOutcome, RESULT } from '#built/daemon/bisync-outcome.js';

const RESULTS = path.join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '.local',
  'bisync-lock-check.json',
);
const rows: { row: string; ok: boolean; detail?: unknown }[] = [];
const row = (name: string, ok: boolean, detail?: unknown) =>
  rows.push(detail === undefined ? { row: name, ok } : { row: name, ok, detail });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const helper = rcloneBundle.resolveBundledRclone({
  isPackaged: false,
  platform: process.platform,
  arch: process.arch,
  env: process.env,
});
if (!helper || !fs.existsSync(helper.bin)) {
  console.error('bisync-lock-check: no fetched helper — run `npm run fetch-rclone` first');
  process.exit(2);
}
const BIN = helper.bin;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-lock-'));
const local = path.join(root, 'local');
const remote = path.join(root, 'remote');
const workdir = path.join(root, 'wd');
for (const d of [local, remote, workdir]) fs.mkdirSync(d, { recursive: true });

// One rclone run with the app's argv (plus `extra`), classified the way the daemon classifies it. `onStart` gets
// the child so the caller can kill it.
function bisync(
  { resync = false, extra = [] as string[] } = {},
  onStart?: (child: ReturnType<typeof spawn>) => void,
) {
  return new Promise<{ code: number | null; result: string }>((resolve) => {
    const args = [...buildBisyncArgs({ local, remote, workdir, resync }), ...extra];
    const child = spawn(BIN, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    const parser = new StatsStderrParser();
    child.stderr?.on('data', (d) => parser.push(String(d)));
    if (onStart) onStart(child);
    child.on('exit', (code) => {
      parser.end();
      const o = classifyBisyncOutcome({
        code,
        stdout: '',
        stderr: parser.stderr(),
        records: parser.records(),
        resync,
      });
      resolve({ code, result: o.result });
    });
  });
}
const lockFile = () => fs.readdirSync(workdir).find((n) => n.endsWith('.lck'));

let ok = false;
try {
  fs.writeFileSync(path.join(local, 'seed.bin'), crypto.randomBytes(64 * 1024));
  const base = await bisync({ resync: true });
  row('baseline', base.code === 0, base);

  // A slow run, killed once its lock exists.
  fs.writeFileSync(path.join(local, 'big.bin'), crypto.randomBytes(4 * 1024 * 1024));
  let sawLock = false;
  const killed = await bisync({ extra: ['--bwlimit', '64k'] }, (child) => {
    void (async () => {
      for (let i = 0; i < 200 && !lockFile(); i++) await sleep(50);
      sawLock = !!lockFile();
      child.kill('SIGKILL'); // this run's own child, by its handle
    })();
  });
  row('killed-run-left-its-lock', sawLock && !!lockFile(), { exit: killed.code });

  // Straight after: refused by the lock, and named as such.
  const refused = await bisync();
  row(
    'run-during-lock-is-pair-locked',
    refused.code !== 0 && refused.result === RESULT.PAIR_LOCKED,
    refused,
  );

  // After the lock's own recorded expiry: no longer refused by it.
  const name = lockFile();
  let expires = Date.now() + 2 * 60 * 1000;
  try {
    const t = name
      ? Date.parse(JSON.parse(fs.readFileSync(path.join(workdir, name), 'utf8')).TimeExpires)
      : NaN;
    if (Number.isFinite(t)) expires = t;
  } catch {
    /* fall back to the configured two minutes */
  }
  const waitMs = Math.max(0, expires - Date.now()) + 5000;
  console.log(`bisync-lock-check: waiting ${Math.round(waitMs / 1000)} s for the lock to expire`);
  await sleep(waitMs);
  const after = await bisync();
  row('run-after-expiry-is-not-refused-by-the-lock', after.result !== RESULT.PAIR_LOCKED, after);
  // Recorded as found: bisync may run cleanly, or ask for a repair because the killed run never finished.
  row(
    'run-after-expiry-is-clean-or-asks-for-a-repair',
    after.result === RESULT.OK || after.result === RESULT.NEEDS_RESYNC,
    after,
  );
  ok = rows.every((r) => r.ok);
} catch (e) {
  row('harness', false, String((e as Error)?.message || e));
} finally {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* a temp folder */
  }
}
fs.mkdirSync(path.dirname(RESULTS), { recursive: true });
fs.writeFileSync(RESULTS, JSON.stringify({ ok, helper: helper.version, rows }, null, 2));
console.log(`bisync-lock-check ${ok ? 'PASS' : 'FAIL'} -> ${RESULTS}`);
for (const r of rows) console.log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.row}`);
process.exit(ok ? 0 : 1);
