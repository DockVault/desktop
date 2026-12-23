/*
 * The Troubleshoot view: a list of checks, and for the chosen one a picture of what is set up plus a live
 * probe run from this computer right now. The page is a plain renderer of what a check hands back — facts
 * (label + value rows), legs (lights with a sentence each), notes, and a verdict — so a new check is a new
 * entry in the registry below and nothing else. The page never names what to probe: it sends a check id,
 * main reads the saved setting itself and probes that. Nothing here writes anything.
 *
 * The first check, "Cannot connect to the server", reuses the setup screen's verify (setup-verify.js):
 * the server address is asked its health route, the fixed device route says whether the server speaks
 * sync, and the saved SFTP address is reached for a host key it must prove. Each leg lights green, amber,
 * or red on its own, with a sentence about what that means and what to do next; the verdict above them
 * says only what the legs prove — never "reachable" when nothing answered, never green on a doubt.
 *
 * The outcome carries kinds, hosts, ports, and a public host-key fingerprint — never an error object, a
 * key line, a credential, or a local path. A verify that throws is reported as its own 'failed' kind, so
 * a bug is never read as "your connection is down".
 */

import type {
  TroubleshootCheck,
  TroubleshootLeg,
  TroubleshootPicture,
  TroubleshootResult,
  TroubleshootVerdict,
} from '../../preload/types';
import { formatSftpEndpoint, displaySftpEndpoint } from '../network/sftp-endpoint';
import type { SftpEndpoint } from '../network/sftp-endpoint';
import { toDisplayHost } from '../core/host-name';
import { apiIsGreen, failedVerify } from '../core/setup-verify';
import type { ApiProbe, SftpProbe, VerifyResult } from '../core/setup-verify';

/** The server setting in force, as far as this view reads it. */
export interface ServerState {
  status: string;
  origin: string | null;
  sftp: SftpEndpoint | null;
  envOverrides?: boolean;
}

/** A folder this computer syncs, and where it is expected. */
export interface SyncedFolder {
  vaultId: string;
  name: string;
  folder: string;
}

/** What the checks read and reach. None of it writes anything. */
export interface TroubleshootIo {
  serverState(): ServerState | null;
  verify(fields: { input: string; sftp: string }): Promise<Partial<VerifyResult> | null>;
  syncedFolders?(): Partial<SyncedFolder>[] | null;
  inspectFolder?(folder: string, vaultId: string): Promise<{ kind: string } | null>;
}

/** One entry of the registry. */
export interface Check extends TroubleshootCheck {
  describe(io: TroubleshootIo): TroubleshootPicture;
  probe(io: TroubleshootIo): Promise<TroubleshootResult>;
}

/** The Troubleshoot window's checks, as the renderer asks for them. */
export interface TroubleshootView {
  checks: () => TroubleshootCheck[];
  describe: (id: unknown) => TroubleshootPicture | null;
  probe: (id: unknown) => Promise<TroubleshootResult | null>;
}

interface Hints {
  change: string;
  add: string;
  landing: string;
}

const LEG_SERVER = 'Server';
const LEG_SFTP = 'File transfer (SFTP)';
const ADMIN = 'whoever runs your server';
// Where a fix leads. The saved addresses are changed from the setup screen; an address forced by the
// environment variable cannot be changed there, and the sentences must not send a person to a door that
// is not offered.
const HINTS: { saved: Hints; env: Hints } = {
  saved: {
    change: 'Use Change server… to enter it again.',
    add: 'Use Change server… to add one.',
    landing: 'use Change server… to enter the address it lands on.',
  },
  env: {
    change:
      "The address comes from the DOCKVAULT_SERVER environment variable, so it can't be changed here.",
    add: "The address comes from the DOCKVAULT_SERVER environment variable, so one can't be added here.",
    landing:
      "the address comes from the DOCKVAULT_SERVER environment variable, so it can't be changed here.",
  },
};

// --- Words -------------------------------------------------------------------------------------------

