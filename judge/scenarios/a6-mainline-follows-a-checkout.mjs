// A.6 invariant 8, the mainline watermark following a manager's own branch switch: after project_checkout_branch creates a branch and later switches back, a landing onto each branch is accepted as Loom's own
// (no high mainline_moved_outside_loom alert, one low re-point record per checkout, the content lands on the checked-out branch only). The refusal side of the tool is pinned by the manager-checkout-* scenarios.
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, git, trustedFixture } from "../lib/fsgit.mjs";

export default [
  S("mainline-watermark-follows-a-managers-branch-create-and-switch-back-so-landings-onto-each-branch-each-file-a-repoint-record-and-no-high-alert", "after the manager creates a branch and later switches back to the first one, a worker's landing onto each branch merges onto the checked-out branch only and files no high moved-outside-Loom alert, while each checkout files its own low re-point record", ["project_checkout_branch", "worker_merge_confirm", "mainline watermark trust"], async (c) => {
    const t = await trustedFixture(c);
    const filed = async (severity) => (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((e) => e.detail?.projectId === t.p.id && e.detail?.severity === severity);
    const repoints = async () => (await filed("low")).filter((e) => e.detail.source === "manager-checkout").map((e) => [e.detail.previousWatermark.branch, e.detail.newWatermark.branch, e.detail.newWatermark.sha]);
    const has = (branch, file) => { try { git(t.repo, "cat-file", "-e", `${branch}:${file}`); return true; } catch { return false; } };
    const made = await t.call({ branch: "feat-b", create: true });
    c.eq("the manager creates feat-b and canonical is on it", [made.ok, made.created, t.head()], [true, true, "feat-b"]);
    const created = [t.main, "feat-b", git(t.repo, "rev-parse", "feat-b")];
    c.eq("the create filed one low re-point record, from the first branch to feat-b at its tip", await repoints(), [created]);
    const w1 = await doneWorker(c, t.mgr, { "on-b.txt": "b\n" });
    c.eq("a worker's landing merges", (await confirm(t.mgr, w1)).merged, true);
    c.eq("it landed on feat-b and not on the first branch, and no high alert was filed", [has("feat-b", "on-b.txt"), has(t.main, "on-b.txt"), (await filed("high")).length], [true, false, 0]);
    const back = await t.call({ branch: t.main });
    c.eq("the manager switches back to the first branch", [back.ok, t.head()], [true, t.main]);
    const switched = ["feat-b", t.main, git(t.repo, "rev-parse", t.main)];
    c.eq("the switch filed a second re-point record, from feat-b to the first branch at its tip, besides the create's", (await repoints()).map((r) => r.join(">")).sort(), [created, switched].map((r) => r.join(">")).sort());
    const w2 = await doneWorker(c, t.mgr, { "on-main.txt": "m\n" });
    c.eq("a second worker's landing merges", (await confirm(t.mgr, w2)).merged, true);
    c.eq("it landed on the first branch and not on feat-b, and still no high alert was filed", [has(t.main, "on-main.txt"), has("feat-b", "on-main.txt"), (await filed("high")).length], [true, false, 0]);
  }),
];
