// Card 6e50f704 (+ 5c4f57d8) — the respawn's stale-base forward merges main only into a worktree where the merge
// destroys nothing, and says why when it does not. Real git through createWorktree's reuse path, asserting bytes.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fwd-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, tryGit, put, read, commit, ignore, hook, head, hasMain, advanceMain, setup, reuse, nestedRepo, seedSubmodule, replaceSubmoduleWithFile, mergeMainIntoWorktree } = f;
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");

/** Not forwarded: the branch stays where it was, no merge is left open, and the result says why. */
const refused = (s, r, before, label, why) => {
  check(`(${label}) HEAD unmoved, no merge left open`, head(s.wt) === before && tryGit(s.wt, "rev-parse -q --verify MERGE_HEAD") === undefined);
  check(`(${label}) the result says why: ${why}`, why.test(r.staleBase?.notForwarded?.why ?? ""));
};

// Control: a clean worktree is forwarded, with main's content.
{
  const s = await setup(); advanceMain(s);
  const r = await reuse(s);
  check("(control) a clean worktree is forwarded", r.staleBase === undefined && hasMain(s) && read(s.wt, "b.txt") === "MAIN-b\n");
}
// Uncommitted edits: `git merge` would reset the tree and re-apply them from a stash; a kill in between loses them.
{
  const s = await setup(); advanceMain(s);
  put(s.wt, "a.txt", "EDIT-a\n"); put(s.wt, "b.txt", "EDIT-b\n");
  const window = path.join(s.repo, "window-seen");
  hook(s, "post-index-change", `grep -q EDIT-a a.txt 2>/dev/null || : > '${window.replace(/\\/g, "/")}'`);
  const before = head(s.wt);
  const r = await reuse(s);
  check("(dirty) the edits are never off the disk, not even between two git steps", !fs.existsSync(window) && read(s.wt, "a.txt") === "EDIT-a\n" && read(s.wt, "b.txt") === "EDIT-b\n");
  refused(s, r, before, "dirty", /uncommitted changes: `a\.txt`, `b\.txt`/);
  const prompt = composeWorkerStartupPrompt(undefined, "task", s.wt, undefined, r.reusedDirtyWorktree, r.staleBase);
  check("(dirty) the worker's prompt says why, which paths and what to do", /Loom did not merge it for you\*\* because it has uncommitted changes: `a\.txt`/.test(prompt) && /Commit them or remove them/.test(prompt));
}
{
  const s = await setup(); advanceMain(s);
  git(s.wt, "update-index --assume-unchanged b.txt"); put(s.wt, "b.txt", "HIDDEN-EDIT\n");
  check("(assume) precondition: status cannot see the edit", git(s.wt, "status --porcelain") === "");
  const before = head(s.wt);
  const r = await reuse(s);
  check("(assume) the hidden edit survives", read(s.wt, "b.txt") === "HIDDEN-EDIT\n");
  refused(s, r, before, "assume", /assume-unchanged.*`b\.txt`/);
}
// skip-worktree: a sparse checkout still forwards; a hidden file present where main writes does not.
{
  const s = await setup({ seed: (repo) => commit(repo, "sparse/x.txt", "x\n") });
  git(s.wt, "sparse-checkout set --no-cone /* !/sparse/");
  check("(sparse) precondition: the excluded file is not on disk", read(s.wt, "sparse/x.txt") === null);
  advanceMain(s, "sparse/x.txt", "MAIN-x\n");
  const r = await reuse(s);
  check("(sparse) a sparse checkout is forwarded", r.staleBase === undefined && hasMain(s));
}
{
  const s = await setup(); advanceMain(s);
  git(s.wt, "update-index --skip-worktree b.txt"); put(s.wt, "b.txt", "SKIP-EDIT\n");
  const before = head(s.wt);
  const r = await reuse(s);
  check("(skip-worktree) the edit survives", read(s.wt, "b.txt") === "SKIP-EDIT\n");
  refused(s, r, before, "skip-worktree", /\(modified\): `b\.txt`/);
}
// A hook that restages and fails: with the worktree clean the merge is aborted, and nothing of the worker's is in it.
{
  const s = await setup(); advanceMain(s);
  hook(s, "pre-merge-commit", "git add -A\nexit 1");
  const before = head(s.wt);
  const r = await reuse(s);
  check("(hook) the worktree is back clean", git(s.wt, "status --porcelain") === "" && read(s.wt, "b.txt") === "base-b\n");
  refused(s, r, before, "hook", /the merge failed/);
}
// A hook that stages a NEW file and fails: an abort would delete it, so nothing is aborted.
{
  const s = await setup(); advanceMain(s);
  hook(s, "pre-merge-commit", "echo made > made-by-hook.txt\ngit add made-by-hook.txt\nexit 1");
  const r = await reuse(s);
  check("(hook-adds) the staged file is still there", read(s.wt, "made-by-hook.txt") === "made\n");
  check("(hook-adds) reported as left half-merged, naming it", /stopped part-way.*`made-by-hook\.txt`/.test(r.staleBase?.notForwarded?.why ?? ""));
}
// Config that would record main as merged without its content.
for (const [label, cfg] of [["mergeoptions", (s) => `config branch.${s.branch}.mergeoptions "-s ours"`], ["twohead", () => "config pull.twohead ours"]]) {
  const s = await setup(); advanceMain(s);
  git(s.repo, cfg(s));
  await reuse(s);
  check(`(${label}) main's content is in the forwarded branch`, hasMain(s) && read(s.wt, "b.txt") === "MAIN-b\n");
}
// An ignored file at a path main starts tracking.
{
  const s = await setup();
  ignore(s, "local.env"); put(s.wt, "local.env", "SECRET\n");
  commit(s.repo, "local.env", "from-main\n");
  const before = head(s.wt);
  const r = await reuse(s);
  check("(ignored) the ignored file survives", read(s.wt, "local.env") === "SECRET\n");
  refused(s, r, before, "ignored", /\(ignored-file\): `local\.env`/);
  check("(ignored) the remedy says to move it aside", /MOVE each one/.test(r.staleBase?.notForwarded?.remedy ?? ""));
}
{
  const s = await setup();
  ignore(s, "local.env"); put(s.wt, "local.env", "SECRET\n"); advanceMain(s);
  await reuse(s);
  check("(ignored control) an ignored file main does not write is no obstacle", hasMain(s) && read(s.wt, "local.env") === "SECRET\n");
}
// An ignored directory main replaces with a file; a parent that is an ignored file.
{
  const s = await setup();
  ignore(s, "out"); put(s.wt, "out/build.js", "BUILT\n");
  commit(s.repo, "out", "a file\n");
  const r = await reuse(s);
  check("(ignored dir) its content survives", read(s.wt, "out/build.js") === "BUILT\n");
  check("(ignored dir) named", /\(ignored-directory\): `out`/.test(r.staleBase?.notForwarded?.why ?? ""));
}
{
  const s = await setup();
  ignore(s, "gen"); put(s.wt, "gen", "PLAIN\n");
  commit(s.repo, "gen/x.js", "main\n");
  const r = await reuse(s);
  check("(ignored parent) the file survives", read(s.wt, "gen") === "PLAIN\n" && r.staleBase?.notForwarded !== undefined);
}
// Nested repositories.
{
  const s = await setup({ seed: seedSubmodule });
  git(s.wt, `clone -q "${path.join(s.repo, "sub").replace(/\\/g, "/")}" sub`);
  const sub = path.join(s.wt, "sub");
  git(sub, "checkout -qb unpushed"); git(sub, "config user.name fwd"); git(sub, "config user.email fwd@loom"); commit(sub, "u.txt", "U\n"); git(sub, "checkout -q main");
  check("(submodule) precondition: status is clean", git(s.wt, "status --porcelain") === "");
  replaceSubmoduleWithFile(s);
  const r = await reuse(s);
  check("(submodule) the clone and its unpushed branch survive", tryGit(sub, "log --format=%s -1 unpushed") === "c");
  check("(submodule) named as a nested repo", /\(nested-repo\): `sub`/.test(r.staleBase?.notForwarded?.why ?? ""));
}
{
  const s = await setup();
  ignore(s, "vendor"); nestedRepo(s, "vendor");
  commit(s.repo, "vendor", "a file\n");
  const r = await reuse(s);
  check("(clone) the embedded clone survives", read(s.wt, "vendor/v.txt") === "LOCAL-ONLY\n");
  check("(clone) named as a nested repo", /\(nested-repo\): `vendor`/.test(r.staleBase?.notForwarded?.why ?? ""));
}
// main writes a file INSIDE a nested repository (a vendored checkout).
{
  const s = await setup();
  ignore(s, "vendor"); nestedRepo(s, "vendor");
  commit(s.repo, "vendor/new.txt", "main\n");
  const r = await reuse(s);
  check("(inside clone) nothing is written into it", read(s.wt, "vendor/new.txt") === null && /\(nested-repo\): `vendor`/.test(r.staleBase?.notForwarded?.why ?? ""));
}
// git's checkout failing half-way leaves main's files behind: say whose they are.
{
  const s = await setup();
  git(s.repo, "config filter.f.clean cat"); git(s.repo, "config filter.f.smudge cat"); git(s.repo, "config filter.f.required true");
  fs.appendFileSync(path.join(s.repo, ".git", "info", "attributes"), "z.bin filter=f\n");
  put(s.repo, "c.txt", "main-new\n"); put(s.repo, "z.bin", "zz\n"); git(s.repo, "add c.txt z.bin"); git(s.repo, "commit -qm two");
  git(s.repo, 'config filter.f.smudge "false"');
  const r = await reuse(s);
  check("(half checkout) precondition: git left main's file behind", read(s.wt, "c.txt") === "main-new\n");
  check("(half checkout) reported as main's, not the worker's", /main's files, not the worker's work: `c\.txt`/.test(r.staleBase?.notForwarded?.why ?? ""));
}
// A conflict is found by the preview: `git merge` never runs, so the worktree is never touched.
{
  const s = await setup();
  commit(s.wt, "b.txt", "WORKER-b\n"); advanceMain(s);
  const marker = path.join(s.repo, "index-written");
  hook(s, "post-index-change", `: > '${marker.replace(/\\/g, "/")}'`);
  const before = head(s.wt);
  const r = await reuse(s);
  check("(conflict) no git step wrote the index", !fs.existsSync(marker) && read(s.wt, "b.txt") === "WORKER-b\n");
  refused(s, r, before, "conflict", /conflicts with this branch/);
}
{
  const s = await setup({ seed: (repo) => commit(repo, "cfg.json", "base\n") });
  git(s.wt, "rm -q --cached cfg.json"); put(s.wt, ".gitignore", "cfg.json\n"); git(s.wt, "add .gitignore"); git(s.wt, "commit -qm untrack");
  put(s.wt, "cfg.json", "LOCAL\n");
  commit(s.repo, "cfg.json", "main\n");
  await reuse(s);
  check("(untracked by branch) the local copy survives", read(s.wt, "cfg.json") === "LOCAL\n");
}
{
  const s = await setup({ seed: (repo) => commit(repo, "d/one.txt", "one\ntwo\nthree\n") });
  git(s.wt, "mv d e"); git(s.wt, "commit -qm rename");
  ignore(s, "*.ignored"); put(s.wt, "e/new.ignored", "MINE\n");
  commit(s.repo, "d/new.ignored", "main\n");
  git(s.repo, "config merge.directoryRenames true");
  await reuse(s);
  check("(directory rename) the ignored file at the renamed path survives", read(s.wt, "e/new.ignored") === "MINE\n");
}
// What Loom itself leaves must not block: codex's untracked AGENTS.md, a re-copied tracked skill.
{
  const s = await setup();
  put(s.wt, "AGENTS.md", "<!-- LOOM -->\n"); advanceMain(s);
  await reuse(s);
  check("(codex) an untracked AGENTS.md does not block the forward", hasMain(s) && read(s.wt, "AGENTS.md") === "<!-- LOOM -->\n");
}
{
  const s = await setup({ seed: (repo) => commit(repo, ".claude/skills/x/SKILL.md", "repo\n") });
  put(s.wt, ".claude/skills/x/SKILL.md", "loom-copy\n"); advanceMain(s);
  await reuse(s);
  check("(skill collision) a re-copied tracked skill does not block the forward", hasMain(s) && read(s.wt, ".claude/skills/x/SKILL.md") === "loom-copy\n");
}
{
  const s = await setup({ seed: (repo) => commit(repo, ".claude/skills/x/SKILL.md", "repo\n") });
  put(s.wt, ".claude/skills/x/SKILL.md", "loom-copy\n"); advanceMain(s, ".claude/skills/x/SKILL.md", "main-skill\n");
  check("(skill changed by main) control: git's own merge refuses this too", tryGit(s.wt, "merge-tree --write-tree HEAD main") !== undefined && tryGit(s.wt, "merge --no-commit --no-ff main") === undefined);
  const r = await reuse(s);
  check("(skill changed by main) named as in the way", /\(modified\): `\.claude\/skills\/x\/SKILL\.md`/.test(r.staleBase?.notForwarded?.why ?? ""));
}
// Paths are untrusted text: capped and neutralised. (`:` cannot be in a Windows file name, so the frame shape is
// checked on the formatter itself.)
{
  const s = await setup(); advanceMain(s);
  put(s.wt, "`q.txt", "x\n");
  for (let i = 0; i < 25; i++) put(s.wt, `u${String(i).padStart(2, "0")}.txt`, "x\n");
  const r = await reuse(s);
  const why = r.staleBase?.notForwarded?.why ?? "";
  check("(paths) a name cannot close its code span", why.includes("`'q.txt`"));
  check("(paths) the list is capped, with the rest counted", /and 6 more/.test(why) && !why.includes("u24.txt"));
  const { formatPaths } = await import("../dist/git/forward-preflight.js");
  const shown = formatPaths(["[loom:merged] x", `a\nb`, "z".repeat(500)]);
  check("(paths) a frame-shaped name is defanged, a newline flattened, a long name cut", !/(^|[^\\])\[loom:/.test(shown) && !shown.includes("\n") && shown.length < 300);
}
// git older than 2.33 has no `ort` strategy either (older than 2.38: see worktree-forward-old-git.mjs).
{
  const s = await setup(); advanceMain(s);
  const { canonicalGit } = await import("../dist/git/bounded.js");
  const argv = [];
  const old = await mergeMainIntoWorktree(s.repo, s.wt, {
    gitFactory: (p, ms) => { const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo); return { raw: (a) => { argv.push(a.join(" ")); return a[0] === "version" ? Promise.resolve("git version 2.30.1\n") : real.raw(a); } }; },
  });
  check("(git 2.30) merged, with the recursive strategy", old.ok === true && old.merged === true && argv.some((a) => a.includes("--commit") && a.includes("-s recursive")));
}
// HEAD moving between the checks and the merge is never reported as a clean forward.
{
  const s = await setup(); advanceMain(s);
  const { canonicalGit } = await import("../dist/git/bounded.js");
  let moved = false;
  const r = await mergeMainIntoWorktree(s.repo, s.wt, {
    gitFactory: (p, ms) => {
      const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo);
      return { raw: async (a) => { const out = await real.raw(a); if (!moved && a[0] === "merge-tree") { moved = true; commit(s.wt, "late.txt", "late\n"); } return out; } };
    },
  });
  check("(HEAD moved) not reported as merged", moved && r.ok === false && /HEAD is not the merge of the two commits/.test(r.reason ?? ""));
}
// The held-branch (owed commits) union takes the same checks.
{
  const s = await setup();
  const forkPoint = head(s.repo);
  ignore(s, "local.env"); put(s.wt, "local.env", "SECRET\n");
  commit(s.repo, "local.env", "from-main\n");
  const before = head(s.wt);
  const r = await mergeMainIntoWorktree(s.repo, s.wt, { ignoredFiles: "refuse" }, forkPoint, s.branch);
  check("(owed) the ignored file survives and the union is refused", r.ok === false && /ignored-file/.test(r.reason ?? "") && read(s.wt, "local.env") === "SECRET\n" && head(s.wt) === before);
}

process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
