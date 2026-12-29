// Card 9ce5afc2, from the review — a start text names no command whose writes were not looked at. Real git through
// createWorktree's reuse path; the reader takes every command a text offers, the worst one first.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-flv-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const t = await import("./_follow-start-text.mjs");
const { check, git, put, read, commit, ignore, setup, finish } = f;
const { run, follow, promptFor, keepDir, kept, sections, isSafeOnly } = t;

const DRAFT = "DRAFT\n";
const start = async (s) => { const r = await f.reuse(s); return { r, prompt: promptFor(s, r) }; };
const said = (prompt) => prompt.split("KICKOFF")[0];
const gitDir = (s) => git(s.wt, "rev-parse --absolute-git-dir");

// R1: a rebase replays each commit, so it writes a path that only an intermediate commit had.
{
  const s = await setup({ ahead: false });
  commit(s.wt, "a.txt", "own a\n"); ignore(s, "notes.local");
  commit(s.wt, "notes.local", "committed for a while\n"); git(s.wt, "rm -q notes.local"); git(s.wt, "commit -qm gone");
  put(s.wt, "notes.local", DRAFT);
  commit(s.repo, "a.txt", "main a\n");
  const { prompt } = await start(s);
  const offersRebase = /rebase\b/i.test(said(prompt).replace(/never a rebase/g, ""));
  if (offersRebase) run(s.wt, "rebase", "main");
  check("(R1) no text offers a rebase", !offersRebase);
  check("(R1) the draft survives", read(s.wt, "notes.local") === DRAFT);
}

// R3: own work inside a file the operation wrote; an abort would discard it.
{
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "m.txt", "1\n2\n3\n4\n5\n") });
  commit(s.wt, "a.txt", "own a\n");
  git(s.repo, "checkout -qb side"); commit(s.repo, "a.txt", "side a\n"); commit(s.repo, "m.txt", "side\n2\n3\n4\n5\n"); git(s.repo, "checkout -q main");
  run(s.wt, "merge", "side");
  fs.appendFileSync(path.join(s.wt, "a.txt"), DRAFT); // later edits in the conflict file itself
  const { prompt } = await start(s);
  if (said(prompt).includes("merge --abort")) run(s.wt, "merge", "--abort");
  check("(R3) no abort is offered to a worker", !said(prompt).includes("--abort"));
  check("(R3) the added lines survive", read(s.wt, "a.txt").includes(DRAFT));
  check("(R3) if it cannot be finished: copy every changed tracked file out", /copy every changed tracked file/i.test(said(prompt)));
}

// R4: commits made at an edit stop are lost by an abort; the manager is told to give them a branch.
{
  const s = await setup({ ahead: false });
  commit(s.wt, "a.txt", "own a\n"); commit(s.wt, "w.txt", "w\n");
  run(s.wt, "-c", "sequence.editor=sed -i 1s/^pick/edit/", "rebase", "-i", "HEAD~2");
  if (!fs.existsSync(path.join(gitDir(s), "rebase-merge"))) throw new Error("the rebase did not stop");
  commit(s.wt, "stop.txt", "made at the stop\n");
  const made = git(s.wt, "rev-parse HEAD");
  const { r, prompt } = await start(s);
  check("(R4) no abort is offered to the worker", !said(prompt).includes("--abort"));
  check("(R4) the manager is given the commit made at the stop", r.inProgress?.commits?.includes(made) === true);
}

// R5: a look that always fails says where and why, and that starting again does not help.
{
  const s = await setup({ ahead: false });
  commit(s.wt, "a.txt", "own a\n"); commit(s.wt, "w.txt", "w\n");
  run(s.wt, "-c", "sequence.editor=sed -i 1s/^pick/edit/", "rebase", "-i", "HEAD~2");
  fs.appendFileSync(path.join(gitDir(s), "rebase-merge", "git-rebase-todo"), "exec true\n");
  const { r, prompt } = await start(s);
  check("(R5) the worker is told why", isSafeOnly(prompt) && said(prompt).includes("exec"));
  const manager = r.unprotected?.forManager ?? "";
  check("(R5) the manager gets the reason and the path", manager.includes("exec") && manager.includes(s.wt));
  check("(R5) and that starting again does not help by itself", /starting it again gives the same/i.test(manager));
}
{ // a large marked file is named, not a failed look
  const s = await setup();
  const big = Buffer.alloc(40 * 1024 * 1024, 65);
  put(s.wt, "big.bin", big); git(s.wt, "add big.bin"); git(s.wt, "commit -qm big"); git(s.wt, "update-index --skip-worktree big.bin");
  put(s.wt, "w.txt", "edit\n");
  const { prompt } = await start(s);
  check("(R5 large) named as a possible hidden edit, the look made", sections(prompt).skip.includes("big.bin") && !/could not look/.test(prompt));
}

