import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Cards f6e67afa and 5b0ffa29 together: the kept folder of a landed card that is still SPARSE, or whose restore of the
// full tree was cut off half way. The refusals of a landed folder stand in front of the restore; a held branch passes
// them and meets the restore. Setup:
// _landed-folder-fixture.mjs. Run: 1) build the daemon, 2) node test/landed-folder-sparse.mjs
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lf-s-");
requireHermeticEnv();
const { sh, write, commit, check, row, finish, world, reopen, confirm, land, textOf, refused, retain, reused, db } = await import("./_landed-folder-fixture.mjs");

const gitDirOf = (s) => path.resolve(s.worktreePath, sh(s.worktreePath, "rev-parse", "--git-dir"));
const marker = (s) => path.join(gitDirOf(s), "loom-review-sparse");
const OUT = "evidence/1.log";
const onDisk = (s) => fs.existsSync(path.join(s.worktreePath, OUT));
const text = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);

/** A landed card whose kept folder is as the sparse review cut leaves one. */
async function sparseLanded() {
  const w = await world();
  const s = await w.worker("s", { "s.txt": "1\n", [OUT]: "whole\n" });
  await land(w, s);
  sh(s.worktreePath, "sparse-checkout", "set", "--no-cone", "/*", "!/evidence/");
  fs.writeFileSync(marker(s), "cut\n");
  check("setup: the kept folder is sparse", !onDisk(s), onDisk(s));
  return { w, s };
}
/** A restore that was ended half way: the file is cut off, the note and the lock are there. */
function cutOff(s) {
  sh(s.worktreePath, "sparse-checkout", "disable");
  write(s.worktreePath, OUT, "wh");
  fs.writeFileSync(marker(s), `restoring\n${JSON.stringify([OUT])}`);
  fs.writeFileSync(path.join(gitDirOf(s), "index.lock"), "");
}
/** The manager's review a commit made after a landing needs (card 5a432ac6). `worker_merge` reports a failure as `error`. */
async function review(label, w, s) {
  const r = await w.tool("worker_merge", { workerSessionId: s.id });
  check(`${label}: the review was made`, !r.error, r);
}
const recycle = (w, s) => () => w.tool("worker_recycle", { workerSessionId: s.id, handoffSummary: "go on" });
/** What gated runs saw of the folder, one entry per run. */
function watchGate(w, s) {
  const seen = [];
  w.onGate = () => seen.push({ full: onDisk(s), marked: fs.existsSync(marker(s)) });
  return seen;
}

await row("S1 sparse: spawn and recycle refuse, twice, and leave it sparse", async () => {
  const { w, s } = await sparseLanded();
  const note = text(marker(s));
  for (const [door, call] of [["spawn", undefined], ["recycle", recycle(w, s)]]) {
    const first = await refused(`S1 ${door}`, w, s, [], call);
    check(`S1 ${door}: calls no left-out file deleted or changed`, !first.includes("evidence") && /no file that is new or changed/i.test(first) && !/delet/i.test(first), first);
    const second = await refused(`S1 ${door}, second call`, w, s, [], call);
    check(`S1 ${door}: the second call answers the same`, second === first, [first, second]);
  }
  check("S1: still sparse, with its marker", !onDisk(s) && text(marker(s)) === note, [onDisk(s), text(marker(s))]);
});

await row("S2 a restore cut off half way: spawn and recycle refuse, twice, and remove nothing", async () => {
  const { w, s } = await sparseLanded();
  cutOff(s);
  const state = () => [text(path.join(s.worktreePath, OUT)), text(marker(s)), fs.existsSync(path.join(gitDirOf(s), "index.lock"))];
  const before = JSON.stringify(state());
  for (const [door, call] of [["spawn", undefined], ["recycle", recycle(w, s)]]) {
    const first = await refused(`S2 ${door}`, w, s, [], call);
    const second = await refused(`S2 ${door}, second call`, w, s, [], call);
    check(`S2 ${door}: the second call answers the same`, second === first, [first, second]);
  }
  check("S2: the cut-off file, the note and the lock are as they were", JSON.stringify(state()) === before, state());
});

await row("S3 confirm with a later commit: main's check passes, the full tree is there before the gate", async () => {
  const { w, s } = await sparseLanded();
  write(s.worktreePath, "later.txt", "l\n"); commit(s.worktreePath, "feat(test): later");
  const seen = watchGate(w, s);
  const early = await confirm(w, s);
  check("S3: unreviewed, the later commit is refused and the folder stays sparse", early.merged === false && /reviews first/.test(textOf(early)) && !onDisk(s) && text(marker(s)) !== null && seen.length === 0, early);
  await review("S3", w, s);
  const c = await confirm(w, s);
  check("S3: landed", c.merged === true, c);
  check("S3: every gate run saw the full tree and no marker", seen.length > 0 && seen.every((g) => g.full && !g.marked), seen);
});

