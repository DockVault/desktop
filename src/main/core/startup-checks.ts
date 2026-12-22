/*
 * The two self-checks a development run can ask for: the headless smoke check and the tray self-test.
 */

import { app, Menu, dialog, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ORIGIN } from './config';
import * as serverConfig from '../network/server-config';
import type { SyncStatus } from '../sync/sync-status-model';
import * as trayPresentation from '../views/tray-presentation';
import type { TooltipOptions } from '../views/tray-presentation';
import * as buildStamp from './build-stamp';
import { appStamp } from './about';
import { appState } from './app-state';
import * as syncConfigStore from '../sync/sync-config-store';
import * as devicePending from '../device/device-pending-grant';
import { SMOKE, TRAY_SELFTEST, SECURE_WEB_PREFERENCES } from './shell-constants';
import { status } from './app-state';
import { messageOf } from './dialogs';
import { DEVICE_UNREADABLE_RESET_THRESHOLD, invalidateMigrationView } from '../device/device-setup';
import { refreshTray, handleMustAct } from '../views/tray';

// The compiled preload really ran, in the sandbox: the page sees the API it exposes, and the window was created
// sandboxed and context-isolated. A preload that requires anything a sandbox does not offer throws before it
// exposes the API, so a page without `window.dockvault` is that failure. The API is read live from the window the
// smoke run opened; sandbox and isolation are read from the frozen preferences every window is created with
// (Electron offers no public way to read them back from a live window). No window, or a probe that throws, fails.
interface PreloadProbe {
  ok: boolean;
  api: boolean;
  sandbox: boolean;
  contextIsolation: boolean;
}
async function probePreload(): Promise<PreloadProbe> {
  const win = appState.mainWindow;
  const failed: PreloadProbe = { ok: false, api: false, sandbox: false, contextIsolation: false };
  if (!win || win.isDestroyed()) return failed;
  try {
    const api =
      (await win.webContents.executeJavaScript(
        "typeof window.dockvault === 'object' && window.dockvault !== null && Object.keys(window.dockvault).length > 0",
        true,
      )) === true;
    const sandbox = SECURE_WEB_PREFERENCES.sandbox === true;
    const contextIsolation = SECURE_WEB_PREFERENCES.contextIsolation === true;
    return { ok: api && sandbox && contextIsolation, api, sandbox, contextIsolation };
  } catch {
    return failed;
  }
}

