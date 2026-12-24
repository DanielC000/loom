import { randomUUID } from "node:crypto";
import { resolveConfig, SESSION_RECOVERED_REASON_INTENDED_STOP, type SessionRole, type OrchestrationEvent } from "@loom/shared";
import type { Db } from "../db.js";
import { logManagerNudgeFailure } from "../sessions/manager-nudge-failure.js";
import type { OrchestrationControl } from "./control.js";
import { isSupersededByRecycle } from "./crash-orphaned-workers.js";
import { TranscriptLook, transcriptInDoubt } from "../sessions/transcript.js";
import { isValidEngineSessionId } from "../pty/engine-session-id.js";
import { deriveAwaitingReview } from "./report-resolution.js";
import { RESUME_NUDGE_TAIL, buildBlockedResumeNudgeBody } from "./resume-nudge.js";
import { isNoOpManagerWake } from "./restart.js";
import { computeWakeImpact } from "./wake-impact.js";

/**
 * Session roles the crash-recovery watchdog covers — coordination/work sessions worth auto-recovering.
 * Managers are IN scope: the motivating incident was a dead manager. `assistant` (an isolated Companion
 * session) is IN scope too: an unresumed dead Companion sits silently dark with no Mission Control signal
 * until a full daemon restart — see recordUnexpectedExit. EXCLUDES plain
 * (role null), ephemeral `run` (never resume — a restart fails it clean), `auditor` (a fire-once
 * read-and-file session), `setup`, and `workspace-auditor`.
 *
 * STRUCTURAL GUARD: expressed as a `Record<SessionRole, boolean>`, not a bare array, so a FUTURE
 * `SessionRole` addition to `SESSION_ROLES` (shared/src/types.ts) fails to COMPILE here until this map
 * picks a disposition for it — the array below is DERIVED from the map, never hand-edited.
 * @decision a933613e — do not revert this to a bare `SessionRole[]` array (that let a role go
 * unrecovered for a month with zero diagnostics) and never hand-edit RECOVERABLE_ROLES — it must stay
 * DERIVED from this map, or the compile-time exhaustiveness check is defeated.
 *
 * DISCRIMINATOR for reusing this shape elsewhere: apply it to an EXHAUSTIVE-DISPOSITION list — one whose
 * own comment already claims to account for every role, the way this one always has — where a silent
 * omission is a bug. Do NOT apply it to a narrow CAPABILITY allowlist (e.g. "only these roles may request
 * credential provisioning"): there a new role's correct default is silent exclusion (fail-closed), and
 * forcing an explicit decision on every unrelated role addition is ceremony without a safety payoff.
 */
const RECOVERABLE_ROLE_MAP: Record<SessionRole, boolean> = {
  manager: true,
  worker: true,
  platform: true,
  assistant: true,
  auditor: false,
  setup: false,
  "workspace-auditor": false,
  run: false,
};
const RECOVERABLE_ROLES: SessionRole[] = (Object.keys(RECOVERABLE_ROLE_MAP) as SessionRole[]).filter(
  (role) => RECOVERABLE_ROLE_MAP[role],
);

/**
 * Stability window: a resumed session must stay LIVE this long (since its last crash-recovery activity)
 * before the episode is declared RECOVERED and the attempt counter resets. Default 2 min — comfortably
 * longer than one watcher tick (so we actually observe survival, not just the instant the resume sets the
 * row live), short enough that a genuinely-recovered session re-arms promptly. Injectable so a test resets
 * in milliseconds.
 */
const STABILITY_WINDOW_MS = 2 * 60_000;

/** The slice of PtyHost the watcher needs for the OPTIONAL parent-manager heads-up (injectable, claude-free). */
export interface CrashRecoveryPty {
  /** Nudge text into a (live) session's busy-gated queue. Best-effort — the durable surface is the event. */
  enqueueStdin(sessionId: string, text: string): { delivered: boolean; position?: number };
}

