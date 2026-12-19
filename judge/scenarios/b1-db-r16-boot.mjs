// B1 DB round 16, the mainline check at daemon boot (TS test mainline-watch-boot, card 59d2577a): a clean boot moves the watermark and the next landing freezes trust once, a move made while the daemon was down is alerted once and re-detected by the next landing, and a first sight on a stray branch is declined once.
// The TS test boots two in-process services over one home with a stub pty and no manager at boot; the judge's manager is live at boot (see the row note for what that changes).
import { addTail, alertsOf, bootPass, branchOf, head, humanCommit, aKey, metaOf, nudgeProbe, rebootPass, TAIL, watermark } from "../lib/mainline.mjs";
import { confirm, doneWorker, fixture, git } from "../lib/fsgit.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["GET /api/orchestration/events", "POST /api/projects", "PATCH /api/projects/:id", "POST /api/sessions/:id/input"];
const bySource = (evs, source) => evs.filter((e) => e.detail?.source === source);

export default [
  own("db-mainline-boot-clean-boot-moves-the-watermark-and-the-next-landing-freezes-trust-once-and-a-move-made-while-down-is-alerted-once-and-re-detected-by-the-next-landing", "a human commit made while the daemon is down is silent at boot and moves the watermark, the next landing files one trust-freeze event and one nudge, a move of main made while down files one boot event whose nudge reaches the live manager and leaves the watermark, the next landing re-detects it with one more event and nudge, and a further boot and landing add nothing", COVERS, async (c) => {
    const { repo, p, mgr } = await fixture(c);
    await addTail(c, p.id);
    const probe = nudgeProbe(c, mgr);
    c.eq("(setup) no watermark exists before the first landing", watermark(c, p.id), null);
    const a0 = await doneWorker(c, mgr, { "a0.txt": "0\n" }, "feat(judge): first landing");
    c.eq("(setup) the first landing merges", (await confirm(mgr, a0)).merged, true);
    c.eq("the first landing initialised the watermark at the landed tip and filed nothing", [watermark(c, p.id)?.sha, (await alertsOf(c, p.id)).length], [head(repo), 0]);

    await rebootPass(c, mgr, p.id);
    c.eq("a boot with nothing moved files nothing and leaves the watermark at the landed tip", [(await alertsOf(c, p.id)).length, watermark(c, p.id)?.sha], [0, head(repo)]);

    let human;
    await rebootPass(c, mgr, p.id, (db, attempt) => { if (attempt === 0) human = humanCommit(repo, "docs(judge): a human commit while the daemon is down"); }, { until: () => watermark(c, p.id)?.sha === human });
    c.eq("a human commit made while down files nothing at boot and the watermark moves to it", [(await alertsOf(c, p.id)).length, watermark(c, p.id)?.sha], [0, human]);
    const a1 = await doneWorker(c, mgr, { "a1.txt": "1\n" }, "feat(judge): landing after the clean boot");
    c.eq("(setup) the next landing merges", (await confirm(mgr, a1)).merged, true);
    await probe.afterWarnings("judge-marker-freeze");
    const freeze = await alertsOf(c, p.id);
    c.eq("it files exactly ONE event, the trust freeze (high, the manager's own id), and tells the manager once", [freeze.length, freeze[0]?.detail?.source, freeze[0]?.detail?.severity, freeze[0]?.managerSessionId, probe.count()], [1, "landing-trust-freeze", "high", mgr.sess.id, 1]);

    const down = watermark(c, p.id)?.sha;
    const v = await doneWorker(c, mgr, { "v.txt": "v\n" }, "feat(judge): the worker whose tip main is moved onto");
    const nxt = await doneWorker(c, mgr, { "n.txt": "n\n" }, "feat(judge): the landing that re-detects the move");
    const vTip = git(v.worktreePath, "rev-parse", "HEAD");
    await rebootPass(c, mgr, p.id, (db, attempt) => { if (attempt === 0) { git(repo, "update-ref", `refs/heads/${branchOf(repo)}`, vTip); git(repo, "reset", "-q", "--hard"); } }, { until: async () => bySource(await alertsOf(c, p.id), "boot").length > 0 });
    await probe.afterWarnings("judge-marker-boot");
    const atBoot = await alertsOf(c, p.id);
    const bootEv = bySource(atBoot, "boot");
    c.eq("a move of main made while down files ONE high boot event for the primary repo: new tip as to and a suspect, no manager id, beside the freeze event", [bootEv.length, bySource(atBoot, "landing-trust-freeze").length, bootEv[0]?.detail?.severity, bootEv[0]?.detail?.repoKey, bootEv[0]?.detail?.from, bootEv[0]?.detail?.to, bootEv[0]?.detail?.suspectShas?.includes(vTip), bootEv[0]?.managerSessionId], [1, 1, "high", "primary", down, vTip, true, ""]);
    c.eq("the boot does not advance the watermark, and the live manager got ONE nudge saying it was found at startup", [watermark(c, p.id)?.sha, probe.count(), probe.texts()[0]?.includes("(found when the daemon started)")], [down, 1, true]);

    c.eq("(setup) the next landing merges, never refused", (await confirm(mgr, nxt)).merged, true);
    await probe.afterWarnings("judge-marker-redetect");
    const afterLanding = await alertsOf(c, p.id);
    const redetect = afterLanding.filter((e) => e.detail?.source === undefined);
    c.eq("the landing re-detects the move: ONE sourceless event naming the same tip, a second nudge, one boot and one freeze event, watermark at the landed tip", [redetect.length, redetect[0]?.detail?.suspectShas?.includes(vTip), probe.count(), bySource(afterLanding, "boot").length, bySource(afterLanding, "landing-trust-freeze").length, watermark(c, p.id)?.sha], [1, true, 2, 1, 1, head(repo)]);

    await rebootPass(c, mgr, p.id, undefined, { until: () => watermark(c, p.id)?.sha === head(repo) });
    const y = await doneWorker(c, mgr, { "y.txt": "y\n" }, "feat(judge): landing after the move was reported");
    c.eq("(setup) the landing after a further boot merges", (await confirm(mgr, y)).merged, true);
    await probe.afterWarnings("judge-marker-dedupe");
    const settled = await alertsOf(c, p.id);
    c.eq("a further boot and landing add no event of any of the three kinds and no nudge to the new engine", [settled.filter((e) => e.detail?.source === undefined).length, bySource(settled, "boot").length, bySource(settled, "landing-trust-freeze").length, probe.count()], [1, 1, 1, 0]);
  }),

  own("db-mainline-boot-first-sight-on-a-stray-branch-with-a-resolvable-default-stays-unseeded-and-files-one-low-event-once", "a project whose repo is checked out on a branch other than its resolvable default has no watermark seeded at boot and gets one low first-sight-declined event naming both branches, and a second boot files nothing more", COVERS, async (c) => {
    const repo = c.makeRepo();
    const main = branchOf(repo);
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${main}`);
    git(repo, "checkout", "-q", "-b", "boot-stray");
    const p = await c.project("mw-boot-stray", { repoPath: repo });
    const tail = await addTail(c, p.id);
    c.eq("(setup) the default resolves to the main branch while the checkout is on the stray one, and nothing is stored", [git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"), branchOf(repo), watermark(c, p.id), watermark(c, p.id, TAIL)], [`origin/${main}`, "boot-stray", null, null]);
    await bootPass(c, p.id);
    c.eq("(control) the pass reached the trailing key and seeded it, so the primary repo was read and passed over", watermark(c, p.id, TAIL)?.sha, head(tail.path));
    const first = await alertsOf(c, p.id);
    c.eq("the stray first sight stays unseeded and files ONE low event naming the stray branch as seen and the default as expected", [watermark(c, p.id), first.length, first[0]?.detail?.severity, first[0]?.detail?.evidence?.includes("first-sight-declined"), first[0]?.detail?.branch, first[0]?.detail?.expectedBranch, first[0]?.detail?.source], [null, 1, "low", true, "boot-stray", main, "boot"]);
    await bootPass(c, p.id);
    c.eq("a second boot over the same fact files nothing more and still seeds nothing", [watermark(c, p.id), (await alertsOf(c, p.id)).length, JSON.parse(metaOf(c, aKey(p.id)) ?? "null")?.evidence], [null, 1, ["first-sight-declined"]]);
  }),
];
