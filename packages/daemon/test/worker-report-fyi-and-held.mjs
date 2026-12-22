import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 92cb981d — a manager message marked FYI (`worker_message` intent:"fyi") must not gate a worker's `done`
// report or its `park_me`, and a `done` refused for real pending direction is HELD and re-filed once that
// direction drained. In-process against an isolated LOOM_HOME with a fake pty (sibling of
// worker-report-pending-guard.mjs, which pins the unchanged no-FYI behaviour).
//
// Proves:
//   (F1) FYI-only queue: workerReport(done) is ACCEPTED, task → review.
//   (F2) FYI + a real directive: REFUSED; the refusal names the directive text and NOT the FYI text.
//   (F3) parkRefusal: an FYI row + FYI live entry do not read as queued-direction; a directive still does.
//   (H1) a refused done is held (`held:true` on the rejection) and the manager gets a one-line notice.
//   (H2) held + direction still queued → tryFileHeldReport files nothing.
//   (H3) held + direction drained but NO turn since the hold → files nothing.
//   (H4) held + drained + a turn since → files ONE done (task → review), summary carries the held marker,
//        resolution events recorded; a second call files nothing.
//   (H5) the worker AMENDS (files any later worker_report) → the held done is never filed.
//   (H6) a replay refused for another reason is NOT re-held and not retried.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-wfh-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const now = new Date().toISOString();
const db = new Db();

// Live-queue model: entries are {logicalId, kind}. Every durable row id is also "held" in the live queue
// unless a scenario clears it, mirroring the real pty the guards read.
let liveQueue = [];
let hold = false; // true ⇒ the stub models a BUSY recipient: enqueueStdin HOLDS (so a durable queued row is written)
const enqueued = [];
const ptyStub = {
  enqueueStdin(id, text, ...rest) {
    enqueued.push({ id, text, rest });
    return hold ? { delivered: false, queued: true, position: 1, deliveryState: "queued", reason: "held" } : { delivered: true };
  },
  hasPendingLogicalId(_s, id) { return liveQueue.some((m) => m.logicalId === id); },
  pendingAgentCount() { return liveQueue.filter((m) => m.kind === "agent").length; },
  pendingAgentCountExcluding(_s, ex) { return liveQueue.filter((m) => m.kind === "agent" && !ex.has(m.logicalId)).length; },
  isAlive() { return true; }, isBusy() { return false; },
  getComposerDirtyLen() { return 0; },
};
const sessions = new SessionService(db, ptyStub, new OrchestrationControl());
// Plain-dir fixtures have no real branch, so every scenario but the real-git (RG*) ones stamps/replays a STABLE, ok probe.
const stableProbe = async () => ({ tip: "t0", tipOk: true, clean: true });
sessions.probeHeldState = stableProbe;

