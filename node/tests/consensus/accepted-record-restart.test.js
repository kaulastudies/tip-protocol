/**
 * @file tests/consensus/accepted-record-restart.test.js
 * @description A record this node accepted and cut into its own batch is kept
 * when the node stops before the batch is certified: it is batched again after
 * the restart. A record that is already settled or sealed is not sent twice.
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
const { initDAG } = require(path.join(SRC, "dag"));
const { createMempool } = require(path.join(SRC, "consensus", "mempool"));
const { createNarwhal } = require(path.join(SRC, "consensus", "narwhal"));
const { createBatch, createBatchAck, createCertificate } = require(path.join(SRC, "consensus", "certificate"));
const { nowMs } = require(path.join(SHARED, "time"));
const { deserializeBatch } = require(path.join(SRC, "consensus", "certificate-codec"));
const { loadTypes, decode } = require(path.join(SRC, "network", "proto"));
const { getActiveCommittee } = require(path.join(SRC, "consensus", "participants"));

const SELF = "tip://node/self";
const B = "tip://node/peerB";
const C = "tip://node/peerC";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let kp;
const dirs = [];

beforeAll(async () => {
  await initCrypto();
  await loadTypes();
  kp = Object.fromEntries([SELF, B, C].map((id) => [id, generateMLDSAKeypair()]));
});
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function record(i) {
  const body = { tx_type: "REGISTER_CONTENT", timestamp: 1767225600000 + i, prev: [], data: { ctid: `tip://content/restart-${i}`, content_hash: shake256(`restart-${i}`), seq: i } };
  body.tx_id = computeTxId(body);
  return body;
}

/** One node on a database file. boot() on the same file is a restart. */
function node() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tip-restart-"));
  dirs.push(dir);
  const file = path.join(dir, "tip.db");
  let first = true;
  return function boot() {
    const dag = initDAG({ dbPath: file });
    if (first) {
      first = false;
      for (const id of [SELF, B, C]) dag.saveNode({ node_id: id, name: id, public_key: kp[id].publicKey, status: "active", registered_at: 1767225600000 });
      dag.saveCommitteeRotation({
        rotation_number: 1, effective_round: 1,
        committee: [SELF, B, C].map((id) => ({ node_id: id, public_key: kp[id].publicKey })),
        prev_rotation: 0, signer_node_ids: [], signatures: [], payload_hash: "test-restart", committed_at: 1767225600000,
      });
    }
    const sent = [];
    const mempool = createMempool(dag, { nodeId: SELF });
    const narwhal = createNarwhal({
      dag, mempool,
      network: {
        TOPICS: { MEMPOOL: "tip/mempool", CERTIFICATES: "tip/certificates", CONSENSUS: "tip/consensus" },
        publish: (topic, buf) => { if (topic === "tip/mempool") sent.push(deserializeBatch(decode("Batch", buf))); },
        authorizedPeers: () => ({ [B]: { publicKey: kp[B].publicKey }, [C]: { publicKey: kp[C].publicKey } }),
      },
      config: { nodeId: SELF, nodeRegisteredId: SELF, nodePrivateKey: kp[SELF].privateKey, nodePublicKey: kp[SELF].publicKey },
      getNodeKey: (id) => dag.getNode(id)?.public_key || null,
      getNodeCount: () => 3,
      getCommittee: (round) => getActiveCommittee(dag, round != null ? round : narwhal.currentRound()),
      onCommit: () => {}, onCertSaved: () => {},
    });
    return {
      dag, mempool, narwhal,
      sentIn: (id) => sent.some((b) => b.txs.some((t) => t.tx_id === id)),
      /** Where a client's record is now: still queued, in a batch this process sent, rejected, or lost. */
      state(id) {
        if (mempool.has(id)) return "queued";
        if (sent.some((b) => b.txs.some((t) => t.tx_id === id))) return "batched";
        return dag.getTxRejection(id) ? "rejected" : "lost";
      },
      down() { narwhal.stop(); dag.close(); },
    };
  };
}

async function batchedRecord(boot, i) {
  const n = boot();
  const tx = record(i);
  expect(n.mempool.add(tx).added).toBe(true);
  n.narwhal.start();
  n.narwhal.exitSyncMode(999);
  for (let k = 0; k < 40 && !n.sentIn(tx.tx_id); k++) await sleep(50);
  expect(n.sentIn(tx.tx_id)).toBe(true);      // drained into the node's own batch
  expect(n.mempool.has(tx.tx_id)).toBe(false);
  return { n, tx };
}

