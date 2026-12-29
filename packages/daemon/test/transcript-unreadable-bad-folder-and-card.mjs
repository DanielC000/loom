// Card 20ddf9da, second test file. (1) A transcript that is seen always wins: one folder that never reads again keeps
// down only the session that was looked for and not found. (2) A card whose worker waits for its retry is claimed
// against every other worker, and input the waiting entry carries is never silently thrown away.
// Fake pty, injected fs faults, throwaway homes only. Run: 1) build daemon, 2) node test/<this file>
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { finishAndExit } from "./_tmp-fixture.mjs";
import { makeWorld, check, exitCode, refusal, arrives, randomUUID } from "./_pause-restart-fixture.mjs";
import { projects, deny, danglingLink } from "./_transcript-faults-fixture.mjs";

// The fixture already made these temp folders; restated here, where the real-home guard reads them.
process.env.HOME = path.join(process.env.LOOM_HOME, "home");
process.env.USERPROFILE = path.join(process.env.LOOM_HOME, "home");
delete process.env.CLAUDE_CONFIG_DIR;

const { sweepDeadSessions } = await import("../dist/sessions/liveness.js");
const { encodeProjectDir, TranscriptLook, engineTranscriptMayExist } = await import("../dist/sessions/transcript.js");
const { CrashRecoveryWatcher, recordUnexpectedExit } = await import("../dist/orchestration/crash-recovery-watcher.js");
const { WakeService } = await import("../dist/orchestration/wake.js");

const row = (world, id) => world.db.getSession(id);
const fileOf = (s) => path.join(projects, encodeProjectDir(path.resolve(s.worktreePath ?? s.cwd)), `${s.engineSessionId}.jsonl`);
const listed = (world, id) => JSON.parse(world.db.getMeta("deferred_resumes") ?? "[]").find((e) => e.sessionId === id);
const list = (world, ...entries) => world.db.setMeta("deferred_resumes", JSON.stringify(entries));
const entryFor = (s, pending = []) => ({ sessionId: s.id, role: s.role, parentSessionId: s.parentSessionId, origin: "restart", pending: pending.map((text) => ({ text })), since: new Date().toISOString() });
const retry = async (world) => (await world.svc.retryDeferredResumesOnce?.()) ?? { resumed: [], waiting: [] };

// ── (1) claude: one folder that never reads again, and one session whose own transcript is gone ──
for (const bootPath of ["crash", "intent"]) {
  const tag = `(1/${bootPath})`;
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a", "b"]);
  const ws = [];
  for (const [f, n] of [["a", "gone"], ["a", "w1"], ["a", "w2"], ["b", "b1"]]) ws.push(await world.worker(f, n));
  const [gone, ...rest] = ws;
  const others = ["mgr-a", "mgr-b", ...rest.map((s) => s.id)];
  danglingLink(path.join(projects, "aa-not-loom"));
  fs.unlinkSync(fileOf(gone));
  check(`${tag} the sweep marks nothing`, (await sweepDeadSessions(world.db)) === 0);
  world.restart({ path: bootPath });
  check(`${tag} every session with a file is up after the boot`, others.every((id) => world.host.isAlive(id)), others.map((id) => world.host.isAlive(id)));
  for (let i = 0; i < 3; i++) await retry(world);
  check(`${tag} and stays up through the retries`, others.every((id) => world.host.isAlive(id)), others.map((id) => world.host.isAlive(id)));
  check(`${tag} only the one without a file waits, unmarked`, !world.host.isAlive(gone.id) && !!listed(world, gone.id) && row(world, gone.id).resumability !== "dead");
  const said = world.db.listEvents("").filter((e) => e.kind === "resume_deferred_unreadable");
  check(`${tag} and it is the one named`, said.length === 1 && said[0].detail.sessionIds.join() === gone.id, said.map((e) => e.detail.sessionIds));
  await world.stopProcess(rest[0].id);
  check(`${tag} a resume by hand of a session with a file works`, (await refusal(() => world.svc.resume(rest[0].id))) === "");
  // The crash watcher: the same bad folder must not hold back a session that died on its own.
  await world.stopProcess(rest[1].id);
  recordUnexpectedExit(world.db, rest[1].id, false);
  await watcher(world).tick();
  check(`${tag} the crash watcher brings a session with a file back`, world.host.isAlive(rest[1].id));
}

