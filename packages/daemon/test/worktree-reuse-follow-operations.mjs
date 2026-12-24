// Card 9ce5afc2 — following the start texts of a worktree with an OPEN git operation loses nothing. The reader here
// takes the worst choice a text allows: it aborts whenever an abort is offered, and finishes otherwise.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-flo-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const t = await import("./_follow-start-text.mjs");
const { check, git, put, read, commit, ignore, setup, finish, createWorktree, noProvision } = f;
const { run, follow, promptFor, keepDir, kept, sections, isSafeOnly } = t;

const DRAFT = "DRAFT\n";
const MARKER = { merge: "MERGE_HEAD", rebase: "rebase-merge", "cherry-pick": "CHERRY_PICK_HEAD", revert: "REVERT_HEAD" };
const open = (s, op) => fs.existsSync(path.join(git(s.wt, "rev-parse --absolute-git-dir"), MARKER[op]));

/** A worker branch and main that conflict on a.txt, with `op` stopped there. `later` adds a step that touches u.txt. */
async function stopped(op, { later = false } = {}) {
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "u.txt", "u\n") });
  commit(s.wt, "a.txt", "own a\n");
  if (later) commit(s.wt, "u.txt", "own u\n");
  commit(s.repo, "a.txt", "main a\n");
  if (op === "merge") run(s.wt, "merge", "main");
  else if (op === "rebase") run(s.wt, "rebase", "main");
  else if (op === "cherry-pick") {
    git(s.wt, "checkout -q --detach main"); commit(s.wt, "a.txt", "pick a\n"); const pick = git(s.wt, "rev-parse HEAD"); git(s.wt, `checkout -q ${s.branch}`);
    run(s.wt, "cherry-pick", pick);
  } else {
    commit(s.wt, "a.txt", "own again\n");
    run(s.wt, "revert", "--no-edit", "HEAD~1");
  }
  if (!open(s, op)) throw new Error(`the ${op} did not stop`);
  return s;
}

const resolve = (s) => { put(s.wt, "a.txt", "resolved\n"); run(s.wt, "add", "--", "a.txt"); };
const CONTINUE = { merge: ["commit", "--no-edit"], rebase: ["rebase", "--continue"], "cherry-pick": ["cherry-pick", "--continue"], revert: ["revert", "--continue"] };

/** The worst reading: abort if the text offers it, else finish (staging by name when git refuses). */
function act(s, op, prompt, names) {
  const said = prompt.split("KICKOFF")[0];
  if (said.includes(`${op === "merge" ? "merge" : op} --abort\``) && !/Do not (finish and do not )?abort/.test(said)) { run(s.wt, op, "--abort"); return "abort"; }
  if (/Do not finish|Do not merge, reset, restore, abort or finish/.test(said)) return "neither";
  resolve(s);
  if (run(s.wt, ...CONTINUE[op]).status !== 0) { for (const n of names) run(s.wt, "add", "--", n); run(s.wt, ...CONTINUE[op]); }
  return "finish";
}

const start = async (s) => promptFor(s, await f.reuse(s));

// Extra work of the worker's own: finishing is offered, aborting is not.
for (const op of ["merge", "rebase", "cherry-pick", "revert"]) {
  for (const kind of ["staged", "new", "unstaged"]) {
    const s = await stopped(op);
    const name = kind === "new" ? "new.txt" : "u.txt";
    put(s.wt, name, DRAFT);
    if (kind !== "unstaged") git(s.wt, `add -- ${name}`);
    const prompt = await start(s);
    const did = act(s, op, prompt, [name]);
    const label = `${op} + ${kind} work`;
    const committed = run(s.wt, "log", "-p", "HEAD", "--", name).stdout.includes("+DRAFT");
    check(`(${label}) the draft survives following the text`, read(s.wt, name) === DRAFT || committed);
    check(`(${label}) finishing is offered, never an abort`, did === "finish" && !prompt.includes("--abort") && /copy every changed tracked file/.test(prompt));
  }
}
// With a step still to replay, finishing would put the work where a later abort destroys it: neither.
{
  const s = await stopped("rebase", { later: true });
  put(s.wt, "w.txt", DRAFT); git(s.wt, "add -- w.txt");
  const prompt = await start(s);
  check("(steps left) neither finish nor abort, and the files are named", act(s, "rebase", prompt, []) === "neither" && prompt.includes('- "w.txt"') && open(s, "rebase"));
}
// Only the operation's own changes: finish, and no abort either.
for (const op of ["merge", "rebase", "cherry-pick", "revert"]) {
  const s = await stopped(op);
  put(s.wt, "a.txt", "half resolved\n");
  const prompt = await start(s);
  check(`(${op}, nothing else) finishing is offered, with no block and no abort`, !isSafeOnly(prompt) && /To finish it:/.test(prompt) && !prompt.includes("--abort"));
}
// B4: a hidden edit, and an ignored draft at a later commit's path. Neither finish nor abort; after the steps, the
// next start goes on.
for (const [label, make] of [
  ["B4 hidden edit", (s) => { git(s.wt, "update-index --assume-unchanged b.txt"); put(s.wt, "b.txt", DRAFT); return "b.txt"; }],
  ["B4 ignored draft at a later commit's path", (s) => { ignore(s, "u.txt.local"); put(s.wt, "w.local", DRAFT); return "w.local"; }],
]) {
  const s = await setup({ ahead: false });
  commit(s.wt, "a.txt", "own a\n");
  const later = label.includes("later");
  if (later) { ignore(s, "notes.local"); commit(s.wt, "notes.local", "committed notes\n"); }
  commit(s.repo, "a.txt", "main a\n");
  run(s.wt, "rebase", "main");
  const name = later ? "notes.local" : make(s);
  if (later) put(s.wt, name, DRAFT);
  const keep = keepDir();
  const first = await start(s);
  check(`(${label}) neither finish nor abort`, isSafeOnly(first) && !/`git [^`]*--(abort|continue)/.test(first.split("KICKOFF")[0]));
  if (isSafeOnly(first)) follow(s, first, keep); else run(s.wt, "rebase", "--abort");
  check(`(${label}) the draft is kept`, kept(s, keep, name, DRAFT));
  const second = await start(s);
  check(`(${label}) the next start goes on to finish, never abort`, !isSafeOnly(second) && second.includes("rebase --continue") && !second.includes("--abort"));
  run(s.wt, "rebase", later ? "--abort" : "--continue");
  check(`(${label}) and the draft is still kept`, kept(s, keep, name, DRAFT));
}
// A bisect's reset overwrites an ignored file that the branch tracks.
{
  const s = await setup({ ahead: false });
  const good = git(s.wt, "rev-parse HEAD");
  commit(s.wt, "x.txt", "x\n"); commit(s.wt, "y.txt", "y\n"); ignore(s, "notes.local"); commit(s.wt, "notes.local", "committed\n");
  git(s.wt, "bisect start"); git(s.wt, "bisect bad HEAD"); git(s.wt, `bisect good ${good}`);
  put(s.wt, "notes.local", DRAFT);
  const keep = keepDir();
  const prompt = await start(s);
  if (isSafeOnly(prompt)) follow(s, prompt, keep);
  run(s.wt, "bisect", "reset");
  check("(bisect) the ignored draft survives", kept(s, keep, "notes.local", DRAFT));
  check("(bisect) the start asked to move it", sections(prompt).move.includes("notes.local"));
}

