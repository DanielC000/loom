import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// WHICH BRANCH "LANDED BEFORE", AND WHAT COUNTS AS NEW SINCE (card 5a432ac6): the records a landing is known by, a
// run that is new on an old card, merges of main, and an older review. Real git, real SessionService, the real
// worker_merge and worker_merge_confirm tools, a fake green gate.
//
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/merge-late-commit-review-records.mjs
import { useOwnLoomHome, registerForCleanup } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("lcrr-");
requireHermeticEnv();
const F = await import("./_landed-work-fixture.mjs");
const { check, row, sh, write, commit, onMain, mainTip, landed, later, keep, world, db } = F;

const REFUSED = /has 1 commit after its landing that no review covers/;
const dropRows = (w) => {
  db.db.prepare("DELETE FROM batch_landed_worker_tips WHERE project_id = ?").run(w.P);
  db.db.prepare("DELETE FROM mainline_landed_commits WHERE project_id = ?").run(w.P);
};
const dropMergeDone = (s) => db.db.prepare("DELETE FROM orchestration_events WHERE worker_session_id = ? AND kind = 'merge_done'").run(s.id);

async function checkRefused(label, w, s, text = REFUSED) {
  const before = mainTip(w);
  const r = await w.confirm(s);
  check(`${label}: not merged`, r.merged === false, r);
  check(`${label}: main did not move`, mainTip(w) === before, [before, mainTip(w)]);
  check(`${label}: the text says so`, text.test(r.reason ?? ""), r);
}

await row("R1 known only by merge_done", async () => {
  const { w, s } = await landed("solo");
  dropRows(w);
  later(s);
  const untold = /landed before, and Loom cannot tell where that work is, or that nothing was committed since\. Not landed\./;
  await checkRefused("R1", w, s, untold);
  // A recycled successor has no merge_done of its own.
  const id = `${s.id}-next`;
  db.insertSession({ ...db.getSession(s.id), id, recycledFrom: s.id, processState: "exited" });
  await checkRefused("R1 recycled successor", w, { id }, untold);
  await w.review({ id });
  const r = await w.confirm({ id });
  check("R1: after a review it lands", r.merged === true && onMain(w, "c.txt") === "c1", r);
});

await row("R2 no record at all lands as before (named limit)", async () => {
  const { w, s } = await landed("solo");
  dropRows(w);
  dropMergeDone(s);
  later(s);
  const r = await w.confirm(s);
  check("R2: lands", r.merged === true && onMain(w, "c.txt") === "c1", r);
});

await row("R3 known only by the listed folder", async () => {
  const { w, s } = await landed("solo");
  dropRows(w);
  dropMergeDone(s);
  db.updateWedgedWorktree(s.worktreePath, { landed: { branch: s.branch, tip: s.tip } }, { repoPath: w.repo, reason: "test: folder kept" });
  later(s);
  await checkRefused("R3", w, s, /landed before, and Loom cannot tell where that work is/);
});

await row("R4 a new run on an old card lands as any other", async () => {
  const { w, s } = await landed("solo");
  // Cut fresh: the landing removed the old branch and folder.
  sh(w.repo, "worktree", "remove", "--force", s.worktreePath);
  sh(w.repo, "branch", "-D", s.branch);
  db.updateTask(s.taskId, { columnKey: "in_progress" });
  const { worktreePath, branch } = await F.createWorktree(w.repo, w.P, s.taskId);
  registerForCleanup(worktreePath);
  write(worktreePath, "d.txt", "d1\n");
  commit(worktreePath, "feat(test): a second run");
  const old = db.getSession(s.id);
  const id = `${s.id}-second`;
  db.insertSession({ ...old, id, cwd: worktreePath, worktreePath, branch, processState: "exited" });
  check("R4: the same branch name, a new run", branch === s.branch);
  const r = await w.confirm({ id });
  check("R4: lands without a review", r.merged === true && onMain(w, "d.txt") === "d1", r);
});

