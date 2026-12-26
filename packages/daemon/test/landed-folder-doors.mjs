import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5b0ffa29: the other ways into a landed card's folder (cap queue, revive, recycle) and which spawn events
// count as a new run. Setup: _landed-folder-fixture.mjs.
// Run: 1) build the daemon, 2) node test/landed-folder-doors.mjs
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lf-c-");
requireHermeticEnv();
// The engine's transcript store: a sandbox of our own (worker-revive.mjs does the same).
const home = mkdtempManaged("lf-u-");
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.CLAUDE_CONFIG_DIR;
const { db, sh, write, check, row, finish, world, land, textOf, refused, reused } = await import("./_landed-folder-fixture.mjs");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");

const landed = async (opts) => { const w = await world(opts); const s = await w.worker("s"); await land(w, s); return { w, s }; };
const recycle = (w, s) => w.tool("worker_recycle", { workerSessionId: s.id, handoffSummary: "go on" });
let n = 0;
const spawnEvent = (w, s, origin) => db.appendEvent({ id: `o-${++n}-${s.id}`, ts: new Date().toISOString(), managerSessionId: w.mgr,
  workerSessionId: s.id, taskId: s.taskId, kind: "session_spawned", detail: { origin, role: "worker", projectId: w.P } });

await row("R17 cap queue replay", async () => {
  const { w, s } = await landed({ cap: 1 });
  const blocker = await w.start(w.card("blocker"));
  const queued = await w.start(s.taskId);
  check("R17: queued at the cap", /cap/i.test(textOf(queued)), queued);
  db.setProcessState(blocker.workerSessionId, "exited");
  await w.svc.maybeDrainCapQueue(w.mgr);
  check("R17: the autofire notice carries the refusal", w.nudges.some((t) => /cap-queue-autofire-failed/.test(t) && /already landed/i.test(t)), w.nudges);
});

await row("R18a recycle of a landed worker, the predecessor alive", async () => {
  const { w, s } = await landed();
  db.setProcessState(s.id, "live"); w.alive.add(s.id); w.stops.length = 0;
  await refused("R18a", w, s, [], () => recycle(w, s));
  check("R18a: the predecessor was not stopped", w.stops.length === 0 && w.alive.has(s.id) && db.getSession(s.id).processState === "live", w.stops);
});

await row("R18b recycle of an unmerged worker goes on", async () => {
  const w = await world(); const s = await w.worker("s");
  const r = await recycle(w, s);
  check("R18b: recycled", !!r.newWorkerSessionId, r);
});

// The folder could not be moved, so it is listed with its landing: the spawn path has that entry's own refusal, recycle
// has this one. R25b is a finalize that failed before its event: the entry is the only record of the landing.
for (const [name, forgetEvent] of [["R25 recycle of a listed landed folder", false], ["R25b the same with no merge_done", true]]) {
  await row(name, async () => {
    const w = await world(); const s = await w.worker("s");
    w.held = true; await land(w, s); w.held = false;
    check(`${name}: listed with its landing`, !!db.getWedgedWorktree(s.worktreePath)?.landed, db.getWedgedWorktree(s.worktreePath));
    if (forgetEvent) db.db.prepare("DELETE FROM orchestration_events WHERE kind = 'merge_done' AND worker_session_id = ?").run(s.id);
    db.setProcessState(s.id, "live"); w.alive.add(s.id); w.stops.length = 0;
    await refused(name, w, s, [], () => recycle(w, s));
    check(`${name}: the predecessor was not stopped`, w.stops.length === 0 && w.alive.has(s.id), w.stops);
    db.setProcessState(s.id, "exited"); w.alive.delete(s.id);
    const spawned = textOf(await w.start(s.taskId));
    check(`${name}: a spawn gets the listed folder's own refusal alone`, /LANDED run/.test(spawned) && !/this card already landed/.test(spawned), spawned);
  });
}

await row("R20 which spawn events start a new run", async () => {
  const { w, s } = await landed();
  // The origins accumulate: each refusal holds with every earlier one on record too.
  for (const origin of ["resume", "boot-resume", "recycle", "rest", "ui", "first-run", "internal", "something-new"]) {
    spawnEvent(w, s, origin);
    await refused(`R20 ${origin}`, w, s);
  }
  spawnEvent(w, s, "agent-tool");
  await reused("R20 agent-tool", w, s);
});

const talking = async (w, label, eng) => {
  const s = await w.worker(label);
  db.db.prepare("UPDATE sessions SET engine_session_id = ? WHERE id = ?").run(eng, s.id);
  const file = engineTranscriptPath(s.worktreePath, eng);
  write(path.dirname(file), path.basename(file), `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`);
  await land(w, s);
  return s;
};
const revive = (w, from, taskId) => w.tool("worker_revive", { workerSessionId: from.id, taskId });

