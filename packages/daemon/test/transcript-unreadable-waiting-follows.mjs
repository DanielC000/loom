// Card 20ddf9da, third test file. A worker waiting for its retry is treated like a parked or pause-held one: it moves
// with a recycle and an adoption, its seat comes back to the queue when the wait ends, a removed worktree ends the wait,
// and each advice text is followed as written.
// Fake pty, injected fs faults, throwaway homes only. Run: 1) build daemon, 2) node test/<this file>
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { finishAndExit } from "./_tmp-fixture.mjs";
import { makeWorld, check, exitCode, refusal, arrives, randomUUID } from "./_pause-restart-fixture.mjs";
import { projects, deny } from "./_transcript-faults-fixture.mjs";

// The fixture already made these temp folders; restated here, where the real-home guard reads them.
process.env.HOME = path.join(process.env.LOOM_HOME, "home");
process.env.USERPROFILE = path.join(process.env.LOOM_HOME, "home");
delete process.env.CLAUDE_CONFIG_DIR;

const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { CrashRecoveryWatcher, recordUnexpectedExit } = await import("../dist/orchestration/crash-recovery-watcher.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");

const row = (world, id) => world.db.getSession(id);
const fileOf = (s) => path.join(projects, encodeProjectDir(path.resolve(s.worktreePath ?? s.cwd)), `${s.engineSessionId}.jsonl`);
const listed = (world, id) => JSON.parse(world.db.getMeta("deferred_resumes") ?? "[]").find((e) => e.sessionId === id);
const retry = async (world) => (await world.svc.retryDeferredResumesOnce?.()) ?? { resumed: [], waiting: [] };
const up = (world, id) => world.host.isAlive(id);
/** As many passes in a row as it takes to call a worktree gone, spaced past the real time that also takes. */
const passes = async (world, n = 5) => {
  world.svc.deferredRetryTiming = { intervalMs: 5, maxTicks: 60 };
  for (let i = 0; i < n; i++) { await retry(world); await new Promise((r) => setTimeout(r, 10)); }
};
const at = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

/** `n` workers of mgr-a wait with input after a restart that could not read the folder; the folder is readable again. */
async function waiting({ n = 1, cap, managerUp = true } = {}) {
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a"]);
  const xs = [];
  for (let i = 0; i < n; i++) xs.push(await world.worker("a", `w${i}`));
  if (cap) world.db.setProjectConfig("p-a", { orchestration: { maxConcurrentWorkers: cap } });
  const undo = deny("EACCES");
  try { world.restart({ path: "intent", pending: Object.fromEntries(xs.map((x, i) => [x.id, [`PENDING-${i}`]])) }); } finally { undo(); }
  if (managerUp) world.svc.resume("mgr-a", { allowSuperseded: true });
  return { world, xs, X: xs[0] };
}
/** A second manager row of the same agent, with its transcript. */
function managerRow(world, id, over = {}) {
  world.db.insertSession({ id, projectId: "p-a", agentId: "am-a", engineSessionId: randomUUID(), title: null, cwd: world.repo, processState: "exited", resumability: "resumable", busy: false, createdAt: at(1000), lastActivity: at(), lastError: null, role: "manager", gen: 0, ...over });
  fs.mkdirSync(path.dirname(fileOf(row(world, id))), { recursive: true });
  fs.writeFileSync(fileOf(row(world, id)), "");
}
const spawnOn = (world, manager, taskId) => world.svc.spawnWorker(manager, { agentId: "ad-a", taskId, kickoffPrompt: "go" });

// ── G1: a real recycle of the manager takes the waiting worker with it ──
{
  const { world, X } = await waiting();
  check("(G1/recycle) a waiting worker counts as the manager's load", world.db.holdsWorkerLoad("mgr-a") === true);
  await world.svc.recycleManager("mgr-a", "carry on");
  const fresh = world.db.getSuccessor("mgr-a").id;
  check("(G1/recycle) the worker is the successor's", row(world, X.id).parentSessionId === fresh, row(world, X.id).parentSessionId);
  await retry(world);
  check("(G1/recycle) and comes back under it with its input", up(world, X.id) && world.queued(X.id).split("PENDING-0").length === 2 && !listed(world, X.id));
}

// ── G1: what a manager can do with its waiting worker: list it, message it ──
{
  const { world, X } = await waiting();
  const router = new OrchestrationMcpRouter(world.db, world.svc);
  const server = router.buildServer("mgr-a", "manager");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "waiting-follows", version: "0" });
  await client.connect(clientT);
  const seen = JSON.stringify(JSON.parse((await client.callTool({ name: "worker_list", arguments: {} })).content[0].text));
  check("(G1/list) worker_list marks the waiting worker", seen.includes('"resumeWaiting":true'), seen.slice(0, 400));
  const sent = world.svc.messageWorker("mgr-a", X.id, "MSG-WHILE-WAITING");
  check("(G1/message) a message is queued for its resume, never reported dropped", sent.queued === true && sent.deliveryState === "queued" && sent.landsAt === "on-resume", sent);
  check("(H6/message) it says the worker waits for its transcript and when this lands, never that it is parked",
    sent.reason === "resume-waiting" && /transcript/.test(sent.message ?? "") && /when Loom resumes it/.test(sent.message ?? ""), sent);
  const tools = (await client.listTools()).tools;
  const said = (name) => tools.find((t) => t.name === name)?.description ?? "";
  check("(H6/descriptions) worker_list and worker_status describe resumeWaiting", said("worker_list").includes("resumeWaiting") && said("worker_status").includes("resumeWaiting"));
  check("(H6/descriptions) worker_message describes the answer for a waiting worker", said("worker_message").includes("resume-waiting"));
  await retry(world);
  await arrives("(G1/message) and it arrives", () => world.queued(X.id).includes("MSG-WHILE-WAITING"));
  await client.close();
}

