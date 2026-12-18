/*
 * The Set up sync window and the steps it drives.
 */

import { app, BrowserWindow, dialog, safeStorage } from 'electron';
import { APP_ORIGIN } from '../core/config';
import * as schemeMod from '../network/scheme';
import * as serverConfig from '../network/server-config';
import { appState } from '../core/app-state';
import * as serverProbe from '../network/server-probe';
import * as syncConfig from '../sync/sync-config';
import * as syncConfigStore from '../sync/sync-config-store';
import * as enableCopy from '../sync/enable-copy';
import * as deviceSecretStore from '../device/device-secret-store';
import * as deviceRegister from '../device/device-register';
import * as devicePending from '../device/device-pending-grant';
import { createSyncWizard } from '../sync/sync-wizard';
import type { SyncWizardIo, WizardFacts } from '../sync/sync-wizard';
import { probeSftp } from '../network/sftp-probe';
import type { SftpProbeResult } from '../network/sftp-probe';
import * as sftpEndpoint from '../network/sftp-endpoint';
import * as hostName from '../core/host-name';
import { APP_ICON, UI_PARTITION, PRELOAD, WIZARD_PAGE } from '../core/shell-constants';
import { resolveAccountToken, mainHttpJson, storedConfig } from '../core/main-io';
import { refreshSessionBeforeOpening } from '../core/main-window';
import {
  buildDeviceEnableIo,
  deviceIdentityLive,
  invalidateMigrationView,
  deviceGrantHistory,
} from '../device/device-setup';
import {
  buildEnableIo,
  tickSync,
  vaultRequiresPassword,
  lastSomeExcluded,
} from '../sync/sync-runner';
import { refreshTray } from './tray';
import { notifyManageChanged } from './manage-window';

// ---------------------------------------------------------------------------------------------
// The sync setup wizard: an in-app window that walks through setting this computer up to sync (its own identity
// on the server), picking a vault, and choosing a folder — replacing the tray-driven dialogs. The flow itself is
// sync-wizard.js (a conversation of typed questions and answers); this is the window, the wiring of every side
// effect, and the single-flight guard shared with the other sync flows.
let wizardInstance: ReturnType<typeof createSyncWizard> | null = null;

export function wizardState() {
  return wizardInstance ? wizardInstance.currentQuestion() : null;
}
export function wizardAnswer(args: { id?: unknown; value?: unknown } | null | undefined): boolean {
  if (!wizardInstance || !args || typeof args.id !== 'number') return false;
  return wizardInstance.answer(args.id, args.value);
}
export function closeSyncWizard(): void {
  if (wizardInstance) wizardInstance.cancel();
  const win = appState.wizardWindow;
  if (win && !win.isDestroyed()) {
    try {
      win.close();
    } catch {
      /* already gone */
    }
  }
}

export async function openSyncWizard(): Promise<void> {
  await refreshSessionBeforeOpening();
  const existing = appState.wizardWindow;
  if (existing && !existing.isDestroyed()) {
    // A wizard still asking: bring it forward. One that has finished (its last screen left open) is closed so
    // this click starts a fresh set-up rather than refocusing a stale statement.
    if (!(wizardInstance && wizardInstance.isFinished())) {
      try {
        existing.show();
        existing.focus();
      } catch {
        /* gone */
      }
      return;
    }
    try {
      existing.close();
    } catch {
      /* gone */
    }
    appState.wizardWindow = null;
    wizardInstance = null;
  }
  if (!appState.syncHub) return;
  if (appState.syncFlowBusy) return; // single-flight with the other sync flows: never two set-ups at once
  appState.syncFlowBusy = true;
  let win: BrowserWindow | null = null;
  try {
    // Deliberately NOT a child of the main window: closing the app window "to the tray" destroys the main window,
    // and a child would go with it mid-set-up. The wizard stands on its own; the OS folder picker is parented to it.
    win = new BrowserWindow({
      width: 640,
      height: 760,
      minWidth: 520,
      minHeight: 560,
      show: false,
      title: 'DockVault — Set up sync',
      icon: APP_ICON,
      backgroundColor: '#0a0f18',
      autoHideMenuBar: true,
      webPreferences: {
        partition: UI_PARTITION,
        preload: PRELOAD,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: false,
      },
    });
    appState.wizardWindow = win;
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault()); // the wizard page never navigates anywhere
    const wizard = createSyncWizard(buildWizardIo(win), (q) => {
      try {
        if (win && !win.isDestroyed()) win.webContents.send('dockvault:evt:wizard', q);
      } catch {
        /* window gone */
      }
    });
    wizardInstance = wizard;
    win.on('closed', () => {
      wizard.cancel(); // closing the window ends the flow wherever it stands; nothing is written after this
      if (appState.wizardWindow === win) appState.wizardWindow = null;
      if (wizardInstance === wizard) wizardInstance = null;
    });
    await win.loadURL(schemeMod.shellPageUrl(APP_ORIGIN, WIZARD_PAGE));
    win.show();
    // Resolves at the terminal statement — the window stays so the person can read it — or at a cancel, which
    // closes the window: a "Not now" or "Cancel" means "take me out of here", not a blank screen.
    const result = await wizard.run();
    if (result && result.kind === 'cancelled') {
      try {
        if (!win.isDestroyed()) win.close();
      } catch {
        /* gone */
      }
    }
  } catch {
    try {
      if (win && !win.isDestroyed()) win.close();
    } catch {
      /* best-effort */
    }
  } finally {
    appState.syncFlowBusy = false;
  }
}

