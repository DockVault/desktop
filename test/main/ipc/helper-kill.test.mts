// Ending the sync helper together with the rclone it started: the right tool per platform, by full path and with
// an argument list, and the helper's own kill always following exactly once.

import test from 'node:test';
import assert from 'node:assert/strict';

import { treeKillCommand, killHelperChildren } from '#built/main/ipc/helper-kill.js';
import type { RunTool } from '#built/main/ipc/helper-kill.js';

test('Windows ends the helper and everything under it with taskkill from System32', () => {
  assert.deepEqual(treeKillCommand(4321, 'win32', 'D:\\Win'), [
    'D:\\Win\\System32\\taskkill.exe',
    ['/PID', '4321', '/T', '/F'],
  ]);
  assert.equal(treeKillCommand(1, 'win32', undefined)[0], 'C:\\Windows\\System32\\taskkill.exe');
});

test("elsewhere pkill ends the helper's direct children, by full path", () => {
  for (const platform of ['darwin', 'linux'])
    assert.deepEqual(treeKillCommand(4321, platform, undefined), [
      '/usr/bin/pkill',
      ['-KILL', '-P', '4321'],
    ]);
});

test('the children go first, then the helper itself, exactly once', () => {
  const order: string[] = [];
  const run: RunTool = (file, args, done) => {
    order.push(`${file} ${args.join(' ')}`);
    done();
    done(); // a tool that reports twice must not kill twice
  };
  killHelperChildren(77, () => order.push('helper'), { platform: 'linux', run });
  assert.deepEqual(order, ['/usr/bin/pkill -KILL -P 77', 'helper']);
});

test('no usable pid, or a tool that cannot start, still ends the helper', () => {
  for (const pid of [undefined, 0, -3, 1.5]) {
    let ran = false;
    let ended = 0;
    killHelperChildren(pid, () => (ended += 1), {
      platform: 'win32',
      run: () => {
        ran = true;
      },
    });
    assert.equal(ran, false, `no tool for pid ${pid}`);
    assert.equal(ended, 1, `the helper still ends for pid ${pid}`);
  }
  let ended = 0;
  killHelperChildren(9, () => (ended += 1), {
    platform: 'darwin',
    run: () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(ended, 1);
});
