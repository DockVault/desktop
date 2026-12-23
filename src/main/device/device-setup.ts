/*
 * This computer's sync identity: setting it up, rotating it, resetting it, resuming vault grants, and
 * moving an older install over to it.
 */

import { app, safeStorage, Notification } from 'electron';
import * as serverConfig from '../network/server-config';
import { readState, writeState } from '../core/shell-state';
import { appState } from '../core/app-state';
import * as deviceSecretStore from './device-secret-store';
import * as deviceRegister from './device-register';
import * as deviceGrant from './device-grant';
import * as deviceGrantStore from './device-grant-store';
import * as devicePending from './device-pending-grant';
import type { DeviceSetupIo, EnableVault } from './device-enable';
import { resumePendingGrants, runSetupAgainGrants } from './device-grant-resume';
import { decideMigration } from './device-migrate';
import {
  refreshDeviceSecret,
  isRotationDue,
  identityIsStaleAfter,
  reconcileRotationMarker,
} from './device-refresh';
import { SMOKE } from '../core/shell-constants';
import { showMessageBox } from '../core/dialogs';
import {
  storedConfig,
  resolveAccountToken,
  mainHttpJson,
  isOnlineNow,
  syncConfiguredIds,
  syncConfigList,
} from '../core/main-io';
import {
  tickSync,
  pullVaultPasswordForMint,
  vaultRequiresPassword,
  pullVaultUnlock,
} from '../sync/sync-runner';
import { refreshTray } from '../views/tray';
import { openSyncWizard } from '../views/sync-wizard-window';

// Three-state history of a vault's device grant — the SINGLE source both grant-history readers share, so the
// resume sweep and the tray reminder can never drift into treating an unreadable record differently by
// accident. getGrantMeta throws GRANT_META_UNREADABLE on a transiently-unreadable store (a locked keychain, a
// torn blob), which is DISTINCT from a genuine null (never granted). Collapsing "unreadable" into "never
// granted" is the fail-open we must not have: it would let the resume re-grant — and the server reactivate —
// a grant the owner revoked. So an unreadable read is its OWN answer, and each caller handles it deliberately:
//   'granted'     a record exists → a re-proof (the resume runs the revoked-grant guard);
//   'first-setup' no record → a first setup (nothing to reactivate);
//   'unreadable'  the record could not be read right now → the resume DEFERS (leave the marker, retry), and
//                 the tray shows the neutral first-setup wording — NEVER the "your password changed" line.
type GrantHistory = 'granted' | 'first-setup' | 'unreadable';
export function deviceGrantHistory(dir: string, id: string): GrantHistory {
  try {
    return deviceGrantStore.getGrantMeta(safeStorage, dir, id) ? 'granted' : 'first-setup';
  } catch {
    return 'unreadable';
  } // locked keychain / torn blob — never conflate with "never granted"
}

// A short-lived cache of the computed migration view. refreshTray runs on every hub status change — several
// times a second during a sync — while the door's inputs (support, identity, records, config) change only at a
// handful of events, so recomputing per tick is waste. The view is served from cache within a small window and
// force-recomputed the moment a door-changing event calls invalidateMigrationView (a fresh probe, a migration,
// a reset, a completed resume grant).
export type MigrationView = ReturnType<typeof decideMigration>;
let _migrationView: MigrationView | null = null;
let _migrationViewAt = 0;
let _migrationViewOrigin: string | null = null;
const MIGRATION_VIEW_TTL_MS = 2000;
export function invalidateMigrationView(): void {
  _migrationView = null;
}

// The device identity status for the DOOR, from NON-SECRET reads only: readIdentityMeta decrypts the blob but
// never surfaces the secret (so the secret is not read into the menu-drawing path — the read-at-use rule), and
// the rotating marker flags the recheck state. A blob that will not read is treated as 'absent' for the door: a
// transient-unreadable click is a harmless account-only outcome, and a persistently-unreadable identity rides
// the escape hatch, not this door.
function migrationDeviceStatus(
  dir: string,
  origin: string | null,
): 'rechecking' | 'absent' | 'ok' | 'absent-for-this-server' {
  try {
    if (deviceSecretStore.hasRotatingMarker(dir)) return 'rechecking';
  } catch {
    /* fall through */
  }
  let meta;
  try {
    meta = deviceSecretStore.readIdentityMeta(safeStorage, dir);
  } catch {
    meta = null;
  }
  if (!meta) return 'absent';
  return deviceSecretStore.sameOrigin(meta.serverOrigin, origin) ? 'ok' : 'absent-for-this-server';
}