// Every side effect the wizard's conversation needs, over the same pieces the tray flows used: the enable io's
// checks and save, the device io's register and grant (ONE instance, so a fresh registration's id serves the
// grants that follow), the setup screen's SFTP verify, and the app's own reactions.
function buildWizardIo(win: BrowserWindow): SyncWizardIo {
  const dir = app.getPath('userData');
  const home = app.getPath('home');
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  const base = buildEnableIo();
  const dev = buildDeviceEnableIo();
  let existingLabels: string[] = [];
  // NOT syncIdentityChanged(): the wizard signals this at the end of its grant-only flows too, where this
  // computer's identity did not change at all. Clearing the back-off there would let anyone empty a
  // rate-limited server's wait at will, just by adding another folder — the flood, through a wider door.
  // The one place the wizard DOES create an identity is register(), which calls it there.
  const reflect = () => {
    try {
      if (appState.syncHub) appState.syncHub.setDeviceLive(deviceIdentityLive());
    } catch {
      /* best-effort */
    }
    invalidateMigrationView();
    refreshTray();
    void tickSync();
  };
  return {
    gather: async () => {
      const origin = serverConfig.readServerOrigin(dir);
      const token = await resolveAccountToken();
      const signedIn = !!(origin && token);
      let support = 'indeterminate';
      if (signedIn) {
        try {
          const r = await deviceRegister.checkDeviceSyncSupported(
            { serverOrigin: origin, accountToken: token },
            mainHttpJson,
          );
          support = r.reason;
          if (Array.isArray(r.devices))
            existingLabels = r.devices
              .map((d) => d && d.label)
              .filter((l) => typeof l === 'string');
          appState.deviceMigrateSupport = { origin, reason: r.reason }; // the tray's door reads this too
          invalidateMigrationView();
        } catch {
          support = 'indeterminate';
        }
      }
      let deviceStatus: string;
      let otherServerHost: string | null = null;
      try {
        const read = deviceSecretStore.readDeviceSecret(safeStorage, dir, origin);
        deviceStatus = (read && read.status) || 'absent';
        // The server this computer would be moved off: named readable, with its ASCII form beside it when they differ.
        if (read && read.status === 'absent-for-this-server' && read.otherOrigin)
          otherServerHost = hostName.addressWithAscii(serverProbe.hostOf(read.otherOrigin));
        if (read && read.secret) {
          try {
            deviceSecretStore.zeroizeSecret(read.secret);
          } catch {
            /* best-effort */
          }
          read.secret = null;
        }
      } catch {
        deviceStatus = 'unreadable';
      }
      if (deviceStatus === 'stale' && !appState.deviceIdentityStale) {
        try {
          if (deviceSecretStore.hasRotatingMarker(dir)) deviceStatus = 'rechecking';
        } catch {
          /* keep stale */
        }
      }
      let configUnreadable: boolean;
      try {
        configUnreadable = syncConfigStore.isUnreadable(
          syncConfigStore.readConfigState(safeStorage, dir).status,
        );
      } catch {
        configUnreadable = true;
      }
      const sftp = origin ? serverConfig.readSftpEndpoint(dir) : null;
      const suggestion = origin ? sftpEndpoint.suggestSftpEndpoint(origin) : null;
      let existing: NonNullable<WizardFacts['existing']>;
      try {
        existing = storedConfig()
          .filter(
            (e) =>
              e &&
              typeof e.vaultId === 'string' &&
              e.vaultId &&
              deviceGrantHistory(dir, e.vaultId) === 'first-setup',
          )
          .map((e) => ({
            vaultId: e.vaultId,
            vaultName: e.vaultName || e.vaultId,
            hasPassword: vaultRequiresPassword(e.vaultId),
          }));
      } catch {
        existing = [];
      }
      return {
        signedIn,
        support,
        deviceStatus,
        otherServerHost,
        sftpSaved: !!sftp,
        sftpSuggestion: suggestion ? sftpEndpoint.displaySftpEndpoint(suggestion) : '',
        configUnreadable,
        label: deviceRegister.suggestDeviceLabel(existingLabels),
        existing,
      };
    },
    verifySftp: async (text) => {
      const parsed = sftpEndpoint.parseSftpEndpoint(text);
      if (parsed.kind !== 'ok') return { kind: parsed.kind, host: '', port: 0 };
      let r: SftpProbeResult;
      try {
        r = await probeSftp({ host: parsed.host, port: parsed.port });
      } catch {
        r = { kind: 'unreachable', host: parsed.host, port: parsed.port };
      }
      // The conversation shows the host in its readable form; saveSftp turns it back into the ASCII form probed here.
      const out: { kind: string; host: string; port: number; fingerprint?: string } = {
        kind: r.kind,
        host: hostName.toDisplayHost(r.host),
        port: r.port,
      };
      if (r.kind === 'ok' && r.fingerprint) out.fingerprint = r.fingerprint; // never the key line: the pin comes from the vault's answer
      return out;
    },
    saveSftp: (ep) =>
      serverConfig.writeSftpEndpoint(
        dir,
        { host: hostName.toAsciiHost(ep && ep.host), port: ep && ep.port },
        serverConfig.readServerOrigin(dir),
      ),
    registration: {
      probe: dev.probe,
      readStatus: dev.readStatus,
      forget: dev.forget,
      register: dev.register,
    },
    grantVault: dev.grantVault,
    addPending: (vaultId) => devicePending.addPending(safeStorage, dir, vaultId),
    enable: {
      listVaults: base.listVaults,
      someExcluded: () => lastSomeExcluded,
      configuredFolder: (vaultId) => {
        try {
          const e = storedConfig().find((x) => x.vaultId === vaultId);
          return (e && e.localFolder) || null;
        } catch {
          return null;
        }
      },
      vaultHasPassword: (vaultId) => vaultRequiresPassword(vaultId),
      resolveReal: base.resolveReal,
      classifyCtx: base.classifyCtx,
      inspectFolderSharing: base.inspectFolderSharing,
      makePrivate: base.makePrivate,
      isNonEmptyDir: base.isNonEmptyDir,
      ensureFolder: base.ensureFolder,
      markFolder: base.markFolder,
      // Without these three the flow skips the "this folder was already used for a sync" question altogether.
      readMarker: base.readMarker,
      knownFolderFor: base.knownFolderFor,
      vaultNameFor: base.vaultNameFor,
      save: base.save,
    },
    pickFolderNative: async () => {
      const res = await dialog.showOpenDialog(win, {
        title: 'Choose a folder to sync into',
        properties: ['openDirectory', 'createDirectory'],
      });
      return res.canceled || !res.filePaths || !res.filePaths[0] ? null : res.filePaths[0];
    },
    consentNotes: ({ vaultId, folder }) => {
      let priorFolder: string | null = null;
      try {
        const prior = storedConfig().find((e) => e.vaultId === vaultId);
        if (prior && prior.localFolder && prior.localFolder !== folder)
          priorFolder = prior.localFolder;
      } catch {
        priorFolder = null;
      }
      // Windows does not enforce owner-only folder permissions, so a folder outside the user profile can be readable
      // by other local accounts; the consent says so for such a target.
      const outsideProfile =
        process.platform === 'win32' && !syncConfig.isWithin(folder, home, caseInsensitive);
      return { priorFolder, outsideProfile };
    },
    cloudServiceName: (folder) => enableCopy.cloudServiceName(folder),
    copy: {
      refuse: (reason) => enableCopy.refuseMessage(reason),
      cloud: (service) => enableCopy.cloudWarnMessage(service),
      consent: (vaultName, folder, o) => enableCopy.consentMessage(vaultName, folder, o),
      deviceOutcome: (r, ctx) => enableCopy.deviceOutcomeCopy(r, ctx).message,
    },
    afterSave: () => {
      try {
        if (appState.syncHub) appState.syncHub.setVaults(storedConfig().map((e) => e.vaultId));
      } catch {
        /* config unreadable */
      }
      refreshTray();
      notifyManageChanged();
      // Kick the first sync right away instead of leaving the freshly-enabled vault at "set up - not running yet"
      // until the next routine tick. Via tickSync so the run-state snapshot is refreshed with the new id list first.
      void tickSync();
    },
    onIdentityChanged: () => {
      reflect();
      notifyManageChanged();
    },
  };
}
