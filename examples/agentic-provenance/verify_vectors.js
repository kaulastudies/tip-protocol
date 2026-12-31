/**
 * Check the golden vectors with TIP's own primitives (shared/crypto.js and
 * shared/merkle.js), independently of the Python code that wrote them.
 *
 *   npm install                       # at the repository root, once
 *   node examples/agentic-provenance/verify_vectors.js
 *
 * Exit code 0 when every check passes.
 *
 * License: TIPCL-1.0 (see LICENSE.txt at the repository root).
 */

"use strict";

const fs = require("fs");
const path = require("path");

const repoRoot = path.resolve(__dirname, "..", "..");
const tip = require(path.join(repoRoot, "shared", "crypto"));
const merkle = require(path.join(repoRoot, "shared", "merkle"));

async function main() {
  await tip.initCrypto();
  const file = process.argv[2] || path.join(__dirname, "vectors", "agent-records-v1.json");
  const v = JSON.parse(fs.readFileSync(file, "utf8"));
  const checks = [];

  for (const c of v.canonical_cases) {
    checks.push([`canonical form: ${c.name}`, tip.canonicalJson(c.value) === c.canonical]);
  }
  for (const r of v.records) {
    const canonical = tip.canonicalJson(r.record.body);
    const digest = tip.shake256(canonical);
    checks.push([`${r.name}: same canonical bytes`, canonical === r.canonical]);
    checks.push([`${r.name}: same digest and record id`, digest === r.digest && digest === r.record_id]);
    checks.push([`${r.name}: signature verifies`,
      tip.mldsaVerify(digest, r.record.sig, r.record.body[r.key_field])]);
  }
  // The agent's ID: SHAKE-256 of the bytes of its first key. A later record
  // keeps the ID, names the key it replaces and carries the new key's signature.
  const chain = v.agent_id.records.map((id) => v.records.find((r) => r.record_id === id).record);
  checks.push(["agent id: made from the first key",
    v.agent_id.agent === `tip-agent:${tip.shake256(Buffer.from(v.agent_id.first_key, "hex"))}` &&
    chain[0].body.agent_key === v.agent_id.first_key]);
  chain.forEach((r, i) => {
    checks.push([`agent id: the same in record ${i + 1}`, r.body.agent === v.agent_id.agent]);
    if (i === 0) return;
    checks.push([`agent id: record ${i + 1} names the key it replaces`, r.body.previous_key === chain[i - 1].body.agent_key]);
    checks.push([`agent id: record ${i + 1} is signed by the new key too`,
      tip.mldsaVerify(tip.shake256(tip.canonicalJson(r.body)), r.agent_key_sig, r.body.agent_key)]);
  });
  for (const m of v.merkle) {
    checks.push([`merkle: ${m.name}`, merkle.verifyProof(m.leaf, m.proof, m.root)]);
  }
  for (const n of v.negative) {
    let ok;
    try {
      ok = n.record.body.sig_alg === "ML-DSA-65" && n.record.body.hash_alg === "SHAKE-256" &&
        tip.mldsaVerify(tip.shake256(tip.canonicalJson(n.record.body)), n.record.sig, n.record.body[n.key_field]);
    } catch (e) {
      ok = false;
    }
    checks.push([`refused: ${n.name}`, ok === false]);
  }

  let failed = 0;
  for (const [label, ok] of checks) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
    if (!ok) failed += 1;
  }
  console.log(`${checks.length - failed} of ${checks.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
