/*
 * Functional check (run under Electron, not part of `npm test`): the real vault page, served by the real scheme
 * handler under the real session rules, reaches the server's live socket and may use the microphone and the
 * camera for calls, and nothing else gets them. Chromium's fake devices stand in for real ones. A small local
 * server stands in for the vault's socket. Writes .local/live-call-check.json.
 *
 *   npm run build && node_modules/electron/dist/electron.exe test/main/network/live-call-check.mts
 *
 * Rows:
 *   - page-loaded-the-script   the vault page runs the shell's script before its own (window.WebSocket moved)
 *   - monitor-reaches-server   the page's ws://app/ws/monitor opens at the server's /ws/monitor
 *   - other-socket-cancelled   any other socket at the app host still fails at once
 *   - call-gets-mic-and-camera getUserMedia({audio, video}) in the vault page succeeds
 *   - frame-is-refused         the same request from a frame inside the page is refused
 *   - screen-is-refused        getDisplayMedia is refused (no picker in the app yet)
 *   - other-window-is-refused  the vault page in another window of the same session is refused
 *   - page-offers-call-api     the vault page has Calls and GroupCalls, and the shell's in-call and end
 *                              scripts run against them (call-guard.ts)
 *
 * With a real server (npm run test-server) and a token signed in on it, one more row runs against it:
 *   - real-server-says-connected  the page's socket reaches that server, signs in, and is answered "connected"
 *
 *   DOCKVAULT_CHECK_SERVER=http://localhost:8200 DOCKVAULT_CHECK_TOKEN=<access token> \
 *     node_modules/electron/dist/electron.exe test/main/network/live-call-check.mts
 */

import { app, BrowserWindow, session } from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { APP_ORIGIN } from '#built/main/core/config.js';
import schemeMod from '#built/main/network/scheme.js';
import { buildCsp } from '#built/main/security/csp.js';
import { socketOrigin } from '#built/main/network/live-socket.js';
import { hardenSession } from '#built/main/security/session-hardening.js';
import { IN_CALL_JS, END_CALLS_JS } from '#built/main/core/call-guard.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const STATIC_ROOT = path.join(ROOT, 'vendor', 'vault', 'static');
const RESULT = path.join(ROOT, '.local', 'live-call-check.json');
const PARTITION = 'live-call-check';

type Row = { name: string; ok: boolean; saw: unknown };
const out: { rows: Row[]; ok?: boolean; fatal?: string } = { rows: [] };
const row = (name: string, ok: boolean, saw: unknown) => out.rows.push({ name, ok, saw });

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('use-fake-device-for-media-stream'); // devices only; the permission rules still decide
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

// The vault's socket, as far as a handshake: it records where each socket arrived.
const upgrades: string[] = [];
const server = http.createServer((_req, res) => {
  res.statusCode = 404;
  res.end();
});
server.on('upgrade', (req, sock) => {
  upgrades.push(String(req.url));
  const accept = crypto
    .createHash('sha1')
    .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  sock.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
});

// Run a promise in the page and return what it settled with.
const inPage = (win: BrowserWindow, body: string) =>
  win.webContents.executeJavaScript(`(async () => { ${body} })()`, true);

const MEDIA = `try {
  const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
  const kinds = s.getTracks().map((t) => t.kind).sort().join(',');
  s.getTracks().forEach((t) => t.stop());
  return 'granted:' + kinds;
} catch (e) { return 'refused:' + (e && e.name); }`;

