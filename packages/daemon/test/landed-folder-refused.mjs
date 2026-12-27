import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5b0ffa29: a card that landed and whose folder is still there takes no new worker in that folder.
// One row per state of the folder. Setup: _landed-folder-fixture.mjs.
// Run: 1) build the daemon, 2) node test/landed-folder-refused.mjs
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lf-a-");
requireHermeticEnv();
const { db, sh, tryGit, write, commit, check, row, finish, world, reopen, confirm, land, textOf, refused } = await import("./_landed-folder-fixture.mjs");

const landed = async (opts) => { const w = await world(opts); const s = await w.worker("s"); await land(w, s); return { w, s }; };

await row("R1 untracked", async () => { const { w, s } = await landed(); write(s.worktreePath, "person.txt", "mine\n"); await refused("R1", w, s, ["person.txt"]); });

await row("R2 staged", async () => {
  const { w, s } = await landed(); write(s.worktreePath, "staged.txt", "x\n"); sh(s.worktreePath, "add", "staged.txt");
  await refused("R2", w, s, ["staged.txt"]);
});

await row("R3 nested repository, kept at the real landing", async () => {
  const w = await world(); const s = await w.worker("s");
  w.onGate = () => { const d = path.join(s.worktreePath, "scratch", "n"); write(d, "theirs.txt", "t\n"); sh(d, "init", "-q"); };
  const c = await confirm(w, s); w.onGate = null;
  check("R3: landed and kept", c.merged === true && fs.existsSync(s.worktreePath), c);
  reopen(s);
  await refused("R3", w, s, ["scratch"]);
});

await row("R4 open cherry-pick", async () => {
  const { w, s } = await landed();
  sh(w.repo, "checkout", "-q", "-b", "other", "main"); write(w.repo, "s.txt", "other\n");
  const pick = commit(w.repo, "chore: other"); sh(w.repo, "checkout", "-q", "main");
  write(s.worktreePath, "s.txt", "local\n"); commit(s.worktreePath, "chore: local");
  tryGit(s.worktreePath, "cherry-pick", pick);
  check("R4: the cherry-pick is open", tryGit(s.worktreePath, "rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD") === pick);
  const text = await refused("R4", w, s, ["s.txt"]);
  check("R4: names the open operation", /cherry-pick/i.test(text), text);
});

await row("R5 nothing new in it", async () => {
  const { w, s } = await landed();
  const text = await refused("R5", w, s);
  check("R5: says it found nothing new", /no file that is new or changed/i.test(text), text);
});

await row("R6 a commit after the landing", async () => {
  const { w, s } = await landed(); write(s.worktreePath, "late.txt", "l\n"); commit(s.worktreePath, "feat(test): late");
  const text = await refused("R6", w, s);
  check("R6: counts the commit", /1 commit/i.test(text), text);
});

await row("R7 landed twice", async () => {
  const { w, s } = await landed(); write(s.worktreePath, "two.txt", "2\n"); commit(s.worktreePath, "feat(test): two");
  // Card 5a432ac6: a commit after a landing lands only after a review.
  const mainBefore = sh(w.repo, "rev-parse", "main");
  const unreviewed = await confirm(w, s);
  check("R7: the second landing is refused without a review", unreviewed.merged === false && /has 1 commit after its landing that no review covers/.test(textOf(unreviewed)), unreviewed);
  check("R7: that refusal left main unmoved", sh(w.repo, "rev-parse", "main") === mainBefore);
  const reviewed = await w.tool("worker_merge", { workerSessionId: s.id });
  check("R7: the review was made", !reviewed.error, reviewed);
  await land(w, s);
  await refused("R7", w, s);
});

await row("R8 reverted on main", async () => { const { w, s } = await landed(); sh(w.repo, "revert", "--no-edit", "HEAD"); await refused("R8", w, s); });

await row("R9 no trailer and no ledger row", async () => {
  const { w, s } = await landed({ trailersOff: true });
  for (const t of ["mainline_landed_commits", "batch_landed_worker_tips"]) db.db.prepare(`DELETE FROM ${t} WHERE project_id = ?`).run(w.P);
  write(s.worktreePath, "person.txt", "mine\n");
  await refused("R9", w, s, ["person.txt"]);
});

await row("R11 batch landing", async () => {
  const w = await world(); const s = await w.worker("s"); const p = await w.worker("partner");
  const tip = sh(s.worktreePath, "rev-parse", "HEAD");
  const r = await w.tool("merge_batch", { workerSessionIds: [s.id, p.id] });
  check("R11: both landed", r.landed?.length === 2, r);
  if (!fs.existsSync(s.worktreePath)) {
    tryGit(w.repo, "worktree", "prune");
    if (sh(w.repo, "branch", "--list", s.branch)) sh(w.repo, "worktree", "add", "-q", s.worktreePath, s.branch);
    else sh(w.repo, "worktree", "add", "-q", "-b", s.branch, s.worktreePath, tip);
  }
  reopen(s); write(s.worktreePath, "person.txt", "mine\n");
  await refused("R11", w, s, ["person.txt"]);
});

await row("R12 the look fails", async () => {
  const { w, s } = await landed();
  const index = sh(s.worktreePath, "rev-parse", "--git-path", "index");
  fs.writeFileSync(path.resolve(s.worktreePath, index), "not an index");
  const text = textOf(await w.start(s.taskId));
  check("R12: still refused", /already landed/i.test(text), text);
  check("R12: says it could not look", /could not look/i.test(text), text);
  check("R12: never says nothing is new", !/no file that is new|nothing (in it )?(differs|is new)/i.test(text), text);
});

process.exit(finish());
