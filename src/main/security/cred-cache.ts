/*
 * The main-process SFTP credential minting seam for the background scheduler, and the session host-key pin.
 *
 * The server's temporary SFTP credential is SINGLE-USE: the first successful SFTP authentication atomically
 * burns it, and any later authentication with the same credential is refused. So a credential must be minted
 * FRESH for every rclone authentication (every dispatch, and every process of a multi-step resync) and used
 * exactly once — it must never be cached and re-sent, or the second use presents a spent credential and the
 * run fails "auth-failed". (Embracing single-use also HARDENS the rail: a leaked or intercepted credential is
 * useless after its one use — stronger anti-replay than any cache-and-reuse.)
 *
 * What IS reused is the host-key PIN: the server's identity does not change per credential, so the first
 * successful fetch is pinned for the whole process and carried into every mint unchanged; a later fetch that
 * DIFFERS is a mid-session host-key change and fails closed as a mismatch (never a silent re-accept). The pin
 * survives a lock (it holds no secret); the CREDENTIAL never lingers — it is dropped the moment it is sent.
 *
 * These are load-bearing, not hygiene:
 *   - RAM ONLY, never disk; delivery to the helper is over the private parent<->child channel (`send`).
 *   - MINT-FRESH-PER-USE: never cache or re-send a credential (the single-use contract).
 *   - The plaintext password reference is zeroized once the helper has been handed the bundle.
 *   - The host-key pin is the ONLY retained state; it is carried unchanged and mismatch fails closed.
 *
 * Pure over injected effects (mint/send/clock), so mint-per-use + the session pin are unit-tested without
 * Electron, a network, or a real helper.
 */

import { isTransportError } from '../network/net-errors';

/** A freshly minted single-use SFTP login, as the mint returns it. */
export interface AccessBundle {
  user: string;
  password: string;
  hostKeys?: string | null;
  expiresAt?: string | null;
  host?: string;
  port?: number;
}

/** The helper's answer to a credential. On failure it carries a typed reason (`sub`), never a raw error string. */
export interface CredAck {
  ok: boolean;
  sub?: string | null | undefined;
  installed?: string | null | undefined;
}

export interface CredCacheIo {
  /** Mint a fresh single-use access bundle (mintSftpAccess). */
  mint: (vaultId: string) => Promise<AccessBundle>;
  /** Hand the helper the bundle (sendSftpCred), bound to the child epoch the credential was minted for. */
  send: (bundle: AccessBundle, boundEpoch: number | null) => Promise<CredAck | null | undefined>;
  /** The daemon's current child epoch, sampled at mint time so a restart mid-mint refuses delivery to the replacement child. */
  epoch?: () => number | null;
}

export type SendResult =
  { ok: true } | { ok: false; reason: string; sub?: string; installed?: string | null };

type PinResult = { ok: true; hostKeys: string } | { ok: false; reason: string };

// Turn a mint/host-key error into a status reason the scheduler can map honestly: an expired/invalid account
// session (401/403) needs a sign-in; a server that cannot be verified yet is a calm "can't verify"; a genuine
// transport failure (a 5xx or a network code) is a retryable hiccup. A pre-tagged reason wins. An error with
// NONE of those markers is a code fault in our OWN path, not connectivity — a non-retryable 'internal-error'.
function classifyMintError(err: unknown): string {
  const e = err as
    { reason?: string; status?: number; name?: string; code?: unknown } | null | undefined;
  const reason = e && e.reason;
  if (reason === 'host-key-unverified') return 'host-key-unavailable';
  if (reason) return reason;
  const status = e && e.status;
  // A vault-password mint refusal (400) or its rate limit (429): a NON-retrying must-act, NEVER retryable
  // 'mint-failed'. The server treats a missing/wrong vault password like a wrong one and burns an attempt on a
  // limiter it SHARES with the web UI's vault open — so retrying would lock the owner out of their own vault in
  // the browser. Surfaced as 'needs-unlock' (unlock the vault so its password reaches the mint), a must-act.
  if (status === 400 || status === 429) return 'needs-unlock';
  if (status === 401 || status === 403) return 'no-session';
  // Any other transport/HTTP failure (a 5xx, a recognizable network code) is a genuine, retryable hiccup.
  if (isTransportError(e)) return 'mint-failed';
  // No reason, no status, no network code: a CODE fault in our own path (a bad call, a type error), NOT a
  // connectivity blip. Classify it non-retryable and log its class/code, so a programming fault surfaces as an
  // honest problem quickly instead of being retried forever as 'mint-failed'.
  try {
    console.error('[sync] mint internal error:', (e && e.name) || 'Error', (e && e.code) || '');
  } catch {
    /* ignore */
  }
  return 'internal-error';
}

class CredCache {
  private readonly _mint: CredCacheIo['mint'];
  private readonly _send: CredCacheIo['send'];
  private readonly _epoch: (() => number | null) | null;
  private readonly _pins: Map<string, string>;
  private _endpoint: { host: string; port: number } | null;

  constructor(io: CredCacheIo = {} as CredCacheIo) {
    this._mint = io.mint;
    this._send = io.send;
    this._epoch = typeof io.epoch === 'function' ? io.epoch : null;
    this._pins = new Map(); // host -> pinnedHostKeys  (SESSION pin: carried unchanged; a restart re-fetches)
    this._endpoint = null; // { host, port } of the last mint — the address the runs connect to (no secret)
  }

