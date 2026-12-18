/*
 * The enable-sync flow, as one testable sequence. The main process supplies the input/output surface
 * (list the vaults, present the pickers and dialogs, resolve + create the folder, persist) as injected
 * callbacks; this module drives the ORDER and the SAFETY decisions between them:
 *
 *   list Standard vaults -> pick one -> pick a local folder -> (resolve symlinks) -> classify it ->
 *   refuse + re-pick when unsafe -> warn + let the user reconsider a cloud-storage folder -> take an
 *   explicit consent -> derive the remote path from the chosen vault -> create the folder -> persist.
 *
 * Two invariants are enforced here in code, not by convention:
 *   - The remote path is ALWAYS remotePathForVault(the chosen vault's name), never anything the picker
 *     or a page could supply — so the stored target is structurally the vault's own directory.
 *   - The record is built by the credential-free constructor, so nothing credential-adjacent can be
 *     persisted.
 *
 * Nothing is written until the folder passes the hard checks AND the person consents; a cancel or a
 * refused-then-abandoned pick leaves no config behind.
 */

import { remotePathForVault, makeConfigEntry, classifyLocalTarget } from './sync-config';
import type { ClassifyContext, SyncConfigEntry } from './sync-config';
import * as relink from './relink';
import type { PickedMarker, PickMessage, PickVerdict } from './relink';

/** A vault offered in the picker. */
export interface VaultChoice {
  vaultId: string;
  vaultName: string;
  hasPassword?: boolean;
  configured?: boolean;
}

/** Who else can reach a folder. */
export interface FolderSharing {
  shares: string[];
  denies: string[];
}

/** What marking a folder returned. */
export interface FolderMark {
  syncId: string;
  markerId?: string | null;
}

/** What the person is asked to consent to before a folder starts syncing. */
export interface ConsentRequest {
  vaultId: string;
  vaultName: string;
  folder: string;
  nonEmpty: boolean;
}

/** Every side effect of the enable flow. The members marked optional turn their step off when absent. */
export interface EnableFlowIo {
  listVaults(): Promise<VaultChoice[]>;
  pickVault(vaults: VaultChoice[]): Promise<VaultChoice | null>;
  pickFolder(): Promise<string | null>;
  resolveReal(folder: string): string;
  classifyCtx(vaultId: string): ClassifyContext;
  confirmCloud(folder: string): Promise<boolean>;
  inspectFolderSharing?: ((folder: string) => Promise<FolderSharing | null>) | undefined;
  confirmMakePrivate(
    info: { folder: string } & FolderSharing,
  ): Promise<'make-private' | 'choose-different' | 'cancel'>;
  makePrivate?: ((folder: string) => Promise<{ ok: boolean; reason?: string }>) | undefined;
  isNonEmptyDir?: ((folder: string) => boolean) | undefined;
  confirmConsent(info: ConsentRequest): Promise<boolean | 'choose-different'>;
  readMarker?: ((folder: string) => PickedMarker) | undefined;
  knownFolderFor?: ((vaultId: string) => string | null) | undefined;
  vaultNameFor?: ((vaultId: string) => string | null) | undefined;
  confirmReuse?:
    | ((
        info: PickMessage & { reuse: PickVerdict; folder: string },
      ) => Promise<boolean | 'choose-different'>)
    | undefined;
  ensureFolder(folder: string): void;
  markFolder?: ((folder: string, vaultId: string) => FolderMark | string | null) | undefined;
  onRefuse(reason: string): void | Promise<void>;
  save(entry: SyncConfigEntry): void | Promise<void>;
}

export type EnableFlowResult =
  | { enabled: true; entry: SyncConfigEntry }
  | { enabled: false; cancelled?: boolean; reason?: string; vaultName?: string };

