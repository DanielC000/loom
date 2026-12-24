// Card 6e50f704 — a read that fails while main is being merged into a worker's worktree never counts as "nothing
// there": no abort, no silent "nothing left behind", no overwrite of a path lstat cannot answer for. Real git on
// temp repos; only the one failing read is injected.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-ffc-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, tryGit, put, read, commit, ignore, hook, head, advanceMain, setup, reuse, register, service, confirm, mergeMainIntoWorktree } = f;
const { canonicalGit } = await import("../dist/git/bounded.js");

/** The real git, except that a call `fails` picks rejects. `fired` says the injection was reached. */
const failingGit = (s, fails) => {
  const state = { fired: false };
  state.gitFactory = (p, ms) => {
    const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo);
    return { raw: (a) => (fails(a) ? ((state.fired = true), Promise.reject(new Error("injected read failure"))) : real.raw(a)) };
  };
  return state;
};
/** `lstat` of the one path ending in `rel` answers neither "there" nor "absent". */
const withUnreadableLstat = async (s, rel, run) => {
  const real = fs.lstatSync;
  const target = path.join(path.basename(s.wt), rel);
  let fired = false;
  fs.lstatSync = (p, ...rest) => {
    if (String(p).endsWith(target)) { fired = true; throw Object.assign(new Error("injected EPERM"), { code: "EPERM" }); }
    return real(p, ...rest);
  };
  try { return { result: await run(), fired }; } finally { fs.lstatSync = real; }
};

// Whether a hook staged extra files cannot be read: nothing is aborted.
{
  const s = await setup(); advanceMain(s);
  hook(s, "pre-merge-commit", "echo made > made-by-hook.txt\ngit add made-by-hook.txt\nexit 1");
  const inject = failingGit(s, (a) => a[0] === "diff" && a[1] === "--cached");
  const r = await mergeMainIntoWorktree(s.repo, s.wt, { gitFactory: inject.gitFactory }, undefined, s.branch);
  check("(staged unread) precondition: the read was attempted", inject.fired);
  check("(staged unread) not aborted: the staged file and the merge state are still there",
    read(s.wt, "made-by-hook.txt") === "made\n" && tryGit(s.wt, "rev-parse -q --verify MERGE_HEAD") === head(s.repo));
  check("(staged unread) the result says it was not aborted, and why", r.ok === false && /NOT aborted.*could not be read \(injected read failure\)/.test(r.reason ?? ""));
}

// The status after a half-failed checkout cannot be read: said, never "nothing left behind".
{
  const s = await setup();
  git(s.repo, "config filter.f.clean cat"); git(s.repo, "config filter.f.smudge cat"); git(s.repo, "config filter.f.required true");
  fs.appendFileSync(path.join(s.repo, ".git", "info", "attributes"), "z.bin filter=f\n");
  put(s.repo, "c.txt", "main-new\n"); put(s.repo, "z.bin", "zz\n"); git(s.repo, "add c.txt z.bin"); git(s.repo, "commit -qm two");
  git(s.repo, 'config filter.f.smudge "false"');
  let statuses = 0;
  const inject = failingGit(s, (a) => a[0] === "status" && ++statuses > 1);
  const r = await mergeMainIntoWorktree(s.repo, s.wt, { gitFactory: inject.gitFactory }, undefined, s.branch);
  check("(status unread) precondition: git left main's file behind", inject.fired && read(s.wt, "c.txt") === "main-new\n");
  check("(status unread) the result says the leftovers could not be read", r.ok === false && r.blocked?.cause === "left-unknown" && /could not be read/.test(r.reason ?? ""));
}

