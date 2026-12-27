import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A CONFIRM AND WHAT A BRANCH GOT SINCE ITS LANDING (card 5a432ac6): a finished card answered "merged" from the
// cache for a commit that never landed, and a reopened one landed it unreviewed. Real git, real SessionService, the
// real worker_merge and worker_merge_confirm tools, a fake green gate.
//
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/merge-late-commit-review-solo.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { useOwnLoomHome, registerForCleanup } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("lcrs-");
requireHermeticEnv();
// S8 spawns a worker (faked pty), which writes the engine's trust file: give it a home of its own.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lcrs-home-"));
registerForCleanup(home);
process.env.USERPROFILE = home;
process.env.HOME = home;
const F = await import("./_landed-work-fixture.mjs");
const { mainlineWatermarkKey } = await import("../dist/git/mainline-watch.js");
const { check, row, sh, write, commit, onMain, mainTip, landed, later, db } = F;

const done = (s) => db.updateTask(s.taskId, { columnKey: "done" });
const REVIEW_FIRST = /^The manager session reviews first: worker_merge on this worker, then worker_merge_confirm\./;

function checkRefused(label, w, before, r, text) {
  check(`${label}: not merged`, r.merged === false, r);
  check(`${label}: main did not move`, mainTip(w) === before, [before, mainTip(w)]);
  check(`${label}: the text says so`, text.test(r.reason ?? ""), r);
}

await row("S1 Done card, same daemon, late commit", async () => {
  const { w, s } = await landed("solo");
  done(s);
  later(s);
  const before = mainTip(w);
  const r = await w.confirm(s);
  checkRefused("S1", w, before, r, /has 1 commit after its landing that no review covers\. Not landed\./);
  check("S1: not answered from the cache", r.servedFromCache === undefined, r);
  check("S1: the call says why it ran again", r.supersededBy === "branch-moved", r);
});

await row("S2 reopened, never reviewed, then reviewed", async () => {
  const { w, s } = await landed("solo");
  later(s);
  const before = mainTip(w);
  const r = await w.confirm(s);
  checkRefused("S2", w, before, r, REVIEW_FIRST);
  check("S2: it is a reviewed-tip refusal", r.reviewedTipMoved === true, r);
  const reviewed = await w.review(s);
  check("S2: worker_merge names what came since the landing", /LANDED BEFORE: 1 commit\(s\) on this branch since its landing, newest first: "feat\(test\): later work"/.test(reviewed.warning ?? ""), reviewed.warning);
  const after = await w.confirm(s);
  check("S2: after the review it lands", after.merged === true && onMain(w, "c.txt") === "c1", after);
});

await row("S3 Done card after a restart", async () => {
  const { w, s } = await landed("solo");
  done(s);
  later(s);
  await w.restart();
  const before = mainTip(w);
  checkRefused("S3", w, before, await w.confirm(s), REVIEW_FIRST);
});

await row("S4 Done card, folder kept, nothing new", async () => {
  const { w, s } = await landed("solo");
  done(s);
  const before = mainTip(w);
  const r = await w.confirm(s);
  check("S4: the clean-up call still answers merged, from the cache", r.merged === true && r.servedFromCache === true, r);
  check("S4: main did not move", mainTip(w) === before);
  // F4: the watermark cannot be read while the checkout holds the late commit, so HEAD would answer "nothing new".
  const late = later(s);
  sh(w.repo, "checkout", "-q", "-b", "other", late);
  db.setMeta(mainlineWatermarkKey(w.P, "primary"), "garbage");
  const again = await w.confirm(s);
  check("S4 unreadable watermark: no cached merged is served", again.servedFromCache === undefined && again.merged === false, again);
});

await row("S5 a commit made after the confirm started", async () => {
  const { w, s } = await landed("solo");
  // Runs after the check at the start and before the gate's tip is taken.
  let made = false;
  w.svc.reapWorktreeUnlessClaimed = async () => { if (!made) { made = true; later(s); } };
  const before = mainTip(w);
  const r = await w.confirm(s);
  check("S5: the commit was made during the confirm", made);
  checkRefused("S5", w, before, r, REVIEW_FIRST);
  check("S5: refused at the squash point", /Refused at the squash point/.test(r.detailText ?? ""), r);
});

