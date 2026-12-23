/*
 * Functional check (run under Electron, not part of `npm test`): in the real vault page, with the real preload, the
 * shell's notices script hands a vault call event to main through dockvault.vault.notice, and main's gate takes it
 * only from the main window's page. Main records what arrives instead of showing an OS notice.
 * Writes .local/vault-notices-check.json.
 *
 *   npm run build && node_modules/electron/dist/electron.exe test/main/views/vault-notices-check.mts
 *
 * Rows:
 *   - page-loaded-the-script   the vault page asked for /__dv_notices__.js
 *   - main-window-reaches-main a vault call event in the main window arrives in main, through the gate, as a notice
 *   - other-window-is-refused  the same event in another window arrives but fails the gate
 *   - page-says-in-call        a call starting and ending in the main window's page reaches main, through the gate,
 *                              as dockvault.vault.inCall(true) and then (false), on the page's regular look
 */

import { app, BrowserWindow, ipcMain, session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ORIGIN } from '#built/main/core/config.js';
import schemeMod from '#built/main/network/scheme.js';
import { buildCsp } from '#built/main/security/csp.js';
import {
  isVaultPageSender,
  readNotice,
  NOTICES_PATH,
  IN_CALL_CHECK_MS,
} from '#built/main/views/vault-notices.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const STATIC_ROOT = path.join(ROOT, 'vendor', 'vault', 'static');
const PRELOAD = path.join(ROOT, 'built', 'preload', 'index.js');
const RESULT = path.join(ROOT, '.local', 'vault-notices-check.json');
const PARTITION = 'vault-notices-check';
const CALL = '11111111-2222-3333-4444-555555555555';

type Row = { name: string; ok: boolean; saw: unknown };
const out: { rows: Row[]; ok?: boolean; fatal?: string } = { rows: [] };
const row = (name: string, ok: boolean, saw: unknown) => out.rows.push({ name, ok, saw });

app.disableHardwareAcceleration();
schemeMod.registerPrivileged();
app.on('window-all-closed', () => {});
const watchdog = setTimeout(() => {
  out.fatal = 'watchdog';
  dump();
  app.exit(3);
}, 60000);
function dump() {
  fs.mkdirSync(path.dirname(RESULT), { recursive: true });
  fs.writeFileSync(RESULT, JSON.stringify(out, null, 2));
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

app
  .whenReady()
  .then(async () => {
    const ses = session.fromPartition(PARTITION);
    const asked: string[] = [];
    ses.webRequest.onBeforeRequest({ urls: [`${APP_ORIGIN}/*`] }, (d, cb) => {
      asked.push(new URL(d.url).pathname);
      cb({});
    });
    schemeMod.installHandler(STATIC_ROOT, buildCsp(), () => null, ses);
    const prefs = {
      partition: PARTITION,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: PRELOAD,
    };
    let main: BrowserWindow | null = null;
    const got: { gate: boolean; notice: unknown }[] = [];
    ipcMain.handle('dockvault:vault.notice', (e, n: unknown) => {
      got.push({
        gate: isVaultPageSender(e, {
          webContents: main ? main.webContents : null,
          appOrigin: APP_ORIGIN,
        }),
        notice: readNotice(n),
      });
      return false;
    });
    const calls: { gate: boolean; active: unknown }[] = [];
    ipcMain.handle('dockvault:vault.in-call', (e, active: unknown) => {
      calls.push({
        gate: isVaultPageSender(e, {
          webContents: main ? main.webContents : null,
          appOrigin: APP_ORIGIN,
        }),
        active,
      });
      return false;
    });

    main = new BrowserWindow({ show: false, webPreferences: prefs });
    await main.loadURL(`${APP_ORIGIN}/`);
    row(
      'page-loaded-the-script',
      asked.includes(NOTICES_PATH),
      asked.filter((p) => p.startsWith('/__dv')),
    );

    const fire = `window.dispatchEvent(new CustomEvent('dockvault:call', { detail: { call_event: 'answered', call_id: '${CALL}' } })); true;`;
    await main.webContents.executeJavaScript(fire, true);
    await wait(500);
    const first = got.shift();
    row(
      'main-window-reaches-main',
      !!first &&
        first.gate === true &&
        (first.notice as { kind?: string } | null)?.kind === 'call-over',
      first ?? null,
    );

    const other = new BrowserWindow({ show: false, webPreferences: prefs });
    await other.loadURL(`${APP_ORIGIN}/`);
    await other.webContents.executeJavaScript(fire, true);
    await wait(500);
    const second = got.shift();
    row('other-window-is-refused', !!second && second.gate === false, second ?? null);
    other.destroy();

    // The vault's own Calls object, made to say it is in a call and then not; the page's regular look tells main.
    const setCall = (v: boolean) =>
      main?.webContents.executeJavaScript(`window.Calls.inCall = () => ${v}; true;`, true);
    await setCall(true);
    await wait(IN_CALL_CHECK_MS + 700);
    await setCall(false);
    await wait(IN_CALL_CHECK_MS + 700);
    row(
      'page-says-in-call',
      calls.length === 2 &&
        calls.every((c) => c.gate === true) &&
        calls[0]?.active === true &&
        calls[1]?.active === false,
      calls,
    );
    main.destroy();

    out.ok = out.rows.length === 4 && out.rows.every((r) => r.ok);
    clearTimeout(watchdog);
    dump();
    app.exit(out.ok ? 0 : 1);
  })
  .catch((e) => {
    out.fatal = e instanceof Error ? String(e.stack) : JSON.stringify(e);
    dump();
    app.exit(2);
  });
