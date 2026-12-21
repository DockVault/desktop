/*
 * Functional check (run under Electron, not part of `npm test`): the enable-sync flow and its store
 * work end to end against the REAL OS secret store, and the read-only preload surface is present.
 *
 * The native dialogs cannot be clicked in a headless run, so the picker/consent callbacks are
 * stubbed here (their branch logic is unit-tested separately); everything else is real — the flow
 * derives the remote from the vault, creates the folder owner-only, and persists a credential-free
 * record through the actual safeStorage-wrapped store, which then round-trips. A renderer with the
 * real preload is checked for the observe-only sync surface.
 * Writes .local/sync-enable-check.json.
 *
 *   node_modules/electron/dist/electron.exe test/main/sync/sync-enable-check.mts
 */

import { app, BrowserWindow, session, safeStorage } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_ORIGIN } from '#built/main/core/config.js';
import schemeMod from '#built/main/network/scheme.js';
import { buildCsp } from '#built/main/security/csp.js';
import syncEnable from '#built/main/sync/sync-enable.js';
import type { EnableFlowIo } from '#built/main/sync/sync-enable.js';
import type { SyncConfigEntry } from '#built/main/sync/sync-config.js';
import syncConfig from '#built/main/sync/sync-config.js';
import store from '#built/main/sync/sync-config-store.js';

const STATIC_ROOT = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'vendor',
  'vault',
  'static',
);
const PRELOAD = path.join(import.meta.dirname, '..', '..', '..', 'built', 'preload', 'index.js');
const RESULT = path.join(import.meta.dirname, '..', '..', '..', '.local', 'sync-enable-check.json');
const PARTITION = 'dockvault-ui';
const FORBIDDEN = [
  'password',
  'hostKeys',
  'credential',
  'token',
  'obscured',
  'expiresAt',
  'secret',
];
const out: {
  flow?: unknown;
  remoteDerived?: boolean;
  folderExists?: boolean;
  nativeResolved?: boolean;
  noShortName?: boolean;
  encAvailable?: boolean;
  wrappedMatchesStore?: boolean;
  roundTrip?: boolean;
  storeCredFree?: boolean;
  perms?: string;
  permsOk?: boolean;
  hasStatus?: boolean;
  hasOnStatus?: boolean;
  noSetup?: boolean;
  noList?: boolean;
  ok?: boolean;
  fatal?: string;
} = {};

app.disableHardwareAcceleration();
schemeMod.registerPrivileged();
app.on('window-all-closed', () => {});
const watchdog = setTimeout(() => {
  dump();
  app.exit(3);
}, 30000);
function dump() {
  try {
    fs.mkdirSync(path.dirname(RESULT), { recursive: true });
    fs.writeFileSync(RESULT, JSON.stringify(out, null, 2));
  } catch {
    /* best-effort */
  }
}

