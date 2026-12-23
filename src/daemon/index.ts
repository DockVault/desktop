/*
 * The background sync daemon — a forked Node utility child of the main process.
 *
 * It has NO Electron APIs (no keychain): the main process unwraps the database key with the OS
 * keychain and hands it in ONCE at startup over the private parent↔child channel, which is not a
 * listening port and is not reachable by any other local process. This child owns the encrypted
 * state database; the filesystem watcher, the rclone lifecycle, and the sync engine are added in
 * later phases.
 *
 * Control protocol (messages over process.parentPort):
 *   parent -> child : { type: 'init', dir, dbk?: Uint8Array, rclone?: { bin, version, sha256 } }
 *                      dbk absent => run without an encrypted store (fail-closed: no zero-knowledge
 *                      metadata is persisted); rclone present => standard-vault sync is available
 *                     { type: 'ping', t }        { type: 'sync-status', id }        { type: 'shutdown' }
 *                     { type: 'sftp-cred', id, bundle }   a per-run scoped SFTP cred (over this private,
 *                        in-memory channel ONLY — never disk/argv/env); the child obscures the password
 *                        just-in-time and holds only the prepared config
 *                     { type: 'sftp-cred-clear', id }      drop the prepared config from memory (on lock /
 *                        session end); acked, so the clear is observable
 *                     { type: 'run-state', id, vaults }    query each vault's run-state (operational
 *                        metadata only — last result + resync-owed; never a credential)
 *                     { type: 'sync-run', id, spec }       run one bisync; spec = { vault, local, movedFrom?,
 *                        remotePath, remoteMovedFrom?, resync? }. Uses the prepared config from the last sftp-cred.
 *   child  -> parent : { type: 'hello' }          sent once the child is up, before init
 *                     { type: 'ready', encrypted, reason? }
 *                     { type: 'pong', t }         { type: 'sync-status', id, ok, version?, error? }
 *                     { type: 'sftp-cred-ack', id, ok, sub? }   (never echoes the cred, the config, or a raw error message; `sub` is a typed reason enum only)
 *                     { type: 'run-state-result', id, states }    per-vault { lastResult, resyncRequired }, null
 *                       (a real missing row = never-run), or 'unknown' (unreadable / no state DB — not never-run)
 *                     { type: 'sync-run-result', id, ok, ran?, result?, resyncRequired?, needsAttention?,
 *                        code?, error?, detail? }  (a summarized, typed outcome only — never raw output or the
 *                        cred; `detail` is at most { file, maxBytes, bytes }: one checked BASE file name — no
 *                        folders above it — and two sizes in bytes, re-validated by safeDetail before sending)
 *                     { type: 'sync-progress', vault, files, filesTotal, bytes, bytesTotal, percent, transferring,
 *                        fileProgress }  (in-flight; integers only — counts, totals, rclone's percentage, how many
 *                        files are in flight and the percentage of each — never a line, never a file path;
 *                        unsolicited, no id, fired as a transfer moves)
 *                     { type: 'bye' }             { type: 'error', op }   (op only — never a raw message)
 *
 * The key is used only to open the database and is then zeroized in this process; it is never logged.
 */

import path from 'node:path';
import * as stateDb from '../main/utils/state-db';
import { RcloneRunner } from './rclone-runner';
import * as ephemeralConfig from './ephemeral-config';
import { deriveCredSub } from './helper-sub';
import * as syncEngine from './sync-engine';
import { runVaultSync } from './sync-run';
import { createVaultForget } from './vault-forget';
import fs from 'node:fs';
import type { ChildMessage, ParentMessage, RunStateEntry, SafeDetail } from './protocol';
import type { RunnerError } from './rclone-runner';
import type { ProgressCounts } from './stats-parse';

type Message<T extends ParentMessage['type']> = Extract<ParentMessage, { type: T }>;
type Db = ReturnType<typeof stateDb.openStateDb>;

