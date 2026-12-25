// Card a9af877c: the start texts, followed literally in Git Bash, for names with a single quote or a character that
// cannot be seen, for moves and copies, for an unread HEAD and for a link changed on purpose. Files byte for byte.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-flc-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const t = await import("./_follow-start-text.mjs");
const b = await import("./_follow-bash.mjs");
const { canonicalGit } = await import("../dist/git/bounded.js");
const preflight = await import("../dist/git/forward-preflight.js");
const { inProgressOpRemedy, ...opModule } = await import("../dist/git/in-progress-op.js");
const { dirtyRemedy } = await import("../dist/git/dirty-paths.js");
const { ownWorkTexts } = await import("../dist/git/reuse-operation.js");
const look = await import("../dist/git/reuse-look.js");
const shell = await import("../dist/git/shell-name.js");
const { check, git, put, commit, ignore, setup } = f;
const { bash, snapshot, changed, quoted, followHow, typedOn, readyOn } = b;

const said = (prompt) => prompt.split("KICKOFF")[0];
const start = async (s) => { const r = await f.reuse(s); return { r, prompt: said(t.promptFor(s, r)), manager: r.unprotected?.forManager ?? "" }; };
const newDir = () => mkdtempManaged("lm-keep-").replace(/\\/g, "/");
const bytes = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };
/** Commit `files` (name → body) on main in one commit; no shell sees a name. */
const mainAdds = (s, files) => {
  for (const [name, body] of Object.entries(files)) put(s.repo, name, body);
  spawnSync("git", ["--literal-pathspecs", "add", "-f", "--", ...Object.keys(files)], { cwd: s.repo });
  git(s.repo, "commit -qm main");
};
const marked = (s) => spawnSync("git", ["ls-files", "-v", "-z"], { cwd: s.wt, encoding: "utf8" }).stdout.split("\0").filter((l) => /^[a-zS] /.test(l)).map((l) => l.slice(2));
/** A repo seeding `names` as tracked files, each then marked assume-unchanged in the worktree and edited. */
async function hiddenEdits(names, opts = {}) {
  const s = await setup({ ...opts, seed: (repo) => { for (const n of names) put(repo, n, "seed\n"); spawnSync("git", ["--literal-pathspecs", "add", "--", ...names], { cwd: repo }); git(repo, "commit -qm names"); } });
  for (const n of names) { spawnSync("git", ["--literal-pathspecs", "update-index", "--assume-unchanged", "--", n], { cwd: s.wt }); put(s.wt, n, `edit of ${n}\n`); }
  put(s.wt, "w.txt", "x\n");
  return s;
}
const COPY_HEADING = /^COPY .*--no-assume-unchanged/m;

