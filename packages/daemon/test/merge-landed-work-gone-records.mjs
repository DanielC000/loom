import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// MERGE_BATCH, WHICH LANDING IT ASKS ABOUT (card 9b8e00bd): the trailer, the records, several tips, a check
// that could not be read, and the notice. The fault itself: merge-landed-work-gone-batch.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/merge-landed-work-gone-records.mjs
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("lwgr-");
requireHermeticEnv();
const F = await import("./_landed-work-fixture.mjs");
const { waitUntil } = await import("./_wait.mjs");
const { check, row, sh, write, commit, onMain, keep, landed, revertWhole, later, batchWithOther, checkHeldBack, db } = F;

const reason = (out) => out.entry?.reason ?? "";
const NAMES = (s) => new RegExp(`no longer holds landing ${s.landedSha.slice(0, 7)}`);
const { landingGoneText } = await import("../dist/git/landing-kept.js");

await row("B10 no record of the landing, only its trailer", async () => {
  const { w, s } = await landed("batch");
  db.db.prepare("DELETE FROM batch_landed_worker_tips WHERE project_id = ?").run(w.P);
  db.db.prepare("DELETE FROM mainline_landed_commits WHERE project_id = ?").run(w.P);
  revertWhole(w, s);
  checkHeldBack("B10 no record of the landing", w, s, await batchWithOther(w, s));
});

await row("B11 the newest record is the one asked", async () => {
  const { w, s } = await landed("batch");
  later(s);
  await F.confirmRefusedThenReviewed("B11 the later work", w, s);
  let second; // the tip the gate saw: the branch after Loom's union-merge, which a retained branch still has
  w.onGate = () => { second = sh(s.worktreePath, "rev-parse", "HEAD"); };
  const c = await w.confirm(s);
  w.onGate = null;
  check("B11 precondition: the later work landed on its own", c.merged === true && onMain(w, "c.txt") === "c1", c);
  keep(w, { ...s, tip: second });
  sh(w.repo, "revert", "--no-edit", "HEAD");
  write(s.worktreePath, "d.txt", "d\n");
  commit(s.worktreePath, "feat(test): more work");
  await F.batchRefusedThenReviewed("B11 more work", w, s);
  const out = await batchWithOther(w, s);
  check("B11: the second landing was reverted, so it is held back", out.entry?.started === false && onMain(w, "c.txt") === "-" && onMain(w, "d.txt") === "-", out.r);
  check("B11: the way on starts after the second landing", reason(out).includes(second.slice(0, 8)), reason(out));
});

await row("B12 two recorded tips that are not one line", async () => {
  const w = await F.world();
  const s = await w.worker("subject", { "x.txt": "x\n" });
  const base = sh(w.repo, "rev-parse", "main");
  sh(s.worktreePath, "checkout", "-q", "--detach", base);
  write(s.worktreePath, "y.txt", "y\n");
  const y = commit(s.worktreePath, "feat(test): y");
  sh(s.worktreePath, "checkout", "-q", s.branch);
  sh(s.worktreePath, "merge", "-q", "--no-edit", y);
  write(w.repo, "x.txt", "x\n");
  const Lx = commit(w.repo, "feat: x lands");
  write(w.repo, "y.txt", "y\n");
  const Ly = commit(w.repo, "feat: y lands");
  sh(w.repo, "revert", "--no-edit", Ly);
  db.recordBatchLandedWorkerTip(w.P, "primary", s.branch, s.tip, Lx);
  db.recordBatchLandedWorkerTip(w.P, "primary", s.branch, y, Ly);
  await F.batchRefusedThenReviewed("B12", w, s); // the merge of the two tips has changes against this main (card 5a432ac6)
  const out = await batchWithOther(w, s);
  check("B12: the tip that main no longer holds holds the branch back", out.entry?.started === false && onMain(w, "y.txt") === "-", out.r);
  check("B12: it is the landed check that holds it, not the review rule", out.entry?.heldByLandedCheck === true, out.entry);
});

