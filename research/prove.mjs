#!/usr/bin/env node
// Proves one finding: the same tests on TIP's code without the change, and with it.
//
//   node research/prove.mjs                 the list
//   node research/prove.mjs issue-291       one finding
//
// It works in a temporary copy, installs TIP's own packages there and changes nothing in this checkout.
// Exit code 0 means: the tests failed without the change and passed with it, exactly as many as written in findings.json.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const findings = JSON.parse(readFileSync(join(here, "findings.json"), "utf8"));
const f = findings.find((x) => x.id === process.argv[2]);
if (!f) {
  for (const x of findings) console.log(x.id.padEnd(26), x.title);
  process.exit(process.argv[2] ? 2 : 0);
}

const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 1 << 26 }).trim();
const tmp = mkdtempSync(join(tmpdir(), "prove-")), tree = join(tmp, "tip");
const lines = (s) => s.split("\n").filter(Boolean);

function run() {
  const out = join(tmp, "result.json");
  rmSync(out, { force: true });
  spawnSync("node", ["--experimental-vm-modules", "../node_modules/.bin/jest", "--runInBand", "--forceExit", "--json", "--outputFile", out,
    "--runTestsByPath", ...f.tests.map((t) => t.replace(/^node\//, ""))], { cwd: join(tree, "node"), stdio: ["ignore", "ignore", "ignore"] });
  const r = JSON.parse(readFileSync(out, "utf8"));
  const res = { passed: 0, failed: [], skipped: 0, broken: [] };
  for (const s of r.testResults) {
    if (!s.assertionResults.length) res.broken.push(basename(s.name));
    for (const t of s.assertionResults) {
      if (t.status === "passed") res.passed++;
      else if (t.status === "failed") res.failed.push(t.fullName);
      else res.skipped++;
    }
  }
  return res;
}

let code = 1;
try {
  git(here, "worktree", "add", "--quiet", "--detach", tree, f.after);
  if (process.env.TIP_NODE_MODULES) symlinkSync(process.env.TIP_NODE_MODULES, join(tree, "node_modules"));
  else execFileSync("npm", ["install", "--no-audit", "--no-fund", "--silent"], { cwd: tree, stdio: ["ignore", "ignore", "inherit"] });

  const withChange = run();

  // Take the change away: every file of it goes back to the state before. The tests stay.
  const change = f.change ?? lines(git(tree, "diff", "--no-renames", "--name-only", f.before, f.after))
    .filter((p) => !/(^|\/)tests\//.test(p) && !/^(docs|\.github)\//.test(p));
  for (const p of change) {
    if (lines(git(tree, "ls-tree", "--name-only", f.before, "--", p)).length) git(tree, "checkout", "--quiet", f.before, "--", p);
    else if (existsSync(join(tree, p))) rmSync(join(tree, p));
  }
  const without = run();

  const show = (r) => [`${r.failed.length} failed`, `${r.passed} passed`, ...(r.broken.length ? [`could not start: ${r.broken.join(", ")}`] : [])].join(", ");
  const same = (r, e) => r.failed.length === e.failed && r.passed === e.passed && !r.broken.length;
  const ok = same(without, f.expected.without) && same(withChange, f.expected.with);
  code = ok ? 0 : 1;
  console.log([
    `## ${ok ? "Proven" : "NOT as written in findings.json"}: ${f.title}`, "",
    `| | Commit | Tests |`, `|---|---|---|`,
    `| Without the change | \`${f.before.slice(0, 8)}\` | ${show(without)} |`,
    `| With the change | \`${f.after.slice(0, 8)}\` | ${show(withChange)} |`, "",
    `Changed: ${change.map((p) => `\`${p}\``).join(", ")}`, "",
    `Tests: ${f.tests.map((p) => `\`${p}\``).join(", ")}`, "",
    `These fail without the change:`, "", ...without.failed.map((t) => `- ${t.replace(/[<>|]/g, " ")}`), "",
  ].join("\n"));
} finally {
  try { git(here, "worktree", "remove", "--force", tree); } catch { /* the folder is temporary */ }
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
