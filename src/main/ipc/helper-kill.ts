/*
 * Ending the sync helper together with the rclone it started.
 *
 * Killing the helper alone leaves its rclone child running: nothing ties the child's life to its parent's. A
 * child left behind by a restart or a quit keeps the folder pair's lock, and one that was frozen (sleep,
 * hibernation) can wake after the lock has expired and work on the pair while a new run does too.
 *
 * So the children are ended by PARENT process id while the helper is still alive: `taskkill /T` on Windows
 * (the helper and everything under it), `pkill -P` elsewhere (its direct children; rclone is one). That finds
 * exactly the helper's own children, which a remembered rclone pid cannot promise once the system reuses it.
 * Both tools are called by full path, never through PATH. If one is missing or fails, `then` still runs, and
 * the caller kills the helper itself as before.
 */

import path from 'node:path';
import { execFile } from 'node:child_process';

/** Runs a program with arguments and calls back once it has finished, whatever the result. */
export type RunTool = (file: string, args: string[], done: () => void) => void;

const runTool: RunTool = (file, args, done) => {
  execFile(file, args, { windowsHide: true, timeout: 5000 }, () => done());
};

/** The command that ends `pid`'s children (and on Windows `pid` itself), by full path. */
export function treeKillCommand(
  pid: number,
  platform: string,
  systemRoot: string | undefined,
): [string, string[]] {
  if (platform === 'win32')
    return [
      path.win32.join(systemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(pid), '/T', '/F'],
    ];
  return ['/usr/bin/pkill', ['-KILL', '-P', String(pid)]];
}

/**
 * End the children of the helper `pid`, then call `then` (which kills the helper itself). `then` runs exactly
 * once, whether or not the tool ran.
 */
export function killHelperChildren(
  pid: number | undefined,
  then: () => void,
  {
    platform = process.platform,
    systemRoot = process.env.SystemRoot,
    run = runTool,
  }: { platform?: string; systemRoot?: string | undefined; run?: RunTool } = {},
): void {
  let called = false;
  const finish = () => {
    if (called) return;
    called = true;
    then();
  };
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return finish();
  const [file, args] = treeKillCommand(pid, platform, systemRoot);
  try {
    run(file, args, finish);
  } catch {
    finish();
  }
}
