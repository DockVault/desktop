/*
 * Calls and messages reach the person while the window is behind another, and nothing else gets through.
 *
 * The page script watches the vault's own events and hands main a typed notice; main checks every field, writes
 * the words, names nobody while the app is locked, shows nothing while the window is in front, and limits the
 * messages. These tests drive the page script in a stand-in page, the checks and words, the decisions, and the
 * vault code the script relies on.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  PAGE_SCRIPT,
  IN_CALL_CHECK_MS,
  readNotice,
  noticeText,
  createVaultNotices,
  isVaultPageSender,
  openConversationJs,
  MESSAGES_PER_MINUTE,
} from '#built/main/views/vault-notices.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const VAULT_JS = path.join(ROOT, 'vendor', 'vault', 'static', 'js');
const CALL = '11111111-2222-3333-4444-555555555555';
const CHAT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const ROOM = '99999999-8888-7777-6666-555555555555';

// ---------------------------------------------------------------------------------------------------------
// The page script, in a stand-in page.

function page({ hideNames = false } = {}) {
  const listeners = new Map<string, ((e: { detail: unknown }) => void)[]>();
  const sent: Record<string, unknown>[] = [];
  const inCallSaid: boolean[] = [];
  const incoming = new Map<string, unknown>();
  const byId = new Map<string, unknown>();
  const now = { call: false, group: false };
  const window = {
    addEventListener: (type: string, fn: (e: { detail: unknown }) => void) =>
      listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    dockvault: {
      vault: {
        notice: (n: Record<string, unknown>) => sent.push({ ...n }),
        inCall: (active: boolean) => inCallSaid.push(active),
      },
    },
    Calls: { _state: { incoming }, inCall: () => now.call },
    GroupCalls: { inCall: () => now.group },
    Chat: { _state: { byId } },
    Push: { config: () => ({ hide_names: hideNames }) },
  };
  const every: { fn: () => void; ms: number }[] = [];
  const ctx = vm.createContext({
    window,
    currentUser: { id: 7 },
    String,
    setTimeout: (fn: () => void) => fn(), // the script's waits run at once here
    setInterval: (fn: () => void, ms: number) => every.push({ fn, ms }),
  });
  vm.runInContext(PAGE_SCRIPT, ctx);
  const fire = (type: string, detail: unknown) =>
    (listeners.get(type) ?? []).forEach((fn) => fn({ detail }));
  const tick = () => every.forEach((t) => t.fn());
  return { fire, sent, incoming, byId, now, inCallSaid, every, tick };
}

test('a call ringing from someone else, as the vault shows it, is handed on with the caller and the kind', () => {
  const p = page();
  p.incoming.set(CALL, { info: { kind: 'video', peer: { username: 'alice' } } });
  p.fire('dockvault:call', {
    call_event: 'ring',
    call_id: CALL,
    conversation_id: CHAT,
    actor_id: 3,
  });
  assert.deepEqual(p.sent, [
    { kind: 'call', id: CALL, conversation: CHAT, name: 'alice', place: null, video: true },
  ]);
});

test('a call this person makes, or one the vault does not show, is not handed on', () => {
  const p = page();
  p.incoming.set(CALL, { info: { kind: 'audio', peer: { username: 'alice' } } });
  p.fire('dockvault:call', { call_event: 'ring', call_id: CALL, actor_id: 7 });
  const q = page();
  q.fire('dockvault:call', { call_event: 'ring', call_id: CALL, actor_id: 3 });
  assert.deepEqual([...p.sent, ...q.sent], []);
});

test('a call answered or ended is handed on as over, and an unanswered one as missed', () => {
  const p = page();
  p.fire('dockvault:call', { call_event: 'answered', call_id: CALL });
  p.fire('dockvault:call', { call_event: 'ended', call_id: CALL, outcome: 'missed' });
  p.fire('dockvault:call', { call_event: 'ended', call_id: CALL, outcome: 'declined' });
  assert.deepEqual(
    p.sent.map((n) => [n.kind, n.missed]),
    [
      ['call-over', false],
      ['call-over', true],
      ['call-over', false],
    ],
  );
});

test('a new message in an unread, unmuted conversation is handed on with who wrote and where', () => {
  const p = page();
  p.byId.set(CHAT, {
    kind: 'group',
    title: 'Team',
    unread: 2,
    muted: false,
    last_message: { sender_name: 'bob' },
  });
  p.fire('dockvault:chat', { chat_event: 'message', conversation_id: CHAT, actor_id: 3 });
  assert.deepEqual(p.sent, [
    { kind: 'message', id: null, conversation: CHAT, name: 'bob', place: 'Team' },
  ]);
});

test('a muted, read or own message, and anything else in the chat, is not handed on', () => {
  const p = page();
  p.byId.set(CHAT, { kind: 'direct', title: 'bob', unread: 1, muted: true });
  p.fire('dockvault:chat', { chat_event: 'message', conversation_id: CHAT, actor_id: 3 });
  p.byId.set(CHAT, { kind: 'direct', title: 'bob', unread: 0, muted: false });
  p.fire('dockvault:chat', { chat_event: 'message', conversation_id: CHAT, actor_id: 3 });
  p.byId.set(CHAT, { kind: 'direct', title: 'bob', unread: 1, muted: false });
  p.fire('dockvault:chat', { chat_event: 'message', conversation_id: CHAT, actor_id: 7 });
  p.fire('dockvault:chat', { chat_event: 'typing', conversation_id: CHAT, actor_id: 3 });
  assert.deepEqual(p.sent, []);
});

test("a room's call starting is handed on with the room, unless the room is muted", () => {
  const p = page();
  p.byId.set(ROOM, { kind: 'group', title: 'Standup', muted: false });
  p.fire('dockvault:group-call', {
    call_event: 'started',
    call_id: CALL,
    conversation_id: ROOM,
    actor_id: 3,
  });
  p.byId.set(ROOM, { kind: 'group', title: 'Standup', muted: true });
  p.fire('dockvault:group-call', {
    call_event: 'started',
    call_id: CALL,
    conversation_id: ROOM,
    actor_id: 3,
  });
  p.fire('dockvault:group-call', {
    call_event: 'joined',
    call_id: CALL,
    conversation_id: ROOM,
    actor_id: 3,
  });
  assert.equal(p.sent.length, 1);
  assert.equal(p.sent[0].kind, 'group-call');
  assert.equal(p.sent[0].place, 'Standup');
});

test("the vault's own 'Hide names in notices' keeps names out of what is handed on", () => {
  const p = page({ hideNames: true });
  p.incoming.set(CALL, { info: { kind: 'audio', peer: { username: 'alice' } } });
  p.fire('dockvault:call', { call_event: 'ring', call_id: CALL, actor_id: 3 });
  p.byId.set(CHAT, {
    kind: 'group',
    title: 'Team',
    unread: 1,
    muted: false,
    last_message: { sender_name: 'bob' },
  });
  p.fire('dockvault:chat', { chat_event: 'message', conversation_id: CHAT, actor_id: 3 });
  assert.equal(p.sent.length, 2);
  for (const n of p.sent) {
    assert.equal(n.name, null);
    assert.equal(n.place, null);
  }
});

// ---------------------------------------------------------------------------------------------------------
// What main accepts, and the words it writes.

test('a notice is read field by field, and anything that is not one is refused', () => {
  const ok = readNotice({
    kind: 'call',
    id: CALL,
    conversation: CHAT,
    name: ' alice ',
    video: true,
  });
  assert.deepEqual(ok, {
    kind: 'call',
    id: CALL,
    conversation: CHAT,
    name: 'alice',
    place: null,
    video: true,
    missed: false,
  });
  for (const bad of [
    null,
    'call',
    { kind: 'popup', id: CALL },
    { kind: 'call' },
    { kind: 'call', id: 'not-an-id' },
    { kind: 'call-over', id: '../x' },
    { kind: 'message' },
    { kind: 'message', conversation: 'javascript:alert(1)' },
  ])
    assert.equal(readNotice(bad), null, JSON.stringify(bad));
  assert.equal(
    readNotice({ kind: 'message', conversation: CHAT, id: 'x' })?.id,
    null,
    'a bad id is dropped',
  );
});

test('names lose control and direction characters and are cut short', () => {
  const rlo = String.fromCharCode(0x202e);
  const nul = String.fromCharCode(0);
  const n = readNotice({
    kind: 'message',
    conversation: CHAT,
    name: `ev${rlo}il${nul}`,
    place: 'x'.repeat(300),
  });
  assert.equal(n?.name, 'evil');
  assert.equal(n?.place?.length, 80);
  assert.equal(
    readNotice({ kind: 'message', conversation: CHAT, name: rlo })?.name,
    null,
    'nothing left: no name',
  );
});

function must<T>(v: T | null): T {
  assert.ok(v, 'read as a notice');
  return v;
}

test('the words name who and where only when names may be shown', () => {
  const call = must(readNotice({ kind: 'call', id: CALL, name: 'alice', video: true }));
  const msg = must(readNotice({ kind: 'message', conversation: CHAT, name: 'bob' }));
  const group = must(
    readNotice({ kind: 'message', conversation: CHAT, name: 'bob', place: 'Team' }),
  );
  const room = must(readNotice({ kind: 'group-call', conversation: ROOM, place: 'Standup' }));
  assert.deepEqual(noticeText(call, { names: true }), {
    title: 'alice is calling',
    body: 'Video call. Open DockVault to answer.',
  });
  assert.equal(noticeText(msg, { names: true }).title, 'New message from bob');
  assert.deepEqual(noticeText(group, { names: true }), {
    title: 'New message in Team',
    body: 'From bob',
  });
  assert.equal(noticeText(room, { names: true }).title, 'A call started in Standup');
  for (const n of [call, msg, group, room]) {
    const t = noticeText(n, { names: false });
    assert.ok(!/alice|bob|Team|Standup/.test(t.title + t.body), JSON.stringify(t));
  }
});

// ---------------------------------------------------------------------------------------------------------
// What main does with it.

function main({ inFront = false, locked = false } = {}) {
  const log: string[] = [];
  const shown: {
    key: string;
    title: string;
    body: string;
    ringing: boolean;
    conversation: string | null;
  }[] = [];
  let t = 0;
  const state = { inFront, locked };
  const notices = createVaultNotices({
    show: (n) => {
      shown.push(n);
      log.push(`show ${n.key}`);
    },
    close: (key) => log.push(`close ${key}`),
    closeAll: () => log.push('close all'),
    flash: () => log.push('flash'),
    inFront: () => state.inFront,
    locked: () => state.locked,
    now: () => t,
  });
  return { notices, log, shown, state, tick: (ms: number) => (t += ms) };
}

test('nothing is shown while the window is in front', () => {
  const m = main({ inFront: true });
  assert.equal(m.notices.handle({ kind: 'call', id: CALL, name: 'alice' }), false);
  assert.equal(m.notices.handle({ kind: 'message', conversation: CHAT, name: 'bob' }), false);
  assert.deepEqual(m.log, []);
});

test('behind another window a call rings as a notice that stays, and the taskbar flashes', () => {
  const m = main();
  assert.equal(
    m.notices.handle({ kind: 'call', id: CALL, conversation: CHAT, name: 'alice' }),
    true,
  );
  assert.deepEqual(m.log, [`show call:${CALL}`, 'flash']);
  assert.equal(m.shown[0].title, 'alice is calling');
  assert.equal(m.shown[0].ringing, true);
});

test('a call answered takes its notice down; one missed is replaced by a missed-call notice', () => {
  const m = main();
  m.notices.handle({ kind: 'call', id: CALL, conversation: CHAT, name: 'alice' });
  m.notices.handle({ kind: 'call-over', id: CALL, missed: false });
  assert.deepEqual(m.log.slice(2), [`close call:${CALL}`]);
  const n = main();
  n.notices.handle({ kind: 'call', id: CALL, conversation: CHAT, name: 'alice' });
  n.notices.handle({ kind: 'call-over', id: CALL, missed: true });
  assert.deepEqual(n.log.slice(2), [`close call:${CALL}`, `show call:${CALL}`, 'flash']);
  assert.equal(n.shown[1].title, 'Missed call from alice');
  assert.equal(n.shown[1].ringing, false);
  assert.equal(n.shown[1].conversation, CHAT, 'a click opens the conversation');
  const unknown = main();
  assert.equal(
    unknown.notices.handle({ kind: 'call-over', id: CALL, missed: true }),
    false,
    'never rang here',
  );
});

test('while the app is locked a notice names nobody', () => {
  const m = main({ locked: true });
  m.notices.handle({ kind: 'call', id: CALL, name: 'alice' });
  m.notices.handle({ kind: 'message', conversation: CHAT, name: 'bob', place: 'Team' });
  assert.deepEqual(
    m.shown.map((n) => n.title),
    ['Incoming call', 'New message'],
  );
});

test('a newer message in the same conversation replaces the older notice; messages are limited, calls are not', () => {
  const m = main();
  for (let i = 0; i < MESSAGES_PER_MINUTE + 5; i++)
    m.notices.handle({ kind: 'message', conversation: CHAT, name: 'bob' });
  assert.equal(m.shown.length, MESSAGES_PER_MINUTE);
  assert.ok(
    m.shown.every((n) => n.key === `chat:${CHAT}`),
    'one key: each replaces the last',
  );
  assert.equal(
    m.notices.handle({ kind: 'call', id: CALL, name: 'alice' }),
    true,
    'a call still rings',
  );
  m.tick(60_000);
  assert.equal(
    m.notices.handle({ kind: 'message', conversation: CHAT, name: 'bob' }),
    true,
    'a minute later',
  );
});

test('clearing takes every notice down and forgets the ringing calls', () => {
  const m = main();
  m.notices.handle({ kind: 'call', id: CALL, name: 'alice' });
  m.notices.clear();
  assert.equal(m.notices.handle({ kind: 'call-over', id: CALL, missed: true }), false);
  assert.ok(m.log.includes('close all'));
});

// ---------------------------------------------------------------------------------------------------------
// Who may ask, and what a click runs.

test('only the vault page in the main window top frame may hand on a notice', () => {
  const mainFrame = { url: 'dockvault://app/' };
  const wc = { mainFrame };
  const opts = { webContents: wc, appOrigin: 'dockvault://app' };
  assert.equal(isVaultPageSender({ sender: wc, senderFrame: mainFrame }, opts), true);
  const at = (url: string) => {
    const f = { url };
    return isVaultPageSender(
      { sender: { mainFrame: f }, senderFrame: f },
      { ...opts, webContents: null },
    );
  };
  assert.equal(at('dockvault://app/'), false, 'no main window');
  const other = { mainFrame };
  assert.equal(
    isVaultPageSender({ sender: other, senderFrame: mainFrame }, opts),
    false,
    'another window',
  );
  assert.equal(
    isVaultPageSender({ sender: wc, senderFrame: { url: 'dockvault://app/' } }, opts),
    false,
    'a frame inside the page',
  );
  for (const url of [
    'dockvault://app/__dv_shell__/server-setup.html',
    'https://vault.example.com/',
  ]) {
    const f = { url };
    const w = { mainFrame: f };
    assert.equal(
      isVaultPageSender({ sender: w, senderFrame: f }, { ...opts, webContents: w }),
      false,
      url,
    );
  }
});

test('a click opens the conversation through the vault, and only a real conversation id', () => {
  assert.match(openConversationJs(CHAT) ?? '', new RegExp(`Push\\.opened\\("/#chat=${CHAT}"\\)`));
  assert.equal(openConversationJs('");alert(1);("'), null);
});

// ---------------------------------------------------------------------------------------------------------
// The vault code the page script reads: a vault release that changed it would leave notices silent.

test('the bundled vault still offers what the page script reads', () => {
  const read = (f: string) => fs.readFileSync(path.join(VAULT_JS, f), 'utf8');
  const app = read('app.js');
  for (const ev of ['dockvault:call', 'dockvault:chat', 'dockvault:group-call'])
    assert.ok(app.includes(`new CustomEvent('${ev}'`), `app.js dispatches ${ev}`);
  assert.match(read('calls.js'), /window\.Calls = \{[\s\S]*?_state: C/);
  assert.match(
    read('calls.js'),
    /C\.incoming\.set\(info\.id, \{ info: Object\.assign\(\{\}, info, \{ peer \}\)/,
  );
  assert.match(read('chat.js'), /window\.Chat = \{[^}]*_state: S/);
  assert.match(read('chat.js'), /function conv\(id\) \{ return S\.byId\.get\(String\(id\)\)/);
  const push = read('push.js');
  assert.match(push, /window\.Push = \{[^}]*\bopened\b[^}]*config: \(\) => P\.config/);
});

test('the page says when it is in a call and when it is not, once per change, on an event or the regular look', () => {
  const p = page();
  assert.deepEqual(
    p.every.map((t) => t.ms),
    [IN_CALL_CHECK_MS],
    'one regular look',
  );
  p.tick();
  assert.deepEqual(p.inCallSaid, [], 'nothing to say while not in a call');
  p.now.call = true;
  p.fire('dockvault:call', { call_event: 'answered', call_id: CALL });
  p.tick();
  assert.deepEqual(p.inCallSaid, [true], 'said once');
  p.now.call = false;
  p.tick();
  assert.deepEqual(p.inCallSaid, [true, false], 'a call it ended itself, seen by the regular look');
  p.now.group = true;
  p.fire('dockvault:group-call', { call_event: 'joined', call_id: CALL, actor_id: 7 });
  assert.deepEqual(p.inCallSaid, [true, false, true], "a room's call counts too");
});
