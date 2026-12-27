import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// MERGE_BATCH, A HELD BRANCH, AND WHAT A BRANCH GOT SINCE ITS LANDING (card 5a432ac6). Real git, real
// SessionService, the real merge_batch, worker_merge and worker_merge_confirm tools, a fake green gate.
//
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/merge-late-commit-review-batch.mjs
import fs from "node:fs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { whileDying } from "./_landing-silent-git.mjs";

useOwnLoomHome("lcrb-");
requireHermeticEnv();
const F = await import("./_landed-work-fixture.mjs");
const { enterMergeQuarantine } = await import("../dist/git/merge-quarantine.js");
const { check, row, sh, write, onMain, mainTip, landed, later, keep, world, batchWithOther, db } = F;

const done = (s) => db.updateTask(s.taskId, { columnKey: "done" });

function checkNotBatched(label, w, s, out, text) {
  check(`${label}: not landed by the batch`, !(out.r.landed ?? []).some((l) => l.workerSessionId === s.id), out.r);
  check(`${label}: no solo confirm was started for it`, out.entry?.started === false, out.r.fallback);
  check(`${label}: the text says so`, text.test(out.entry?.reason ?? ""), out.entry);
  check(`${label}: the late commit is not on main`, onMain(w, "c.txt") === "-");
  check(`${label}: the other candidate landed`, out.otherLanded, out.r);
}

await row("B1 landed by a batch, then a solo confirm", async () => {
  const { w, s } = await landed("batch");
  later(s);
  const before = mainTip(w);
  const r = await w.confirm(s);
  check("B1: not merged", r.merged === false, r);
  check("B1: main did not move", mainTip(w) === before);
  check("B1: the text says so", /has 1 commit after its landing that no review covers/.test(r.reason ?? ""), r);
});

await row("B2 the batch door, Done card with its folder", async () => {
  const { w, s } = await landed("batch");
  done(s);
  later(s);
  w.sinceFault = (args) => args[0] === "rev-list";
  checkNotBatched("B2 unread", w, s, await batchWithOther(w, s, "o1"), /could not check what loom\/\S+ has since its landing/);
  w.sinceFault = null;
  // The old work is reverted on main too: in a batch the review is asked first.
  sh(w.repo, "revert", "--no-edit", sh(w.repo, "log", "--format=%H", "-1", "-F", "--grep=feat(test): subject", w.mainline));
  checkNotBatched("B2", w, s, await batchWithOther(w, s, "o2"), /after its landing that no review covers/);
  check("B2: the reverted work stays off main", onMain(w, "a.txt") === "-");
});

await row("B3 the batch door, folder gone", async () => {
  const { w, s } = await landed("batch");
  done(s);
  later(s);
  sh(w.repo, "worktree", "remove", "--force", s.worktreePath);
  checkNotBatched("B3", w, s, await batchWithOther(w, s), /its worktree is gone/);
});

await row("B4 the same batch again, both cards Done", async () => {
  const w = await world();
  const s = await w.worker("subject", F.SUBJECT);
  const partner = await w.worker("partner", { "partner.txt": "p\n" });
  const first = await w.batch([s, partner]);
  check("B4: setup landed both", first.landed?.length === 2, first);
  keep(w, s);
  done(s);
  later(s);
  const again = await w.batch([s, partner]);
  check("B4: not the cached answer", again.servedFromCache === undefined, again);
  const entry = (again.fallback ?? []).find((f) => f.workerSessionId === s.id);
  check("B4: the late commit is reported, not landed", /after its landing/.test(entry?.reason ?? "") && onMain(w, "c.txt") === "-", again);
  // B5: the late commit is reviewed, and the same batch is asked once more.
  await w.review(s);
  const reviewed = await w.batch([s, partner]);
  check("B5: not the cached answer", reviewed.servedFromCache === undefined, reviewed);
  // A batch that drops a candidate hands it to a solo confirm: this attaches to that one, or asks again after it.
  await w.confirm(s);
  check("B5: the reviewed commit is on main", onMain(w, "c.txt") === "c1", reviewed);
});

await row("B6 a branch tip the review check did not read is not assembled", async () => {
  const w = await world();
  const s = await w.worker("subject", F.SUBJECT);
  const partner = await w.worker("partner", { "partner.txt": "p\n" });
  const third = await w.worker("third", { "third.txt": "t\n" });
  // As when the ref reads as missing to the check and is back for the assembly.
  const real = w.svc.reviewedTipVerdict.bind(w.svc);
  w.svc.reviewedTipVerdict = async (...a) => ({ ...(await real(...a)), ...(a[0] === s.branch ? { tip: null } : {}) });
  const r = await w.batch([s, partner, third]);
  check("B6: it was not assembled", !(r.landed ?? []).some((l) => l.workerSessionId === s.id), r);
  check("B6: the others landed", onMain(w, "partner.txt") === "p" && onMain(w, "third.txt") === "t", r);
  check("B6: it is refused with the reason that no tip was read", (r.fallback ?? []).some((f) => f.workerSessionId === s.id && /the review check read no tip/.test(f.reason)), r.fallback);
});

