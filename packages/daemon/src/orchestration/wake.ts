import { randomUUID } from "node:crypto";
import { resolveConfig } from "@loom/shared";
import type { Db } from "../db.js";
import type { CompanionRoute, SessionRole, Wake } from "@loom/shared";
import { isLikelyNearClaudeUsageLimit } from "./usage-awareness.js";
import { neutraliseLoomFrames } from "../sessions/current-plan.js";
import { keepForOwner } from "./refused-payload.js";

/** The slice of PtyHost the WakeService needs (injectable so the tick logic unit-tests claude-free). */
export interface WakePty {
  isAlive(sessionId: string): boolean;
  /**
   * Submit text as a turn if the session is idle, else queue it FIFO (drains on the next Stop). The
   * trailing `source`/`onDeliver`/`route`/`kind` mirror PtyHost.enqueueStdin (and HeartbeatPty) so the
   * real pty is assignable directly; a plain 2-arg call (every existing non-companion caller) is
   * byte-identical to before this route-aware fire path existed.
   */
  enqueueStdin(
    sessionId: string,
    text: string,
    source?: "human" | "system",
    onDeliver?: () => void,
    route?: CompanionRoute,
    kind?: "warning" | "agent",
  ): { delivered: boolean; position?: number };
  /**
   * The session's IN-FLIGHT turn's originating companion route, or null when the current turn wasn't
   * formed from a companion inbound / proactive-home submit (mirrors PtyHost.getActiveTurnOrigin).
   * Read at SCHEDULE time (not fire time) and persisted onto the Wake row, so a companion-origin
   * `wake_me` can fire its reminder back through the SAME chat route later, even after the turn that
   * scheduled it has long since ended.
   */
  getActiveTurnOrigin(sessionId: string): CompanionRoute | null;
}

export interface WakeServiceDeps {
  db: Db;
  pty: WakePty;
  /**
   * Re-spawn a stopped-but-resumable session so a fired wake can be delivered to it (auto-resume).
   * Prod-wired to SessionService.resume; throws if the session is unresumable (dead transcript) —
   * the tick treats that as "drop the wake". The test injects a recording stub (keeps this claude-free).
   */
  resume: (sessionId: string) => unknown;
  /**
   * Card 61a012ce: dispatch a fired wake's nudge DURABLY instead of via a bare `pty.enqueueStdin` — a
   * held-then-restart-lost wake used to be unrecoverable (the wake row is already deleted by the time
   * this runs — see tick()'s claim-first comment — so a bare enqueue that then never drained left NO
   * durable trace at all). Prod-wired to `SessionService.enqueueSystemNudge`, which persists a
   * `session_message_queued` record on the held path (redriven by `recoverUndeliveredMessagesOnBoot`
   * across a restart) — the SAME durable path every other agent-directed dispatch in this codebase uses.
   * REQUIRED (not optional): an omitted dep here would silently reintroduce the exact bug this card
   * fixes, so a missing wiring is a compile error rather than a latent regression. The test injects a
   * recording stub (keeps this claude-free, mirrors `resume`).
   */
  enqueueDurable: (sessionId: string, text: string, ctx: { kind: "warning" | "agent"; route?: CompanionRoute }) => { delivered: boolean; position?: number };
  /**
   * OPTIONAL: dispatch a fired wake's nudge through `SessionService.enqueueDurableNudge` (MCP-seen-gated —
   * on TOP of `enqueueDurable`'s existing durability, above) instead of going straight to `enqueueDurable`
   * — card 90b9e904: `tick()`'s not-alive branch resumes the target then immediately dispatches, the SAME
   * fresh-MCP-handshake race card 9f7c59f1 closed in `CrashRecoveryWatcher` (no comment anywhere ever
   * claimed this omission here was deliberate — it simply predates the MCP-seen-gate concept, card
   * 61a012ce's durability fix having shipped first). Prod-wired (index.ts) to `(id, role, text, taskId,
   * opts) => sessions.enqueueDurableNudge(id, role, text, taskId, opts)`. ABSENT (every existing hermetic
   * test double, incl. every test in wake.mjs above) falls back to the pre-90b9e904 `enqueueDurable` call,
   * byte-identical — additive, never a hard dependency a test double must opt into.
   */
  enqueueDurableNudge?: (
    sessionId: string, role: SessionRole | null, text: string, taskId: string | null,
    opts?: { kind?: "warning" | "agent"; route?: CompanionRoute },
  ) => void;
  /** Tick cadence; defaults to 60s. Injectable so a test can drive tick() directly. */
  intervalMs?: number;
  /**
   * "Is the account near its Claude usage limit?" — defaults to the global awareness record. A wake
   * that needs an auto-RESUME is deferred while limited (don't re-spawn into a known cap); a wake to
   * an already-live session fires regardless (it's a self-continuation, not new work). Injectable so
   * a test drives the gate deterministically. The optional 2nd arg is the resolved recency window (ms);
   * a test stub may ignore it.
   */
  isUsageLimited?: (now: Date, recencyWindowMs?: number) => boolean;
}

