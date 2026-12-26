import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5b0ffa29: the order the run record is read in, the repository each door asks about, and what the refusal
// names. Setup: _landed-folder-fixture.mjs.
// Run: 1) build the daemon, 2) node test/landed-folder-text.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { useOwnLoomHome, registerForCleanup } from "./_tmp-fixture.mjs";

useOwnLoomHome("lf-f-");
requireHermeticEnv();
const { db, sh, write, commit, check, row, finish, world, land, textOf, refused, reused } = await import("./_landed-folder-fixture.mjs");

const landed = async () => { const w = await world(); const s = await w.worker("s"); await land(w, s); return { w, s }; };
const said = async (w, s) => textOf(await w.start(s.taskId));
const recycle = (w, s) => w.tool("worker_recycle", { workerSessionId: s.id, handoffSummary: "go on" });

await row("T1 the newest event is the one written last, not the one with the later time", async () => {
  const { w, s } = await landed();
  const done = db.listCardRunEvents(s.taskId).find((e) => e.kind === "merge_done");
  db.appendEvent({ id: `late-${s.id}`, ts: new Date(Date.parse(done.ts) - 5).toISOString(), managerSessionId: w.mgr, workerSessionId: s.id, taskId: s.taskId,
    kind: "session_spawned", detail: { origin: "agent-tool", role: "worker", projectId: w.P, repoKey: null } });
  await reused("T1", w, s);
});

/** A worker that landed in a second repository, folder kept. */
const inTwo = async () => {
  const w = await world();
  const two = fs.mkdtempSync(path.join(os.tmpdir(), "lf-r2-")); registerForCleanup(two);
  sh(two, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "lf@loom"], ["user.name", "lf"], ["core.autocrlf", "false"]]) sh(two, "config", k, v);
  write(two, "README.md", "two\n"); commit(two, "chore: init");
  db.db.prepare("UPDATE projects SET repos = ? WHERE id = ?").run(JSON.stringify([{ key: "two", path: two }]), w.P);
  const taskId = w.card("s");
  db.updateTask(taskId, { repoKey: "two" });
  const s = await w.worker("s", { "s.txt": "1\n" }, taskId);
  await land({ ...w, repo: two }, s);
  return { w, s, two };
};

await row("T2 recycle of a worker that landed in a second repository", async () => {
  const { w, s } = await inTwo();
  const text = textOf(await recycle(w, s));
  check("T2: refused as already landed", /this card already landed/.test(text), text);
});

await row("T3 recycle when that repository is no longer registered", async () => {
  const { w, s } = await inTwo();
  db.db.prepare("UPDATE projects SET repos = '[]' WHERE id = ?").run(w.P);
  const text = textOf(await recycle(w, s));
  check("T3: refused as already landed", /this card already landed/.test(text), text);
});

await row("T4 a folder that cannot be looked at", async () => {
  const { w, s } = await landed();
  fs.renameSync(s.worktreePath, `${s.worktreePath}-away`);
  // A link whose target is away is neither there nor gone.
  fs.symlinkSync(`${s.worktreePath}-nowhere`, s.worktreePath, "junction");
  const text = await said(w, s);
  fs.unlinkSync(s.worktreePath);
  fs.renameSync(`${s.worktreePath}-away`, s.worktreePath);
  check("T4: refused, and says it could not look", /this card already landed/.test(text) && /could not look into it/i.test(text), text);
});

await row("T5 a merge of main after the late commit is not counted", async () => {
  const { w, s } = await landed();
  write(s.worktreePath, "late.txt", "l\n"); commit(s.worktreePath, "feat(test): late");
  write(w.repo, "other.txt", "o\n"); commit(w.repo, "chore: other");
  sh(s.worktreePath, "merge", "-q", "--no-edit", "main");
  const text = await said(w, s);
  check("T5: one commit", /\b1 commit on /.test(text), text);
});

const nestedRepo = (dir, name) => { const d = path.join(dir, "scratch", name); write(d, "theirs.txt", "t\n"); sh(d, "init", "-q"); };

await row("T6 eleven repositories of their own", async () => {
  const { w, s } = await landed();
  for (let i = 0; i < 11; i++) nestedRepo(s.worktreePath, `n${String(i).padStart(2, "0")}`);
  const text = await said(w, s);
  const part = /Repositories of their own in it: ([^.]*)\./.exec(text)?.[1] ?? "";
  check("T6: ten names and the number of the rest", part.split(", ").length === 10 && /and 1 more/.test(part), text);
});

await row("T7 a repository whose folder name needs quoting", async () => {
  const { w, s } = await landed();
  nestedRepo(s.worktreePath, "a`b");
  const text = await said(w, s);
  check("T7: the name is shown quoted", /Repositories of their own in it: "scratch\/a/.test(text), text);
});

await row("T8 a commit on a detached HEAD", async () => {
  const { w, s } = await landed();
  sh(s.worktreePath, "checkout", "-q", "--detach");
  write(s.worktreePath, "d.txt", "d\n"); commit(s.worktreePath, "on no branch");
  const text = await said(w, s);
  check("T8: says HEAD is off the branch and nothing holds it", /HEAD is off the branch/.test(text), text);
});

await row("T9 a look that ran out of time", async () => {
  const { w, s } = await landed();
  write(s.worktreePath, "scratch/ignored.txt", "i\n");
  const real = Date.now;
  let skew = 0;
  Date.now = () => real() + (skew += 3_600_000); // every reading is an hour on, so the walk's deadline has passed
  let text;
  try { text = await said(w, s); } finally { Date.now = real; }
  check("T9: says it did not finish looking", /did not finish looking/.test(text), text);
});

await row("T10 the open operation cannot be read", async () => {
  const { w, s } = await landed();
  w.svc.openOperationIn = async () => { throw new Error("git failed"); };
  await refused("T10", w, s);
  const text = await said(w, s);
  check("T10: says so", /could not look for an open git operation/i.test(text), text);
});

process.exit(finish());
