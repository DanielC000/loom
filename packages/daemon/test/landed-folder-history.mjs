import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5b0ffa29: a run whose start was never recorded must still count, and a worker without a card must still be
// refused after its landing. Setup: _landed-folder-fixture.mjs.
// Run: 1) build the daemon, 2) node test/landed-folder-history.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { useOwnLoomHome, registerForCleanup } from "./_tmp-fixture.mjs";

useOwnLoomHome("lf-d-");
requireHermeticEnv();
const { db, sh, write, commit, check, row, finish, world, reopen, confirm, land, textOf, snapshot, refused, reused, retain } = await import("./_landed-folder-fixture.mjs");

const recycle = (w, id) => w.tool("worker_recycle", { workerSessionId: id, handoffSummary: "go on" });
const forget = (id, kind) => db.db.prepare("DELETE FROM orchestration_events WHERE kind = ? AND worker_session_id = ?").run(kind, id).changes;

// ---- a run with no record of its start (before the event existed, or its write failed) ----
const forgetCuts = (taskId) => db.db.prepare("DELETE FROM orchestration_events WHERE kind = 'card_worktree_cut' AND task_id = ?").run(taskId);
/** Landed cleanly, reopened, spawned again;that run has unlanded work and no `session_spawned`. */
const unrecorded = async () => {
  const w = await world(); const a = await w.worker("a");
  const c = await confirm(w, a);
  check("setup: landed, folder gone", c.merged === true && !fs.existsSync(a.worktreePath), c);
  reopen(a);
  const b = await w.worker("b", { "b.txt": "b\n" }, a.taskId);
  write(b.worktreePath, "wip.txt", "unlanded\n");
  check("setup: the second run's start event is dropped", forget(b.id, "session_spawned") === 1);
  forgetCuts(a.taskId); // a run from before these records has no cut event either
  return { w, a, b };
};

await row("R29 recycle of an unrecorded run goes on", async () => {
  const { w, b } = await unrecorded();
  const r = await recycle(w, b.id);
  check("R29: recycled", !!r.newWorkerSessionId, r);
});
await row("R30 spawn over an unrecorded run goes on", async () => { const { w, b } = await unrecorded(); await reused("R30", w, b); });
await row("R30b the same, after a boot resume filed its event", async () => {
  const { w, b } = await unrecorded();
  db.appendEvent({ id: `boot-${b.id}`, ts: new Date().toISOString(), managerSessionId: "", workerSessionId: b.id, taskId: b.taskId,
    kind: "session_spawned", detail: { origin: "boot-resume", role: "worker", projectId: w.P } });
  await reused("R30b", w, b);
});

// A person's resume in the UI files origin `rest`, for a run that was already there.
const restResume = (w, s) => db.appendEvent({ id: `rest-${s.id}`, ts: new Date().toISOString(), managerSessionId: "", workerSessionId: s.id, taskId: s.taskId,
  kind: "session_spawned", detail: { origin: "rest", role: "worker", projectId: w.P } });

await row("R30c after a person's resume over REST, recycle and then spawn go on", async () => {
  const { w, b } = await unrecorded();
  restResume(w, b);
  const r = await recycle(w, b.id);
  check("R30c: recycled", !!r.newWorkerSessionId, r);
  db.setProcessState(r.newWorkerSessionId, "exited");
  await reused("R30c spawn", w, b);
});

await row("R32b a landed worker resumed over REST stays refused: its row is older than the landing", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  forget(s.id, "session_spawned");
  restResume(w, s);
  await refused("R32b", w, s);
});

/** A card landed in the primary repository, then given one more run in a second one, with no start event. */
const movedToTwo = async () => {
  const w = await world();
  const two = fs.mkdtempSync(path.join(os.tmpdir(), "lf-r2-")); registerForCleanup(two);
  sh(two, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "lf@loom"], ["user.name", "lf"]]) sh(two, "config", k, v);
  write(two, "README.md", "two\n"); commit(two, "chore: init");
  db.db.prepare("UPDATE projects SET repos = ? WHERE id = ?").run(JSON.stringify([{ key: "two", path: two }]), w.P);
  const s = await w.worker("s"); await land(w, s);
  db.updateTask(s.taskId, { repoKey: "two" });
  const there = await w.start(s.taskId);
  db.setProcessState(there.workerSessionId, "exited");
  forget(there.workerSessionId, "session_spawned");
  db.updateTask(s.taskId, { repoKey: null });
  return { w, s };
};

