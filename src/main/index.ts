/*
 * DockVault desktop — Electron shell (main process).
 *
 * Responsibilities:
 *   - register the custom privileged secure scheme and serve the reused web UI with a shell-owned,
 *     tightened Content-Security-Policy;
 *   - hardened window defaults: context isolation and sandbox on, node integration off, a minimal
 *     typed preload, deny-all permission requests, no external navigation or popups;
 *   - a boot crypto self-test (a known-answer test) in both engines — Node in the main process and
 *     Chromium in the renderer — that gates the UI and fails closed to a plain-language screen
 *     rather than a stack trace;
 *   - tray-resident with single-instance relaunch (always reopenable), a windowed fallback where no
 *     usable tray exists, close-to-tray with a one-time explainer and a remembered choice, and
 *     window-bounds persistence across destroy and recreate;
 *   - hardware acceleration disabled (a GUI crypto client needs no GPU rasterization, and dropping
 *     the GPU process reclaims its memory).
 *
 * Deliberately out of scope for the shell (added with later components, not silently skipped):
 * session/auth over the origin and the API proxy, the background sync helper and its authoritative
 * status, the fuller capability surface, and hiding rather than destroying the window while a
 * zero-knowledge vault is unlocked. The shell only guarantees an always-reopenable window; it does
 * not hard-wire destroy-always with no reopen path.
 *
 * DOCKVAULT_SMOKE=1 runs a headless functional check (boot self-test, UI load over the scheme,
 * renderer secure-context probe), writes .local/shell-smoke-result.json, and exits.
 */

import {
  app,
  Menu,
  ipcMain,
  session,
  dialog,
  safeStorage,
  powerMonitor,
  Notification,
} from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import fs from 'node:fs';
import { APP_ORIGIN } from './core/config';
import * as schemeMod from './network/scheme';
import { buildCsp } from './security/csp';
import { hardenSession } from './security/session-hardening';
import { isVaultPageSender } from './views/vault-notices';
import { vaultNotices, setInCall, watchCallState } from './views/vault-notice-wiring';
import * as liveSocket from './network/live-socket';
import * as selftest from './security/selftest';
import * as serverConfig from './network/server-config';
import * as tokenStore from './utils/token-store';
import { DaemonManager } from './ipc/daemon-manager';
import { LockState } from './security/lock-state';
import { AutoLock } from './security/auto-lock';
import * as keyProtect from './security/key-protection';
import { SyncStatusHub } from './sync/sync-status-hub';
import * as syncStatusModel from './sync/sync-status-model';
import * as trayPresentation from './views/tray-presentation';
import * as rcloneBundle from './utils/rclone-bundle';
import { APP_ID } from './core/app-identity';
import * as portable from './core/portable';
import * as buildStamp from './core/build-stamp';
import { appStamp, showAbout } from './core/about';
import { appState, status } from './core/app-state';
import * as serverSetupMod from './network/server-setup';
import { isUuid } from './views/manage-view';
import * as appMenu from './security/app-menu';
import { resolveUserSid } from './folder/folder-permissions';
import {
  UI_PARTITION,
  STATIC_ROOT,
  SMOKE,
  SETUP_PAGE,
  WIZARD_PAGE,
  MANAGE_PAGE,
  STATUS_PAGE,
  TROUBLESHOOT_PAGE,
} from './core/shell-constants';
import { storedConfig } from './core/main-io';
import {
  showOrCreateWindow,
  captureSession,
  pushLockState,
  holdQuitForCall,
} from './core/main-window';
import { maybeRegisterLoginItem } from './core/start-at-login';
import { finishSmokeIfNeeded, finishTraySelftestIfNeeded } from './core/startup-checks';
import { serverScreenState, checkServer, connectServer } from './network/server-switch';
import { relocateFolder } from './folder/synced-folder';
import { deviceIdentityLive, maybeOfferDeviceMigration } from './device/device-setup';
import {
  startSyncScheduler,
  maybeOfferSyncSetup,
  tickSync,
  BOOT_SYNC_KICK_MS,
} from './sync/sync-runner';
import { setupTray, refreshTray } from './views/tray';
import { pushSyncStatus, notifyMustAct, notifyFirstSuccess } from './views/notifications';
import {
  wizardState,
  wizardAnswer,
  closeSyncWizard,
  openSyncWizard,
} from './views/sync-wizard-window';
import {
  manageModel,
  statusModel,
  manageAct,
  openStatusView,
  closeManageView,
  openManageView,
} from './views/manage-window';
import {
  troubleshootInstance,
  openServerSetupFromTroubleshoot,
  closeTroubleshoot,
  openTroubleshoot,
} from './views/troubleshoot-window';

