/*
 * The single computed sync-status model — the one place that turns raw signals (the supervised
 * daemon's lifecycle, the app lock, network reachability, and each vault's last typed sync outcome)
 * into ONE honest state for the tray glance, plus a per-vault breakdown for the menu and the
 * read-only status channel.
 *
 * The vocabulary is fixed and small:
 *   up-to-date · syncing · paused · needs-decision · sync-problem
 * plus 'waiting' for a vault that is set up but has not run yet — a calm, NON-active state that is
 * deliberately NOT "syncing" (nothing is transferring) and NOT "up to date" (it has never synced), so
 * a configured vault never claims to be syncing while no run is happening;
 * and two non-running conditions that are NOT sync states because sync cannot or does not run in
 * them: 'unavailable' (no OS secret store, so nothing durable to sync) and 'not-configured' (no
 * vault has been offered a folder yet). Keeping those separate avoids dressing "sync can't run" up
 * as a calm sync state.
 *
 * Two rules keep the aggregate honest:
 *   - Precedence: sync-problem > needs-decision > paused > syncing > waiting > up-to-date. The overall glance
 *     is the HIGHEST-precedence contributor across every vault and every global signal — a single
 *     unresolved item forbids the green "up to date" face. A locked vault that ALSO has a conflict
 *     reads "needs your decision", not merely "paused".
 *   - A dead/looping daemon is a sync problem, never a sixth state and never a calm face: once the
 *     supervisor gives up (the crash-loop ceiling), the glance is "sync problem" until a deliberate
 *     restart, so a stopped background helper is never presented as working.
 *
 * Pure and side-effect free (no Electron, no IO) so it can be exhaustively unit-tested; the tray,
 * notifications, channel, and scheduler consume it.
 */

import type { CredentialPath } from './mint-path';

// The running/active states plus the calm 'waiting' (set up, not run yet) and the two non-running
// conditions.
const STATE = Object.freeze({
  UP_TO_DATE: 'up-to-date',
  WAITING: 'waiting', // configured but not run yet — calm, non-active, never "syncing"
  SYNCING: 'syncing',
  PAUSED: 'paused',
  NEEDS_DECISION: 'needs-decision',
  SYNC_PROBLEM: 'sync-problem',
  // Non-running conditions — sync is not running, and honestly is not claimed to be.
  UNAVAILABLE: 'unavailable', // no OS secret store: nothing durable, background helper withheld
  NOT_CONFIGURED: 'not-configured', // no vault has been given a local folder yet
});

export type SyncState = (typeof STATE)[keyof typeof STATE];

/** The states one vault can be in. 'not-configured' is only ever the whole picture. */
export type VaultState = Exclude<SyncState, 'not-configured'>;

/** The numbers behind a "Syncing…" line. Never a path. */
export interface TransferProgress {
  files: number | null;
  filesTotal: number | null;
  bytes: number | null;
  bytesTotal: number | null;
  percent: number | null;
  transferring: number;
  fileProgress: number[];
}

/** What the last outcome was about: one file's checked name, its size, and the vault's room. */
export interface OutcomeDetail {
  file?: string | null;
  maxBytes?: number | null;
  bytes?: number | null;
  limitBytes?: number | null;
  freeBytes?: number | null;
}

/** A live reason a vault cannot run right now. */
export interface VaultCondition {
  state: VaultState;
  reason: string | null;
  sub?: string | null;
  installed?: string | null;
}

/** One vault's signals, before they are folded into a state. */
export interface VaultSignals {
  vault: string;
  running?: boolean;
  transferring?: boolean;
  progress?: TransferProgress | null;
  lastResult?: string | null;
  resyncRequired?: boolean;
  condition?: VaultCondition | null;
  detail?: OutcomeDetail | null;
  retryAt?: number | null;
  lastSyncedAt?: number | null;
  via?: CredentialPath | null;
}

interface VaultFace {
  vault: string;
  state: VaultState;
  reason: string | null;
  sub?: string | null;
  installed?: string | null;
  running: boolean;
  resyncRequired: boolean;
}