await row("R31 an unrecorded run in another repository does not open this one", async () => {
  const { w, s } = await movedToTwo();
  forgetCuts(s.taskId);
  await refused("R31", w, s);
});

await row("R31b a cut in another repository does not open this one", async () => {
  const { w, s } = await movedToTwo();
  await refused("R31b", w, s);
});

/** A second row on the card, as `patch` says: not the worker that filed the landing. */
const otherRow = (s, id, patch) => db.insertSession({ ...db.getSession(s.id), id, engineSessionId: null, ...patch });
const landedAt = (s) => db.listCardRunEvents(s.taskId).find((e) => e.kind === "merge_done").ts;

await row("R32 a row older than the landing does not count", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  const at = db.getSession(s.id).createdAt;
  otherRow(s, `older-${s.id}`, { createdAt: at, lastActivity: at });
  forget(s.id, "session_spawned");
  await refused("R32", w, s);
});

await row("R32c a row of the landing's own millisecond does not count", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  const at = landedAt(s);
  otherRow(s, `same-${s.id}`, { createdAt: at, lastActivity: at });
  await refused("R32c", w, s);
});

await row("R39 the landed worker's own row, younger than its landing (the clock stepped back)", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  const at = new Date(Date.parse(landedAt(s)) + 60_000).toISOString();
  db.db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run(at, s.id);
  forget(s.id, "session_spawned");
  check("R39: setup: the row is younger than the landing", db.getSession(s.id).createdAt > landedAt(s));
  await refused("R39", w, s);
});

await row("R33 a recycled successor's row does not count", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  const at = new Date(Date.now() + 1000).toISOString();
  db.insertSession({ ...db.getSession(s.id), id: `succ-${s.id}`, recycledFrom: s.id, createdAt: at, lastActivity: at, engineSessionId: null });
  await refused("R33", w, s);
});

await row("R33b a successor of a failed recycle: no recycledFrom, its recycle event kept", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  const at = new Date(Date.now() + 1000).toISOString();
  otherRow(s, `failed-${s.id}`, { createdAt: at, lastActivity: at, recycledFrom: null });
  db.appendEvent({ id: `recycle-${s.id}`, ts: at, managerSessionId: w.mgr, workerSessionId: `failed-${s.id}`, taskId: s.taskId,
    kind: "session_spawned", detail: { origin: "recycle", role: "worker", projectId: w.P } });
  await refused("R33b", w, s);
});

await row("R34 a deleted row leaves the refusal standing", async () => {
  const { w, b } = await unrecorded();
  db.deleteSession(b.id);
  const text = textOf(await w.start(b.taskId));
  check("R34: refused", /this card already landed/.test(text), text);
});

