/*
 * The vault page's live connection, pointed at the configured server.
 *
 * The bundled interface opens its live socket at its own origin (`ws://app/ws/monitor` over the app scheme),
 * where nothing answers: a custom scheme cannot carry a WebSocket, and neither Chromium nor Electron follows a
 * redirect of one. Chat, calls and the Activity page need that socket, so the shell gives the page one small
 * script of its own, loaded first in <head>: it points that one address at the server's own socket. Every
 * other address the page opens is left as it is, and the content policy names the server's socket origin
 * exactly, so nothing else can be reached through it.
 *
 * The socket carries no cookie and needs none: the page signs in with its token in the first message, and the
 * server checks it there.
 */

/** Where the vault page asks for the script, on its own origin. */
export const LIVE_SOCKET_PATH = '/__dv_live_socket__.js';
/** The socket's path on the server, as the interface asks for it. */
const MONITOR_PATH = '/ws/monitor';

/** The server's socket origin for a configured server origin (wss for https, ws for a loopback http), or null. */
export function socketOrigin(serverOrigin: string | null | undefined): string | null {
  if (!serverOrigin) return null;
  let u: URL;
  try {
    u = new URL(serverOrigin);
  } catch {
    return null;
  }
  if (u.protocol === 'https:') return `wss://${u.host}`;
  if (u.protocol === 'http:') return `ws://${u.host}`; // server-config allows http only for loopback
  return null;
}

/** The script the page runs first. With no server configured it changes nothing. */
export function liveSocketScript(serverOrigin: string | null | undefined): string {
  const origin = socketOrigin(serverOrigin);
  const target = origin ? origin + MONITOR_PATH : null;
  return `(function () {
  'use strict';
  var target = ${JSON.stringify(target)};
  var Native = window.WebSocket;
  if (!target || typeof Native !== 'function') return;
  // Only the page's own live socket moves; any other address is opened as asked.
  function routed(url) {
    try {
      var u = new URL(String(url), location.href);
      if ((u.protocol === 'ws:' || u.protocol === 'wss:') && u.host === location.host
          && u.pathname === ${JSON.stringify(MONITOR_PATH)} && !u.search && !u.hash) return target;
    } catch (_) { /* not an address: the browser says so */ }
    return url;
  }
  class WebSocket extends Native {
    constructor(url, ...rest) { super(routed(url), ...rest); }
  }
  Object.defineProperty(window, 'WebSocket', { value: WebSocket, writable: true, configurable: true });
})();
`;
}

/** The page with a script of the shell's as the first element of its <head>, or unchanged when it has no <head>. */
export function withHeadScript(html: string, src: string): string {
  const head = /<head\b[^>]*>/i.exec(html);
  if (!head) return html;
  const at = head.index + head[0].length;
  return `${html.slice(0, at)}<script src="${src}"></script>${html.slice(at)}`;
}

/** The vault page with the script loaded first in its <head>, or the page unchanged when it has no <head>. */
export function withLiveSocket(html: string): string {
  return withHeadScript(html, LIVE_SOCKET_PATH);
}
