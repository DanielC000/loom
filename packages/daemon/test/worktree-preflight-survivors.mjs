// Card 6e50f704 — rows for the cases no other worktree test pins: a hidden entry in Loom's places, names that are not
// UTF-8, letter case, and the index mode of a hidden entry. Real git where the daemon's own call matters.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-pfs-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, ignore, head, hasMain, advanceMain, setup, reuse } = f;
const { findInTheWay, findAtTracked, describeForwardBlock } = await import("../dist/git/forward-preflight.js");

const folds = process.platform === "win32" || process.platform === "darwin";
const textOf = (r) => r.staleBase?.notForwarded ?? r.recutBlocked ?? { why: "", remedy: "" };
const merge = (s) => f.mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch);

// ── a hidden entry in Loom's places, a folder with only an ignored draft in its place ────────────────
const SKILL = ".claude/skills/s.md";
for (const [mark, via] of [["skip-worktree", "re-cut"], ["assume-unchanged", "re-cut"], ["assume-unchanged", "forward"], ["assume-unchanged", "merge"]]) {
  const s = await setup({ ahead: via !== "re-cut", seed: (repo) => commit(repo, SKILL, "tracked\n") });
  ignore(s, "*.env");
  git(s.wt, `update-index --${mark} -- ${SKILL}`);
  fs.rmSync(path.join(s.wt, SKILL));
  put(s.wt, `${SKILL}/d.env`, "DRAFT\n");
  advanceMain(s);
  const before = head(s.wt);
  const r = via === "merge" ? await merge(s) : await reuse(s);
  const text = via === "merge" ? r.reason ?? "" : `${textOf(r).why} ${textOf(r).remedy}`;
  const tag = `hidden in Loom's places, ${mark}, ${via}`;
  check(`(${tag}) the draft survives, nothing written`, read(s.wt, `${SKILL}/d.env`) === "DRAFT\n" && head(s.wt) === before);
  check(`(${tag}) says to move it, never to restore it: ${text.slice(0, 200)}`, /MOVE each one/.test(text) && !/git (--literal-pathspecs )?restore/.test(text));
}

// ── a tracked name that is not UTF-8, marked skip-worktree: a re-cut looks for it on disk ───────────
{
  const run = (repo, args, input) => {
    const r = spawnSync("git", args, { cwd: repo, input });
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
    return r.stdout.toString().trim();
  };
  const name = Buffer.from("d/caf\xE9.txt", "latin1");
  const s = await setup({ ahead: false, seed: (repo) => {
    const blob = run(repo, ["hash-object", "-w", "--stdin"], "tracked\n");
    run(repo, ["update-index", "-z", "--index-info"], Buffer.concat([Buffer.from(`100644 ${blob}\t`), name, Buffer.from([0])]));
    run(repo, ["commit", "-qm", "odd"]);
  } });
  run(s.wt, ["update-index", "-z", "--skip-worktree", "--stdin"], Buffer.concat([name, Buffer.from([0])]));
  advanceMain(s);
  const before = head(s.wt);
  const r = await reuse(s);
  const { why } = textOf(r);
  check(`(skip-worktree odd name) not re-cut: ${why.slice(0, 160)}`, head(s.wt) === before && r.cutBaseAdvanced === false && /odd-name/.test(why));
}

// ── one path at a time ──────────────────────────────────────────────────────────────────────────────
const wt = mkdtempManaged("lm-pfsw-");
put(wt, "d/plain.txt", "x\n");
const none = { assumeUnchanged: [], skipWorktree: new Set() };
const scan = (changes, hidden = none) => findInTheWay({
  worktreePath: wt, changes, status: [], ignored: [], hidden, refuseModified: true, loomOwned: () => false,
});
const added = (p) => ({ path: p, oldMode: "000000", newMode: "100644" });
const show = (found) => found.map((x) => `${x.path}:${x.kind}`).join();