/** One vault's state, as the tray and the pages show it. */
export interface VaultStatus extends VaultFace {
  progress: TransferProgress | null;
  detail: OutcomeDetail | null;
  retryAt: number | null;
  lastSyncedAt: number | null;
  via?: CredentialPath;
}

/** The raw signals behind the aggregate. */
export interface StatusSignals {
  hasSecureStore?: boolean;
  locked?: boolean;
  online?: boolean;
  deviceLive?: boolean;
  daemon?: string;
  crashLoopLatched?: boolean;
  vaults?: VaultSignals[];
}

/** The one computed status. The early answers carry only the first five fields. */
export interface SyncStatus {
  state: SyncState;
  label: string;
  reason: string | null;
  vaults: VaultStatus[];
  condition: 'unavailable' | 'not-configured' | null;
  sub?: string | null;
  installed?: string | null;
  detail?: OutcomeDetail | null;
  retryAt?: number | null;
  progress?: TransferProgress | null;
  online?: boolean;
}

export type PublicStatus = Omit<SyncStatus, 'detail' | 'vaults'> & {
  vaults: Omit<VaultStatus, 'detail'>[];
};

interface Contributor {
  state: SyncState;
  reason: string | null;
  vault?: string;
  progress?: TransferProgress | null;
  sub?: string | null;
  installed?: string | null;
  detail?: OutcomeDetail | null;
  retryAt?: number | null;
}

// Higher wins the aggregate. The two non-running conditions are handled before ranking (they mean
// "no running state applies"), so they carry no rank here. 'waiting' sits above up-to-date (a
// never-run vault forbids the green "up to date" glance) and below syncing (a real in-flight run wins).
const RANK: Readonly<Partial<Record<SyncState, number>>> = Object.freeze({
  [STATE.SYNC_PROBLEM]: 6,
  [STATE.NEEDS_DECISION]: 5,
  [STATE.PAUSED]: 4,
  [STATE.SYNCING]: 3,
  [STATE.WAITING]: 2,
  [STATE.UP_TO_DATE]: 1,
});

// The two unranked conditions give NaN, so every comparison with them is false.
function rankOf(state: SyncState): number {
  return RANK[state] ?? NaN;
}

// The human label for each state. The finer per-reason wording (paused-because-locked vs
// waiting-to-reconnect vs can't-verify-yet, and the per-outcome sentences) is carried in
// `reason`/`detail` and finalized alongside the rest of the human copy.
const LABEL: Readonly<Record<SyncState, string>> = Object.freeze({
  [STATE.UP_TO_DATE]: 'Up to date',
  [STATE.WAITING]: 'Sync set up — not running yet',
  [STATE.SYNCING]: 'Syncing',
  [STATE.PAUSED]: 'Paused',
  [STATE.NEEDS_DECISION]: 'Needs your decision',
  [STATE.SYNC_PROBLEM]: 'Sync problem',
  [STATE.UNAVAILABLE]: 'Sync unavailable',
  [STATE.NOT_CONFIGURED]: 'Sync not set up',
});

/*
 * Map one vault's last typed sync outcome to a running state. The outcome strings are exactly those
 * the sync engine's outcome classifier emits (plus the engine's own 'blocked-needs-resync' when a
 * run is refused because a resync is owed). A null outcome means the vault is configured but has not
 * completed a run yet — surfaced as a calm "waiting to sync", never as green.
 *
 * The three states that need a deliberate person to act are 'needs-decision' (a choice or a repair)
 * and 'sync-problem' (something is wrong). 'auth-failed' is a decision (sign in again), not a scary
 * problem. A host-key MISMATCH is a problem that must be acted on (a changed server identity); a
 * host key that simply cannot be verified yet (an older server without the endpoint) is a calm
 * paused state, not a problem.
 */