// A single quote gets its command, written '\''.
{ // the dirty list: commit by name, then the next start is clean
  const s = await setup();
  put(s.wt, "it's.md", "draft\n");
  const { prompt } = await start(s);
  check("(apostrophe, dirty) the text says how a single quote is written", prompt.includes("`'\\''`"));
  if (prompt.includes("`'\\''`")) {
    bash(s.wt, `MSYS_NO_PATHCONV=1 git --literal-pathspecs add -- ${quoted("it's.md")} && git --literal-pathspecs commit -qm mine -- ${quoted("it's.md")}`);
  }
  const second = await start(s);
  check("(apostrophe, dirty) the second start lists nothing, and the file holds its bytes", !second.r.reusedDirtyWorktree && bytes(path.join(s.wt, "it's.md")) === "draft\n" && git(s.wt, "status --porcelain") === "");
}
{ // in the way: moved as the MOVE sentence says, then the next start merges
  const s = await setup();
  const name = "d'x/it's.md";
  ignore(s, "d*"); put(s.wt, name, "draft\n"); mainAdds(s, { [name]: "main\n" });
  const { prompt } = await start(s);
  const keep = newDir(), before = snapshot(s.wt), typed = typedOn(prompt, name);
  check("(apostrophe, in the way) the line gives the name to type", typed === quoted(name));
  if (typed) followHow(s.wt, prompt, "mv", name, keep, typed);
  check("(apostrophe, in the way) exactly that file goes, byte for byte", JSON.stringify(changed(before, snapshot(s.wt))) === JSON.stringify([name]) && bytes(`${keep}/new/${name}`) === "draft\n");
  const second = await start(s);
  check("(apostrophe, in the way) the second start has merged main", !t.isSafeOnly(second.prompt) && bytes(path.join(s.wt, name)) === "main\n");
}
{ // to copy: copied as the COPY sentence says, then the ready command on its line
  const name = "it's.md";
  const s = await hiddenEdits([name]);
  const { prompt } = await start(s);
  const keep = newDir(), ready = readyOn(prompt, name);
  check("(apostrophe, to copy) the line has a command", ready?.endsWith(`-- ${quoted(name)}`) === true);
  followHow(s.wt, prompt, "cp", name, keep);
  check("(apostrophe, to copy) the copy holds the edit", bytes(`${keep}/new/${name}`) === `edit of ${name}\n`);
  if (ready) bash(s.wt, ready);
  check("(apostrophe, to copy) the mark is gone and the file is as it was", marked(s).length === 0 && bytes(path.join(s.wt, name)) === `edit of ${name}\n`);
  const second = await start(s);
  check("(apostrophe, to copy) the second start has no hidden edit left", !COPY_HEADING.test(second.prompt));
}
{ // a checkout that writes an edited file: the copy first, by hand, and no checkout for the worker
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "seed.txt", "s\n") });
  commit(s.repo, "seed.txt", "main\n");
  git(s.wt, "checkout -q --detach main");
  put(s.wt, "seed.txt", "edit\n");
  put(s.wt, "it's.md", "draft\n"); spawnSync("git", ["add", "--", "it's.md"], { cwd: s.wt });
  const { prompt } = await start(s);
  check("(apostrophe, away, by hand) the file has its form and no checkout is named", !prompt.includes(`checkout '${s.branch}' --`) && typedOn(prompt, "it's.md") === quoted("it's.md"));
}
{ // the checkout path: nothing to copy, and the next start saves the file
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "seed.txt", "s\n") });
  git(s.wt, "checkout -q --detach");
  put(s.wt, "it's.md", "draft\n"); spawnSync("git", ["add", "--", "it's.md"], { cwd: s.wt });
  const { prompt } = await start(s);
  bash(s.wt, `git checkout -q '${s.branch}' --`);
  const next = await f.reuse(s);
  check("(apostrophe, away) after the checkout the next start saves it", !!next.discardedOnRecut?.copy && bytes(path.join(next.discardedOnRecut.copy, "files", "it's.md")) === "draft\n");
  check("(apostrophe, away) the branch checkout is named", prompt.includes(`checkout '${s.branch}' --`));
}
for (const name of ["a\u2800b", "a\uFE0Fb", "a\u180Eb", "a\u3164b", "a\u{E0041}b", "a\u034Fb"]) {
  check(`(helper ${JSON.stringify(name)}) cannot be seen: no command`, shell.bashName(name) === null);
}
check("(helper) a single quote is written '\\''", shell.bashName("it's") === "'it'\\''s'" && bash(b.scripts, `printf %s ${shell.bashName("it's '$x")}`).stdout === "it's '$x");

