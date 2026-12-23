/*
 * Persistent shell state (userData): window bounds, the remembered close-to-tray choice, and which one-time
 * offers were already shown. A file that is missing or unreadable reads as an empty state.
 */

import fs from 'node:fs';
import path from 'node:path';
import { app, type Rectangle } from 'electron';

export interface ShellState {
  bounds?: Rectangle;
  closeExplainerShown?: boolean;
  syncOfferShown?: boolean;
  /** The server the move-to-device-sync offer was shown for; null lets it show again. */
  deviceMigrationOfferOrigin?: string | null;
}

function statePath(): string {
  return path.join(app.getPath('userData'), 'shell-state.json');
}
function readState(): ShellState {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8')) as ShellState;
  } catch {
    return {};
  }
}
function writeState(patch: ShellState): ShellState {
  const next = { ...readState(), ...patch };
  try {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify(next));
  } catch {
    /* best effort */
  }
  return next;
}

export { readState, writeState };