// ---- a worker WITHOUT a card ----
/** A taskless worker that committed, then landed with its folder kept (a nested repository), a person's file in it. */
const taskless = async ({ moveFails = false } = {}) => {
  const w = await world();
  const r = await w.tool("worker_spawn", { agentId: `${w.P}-a`, kickoffPrompt: "go" });
  registerForCleanup(r.worktreePath);
  write(r.worktreePath, "t.txt", "1\n"); commit(r.worktreePath, "feat(test): taskless");
  db.setProcessState(r.workerSessionId, "exited");
  const s = { id: r.workerSessionId, worktreePath: r.worktreePath, branch: r.branch };
  if (moveFails) w.held = true;
  else w.onGate = () => { const d = path.join(s.worktreePath, "scratch", "n"); write(d, "theirs.txt", "t\n"); sh(d, "init", "-q"); };
  const c = await confirm(w, s); w.onGate = null; w.held = false;
  check("setup: landed, folder kept", c.merged === true && fs.existsSync(s.worktreePath) && db.getSession(s.id).taskId === null, c);
  write(s.worktreePath, "person.txt", "mine\n");
  return { w, s };
};
/** worker_recycle of `id` is refused, says so truthfully, and touches nothing. */
const refusedTaskless = async (label, w, s, id = s.id) => {
  db.setProcessState(id, "live"); w.alive.add(id); w.stops.length = 0;
  const before = snapshot(w, s);
  const text = textOf(await recycle(w, id));
  check(`${label}: refused as already landed`, /this worker's work already landed/.test(text), text);
  check(`${label}: the way on is a new worker, not a card`, /Start a new worker with worker_spawn/.test(text) && !/follow-up card|this card/.test(text), text);
  check(`${label}: names the person's file`, text.includes("person.txt"), text);
  check(`${label}: folder, branch, main and rows unchanged`, before === snapshot(w, s), [before, snapshot(w, s)]);
  check(`${label}: the predecessor was not stopped`, w.stops.length === 0 && w.alive.has(id), w.stops);
  db.setProcessState(id, "exited"); w.alive.delete(id);
};

await row("R35 recycle of a landed worker without a card, and the way on", async () => {
  const { w, s } = await taskless();
  await refusedTaskless("R35", w, s);
  const next = await w.tool("worker_spawn", { agentId: `${w.P}-a`, kickoffPrompt: "go on" });
  check("R35: a new worker starts in a folder of its own", !!next.workerSessionId && next.worktreePath !== s.worktreePath, next);
  registerForCleanup(next.worktreePath);
});

await row("R36 recycle of a successor of a landed worker without a card", async () => {
  const { w, s } = await taskless();
  const at = new Date(Date.now() + 1000).toISOString();
  db.insertSession({ ...db.getSession(s.id), id: `succ-${s.id}`, recycledFrom: s.id, createdAt: at, lastActivity: at, engineSessionId: null });
  await refusedTaskless("R36", w, s, `succ-${s.id}`);
});

await row("R37 listed with its landing, no merge_done, no card", async () => {
  const { w, s } = await taskless({ moveFails: true });
  check("R37: listed", !!db.getWedgedWorktree(s.worktreePath)?.landed);
  forget(s.id, "merge_done");
  await refusedTaskless("R37", w, s);
});

await row("R38 recycle of an unlanded worker without a card goes on", async () => {
  const w = await world();
  const r = await w.tool("worker_spawn", { agentId: `${w.P}-a`, kickoffPrompt: "go" });
  registerForCleanup(r.worktreePath);
  const next = await recycle(w, r.workerSessionId);
  check("R38: recycled", !!next.newWorkerSessionId, next);
});

await row("R38b a reconciled merge_done is no landing for a worker without a card", async () => {
  const w = await world();
  const r = await w.tool("worker_spawn", { agentId: `${w.P}-a`, kickoffPrompt: "go" });
  registerForCleanup(r.worktreePath);
  db.appendEvent({ id: `rec-${r.workerSessionId}`, ts: new Date().toISOString(), managerSessionId: w.mgr, workerSessionId: r.workerSessionId, taskId: null,
    kind: "merge_done", detail: { branch: r.branch, repoKey: null, reconciled: true } });
  const next = await recycle(w, r.workerSessionId);
  check("R38b: recycled", !!next.newWorkerSessionId, next);
});

await row("R43 recycle of a landed worker without a card whose branch is held goes on", async () => {
  const { w, s } = await taskless();
  retain(w, s, { landedTip: sh(w.repo, "rev-parse", "main") });
  const next = await recycle(w, s.id);
  check("R43: recycled", !!next.newWorkerSessionId, next);
});

await row("R44 a hold that cannot be confirmed, without a card", async () => {
  const { w, s } = await taskless();
  retain(w, s, { landedSha: sh(w.repo, "rev-parse", "main"), landedTip: sh(w.repo, "rev-parse", "main") });
  w.svc.heldProbeGitFactory = () => ({ raw: async () => { throw new Error("git failed"); } });
  const before = snapshot(w, s);
  const text = textOf(await recycle(w, s.id));
  check("R44: could not tell, try again", /could not tell whether/i.test(text) && /try again/i.test(text), text);
  check("R44: the way on is a new worker, not a card", /keeps saying this, start a new worker with worker_spawn/i.test(text) && !/follow-up card/.test(text), text);
  check("R44: nothing changed", before === snapshot(w, s), [before, snapshot(w, s)]);
});

process.exit(finish());