// The existing-setup migration view: is the "set this computer up to sync on its own" door (or the honest switch
// line, or the too-old note) applicable right now, and which configured vaults would move over. Assembled from
// LOCAL, NON-SECRET reads — the cached support (this origin only), the identity status (no secret decrypted into
// this path), and each configured vault's three-state grant record from ONE readGrantMeta map (never a decrypt
// per vault). Best-effort + throttled: any read failure yields no door, and the result is cached for a short
// window so a busy refresh loop does not recompute it every tick.
export function computeMigration(dir: string): MigrationView {
  const origin = serverConfig.readServerOrigin(dir);
  const now = Date.now();
  if (
    _migrationView &&
    _migrationViewOrigin === origin &&
    now - _migrationViewAt < MIGRATION_VIEW_TTL_MS
  )
    return _migrationView;
  const support =
    appState.deviceMigrateSupport && appState.deviceMigrateSupport.origin === origin
      ? appState.deviceMigrateSupport.reason
      : null;
  const deviceStatus = migrationDeviceStatus(dir, origin);
  // One grant-record read for the whole compute: an unreadable store makes every vault 'unreadable' (excluded
  // from the offer), an own-key is 'granted' (already migrated), anything else 'first-setup' (still to move) —
  // the store's three-state from a single map, never flattened and never a decrypt per vault.
  let recordFor: (id: string) => GrantHistory;
  try {
    const gm = deviceGrantStore.readGrantMeta(safeStorage, dir);
    recordFor = deviceGrantStore.isUnreadable(gm.status)
      ? () => 'unreadable'
      : (id) => (Object.prototype.hasOwnProperty.call(gm.meta, id) ? 'granted' : 'first-setup');
  } catch {
    recordFor = () => 'unreadable';
  }
  let configured: { vaultId: string; vaultName: string; record: GrantHistory }[];
  try {
    configured = storedConfig().map((e) => ({
      vaultId: e.vaultId,
      vaultName: e.vaultName,
      record: recordFor(e.vaultId),
    }));
  } catch {
    configured = [];
  }
  let offeredOrigin: string | null;
  try {
    offeredOrigin = readState().deviceMigrationOfferOrigin || null;
  } catch {
    offeredOrigin = null;
  }
  const view = decideMigration({
    support,
    deviceStatus,
    configured,
    offeredOrigin,
    currentOrigin: origin,
  });
  _migrationView = view;
  _migrationViewAt = now;
  _migrationViewOrigin = origin;
  return view;
}

// The escape hatch itself: a device identity that has read unreadable for too long (the streak crossed the
// threshold), reset on the person's confirmation. forgetDevice takes the id-only path here — the blob is
// unreadable, so there is no origin to read back: an account-scoped, deviceId-only best-effort revoke via the
// sidecar id hint plus the local clear, never a re-register on top of the unreadable blob (the clear leaves an
// ABSENT slot, so the set-up-again that follows registers cleanly). Never touches vault data.
export async function resetDeviceIdentity(): Promise<void> {
  if (appState.syncFlowBusy) return; // don't race a setup/stop flow
  appState.syncFlowBusy = true;
  try {
    const confirmed = await showMessageBox({
      type: 'warning',
      title: 'Reset sync on this computer',
      noLink: true,
      message: 'Reset sync on this computer?',
      detail:
        "DockVault can't read this computer's sync identity, and it hasn't cleared on its own. Resetting removes the identity from this computer so you can set it up again. Your vault files are untouched, and your vaults keep syncing through your sign-in meanwhile. If this computer still appears in your account afterwards, remove it there.",
      buttons: ['Cancel', 'Reset'],
      defaultId: 0,
      cancelId: 0,
    })
      .then((r) => r.response === 1)
      .catch(() => false);
    if (!confirmed) return;
    const dir = app.getPath('userData');
    const accountToken = await resolveAccountToken();
    try {
      await deviceRegister.forgetDevice(
        { serverOrigin: serverConfig.readServerOrigin(dir), accountToken, dir, safeStorage },
        { fetchFn: mainHttpJson },
      );
    } catch {
      /* forgetDevice never throws; the local clear still runs even if the revoke could not */
    }
    try {
      devicePending.clearAllPending(safeStorage, dir);
    } catch {
      /* the pending markers belonged to the identity just removed; a set-up-again re-creates the ones it needs */
    }
    // A reset re-offers migration: the offer flag is keyed by origin and a reset does not change the origin, so
    // clear it (and the cached support) here, else the one-time nudge would never fire again for this server.
    try {
      writeState({ deviceMigrationOfferOrigin: null });
    } catch {
      /* best-effort; the standing door still stands */
    }
    appState.deviceMigrateSupport = null;
    invalidateMigrationView();
    appState.deviceUnreadableStreak = 0; // the identity is gone; the streak starts fresh if a new one later turns unreadable
    appState.deviceIdentityStale = false; // nothing to present any more
    syncIdentityChanged(); // the refusals on record were about the identity just removed
    try {
      if (appState.syncHub) appState.syncHub.setDeviceLive(deviceIdentityLive());
    } catch {
      /* best-effort */
    }
    refreshTray();
    void tickSync();
  } finally {
    appState.syncFlowBusy = false;
  }
}

