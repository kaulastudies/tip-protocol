/**
 * @file tests/consensus/one-batch-per-round.test.js
 * @description From the deterministic-commit activation peers ack one batch per
 * (round, node). A node whose database cannot be written for a moment (SQLite
 * while a snapshot is served on the same connection) begins its round again,
 * and must then send the batch it already signed, not a second one: peers
 * refuse any other for good, and the node could not seal that round any more.
 *
 * © 2026 The AI Lab Intelligence Unobscured, Inc.
 * License: TIPCL-1.0
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const SRC = path.resolve(__dirname, "../../src");
const SHARED = path.resolve(__dirname, "../../../shared");
const { initCrypto, generateMLDSAKeypair, shake256, computeTxId } = require(path.join(SHARED, "crypto"));
const { nowMs } = require(path.join(SHARED, "time"));
const { initDAG } = require(path.join(SRC, "dag"));
const { createMempool } = require(path.join(SRC, "consensus", "mempool"));
const { createNarwhal } = require(path.join(SRC, "consensus", "narwhal"));
const { createBatch, createBatchAck, createCertificate } = require(path.join(SRC, "consensus", "certificate"));
const { serializeCertificate, deserializeBatch, serializeBatchAck } = require(path.join(SRC, "consensus", "certificate-codec"));
const { loadTypes, encode, decode } = require(path.join(SRC, "network", "proto"));
const { getActiveCommittee } = require(path.join(SRC, "consensus", "participants"));

const ENV = "TIP_DETERMINISTIC_COMMIT_ACTIVATION_ROUND";
const SELF = "tip://node/self", B = "tip://node/peerB", C = "tip://node/peerC";
const ROUND = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, ms = 4000) => { for (let t = 0; t < ms && !ok(); t += 25) await sleep(25); return ok(); };
let kp;
const dirs = [];

beforeAll(async () => {
  await initCrypto();
  await loadTypes();
  kp = Object.fromEntries([SELF, B, C].map((id) => [id, generateMLDSAKeypair()]));
});
beforeEach(() => { process.env[ENV] = "1"; });
afterEach(() => { delete process.env[ENV]; });
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function record(i) {
  const body = { tx_type: "REGISTER_CONTENT", timestamp: 1767225600000 + i, prev: [], data: { ctid: `tip://content/one-${i}`, content_hash: shake256(`one-${i}`), seq: i } };
  body.tx_id = computeTxId(body);
  return body;
}

/** One node on one SQLite file, with two peers that ack the first batch of a round and refuse any other. */
function database() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tip-one-batch-"));
  dirs.push(dir);
  let first = true;
  return function boot(peers) {
    const dag = initDAG({ dbPath: path.join(dir, "tip.db") });
    if (first) {
      first = false;
      for (const id of [SELF, B, C]) dag.saveNode({ node_id: id, name: id, public_key: kp[id].publicKey, status: "active", registered_at: 1767225600000 });
      dag.saveCommitteeRotation({
        rotation_number: 1, effective_round: 1,
        committee: [SELF, B, C].map((id) => ({ node_id: id, public_key: kp[id].publicKey })),
        prev_rotation: 0, signer_node_ids: [], signatures: [], payload_hash: "test-one-batch", committed_at: 1767225600000,
      });
    }
    const sent = [];
    const mempool = createMempool(dag, { nodeId: SELF });
    let narwhal = null;
    const onBatch = (buf) => {
      const batch = deserializeBatch(decode("Batch", buf));
      sent.push(batch);
      if (batch.round !== ROUND) return;
      if (!peers.acked) peers.acked = batch.hash;
      if (peers.acked !== batch.hash) { peers.refused++; return; }       // as votes_seen has it on every node
      for (const id of [B, C]) setImmediate(() => narwhal.handleIncomingAck(encode("BatchAck", serializeBatchAck(createBatchAck(batch.hash, id, nowMs(), kp[id].privateKey)))));
    };
    narwhal = createNarwhal({
      dag, mempool,
      network: {
        TOPICS: { MEMPOOL: "tip/mempool", CERTIFICATES: "tip/certificates", CONSENSUS: "tip/consensus" },
        publish: (topic, buf) => { if (topic === "tip/mempool") onBatch(buf); },
        authorizedPeers: () => ({ [B]: { publicKey: kp[B].publicKey }, [C]: { publicKey: kp[C].publicKey } }),
      },
      config: { nodeId: SELF, nodeRegisteredId: SELF, nodePrivateKey: kp[SELF].privateKey, nodePublicKey: kp[SELF].publicKey },
      getNodeKey: (id) => dag.getNode(id)?.public_key || null,
      getNodeCount: () => 3,
      getCommittee: (round) => getActiveCommittee(dag, round != null ? round : narwhal.currentRound()),
      onCommit: () => {}, onCertSaved: () => {},
    });
    return {
      dag, mempool, narwhal, sent,
      hashes: () => [...new Set(sent.filter((b) => b.round === ROUND).map((b) => b.hash))],
      sealed: () => dag.getCertificateByAuthorRound(SELF, ROUND),
      /** A row iterator left open on the node's own connection, as a snapshot being served: every write throws. */
      busy() {
        const rows = dag._store.db.prepare("SELECT 1 AS x UNION ALL SELECT 2 UNION ALL SELECT 3").iterate();
        rows.next();
        expect(() => dag._store.db.prepare("DELETE FROM mempool WHERE 0").run()).toThrow("busy executing a query");
        return () => rows.return();
      },
      async down() { narwhal.stop(); await dag.flush(); dag.close(); },
    };
  };
}

