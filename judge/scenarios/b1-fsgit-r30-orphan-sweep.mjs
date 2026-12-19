// fs-git B1 round 30: the boot-time orphan-landed sweep and the stored mainline watermark (TS test boot-reconcile-orphan-sweep-watermark-branch-pin, cases C, D and F).
// The TS test calls reconcileOrchestrationOnBoot in process. Here the daemon is restarted.
// The anchor of every read: pass A walks sessions one at a time (reference service.ts:31712). F and D wait for the withheld event itself, which the sweep files inside the subject worker `w`'s own visit (service.ts:31839-31846 and
// 31884-31891), and C waits for `w`'s own merge_done (a positive fact): the green reads are order-free. The "kept" reads of F and D catch a sweep that files the withheld event and then finalizes anyway only while `w` is visited before `k` (the event is filed before the skip decision, so seeing it does not prove `w`'s visit ended; round 29's caveat, for the kill direction). Another project's worker `k` is stopped first and `w` last, and `k`'s merge_done anchors those reads and shows "the sweep ran".
// There is no REST or event "reconcile complete" signal (docs/cutover-notes.md).
// Case C pins the outcome (a worker landed on main is finalized after the row is removed); whether the absent-row branch (`!mainlineRefResolution.ref`, the HEAD fall-through) is reached is read through m6647.
// PLANTED: the trailer commits (landed by hand), for C and D the watermark row in the stopped daemon's database, and for F the hand git calls (checkout of main, branch delete). F needs no database plant: the manager's own tool makes the watermark name the branch.
import fs from "node:fs";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { doneWorker, forWorker, git, landByHand, trustedFixture } from "../lib/fsgit.mjs";

const columnOf = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey;
const withheld = async (c, projectId) => {
  const r = await c.api.get("/api/orchestration/events?kinds=watermark_finalize_withheld");
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`the withheld events read failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.filter((e) => e.detail?.projectId === projectId);
};
/** A wait that does not throw on a timeout: the checks after it fail by assertion with their own label, never as a crash. */
const waitQuietly = async (fn, what) => { try { await waitFor(fn, { what, timeoutMs: 60000 }); } catch { /* the assertions that follow read the state */ } };
const finalized = async (c, x) => (await forWorker(c, x.subject.mgr, "merge_done", x.w)).length > 0;
const sawWithheld = (c, x) => waitQuietly(async () => (await withheld(c, x.subject.p.id)).length > 0 || (await finalized(c, x)), "the withheld event the sweep files inside the subject worker's own visit, or the subject worker's merge_done");
const watermarkKey = (projectId) => `mainline-watermark:${projectId}:primary`;

/** Two trusted projects: `anchor` with a worker whose trailer commit is on its main, and `subject` with a done worker `w` (nothing landed yet). `prep(subject)` runs before `w` exists (the manager's checkout tool refuses while a worker's worktree does). */
async function twoProjects(c, prep) {
  const anchor = await trustedFixture(c);
  const k = await doneWorker(c, anchor.mgr, { "anchor.txt": "a\n" }, "feat(judge): anchor landed");
  landByHand(anchor.repo, k.branch, "feat(judge): anchor landed by hand");
  const subject = await trustedFixture(c);
  await prep?.(subject);
  const w = await doneWorker(c, subject.mgr, { "subject.txt": "s\n" }, "feat(judge): subject landed");
  return { anchor, k, subject, w };
}

/** Stops `k` first and `w` last (see the header), and waits for each to exit. */
async function stopInOrder(c, x) {
  for (const [mgr, w] of [[x.anchor.mgr, x.k], [x.subject.mgr, x.w]]) {
    const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
    if (stopped.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stopped.data)}`);
    await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.processState ?? "exited") === "exited", { what: `worker ${w.id} exited` });
  }
}

/** PLANTED: kills the daemon, sets (or, for null, deletes) the one watermark row, boots again. */
const plantWatermark = (c, key, value) => c.daemon.killEditStart((db) => {
  const r = value === null ? db.prepare("DELETE FROM app_meta WHERE key = ?").run(key) : db.prepare("UPDATE app_meta SET value = ? WHERE key = ?").run(value, key);
  if (Number(r.changes) !== 1) throw new Error(`the watermark row ${key} was not there to plant (${r.changes} changes)`);
});

const anchored = (c, x) => waitQuietly(async () => (await forWorker(c, x.anchor.mgr, "merge_done", x.k)).length > 0, "the boot sweep's merge_done for the anchor worker (the sweep ran)");
const retained = async (c, x) => [(await forWorker(c, x.subject.mgr, "merge_done", x.w)).length, (await columnOf(c, x.w)) === "done", fs.existsSync(x.w.worktreePath), git(x.subject.repo, "branch", "--list", x.w.branch) !== ""];

