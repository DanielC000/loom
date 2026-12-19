// B1 park round 1, section E of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference sessions/service.ts resumeWorkerForManager, the narrow liftWorkerRetirement of resume()):
// a manager's worker_resume brings a STOPPED worker back as the same engine session and files its own worker_retirement_lifted; every guard refuses whole and changes nothing; a full cap refuses and is not queued.
// The TS test's control that an AUTOMATIC resume of a stopped worker stays refused is in b1-park-r2-trigger.mjs (an event trigger aimed at a stopped worker); the human POST /api/sessions/:id/resume route lifts the bar too (reason allow_superseded_resume), so it cannot stand in for it.
import fs from "node:fs";
import { waitFor } from "../lib/client.mjs";
import { confirm, doneWorker, fixture, git, setCfg } from "../lib/fsgit.mjs";
import { archived, eventsFor, rowOf, sameEngineFacts, stateOf, stopAndWait } from "../lib/park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const CAP = (n) => ({ config: { orchestration: { maxConcurrentWorkers: n } } });
const refusal = (reason, message, capacity) => ({ resumed: false, refused: true, reason, message, ...(capacity ? { capacity } : {}) });
const errorOf = (r) => r.data?.error ?? (r.isError ? JSON.stringify(r.data) : "");
const sessionsOfTask = async (c, taskId) => (await c.api.get("/api/sessions")).json.filter((s) => s.taskId === taskId).length;

