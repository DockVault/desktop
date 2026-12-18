/*
 * Running sync: the scheduler and its timers, the vault passwords a sync needs, manual syncs, and the
 * enable-sync steps that touch the operating system.
 */

import { app, safeStorage, Notification } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import * as serverConfig from '../network/server-config';
import * as tokenStore from '../utils/token-store';
import * as vaultSpace from '../utils/vault-space';
import type { VaultSpace } from '../utils/vault-space';
import { readState, writeState } from '../core/shell-state';
import { appState } from '../core/app-state';
import * as syncVaults from './sync-vaults';
import type { StandardVault } from './sync-vaults';
import * as syncConfig from './sync-config';
import type { SyncConfigEntry } from './sync-config';
import * as folderMarker from '../folder/folder-marker';
import * as syncConfigStore from './sync-config-store';
import * as enableCopy from './enable-copy';
import type { EnableFlowIo } from './sync-enable';
import { mintSftpAccess } from '../network/sftp-cred';
import { CredCache } from '../security/cred-cache';
import type { AccessBundle } from '../security/cred-cache';
import * as deviceSecretStore from '../device/device-secret-store';
import * as deviceRegister from '../device/device-register';
import * as deviceGrant from '../device/device-grant';
import * as deviceGrantStore from '../device/device-grant-store';
import * as devicePending from '../device/device-pending-grant';
import { markerActionForRunReason } from '../device/device-grant-resume';
import { WatchGate } from '../folder/watch-gate';
import { createFolderWatch } from '../folder/folder-watch';
import { probeSftp } from '../network/sftp-probe';
import type { SftpProbeResult } from '../network/sftp-probe';
import { mintDeviceSftpAccess } from '../device/device-mint';
import * as sftpEndpoint from '../network/sftp-endpoint';
import { MintPathSelector, identityEndedBy } from './mint-path';
import { RunStateSnapshot } from '../utils/run-state-snapshot';
import { SyncScheduler } from './sync-scheduler';
import * as schedulerIo from '../ipc/scheduler-io';
import type { PressVerdict } from './manual-sync-copy';
import { ensureFolderSecure, recoverOwnerOnly, classifyForeignAces } from '../folder/folder-secure';
import { runIcacls, folderSecureIo } from '../folder/folder-permissions';
import type { SftpCredBundle } from '../../daemon/protocol';
import { SMOKE } from '../core/shell-constants';
import { showMessageBox, showOpenDialog } from '../core/dialogs';
import {
  isOnlineNow,
  syncConfiguredIds,
  syncConfigList,
  storedConfig,
  mainHttpJson,
  resolveAccountToken,
} from '../core/main-io';
import { forgetFolderSearches, resolveFolderFor, markFolderFor } from '../folder/synced-folder';
import {
  deviceIdentityLive,
  deviceIdentityStatus,
  tickDeviceRefresh,
  maybeOfferDeviceMigration,
  maybeResumeDeviceGrants,
} from '../device/device-setup';
import { confirmMakePrivateDialog } from '../views/tray';
import { notifyManualComplete } from '../views/notifications';
import { openSyncWizard } from '../views/sync-wizard-window';

// The scheduled rotation of this computer's sync identity (device-refresh.js): an hourly check that rotates once
// the stored identity is old enough. Single-flight, online-only, never per mint.
const DEVICE_REFRESH_TICK_MS = 60 * 60 * 1000;
let deviceRefreshTimer: NodeJS.Timeout | null = null;
let runStateSnapshot: RunStateSnapshot | null = null; // main-side cache of per-vault run-state, refreshed from the daemon
let syncTickTimer: NodeJS.Timeout | null = null; // the routine sync cadence timer
const SYNC_TICK_MS = 5 * 60 * 1000; // a locked/offline/no-session/uncertain/no-config tick is a cheap gated skip
export const BOOT_SYNC_KICK_MS = 2000; // a first gated pass shortly after boot when already unlocked (no lock->unlock transition fires)
export let lastSomeExcluded = false; // whether the last vault listing had non-eligible vaults (a bare flag for the picker note)
// vaultId -> whether the server marks it password-protected, learned from the server-authoritative vault
// listing on every fetch. The mint path consults it to refuse minting a protected vault with no held
// password; an id never seen (or absent from a listing) is treated as protected (fail-safe true).
const standardVaultHasPassword = new Map<string, boolean>();
function rememberVaultPasswordFlags(vaults: StandardVault[] | null | undefined): void {
  try {
    for (const v of Array.isArray(vaults) ? vaults : [])
      if (v && typeof v.vaultId === 'string')
        standardVaultHasPassword.set(v.vaultId, v.hasPassword !== false);
  } catch {
    /* best effort */
  }
}
export function vaultRequiresPassword(vaultId: string): boolean {
  // Fail-safe: only an id the server has EXPLICITLY marked unprotected skips the password requirement.
  return standardVaultHasPassword.get(vaultId) !== false;
}

// The Standard-vault ACCESS password is NOT a zero-knowledge secret — the reused web UI already holds it
// in the clear and sends it to the server as the X-Vault-Password header to unlock a password-protected
// vault. To sync such a vault, that same password must reach the SFTP-credential mint. It is pulled from
// the renderer ONCE, at mint time, in a single eval, and bound to the exact vault whose run is in flight:
//   - bound:      the renderer returns the password ONLY when its currently-open vault IS `vaultId`; a
//                 password entered for a different vault is never handed over.
//   - typed:      main accepts only a non-empty string within a sane length bound; anything else -> null.
//   - fresh:      main independently enforces the 15-minute freshness from the renderer's timestamp, so a
//                 stale password (the UI's own expiry not yet swept) is refused here too.
//   - single-use: pulled fresh for THIS mint and never stashed in main; the caller zeroizes after use.
//   - lifecycle:  nothing is retained, so a lock/sign-out purge has nothing to clear here.
// Returns the password string, or null when none is validly available (the caller then refuses to mint
// and surfaces 'needs-unlock' WITHOUT calling the server — so no attempt is spent on the shared limiter).
const VAULT_PW_MAX_LEN = 1024; // a generous upper bound; longer -> reject as malformed
const VAULT_PW_WINDOW_MS = 15 * 60 * 1000; // main-enforced freshness, matching the renderer's own window
// WHEN a vault was last unlocked, and nothing else — no password crosses this boundary. Used to notice that
// someone has done the very thing the app asked them to do, since there is no event for it: the renderer just
// holds an unlock, and main pulls the proof only when it is about to spend it. Asking for the instant instead
// keeps a secret out of a question that is only about a clock.
const UNLOCK_STAMP_TIMEOUT_MS = 1500; // how long the page gets to answer "when was this unlocked"
async function pullVaultUnlockStamp(vaultId: string): Promise<number> {
  const win = appState.mainWindow;
  if (!win || win.isDestroyed() || typeof vaultId !== 'string' || !vaultId) return 0;
  try {
    // Bounded, because this now runs AHEAD of the sync pass: a page that is busy or wedged must not be able
    // to hold up the scheduler behind it. A read that does not answer in time is simply "no unlock seen".
    const ts: unknown = await Promise.race([
      win.webContents.executeJavaScript(
        `(() => { try {` +
          ` if (typeof state === 'undefined' || !state) return 0;` +
          ` const want = ${JSON.stringify(vaultId)};` +
          ` if (!state.currentVaultId || String(state.currentVaultId) !== String(want)) return 0;` +
          ` if (typeof state.vaultPassword !== 'string' || state.vaultPassword.length === 0) return 0;` +
          ` return typeof state.vaultPasswordTimestamp === 'number' ? state.vaultPasswordTimestamp : 0;` +
          ` } catch (e) { return 0; } })()`,
        true,
      ),
      new Promise((resolve) => {
        const t = setTimeout(() => resolve(0), UNLOCK_STAMP_TIMEOUT_MS);
        if (t.unref) t.unref();
      }),
    ]);
    return typeof ts === 'number' && Number.isFinite(ts) ? ts : 0;
  } catch {
    return 0;
  } // a failed read is simply "no unlock seen", never a reason to stop waiting
}