// ── G1: the old manager waits or is stopped; a new one of the same agent follows the advice it is given ──
{
  const { world, X } = await waiting({ managerUp: false });
  managerRow(world, "mgr-new");
  world.svc.resume("mgr-new", { allowSuperseded: true });
  await retry(world);
  await arrives("(G1/advice) the live manager is told", () => world.queued("mgr-new").includes(X.id));
  const told = world.queued("mgr-new");
  check("(G1/advice) it names the stop and the adoption, and no resume of the old one",
    /stop session mgr-a/i.test(told) && told.includes("/api/sessions/mgr-a/adopt-orphaned-workers") && told.includes("session_adopt_orphaned_workers") && !/resume mgr-a\b/i.test(told), told);
  const claim = await refusal(() => spawnOn(world, "mgr-new", X.taskId));
  check("(G1/advice) the card refusal says whom to ask for a worker that is not yours", claim.includes(X.id) && /not your worker/.test(claim) && /ask the owner to stop it/.test(claim), claim);
  check("(H6/advice) the REST advice names what goes in the body", told.includes('"newManagerId":"mgr-new"'), told);
  // As written: the owner stops the old manager (the /stop route's two calls), then hands its workers over.
  world.host.stop("mgr-a", "graceful");
  world.svc.recordHumanStop("mgr-a", "human_stop");
  let adopted;
  const said = await refusal(() => { adopted = world.svc.adoptOrphanedWorkers("mgr-a", "mgr-new"); });
  check("(G1/adopt) the adoption takes the waiting worker", said === "" && adopted.workerIds.join() === X.id && row(world, X.id).parentSessionId === "mgr-new", said || adopted);
  await arrives("(G1/adopt) the new manager is told", () => world.queued("mgr-new").includes("adopted-workers"));
  const notice = world.queued("mgr-new").slice(world.queued("mgr-new").indexOf("[loom:adopted-workers]"));
  check("(G1/adopt) it says the worker waits, not that it is live", /Waiting to be resumed/.test(notice) && !/live worker/.test(notice), notice.slice(0, 600));
  await retry(world);
  check("(G1/adopt) and it comes back under the new manager with its input", up(world, X.id) && world.queued(X.id).includes("PENDING-0") && !listed(world, X.id));
}

// ── G1: the gave-up text never tells a manager to resume or stop a worker that is not its own ──
{
  const { world, X } = await waiting({ managerUp: false });
  managerRow(world, "mgr-new");
  world.svc.resume("mgr-new", { allowSuperseded: true });
  world.svc.deferredRetryTiming = { intervalMs: 5, maxTicks: 2 };
  world.svc.startDeferredResumeRetries();
  await arrives("(G1/gave up) the live manager is told", () => world.queued("mgr-new").includes("resume-gave-up"));
  const text = world.queued("mgr-new").slice(world.queued("mgr-new").indexOf("[loom:resume-gave-up]"));
  check("(G1/gave up) for another manager's worker it points at the adoption", text.includes(X.id) && text.includes("/api/sessions/mgr-a/adopt-orphaned-workers") && !/worker_stop one|worker_resume for your own/.test(text), text.slice(0, 600));
}

// ── the older-manager refusal, followed as written: stop the waiting one, then the old one resumes ──
{
  const { world } = await waiting({ managerUp: false });
  managerRow(world, "mgr-old", { createdAt: at(-3_600_000) });
  const said = await refusal(() => world.svc.resume("mgr-old", { allowSuperseded: true }));
  check("(G1/older) refused, naming who waits", said.includes("mgr-a"), said);
  world.svc.recordHumanStop("mgr-a", "human_stop");
  check("(G1/older) after that stop it resumes", (await refusal(() => world.svc.resume("mgr-old", { allowSuperseded: true }))) === "" && up(world, "mgr-old"));
}

// ── G2: the crash watcher spends nothing on an older manager that a waiting one holds back ──
{
  const { world } = await waiting({ managerUp: false });
  managerRow(world, "mgr-old", { createdAt: at(-3_600_000) });
  recordUnexpectedExit(world.db, "mgr-old", false);
  const watcher = new CrashRecoveryWatcher({
    db: world.db, control: world.control, pty: world.host, resume: (id) => { world.svc.resume(id); return true; },
    findSupersedingLiveManager: (id) => world.svc.findSupersedingLiveManager(id),
    findWaitingManagerAhead: (id) => world.svc.findWaitingManagerAhead?.(id),
    findTaskClaimRefusal: (id) => world.svc.findTaskClaimRefusal(id),
  });
  const logged = [], warn = console.warn;
  console.warn = (...a) => { logged.push(a.join(" ")); warn(...a); };
  for (let i = 0; i < 6; i++) await watcher.tick();
  console.warn = warn;
  check("(H5) the one held back is said once, naming who waits", logged.filter((l) => l.includes("mgr-old") && l.includes("mgr-a")).length === 1, logged);
  const kinds = world.db.listEventsForWorker("mgr-old").map((e) => e.kind);
  check("(G2) no attempt is recorded and it is not given up", !kinds.includes("session_resume_attempt") && !kinds.includes("session_recovery_abandoned") && !row(world, "mgr-old").lastError, { kinds, banner: row(world, "mgr-old").lastError });
  world.svc.recordHumanStop("mgr-a", "human_stop");
  recordUnexpectedExit(world.db, "mgr-old", false);
  await watcher.tick();
  check("(G2) once the wait is over it is brought back", up(world, "mgr-old"));
}

// ── G3 and G4: every way a wait ends starts the queued spawn like an exit does ──
const finishCard = (world, X) => world.db.db.prepare("UPDATE tasks SET column_key = 'done' WHERE id = ?").run(X.taskId);
for (const [how, end] of [
  ["worker_stop", (world, X) => world.svc.stopWorker("mgr-a", X.id, "graceful")],
  ["finished card", async (world, X) => { finishCard(world, X); await retry(world); }],
  ["worktree gone", async (world, X) => { fs.rmSync(X.worktreePath, { recursive: true, force: true }); await passes(world); }],
]) {
  const tag = `(G3/${how})`;
  const { world, X } = await waiting({ n: 2, cap: 2 });
  const task = world.newTask("a", "queued");
  const said = await refusal(() => spawnOn(world, "mgr-a", task));
  const started = () => world.db.listWorkers("mgr-a").some((s) => s.taskId === task);
  check(`${tag} precondition: the spawn is refused for the waiting seats`, said.includes("concurrency cap reached") && !started(), said);
  // The other one keeps waiting, so only the end of the first wait can free the seat.
  const real = world.host.spawn.bind(world.host);
  world.host.spawn = (o) => { if (o.sessionId !== X.id && o.sessionId.length && world.db.getSession(o.sessionId)?.taskId !== task) throw new Error("spawn EMFILE"); return real(o); };
  await end(world, X);
  await arrives(`${tag} the queued spawn starts`, started);
}

