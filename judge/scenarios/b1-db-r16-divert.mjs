// B1 DB round 16, the mainline check's branch divert (TS test mainline-watch-branch-divert, cards 2a6a292a and c013e8a5): a canonical checkout moved off the watermark's branch is alerted at boot and at a solo landing without the watermark following it, and a raw write made meanwhile is still caught once the branch is back.
// The TS test's gate-time diverts (D1-D3, D6, D8, D9) need a gate that moves the canonical checkout mid-gate and an undelivered marker at the moment of a check; they are not built here. Boot reads never store the watermark, so the TS test's landing-path stores (D10, D11) are read as boot alerts.
import { addTail, alertsOf, bootPass, branchOf, head, humanCommit, nudgeProbe, rebootPass, watermark } from "../lib/mainline.mjs";
import { confirm, doneWorker, fixture, git } from "../lib/fsgit.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["GET /api/orchestration/events", "POST /api/sessions/:id/input", "worker_merge_confirm"];
const STRAY = "judge-stray-branch";

export default [
  own("db-mainline-divert-boot-alert-is-filed-once-with-the-divert-wording-and-a-solo-landing-refuses-onto-the-stray-branch-and-files-its-own-event", "a canonical checkout moved to another branch while the daemon is down gives one high boot event with the divert evidence and no watermark change, a nudge to the live manager that names both branches and the remedies, no second event at the next boot, and then a solo landing is refused with nothing moved while the stray branch's new tip files one more event", COVERS, async (c) => {
    const { repo, p, mgr } = await fixture(c);
    await addTail(c, p.id);
    const probe = nudgeProbe(c, mgr);
    const main = branchOf(repo);
    c.eq("(setup) no watermark exists before the first landing", watermark(c, p.id), null);
    const seed = await doneWorker(c, mgr, { "seed.txt": "s\n" }, "feat(judge): seeding landing");
    c.eq("(setup) the first landing merges and stores the watermark on the main branch", [(await confirm(mgr, seed)).merged, watermark(c, p.id)], [true, { branch: main, sha: head(repo) }]);
    const w0 = watermark(c, p.id);
    const w = await doneWorker(c, mgr, { "w.txt": "w\n" }, "feat(judge): the landing refused onto the stray branch");

    await rebootPass(c, mgr, p.id, (db, attempt) => { if (attempt === 0) git(repo, "checkout", "-q", "-b", STRAY); }, { until: async () => (await alertsOf(c, p.id)).length > 0 });
    await probe.afterWarnings("judge-divert-marker-1");
    const evs = await alertsOf(c, p.id);
    const d = evs[0]?.detail;
    c.eq("a checkout moved off the watermark's branch while down files ONE high boot event: divert evidence, both branches, stray tip as suspect, no manager", [evs.length, d?.severity, d?.source, d?.evidence, d?.expectedBranch, d?.observedBranch, d?.suspectShas, d?.to, evs[0]?.managerSessionId], [1, "high", "boot", ["branch-diverted"], main, STRAY, [head(repo)], head(repo), ""]);
    c.eq("the boot leaves the watermark on the main branch at its old tip instead of following the checkout", watermark(c, p.id), w0);
    const text = probe.texts()[0] ?? "";
    c.eq("the live manager got ONE nudge in the divert wording: both branches, found at startup, the switch and reset remedies, none of the sha-level framing", [probe.count(), text.includes(`checked out on "${STRAY}", not the expected mainline branch "${main}"`), text.includes("(found when the daemon started)"), text.includes(`check out "${main}"`), text.includes("project_checkout_branch") && text.includes("create:true") && text.includes("repoKey"), text.includes("/api/projects/:id/mainline-watermark/reset") && text.includes("loom open") && text.includes('{"repoKey": "<key>"}'), /git log/.test(text) || text.includes("bypass of the merge gate")], [1, true, true, true, true, true, false]);

    await rebootPass(c, mgr, p.id);
    await probe.afterWarnings("judge-divert-marker-2");
    c.eq("a second boot over the same divert files no second event and sends the new engine no nudge", [(await alertsOf(c, p.id)).length, probe.count(), watermark(c, p.id)], [1, 0, w0]);

    const strayTip = humanCommit(repo, "chore(judge): the stray branch moves on");
    const mainRef = git(repo, "rev-parse", `refs/heads/${main}`);
    const refused = await confirm(mgr, w);
    c.eq("a solo landing while the checkout is on the stray branch is refused as a divert", [refused.merged, refused.branchDiverted], [false, true]);
    c.eq("nothing moved: the main ref, the stray branch and the watermark are as they were", [git(repo, "rev-parse", `refs/heads/${main}`), head(repo), watermark(c, p.id)], [mainRef, strayTip, w0]);
    await probe.afterWarnings("judge-divert-marker-3");
    const later = (await alertsOf(c, p.id)).filter((e) => e.detail?.source === undefined);
    c.eq("the refused landing files ONE more event, from the landing path with no source, for the stray branch's new tip, and one more nudge reaches the manager", [later.length, later[0]?.detail?.evidence, later[0]?.detail?.observedBranch, later[0]?.detail?.to, probe.count()], [1, ["branch-diverted"], STRAY, strayTip, 1]);
  }),

  own("db-mainline-divert-a-raw-write-made-while-the-checkout-was-diverted-is-still-caught-once-the-branch-is-back", "a bare update-ref of main made while another branch is checked out is seen as a divert by a boot that finds the checkout still off, leaving the watermark alone, and the boot after the checkout is switched back files the raw-write event from the old watermark to the written tip", COVERS, async (c) => {
    const { repo, p, mgr } = await fixture(c);
    await addTail(c, p.id);
    const main = branchOf(repo);
    const seed = await doneWorker(c, mgr, { "seed.txt": "s\n" }, "feat(judge): seeding landing");
    c.eq("(setup) the first landing merges and stores the watermark on the main branch", [(await confirm(mgr, seed)).merged, watermark(c, p.id)], [true, { branch: main, sha: head(repo) }]);
    const w0 = watermark(c, p.id);
    let bypass;
    await rebootPass(c, mgr, p.id, (db, attempt) => {
      if (attempt > 0) return;
      git(repo, "checkout", "-q", "-b", STRAY);
      bypass = git(repo, "commit-tree", "-p", w0.sha, "-m", "raw bypass, no prefix", `${w0.sha}^{tree}`);
      git(repo, "update-ref", `refs/heads/${main}`, bypass);
    }, { until: async () => (await alertsOf(c, p.id)).length > 0 });
    const first = await alertsOf(c, p.id);
    c.eq("(setup) main was written while the stray branch stayed checked out", [git(repo, "rev-parse", `refs/heads/${main}`), branchOf(repo)], [bypass, STRAY]);
    c.eq("a boot that finds the checkout still off files ONE high divert event for the stray branch and leaves the watermark alone", [first.length, first[0]?.detail?.evidence, first[0]?.detail?.observedBranch, watermark(c, p.id)], [1, ["branch-diverted"], STRAY, w0]);
    await rebootPass(c, mgr, p.id, (db, attempt) => { if (attempt === 0) git(repo, "checkout", "-q", main); }, { until: async () => (await alertsOf(c, p.id)).length > 1 });
    c.eq("(setup) the checkout is back on main, which sits at the written tip", [branchOf(repo), head(repo)], [main, bypass]);
    const evs = await alertsOf(c, p.id);
    const raw = evs.find((e) => e.detail?.evidence?.includes("reflog-raw-write"));
    c.eq("with the branch back the next boot files the raw write: high, old watermark to written tip, a second event, the watermark still the old one", [evs.length, raw?.detail?.severity, raw?.detail?.source, raw?.detail?.from, raw?.detail?.to, raw?.detail?.suspectShas, watermark(c, p.id)], [2, "high", "boot", w0.sha, bypass, [bypass], w0]);
  }),
];