// The set-up-again DOOR: re-register this computer on a FRESH identity and re-establish its recorded vaults —
// reachable from the device-ended tray lines (revoked / expired / not-recognized) and after the escape-hatch
// reset, all of which promised "set it up again" with nowhere to do it. The old identity is forgotten first
// (idempotent: already absent after a server-end or a reset), so register lands on an absent slot; then each
// recorded vault's OLD grant record is dropped so it counts as a FIRST setup on the new identity (else the
// resume guard would read it as "granted before", find nothing on the new identity, and silently drop it), and
// re-granted — no-password vaults now, password vaults via a pending marker the resume finishes on next open.
// Fail-soft: any incomplete step leaves the vaults syncing on the account session. Never touches vault data.
export async function runDeviceSetupAgain(): Promise<void> {
  if (appState.syncFlowBusy) return;
  appState.syncFlowBusy = true;
  try {
    const dir = app.getPath('userData');
    const origin = serverConfig.readServerOrigin(dir);
    const accountToken = await resolveAccountToken();
    const info = (detail: string) => {
      try {
        return showMessageBox({
          type: 'info',
          title: 'Set up this computer',
          noLink: true,
          message: 'Set up this computer',
          detail,
          buttons: ['OK'],
        });
      } catch {
        return Promise.resolve();
      }
    };
    if (!origin || !accountToken) {
      await info(
        'Open the DockVault window from the tray and sign in to your account, then set this computer up again from the tray.',
      );
      return;
    }
    // The vaults recorded under the OLD identity — the set to re-establish. The record carries no identity, so
    // it survives the forget; read it up front so a set-up-again always knows which vaults to bring back.
    let recorded: EnableVault[];
    try {
      const cur = deviceGrantStore.readGrantMeta(safeStorage, dir);
      const meta = (cur && cur.meta) || {};
      recorded = Object.keys(meta).map((vaultId) => ({
        vaultId,
        vaultName: (meta[vaultId] && meta[vaultId].name) || vaultId,
        hasPassword: !!(meta[vaultId] && meta[vaultId].hasPassword),
      }));
    } catch {
      recorded = [];
    } // an unreadable record: re-register only; the vaults re-establish as they are next used
    const probe = await deviceRegister.checkDeviceSyncSupported(
      { serverOrigin: origin, accountToken },
      mainHttpJson,
    );
    if (probe.reason !== 'ok') {
      await info(
        probe.reason === 'auth'
          ? 'Sign in again, then set this computer up from the tray.'
          : probe.reason === 'too-old'
            ? "This server doesn't support syncing individual computers yet."
            : "Couldn't check right now — try again in a little while.",
      );
      return;
    }
    // The same (a') consent as first setup — taken FIRST, before the one irreversible step (the forget): the
    // permanent name, the can't-rename truth, the under-lock disclosure. A decline costs nothing, leaving any
    // still-present (not-recognised) identity exactly as it was rather than forgetting it for no reason.
    const label = deviceRegister.suggestDeviceLabel(
      Array.isArray(probe.devices)
        ? probe.devices.map((d) => d && d.label).filter((l) => typeof l === 'string')
        : [],
    );
    const consent = await showMessageBox({
      type: 'question',
      title: 'Set up this computer for sync?',
      noLink: true,
      message: 'Set this computer up to sync again?',
      detail: `It will appear in your account as "${label}". You can't rename it later without setting this computer up again. This computer keeps syncing on its own — even while DockVault or the screen is locked.`,
      buttons: ['Not now', 'Set up'],
      defaultId: 0,
      cancelId: 0,
    })
      .then((r) => r.response === 1)
      .catch(() => false);
    if (!consent) return; // the vaults keep syncing on the account session; nothing forgotten
    // Consented: now the irreversible forget (idempotent — already absent after a server-end or a reset) so
    // register lands on an ABSENT slot, never a refusal over a stale blob.
    try {
      await deviceRegister.forgetDevice(
        { serverOrigin: origin, accountToken, dir, safeStorage },
        { fetchFn: mainHttpJson },
      );
    } catch {
      /* forgetDevice never throws */
    }
    const reg = await deviceRegister.registerDevice(
      { serverOrigin: origin, accountToken, label, dir, safeStorage },
      { fetchFn: mainHttpJson },
    );
    if (!reg || !reg.ok) {
      await info(
        "Setting this computer up didn't finish. Your vaults keep syncing through your sign-in — you can try again.",
      );
      return;
    }
    const deviceId = reg.deviceId;
    // Re-establish the recorded vaults on the NEW identity (drop the old record first; no-password now,
    // password pending). The sequencer's order + branch are unit-tested in device-grant-resume.
    await runSetupAgainGrants(
      {
        dropMeta: (vaultId) => {
          try {
            deviceGrantStore.removeGrantMeta(safeStorage, dir, vaultId);
          } catch {
            /* best-effort; the guard is the backstop */
          }
        },
        addPending: (vaultId) => {
          devicePending.addPending(safeStorage, dir, vaultId);
        }, // may throw on an unreadable store → the sequencer records it failed
        grant: async ({ vaultId, vaultName }) => {
          const r = await deviceGrant.grantAndRecord(
            {
              serverOrigin: origin,
              accountToken,
              deviceId,
              vaultId,
              vaultType: 'standard',
              vaultName,
              dir,
              safeStorage,
            },
            { fetchFn: mainHttpJson },
          );
          return r && r.ok
            ? { ok: true }
            : { ok: false, reason: (r && r.reason) || 'grant-failed' };
        },
      },
      recorded,
    );
    appState.deviceUnreadableStreak = 0;
    appState.deviceIdentityStale = false;
    // A brand-new identity with brand-new grants. Without this the tick below is silently swallowed by the OLD
    // identity's refusal window — for up to an hour — while the dialog underneath says it is syncing now.
    syncIdentityChanged();
    try {
      if (appState.syncHub) appState.syncHub.setDeviceLive(deviceIdentityLive());
    } catch {
      /* best-effort */
    }
    refreshTray();
    void tickSync();
    await info(
      'This computer is set up to sync again. Your vaults sync on it now; a password-protected vault finishes the moment you next open it.',
    );
  } finally {
    appState.syncFlowBusy = false;
  }
}