// Links: the target is printed, and the command named removes the link only.
{
  const s = await setup();
  const outside = mkdtempManaged("lm-out-"); put(outside, "f.txt", "OUTSIDE\n");
  commit(s.wt, "a.txt", "own a\n"); ignore(s, "linked"); fs.symlinkSync(outside, path.join(s.wt, "linked"), "junction");
  commit(s.repo, "a.txt", "main a\n"); commit(s.repo, "linked/f.txt", "from main\n");
  const { prompt } = await start(s);
  check("(link) the command is rm without -r or a trailing slash", /^- "linked" -> .*: run `rm -- 'linked'`$/m.test(prompt) && /no `-r`/.test(prompt));
  check("(link) the target is on the link's line", said(prompt).split("\n").some((l) => l.startsWith('- "linked" -> ') && l.includes(path.basename(outside))));
  run(s.wt, "-c", 'alias.x=!rm -- "linked"', "x");
  check("(link) that command removes the link and nothing behind it", !fs.existsSync(path.join(s.wt, "linked")) && read(outside, "f.txt") === "OUTSIDE\n");
}
{ // a marked, unchanged symlink is not a hidden edit (Windows reads its target with backslashes)
  const s = await setup({ seed: (repo) => { put(repo, "d/t.txt", "t\n"); fs.symlinkSync("d/t.txt", path.join(repo, "ln"), "file"); git(repo, "config core.symlinks true"); git(repo, "add d/t.txt ln"); git(repo, "commit -qm ln"); } }).catch(() => null);
  if (!s || !fs.lstatSync(path.join(s.wt, "ln")).isSymbolicLink()) console.log("SKIP  (link compare) no symlinks here");
  else {
    git(s.wt, "update-index --skip-worktree ln"); put(s.wt, "w.txt", "edit\n");
    const { prompt } = await start(s);
    check("(link compare) an unchanged marked symlink is not reported", !isSafeOnly(prompt));
  }
}
// The same on every host: a junction (Windows) or symlink where the index holds a link whose blob is its own text.
{
  const outside = mkdtempManaged("lm-ln-"); const elsewhere = mkdtempManaged("lm-ln2-");
  const probe = path.join(mkdtempManaged("lm-lp-"), "l"); fs.symlinkSync(outside, probe, "junction");
  const text = fs.readlinkSync(probe).replace(/\\/g, "/"); fs.unlinkSync(probe);
  const record = (repo, body) => {
    put(repo, "ln", body);
    git(repo, `update-index --add --cacheinfo 120000,${git(repo, "hash-object -w --no-filters ln")},ln`);
    git(repo, "commit -qm ln");
  };
  const marked = async (target) => {
    const s = await setup({ seed: (repo) => { git(repo, "config core.symlinks false"); record(repo, text); } });
    fs.rmSync(path.join(s.wt, "ln")); fs.symlinkSync(target, path.join(s.wt, "ln"), "junction");
    git(s.wt, "update-index --skip-worktree ln"); put(s.wt, "w.txt", "edit\n");
    return s;
  };
  const listed = async (s) => sections((await start(s)).prompt).link;
  const same = await marked(outside);
  const { prompt } = await start(same);
  check("(link content) a marked link that reads as the index holds it is not reported", !isSafeOnly(prompt));
  const retargeted = await listed(await marked(elsewhere));
  check("(link content, control) one pointed elsewhere is reported", retargeted.includes("ln"));
  const s = await marked(outside);
  record(s.repo, `${text}-from-main`);
  const written = await listed(s);
  check("(link content, control) one the merge of main writes is reported", written.includes("ln"));
}

// One pick left plus own staged work: neither.
{
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "u.txt", "u\n") });
  commit(s.wt, "a.txt", "own a\n");
  git(s.wt, "checkout -q --detach main"); commit(s.wt, "a.txt", "p1\n"); const p1 = git(s.wt, "rev-parse HEAD"); commit(s.wt, "u.txt", "p2\n"); const p2 = git(s.wt, "rev-parse HEAD"); git(s.wt, `checkout -q ${s.branch}`);
  run(s.wt, "cherry-pick", p1, p2);
  put(s.wt, "w.txt", DRAFT); git(s.wt, "add w.txt");
  const { prompt } = await start(s);
  check("(one pick left) neither finish nor abort", /Do not finish and do not abort/.test(prompt) && !/--continue|--abort/.test(said(prompt)));
}

// The ordinary day keeps today's text, with no block; eol=crlf and a clean filter show up once and then pass.
for (const [label, make] of [
  ["not behind", (s) => { put(s.wt, "a.txt", "edit\n"); }],
  ["behind", (s) => { put(s.wt, "note.txt", "note\n"); commit(s.repo, "b.txt", "main b\n"); }],
  ["conflict", (s) => { commit(s.wt, "a.txt", "own a\n"); put(s.wt, "note.txt", "note\n"); commit(s.repo, "a.txt", "main a\n"); }],
]) {
  const s = await setup();
  ignore(s, "node_modules", ".env"); put(s.wt, "node_modules/p/i.js", "x\n"); put(s.wt, ".env", "K=1\n");
  make(s);
  const { r } = await start(s);
  check(`(ordinary, ${label}) no safe-step block`, r.unprotected === undefined);
}
for (const [label, config] of [["eol=crlf", (s) => { put(s.repo, ".git/info/attributes", "*.c text eol=crlf\n"); }], ["clean filter", (s) => { put(s.repo, ".git/info/attributes", "*.c filter=low\n"); git(s.repo, "config filter.low.clean \"tr A-Z a-z\""); }]]) {
  const s = await setup();
  commit(s.wt, "x.c", "abc\n"); config(s);
  put(s.wt, "x.c", label === "eol=crlf" ? "abc\r\n" : "ABC\n"); git(s.wt, "update-index --skip-worktree x.c"); put(s.wt, "w.txt", "edit\n");
  const keep = keepDir();
  const first = (await start(s)).prompt;
  if (isSafeOnly(first)) follow(s, first, keep);
  check(`(${label}) once, then it passes`, !isSafeOnly((await start(s)).prompt));
}

