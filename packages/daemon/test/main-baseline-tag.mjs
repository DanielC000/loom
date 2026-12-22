import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card d25d5b9a — the advisory main-baseline tag on a failing periodic/owed merge gate.
//   (C) the PURE classifier (orchestration/main-baseline.ts), each verdict next to its negative control:
//       pre-existing-on-main needs ANOTHER branch's red naming ALL the failing files at an ancestor of the main base;
//       introduced-by-branch needs a FULL pass covering them at main's EXACT sha; a pass at an older ancestor, a reduced
//       pass, a retried file, an unidentified failing set, a same-branch red, a branchless (batch) red, the gate's own
//       op, an unrelated lineage and an older red shadowed by a newer covering pass are all `unknown`.
//   (S) SessionService.mainBaselineFor over REAL git (ancestry) + a REAL run-summary NDJSON (failedNames) + a stub Db
//       (ring + settled op rows): the ring/row/NDJSON join is what the tag actually reads.
//   (L) the note line carries the verdict and the evidence.
// NOT COVERED: the full confirmWorkerMerge rejection path end to end (the gate-failed branch only calls mainBaselineFor and
// appends its line); batch (`merge_batch`) reds, which are untagged.
// Run: 1) build daemon (pnpm build), 2) node test/main-baseline-tag.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";

process.env.LOOM_HOME = path.join(os.tmpdir(), `lmb-${process.pid}`);
fs.mkdirSync(path.join(process.env.LOOM_HOME, "gate-timing"), { recursive: true });

const { classifyAgainstMain, mainBaselineLine } = await import("../dist/orchestration/main-baseline.js");
const { SessionService } = await import("../dist/sessions/service.js");

let failures = 0;
const check = (name, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); if (!ok) failures++; };

// ---------- (C) pure classifier ----------
const ORDER = ["A", "B", "C", "D"]; // linear history: A < B < C < D
const isAncestor = async (a, d) => {
  if (!ORDER.includes(a) || !ORDER.includes(d)) throw new Error("unknown sha");
  return ORDER.indexOf(a) <= ORDER.indexOf(d);
};
const base = { thisOpId: "op-now", thisBranch: "loom/mine", mainBase: "D", isAncestor };
const red = (over = {}) => ({ result: "fail", opId: "op-red", branch: "loom/other", toSha: "B", failedNames: ["x.mjs"], ...over });
const pass = (over = {}) => ({ result: "pass", opId: "op-pass", toSha: "D", fullCoverage: true, retriedFiles: [], ...over });
const V = async (o) => (await classifyAgainstMain({ ...base, ...o })).verdict;

check("(C) other branch's red naming the file at an ancestor ⇒ pre-existing-on-main", await V({ failing: ["x.mjs"], candidates: [red()] }) === "pre-existing-on-main");
{
  const r = await classifyAgainstMain({ ...base, failing: ["x.mjs"], candidates: [red()] });
  check("(C) its evidence says it was a DIFFERENT branch's gate op at a main sha, not main alone", /same file\(s\) failed on loom\/other's gate op op-red at main B/.test(r.evidence) && /different branch's red/.test(r.evidence) && r.evidenceBranch === "loom/other" && r.evidenceOpId === "op-red");
}
check("(C) negative: the red misses one of TWO failing files ⇒ unknown", await V({ failing: ["x.mjs", "y.mjs"], candidates: [red()] }) === "unknown");
check("(C) negative: the red is this SAME branch ⇒ unknown", await V({ failing: ["x.mjs"], candidates: [red({ branch: "loom/mine" })] }) === "unknown");
check("(C) negative: the red records no branch (a batch red) ⇒ unknown", await V({ failing: ["x.mjs"], candidates: [red({ branch: null })] }) === "unknown");
check("(C) negative: the red is this gate's own op ⇒ unknown", await V({ failing: ["x.mjs"], candidates: [red({ opId: "op-now" })] }) === "unknown");
check("(C) negative: the red's main sha is NOT an ancestor of the main base ⇒ unknown", await V({ failing: ["x.mjs"], mainBase: "A", candidates: [red({ toSha: "C" })] }) === "unknown");
check("(C) negative: the red's failedNames were never recorded ⇒ unknown", await V({ failing: ["x.mjs"], candidates: [red({ failedNames: undefined })] }) === "unknown");
check("(C) negative: the failing set is unidentified/empty ⇒ unknown (even with a matching red)", await V({ failing: undefined, candidates: [red()] }) === "unknown" && await V({ failing: [], candidates: [red()] }) === "unknown");
check("(C) negative: no main base readable ⇒ unknown", await V({ failing: ["x.mjs"], mainBase: null, candidates: [red()] }) === "unknown");

