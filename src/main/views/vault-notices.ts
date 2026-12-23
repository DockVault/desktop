/*
 * Notices of calls and messages while the main window is open but not in front.
 *
 * The vault interface rings in the page and shows its own toasts, which nobody sees behind another window, and its
 * notices through the browser's push service never reach an Electron app. So the shell watches the page instead:
 *   - its page script (PAGE_SCRIPT, loaded in the vault page's <head>) listens for the vault's own call, room-call
 *     and chat events, reads the names the vault already holds, follows the vault's "Hide names in notices"
 *     setting, and hands main a typed notice through one preload method (dockvault.vault.notice);
 *   - main takes it only from the vault page in the main window's top frame (isVaultPageSender), checks every field
 *     (readNotice), and shows an OS notice and flashes the taskbar only while the window is not in front. A
 *     message waits behind a limit, and a newer notice of the same call or conversation replaces the older one.
 *   - while the app is locked a notice names nobody, and a lock or a closed window takes every notice down.
 * The same script tells main whether the page is in a call (dockvault.vault.inCall), for the tray: on every call
 * event and every IN_CALL_CHECK_MS, since the vault fires no event for a call this page ends itself.
 */

/** Where the vault page asks for the page script, on its own origin. */
export const NOTICES_PATH = '/__dv_notices__.js';

/** How often the page script looks whether the page is in a call. */
export const IN_CALL_CHECK_MS = 2000;

/** The page script: the vault's events in, typed notices out. Runs in the page's own world. */
export const PAGE_SCRIPT = `(function () {
  'use strict';
  function bridge(n) {
    var hide = false;
    try { var c = window.Push && window.Push.config && window.Push.config(); hide = !!(c && c.hide_names); } catch (_) {}
    if (hide) { n.name = null; n.place = null; }
    try { window.dockvault.vault.notice(n); } catch (_) { /* not the app, or not its page */ }
  }
  function me() {
    try { return (typeof currentUser !== 'undefined' && currentUser) ? String(currentUser.id) : ''; } catch (_) { return ''; }
  }
  function conv(id) {
    try { return window.Chat._state.byId.get(String(id)) || null; } catch (_) { return null; }
  }
  function ringing(id) {
    try { return window.Calls._state.incoming.get(id) || null; } catch (_) { return null; }
  }
  // Whether this page is in a call it placed or answered (not one ringing in), told to main only when it changes.
  var inCall = false;
  function checkCall() {
    var now = false;
    try {
      now = !!((window.Calls && window.Calls.inCall && window.Calls.inCall()) ||
        (window.GroupCalls && window.GroupCalls.inCall && window.GroupCalls.inCall()));
    } catch (_) {}
    if (now === inCall) return;
    inCall = now;
    try { window.dockvault.vault.inCall(now); } catch (_) { /* not the app, or not its page */ }
  }
  setInterval(checkCall, ${IN_CALL_CHECK_MS});
  window.addEventListener('dockvault:call', function (e) {
    setTimeout(checkCall, 300);
    var ev = (e && e.detail) || {};
    var id = String(ev.call_id || '');
    if (!id) return;
    if (ev.call_event === 'ring') {
      if (String(ev.actor_id) === me()) return;
      // The vault shows the call once it has looked its conversation up; it may not show it at all.
      var tries = 0;
      (function look() {
        var r = ringing(ev.call_id);
        if (!r) { if (++tries < 12) setTimeout(look, 250); return; }
        var info = r.info || {};
        bridge({ kind: 'call', id: id, conversation: String(ev.conversation_id || ''),
          name: (info.peer && info.peer.username) || null, place: null, video: info.kind === 'video' });
      })();
    } else if (ev.call_event === 'answered' || ev.call_event === 'ended') {
      bridge({ kind: 'call-over', id: id, conversation: null, name: null, place: null,
        missed: ev.call_event === 'ended' && ev.outcome === 'missed' });
    }
  });
  window.addEventListener('dockvault:group-call', function (e) {
    setTimeout(checkCall, 300);
    var ev = (e && e.detail) || {};
    if (ev.call_event !== 'started' || String(ev.actor_id) === me()) return;
    var c = conv(ev.conversation_id);
    if (c && c.muted) return;
    bridge({ kind: 'group-call', id: String(ev.call_id || ''), conversation: String(ev.conversation_id || ''),
      name: null, place: (c && c.title) || null });
  });
  window.addEventListener('dockvault:chat', function (e) {
    var ev = (e && e.detail) || {};
    if (ev.chat_event !== 'message' || String(ev.actor_id) === me()) return;
    var id = String(ev.conversation_id || '');
    // As the vault's own notice does: after the list has caught up, and only for an unread, unmuted conversation.
    setTimeout(function () {
      var c = conv(id);
      if (!c || c.muted || !c.unread) return;
      bridge({ kind: 'message', id: null, conversation: id,
        name: (c.last_message && c.last_message.sender_name) || (c.kind === 'group' ? null : c.title) || null,
        place: c.kind === 'group' ? (c.title || null) : null });
    }, 700);
  });
})();
`;

export type NoticeKind = 'call' | 'call-over' | 'group-call' | 'message';

/** A notice as main accepts it from the page. */
export interface PageNotice {
  kind: NoticeKind;
  /** A call's id. */
  id: string | null;
  /** The conversation (or room) it belongs to. */
  conversation: string | null;
  /** Who is calling or wrote. */
  name: string | null;
  /** A room or group conversation's title. */
  place: string | null;
  video: boolean;
  missed: boolean;
}