await row("S4 confirm after a revert on main: main's check speaks first, the folder stays sparse, twice", async () => {
  const { w, s } = await sparseLanded();
  write(s.worktreePath, "later.txt", "l\n"); commit(s.worktreePath, "feat(test): later");
  sh(w.repo, "revert", "--no-edit", "HEAD");
  const main = sh(w.repo, "rev-parse", "main");
  const tip = sh(s.worktreePath, "rev-parse", "HEAD");
  const note = text(marker(s));
  const seen = watchGate(w, s);
  const first = await confirm(w, s);
  reopen(s);
  const second = await confirm(w, s);
  check("S4: refused by the landed-work check", first.merged === false && /no longer holds landing/.test(textOf(first)), first);
  check("S4: the second call answers the same", textOf(second) === textOf(first) && second.merged === false, [first, second]);
  check("S4: nothing gated, merged or restored", seen.length === 0 && !onDisk(s) && text(marker(s)) === note && sh(w.repo, "rev-parse", "main") === main && sh(s.worktreePath, "rev-parse", "HEAD") === tip, [seen, onDisk(s)]);
});

await row("S5 confirm of a restore cut off half way: our restore refuses, nothing is gated or merged, twice", async () => {
  const { w, s } = await sparseLanded();
  write(s.worktreePath, "later.txt", "l\n"); commit(s.worktreePath, "feat(test): later");
  cutOff(s);
  fs.rmSync(path.join(gitDirOf(s), "index.lock"));
  const main = sh(w.repo, "rev-parse", "main");
  const tip = sh(s.worktreePath, "rev-parse", "HEAD");
  const seen = watchGate(w, s);
  // The review is asked for ahead of our restore, so the half restored folder is only met after it.
  await review("S5", w, s);
  const first = await confirm(w, s);
  const second = await confirm(w, s);
  check("S5: refused, the worktree cannot be reused", first.merged === false && first.worktreeReuseRefused === "worktree-full-tree-not-restored", first);
  check("S5: the second call answers the same", second.merged === false && second.worktreeReuseRefused === first.worktreeReuseRefused && textOf(second) === textOf(first), [first, second]);
  check("S5: nothing gated or merged, the cut-off file and the note stay", seen.length === 0 && sh(w.repo, "rev-parse", "main") === main && sh(s.worktreePath, "rev-parse", "HEAD") === tip
    && text(path.join(s.worktreePath, OUT)) === "wh" && text(marker(s)) !== null, [seen, text(path.join(s.worktreePath, OUT))]);
});

// A held branch is let into its landed folder, so there our restore is what answers.
for (const [name, half] of [["H1 held, sparse", false], ["H2 held, cut off half way", true]]) await row(name, async () => {
  const { w, s } = await sparseLanded();
  write(s.worktreePath, "later.txt", "l\n"); commit(s.worktreePath, "feat(test): later");
  if (half) { cutOff(s); fs.rmSync(path.join(gitDirOf(s), "index.lock")); }
  retain(w, s, { landedSha: sh(w.repo, "rev-parse", "main"), landedTip: sh(w.repo, "rev-parse", "main") });
  if (!half) {
    await reused("H1", w, s);
    check("H1: full tree, no marker", onDisk(s) && text(marker(s)) === null, [onDisk(s), text(marker(s))]);
    return;
  }
  const events = () => db.listCardRunEvents(s.taskId).map((e) => e.kind).join();
  const before = events();
  const first = await w.start(s.taskId);
  const second = await w.start(s.taskId);
  check("H2: our restore refuses, not the landed refusal", /full tree could not be put back/.test(textOf(first)), first);
  check("H2: the second call answers the same", textOf(first) === textOf(second), [first, second]);
  check("H2: no cut and no start recorded", events() === before, [before, events()]);
  check("H2: the cut-off file and the note stay", text(path.join(s.worktreePath, OUT)) === "wh" && text(marker(s)) !== null, text(marker(s)));
  db.db.prepare("DELETE FROM orchestration_events WHERE kind = 'merge_branch_retained' AND task_id = ?").run(s.taskId);
  const after = await w.start(s.taskId);
  check("H2: with the hold gone the landed refusal answers", /already landed/.test(textOf(after)), after);
});

await row("H3 a landed card's folder renamed aside: the spawn makes a full new one", async () => {
  const { w, s } = await sparseLanded();
  write(s.worktreePath, "later.txt", "l\n"); commit(s.worktreePath, "feat(test): later");
  cutOff(s);
  const first = await w.start(s.taskId);
  check("H3: refused first", /already landed/.test(textOf(first)), first);
  fs.renameSync(s.worktreePath, `${s.worktreePath}-aside`);
  const r = await w.start(s.taskId);
  check("H3: a full new folder with the later commit", r.worktreePath === s.worktreePath && text(path.join(s.worktreePath, OUT)) === "whole\n" && fs.existsSync(path.join(s.worktreePath, "later.txt")), r);
});