// A vault waiting on its password stops waiting once that password has been given. The app tells people so in
// as many words, and until this there was no path from doing it to the wait ending: a person did exactly what
// the status asked and watched nothing happen for up to an hour.
async function clearWaitsAnsweredByAnUnlock(): Promise<void> {
  if (
    !appState.syncScheduler ||
    typeof appState.syncScheduler.vaultsAwaitingPassword !== 'function'
  )
    return;
  let waiting: ReturnType<SyncScheduler['vaultsAwaitingPassword']>;
  try {
    waiting = appState.syncScheduler.vaultsAwaitingPassword();
  } catch {
    return;
  }
  for (const { vaultId, since } of waiting) {
    const stamp = await pullVaultUnlockStamp(vaultId);
    // Strictly newer than the refusal: the unlock that was already in hand when the door refused is the one
    // that was refused, and re-offering it would just spend another credential on the same answer.
    if (stamp > since) appState.syncScheduler.clearVaultPasswordRefusals([vaultId]);
  }
}

export async function pullVaultUnlock(
  vaultId: string,
): Promise<{ password: string; stamp: number } | null> {
  const win = appState.mainWindow;
  if (!win || win.isDestroyed() || typeof vaultId !== 'string' || !vaultId) return null;
  let pulled: { password?: unknown; ts?: unknown } | null;
  try {
    // Bind in the eval: the raw fields are read only when the open vault matches; the password is
    // never returned for a different or no open vault. `state` is app.js's top-level classic-script binding.
    pulled = await win.webContents.executeJavaScript(
      `(() => { try {` +
        ` if (typeof state === 'undefined' || !state) return null;` +
        ` const want = ${JSON.stringify(vaultId)};` +
        ` if (!state.currentVaultId || String(state.currentVaultId) !== String(want)) return null;` +
        ` const pw = state.vaultPassword;` +
        ` if (typeof pw !== 'string' || pw.length === 0) return null;` +
        ` return { password: pw, ts: state.vaultPasswordTimestamp };` +
        ` } catch (e) { return null; } })()`,
      true,
    );
  } catch {
    return null;
  } // a failed eval is a missing password, never a proceed-without-one
  if (!pulled || typeof pulled.password !== 'string') return null;
  const pw = pulled.password;
  if (pw.length === 0 || pw.length > VAULT_PW_MAX_LEN) {
    pulled.password = '';
    return null;
  } // typed: reject empty/oversize
  const ts = typeof pulled.ts === 'number' ? pulled.ts : 0; // fresh: the renderer timestamp
  if (!ts || Date.now() - ts > VAULT_PW_WINDOW_MS) {
    pulled.password = '';
    return null;
  }
  pulled.password = ''; // drop our reference to the wrapper's copy; the returned string is the only live one
  return { password: pw, stamp: ts }; // stamp = the unlock instant, so the re-proof gate retries only on a NEWER unlock
}

// The vault password for a device mint: the string form of the unlock above, or null. The device-grant resume
// reads the {password, stamp} form (pullVaultUnlock) directly, so it can refuse to re-prove with an unlock that
// already failed and wait for a fresh one.
export async function pullVaultPasswordForMint(vaultId: string): Promise<string | null> {
  const u = await pullVaultUnlock(vaultId);
  return u ? u.password : null;
}

// Vaults whose CURRENT run was started by a deliberate "Sync now" press — so its completion earns one quiet
// confirmation. Routine ticks stay silent; a manual press is the exception, because the person who clicked
// it is waiting for a definite answer ("is it safe to close the lid?"). Cleared when that run's terminal
// event fires (or when the press joins an in-flight run, which then carries the confirmation on completion).
const pendingManualSync = new Set<string>();

// A per-vault "Sync now" from the tray: only ENQUEUE a manual run. The scheduler coalesces (a run already
// in flight for this vault is not doubled) and serialises across vaults (another vault mid-run queues this
// one), and every dispatch gate stays fail-closed. So this asks for a run and lets the honest status
// surface show waiting/syncing in turn — it never asserts that a sync "started".
export function syncVaultNow(vaultId: string): PressVerdict {
  if (!appState.syncScheduler) return { accepted: false, reason: 'refused' };
  // Flip the glance to the current online state at the moment of the press, so a "Sync now" while offline
  // reads "waiting to reconnect" INSTANTLY rather than green-until-the-next-tick; the dispatch still gates
  // offline (no real run), and the completion answer says "can't reach the server".
  if (appState.syncHub) appState.syncHub.setOnline(isOnlineNow());
  // The scheduler answers the REQUEST at once: a press inside the "Sync now" cooldown, or one against a door
  // that is refusing and has had this window's attempt, is turned away without a run (nothing minted) — the
  // caller shows that answer where the person pressed. Only an accepted press earns the completion toast;
  // a turned-away press owes no second answer.
  const verdict = appState.syncScheduler.requestSync(vaultId, { manual: true });
  if (verdict && verdict.accepted) pendingManualSync.add(vaultId);
  return verdict;
}

// One sync pass: refresh the run-state view from the helper, drop any expired credentials (clearing the
// helper's now-stale slot too), then let the scheduler decide each configured vault. A manual pass
// ("Sync now") asks for each enabled vault ahead of the routine queue; a routine pass ticks them all. The
// run-state view is refreshed for EVERY configured vault (a disabled one still needs an honest status),
// but only enabled vaults are dispatched — matching the routine tick. Every dispatch is still gated
// (locked / offline / signed-out / uncertain → a calm skip), so this is safe to run on a timer regardless
// of state — and a no-config tick is simply a no-op.

