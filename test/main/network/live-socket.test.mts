/*
 * The vault page's live socket goes to the configured server, and nothing else moves.
 *
 * Chat, calls and the Activity page need the server's live socket. The page asks for it at its own origin,
 * where a custom scheme cannot carry one, so the shell loads a small script first that points that one address
 * at the server. These tests run that script against a stand-in WebSocket, and drive the scheme handler that
 * serves it and the vault page that loads it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import {
  LIVE_SOCKET_PATH,
  liveSocketScript,
  socketOrigin,
  withLiveSocket,
} from '#built/main/network/live-socket.js';
import { buildCsp } from '#built/main/security/csp.js';

const require = createRequire(import.meta.url);
require.cache[require.resolve('electron')] = {
  id: 'electron',
  filename: 'electron',
  loaded: true,
  exports: { protocol: { registerSchemesAsPrivileged: () => {} }, net: {} },
} as unknown as NodeJS.Module;
const proxy = require('#built/main/network/proxy.js');
const scheme = require('#built/main/network/scheme.js');

const STATIC_ROOT = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'vendor',
  'vault',
  'static',
);
const SERVER = 'https://vault.example.com';

// Run the script in a page at the app origin whose WebSocket records what it was asked to open.
function page(serverOrigin: string | null) {
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    url: string;
    protocols: unknown;
    constructor(url: string, protocols?: unknown) {
      this.url = String(url);
      this.protocols = protocols;
    }
  }
  const window: { WebSocket: unknown } = { WebSocket: FakeSocket };
  const ctx = vm.createContext({
    window,
    location: { href: 'dockvault://app/', host: 'app' },
    URL,
  });
  vm.runInContext(liveSocketScript(serverOrigin), ctx);
  const open = (url: string, protocols?: unknown) => {
    const Ctor = window.WebSocket as new (u: string, p?: unknown) => FakeSocket;
    return protocols === undefined ? new Ctor(url) : new Ctor(url, protocols);
  };
  return { window, FakeSocket, open };
}

test('the server origin gives its socket origin: wss for https, ws for a loopback http, and nothing else', () => {
  assert.equal(socketOrigin('https://vault.example.com'), 'wss://vault.example.com');
  assert.equal(socketOrigin('https://vault.example.com:8443'), 'wss://vault.example.com:8443');
  assert.equal(socketOrigin('http://localhost:8000'), 'ws://localhost:8000');
  for (const none of [null, undefined, '', 'not a url', 'ftp://vault.example.com'])
    assert.equal(socketOrigin(none), null, String(none));
});

test("the page's own live socket goes to the server's", () => {
  const { open, FakeSocket } = page(SERVER);
  const ws = open('ws://app/ws/monitor');
  assert.equal(ws.url, 'wss://vault.example.com/ws/monitor');
  assert.ok(ws instanceof FakeSocket, 'still the browser socket');
  assert.equal(open('wss://app/ws/monitor').url, 'wss://vault.example.com/ws/monitor');
  assert.deepEqual(open('ws://app/ws/monitor', ['p']).protocols, ['p'], 'protocols pass through');
});

test('every other address is opened as asked', () => {
  const { open } = page(SERVER);
  for (const url of [
    'ws://app/ws/other',
    'ws://app/ws/monitor?x=1',
    'ws://elsewhere.example/ws/monitor',
    'wss://vault.example.com/ws/monitor',
    'not a url',
  ])
    assert.equal(open(url).url, url);
});

test('with no server configured the script changes nothing', () => {
  const { window, FakeSocket } = page(null);
  assert.equal(window.WebSocket, FakeSocket);
});

test('the script is loaded first in the head of the vault page, before any of its own scripts', () => {
  const html = fs.readFileSync(path.join(STATIC_ROOT, 'index.html'), 'utf8');
  const out = withLiveSocket(html);
  const ours = out.indexOf(`<script src="${LIVE_SOCKET_PATH}"></script>`);
  assert.ok(ours > 0, 'the script tag is there');
  assert.ok(ours > out.search(/<head\b[^>]*>/i), 'inside <head>');
  assert.equal(out.search(/<script\b/i), ours, 'and before every other script');
  assert.equal(
    out.replace(`<script src="${LIVE_SOCKET_PATH}"></script>`, ''),
    html,
    'nothing else changed',
  );
  assert.equal(withLiveSocket('<p>no head</p>'), '<p>no head</p>');
});

test('the policy names the server socket origin exactly, never a bare scheme', () => {
  const csp = buildCsp({ serverWssOrigin: socketOrigin(SERVER) });
  assert.match(csp, /(^|; )connect-src 'self' wss:\/\/vault\.example\.com(;|$)/);
  assert.match(buildCsp({ serverWssOrigin: socketOrigin(null) }), /(^|; )connect-src 'self'(;|$)/);
});

// The scheme handler as installed on a session, with the server origin and the policy as main gives them.
function handler(origin: string | null) {
  let fn = null as ((req: Request) => Promise<Response> | Response) | null;
  scheme.installHandler(
    STATIC_ROOT,
    () => buildCsp({ serverWssOrigin: socketOrigin(origin) }),
    () => origin,
    {
      protocol: {
        handle: (_s, h) => {
          fn = h;
        },
      },
    },
  );
  if (!fn) throw new Error('no handler was installed');
  return fn;
}

test('the scheme serves the script for the configured server, never forwarded and never as a worker', async () => {
  const forwarded: string[] = [];
  const real = proxy.proxyRequest;
  proxy.proxyRequest = async (req: Request) => {
    forwarded.push(new URL(req.url).pathname);
    return new Response('from server');
  };
  try {
    const h = handler(SERVER);
    const res = await h(new Request(`dockvault://app${LIVE_SOCKET_PATH}`));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/javascript/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(await res.text(), liveSocketScript(SERVER));
    const asWorker = await h(
      new Request(`dockvault://app${LIVE_SOCKET_PATH}`, {
        headers: { 'service-worker': 'script' },
      }),
    );
    assert.equal(asWorker.status, 404, 'it can never become a service worker');
    assert.deepEqual(forwarded, []);
  } finally {
    proxy.proxyRequest = real;
  }
});

test('the vault page comes with the script and a policy that lets it reach the server socket', async () => {
  for (const at of ['/', '/index.html']) {
    const res = await handler(SERVER)(new Request(`dockvault://app${at}`));
    const body = await res.text();
    assert.ok(body.includes(`<script src="${LIVE_SOCKET_PATH}"></script>`), at);
    const notices = body.indexOf('<script src="/__dv_notices__.js"></script>');
    assert.ok(
      notices > body.indexOf(LIVE_SOCKET_PATH),
      `${at}: the notices script follows the live socket's`,
    );
    assert.equal(
      body.search(/<script\b/i),
      body.indexOf(`<script src="${LIVE_SOCKET_PATH}"`),
      'which is first',
    );
    assert.match(
      res.headers.get('content-security-policy') ?? '',
      /connect-src 'self' wss:\/\/vault\.example\.com/,
    );
  }
  const none = await handler(null)(new Request('dockvault://app/'));
  assert.match(none.headers.get('content-security-policy') ?? '', /(^|; )connect-src 'self'(;|$)/);
});