// Every helper description (tooltip, notification, dialog) speaks as an installed app when it is one.
trayPresentation.setPackaged(app.isPackaged);
// The DOCKVAULT_SERVER variable is honoured only by development runs; an installed app uses its saved setting alone.
serverConfig.setEnvOverrideAllowed(!app.isPackaged);

// A GUI crypto client needs no GPU rasterization; disabling it drops the GPU process.
app.disableHardwareAcceleration();

// Windows taskbar identity: without an explicit AppUserModelID a dev/unpackaged run groups under the
// generic Electron identity and shows its icon. It is the application id the installer stamps on the
// shortcuts, so the taskbar groups the running window with its shortcut and attributes notifications
// to DockVault. (This is separate from app.name, which decides where the app's data lives.)
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

// A PORTABLE run keeps its own data, and it has to be told so HERE — before the single-instance lock
// below, which lives inside the data folder, and before anything else reads that path. Electron works
// the folder out from the app's name, so a portable build sitting in a Downloads folder would
// otherwise open the SAME data as an installed DockVault: its device identity, its session, its sync
// state, its database, possibly while the installed one is running against them. Doing it before the
// lock is also what lets the two be open at once rather than the portable one handing over to the
// installed app and vanishing. An ordinary run passes straight through: nothing here applies without
// the launcher's own variable. See portable.js for where it puts the folder and why.
const portableRun = portable.applyDataDir(app, {
  env: process.env,
  fs,
  localAppData: process.env.LOCALAPPDATA || null,
  platform: process.platform,
  isPackaged: app.isPackaged,
  // NOTE: no temp folder is passed, and none should be added. Three rounds of this decision anchored on
  // an environment-derived path and each time handed the anchor to whoever set the variables — the last
  // of them on os.tmpdir(), which is itself TEMP || TMP || SystemRoot\temp. See portable.js.
  // What an ORDINARY run's folder would be. Asked of ELECTRON, not of the environment: %APPDATA% is
  // not what Electron uses — set it to a bogus path and getPath('appData') still returns the real
  // Roaming folder, so anchoring on the variable meant the guard that keeps a portable run out of the
  // installed profile could be pointed at a folder that is not the installed profile. Asking for
  // 'appData' creates nothing (it is an existing shell folder); it is 'userData' that Electron makes
  // when asked, which is the one this deliberately does not touch. The variable is only a fallback.
  appName: (() => {
    try {
      return app.getName();
    } catch {
      return null;
    }
  })(),
  roamingDir: (() => {
    try {
      return app.getPath('appData');
    } catch {
      return process.env.APPDATA || null;
    }
  })(),
});
// A run that was TOLD it was portable and decided otherwise is never an ordinary run, and until now it
// left no trace anywhere: portableLaunch computes `why` for exactly this purpose and nothing read it.
// Both isolation defects found in review landed as complete silence — the app opened the installed
// profile and nothing was logged, shown, or recorded — so the next one should at least be findable.
// Not an error box: a demotion is not a refusal to start, and the ordinary run that follows is safe.
// The decision to say it, and the saying, both live in portable.js so that "is a demotion actually
// reported?" can be asked by a test rather than inferred from this line. Reading source could only see that
// the reason was READ — which is equally true of a value computed and dropped.
portable.reportDemotion(portableRun, (line) => console.warn(line));
appState.isPortable = portableRun.portable;
// ...and the same fact where a person can actually see it. This runs before the app is ready, so the
// notification cannot be shown here; it is held and shown once there is something to show it with. A log
// line alone is the failure this file already argues against for the refusal dialog below: a windowed
// program started by a silent stub has nothing attached to read a console.
const demotionToShow = portable.demotionMessage(portableRun);
if (portableRun.portable && !portableRun.applied) {
  // It could not be given a folder of its own. The one thing it must not do is fall back to the
  // installed app's, so it does not start — and it has to SAY so. A console line is not saying so:
  // this is a windowed program launched from a silent stub, so nothing is attached to read it and
  // the person would see an icon flash and vanish with no explanation anywhere. showErrorBox is one
  // of the few things that works before the app is ready, which is where this has to happen.
  const why = portableRun.refused || 'its data folder could not be set up';
  try {
    dialog.showErrorBox(
      'DockVault cannot start from here',
      [
        `The portable DockVault needs a folder of its own to keep its settings in, and ${why}.`,
        '',
        "It will not use an installed copy's settings instead, so it has stopped rather than starting.",
        '',
        'Copy it somewhere you can write to — your Downloads or Desktop folder — and run it again.',
      ].join('\n'),
    );
  } catch {
    /* if even that is unavailable, the exit code is all there is */
  }
  try {
    console.error(`[dockvault] portable start refused: ${why}`);
  } catch {
    /* ignore */
  }
  app.exit(1);
}

