// Card 6e50f704 — a HELD branch's union (`owedBase`) is made by commit-tree plus a fast-forward of the worktree.
// Git config must not turn that fast-forward into anything else, and ok means HEAD is exactly that commit.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { seedHeldBranch } from "./_held-branch-fixture.mjs";

useOwnLoomHome("lm-fwh-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, ignore, hook, head, advanceMain, setup, register, service, confirm, db, mergeMainIntoWorktree } = f;
const { canonicalGit } = await import("../dist/git/bounded.js");

const sessions = service();
const GATE = { gateCommand: "node -e 0" };

/** A branch whose first commit already landed on main (a retained batch candidate) plus one late commit. */
async function held() {
  const s = await setup();
  const tip = head(s.wt);
  // Main moves first, so the landed commit never has the branch tip's sha (in the same second it otherwise would).
  commit(s.repo, "before-landing.txt", "x\n", "main moved");
  git(s.repo, `cherry-pick ${tip}`);
  const landedSha = head(s.repo);
  commit(s.wt, "late.txt", "LATE\n", "late");
  advanceMain(s);
  return { s, tip, landedSha };
}
const union = (s, tip, deps = {}) => mergeMainIntoWorktree(s.repo, s.wt, deps, tip, s.branch);

const CONFIGS = [
  ["no config (control)", () => undefined],
  ["mergeoptions=-s ours", (s) => git(s.repo, `config branch.${s.branch}.mergeoptions "-s ours"`)],
  ["mergeoptions=--squash", (s) => git(s.repo, `config branch.${s.branch}.mergeoptions --squash`)],
  ["pull.twohead=ours", (s) => git(s.repo, "config pull.twohead ours")],
];
for (const [label, configure] of CONFIGS) {
  const { s, tip } = await held();
  configure(s);
  const r = await union(s, tip);
  check(`(union: ${label}) ok, and HEAD holds main's change and the late commit`,
    r.ok === true && git(s.wt, "show HEAD:b.txt") === "MAIN-b" && git(s.wt, "show HEAD:late.txt") === "LATE" && read(s.wt, "b.txt") === "MAIN-b\n");
}
/** A held branch with its worker and manager, as a confirm sees it. */
async function heldWorker(configure) {
  const { s, tip, landedSha } = await held();
  configure?.(s);
  const ids = register(s, GATE);
  seedHeldBranch(db, { managerSessionId: ids.mgr, workerSessionId: ids.worker, taskId: s.task, branch: s.branch, assembledTip: tip, liveTip: tip, landedSha });
  return { s, ids };
}
{
  const { s, ids } = await heldWorker();
  const r = await confirm(sessions, ids);
  check("(confirm: no review) the late commit is refused and stays off main",
    r.merged === false && /after its landing that no review covers/.test(r.reason ?? "") && read(s.repo, "late.txt") === null, r);
}
// End to end: the confirm of a held branch never takes main's change back off main.
for (const [label, configure] of CONFIGS) {
  const { s, ids } = await heldWorker(configure);
  // What a branch got since its landing needs a review before a confirm lands it (card 5a432ac6).
  await sessions.reviewWorkerMerge(ids.mgr, ids.worker);
  const r = await confirm(sessions, ids);
  check(`(confirm: ${label}) main keeps its own change`, read(s.repo, "b.txt") === "MAIN-b\n");
  // `pull.twohead=ours` still stops the confirm's squash, which card cb762c4b owns.
  if (label !== "pull.twohead=ours") check(`(confirm: ${label}) and the late commit lands`, r.merged === true && read(s.repo, "late.txt") === "LATE\n");
}

// ok is returned only when HEAD is the commit Loom made.
{
  const { s, tip } = await held();
  hook(s, "post-merge", "git commit -q --allow-empty -m on-top");
  const r = await union(s, tip);
  check("(commit on top) not ok, and the reason says HEAD is not the union commit", r.ok === false && /HEAD is not the commit/.test(r.reason ?? ""));
}
/** Real git with one step replaced: `before(args)` runs ahead of each call and may throw. */
const seam = (s, before) => ({ gitFactory: (p, ms) => { const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo); return { raw: async (args) => { await before(args, p); return real.raw(args); } }; } });
{
  const { s, tip } = await held();
  let reads = 0;
  const r = await union(s, tip, seam(s, (args) => {
    if (args.join(" ") === "rev-parse --verify HEAD" && ++reads === 2) commit(s.wt, "moved.txt", "M\n", "moved");
  }));
  check("(HEAD moved) refused as transient, nothing merged", r.ok === false && r.transient === true && /HEAD moved/.test(r.reason ?? "") && read(s.wt, "b.txt") === "base-b\n");
}
{
  const { s, tip } = await held();
  const r = await union(s, tip, seam(s, (args) => {
    if (args.includes("--ff-only")) { put(s.wt, "b.txt", "HALF\n"); throw new Error("checkout failed half-way"); }
  }));
  check("(left behind) reported half-merged, naming main's file", r.ok === false && r.blocked?.cause === "half-merged" && r.blocked.fromMain.join() === "b.txt");
}
{
  const { s, tip } = await held();
  ignore(s, "local.env"); put(s.wt, "local.env", "SECRET\n"); commit(s.repo, "local.env", "from-main\n");
  const r = await union(s, tip);
  check("(overwritten) a confirm's union names the ignored file it overwrote", r.ok === true && r.overwritten?.join() === "local.env");
}

f.finish();
