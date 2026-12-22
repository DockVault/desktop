import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeCrypto from 'node:crypto';
import {
  parseLsf,
  parseCheckDiffering,
  walkLocal,
  reserveLocalPath,
  clashingNames,
  assertStillServerOnly,
  zeroLossResync,
} from '#built/daemon/resync-zeroloss.js';
import type { RcloneRunner } from '#built/daemon/rclone-runner.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const AT = new Date(2026, 8, 1, 14, 14);
function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dv-rzl-'));
}

test('parseLsf: trims, drops blanks, sorts', () => {
  assert.deepStrictEqual(parseLsf('b.txt\na/c.txt\n\n  x.txt \n'), ['a/c.txt', 'b.txt', 'x.txt']);
});

test('parseCheckDiffering: * among on-both = differing; every on-both must be covered; ! = compare error', () => {
  const onBoth = ['a.txt', 'b.txt'];
  const ok = parseCheckDiffering('= a.txt\n* b.txt\n- serveronly.txt', onBoth);
  assert.deepStrictEqual(ok.differing, ['b.txt']);
  assert.strictEqual(ok.covered.size, 2, 'both on-both files got a verdict');
  assert.strictEqual(ok.compareError, false);
  // a file that could not be checked
  const bad = parseCheckDiffering('= a.txt\n! b.txt', onBoth);
  assert.strictEqual(bad.compareError, true);
  // partial output (b.txt missing) -> not fully covered
  const partial = parseCheckDiffering('= a.txt', onBoth);
  assert.strictEqual(partial.covered.size, 1, 'coverage gap is detectable -> caller fails closed');
});

test('walkLocal: recursive, files-only, rclone-style forward-slash rel paths', () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, 'top.txt'), '1');
  fs.writeFileSync(path.join(d, 'sub', 'inner.txt'), '2');
  assert.deepStrictEqual(walkLocal(d), ['sub/inner.txt', 'top.txt']);
  fs.rmSync(d, { recursive: true, force: true });
});

test('reserveLocalPath: exclusive-create (never clobbers), path-contained, keep-both collision bumps counter', () => {
  const root = tmp();
  // path escape is rejected
  assert.throws(
    () =>
      reserveLocalPath(
        root,
        { from: 'x', to: '../escape.txt', kind: 'server-only' },
        'the vault',
        AT,
      ),
    /escapes the target dir/,
  );
  // a fresh reserve makes an empty 0600 file
  const r1 = reserveLocalPath(
    root,
    { from: 'budget.xlsx', to: 'budget.xlsx', kind: 'server-only' },
    'the vault',
    AT,
  );
  assert.ok(fs.existsSync(r1.full));
  // a server-only whose name is already taken = fail-closed, with a typed reason
  assert.throws(
    () =>
      reserveLocalPath(
        root,
        { from: 'budget.xlsx', to: 'budget.xlsx', kind: 'server-only' },
        'the vault',
        AT,
      ),
    (e: Error & { subReason?: string }) =>
      /already has a file this disk treats as the same name/.test(e.message) &&
      e.subReason === 'name-clash',
  );
  // a keep-both collision bumps the counter (never overwrites the taken name)
  const kb = 'budget (conflicting copy from the vault, Sep 1 2026 2.14pm).xlsx';
  fs.writeFileSync(path.join(root, kb), 'pre-existing keep-both');
  const r2 = reserveLocalPath(
    root,
    { from: 'budget.xlsx', to: kb, kind: 'conflict-keep-both' },
    'the vault',
    AT,
  );
  assert.strictEqual(
    r2.rel,
    'budget (conflicting copy from the vault, Sep 1 2026 2.14pm) (2).xlsx',
  );
  assert.strictEqual(
    fs.readFileSync(path.join(root, kb), 'utf8'),
    'pre-existing keep-both',
    'the existing file is untouched',
  );
  fs.rmSync(root, { recursive: true, force: true });
});