export async function tickSync({ manual = false }: { manual?: boolean } = {}): Promise<void> {
  if (!appState.syncScheduler || !runStateSnapshot) return;
  // Feed the online signal to the STATUS hub, not only the scheduler's dispatch gate, from the one source —
  // so the tray glance and the run gate can never disagree. Without this the glance stays a false green
  // "Up to date" while the machine is offline and edits accrue; the model already renders offline as a calm
  // paused "waiting to reconnect".
  if (appState.syncHub) {
    appState.syncHub.setOnline(isOnlineNow());
    appState.syncHub.setDeviceLive(deviceIdentityLive());
  } // keep the lock glance's device-identity signal at most one tick behind the gate (same reader)
  // Escape hatch: advance the unreadable streak ONLY while unlocked — a keyring that locks with the screen
  // reads unreadable on every locked tick, and those lock-induced reads must not count toward the reset offer.
  // Any readable status, or a locked tick, resets it; the unlock transition also resets it.
  const appLocked = !!(
    appState.lockState &&
    typeof appState.lockState.snapshot === 'function' &&
    appState.lockState.snapshot().appLocked
  );
  appState.deviceUnreadableStreak = deviceRegister.nextUnreadableStreak(
    appState.deviceUnreadableStreak,
    { status: deviceIdentityStatus(), appLocked },
  );
  // A surviving rotation marker only resolves on a device-refresh pass; kick one here (when none is in flight)
  // so a sign-in — which fires this tick — reconciles the calm "being re-checked" wait within one pass rather
  // than up to an hour later on the routine device-refresh tick.
  try {
    if (deviceSecretStore.hasRotatingMarker(app.getPath('userData')) && !appState.deviceRefreshBusy)
      void tickDeviceRefresh();
  } catch {
    /* best-effort */
  }
  // Retry the migration offer's support probe when it is not yet known for the current server (a boot probe that
  // failed offline, or a freshly-switched server): fill the door within one routine tick rather than only on a
  // lock->unlock cycle. Fail-quiet + idempotent; the one-time notification stays governed by the origin flag.
  try {
    const o = serverConfig.readServerOrigin(app.getPath('userData'));
    if (o && (!appState.deviceMigrateSupport || appState.deviceMigrateSupport.origin !== o))
      void maybeOfferDeviceMigration();
  } catch {
    /* best-effort */
  }
  await clearWaitsAnsweredByAnUnlock(); // before dispatch, so a vault whose password has been given goes this pass
  await runStateSnapshot.refresh(syncConfiguredIds()); // a failed refresh keeps it not-fresh → the scheduler skips
  // A deliberate pass (a folder just found again) also looks afresh for a moved folder. It is deliberate but it is
  // NOT a person pressing each vault's button, so it is marked press:false: it neither starts nor is held by the
  // "Sync now" cooldown (which belongs to the button), while the refusal back-off still bounds it like anything
  // else. A vault it cannot run right now is simply picked up by the next routine tick — the folder is already
  // saved — so these verdicts need no surface of their own.
  if (manual) {
    forgetFolderSearches();
    for (const e of syncConfigList())
      if (e && e.enabled)
        appState.syncScheduler.requestSync(e.vaultId, { manual: true, press: false });
  } else appState.syncScheduler.tickAll();
  // Complete any device grant that deferred at setup, now that this pass may find the vault open (the pass is
  // more frequent than the password-freshness window, so an open vault is never missed). Fire-and-forget and
  // single-flighted, so it never blocks or stacks on the tick.
  void maybeResumeDeviceGrants();
}

// The first upload of a vault is confirmed here. A deliberate Repair always asks (keep-both, nothing
// deleted; default Not now). An initial upload of an already-consented config proceeds silently; a config
// written before the two-way consent was recorded re-asks it now, never assuming it. Copy is provisional.
async function confirmFirstUpload(
  { vaultId, kind }: { vaultId: string; kind: string },
  entry: SyncConfigEntry | null,
): Promise<boolean> {
  if (kind === 'repair') {
    const res = await showMessageBox({
      type: 'question',
      title: 'Repair sync',
      noLink: true,
      message: 'Repair sync for this vault?',
      detail:
        'Nothing is deleted. Where the same file differs in both places, both copies are kept.',
      buttons: ['Repair', 'Not now'],
      defaultId: 1,
      cancelId: 1,
    });
    return res.response === 0;
  }
  if (entry && entry.consented) return true; // already agreed at set-up — do not re-ask
  const name = (entry && entry.vaultName) || vaultId;
  const folder = (entry && entry.localFolder) || '';
  // A config written before the two-way consent was recorded re-asks here — with the SAME non-empty warning
  // the setup flow gives: if the folder already holds files, say they will be uploaded, before the first byte.
  let nonEmpty: boolean;
  try {
    nonEmpty = !!folder && fs.readdirSync(folder).length > 0;
  } catch {
    nonEmpty = false;
  }
  const res = await showMessageBox({
    type: 'question',
    title: 'Start syncing',
    noLink: true,
    message: `Start syncing ${name}?`,
    detail: enableCopy.consentMessage(name, folder, { nonEmpty }),
    buttons: ['Start syncing', 'Not now'],
    defaultId: 1,
    cancelId: 1,
  });
  return res.response === 0;
}