// Whether THIS computer holds a live sync identity of its own for the configured server ('ok' or 'stale', or a
// rotation caught mid-flight and marked stale). The one place both the scheduler's dispatch gate and the lock
// glance ask "is there a device path that keeps syncing under the OS lock?". Fails closed to false — any read
// error, or no configured server, is "no identity" — and reads the non-secret status only, dropping the secret.
export function deviceIdentityLive(): boolean {
  try {
    const dir = app.getPath('userData');
    const origin = serverConfig.readServerOrigin(dir);
    if (!origin) return false;
    // NON-SECRET read (the last per-draw/per-tick one): migrationDeviceStatus derives presence from
    // readIdentityMeta (which decrypts but NEVER surfaces the secret) + the rotating marker, so answering "is
    // there an identity for this server?" no longer materializes the device secret on every tray draw and tick.
    // 'ok' (a live, origin-matched identity — stale-marked or not) or 'rechecking' (a surviving rotation marker)
    // is exactly the old readDeviceSecret status ok||stale; 'absent' / 'absent-for-this-server' are not.
    const s = migrationDeviceStatus(dir, origin);
    return s === 'ok' || s === 'rechecking' || appState.deviceIdentityStale;
  } catch {
    return false;
  }
}

// The device identity's raw read status, for the escape-hatch streak below: 'ok' | 'stale' | 'absent' |
// 'unreadable' | 'absent-for-this-server' | 'no-secure-store'. Reads the non-secret status only and drops the
// secret; fails closed to 'unreadable' (an escalation toward the reset offer, never a false 'ok').
export function deviceIdentityStatus(): string {
  try {
    const dir = app.getPath('userData');
    const origin = serverConfig.readServerOrigin(dir);
    if (!origin) return 'absent';
    const r = deviceSecretStore.readDeviceSecret(safeStorage, dir, origin);
    if (r && r.secret) {
      try {
        deviceSecretStore.zeroizeSecret(r.secret);
      } catch {
        /* best-effort */
      }
      r.secret = null;
    }
    return (r && r.status) || 'absent';
  } catch {
    return 'unreadable';
  }
}

// Escape hatch: consecutive ticks that read the identity UNREADABLE. A persistently locked/torn keychain
// escalates the calm paused glance to a one-time reset offer only after it fails to clear for a while; any
// readable status resets the streak. Per-identity (global), in-memory — a restart re-counts from zero.
export const DEVICE_UNREADABLE_RESET_THRESHOLD = 3; // ~15 min at the 5-min tick, so a transient lock clears first

// This computer's sync identity has CHANGED — it went stale, the server ended it, it was dropped here, or a
// FRESH one was just registered in its place. Every answer the door gave about the old credential is spent
// history: it was about a secret this computer can no longer present, and holding the new one to it would make
// the app's own remedy ("set this computer up again") appear to do nothing for up to an hour. So lift the
// settled holds, open the endpoint gate, and forget the refusal back-off.
//
// Deliberately ONE function rather than the two calls written out at each site: the failure mode here is a new
// identity path that quietly clears NEITHER, which is invisible in review because it looks like no code at all.
// A mere presence resume is NOT this — it gets releaseHolds() alone (see sync-scheduler.js).
export function syncIdentityChanged(): void {
  if (!appState.syncScheduler) return;
  appState.syncScheduler.releaseHolds();
  appState.syncScheduler.clearRefusalBackoff();
}

// One rotation check: rotate this computer's identity when it is old enough. Quiet on every failure other than
// a STALE refusal (the secret held here is already retired): that flips the identity to stale so no run presents
// it again, and the next pass surfaces the honest state. Everything else simply tries again next hour.
export async function tickDeviceRefresh(): Promise<void> {
  if (SMOKE || appState.deviceRefreshBusy || !isOnlineNow()) return;
  const dir = app.getPath('userData');
  const origin = serverConfig.readServerOrigin(dir);
  if (!origin) return;
  // Rotation RECOVERY takes precedence: a ROTATING marker present when no refresh is in flight (this tick is
  // not busy) is a crash-survivor or an ambiguous-failure keep — the held secret MAY be retired, so it is
  // never presented; reconcile it against the account's device list instead of rotating.
  if (deviceSecretStore.hasRotatingMarker(dir)) {
    appState.deviceRefreshBusy = true;
    try {
      await reconcileSurvivedRotation(dir, origin);
    } finally {
      appState.deviceRefreshBusy = false;
    }
    return;
  }
  let read;
  try {
    read = deviceSecretStore.readDeviceSecret(safeStorage, dir, origin);
  } catch {
    return;
  }
  if (read) read.secret = null;
  if (
    !read ||
    read.status !== 'ok' ||
    appState.deviceIdentityStale ||
    !isRotationDue(read, Date.now())
  )
    return;
  appState.deviceRefreshBusy = true;
  try {
    const r = await refreshDeviceSecret(
      { serverOrigin: origin, dir, safeStorage },
      { fetchFn: mainHttpJson },
    );
    // Stale: the server refused the held secret as retired, OR it rotated and this side lost the answer (a store
    // that failed, an answer with no usable secret). Either way the secret held here is retired — stop presenting it.
    if (identityIsStaleAfter(r)) {
      appState.deviceIdentityStale = true;
      deviceSecretStore.markDeviceSecretStale(dir); // durable: survives a restart, so the boot kick never presents the retired secret
      syncIdentityChanged();
      void tickSync(); // let the next pass show the honest state rather than wait for the routine tick
    }
  } catch {
    /* a rotation never throws; belt-and-suspenders */
  } finally {
    appState.deviceRefreshBusy = false;
  }
}