export interface CrashRecoveryDeps {
  db: Db;
  /**
   * Resume a dead session (index.ts passes `(id) => { sessions.resume(id); return true; }`). Returns true
   * on a started resume; may THROW (unresumable: dead transcript / gone worktree / superseded) — the tick
   * catches it and the recorded attempt still counts toward the cap, so a session that can't even start
   * is bounded too. Injectable so the tick logic unit-tests with no real claude.
   */
  resume: (sessionId: string) => boolean;
  /** §17a pause registry — a human-paused session (or its manager) is never auto-resumed (watcher parity). */
  control: OrchestrationControl;
  /**
   * OPTIONAL: would `resume(sessionId)` refuse right now because a DIFFERENT, non-partner live manager
   * already holds this agent (`SessionService.findSupersedingLiveManager`, reusing resume()'s own
   * `SecondLiveManagerError` predicate)? Returns that holder's session id, or `null`/`undefined` when it
   * would not be refused for this reason. ABSENT (e.g. a hermetic test double that doesn't pass it) falls
   * back to the pre-card-63edeb55 behavior — resume() is attempted and its refusal is treated like any
   * other failure, unchanged.
   * @decision 63edeb55 — checked BEFORE `session_resume_attempt` is filed; never burns a crash-loop
   * attempt for this one refusal reason. Any OTHER resume failure keeps the pre-existing accounting.
   */
  findSupersedingLiveManager?: (sessionId: string) => string | null | undefined;
  /**
   * OPTIONAL: the waiting manager that makes `resume()` refuse this older one, or `null`/`undefined`
   * (`SessionService.findWaitingManagerAhead`, resume()'s own question).
   * @decision 20ddf9da — checked BEFORE `session_resume_attempt` is filed, like a second live manager.
   */
  findWaitingManagerAhead?: (sessionId: string) => string | null | undefined;
  /**
   * Is this session listed as waiting to be resumed (`SessionService.isWaitingResume`)?
   * @decision 20ddf9da — the retry owns it: skip it BEFORE an attempt is filed. Required, so the wiring cannot be
   * left out unseen (a test double may still omit it at run time).
   */
  isWaitingResume: (sessionId: string) => boolean;
  /**
   * OPTIONAL: would `resume(sessionId)` refuse a WORKER right now because its task already has another
   * live worker / an in-flight merge or spawn (`SessionService.findTaskClaimRefusal`)? Returns the reason
   * or `null`/`undefined`. ABSENT keeps the pre-card behavior.
   * @decision 936dd348 — checked BEFORE `session_resume_attempt` is filed, workers only; a held task is
   * structural, never a crash, so it never counts toward the cap or pages `[loom:crash-loop]`.
   */
  findTaskClaimRefusal?: (sessionId: string) => string | null | undefined;
  /** OPTIONAL: enqueue a cheap heads-up to a dead worker's live parent manager on give-up. The required,
   *  role-agnostic surface is the Mission-Control attention event + lastError; this is additive. */
  pty?: CrashRecoveryPty;
  /**
   * OPTIONAL: dispatch a post-resume continuation nudge through `SessionService.enqueueDurableNudge`
   * (index.ts passes an arrow wrapper, `(id, role, text, taskId) => sessions.enqueueDurableNudge(id, role,
   * text, taskId)`) instead of the bare `pty.enqueueStdin` this tick used to call directly for its
   * worker/assistant/operator and manager/platform continuation nudges.
   * @decision 9f7c59f1 — do not mark `enqueueDurableNudge` `private`: reverting to a raw `pty.enqueueStdin`
   * call here reopens the exact give-up-exhaustion silent-loss gap it exists to close.
   *
   * That raw call lacked `PtyHost.waitForMcpSeen` (a fresh MCP-client handshake can lose the race to an
   * immediate `enqueueStdin`, same role-gated defer `enqueueDurableNudge` itself applies via
   * `usesOrchestrationMcp`) and a durable give-up-exhaustion record. ABSENT (e.g. every existing hermetic
   * test double that doesn't pass it) falls back to the pre-9f7c59f1 raw `pty.enqueueStdin` dispatch,
   * byte-identical — additive, never a hard dependency a test double must opt into. The one-shot
   * crash-loop heads-up below (`session_recovery_abandoned`) is DELIBERATELY NOT routed through this —
   * see its own comment for why that one stays best-effort on purpose.
   */
  enqueueDurableNudge?: (sessionId: string, role: SessionRole, text: string, taskId: string | null) => void;
  /** OPTIONAL (card 96c8bd32): true when this session's first prompt was lost, so no "pick up your task" note. */
  isFirstPromptLost?: (sessionId: string) => boolean;
  /** Tick cadence; defaults to 60s. Injectable so a test drives tick() directly. */
  intervalMs?: number;
  /** Stability window (ms) before a live resume counts as recovered (counter reset). Injectable for tests. */
  stabilityMs?: number;
}

// Card bcdea586: returns the matched event's own ARRAY INDEX alongside it (not just the event) — both
// callers below need to compare POSITION, never raw `.ts` strings, against another indexed lookup over
// this SAME array. ISO timestamps are millisecond-resolution and two independently-clocked writers (this
// watcher's own tick vs the pty-exit handler, or vs the report-delivery path) can legitimately land on the
// identical millisecond; `events` is already `(ts, rowid)`-ordered (db.ts listEventsForWorker), so array
// position is the tie-invariant source of truth a raw `.ts` comparison was throwing away — the exact
// mechanism e2b6c434 proved and fixed at sessions/service.ts.
const lastOfKind = (
  events: OrchestrationEvent[], kind: OrchestrationEvent["kind"],
): { event: OrchestrationEvent; index: number } | undefined => {
  for (let i = events.length - 1; i >= 0; i--) if (events[i]!.kind === kind) return { event: events[i]!, index: i };
  return undefined;
};

/**
 * The recovery TRIGGERS the watchdog acts on. Two, both filed under the session-to-resume's id (so
 * listEventsForWorker retrieves them) and both reset by a `session_recovered` marker:
 *   • `session_died`              — an UNEXPECTED pty death while the daemon stayed healthy (the original).
 *   • `worker_report_undelivered` — a worker reported to a since-EXITED parent manager (the strand backstop,
 *      incident 22a44352): keyed on `delivered:false` rather than process-death. Only ever a manager.
 * The whole bound (attempt cap + escalation + stability reset) is shared — only the trigger differs.
 */
export const RECOVERY_TRIGGER_KINDS: ReadonlySet<OrchestrationEvent["kind"]> =
  new Set<OrchestrationEvent["kind"]>(["session_died", "worker_report_undelivered"]);

const lastTriggerOf = (
  events: OrchestrationEvent[],
): { event: OrchestrationEvent; index: number } | undefined => {
  for (let i = events.length - 1; i >= 0; i--) if (RECOVERY_TRIGGER_KINDS.has(events[i]!.kind)) return { event: events[i]!, index: i };
  return undefined;
};

/**
 * Would the watchdog's own next tick GENUINELY attempt to resume `session` right now — not merely "is it
 * eligible" ({@link isCrashRecoveryEligible}, which deliberately omits the trigger check for its own two
 * sanctioned uses — see that function's own doc) but "will anything actually wake it up". Reuses the
 * tick's OWN {@link lastTriggerOf}/{@link lastOfKind}/{@link isCrashRecoveryEligible} rather than
 * re-deriving any of their logic, so this and the tick's real gating can never drift apart.
 *
 * Deliberately does NOT also check `session_recovery_abandoned` — the tick only ever consults that event
 * INSIDE its own `attempts >= maxAttempts` branch (to decide whether to re-file it, never whether to
 * resume: it already `continue`s unconditionally past the cap either way), so the real gate is the cap
 * itself, which `isCrashRecoveryEligible`'s own `attempts < maxAttempts` already mirrors exactly. A
 * separate abandoned check here would actively DIVERGE from the tick the moment a human raises the
 * project's `crashRecoveryMaxAttempts` after an abandonment was recorded: the tick would resume again
 * (attempts now under the new, higher cap), while a stale abandoned-check here would still say no.
 *
 * @decision 09b14f15 — never gate a "wait for automatic recovery" promise on `isCrashRecoveryEligible`
 *  alone — it returns true even with no trigger filed at all (e.g. an intended stop), which the tick's
 *  own candidate query would never act on. Use this function instead.
 *
 * @decision 91ac2b79 — `opts.ignorePause` (default false, byte-identical for every existing caller) lets a
 *  keep-waiting decision ignore a REVERSIBLE human pause rather than treat it like an irreversible reason
 *  to give up; passed straight through to the one place the pause check lives, {@link isCrashRecoveryEligible}.
 */
