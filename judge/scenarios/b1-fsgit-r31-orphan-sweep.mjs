// fs-git B1 round 31: the boot-time orphan-landed sweep (TS test boot-reconcile-orphan-sweep-watermark-branch-pin, cases C and E).
// The TS test calls reconcileOrchestrationOnBoot in process. Here the daemon is restarted. The anchor of the "kept" read (E) is round 29's: pass A walks sessions ORDER BY last_activity DESC, one at a time (docs/cutover-notes.md).
// C2 makes case C's absent-row path deterministic. Round 30's case C reached the absent-row HEAD fall-through only because the boot tripwire (checkMainlineMovesOnBoot, service.ts:27675, kicked un-awaited at index.ts:1432) had not yet first-sight-stored the row when the sweep (index.ts:1376) read it.
// Here the tripwire DECLINES to seed (the checked-out branch is not the default branch origin/HEAD names, service.ts:27321-27336), whichever side wins that race the row stays absent, and the decline is a durable event the scenario waits for.
// E: two projects bound to ONE repository path (the REST create has no repo-path uniqueness check): one sweep pass reads two different bases for the same repository. Project 1's stored watermark names main. Project 2 has no row ONLY AT FIRST: the boot tripwire may first-sight-store it (W = the checked-out stray branch, service.ts:27062-27069 and :27333-27335) before the sweep reads it, so project 2's base is either HEAD or that stray ref; both are the stray branch and both differ from project 1's main, so the scenario's reads hold either way, but "no row" is not what the sweep necessarily reads.
// E2: the sweep's watermark-base scan of project 1 is HELD inside git (the git stand-in's release mode) while GET /api/projects/:id/git/branches (resolveWorkerBranchInfo, worktrees.ts:9741, REST server.ts:5515) reads the HEAD base of the same repository: that read must not join the held scan (in-flight dedup keyed by repository path AND base, card eb58b8bd, worktrees.ts:9497).
// PLANTED: the trailer commits (landed by hand), the watermark row removed in the stopped daemon's database (C2), and the origin/HEAD ref (C2).
import fs from "node:fs";
import path from "node:path";
import { S, shimOwn } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { doneWorker, forWorker, git, landByHand, setCfg, trustedFixture } from "../lib/fsgit.mjs";

