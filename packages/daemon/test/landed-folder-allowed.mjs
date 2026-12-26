import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5b0ffa29: what must still spawn into the card's own folder, or gets the refusal it had before.
// Setup: _landed-folder-fixture.mjs.
// Run: 1) build the daemon, 2) node test/landed-folder-allowed.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { useOwnLoomHome, registerForCleanup } from "./_tmp-fixture.mjs";

useOwnLoomHome("lf-b-");
requireHermeticEnv();
const { db, sh, tryGit, write, commit, check, row, finish, world, reopen, confirm, land, textOf, refused, reused } = await import("./_landed-folder-fixture.mjs");

await row("R13a never landed", async () => {
  const w = await world(); const s = await w.worker("s"); write(s.worktreePath, "wip.txt", "w\n");
  await reused("R13a", w, s);
});

await row("R13b rejected merge", async () => {
  const w = await world(); const s = await w.worker("s"); w.gatePasses = false;
  const c = await confirm(w, s);
  check("R13b: rejected", c.merged === false, c);
  reopen(s);
  await reused("R13b", w, s);
});

await row("R13c re-tasked after a clean landing", async () => {
  const w = await world(); const s = await w.worker("s"); const c = await confirm(w, s);
  check("R13c: landed, folder gone", c.merged === true && !fs.existsSync(s.worktreePath), c);
  reopen(s);
  const second = await w.worker("s2", { "second.txt": "2\n" }, s.taskId);
  await reused("R13c", w, second);
});

await row("R13d nothing committed, nothing landed", async () => { const w = await world(); const s = await w.worker("s", {}); await reused("R13d", w, s); });

await row("R13e a merge_done written from the board alone is no landing", async () => {
  const w = await world(); const s = await w.worker("s");
  db.appendEvent({ id: `ev-${s.id}`, ts: new Date().toISOString(), managerSessionId: w.mgr, workerSessionId: s.id, taskId: s.taskId,
    kind: "merge_done", detail: { branch: s.branch, reconciled: true, repoKey: null } });
  await reused("R13e", w, s);
});

await row("R14 held branch", async () => {
  const w = await world(); const s = await w.worker("s");
  w.onGate = () => { write(s.worktreePath, "during.txt", "d\n"); commit(s.worktreePath, "feat(test): during the gate"); };
  await confirm(w, s); w.onGate = null;
  check("R14: held, no merge_done", !db.listEventsForWorker(s.id).some((e) => e.kind === "merge_done"));
  reopen(s);
  await reused("R14", w, s);
});

// A card that landed once, was taken up again and is now held: the earlier merge_done alone must not refuse it.
await row("R14b held after an earlier landing", async () => {
  const w = await world(); const s = await w.worker("s");
  await land(w, s);
  db.appendEvent({ id: `held-${s.id}`, ts: new Date().toISOString(), managerSessionId: w.mgr, workerSessionId: s.id, taskId: s.taskId,
    kind: "merge_branch_retained", detail: { branch: s.branch, repoKey: null, source: "solo", landedTip: sh(w.repo, "rev-parse", "main") } });
  await reused("R14b", w, s);
});

await row("R15 folder gone: as before", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  sh(w.repo, "worktree", "remove", "--force", s.worktreePath);
  const r = await w.start(s.taskId);
  check("R15: spawned", !!r.workerSessionId, r);
});

await row("R16 the way on", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  write(s.worktreePath, "person.txt", "mine\n");
  const state = () => JSON.stringify([sh(s.worktreePath, "status", "--porcelain"), sh(s.worktreePath, "rev-parse", "HEAD")]);
  const before = state();
  const r = await w.start(w.card("follow-up"));
  check("R16: own folder and branch", !!r.workerSessionId && r.worktreePath !== s.worktreePath && r.branch !== s.branch, r);
  check("R16: the old folder is as it was", state() === before);
});

await row("R19 the same card in another repository", async () => {
  const w = await world();
  const two = fs.mkdtempSync(path.join(os.tmpdir(), "lf-r2-")); registerForCleanup(two);
  sh(two, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "lf@loom"], ["user.name", "lf"]]) sh(two, "config", k, v);
  write(two, "README.md", "two\n"); commit(two, "chore: init");
  db.db.prepare("UPDATE projects SET repos = ? WHERE id = ?").run(JSON.stringify([{ key: "two", path: two }]), w.P);
  const s = await w.worker("s"); await land(w, s);
  db.updateTask(s.taskId, { repoKey: "two" });
  const there = await w.start(s.taskId);
  check("R19: the other repository's spawn goes on", !!there.workerSessionId && there.worktreePath !== s.worktreePath, there);
  db.setProcessState(there.workerSessionId, "exited");
  db.updateTask(s.taskId, { repoKey: null });
  await refused("R19: back in the landed repository", w, s);
});

await row("R21 a new run that failed to start keeps counting", async () => {
  const w = await world(); const s = await w.worker("s"); const c = await confirm(w, s);
  check("R21: landed, folder gone", c.merged === true && !fs.existsSync(s.worktreePath), c);
  reopen(s);
  w.spawnThrows = true; const failed = await w.start(s.taskId); w.spawnThrows = false;
  check("R21: the start failed", /spawn failed/.test(textOf(failed)), failed);
  check("R21: it left its fresh folder", fs.existsSync(s.worktreePath));
  await reused("R21", w, s);
});

await row("R24 a tasked review keeps its own refusal", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  const text = textOf(await w.tool("worker_spawn", { agentId: `${w.P}-a`, taskId: s.taskId, reviewOfTaskId: s.taskId, kickoffPrompt: "review" }));
  check("R24: refused", text !== "" && tryGit(s.worktreePath, "rev-parse", "HEAD") !== "-", text);
  check("R24: by the review's rule, not as already landed", /review/i.test(text) && !/already landed/i.test(text), text);
});

process.exit(finish());
