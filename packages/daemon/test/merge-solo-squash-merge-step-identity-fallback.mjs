import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// The solo `git merge --squash` step (mergeBranchLocked, worktrees.ts) must carry the same fallback git
// identity the later squash commit does. Any NON-fast-forward squash (main moved after the branch was cut:
// a single merge base is enough) needs a committer identity for the merge machinery, and fails with
// "Committer identity unknown" on a host with none, before the commit step is ever reached. Only a
// fast-forward squash needs no identity, which is why merge-solo-squash-identity-fallback.mjs scenario A
// (a fast-forward) never caught it. A criss-cross history is NOT the trigger: `merge-tree --write-tree`
// succeeds without an identity there too; it is kept below only as a second, wider shape.
//
// Scenarios (the host has NO identity anywhere: empty GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM=1, no
// GIT_AUTHOR_*/GIT_COMMITTER_*/EMAIL env):
//   (1) single-base non-fast-forward: main moves after the branch is cut. This is the real, wide impact.
//   (2) criss-cross (two merge bases), kept alongside.
// mergeBranch must land in both, under the Loom fallback identity, with the branch's content, main's own
// file intact, and HEAD^ == main's pre-merge tip. No gateCommand is involved (the gate-free solo path).
//
// Platform note: on Linux CI git may auto-detect an email from the hostname and fail only on an EMPTY
// name, so the RED for this fix is proven on Windows. Not a gap to fix here.
//
// Run: 1) pnpm build, 2) node test/merge-solo-squash-merge-step-identity-fallback.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

// mergeBranch -> enterMergeDangerWindow writes a latch under LOOM_HOME; paths.ts reads it at module load.
useOwnLoomHome("loom-msmsif-");
requireHermeticEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { mergeBranch } = await import(pathToFileURL(path.join(__dirname, "..", "dist", "git", "worktrees.js")).href);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const root = path.join(os.tmpdir(), `loom-msmsif-${sfx}`);
fs.mkdirSync(root, { recursive: true });
const emptyCfg = path.join(root, "empty-gitconfig");
fs.writeFileSync(emptyCfg, "");

const saved = {};
for (const k of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) saved[k] = process.env[k];
process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.XDG_CONFIG_HOME = root;
process.env.GIT_CONFIG_GLOBAL = emptyCfg;
process.env.GIT_CONFIG_SYSTEM = emptyCfg;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) delete process.env[k];

const ID = ["-c", "user.name=setup", "-c", "user.email=setup@loom"]; // scoped: persists nothing
const git = (cwd, args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const gi = (cwd, args) => git(cwd, [...ID, ...args]);

function scenario(name, criss) {
  const dir = path.join(root, name);
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  gi(repo, ["add", "."]); gi(repo, ["commit", "-q", "-m", "init"]);
  const branch = `loom/msmsif-${name}`;
  git(repo, ["branch", branch]);
  const wt = path.join(dir, "wt");
  git(repo, ["worktree", "add", "-q", wt, branch]);
  // main moves after the branch is cut.
  fs.writeFileSync(path.join(repo, "x.txt"), "x\n");
  gi(repo, ["add", "."]); gi(repo, ["commit", "-q", "-m", "x1"]);
  if (criss) {
    const x1 = git(repo, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(wt, "y.txt"), "y\n");
    gi(wt, ["add", "."]); gi(wt, ["commit", "-q", "-m", "y1"]);
    const y1 = git(wt, ["rev-parse", "HEAD"]);
    gi(wt, ["merge", "-q", "--no-edit", x1]);
    gi(repo, ["merge", "-q", "--no-edit", y1]);
  }
  fs.writeFileSync(path.join(repo, "m.txt"), "m\n");
  gi(repo, ["add", "."]); gi(repo, ["commit", "-q", "-m", "main work"]);
  fs.writeFileSync(path.join(wt, "feature.txt"), "feature\n");
  gi(wt, ["add", "."]); gi(wt, ["commit", "-q", "-m", "branch work"]);
  return { repo, branch };
}

try {
  for (const [name, criss, bases] of [["single", false, 1], ["criss", true, 2]]) {
    const { repo, branch } = scenario(name, criss);
    check(`[${name}] precondition: ${bases} merge base(s), main not an ancestor of the branch (non-fast-forward)`,
      git(repo, ["merge-base", "--all", "main", branch]).split(/\s+/).length === bases
      && (() => { try { git(repo, ["merge-base", "--is-ancestor", "main", branch]); return false; } catch { return true; } })());
    check(`[${name}] precondition: no identity resolves in the canonical repo`, (() => { try { git(repo, ["var", "GIT_COMMITTER_IDENT"]); return false; } catch { return true; } })());
    const preTip = git(repo, ["rev-parse", "main"]);

    const res = await mergeBranch(repo, branch, "test(git): verify solo merge --squash step identity fallback");
    check(`[${name}] mergeBranch lands despite no git identity (reason: ${res.ok ? "n/a" : res.reason})`, res.ok === true);
    if (res.ok) {
      check(`[${name}] the landed commit carries the branch's content`, fs.existsSync(path.join(repo, "feature.txt")));
      check(`[${name}] main's own file survived`, fs.readFileSync(path.join(repo, "m.txt"), "utf8").replace(/\r/g, "") === "m\n");
      check(`[${name}] HEAD^ is main's pre-merge tip`, git(repo, ["rev-parse", "HEAD^"]) === preTip);
      check(`[${name}] the landed commit is under the Loom fallback identity`, git(repo, ["log", "-1", "--format=%an <%ae>|%cn <%ce>"]) === "Loom <loom@localhost>|Loom <loom@localhost>");
    }
  }
} finally {
  for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