await row("S6 what cannot be read refuses, and is asked again", async () => {
  const { w, s } = await landed("solo");
  later(s);
  const before = mainTip(w);
  w.sinceFault = (args) => args[0] === "rev-list";
  checkRefused("S6", w, before, await w.confirm(s), /could not check what loom\/\S+ has since its landing \(git said: .*Call worker_merge_confirm again\./);
  w.sinceFault = null;
  checkRefused("S6 again", w, before, await w.confirm(s), REVIEW_FIRST);
  await w.review(s);
  // The check at the start can read, the one before the squash cannot.
  w.svc.reapWorktreeUnlessClaimed = async () => { w.sinceFault = (args) => args[0] === "rev-list"; };
  const squash = await w.confirm(s);
  checkRefused("S6 squash", w, before, squash, /could not check what loom\/\S+ has since its landing/);
  check("S6 squash: refused at the squash point", /Refused at the squash point/.test(squash.detailText ?? ""), squash);
});

await row("S7 the worktree is gone", async () => {
  const { w, s } = await landed("solo");
  done(s);
  later(s);
  sh(w.repo, "worktree", "remove", "--force", s.worktreePath);
  const before = mainTip(w);
  const r = await w.confirm(s);
  checkRefused("S7", w, before, r, /has commits after its landing and its worktree is gone\. On a new card: `git cherry-pick/);
});

await row("S8 the late commit conflicts with main", async () => {
  const { w, s } = await landed("solo", { spawns: true });
  write(s.worktreePath, "a.txt", "a2\n");
  commit(s.worktreePath, "feat(test): change a landed line");
  const before = mainTip(w);
  const r = await w.confirm(s);
  checkRefused("S8", w, before, r, /has commits after its landing that conflict with main\. On a new card: `git cherry-pick --no-merges /);
  check("S8: the command leaves out the landed tip", !!F.wayOut(r.reason)?.includes(`--not ${s.tip.slice(0, 8)}`), r.reason);
  await w.review(s);
  checkRefused("S8 reviewed", w, before, await w.confirm(s), /that conflict with main/);
  done(s);
  const spawned = await w.newCardWorker("carry the change over");
  F.takeWayOut(spawned.worktreePath, r.reason);
  const landedNew = await w.confirm(spawned);
  check("S8: the printed command, run on a new card, lands the change", landedNew.merged === true && onMain(w, "a.txt") === "a2", landedNew);
});

const lookAt = (reason) => /`git (log [^`]+)`/.exec(reason ?? "")?.[1];

await row("S9 main no longer has the landing commit", async () => {
  const { w, s } = await landed("solo");
  sh(w.repo, "reset", "-q", "--hard", `${s.landedSha}^`);
  later(s);
  const before = mainTip(w);
  w.sinceFault = (args) => args[0] === "rev-list" && args[1] === "--ignore-missing" && args.at(-1) === s.landedSha;
  checkRefused("S9 unreadable", w, before, await w.confirm(s), /could not check what loom\/\S+ has since its landing/);
  w.sinceFault = null;
  const folderThere = await w.confirm(s);
  checkRefused("S9 folder there", w, before, folderThere, /Loom cannot tell where that work is/);
  const reviewed = await w.review(s);
  check("S9: worker_merge counts no commits since a landing that is not on main", /LANDED BEFORE: Loom cannot tell where/.test(reviewed.warning ?? ""), reviewed.warning);
  sh(w.repo, "worktree", "remove", "--force", s.worktreePath);
  const gone = await w.confirm(s);
  checkRefused("S9 folder gone", w, before, gone, /^On a new card, take over what you want from `git log --oneline --no-merges /);
  check("S9: no cherry-pick is printed", F.wayOut(gone.reason) === undefined, gone.reason);
  const seen = lookAt(gone.reason) ? sh(w.repo, ...lookAt(gone.reason).split(" ")) : "";
  check("S9: the command shows the landed work too", seen.includes("feat(test): subject") && seen.includes("feat(test): later work"), seen);
});

await row("S10 a branch tip that was not read is not squashed", async () => {
  const w = await F.world();
  const s = await w.worker("subject", F.SUBJECT);
  w.gateless();
  const ref = `refs/heads/${s.branch}`;
  const moved = later(s);
  sh(s.worktreePath, "reset", "-q", "--hard", "HEAD~1");
  // The ref reads as missing from after the first check until after the second, then holds an unseen commit.
  const real = w.svc.reviewedTipVerdict.bind(w.svc);
  let calls = 0;
  w.svc.reviewedTipVerdict = async (...a) => {
    const rt = await real(...a);
    if (++calls === 1) sh(w.repo, "update-ref", "-d", ref);
    else sh(w.repo, "update-ref", ref, moved);
    return rt;
  };
  const before = mainTip(w);
  const r = await w.confirm(s);
  check("S10: the ref was hidden and came back", calls === 2, calls);
  checkRefused("S10", w, before, r, /could not read the tip of loom\/\S+/);
});

await row("S11 a second registered repository", async () => {
  const { w, s } = await landed("solo", { second: true });
  later(s);
  const before = mainTip(w);
  checkRefused("S11", w, before, await w.confirm(s), REVIEW_FIRST);
});

// A commit's subject is a worker's text, and what a failed look says can quote one: neither shows a credential.
await row("S12 a late commit whose subject holds a credential", async () => {
  const { w, s } = await landed("solo");
  write(s.worktreePath, "d.txt", "d1\n");
  commit(s.worktreePath, "chore(test): set _authToken=PLUM77 for https://bot:PLUM78@h.invalid/x");
  const reviewed = await w.review(s);
  const warning = reviewed.warning ?? "";
  check("S12: the subject is named, without its credentials", /LANDED BEFORE: 1 commit\(s\)/.test(warning) && warning.includes("chore(test): set _authToken=***") && !/PLUM/.test(warning), warning);
  w.svc.landingRecord = () => { throw new Error("cannot read https://bot:PLUM77@h.invalid/x"); };
  const failed = await w.review(s);
  check("S12: a failed look says why, without the credential", /could not check what came since the landing \(.*cannot read https:\/\/\*\*\*/.test(failed.warning ?? "") && !/PLUM/.test(failed.warning ?? ""), failed.warning);
});

process.exit(F.finish());