export function willRecoverAutomatically(
  db: Db,
  control: OrchestrationControl,
  session: { id: string; role?: SessionRole | null; parentSessionId?: string | null; projectId: string; engineSessionId?: string | null; resumability?: string },
  opts?: { ignorePause?: boolean },
): boolean {
  const events = db.listEventsForWorker(session.id);
  const lastTrigger = lastTriggerOf(events);
  if (!lastTrigger) return false; // no trigger was ever filed — nothing will ever wake it
  const lastRecovered = lastOfKind(events, "session_recovered");
  // Mirrors the tick's own bcdea586 position-safe "already RESOLVED" check (line ~367 below) — never a
  // raw `.ts` comparison; both reads are drawn from this SAME `events` array.
  if (lastRecovered && lastRecovered.index >= lastTrigger.index) return false; // this episode is already closed
  return isCrashRecoveryEligible(db, control, session, opts);
}

/**
 * Strand backstop: record the DURABLE `worker_report_undelivered` wake trigger when a worker's report
 * reached NO live FIFO. Called from SessionService.workerReport after the framed notify came back
 * `boarded` — `delivered:false` with NO queue position, i.e. the manager's pty isn't alive (it idle-reaped
 * after dispatching its last worker, or its pty is otherwise gone while the row still lags `live`). A
 * live-but-busy/parked manager (`queued`, delivered:false WITH a position) is NOT a strand — its FIFO
 * drains on its next turn — so that case never records a trigger. The watchdog then bounded-auto-resumes
 * the manager (once its row is exited) via the SAME machinery as a `session_died`.
 * @decision 22a44352 — do not assume `session_died` alone covers a strand: a manager that exits CLEANLY
 * needs this separate trigger (never fire it for a live-but-busy/parked manager, whose FIFO drains itself).
 *
 * Guards (mirroring recordUnexpectedExit) so we never record a useless trigger: the manager must be a
 * recoverable, resumable role with a captured engine id, not superseded by a recycle successor, and NOT
 * usage-limit parked (a parked manager is owned by the rate-limit watcher — waking it early would fight the
 * usage hold; when its park elapses it resumes and sees the now-in-`review` task anyway). Pure DB + never
 * throws (the caller's report path must not be disturbed). Returns whether it recorded a trigger.
 */
export function recordUndeliveredReport(
  db: Db,
  manager: { id: string; role?: SessionRole | null; engineSessionId?: string | null; resumability?: string; parentSessionId?: string | null; taskId?: string | null; rateLimitedUntil?: string | null },
  ctx: { reportingWorkerId: string; taskId?: string | null },
): boolean {
  if (!manager.role || !RECOVERABLE_ROLES.includes(manager.role)) return false; // not a recoverable role
  if (!manager.engineSessionId || manager.resumability === "dead") return false; // never resumable
  if (isSupersededByRecycle(db, manager.id)) return false; // recycled — successor owns it (halted+unresolved is carved out, see that function's own doc)
  if (manager.rateLimitedUntil && manager.rateLimitedUntil > new Date().toISOString()) return false; // parked
  db.appendEvent({
    id: randomUUID(), ts: new Date().toISOString(),
    managerSessionId: manager.parentSessionId ?? manager.id, // a manager files under itself (no parent)
    workerSessionId: manager.id,                             // SUBJECT = the manager to resume
    taskId: ctx.taskId ?? null,
    kind: "worker_report_undelivered",
    detail: { role: manager.role, reportingWorker: ctx.reportingWorkerId, taskId: ctx.taskId ?? null },
  });
  return true;
}

/**
 * onExit hook (called from index.ts onExit, AFTER the row is marked `exited`): record the DURABLE
 * `session_died` trigger IFF the death was UNEXPECTED (`intended === false`) and the session is a
 * recoverable, resumable coordination/work session. An INTENDED stop (graceful / idle / user-stop /
 * recycle / merge-stop / run-teardown — every pty.stop(), which sets `live.stopping`) records NOTHING, so
 * the watchdog leaves it untouched. A whole-daemon restart / crash / SIGTERM never reaches this code path
 * (the process dies → no JS onExit runs), so those are excluded BY CONSTRUCTION — recoverStaleSessions
 * marks them `exited` with no `session_died`, and resumeFleetOnBoot owns the daemon_restart fleet. This
 * is what scopes the watchdog precisely to "a single pty died while the daemon stayed healthy".
 *
 * Filed with workerSessionId = the dead session (so listEventsForWorker retrieves it for ANY role), and
 * managerSessionId = its parent for a worker, else its own id (a manager/platform has no parent). Pure DB
 * + never throws (the caller already guards the exit path). Returns whether it recorded a death.
 */