// ── G4: a removed worktree ends the wait; one that could not be looked for does not ──
{
  const { world, X } = await waiting({ cap: 1 });
  fs.rmSync(X.worktreePath, { recursive: true, force: true });
  await passes(world, 4);
  check("(H4) four looks are not enough, and the row is not marked dead", !!listed(world, X.id) && row(world, X.id).resumability !== "dead" && world.svc.getWorkerCapacity("mgr-a").free === 0, row(world, X.id).resumability);
  await passes(world, 1);
  check("(G4) the wait ends", !listed(world, X.id) && !up(world, X.id));
  await arrives("(G4) the manager is handed the input in words", () => world.queued("mgr-a").includes("PENDING-0"));
  check("(G4) with the reason, once", world.queued("mgr-a").split("PENDING-0").length === 2 && /worktree is gone/.test(world.queued("mgr-a")));
  check("(G4) the seat is free", world.svc.getWorkerCapacity("mgr-a").free === 1, world.svc.getWorkerCapacity("mgr-a"));
  check("(G4) the card is free", (await refusal(() => spawnOn(world, "mgr-a", X.taskId))) === "");
}
{
  const { world, X } = await waiting();
  world.db.setMeta("deferred_resumes", JSON.stringify([{ ...listed(world, X.id), pending: [] }]));
  fs.rmSync(X.worktreePath, { recursive: true, force: true });
  await passes(world);
  await arrives("(G4/no input) the manager is still told the wait is over", () => world.queued("mgr-a").includes(X.id) && /worktree is gone/.test(world.queued("mgr-a")));
}
{
  // The folder above the worktree is away too (a drive unplugged): that is "could not look".
  const { world, X } = await waiting();
  const parent = path.dirname(X.worktreePath);
  fs.renameSync(parent, `${parent}.away`);
  await passes(world, 7);
  check("(G4/away) it stays waiting with its input", !!listed(world, X.id)?.pending.length, listed(world, X.id));
  check("(H4/away) and is not marked dead for the folder that could not be looked for", row(world, X.id).resumability !== "dead", row(world, X.id).resumability);
  fs.renameSync(`${parent}.away`, parent);
  await retry(world);
  check("(G4/away) and comes back once the folder is there", up(world, X.id) && world.queued(X.id).includes("PENDING-0"));
}
{
  // Renamed, put back, renamed again: a look that sees it starts the count again.
  const { world, X } = await waiting();
  const away = `${X.worktreePath}.renamed`;
  const hold = world.host.spawn.bind(world.host);
  world.host.spawn = (o) => { if (o.sessionId === X.id) throw new Error("spawn EMFILE"); return hold(o); };
  for (let round = 0; round < 2; round++) {
    fs.renameSync(X.worktreePath, away);
    await passes(world, 4);
    fs.renameSync(away, X.worktreePath);
    await passes(world, 1);
  }
  check("(H4/gone, back, gone) eight misses with a sighting between end nothing", !!listed(world, X.id), listed(world, X.id));
}
{
  // Five looks in a row, but not the real time they stand for (a re-armed retry asks in seconds).
  const { world, X } = await waiting();
  fs.rmSync(X.worktreePath, { recursive: true, force: true });
  world.svc.deferredRetryTiming = { intervalMs: 3_600_000, maxTicks: 60 };
  for (let i = 0; i < 8; i++) await retry(world);
  check("(H4/time) looks in quick succession are not enough", !!listed(world, X.id));
}
{
  // The retries do not stop while a count runs, and nothing is said to be kept of a folder that is gone.
  const { world, X } = await waiting();
  fs.rmSync(X.worktreePath, { recursive: true, force: true });
  world.svc.deferredRetryTiming = { intervalMs: 20, maxTicks: 2 };
  world.svc.startDeferredResumeRetries();
  await arrives("(H4/count) the count ends past the last tick", () => !listed(world, X.id));
  await arrives("(H4/count) its timer is gone afterwards", () => world.svc.deferredTimer === null);
  check("(H4/count) no 'kept' or 'resume it' text for it", !world.queued("mgr-a").includes("resume-gave-up"), world.queued("mgr-a").slice(0, 300));
}

// ── G5: a pause hold that fails, then stores only part: each input is stored once and the hold is recorded once ──
{
  const { world, X } = await waiting();
  world.db.setMeta("deferred_resumes", JSON.stringify([{ ...listed(world, X.id), pending: [{ text: "IN-ONE" }, { text: "IN-TWO" }] }]));
  world.control.pause("global");
  const holds = () => world.db.listEventsForWorker(X.id).filter((e) => e.kind === "worker_held_by_pause").length;
  const copies = (t) => world.db.listUnresolvedQueuedMessagesForWorker(X.id).filter((e) => e.detail.text.includes(t)).length;
  const append = world.db.appendEvent.bind(world.db);
  let failHold = 1;
  world.db.appendEvent = (e) => { if (e.kind === "worker_held_by_pause" && failHold-- > 0) throw new Error("SQLITE_BUSY"); return append(e); };
  const nudge = world.svc.enqueueSystemNudge.bind(world.svc);
  let failTwo = 1;
  world.svc.enqueueSystemNudge = (id, text, ctx) => { if (text === "IN-TWO" && failTwo-- > 0) throw new Error("SQLITE_BUSY"); return nudge(id, text, ctx); };
  await retry(world);
  check("(G5) a hold that could not be recorded is not a success: the entry keeps both inputs", listed(world, X.id)?.pending.length === 2 && holds() === 0, { entry: listed(world, X.id), holds: holds() });
  await retry(world);
  check("(G5) what is stored leaves the entry, what is not stays", listed(world, X.id)?.pending.map((p) => p.text).join() === "IN-TWO", listed(world, X.id));
  await retry(world);
  check("(G5) then the wait ends", !listed(world, X.id));
  check("(G5) each input is stored once and the hold recorded once", copies("IN-ONE") === 1 && copies("IN-TWO") === 1 && holds() === 1, { one: copies("IN-ONE"), two: copies("IN-TWO"), holds: holds() });
}

// ── G5: the pause is lifted between a hold that stored only part and the next pass: still only an explicit resume ──
{
  const { world, X } = await waiting();
  world.db.setMeta("deferred_resumes", JSON.stringify([{ ...listed(world, X.id), pending: [{ text: "IN-ONE" }, { text: "IN-TWO" }] }]));
  world.control.pause("global");
  const nudge = world.svc.enqueueSystemNudge.bind(world.svc);
  let failTwo = 1;
  world.svc.enqueueSystemNudge = (id, text, ctx) => { if (text === "IN-TWO" && failTwo-- > 0) throw new Error("SQLITE_BUSY"); return nudge(id, text, ctx); };
  await retry(world);
  world.control.resume("global");
  await retry(world);
  const copies = (t) => world.db.listUnresolvedQueuedMessagesForWorker(X.id).filter((e) => e.detail.text.includes(t)).length;
  check("(G5/lifted) the held worker is not resumed by itself, and what was left is stored",
    !up(world, X.id) && !listed(world, X.id) && copies("IN-ONE") === 1 && copies("IN-TWO") === 1, { up: up(world, X.id), entry: listed(world, X.id), one: copies("IN-ONE"), two: copies("IN-TWO") });
}