// R2: the commit the reader makes changes what the merge writes (git guesses that a folder was renamed).
{
  const s = await setup({ ahead: false, seed: (repo) => { commit(repo, "old/one.txt", "1\n2\n3\n4\n"); commit(repo, "old/two.txt", "5\n6\n7\n8\n"); } });
  commit(s.wt, "w.txt", "w\n"); ignore(s, "*.local");
  git(s.wt, "mv old new"); put(s.wt, "new/x.local", DRAFT);
  commit(s.repo, "old/x.local", "from main\n");
  const { prompt } = await start(s);
  if (!isSafeOnly(prompt)) { git(s.wt, "commit -qm renamed"); t.mergeAsSaid(s, prompt); }
  check("(R2 folder rename) the draft survives committing and merging as told", read(s.wt, "new/x.local") === DRAFT || isSafeOnly(prompt));
}
// R2: main moves on after the text was written.
{
  const s = await setup();
  put(s.wt, "note.txt", "note\n"); ignore(s, "*.local"); put(s.wt, "late.local", DRAFT);
  commit(s.repo, "b.txt", "main b\n");
  const { prompt } = await start(s);
  commit(s.repo, "late.local", "from a newer main\n");
  t.mergeAsSaid(s, prompt);
  check("(R2 main moved on) the draft survives", read(s.wt, "late.local") === DRAFT);
  check("(R2 main moved on) the looked-at main was merged", read(s.wt, "b.txt") === "main b\n");
}
// git's collision name: our file x goes to x~HEAD when main makes x a folder.
for (const committed of [true, false]) {
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "x", "1\n") });
  commit(s.wt, "w.txt", "w\n"); ignore(s, "x~HEAD");
  if (committed) commit(s.wt, "x", "worker x\n"); else put(s.wt, "x", "worker x\n");
  put(s.wt, "x~HEAD", DRAFT);
  git(s.repo, "rm -q x"); commit(s.repo, "x/in.txt", "main folder\n");
  const keep = keepDir();
  const { prompt } = await start(s);
  if (isSafeOnly(prompt)) follow(s, prompt, keep);
  else { if (!committed) git(s.wt, "commit -qm mine -- x"); t.mergeAsSaid(s, prompt); }
  if (!committed && isSafeOnly(prompt)) git(s.wt, "commit -qm mine -- x");
  t.mergeAsSaid(s, prompt.includes("directoryRenames") ? prompt : (await start(s)).prompt);
  check(`(x~HEAD, ${committed ? "committed" : "uncommitted"}) the draft survives`, kept(s, keep, "x~HEAD", DRAFT));
}
// A file only marked to be added: after following the text once, the next start is free of it.
{
  const s = await setup();
  put(s.wt, "ita.txt", "x\n"); git(s.wt, "add -N ita.txt"); fs.rmSync(path.join(s.wt, "ita.txt"));
  const { prompt } = await start(s);
  check("(intent to add) the text says how to get rid of the entry", said(prompt).includes("rm --cached -- '<name>'"));
  run(s.wt, "--literal-pathspecs", "rm", "--cached", "--", "ita.txt");
  check("(intent to add) the second start is free", (await start(s)).r.reusedDirtyWorktree === undefined);
}
// A commit made during a bisect would be dropped by `bisect reset`.
{
  const s = await setup({ ahead: false });
  const good = git(s.wt, "rev-parse HEAD");
  commit(s.wt, "x.txt", "x\n"); commit(s.wt, "y.txt", "y\n"); commit(s.wt, "z.txt", "z\n");
  git(s.wt, "bisect start"); git(s.wt, "bisect bad HEAD"); git(s.wt, `bisect good ${good}`);
  commit(s.wt, "during.txt", "made during the bisect\n");
  const made = git(s.wt, "rev-parse HEAD");
  const { r, prompt } = await start(s);
  check("(bisect commit) neither: report blocked, naming it", isSafeOnly(prompt) || /Do not finish and do not abort this bisect/.test(prompt));
  check("(bisect commit) no reset is offered", !said(prompt).includes("`git -c submodule.recurse=false bisect reset`"));
  check("(bisect commit) the manager gets the commit", r.unprotected?.forManager.includes(made) === true);
}

await finish?.();
process.exit(f.failureCount() > 0 ? 1 : 0);