// Reconcile a SURVIVING rotation marker (a crash between /device/refresh and the store, or an ambiguous
// failure that kept the mark) WITHOUT presenting the possibly-retired secret. The account session's device
// list is the source of truth: match this computer's row by its (non-secret) deviceId and compare the
// server's epoch to the blob's. Only an exact match LIFTS the mark; every doubt keeps it and waits.
//   clear   → the rotation never landed; the held secret is still current → clear the mark, resume.
//   stale   → the server rotated and this side lost the new secret → mark stale + clear the rotating mark
//             (so the state becomes unambiguously terminal), route to set-up-again.
//   revoked → the row is gone/inactive → same terminal treatment; set-up-again.
//   keep    → leave the mark; a later tick (or a sign-in) retries. Meanwhile the identity reads "being
//             re-checked" (a calm paused wait), never a set-up-again alarm.
async function reconcileSurvivedRotation(dir: string, origin: string): Promise<void> {
  const accountToken = await resolveAccountToken();
  if (!accountToken) return; // no session → keep the mark + wait (the calm "being re-checked" glance shows)
  const meta = deviceSecretStore.readIdentityMeta(safeStorage, dir);
  if (!meta || !meta.deviceId) return; // cannot name the row → keep + wait
  let probe;
  try {
    probe = await deviceRegister.checkDeviceSyncSupported(
      { serverOrigin: origin, accountToken },
      mainHttpJson,
    );
  } catch {
    return;
  } // could not reach/list → doubt → keep + wait
  if (!probe || probe.reason !== 'ok' || !Array.isArray(probe.devices)) return; // not a clean device list → keep
  const row = probe.devices.find(
    (d) => d && (d.device_id === meta.deviceId || d.id === meta.deviceId),
  );
  const lookup = row
    ? { found: true, isActive: row.is_active !== false, epoch: row.epoch }
    : { found: false };
  const decision = reconcileRotationMarker(lookup, meta.epoch);
  let changed = false;
  if (decision === 'clear') {
    deviceSecretStore.clearDeviceSecretRotating(dir); // the held secret IS current → recover
    appState.deviceIdentityStale = false;
    changed = true;
  } else if (decision === 'stale') {
    deviceSecretStore.markDeviceSecretStale(dir); // the server rotated and this side lost the answer → retired
    deviceSecretStore.clearDeviceSecretRotating(dir); // drop the rotating mark so the state is unambiguously stale (no longer "being re-checked")
    appState.deviceIdentityStale = true;
    syncIdentityChanged();
    changed = true;
  } else if (decision === 'revoked') {
    deviceSecretStore.clearDeviceSecret(dir); // the device row is GONE → wipe the identity so it reads as REMOVED ("set it up again"), not merely "not recognised"
    appState.deviceIdentityStale = false; // nothing to present; the blob is gone
    syncIdentityChanged();
    changed = true;
  } // 'keep' → leave the mark untouched; retry next pass (no state change → no tick, so the sign-in kick can't loop)
  if (changed) {
    try {
      if (appState.syncHub) appState.syncHub.setDeviceLive(deviceIdentityLive());
    } catch {
      /* best-effort */
    }
    void tickSync();
  }
}

