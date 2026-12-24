// Card 6e50f704 — `git restore <path>` deletes a folder standing at that path with everything in it, so no block
// may answer "restore" for such a path, and every text that asks to restore says to look for a folder first.
// Real git; each remedy is followed as written and the draft's bytes compared.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-rof-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, ignore, head, hasMain, advanceMain, setup, reuse } = f;
const { describeForwardBlock, LINK_CHECK_FACT } = await import("../dist/git/forward-preflight.js");
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");

const FOLDER_FACT = /no folder stands where the file belongs/;
const textOf = (r) => r.staleBase?.notForwarded ?? r.recutBlocked ?? { why: "", remedy: "" };
const merge = (s) => f.mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch);
/** `<wt>/<file>` becomes a folder holding a draft. */
function folderOver(s, file) {
  fs.rmSync(path.join(s.wt, file), { force: true });
  put(s.wt, `${file}/draft.md`, "DRAFT\n");
}
const draft = (s, file) => read(s.wt, `${file}/draft.md`);
/** What the move-away remedy asks for. */
function moveAway(s, file) {
  const to = mkdtempManaged("lm-rofm-");
  fs.renameSync(path.join(s.wt, file), path.join(to, "moved"));
  return () => read(path.join(to, "moved"), "draft.md");
}

/** `via`: the 0-ahead re-cut, the reuse forward, or the confirm's own merge. */
async function run(label, { file, via, mark, seedIgnore }) {
  const s = await setup({ ahead: via !== "re-cut", seed: (repo) => commit(repo, file, "tracked\n") });
  if (seedIgnore) ignore(s, "*.env");
  if (mark) git(s.wt, `update-index --${mark} -- ${file}`);
  folderOver(s, file);
  advanceMain(s, via === "re-cut" ? "b.txt" : file, "MAIN\n");
  const before = head(s.wt);
  const r = via === "merge" ? await merge(s) : await reuse(s);
  const text = via === "merge" ? r.reason ?? "" : `${textOf(r).why} ${textOf(r).remedy}`;
  const tag = `${label}, ${via}`;
  check(`(${tag}) the draft survives, nothing written`, draft(s, file) === "DRAFT\n" && head(s.wt) === before);
  check(`(${tag}) judged by the folder's content: ${text.slice(0, 160)}`, text.includes(`(untracked): \``) || text.includes("(untracked):"));
  check(`(${tag}) says to move it, never to restore it`, /MOVE each one/.test(text) && !/git (--literal-pathspecs )?restore/.test(text));
  const moved = moveAway(s, file);
  const again = via === "merge" ? await merge(s) : await reuse(s);
  check(`(${tag}, followed) the moved draft holds its bytes`, moved() === "DRAFT\n");
  return { s, again };
}

