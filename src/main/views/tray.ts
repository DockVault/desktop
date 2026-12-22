/*
 * The tray icon and its menu, and what each must-act item in it does when clicked.
 */

import { app, Tray, Menu, nativeImage, safeStorage } from 'electron';
import type { MenuItemConstructorOptions, NativeImage } from 'electron';
import fs from 'node:fs';
import type { LockEvent } from '../security/lock-state';
import type { SyncStatus } from '../sync/sync-status-model';
import * as trayPresentation from './tray-presentation';
import type { TrayItem } from './tray-presentation';
import { showAbout } from '../core/about';
import { appState } from '../core/app-state';
import type { SyncConfigEntry } from '../sync/sync-config';
import * as devicePending from '../device/device-pending-grant';
import { recoverOwnerOnly } from '../folder/folder-secure';
import { folderSecureIo } from '../folder/folder-permissions';
import { APP_ICON } from '../core/shell-constants';
import { showMessageBox } from '../core/dialogs';
import { storedConfig } from '../core/main-io';
import { showOrCreateWindow } from '../core/main-window';
import { isInCall } from './vault-notice-wiring';
import { loginItem, toggleLoginItem } from '../core/start-at-login';
import { serverConfigState, changeServer } from '../network/server-switch';
import { relocateFolder } from '../folder/synced-folder';
import {
  deviceIdentityLive,
  deviceGrantHistory,
  DEVICE_UNREADABLE_RESET_THRESHOLD,
  computeMigration,
  resetDeviceIdentity,
  runDeviceSetupAgain,
} from '../device/device-setup';
import type { MigrationView } from '../device/device-setup';
import { notifyTurnedAway } from './notifications';
import { openSyncWizard } from './sync-wizard-window';
import { openManageView, openStatusView } from './manage-window';
import { openTroubleshoot } from './troubleshoot-window';

// The lock phase the tray glance may use. Only the in-flight transients (locking / lock-error) colour the
// glance; every settled phase is carried by the honest sync model instead. Returning null for a settled
// phase means main never asserts a literal "unlocked" before the first lock event — which on a fresh boot
// would glance unlocked while the account gate is still resolving. Derived, never a stale literal.
function effectiveLockPhase(): LockEvent | null {
  return appState.lockPhase === 'locking' || appState.lockPhase === 'lock-error'
    ? appState.lockPhase
    : null;
}

// ---------------------------------------------------------------------------------------------
function trayImage(): NativeImage {
  try {
    if (fs.existsSync(APP_ICON)) {
      const img = nativeImage.createFromPath(APP_ICON);
      if (!img.isEmpty()) return img.resize({ width: 16, height: 16 });
    }
  } catch {
    /* fall through */
  }
  return nativeImage.createEmpty();
}

export function setupTray(): void {
  try {
    appState.tray = new Tray(trayImage());
    refreshTray(); // sets the initial tooltip + menu from the current status (neutral until the hub is up)
    appState.tray.on('click', () => {
      void showOrCreateWindow();
    });
    appState.trayAvailable = true;
  } catch {
    // Some desktop environments expose no usable tray. Fall back to windowed mode so the app is
    // never a dead-end: closing the window minimizes it instead of destroying it into nothing.
    appState.trayAvailable = false;
  }
}

// The ONE owner of the tray glance and menu: it composes both from the current computed sync status
// and the lock phase, so lock and sync never fight over the tooltip. Called on every status change
// and on every lock-phase change.
// The pending re-render for a live wait (see refreshTray). One timer at a time, cleared when nothing waits.
let waitRefreshTimer: NodeJS.Timeout | null = null;
const WAIT_REFRESH_MS = 30 * 1000;
function scheduleWaitRefresh(model: SyncStatus): void {
  if (waitRefreshTimer) {
    clearTimeout(waitRefreshTimer);
    waitRefreshTimer = null;
  }
  const waits = [
    model && model.retryAt,
    ...((model && model.vaults) || []).map((v) => v.retryAt),
  ].filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t > Date.now());
  if (!waits.length) return;
  // Whichever comes first: the next coarse tick, or the moment the earliest wait lapses.
  const due = Math.max(1000, Math.min(WAIT_REFRESH_MS, Math.min(...waits) - Date.now() + 500));
  waitRefreshTimer = setTimeout(() => {
    waitRefreshTimer = null;
    refreshTray();
  }, due);
  if (waitRefreshTimer.unref) waitRefreshTimer.unref();
}