// Names without a command go to the manager: last, counted apart, never in the 20 places.
{
  const s = await setup();
  const files = { "zz.txt": "main\n" };
  for (let i = 10; i < 31; i++) files[`u\u200b${i}.txt`] = "main\n";
  ignore(s, "u*", "zz.txt");
  for (const n of Object.keys(files)) put(s.wt, n, "draft\n");
  mainAdds(s, files);
  const { prompt, manager } = await start(s);
  check("(21 before zz) zz.txt is listed to move", typedOn(prompt, "zz.txt") === "'zz.txt'");
  check("(21 before zz) the others are counted apart, after it", /for these names \(21\)/.test(prompt) && prompt.indexOf("for these names (21)") > prompt.indexOf('- "zz.txt"') && /MORE, not shown|AND 1 MORE/.test(prompt));
  check("(21 before zz) the manager decides them, with their own count", /To be decided by you, no command can be given \(21\)/.test(manager) && manager.includes('"zz.txt"'));
}
{ // an invisible character beside the neighbour that has the visible form
  const s = await setup();
  ignore(s, "n*");
  put(s.wt, "n\uFE0F.md", "hidden-char\n"); put(s.wt, "n.md", "plain\n"); put(s.wt, "n\u{E0041}.md", "tag\n");
  mainAdds(s, { "n\uFE0F.md": "main\n", "n.md": "main\n", "n\u{E0041}.md": "main\n" });
  const { prompt, manager } = await start(s);
  for (const [label, text] of [["worker", prompt], ["manager", manager]]) {
    check(`(invisible, ${label}) each is shown escaped, so none reads as its neighbour`, text.includes('"n\\ufe0f.md"') && text.includes('"n\\u{e0041}.md"') && text.split('"n.md"').length === 2);
  }
  check("(invisible) and the text says why", /cannot be seen/.test(manager));
  const keep = newDir(), before = snapshot(s.wt), typed = typedOn(prompt, "n.md");
  if (typed) followHow(s.wt, prompt, "mv", "n.md", keep, typed);
  check("(invisible) moving the neighbour moves only it", JSON.stringify(changed(before, snapshot(s.wt))) === JSON.stringify(["n.md"]) && bytes(`${keep}/new/n.md`) === "plain\n");
}
{ // kept kind and target; no folder above is listed to move
  const s = await setup();
  const outside = mkdtempManaged("lm-out-"); put(outside, "o.txt", "OUT\n");
  ignore(s, "dir");
  put(s.wt, "dir/draft.txt", "d\n");
  fs.symlinkSync(outside, path.join(s.wt, "dir", "l\u200b"), "junction");
  mainAdds(s, { dir: "main\n" });
  const { prompt, manager } = await start(s);
  const moves = t.sections(prompt).move;
  check("(kind) the link keeps its kind and target", /"dir\/l\\u200b" \(a link -> "[^"]*lm-out-/.test(prompt) && /"dir\/l\\u200b" \(a link -> "[^"]*lm-out-/.test(manager));
  check("(kind) no ready command for it", !/: run `rm --/.test(prompt));
  check("(kind) the folder above it is not listed to move", !moves.includes("dir"));
  check("(kind) and is named to the manager", /"dir" \(a draft; holds a name that gets no command/.test(manager));
}
{ // a hidden edit and an empty folder without a command keep their kind
  const s = await hiddenEdits(["h\u200b.txt", "r\u200b.txt"]);
  fs.rmSync(path.join(s.wt, "r\u200b.txt")); fs.mkdirSync(path.join(s.wt, "r\u200b.txt"));
  const { prompt, manager } = await start(s);
  check("(kind) a hidden edit, not copied", /"h\\u200b\.txt" \(a hidden edit, NOT copied/.test(prompt) && /"h\\u200b\.txt" \(a hidden edit, NOT copied/.test(manager));
  check("(kind) an empty folder", /"r\\u200b\.txt" \(an empty folder/.test(manager) && !/: run `(rmdir|MSYS_NO_PATHCONV)/.test(prompt));
}

// A file with no command is named as NOT COPIED, to both.
{
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "seed.txt", "s\n") });
  commit(s.repo, "seed.txt", "main\n");
  git(s.wt, "checkout -q --detach main");
  put(s.wt, "seed.txt", "edit\n"); // the checkout would write it, so the copy is made by hand
  for (const n of ["ok.txt", "n\u200b.txt"]) { put(s.wt, n, "draft\n"); spawnSync("git", ["add", "--", n], { cwd: s.wt }); }
  const { prompt, manager } = await start(s);
  check("(not copied, away) the worker is told and reports it", /NOT COPIED[^\n]*\n?[^\n]*"n\\u200b\.txt"/.test(prompt) && /report/.test(prompt));
  check("(not copied, away) the manager is told what a checkout loses", /NOT copied: "n\\u200b\.txt"/.test(manager) && /checkout or reset loses exactly those/.test(manager));
  check("(not copied, away) no checkout is named", !/checkout '?loom\//.test(prompt));
}
{
  const own = ownWorkTexts({ changes: [], ownWork: ["n\u200b.txt", "ok.txt"], stepsLeft: true });
  check("(not copied, operation) the worker", /NOT COPIED[^\n]*\n?[^\n]*"n\\u200b\.txt"/.test(own.forWorker) && typedOn(own.forWorker, "ok.txt") === "'ok.txt'");
  check("(not copied, operation) the manager", /NOT copied: "n\\u200b\.txt"/.test(own.forManager) && /checkout or reset loses exactly those/.test(own.forManager));
}