check("(C) a FULL pass at main's exact sha ⇒ introduced-by-branch", await V({ failing: ["x.mjs"], candidates: [pass()] }) === "introduced-by-branch");
check("(C) negative: the full pass is at an OLDER sha (main moved since) ⇒ unknown, never introduced-by-branch", await V({ failing: ["x.mjs"], candidates: [pass({ toSha: "C" })] }) === "unknown");
check("(C) negative: the pass was reduced/targeted (no full coverage) ⇒ unknown", await V({ failing: ["x.mjs"], candidates: [pass({ fullCoverage: false })] }) === "unknown");
check("(C) negative: the failing file was a RETRIED file of that pass (flaky-under-load) ⇒ unknown", await V({ failing: ["x.mjs"], candidates: [pass({ retriedFiles: ["x.mjs"] })] }) === "unknown");
check("(C) a retried file of the pass does not block a DIFFERENT failing file", await V({ failing: ["x.mjs"], candidates: [pass({ retriedFiles: ["z.mjs"] })] }) === "introduced-by-branch");
check("(C) newest wins: an older red shadowed by a newer full pass covering the file ⇒ NOT pre-existing", await V({ failing: ["x.mjs"], candidates: [red({ toSha: "A" }), pass({ toSha: "C" })] }) === "unknown");
check("(C) newest wins: a newer red beats an older covering pass", await V({ failing: ["x.mjs"], candidates: [pass({ toSha: "A" }), red({ toSha: "C" })] }) === "pre-existing-on-main");
check("(C) no candidates at all ⇒ unknown (the honest default)", await V({ failing: ["x.mjs"], candidates: [] }) === "unknown");

// ---------- (L) note line ----------
check("(L) the note line names the verdict and the evidence, and says it is advisory", (() => {
  const l = mainBaselineLine({ verdict: "pre-existing-on-main", evidence: "pre-existing-on-main (same file(s) failed on loom/other's gate op op-red at main B)" });
  const u = mainBaselineLine({ verdict: "unknown", evidence: "nothing recorded" });
  return l.startsWith("\n[loom:main-baseline] pre-existing-on-main") && /Advisory only/.test(l) && u.startsWith("\n[loom:main-baseline] unknown — nothing recorded");
})());

// ---------- (S) the service join over real git + a real NDJSON ----------
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "lmbr-"));
const git = (c) => execSync(`git -c user.email=t@t -c user.name=t ${c}`, { cwd: repo, stdio: "pipe" }).toString().trim();
git("init -q -b main");
const shas = [];
for (const n of ["one", "two", "three"]) { fs.writeFileSync(path.join(repo, `${n}.txt`), n); git("add -A"); git(`commit -q -m ${n}`); shas.push(git("rev-parse HEAD")); }
const [S1, S2, S3] = shas;
const unrelated = (git("checkout -q --orphan other"), fs.writeFileSync(path.join(repo, "u.txt"), "u"), git("add -A"), git("commit -q -m u"), git("rev-parse HEAD"));
git("checkout -q main");

const nd = path.join(process.env.LOOM_HOME, "gate-timing", "daemon-per-file-timing.ndjson");
const sum = (opId, failedNames, testCount = 600) => JSON.stringify({ kind: "run-summary", runUid: `r-${opId}`, opId, poolSize: 3, testCount, failedNames });
fs.writeFileSync(nd, [sum("op-now", ["x.mjs"]), sum("op-red", ["x.mjs", "q.mjs"]), sum("op-red-other", ["w.mjs"]), sum("op-unlisted", undefined)].join("\n") + "\n");

const row = (opId, p) => ({ opId, kind: "merge", verdict: "pass", verdictPayload: p });
const fullPass = { steps: [{ step: "build", durationMs: 1, status: 0 }], emitCompareReduced: false, retriedFile: null };
const mk = (ring, rows) => ({
  gitOpMs: 15000,
  db: { getMergeGateState: () => ({ recent: ring }), listPendingGateOpsByOpIds: (ids) => rows.filter((r) => ids.includes(r.opId)) },
});
const run = (ring, rows) => SessionService.prototype.mainBaselineFor.call(mk(ring, rows), "p", "primary", repo, "op-now", "loom/mine");
const nowFail = { at: "t", result: "fail", opId: "op-now", fromSha: null, toSha: S3, branch: "loom/mine" };