// The IO surface for the DEVICE STEP of enabling sync (runDeviceSetup drives the order + the fail-soft
// rules; this only carries each step out). Every server call goes over mainHttpJson — the real Electron net
// the vault-list fetch already uses. Nothing here holds a credential: the device secret lives in the OS
// store, and the vault password is proven ONCE from the renderer's unlock state (pullVaultPasswordForMint),
// the same single-use, never-stored path the mint uses — there is no native password prompt.
export function buildDeviceEnableIo(): DeviceSetupIo {
  const dir = app.getPath('userData');
  const origin = serverConfig.readServerOrigin(dir);
  let deviceId: string | null = null; // set by a successful register, or read from the store for the grant-only path
  let otherOrigin: string | null = null; // captured from the store for the switch-server dialog
  let existingLabels: string[] = []; // captured from the probe so the suggested label does not collide
  return {
    probe: async () => {
      const accountToken = await resolveAccountToken();
      const r = await deviceRegister.checkDeviceSyncSupported(
        { serverOrigin: origin, accountToken },
        mainHttpJson,
      );
      if (Array.isArray(r.devices))
        existingLabels = r.devices.map((d) => d && d.label).filter((l) => typeof l === 'string');
      return { reason: r.reason };
    },
    readStatus: () => {
      try {
        const read = deviceSecretStore.readDeviceSecret(safeStorage, dir, origin);
        const status = (read && read.status) || 'absent';
        if (read && read.status === 'ok' && typeof read.deviceId === 'string')
          deviceId = read.deviceId; // grant-only path id
        if (read && read.status === 'absent-for-this-server')
          otherOrigin = read.otherOrigin || null;
        if (read && read.secret) {
          try {
            deviceSecretStore.zeroizeSecret(read.secret);
          } catch {
            /* best-effort */
          }
          read.secret = null;
        }
        return status;
      } catch {
        return 'unreadable';
      } // never register on top of a blob we could not read
    },
    confirmSwitchServer: async () => {
      const other = otherOrigin || 'another server';
      const res = await showMessageBox({
        type: 'warning',
        title: 'Switch this computer to this server?',
        noLink: true,
        message: 'This computer is already set up to sync with another server',
        // The truth of the absent-for-this-server forget: this session CANNOT revoke on the other server
        // (it can't speak for it), so it clears the local identity and registers here — the other server
        // keeps listing this computer until its owner removes it there. Never promise a removal we can't do.
        detail: `This computer will stop using its identity for ${other} and get a new one here. ${other} will still list this computer until its owner removes it there.`,
        buttons: ['Cancel', 'Switch to this server'],
        defaultId: 0,
        cancelId: 0,
      });
      return res.response === 1;
    },
    forget: async () => {
      const accountToken = await resolveAccountToken();
      try {
        await deviceRegister.forgetDevice(
          { serverOrigin: origin, accountToken, dir, safeStorage },
          { fetchFn: mainHttpJson },
        );
      } catch {
        /* forgetDevice never throws; belt-and-suspenders */
      }
      // Stated HERE rather than left to the caller: the identity is gone the moment this returns, whether or not
      // the registration that usually follows goes on to succeed. A switch whose register then fails would
      // otherwise keep the old server's refusals holding vaults it can no longer say anything about.
      syncIdentityChanged();
      try {
        if (appState.syncHub) appState.syncHub.setDeviceLive(deviceIdentityLive());
      } catch {
        /* the identity is now absent → refresh the glance */
      }
    },
    promptLabel: async () => {
      // (a'): no main-process text input, so auto-assign a non-identifying label (never the hostname) and
      // SHOW the permanent name in the buttons-only consent, alongside the permanence and the lock
      // disclosure — one dialog that carries the register consent and both truths.
      const label = deviceRegister.suggestDeviceLabel(existingLabels);
      const res = await showMessageBox({
        type: 'question',
        title: 'Set up this computer for sync?',
        noLink: true,
        message: 'Set up this computer for sync?',
        detail: `It will appear in your account as "${label}". You can't rename it later without setting this computer up again. This computer keeps syncing on its own — even while DockVault or the screen is locked.`,
        // Default to the SAFE button: the dialog exists so the permanent name and the under-lock behaviour
        // are READ before they are accepted; an Enter-key default on "Set up" would skip that reading.
        buttons: ['Not now', 'Set up'],
        defaultId: 0,
        cancelId: 0,
      });
      return res.response === 1 ? label : null;
    },
    register: async (label) => {
      const accountToken = await resolveAccountToken();
      // registerDevice runs the fail-safe order itself (pre-check store → POST → store → orphan-clean the
      // server row on ANY post-POST failure), so there is no second revoke path to add here.
      const r = await deviceRegister.registerDevice(
        { serverOrigin: origin, accountToken, label, dir, safeStorage },
        { fetchFn: mainHttpJson },
      );
      if (r && r.ok) {
        deviceId = r.deviceId ?? null;
        syncIdentityChanged();
        try {
          if (appState.syncHub) appState.syncHub.setDeviceLive(deviceIdentityLive());
        } catch {
          /* now present → refresh */
        }
      }
      return r;
    },
    grantVault: async ({ vaultId, vaultName, hasPassword }) => {
      const accountToken = await resolveAccountToken();
      if (!deviceId) {
        // defensive: the grant-only path if readStatus did not capture the id
        try {
          const read = deviceSecretStore.readDeviceSecret(safeStorage, dir, origin);
          if (read) {
            if (typeof read.deviceId === 'string') deviceId = read.deviceId;
            if (read.secret) {
              try {
                deviceSecretStore.zeroizeSecret(read.secret);
              } catch {
                /* best-effort */
              }
              read.secret = null;
            }
          }
        } catch {
          /* fall through */
        }
      }
      if (!deviceId) return { granted: false, reason: 'no-identity' };
      // If the server already lists this vault's grant ACTIVE, the grant STANDS — an earlier local record write
      // may have failed (grantAndRecord is best-effort: a full/locked store leaves recorded:false while the
      // server grant is real). Re-write the record and SKIP the redundant POST: no password is needed, and the
      // recovered record is what makes a later revoke terminal instead of resting on a best-effort write. We do
      // NOT hard-block the 'revoked'/absent answer — checkActiveDeviceGrant returns 'revoked' for a NEVER-granted
      // vault too, so blocking would refuse every genuine first setup; the remaining "revoked + lost record +
      // explicit re-grant" is a bounded, same-principal, explicit-click residual (the server-side distinction is
      // the GA fix). 'inconclusive' → proceed, exactly as a first setup would.
      let active: string;
      try {
        active = await checkActiveDeviceGrant(vaultId);
      } catch {
        active = 'inconclusive';
      }
      if (active === 'active') {
        let recorded: boolean;
        try {
          deviceGrantStore.setGrantMeta(safeStorage, dir, vaultId, {
            name: typeof vaultName === 'string' ? vaultName : '',
            vaultType: 'standard',
            hasPassword: !!hasPassword,
          });
          recorded = true;
        } catch {
          recorded = false;
        }
        return recorded ? { granted: true } : { granted: true, recordFailed: true };
      }
      let vaultPassword: string | null | undefined;
      if (hasPassword) {
        // The one place the vault password is proven for the device grant: pulled from the renderer's unlock
        // state (vault open + <15min fresh), pulled for this grant only. Not open → a calm deferred, never a password box.
        vaultPassword = await pullVaultPasswordForMint(vaultId);
        if (!vaultPassword) return { granted: false, deferred: true };
      }
      const r = await deviceGrant.grantAndRecord(
        {
          serverOrigin: origin,
          accountToken,
          deviceId,
          vaultId,
          vaultType: 'standard',
          vaultName,
          vaultPassword,
          dir,
          safeStorage,
        },
        { fetchFn: mainHttpJson },
      );
      if (!(r && r.ok)) return { granted: false, reason: (r && r.reason) || 'grant-failed' };
      // The grant is created (server-authoritative). recorded:false means the local record write failed — the
      // grant STANDS, but surface it honestly (never a silent clean success) so the person can clear the cause
      // and the vault is not left silently looking un-set-up.
      return r.recorded ? { granted: true } : { granted: true, recordFailed: true };
    },
  };
}