// An unread HEAD is said, with no command: on the re-attach path and beside an open operation.
const unread = (s) => (p, ms) => {
  const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo);
  return { raw: (a) => (a.join(" ") === "symbolic-ref -q HEAD" ? Promise.reject(new Error("fatal: HEAD unreadable here")) : real.raw(a)) };
};
const COMMAND = /`(MSYS_NO_PATHCONV=1 )?(git (?!status`)|mv |cp |rm |mkdir |rmdir )/;
const bothUnread = async (label, s) => {
  const r = await f.createWorktree(s.repo, "pFWD", s.task, f.noProvision, undefined, undefined, { gitFactory: unread(s) });
  const prompt = said(t.promptFor(s, r)), manager = r.unprotected?.forManager ?? "";
  check(`(${label}) the worker is told the look could not be made, with no command`, /could not look/.test(prompt) && !COMMAND.test(prompt) && !prompt.includes("merge.directoryRenames"));
  check(`(${label}) and so is the manager, with no command`, /could not look/.test(manager) && !COMMAND.test(manager) && !manager.includes("merge.directoryRenames"));
  return r;
};
for (const behind of [true, false]) {
  const s = await setup();
  if (behind) commit(s.repo, "b.txt", "main b\n");
  git(s.repo, `worktree remove --force "${s.wt}"`);
  await bothUnread(`re-attach, ${behind ? "behind" : "not behind"}`, s);
}
{
  const s = await setup({ ahead: false });
  commit(s.wt, "a.txt", "own a\n"); commit(s.repo, "a.txt", "main a\n");
  t.run(s.wt, "merge", "main");
  const r = await bothUnread("open operation", s);
  const warning = opModule.openOpWarning?.(r.inProgress, s.wt, r.unprotected) ?? "";
  check("(open operation) the manager's spawn warning names no command either", warning !== "" && !COMMAND.test(warning));
}

// A listed path reaches git as it is: Git Bash rewrites `@/x` and `a=/b` without MSYS_NO_PATHCONV=1.
{
  const names = ["@/components/x.tsx", "a=/b.txt"];
  const s = await hiddenEdits(names);
  const { prompt } = await start(s);
  for (const name of names) {
    const ready = readyOn(prompt, name);
    if (ready) bash(s.wt, ready);
    check(`(msys ${name}) the mark is really gone, the file as it was`, !marked(s).includes(name) && bytes(path.join(s.wt, name)) === `edit of ${name}\n`);
  }
}

// A tracked link changed on purpose is visible work: the text says it may be committed by name.
{
  const s = await setup({ seed: (repo) => {
    git(repo, "config core.symlinks false");
    fs.writeFileSync(path.join(repo, ".git", "link-text"), "elsewhere");
    git(repo, `update-index --add --cacheinfo 120000,${git(repo, "hash-object -w .git/link-text")},ln`);
    git(repo, "commit -qm link"); git(repo, "checkout -q -- ln");
  } });
  fs.rmSync(path.join(s.wt, "ln"));
  fs.symlinkSync(mkdtempManaged("lm-out-"), path.join(s.wt, "ln"), "junction"); // no file symlinks without rights here
  const raw = async (args) => spawnSync("git", args, { cwd: s.wt, encoding: "utf8" }).stdout;
  const lookAt = (mayCommit) => look.lookForUnprotected({
    worktreePath: s.wt, raw, submoduleRaw: () => raw, status: [{ status: " M", path: "ln", untracked: false }],
    changes: [{ path: "ln", oldMode: "120000", newMode: "120000" }], merging: false, loomOwned: () => false, mayCommit,
  });
  const text = look.safeStepsText(await lookAt(true));
  const byName = /^- "ln" -> [^\n]*on purpose[^\n]*do NOT remove it[^\n]*commit that one path by name/m;
  check("(retargeted link) it may be committed by name", byName.test(text));
  check("(retargeted link) not beside an open operation or away from the branch", !byName.test(look.safeStepsText(await lookAt(false))));
}