const cert = (round, author, parents) => {
  const b = createBatch(round, author, [], kp[author].privateKey, parents);
  return createCertificate(round, author, b, [B, C].map((id) => createBatchAck(b.hash, id, nowMs(), kp[id].privateKey)), parents, kp[author].privateKey);
};
/** At ROUND - 1, with the peers' certificates of the round before it stored. */
function join(n) {
  n.narwhal.start();
  n.narwhal.exitSyncMode(ROUND - 1);
  const below = [B, C].map((id) => { const c = cert(ROUND - 2, id, []); n.dag.saveCertificate(c); return c.hash; });
  return () => { for (const id of [B, C]) n.narwhal.handleIncomingCertificate(encode("Certificate", serializeCertificate(cert(ROUND - 1, id, below)))); };
}

test("control: with a database that can be written the node sends one batch and seals it", async () => {
  const peers = { acked: null, refused: 0 }, n = database()(peers);
  try {
    n.mempool.add(record(1));
    join(n)();
    expect(await until(() => !!n.sealed())).toBe(true);
    expect([n.hashes().length, peers.refused]).toEqual([1, 0]);
  } finally { await n.down(); }
}, 20000);

test("the database is busy while the batch is cut and its certificate sealed: the same batch is sent again, and sealed", async () => {
  const peers = { acked: null, refused: 0 }, n = database()(peers);
  try {
    const tx = record(2);
    n.mempool.add(tx);
    const parentsArrive = join(n);
    // The parents are stored, then the connection is busy: the batch and its certificate cannot be.
    const save = n.dag.saveCertificate;
    let free = null;
    n.dag.saveCertificate = (c) => { const r = save(c); if (c.round === ROUND - 1 && c.author_node_id === C && !free) free = n.busy(); return r; };
    parentsArrive();
    expect(await until(() => n.hashes().length > 0)).toBe(true);
    await sleep(60);                                     // both acks are in, the certificate could not be stored
    expect(n.sealed()).toBeFalsy();
    n.mempool.add(record(3));                            // a client's next record: a fresh batch would hold it too
    free();
    const sealed = await until(() => !!n.sealed());
    expect({ batches: n.hashes().length, refused: peers.refused, sealed }).toEqual({ batches: 1, refused: 0, sealed: true });
    expect(n.sealed().batch.txs.map((t) => t.tx_id)).toEqual([tx.tx_id]);
    expect(n.mempool.has(tx.tx_id)).toBe(false);         // sealed, so not queued a second time
    expect(n.mempool.has(record(3).tx_id) || n.sent.some((b) => b.round > ROUND && b.txs.some((t) => t.tx_id === record(3).tx_id))).toBe(true);
  } finally { await n.down(); }
}, 20000);

test("a batch that could not be stored is stored as soon as the database allows: a restart sends the same one", async () => {
  const peers = { acked: null, refused: 0 }, boot = database(), n = boot(peers);
  let first = null;
  try {
    n.mempool.add(record(4));
    const parentsArrive = join(n);
    const save = n.dag.saveCertificate;
    let free = null;
    n.dag.saveCertificate = (c) => {
      if (c.author_node_id === SELF) throw new Error("This database connection is busy executing a query");   // never sealed in this process
      const r = save(c); if (c.round === ROUND - 1 && c.author_node_id === C && !free) free = n.busy(); return r;
    };
    parentsArrive();
    expect(await until(() => n.hashes().length > 0)).toBe(true);
    first = n.sent.find((b) => b.round === ROUND).hash;
    free();
    await sleep(400);
  } finally { await n.down(); }
  const again = boot(peers);
  try {
    again.narwhal.start();
    again.narwhal.exitSyncMode(ROUND - 1);
    const sealed = await until(() => !!again.sealed());
    expect({ batches: again.hashes(), refused: peers.refused, sealed }).toEqual({ batches: [first], refused: 0, sealed: true });
  } finally { await again.down(); }
}, 20000);
