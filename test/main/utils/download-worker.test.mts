/*
 * THE PINNED DOWNLOAD WORKER KEEPS A FINISHED DOWNLOAD UNTIL THE BROWSER ASKS FOR IT.
 *
 * The bundled interface writes a download into a slot of its download worker and then points a hidden
 * frame at the slot's address; the worker answers that request with the stream. A small file is written
 * at once, so the page says it is complete before the frame's request has reached the worker. The worker
 * of vault 0.33.2 dropped the slot at that moment and answered 404, and no download started, with no
 * error anywhere. These tests run the pinned worker, so a new pin that brings that back fails here.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const PINNED = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'vendor',
  'vault',
  'static',
  'js',
  'download-sw.js',
);

// A service worker global, enough to run the worker script: its listeners are captured, its timers are
// held so a test can run them, and Response, ReadableStream and MessageChannel are Node's own.
function loadWorker(file) {
  const listeners: Record<string, (event: unknown) => void> = {};
  const timers: { fn: () => void; ms: number }[] = [];
  const self = {
    // An http origin: Node's URL gives a custom scheme's address an opaque origin, which the app's
    // privileged scheme does not have; the worker only compares the two.
    location: { origin: 'https://app.example' },
    clients: { claim: () => Promise.resolve() },
    skipWaiting: () => Promise.resolve(),
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
  };
  const context = vm.createContext({
    self,
    URL,
    Response,
    ReadableStream,
    Uint8Array,
    Map,
    Date,
    Number,
    String,
    Error,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
  });
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });

  async function open(id, size) {
    const channel = new MessageChannel();
    const ready = new Promise<{ url: string }>((resolve) => {
      channel.port1.onmessage = (e) => resolve(e.data);
    });
    listeners.message({
      data: { type: 'dv-sink-open', id, filename: 'f.bin', size, mime: 'application/octet-stream' },
      ports: [channel.port2],
    });
    const reply = await ready;
    const port = channel.port1;
    openPorts.push(port);
    // One round trip after a post, so the worker has handled it before the test goes on.
    const settle = () => new Promise((r) => setTimeout(r, 20));
    return {
      url: reply.url,
      async write(bytes) {
        const copy = new Uint8Array(bytes);
        port.postMessage({ type: 'chunk', bytes: copy.buffer }, [copy.buffer]);
        await settle();
      },
      async done() {
        port.postMessage({ type: 'done' });
        await settle();
      },
      async abort() {
        port.postMessage({ type: 'abort', reason: 'failed' });
        await settle();
      },
    };
  }
  function request(url) {
    let answer = null as unknown as Response; // set synchronously by respondWith
    listeners.fetch({
      request: { url: `https://app.example${url}` },
      respondWith: (r) => {
        answer = r;
      },
    });
    return answer;
  }
  return { open, request, timers };
}

// A test that fails part-way must not leave a port open, or the run never ends.
const openPorts: MessagePort[] = [];
test.afterEach(() => {
  for (const port of openPorts.splice(0)) port.close();
});

const bytesOf = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff);

for (const size of [10, 1000, 30000]) {
  test(`a ${size}-byte download finished before its request arrives is delivered in full`, async () => {
    const w = loadWorker(PINNED);
    const sink = await w.open(`slot-${size}`, size);
    const data = bytesOf(size);
    await sink.write(data);
    await sink.done();
    const res = w.request(sink.url); // the hidden frame's request, arriving after 'done'
    assert.ok(res, 'the worker answered');
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get('content-disposition')), /^attachment; filename="f\.bin"$/);
    assert.equal(res.headers.get('content-length'), String(size));
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), data);
  });
}

test('a download asked for before it is written still streams, in pieces', async () => {
  const w = loadWorker(PINNED);
  const sink = await w.open('slot-early', 6);
  const res = w.request(sink.url);
  assert.equal(res.status, 200);
  await sink.write([1, 2, 3]);
  await sink.write([4, 5, 6]);
  await sink.done();
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3, 4, 5, 6]);
});

test('a slot is answered once: a second request for it is a 404, not a broken stream', async () => {
  const w = loadWorker(PINNED);
  const sink = await w.open('slot-once', 3);
  await sink.write([9, 9, 9]);
  await sink.done();
  assert.equal(w.request(sink.url).status, 200);
  const again = w.request(sink.url);
  assert.equal(again.status, 404);
  assert.equal(await again.text(), 'no such download');
});

test('a download that failed before its request arrives still shows as a failed download', async () => {
  const w = loadWorker(PINNED);
  const sink = await w.open('slot-failed', 4);
  await sink.write([1, 2]);
  await sink.abort();
  const res = w.request(sink.url);
  assert.equal(res.status, 200, 'the browser gets the download, so it can mark it failed');
  await assert.rejects(res.arrayBuffer(), 'its body errors instead of ending short');
});

test('a finished slot whose request never comes goes when it expires', async () => {
  const w = loadWorker(PINNED);
  const sink = await w.open('slot-expiring', 1);
  await sink.write([1]);
  await sink.done();
  const expiry = w.timers.filter((t) => t.ms === 60_000);
  assert.equal(expiry.length, 1, 'one expiry is set for the finished slot');
  expiry[0].fn();
  assert.equal(w.request(sink.url).status, 404);
});
