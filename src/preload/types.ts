/*
 * What the app's pages and the main process say to each other: every message, what it carries, and what
 * comes back. The preload sends these, the pages in src/renderer read the answers, and main replies.
 *
 * Types only. Nothing here exists when the app runs, so main still has to check whatever a page sends it.
 *
 * A page is a plain script and cannot import. It names a type from here as import('../preload/types').Name.
 */

// --- The app ---------------------------------------------------------------------------------------------

/** Which build this is (build-stamp.js). `stamped` is false for a build that does not say. */
export interface BuildStamp {
  version: string | null;
  commit: string | null;
  date: string | null;
  stamped: boolean;
}

export interface AppInfo {
  version: string;
  platform: string;
  channel: string;
  /** How the operating system protects saved keys: A software, B hardware, C not at all. */
  keyProtection: 'A' | 'B' | 'C' | null;
  /** False when nothing can be kept between launches. */
  persistence: boolean;
  // The shell's own pages only; the interface the server supplies gets none of these three.
  build?: BuildStamp;
  buildLine?: string;
  buildNote?: string | null;
}

export interface LockState {
  state: 'unlocked' | 'locking' | 'locked' | 'lock-error' | 'account-active';
  reason: string | null;
}

// --- Setting up the server (server-setup.js, setup-verify.js) ---------------------------------------------

export interface ServerState {
  mode: 'first-run' | 'change';
  status: 'absent' | 'unreadable' | 'ok' | 'env';
  host: string | null;
  /** The saved file transfer address as "host:port". */
  sftp: string | null;
}

/** How the server address answered (server-probe.js). 'failed' is a fault in the check itself. */
export type ApiKind =
  | 'ok'
  | 'degraded'
  | 'empty'
  | 'malformed'
  | 'http-refused'
  | 'unreachable'
  | 'tls-untrusted'
  | 'tls-not-offered'
  | 'not-dockvault'
  | 'redirected'
  | 'failed';

export interface ApiCheck {
  kind: ApiKind;
  host?: string;
  /** The address the person typed, when the server redirected somewhere else. */
  from?: string;
  loopback?: boolean;
  plainHttp?: boolean;
  plainHttpAddress?: string;
}

/** How the file transfer address answered (sftp-probe.js). */
export type SftpKind =
  | 'ok'
  | 'not-needed'
  | 'empty'
  | 'malformed'
  | 'unreachable'
  | 'not-ssh'
  | 'ssh-unsupported'
  | 'host-key-unverified'
  | 'failed';

export interface SftpCheck {
  kind: SftpKind;
  host: string;
  port: number;
  /** The host as the network uses it, when it differs from the readable form in `host`. */
  ascii?: string;
  fingerprint?: string;
}

export interface SyncSupport {
  kind: 'supported' | 'unsupported' | 'unknown' | 'not-checked';
}

export interface ServerCheck {
  api: ApiCheck;
  sync: SyncSupport;
  sftp: SftpCheck;
  /** Both addresses are good enough to connect. */
  proceed: boolean;
  endpoint: { host: string; port: number } | null;
}

export interface ConnectOutcome extends Omit<ApiCheck, 'kind'> {
  kind: ApiKind | 'not-verified' | 'needs-confirm' | 'not-allowed' | 'save-failed' | 'refused';
  origin?: string;
  verify?: ServerCheck;
}

// --- Sync status (sync-status-model.js) -------------------------------------------------------------------

export type SyncState =
  | 'up-to-date'
  | 'waiting'
  | 'syncing'
  | 'paused'
  | 'needs-decision'
  | 'sync-problem'
  | 'unavailable'
  | 'not-configured';

/** What one vault can be. 'not-configured' is only ever the answer for the whole app. */
export type VaultState = Exclude<SyncState, 'not-configured'>;

/** A transfer in flight, as numbers only: never a path or a file name. */
export interface TransferProgress {
  files: number | null;
  filesTotal: number | null;
  bytes: number | null;
  bytesTotal: number | null;
  percent: number | null;
  /** How many files are moving at once. */
  transferring: number;
  /** One percentage per moving file. */
  fileProgress: number[];
}

/** Whose credentials a sync uses: this computer's own, or the account's sign-in. */
export type SyncPath = 'device' | 'account';

export interface VaultStatus {
  /** The vault's id. */
  vault: string;
  state: VaultState;
  reason: string | null;
  sub?: string | null;
  installed?: string | null;
  running: boolean;
  resyncRequired: boolean;
  progress: TransferProgress | null;
  retryAt: number | null;
  lastSyncedAt: number | null;
  via?: SyncPath;
  /** The sentence for `reason`. Sent to the Computers window only. */
  reasonText?: string | null;
}

