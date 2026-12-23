/*
 * The words a person reads when a synced folder is not where it was: the offer to find it, why a picked
 * folder was refused, and why the settings could not be saved. Text only; index.ts shows the dialogs.
 */

// Why the sync settings could not be written: the one known cause has its own remedy (the same sentence the
// Computers window shows); anything else is a plain try-again.
function configWriteTrouble(err: unknown): string {
  const e = err as { code?: unknown } | null | undefined;
  if (e && e.code === 'CONFIG_UNREADABLE')
    return 'Your sync settings could not be read, so nothing was changed. This usually clears up after unlocking your login keychain, then closing DockVault and starting it again.';
  return "DockVault couldn't update its sync settings just now. Nothing was changed. Try again in a moment.";
}

// The words for the offer: what is known, what is not, and what each button does. Paths named here are the
// person's own, shown on their own screen only. "Marker" is explained once, in the trailer.
function relocateDetail(
  name: string,
  lastPath: string,
  reason: string | null | undefined,
  candidates: string[],
  placement: string | null | undefined,
): string {
  const where = `It was at ${lastPath}.`;
  let what: string;
  switch (reason) {
    case 'folder-marker-missing':
      what = `${where} A folder is there now, but it isn't the one DockVault was syncing. If you moved the original folder, find it; if you made a fresh folder on purpose, stop syncing here and set ${name} up again.`;
      break;
    case 'folder-other-vault':
      what = `${where} The folder there now is synced by a different vault. Find ${name}'s own folder, or stop syncing here.`;
      break;
    case 'folder-marker-unreadable':
      what = `${where} The folder there has a DockVault marker file that can't be read, so DockVault can't tell whether it is ${name}'s folder. If it is, choose Stop syncing here, then Set up sync… from the tray and pick this same folder; nothing in it is lost.`;
      break;
    case 'folder-ambiguous':
      what = `${where} Two or more folders now look like ${name}'s (a copy was made):\n${candidates.map((c) => `• ${c}`).join('\n')}\nChoose the one to keep syncing (the picker opens at the first); the others are left as they are.`;
      break;
    case 'folder-moved-rejected':
      what = `${where} It is now at ${candidates[0] || 'a new location'}, but DockVault doesn't sync there (${placementWords(placement)}). Move the folder back, or to a folder of your own like Documents, then press Find the folder… and point at it — or stop syncing here.`;
      break;
    case 'folder-found-elsewhere':
      what = `${where} A folder that looks like ${name}'s is at ${candidates[0] || 'another place'}, but it isn't the same folder as before — it may be a copy of it, or the folder may have moved to another drive. If it is the right one, press Confirm the folder… and pick it; DockVault syncs it from here on. If not, find the right folder, or stop syncing here.`;
      break;
    case 'folder-marker-unwritable':
      what = `${where} DockVault can't write its hidden marker file there — the folder may be read-only. Make the folder writable and press Find the folder… to pick it again, or stop syncing here.`;
      break;
    default:
      what = `${where} It may have been moved, renamed, or deleted, or it may be on a drive that isn't plugged in. Nothing is synced until it is found, and no files are touched meanwhile. If you plug the drive back in or put the folder back, syncing carries on by itself.`;
  }
  return `${what}\n\n${findVerb(reason)} lets you point at it; DockVault accepts only the same folder, which it knows by the hidden marker file it left there when the sync was set up. Stop syncing here forgets this sync on this computer. Either way, your files and the vault on the server are not touched.`;
}
function findVerb(reason: string | null | undefined): string {
  return reason === 'folder-ambiguous'
    ? 'Choose the folder…'
    : reason === 'folder-found-elsewhere'
      ? 'Confirm the folder…'
      : 'Find the folder…';
}

// The placement rule a found folder fell foul of, in a few words (the setup screen's own refusal sentences carry more).
function placementWords(reason: string | null | undefined): string {
  switch (reason) {
    case 'system-location':
      return "it's a system folder";
    case 'home-root-or-above':
      return "it's your whole home folder, or above it";
    case 'filesystem-root':
      return "it's the top of a drive";
    case 'app-data-dir':
      return "it's inside DockVault's own data";
    case 'overlaps-another-sync':
      return "it's inside, or around, another synced folder";
    case 'inside-cloud-sync':
      return "it's inside a cloud storage folder, which would sync the same files twice";
    default:
      return "it's not a place DockVault syncs";
  }
}

// A refused pick: what that folder is, and what to do instead. Each ends with a way forward.
function relocateRefusal(
  name: string,
  reason: string | null | undefined,
): { title: string; detail: string } {
  switch (reason) {
    case 'no-marker':
      return {
        title: `That isn't ${name}'s folder`,
        detail: `That isn't the folder DockVault was syncing for ${name}. If you want ${name} in a different folder, choose Not now, then Stop syncing here, then Set up sync… from the tray and pick that folder.`,
      };
    case 'other-sync':
      return {
        title: `That isn't ${name}'s folder`,
        detail: `That folder is synced by a different vault, not ${name}. Point at the folder ${name} was using, or stop syncing here.`,
      };
    case 'marker-unreadable':
      return {
        title: `That folder can't be recognised`,
        detail: `That folder has a DockVault marker file that can't be read, so DockVault can't tell whether it is ${name}'s folder. If it is, choose Not now, then Stop syncing here, then Set up sync… from the tray and pick this same folder; nothing in it is lost.`,
      };
    case 'folder-missing':
      return {
        title: `That folder can't be opened`,
        detail:
          "DockVault can't open that folder. Check it is still there and try again, or choose Not now.",
      };
    default:
      return {
        title: `${name}'s folder can't be synced there`,
        detail: `That is ${name}'s folder, but DockVault doesn't sync in that place (${placementWords(reason)}). Move the folder somewhere of your own, like Documents, then try again.`,
      };
  }
}

export { configWriteTrouble, relocateDetail, findVerb, relocateRefusal };
