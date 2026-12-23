/**
 * @file tests/sync/sync-serve-stall.test.js
 * @description A cert-tail serve whose reader stops reading must end. While a
 * serve is marked in flight, the transport rebuild and the heartbeat eviction
 * both stand down for that peer, so a serve that never ends keeps a dead link
 * for good (two mainnet partner nodes, 2026-12-23). The last test runs on two
 * real libp2p nodes.
 *
 * © 2026 The AI Lab Intelligence Unobscured, Inc.
 * License: TIPCL-1.0
 */

"use strict";

const path = require("path");

const SRC = path.resolve(__dirname, "../../src");
const SHARED = path.resolve(__dirname, "../../../shared");
const { initCrypto, shake256 } = require(path.join(SHARED, "crypto"));
const { SNAPSHOT_DOWNLOAD } = require(path.join(SHARED, "constants"));
const { initDAG } = require(path.join(SRC, "dag"));
const { createSyncHandler } = require(path.join(SRC, "sync", "sync-handler"));
const { loadTypes, encode } = require(path.join(SRC, "network", "proto"));

const STALL_MS = SNAPSHOT_DOWNLOAD.STALL_MS;
const tick = () => new Promise((r) => setImmediate(r));

let libp2p;
beforeAll(async () => {
  await initCrypto();
  await loadTypes();
  // Loaded once: jest's ESM loader does not tolerate the first dynamic import racing inside a test.
  const { createLibp2p } = await import("libp2p");
  const { tcp } = await import("@libp2p/tcp");
  const { noise } = await import("@chainsafe/libp2p-noise");
  const { yamux } = await import("@chainsafe/libp2p-yamux");
  libp2p = { createLibp2p, tcp, noise, yamux };
});
afterEach(() => jest.useRealTimers());

function cert(round, bytes = 0) {
  const hash = shake256(`cert:${round}`);
  const txs = bytes ? [{ tx_id: shake256(`tx:${round}`), tx_type: "X", timestamp: 1, prev: [], data: { pad: "a".repeat(bytes) }, signature: "00" }] : [];
  return {
    hash, round, author_node_id: "tip://node/n1",
    batch: { round, author_node_id: "tip://node/n1", txs, signature: "00" },
    acknowledgments: [], parent_hashes: [], signature: "00",
  };
}

function server({ from = 1, to = 5, bytes = 0 } = {}) {
  const dag = initDAG({ dbPath: ":memory:" });
  for (let r = from; r <= to; r++) dag.saveCertificate(cert(r, bytes));
  return createSyncHandler({ dag, network: { node: {} } });
}

/** A stream whose writes go through `write`; the request is already on it. */
function streamWith(write) {
  const s = {
    aborted: null, chunks: 0,
    source: (async function* () { yield encode("SyncRequest", { fromRound: 1, toRound: 0, merkleRoot: new Uint8Array(), batchSize: 100 }); })(),
    sink: async (src) => { for await (const chunk of src) { s.chunks++; await write(chunk); } },
    abort: (err) => { s.aborted = err; },   // a dead connection: abort does not settle the pending write
    close: () => {},
  };
  return s;
}
const stuck = () => streamWith(() => new Promise(() => {}));
const paced = (ms) => streamWith((chunk) => new Promise((r) => setTimeout(r, ms(chunk))));

const fakeTimers = () => jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
async function started(s) { for (let i = 0; i < 200 && s.chunks === 0; i++) await tick(); expect(s.chunks).toBe(1); }
function run(sync, s, peer) { const r = { done: false }; r.p = sync.handleIncomingSync(s, peer).then(() => { r.done = true; }); return r; }