const OUTCOME_STATE: Readonly<Record<string, { state: VaultState; reason?: string }>> =
  Object.freeze({
    ok: { state: STATE.UP_TO_DATE },
    'resync-ok': { state: STATE.UP_TO_DATE },
    'conflict-keep-both': { state: STATE.NEEDS_DECISION, reason: 'conflict-keep-both' },
    'needs-resync': { state: STATE.NEEDS_DECISION, reason: 'needs-repair' },
    'blocked-needs-resync': { state: STATE.NEEDS_DECISION, reason: 'needs-repair' },
    'abort-excessive-delete': { state: STATE.NEEDS_DECISION, reason: 'confirm-large-delete' },
    // A different safety abort than the delete cap (all files on one side read as changed). It needs a deliberate
    // resync to re-establish the baseline — surfaced as a repair, NOT as a "large delete" (which it is not).
    'abort-all-changed': { state: STATE.NEEDS_DECISION, reason: 'needs-repair' },
    'auth-failed': { state: STATE.NEEDS_DECISION, reason: 'sign-in-needed' },
    // A persistent auth-failed for a password-protected vault (past its one retry): the likely cause is a rotated
    // vault password, so the remedy is to unlock the vault (re-enter its password), NOT to sign in again.
    'auth-failed-locked': { state: STATE.NEEDS_DECISION, reason: 'needs-unlock' },
    // A device-path run refused at the SFTP door: this computer's standing is re-checked on the next pass and
    // becomes its own honest state there (revoked, suspended, prove-once-more) — calm meanwhile.
    'auth-failed-device': { state: STATE.PAUSED, reason: 'device-access-check' },
    // The server answered and refused the session channel: this computer's credential was turned away, or the
    // server had no session slot left. Calm and RETRYABLE — the scheduler is already backing off — and pointedly
    // NOT an account remedy: asking someone to sign in because a server is busy would be a lie.
    'channel-refused': { state: STATE.PAUSED, reason: 'sync-server-refusing' },
    'path-too-long': { state: STATE.NEEDS_DECISION, reason: 'path-too-long' },
    // The repair stopped before its resync: a file only on the server has a name the folder here already holds
    // (or one the disk treats as the same, ignoring letter case or accents). Only the person can rename one.
    'name-clash': { state: STATE.NEEDS_DECISION, reason: 'name-clash' },
    // The three ways a file did not land on the server, kept apart because the person's next step differs and
    // because saying the wrong one is worse than saying the vague one:
    //   - the server named a size limit the file is over: nothing is wrong with the sync, one file is too big,
    //     and only the person can decide what to do about it — a decision;
    //   - the server said it had no room: nothing for the person to fix on this computer, and it may well have
    //     room again later — a calm paused state that keeps retrying;
    //   - the server took the bytes and then did not keep the file: a real failure with NO knowable cause here,
    //     so it is a decision (a person has to look) worded as exactly that and never as a guess.
    'file-too-large': { state: STATE.NEEDS_DECISION, reason: 'file-too-large' },
    'server-no-space': { state: STATE.PAUSED, reason: 'server-no-space' },
    'upload-not-stored': { state: STATE.NEEDS_DECISION, reason: 'upload-not-stored' },
    // The vault's OWN allowance is spent — established from the server's own two numbers (vault-space.js), never
    // guessed from a silence. A decision: nothing retries its way out of a full vault.
    'vault-full': { state: STATE.NEEDS_DECISION, reason: 'vault-full' },
    // The SFTP door could not be reached (refused, timed out, no such host). Calm at first — a laptop that woke up
    // before its network did — and the scheduler stops minting credentials until the door answers a credential-free
    // probe; persisting, the status sink escalates it to a problem that still names the real cause.
    'connect-failed': { state: STATE.PAUSED, reason: 'sync-server-unreachable' },
    'host-key-unverified': { state: STATE.PAUSED, reason: 'cannot-verify-yet' },
    // An earlier run's lock on the folder pair has not expired yet (a run cut short, or one still going). Nothing
    // ran and nothing is wrong with the vault; it clears on its own within minutes, so it is a calm wait.
    'pair-locked': { state: STATE.PAUSED, reason: 'earlier-sync-clearing' },
    'host-key-mismatch': { state: STATE.SYNC_PROBLEM, reason: 'host-key-mismatch' },
    error: { state: STATE.SYNC_PROBLEM, reason: 'error' },
    // Persistent failure to sync at all (repeated run errors, or repeated failures before a run even starts).
    // A must-act — sync is not happening — but framed by DURATION, not danger: it is far more often a
    // connection/sign-in issue than corruption, so its copy stays calm.
    'not-syncing': { state: STATE.SYNC_PROBLEM, reason: 'not-syncing' },
    // A code fault in our own sync path (a credential provider that threw, or an unclassified internal error),
    // not a connection issue: a distinct NON-retrying problem, surfaced at once rather than retried as 'error'.
    'sync-error': { state: STATE.SYNC_PROBLEM, reason: 'sync-error' },
  });