await row("B7 never reviewed: one with its folder and one without land in a batch", async () => {
  const w = await world();
  const s = await w.worker("subject", F.SUBJECT);
  const gone = await w.worker("gone", { "gone.txt": "g\n" });
  sh(w.repo, "worktree", "remove", "--force", gone.worktreePath);
  const r = await w.batch([s, gone]);
  check("B7: both landed by the batch", [s, gone].every((x) => (r.landed ?? []).some((l) => l.workerSessionId === x.id)), r);
  check("B7: both are on main", onMain(w, "a.txt") === "a1" && onMain(w, "gone.txt") === "g", r);
});

await row("B8 the review chain is not answered", async () => {
  const { w, s } = await landed("batch");
  later(s);
  await w.review(s);
  write(s.worktreePath, "d.txt", "d1\n");
  F.commit(s.worktreePath, "feat(test): after the review");
  const before = mainTip(w);
  const died = await whileDying({ match: (a) => a.includes("rev-list") && a.includes("--count"), code: 1 }, () => w.confirm(s));
  check("B8: a call died", died.hits > 0, died.hits);
  check("B8: not merged, main did not move", died.r.merged === false && mainTip(w) === before, died.r);
  check("B8: says it could not check whether a review covers them", /could not check whether a review covers the new commits/.test(died.r.reason ?? ""), died.r);
  check("B8: claims neither that no review covers them nor that none is needed", !/no review covers|not needed|reviews first/.test(died.r.reason ?? ""), died.r);
});

await row("B9 a quarantine raised between the doors: the review refusal says to wait first", async () => {
  const { w, s } = await landed("batch");
  later(s);
  const real = w.svc.reviewedTipVerdict.bind(w.svc);
  w.svc.reviewedTipVerdict = async (...a) => {
    const verdict = await real(...a);
    if (a[0] === s.branch) enterMergeQuarantine(w.repo, "(test)", "test: raised between the doors");
    return verdict;
  };
  const out = await batchWithOther(w, s);
  check("B9: the late commit is not on main", onMain(w, "c.txt") === "-", out.r);
  check("B9: the wait stands in front of the text", /^Quarantined: no confirm until cleared\. .*worker_merge_confirm/.test(out.entry?.reason ?? ""), out.r);
});

await row("H1 a held branch is reviewed first, then lands its late range", async () => {
  const w = await world();
  const s = await w.worker("subject", F.SUBJECT);
  const partner = await w.worker("partner", { "partner.txt": "p\n" });
  let made = false;
  w.onGate = () => { if (!made) { made = true; later(s); } };
  const first = await w.batch([s, partner]);
  w.onGate = null;
  check("H1: setup retained the branch", made && onMain(w, "a.txt") === "a1" && onMain(w, "c.txt") === "-", first);
  const before = mainTip(w);
  const r = await w.confirm(s);
  check("H1: not merged without a review", r.merged === false && mainTip(w) === before, r);
  check("H1: the text says so", /has 1 commit after its landing that no review covers/.test(r.reason ?? ""), r);
  const reviewed = await w.review(s);
  check("H1: worker_merge shows the late range", reviewed.lateRange?.commitSubjects?.length === 1, reviewed);
  const after = await w.confirm(s);
  check("H1: it lands after the review", after.merged === true && onMain(w, "c.txt") === "c1", after);
});

await row("H2 held, and main no longer has the landing", async () => {
  const w = await world();
  const init = mainTip(w);
  const s = await w.worker("subject", F.SUBJECT);
  const partner = await w.worker("partner", { "partner.txt": "p\n" });
  let made = false;
  w.onGate = () => { if (!made) { made = true; later(s); } };
  const first = await w.batch([s, partner]);
  w.onGate = null;
  check("H2: setup retained the branch", made && onMain(w, "a.txt") === "a1", first);
  await w.review(s);
  sh(w.repo, "reset", "-q", "--hard", init);
  const offMain = /The earlier landing isn't on main: a confirm would leave its work out\. Look at `git log --oneline --no-merges /;
  const r = await w.confirm(s);
  check("H2: not merged", r.merged === false && mainTip(w) === init, r);
  check("H2: the text says so", offMain.test(r.reason ?? ""), r);
  check("H2: branch and folder are still there", sh(w.repo, "branch", "--list", s.branch) !== "" && fs.existsSync(s.worktreePath));
  const reviewed = await w.review(s);
  check("H2: worker_merge says the same and offers no late range", offMain.test(reviewed.warning ?? "") && reviewed.lateRange === undefined && !/LANDED BEFORE/.test(reviewed.warning ?? ""), reviewed);
  const batched = await batchWithOther(w, s);
  check("H2: the batch says the same", offMain.test(batched.entry?.reason ?? ""), batched.r);
  // A retention filed by the folder clean-up names no landing commit: only the ledger says where the work went, and
  // nothing else here would refuse.
  db.db.prepare("UPDATE orchestration_events SET detail_json = json_remove(detail_json, '$.landedSha') WHERE task_id = ? AND kind = 'batch_merge_branch_retained'").run(s.taskId);
  const bare = await w.confirm(s);
  check("H2 retention without a landing commit: not merged", bare.merged === false && onMain(w, "c.txt") === "-", bare);
  check("H2 retention without a landing commit: the text says so", offMain.test(bare.reason ?? ""), bare);
});

process.exit(F.finish());