let db: Db | null = null;
let rclone: RcloneRunner | null = null; // the standard-vault sync runner (one-shot rclone children), if configured
let rcloneRunDir: string | null = null; // where per-run ephemeral rclone configs live (under userData)
let syncReady: { version: string | null; raw: string } | null = null; // cached rclone readiness (verified once: pinned binary + version)
let sftpConfig: string | null = null; // the prepared rclone remote config (obscured cred) held in memory for a run
let syncInFlight = false; // one bisync at a time in the helper: a second request is refused, never run concurrently
let credGen = 0; // bumped on every fresh sftp-cred prepared — lets a per-step request confirm a NEW cred arrived
let needCredSeq = 0; // id source for helper-initiated 'need-sftp-cred' requests
const needCredPending = new Map<
  string,
  { resolve: (r: { ok: boolean; reason: string | null }) => void; timer: NodeJS.Timeout }
>(); // request id -> { resolve, timer }

function reply(msg: ChildMessage) {
  try {
    process.parentPort.postMessage(msg);
  } catch {
    /* parent gone; nothing to do */
  }
}

// Ask MAIN to mint+send a fresh single-use credential for `vault` (the server burns one on first use, so each
// rclone process of a resync needs its own). Main authorises or refuses; the credential itself arrives on the
// sftp-cred path (onSftpCred), never in this reply. Fail-closed on timeout — the step then does not run.
function requestFreshCred(vault: string, timeoutMs = 20000) {
  return new Promise<{ ok: boolean; reason?: string | null }>((resolve) => {
    const id = 'nc' + ++needCredSeq;
    const timer = setTimeout(() => {
      if (needCredPending.delete(id)) resolve({ ok: false, reason: 'cred-request-timeout' });
    }, timeoutMs);
    if (timer.unref) timer.unref();
    needCredPending.set(id, { resolve, timer });
    reply({ type: 'need-sftp-cred', id, vault });
  });
}

// A per-step credential provider for the resync engines: request a fresh single-use credential from main, and
// only if a NEW one actually arrived (credGen advanced — never proceed on a stale slot even if main said ok),
// rewrite the run's ephemeral config atomically so the next rclone process authenticates with it. Returns the
// typed reason on any failure, so it becomes the step's honest outcome.
async function prepareFreshCred(
  vault: string,
  cfgPath: string,
): Promise<{ ok: boolean; reason?: string }> {
  const before = credGen;
  const r = await requestFreshCred(vault);
  if (!r || !r.ok) return { ok: false, reason: (r && r.reason) || 'cred-request-failed' };
  if (credGen === before || !sftpConfig) return { ok: false, reason: 'cred-request-failed' }; // ok, but no fresh cred landed
  try {
    ephemeralConfig.rewriteEphemeralConfig(cfgPath, sftpConfig);
  } catch {
    return { ok: false, reason: 'cred-config-write-failed' };
  }
  return { ok: true };
}