const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const mk = (tag) => ({
  projId: `wfh-${tag}-proj-${sfx}`, agentId: `wfh-${tag}-ag-${sfx}`, taskId: `wfh-${tag}-task-${sfx}`,
  mgrId: `wfh-${tag}-mgr-${sfx}`, workerId: `wfh-${tag}-wkr-${sfx}`,
  repo: path.join(os.tmpdir(), `loom-wfh-${tag}-repo-${sfx}`),
  worktreePath: path.join(os.tmpdir(), `loom-wfh-${tag}-wt-${sfx}`),
  branch: `loom/${tag}-${sfx}`,
});
function seed(p) {
  fs.mkdirSync(p.repo, { recursive: true });
  fs.mkdirSync(p.worktreePath, { recursive: true }); // exists but not a git repo ⇒ done-precheck fails SAFE to allow
  db.insertProject({ id: p.projId, name: "WFH", repoPath: p.repo, vaultPath: p.repo, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: p.agentId, projectId: p.projId, name: "t", startupPrompt: "", position: 0 });
  db.insertTask({ id: p.taskId, projectId: p.projId, title: "WFH-TASK", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  db.insertSession({ id: p.mgrId, projectId: p.projId, agentId: p.agentId, engineSessionId: null, title: null, cwd: p.repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  db.insertSession({ id: p.workerId, projectId: p.projId, agentId: p.agentId, engineSessionId: null, title: null, cwd: p.worktreePath, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: p.mgrId, taskId: p.taskId, worktreePath: p.worktreePath, branch: p.branch });
}
function queueFromManager(p, { text, fyi = false, resolved = false }) {
  const msgId = randomUUID();
  db.appendEvent({
    id: randomUUID(), ts: now, managerSessionId: p.mgrId, workerSessionId: p.workerId, taskId: p.taskId,
    kind: "session_message_queued", detail: { msgId, rootMsgId: msgId, text, sender: p.mgrId, kind: "agent", ...(fyi ? { fyi: true } : {}) },
  });
  if (resolved) resolve(p, msgId);
  else liveQueue.push({ logicalId: msgId, kind: "agent" });
  return msgId;
}
function resolve(p, msgId) {
  db.appendEvent({ id: randomUUID(), ts: now, managerSessionId: "", workerSessionId: p.workerId, taskId: null, kind: "session_message_delivered", detail: { msgId } });
  liveQueue = liveQueue.filter((m) => m.logicalId !== msgId);
}
const rejected = (p) => db.listEvents(p.mgrId).filter((e) => e.kind === "worker_report_rejected" && e.taskId === p.taskId);
const reports = (p) => db.listEvents(p.mgrId).filter((e) => e.kind === "worker_report" && e.taskId === p.taskId);
const startTurn = (p) => sessions.workerTurnStartedAtMs.set(p.workerId, Date.now() + 60_000);

const F1 = mk("f1"), F2 = mk("f2"), F3 = mk("f3"), H = mk("h"), H5 = mk("h5"), H6 = mk("h6");
const R1 = mk("r1"), R2 = mk("r2"), R3 = mk("r3"), R4 = mk("r4"), RF = mk("rf"), RG1 = mk("rg1"), RG2 = mk("rg2"), RG3 = mk("rg3"), RG4 = mk("rg4"), RG5 = mk("rg5"), RG6 = mk("rg6"), M2 = mk("m2"), FP = mk("fp"), LV = mk("lv"), NT = mk("nt"), NT2 = mk("nt2");
const all = [F1, F2, F3, H, H5, H6, R1, R2, R3, R4, RF, RG1, RG2, RG3, RG4, RG5, RG6, M2, FP, LV, NT, NT2];
const queuedRows = (p) => db.listEvents(p.mgrId).filter((e) => e.kind === "session_message_queued" && e.workerSessionId === p.workerId);
// Hold a done (refused on one directive), drain the directive, and start a later turn: the replay precondition.
async function holdAndDrain(p, summary = "HELD", seeded = false) {
  if (!seeded) seed(p);
  liveQueue = [];
  const id = queueFromManager(p, { text: "[loom:from-manager]\nredo" });
  await sessions.workerReport(p.workerId, { status: "done", summary });
  resolve(p, id);
  startTurn(p);
  return id;
}
const sentTo = (id) => enqueued.filter((m) => m.id === id).map((m) => m.text);

try {
  // (F1) FYI-only ⇒ done accepted
  seed(F1);
  queueFromManager(F1, { text: "[loom:from-manager:fyi]\nnote: CI is slow today", fyi: true });
  const r1 = await sessions.workerReport(F1.workerId, { status: "done", summary: "done with an FYI queued" });
  check("(F1) FYI-only queue does NOT refuse done", r1.reported === true && !r1.refused);
  check("(F1) task moved to review", db.getTask(F1.taskId).columnKey === "review");

  // (F2) FYI + directive ⇒ refused, names only the directive
  seed(F2);
  queueFromManager(F2, { text: "[loom:from-manager:fyi]\nFYI-ONLY-TEXT", fyi: true });
  queueFromManager(F2, { text: "[loom:from-manager]\nREAL-DIRECTIVE-TEXT" });
  const r2 = await sessions.workerReport(F2.workerId, { status: "done", summary: "x" });
  check("(F2) a real directive alongside an FYI still refuses", r2.refused === true);
  check("(F2) refusal names the directive, not the FYI", r2.error.includes("REAL-DIRECTIVE-TEXT") && !r2.error.includes("FYI-ONLY-TEXT"));
  check("(F2) refusal counts 1 instruction", /you have 1 UNRESOLVED/.test(r2.error));

  // (F3) parkRefusal
  seed(F3);
  liveQueue = [];
  queueFromManager(F3, { text: "[loom:from-manager:fyi]\nfyi", fyi: true });
  const wF3 = db.getSession(F3.workerId);
  const pr1 = sessions.parkRefusal(wF3, { ignoreBusy: true });
  check("(F3) FYI-only queue is not 'queued-direction' for park", !pr1 || pr1.reason !== "queued-direction");
  queueFromManager(F3, { text: "[loom:from-manager]\ndirective" });
  const pr2 = sessions.parkRefusal(wF3, { ignoreBusy: true });
  check("(F3) a real directive still blocks park as queued-direction", pr2?.reason === "queued-direction");

  // (H1) held + manager notice
  seed(H);
  liveQueue = [];
  const dId = queueFromManager(H, { text: "[loom:from-manager]\nredo it" });
  enqueued.length = 0;
  const rh = await sessions.workerReport(H.workerId, { status: "done", summary: "HELD-SUMMARY", prUrl: "https://example.test/pr/1" });
  check("(H1) done is refused", rh.refused === true && db.getTask(H.taskId).columnKey === "in_progress");
  check("(H1) the rejection event is held:true and carries the summary", rejected(H).at(-1)?.detail?.held === true && rejected(H).at(-1)?.detail?.summary === "HELD-SUMMARY");
  check("(H1) the manager got a one-line 'report held: 1 queued directive(s)' notice",
    enqueued.some((m) => m.id === H.mgrId && /report held: 1 queued directive\(s\)/.test(m.text)));

  // (H2) still queued ⇒ nothing
  startTurn(H);
  check("(H2) direction still queued ⇒ nothing filed", (await sessions.tryFileHeldReport(H.workerId)) === null && reports(H).length === 0);

  // (H3) drained but no turn since the hold ⇒ nothing
  resolve(H, dId);
  sessions.workerTurnStartedAtMs.delete(H.workerId);
  check("(H3) drained but no turn at all since the hold ⇒ nothing filed", (await sessions.tryFileHeldReport(H.workerId)) === null && reports(H).length === 0);
  // the only recorded turn STARTED BEFORE the hold (the very turn that was refused) must not count either
  sessions.workerTurnStartedAtMs.set(H.workerId, Date.parse(rejected(H).at(-1).ts) - 1000);
  check("(H3) a turn that started BEFORE the hold does not count ⇒ nothing filed", (await sessions.tryFileHeldReport(H.workerId)) === null && reports(H).length === 0);

  // (H4) drained + turn ⇒ filed once
  startTurn(H);
  const out = await sessions.tryFileHeldReport(H.workerId);
  check("(H4) held report auto-filed", out === "filed");
  check("(H4) task moved to review", db.getTask(H.taskId).columnKey === "review");
  const filed = reports(H).at(-1);
  check("(H4) the filed report keeps status/prUrl and marks the summary as held",
    filed?.detail?.status === "done" && filed?.detail?.prUrl === "https://example.test/pr/1" && /^\[held report/.test(filed?.detail?.summary ?? "") && filed.detail.summary.includes("HELD-SUMMARY"));
  check("(H4) resolution events recorded", db.listEvents(H.mgrId).filter((e) => e.kind === "worker_report_held_resolved").map((e) => e.detail.outcome).join(",") === "filing,filed");
  check("(H4) a second call files nothing", (await sessions.tryFileHeldReport(H.workerId)) === null && reports(H).length === 1);

  // (H5) amended by a later report ⇒ never filed
  seed(H5);
  liveQueue = [];
  const d5 = queueFromManager(H5, { text: "[loom:from-manager]\nchange course" });
  await sessions.workerReport(H5.workerId, { status: "done", summary: "stale done" });
  await sessions.workerReport(H5.workerId, { status: "progress", summary: "amended: reworking per direction" });
  resolve(H5, d5);
  startTurn(H5);
  check("(H5) a later worker_report amends the held done ⇒ nothing auto-filed",
    (await sessions.tryFileHeldReport(H5.workerId)) === null && !reports(H5).some((e) => e.detail?.status === "done"));
  check("(H5) task not moved to review", db.getTask(H5.taskId).columnKey !== "review");

  // (H6) replay refused for another reason ⇒ not re-held, not retried
  seed(H6);
  liveQueue = [];
  const d6 = queueFromManager(H6, { text: "[loom:from-manager]\nredo" });
  await sessions.workerReport(H6.workerId, { status: "done", summary: "noChanges claim", noChanges: true });
  resolve(H6, d6);
  startTurn(H6);
  // a NEW directive lands between the drain and the idle edge, so the replay's own guard refuses it
  queueFromManager(H6, { text: "[loom:from-manager]\nnewer" });
  check("(H6) fresh direction queued again ⇒ nothing filed yet", (await sessions.tryFileHeldReport(H6.workerId)) === null);
  const before = rejected(H6).length;
  liveQueue = [];
  for (const e of db.listUnresolvedQueuedMessagesForWorker(H6.workerId)) resolve(H6, e.detail.msgId);
  const o6 = await sessions.tryFileHeldReport(H6.workerId);
  check("(H6) once drained, replay ran exactly once (filed or refused, never re-held)", o6 === "filed" || o6 === "refused");
  check("(H6) no new held:true rejection was created by the replay", rejected(H6).slice(before).every((e) => e.detail?.held !== true));
  check("(H6) a further call does nothing", (await sessions.tryFileHeldReport(H6.workerId)) === null);

  // (R1) M1: the branch tip moved since the hold ⇒ NOT filed; worker AND manager are told
  await holdAndDrain(R1);
  sessions.probeHeldState = async () => ({ tip: "moved-tip", tipOk: true, clean: true });
  enqueued.length = 0;
  check("(R1) tip moved ⇒ not filed", (await sessions.tryFileHeldReport(R1.workerId)) === null && reports(R1).length === 0);
  check("(R1) resolved as skipped (tip moved)", db.listEvents(R1.mgrId).some((e) => e.kind === "worker_report_held_resolved" && e.detail.outcome === "skipped" && /tip moved/.test(e.detail.reason)));
  check("(R1) the worker is told in one line", sentTo(R1.workerId).some((t) => /NOT auto-filed because the branch tip moved; re-report when done/.test(t)));
  check("(R1) the manager is told in one line", sentTo(R1.mgrId).some((t) => /NOT auto-filed \(the branch tip moved\)/.test(t)));
  check("(R1) a second call does nothing (hold closed)", (await sessions.tryFileHeldReport(R1.workerId)) === null);

  // (R2) M1: dirty tree ⇒ NOT filed
  sessions.probeHeldState = stableProbe;
  await holdAndDrain(R2);
  sessions.probeHeldState = async () => ({ tip: "t0", tipOk: true, clean: false });
  enqueued.length = 0;
  check("(R2) dirty tree ⇒ not filed, worker told", (await sessions.tryFileHeldReport(R2.workerId)) === null && reports(R2).length === 0 && sentTo(R2.workerId).some((t) => /working tree is dirty/.test(t)));

  // (R3) rule 3: a worker_redirect after the hold ⇒ NOT filed
  sessions.probeHeldState = stableProbe;
  await holdAndDrain(R3);
  db.appendEvent({ id: randomUUID(), ts: new Date(Date.now() + 5000).toISOString(), managerSessionId: R3.mgrId, workerSessionId: R3.workerId, taskId: R3.taskId, kind: "redirect_worker", detail: { delivered: true } });
  enqueued.length = 0;
  check("(R3) a redirect after the hold ⇒ not filed", (await sessions.tryFileHeldReport(R3.workerId)) === null && reports(R3).length === 0);
  check("(R3) skipped with the redirect reason", db.listEvents(R3.mgrId).some((e) => e.kind === "worker_report_held_resolved" && e.detail.outcome === "skipped" && /redirect/.test(e.detail.reason)));

  // (R4) (f): a directive Loom retired UNDELIVERED (a restart retires a stopped worker's queue) ⇒ NOT filed
  seed(R4);
  liveQueue = [];
  const d4 = queueFromManager(R4, { text: "[loom:from-manager]\nstale direction" });
  await sessions.workerReport(R4.workerId, { status: "done", summary: "held over a directive" });
  db.appendEvent({ id: randomUUID(), ts: now, managerSessionId: "", workerSessionId: R4.workerId, taskId: null, kind: "session_message_delivered", detail: { msgId: d4, reason: "recipient-gone-or-superseded" } });
  liveQueue = [];
  startTurn(R4);
  check("(R4) a directive retired undelivered ⇒ held done NOT replayed over it",
    (await sessions.tryFileHeldReport(R4.workerId)) === null && reports(R4).length === 0
    && db.listEvents(R4.mgrId).some((e) => e.kind === "worker_report_held_resolved" && /retired without being delivered/.test(e.detail.reason ?? "")));

  // (RG) the tip witness against a REAL git repo + worktree (the real probeHeldState, never the stub)
  delete sessions.probeHeldState;
  const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...a], { cwd, stdio: "pipe" }).toString();
  const realGitSeed = (p) => {
    fs.mkdirSync(p.repo, { recursive: true });
    git(p.repo, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(p.repo, "a.txt"), "a\n");
    git(p.repo, "add", "."); git(p.repo, "commit", "-q", "-m", "base");
    seed(p);
    git(p.repo, "worktree", "add", "-q", "-b", p.branch, p.worktreePath);
    fs.writeFileSync(path.join(p.worktreePath, "w.txt"), "w\n");
    git(p.worktreePath, "add", "."); git(p.worktreePath, "commit", "-q", "-m", "work");
  };
  const wtCommit = (p) => { fs.writeFileSync(path.join(p.worktreePath, "moved.txt"), "m\n"); git(p.worktreePath, "add", "."); git(p.worktreePath, "commit", "-q", "-m", "moved"); };
  const skippedWith = (p, re) => db.listEvents(p.mgrId).some((e) => e.kind === "worker_report_held_resolved" && e.detail.outcome === "skipped" && re.test(e.detail.reason ?? ""));
  // (RG1) tip unchanged ⇒ filed (the "nothing moved" control, through a real read on both sides)
  realGitSeed(RG1);
  await holdAndDrain(RG1, "HELD", true);
  const held1 = rejected(RG1).at(-1)?.detail;
  check("(RG1) the real hold stamps a successful tip read and a clean tree", held1?.heldTipOk === true && /^[0-9a-f]{40}$/.test(held1?.heldTip ?? "") && held1?.heldClean === true);
  enqueued.length = 0;
  check("(RG1) real repo, tip unchanged ⇒ filed", (await sessions.tryFileHeldReport(RG1.workerId)) === "filed");
  // (N3) a filed replay tells the worker (the in-flight refusal promises that notice)
  check("(N3) a filed replay sends the worker a [loom:report-held] one-liner", sentTo(RG1.workerId).some((t) => /\[loom:report-held\] your held done was auto-filed/.test(t)));
  // (RG2) tip moved ⇒ skipped
  realGitSeed(RG2);
  await holdAndDrain(RG2, "HELD", true);
  wtCommit(RG2);
  check("(RG2) real repo, tip moved ⇒ not filed, skipped as moved", (await sessions.tryFileHeldReport(RG2.workerId)) === null && reports(RG2).length === 0 && skippedWith(RG2, /tip moved/));
  // (RG3) a failed read at replay ⇒ skipped (never compared equal)
  realGitSeed(RG3);
  await holdAndDrain(RG3, "HELD", true);
  sessions.probeHeldState = async () => ({ tip: null, tipOk: false, clean: true });
  check("(RG3) failed tip read at replay ⇒ skipped, not filed", (await sessions.tryFileHeldReport(RG3.workerId)) === null && reports(RG3).length === 0 && skippedWith(RG3, /could not be verified/));
  // (RG4) BOTH reads failed (the old null==null path) ⇒ skipped
  sessions.probeHeldState = async () => ({ tip: null, tipOk: false, clean: true });
  await holdAndDrain(RG4);
  check("(RG4) hold read failed AND replay read failed ⇒ skipped, not filed", (await sessions.tryFileHeldReport(RG4.workerId)) === null && reports(RG4).length === 0 && skippedWith(RG4, /could not be verified/));
  // (RG5) the real probe on a missing ref is not ok (a plain-dir worker has no branch)
  delete sessions.probeHeldState;
  seed(RG5);
  const missing = await sessions.probeHeldState(db.getSession(RG5.workerId));
  check("(RG5) the real probe reports a missing ref as tipOk:false", missing.tipOk === false && missing.tip === null);
  // (N1) hold stamped on a DIRTY tree ⇒ never auto-filed even when the tree is clean at replay
  sessions.probeHeldState = async () => ({ tip: "t0", tipOk: true, clean: false });
  await holdAndDrain(RG6);
  sessions.probeHeldState = stableProbe;
  check("(N1) held while dirty ⇒ skipped even though clean now", (await sessions.tryFileHeldReport(RG6.workerId)) === null && reports(RG6).length === 0 && skippedWith(RG6, /not clean when the report was held/));
  sessions.probeHeldState = stableProbe;

  // (RF) a held done whose direction was merely DELIVERED (marker without a reason) and nothing moved ⇒ filed (control for R1-R4)
  await holdAndDrain(RF);
  check("(RF) nothing moved + delivered direction ⇒ filed", (await sessions.tryFileHeldReport(RF.workerId)) === "filed");

  // (N2) a directive queued AFTER the hold and retired undelivered (restart) ⇒ NOT filed
  await holdAndDrain(NT2);
  const late = randomUUID();
  db.appendEvent({ id: randomUUID(), ts: new Date(Date.now() + 5000).toISOString(), managerSessionId: NT2.mgrId, workerSessionId: NT2.workerId, taskId: NT2.taskId, kind: "session_message_queued", detail: { msgId: late, rootMsgId: late, text: "[loom:from-manager]\nlate", sender: NT2.mgrId, kind: "agent" } });
  db.appendEvent({ id: randomUUID(), ts: new Date(Date.now() + 6000).toISOString(), managerSessionId: "", workerSessionId: NT2.workerId, taskId: null, kind: "session_message_delivered", detail: { msgId: late, reason: "recipient-gone-or-superseded" } });
  check("(N2) a post-hold directive retired undelivered ⇒ not filed", (await sessions.tryFileHeldReport(NT2.workerId)) === null && reports(NT2).length === 0 && skippedWith(NT2, /retired without being delivered/));

  // (M2) a REFUSED replay is loud: the worker gets the refusal text, the manager a one-liner
  await holdAndDrain(M2);
  const realReport = sessions.workerReport.bind(sessions);
  sessions.workerReport = async () => ({ reported: false, refused: true, error: "worker_report(done) REFUSED — SENTINEL-REFUSAL", deliveryStatus: "dropped" });
  enqueued.length = 0;
  check("(M2) refused replay returns 'refused'", (await sessions.tryFileHeldReport(M2.workerId)) === "refused");
  sessions.workerReport = realReport;
  check("(M2) the refusal text reaches the worker", sentTo(M2.workerId).some((t) => t.includes("SENTINEL-REFUSAL")));
  check("(M2) the manager gets a one-line notice", sentTo(M2.mgrId).some((t) => /was auto-filed but REFUSED/.test(t)));
  check("(M2) the report reminder is re-armed after a refused replay", sessions.workerReportNudgeTimers.has(M2.workerId));
  sessions.clearWorkerReportNudgeTimer(M2.workerId);

  // (FP) a replay (heldReplay:true) must NOT clear an armed reminder; the worker's own report DOES
  seed(FP);
  liveQueue = [];
  queueFromManager(FP, { text: "[loom:from-manager]\npending" });
  sessions.armWorkerReportNudge(FP.workerId);
  const armed = sessions.workerReportNudgeTimers.has(FP.workerId);
  const rFP = await sessions.workerReport(FP.workerId, { status: "done", summary: "replay refused", heldReplay: true });
  check("(FP) armed reminder survives a refused heldReplay", armed && rFP.refused === true && sessions.workerReportNudgeTimers.has(FP.workerId));
  check("(FP) a refused replay is never re-held (no held:true on its rejection)", rejected(FP).every((e) => e.detail?.held !== true));
  await sessions.workerReport(FP.workerId, { status: "progress", summary: "own report" });
  check("(FP) the worker's OWN report still clears the reminder", !sessions.workerReportNudgeTimers.has(FP.workerId));

  // (c) the worker's own report is refused while a replay is in flight
  sessions.heldReplayInFlight.add(FP.workerId);
  const rIn = await sessions.workerReport(FP.workerId, { status: "progress", summary: "racing" });
  sessions.heldReplayInFlight.delete(FP.workerId);
  check("(c) own report refused while a held replay is in flight", rIn.refused === true && /auto-filing your held done/.test(rIn.error));

  // (LV) the live-queue check: a non-FYI directive present ONLY in the live queue (no durable row) blocks the replay
  await holdAndDrain(LV);
  liveQueue = [{ logicalId: "live-only", kind: "agent" }];
  check("(LV) a live-only directive blocks the replay", (await sessions.tryFileHeldReport(LV.workerId)) === null && reports(LV).length === 0);
  liveQueue = [];
  check("(LV) once it is gone the replay files", (await sessions.tryFileHeldReport(LV.workerId)) === "filed");

  // (NT) the manager is told ONCE per episode: a repeat refusal of the same set sends no second notice
  seed(NT);
  liveQueue = [];
  queueFromManager(NT, { text: "[loom:from-manager]\nonce" });
  enqueued.length = 0;
  await sessions.workerReport(NT.workerId, { status: "done", summary: "a1" });
  await sessions.workerReport(NT.workerId, { status: "done", summary: "a2" });
  check("(NT) exactly one 'report held' notice for a repeated refusal", sentTo(NT.mgrId).filter((t) => /report held:/.test(t)).length === 1);
  check("(NT) the refusal itself says the done is HELD and when it files", rejected(NT).length === 2);

  // (RP) FYI through the REAL path: messageWorker → durable row fyi:true → framed [loom:from-manager:fyi]
  hold = true;
  const rpWorker = F3; // any seeded worker with this manager
  enqueued.length = 0;
  const sent = sessions.messageWorker(rpWorker.mgrId, rpWorker.workerId, "just a note", undefined, { fyi: true });
  const fyiRow = queuedRows(rpWorker).find((e) => e.detail.msgId === sent.msgId);
  check("(RP) real path stamps fyi:true on the durable row", fyiRow?.detail?.fyi === true);
  check("(RP) real path frames the text [loom:from-manager:fyi]", fyiRow?.detail?.text.startsWith("[loom:from-manager:fyi]\n") && sentTo(rpWorker.workerId)[0].startsWith("[loom:from-manager:fyi]\n"));
  const plain = sessions.messageWorker(rpWorker.mgrId, rpWorker.workerId, "a directive");
  const plainRow = queuedRows(rpWorker).find((e) => e.detail.msgId === plain.msgId);
  check("(RP) a plain message is NOT fyi and keeps the plain frame", plainRow?.detail?.fyi === undefined && plainRow.detail.text.startsWith("[loom:from-manager]\n"));
  // (b) an FYI may not re-send a directive's root
  let threw = "";
  try { sessions.messageWorker(rpWorker.mgrId, rpWorker.workerId, "sneaky", plain.msgId, { fyi: true }); } catch (e) { threw = e.message; }
  check("(b) intent:fyi + resendOf a directive is refused", /cannot re-send/.test(threw));
  let okResend = true;
  try { sessions.messageWorker(rpWorker.mgrId, rpWorker.workerId, "again", sent.msgId, { fyi: true }); } catch { okResend = false; }
  check("(b) intent:fyi + resendOf an FYI root is allowed", okResend);

  // (CR) fyi is carried across a give-up re-mint
  const beforeCr = queuedRows(rpWorker).length;
  sessions.handleGiveUpExhausted(rpWorker.workerId, "[loom:from-manager:fyi]\nnote", sent.msgId, sent.msgId, 0, rpWorker.mgrId, rpWorker.taskId, "agent", undefined, false, true);
  const remint = queuedRows(rpWorker).slice(beforeCr);
  check("(CR) give-up re-mint keeps fyi:true", remint.length === 1 && remint[0].detail.fyi === true);
  sessions.handleGiveUpExhausted(rpWorker.workerId, "[loom:from-manager]\ndir", plain.msgId, plain.msgId, 0, rpWorker.mgrId, rpWorker.taskId, "agent");
  check("(CR) a non-FYI re-mint stays non-FYI", queuedRows(rpWorker).at(-1).detail.fyi === undefined);

  // (RD) fyi is carried by a redrive's give-up closure (read back from the persisted row)
  enqueued.length = 0;
  sessions.redriveQueuedMessage(fyiRow);
  const rdTail = enqueued.at(-1)?.rest?.at(-1); // EnqueueStdinTail is the last positional arg
  const before2 = queuedRows(rpWorker).length;
  rdTail?.onGiveUpExhausted?.();
  check("(RD) redrive's give-up re-mint keeps fyi:true", queuedRows(rpWorker).slice(before2).some((e) => e.detail.fyi === true));

  // (RC) fyi is carried by a recycle carry onto the successor
  const succ = `wfh-succ-${sfx}`;
  db.insertSession({ id: succ, projectId: F3.projId, agentId: F3.agentId, engineSessionId: null, title: null, cwd: F3.repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: F3.mgrId, taskId: F3.taskId, worktreePath: F3.worktreePath, branch: F3.branch });
  const before3 = db.listEvents(F3.mgrId).filter((e) => e.kind === "session_message_queued" && e.workerSessionId === succ).length;
  sessions.carryPendingToSuccessor(F3.workerId, succ, [], [fyiRow]);
  const carried = db.listEvents(F3.mgrId).filter((e) => e.kind === "session_message_queued" && e.workerSessionId === succ);
  check("(RC) recycle carry keeps fyi:true", carried.length === before3 + 1 && carried.at(-1).detail.fyi === true);
  hold = false;
} finally {
  db.close();
  for (const p of all) {
    try { fs.rmSync(p.worktreePath, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(p.repo, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  fs.rmSync(process.env.LOOM_HOME, { recursive: true, force: true });
}

console.log(failures === 0 ? "\n✅ ALL PASS — FYI messages never gate done/park; a refused done is held and re-filed only after the direction drained, unless amended." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