/**
 * @param {object} io injected input/output surface
 * @param {() => Promise<Array<{vaultId:string,vaultName:string}>>} io.listVaults  main-side Standard-only fetch
 * @param {(vaults:Array) => Promise<{vaultId:string,vaultName:string}|null>} io.pickVault  null => cancel
 * @param {() => Promise<string|null>} io.pickFolder  native directory picker; null => cancel
 * @param {(p:string) => string} io.resolveReal  resolve symlinks to the real absolute target
 * @param {() => object} io.classifyCtx  fresh { home, userData, refuseRoots, existingFolders }
 * @param {(folder:string) => Promise<boolean>} io.confirmCloud  a cloud-folder warning; true => use anyway
 * @param {(folder:string) => Promise<{shares:string[],denies:string[]}>} [io.inspectFolderSharing]  optional: report
 *   principals that currently have access to the picked folder beyond the owner (win32); default => nothing shared
 * @param {(info:{folder:string,shares:string[],denies:string[]}) => Promise<'make-private'|'choose-different'|'cancel'>} [io.confirmMakePrivate]
 *   the folder-privacy consent gate, shown ONLY when the folder is shared; its explicit "make-private" is the sole trigger
 *   to strip access — declining never strips
 * @param {(folder:string) => Promise<{ok:boolean,reason?:string}>} [io.makePrivate]  make the folder owner-only AFTER consent
 * @param {(o:{vaultId:string,vaultName:string,folder:string,nonEmpty:boolean}) => Promise<boolean|'choose-different'>} io.confirmConsent
 *   the readable-copies consent; 'choose-different' sends the person back to the folder pick, false leaves
 * @param {(folder:string) => void} io.ensureFolder  create the folder not-world-accessible (idempotent)
 * @param {(reason:string) => (void|Promise<void>)} io.onRefuse  surface why a folder was refused
 * @param {(entry:object) => (void|Promise<void>)} io.save  persist the accepted entry
 * @returns {Promise<{enabled:boolean, entry?:object, cancelled?:boolean, reason?:string}>}
 */
