import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// P3 fast-follow (board card c78cbf5f, correcting a gap 9e77050f/06b5c47f left unguarded).
//
// THE BUG: mergeBranchLocked's first act was to clear any in-progress-merge residue, with a `reset --hard`
// and later a `reset --merge`, which destroys the owner's own resolution in progress (and, with `--hard`,
// unrelated unstaged work). Since card cb762c4b nothing is cleared: the landing refuses.
//
// This test proves, for BOTH residue signals:
//   (A) MERGE_HEAD-positive (a genuine real, non-squash conflict) — refused, the checkout byte for byte as
//       before (the unrelated unstaged edit included), and the branch lands once the owner ends the merge.
//   (B) bare-unmerged-without-MERGE_HEAD (a `--squash` conflict, which never sets MERGE_HEAD) — the same.
//
// Run: 1) build daemon (pnpm build), 2) node test/merge-mergehead-residue-preserves-unstaged.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mmrpu-"); // temp SHORT LOOM_HOME, set BEFORE the dist import below (mergeBranch writes a danger latch under it)
requireHermeticEnv();
const distUrl = pathToFileURL(path.join(__dirname, "..", "dist", "git", "worktrees.js")).href;
const { mergeBranch } = await import(distUrl);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=mhr@loom -c user.name=mhr";
const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
const gitAllowFail = (cwd, args) => { try { execSync(`git ${args}`, { cwd, stdio: "pipe" }); return 0; } catch (e) { return e.status ?? 1; } };
// Like `git()`, but returns "" instead of throwing on a non-zero exit — for probes (`rev-parse --verify
// MERGE_HEAD`) that are EXPECTED to fail-with-empty-output once the residue is cleared.
const gitMaybe = (cwd, args) => { try { return execSync(`git ${args}`, { cwd, stdio: "pipe" }).toString().trim(); } catch { return ""; } };

const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const tmpDirs = [];
/** HEAD, the index, the status, the open-merge marker and every file's bytes of a checkout. */
const checkoutState = (repo) => JSON.stringify([
  git(repo, "rev-parse HEAD"), git(repo, "ls-files -s"), git(repo, "status --porcelain --untracked-files=all"),
  gitMaybe(repo, "rev-parse -q --verify MERGE_HEAD"),
  fs.readdirSync(repo).filter((n) => n !== ".git").sort().map((n) => [n, fs.statSync(path.join(repo, n)).isFile() ? fs.readFileSync(path.join(repo, n), "base64") : "dir"]),
]);

function makeRepo(label) {
  const repo = path.join(os.tmpdir(), `loom-mhr-repo-${label}-${sfx}`);
  fs.mkdirSync(repo, { recursive: true });
  tmpDirs.push(repo);
  execSync(`git init -q && git config user.email mhr@loom && git config user.name mhr && git config protocol.file.allow always`, { cwd: repo });
  return repo;
}

function makeWorktree(repo, branch, fromRef, file, content) {
  const wt = path.join(os.tmpdir(), `loom-mhr-wt-${branch.replace(/\//g, "-")}-${sfx}`);
  tmpDirs.push(wt);
  execSync(`git worktree add -q -b ${branch} "${wt}" ${fromRef}`, { cwd: repo });
  fs.writeFileSync(path.join(wt, file), content);
  execSync(`git add -A && git ${GIT_ID} commit -q -m "${branch} work"`, { cwd: wt });
  return wt;
}