export interface SyncStatus {
  state: SyncState;
  label: string;
  reason: string | null;
  sub?: string | null;
  installed?: string | null;
  retryAt?: number | null;
  progress?: TransferProgress | null;
  online?: boolean;
  vaults: VaultStatus[];
  condition: 'unavailable' | 'not-configured' | null;
}

// --- The sync status window (status-view.js) --------------------------------------------------------------

export interface StatusTransfer {
  percent: number | null;
  bytes: number | null;
  bytesTotal: number | null;
  files: number | null;
  filesTotal: number | null;
  /** 0 to 1, or null when there is no total to measure against. */
  fraction: number | null;
}

export interface StatusItem {
  vaultId: string;
  name: string;
  folder: string | null;
  enabled: boolean;
  /** Whether the folder is watched for changes; null when no folder is. */
  live: boolean | null;
  state: VaultState | 'off' | null;
  running: boolean;
  note: string | null;
  lastSynced: string | null;
  transfer: StatusTransfer | null;
}

export interface StatusModel {
  headline: string | null;
  state: SyncState | null;
  items: StatusItem[];
  empty: boolean;
}

// --- The Computers window (manage-view.js) ----------------------------------------------------------------

/** The state of this computer's sync identity. */
export type IdentityStatus =
  | 'ok'
  | 'absent'
  | 'stale'
  | 'rechecking'
  | 'unreadable'
  | 'absent-for-this-server'
  | 'no-secure-store';

/** How a vault set up here stands with this computer. See standingOf in manage-view.js. */
export type VaultStanding = 'device' | 'account' | 'withdrawn' | 'removed' | 'identity';

/** A vault's side on this computer. */
export interface LocalVault {
  folder: string;
  enabled: boolean;
  state: VaultState | null;
  reason: string | null;
  running: boolean;
  lastSyncedAt: number | null;
  progress: TransferProgress | null;
  via: SyncPath;
  reasonText: string | null;
}

export interface VaultCard {
  vaultId: string;
  name: string;
  granted: boolean;
  grantedAt: string | null;
  standing: VaultStanding;
  /** Where the vault's files are on the server. */
  remote: string;
  local: LocalVault | null;
}

export interface Computer {
  deviceId: string;
  label: string;
  isActive: boolean;
  createdAt: string | null;
  lastSeen: string | null;
  expiresAt: string | null;
  isThis: boolean;
  /** Null when they could not be listed; `vaultsUnavailable` then says why. */
  vaults: VaultCard[] | null;
  vaultsUnavailable: string | null;
  identityNote: IdentityStatus | null;
}

/** This computer, when it is not one of the account's listed computers. */
export interface UnlistedComputer {
  status: IdentityStatus | 'not-listed';
  vaults: VaultCard[];
}

export type ManageModel =
  | { kind: 'sign-in' | 'unsupported' | 'unavailable'; reason?: string }
  | {
      kind: 'ok';
      serverHost: string;
      remoteHost: string;
      thisComputer: { deviceId: string | null; status: IdentityStatus; registered: boolean };
      computers: Computer[];
      local: UnlistedComputer | null;
    };

/** What the Computers page may ask for. */
export type ManageAction =
  | { kind: 'revoke-grant'; deviceId: string | null; vaultId: string }
  | { kind: 'revoke-computer' | 'remove-computer'; deviceId: string }
  | { kind: 'stop-sync' | 'sync-now' | 'relocate-folder'; vaultId: string };

/** The same request as the preload sends it: nothing but a kind and two ids, all text. */
export interface ManageRequest {
  kind: string;
  deviceId: string | undefined;
  vaultId: string | undefined;
}

export interface ManageResult {
  ok: boolean;
  reason?: string;
  /** For a "Sync now" turned away: how long until the next one is allowed. */
  retryInSec?: number;
  cause?: 'channel-refused' | 'auth-failed' | null;
}

// --- The Troubleshoot window (troubleshoot.js) ------------------------------------------------------------

export interface TroubleshootCheck {
  id: string;
  title: string;
}

export type TroubleshootAction =
  | { kind: 'setup-server' | 'change-server'; label: string }
  | { kind: 'relocate-folder'; label: string; vaultId: string };

/** What is set up, for one check, before anything is tried. */
export interface TroubleshootPicture {
  id: string;
  title: string;
  intro: string;
  facts: { label: string; value: string; mono: boolean }[];
  legs: { id: string; label: string }[];
  canProbe: boolean;
  note: string;
  action: TroubleshootAction | null;
}

