/*
 * The setup screen's verify step: two independent legs, run together, and one decision.
 *
 *   api    the server address — normalised, its health route asked, redirects followed to the landing
 *          origin (server-probe.js). Green when it answers as a DockVault server (ok or degraded).
 *   sync   whether the landed server supports syncing from a computer at all (sync-capability.js),
 *          asked only once the API leg has landed somewhere. Not a light of its own: a plain sentence.
 *   sftp   the SFTP address — parsed, reached, and its host key obtained through a verified key
 *          exchange (sftp-probe.js). Green when the exchange verified.
 *
 * `proceed` is true when the API leg is green AND the SFTP leg is green — with one honest exception: a
 * server that does not support syncing has no SFTP door for this app to use, so an SFTP leg that merely
 * could not be reached (or was left empty) is marked 'not-needed' and does not block connecting (a person
 * may still sign in and use the server). A door that answered with a host key it could not prove stays
 * red even then — that is a warning sign, never neutral — though it does not block either, since nothing
 * from it is saved. When it could not be told whether the server supports syncing, the SFTP leg is
 * required: failing closed on an unknown is what keeps a misdirected address from being saved silently.
 *
 * Everything with a side effect is injected; the outcome carries no error text, path, or credential —
 * kinds, hosts, a port, and a host-key fingerprint (which is public by nature). A failure inside the
 * verify itself (a bug, not the network) is reported as its own kind, 'failed', so it is never read as
 * "check your connection".
 */

import * as serverProbe from '../network/server-probe';
import type { HttpJson } from '../network/http-json';
import { parseSftpEndpoint } from '../network/sftp-endpoint';
import { probeSyncCapability as defaultSyncProbe } from '../sync/sync-capability';
import { probeSftp as defaultSftpProbe } from '../network/sftp-probe';
import { toDisplayHost, addressWithAscii } from './host-name';

/** What the server probe found, as far as this file reads it. */
export interface ApiProbe {
  kind: string;
  host?: unknown;
  from?: unknown;
  loopback?: boolean;
  plainHttpAddress?: unknown;
  plainHttp?: boolean;
  origin?: string;
}

/** What the SFTP probe found, as far as this file reads it. */
export interface SftpProbe {
  kind: string;
  host?: string | undefined;
  port?: number | undefined;
  fingerprint?: string | undefined;
  ascii?: string | undefined;
}

export interface VerifyResult {
  api: ApiProbe;
  sync: { kind: string };
  sftp: SftpProbe;
  proceed: boolean;
  endpoint: { host: string; port: number } | null;
  origin: string | null | undefined;
}

/** The network calls verifySetup makes; tests hand in their own probes. */
interface VerifyProbes {
  httpJson: HttpJson;
  probeSftp?: typeof defaultSftpProbe;
  probeSyncCapability?: typeof defaultSyncProbe;
}

const API_GREEN = new Set(['ok', 'degraded']);
// The SFTP outcomes that mean "nothing answered as SFTP here" — set aside on a server without sync.
const SFTP_ABSENT = new Set(['empty', 'malformed', 'unreachable', 'not-ssh', 'ssh-unsupported']);

function apiIsGreen(api: { kind?: string } | null | undefined): boolean {
  return !!(api && API_GREEN.has(api.kind ?? ''));
}

// What the screen needs of the API leg: the kind, the host, where a redirect came from, and the facts its
// sentences turn on (the address is on this computer, with the plain-http address to suggest for it; plain
// http was used because the server offers no https). Never the normalised origin (main keeps that for the
// write) and never anything else the probe may carry. This is where a person confirms which server they are
// trusting, so a host with a readable form is shown with its ASCII form beside it whenever the two differ
// ("τεστ (xn--qxa2abc)"): a name that only looks like another one is exposed by the ASCII form. A redirect's
// landing, a name the server chose rather than the person, is shown in the ASCII form alone.
function apiForScreen(api: ApiProbe): ApiProbe {
  const out: ApiProbe = { kind: api.kind };
  const redirected = typeof api.from === 'string';
  if (typeof api.host === 'string') out.host = redirected ? api.host : addressWithAscii(api.host);
  if (redirected) out.from = addressWithAscii(api.from);
  if (api.loopback === true) {
    out.loopback = true;
    if (typeof api.plainHttpAddress === 'string') out.plainHttpAddress = api.plainHttpAddress;
  }
  if (api.plainHttp === true) out.plainHttp = true;
  return out;
}