function onInit(m: Message<'init'>) {
  // Standard-vault sync needs no zero-knowledge/DB key (server-side encrypted), so the runner is set up
  // independently of the DB key. The binary path + pin come from the parent's config.
  if (m.rclone && m.rclone.bin) {
    rclone = new RcloneRunner({
      rcloneBin: m.rclone.bin,
      expectVersion: m.rclone.version || null,
      expectSha256: m.rclone.sha256 || null,
    });
    rcloneRunDir = path.join(m.dir, 'rclone');
    const runDir = rcloneRunDir;
    // Crash-sweep: remove any per-run cred config orphaned by a prior crash before sync resumes.
    // Fail-closed — a lingering cred file is surfaced, never left silently.
    try {
      ephemeralConfig.sweepStaleConfigs(runDir);
    } catch {
      reply({ type: 'error', op: 'sweep-stale-configs' });
    } // op only — a raw error message never reaches the wire
  }
  if (!m.dbk) {
    // No key was handed in. Two DISTINCT cases, kept distinct because recovery differs: an insecure
    // keychain backend ('no-secure-store' — nothing durable can be stored, a benign unavailable) versus a
    // wrapped key that exists on disk but could not be unwrapped ('db-key-unreadable' — the saved state is
    // present but locked, an honest problem a deliberate reset resolves). Either way the encrypted store is
    // not created and no zero-knowledge metadata is persisted; the run-state layer reports 'unknown' so no
    // vault is mistaken for never-run while the store is unavailable.
    reply({ type: 'ready', encrypted: false, reason: m.keyReason || 'no-secure-store' });
    return;
  }
  const dbk = Buffer.from(m.dbk); // a private copy we control + can zeroize
  try {
    db = stateDb.openStateDb(m.dir, dbk);
    reply({ type: 'ready', encrypted: true });
  } catch {
    // The wrapped key unwrapped fine but the database itself could not be opened (a corrupt DB, or a key
    // that no longer matches this DB). Do NOT let the throw escape as a dropped {type:'error'} that leaves
    // the supervisor stuck 'starting' forever. Report ready WITHOUT a store and with a typed, bounded reason
    // so the status layer surfaces an honest, non-retrying problem; the DB file is left intact for a reset.
    db = null;
    reply({ type: 'ready', encrypted: false, reason: 'db-unreadable' });
  } finally {
    dbk.fill(0); // zeroize our copy
    try {
      if (m.dbk.fill) m.dbk.fill(0);
    } catch {
      /* the transferred view too */
    }
  }
}

// Standard-vault sync health: verify the pinned rclone once (checksum + version) and report its
// version. This is the daemon supervising rclone through a one-shot child — no listener, no key material.
async function onSyncStatus(m: Message<'sync-status'>) {
  if (!rclone) {
    reply({ type: 'sync-status', id: m.id, ok: false, sub: 'prepare-failed' });
    return;
  }
  try {
    // Per-dispatch TOCTOU re-check: re-hash the pinned binary (TTL-governed, no spawn). A same-path swap since
    // the first ready() is caught HERE — it sticky-flips verified false and throws 'checksum-mismatch', so the
    // gate reports not-ready and every spawn refuses until a fresh matching hash. Never green on a stale boolean.
    rclone.recheck();
    if (!syncReady) syncReady = await rclone.ready();
    reply({ type: 'sync-status', id: m.id, ok: true, version: syncReady.version });
  } catch (e) {
    const err = e as RunnerError | null;
    // If the TOCTOU rail flipped the runner unverified, DROP the cached readiness so the next call re-verifies
    // and this reply reports the typed sub — never a stale cached version behind an unverified binary.
    if (rclone && !rclone.isVerified()) syncReady = null;
    // Carry the SAME bounded sub enum the cred path uses (the runner tags checksum/binary-missing/spawn/version/
    // obscure; anything else is 'prepare-failed') plus the non-secret installed/pinned version strings — never
    // the raw message, path, or SHA, and never an `error` field. The readiness gate's signal: main skips the mint.
    const sub = err && typeof err.subReason === 'string' ? err.subReason : 'prepare-failed';
    const installed = err && err.installed != null ? String(err.installed) : null;
    const pinned = err && err.pinned != null ? String(err.pinned) : null;
    try {
      console.error('[sync] rclone health check failed sub=' + sub);
    } catch {
      /* ignore */
    }
    reply({ type: 'sync-status', id: m.id, ok: false, sub, installed, pinned });
  }
}