// The same two tips the other way round: whichever of the two is asked first, one of B12 and B12b asks a kept one first.
await row("B12b the other of two tips is the one main lost", async () => {
  const w = await F.world();
  const s = await w.worker("subject", { "x.txt": "x\n" });
  const base = sh(w.repo, "rev-parse", "main");
  sh(s.worktreePath, "checkout", "-q", "--detach", base);
  write(s.worktreePath, "y.txt", "y\n");
  const y = commit(s.worktreePath, "feat(test): y");
  sh(s.worktreePath, "checkout", "-q", s.branch);
  sh(s.worktreePath, "merge", "-q", "--no-edit", y);
  write(w.repo, "x.txt", "x\n");
  const Lx = commit(w.repo, "feat: x lands");
  write(w.repo, "y.txt", "y\n");
  const Ly = commit(w.repo, "feat: y lands");
  sh(w.repo, "revert", "--no-edit", Lx);
  db.recordBatchLandedWorkerTip(w.P, "primary", s.branch, s.tip, Lx);
  db.recordBatchLandedWorkerTip(w.P, "primary", s.branch, y, Ly);
  await F.batchRefusedThenReviewed("B12b", w, s);
  const out = await batchWithOther(w, s);
  check("B12b: the tip that main no longer holds holds the branch back", out.entry?.heldByLandedCheck === true && onMain(w, "x.txt") === "-", out.r);
});

await row("B13 a check that could not be read", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  later(s);
  await F.batchRefusedThenReviewed("B13", w, s);
  for (const [what, call] of [["the merge preview", "merge-tree"], ["the lookup", "log"]]) {
    // Only this branch's reads fail: the preview runs for it alone, the lookup names it.
    w.fault = (args) => args[0] === call && (call === "merge-tree" || args.some((a) => a.includes(s.branch)));
    const out = await batchWithOther(w, s, `u${call.slice(0, 3)}`);
    check(`B13 ${what} unread: not started, main unchanged`, out.entry?.started === false && onMain(w, "a.txt") === "-", out.r);
    check(`B13 ${what} unread: says it could not check and that a later call asks again`, /could not check/.test(reason(out)) && /asks again/.test(reason(out)), reason(out));
    check(`B13 ${what} unread: the other candidate landed`, out.otherLanded, out.r);
    w.fault = null;
  }
  const again = await batchWithOther(w, s, "after");
  check("B13: the later call asked again and now names the landing", NAMES(s).test(reason(again)), reason(again));
});

await row("B14 the notice", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  later(s);
  await F.batchRefusedThenReviewed("B14", w, s);
  const before = w.nudges.length;
  const budget = w.svc.syncAttachBudgetMs;
  check("B14 precondition: the service has the budget field this row turns down", typeof budget === "number");
  w.svc.syncAttachBudgetMs = 1;
  const other = await w.worker("other", { "other.txt": "o\n" });
  const third = await w.worker("third", { "third.txt": "t\n" });
  const r = await w.batch([s, other, third]);
  check("B14 precondition: the call answered pending", r.status === "pending", r);
  const notice = () => w.nudges.slice(before).find((n) => /\[loom:merge-batch-(done|failed)\]/.test(n));
  await waitUntil(() => notice() !== undefined, { timeoutMs: 120_000, intervalMs: 50, label: "merge-batch notice" });
  w.svc.syncAttachBudgetMs = budget;
  check("B14: the notice carries the reason", /no longer holds landing/.test(notice()), notice());
  check("B14: the notice does not tell the manager to re-run worker_merge_confirm", !/re-run worker_merge_confirm/.test(notice()), notice());
});

const LONG = "release/2026-q4-stable-hardening";

