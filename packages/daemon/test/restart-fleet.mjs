import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Multi-session fleet restart/resume test (P1 17df54c5). NO claude, NO live daemon, NO process.exit —
// drives SessionService + the restart module directly against an isolated LOOM_HOME. Proves the fix
// for "daemon_restart resumes ONLY the requesting manager": the WHOLE live cross-project fleet is
// captured, protected, and resumed.
//
//   (1) CAPTURE — liveFleetResumeSet() enumerates EVERY live session across ALL projects (managers,
//       workers, plain, even a rate-limited/parked one), with role + manager linkage preserved, and
//       EXCLUDES exited + archived sessions.
//   (2) RESUME-ON-BOOT — resumeFleetOnBoot() re-resumes every captured session (injecting nothing into
//       the resume itself); the REQUESTER gets its "code is live" re-prompt, other managers a neutral
//       continuation note, workers their task nudge, a plain session NOTHING; a PARKED session is
//       resumed live but its nudge/pending replay are WITHHELD (usage hold honored); pending FIFOs are
//       replayed in order BEFORE the nudge; an unresumable session lands in `failed` with no nudge.
//   (3) PROTECTION — with protectedSessionIds == the full resumed set, the boot reconcile touches NONE
//       of the fleet's worktrees (every project's workers survive); WITHOUT it the same worktrees are
//       reclaimed (so the protection — not luck — is what saves the whole fleet).
//   (4) BACK-COMPAT — an OLD-format intent (flat workerSessionIds, no `resume`) is tolerated: it
//       degrades to the requester + its workers without crashing; the NEW `resume` array round-trips.
// Run: 1) build daemon, 2) node test/restart-fleet.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-rf-home-${Date.now()}-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });

// @decision 668bc52c — sandbox HOME/USERPROFILE to a managed temp dir BEFORE importing dist; this test
// writes a real transcript fixture via engineTranscriptPath() below, which must never land under the
// real os.homedir().
const sandboxHome = path.join(os.tmpdir(), `loom-rf-sbhome-${Date.now()}-${process.pid}`);
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE
process.env.HOME = sandboxHome;        // POSIX: os.homedir() reads HOME
// @decision a92a0913 — also delete an ambient CLAUDE_CONFIG_DIR: claudeConfigHome() reads it ahead of
// os.homedir(), so an inherited value would bypass the HOME/USERPROFILE override above entirely.
delete process.env.CLAUDE_CONFIG_DIR;

const restart = await import("../dist/orchestration/restart.js");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { RESUME_NUDGE_TAIL, buildBlockedResumeNudgeBody, RESTART_ORIGIN_AGENT } = await import("../dist/orchestration/resume-nudge.js");
// Card 062fa934, Code Review CRITICAL — every resumeFleetOnBoot call below must inject this explicitly;
// see _deploy-staleness-fixture.mjs's own doc for the reproduced incident (a turbo cache-hit build
// replaying a stale build-info.json flipped `deploySignatureMismatch:true`, withholding the "now LIVE"
// wording several checks below assert unconditionally).
const { CLEAN_STALENESS } = await import("./_deploy-staleness-fixture.mjs");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=rf@loom -c user.name=rf";
const now = new Date().toISOString();
const future = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // +1h: a live park
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
// Card df5e37e7: resumeFleetOnBoot's manager/worker(/assistant) continuation nudge is now deferred behind
// PtyHost.waitForMcpSeen — a real async hop (even off an already-resolved promise, `.then()` still
// schedules a microtask). A single macrotask flush after each resumeFleetOnBoot call guarantees every
// deferred nudge's microtask chain has settled before the next getPending() assertion reads it — the
// dedicated mcp-ready-gate.mjs test covers the primitive's OWN timing (queued/delivered/timeout/dead-
// session) in detail; this file only needs the eventual ROUTING/ORDERING semantics, unaffected by the defer.
const flush = () => new Promise((r) => setTimeout(r, 0));

// A minimal PTY stub: a resumed pty is not-ready, so every enqueueStdin QUEUES (host.ts's ready-gated
// path) and getPending returns a copy — exactly what the boot resume + replay rely on. Claude-free.
// waitForMcpSeen resolves TRUE immediately (Promise.resolve) — this file tests nudge ROUTING/ORDERING
// semantics, not the mcpSeen gate's own timing (see mcp-ready-gate.mjs for that), so the defer should
// settle as fast as possible here.
class PtyStub {
  constructor() { this.q = new Map(); }
  isAlive() { return false; } // resumed rows are not-live; let resume()'s already-live short-circuit fall through to spawn/guards
  enqueueStdin(id, text) { const a = this.q.get(id) ?? []; a.push(text); this.q.set(id, a); return { delivered: false, position: a.length }; }
  getPending(id) { return [...(this.q.get(id) ?? [])]; }
  isComposerDirty() { return false; } // claude-free stub: no live composer to be dirty — liveFleetResumeSet() calls this per session
  waitForMcpSeen() { return Promise.resolve(true); }
}

const db = new Db();
const pty = new PtyStub();
const sessions = new SessionService(db, pty, new OrchestrationControl());

