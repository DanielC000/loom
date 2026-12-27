import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// MERGE_BATCH, CANDIDATES THAT MUST NOT BE HELD BACK (card 9b8e00bd), and the one healthy cost. The fault
// itself: merge-landed-work-gone-batch.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/merge-landed-work-gone-healthy.mjs
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("lwgh-");
requireHermeticEnv();
const F = await import("./_landed-work-fixture.mjs");
const { check, row, sh, write, commit, onMain, landed, revertWhole, later, batchWithOther, checkHeldBack, db } = F;

const reason = (out) => out.entry?.reason ?? "";

await row("H1 kept on main, plus a new commit", async () => {
  const { w, s } = await landed("batch");
  later(s);
  await F.batchRefusedThenReviewed("H1", w, s);
  const out = await batchWithOther(w, s);
  check("H1 kept on main, new commit: the new work lands as before", onMain(w, "c.txt") === "c1", out.r);
});

await row("H2 reverted and landed again by hand", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  sh(w.repo, "revert", "--no-edit", "HEAD");
  later(s);
  await F.batchRefusedThenReviewed("H2", w, s);
  const out = await batchWithOther(w, s);
  check("H2 the revert of the revert passes: the new work lands", onMain(w, "c.txt") === "c1" && onMain(w, "a.txt") === "a1", out.r);
});

await row("H3 rebase --onto, the first way on", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  later(s);
  sh(s.worktreePath, "rebase", "-q", "--onto", "main", s.tip);
  await F.batchRefusedThenReviewed("H3", w, s); // no recorded tip is on the branch, but it has a merge_done
  const out = await batchWithOther(w, s);
  check("H3 rebased onto main: only the new work lands", onMain(w, "c.txt") === "c1" && onMain(w, "a.txt") === "-" && out.entry === undefined, out.r);
});

await row("H4 another card changed another file", async () => {
  const { w, s } = await landed("batch");
  write(w.repo, "n.txt", "n\n");
  commit(w.repo, "feat: unrelated");
  later(s);
  await F.batchRefusedThenReviewed("H4", w, s);
  const out = await batchWithOther(w, s);
  check("H4 unrelated change: the new work lands", onMain(w, "c.txt") === "c1", out.r);
});

await row("H5 the same branch name, dispatched again", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  sh(w.repo, "worktree", "remove", "--force", s.worktreePath);
  sh(w.repo, "branch", "-D", s.branch);
  const n = await F.createWorktree(w.repo, w.P, s.taskId);
  check("H5 precondition: the same branch and folder", n.branch === s.branch && n.worktreePath === s.worktreePath, n);
  for (const [f, c] of Object.entries(F.SUBJECT)) write(n.worktreePath, f, c);
  commit(n.worktreePath, "feat(test): done again on purpose");
  // A new dispatch has a session of its own, with no merge_done behind it (card 5a432ac6): it needs no review.
  const at = new Date().toISOString();
  const fresh = { ...s, id: `${s.id}-again` };
  db.insertSession({ id: fresh.id, projectId: w.P, agentId: `${w.P}-a`, engineSessionId: null, title: null, cwd: n.worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: at, lastActivity: at, lastError: null, role: "worker", parentSessionId: w.mgr, taskId: s.taskId, worktreePath: n.worktreePath, branch: n.branch });
  const out = await batchWithOther(w, fresh);
  check("H5 done again on purpose: it lands", onMain(w, "a.txt") === "a1" && out.entry === undefined, out.r);
});

await row("H6 a record of a landing on another line", async () => {
  const w = await F.world();
  const s = await w.worker("subject", F.SUBJECT);
  sh(w.repo, "checkout", "-q", "-b", "side");
  write(w.repo, "side.txt", "s\n");
  const side = commit(w.repo, "feat: elsewhere");
  sh(w.repo, "checkout", "-q", "main");
  db.recordBatchLandedWorkerTip(w.P, "primary", s.branch, s.tip, side);
  await F.batchRefusedThenReviewed("H6", w, s); // a recorded tip that does not count: untold
  const out = await batchWithOther(w, s);
  check("H6 landed on another line only: it lands here", onMain(w, "a.txt") === "a1", out.r);
});