export function recordUnexpectedExit(db: Db, sessionId: string, intended: boolean): boolean {
  if (intended) { recordIntendedStop(db, sessionId); return false; } // a deliberate Loom stop() — not a crash; no death to record
  const s = db.getSession(sessionId);
  if (!s) return false;
  if (!s.role || !RECOVERABLE_ROLES.includes(s.role)) return false; // plain / run / auditor → out of scope
  if (!s.engineSessionId || s.resumability === "dead") return false; // never resumable → nothing to resume
  if (isSupersededByRecycle(db, sessionId)) return false; // recycled/superseded (halted+unresolved carved out)
  db.appendEvent({
    id: randomUUID(), ts: new Date().toISOString(),
    managerSessionId: s.parentSessionId ?? s.id, // a worker files under its manager; a manager under itself
    workerSessionId: s.id, taskId: s.taskId ?? null,
    kind: "session_died", detail: { role: s.role },
  });
  return true;
}

/**
 * An INTENDED stop ends any crash-recovery episode that is still OPEN for the session, by filing `session_recovered`
 * {reason:"intended-stop"}. Without it the stopped session reads as a re-death: the tick sees the old
 * `session_died` with no later `session_recovered`, an exited row under the cap, and resumes it AGAIN
 * (paid turns on work its manager stopped on purpose, then a false crash-loop banner + parent notice).
 * Files nothing when no episode is open (no event on every ordinary stop) or for an out-of-scope session.
 * A genuine second crash is unaffected: it exits with `intended:false`, files a fresh `session_died` AFTER
 * this marker, and the attempt counter (attempts since the last `session_recovered`) bounds it as before.
 * Open-episode test = the tick's own position-based one (never raw `.ts`). Pure DB, never throws, idempotent
 * (a second call finds the episode closed and files nothing).
 * TWO hooks call it: onExit's intended branch (a LIVE pty stopped via pty.stop()), and SessionService's
 * durable stop intent (`retireWorkerSession`, and `recordHumanStop` — the one path under both REST `/stop`
 * and `stopSession`) — the latter covers stopping a session that is already DEAD, whose `pty.stop()` is a
 * no-op and never reaches onExit.
 *
 * NAMED RESIDUAL (owner-accepted): a graceful DAEMON stop never reaches onExit (process.exit), so an
 * episode open across it is not closed here; the boot-time fleet resume (resumeFleetOnBoot /
 * recoverCrashOrphaned*) and then this watcher resume it — wanted behaviour, not a bug.
 *
 * @decision 586507f1 — do not fix this by requiring a fresh trigger after the last attempt: a resume
 * that never starts files no exit, so the watcher would stop counting and retry every tick unbounded.
 */
export function recordIntendedStop(db: Db, sessionId: string): boolean {
  try {
    const s = db.getSession(sessionId);
    if (!s) return false;
    if (!s.role || !RECOVERABLE_ROLES.includes(s.role)) return false;
    const events = db.listEventsForWorker(sessionId);
    const lastTrigger = lastTriggerOf(events);
    if (!lastTrigger) return false;
    const lastRecovered = lastOfKind(events, "session_recovered");
    if (lastRecovered && lastRecovered.index >= lastTrigger.index) return false; // no open episode
    const episodeStart = lastRecovered?.event.ts ?? "";
    const attempts = events.filter((e) => e.kind === "session_resume_attempt" && e.ts > episodeStart).length;
    db.appendEvent({
      id: randomUUID(), ts: new Date().toISOString(),
      managerSessionId: s.parentSessionId ?? s.id, workerSessionId: s.id, taskId: s.taskId ?? null,
      kind: "session_recovered", detail: { afterAttempts: attempts, reason: SESSION_RECOVERED_REASON_INTENDED_STOP },
    });
    // Same as the tick's stable path: a closed episode must not leave a stale crash-loop banner behind.
    if (typeof s.lastError === "string" && s.lastError.startsWith("[loom:crash-loop]")) db.setLastError(s.id, null);
    return true;
  } catch { return false; }
}

/**
 * Is `session` presently crash-recovery ELIGIBLE — would the watchdog's next tick attempt (or is it still
 * within its bound to attempt) an auto-resume of it, given its CURRENT event history? Shared by the tick
 * loop's own bookkeeping and by SessionService.notifyManagerOfExitedWorker (card 289586c7): a worker the
 * watchdog is about to try to save must NOT ALSO get the definitive "will NOT come back, re-dispatch"
 * nudge — the two raced in production (worker a1c71a86: the false nudge landed immediately before three
 * auto-recovery re-confirmation worker_reports from that SAME worker). Mirrors the tick's own gates
 * (role/resumability/successor/project-config/pause/attempt-cap) without requiring a trigger to already be
 * filed. Pure DB read, never throws.
 *
 * @decision 91ac2b79 — `opts.ignorePause` (default false) skips the pause check only; every other gate
 *  (role/resumability/superseded/maxAttempts/attempt-cap) still applies. See {@link willRecoverAutomatically}'s
 *  own doc for why a caller would ever want that.
 */
export function isCrashRecoveryEligible(
  db: Db,
  control: OrchestrationControl,
  session: { id: string; role?: SessionRole | null; parentSessionId?: string | null; projectId: string; engineSessionId?: string | null; resumability?: string },
  opts?: { ignorePause?: boolean },
): boolean {
  if (!session.role || !RECOVERABLE_ROLES.includes(session.role)) return false;
  if (!session.engineSessionId || session.resumability === "dead") return false;
  if (isSupersededByRecycle(db, session.id)) return false;
  // The tick skips a held worker, so it is not eligible here either, paused or not.
  if (session.role === "worker" && db.isWorkerPauseStartBlocked(session.id)) return false;
  const project = db.getProject(session.projectId);
  if (!project) return false;
  const maxAttempts = resolveConfig(project.config).orchestration.crashRecoveryMaxAttempts;
  if (maxAttempts <= 0) return false;
  if (!opts?.ignorePause && (control.isPaused(session.id) || (session.parentSessionId && control.isPaused(session.parentSessionId)))) return false;
  const events = db.listEventsForWorker(session.id);
  const lastRecovered = lastOfKind(events, "session_recovered");
  // Card bcdea586: mechanical adaptation to lastOfKind's new {event,index} shape only — this boundary
  // filter (`.ts` comparison against episodeStart) is UNCHANGED and deliberately not part of that card's
  // fix; a same-ms tie here undercounts attempts, which reads the session as MORE eligible, the safe
  // direction for the false-"will not come back" nudge this function exists to prevent.
  const episodeStart = lastRecovered?.event.ts ?? "";
  const attempts = events.filter((e) => e.kind === "session_resume_attempt" && e.ts > episodeStart).length;
  return attempts < maxAttempts; // at/over the cap ⇒ the watchdog has abandoned (or is about to) — not eligible
}