// The outcomes that ALREADY say why sync stopped. A resync-owed latch may not replace these with the generic
// "this needs a repair": the repair is real, but it is the second half of the answer, not the answer.
const EXPLAINS_ITSELF = new Set([
  'file-too-large',
  'server-no-space',
  'upload-not-stored',
  'vault-full',
  'path-too-long',
  'name-clash',
]);

/**
 * @param {object} v one vault's signals
 * @param {string} v.vault            vault identifier
 * @param {boolean} [v.running]       a run is in flight right now (dispatch..completion) — drives the per-vault
 *   "Sync now" affordance's honest-concurrency state, NOT the glance; a run may be scanning without transferring.
 * @param {boolean} [v.transferring]  the run is actually moving bytes right now — THIS drives the "syncing"
 *   glance, so a routine no-op check (running but not transferring) stays quiet at its last real state.
 * @param {{files, filesTotal, bytes, bytesTotal, percent, transferring, fileProgress}|null} [v.progress] the
 *   transfer numbers for the "Syncing…" detail — counts, totals, rclone's percentage, how many files are in
 *   flight and each one's percentage; carried through untouched, numbers only, never a path.
 * @param {string|null} [v.lastResult] the last typed outcome, or null if it has never completed a run
 * @param {boolean} [v.resyncRequired] a resync is owed (a blocked latch)
 * @param {{state:string, reason:(string|null)}|null} [v.condition] a live reason the vault cannot run
 *   right now (e.g. it is no longer eligible, the folder is gone, sign-in is needed, consent is owed).
 *   Distinct from a completed run's outcome: it is set when a dispatch was refused/paused rather than run,
 *   and it FORBIDS a stale green — a vault that cannot run must never keep reading "Up to date".
 * @param {number|null} [v.lastSyncedAt] epoch-ms of this vault's last SUCCESSFUL run, or null if it has
 *   never succeeded this session. Carried through untouched for the "Last synced" glance; it never
 *   affects the state (a stale success time must not make a failing vault read green).
 * @returns {{vault:string, state:string, reason:(string|null), running:boolean, resyncRequired:boolean, lastSyncedAt:(number|null)}}
 */
