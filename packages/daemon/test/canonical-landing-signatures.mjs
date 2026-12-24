import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision cb762c4b — a repository with merge.verifySignatures lands exactly what git's own merge of the
// branch tip would take: each case asks plain git first, then the solo and the batch landing.
//
// Real git with SSH signatures (ssh-keygen), no claude/daemon.
// Run: build the daemon, then node test/canonical-landing-signatures.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("cls-home-"); // temp SHORT LOOM_HOME, set BEFORE the dist imports below
const { g, put, read, lines, makeRepo, land, state, pool } = await import("./_canonical-landing-fixture.mjs");
const { runBatchedMerge } = await import("../dist/git/batch-merge.js");

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) { failures++; if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 700)}`); } };

// ---- keys: one the repository trusts, one it has never heard of
const keys = mkdtempManaged("cls-k-");
const keygen = (name) => { const file = path.join(keys, name); execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", file], { stdio: "pipe" }); return file; };
const trusted = keygen("trusted");
const stranger = keygen("stranger");
const allowed = path.join(keys, "allowed");
fs.writeFileSync(allowed, `t@example.invalid ${fs.readFileSync(`${trusted}.pub`, "utf8")}`);

const signing = (m) => { g(m, "config", "gpg.format", "ssh"); g(m, "config", "gpg.ssh.allowedSignersFile", allowed); };
/** Re-make `loom/x`'s tip, signed with `key`. */
const sign = (m, key) => { g(m, "checkout", "-q", "loom/x"); g(m, "-c", `user.signingkey=${key}`, "commit", "--amend", "--no-edit", "-qS"); g(m, "checkout", "-q", "main"); };
const work = (m) => { put(m, "local.env", "WORKER\n"); put(m, "a.txt", lines({ 2: "branch2" })); };
/** A signed tip whose message was changed afterwards: the signature no longer fits. */
const forge = (m) => {
  const raw = execFileSync("git", ["cat-file", "commit", "loom/x"], { cwd: m, encoding: "utf8" });
  const id = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: m, input: raw.replace("feat: x", "feat: y"), encoding: "utf8" }).trim();
  g(m, "update-ref", "refs/heads/loom/x", id);
};

/** The fixture's repo, with the branch tip signed with `key` (or not) and config set by `set`. */
function repoWith(key, set = []) {
  const repo = makeRepo({ branch: work, mainMoves: (m) => put(m, "a.txt", lines({ 9: "main9" })) });
  signing(repo.main);
  if (key) sign(repo.main, key);
  for (let i = 0; i < set.length; i += 2) g(repo.main, "config", set[i], set[i + 1]);
  return repo;
}
/** Would `git merge` itself take the tip? Tried in a throwaway clone of the settings, then undone. */
function gitTakes(repo) {
  try { g(repo.main, "merge", "-q", "--no-commit", "--no-ff", "loom/x"); return true; }
  catch { return false; }
  finally { g(repo.main, "reset", "-q", "--merge"); }
}

const ON = ["merge.verifySignatures", "true"];
const CASES = [
  { name: "a tip signed by a trusted key", key: trusted, set: ON, lands: true },
  { name: "an unsigned tip", set: ON, lands: false, says: "has no signature" },
  { name: "a tip signed by an unknown key", key: stranger, set: ON, lands: false, says: "not trusted" },
  { name: "a tip whose signature no longer fits", key: trusted, set: ON, after: forge, lands: false, says: "BAD signature" },
  { name: "a trusted key below gpg.minTrustLevel", key: trusted, set: [...ON, "gpg.minTrustLevel", "ultimate"], lands: false, says: "gpg.minTrustLevel is ultimate" },
  { name: "a trusted key at gpg.minTrustLevel", key: trusted, set: [...ON, "gpg.minTrustLevel", "marginal"], lands: true },
  { name: "an unknown key with gpg.minTrustLevel=undefined", key: stranger, set: [...ON, "gpg.minTrustLevel", "undefined"], lands: false, says: "not trusted" },
  { name: "mergeoptions switching the check off", set: [...ON, "branch.main.mergeoptions", "--no-verify-signatures"], lands: true },
  { name: "mergeoptions switching the check on", set: ["branch.main.mergeoptions", "--verify-signatures"], lands: false, says: "has no signature" },
  { name: "no verification asked for", set: [], lands: true },
];

const jobs = [];
for (const c of CASES) for (const mode of ["solo", "batch"]) jobs.push(async () => {
  const label = `${c.name} [${mode}]`;
  try {
    const repo = repoWith(c.key, c.set);
    c.after?.(repo.main);
    const takes = gitTakes(repo);
    check(`${label}: control, git's own merge ${c.lands ? "takes" : "refuses"} it`, takes === c.lands, { takes });
    const r = await land(mode, {}, repo);
    if (c.lands) check(`${label}: lands`, r.ok && state(r).commits === 1 && state(r).status === "" && read(r.main, "local.env") === "WORKER\n", { why: r.why, s: state(r) });
    else {
      // A batch says why on the candidate it dropped, a solo landing on the landing.
      const why = r.result.dropped?.[0]?.reason ?? r.why;
      check(`${label}: refused, saying why, nothing changed`, !r.ok && why.includes("merge.verifySignatures") && why.includes(c.says) && state(r).commits === 0 && state(r).status === "", { why, s: state(r) });
    }
  } catch (e) { check(`${label} (ran)`, false, e.stack); }
});

// Every tip of a batch is checked, not only the first or the assembled one.
jobs.push(async () => {
  const label = "a batch of a signed and an unsigned candidate";
  try {
    const repo = repoWith(trusted, ON);
    g(repo.main, "checkout", "-qb", "loom/y", `${repo.base}^`);
    put(repo.main, "y.txt", "y\n"); g(repo.main, "add", "y.txt"); g(repo.main, "commit", "-qm", "feat: y");
    g(repo.main, "checkout", "-q", "main");
    const wt = path.join(repo.dir, "wt");
    g(repo.main, "worktree", "add", "-q", "-b", "loom/batch", wt, repo.base);
    const candidate = (branch) => ({ workerSessionId: branch, taskId: null, branch, cutBaseSha: null });
    const r = await runBatchedMerge(repo.main, wt, repo.base, [candidate("loom/x"), candidate("loom/y")], async () => ({ passed: true }), { expectedBaseBranch: "main" });
    const dropped = (r.dropped ?? []).map((d) => `${d.branch}: ${d.reason}`).join(" | ");
    check(`${label}: the signed one lands, the unsigned one is dropped by name`,
      read(repo.main, "local.env") === "WORKER\n" && read(repo.main, "y.txt") === "<none>" && dropped.includes("loom/y") && dropped.includes("has no signature"), { r, dropped });
  } catch (e) { check(`${label} (ran)`, false, e.stack); }
});

await pool(jobs);
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
