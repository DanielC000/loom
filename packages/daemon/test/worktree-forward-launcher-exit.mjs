// Card 6e50f704 — `merge-tree`'s exit code survives the Windows job launcher: a conflict that also warns on stderr
// reads as a conflict there too. Needs the real launcher exe, so it SKIPs where `build:native` never ran.
import "./_guard.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fwl-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const { isWinJobLauncherAvailable, resolveWin32GitBinary } = await import("../dist/git/bounded.js");
if (process.platform !== "win32" || !isWinJobLauncherAvailable() || !resolveWin32GitBinary()) {
  console.log("SKIP  worktree-forward-launcher-exit — needs win32, the built win-job-launcher.exe and an absolute git.exe");
  process.exit(0);
}
const f = await import("./_forward-fixture.mjs");
const { check, git, put, commit, head, hasMain, advanceMain, setup, mergeMainIntoWorktree } = f;
const { mergeTreeVerdict } = await import("../dist/git/worktrees.js");

const preview = (s) => mergeTreeVerdict(s.wt, ["merge-tree", "--write-tree", "--end-of-options", head(s.wt), head(s.repo)], 15_000, "preview", { repoPath: s.repo });
/** `negated pattern` in info/attributes: git warns on stderr and goes on. */
const warn = (s) => put(s.repo, ".git/info/attributes", "!negative x\n");

{
  const s = await setup(); advanceMain(s);
  const r = await preview(s);
  check("(exit 0) a clean preview", r.conflict === false && /^[0-9a-f]{40,64}$/.test(r.tree));
}
{
  const s = await setup();
  commit(s.wt, "b.txt", "WORKER\n"); advanceMain(s); warn(s);
  const before = head(s.wt);
  let r; let threw;
  try { r = await preview(s); } catch (e) { threw = e.message; }
  check(`(exit 1) read as a conflict${threw ? `: threw ${threw}` : ""}`, r?.conflict === true);
  const m = await mergeMainIntoWorktree(s.repo, s.wt);
  check(`(forward) reported as a conflict, worktree untouched: ${m.reason ?? ""}`, m.ok === false && m.conflict === true && head(s.wt) === before && git(s.wt, "status --porcelain") === "" && !hasMain(s));
}
{
  const s = await setup();
  let threw;
  try { await mergeTreeVerdict(s.wt, ["merge-tree", "--write-tree", "--end-of-options", head(s.wt), "0".repeat(40)], 15_000, "preview", { repoPath: s.repo }); }
  catch (e) { threw = e.message; }
  check(`(other exit) a failed preview names git's code: ${threw}`, /^git merge-tree exited \d+:/.test(threw ?? ""));
}

f.finish();
