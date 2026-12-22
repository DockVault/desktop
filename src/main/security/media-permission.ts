/*
 * Which permissions a page in the app may have.
 *
 * Calls in the vault interface need the microphone and the camera, and choosing a speaker needs
 * speaker-selection. Those are granted to the vault page alone: the top frame of the main window, at the app
 * origin, on the interface's own address. A frame inside it (a file preview, say), the shell's own pages, any
 * other window and any other permission are refused, as everything was before. Screen sharing is not granted:
 * it has no picker in the app yet.
 */

/** The permissions the vault page may use. */
const GRANTED = new Set(['media', 'speaker-selection']);
/** What a media request may capture: sound and picture, never the screen. */
const CAPTURE = new Set(['audio', 'video']);
/** The vault interface's own address on the app origin. */
const VAULT_PAGES = new Set(['/', '/index.html']);

export interface PermissionAsk {
  permission: string;
  /** The page asking (a request's requestingUrl). */
  requestingUrl?: string | null | undefined;
  /** The asking origin (a check's requestingOrigin), when there is no page address. */
  requestingOrigin?: string | null | undefined;
  /** What a media request captures; a check names one type, or none. */
  mediaTypes?: readonly string[] | null | undefined;
  isMainFrame?: boolean | null | undefined;
  /** Whether it comes from the main window's own page. */
  fromMainWindow: boolean;
}

function originOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Whether to grant a permission the page asks for (setPermissionRequestHandler). */
export function grantsRequest(ask: PermissionAsk, appOrigin: string): boolean {
  if (!GRANTED.has(ask.permission) || !ask.fromMainWindow || ask.isMainFrame !== true) return false;
  let page: URL;
  try {
    page = new URL(String(ask.requestingUrl));
  } catch {
    return false;
  }
  if (page.origin !== originOf(appOrigin) || !VAULT_PAGES.has(page.pathname)) return false;
  if (ask.permission !== 'media') return true;
  const types = ask.mediaTypes || [];
  return types.length > 0 && types.every((t) => CAPTURE.has(t));
}

/** Whether a permission check passes (setPermissionCheckHandler): listing devices, setting a speaker. */
export function passesCheck(ask: PermissionAsk, appOrigin: string): boolean {
  if (!GRANTED.has(ask.permission) || !ask.fromMainWindow) return false;
  if (ask.isMainFrame === false) return false;
  const origin = originOf(ask.requestingUrl) || originOf(ask.requestingOrigin);
  if (origin !== originOf(appOrigin)) return false;
  if (ask.requestingUrl) {
    try {
      if (!VAULT_PAGES.has(new URL(ask.requestingUrl).pathname)) return false;
    } catch {
      return false;
    }
  }
  const types = ask.mediaTypes || [];
  return types.every((t) => CAPTURE.has(t) || t === 'unknown');
}
