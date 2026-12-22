/*
 * The rules every page of the vault's session runs under: which permissions it may have, and which sockets
 * are cancelled before they leave. Installed once on the in-memory UI session.
 */

import type { Session, WebContents } from 'electron';
import { APP_ORIGIN } from '../core/config';
import * as mediaPermission from './media-permission';

/**
 * @param ses       the UI session
 * @param mainPage  the main window's page, or null when there is none
 */
export function hardenSession(ses: Session, mainPage: () => WebContents | null): void {
  // Only the vault page in the main window may use the microphone, the camera and a chosen speaker, for its
  // calls (media-permission.ts). Every other permission, page and window is refused.
  const fromMainWindow = (wc: WebContents | null): boolean => !!wc && wc === mainPage();
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    const media = details as { mediaTypes?: string[] };
    cb(
      mediaPermission.grantsRequest(
        {
          permission,
          requestingUrl: details.requestingUrl,
          isMainFrame: details.isMainFrame,
          mediaTypes: media.mediaTypes ?? null,
          fromMainWindow: fromMainWindow(wc),
        },
        APP_ORIGIN,
      ),
    );
  });
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) =>
    mediaPermission.passesCheck(
      {
        permission,
        requestingOrigin,
        requestingUrl: details.requestingUrl ?? null,
        isMainFrame: details.isMainFrame,
        mediaTypes: details.mediaType ? [details.mediaType] : null,
        fromMainWindow: fromMainWindow(wc),
      },
      APP_ORIGIN,
    ),
  );
  // The vault page's live socket goes to the server, moved there by the shell's script (live-socket.ts). Any
  // socket still asked for at the app's own host has nowhere to go: cancel it so it fails at once.
  ses.webRequest.onBeforeRequest({ urls: ['ws://app/*', 'wss://app/*'] }, (_details, cb) =>
    cb({ cancel: true }),
  );
}