// A dirty folder of a landed card with no later commit is met by no restore: the confirm's own dirty refusal answers.
const TAIL = "; squash phase never reached, canonical repo untouched, worktree retained. ";
const COMMIT_STEP = "Commit or discard the worktree's uncommitted changes, then re-run worker_merge_confirm — this refusal is never cached, a re-call re-gates for real.";
const heads = (w, s) => [sh(w.repo, "rev-parse", "main"), sh(s.worktreePath, "rev-parse", "HEAD")];

await row("S6 confirm of a landed card half restored, no later commit: never 'commit', nothing written, twice", async () => {
  const { w, s } = await sparseLanded();
  cutOff(s);
  const lock = path.join(gitDirOf(s), "index.lock");
  const state = () => JSON.stringify([text(path.join(s.worktreePath, OUT)), text(marker(s)), fs.existsSync(lock), heads(w, s)]);
  const before = state();
  const first = await confirm(w, s);
  reopen(s);
  const second = await confirm(w, s);
  const said = String(first.detailText);
  check("S6: refused as a dirty folder", first.merged === false && !!first.gateWorktreeDirty, first);
  check("S6: says a file may be cut off and is not to be committed", /had begun to restore the full tree[^]*CUT OFF: do not commit it/.test(said), said);
  check("S6: names the two steps, and no commit", said.includes("git checkout HEAD -- <file>") && said.includes("rename this folder aside") && !said.includes("Commit or discard") && !/restore or commit/.test(said), said);
  check("S6: says the two cannot be told apart", said.includes("cannot tell a cut-off file from one somebody changed since"), said);
  check("S6: the second call answers the same", second.detailText === first.detailText, [first.detailText, second.detailText]);
  check("S6: nothing written", state() === before, [before, state()]);
  // The way out, with the lock still there: every step of it goes through.
  fs.renameSync(s.worktreePath, `${s.worktreePath}-aside`);
  reopen(s);
  const again = await w.start(s.taskId);
  check("S6: the spawn the way out names is accepted, on a full tree", again.worktreePath === s.worktreePath && !!again.workerSessionId && text(path.join(s.worktreePath, OUT)) === "whole\n", again);
  check("S6: the renamed folder keeps the cut-off file, main is untouched", text(path.join(`${s.worktreePath}-aside`, OUT)) === "wh" && sh(w.repo, "rev-parse", "main") === JSON.parse(before)[3][0], null);
});

await row("S7 the same, no lock: putting the file back ends it", async () => {
  const { w, s } = await sparseLanded();
  // The state a git that was ended leaves: the file is there, its index entry still says left out.
  write(s.worktreePath, OUT, "wh");
  fs.writeFileSync(marker(s), `restoring\n${JSON.stringify([OUT])}`);
  const first = await confirm(w, s);
  check("S7: the new text", /CUT OFF: do not commit it/.test(String(first.detailText)), first);
  sh(s.worktreePath, "checkout", "HEAD", "--", OUT);
  check("S7: the file is whole again", text(path.join(s.worktreePath, OUT)) === "whole\n", text(path.join(s.worktreePath, OUT)));
  reopen(s);
  const c = await confirm(w, s);
  check("S7: the confirm then finishes", c.merged === true, c);
});

await row("S8 a dirty landed folder that was not half restored: today's text", async () => {
  for (const [name, note] of [["fresh cut", "cut\n"], ["no marker", null]]) {
    const { w, s } = await sparseLanded();
    sh(s.worktreePath, "sparse-checkout", "disable");
    write(s.worktreePath, OUT, "wh");
    if (note === null) fs.rmSync(marker(s)); else fs.writeFileSync(marker(s), note);
    const r = await confirm(w, s);
    check(`S8 ${name}: today's text, whole`, r.merged === false && /^worktree has uncommitted changes \(or an unreadable state\) when the gate was about to spawn \(/.test(String(r.reason)) && r.detailText === `${r.reason}${TAIL}${COMMIT_STEP}`, r);
  }
});

await row("S9 the marker cannot be read: 'may', and still no commit", async () => {
  const { w, s } = await sparseLanded();
  sh(s.worktreePath, "sparse-checkout", "disable");
  write(s.worktreePath, OUT, "wh");
  fs.rmSync(marker(s));
  fs.mkdirSync(marker(s));
  const r = await confirm(w, s);
  const said = String(r.detailText);
  check("S9: may have begun, do not commit, no commit step", /may have begun to restore[^]*CUT OFF: do not commit it/.test(said) && !said.includes("Commit or discard"), r);
});

process.exit(finish());