describe("cert-tail serve: a reader that stops reading", () => {
  test("ends the serve, aborts the stream and frees the peer at once", async () => {
    fakeTimers();
    const sync = server();
    const s = stuck();
    const serve = run(sync, s, "peer");
    await started(s);
    await jest.advanceTimersByTimeAsync(STALL_MS - 1_000);
    expect([serve.done, sync.isServingTo("peer")]).toEqual([false, true]);
    await jest.advanceTimersByTimeAsync(2_000);
    expect([serve.done, sync.isServingTo("peer")]).toEqual([true, false]);
    expect(String(s.aborted)).toMatch(/stopped reading/);
  });

  test("ends a snapshot_required answer too", async () => {
    fakeTimers();
    const s = stuck();
    const serve = run(server({ from: 100, to: 101 }), s, "peer");
    await started(s);
    await jest.advanceTimersByTimeAsync(STALL_MS + 1_000);
    expect(serve.done).toBe(true);
  });

  test("does not free the peer while another serve to it is moving", async () => {
    fakeTimers();
    const sync = server();
    const dead = stuck();
    const first = run(sync, dead, "peer");
    await started(dead);
    await jest.advanceTimersByTimeAsync(STALL_MS / 2);
    const live = paced(() => STALL_MS / 3);          // the peer asked again; this one is slow but moving
    const second = run(sync, live, "peer");
    await started(live);
    await jest.advanceTimersByTimeAsync(STALL_MS / 2 + 1_000);
    expect([first.done, second.done, sync.isServingTo("peer")]).toEqual([true, false, true]);
    await jest.advanceTimersByTimeAsync(STALL_MS * 3);
    expect([second.done, live.aborted]).toEqual([true, null]);
  });

  test("the grace of an earlier serve does not cover one that stalls after it", async () => {
    fakeTimers();
    const sync = server();
    const ok = paced(() => 10_000);                  // slow, so its grace is far longer than the stall bound
    const first = run(sync, ok, "peer");
    await started(ok);
    await jest.advanceTimersByTimeAsync(STALL_MS * 2);
    expect([first.done, sync.isServingTo("peer")]).toEqual([true, true]);
    const dead = stuck();
    const second = run(sync, dead, "peer");
    await started(dead);
    await jest.advanceTimersByTimeAsync(STALL_MS + 1_000);
    expect([second.done, sync.isServingTo("peer")]).toEqual([true, false]);
  });

  test("a slow reader that keeps reading is served to the end and keeps its drain grace", async () => {
    fakeTimers();
    const sync = server();
    const s = paced(() => STALL_MS - 5_000);
    const serve = run(sync, s, "peer");
    await started(s);
    await jest.advanceTimersByTimeAsync(STALL_MS * 8);
    expect([serve.done, s.aborted, sync.isServingTo("peer")]).toEqual([true, null, true]);
  });

  test("one large certificate over a thin link counts as progress while it moves", async () => {
    fakeTimers();
    const s = paced((chunk) => chunk.length / 16);   // 16 KB/s: 1.5 MB takes longer than the stall bound
    const serve = run(server({ to: 1, bytes: 1_500_000 }), s, "peer");
    await started(s);
    await jest.advanceTimersByTimeAsync(STALL_MS * 3);
    expect([serve.done, s.aborted]).toEqual([true, null]);
  });
});

describe("cert-tail request: the requester gives up", () => {
  function requester(source) {
    const s = { aborted: null, closed: 0, sink: async (src) => { for await (const _ of src) { /* request */ } }, source, abort: (e) => { s.aborted = e; }, close: () => { s.closed++; } };
    const dag = initDAG({ dbPath: ":memory:" });
    return { s, sync: createSyncHandler({ dag, network: { openStream: async () => s } }) };
  }

  test("a stall aborts the stream, so the server stops", async () => {
    const { s, sync } = requester((async function* () { await new Promise(() => {}); })());
    const r = await sync.syncFromPeer("peer", { fromRound: 1, totalTimeoutMs: 100 });
    expect(r.imported).toBe(0);
    expect(String(s.aborted)).toMatch(/stalled/);
  });

  test("a response over the size cap aborts the stream", async () => {
    const { s, sync } = requester((async function* () { for (;;) yield Buffer.alloc(1024); })());
    const r = await sync.syncFromPeer("peer", { fromRound: 1, totalTimeoutMs: 1_000, maxResponseBytes: 4096 });
    expect(r.imported).toBe(0);
    expect(String(s.aborted)).toMatch(/max bytes/);
  });
});

test("two libp2p nodes: a requester that aborts ends the serve, and the peer is free at once", async () => {
  const { createLibp2p, tcp, noise, yamux } = libp2p;
  const mk = () => createLibp2p({
    addresses: { listen: ["/ip4/127.0.0.1/tcp/0"] },
    transports: [tcp()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
  });
  const [a, b] = await Promise.all([mk(), mk()]);
  try {
    const dag = initDAG({ dbPath: ":memory:" });
    for (let r = 1; r <= 8; r++) dag.saveCertificate(cert(r, 200_000));   // more than one stream window
    const sync = createSyncHandler({ dag, isAuthorizedPeer: () => true, network: { node: a, handle: (p, h) => a.handle(p, h) } });
    await sync.registerProtocol();
    const peer = b.peerId.toString();
    const stream = await b.dialProtocol(a.getMultiaddrs()[0], sync.SYNC_PROTOCOL);
    await stream.sink([encode("SyncRequest", { fromRound: 1, toRound: 0, merkleRoot: new Uint8Array(), batchSize: 100 })]);
    const until = async (ok) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)); return ok(); };
    expect(await until(() => sync.isServingTo(peer))).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(sync.isServingTo(peer)).toBe(true);     // nobody reads: the serve is held by flow control
    stream.abort(new Error("sync stalled"));
    expect(await until(() => !sync.isServingTo(peer))).toBe(true);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
  }
}, 20_000);
