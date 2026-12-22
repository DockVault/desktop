/*
 * Forgetting a vault's run history and listings in the helper.
 *
 * A run in flight writes its vault's history when it ends, so a forget asked for during a run would be undone, and
 * its listings are in use. A forget that arrives then waits for the run to end instead of being dropped: a server
 * switch made mid-sync would otherwise keep a history the next set-up of that vault would trust.
 */

/** Forget one vault now; true when every part of it went. */
export type ForgetNow = (vault: string) => boolean;

/** What became of a forget request: done, failed, or queued until the run in flight ends. */
export type ForgetAnswer = 'done' | 'failed' | 'after-run';

export interface VaultForget {
  request(vault: string, runInFlight: boolean): ForgetAnswer;
  /** The run in flight ended: carry out every forget that waited for it. */
  runEnded(): void;
}

export function createVaultForget(forgetNow: ForgetNow): VaultForget {
  const waiting = new Set<string>();
  const attempt = (vault: string): boolean => {
    try {
      return forgetNow(vault);
    } catch {
      return false;
    }
  };
  return {
    request(vault, runInFlight) {
      if (runInFlight) {
        waiting.add(vault);
        return 'after-run';
      }
      return attempt(vault) ? 'done' : 'failed';
    },
    runEnded() {
      const due = [...waiting];
      waiting.clear();
      for (const vault of due) attempt(vault);
    },
  };
}
