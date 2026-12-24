// Card 6e50f704 — moved submodules get advice that keeps main's bump; the old-git merge follows no rename; an
// untracked draft survives a re-cut; a link inside a folder is named; and the options each git call carries.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fwrv-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, ignore, hook, head, hasMain, advanceMain, initRepo, addWorker, setup, reuse, register, service, confirm, mergeMainIntoWorktree } = f;
const { canonicalGit } = await import("../dist/git/bounded.js");
const { findInTheWay, resetChanges, submodulesChangedInside, mergeSupport } = await import("../dist/git/forward-preflight.js");

const slash = (p) => p.replace(/\\/g, "/");
const GATE = { gateCommand: "node -e 0" };
const forward = (s, deps = {}, owed) => mergeMainIntoWorktree(s.repo, s.wt, deps, owed, s.branch);

// ── submodules ──
/** A worker behind nothing yet, with the real submodule `sm` checked out in its worktree. */
async function withSubmodule(opts) {
  let source;
  const repo = initRepo((r) => {
    source = path.join(r, ".git", "sm-src");
    fs.mkdirSync(source);
    git(source, "init -qb main"); git(source, "config user.name fwd"); git(source, "config user.email fwd@loom"); git(source, "config core.autocrlf false");
    commit(source, "s.txt", "one\n");
    git(r, `-c protocol.file.allow=always submodule add -q "${slash(source)}" sm`);
    git(r, "commit -qm sm");
  });
  const s = await addWorker(repo, opts);
  git(s.wt, "-c protocol.file.allow=always submodule update --init -q");
  git(path.join(s.wt, "sm"), "config user.name fwd"); git(path.join(s.wt, "sm"), "config user.email fwd@loom");
  return { ...s, source, sm: path.join(s.wt, "sm") };
}
function bumpOnMain(s) {
  commit(s.source, "s.txt", "two\n");
  git(path.join(s.repo, "sm"), "pull -q");
  git(s.repo, "add sm"); git(s.repo, "commit -qm bump");
  return head(path.join(s.repo, "sm"));
}
const UPDATE = /git --literal-pathspecs submodule update --init --recursive --checkout -- '<path>'/;
const recordedOnMain = (s) => git(s.repo, "rev-parse HEAD:sm");

{
  const s = await withSubmodule();
  const bumped = bumpOnMain(s);
  const first = await forward(s);
  check("(left behind) the forward lands and leaves the submodule at its old commit", first.ok === true && head(s.sm) !== bumped && git(s.wt, "status --porcelain") === "M sm");
  const sessions = service();
  const ids = register(s, GATE);
  const still = await confirm(sessions, ids);
  const stillText = `${still.reason} ${still.detailText}`;
  check(`(left behind, confirm, main unmoved) says update, never "Commit or discard"`, still.merged === false && UPDATE.test(stillText) && /Do not commit these/.test(stillText) && !/Commit or discard/.test(stillText));
  advanceMain(s);
  const again = await forward(s);
  check("(left behind, forward) says update, never plain commit", again.ok === false && UPDATE.test(again.reason) && !/Commit them/.test(again.reason));
  const behind = await confirm(sessions, ids);
  check("(left behind, confirm, main moved) says update", behind.merged === false && UPDATE.test(`${behind.reason} ${behind.detailText}`));
  git(s.wt, "-c protocol.file.allow=always submodule update -q -- sm");
  const done = await confirm(sessions, ids);
  check("(left behind, followed) the confirm lands and main keeps its bump", done.merged === true && recordedOnMain(s) === bumped);
}
{
  const s = await withSubmodule();
  commit(s.sm, "mine.txt", "mine\n");
  advanceMain(s);
  const r = await forward(s);
  check("(worker's own submodule commit) commit it by name, no update advice", r.ok === false && /moved forward by you, nothing changed inside: `sm`/.test(r.reason) && !UPDATE.test(r.reason));
}
// `submodule.recurse=true` in the project's config never reaches into the submodule.
for (const [label, owed] of [["merge", false], ["held-branch fast-forward", true]]) {
  const s = await withSubmodule();
  const fork = head(s.repo);
  const before = head(s.sm);
  bumpOnMain(s);
  git(s.wt, "-c protocol.file.allow=always -C sm fetch -q");
  git(s.repo, "config submodule.recurse true");
  const r = await forward(s, {}, owed ? fork : undefined);
  check(`(recurse, ${label}) merged, submodule checkout untouched${r.ok ? "" : `: ${r.reason}`}`, r.ok === true && head(s.sm) === before);
}
// A merge that fails after writing is aborted without touching an edit inside a submodule.
{
  const s = await withSubmodule();
  put(s.sm, "s.txt", "SUB EDIT\n");
  advanceMain(s);
  git(s.repo, "config submodule.recurse true");
  hook(s, "pre-merge-commit", "exit 1");
  const r = await forward(s);
  check("(abort) the edit inside the submodule survives", r.ok === false && read(s.sm, "s.txt") === "SUB EDIT\n" && !hasMain(s));
  check(`(abort) the submodule is not reported as left behind by the merge: ${r.reason}`, !/`sm`/.test(r.reason ?? ""));
}
// main writes BELOW the submodule's path while there are edits inside it.
{
  const s = await withSubmodule();
  put(s.sm, "s.txt", "SUB EDIT\n");
  git(s.repo, "rm -q -f sm"); commit(s.repo, "sm/other.txt", "file\n");
  const r = await forward(s);
  check(`(below the submodule) refused for the edits inside: ${r.blocked?.cause}`, r.ok === false && r.blocked?.cause === "submodule-changes" && read(s.sm, "s.txt") === "SUB EDIT\n");
}

