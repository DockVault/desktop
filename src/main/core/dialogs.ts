/*
 * The native dialogs every part of the main process shows, attached to the main window while it is open.
 */

import { dialog } from 'electron';
import type { MessageBoxOptions, OpenDialogOptions } from 'electron';
import { appState } from './app-state';

/** What went wrong, in one line. */
export function messageOf(err: unknown): string {
  const e = err as { message?: unknown } | null;
  return String((e && e.message) || err);
}

// The main window owns a dialog while it is open. With no window, the dialog stands on its own.
export function showMessageBox(options: MessageBoxOptions) {
  return appState.mainWindow
    ? dialog.showMessageBox(appState.mainWindow, options)
    : dialog.showMessageBox(options);
}
export function showOpenDialog(options: OpenDialogOptions) {
  return appState.mainWindow
    ? dialog.showOpenDialog(appState.mainWindow, options)
    : dialog.showOpenDialog(options);
}

export async function infoBox(title: string, detail: string): Promise<void> {
  try {
    try {
      await showMessageBox({
        type: 'info',
        title,
        noLink: true,
        message: title,
        detail,
        buttons: ['OK'],
      });
      return undefined;
    } catch {
      return undefined;
    }
  } catch {
    return Promise.resolve();
  }
}