// A config that points git at another folder is refused by the checked path: nothing there is read as "clean".
{
  const s = await setup(); advanceMain(s);
  put(s.wt, "a.txt", "EDIT\n");
  const before = head(s.wt);
  git(s.repo, `config core.worktree "${path.dirname(s.wt).replace(/\\/g, "/")}"`);
  const r = await mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch);
  git(s.repo, "config --unset core.worktree");
  check("(redirect) refused as a trust refusal, with the refusal's own words", r.ok === false && r.canonicalTrustRefusal === true && /nothing was run/.test(r.reason ?? ""));
  check("(redirect) nothing merged, the edit untouched", head(s.wt) === before && read(s.wt, "a.txt") === "EDIT\n" && tryGit(s.wt, "rev-parse -q --verify MERGE_HEAD") === undefined);
}

// An untracked path lstat cannot answer for: the respawn's forward refuses, for the path and for a parent of it.
for (const [label, ignoredAs, local, tracked] of [["file", "local.env", "local.env", "local.env"], ["parent", "gen", "gen", "gen/x.js"]]) {
  const s = await setup();
  ignore(s, ignoredAs); put(s.wt, local, "SECRET\n"); commit(s.repo, tracked, "from-main\n");
  const before = head(s.wt);
  const { result: r, fired } = await withUnreadableLstat(s, local, () => reuse(s));
  check(`(lstat ${label}, reuse) precondition: the lstat failed`, fired);
  check(`(lstat ${label}, reuse) refused, the file untouched`, head(s.wt) === before && read(s.wt, local) === "SECRET\n");
  check(`(lstat ${label}, reuse) named as unreadable`, new RegExp(`\\(unreadable\\): \`${local}\``).test(r.staleBase?.notForwarded?.why ?? ""));
}
// And a confirm, which would overwrite an ignored FILE, does not overwrite one it cannot read.
{
  const s = await setup();
  ignore(s, "local.env"); put(s.wt, "local.env", "SECRET\n"); commit(s.repo, "local.env", "from-main\n");
  const main = head(s.repo);
  const sessions = service();
  const ids = register(s, { gateCommand: "node -e 0" });
  const { result: r, fired } = await withUnreadableLstat(s, "local.env", () => confirm(sessions, ids));
  check("(lstat, confirm) precondition: the lstat failed", fired);
  check("(lstat, confirm) refused: nothing landed, the file untouched", r.merged === false && head(s.repo) === main && read(s.wt, "local.env") === "SECRET\n");
  check("(lstat, confirm) named as unreadable", /\(unreadable\): `local\.env`/.test(r.reason ?? ""));
}

// A conflict is a conflict whatever git says on stderr: the preview's exit code decides.
{
  const s = await setup();
  commit(s.wt, "b.txt", "WORKER-b\n"); advanceMain(s);
  fs.appendFileSync(path.join(s.repo, ".git", "info", "attributes"), "*.txt !!bad\n");
  const before = head(s.wt);
  check("(noisy conflict) precondition: git warns on stderr while previewing this merge",
    spawnSync("git", ["merge-tree", "--write-tree", "HEAD", "main"], { cwd: s.wt, encoding: "utf8" }).stderr.includes("not a valid attribute name"));
  const direct = await mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch);
  check("(noisy conflict, confirm) reported as a conflict", direct.ok === false && direct.conflict === true);
  const r = await reuse(s);
  check("(noisy conflict, reuse) the worker is told it conflicts", /conflicts with this branch/.test(r.staleBase?.notForwarded?.why ?? ""));
  check("(noisy conflict) nothing merged", head(s.wt) === before && read(s.wt, "b.txt") === "WORKER-b\n" && tryGit(s.wt, "rev-parse -q --verify MERGE_HEAD") === undefined);
}

// A quarantined repo says so before any check: not whatever the interrupted git left in the worktree.
{
  const { enterMergeQuarantine } = await import("../dist/git/merge-quarantine.js");
  const s = await setup(); advanceMain(s);
  put(s.wt, "a.txt", "EDIT\n");
  enterMergeQuarantine(s.repo, "t", "injected: a kill could not be confirmed");
  const r = await mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch);
  check("(quarantined) reported as quarantined, not as uncommitted work", r.ok === false && r.quarantined === true && r.blocked === undefined);
}

process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