// The fakes implement only run(), the one method the resync calls on the runner.
const partialRunner = (fake: object) => fake as unknown as RcloneRunner;

// What a fake runner records: the copyto from/to pairs, plus every rclone op launched (`args`).
interface Rec extends Array<{ from: string; to: string }> {
  args: string[][];
}
const newRec = (): Rec => Object.assign([] as { from: string; to: string }[], { args: [] });

// A fake runner: canned lsf/check responses; records the copyto destination paths.
function fakeRunner(responses: Record<string, object>, rec?: Rec) {
  return partialRunner({
    run: async (args: string[]) => {
      if (rec) rec.args = rec.args || []; // every rclone op the resync launches, for the connection-bound assertion
      if (rec && args[0] !== 'obscure') rec.args.push(args);
      if (args[0] === 'lsf') return responses.lsf || { code: 0, stdout: '' };
      if (args[0] === 'check') return responses.check || { code: 0, stdout: '' };
      if (args[0] === 'copyto') {
        rec?.push({ from: args[1], to: args[2] });
        return { code: 0, stdout: '' };
      }
      if (args[0] === 'bisync') return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: '' };
    },
  });
}

test('zeroLossResync happy path: a differing file is preserved on LOCAL before the resync, which brings down the rest', async () => {
  const dir = tmp();
  const { openStateDb } = require('#built/main/utils/state-db.js');
  const local = path.join(dir, 'data');
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, 'a.txt'), 'LOCAL version'); // on both, differs
  fs.writeFileSync(path.join(local, 'localonly.txt'), 'x'); // local-only (no preserve needed)
  const db = openStateDb(path.join(dir, 'db'), nodeCrypto.randomBytes(32));
  const rec = newRec();
  const runner = fakeRunner(
    {
      lsf: { code: 0, stdout: 'a.txt\nsrvonly.txt\n' }, // server has a.txt (both) + srvonly (server-only)
      check: { code: 1, stdout: '* a.txt\n- localonly.txt\n' }, // a.txt differs; check errors on server-only (ignored)
    },
    rec,
  );
  const r = await zeroLossResync({
    runner,
    db,
    vault: 'v',
    local,
    remote: 'vault:V',
    workdir: path.join(dir, 'wd'),
    config: '/c',
    now: () => AT.getTime(),
    timeoutMs: 5000,
  });
  assert.strictEqual(r.preserved, 1, 'the differing file is preserved');
  // a kept-both conflict must NOT read as clean, even though the resync succeeded (anti-lie)
  assert.strictEqual(r.result, 'conflict-keep-both');
  assert.strictEqual(r.needsAttention, true);
  // the server's a.txt was written to LOCAL under a keep-both name, before the resync; srvonly got no copy of its own
  const dests = rec.map((c) => c.to);
  assert.strictEqual(dests.length, 1, 'one copy: the server-only file is left to the resync');
  assert.match(
    dests[0],
    /a \(conflicting copy from the vault, .*\)\.txt$/,
    'differing -> keep-both name',
  );
  assert.ok(fs.existsSync(dests[0]));
  assert.deepStrictEqual(
    rec.args.map((a) => a[0]),
    ['lsf', 'check', 'copyto', 'bisync'],
  );
  assert.strictEqual(
    fs.readFileSync(path.join(local, 'a.txt'), 'utf8'),
    'LOCAL version',
    'canonical local file untouched',
  );
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('server-only files cost no process or login of their own, however many there are, and the result stays green', async () => {
  const dir = tmp();
  const { openStateDb } = require('#built/main/utils/state-db.js');
  const local = path.join(dir, 'data');
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, 'localonly.txt'), 'x'); // no file shared with the server -> no conflict
  const db = openStateDb(path.join(dir, 'db'), nodeCrypto.randomBytes(32));
  const rec = newRec();
  const serverFiles = Array.from({ length: 500 }, (_, i) => `d/srv${i}.txt`).join('\n');
  const runner = fakeRunner({ lsf: { code: 0, stdout: serverFiles } }, rec);
  let logins = 0;
  const r = await zeroLossResync({
    runner,
    db,
    vault: 'v',
    local,
    remote: 'vault:V',
    workdir: path.join(dir, 'wd'),
    config: '/c',
    now: () => AT.getTime(),
    timeoutMs: 5000,
    prepareCred: async () => {
      logins += 1;
      return { ok: true };
    },
  });
  assert.deepStrictEqual(
    rec.args.map((a) => a[0]),
    ['lsf', 'bisync'],
  );
  assert.strictEqual(logins, 2, 'the server allows 30 logins in five minutes');
  assert.strictEqual(r.preserved, 0);
  assert.strictEqual(r.result, 'resync-ok', 'no conflict -> clean recovery stays green');
  assert.strictEqual(r.needsAttention, false);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('clashingNames: names the disk or rclone would take for another file are picked out; the rest are left to the resync', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'folder.txt')); // something other than a listed file already sits under this name
  const local = ['Readme.txt', 'caf\u00e9.txt'];
  const server = [
    'README.txt',
    'cafe\u0301.txt',
    'folder.txt',
    'twin.txt',
    'TWIN.txt',
    // Greek final sigma: lower-casing alone leaves the first name ending in sigma (U+03C3) and the second in final
    // sigma (U+03C2), yet a case-insensitive disk sees one name (both upper-case to the same capital sigma).
    '\u039b\u039f\u0393\u0391\u03a1\u0399\u0391\u03a3\u039c\u039f\u03a3.pdf',
    '\u03bb\u03bf\u03b3\u03b1\u03c1\u03b9\u03b1\u03c3\u03bc\u03bf\u03c2.pdf',
    // The Kelvin sign: upper-casing alone leaves it as is, lower-casing gives 'k'.
    '\u212aelvin.txt',
    'kelvin.txt',
    'plain.txt',
    'sub/plain.txt',
  ];
  assert.deepStrictEqual(clashingNames(root, server, local), [
    'README.txt',
    'cafe\u0301.txt',
    'folder.txt',
    'twin.txt',
    'TWIN.txt',
    '\u039b\u039f\u0393\u0391\u03a1\u0399\u0391\u03a3\u039c\u039f\u03a3.pdf',
    '\u03bb\u03bf\u03b3\u03b1\u03c1\u03b9\u03b1\u03c3\u03bc\u03bf\u03c2.pdf',
    '\u212aelvin.txt',
    'kelvin.txt',
  ]);
  fs.rmSync(root, { recursive: true, force: true });
});

