import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 2677a3fd — `computeOwedLanding`'s throwaway `commit-tree` used a `-c user.name/user.email` pair, which
// LOSES to an ambient `GIT_COMMITTER_NAME`/`GIT_AUTHOR_NAME` (git reads those ahead of config, and a set-but-
// EMPTY value still counts as set), so a daemon started with `export GIT_COMMITTER_NAME=` died with
// "empty ident name (for <loom@localhost>) not allowed" on a HELD branch whose owed range holds a commit that
// is not empty on main. Three callers share it: mergeMainIntoWorktree's owedBase block (the confirm path),
// diffOwedLanding (the worker_merge owed diff, otherwise `undefined`) and verifyReviewedTipChain's owed walk.
// Each must now work under an ambient EMPTY identity.
//
// Run: 1) build daemon (pnpm build), 2) node test/owed-landing-empty-ambient-identity.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtempManaged } from "./_tmp-fixture.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { mergeMainIntoWorktree, diffOwedLanding, verifyReviewedTipChain } = await import(
  pathToFileURL(path.join(__dirname, "..", "dist", "git", "worktrees.js")).href
);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const git = (cwd, args) => execFileSync("git", args, { cwd }).toString().trim();
const SETUP_ID_ARGV = ["-c", "user.email=oleai@loom", "-c", "user.name=oleai"]; // scoped: persists nothing

// A base commit, a worktree with ONE owed commit (a new file, so NOT empty on main), and main advancing on a
// different file. Every setup commit uses the scoped ID above, before any ambient env is touched.
const repo = mkdtempManaged("loom-oleai-");
execFileSync("git", ["init", "-q"], { cwd: repo });
// The test later switches the system config off: a CRLF checkout made under it would then read as edited.
execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
execFileSync("git", ["add", "-A"], { cwd: repo });
execFileSync("git", [...SETUP_ID_ARGV, "commit", "-q", "-m", "base"], { cwd: repo });
const base = git(repo, ["rev-parse", "HEAD"]);
const wt = mkdtempManaged("loom-oleai-wt-");
const branch = "loom/oleai-owed";
execFileSync("git", ["worktree", "add", "-q", "-b", branch, wt, "HEAD"], { cwd: repo });
fs.writeFileSync(path.join(wt, "owed.txt"), "owed\n");
execFileSync("git", ["add", "-A"], { cwd: wt });
execFileSync("git", [...SETUP_ID_ARGV, "commit", "-q", "-m", "owed commit"], { cwd: wt });
const tip = git(wt, ["rev-parse", "HEAD"]);
fs.writeFileSync(path.join(repo, "main.txt"), "main advance\n");
execFileSync("git", ["add", "-A"], { cwd: repo });
execFileSync("git", [...SETUP_ID_ARGV, "commit", "-q", "-m", "main advance"], { cwd: repo });

// No host identity of any kind can resolve, and the two ambient NAME vars are set-but-EMPTY.
const isolatedHome = mkdtempManaged("loom-oleai-home-");
const emptyConfig = path.join(isolatedHome, "empty-gitconfig");
fs.writeFileSync(emptyConfig, "");
const KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"];
const saved = {};
for (const k of KEYS) saved[k] = process.env[k];
try {
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  process.env.XDG_CONFIG_HOME = isolatedHome;
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_SYSTEM = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  for (const k of ["GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL", "EMAIL"]) delete process.env[k];
  process.env.GIT_COMMITTER_NAME = "";
  process.env.GIT_AUTHOR_NAME = "";

  console.log("\n— diffOwedLanding (the worker_merge owed diff) under an ambient EMPTY identity —");
  const diff = await diffOwedLanding(repo, tip, base);
  check("[FIX TARGET] the owed diff is defined (not undefined)", diff !== undefined);
  check("the owed diff names the owed commit and its one file",
    !!diff && diff.failure === undefined && diff.commits.length === 1 && diff.commits[0].emptyOnMain === false && diff.filesChanged === 1);

  console.log("\n— mergeMainIntoWorktree (the confirm path's owedBase union) under an ambient EMPTY identity —");
  const res = await mergeMainIntoWorktree(repo, wt, {}, base, branch);
  check(`[FIX TARGET] the owedBase union lands (reason: ${res.ok ? "n/a" : res.reason})`, res.ok === true && res.merged === true);

  console.log("\n— verifyReviewedTipChain's owed walk under an ambient EMPTY identity —");
  const live = git(wt, ["rev-parse", "HEAD"]);
  const chain = await verifyReviewedTipChain(repo, tip, live, {}, [base]);
  check(`[FIX TARGET] the daemon-made union verifies back to the reviewed tip (reason: ${chain.ok ? "n/a" : chain.reason})`, chain.ok === true);
} finally {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — the owed-landing throwaway commit-tree no longer depends on config identity beating an empty ambient one."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
