import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// WORKER_MERGE_CONFIRM AND LANDED WORK THAT MAIN NO LONGER HOLDS (card 9b8e00bd): a branch with commits
// after its landing put reverted content back. A branch with nothing newer is left as it was (card d8961a90).
// Real git, real SessionService, the real worker_merge_confirm tool, a fake green gate.
//
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/merge-landed-work-gone-solo.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { useOwnLoomHome, registerForCleanup } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("lwgs-");
requireHermeticEnv();
// S11 spawns a worker (faked pty), which writes the engine's trust file: give it a home of its own.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lwgs-home-"));
registerForCleanup(home);
process.env.USERPROFILE = home;
process.env.HOME = home;
const { whileDying } = await import("./_landing-silent-git.mjs");
const F = await import("./_landed-work-fixture.mjs");
const { check, row, sh, write, commit, onMain, mainTip, landed, revertWhole, revertPart, later, db } = F;

async function checkRefused(label, w, s) {
  const before = mainTip(w);
  const r = await w.confirm(s);
  check(`${label}: not merged`, r.merged === false, r);
  check(`${label}: main did not move`, mainTip(w) === before && onMain(w, "c.txt") === "-");
  check(`${label}: the text names the landing and both ways on`, new RegExp(`no longer holds landing ${s.landedSha.slice(0, 7)}`).test(r.reason ?? "")
    && !!F.wayOut(r.reason)?.includes(`--not ${s.tip.slice(0, 8)}`) && /On a new card/.test(r.reason ?? "") && /revert the revert/.test(r.reason ?? ""), r);
  check(`${label}: the branch is kept`, sh(w.repo, "branch", "--list", s.branch) !== "");
  return r;
}

await row("S1 gated, whole revert, new commit", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  later(s);
  await checkRefused("S1 gated", w, s);
  const again = await w.confirm(s);
  check("S1: a second call asks again, no cached answer", again.merged === false && again.cacheHit === undefined, again);
  sh(w.repo, "revert", "--no-edit", "HEAD");
  await F.confirmRefusedThenReviewed("S1 reverted back", w, s);
  const back = await w.confirm(s);
  check("S1: after a revert of the revert the same branch lands", back.merged === true && onMain(w, "c.txt") === "c1" && onMain(w, "a.txt") === "a1", back);
});

await row("S2 no gateCommand", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  later(s);
  w.gateless();
  await checkRefused("S2 no gateCommand", w, s);
});

await row("S3 commitTrailers off", async () => {
  const { w, s } = await landed("solo", { trailersOff: true });
  s.landedSha = sh(w.repo, "rev-parse", "main");
  revertWhole(w, s);
  later(s);
  await checkRefused("S3 commitTrailers off", w, s);
});

await row("S4 part revert, main merged into the branch", async () => {
  const { w, s } = await landed("solo");
  revertPart(w);
  sh(s.worktreePath, "merge", "-q", "--no-edit", "main");
  later(s);
  const before = mainTip(w);
  const r = await w.confirm(s);
  check("S4 main merged in by hand: not merged, main did not move", r.merged === false && mainTip(w) === before && onMain(w, "b.txt") === "-", r);
  // The late commit is unreviewed, so the review rule would refuse too: say which check this row is about.
  check("S4: it is the landed check that refuses", new RegExp(`no longer holds landing ${s.landedSha.slice(0, 7)}`).test(r.reason ?? ""), r);
});

await row("S5 unchanged branch, changed by a later card", async () => {
  const { w, s } = await landed("batch");
  write(w.repo, "a.txt", "a2\n");
  commit(w.repo, "feat: another card changes a");
  const r = await w.confirm(s);
  check("S5 nothing newer on the branch: finished as before", r.merged === true && onMain(w, "a.txt") === "a2", r);
});

await row("S6 kept on main, plus a new commit", async () => {
  const { w, s } = await landed("batch");
  later(s);
  await F.confirmRefusedThenReviewed("S6", w, s);
  const r = await w.confirm(s);
  check("S6 kept on main: the new work lands", r.merged === true && onMain(w, "c.txt") === "c1", r);
});

await row("S7 a check that could not be read", async () => {
  const { w, s } = await landed("batch");
  revertWhole(w, s);
  later(s);
  const before = mainTip(w);
  w.fault = (args) => args[0] === "merge-tree";
  const r = await w.confirm(s);
  check("S7 unread: refused, main did not move", r.merged === false && mainTip(w) === before, r);
  check("S7 unread: says it could not look and to run it again", /could not tell/.test(r.reason ?? "") && /again/.test(r.detailText ?? ""), r);
  w.fault = null;
  await checkRefused("S7 asked again", w, s);
});