// Whether the disk under `dir` keeps two names apart. Case-insensitive disks (Windows, macOS by default) join
// 'Readme.txt' and 'README.txt'; macOS also joins the composed and decomposed forms of an accented letter. Linux keeps both apart.
function keepsApart(dir: string, a: string, b: string) {
  fs.writeFileSync(path.join(dir, a), '');
  const apart = !fs.existsSync(path.join(dir, b));
  fs.rmSync(path.join(dir, a));
  return apart;
}

// A local file plus a server-only file whose name rclone could pair with it. Where the disk keeps the names apart,
// the server file is copied down under its own name before the resync. Where the disk treats them as one name, the
// exclusive create refuses, the repair ends with the 'name-clash' outcome before any copy or resync, and the local
// file is untouched. The test asserts whichever applies to the disk it runs on.
async function assertServerTwin(localName: string, serverName: string) {
  const local = tmp();
  const apart = keepsApart(local, localName, serverName);
  fs.writeFileSync(path.join(local, localName), 'mine');
  const rec = newRec();
  const runner = fakeRunner({ lsf: { code: 0, stdout: `${serverName}\nother.txt\n` } }, rec);
  const run = zeroLossResync({
    runner,
    db: null,
    vault: 'v',
    local,
    remote: 'vault:V',
    workdir: path.join(local, '..', path.basename(local) + '-wd'),
    config: '/c',
    now: () => AT.getTime(),
  });
  if (apart) {
    const r = await run;
    assert.deepStrictEqual(
      rec.map((c) => c.from),
      [`vault:V/${serverName}`],
    );
    assert.deepStrictEqual(
      rec.args.map((a) => a[0]),
      ['lsf', 'copyto', 'bisync'],
    );
    assert.strictEqual(r.preserved, 1);
  } else {
    const r = await run;
    assert.strictEqual(r.result, 'name-clash');
    assert.strictEqual(r.needsAttention, true);
    assert.strictEqual(r.resyncRequired, null, 'the latch is left as it was');
    assert.deepStrictEqual(r.detail, { file: serverName, maxBytes: null }, 'names the server file');
    assert.deepStrictEqual(
      rec.args.map((a) => a[0]),
      ['lsf'],
      'no copy and no resync once the name is refused',
    );
    assert.strictEqual(fs.readFileSync(path.join(local, localName), 'utf8'), 'mine');
  }
  fs.rmSync(local, { recursive: true, force: true });
  fs.rmSync(local + '-wd', { recursive: true, force: true });
}

