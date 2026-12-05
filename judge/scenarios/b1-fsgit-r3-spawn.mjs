// fs-git B1 round 3: which worker spawns the manager's worker_spawn accepts (TS tests worker-spawn-live-task-guard, worker-spawn-taskless):
// one worker per card, and a spawn with no card at all. A repeat worker_spawn with the card's full id from the same manager is answered from the
// spawn the daemon retained for ten minutes (reused:true); the same spawn by an 8-character id prefix is a different key and reaches the live-worker refusal.
import fs from "node:fs";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";
import { confirm, fixture, git, setCfg } from "../lib/fsgit.mjs";

const spawn = (mgr, args) => mgr.orch.call("worker_spawn", { kickoffPrompt: "judge kickoff", ...args });
const liveWorkers = async (c, p) => (await c.api.get("/api/sessions")).json.filter((s) => s.projectId === p.id && s.role === "worker" && s.processState === "live").map((s) => s.id).sort();
const errorOf = (r) => r.data?.error ?? (r.isError ? JSON.stringify(r.data) : "");
/** A worker session of the manager, spawned with no card, with its orchestration client. */
async function spawnTaskless(c, mgr, agentId) {
  const r = await spawn(mgr, { agentId });
  if (r.isError || !r.data?.workerSessionId) throw new Error(`taskless worker_spawn failed: ${JSON.stringify(r.data)}`);
  const { workerSessionId: id, worktreePath, branch } = r.data;
  await waitFor(() => c.bootOf(id), { what: `worker ${id} engine boot` });
  const m = c.mcp({ id, boot: () => c.bootOf(id) }, "loom-orchestration");
  await m.init();
  return { id, worktreePath, branch, m, spawn: r.data };
}