// The crash watcher with two crashed workers: the one without a file waits, and says so; the other comes back.
{
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a"]);
  const gone = await world.worker("a", "gone"), here = await world.worker("a", "here");
  danglingLink(path.join(projects, "aa-not-loom"));
  fs.unlinkSync(fileOf(gone));
  for (const s of [gone, here]) { await world.stopProcess(s.id); recordUnexpectedExit(world.db, s.id, false); }
  const warned = [], warn = console.warn;
  console.warn = (...a) => { warned.push(a.join(" ")); warn(...a); };
  const w = watcher(world);
  await w.tick();
  await w.tick();
  console.warn = warn;
  check("(1/watcher) the worker whose file is there comes back", world.host.isAlive(here.id) && !world.host.isAlive(gone.id));
  check("(1/watcher) the one that waits is said once", warned.filter((l) => l.includes(gone.id.slice(0, 8)) && /gave no answer/.test(l)).length === 1, warned);
}

// Without a witness, the session's own folder proves its file gone only if it is older than the last measured turn.
{
  fs.rmSync(projects, { recursive: true, force: true });
  const cwd = path.join(os.homedir(), "lone"), eng = randomUUID();
  const soon = new Date(Date.now() + 60_000).toISOString();
  const lone = { cwd, engineSessionId: eng, harness: "claude", turnSeq: 1, lastActivity: soon, ctxUpdatedAt: soon };
  const ask = (s = lone) => new TranscriptLook(() => [{ id: eng, turns: 1 }]).of(s);
  fs.mkdirSync(projects, { recursive: true });
  check("(1/own folder) no folder and no witness stays empty", ask().state === "empty" && ask().retry === true, ask());
  const own = path.dirname(fileOf(lone));
  fs.mkdirSync(own, { recursive: true });
  check("(1/own folder) its own folder without the file is absent", ask().state === "absent", ask());
  // An exit moves lastActivity past a folder someone else made since; the last measured turn stays where it was.
  const before = { ...lone, ctxUpdatedAt: new Date(Date.now() - 3_600_000).toISOString() };
  check("(1/own folder) a folder made after the last measured turn proves nothing", ask(before).state === "empty", ask(before));
  check("(1/own folder) nor does any folder for a session no turn was ever measured of", ask({ ...lone, ctxUpdatedAt: null }).state === "empty", ask({ ...lone, ctxUpdatedAt: null }));
  // An empty root has one answer for the judge and for the yes/no question: no proof of anything.
  check("(1/empty root) the yes/no question says it may exist", engineTranscriptMayExist(cwd, eng, "claude") === true);
  fs.rmdirSync(own);
  const target = path.join(os.homedir(), "linked-store");
  fs.mkdirSync(target);
  fs.symlinkSync(target, own, "junction");
  check("(1/own folder) a link in its place proves nothing", ask().state === "empty", ask());
}

// The same on a stored row: the root is moved away and the folder remade by hand after the session's last turn.
{
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a"]);
  const look = () => new TranscriptLook((h) => world.db.listStoredEngineSessionIds(h)).of(row(world, "mgr-a")).state;
  const measure = () => world.db.setContextCounters("mgr-a", { ctxInputTokens: 10, ctxTurns: 1 });
  const own = path.dirname(fileOf(row(world, "mgr-a")));
  const later = () => new Promise((r) => setTimeout(r, 40));
  world.db.incrementTurnSeq("mgr-a");
  // File times come from a coarser clock than the stamp: a folder made in the same tick can read as younger.
  await later();
  measure();
  // An ordinary old session: its file gone from the folder it was measured in is still proven gone.
  fs.renameSync(fileOf(row(world, "mgr-a")), `${own}.kept`);
  check("(G6/ordinary) a file deleted from the session's own folder reads absent", look() === "absent", look());
  fs.renameSync(projects, `${projects}.away`);
  await later();
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, "by-hand.jsonl"), "");
  check("(G6/idle) a remade folder proves nothing", look() === "empty", look());
  await later();
  world.db.setProcessState("mgr-a", "exited");
  check("(G6/exited) nor after the exit moved the activity stamp", look() === "empty", look());
  fs.rmSync(projects, { recursive: true, force: true });
  fs.renameSync(`${projects}.away`, projects);
}