/** Min delay floor (anti busy-poll: a wake is a WAIT primitive, not a poll loop). */
export const MIN_DELAY_SECONDS = 30;
/** Max horizon — beyond this use a cron Schedule, not a one-shot wake. */
export const MAX_DELAY_SECONDS = 24 * 60 * 60;
/** Per-session pending-wake cap (runaway guard). */
export const MAX_PENDING_PER_SESSION = 10;

/** @decision e6277d9c — thrown by the injected `resume` dep when a due PARK wake finds its manager's worker
 *  cap full: `tick` re-inserts the wake (a strict defer, like the usage-limit branch) instead of dropping it. */
export class WakeDeferredError extends Error {
  constructor(message: string, readonly heldByPause = false) { super(message); }
}

export interface ScheduleWakeInput {
  delaySeconds?: number;
  /** Sugar for delaySeconds (×60) — the more intuitive unit for a self-scheduled wake. If BOTH
   *  delaySeconds and minutes are given, the explicit delaySeconds wins. */
  minutes?: number;
  wakeAt?: string;
  note?: string;
  /** Alias for `note` (matches the `handoffSummary`/`continuationPrompt` and `tasks_get`
   *  `id`/`taskId` sibling-alias pattern). If both are given, `note` wins. */
  reason?: string;
}

/**
 * WakeService — the one-shot self-scheduled wake-up primitive behind the `wake_me` MCP tool. Owns
 * BOTH the scheduling API (called by the task MCP router) and the trigger ticker. Mirrors the
 * RateLimitWatcher ticker shape + the Scheduler's claim-before-act / missed-fire reconcile.
 *
 * On fire a wake re-submits its `note` as a fresh turn to the session via the existing enqueueStdin
 * nudge channel (busy-gated FIFO — a wake that lands mid-turn just queues). If the target session is
 * not live, it is AUTO-RESUMED first (a stopped session brings itself back). One-shot: a fired wake
 * is deleted (unlike a recurring Schedule).
 */
export class WakeService {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Wakes a pause has held, so the one delivery can say it is late (in-memory, like the pause). */
  private heldByPause = new Set<string>();
  constructor(private deps: WakeServiceDeps) {}