// The scheme must be registered before the 'ready' event.
schemeMod.registerPrivileged();

// A second launch must reach the running app, never spawn a rival.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // A second launch only brings the running app forward; any dockvault:// argument it carries is
  // deliberately NOT acted upon (deep links are default-deny — see open-url below).
  app.on('second-instance', () => {
    void showOrCreateWindow();
  });
  app.on('activate', () => {
    void showOrCreateWindow();
  }); // macOS dock reopen
  app.on('window-all-closed', () => {
    /* tray-resident: never auto-quit here */
  });
  app.on('before-quit', (e) => {
    // A quit during a call asks first; the quit comes back here once the call is ended, not if it is kept.
    if (holdQuitForCall(e)) {
      appState.isQuitting = false; // held: a close meanwhile still goes to the tray and asks
      return;
    }
    appState.isQuitting = true;
    if (appState.autoLock) appState.autoLock.stop();
    if (appState.daemon) appState.daemon.stop();
  });
  // Deep links are DEFAULT-DENY in this version: the app is not registered as the OS handler for the
  // scheme, and if a dockvault:// URL is delivered anyway it is consumed here and NO action is taken
  // on it (no navigation, no intent). A future version that supports deep links will enumerate the
  // exact allowed actions rather than acting on an arbitrary URL.
  app.on('open-url', (event) => {
    event.preventDefault();
  });
  app
    .whenReady()
    .then(boot)
    .catch((e) => {
      status.failCode = 'BOOT-' + String((e && e.code) || 'THREW');
      void finishSmokeIfNeeded();
    });
}

// Standard-vault sync uses a pinned rclone binary that the installer bundles beside the app archive;
// its pinned version + SHA-256 come from the manifest inside the integrity-checked archive (see
// rclone-bundle.js for the rules, including the development-only environment override). Null means the
// manifest has no entry for this platform: the daemon then offers no standard sync — never fatal.
function resolveRcloneConfig() {
  return rcloneBundle.resolveBundledRclone({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    platform: process.platform,
    arch: process.arch,
    env: process.env,
  });
}

// Saves the account session to the encrypted store while the app runs; started by boot.
let captureTimer: NodeJS.Timeout | null = null;

