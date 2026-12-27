import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision c395b4fb — a refusal may say "canonical repo untouched" only when that is so: every cleanup site
// spreads `cleanupResidueFlags(cleanup)`, and a cleanup that fails must set residuePossible.
//
// Two halves. Beside the owner's unstaged edits the cleanup works: (A)-(E) PROVE the checkout is as before
// (HEAD, index, status, staged diff, every file's bytes) and claim no residue. Then each cleanup site meets a
// cleanup that really fails, injected into the `reset` it runs: residuePossible, and (E) the honest text.
// Narrative: docs/decisions/c395b4fb-residue-flags-and-pre-squash-trust-refusal-sites.md ("Test design").
// Run: pnpm build, then node test/merge-cleanup-residue-flags.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, registerForCleanup } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-crf-");
requireHermeticEnv();

const { mergeBranch, createWorktree } = await import("../dist/git/worktrees.js");
const { canonicalGit } = await import("../dist/git/bounded.js");
const { nonInteractiveEnv } = await import("../dist/git/writer.js");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=crf@loom -c user.name=crf";
const now = new Date().toISOString();
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() { return { delivered: true }; }, getPid() { return undefined; } };
const openDbs = [];
const noReap = async () => ({ killedPids: [] });

function freshDir(tag) {
  const dir = path.join(os.tmpdir(), `loom-crf-${tag}-${Date.now()}-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  registerForCleanup(dir);
  return dir;
}
function makeRepo(tag) {
  const repo = freshDir(`repo-${tag}`);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "crf@loom"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "crf"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "init\n");
  fs.writeFileSync(path.join(repo, "unrelated.txt"), "unrelated-base\n");
  commitAll(repo, "init", GIT_ID);
  return repo;
}
function addWorktree(repo, branch, from) {
  const wt = freshDir(`wt-${branch.replace(/\//g, "-")}`);
  fs.rmdirSync(wt); // git worktree add wants to create it itself
  execFileSync("git", ["worktree", "add", "-q", "-b", branch, wt, from], { cwd: repo });
  return wt;
}
function makeUnstagedDirt(repo, file) {
  // Pre-existing unstaged tracked-file edit, NEVER staged/committed — the exact precondition that makes
  // `hadUnstagedDirtAtEntry` true (git/worktrees.ts's own `statusAtEntry` probe).
  fs.appendFileSync(path.join(repo, file), "a human's own in-progress edit\n");
}
function statusPorcelain(repo) {
  return execFileSync("git", ["status", "--porcelain"], { cwd: repo }).toString().trimEnd();
}
/** HEAD, index, status, staged diff and every file outside the git folder, byte for byte. */
function snapshot(repo) {
  const read = (...args) => execFileSync("git", args, { cwd: repo }).toString("base64");
  const files = fs.readdirSync(repo, { recursive: true }).map(String).filter((f) => f.split(path.sep)[0] !== ".git" && fs.statSync(path.join(repo, f)).isFile()).sort();
  return JSON.stringify([read("rev-parse", "HEAD"), read("ls-files", "-s", "-v"), read("status", "--porcelain"), read("diff", "--cached", "--binary"), files.map((f) => [f, fs.readFileSync(path.join(repo, f)).toString("base64")])]);
}
const stagedPaths = (repo) => execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repo }).toString().trim();
/**
 * A git that runs for real except where `fault(args, real)` answers (a value or a throw). `real` is the call
 * as made, so a fault can let it happen first.
 */
const faulty = (fault) => (repoPath, blockTimeoutMs) => ({
  raw: async (args) => {
    const real = () => canonicalGit(repoPath, blockTimeoutMs, nonInteractiveEnv()).raw(args);
    const answer = fault(args, real);
    return answer === undefined ? real() : answer;
  },
});
const TELLS_TO_CLEAR = /clear (it|that residue)( first)?\b/i;
/** The `reset` the cleanup runs to put the index back fails, ordinarily. */
const resetFails = (args) => { if (args[0] === "reset") throw new Error("simulated ordinary reset failure"); };
/** The entry check's and the post-squash probe's exact read; the list read between them asks with other arguments. */
const isStagedProbe = (argv) => argv.join(" ") === "diff --cached --name-only";
/** The staged probe after the squash (the second occurrence of those arguments) fails. */
const stagedProbeFails = () => {
  let seen = 0;
  return (args) => { if (isStagedProbe(args) && ++seen >= 2) throw new Error("simulated staged-diff probe failure"); };
};
const commitFails = (args) => { if (args[0] === "commit" && args[1] === "-F") throw new Error("simulated ordinary commit failure"); };
/** A branch that adds one file, over a main checkout with an unstaged edit of the owner's. */
function cleanSquash(tag, dirty = "README.md") {
  const repo = makeRepo(tag);
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const wt = addWorktree(repo, `loom/crf-${tag}`, base);
  fs.writeFileSync(path.join(wt, `feature-${tag}.txt`), `worker ${tag} work\n`);
  commitAll(wt, `feature ${tag}`, GIT_ID);
  makeUnstagedDirt(repo, dirty);
  return { repo, branch: `loom/crf-${tag}` };
}

try {
  // ── (A) probe-failure class, beside the owner's edit ─────────────────────────────────────────────
  {
    console.log("\n— (A) staged-probe-failure site, pre-existing dirt ⇒ cleaned beside it, checkout as before —");
    const repo = makeRepo("a");
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const wt = addWorktree(repo, "loom/crf-a", base);
    fs.writeFileSync(path.join(wt, "feature-a.txt"), "worker a work\n");
    commitAll(wt, "feature a", GIT_ID);
    makeUnstagedDirt(repo, "README.md");
    check("(A setup) the canonical repo genuinely has pre-existing unstaged dirt", statusPorcelain(repo) !== "");

    // Throws on the SECOND occurrence of the staged-diff probe's exact argv — the first (the pre-squash
    // entry check) must succeed cleanly so the merge is even attempted.
    let seen = 0;
    const factory = (repoPath, blockTimeoutMs) => ({
      raw: async (args) => {
        const argv = Array.isArray(args) ? args : [args];
        if (isStagedProbe(argv)) {
          seen++;
          if (seen >= 2) throw new Error("simulated staged-diff probe failure");
        }
        const real = canonicalGit(repoPath, blockTimeoutMs, nonInteractiveEnv());
        return real.raw(args);
      },
    });
    const before = snapshot(repo);
    const result = await mergeBranch(repo, "loom/crf-a", "Fix A", { gitFactory: factory });
    check("(A) refused, never merged", result.ok === false);
    check("(A) the checkout is PROVEN as before", snapshot(repo) === before);
    check("(A) so no residue is claimed", !result.residuePossible);
    check("(A) not quarantined/transient", !result.quarantined && !result.transient);
    check("(A) reason names the real probe failure", /failed to inspect canonical index staged diff after squash/.test(result.reason ?? ""));
    check("(A) reason says what the cleanup did", /moved aside, not deleted/.test(result.reason ?? ""));
    check("(A) the pre-existing unstaged README.md edit survives untouched", fs.readFileSync(path.join(repo, "README.md"), "utf8").includes("a human's own in-progress edit"));
  }

  // ── (B) conflict/rawError class, SKIP ────────────────────────────────────────────────────────────
  {
    console.log("\n— (B) a genuine squash conflict, pre-existing dirt ⇒ SKIP, residuePossible must be true —");
    const repo = makeRepo("b");
    fs.writeFileSync(path.join(repo, "conflict.txt"), "base\n");
    commitAll(repo, "conflict base", GIT_ID);
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const wt = addWorktree(repo, "loom/crf-b", base);
    fs.writeFileSync(path.join(wt, "conflict.txt"), "worker-change\n");
    commitAll(wt, "worker b conflicting change", GIT_ID);
    // Canonical advances the SAME file differently, so squashing the worker branch conflicts.
    fs.writeFileSync(path.join(repo, "conflict.txt"), "main-change\n");
    commitAll(repo, "main advances conflict.txt", GIT_ID);
    // Pre-existing dirt on an UNRELATED tracked file.
    makeUnstagedDirt(repo, "unrelated.txt");
    check("(B setup) the canonical repo genuinely has pre-existing unstaged dirt", statusPorcelain(repo) !== "");

    const before = snapshot(repo);
    const result = await mergeBranch(repo, "loom/crf-b", "Fix B");
    check("(B) refused as a genuine conflict", result.ok === false && result.conflict === true);
    check("(B) the checkout is PROVEN as before, and no residue is claimed", snapshot(repo) === before && !result.residuePossible);
    check("(B) not quarantined/transient", !result.quarantined && !result.transient);
    check("(B) the pre-existing unstaged unrelated.txt edit survives untouched", fs.readFileSync(path.join(repo, "unrelated.txt"), "utf8").includes("a human's own in-progress edit"));
  }

  // ── (C) subject/commit class, SKIP ───────────────────────────────────────────────────────────────
  {
    console.log("\n— (C) an HTML-entity title, pre-existing dirt ⇒ SKIP, residuePossible must be true —");
    const repo = makeRepo("c");
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const wt = addWorktree(repo, "loom/crf-c", base);
    fs.writeFileSync(path.join(wt, "feature-c.txt"), "worker c work\n");
    commitAll(wt, "feature c", GIT_ID);
    makeUnstagedDirt(repo, "README.md");
    check("(C setup) the canonical repo genuinely has pre-existing unstaged dirt", statusPorcelain(repo) !== "");

    const before = snapshot(repo);
    const result = await mergeBranch(repo, "loom/crf-c", "fix(test): &lt;thing&gt;");
    check("(C) refused, never merged", result.ok === false);
    check("(C) the checkout is PROVEN as before, and no residue is claimed", snapshot(repo) === before && !result.residuePossible);
    check("(C) not quarantined/transient", !result.quarantined && !result.transient);
    check("(C) reason names the HTML-entity cause", /contains an HTML entity/.test(result.reason ?? ""));
    check("(C) the pre-existing unstaged README.md edit survives untouched", fs.readFileSync(path.join(repo, "README.md"), "utf8").includes("a human's own in-progress edit"));
  }

  // ── (D) same conflict, no pre-existing dirt: the preview finds it, so nothing is ever written ───────
  {
    console.log("\n— (D) a genuine squash conflict, NO pre-existing dirt ⇒ refused before anything is written —");
    const repo = makeRepo("d");
    fs.writeFileSync(path.join(repo, "conflict.txt"), "base\n");
    commitAll(repo, "conflict base", GIT_ID);
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const wt = addWorktree(repo, "loom/crf-d", base);
    fs.writeFileSync(path.join(wt, "conflict.txt"), "worker-change\n");
    commitAll(wt, "worker d conflicting change", GIT_ID);
    fs.writeFileSync(path.join(repo, "conflict.txt"), "main-change\n");
    commitAll(repo, "main advances conflict.txt", GIT_ID);
    check("(D setup) the canonical repo is CLEAN (no pre-existing dirt)", statusPorcelain(repo) === "");

    const before = snapshot(repo);
    const result = await mergeBranch(repo, "loom/crf-d", "Fix D");
    check("(D) refused as a genuine conflict", result.ok === false && result.conflict === true);
    check("(D) the checkout is PROVEN as before, and no residue is claimed", snapshot(repo) === before && !result.residuePossible);
    check("(D) not quarantined/transient", !result.quarantined && !result.transient);
  }

  // ── each cleanup site again, with a cleanup that REALLY fails ──────────────────────────────────────
  // The squash is real; only the fault that sends the landing into the site, and the cleanup's reset, are not.
  const SITES = {
    "staged-probe-failure site": { fault: stagedProbeFails, says: /failed to inspect canonical index staged diff after squash/ },
    // A real squash that only fast-forwards cannot conflict any more: the unmerged answer is stood in for.
    "conflict site": { fault: () => { let squashed = false; return (args, real) => {
      if (args[0] === "merge") return real().then((out) => { squashed = true; return out; });
      // Once: the cleanup asks the same question again, to see whether the owner has opened something.
      if (squashed && args[0] === "ls-files" && args[1] === "--unmerged") { squashed = false; return "100644 0000000000000000000000000000000000000000 1\tx\n"; }
    }; }, says: /conflict cleanup/, conflict: true },
    "failed-squash site": { fault: () => (args, real) => (args[0] === "merge" ? real().then(() => { throw new Error("simulated squash failure"); }) : undefined), says: /git merge --squash failed/ },
  };
  for (const [name, site] of Object.entries(SITES)) {
    console.log(`\n— ${name}: the cleanup's reset fails —`);
    const { repo, branch } = cleanSquash(name.split(" ")[0]);
    const enter = site.fault();
    const result = await mergeBranch(repo, branch, "Fix F", { gitFactory: faulty((args, real) => resetFails(args) ?? enter(args, real)) });
    check(`(${name}) refused, never merged`, result.ok === false && (!site.conflict || result.conflict === true));
    check(`(${name}) (control) the landing's file really is left staged`, stagedPaths(repo) !== "");
    check(`(${name}) residuePossible is set`, result.residuePossible === true && !result.quarantined && !result.transient);
    check(`(${name}) reason names the site and the real reset failure`, site.says.test(result.reason ?? "") && /simulated ordinary reset failure/.test(result.reason ?? ""));
  }

  // ── (E) CONFIRMWORKERMERGE-LEVEL — commit-step failure + pre-existing dirt ⇒ residuePossible ────────
  // Code Review round 2, finding 1 (REPRODUCED end-to-end): `cleanupResidueFlags` setting
  // `residuePossible:true` inside mergeBranchLocked's return value is NOT enough — confirmWorkerMerge's
  // own generic fallthrough never read it, so the manager-facing detailText still said "canonical repo
  // untouched ... Re-task a rebase." Drives the REAL confirmWorkerMerge/SessionService plumbing (not
  // bare mergeBranch) to prove the fix landed at the layer the manager actually reads.
  for (const cleanupFails of [false, true]) {
    console.log(`\n— (E) confirmWorkerMerge: commit-step failure + pre-existing dirt, cleanup ${cleanupFails ? "FAILS" : "works"} —`);
    const sfx = `e${cleanupFails ? "f" : ""}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const repo = makeRepo(sfx);
    makeUnstagedDirt(repo, "unrelated.txt");
    check("(E setup) the canonical repo genuinely has pre-existing unstaged dirt", statusPorcelain(repo) !== "");

    const db = new Db(); openDbs.push(db);
    const mgrId = `crf-mgr-${sfx}`, projId = `crf-p-${sfx}`, taskId = `crf-t-${sfx}`, workerId = `crf-w-${sfx}`;
    db.insertProject({ id: projId, name: "CRF", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
    db.insertAgent({ id: `agent-crf-m-${sfx}`, projectId: projId, name: "t", startupPrompt: "", position: 0 });
    db.insertSession({ id: mgrId, projectId: projId, agentId: `agent-crf-m-${sfx}`, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    db.insertAgent({ id: `agent-crf-w-${sfx}`, projectId: projId, name: "t", startupPrompt: "", position: 0 });
    // A CLEAN, non-conflicting worker change — the squash must actually SUCCEED at staging, so the
    // commit step is reached at all.
    const wt = await createWorktree(repo, projId, taskId);
    fs.writeFileSync(path.join(wt.worktreePath, "feature-e.txt"), "worker e work\n");
    commitAll(wt.worktreePath, "feature e", GIT_ID);
    db.insertTask({ id: taskId, projectId: projId, title: "CRF-TASK", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    db.insertSession({ id: workerId, projectId: projId, agentId: `agent-crf-w-${sfx}`, engineSessionId: null, title: null, cwd: wt.worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId, worktreePath: wt.worktreePath, branch: wt.branch });

    const commitFailureFactory = faulty((args) => (cleanupFails ? resetFails(args) : undefined) ?? commitFails(args));
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { syncAttachBudgetMs: 60_000, reapWorktreeProcesses: noReap, soloMergeGitFactory: commitFailureFactory });
    const before = snapshot(repo);
    const confirm = await sessions.confirmWorkerMerge(mgrId, workerId);
    const text = confirm.detailText ?? "";
    check("(E) refused, never merged", confirm.merged === false);
    if (!cleanupFails) {
      check("(E) the checkout is PROVEN as before", snapshot(repo) === before);
      check("(E) so no residue is claimed, and \"untouched\" is true", !confirm.residuePossible && /canonical repo untouched/.test(text));
      continue;
    }
    check("(E) (control) the landing's file really is left staged", stagedPaths(repo) !== "");
    check("(E) THE FIX: residuePossible:true reaches the ConfirmMergeResult itself", confirm.residuePossible === true);
    check("(E) detailText never claims the canonical repo is untouched", !/canonical repo untouched/.test(text));
    check("(E) detailText never offers the rebase remedy", !/Re-task a rebase/.test(text));
    check("(E) detailText instead names the real inspect commands", /git diff --cached/.test(text) && /git status/.test(text));
    // The owner decides what becomes of it: nobody is told to clear their index. A rebase is still the eventual
    // remedy for a conflict, so the text says only that it will not change this residue.
    check("(E) (control) the pattern for \"clear it\" matches the old wording", TELLS_TO_CLEAR.test("Clear that residue first; a rebase of this branch alone will not clear it."));
    check("(E) detailText asks the owner and tells nobody to clear it",
      !TELLS_TO_CLEAR.test(text) && /tell the owner what is there; the owner decides what becomes of it/.test(text) && /a rebase of this branch alone will not change it\./.test(text));
  }
} finally {
  for (const db of openDbs) { try { db.close(); } catch { /* ignore */ } }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a cleanup that works leaves the checkout as before and claims nothing; one that fails sets residuePossible at every cleanup site."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
