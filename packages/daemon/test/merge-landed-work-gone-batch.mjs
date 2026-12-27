import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// MERGE_BATCH AND LANDED WORK THAT MAIN NO LONGER HOLDS (card 9b8e00bd): a batch landed again what a person
// had reverted. Real git, real SessionService, the real merge_batch tool, a fake green gate.
// The records and the unread answers: merge-landed-work-gone-records.mjs. Healthy candidates: -healthy.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/merge-landed-work-gone-batch.mjs
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("lwgb-");
requireHermeticEnv();
const F = await import("./_landed-work-fixture.mjs");
const { check, row, sh, onMain, landed, revertWhole, revertPart, later, batchWithOther, checkHeldBack } = F;

const reason = (out) => out.entry?.reason ?? "";
const NAMES = (s) => new RegExp(`no longer holds landing ${s.landedSha.slice(0, 7)}`);

await row("B1 whole revert, unchanged", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  const out = await batchWithOther(w, s);
  checkHeldBack("B1 whole revert, unchanged", w, s, out);
  check("B1: the reason names the landing", NAMES(s).test(reason(out)), reason(out));
  check("B1: it says the branch has nothing newer and what finishes the card", /Nothing newer/.test(reason(out)) && /worker_merge_confirm/.test(reason(out)) && !/cherry-pick|rebase/.test(reason(out)), reason(out));
});

await row("B2 whole revert, new commit", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  later(s);
  await F.batchRefusedThenReviewed("B2", w, s); // the review is asked first, then "main no longer holds"
  const out = await batchWithOther(w, s);
  checkHeldBack("B2 whole revert, new commit", w, s, out);
  check("B2: the reason names both ways on", NAMES(s).test(reason(out)) && F.wayOut(reason(out))?.includes(`--not ${s.tip.slice(0, 8)}`) && /On a new card/.test(reason(out)) && /revert the revert/.test(reason(out)), reason(out));
  const at = reason(out).indexOf("revert the revert");
  check("B2: the ways on are inside what a notice shows (220 characters)", at > 0 && at + "revert the revert".length <= 220, reason(out));
});

await row("B3 part revert, unchanged", async () => {
  const { w, s } = await landed("batch");
  revertPart(w);
  checkHeldBack("B3 part revert, unchanged", w, s, await batchWithOther(w, s), { a: "a1" });
});

await row("B4 part revert, new commit", async () => {
  const { w, s } = await landed("batch");
  revertPart(w);
  later(s);
  await F.batchRefusedThenReviewed("B4", w, s);
  checkHeldBack("B4 part revert, new commit", w, s, await batchWithOther(w, s), { a: "a1" });
});

await row("B5 landed by a solo confirm", async () => {
  const { w, s } = await landed("solo");
  revertWhole(w, s);
  later(s);
  await F.batchRefusedThenReviewed("B5", w, s);
  checkHeldBack("B5 landed by a solo confirm", w, s, await batchWithOther(w, s));
});

await row("B6 commitTrailers off", async () => {
  const { w, s } = await landed("batch", { trailersOff: true });
  revertWhole(w, s);
  later(s);
  await F.batchRefusedThenReviewed("B6", w, s);
  checkHeldBack("B6 commitTrailers off", w, s, await batchWithOther(w, s));
});

await row("B7 main merged into the branch after the revert", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  sh(s.worktreePath, "merge", "-q", "--no-edit", "main");
  // The merged tip still carries what main reverted, so landing it would change main: a merge with changes of its own.
  await F.batchRefusedThenReviewed("B7", w, s);
  const out = await batchWithOther(w, s);
  checkHeldBack("B7 main merged into the branch after the revert", w, s, out);
  check("B7: merges only, so no confirm is advised", /Only merges since/.test(reason(out)) && !/worker_merge_confirm|rebase --onto|cherry-pick/.test(reason(out)), reason(out));
});

await row("B8 no gateCommand: every candidate goes to a solo confirm", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  later(s);
  w.gateless();
  await F.batchRefusedThenReviewed("B8", w, s); // with no gate, so the refusal is shown on the path this row is about
  checkHeldBack("B8 no gateCommand", w, s, await batchWithOther(w, s));
});

await row("B9 fewer than two candidates", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  later(s);
  // Its own refusal and review: the shared helper adds a second candidate, which is another path.
  const before = F.mainTip(w);
  const unreviewed = await w.batch([s]);
  const refused = unreviewed.fallback.find((f) => f.workerSessionId === s.id);
  check("B9 one candidate: without a review it is refused for the missing review", refused?.started === false && F.NEEDS_REVIEW.test(refused.reason ?? ""), unreviewed);
  check("B9 one candidate: that refusal left main unmoved", F.mainTip(w) === before);
  await F.reviewRecorded("B9 one candidate", w, s);
  const r = await w.batch([s]);
  const entry = r.fallback.find((f) => f.workerSessionId === s.id);
  check("B9 one candidate: no solo confirm was started", entry?.started === false, r);
  check("B9 one candidate: it is marked as held by the landed check", entry?.heldByLandedCheck === true, entry);
  check("B9 one candidate: main is as the person left it", onMain(w, "a.txt") === "-" && onMain(w, "c.txt") === "-");
});

process.exit(F.finish());