export default [
  S("worker-spawn-on-a-card-with-a-live-worker-is-replayed-for-the-same-manager-refused-for-another-and-new-once-the-worker-is-stopped", "a second worker_spawn on a card that has a live worker answers that same worker with reused:true and creates no session while the first worker's uncommitted file stays in its worktree, another manager's spawn on the card is refused as the other manager's recent spawn with no new session, and once the first worker is stopped the same spawn answers a new worker session", ["worker_spawn", "POST /api/sessions/:id/stop"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const w1 = await c.worker(f.mgr);
    const dirty = `${w1.worktreePath}/UNCOMMITTED.txt`;
    fs.writeFileSync(dirty, "work in progress — must survive a blocked re-spawn\n");
    const before = await liveWorkers(c, f.p);
    c.eq("(0) the first worker is live on the card", before, [w1.id]);

    const r1 = await spawn(f.mgr, { agentId: w1.agent.id, taskId: w1.task.id });
    c.eq("(1) a second spawn on the card answers the first worker again, flagged as reused", [r1.data?.workerSessionId, r1.data?.reused], [w1.id, true]);
    c.eq("(2) no worker session was created and the first worker's uncommitted file is intact", [await liveWorkers(c, f.p), fs.readFileSync(dirty, "utf8")], [before, "work in progress — must survive a blocked re-spawn\n"]);

    const mgr2Agent = await c.agent(f.p.id, c.uniq("mgr2"));
    const mgr2 = { orch: c.mcp(await c.session(mgr2Agent.id, "manager"), "loom-orchestration") };
    await mgr2.orch.init();
    const r3 = await spawn(mgr2, { agentId: w1.agent.id, taskId: w1.task.id });
    c.check("(3) another manager's spawn on the card is refused as the other manager's recent spawn and attaches to nothing", /already spawned by another manager's recent op/.test(errorOf(r3)) && r3.data?.workerSessionId === undefined, errorOf(r3) || JSON.stringify(r3.data).slice(0, 200));
    c.eq("(3) still exactly the first worker is live", await liveWorkers(c, f.p), before);

    // an 8-character id prefix is a different retained-spawn key from the full id, so it reaches the service's own live-worker refusal
    const live = `worker_spawn taskId '${w1.task.id}' already has a live worker (${w1.id}); stop or recycle it before re-spawning`;
    const p1 = await spawn(f.mgr, { agentId: w1.agent.id, taskId: w1.task.id.slice(0, 8) });
    c.eq("(1p) the same manager's spawn by id prefix is refused with the live-worker text naming the full card id and the first worker", errorOf(p1), live);
    const p3 = await spawn(mgr2, { agentId: w1.agent.id, taskId: w1.task.id.slice(0, 8) });
    c.eq("(3p) another manager's spawn by id prefix is refused with the same text", errorOf(p3), live);
    c.eq("(3p) neither prefix spawn created a session and the first worker's file is intact", [await liveWorkers(c, f.p), fs.readFileSync(dirty, "utf8")], [before, "work in progress — must survive a blocked re-spawn\n"]);

    c.status("(4) stop the first worker", await c.api.post(`/api/sessions/${w1.id}/stop`, {}), 200);
    await waitFor(async () => (await c.sessionRow(w1.id))?.processState !== "live", { what: "the first worker no longer live" });
    const fresh = await waitFor(async () => { const r = await spawn(f.mgr, { agentId: w1.agent.id, taskId: w1.task.id }); return r.data?.workerSessionId && r.data.workerSessionId !== w1.id ? r : null; }, { what: "a spawn answering a new worker", timeoutMs: 15000, intervalMs: 1000 }).catch(() => null);
    c.eq("(4) the same spawn answers a new worker session, which is the one live worker on the card", [fresh !== null, fresh && (await liveWorkers(c, f.p)).join() === fresh.data.workerSessionId], [true, true]);
  }),

  S("worker-spawn-without-a-card-gets-its-own-worktree-counts-toward-the-cap-reports-without-a-board-move-and-lands-without-touching-the-board", "a worker_spawn with no taskId answers a worker with its own worktree and branch and no card, two of them never share either, a reviewer of a no-commit profile spawns beside a live card worker, the reviewer's done report auto-retires it with no warning and leaves the card where it was, a plain cardless worker's done report with no commits warns and stays live, a cardless worker with a commit lands through worker_merge_confirm without moving any card, and a cardless spawn fills a slot of a cap of two", ["worker_spawn", "worker_report", "worker_merge_confirm"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    c.status("raise the worker cap", await setCfg(c, f.p, { maxConcurrentWorkers: 20 }), 200);
    const dev = await c.agent(f.p.id, c.uniq("dev"));
    const reviewerProfile = await c.api.post("/api/profiles", { name: c.uniq("reviewer"), role: "worker", noCommit: true });
    if (reviewerProfile.status !== 201) throw new Error(`profile ${reviewerProfile.status} ${reviewerProfile.text}`);
    const reviewerAgent = await c.agent(f.p.id, c.uniq("cr"));
    c.status("bind the no-commit profile to the reviewer agent", await c.api.post(`/api/agents/${reviewerAgent.id}`, { profileId: reviewerProfile.json.id }), 200);
    const card = (await c.api.post(`/api/projects/${f.p.id}/tasks`, { title: "feat(judge): the real card", body: "" })).json;
    const column = async (id) => (await c.api.get(`/api/tasks/${id}`)).json.columnKey;

    const spike = await spawnTaskless(c, f.mgr, dev.id);
    const row = await c.sessionRow(spike.id);
    c.eq("(1) a cardless spawn is a worker with no card", [row.role, row.taskId], ["worker", null]);
    c.eq("(1) it has its own worktree on disk and the card is untouched", [fs.existsSync(spike.worktreePath), await column(card.id)], [true, "backlog"]);
    const spike2 = await spawnTaskless(c, f.mgr, dev.id);
    const live = await liveWorkers(c, f.p);
    c.eq("(2) a second cardless spawn gets a different worktree and branch and both are live", [spike2.worktreePath !== spike.worktreePath, spike2.branch !== spike.branch, live.includes(spike.id), live.includes(spike2.id)], [true, true, true, true]);

    const author = await c.worker(f.mgr, { title: "feat(judge): the author's card" });
    const reviewer = await spawnTaskless(c, f.mgr, reviewerAgent.id);
    const reviewerRow = await c.sessionRow(reviewer.id);
    c.eq("(3) a no-commit reviewer with no card spawns beside the live author and has its own worktree and branch", [reviewerRow.taskId, reviewerRow.noCommit, reviewer.worktreePath !== author.worktreePath, reviewer.branch !== author.branch, fs.existsSync(author.worktreePath)], [null, true, true, true, true]);
    c.eq("(3) the author is still live on its card beside the reviewer", [(await liveWorkers(c, f.p)).includes(author.id), await column(author.task.id)], [true, "in_progress"]);

    const second = await spawn(f.mgr, { agentId: dev.id, taskId: author.task.id.slice(0, 8) });
    c.eq("(4) a second card worker on the author's card, asked by id prefix, is still refused naming the live author", errorOf(second), `worker_spawn taskId '${author.task.id}' already has a live worker (${author.id}); stop or recycle it before re-spawning`);

    const doneReviewer =await reviewer.m.call("worker_report", { status: "done", summary: "reviewed — no findings" });
    c.eq("(6a) the cardless reviewer's done report is accepted and retires it with no warning", [doneReviewer.isError, doneReviewer.data?.reported, doneReviewer.data?.autoRetired, doneReviewer.data?.warning], [false, true, true, undefined]);
    c.eq("(6a) the author's card is where the author's own spawn put it, untouched by the reviewer's report", await column(author.task.id), "in_progress");
    const doneSpike = await spike.m.call("worker_report", { status: "done", summary: "nothing landed, just research" });
    c.eq("(6b) a plain cardless worker's done report with no commits is accepted, warns and is not auto-retired", [doneSpike.data?.reported, typeof doneSpike.data?.warning, doneSpike.data?.autoRetired], [true, "string", undefined]);

    const lander = await spawnTaskless(c, f.mgr, dev.id);
    c.commitIn(lander.worktreePath, "spike-finding.txt", "turned out to be worth landing\n", "feat(judge): a spike worth landing");
    await lander.m.call("worker_report", { status: "done", summary: "has a commit" });
    const cards = async () => (await c.api.get(`/api/projects/${f.p.id}/tasks`)).json.map((t) => [t.id, t.columnKey]).sort();
    const cardsBefore = await cards();
    const headBefore = git(f.repo, "rev-parse", "HEAD");
    const merged = await confirm(f.mgr, { id: lander.id });
    c.eq("(7) the cardless worker's branch merges", merged.merged, true);
    c.eq("(7) the file is on main as exactly one new commit", [fs.existsSync(`${f.repo}/spike-finding.txt`), git(f.repo, "rev-list", "--count", `${headBefore}..HEAD`)], [true, "1"]);
    c.eq("(7) no card changed column and the worker's worktree is gone", [await cards(), fs.existsSync(lander.worktreePath)], [cardsBefore, false]);

    const capped = await fixture(c, undefined, { gate: false });
    c.status("(5) set a cap of two", await setCfg(c, capped.p, { maxConcurrentWorkers: 2 }), 200);
    const capAgent = await c.agent(capped.p.id, c.uniq("dev"));
    await c.worker(capped.mgr);
    await spawnTaskless(c, capped.mgr, capAgent.id);
    c.eq("(5) a worker with a card and a cardless one fill the cap", (await liveWorkers(c, capped.p)).length, 2);
    const third = await spawn(capped.mgr, { agentId: capAgent.id });
    c.check("(5) a third spawn is refused at the cap", /concurrency cap reached/.test(errorOf(third)), errorOf(third) || JSON.stringify(third.data).slice(0, 200));
  }),
];