// The SFTP leg for the screen: the host in its readable form, and its ASCII form as `ascii` whenever the two
// differ, so the sentence that says which door answered can give both. The endpoint that is saved travels
// apart, in the ASCII form it was probed with.
function sftpForScreen(raw: SftpProbe): SftpProbe {
  const host = raw.host;
  const out: SftpProbe = { kind: raw.kind, host, port: raw.port };
  if (typeof host === 'string' && host && !host.includes(':')) {
    const shown = toDisplayHost(host);
    if (shown !== host) {
      out.host = shown;
      out.ascii = host;
    }
  }
  return out;
}

/** The outcome for a verify that itself failed (a bug or an unexpected throw), fail-closed. */
function failedVerify(): VerifyResult {
  return {
    api: { kind: 'failed' },
    sync: { kind: 'not-checked' },
    sftp: { kind: 'failed', host: '', port: 0 },
    proceed: false,
    endpoint: null,
    origin: null,
  };
}

/**
 * `fields` is what was typed in the two fields (`input`, `sftp`).
 */
async function verifySetup(
  fields: { input?: unknown; sftp?: unknown } | null | undefined,
  { httpJson, probeSftp = defaultSftpProbe, probeSyncCapability = defaultSyncProbe }: VerifyProbes,
): Promise<VerifyResult> {
  const input = fields && typeof fields.input === 'string' ? fields.input : '';
  const sftpText = fields && typeof fields.sftp === 'string' ? fields.sftp : '';

  const parsed = parseSftpEndpoint(sftpText);
  const endpoint = parsed.kind === 'ok' ? { host: parsed.host, port: parsed.port } : null;

  // Both legs at once: they are independent doors, and a person waiting on a slow one should see the
  // other's answer as soon as it is in.
  const apiLeg = (async () => {
    let api: ApiProbe;
    try {
      api = await serverProbe.probeServer(input, { httpJson });
    } catch {
      api = { kind: 'unreachable' };
    }
    let sync: { kind: string } = { kind: 'not-checked' };
    if (apiIsGreen(api)) {
      try {
        sync = await probeSyncCapability(api.origin as string, { httpJson });
      } catch {
        sync = { kind: 'unknown' };
      }
    }
    return { api, sync };
  })();
  const sftpLeg = (async (): Promise<SftpProbe> => {
    if (!endpoint) return { kind: parsed.kind, host: '', port: 0 }; // 'empty' | 'malformed'
    try {
      return await probeSftp(endpoint);
    } catch {
      return { kind: 'unreachable', ...endpoint };
    }
  })();

  const [{ api, sync }, sftpRaw] = await Promise.all([apiLeg, sftpLeg]);
  // Only what the screen shows travels: never the host-key line itself (the pin comes from the vault's
  // authenticated answer at sync time, not from this probe), never a raw error.
  let sftp = sftpForScreen(sftpRaw);
  if (sftpRaw.kind === 'ok') sftp.fingerprint = sftpRaw.fingerprint;
  const syncUnsupported = sync.kind === 'unsupported';
  if (syncUnsupported && SFTP_ABSENT.has(sftp.kind)) sftp = { ...sftp, kind: 'not-needed' };

  const proceed = apiIsGreen(api) && (sftp.kind === 'ok' || syncUnsupported);
  // `origin` is the normalised landing origin for the caller that writes it; the screen gets the projection.
  return {
    api: apiForScreen(api),
    sync,
    sftp,
    proceed,
    endpoint: sftp.kind === 'ok' ? endpoint : null,
    origin: apiIsGreen(api) ? api.origin : null,
  };
}

export { verifySetup, apiIsGreen, failedVerify };