// One acknowledgement that a vault finished setting up on this computer — name only, shown once (the marker is
// cleared on success, so a later pass never re-announces it), the way the first-sync toast is.
function ackDeviceSetupComplete(vaultName: string): void {
  try {
    if (!Notification || !Notification.isSupported || !Notification.isSupported()) return;
    new Notification({
      title: 'DockVault',
      body: `${vaultName || 'This vault'} is now set up to sync on this computer.`,
    }).show();
  } catch {
    /* best-effort */
  }
}

// The server's authoritative answer for the re-proof guard: does THIS device still hold an ACTIVE grant for
// the vault? Reads the device secret with the same never-present-a-retired-secret guard the mint uses, asks
// the device-Bearer grant list, and drops the secret. 'active' | 'revoked' | 'inconclusive' — a stale or
// unreadable identity, or any failed / unusable answer, is inconclusive, so the sweep DEFERS rather than
// reactivating a grant on doubt. GET /device/grants returns only active grants, so a clean list that omits
// the vault is a definitive revoke.
async function checkActiveDeviceGrant(
  vaultId: string,
): Promise<'active' | 'revoked' | 'inconclusive'> {
  if (appState.deviceIdentityStale) return 'inconclusive'; // a retired secret must never be presented (a replay)
  const dir = app.getPath('userData');
  const origin = serverConfig.readServerOrigin(dir);
  if (!origin) return 'inconclusive';
  let id;
  try {
    id = deviceSecretStore.readDeviceSecret(safeStorage, dir, origin);
  } catch {
    return 'inconclusive';
  }
  if (!id || id.status !== 'ok') {
    if (id && id.secret) {
      try {
        deviceSecretStore.zeroizeSecret(id.secret);
      } catch {
        /* best-effort */
      }
      id.secret = null;
    }
    return 'inconclusive';
  }
  let res;
  try {
    res = await deviceGrant.listMyGrants(
      { serverOrigin: origin, deviceSecret: id.secret, dir, safeStorage },
      { fetchFn: mainHttpJson },
    );
  } catch {
    res = null;
  } finally {
    try {
      deviceSecretStore.zeroizeSecret(id.secret);
    } catch {
      /* best-effort */
    }
    id.secret = null;
  }
  if (!res || !res.ok || !Array.isArray(res.grants)) return 'inconclusive'; // a failed / unusable answer → defer, never proceed on doubt
  return res.grants.some((g) => g && g.vaultId === vaultId) ? 'active' : 'revoked'; // clean list: present = active, absent = revoked
}

// Per-vault, in-memory: the unlock instant that last got a wrong-password re-proof, so the sweep never re-proves
// again with the SAME unlock (each stale attempt burns the vault's shared web-open limiter). A newer unlock
// re-arms it; a success clears it; a restart clears it (a restart is itself a fresh unlock).
const deviceGrantFailedUnlock = new Map<string, number>();