// A file that is not at the computed place is still seen beside a folder that cannot be read.
{
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a"]);
  const moved = await world.worker("a", "moved");
  danglingLink(path.join(projects, "aa-not-loom"));
  fs.mkdirSync(path.join(projects, "zz-elsewhere"));
  fs.renameSync(fileOf(moved), path.join(projects, "zz-elsewhere", `${moved.engineSessionId}.jsonl`));
  const known = (h) => world.db.listStoredEngineSessionIds(h);
  const sync = new TranscriptLook(known).of(moved);
  const preloaded = (await TranscriptLook.preload(known, ["claude"])).of(moved);
  check("(1) a file in another project folder is present, both listings", sync.state === "present" && preloaded.state === "present", [sync, preloaded]);
}

// ── (2) codex: one day folder that never reads again ──
{
  const world = await makeWorld(["a"]);
  const sessionsRoot = path.join(process.env.CODEX_HOME, "sessions");
  const day = path.join(sessionsRoot, "2026", "01", "02");
  fs.mkdirSync(day, { recursive: true });
  const at = new Date().toISOString();
  const codex = (tag) => {
    const eng = randomUUID();
    world.db.insertSession({ id: `cx-${tag}`, projectId: "p-a", agentId: "ad-a", engineSessionId: eng, title: null, cwd: world.repo, processState: "exited", resumability: "resumable", busy: false, createdAt: at, lastActivity: at, lastError: null, role: "worker", harness: "codex" });
    return eng;
  };
  const rollout = (eng) => path.join(day, `rollout-2026-01-02T00-00-00-${eng}.jsonl`);
  const here = codex("here"), lost = codex("lost");
  fs.writeFileSync(rollout(here), "");
  danglingLink(path.join(sessionsRoot, "2026", "01", "01"));
  const known = (h) => world.db.listStoredEngineSessionIds(h);
  for (const [name, look] of [["direct", new TranscriptLook(known)], ["preloaded", await TranscriptLook.preload(known, ["codex"])]]) {
    check(`(2) ${name}: a rollout that is seen is present`, look.of(row(world, "cx-here")).state === "present", look.of(row(world, "cx-here")));
    check(`(2) ${name}: one that is not is unreadable, never absent`, look.of(row(world, "cx-lost")).state === "unreadable", look.of(row(world, "cx-lost")));
  }
  check("(2) the sweep marks neither", (await sweepDeadSessions(world.db)) === 0 && row(world, "cx-lost").resumability !== "dead", lost);
  fs.unlinkSync(path.join(sessionsRoot, "2026", "01", "01")); // the link itself: rmdir refuses a symlink on POSIX
  check("(2) with every folder readable the lost one is absent", new TranscriptLook(known).of(row(world, "cx-lost")).state === "absent");
}

// ── (3) one worker of a card waits: no other worker of the card gets its folder ──
function watcher(world) {
  return new CrashRecoveryWatcher({
    db: world.db, control: world.control, pty: world.host,
    resume: (id) => { world.svc.resume(id); return true; },
    findTaskClaimRefusal: (id) => world.svc.findTaskClaimRefusal(id),
    enqueueDurableNudge: (id, role, text, taskId, opts) => world.svc.enqueueDurableNudge(id, role, text, taskId, opts),
  });
}
const wakes = (world) => new WakeService({
  db: world.db, pty: world.host, resume: (id) => world.svc.resumeForWake(id), isUsageLimited: () => false,
  enqueueDurable: (id, text, ctx) => world.svc.enqueueSystemNudge(id, text, ctx),
  enqueueDurableNudge: (id, role, text, taskId, opts) => world.svc.enqueueDurableNudge(id, role, text, taskId, opts),
});