export default [
  S("worker-resume-brings-a-stopped-worker-back-as-the-same-engine-session-and-files-the-lift-of-its-retirement-and-every-stop-retires-it-again", "worker_resume of a stopped worker answers resumed with wasRetired true, boots the engine on the same engine session id, answers the worktree and branch it had, delivers the given nudge and else the default one, un-archives it with no second session for the task and files worker_retirement_lifted, and a later worker_stop retires it again before a second resume lifts that too", ["worker_stop", "worker_resume", "worker_list", "GET /api/orchestration/events", "GET /api/archived-sessions/:id"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("rs"), CAP(4)));
    const w = await idleWorker(c, mgr, "feat(judge): resumed worker");
    const engineId = (await c.sessionRow(w.id))?.engineSessionId;
    await stopAndWait(c, mgr, w);
    c.eq("(setup) the worker is stopped: archived, with one worker_retired event and no lift", [await archived(c, w.id), (await eventsFor(c, w.id, "worker_retired")).length, (await eventsFor(c, w.id, "worker_retirement_lifted")).length], [true, 1, 0]);
    const boots = c.bootCount(w.id);
    const r = await mgr.orch.call("worker_resume", { workerSessionId: w.id, nudge: "judge resume nudge" });
    const boot = await c.bootAfter(w.id, boots, { timeoutMs: 20000 }).catch(() => null);
    c.eq("worker_resume answers resumed with the engine session, task, branch, worktree, wasRetired true, wasParked false, the nudge queued and the capacity", [r.isError, r.data], [false, { resumed: true, workerSessionId: w.id, engineSessionId: engineId, taskId: w.task.id, branch: w.branch, worktreePath: w.worktreePath, wasParked: false, wasRetired: true, nudgeQueued: true, capacity: { cap: 4, live: 1, inFlight: 0, free: 3 } }]);
    await waitFor(() => c.promptsOf(w.id).some((p) => p.includes("judge resume nudge")), { what: "the nudge text reaching the resumed engine", timeoutMs: 40000 }).catch(() => null);
    c.eq("the engine booted again on the same engine session: resume id, own id, no fork flag and the session row's id after the nudge", await sameEngineFacts(c, w.id, boot), [engineId, engineId, false, engineId]);
    c.eq("the nudge reached the engine with the manager tag", c.promptsOf(w.id).filter((p) => p.includes("judge resume nudge")).map((p) => p.includes("[loom:from-manager] judge resume nudge")), [true]);
    const lifted = await eventsFor(c, w.id, "worker_retirement_lifted");
    c.eq("one worker_retirement_lifted event names the manager's resume, the worker is no longer archived and is live on the fleet view", [lifted.map((e) => e.detail), await archived(c, w.id), (await rowOf(mgr, w.id))?.processState], [[{ reason: "manager_worker_resume" }], false, "live"]);
    c.eq("no second session exists for the task, in the sessions list or the fleet view", [await sessionsOfTask(c, w.task.id), ((await mgr.orch.call("worker_list")).data ?? []).filter((x) => x.taskId === w.task.id).length], [1, 1]);

    await waitFor(async () => (await c.sessionRow(w.id))?.busy === false, { what: "the resumed worker idle", timeoutMs: 40000 });
    await stopAndWait(c, mgr, w);
    c.eq("a later worker_stop retires the worker again: archived, two worker_retired events and still one lift", [await archived(c, w.id), (await eventsFor(c, w.id, "worker_retired")).length, (await eventsFor(c, w.id, "worker_retirement_lifted")).length], [true, 2, 1]);
    const boots2 = c.bootCount(w.id);
    const plain = await mgr.orch.call("worker_resume", { workerSessionId: w.id });
    await c.bootAfter(w.id, boots2, { timeoutMs: 20000 }).catch(() => null);
    await waitFor(() => c.promptsOf(w.id).some((p) => p.includes("your manager resumed you after a stop")), { what: "the default nudge reaching the engine", timeoutMs: 40000 }).catch(() => null);
    c.eq("the second resume files its own lift, and without a nudge delivers the default one, whole, with the manager tag", [plain.data?.resumed, (await eventsFor(c, w.id, "worker_retirement_lifted")).length, c.promptsOf(w.id).filter((p) => p.includes("your manager resumed you after a stop")).map((p) => p.includes("[loom:from-manager] your manager resumed you after a stop; your context is intact. Continue where you left off."))], [true, 2, [true]]);
  }),

  S("worker-resume-guards-refuse-another-managers-worker-a-live-worker-a-merged-task-a-missing-worktree-a-missing-branch-and-a-claimed-task-and-change-nothing", "worker_resume refuses a worker of another manager with not your worker, a live worker with already-live, a worker whose task merged with merged naming worker_revive, a worker whose worktree is gone, one whose branch is gone, and one whose task another live worker holds, each whole and with the worker, its wakes and its events exactly as before", ["worker_resume", "worker_spawn", "worker_stop", "worker_merge_confirm", "worker_list"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const mgr = f.mgr;
    await setCfg(c, f.p, { maxConcurrentWorkers: 6 });
    const other = { orch: c.mcp(await c.session((await c.agent(f.p.id, c.uniq("mgr2"))).id, "manager"), "loom-orchestration") };
    await other.orch.init();
    const refuse = async (label, w, expected, who = mgr) => {
      const state = await stateOf(c, mgr, w.id);
      const r = await who.orch.call("worker_resume", { workerSessionId: w.id });
      c.eq(`${label}: refused whole, and nothing changed`, [r.isError, r.data, await stateOf(c, mgr, w.id)], [false, expected, state]);
    };

    const stopped = await idleWorker(c, mgr, "feat(judge): resume guard other manager");
    await stopAndWait(c, mgr, stopped);
    const stoppedState = await stateOf(c, mgr, stopped.id);
    const foreign = await other.orch.call("worker_resume", { workerSessionId: stopped.id });
    c.eq("another manager's resume is an error, whole, and changes nothing", [foreign.isError, foreign.data, await stateOf(c, mgr, stopped.id)], [false, { error: "not your worker" }, stoppedState]);

    const live = await idleWorker(c, mgr, "feat(judge): resume guard live");
    await refuse("a live worker", live, refusal("already-live", "that worker is already live"));

    const gone = await idleWorker(c, mgr, "feat(judge): resume guard worktree");
    await stopAndWait(c, mgr, gone);
    fs.rmSync(gone.worktreePath, { recursive: true, force: true });
    c.check("(PLANTED) the stopped worker's worktree directory is deleted", !fs.existsSync(gone.worktreePath));
    await refuse("a worker whose worktree is gone", gone, refusal("worktree-gone", "that worker's worktree no longer exists"));

    const nobranch = await idleWorker(c, mgr, "feat(judge): resume guard branch");
    await stopAndWait(c, mgr, nobranch);
    git(nobranch.worktreePath, "checkout", "--detach");
    git(f.repo, "branch", "-D", nobranch.branch);
    c.check("(PLANTED) the stopped worker's branch is deleted while its worktree stays", fs.existsSync(nobranch.worktreePath) && !git(f.repo, "branch", "--list", nobranch.branch));
    await refuse("a worker whose branch is gone", nobranch, refusal("branch-gone", "that worker's branch no longer exists"));

    const first = await idleWorker(c, mgr, "feat(judge): resume guard claimed");
    await stopAndWait(c, mgr, first);
    const second = await mgr.orch.call("worker_spawn", { agentId: first.agent.id, taskId: first.task.id, kickoffPrompt: "judge kickoff" });
    c.check("(setup) a new worker is spawned on the stopped worker's task", !second.isError && typeof second.data?.workerSessionId === "string", JSON.stringify(second.data));
    await waitFor(() => c.bootOf(second.data?.workerSessionId), { what: "the second worker's engine boot" });
    await refuse("a worker whose task another live worker holds", first, refusal("task-claimed", `that worker's task already has a live worker (${second.data?.workerSessionId}); stop or recycle it before resuming`));

    const done = await doneWorker(c, mgr, { "merged-guard.txt": "x\n" }, "feat(judge): resume guard merged");
    const landed = await confirm(mgr, done);
    c.check("(setup) the worker's work landed", landed.merged === true, JSON.stringify(landed).slice(0, 300));
    await waitFor(async () => (await rowOf(mgr, done.id))?.processState !== "live", { what: "the merged worker's process gone", timeoutMs: 30000 }).catch(() => null);
    await refuse("a worker whose task merged", done, refusal("merged", "that worker's task already merged; use worker_revive to follow up on it"));
  }),

  S("worker-resume-at-a-full-cap-is-refused-with-the-capacity-and-never-queued-and-two-concurrent-resumes-at-one-free-slot-admit-exactly-one", "worker_resume at a full worker cap is refused cap-full, whole with the capacity, and nothing is queued or changed, the same call succeeds once a slot is free, and two concurrent resumes of two stopped workers at one free slot resume exactly one and refuse the other cap-full", ["worker_resume", "worker_stop", "worker_list"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("rc"), CAP(1)));
    const a = await idleWorker(c, mgr, "feat(judge): cap resume a");
    await stopAndWait(c, mgr, a);
    const b = await idleWorker(c, mgr, "feat(judge): cap resume b");
    const state = await stateOf(c, mgr, a.id);
    const full = await mgr.orch.call("worker_resume", { workerSessionId: a.id });
    c.eq("a resume at a full cap is refused cap-full with the capacity, whole, and changes nothing", [full.isError, full.data, await stateOf(c, mgr, a.id)], [false, refusal("cap-full", "worker concurrency cap reached (1); retry when a slot frees (a resume is not queued)", { cap: 1, live: 1, inFlight: 0, free: 0 }), state]);
    await stopAndWait(c, mgr, b);
    const ok = await mgr.orch.call("worker_resume", { workerSessionId: a.id });
    c.eq("(control) once a slot is free the same call resumes the worker", [ok.data?.resumed, ok.data?.capacity], [true, { cap: 1, live: 1, inFlight: 0, free: 0 }]);
    await stopAndWait(c, mgr, a);
    const both = await Promise.all([a, b].map((w) => mgr.orch.call("worker_resume", { workerSessionId: w.id })));
    c.eq("two concurrent resumes at one free slot admit exactly one and refuse the other cap-full", [both.filter((r) => r.data?.resumed === true).length, both.filter((r) => r.data?.reason === "cap-full").length], [1, 1]);
    c.eq("exactly one of the two workers is live", ((await mgr.orch.call("worker_list")).data ?? []).filter((w) => [a.id, b.id].includes(w.workerSessionId) && w.processState === "live").length, 1);
  }),
];