test('a server file whose name differs only in accent encoding is copied down under its own name, or stops the repair where the disk joins the names', async () => {
  await assertServerTwin('caf\u00e9.txt', 'cafe\u0301.txt');
});

test('a server file whose name differs only in letter case is copied down under its own name, or stops the repair where the disk joins the names', async () => {
  await assertServerTwin('Readme.txt', 'README.txt');
});

test('a file dropped into the folder under a server-only name while the copies run stops the repair before the resync', async () => {
  const local = tmp();
  fs.writeFileSync(path.join(local, 'a.txt'), 'LOCAL version'); // on both and differing, so one copy runs first
  const ops: string[] = [];
  const runner = partialRunner({
    run: async (args: string[]) => {
      ops.push(args[0]);
      if (args[0] === 'lsf') return { code: 0, stdout: 'a.txt\nsrvonly.txt\n' };
      if (args[0] === 'check') return { code: 1, stdout: '* a.txt\n' };
      // The person saves a file under the server-only name while the copy is in flight.
      if (args[0] === 'copyto') fs.writeFileSync(path.join(local, 'srvonly.txt'), 'dropped');
      return { code: 0, stdout: '' };
    },
  });
  const r = await zeroLossResync({
    runner,
    db: null,
    vault: 'v',
    local,
    remote: 'vault:V',
    workdir: path.join(local, '..', path.basename(local) + '-wd'),
    config: '/c',
    now: () => AT.getTime(),
  });
  assert.strictEqual(r.result, 'name-clash');
  assert.deepStrictEqual(r.detail, { file: 'srvonly.txt', maxBytes: null });
  assert.strictEqual(r.preserved, 1, 'the copy already made is counted');
  assert.deepStrictEqual(ops, ['lsf', 'check', 'copyto'], 'no resync once the name appeared');
  assert.strictEqual(fs.readFileSync(path.join(local, 'srvonly.txt'), 'utf8'), 'dropped');
  fs.rmSync(local, { recursive: true, force: true });
  fs.rmSync(local + '-wd', { recursive: true, force: true });
});