export function refreshTray(): void {
  if (!appState.tray) return;
  try {
    const server = serverConfigState();
    const call = (tip: string) => (isInCall() ? trayPresentation.withCall(tip) : tip);
    if (!appState.syncHub) {
      appState.tray.setToolTip(call(server.origin ? 'DockVault' : 'DockVault — Not connected'));
      appState.tray.setContextMenu(buildTrayMenu([], null));
      return;
    }
    const model = appState.syncHub.current();
    // The lock REASON (only while the account tier is actually paused) so the glance can tell a sleep-woken
    // desktop — unlocked but paused until Resume — from a plain screen lock, instead of a bare "Locked".
    const lockReason = (() => {
      try {
        const s = appState.lockState && appState.lockState.snapshot();
        return s && s.appLocked ? s.reason : null;
      } catch {
        return null;
      }
    })();
    appState.tray.setToolTip(
      call(
        trayPresentation.tooltip(
          model,
          effectiveLockPhase(),
          appState.rcloneCfg && appState.rcloneCfg.version,
          { lockReason, server, now: Date.now() },
        ),
      ),
    );
    // A wait that is being counted down has to be RE-rendered, or it is not a countdown: the tooltip and the
    // menu labels are strings fixed at build time, and the hub only emits when the picture changes — so a
    // "retrying in about 40 minutes" written once would still say forty minutes thirty-nine minutes later.
    // While any vault is waiting, re-render on a coarse tick (and once more just after the wait lapses, which
    // is when the sentence should stop mentioning it). Idle otherwise: no timer exists when nothing is waiting.
    scheduleWaitRefresh(model);
    // Map each configured vault's id → its name so must-act labels read the vault's NAME, not its id (the
    // model is keyed by id). A vault missing from the config falls back to its id inside mustActItems.
    let nameById: Record<string, string> = {};
    try {
      for (const e of storedConfig()) if (e && e.vaultId) nameById[e.vaultId] = e.vaultName;
    } catch {
      nameById = {};
    }
    const mustAct = trayPresentation.mustActItems(model, nameById, { now: Date.now() });
    // Append the calm "finish setting up on this computer" reminder for any vault whose device grant is
    // pending — only while a device identity is live (else the resume can't complete it), and never for a
    // vault that already has a real must-act line above it. The auto-resume finishes it on the next open;
    // this is just the visible reminder, so it is best-effort.
    let items = mustAct;
    try {
      const dir = app.getPath('userData');
      const pend = deviceIdentityLive() ? devicePending.listPending(safeStorage, dir) : [];
      if (pend.length) {
        const shown = new Set(mustAct.map((it) => it.vault).filter(Boolean));
        const pendingItems = trayPresentation.pendingSetupItems(pend, {
          nameById,
          // Wording only. Only a vault KNOWN to have been granted before earns the "open with its new password"
          // re-proof line; a first setup AND an unreadable record both take the neutral "finish setting it up"
          // wording — an unreadable keychain must never surface an alarming "your password changed" line, and
          // this cosmetic read must not throw (the menu still has to render).
          wasGranted: (id) => deviceGrantHistory(dir, id) === 'granted',
          alreadyShown: (id) => shown.has(id),
        });
        if (pendingItems.length) items = [...mustAct, ...pendingItems];
      }
    } catch {
      /* the reminder is best-effort; the resume still completes a deferred setup on open */
    }
    // Escape hatch: once the identity has been unreadable long enough (the streak crossed the threshold), add
    // the one-time reset offer beneath everything else — the calm paused glance has already had its chances.
    if (appState.deviceUnreadableStreak >= DEVICE_UNREADABLE_RESET_THRESHOLD)
      items = [...items, trayPresentation.deviceResetItem()];
    let migration: MigrationView | null;
    try {
      migration = computeMigration(app.getPath('userData'));
    } catch {
      migration = null;
    } // best-effort; the door is never load-bearing
    appState.tray.setContextMenu(buildTrayMenu(items, model, migration));
  } catch {
    /* tray gone */
  }
}