// ---------------------------------------------------------------------------------------------
async function boot(): Promise<void> {
  // Verify the crypto primitives FIRST — before the session partition, safeStorage, or any vault
  // content is touched. The self-test is meant to run before any vault content, and running it first
  // also keeps its async WebCrypto known-answer test on a pristine crypto error state (an earlier
  // safeStorage / OSCrypt initialisation can otherwise leave the shared error queue dirty for it).
  appState.bootSelfTest = await selftest.runInMain();
  status.mainSelfTest = appState.bootSelfTest;

  // The application menubar, installed before any window exists so no window is ever shown with Electron's
  // default one. That default is built for a document editor and, on a shipped build, offered Reload and
  // Toggle Developer Tools on the window that holds a signed-in session. What stays is the Edit menu: its
  // clipboard ROLES are what bind Ctrl+C/V/A inside text inputs, so removing the menu outright would leave
  // the server-address field unable to accept a pasted address.
  installApplicationMenu();
  // The portable demotion, if there was one. Best-effort and non-modal: the run that follows is an ordinary,
  // safe run of the installed app, so this states what is being used rather than raising an error.
  if (demotionToShow) {
    try {
      if (Notification && Notification.isSupported && Notification.isSupported()) {
        const n = new Notification({ title: demotionToShow.title, body: demotionToShow.body });
        n.show();
      }
    } catch {
      /* a notification that cannot be shown must not stop the app starting */
    }
  }
  appState.uiSession = session.fromPartition(UI_PARTITION); // in-memory; created once, reused by every window
  hardenSession(appState.uiSession, () =>
    appState.mainWindow && !appState.mainWindow.isDestroyed()
      ? appState.mainWindow.webContents
      : null,
  );
  // Restore the account session from the encrypted store (null on a non-secure keychain or none):
  // the preload seeds it into the UI's storage at document-start on a fresh launch.
  appState.sessionBundle = tokenStore.loadSession(safeStorage, app.getPath('userData'));
  // Keep the encrypted store current while a window is open, so a full quit does not lose the
  // session (the in-memory partition already survives close-to-tray within a run).
  captureTimer = setInterval(() => {
    void captureSession();
  }, 30000);
  if (captureTimer.unref) captureTimer.unref();
  // OS key-protection posture. With no real secret store (Mode C: Linux 'basic_text' or no keychain)
  // the app still runs in a memory-only degraded mode — only at-rest persistence and the background
  // daemon are withheld (the session store and DB key already fail closed there). Hardware backing
  // (Mode B) is not asserted without a verified probe (a later phase), so a capable platform reads Mode A.
  appState.keyMode = keyProtect.detectMode(safeStorage, process.platform);
  // Test hook: force the no-secure-store posture so the memory-only degraded path can be exercised. It
  // only ever makes the posture MORE restrictive (Mode C) — it can never grant a capability — so it is
  // safe to leave in place; there is no override that weakens protection.
  if (process.env.DOCKVAULT_FORCE_MODE_C === '1') appState.keyMode = keyProtect.MODE.NONE;
  status.keyMode = appState.keyMode;
  const serverOrigin = () => serverConfig.readServerOrigin(app.getPath('userData'));
  schemeMod.installHandler(
    STATIC_ROOT,
    // Per document: connect-src names the configured server's socket origin, for the page's live socket.
    () => buildCsp({ serverWssOrigin: liveSocket.socketOrigin(serverOrigin()) }),
    serverOrigin,
    appState.uiSession,
  );
  registerIpc();
  setupTray();
  // An installed app's first launch registers itself to start at login and says so; see login-item.js
  // for the rule (never unasked once the person has chosen, never from a development run).
  if (!SMOKE) maybeRegisterLoginItem();
  await showOrCreateWindow();
  // Start the supervised sync daemon (skipped under the headless shell smoke, which only exercises the
  // window). It forks a utility child, is handed the DB key once, and auto-restarts on an unexpected exit.
  // The background daemon owns the encrypted state store, so it starts only with a real secret store;
  // under a memory-only posture there is nothing durable for it and background sync is withheld.
  const secureStore = keyProtect.hasSecureStore(appState.keyMode);
  if (!SMOKE && secureStore) {
    appState.rcloneCfg = resolveRcloneConfig();
    appState.daemon = new DaemonManager(app.getPath('userData'), appState.rcloneCfg);
    appState.daemon.start();
  }
  // The main-owned computed sync status: the single source of truth the tray glance, the must-act
  // notifications, and the read-only status channel all render. It observes the supervised helper's
  // lifecycle and is fed lock/posture here; with no OS secret store it honestly reports sync as
  // unavailable rather than pretending to run.
  if (!SMOKE) {
    appState.syncHub = new SyncStatusHub({
      daemon: appState.daemon,
      hasSecureStore: secureStore,
      onStatus: (m) => {
        pushSyncStatus(m);
        refreshTray();
      },
      onNotify: (item) => notifyMustAct(item),
      onToast: (item) => notifyFirstSuccess(item),
    });
    // Seed the status with the vaults already configured for sync, so a returning user sees them.
    try {
      appState.syncHub.setVaults(storedConfig().map((e) => e.vaultId));
    } catch {
      /* no config yet */
    }
    refreshTray(); // reflect the initial computed status now the hub exists (it does not emit on construction)
    resolveUserSid(); // resolve the account SID once (win32), so ACL checks can match the owner by SID
    startSyncScheduler(); // wire the background scheduler to the hub + daemon (dormant until a tick drives it)
  }
  // The lock-state single source of truth (main-owned): the window and daemon observe it, and it
  // drives the atomic key purge on a lock. Indicators reflect it honestly (never "syncing" while locked).
  appState.lockState = new LockState({
    getWindow: () => appState.mainWindow,
    getDaemon: () => appState.daemon,
    onChange: (s, reason) => {
      // The renderer observes the authoritative state — it never holds a divergent unlocked state.
      // The payload carries no key material.
      pushLockState(s, reason);
      // Lock is an input to the computed sync status (a locked vault pauses, but an unresolved item
      // still outranks it). The in-flight transients (locking / lock-error) colour the glance directly.
      appState.lockPhase = s;
      // The hub's locked signal tracks the ACCOUNT-TIER pause, read from the lock-state source of truth (appLocked)
      // rather than the zero-knowledge 'locked'/'unlocked' event vocabulary — so a lock pauses the glance, an
      // account-tier resume clears it, and a (future) zero-knowledge unlock can never clear it while account-tier
      // sync is still paused. The two tiers stay separate on the hub path too. The status model composes this
      // lock per vault by credential path (a device vault keeps syncing on its own identity and reads its real
      // state; an account vault reads paused-locked instead of a stale green; the glance leads with "Locked" and
      // appends the sync truth), so the raw appLocked is fed — the honesty is in the model, not a suppressed signal.
      if (appState.syncHub && appState.lockState) {
        appState.syncHub.setLocked(appState.lockState.snapshot().appLocked);
        appState.syncHub.setDeviceLive(deviceIdentityLive());
      }
      // #5 clear-on-lock: a lock pauses sync dispatch, so drop the account-tier SFTP credential as hygiene
      // — the main-side cache AND the helper's prepared config — re-minted from the still-live session on
      // unlock/resume. (The account session itself persists across a lock; only the derived credential is dropped.)
      // A lock takes the call and message notices down: what they named is not for whoever sits down next.
      if (s === 'locking' || s === 'locked') vaultNotices.clear();
      if (s === 'locked') {
        if (appState.credCache) appState.credCache.clear();
        if (appState.daemon) void appState.daemon.clearSftpCred();
      }
      // An account-tier resume ('account-active') re-enables dispatch: nudge setup + kick a sync now the credential
      // can re-mint. Keyed on the account-tier signal, never the zero-knowledge 'unlocked' event, so the sync path
      // stays independent of the zero-knowledge key. 'account-active' asserts NO zero-knowledge key; the lock UI is
      // untouched.
      // Note what this resume does NOT do: it lifts the holds and opens the endpoint gate, but it leaves the
      // per-vault refusal back-off standing. Returning to the computer says nothing about a server that is
      // actively turning this computer's credentials away, and clearing the window here re-minted against that
      // still-refusing door on every idle resume — the credential flood, re-opened by walking away for a while.
      if (s === 'account-active') {
        appState.deviceUnreadableStreak = 0;
        if (appState.syncScheduler) appState.syncScheduler.releaseHolds();
        void maybeOfferSyncSetup();
        void maybeOfferDeviceMigration();
        void tickSync();
      } // unlock resets the escape-hatch streak: a lock episode never counts toward the reset offer
      refreshTray();
    },
  });
  // Automatic lock triggers: a visibility-independent OS-idle timer plus system suspend / screen-lock,
  // driving the same atomic purge. Skipped under the headless smoke. The idle policy is the default
  // until the deployment's value is available (a later phase); the triggers only fire once unlocked.
  if (!SMOKE) {
    appState.autoLock = new AutoLock({
      powerMonitor,
      lockState: appState.lockState,
      getWindow: () => appState.mainWindow,
      onDegraded: (code) => {
        console.warn('[dockvault] auto-lock posture degraded:', code);
      },
      // On OS wake, kick a sync so a device-path vault (which keeps syncing under the lock) catches up after the
      // freeze. It is gated like any tick — an account-path vault stays paused under the still-held lock, and the
      // ZK key is not re-derived — so it resumes sync only, never the account tier or the key.
      onResume: () => {
        void tickSync();
      },
    });
    appState.autoLock.start();
    // A first sync pass shortly after boot when the app starts active for account-tier sync: the resume hook
    // only kicks on a lock->resume TRANSITION, so a cold start (appLocked defaults false) would otherwise sit
    // until the routine interval. Deferred a moment so the window and account session settle; gated like any
    // tick (the dispatch still re-checks the live account session, so no run starts before sign-in completes).
    // ...and the migration offer on the same cold-start branch: its probe otherwise fills the door only on a
    // lock->unlock transition, so a desktop that boots signed-in and unlocked (or with auto-lock off) would
    // show no door until it happened to lock and unlock once — the one launch where the offer matters most.
    if (appState.lockState.isAccountUsable()) {
      const t = setTimeout(() => {
        void tickSync();
        void maybeOfferDeviceMigration();
      }, BOOT_SYNC_KICK_MS);
      if (t.unref) t.unref();
    }
  }
  await finishSmokeIfNeeded();
  // The tray self-test lands HERE — the END of boot — not beside setupTray(): syncHub is not assigned until
  // later in boot, and refreshTray's pre-hub early return draws buildTrayMenu([], null), which is itself the
  // failure mode (a) exists to catch (a false red). By here syncHub and the tray both exist.
  await finishTraySelftestIfNeeded();
}