  /**
   * Schedule a one-shot wake. Validates: exactly one of {delaySeconds/minutes}/wakeAt; a non-empty
   * note (or its `reason` alias); the [floor, horizon] window; the per-session cap. Throws (surfaced
   * as `{ error }` by the MCP tool) on any violation — no row is written. Returns the new wake's id +
   * resolved fire instant.
   */
  schedule(sessionId: string, input: ScheduleWakeInput, now: Date = new Date()): { wakeId: string; wakeAt: string } {
    if (!this.deps.db.getSession(sessionId)) throw new Error("session not found");
    const note = (input.note ?? input.reason ?? "").trim();
    if (!note) throw new Error("note (or reason) is required (it's the message you'll be re-prompted with on wake)");

    const hasDelaySeconds = input.delaySeconds !== undefined;
    const hasMinutes = input.minutes !== undefined;
    const hasAt = input.wakeAt !== undefined;
    if ((hasDelaySeconds || hasMinutes) === hasAt) throw new Error("provide exactly one of delaySeconds/minutes or wakeAt");

    let wakeAtMs: number;
    if (hasDelaySeconds || hasMinutes) {
      // Explicit delaySeconds wins over the minutes sugar when both are given.
      const d = hasDelaySeconds ? input.delaySeconds! : input.minutes! * 60;
      if (!Number.isFinite(d)) throw new Error("delaySeconds/minutes must be a number");
      wakeAtMs = now.getTime() + d * 1000;
    } else {
      wakeAtMs = new Date(input.wakeAt!).getTime();
      if (Number.isNaN(wakeAtMs)) throw new Error("wakeAt must be a valid ISO timestamp");
    }

    const deltaSec = (wakeAtMs - now.getTime()) / 1000;
    if (deltaSec < MIN_DELAY_SECONDS) throw new Error(`wake must be at least ${MIN_DELAY_SECONDS}s out (use it to wait, not to poll)`);
    if (deltaSec > MAX_DELAY_SECONDS) throw new Error(`wake must be within ${MAX_DELAY_SECONDS}s (~24h); for longer cadences use a schedule`);
    if (this.deps.db.countPendingWakes(sessionId) >= MAX_PENDING_PER_SESSION) {
      throw new Error(`too many pending wakes (max ${MAX_PENDING_PER_SESSION}); cancel one first`);
    }

    // SERVER-DERIVED route capture: read the CURRENT turn's originating companion route (if any) at
    // schedule time — never from agent input (the wake_me tool has no route param) — so a companion
    // session's wake_me fires back to the SAME chat later, even after this turn has ended.
    const route = this.deps.pty.getActiveTurnOrigin(sessionId) ?? undefined;
    const wake: Wake = {
      id: randomUUID(), sessionId,
      wakeAt: new Date(wakeAtMs).toISOString(), note,
      createdAt: now.toISOString(),
      ...(route ? { route } : {}),
    };
    this.deps.db.insertWake(wake);
    this.deps.db.appendEvent({
      id: randomUUID(), ts: now.toISOString(),
      managerSessionId: sessionId, kind: "wake_scheduled",
      detail: { wakeId: wake.id, wakeAt: wake.wakeAt },
    });
    return { wakeId: wake.id, wakeAt: wake.wakeAt };
  }

  /** Cancel one of THIS session's wakes (scoped: a session can only touch its own). */
  cancel(sessionId: string, wakeId: string): { cancelled: boolean } {
    const w = this.deps.db.getWake(wakeId);
    if (!w || w.sessionId !== sessionId) return { cancelled: false };
    this.deps.db.deleteWake(wakeId);
    return { cancelled: true };
  }

  /** This session's pending wakes. */
  list(sessionId: string): Wake[] {
    return this.deps.db.listWakesForSession(sessionId);
  }