try {
  // ── (A) Genuine MERGE_HEAD-positive conflict, produced by a REAL (non-squash) merge directly in the
  //        canonical checkout — exactly the "human mid-conflict-resolution" state the card describes. ──
  {
    const repo = makeRepo("mergehead");
    fs.writeFileSync(path.join(repo, "conflict.txt"), "base\n");
    fs.writeFileSync(path.join(repo, "unrelated.txt"), "unrelated-base\n");
    execSync(`git add -A && git ${GIT_ID} commit -q -m base`, { cwd: repo });
    const baseRef = git(repo, "rev-parse HEAD");

    // A side branch that conflicts with a later main-branch edit to the same file.
    execSync(`git ${GIT_ID} checkout -qb side-conflict`, { cwd: repo });
    fs.writeFileSync(path.join(repo, "conflict.txt"), "side-change\n");
    execSync(`git add -A && git ${GIT_ID} commit -q -m side`, { cwd: repo });
    execSync(`git checkout -q -`, { cwd: repo }); // back to the default branch
    fs.writeFileSync(path.join(repo, "conflict.txt"), "main-change\n");
    execSync(`git add -A && git ${GIT_ID} commit -q -m main-conflicting`, { cwd: repo });

    // A real merge attempt, run directly (not through Loom), that genuinely conflicts and leaves MERGE_HEAD.
    const mergeExit = gitAllowFail(repo, `${GIT_ID} merge side-conflict --no-edit`);
    check("setup: the direct merge attempt conflicted", mergeExit !== 0);
    check("setup: MERGE_HEAD is set", gitMaybe(repo, "rev-parse -q --verify MERGE_HEAD") !== "");
    check("setup: unmerged entries exist", git(repo, "ls-files --unmerged") !== "");

    // An unrelated unstaged edit to a DIFFERENT tracked file, present in the checkout at the same time.
    // (conflict.txt itself also shows up in `diff --name-only` here — its unmerged working-tree content
    // differs from the "ours" stage — so check unrelated.txt is INCLUDED rather than the only entry.)
    fs.writeFileSync(path.join(repo, "unrelated.txt"), "MY-UNSAVED-WORK\n");
    check("setup: unrelated.txt is unstaged-dirty, not staged (conflict.txt itself legitimately shows in both lists too, being unmerged)", !git(repo, "diff --cached --name-only").split("\n").includes("unrelated.txt") && git(repo, "diff --name-only").split("\n").includes("unrelated.txt"));

    // A normal loom branch to merge — its own squash should still land after the residue-clear runs.
    makeWorktree(repo, "loom/branch-mh", baseRef, "file-mh.txt", `mh-content-${sfx}\n`);

    const before = checkoutState(repo);
    const res = await mergeBranch(repo, "loom/branch-mh", "Card MH title");
    check("(A) refused, and the reason names the open merge", res.ok === false && /main checkout has .*merge/i.test(res.reason ?? ""));
    check("(A) the owner's merge, the conflict and the unrelated edit are byte for byte as before", checkoutState(repo) === before);

    execSync(`git merge --abort`, { cwd: repo }); // the OWNER ends it
    const again = await mergeBranch(repo, "loom/branch-mh", "Card MH title");
    check("(A) once the owner ended it, the branch lands", again.ok === true && !!again.sha);
    const unrelated = fs.readFileSync(path.join(repo, "unrelated.txt"), "utf8");
    check("(A) the unrelated unstaged edit is still there after the landing", unrelated === "MY-UNSAVED-WORK\n");
  }

  // ── (B) bare-unmerged-without-MERGE_HEAD, produced by a `git merge --squash` conflict directly in the
  //        canonical checkout — `--squash` never sets MERGE_HEAD, so this is the OTHER signal the same
  //        residue-clear block probes (`ls-files --unmerged` true, `rev-parse --verify MERGE_HEAD` false). ──
  {
    const repo = makeRepo("bareunmerged");
    fs.writeFileSync(path.join(repo, "conflict.txt"), "base\n");
    fs.writeFileSync(path.join(repo, "unrelated.txt"), "unrelated-base\n");
    execSync(`git add -A && git ${GIT_ID} commit -q -m base`, { cwd: repo });
    const baseRef = git(repo, "rev-parse HEAD");

    execSync(`git ${GIT_ID} checkout -qb side-conflict-2`, { cwd: repo });
    fs.writeFileSync(path.join(repo, "conflict.txt"), "side-change\n");
    execSync(`git add -A && git ${GIT_ID} commit -q -m side`, { cwd: repo });
    execSync(`git checkout -q -`, { cwd: repo });
    fs.writeFileSync(path.join(repo, "conflict.txt"), "main-change\n");
    execSync(`git add -A && git ${GIT_ID} commit -q -m main-conflicting`, { cwd: repo });

    const squashExit = gitAllowFail(repo, `merge --squash side-conflict-2`);
    check("setup: the direct squash-merge attempt conflicted", squashExit !== 0);
    check("setup: MERGE_HEAD is NOT set (--squash never sets it)", gitMaybe(repo, "rev-parse -q --verify MERGE_HEAD") === "");
    check("setup: unmerged entries exist", git(repo, "ls-files --unmerged") !== "");

    fs.writeFileSync(path.join(repo, "unrelated.txt"), "MY-OTHER-UNSAVED-WORK\n");
    check("setup: unrelated.txt is unstaged-dirty, not staged (conflict.txt itself legitimately shows in both lists too, being unmerged)", !git(repo, "diff --cached --name-only").split("\n").includes("unrelated.txt") && git(repo, "diff --name-only").split("\n").includes("unrelated.txt"));

    makeWorktree(repo, "loom/branch-bu", baseRef, "file-bu.txt", `bu-content-${sfx}\n`);

    const before = checkoutState(repo);
    const res = await mergeBranch(repo, "loom/branch-bu", "Card BU title");
    check("(B) refused, and the reason names the unmerged files", res.ok === false && /unmerged files/.test(res.reason ?? ""));
    check("(B) the unmerged entries and the unrelated edit are byte for byte as before", checkoutState(repo) === before);

    execSync(`git reset -q --merge`, { cwd: repo }); // the OWNER clears it
    const again = await mergeBranch(repo, "loom/branch-bu", "Card BU title");
    check("(B) once the owner cleared it, the branch lands", again.ok === true && !!again.sha);
    const unrelated = fs.readFileSync(path.join(repo, "unrelated.txt"), "utf8");
    check("(B) the unrelated unstaged edit is still there after the landing", unrelated === "MY-OTHER-UNSAVED-WORK\n");
  }
} finally {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — an open merge or unmerged files refuse the landing and nothing is touched, and the branch lands once the owner has ended it."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
