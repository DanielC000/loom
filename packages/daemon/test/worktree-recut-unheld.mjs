// Card 6e50f704 — content no commit holds survives the re-cut where `git status` or the noise filter cannot see it:
// drafts in a folder, hidden entries; and what the re-cut reverts is named. Real git, asserting bytes and names.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-rcu-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, tryGit, put, read, commit, ignore, head, hasMain, advanceMain, setup, reuse, nestedRepo } = f;
const s0 = await import("./_submodule-fixture.mjs");
const { withSubmodules, who, sourceRepo, slash, ALLOW, bumpOnMain, register, stopped } = { ...s0, register: f.register };
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");
const { canonicalGit } = await import("../dist/git/bounded.js");

const fresh = (opts = {}) => setup({ ...opts, ahead: false });
const whyOf = (r) => r.staleBase?.notForwarded?.why ?? r.recutBlocked?.why ?? "";
const remedyOf = (r) => r.staleBase?.notForwarded?.remedy ?? r.recutBlocked?.remedy ?? "";
const promptFor = (s, r) => composeWorkerStartupPrompt(undefined, "task", s.wt, undefined, r.reusedDirtyWorktree, r.staleBase, undefined, undefined, r.discardedOnRecut, undefined, r.inProgress, r.recutBlocked);
const reuseWith = (s, intercept) => {
  const gitFactory = (p, ms) => {
    const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo);
    return { raw: (a) => intercept(a.join(" ")) ?? real.raw(a) };
  };
  return f.createWorktree(s.repo, "pFWD", s.task, f.noProvision, undefined, undefined, { gitFactory });
};
/** main records `<link>` as a symlink (written as a text file where git makes no links). */
function mainAddsLink(s, at) {
  fs.writeFileSync(path.join(s.repo, ".git", "link-text"), "elsewhere");
  const blob = git(s.repo, "hash-object -w .git/link-text");
  git(s.repo, "config core.symlinks false");
  git(s.repo, `update-index --add --cacheinfo 120000,${blob},${at}`);
  git(s.repo, "commit -qm link");
}

// ── drafts in a folder below .claude/skills/ ────────────────────────────────────────────────────────
for (const kind of ["file", "symlink"]) {
  const s = await fresh();
  put(s.wt, ".claude/skills/mine/draft.md", "DRAFT\n");
  if (kind === "file") commit(s.repo, ".claude/skills/mine", "from-main\n"); else mainAddsLink(s, ".claude/skills/mine");
  const before = head(s.wt);
  const r = await reuse(s);
  check(`(main adds a ${kind} at the folder) the draft survives, not re-cut`, read(s.wt, ".claude/skills/mine/draft.md") === "DRAFT\n" && head(s.wt) === before);
  check(`(main adds a ${kind} at the folder) named as untracked: ${whyOf(r).slice(0, 140)}`, /\(untracked\): `\.claude\/skills\/mine`/.test(whyOf(r)));
}
for (const [label, dir] of [["skills", ".claude/skills/s.md"], ["outside", "vendor"]]) {
  const s = await fresh({ seed: (repo) => commit(repo, dir, "tracked\n") });
  ignore(s, "*.env");
  fs.rmSync(path.join(s.wt, dir));
  put(s.wt, `${dir}/draft.md`, "DRAFT\n"); put(s.wt, `${dir}/x.env`, "ENV\n");
  const before = head(s.wt);
  const r = await reuse(s);
  check(`(file became folder, ${label}) the draft survives, not reset`, read(s.wt, `${dir}/draft.md`) === "DRAFT\n" && head(s.wt) === before && r.cutBaseAdvanced === false);
  check(`(file became folder, ${label}) named as untracked: ${whyOf(r).slice(0, 140)}`, whyOf(r).includes(`(untracked): \`${dir}\``));
}
// Only what git really ignores may be taken for Loom's own.
{
  const s = await fresh({ seed: (repo) => commit(repo, ".claude/skills/s.md", "tracked\n") });
  ignore(s, "*.env");
  fs.rmSync(path.join(s.wt, ".claude/skills/s.md"));
  put(s.wt, ".claude/skills/s.md/x.env", "ENV\n");
  const r = await reuse(s);
  check("(ignored only) still re-cut", r.cutBaseAdvanced === true && read(s.wt, ".claude/skills/s.md") === "tracked\n");
}
// The listing of what git ignores fails: nothing is reset.
{
  const s = await fresh({ seed: (repo) => commit(repo, ".claude/skills/s.md", "tracked\n") });
  fs.rmSync(path.join(s.wt, ".claude/skills/s.md"));
  put(s.wt, ".claude/skills/s.md/draft.md", "DRAFT\n");
  let failed = 0;
  const r = await reuseWith(s, (a) => (a.startsWith("ls-files --others --ignored ") && ++failed ? Promise.reject(new Error("simulated listing timeout")) : null));
  check("(listing fails) not reset, and says why", failed >= 1 && read(s.wt, ".claude/skills/s.md/draft.md") === "DRAFT\n" && r.cutBaseAdvanced === false && /simulated listing timeout/.test(whyOf(r)));
}