// ── autostash: off, so nothing of the worktree's is set aside while git writes ──
for (const [label, owed, hookName] of [["merge", false, "pre-merge-commit"], ["held-branch fast-forward", true, "post-merge"], ["old git", false, "pre-merge-commit"]]) {
  const s = await setup({ seed: (repo) => commit(repo, ".claude/skills/k/SKILL.md", "tracked\n") });
  const fork = head(s.repo);
  put(s.wt, ".claude/skills/k/SKILL.md", "INJECTED\n");
  advanceMain(s);
  git(s.repo, "config merge.autoStash true");
  hook(s, hookName, `cat .claude/skills/k/SKILL.md > "${slash(s.repo)}/.git/seen"`);
  const old = label === "old git" ? { gitFactory: oldGit(s.repo) } : {};
  const r = await forward(s, old, owed ? fork : undefined);
  check(`(autostash, ${label}) merged with the worktree's file in place while git ran${r.ok ? "" : `: ${r.reason}`}`, r.ok === true && read(s.repo, ".git/seen") === "INJECTED\n");
}

// ── git older than 2.38 ──
function oldGit(repo) {
  return (p, ms) => {
    const real = canonicalGit(p, ms, undefined, undefined, undefined, repo);
    return {
      raw: async (args) => {
        if (args[0] === "version") return "git version 2.34.1\n";
        if (args.includes("merge-tree") && args.includes("--write-tree")) throw new Error("error: unknown option `write-tree'");
        return real.raw(args);
      },
    };
  };
}
const linkTo = (s, at, files) => {
  const target = mkdtempManaged("lm-fwrvt-");
  for (const [name, body] of Object.entries(files)) put(target, name, body);
  fs.rmSync(path.join(s.wt, at), { recursive: true, force: true });
  fs.symlinkSync(target, path.join(s.wt, at), "junction");
  return target;
};
const LINES = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
for (const [label, deps] of [["old git", (s) => ({ gitFactory: oldGit(s.repo) })], ["with the preview, control", () => ({})]]) {
  const s = await setup({ seed: (repo) => commit(repo, "orig.txt", LINES) });
  const [, major, minor] = /(\d+)\.(\d+)/.exec(git(s.repo, "--version")).map(Number);
  if (label === "old git" && (major > 2 || minor >= 50)) {
    console.log("SKIP  (rename into a junction, old git) from 2.50 `recursive` is `ort`, so this git cannot stand in for an old one");
    continue;
  }
  fs.mkdirSync(path.join(s.wt, "nd"));
  git(s.wt, "mv orig.txt nd/moved.txt"); git(s.wt, "commit -qm mv");
  const target = linkTo(s, "nd", { "moved.txt": LINES });
  commit(s.repo, "orig.txt", `${LINES}from main\n`);
  const r = await forward(s, deps(s));
  check(`(rename into a junction, ${label}) the file outside is untouched`, read(target, "moved.txt") === LINES);
  // Outside Windows the "junction" is a symlink, which `status` reports as a change of its own: refused before any merge.
  const expected = process.platform !== "win32" ? r.blocked?.cause === "uncommitted" : label === "old git" ? r.conflict === true : r.blocked?.cause === "in-the-way";
  check(`(rename into a junction, ${label}) refused: ${r.conflict ? "conflict" : r.blocked?.cause}`, r.ok === false && expected);
}
// Two merge bases, and the path main writes differs from only one of them.
{
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "d/p.txt", "zero\n") });
  const at = (day, args) => { process.env.GIT_COMMITTER_DATE = `2030-01-0${day}T00:00:00Z`; try { git(s.repo, args); } finally { delete process.env.GIT_COMMITTER_DATE; } };
  git(s.repo, "checkout -qb side"); put(s.repo, "side.txt", "side\n"); git(s.repo, "add side.txt"); at(3, "commit -qm side");
  git(s.repo, "checkout -q main"); put(s.repo, "d/p.txt", "main\n"); git(s.repo, "add d/p.txt"); at(2, "commit -qm m1");
  const m1 = head(s.repo);
  git(s.wt, `merge -q --ff-only ${m1}`); git(s.wt, "merge -q --no-edit side");
  git(s.repo, "merge -q --no-commit --no-ff side"); put(s.repo, "d/p.txt", "zero\n"); git(s.repo, "add d/p.txt"); at(4, "commit -qm m2");
  const bases = git(s.wt, "merge-base --all HEAD main").split(/\s+/);
  const target = linkTo(s, "d", { "p.txt": "main\n" });
  const r = await forward(s, { gitFactory: oldGit(s.repo) });
  // Outside Windows the symlink is uncommitted work to `status`, so that refusal comes first.
  const named = process.platform === "win32" ? /\(link\): `d`/.test(r.reason) : r.blocked?.cause === "uncommitted";
  check(`(two merge bases: ${bases.length}) the file outside is untouched and the link named`, bases.length === 2 && read(target, "p.txt") === "main\n" && r.ok === false && named);
}