export default [
  S("boot-sweep-keeps-a-worker-landed-on-main-when-the-watermark-names-a-branch-that-was-deleted-and-files-the-withheld-event", "after a restart, a worker whose trailer commit is on main keeps its worktree and card when the stored watermark names a deleted branch, and the sweep files one withheld event naming that branch, while another project's worker is finalized", ["project_checkout_branch", "worker_merge"], async (c) => {
    const ghost = "ghost-r30";
    const x = await twoProjects(c, async (subject) => {
      const made = await subject.call({ branch: ghost, create: true });
      c.eq("setup: the manager's tool created the branch and the watermark follows it", [made.ok, made.created, subject.head()], [true, true, ghost]);
      git(subject.repo, "checkout", "-q", subject.main);
      git(subject.repo, "branch", "-D", ghost);
    });
    const landed = landByHand(x.subject.repo, x.w.branch, "feat(judge): subject landed by hand");
    c.eq("setup (PLANTED): the branch the watermark names is gone and the trailer commit is on main", [git(x.subject.repo, "branch", "--list", ghost), git(x.subject.repo, "log", x.subject.main, `--grep=Loom-Worker-Branch: ${x.w.branch}`, "--format=%H"), x.subject.head()], ["", landed, x.subject.main]);
    await stopInOrder(c, x);
    await c.daemon.restart();
    await sawWithheld(c, x);
    await anchored(c, x);
    c.eq("the sweep filed one withheld event for the subject project, naming the primary repo, the cause and the deleted branch", (await withheld(c, x.subject.p.id)).map((e) => e.detail), [{ projectId: x.subject.p.id, repoKey: "primary", cause: "ref-unresolvable", branch: ghost }]);
    c.eq("the subject worker was not finalized: no merge done event, its card not done, its worktree and branch kept", await retained(c, x), [0, false, true, true]);
    c.eq("the other project's worker was finalized (the sweep ran)", [(await forWorker(c, x.anchor.mgr, "merge_done", x.k)).length, await columnOf(c, x.k)], [1, "done"]);
    c.eq("no withheld event was filed for the other project", (await withheld(c, x.anchor.p.id)).length, 0);
    c.eq("main did not move", git(x.subject.repo, "rev-parse", x.subject.main), landed);
  }),
  S("boot-sweep-keeps-a-worker-landed-on-main-while-the-watermark-row-is-unreadable-and-finalizes-it-once-the-row-is-repaired", "after a restart over a corrupt watermark row, a worker whose trailer commit is on main keeps its worktree and card and the sweep files a withheld event; after a second restart over a repaired row it is finalized", ["worker_merge"], async (c) => {
    const x = await twoProjects(c);
    const landed = landByHand(x.subject.repo, x.w.branch, "feat(judge): subject landed by hand");
    await stopInOrder(c, x);
    await plantWatermark(c, watermarkKey(x.subject.p.id), "this is not json at all");
    await sawWithheld(c, x);
    await anchored(c, x);
    c.eq("pass 1 (the corrupt row is PLANTED): one withheld event for the subject project with the unreadable cause and no branch", (await withheld(c, x.subject.p.id)).map((e) => e.detail), [{ projectId: x.subject.p.id, repoKey: "primary", cause: "unreadable" }]);
    c.eq("pass 1: the worker was not finalized: no merge done event, its card not done, its worktree and branch kept", await retained(c, x), [0, false, true, true]);
    c.eq("pass 1: the other project's worker was finalized (the sweep ran)", (await forWorker(c, x.anchor.mgr, "merge_done", x.k)).length, 1);
    await plantWatermark(c, watermarkKey(x.subject.p.id), JSON.stringify({ branch: x.subject.main, sha: landed }));
    await waitFor(async () => (await forWorker(c, x.subject.mgr, "merge_done", x.w)).length > 0, { what: "the second boot sweep's merge_done for the subject worker", timeoutMs: 60000 });
    c.eq("pass 2 (repaired row, PLANTED): the worker was finalized: one merge done event, its card done, its worktree and branch gone", [(await forWorker(c, x.subject.mgr, "merge_done", x.w)).length, await columnOf(c, x.w), fs.existsSync(x.w.worktreePath), git(x.subject.repo, "branch", "--list", x.w.branch)], [1, "done", false, ""]);
  }),
  S("boot-sweep-finalizes-a-worker-landed-on-main-when-no-watermark-row-exists", "after a restart over a daemon database whose watermark row for the project was removed while it was stopped, a worker whose trailer commit is on main is finalized and no withheld event is filed", ["worker_merge"], async (c) => {
    const x = await twoProjects(c);
    landByHand(x.subject.repo, x.w.branch, "feat(judge): subject landed by hand");
    await stopInOrder(c, x);
    await plantWatermark(c, watermarkKey(x.subject.p.id), null);
    await waitQuietly(() => finalized(c, x), "the boot sweep's merge_done for the subject worker");
    await anchored(c, x);
    c.eq("the worker was finalized (the watermark row is PLANTED absent): one merge done event, its card done, its worktree and branch gone", [(await forWorker(c, x.subject.mgr, "merge_done", x.w)).length, await columnOf(c, x.w), fs.existsSync(x.w.worktreePath), git(x.subject.repo, "branch", "--list", x.w.branch)], [1, "done", false, ""]);
    c.eq("no withheld event was filed for the subject project", (await withheld(c, x.subject.p.id)).length, 0);
    c.eq("the other project's worker was finalized (the sweep ran)", (await forWorker(c, x.anchor.mgr, "merge_done", x.k)).length, 1);
  }),
];