// Receive a per-run scoped SFTP credential over the private channel and prepare the rclone config in
// memory. The plaintext password is obscured into rclone's config form immediately (JIT) and only the
// prepared config text is retained; the plaintext is not written anywhere and not echoed back. The ack
// reports readiness only — never the credential or the config.
async function onSftpCred(m: Message<'sftp-cred'>) {
  const b: Partial<NonNullable<Message<'sftp-cred'>['bundle']>> = (m && m.bundle) || {};
  if (!rclone) {
    reply({ type: 'sftp-cred-ack', id: m.id, ok: false, sub: 'prepare-failed' });
    return;
  }
  try {
    if (!syncReady) syncReady = await rclone.ready();
    const obscuredPass = await rclone.obscure(b.password);
    sftpConfig = ephemeralConfig.formatSftpRemote('vault', {
      host: b.host,
      port: b.port,
      user: b.user,
      obscuredPass,
      hostKeys: b.hostKeys,
    });
    credGen += 1; // a fresh credential is now prepared — a pending per-step request can confirm it arrived
    reply({ type: 'sftp-cred-ack', id: m.id, ok: true });
  } catch (e) {
    const err = e as RunnerError | null;
    sftpConfig = null;
    if (rclone && !rclone.isVerified()) syncReady = null; // rail flipped unverified — drop the stale cache
    // Categorize WHY the helper could not prepare a credential into ONE bounded, leak-safe sub-reason (see
    // deriveCredSub): a runner-tagged failure passes through, a malformed config becomes the FIXED enum
    // 'config-format-failed' (message TESTED, never surfaced), anything else is the generic 'prepare-failed'.
    // The ack carries the enum + the non-secret installed/pinned strings ONLY — never the raw message, path,
    // or SHA (that would reopen the raw-error leak).
    const sub = deriveCredSub(err);
    const installed = err && err.installed != null ? String(err.installed) : null;
    const pinned = err && err.pinned != null ? String(err.pinned) : null;
    reply({ type: 'sftp-cred-ack', id: m.id, ok: false, sub, installed, pinned });
  }
}

// Drop the prepared SFTP config from memory — on app lock, and when the account session ends. Until a
// fresh credential is sent, the next run fails closed with 'no sftp cred prepared'. Acked so the clear is
// observable to the caller (the lock flow can confirm the daemon holds nothing before it reports Locked).
function onSftpCredClear(m: Message<'sftp-cred-clear'>) {
  sftpConfig = null;
  reply({ type: 'sftp-cred-ack', id: m.id, ok: true });
}

// A sync stopped on this computer: forget the vault's run history and its bisync listings, so a later set-up
// (into the same folder or another) starts with a fresh baseline instead of a repair against stale state.
// Never while a run is in flight: the forget then waits for it to end (vault-forget.ts). Never any file of the person's.
function onSyncForget(m: Message<'sync-forget'>) {
  const vault = m && typeof m.vault === 'string' ? m.vault : null;
  if (!vault) {
    reply({ type: 'sync-forget-result', id: m.id, ok: false });
    return;
  }
  // ok for a queued forget too: it will be carried out when the run ends.
  const answer = vaultForget.request(vault, syncInFlight);
  reply({ type: 'sync-forget-result', id: m.id, ok: answer !== 'failed' });
}

function forgetVaultNow(vault: string): boolean {
  let ok = true;
  if (db) {
    try {
      stateDb.forgetRunState(db, vault);
    } catch {
      ok = false;
    }
  }
  if (rcloneRunDir) {
    try {
      fs.rmSync(syncEngine.bisyncWorkdir(rcloneRunDir, vault), { recursive: true, force: true });
    } catch {
      ok = false;
    }
  }
  return ok;
}
const vaultForget = createVaultForget(forgetVaultNow);

// Report each requested vault's run-state so the scheduler (in main) can tell a never-run vault from a
// blocked one without opening the state DB itself (the daemon stays its single owner). This is OPERATIONAL
// METADATA ONLY — the two run-state columns (last typed result, resync-owed) — never a credential or any
// zero-knowledge material. A vault with NO row is reported as null (never-run) — the ONE source of truth
// for the never-run vs blocked distinction, so main never double-defaults it. A read that CANNOT be made
// (a throwing read, or no state DB this session) is reported 'unknown', NEVER null, so main skips it as
// state-uncertain instead of mistaking it for never-run and dispatching a spurious initial resync.
function onRunState(m: Message<'run-state'>) {
  const vaults: unknown[] = Array.isArray(m && m.vaults) ? (m.vaults ?? []) : [];
  const states: Record<string, RunStateEntry> = {};
  // No state DB this session (no key yet) — we CANNOT know any vault's run-state. Report every vault as
  // 'unknown', NEVER null: null is reserved for a real MISSING row (a genuinely never-run vault). Conflating
  // "can't tell" with "never run" would dispatch a spurious INITIAL RESYNC — and with no DB nothing is ever
  // recorded, so it would recur every tick (a resync loop → mass keep-both duplication). Fail-closed.
  if (!db) {
    for (const v of vaults) states[String(v)] = 'unknown';
    reply({ type: 'run-state-result', id: m.id, states });
    return;
  }
  for (const v of vaults) {
    try {
      const st = stateDb.getRunState(db, v as string);
      // getRunState synthesises lastResult:null only for a MISSING row (a real row always has a result),
      // so a null result IS the never-run signal — report it as null rather than a synthesised default.
      states[String(v)] =
        st.lastResult == null
          ? null
          : { lastResult: st.lastResult, resyncRequired: !!st.resyncRequired };
    } catch {
      states[String(v)] = 'unknown';
    } // a locked / corrupt / closed read is UNKNOWN, never never-run
  }
  reply({ type: 'run-state-result', id: m.id, states });
}