// Stand up the background sync scheduler once the hub + daemon exist. It wires the already-built,
// already-tested pieces (the credential cache, the run-state snapshot, the injected-IO scheduler) to the
// REAL Electron signals — lock state, the account session, OS connectivity — and folds each run event
// into the honest status hub. Dormant until a tick drives it (the cadence lands with the tray wiring).
export function startSyncScheduler(): void {
  if (SMOKE || !appState.syncHub || !appState.daemon) return;
  const daemon = appState.daemon; // the same object for the whole run: a restart replaces only its child process
  const dir = app.getPath('userData');
  const home = app.getPath('home');
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  const resolveReal = (p: string) => {
    const real = fs.realpathSync.native || fs.realpathSync;
    try {
      return real(p);
    } catch {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    }
  };
  const configuredIds = () => {
    try {
      return storedConfig().map((e) => e.vaultId);
    } catch {
      return [];
    }
  };
  const entryFor = (vaultId: string) => {
    try {
      return storedConfig().find((e) => e.vaultId === vaultId) || null;
    } catch {
      return null;
    }
  };
  const entryByFolder = (folder: string) => {
    try {
      return storedConfig().find((e) => e.localFolder === folder) || null;
    } catch {
      return null;
    }
  };

  const snapshot = new RunStateSnapshot({ fetch: (ids) => daemon.runStates(ids) });
  runStateSnapshot = snapshot;

  // Which credential path a run takes — this computer's registered identity (the device path) or the account
  // session (the account path, kept for set-ups not yet moved over) — decided ONCE per run from the device
  // identity, the server's fresh grant list and the local grant record, then latched for that run so every
  // credential minted during it (the dispatch mint and each per-step mint) takes the same path. The device
  // secret is read from the OS store at the moment it is needed and never kept on any of these closures.
  const withDeviceSecret = async <T>(
    fn: (origin: string | null, secret: string | Buffer | null) => Promise<T>,
  ): Promise<T> => {
    if (appState.deviceIdentityStale) {
      throw Object.assign(new Error('device identity is stale'), { reason: 'device-secret-stale' });
    } // never present a retired secret
    const origin = serverConfig.readServerOrigin(dir);
    const id = deviceSecretStore.readDeviceSecret(safeStorage, dir, origin);
    if (id.status === 'stale') {
      throw Object.assign(new Error('device identity is stale'), { reason: 'device-secret-stale' });
    } // the durable mark, after a restart
    // The identity was 'ok' when this run began; anything else now is a LOCAL change (a forget raced the run,
    // the keyring locked), never a server refusal — the next pass simply decides afresh.
    if (id.status !== 'ok') {
      throw Object.assign(new Error('device identity unavailable'), {
        reason: id.status === 'unreadable' ? 'device-secret-unreadable' : 'device-identity-missing',
      });
    }
    try {
      return await fn(origin, id.secret);
    } finally {
      id.secret = null;
    }
  };
  const mintPath = new MintPathSelector({
    readSecret: () => {
      const r = deviceSecretStore.readDeviceSecret(
        safeStorage,
        dir,
        serverConfig.readServerOrigin(dir),
      );
      r.secret = null;
      if (r.status === 'absent') appState.deviceIdentityStale = false; // the identity is gone (forgotten; a new one may register) — a merely unreadable one keeps the flag
      if (appState.deviceIdentityStale && r.status === 'ok') return { status: 'stale' }; // an in-memory retired mark over a live blob
      // A raw 'stale' from a surviving ROTATING marker (not the durable retired flag) is being re-checked, not
      // terminal: report it distinctly so the selector shows the calm wait rather than a set-up-again.
      if (
        r.status === 'stale' &&
        !appState.deviceIdentityStale &&
        deviceSecretStore.hasRotatingMarker(dir)
      )
        return { status: 'rechecking' };
      return { status: r.status };
    },
    listGrants: () =>
      withDeviceSecret((origin, secret) =>
        deviceGrant.listMyGrants(
          { serverOrigin: origin, deviceSecret: secret, dir, safeStorage },
          { fetchFn: mainHttpJson },
        ),
      ),
    readGrantRecord: () => deviceGrantStore.readGrantMeta(safeStorage, dir),
    // A grant whose details were never recorded here (or could not be read): fill them in from the account's
    // own vault listing when a session is live, and record them best-effort for next time. The listing holds
    // only Standard vaults, so a vault found there is Standard by construction; one not found stays pending.
    backfill: async (vaultId) => {
      const origin = serverConfig.readServerOrigin(dir);
      const token = await resolveAccountToken();
      if (!origin || !token) return null;
      const res = await syncVaults.fetchStandardVaults(
        { serverOrigin: origin, sessionToken: token },
        mainHttpJson,
      );
      rememberVaultPasswordFlags(res && res.vaults);
      const v = ((res && res.vaults) || []).find((x) => x && x.vaultId === vaultId);
      if (!v) return null;
      const meta = {
        name: v.vaultName,
        vaultType: 'standard',
        hasPassword: v.hasPassword !== false,
      };
      try {
        deviceGrantStore.setGrantMeta(safeStorage, dir, vaultId, meta);
      } catch {
        /* the record is a convenience; the grant list is the authority */
      }
      return meta;
    },
  });

  // The SFTP address the person entered and verified at setup replaces whatever host and port the server
  // advertises with a credential: a deployment that publishes SFTP on another host port than the one the
  // vault binds inside its container advertises the inside number, and would otherwise send every sync to
  // the wrong place. A set-up saved before the address was asked for has none, and keeps the advertised values.
  // When the two disagree, that fact is worth one line in the log (hosts and ports only — never the
  // credential): it is the trace a person troubleshooting "the server thinks SFTP is elsewhere" needs.
  let notedAdvertised: string | null = null;
  const atVerifiedEndpoint = (bundle: AccessBundle): AccessBundle => {
    const r = sftpEndpoint.applySftpEndpoint(bundle, serverConfig.readSftpEndpoint(dir));
    const key = `${r.advertised.host}:${r.advertised.port}`;
    if (r.overridden && notedAdvertised !== key) {
      notedAdvertised = key;
      try {
        console.warn(
          `[dockvault] sync connects to the SFTP address verified at setup (${r.bundle.host}:${r.bundle.port}); the server advertises ${key}`,
        );
      } catch {
        /* ignore */
      }
    }
    return r.bundle;
  };
  const credCache = new CredCache({
    mint: async (vaultId) => atVerifiedEndpoint(await mintAtAdvertisedEndpoint(vaultId)),
    // Bind the send to the child epoch sampled at mint time: a restart mid-mint refuses delivery to the
    // replacement child (a credential minted for a child that is gone is never handed to its successor).
    // Every mint fills in the address, and the cache adds the pinned host key.
    send: (bundle, epoch) => daemon.sendSftpCred(bundle as SftpCredBundle, 12000, epoch),
    epoch: () => daemon.currentEpoch(),
  });
  appState.credCache = credCache;
  async function mintAtAdvertisedEndpoint(vaultId: string): Promise<AccessBundle> {
    const via = mintPath.current(vaultId);
    // The device path: this computer's own identity mints against its grant. No account session, no vault
    // password. The response carries the host key to pin and the real SFTP host/port. A failure here is the
    // device's own typed refusal and is NEVER retried on the account path within the run.
    if (via === 'device')
      return withDeviceSecret((origin, secret) =>
        mintDeviceSftpAccess({ serverOrigin: origin, deviceSecret: secret, vaultId }, mainHttpJson),
      );
    // No path was chosen for this vault's run: a wiring fault (a mint with no eligibility step before it),
    // surfaced as an internal error rather than silently taking either path.
    if (via !== 'account') {
      throw Object.assign(new Error('no credential path chosen for this run'), {
        reason: 'internal-error',
      });
    }
    // The account path (set-ups not yet moved over to device sync).
    const origin = serverConfig.readServerOrigin(dir);
    const token = await resolveAccountToken();
    if (!origin || !token) {
      throw Object.assign(new Error('not signed in'), { status: 401 });
    } // -> 'no-session' -> sign in
    // A password-protected vault must never be minted without its held password: the server treats a
    // missing password like a wrong one — 400 plus a burnt attempt on the limiter it SHARES with the web
    // UI's vault-open. So pull the access password (bound to THIS vault, fresh) and refuse BEFORE any
    // server call when it isn't available, surfacing the non-retrying 'needs-unlock' rather than minting.
    let vaultPassword: string | null | undefined;
    if (vaultRequiresPassword(vaultId)) {
      vaultPassword = await pullVaultPasswordForMint(vaultId);
      if (!vaultPassword) {
        throw Object.assign(new Error('vault password not available'), { reason: 'needs-unlock' });
      }
    }
    return mintSftpAccess(
      { serverOrigin: origin, sessionToken: token, vaultId, vaultPassword },
      mainHttpJson,
    );
  }
  const sink = new schedulerIo.StatusSink(appState.syncHub);
  const io = schedulerIo.makeSchedulerIo({
    listConfigured: () => {
      try {
        return storedConfig().filter((e) => e.enabled !== false);
      } catch {
        return [];
      }
    },
    snapshot,
    fetchStandard: async () => {
      const origin = serverConfig.readServerOrigin(dir);
      const token = await resolveAccountToken();
      if (!origin || !token) {
        throw Object.assign(new Error('not signed in'), { reason: 'no-session' });
      }
      const res = await syncVaults.fetchStandardVaults(
        { serverOrigin: origin, sessionToken: token },
        mainHttpJson,
      );
      rememberVaultPasswordFlags(res && res.vaults); // keep the per-vault protection flags current for the mint gate
      return res;
    },
    remotePathForVault: syncConfig.remotePathForVault,
    secureFolder: async (folder) => {
      const r = await ensureFolderSecure(folder, folderSecureIo());
      if (r && r.ok) return r;
      // A folder made private at setup can be RE-SHARED later. A surviving explicit foreign grant or a deny
      // is recoverable by re-presenting the same make-private consent, so it reads as 'folder-problem'
      // (re-consent); anything else is a folder that cannot be secured at all -> 'folder-insecure' (re-pick).
      const reShared = r && (r.reason === 'acl-non-owner' || r.reason === 'acl-deny-present');
      return { ok: false, reason: reShared ? 'folder-problem' : 'folder-insecure' };
    },
    classify: (folder) => {
      const owner = entryByFolder(folder);
      const ctx = {
        home,
        userData: dir,
        refuseRoots: syncConfig.platformRefuseRoots(process.platform, process.env),
        existingFolders: storedConfig()
          .filter((e) => !owner || e.vaultId !== owner.vaultId)
          .map((e) => e.localFolder),
        caseInsensitive,
      };
      try {
        return syncConfig.classifyLocalTarget(resolveReal(folder), ctx);
      } catch {
        return { ok: false, reason: 'folder-rejected' };
      }
    },
    // The folder by its identity, before every run (folder-identity.js): a moved or renamed folder is followed
    // (and the config re-pointed), a folder that cannot be found pauses the vault with the relocate-or-stop offer.
    resolveFolder: (cfg) => resolveFolderFor(cfg),
    credCache,
    daemon,
    confirmFirstUpload: (o) => confirmFirstUpload(o, entryFor(o.vaultId)),
    isAccountUsable: () => !!(appState.lockState && appState.lockState.isAccountUsable()),
    vaultHasPassword: (vaultId) => vaultRequiresPassword(vaultId), // route a persistent auth-failed here to needs-unlock
    hasAccount: () => {
      try {
        return !!(
          serverConfig.readServerOrigin(dir) &&
          ((appState.sessionBundle && appState.sessionBundle.authToken) ||
            (tokenStore.loadSession(safeStorage, dir) || {}).authToken)
        );
      } catch {
        return false;
      }
    },
    // This computer's own sync identity for the configured server: 'ok' dispatches on the device path; 'stale' counts
    // too, so a run reaches the eligibility step and is refused there with the honest device reason rather than a
    // misleading "sign in". Anything else is no identity (absent, another server's, unreadable, no secure store).
    hasDeviceIdentity: deviceIdentityLive,
    isOnline: isOnlineNow, // the one online source — shared with the status hub's glance (tickSync setOnline)
    onEvent: (vaultId, ev) => {
      // Tell the watcher when a run is in flight, so a sync's own writes are not read as a person's change.
      // Without this the first successful sync starts a loop that never ends.
      try {
        if (appState.folderWatch && ev && ev.phase)
          appState.folderWatch.noteEvent(vaultId, ev.phase);
      } catch {
        /* never break a run */
      }
      // Stamp the run with the credential path it took, so the glance can say which kind of sync ran; and
      // once the run has ended in any way, forget the run's latched path so the next run decides afresh.
      if (ev && ev.phase === 'running') ev = { ...ev, via: mintPath.current(vaultId) };
      // A run COMPLETED (a clean run, a resync, or a kept-both run — not an abort or a missing-listing outcome):
      // the engine has carried any listings over, so a move's old path is forgotten, and the server-side path this
      // run used is remembered for the next run's carry-over should it take the other credential path.
      if (
        ev &&
        ev.phase === 'done' &&
        ev.outcome &&
        ev.outcome.ran === true &&
        ['ok', 'resync-ok', 'conflict-keep-both'].includes(ev.outcome.result ?? '')
      ) {
        try {
          const cur = storedConfig().find((e) => e.vaultId === vaultId);
          const usedRemote =
            typeof ev.remotePath === 'string' && ev.remotePath ? ev.remotePath : null;
          if (cur && (cur.movedFrom || (usedRemote && cur.lastRemotePath !== usedRemote))) {
            const rest = { ...cur };
            delete rest.movedFrom;
            if (usedRemote) rest.lastRemotePath = usedRemote;
            syncConfigStore.saveConfig(
              safeStorage,
              dir,
              syncConfig.upsertEntry(storedConfig(), syncConfig.makeConfigEntry(rest)),
            );
          }
        } catch {
          /* best-effort; the carry-over is idempotent and runs again next time */
        }
      }
      // The server has ended this computer's identity (removed by the owner, or expired): the local secret can
      // never be presented again, so it is wiped now — the state database is left alone, and the recorded grant
      // details stay for the next set-up. The refusal itself is still recorded and held below.
      // Deliberately NOT syncIdentityChanged() even though the identity has ended: this runs inside the
      // scheduler's own event sink, and the hold that carries this very reason was set as the event was
      // emitted — lifting it here would erase it and re-dispatch the vault on every tick from now on. The
      // refusal is recorded and held below; the person's next action (setting this computer up again) is what
      // clears it, and that path does call it.
      if (
        ev &&
        (ev.phase === 'refused' || ev.phase === 'paused' || ev.phase === 'skipped') &&
        identityEndedBy(ev.reason)
      ) {
        try {
          deviceSecretStore.clearDeviceSecret(dir);
        } catch {
          /* best effort; the next read re-decides */
        }
        appState.deviceIdentityStale = false;
        if (appState.syncHub) appState.syncHub.setDeviceLive(false); // the identity is gone -> the lock overlay must not keep a device vault's stale green
      }
      // The pending-grant marker follows the run's reason: a re-proof (the vault password changed) FEEDS it so
      // the resume finishes it on the next open; a revoked/withdrawn grant or an ended identity CLEARS it so the
      // resume never reactivates a grant the owner withdrew. Best-effort — the sweep's own listMyGrants
      // active-check is the second layer, and a first grant reactivates nothing.
      const markerAct = ev && markerActionForRunReason(ev.reason);
      if (markerAct) {
        try {
          if (markerAct === 'add') devicePending.addPending(safeStorage, dir, vaultId);
          else if (markerAct === 'clear') devicePending.clearPending(safeStorage, dir, vaultId);
          else if (markerAct === 'clear-all') devicePending.clearAllPending(safeStorage, dir);
        } catch {
          /* an unreadable pending store: the sweep's guard still prevents a wrong grant */
        }
      }
      const terminal = !!(
        ev &&
        ['done', 'error', 'blocked', 'paused', 'skipped', 'refused', 'noop'].includes(ev.phase)
      );
      // A deliberate "Sync now" press earns one completion answer. 'running'/'noop' are not terminal — the
      // press is still in progress or has joined an in-flight run, so keep waiting; any terminal outcome
      // resolves it. Mark it BEFORE sink.apply so the hub's must-act notification (fired synchronously inside
      // sink.apply) drops its redundant toast for the same event; the manual toast below is the one answer.
      // The auth-failed retry-once backstop emits an interim { phase:'paused', reason:'retrying' } and re-runs;
      // that interim is NOT the press's final answer — the retry's own outcome is. Exclude it here so the press
      // waits for the real result instead of being answered by the transient.
      const manualTerminal =
        ev &&
        pendingManualSync.has(vaultId) &&
        ['done', 'error', 'blocked', 'paused', 'skipped', 'refused'].includes(ev.phase) &&
        !(ev.phase === 'paused' && ev.reason === 'retrying');
      if (manualTerminal) appState.manualHookPending = vaultId;
      try {
        sink.apply(vaultId, ev);
        // Keep the run-state snapshot in step with the daemon's store after every terminal event, so a
        // Repair pressed right after a run never acts on a stale latch (a cheap local read).
        if (ev && ['done', 'error', 'blocked', 'noop'].includes(ev.phase))
          void snapshot.refresh(configuredIds());
        if (manualTerminal) {
          pendingManualSync.delete(vaultId);
          notifyManualComplete(vaultId, ev);
        }
      } finally {
        appState.manualHookPending = null; // the guarantee window is only this callback
        if (terminal) mintPath.end(vaultId);
      }
    },
  });
  // The run-time eligibility step decides the credential path first. On the device path the vault must be
  // among this computer's active grants with a recorded Standard tier, and the remote path is the vault's
  // rename-proof id form; on the account path the existing fresh vault-list re-assert runs as before.
  io.credentialPath = (vaultId) => mintPath.current(vaultId); // which path this vault's run took, for the auth-failure routing
  // The endpoint gate's credential-free probe (see sync-scheduler.js): after a connect failure the scheduler asks
  // this INSTEAD of minting. It connects to the SFTP address the runs use — the one verified at set-up when there
  // is one, else the address of the last mint — performs a from-scratch SSH key exchange (no credential is sent;
  // the server signs, the probe verifies) and compares the presented host key with the session's pin. Typed
  // answers only: unreachable, not an SSH server this app can talk to, a changed identity, or ok. No address to
  // probe (a set-up from before the address was asked for, and no mint yet) => ok, and the scheduler's back-off
  // alone bounds the minting.
  io.probeEndpoint = async () => {
    const saved = serverConfig.readSftpEndpoint(dir);
    const at =
      saved && saved.host && Number.isInteger(saved.port)
        ? { host: saved.host, port: saved.port }
        : appState.credCache
          ? appState.credCache.lastEndpoint()
          : null;
    if (!at) return { ok: true };
    let r: Partial<SftpProbeResult>;
    try {
      r = await probeSftp(at);
    } catch {
      r = { kind: 'unreachable' };
    }
    if (!r || r.kind === 'unreachable') return { ok: false, reason: 'sync-server-unreachable' };
    if (r.kind !== 'ok') return { ok: false, reason: 'sync-server-unverified' }; // not-ssh / ssh-unsupported
    const pinned = appState.credCache ? appState.credCache.pinnedHostKeys(at.host) : null;
    if (pinned && typeof r.hostKey === 'string' && !pinAccepts(pinned, r.hostKey))
      return { ok: false, reason: 'host-key-mismatch' };
    return { ok: true };
  };
  // Asked ONCE, after a run whose file the server took and then did not keep: does the vault's own record say
  // the allowance is spent? A close in this protocol cannot report a failure, so a refused upload is a silence,
  // and the numbers are the only honest way to name the cause. Metadata only (the vault's limit and how much of
  // it is stored, nothing else), over the ACCOUNT session — under the lock, or signed out, there is no answer to
  // be had and the outcome keeps its weaker, true name rather than a guess.
  const VAULT_SPACE_TIMEOUT_MS = 5000;
  io.vaultSpace = async (vaultId) => {
    const unknown: VaultSpace = {
      known: false,
      limitBytes: null,
      usedBytes: null,
      freeBytes: null,
    };
    // Gated on the ACCOUNT tier, like every other account-session call: under the lock (or signed out) this
    // computer syncs on its own device identity precisely so it needs no account session, and reaching for
    // one here would both fail and read the session out of a renderer the lock has paused. No answer is a
    // perfectly good answer — the outcome simply keeps its weaker, true name.
    if (!(appState.lockState && appState.lockState.isAccountUsable())) return unknown;
    const token = await resolveAccountToken();
    // Bounded, because this runs inside the dispatch's critical section: the queue is held while it waits, and
    // a server that is slow to answer must not make a vault read "syncing" for the length of an HTTP timeout.
    // Giving up early costs only the specific wording, never correctness.
    const answer = vaultSpace.fetchVaultSpace(
      { serverOrigin: serverConfig.readServerOrigin(dir), sessionToken: token, vaultId },
      mainHttpJson,
    );
    return Promise.race([
      answer,
      new Promise<VaultSpace>((resolve) => {
        const t = setTimeout(() => resolve(unknown), VAULT_SPACE_TIMEOUT_MS);
        if (t.unref) t.unref();
      }),
    ]);
  };
  const accountEligible = io.verifyEligible;
  io.verifyEligible = async (vaultId) => {
    const d = await mintPath.begin(vaultId);
    if (!d.ok) return d;
    if (d.via === 'device')
      return { ok: true, via: 'device', remotePath: d.remotePath, vaultName: d.vaultName };
    // Carry the latched path on the account result too, so the dispatch gate's under-lock re-check can tell a
    // device run (which keeps syncing under the account-tier lock) from an account run (which pauses).
    const acc = await accountEligible(vaultId);
    return acc && acc.ok ? { ...acc, via: 'account' } : acc;
  };
  appState.syncScheduler = new SyncScheduler(io);

  // NEAR-LIVE SYNC. A watcher per synced folder so an edit propagates in seconds rather than waiting out the
  // poll. The poll is untouched and remains the backstop: everything here is an accelerator, and every way it
  // can fail degrades to "the poll gets it in a few minutes".
  //
  // It asks with the ROUTINE request, exactly as the poll does. Not the deliberate-press path: that one reads
  // and starts the "Sync now" cooldown, which exists to bound how often a PERSON can spend a credential, and a
  // machine borrowing it would spend that allowance on their behalf. Everything the scheduler already refuses
  // - settled holds, the per-vault back-off behind a refusing door, the endpoint gate - therefore applies to
  // watching unchanged.
  try {
    const gate = new WatchGate();
    appState.folderWatch = createFolderWatch({
      fs,
      gate,
      onDue: (vaultId) => {
        if (appState.syncScheduler) appState.syncScheduler.requestSync(vaultId, { manual: false });
      },
      onLog: (line) => {
        try {
          console.warn(line);
        } catch {
          /* a log must never break a sync */
        }
      },
      // Handed the configuration to re-read rather than hooked at each of the eight places it is written.
      // A hook is something a future edit forgets, and the symptom of forgetting is a folder that is
      // silently unwatched - which degrades to the poll, and so never announces itself as broken.
      readConfig: () => storedConfig(),
    });
    appState.folderWatch.reconcile(storedConfig());
    appState.folderWatch.start();
  } catch {
    appState.folderWatch = null; /* watching is optional; the poll is not */
  }
  // Authorise the helper's per-step credential requests (a resync mints one fresh single-use credential per
  // rclone process). Main holds the say: it mints ONLY for the vault whose run is in flight right now, and only
  // while the app is active for account-tier sync (not lock-paused) with a live account. The gate is the
  // account tier (isAccountUsable), NEVER the ZK unlocked state — Standard sync does not use the ZK key. The
  // helper's requested vaultId is CHECKED against the scheduler's in-flight vault, never trusted as an input;
  // the fresh credential is delivered on the existing sftp-cred path, and this returns only { ok, reason }.
  daemon.setCredProvider(async (vault) => {
    // The device path needs no account session; the account path does; a run that chose no path mints nothing.
    const refuse = schedulerIo.perStepGate({
      inFlight: !!(appState.syncScheduler && appState.syncScheduler.current() === vault),
      locked: !(appState.lockState && appState.lockState.isAccountUsable()),
      via: mintPath.current(vault),
      accountLive: io.hasAccount(),
    });
    if (refuse) return { ok: false, reason: refuse };
    return credCache.ensureSent(vault);
  });
  // The routine cadence. Unref'd so it never keeps the process alive; each tick is a cheap gated skip when
  // there is nothing to do. A first pass is kicked shortly after boot (once the window/session settle).
  if (syncTickTimer) clearInterval(syncTickTimer);
  syncTickTimer = setInterval(() => {
    void tickSync();
  }, SYNC_TICK_MS);
  if (syncTickTimer.unref) syncTickTimer.unref();
  // The identity rotation: its own cadence beside the sync tick (never coupled to a mint), with a first look
  // shortly after boot once the network has settled.
  if (deviceRefreshTimer) clearInterval(deviceRefreshTimer);
  deviceRefreshTimer = setInterval(() => {
    void tickDeviceRefresh();
  }, DEVICE_REFRESH_TICK_MS);
  if (deviceRefreshTimer.unref) deviceRefreshTimer.unref();
  const firstLook = setTimeout(() => {
    void tickDeviceRefresh();
  }, BOOT_SYNC_KICK_MS + 15000);
  if (firstLook.unref) firstLook.unref();
}

