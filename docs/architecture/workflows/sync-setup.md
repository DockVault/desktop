# Setting up sync

[Back to the architecture overview](../README.md)

## What the person sees

Syncing a vault to a folder is set up from "Set up sync…" in the tray. It opens a short walk-through in
its own window:

1. Set this computer up to sync. It gets its own identity in the account, so it keeps syncing even while
   DockVault or the screen is locked. This step shows only the first time.
2. Pick a vault.
3. Choose a folder.
4. Confirm.

Every check the folder has to pass, and every decision, is shown in that window. Nothing is saved until
the person confirms. A server that does not support syncing from a computer says so there instead of
failing later. Connecting to a server never sets up sync by itself, and browsing a vault never requires
it.

## Where it starts

`openSyncWizard` in `src/main/views/sync-wizard-window.ts`. It is called from the tray, from the one-time
offer (`maybeOfferSyncSetup` in `sync/sync-runner.ts`), from the offer to move old set-ups
(`maybeOfferDeviceMigration` in `device/device-setup.ts`) and from the Computers window.

## How the page and main talk

The wizard is a conversation. Main asks one typed question at a time, `{ id, kind, ...facts }`, and the
page answers with `{ id, value }`. The page never names a folder, never sends a configuration and never
picks a vault outside the server's list. A folder comes from a native picker that main opens. Each
question has a new id, and an answer to any other id is ignored, so a late click cannot answer a later
question.

- Main to page: `dockvault:evt:wizard` with the current question.
- Page to main: `dockvault:wizard.state`, `dockvault:wizard.answer`, `dockvault:wizard.close` and
  `dockvault:wizard.open-app`, each gated by `fromWizardPage` in `registerIpc()`.

## Control flow

### Opening the window

1. `refreshSessionBeforeOpening` captures the account session from the main window.
2. An open, unfinished wizard is shown again. A finished one is closed and replaced.
3. `appState.syncFlowBusy` is taken. If another sync flow holds it, nothing opens.
4. A sandboxed `BrowserWindow` loads `sync-wizard.html` from the shell pages. It cannot navigate or open
   popups.
5. `createSyncWizard(buildWizardIo(win), send)` (`sync/sync-wizard.ts`) starts the conversation.
   `buildWizardIo` joins `buildEnableIo()` from `sync/sync-runner.ts` and `buildDeviceEnableIo()` from
   `device/device-setup.ts`.
6. `wizardAnswer` passes each answer to the wizard. Closing the window calls `wizard.cancel()`. When
   `wizard.run()` ends, for any reason, `syncFlowBusy` is released.

### The steps in `sync/sync-wizard.ts`

Each step is shown only when it applies.

| Step        | What happens                                                                                                                  |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 0 gates     | Signed in? Does the server support syncing from a computer? Can the sync settings be read?                                    |
| 1 address   | The SFTP address, when none was verified at setup. Checked the same way the setup screen checks it, then saved by the server. |
| 2 computer  | `runDeviceRegistration` registers this computer, or moves it here from another server with consent.                           |
| 2b existing | Vaults that already sync through the sign-in are offered a move to this computer's identity.                                  |
| 3 vault     | The vault, from the server's list of Standard vaults.                                                                         |
| 4 folder    | `runEnableFlow` in `sync/sync-enable.ts`.                                                                                     |
| 5 grant     | `runDeviceGrant` grants the vault to this computer.                                                                           |

A cancel takes effect at the next question or between steps. A step the person already confirmed, such
as a save or a grant, finishes rather than stopping halfway.

### Registering this computer (step 2)

`runDeviceRegistration` in `device/device-enable.ts` calls `registerDevice` in
`device/device-register.ts`:

1. It checks that the keychain can hold the secret before it asks the server for anything.
2. `POST /devices` registers the computer and returns its secret.
3. The secret is stored through `device/device-secret-store.ts`.
4. If storing fails, the new row on the server is deleted, so no orphan computer is left behind.

### Choosing the folder (step 4)

`runEnableFlow` loops until the person confirms or cancels:

1. `listVaults` and `pickVault`. A vault outside the list is refused.
2. `remotePathForVault` derives the remote path from the vault name.
3. `pickFolder` opens the native folder picker, and `resolveReal` follows symlinks.
4. `classifyLocalTarget` (`sync/sync-config.ts`) refuses a filesystem root, the home folder or above it,
   the app's data folder, a system location, and a folder that overlaps another synced folder. A refusal
   explains itself and asks again.
5. A folder inside another cloud sync folder asks `confirmCloud`.
6. `inspectFolderSharing` lists other people's access. If there is any, `confirmMakePrivate` asks, and
   `makePrivate` (`folder/folder-secure.ts`) makes the folder owner-only.
7. `readMarker` and `relink.classifyPick` (`sync/relink.ts`) notice a folder that was synced before, and
   `confirmReuse` asks.
8. `confirmConsent` asks for the final yes. A folder with files in it says so.
9. `ensureFolder`, then `markFolder` writes the `.dockvault-sync` marker. See
   [synced folders](synced-folders.md).
10. `save` adds the entry with `syncConfig.upsertEntry` and writes it through `syncConfigStore.saveConfig`.

### Granting the vault (step 5)

`runDeviceGrant` calls `grantAndRecord` in `device/device-grant.ts`. It asks the server to grant the vault
to this computer, then records the grant locally. A vault with a password that is not open is kept as a
pending grant (`device/device-pending-grant.ts`). `maybeResumeDeviceGrants` finishes it later, after the
vault is opened.

## Rules the code enforces

- Only one sync flow runs at a time (`syncFlowBusy`).
- The page answers questions. It never supplies a path, a vault id outside the list or a configuration.
- Nothing is written into a folder before the final consent.
- A folder that cannot be secured or marked is picked again. The flow never ends on a dead end.
- An unreadable sync configuration is never overwritten.
- A server row for this computer is never left without a stored secret.

## Tests

- `test/main/sync/sync-wizard.test.mts`, `test/main/sync/sync-enable.test.mts`,
  `test/main/sync/relink.test.mts`, `test/main/sync/sync-config.test.mts`,
  `test/main/sync/sync-config-store.test.mts`, `test/main/device/device-enable.test.mts`,
  `test/main/device/device-register.test.mts`, `test/main/device/device-grant.test.mts`,
  `test/main/device/device-pending-grant.test.mts`, `test/main/folder/folder-secure.test.mts`.
- By hand under Electron: `test/main/sync/sync-wizard-check.mts`, `test/main/sync/sync-enable-check.mts`.