for (const via of ["re-cut", "forward", "merge"]) {
  const file = ".claude/skills/s.md";
  await run("skills file -> folder", { file, via });
  for (const mark of ["skip-worktree", "assume-unchanged"]) await run(mark, { file: "out/x.txt", via, mark });
}
{
  // Once the folder is away, the hidden entry is what is left, and its advice ends in a re-cut.
  for (const mark of ["skip-worktree", "assume-unchanged"]) {
    const { s, again } = await run(`${mark} then settled`, { file: "out/x.txt", via: "re-cut", mark });
    if (textOf(again).remedy) {
      git(s.wt, `update-index --no-${mark} -- out/x.txt`); git(s.wt, "restore out/x.txt");
      await reuse(s);
    }
    // A skip-worktree file that is gone stays gone, as in a sparse worktree.
    check(`(${mark} then settled) re-cut`, hasMain(s) && read(s.wt, "out/x.txt") === (mark === "skip-worktree" ? null : "tracked\n"));
  }
}
// An empty folder holds nothing, but "restore" is still not the first step.
for (const mark of ["skip-worktree", "assume-unchanged"]) {
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "out/x.txt", "tracked\n") });
  git(s.wt, `update-index --${mark} -- out/x.txt`);
  fs.rmSync(path.join(s.wt, "out/x.txt")); fs.mkdirSync(path.join(s.wt, "out/x.txt"));
  advanceMain(s);
  const r = await reuse(s);
  const { why, remedy } = textOf(r);
  check(`(empty folder, ${mark}) remove it first, no restore: ${remedy.slice(0, 160)}`, /empty-folder/.test(why) && /Remove the empty folder/.test(remedy) && !/git (--literal-pathspecs )?restore/.test(remedy));
  fs.rmdirSync(path.join(s.wt, "out/x.txt"));
  const next = await reuse(s);
  if (mark === "skip-worktree") check(`(empty folder, ${mark}, followed) nothing is left to lose: re-cut`, next.cutBaseAdvanced === true);
  else check(`(empty folder, ${mark}, followed) the mark's own advice comes next`, textOf(next).remedy.includes(`--no-${mark}`));
}
// A folder holding only empty folders: `rmdir` of the top one fails, so the text says which go first.
{
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "out/x.txt", "tracked\n") });
  git(s.wt, "update-index --assume-unchanged -- out/x.txt");
  fs.rmSync(path.join(s.wt, "out/x.txt")); fs.mkdirSync(path.join(s.wt, "out/x.txt/a/b"), { recursive: true });
  advanceMain(s);
  const { remedy } = textOf(await reuse(s));
  check(`(nested empty folders) says the inner ones go first: ${remedy.slice(0, 200)}`, /empty folders inside it have to go first, innermost first, each with `rmdir`/.test(remedy) && !/rm -r|-Recurse|rmdir \/s/.test(remedy));
  for (const dir of ["out/x.txt/a/b", "out/x.txt/a", "out/x.txt"]) fs.rmdirSync(path.join(s.wt, dir));
  check("(nested empty folders, followed) the mark's own advice comes next", textOf(await reuse(s)).remedy.includes("--no-assume-unchanged"));
}
// A link above a hidden file is named as the link.
{
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "d/x.txt", "tracked\n") });
  git(s.wt, "update-index --skip-worktree d/x.txt");
  const outside = mkdtempManaged("lm-rofl-");
  put(outside, "x.txt", "OUTSIDE\n");
  fs.rmSync(path.join(s.wt, "d"), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(s.wt, "d"), "junction");
  advanceMain(s);
  const { why, remedy } = textOf(await reuse(s));
  check(`(link above a hidden file) named as the link: ${why.slice(0, 160)}`, /\(link\): `d`/.test(why) && !/git (--literal-pathspecs )?restore/.test(remedy));
  check("(link above a hidden file) outside untouched", read(outside, "x.txt") === "OUTSIDE\n");
  check("(link remedy) clear the mark before the checkout", /clear the mark/.test(remedy));
}

// Every text that asks to restore, discard or delete says to look for a folder first.
{
  check("(the sentence) warns of the folder", FOLDER_FACT.test(LINK_CHECK_FACT) && /restoring the file deletes everything in that folder/.test(LINK_CHECK_FACT));
  for (const b of [
    { cause: "uncommitted", paths: ["a"] }, { cause: "assume-unchanged", paths: ["a"] }, { cause: "skip-worktree", paths: ["a"] },
    { cause: "half-merged", paths: ["a"], fromMain: [] }, { cause: "in-the-way", paths: ["a"], kinds: ["modified"] },
  ]) check(`(${b.cause}) the remedy carries it`, FOLDER_FACT.test(describeForwardBlock(b).remedy));
  const prompt = composeWorkerStartupPrompt(undefined, "task", "w", undefined, { statusSummary: "a.txt", fileCount: 1, truncated: false });
  check("(kickoff) file by file, with the sentence", /file by file/.test(prompt) && FOLDER_FACT.test(prompt));
}
process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