  /**
   * One trigger pass: deliver every due wake. CLAIM-FIRST (delete before any side effect, per the
   * Scheduler's finding-2) so a throwing delivery can't re-fire the same wake next tick. Claim-first
   * guards ONLY against a re-fire loop — it says nothing about whether the delivery itself survives a
   * restart before it drains; that's a SEPARATE guarantee `enqueueDurable` provides (card 61a012ce).
   *   - live           → enqueue the nudge (durably — see `enqueueDurable`'s own doc).
   *   - not live + usage-limited → DEFER (re-insert; don't auto-resume into a known cap).
   *   - not live + ok  → auto-resume, then enqueue.
   *   - unresumable (resume throws) → drop (wake_dropped event).
   */
  async tick(now: Date = new Date()): Promise<void> {
    const due = this.deps.db.listDueWakes(now.toISOString());
    if (due.length === 0) return;
    // Recency window = daemon-global `platform.rateLimit.recencyWindowMs`, resolved LIVE (a test stub
    // ignores the extra arg).
    const recencyWindowMs = resolveConfig(undefined, this.deps.db.getPlatformConfig()).platform.rateLimit.recencyWindowMs;
    const usageLimited = (this.deps.isUsageLimited ?? isLikelyNearClaudeUsageLimit)(now, recencyWindowMs);

    for (const w of due) {
      this.deps.db.deleteWake(w.id); // claim the slot first
      try {
        // A parked worker's wake with an opt-in current plan: the resume result carries the plan text, appended
        // to THIS note below so the note and the plan are ONE turn (never a separate plan turn ahead of it).
        let planText: string | null = null;
        let recordPlan: (() => void) | null = null;
        if (!this.deps.pty.isAlive(w.sessionId)) {
          if (usageLimited) { this.deps.db.insertWake(w); continue; } // defer — don't resume into a cap
          const resumed = await this.deps.resume(w.sessionId); // throws if unresumable → caught below → dropped
          const carried = resumed as { wakePlanText?: unknown; recordWakePlan?: unknown } | null | undefined;
          if (carried && typeof carried.wakePlanText === "string" && carried.wakePlanText !== "") {
            planText = carried.wakePlanText;
            recordPlan = typeof carried.recordWakePlan === "function" ? (carried.recordWakePlan as () => void) : null;
          }
        }
        const late = this.heldByPause.delete(w.id) ? ` It is late: it was due at ${w.wakeAt} and was held while orchestration was paused.` : "";
        const note = framedNote(w) + late;
        const reminder = framedReminder(w) + late;
        const noteText = (): string => (planText && !w.route ? `${note}\n\n${planText}` : note);
        // Route-aware fire: a companion-origin wake (route captured at schedule time) delivers a
        // [loom:reminder] turn through the SAME per-turn route path the heartbeat uses — carrying the
        // route into enqueueDurable so a later chat_reply resolves back to this exact chat. Every OTHER
        // wake (route undefined — the overwhelming majority) takes the EXACT plain dispatch that ran
        // before this feature existed, modulo the card 61a012ce durability fix below: byte-identical
        // otherwise.
        // kind:"agent" — a scheduled wake-up carries the agent's own arbitrary, specific note-to-self
        // (or, when routed, a companion reminder); it must land as its own turn, never mashed with
        // anything else queued behind it.
        // DURABLE dispatch, not a bare `pty.enqueueStdin`: the wake row is already deleted above
        // (claim-first, so a re-fire loop is impossible). This persists a `session_message_queued`
        // record on the held path, redriven by `recoverUndeliveredMessagesOnBoot` — the wake row's
        // lifecycle (anti-re-fire) and the message's durability (anti-loss) are separate, orthogonal
        // mechanisms.
        //
        // @decision 61a012ce — before this card, the same claim-first deletion paired with a bare
        // enqueue meant a held delivery lost to a restart before drain had no surviving record anywhere.
        //
        // Card 90b9e904: MCP-seen-gated dispatch via the injected enqueueDurableNudge (see its own doc)
        // when wired (production); ABSENT falls back to the pre-90b9e904 enqueueDurable call, unchanged.
        if (this.deps.enqueueDurableNudge) {
          const role = this.deps.db.getSession(w.sessionId)?.role ?? null;
          if (w.route) {
            this.deps.enqueueDurableNudge(w.sessionId, role, reminder, null, { kind: "agent", route: w.route });
          } else {
            this.deps.enqueueDurableNudge(w.sessionId, role, noteText(), null, { kind: "agent" });
          }
        } else if (w.route) {
          this.deps.enqueueDurable(w.sessionId, reminder, { kind: "agent", route: w.route });
        } else {
          this.deps.enqueueDurable(w.sessionId, noteText(), { kind: "agent" });
        }
        if (planText && !w.route && recordPlan) { try { recordPlan(); } catch { /* best-effort stamp */ } }
        this.deps.db.appendEvent({
          id: randomUUID(), ts: now.toISOString(),
          managerSessionId: w.sessionId, kind: "wake_fired",
          detail: { wakeId: w.id, wakeAt: w.wakeAt },
        });
      } catch (e) {
        if (e instanceof WakeDeferredError) {
          if (e.heldByPause) this.heldByPause.add(w.id);
          this.deps.db.insertWake(w); continue;
        }
        // This catch covers ONLY a THROW: `isAlive` (never throws) or `resume()` (throws for an
        // unresumable/dead-transcript session — the "session is gone" case this event is named for).
        // Card 61a012ce: it does NOT, and never did, cover a held-but-undelivered delivery — `enqueueDurable`
        // (like the bare `pty.enqueueStdin` it replaced) returns normally with `delivered:false` when the
        // target is merely busy; that is not an error and must not be misread as one. Drop the wake
        // (already claimed above) + record why.
        this.deps.db.appendEvent({
          id: randomUUID(), ts: now.toISOString(),
          managerSessionId: w.sessionId, kind: "wake_dropped",
          detail: { wakeId: w.id, wakeAt: w.wakeAt, reason: (e as Error).message },
        });
        this.handDroppedNoteOn(w, (e as Error).message);
      }
    }
  }