function vaultStateCore(v: VaultSignals): VaultStatus {
  const running = !!v.running;
  const transferring = !!v.transferring;
  const resyncRequired = !!v.resyncRequired;
  const base = baseVaultState(v, transferring, running, resyncRequired);
  // Fold a live can't-run condition over the last-outcome state: it wins whenever it is at least as
  // severe, so a persistent refusal (a decision or a problem) replaces a stale "up to date", while a
  // strictly more severe completed outcome (e.g. a prior sync problem) is not masked by it.
  const cond = v.condition && v.condition.state ? v.condition : null;
  const out: VaultFace =
    cond && rankOf(cond.state) >= rankOf(base.state)
      ? {
          vault: v.vault,
          state: cond.state,
          reason: cond.reason || null,
          sub: cond.sub || null,
          installed: cond.installed || null,
          running,
          resyncRequired,
        }
      : base;
  // progress rides along ONLY while the run in flight is actually transferring — whatever face the vault wears
  // (a Repair's transfer still shows its numbers under "needs your decision"); once nothing moves it is cleared,
  // so a stale count never trails a finished or paused vault.
  const progress = transferring && running && v.progress ? v.progress : null;
  // The last outcome's DETAIL (which file, which stated size, the vault's room) and the refused door's retryAt
  // ride along so the human layer can name them. They are presentation facts only — nothing above reads them,
  // and the state is decided entirely without them, so a missing or malformed detail can never change what the
  // vault is said to BE, only how fully the one sentence explains it. They are dropped the moment a live
  // can't-run condition wins the face, since they describe the outcome that is no longer being shown.
  const showingCondition = out !== base;
  const detail = !showingCondition && v.detail && typeof v.detail === 'object' ? v.detail : null;
  const retryAt = typeof v.retryAt === 'number' && Number.isFinite(v.retryAt) ? v.retryAt : null;
  return {
    ...out,
    running,
    progress,
    detail,
    retryAt,
    lastSyncedAt: v.lastSyncedAt != null ? v.lastSyncedAt : null,
  };
}

function baseVaultState(
  v: VaultSignals,
  transferring: boolean,
  running: boolean,
  resyncRequired: boolean,
): VaultFace {
  const last = v.lastResult != null ? OUTCOME_STATE[v.lastResult] : undefined;
  // A blocked latch (a resync is owed) is a decision the person must make, even mid-run: it never
  // silently clears and it never reads as green. It outranks the transient "syncing" face.
  //
  // The one thing it must NOT do is erase a cause that already explains itself. A file the server would not
  // take makes bisync abort and owe a resync, so the latch is set on exactly the runs whose cause this app
  // just worked out — and answering those with a bare "needs a repair" would put the wrong instruction in
  // front of the person (a repair does not make a file fit, or make a full vault bigger) and lose the
  // sentence that tells them what to actually do. So a self-explaining outcome KEEPS its reason and is lifted
  // to the decision tier the latch belongs to: the cause is named, the repair is still offered, and the
  // sentence for these reasons says the repair is the way back once the cause is dealt with.
  if (resyncRequired && (last == null || rankOf(last.state) < rankOf(STATE.NEEDS_DECISION))) {
    const own = v.lastResult != null && EXPLAINS_ITSELF.has(v.lastResult) ? last : null;
    return {
      vault: v.vault,
      state: STATE.NEEDS_DECISION,
      reason: own?.reason ?? 'needs-repair',
      running,
      resyncRequired,
    };
  }
  if (last) {
    // The "syncing" glance shows ONLY while bytes are actually moving (transferring) and nothing unresolved
    // outranks it. A run that is merely dispatched/scanning (running but not transferring) keeps the vault's
    // last real state — a routine no-op tick never flickers "syncing". An unresolved outcome (a decision or a
    // problem) keeps its face even while the next run moves.
    if (transferring && rankOf(last.state) <= rankOf(STATE.SYNCING)) {
      return { vault: v.vault, state: STATE.SYNCING, reason: null, running, resyncRequired };
    }
    return {
      vault: v.vault,
      state: last.state,
      reason: last.reason || null,
      running,
      resyncRequired,
    };
  }
  // Configured but no completed run yet. Only an actual transfer reads "syncing"; a dispatched-but-scanning
  // first run stays the calm "waiting to start" — never "syncing" while nothing is transferring, never green.
  if (transferring)
    return { vault: v.vault, state: STATE.SYNCING, reason: null, running, resyncRequired };
  return {
    vault: v.vault,
    state: STATE.WAITING,
    reason: 'waiting-first-sync',
    running,
    resyncRequired,
  };
}

// The per-vault state, plus which credential path the run took ('device' | 'account') when known — a
// presentation fact carried alongside the state, never an input to it.
function vaultState(v: VaultSignals): VaultStatus {
  const r = vaultStateCore(v);
  if (v && (v.via === 'device' || v.via === 'account')) r.via = v.via;
  return r;
}