// Seed helpers — distinct ids so sections don't interfere.
const mkProject = (id, repo) => db.insertProject({ id, name: id, repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
const mkAgent = (id, projId) => db.insertAgent({ id, projectId: projId, name: "t", startupPrompt: "", position: 0 });
const mkTask = (id, projId, columnKey = "in_progress") => db.insertTask({ id, projectId: projId, title: id, body: "", columnKey, position: 1, createdAt: now, updatedAt: now });
// A HELD card (Board Hold Model): non-terminal column, but the owner's brake is set — hasPendingBoardWork
// must treat this the same as no card at all (excluded, not "pending").
const mkHeldTask = (id, projId) => db.insertTask({ id, projectId: projId, title: id, body: "", columnKey: "in_progress", position: 1, held: true, createdAt: now, updatedAt: now });
function mkSession(o) {
  db.insertSession({
    id: o.id, projectId: o.projId, agentId: o.agentId, engineSessionId: o.engineSessionId ?? `eng-${o.id}`,
    // cwd defaults to a REAL dir (os.tmpdir) — liveFleetResumeSet() now filters out sessions whose cwd
    // is gone (the ghost-resume guard), so a non-existent default would wrongly drop every seeded row.
    title: null, cwd: o.cwd ?? os.tmpdir(), processState: o.processState ?? "live", resumability: "unknown",
    busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: o.role ?? null, parentSessionId: o.parentSessionId ?? null,
    taskId: o.taskId ?? null, worktreePath: o.worktreePath ?? null, branch: o.branch ?? null,
  });
  if (o.archived) db.archiveSession(o.id);
  if (o.parkedUntil) db.setRateLimitedUntil(o.id, o.parkedUntil, "usage limit — parked");
  if (o.busy) db.setBusy(o.id, true); // busy-at-capture (card b5664b5b Problem B)
}

const repoRoots = [];
const transcriptDirs = []; // real ~/.claude/projects/<encoded> dirs created for the ghost-resume test
try {
  // ============================ (1) CAPTURE — liveFleetResumeSet ============================
  // Project A: managerA + 2 workers (one PARKED) + a plain session. Project B: managerB + 1 worker.
  // Noise that must be EXCLUDED: an exited worker, and an archived (but otherwise live) worker.
  const A = { proj: `rf-A-${sfx}`, agent: `rf-A-ag-${sfx}` };
  const B = { proj: `rf-B-${sfx}`, agent: `rf-B-ag-${sfx}` };
  mkProject(A.proj, "/tmp/rf-A"); mkAgent(A.agent, A.proj);
  mkProject(B.proj, "/tmp/rf-B"); mkAgent(B.agent, B.proj);
  const id = {
    mgrA: `rf-mgrA-${sfx}`, wkrA1: `rf-wkrA1-${sfx}`, wkrA2: `rf-wkrA2-${sfx}`, plainA: `rf-plainA-${sfx}`,
    mgrB: `rf-mgrB-${sfx}`, wkrB1: `rf-wkrB1-${sfx}`,
    exitedW: `rf-exited-${sfx}`, archivedW: `rf-archived-${sfx}`,
  };
  mkSession({ id: id.mgrA, projId: A.proj, agentId: A.agent, role: "manager" });
  mkSession({ id: id.wkrA1, projId: A.proj, agentId: A.agent, role: "worker", parentSessionId: id.mgrA, busy: true });
  mkSession({ id: id.wkrA2, projId: A.proj, agentId: A.agent, role: "worker", parentSessionId: id.mgrA, parkedUntil: future });
  mkSession({ id: id.plainA, projId: A.proj, agentId: A.agent, role: null }); // plain phase-1 session
  mkSession({ id: id.mgrB, projId: B.proj, agentId: B.agent, role: "manager" });
  mkSession({ id: id.wkrB1, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB });
  mkSession({ id: id.exitedW, projId: A.proj, agentId: A.agent, role: "worker", parentSessionId: id.mgrA, processState: "exited" });
  mkSession({ id: id.archivedW, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, archived: true });

  const fleet = sessions.liveFleetResumeSet();
  const byId = new Map(fleet.map((e) => [e.sessionId, e]));
  check("(1) capture returns exactly the 6 LIVE sessions across both projects", fleet.length === 6);
  check("(1) captures managerA (role manager, no parent)", byId.get(id.mgrA)?.role === "manager" && byId.get(id.mgrA)?.parentSessionId === null);
  check("(1) captures workerA1 with manager linkage", byId.get(id.wkrA1)?.role === "worker" && byId.get(id.wkrA1)?.parentSessionId === id.mgrA);
  check("(1) captures the busy-at-capture flag (workerA1 busy, managerA idle) — card b5664b5b Problem B",
    byId.get(id.wkrA1)?.busy === true && byId.get(id.mgrA)?.busy === false);
  check("(1) captures the PARKED workerA2 too (still live)", byId.has(id.wkrA2) && byId.get(id.wkrA2)?.parentSessionId === id.mgrA);
  check("(1) captures the plain (role-null) session", byId.has(id.plainA) && byId.get(id.plainA)?.role === null);
  check("(1) captures the OTHER project's managerB + workerB1", byId.get(id.mgrB)?.role === "manager" && byId.get(id.wkrB1)?.parentSessionId === id.mgrB);
  check("(1) EXCLUDES the exited worker", !byId.has(id.exitedW));
  check("(1) EXCLUDES the archived worker", !byId.has(id.archivedW));

  // ============================ (2) RESUME-ON-BOOT — resumeFleetOnBoot ============================
  // Build an intent from the capture, add a DEAD worker (resumeOne returns false) + a pending FIFO on
  // workerA1, and resume with managerA as the requester.
  const deadW = `rf-dead-${sfx}`;
  mkSession({ id: deadW, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB });
  // Card db05e657 (MAJOR 2 review fix): daemon_restart is the OTHER, mutually-exclusive boot-resume path
  // (index.ts picks resumeFleetOnBoot XOR recoverCrashOrphanedWorkers) — until this fix it never consulted
  // report state, so a `blocked` worker got the SAME generic "Continue your assigned task" text the crash
  // path was fixed to withhold from it. RED under the pre-fix code: this worker's nudge would say "Continue
  // your assigned task" instead of naming its blocked report.
  const blockedW = `rf-blocked-${sfx}`;
  mkSession({ id: blockedW, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, taskId: `rf-blocked-task-${sfx}` });
  db.appendEvent({ id: `rf-blocked-evt-${sfx}`, ts: now, managerSessionId: id.mgrB, workerSessionId: blockedW, kind: "worker_report", detail: { status: "blocked", summary: "need creds", needs: "API key" } });
  // Card 9f7c59f1: this daemon_restart path used to never silence a `done`-awaiting-review worker either
  // (unlike recoverCrashOrphanedWorkers, which always has) — RED under the pre-fix code: this worker would
  // get the SAME generic "Continue your assigned task" nudge as any ordinary mid-work worker, even though
  // its last report already stands unconsumed and there is nothing left for it to continue.
  const doneW = `rf-done-${sfx}`;
  mkSession({ id: doneW, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, taskId: `rf-done-task-${sfx}` });
  db.appendEvent({ id: `rf-done-evt-${sfx}`, ts: now, managerSessionId: id.mgrB, workerSessionId: doneW, kind: "worker_report", detail: { status: "done", summary: "shipped it" } });
  // Card 11b847e1: a SECOND manager in the SAME project as the requester (managerA/project A) — the
  // positive control for the cross-project redaction below. It carries a queued pending message (forces
  // `queuedIoReplayed > 0`, so it lands in the "affected"/full-re-orient branch exactly like managerB
  // does) purely to exercise that branch without needing a worker of its own.
  const mgrA2 = `rf-mgrA2-${sfx}`;
  mkSession({ id: mgrA2, projId: A.proj, agentId: A.agent, role: "manager" });
  // Card 11b847e1 (manager review follow-up): a Platform Lead, in its OWN reserved project (never equal
  // to managerA's project A, so it is "cross-project" by the SAME test `reasonClauseFor` uses) — the
  // Lead is deliberately carved OUT of that scoping, so this is the third arm: it must see the raw
  // reason despite being cross-project, unlike managerB. Also forced into the affected branch via a
  // queued pending message, same mechanism as mgrA2 above.
  const PLAT = { proj: `rf-plat-${sfx}`, agent: `rf-plat-ag-${sfx}` };
  mkProject(PLAT.proj, "/tmp/rf-plat"); mkAgent(PLAT.agent, PLAT.proj);
  const leadX = `rf-leadX-${sfx}`;
  // processState: "exited" — this is UNRELATED to resumeFleetOnBoot's own resume logic here (it reads
  // only the manually-built `resumeSet`/`entries` below, never DB processState, for the entry itself).
  // It matters for a DIFFERENT, cross-cutting feature sharing this same `db`: the "is a Platform Lead
  // live" lookup (`this.db.listAllSessions().find(role==="platform" && processState==="live")`) used to
  // notify a live Lead about a fleet-resume FAILURE (deadW, below, deliberately fails to resume). Leaving
  // leadX "live" would make it the (accidental) target of that unrelated failure notice — a 3rd enqueued
  // message this section doesn't expect — AND would leak into later sections (8i/8ii/8iii) that assert
  // "no live Lead exists" / a SPECIFIC other Lead is the one found. "exited" keeps leadX invisible to
  // that global lookup while still fully exercising this section's own resume/nudge path.
  mkSession({ id: leadX, projId: PLAT.proj, agentId: PLAT.agent, role: "platform", processState: "exited" });
  const resumeSet = [
    ...fleet,
    { sessionId: deadW, role: "worker", parentSessionId: id.mgrB },
    { sessionId: blockedW, role: "worker", parentSessionId: id.mgrB },
    { sessionId: doneW, role: "worker", parentSessionId: id.mgrB },
    { sessionId: mgrA2, role: "manager", parentSessionId: null },
    { sessionId: leadX, role: "platform", parentSessionId: null },
  ];
  const pendingSnap = {
    [id.wkrA1]: ["wkrA1 pending #1 (worker_report frame)", "wkrA1 pending #2"],
    [mgrA2]: ["mgrA2 pending #1"],
    [leadX]: ["leadX pending #1"],
  };
  const intent = { reason: "deploy merged daemon code", managerSessionId: id.mgrA, resume: resumeSet, pending: pendingSnap, requestedAt: now };

  const resumeCalls = [];
  const resumeOne = (sid) => { resumeCalls.push(sid); return sid !== deadW; }; // dead worker is unresumable
  const result = sessions.resumeFleetOnBoot(intent, { resumeOne, deployStaleness: CLEAN_STALENESS });
  await flush(); // let every deferred (manager/worker) continuation nudge's waitForMcpSeen().then(...) settle

  check("(2) every non-dead session resumed (10)", result.resumed.length === 10 && !result.resumed.includes(deadW));
  check("(2) the dead worker is in `failed`", result.failed.includes(deadW) && result.failed.length === 1);
  check("(2) the parked worker is reported skippedParked", result.skippedParked.includes(id.wkrA2) && result.skippedParked.length === 1);
  check("(2) resume injects NOTHING — resumeOne is called with a bare id only (no prompt arg)", resumeCalls.every((c) => typeof c === "string") && resumeCalls.length === 11);

  // Requester managerA: ONE message — its "code is now LIVE" re-prompt.
  const mgrAq = pty.getPending(id.mgrA);
  check("(2) requester gets exactly its 'code is live' re-prompt", mgrAq.length === 1 && mgrAq[0].includes("now LIVE") && mgrAq[0].includes("[loom:daemon-restarted]"));
  // Card fde10c75: CLEAN_STALENESS is available:false (a deliberate test fixture, per that file's own
  // header) — the requester's resume nudge must never fabricate a "[build: " stamp on an unavailable
  // signal. The POSITIVE (available:true) case is proven against a real repo checkout by
  // worker-run-gate-completion-nudge.mjs/merge-confirm-completion-nudge.mjs, which exercise the SAME
  // `buildStampSuffix` helper end-to-end; this fixture can't produce that branch (advisoryBuildStamp's
  // own unit tests, gate-status-emitted-build.mjs, already RED-prove the formula itself).
  check("(2, fde10c75) the requester's nudge carries NO fabricated build stamp when the signal is unavailable", !mgrAq[0].includes("[build: "));
  // Card b2dcf930: `deadW` above is unresumable, so `failed.length === 1` by the time this requester
  // nudge is built. The fleet clause must name that failure instead of unconditionally claiming the
  // whole fleet was resumed (RED-proofed by reverting this fix and re-running — see worker_report).
  check("(2) requester's fleet clause reflects the ACTUAL failed count, not an unconditional claim",
    mgrAq[0].includes("1 session(s) elsewhere in the fleet failed to resume") && !mgrAq[0].includes("the rest of the fleet across all projects was resumed too"));
  // workerA1: pending replayed IN ORDER, THEN the worker continuation nudge.
  const wA1q = pty.getPending(id.wkrA1);
  check("(2) workerA1 pending FIFO replayed in order before the nudge",
    wA1q.length === 3 && wA1q[0] === pendingSnap[id.wkrA1][0] && wA1q[1] === pendingSnap[id.wkrA1][1] && wA1q[2].includes("Continue your assigned task"));
  // Parked workerA2: resumed live, but NO nudge + NO replay (usage hold honored).
  check("(2) PARKED workerA2 received NO enqueued message (park honored)", pty.getPending(id.wkrA2).length === 0);
  // Plain session: resumed, no orchestration loop → no nudge.
  check("(2) plain session received NO nudge", pty.getPending(id.plainA).length === 0);
  // Other manager B: the neutral continuation note (NOT the requester's framing).
  const mgrBq = pty.getPending(id.mgrB);
  check("(2) other manager B gets the neutral 'you were resumed' note", mgrBq.length === 1 && mgrBq[0].includes("Another manager restarted") && !mgrBq[0].includes("now LIVE"));
  // Card 7d3899cb: THIS is the card's own specimen shape — a different project's manager, otherwise
  // given no other signal about who restarted the daemon. It must see the explicit origin class rather
  // than having to infer it from "Another manager restarted" prose alone (and never a project/session/
  // agent identity — see the card for why that would widen cross-project isolation).
  check("(2) the peer-project manager's nudge carries the explicit agent-initiated origin class, no identity",
    mgrBq[0].includes(RESTART_ORIGIN_AGENT) && !mgrBq[0].includes(id.mgrA));
  // Card 11b847e1: managerA's `intent.reason` is FREE TEXT ("deploy merged daemon code") — a peer-project
  // manager (managerB, project B, restart requested by managerA in project A) must NOT see it; the origin
  // class above is the ONLY signal it gets about who/why. RED under the pre-fix code (reverted this fix
  // and re-ran — see worker_report): mgrBq[0] contained the raw reason text verbatim.
  check("(2) the peer-project manager's nudge OMITS the requester's raw free-text reason (cross-project redaction)",
    !mgrBq[0].includes("deploy merged daemon code") && !mgrBq[0].includes("(reason:"));
  // Positive control: mgrA2 is in the SAME project as the requester (managerA/project A) and also lands
  // in the affected/full-re-orient branch (via its own queued pending message) — it DOES see the raw
  // reason, proving the redaction above is scoped to cross-project, not a blanket removal.
  const mgrA2q = pty.getPending(mgrA2);
  check("(2) SAME-project manager: pending replayed first, then its nudge",
    mgrA2q.length === 2 && mgrA2q[0] === pendingSnap[mgrA2][0]);
  check("(2) SAME-project manager's nudge DOES include the raw reason text (positive control)",
    mgrA2q[1].includes("deploy merged daemon code") && mgrA2q[1].includes("Another manager restarted") && mgrA2q[1].includes(RESTART_ORIGIN_AGENT));
  // Third arm (manager-review follow-up to 11b847e1): leadX is in its OWN project (rf-plat-*, never
  // equal to managerA's project A) — cross-project by the SAME test as managerB above — but it is a
  // PLATFORM (Lead) recipient, deliberately carved OUT of the project-isolation scoping (the Lead is not
  // a party to that boundary; see the src comment at the composition site). It must see the raw reason
  // despite being cross-project, unlike managerB's negative case just above.
  const leadXq = pty.getPending(leadX);
  check("(2) platform Lead: pending replayed first, then its nudge",
    leadXq.length === 2 && leadXq[0] === pendingSnap[leadX][0]);
  check("(2) platform Lead's nudge DOES include the raw reason text despite being cross-project (Lead carve-out)",
    leadXq[1].includes("deploy merged daemon code") && leadXq[1].includes("Another manager restarted") && leadXq[1].includes(RESTART_ORIGIN_AGENT));
  check("(2) other project's worker B1 gets the worker task nudge", pty.getPending(id.wkrB1).length === 1 && pty.getPending(id.wkrB1)[0].includes("Continue your assigned task"));
  check("(2) the dead (failed) worker received NO nudge", pty.getPending(deadW).length === 0);
  // card 547fcaaa: the worker daemon-restarted nudge no longer asserts unconditional worktree integrity —
  // "your worktree WIP is intact" was a hardcoded literal nothing here ever checked.
  check("(2) worker B1's nudge does NOT assert worktree integrity",
    !pty.getPending(id.wkrB1)[0].includes("WIP is intact"));
  check("(2) it instead points the worker at re-checking its worktree's state",
    /re-check your worktree's state/i.test(pty.getPending(id.wkrB1)[0]));
  // Card db05e657 (MAJOR 2 review fix): a worker whose LAST report is worker_report(blocked) must NOT get
  // this same generic "Continue your assigned task" nudge on the daemon_restart path either — it gets a
  // distinct nudge naming its blocked report, exactly like the crash-recovery path (crash-orphaned-workers.mjs).
  const blockedWq = pty.getPending(blockedW);
  check("(2) a BLOCKED worker does NOT get the generic 'Continue your assigned task' nudge on daemon_restart",
    blockedWq.length === 1 && !/continue your assigned task/i.test(blockedWq[0]));
  check("(2) it DOES get a distinct nudge naming its blocked report and telling it to re-state its blocker",
    /worker_report\(blocked\)/.test(blockedWq[0]) && /re-state your blocker/i.test(blockedWq[0]) && blockedWq[0].includes("[loom:daemon-restarted]"));
  // card cfffeda6 (DoD-3): a loose regex can't catch wording DRIFT between this path's copy and the crash
  // path's/watchdog's copies — pin the shared constant itself so a divergent re-wording fails here.
  check("(2) the blocked nudge body is BYTE-IDENTICAL to buildBlockedResumeNudgeBody's output",
    blockedWq[0] === buildBlockedResumeNudgeBody(
      `[loom:daemon-restarted] ${RESTART_ORIGIN_AGENT} The daemon was rebuilt + restarted and you were resumed.`,
    ) + RESUME_NUDGE_TAIL);
  // Card 7d3899cb: the daemon_restart path's nudge explicitly self-classifies as agent-initiated — the
  // ONLY class it can ever be, since resumeFleetOnBoot runs if-and-only-if a RestartIntent was captured.
  check("(2) the blocked nudge carries the explicit agent-initiated origin class",
    blockedWq[0].includes(RESTART_ORIGIN_AGENT));
  // Card 9f7c59f1: a worker whose LAST report is worker_report(done), still unconsumed, gets NO nudge at
  // all on the daemon_restart path either — mirrors recoverCrashOrphanedWorkers's identical silence (its
  // report already stands; there's nothing left for it to continue). RED under pre-9f7c59f1 code (it got
  // the generic "Continue your assigned task" nudge here, same trap the blocked case above used to hit).
  check("(2) a DONE-awaiting-review worker gets NO nudge at all on daemon_restart",
    pty.getPending(doneW).length === 0);

  // ============================ (3) PROTECTION — full set keeps every project's worktree ===========
  // Two real repos, each with a CLEAN (0-commit, safe-to-discard) worktree of an EXITED worker — i.e.
  // exactly what boot-reconcile would reclaim. With the full fleet protected, NEITHER is touched; run
  // unprotected and BOTH are reclaimed — so the protection (not the P0 work-guard) is what saved them.
  const P = [{ key: "PA" }, { key: "PB" }];
  for (const p of P) {
    p.proj = `rf-${p.key}-proj-${sfx}`; p.agent = `rf-${p.key}-ag-${sfx}`; p.task = `rf-${p.key}-task-${sfx}`;
    p.mgr = `rf-${p.key}-mgr-${sfx}`; p.worker = `rf-${p.key}-wkr-${sfx}`;
    p.repo = path.join(os.tmpdir(), `loom-rf-${p.key}-${sfx}`);
    repoRoots.push(p.repo);
    fs.mkdirSync(p.repo, { recursive: true });
    fs.writeFileSync(path.join(p.repo, "README.md"), `# ${p.key}\n`);
    execSync(`git init -q`, { cwd: p.repo });
    commitAll(p.repo, "init", GIT_ID);
    const wt = await createWorktree(p.repo, p.proj, p.task); // fresh branch at main — clean, 0-ahead
    p.worktreePath = wt.worktreePath; p.branch = wt.branch;
    mkProject(p.proj, p.repo); mkAgent(p.agent, p.proj); mkTask(p.task, p.proj, "done"); // TERMINAL card: boot keeps an OPEN-card worktree by policy, so only protection can be what saved it
    mkSession({ id: p.mgr, projId: p.proj, agentId: p.agent, role: "manager", cwd: p.repo });
    // Exited at boot (recoverStaleSessions equivalent) — Pass B's GC target absent protection.
    mkSession({ id: p.worker, projId: p.proj, agentId: p.agent, role: "worker", parentSessionId: p.mgr, taskId: p.task, worktreePath: p.worktreePath, branch: p.branch, cwd: p.worktreePath, processState: "exited" });
  }
  // Full-fleet protection set, derived the way boot does, from an intent naming both projects' workers.
  const protIntent = {
    reason: "deploy", managerSessionId: P[0].mgr, requestedAt: now,
    resume: P.flatMap((p) => [
      { sessionId: p.mgr, role: "manager", parentSessionId: null },
      { sessionId: p.worker, role: "worker", parentSessionId: p.mgr },
    ]),
  };
  const protectedIds = restart.protectedIdsFromIntent(protIntent);
  check("(3-pre) both project worktrees present before reconcile", P.every((p) => fs.existsSync(p.worktreePath)));
  check("(3) protected set spans BOTH projects' workers", P.every((p) => protectedIds.has(p.worker)));

  const rProt = await sessions.reconcileOrchestrationOnBoot(protectedIds);
  check("(3) protected reconcile touched no fleet worktree (0 finished, 0 pruned)", rProt.mergesFinished === 0 && rProt.worktreesPruned === 0);
  check("(3) BOTH projects' worktrees SURVIVE under full-fleet protection", P.every((p) => fs.existsSync(p.worktreePath)));

  const rUnprot = await sessions.reconcileOrchestrationOnBoot(); // no protection
  check("(3) WITHOUT protection the same worktrees are reclaimed (proves protection saved them)", P.every((p) => !fs.existsSync(p.worktreePath)));

  // ============================ (4) BACK-COMPAT — old-format intent tolerated ======================
  const oldIntent = { reason: "pre-deploy daemon", managerSessionId: id.mgrB, workerSessionIds: [id.wkrB1], requestedAt: now };
  const degraded = restart.resumeSetFromIntent(oldIntent);
  check("(4) old-format resumeSetFromIntent degrades to requester (manager) + its workers",
    degraded.length === 2 && degraded[0].sessionId === id.mgrB && degraded[0].role === "manager" && degraded[1].sessionId === id.wkrB1 && degraded[1].role === "worker" && degraded[1].parentSessionId === id.mgrB);
  const oldProt = restart.protectedIdsFromIntent(oldIntent);
  check("(4) old-format protectedIdsFromIntent covers the requester + its workers", oldProt.has(id.mgrB) && oldProt.has(id.wkrB1));
  // Boot resume over an old-format intent must not crash and must route the requester/worker nudges.
  const pty2 = new PtyStub();
  const sessions2 = new SessionService(db, pty2, new OrchestrationControl());
  const oldResult = sessions2.resumeFleetOnBoot(oldIntent, { resumeOne: () => true, deployStaleness: CLEAN_STALENESS });
  await flush(); // let the deferred requester/worker nudges settle
  check("(4) old-format boot resume brings back the requester + its workers without crashing", oldResult.resumed.length === 2 && oldResult.failed.length === 0);
  check("(4) old-format requester gets the 'code is live' re-prompt", pty2.getPending(id.mgrB).some((m) => m.includes("now LIVE")));
  check("(4) old-format worker gets the task nudge", pty2.getPending(id.wkrB1).some((m) => m.includes("Continue your assigned task")));

  // The NEW `resume` array round-trips through the on-disk intent file (write → read).
  restart.writeRestartIntent(intent);
  const readBack = restart.readRestartIntent();
  check("(4) NEW resume array round-trips on disk (full fleet persisted)",
    readBack && Array.isArray(readBack.resume) && readBack.resume.length === resumeSet.length && readBack.resume[0].sessionId === resumeSet[0].sessionId);
  restart.clearRestartIntent();

  // ============================ (5) GHOST-RESUME GUARD (worktree/cwd removed) ======================
  // A worker whose task merged + worktree was GC'd can still be flagged `live` with a VALID engine
  // transcript — the transcript lives under ~/.claude keyed by cwd, so it SURVIVES the worktree's
  // removal and the pre-existing transcript guard passes. Without a cwd guard, boot fleet-resume then
  // spawns a doomed `claude --resume` into the now-missing cwd that dies code=1 (the ghost resume).
  const ghostMissingCwd = path.join(os.tmpdir(), `loom-rf-gone-${sfx}`); // deliberately NEVER created
  check("(5-pre) the ghost cwd really is absent on disk", !fs.existsSync(ghostMissingCwd));

  // (5a) Belt-and-suspenders: liveFleetResumeSet() SKIPS a live session whose cwd is already gone, so a
  // dead-worktree row never even enters the restart intent — while an intact-cwd session is still kept.
  const ghostCapId = `rf-ghostcap-${sfx}`;
  mkSession({ id: ghostCapId, projId: A.proj, agentId: A.agent, role: "worker", parentSessionId: id.mgrA, cwd: ghostMissingCwd });
  const fleet2Ids = new Set(sessions.liveFleetResumeSet().map((e) => e.sessionId));
  check("(5a) liveFleetResumeSet EXCLUDES a live session whose cwd is gone", !fleet2Ids.has(ghostCapId));
  check("(5a) an intact-cwd live session is STILL captured (guard is surgical)", fleet2Ids.has(id.mgrA));

  // (5b) resume() ITSELF refuses a missing cwd EVEN with a live engine transcript — proving the NEW cwd
  // guard (not the pre-existing transcript guard) is what stops the doomed spawn. Materialize a real
  // transcript at the computed path so engineTranscriptExists passes, then resume into the missing cwd
  // and assert: throws (worktree/cwd missing), marks resumability:"dead", and spawns NO pty.
  const ghostResId = `rf-ghostres-${sfx}`;
  const ghostEng = `eng-${ghostResId}`;
  const tFile = engineTranscriptPath(ghostMissingCwd, ghostEng);
  fs.mkdirSync(path.dirname(tFile), { recursive: true });
  transcriptDirs.push(path.dirname(tFile));
  fs.writeFileSync(tFile, JSON.stringify({ type: "user", message: { content: "seed" } }) + "\n");
  mkSession({ id: ghostResId, projId: A.proj, agentId: A.agent, engineSessionId: ghostEng, role: "worker", parentSessionId: id.mgrA, cwd: ghostMissingCwd });
  // A spawn-recording pty so we can prove resume() never reached pty.spawn for the missing cwd.
  class SpawnRecPty {
    constructor() { this.spawns = []; this.q = new Map(); }
    isAlive() { return false; } // the ghost row is not-live; let resume()'s already-live short-circuit fall through to the cwd-missing guard
    spawn(o) { this.spawns.push(o); }
    enqueueStdin(i, t) { const a = this.q.get(i) ?? []; a.push(t); this.q.set(i, a); return { delivered: false, position: a.length }; }
    getPending(i) { return [...(this.q.get(i) ?? [])]; }
  }
  const recPty = new SpawnRecPty();
  const sessions5 = new SessionService(db, recPty, new OrchestrationControl());
  let threw = null;
  try { sessions5.resume(ghostResId); } catch (e) { threw = e; }
  check("(5b) resume() THROWS when cwd is missing (even with a live transcript)", !!threw && /worktree\/cwd missing/.test(String(threw?.message)));
  check("(5b) resume() marks the session resumability:dead", db.getSession(ghostResId)?.resumability === "dead");
  check("(5b) resume() spawned NO pty (no doomed --resume)", recPty.spawns.length === 0);

  // ============================ (6) NUDGE COVERAGE — reviewer roles, run-exclusion, converged mgr ====
  // P1 + folded #7 + card 90058589 + card b5664b5b. Standing reviewers (auditor/workspace-auditor/setup)
  // resume with NO startup prompt; a reviewer that was MID-RUN (busy) at capture would otherwise sit idle
  // until a human types "continue", so it gets a [loom:daemon-restarted] nudge — but an already-IDLE reviewer
  // resumes SILENTLY (card b5664b5b Problem B: its next due wake/schedule re-engages it, so a nudge only
  // burned a turn). A `run` (runs don't resume — see shared/types.ts SessionRole) gets NONE. And a non-causal
  // bystander manager/platform with 0 live workers AND an EMPTY board now resumes SILENTLY too (card b5664b5b
  // A+C1 — the old "lightweight FYI" was itself a wasted turn); one with a PENDING board card the idle-watcher
  // will NEVER independently re-surface — i.e. suppressed via the idle-watcher's unanswered-cap ESCALATION,
  // with no natural re-arm (61cc91c6) — still gets the full "re-check your workers" re-orient; and the
  // deploy REQUESTER is NEVER short-circuited. (A merely 'snoozed'/deliberately-'suppressed'-via-idle_report
  // manager's pending board is covered independently by the idle-watcher's own cadence — see
  // restart-wake-classification.mjs for that full per-cause matrix; this file keeps ONE escalation-cause
  // regression guard for the original card 90058589 scenario.)
  // C.proj is an EMPTY board (no tasks) — its 0-worker managers are GENUINELY converged.
  // C2.proj has ≥1 PENDING card (mkTask lands at "in_progress" = the `active` lane, non-terminal and NOT
  // held) — its 0-worker managers are NOT converged despite a stale ESCALATED-suppressed idle-policy (card
  // 90058589: a manager that deploys mid-queue sits at 0 live workers but still has pending work).
  // C3.proj's ONLY card is HELD (Board Hold Model) — the owner's brake, checked in ANY column now, not a
  // `blocked` column. hasPendingBoardWork must exclude it exactly like C's empty board, NOT count it like
  // C2's genuine pending card.
  const C = { proj: `rf-C-${sfx}`, agent: `rf-C-ag-${sfx}` };
  const C2 = { proj: `rf-C2-${sfx}`, agent: `rf-C2-ag-${sfx}` };
  const C3 = { proj: `rf-C3-${sfx}`, agent: `rf-C3-ag-${sfx}` };
  mkProject(C.proj, "/tmp/rf-C"); mkAgent(C.agent, C.proj);
  mkProject(C2.proj, "/tmp/rf-C2"); mkAgent(C2.agent, C2.proj);
  mkProject(C3.proj, "/tmp/rf-C3"); mkAgent(C3.agent, C3.proj);
  mkTask(`rf-C2-pending-${sfx}`, C2.proj); // one PENDING card on C2's board (column "in_progress")
  mkHeldTask(`rf-C3-held-${sfx}`, C3.proj); // one HELD card on C3's board — must NOT count as pending
  const cid = {
    auditor: `rf-auditor-${sfx}`, wsAuditor: `rf-wsaud-${sfx}`, setup: `rf-setup-${sfx}`, run: `rf-run-${sfx}`,
    reqMgr: `rf-reqMgr-${sfx}`, convMgr: `rf-convMgr-${sfx}`, pendMgr: `rf-pendMgr-${sfx}`,
    activeMgr: `rf-activeMgr-${sfx}`, activeWkr: `rf-activeWkr-${sfx}`, heldMgr: `rf-heldMgr-${sfx}`,
  };
  mkSession({ id: cid.auditor, projId: C.proj, agentId: C.agent, role: "auditor" });
  mkSession({ id: cid.wsAuditor, projId: C.proj, agentId: C.agent, role: "workspace-auditor" });
  mkSession({ id: cid.setup, projId: C.proj, agentId: C.agent, role: "setup" });
  mkSession({ id: cid.run, projId: C.proj, agentId: C.agent, role: "run" });
  // reqMgr: the REQUESTER on C2 (suppressed idle-policy + 0 workers + a PENDING board card). It must
  // ALWAYS get the full "code is live — continue/verify" nudge — the requester is never FYI-short-circuited.
  mkSession({ id: cid.reqMgr, projId: C2.proj, agentId: C2.agent, role: "manager" });
  db.setIdleNudgePolicy(cid.reqMgr, "suppressed");
  // convMgr: a NON-requesting TRULY-converged manager (empty C board + 0 workers + last reported WAITING →
  // policy "snoozed"). Still gets the lightweight FYI (the genuine bystander-converged case is preserved).
  mkSession({ id: cid.convMgr, projId: C.proj, agentId: C.agent, role: "manager" });
  db.setIdleNudgePolicy(cid.convMgr, "snoozed", future);
  // pendMgr: a NON-requesting manager on C2 (0 workers + a PENDING board card), suppressed via the
  // idle-watcher's unanswered-cap ESCALATION (mirrors idle-watcher.ts's escalation branch exactly —
  // appendEvent('idle_escalated') THEN setIdleNudgePolicy, no resetIdleNudgeState first) — the one
  // 'suppressed' cause with NO natural re-arm (61cc91c6), so the pending board makes it NON-converged
  // → full nudge, same as the original card 90058589 scenario.
  mkSession({ id: cid.pendMgr, projId: C2.proj, agentId: C2.agent, role: "manager" });
  db.appendEvent({ id: `rf-pend-esc-evt-${sfx}`, ts: now, managerSessionId: cid.pendMgr, kind: "idle_escalated", detail: { reason: "unanswered_cap", unanswered: 2 } });
  db.setIdleNudgePolicy(cid.pendMgr, "suppressed");
  // activeMgr: a NON-requesting manager WITH a live worker → full re-check nudge (the control).
  mkSession({ id: cid.activeMgr, projId: C.proj, agentId: C.agent, role: "manager" });
  mkSession({ id: cid.activeWkr, projId: C.proj, agentId: C.agent, role: "worker", parentSessionId: cid.activeMgr });
  // heldMgr: a NON-requesting manager on C3 (suppressed idle-policy + 0 workers + a HELD-only board). The
  // held card must NOT be counted as pending — it resumes SILENTLY just like the genuinely-empty C board.
  mkSession({ id: cid.heldMgr, projId: C3.proj, agentId: C3.agent, role: "manager" });
  db.setIdleNudgePolicy(cid.heldMgr, "suppressed");

  const pty6 = new PtyStub();
  const sessions6 = new SessionService(db, pty6, new OrchestrationControl());
  const intent6 = {
    reason: "deploy", managerSessionId: cid.reqMgr, requestedAt: now,
    resume: [
      { sessionId: cid.auditor, role: "auditor", parentSessionId: null, busy: true }, // mid-run ⇒ nudged
      { sessionId: cid.wsAuditor, role: "workspace-auditor", parentSessionId: null }, // idle ⇒ silent
      { sessionId: cid.setup, role: "setup", parentSessionId: null }, // idle ⇒ silent
      { sessionId: cid.run, role: "run", parentSessionId: null },
      { sessionId: cid.reqMgr, role: "manager", parentSessionId: null },
      { sessionId: cid.convMgr, role: "manager", parentSessionId: null },
      { sessionId: cid.pendMgr, role: "manager", parentSessionId: null },
      { sessionId: cid.activeMgr, role: "manager", parentSessionId: null },
      { sessionId: cid.activeWkr, role: "worker", parentSessionId: cid.activeMgr },
      { sessionId: cid.heldMgr, role: "manager", parentSessionId: null },
    ],
  };
  sessions6.resumeFleetOnBoot(intent6, { resumeOne: () => true, deployStaleness: CLEAN_STALENESS });
  await flush(); // let every deferred manager/worker nudge settle
  const n6 = (i) => pty6.getPending(i);

  check("(6a) a BUSY-at-capture auditor gets a [loom:daemon-restarted] continue nudge",
    n6(cid.auditor).length === 1 && n6(cid.auditor)[0].includes("[loom:daemon-restarted]") && /continue your work/i.test(n6(cid.auditor)[0]));
  check("(6a) an IDLE-at-capture workspace-auditor resumes SILENTLY (card b5664b5b Problem B)",
    n6(cid.wsAuditor).length === 0);
  check("(6a) an IDLE-at-capture setup reviewer resumes SILENTLY (card b5664b5b Problem B)",
    n6(cid.setup).length === 0);
  check("(6b) a `run` session gets NO nudge (runs don't resume)", n6(cid.run).length === 0);
  // (6c) convergence is gated on the BOARD, not the stale idle-policy alone (card 90058589).
  // The REQUESTER is never FYI-short-circuited — it always gets the full "code is live, verify + continue".
  const reqMsg = n6(cid.reqMgr);
  check("(6c) the deploy REQUESTER (pending board) gets the FULL code-live nudge, NOT the FYI",
    reqMsg.length === 1 && reqMsg[0].includes("now LIVE") && /verify the live behavior/i.test(reqMsg[0]) && !/no action is needed/i.test(reqMsg[0]));
  // A NON-requesting manager ESCALATED-suppressed (no natural re-arm) + 0 workers but a PENDING board card
  // is NOT converged — the regression fix: it gets the full re-check nudge, not the wrong "no action" FYI.
  const pendMsg = n6(cid.pendMgr);
  check("(6c) a non-requesting manager with a PENDING board (escalated-suppressed policy) gets the FULL re-check nudge",
    pendMsg.length === 1 && /re-check your workers/i.test(pendMsg[0]) && !/no action is needed/i.test(pendMsg[0]));
  // card b5664b5b A+C1: a NON-requesting manager that is TRULY converged (empty board + 0 workers) now
  // resumes SILENTLY — the old "lightweight FYI" was itself a wasted turn it claimed to save.
  const convMsg = n6(cid.convMgr);
  check("(6c) a truly-converged NON-requesting manager (empty board) resumes SILENTLY (no FYI turn)",
    convMsg.length === 0);
  // Control: an active manager (still has a live worker) gets the FULL re-check nudge — gate is precise.
  const activeMsg = n6(cid.activeMgr);
  check("(6c) an active manager (live worker) still gets the FULL re-check nudge",
    activeMsg.length === 1 && /re-check your workers/i.test(activeMsg[0]) && !/no action is needed/i.test(activeMsg[0]));
  // Board Hold Model: a HELD-only board must NOT count as pending work — a stale suppressed idle-policy
  // + 0 workers + a held card resumes SILENTLY, same as C's genuinely-empty board (not C2's real pending card).
  const heldMsg = n6(cid.heldMgr);
  check("(6c) a non-requesting manager whose ONLY board card is HELD resumes SILENTLY (held is never pending)",
    heldMsg.length === 0);

  // ============================ (7) WORKTREE-AT-RISK MEASUREMENT (card 6d6b1b7b) ====================
  // Mirrors ab8b2cc6's own (12a/b/c) crash-path coverage (crash-orphaned-workers.mjs), but RED-PROOFED at
  // BOTH of THIS path's manager-facing notice construction sites: the non-requester "affected" branch
  // (service.ts, the manager/platform else-branch) and the requester's own reqText branch — a manager who
  // learns from ONE site that "the notice tells me about my worktrees" must get the same signal at BOTH.
  const mkWtFixture = async (label) => {
    const repo = path.join(os.tmpdir(), `loom-rf-wtrisk-${label}-${sfx}`);
    repoRoots.push(repo);
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), `# ${label}\n`);
    execSync(`git init -q`, { cwd: repo });
    commitAll(repo, "init", GIT_ID);
    const projId = `rf-wtrisk-${label}-proj-${sfx}`;
    const agentId = `rf-wtrisk-${label}-ag-${sfx}`;
    mkProject(projId, repo);
    mkAgent(agentId, projId);
    const taskId = `rf-wtrisk-${label}-task-${sfx}`;
    mkTask(taskId, projId);
    const wt = await createWorktree(repo, projId, taskId);
    const mgrId = `rf-wtrisk-${label}-mgr-${sfx}`;
    const wkrId = `rf-wtrisk-${label}-wkr-${sfx}`;
    mkSession({ id: mgrId, projId, agentId, role: "manager" });
    mkSession({ id: wkrId, projId, agentId, role: "worker", parentSessionId: mgrId, taskId, worktreePath: wt.worktreePath, branch: wt.branch, cwd: wt.worktreePath });
    return { mgrId, wkrId, worktreePath: wt.worktreePath };
  };

  // --- NON-REQUESTER site: (7a) INTACT, (7b) AT-RISK (gone), (7c) INDETERMINATE ---
  const otherReqProj = `rf-wtrisk-otherreq-proj-${sfx}`;
  const otherReqAgent = `rf-wtrisk-otherreq-ag-${sfx}`;
  const otherReqMgr = `rf-wtrisk-otherreq-mgr-${sfx}`;
  mkProject(otherReqProj, "/tmp/rf-wtrisk-otherreq");
  mkAgent(otherReqAgent, otherReqProj);
  mkSession({ id: otherReqMgr, projId: otherReqProj, agentId: otherReqAgent, role: "manager" });

  const f7a = await mkWtFixture("intact");
  const f7b = await mkWtFixture("atrisk");
  const f7c = await mkWtFixture("indeterminate");
  fs.rmSync(f7b.worktreePath, { recursive: true, force: true });
  check("(7b-pre) the worktree really is gone before resume", !fs.existsSync(f7b.worktreePath));
  const gitFile7c = path.join(f7c.worktreePath, ".git");
  const gitFileContent7c = fs.readFileSync(gitFile7c, "utf8");
  fs.rmSync(gitFile7c, { force: true });
  fs.mkdirSync(gitFile7c);
  check("(7c-pre) .git is now a real directory, not the worktree-pointer file", fs.statSync(gitFile7c).isDirectory());

  const pty7 = new PtyStub();
  const sessions7 = new SessionService(db, pty7, new OrchestrationControl());
  const intent7 = {
    reason: "deploy", managerSessionId: otherReqMgr, requestedAt: now,
    resume: [
      { sessionId: otherReqMgr, role: "manager", parentSessionId: null },
      { sessionId: f7a.mgrId, role: "manager", parentSessionId: null },
      { sessionId: f7a.wkrId, role: "worker", parentSessionId: f7a.mgrId },
      { sessionId: f7b.mgrId, role: "manager", parentSessionId: null },
      { sessionId: f7b.wkrId, role: "worker", parentSessionId: f7b.mgrId },
      { sessionId: f7c.mgrId, role: "manager", parentSessionId: null },
      { sessionId: f7c.wkrId, role: "worker", parentSessionId: f7c.mgrId },
    ],
  };
  sessions7.resumeFleetOnBoot(intent7, { resumeOne: () => true, deployStaleness: CLEAN_STALENESS });
  await flush();

  const n7a = pty7.getPending(f7a.mgrId);
  check("(7a) INTACT (non-requester 'affected' branch): reports the check ran and found nothing flagged",
    n7a.length === 1 && /nothing flagged/i.test(n7a[0]));
  check("(7a) INTACT (non-requester): does NOT claim any worktree could not be confirmed intact",
    !/could not be confirmed intact/i.test(n7a[0]));
  check("(7a) INTACT (non-requester): the clean reading is stamped 'as of resume' (point-in-time, not a guarantee)",
    /found nothing flagged.*as of resume|as of resume.*found nothing flagged/i.test(n7a[0]));
  check("(7a) INTACT (non-requester): the clean reading says a worktree can still be lost AFTER this point",
    /can still be lost after this point/i.test(n7a[0]));

  const n7b = pty7.getPending(f7b.mgrId);
  check("(7b) AT-RISK (non-requester 'affected' branch): names exactly 1 of those as not confirmed intact",
    n7b.length === 1 && /1 of those had a worktree that could not be confirmed intact/i.test(n7b[0]));
  check("(7b) AT-RISK (non-requester): does NOT claim it prevents loss — only that it's unverified",
    /check before trusting it/i.test(n7b[0]) && !/prevent(s|ed)? (the )?loss/i.test(n7b[0]));
  check("(7b) AT-RISK (non-requester): explicitly scopes itself off branch state (no implied branch safety)",
    /branch state isn.t checked here/i.test(n7b[0]));
  check("(7b) AT-RISK (non-requester): the flagged reading is stamped 'as of resume' (point-in-time)",
    /could not be confirmed intact as of resume/i.test(n7b[0]));

  const n7c = pty7.getPending(f7c.mgrId);
  check("(7c) INDETERMINATE (non-requester 'affected' branch): flagged — NEVER silently 'nothing flagged'",
    n7c.length === 1 && /1 of those had a worktree that could not be confirmed intact/i.test(n7c[0]));
  check("(7c) INDETERMINATE (non-requester): the notice does NOT say 'nothing flagged'",
    !/nothing flagged/i.test(n7c[0]));

  // restore f7c's .git so its worktree can be cleanly torn down (repoRoots cleanup) at the end
  try { fs.rmSync(gitFile7c, { recursive: true, force: true }); fs.writeFileSync(gitFile7c, gitFileContent7c); } catch { /* best-effort */ }

  // --- REQUESTER site: (7d) INTACT, (7e) AT-RISK (gone), (7f) INDETERMINATE ---
  const f7d = await mkWtFixture("req-intact");
  const f7e = await mkWtFixture("req-atrisk");
  const f7f = await mkWtFixture("req-indeterminate");
  fs.rmSync(f7e.worktreePath, { recursive: true, force: true });
  check("(7e-pre) the worktree really is gone before resume", !fs.existsSync(f7e.worktreePath));
  const gitFile7f = path.join(f7f.worktreePath, ".git");
  const gitFileContent7f = fs.readFileSync(gitFile7f, "utf8");
  fs.rmSync(gitFile7f, { force: true });
  fs.mkdirSync(gitFile7f);
  check("(7f-pre) .git is now a real directory, not the worktree-pointer file", fs.statSync(gitFile7f).isDirectory());

  for (const [label, f] of [["7d", f7d], ["7e", f7e], ["7f", f7f]]) {
    const ptyReq = new PtyStub();
    const sessionsReq = new SessionService(db, ptyReq, new OrchestrationControl());
    const intentReq = {
      reason: "deploy merged code", managerSessionId: f.mgrId, requestedAt: now,
      resume: [
        { sessionId: f.mgrId, role: "manager", parentSessionId: null },
        { sessionId: f.wkrId, role: "worker", parentSessionId: f.mgrId },
      ],
    };
    sessionsReq.resumeFleetOnBoot(intentReq, { resumeOne: () => true, deployStaleness: CLEAN_STALENESS });
    await flush();
    const reqMsg = ptyReq.getPending(f.mgrId);
    if (label === "7d") {
      check("(7d) INTACT (requester's 'code is live' branch): reports the check ran and found nothing flagged",
        reqMsg.length === 1 && /nothing flagged/i.test(reqMsg[0]));
      check("(7d) INTACT (requester): does NOT claim any worktree could not be confirmed intact",
        !/could not be confirmed intact/i.test(reqMsg[0]));
      check("(7d) INTACT (requester): stamped 'as of resume' AND says a worktree can still be lost after this point",
        /as of resume/i.test(reqMsg[0]) && /can still be lost after this point/i.test(reqMsg[0]));
    } else if (label === "7e") {
      check("(7e) AT-RISK (requester's 'code is live' branch): names exactly 1 of those as not confirmed intact",
        reqMsg.length === 1 && /1 of those had a worktree that could not be confirmed intact/i.test(reqMsg[0]));
      check("(7e) AT-RISK (requester): does NOT claim it prevents loss, DOES say check before trusting it",
        /check before trusting it/i.test(reqMsg[0]) && !/prevent(s|ed)? (the )?loss/i.test(reqMsg[0]));
      check("(7e) AT-RISK (requester): scopes itself off branch state AND is stamped 'as of resume'",
        /branch state isn.t checked here/i.test(reqMsg[0]) && /could not be confirmed intact as of resume/i.test(reqMsg[0]));
    } else {
      check("(7f) INDETERMINATE (requester's 'code is live' branch): flagged — NEVER silently 'nothing flagged'",
        reqMsg.length === 1 && /1 of those had a worktree that could not be confirmed intact/i.test(reqMsg[0]) && !/nothing flagged/i.test(reqMsg[0]));
    }
  }
  try { fs.rmSync(gitFile7f, { recursive: true, force: true }); fs.writeFileSync(gitFile7f, gitFileContent7f); } catch { /* best-effort */ }

  // ============================ (8) FLEET-RESUME-FAILURE ROUTING (card 5a9a963b) =====================
  // The OLD notice told the REQUESTER "check worker_list across projects" — an instrument scoped to the
  // caller's own direct children that structurally cannot see a failure in ANOTHER project (worker_list
  // has no cross-project variant). This exercises a REAL fleet-resume failure — a worker BUSY at capture
  // (work genuinely in flight, not the benign case) in a DIFFERENT project than the requester, mirroring
  // the real Loom-manager/Codescape-worker specimen — and asserts what EACH role actually receives.
  //
  // (8i) NO live Platform Lead at all: the requester's notice must drop the un-runnable instruction but
  // must NEVER fabricate a false "the Lead has been notified" claim (nobody was notified).
  const D1 = { proj: `rf-D1-${sfx}`, agent: `rf-D1-ag-${sfx}` };
  mkProject(D1.proj, "/tmp/rf-D1"); mkAgent(D1.agent, D1.proj);
  const d1 = { mgr: `rf-D1-mgr-${sfx}`, dead: `rf-D1-dead-${sfx}` };
  mkSession({ id: d1.mgr, projId: D1.proj, agentId: D1.agent, role: "manager" });
  mkSession({ id: d1.dead, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, busy: true });
  const pty8i = new PtyStub();
  const sessions8i = new SessionService(db, pty8i, new OrchestrationControl());
  sessions8i.resumeFleetOnBoot(
    { reason: "deploy", managerSessionId: d1.mgr, requestedAt: now, resume: [
      { sessionId: d1.mgr, role: "manager", parentSessionId: null },
      { sessionId: d1.dead, role: "worker", parentSessionId: id.mgrB, busy: true },
    ] },
    { resumeOne: (sid) => sid !== d1.dead, deployStaleness: CLEAN_STALENESS },
  );
  await flush();
  const msg8i = pty8i.getPending(d1.mgr);
  check("(8i) no live Lead: requester gets exactly one notice", msg8i.length === 1);
  check("(8i) no live Lead: requester's notice does NOT prescribe the un-runnable worker_list check",
    msg8i.length === 1 && !/check worker_list/i.test(msg8i[0]));
  check("(8i) no live Lead: requester's notice states the accurate failed count",
    msg8i.length === 1 && /1 session\(s\) elsewhere in the fleet failed to resume/i.test(msg8i[0]));
  check("(8i) no live Lead: it never fabricates a false 'Lead has been notified' claim",
    msg8i.length === 1 && !/the Lead has been notified/i.test(msg8i[0]));
  // Card 9e4205f5 (DoD-4): the configuration real (non-LOOM_DEV) users run — no platform-role session
  // exists at all, so the old code's ONLY owner (the liveLead branch) never fires. Assert a durable
  // `fleet_resume_failed` event is STILL filed (naming the failure's real identity), so this human-facing
  // ownership backstop is proven to work in EXACTLY the unowned configuration this card is about — not
  // merely that "no crash" happened, which would pass identically against the old, unowned behaviour.
  const events8i = db.listEvents(d1.mgr).filter((ev) => ev.kind === "fleet_resume_failed");
  check("(8i) no live Lead: a durable fleet_resume_failed event is STILL filed under the requester", events8i.length === 1);
  check("(8i) the durable event carries the accurate count", events8i.length === 1 && events8i[0].detail?.count === 1);
  check("(8i) the durable event carries the failed session's full identity (this IS the ownership fix)",
    events8i.length === 1 && Array.isArray(events8i[0].detail?.failed) &&
    events8i[0].detail.failed.some((f) => f.sessionId === d1.dead && f.projectId === B.proj && f.role === "worker" && f.wasBusy === true));

  // (8ii) A LIVE Platform Lead exists, and the REQUESTER IS NOT the Lead. The requester's own notice
  // gets an accurate count + "the Lead has been notified" — never the failed session's identity (the
  // deliberate boundary decision: a cross-project session id must never appear in a PROJECT MANAGER's
  // own notice). The Lead gets a SEPARATE `[loom:fleet-resume-failure]` nudge naming the real identity.
  const D2 = { proj: `rf-D2-${sfx}`, agent: `rf-D2-ag-${sfx}` };
  mkProject(D2.proj, "/tmp/rf-D2"); mkAgent(D2.agent, D2.proj);
  mkProject("rf-platform-home", "/tmp/rf-platform-home");
  mkAgent(`rf-lead-ag-${sfx}`, "rf-platform-home");
  const d2 = { mgr: `rf-D2-mgr-${sfx}`, dead: `rf-D2-dead-${sfx}`, lead: `rf-lead-${sfx}` };
  mkSession({ id: d2.mgr, projId: D2.proj, agentId: D2.agent, role: "manager" });
  mkSession({ id: d2.dead, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, busy: true });
  mkSession({ id: d2.lead, projId: "rf-platform-home", agentId: `rf-lead-ag-${sfx}`, role: "platform" });
  const pty8ii = new PtyStub();
  const sessions8ii = new SessionService(db, pty8ii, new OrchestrationControl());
  sessions8ii.resumeFleetOnBoot(
    { reason: "deploy", managerSessionId: d2.mgr, requestedAt: now, resume: [
      { sessionId: d2.mgr, role: "manager", parentSessionId: null },
      { sessionId: d2.dead, role: "worker", parentSessionId: id.mgrB, busy: true },
      { sessionId: d2.lead, role: "platform", parentSessionId: null },
    ] },
    { resumeOne: (sid) => sid !== d2.dead, deployStaleness: CLEAN_STALENESS },
  );
  await flush();
  const msg8ii = pty8ii.getPending(d2.mgr);
  check("(8ii) requester gets exactly one 'code is live' notice", msg8ii.length === 1);
  check("(8ii) requester's notice does NOT prescribe the un-runnable worker_list check",
    msg8ii.length === 1 && !/check worker_list/i.test(msg8ii[0]));
  check("(8ii) requester's notice states the accurate failed count AND that the Lead has been notified",
    msg8ii.length === 1 && /1 session\(s\) elsewhere in the fleet failed to resume/i.test(msg8ii[0]) && /the Lead has been notified/i.test(msg8ii[0]));
  check("(8ii) requester's notice does NOT leak the failed session's cross-project identity (boundary decision)",
    msg8ii.length === 1 && !msg8ii[0].includes(d2.dead) && !msg8ii[0].includes(B.proj));
  const leadMsgs8ii = pty8ii.getPending(d2.lead);
  const failureMsg8ii = leadMsgs8ii.find((m) => m.includes("[loom:fleet-resume-failure]"));
  check("(8ii) the Lead receives a SEPARATE fleet-resume-failure notice", !!failureMsg8ii);
  check("(8ii) it names the failed session's id", !!failureMsg8ii && failureMsg8ii.includes(d2.dead));
  check("(8ii) it names the failed session's project", !!failureMsg8ii && failureMsg8ii.includes(B.proj));
  check("(8ii) it names the failed session's role", !!failureMsg8ii && /role worker/i.test(failureMsg8ii));
  check("(8ii) it flags the in-flight (busy-at-capture) state — not just presence/absence",
    !!failureMsg8ii && /BUSY at capture/i.test(failureMsg8ii));

  // (8iii) The Platform Lead itself is the REQUESTER. It has no `worker_list` either (not on
  // PLATFORM_TOOLS) — so it must get the full identified detail directly in its own reqText, not the
  // generic (and here nonsensical, self-referential) "the Lead has been notified" wording.
  const d3dead = `rf-D3-dead-${sfx}`;
  mkSession({ id: d3dead, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, busy: false });
  const pty8iii = new PtyStub();
  const sessions8iii = new SessionService(db, pty8iii, new OrchestrationControl());
  sessions8iii.resumeFleetOnBoot(
    { reason: "deploy", managerSessionId: d2.lead, requestedAt: now, resume: [
      { sessionId: d2.lead, role: "platform", parentSessionId: null },
      { sessionId: d3dead, role: "worker", parentSessionId: id.mgrB, busy: false },
    ] },
    { resumeOne: (sid) => sid !== d3dead, deployStaleness: CLEAN_STALENESS },
  );
  await flush();
  const msg8iii = pty8iii.getPending(d2.lead);
  check("(8iii) Lead-as-requester gets exactly one notice", msg8iii.length === 1);
  check("(8iii) Lead-as-requester's own notice does NOT prescribe the un-runnable worker_list check",
    msg8iii.length === 1 && !/check worker_list/i.test(msg8iii[0]));
  check("(8iii) Lead-as-requester's own notice carries the full identity directly (it IS the investigator)",
    msg8iii.length === 1 && msg8iii[0].includes(d3dead) && msg8iii[0].includes(B.proj));
  check("(8iii) Lead-as-requester's own notice names the idle (not busy) state accurately",
    msg8iii.length === 1 && /idle at capture/i.test(msg8iii[0]));

  // (8iv) Card ee05750e: `fleet_resume_failed`/`manager_crash_resume_failed` used to record only THAT a
  // resume failed, never WHY — the real thrown reason survived only in a `[crash-recovery]` console.warn
  // (recoverCrashOrphanedWorkers's own default) or nowhere at all (resumeFleetOnBoot's own default never
  // even logged it). d4.dead has no captured engine id, so a REAL `sessions8iv.resume()` call throws its
  // real production message ("session has no engine id to resume") — resumeOne here bypasses ONLY the
  // synthetic manager (mkSession's fake `eng-<id>` has no real transcript on disk, an unrelated
  // harness limitation every other (8*) scenario already works around the same way) and otherwise
  // replicates the production default's own try/catch shape, so the id under test drives the real throw.
  // Asserts the reason reaches the durable event's `detail` — this assertion must FAIL on current main
  // (the field does not exist there at all).
  const D4 = { proj: `rf-D4-${sfx}`, agent: `rf-D4-ag-${sfx}` };
  mkProject(D4.proj, "/tmp/rf-D4"); mkAgent(D4.agent, D4.proj);
  const d4 = { mgr: `rf-D4-mgr-${sfx}`, dead: `rf-D4-dead-${sfx}` };
  mkSession({ id: d4.mgr, projId: D4.proj, agentId: D4.agent, role: "manager" });
  // Direct insertSession (not mkSession — its `?? eng-<id>` default treats an explicit `null` as
  // nullish too, so it can't express a genuinely-absent engine id) — mirrors crash-orphaned-workers.mjs's
  // own (9e)/(9b) pattern for the identical real-failure shape.
  db.insertSession({
    id: d4.dead, projectId: B.proj, agentId: B.agent, engineSessionId: null,
    title: null, cwd: os.tmpdir(), processState: "live", resumability: "unknown",
    busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: "worker", parentSessionId: id.mgrB, taskId: null, worktreePath: null, branch: null,
  });
  const pty8iv = new PtyStub();
  const sessions8iv = new SessionService(db, pty8iv, new OrchestrationControl());
  const resumeOne8iv = (sid) => {
    if (sid === d4.mgr) return true; // bypass — no real engine transcript for this synthetic manager
    try { sessions8iv.resume(sid); return { ok: true }; }
    catch (e) { return { ok: false, reason: e.message }; }
  };
  sessions8iv.resumeFleetOnBoot(
    { reason: "deploy", managerSessionId: d4.mgr, requestedAt: now, resume: [
      { sessionId: d4.mgr, role: "manager", parentSessionId: null },
      { sessionId: d4.dead, role: "worker", parentSessionId: id.mgrB, busy: false },
    ] },
    { resumeOne: resumeOne8iv, deployStaleness: CLEAN_STALENESS },
  );
  await flush();
  const events8iv = db.listEvents(d4.mgr).filter((ev) => ev.kind === "fleet_resume_failed");
  check("(8iv) a durable fleet_resume_failed event is filed for the real resume failure", events8iv.length === 1);
  check("(8iv) the event's `detail` carries the REAL failure reason, not just identity (DoD-1 RED assertion)",
    events8iv.length === 1 && Array.isArray(events8iv[0].detail?.failed) &&
    events8iv[0].detail.failed.some((f) => f.sessionId === d4.dead && typeof f.reason === "string" && /no engine id/i.test(f.reason)));
  const msg8iv = pty8iv.getPending(d4.mgr);
  check("(8iv) the PLAIN requester's own count-only notice never leaks the reason text (5a9a963b's isolation invariant extends to it)",
    msg8iv.length === 1 && !/no engine id/i.test(msg8iv[0]));

  // (8v) Code Review B1 RED CONTROL (card ee05750e round 2): `resume()`'s try/catch RE-THROWS whatever
  // `pty.spawn()` (and everything it calls in turn — e.g. pty/claude-settings.ts, pty/claude-config.ts)
  // throws, not just resume()'s own 7 static messages — an arbitrary propagated error can carry an
  // absolute host path and/or a full session uuid (reviewer-measured: an EPERM rename error naming the
  // real OS username). `normalizeResumeOneResult` must sanitize against a fail-closed ALLOWLIST of those
  // 7 messages, not merely bound length — a length-only bound still lets a 190-char path/uuid string
  // through untouched. This assertion must FAIL before the allowlist exists (a length-only bound leaves
  // the raw text present, just capped) and PASS after.
  const D5 = { proj: `rf-D5-${sfx}`, agent: `rf-D5-ag-${sfx}` };
  mkProject(D5.proj, "/tmp/rf-D5"); mkAgent(D5.agent, D5.proj);
  const d5 = { mgr: `rf-D5-mgr-${sfx}`, dead: `rf-D5-dead-${sfx}` };
  mkSession({ id: d5.mgr, projId: D5.proj, agentId: D5.agent, role: "manager" });
  mkSession({ id: d5.dead, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, busy: false });
  const UNSAFE_REASON = `EPERM: operation not permitted, rename 'C:\\Users/<user>\\.claude\\projects\\${d5.dead}\\transcript.jsonl'`;
  const pty8v = new PtyStub();
  const sessions8v = new SessionService(db, pty8v, new OrchestrationControl());
  sessions8v.resumeFleetOnBoot(
    { reason: "deploy", managerSessionId: d5.mgr, requestedAt: now, resume: [
      { sessionId: d5.mgr, role: "manager", parentSessionId: null },
      { sessionId: d5.dead, role: "worker", parentSessionId: id.mgrB, busy: false },
    ] },
    { resumeOne: (sid) => sid === d5.dead ? { ok: false, reason: UNSAFE_REASON } : true, deployStaleness: CLEAN_STALENESS },
  );
  await flush();
  const events8v = db.listEvents(d5.mgr).filter((ev) => ev.kind === "fleet_resume_failed");
  check("(8v) B1: an unrecognized (propagated) reason is SANITIZED to the generic fallback, never rendered verbatim",
    events8v.length === 1 && Array.isArray(events8v[0].detail?.failed) &&
    events8v[0].detail.failed.some((f) => f.sessionId === d5.dead && f.reason === "unexpected error during resume"));
  check("(8v) B1: the raw host path never reaches the durable event",
    events8v.length === 1 && !JSON.stringify(events8v[0].detail).includes("C:\\Users/<user>"));
  check("(8v) B1: the sanitized reason itself carries none of the raw message's host-path/uuid substring",
    events8v.length === 1 && !events8v[0].detail.failed.find((f) => f.sessionId === d5.dead)?.reason.includes(d5.dead));
  // Allowlist control (not a blanket wipe): a KNOWN-SAFE reason from (8iv) above still passed through
  // unchanged — re-asserted here so this file demonstrates both halves of the allowlist in one run.
  check("(8v) allowlist control: a genuinely static resume() message (8iv's) still passes through unchanged",
    events8iv[0].detail.failed.some((f) => f.sessionId === d4.dead && f.reason === "session has no engine id to resume"));

  // (8vi) Card 06aa82a7: F1 (ee05750e) put the sanitized failure reason on the durable event + the
  // companion alert line, but left it OUT of the identified Lead's own `[loom:fleet-resume-failure]`
  // nudge — the Lead is the ONE party cards 9e4205f5/5a9a963b designate as having cross-project reach to
  // actually investigate, so that omission is a privilege INVERSION. This assertion must FAIL on the
  // pre-fix tree (detailLines never renders `d.reason`) and PASS after. The plain requester's own
  // count-only notice must still never leak the reason (5a9a963b's isolation invariant, unchanged).
  const D6 = { proj: `rf-D6-${sfx}`, agent: `rf-D6-ag-${sfx}` };
  mkProject(D6.proj, "/tmp/rf-D6"); mkAgent(D6.agent, D6.proj);
  const d6 = { mgr: `rf-D6-mgr-${sfx}`, dead: `rf-D6-dead-${sfx}` };
  mkSession({ id: d6.mgr, projId: D6.proj, agentId: D6.agent, role: "manager" });
  mkSession({ id: d6.dead, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, busy: false });
  const pty8vi = new PtyStub();
  const sessions8vi = new SessionService(db, pty8vi, new OrchestrationControl());
  sessions8vi.resumeFleetOnBoot(
    { reason: "deploy", managerSessionId: d6.mgr, requestedAt: now, resume: [
      { sessionId: d6.mgr, role: "manager", parentSessionId: null },
      { sessionId: d6.dead, role: "worker", parentSessionId: id.mgrB, busy: false },
      { sessionId: d2.lead, role: "platform", parentSessionId: null },
    ] },
    { resumeOne: (sid) => sid === d6.dead ? { ok: false, reason: "session not found" } : true, deployStaleness: CLEAN_STALENESS },
  );
  await flush();
  const msg8vi = pty8vi.getPending(d6.mgr);
  check("(8vi) requester's own count-only notice still never leaks the reason text (5a9a963b's isolation invariant)",
    msg8vi.length === 1 && !/session not found/i.test(msg8vi[0]));
  const leadMsgs8vi = pty8vi.getPending(d2.lead);
  const failureMsg8vi = leadMsgs8vi.find((m) => m.includes("[loom:fleet-resume-failure]") && m.includes(d6.dead));
  check("(8vi) the Lead's identified nudge names the failed session", !!failureMsg8vi);
  check("(8vi) the Lead's identified nudge carries the sanitized failure reason (DoD-2 RED assertion)",
    !!failureMsg8vi && /session not found/i.test(failureMsg8vi));

  // ============================ (9) AGGREGATE FILED ON EVERY REQUESTER OUTCOME (card c5415a04) ============
  // Before this card, the fleet_resume_failed aggregate fired ONLY inside the requester-resumed-and-
  // unparked branch — so a requester that itself failed ordinarily (9i) or was parked (9ii), with another
  // entry ALSO failing, left that other failure with no fleet-wide owner at all.

  // (9i) The requester's OWN resumeOne call returns {ok:false} (an ordinary failure, not a crash), while
  // a DIFFERENT entry also fails. RED before the fix: no fleet_resume_failed event at all under d9i.mgr.
  const D9i = { proj: `rf-D9i-${sfx}`, agent: `rf-D9i-ag-${sfx}` };
  mkProject(D9i.proj, "/tmp/rf-D9i"); mkAgent(D9i.agent, D9i.proj);
  const d9i = { mgr: `rf-D9i-mgr-${sfx}`, dead: `rf-D9i-dead-${sfx}` };
  mkSession({ id: d9i.mgr, projId: D9i.proj, agentId: D9i.agent, role: "manager" });
  mkSession({ id: d9i.dead, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, busy: false });
  const pty9i = new PtyStub();
  const sessions9i = new SessionService(db, pty9i, new OrchestrationControl());
  const result9i = sessions9i.resumeFleetOnBoot(
    { reason: "deploy", managerSessionId: d9i.mgr, requestedAt: now, resume: [
      { sessionId: d9i.mgr, role: "manager", parentSessionId: null },
      { sessionId: d9i.dead, role: "worker", parentSessionId: id.mgrB, busy: false },
    ] },
    { resumeOne: (sid) => sid === d9i.mgr ? { ok: false, reason: "session has no engine id to resume" } : false, deployStaleness: CLEAN_STALENESS },
  );
  await flush();
  check("(9i) the requester itself is counted as failed", result9i.failed.includes(d9i.mgr));
  check("(9i) the OTHER entry is also counted as failed", result9i.failed.includes(d9i.dead));
  check("(9i) the requester gets NO nudge at all (it never resumed, nothing to nudge)", pty9i.getPending(d9i.mgr).length === 0);
  const agg9i = db.listEvents(d9i.mgr).filter((ev) => ev.kind === "fleet_resume_failed");
  check("(9i) the aggregate IS filed (the fix) — count 2, both identities present", agg9i.length === 1 &&
    agg9i[0].detail?.count === 2 &&
    agg9i[0].detail.failed.some((f) => f.sessionId === d9i.mgr && f.reason === "session has no engine id to resume") &&
    agg9i[0].detail.failed.some((f) => f.sessionId === d9i.dead));

  // (9ii) The requester is PARKED (rate-limited), while a DIFFERENT entry fails. The park must still be
  // honored (zero messages to the parked requester), but the aggregate must now ALSO fire, and a live
  // Lead must still be notified — none of that depended on the requester's own park state.
  const D9ii = { proj: `rf-D9ii-${sfx}`, agent: `rf-D9ii-ag-${sfx}` };
  mkProject(D9ii.proj, "/tmp/rf-D9ii"); mkAgent(D9ii.agent, D9ii.proj);
  const d9ii = { mgr: `rf-D9ii-mgr-${sfx}`, dead: `rf-D9ii-dead-${sfx}` };
  mkSession({ id: d9ii.mgr, projId: D9ii.proj, agentId: D9ii.agent, role: "manager", parkedUntil: future });
  mkSession({ id: d9ii.dead, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, busy: false });
  const pty9ii = new PtyStub();
  const sessions9ii = new SessionService(db, pty9ii, new OrchestrationControl());
  const result9ii = sessions9ii.resumeFleetOnBoot(
    { reason: "deploy", managerSessionId: d9ii.mgr, requestedAt: now, resume: [
      { sessionId: d9ii.mgr, role: "manager", parentSessionId: null },
      { sessionId: d9ii.dead, role: "worker", parentSessionId: id.mgrB, busy: false },
    ] },
    { resumeOne: (sid) => sid === d9ii.dead ? { ok: false, reason: "session not found" } : true, deployStaleness: CLEAN_STALENESS },
  );
  await flush();
  check("(9ii) the requester IS in skippedParked (park honored)", result9ii.skippedParked.includes(d9ii.mgr));
  check("(9ii) the requester gets ZERO messages — park honored, no nudge pushed into its cap", pty9ii.getPending(d9ii.mgr).length === 0);
  const agg9ii = db.listEvents(d9ii.mgr).filter((ev) => ev.kind === "fleet_resume_failed");
  check("(9ii) the aggregate IS filed (the fix) — count 1, the OTHER entry's identity present", agg9ii.length === 1 &&
    agg9ii[0].detail?.count === 1 && agg9ii[0].detail.failed.some((f) => f.sessionId === d9ii.dead));
  // Minor-5 (round 2): the comment above claims "a live Lead must still be notified" — d2.lead (from 8ii)
  // is still live in this shared `db`, and nothing in this scenario touches it, so assert the claim
  // instead of just stating it.
  const leadMsgs9ii = pty9ii.getPending(d2.lead);
  const failureMsg9ii = leadMsgs9ii.find((m) => m.includes("[loom:fleet-resume-failure]") && m.includes(d9ii.dead));
  check("(9ii) the live Lead IS notified despite the requester being parked (Minor-5)", !!failureMsg9ii);

  // (9iii) The requester IS a retired recycle successor (card c5415a04: "the requester is gone"), while a
  // DIFFERENT entry fails. Minor-4 (round 2): the OLD record claimed no test seam exists for
  // `retiredRecycleSuccessorIds` without driving the whole recycle-settle machinery — FALSE. It is
  // TypeScript-`private` only at the type level; at runtime it's an ordinary Set property, so a plain
  // .mjs test can set it directly. The aggregate must still fire, exactly once.
  const D9iii = { proj: `rf-D9iii-${sfx}`, agent: `rf-D9iii-ag-${sfx}` };
  mkProject(D9iii.proj, "/tmp/rf-D9iii"); mkAgent(D9iii.agent, D9iii.proj);
  const d9iii = { mgr: `rf-D9iii-mgr-${sfx}`, dead: `rf-D9iii-dead-${sfx}` };
  mkSession({ id: d9iii.mgr, projId: D9iii.proj, agentId: D9iii.agent, role: "manager" });
  mkSession({ id: d9iii.dead, projId: B.proj, agentId: B.agent, role: "worker", parentSessionId: id.mgrB, busy: false });
  const pty9iii = new PtyStub();
  const sessions9iii = new SessionService(db, pty9iii, new OrchestrationControl());
  sessions9iii.retiredRecycleSuccessorIds.add(d9iii.mgr);
  const result9iii = sessions9iii.resumeFleetOnBoot(
    { reason: "deploy", managerSessionId: d9iii.mgr, requestedAt: now, resume: [
      { sessionId: d9iii.mgr, role: "manager", parentSessionId: null },
      { sessionId: d9iii.dead, role: "worker", parentSessionId: id.mgrB, busy: false },
    ] },
    { resumeOne: (sid) => sid === d9iii.dead ? { ok: false, reason: "session not found" } : true, deployStaleness: CLEAN_STALENESS },
  );
  await flush();
  check("(9iii) the requester is retiredSkipped (the retired-successor exclusion)", result9iii.retiredSkipped.includes(d9iii.mgr));
  check("(9iii) the requester gets ZERO messages (retired, never resumed, nothing to nudge)", pty9iii.getPending(d9iii.mgr).length === 0);
  const agg9iii = db.listEvents(d9iii.mgr).filter((ev) => ev.kind === "fleet_resume_failed");
  check("(9iii) the aggregate IS filed exactly once — the OTHER entry's identity present", agg9iii.length === 1 &&
    agg9iii[0].detail?.count === 1 && agg9iii[0].detail.failed.some((f) => f.sessionId === d9iii.dead));
} finally {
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
  ? "\n✅ ALL PASS — a daemon_restart captures the WHOLE live cross-project fleet, resumes every session (requester re-prompted, affected managers re-checked, busy-at-capture standing reviewers nudged while idle ones + converged 0-worker managers resume SILENTLY, `run` excluded, plain/parked honored, dead skipped), protects every project's worktree, tolerates an old-format intent, refuses a ghost resume whose worktree/cwd was removed (no doomed --resume spawn), and measures worktree-at-risk (intact/at-risk/indeterminate, card 6d6b1b7b) at BOTH manager-facing notice sites — the non-requester 'affected' branch and the requester's own 'code is live' branch."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
