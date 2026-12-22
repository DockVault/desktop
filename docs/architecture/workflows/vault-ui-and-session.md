# The vault interface and the account session

[Back to the architecture overview](../README.md)

## What the person sees

The main window shows the vault's own web interface, the same one the server serves in a browser. The
person signs in there, browses files and works with zero-knowledge vaults, which are encrypted and
decrypted inside the window. After a restart the person is still signed in. Signing out in the window
also stops sync from using the account.

The server versions this needs, and what differs from a browser, are in the
[README](../../../README.md#server-requirements).

## Where it starts

`showOrCreateWindow` in `src/main/core/main-window.ts`, called from `boot()`, from the tray's "Open
DockVault", from `second-instance` and from `activate`.

## Control flow

### Opening the window

1. `showOrCreateWindow` reuses the window in `appState.mainWindow` when it exists and shows it.
2. Otherwise it creates a `BrowserWindow` on the `UI_PARTITION` session with the preload script,
   `contextIsolation`, `sandbox` and no Node integration.
3. It refuses every popup, and blocks navigation away from `dockvault://app` and to the shell pages.
4. It picks what to load:
   - a failed boot self-test loads the failure page through `loadFailInto`
   - no saved server, or `appState.setupMode === 'change'`, loads the server setup page. See
     [server setup](server-setup.md)
   - otherwise `seedRestoredSession`, then `dockvault://app/`
5. After the load it runs the renderer probe (`selftest.rendererProbeExpression`). The probe checks that
   the page is a secure context and that Web Crypto decrypts and encrypts a known answer with AES-GCM and
   makes a P-384 key. A failed probe loads the failure page. Otherwise the window shows, and
   `wireCloseToTray` and `wireBoundsPersistence` hook the close button and the window size.
6. `pushLockState` tells the page the current lock state, so a new window never assumes it is unlocked.

### Serving `dockvault://app`

The responder that `schemeMod.installHandler` registers in `src/main/network/scheme.ts` answers every
request from the window, in this order:

1. The download worker path serves `js/download-sw.js` with the headers a service worker needs. Any
   other request for a service worker script is refused.
2. `LIVE_SOCKET_PATH` (`/__dv_live_socket__.js`) serves the shell's live-socket script, made for the
   configured server (`network/live-socket.ts`), and `NOTICES_PATH` (`/__dv_notices__.js`) serves the
   notices script (`views/vault-notices.ts`).
3. `SEED_PATH` (`/__dv_session_seed__`) serves a blank page. It exists only so the session can be
   written into storage for the right origin.
4. Paths that resolve to a file under `vendor/vault/static` are served from disk. HTML gets the content
   security policy from `security/csp.ts`. The vault page (`index.html`) gets the live-socket script as
   the first element of its `<head>`, and the notices script right after it. A path that leaves the
   folder is refused.
5. `SHELL_PATH` (`/__dv_shell__/`) serves DockVault's own pages from `src/renderer`, also with the
   policy.
6. Every other path goes to `proxy.proxyRequest` (`network/proxy.ts`) when a server is configured. The
   proxy forwards to the server with `net.fetch`, drops hop-by-hop headers, keeps redirects manual, and
   answers 502 when the server cannot be reached.
7. With no server configured, those paths answer 404.

### The live connection

The vault page opens its live socket at its own origin, `ws://app/ws/monitor`. A custom scheme cannot carry
a WebSocket, and Electron does not follow a redirect of one, so the live-socket script replaces
`window.WebSocket` with a subclass that opens that one address at the server's own socket instead
(`wss://` for an https server, `ws://` for a loopback http one). Every other address opens as asked, and
the session still cancels anything else at `ws://app/*`. The content policy's `connect-src` names the
server's socket origin exactly. The socket needs no cookie: the page sends its token in the first message.

Chat, calls and the Activity page use this socket. It is open only while the main window is: closing the
window destroys the page, so calls ring and messages arrive only while it is open. A close during a call
asks first and ends the call cleanly, and a lock ends any call (`core/call-guard.ts`).

### Notices of calls and messages

While the window is open but not in front, the notices script tells main about a ringing call, a call
that ended unanswered, a group call that started and a new message. It listens to the events the vault
page fires (`dockvault:call`, `dockvault:group-call`, `dockvault:chat`), reads the caller or sender and
the conversation from the page's own state, and calls `window.dockvault.vault.notice`.

1. Main takes the notice only from the vault page in the main window's top frame
   (`isVaultPageSender`), and checks every field with `readNotice`: ids must look like the vault's ids,
   and names lose control and direction characters and are cut to 80 characters.
2. `createVaultNotices` decides. With the window in front nothing shows. A ringing call shows a notice
   that stays until the call is answered or ends, and flashes the taskbar. A call that ends unanswered
   becomes a missed-call notice. Messages show at most 12 a minute, one notice per conversation.
3. Names follow the vault's "Hide names in notices" setting, and never show while the app is locked.
   Locking closes every notice.
4. A click on a notice brings the window forward and opens the conversation through `Push.opened`
   (`views/vault-notice-wiring.ts`).

The same script tells main whether the page is in a call it placed or answered, through
`window.dockvault.vault.inCall`, behind the same gate. It looks on every call event and every 2 seconds
(`IN_CALL_CHECK_MS`), because the vault fires no event for a call the page ends itself, and it speaks only
when the answer changes. Main forgets the call when the page navigates, crashes or closes. The tray shows
it (`refreshTray`).

### Keeping the session

1. The vault interface keeps its session in `localStorage`. Main never reads the interface's memory.
2. Every 30 seconds, and before a window that needs the session opens (`refreshSessionBeforeOpening`),
   `captureSession` reads the keys in `SESSION_KEYS` from the page.
3. Signed in: `tokenStore.persistSession` (`utils/token-store.ts`) encrypts the bundle with
   `safeStorage` and writes it to the data folder, and `appState.sessionBundle` holds it for the main
   process. A change from signed out to signed in calls `syncScheduler.clearCredentialRefusals`, so
   vaults that were waiting for a sign-in try again.
4. Signed out: `tokenStore.clearSession`, `credCache.clear` and `daemon.clearSftpCred`. No credential
   minted with the old session survives.
5. On the next start `tokenStore.loadSession` reads the bundle back, and `seedRestoredSession` loads
   `SEED_PATH` and writes the keys into `localStorage` once, before the interface loads.

## Rules the code enforces

- The window has no Node access. The renderer probe checks the page's cryptography on every new window.
- The window cannot navigate to another origin or open popups.
- The session is stored only through `safeStorage`. It is never logged.
- Signing out clears every credential that came from the session.
- Every HTML response carries the content security policy.
- Only the vault page in the main window's top frame gets the microphone, the camera and speaker
  selection. Screen sharing and every other permission are refused.

## Tests

- `test/main/network/proxy.test.mts`, `test/main/security/csp.test.mts`,
  `test/main/security/token-store.test.mts`, `test/main/security/session-visible-on-sign-in.test.mts`,
  `test/main/core/bundled-ui.test.mts`, `test/main/device/scheme-worker.test.mts`,
  `test/main/network/live-socket.test.mts`, `test/main/security/media-permission.test.mts`,
  `test/main/views/vault-notices.test.mts`.
- By hand under Electron: `test/main/core/session-restore-check.mts`, `test/main/network/proxy-check.mts`,
  `test/main/network/partition-check.mts`, `test/web-ui/spa-boot-check.mts`,
  `test/main/network/live-call-check.mts`, `test/main/views/vault-notices-check.mts`.