// The per-vault app-lock overlay, composed at model time by credential path (no stored condition). Under the
// lock a vault on THIS computer's own device identity keeps its real state — it keeps syncing on its own
// identity, which needs no account session or zero-knowledge key — but ONLY while the identity is still live
// (deviceLive): a vault whose last run was on the device path but whose identity has since gone reads
// paused-locked, not a stale "up to date", so the glance agrees with the dispatch gate by construction. An
// account-path or not-yet-latched vault reads Paused (reason 'locked'). An unresolved item on the vault (a
// decision or a problem, ranked above PAUSED) still shows: the lock never masks something that needs a person.
function applyLockOverlay(v: VaultStatus, deviceLive: boolean): VaultStatus {
  if (v.via === 'device' && deviceLive === true) return v; // the device path keeps syncing under the lock, while the identity is live
  if (rankOf(v.state) > rankOf(STATE.PAUSED)) return v; // a decision / problem on the vault outranks the overlay
  return { ...v, state: STATE.PAUSED, reason: 'locked' };
}

/**
 * Compute the one honest aggregate plus the per-vault breakdown.
 *
 * @param {object} s the raw signals
 * @param {boolean} [s.hasSecureStore]  false => 'unavailable' (nothing durable to sync)
 * @param {boolean} [s.locked]          the app is locked => paused (unless something unresolved outranks it)
 * @param {boolean} [s.online=true]     false => a calm "waiting to reconnect" (a paused-tier transient)
 * @param {string}  [s.daemon]          supervised-helper lifecycle: 'ready'|'starting'|'crashed'|'stopped',
 *   plus 'init-failed' when the saved state exists but its key won't unwrap / its DB won't open (a problem)
 * @param {boolean} [s.crashLoopLatched] the supervisor gave up after repeated crashes => a sync problem
 * @param {Array}   [s.vaults]          per-vault signals (see vaultState)
 * @returns {{state:string, label:string, reason:(string|null), vaults:Array, condition:(string|null)}}
 */