// The SFTP address a leg names, readable, with the ASCII form beside it when the verify says the two differ.
function endpointText(leg: Partial<SftpProbe> | null | undefined): string {
  if (!leg || !leg.host) return 'that address';
  const h = leg.host.includes(':') ? `[${leg.host}]` : leg.host;
  const ascii =
    typeof leg.ascii === 'string' && leg.ascii && leg.ascii !== leg.host
      ? ` (${leg.ascii}:${leg.port})`
      : '';
  return `${h}:${leg.port}${ascii}`;
}

// The server leg, as what happened and what to do. Only the host of the normalised origin is ever named.
function apiSentence(api: ApiProbe | null | undefined, hints = HINTS.saved): string {
  const host = (api && api.host) || 'the server';
  switch (api?.kind) {
    case 'ok':
      return api.from && api.from !== host
        ? `${api.from} sent DockVault to ${host}, which answered as a DockVault server.`
        : `${host} answered as a DockVault server.`;
    case 'degraded':
      return `${host} answered as a DockVault server, but it reports a problem on its side. Signing in may still work; if it doesn't, ask ${ADMIN}.`;
    case 'unreachable':
      return `Nothing answered at ${host}. Check that this computer is online and the server is up, and that nothing between them (a firewall, a VPN) is in the way.`;
    case 'tls-untrusted':
      return `${host} answered, but its certificate isn't trusted by this computer, so DockVault won't connect to it. Ask ${ADMIN} to install its certificate on this computer.`;
    // Something answered, but not over HTTPS: there is no certificate involved, so none is mentioned.
    case 'tls-not-offered':
      return api.loopback
        ? `${host} answered, but not over HTTPS. If it's a test server on this computer that uses plain HTTP, its address needs http:// in front. ${hints.change}`
        : `${host} answered, but not over HTTPS, so DockVault won't connect to it. Its HTTPS may be switched off or on another port — ask ${ADMIN}.`;
    case 'not-dockvault':
      return `Something answered at ${host}, but not a DockVault server. The saved address may be wrong, or the server may have moved. ${hints.change}`;
    case 'redirected':
      return `${host} now sends DockVault somewhere else. The server may have moved — ${hints.landing}`;
    case 'http-refused':
    case 'malformed':
    case 'empty':
      return `The saved server address isn't usable. ${hints.change}`;
    case 'failed':
      return "Couldn't run this check. Try again; if it keeps failing, restart DockVault.";
    default:
      return `Couldn't check ${host}.`;
  }
}

function sftpSentence(sftp: SftpProbe | null | undefined, hints = HINTS.saved): string {
  const at = endpointText(sftp);
  switch (sftp && sftp.kind) {
    case 'ok':
      return `${at} answered as an SFTP server and proved it is who it says it is.`;
    case 'not-needed':
      return "Not needed — this server doesn't sync folders from a computer, so there is no file transfer door to check. You can still sign in and use your files in the app.";
    case 'empty':
      return `No file transfer address is saved for this server, so folders can't sync from this computer. ${hints.add}`;
    case 'malformed':
      return `The saved file transfer address isn't usable. ${hints.change}`;
    case 'unreachable':
      return `Nothing answered at ${at}. The file transfer port may be closed, blocked (a firewall, a VPN), or changed — ask ${ADMIN} which port SFTP is on.`;
    case 'not-ssh':
      return `${at} answers, but not as an SFTP server — usually the wrong port. Ask ${ADMIN} which port SFTP is on.`;
    case 'ssh-unsupported':
      return `${at} is an SSH server, but not one DockVault can use. Ask ${ADMIN}.`;
    case 'host-key-unverified':
      return `${at} presented a host key it couldn't prove it owns, so DockVault won't use it. Something between this computer and the server may be interfering — ask ${ADMIN}.`;
    case 'failed':
      return "Couldn't run this check. Try again; if it keeps failing, restart DockVault.";
    default:
      return `Couldn't check ${at}.`;
  }
}

function syncSentence(kind: string | null | undefined): string {
  switch (kind) {
    case 'supported':
      return 'This server can sync folders from this computer.';
    case 'unsupported':
      return "This server doesn't support syncing folders from a computer. You can still sign in and use your files in the app.";
    case 'unknown':
      return "Couldn't tell whether this server supports syncing folders from a computer. If the file transfer door above is green, syncing should still work.";
    default:
      return '';
  }
}