{ // an added odd name below a junction
  const outside = mkdtempManaged("lm-pfso-");
  put(outside, "keep.txt", "OUTSIDE\n");
  fs.symlinkSync(outside, path.join(wt, "j"), "junction");
  const found = await scan([added("j/caf\uFFFD.txt")]);
  check(`(added odd name below a link) named as the link: ${show(found)}`, show(found) === "j:link");
}
{ // a link inside a folder that stands where a file is written is named itself
  const outside = mkdtempManaged("lm-pfsi-");
  put(outside, "keep.txt", "OUTSIDE\n");
  fs.mkdirSync(path.join(wt, "dl"));
  fs.symlinkSync(outside, path.join(wt, "dl", "l"), "junction");
  const found = await scan([added("dl")]);
  check(`(link inside a folder in the way) named: ${show(found)}`, show(found) === "dl/l:link");
}
{ // a link is nobody's to lose, whoever owns the place it stands in
  const outside = mkdtempManaged("lm-pfsl-");
  put(outside, "keep.txt", "OUTSIDE\n");
  fs.symlinkSync(outside, path.join(wt, "lk"), "junction");
  const found = await findInTheWay({
    worktreePath: wt, changes: [added("lk")], status: [], ignored: [], hidden: none, refuseModified: true, loomOwned: () => true,
  });
  check(`(link in Loom's own place) still in the way: ${show(found)}`, show(found) === "lk:link");
}
{ // an odd FOLDER name below a folder: its own parent is the one listed
  put(wt, "n/o\uFFFD/in.txt", "x\n");
  const found = await scan([added("n/o\uFFFD/in.txt")]);
  check(`(added odd folder below a folder) blocks: ${show(found)}`, show(found) === "n/o\uFFFD/in.txt:odd-name");
}
{ // a tracked odd name git is told not to look at
  const p = "d/caf\uFFFD.txt";
  const found = await scan([{ path: p, oldMode: "100644", newMode: "100644" }], { assumeUnchanged: [p], skipWorktree: new Set() });
  check(`(tracked odd name, assume-unchanged) blocks: ${show(found)}`, show(found) === `${p}:odd-name`);
}
{
  const { remedy } = describeForwardBlock({ cause: "in-the-way", paths: ["a"], kinds: ["empty-folder"] });
  check(`(empty folder) is removed, never moved: ${remedy}`, /Remove the empty folder/.test(remedy) && !/MOVE/.test(remedy));
}
if (folds) { // the ADDED path is the one spelled in another letter case
  put(wt, "case/x.txt", "x\n");
  const found = await findInTheWay({
    worktreePath: wt, changes: [{ path: "case", oldMode: "100644", newMode: "000000" }, added("CASE/x.txt")],
    status: [], ignored: [], hidden: none, refuseModified: false, loomOwned: () => false,
  });
  const inner = found.find((x) => x.path === "CASE/x.txt");
  check(`(letter case of the added path) "untracked", not "ignored": ${inner?.kind}`, inner?.kind === "untracked");
} else console.log("SKIP  (letter case of the added path) this file system tells names apart");

// ── a hidden entry is looked at under the mode the index gives it ───────────────────────────────────
const atTracked = (p, mode) => findAtTracked({
  worktreePath: wt, paths: [p], modes: new Map([[p, mode]]), status: [], ignored: [],
  hidden: { assumeUnchanged: [p], skipWorktree: new Set() },
});
{ // a plain file that is merely hidden stands where it belongs: the mark's own advice answers it, not this look
  const found = await findAtTracked({
    worktreePath: wt, paths: ["d/plain.txt"], modes: new Map([["d/plain.txt", "100644"]]), status: [], ignored: [],
    hidden: { assumeUnchanged: [], skipWorktree: new Set(["d/plain.txt"]) },
  });
  check(`(hidden plain file) nothing stands in its way: ${show(found)}`, found.length === 0);
}
{ // a submodule keeps its folder, and the repository in it
  put(wt, "sub/.git", "gitdir: elsewhere\n");
  const found = await atTracked("sub", "160000");
  check(`(hidden submodule) its own folder is not in the way: ${show(found)}`, found.length === 0);
}
{ // a symlink that cannot be looked at is still a link
  const real = fs.lstatSync;
  fs.lstatSync = (p, ...rest) => {
    if (String(p).endsWith("ln")) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return real(p, ...rest);
  };
  let found;
  try { found = await atTracked("ln", "120000"); }
  finally { fs.lstatSync = real; }
  check(`(hidden symlink, unclear) blocks as a link: ${show(found)}`, show(found) === "ln:link");
}

// ── main changes a skip-worktree file in Loom's places that a folder of ignored drafts replaced ─────
for (const via of ["forward", "merge"]) {
  const s = await setup({ seed: (repo) => commit(repo, SKILL, "tracked\n") });
  ignore(s, "*.env");
  git(s.wt, `update-index --skip-worktree -- ${SKILL}`);
  fs.rmSync(path.join(s.wt, SKILL));
  put(s.wt, `${SKILL}/d.env`, "DRAFT\n");
  commit(s.repo, SKILL, "MAIN\n");
  const r = via === "merge" ? await merge(s) : await reuse(s);
  check(`(skip-worktree, main edits, ${via}) git refuses and the draft survives`, read(s.wt, `${SKILL}/d.env`) === "DRAFT\n" && !hasMain(s) && r.merged !== true);
}
process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