describe("records of an uncertified own batch survive a restart", () => {
  test("control: a record still queued at the restart is restored", async () => {
    const boot = node();
    const a = boot();
    const tx = record(1);
    a.mempool.add(tx);
    a.down();
    const b = boot();
    expect(b.state(tx.tx_id)).toBe("queued");
    b.down();
  });

  test.each([["at the same round", 999], ["at a later round", 1400]])("a record in the node's own uncertified batch is batched again after a restart %s", async (_l, peerRound) => {
    const boot = node();
    const { n, tx } = await batchedRecord(boot, peerRound);
    n.down();                                   // no certificate was ever sealed
    const b = boot();
    b.narwhal.start();
    b.narwhal.exitSyncMode(peerRound);
    for (let k = 0; k < 40 && !b.sentIn(tx.tx_id); k++) await sleep(50);
    const s = b.state(tx.tx_id);
    b.down();
    expect(s).toBe("batched");
  }, 20000);

  test("a node that stops during a sync keeps the record of its uncertified batch", async () => {
    const boot = node();
    const { n, tx } = await batchedRecord(boot, 3);
    n.narwhal.enterSyncMode();
    n.down();
    const b = boot();
    b.narwhal.start();
    const s = b.state(tx.tx_id);
    b.down();
    expect(s).toBe("queued");
  }, 20000);

  test("the first-in order is kept, and a second restart loses nothing", async () => {
    const boot = node();
    const a = boot();
    const txs = [11, 12, 13].map(record);
    for (const t of txs) a.mempool.add(t);
    a.narwhal.start();
    a.narwhal.exitSyncMode(999);
    for (let k = 0; k < 40 && !a.sentIn(txs[2].tx_id); k++) await sleep(50);
    a.down();
    const b = boot();
    b.narwhal.start();
    const order = b.mempool.getAll().map((t) => t.tx_id);
    b.down();
    expect(order).toEqual(txs.map((t) => t.tx_id));
    const c = boot();
    c.narwhal.start();
    const again = c.mempool.getAll().map((t) => t.tx_id);
    c.down();
    expect(again.sort()).toEqual(txs.map((t) => t.tx_id).sort());
  }, 20000);

  test("a record that was committed, rejected or sealed is not put back", async () => {
    const boot = node();
    const a = boot();
    const [committed, rejected, sealed, open] = [21, 22, 23, 24].map(record);
    for (const t of [committed, rejected, sealed, open]) a.mempool.add(t);
    a.narwhal.start();
    a.narwhal.exitSyncMode(999);
    for (let k = 0; k < 40 && !a.sentIn(open.tx_id); k++) await sleep(50);
    const round = a.narwhal.currentRound();
    a.dag.addTx(committed);
    a.dag.saveTxRejection({ tx_id: rejected.tx_id, tx_type: rejected.tx_type, reason: "test", rejected_at_ms: nowMs(), dropper_node_id: SELF, tx_data: rejected });
    const batch = createBatch(round, SELF, [sealed], kp[SELF].privateKey);
    const acks = [SELF, B].map((id) => createBatchAck(batch.hash, id, nowMs(), kp[id].privateKey));
    a.dag.saveCertificate(createCertificate(round, SELF, batch, acks, [], kp[SELF].privateKey));
    expect([!!a.dag.getTx(committed.tx_id), !!a.dag.getTxRejection(rejected.tx_id)]).toEqual([true, true]);
    a.down();
    const b = boot();
    b.narwhal.start();
    const back = b.mempool.getAll().map((t) => t.tx_id);
    b.down();
    expect(back).toEqual([open.tx_id]);
  }, 20000);

  test("a stored value that cannot be read does not stop the node", () => {
    const boot = node();
    const a = boot();
    for (const bad of ["{not json", "null", JSON.stringify({ round: 5 })]) {
      a.dag.setConsensusMeta("narwhal_own_batch_txs", bad);
      expect(() => { a.narwhal.start(); a.narwhal.stop(); }).not.toThrow();
      expect(a.mempool.size()).toBe(0);
    }
    a.down();
  });
});