// The light for each leg: green only for a proven door, amber for a door that answered with a caveat of its
// own (a server reporting a problem), grey for a door that is not needed, red for everything else.
function apiState(api: ApiProbe): TroubleshootLeg['state'] {
  if (!apiIsGreen(api)) return 'bad';
  return api.kind === 'degraded' ? 'warn' : 'ok';
}
function sftpState(sftp: SftpProbe): TroubleshootLeg['state'] {
  if (sftp.kind === 'ok') return 'ok';
  return sftp.kind === 'not-needed' ? 'skip' : 'bad';
}

// One sentence on the whole picture, from the two legs. It agrees with the leg sentences: "can't be reached"
// only when nothing answered, "answered but not usable" when something did, and never green on a doubt.
const API_SILENT = new Set<string | undefined>(['unreachable', 'empty']);
function verdictOf(verify: Partial<VerifyResult>): TroubleshootVerdict {
  const api: Partial<ApiProbe> = verify.api || {};
  const sftp: Partial<SftpProbe> = verify.sftp || {};
  const host = api.host || 'the server';
  if (api.kind === 'failed' || sftp.kind === 'failed')
    return {
      state: 'bad',
      text: "This check couldn't run, so it says nothing about your connection. Try again.",
    };
  if (!apiIsGreen(api)) {
    if (API_SILENT.has(api.kind))
      return {
        state: 'bad',
        text: `${host} can't be reached from this computer right now. Nothing else can work until it can.`,
      };
    return {
      state: 'bad',
      text: `Something answered at ${host}, but not in a way DockVault can use, so it can't connect. Nothing else can work until that is put right — the Server line below says what to do.`,
    };
  }
  if (sftp.kind === 'host-key-unverified')
    return {
      state: 'bad',
      text: `${host} answers, but its file transfer door presented a host key it couldn't prove. DockVault won't sync through it; something between this computer and the server may be interfering — ask ${ADMIN}.`,
    };
  const doorsFine = sftp.kind === 'ok' || sftp.kind === 'not-needed';
  if (api.kind === 'degraded' && doorsFine)
    return {
      state: 'partial',
      text: `${sftp.kind === 'ok' ? 'Both doors answered' : `${host} answered`}, but the server reports a problem on its side. Signing in may still work; if it doesn't, ask ${ADMIN}.`,
    };
  const notCause = `If signing in still fails, the connection isn't the cause — check the sign-in details, and if they are right ask ${ADMIN}.`;
  if (sftp.kind === 'ok')
    return {
      state: 'ok',
      text: `Both doors answered: DockVault can reach ${host} and its file transfer address from this computer right now. ${notCause}`,
    };
  if (sftp.kind === 'not-needed')
    return {
      state: 'ok',
      text: `DockVault can reach ${host} from this computer right now. ${notCause}`,
    };
  if (sftp.kind === 'empty' || sftp.kind === 'malformed')
    return {
      state: 'partial',
      text: `${host} answers, but no usable file transfer address is saved for it. Signing in and browsing should work; folders can't sync from this computer until one is.`,
    };
  return {
    state: 'partial',
    text: `${host} answers, but its file transfer door isn't usable from this computer. Signing in and browsing should work; folders can't sync until it is — see File transfer below.`,
  };
}

// --- The checks ----------------------------------------------------------------------------------------

// Each check: { id, title, describe(io) -> picture, probe(io) -> result }. `describe` is synchronous and
// reads only what is saved; `probe` reaches out. Both hand back the generic shapes the page renders.

// A host written in another script is shown readable, followed by the ASCII form the network uses, so the
// address can be compared with either spelling a person was given.
function withAsciiForm(text: string, asciiText: string): string {
  return text !== asciiText ? `${text} (${asciiText})` : text;
}