test('assertStillServerOnly: passes while the names are absent, refuses once one is taken', () => {
  const root = tmp();
  assert.doesNotThrow(() => assertStillServerOnly(root, ['x.txt', 'sub/y.txt']));
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'y.txt'), '');
  assert.throws(
    () => assertStillServerOnly(root, ['x.txt', 'sub/y.txt']),
    (e: Error & { subReason?: string }) => e.subReason === 'name-clash',
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test('zeroLossResync FAILS CLOSED when the server cannot be enumerated (no resync)', async () => {
  const root = tmp();
  const runner = partialRunner({
    run: async (a) =>
      a[0] === 'lsf' ? { code: 1, stdout: '', stderr: 'connection lost' } : { code: 0 },
  });
  await assert.rejects(
    () =>
      zeroLossResync({
        runner,
        db: null,
        vault: 'v',
        local: root,
        remote: 'vault:V',
        workdir: path.join(root, 'wd'),
        config: '/c',
        now: () => 1,
      }),
    /refusing to resync/,
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test('zeroLossResync FAILS CLOSED when a shared file could not be compared (partial pre-scan)', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'a.txt'), 'local'); // a.txt is on both sides
  const runner = partialRunner({
    run: async (a) => {
      if (a[0] === 'lsf') return { code: 0, stdout: 'a.txt\n' }; // server has a.txt (on both)
      if (a[0] === 'check') return { code: -1, stdout: '', stderr: 'dropped' }; // compare produced NO verdict
      return { code: 0 };
    },
  });
  await assert.rejects(
    () =>
      zeroLossResync({
        runner,
        db: null,
        vault: 'v',
        local: root,
        remote: 'vault:V',
        workdir: path.join(root, 'wd'),
        config: '/c',
        now: () => 1,
      }),
    /could not compare every shared file/,
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test("walkLocal: the folder's identity marker at the root (and a torn write of it) is never a file to preserve or compare; a same-named file deeper down is", () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, '.dockvault-sync'), '{}');
  fs.writeFileSync(path.join(d, '.dockvault-sync.123.tmp'), '{}');
  fs.writeFileSync(path.join(d, 'sub', '.dockvault-sync'), 'x');
  fs.writeFileSync(path.join(d, 'a.txt'), '1');
  assert.deepStrictEqual(walkLocal(d), ['a.txt', 'sub/.dockvault-sync']);
  fs.rmSync(d, { recursive: true, force: true });
});

test('zeroLossResync: a CONNECTION-level failure at the first step is a typed outcome (nothing ran, baseline untouched), not a generic refusal', async () => {
  const root = tmp();
  const cases = [
    [
      "NewFs: couldn't connect SSH: dial tcp 203.0.113.5:22: connectex: No connection could be made because the target machine actively refused it.",
      'connect-failed',
    ],
    ['ssh: handshake failed: knownhosts: key mismatch', 'host-key-mismatch'],
    [
      'ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password]',
      'auth-failed',
    ],
  ];
  for (const [stderr, result] of cases) {
    const runner = partialRunner({
      run: async (a) => (a[0] === 'lsf' ? { code: 1, stdout: '', stderr } : { code: 0 }),
    });
    const r = await zeroLossResync({
      runner,
      db: null,
      vault: 'v',
      local: root,
      remote: 'vault:V',
      workdir: path.join(root, 'wd'),
      config: '/c',
      now: () => 1,
    });
    assert.strictEqual(r.result, result, stderr.slice(0, 40));
    assert.strictEqual(
      r.resyncRequired,
      null,
      'the baseline question is left as it was — a never-run vault must not read "needs repair" for a shut door',
    );
    assert.strictEqual(r.needsAttention, true);
    assert.strictEqual(r.preserved, 0);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('every rclone op the zero-loss resync launches carries the connection bound (fail fast, never hang)', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'a.txt'), 'local');
  const rec = { copies: [] } as unknown as Rec;
  const runner = fakeRunner(
    { lsf: { code: 0, stdout: 'a.txt\nb.txt\n' }, check: { code: 0, stdout: '= a.txt\n' } },
    rec,
  );
  await zeroLossResync({
    runner,
    db: null,
    vault: 'v',
    local: root,
    remote: 'vault:V',
    workdir: path.join(root, 'wd'),
    config: '/c',
    now: () => 1,
    timeoutMs: 5000,
  }).catch(() => {});
  const scanOps = rec.args.filter((a) => ['lsf', 'check', 'copyto', 'bisync'].includes(a[0]));
  assert.ok(scanOps.length >= 1);
  for (const a of scanOps) {
    assert.ok(a.includes('--contimeout'), `${a[0]} bounds the TCP connect`);
    assert.ok(a.includes('--low-level-retries'), `${a[0]} caps rclone's own retry loop`);
  }
  fs.rmSync(root, { recursive: true, force: true });
});