// ---------------------------------------------------------------------------------------------
// Enable-sync (set up a vault to sync to a local folder). The renderer only asks to begin; the
// vault pick, the native folder pick, the consent, and the write all happen here in the main process.
// The input/output surface the enable flow drives — every step that touches the OS lives here.
export function buildEnableIo() {
  const dir = app.getPath('userData');
  const home = app.getPath('home');
  // Windows and default macOS volumes are case-insensitive; fold case in containment checks so a
  // differently-cased path cannot slip past the overlap / system-root refusals.
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  return {
    listVaults: async () => {
      const origin = serverConfig.readServerOrigin(dir);
      const token = await resolveAccountToken();
      // Distinguish "not signed in" from a later network error so the copy can be specific.
      if (!origin || !token) {
        throw Object.assign(new Error('not signed in'), { reason: 'no-session' });
      }
      const { vaults, someExcluded } = await syncVaults.fetchStandardVaults(
        { serverOrigin: origin, sessionToken: token },
        mainHttpJson,
      );
      lastSomeExcluded = !!someExcluded; // a bare flag for the picker note; excluded vaults never leave main
      rememberVaultPasswordFlags(vaults); // the picker fetch also refreshes the protection flags for the mint gate
      return vaults;
    },
    pickVault: async (vaults) => {
      const note = lastSomeExcluded
        ? '\n\nSome of your vaults are not shown here — only standard vaults can be synced to a folder.'
        : '';
      const buttons = [...vaults.map((v) => v.vaultName), 'Cancel'];
      const res = await showMessageBox({
        type: 'question',
        title: 'Set up sync',
        noLink: true,
        message: 'Which vault do you want to sync to this computer?',
        detail: 'Its files will be kept in a folder you choose.' + note,
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
      });
      return res.response >= 0 && res.response < vaults.length
        ? (vaults[res.response] ?? null)
        : null;
    },
    pickFolder: async () => {
      const res = await showOpenDialog({
        title: 'Choose a folder to sync into',
        properties: ['openDirectory', 'createDirectory'],
      });
      return res.canceled || !res.filePaths || !res.filePaths[0] ? null : res.filePaths[0];
    },
    // Canonicalize casing on win32 via realpathSync.native so the containment checks see the real case.
    resolveReal: (p) => {
      const real = fs.realpathSync.native || fs.realpathSync;
      try {
        return real(p);
      } catch {
        try {
          return fs.realpathSync(p);
        } catch {
          return path.resolve(p);
        }
      }
    },
    classifyCtx: (excludeVaultId) => ({
      home,
      userData: dir,
      refuseRoots: syncConfig.platformRefuseRoots(process.platform, process.env),
      // Exclude the vault being (re)configured, so re-picking its OWN folder is not a false overlap.
      existingFolders: storedConfig()
        .filter((e) => e.vaultId !== excludeVaultId)
        .map((e) => e.localFolder),
      caseInsensitive,
    }),
    confirmCloud: async (folder) => {
      const service = enableCopy.cloudServiceName(folder);
      const res = await showMessageBox({
        type: 'warning',
        title: 'Cloud storage folder',
        noLink: true,
        message: `This folder is inside ${service}`,
        detail: enableCopy.cloudWarnMessage(service),
        buttons: ['Choose another folder', 'Use it anyway'],
        defaultId: 0,
        cancelId: 0,
      });
      return res.response === 1;
    },
    // Report who, other than the owner, currently has access to the picked folder (win32). A read of the
    // ACL, classified into deliberate shares vs denies; anything else (POSIX, an unreadable ACL) reports
    // nothing shared, so the gate is skipped and the owner-only enforcement stays at run time.
    inspectFolderSharing: async (folder) => {
      if (process.platform !== 'win32') return { shares: [], denies: [] };
      const read = await runIcacls([String(folder)]);
      if (!read || read.code !== 0) return { shares: [], denies: [] };
      return classifyForeignAces(read.stdout, folderSecureIo().user, folder);
    },
    // The folder-privacy consent gate, shown only when the folder is shared. Its explicit "make it
    // private" is the sole trigger to strip access; declining picks another folder or cancels, stripping
    // nothing. The same dialog is re-presented on run-time drift (recoverSharedFolder).
    confirmMakePrivate: ({ folder }) => confirmMakePrivateDialog(folder),
    // Make the folder owner-only AFTER the person consented above. Never reached without that consent.
    makePrivate: (folder) => recoverOwnerOnly(folder, folderSecureIo()),
    isNonEmptyDir: (p) => {
      try {
        return fs.readdirSync(p).length > 0;
      } catch {
        return false;
      }
    },
    confirmConsent: async ({ vaultId, vaultName, folder, nonEmpty }) => {
      let detail = enableCopy.consentMessage(vaultName, folder, { nonEmpty });
      // Re-targeting an already-configured vault: say what happens to the old folder, never silently orphan it.
      const prior = storedConfig().find((e) => e.vaultId === vaultId);
      if (prior && prior.localFolder && prior.localFolder !== folder) {
        detail += ` The previous folder (${prior.localFolder}) will no longer sync; the files already there are left as they are.`;
      }
      // Windows does not enforce owner-only folder permissions, so a folder outside the user profile can
      // be readable by other local accounts. State that honestly at the consent for such a target.
      if (process.platform === 'win32' && !syncConfig.isWithin(folder, home, caseInsensitive)) {
        detail +=
          ' On Windows, a folder outside your user profile can be read by other accounts on this PC — a folder inside your profile keeps these copies private.';
      }
      const res = await showMessageBox({
        type: 'question',
        title: 'Sync this vault?',
        noLink: true,
        message: `Sync ${vaultName} to this computer?`,
        detail,
        // Cancel is the Enter-default: a plaintext-on-disk + upload decision must not be confirmed by a stray Enter.
        buttons: ['Cancel', 'Sync this vault'],
        defaultId: 0,
        cancelId: 0,
      });
      return res.response === 1;
    },
    ensureFolder: (p) => {
      // The folder receives decrypted, readable copies, so create it owner-only. mode/chmod are
      // enforced on POSIX; on Windows they are effectively no-ops (the folder inherits its ACL), which
      // is why the consent copy states the win32 asymmetry above.
      fs.mkdirSync(p, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(p, 0o700);
      } catch {
        /* honoured where the platform supports it */
      }
    },
    // Give the folder its identity: the hidden marker in its root (folder-marker.js). A marker already there
    // for this same vault is kept, so a folder set up again keeps the identity it had; anything else (none, or
    // a leftover from another sync) is replaced with a fresh id. Returns the sync id the config records.
    //
    // The REPLACEMENT case is no longer silent — see readMarker/confirmReuse below, which run first and give
    // the person the chance to pick a different folder before another vault's marker is taken over.
    markFolder: (folder, vaultId) => markFolderFor(folder, vaultId),
    // What the folder has already been used for, read before anything is written to it.
    readMarker: (folder) => {
      try {
        return folderMarker.readMarker(folder);
      } catch {
        return { kind: 'absent' };
      }
    },
    // Where this vault's sync was last pointed, if anywhere: it decides whether a re-link RESUMES from the
    // existing bisync listings (same path) or starts a fresh baseline (a different one).
    knownFolderFor: (vaultId) => {
      try {
        const e = storedConfig().find(
          (x) => String(x.vaultId).toLowerCase() === String(vaultId).toLowerCase(),
        );
        return (e && e.localFolder) || null;
      } catch {
        return null;
      }
    },
    // The other vault's NAME, so the warning can say whose folder this is rather than quoting an id at a
    // person. A vault that is no longer in the config has no name here, and the copy falls back to
    // "another vault" rather than inventing one.
    vaultNameFor: (vaultId) => {
      try {
        const e = storedConfig().find(
          (x) => String(x.vaultId).toLowerCase() === String(vaultId).toLowerCase(),
        );
        return (e && e.vaultName) || null;
      } catch {
        return null;
      }
    },
    confirmReuse: async ({ title, detail, reuse }) => {
      // Taking over another vault's marker is the one case that costs something, so its default button is
      // the safe one — the same rule the folder-privacy gate follows.
      const takeover = reuse && reuse.takesOverMarker;
      const buttons = takeover
        ? ['Choose a different folder', 'Use this folder anyway']
        : ['Continue', 'Choose a different folder'];
      const r = await showMessageBox({
        type: takeover ? 'warning' : 'info',
        title,
        message: title,
        detail,
        buttons,
        noLink: true,
        defaultId: takeover ? 0 : 0,
        cancelId: takeover ? 0 : 1,
      });
      const chose = buttons[r.response];
      if (chose === 'Choose a different folder') return 'choose-different';
      return true;
    },
    onRefuse: async (reason) => {
      await showMessageBox({
        type: 'warning',
        title: "That folder can't be used",
        noLink: true,
        message: "That folder can't be used for sync",
        detail: enableCopy.refuseMessage(reason),
        buttons: ['OK'],
      });
    },
    save: (entry) => {
      const list = syncConfig.upsertEntry(storedConfig(), entry);
      syncConfigStore.saveConfig(safeStorage, dir, list); // throws CONFIG_UNREADABLE rather than clobber an unreadable file
    },
  } satisfies EnableFlowIo;
}