export interface TroubleshootLeg {
  id: string;
  label: string;
  state: 'ok' | 'warn' | 'bad' | 'skip' | 'idle';
  text: string;
  detail?: string;
}

export interface TroubleshootVerdict {
  state: 'ok' | 'partial' | 'bad';
  text: string;
}

/** What one run of a check found. `ran` is false when it could not run at all. */
export interface TroubleshootResult {
  id: string;
  ran: boolean;
  legs: TroubleshootLeg[];
  notes: string[];
  verdict: TroubleshootVerdict | null;
  action?: TroubleshootAction | null;
}

// --- The sync setup wizard (sync-wizard.js) ---------------------------------------------------------------

/** What happened to a vault that already synced here through the sign-in. */
export interface MovedVault {
  vaultId: string;
  vaultName: string;
  outcome: string;
  reason: string | null;
  message: string;
}

/** Every question the wizard can ask or statement it can make, with the facts each one carries. */
export interface WizardFacts {
  'sign-in': object;
  unsupported: { reason: 'too-old' | 'unknown' };
  'computer-problem': { status: IdentityStatus };
  failed: { reason: string; vaultName?: string | null; moved?: MovedVault[] };
  'no-vaults': { moved: MovedVault[] };
  'sftp-address': {
    suggestion: string;
    previous: { kind: SftpKind; host: string; port: number; text: string } | null;
  };
  'set-up-computer': { label: string; switchFrom: string | null };
  'register-failed': { reason: string; switched: boolean; outcome: string };
  'move-existing': { vaults: { vaultId: string; vaultName: string; hasPassword: boolean }[] };
  moved: { moved: MovedVault[] };
  'done-moved': { moved: MovedVault[] };
  'pick-vault': {
    vaults: { vaultId: string; vaultName: string; hasPassword: boolean; configured: boolean }[];
    someExcluded: boolean;
  };
  'pick-folder': {
    vaultName: string;
    currentFolder: string | null;
    refusal: { reason: string; message: string } | null;
  };
  'confirm-cloud': { folder: string; service: string; message: string };
  'confirm-reuse': { folder: string; heading: string; message: string; takeover: boolean };
  'confirm-make-private': { folder: string; shares: string[]; denies: string[] };
  consent: {
    vaultId: string;
    vaultName: string;
    folder: string;
    nonEmpty: boolean;
    priorFolder: string | null;
    outsideProfile: boolean;
    message: string;
  };
  done: {
    vaultName: string;
    folder: string;
    via: SyncPath;
    outcome: string;
    reason: string | null;
    message: string;
    moved: MovedVault[];
  };
}

export type WizardKind = keyof WizardFacts;

/** One question of a given kind. `terminal` marks a closing statement, which takes no answer. */
export type WizardQuestionOf<K extends WizardKind> = WizardFacts[K] & {
  id: number;
  kind: K;
  terminal: boolean;
};

export type WizardQuestion = { [K in WizardKind]: WizardQuestionOf<K> }[WizardKind];

/** A vault id, a yes or no, a fixed word or a typed address. Null leaves the wizard. */
export type WizardAnswer = string | boolean | null;

// --- The messages -----------------------------------------------------------------------------------------

/**
 * Everything the preload asks main: the channel, what is sent, and the answer. A null answer usually means
 * main refused the sender, since most channels answer only their own page in its own window.
 */
export interface IpcRequests {
  'dockvault:app.info': () => AppInfo;
  'dockvault:sync.status': () => SyncStatus;

  'dockvault:server.state': () => ServerState | null;
  'dockvault:server.check': (args: { input: string; sftp: string }) => ServerCheck | null;
  'dockvault:server.connect': (args: {
    input: string;
    sftp: string;
    replaceUnreadable: boolean;
  }) => ConnectOutcome;

  'dockvault:wizard.state': () => WizardQuestion | null;
  'dockvault:wizard.answer': (args: { id: number; value: WizardAnswer }) => boolean;
  'dockvault:wizard.close': () => null;
  'dockvault:wizard.open-app': () => null;

  'dockvault:manage.model': () => ManageModel | null;
  'dockvault:manage.act': (args: ManageRequest) => ManageResult;
  'dockvault:manage.open-setup': () => null;
  'dockvault:manage.open-status': () => null;
  'dockvault:manage.close': () => null;

  'dockvault:status.model': () => StatusModel | null;

