/*
 * The zero-loss resync: a USER-INITIATED "repair" that re-establishes a clean bidirectional baseline
 * WITHOUT the data loss a bare `bisync --resync` would cause. A bare resync lets the local version win wherever
 * rclone pairs a local file with a server file, overwriting the server's; here every version it would destroy is
 * first copied DOWN to local (so the resync propagates it back up and both survive).
 *
 * Flow: enumerate both sides -> diff (content-differing + names rclone could pair wrongly) -> preserve each losing
 * version on LOCAL under a keep-both/original name -> `bisync --resync`, which also brings down every file that is
 * only on the server.
 *
 * Safety properties this module enforces:
 *  - FAIL-CLOSED enumeration (a resync is exempt from the --max-delete guard, so the pre-scan is the ONLY
 *    guard): if either side cannot be fully enumerated/compared, it THROWS and no resync runs. A missed
 *    file would be an unguarded overwrite/delete.
 *  - EXCLUSIVE-CREATE preservation writes (never clobber): each copy reserves its local path O_EXCL; a
 *    keep-both collision bumps the counter and retries. A server-only collision fails closed: the disk already
 *    holds a file it treats as the same name (letter case or accent encoding on a case- or normalization-
 *    insensitive disk), or one appeared since the scan. A preservation copy that overwrote a real file would
 *    itself be the loss. The server-only names left to the resync are checked again just before it starts,
 *    so a file dropped into the folder during the copies stops the repair instead of being paired.
 *  - PATH-CONTAINED: a preserved copy can only land inside the local target dir (a name with a separator
 *    cannot escape it).
 *  - TRANSIENT-CONTENT hygiene: the content compare streams via `rclone check --download` (no persisted
 *    temp); the preserve copy writes the durable keep-both file directly (0600), no lingering plaintext.
 *  - It is never automatic: it is the deliberate repair action, and it is what CLEARS a resync-required
 *    block — it never weakens the "never auto-resync after a safety abort" invariant.
 */

import fs from 'node:fs';
import path from 'node:path';
import { planPreservation } from './resync-plan';
import { keepBothName } from './keepboth-name';
import type { RunResult, RunnerError } from './rclone-runner';
import {
  runBisync,
  type SyncRequest,
  type SyncOutcome,
  type PrepareResult,
  credPrepareOutcome,
  SYNC_LOG_ARGS,
  SYNC_INACTIVITY_MS,
  SYNC_HARD_CEILING_MS,
  MARKER_NAME,
  MARKER_FILTER_ARGS,
  CONNECT_BOUND_ARGS,
  SINGLE_CONNECTION_ARGS,
} from './sync-engine';
// Every step's connection discipline in one place: bounded connect, ONE SSH connection, single-stream transfers
// (see sync-engine SINGLE_CONNECTION_ARGS — a single-use credential must never be presented a second time), and
// the same one-transfer/one-checker concurrency the bisync run uses, so nothing ever queues up on the one connection.
const REMOTE_ARGS = Object.freeze([
  ...CONNECT_BOUND_ARGS,
  ...SINGLE_CONNECTION_ARGS,
  '--transfers',
  '1',
  '--checkers',
  '1',
]);
import { RESULT, classifyConnectionFailure, showableFileName } from './bisync-outcome';
import { recordRun } from '../main/utils/state-db';

// `rclone lsf -R --files-only` -> sorted rel paths (forward slashes, rclone's form).
function parseLsf(stdout: unknown) {
  return String(stdout == null ? '' : stdout)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

/**
 * Parse `rclone check <local> <remote> --combined -` output for the ON-BOTH files:
 *   '=' equal, '*' differ, '!' could-not-check, '+'/'-' only-one-side (ignored — enumerated via lsf).
 * Returns { differing, covered } where `covered` is the set of on-both paths that got a verdict at all.
 * A '!' on an on-both path is a comparison failure the caller must treat as fail-closed.
 */
function parseCheckDiffering(stdout: unknown, onBoth: Iterable<string>) {
  const set = new Set(onBoth);
  const differing: string[] = [];
  const covered = new Set<string>();
  let compareError = false;
  for (const line of String(stdout == null ? '' : stdout).split(/\r?\n/)) {
    const m = line.match(/^([=*+\-!])\s+(.*)$/);
    if (!m) continue;
    const mark = m[1];
    const p = m[2] ?? '';
    if (!set.has(p)) continue;
    if (mark === '=' || mark === '*' || mark === '!') covered.add(p);
    if (mark === '*') differing.push(p);
    if (mark === '!') compareError = true;
  }
  return { differing: differing.sort(), covered, compareError };
}

// Walk a local dir into rclone-style rel paths (forward slashes), files only.
function walkLocal(root: string) {
  const out: string[] = [];
  const rec = (dir: string, prefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      // The folder's identity marker (and a torn write of it) at the root is local-only: never a file to preserve or compare.
      if (
        !prefix &&
        (e.name === MARKER_NAME ||
          (e.name.startsWith(`${MARKER_NAME}.`) && e.name.endsWith('.tmp')))
      )
        continue;
      if (e.isDirectory()) rec(full, rel);
      else if (e.isFile()) out.push(rel);
    }
  };
  rec(root, '');
  return out.sort();
}