// ── H1 c: a pass already under way when the daemon stops the retries resumes nothing ──
{
  const { world, X } = await waiting();
  const pass = retry(world); // past its checks, waiting for the listing
  world.svc.stopDeferredResumeRetries();
  const got = await pass;
  check("(H1/shutdown) a pass under way resumes nothing and keeps the entry", got.resumed.length === 0 && !up(world, X.id) && !!listed(world, X.id)?.pending.length, got);
}

// ── G7: daemon_restart stops the retries once the restart is under way, and only then ──
{
  const { world, X } = await waiting();
  const restart = (code, exit) => world.svc.requestDaemonRestart("mgr-a", "test", {
    buildDeps: { runStep: async () => ({ code, out: "" }) }, exit, isSupervisorAlive: async () => ({ alive: true }),
  });
  process.env.LOOM_SUPERVISED = "1";
  try {
    const failed = await restart(1, () => {});
    check("(G7/failed build) precondition: the daemon stays up", failed.restarting === false, failed);
    await retry(world);
    check("(G7/failed build) its retries go on", up(world, X.id) && world.queued(X.id).includes("PENDING-0"));
    await world.stopProcess(X.id);
    world.db.setMeta("deferred_resumes", JSON.stringify([{ sessionId: X.id, role: "worker", parentSessionId: "mgr-a", origin: "restart", pending: [], since: at() }]));
    let atExit;
    const exited = new Promise((done) => { void restart(0, () => { void retry(world).then((pass) => { atExit = { pass, up: up(world, X.id), listed: !!listed(world, X.id) }; done(); }); }); });
    await exited;
    check("(G7/restart) no retry starts a session into a daemon that is about to exit", atExit.pass.resumed.length === 0 && !atExit.up && atExit.listed, atExit);
  } finally {
    delete process.env.LOOM_SUPERVISED;
  }
}