const KINDS = new Set<NoticeKind>(['call', 'call-over', 'group-call', 'message']);
const ID = /^[0-9a-f-]{36}$/;
// No control or direction characters: the words show as they are, never reordered (as the vault's own notices).
// eslint-disable-next-line no-control-regex -- control characters are removed on purpose
const UNSHOWABLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g;

function words(v: unknown, most: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(UNSHOWABLE, '').trim().slice(0, most);
  return s || null;
}
function idOf(v: unknown): string | null {
  return typeof v === 'string' && ID.test(v) ? v : null;
}

/** What the page sent, checked field by field, or null when it is not a notice. */
export function readNotice(raw: unknown): PageNotice | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.kind !== 'string' || !KINDS.has(r.kind as NoticeKind)) return null;
  const kind = r.kind as NoticeKind;
  const n: PageNotice = {
    kind,
    id: idOf(r.id),
    conversation: idOf(r.conversation),
    name: words(r.name, 80),
    place: words(r.place, 80),
    video: r.video === true,
    missed: r.missed === true,
  };
  if ((kind === 'call' || kind === 'call-over') && !n.id) return null;
  if (kind === 'message' && !n.conversation) return null;
  return n;
}

/** The words of a notice. Names only when they may be shown. */
export function noticeText(
  n: PageNotice,
  { names }: { names: boolean },
): { title: string; body: string } {
  const name = names ? n.name : null;
  const place = names ? n.place : null;
  switch (n.kind) {
    case 'call':
      return {
        title: name ? `${name} is calling` : 'Incoming call',
        body: n.video ? 'Video call. Open DockVault to answer.' : 'Open DockVault to answer.',
      };
    case 'call-over':
      return {
        title: name ? `Missed call from ${name}` : 'Missed call',
        body: 'Open DockVault to call back.',
      };
    case 'group-call':
      return {
        title: place ? `A call started in ${place}` : 'A call started',
        body: 'Open DockVault to join.',
      };
    case 'message':
      if (n.place) {
        return {
          title: place ? `New message in ${place}` : 'New message',
          body: name ? `From ${name}` : 'Open DockVault to read it.',
        };
      }
      return {
        title: name ? `New message from ${name}` : 'New message',
        body: 'Open DockVault to read it.',
      };
  }
}

/** Whether an IPC message comes from the vault page in the main window's top frame. */
export function isVaultPageSender(
  event: { sender: { mainFrame: unknown }; senderFrame: { url: string } | null } | null | undefined,
  { webContents, appOrigin }: { webContents: unknown; appOrigin: string },
): boolean {
  try {
    if (!event || !webContents || event.sender !== webContents) return false;
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
    const u = new URL(event.senderFrame.url);
    return (
      u.origin === new URL(appOrigin).origin && (u.pathname === '/' || u.pathname === '/index.html')
    );
  } catch {
    return false;
  }
}

export interface ShownNotice {
  key: string;
  title: string;
  body: string;
  /** A ringing call: it stays until it is answered, missed or clicked. */
  ringing: boolean;
  /** What a click opens: the conversation, or just the window. */
  conversation: string | null;
}

export interface NoticeDeps {
  /** Show an OS notice; one with the same key is replaced. */
  show(n: ShownNotice): void;
  /** Take a notice down, if it is shown. */
  close(key: string): void;
  /** Take every notice down. */
  closeAll(): void;
  /** Flash the taskbar button until the window comes to the front. */
  flash(): void;
  /** Whether the main window is in front. */
  inFront(): boolean;
  /** Whether the app is locked (or locking). */
  locked(): boolean;
  now?: () => number;
}

/** How many message notices a minute may bring; a call is never held back. */
export const MESSAGES_PER_MINUTE = 12;

export function createVaultNotices(deps: NoticeDeps) {
  const now = deps.now || (() => Date.now());
  const rings = new Map<string, PageNotice>(); // a call shown as ringing, by id
  let sent: number[] = [];
  return {
    /** A notice from the page. Returns whether something was shown. */
    handle(raw: unknown): boolean {
      const n = readNotice(raw);
      if (!n) return false;
      const names = !deps.locked();
      if (n.kind === 'call-over') {
        const ring = rings.get(n.id as string);
        rings.delete(n.id as string);
        deps.close(`call:${n.id}`);
        if (!ring || !n.missed || deps.inFront()) return false;
        const t = noticeText({ ...ring, kind: 'call-over' }, { names });
        deps.show({ key: `call:${n.id}`, ...t, ringing: false, conversation: ring.conversation });
        deps.flash();
        return true;
      }
      if (deps.inFront()) return false;
      if (n.kind === 'message') {
        const t0 = now();
        sent = sent.filter((t) => t0 - t < 60_000);
        if (sent.length >= MESSAGES_PER_MINUTE) return false;
        sent.push(t0);
      }
      if (n.kind === 'call') rings.set(n.id as string, n);
      const key =
        n.kind === 'call'
          ? `call:${n.id}`
          : n.kind === 'group-call'
            ? `room:${n.conversation ?? n.id ?? ''}`
            : `chat:${n.conversation}`;
      deps.show({
        key,
        ...noticeText(n, { names }),
        ringing: n.kind === 'call',
        conversation: n.conversation,
      });
      deps.flash();
      return true;
    },
    /** A lock, a closed window or a sign-out: nothing stays on screen. */
    clear(): void {
      rings.clear();
      deps.closeAll();
    },
  };
}

/** Page script for a click: open the conversation through the vault's own notice handler. */
export function openConversationJs(conversation: string): string | null {
  if (!ID.test(conversation)) return null;
  const url = JSON.stringify(`/#chat=${conversation}`);
  return `(function(){try{if(window.Push&&typeof Push.opened==="function")Push.opened(${url});}catch(e){}return true;})()`;
}