// Only numbers leave the helper as progress: each field re-coerced to an integer or null, the per-file list to
// a short list of integers. Whatever shape the parser handed over, nothing else can ride on this message.
function progressNumbers(c: Partial<ProgressCounts> | null | undefined) {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const fileProgress = c && c.fileProgress;
  const list = Array.isArray(fileProgress)
    ? fileProgress.filter((x) => Number.isInteger(x) && x >= 0 && x <= 100).slice(0, 8)
    : [];
  return {
    files: num(c && c.files),
    filesTotal: num(c && c.filesTotal),
    bytes: num(c && c.bytes),
    bytesTotal: num(c && c.bytesTotal),
    percent: num(c && c.percent),
    transferring: num(c && c.transferring) || 0,
    fileProgress: list,
  };
}

// A remote path is one safe directory segment (the vault's name, or its id form) — the same rule main applies
// before it is ever sent. It is used here only to build a listing-file key, never a filesystem path.
// eslint-disable-next-line no-control-regex -- control characters are rejected on purpose
const REMOTE_SEGMENT_RE = /^[^\\/\u0000-\u001f]{1,255}$/;
function isRemoteSegment(s: unknown): s is string {
  return typeof s === 'string' && REMOTE_SEGMENT_RE.test(s) && s !== '.' && s !== '..';
}