// ── H2: what was carried over comes first, what was sent during the wait after it, each once; a redirect takes both ──
/** One retry pass, and the texts it handed to `id` (what was tried while it was down does not count). */
const bringBack = async (world, id) => {
  const from = world.host.sent.length;
  await retry(world);
  return world.host.sent.slice(from).filter(([to]) => to === id).map(([, text]) => text);
};
const rows = (world, id) => world.db.listUnresolvedQueuedMessagesForWorker(id);
const superseded = (world, id) => world.db.listEventsForWorker(id).filter((e) => e.kind === "deferred_input_superseded");
{
  const { world, X } = await waiting();
  world.svc.messageWorker("mgr-a", X.id, "MSG-DURING-WAIT");
  const got = (await bringBack(world, X.id)).join("\n");
  const [carried, during] = ["PENDING-0", "MSG-DURING-WAIT"].map((m) => got.indexOf(m));
  check("(H2/order) the carried input lands before what was sent during the wait", carried >= 0 && during > carried, { carried, during });
  check("(H2/order) each once", got.split("PENDING-0").length === 2 && got.split("MSG-DURING-WAIT").length === 2);
}
{
  // The same input held in both places: as carried input and as a durable row under one identity.
  const { world, X } = await waiting();
  world.db.setMeta("deferred_resumes", JSON.stringify([{ ...listed(world, X.id), pending: [{ text: "TWICE-IN", logicalId: "lg-twice" }] }]));
  world.svc.enqueueSystemNudge(X.id, "TWICE-IN", { kind: "warning", rootMsgId: "lg-twice" });
  const got = await bringBack(world, X.id);
  check("(H2/both places) delivered once, and its row is closed", got.join("\n").split("TWICE-IN").length === 2 && !rows(world, X.id).some((e) => e.detail.text.includes("TWICE-IN")), got.map((t) => t.slice(0, 60)));
}
{
  const { world, X } = await waiting();
  const long = `OWNER-TYPED ${"x".repeat(9000)} THE-END`;
  world.db.setMeta("deferred_resumes", JSON.stringify([{ ...listed(world, X.id), pending: [{ text: long }] }]));
  world.svc.messageWorker("mgr-a", X.id, "MSG-DURING-WAIT");
  const r = world.svc.redirectWorker("mgr-a", X.id, "NEW-DIRECTION");
  check("(H2/redirect) it takes the carried input too, and lists it", r.discarded === 2 && r.discardedMessages.some((m) => m.text.startsWith("OWNER-TYPED") && m.truncated === true), { discarded: r.discarded, listed: r.discardedMessages?.map((m) => m.text.slice(0, 40)) });
  check("(J8) that event is kept past its agent's deletion: it is stamped with its project", superseded(world, X.id)[0]?.detail.projectId === "p-a", superseded(world, X.id)[0]?.detail.projectId);
  check("(H2/redirect) the full text is in an event, and the answer says so and whose it may be", superseded(world, X.id)[0]?.detail.texts.join() === long && /deferred_input_superseded/.test(r.advisory) && /owner/.test(r.advisory), r.advisory);
  const got = (await bringBack(world, X.id)).join("\n");
  check("(H2/redirect) only the redirect lands", got.includes("NEW-DIRECTION") && !got.includes("OWNER-TYPED") && !got.includes("MSG-DURING-WAIT"), got.slice(0, 300));
}
{
  // A first prompt that never landed is kept, below the redirect, in the same turn.
  const { world, X } = await waiting();
  const own = world.db.db.prepare("SELECT 1").get() && randomUUID();
  world.db.db.prepare("INSERT OR REPLACE INTO first_prompts (session_id, logical_id, given_at, state) VALUES (?, ?, ?, 'given')").run(X.id, own, at());
  world.db.setMeta("deferred_resumes", JSON.stringify([{ ...listed(world, X.id), pending: [{ text: "FIRST-PROMPT-TEXT", logicalId: own }, { text: "OTHER-CARRIED" }] }]));
  const r = world.svc.redirectWorker("mgr-a", X.id, "NEW-DIRECTION");
  check("(H2/first prompt) the answer says it is kept", r.firstPromptKept === true && /kept/.test(r.advisory), r.advisory);
  check("(H2/first prompt) its record stays open", world.db.getFirstPrompt(X.id)?.state === "given", world.db.getFirstPrompt(X.id));
  const got = await bringBack(world, X.id);
  const turns = got.filter((t) => t.includes("NEW-DIRECTION") || t.includes("FIRST-PROMPT-TEXT"));
  check("(H2/first prompt) one turn: the redirect first, saying it takes precedence, the task below",
    turns.length === 1 && turns[0].indexOf("NEW-DIRECTION") < turns[0].indexOf("FIRST-PROMPT-TEXT") && /takes precedence/.test(turns[0]) && !got.join().includes("OTHER-CARRIED"), turns.map((t) => t.slice(0, 400)));
}
// ── J3: a later redirect replaces the one before it, never takes it over as the first task ──
for (const where of ["carried", "stored"]) {
  const { world, X } = await waiting();
  const own = randomUUID();
  world.db.db.prepare("INSERT OR REPLACE INTO first_prompts (session_id, logical_id, given_at, state) VALUES (?, ?, ?, 'given')").run(X.id, own, at());
  world.db.setMeta("deferred_resumes", JSON.stringify([{ ...listed(world, X.id), pending: where === "carried" ? [{ text: "FIRST-PROMPT-TEXT", logicalId: own }] : [] }]));
  if (where === "stored") world.svc.enqueueSystemNudge(X.id, "FIRST-PROMPT-TEXT", { kind: "warning", rootMsgId: own });
  const discarded = (r) => (r.discardedMessages ?? []).map((m) => m.text).join("\n");
  const one = world.svc.redirectWorker("mgr-a", X.id, "NEW-ONE");
  check(`(J3/${where}) the first redirect discards nothing: the first task is kept`, !discarded(one).includes("FIRST-PROMPT-TEXT") && one.firstPromptKept === true, one);
  const two = world.svc.redirectWorker("mgr-a", X.id, "NEW-TWO");
  check(`(J3/${where}) the second lists the first redirect as discarded`, discarded(two).includes("NEW-ONE") && two.discarded === 1, two);
  const three = world.svc.redirectWorker("mgr-a", X.id, "NEW-THREE");
  check(`(J3/${where}) the third lists the second`, discarded(three).includes("NEW-TWO") && three.discarded === 1 && three.firstPromptKept === true, three);
  const all = (await bringBack(world, X.id)).join("\n");
  check(`(J3/${where}) one direction lands, the last, above the bare first task`,
    all.split("NEW-THREE").length === 2 && all.split("FIRST-PROMPT-TEXT").length === 2 && !/NEW-ONE|NEW-TWO/.test(all) && all.indexOf("NEW-THREE") < all.indexOf("FIRST-PROMPT-TEXT"), all.slice(0, 900));
}
{
  // Parked by a usage limit as well: the carried input still goes first.
  const { world, X } = await waiting();
  world.svc.messageWorker("mgr-a", X.id, "MSG-DURING-WAIT");
  world.db.db.prepare("UPDATE sessions SET rate_limited_until = ? WHERE id = ?").run(at(3_600_000), X.id);
  // As index.ts wires it: a process starts held over a row the limit still parks.
  world.host.events.isRateLimitParkedAtStart = (id) => world.db.isRateLimitParked(id);
  await retry(world);
  world.db.db.prepare("UPDATE sessions SET rate_limited_until = NULL WHERE id = ?").run(X.id);
  const written = [];
  const submit = world.host.submit.bind(world.host);
  world.host.submit = (id, text, ...rest) => { if (id === X.id) written.push(text); return submit(id, text, ...rest); };
  world.host.resumeAfterRateLimit(X.id);
  // What has been typed, then what is still queued: the order the worker reads them in.
  const all = [...written, ...(world.host.live.get(X.id)?.pending ?? []).map((m) => m.text)].join("\n");
  const [first, then] = ["PENDING-0", "MSG-DURING-WAIT"].map((m) => all.indexOf(m));
  check("(H2/limit) the carried input comes before what was sent during the wait", first >= 0 && then > first, { first, then, all: all.slice(0, 400) });
}

// ── H1: an owner that arrives after the retries gave up starts them again, by the timer itself ──
/** Short real timer; the worker waits because its manager is down and another of the agent holds its place. */
async function gaveUp({ boot = true } = {}) {
  const made = await waiting({ managerUp: false });
  const { world } = made;
  managerRow(world, "mgr-new");
  world.svc.resume("mgr-new", { allowSuperseded: true });
  world.svc.deferredRetryTiming = { intervalMs: 20, maxTicks: 2 };
  if (boot) {
    world.svc.startDeferredResumeRetries();
    await arrives("(H1) the retries give up", () => world.queued("mgr-new").includes("resume-gave-up"));
  }
  world.svc.recordHumanStop("mgr-a", "human_stop");
  return made;
}
const said = (world) => world.db.listEvents("").filter((e) => e.kind === "resume_deferred_unreadable" && e.detail.gaveUp === true).length;
{
  const { world, X } = await gaveUp();
  check("(H1) precondition: no timer is left", world.svc.deferredTimer === null && !up(world, X.id));
  world.svc.adoptOrphanedWorkers("mgr-a", "mgr-new");
  await arrives("(H1/adoption) the timer brings the worker back", () => up(world, X.id));
}
{
  // Nothing of the manager's waits: resuming it arms nothing.
  const { world } = await gaveUp();
  world.svc.adoptOrphanedWorkers("mgr-a", "mgr-new");
  await arrives("(H1) and it is done, its timer gone", () => !world.db.getMeta("deferred_resumes")?.includes("sessionId") && world.svc.deferredTimer === null);
  await world.stopProcess("mgr-new");
  world.svc.resume("mgr-new", { allowSuperseded: true });
  check("(H1/nothing waits) no timer", world.svc.deferredTimer === null);
}
{
  // Its own manager resumed by hand, while what waits still cannot be looked for: armed again, and not said twice.
  const { world, X } = await waiting({ managerUp: false });
  world.db.setMeta("deferred_resumes", JSON.stringify([listed(world, X.id)]));
  const undo = deny("EACCES");
  world.svc.deferredRetryTiming = { intervalMs: 20, maxTicks: 2 };
  world.svc.startDeferredResumeRetries();
  await arrives("(H1/again) the retries give up", () => said(world) === 1);
  undo();
  const denied = deny("EACCES");
  world.svc.armDeferredResumeRetries?.();
  await arrives("(H1/again) and give up again", () => world.svc.deferredTimer === null);
  check("(H1/again) said once for the same set of waiting sessions", said(world) === 1, said(world));
  denied();
  world.svc.resume("mgr-a", { allowSuperseded: true });
  await arrives("(H1/manager resumed) the timer brings the worker back", () => up(world, X.id));
}
{
  const { world, X } = await gaveUp();
  world.svc.stopDeferredResumeRetries();
  world.svc.adoptOrphanedWorkers("mgr-a", "mgr-new");
  check("(H1/shutdown) nothing arms after the daemon stopped the retries", world.svc.deferredTimer === null && !up(world, X.id));
}
{
  const { world } = await gaveUp({ boot: false });
  world.svc.adoptOrphanedWorkers("mgr-a", "mgr-new");
  check("(H1/boot) nothing arms before the boot's own start", !world.svc.deferredTimer);
}

