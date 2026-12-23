/*
 * The operating system notifications about sync, and the status pushed to the open windows.
 */

import { Notification, shell } from 'electron';
import type { MustActItem } from '../sync/sync-status-hub';
import * as syncStatusModel from '../sync/sync-status-model';
import type { SyncStatus } from '../sync/sync-status-model';
import * as trayPresentation from './tray-presentation';
import { appState } from '../core/app-state';
import type { SyncConfigEntry } from '../sync/sync-config';
import type { SchedulerEvent } from '../sync/sync-scheduler';
import { manualCompletionBody, turnedAwayBody } from '../sync/manual-sync-copy';
import type { PressVerdict } from '../sync/manual-sync-copy';
import { storedConfig } from '../core/main-io';
import { showOrCreateWindow } from '../core/main-window';
import { withReasonText } from './manage-window';

// The answer a deliberate press earns when the scheduler turned the REQUEST away (a cooldown, or a refusing door's
// spent window): one calm line with the wait, cred-free, best-effort. Nothing for an accepted press — its run answers.
export function notifyTurnedAway(vaultId: string, verdict: PressVerdict): void {
  try {
    if (!verdict || verdict.accepted !== false) return;
    if (!Notification || !Notification.isSupported || !Notification.isSupported()) return;
    let name = 'this vault';
    try {
      const e = storedConfig().find((c) => c.vaultId === vaultId);
      if (e && e.vaultName) name = e.vaultName;
    } catch {
      /* name only */
    }
    const body = turnedAwayBody(verdict, name);
    if (!body) return;
    const n = new Notification({ title: 'DockVault', body });
    n.on('click', () => {
      void showOrCreateWindow();
    });
    n.show();
  } catch {
    /* notifications are best-effort */
  }
}

// The completion answer a deliberate "Sync now" press earns — one notification, scoped to manual runs, so a
// person is never left wondering whether their press did anything. A press that lands "up to date" gets the
// reassurance; a press that ends blocked / offline / needs-sign-in gets the honest reason, never a silent
// no-op; a press the person themselves declined (the consent) gets nothing. Cred-free, best-effort.
export function notifyManualComplete(vaultId: string, ev: SchedulerEvent): void {
  try {
    if (!Notification || !Notification.isSupported || !Notification.isSupported()) return;
    let name = vaultId;
    try {
      const e = storedConfig().find((c) => c.vaultId === vaultId);
      if (e && e.vaultName) name = e.vaultName;
    } catch {
      /* name only */
    }
    // One source with the tray glance: the answer is derived from the same condition the sink records for this
    // event, so a "can't verify the server" pause is never mislabelled as "can't reach the server". A choice
    // the person made themselves (a declined upload) earns no toast.
    const msg = manualCompletionBody(ev, name);
    if (msg.silent) return;
    const n = new Notification({ title: 'DockVault', body: msg.body ?? '' });
    n.on('click', () => {
      void showOrCreateWindow();
    });
    n.show();
  } catch {
    /* notifications are best-effort */
  }
}

// Push the computed status to the live renderer (main -> renderer). Cred-free by construction (it is
// the same model the tray renders); the renderer observes it read-only.
export function pushSyncStatus(model: SyncStatus): void {
  // Through the renderer boundary: the same model with the outcome detail (the only field that can carry a
  // file's name) removed. One function, used by both renderer paths — see sync-status-model.publicStatus.
  const safe = syncStatusModel.publicStatus(model);
  if (appState.mainWindow && !appState.mainWindow.isDestroyed()) {
    // The main window renders the interface the SERVER supplies, on the server's own origin. It gets states,
    // labels and numbers and nothing else — never a sentence naming a file.
    try {
      appState.mainWindow.webContents.send('dockvault:evt:syncstatus', safe);
    } catch {
      /* window gone mid-send */
    }
  }
  if (appState.manageWindow && !appState.manageWindow.isDestroyed()) {
    // The Computers window is the app's OWN page (sender-gated to it), and it is where the honest sentence
    // belongs — it is already handed this computer's local folder for these vaults. Without the sentence on
    // the live push it could only patch the state chip, leaving the explanation beside it either blank or,
    // worse, the previous failure's: a card reading "Needs your decision" with a sentence about a file that is
    // no longer the problem. So the sentence is composed HERE, in main, and pushed with the state it explains.
    try {
      appState.manageWindow.webContents.send(
        'dockvault:evt:syncstatus',
        withReasonText(safe, model),
      );
    } catch {
      /* window gone mid-send */
    }
  }
}

// One OS notification the first time an unresolved item appears (the hub de-duplicates). Cred-free —
// only the human label — and clicking it brings the app forward. Best-effort; never throws.
export function notifyMustAct(item: MustActItem): void {
  try {
    if (!Notification || !Notification.isSupported || !Notification.isSupported()) return;
    // Exactly-one-per-deliberate-press: when THIS vault's manual "Sync now" is ending in the SAME callback,
    // its scoped completion toast is the one answer — drop this redundant transient must-act toast (the tray
    // state still updates from the status emit). Suppress ONLY when the manual toast is guaranteed to fire
    // this callback (manualHookPending is set just for that window), so a must-act raised outside a press's
    // terminal event is never dropped — never zero.
    if (item && item.scope === 'vault' && item.vault === appState.manualHookPending) return;
    let name: string | null = null;
    if (item.scope === 'vault') {
      try {
        const e = storedConfig().find((c) => c.vaultId === item.vault);
        name = (e && e.vaultName) || null;
      } catch {
        /* no config to name */
      }
    }
    const n = new Notification({
      title: 'DockVault',
      body: trayPresentation.mustActBody(item, {
        name,
        pinned: appState.rcloneCfg && appState.rcloneCfg.version,
      }),
    });
    n.on('click', () => {
      void showOrCreateWindow();
    });
    n.show();
  } catch {
    /* notifications are best-effort */
  }
}

// One positive notification the first time a vault syncs successfully (the hub fires it at most once per
// vault, never on later successes). Cred-free — only the vault's own name — and clicking it opens the
// synced folder so "where did my files go" is answered in one click. Best-effort; never throws. The exact
// wording is provisional and settles with the rest of the human copy.
export function notifyFirstSuccess(item: { scope: 'vault'; vault: string }): void {
  try {
    if (!item || item.scope !== 'vault') return;
    if (!Notification || !Notification.isSupported || !Notification.isSupported()) return;
    let entry: SyncConfigEntry | null = null;
    try {
      entry = storedConfig().find((e) => e.vaultId === item.vault) || null;
    } catch {
      /* no config to name */
    }
    const name = (entry && entry.vaultName) || 'Your vault';
    const n = new Notification({
      title: 'DockVault',
      body: `${name} finished its first sync to this computer.`,
    });
    n.on('click', () => {
      try {
        if (entry && entry.localFolder) shell.openPath(entry.localFolder);
        else void showOrCreateWindow();
      } catch {
        /* opening the folder is best-effort */
      }
    });
    n.show();
  } catch {
    /* notifications are best-effort */
  }
}