// The outcome DETAIL, re-validated at the process boundary. The classifier already bounds and checks what it
// builds; this repeats the check where the promise is actually made ("never raw output"), so a future caller
// that hands this handler a richer object cannot widen what leaves the helper. Only two fields survive: a base
// file name (no separators, no control characters, bounded) and a positive, sane byte count. Anything else —
// extra keys, a path, a wrong type — yields null, and the status layer falls back to its no-name wording.
// eslint-disable-next-line no-control-regex -- control characters are rejected on purpose
const DETAIL_NAME_RE = /^[^\u0000-\u001f\u007f\\/:*?"<>|]{1,80}$/;
const DETAIL_MAX_BYTES = 1024 ** 5; // a petabyte: far above any real limit, and a hard stop on a silly number
function safeDetail(d: unknown): SafeDetail | null {
  const x = d as { file?: unknown; maxBytes?: unknown; bytes?: unknown } | null | undefined;
  return safeDetailOf(x);
}

function safeDetailOf(
  d: { file?: unknown; maxBytes?: unknown; bytes?: unknown } | null | undefined,
): SafeDetail | null {
  if (!d || typeof d !== 'object') return null;
  const file = typeof d.file === 'string' && DETAIL_NAME_RE.test(d.file) ? d.file : null;
  const size = (v: unknown): number | null =>
    typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= DETAIL_MAX_BYTES ? v : null;
  const maxBytes = size(d.maxBytes);
  const bytes = size(d.bytes); // the failing file's own size, read from the local copy
  return file || maxBytes || bytes ? { file, maxBytes, bytes } : null;
}

// Run one vault sync using the config prepared by the last sftp-cred. Delete-safety, the first-run/blocked
// resync gate, and the rule that a resync goes ONLY through the zero-loss (keep-both) path live in the
// engine + its router; this handler just supplies the ephemeral config + workdir and relays a SUMMARIZED
// outcome (never raw rclone output, never the cred/config). The remote name matches the one
// formatSftpRemote used ('vault'); the caller supplies only the path within it.
async function onSyncRun(m: Message<'sync-run'>) {
  const b = (m && m.spec) || {};
  if (!rclone || !rcloneRunDir) {
    reply({ type: 'sync-run-result', id: m.id, ok: false, reason: 'rclone-unconfigured' });
    return;
  }
  if (!sftpConfig) {
    reply({ type: 'sync-run-result', id: m.id, ok: false, reason: 'no-cred-prepared' });
    return;
  }
  if (!b.vault || !b.local || typeof b.remotePath !== 'string') {
    reply({ type: 'sync-run-result', id: m.id, ok: false, reason: 'bad-run-spec' });
    return;
  }
  // One bisync at a time in the helper. The caller's global mutex already serialises runs, but if the
  // caller ever gives up early (its own timeout) while a long run is still going here, this refuses the
  // second request rather than starting two rclone children on the same vault. ran:false, so the caller
  // records nothing — the still-running first run remains the source of truth.
  // A TYPED refusal, not a bare error: this fires exactly when a healthy long run is still going, so the
  // caller must be able to tell it apart from a real failure (and never count it as one, or as a run that
  // completed). ran:false + refused:'already-running'; no error prose to be mistaken for a fault.
  if (syncInFlight) {
    reply({ type: 'sync-run-result', id: m.id, ok: false, ran: false, refused: 'already-running' });
    return;
  }
  const runner = rclone;
  const runDir = rcloneRunDir;
  const config = sftpConfig;
  const vault = b.vault;
  const local = b.local;
  const remotePath = b.remotePath;
  syncInFlight = true;
  try {
    if (!syncReady) syncReady = await runner.ready();
    const workdir = syncEngine.bisyncWorkdir(runDir, vault);
    const remote = 'vault:' + remotePath;
    // A folder that was moved or renamed keeps its baseline: the prior listings are re-keyed to the new path.
    if (typeof b.movedFrom === 'string' && b.movedFrom) {
      try {
        syncEngine.carryListings(workdir, { from: b.movedFrom, to: local });
      } catch {
        /* bisync will ask for a repair if it cannot continue */
      }
    }
    // A vault whose run switched between the account path and this computer's own device path (the same server
    // directory under another name) keeps its baseline too: the pair's listings are re-keyed to the new remote.
    // After the local carry, so a move and a switch in the same run compose.
    if (isRemoteSegment(b.remoteMovedFrom) && b.remoteMovedFrom !== remotePath) {
      try {
        syncEngine.carryListings(workdir, {
          from: { local: local, remote: 'vault:' + b.remoteMovedFrom },
          to: { local: local, remote },
        });
      } catch {
        /* as above */
      }
    }
    // A baseline that recorded an empty side cannot be run normally by bisync; with files now on the local side
    // the fresh baseline goes through the zero-loss path (sync-engine.js explains why nothing is lost).
    let resync = !!b.resync;
    if (!resync) {
      try {
        resync = syncEngine.needsZeroLossBaseline({ local: local, remote, workdir });
      } catch {
        resync = false;
      }
    }
    // A resync runs several rclone processes, each of which burns a single-use credential — so each gets its
    // own fresh one via prepareFreshCred (main authorises + sends; this rewrites the ephemeral config). A
    // normal one-process bisync needs no provider: it uses the dispatch credential already prepared.
    const r = await ephemeralConfig.withEphemeralConfig(runDir, config, (cfgPath) =>
      runVaultSync({
        runner,
        db,
        vault,
        local,
        remote,
        workdir,
        config: cfgPath,
        resync,
        prepareCred: resync ? () => prepareFreshCred(vault, cfgPath) : undefined,
        // Progress: the runner extracts integers from rclone's stats (counts, totals, the percentage, the
        // in-flight files' percentages) and calls this as they advance; forward them to main as an unsolicited
        // progress event for the status hub — never a line, never a path (the path-bearing stats lines die in
        // the daemon's stats parser).
        onProgress: (c) => reply({ type: 'sync-progress', vault, ...progressNumbers(c) }),
      }),
    );
    reply({
      type: 'sync-run-result',
      id: m.id,
      ok: true,
      ran: r.ran,
      result: r.result,
      reason: r.reason,
      resyncRequired: r.resyncRequired,
      needsAttention: r.needsAttention,
      code: r.code,
      preserved: r.preserved,
      detail: safeDetail(r.detail),
    });
  } catch (e) {
    const err = e as (RunnerError & { name?: unknown }) | null;
    // If a per-spawn re-hash flipped the rail unverified mid-run (a binary swap), drop the cached readiness so
    // the NEXT dispatch's gate re-verifies and refuses with the typed helper-not-ready(checksum-mismatch).
    if (rclone && !rclone.isVerified()) syncReady = null;
    // Never surface the raw run error — an rclone/engine exception message can carry a path. A bounded reason
    // stands in; only the error's class and platform code (bare tokens, never a message) ride along for diagnosis.
    const errorName =
      err && typeof err.name === 'string' && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : 'Error';
    const errorCode =
      err && typeof err.code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(err.code)
        ? err.code
        : null;
    const errorSub =
      err && typeof err.subReason === 'string' && /^[a-z-]{1,40}$/.test(err.subReason)
        ? err.subReason
        : null;
    try {
      console.error('[sync] run error:', errorName, errorCode || '', errorSub || '');
    } catch {
      /* ignore */
    }
    reply({
      type: 'sync-run-result',
      id: m.id,
      ok: false,
      reason: 'run-error',
      errorName,
      errorCode,
      errorSub,
    });
  } finally {
    syncInFlight = false;
    sftpConfig = null; // a single-use credential is spent after its run — never leave one held between runs
    vaultForget.runEnded(); // after the run wrote its history, so a forget that waited for it is not undone
  }
}

process.parentPort.on('message', (event) => {
  const m = ((event && event.data) || {}) as ParentMessage;
  try {
    switch (m.type) {
      case 'init':
        onInit(m);
        break;
      case 'ping':
        reply({ type: 'pong', t: m.t });
        break;
      case 'sync-status':
        void onSyncStatus(m);
        break;
      case 'sftp-cred':
        void onSftpCred(m);
        break;
      case 'sftp-cred-clear':
        onSftpCredClear(m);
        break;
      case 'need-sftp-cred-result': {
        const e = needCredPending.get(m.id);
        if (e) {
          needCredPending.delete(m.id);
          clearTimeout(e.timer);
          e.resolve({ ok: !!m.ok, reason: m.reason || null });
        }
        break;
      }
      case 'run-state':
        onRunState(m);
        break;
      case 'sync-run':
        void onSyncRun(m);
        break;
      case 'sync-forget':
        onSyncForget(m);
        break;
      case 'zk-lock':
        // Drop the daemon's in-memory ZK sync key as part of the atomic lock purge, then ACK so the
        // purge is observable (request->ack; the id correlates the reply). No such key exists until
        // the sync engine is added, so this is a wired hook today that acks immediately. (Later: a
        // true zeroize of the daemon's ZK key + per-vault DEKs — Node Buffers, explicit .fill(0) —
        // happens BEFORE this ack, so the ack only fires once the bytes are gone.)
        reply({ type: 'zk-locked', id: m.id });
        break;
      case 'shutdown':
        try {
          if (db) db.close();
        } catch {
          /* best effort */
        }
        db = null;
        reply({ type: 'bye' });
        break;
      default:
        reply({ type: 'error', op: String((m as { type?: unknown }).type) });
    }
  } catch {
    reply({ type: 'error', op: String(m && m.type) }); // op only — a handler throw's raw message never reaches the wire
  }
});

reply({ type: 'hello' });