// Unresolved items sit at the TOP as reachable actions, so a decision, repair, or sign-in is never
// buried inside the (destroyable) main window — the tray always offers a way to act.
function buildTrayMenu(
  items: TrayItem[],
  model: SyncStatus | null,
  migration: MigrationView | null = null,
): Menu {
  const template: MenuItemConstructorOptions[] = [];
  // A call comes first: the window that holds it is the one thing the person most likely wants back.
  if (isInCall())
    template.push(
      {
        label: trayPresentation.IN_CALL_ITEM,
        click: () => {
          void showOrCreateWindow();
        },
      },
      { type: 'separator' },
    );
  for (const it of items) template.push({ label: it.label, click: () => handleMustAct(it) });
  if (items.length) template.push({ type: 'separator' });
  // The one door to setting up sync: it opens the in-app wizard, which handles this computer's identity, the
  // vault and the folder itself. Sync is offered, never imposed: browsing a vault never requires setting this up.
  // A server known not to support syncing from a computer gets no door at all (the fact was stated at setup).
  if (appState.syncHub) {
    if (migration && migration.tooOldNote)
      template.push({
        label: "This server doesn't support syncing folders from this computer",
        enabled: false,
      });
    else
      template.push({
        label: 'Set up sync…',
        click: () => {
          void openSyncWizard();
        },
      });
    // Everything that is set up — this computer's synced folders, the other computers, and the actions that
    // end a sync — lives in the Computers window; the tray only opens it.
    template.push({
      label: 'Computers & synced folders…',
      click: () => {
        void openManageView();
      },
    });
    template.push({
      label: 'Sync status…',
      click: () => {
        void openStatusView();
      },
    });
    template.push({ type: 'separator' });
  }
  // Which server is in force, honestly: a note when the environment overrides a saved setting, a way to
  // change servers, or a way to set one up when none is known (the same screen the app opens with).
  for (const it of trayPresentation.serverMenuItems(serverConfigState())) {
    if (it.kind === 'change-server')
      template.push({
        label: it.label,
        click: () => {
          void changeServer();
        },
      });
    else if (it.kind === 'setup-server')
      template.push({
        label: it.label,
        click: () => {
          void showOrCreateWindow();
        },
      });
    else template.push({ label: it.label, enabled: false });
  }
  // Checks a person can run themselves when something does not connect; it works without signing in.
  template.push({
    label: 'Troubleshoot…',
    click: () => {
      void openTroubleshoot();
    },
  });
  template.push({
    label: 'Open DockVault',
    click: () => {
      void showOrCreateWindow();
    },
  });
  // When the account tier is paused by a lock, offer an explicit way back rather than a "Lock now" that is
  // already in effect. An IDLE lock reverses on its own when input returns; a SLEEP or OS-screen lock (and a
  // deliberate "Lock now") does NOT auto-resume on mere input — a machine woken from sleep without a password
  // prompt stays paused on an unlocked desktop until this Resume item (or a real unlock-screen). So this
  // affordance keeps a lock from being a one-way door until relaunch. resumeAccount() re-enables ONLY the
  // account tier; it never asserts the ZK key.
  const accountPaused = (() => {
    try {
      const s = appState.lockState && appState.lockState.snapshot();
      return !!(s && s.appLocked);
    } catch {
      return false;
    }
  })();
  template.push(
    accountPaused
      ? {
          label: 'Resume sync',
          click: () => {
            if (appState.lockState) appState.lockState.resumeAccount();
          },
        }
      : {
          label: 'Lock now',
          click: () => {
            if (appState.lockState)
              void appState.lockState.lock('manual').catch(() => {
                /* state machine surfaces lock-error */
              });
          },
        },
  );
  // Start-at-login as the machine sees it right now (login-item.js reads the real registration on every
  // build of this menu), so the box can never disagree with what will actually happen at login.
  // A portable run gets this disabled rather than drawn-and-inert: the write guard already refuses to touch
  // the registration, so without this the box was a control that could be clicked, never ticked, and never
  // explained — while still recording the refused preference in the portable data folder.
  template.push({
    ...trayPresentation.loginItemMenu(loginItem().isEnabled(), appState.isPortable),
    click: () => toggleLoginItem(),
  });
  template.push(
    { type: 'separator' },
    // Which build this is. In the tray rather than only in a window, because the question is asked
    // when something is wrong — which is exactly when a person may have no window open to ask it in.
    {
      label: 'About DockVault',
      click: () => {
        void showAbout();
      },
    },
    {
      label: 'Quit DockVault',
      click: () => {
        appState.isQuitting = true;
        app.quit();
      },
    },
  );
  return Menu.buildFromTemplate(template);
}