function registerIpc(): void {
  // The read-only sync-status query. Returns the one computed, credential-free model (states, labels,
  // symbolic reasons) — never a credential, host key, token, or raw helper output. Observe-only: there
  // is no renderer channel that starts, stops, or configures sync, so the lock and safety gates can
  // never be reached from a page.
  // The server setup screen's two intents. Main owns the route (/health), the normalisation, and the
  // write; the renderer sends what was typed and gets back a kind and a host, never a file's contents.
  // Only the shell's own setup page may ask: the web interface the server supplies runs on the same
  // origin with the same preload, and must never be able to re-point the app.
  // Three checks, all required: the sender is the main window's page, the frame is that page's main
  // frame (not something framed inside it), and its URL is exactly the setup page.
  const fromSetupPage = (e: IpcMainInvokeEvent) =>
    serverSetupMod.isTrustedSetupSender(e, {
      webContents:
        appState.mainWindow && !appState.mainWindow.isDestroyed()
          ? appState.mainWindow.webContents
          : null,
      appOrigin: APP_ORIGIN,
      pagePath: schemeMod.SHELL_PATH + SETUP_PAGE,
    });
  ipcMain.handle('dockvault:server.state', (e) => (fromSetupPage(e) ? serverScreenState() : null));
  ipcMain.handle('dockvault:server.check', (e, args) =>
    fromSetupPage(e) ? checkServer(args) : null,
  );
  ipcMain.handle('dockvault:server.connect', (e, args) =>
    fromSetupPage(e) ? connectServer(args) : { kind: 'refused' },
  );
  // The sync setup wizard's intents: the current question, an answer to it, and a close. Only the shell's own
  // wizard page, in its own window, may ask — the same three-leg sender check, bound to that window. The page
  // never names a folder or a config: it answers questions main posed (sync-wizard.js).
  const fromWizardPage = (e: IpcMainInvokeEvent) =>
    serverSetupMod.isTrustedSetupSender(e, {
      webContents:
        appState.wizardWindow && !appState.wizardWindow.isDestroyed()
          ? appState.wizardWindow.webContents
          : null,
      appOrigin: APP_ORIGIN,
      pagePath: schemeMod.SHELL_PATH + WIZARD_PAGE,
    });
  ipcMain.handle('dockvault:wizard.state', (e) => (fromWizardPage(e) ? wizardState() : null));
  ipcMain.handle('dockvault:wizard.answer', (e, args) =>
    fromWizardPage(e) ? wizardAnswer(args) : false,
  );
  ipcMain.handle('dockvault:wizard.close', (e) => {
    if (fromWizardPage(e)) closeSyncWizard();
    return null;
  });
  ipcMain.handle('dockvault:wizard.open-app', (e) => {
    if (fromWizardPage(e)) void showOrCreateWindow();
    return null;
  });
  // The Computers view's intents, gated to its own window and page the same way.
  const fromManagePage = (e: IpcMainInvokeEvent) =>
    serverSetupMod.isTrustedSetupSender(e, {
      webContents:
        appState.manageWindow && !appState.manageWindow.isDestroyed()
          ? appState.manageWindow.webContents
          : null,
      appOrigin: APP_ORIGIN,
      pagePath: schemeMod.SHELL_PATH + MANAGE_PAGE,
    });
  ipcMain.handle('dockvault:manage.model', (e) => (fromManagePage(e) ? manageModel() : null));
  // The dedicated sync-status view, gated to its own window and page the same way. It is READ-ONLY: there is
  // no companion 'act' channel, because starting or changing a sync from a renderer would be attack surface
  // for something the tray already does. The model carries the composed reason sentence, which is why it may
  // not travel on the general sync.status() channel — that one is reachable from the window hosting the
  // vault's own web interface, and it strips the outcome detail this sentence is built from.
  const fromStatusPage = (e: IpcMainInvokeEvent) =>
    serverSetupMod.isTrustedSetupSender(e, {
      webContents:
        appState.statusWindow && !appState.statusWindow.isDestroyed()
          ? appState.statusWindow.webContents
          : null,
      appOrigin: APP_ORIGIN,
      pagePath: schemeMod.SHELL_PATH + STATUS_PAGE,
    });
  ipcMain.handle('dockvault:status.model', (e) => (fromStatusPage(e) ? statusModel() : null));
  ipcMain.handle('dockvault:manage.act', (e, args) =>
    fromManagePage(e) ? manageAct(args) : { ok: false, reason: 'refused' },
  );
  ipcMain.handle('dockvault:manage.open-setup', (e) => {
    if (fromManagePage(e)) void openSyncWizard();
    return null;
  });
  ipcMain.handle('dockvault:manage.open-status', (e) => {
    if (fromManagePage(e)) void openStatusView();
    return null;
  });
  ipcMain.handle('dockvault:manage.close', (e) => {
    if (fromManagePage(e)) closeManageView();
    return null;
  });
  // The Troubleshoot view's intents, gated to its own window and page. A probe reaches only the saved server
  // setting (main reads it; the page names a check, never an address), and nothing here writes.
  const fromTroubleshootPage = (e: IpcMainInvokeEvent) =>
    serverSetupMod.isTrustedSetupSender(e, {
      webContents:
        appState.troubleshootWindow && !appState.troubleshootWindow.isDestroyed()
          ? appState.troubleshootWindow.webContents
          : null,
      appOrigin: APP_ORIGIN,
      pagePath: schemeMod.SHELL_PATH + TROUBLESHOOT_PAGE,
    });
  ipcMain.handle('dockvault:troubleshoot.checks', (e) =>
    fromTroubleshootPage(e) && troubleshootInstance ? troubleshootInstance.checks() : [],
  );
  ipcMain.handle('dockvault:troubleshoot.describe', (e, args) =>
    fromTroubleshootPage(e) && troubleshootInstance
      ? troubleshootInstance.describe(args && args.id)
      : null,
  );
  ipcMain.handle('dockvault:troubleshoot.probe', (e, args) =>
    fromTroubleshootPage(e) && troubleshootInstance
      ? troubleshootInstance.probe(args && args.id)
      : null,
  );
  ipcMain.handle('dockvault:troubleshoot.open-server-setup', (e) => {
    if (fromTroubleshootPage(e)) void openServerSetupFromTroubleshoot();
    return null;
  });
  // Point DockVault at a synced folder again, or stop syncing it - the same confirmed flow the tray offers,
  // gated to this page like every other intent here. The page names only a vault id the check gave it; main
  // checks its shape and owns the flow.
  ipcMain.handle('dockvault:troubleshoot.relocate', (e, args) => {
    if (!fromTroubleshootPage(e)) return null;
    const vaultId = args && typeof args.vaultId === 'string' ? args.vaultId : '';
    if (!isUuid(vaultId)) return null;
    void relocateFolder(vaultId);
    return null;
  });
  ipcMain.handle('dockvault:troubleshoot.close', (e) => {
    if (fromTroubleshootPage(e)) closeTroubleshoot();
    return null;
  });

  // A call or message the vault page saw (views/vault-notices.ts). Only the vault page in the main window's top
  // frame may ask; main checks every field and writes the words.
  ipcMain.handle('dockvault:vault.notice', (e, notice: unknown) => {
    const win = appState.mainWindow;
    const webContents = win && !win.isDestroyed() ? win.webContents : null;
    if (!isVaultPageSender(e, { webContents, appOrigin: APP_ORIGIN })) return false;
    return vaultNotices.handle(notice);
  });
  // Whether the vault page is in a call, for the tray. Same gate; anything but a boolean is refused.
  watchCallState(refreshTray);
  ipcMain.handle('dockvault:vault.in-call', (e, active: unknown) => {
    const win = appState.mainWindow;
    const webContents = win && !win.isDestroyed() ? win.webContents : null;
    if (!isVaultPageSender(e, { webContents, appOrigin: APP_ORIGIN })) return false;
    if (typeof active !== 'boolean') return false;
    setInCall(active);
    return true;
  });

  // Non-secret app facts, for any page. It sits HERE, below every page gate, because part of what it
  // answers is gated: `fromShellPage` is the four gates above asked as one question — is the asker one of
  // the shell's own pages, in the shell's own window? Facts that any shell page may see but the interface
  // the server supplies may not go behind it.
  const fromShellPage = (e: IpcMainInvokeEvent) =>
    fromSetupPage(e) || fromWizardPage(e) || fromManagePage(e) || fromTroubleshootPage(e);
  ipcMain.handle('dockvault:app.info', (e) => ({
    version: app.getVersion(),
    platform: process.platform,
    channel: 'dev',
    // Which build this is, already composed into the one line every surface shows (build-stamp.js) —
    // but only for the shell's OWN pages. The interface the server supplies runs on this same origin with
    // this same preload, and the commit is the one fact here that tells two releases sharing a version
    // apart: handing it over would tell a server exactly which build each computer runs, which is not a
    // question it has any business answering. Every other page-facing capability in this file is gated to
    // the shell page that needs it, so this is gated the same way rather than made an exception of.
    ...(fromShellPage(e)
      ? {
          build: appStamp(),
          buildLine: buildStamp.stampLine(appStamp()),
          buildNote: buildStamp.stampNote(appStamp()),
        }
      : {}),
    // Non-secret posture facts so the interface can show honest, graceful copy — e.g. a memory-only
    // note when there is no secret store (nothing kept across launches; stay-unlocked unavailable),
    // never a fail-closed takeover. No key material is exposed.
    keyProtection: appState.keyMode, // 'A' | 'B' | 'C'
    persistence: keyProtect.hasSecureStore(appState.keyMode), // false => memory-only, re-auth each launch
  }));
  ipcMain.handle('dockvault:sync.status', () =>
    appState.syncHub
      ? syncStatusModel.publicStatus(appState.syncHub.current())
      : {
          state: 'unavailable',
          label: 'Sync unavailable',
          reason: 'no-secure-store',
          vaults: [],
          condition: 'unavailable',
        },
  );
  // Enabling and stopping sync are driven entirely from the tray (and the notification click) in the
  // main process — there is deliberately NO renderer IPC to START, configure, or list sync. A
  // renderer initiator would be pure attack surface (a compromised page could pop the native flow),
  // and the read-only status channel above already gives a page everything it needs to observe.
}

// Build and install the slim application menu. The doors are the same ones the tray offers - one place to
// change them, and no menu entry that leads somewhere the tray does not.
function installApplicationMenu(): void {
  try {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        appMenu.buildMenuTemplate({
          isPackaged: app.isPackaged,
          platform: process.platform,
          appName: 'DockVault',
          actions: {
            status: () => {
              void openStatusView();
            },
            computers: () => {
              void openManageView();
            },
            troubleshoot: () => {
              void openTroubleshoot();
            },
            about: () => {
              void showAbout();
            },
            quit: () => {
              appState.isQuitting = true;
              app.quit();
            },
          },
        }),
      ),
    );
  } catch {
    /* a menu that cannot be built must not stop the app starting */
  }
}
