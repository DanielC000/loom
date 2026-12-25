// Card 4c31cc0a — while a re-cut's note stands in a worktree, the service neither assembles its branch into a
// merge_batch nor lets a recycled worker go on unwarned. Real git, Db and SessionService on
// temp repos; the recycle runs on a fake pty. No claude, no daemon.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-rcl-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_in-progress-fixture.mjs");
const { check, git, commit, register, service, confirm, db, now } = f;
const { bash } = await import("./_follow-bash.mjs");
const { writeRecutMarker, readRecutMarker, INTERRUPTED_FOR_WORKER, NOTED_REFUSAL, RECUT_MARKER_NAME } = await import("../dist/git/recut-marker.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

/**
 * Workers on one repo, each with a commit of its own, so their trees are clean. Main then moves. A note naming the old
 * tip and main stands over such a commit: the state of a half re-cut that was committed.
 */
async function arrange(files, projectId) {
  const workers = await f.cleanRepo(files, projectId);
  const { repo } = workers[0];
  const base = git(repo, "rev-parse HEAD");
  commit(repo, "main.txt", "main\n", "main");
  const note = (s) => writeRecutMarker({ worktree: s.wt, branch: s.branch, from: base, to: git(repo, "rev-parse HEAD"), copy: null, at: now });
  return { repo, workers, note };
}
const noted = async (s) => (await readRecutMarker(s.wt, s.branch))?.kind === "ours";

// ── worker_merge_confirm ────────────────────────────────────────────────────────────────────────────
/** Land `s`'s branch on main as Loom's squash does, leaving its worktree and card as they are. */
function landByHand(repo, s) {
  git(repo, `merge --squash -q ${s.branch}`);
  const trailers = `Loom-Worker-Branch: ${s.branch}\nLoom-Landed-Tip: ${git(s.wt, "rev-parse HEAD")}`;
  execFileSync("git", ["commit", "-qm", "test(git): ipo", "-m", trailers], { cwd: repo, env: f.env, stdio: "pipe" });
}
const toTerminal = (s) => db.updateTask(s.task, { columnKey: "done" });

/** One noted worker in the shape `how` names, then confirmed. */
async function confirmNoted({ orchestration = {}, landed = false, terminal = false, force, plant } = {}) {
  const { repo, workers: [s], note } = await arrange(["one.txt"]);
  if (landed) landByHand(repo, s);
  if (plant) plant(s); else await note(s);
  const ids = register(s, orchestration);
  if (terminal) toTerminal(s);
  const sessions = service({ gateOpRetainMs: 0 });
  const before = git(repo, "rev-parse HEAD");
  const r = await confirm(sessions, ids, force);
  return { repo, s, ids, sessions, r, said: r.detailText ?? "", held: () => r.merged === false && git(repo, "rev-parse HEAD") === before && fs.existsSync(path.join(s.wt, ".git")) };
}
const gateOff = { gateCommand: "node -e 0", mergeGate: "off" };
const routes = {
  "no gateCommand": {},
  "gate switched off": { orchestration: gateOff },
  "already landed": { orchestration: { gateCommand: "node -e 0" }, landed: true },
  "already landed, no gateCommand": { landed: true },
  "card in its terminal lane": { landed: true, terminal: true },
  "terminal lane, forceRemoveWorktree": { landed: true, terminal: true, force: true },
};
/** The way out's commands as the refusal gives them, without the one of the paragraph for staged work. */
function followWayOut(s, said) {
  const keep = mkdtempManaged("lm-keep-");
  const commands = [...said.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((c) => !c.includes("checkout-index"));
  for (const c of commands) {
    const x = bash(s.wt, c, { LOOM_PROJECT_WORK_DIR: keep });
    if (x.status !== 0 || (!/^git (reset |diff --stat)/.test(c) && `${x.stdout}${x.stderr}`.trim() !== "")) return `${c.slice(0, 40)}: ${x.status} ${x.stdout}${x.stderr}`;
  }
  return commands.length === 8 ? "" : `${commands.length} commands`;
}
for (const [what, how] of Object.entries(routes)) {
  const c = await confirmNoted(how);
  check(`(confirm, ${what}) refused; main, worktree and note stay: merged=${c.r.merged} ${c.said.slice(0, 120)}`, c.held() && c.said.includes(NOTED_REFUSAL) && await noted(c.s));
  const there = () => fs.existsSync(path.join(c.s.wt, ".git"));
  check(`(confirm, ${what}) the text is the note's own on a clean tree`, there() && git(c.s.wt, "status --porcelain") === "" && /Way out/.test(c.said) && /Once that is settled as said, re-run/.test(c.said) && !/uncommitted changes|Commit or discard/.test(c.said));
  const failed = there() ? followWayOut(c.s, c.said) : "the worktree is gone";
  const again = failed === "" ? await confirm(c.sessions, c.ids, how.force) : {};
  check(`(confirm, ${what}) after the way out the same confirm goes through: ${failed || again.reason || ""}`, again.merged === true && git(c.repo, "ls-tree --name-only HEAD").includes("one.txt"));
}
{
  // The control for the refusals above: the same setup without a note lands.
  const c = await confirmNoted({ plant: () => {} });
  check(`(confirm, no note) lands: ${c.r.reason ?? ""}`, c.r.merged === true);
}
{
  // Loom never writes a folder there: said so, and the card is not blocked for good.
  let at;
  const planted = (s) => { at = path.resolve(git(s.wt, "rev-parse --absolute-git-dir"), RECUT_MARKER_NAME); fs.mkdirSync(at); };
  const c = await confirmNoted({ plant: planted });
  check(`(confirm, a folder at the note's name) refused, with its full path: ${c.said.slice(0, 200)}`, c.held() && c.said.includes(at) && /move it away/.test(c.said));
  if (fs.existsSync(at)) fs.rmdirSync(at);
  const again = await confirm(c.sessions, c.ids);
  check(`(confirm, a folder at the note's name) with it moved, lands: ${again.reason ?? ""}`, again.merged === true);
}
{
  // A confirm that throws early must not finalize a landed branch over the note either.
  const { repo, workers: [s], note } = await arrange(["one.txt"]);
  landByHand(repo, s);
  await note(s);
  const ids = register(s, {});
  const real = db.getGoneBranchLedgerFacts;
  let thrown = false;
  db.getGoneBranchLedgerFacts = function (...a) {
    if (!thrown) { thrown = true; throw new Error("simulated read failure"); }
    return real.apply(this, a);
  };
  const sessions = service({ gateOpRetainMs: 0 });
  let r;
  try {
    r = await sessions.confirmWorkerMergeTracked(ids.mgr, ids.worker);
    while (!r.settled) r = await sessions.confirmWorkerMergeTracked(ids.mgr, ids.worker);
  } catch (e) { r = { error: e }; } finally { db.getGoneBranchLedgerFacts = real; }
  check(`(confirm, throws) the failure is reported and nothing is finalized: ${r.value?.merged} ${r.error?.message ?? r.error}`, thrown && r.value?.merged !== true && fs.existsSync(path.join(s.wt, ".git")) && await noted(s));
}

// ── merge_batch ─────────────────────────────────────────────────────────────────────────────────────
{
  const projectId = "p-batch-note";
  const { repo, workers, note } = await arrange(["noted.txt", "clean1.txt", "clean2.txt"], projectId);
  await note(workers[0]);
  const ids = register(workers[0], { gateCommand: "node -e 0" }, {}, projectId);
  const all = [ids.worker];
  for (const [i, s] of workers.slice(1).entries()) {
    const worker = `${ids.worker}-${i}`;
    db.insertTask({ id: s.task, projectId, title: `test(git): batch ${i}`, body: "", columnKey: "in_progress", position: 2 + i, createdAt: now, updatedAt: now });
    db.insertSession({ ...db.getSession(ids.worker), id: worker, cwd: s.wt, taskId: s.task, worktreePath: s.wt, branch: s.branch });
    all.push(worker);
  }
  const sessions = service({ runGate: async () => ({ passed: true }), gateOpRetainMs: 0 });
  let r = await sessions.mergeBatchTracked(ids.mgr, all);
  while (!r.settled) r = await sessions.mergeBatchTracked(ids.mgr, all);
  const v = r.value;
  const dropped = v.fallback.find((e) => e.workerSessionId === ids.worker);
  const landed = git(repo, "ls-tree --name-only HEAD").split("\n");
  check(`(batch) the noted branch is not assembled: ${dropped?.reason.slice(0, 160)}`, dropped?.reason === NOTED_REFUSAL);
  check(`(batch) the two others land, the noted one does not: ${landed}`, landed.includes("clean1.txt") && landed.includes("clean2.txt") && !landed.includes("noted.txt") && await noted(workers[0]));
}

// ── recycle ─────────────────────────────────────────────────────────────────────────────────────────
class SeamHost extends createSeamHost(PtyHost) {
  spawned = [];
  stopped = new Set();
  createPty(opts) { this.spawned.push(opts); return super.createPty(opts); }
  stop(id) { this.stopped.add(id); }
  isAlive(id) { return !this.stopped.has(id); }
}
const events = {
  onEngineSessionId(id, engine) { db.setEngineSessionId(id, engine); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); },
};
for (const withNote of [true, false]) {
  const projectId = `p-recycle-${withNote}`;
  const { workers: [s], note } = await arrange([`r-${withNote}.txt`], projectId);
  if (withNote) await note(s);
  const ids = register(s, {}, { processState: "live" }, projectId);
  const host = new SeamHost(events);
  const fresh = await new SessionService(db, host, new OrchestrationControl()).recycleWorker(ids.mgr, ids.worker, "HANDOFF_TEXT");
  const prompt = host.spawned.find((o) => o.sessionId === fresh.id)?.startupPrompt ?? "";
  const told = prompt.includes(INTERRUPTED_FOR_WORKER);
  check(`(recycle, ${withNote ? "note" : "no note"}) the successor ${withNote ? "is told to commit nothing" : "gets no such text"}`, prompt.includes("HANDOFF_TEXT") && told === withNote);
}

f.finish();