app
  .whenReady()
  .then(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-enable-check-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-enable-home-'));
    const target = path.join(home, 'Vaults', 'Marketing');
    // Create the target BEFORE the flow so resolveReal's realpathSync.native actually canonicalizes an
    // existing path (a native resolver returns nothing for a missing dir). The temp path here carries an
    // 8.3 short-name segment (a "NAME~1"-style component) that .native expands — the observable proof it ran.
    fs.mkdirSync(target, { recursive: true });

    // Drive the REAL flow with stubbed dialogs; everything else (fs, store, derivation) is real.
    const io: EnableFlowIo = {
      listVaults: async () => [{ vaultId: 'v1', vaultName: 'Marketing' }],
      pickVault: async (vs) => vs[0],
      pickFolder: async () => target,
      // Exercise the SAME resolver the app ships (realpathSync.native), so the check covers the win32
      // short-name / casing canonicalization that plain realpathSync would not.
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
      classifyCtx: () => ({
        home,
        userData: dir,
        refuseRoots: syncConfig.platformRefuseRoots(process.platform, process.env),
        existingFolders: store.loadConfig(safeStorage, dir).map((e) => e.localFolder),
      }),
      confirmCloud: async () => true,
      confirmConsent: async () => true,
      ensureFolder: (p) => {
        fs.mkdirSync(p, { recursive: true, mode: 0o700 });
        try {
          fs.chmodSync(p, 0o700);
        } catch {
          /* best-effort */
        }
      },
      onRefuse: async () => {},
      confirmMakePrivate: async () => 'cancel', // never reached: no folder-sharing inspector is supplied
      save: (entry) => {
        store.saveConfig(
          safeStorage,
          dir,
          syncConfig.upsertEntry(store.loadConfig(safeStorage, dir), entry),
        );
      },
    };

    const r = await syncEnable.runEnableFlow(io);
    const entry = (r as { entry?: SyncConfigEntry }).entry;
    out.flow = r;
    out.remoteDerived = !!(entry && entry.remotePath === 'Marketing'); // from the vault, not the folder
    out.folderExists = fs.existsSync(target);
    // residual-#3 observable consequence: the STORED path equals the native-canonical form (so .native
    // actually ran — a path.resolve fallback would keep the 8.3 short name and differ), and no ~N remains.
    out.nativeResolved = !!(entry && entry.localFolder === fs.realpathSync.native(target));
    out.noShortName = !!(entry && !/~\d/.test(entry.localFolder));
    out.encAvailable = safeStorage.isEncryptionAvailable();
    const onDisk = JSON.parse(fs.readFileSync(store.configPath(dir), 'utf8'));
    out.wrappedMatchesStore = onDisk.enc === out.encAvailable; // encrypted iff the OS store is available
    const loaded = store.loadConfig(safeStorage, dir);
    out.roundTrip =
      loaded.length === 1 && loaded[0].vaultId === 'v1' && loaded[0].remotePath === 'Marketing';
    out.storeCredFree = FORBIDDEN.every((k) => !JSON.stringify(loaded).includes(k));
    // POSIX honours the folder mode; assert 0700 there, and just that it exists on Windows.
    out.perms =
      process.platform === 'win32' ? 'n/a-win32' : (fs.statSync(target).mode & 0o777).toString(8);
    out.permsOk =
      process.platform === 'win32'
        ? out.folderExists
        : (fs.statSync(target).mode & 0o777) === 0o700;

    // The renderer surface is OBSERVE-ONLY: sync.status + sync.onStatus exist; there is NO renderer
    // initiator or list (enabling/stopping is main-side only), so a page cannot start the native flow.
    const ses = session.fromPartition(PARTITION);
    schemeMod.installHandler(STATIC_ROOT, buildCsp(), () => null, ses);
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        partition: PARTITION,
        preload: PRELOAD,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    await win.loadURL(`${APP_ORIGIN}${schemeMod.SEED_PATH}`);
    out.hasStatus = await win.webContents.executeJavaScript(
      `typeof window.dockvault?.sync?.status === 'function'`,
      true,
    );
    out.hasOnStatus = await win.webContents.executeJavaScript(
      `typeof window.dockvault?.sync?.onStatus === 'function'`,
      true,
    );
    out.noSetup = await win.webContents.executeJavaScript(
      `typeof window.dockvault?.sync?.setup === 'undefined'`,
      true,
    );
    out.noList = await win.webContents.executeJavaScript(
      `typeof window.dockvault?.sync?.list === 'undefined'`,
      true,
    );
    win.destroy();

    try {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }

    out.ok = !!(
      r.enabled &&
      out.remoteDerived &&
      out.folderExists &&
      out.wrappedMatchesStore &&
      out.roundTrip &&
      out.storeCredFree &&
      out.permsOk &&
      out.hasStatus &&
      out.hasOnStatus &&
      out.noSetup &&
      out.noList &&
      out.nativeResolved &&
      out.noShortName
    );
    clearTimeout(watchdog);
    dump();
    app.quit();
  })
  .catch((e) => {
    out.fatal = String((e && e.stack) || e);
    dump();
    app.exit(2);
  });