// Restarting a stuck helper is the one deliberate action that lives entirely in the shell. Every
// other must-act (review a conflict, sign in, repair) opens the app to where the person completes it;
// the specific in-app flows arrive with the components that own them.
export function handleMustAct(item: Partial<TrayItem>): void {
  if (item && item.kind === 'restart') {
    if (appState.daemon) appState.daemon.restart();
    refreshTray();
    return;
  }
  if (item && item.kind === 'recover-folder' && item.vault) {
    void recoverSharedFolder(item.vault);
    return;
  }
  // The folder is known by its marker and cannot be found (or is not the one at its path): the relocate-or-stop offer.
  if (item && item.kind === 'relocate-folder' && item.vault) {
    void relocateFolder(item.vault);
    return;
  }
  // The sync server can't be reached or isn't answering as one: Troubleshoot's connection check tests the saved
  // server and SFTP address separately and says which leg fails.
  if (item && item.kind === 'troubleshoot') {
    void openTroubleshoot();
    return;
  }
  // The deliberate Repair: the ONLY thing that clears a blocked-after-run latch (a resync owed, or a
  // >50%-delete abort). It enqueues a manual repair run; the dispatch then asks the keep-both confirm
  // (confirmFirstUpload kind 'repair') before doing a zero-loss resync — nothing is auto-resynced.
  // A Repair turned away by the scheduler (the door is refusing and this window's attempt is spent) still earns
  // its one honest answer — the wait — rather than a press that does nothing.
  if (item && item.kind === 'repair' && item.vault) {
    if (appState.syncScheduler)
      notifyTurnedAway(item.vault, appState.syncScheduler.requestRepair(item.vault));
    return;
  }
  // The sync helper (rclone) isn't ready — there is NO in-app install flow (the helper ships with the installer,
  // hash-pinned), so this action shows a real how-to dialog rather than a door to nowhere.
  if (item && item.kind === 'setup-helper') {
    showHelperFixDialog(item);
    return;
  }
  // The escape-hatch reset for a persistently unreadable device identity — its own confirmed forget flow,
  // never the plain open-the-app default.
  if (item && item.kind === 'reset-device') {
    void resetDeviceIdentity();
    return;
  }
  // Set this computer up again after its identity ended (revoked / expired / not-recognized) or was reset:
  // re-register and re-establish the recorded vaults.
  if (item && item.kind === 'set-up-again') {
    void runDeviceSetupAgain();
    return;
  }
  // Everything left opens a window, and WHICH window is decided by tray-presentation rather than here, so the
  // sentence a person was shown and the door it opens come from one place.
  //
  // This used to fall through to the main window unconditionally. That window is the vault's own file browser
  // — and to the person using it, that IS DockVault, which is exactly why it was the wrong answer: they
  // clicked "needs attention" and arrived somewhere with no mention of the vault, the problem, or any way to
  // act on it, and were left to find the tray themselves. A sync problem now opens Computers & synced folders,
  // where the vault's card carries its state and its remedies. The window still gets the things that genuinely
  // live in it: signing in, unlocking an end-to-end encrypted vault, and reviewing conflicting copies, which
  // ARE files and which the Computers view has no surface for.
  if (trayPresentation.destinationFor(item && item.kind) === 'manage') {
    void openManageView();
    return;
  }
  void showOrCreateWindow();
}

