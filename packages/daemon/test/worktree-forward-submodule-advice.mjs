// Card 6e50f704 — what a dirty worktree with submodules is told. A git command is given in three proven cases only,
// each followed literally to the landing; everything else gets a text with no command, and `blocked` is accepted.
// Real git, real submodules.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fwsa-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, tryGit, put, read, commit, head, advanceMain, initRepo, addWorker, reuse, register, service, confirm } = f;
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");
const s0 = await import("./_submodule-fixture.mjs");
const { ALLOW, withSubmodules, bumpOnMain, recordedOnMain, contains, forward, report, blocked, GATE, stopped, plainAdvice } = s0;

const UPDATE = /`git --literal-pathspecs submodule update --init --recursive --checkout -- '<path>'`/;
const update = (s) => git(s.wt, `${ALLOW} submodule update --init --recursive --checkout -q -- sm`);
/** A submodule left behind by Loom's own forward of main's bump. */
async function leftBehind() {
  const s = await withSubmodules();
  const bumped = bumpOnMain(s);
  const first = await forward(s);
  if (first.ok !== true || head(s.sm) === bumped) throw new Error(`fixture: not left behind: ${first.reason}`);
  return { ...s, bumped };
}

// ── case 2: left behind, nothing inside differs ──
{
  const s = await leftBehind();
  const sessions = service();
  const ids = register(s, GATE);
  const r = (await report(sessions, ids)).error;
  check("(left behind, done) the update command, never a plain commit", /left at an older commit, nothing changed inside/.test(r) && UPDATE.test(r) && !plainAdvice(r) && !/Leave these paths/.test(r));
  check("(left behind, done) a deliberate step back is to be reported, not run", /If you moved it back on purpose, leave it and report blocked instead/.test(r));
  const kickoff = await reuse(s);
  const prompt = composeWorkerStartupPrompt(undefined, "task", s.wt, undefined, kickoff.reusedDirtyWorktree, kickoff.staleBase);
  check("(left behind, kickoff) says update, offers no checkout/clean", UPDATE.test(prompt) && !/git clean -fd/.test(prompt) && !/Finish that work if it's good/.test(prompt));
  const confirmed = await confirm(sessions, ids);
  const text = `${confirmed.reason} ${confirmed.detailText}`;
  check("(left behind, confirm) says update, never Commit or discard", confirmed.merged === false && UPDATE.test(text) && !plainAdvice(text));
  update(s);
  const done = await confirm(sessions, ids);
  check("(left behind, followed) main keeps its bump and the worker's commit lands", done.merged === true && recordedOnMain(s) === s.bumped && read(s.repo, "w1.txt") === "worker\n");
}
// Past the shown limit, with colour forced, and with main having stepped the submodule BACK.
{
  const s = await leftBehind();
  for (let i = 0; i < 25; i++) put(s.wt, `aa${String(i).padStart(2, "0")}.txt`, "x\n");
  git(s.repo, "config color.ui always"); git(s.repo, "config color.status always");
  advanceMain(s);
  const r = (await forward(s)).reason;
  check("(past the limit, colour) the submodule is still classified", /left at an older commit, nothing changed inside: `sm`/.test(r) && !plainAdvice(r));
  check("(past the limit) the others are listed by name", /Commit or remove the other changes by name, never all at once: `aa00\.txt`/.test(r) && /and \d+ more/.test(r));
}
{
  const s = await withSubmodules();
  const older = head(s.sm);
  bumpOnMain(s);
  git(s.wt, "merge -q --no-edit main"); update(s);
  git(path.join(s.repo, "sm"), `checkout -q ${older}`); git(s.repo, "add sm"); git(s.repo, "commit -qm back");
  git(s.wt, "merge -q --no-edit main");
  const r = (await report(service(), register(s, GATE))).error;
  check("(main stepped back) left behind, not the worker's step", /left at an older commit/.test(r) && !/moved forward by you/.test(r));
}
// An ignored file the update would overwrite: no command.
{
  const s = await withSubmodules();
  commit(s.sources.sm, "gen.txt", "from main\n");
  bumpOnMain(s);
  git(s.wt, "merge -q --no-edit main");
  fs.appendFileSync(path.join(git(s.sm, "rev-parse --absolute-git-dir"), "info", "exclude"), "gen.txt\n");
  put(s.sm, "gen.txt", "MINE, ignored\n");
  const r = (await report(service(), register(s, GATE))).error;
  check("(ignored file in the way of the update) stop, no command", stopped(r) && /ignored files that an update could overwrite/.test(r) && read(s.sm, "gen.txt") === "MINE, ignored\n");
}
// An edit hidden from status by assume-unchanged: no command.
{
  const s = await leftBehind();
  git(s.sm, "update-index --assume-unchanged s.txt");
  put(s.sm, "s.txt", "HIDDEN EDIT\n");
  const r = (await report(service(), register(s, GATE))).error;
  check("(hidden edit inside) stop, no command", stopped(r) && /with changes inside/.test(r));
}

// ── case 1: the worker's own step, nothing inside differs ──
{
  const s = await withSubmodules();
  commit(s.sm, "mine.txt", "mine\n");
  const mine = head(s.sm);
  advanceMain(s);
  const sessions = service();
  const ids = register(s, GATE);
  const r = (await report(sessions, ids)).error;
  check("(own step) commit it by name", /moved forward by you, nothing changed inside: `sm`/.test(r) && !UPDATE.test(r) && !/Leave these paths/.test(r));
  git(s.wt, "add -- sm"); git(s.wt, "commit -qm mine -- sm");
  const done = await confirm(sessions, ids);
  check(`(own step, followed) main has its own change AND the worker's commit: ${done.reason ?? ""}`, done.merged === true && recordedOnMain(s) === mine && read(s.repo, "b.txt") === "MAIN-b\n");
}

// ── case 3: ordinary files changed inside, main records the same commit ──
{
  const s = await withSubmodules();
  put(s.sm, "s.txt", "SUB EDIT\n");
  advanceMain(s);
  const sessions = service();
  const ids = register(s, GATE);
  const r = (await report(sessions, ids)).error;
  check("(ordinary files inside) commit there by name, then the path", /changed files inside: `sm`/.test(r) && /git -C '<path>' --literal-pathspecs add -- '<file>'/.test(r) && !/Leave these paths/.test(r));
  git(s.sm, "add -- s.txt"); git(s.sm, "commit -qm mine");
  const mine = head(s.sm);
  git(s.wt, "add -- sm"); git(s.wt, "commit -qm mine -- sm");
  const done = await confirm(sessions, ids);
  check(`(ordinary files, followed) main has its own change AND the worker's commit: ${done.reason ?? ""}`, done.merged === true && recordedOnMain(s) === mine && read(s.repo, "b.txt") === "MAIN-b\n");
}

// ── everything else: facts, no command, blocked accepted, still refused ──
async function stops(label, s, pattern, fields) {
  const before = { head: head(s.wt), status: git(s.wt, "status --porcelain") };
  const sessions = service();
  const ids = register(s, GATE, fields);
  const r = await report(sessions, ids);
  check(`(${label}) stop text with no command: ${pattern}`, r.refused === true && stopped(r.error) && pattern.test(r.error));
  const b = await blocked(sessions, ids);
  check(`(${label}) worker_report blocked is accepted with the dirty tree`, b.refused !== true);
  const c = await confirm(sessions, ids);
  const text = `${c.reason} ${c.detailText}`;
  // The confirm speaks to the manager: a codex worker's proven case still gets the command there.
  check(`(${label}) the confirm keeps refusing`, c.merged === false && (label.startsWith("codex, left") || /Leave these paths exactly as they are/.test(text)));
  check(`(${label}) nothing was changed`, head(s.wt) === before.head && git(s.wt, "status --porcelain") === before.status);
  return r.error;
}
{
  const s = await leftBehind();
  commit(s.sm, "mine.txt", "mine\n");
  const missing = (await report(service(), register({ ...s, task: `${s.task}-missing` }, GATE))).error;
  check("(recorded commit missing there) stop, no command", stopped(missing) && /Loom could not read it, HEAD records [0-9a-f]{40}, checked out [0-9a-f]{40}/.test(missing));
  git(s.sm, "fetch -q");
  await stops("commit inside on an old commit", s, /on another line of commits than HEAD records, HEAD records [0-9a-f]{40}/);
}
{
  const s = await leftBehind();
  put(s.sm, "s.txt", "EDIT\n");
  advanceMain(s);
  await stops("edits inside a left-behind one", s, /at an older commit, with changes inside/);
  const f1 = await forward(s);
  check("(edits inside a left-behind one) the forward keeps refusing", f1.ok === false && /Leave these paths/.test(f1.reason));
}
{
  const s = await withSubmodules();
  put(s.sm, "s.txt", "SUB EDIT\n");
  const bumped = bumpOnMain(s);
  const r = await forward(s);
  check(`(edits inside, main moved it) the forward refuses with the stop text: ${r.blocked?.cause}`, r.blocked?.cause === "submodule-changes" && stopped(r.reason) && r.reason.includes(bumped));
}
for (const [label, change] of [["removed", (s) => git(s.repo, "rm -q -f sm")], ["renamed", (s) => git(s.repo, "mv sm other")]]) {
  const s = await withSubmodules();
  commit(s.sm, "mine.txt", "mine\n");
  change(s); git(s.repo, "commit -qm change");
  git(s.wt, "merge -q --no-edit main");
  if (!fs.existsSync(path.join(s.sm, ".git"))) throw new Error("fixture: the old submodule folder is gone");
  await stops(`main ${label} it`, s, /a repository that HEAD does not record, main records nothing, its `\.git` is a file: commits in it exist only in this worktree/);
}
{
  const s = await withSubmodules();
  fs.rmSync(s.sm, { recursive: true, force: true });
  await stops("folder gone, codex", s, /its folder holds no repository/, { harness: "codex" });
}
// A codex worker gets no command even in a proven case.
{
  const s = await leftBehind();
  put(s.wt, "w-extra.txt", "x\n");
  const r = await stops("codex, left behind", s, /You cannot run git commands that write: call worker_report with status blocked/, { harness: "codex" });
  check("(codex, left behind) the auto-commit says why it was skipped", /automatic commit for this codex worker was skipped/.test(r));
}
// An unreadable answer is never proof.
for (const [label, answer] of [["empty ls-tree", "empty"], ["failing ls-tree", "fail"], ["empty status inside", "status"], ["empty merge-base", "base"]]) {
  const s = answer === "base" ? await withSubmodules() : await leftBehind();
  if (answer === "base") commit(s.sm, "mine.txt", "mine\n");
  const { canonicalGit } = await import("../dist/git/bounded.js");
  const gitFactory = (p, ms) => {
    const real = canonicalGit(p, ms, undefined, undefined, undefined, undefined, { commondirCheck: "advisory-read" });
    return {
      raw: async (args) => {
        const inSubmodule = path.basename(p) === "sm";
        if (args.includes("ls-tree") && answer === "empty") return "";
        if (args.includes("ls-tree") && answer === "fail") throw new Error("boom");
        if (inSubmodule && answer === "status" && args[0] === "status") return "";
        if (inSubmodule && answer === "base" && args[0] === "merge-base") return "";
        return real.raw(args);
      },
    };
  };
  advanceMain(s);
  const r = await forward(s, { gitFactory });
  check(`(${label}) stop text with no command: ${r.blocked?.cause}`, r.ok === false && r.blocked?.cause === "uncommitted" && stopped(r.reason));
}

// ── a project without submodules sees no new word ──
{
  const s = await addWorker(initRepo(), {});
  put(s.wt, "new.txt", "x\n");
  put(s.wt, "made/one.txt", "x\n");
  for (let i = 0; i < 10_001; i++) put(s.wt, `made/node_modules/p/f${i}`, "");
  fs.appendFileSync(path.join(s.repo, ".git", "info", "exclude"), "node_modules/\n");
  advanceMain(s);
  const r = await forward(s);
  const sessions = service();
  const ids = register(s, GATE);
  const rep = await report(sessions, ids);
  const c = await confirm(sessions, ids);
  const quiet = (t) => !/submodule|Leave these paths|could not check/i.test(t);
  check("(no submodule, forward) today's text", /Commit them or remove them\./.test(r.reason) && quiet(r.reason));
  check("(no submodule, done) today's text", /Commit to your assigned branch first/.test(rep.error) && quiet(rep.error));
  check("(no submodule, confirm) today's text", c.merged === false && /Commit them or remove them|Commit or discard/.test(c.detailText) && quiet(`${c.reason} ${c.detailText}`));
}
// Nothing points to a submodule and the question cannot be answered: one short sentence.
{
  const s = await addWorker(initRepo(), {});
  put(s.wt, "new.txt", "x\n");
  advanceMain(s);
  const { canonicalGit } = await import("../dist/git/bounded.js");
  const gitFactory = (p, ms) => {
    const real = canonicalGit(p, ms, undefined, undefined, undefined, undefined, { commondirCheck: "advisory-read" });
    return { raw: async (args) => { if (args.includes("ls-tree")) throw new Error("boom"); return real.raw(args); } };
  };
  const r = (await forward(s, { gitFactory })).reason;
  check("(cannot check, nothing points to a submodule) says so briefly", /Loom could not check these for submodules: `new\.txt`\. If this project has none, commit or remove them by name/.test(r) && !/Leave these paths/.test(r));
}
// An empty tree is a real answer.
{
  const repo = mkdtempManaged("lm-fwsae-");
  git(repo, "init -qb main"); s0.identity(repo); git(repo, "commit -q --allow-empty -m root");
  const s = await addWorker(repo, { ahead: false });
  commit(s.wt, "w.txt", "w\n");
  put(s.wt, "new.txt", "x\n");
  const r = (await report(service(), register(s, GATE))).error;
  check("(main's tree is empty) today's text", /Commit to your assigned branch first/.test(r) && !/submodule/i.test(r));
}

f.finish();
