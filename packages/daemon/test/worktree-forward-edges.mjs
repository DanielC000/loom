// Card 6e50f704 — the forward's edges: submodules (config must not hide them), the advice for a tracked file,
// findInTheWay's scan limits, and a conflicting merge-tree that also warns, read by its exit code.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fwe-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, tryGit, put, read, commit, ignore, head, hasMain, advanceMain, setup, reuse, register, service, confirm, seedSubmodule, mergeMainIntoWorktree } = f;
const { findInTheWay } = await import("../dist/git/forward-preflight.js");
const { verifyReviewedTipChain } = await import("../dist/git/worktrees.js");
const { landedTreeDivergesFromExpected } = await import("../dist/git/batch-merge.js");
const { canonicalGit } = await import("../dist/git/bounded.js");

const sessions = service();
const GATE = { gateCommand: "node -e 0" };
const posix = (p) => p.replace(/\\/g, "/");
const whyOf = (r) => r.staleBase?.notForwarded?.why ?? "";

// ── a submodule main adds, hidden by config, over an ignored file ──
for (const [label, hide] of [
  ["diff.ignoreSubmodules=all", (repo) => git(repo, "config diff.ignoreSubmodules all")],
  [".gitmodules ignore=all", (repo) => { commit(repo, ".gitmodules", '[submodule "newsub"]\n\tpath = newsub\n\turl = ./nowhere\n\tignore = all\n'); }],
]) {
  for (const path_ of ["reuse", "confirm"]) {
    const s = await setup();
    ignore(s, "newsub"); put(s.wt, "newsub", "MINE\n");
    hide(s.repo);
    git(s.repo, `update-index --add --cacheinfo 160000,${head(s.repo)},newsub`); git(s.repo, "commit -qm gitlink");
    if (path_ === "reuse") {
      const r = await reuse(s);
      check(`(${label}, reuse) the ignored file survives, and is named`, read(s.wt, "newsub") === "MINE\n" && /\(ignored-file\): `newsub`/.test(whyOf(r)));
    } else {
      const r = await confirm(sessions, register(s, GATE));
      check(`(${label}, confirm) what was overwritten is named, never silent`, /OVERWROTE ignored file\(s\): `newsub`/.test(r.warning ?? r.detailText ?? ""));
    }
  }
}

// ── changes INSIDE a submodule block only when the merge writes at its path ──
/** A worker whose worktree has the submodule checked out. */
async function withSub(opts) {
  const s = await setup({ seed: seedSubmodule, ...opts });
  git(s.wt, `clone -q "${posix(path.join(s.repo, "sub"))}" sub`);
  const sub = path.join(s.wt, "sub");
  git(sub, "config user.name fwd"); git(sub, "config user.email fwd@loom"); git(sub, "config core.autocrlf false");
  return { s, sub };
}
const DIRT = [
  ["modified content", (sub) => put(sub, "s.txt", "EDIT\n"), (sub) => read(sub, "s.txt") === "EDIT\n"],
  ["untracked content", (sub) => put(sub, "new.txt", "NEW\n"), (sub) => read(sub, "new.txt") === "NEW\n"],
];
const bumpSub = (s) => {
  const src = path.join(s.repo, "sub");
  commit(src, "s2.txt", "two\n");
  git(s.repo, `update-index --cacheinfo 160000,${head(src)},sub`); git(s.repo, "commit -qm bump");
};
for (const [label, dirty, kept] of DIRT) {
  for (const hidden of [false, true]) {
    const tag = hidden ? `${label}, hidden by config` : label;
    {
      const { s, sub } = await withSub();
      if (hidden) git(s.repo, "config diff.ignoreSubmodules all");
      dirty(sub); advanceMain(s);
      const r = await reuse(s);
      check(`(${tag}) a reuse still forwards, and the submodule content survives`, r.staleBase === undefined && hasMain(s) && kept(sub));
    }
    {
      const { s, sub } = await withSub();
      if (hidden) git(s.repo, "config diff.ignoreSubmodules all");
      dirty(sub); bumpSub(s);
      const before = head(s.wt);
      const r = await reuse(s);
      check(`(${tag}) main writes at the submodule: not forwarded, content survives`, head(s.wt) === before && kept(sub));
      check(`(${tag}) the refusal says the change is inside the submodule`, /inside a submodule.*`sub`/.test(whyOf(r)) && /Leave these paths exactly as they are/.test(r.staleBase?.notForwarded?.remedy ?? "") && !/git -C/.test(r.staleBase?.notForwarded?.remedy ?? ""));
    }
  }
  {
    // The confirm's union-merge is not stopped. (The confirm itself still is, by its older gate-stamp check:
    // the gate would run on content no commit holds.)
    const { s, sub } = await withSub();
    dirty(sub); advanceMain(s);
    const r = await mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch);
    check(`(${label}) the confirm's union-merge goes ahead, and the content survives`, r.ok === true && r.merged === true && hasMain(s) && kept(sub));
  }
}
{
  const { s, sub } = await withSub();
  commit(sub, "moved.txt", "m\n"); advanceMain(s);
  const r = await reuse(s);
  check("(moved submodule commit) still an uncommitted change", /uncommitted changes: `sub`/.test(whyOf(r)));
}

