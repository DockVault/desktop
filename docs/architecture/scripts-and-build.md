# Scripts, build and tests

How the app is built, packaged and tested, and what each file in `scripts/` is for.

## Contents

1. [The idea behind `scripts/`](#1-the-idea-behind-scripts)
2. [The scripts](#2-the-scripts)
3. [From source to `built`](#3-from-source-to-built)
4. [Packaging installers](#4-packaging-installers)
5. [The pinned rclone](#5-the-pinned-rclone)
6. [Signing](#6-signing)
7. [CI workflows](#7-ci-workflows)
8. [Trying the app against a server](#8-trying-the-app-against-a-server)
9. [Tests](#9-tests)

## 1. The idea behind `scripts/`

`scripts/` holds the tools that build, package and try the app. They are not part of the app and nothing in
`src` imports them. Three rules shape them:

- **They are TypeScript that Node runs directly.** Each file ends in `.mts`, and its header comment shows
  the command that runs it. Node strips the types when it loads the file, so there is no compile step for
  the tools themselves. The `.mts` ending makes each one an ES module whatever `package.json` says, so
  `import.meta.dirname` and top-level `await` work. Imports of other scripts name the file with its
  extension, which is why `tsconfig.json` sets `allowImportingTsExtensions`.
- **They are type-checked with the rest.** `tsconfig.json` includes `scripts/**/*`, so
  `npm run typecheck` checks them. They are not compiled into `built`.
- **They use no dependencies of their own.** `fetch-rclone.mts` reads zip files with a small reader of its
  own. Only `build.mts` uses `typescript`, and `check-bundled-rclone.mts` uses `electron-builder`, both
  already dev dependencies.

## 2. The scripts

| File                       | Run by                                                | What it does                                                                                                                          |
| -------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `build.mts`                | `npm run build`, and so `start`, `test`, `dist`       | Compiles `src` into `built`. See [section 3](#3-from-source-to-built).                                                                |
| `fetch-rclone.mts`         | `npm run fetch-rclone`, the `dist` and `pack` scripts | Downloads the pinned rclone for one or more targets, checks it against `build/rclone.json` and places it in `build/rclone/<target>/`. |
| `check-bundled-rclone.mts` | electron-builder's `beforePack` hook                  | Stops packaging when the pinned rclone for the target is missing or does not match its hash.                                          |
| `make-icon.mts`            | By hand, under Electron                               | Makes `build/icon.png` from the brand mark in `vendor/vault`. The output is committed.                                                |
| `test-server.mts`          | `npm run test-server`                                 | Starts, stops or resets a local DockVault server in Docker. See [section 8](#8-trying-the-app-against-a-server).                      |
| `test-server.compose.yml`  | `test-server.mts`                                     | The Docker Compose file for that server: a Postgres database, Redis and the vault image.                                              |
| `smoke-packaged.sh`        | CI, after packaging                                   | Starts a packaged app in smoke mode and requires it to pass.                                                                          |
| `types.mts`                | Imported by `fetch-rclone.mts`                        | Shared types for the manifest and the zip reader.                                                                                     |

## 3. From source to `built`

`npm run build` runs `scripts/build.mts`:

1. It deletes `built`, so a file renamed or removed in `src` cannot live on in the app.
2. It runs `tsc --project src/renderer/tsconfig.json` for the pages, then `tsc --project
tsconfig.build.json` for `main`, `preload` and `daemon`. A type error in either stops the build and
   writes no code (`noEmitOnError`).
3. It copies the `.html` pages from `src` into `built`, which keeps the same folder layout.

`built/main/index.js` is the package's `main`, so `electron .` starts the compiled app. The two projects and
the shared `preload/types.ts` are described in [code-structure.md](code-structure.md#2-how-the-typescript-is-compiled).

| Command                | What it runs                                                          |
| ---------------------- | --------------------------------------------------------------------- |
| `npm start`            | `npm run build`, then `electron .`                                    |
| `npm test`             | `npm run build`, then `node --test "test/**/*.test.mts"`              |
| `npm run typecheck`    | `tsc --noEmit` for the main project, then the same for `src/renderer` |
| `npm run lint`         | `eslint .`                                                            |
| `npm run format:check` | `prettier . --check`                                                  |

## 4. Packaging installers

Installers come from [electron-builder](https://www.electron.build/), pinned in `package-lock.json`, and
configured in `electron-builder.ts` at the repository root. The `dist` scripts do three things in order:

1. `npm run build`.
2. `node scripts/fetch-rclone.mts <targets>`, which puts the verified rclone binary where packaging expects it.
3. `electron-builder`, which reads `electron-builder.ts`.

From a clean clone (on Windows, keep the clone path short, because the installer compiler cannot read
include files from a path longer than 260 characters):

```text
git clone --recurse-submodules https://github.com/DockVault/desktop.git
cd desktop
npm ci
npm run dist          # installers for the platform you are on
npm run pack          # an unpacked app under dist/ for inspection, no installer
```

`npm run dist:win`, `dist:mac` and `dist:linux` pick a platform. Each platform is built on its own
operating system. macOS builds must run on a Mac to be signed and notarized, and the `Build installers`
workflow does exactly that for all three.

What the configuration decides:

- **What ships.** One allowlist of files goes inside the app archive: `built/**`, the web interface in
  `vendor/vault/static/**`, the icon, `build/rclone.json`, `package.json` and the licence. Tests and the
  native module's C++ sources are left out.
- **One process tree.** The app carries the sync daemon as a utility child. There is no separate daemon
  to package.
- **Nothing is compiled at build time.** The state database module, `better-sqlite3-multiple-ciphers`,
  ships as a prebuilt N-API binary for every target. Only the binary for the target platform is kept, and
  it is unpacked from the archive (`asarUnpack`) so the operating system can load it.
- **The build stamp.** The commit and date come from the environment (`DOCKVAULT_BUILD_COMMIT` and
  `DOCKVAULT_BUILD_DATE`). `electron-builder.ts` validates them with `stampMetadata` from the compiled
  `core/build-stamp.js`, which is the same rule the app uses to read them back, then writes them into the
  package metadata. This is why `npm run build` must run before `electron-builder`.
- **The helper.** The rclone binary for the target goes into the app's resources under `rclone/`. The
  `beforePack` hook refuses to continue without it.
- **Targets.** Windows gets a one-click installer and a portable `.exe`. macOS gets a `.dmg` for each
  architecture. Linux gets an AppImage and a `.deb`. The Windows installer's extra steps are in
  `build/installer.nsh`: it removes the start-at-login entry on uninstall and offers an unticked box to
  delete the app's data.

Two builds of the same commit have the same contents but not the same bytes, because signatures and
timestamps differ.

## 5. The pinned rclone

`build/rclone.json` is the single source of truth for the sync helper. It names the rclone release, and
for each target (`win32-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`) the archive name, the SHA-256 of
the archive and the SHA-256 of the binary inside it.

- **At build time**, `scripts/fetch-rclone.mts` downloads the archive from the official rclone release and
  checks both hashes before it writes anything. A mismatch writes nothing. `check-bundled-rclone.mts` then
  re-checks the placed binary before packaging, so an installer can never ship without a verified helper.
- **At run time**, `src/main/utils/rclone-bundle.ts` finds the binary beside the app archive and reads the
  pin from the copy of `rclone.json` inside the integrity-checked archive. The daemon's
  `RcloneRunner.verifyBinary()` re-checks the binary hash before every launch of the helper. A mismatch
  fails closed.
- **To move to a new rclone release**, update the version and both hashes for each target in the manifest.

## 6. Signing

Signing and notarization are driven entirely by the environment of the build, locally or as repository
secrets in CI, and never by anything checked in.

| Variable                                                   | Purpose                                                                                  |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `CSC_LINK`, `CSC_KEY_PASSWORD`                             | Code-signing certificate (Windows Authenticode `.pfx`, or the macOS Developer ID `.p12`) |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | macOS notarization                                                                       |

Without them the build still succeeds and produces an unsigned installer. That is fine for local testing
and not for distribution. CI states in its job summary whether a build was signed. Unsigned installers
reach a release only as a labelled preview, a `vX.Y.Z-preview.N` tag published as a pre-release.

## 7. CI workflows

Both workflows are in `.github/workflows`.

**`build-installers.yml`, `Build installers`.** It runs on demand and on `v*` tags. Its jobs:

1. **`build_date`.** Reads the date once, so the three platform builds of one commit cannot claim
   different days.
2. **`build`, once per platform** (Windows, macOS, Linux). Each leg installs with `npm ci`, stamps the build
   with the commit and date, decides whether it can be signed, builds with `node scripts/build.mts`,
   fetches rclone, runs electron-builder, checks that the packaged app carries the stamp, and
   smoke-tests the packaged app with `scripts/smoke-packaged.sh`. The Windows leg also checks that both
   Windows artifacts exist. The smoke check starts the app with
   `DOCKVAULT_SMOKE=1` and requires a passing result file and exit code 0.
3. **Smoke test, macOS Intel.** The Intel app is smoke-tested from its `.dmg` in its own job, `smoke_macos_intel`.
4. **Release.** On a version tag, after the build and the Intel smoke test pass, attach the installers to
   the GitHub release.

**`leak-scan.yml`.** Runs gitleaks on pushes and pull requests. A finding blocks the merge.

Neither workflow runs `npm test`, `npm run lint`, `npm run typecheck` or `npm run format:check`. Those run
only on a developer's machine today.

## 8. Trying the app against a server

`npm run test-server` starts a local DockVault server in Docker, so the app has something to connect to.

```text
npm run test-server          start it and print the address and the sign-in
npm run test-server stop     stop it and keep its data
npm run test-server reset    stop it and delete its data and its secrets
```

It runs the published image of the vault release that `vendor/vault` is pinned to (read from
`vendor/vault/VERSION`), so the server matches the interface the app bundles. The secrets are generated on
the first start and kept in `.local/test-server/.env`, which git ignores. Point the app at it with
`DOCKVAULT_SERVER`, which a development run honours and an installed app ignores.

## 9. Tests

`npm test` builds, then runs every `test/**/*.test.mts` with Node's built-in test runner. The tests load
the compiled code from `built`, so they check what ships.

| Folder          | What it covers                                                                                                               |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `test/main`     | The main process, in subfolders by area. The folders are not the same as the folders of `src/main`.                          |
| `test/preload`  | `preload-surface.test.mts` checks that the exposed surface holds no forbidden capability.                                    |
| `test/renderer` | `renderer-smoke.test.mts` loads each page in a stub DOM and drives its first paint.                                          |
| `test/web-ui`   | `shell-pages.test.mts` checks that the shell pages resolve to real files and that nothing outside the named pages is served. |

Four kinds of test sit side by side:

- **Behaviour tests.** They call a pure module with a fake `io` and check what it returns. Most of the
  suite is this kind. The shared helpers for fakes, such as `mockSafe` and `mockFetch`, are copied into the
  files that use them.
- **Source-text tests.** About forty files read the source of `src/main` and check it with regular
  expressions: that a call exists, that one thing comes before another, that a forbidden name is absent.
  They guard wiring that a unit test cannot reach. The ones that read the main process go through
  `test/main/main-source.mts`, which returns `index.ts` and every wiring file together, so a check does not
  depend on which file a piece of wiring lives in. Prettier decides where lines break, so these patterns
  allow any whitespace.
- **Functional checks under Electron.** Files ending in `-check.mts`, and `login-restore-integration.mts`,
  run under Electron by hand, for example `node_modules/electron/dist/electron.exe
test/main/sync/sync-enable-check.mts`. They open real windows and use the real operating system secret
  store. They are not part of `npm test`.
- **Startup self-checks.** `DOCKVAULT_SMOKE=1` makes the app boot, load the interface, write
  `.local/shell-smoke-result.json` and exit. `DOCKVAULT_TRAY_SELFTEST=1` forces the tray into one drawn
  menu, drives its click handlers, writes `.local/tray-selftest.json` and exits. The tray self-test
  refuses to run unless the app has an explicit `--user-data-dir`, so it can never touch a real profile.
  Both live in `src/main/core/startup-checks.ts`.