/** A dies by itself, then B is spawned on the same card, into the same folder. */
async function pair({ aWake = false } = {}) {
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a"]);
  const A = await world.worker("a", "older");
  if (aWake) wakes(world).schedule(A.id, { delaySeconds: 60, note: "A's own note" });
  await world.stopProcess(A.id);
  recordUnexpectedExit(world.db, A.id, false);
  const spawned = await world.svc.spawnWorker("mgr-a", { agentId: "ad-a", taskId: A.taskId, kickoffPrompt: "take over" });
  const eng = randomUUID();
  world.db.setEngineSessionId(spawned.id, eng);
  fs.mkdirSync(path.dirname(fileOf({ ...spawned, engineSessionId: eng })), { recursive: true });
  fs.writeFileSync(fileOf({ ...spawned, engineSessionId: eng }), "");
  world.db.incrementTurnSeq(spawned.id);
  const logicalId = world.db.getFirstPrompt(spawned.id).logicalId;
  world.svc.handleFirstPrompt(spawned.id, { type: "confirmed", logicalIds: [logicalId], entries: [], typedByPerson: false });
  world.svc.handleFirstPrompt(spawned.id, { type: "completed" });
  const B = row(world, spawned.id);
  if (A.worktreePath !== B.worktreePath) throw new Error("setup: B did not take A's folder");
  return { world, A, B };
}
function restartUnreadable(world, opts) {
  const undo = deny("EACCES");
  try { world.restart(opts); } finally { undo(); }
}

for (const [via, bring] of [
  ["watcher", async (world) => watcher(world).tick()],
  ["A's wake", async (world) => wakes(world).tick(new Date(Date.now() + 10 * 60_000))],
  ["owner resume", async (world, A) => refusal(() => world.svc.resume(A.id, { allowSuperseded: true }))],
  ["worker_resume", async (world, A) => world.svc.resumeWorkerForManager("mgr-a", A.id, { source: "resume_tool" })],
]) {
  const tag = `(3/${via})`;
  const { world, A, B } = await pair({ aWake: via === "A's wake" });
  restartUnreadable(world, { path: "intent", pending: { [B.id]: ["PENDING-FOR-B"] } });
  check(`${tag} precondition: B waits and carries its input`, listed(world, B.id)?.pending.length === 1);
  world.svc.resume("mgr-a", { allowSuperseded: true });
  const got = await bring(world, A);
  check(`${tag} A does not take the folder of waiting B`, !world.host.isAlive(A.id));
  if (via === "owner resume") check(`${tag} the refusal names who waits`, String(got).includes(B.id) && /waiting to be resumed/.test(got), got);
  if (via === "worker_resume") check(`${tag} the refusal names who waits`, got.reason === "task-claimed" && got.message.includes(B.id), got);
  await retry(world);
  check(`${tag} the retry brings B back with its input, once`, world.host.isAlive(B.id) && world.queued(B.id).split("PENDING-FOR-B").length === 2);
  check(`${tag} never both at once`, !world.host.isAlive(A.id));
}

// A claim refusal keeps the entry (two on one card from before this rule: A live, B listed).
{
  const { world, A, B } = await pair();
  await world.stopProcess(B.id);
  world.svc.resume(A.id, { allowSuperseded: true, atBoot: true });
  list(world, entryFor(B, ["PENDING-FOR-B"]));
  world.svc.resume("mgr-a", { allowSuperseded: true }); // a worker is only started under a live manager
  const pass = await retry(world);
  check("(3) a claim refusal keeps the entry and its input", pass.waiting.includes(B.id) && listed(world, B.id)?.pending.length === 1, pass);
  await world.stopProcess(A.id);
  await retry(world);
  check("(3) and B comes back with it once A is gone", world.host.isAlive(B.id) && world.queued(B.id).includes("PENDING-FOR-B"));
}
// Two listed on one card: the newest comes back and the older one's wait ends; neither blocks for ever.
{
  const { world, A, B } = await pair();
  await world.stopProcess(B.id);
  list(world, entryFor(A), entryFor(B));
  world.svc.resume("mgr-a", { allowSuperseded: true });
  await retry(world);
  check("(3) of two waiting on one card exactly the newest comes back", world.host.isAlive(B.id) && !world.host.isAlive(A.id) && !listed(world, A.id) && !listed(world, B.id));
}

