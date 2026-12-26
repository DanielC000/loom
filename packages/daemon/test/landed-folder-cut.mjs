import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5b0ffa29: a folder cut after the landing is a new run's, whatever stops that spawn afterwards; a hold git
// cannot confirm is no hold. Setup: _landed-folder-fixture.mjs.
// Run: 1) build the daemon, 2) node test/landed-folder-cut.mjs
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lf-e-");
requireHermeticEnv();
const { db, sh, write, commit, check, row, finish, world, reopen, confirm, land, textOf, snapshot, refused, reused, retain, startStopped } = await import("./_landed-folder-fixture.mjs");
const { canonicalGit } = await import("../dist/git/bounded.js");

const CUT = "card_worktree_cut";
const cuts = (s) => db.listCardRunEvents(s.taskId).filter((e) => e.kind === CUT);
/** Landed cleanly, folder gone, card reopened. */
const gone = async () => {
  const w = await world(); const s = await w.worker("s");
  const c = await confirm(w, s);
  check("setup: landed, folder gone", c.merged === true && !fs.existsSync(s.worktreePath), c);
  reopen(s);
  return { w, s };
};

await row("C1 a spawn stopped after its fresh cut", async () => {
  const { w, s } = await gone();
  const first = await startStopped(w, s);
  check("C1: the first spawn was refused and left its folder", !first.workerSessionId && fs.existsSync(s.worktreePath), first);
  await reused("C1", w, s);
});

await row("C2 the cut is on record, with branch and repository", async () => {
  const { w, s } = await gone();
  await w.start(s.taskId);
  const [e] = cuts(s); // newest first: the first spawn of the card filed one too
  check("C2: a second event, with branch and repoKey", cuts(s).length === 2 && e.detail?.branch === s.branch && e.detail?.repoKey === null, cuts(s));
  db.deleteAgent(`${w.P}-a`);
  check("C2: they survive the agent's deletion", cuts(s).length === 2, db.listCardRunEvents(s.taskId));
});

await row("C3 no record, no cut", async () => {
  const { w, s } = await gone();
  const append = db.appendEvent.bind(db);
  db.appendEvent = (e) => { if (e.kind === CUT) throw new Error("disk full (injected)"); return append(e); };
  let r;
  try { r = await w.start(s.taskId); } finally { db.appendEvent = append; }
  check("C3: refused with the failure", /disk full/.test(textOf(r)), r);
  check("C3: nothing was cut", !fs.existsSync(s.worktreePath));
});

// A hold whose release git cannot confirm: the branch is kept either way, but no door may read that as "held".
const unconfirmed = (w, s) => {
  retain(w, s, { landedSha: sh(w.repo, "rev-parse", "main"), landedTip: sh(w.repo, "rev-parse", "main") });
  w.svc.heldProbeGitFactory = () => ({ raw: async () => { throw new Error("git failed"); }, log: async () => { throw new Error("git failed"); } });
};
const cannotTell = async (label, w, s, call) => {
  const before = snapshot(w, s);
  const text = textOf(await call());
  check(`${label}: says it could not tell, try again`, /could not tell whether/i.test(text) && /try again/i.test(text), text);
  check(`${label}: names the way on if it keeps saying so`, /keeps saying this, file a follow-up card and start that one/i.test(text), text);
  check(`${label}: nothing changed`, before === snapshot(w, s), [before, snapshot(w, s)]);
};

await row("C4 an unconfirmed hold: spawn and recycle", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  write(s.worktreePath, "person.txt", "mine\n");
  unconfirmed(w, s);
  await cannotTell("C4 spawn", w, s, () => w.start(s.taskId));
  await cannotTell("C4 recycle", w, s, () => w.tool("worker_recycle", { workerSessionId: s.id, handoffSummary: "go on" }));
});

await row("C5 a hold that throws", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  w.svc.isBranchHeld = async () => { throw new Error("git failed"); };
  await cannotTell("C5", w, s, () => w.start(s.taskId));
});