async function runEnableFlow(io: EnableFlowIo): Promise<EnableFlowResult> {
  const vaults = await io.listVaults();
  if (!Array.isArray(vaults) || vaults.length === 0)
    return { enabled: false, reason: 'no-standard-vaults' };

  const vault = await io.pickVault(vaults);
  if (!vault) return { enabled: false, cancelled: true };
  // The selection MUST be a member of the server-fetched Standard list. The list is
  // server-authoritative and excludes zero-knowledge vaults; enforcing membership here means a
  // substituted or non-eligible vault id can never be persisted (which would later route the wrong
  // vault through the server-decrypt sync). Server-authoritative list AND server-honoured selection.
  if (!vaults.some((v) => v.vaultId === vault.vaultId))
    return { enabled: false, reason: 'vault-not-eligible' };

  // Derive + validate the remote from the chosen vault BEFORE any folder pick or consent. A name that
  // cannot be a safe single path segment ('/'|'\'|control char) then fails SPECIFICALLY and early,
  // never with a generic dead-end after the person has already consented.
  let remotePath: string;
  try {
    remotePath = remotePathForVault(vault.vaultName);
  } catch {
    return { enabled: false, reason: 'bad-vault-name', vaultName: vault.vaultName };
  }

  // Re-pick until a folder is accepted, or the person cancels.
  for (;;) {
    const picked = await io.pickFolder();
    if (!picked) return { enabled: false, cancelled: true };

    const resolved = io.resolveReal(picked); // the REAL target, after any symlink
    // Pass the vault being (re)configured so its OWN current folder is not counted as an overlap
    // (re-running setup and re-picking the same folder must not be refused as "another vault syncs here").
    const verdict = classifyLocalTarget(resolved, io.classifyCtx(vault.vaultId));
    if (!verdict.ok) {
      await io.onRefuse(verdict.reason);
      continue;
    }
    if (verdict.warn === 'inside-cloud-sync') {
      const useAnyway = await io.confirmCloud(resolved);
      if (!useAnyway) continue; // "choose another folder"
    }

    // A folder the person picked may already be shared with other accounts (an explicit foreign ACE) or
    // carry a deny. Syncing needs it owner-only, but that access is NEVER stripped silently: if the folder
    // is shared, a consent gate is shown, and only its explicit "make it private" makes the folder
    // owner-only. Declining strips nothing — the person either picks a different folder or abandons setup.
    const sharing = io.inspectFolderSharing
      ? await io.inspectFolderSharing(resolved)
      : { shares: [], denies: [] };
    const shares = (sharing && sharing.shares) || [];
    const denies = (sharing && sharing.denies) || [];
    if (shares.length || denies.length) {
      const decision = await io.confirmMakePrivate({ folder: resolved, shares, denies });
      if (decision === 'choose-different') continue; // re-pick, nothing stripped
      if (decision !== 'make-private') return { enabled: false, cancelled: true }; // declined -> no strip, nothing saved
      const made = io.makePrivate
        ? await io.makePrivate(resolved)
        : { ok: false, reason: 'folder-problem' };
      if (!made.ok) {
        await io.onRefuse(made.reason || 'folder-problem');
        continue;
      } // couldn't secure -> re-pick, never a dead-end
    }

    // WHAT THIS FOLDER HAS ALREADY BEEN USED FOR, said before anything is written to it.
    //
    // A folder can arrive carrying a marker from an earlier sync — this vault's, or another vault's, or one
    // that cannot be read. Setting up used to act on all three silently: it kept the sync id when the vault
    // matched and otherwise overwrote the marker without a word, which quietly took another vault's folder
    // identity away. It also said nothing about the sync BASELINE, so a person re-linking a folder they
    // synced last month got "waiting to start" and a long first run with nothing to explain either.
    //
    // Asked BEFORE the consent below, because it can change the answer to it: someone told that this folder
    // belongs to another vault may well pick a different one.
    if (typeof io.readMarker === 'function') {
      const reuse = relink.classifyPick({
        marker: io.readMarker(resolved),
        vaultId: vault.vaultId,
        folder: resolved,
        knownFolder:
          typeof io.knownFolderFor === 'function' ? io.knownFolderFor(vault.vaultId) : null,
      });
      const say = relink.pickMessage(reuse, {
        vaultName: vault.vaultName,
        otherVaultName:
          reuse.otherVaultId && typeof io.vaultNameFor === 'function'
            ? io.vaultNameFor(reuse.otherVaultId)
            : null,
      });
      // 'fresh' says nothing — a first setup should not be interrupted to be told it is one.
      if (say && typeof io.confirmReuse === 'function') {
        const go = await io.confirmReuse({ ...say, reuse, folder: resolved });
        if (go === 'choose-different') continue; // re-pick, nothing written, no marker taken over
        if (go !== true) return { enabled: false, cancelled: true };
      }
    }

    // Consent is two-way and folder-aware: a bisync uploads the folder's existing (and future)
    // contents into the server-readable vault, so the consent must know whether the folder is non-empty.
    const nonEmpty = typeof io.isNonEmptyDir === 'function' ? !!io.isNonEmptyDir(resolved) : false;
    const consented = await io.confirmConsent({
      vaultId: vault.vaultId,
      vaultName: vault.vaultName,
      folder: resolved,
      nonEmpty,
    });
    if (consented === 'choose-different') continue; // back to the folder pick, nothing written
    if (consented !== true) return { enabled: false, cancelled: true };

    // The remote is ALWAYS the value derived from the chosen vault above — never a picker/renderer value.
    io.ensureFolder(resolved);
    // The folder gets its identity now: a hidden marker in its root carrying a fresh sync id (folder-marker.js),
    // so a later rename or move is followed by the marker, never guessed from the path. A marker already there
    // for this same vault (the folder was synced before) is kept, so its identity stays stable across set-ups.
    let mark: FolderMark | string | null = null;
    if (typeof io.markFolder === 'function') {
      try {
        mark = io.markFolder(resolved, vault.vaultId);
      } catch {
        mark = null;
      }
      if (!mark) {
        await io.onRefuse('folder-problem');
        continue;
      } // a folder that refuses the marker is re-picked, never a dead end
      if (typeof mark === 'string') mark = { syncId: mark };
    }
    // consented: the two-way readable-copies consent was just given (confirmConsent above), so the first
    // scheduled upload does not re-ask; a config written before this flag existed re-asks, fail-safe.
    const entry = makeConfigEntry({
      vaultId: vault.vaultId,
      vaultName: vault.vaultName,
      localFolder: resolved,
      remotePath,
      enabled: true,
      consented: true,
      ...(mark
        ? { syncId: mark.syncId, ...(mark.markerId ? { markerId: mark.markerId } : {}) }
        : {}),
    });
    await io.save(entry);
    return { enabled: true, entry };
  }
}

export { runEnableFlow };