// What DOES end the wait: a stop, a kill-all, a finished card. The carried input goes to the manager in words.
const toTerminal = (world, A) => world.db.db.prepare("UPDATE tasks SET column_key = 'done' WHERE id = ?").run(A.taskId);
for (const [how, end] of [
  ["stop", (world, B) => world.svc.recordHumanStop(B.id, "session_stop")],
  ["kill-all", (world) => world.svc.killAllWorkers()],
  ["finished card", (world, B) => toTerminal(world, B)],
  ["gone transcript", (world, B) => fs.unlinkSync(fileOf(B))],
]) {
  const tag = `(4/${how})`;
  const { world, B } = await pair();
  restartUnreadable(world, { path: "intent", pending: { [B.id]: ["PENDING-FOR-B"] } });
  world.svc.resume("mgr-a", { allowSuperseded: true });
  await end(world, B);
  await retry(world);
  check(`${tag} the wait ends and B is not started`, !listed(world, B.id) && !world.host.isAlive(B.id));
  await arrives(`${tag} the hand-over`, () => world.queued("mgr-a").includes("PENDING-FOR-B"));
  await retry(world);
  check(`${tag} the manager is handed the input in words, once`, world.queued("mgr-a").split("PENDING-FOR-B").length === 2, world.queued("mgr-a").slice(0, 400));
}

// A parked worker's wake is deferred while another waits on its card, and runs once that wait ended for good.
{
  const { world, A, B } = await pair();
  await world.stopProcess(B.id);
  list(world, entryFor(B));
  // B made the OLDER of the two: a newer one that took the card over would refuse A's wake for good.
  world.db.db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run(new Date(Date.parse(A.createdAt) - 60_000).toISOString(), B.id);
  world.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: A.id, kind: "worker_parked", detail: {} });
  let deferred;
  try { await world.svc.resumeForWake(A.id); } catch (e) { deferred = e.constructor.name; }
  check("(4/parked wake) deferred, not dropped, while the other waits", deferred === "WakeDeferredError" && !world.host.isAlive(A.id), deferred);
  world.svc.recordHumanStop(B.id, "session_stop");
  await refusal(() => world.svc.resumeForWake(A.id));
  check("(4/parked wake) and resumes once the waiting one is gone", world.host.isAlive(A.id));
}
// With neither a successor nor a manager the input is kept in an event, in full; the log says where, not what.
{
  const { world } = await pair();
  list(world, entryFor(row(world, "mgr-a"), ["SECRET-".repeat(3000), "SECOND"]));
  const warned = [], warn = console.warn;
  console.warn = (...a) => { warned.push(a.join(" ")); };
  world.svc.recordHumanStop("mgr-a", "session_stop");
  console.warn = warn;
  const [kept] = world.db.listEvents("mgr-a").filter((e) => e.kind === "fleet_resume_entry_failed");
  check("(4/no manager) the input is kept in full", kept?.detail.undeliveredInput.join("") === "SECRET-".repeat(3000) + "SECOND" && kept.detail.undeliveredInputChars === 21006, kept?.detail.undeliveredInputChars);
  check("(4/no manager) the console line names the place and not the text", warned.some((l) => l.includes("fleet_resume_entry_failed")) && !warned.join().includes("SECRET"), warned);
}

