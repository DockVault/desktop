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

- **The main window** runs the web interface of DockVault vault 0.40.0, bundled with the app. Against vault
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
  - **Chat and calls.** They work while the main window is open. Closing it to the tray ends the page, so
    a call does not ring and a new message does not show until you open the window again. Closing the
    window or quitting during a call asks first and ends the call if you go ahead, and locking the app
    ends any call. During a call the tray says "In a call", and its menu's "Back to the call" brings the
    window forward.
    While the window is open behind other windows, a call, a missed call or a new message shows a notice
    and flashes the taskbar; the notice names the person unless the vault's "Hide names in notices" is on
    or the app is locked. Calls use the
    microphone and the camera; on macOS the system asks the first time, and if it was refused there, allow
    DockVault under Privacy & Security in System Settings (the vault's message speaks of an address bar,
    which the app does not have). Showing your screen in a call is not available in the app yet, and
    neither are notices while the window is closed.
  - **PDF preview.** A PDF shows as a blank page in the file preview, because the app's window has no PDF
    viewer. Download the file to read it.
- **Folder sync** for Standard vaults requires vault 0.28.0 or later, the first release that lets a computer
  sync on its own identity. The client pins the server's SFTP host key and verifies the server with it before
  every sync; it never syncs unverified. Against an older server the app says that the server doesn't
  support syncing folders from this computer, and you can still sign in and use your files.
- Zero-knowledge vaults are not synced to a folder; they are opened in the main window.

Use the newest vault release: it is the one with every security fix.

## Repository layout

- `src/main`: the Electron main process. It owns the windows, the tray, the keychain, the network, the
  lock state and the sync scheduler.
- `src/preload`: the one preload script that gives DockVault's pages and the vault interface their
  narrow `window.dockvault` API.
- `src/renderer`: DockVault's own pages for server setup, the sync walk-through, Computers, sync status
  and Troubleshoot.
- `src/daemon`: the sync daemon, a child process that runs rclone and keeps the sync state.
- `scripts/`: the build, packaging and test-server tools.
- `test/`: the tests.
- `vendor/vault`: the DockVault vault application, included as a git submodule and pinned to a released
  tag. It provides the reused web interface and cryptography, and is read-only within this repository.

How these fit together, and what the code does in each workflow, is in
[docs/architecture](docs/architecture/README.md).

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

DockVault lives in the system tray. Closing its window keeps it running in the background. The first
launch after installing registers DockVault to start when you sign in and tells you so; the tray menu's
"Start at login" switch turns it off or on. On macOS and Linux, turn it off before deleting the app, as
nothing else removes it.

Each installer carries its own copy of [rclone](https://rclone.org/), the helper that performs
Standard-vault sync, so nothing else needs to be installed.

## Using DockVault

Each of these is described for users, and then step by step through the code, in
[docs/architecture](docs/architecture/README.md#2-overview-of-the-workflows):

- [Connecting to a server](docs/architecture/workflows/server-setup.md): the first launch asks for the
  server and file transfer addresses and checks both before saving. "Change server…" in the tray
  switches to another one.
- [Setting up sync](docs/architecture/workflows/sync-setup.md): "Set up sync…" in the tray walks through
  setting this computer up, picking a vault and choosing a folder.
- [Synced folders](docs/architecture/workflows/synced-folders.md): a folder is known by a hidden
  `.dockvault-sync` marker, so the sync follows it when it moves.
- [Sync status](docs/architecture/workflows/sync-status-and-notifications.md): each folder shows its own
  state and progress in the tray and the Computers window.
- [Computers and synced folders](docs/architecture/workflows/computers-window.md): the account's
  computers, with sync now, stop, and revoke.
- [Locking](docs/architecture/workflows/lock-and-unlock.md): DockVault locks when the computer is idle,
  asleep or locked.
- [Troubleshoot](docs/architecture/workflows/troubleshoot.md): checks you can run yourself when something
  does not connect.

## Building installers

From a clean clone:

```
git clone --recurse-submodules https://github.com/DockVault/desktop.git
cd desktop
npm ci
npm run dist          # installers for the platform you are on
```

The build, packaging, signing, the pinned rclone and CI are described in
[docs/architecture/scripts-and-build.md](docs/architecture/scripts-and-build.md).

## License

AGPL-3.0-only — see [LICENSE](LICENSE). Because vault sources are bundled, the client as a whole is
distributed under AGPL-3.0, with corresponding source made available.