function dirOf(rel: string) {
  const i = rel.lastIndexOf('/');
  return i < 0 ? '' : rel.slice(0, i + 1);
}
function baseOf(rel: string) {
  const i = rel.lastIndexOf('/');
  return i < 0 ? rel : rel.slice(i + 1);
}

// Reserve `rel` under `localRoot` with O_EXCL (path-contained), bumping a keep-both counter on collision
// for a conflict copy, or failing closed for a server-only copy: its name being taken means this disk sees it as
// the same name as a file already here (case or accent encoding), or a file appeared since the scan. The thrown
// error carries subReason 'name-clash', which the repair turns into its 'name-clash' outcome; the person has to
// rename one of the two files before the repair can run.
// Returns { full, rel } of the reserved (empty) file.
function reserveLocalPath(
  localRoot: string,
  action: { from: string; to: string; kind: string },
  source: string,
  at: number | Date,
) {
  let rel = action.to;
  let counter = 1;
  for (;;) {
    const full = path.resolve(localRoot, rel);
    const rootResolved = path.resolve(localRoot);
    if (full !== rootResolved && !full.startsWith(rootResolved + path.sep)) {
      throw new Error(`preserve path escapes the target dir: ${rel}`);
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    try {
      fs.closeSync(fs.openSync(full, 'wx', 0o600));
      return { full, rel };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (action.kind !== 'conflict-keep-both') {
        // The message is fixed on purpose: it must never carry the caught error's text.
        throw nameClash(
          rel,
          `zero-loss resync: ${rel} is only on the server, but the folder already has a file this disk treats as the same name — refusing to resync`,
        );
      }
      counter += 1;
      rel = dirOf(action.to) + keepBothName(baseOf(action.from), { source, at, counter });
    }
  }
}

// The server-only files that could be taken for another file: this disk already holds something under the name, or
// the name matches another one once letter case and accent encoding are ignored, which is how rclone pairs names.
// The resync would let the local file overwrite the server's, so these are copied down one by one first, each
// under its own name with an exclusive create. On a disk that keeps the two names apart (Linux, NTFS for accents)
// the copy lands; on a disk that treats them as one name the create fails and the repair stops with 'name-clash'
// until the person renames one of the files. Every other server-only file is left to the resync: a copy of its
// own costs a process and a login, and the server limits logins.
//
// The fold maps to upper case and back to lower case. Lower case alone misses pairs a case-insensitive disk joins:
// Greek final sigma ('ς' and 'σ' both upper-case to 'Σ') and the Kelvin sign (upper case leaves it as is, lower case
// gives 'k'). Folding too much only costs one extra copy for a rare name; folding too little lets two server files
// land on one local file.
function clashingNames(localRoot: string, serverOnly: string[], localList: string[]) {
  const fold = (rel: string) => rel.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
  const uses = new Map<string, number>();
  for (const rel of [...localList, ...serverOnly])
    uses.set(fold(rel), (uses.get(fold(rel)) ?? 0) + 1);
  return serverOnly.filter((rel) => (uses.get(fold(rel)) ?? 0) > 1 || takenOnDisk(localRoot, rel));
}

// Whether the disk already holds something under `rel`, by its own idea of a name (so letter case or accent
// encoding count where the disk ignores them). An answer it cannot give is taken as yes.
function takenOnDisk(localRoot: string, rel: string) {
  try {
    fs.lstatSync(path.join(localRoot, rel));
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

// The server-only names left to the resync were checked once, when the plan was made. A file the person drops
// into the folder under one of those names while the copies run would be paired with the server's file by the
// resync, and the local one would win. So they are checked again right before it starts, and the repair stops
// with 'name-clash' if one has appeared. Copies already made stay; they are the server's own files.
function assertStillServerOnly(localRoot: string, names: string[]) {
  const appeared = names.find((rel) => takenOnDisk(localRoot, rel));
  if (appeared === undefined) return;
  throw nameClash(
    appeared,
    `zero-loss resync: ${appeared} appeared in the folder during the repair, and the server has a file under that name — refusing to resync`,
  );
}

// The error both checks above throw: subReason 'name-clash', plus the server file's path so the repair can name it.
type NameClashError = RunnerError & { clashPath: string };
function nameClash(rel: string, message: string): NameClashError {
  const e = new Error(message) as NameClashError;
  e.subReason = 'name-clash';
  e.clashPath = rel;
  return e;
}
function clashPathOf(e: unknown): string | null {
  const c = e as Partial<NameClashError> | null;
  return c && c.subReason === 'name-clash' && typeof c.clashPath === 'string' ? c.clashPath : null;
}

// A name clash as the repair's outcome rather than a thrown error, so it reaches the person as itself (which file,
// and that renaming one of the two is the fix) instead of as an unexplained failure. The latch is left as it was:
// nothing reached the resync, so no baseline was set or lost. Only the server file's base name travels.
function nameClashOutcome(rel: string, preserved: number): SyncOutcome {
  return {
    ran: true,
    result: RESULT.NAME_CLASH,
    preserved,
    resyncRequired: null,
    needsAttention: true,
    detail: { file: showableFileName(rel), maxBytes: null },
  };
}

/**
 * @param {object} o
 * @param {object} o.runner   ready RcloneRunner
 * @param {object|null} o.db  encrypted state DB (run-state), or null
 * @param {string} o.vault    run-state key
 * @param {string} o.local    local folder (Path1) absolute path
 * @param {string} o.remote   configured remote + vault path ("vault:<name>")
 * @param {string} o.workdir  bisync workdir
 * @param {string} o.config   ephemeral rclone config path
 * @param {() => number} [o.now]
 * @param {string} [o.source] human origin label for preserved copies (default "the vault")
 * @param {number} [o.timeoutMs]
 * @returns {Promise<{ran:boolean, result:string, preserved:number, resyncRequired:boolean, needsAttention:boolean}>}
 */
async function zeroLossResync(o: SyncRequest): Promise<SyncOutcome> {
  const now = o.now || (() => Date.now());
  const source = o.source || 'the vault';
  const at = now(); // one timestamp for the whole repair, so planned names + collision retries agree

  // Every sub-command below is bounded by INACTIVITY (like the bisync run), not a fixed wall clock, so a
  // large-but-progressing pre-scan of a big vault is not false-killed; each is fed periodic stats so a
  // quiet-but-working transfer keeps the timer alive. A generous hard ceiling still bounds a hung run.
  const scanOpts = {
    config: o.config,
    inactivityMs: o.inactivityMs || SYNC_INACTIVITY_MS,
    hardCeilingMs: o.hardCeilingMs || SYNC_HARD_CEILING_MS,
  };

  // The server issues single-use credentials, so EACH rclone process below must authenticate with its own
  // fresh one. `prepareCred` (wired on the resync path) mints a fresh credential and rewrites the ephemeral
  // config in place before a step runs; on failure the typed reason becomes the run outcome (nothing ran, so
  // the resync stays required and is retried). Absent (it never is on this path) it is a no-op.
  const prepare = o.prepareCred || (async (): Promise<PrepareResult> => ({ ok: true }));

  // 1. FAIL-CLOSED enumeration of the server side.
  {
    const p = await prepare();
    if (!p.ok) return { ...credPrepareOutcome(p.reason, true), preserved: 0 };
  }
  const ls = await o.runner.run(
    [
      'lsf',
      '-R',
      '--files-only',
      o.remote,
      ...REMOTE_ARGS,
      ...MARKER_FILTER_ARGS,
      ...SYNC_LOG_ARGS,
    ],
    scanOpts,
  );
  // The runner retains stdout BOUNDED; a server list too large to keep whole is a list we do not have. Acting on
  // a partial one could skip a preserve and let the resync overwrite a file it never saw — refuse instead.
  if (ls.stdoutTruncated)
    throw new Error(
      'zero-loss resync: the server file list is too large to hold whole — refusing to resync',
    );
  if (ls.code !== 0) {
    // A connection-level failure gets its typed outcome (nothing ran against the vault, so the baseline question is
    // left as it was — never a "repair owed" for a door that did not open) —
    // an unreachable door or a changed server identity must read as exactly that, not as a generic error that
    // is retried with a fresh credential every tick. Anything else stays the fail-closed refusal.
    const conn = classifyConnectionFailure(ls.stdout, ls.stderr, ls.logRecords);
    if (conn)
      return { ran: true, result: conn, preserved: 0, resyncRequired: null, needsAttention: true };
    throw new Error('zero-loss resync: could not enumerate the server — refusing to resync');
  }
  const serverList = parseLsf(ls.stdout);
  const localList = walkLocal(o.local);
  const localSet = new Set(localList);
  const serverOnly = serverList.filter((p) => !localSet.has(p));
  const onBoth = serverList.filter((p) => localSet.has(p));

  // 2. Content-diff the on-both files (checksum unsupported -> --download byte compare). FAIL-CLOSED if any
  //    on-both file could not be compared (a '!' verdict, or simply no verdict = the run died mid-scan).
  let differing: string[] = [];
  if (onBoth.length) {
    {
      const p = await prepare();
      if (!p.ok) return { ...credPrepareOutcome(p.reason, true), preserved: 0 };
    }
    const chk = await o.runner
      .run(
        [
          'check',
          o.local,
          o.remote,
          '--download',
          '--combined',
          '-',
          ...REMOTE_ARGS,
          ...MARKER_FILTER_ARGS,
          ...SYNC_LOG_ARGS,
        ],
        scanOpts,
      )
      .catch((e): Partial<RunResult> => ({ code: -1, stdout: '', stderr: String(e) }));
    const parsed = parseCheckDiffering(chk.stdout, onBoth);
    // A compare report cut short by the retention bound is an incomplete compare — the same fail-closed refusal
    // as a missing verdict (the coverage check below would catch most of it; this names the cause).
    if (chk.stdoutTruncated || parsed.compareError || parsed.covered.size !== onBoth.length) {
      throw new Error(
        'zero-loss resync: could not compare every shared file — refusing to resync (fail-closed)',
      );
    }
    differing = parsed.differing;
  }

  // 3. Plan + 4. preserve each losing version on LOCAL, exclusive-create, before the resync.
  const clashing = clashingNames(o.local, serverOnly, localList);
  const clashingSet = new Set(clashing);
  const leftToResync = serverOnly.filter((rel) => !clashingSet.has(rel));
  const plan = planPreservation(
    { serverOnly: clashing, differing, localFiles: localList },
    { source, at },
  );
  let preserved = 0;
  for (const action of plan) {
    {
      const p = await prepare();
      if (!p.ok) return { ...credPrepareOutcome(p.reason, true), preserved };
    }
    let reserved: { full: string; rel: string };
    try {
      reserved = reserveLocalPath(o.local, action, source, at);
    } catch (e) {
      const clash = clashPathOf(e);
      if (clash !== null) return nameClashOutcome(clash, preserved);
      throw e;
    }
    const { full, rel } = reserved;
    const cp = await o.runner
      .run(
        ['copyto', `${o.remote}/${action.from}`, full, ...REMOTE_ARGS, ...SYNC_LOG_ARGS],
        scanOpts,
      )
      .catch((e): Partial<RunResult> => ({ code: -1, stderr: String(e) }));
    if (cp.code !== 0) {
      try {
        fs.rmSync(full, { force: true });
      } catch {
        /* best effort */
      }
      throw new Error(`zero-loss resync: failed to preserve ${action.from} -> ${rel}`);
    }
    preserved += 1;
  }

  try {
    assertStillServerOnly(o.local, leftToResync);
  } catch (e) {
    const clash = clashPathOf(e);
    if (clash !== null) return nameClashOutcome(clash, preserved);
    throw e;
  }

  // 5. Establish the clean baseline. resync:true satisfies runBisync's gate and CLEARS a resync-required
  //    block; this is the deliberate user action, never an automatic response to an abort.
  const r = await runBisync({
    runner: o.runner,
    db: o.db,
    vault: o.vault,
    local: o.local,
    remote: o.remote,
    workdir: o.workdir,
    config: o.config,
    resync: true,
    prepareCred: o.prepareCred,
    onProgress: o.onProgress,
    now,
    timeoutMs: o.timeoutMs,
  });

  // A kept-both conflict is an UNRECONCILED state the user must resolve: even though the resync itself
  // succeeded and the data is safe, the outcome must NOT read as clean (the same anti-lie rule as a normal
  // keep-both run). Flip the result non-green + needsAttention, and record it so every surface agrees.
  // Preserving only server-only files is a clean recovery (nothing to reconcile) and stays green.
  const keptConflict = plan.some((a) => a.kind === 'conflict-keep-both');
  if (r.ran && keptConflict) {
    if (o.db)
      recordRun(o.db, o.vault, {
        result: RESULT.CONFLICT_KEEP_BOTH,
        resyncRequired: r.resyncRequired,
        atUtc: now(),
      });
    return {
      ran: r.ran,
      code: r.code,
      result: RESULT.CONFLICT_KEEP_BOTH,
      preserved,
      resyncRequired: r.resyncRequired,
      needsAttention: true,
    };
  }
  // The exit code travels too: the scheduler reads "this run exited cleanly" as proof the door served it, and
  // without it every Repair looked like a run that proved nothing — leaving a vault waiting out an hour it had
  // already earned its way out of, and the shared connection gate shut behind it.
  return {
    ran: r.ran,
    code: r.code,
    result: r.result,
    preserved,
    resyncRequired: r.resyncRequired,
    needsAttention: r.needsAttention,
    detail: r.detail || null,
  };
}

export {
  zeroLossResync,
  parseLsf,
  parseCheckDiffering,
  walkLocal,
  reserveLocalPath,
  clashingNames,
  assertStillServerOnly,
};