// ── (6) an entry goes only with its input stored or delivered, and only for a refusal that cannot change ──
/** One worker waiting with input, its manager up and the folder readable again. */
async function oneWaiting({ cap } = {}) {
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a"]);
  const X = await world.worker("a", "x");
  if (cap) world.db.setProjectConfig("p-a", { orchestration: { maxConcurrentWorkers: cap } });
  restartUnreadable(world, { path: "intent", pending: { [X.id]: ["PENDING-X"] } });
  world.svc.resume("mgr-a", { allowSuperseded: true });
  return { world, X };
}
// parked while its process was still up at the restart: the input is stored, and arrives when it is resumed
{
  const { world, X } = await oneWaiting();
  world.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: X.id, kind: "worker_parked", detail: {} });
  await retry(world);
  check("(6/parked) the wait ends once the input is stored", !listed(world, X.id) && world.db.listUnresolvedQueuedMessagesForWorker(X.id).length === 1, world.db.listUnresolvedQueuedMessagesForWorker(X.id).length);
  await world.svc.resumeWorkerForManager("mgr-a", X.id, { source: "unpark" });
  await arrives("(6/parked) and it reaches the worker", () => world.queued(X.id).includes("PENDING-X"));
}
// a throw that may not happen again (the spawn itself) keeps the entry and its input
{
  const { world, X } = await oneWaiting();
  const real = world.host.spawn.bind(world.host);
  world.host.spawn = (o) => { if (o.sessionId === X.id) throw new Error("spawn EMFILE"); return real(o); };
  const pass = await retry(world);
  check("(6/spawn throws) the entry and its input stay", pass.waiting.includes(X.id) && listed(world, X.id)?.pending.length === 1, pass);
  world.host.spawn = real;
  await retry(world);
  check("(6/spawn throws) and the next pass brings it back with it", world.host.isAlive(X.id) && world.queued(X.id).includes("PENDING-X"));
}
// an input that cannot be handed over is put in words, the others arrive
{
  const { world, X } = await oneWaiting();
  list(world, { ...entryFor(X, ["FIRST-IN", "SECOND-IN"]) });
  const real = world.host.enqueueStdin.bind(world.host);
  world.host.enqueueStdin = (id, text, ...rest) => { if (id === X.id && text === "FIRST-IN") throw new Error("injected"); return real(id, text, ...rest); };
  await retry(world);
  await arrives("(6/one input fails) it is handed to the manager in words", () => world.queued("mgr-a").includes("FIRST-IN"));
  check("(6/one input fails) the other one arrives, and the entry is gone", world.queued(X.id).includes("SECOND-IN") && !listed(world, X.id));
}
// a waiting worker keeps its seat; a stop frees it; the retry never goes over the cap
{
  const { world, X } = await oneWaiting({ cap: 1 });
  const said = await refusal(() => world.worker("a", "another"));
  check("(6/seat) a spawn is refused and names who waits", said.includes("concurrency cap reached") && said.includes(X.id), said);
  check("(6/seat) worker capacity counts it", world.svc.getWorkerCapacity("mgr-a").free === 0, world.svc.getWorkerCapacity("mgr-a"));
  world.svc.recordHumanStop(X.id, "session_stop");
  check("(6/seat) a stop frees it", world.svc.getWorkerCapacity("mgr-a").free === 1);
}
{
  const { world, X } = await oneWaiting();
  world.db.setProjectConfig("p-a", { orchestration: { maxConcurrentWorkers: 1 } });
  list(world); // the seat is taken while nothing waits, then X is listed again (a state from before this rule)
  const Y = await world.worker("a", "takes-the-seat");
  list(world, entryFor(row(world, X.id)));
  const pass = await retry(world);
  check("(6/cap) the retry does not go over the cap", pass.waiting.includes(X.id) && !world.host.isAlive(X.id) && world.host.isAlive(Y.id), pass);
}
// after the last try the manager and the owner are told that Loom has stopped
{
  const { world, X } = await oneWaiting();
  const undo = deny("EACCES");
  world.svc.deferredRetryTiming = { intervalMs: 5, maxTicks: 2 };
  world.svc.startDeferredResumeRetries();
  await arrives("(6/gave up) the manager is told", () => world.queued("mgr-a").includes("resume-gave-up"));
  undo();
  check("(6/gave up) once, naming who waits", world.queued("mgr-a").split("resume-gave-up").length === 2 && world.queued("mgr-a").includes(X.id));
  check("(6/gave up) and the owner has an event for it", world.db.listEvents("").some((e) => e.kind === "resume_deferred_unreadable" && e.detail.gaveUp === true));
}
// a damaged stored list is said and kept aside
{
  const { world } = await oneWaiting();
  world.db.setMeta("deferred_resumes", "{not json");
  const warned = [], warn = console.warn;
  console.warn = (...a) => { warned.push(a.join(" ")); };
  await retry(world);
  console.warn = warn;
  const aside = world.db.db.prepare("SELECT value FROM app_meta WHERE key LIKE 'deferred_resumes_damaged_%'").all();
  check("(6/damaged) the text is kept aside and said", aside.length === 1 && aside[0].value === "{not json" && warned.some((l) => l.includes("damaged")), { aside, warned });
}