await row("R22 revive onto another landed card", async () => {
  const w = await world();
  const a = await talking(w, "a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  const b = await talking(w, "b", "cccccccc-cccc-4ccc-8ccc-cccccccccccc");
  await refused("R22", w, b, [], () => revive(w, a, b.taskId));
});

await row("R23 revive onto a new card", async () => {
  const w = await world();
  const a = await talking(w, "a", "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
  const r = await revive(w, a, w.card("follow-up"));
  check("R23: revived into its own folder", !!r.workerSessionId && r.worktreePath !== a.worktreePath, r);
  const kickoff = String(w.spawns.at(-1)?.startupPrompt ?? "");
  check("R23: the old folder is not the worker's and may still be there", /not yours/i.test(kickoff) && /may still (exist|be there)/i.test(kickoff), kickoff.slice(0, 900));
  check("R23: never that it no longer exists", !/worktree[^.]*no longer exist/i.test(kickoff), kickoff.slice(0, 900));
  check("R23: the old path is not named", fs.existsSync(a.worktreePath) && !kickoff.includes(a.worktreePath));
});

// worker_resume lifts the merge's retirement, and its `merged` answer needs a merge_done: the listed landing must be
// enough on its own. A held branch is fixed by resuming that same worker.
const listedNoEvent = async (eng) => {
  const w = await world(); const s = await w.worker("s");
  db.db.prepare("UPDATE sessions SET engine_session_id = ? WHERE id = ?").run(eng, s.id);
  const file = engineTranscriptPath(s.worktreePath, eng);
  write(path.dirname(file), path.basename(file), `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`);
  w.held = true; await land(w, s); w.held = false;
  db.db.prepare("DELETE FROM orchestration_events WHERE kind = 'merge_done' AND worker_session_id = ?").run(s.id);
  return { w, s };
};
const resume = (w, s) => w.tool("worker_resume", { workerSessionId: s.id });

await row("R27 worker_resume of a listed landed folder with no merge_done", async () => {
  const { w, s } = await listedNoEvent("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
  const spawns = w.spawns.length;
  const r = await resume(w, s);
  check("R27: answers merged", r.resumed === false && r.reason === "merged", r);
  check("R27: a text that is true: recorded, kept, a follow-up card", /keeps its folder/.test(r.message ?? "") && /follow-up card and start that one/.test(r.message ?? ""), r);
  check("R27: does not name revive, which needs the event", !/revive/i.test(r.message ?? ""), r);
  check("R27: nothing was started", w.spawns.length === spawns, w.spawns.length);
});

await row("R28 worker_resume of a held branch with such an entry goes on", async () => {
  const { w, s } = await listedNoEvent("ffffffff-ffff-4fff-8fff-ffffffffffff");
  db.appendEvent({ id: `held-${s.id}`, ts: new Date().toISOString(), managerSessionId: w.mgr, workerSessionId: s.id, taskId: s.taskId,
    kind: "merge_branch_retained", detail: { branch: s.branch, repoKey: null, source: "solo", landedTip: sh(w.repo, "rev-parse", "main") } });
  const r = await resume(w, s);
  check("R28: resumed", r.resumed === true, r);
});

await row("R28b worker_resume when the hold cannot be confirmed", async () => {
  const { w, s } = await listedNoEvent("99999999-9999-4999-8999-999999999999");
  db.appendEvent({ id: `held-${s.id}`, ts: new Date().toISOString(), managerSessionId: w.mgr, workerSessionId: s.id, taskId: s.taskId,
    kind: "merge_branch_retained", detail: { branch: s.branch, repoKey: null, source: "solo", landedSha: sh(w.repo, "rev-parse", "main"), landedTip: sh(w.repo, "rev-parse", "main") } });
  w.svc.heldProbeGitFactory = () => ({ raw: async () => { throw new Error("git failed"); }, log: async () => { throw new Error("git failed"); } });
  const r = await resume(w, s);
  check("R28b: not resumed, could not tell, try again", r.resumed === false && /could not tell whether/i.test(r.message ?? "") && /try again/i.test(r.message ?? ""), r);
  check("R28b: names the way on if it keeps saying so", /keeps saying this, file a follow-up card and start that one/i.test(r.message ?? ""), r);
});

await row("R28c worker_resume when the tip read answers nothing", async () => {
  const { w, s } = await listedNoEvent("88888888-8888-4888-8888-888888888888");
  db.appendEvent({ id: `held-${s.id}`, ts: new Date().toISOString(), managerSessionId: w.mgr, workerSessionId: s.id, taskId: s.taskId,
    kind: "merge_branch_retained", detail: { branch: s.branch, repoKey: null, source: "solo", landedTip: sh(w.repo, "rev-parse", s.branch) } });
  w.svc.heldTipGitFactory = () => ({ raw: async () => "" });
  const spawns = w.spawns.length;
  const r = await resume(w, s);
  check("R28c: not resumed, could not tell", r.resumed === false && /could not tell whether/i.test(r.message ?? ""), r);
  check("R28c: nothing was started", w.spawns.length === spawns, w.spawns.length);
});

process.exit(finish());