// ── H3: a wait that ends for good names what was sent during it, once, and closes its rows ──
const openRows = (world, id) => world.db.listUnresolvedQueuedMessagesForWorker(id).length;
const notices = (world, id) => world.db.listUnresolvedQueuedMessagesForWorker(id).map((e) => e.detail.text).filter((t) => t.includes("resume-input-undelivered"));
{
  const { world, X } = await waiting();
  managerRow(world, "peer");
  world.svc.messageWorker("mgr-a", X.id, "FROM-MANAGER");
  world.svc.enqueueDurableMessage(X.id, "FROM-PEER", { sender: "peer" });
  world.svc.enqueueDurableMessage(X.id, "FROM-OWNER", { sender: "loom-human-composer" });
  const said = [];
  const nudge = world.svc.enqueueSystemNudge.bind(world.svc);
  world.svc.enqueueSystemNudge = (id, text, ctx) => { said.push([id, text]); return nudge(id, text, ctx); };
  world.svc.recordHumanStop(X.id, "session_stop");
  const toManager = said.filter(([id]) => id === "mgr-a").map(([, t]) => t).join("\n");
  check("(H3) the manager gets one notice naming every message and the carried input",
    said.filter(([id]) => id === "mgr-a").length === 1 && ["PENDING-0", "FROM-MANAGER", "FROM-PEER", "FROM-OWNER"].every((m) => toManager.includes(m)), toManager.slice(0, 900));
  check("(H3) each with who sent it", /from manager mgr-a/.test(toManager) && /from manager peer/.test(toManager) && /from the owner/.test(toManager), toManager.slice(0, 900));
  check("(H3) and says a later resume will not deliver them", /later resume will not deliver/.test(toManager), toManager.slice(0, 300));
  check("(H3) a sender that is a session is told", said.some(([id, t]) => id === "peer" && t.includes("FROM-PEER") && !t.includes("FROM-OWNER")), said.filter(([id]) => id === "peer"));
  check("(H3) the rows are closed", openRows(world, X.id) === 0, openRows(world, X.id));
  const from = world.host.sent.length;
  await world.svc.resumeWorkerForManager("mgr-a", X.id, { source: "resume_tool" });
  const after = world.host.sent.slice(from).filter(([id]) => id === X.id).map(([, t]) => t).join("\n");
  check("(H3) so a later resume delivers none of them", up(world, X.id) && !/FROM-(MANAGER|PEER|OWNER)/.test(after), after.slice(0, 300));
}
{
  // The notice cannot be stored: nothing is closed and the entry stays, so the next end says it.
  const { world, X } = await waiting();
  world.svc.messageWorker("mgr-a", X.id, "FROM-MANAGER");
  const nudge = world.svc.enqueueSystemNudge.bind(world.svc);
  let fail = 1;
  world.svc.enqueueSystemNudge = (id, text, ctx) => { if (id === "mgr-a" && fail-- > 0) throw new Error("SQLITE_BUSY"); return nudge(id, text, ctx); };
  finishCard(world, X);
  await retry(world);
  check("(H3/atomic) a notice that could not be stored leaves the entry and the rows", !!listed(world, X.id)?.pending.length && openRows(world, X.id) === 1, { entry: listed(world, X.id), rows: openRows(world, X.id) });
  await retry(world);
  check("(H3/atomic) the next pass says it and closes both", !listed(world, X.id) && openRows(world, X.id) === 0 && notices(world, "mgr-a").length === 1, { rows: openRows(world, X.id), notices: notices(world, "mgr-a") });
}

// ── J1: a waiting MANAGER's rows stay open for the next manager; only a worker's are closed and named ──
for (const [how, end] of [
  ["stopped", (world) => world.svc.recordHumanStop("mgr-a", "human_stop")],
  ["finally refused", (world) => world.svc.endDeferredWaitForGood(row(world, "mgr-a"), "its transcript is gone")],
]) {
  const { world, X } = await waiting({ managerUp: false });
  const reports = [1, 2, 3, 4].map((n) => `REPORT-${n}-` + String(n).repeat(3000));
  for (const summary of reports) await world.svc.workerReport(X.id, { status: "progress", summary });
  const open = () => world.db.listUnresolvedQueuedMessagesForWorker("mgr-a").filter((e) => e.detail.text.includes("REPORT-")).length;
  check(`(J1/${how}) precondition: the manager waits, four reports are open for it`, !!listed(world, "mgr-a") && open() === 4, { entry: listed(world, "mgr-a"), open: open() });
  const carried = "CARRIED-" + "z".repeat(9000);
  world.db.setMeta("deferred_resumes", JSON.stringify(JSON.parse(world.db.getMeta("deferred_resumes")).map((e) => (e.sessionId === "mgr-a" ? { ...e, pending: [{ text: carried }] } : e))));
  end(world);
  check(`(J1/${how}) the wait ends and the reports stay open`, !listed(world, "mgr-a") && open() === 4, open());
  const kept = world.db.listEvents("mgr-a").find((e) => e.detail?.undeliveredInput);
  check(`(J1/${how}) the carried input, which has no row, is kept in full`, kept?.detail.undeliveredInput.join("") === carried, kept?.detail.undeliveredInput.join("").length);
  const next = world.svc.startManager("am-a");
  const got = world.queued(next.id);
  await arrives(`(J1/${how}) the next manager gets all four`, () => reports.every((r) => world.queued(next.id).includes(r) || world.db.listUnresolvedQueuedMessagesForWorker(next.id).some((e) => e.detail.text.includes(r))));
}