// The saved origin as an address a person can compare with what they were given: always with its port, in
// both spellings, so the "API port" is never implied; a plain-http loopback (a development server) says so.
function addressText(origin: string): string {
  try {
    const u = new URL(origin);
    const scheme = u.protocol === 'http:' ? 'http://' : '';
    const port = u.port || (scheme ? '80' : '443');
    const shown = toDisplayHost(u.hostname);
    return withAsciiForm(`${scheme}${shown}:${port}`, `${scheme}${u.hostname}:${port}`);
  } catch {
    return String(origin);
  }
}

function sftpAddressText(endpoint: SftpEndpoint): string {
  return withAsciiForm(displaySftpEndpoint(endpoint), formatSftpEndpoint(endpoint));
}

const INTRO =
  "Tries both of your server's doors from this computer, without signing in: the server address (signing in, browsing) and the file transfer address (syncing folders).";

const serverConnection: Check = {
  id: 'server-connection',
  title: 'Cannot connect to the server',
  describe(io) {
    const state = safeState(io);
    const legs = [
      { id: 'api', label: LEG_SERVER },
      { id: 'sftp', label: LEG_SFTP },
    ];
    if (state.status === 'absent') {
      return {
        id: this.id,
        title: this.title,
        intro: '',
        facts: [],
        legs,
        canProbe: false,
        note: 'No server is set up on this computer yet, so there is nothing to check.',
        action: { kind: 'setup-server', label: 'Set up server…' },
      };
    }
    if (state.status === 'unreadable' || !state.origin) {
      return {
        id: this.id,
        title: this.title,
        intro: '',
        facts: [],
        legs,
        canProbe: false,
        note: "The saved server setting can't be read, so DockVault doesn't know which server to reach. Set the server up again to replace it.",
        action: { kind: 'setup-server', label: 'Set up server…' },
      };
    }
    const env = state.status === 'env';
    const facts = [
      { label: 'Server address', value: addressText(state.origin), mono: true },
      {
        label: 'File transfer address',
        value: state.sftp ? sftpAddressText(state.sftp) : 'not saved',
        mono: !!state.sftp,
      },
    ];
    if (env)
      facts.push({
        label: 'Set by',
        value: state.envOverrides
          ? 'the DOCKVAULT_SERVER environment variable, overriding the saved setting'
          : 'the DOCKVAULT_SERVER environment variable',
        mono: false,
      });
    return {
      id: this.id,
      title: this.title,
      intro: INTRO,
      facts,
      legs,
      canProbe: true,
      note: env
        ? "The server address comes from the DOCKVAULT_SERVER environment variable, so it can't be changed from here."
        : '',
      action: env ? null : { kind: 'change-server', label: 'Change server…' },
    };
  },
  async probe(io) {
    const state = safeState(io);
    if (!state.origin) return { id: this.id, ran: false, legs: [], notes: [], verdict: null };
    const hints = state.status === 'env' ? HINTS.env : HINTS.saved;
    let verify: Partial<VerifyResult> | null;
    try {
      verify = await io.verify({
        input: state.origin,
        sftp: state.sftp ? formatSftpEndpoint(state.sftp) : '',
      });
      if (!verify || typeof verify !== 'object') verify = failedVerify();
    } catch {
      verify = failedVerify();
    }
    const api = verify.api || { kind: 'failed' };
    const sftp = verify.sftp || { kind: 'failed', host: '', port: 0 };
    const legs: TroubleshootLeg[] = [
      { id: 'api', label: LEG_SERVER, state: apiState(api), text: apiSentence(api, hints) },
      {
        id: 'sftp',
        label: LEG_SFTP,
        state: sftpState(sftp),
        text: sftpSentence(sftp, hints),
        detail:
          sftp.kind === 'ok' && sftp.fingerprint ? `Host key fingerprint ${sftp.fingerprint}` : '',
      },
    ];
    const notes: string[] = [];
    // The SFTP leg already says "not needed" when the server does not sync; saying it twice helps no one.
    const syncText =
      sftp.kind === 'not-needed' ? '' : syncSentence(verify.sync && verify.sync.kind);
    if (syncText) notes.push(syncText);
    return { id: this.id, ran: true, legs, notes, verdict: verdictOf(verify) };
  },
};