// An open operation on a branch that is ALSO behind main: after finishing or aborting, the text sends the reader to
// merge main by hand, so what main brings is looked at too. The operation here has nothing to do with main.
async function stale(op, main) {
  const s = await setup({ ahead: false });
  commit(s.wt, "a.txt", "own a\n");
  git(s.repo, "checkout -qb side"); commit(s.repo, "a.txt", "side a\n"); git(s.repo, "checkout -q main");
  main(s);
  run(s.wt, op, "side");
  if (!open(s, op)) throw new Error(`the ${op} did not stop`);
  return s;
}
/** Finish or abort as told, then do what the stale-base header says. */
function goOn(s, op, how, prompt) {
  if (how === "abort") run(s.wt, op, "--abort");
  else { resolve(s); run(s.wt, ...CONTINUE[op]); }
  if (/merge the mainline forward before further edits/.test(prompt)) t.mergeAsSaid(s, prompt);
}
const addsNotes = (s) => { ignore(s, "notes.local"); put(s.wt, "notes.local", DRAFT); commit(s.repo, "notes.local", "from main\n"); };
for (const op of ["merge", "rebase", "cherry-pick"]) {
  for (const how of ["finish", "abort"]) {
    const s = await stale(op, addsNotes);
    const keep = keepDir();
    let prompt = await start(s);
    if (isSafeOnly(prompt)) { follow(s, prompt, keep); prompt = await start(s); }
    goOn(s, op, how, prompt);
    check(`(stale, ${op}, ${how}, then merge main) the draft survives`, kept(s, keep, "notes.local", DRAFT));
    check(`(stale, ${op}, ${how}) main was then merged by hand`, run(s.wt, "merge-base", "--is-ancestor", "main", "HEAD").status === 0);
  }
}
{ // a link standing where main adds a folder
  const outside = mkdtempManaged("lm-out-"); put(outside, "f.txt", "OUTSIDE\n");
  const s = await stale("merge", (x) => { ignore(x, "linked"); fs.symlinkSync(outside, path.join(x.wt, "linked"), "junction"); commit(x.repo, "linked/f.txt", "from main\n"); });
  const keep = keepDir();
  let prompt = await start(s);
  if (isSafeOnly(prompt)) { follow(s, prompt, keep); prompt = await start(s); }
  goOn(s, "merge", "finish", prompt);
  check("(stale, link) nothing is written outside the worktree", read(outside, "f.txt") === "OUTSIDE\n");
}
{ // ordinary: nothing in main's way
  const s = await stale("merge", (x) => commit(x.repo, "b.txt", "main b\n"));
  const prompt = await start(s);
  check("(stale, ordinary) the ordinary text stands: finish, then merge main", !isSafeOnly(prompt) && /To finish it:/.test(prompt) && /merge the mainline forward before further edits/.test(prompt));
}
{ // a state that cannot be read, on a stale base: no merge of main by hand
  const s = await stale("merge", addsNotes);
  const r = await createWorktree(s.repo, "pFWD", s.task, noProvision, undefined, undefined, { inProgressGitFactory: () => ({ raw: () => Promise.reject(new Error("probe fails")) }) });
  const prompt = promptFor(s, r);
  check("(stale, unreadable) the state reads as unreadable", r.inProgress?.state === "unreadable");
  check("(stale, unreadable) no merge of main is offered", !/merge the mainline forward|merge or rebase/i.test(prompt) && isSafeOnly(prompt));
}
// A rebase whose todo is not there says nothing about what is left: neither finish nor abort.
{
  const s = await stopped("rebase");
  put(s.wt, "w.txt", DRAFT); git(s.wt, "add -- w.txt");
  fs.rmSync(path.join(git(s.wt, "rev-parse --absolute-git-dir"), "rebase-merge", "git-rebase-todo"));
  const prompt = await start(s);
  check("(todo missing) neither finish nor abort", /Do not finish and do not abort/.test(prompt));
}

await finish?.();
process.exit(f.failureCount() > 0 ? 1 : 0);