  /**
   * A dropped wake's note goes to the worker's manager in words. Never throws: the drop is already recorded.
   * @decision 717ac173 — never drop a worker's wake with only an event: the note it carried is owed to somebody.
   */
  private handDroppedNoteOn(w: Wake, why: string): void {
    try {
      const s = this.deps.db.getSession(w.sessionId);
      if (s?.role !== "worker") return;
      if (!s.parentSessionId) { keepForOwner(this.deps.db, s.id, `a wake was dropped: ${why}`, [w.note]); return; }
      if (!this.deps.enqueueDurableNudge) return;
      this.deps.enqueueDurableNudge(s.parentSessionId, this.deps.db.getSession(s.parentSessionId)?.role ?? null,
        `[loom:wake-dropped] worker ${s.id}${s.taskId ? ` (task ${s.taskId})` : ""} could not be woken and the wake is gone: ${why}. ` +
        `Its note to itself was:\n${neutraliseLoomFrames(w.note)}`, s.taskId ?? null);
    } catch (e) {
      console.warn(`[wake] could not hand on the note of dropped wake ${w.id}: ${(e as Error)?.message ?? e}`);
    }
  }

  /** Start ticking. A wake whose wake_at is already in the past (daemon was down across it) fires on
   *  this first tick — deliver late, not never (one-shot, so no catch-up flood).
   *
   * @decision 9edfc663 — the initial tick is fire-and-forget; never let it reject unhandled.
   */
  start(now: Date = new Date()): void {
    void this.tick(now).catch((e) => {
      // eslint-disable-next-line no-console
      console.error(`[wake] initial tick failed:`, (e as Error).message);
    });
    this.timer = setInterval(() => { void this.tick().catch((e) => {
      // eslint-disable-next-line no-console
      console.error(`[wake] tick failed:`, (e as Error).message);
    }); }, this.deps.intervalMs ?? 60_000);
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}

// @decision 0e5d61e1 — the wake note is agent-written text that outlives its turn (it survives a recycle): neutralise it in both frames.
function framedNote(w: Wake): string {
  return `[loom:wake] Your scheduled wake-up (set ${w.createdAt}) fired. Your note: "${neutraliseLoomFrames(w.note)}". If you were waiting on a process or condition, check it now.`;
}

/** Companion-route variant of framedNote — distinctly tagged so a wake fired back into a chat route
 *  reads as a reminder-to-continue-the-conversation, not a bare internal nudge. */
function framedReminder(w: Wake): string {
  return `[loom:reminder] Your scheduled wake-up (set ${w.createdAt}) fired. Your note: "${neutraliseLoomFrames(w.note)}". If you were waiting on a process or condition, check it now.`;
}
