# Troubleshoot

[Back to the architecture overview](../README.md)

## What the person sees

"Troubleshoot…" in the tray opens a window of checks the person can run themselves, without signing in.

The first, "Cannot connect to the server", shows the server and file transfer addresses this computer is
set up with and tries both of them. Each one lights green or red, with a sentence on what that means and
what to do next, and one verdict on the whole. It runs the same verification the setup screen does,
against the saved addresses, following a redirect the way the app itself would. It changes nothing.
From it the person can go straight to changing the server.

The second, "A synced folder is missing", looks at each synced folder on this computer and says whether
its marker is there and belongs to the right vault. It reaches no network. From it the person can find
the folder or stop syncing it.

## Where it starts

`openTroubleshoot` in `src/main/views/troubleshoot-window.ts`, from the tray. The page is
`src/renderer/troubleshoot.ts`.

## How the page and main talk

Main owns the list of checks and everything each one does. The page names a check by the id main gave
it and shows what comes back. Nothing takes an address from the page.

| Channel                                    | Main side                                      |
| ------------------------------------------ | ---------------------------------------------- |
| `dockvault:troubleshoot.checks`            | `checks()`: the ids and titles                 |
| `dockvault:troubleshoot.describe`          | `describe(id)`: the facts and the legs to show |
| `dockvault:troubleshoot.probe`             | `probe(id)`: run the check                     |
| `dockvault:troubleshoot.open-server-setup` | `openServerSetupFromTroubleshoot`              |
| `dockvault:troubleshoot.relocate`          | `relocateFolder(vaultId)`                      |
| `dockvault:troubleshoot.close`             | closes the window                              |

Each is gated by `fromTroubleshootPage` in `registerIpc()`.

## Control flow

### Opening

1. `openTroubleshoot` shows the open window or creates a sandboxed one on the `troubleshoot.html` shell
   page. It cannot navigate or open popups.
2. `createTroubleshoot(io)` (`views/troubleshoot.ts`) gets four functions:
   - `serverState`: `serverConfigState()`
   - `verify`: `verifySetup(fields, { httpJson: mainHttpJson })` from `core/setup-verify.ts`
   - `syncedFolders`: the enabled entries from the sync configuration
   - `inspectFolder`: reads the marker with `folderMarker.readMarker` and compares its vault id

### "Cannot connect to the server" (`server-connection`)

1. `describe` lists the saved server and SFTP address, says when `DOCKVAULT_SERVER` overrides them, and
   offers "Change server…" unless the address comes from that variable.
2. `probe` calls `io.verify` with the saved origin and SFTP endpoint. This is the same `verifySetup`
   that [server setup](server-setup.md) runs, with the same two legs, `api` and `sftp`.
3. `apiState`, `sftpState`, `apiSentence` and `sftpSentence` turn each leg into a light and a sentence.
   `verdictOf` gives the one verdict.

### "A synced folder is missing" (`folder-missing`)

1. `probe` calls `inspectFolder` for each synced folder. The answer is `ok`, `folder-missing`,
   `folder-marker-missing`, `folder-marker-unreadable` or `folder-other-vault`.
2. A folder that is not `ok` gets an action that opens `relocateFolder`. See
   [synced folders](synced-folders.md).

## Rules the code enforces

- Troubleshoot only reads. It never writes a setting, a marker or a credential.
- It checks only the saved addresses, never one the page sends.
- The server check runs the same verification as setup, so the two never disagree.
- The folder check reaches no network, so it works without signing in.

## Tests

- `test/main/views/troubleshoot.test.mts`.
- By hand under Electron: `test/main/security/troubleshoot-check.mts`.