await row("R5 a clean merge of main is nothing new", async () => {
  const { w, s } = await landed("solo");
  write(w.repo, "other.txt", "o\n");
  commit(w.repo, "chore: something else on main");
  sh(s.worktreePath, "merge", "-q", "--no-edit", w.mainline);
  const reviewed = await w.review(s);
  check("R5: worker_merge reports nothing since the landing", !/LANDED BEFORE/.test(reviewed.warning ?? ""), reviewed.warning);
  await w.restart();
  const r = await w.confirm(s);
  console.log(`R5 answer: ${JSON.stringify(r).slice(0, 900)}`);
  check("R5: no review is asked for it", !/reviews first|after its landing/.test(r.reason ?? ""), r);
  check("R5: it answers that there is nothing to merge", r.merged === false && r.emptyKind === "STAGE_EMPTY_RETRY", r);
});

await row("R6 a merge with changes of its own is new", async () => {
  const { w, s } = await landed("solo");
  write(w.repo, "other.txt", "o\n");
  commit(w.repo, "chore: something else on main");
  sh(s.worktreePath, "merge", "-q", "--no-commit", "--no-ff", w.mainline);
  write(s.worktreePath, "e.txt", "slipped in with the merge\n");
  commit(s.worktreePath, "Merge main");
  await checkRefused("R6", w, s, /has a merge with changes of its own after its landing that no review covers/);
});

await row("R7 an empty late commit lands nothing", async () => {
  const { w, s } = await landed("solo");
  sh(s.worktreePath, "commit", "-q", "--allow-empty", "-m", "chore: nothing");
  const before = mainTip(w);
  const r = await w.confirm(s);
  console.log(`R7 answer: ${JSON.stringify(r).slice(0, 900)}`);
  check("R7: main did not move", mainTip(w) === before, r);
  check("R7: it finishes the landed tip and keeps the branch for the empty commit", r.merged === true && /NOT finalized: branch and worktree kept/.test(r.branchRetainedWarning ?? ""), r);
  check("R7: the branch is there", sh(w.repo, "branch", "--list", s.branch) !== "");
});

await row("R8 a review from before the landing does not cover", async () => {
  const w = await world();
  const s = await w.worker("subject", F.SUBJECT);
  await w.review(s);
  const first = await w.confirm(s);
  check("R8: setup landed", first.merged === true, first);
  keep(w, s);
  later(s);
  await checkRefused("R8", w, s);
});

await row("R9 trailers off", async () => {
  const { w, s } = await landed("solo", { trailersOff: true });
  later(s);
  await checkRefused("R9", w, s);
});

await row("R10 a merge that only drops what main gained is new", async () => {
  const { w, s } = await landed("solo");
  write(w.repo, "other.txt", "o\n");
  commit(w.repo, "feat(test): another card's file");
  sh(s.worktreePath, "merge", "-q", "--no-commit", "--no-ff", w.mainline);
  sh(s.worktreePath, "rm", "-q", "-f", "other.txt");
  sh(s.worktreePath, "commit", "-qm", "Merge main");
  await checkRefused("R10", w, s, /has a merge with changes of its own after its landing that no review covers/);
  check("R10: the other card's file is still on main", onMain(w, "other.txt") === "o");
});

await row("R11 a tip off main under one that counts is not left out", async () => {
  const { w, s } = await landed("solo");
  const first = s.tip;
  s.tip = later(s);
  await w.review(s);
  const second = await w.confirm(s);
  check("R11: setup landed twice", second.merged === true, second);
  // The second confirm merged main into the branch, and that merge is the tip it recorded: keep the branch there.
  s.tip = db.db.prepare("SELECT worker_landed_tip AS t FROM mainline_landed_commits WHERE project_id = ? AND worker_landed_tip <> ?").get(w.P, first).t;
  keep(w, s);
  const held = sh(w.repo, "rev-list", s.branch).split("\n");
  check("R11: the branch holds both landed tips", held.includes(first) && held.includes(s.tip), [first, s.tip]);
  // The first landing's record now names a commit that is not on main.
  db.db.prepare("UPDATE mainline_landed_commits SET tip = worker_landed_tip WHERE project_id = ? AND worker_landed_tip = ?").run(w.P, first);
  write(s.worktreePath, "d.txt", "d1\n");
  commit(s.worktreePath, "feat(test): third");
  sh(w.repo, "worktree", "remove", "--force", s.worktreePath);
  const before = mainTip(w);
  const r = await w.confirm(s);
  check("R11: not merged", r.merged === false && mainTip(w) === before, r);
  check("R11: no command bounded by the later tip is printed", F.wayOut(r.reason) === undefined && /take over what you want from `git log /.test(r.reason ?? ""), r);
});

process.exit(F.finish());