await row("C6 no landed tip on record", async () => {
  const w = await world({ trailersOff: true }); const s = await w.worker("s"); await land(w, s);
  for (const t of ["mainline_landed_commits", "batch_landed_worker_tips"]) db.db.prepare(`DELETE FROM ${t} WHERE project_id = ?`).run(w.P);
  write(s.worktreePath, "late.txt", "l\n"); commit(s.worktreePath, "feat(test): late");
  const text = textOf(await w.start(s.taskId));
  check("C6: says it cannot tell which commits came after", /cannot tell which commits came after the landing/i.test(text), text);
});

/** A landed card with its folder, on a branch a retention holds: main has no later squash of it, the tip differs. */
const held = async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  const main = sh(w.repo, "rev-parse", "main");
  retain(w, s, { landedSha: main, landedTip: main });
  return { w, s };
};
/** The hold ends by the git fact: main now carries a later squash of the branch. */
const release = (w, s) => sh(w.repo, "commit", "--allow-empty", "-qm", `chore: later\n\nLoom-Worker-Branch: ${s.branch}`);

await row("C7 a stopped spawn into a held folder leaves no new run behind", async () => {
  const { w, s } = await held();
  const before = cuts(s).length;
  const first = await startStopped(w, s);
  check("C7: the spawn into the held folder was stopped", !first.workerSessionId, first);
  check("C7: a reused folder is not on record as cut", cuts(s).length === before, cuts(s));
  release(w, s);
  await refused("C7", w, s);
});

await row("C8 a held folder without .git is cut fresh", async () => {
  const { w, s } = await held();
  fs.rmSync(path.join(s.worktreePath, ".git"));
  const before = cuts(s).length;
  const first = await startStopped(w, s);
  check("C8: the spawn was stopped after its cut", !first.workerSessionId && fs.existsSync(path.join(s.worktreePath, ".git")), first);
  check("C8: the cut is on record", cuts(s).length === before + 1, cuts(s));
  release(w, s);
  await reused("C8", w, s);
});

await row("C9 no recorded tip and a trailer that cannot be read", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  sh(w.repo, "commit", "--allow-empty", "-qm", "chore: not in the ledger");
  retain(w, s, { landedSha: sh(w.repo, "rev-parse", "main") });
  w.svc.heldProbeGitFactory = (repo) => ({ raw: async (args) => {
    if (args[0] === "log" && args[1] === "-1") throw new Error("git failed");
    return sh(repo, ...args);
  } });
  await cannotTell("C9", w, s, () => w.start(s.taskId));
});

await row("C10 a branch tip git cannot read is no confirmed hold", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  // Releases itself by an equal tip, so only the failed read can keep it.
  retain(w, s, { landedSha: sh(w.repo, "rev-parse", "main"), landedTip: sh(w.repo, "rev-parse", s.branch) });
  w.svc.heldTipGitFactory = () => ({ raw: async () => { throw new Error("git failed"); } });
  await cannotTell("C10", w, s, () => w.start(s.taskId));
  w.svc.heldTipGitFactory = (repo, ms) => canonicalGit(repo, ms);
  await refused("C10 once the tip can be read", w, s);
});

await row("C11 a tip read that answers nothing is no confirmed hold", async () => {
  const w = await world(); const s = await w.worker("s"); await land(w, s);
  retain(w, s, { landedSha: sh(w.repo, "rev-parse", "main"), landedTip: sh(w.repo, "rev-parse", s.branch) });
  // A git that dies without a word counts as a success: the ref then reads as missing.
  w.svc.heldTipGitFactory = () => ({ raw: async () => "" });
  await cannotTell("C11 spawn", w, s, () => w.start(s.taskId));
  await cannotTell("C11 recycle", w, s, () => w.tool("worker_recycle", { workerSessionId: s.id, handoffSummary: "go on" }));
});

process.exit(finish());