// ── J2: no other door marks a WAITING session dead for a missing folder, or spends anything on it ──
const stillWaits = (world, id) => !!listed(world, id) && row(world, id).resumability !== "dead" && !up(world, id);
{
  const { world, X } = await waiting();
  fs.rmSync(row(world, X.id).worktreePath, { recursive: true, force: true });
  recordUnexpectedExit(world.db, X.id, false);
  const watcher = new CrashRecoveryWatcher({
    db: world.db, control: world.control, pty: world.host, resume: (id) => { world.svc.resume(id); return true; },
    isWaitingResume: (id) => world.svc.isWaitingResume?.(id),
  });
  await watcher.tick();
  const kinds = world.db.listEventsForWorker(X.id).map((e) => e.kind);
  check("(J2/watcher) no attempt is recorded for a waiting session", !kinds.includes("session_resume_attempt") && stillWaits(world, X.id), kinds);
  let thrown;
  try { await world.svc.resumeForWake(X.id); } catch (e) { thrown = e; }
  check("(J2/wake) the wake is deferred, not dropped, and nothing is marked", thrown?.constructor.name === "WakeDeferredError" && stillWaits(world, X.id), { thrown: thrown?.message, resumability: row(world, X.id).resumability });
  world.restart({ path: "crash" });
  check("(J2/boot) the next boot does not mark it either", stillWaits(world, X.id), { entry: listed(world, X.id), resumability: row(world, X.id).resumability });
}
{
  const { world } = await waiting({ managerUp: false });
  world.db.db.prepare("UPDATE sessions SET cwd = ? WHERE id = 'mgr-a'").run(path.join(world.repo, "not-there"));
  await retry(world);
  check("(J2/manager retry) the retry looks at the folder of a manager too", stillWaits(world, "mgr-a"), { entry: listed(world, "mgr-a"), resumability: row(world, "mgr-a").resumability });
  const no = await refusal(() => world.svc.resume("mgr-a", { allowSuperseded: true }));
  check("(J2/manager by hand) refused, to be tried again, nothing marked", /not there/.test(no) && stillWaits(world, "mgr-a"), { no, resumability: row(world, "mgr-a").resumability });
}
{
  // Parked, and due while the folder cannot be read: the wake is kept, so nothing may say that it is gone.
  const { world, X } = await waiting();
  world.db.appendEvent({ id: randomUUID(), ts: at(), managerSessionId: "mgr-a", workerSessionId: X.id, kind: "worker_parked", detail: {} });
  const undo = deny("EACCES");
  let thrown;
  try { await world.svc.resumeForWake(X.id); } catch (e) { thrown = e; } finally { undo(); }
  // A later notice by the same path: once it is there, one sent before it would be too.
  world.svc.enqueueDurableNudge("mgr-a", "manager", "SENTINEL-AFTER-WAKE");
  await arrives("(J2/parked wake) the later notice", () => world.queued("mgr-a").includes("SENTINEL-AFTER-WAKE"));
  check("(J2/parked wake) deferred, and no notice says the wake is gone", thrown?.constructor.name === "WakeDeferredError" && !world.queued("mgr-a").includes("park-wake-dropped") && !world.db.listUnresolvedQueuedMessagesForWorker("mgr-a").some((e) => e.detail.text.includes("park-wake-dropped")), { thrown: thrown?.message });
}

// ── J9: a stop ends the wait also when the hand-over fails; the retry never brings back what was stopped ──
for (const [who, managerUp] of [["worker", true], ["manager", false]]) {
  for (const writes of ["once", "never"]) {
    const { world, X } = await waiting({ managerUp });
    const id = who === "worker" ? X.id : "mgr-a";
    world.db.setMeta("deferred_resumes", JSON.stringify(JSON.parse(world.db.getMeta("deferred_resumes")).map((e) => (e.sessionId === id ? { ...e, pending: [{ text: "CARRIED-AT-STOP" }] } : e))));
    const nudge = world.svc.enqueueSystemNudge.bind(world.svc);
    const append = world.db.appendEvent.bind(world.db);
    const busy = () => { throw new Error("SQLITE_BUSY"); };
    // The hand-over's own write: the notice for a worker's input, the first event write for a manager's.
    let events = 0;
    if (who === "worker") world.svc.enqueueSystemNudge = (to, text, ctx) => (to === "mgr-a" ? busy() : nudge(to, text, ctx));
    world.db.appendEvent = (e) => (e.kind === "fleet_resume_entry_failed" && (writes === "never" || (who === "manager" && events++ === 0)) ? busy() : append(e));
    world.svc.recordHumanStop(id, "human_stop");
    const kept = world.db.listEvents("").concat(world.db.listEvents(id), world.db.listEvents("mgr-a")).some((e) => e.detail?.undeliveredInput?.includes("CARRIED-AT-STOP"));
    if (writes === "once") check(`(J9/${who}) the wait is over and the input is in an event`, !listed(world, id) && kept, { entry: listed(world, id), kept });
    else check(`(J9/${who}/nothing writes) the input is not dropped`, !!listed(world, id)?.pending.length, listed(world, id));
    await retry(world);
    check(`(J9/${who}/${writes}) the retry does not bring it back`, !up(world, id), { up: up(world, id) });
  }
}

// ── J6: the list cannot be written after the input was handed over: it is not handed over a second time ──
/** The next `times` writes of the waiting list fail. */
const failNextListWrite = (world, times = 1) => {
  const write = world.db.setMeta.bind(world.db);
  let fail = times;
  world.db.setMeta = (key, value) => { if (key === "deferred_resumes" && fail-- > 0) throw new Error("SQLITE_BUSY"); return write(key, value); };
};
{
  const { world, X } = await waiting();
  failNextListWrite(world);
  await retry(world);
  await retry(world);
  check("(J6/resumed) the input lands once and the entry goes", up(world, X.id) && world.queued(X.id).split("PENDING-0").length === 2 && !listed(world, X.id), { copies: world.queued(X.id).split("PENDING-0").length - 1, entry: listed(world, X.id) });
}
{
  const { world, X } = await waiting();
  world.db.appendEvent({ id: randomUUID(), ts: at(), managerSessionId: "mgr-a", workerSessionId: X.id, kind: "worker_parked", detail: {} });
  failNextListWrite(world);
  await retry(world).catch(() => {});
  await retry(world);
  const copies = world.db.listUnresolvedQueuedMessagesForWorker(X.id).filter((e) => e.detail.text.includes("PENDING-0")).length;
  check("(J6/parked) the input is stored once and the entry goes", copies === 1 && !listed(world, X.id), { copies, entry: listed(world, X.id) });
}

