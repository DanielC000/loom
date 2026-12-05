import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card b5ac18fe — resolveBranchTip used to catch EVERY failure and return null, so a git timeout/non-zero/refusal looked
// identical to "ref missing", and the batch drop reason + reviewed-tip text blamed a missing branch for a git failure.
//
// REAL git for the repo; a delegating gitFactory that makes ONLY `for-each-ref` fail (non-zero exit shape, or a hang that the
// bounded timeout cuts off). Asserts (1) resolveBranchTipChecked's typed kinds, (2) resolveBranchTip still collapses to
// sha|null, (3) the batch drop reason names the git failure, (4) a really-missing ref keeps its EXACT old text.
//
// Run: pnpm build, then node test/resolve-branch-tip-git-failure.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
useOwnLoomHome("loom-rbt-gf-");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { resolveBranchTip, resolveBranchTipChecked } = await import(pathToFileURL(path.join(__dirname, "..", "dist", "git", "worktrees.js")).href);
const { assembleBatchBranches } = await import(pathToFileURL(path.join(__dirname, "..", "dist", "git", "batch-merge.js")).href);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const ID = ["-c", "user.email=t@loom", "-c", "user.name=t"];
const git = (cwd, args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rbtgf-"));
registerForCleanup(root);
const repo = path.join(root, "r");
fs.mkdirSync(repo);
git(repo, ["init", "-q"]);
fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
git(repo, ["add", "."]);
git(repo, [...ID, "commit", "-q", "-m", "init"]);
git(repo, ["branch", "loom/real"]);
const realTip = git(repo, ["rev-parse", "refs/heads/loom/real"]);

/** Delegates every call to real git, except `for-each-ref` which fails per `mode`. */
const factory = (mode) => (cwd) => ({
  raw: async (args) => {
    if (args[0] === "for-each-ref" && mode === "nonzero") throw new Error("fatal: simulated for-each-ref failure (exit 128)\nsecond line must not appear");
    if (args[0] === "for-each-ref" && mode === "hang") return new Promise(() => {});
    return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
  },
});

const batchWt = path.join(root, "b");
git(repo, ["worktree", "add", "-q", "-b", "loom/rbtgf-batch", batchWt, "HEAD"]);
const cand = (branch) => [{ workerSessionId: "w1", taskId: null, branch, cutBaseSha: null }];
// (1) typed result
const ok = await resolveBranchTipChecked(repo, "loom/real", { gitFactory: factory("ok") });
check("ok: resolves to the real tip", ok.ok === true && ok.sha === realTip);
const missing = await resolveBranchTipChecked(repo, "loom/nope", { gitFactory: factory("ok") });
check("missing: kind 'missing' (git succeeded, no match)", missing.ok === false && missing.kind === "missing");
const nz = await resolveBranchTipChecked(repo, "loom/real", { gitFactory: factory("nonzero") });
check("non-zero: kind 'git-failed' with the cause, first line only", nz.ok === false && nz.kind === "git-failed" && nz.detail.includes("simulated for-each-ref failure") && !nz.detail.includes("second line"));
const hung = await resolveBranchTipChecked(repo, "loom/real", { gitFactory: factory("hang"), timeoutMs: 300 });
check("timeout: kind 'git-failed' naming the timeout", hung.ok === false && hung.kind === "git-failed" && /for-each-ref.*exceeded 300ms/.test(hung.detail));
const longMsg = await resolveBranchTipChecked(repo, "loom/real", { gitFactory: () => ({ raw: async () => { throw new Error("x".repeat(5000)); } }) });
check("detail is bounded (<=300 chars)", longMsg.ok === false && longMsg.kind === "git-failed" && longMsg.detail.length <= 300);

// (1b) B1: a canonical-git REFUSAL keeps its human-escalation guidance UNCAPPED — through the typed result, the batch drop reason, and the reviewed-tip why.
const bounded = await import(pathToFileURL(path.join(__dirname, "..", "dist", "git", "bounded.js")).href);
const refusals = [
  ["generic", new bounded.CanonicalGitRefusal("merge driver configured in the shared .git " + "y".repeat(600)), ["refused, nothing changed"]],
  ["commondir", new bounded.CanonicalGitCommondirRefusal("planted commondir " + "y".repeat(600)), ["HUMAN escalation", "Platform Lead", "do not retry"]],
  ["bound-worktree", new bounded.CanonicalGitBoundWorktreeRefusal("bound repo is a worktree " + "y".repeat(600)), ["re-bind the project", "Platform Lead", "do not retry"]],
  ["unpinned", new bounded.CanonicalGitUnpinnedRefusal("no pin " + "y".repeat(600)), ["boot backfill", "Platform Lead"]],
  ["pin-mismatch", new bounded.CanonicalGitPinMismatchRefusal("mismatch " + "y".repeat(600), "C:/pinned/top", "C:/live/top"), ["do not re-pin", "Platform Lead", "C:/live/top", "C:/pinned/top"]],
];
for (const [kind, err, clauses] of refusals) {
  const f = (cwd) => ({ raw: async (args) => { if (args[0] === "for-each-ref") throw err; return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString(); } });
  const r = await resolveBranchTipChecked(repo, "loom/real", { gitFactory: f });
  check(`refusal/${kind}: typed git-failed + refusal flag`, r.ok === false && r.kind === "git-failed" && r.refusal === true);
  check(`refusal/${kind}: guidance survives (${clauses.join(" | ")}), detail NOT capped at 300`, r.ok === false && clauses.every((c) => r.detail.includes(c)) && r.detail.length > 300);
  const d = (await assembleBatchBranches(repo, batchWt, cand("loom/real"), { gitFactory: f })).dropped[0];
  check(`refusal/${kind}: batch drop reason carries the full guidance`, !!d && clauses.every((c) => d.reason.includes(c)));
}
check("non-refusal failure is flagged refusal:false", nz.ok === false && nz.refusal === false);

// (2) the sha|null wrapper is unchanged for every other caller
check("resolveBranchTip: sha on ok", (await resolveBranchTip(repo, "loom/real", { gitFactory: factory("ok") })) === realTip);
check("resolveBranchTip: null on missing", (await resolveBranchTip(repo, "loom/nope", { gitFactory: factory("ok") })) === null);
check("resolveBranchTip: null on git failure (still fail-closed)", (await resolveBranchTip(repo, "loom/real", { gitFactory: factory("nonzero") })) === null);

// (3)/(4) batch drop reason through assembleBatchBranches
const NO_SUCH = "failed to resolve branch tip: loom/nope does not resolve to an exact refs/heads/loom/nope";
const dMissing = (await assembleBatchBranches(repo, batchWt, cand("loom/nope"), { gitFactory: factory("ok") })).dropped[0];
check("really missing: drop reason keeps the EXACT old text", dMissing?.reason === NO_SUCH);
for (const mode of ["nonzero", "hang"]) {
  const d = (await assembleBatchBranches(repo, batchWt, cand("loom/real"), { gitFactory: factory(mode), timeoutMs: 300 })).dropped[0];
  check(`${mode}: candidate still dropped (fail-closed)`, d !== undefined);
  check(`${mode}: reason names a git failure, not a missing branch`, !!d && /git failed while reading refs\/heads\/loom\/real/.test(d.reason) && !d.reason.includes("does not resolve to an exact"));
}
const dNz = (await assembleBatchBranches(repo, batchWt, cand("loom/real"), { gitFactory: factory("nonzero") })).dropped[0];
check("non-zero: reason carries the git cause", !!dNz && dNz.reason.includes("simulated for-each-ref failure"));

process.exit(failures === 0 ? 0 : 1);