/**
 * Every session CURRENTLY crash-recovery eligible fleet-wide (shares the tick's own candidate query +
 * {@link isCrashRecoveryEligible} — no second definition), for boot-reconcile to protect before Pass B GC.
 * PROTECTION ONLY — never resumes/mutates.
 *
 * @decision 5439b7d2 — do not refactor the tick's own resume-gating loop to call this helper (or
 * `isCrashRecoveryEligible` directly) in place of its stricter position-based tie comparison — that would
 * reintroduce the same-ms-tie under-skip card bcdea586 fixed.
 */
export function listCrashRecoveryEligibleSessionIds(db: Db, control: OrchestrationControl, opts?: { ignorePause?: boolean }): string[] {
  const out: string[] = [];
  for (const id of db.listWorkerSessionIdsWithEventKind([...RECOVERY_TRIGGER_KINDS])) {
    const s = db.getSession(id);
    if (!s) continue; // session since hard-deleted
    if (isCrashRecoveryEligible(db, control, s, opts)) out.push(id);
  }
  return out;
}

/**
 * Crash-recovery watchdog — the THIRD of three independent resume-and-nudge paths.
 * @decision 9f7c59f1 — do not assume these three resume-and-nudge paths converge on everything: only
 * durability + the MCP-seen gate are shared (report-state handling and worker nudge text also converged,
 * but ordering is DELIBERATELY not — each answers a genuinely different question).
 * @decision 90b9e904 — `orchestration/wake.ts`, `poll.ts`, and `event-triggers.ts` independently resume +
 * enqueue too and converged onto the SAME durable dispatch via `enqueueDurableNudge`'s optional `opts`
 * param (never hardcode `kind:"warning"` there — these three need `kind:"agent"`, one with `route`).
 * @decision 06ebbb78 — `resumeFleetOnBoot` also routes every continuation nudge through this same durable
 * dispatch; never reintroduce `enqueueNudge`/`deferredNudge` (or any other non-durable path) there.
 *
 * ONE deliberate exception: the crash-loop escalation heads-up below (`session_recovery_abandoned`) stays
 * on raw `pty.enqueueStdin` on purpose, best-effort — see that call site's own comment.
 *
 * Where {@link SessionService.resumeFleetOnBoot} auto-resumes the whole fleet on a deliberate
 * `daemon_restart`, and {@link SessionService.recoverCrashOrphanedWorkers} does the same for a crash / OS-
 * restart / clean stop — the two are STRICTLY mutually exclusive per boot — THIS runs on EVERY boot
 * regardless of which of those two fired, auto-recovering an ISOLATED session whose pty died UNEXPECTEDLY
 * while the daemon stayed HEALTHY — the gap that left a manager dead ~2.5h until a human noticed.
 *
 * It acts on EITHER of two durable triggers (see RECOVERY_TRIGGER_KINDS), sharing one bound:
 *   • `session_died`              — an unexpected pty death (recordUnexpectedExit; intended stops + whole-
 *      daemon restarts are excluded — see there).
 *   • `worker_report_undelivered` — the strand backstop; see recordUndeliveredReport's own doc
 *      for the incident. This is the "keyed on delivered:false rather than
 *      process-death" recovery: a CLEANLY idle-exited manager has no `session_died`, so only this trigger
 *      can re-wake it.
 *
 * @decision 22a44352
 *
 * BOUNDED + CRASH-LOOP SAFE (the load-bearing property). Auto-resume is capped at `crashRecoveryMaxAttempts`
 * (per project; 0 = off) via a PERSISTED counter — the count of `session_resume_attempt` events since the
 * last `session_recovered` reset marker, so it survives a daemon restart (mirrors busy-worker's
 * once-per-episode mark in the events table). The attempt event is recorded BEFORE the resume, so a resume
 * that instantly re-crashes still counts — the loop can NEVER under-count and run away. After N re-deaths
 * the watchdog STOPS resuming and escalates ONCE: a loud `session_recovery_abandoned` event PLUS a crash-loop
 * banner stamped on the session's `lastError`, so Mission Control surfaces it role-agnostically off the
 * session row (a dead manager has no live parent to nudge — the attention event is the uniform surface). A
 * stable, still-live resume (live for `stabilityMs` since the last attempt) records `session_recovered`,
 * resetting the counter so a later, unrelated crash starts fresh.
 *
 * Never hard-kills anything; only resumes + surfaces. Skips silently when: the session has no live recovery
 * trigger (neither `session_died` nor an unconsumed `worker_report_undelivered`); the project disabled it
 * (`crashRecoveryMaxAttempts === 0`); the session was recycled/superseded; it or its manager is human-paused;
 * or it isn't a resumable, recoverable role.
 */