const columnOf = async (c, w) => {
  const r = await c.api.get(`/api/tasks/${w.task.id}`);
  if (r.status !== 200) throw new Error(`the task read failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.columnKey;
};
const eventsOf = async (c, kind, projectId) => {
  const r = await c.api.get(`/api/orchestration/events?kinds=${kind}`);
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`the ${kind} events read failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.filter((e) => e.detail?.projectId === projectId);
};
/** A wait that does not throw on a timeout: the checks after it fail by assertion with their own label, never as a crash. */
const waitQuietly = async (fn, what) => { try { await waitFor(fn, { what, timeoutMs: 60000 }); } catch { /* the assertions that follow read the state */ } };
const finalized = async (c, mgr, w) => (await forWorker(c, mgr, "merge_done", w)).length > 0;

/** Stops the workers in the order given (each manager with its worker) and waits for each to exit. */
async function stopInOrder(c, pairs) {
  for (const [mgr, w] of pairs) {
    const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
    if (stopped.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stopped.data)}`);
    await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.processState ?? "exited") === "exited", { what: `worker ${w.id} exited` });
  }
}

export default [
  S("boot-sweep-finalizes-a-worker-landed-on-the-checked-out-branch-while-the-boot-tripwire-declines-to-seed-the-absent-row", "after a restart over a removed watermark row, with the checkout on a branch that is not the default branch origin/HEAD names, the boot tripwire declines to seed the row and the sweep still finalizes a worker whose trailer commit is on the checked-out branch, while another project's worker is finalized", ["worker_merge"], async (c) => {
    const anchor = await trustedFixture(c);
    const k = await doneWorker(c, anchor.mgr, { "anchor.txt": "a\n" }, "feat(judge): anchor landed");
    landByHand(anchor.repo, k.branch, "feat(judge): anchor landed by hand");
    const subject = await trustedFixture(c);
    const w = await doneWorker(c, subject.mgr, { "subject.txt": "s\n" }, "feat(judge): subject landed");
    const mainTip = git(subject.repo, "rev-parse", subject.main);
    git(subject.repo, "update-ref", `refs/remotes/origin/${subject.main}`, mainTip);
    git(subject.repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${subject.main}`);
    git(subject.repo, "checkout", "-q", "-b", "side-r31");
    const landed = landByHand(subject.repo, w.branch, "feat(judge): subject landed by hand");
    c.eq("setup (PLANTED): origin/HEAD names the default branch, the checkout is on another branch and the trailer commit is on that branch only", [git(subject.repo, "symbolic-ref", "refs/remotes/origin/HEAD"), subject.head(), git(subject.repo, "log", subject.main, `--grep=Loom-Worker-Branch: ${w.branch}`, "--format=%H"), git(subject.repo, "log", "side-r31", `--grep=Loom-Worker-Branch: ${w.branch}`, "--format=%H")], [`refs/remotes/origin/${subject.main}`, "side-r31", "", landed]);
    await stopInOrder(c, [[anchor.mgr, k], [subject.mgr, w]]);
    await c.daemon.killEditStart((db) => {
      const r = db.prepare("DELETE FROM app_meta WHERE key = ?").run(`mainline-watermark:${subject.p.id}:primary`);
      if (Number(r.changes) !== 1) throw new Error(`the watermark row was not there to plant (${r.changes} changes)`);
    });
    await waitQuietly(async () => (await eventsOf(c, "mainline_moved_outside_loom", subject.p.id)).length > 0, "the boot tripwire's first-sight-declined event for the subject project");
    await waitQuietly(() => finalized(c, subject.mgr, w), "the boot sweep's merge_done for the subject worker");
    await waitQuietly(() => finalized(c, anchor.mgr, k), "the boot sweep's merge_done for the anchor worker (the sweep ran)");
    const declined = await eventsOf(c, "mainline_moved_outside_loom", subject.p.id);
    c.eq("the boot tripwire declined to seed: one first-sight-declined event, the checked-out branch against the default branch", declined.map((e) => [e.detail.repoKey, e.detail.branch, e.detail.evidence, e.detail.expectedBranch, e.detail.source]), [["primary", "side-r31", ["first-sight-declined"], subject.main, "boot"]]);
    c.eq("the worker landed on the checked-out branch was finalized: one merge done event, its card done, its worktree and branch gone", [(await forWorker(c, subject.mgr, "merge_done", w)).length, await columnOf(c, w), fs.existsSync(w.worktreePath), git(subject.repo, "branch", "--list", w.branch)], [1, "done", false, ""]);
    c.eq("no withheld event was filed for the subject project", (await eventsOf(c, "watermark_finalize_withheld", subject.p.id)).length, 0);
    c.eq("the other project's worker was finalized (the sweep ran)", [(await forWorker(c, anchor.mgr, "merge_done", k)).length, await columnOf(c, k)], [1, "done"]);
    c.eq("the default branch did not move", git(subject.repo, "rev-parse", subject.main), mainTip);
  }),
  S("boot-sweep-reads-two-bases-for-one-repository-when-two-projects-share-its-path", "after a restart, with two projects bound to one repository path, the sweep finalizes the worker of the project with no watermark row at setup (the boot tripwire may seed it with the stray branch first; either way it scans the stray branch) and keeps both workers of the project whose stored watermark names main (the second read against main follows the other project's read of the other base), though all three trailer commits are on the stray branch only", ["worker_merge"], async (c) => {
    const one = await trustedFixture(c);
    const anchor = await trustedFixture(c);
    const two = { p: await c.project(undefined, { repoPath: one.repo }) };
    two.mgr = await c.manager(two.p);
    c.status("raise project 1's worker cap so two of its workers can be live", await setCfg(c, one.p, { maxConcurrentWorkers: 50 }), 200);
    c.eq("setup: the two projects share one non-empty repository path", [typeof one.p.repoPath, one.p.repoPath === two.p.repoPath], ["string", true]);
    const w1a = await doneWorker(c, one.mgr, { "one-a.txt": "1a\n" }, "feat(judge): project one first landed");
    const w1b = await doneWorker(c, one.mgr, { "one-b.txt": "1b\n" }, "feat(judge): project one second landed");
    const w2 = await doneWorker(c, two.mgr, { "two.txt": "2\n" }, "feat(judge): project two landed");
    const k = await doneWorker(c, anchor.mgr, { "anchor.txt": "a\n" }, "feat(judge): anchor landed");
    landByHand(anchor.repo, k.branch, "feat(judge): anchor landed by hand");
    const mainTip = git(one.repo, "rev-parse", one.main);
    git(one.repo, "checkout", "-q", "-b", "stray-r32");
    const handLanded = [w1a, w1b, w2].map((w) => landByHand(one.repo, w.branch, `feat(judge): ${w.branch} landed by hand`));
    const onMain = (w) => git(one.repo, "log", one.main, `--grep=Loom-Worker-Branch: ${w.branch}`, "--format=%H");
    const onStray = (w) => git(one.repo, "log", "stray-r32", `--grep=Loom-Worker-Branch: ${w.branch}`, "--format=%H");
    c.eq("setup (PLANTED): the three trailer commits are on the stray branch only and the checkout is on it", [[w1a, w1b, w2].map(onMain), [w1a, w1b, w2].map(onStray), one.head()], [["", "", ""], handLanded, "stray-r32"]);
    // Pass A walks sessions ORDER BY last_activity DESC (docs/cutover-notes.md): the worker stopped last is visited first, so stopping k, w1b, w2, w1a in that order visits w1a (main base), w2 (checked-out base), w1b (main base again), then k.
    await stopInOrder(c, [[anchor.mgr, k], [one.mgr, w1b], [two.mgr, w2], [one.mgr, w1a]]);
    await c.daemon.restart();
    await waitQuietly(() => finalized(c, anchor.mgr, k), "the boot sweep's merge_done for the anchor worker, visited after every other worker");
    c.eq("the anchor worker was finalized (the sweep ran past every other worker)", [(await forWorker(c, anchor.mgr, "merge_done", k)).length, await columnOf(c, k)], [1, "done"]);
    c.eq("project 2's worker, read against the checked-out stray branch, was finalized", [(await forWorker(c, two.mgr, "merge_done", w2)).length, await columnOf(c, w2), fs.existsSync(w2.worktreePath)], [1, "done", false]);
    const kept = (w) => Promise.all([forWorker(c, one.mgr, "merge_done", w).then((e) => e.length), columnOf(c, w), fs.existsSync(w.worktreePath), git(one.repo, "branch", "--list", w.branch) !== ""]);
    c.eq("both of project 1's workers (read against main, the second after project 2's read) are kept: no merge done, in review, worktree and branch kept", [await kept(w1a), await kept(w1b)], [[0, "review", true, true], [0, "review", true, true]]);
    c.eq("main did not move", git(one.repo, "rev-parse", one.main), mainTip);
  }),
  shimOwn("boot-sweep-holds-its-watermark-base-scan-while-a-branches-read-of-the-checked-out-base-is-answered", "while the boot sweep's scan of the stored watermark base (main) is held inside git, the branches read of the same repository answers from the checked-out stray branch, and reports the worker branch merged", ["worker_merge"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const shim = c.daemon.gitShim;
    const one = await trustedFixture(c);
    const w1 = await doneWorker(c, one.mgr, { "one.txt": "1\n" }, "feat(judge): held scan landed");
    git(one.repo, "checkout", "-q", "-b", "stray-r31-e2");
    const landed = landByHand(one.repo, w1.branch, "feat(judge): held scan landed by hand");
    c.eq("setup (PLANTED): the trailer commit is on the stray branch only and the checkout is on it", [git(one.repo, "log", one.main, `--grep=Loom-Worker-Branch: ${w1.branch}`, "--format=%H"), git(one.repo, "log", "stray-r31-e2", `--grep=Loom-Worker-Branch: ${w1.branch}`, "--format=%H"), one.head()], ["", landed, "stray-r31-e2"]);
    await stopInOrder(c, [[one.mgr, w1]]);
    const releaseFile = path.join(fs.mkdtempSync(path.join(shim.dir, "rel-")), "release.txt");
    c.onDone(async () => { fs.writeFileSync(releaseFile, "go\n"); });
    const held = () => shim.calls().filter((x) => x.mode === "release");
    const released = () => shim.calls().filter((x) => x.mode === "released").length;
    shim.arm({ sub: "log", has: ["--end-of-options", `refs/heads/${one.main}`], mode: "release", releaseFile, holdMs: 120000, once: true });
    await c.daemon.restart();
    await waitQuietly(() => held().length === 1, "the sweep's scan of the watermark base held inside git");
    c.eq("setup: one git log of the main base is held, nothing is released yet", [held().length, held()[0]?.sub, held()[0]?.argv?.at(-1), released()], [1, "log", `refs/heads/${one.main}`, 0]);
    c.eq("setup: the held call is the whole-history scan, its argv carries no --grep (so the branches read's own scan cannot be the held call)", held()[0]?.argv?.some((a) => a.startsWith("--grep")), false);
    const read = c.api.get(`/api/projects/${one.p.id}/git/branches`).then((r) => ({ r }), (e) => ({ e }));
    const answer = await Promise.race([read, new Promise((resolve) => setTimeout(() => resolve({ late: true }), 25000))]);
    c.eq("the branches read answered while the main-base scan was still held (non-discriminating on the reference: merged:true below is the discriminator)", [answer.late === undefined, answer.r?.status, released()], [true, 200, 0]);
    c.eq("it reports the worker branch merged (the checked-out base holds its trailer commit)", answer.r?.json?.worker?.filter((b) => b.branch === w1.branch).map((b) => b.merged), [true]);
    fs.writeFileSync(releaseFile, "go\n");
    await waitQuietly(() => released() === 1, "the held scan released");
    c.eq("the held scan finished once released", released(), 1);
    const again = await c.api.get(`/api/projects/${one.p.id}/git/branches`);
    c.eq("a second branches read after the scan finished still reports the worker branch merged (TS L258: the HEAD-base repeat call)", [again.status, again.json?.worker?.filter((b) => b.branch === w1.branch).map((b) => b.merged)], [200, [true]]);
  }),
];