function safeState(io: TroubleshootIo): ServerState {
  try {
    const s = io.serverState();
    return s && typeof s === 'object' ? s : { status: 'unreadable', origin: null, sftp: null };
  } catch {
    return { status: 'unreadable', origin: null, sftp: null };
  }
}

// --- "A synced folder is missing" -------------------------------------------------------------------------

/*
 * A synced folder is known by a hidden marker in its root, not by where it happens to sit — so a folder can
 * be renamed or moved and the sync follows it. The failures this check is for are the ones where that
 * lookup comes back with an answer nobody wants: the folder is not there, a DIFFERENT folder is now where
 * it was, the marker cannot be read, or two folders look like it.
 *
 * Those states already pause the vault and already offer a way out from the tray. What was missing is the
 * ability for a person who suspects it to go and LOOK, without waiting to be told, and to see which folder
 * DockVault is expecting and what it finds there. That is the whole check.
 *
 * It names local folder paths, which nothing else on this channel does. That is deliberate and it is the
 * point: "a synced folder is missing" is unanswerable without saying which folder and where it was
 * expected. The channel is gated to this page and this window, the same as the Computers view, which shows
 * the same paths for the same reason.
 */
const FOLDER_STATE: Readonly<Record<string, Pick<TroubleshootLeg, 'state' | 'text'>>> =
  Object.freeze({
    ok: { state: 'ok', text: 'Found, and it is the folder this vault syncs.' },
    'folder-missing': {
      state: 'bad',
      text: 'Not found. It may have been moved, renamed into a place DockVault has not looked, deleted, or be on a drive that is not plugged in.',
    },
    'folder-marker-missing': {
      state: 'bad',
      text: "A folder is there, but it is not this vault's - it does not carry the marker DockVault wrote. Nothing in it has been touched.",
    },
    'folder-other-vault': {
      state: 'bad',
      text: "Another vault's folder is where this one's used to be. Nothing in it has been touched.",
    },
    'folder-marker-unreadable': {
      state: 'bad',
      text: 'The folder is there, but the marker that identifies it cannot be read. DockVault will not write into a folder whose identity is in doubt.',
    },
    'folder-ambiguous': {
      state: 'bad',
      text: 'More than one folder looks like this one - a copy was probably made. DockVault will not guess which is which.',
    },
    'not-checked': { state: 'idle', text: '' },
  });
const folderProblem = (kind: string): boolean => kind !== 'ok' && kind !== 'not-checked';

const FOLDER_INTRO =
  'Looks for each folder you sync on this computer, and says whether DockVault can still recognise it. Nothing is written or changed.';

const folderMissing: Check = {
  id: 'folder-missing',
  title: 'A synced folder is missing',
  describe(io) {
    const folders = safeFolders(io);
    const legs = folders.map((f) => ({ id: f.vaultId, label: f.name }));
    if (folders.length === 0) {
      return {
        id: this.id,
        title: this.title,
        intro: '',
        facts: [],
        legs: [],
        canProbe: false,
        note: 'No folders are set up to sync on this computer yet, so there is nothing to look for.',
        action: null,
      };
    }
    return {
      id: this.id,
      title: this.title,
      intro: FOLDER_INTRO,
      canProbe: true,
      note: '',
      action: null,
      facts: folders.map((f) => ({
        label: f.name,
        value: f.folder || 'no folder recorded',
        mono: true,
      })),
      legs,
    };
  },
  async probe(io) {
    const folders = safeFolders(io);
    if (folders.length === 0)
      return { id: this.id, ran: false, legs: [], notes: [], verdict: null, action: null };
    const legs: TroubleshootLeg[] = [];
    const broken: SyncedFolder[] = [];
    for (const f of folders) {
      let kind: string;
      try {
        const r = await io.inspectFolder?.(f.folder, f.vaultId);
        kind = r && typeof r.kind === 'string' && FOLDER_STATE[r.kind] ? r.kind : 'not-checked';
      } catch {
        kind = 'not-checked';
      }
      const face = FOLDER_STATE[kind] as Pick<TroubleshootLeg, 'state' | 'text'>;
      legs.push({
        id: f.vaultId,
        label: f.name,
        state: face.state,
        text: face.text,
        detail: f.folder || '',
      });
      if (folderProblem(kind)) broken.push(f);
    }
    // The way out, on the FIRST vault that needs it. One action rather than a row of them: each one opens a
    // flow that asks about a single vault, and offering four at once invites picking the wrong one.
    const first = broken[0] || null;
    const notes =
      broken.length > 1
        ? [
            `${broken.length} folders need attention. Sorting the first one out will bring you back here for the next.`,
          ]
        : [];
    return {
      id: this.id,
      ran: true,
      legs,
      notes,
      verdict: !first
        ? {
            state: 'ok',
            text:
              folders.length === 1
                ? 'The folder you sync is where DockVault expects it.'
                : 'Every folder you sync is where DockVault expects it.',
          }
        : {
            state: 'bad',
            text:
              broken.length === 1
                ? `DockVault cannot recognise the folder for ${first.name}.`
                : 'DockVault cannot recognise some of the folders you sync.',
          },
      action: first
        ? {
            kind: 'relocate-folder',
            vaultId: first.vaultId,
            label: `Find ${first.name}'s folder, or stop syncing it…`,
          }
        : null,
    };
  },
};