  /** The SFTP address the last minted credential pointed at ({ host, port }), or null before any mint. */
  lastEndpoint(): { host: string; port: number } | null {
    return this._endpoint ? { ...this._endpoint } : null;
  }

  /** The session's pinned host key line(s) for `host` (comma-joined OpenSSH public-key lines), or null. */
  pinnedHostKeys(host: string | null | undefined): string | null {
    return host != null ? (this._pins.get(host) ?? null) : null;
  }

  /**
   * Mint a FRESH single-use credential for `vaultId`, resolve the session host-key pin, and send it to the
   * helper for exactly ONE rclone authentication. Never caches or re-sends: a temp credential is spent on its
   * first use. Fail-closed — any mint/pin/send failure returns { ok:false, reason } and leaves no credential in
   * play; the plaintext password is dropped once the helper holds it.
   */
  async ensureSent(vaultId: string): Promise<SendResult> {
    // Sample the daemon's child epoch BEFORE the mint. The bundle is bound to it: if a restart replaces the child
    // during the (network) mint, `send` refuses delivery to the replacement rather than hand it a cred minted for
    // a child that is gone — the send-direction sibling of dropping a replaced child's events.
    const epoch = this._epoch ? this._epoch() : null;
    let access: AccessBundle;
    try {
      access = await this._mint(vaultId);
    } catch (e) {
      return { ok: false, reason: classifyMintError(e) };
    }
    if (
      access &&
      typeof access.host === 'string' &&
      typeof access.port === 'number' &&
      Number.isInteger(access.port)
    )
      this._endpoint = { host: access.host, port: access.port };
    // Resolve the SESSION pin for this server: pin once, carry it unchanged, mismatch on a changed re-fetch.
    const pin = this._resolvePin(access && access.host, (access && access.hostKeys) || null);
    if (!pin.ok) {
      this._zeroize(access);
      return { ok: false, reason: pin.reason };
    }
    const bundle = { ...access, hostKeys: pin.hostKeys };
    let ack: CredAck | null | undefined;
    try {
      ack = await this._send(bundle, epoch);
    } catch (e) {
      this._zeroize(bundle);
      this._zeroize(access);
      return {
        ok: false,
        reason: (e as { reason?: string } | null | undefined)?.reason || 'cred-send-failed',
      };
    }
    // The helper now holds the obscured cred for its single run; drop our plaintext references.
    this._zeroize(bundle);
    this._zeroize(access);
    // ANY typed helper sub (a readiness/prepare failure the daemon categorized) becomes the SINGLE
    // non-retrying 'helper-not-ready' reason — a structural fail-safe so an unknown/new sub can never fall
    // through to a calm retry. The specific sub rides separately (it drives ONLY the tray's per-sub detail),
    // with the non-secret installed version from the ACK (the daemon's ground-truth detection; main holds only
    // the pin). A failure with NO sub is a genuine transient send failure → the retryable 'cred-send-failed'.
    // Never a raw error string (an rclone/obscure message can hold the host or a path).
    if (!ack || !ack.ok) {
      if (ack && ack.sub)
        return {
          ok: false,
          reason: 'helper-not-ready',
          sub: ack.sub,
          installed: ack.installed || null,
        };
      return { ok: false, reason: 'cred-send-failed' };
    }
    return { ok: true };
  }

  /**
   * On lock / sign-out: there is no cached credential to drop (mint-fresh-per-use holds none between runs), so
   * this only exists for the call site's symmetry — the caller clears the helper's in-flight slot in the same
   * step. The SESSION host-key pin is deliberately NOT dropped; it holds no secret and lives for the process.
   */
  clear(/* vaultId */): void {
    /* no credential is cached to clear; the helper cred is cleared by the caller */
  }

  /**
   * No credential is cached between runs (single-use is minted fresh per dispatch and used once), so there is
   * nothing to sweep; kept so the tick's call site is unchanged. Returns 0 (the caller clears the helper slot
   * only when this is > 0).
   */
  sweepExpired(): number {
    return 0;
  }

  /** Nothing is ever cached, so nothing is ever re-sent. */
  has(): boolean {
    return false;
  }

  // Resolve the session pin for `host`: pin the first fetch of the process, carry it unchanged thereafter, and
  // fail closed on a fetch that DIFFERS from the pin (a mid-session host-key change — surfaced, never accepted).
  private _resolvePin(host: string | null | undefined, fetched: string | null): PinResult {
    if (host == null) return { ok: false, reason: 'host-key-unavailable' };
    const existing = this._pins.get(host);
    if (existing == null) {
      if (fetched == null) return { ok: false, reason: 'host-key-unavailable' };
      this._pins.set(host, fetched);
      return { ok: true, hostKeys: fetched };
    }
    if (fetched != null && fetched !== existing) return { ok: false, reason: 'host-key-mismatch' };
    return { ok: true, hostKeys: existing };
  }

  // Release the only reference to the plaintext password so it can be collected (a JS string cannot be wiped in
  // place; dropping the reference is the honest best effort).
  private _zeroize(o: { password?: string } | null | undefined): void {
    if (o && typeof o.password === 'string') o.password = '';
  }
}

export { CredCache };
