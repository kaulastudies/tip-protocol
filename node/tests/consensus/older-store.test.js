/**
 * @file tests/consensus/older-store.test.js
 * @description First start of this release on a store that an older one wrote.
 *
 * A restart resumes from the last applied anchor, which this release keeps in
 * consensus_meta (det_prev_anchor before the activation, det_last_applied_wave
 * under the rule). A release before the rule kept neither. On the first start
 * after the update every stored certificate then counted as ordered, so a record
 * sealed after the last applied anchor was left out on that node alone.
 *
 * A node that crossed the activation on the older release holds no certificate
 * of the rule (it refuses them), but the state, the commit rows and the anchor
 * count of the last snapshot it took. The rule then starts at its first wave,
 * and the count has to start there too, or it stays too high for good.
 *
 * The older store is this release's own without those keys and certificates.
 */

"use strict";

jest.mock("../../../shared/crypto", () => require("../helpers/fast-crypto")(jest.requireActual("../../../shared/crypto")));

const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");
const SHARED = path.resolve(__dirname, "../../../shared");
const SRC = path.resolve(__dirname, "../../src");
const { initCrypto, computeTxId, signTransaction } = require(path.join(SHARED, "crypto"));
const { TX_TYPES } = require(path.join(SHARED, "constants"));
const { nowMs } = require(path.join(SHARED, "time"));
const { loadTypes } = require(path.join(SRC, "network", "proto"));
const { parentQuorumRefusal } = require(path.join(SRC, "consensus", "parent-quorum"));
const { createInProcessCluster, THIS_TREE } = require(path.join(__dirname, "..", "helpers", "cluster"));
const { fastKeypair } = require("../helpers/fast-crypto");

const ENV = "TIP_DETERMINISTIC_COMMIT_ACTIVATION_ROUND";
const N = 4, UPDATED = 3;
let saved;
beforeAll(async () => {
  for (const m of ["log", "info", "warn", "error", "debug"]) jest.spyOn(console, m).mockImplementation(() => { });
  await initCrypto(); await loadTypes(); saved = process.env[ENV];
});
afterAll(() => { jest.restoreAllMocks(); if (saved === undefined) delete process.env[ENV]; else process.env[ENV] = saved; });
beforeEach(() => jest.useFakeTimers({ doNotFake: ["setImmediate", "queueMicrotask", "nextTick"] }));
afterEach(() => { jest.useRealTimers(); delete process.env[ENV]; });

const KEYS = ["det_prev_anchor", "det_prev_anchor_round", "det_last_applied_wave", "det_last_applied_anchor", "det_last_anchor_ts"];

/**
 * One node of four is stopped at round `at` and started again on a store without the keys
 * (`older`), or on its own. Records arrive until `quietFrom`, one in round `single`, one at the end.
 * `inRound`: it stops inside the next round, with two members' certificates of it still on the way.
 */