await row("T1 every way on stands within what a notice shows, for a long mainline name", async () => {
  const sha = (c) => c.repeat(40);
  const gone = { state: "gone", tip: sha("a"), landedSha: sha("b"), mainline: LONG };
  const newer = { ...gone, tips: [gone.tip], newer: true, work: true, branchTip: sha("d"), baseSha: sha("e") };
  for (const [name, value, gated, way] of [
    ["unchanged, with a gate", { ...newer, newer: false, work: false }, true, "worker_merge_confirm finishes it"],
    ["unchanged, no gate", { ...newer, newer: false, work: false }, false, "close the card by hand"],
    ["merges only", { ...newer, work: false }, true, "Only merges since"],
    ["new work", newer, true, "On a new card: `git cherry-pick --no-merges dddddddd --not aaaaaaaa eeeeeeee`"],
    ["two tips, new work and two merges to look at", { ...newer, tips: [sha("a"), sha("b")], ownMerges: [sha("f"), sha("9")] }, true, "`git cherry-pick --no-merges dddddddd --not aaaaaaaa bbbbbbbb eeeeeeee`; merge fffffff (and 1 more) may have own changes, look at them"],
    ["only merges to look at", { ...newer, work: false, ownMerges: [sha("f"), sha("9")] }, true, "merge fffffff (and 1 more) may have own changes, look at them"],
  ]) {
    const text = landingGoneText(value, gated);
    const shown = text.slice(0, 220);
    // With a merge note the revert sentence is what a long name may cut.
    check(`T1 ${name}: the way out is whole inside 220 characters`, shown.includes(way) && (!!value.ownMerges || shown.includes("revert the revert")), [text.indexOf("revert the revert"), text]);
  }
});

await row("B15 a mainline that is not called main", async () => {
  const { w, s } = await landed("batch", { mainline: LONG });
  revertWhole(w, s);
  later(s);
  await F.batchRefusedThenReviewed("B15", w, s);
  const out = await batchWithOther(w, s);
  checkHeldBack("B15 long mainline", w, s, out);
  check("B15: the text names that mainline, and the way out is there", reason(out).startsWith(`${LONG} no longer holds`) && F.wayOut(reason(out))?.includes(`--not ${s.tip.slice(0, 8)}`), reason(out));
});

await row("B16 a second registered repository", async () => {
  const { w, s } = await landed("batch", { second: true });
  revertWhole(w, s);
  later(s);
  await F.batchRefusedThenReviewed("B16", w, s);
  checkHeldBack("B16 second repository", w, s, await batchWithOther(w, s));
});

const laterCard = (w) => { write(w.repo, "a.txt", "a2\n"); commit(w.repo, "feat: another card changes a"); };

await row("B18 of two repositories only the primary has a gate command", async () => {
  const { w, s } = await landed("batch", { second: true });
  laterCard(w);
  w.secondGateless();
  const out = await batchWithOther(w, s);
  check("B18: the subject's own repository decides: closed by hand", /close the card by hand/.test(reason(out)) && !/worker_merge_confirm/.test(reason(out)), reason(out));
});

await row("B19 the merge gate off, or on an interval, with a gate command", async () => {
  for (const [name, interval] of [["off", undefined], ["on an interval", 5]]) {
    const { w, s } = await landed("batch");
    laterCard(w);
    w.gateOff(interval);
    const out = await batchWithOther(w, s);
    check(`B19 gate ${name}: the text says a confirm finishes it`, /worker_merge_confirm finishes it/.test(reason(out)), reason(out));
    const c = await w.confirm(s);
    check(`B19 gate ${name}: and it does, adding nothing`, c.merged === true && onMain(w, "a.txt") === "a2", c);
  }
});

/** After a revert, merge main and write `own.txt` into the merge commit itself. */
const mergeWithOwnChange = (s) => {
  sh(s.worktreePath, "merge", "-q", "--no-commit", "--no-ff", "main");
  write(s.worktreePath, "own.txt", "o\n");
  return commit(s.worktreePath, "chore: merge main and fix a call site");
};

await row("B20 a merge with a change of its own, alone", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  const m = mergeWithOwnChange(s);
  await F.batchRefusedThenReviewed("B20", w, s);
  const out = await batchWithOther(w, s);
  check("B20: the merge is named, and it is never called no new work", reason(out).includes(`merge ${m.slice(0, 7)} may have own changes`) && !/no new work|cherry-pick/.test(reason(out)), reason(out));
});