// ── J5: "stopped trying" is said again to an owner that was not there the first time ──
{
  const { world, X } = await waiting({ managerUp: false });
  world.db.setMeta("deferred_resumes", JSON.stringify([listed(world, X.id)]));
  managerRow(world, "mgr-new");
  const undo = deny("EACCES");
  world.svc.deferredRetryTiming = { intervalMs: 20, maxTicks: 2 };
  world.svc.startDeferredResumeRetries();
  await arrives("(J5) the retries give up with no manager up", () => world.db.listEvents("").some((e) => e.detail?.gaveUp === true) && world.svc.deferredTimer === null);
  undo();
  world.svc.resume("mgr-new", { allowSuperseded: true });
  await arrives("(J5) the new manager is told that Loom stopped trying", () => world.queued("mgr-new").includes("resume-gave-up"));
}

// ── J7: steering a waiting manager says what it replaced, and that it waits ──
{
  const { world } = await waiting({ managerUp: false });
  const carried = randomUUID();
  world.svc.enqueueSystemNudge("mgr-a", "CARRIED-FOR-MGR", { kind: "warning", rootMsgId: carried });
  world.db.setMeta("deferred_resumes", JSON.stringify(JSON.parse(world.db.getMeta("deferred_resumes")).map((e) => (e.sessionId === "mgr-a" ? { ...e, pending: [{ text: "CARRIED-FOR-MGR", logicalId: carried }] } : e))));
  const open = () => world.db.listUnresolvedQueuedMessagesForWorker("mgr-a").filter((e) => e.detail.text.includes("CARRIED-FOR-MGR")).length;
  check("(J7) precondition: the carried input has an open row too", open() === 1, open());
  world.svc.enqueueSystemNudge("mgr-a", "REPORT-FROM-A-WORKER", { kind: "warning" });
  const reports = () => world.db.listUnresolvedQueuedMessagesForWorker("mgr-a").filter((e) => e.detail.text.includes("REPORT-FROM-A-WORKER")).length;
  const r = world.svc.redirectSessionAsCompanion("mgr-a", "STEER-WHILE-WAITING");
  check("(J7) that row is closed, as a live flush would close it", open() === 0, open());
  check("(J7) what others sent the manager stays open", reports() === 1, reports());
  check("(J7) it waits, nothing was interrupted", r.reason === "resume-waiting" && r.landsAt === "on-resume" && r.queued === true && !r.interrupting, r);
  check("(J7) it says that it replaced carried input", r.carriedReplaced === 1 && r.discarded === 1 && /deferred_input_superseded/.test(r.advisory ?? ""), r);
  const from = world.host.sent.length;
  world.svc.resume("mgr-a", { allowSuperseded: true });
  const got = () => world.host.sent.slice(from).filter(([id]) => id === "mgr-a").map(([, t]) => t).join("\n");
  await arrives("(J7) the steer lands on resume", () => got().includes("STEER-WHILE-WAITING"));
}

// ── J6: equal inputs are skipped only as often as they were really handed over ──
for (const fault of ["the second hand-over fails once", "the list cannot be written once", "the second hand-over fails once and so does the list write"]) {
  const { world, X } = await waiting();
  world.db.setMeta("deferred_resumes", JSON.stringify([{ ...listed(world, X.id), pending: [{ text: "GO-ON-TWIN" }, { text: "GO-ON-TWIN" }] }]));
  if (fault.includes("list")) failNextListWrite(world);
  if (fault.includes("second")) {
    const enqueue = world.host.enqueueStdin.bind(world.host);
    let seen = 0;
    world.host.enqueueStdin = (id, text, ...rest) => { if (text === "GO-ON-TWIN" && ++seen === 2) throw new Error("EPIPE"); return enqueue(id, text, ...rest); };
  }
  await retry(world);
  await retry(world);
  const copies = world.queued(X.id).split("GO-ON-TWIN").length - 1;
  check(`(J6/equal) ${fault}: both are delivered, neither twice`, copies === 2 && !listed(world, X.id), { copies, entry: listed(world, X.id) });
}
{
  // Held behind a usage limit, the list cannot be written, and the limit lifts before the next pass: not handed over a
  // second time.
  const { world, X } = await waiting();
  world.db.db.prepare("UPDATE sessions SET rate_limited_until = ? WHERE id = ?").run(at(3_600_000), X.id);
  world.host.events.isRateLimitParkedAtStart = (id) => world.db.isRateLimitParked(id);
  failNextListWrite(world, 2);
  await retry(world).catch(() => {});
  world.db.db.prepare("UPDATE sessions SET rate_limited_until = NULL WHERE id = ?").run(X.id);
  const written = [];
  const submit = world.host.submit.bind(world.host);
  world.host.submit = (id, text, ...rest) => { if (id === X.id) written.push(text); return submit(id, text, ...rest); };
  world.host.resumeAfterRateLimit(X.id);
  await retry(world);
  const copies = [...written, ...(world.host.live.get(X.id)?.pending ?? []).map((m) => m.text)].join("\n").split("PENDING-0").length - 1;
  check("(J6/limit) the input is held once", copies === 1 && !listed(world, X.id), { copies, entry: listed(world, X.id) });
}

// ── a waiting MANAGER whose folder is gone ends its wait like a worker, and the reason names a folder ──
{
  const { world } = await waiting({ managerUp: false });
  world.db.db.prepare("UPDATE sessions SET cwd = ? WHERE id = 'mgr-a'").run(path.join(world.repo, "not-there"));
  await passes(world);
  const ended = world.db.listEvents("mgr-a").find((e) => e.kind === "fleet_resume_entry_failed" && e.detail.reason);
  check("(J2/manager gone) five looks end its wait: its folder is gone", !listed(world, "mgr-a") && ended?.detail.reason === "its folder is gone", { entry: listed(world, "mgr-a"), reason: ended?.detail.reason });
}

// ── a later boot that meets a waiting session with its folder away lists it, it does not report it failed ──
{
  const { world, X } = await waiting();
  // Still listed, and its row says it ran: the next boot takes it for one the daemon took down and tries it.
  world.db.setProcessState(X.id, "live");
  fs.rmSync(row(world, X.id).worktreePath, { recursive: true, force: true });
  const booted = world.restart({ path: "crash" });
  check("(J2/boot) the boot reports no failed resume for it", !booted.failed.includes(X.id) && !!listed(world, X.id), booted);
}

await finishAndExit(exitCode());