// Every text that asks for a move or a copy carries the sentence, once.
{
  const count = (text, word) => text.split(`To ${word} a name`).length - 1;
  const found = (over) => ({ found: { link: [], move: [], rmdir: [], assume: [], skip: [], leave: [], ...over } });
  const all = found({ link: ["l"], move: ["m", "n"], rmdir: ["r"], assume: ["a", "c"], skip: ["s"], leave: ["x"] });
  const block = (cause, kinds) => preflight.describeForwardBlock({ cause, kinds, paths: ["p"], detail: "d", fromMain: [] }).remedy;
  const op = (name) => inProgressOpRemedy({ state: "in-progress", ops: [name] });
  const own = ownWorkTexts({ changes: [], ownWork: ["w"], stepsLeft: true });
  const away = look.awayFromBranchTexts({ branch: "loom/x", unheld: [], changed: ["w"] }, "wt");
  const awayClean = look.awayFromBranchTexts({ branch: "loom/x", unheld: [], changed: [], atRisk: ["w"] }, "wt");
  const texts = [
    // [label, text, asks a move, asks a copy]
    ["safe steps", look.safeStepsText(all), 1, 1],
    ["manager steps", look.managerStepsText(all, "wt"), 0, 0],
    ["manager, unread", look.managerStepsText({ ...found({}), unread: "u" }, "wt"), 0, 1],
    ["uncommitted", block("uncommitted"), 1, 0],
    ["assume-unchanged", block("assume-unchanged"), 1, 1],
    ["skip-worktree", block("skip-worktree"), 1, 1],
    ["in the way, all kinds", block("in-the-way", ["modified", "link", "untracked", "nested-repo", "empty-folder"]), 1, 1],
    ["half-merged", block("half-merged"), 1, 0],
    ["not aborted", block("not-aborted"), 0, 1],
    ["unchecked paths", dirtyRemedy({ plain: [], submodules: [], unchecked: ["p"] }), 1, 0],
    ...["merge", "rebase", "cherry-pick", "revert", "sequencer"].map((n) => [n, op(n), 0, 1]),
    ["own work", own.forWorker, 0, 1],
    ["away, changed", away.forWorker, 0, 1],
    ["away, at risk", awayClean.forWorker, 0, 0],
    ["manager's abort warning", opModule.openOpWarning?.({ state: "in-progress", ops: ["merge"] }, "wt") ?? "", 0, 1],
  ];
  for (const [label, text, move, copy] of texts) {
    check(`(sentences) ${label}: move ${move}, copy ${copy}`, count(text, "MOVE") === move && count(text, "COPY") === copy);
  }
}
// A detached HEAD: the local branches that hold its commits are named when neither the card's branch nor main does.
for (const [label, ahead, at] of [["another branch's tip", false, "kept"], ["below it, on a branch with its own commit", true, "kept~1"]]) {
  const s = await setup({ ahead });
  git(s.wt, "checkout -q --detach");
  commit(s.wt, "o1.txt", "one\n"); commit(s.wt, "o2.txt", "two\n");
  git(s.wt, "branch kept HEAD"); git(s.wt, "branch kept-too HEAD");
  git(s.wt, `checkout -q --detach ${at}`);
  const count = at === "kept" ? 2 : 1;
  const { prompt, manager } = await start(s);
  for (const [who, text] of [["worker", prompt], ["manager", manager]]) {
    check(`(held elsewhere, ${label}) the ${who} is given the count and both branches`,
      text.includes(`HEAD is at ${count} commit(s) that neither \`${s.branch}\` nor main holds; they are held by \`kept\`, \`kept-too\``));
  }
  check(`(held elsewhere, ${label}) the checkout is still named`, prompt.includes(`checkout '${s.branch}' --`));
}
{ // detached where main holds everything: no branch is named
  const s = await setup({ ahead: false });
  commit(s.repo, "b.txt", "main b\n");
  git(s.wt, "checkout -q --detach main");
  const { prompt, manager } = await start(s);
  check("(held by main) no branch is named", !/they are held by/.test(prompt + manager) && prompt.includes(`checkout '${s.branch}' --`));
}
process.exit(f.failureCount() > 0 ? 1 : 0);