// ── an uninitialised submodule's folder, about whose content git says nothing ─────────────────────────
/** main records a submodule at `at`; the worker's checkout of it is the usual empty folder, plus a draft. */
async function gitlinkDraft(at, ahead) {
  const s = await setup({ ahead, seed: (repo) => {
    git(repo, `update-index --add --cacheinfo 160000,${git(repo, "rev-parse HEAD")},${at}`);
    git(repo, "commit -qm gitlink");
    fs.mkdirSync(path.join(repo, at), { recursive: true });
  } });
  put(s.wt, `${at}/draft.md`, "DRAFT\n");
  check(`(precondition ${at}) git reports nothing`, git(s.wt, "status --porcelain") === "" && git(s.wt, "ls-files --others --exclude-standard") === "");
  return s;
}
/** main replaces the submodule at `at` with a file, a symlink, or a normal folder holding the draft's name. */
function replaceGitlink(s, at, how) {
  git(s.repo, `rm -q --cached ${at}`);
  fs.rmSync(path.join(s.repo, at), { recursive: true, force: true });
  if (how === "file") commit(s.repo, at, "from-main\n");
  else if (how === "folder") commit(s.repo, `${at}/draft.md`, "from-main\n");
  else mainAddsLink(s, at);
}
for (const [at, how] of [
  [".claude/skills/mine", "file"], [".claude/skills/mine", "symlink"], [".claude/skills/mine", "folder"],
  [".claude/skills", "file"], [".claude/skills", "folder"], ["vendor", "file"], ["vendor", "folder"],
]) {
  // "merge" is the confirm's own union merge, which may overwrite an ignored file.
  for (const via of ["re-cut", "forward", "merge"]) {
    const s = await gitlinkDraft(at, via !== "re-cut");
    replaceGitlink(s, at, how);
    const before = head(s.wt);
    const r = via === "merge" ? await f.mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch) : await reuse(s);
    const label = `submodule ${at} -> ${how}, ${via}`;
    check(`(${label}) the draft survives, nothing written`, read(s.wt, `${at}/draft.md`) === "DRAFT\n" && head(s.wt) === before);
    const why = via === "merge" ? r.reason ?? "" : whyOf(r);
    check(`(${label}) named as untracked: ${why.slice(0, 160)}`, /\(untracked\): `/.test(why) && why.includes(at));
  }
}
// Loom's own ignored skills and settings stay exempt, also when main tracks a skill of the same name.
for (const via of ["re-cut", "forward"]) {
  const s = await setup({ ahead: via === "forward" });
  ignore(s, ".claude/skills/", ".claude/settings.local.json");
  put(s.wt, ".claude/skills/own/SKILL.md", "injected\n"); put(s.wt, ".claude/settings.local.json", "{}\n");
  commit(s.repo, ".claude/skills/own/SKILL.md", "repo's own\n"); commit(s.repo, ".claude/settings.local.json", "{\"a\":1}\n");
  const r = await reuse(s);
  check(`(injected, ${via}) not blocked: ${whyOf(r)}`, hasMain(s) && read(s.wt, ".claude/skills/own/SKILL.md") === "repo's own\n");
}

// ── what the re-cut reverts is named, below .claude/skills/ too ─────────────────────────────────────
{
  const s = await fresh({ seed: (repo) => commit(repo, ".claude/skills/t.md", "tracked\n") });
  put(s.wt, ".claude/skills/t.md", "EDIT\n");
  put(s.wt, ".claude/skills/new.md", "STAGED\n"); git(s.wt, "add -f -- .claude/skills/new.md");
  put(s.wt, ".claude/skills/injected/SKILL.md", "noise\n");
  const r = await reuse(s);
  const named = r.discardedOnRecut?.statusSummary ?? "";
  check(`(skills) the tracked edit and the staged new file are named: ${named}`, /\.claude\/skills\/t\.md/.test(named) && /\.claude\/skills\/new\.md/.test(named));
  check("(skills) an untracked file is not, and survives", !/injected/.test(named) && read(s.wt, ".claude/skills/injected/SKILL.md") === "noise\n");
}

// ── skip-worktree ───────────────────────────────────────────────────────────────────────────────────
for (const sparse of [false, true]) {
  const label = sparse ? "sparse, files outside the patterns expected" : "plain";
  const s = await fresh({ seed: (repo) => commit(repo, "out/x.txt", "x\n") });
  if (sparse) {
    git(s.wt, "sparse-checkout set --no-cone /* !/out/");
    git(s.wt, "config core.sparseCheckout true");
    git(s.wt, "config sparse.expectFilesOutsideOfPatterns true");
    put(s.wt, "out/x.txt", "HIDDEN\n");
    git(s.wt, "update-index --skip-worktree out/x.txt");
  } else {
    put(s.wt, "out/x.txt", "HIDDEN\n");
    git(s.wt, "update-index --skip-worktree out/x.txt");
  }
  advanceMain(s);
  const before = head(s.wt);
  const r = await reuse(s);
  check(`(skip-worktree, ${label}) the edit survives, not re-cut`, read(s.wt, "out/x.txt") === "HIDDEN\n" && head(s.wt) === before);
  check(`(skip-worktree, ${label}) named: ${whyOf(r).slice(0, 140)}`, /`out\/x\.txt`/.test(whyOf(r)));
  // Followed as written, the advice ends in a worktree Loom will re-cut.
  check(`(skip-worktree, ${label}) the advice clears the mark and restores`, /git update-index --no-skip-worktree/.test(remedyOf(r)) && /git --literal-pathspecs restore -- /.test(remedyOf(r)));
  git(s.wt, "update-index --no-skip-worktree out/x.txt"); git(s.wt, "restore out/x.txt");
  const after = await reuse(s);
  check(`(skip-worktree, ${label}, followed) re-cut: ${whyOf(after)}`, after.cutBaseAdvanced === true && hasMain(s));
}
{
  const s = await fresh({ seed: (repo) => commit(repo, "out/x.txt", "x\n") });
  git(s.wt, "sparse-checkout set --no-cone /* !/out/");
  advanceMain(s);
  const r = await reuse(s);
  check("(ordinary sparse worktree) re-cut", r.cutBaseAdvanced === true && hasMain(s) && read(s.wt, "out/x.txt") === null);
}
{
  const s = await fresh();
  git(s.wt, "update-index --assume-unchanged a.txt"); put(s.wt, "a.txt", "HIDDEN\n"); advanceMain(s);
  await reuse(s);
  git(s.wt, "update-index --no-assume-unchanged a.txt"); git(s.wt, "restore a.txt");
  const after = await reuse(s);
  check("(assume-unchanged, followed) re-cut", after.cutBaseAdvanced === true && hasMain(s));
}

// ── a failed reset names what it was about to revert ────────────────────────────────────────────────
{
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  const logged = [];
  const warn = console.warn;
  console.warn = (...a) => { logged.push(a.join(" ")); };
  let threw = null;
  try { await reuseWith(s, (a) => (a.startsWith("read-tree ") ? (put(s.wt, "a.txt", "half written\n"), Promise.reject(new Error("simulated half reset"))) : null)); }
  catch (e) { threw = e; }
  finally { console.warn = warn; }
  check(`(reset fails) the error names the file: ${threw?.message}`, /simulated half reset/.test(threw?.message ?? "") && /`a\.txt`/.test(threw?.message ?? ""));
  check("(reset fails) so does the log", logged.some((l) => /simulated half reset/.test(l) && /`a\.txt`/.test(l)));
}

// ── inside a submodule ──────────────────────────────────────────────────────────────────────────────
for (const what of ["edit", "commit"]) {
  const s = await withSubmodules(["sm"], { ahead: false });
  put(s.sm, "s.txt", "SUB\n");
  if (what === "commit") { git(s.sm, "add -- s.txt"); git(s.sm, "commit -qm sub"); }
  put(s.wt, "a.txt", "EDIT\n");
  const r = await reuse(s);
  const named = r.discardedOnRecut?.statusSummary ?? "";
  check(`(submodule ${what}) survives the re-cut`, r.cutBaseAdvanced === true && read(s.sm, "s.txt") === "SUB\n");
  check(`(submodule ${what}) not listed as discarded: ${named}`, /a\.txt/.test(named) && !/\bsm\b/.test(named));
}
{
  const s = await withSubmodules(["sm"], { ahead: false });
  put(s.sm, "s.txt", "SUB\n"); git(s.sm, "add -- s.txt"); git(s.sm, "commit -qm sub"); git(s.wt, "add -- sm");
  const r = await reuse(s);
  check("(submodule, staged step) listed: the reset drops it from the index", /\bsm\b/.test(r.discardedOnRecut?.statusSummary ?? ""));
}

// ── a tracked symlink the worker replaced by a regular file ─────────────────────────────────────────
{
  const s = await fresh({ seed: (repo) => {
    git(repo, "config core.symlinks false");
    fs.writeFileSync(path.join(repo, ".git", "link-text"), "elsewhere");
    git(repo, `update-index --add --cacheinfo 120000,${git(repo, "hash-object -w .git/link-text")},d`);
    git(repo, "commit -qm link"); git(repo, "checkout -q -- d");
  } });
  put(s.wt, "d", "a plain file now\n");
  const r = await reuse(s);
  check(`(link replaced by a file) an ordinary edit: re-cut and named: ${whyOf(r)}`, r.cutBaseAdvanced === true && /(^|\n)d($|\n)/.test(r.discardedOnRecut?.statusSummary ?? "") && read(s.wt, "d") === "elsewhere");
}

// ── left behind, and the submodule records submodules ───────────────────────────────────────────────
{
  const inner = sourceRepo();
  const s = await withSubmodules();
  git(s.sources.sm, `${ALLOW} submodule add -q "${slash(inner)}" in`); git(s.sources.sm, "commit -qm in");
  bumpOnMain(s);
  git(s.wt, "merge -q --no-edit main"); git(s.wt, `-c core.autocrlf=false ${ALLOW} submodule update --init --recursive -q`);
  // An ignored file in the nested one, which nothing looks at; then `sm` is left a commit behind.
  put(s.sm, "in/kept.env", "KEPT\n"); git(path.join(s.sm, "in"), "config core.excludesfile .none");
  fs.appendFileSync(path.resolve(path.join(s.sm, "in"), git(path.join(s.sm, "in"), "rev-parse --git-path info/exclude")), "*.env\n");
  bumpOnMain(s);
  git(s.wt, "merge -q --no-edit main");
  const advice = await (await import("../dist/git/worktrees.js")).dirtyWorktreeAdvice(s.wt, s.repo);
  check(`(left behind, nested) stop, no command: ${(advice ?? "").slice(0, 200)}`, stopped(advice));
}

// ── the kickoff of a reused dirty worktree ──────────────────────────────────────────────────────────
{
  const dirty = { statusSummary: "a.txt", fileCount: 1, truncated: false };
  const s = { wt: "w" };
  const plain = promptFor(s, { reusedDirtyWorktree: dirty });
  check("(kickoff) no whole-tree discard", !/checkout \.|restore \.|clean -|reset --hard|git stash/.test(plain));
  check("(kickoff) by name, after checking for links", /by name/.test(plain) && /is a link/.test(plain));
  const blockedPrompt = promptFor(s, { reusedDirtyWorktree: dirty, recutBlocked: { why: "WHY", remedy: "REMEDY" } });
  check("(kickoff, reuse blocked) the block's advice is the only advice", /REMEDY/.test(blockedPrompt) && !/Settle it|Finish that work|by name/.test(blockedPrompt));
}
process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
