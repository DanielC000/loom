// Card a9af877c: many files at risk, cut lists, and the steps a follower runs after a move or a copy. A text that
// names a checkout lists everything at risk or names none; every edit is compared byte for byte.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-flm-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const t = await import("./_follow-start-text.mjs");
const b = await import("./_follow-bash.mjs");
const preflight = await import("../dist/git/forward-preflight.js");
const { ownWorkTexts } = await import("../dist/git/reuse-operation.js");
const look = await import("../dist/git/reuse-look.js");
const { check, git, put, commit, ignore, setup } = f;
const { bash, snapshot, changed, quoted, followHow, typedOn, readyOn } = b;

const said = (prompt) => prompt.split("KICKOFF")[0];
const start = async (s) => { const r = await f.reuse(s); return { r, prompt: said(t.promptFor(s, r)), manager: r.unprotected?.forManager ?? "" }; };
const newDir = () => mkdtempManaged("lm-keep-").replace(/\\/g, "/");
const bytes = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };
const names = (count, stem = "f") => Array.from({ length: count }, (_, i) => `${stem}${String(i).padStart(3, "0")}.txt`);
/** A branch with no commit of its own, HEAD detached at it, every one of `files` edited. */
async function detached(files) {
  const s = await setup({ ahead: false, seed: (repo) => { for (const n of files) put(repo, n, "seed\n"); git(repo, "add -A"); git(repo, "commit -qm files"); } });
  git(s.wt, "checkout -q --detach");
  for (const n of files) put(s.wt, n, `edit of ${n}\n`);
  return s;
}
/** The same, with HEAD at main, which changed `w.txt`, edited too: a checkout writes it, so the copy is made by hand. */
async function detachedByHand(files) {
  const all = [...files, "w.txt"];
  const s = await setup({ ahead: false, seed: (repo) => { for (const n of all) put(repo, n, "seed\n"); git(repo, "add -A"); git(repo, "commit -qm files"); } });
  commit(s.repo, "w.txt", "main\n");
  git(s.wt, "checkout -q --detach main");
  for (const n of all) put(s.wt, n, `edit of ${n}\n`);
  return s;
}
/** Does Loom's copy of what the start `r` discarded hold every edit, byte for byte? */
const loomHolds = (r, files) => !!r.discardedOnRecut?.copy && files.every((n) => bytes(path.join(r.discardedOnRecut.copy, "files", n)) === `edit of ${n}\n`);
const checkoutNamed = (text) => /`(git -c submodule\.recurse=false checkout [^`]+)`/.exec(text)?.[1];
const allCopied = (keep, files) => files.every((n) => bytes(`${keep}/new/${n}`) === `edit of ${n}\n`);
const saveNamed = (text) => /`([^`]*mkdir -- [^`]*diff --name-only[^`]*)`/.exec(text)?.[1];
/** The manager's save command, run at the worktree's root as written. */
const runSave = (wt, text, keep) => {
  const save = saveNamed(text);
  return save ? bash(wt, save.replaceAll("<new folder>", "new"), { LOOM_PROJECT_WORK_DIR: keep }) : { status: 99, stderr: "no command" };
};
// The text says any message means stop, so a run that worked says nothing at all.
const quietly = (ran) => ran.status === 0 && ran.stderr === "";

// The save command says nothing on an ordinary repository: converted line ends, nothing but deletions, a submodule.
{
  const s = await setup({ seed: (repo) => { commit(repo, "lf.txt", "seed\n"); f.seedSubmodule(repo); } });
  git(s.wt, "config core.autocrlf true");
  put(s.wt, "lf.txt", "edit\n");
  git(s.wt, `clone -q "${path.join(s.repo, "sub")}" sub`);
  put(s.wt, "sub/s.txt", "changed inside\n");
  check("(save) the submodule shows as changed", git(s.wt, "status --porcelain").includes(" sub"));
  const text = look.SAVE_ALL_STEP, keep = newDir();
  const ran = runSave(s.wt, text, keep);
  check(`(save) line ends and a changed submodule: no message: ${ran.stderr}`, quietly(ran) && bytes(`${keep}/new/lf.txt`) === "edit\n");
  // Without `cp -n` the guard is the folder itself: a second run into it stops before it copies.
  check("(save) `cp` is not told -n, whose warning on coreutils 9.4 would read as a failure", !/\bcp [^|`]*-n\b/.test(text));
  put(s.wt, "lf.txt", "later edit\n");
  const twice = runSave(s.wt, text, keep);
  check(`(save) a folder that exists is refused, its copy untouched: ${twice.stderr.trim()}`, twice.status !== 0 && twice.stderr !== "" && bytes(`${keep}/new/lf.txt`) === "edit\n");
  git(s.wt, "checkout -q -- lf.txt"); git(s.wt, "-C sub checkout -q -- s.txt"); fs.rmSync(path.join(s.wt, "lf.txt"));
  const none = runSave(s.wt, text, newDir());
  check(`(save) every change a deletion: no message: ${none.stderr}`, quietly(none));
  // Where `git diff` fails, the empty copy must not end as a success.
  const failed = runSave(mkdtempManaged("lm-norepo-"), text, newDir());
  check(`(save) a failing git diff ends with an error code (${failed.status})`, failed.status !== 0 && failed.status !== 99);
}
{ // a tracked edited file nobody can type, HEAD away: the manager's way leads out
  const s = await detachedByHand(["n\u200b.txt", "ok.txt"]);
  const first = await start(s);
  check("(unseen, tracked) not copied, and no checkout for the worker", /NOT COPIED/.test(first.prompt) && !checkoutNamed(first.prompt));
  const keep = newDir(), checkout = checkoutNamed(first.manager);
  const ran = runSave(s.wt, first.manager, keep);
  // The file the checkout writes is settled first, as the text says: its copy exists.
  if (quietly(ran) && checkout) { git(s.wt, "checkout -q -- w.txt"); bash(s.wt, checkout); }
  const second = await start(s);
  check("(unseen, tracked) after save, checkout and a new start the card is out, both edits kept", checkout !== undefined && !/NOT COPIED/.test(second.prompt) && allCopied(keep, ["n\u200b.txt", "ok.txt"]));
}
{ // exactly 100 files at risk are listed; 101 are not
  for (const count of [100, 101]) {
    const files = names(count);
    const away = look.awayFromBranchTexts({ branch: "loom/x", unheld: [], changed: files }, "wt");
    const onlyReset = look.awayFromBranchTexts({ branch: "loom/x", unheld: [], changed: [], atRisk: files }, "wt");
    const own = ownWorkTexts({ changes: [], ownWork: files, stepsLeft: true });
    const whole = count === 100;
    check(`(${count}, only Loom's reset) the checkout is named and nothing is copied`, checkoutNamed(onlyReset.forWorker) !== undefined && !/COPY/.test(onlyReset.forWorker));
    check(`(${count}, by hand) ${whole ? "listed" : "not listed"}, no checkout for the worker`, checkoutNamed(away.forWorker) === undefined && (typedOn(away.forWorker, files.at(-1)) !== undefined) === whole);
    check(`(${count}, own work) ${whole ? "listed" : "not listed"}`, (typedOn(own.forWorker, files.at(-1)) !== undefined) === whole);
  }
}
{ // how to copy and what to do after stand before the list
  const files = names(100);
  const texts = [
    ["settle", look.awayFromBranchTexts({ branch: "loom/x", unheld: [], changed: files }, "wt").forWorker],
    ["own work", ownWorkTexts({ changes: [], ownWork: files, stepsLeft: true }).forWorker],
  ];
  for (const [label, text] of texts) {
    const list = text.indexOf('- "f000.txt"');
    check(`(${label}) the rule and the report come before the list`, list > 0 && text.indexOf("To COPY a name") > 0 && text.indexOf("To COPY a name") < list && text.indexOf("status blocked") > 0 && text.indexOf("status blocked") < list);
  }
}
{ // what a reader can run to see a name that cannot be seen
  const dir = mkdtempManaged("lm-ls-");
  for (const c of ["\u2800", "\u00a0", "\ufe0f", "\u200b"]) put(dir, `a${c}b`, "");
  const said = look.managerStepsText({ found: { link: [], move: ["a\u200bb"], rmdir: [], assume: [], skip: [], leave: [] } }, "wt");
  const command = /`(ls [^`]+)`/.exec(said)?.[1];
  const shown = command ? bash(dir, command).stdout.trim().split("\n") : [];
  check("(ls) the named command shows each such name apart and visibly", shown.length === 4 && new Set(shown).size === 4 && shown.every((l) => /^a[\x21-\x7e ]+b$/.test(l) && l !== "a b"));
}

{ // the checkout writes one of two edited files: both are named, and both survive
  const s = await setup({ ahead: false, seed: (repo) => { commit(repo, "x.txt", "seed\n"); commit(repo, "y.txt", "seed\n"); } });
  commit(s.repo, "x.txt", "main x\n");
  git(s.wt, "checkout -q --detach main");
  for (const n of ["x.txt", "y.txt"]) put(s.wt, n, `edit of ${n}\n`);
  const { prompt, manager } = await start(s);
  check("(x and y) the worker is told both", typedOn(prompt, "x.txt") === "'x.txt'" && typedOn(prompt, "y.txt") === "'y.txt'");
  check("(x and y) and so is the manager", manager.includes('"x.txt"') && manager.includes('"y.txt"'));
  check("(x and y) no checkout is named", !checkoutNamed(prompt));
  const keep = newDir();
  for (const n of ["x.txt", "y.txt"]) if (typedOn(prompt, n)) followHow(s.wt, prompt, "cp", n, keep, typedOn(prompt, n));
  // What the manager does next: settle the file in the way, go back to the branch, start again.
  git(s.wt, "checkout -q -- x.txt"); git(s.wt, `checkout -q ${s.branch}`);
  await start(s);
  check("(x and y) after the second start both edits are kept", allCopied(keep, ["x.txt", "y.txt"]));
}
// Only Loom's own reset discards: the worker is asked for the checkout alone, and the next start saves every edit.
for (const files of [names(25), [...names(100), "z\u200b.txt"]]) {
  const s = await detached(files);
  const { prompt } = await start(s);
  const checkout = checkoutNamed(prompt);
  check(`(${files.length}, only Loom's reset) checkout named, nothing to copy`, checkout !== undefined && !/COPY|cp -n/.test(prompt));
  if (checkout) bash(s.wt, checkout);
  const next = await start(s);
  check(`(${files.length}, only Loom's reset) after the next start every edit is in Loom's copy`, loomHolds(next.r, files));
}
{ // 25 files by hand: all named to both
  const files = names(25);
  const s = await detachedByHand(files);
  const { prompt, manager } = await start(s);
  check("(25) every file is named to the worker", files.every((n) => typedOn(prompt, n) === quoted(n)));
  check("(25) and to the manager", files.every((n) => manager.includes(`"${n}"`)));
  const keep = newDir();
  for (const n of files) if (typedOn(prompt, n)) followHow(s.wt, prompt, "cp", n, keep, typedOn(prompt, n));
  check("(25) every edit is in the new folder", allCopied(keep, files));
}
{ // 101 files by hand: no checkout for the worker; the manager's text is followed to its end
  const files = [...names(100), "z\u200b.txt"];
  const s = await detachedByHand(files);
  const { prompt, manager } = await start(s);
  check("(101) the worker gets no checkout and copies nothing by guess", !checkoutNamed(prompt) && !/cp -n/.test(prompt) && /leave everything/i.test(prompt) && /status blocked/.test(prompt));
  check("(101) the manager gets the number", /\b102\b/.test(manager)); // the 101 and `w.txt`
  const save = saveNamed(manager), checkout = checkoutNamed(manager);
  check("(101) the manager is told what a refused checkout means", /if git refuses because of an edited file, settle that file first, its copy exists/.test(manager));
  const keep = newDir();
  const saved = save ? bash(s.wt, save.replaceAll("<new folder>", "new"), { LOOM_PROJECT_WORK_DIR: keep }) : { status: 99, stderr: "" };
  check(`(101) the save command runs without a message: ${saved.stderr}`, quietly(saved));
  check("(101) every edit is in the new folder, byte for byte", allCopied(keep, files));
  if (saved.status === 0 && checkout) { git(s.wt, "checkout -q -- w.txt"); bash(s.wt, checkout); }
  await start(s);
  check("(101) after the checkout and the next start every edit is still kept", checkout !== undefined && allCopied(keep, files));
}
{ // the settle and own-work texts: complete too
  const files = names(21);
  const away = look.awayFromBranchTexts({ branch: "loom/x", unheld: [], changed: files }, "wt");
  const own = ownWorkTexts({ changes: [], ownWork: files, stepsLeft: true });
  for (const [label, texts] of [["settle", away], ["own work", own]]) {
    check(`(${label}, 21) every file is named to the worker`, files.every((n) => typedOn(texts.forWorker, n) === quoted(n)));
    check(`(${label}, 21) every file is named to the manager, with the number`, files.every((n) => texts.forManager.includes(`"${n}"`)) && /\b21\b/.test(texts.forManager));
  }
  const many = ownWorkTexts({ changes: [], ownWork: names(101), stepsLeft: true });
  check("(own work, 101) the worker copies nothing, the manager saves all first", !/cp -n/.test(many.forWorker) && /\b101\b/.test(many.forManager) && saveNamed(many.forManager) !== undefined);
}
{ // unseen names beyond 20, to the manager
  const unseen = names(25, "u\u200b");
  const away = look.awayFromBranchTexts({ branch: "loom/x", unheld: [], changed: unseen }, "wt");
  check("(25 unseen) all are named as not copied", unseen.every((n) => away.forManager.includes(`"${n.replace("\u200b", "\\u200b")}"`)) && /NOT copied/.test(away.forManager));
  check("(25 unseen) the manager is told what to do next", /file manager/.test(away.forManager) && /`ls -1 \| cat -v`/.test(away.forManager));
  const found = (over) => ({ found: { link: [], move: [], rmdir: [], assume: [], skip: [], leave: [], ...over } });
  for (const [label, over] of [["no command", { move: unseen }], ["to be left", { leave: names(25) }]]) {
    const text = look.managerStepsText(found(over), "wt");
    check(`(25 ${label}) no reset while more are not shown`, /do not reset while more are not shown; a new start shows the next ones/i.test(text));
  }
  check("(25 unseen) with the number and what to do", /\(25\)/.test(look.managerStepsText(found({ move: unseen }), "wt")) && /`ls -1 \| cat -v`/.test(look.managerStepsText(found({ move: unseen }), "wt")));
  const above = look.safeStepsText(found({ rmdir: ["a", "a/x\u200b"] }));
  check("(rmdir) no folder above a name without a command", !above.includes("rmdir -- 'a'"));
}
{ // a half merge: main's files and the files left behind are whole
  const paths = names(21);
  const { why, remedy } = preflight.describeForwardBlock({ cause: "half-merged", paths, fromMain: paths });
  check("(half merge, 21) every file is named", paths.every((n) => why.includes(`\`${n}\``) && remedy.includes(`'${n}'`)));
  const many = preflight.describeForwardBlock({ cause: "half-merged", paths: names(101), fromMain: names(101) });
  check("(half merge, 101) only the shown ones are discarded", /discard only the names shown; for the rest report blocked/i.test(many.remedy));
  for (const [label, over] of [["paths", { paths: names(101), fromMain: ["a"] }], ["main's files", { paths: ["a"], fromMain: names(101) }]]) {
    const { remedy: one } = preflight.describeForwardBlock({ cause: "half-merged", ...over });
    check(`(half merge, 101 ${label} alone) says the same`, /discard only the names shown; for the rest report blocked/i.test(one));
  }
}
{ // links beyond the cut: the folder holding them is not listed to move
  const s = await setup();
  const outside = mkdtempManaged("lm-out-");
  ignore(s, "dir");
  put(s.wt, "dir/draft.txt", "d\n");
  for (let i = 0; i < 25; i++) fs.symlinkSync(outside, path.join(s.wt, "dir", `l${i + 10}`), "junction");
  ignore(s, "loose.txt");
  put(s.wt, "loose.txt", "d\n");
  commit(s.repo, "dir", "main\n");
  commit(s.repo, "loose.txt", "main\n");
  const { prompt } = await start(s);
  check("(links cut) not all links are shown", /MORE ARE NOT SHOWN/.test(prompt) && !prompt.includes('- "dir/l34"'));
  check("(links cut) the folder is not listed to move", !t.sections(prompt).move.includes("dir"));
  check("(links cut) a loose file beside them still is", t.sections(prompt).move.includes("loose.txt"));
  for (const name of t.sections(prompt).link) bash(s.wt, readyOn(prompt, name) ?? "false");
  const later = await start(s);
  check("(links cut) the folder is listed at a later start", t.sections(later.prompt).move.includes("dir"));
}

// The check after a copy really runs, also on a name with a leading dash.
{
  const s = await setup();
  const keep = newDir();
  put(s.wt, "-dash.md", "draft\n");
  const { COPY_HOW } = await import("../dist/git/shell-name.js");
  const ran = followHow(s.wt, COPY_HOW, "cp", "-dash.md", keep);
  check(`(dash) mkdir, cp and cmp all run: ${ran.stderr}`, ran.status === 0 && bytes(`${keep}/new/-dash.md`) === "draft\n");
}
// An existing file at the destination is never overwritten.
for (const verb of ["mv", "cp"]) {
  const s = await setup();
  const keep = newDir();
  put(s.wt, "d/n.md", "draft\n"); put(`${keep}/new`, "d/n.md", "OTHER\n");
  const how = await import("../dist/git/shell-name.js");
  const ran = followHow(s.wt, verb === "mv" ? how.MOVE_HOW : how.COPY_HOW, verb, "d/n.md", keep);
  check(`(existing, ${verb}) both files keep their bytes`, ran.status !== 99 && bytes(`${keep}/new/d/n.md`) === "OTHER\n" && bytes(path.join(s.wt, "d/n.md")) === "draft\n");
  if (verb === "cp") check("(existing, cp) the check says the copy differs", ran.status === 1);
}
// A work folder with a space, and on Windows with backslashes.
{
  const s = await setup();
  const keep = path.join(mkdtempManaged("lm-keep-"), "my keep");
  fs.mkdirSync(keep);
  put(s.wt, "a b/n.md", "draft\n");
  const { MOVE_HOW } = await import("../dist/git/shell-name.js");
  const before = snapshot(s.wt);
  const ran = followHow(s.wt, MOVE_HOW, "mv", "a b/n.md", keep);
  check(`(work dir ${JSON.stringify(keep.slice(-12))}) moved there, nothing in the worktree but that: ${ran.stderr}`, bytes(path.join(keep, "new", "a b", "n.md")) === "draft\n" && JSON.stringify(changed(before, snapshot(s.wt))) === JSON.stringify(["a b/n.md"]));
}
// A tracked link changed on purpose, as createWorktree finds it. It needs a real symlink.
{
  let made = null;
  try {
    made = await setup({ seed: (repo) => {
      put(repo, "t1", "1\n"); put(repo, "t2", "2\n"); fs.symlinkSync("t1", path.join(repo, "ln"), "file");
      git(repo, "config core.symlinks true"); git(repo, "add t1 t2 ln"); git(repo, "commit -qm ln");
    } });
  } catch (e) { if (e.code !== "EPERM") throw e; }
  if (!made) console.log("SKIP  (retargeted link, real) no symlinks here; Linux covers it");
  else {
    fs.rmSync(path.join(made.wt, "ln")); fs.symlinkSync("t2", path.join(made.wt, "ln"), "file");
    // The link goes first: writing `ln` through it would change `t1` and leave nothing to commit.
    fs.rmSync(path.join(made.repo, "ln")); commit(made.repo, "ln", "main\n");
    const { prompt } = await start(made);
    check("(retargeted link, real) may be committed by name", /^- "ln" -> [^\n]*commit that one path by name/m.test(prompt));
  }
}
process.exit(f.failureCount() > 0 ? 1 : 0);