// The synced folders as this computer has them: id, the vault's name, and where the folder is expected.
// Never throws - a configuration that cannot be read is "nothing to look for", not a broken page.
function safeFolders(io: TroubleshootIo): SyncedFolder[] {
  try {
    const list = typeof io.syncedFolders === 'function' ? io.syncedFolders() : [];
    if (!Array.isArray(list)) return [];
    return list
      .filter((f) => f && f.vaultId)
      .map((f) => ({
        vaultId: String(f.vaultId),
        name: f.name || 'This vault',
        folder: f.folder || '',
      }));
  } catch {
    return [];
  }
}

const CHECKS: readonly Check[] = Object.freeze([serverConnection, folderMissing]);

// --- The view --------------------------------------------------------------------------------------------

/**
 * @param {{ serverState: () => object, verify: (fields: {input: string, sftp: string}) => Promise<object> }} io
 *   serverState  the server setting in force (server-config.js readServerConfigState shape)
 *   verify       the setup verify over the real network (setup-verify.js verifySetup with main's deps)
 * @param {{ checks?: ReadonlyArray<object> }} [options]  the registry; tests slot a check in here
 */
function createTroubleshoot(
  io: TroubleshootIo,
  { checks = CHECKS }: { checks?: readonly Check[] } = {},
): TroubleshootView {
  const byId = new Map(checks.map((c) => [c.id, c]));
  const inFlight = new Map<string, Promise<TroubleshootResult>>(); // one live probe per check at a time; a second ask joins the first

  function find(id: unknown): Check | null {
    return typeof id === 'string' ? byId.get(id) || null : null;
  }

  function list(): TroubleshootCheck[] {
    return checks.map((c) => ({ id: c.id, title: c.title }));
  }

  function describe(id: unknown): TroubleshootPicture | null {
    const check = find(id);
    if (!check) return null;
    try {
      return check.describe(io);
    } catch {
      return {
        id: check.id,
        title: check.title,
        intro: '',
        facts: [],
        legs: [],
        canProbe: false,
        note: "This check couldn't read what is set up.",
        action: null,
      };
    }
  }

  function probe(id: unknown): Promise<TroubleshootResult | null> {
    const check = find(id);
    if (!check) return Promise.resolve(null);
    const running = inFlight.get(check.id);
    if (running) return running;
    const p = (async (): Promise<TroubleshootResult> => {
      try {
        return await check.probe(io);
      } catch {
        return {
          id: check.id,
          ran: false,
          legs: [],
          notes: [],
          verdict: { state: 'bad', text: "This check couldn't run. Try again." },
        };
      }
    })().finally(() => inFlight.delete(check.id));
    inFlight.set(check.id, p);
    return p;
  }

  return { checks: list, describe, probe };
}

export {
  createTroubleshoot,
  CHECKS,
  apiSentence,
  sftpSentence,
  syncSentence,
  verdictOf,
  apiState,
  sftpState,
  HINTS,
};