function computeStatus(s: StatusSignals): SyncStatus {
  const store = s.hasSecureStore !== false;
  if (!store) {
    return {
      state: STATE.UNAVAILABLE,
      label: LABEL[STATE.UNAVAILABLE],
      reason: 'no-secure-store',
      vaults: [],
      condition: 'unavailable',
    };
  }
  // The saved sync state exists but cannot be unlocked/opened on this machine (its wrapped key won't
  // unwrap, or the database itself won't open). A real, NON-retrying problem that must surface even before
  // the per-vault view — and even when the vault list cannot be read because the store is down, so it is
  // never masked as "not configured". The person's files are untouched; sync is paused until it is reset.
  if (s.daemon === 'init-failed') {
    const vaults = Array.isArray(s.vaults) ? s.vaults.map(vaultState) : [];
    return {
      state: STATE.SYNC_PROBLEM,
      label: LABEL[STATE.SYNC_PROBLEM],
      reason: 'state-unreadable',
      vaults,
      condition: null,
    };
  }
  const rawVaults = Array.isArray(s.vaults) ? s.vaults.map(vaultState) : [];
  if (rawVaults.length === 0) {
    return {
      state: STATE.NOT_CONFIGURED,
      label: LABEL[STATE.NOT_CONFIGURED],
      reason: null,
      vaults: [],
      condition: 'not-configured',
    };
  }
  // Compose the app-lock per vault by path: a device vault (with a live identity) keeps its real state (it syncs
  // under the lock), an account-path / not-yet-latched vault reads Paused ('locked'), and an unresolved item
  // still outranks it. deviceLive gates the device-path bypass so the glance can never keep a stale green for an
  // identity that has gone since that vault's last device run.
  const vaults = s.locked
    ? rawVaults.map((v) => applyLockOverlay(v, s.deviceLive === true))
    : rawVaults;

  // Global contributors, each carrying the reason that drives its wording.
  const contributors: Contributor[] = [];
  // A helper that has given up (crash-loop ceiling) is a problem, and must never hide behind a calm
  // face. It outranks everything below and is surfaced until a deliberate restart.
  if (s.crashLoopLatched) contributors.push({ state: STATE.SYNC_PROBLEM, reason: 'sync-stopped' });
  // The app-lock leads the glance as the security state the person chose ('locked'), and the tray appends the
  // sync truth from the per-vault breakdown (a device vault keeps syncing on its own identity). It only wins the
  // aggregate if nothing unresolved outranks it — a decision or a problem on any vault still leads instead.
  if (s.locked) contributors.push({ state: STATE.PAUSED, reason: 'locked' });
  // Offline is a calm, transient paused-tier state, never an alarm.
  if (s.online === false)
    contributors.push({ state: STATE.PAUSED, reason: 'waiting-to-reconnect' });
  // A helper that is restarting (below the ceiling) is a calm transient, not a problem yet.
  if (!s.crashLoopLatched && (s.daemon === 'starting' || s.daemon === 'crashed')) {
    contributors.push({ state: STATE.PAUSED, reason: 'reconnecting' });
  }
  for (const v of vaults)
    contributors.push({
      state: v.state,
      reason: v.reason,
      vault: v.vault,
      progress: v.progress || null,
      sub: v.sub || null,
      installed: v.installed || null,
      detail: v.detail || null,
      retryAt: v.retryAt != null ? v.retryAt : null,
    });

  // The aggregate is the highest-precedence contributor; ties keep the first seen (global before
  // per-vault only where ranks are equal, which does not change the surfaced severity).
  let winner: Contributor = { state: STATE.UP_TO_DATE, reason: null };
  for (const c of contributors) {
    if (rankOf(c.state) > rankOf(winner.state)) winner = c;
  }
  return {
    state: winner.state,
    label: LABEL[winner.state],
    reason: winner.reason || null,
    // The helper-not-ready DETAIL (the specific sub + the daemon-detected installed version) rides on the
    // aggregate when the winner is a helper-not-ready vault, so the tray can compose the per-sub message.
    sub: winner.sub || null,
    installed: winner.installed || null,
    // The winning contributor's own detail + wait, so the ONE-LINE glance can be as specific as the menu item
    // is. Present only when the winner actually carries them.
    detail: winner.detail || null,
    retryAt: winner.retryAt != null ? winner.retryAt : null,
    // The glance's transfer detail, present only when the winning contributor is a syncing vault.
    progress: winner.state === STATE.SYNCING && winner.progress ? winner.progress : null,
    // Carried for the tray's locked glance so it can say "waiting to reconnect" under the lock when offline
    // (nothing can sync then), rather than a stale "up to date". Presentation-only; never affects the state.
    online: s.online !== false,
    vaults,
    condition: null,
  };
}

/**
 * The model as a RENDERER may see it: the same states, labels, symbolic reasons and numbers, with the outcome
 * DETAIL removed.
 *
 * The detail is the one field on the model that can carry a file's NAME, and it exists for the surfaces that
 * live in the main process — the tray glance, its menu, the notification body, and the sentence the Computers
 * window is HANDED (composed in main, never assembled in the page). Nothing a page renders needs the name
 * itself, and the app's standing rule for anything that reaches a page is numbers and symbols only — the same
 * rule that keeps file names out of the live transfer progress. So the boundary is made explicit here, in one
 * function both renderer paths go through, rather than left to each caller to remember.
 */
function publicStatus(model: SyncStatus): PublicStatus {
  if (!model || typeof model !== 'object') return model;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- named only to leave it out of `rest`
  const { detail, ...rest } = model;
  return {
    ...rest,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- named only to leave it out
    vaults: Array.isArray(model.vaults) ? model.vaults.map(({ detail: _d, ...v }) => v) : [],
  };
}

export {
  STATE,
  RANK,
  LABEL,
  OUTCOME_STATE,
  EXPLAINS_ITSELF,
  vaultState,
  computeStatus,
  publicStatus,
};