{
  const b = await run([{ at: "t", result: "fail", opId: "op-red", fromSha: null, toSha: S1, branch: "loom/other" }, nowFail], []);
  check("(S1) another branch's recorded red naming x.mjs (failedNames joined from the NDJSON) at an ancestor ⇒ pre-existing-on-main", b.verdict === "pre-existing-on-main" && b.evidenceOpId === "op-red" && b.evidenceBranch === "loom/other");
}
{
  const b = await run([{ at: "t", result: "pass", opId: "op-p", fromSha: null, toSha: S3 }, nowFail], [row("op-p", fullPass)]);
  check("(S2) a recorded FULL pass at main's exact sha ⇒ introduced-by-branch", b.verdict === "introduced-by-branch" && b.evidenceOpId === "op-p");
}
{
  const b = await run([{ at: "t", result: "pass", opId: "op-p", fromSha: null, toSha: S2 }, nowFail], [row("op-p", fullPass)]);
  check("(S3) negative: that pass is one landing older than main ⇒ unknown", b.verdict === "unknown");
}
{
  const reduced = await run([{ at: "t", result: "pass", opId: "op-p", fromSha: null, toSha: S3 }, nowFail], [row("op-p", { ...fullPass, emitCompareReduced: true })]);
  const retried = await run([{ at: "t", result: "pass", opId: "op-p", fromSha: null, toSha: S3 }, nowFail], [row("op-p", { ...fullPass, retriedFile: "x.mjs,y.mjs" })]);
  const noRow = await run([{ at: "t", result: "pass", opId: "op-p", fromSha: null, toSha: S3 }, nowFail], []);
  const skipped = await run([{ at: "t", result: "pass", opId: "op-p", fromSha: null, toSha: S3 }, nowFail], [row("op-p", { ...fullPass, skipReason: "gate-interval" })]);
  check("(S4) negatives: a reduced pass, a pass whose retried file IS x.mjs, a pass with no settled row, a skipped row ⇒ all unknown", [reduced, retried, noRow, skipped].every((b) => b.verdict === "unknown"));
}
{
  const other = await run([{ at: "t", result: "fail", opId: "op-red-other", fromSha: null, toSha: S1, branch: "loom/other" }, nowFail], []);
  const same = await run([{ at: "t", result: "fail", opId: "op-red", fromSha: null, toSha: S1, branch: "loom/mine" }, nowFail], []);
  const nonAncestor = await run([{ at: "t", result: "fail", opId: "op-red", fromSha: null, toSha: unrelated, branch: "loom/other" }, nowFail], []);
  const noNames = await run([{ at: "t", result: "fail", opId: "op-unlisted", fromSha: null, toSha: S1, branch: "loom/other" }, nowFail], []);
  check("(S5) negatives: a red naming a DIFFERENT file, this branch's own red, a red on an unrelated lineage, a red with no recorded failedNames ⇒ all unknown", [other, same, nonAncestor, noNames].every((b) => b.verdict === "unknown"));
}
{
  fs.writeFileSync(nd, sum("op-red", ["x.mjs"]) + "\n"); // this gate's own op has no run-summary ⇒ failing files unidentified
  const b = await run([{ at: "t", result: "fail", opId: "op-red", fromSha: null, toSha: S1, branch: "loom/other" }, nowFail], []);
  check("(S6) the gate's own failing files unidentified (no run-summary row) ⇒ unknown even beside a matching red", b.verdict === "unknown");
}
{
  const b = await SessionService.prototype.mainBaselineFor.call({ gitOpMs: 15000, db: { getMergeGateState: () => { throw new Error("db down"); } } }, "p", "primary", repo, "op-now", "b");
  check("(S7) a read failure is `unknown` with a reason, never a throw", b.verdict === "unknown" && /could not be read/.test(b.evidence));
}

fs.rmSync(repo, { recursive: true, force: true });
fs.rmSync(process.env.LOOM_HOME, { recursive: true, force: true });
if (failures) { console.error(`\n❌ ${failures} FAILED`); process.exit(1); }
console.log("\n✅ ALL PASS — the main-baseline tag decides only from recorded verdicts and defaults to unknown.");