async function firstStart({ activation, at, older = true, quietFrom = Infinity, single = 0, inRound = false }) {
  process.env[ENV] = String(activation);
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "older-store-"));
  const admitCert = (c, n) => parentQuorumRefusal(c, { getCertificate: (h) => n.dag.getCertificate(h), committeeAt: n.getCommittee });
  const cluster = createInProcessCluster({
    nodeCount: N, committee: "static", dbDir, startMs: Date.UTC(2026, 11, 25, 12, 0, 0), backfill: true, hexIds: true,
    keyFor: (i) => fastKeypair(`older-store|${i}`), admitCert,
  });
  let seq = 0;
  const submit = (i) => {
    const data = { node_id: cluster.all[i].nodeId, api_endpoint: `https://n${i}-${++seq}.example.com` };
    const body = { tx_type: TX_TYPES.NODE_ENDPOINT_UPDATED, timestamp: nowMs() + (seq % 1000), prev: cluster.nodes[i].dag.prevFor(TX_TYPES.NODE_ENDPOINT_UPDATED, data), data };
    body.tx_id = computeTxId(body);
    return cluster.nodes[i].submitTx(signTransaction(body, cluster.all[i].privateKey));
  };
  const round = () => cluster.nodes[0].narwhal.currentRound();
  const node = () => cluster.nodes[UPDATED];
  const run = async (until, sending) => { for (let t = 0; t < 4000 && round() < until; t++) { if (sending(round())) submit(t % N); await cluster.tickRound(); } };
  try {
    let sent = 0;
    const sending = (r) => r < quietFrom || (r === single && sent++ === 0);
    await run(at, sending);
    if (inRound) { for (const from of [1, 2]) cluster.setDelay(from, UPDATED, 9); await cluster.tickRound(); }
    const kept = KEYS.filter((k) => node().dag.getConsensusMeta(k) != null);
    if (older) {
      const db = new Database(node().dbPath);
      try {
        db.prepare("DELETE FROM consensus_meta WHERE key LIKE 'det_%'").run();
        db.prepare("DELETE FROM certificates WHERE round >= ?").run(activation);
      } finally { db.close(); }
    }
    for (const from of [1, 2]) cluster.setDelay(from, UPDATED, 0);
    cluster.restartNode(UPDATED, THIS_TREE);
    cluster.syncPull(UPDATED, 0, { fromRound: node().dag.getLatestRound() + 1, admitCert });
    await run(at + 40, (r) => r < Math.min(quietFrom, at + 30));
    const last = submit(0);   // nothing of node 0 is on the way any more
    for (let t = 0; t < 30; t++) await cluster.tickRound();
    const done = Math.min(...cluster.nodes.map((n) => n.bullshark.lastCommittedRound()));
    const rows = cluster.nodes.map((n) => n.dag.getCommitsInRoundRange(1, done, 1e5)
      .map((c) => `${c.round}|${c.consensus_index}|${c.anchor_cert_hash.slice(0, 12)}|${c.state_merkle_root.slice(0, 12)}`));
    return {
      kept, network: cluster.nodes[0].bullshark.lastCommittedRound(), updated: node().bullshark.lastCommittedRound(),
      last_on_network: !!cluster.nodes[0].dag.getTx(last), last_on_updated: !!node().dag.getTx(last), lifts: node().bullshark.stats().metrics.det_index_floor_lifts,
      rows: rows[0].length, differ: rows[UPDATED].filter((r) => !rows[0].includes(r)).concat(rows[0].filter((r) => !rows[UPDATED].includes(r))),
      others_differ: rows[0].filter((r, i) => r !== rows[1][i] || r !== rows[2][i]),
    };
  } finally { cluster.stop(); fs.rmSync(dbDir, { recursive: true, force: true }); }
}

const note = (r) => { if (process.env.OLDER_OUT) fs.appendFileSync(process.env.OLDER_OUT, JSON.stringify(r) + "\n"); return r; };
const same = { differ: [], others_differ: [], lifts: 0, last_on_network: true, last_on_updated: true };

describe("first start on a store of an older release", () => {
  test.each([[60], [61], [62], [63]])("before the activation, stopped at round %i with records on the way: the history of every other node", async (at) => {
    const r = note({ at, ...await firstStart({ activation: 901, at }) });
    expect(r).toMatchObject(same);
    expect(r.rows).toBeGreaterThan(20);
  }, 120000);

  test("before the activation, stopped on a quiet network: the same", async () => {
    expect(note({ at: 80, quiet: true, ...await firstStart({ activation: 901, at: 80, quietFrom: 60 }) })).toMatchObject(same);
  }, 120000);

  test.each([[78, false], [79, false], [79, true]])("before the activation, stopped at round 80 with one record on the way from round %i (inside a round: %s): the same", async (single, inRound) => {
    expect(note({ at: 80, single, inRound, ...await firstStart({ activation: 901, at: 80, quietFrom: 60, single, inRound }) })).toMatchObject(same);
  }, 120000);

  test.each([[80, Infinity], [80, 60], [240, 60]])("updated at round %i, past the activation (records until round %s): the same, at the network's index", async (at, quietFrom) => {
    const r = note({ at, past: true, quietFrom, ...await firstStart({ activation: 41, at, quietFrom }) });
    expect(r).toMatchObject(same);
    expect(r.updated).toBeGreaterThanOrEqual(r.network - 2);
  }, 240000);

  test("control: a restart on this release's own store", async () => {
    const r = await firstStart({ activation: 41, at: 80, older: false });
    expect(r.kept).toEqual(expect.arrayContaining(["det_last_applied_wave", "det_last_applied_anchor"]));
    expect(r).toMatchObject(same);
  }, 120000);
});