// Complete any deferred device grants whose vault is now open + fresh. Called from every sync pass (so an
// unlock is picked up within one tick), single-flighted, and a cheap no-op unless a device identity, an
// account session, and at least one pending marker are all present. The sequencer's keep/clear/ack rules are
// unit-tested in device-grant-resume; here is only the IO it drives.
let deviceGrantResumeBusy = false;
export async function maybeResumeDeviceGrants(): Promise<void> {
  if (deviceGrantResumeBusy) return;
  const dir = app.getPath('userData');
  if (!deviceIdentityLive()) return; // no device identity here → nothing to complete
  let hasPending: boolean;
  try {
    hasPending = devicePending.listPending(safeStorage, dir).length > 0;
  } catch {
    hasPending = false;
  }
  if (!hasPending) return; // fast path: nothing waiting
  const origin = serverConfig.readServerOrigin(dir);
  if (!origin) return;
  const accountToken = await resolveAccountToken();
  if (!accountToken) return; // grant-create needs the account session
  let deviceId: string | null = null;
  try {
    const read = deviceSecretStore.readDeviceSecret(safeStorage, dir, origin);
    if (read) {
      if (typeof read.deviceId === 'string') deviceId = read.deviceId;
      if (read.secret) {
        try {
          deviceSecretStore.zeroizeSecret(read.secret);
        } catch {
          /* best-effort */
        }
        read.secret = null;
      }
    }
  } catch {
    /* fall through: no id → skip */
  }
  if (!deviceId) return;
  deviceGrantResumeBusy = true;
  const pulledStamp = new Map<string, number>(); // vaultId → the unlock stamp used this pass, to attribute a wrong-password to it
  try {
    const out = await resumePendingGrants({
      listPending: () => devicePending.listPending(safeStorage, dir),
      isConfigured: (id) => syncConfiguredIds().includes(id),
      // Granted before → a re-proof: run the active-grant guard so a revoked grant is never reactivated. A
      // never-granted vault (a first setup) skips the guard (it reactivates nothing). An UNREADABLE record is
      // passed through as 'unreadable' — NOT collapsed to first-setup — so the sweep DEFERS on it rather than
      // silently re-granting a vault whose grant the owner may have revoked (unreadable must fail CLOSED).
      wasGranted: (id) => {
        const h = deviceGrantHistory(dir, id);
        return h === 'unreadable' ? 'unreadable' : h === 'granted';
      },
      checkActiveGrant: (id) => checkActiveDeviceGrant(id),
      vaultRequiresPassword: (id) => vaultRequiresPassword(id),
      pullPassword: async (id) => {
        const u = await pullVaultUnlock(id); // unlock-state, fresh, single-use — same as the mint
        if (!u) return null;
        if (deviceGrantFailedUnlock.get(id) === u.stamp) return null; // this exact unlock already failed → wait for a newer one (limiter gate)
        pulledStamp.set(id, u.stamp);
        return u.password;
      },
      grant: async ({ vaultId, vaultPassword }) => {
        const entry = syncConfigList().find((e) => e.vaultId === vaultId);
        const r = await deviceGrant.grantAndRecord(
          {
            serverOrigin: origin,
            accountToken,
            deviceId,
            vaultId,
            vaultType: 'standard',
            vaultName: entry ? entry.vaultName : '',
            vaultPassword,
            dir,
            safeStorage,
          },
          { fetchFn: mainHttpJson },
        );
        if (r && r.ok) {
          deviceGrantFailedUnlock.delete(vaultId);
          return { ok: true };
        }
        // A wrong password: remember this unlock so the next pass does not re-prove with it (one limiter burn, not one per tick).
        if (r && r.reason === 'wrong-password') {
          const st = pulledStamp.get(vaultId);
          if (st !== undefined) deviceGrantFailedUnlock.set(vaultId, st);
        }
        return { ok: false, reason: (r && r.reason) || 'grant-failed' };
      },
      clearPending: (id) => {
        devicePending.clearPending(safeStorage, dir, id);
      },
      ackComplete: (id) => {
        const entry = syncConfigList().find((e) => e.vaultId === id);
        ackDeviceSetupComplete(entry ? entry.vaultName : '');
      },
    });
    if (out.granted.length) {
      // A re-proof that landed IS the answer these vaults were waiting on, so stop making them wait: the app
      // tells people that entering the vault password lets it try at once, and this is what makes that true.
      if (appState.syncScheduler) appState.syncScheduler.clearVaultPasswordRefusals(out.granted);
      invalidateMigrationView();
      try {
        if (appState.syncHub) appState.syncHub.setDeviceLive(deviceIdentityLive());
      } catch {
        /* best-effort */
      }
      refreshTray();
    } // a resumed grant wrote a record → the door drops that vault; reflect it, the next mint uses the device path
  } finally {
    deviceGrantResumeBusy = false;
  }
}

// The one-time existing-setup migration nudge — the maybeOfferSyncSetup shape, for a desktop already syncing on
// the account path. Probes the server's device-sync support, caches it (so the standing tray door can be derived
// without a per-refresh network call), and — only when the offer actually applies AND it has not been shown for
// THIS server origin — fires ONE notification whose click opens the setup. Fail-quiet on every uncertain edge:
// not signed in, or a transport error, shows nothing and marks nothing, so a person is never nudged (or told
// their server is old) because they were merely offline; the flag is keyed by origin, so a server switch (or a
// hatch reset, which clears it) offers again, but a decline never re-nudges on the same server.
export async function maybeOfferDeviceMigration(): Promise<void> {
  if (!appState.syncHub || SMOKE) return;
  const dir = app.getPath('userData');
  const origin = serverConfig.readServerOrigin(dir);
  const token = await resolveAccountToken(); // live token, not the boot snapshot
  if (!origin || !token) return; // not signed in yet — fail-quiet, retry on a later unlock
  let probe;
  try {
    probe = await deviceRegister.checkDeviceSyncSupported(
      { serverOrigin: origin, accountToken: token },
      mainHttpJson,
    );
  } catch {
    return;
  } // transport — cache nothing wrong, retry later
  appState.deviceMigrateSupport = { origin, reason: probe.reason }; // known now: the door derives from this
  invalidateMigrationView(); // the support input just changed → recompute rather than serve the cached view
  refreshTray(); // reflect the door/switch/too-old line the fresh support enables
  const m = computeMigration(dir);
  if (!m.notify) return; // door doesn't apply, or already offered for this origin, or support unknown/too-old
  if (!Notification || !Notification.isSupported || !Notification.isSupported()) return; // can't notify; the door still stands
  try {
    const n = new Notification({
      title: 'DockVault',
      body: 'This computer can now sync on its own, even while the screen is locked — set it up any time from the tray menu.',
    });
    n.on('click', () => {
      void openSyncWizard();
    });
    n.show();
    writeState({ deviceMigrationOfferOrigin: origin }); // shown once for this origin: a decline won't re-nudge; a server switch will
  } catch {
    /* best-effort; the standing door still carries the offer */
  }
}