// ── (7) managers: a new one is up while the old one waits; an older one is not brought back past it ──
{
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a"]);
  const X = await world.worker("a", "x");
  restartUnreadable(world, { path: "intent" });
  const at = new Date().toISOString();
  const eng = randomUUID();
  const older = { id: "mgr-old", projectId: "p-a", agentId: "am-a", engineSessionId: eng, title: null, cwd: world.repo, processState: "exited", resumability: "resumable", busy: false, createdAt: at, lastActivity: at, lastError: null, role: "manager", gen: 0 };
  world.db.insertSession({ ...older, createdAt: new Date(Date.now() - 3_600_000).toISOString() });
  fs.writeFileSync(fileOf(row(world, "mgr-old")), "");
  const said = await refusal(() => world.svc.resume("mgr-old", { allowSuperseded: true }));
  check("(7) an older manager is refused while one waits, and it is named", said.includes("mgr-a") && !world.host.isAlive("mgr-old"), said);
  world.db.insertSession({ ...older, id: "mgr-new", engineSessionId: randomUUID(), createdAt: new Date(Date.now() + 1000).toISOString() });
  fs.writeFileSync(fileOf(row(world, "mgr-new")), "");
  check("(7) a newer manager is not held back", (await refusal(() => world.svc.resume("mgr-new", { allowSuperseded: true }))) === "" && world.host.isAlive("mgr-new"));
  // The old one is refused from now on (one live manager per agent) and its workers wait; the new one is told once.
  await retry(world);
  await retry(world);
  check("(7) the old one and its worker stay listed, nothing is started without a manager", !!listed(world, "mgr-a") && !!listed(world, X.id) && !world.host.isAlive(X.id));
  await arrives("(7) the live manager is told which worker waits", () => world.queued("mgr-new").includes(X.id));
  check("(7) once", world.queued("mgr-new").split("[loom:resume-waiting]").length === 2, world.queued("mgr-new").slice(0, 300));
}

// ── (5) recycle lineages whose transcript gives no answer: nothing is consolidated, reclaimed or stranded ──
// Each shape also runs with the transcript positively gone, so a row cannot pass by the path never being reached.
const { runBootRecoveryPrefix } = await import("../dist/sessions/boot-backstop.js");
const { SessionService } = await import("../dist/sessions/service.js");
const sql = (world, q, ...a) => world.db.db.prepare(q).run(...a);
const parentOf = (world, id) => row(world, id).parentSessionId;
const fleetEvents = (world, kind) => world.db.listEventsForSession("mgr-a").filter((e) => e.kind === kind);

/** mgr-a recycled into mgr-a2 (down, one completed turn). `w` stands for a worker that had already moved over. */
async function lineage({ halted }) {
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a"]);
  const w = await world.worker("a", "moved");
  const kept = await world.worker("a", "kept");
  const at = new Date().toISOString();
  const eng = randomUUID();
  world.db.insertSession({ id: "mgr-a2", projectId: "p-a", agentId: "am-a", engineSessionId: eng, title: null, cwd: world.repo, processState: "exited", resumability: "resumable", busy: false, createdAt: at, lastActivity: at, lastError: null, role: "manager", gen: 1, recycledFrom: "mgr-a" });
  fs.writeFileSync(fileOf(row(world, "mgr-a2")), "");
  sql(world, "UPDATE sessions SET turn_seq = 1 WHERE id = 'mgr-a2'");
  sql(world, "UPDATE sessions SET parent_session_id = 'mgr-a2' WHERE id = ?", w.id);
  if (halted) world.db.appendEvent({ id: randomUUID(), ts: at, managerSessionId: "mgr-a2", workerSessionId: "mgr-a", kind: "recycle_ownership_transfer_failed", detail: { gen: 1 } });
  return { world, w, kept };
}
const goneSuccessor = (world) => fs.unlinkSync(fileOf(row(world, "mgr-a2")));
const stopAll = async (world, ...ids) => { for (const id of ids) if (world.host.isAlive(id)) await world.stopProcess(id); };

