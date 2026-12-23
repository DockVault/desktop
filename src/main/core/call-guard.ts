/*
 * The vault page's calls, as the shell sees them: whether one is going on, and ending it cleanly.
 *
 * The vault interface exposes `Calls` (a call between two people) and `GroupCalls` (a room's call), each with
 * inCall() and end(). end() stops the microphone, the camera and any shown screen at once, then tells the server,
 * so the others see the call end rather than wait for it to go silent. The shell uses them in two places:
 *   - closing the window to the tray destroys the page, which skips the page's own goodbye, so a close during a
 *     call asks first and, if the person goes ahead, ends the call before the page goes (main-window.ts); quitting
 *     destroys it too, so a quit during a call asks the same way (createQuitGuard, from before-quit);
 *   - locking the app ends any call, so no microphone or camera stays on behind a lock (lock-state.ts).
 */

/** Page script: true while this page is in a call, ringing or connected. */
export const IN_CALL_JS =
  '(function(){try{' +
  'if(typeof Calls!=="undefined"&&Calls&&typeof Calls.inCall==="function"&&Calls.inCall())return true;' +
  'if(typeof GroupCalls!=="undefined"&&GroupCalls&&typeof GroupCalls.inCall==="function"&&GroupCalls.inCall())return true;' +
  '}catch(e){}return false;})()';

/** Page script, fire and forget: end any call. The devices stop at once; the word to the server follows. */
export const END_CALLS_SNIPPET =
  'try{if(typeof Calls!=="undefined"&&Calls&&typeof Calls.end==="function")Calls.end();}catch(e){}' +
  'try{if(typeof GroupCalls!=="undefined"&&GroupCalls&&typeof GroupCalls.end==="function")GroupCalls.end();}catch(e){}';

/** Page script: end any call and settle once the server was told, or at once with no call. */
export const END_CALLS_JS =
  '(function(){var w=[];' +
  'try{if(typeof Calls!=="undefined"&&Calls&&typeof Calls.end==="function")w.push(Calls.end());}catch(e){}' +
  'try{if(typeof GroupCalls!=="undefined"&&GroupCalls&&typeof GroupCalls.end==="function")w.push(GroupCalls.end());}catch(e){}' +
  'return Promise.all(w.map(function(p){return Promise.resolve(p).catch(function(){});})).then(function(){return true;});})()';

export interface CallPage {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

/** How long a close waits on the page: for its answer, and for the end of a call to reach the server. */
export const CALL_GUARD_TIMEOUT_MS = 3000;

function within<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve('timeout'), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/**
 * Whether a close may go ahead. With no call, or a page that cannot say, it may: a close is never held up by a
 * page that does not answer. During a call the person is asked; if they go ahead the call is ended first.
 */
export async function closeDuringCall(
  page: CallPage,
  ask: () => Promise<boolean>,
  timeoutMs = CALL_GUARD_TIMEOUT_MS,
): Promise<'close' | 'keep'> {
  let inCall: unknown;
  try {
    inCall = await within(page.executeJavaScript(IN_CALL_JS, true), timeoutMs);
  } catch {
    inCall = false;
  }
  if (inCall !== true) return 'close';
  if (!(await ask())) return 'keep';
  try {
    await within(page.executeJavaScript(END_CALLS_JS, true), timeoutMs);
  } catch {
    /* the page went: its call ends when it goes silent */
  }
  return 'close';
}

export interface QuitGuardDeps {
  /** The vault page to ask, or null with no main window. */
  page(): CallPage | null;
  /** Ask the person whether to end the call and quit. */
  ask(): Promise<boolean>;
  /** Quit again: the call was ended, or there was none. Keeping the call does nothing: the app stays. */
  quit(): void;
  timeoutMs?: number;
}

/**
 * A quit destroys the page like a close does, so it gets the same question. The returned function runs in
 * `before-quit`: it holds the quit (and returns true) while it asks the page, then quits again once the call is
 * ended or there was none. A second quit while it decides is held too; the quit after the decision goes through.
 */
export function createQuitGuard(deps: QuitGuardDeps): (e: { preventDefault(): void }) => boolean {
  let decided = false;
  let deciding = false;
  return (e) => {
    if (decided) return false;
    const page = deps.page();
    if (!page) return false;
    e.preventDefault();
    if (deciding) return true;
    deciding = true;
    const go = (answer: 'close' | 'keep') => {
      deciding = false;
      if (answer === 'keep') return;
      decided = true;
      deps.quit();
    };
    closeDuringCall(page, deps.ask, deps.timeoutMs).then(go, () => go('close'));
    return true;
  };
}
