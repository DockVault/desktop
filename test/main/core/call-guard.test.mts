/*
 * A call is never left running by the shell: a close or a quit asks first and ends it, and a lock ends it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  IN_CALL_JS,
  END_CALLS_JS,
  closeDuringCall,
  createQuitGuard,
} from '#built/main/core/call-guard.js';
import { RENDERER_PURGE_JS } from '#built/main/security/lock-state.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const VAULT_JS = path.join(ROOT, 'vendor', 'vault', 'static', 'js');

// A page with the vault's two call objects as stand-ins.
function page({ call = false, group = false, endFails = false } = {}) {
  const ended: string[] = [];
  const api = (name: string, inCall: boolean) => ({
    inCall: () => inCall,
    end: () => {
      ended.push(name);
      return endFails ? Promise.reject(new Error('offline')) : Promise.resolve();
    },
  });
  const ctx = vm.createContext({
    Calls: api('call', call),
    GroupCalls: api('group', group),
    Promise,
    zkResetKeys: () => ended.push('keys'),
    state: { vaultPassword: 'x', vaultPasswordTimestamp: 1 },
  });
  return { ctx, ended, run: (js: string) => vm.runInContext(js, ctx) };
}

test('the page says whether it is in a call, of either kind, and no otherwise', () => {
  assert.equal(page().run(IN_CALL_JS), false);
  assert.equal(page({ call: true }).run(IN_CALL_JS), true);
  assert.equal(page({ group: true }).run(IN_CALL_JS), true);
  assert.equal(vm.runInContext(IN_CALL_JS, vm.createContext({})), false, 'a page with no calls');
  const broken = vm.createContext({
    Calls: {
      inCall: () => {
        throw new Error('x');
      },
    },
  });
  assert.equal(vm.runInContext(IN_CALL_JS, broken), false, 'a page that cannot say');
});

test('ending ends both kinds and settles even when the server cannot be told', async () => {
  const p = page({ call: true, group: true, endFails: true });
  assert.equal(await p.run(END_CALLS_JS), true);
  assert.deepEqual(p.ended, ['call', 'group']);
  assert.equal(await vm.runInContext(END_CALLS_JS, vm.createContext({ Promise })), true);
});

test('a lock ends any call before it drops the keys', () => {
  const p = page({ call: true });
  assert.equal(p.run(RENDERER_PURGE_JS), true);
  assert.deepEqual(p.ended, ['call', 'group', 'keys']);
  assert.equal(vm.runInContext('state.vaultPassword', p.ctx), null);
});

// The shell's side of a close, with the page and the question as stand-ins.
function fakePage(inCall: unknown | (() => Promise<unknown>)) {
  const ran: string[] = [];
  return {
    ran,
    executeJavaScript: (code: string) => {
      if (code === IN_CALL_JS) {
        ran.push('ask-page');
        return typeof inCall === 'function'
          ? (inCall as () => Promise<unknown>)()
          : Promise.resolve(inCall);
      }
      ran.push('end');
      return Promise.resolve(true);
    },
  };
}

test('with no call the window closes without a question', async () => {
  let asked = 0;
  const p = fakePage(false);
  assert.equal(await closeDuringCall(p, async () => (++asked, true)), 'close');
  assert.equal(asked, 0);
  assert.deepEqual(p.ran, ['ask-page']);
});

test('a page that cannot answer never holds the close up', async () => {
  assert.equal(
    await closeDuringCall(
      fakePage(() => Promise.reject(new Error('gone'))),
      async () => true,
    ),
    'close',
  );
  const hanging = fakePage(() => new Promise(() => {}));
  assert.equal(await closeDuringCall(hanging, async () => true, 20), 'close');
});

test('during a call the person is asked: keeping it keeps the window, going ahead ends the call first', async () => {
  const keep = fakePage(true);
  assert.equal(await closeDuringCall(keep, async () => false), 'keep');
  assert.deepEqual(keep.ran, ['ask-page'], 'nothing is ended');
  const go = fakePage(true);
  assert.equal(await closeDuringCall(go, async () => true), 'close');
  assert.deepEqual(go.ran, ['ask-page', 'end']);
});

test('an end that does not come back in time does not stop the close', async () => {
  const p = {
    executeJavaScript: (code: string) =>
      code === IN_CALL_JS ? Promise.resolve(true) : new Promise(() => {}),
  };
  assert.equal(await closeDuringCall(p, async () => true, 20), 'close');
});

// The shell calls the vault's own call objects by name; a vault release that renamed them would leave a call
// running behind a lock without any test of the shell's own failing.
test('the bundled vault still offers inCall and end on Calls and GroupCalls', () => {
  for (const [file, name] of [
    ['calls.js', 'Calls'],
    ['group_calls.js', 'GroupCalls'],
  ]) {
    const src = fs.readFileSync(path.join(VAULT_JS, file), 'utf8');
    const at = src.indexOf(`window.${name} = {`);
    assert.ok(at > 0, `${file} sets window.${name}`);
    const body = src.slice(at, src.indexOf('};', at));
    assert.match(body, /\binCall:/, `${name}.inCall`);
    assert.match(body, /\bend:/, `${name}.end`);
  }
});

test('the close handler asks about a call before the page is destroyed', () => {
  const src = fs
    .readFileSync(path.join(ROOT, 'src', 'main', 'core', 'main-window.ts'), 'utf8')
    .replace(/\r\n/g, '\n');
  const at = src.indexOf('function wireCloseToTray(');
  const body = src.slice(at, src.indexOf('\n}\n', at));
  const order = ['closeDuringCall(', "answer === 'keep'", 'captureSession()', 'win.destroy()'];
  order.reduce((from, step) => {
    const i = body.indexOf(step, from);
    assert.ok(i >= from, `in order: ${step}`);
    return i + step.length;
  }, 0);
});

// The quit guard, with the page, the question and the second quit as stand-ins.
function quitGuard(inCall: unknown, answer: boolean, withPage = true) {
  const p = fakePage(inCall);
  let quits = 0;
  let asked = 0;
  let release: () => void = () => {};
  const settled = new Promise<void>((r) => (release = r));
  const hold = createQuitGuard({
    page: () => (withPage ? p : null),
    ask: async () => (++asked, answer),
    quit: () => {
      quits++;
      release();
    },
    timeoutMs: 20,
  });
  const event = () => {
    let prevented = false;
    return { e: { preventDefault: () => (prevented = true) }, prevented: () => prevented };
  };
  return { p, hold, event, settled, quits: () => quits, asked: () => asked };
}

const tick = () => new Promise((r) => setTimeout(r, 30));

test('a quit with no window goes straight through', () => {
  const g = quitGuard(false, true, false);
  const ev = g.event();
  assert.equal(g.hold(ev.e), false);
  assert.equal(ev.prevented(), false);
  assert.equal(g.quits(), 0);
});

test('a quit with no call is held only to ask the page, then goes through without a question', async () => {
  const g = quitGuard(false, true);
  const first = g.event();
  assert.equal(g.hold(first.e), true);
  assert.equal(first.prevented(), true);
  await g.settled;
  assert.equal(g.quits(), 1);
  assert.equal(g.asked(), 0);
  const again = g.event();
  assert.equal(g.hold(again.e), false, 'the quit that comes back is let through');
  assert.equal(again.prevented(), false);
});

test('a quit during a call asks: going ahead ends the call, then quits', async () => {
  const g = quitGuard(true, true);
  assert.equal(g.hold(g.event().e), true);
  await g.settled;
  assert.equal(g.asked(), 1);
  assert.deepEqual(g.p.ran, ['ask-page', 'end']);
  assert.equal(g.quits(), 1);
});

test('keeping the call keeps the app, and the next quit asks again', async () => {
  const g = quitGuard(true, false);
  assert.equal(g.hold(g.event().e), true);
  await tick();
  assert.equal(g.quits(), 0);
  assert.deepEqual(g.p.ran, ['ask-page'], 'nothing is ended');
  const next = g.event();
  assert.equal(g.hold(next.e), true);
  assert.equal(next.prevented(), true);
  await tick();
  assert.equal(g.asked(), 2);
});

test('a second quit while the first is deciding is held without a second question', async () => {
  const g = quitGuard(true, true);
  assert.equal(g.hold(g.event().e), true);
  const second = g.event();
  assert.equal(g.hold(second.e), true);
  assert.equal(second.prevented(), true);
  await g.settled;
  assert.equal(g.asked(), 1);
  assert.equal(g.quits(), 1);
});

test('before-quit asks about a call before it stops anything', () => {
  const src = fs
    .readFileSync(path.join(ROOT, 'src', 'main', 'index.ts'), 'utf8')
    .replace(/\r\n/g, '\n');
  const at = src.indexOf("app.on('before-quit'");
  assert.ok(at > 0);
  const body = src.slice(at, src.indexOf('\n  });\n', at));
  const order = ['holdQuitForCall(e)', 'return;', 'appState.isQuitting = true', 'daemon.stop()'];
  order.reduce((from, step) => {
    const i = body.indexOf(step, from);
    assert.ok(i >= from, `in order: ${step}`);
    return i + step.length;
  }, 0);
});
