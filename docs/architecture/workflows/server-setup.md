# Server setup and switching

[Back to the architecture overview](../README.md)

## What the person sees

The first time DockVault opens it asks for two addresses and checks both before saving anything:

- the server's address, https only
- the file transfer (SFTP) address that synced folders are sent to. This is usually the server's own name
  on port 2322, the port a standard DockVault install publishes SFTP on. The server listens on 2222
  inside its container, which clients cannot reach.

The screen suggests the SFTP address as the person types the server's. It shows a name in any script as
typed, but saves and connects to its ASCII form. Wherever a screen names the server the person is
trusting, the ASCII form is shown beside the readable one, so a name that only looks like another cannot
pass for it.

Each address gets its own light. The server must answer as DockVault, and the SFTP address must be
reachable and prove its host key. Each of these gets a plain explanation and never a bypass:

- an address that cannot be reached
- a certificate this computer does not trust
- a server that does not offer https
- a server that is not DockVault
- a port that is not SFTP

The one exception to https is a test server on this computer. An address such as `localhost:8080`, typed
without `https://`, that answers only over plain http is used over http, and the screen says so. A server
on another computer is never reached over plain http.

The check also says up front whether the server supports syncing folders from this computer. If it does
not, the person can still connect and use their files, and the SFTP address is not needed. The SFTP
address that passed the check is what sync connects to from then on, even when a deployment publishes
SFTP on a different port than the server believes. Connecting to a server never sets up sync by itself.

From then on the saved server is used. "Change server…" in the tray signs the person out of the old one
first and removes this computer from it. For development, `DOCKVAULT_SERVER` overrides the saved setting,
and the tray says so when it does.

## Where it starts

- The setup page, `src/renderer/server-setup.ts`, which `showOrCreateWindow` loads when no server is
  saved or `appState.setupMode` is `'change'`.
- "Change server…" in the tray, which calls `changeServer` in `src/main/network/server-switch.ts`.

## Control flow

### Checking and saving

1. The page calls `window.dockvault.server.state()`, `check()` and `connect()`. The preload sends
   `dockvault:server.state`, `dockvault:server.check` and `dockvault:server.connect`.
2. `registerIpc()` accepts them only through `fromSetupPage`, which uses
   `serverSetupMod.isTrustedSetupSender` to confirm the main window is showing the setup page. It then
   calls `serverScreenState`, `checkServer` or `connectServer` in `network/server-switch.ts`.
3. Those call the single `createServerSetup` instance (`network/server-setup.ts`). `state()` reads the
   saved setting with `serverConfig.readServerConfigState` and says whether this is a first run or a
   change.
4. `check()` and `connect()` both call `verifySetup` in `core/setup-verify.ts`. It runs two legs in
   parallel:
   - the API leg: `serverProbe.probeServer` (`network/server-probe.ts`), then, when the server is green,
     `probeSyncCapability` (`sync/sync-capability.ts`)
   - the SFTP leg: `parseSftpEndpoint` (`network/sftp-endpoint.ts`), then the probe in
     `network/sftp-probe.ts`, which reads the host key fingerprint

   It may proceed when the server is green and the SFTP address is good, or when the server does not
   support sync at all.

5. `connect()` runs the check again rather than trusting an earlier answer. Then it decides:
   - not green or not verified: it returns the reason and saves nothing
   - the saved file cannot be read and the person has not confirmed replacing it: `needs-confirm`
   - a server is already saved and this is not a change: `not-allowed`
   - otherwise `serverConfig.writeServerOrigin(dir, origin, endpoint)` saves the origin and the verified
     SFTP endpoint. A write failure returns `save-failed`.
6. After a save, `onSaved` runs. For a degraded server it waits `DEGRADED_HOLD_MS` first, so the person
   can read the warning. `onSaved` clears `appState.setupMode`, refreshes the tray and calls
   `openSignInAfterSetup`, which destroys the window and opens a new one on the vault interface.

### Changing the server

1. `changeServer` asks first with the text from `trayPresentation.changeServerConsent`. Anything but the
   confirm button stops here.
2. It remembers the old host and SFTP address for the setup screen to show.
3. `forgetServerRelationship(origin)` reads the account token first, then clears the session, the
   credential cache, the daemon's credential, the sync configuration, the hub's vault list, each
   vault's run history and listings (`daemon.forgetVault`, which waits for a run in flight to end), the
   UI session's storage and the saved server.
4. `forgetDeviceOn(origin, token)` calls `deviceRegister.forgetDevice` to remove this computer from the
   old server, with a 5-second limit. Then it clears the device secret, the pending grants and the grant
   records, and marks the identity not live. `syncIdentityChanged` follows.
5. `appState.setupMode = 'change'` and the tray refreshes.
6. If the old server still lists this computer, `infoBox` says so with the text from
   `trayPresentation.stillListedNotice`.
7. The main window loads the setup page, or a new window opens on it.

## Rules the code enforces

- Nothing is saved until both legs pass, or the server says it does not support sync.
- `connect` never trusts an earlier `check`. It checks again.
- A saved server is replaced only through "Change server…".
- An unreadable setting is replaced only after the person confirms.
- Switching servers removes this computer from the old one and leaves no credential, grant or session
  from it behind.
- Only the setup page in the main window can call these channels.

## Tests

- `test/main/views/server-setup.test.mts`, `test/main/views/server-setup-screen.test.mts`,
  `test/main/views/server-config.test.mts`, `test/main/views/server-probe.test.mts`,
  `test/main/views/server-menu.test.mts`, `test/main/security/setup-verify.test.mts`,
  `test/main/security/sftp-probe.test.mts`, `test/main/security/sftp-endpoint.test.mts`,
  `test/main/network/host-name.test.mts`, `test/main/sync/sync-capability.test.mts`.
- By hand under Electron: `test/main/views/server-setup-check.mts`, `test/main/security/tls-trust-check.mts`.
