# DockVault Desktop

A cross-platform desktop client for [DockVault](https://github.com/DockVault/vault) — the self-hosted,
zero-knowledge encrypted file vault.

> Status: preview. Releases are published as **unsigned previews** until code signing is in place, so
> Windows and macOS warn before the first launch; see [Installing](#installing). Structure and interfaces
> may still change.

## What it does

- Browse and manage your vaults from the desktop, in the vault's own web interface. Zero-knowledge vaults
  work there as they do in a browser: they are encrypted and decrypted inside the app.
- Two-way folder sync for Standard vaults, backed by a bundled [rclone](https://rclone.org/) that is
  checked against a pinned hash before every launch. Each computer syncs on its own identity, so it keeps
  syncing while DockVault or the screen is locked, and it can be revoked per vault or as a whole.
- A tray app: sync status, a walk-through to set up sync, the list of computers and synced folders, and
  checks you can run yourself when something does not connect.

Windows, macOS, and Linux are treated as first-class targets.

## Server requirements

- **The main window** runs the web interface of DockVault vault 0.38.2, bundled with the app. Against vault
  0.33.2 or later it works as it does in a browser, including the changes to a zero-knowledge vault's keys:
  creating one, sharing it, rotating its key, and removing a member (which rotates it). From 0.33.2 the
  server accepts those changes only with a proof the interface makes on this computer, so earlier previews
  of this app cannot make them against it. Against an older server, sign-in, files and those key changes
  still work, made the way that server expects them. Where it differs:
  - **Large downloads.** From vault 0.30.0 the interface writes a download to disk as it arrives, through a
    helper the app serves from its own bundle, so a file of any size downloads in both Standard and
    zero-knowledge vaults. A server older than 0.30.0 tells the interface to hold each download in memory
    instead, and the interface then refuses a file larger than 256 MiB. Download such a file from the
    server's own web page in a browser or, in a Standard vault, through folder sync; or update the server.
    A server whose administrator has set downloads to be held in memory has the same limit, as it has in a
    browser.
  - **Activity.** The Activity page, which holds the audit log since vault 0.33.0, needs vault 0.33.0 or
    later: against an older server it says it could not load, so use the server's own web page in a browser
    for the audit log there.
  - **The live connection.** The app does not open the server's live connection. Activity shows
    "Connecting…" and picks up new events within about 15 seconds instead of at once; the notification
    bell catches up within about a minute; and the message that a temporary credential you created has
    just signed in does not pop up (its notification still reaches the bell).
  - **PDF preview.** A PDF shows as a blank page in the file preview, because the app's window has no PDF
    viewer. Download the file to read it.
- **Folder sync** for Standard vaults requires vault 0.28.0 or later, the first release that lets a computer
  sync on its own identity. The client pins the server's SFTP host key and verifies the server with it before
  every sync; it never syncs unverified. Against an older server the app says that the server doesn't
  support syncing folders from this computer, and you can still sign in and use your files.
- Zero-knowledge vaults are not synced to a folder; they are opened in the main window.

Use the newest vault release: it is the one with every security fix.

## Repository layout

- `vendor/vault` — the DockVault vault application, included as a git submodule and pinned to a released
  tag. It provides the reused web interface and cryptography, and is read-only within this repository.

Clone with submodules:

```
git clone --recurse-submodules https://github.com/DockVault/desktop.git
```

## Installing

Download the installer for your system from the
[releases page](https://github.com/DockVault/desktop/releases).

### Preview releases are unsigned

Until code signing is set up, releases are published as previews (versions like `0.2.0-preview.1`,
marked as pre-releases) and their installers are **not signed**. The app each installer carries is
started by the release pipeline on its own platform before anything is published, but your system
cannot confirm who made it, so it warns before the first launch:

- **Windows** shows "Windows protected your PC". Choose **More info**, then **Run anyway**.
- **macOS** says Apple could not verify that DockVault is free of malware, and does not open it. The
  app is signed ad hoc but not notarized. Close the message, then open **System Settings → Privacy &
  Security**, find the line saying DockVault was blocked, and choose **Open Anyway**. On macOS 14 and
  earlier you can instead Control-click the app and choose **Open**.
- **Linux** shows no warning.

Each installer also carries the commit it was built from; **About DockVault** in the tray menu shows it.

Installers are produced by the `Build installers` workflow (see below) and attached to releases:

- Windows: `DockVault-<version>-win-x64.exe` — a one-click installer with no questions and no
  administrator prompt. It installs under `%LOCALAPPDATA%\Programs\dockvault-desktop` for the current Windows user only (other people on this PC
  install it separately) and starts DockVault when it finishes. Installing a newer one over it
  upgrades it in place, in the same folder and under the same entry in Installed apps — never a
  second copy beside the first. Uninstalling removes the program and its start-at-login entry;
  your synced files always stay in their folders. It offers one unticked box, **Also delete
  DockVault's settings and this computer's sync registration**: leave it alone and the app's data stays in
  `%APPDATA%\dockvault-desktop`, so this computer's registration and sync state survive a
  reinstall; tick it and that folder goes too, and a reinstall sets this computer up from scratch.
- Windows, portable: `DockVault-<version>-win-x64-portable.exe` — the same app as one file that runs
  with nothing installed. Useful for trying a particular build without installing it, or alongside an
  installed DockVault. **It keeps its own data** and never uses, or disturbs, an installed copy's
  settings, sign-in or sync registration: it starts as a computer the server has never seen, asks for
  a server address like a fresh install, and does not register itself to start at login.
  Its data goes in a folder beside the .exe named after it — `DockVault-1.2.3-portable.exe` keeps its
  data in `DockVault-1.2.3-portable-data` — so two portable builds in one folder never collide, and each
  keeps its own settings. Renaming the .exe starts it fresh; renaming it back finds the old data again.
  Deleting the .exe and that folder removes everything it kept, with one exception worth knowing: the
  first time it shows a notification, Windows records a small registry entry for it under
  `HKCU\Software\Classes\CLSID`, and nothing removes that afterwards, because no uninstaller ever runs
  for a portable copy. It is inert, it belongs to that copy alone, and it does not disturb an installed
  DockVault. Run it from somewhere you can write to. If it can't write there — a
  read-only stick, or a network share, which it will not write a device identity to — it falls back to
  a `dockvault-portable-data-…` folder of its own under `%LOCALAPPDATA%`, named after the .exe that was
  run so two copies never share one, and keeps working; worth knowing because that folder outlives the
  .exe you deleted. If it can't write there either it shows a message and stops, rather than reaching
  for an installed copy's data.
- macOS: `DockVault-<version>-mac-arm64.dmg` (Apple silicon) or `DockVault-<version>-mac-x64.dmg`
  (Intel) — drag DockVault into Applications.
- Linux: `DockVault-<version>-linux-x86_64.AppImage` (make it executable and run it) or
  `DockVault-<version>-linux-amd64.deb` for Debian and Ubuntu. The tray needs a status-notifier host;
  on GNOME install the AppIndicator extension.

DockVault lives in the system tray. Closing its window keeps it running in the background. The
first launch after installing registers DockVault to start when you sign in and tells you so; the
tray menu's "Start at login" switch shows the real state and turns it off or on. That entry points
at where DockVault was when you switched it on: if you move the app (for example the AppImage),
turn the switch off and on again. On macOS and Linux, turn it off before deleting the app, as
nothing else removes it; the Windows uninstaller removes it for you.

Each installer carries its own copy of [rclone](https://rclone.org/), the helper that performs
Standard-vault sync, so nothing else needs to be installed.

The first time DockVault opens it asks for two addresses and checks both before saving anything:
your server's address (https only), and the file transfer (SFTP) address that synced folders are
sent to, which is usually the server's own name on port 2322, the port a standard DockVault install
publishes SFTP on (the server listens on 2222 inside its container, which clients cannot reach). The
screen suggests that address as you type the server's, showing a name in any script as you typed it
(it is saved and connected to in its ASCII form, and wherever a screen names the server you are trusting,
that ASCII form is shown beside the readable one, so a name that only looks like another cannot pass for
it). Each gets its own light: the server
must answer as DockVault, and the SFTP address must be reachable and prove its host key. An address
that cannot be reached, a certificate this computer does not trust, a server that does not offer
https, a server that is not DockVault, or a port that is not SFTP each get a plain explanation, never a
bypass. The one exception to https is a test server on this computer: an address such as
`localhost:8080`, typed without `https://`, that answers only over plain http is used over http, and
the screen says so. A server on another computer is never reached over plain http. The check also tells you up
front whether the server supports syncing folders from this computer at all; if it does not, you can
still connect and use your files, and the SFTP address is not needed. The SFTP address you verified is
what sync connects to from then on, even when a deployment publishes SFTP on a different port than the
server believes. Connecting to a server never sets up sync by itself.

From then on the saved server is used; the tray's "Change server…" signs you out of the old one
first. For development, `DOCKVAULT_SERVER` overrides the saved setting, and the tray says so when it
does.

Syncing a vault to a folder is set up from the tray's "Set up sync…", which opens a short in-app
walk-through: set this computer up to sync (it gets its own identity in your account, so it keeps
syncing even while DockVault or the screen is locked; shown only the first time), pick a vault, choose
a folder, and confirm. Every check the folder has to pass, and every decision, is shown in that window;
nothing is saved until you confirm. A server that does not support syncing from a computer says so
there instead of failing later. Connecting to a server never sets up sync by itself, and browsing a
vault never requires it.

"Computers & synced folders…" in the tray opens the account's list of computers set up to sync. This
computer is marked, and it is the only one whose vault cards show the local side: the folder, the
live sync state, when it last synced, and which identity it runs under. Other computers show when
they were added and last seen; the vaults they sync, and their folders, are managed on those
computers, and folder paths never leave the computer they belong to. From here you can sync a vault
now, stop syncing it on this computer, revoke a computer's permission for one vault, or revoke a
whole computer; each asks first, and each takes effect on the server before anything changes locally.
A vault whose permission was taken away, or a computer that was removed, is said so plainly there,
never shown as still syncing.

"Troubleshoot…" in the tray opens a window of checks you can run yourself, without signing in. The
first, "Cannot connect to the server", shows the server and file transfer addresses this computer is
set up with and tries both of them: each door lights green or red, with a sentence on what that means
and what to do next, and one verdict on the whole. It runs the same verification the setup screen
does, against the saved addresses (following a redirect the way the app itself would), and changes
nothing; from it you can go straight to changing the server.

A synced folder is known by a small hidden marker file in its root, written when the sync is set up,
not by where the folder happens to sit. Rename or move the folder anywhere under your home folder and
the sync follows it. If the folder can't be found, or a different folder now sits where it was, that
vault pauses, and the tray and the Computers window offer two ways forward: point DockVault at the
folder (it accepts only the same folder), or stop syncing it on this computer. Nothing is ever written
into a folder whose identity is in doubt, and nothing in the folder is touched meanwhile. The marker
stays on this computer and is never uploaded to the vault; it is a small hidden file named
`.dockvault-sync`, and deleting it makes DockVault ask about the folder next time.

Each synced folder shows its own state on its card in the Computers window and in the tray: up to
date, waiting, syncing, paused, or a problem to look at. While a transfer is underway the card shows
how far along it is — a percentage, how much has moved of how much is queued, and how many files are
in flight — drawn from what the transfer itself reports, with no file name ever leaving this computer.

When the file transfer server can't be reached, DockVault says so plainly rather than looking like a
sign-in or permission problem, and it stops asking the server for fresh one-time access while the door
is shut — it waits, rechecks on a widening interval (and at once if you press Sync now), and tells you
whether the address can't be reached, isn't answering as a file transfer server, or has a changed
identity. Troubleshoot's connection check tests the server and file transfer addresses separately so
you can see which one to fix.

## Building installers

Installers are produced by [electron-builder](https://www.electron.build/), pinned in
`package-lock.json`. From a clean clone (on Windows, keep the clone path short: the installer
compiler cannot read include files from a path longer than 260 characters):

```
git clone --recurse-submodules https://github.com/DockVault/desktop.git
cd desktop
npm ci
npm run dist          # installers for the platform you are on
npm run pack          # an unpacked app under dist/ for inspection, no installer
```

`npm run dist:win`, `dist:mac`, and `dist:linux` pick a platform explicitly. Each platform is built
on its own operating system (macOS builds must run on a Mac to be signed and notarized); the
`Build installers` workflow under `.github/workflows` does exactly that for all three.

Nothing is compiled at build time: the state-database module ships as a prebuilt N-API binary for
every target, and only the binary for the target platform is included. Two builds of the same commit
have the same contents but not the same bytes (signatures and timestamps differ).

The bundled sync helper is downloaded by `scripts/fetch-rclone.mts` (the `dist` scripts run it) from
the official rclone release and checked, before anything is written, against the SHA-256 values
pinned in `build/rclone.json`: one for the release archive, one for the binary inside it. The app
re-checks that binary hash before every launch of the helper. Packaging refuses to run when the
verified binary is missing, so an installer can never quietly ship without it. To move to a new
rclone release, update the version and both hashes in the manifest.

Signing and notarization are driven entirely by the environment of the build — locally or as
repository secrets in CI — and never by anything checked in:

| Variable                                                   | Purpose                                                                                  |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `CSC_LINK`, `CSC_KEY_PASSWORD`                             | Code-signing certificate (Windows Authenticode `.pfx`, or the macOS Developer ID `.p12`) |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | macOS notarization                                                                       |

Without them the build still succeeds and produces an **unsigned** installer, which is fine for
local testing but not for distribution; CI states in its job summary whether a build was signed.

## License

AGPL-3.0-only — see [LICENSE](LICENSE). Because vault sources are bundled, the client as a whole is
distributed under AGPL-3.0, with corresponding source made available.