// ---------------------------------------------------------------------------------------------
export async function finishSmokeIfNeeded(): Promise<void> {
  if (!SMOKE) return;
  // Only once the window loaded: a boot that failed earlier has its own failCode and no page to ask.
  const preload = status.shown ? await probePreload() : null;
  const result = {
    ok: !!status.shown && !status.failCode && !!preload && preload.ok,
    status,
    preload,
    origin: APP_ORIGIN,
    electron: process.versions.electron,
    utc: new Date().toISOString(),
  };
  // DOCKVAULT_SMOKE_RESULT names a file for the result and makes the exit code carry the verdict. A
  // PACKAGED app needs both: its code sits inside app.asar, where the default .local path cannot be
  // written, so without them a packaged smoke run had no way to report a failure (it always exited 0).
  const resultFile = process.env.DOCKVAULT_SMOKE_RESULT;
  let written = false;
  try {
    const file =
      resultFile || path.join(__dirname, '..', '..', '..', '.local', 'shell-smoke-result.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(result, null, 2));
    written = true;
  } catch {
    /* best effort, unless the caller asked for the file: then an unwritten result is a failure */
  }
  appState.isQuitting = true;
  if (resultFile) {
    app.exit(result.ok && written ? 0 : 1);
    return;
  }
  app.quit();
}

// ---------------------------------------------------------------------------------------------
// DOCKVAULT_TRAY_SELFTEST — the autonomous (a)/(b) tray check for the two SILENT merge modes the main process hits
// when the device-sync assembly is brought together with the rest of the app (modelled on DOCKVAULT_SMOKE above):
//   (a) RENDER — a refreshTray that draws the menu WITHOUT the device assembly (the failure a two-argument
//       buildTrayMenu call produces: migration is null, so the migration door, the pending "finish setting up"
//       reminder and the escape-hatch reset offer silently never appear);
//   (b) CLICK  — a drawn menu whose click handlers reference a function the merge deleted (openSyncWizard,
//       resetDeviceIdentity, runDeviceSetupAgain), so the menu draws and the click throws ReferenceError.
// Neither mode lives in Electron's Tray/Menu layer; both live in this module's JavaScript, so an in-module
// check proves them and an OS click adds nothing. State is forced through the EXISTING module seams (the config
// store, the pending-grant store, the migration-support / unreadable-streak module vars) — NO real device
// secret is written: an ABSENT identity keeps the migration door applicable while deviceIdentityStale makes the
// pending reminder live, so the check can neither leak a secret nor forget a real identity. The (b) clicks run
// with the module's own single-flight guard (syncFlowBusy) set, so each device flow returns at its first line —
// no dialog, no network, no forget — while a DELETED function still throws at the click reference BEFORE that
// guard runs, which is exactly the mode (b) must catch.

type RecordRow = (row: string, ok: boolean, note?: string) => void;

// Invoke a captured click handler and record whether it settles without throwing. A function the merge dropped
// throws ReferenceError SYNCHRONOUSLY at the call below — the (b) failure — and is recorded false.
async function settlesNoThrow(name: string, clickFn: unknown, record: RecordRow): Promise<void> {
  if (typeof clickFn !== 'function') {
    record(name, false, 'click handler missing from the drawn menu');
    return;
  }
  try {
    const r = clickFn(); // a dropped-function reference throws HERE, synchronously
    if (r && typeof r.then === 'function') await r; // a returned thenable must also settle without rejecting
    record(name, true);
  } catch (e) {
    record(name, false, messageOf(e));
  }
}

export async function finishTraySelftestIfNeeded(): Promise<void> {
  if (!TRAY_SELFTEST) return;
  // ISOLATION (fail-closed): refuse UNLESS an explicit --user-data-dir override is present, regardless of packaging.
  // An unpackaged run with no override would land on the DEFAULT profile, where the seed replaces the server origin
  // and the whole sync config — so require the override always (it is how every packaged *-check.mts and this check
  // are launched). NEVER a real profile, so it cannot touch a person's data.
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    try {
      console.warn(
        '[dockvault] DOCKVAULT_TRAY_SELFTEST ignored: no --user-data-dir override (refusing to touch a real profile)',
      );
    } catch {
      /* ignore */
    }
    return;
  }
  const rows: { row: string; ok: boolean; note?: string }[] = [];
  const record: RecordRow = (row, ok, note) => {
    rows.push(note === undefined ? { row, ok } : { row, ok, note });
  };
  const dir = app.getPath('userData');
  try {
    const tray = appState.tray;
    if (!tray) {
      record(
        'tray-available',
        false,
        'no system tray in this environment — cannot self-test the tray',
      );
    } else {
      const VAULT = { vaultId: 'selftest-vault', vaultName: 'Self-Test Vault' };
      // Seed the door's, the pending reminder's and the reset offer's inputs through EXISTING seams only.
      // A throwaway server origin is REQUIRED: deviceIdentityLive() (which gates the pending reminder) fails
      // closed to false when no server is configured, so without it the pending row never draws. The `.invalid`
      // TLD never resolves (RFC 6761), and syncFlowBusy (set before the clicks) short-circuits every device
      // flow at its first line anyway, so no request is ever attempted against it.
      const ORIGIN = serverConfig.writeServerOrigin(dir, 'https://tray-selftest.invalid');
      try {
        syncConfigStore.saveConfig(safeStorage, dir, [
          {
            vaultId: VAULT.vaultId,
            vaultName: VAULT.vaultName,
            localFolder: path.join(dir, 'selftest-folder'),
            remotePath: 'selftest',
            enabled: true,
            consented: true,
          },
        ]);
      } catch (e) {
        record('seed-config', false, messageOf(e));
      }
      try {
        devicePending.addPending(safeStorage, dir, VAULT.vaultId);
      } catch (e) {
        record('seed-pending', false, messageOf(e));
      }
      appState.deviceMigrateSupport = { origin: ORIGIN, reason: 'ok' }; // device support 'ok' for THIS origin (matches computeMigration's readServerOrigin)
      appState.deviceIdentityStale = true; // with an origin set, deviceIdentityLive() -> true on an ABSENT identity, so the pending reminder draws
      appState.deviceUnreadableStreak = DEVICE_UNREADABLE_RESET_THRESHOLD; // the escape-hatch reset offer crosses its threshold
      invalidateMigrationView(); // MUST: boot cached an empty pre-seed migration view (2s TTL) — drop it so the door recomputes

      // (a) RENDER — capture the menu refreshTray draws (and the tooltip it sets) WITHOUT changing either.
      const drawn: { menu: Menu | null; tip: string | null } = { menu: null, tip: null };
      const protoSetMenu = tray.setContextMenu,
        protoSetTip = tray.setToolTip;
      tray.setContextMenu = function (m) {
        drawn.menu = m;
        return protoSetMenu.call(tray, m);
      };
      tray.setToolTip = function (s) {
        drawn.tip = s;
        return protoSetTip.call(tray, s);
      };
      try {
        refreshTray();
      } finally {
        Reflect.deleteProperty(tray, 'setContextMenu');
        Reflect.deleteProperty(tray, 'setToolTip');
      }
      const items = drawn.menu && Array.isArray(drawn.menu.items) ? drawn.menu.items : [];
      const labels = items.map((it) => (it && typeof it.label === 'string' ? it.label : ''));
      // The reset + pending EXPECTED strings come from their OWN presentation functions — immune to wording
      // drift, and present in the drawn menu only if refreshTray actually ran the device assembly (mode (a)). The
      // sync door is drawn whenever the hub is up, so its RENDER row only proves the entry exists; its CLICK row
      // below is what catches a deleted openSyncWizard (mode (b)).
      const RESET = trayPresentation.deviceResetItem().label;
      const pendingItems = trayPresentation.pendingSetupItems([VAULT.vaultId], {
        nameById: { [VAULT.vaultId]: VAULT.vaultName },
        wasGranted: () => false,
        alreadyShown: () => false,
      });
      const PENDING = (pendingItems[0] && pendingItems[0].label) || '<<no pending item produced>>';
      const DOOR_PHRASE = 'Set up sync…';
      record(
        'render-sync-door',
        labels.some((l) => l === DOOR_PHRASE),
      );
      record('render-troubleshoot-door', labels.includes('Troubleshoot…'));
      record('render-pending-setup', labels.includes(PENDING));
      record('render-reset-offer', labels.includes(RESET));
      // Which build this is, reachable from the tray. Two rows, because "the item is there" and "the item
      // still does something" fail separately: the label proves the entry is drawn, and its click being a
      // function proves the handler was not dropped. The click is NOT invoked here — its first button copies
      // to the clipboard, and a self-test must not quietly replace what a person had on theirs.
      const about = items.find((it) => it && it.label === 'About DockVault');
      record('render-about', !!about);
      record('about-click-wired', typeof (about && about.click) === 'function');
      // The third row is the LINE, composed here from the app's real metadata read. What it can honestly
      // assert is that the composition produced a well-formed line naming this app at the version Electron
      // says it is running as, and a tail of one of the three shapes there are (a commit and a date, a
      // commit whose date did not survive validation, or no stamp at all). NOT that it names a commit:
      // a self-test run from source is legitimately unstamped, so that would be a row that fails on a
      // healthy app — and "starts with DockVault" would be the opposite mistake, true of every string this
      // can return, stamped or not. Whether a build really names its commit is proved where it can be: the
      // note records the line verbatim, and a run of the PACKAGED app records the stamped one.
      const line = buildStamp.stampLine(appStamp());
      let head: string | null;
      try {
        head = `DockVault ${app.getVersion()} · build `;
      } catch {
        head = null;
      }
      const tail = /· build ([0-9a-f]{7}( · \d{4}-\d{2}-\d{2})?|not stamped)$/;
      record(
        'about-line-well-formed',
        typeof line === 'string' && !!head && line.startsWith(head) && tail.test(line),
        line,
      );
      // tooltip lock-reason path: a paused-locked model + a 'sleep' reason reads the sleep glance. The tooltip's
      // 4th parameter is the lock reason on this branch and an options object on the merged tree, so try the branch
      // shape first and fall back to the object — the assertion then holds on BOTH with no merge-side edit.
      const lockedModel = {
        condition: 'paused',
        state: 'paused',
        reason: 'locked',
        vaults: [],
      } as unknown as SyncStatus;
      const readsSleep = (arg: unknown) => {
        const t = trayPresentation.tooltip(lockedModel, 'locked', '0.0.0', arg as TooltipOptions);
        return typeof t === 'string' && t.includes('paused since sleep');
      };
      record('tooltip-lock-reason', readsSleep('sleep') || readsSleep({ lockReason: 'sleep' }));
      // The tooltip SERVER-truth: with no server in force the glance says so, and it OUTRANKS the lock — tooltip
      // reads the server before every lock and state branch, so even a paused-locked model reads "Not connected"
      // rather than a lock phrase with nothing behind it. The `server` option exists only once the two sides are
      // together, so this assertion cannot be written on either branch alone; it is what the merge owes the check.
      record(
        'tooltip-server-truth',
        trayPresentation.tooltip(lockedModel, 'locked', '0.0.0', { server: { origin: null } }) ===
          'DockVault — Not connected',
      );
      record('refreshtray-set-tooltip', typeof drawn.tip === 'string' && drawn.tip.length > 0);

      // (b) CLICK — the door + reset (and set-up-again) handlers resolve without a dropped-function throw.
      try {
        dialog.showMessageBox = () => Promise.resolve({ response: 0, checkboxChecked: false });
      } catch {
        /* belt-and-suspenders; syncFlowBusy short-circuits before any dialog anyway */
      }
      appState.syncFlowBusy = true; // the module's own single-flight guard: every device flow returns at its first line
      const door = items.find((it) => it && it.label === DOOR_PHRASE);
      const reset = items.find((it) => it && it.label === RESET);
      await settlesNoThrow('click-sync-door', door && door.click, record);
      await settlesNoThrow('click-reset-offer', reset && reset.click, record);
      await settlesNoThrow(
        'click-set-up-again',
        () => handleMustAct({ kind: 'set-up-again' }),
        record,
      );
    }
  } catch (e) {
    record('selftest-harness', false, messageOf(e));
  }
  const ok = rows.every((r) => r.ok !== false); // a null row (a documented re-merge fold) does not fail the run
  // The rows, not just the exit code: which row failed is the whole value of the check. The usual place is
  // the repo's .local, which exists for an unpackaged run — but in a PACKAGED run __dirname is inside the app
  // archive, so that write cannot land and the check silently degrades to a bare exit code exactly where the
  // artifact is most worth checking. Fall back to the throwaway data folder this run was given, which is
  // always writable (the self-test refuses to run without an explicit --user-data-dir).
  const written: string[] = [];
  for (const outDir of [path.join(__dirname, '..', '..', '..', '.local'), dir]) {
    try {
      fs.mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, 'tray-selftest.json');
      fs.writeFileSync(file, JSON.stringify({ ok, rows }, null, 2));
      written.push(file);
      break;
    } catch {
      /* try the next place */
    }
  }
  try {
    console.warn(
      `[dockvault] tray self-test ${ok ? 'PASS' : 'FAIL'}${written.length ? ` -> ${written[0]}` : ' (rows could not be written anywhere)'}`,
    );
  } catch {
    /* ignore */
  }
  // Tear the background workers down EXPLICITLY, then app.exit() with the REAL code. Two facts force this shape:
  // app.exit() skips the before-quit handler (:162) that stops the daemon, so its rclone child would be orphaned;
  // but app.quit() does NOT honour process.exitCode (it exits 0 regardless), which would make this check vacuously
  // green on failure. So stop the daemon and auto-lock here as before-quit would, then app.exit(ok ? 0 : 1) so the
  // exit code is the true pass/fail.
  try {
    if (appState.autoLock) appState.autoLock.stop();
  } catch {
    /* best-effort */
  }
  try {
    if (appState.daemon) appState.daemon.stop();
  } catch {
    /* best-effort */
  }
  app.exit(ok ? 0 : 1);
}
