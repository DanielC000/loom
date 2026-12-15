import { commitAll } from "./_git-commit.mjs";
import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Crash-orphaned worker recovery test (card 9fc41af5). NO claude, NO live daemon, NO process.exit —
// drives deriveCrashOrphanedWorkers + SessionService.recoverCrashOrphanedWorkers directly, plus the
// FULL boot ORDER index.ts now runs (recoverStaleSessions -> derive -> archive-backstop -> protect ->
// reconcile-GC -> resume), against an isolated LOOM_HOME + real git repos + real engine transcripts.
//
// A genuine daemon CRASH (no restart-intent) used to strand a manager's in-flight workers: they came
// back `exited` + auto-archived with no recovery path, so worker_list went empty and the manager had to
// re-dispatch fresh, losing in-context reasoning. This proves the fix:
//   (1) DERIVE — deriveCrashOrphanedWorkers, over a `recovered` snapshot shaped like recoverStaleSessions'
//       return value, recovers exactly the crash-shaped candidate (exited+resumable+parented+task
//       in_progress) and excludes: archived pre-crash, recycled (has a successor), and a task already on
//       the terminal lane (done/merged).
//   (2) DONE-BUT-UNMERGED — a worker that reported `done` but whose task hasn't landed IS still
//       recovered (reportedState:'done', awaitingReview:true) — recovery ADDS worktree protection +
//       worker_list visibility even
//       though worker_merge/worker_merge_confirm can already merge a dead/archived worker's branch
//       directly (they never check session liveness/archivedAt — only Pass B's worktreeHasWork
//       branch-ahead guard, independent of session state, is what actually keeps the worktree on disk
//       either way).
//   (3) ORDERING — a recovered worker survives BOTH the boot-backstop auto-archive (snapshotAndArchive
//       Recovered runs on every recovered row) AND Pass B worktree-GC (via protectedSessionIds, derived
//       from the SAME pre-archive snapshot), then reappears in its manager's worker_list (archived_at
//       IS NULL) after recoverCrashOrphanedWorkers resumes it for real (a real engine transcript +
//       spawn-stub pty, mirroring session-archive.mjs's resume test) — and an UNPROTECTED control
//       worker's clean worktree IS reclaimed by the same Pass B pass, proving protection (not luck)
//       saved the real one.
//   (4) MANAGER-UNRESUMABLE — when the manager itself can't be resumed, its candidate workers are left
//       untouched (still exited + archived, not half-resumed into an orphan) and counted in `failed`.
//   (5) RATE-LIMIT PARK — a parked (usage-limit) worker or manager is resumed live (so the rate-limit
//       watcher can recover it on its own schedule) but gets NO nudge — mirrors resumeFleetOnBoot's
//       isParked/skippedParked handling; a crash must never force a held turn back into a usage cap.
//   (6) MANAGER-ALL-FAILED — a manager whose EVERY candidate worker individually fails to resume still
//       gets a summary nudge (it was already silently resumed with no other signal a crash happened).
//   (7) MERGE_REJECTED DOES NOT RESOLVE (card db05e657 ruling, OVERTURNS this test's old assertion) — a
//       worker_report(done) followed by a LATER merge_rejected event is STILL awaitingReview:true: a bare
//       merge_rejected is fired by the merge/gate machinery, not by any action directed at the worker, so
//       treating it as "the manager sent the worker back to fix something" assumed a follow-up that may
//       never have been sent. This unifies with worker_list's own projection, which never carved out
//       merge_rejected either (test/worker-reported-state.mjs case (g)).
//   (8) STALE-DEAD-FLAG RACE (the inconsistently-partial-recovery bug): a worker whose `resumability`
//       column was already stamped 'dead' BEFORE this crash — e.g. by liveness.ts's debounced
//       chokidar watcher misreading a transient TOCTOU gap on an UNRELATED session's transcript rewrite
//       during normal operation — but whose OWN transcript is genuinely still on disk right now, IS
//       recovered (the stale flag is re-verified live, not trusted) and its stamp is healed back to
//       'resumable'. A worker whose transcript is ACTUALLY gone right now is still correctly excluded,
//       with the exclusion logged (never silent).
//   (9) SOLO MANAGER — a manager whose entire worker set is legitimately excluded (e.g. every worker's
//       task already landed) has no entry in the derived worker candidates at all, yet it was just as
//       much a live/starting victim of the crash as any manager that kept a worker — it still gets ONE
//       independent resume attempt (deriveCrashOrphanedManagers + recoverCrashOrphanedWorkers's
//       `soloManagerIds`). Post-c9e51581, that zero-worker-candidate manager also has ZERO wake stake
//       (its default 'watching' idle-nudge policy is already covered by the active idle-watcher) and now
//       resumes SILENTLY rather than the old unconditional plain nudge. When a resume attempt genuinely
//       fails (engine id set, transcript genuinely missing — 9b), the real thrown reason is logged
//       (not silently swallowed into a bare boolean). deriveCrashOrphanedManagers mirrors the WORKER
//       path's own guards exactly: a manager already archived pre-crash (9c), superseded by a recycle
//       successor (9d), or never having captured an engine id at all (9e, structurally unresumable —
//       excluded up front rather than attempted-and-failed) is never resurrected. A `platform`-role solo
//       session is derived + attempted identically to `manager` (9f) — and, now that platform sessions get
//       the SAME IdleWatcher coverage a manager does (card 98b3725c), it resumes SILENTLY too under the
//       same zero-stake classification, no more role-based unconditional nudge — and a PARKED solo manager
//       is resumed live but withheld its summary nudge, honoring the usage hold (9g).
//   (11) STAKE-AWARE SILENCING (card c9e51581, Path B extension of 61cc91c6) — the full silent-vs-full
//       matrix on a clean, dedicated project (no incidental board noise): a genuinely stakeless solo
//       manager resumes silently; a manager with a recovered OR failed crash-orphaned worker candidate,
//       a stranded board, or an unconsumed answered question all still get the full summary nudge.
//   (16) PARKED-KICKOFF ESCALATION ON THE CRASH PATH (card 7970db77) — b03e636c's
//       `escalateParkedKickoffAtBoot` used to bail on a tasked worker; this card widened it (and this
//       per-worker call site) because `tickIdleWorkers` never actually covered the race (see
//       kickoff-confirm-boot-rearm.mjs's own header for the full reachability finding). A tasked worker
//       holding an unresolved `origin:"kickoff"` parked chain now escalates exactly once with NO
//       continuation nudge (16a); a tasked sibling with no marker is unaffected (16b); every
//       discriminator (persisted busy, unit-checked only — (16c), since recoverStaleSessions() always
//       zeroes it before this real path ever runs; the pre-flip captured busy map now keyed by the
//       WORKER's own id, the genuinely representative crash-path busy check (16d); queued pending
//       direction (16e); any worker_report (16f); a non-empty transcript (16g)) stands the escalation
//       down through the REAL recoverCrashOrphanedWorkers (16d-16g); and two
//       simulated crashes in a row never double-fire (16h).
// Run: 1) build daemon, 2) node test/crash-orphaned-workers.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-cow-home-${Date.now()}-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });

// @decision 668bc52c — sandbox HOME/USERPROFILE to a managed temp dir BEFORE importing dist; this test
// writes real transcript fixtures via engineTranscriptPath() below, which must never land under the
// real os.homedir().
const sandboxHome = path.join(os.tmpdir(), `loom-cow-sbhome-${Date.now()}-${process.pid}`);
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE
process.env.HOME = sandboxHome;        // POSIX: os.homedir() reads HOME
// @decision a92a0913 — also delete an ambient CLAUDE_CONFIG_DIR: claudeConfigHome() reads it ahead of
// os.homedir(), so an inherited value would bypass the HOME/USERPROFILE override above entirely.
delete process.env.CLAUDE_CONFIG_DIR;

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { deriveCrashOrphanedWorkers, deriveCrashOrphanedManagers } = await import("../dist/orchestration/crash-orphaned-workers.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { snapshotAndArchiveRecovered } = await import("../dist/sessions/boot-backstop.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { RESUME_NUDGE_TAIL, buildBlockedResumeNudgeBody, RESTART_ORIGIN_UNKNOWN, RESTART_ORIGIN_AGENT } = await import("../dist/orchestration/resume-nudge.js");

// Capture console.log/warn (the exclusion + resume-failure reasons are logged, never silent) — restore
// the real functions in `finally` so genuine test output still shows.
const logs = [];
const warns = [];
const realLog = console.log;
const realWarn = console.warn;
console.log = (...a) => { logs.push(a.join(" ")); realLog(...a); };
console.warn = (...a) => { warns.push(a.join(" ")); realWarn(...a); };

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=cow@loom -c user.name=cow";
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

// Claude-free pty stub with a real (no-op) spawn — so a REAL sessions.resume() (not a stubbed resumeOne)
// can run to completion, exactly like session-archive.mjs's C section. isAlive tracks a set we flip
// after `spawn` so a resumed session's subsequent isAlive() reads true (mirrors the real PtyHost).
class PtyStub {
  constructor() { this.q = new Map(); this.spawns = []; this.aliveIds = new Set(); }
  isAlive(id) { return this.aliveIds.has(id); }
  spawn(opts) { this.spawns.push(opts); this.aliveIds.add(opts.sessionId); }
  enqueueStdin(id, text) { const a = this.q.get(id) ?? []; a.push(text); this.q.set(id, a); return { delivered: false, position: a.length }; }
  getPending(id) { return [...(this.q.get(id) ?? [])]; }
  waitForMcpSeen() { return Promise.resolve(true); } // card df5e37e7 — see mcp-ready-gate.mjs for the primitive's own timing
}
// Card df5e37e7: recoverCrashOrphanedWorkers now defers its manager/worker continuation nudge behind
// PtyHost.waitForMcpSeen (see sessions/service.ts's deferredNudge/enqueueNudge) — a real async hop even
// off an already-resolved promise. Every `recoverCrashOrphanedWorkers(...)` call below is followed by
// `await flush()` so the deferred nudge's microtask chain settles before the next getPending() assertion.
const flush = () => new Promise((r) => setTimeout(r, 0));

const db = new Db();
const pty = new PtyStub();
const sessions = new SessionService(db, pty, new OrchestrationControl());

const mkProject = (id, repo) => db.insertProject({ id, name: id, repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
const mkAgent = (id, projId) => db.insertAgent({ id, projectId: projId, name: "t", startupPrompt: "", position: 0 });
const mkTask = (id, projId, columnKey) => { db.insertTask({ id, projectId: projId, title: id, body: "", columnKey: columnKey ?? "in_progress", position: 1, createdAt: now, updatedAt: now }); return id; };
function mkSession(o) {
  db.insertSession({
    id: o.id, projectId: o.projId, agentId: o.agentId, engineSessionId: o.engineSessionId ?? `eng-${o.id}`,
    title: null, cwd: o.cwd ?? os.tmpdir(), processState: o.processState ?? "live", resumability: o.resumability ?? "resumable",
    busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: o.role ?? null, parentSessionId: o.parentSessionId ?? null,
    taskId: o.taskId ?? null, worktreePath: o.worktreePath ?? null, branch: o.branch ?? null,
  });
  if (o.recycledFrom) db.setOrchestration(o.id, { recycledFrom: o.recycledFrom });
  if (o.archived) db.archiveSession(o.id);
  return db.getSession(o.id);
}
const writeTranscript = (cwd, engineId) => {
  const tFile = engineTranscriptPath(cwd, engineId);
  fs.mkdirSync(path.dirname(tFile), { recursive: true });
  fs.writeFileSync(tFile, JSON.stringify({ type: "user", message: { content: "seed" } }) + "\n");
  return path.dirname(tFile);
};

const repoRoots = [];
const transcriptDirs = [];
try {
  const P = { proj: `cow-proj-${sfx}` }; P.agent = `cow-ag-${sfx}`;
  mkProject(P.proj, "/tmp/cow"); mkAgent(P.agent, P.proj);

  // ============================ (1) DERIVE — the recovery predicate ============================
  const t1 = mkTask(`cow-t1-${sfx}`, P.proj);            // in_progress — the recoverable case
  const tDone = mkTask(`cow-tdone-${sfx}`, P.proj, "done"); // terminal lane — genuinely finished
  const t3 = mkTask(`cow-t3-${sfx}`, P.proj);            // in_progress, for the recycled-superseded case
  const t4 = mkTask(`cow-t4-${sfx}`, P.proj);            // in_progress, for the archived-pre-crash case
  const t5 = mkTask(`cow-t5-${sfx}`, P.proj);            // in_progress, for the done-but-unmerged case

  const id = {
    mgr: `cow-mgr-${sfx}`, deadMgr: `cow-deadmgr-${sfx}`,
    ok: `cow-wkr-ok-${sfx}`, landed: `cow-wkr-landed-${sfx}`, recycled: `cow-wkr-recycled-${sfx}`,
    successor: `cow-wkr-successor-${sfx}`, archivedPre: `cow-wkr-archpre-${sfx}`,
    doneUnmerged: `cow-wkr-doneunmerged-${sfx}`, orphanMgr: `cow-wkr-orphanmgr-${sfx}`,
  };
  mkSession({ id: id.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id.deadMgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live", resumability: "dead" });

  // The crash-shaped recoverable candidate: exited + resumable + parented + task in_progress.
  mkSession({ id: id.ok, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id.mgr, taskId: t1, processState: "live" });
  // A landed task (terminal lane) — genuinely finished, must NOT be resurrected.
  mkSession({ id: id.landed, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id.mgr, taskId: tDone, processState: "live" });
  // Recycled: a successor row points back at it via recycled_from — its successor owns the work.
  mkSession({ id: id.recycled, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id.mgr, taskId: t3, processState: "live" });
  mkSession({ id: id.successor, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id.mgr, taskId: t3, processState: "live", recycledFrom: id.recycled });
  // Already archived BEFORE the crash — not this crash's doing.
  mkSession({ id: id.archivedPre, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id.mgr, taskId: t4, processState: "live", archived: true });
  // Reported `done` but the task hasn't landed (crashed between report and merge) — MUST be recovered.
  mkSession({ id: id.doneUnmerged, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id.mgr, taskId: t5, processState: "live" });
  db.appendEvent({ id: `evt-${sfx}-1`, ts: now, managerSessionId: id.mgr, workerSessionId: id.doneUnmerged, taskId: t5, kind: "worker_report", detail: { status: "done" } });

  // Simulate recoverStaleSessions()'s return shape: exactly the rows that were live/starting at crash time.
  const recovered = [id.ok, id.landed, id.recycled, id.successor, id.archivedPre, id.doneUnmerged, id.mgr, id.deadMgr]
    .map((sid) => db.getSession(sid));

  const derived = deriveCrashOrphanedWorkers(db, recovered);
  const byId = new Map(derived.map((c) => [c.workerSessionId, c]));

  check("(1) recovers the crash-shaped candidate (exited+resumable+parented+task in_progress)", byId.has(id.ok));
  check("(1) EXCLUDES a worker whose task already landed on the terminal lane", !byId.has(id.landed));
  check("(1) EXCLUDES a recycled/superseded worker (has a successor)", !byId.has(id.recycled));
  check("(1) does NOT exclude the successor itself merely for existing", byId.has(id.successor));
  check("(1) EXCLUDES a worker already archived BEFORE the crash", !byId.has(id.archivedPre));
  check("(1) candidate count is exactly 3 (ok, successor, doneUnmerged)", derived.length === 3);

  // ============================ (2) DONE-BUT-UNMERGED — recovered, not nudged-to-continue ==========
  check("(2) a done-but-unmerged worker IS recovered (reportedState:'done', awaitingReview:true)", byId.get(id.doneUnmerged)?.reportedState === "done" && byId.get(id.doneUnmerged)?.awaitingReview === true);
  check("(2) the crash-shaped OK worker (never reported) has no reportedState/awaitingReview", byId.get(id.ok)?.reportedState === null && byId.get(id.ok)?.awaitingReview === false);

  // ============================ (3) ORDERING — survives archive + Pass B GC, reappears in worker_list ===
  // A REAL repo + REAL engine transcripts for the manager and worker, so recoverCrashOrphanedWorkers can
  // run a REAL sessions.resume() (not a stubbed resumeOne) to completion — proving the actual production
  // mechanism un-archives + re-lives the worker, not just a test double standing in for it.
  const repo = path.join(os.tmpdir(), `loom-cow-repo-${sfx}`);
  repoRoots.push(repo);
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# cow\n");
  execSync(`git init -q`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);
  const realProjId = `cow-realproj-${sfx}`;
  const realAgentId = `cow-realag-${sfx}`;
  mkProject(realProjId, repo); mkAgent(realAgentId, realProjId);
  const realMgrId = `cow-realmgr-${sfx}`;
  const realMgrEng = `eng-${realMgrId}`;
  mkSession({ id: realMgrId, projId: realProjId, agentId: realAgentId, role: "manager", processState: "live", cwd: repo, engineSessionId: realMgrEng });
  transcriptDirs.push(writeTranscript(repo, realMgrEng));

  const realTaskId = mkTask(`cow-realtask-${sfx}`, realProjId); // must stay OPEN: crash recovery only resumes a worker whose card is non-terminal
  const wt = await createWorktree(repo, realProjId, realTaskId);
  const realWorkerId = `cow-realworker-${sfx}`;
  const realWorkerEng = `eng-${realWorkerId}`;
  mkSession({ id: realWorkerId, projId: realProjId, agentId: realAgentId, role: "worker", parentSessionId: realMgrId, taskId: realTaskId, worktreePath: wt.worktreePath, branch: wt.branch, cwd: wt.worktreePath, processState: "live", engineSessionId: realWorkerEng });
  transcriptDirs.push(writeTranscript(wt.worktreePath, realWorkerEng));

  const recovered3 = [db.getSession(realMgrId), db.getSession(realWorkerId)];
  const derived3 = deriveCrashOrphanedWorkers(db, recovered3);
  check("(3-pre) the real worker's worktree exists before boot-reconcile", fs.existsSync(wt.worktreePath));
  check("(3) derive recovers the real worker too", derived3.some((c) => c.workerSessionId === realWorkerId));

  // Mirror index.ts's ACTUAL boot order: recover-stale (already simulated above) -> derive (done) ->
  // archive backstop -> protect -> reconcile GC -> resume action.
  snapshotAndArchiveRecovered(db, recovered3); // stamps archived_at on both rows, exactly like boot does
  check("(3) archive backstop DID archive the real worker (proves the guard reads the PRE-archive snapshot, not a re-query)",
    db.getSession(realWorkerId)?.archivedAt != null);

  const protectedIds = new Set();
  for (const c of derived3) { protectedIds.add(c.workerSessionId); protectedIds.add(c.managerSessionId); }
  const rProt = await sessions.reconcileOrchestrationOnBoot(protectedIds);
  check("(3) protected reconcile touched no worktree (0 pruned)", rProt.worktreesPruned === 0);
  check("(3) the worktree SURVIVES Pass B GC under protection", fs.existsSync(wt.worktreePath));

  const result3 = sessions.recoverCrashOrphanedWorkers(derived3);
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(3) recoverCrashOrphanedWorkers resumed both the manager and the worker (REAL resume(), no stub)",
    result3.resumed.includes(realWorkerId) && result3.failed.length === 0);
  check("(3) the worker REAPPEARS in its manager's worker_list (archived_at cleared)",
    db.listWorkers(realMgrId).some((w) => w.id === realWorkerId));
  check("(3) the worker got the 'continue your task' nudge", pty.getPending(realWorkerId).some((m) => m.includes("[loom:crash-recovered]") && /continue your assigned task/i.test(m)));
  check("(3) the manager got the summary nudge naming the recovered count", pty.getPending(realMgrId).some((m) => m.includes("[loom:crash-recovered]") && m.includes("1 of your")));
  // Card 0c90ebe4 negative control: a manager that DOES resume successfully must emit ZERO
  // `manager_crash_resume_failed` events — proves the new event is gated on the actual resume failure,
  // not fired unconditionally on every crash-recovered manager.
  check("(3) a manager whose resume SUCCEEDS emits no manager_crash_resume_failed event",
    db.listEvents(realMgrId).filter((ev) => ev.kind === "manager_crash_resume_failed").length === 0);

  // Control: a SEPARATE, unprotected, exited worker with a clean (0-ahead) worktree IS reclaimed by the
  // SAME Pass B pass — proving PROTECTION (not luck) is what saved the real worker above.
  const repo2 = path.join(os.tmpdir(), `loom-cow-repo2-${sfx}`);
  repoRoots.push(repo2);
  fs.mkdirSync(repo2, { recursive: true });
  fs.writeFileSync(path.join(repo2, "README.md"), "# cow2\n");
  execSync(`git init -q`, { cwd: repo2 });
  commitAll(repo2, "init", GIT_ID);
  const realProjId2 = `cow-realproj2-${sfx}`;
  mkProject(realProjId2, repo2); mkAgent(`cow-realag2-${sfx}`, realProjId2);
  // TERMINAL card: boot Pass B keeps an OPEN-card worktree by policy, so only a done card makes this control reclaimable.
  const realTaskId2 = mkTask(`cow-realtask2-${sfx}`, realProjId2, "done");
  const wt2 = await createWorktree(repo2, realProjId2, realTaskId2);
  const ctrlWorkerId = `cow-ctrlworker-${sfx}`;
  mkSession({ id: ctrlWorkerId, projId: realProjId2, agentId: `cow-realag2-${sfx}`, role: "worker", parentSessionId: realMgrId, taskId: realTaskId2, worktreePath: wt2.worktreePath, branch: wt2.branch, cwd: wt2.worktreePath, processState: "exited" });
  await sessions.reconcileOrchestrationOnBoot(); // NO protection for this one
  check("(3-control) an unprotected clean-tree exited worker's worktree IS reclaimed (proves protection, not luck)", !fs.existsSync(wt2.worktreePath));

  // ============================ (4) MANAGER-UNRESUMABLE — leave the worker untouched ==============
  const t6 = mkTask(`cow-t6-${sfx}`, P.proj);
  const orphanEng = `eng-${id.orphanMgr}`;
  mkSession({ id: id.orphanMgr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id.deadMgr, taskId: t6, processState: "live", engineSessionId: orphanEng });
  // Capture the PRE-archive snapshot first (the real boot order: recoverStaleSessions' return value is
  // read before the archive backstop stamps archived_at), derive from THAT, then run the archive
  // backstop — so the row's resting state going into recoverCrashOrphanedWorkers is exited + archived,
  // exactly like a real post-crash row.
  const orphanPreArchive = db.getSession(id.orphanMgr);
  db.setProcessState(id.orphanMgr, "exited"); // recoverStaleSessions equivalent
  const derived4 = deriveCrashOrphanedWorkers(db, [orphanPreArchive, db.getSession(id.deadMgr)]);
  check("(4-pre) the orphaned worker (dead manager) IS a derived candidate", derived4.some((c) => c.workerSessionId === id.orphanMgr));
  snapshotAndArchiveRecovered(db, [orphanPreArchive]); // archive backstop
  check("(4-pre) the orphaned worker is exited + archived, exactly like a real post-crash row",
    db.getSession(id.orphanMgr).processState === "exited" && db.getSession(id.orphanMgr).archivedAt != null);

  const resumeOne4 = (sid) => sid !== id.deadMgr; // the manager's own resume() would throw (resumability:dead)
  const result4 = sessions.recoverCrashOrphanedWorkers(derived4, { resumeOne: resumeOne4 });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(4) a worker whose manager can't be resumed is NOT in `resumed`", !result4.resumed.includes(id.orphanMgr));
  check("(4) it IS counted in `failed`", result4.failed.includes(id.orphanMgr));
  check("(4) it received NO nudge (left untouched, not half-resumed)", pty.getPending(id.orphanMgr).length === 0);
  check("(4) the worker row is left in its clean exited+archived state (never touched)",
    db.getSession(id.orphanMgr).processState === "exited" && db.getSession(id.orphanMgr).archivedAt != null);
  // Card 0c90ebe4: the (9b) detail-shape check above uses a ZERO-worker solo manager (vacuously true for
  // the `workers[]` mapping); this manager has a REAL stranded candidate worker (id.orphanMgr, task t6),
  // so this is the check that can actually catch a broken per-worker field mapping.
  const events4 = db.listEvents(id.deadMgr).filter((ev) => ev.kind === "manager_crash_resume_failed");
  check("(4) a durable event is filed under the manager, naming its 1 stranded worker + task",
    events4.length === 1 && events4[0].detail?.workerCount === 1 &&
    Array.isArray(events4[0].detail?.workers) && events4[0].detail.workers.length === 1 &&
    events4[0].detail.workers[0].workerSessionId === id.orphanMgr &&
    events4[0].detail.workers[0].taskId === t6);

  // ============================ (5) RATE-LIMIT PARK — resumed live, but no nudge (honor the hold) =====
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const id5 = { mgr: `cow-mgr5-${sfx}`, wkrParked: `cow-wkr5-parked-${sfx}`, wkrOk: `cow-wkr5-ok-${sfx}` };
  const t5b = mkTask(`cow-t5b-${sfx}`, P.proj);
  const t5c = mkTask(`cow-t5c-${sfx}`, P.proj);
  mkSession({ id: id5.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "exited" });
  mkSession({ id: id5.wkrParked, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id5.mgr, taskId: t5b, processState: "exited" });
  db.setRateLimitedUntil(id5.wkrParked, future, "usage limit — parked");
  mkSession({ id: id5.wkrOk, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id5.mgr, taskId: t5c, processState: "exited" });
  const derived5 = deriveCrashOrphanedWorkers(db, [db.getSession(id5.mgr), db.getSession(id5.wkrParked), db.getSession(id5.wkrOk)]);
  const result5 = sessions.recoverCrashOrphanedWorkers(derived5, { resumeOne: () => true });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(5) the parked worker IS resumed (in `resumed`)", result5.resumed.includes(id5.wkrParked));
  check("(5) the parked worker is reported in `skippedParked`", result5.skippedParked.includes(id5.wkrParked));
  check("(5) the parked worker received NO continue-nudge (park honored)", pty.getPending(id5.wkrParked).length === 0);
  check("(5) the NON-parked sibling worker DID get its continue-nudge", pty.getPending(id5.wkrOk).some((m) => m.includes("[loom:crash-recovered]")));
  check("(5) the manager (not itself parked) still got a summary nudge", pty.getPending(id5.mgr).some((m) => m.includes("[loom:crash-recovered]")));

  // A PARKED manager gets no summary nudge either, even though its non-parked worker still gets resumed
  // + nudged individually.
  const id5b = { mgr: `cow-mgr5b-${sfx}`, wkr: `cow-wkr5b-${sfx}` };
  const t5d = mkTask(`cow-t5d-${sfx}`, P.proj);
  mkSession({ id: id5b.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "exited" });
  db.setRateLimitedUntil(id5b.mgr, future, "usage limit — parked");
  mkSession({ id: id5b.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id5b.mgr, taskId: t5d, processState: "exited" });
  const derived5b = deriveCrashOrphanedWorkers(db, [db.getSession(id5b.mgr), db.getSession(id5b.wkr)]);
  sessions.recoverCrashOrphanedWorkers(derived5b, { resumeOne: () => true });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(5) a PARKED manager gets NO summary nudge", pty.getPending(id5b.mgr).length === 0);
  check("(5) its non-parked worker still gets resumed + nudged", pty.getPending(id5b.wkr).some((m) => m.includes("[loom:crash-recovered]")));
  // Card 55d40cfd negative control: a parked manager whose every worker resumed cleanly must emit ZERO
  // `parked_manager_workers_unresumed` events — proves the new event is gated on an actual per-worker
  // resume failure, never fired unconditionally just because the manager was parked.
  check("(5) a parked manager with NO failed workers emits no parked_manager_workers_unresumed event",
    db.listEvents(id5b.mgr).filter((ev) => ev.kind === "parked_manager_workers_unresumed").length === 0);

  // Card 55d40cfd (F2): a PARKED manager whose summary nudge is skipped must still durably record any of
  // its workers that failed to resume — the gap this card closes. One worker resumes fine, the other's
  // resumeOne fails with a real (allowlisted) reason.
  const id5c = { mgr: `cow-mgr5c-${sfx}`, wkrOk: `cow-wkr5c-ok-${sfx}`, wkrFail: `cow-wkr5c-fail-${sfx}` };
  const t5e = mkTask(`cow-t5e-${sfx}`, P.proj);
  const t5f = mkTask(`cow-t5f-${sfx}`, P.proj);
  mkSession({ id: id5c.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "exited" });
  db.setRateLimitedUntil(id5c.mgr, future, "usage limit — parked");
  mkSession({ id: id5c.wkrOk, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id5c.mgr, taskId: t5e, processState: "exited" });
  mkSession({ id: id5c.wkrFail, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id5c.mgr, taskId: t5f, processState: "exited" });
  const derived5c = deriveCrashOrphanedWorkers(db, [db.getSession(id5c.mgr), db.getSession(id5c.wkrOk), db.getSession(id5c.wkrFail)]);
  const resumeOne5c = (sid) => sid === id5c.wkrFail ? { ok: false, reason: "session has no engine id to resume" } : true;
  const result5c = sessions.recoverCrashOrphanedWorkers(derived5c, { resumeOne: resumeOne5c });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(5c) the parked manager itself still resumed (not in `failed`)", !result5c.failed.includes(id5c.mgr));
  check("(5c) the ok worker resumed", result5c.resumed.includes(id5c.wkrOk));
  check("(5c) the failing worker IS in `failed`", result5c.failed.includes(id5c.wkrFail));
  check("(5c) the parked manager still gets NO summary nudge", pty.getPending(id5c.mgr).length === 0);
  check("(5c) the failing worker gets no nudge either (never half-resumed)", pty.getPending(id5c.wkrFail).length === 0);
  const events5c = db.listEvents(id5c.mgr).filter((ev) => ev.kind === "parked_manager_workers_unresumed");
  check("(5c) a durable parked_manager_workers_unresumed event is filed under the manager, naming its 1 unresumed worker + task + reason",
    events5c.length === 1 && events5c[0].detail?.workerCount === 1 &&
    Array.isArray(events5c[0].detail?.workers) && events5c[0].detail.workers.length === 1 &&
    events5c[0].detail.workers[0].workerSessionId === id5c.wkrFail &&
    events5c[0].detail.workers[0].taskId === t5f &&
    events5c[0].detail.workers[0].reason === "session has no engine id to resume");
  check("(5c) the ok worker is NOT included in the unresumed event's workers list", !events5c[0].detail.workers.some((w) => w.workerSessionId === id5c.wkrOk));

  // ============================ (6) MANAGER-ALL-FAILED — still gets a summary nudge =================
  const id6 = { mgr: `cow-mgr6-${sfx}`, wkrA: `cow-wkr6a-${sfx}`, wkrB: `cow-wkr6b-${sfx}` };
  const t6a = mkTask(`cow-t6a-${sfx}`, P.proj);
  const t6b = mkTask(`cow-t6b-${sfx}`, P.proj);
  mkSession({ id: id6.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "exited" });
  mkSession({ id: id6.wkrA, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id6.mgr, taskId: t6a, processState: "exited" });
  mkSession({ id: id6.wkrB, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id6.mgr, taskId: t6b, processState: "exited" });
  const derived6 = deriveCrashOrphanedWorkers(db, [db.getSession(id6.mgr), db.getSession(id6.wkrA), db.getSession(id6.wkrB)]);
  const resumeOne6 = (sid) => sid === id6.mgr; // the manager resumes; EVERY worker individually fails
  const result6 = sessions.recoverCrashOrphanedWorkers(derived6, { resumeOne: resumeOne6 });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(6) both workers land in `failed` (all individually unresumable)", result6.failed.includes(id6.wkrA) && result6.failed.includes(id6.wkrB));
  check("(6) the manager STILL gets a summary nudge even though recoveredCount is 0",
    pty.getPending(id6.mgr).some((m) => m.includes("[loom:crash-recovered]") && /none of your 2/i.test(m)));

  // ============================ (7) MERGE_REJECTED DOES NOT RESOLVE — card db05e657 ruling ============
  const id7 = { mgr: `cow-mgr7-${sfx}`, wkr: `cow-wkr7-${sfx}` };
  const t7 = mkTask(`cow-t7-${sfx}`, P.proj);
  mkSession({ id: id7.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id7.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id7.mgr, taskId: t7, processState: "live" });
  db.appendEvent({ id: `evt-${sfx}-7a`, ts: now, managerSessionId: id7.mgr, workerSessionId: id7.wkr, taskId: t7, kind: "worker_report", detail: { status: "done" } });
  db.appendEvent({ id: `evt-${sfx}-7b`, ts: now, managerSessionId: id7.mgr, workerSessionId: id7.wkr, taskId: t7, kind: "merge_rejected", detail: { reason: "gate" } });
  const derived7 = deriveCrashOrphanedWorkers(db, [db.getSession(id7.mgr), db.getSession(id7.wkr)]);
  const c7 = derived7.find((c) => c.workerSessionId === id7.wkr);
  check("(7) THE OVERTURNED ASSERTION, corrected: a bare merge_rejected does NOT resolve awaitingReview — matches worker_list's own projection for the identical shape (test/worker-reported-state.mjs case (g))", c7?.reportedState === "done" && c7?.awaitingReview === true);
  sessions.recoverCrashOrphanedWorkers(derived7, { resumeOne: () => true });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(7) it does NOT get the continue-your-task nudge — it's genuinely still awaiting review, not mid-fix",
    !pty.getPending(id7.wkr).some((m) => m.includes("[loom:crash-recovered]") && /continue your assigned task/i.test(m)));
  check("(7) the manager's summary nudge DOES announce it as awaiting review/merge",
    pty.getPending(id7.mgr).some((m) => m.includes("[loom:crash-recovered]") && /awaiting your review\/merge/i.test(m)));

  // ============================ (8) STALE-DEAD-FLAG RACE — re-verified live, not trusted ==============
  const id8 = { mgr: `cow-mgr8-${sfx}`, staleDead: `cow-wkr8-staledead-${sfx}`, genuinelyDead: `cow-wkr8-gendead-${sfx}` };
  const t8a = mkTask(`cow-t8a-${sfx}`, P.proj);
  const t8b = mkTask(`cow-t8b-${sfx}`, P.proj);
  mkSession({ id: id8.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });

  // A worker's `resumability` column is already 'dead' — simulating liveness.ts's watcher having
  // falsely stamped it during a transient TOCTOU race on an UNRELATED session's transcript rewrite — but
  // its OWN transcript file genuinely EXISTS on disk right now.
  const cwd8a = path.join(os.tmpdir(), `loom-cow-cwd8a-${sfx}`);
  const eng8a = `eng-${id8.staleDead}`;
  mkSession({ id: id8.staleDead, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id8.mgr, taskId: t8a, processState: "live", cwd: cwd8a, engineSessionId: eng8a, resumability: "dead" });
  transcriptDirs.push(writeTranscript(cwd8a, eng8a));

  // A SIBLING worker ALSO flagged 'dead' whose transcript is GENUINELY gone right now — re-verification
  // must confirm the flag rather than blanket-heal every dead-flagged row.
  const cwd8b = path.join(os.tmpdir(), `loom-cow-cwd8b-${sfx}`);
  const eng8b = `eng-${id8.genuinelyDead}`;
  mkSession({ id: id8.genuinelyDead, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id8.mgr, taskId: t8b, processState: "live", cwd: cwd8b, engineSessionId: eng8b, resumability: "dead" });

  const derived8 = deriveCrashOrphanedWorkers(db, [db.getSession(id8.mgr), db.getSession(id8.staleDead), db.getSession(id8.genuinelyDead)]);
  check("(8) a worker with a STALE 'dead' flag but a REAL transcript IS recovered (re-verified, not trusted)",
    derived8.some((c) => c.workerSessionId === id8.staleDead));
  check("(8) its stale 'dead' stamp is HEALED back to 'resumable' (self-heals the sticky flag)",
    db.getSession(id8.staleDead).resumability === "resumable");
  check("(8) a worker whose transcript is GENUINELY missing right now is still excluded",
    !derived8.some((c) => c.workerSessionId === id8.genuinelyDead));
  check("(8) the genuinely-dead worker's resumability is stamped 'dead'",
    db.getSession(id8.genuinelyDead).resumability === "dead");
  check("(8) the exclusion is LOGGED with a clear reason (never silent)",
    logs.some((l) => l.includes("[crash-recovery]") && l.includes(id8.genuinelyDead.slice(0, 8)) && l.includes("engine transcript missing")));
  // The reported bug: a manager whose ONLY worker was wrongly excluded never even got a resume attempt.
  // With the stale flag no longer trusted, the manager DOES still have a surviving candidate (staleDead)
  // and is attempted, proving the fix closes exactly that gap.
  const result8 = sessions.recoverCrashOrphanedWorkers(derived8, { resumeOne: () => true });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(8) the manager (whose only surviving worker was previously wrongly excluded) IS resumed",
    result8.resumed.includes(id8.staleDead) && !result8.managersFailed.includes(id8.mgr));

  // ============================ (9) SOLO MANAGER — independent attempt, no worker candidates =========
  const id9 = { mgr: `cow-mgr9-${sfx}`, wkrLanded: `cow-wkr9-landed-${sfx}` };
  const t9 = mkTask(`cow-t9-${sfx}`, P.proj, "done"); // terminal — landed, genuinely finished
  mkSession({ id: id9.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id9.wkrLanded, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id9.mgr, taskId: t9, processState: "live" });
  const recovered9 = [db.getSession(id9.mgr), db.getSession(id9.wkrLanded)];
  const derived9 = deriveCrashOrphanedWorkers(db, recovered9);
  check("(9-pre) the landed worker is correctly excluded — nothing to recover", !derived9.some((c) => c.managerSessionId === id9.mgr));
  const soloManagers9 = deriveCrashOrphanedManagers(db, recovered9, derived9);
  check("(9-pre) the manager (zero surviving worker candidates) IS derived as a solo manager", soloManagers9.includes(id9.mgr));
  const result9 = sessions.recoverCrashOrphanedWorkers(derived9, { resumeOne: () => true, soloManagerIds: soloManagers9 });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(9) the solo manager still gets an independent resume attempt (no worker candidates required)",
    !result9.managersFailed.includes(id9.mgr));
  // card c9e51581 (Path B stake-aware classification): a solo manager (0 crash-orphaned worker
  // candidates) with its idle-nudge policy at the default 'watching' (and the project's idle-watcher
  // active — P.proj's default config has idleNudgeMinutes:45) has NO stake in this crash — its ordinary
  // backlog is already independently covered by the idle-watcher's own cadence, same as Path A's
  // 'watching'-policy silence (restart-wake-classification.mjs). It now resumes SILENTLY instead of the
  // old unconditional plain nudge — see the dedicated crash-recovery-wake-classification.mjs for the
  // full silent-vs-full matrix on a clean project.
  check("(9) it resumes SILENTLY (no stake: 0 workers, board covered by the active idle-watcher, no answer)",
    pty.getPending(id9.mgr).length === 0);

  // A solo manager whose OWN resume attempt genuinely fails (real resume(), no stub) lands in
  // `managersFailed`, with the actual thrown reason logged — never a silent no-op. RESUMABLE-BUT-BROKEN:
  // an engine id IS captured (so the new engineSessionId guard does NOT exclude it as a candidate — it's
  // a real derive() candidate), but its transcript file genuinely doesn't exist on disk, so `resume()`'s
  // OWN fresh check throws at resume-time. This is a materially different failure mode than "never had an
  // engine id to begin with" (excluded up front, never even attempted — see the engineSessionId guard).
  const id9b = { mgr: `cow-mgr9b-${sfx}` };
  const eng9b = `eng-${id9b.mgr}`;
  mkSession({ id: id9b.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live", engineSessionId: eng9b });
  const soloManagers9b = deriveCrashOrphanedManagers(db, [db.getSession(id9b.mgr)], []);
  check("(9b-pre) a resumable-but-broken manager (engine id set, no transcript) IS derived as a candidate", soloManagers9b.includes(id9b.mgr));
  const result9b = sessions.recoverCrashOrphanedWorkers([], { soloManagerIds: soloManagers9b });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(9b) a solo manager whose OWN resume genuinely fails lands in `managersFailed`",
    result9b.managersFailed.includes(id9b.mgr));
  check("(9b) the real failure reason is LOGGED (not silently swallowed into a bare boolean)",
    warns.some((w) => w.includes("[crash-recovery]") && w.includes(id9b.mgr.slice(0, 8)) && w.includes("engine transcript missing")));
  // Card 0c90ebe4: the crash path's manager-resume-failure asymmetry vs `fleet_resume_failed`
  // (resumeFleetOnBoot, restart-fleet.mjs's (8i)) — a durable event is the ONLY way this leaves a trace
  // that isn't the rotating daemon log. Filed under the failed manager's OWN id (its DB row still
  // resolves — only its pty/resume failed — so attention-push's `db.getSession(e.managerSessionId)
  // ?.projectId` scoping lookup still works), never a "restart requester" (no such party exists on a
  // genuine crash boot).
  const events9b = db.listEvents(id9b.mgr).filter((ev) => ev.kind === "manager_crash_resume_failed");
  check("(9b) a durable event is filed when crash-path manager resume fails", events9b.length === 1);
  check("(9b) it's filed under the FAILED MANAGER's own id, not a synthetic/aggregate party",
    events9b.length === 1 && events9b[0].managerSessionId === id9b.mgr);
  check("(9b) `detail` shape: workerCount + workers[] — this solo manager has 0 candidate workers",
    events9b.length === 1 && events9b[0].detail?.workerCount === 0 &&
    Array.isArray(events9b[0].detail?.workers) && events9b[0].detail.workers.length === 0);
  // Card ee05750e (DoD-1 RED assertion): the REAL thrown reason ("engine transcript missing" — see the
  // (9b) warn check above) now reaches the durable event's `detail`, not just the console.warn line.
  check("(9b) the durable event's `detail` carries the real failure REASON, not just THAT it failed (card ee05750e)",
    events9b.length === 1 && typeof events9b[0].detail?.reason === "string" &&
    /engine transcript missing/i.test(events9b[0].detail.reason));

  // (9h) Code Review S1: the `manager_crash_resume_failed` appendEvent call must be try/catch'd — an
  // audit-write throw for ONE failed manager must never abort the `byManager` loop and strand every
  // LATER manager's own resume attempt. Two solo managers, both fail resumeOne; db.appendEvent is
  // monkey-patched to throw ONLY for mgr1's event, proving mgr2 (processed AFTER mgr1 in Map insertion
  // order) still gets its own resume attempt AND its own durable event. (Labeled 9h, not 9c — a distinct
  // (9c) archived-pre-crash-manager scenario already exists below.)
  const id9h = { mgr1: `cow-mgr9h1-${sfx}`, mgr2: `cow-mgr9h2-${sfx}` };
  mkSession({ id: id9h.mgr1, projId: P.proj, agentId: P.agent, role: "manager" });
  mkSession({ id: id9h.mgr2, projId: P.proj, agentId: P.agent, role: "manager" });
  const origAppendEvent = db.appendEvent.bind(db);
  db.appendEvent = (evt) => {
    if (evt.kind === "manager_crash_resume_failed" && evt.managerSessionId === id9h.mgr1) {
      throw new Error("simulated appendEvent failure (S1 RED probe)");
    }
    return origAppendEvent(evt);
  };
  let result9h;
  try {
    result9h = sessions.recoverCrashOrphanedWorkers([], { resumeOne: () => false, soloManagerIds: [id9h.mgr1, id9h.mgr2] });
    await flush();
  } finally {
    db.appendEvent = origAppendEvent;
  }
  check("(9h) BOTH managers still land in `managersFailed` — mgr1's appendEvent throw did not abort the loop",
    result9h.managersFailed.includes(id9h.mgr1) && result9h.managersFailed.includes(id9h.mgr2));
  check("(9h) the appendEvent failure for mgr1 is LOGGED (not silently swallowed)",
    warns.some((w) => w.includes("[crash-recovery]") && w.includes("appendEvent(manager_crash_resume_failed)") && w.includes(id9h.mgr1.slice(0, 8))));
  check("(9h) mgr1 itself has NO durable event (its own write genuinely threw)",
    db.listEvents(id9h.mgr1).filter((ev) => ev.kind === "manager_crash_resume_failed").length === 0);
  check("(9h) mgr2's OWN event is still filed normally — the guard is per-manager, not a whole-loop abort",
    db.listEvents(id9h.mgr2).filter((ev) => ev.kind === "manager_crash_resume_failed").length === 1);

  // (9e) NO ENGINE ID — a manager caught mid-`starting` at crash time (no captured engine id yet) is
  // structurally NEVER resumable (there's no transcript to resume into) and must be excluded UP FRONT,
  // not attempted-and-failed — proving the new engineSessionId guard (mirrors the worker path's own).
  // mkSession's `?? eng-<id>` default can't express a genuinely-null engine id (`??` treats an explicit
  // `null` as nullish too), so insert the row directly.
  const id9e = { mgr: `cow-mgr9e-${sfx}` };
  db.insertSession({
    id: id9e.mgr, projectId: P.proj, agentId: P.agent, engineSessionId: null,
    title: null, cwd: os.tmpdir(), processState: "starting", resumability: "unknown",
    busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: "manager", parentSessionId: null, taskId: null, worktreePath: null, branch: null,
  });
  const soloManagers9e = deriveCrashOrphanedManagers(db, [db.getSession(id9e.mgr)], []);
  check("(9e) a manager with NO captured engine id is NOT derived as a solo manager candidate", !soloManagers9e.includes(id9e.mgr));

  // (9c) ARCHIVED PRE-CRASH — a manager row that is `live`/`starting` in the DB (recoverStaleSessions
  // does NOT filter on archivedAt) but was already archived BEFORE this crash must NOT be resurrected as
  // a solo manager, exactly like the worker path's own archivedAt guard.
  const id9c = { mgr: `cow-mgr9c-${sfx}` };
  mkSession({ id: id9c.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live", archived: true });
  const soloManagers9c = deriveCrashOrphanedManagers(db, [db.getSession(id9c.mgr)], []);
  check("(9c) a manager already ARCHIVED pre-crash is NOT derived as a solo manager", !soloManagers9c.includes(id9c.mgr));

  // (9d) RECYCLED/SUPERSEDED — a `recycle_me` predecessor can still show live/starting at crash time
  // even though a successor already took over; it must NOT be resurrected as a solo manager, exactly
  // like the worker path's own hasSuccessor guard (never resurrect a superseded row).
  const id9d = { mgrPredecessor: `cow-mgr9d-pred-${sfx}`, mgrSuccessor: `cow-mgr9d-succ-${sfx}` };
  mkSession({ id: id9d.mgrPredecessor, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id9d.mgrSuccessor, projId: P.proj, agentId: P.agent, role: "manager", processState: "live", recycledFrom: id9d.mgrPredecessor });
  const soloManagers9d = deriveCrashOrphanedManagers(db, [db.getSession(id9d.mgrPredecessor), db.getSession(id9d.mgrSuccessor)], []);
  check("(9d) a RECYCLED/superseded manager predecessor is NOT derived as a solo manager", !soloManagers9d.includes(id9d.mgrPredecessor));
  check("(9d) its successor (not itself superseded) IS derived as a solo manager", soloManagers9d.includes(id9d.mgrSuccessor));

  // (9f) PLATFORM ROLE — a `platform`-role session is derived + independently attempted exactly like a
  // `manager`-role one (the role check in deriveCrashOrphanedManagers handles both; this was untested).
  // Card 98b3725c: a platform session now gets the SAME IdleWatcher coverage a manager does, so — exactly
  // like id9.mgr above (0 worker candidates, default 'watching' policy, P.proj's active idle-watcher
  // already covering its ordinary backlog) — it resumes SILENTLY too, no more role-based unconditional nudge.
  const id9f = { plat: `cow-plat9f-${sfx}` };
  mkSession({ id: id9f.plat, projId: P.proj, agentId: P.agent, role: "platform", processState: "live" });
  const soloManagers9f = deriveCrashOrphanedManagers(db, [db.getSession(id9f.plat)], []);
  check("(9f-pre) a PLATFORM-role solo session IS derived as a candidate", soloManagers9f.includes(id9f.plat));
  const result9f = sessions.recoverCrashOrphanedWorkers([], { resumeOne: () => true, soloManagerIds: soloManagers9f });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(9f) it gets the SAME independent resume attempt as a manager-role session, no failure",
    !result9f.managersFailed.includes(id9f.plat));
  check("(9f) it resumes SILENTLY (no stake: 0 workers, board covered by the active idle-watcher, no answer) — SAME classification as a manager",
    pty.getPending(id9f.plat).length === 0);

  // (9f2) PLATFORM WITH STRANDED BOARD WORK — genuine stake (escalated-suppressed idle policy, no
  // natural re-arm) forces the FULL nudge, and its copy must be LEAD-APPROPRIATE (card 2ed72a24,
  // Finding 1): Path B (this function) now mirrors Path A's role==='platform' branch instead of the
  // manager-shaped "your workers'/worktrees" phrasing.
  const id9f2 = { plat: `cow-plat9f2-${sfx}` };
  mkSession({ id: id9f2.plat, projId: P.proj, agentId: P.agent, role: "platform", processState: "live" });
  db.appendEvent({ id: `cow-9f2-esc-${sfx}`, ts: now, managerSessionId: id9f2.plat, kind: "idle_escalated", detail: { reason: "unanswered_cap", unanswered: 2 } });
  db.setIdleNudgePolicy(id9f2.plat, "suppressed");
  const soloManagers9f2 = deriveCrashOrphanedManagers(db, [db.getSession(id9f2.plat)], []);
  sessions.recoverCrashOrphanedWorkers([], { resumeOne: () => true, soloManagerIds: soloManagers9f2 });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  const nudge9f2 = pty.getPending(id9f2.plat).find((m) => m.includes("[loom:crash-recovered]"));
  check("(9f2) a platform (Lead) with STRANDED board work gets the FULL nudge (genuine stake)", !!nudge9f2);
  check("(9f2) the Lead nudge has NO manager-shaped 'workers'/'worktrees' text",
    !!nudge9f2 && !/your workers|worktrees are intact|re-check their state/i.test(nudge9f2));
  check("(9f2) the Lead nudge instead points at the home board + living resume doc",
    !!nudge9f2 && /home board/i.test(nudge9f2) && /resume doc/i.test(nudge9f2));

  // (9g) PARKED SOLO MANAGER — a solo manager (zero worker candidates) that is usage-limit PARKED is
  // resumed live (so the rate-limit watcher can recover it on its own schedule) but withheld its summary
  // nudge, mirroring the with-workers park handling (section 5) — untested for the zero-worker path.
  const id9g = { mgr: `cow-mgr9g-${sfx}` };
  mkSession({ id: id9g.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  db.setRateLimitedUntil(id9g.mgr, future, "usage limit — parked");
  const soloManagers9g = deriveCrashOrphanedManagers(db, [db.getSession(id9g.mgr)], []);
  const result9g = sessions.recoverCrashOrphanedWorkers([], { resumeOne: () => true, soloManagerIds: soloManagers9g });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(9g) a PARKED solo manager is still resumed (in the successful path, not `managersFailed`)",
    !result9g.managersFailed.includes(id9g.mgr));
  check("(9g) it receives NO summary nudge (usage hold honored)", pty.getPending(id9g.mgr).length === 0);

  // ============================ (10) CLEAN-STOP MARKER — crash nudge swapped for a restart nudge ========
  // card be79aea2: a planned/OS-signal/supervised stop reaches this SAME crash-recovery branch whenever no
  // restart-intent was captured (a signal/service-manager stop races ahead of resumeFleetOnBoot's own
  // planned path). Passing a fresh `shutdownMarker` must swap EVERY `[loom:crash-recovered]` nudge below
  // for a `[loom:daemon-restarted]` clean-stop nudge, worded as a restart, never a crash.
  const cleanMarker = { reason: "signal", detail: "SIGINT", signal: "SIGINT", at: now, pid: 1 };

  // (10a) per-worker "continue your task" nudge is worded as a clean restart, not a crash.
  const id10a = { mgr: `cow-mgr10a-${sfx}`, wkr: `cow-wkr10a-${sfx}` };
  const t10a = mkTask(`cow-t10a-${sfx}`, P.proj);
  mkSession({ id: id10a.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id10a.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id10a.mgr, taskId: t10a, processState: "live" });
  const derived10a = deriveCrashOrphanedWorkers(db, [db.getSession(id10a.mgr), db.getSession(id10a.wkr)]);
  sessions.recoverCrashOrphanedWorkers(derived10a, { resumeOne: () => true, shutdownMarker: cleanMarker });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(10a) the worker nudge uses [loom:daemon-restarted], NOT [loom:crash-recovered]",
    pty.getPending(id10a.wkr).some((m) => m.includes("[loom:daemon-restarted]")) &&
    !pty.getPending(id10a.wkr).some((m) => m.includes("[loom:crash-recovered]")));
  check("(10a) the worker nudge is worded as a clean restart ('not a crash'), still tells it to continue",
    pty.getPending(id10a.wkr).some((m) => /not a crash/i.test(m) && /continue your assigned task/i.test(m)));
  // Card 7d3899cb: this is the no-restart-intent path — a human Ctrl-C and a genuine crash present
  // identically at boot here, so this must read as UNKNOWN origin, never invented as owner-initiated,
  // and never confusable with the agent-initiated class (which only ever fires from resumeFleetOnBoot).
  check("(10a) the worker nudge carries the explicit unknown-origin class, never claims agent-initiated",
    pty.getPending(id10a.wkr).some((m) => m.includes(RESTART_ORIGIN_UNKNOWN)) &&
    !pty.getPending(id10a.wkr).some((m) => m.includes(RESTART_ORIGIN_AGENT)));

  // (10b) the solo-manager plain nudge (zero worker candidates) is also worded as a clean restart.
  // card c9e51581: zero worker candidates alone is no longer enough to force the nudge (see section 9's
  // silent solo manager above) — give it an unconsumed ANSWERED question so it has genuine stake and the
  // clean-stop-worded plain-nudge code path is still exercised here.
  const id10b = { mgr: `cow-mgr10b-${sfx}` };
  mkSession({ id: id10b.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  db.insertQuestion({
    id: `cow-10b-answered-${sfx}`, sessionId: id10b.mgr, projectId: P.proj, type: "decision",
    title: "pick an approach", body: "", state: "answered", chosenOption: "a", createdAt: now, answeredAt: now,
  });
  const soloManagers10b = deriveCrashOrphanedManagers(db, [db.getSession(id10b.mgr)], []);
  sessions.recoverCrashOrphanedWorkers([], { resumeOne: () => true, soloManagerIds: soloManagers10b, shutdownMarker: cleanMarker });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(10b) the solo-manager nudge uses [loom:daemon-restarted] and 'not a crash', not 'crashed'",
    pty.getPending(id10b.mgr).some((m) => m.includes("[loom:daemon-restarted]") && /not a crash/i.test(m) && !/crashed/i.test(m)));
  // Card 7d3899cb: this IS the card's own specimen shape — a manager with zero worker candidates (a
  // "peer" bystander), otherwise given no signal about who restarted the daemon.
  check("(10b) the solo-manager nudge carries the explicit unknown-origin class, never agent-initiated",
    pty.getPending(id10b.mgr).some((m) => m.includes(RESTART_ORIGIN_UNKNOWN)) &&
    !pty.getPending(id10b.mgr).some((m) => m.includes(RESTART_ORIGIN_AGENT)));

  // (10c) the with-workers manager summary nudge is also worded as a clean restart.
  const id10c = { mgr: `cow-mgr10c-${sfx}`, wkr: `cow-wkr10c-${sfx}` };
  const t10c = mkTask(`cow-t10c-${sfx}`, P.proj);
  mkSession({ id: id10c.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id10c.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id10c.mgr, taskId: t10c, processState: "live" });
  const derived10c = deriveCrashOrphanedWorkers(db, [db.getSession(id10c.mgr), db.getSession(id10c.wkr)]);
  sessions.recoverCrashOrphanedWorkers(derived10c, { resumeOne: () => true, shutdownMarker: cleanMarker });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(10c) the manager summary nudge uses [loom:daemon-restarted], names the recovered count, and never says 'crashed'",
    pty.getPending(id10c.mgr).some((m) => m.includes("[loom:daemon-restarted]") && /1 of your 1/i.test(m) && !/crashed/i.test(m)));
  check("(10c) the manager summary nudge carries the explicit unknown-origin class, never agent-initiated",
    pty.getPending(id10c.mgr).some((m) => m.includes(RESTART_ORIGIN_UNKNOWN)) &&
    !pty.getPending(id10c.mgr).some((m) => m.includes(RESTART_ORIGIN_AGENT)));

  // (10d) no shutdownMarker (the ordinary genuine-crash path, undefined/null) is UNCHANGED — still the
  // original crash phrasing. A regression guard alongside the sections above that already cover this.
  const id10d = { mgr: `cow-mgr10d-${sfx}`, wkr: `cow-wkr10d-${sfx}` };
  const t10d = mkTask(`cow-t10d-${sfx}`, P.proj);
  mkSession({ id: id10d.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id10d.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id10d.mgr, taskId: t10d, processState: "live" });
  const derived10d = deriveCrashOrphanedWorkers(db, [db.getSession(id10d.mgr), db.getSession(id10d.wkr)]);
  sessions.recoverCrashOrphanedWorkers(derived10d, { resumeOne: () => true, shutdownMarker: null });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(10d) with NO shutdown marker, the worker still gets the original [loom:crash-recovered] nudge",
    pty.getPending(id10d.wkr).some((m) => m.includes("[loom:crash-recovered]") && /The daemon crashed/i.test(m)));
  // Card 7d3899cb DoD-3: the genuine-crash / supervisor-relaunch shape is NEITHER of the two new origin
  // classes — it must not be silently folded into `agent-initiated` (obviously wrong: no daemon_restart
  // call happened) NOR into the new `origin unknown` clause text (its OWN prose already unambiguously
  // says "crashed", so tacking on a second, differently-worded classifier would be redundant and could
  // read as walking that certainty back). Neither marker string should ever appear here.
  check("(10d) the crash nudge carries NEITHER new origin-class marker (it already unambiguously says 'crashed')",
    !pty.getPending(id10d.wkr).some((m) => m.includes(RESTART_ORIGIN_AGENT) || m.includes(RESTART_ORIGIN_UNKNOWN)));

  // (10e) card 2f146782: no shutdownMarker AND hadCrashLogAtBoot:false (the preceding process was killed
  // from outside mid-execution, with no chance to write a JS-level fatal record) — the nudge still uses
  // the [loom:crash-recovered] tag (this is still an unplanned resume, not a restart) but says "killed
  // from outside" instead of claiming a "crash" that never happened, on BOTH the worker nudge and the
  // manager summary nudge.
  const id10e = { mgr: `cow-mgr10e-${sfx}`, wkr: `cow-wkr10e-${sfx}` };
  const t10e = mkTask(`cow-t10e-${sfx}`, P.proj);
  mkSession({ id: id10e.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id10e.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id10e.mgr, taskId: t10e, processState: "live" });
  const derived10e = deriveCrashOrphanedWorkers(db, [db.getSession(id10e.mgr), db.getSession(id10e.wkr)]);
  sessions.recoverCrashOrphanedWorkers(derived10e, { resumeOne: () => true, shutdownMarker: null, hadCrashLogAtBoot: false });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(10e) hadCrashLogAtBoot:false — worker nudge says 'killed from outside', never 'crashed'",
    pty.getPending(id10e.wkr).some((m) => m.includes("[loom:crash-recovered]") && /killed from outside/i.test(m) && !/\bcrashed\b/i.test(m)));
  check("(10e) hadCrashLogAtBoot:false — manager summary nudge says 'killed from outside', never 'crashed'",
    pty.getPending(id10e.mgr).some((m) => m.includes("[loom:crash-recovered]") && /killed from outside/i.test(m) && !/\bcrashed\b/i.test(m)));
  // Card 7d3899cb DoD-3: same "neither class" guard as (10d), for the killed-from-outside supervisor
  // shape (also no restart-intent, also not a fresh clean-stop marker).
  check("(10e) the killed-from-outside nudge carries NEITHER new origin-class marker either",
    !pty.getPending(id10e.wkr).some((m) => m.includes(RESTART_ORIGIN_AGENT) || m.includes(RESTART_ORIGIN_UNKNOWN)) &&
    !pty.getPending(id10e.mgr).some((m) => m.includes(RESTART_ORIGIN_AGENT) || m.includes(RESTART_ORIGIN_UNKNOWN)));

  // (10f) card 547fcaaa: neither worker nudge variant here (clean-stop [loom:daemon-restarted] from (10a),
  // nor either [loom:crash-recovered] flavor from (10d)/(10e)) asserts an unconditional worktree-integrity
  // claim any more — "your worktree WIP is intact" was a hardcoded literal nothing here ever checked. The
  // fix removes the false claim (rather than softening its wording) and points at re-checking instead.
  check("(10f) the clean-stop worker nudge (10a) does NOT assert worktree integrity",
    !pty.getPending(id10a.wkr).some((m) => /WIP is intact/i.test(m)));
  check("(10f) it instead points the worker at re-checking its worktree's state",
    pty.getPending(id10a.wkr).some((m) => /re-check your worktree's state/i.test(m)));
  check("(10f) the default crash-recovered worker nudge (10d) does NOT assert worktree integrity",
    !pty.getPending(id10d.wkr).some((m) => /WIP is intact/i.test(m)));
  check("(10f) it instead points the worker at re-checking its worktree's state",
    pty.getPending(id10d.wkr).some((m) => /re-check your worktree's state/i.test(m)));
  check("(10f) the killed-from-outside crash-recovered worker nudge (10e) does NOT assert worktree integrity",
    !pty.getPending(id10e.wkr).some((m) => /WIP is intact/i.test(m)));
  check("(10f) it instead points the worker at re-checking its worktree's state",
    pty.getPending(id10e.wkr).some((m) => /re-check your worktree's state/i.test(m)));

  // ============================ (11) STAKE-AWARE SILENCING (card c9e51581) ============================
  // The full silent-vs-full matrix on a DEDICATED, clean project (no incidental backlog from the shared
  // P.proj above) — mirrors restart-wake-classification.mjs's Path-A matrix, extended to Path B.
  const proj11 = `cow-proj11-${sfx}`, ag11 = `cow-ag11-${sfx}`;
  mkProject(proj11, "/tmp/cow11"); mkAgent(ag11, proj11);

  // (11a) a genuinely stakeless solo manager (0 candidates, EMPTY board, no answer) resumes SILENTLY.
  const id11a = { mgr: `cow-mgr11a-${sfx}` };
  mkSession({ id: id11a.mgr, projId: proj11, agentId: ag11, role: "manager", processState: "live" });
  const soloManagers11a = deriveCrashOrphanedManagers(db, [db.getSession(id11a.mgr)], []);
  sessions.recoverCrashOrphanedWorkers([], { resumeOne: () => true, soloManagerIds: soloManagers11a });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(11a) a stakeless solo manager (0 candidates, empty board, no answer) resumes SILENTLY",
    pty.getPending(id11a.mgr).length === 0);

  // (11b) a manager whose ONE candidate worker is successfully recovered gets the full summary nudge.
  const id11b = { mgr: `cow-mgr11b-${sfx}`, wkr: `cow-wkr11b-${sfx}` };
  const t11b = mkTask(`cow-t11b-${sfx}`, proj11);
  mkSession({ id: id11b.mgr, projId: proj11, agentId: ag11, role: "manager", processState: "live" });
  mkSession({ id: id11b.wkr, projId: proj11, agentId: ag11, role: "worker", parentSessionId: id11b.mgr, taskId: t11b, processState: "live" });
  const derived11b = deriveCrashOrphanedWorkers(db, [db.getSession(id11b.mgr), db.getSession(id11b.wkr)]);
  sessions.recoverCrashOrphanedWorkers(derived11b, { resumeOne: () => true });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(11b) a manager with a recovered worker candidate gets the FULL summary nudge",
    pty.getPending(id11b.mgr).some((m) => m.includes("[loom:crash-recovered]") && /1 of your 1/i.test(m)));

  // (11c) a manager whose ONE candidate worker FAILS to resume still gets the full summary nudge —
  // liveWorkersResumed uses workers.length (recovered+failed), not recoveredCount-only, precisely so the
  // "your workers are gone, check logs" visibility isn't silently dropped (see section (6) above too).
  const id11c = { mgr: `cow-mgr11c-${sfx}`, wkr: `cow-wkr11c-${sfx}` };
  const t11c = mkTask(`cow-t11c-${sfx}`, proj11);
  mkSession({ id: id11c.mgr, projId: proj11, agentId: ag11, role: "manager", processState: "live" });
  mkSession({ id: id11c.wkr, projId: proj11, agentId: ag11, role: "worker", parentSessionId: id11c.mgr, taskId: t11c, processState: "live" });
  const derived11c = deriveCrashOrphanedWorkers(db, [db.getSession(id11c.mgr), db.getSession(id11c.wkr)]);
  const resumeOne11c = (sid) => sid === id11c.mgr; // the manager resumes; its one worker fails
  sessions.recoverCrashOrphanedWorkers(derived11c, { resumeOne: resumeOne11c });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(11c) a manager whose only candidate worker FAILS to resume still gets the FULL summary nudge",
    pty.getPending(id11c.mgr).some((m) => m.includes("[loom:crash-recovered]") && /none of your 1/i.test(m)));

  // (11d) a solo manager (0 candidates) with STRANDED board work (idle-nudge policy 'suppressed' via the
  // escalation cap — no natural re-arm) gets the full nudge despite having no worker candidates.
  const id11d = { mgr: `cow-mgr11d-${sfx}` };
  mkTask(`cow-t11d-${sfx}`, proj11); // a pending card on proj11
  mkSession({ id: id11d.mgr, projId: proj11, agentId: ag11, role: "manager", processState: "live" });
  db.appendEvent({ id: `cow-11d-esc-${sfx}`, ts: now, managerSessionId: id11d.mgr, kind: "idle_escalated", detail: { reason: "unanswered_cap", unanswered: 2 } });
  db.setIdleNudgePolicy(id11d.mgr, "suppressed");
  const soloManagers11d = deriveCrashOrphanedManagers(db, [db.getSession(id11d.mgr)], []);
  sessions.recoverCrashOrphanedWorkers([], { resumeOne: () => true, soloManagerIds: soloManagers11d });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(11d) a solo manager with STRANDED board work (escalated-suppressed policy) gets the FULL nudge",
    pty.getPending(id11d.mgr).some((m) => m.includes("[loom:crash-recovered]") && /re-check your state and continue orchestrating/i.test(m)));

  // (11e) a solo manager (0 candidates, empty board) with an unconsumed ANSWERED question gets the full
  // nudge — genuinely new information distinct from generic board content.
  const id11e = { mgr: `cow-mgr11e-${sfx}` };
  mkSession({ id: id11e.mgr, projId: proj11, agentId: ag11, role: "manager", processState: "live" });
  db.insertQuestion({
    id: `cow-11e-answered-${sfx}`, sessionId: id11e.mgr, projectId: proj11, type: "decision",
    title: "pick an approach", body: "", state: "answered", chosenOption: "a", createdAt: now, answeredAt: now,
  });
  const soloManagers11e = deriveCrashOrphanedManagers(db, [db.getSession(id11e.mgr)], []);
  sessions.recoverCrashOrphanedWorkers([], { resumeOne: () => true, soloManagerIds: soloManagers11e });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(11e) a solo manager with an unconsumed ANSWERED question gets the FULL nudge despite an empty board",
    pty.getPending(id11e.mgr).some((m) => m.includes("[loom:crash-recovered]")));

  // ============================ (12) WORKTREE-AT-RISK MEASUREMENT (card ab8b2cc6) ====================
  // recoveredCount is a SESSION-liveness count — it says nothing about whether the recovered worker's
  // WORKTREE actually survived. These three cases prove the new classifyWorktreeIntegrity-backed measure
  // in the manager's summary nudge actually discriminates: intact vs. at-risk (gone) vs. indeterminate
  // (an unclaimable .git shape) — and that "indeterminate" is NEVER folded into "intact" in the notice.
  const mkWorktreeFixture = async (label) => {
    const repo = path.join(os.tmpdir(), `loom-cow-wtrisk-${label}-${sfx}`);
    repoRoots.push(repo);
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), `# ${label}\n`);
    execSync(`git init -q`, { cwd: repo });
    commitAll(repo, "init", GIT_ID);
    const projId = `cow-wtrisk-${label}-proj-${sfx}`;
    const agentId = `cow-wtrisk-${label}-ag-${sfx}`;
    mkProject(projId, repo);
    mkAgent(agentId, projId);
    const mgrId = `cow-wtrisk-${label}-mgr-${sfx}`;
    const mgrEng = `eng-${mgrId}`;
    mkSession({ id: mgrId, projId, agentId, role: "manager", processState: "live", cwd: repo, engineSessionId: mgrEng });
    transcriptDirs.push(writeTranscript(repo, mgrEng));
    const taskId = mkTask(`cow-wtrisk-${label}-task-${sfx}`, projId);
    const wt = await createWorktree(repo, projId, taskId);
    const wkrId = `cow-wtrisk-${label}-wkr-${sfx}`;
    const wkrEng = `eng-${wkrId}`;
    mkSession({ id: wkrId, projId, agentId, role: "worker", parentSessionId: mgrId, taskId, worktreePath: wt.worktreePath, branch: wt.branch, cwd: wt.worktreePath, processState: "live", engineSessionId: wkrEng });
    transcriptDirs.push(writeTranscript(wt.worktreePath, wkrEng));
    return { mgrId, wkrId, worktreePath: wt.worktreePath };
  };

  // (12a) INTACT — a real, untouched worktree. The summary must say the check ran and flagged nothing,
  // NOT silently omit any mention (a reader must be able to tell "checked, clean" from "no check ran").
  const f12a = await mkWorktreeFixture("intact");
  const derived12a = deriveCrashOrphanedWorkers(db, [db.getSession(f12a.mgrId), db.getSession(f12a.wkrId)]);
  sessions.recoverCrashOrphanedWorkers(derived12a, { resumeOne: () => true });
  await flush();
  check("(12a) INTACT worktree: the summary nudge reports the check ran and found nothing flagged",
    pty.getPending(f12a.mgrId).some((m) => m.includes("[loom:crash-recovered]") && /nothing flagged/i.test(m)));
  check("(12a) INTACT worktree: the summary nudge does NOT claim any worktree could not be confirmed intact",
    !pty.getPending(f12a.mgrId).some((m) => /could not be confirmed intact/i.test(m)));
  // The clean reading must be stamped as a POINT-IN-TIME check, never a continuing guarantee — in a
  // replay of the 08:16Z incident this exact sentence would be emitted seconds before the worktree was
  // emptied, so an un-stamped "found nothing flagged" would be TRUE/REASSURING/IRRELEVANT, the card's own
  // condemned shape. Pinned here so a future edit that quietly drops the stamp goes RED.
  check("(12a) INTACT worktree: the clean reading is stamped 'as of resume' (point-in-time, not a guarantee)",
    pty.getPending(f12a.mgrId).some((m) => /found nothing flagged.*as of resume|as of resume.*found nothing flagged/i.test(m)));
  check("(12a) INTACT worktree: the clean reading says a worktree can still be lost AFTER this point",
    pty.getPending(f12a.mgrId).some((m) => /can still be lost after this point/i.test(m)));

  // (12b) AT-RISK — the worktree directory is deleted BEFORE recoverCrashOrphanedWorkers runs (fs-level
  // "gone", the same shape detectVanishedWorktree's own "gone" branch and the originating incident share).
  const f12b = await mkWorktreeFixture("atrisk");
  fs.rmSync(f12b.worktreePath, { recursive: true, force: true });
  check("(12b-pre) the worktree really is gone before the recovery call", !fs.existsSync(f12b.worktreePath));
  const derived12b = deriveCrashOrphanedWorkers(db, [db.getSession(f12b.mgrId), db.getSession(f12b.wkrId)]);
  sessions.recoverCrashOrphanedWorkers(derived12b, { resumeOne: () => true });
  await flush();
  check("(12b) AT-RISK (gone) worktree: the summary nudge names exactly 1 of those as not confirmed intact",
    pty.getPending(f12b.mgrId).some((m) => m.includes("[loom:crash-recovered]") && /1 of those had a worktree that could not be confirmed intact/i.test(m)));
  check("(12b) AT-RISK worktree: the notice does NOT claim it prevents loss — only that it's unverified",
    pty.getPending(f12b.mgrId).some((m) => /check before trusting it/i.test(m)) &&
    !pty.getPending(f12b.mgrId).some((m) => /prevent(s|ed)? (the )?loss/i.test(m)));
  check("(12b) AT-RISK worktree: the notice explicitly scopes itself OFF branch state (DoD-3 — no implied branch safety)",
    pty.getPending(f12b.mgrId).some((m) => /branch state isn.t checked here/i.test(m)));
  check("(12b) AT-RISK worktree: the flagged reading is stamped 'as of resume' (point-in-time, not a guarantee)",
    pty.getPending(f12b.mgrId).some((m) => /could not be confirmed intact as of resume/i.test(m)));

  // (12c) INDETERMINATE — `.git` exists but is a real DIRECTORY, not the worktree-pointer FILE every real
  // `git worktree add` checkout produces (classifyWorktreeIntegrity's own "not-a-worktree-pointer" case).
  // This is NOT a confirmed-broken worktree, but it is also NOT confirmed-intact — the whole point of (2)
  // in the design: an indeterminate shape must never be silently reported as "nothing flagged".
  const f12c = await mkWorktreeFixture("indeterminate");
  const gitFile = path.join(f12c.worktreePath, ".git");
  const gitFileContent = fs.readFileSync(gitFile, "utf8");
  fs.rmSync(gitFile, { force: true });
  fs.mkdirSync(gitFile);
  check("(12c-pre) .git is now a real directory, not the worktree-pointer file", fs.statSync(gitFile).isDirectory());
  const derived12c = deriveCrashOrphanedWorkers(db, [db.getSession(f12c.mgrId), db.getSession(f12c.wkrId)]);
  sessions.recoverCrashOrphanedWorkers(derived12c, { resumeOne: () => true });
  await flush();
  check("(12c) INDETERMINATE worktree: the summary nudge flags it — NEVER silently reported as intact/nothing-flagged",
    pty.getPending(f12c.mgrId).some((m) => m.includes("[loom:crash-recovered]") && /1 of those had a worktree that could not be confirmed intact/i.test(m)));
  check("(12c) INDETERMINATE worktree: the notice does NOT say 'nothing flagged' for this manager",
    !pty.getPending(f12c.mgrId).some((m) => /nothing flagged/i.test(m)));
  // Restore the pointer file so worktree cleanup (this test's own repoRoots teardown never touches
  // worktree dirs directly, but leaving a broken .git behind is bad hygiene for a shared tmp root).
  try { fs.rmSync(gitFile, { recursive: true, force: true }); fs.writeFileSync(gitFile, gitFileContent); } catch { /* best-effort */ }

  // ============================ (13) BOOT TIMESTAMP + SUPERVISOR ITERATION (card 572dd777 DoD-3/4) ======
  // A recipient must be able to correlate the nudge against daemon-output.log without guessing (DoD-3),
  // and — when this boot ran under the dev supervisor — tell "the supervisor itself was just started"
  // (iteration 1) apart from "the supervisor's own loop relaunched the daemon" (iteration >1) as a
  // directly recorded fact, never fabricated for a boot the supervisor never saw (DoD-4).

  // (13a) iteration 1 — worded as the supervisor's own fresh start, not a relaunch. Boot timestamp names
  // the EXACT iso string passed in, on both the worker nudge and the manager summary nudge.
  const id13a = { mgr: `cow-mgr13a-${sfx}`, wkr: `cow-wkr13a-${sfx}` };
  const t13a = mkTask(`cow-t13a-${sfx}`, P.proj);
  mkSession({ id: id13a.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id13a.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id13a.mgr, taskId: t13a, processState: "live" });
  const derived13a = deriveCrashOrphanedWorkers(db, [db.getSession(id13a.mgr), db.getSession(id13a.wkr)]);
  const bootedAt13a = new Date("2026-08-26T12:34:56.000Z");
  sessions.recoverCrashOrphanedWorkers(derived13a, { resumeOne: () => true, shutdownMarker: null, bootedAt: bootedAt13a, supervisorIteration: 1 });
  await flush();
  check("(13a) the worker nudge names the boot timestamp verbatim",
    pty.getPending(id13a.wkr).some((m) => m.includes(bootedAt13a.toISOString())));
  check("(13a) the worker nudge says iteration 1 was the supervisor's own fresh start, not a relaunch",
    pty.getPending(id13a.wkr).some((m) => /iteration 1/i.test(m) && /not a supervisor-driven relaunch/i.test(m)));
  check("(13a) the manager summary nudge ALSO names the boot timestamp",
    pty.getPending(id13a.mgr).some((m) => m.includes(bootedAt13a.toISOString())));

  // (13b) iteration > 1 — worded as an in-process relaunch, not an external start.
  const id13b = { mgr: `cow-mgr13b-${sfx}`, wkr: `cow-wkr13b-${sfx}` };
  const t13b = mkTask(`cow-t13b-${sfx}`, P.proj);
  mkSession({ id: id13b.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id13b.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id13b.mgr, taskId: t13b, processState: "live" });
  const derived13b = deriveCrashOrphanedWorkers(db, [db.getSession(id13b.mgr), db.getSession(id13b.wkr)]);
  sessions.recoverCrashOrphanedWorkers(derived13b, { resumeOne: () => true, shutdownMarker: null, supervisorIteration: 3 });
  await flush();
  check("(13b) iteration 3 is worded as an in-process relaunch, not an external start",
    pty.getPending(id13b.wkr).some((m) => /relaunch iteration 3/i.test(m) && /not an external start/i.test(m)));

  // (13c) supervisorIteration omitted (not running under the supervisor, or a caller that genuinely
  // doesn't know) — negative control: the iteration clause is silently SKIPPED, never fabricated as
  // "iteration 1" for a boot the supervisor never saw. The boot-timestamp clause still appears — it's
  // independent of supervision.
  const id13c = { mgr: `cow-mgr13c-${sfx}`, wkr: `cow-wkr13c-${sfx}` };
  const t13c = mkTask(`cow-t13c-${sfx}`, P.proj);
  mkSession({ id: id13c.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id13c.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id13c.mgr, taskId: t13c, processState: "live" });
  const derived13c = deriveCrashOrphanedWorkers(db, [db.getSession(id13c.mgr), db.getSession(id13c.wkr)]);
  sessions.recoverCrashOrphanedWorkers(derived13c, { resumeOne: () => true, shutdownMarker: null });
  await flush();
  check("(13c) no supervisorIteration passed — no fabricated 'iteration' text in the nudge",
    !pty.getPending(id13c.wkr).some((m) => /iteration/i.test(m)));
  check("(13c) the boot-timestamp clause still appears even without a known supervisor iteration",
    pty.getPending(id13c.wkr).some((m) => /Boot started \d{4}-\d\d-\d\dT/i.test(m)));

  // (13d) clean-stop (shutdownMarker present) — the iteration clause is deliberately withheld on this
  // branch even when a supervisorIteration IS passed (a clean stop already fully explains itself; see
  // recoverCrashOrphanedWorkers' own doc for why iteration>1 should never co-occur with a missing marker
  // anyway). The boot timestamp still appears — it's unconditional.
  const id13d = { mgr: `cow-mgr13d-${sfx}`, wkr: `cow-wkr13d-${sfx}` };
  const t13d = mkTask(`cow-t13d-${sfx}`, P.proj);
  mkSession({ id: id13d.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id13d.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id13d.mgr, taskId: t13d, processState: "live" });
  const derived13d = deriveCrashOrphanedWorkers(db, [db.getSession(id13d.mgr), db.getSession(id13d.wkr)]);
  sessions.recoverCrashOrphanedWorkers(derived13d, { resumeOne: () => true, shutdownMarker: cleanMarker, supervisorIteration: 2 });
  await flush();
  check("(13d) clean-stop nudge still carries the boot timestamp",
    pty.getPending(id13d.wkr).some((m) => /Boot started \d{4}-\d\d-\d\dT/i.test(m)));
  check("(13d) clean-stop nudge withholds the iteration clause even when supervisorIteration is passed",
    !pty.getPending(id13d.wkr).some((m) => /iteration/i.test(m)));
  // ============================ (14) CONSUMED REPORT — card 959a5fb7 =================================
  // A `worker_report(done)` that the manager has ALREADY consumed (a subsequent directive delivered
  // against it) must NOT be announced by the restart/crash notice as "awaiting your review/merge" — the
  // notice must derive that claim from the SAME state worker_list's own awaitingReview projection uses
  // (a subsequent event in REPORT_RESOLVED_EVENT_KINDS), not from report EXISTENCE alone. The specimen:
  // a report the lead had already read and answered with a follow-up directive 68 minutes before a real
  // owner-fired restart — the notice still claimed it was "awaiting your review/merge", which would have
  // led a manager straight to `worker_merge_confirm` on a branch known to still carry a blocking defect.

  // (14a) CONSUMED — worker_report(done) followed by a message_worker event (the manager delivering a
  // follow-up directive) must read as NOT awaitingReview: excluded from the notice's "awaiting your
  // review/merge" count, and the worker gets the ordinary continue-nudge (it's presumably mid-fix on
  // whatever that directive assigned) instead of being silently parked as "awaiting merge".
  const id14a = { mgr: `cow-mgr14a-${sfx}`, wkr: `cow-wkr14a-${sfx}` };
  const t14a = mkTask(`cow-t14a-${sfx}`, P.proj);
  mkSession({ id: id14a.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id14a.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id14a.mgr, taskId: t14a, processState: "live" });
  db.appendEvent({ id: `evt-${sfx}-14a-report`, ts: now, managerSessionId: id14a.mgr, workerSessionId: id14a.wkr, taskId: t14a, kind: "worker_report", detail: { status: "done" } });
  db.appendEvent({ id: `evt-${sfx}-14a-consumed`, ts: now, managerSessionId: id14a.mgr, workerSessionId: id14a.wkr, taskId: t14a, kind: "message_worker", detail: { text: "fix the blocking finding" } });
  const derived14a = deriveCrashOrphanedWorkers(db, [db.getSession(id14a.mgr), db.getSession(id14a.wkr)]);
  const c14a = derived14a.find((c) => c.workerSessionId === id14a.wkr);
  check("(14a) THE RED-CATCHING CASE: reportedState is null + awaitingReview is false — the report was already CONSUMED by a follow-up directive", c14a?.reportedState === null && c14a?.awaitingReview === false);
  sessions.recoverCrashOrphanedWorkers(derived14a, { resumeOne: () => true });
  await flush();
  check("(14a) the manager's summary nudge does NOT claim this worker is awaiting review/merge",
    !pty.getPending(id14a.mgr).some((m) => m.includes("[loom:crash-recovered]") && /awaiting your review\/merge/i.test(m)));
  // Closes a vacuous-pass hole (code-review round, card 959a5fb7): the absence check above would ALSO
  // pass if the manager's summary nudge were suppressed entirely for this shape — proving nothing about
  // the actual fix. Pin that the manager DID receive its ordinary recovered-count summary alongside the
  // absent clause, so this test can only pass because the awaiting-review clause was specifically omitted.
  check("(14a) the manager DID receive its ordinary summary nudge (the absence above isn't from a suppressed nudge)",
    pty.getPending(id14a.mgr).some((m) => m.includes("[loom:crash-recovered]") && /1 of your 1 in-flight worker\(s\) were recovered/i.test(m)));
  check("(14a) the worker gets the ordinary continue-your-task nudge instead of being silently parked as awaiting review",
    pty.getPending(id14a.wkr).some((m) => m.includes("[loom:crash-recovered]") && /continue your assigned task/i.test(m)));

  // (14b) NEGATIVE CONTROL — a genuinely UNCONSUMED worker_report(done) (same shape as (14a) minus the
  // message_worker event) still IS announced as awaiting review/merge. Proves (14a)'s green result comes
  // from the consumption check specifically, not from some unrelated change that suppresses the clause
  // for every worker unconditionally.
  const id14b = { mgr: `cow-mgr14b-${sfx}`, wkr: `cow-wkr14b-${sfx}` };
  const t14b = mkTask(`cow-t14b-${sfx}`, P.proj);
  mkSession({ id: id14b.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id14b.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id14b.mgr, taskId: t14b, processState: "live" });
  db.appendEvent({ id: `evt-${sfx}-14b-report`, ts: now, managerSessionId: id14b.mgr, workerSessionId: id14b.wkr, taskId: t14b, kind: "worker_report", detail: { status: "done" } });
  const derived14b = deriveCrashOrphanedWorkers(db, [db.getSession(id14b.mgr), db.getSession(id14b.wkr)]);
  const c14b = derived14b.find((c) => c.workerSessionId === id14b.wkr);
  check("(14b) NEGATIVE CONTROL: an unconsumed report still reads awaitingReview:true", c14b?.awaitingReview === true);
  sessions.recoverCrashOrphanedWorkers(derived14b, { resumeOne: () => true });
  await flush();
  check("(14b) NEGATIVE CONTROL: the manager's summary nudge STILL announces this genuinely-pending report as awaiting review/merge",
    pty.getPending(id14b.mgr).some((m) => m.includes("[loom:crash-recovered]") && /awaiting your review\/merge/i.test(m)));
  check("(14b) NEGATIVE CONTROL: the worker does NOT get the continue-nudge (it's genuinely just awaiting merge)",
    !pty.getPending(id14b.wkr).some((m) => m.includes("[loom:crash-recovered]") && /continue your assigned task/i.test(m)));

  // (14c) the awaiting-review clause now points at worker_report_get as the durable, authoritative read
  // (DoD-5) — corroborated by a second, independent specimen the same day (a notice that arrived AFTER
  // its durable report was already superseded).
  check("(14c) the awaiting-review clause points the manager at worker_report_get as the authoritative read",
    pty.getPending(id14b.mgr).some((m) => /worker_report_get/i.test(m) && /authoritative/i.test(m)));

  // ============================ (15) BLOCKED — card db05e657 ruling ==================================
  // A worker whose LAST report is worker_report(blocked), never since resolved: RED under the pre-fix
  // code (deriveCrashOrphanedWorkers used to set awaitingReview true ONLY for status==="done" — a blocked
  // report always read awaitingReview:false, so it was BOTH omitted from the summary's "awaiting your
  // review/merge" count AND handed the generic "continue your assigned task" nudge it structurally cannot
  // act on). GREEN after: announced in the summary (ruling 1 — blocked counts like done) but NOT the
  // continue-nudge (ruling 2 — it can't continue); instead a distinct nudge reminding it to re-state its
  // blocker to its manager.
  const id15 = { mgr: `cow-mgr15-${sfx}`, wkr: `cow-wkr15-${sfx}` };
  const t15 = mkTask(`cow-t15-${sfx}`, P.proj);
  mkSession({ id: id15.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id15.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id15.mgr, taskId: t15, processState: "live" });
  db.appendEvent({ id: `evt-${sfx}-15`, ts: now, managerSessionId: id15.mgr, workerSessionId: id15.wkr, taskId: t15, kind: "worker_report", detail: { status: "blocked", summary: "need creds", needs: "API key" } });
  const derived15 = deriveCrashOrphanedWorkers(db, [db.getSession(id15.mgr), db.getSession(id15.wkr)]);
  const c15 = derived15.find((c) => c.workerSessionId === id15.wkr);
  check("(15) reportedState is 'blocked' + awaitingReview true", c15?.reportedState === "blocked" && c15?.awaitingReview === true);
  sessions.recoverCrashOrphanedWorkers(derived15, { resumeOne: () => true });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  // MAJOR 1 (review round): the summary sentence must NOT call a blocked-only recovery "reported done ...
  // awaiting your review/merge" — nothing was reported done, there is nothing to merge. It must instead
  // say the worker reported BLOCKED and is awaiting an ANSWER, in its own distinct clause.
  check("(15) the manager's summary nudge announces it as reported BLOCKED, awaiting an answer (its own clause, not the done/merge one)",
    pty.getPending(id15.mgr).some((m) => m.includes("[loom:crash-recovered]") && /reported BLOCKED/.test(m) && /waiting on an answer from you/i.test(m)));
  check("(15) THE MAJOR-1 REGRESSION GUARD: the summary nudge does NOT say 'reported done' or 'awaiting your review/merge' — nothing was reported done, nothing to merge",
    !pty.getPending(id15.mgr).some((m) => m.includes("[loom:crash-recovered]") && (/reported done/i.test(m) || /awaiting your review\/merge/i.test(m))));
  check("(15) the worker does NOT get the generic continue-your-task nudge — it structurally cannot continue",
    !pty.getPending(id15.wkr).some((m) => m.includes("[loom:crash-recovered]") && /continue your assigned task/i.test(m)));
  check("(15) the worker DOES get a distinct nudge naming its blocked report and telling it to re-state its blocker",
    pty.getPending(id15.wkr).some((m) => m.includes("[loom:crash-recovered]") && /blocked/i.test(m) && /re-state your blocker/i.test(m)));
  // card cfffeda6 (DoD-3): a loose regex can't catch wording DRIFT between this path's copy and the
  // daemon-restart/watchdog copies — pin the shared builder's exact wording. bootDiagnosticsClause is
  // genuinely dynamic (a real timestamp) so only THAT slice is shape-checked, not byte-compared.
  {
    const prefix15 = "[loom:crash-recovered] The daemon crashed and Loom auto-resumed you on relaunch.";
    const bodyNoExtra15 = buildBlockedResumeNudgeBody(prefix15, "");
    const msg15 = pty.getPending(id15.wkr).find((m) => m.includes("[loom:crash-recovered]") && /re-state your blocker/i.test(m));
    check("(15) the nudge body is byte-identical to buildBlockedResumeNudgeBody's output (boot-diagnostics clause aside)",
      !!msg15 && msg15.startsWith(bodyNoExtra15) && msg15.endsWith(RESUME_NUDGE_TAIL) &&
      /^ Boot started .+\.$/.test(msg15.slice(bodyNoExtra15.length, msg15.length - RESUME_NUDGE_TAIL.length)));
  }

  // (15b) ALSO FIX (review round): the clean-stop variant of the blocked nudge was unexercised — every
  // sibling branch (generic continue-nudge) has a clean-stop/[loom:daemon-restarted] test, this one didn't.
  const id15b = { mgr: `cow-mgr15b-${sfx}`, wkr: `cow-wkr15b-${sfx}` };
  const t15b = mkTask(`cow-t15b-${sfx}`, P.proj);
  mkSession({ id: id15b.mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
  mkSession({ id: id15b.wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: id15b.mgr, taskId: t15b, processState: "live" });
  db.appendEvent({ id: `evt-${sfx}-15b`, ts: now, managerSessionId: id15b.mgr, workerSessionId: id15b.wkr, taskId: t15b, kind: "worker_report", detail: { status: "blocked", summary: "need creds", needs: "API key" } });
  const derived15b = deriveCrashOrphanedWorkers(db, [db.getSession(id15b.mgr), db.getSession(id15b.wkr)]);
  sessions.recoverCrashOrphanedWorkers(derived15b, { resumeOne: () => true, shutdownMarker: cleanMarker });
  await flush(); // card df5e37e7 — let the deferred manager/worker nudge settle
  check("(15b) CLEAN-STOP variant: the blocked worker's nudge uses [loom:daemon-restarted], NOT [loom:crash-recovered]",
    pty.getPending(id15b.wkr).some((m) => m.includes("[loom:daemon-restarted]") && /blocked/i.test(m) && /re-state your blocker/i.test(m)));
  check("(15b) CLEAN-STOP variant: it still does NOT get the generic continue-your-task nudge",
    !pty.getPending(id15b.wkr).some((m) => /continue your assigned task/i.test(m)));
  // card cfffeda6 (DoD-3): same pin as (15), for the OTHER cleanStop branch's copy.
  {
    const prefix15b = `[loom:daemon-restarted] ${RESTART_ORIGIN_UNKNOWN} The daemon was stopped and restarted (not a crash).`;
    const bodyNoExtra15b = buildBlockedResumeNudgeBody(prefix15b, "");
    const msg15b = pty.getPending(id15b.wkr).find((m) => m.includes("[loom:daemon-restarted]") && /re-state your blocker/i.test(m));
    // Card 7d3899cb: this is the NO-restart-intent branch — a human Ctrl-C and a genuine crash present
    // identically here (the card's own filed finding), so the origin genuinely CANNOT be positively
    // attributed to the owner; it must read as unknown, never invented as owner-initiated.
    check("(15b) the nudge carries the explicit unknown-origin class, never claims agent-initiated",
      !!msg15b && msg15b.includes(RESTART_ORIGIN_UNKNOWN) && !msg15b.includes(RESTART_ORIGIN_AGENT));
    check("(15b) the nudge body is byte-identical to buildBlockedResumeNudgeBody's output (boot-diagnostics clause aside)",
      !!msg15b && msg15b.startsWith(bodyNoExtra15b) && msg15b.endsWith(RESUME_NUDGE_TAIL) &&
      /^ Boot started .+\.$/.test(msg15b.slice(bodyNoExtra15b.length, msg15b.length - RESUME_NUDGE_TAIL.length)));
  }

  // ============================ (16) PARKED-KICKOFF ESCALATION ON THE CRASH PATH (card 7970db77) ========
  // b03e636c's `escalateParkedKickoffAtBoot` used to bail outright on a TASKED worker, trusting
  // `tickIdleWorkers`'s periodic cadence to cover it — but `tickIdleWorkers`'s own classifier
  // (classifyIdleWorker) has no visibility into the `origin:"kickoff"` marker at all, and this very
  // crash path's own generic continuation nudge (below) starts a real first turn before that classifier
  // ever gets a chance to look, permanently hiding that the ORIGINAL kickoff never confirmed — the exact
  // race this card's own hermetic probe first demonstrated RED. These cases drive the REAL
  // `recoverCrashOrphanedWorkers` end-to-end, proving the widened `escalateParkedKickoffAtBoot` is now
  // consulted there too, BEFORE the per-worker continuation nudge, for a TASKED worker.
  const appendParkedKickoff16 = (mgr, wkr, task, root) => db.appendEvent({
    id: `evt-${root}`, ts: now, managerSessionId: mgr, workerSessionId: wkr, taskId: task,
    kind: "session_message_gave_up",
    detail: { msgId: root, rootMsgId: root, chainDepth: 1, outcome: "parked", origin: "kickoff" },
  });

  // (16a) POSITIVE: tasked + marker escalates exactly once, with NO continuation nudge.
  {
    const mgr = `cow-mgr16a-${sfx}`, wkr = `cow-wkr16a-${sfx}`;
    const task = mkTask(`cow-t16a-${sfx}`, P.proj);
    mkSession({ id: mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
    mkSession({ id: wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: mgr, taskId: task, processState: "live" });
    const root = `root-16a-${sfx}`;
    appendParkedKickoff16(mgr, wkr, task, root);
    const derived = deriveCrashOrphanedWorkers(db, [db.getSession(mgr), db.getSession(wkr)]);
    sessions.recoverCrashOrphanedWorkers(derived, { resumeOne: () => true });
    await flush();
    check("(16a) the worker's queue gets NOTHING — no continuation nudge ran", pty.getPending(wkr).length === 0);
    check("(16a) the manager's queue gets exactly the escalation", pty.getPending(mgr).filter((m) => m.startsWith("[loom:worker-spawn-broken]")).length === 1);
    const escalated = db.listEventsForWorker(wkr).filter((e) => e.kind === "kickoff_confirm_escalated" && e.detail?.rootMsgId === root);
    check("(16a) a durable kickoff_confirm_escalated(source:\"boot\") record was appended", escalated.length === 1 && escalated[0].detail?.source === "boot");
  }

  // (16b) CONTROL: a tasked sibling with NO parked-kickoff marker gets the ordinary nudge (unaffected).
  {
    const mgr = `cow-mgr16b-${sfx}`, wkr = `cow-wkr16b-${sfx}`;
    const task = mkTask(`cow-t16b-${sfx}`, P.proj);
    mkSession({ id: mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
    mkSession({ id: wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: mgr, taskId: task, processState: "live" });
    const derived = deriveCrashOrphanedWorkers(db, [db.getSession(mgr), db.getSession(wkr)]);
    sessions.recoverCrashOrphanedWorkers(derived, { resumeOne: () => true });
    await flush();
    check("(16b) CONTROL: a tasked worker with no marker gets the normal continuation nudge", pty.getPending(wkr).some((m) => m.includes("[loom:crash-recovered]") && /continue your assigned task/i.test(m)));
    check("(16b) CONTROL: no escalation notice is sent to the manager", pty.getPending(mgr).filter((m) => m.startsWith("[loom:worker-spawn-broken]")).length === 0);
  }

  // (16c)-(16g) EACH DISCRIMINATOR STANDS DOWN. (16c) is a UNIT check only — see its own note below;
  // (16d)-(16g) go through the real recoverCrashOrphanedWorkers end-to-end.
  {
    // (16c) UNIT CHECK of the PERSISTED w.busy guard — NOT a crash-path reachability claim. In the REAL
    // crash boot sequence, `recoverStaleSessions()` ALWAYS zeroes every live/starting session's `busy`
    // column (worker AND manager) BEFORE `recoverCrashOrphanedWorkers` ever runs — the same fact
    // 3d72900f's own record already establishes for the manager case. So `w.busy=true` reaching THIS
    // function is not a reachable crash-path state; this case only proves the discriminator itself
    // still fires correctly when called directly against a `busy:true` row (skipping
    // `recoverStaleSessions()`, unlike every other case here). (16d) below — the busyAtCrashBySessionId
    // map — is the genuinely representative crash-path check for busy-at-capture.
    const mgr = `cow-mgr16c-${sfx}`, wkr = `cow-wkr16c-${sfx}`;
    const task = mkTask(`cow-t16c-${sfx}`, P.proj);
    mkSession({ id: mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
    mkSession({ id: wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: mgr, taskId: task, processState: "live" });
    db.setBusy(wkr, true);
    appendParkedKickoff16(mgr, wkr, task, `root-16c-${sfx}`);
    const derived = deriveCrashOrphanedWorkers(db, [db.getSession(mgr), db.getSession(wkr)]);
    sessions.recoverCrashOrphanedWorkers(derived, { resumeOne: () => true });
    await flush();
    check("(16c) UNIT CHECK: the PERSISTED w.busy guard stands the escalation down when set directly — the normal nudge runs instead", pty.getPending(wkr).some((m) => /continue your assigned task/i.test(m)));
    check("(16c) no escalation notice is sent to the manager", pty.getPending(mgr).filter((m) => m.startsWith("[loom:worker-spawn-broken]")).length === 0);
  }
  {
    // (16d) `busyAtCrashBySessionId` — THE NEW WIRING: the session row itself is busy:false (mirroring
    // 3d72900f/397ff972's own "the persisted row is already zeroed by the time this runs" reality), and
    // ONLY the pre-flip captured map carries the real pre-crash busy state through to THIS worker-level
    // call site (not just the manager-level one it previously fed exclusively).
    const mgr = `cow-mgr16d-${sfx}`, wkr = `cow-wkr16d-${sfx}`;
    const task = mkTask(`cow-t16d-${sfx}`, P.proj);
    mkSession({ id: mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
    mkSession({ id: wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: mgr, taskId: task, processState: "live" }); // busy:false, persisted
    appendParkedKickoff16(mgr, wkr, task, `root-16d-${sfx}`);
    const derived = deriveCrashOrphanedWorkers(db, [db.getSession(mgr), db.getSession(wkr)]);
    check("(16d) setup: the persisted row really is busy:false", db.getSession(wkr)?.busy === false);
    sessions.recoverCrashOrphanedWorkers(derived, { resumeOne: () => true, busyAtCrashBySessionId: new Map([[wkr, true]]) });
    await flush();
    check("(16d) THE REPRODUCTION: the PRE-FLIP captured busy flag (keyed by the WORKER's own id) stands the escalation down — the normal nudge runs instead", pty.getPending(wkr).some((m) => /continue your assigned task/i.test(m)));
    check("(16d) no escalation notice is sent to the manager", pty.getPending(mgr).filter((m) => m.startsWith("[loom:worker-spawn-broken]")).length === 0);
  }
  {
    // (16d-without-capture): the SAME fixture as (16d) but with NO busyAtCrashBySessionId map passed at
    // all — proves (16d)'s stand-down was the captured value's doing, not a fixture-wide default.
    const mgr = `cow-mgr16dx-${sfx}`, wkr = `cow-wkr16dx-${sfx}`;
    const task = mkTask(`cow-t16dx-${sfx}`, P.proj);
    mkSession({ id: mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
    mkSession({ id: wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: mgr, taskId: task, processState: "live" });
    const root = `root-16dx-${sfx}`;
    appendParkedKickoff16(mgr, wkr, task, root);
    const derived = deriveCrashOrphanedWorkers(db, [db.getSession(mgr), db.getSession(wkr)]);
    sessions.recoverCrashOrphanedWorkers(derived, { resumeOne: () => true }); // no busyAtCrashBySessionId at all
    await flush();
    check("(16d-without-capture) WITHOUT a captured busy map, the SAME fixture escalates normally", db.listEventsForWorker(wkr).filter((e) => e.kind === "kickoff_confirm_escalated" && e.detail?.rootMsgId === root).length === 1);
  }
  {
    // (16e) queued pending direction — read LIVE from listUnresolvedQueuedMessagesForWorker, now scoped
    // to the WORKER's own id (previously this call site only ever read it for a managerId).
    const mgr = `cow-mgr16e-${sfx}`, wkr = `cow-wkr16e-${sfx}`;
    const task = mkTask(`cow-t16e-${sfx}`, P.proj);
    mkSession({ id: mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
    mkSession({ id: wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: mgr, taskId: task, processState: "live" });
    appendParkedKickoff16(mgr, wkr, task, `root-16e-${sfx}`);
    db.appendEvent({ id: `evt-16e-queued-${sfx}`, ts: now, managerSessionId: mgr, workerSessionId: wkr, taskId: task, kind: "session_message_queued", detail: { msgId: `q-16e-${sfx}` } });
    const derived = deriveCrashOrphanedWorkers(db, [db.getSession(mgr), db.getSession(wkr)]);
    sessions.recoverCrashOrphanedWorkers(derived, { resumeOne: () => true });
    await flush();
    check("(16e) NEGATIVE CONTROL: queued pending direction stands the escalation down — the normal nudge runs instead", pty.getPending(wkr).some((m) => /continue your assigned task/i.test(m)));
    check("(16e) no escalation notice is sent to the manager", pty.getPending(mgr).filter((m) => m.startsWith("[loom:worker-spawn-broken]")).length === 0);
  }
  {
    // (16f) any worker_report ever recorded.
    const mgr = `cow-mgr16f-${sfx}`, wkr = `cow-wkr16f-${sfx}`;
    const task = mkTask(`cow-t16f-${sfx}`, P.proj);
    mkSession({ id: mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
    mkSession({ id: wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: mgr, taskId: task, processState: "live" });
    appendParkedKickoff16(mgr, wkr, task, `root-16f-${sfx}`);
    db.appendEvent({ id: `evt-16f-report-${sfx}`, ts: now, managerSessionId: mgr, workerSessionId: wkr, taskId: task, kind: "worker_report", detail: { status: "progress", summary: "still going" } });
    const derived = deriveCrashOrphanedWorkers(db, [db.getSession(mgr), db.getSession(wkr)]);
    sessions.recoverCrashOrphanedWorkers(derived, { resumeOne: () => true });
    await flush();
    check("(16f) NEGATIVE CONTROL: any worker_report ever recorded stands the escalation down — the normal nudge runs instead", pty.getPending(wkr).some((m) => /continue your assigned task/i.test(m)));
    check("(16f) no escalation notice is sent to the manager", pty.getPending(mgr).filter((m) => m.startsWith("[loom:worker-spawn-broken]")).length === 0);
  }
  {
    // (16g) a non-empty on-disk engine transcript — a real turn ran despite turnSeq:0.
    const mgr = `cow-mgr16g-${sfx}`, wkr = `cow-wkr16g-${sfx}`;
    const task = mkTask(`cow-t16g-${sfx}`, P.proj);
    const eng = `eng-16g-${sfx}`;
    mkSession({ id: mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
    mkSession({ id: wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: mgr, taskId: task, processState: "live", engineSessionId: eng });
    transcriptDirs.push(writeTranscript(os.tmpdir(), eng));
    appendParkedKickoff16(mgr, wkr, task, `root-16g-${sfx}`);
    const derived = deriveCrashOrphanedWorkers(db, [db.getSession(mgr), db.getSession(wkr)]);
    sessions.recoverCrashOrphanedWorkers(derived, { resumeOne: () => true });
    await flush();
    check("(16g) NEGATIVE CONTROL: a non-empty on-disk engine transcript stands the escalation down — the normal nudge runs instead", pty.getPending(wkr).some((m) => /continue your assigned task/i.test(m)));
    check("(16g) no escalation notice is sent to the manager", pty.getPending(mgr).filter((m) => m.startsWith("[loom:worker-spawn-broken]")).length === 0);
  }

  // (16h) NO-DOUBLE-NOTICE ACROSS TWO SIMULATED CRASHES: recoverCrashOrphanedWorkers called twice for
  // the same still-parked candidate (a second crash, nothing resolved in between).
  {
    const mgr = `cow-mgr16h-${sfx}`, wkr = `cow-wkr16h-${sfx}`;
    const task = mkTask(`cow-t16h-${sfx}`, P.proj);
    mkSession({ id: mgr, projId: P.proj, agentId: P.agent, role: "manager", processState: "live" });
    mkSession({ id: wkr, projId: P.proj, agentId: P.agent, role: "worker", parentSessionId: mgr, taskId: task, processState: "live" });
    const root = `root-16h-${sfx}`;
    appendParkedKickoff16(mgr, wkr, task, root);
    const derived = deriveCrashOrphanedWorkers(db, [db.getSession(mgr), db.getSession(wkr)]);

    sessions.recoverCrashOrphanedWorkers(derived, { resumeOne: () => true });
    await flush();
    check("(16h) crash #1 escalates exactly once", pty.getPending(mgr).filter((m) => m.startsWith("[loom:worker-spawn-broken]")).length === 1);

    sessions.recoverCrashOrphanedWorkers(derived, { resumeOne: () => true });
    await flush();
    check("(16h) NO-DOUBLE-NOTICE: crash #2 does NOT re-send the same notice", pty.getPending(mgr).filter((m) => m.startsWith("[loom:worker-spawn-broken]")).length === 1);
    const escalatedEvents = db.listEventsForWorker(wkr).filter((e) => e.kind === "kickoff_confirm_escalated" && e.detail?.rootMsgId === root);
    check("(16h) exactly one durable kickoff_confirm_escalated record exists across both crashes", escalatedEvents.length === 1);
  }

} finally {
  console.log = realLog;
  console.warn = realWarn;
  db.close();
  for (const repo of repoRoots) {
    try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  for (const dir of transcriptDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  fs.rmSync(process.env.LOOM_HOME, { recursive: true, force: true });
  try { fs.rmSync(sandboxHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a crash-orphaned worker (exited+resumable+parented+task in_progress) is derived from the pre-archive recoverStaleSessions snapshot, survives the boot-backstop auto-archive AND Pass B worktree-GC (via protectedSessionIds), and reappears in its manager's worker_list once resumed for real; a done-but-unmerged worker is recovered for visibility without a stray 'continue' nudge (a LATER merge_rejected does NOT supersede that report — card db05e657 unified this with worker_list's own projection); a landed/recycled/pre-archived worker is never resurrected; a parked worker/manager is resumed but never nudged (usage hold honored); a manager whose workers ALL fail to resume still gets a summary nudge; an unprotected control worker's worktree IS reclaimed (proving protection mattered); a worker whose manager can't be resumed is left untouched in its clean exited+archived state, not half-resumed; a worker wrongly stale-flagged 'dead' by an earlier watcher race is re-verified live and recovered (healing the flag) instead of silently stranding its manager, while a genuinely-dead sibling is still excluded WITH a logged reason; a manager with zero surviving worker candidates still gets an independent resume attempt, with any genuine failure logged instead of swallowed; a BLOCKED report is announced in the summary like a done one but gets a distinct 're-state your blocker' nudge instead of the generic continue-nudge it cannot act on; and (card 7970db77) a TASKED worker holding an unresolved parked kickoff now escalates on this crash path too, instead of silently getting the generic continue-nudge that would otherwise start a confused first turn and permanently hide the dead kickoff."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