// ── untracked drafts and links inside folders ──
for (const ahead of [false, true]) {
  const s = await setup({ ahead });
  put(s.wt, ".claude/skills/mine/SKILL.md", "DRAFT\n");
  commit(s.repo, ".claude/skills/mine/SKILL.md", "from-main\n");
  const r = await reuse(s);
  check(`(untracked skill draft, ${ahead ? "forward" : "re-cut"}) survives`, read(s.wt, ".claude/skills/mine/SKILL.md") === "DRAFT\n" && !hasMain(s) && r.cutBaseAdvanced === false);
}
{
  const s = await setup();
  ignore(s, "vendor");
  put(s.wt, "vendor/keep.txt", "KEEP\n");
  const target = mkdtempManaged("lm-fwrvt-");
  fs.symlinkSync(target, path.join(s.wt, "vendor", "inner"), "junction");
  commit(s.repo, "vendor", "a file\n");
  const r = await forward(s);
  check(`(link inside a folder) the link is named, and the rest is to be moved: ${r.reason}`, r.ok === false && /`vendor\/inner`/.test(r.reason) && /link/.test(r.reason) && /MOVE/.test(r.reason) && /`vendor`/.test(r.reason));
}

// ── the reads behind the checks ──
{
  const porcelain = ["2 R. N... 100644 100644 100644 a a R100 new.txt", "1 .M S.M. 160000 160000 160000 a a ghost", ""].join("\0");
  check("(rename record) its old path is never read as a record", (await submodulesChangedInside(async () => porcelain)).size === 0);
}
{
  const raw = async (args) => (args[0] === "diff" ? "" : "100644 abc 0\tnew.txt\0");
  const changes = await resetChanges(raw, "main", [{ status: " R", path: "new.txt", oldPath: "old.txt", untracked: false }]);
  check("(rename on disk) both paths are what the reset writes", changes.map((c) => c.path).sort().join() === "new.txt,old.txt");
}
{
  await mergeSupport(async () => "git version 2.30.1\n", true);
  check("(old git) is asked again, so an upgrade takes effect", (await mergeSupport(async () => "git version 2.47.0\n", true)).preview === true);
}
{
  const wt = mkdtempManaged("lm-fwrv-");
  fs.symlinkSync(mkdtempManaged("lm-fwrvt-"), path.join(wt, "d"), "junction");
  const changes = [{ path: "d", oldMode: "120000", newMode: "120000" }, { path: "d/x", oldMode: "000000", newMode: "100644" }];
  const found = await findInTheWay({ worktreePath: wt, changes, status: [], ignored: [], hidden: { assumeUnchanged: [], skipWorktree: new Set() }, refuseModified: false, loomOwned: () => false });
  check("(link kept by the write) a path below it is refused", found.length === 1 && found[0].kind === "link");
}

f.finish();