  'dockvault:troubleshoot.checks': () => TroubleshootCheck[];
  'dockvault:troubleshoot.describe': (args: { id: string }) => TroubleshootPicture | null;
  'dockvault:troubleshoot.probe': (args: { id: string }) => TroubleshootResult | null;
  'dockvault:troubleshoot.open-server-setup': () => null;
  'dockvault:troubleshoot.relocate': (args: { vaultId: string }) => null;
  'dockvault:troubleshoot.close': () => null;

  'dockvault:vault.notice': (notice: VaultNotice) => boolean;
  'dockvault:vault.in-call': (active: boolean) => boolean;
}

/**
 * A call or message the vault page saw while it may be behind another window (views/vault-notices.ts). Main
 * checks every field and decides whether to show it; the page never chooses the words.
 */
export interface VaultNotice {
  kind: 'call' | 'call-over' | 'group-call' | 'message';
  id?: string | null;
  conversation?: string | null;
  name?: string | null;
  place?: string | null;
  video?: boolean;
  missed?: boolean;
}

/** Everything main pushes to a page unasked, on dockvault:evt:<name>. */
export interface IpcEvents {
  /** A dockvault:// link. Pages may listen, but main does not send this yet. */
  deeplink: unknown;
  lockstate: LockState;
  syncstatus: SyncStatus;
  wizard: WizardQuestion;
  /** Something the Computers or sync status window shows has changed. `at` is when, in epoch ms. */
  manage: { at: number };
}

/** Stops a subscription. */
export type Unsubscribe = () => void;

// --- window.dockvault -------------------------------------------------------------------------------------

type Answer<C extends keyof IpcRequests> = Promise<ReturnType<IpcRequests[C]>>;
type Subscribe<E extends keyof IpcEvents> = (cb: (payload: IpcEvents[E]) => void) => Unsubscribe;

/** What the preload gives a page as window.dockvault. The preload explains each member. */
export interface DockvaultApi {
  readonly app: {
    readonly info: () => Answer<'dockvault:app.info'>;
    readonly onDeepLink: Subscribe<'deeplink'>;
  };
  readonly lock: {
    readonly onState: Subscribe<'lockstate'>;
  };
  readonly server: {
    readonly state: () => Answer<'dockvault:server.state'>;
    readonly check: (input: string, sftp: string) => Answer<'dockvault:server.check'>;
    readonly connect: (
      input: string,
      sftp: string,
      options?: { replaceUnreadable?: boolean },
    ) => Answer<'dockvault:server.connect'>;
  };
  readonly sync: {
    readonly status: () => Answer<'dockvault:sync.status'>;
    readonly onStatus: Subscribe<'syncstatus'>;
  };
  readonly wizard: {
    readonly state: () => Answer<'dockvault:wizard.state'>;
    readonly answer: (id: number, value: WizardAnswer) => Answer<'dockvault:wizard.answer'>;
    readonly close: () => Answer<'dockvault:wizard.close'>;
    readonly openApp: () => Answer<'dockvault:wizard.open-app'>;
    readonly onQuestion: Subscribe<'wizard'>;
  };
  readonly manage: {
    readonly model: () => Answer<'dockvault:manage.model'>;
    readonly act: (action: ManageAction) => Answer<'dockvault:manage.act'>;
    readonly openSetup: () => Answer<'dockvault:manage.open-setup'>;
    readonly openStatus: () => Answer<'dockvault:manage.open-status'>;
    readonly close: () => Answer<'dockvault:manage.close'>;
    readonly onChanged: Subscribe<'manage'>;
  };
  readonly status: {
    readonly model: () => Answer<'dockvault:status.model'>;
    readonly onChanged: Subscribe<'manage'>;
  };
  readonly troubleshoot: {
    readonly checks: () => Answer<'dockvault:troubleshoot.checks'>;
    readonly describe: (id: string) => Answer<'dockvault:troubleshoot.describe'>;
    readonly probe: (id: string) => Answer<'dockvault:troubleshoot.probe'>;
    readonly openServerSetup: () => Answer<'dockvault:troubleshoot.open-server-setup'>;
    readonly relocateFolder: (vaultId: string) => Answer<'dockvault:troubleshoot.relocate'>;
    readonly close: () => Answer<'dockvault:troubleshoot.close'>;
  };
  readonly vault: {
    readonly notice: (notice: VaultNotice) => Answer<'dockvault:vault.notice'>;
    readonly inCall: (active: boolean) => Answer<'dockvault:vault.in-call'>;
  };
}

declare global {
  interface Window {
    /** Missing when a page is opened outside the app. */
    readonly dockvault?: DockvaultApi;
  }
}
