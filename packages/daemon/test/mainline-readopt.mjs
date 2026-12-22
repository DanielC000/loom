import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 59af786c — `mainline_readopt`: a manager (own project) or the Platform Lead (explicit projectId) re-adopts a repo's
// CURRENT mainline head, through the SAME `SessionService.readoptMainline` the human reset route uses. REAL git on temp repos.
//   (OK)   success: W + the branch trust record are rewritten, the alert marker is cleared, `mainline_readopted` AND a
//          `mainline_moved_outside_loom` (source agent-readopt) event are filed, the response lists the blessed commits, an
//          owner notice exists.
//   (CAS)  a stale expectedTip is refused with the live tip named; nothing written.
//   (DET)  a detached head is refused (no agent-triggered pure purge); nothing written.
//   (BR)   a branch other than the mainline is refused; a missing mainline (no W, no origin/HEAD) is refused; origin/HEAD is the fallback.
//   (FWD)  forward-only: a rewind and a divergence are refused naming the human path; the HUMAN path still accepts the same state.
//   (NOPRIOR) no previously trusted sha ⇒ refused.  (ARGS) empty / over-long reason, short expectedTip ⇒ refused.
//   (NOTICE) a repeat re-adopt refreshes the still-open notice; after a dismiss a fresh one is filed.
//   (RELBUMP) a release `npm version` porcelain commit outside Loom freezes trust at the next landing; readopt recovers it; (RELBUMP-RAW) the same via a raw update-ref is refused.
//   (SURF) the tool is on the manager and platform routers and absent from the worker's.  (PLAT) platform success + unknown project.
// Run: 1) build daemon (pnpm build), 2) node test/mainline-readopt.mjs
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
useOwnLoomHome("loom-mro-");
import { requireHermeticEnv } from "./_guard.mjs";
requireHermeticEnv(); // textually before this file's own enterMergeQuarantine( call, below — see merge-quarantine-loom-home-guard.mjs

import {
  loadPcbDistModules, makeFixtureKit, git, commitAll, GIT_ID, callTool, listToolNames,
} from "./_project-checkout-branch-fixture.mjs";

const mods = await loadPcbDistModules();
const { Db, PlatformMcpRouter, MW, enterMergeQuarantine, clearMergeQuarantine } = mods;
const db = new Db();
const { makeFixture } = makeFixtureKit(db, mods);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

let seq = 0;
const commit = (repo, tag) => {
  fs.writeFileSync(path.join(repo, `${tag}-${++seq}.txt`), `${tag}\n`);
  commitAll(repo, `feat(x): ${tag}`, GIT_ID);
  return git(repo, "rev-parse", "HEAD");
};
/** A fresh fixture whose main has W + trust at tip0, then `n` raw commits on top (tip = returned `tip`). */
function setup(label, n = 2) {
  const fx = makeFixture(label);
  const tip0 = fx.canonHead();
  db.setMeta(MW.mainlineWatermarkKey(fx.projId, "primary"), JSON.stringify({ branch: fx.main, sha: tip0 }));
  db.setMainlineBranchTrust(fx.projId, "primary", fx.main, tip0);
  let tip = tip0;
  for (let i = 0; i < n; i++) tip = commit(fx.repo, `${label}-c${i}`);
  return { fx, tip0, tip };
}
const readoptEvents = (fx) => db.listEventsSince(0, 100000).filter((e) => e.kind === "mainline_readopted" && e.detail?.projectId === fx.projId);
const snapshot = (fx) => JSON.stringify([db.getMeta(MW.mainlineWatermarkKey(fx.projId, "primary")), db.getMainlineBranchTrust(fx.projId, "primary", fx.main), readoptEvents(fx).length, fx.mwEvents().length]);
const call = (fx, args) => fx.call("mainline_readopt", args);