export class CrashRecoveryWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly stabilityMs: number;
  /** Sessions already reported as waiting for their transcript, so a tick does not repeat it. */
  private readonly doubtLogged = new Set<string>();
  /** `held:waiting` pairs already logged: one line per wait, not one per tick. */
  private readonly heldBackLogged = new Set<string>();
  constructor(private deps: CrashRecoveryDeps) {
    this.stabilityMs = deps.stabilityMs ?? STABILITY_WINDOW_MS;
  }

  tick(now: Date = new Date()): void {
    const { db, resume, control, pty, enqueueDurableNudge, findSupersedingLiveManager, findWaitingManagerAhead, findTaskClaimRefusal, isWaitingResume } = this.deps;
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const fileEvent = (s: { id: string; parentSessionId?: string | null; taskId?: string | null }, kind: OrchestrationEvent["kind"], detail?: Record<string, unknown>): void => {
      db.appendEvent({
        id: randomUUID(), ts: nowIso,
        managerSessionId: s.parentSessionId ?? s.id, workerSessionId: s.id, taskId: s.taskId ?? null,
        kind, detail,
      });
    };
    // Card 9f7c59f1: route a continuation nudge through the MCP-seen-gated + durable
    // SessionService.enqueueDurableNudge when the caller wired it (production; index.ts), else fall back
    // to the pre-9f7c59f1 raw `pty.enqueueStdin` — byte-identical for every existing hermetic test double
    // that doesn't pass `enqueueDurableNudge`. See CrashRecoveryDeps.enqueueDurableNudge's own doc.
    const dispatchNudge = (sessionId: string, role: SessionRole | null, text: string, taskId: string | null): void => {
      if (enqueueDurableNudge && role) { enqueueDurableNudge(sessionId, role, text, taskId); return; }
      if (!pty) return;
      try { pty.enqueueStdin(sessionId, text); } catch { /* not ready yet — the resume stands */ }
    };
    // @decision 96c8bd32 — a session whose first prompt was lost is never told to carry on (resume() told it so).
    const lost = (sessionId: string): boolean => this.deps.isFirstPromptLost?.(sessionId) === true;

    // Candidate set (bf0b902c): derive it from ONE indexed query over the trigger kinds
    // (idx_orch_events_kind) instead of scanning db.listResumeCandidates() (every resumable session in
    // the fleet — 2500+ on a real install). A session that never died/orphaned can NEVER pass the
    // `lastTrigger` check below regardless — the OLD comment here claimed that short-circuit "stays
    // cheap", but it ran only AFTER listEventsForWorker had already paid a full unindexed table scan +
    // sort (the actual bug: 2558 candidates × ~3.2ms = ~8.2s of synchronous event-loop blocking per tick,
    // every 60s). Asking "which sessions ever recorded a trigger" FIRST (typically a handful, not
    // thousands) and only THEN pulling each one's full history is both correct (same end result — a
    // session with no trigger event was always going to be skipped) and cheap by construction, not by an
    // ordering claim that turned out false.
    const transcripts = new TranscriptLook((h) => db.listStoredEngineSessionIds(h));
    for (const id of db.listWorkerSessionIdsWithEventKind([...RECOVERY_TRIGGER_KINDS])) {
      const s = db.getSession(id);
      if (!s) continue;                                                   // session since hard-deleted
      if (!s.engineSessionId || s.resumability === "dead") continue;      // no longer a resume candidate
      if (!s.role || !RECOVERABLE_ROLES.includes(s.role)) continue;       // plain / run / auditor → not ours
      if (isSupersededByRecycle(db, s.id)) continue;                      // superseded (halted+unresolved carved out)

      const project = db.getProject(s.projectId);
      if (!project) continue;
      const maxAttempts = resolveConfig(project.config).orchestration.crashRecoveryMaxAttempts;
      if (maxAttempts <= 0) continue;                                     // disabled for this project

      // Human-paused (the session's own scope, its manager's, or global) → never auto-resume (watcher parity).
      if (control.isPaused(s.id) || (s.parentSessionId && control.isPaused(s.parentSessionId))) continue;
      // @decision b4256302 — a held worker stays down after the lift, until it is resumed explicitly.
      if (s.role === "worker" && db.isWorkerPauseStartBlocked(s.id)) continue;

      const events = db.listEventsForWorker(s.id);                       // chronological (ts, rowid)
      const lastTrigger = lastTriggerOf(events);                         // session_died OR worker_report_undelivered
      if (!lastTrigger) continue;                                        // defensive only — id came from a trigger-kind query, so this can't actually miss

      const lastRecovered = lastOfKind(events, "session_recovered");
      // RESOLVED: a recovery recorded at/after the latest trigger closed the episode (counter already
      // reset). Card bcdea586: compares ARRAY POSITION, never raw `.ts` strings — `lastRecovered` and
      // `lastTrigger` are BOTH drawn from this SAME `events` array (one query, line 287), so unlike
      // sessions/service.ts's own sweep (a cross-query id-join was needed there) the tie-invariant
      // position is already in hand from the linear scans above. Two independently-clocked writers (this
      // tick's own `session_recovered` stamp vs the pty-exit handler's `session_died`, or the
      // report-delivery path's `worker_report_undelivered`) CAN legitimately land on the identical
      // millisecond; a raw `>=` read that tie as "already resolved" and SILENTLY SKIPPED a genuine crash
      // recovery — the exact incident (a dead manager left unresumed) this watcher exists to prevent.
      if (lastRecovered && lastRecovered.index >= lastTrigger.index) continue;

      // Counter = resume attempts since the last reset marker (episodeStart). "" sorts before any ISO ts.
      const episodeStart = lastRecovered?.event.ts ?? "";
      const attemptEvents = events.filter((e) => e.kind === "session_resume_attempt" && e.ts > episodeStart);
      const attempts = attemptEvents.length;

      if (s.processState === "live") {
        // Running. Has it stayed live long enough since the last crash-recovery activity to declare the
        // episode RECOVERED (reset the counter)? Reference the latest of {last attempt, the death} — this
        // also re-arms after an EXTERNAL resume (resumeFleetOnBoot / a human) that left no attempt event.
        const lastAttempt = attemptEvents[attemptEvents.length - 1];
        const refMs = Date.parse(lastAttempt ? lastAttempt.ts : lastTrigger.event.ts);
        if (nowMs - refMs >= this.stabilityMs) {
          fileEvent(s, "session_recovered", { afterAttempts: attempts });
          db.setLastError(s.id, null); // clear any crash-loop banner now that it's healthy again
          // eslint-disable-next-line no-console
          console.log(`[crash-recovery-watcher] ${s.id} stably resumed after ${attempts} attempt(s) — counter reset`);
        }
        continue;                                                        // a live session is never resumed
      }

      if (s.processState !== "exited") continue;                         // 'starting' = mid-(re)spawn → settle next tick

      // Card 63edeb55 — a manager refused by resume()'s own SecondLiveManagerError check (a DIFFERENT,
      // non-partner live manager already holds this agent) never crashed; skip BEFORE the attempt is
      // ever recorded, same "not actually a candidate right now" posture as isSupersededByRecycle above —
      // see docs/decisions/63edeb55-crash-recovery-second-live-manager-is-not-a-crash.md.
      if (s.role === "manager" && findSupersedingLiveManager?.(s.id)) continue;
      if (isWaitingResume?.(s.id)) continue; // @decision 20ddf9da — the retry owns a waiting session
      // @decision 20ddf9da — the same for an older manager that a waiting one holds back.
      const ahead = s.role === "manager" ? findWaitingManagerAhead?.(s.id) : null;
      if (ahead) {
        if (!this.heldBackLogged.has(`${s.id}:${ahead}`)) console.warn(`[crash-recovery] ${s.id} not resumed: manager ${ahead} of its agent is waiting to be resumed; it is looked at again`);
        this.heldBackLogged.add(`${s.id}:${ahead}`);
        continue;
      }
      // Card 936dd348 — same posture for a worker whose task is held by another live worker / a merge:
      // skip BEFORE the attempt is recorded (and before the cap check below can page a crash-loop).
      if (s.role === "worker" && findTaskClaimRefusal?.(s.id)) continue;
      // @decision 20ddf9da — a transcript look with no answer is not an attempt: wait, and spend none of the cap.
      if (isValidEngineSessionId(s.engineSessionId) && transcriptInDoubt(transcripts.of(s))) {
        if (!this.doubtLogged.has(s.id)) console.warn(`[crash-recovery] ${s.id.slice(0, 8)} not resumed yet: its transcript folder gave no answer; it is looked at again`);
        this.doubtLogged.add(s.id);
        continue;
      }

      // Exited with an UNRECOVERED death.
      if (attempts >= maxAttempts) {
        // CRASH-LOOP SAFETY: cap reached — STOP resuming; escalate ONCE per episode (loud on Mission Control).
        const abandoned = events.some((e) => e.kind === "session_recovery_abandoned" && e.ts > episodeStart);
        if (!abandoned) {
          fileEvent(s, "session_recovery_abandoned", { role: s.role, attempts });
          db.setLastError(
            s.id,
            `[loom:crash-loop] ${s.role} ${s.id.slice(0, 8)} died ${attempts}× after auto-resume — Loom STOPPED ` +
            `auto-resuming (crash-loop safety). It will NOT come back on its own: inspect its log, fix the cause, ` +
            `then resume it manually.`,
          );
          // Additive, cheap heads-up to a LIVE parent manager (a worker only) — the event + lastError above
          // are the durable, role-agnostic surface; this just saves the manager a poll.
          if (s.role === "worker" && s.parentSessionId && pty) {
            const parent = db.getSession(s.parentSessionId);
            if (parent?.processState === "live") {
              try {
                pty.enqueueStdin(
                  s.parentSessionId,
                  `[loom:crash-loop] Your worker ${s.id}${s.taskId ? ` (task ${s.taskId.slice(0, 8)})` : ""} ` +
                  `died ${attempts}× after auto-resume — Loom STOPPED auto-resuming it (crash-loop safety). It will ` +
                  `NOT come back on its own. Inspect its log, then recycle/re-task it or fix the cause.`,
                );
              } catch (e) { logManagerNudgeFailure(s.parentSessionId, e); /* the event + lastError stand */ }
            }
          }
          // eslint-disable-next-line no-console
          console.log(`[crash-recovery-watcher] GAVE UP on ${s.id} (${s.role}) after ${attempts} re-death(s) — escalated via the session's lastError banner`);
        }
        continue;                                                        // never resume past the cap
      }

      // Under the cap → record the attempt FIRST (so a resume that instantly re-crashes still counts —
      // crash-loop bounding must never under-count), THEN resume. A throw from resume (unresumable) is
      // caught: the attempt still counts, so even a never-starting session is bounded → escalates after N.
      const attemptNo = attempts + 1;
      fileEvent(s, "session_resume_attempt", { attempt: attemptNo, maxAttempts });
      let started = false;
      let error: string | undefined;
      try { started = resume(s.id); } catch (e) { error = (e as Error).message; }
      // A bare resume injects NOTHING (resume-injects-nothing), so the recovered session would sit idle —
      // and a worker is caught by neither the idle-watcher (managers only) nor the stranded-worker hook
      // (it can't see a resume's direct setBusy(false)). So nudge it to actually continue, mirroring
      // resumeFleetOnBoot's per-role continuation nudges. Ready-gated (host.ts queues it until the resumed
      // TUI boots, then drains). Best-effort — the resume itself is the recovery; the nudge just re-engages it.
      if (started && (pty || enqueueDurableNudge)) {
        if (s.role === "worker" || s.role === "assistant") {
          // Worker/assistant nudges stay UNCONDITIONAL w.r.t. the stake-aware silencing below
          // (card c9e51581 scopes THAT to manager/platform only — neither has a board/idle-nudge
          // concept to classify against). (The `worker` sub-branch below is a SEPARATE, report-state-aware
          // condition — see card 24ed1edc just below — not a contradiction of "unconditional" here.)
          // Card 24ed1edc — ruling 2 (db05e657) reaches this path too: a worker resume nudge must not tell
          // a still-`awaitingReview` worker to "continue your assigned task" (it structurally can't — see
          // that ruling's doc in report-resolution.ts). Reuse the SAME shared predicate the boot-time path
          // (SessionService.recoverCrashOrphanedWorkers) already calls for this exact question — `events`
          // is already in hand from line 287 (same loop body), so this costs zero extra queries.
          let note: string | null;
          if (s.role === "worker") {
            const { reportedState, awaitingReview } = deriveAwaitingReview(events);
            if (awaitingReview && reportedState === "blocked") {
              // Mirrors recoverCrashOrphanedWorkers's identical `blocked` branch (sessions/service.ts): the
              // worker stopped and asked its manager for something, and the manager hasn't answered yet — it
              // CAN'T continue. A distinct nudge asks it to re-state its blocker, not to carry on.
              note = buildBlockedResumeNudgeBody(
                "[loom:auto-recovered] Your session died unexpectedly and Loom auto-resumed it.",
              );
            } else if (awaitingReview && reportedState === "done") {
              // NAMED DECISION (the card requires this be explicit, not accidental): SILENCE, matching the
              // boot path's identical done-awaiting-review case (recoverCrashOrphanedWorkers's `if
              // (w.awaitingReview)` branch sends nothing when reportedState is "done") — this branch used to
              // send the unconditional "continue your assigned task" nudge below even here. A worker still
              // awaiting review on a `done` report has nothing left to continue: the report already stands
              // and it's the manager's move next, not the worker's — "continue your assigned task" would
              // misdirect it into re-touching work that's already finished and sitting on review.
              note = null;
            } else {
              note = `[loom:auto-recovered] Your session died unexpectedly and Loom auto-resumed it — re-check your ` +
                `worktree's state, then continue your assigned task from where you left off. If you had already ` +
                `finished, call worker_report (done/blocked) so your manager isn't left waiting.`;
            }
          } else {
            note = s.role === "assistant"
              ? `[loom:auto-recovered] Your session died unexpectedly and Loom auto-resumed it — pick up where you left ` +
                `off with the human.`
              : `[loom:auto-recovered] Your session died unexpectedly and Loom auto-resumed it — pick up your task ` +
                `from where you left off.`;
          }
          // Same engine reality as resumeFleetOnBoot: a `claude --resume`'d session gets a bare "Continue"
          // turn + a reset file-read set, so carry the SHARED RESUME_NUDGE_TAIL (PL Auditor #11) here too.
          if (note && !lost(s.id)) {
            dispatchNudge(s.id, s.role, note + RESUME_NUDGE_TAIL, s.taskId ?? null);
          }
        } else {
          // manager or platform.
          //
          // @decision c9e51581 — a manager/platform with no stake in this isolated
          // crash resumes SILENTLY (Path C extension of card 61cc91c6); if a manager and its own worker
          // crash in the SAME tick, that's a known, accepted one-tick undercount — not a bug to "fix".
          //
          // causal:false (an isolated pty death isn't self-requested, unlike a daemon_restart requester).
          // liveWorkersResumed = the manager's CURRENT live worker count — this path has no "resume set"
          // list like Path A/B (it resumes ONE dead session per candidate), so "workers resumed alongside
          // it" doesn't exist; the natural analog is "does it have live workers to re-check right now".
          // queuedIoReplayed: a `worker_report_undelivered` trigger IS a specific queued/undelivered worker
          // report waiting on this manager — real work waiting, so it maps onto queuedIoReplayed and forces
          // the full nudge through the standard field rather than a bolt-on special case.
          const liveWorkersResumed = db.listWorkers(s.id).filter((w) => w.processState === "live").length;
          const impact = computeWakeImpact(db, s.id, s.role ?? null, {
            causal: false,
            liveWorkersResumed,
            queuedIoReplayed: lastTrigger.event.kind === "worker_report_undelivered" ? 1 : 0,
          });
          if (!isNoOpManagerWake(impact)) {
            // Tailor the manager nudge to the trigger: a `worker_report_undelivered` wake means a worker's
            // report reached nobody while this manager was stopped — point it straight at the review/merge
            // it missed, not the generic "died unexpectedly" copy.
            // Card b25ed05a: the dropped parenthetical asserted CURRENT board state ("the task is already
            // in 'review'") from a historical event row alone, with a live `db.listWorkers` read three
            // lines above it never consulted. Bounded even before this fix (the next sentence already
            // says "Call worker_list"), so dropping it only shortens the notice — the live check that
            // sentence already asks for is the actual source of truth for board state.
            const note = lastTrigger.event.kind === "worker_report_undelivered"
              ? `[loom:auto-recovered] Loom resumed you because a worker reported while you were stopped — its report ` +
                `reached nobody and its branch is waiting. Call worker_list: one or more workers are awaiting your ` +
                `review. Run the review→gate→merge loop on it, then continue orchestrating.`
              : s.role === "platform"
                ? `[loom:auto-recovered] Your session died unexpectedly and Loom auto-resumed it — re-orient from ` +
                  `your home board and your living resume doc, then continue your platform work from where you ` +
                  `left off.`
                : `[loom:auto-recovered] Your session died unexpectedly and Loom auto-resumed it — re-check your ` +
                  `workers' state AND worktrees (some may need attention) and continue orchestrating from where ` +
                  `you left off.`;
            if (!lost(s.id)) dispatchNudge(s.id, s.role, note + RESUME_NUDGE_TAIL, s.taskId ?? null);
          }
        }
      }
      // eslint-disable-next-line no-console
      console.log(`[crash-recovery-watcher] auto-resume ${s.id} (${s.role}) attempt ${attemptNo}/${maxAttempts} → ${started ? "started" : `failed${error ? ` (${error})` : ""}`}`);
    }
  }

  start(): void {
    this.timer = setInterval(() => { try { this.tick(); } catch { /* never let a bad tick kill the loop */ } }, this.deps.intervalMs ?? 60_000);
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}