await row("S8 held branch: late commits after a revert of the first part", async () => {
  const w = await F.world();
  const s = await w.worker("subject", F.SUBJECT);
  const partner = await w.worker("partner", { "partner.txt": "p\n" });
  let once = false;
  w.onGate = () => { if (once) return; once = true; write(s.worktreePath, "late.txt", "l\n"); commit(s.worktreePath, "feat(test): late"); };
  const b = await w.batch([s, partner]);
  check("S8 precondition: the branch is held", !!b.landed.find((l) => l.workerSessionId === s.id)?.branchAdvancedDuringGate, b);
  sh(w.repo, "revert", "--no-edit", sh(w.repo, "log", "--format=%H", "-1", "-F", "--grep=feat(test): subject", "main"));
  await F.confirmRefusedThenReviewed("S8", w, s);
  const r = await w.confirm(s);
  check("S8: the late commits land", r.merged === true && onMain(w, "late.txt") === "l", r);
  check("S8: the reverted first part stays out", onMain(w, "a.txt") === "-" && onMain(w, "b.txt") === "-", [onMain(w, "a.txt"), onMain(w, "b.txt")]);
});

await row("S9 the production git handle: a git that dies without a word, at both doors", async () => {
  const { w, s } = await landed("batch", { realGit: true });
  revertWhole(w, s);
  later(s);
  // Reviewed before the fault is switched on (card 5a432ac6). The batch door asks for the review first, so its landed
  // check would not be reached. The confirm door asks the landed check first; there the review keeps the row red if
  // silence were read as "no branch".
  await F.batchRefusedThenReviewed("S9", w, s);
  const before = mainTip(w);
  // The read that says whether the branch exists: taken for silence, it says "no branch" and the content lands.
  const swap = { match: (args) => args.includes("--no-walk") && args.includes(`refs/heads/${s.branch}`), code: 1 };
  const solo = await whileDying(swap, () => w.confirm(s));
  check("S9 confirm: the swap hit, the confirm refused, main did not move", solo.hits > 0 && solo.r.merged === false && mainTip(w) === before, solo);
  const other = await w.worker("other", { "other.txt": "o\n" });
  const batch = await whileDying(swap, () => w.batch([s, other]));
  const entry = batch.r.fallback?.find((f) => f.workerSessionId === s.id);
  check("S9 batch: the swap hit, the branch is held back as unchecked, nothing of it landed", batch.hits > 0 && entry?.heldByLandedCheck === true && /could not check/.test(entry.reason) && onMain(w, "a.txt") === "-", batch);
});

await row("S10 a second registered repository", async () => {
  const { w, s } = await landed("batch", { second: true });
  revertWhole(w, s);
  later(s);
  await checkRefused("S10 second repository", w, s);
});

await row("S12 one tip with two recorded landings, trailers off", async () => {
  const { w, s } = await landed("batch", { trailersOff: true });
  write(w.repo, "n.txt", "n\n");
  db.recordBatchLandedWorkerTip(w.P, "primary", s.branch, s.tip, commit(w.repo, "feat: another landing"));
  sh(w.repo, "revert", "--no-edit", s.landedSha);
  const before = mainTip(w);
  const r = await w.confirm(s);
  check("S12: the confirm does not land the reverted work", r.merged === false && mainTip(w) === before && onMain(w, "a.txt") === "-", r);
  check("S12: it does not name a confirm as the way on", !/worker_merge_confirm/.test(r.reason ?? ""), r.reason);
});

await row("S11 the way out as a manager takes it: a new card, a worker_spawn, the printed command, a confirm", async () => {
  const { w, s } = await landed("batch", { spawns: true });
  revertWhole(w, s);
  later(s);
  const refused = await w.confirm(s);
  const spawned = await w.newCardWorker("the new work of subject");
  check("S11: the new card's worker has its own folder and branch", spawned.worktreePath !== s.worktreePath && spawned.branch !== s.branch, spawned);
  F.takeWayOut(spawned.worktreePath, refused.reason);
  const r = await w.confirm(spawned);
  check("S11: it lands", r.merged === true, r);
  check("S11: only the new work lands", onMain(w, "c.txt") === "c1" && onMain(w, "a.txt") === "-" && onMain(w, "b.txt") === "-", [onMain(w, "a.txt"), onMain(w, "b.txt"), onMain(w, "c.txt")]);
});

process.exit(F.finish());