// A native how-to dialog for an unready sync helper: the specific reason, then the remedy that fits it. Leak-safe —
// never a path, a value, or a SHA. A packaged app's helper came bundled with the installer, so the remedy follows
// the typed reason (reinstall for a damaged helper, allow-and-restart for a blocked one, restart-first otherwise);
// a development checkout is told which settings drive the helper and how to place the bundled one.
function showHelperFixDialog(item: Partial<TrayItem>): void {
  const sub = item && item.sub;
  const detail = trayPresentation.helperDetail(
    sub,
    item && item.installed,
    appState.rcloneCfg && appState.rcloneCfg.version,
    app.isPackaged,
  );
  const remedy = app.isPackaged
    ? trayPresentation.helperRemedy(sub, process.platform)
    : 'The sync helper (rclone) comes from these settings: DOCKVAULT_RCLONE (the binary), DOCKVAULT_RCLONE_VERSION, and DOCKVAULT_RCLONE_SHA256 — or run `npm run fetch-rclone` to place the bundled helper. Correct whichever is wrong or missing, then restart DockVault.';
  try {
    showMessageBox({
      type: 'warning',
      noLink: true,
      buttons: ['OK'],
      defaultId: 0,
      message: "The sync helper isn't ready",
      detail: `${detail}\n\n${remedy}`,
    });
  } catch {
    /* dialog unavailable; nothing else to offer */
  }
}

// The make-private consent dialog, shared by setup and by run-time drift recovery. Its fail-safe default
// (both the default and the cancel button are "Choose a different folder") means Enter or dismissing the
// dialog declines — only an explicit "Make it private" click strips access. Wording is provisional.
export async function confirmMakePrivateDialog(
  folder: string,
): Promise<'make-private' | 'choose-different'> {
  const res = await showMessageBox({
    type: 'warning',
    title: 'This folder is shared',
    noLink: true,
    message: 'Other accounts can currently open this folder',
    detail: `To sync it privately, ${folder} needs to be made accessible only to you. Other accounts on this PC will lose access to it. You can make it private, or choose a different folder instead.`,
    buttons: ['Choose a different folder', 'Make it private'],
    defaultId: 0,
    cancelId: 0,
  });
  return res.response === 1 ? 'make-private' : 'choose-different';
}

// A synced folder that was made private at setup can be RE-SHARED later; the run-time check then reads
// 'folder-problem'. Re-present the SAME make-private consent: on an explicit yes, make it private again and
// retry that vault; on decline, open the app so the person can change the folder — nothing is ever
// stripped without the explicit consent.
async function recoverSharedFolder(vaultId: string): Promise<void> {
  let entry: SyncConfigEntry | null = null;
  try {
    entry = storedConfig().find((e) => e.vaultId === vaultId) || null;
  } catch {
    /* no config to act on */
  }
  if (!entry || !entry.localFolder) {
    void showOrCreateWindow();
    return;
  }
  let decision: 'make-private' | 'choose-different';
  try {
    decision = await confirmMakePrivateDialog(entry.localFolder);
  } catch {
    decision = 'choose-different';
  }
  // Declined — nothing stripped. Opens Computers & synced folders, not the file browser: what someone who
  // declines this needs is to point the vault at a different folder, and that is on its card.
  if (decision !== 'make-private') {
    void openManageView();
    return;
  }
  const made = await recoverOwnerOnly(entry.localFolder, folderSecureIo());
  if (made && made.ok) {
    if (appState.syncScheduler)
      notifyTurnedAway(vaultId, appState.syncScheduler.requestSync(vaultId, { manual: true }));
  } // secured — retry this vault (a retry the scheduler turns away says why)
  else {
    try {
      await showMessageBox({
        type: 'warning',
        title: "That folder can't be made private",
        noLink: true,
        message: "That folder can't be made private right now",
        detail:
          'You can try again, or open Computers & synced folders in the DockVault tray menu to choose a different folder for this vault.',
        buttons: ['OK'],
      });
    } catch {
      /* best-effort */
    }
  }
  refreshTray();
}