await row("H7 a record whose landing commit is gone from the repository", async () => {
  const w = await F.world();
  const s = await w.worker("subject", F.SUBJECT);
  db.recordBatchLandedWorkerTip(w.P, "primary", s.branch, s.tip, "0123456789012345678901234567890123456789");
  // A commit after the recorded tip: at the live tip itself the landing lookup reads that record, and answers unread.
  later(s);
  await F.batchRefusedThenReviewed("H7", w, s);
  const out = await batchWithOther(w, s);
  check("H7 a landing commit that no longer exists: the branch lands, not unread for ever", onMain(w, "a.txt") === "a1" && onMain(w, "c.txt") === "c1" && out.entry === undefined, out.r);
});

await row("C3 more than three new commits after a merge of main: run the command the text prints", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  sh(s.worktreePath, "merge", "-q", "--no-edit", "main");
  for (const [f, text] of [["n.txt", "1\n"], ["n.txt", "2\n"], ["o.txt", "o\n"], ["n.txt", "3\n"]]) {
    write(s.worktreePath, f, text);
    commit(s.worktreePath, `feat(test): ${f} ${text.trim()}`);
  }
  await F.batchRefusedThenReviewed("C3", w, s); // the review is asked first, then "main no longer holds"
  const out = await batchWithOther(w, s);
  check("C3: the new work is named by the command that lists it", !!F.wayOut(reason(out)), reason(out));
  const fresh = await w.worker("fresh", { "note.txt": "n\n" });
  F.takeWayOut(fresh.worktreePath, reason(out));
  await w.batch([fresh, await w.worker("beside", { "beside.txt": "b\n" })]);
  check("C3: it lands the new work and nothing that was reverted", onMain(w, "n.txt") === "3" && onMain(w, "o.txt") === "o" && onMain(w, "a.txt") === "-", [onMain(w, "n.txt"), onMain(w, "o.txt"), onMain(w, "a.txt")]);
});

// ── the one healthy cost, pinned so it is seen if it changes ──────────────────
await row("C4 changed or deleted by a later card, no gate command", async () => {
  for (const [name, change] of [
    ["a changed line", (w) => { write(w.repo, "a.txt", "a2\n"); commit(w.repo, "feat: another card changes a"); }],
    ["a deleted file", (w) => { sh(w.repo, "rm", "-q", "b.txt"); sh(w.repo, "commit", "-qm", "refactor: another card removes b"); }],
  ]) {
    const { w, s } = await landed("batch");
    change(w);
    w.gateless();
    const out = await batchWithOther(w, s);
    check(`C4 ${name}: held, and the text says the card is closed by hand`, out.entry?.heldByLandedCheck === true && /close the card by hand/.test(reason(out)) && !/worker_merge_confirm/.test(reason(out)), reason(out));
    const before = F.mainTip(w);
    const c = await w.confirm(s);
    check(`C4 ${name}: a confirm does not finish it, and main stays`, c.merged === false && F.mainTip(w) === before, c);
  }
});

await row("C1 changed by a later card, unchanged branch", async () => {
  const { w, s } = await landed("batch");
  write(w.repo, "a.txt", "a2\n");
  commit(w.repo, "feat: another card changes a");
  const out = await batchWithOther(w, s);
  checkHeldBack("C1 changed by a later card", w, s, out, { a: "a2", b: "b1" });
  const c = await w.confirm(s);
  check("C1: worker_merge_confirm finishes it and adds nothing", c.merged === true && onMain(w, "a.txt") === "a2", c);
});

await row("C2 changed by a later card, main merged in by hand, new commit", async () => {
  const { w, s } = await landed("batch");
  write(w.repo, "a.txt", "a2\n");
  commit(w.repo, "feat: another card changes a");
  try { sh(s.worktreePath, "merge", "--no-edit", "main"); } catch { /* the expected conflict */ }
  write(s.worktreePath, "a.txt", "a2\n");
  commit(s.worktreePath, "chore: merge main, taking its a");
  later(s);
  await F.batchRefusedThenReviewed("C2", w, s);
  const out = await batchWithOther(w, s);
  check("C2 (known cost): held back although its tip would merge cleanly", out.entry?.started === false && onMain(w, "c.txt") === "-", out.r);
  check("C2: the text names the new work to cherry-pick, not a rebase", !!F.wayOut(reason(out)) && !/rebase/.test(reason(out)), reason(out));
  const fresh = await w.worker("fresh", { "note.txt": "n\n" });
  F.takeWayOut(fresh.worktreePath, reason(out));
  await w.batch([fresh, await w.worker("beside", { "beside.txt": "b\n" })]);
  check("C2: the way the text names lands the new work and keeps the later card's content", onMain(w, "c.txt") === "c1" && onMain(w, "a.txt") === "a2", [onMain(w, "c.txt"), onMain(w, "a.txt")]);
});

process.exit(F.finish());