try {
  // ===== (OK) success =====
  {
    const { fx, tip0, tip } = setup("ok");
    db.setMeta(fx.alertKey, JSON.stringify({ branch: fx.main, from: tip0, to: tip, evidence: ["untrusted-tip-mismatch"], suspectShas: [tip], expectedBranch: fx.main, source: "landing", nudgedAt: new Date().toISOString() }));
    const r = await call(fx, { expectedTip: tip, reason: "reviewed both commits; plain hand commits" });
    check("(OK) ok:true with a readopt block", r.ok === true && r.readopt?.newSha === tip && r.readopt?.previousTrustedSha === tip0);
    check("(OK) W and the branch trust record are the new tip", fx.watermark()?.sha === tip && fx.watermark()?.branch === fx.main && fx.trust(fx.main) === tip);
    check("(OK) the alert marker is cleared", db.getMeta(fx.alertKey) === undefined);
    check("(OK) the response lists exactly the 2 blessed commits, newest first, with subjects", r.readopt.commits.length === 2 && r.readopt.commits[0].sha === tip && /ok-c1/.test(r.readopt.commits[0].subject) && r.readopt.commitsTruncated === false);
    const ev = readoptEvents(fx);
    check("(OK) exactly ONE mainline_readopted event naming actor session+role, from/to, reason, commit count",
      ev.length === 1 && ev[0].detail.actor.sessionId === fx.mgrId && ev[0].detail.actor.role === "manager" && ev[0].detail.from.sha === tip0 && ev[0].detail.to.sha === tip && /plain hand commits/.test(ev[0].detail.reason) && ev[0].detail.commitCount === 2);
    check("(OK) the event id is the one returned", ev[0].id === r.readopt.eventId);
    check("(OK) the companion mainline_moved_outside_loom row says agent-readopt, not human-reset", fx.mwEvents().some((e) => e.detail.source === "agent-readopt" && e.detail.adoptedTrust?.sha === tip) && !fx.mwEvents().some((e) => e.detail.source === "human-reset"));
    const q = r.readopt.noticeId ? db.getQuestion(r.readopt.noticeId) : null;
    check("(OK) an owner notice (state notice, undismissed) names the tip and the reason", !!q && q.state === "notice" && q.dismissedAt == null && q.title.includes(tip.slice(0, 8)) && /plain hand commits/.test(q.body));
  }

  // ===== (CAS) stale expectedTip =====
  {
    const { fx, tip0, tip } = setup("cas");
    const stale = git(fx.repo, "rev-parse", "HEAD~1");
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: stale, reason: "r" });
    check("(CAS) refused, naming the live tip", r.ok === false && r.refused === true && r.liveTip === tip && /not the/.test(r.error));
    check("(CAS) nothing written", snapshot(fx) === before && fx.trust(fx.main) === tip0);
    // a tip that moves AFTER the caller reviewed it (the race the CAS exists for): re-commit, old expectedTip now stale
    const moved = commit(fx.repo, "cas-late");
    const r2 = await call(fx, { expectedTip: tip, reason: "r" });
    check("(CAS) a tip that moved after review is refused", r2.ok === false && r2.liveTip === moved && fx.trust(fx.main) === tip0);
  }

  // ===== (DET) detached head =====
  {
    const { fx, tip } = setup("det");
    git(fx.repo, "checkout", "-q", "--detach");
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check("(DET) a detached head is refused", r.ok === false && r.refused === true && /detached or unreadable/.test(r.error));
    check("(DET) nothing written (no pure purge)", snapshot(fx) === before && fx.watermark()?.branch === fx.main);
  }

  // ===== (BR) wrong branch / no mainline / origin-HEAD fallback =====
  {
    const { fx, tip } = setup("br");
    git(fx.repo, "checkout", "-q", "-b", "feature");
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check("(BR) a checked-out branch other than the mainline is refused, naming both", r.ok === false && r.refused === true && r.error.includes('"feature"') && r.error.includes(`"${fx.main}"`));
    check("(BR) nothing written, and no trust record exists for the other branch", snapshot(fx) === before && fx.trust("feature") === null);
  }
  {
    const { fx, tip } = setup("nomain");
    db.deleteMeta(MW.mainlineWatermarkKey(fx.projId, "primary"));
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check("(BR) no watermark and no origin/HEAD ⇒ refused (the checked-out branch is never assumed to be the mainline)", r.ok === false && /cannot be determined/.test(r.error) && snapshot(fx) === before);
    git(fx.repo, "update-ref", `refs/remotes/origin/${fx.main}`, tip);
    git(fx.repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${fx.main}`);
    const r2 = await call(fx, { expectedTip: tip, reason: "r" });
    check("(BR) origin/HEAD naming the checked-out branch is the fallback mainline ⇒ ok", r2.ok === true && fx.watermark()?.sha === tip);
    const { fx: fx2, tip: tip2 } = setup("nomain2");
    db.deleteMeta(MW.mainlineWatermarkKey(fx2.projId, "primary"));
    git(fx2.repo, "branch", "other", tip2);
    git(fx2.repo, "update-ref", "refs/remotes/origin/other", tip2);
    git(fx2.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/other");
    const r3 = await call(fx2, { expectedTip: tip2, reason: "r" });
    check("(BR) origin/HEAD naming a DIFFERENT branch than the checkout ⇒ refused", r3.ok === false && r3.refused === true && /mainline is "other"/.test(r3.error));
  }

  // ===== (FWD) forward-only =====
  {
    const { fx, tip0, tip } = setup("fwd");
    // trust is ahead of the checkout (a rewind): trusted = tip, checkout reset back to tip0
    db.setMainlineBranchTrust(fx.projId, "primary", fx.main, tip);
    db.setMeta(MW.mainlineWatermarkKey(fx.projId, "primary"), JSON.stringify({ branch: fx.main, sha: tip }));
    git(fx.repo, "reset", "-q", "--hard", tip0);
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: tip0, reason: "r" });
    check("(FWD) a rewind (trusted sha not an ancestor of the tip) is refused, saying it is human-only", r.ok === false && r.refused === true && /NOT an ancestor/.test(r.error) && /HUMAN-ONLY/.test(r.error) && /Git page/.test(r.error));
    check("(FWD) nothing written for the rewind", snapshot(fx) === before && fx.trust(fx.main) === tip);
    // divergence: new commit off tip0 while trust is tip
    const div = commit(fx.repo, "fwd-div");
    const r2 = await call(fx, { expectedTip: div, reason: "r" });
    check("(FWD) a divergent tip is refused too", r2.ok === false && /NOT an ancestor/.test(r2.error) && fx.trust(fx.main) === tip);
    // the HUMAN path accepts exactly this state (no agent safeguards), through the same function
    const h = await fx.sessions.readoptMainline({ projectId: fx.projId, repoKey: "primary" });
    check("(FWD) the human path still accepts the non-forward move", h.ok === true && h.reset === true && h.adopted?.sha === div && fx.trust(fx.main) === div);
    check("(FWD) the human path files human-reset and NO mainline_readopted", fx.mwEvents().some((e) => e.detail.source === "human-reset") && readoptEvents(fx).length === 0);
  }

  // ===== (NOPRIOR) no trusted sha on record =====
  {
    const fx = makeFixture("noprior");
    const tip = commit(fx.repo, "noprior-c");
    // mainline resolved via origin/HEAD (no W), and no trust record for the branch ⇒ nothing to prove forward-only against
    git(fx.repo, "update-ref", `refs/remotes/origin/${fx.main}`, tip);
    git(fx.repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${fx.main}`);
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check("(NOPRIOR) a branch with no trusted sha cannot be proven forward-only ⇒ refused", r.ok === false && r.refused === true && /no previously trusted sha/.test(r.error) && fx.trust(fx.main) === null && fx.watermark() === null);
  }

  // ===== (ARGS) =====
  {
    const { fx, tip } = setup("args", 1);
    const before = snapshot(fx);
    const rEmpty = await call(fx, { expectedTip: tip, reason: "   " });
    const rLong = await call(fx, { expectedTip: tip, reason: "x".repeat(501) });
    const rShort = await call(fx, { expectedTip: tip.slice(0, 8), reason: "r" });
    check("(ARGS) empty reason refused", rEmpty.ok === false && /reason/.test(rEmpty.error));
    check("(ARGS) a 501-char reason is refused, not truncated", rLong.ok === false && /501/.test(rLong.error));
    check("(ARGS) a short/abbreviated expectedTip is refused", rShort.ok === false && /full/.test(rShort.error));
    check("(ARGS) nothing written by any of them", snapshot(fx) === before);
    const rEdge = await call(fx, { expectedTip: tip, reason: "x".repeat(500) });
    check("(ARGS) a 500-char reason (the bound) is accepted", rEdge.ok === true);
  }

  // ===== (NOTICE) refresh while open, fresh after dismiss =====
  {
    const { fx, tip } = setup("notice", 1);
    const r1 = await call(fx, { expectedTip: tip, reason: "first" });
    const t2 = commit(fx.repo, "notice-c2");
    const r2 = await call(fx, { expectedTip: t2, reason: "second" });
    check("(NOTICE) the second re-adopt refreshed the SAME open notice", !!r1.readopt?.noticeId && r2.readopt?.noticeId === r1.readopt.noticeId);
    const q = db.getQuestion(r1.readopt.noticeId);
    check("(NOTICE) it now carries the newest entry first and the earlier one below", q.body.indexOf("second") >= 0 && q.body.indexOf("first") > q.body.indexOf("second") && q.title.includes(t2.slice(0, 8)));
    db.dismissNotices([r1.readopt.noticeId], new Date().toISOString());
    const t3 = commit(fx.repo, "notice-c3");
    const r3 = await call(fx, { expectedTip: t3, reason: "third" });
    check("(NOTICE) after a dismiss a NEW notice is filed", !!r3.readopt?.noticeId && r3.readopt.noticeId !== r1.readopt.noticeId && db.getQuestion(r3.readopt.noticeId)?.dismissedAt == null);
    check("(NOTICE) three re-adopts ⇒ three durable events regardless of notice collapsing", readoptEvents(fx).length === 3);
  }

  // ===== (B1) frozen trust: W advanced past trust over Loom's own landings; a force-move that DROPS them must be refused =====
  {
    const { fx, tip0, tip: l2 } = setup("b1", 2); // tip0 = T0, then L1, L2 (stand-ins for Loom's own landings)
    db.setMeta(MW.mainlineWatermarkKey(fx.projId, "primary"), JSON.stringify({ branch: fx.main, sha: l2 })); // W advanced to L2; trust stays T0 (frozen)
    git(fx.repo, "reset", "-q", "--hard", tip0);
    const forged = commit(fx.repo, "b1-forged"); // T0 + X: trust (T0) IS an ancestor, W (L2) is NOT
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: forged, reason: "looks forward" });
    check("(B1) refused: W's sha is not an ancestor of the tip (landings would be dropped), naming the watermark", r.ok === false && r.refused === true && /NOT an ancestor/.test(r.error) && /mainline watermark/.test(r.error) && /HUMAN-ONLY/.test(r.error));
    check("(B1) nothing written (W still L2, trust still T0)", snapshot(fx) === before && fx.watermark()?.sha === l2 && fx.trust(fx.main) === tip0);
    // control: the same shape where W's sha IS an ancestor of the tip is accepted (the check is not simply always-refuse)
    const { fx: fx2, tip0: t02, tip: l2b } = setup("b1ok", 2);
    db.setMeta(MW.mainlineWatermarkKey(fx2.projId, "primary"), JSON.stringify({ branch: fx2.main, sha: l2b }));
    const x2 = commit(fx2.repo, "b1ok-next"); // T0..L1..L2..X: both baselines are ancestors
    const r2 = await call(fx2, { expectedTip: x2, reason: "plain forward over a frozen trust" });
    check("(B1) control: trust frozen at T0, W at L2, tip a descendant of both ⇒ ok", r2.ok === true && fx2.trust(fx2.main) === x2 && fx2.watermark()?.sha === x2 && r2.readopt.previousTrustedSha === t02);
  }

  // ===== (RAW) an open alert whose evidence is a raw ref write is human-only =====
  for (const ev of ["reflog-raw-write", "rewind-raw-write", "raw-ref-write"]) {
    const { fx, tip0, tip } = setup(`raw-${ev}`, 1);
    db.setMeta(fx.alertKey, JSON.stringify({ branch: fx.main, from: tip0, to: tip, evidence: ["watermark-missing", ev], suspectShas: [tip], expectedBranch: fx.main, source: "landing", nudgedAt: null }));
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check(`(RAW) evidence ${ev} ⇒ refused naming the evidence and the human path`, r.ok === false && r.refused === true && r.error.includes(ev) && /HUMAN-ONLY/.test(r.error) && /Git page/.test(r.error));
    check(`(RAW) ${ev}: nothing written and the alert is still open`, snapshot(fx) === before && db.getMeta(fx.alertKey) !== undefined);
  }
  {
    // negative control: the same alert minus the raw-write evidence is cleared, and the response/event/notice carry it
    const { fx, tip0, tip } = setup("raw-ctl", 1);
    db.setMeta(fx.alertKey, JSON.stringify({ branch: fx.main, from: tip0, to: tip, evidence: ["watermark-missing"], suspectShas: [tip], expectedBranch: fx.main, source: "landing", nudgedAt: null }));
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check("(RAW) control: a non-raw-write alert is cleared and reported (response discardedAlert + evidence)", r.ok === true && r.readopt.discardedAlert?.evidence?.includes("watermark-missing") && db.getMeta(fx.alertKey) === undefined);
    check("(RAW) control: the event and the notice name the discarded alert", readoptEvents(fx)[0].detail.discardedAlert?.evidence?.includes("watermark-missing") && /Discarded mainline alert/.test(db.getQuestion(r.readopt.noticeId).body) && /watermark-missing/.test(db.getQuestion(r.readopt.noticeId).body));
  }

  // ===== (B2) a ref that moves between the checks and the range listing =====
  {
    const { fx, tip0, tip } = setup("b2", 2);
    let moved = null;
    fx.sessions.readoptTestHook = (stage) => { if (stage === "before-gap-read" && !moved) moved = commit(fx.repo, "b2-late"); };
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    fx.sessions.readoptTestHook = undefined;
    check("(B2) the move happened (setup control)", !!moved && git(fx.repo, "rev-parse", "HEAD") === moved && moved !== tip);
    check("(B2) the response flags liveTipMovedDuringReadopt and names the live tip", r.ok === true && r.readopt.liveTipMovedDuringReadopt === true && r.readopt.liveTipNow === moved);
    check("(B2) the listing is BY SHA: exactly the 2 reviewed commits, never the late one", r.readopt.commits.length === 2 && r.readopt.commits[0].sha === tip && !r.readopt.commits.some((c) => c.sha === moved));
    check("(B2) the blessed sha is the reviewed tip, not the moved one", fx.trust(fx.main) === tip && fx.watermark()?.sha === tip && r.readopt.newSha === tip);
    check("(B2) the event and the notice carry the flag too", readoptEvents(fx)[0].detail.liveTipMovedDuringReadopt === true && /LIVE TIP MOVED/.test(db.getQuestion(r.readopt.noticeId).body));
    // negative control: no move ⇒ no flag
    const { fx: fx2, tip: tip2 } = setup("b2ctl", 1);
    const r2 = await call(fx2, { expectedTip: tip2, reason: "r" });
    check("(B2) control: no move ⇒ no flag in the response, event or notice", r2.ok === true && r2.readopt.liveTipMovedDuringReadopt === undefined && readoptEvents(fx2)[0].detail.liveTipMovedDuringReadopt === undefined && !/LIVE TIP MOVED/.test(db.getQuestion(r2.readopt.noticeId).body));
  }

  // ===== (N1) W / trust / alert re-read immediately before the write =====
  {
    const { fx, tip0, tip } = setup("n1a", 1);
    fx.sessions.readoptTestHook = (stage) => { if (stage === "before-write") db.setMainlineBranchTrust(fx.projId, "primary", fx.main, tip); };
    const before = JSON.stringify([db.getMeta(MW.mainlineWatermarkKey(fx.projId, "primary")), readoptEvents(fx).length]);
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    fx.sessions.readoptTestHook = undefined;
    check("(N1) trust changed after the checks ⇒ refused, nothing written", r.ok === false && r.refused === true && /changed while the re-adopt was being checked/.test(r.error) && readoptEvents(fx).length === 0 && JSON.stringify([db.getMeta(MW.mainlineWatermarkKey(fx.projId, "primary")), readoptEvents(fx).length]) === before && tip0 !== tip);
    const { fx: fxw, tip: tipw } = setup("n1b", 1);
    fxw.sessions.readoptTestHook = (stage) => { if (stage === "before-write") db.setMeta(MW.mainlineWatermarkKey(fxw.projId, "primary"), JSON.stringify({ branch: fxw.main, sha: tipw })); };
    const rw = await call(fxw, { expectedTip: tipw, reason: "r" });
    fxw.sessions.readoptTestHook = undefined;
    check("(N1) W changed after the checks ⇒ refused", rw.ok === false && /changed while the re-adopt was being checked/.test(rw.error) && readoptEvents(fxw).length === 0);
    const { fx: fxa, tip0: t0a, tip: tipa } = setup("n1c", 1);
    fxa.sessions.readoptTestHook = (stage) => { if (stage === "before-write") db.setMeta(fxa.alertKey, JSON.stringify({ branch: fxa.main, from: t0a, to: tipa, evidence: ["reflog-raw-write"], suspectShas: [tipa], source: "landing", nudgedAt: null })); };
    const ra = await call(fxa, { expectedTip: tipa, reason: "r" });
    fxa.sessions.readoptTestHook = undefined;
    check("(N1) an alert filed after the checks ⇒ refused (never silently cleared)", ra.ok === false && /changed while/.test(ra.error) && db.getMeta(fxa.alertKey) !== undefined && readoptEvents(fxa).length === 0);
    // negative control: no hook ⇒ same fixtures succeed
    const { fx: fxc, tip: tipc } = setup("n1ctl", 1);
    check("(N1) control: no concurrent change ⇒ ok", (await call(fxc, { expectedTip: tipc, reason: "r" })).ok === true);
  }

  // ===== (N2) an agent re-adopt ends the dedupe episode like a human reset =====
  {
    const { fx, tip } = setup("n2", 1);
    check("(N2) setup control: no episode boundary before", db.lastMainlineEpisodeBoundaryTs(fx.projId, "primary") === null);
    await call(fx, { expectedTip: tip, reason: "r" });
    check("(N2) after an agent re-adopt the episode boundary is set", typeof db.lastMainlineEpisodeBoundaryTs(fx.projId, "primary") === "string");
  }

  // ===== (N5) a capped listing reports a lower bound, never length+1 =====
  {
    const { fx, tip } = setup("n5", 22);
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check("(N5) 22 commits ⇒ listing capped at 20, commitsTruncated", r.ok === true && r.readopt.commits.length === 20 && r.readopt.commitsTruncated === true);
    const ev = readoptEvents(fx)[0].detail;
    check("(N5) the event stores commitCount 20 (a lower bound) with commitCountTruncated:true — not 21", ev.commitCount === 20 && ev.commitCountTruncated === true);
  }

  // ===== (N9a) trust null but W present on the branch: W's sha is the baseline =====
  {
    const { fx, tip0, tip } = setup("n9a", 1);
    db.deleteMeta(MW.mainlineBranchTrustKey(fx.projId, "primary", fx.main));
    check("(N9a) setup control: trust really is null", fx.trust(fx.main) === null && fx.watermark()?.sha === tip0);
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check("(N9a) falls back to W's sha as the prior trusted sha ⇒ ok, from = W", r.ok === true && r.readopt.previousTrustedSha === tip0 && fx.trust(fx.main) === tip);
    // negative control: W on ANOTHER branch ⇒ not a baseline for this one ⇒ refused as no prior
    const { fx: fx2, tip: tip2 } = setup("n9a2", 1);
    db.deleteMeta(MW.mainlineBranchTrustKey(fx2.projId, "primary", fx2.main));
    db.setMeta(MW.mainlineWatermarkKey(fx2.projId, "primary"), JSON.stringify({ branch: "other", sha: tip2 }));
    const r2 = await call(fx2, { expectedTip: tip2, reason: "r" });
    check("(N9a) control: W on a different branch is no baseline ⇒ refused, by the mainline-branch check (W names \"other\" as the mainline)", r2.ok === false && r2.refused === true && /mainline is "other"/.test(r2.error));
  }

  // ===== (N9b) a quarantined repo 409s BOTH callers; the human route keeps its shape =====
  {
    const { fx, tip } = setup("n9b", 1);
    enterMergeQuarantine(fx.repo, fx.main, "mro-quarantine-test");
    const before = snapshot(fx);
    const h = await fx.sessions.readoptMainline({ projectId: fx.projId, repoKey: "primary" });
    const a = await call(fx, { expectedTip: tip, reason: "r" });
    check("(N9b) human route: 409, no refused flag, nothing written", h.ok === false && h.status === 409 && h.refused === undefined && snapshot(fx) === before);
    check("(N9b) agent tool: refused, nothing written", a.ok === false && a.refused === true && snapshot(fx) === before);
    clearMergeQuarantine(fx.repo);
    const h2 = await fx.sessions.readoptMainline({ projectId: fx.projId, repoKey: "primary" });
    check("(N9b) control: after the quarantine is cleared the human route succeeds", h2.ok === true && h2.adopted?.sha === tip);
  }

  // ===== (LRAW) a raw ref write caught by the LANDING check files only a durable event (no marker): still human-only =====
  {
    const { fx, tip0 } = setup("lraw", 0);
    git(fx.repo, "checkout", "-q", "-b", "lraw-side");
    const forged = commit(fx.repo, "lraw-forged");
    git(fx.repo, "checkout", "-q", fx.main);
    git(fx.repo, "update-ref", `refs/heads/${fx.main}`, forged); // the raw write: a bare update-ref, no porcelain
    const checkedTip = await fx.sessions.checkMainlineMove({ projectId: fx.projId, repoKey: "primary", repoPath: fx.repo, managerSessionId: fx.mgrId, workerSessionId: null, taskId: null });
    const raw = db.mainlineRawWriteEventsSince(fx.projId, "primary", fx.main, 0);
    check("(LRAW) setup control: the real landing check ran, filed a raw-write event, and left NO alert marker", checkedTip === forged && raw.length === 1 && /raw-write/.test(raw[0].evidence.join(",")) && db.getMeta(fx.alertKey) === undefined && fx.watermark()?.sha === forged);
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: forged, reason: "looks like a hand commit" });
    check("(LRAW) the re-adopt is refused from the durable event, naming the human path", r.ok === false && r.refused === true && /audit log records a ref written outside Loom/.test(r.error) && /HUMAN-ONLY/.test(r.error) && /Git page/.test(r.error));
    check("(LRAW) nothing written (trust still the pre-write sha)", snapshot(fx) === before && fx.trust(fx.main) === tip0);
    // the human route still accepts the same state, and its boundary ends the window for a later agent re-adopt
    const h = await fx.sessions.readoptMainline({ projectId: fx.projId, repoKey: "primary" });
    check("(LRAW) the human route still re-adopts this state", h.ok === true && fx.trust(fx.main) === forged);
  }

  // ===== (LED) W is forgeable: EVERY Loom-ledger tip since trust must be an ancestor of the tip =====
  {
    const { fx, tip0 } = setup("led", 0); // trust = W = T0 (a hand commit)
    const rec = (tip, base) => db.recordMainlineLandedCommit(fx.projId, "primary", fx.main, tip, base);
    const l1 = commit(fx.repo, "led-l1"); rec(l1, tip0);
    const l2 = commit(fx.repo, "led-l2"); rec(l2, l1);
    git(fx.repo, "reset", "-q", "--hard", l1); // rewind past L2 …
    const l3 = commit(fx.repo, "led-l3"); rec(l3, l1); // … and a later landing builds on L1; W (forgeable) then follows to L3
    db.setMeta(MW.mainlineWatermarkKey(fx.projId, "primary"), JSON.stringify({ branch: fx.main, sha: l3 }));
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: l3, reason: "forward from trust and W" });
    check("(LED) refused: L2 is a Loom-recorded landing that is not an ancestor of the tip", r.ok === false && r.refused === true && r.error.includes(l2) && /Loom-recorded landing/.test(r.error) && /HUMAN-ONLY/.test(r.error));
    check("(LED) setup control: trust and W are both ancestors of the tip (only the ledger sees the drop)", git(fx.repo, "merge-base", "--is-ancestor", tip0, l3) === "" && fx.watermark()?.sha === l3);
    check("(LED) nothing written", snapshot(fx) === before && fx.trust(fx.main) === tip0);
    // control: the same landings with no rewind are accepted
    const { fx: fx2, tip0: t02 } = setup("ledok", 0);
    const rec2 = (tip, base) => db.recordMainlineLandedCommit(fx2.projId, "primary", fx2.main, tip, base);
    const a1 = commit(fx2.repo, "ledok-l1"); rec2(a1, t02);
    const a2 = commit(fx2.repo, "ledok-l2"); rec2(a2, a1);
    const a3 = commit(fx2.repo, "ledok-l3"); rec2(a3, a2);
    db.setMeta(MW.mainlineWatermarkKey(fx2.projId, "primary"), JSON.stringify({ branch: fx2.main, sha: a3 }));
    const r2 = await call(fx2, { expectedTip: a3, reason: "forward over three recorded landings" });
    check("(LED) control: L1..L3 all ancestors ⇒ ok", r2.ok === true && fx2.trust(fx2.main) === a3);
    // landings BEFORE the trust record's own ledger row are not required (anchor = the newest row whose tip is trust)
    const { fx: fx3, tip0: t03 } = setup("ledanchor", 0);
    const old = commit(fx3.repo, "ledanchor-old"); db.recordMainlineLandedCommit(fx3.projId, "primary", fx3.main, old, t03);
    git(fx3.repo, "reset", "-q", "--hard", t03); // history rewritten before the trust stamp …
    const stamped = commit(fx3.repo, "ledanchor-stamped"); db.recordMainlineLandedCommit(fx3.projId, "primary", fx3.main, stamped, t03);
    db.setMainlineBranchTrust(fx3.projId, "primary", fx3.main, stamped); // … trust re-stamped at a ledger tip
    db.setMeta(MW.mainlineWatermarkKey(fx3.projId, "primary"), JSON.stringify({ branch: fx3.main, sha: stamped }));
    const next = commit(fx3.repo, "ledanchor-next");
    const r3 = await call(fx3, { expectedTip: next, reason: "r" });
    check("(LED) control: a ledger tip from BEFORE the trust stamp is not required ⇒ ok", r3.ok === true && fx3.trust(fx3.main) === next);
    // fail closed when the set is over the bound
    const { fx: fx4, tip } = setup("ledcap", 1);
    for (let i = 0; i < 51; i++) db.recordMainlineLandedCommit(fx4.projId, "primary", fx4.main, i.toString(16).padStart(40, "a"), tip);
    const before4 = snapshot(fx4);
    const r4 = await call(fx4, { expectedTip: tip, reason: "r" });
    check("(LED) more than 50 recorded landings since trust ⇒ refused (fail closed), nothing written", r4.ok === false && r4.refused === true && /too many to verify/.test(r4.error) && snapshot(fx4) === before4);
  }

  // A raw-write event as the landing/boot check files it (durable event, no marker); `ts` is injectable to simulate a clock step.
  const fileRawEvent = (fx, from, to, ts = new Date().toISOString(), evidence = ["reflog-raw-write"]) => db.appendEvent({
    id: `raw-${++seq}`, ts, managerSessionId: fx.mgrId, kind: "mainline_moved_outside_loom",
    detail: { projectId: fx.projId, repoKey: "primary", branch: fx.main, from, to, evidence, suspectShas: [to], source: "landing", severity: "high" },
  });

  // ===== (CLS) A: a raw `update-ref` no landing/boot check has seen is caught by the refusal-only classifier pass =====
  {
    const { fx, tip0 } = setup("cls", 0);
    git(fx.repo, "checkout", "-q", "-b", "cls-side");
    const forged = commit(fx.repo, "cls-forged");
    git(fx.repo, "checkout", "-q", fx.main);
    git(fx.repo, "update-ref", `refs/heads/${fx.main}`, forged); // raw write: empty reflog message, no event filed, W untouched
    check("(CLS) setup control: no raw-write event and no marker exist, W is still the pre-write sha", db.mainlineRawWriteEventsSince(fx.projId, "primary", fx.main, 0).length === 0 && db.getMeta(fx.alertKey) === undefined && fx.watermark()?.sha === tip0 && git(fx.repo, "rev-parse", "HEAD") === forged);
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: forged, reason: "looks like a hand commit" });
    check("(CLS) refused from the reflog evidence, naming the human path", r.ok === false && r.refused === true && /reflog shows a ref written outside Loom/.test(r.error) && /reflog-raw-write/.test(r.error) && /HUMAN-ONLY/.test(r.error));
    check("(CLS) nothing written", snapshot(fx) === before && fx.trust(fx.main) === tip0);
    // negative control: a plain porcelain commit over the same baseline is accepted (the pass is not always-refuse)
    const { fx: fx2, tip: tip2 } = setup("clsok", 1);
    check("(CLS) control: porcelain commits over the baseline ⇒ ok", (await call(fx2, { expectedTip: tip2, reason: "r" })).ok === true);
  }

  // ===== (UNR) B: a present-but-unreadable W is refused, never read as absent (which would fall back to origin/HEAD) =====
  {
    const { fx, tip } = setup("unr", 1);
    git(fx.repo, "update-ref", `refs/remotes/origin/${fx.main}`, tip);
    git(fx.repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${fx.main}`);
    db.setMeta(MW.mainlineWatermarkKey(fx.projId, "primary"), "{not json");
    const before = JSON.stringify([db.getMeta(MW.mainlineWatermarkKey(fx.projId, "primary")), fx.trust(fx.main), readoptEvents(fx).length]);
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check("(UNR) refused as unreadable, not healed through origin/HEAD", r.ok === false && r.refused === true && /present but unreadable/.test(r.error));
    check("(UNR) nothing written (the corrupt row is still there)", JSON.stringify([db.getMeta(MW.mainlineWatermarkKey(fx.projId, "primary")), fx.trust(fx.main), readoptEvents(fx).length]) === before);
    db.deleteMeta(MW.mainlineWatermarkKey(fx.projId, "primary"));
    check("(UNR) control: W genuinely absent + origin/HEAD resolvable ⇒ ok", (await call(fx, { expectedTip: tip, reason: "r" })).ok === true);
  }

  // ===== (CLK) C: windows compare by monotonic order — a raw event whose ts is EARLIER than the boundary's (clock step) is still in the window =====
  {
    const { fx, tip0, tip } = setup("clk", 1);
    const h = await fx.sessions.readoptMainline({ projectId: fx.projId, repoKey: "primary" }); // human adopt reset at `tip` = the boundary
    check("(CLK) setup control: the human adopt reset is the boundary", h.ok === true && h.adopted?.sha === tip);
    const tip2 = commit(fx.repo, "clk-next");
    fileRawEvent(fx, tip, tip2, new Date(Date.now() - 3600_000).toISOString()); // filed AFTER the boundary (higher seq) but stamped an hour BEFORE it
    const bTs = db.lastMainlineEpisodeBoundaryTs(fx.projId, "primary");
    check("(CLK) setup control: the raw event's ts really sorts before the boundary's", db.listEventsSince(0, 100000).filter((e) => e.id.startsWith("raw-")).every((e) => e.ts < bTs) && tip0 !== tip2);
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: tip2, reason: "r" });
    check("(CLK) refused from the durable event despite its earlier timestamp", r.ok === false && r.refused === true && /audit log records a ref written outside Loom/.test(r.error));
    check("(CLK) nothing written", snapshot(fx) === before);
  }

  // ===== (PURGE) D: a no-adopt human reset (pure purge on a detached head) must NOT open a fresh window =====
  {
    const { fx, tip0, tip } = setup("purge", 1);
    fileRawEvent(fx, tip0, tip); // the earlier raw write
    git(fx.repo, "checkout", "-q", "--detach");
    const p = await fx.sessions.readoptMainline({ projectId: fx.projId, repoKey: "primary" }); // pure purge: W gone, human-reset event with no adoptedTrust
    git(fx.repo, "checkout", "-q", fx.main);
    git(fx.repo, "update-ref", `refs/remotes/origin/${fx.main}`, tip);
    git(fx.repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${fx.main}`);
    check("(PURGE) setup control: the purge ran (W gone, human-reset event without adoptedTrust), trust record survives", p.ok === true && p.reset === true && p.adopted === undefined && fx.watermark() === null && fx.trust(fx.main) === tip0
      && fx.mwEvents().some((e) => e.detail.source === "human-reset" && e.detail.adoptedTrust === undefined));
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check("(PURGE) the agent is still refused from the pre-purge raw event", r.ok === false && r.refused === true && /audit log records a ref written outside Loom/.test(r.error) && snapshot(fx) === before);
  }

  // ===== (WIN) G1: a human ADOPT reset ends the window — a fresh forward commit afterwards re-adopts =====
  {
    const { fx, tip0, tip } = setup("win", 1);
    fileRawEvent(fx, tip0, tip);
    const refusedBefore = await call(fx, { expectedTip: tip, reason: "r" });
    check("(WIN) setup control: refused while the raw event is in the window", refusedBefore.ok === false && /audit log records/.test(refusedBefore.error));
    const h = await fx.sessions.readoptMainline({ projectId: fx.projId, repoKey: "primary" });
    const next = commit(fx.repo, "win-next");
    const r = await call(fx, { expectedTip: next, reason: "after the human review" });
    check("(WIN) after a human adopt reset + a fresh forward commit the agent re-adopt succeeds", h.ok === true && r.ok === true && fx.trust(fx.main) === next);
  }

  // ===== (LEDB) G2: ledger fallback with a NON-null boundary — rows before it excluded, rows after it included =====
  {
    const mk = async (label, before) => {
      const { fx, tip0 } = setup(label, 0);
      git(fx.repo, "checkout", "-q", "-b", `${label}-side`);
      const dropped = commit(fx.repo, `${label}-dropped`);
      git(fx.repo, "checkout", "-q", fx.main);
      if (before) db.recordMainlineLandedCommit(fx.projId, "primary", fx.main, dropped, tip0);
      const h = await fx.sessions.readoptMainline({ projectId: fx.projId, repoKey: "primary" }); // boundary: stamps ledgerMaxId
      if (!before) db.recordMainlineLandedCommit(fx.projId, "primary", fx.main, dropped, tip0);
      const next = commit(fx.repo, `${label}-next`);
      return { fx, h, dropped, next, r: await call(fx, { expectedTip: next, reason: "r" }) };
    };
    const a = await mk("ledb-before", true);
    check("(LEDB) setup control: the human boundary carries a non-null ledger high-water mark ≥ 1 (trust is a hand commit, never a ledger tip ⇒ the fallback path)", a.h.ok === true && a.fx.mwEvents().some((e) => e.detail.source === "human-reset" && e.detail.ledgerMaxId >= 1));
    check("(LEDB) a non-ancestor ledger row from BEFORE the boundary is excluded ⇒ ok", a.r.ok === true && a.fx.trust(a.fx.main) === a.next);
    const b = await mk("ledb-after", false);
    check("(LEDB) the same row recorded AFTER the boundary is included ⇒ refused naming it", b.r.ok === false && b.r.refused === true && b.r.error.includes(b.dropped) && /Loom-recorded landing/.test(b.r.error));
  }

  // ===== (MAX) E: a ledger row filed during the awaits (no W/marker move) is caught by the final re-check =====
  {
    const { fx, tip0, tip } = setup("max", 1);
    fx.sessions.readoptTestHook = (stage) => { if (stage === "before-write") db.recordMainlineLandedCommit(fx.projId, "primary", fx.main, "e".repeat(40), tip0); };
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    fx.sessions.readoptTestHook = undefined;
    check("(MAX) a ledger row recorded after the checks ⇒ refused, nothing written", r.ok === false && r.refused === true && /recorded while the re-adopt was being checked/.test(r.error) && readoptEvents(fx).length === 0 && fx.trust(fx.main) === tip0);
    const { fx: fx2, tip0: t2, tip: tip2 } = setup("max2", 1);
    fx2.sessions.readoptTestHook = (stage) => { if (stage === "before-write") fileRawEvent(fx2, t2, tip2); };
    const r2 = await call(fx2, { expectedTip: tip2, reason: "r" });
    fx2.sessions.readoptTestHook = undefined;
    check("(MAX) a raw-write event filed after the checks ⇒ refused, nothing written", r2.ok === false && /recorded while the re-adopt was being checked/.test(r2.error) && readoptEvents(fx2).length === 0);
  }

  // ===== (RBD) a REBIND boundary orders by ledger id, not landed_at: a post-rebind ledger row stamped in the past is still in the window =====
  for (const trustOnly of [false, true]) {
    const tag = trustOnly ? "RBD-trustonly" : "RBD-full";
    const { fx, tip0 } = setup(trustOnly ? "rbdt" : "rbdf", 0);
    if (trustOnly) db.deleteMeta(MW.mainlineWatermarkKey(fx.projId, "primary")); // no W, no marker, trust present ⇒ the trust-only rebind event
    const clone = mkdtempManaged("loom-mro-rbd-");
    git(clone, "clone", "-q", fx.repo, ".");
    db.updateProject(fx.projId, { repoPath: clone });
    const rb = fx.mwEvents().filter((e) => e.detail.source === "rebind");
    check(`(${tag}) setup control: the rebind event carries a numeric ledgerMaxId${trustOnly ? " and is the trust-only variant" : ""}`, rb.length === 1 && typeof rb[0].detail.ledgerMaxId === "number" && (rb[0].detail.trustOnly === true) === trustOnly);
    // re-baseline the rebound repo (as a human would), then a side commit Loom "recorded" AFTER the rebind but stamped an hour in the past
    db.setMeta(MW.mainlineWatermarkKey(fx.projId, "primary"), JSON.stringify({ branch: fx.main, sha: tip0 }));
    db.setMainlineBranchTrust(fx.projId, "primary", fx.main, tip0);
    git(clone, "checkout", "-q", "-b", `${tag}-side`);
    const dropped = commit(clone, `${tag}-dropped`);
    git(clone, "checkout", "-q", fx.main);
    db.recordMainlineLandedCommit(fx.projId, "primary", fx.main, dropped, tip0);
    db.db.prepare("UPDATE mainline_landed_commits SET landed_at = ? WHERE project_id = ? AND tip = ?").run(new Date(Date.now() - 3600_000).toISOString(), fx.projId, dropped);
    const next = commit(clone, `${tag}-next`);
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: next, reason: "r" });
    check(`(${tag}) a backward-stamped ledger row recorded after the rebind is still included ⇒ refused naming it`, r.ok === false && r.refused === true && r.error.includes(dropped) && /Loom-recorded landing/.test(r.error));
    check(`(${tag}) nothing written`, snapshot(fx) === before && fx.trust(fx.main) === tip0);
  }

  // ===== (STRICT) the final re-check reads W strictly: absent at read, corrupt by write ⇒ refused (a lenient parse reads both as "no W" and would bless over it) =====
  {
    const { fx, tip } = setup("strict", 1);
    git(fx.repo, "update-ref", `refs/remotes/origin/${fx.main}`, tip);
    git(fx.repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${fx.main}`);
    db.deleteMeta(MW.mainlineWatermarkKey(fx.projId, "primary")); // W genuinely absent at read time ⇒ origin/HEAD fallback
    fx.sessions.readoptTestHook = (stage) => { if (stage === "before-write") db.setMeta(MW.mainlineWatermarkKey(fx.projId, "primary"), "{not json"); };
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    fx.sessions.readoptTestHook = undefined;
    check("(STRICT) W corrupted after the checks ⇒ refused as unreadable, nothing blessed", r.ok === false && r.refused === true && /became unreadable/.test(r.error) && readoptEvents(fx).length === 0 && db.getMeta(MW.mainlineWatermarkKey(fx.projId, "primary")) === "{not json");
  }

  // ===== (CLSERR) the classifier pass fails closed when its git read fails =====
  {
    const { fx, tip0, tip } = setup("clserr", 1);
    const moved = `${fx.repo}-moved`;
    fx.sessions.readoptTestHook = (stage) => { if (stage === "before-classifier") fs.renameSync(fx.repo, moved); };
    let r;
    try { r = await call(fx, { expectedTip: tip, reason: "r" }); }
    finally { fx.sessions.readoptTestHook = undefined; if (fs.existsSync(moved)) fs.renameSync(moved, fx.repo); }
    check("(CLSERR) a failing classifier git read ⇒ refused as 'could not be classified', nothing written", r.ok === false && r.refused === true && /could not be classified/.test(r.error) && readoptEvents(fx).length === 0 && fx.trust(fx.main) === tip0);
    check("(CLSERR) control: same state with the repo in place ⇒ ok", (await call(fx, { expectedTip: tip, reason: "r" })).ok === true);
  }

  // ===== (BND) E's boundary clause: a re-adopt boundary event filed during the awaits (no raw write, no ledger row) is caught by the final re-check =====
  {
    const { fx, tip0, tip } = setup("bnd", 1);
    fx.sessions.readoptTestHook = (stage) => { if (stage === "before-write") db.appendEvent({ id: `bnd-${++seq}`, ts: new Date().toISOString(), managerSessionId: fx.mgrId, kind: "mainline_moved_outside_loom", detail: { projectId: fx.projId, repoKey: "primary", source: "human-reset", adoptedTrust: { branch: fx.main, sha: tip0 }, severity: "low", reset: true } }); };
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    fx.sessions.readoptTestHook = undefined;
    check("(BND) a boundary recorded after the checks ⇒ refused, nothing written", r.ok === false && r.refused === true && /recorded while the re-adopt was being checked/.test(r.error) && readoptEvents(fx).length === 0 && fx.trust(fx.main) === tip0);
  }

  // ===== (AFTER) a move of the branch AFTER the write is flagged in the response and the notice; HEAD is not the source =====
  {
    const { fx, tip } = setup("after", 1);
    let moved = null;
    fx.sessions.readoptTestHook = (stage) => { if (stage === "after-write" && !moved) moved = commit(fx.repo, "after-late"); };
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    fx.sessions.readoptTestHook = undefined;
    check("(AFTER) setup control: the branch moved after the write", !!moved && moved !== tip && git(fx.repo, "rev-parse", `refs/heads/${fx.main}`) === moved);
    check("(AFTER) the response flags it and names the live tip; the blessed sha is still the reviewed tip", r.ok === true && r.readopt.liveTipMovedDuringReadopt === true && r.readopt.liveTipNow === moved && fx.trust(fx.main) === tip);
    check("(AFTER) the notice carries the warning", /LIVE TIP MOVED/.test(db.getQuestion(r.readopt.noticeId).body));
    // HEAD moving to ANOTHER branch after the write is not a move of the blessed branch (postTip reads refs/heads/<branch>)
    const { fx: fx2, tip: tip2 } = setup("afterhead", 1);
    fx2.sessions.readoptTestHook = (stage) => { if (stage === "after-write") { git(fx2.repo, "checkout", "-q", "-b", "elsewhere"); commit(fx2.repo, "afterhead-other"); } };
    const r2 = await call(fx2, { expectedTip: tip2, reason: "r" });
    fx2.sessions.readoptTestHook = undefined;
    check("(AFTER) control: HEAD switching to another branch does not flag a move of the mainline ref", r2.ok === true && r2.readopt.liveTipMovedDuringReadopt === undefined && !/LIVE TIP MOVED/.test(db.getQuestion(r2.readopt.noticeId).body));
  }

  // ===== (CLEARED) an already-DELIVERED alert that is cleared is still named in the durable events =====
  {
    const { fx, tip0, tip } = setup("cleared", 1);
    db.setMeta(fx.alertKey, JSON.stringify({ branch: fx.main, from: tip0, to: tip, evidence: ["watermark-missing"], suspectShas: [tip], expectedBranch: fx.main, source: "landing", nudgedAt: new Date().toISOString() }));
    const r = await call(fx, { expectedTip: tip, reason: "r" });
    check("(CLEARED) the mainline_readopted event names the delivered alert and its evidence", r.ok === true && readoptEvents(fx)[0].detail.discardedAlert?.evidence?.includes("watermark-missing") && readoptEvents(fx)[0].detail.discardedAlert?.to === tip);
    check("(CLEARED) the companion agent-readopt row names it too", fx.mwEvents().some((e) => e.detail.source === "agent-readopt" && e.detail.discardedAlert?.evidence?.includes("watermark-missing")));
  }

  // ===== (RELBUMP) a release `npm version` commit lands on main outside Loom (docs/releasing.md step 3) =====
  // Trust is established by a Loom landing; the bump is an outside PORCELAIN commit (`commit:` reflog, no Loom trailer); the NEXT Loom landing
  // freezes trust (evidence exactly `untrusted-tip-mismatch`); `mainline_readopt` then recovers it; the landing after that stamps trust normally.
  // Control: the same sequence with the bump written by a raw `update-ref` (empty reflog message) must REFUSE.
  const freezeEvents = (fx) => fx.mwEvents().filter((e) => e.detail?.source === "landing-trust-freeze");
  const bumpPackageJson = (repo, version) => {
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "x", version }, null, 2) + "\n");
    commitAll(repo, `${version}`, GIT_ID);
    return git(repo, "rev-parse", "HEAD");
  };
  const land = async (fx, checkedTip, tag) => { const landed = commit(fx.repo, tag); await fx.sessions.advanceMainlineWatermark(fx.projId, "primary", fx.repo, checkedTip, landed, "verified", fx.mgrId, null, null); return landed; };
  {
    const { fx, tip0 } = setup("relbump", 0);
    const L0 = await land(fx, tip0, "rb-l0"); // a Loom landing: trust follows in lockstep
    check("(RELBUMP) setup: a Loom landing stamped trust at its own tip", fx.trust(fx.main) === L0 && fx.watermark()?.sha === L0);
    const B = bumpPackageJson(fx.repo, "0.35.0");
    const L1 = await land(fx, B, "rb-l1");
    check("(RELBUMP) the landing after the outside bump FREEZES trust at the pre-bump tip while W advances", fx.trust(fx.main) === L0 && fx.watermark()?.sha === L1);
    check("(RELBUMP) exactly one freeze event, evidence EXACTLY [untrusted-tip-mismatch] (no raw-write tag)", freezeEvents(fx).length === 1 && JSON.stringify(freezeEvents(fx)[0].detail.evidence) === JSON.stringify(["untrusted-tip-mismatch"]));
    const r = await call(fx, { expectedTip: L1, reason: "only non-Loom commit is the v0.35.0 version bump" });
    check("(RELBUMP) mainline_readopt recovers it: ok, trust == tip, the blessed range is the bump + the landing", r.ok === true && fx.trust(fx.main) === L1 && r.readopt.previousTrustedSha === L0 && r.readopt.commits.some((c) => c.sha === B && c.subject === "0.35.0"));
    const L2 = await land(fx, L1, "rb-l2");
    check("(RELBUMP) the next landing stamps trust normally and files no new freeze", fx.trust(fx.main) === L2 && freezeEvents(fx).length === 1);
  }
  {
    const { fx, tip0 } = setup("relbump-raw", 0);
    const L0 = await land(fx, tip0, "rbr-l0");
    // the bump written WITHOUT git porcelain: commit-tree + a bare update-ref (empty reflog message)
    fs.writeFileSync(path.join(fx.repo, "package.json"), JSON.stringify({ name: "x", version: "0.35.0" }, null, 2) + "\n");
    git(fx.repo, "add", "package.json");
    const Braw = git(fx.repo, "commit-tree", git(fx.repo, "write-tree"), "-p", L0, "-m", "0.35.0");
    git(fx.repo, "update-ref", `refs/heads/${fx.main}`, Braw);
    git(fx.repo, "reset", "-q", "--hard");
    const L1 = await land(fx, Braw, "rbr-l1");
    check("(RELBUMP-RAW) setup: trust froze exactly like the porcelain case", fx.trust(fx.main) === L0 && freezeEvents(fx).length === 1);
    const before = snapshot(fx);
    const r = await call(fx, { expectedTip: L1, reason: "claims it is just a version bump" });
    check("(RELBUMP-RAW) a raw update-ref bump is REFUSED (reflog raw write), never blessed", r.ok === false && r.refused === true && /ref written outside Loom/.test(r.error) && /raw-write/.test(r.error));
    check("(RELBUMP-RAW) nothing written: trust still frozen, no readopt event", snapshot(fx) === before && fx.trust(fx.main) === L0 && readoptEvents(fx).length === 0);
  }

  // ===== (SURF) + (PLAT) =====
  {
    const fx = makeFixture("surf", { withPlatform: true });
    const mgrTools = await listToolNames(fx.orch.buildServer(fx.mgrId, "manager"));
    const w = await fx.addWorker("w");
    const wkrTools = await listToolNames(fx.orch.buildServer(w.workerId, "worker"));
    check("(SURF) the manager surface has mainline_readopt", mgrTools.includes("mainline_readopt"));
    check("(SURF) the WORKER surface does not", !wkrTools.includes("mainline_readopt"));
    const plat = new PlatformMcpRouter(db, fx.sessions);
    const platTools = await listToolNames(plat.buildServer(fx.pfmId));
    check("(SURF) the platform surface has it", platTools.includes("mainline_readopt"));

    const tip0 = fx.canonHead();
    db.setMeta(MW.mainlineWatermarkKey(fx.projId, "primary"), JSON.stringify({ branch: fx.main, sha: tip0 }));
    db.setMainlineBranchTrust(fx.projId, "primary", fx.main, tip0);
    const tip = commit(fx.repo, "plat-c");
    const unknown = await callTool(plat.buildServer(fx.pfmId), "mainline_readopt", { projectId: "no-such-project", expectedTip: tip, reason: "r" });
    check("(PLAT) an unknown project is refused", unknown.ok === false && unknown.status === 404);
    const ok = await callTool(plat.buildServer(fx.pfmId), "mainline_readopt", { projectId: fx.projId, expectedTip: tip, reason: "lead reviewed" });
    check("(PLAT) the Lead's call succeeds and the event names role platform + the Lead session", ok.ok === true && readoptEvents(fx).some((e) => e.detail.actor.role === "platform" && e.detail.actor.sessionId === fx.pfmId));
    check("(PLAT) trust and W are the new tip", fx.trust(fx.main) === tip && fx.watermark()?.sha === tip);
  }
} finally {
  try { db.close(); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS — mainline_readopt: CAS, detached, wrong-branch, forward-only, audit + notice, surfaces." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