// Whether a presented host key line ("<type> <base64>") is one of the pinned lines (comma-joined OpenSSH public
// key lines, each possibly carrying a trailing comment). Compared on type + key material only.
function pinAccepts(pinned: string, presented: string): boolean {
  const norm = (line: string) => String(line).trim().split(/\s+/).slice(0, 2).join(' ');
  const want = norm(presented);
  return String(pinned)
    .split(',')
    .some((k) => norm(k) === want);
}

// A one-time, non-blocking nudge that sync exists — shown once, on the first unlock, and ONLY when
// the account actually has at least one vault that can be synced this way. A user with nothing
// eligible is never teased about a capability they cannot use. Fail-quiet: if eligibility cannot be
// determined (not signed in yet, or the list cannot be fetched) nothing is shown and nothing is
// marked, so a later unlock can try again — the always-present tray entry covers discovery meanwhile.
export async function maybeOfferSyncSetup(): Promise<void> {
  if (!appState.syncHub || SMOKE) return;
  if (readState().syncOfferShown) return;
  if (!Notification || !Notification.isSupported || !Notification.isSupported()) return;
  let eligible: number;
  try {
    const dir = app.getPath('userData');
    const origin = serverConfig.readServerOrigin(dir);
    const token = await resolveAccountToken(); // live token, not the stale boot snapshot
    if (!origin || !token) return; // not signed in yet — fail-quiet, retry on a later unlock
    const { vaults } = await syncVaults.fetchStandardVaults(
      { serverOrigin: origin, sessionToken: token },
      mainHttpJson,
    );
    eligible = vaults.length;
  } catch {
    return;
  } // any error — show nothing, mark nothing, try again later
  writeState({ syncOfferShown: true }); // eligibility is known now: this is the one-and-only attempt
  if (eligible < 1) return; // nothing to sync — don't nudge; the tray entry still offers it if that changes
  try {
    const n = new Notification({
      title: 'DockVault',
      body: 'You can sync a vault to a folder on this computer — set it up any time from the tray menu.',
    });
    n.on('click', () => {
      void openSyncWizard();
    });
    n.show();
  } catch {
    /* best-effort */
  }
}
