# This computer's sync identity

[Back to the architecture overview](../README.md)

## What the person sees

A computer set up to sync has its own identity in the account. Vaults are granted to that computer, one
by one, and it syncs them with its own credential. This is why sync keeps working while DockVault or the
screen is locked, and why the person can revoke one vault or the whole computer.

Most of this is invisible. The person sees it when something goes wrong:

- the computer was removed or its identity expired: the tray offers to set it up again
- the identity cannot be read for a while: the tray offers to reset it
- vaults still sync through the sign-in from an older version: the app offers to move them onto this
  computer's identity
- a vault with a password could not be granted because it was not open: the grant finishes after the
  vault is opened

## Where it starts

`src/main/device/device-setup.ts` holds the wiring. The pure logic is in the other files in
`src/main/device/`:

| File                      | What it does                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `device-register.ts`      | Registers and forgets the computer, checks server support, counts unreadable reads. |
| `device-secret-store.ts`  | Stores the secret through `safeStorage`, with the rotating and stale marks.         |
| `device-refresh.ts`       | Rotates the secret and decides what a leftover rotating mark means.                 |
| `device-grant.ts`         | Grants a vault to the computer and records it.                                      |
| `device-grant-store.ts`   | The local record of granted vaults.                                                 |
| `device-pending-grant.ts` | Grants waiting for a vault password.                                                |
| `device-grant-resume.ts`  | Finishes pending grants.                                                            |
| `device-mint.ts`          | Mints an SFTP credential with the device secret.                                    |
| `device-migrate.ts`       | Decides which vaults can move from the sign-in to the device identity.              |
| `device-http.ts`          | The HTTP client for the device endpoints.                                           |

Registration happens in the sync wizard. See [setting up sync](sync-setup.md).

## Control flow

### Is the identity live?

`deviceIdentityLive()` reads the stored status for the saved server. It is live when the status is `ok`
or `rechecking`, or when the identity is marked stale and waiting for the person. The status hub and the
scheduler use it to decide whether a vault can sync while the account is locked.

### Rotating the secret

`tickDeviceRefresh` runs every hour and 17 seconds after the scheduler starts. It returns at once in
smoke mode, while a refresh is running, or when the computer is offline.

1. If the secret carries a rotating mark from an earlier run, `reconcileSurvivedRotation` runs instead.
   It lists the account's devices and passes this computer's row to `reconcileRotationMarker`:
   - `clear`: the server's epoch equals the stored one. The rotation never happened, so the mark goes.
   - `stale`: the server's epoch is newer. This side lost the new secret, so the identity is stale.
   - `revoked`: the row is gone or inactive. The secret is cleared.
   - `keep`: anything uncertain. The mark stays until the next pass.
2. Otherwise it reads the secret. When `isRotationDue` says the secret is older than `ROTATE_AFTER_MS`
   (24 hours), `refreshDeviceSecret` rotates it:
   1. mark the secret as rotating
   2. ask the server for a new secret
   3. store the new secret and clear the mark
3. If `identityIsStaleAfter` says the result left the identity unusable, `markDeviceSecretStale` records
   it on disk, `syncIdentityChanged` clears the scheduler's holds and back-off, and `tickSync` runs.

### Setting it up again, or resetting it

- "Set up again" in the tray calls `runDeviceSetupAgain`. It registers the computer again and restores
  the vaults it had granted.
- `tickSync` counts ticks in a row where the identity cannot be read (`nextUnreadableStreak`). After
  `DEVICE_UNREADABLE_RESET_THRESHOLD` (3) ticks, about 15 minutes, the tray adds a reset item. It calls
  `resetDeviceIdentity`, which asks first, then calls `forgetDevice`, clears the pending grants and the
  migration offer, calls `syncIdentityChanged` and runs `tickSync`.

Both take `appState.syncFlowBusy`, so neither runs beside the wizard or another sync flow.

### Finishing pending grants

`maybeResumeDeviceGrants` runs at the end of every `tickSync`. With a live identity, a signed-in
account and at least one pending grant, it calls `resumePendingGrants` (`device-grant-resume.ts`). A vault
with a password gets it from `pullVaultUnlock`, which reads it from the main window only while that vault
is open there. A
wrong password is not tried again until the vault is unlocked again.

### Moving old set-ups

`maybeOfferDeviceMigration` runs after a lock lifts and from `tickSync`. When the server supports
device sync and some vaults still sync through the sign-in, it offers to move them. Accepting opens the
sync wizard. `computeMigration` builds what the tray shows.

## Rules the code enforces

- The device secret is stored only through `safeStorage` and is zeroed in memory after use.
- A rotating mark is lifted only on an exact epoch match. Doubt keeps it.
- A stale identity is recorded on disk, so a restart never presents a retired secret.
- Removing the computer on the server always clears it locally too, even when the server cannot be
  reached.
- A wrong vault password is not retried with the same unlock.

## Tests

- `test/main/device/device-register.test.mts`, `test/main/device/device-secret-store.test.mts`,
  `test/main/device/device-refresh.test.mts`, `test/main/device/device-grant.test.mts`,
  `test/main/device/device-grant-store.test.mts`, `test/main/device/device-pending-grant.test.mts`,
  `test/main/device/device-grant-resume.test.mts`, `test/main/device/device-mint.test.mts`,
  `test/main/device/device-migrate.test.mts`, `test/main/device/device-http.test.mts`,
  `test/main/device/device-sync-states.test.mts`.
- By hand under Electron: `test/main/device/device-sync-check.mts`, `test/main/device/device-lock-check.mts`,
  `test/main/device/device-wiring-check.mts`.