// halted recycle, the early boot pass
for (const gone of [false, true]) {
  const tag = `(5/halted early/${gone ? "absent" : "unreadable"})`;
  const { world, w, kept } = await lineage({ halted: true });
  await stopAll(world, "mgr-a", w.id, kept.id);
  if (gone) goneSuccessor(world);
  const undo = gone ? () => {} : deny("EACCES");
  const pre = runBootRecoveryPrefix(world.db);
  undo();
  const h = pre.haltedEarly;
  if (gone) check(`${tag} control: a successor that is gone gives its worker back`, h.recovered.length === 1 && parentOf(world, w.id) === "mgr-a", h);
  else check(`${tag} the lineage is left as it is`, h.recovered.length === 0 && h.consolidated.length === 0 && parentOf(world, w.id) === "mgr-a2", h);
}
// halted recycle: a successor that truly cannot resume, a predecessor nobody can look up
{
  const { world, w, kept } = await lineage({ halted: true });
  await stopAll(world, "mgr-a", w.id, kept.id);
  sql(world, "UPDATE sessions SET engine_session_id = NULL WHERE id = 'mgr-a2'");
  const undo = deny("EACCES");
  const pre = runBootRecoveryPrefix(world.db);
  const later = world.svc.finishReconcilingHaltedRecycleSuccessors(pre.haltedEarly);
  undo();
  check("(5/halted later) the predecessor is recovered, not consolidated", pre.haltedEarly.recovered.length === 1 && later.consolidated.length === 0 && fleetEvents(world, "recycle_split_lineage_consolidated").length === 0, { early: pre.haltedEarly, later });
  check("(5/halted later) and gets no orphaned-fleet banner", !/orphaned-fleet/.test(row(world, "mgr-a").lastError ?? ""));
}
// the running watch on a halted successor, and the manual reattempt
SessionService.RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS = 100;
SessionService.RECYCLE_SUCCESSOR_SETTLE_POLL_MS = 20;
for (const gone of [false, true]) {
  const tag = `(5/successor watch/${gone ? "absent" : "unreadable"})`;
  const { world, w } = await lineage({ halted: true });
  recordUnexpectedExit(world.db, "mgr-a2", false);
  world.svc.resume("mgr-a", { allowSuperseded: true }); // a halted predecessor is still up
  if (gone) goneSuccessor(world);
  const undo = gone ? () => {} : deny("EACCES");
  // The watch reads the predecessor's events once per tick: that read is how its ticks are counted.
  let ticks = 0;
  const db = world.db, realList = db.listEventsForWorker.bind(db);
  db.listEventsForWorker = (id) => { if (id === "mgr-a") ticks++; return realList(id); };
  const watch = world.svc.watchHaltedRecycleSuccessor("mgr-a", "mgr-a2");
  if (gone) {
    await arrives(`${tag} control: a successor that is gone is reclaimed`, () => parentOf(world, w.id) === "mgr-a");
  } else {
    // A second tick means the first went all the way round: a reclaim would have returned instead.
    await arrives(`${tag} a second tick of the watch`, () => ticks >= 2);
    check(`${tag} the worker stays with the successor`, parentOf(world, w.id) === "mgr-a2");
  }
  if (!gone) {
    const said = await refusal(() => world.svc.reattemptManagerOwnershipTransfer("mgr-a", "note"));
    check("(5/reattempt) refuses to reclaim from a successor it cannot look up", /down/.test(said) && /resum/.test(said) && parentOf(world, w.id) === "mgr-a2", said);
  }
  undo();
  // Ends the watch: the lineage reads as resolved.
  world.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a2", workerSessionId: "mgr-a", kind: "recycle_ownership_transfer_resolved", detail: { successorId: "mgr-a2" } });
  await watch;
}
// the later settle pass with a successor that had become ready before the restart
for (const gone of [false, true]) {
  const tag = `(5/deferred successor/${gone ? "absent" : "unreadable"})`;
  const { world, w, kept } = await lineage({ halted: false });
  await stopAll(world, "mgr-a", w.id, kept.id);
  sql(world, "UPDATE sessions SET reached_ready_at = ? WHERE id = 'mgr-a2'", new Date().toISOString());
  sql(world, "UPDATE sessions SET recycle_settle_pending_for = 'mgr-a2' WHERE id = 'mgr-a'");
  if (gone) goneSuccessor(world);
  const undo = gone ? () => {} : deny("EACCES");
  const pre = runBootRecoveryPrefix(world.db);
  const later = world.svc.finishReconcilingRecycleSettles(pre.early);
  undo();
  if (gone) {
    check(`${tag} control: a successor that is gone hands back to the predecessor`, world.host.isAlive("mgr-a") && parentOf(world, w.id) === "mgr-a", { later });
    continue;
  }
  check(`${tag} the successor waits, nothing is stranded or handed back`, !!listed(world, "mgr-a2") && later.strandedPredecessors.length === 0 && parentOf(world, w.id) === "mgr-a2" && !world.host.isAlive("mgr-a"), { early: pre.early, later });
  await retry(world);
  check(`${tag} and comes back once readable`, world.host.isAlive("mgr-a2") && row(world, "mgr-a2").resumability !== "dead");
}

await finishAndExit(exitCode());