// ── advice for a tracked file main changed too ──
{
  const s = await setup();
  git(s.wt, "update-index --skip-worktree b.txt"); put(s.wt, "b.txt", "HIDDEN\n"); advanceMain(s);
  const r = await reuse(s);
  const remedy = r.staleBase?.notForwarded?.remedy ?? "";
  check("(skip-worktree edit) blocked, the edit survives", read(s.wt, "b.txt") === "HIDDEN\n" && /\(modified\): `b\.txt`/.test(whyOf(r)));
  check(`(skip-worktree edit) restore it with git, never move it: ${remedy}`, /git --literal-pathspecs restore -- /.test(remedy) && !/MOVE each one/.test(remedy));
}

// ── findInTheWay ──
const scan = (worktreePath, changes) => findInTheWay({ worktreePath, changes, status: [], ignored: [], hidden: { assumeUnchanged: [], skipWorktree: new Set() }, refuseModified: false, loomOwned: () => false });
const added = (p) => ({ path: p, oldMode: "000000", newMode: "100644" });
const removed = (p) => ({ path: p, oldMode: "100644", newMode: "000000" });
if (process.platform === "win32" || process.platform === "darwin") {
  const wt = mkdtempManaged("lm-fwes-"); put(wt, "Name.txt", "x\n");
  check("(case-only rename) the tracked file does not stand in its own way", (await scan(wt, [removed("Name.txt"), added("name.txt")])).length === 0);
  check("(case-only rename, control) without the removal it does", (await scan(wt, [added("name.txt")])).length === 1);
}
{
  // Absent paths are checked with synchronous lstats only, so without a yield nothing else runs until the scan ends.
  const wt = mkdtempManaged("lm-fwes-");
  let otherWorkRan = false;
  const running = scan(wt, Array.from({ length: 1_000 }, (_, i) => added(`absent${i}`)));
  setImmediate(() => { otherWorkRan = true; });
  await running;
  check("(long scan) lets other work run before it ends", otherWorkRan);
}
{
  const wt = mkdtempManaged("lm-fwes-");
  fs.mkdirSync(path.join(wt, "big"));
  const names = Array.from({ length: 10_001 }, (_, i) => `big/f${i}`);
  for (const n of names) fs.writeFileSync(path.join(wt, n), "");
  const changes = [added("big"), ...names.map(removed)];
  check("(scan cap) more than 10,000 entries reads as occupied, though the merge removes them all", (await scan(wt, changes)).some((b) => b.path === "big"));
  for (const n of names.slice(9_000)) fs.rmSync(path.join(wt, n));
  check("(scan cap, control) under it, the same folder is free", (await scan(wt, changes)).length === 0);
}
{
  const wt = mkdtempManaged("lm-fwes-");
  const dir = path.join(wt, "locked");
  fs.mkdirSync(dir);
  const win = process.platform === "win32";
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  if (win) execFileSync("icacls", [dir, "/deny", `${user}:(RD)`], { stdio: "ignore" });
  else fs.chmodSync(dir, 0o000);
  try {
    let unreadable = false;
    try { fs.readdirSync(dir); } catch { unreadable = true; }
    check("(unreadable folder) the fixture really is unreadable", unreadable);
    check("(unreadable folder) counts as occupied", (await scan(wt, [added("locked")])).length === 1);
  } finally {
    if (win) execFileSync("icacls", [dir, "/remove:d", user], { stdio: "ignore" });
    else fs.chmodSync(dir, 0o755);
  }
}

// ── a conflicting merge-tree that also warns is a conflict, not a failed read ──
{
  const s = await setup();
  commit(s.wt, "b.txt", "WORKER\n"); const reviewed = head(s.wt);
  advanceMain(s);
  tryGit(s.wt, "merge main"); put(s.wt, "b.txt", "RESOLVED\n"); git(s.wt, "add b.txt"); git(s.wt, "commit -qm resolved");
  put(s.repo, ".git/info/attributes", "!negative x\n");
  const r = await verifyReviewedTipChain(s.repo, reviewed, head(s.wt));
  check(`(reviewed tip) read as a conflict: ${r.reason}`, r.ok === false && /conflicted/.test(r.reason ?? ""));
  const landed = await landedTreeDivergesFromExpected(canonicalGit(s.repo, 15_000), s.repo, head(s.repo), reviewed, head(s.wt), 15_000);
  check(`(batch content check) read as a conflict: ${JSON.stringify(landed).slice(0, 100)}`, landed.conflict === true);
}

process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