await row("B21 a merge with a change of its own, then a commit", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  const m = mergeWithOwnChange(s);
  later(s);
  await F.batchRefusedThenReviewed("B21", w, s);
  const out = await batchWithOther(w, s);
  check("B21: the command and the merge are both named", !!F.wayOut(reason(out)) && reason(out).includes(`merge ${m.slice(0, 7)} may have own changes`), reason(out));
  const fresh = await w.worker("fresh", { "note.txt": "n\n" });
  F.takeWayOut(fresh.worktreePath, reason(out));
  await w.batch([fresh, await w.worker("beside", { "beside.txt": "b\n" })]);
  check("B21: the command brings the later commit only, as the text says", onMain(w, "c.txt") === "c1" && onMain(w, "own.txt") === "-" && onMain(w, "a.txt") === "-", [onMain(w, "c.txt"), onMain(w, "own.txt"), onMain(w, "a.txt")]);
});

await row("B23 two merges with changes of their own, then a commit", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  const first = mergeWithOwnChange(s);
  write(w.repo, "n.txt", "n\n");
  commit(w.repo, "feat: unrelated");
  sh(s.worktreePath, "merge", "-q", "--no-commit", "--no-ff", "main");
  write(s.worktreePath, "own2.txt", "o\n");
  commit(s.worktreePath, "chore: merge main and fix another");
  later(s);
  await F.batchRefusedThenReviewed("B23", w, s);
  const out = await batchWithOther(w, s);
  check("B23: the number of merges to look at is right", reason(out).includes(`merge ${first.slice(0, 7)} (and 1 more) may have own changes`), reason(out));
});

await row("B22 two landed tips that are not one line, both lost", async () => {
  const w = await F.world();
  const s = await w.worker("subject", { "x.txt": "x\n" });
  const base = sh(w.repo, "rev-parse", "main");
  sh(s.worktreePath, "checkout", "-q", "--detach", base);
  write(s.worktreePath, "y.txt", "y\n");
  const y = commit(s.worktreePath, "feat(test): y");
  sh(s.worktreePath, "checkout", "-q", s.branch);
  sh(s.worktreePath, "merge", "-q", "--no-edit", y);
  later(s);
  write(w.repo, "x.txt", "x\n");
  const Lx = commit(w.repo, "feat: x lands");
  write(w.repo, "y.txt", "y\n");
  const Ly = commit(w.repo, "feat: y lands");
  sh(w.repo, "revert", "--no-edit", Ly);
  sh(w.repo, "revert", "--no-edit", Lx);
  db.recordBatchLandedWorkerTip(w.P, "primary", s.branch, s.tip, Lx);
  db.recordBatchLandedWorkerTip(w.P, "primary", s.branch, y, Ly);
  await F.batchRefusedThenReviewed("B22", w, s);
  const out = await batchWithOther(w, s);
  const fresh = await w.worker("fresh", { "note.txt": "n\n" });
  F.takeWayOut(fresh.worktreePath, reason(out));
  await w.batch([fresh, await w.worker("beside", { "beside.txt": "b\n" })]);
  check("B22: the command leaves out both lost tips", onMain(w, "c.txt") === "c1" && onMain(w, "x.txt") === "-" && onMain(w, "y.txt") === "-", [onMain(w, "c.txt"), onMain(w, "x.txt"), onMain(w, "y.txt")]);
});

await row("B17 a revert of the revert after a red batch is not answered from the cache", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  const reverted = F.mainTip(w); // by sha below: the refused batch lands its other candidate on top of it
  later(s);
  await F.batchRefusedThenReviewed("B17", w, s);
  const workers = [s, await w.worker("one", { "one.txt": "1\n" }), await w.worker("two", { "two.txt": "2\n" })];
  w.gatePasses = false;
  const red = await w.batch(workers);
  check("B17 precondition: a red batch that held the subject back", red.ok === false && red.fallback.find((f) => f.workerSessionId === s.id)?.heldByLandedCheck === true, red);
  w.gatePasses = true;
  sh(w.repo, "revert", "--no-edit", reverted);
  const again = await w.batch(workers);
  check("B17: the same call runs afresh and lands it", again.cacheHit === undefined && onMain(w, "c.txt") === "c1", again);
});

process.exit(F.finish());