app
  .whenReady()
  .then(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ses = session.fromPartition(PARTITION);
    let main: BrowserWindow | null = null;
    hardenSession(ses, () => (main && !main.isDestroyed() ? main.webContents : null));
    schemeMod.installHandler(
      STATIC_ROOT,
      () => buildCsp({ serverWssOrigin: socketOrigin(origin) }),
      () => origin,
      ses,
    );
    const prefs = { partition: PARTITION, contextIsolation: true, sandbox: true };
    main = new BrowserWindow({ show: false, webPreferences: prefs });
    await main.loadURL(`${APP_ORIGIN}/`);

    const moved = await inPage(main, `return String(window.WebSocket).includes('routed');`);
    row('page-loaded-the-script', moved === true, moved);

    const socket = (url: string) => `return await new Promise((done) => {
      const t0 = Date.now(); const ws = new WebSocket(${JSON.stringify(url)});
      ws.onopen = () => { ws.close(); done('open'); };
      ws.onerror = () => done('error after ' + (Date.now() - t0) + 'ms');
      setTimeout(() => done('timeout'), 5000);
    });`;
    const monitor = await inPage(main, socket('ws://app/ws/monitor'));
    row('monitor-reaches-server', monitor === 'open' && upgrades.includes('/ws/monitor'), {
      monitor,
      upgrades: [...upgrades],
    });
    const other = await inPage(main, socket('ws://app/ws/other'));
    row(
      'other-socket-cancelled',
      typeof other === 'string' && other.startsWith('error') && !upgrades.includes('/ws/other'),
      other,
    );

    const media = await inPage(main, MEDIA);
    row('call-gets-mic-and-camera', media === 'granted:audio,video', media);

    // A same-origin frame that the page's own policy lets use the devices: only the shell's rules can refuse it.
    const framed = await inPage(
      main,
      `const f = document.createElement('iframe');
      f.allow = 'camera *; microphone *';
      document.body.appendChild(f); // about:blank: the page's own origin, in a frame of its own
      try {
        const s = await f.contentWindow.navigator.mediaDevices.getUserMedia({ audio: true, video: true });
        s.getTracks().forEach((t) => t.stop());
        return 'granted';
      } catch (e) { return 'refused:' + (e && e.name); }`,
    );
    row('frame-is-refused', typeof framed === 'string' && framed.startsWith('refused'), framed);

    const screen = await inPage(
      main,
      `try { const s = await navigator.mediaDevices.getDisplayMedia({ video: true });
        s.getTracks().forEach((t) => t.stop()); return 'granted'; }
      catch (e) { return 'refused:' + (e && e.name); }`,
    );
    row('screen-is-refused', typeof screen === 'string' && screen.startsWith('refused'), screen);

    const api = await inPage(
      main,
      `return ['Calls', 'GroupCalls'].map((n) => typeof window[n] === 'object' && typeof window[n].inCall === 'function' && typeof window[n].end === 'function');`,
    );
    const inCall = await main.webContents.executeJavaScript(IN_CALL_JS, true);
    const ended = await main.webContents.executeJavaScript(END_CALLS_JS, true);
    row(
      'page-offers-call-api',
      JSON.stringify(api) === '[true,true]' && inCall === false && ended === true,
      { api, inCall, ended },
    );

    const other2 = new BrowserWindow({ show: false, webPreferences: prefs });
    await other2.loadURL(`${APP_ORIGIN}/`);
    const otherMedia = await inPage(other2, MEDIA);
    row(
      'other-window-is-refused',
      typeof otherMedia === 'string' && otherMedia.startsWith('refused'),
      otherMedia,
    );
    other2.destroy();
    main.destroy();

    const realServer = process.env.DOCKVAULT_CHECK_SERVER;
    const token = process.env.DOCKVAULT_CHECK_TOKEN;
    if (realServer && token) {
      const realSes = session.fromPartition(`${PARTITION}-real`);
      let real: BrowserWindow | null = null;
      hardenSession(realSes, () => (real && !real.isDestroyed() ? real.webContents : null));
      schemeMod.installHandler(
        STATIC_ROOT,
        () => buildCsp({ serverWssOrigin: socketOrigin(realServer) }),
        () => realServer,
        realSes,
      );
      real = new BrowserWindow({
        show: false,
        webPreferences: { ...prefs, partition: `${PARTITION}-real` },
      });
      await real.loadURL(`${APP_ORIGIN}/`);
      const said = await inPage(
        real,
        `return await new Promise((done) => {
          const ws = new WebSocket('ws://app/ws/monitor');
          ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: ${JSON.stringify(token)} }));
          ws.onmessage = (e) => { let f = null; try { f = JSON.parse(e.data); } catch (_) {}
            if (f && f.type === 'connected') { ws.close(); done('connected'); } };
          ws.onerror = () => done('error');
          ws.onclose = (e) => done('closed ' + e.code);
          setTimeout(() => done('timeout'), 10000);
        });`,
      );
      row('real-server-says-connected', said === 'connected', said);
      real.destroy();
    }

    out.ok = out.rows.length === (realServer && token ? 9 : 8) && out.rows.every((r) => r.ok);
    clearTimeout(watchdog);
    dump();
    server.close();
    app.exit(out.ok ? 0 : 1);
  })
  .catch((e) => {
    out.fatal = e instanceof Error ? String(e.stack) : JSON.stringify(e);
    dump();
    app.exit(2);
  });
