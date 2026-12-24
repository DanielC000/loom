import type { OrchestrationEvent, SessionListItem } from "@loom/shared";
import type { Tone } from "../theme";

// Pure fleet roll-up math + the archived-fold policy, split out of components/fleet.tsx (which is JSX,
// so it can't be imported by the hermetic node test). The widgets import these back; test/fleet.mjs
// asserts on them directly (no React, no daemon). Kept free of RUNTIME relative imports (only type-only,
// which type-stripping erases) so the node test loads it standalone — hence isRateLimited (and the
// STUCK-BUSY heuristic below) live here too, re-exported from lib/attention for their existing consumers.

// A session parked on the account/plan rate-limit cap, with its hold not yet lapsed.
export function isRateLimited(s: SessionListItem): boolean {
  return !!s.rateLimitedUntil && new Date(s.rateLimitedUntil).getTime() > Date.now();
}

// Card dfef375f round 3 item 1: a session whose usage-limit auto-resume was ABANDONED (the loop breaker
// or the independent watcher deadline bailed it) and genuinely needs a human to clear it — distinct from
// `isRateLimited`, which is false the moment a bail nulls `rateLimitedUntil`. `rateLimitBailedAt` stays
// set until an explicit human clear, so (unlike `isRateLimited`) there is no expiry to check.
export function isBailed(s: SessionListItem): boolean {
  return !!s.rateLimitBailedAt;
}

// Card dfef375f round 4 item 4: the RATE-LIMITED attention row's own guard — true only for an ordinary
// park, never for a session that is ALSO bailed (a re-cap can land after a bail, before the next resume's
// onFreshLive clears the stale marker; see pty/host.ts). A doubly-set session renders its AUTO-RESUME
// ABANDONED row (isBailed alone) instead — never both.
export function showsAsRateLimited(s: SessionListItem): boolean {
  return isRateLimited(s) && !isBailed(s);
}

// ── STUCK-BUSY heuristic (Mission Control attention queue) ─────────────────────────────────────────────
// A session that's been `busy` with a stale `lastActivity` this long is FLAGGED — UNLESS it's legitimately
// parked: a manager supervising ≥1 live/pending worker between turns, or a session that told Loom it's
// intentionally waiting (an unexpired idle_report('waiting') snooze). Both exclusions are additive —
// narrowing the two false-positive shapes (board card a1f06bcc), not the underlying "busy a long time"
// signal, so a genuinely stuck session (no workers, no snooze) is still caught.
export const STUCK_BUSY_MS = 3 * 60_000; // busy with no activity this long → likely stuck (heuristic)

// Card 8eb004fb: how long a session's queue may sit behind the human's own unsent terminal text before it is an
// attention item. Measured from `drainBlock.since` (the first moment a drain was actually blocked by the draft with
// something queued, stamped by the daemon), never from when the draft began.
export const HUMAN_DRAFT_ATTENTION_MS = 5 * 60_000;

/** A live session whose queue has been held by a human draft for longer than the threshold. Surfaces; never clears. */
export function isHumanDraftHeld(s: SessionListItem, now: number = Date.now()): boolean {
  const b = s.drainBlock;
  return s.processState === "live" && b?.reason === "human-draft" && typeof b.since === "number" && now - b.since > HUMAN_DRAFT_ATTENTION_MS;
}

export interface StuckBusyContext {
  /** A manager currently supervising ≥1 live/pending worker — it's parked between turns, not stuck. */
  hasSupervisedWorkers?: boolean;
  /** An unexpired idle_report('waiting') snooze is in effect — the session told Loom it's intentionally parked. */
  isWaitingSnoozed?: boolean;
}

export function isStuckBusy(s: SessionListItem, ctx: StuckBusyContext = {}): boolean {
  if (ctx.hasSupervisedWorkers || ctx.isWaitingSnoozed) return false;
  return s.processState === "live" && s.busy && Date.now() - new Date(s.lastActivity).getTime() > STUCK_BUSY_MS;
}

// True when `managerId` currently has ≥1 worker that's live or starting (dispatched, not yet reporting).
// A worker's depth-1 (it never spawns workers of its own), so this is a no-op / false for a worker id.
export function hasSupervisedWorkers(managerId: string, allSessions: readonly SessionListItem[]): boolean {
  return allSessions.some((w) =>
    w.role === "worker" && w.parentSessionId === managerId && (w.processState === "live" || w.processState === "starting"));
}

// True when `e` is an idle_report recording an unexpired 'waiting' snooze — the session self-reported an
// intentional park with a window, and now is still inside that window. False for any other event kind/
// state, a missing/expired snoozeUntil, or no event at all.
export function isActiveWaitingSnooze(e: OrchestrationEvent | undefined, now: number = Date.now()): boolean {
  if (!e || e.kind !== "idle_report") return false;
  const d = (e.detail ?? {}) as { state?: string; snoozeUntil?: string };
  return d.state === "waiting" && !!d.snoozeUntil && new Date(d.snoozeUntil).getTime() > now;
}

// ── Dismiss-key derivation (card 611e76ba) ────────────────────────────────────────────────────────────
// The two attention-kind families whose dismiss key is NOT simply its source event's id live here, pure
// and JSX-free, so test/attention-dismiss.mjs can assert the property that actually matters: the key is
// STABLE while the state that raised the alert is unchanged, and DIFFERENT once there is genuinely new
// news. Inline template literals in lib/attention would be untestable without React, and these two
// encode a real judgement (WHICH field is the state token) that a later edit could silently break —
// swapping `lastActivity` for a re-derived `Date.now()` would compile, render identically, and quietly
// make every × useless.
//
// @decision 611e76ba — never key a dismiss on a value that moves on its own, and never on bare identity.

/** The minimum shape of a pending Request that {@link requestAttentionBranch} needs. Structural on
 *  purpose, so this module keeps its "no runtime relative imports" property and the test can build one. */
export interface RequestDismissInput {
  id: string;
  sessionOrphaned?: boolean | null;
  escalatedAt?: string | null;
  acknowledgedUntil?: string | null;
}

/**
 * WHICH of the three presentations lib/attention renders a pending Request as. Extracted so the dismiss
 * key and the rendered branch can never disagree — they are now the same derivation, called once.
 *
 * Precedence matches the renderer: `orphaned` outranks `stale` ("the asking session is gone" is the more
 * actionable fact), and an unexpired human snooze (`acknowledgedUntil` in the future) suppresses `stale`
 * back to `pending` without touching the row's state.
 */
export function requestAttentionBranch(q: RequestDismissInput, now: number = Date.now()): "pending" | "stale" | "orphaned" {
  if (q.sessionOrphaned) return "orphaned";
  const snoozed = q.acknowledgedUntil != null && new Date(q.acknowledgedUntil).getTime() > now;
  return q.escalatedAt != null && !snoozed ? "stale" : "pending";
}

/**
 * A pending Request's dismiss key: its own id plus WHICH branch fired. Hiding the ordinary cyan row must
 * not also pre-hide the red STALE escalation it may later become, so the branch is part of the key.
 * Deliberately NOT the `escalatedAt`/`acknowledgedUntil` VALUES — the branch is the state, and keying on
 * a snooze deadline would mint a new key every time the human re-snoozed.
 */
export function requestDismissKey(q: RequestDismissInput, now: number = Date.now()): string {
  return `q:${q.id}:${requestAttentionBranch(q, now)}`;
}

/**
 * The dismiss key for a kind derived by iterating the live session feed, where the alert's state lives on
 * the session ROW rather than in an event: STUCK-BUSY, CRASH-LOOPED (the live-feed variant) and ORPHANED
 * FLEET. `lastActivity` is the state token because it is frozen for the duration of one episode and
 * advances the moment the session genuinely acts again — so a dismiss holds for THIS episode and a real
 * new one re-surfaces. For the two exited-row kinds it is frozen outright and can only move via a human
 * resume, which is exactly the "new occurrence" each of them means.
 */
export function sessionEpisodeDismissKey(prefix: string, s: Pick<SessionListItem, "id" | "lastActivity">): string {
  return `${prefix}:${s.id}:${s.lastActivity}`;
}

/**
 * RATE-LIMITED's dismiss key. The park's own END timestamp is the state token: frozen for this park,
 * different for the next one. Never the session id alone (one dismiss would hide every future park) and
 * never a remaining-time figure (it moves every poll).
 */
export function rateLimitDismissKey(s: Pick<SessionListItem, "id" | "rateLimitedUntil">): string {
  return `r:${s.id}:${s.rateLimitedUntil}`;
}

/**
 * BAILED's dismiss key (card dfef375f round 3 item 1). The marker's own stamp instant is the state
 * token: frozen for this bailed episode, different for the next one. Dismissing does NOT lift the
 * marker — that is the Clear/retry action.
 */
export function rateLimitBailedDismissKey(s: Pick<SessionListItem, "id" | "rateLimitBailedAt">): string {
  return `rb:${s.id}:${s.rateLimitBailedAt}`;
}

// QUEUE DRAINED episode derivation (card 611e76ba) — moved to @loom/shared (card 3d5fcd00) so the
// companion attention-push chat twin (packages/daemon/src/companion/attention-push.ts) can derive the
// SAME episode boundary instead of growing its own, independently-drifting copy. Re-exported here
// unchanged so every existing web caller/import path stays byte-identical; see the shared definition's
// own decision note (611e76ba) for the rationale.
export { idleDoneEpisodeStarts } from "@loom/shared";

// A compact FleetCard folds a project's ARCHIVED (exited) sessions in alongside the running set, so the
// card still reads meaningfully the moment a wave auto-archives (its workers exit → the running set
// empties, and the card would otherwise go blank). Archived rows are muted history: CAP how many feed the
// card's composition bar / offline tally so a large archive can't flood it. The header still reports the
// TRUE archived total — this cap is display-only.
export const ARCHIVED_FOLD_CAP = 6;

export function capArchived<T>(archived: readonly T[], cap = ARCHIVED_FOLD_CAP): T[] {
  return archived.slice(0, Math.max(0, cap));
}

// The sessions that are WAITING ON THE OWNER: each holds a PENDING owner Request it filed itself
// (`usePendingDecisionsBySession()`'s map, keyed by the asking session id). Only that counts. A worker's
// worker_report(blocked) waits on its MANAGER, not on the owner, so it is deliberately not a signal here.
export type WaitingOnOwner = { has(sessionId: string): boolean };
const NOBODY_WAITING: WaitingOnOwner = { has: () => false };

// The one "waiting on you" status: a solid attn capsule, because a human is the only thing that can
// move this session forward.
export const WAITING_ON_YOU = { tone: "attn", label: "waiting on you", solid: true } as const;

// Roll-up status — worst-of across the project's sessions: rate-limited > waiting on you > working >
// idle > no-live-mgr. Fed the LIVE (running) set only: severity should reflect live state, never a
// finished session (an exited row that was parked when archived could still carry a future
// rateLimitedUntil and spuriously paint the card red). Archived history surfaces in the buckets/header.
export function fleetRollup(
  sessions: SessionListItem[],
  waiting: WaitingOnOwner = NOBODY_WAITING,
): { tone: Tone; label: string; glow?: boolean; solid?: boolean } {
  if (sessions.some(isRateLimited)) return { tone: "danger", label: "rate-limited" };
  if (sessions.some(isBailed)) return { tone: "danger", label: "auto-resume abandoned" };
  if (sessions.some((s) => s.processState === "live" && waiting.has(s.id))) return { ...WAITING_ON_YOU };
  if (sessions.some((s) => s.processState === "live" && s.busy)) return { tone: "work", label: "working", glow: true };
  if (sessions.some((s) => s.role === "manager" && s.processState === "live")) return { tone: "live", label: "idle" };
  return { tone: "muted", label: "no live manager" };
}

// Worker-state tally for the composition bar — each worker lands in exactly one bucket. Fed the running
// workers PLUS the capped archived workers, which are exited and so land in `offline` (rendered muted).
// `waiting` follows the same precedence as `sessionStatus`: rate-limited, then not live, then waiting on
// the owner, then working, then idle.
export function workerBuckets(workers: SessionListItem[], waitingOn: WaitingOnOwner = NOBODY_WAITING) {
  let busy = 0, idle = 0, rl = 0, offline = 0, waiting = 0;
  for (const w of workers) {
    if (isRateLimited(w) || isBailed(w)) rl++;
    else if (w.processState !== "live") offline++;
    else if (waitingOn.has(w.id)) waiting++;
    else if (w.busy) busy++;
    else idle++;
  }
  return { busy, idle, rl, offline, waiting, total: workers.length };
}

// ── Inactive projects (the god-eye "finished wave" tier — surfaced to the user as "inactive") ───────────
// Mission Control builds its project list from the RUNNING session set, so a project whose sessions have
// ALL exited (auto-archived on exit) drops off the god-eye entirely. To keep a finished wave glanceable,
// surface projects present ONLY in the archived set — in archived, absent from the live set — as MUTED
// cards, rendered AFTER the live fleet so live projects always rank first and archived history can never
// crowd the active fleet. (The UI labels this tier "inactive" — distinct from the reversible soft-archive
// "Archived" section on the Workspace page, a genuinely different project state.) The derivation is O(n): a
// Set of live project names, then ONE pass over the archived rows (never O(n²) over a large archive). The
// rendered count is capped (ARCHIVED_ONLY_CAP) so a deep archive stays out of the way; the affordance still
// reports the true total.
//
// RESERVED homes are filtered out: the reserved/system projects (the "Loom Platform" / "Platform" homes)
// appear in the archive with zero live sessions, so they'd otherwise leak into this tier — but they're
// hidden from every other project surface, so they must never read as an "inactive" user project either.
// The archived-session wire shape (ArchivedSessionListItem) does NOT carry the structural `reserved` flag
// (that lives on Project, not Session), so the caller resolves reserved-ness — by the reserved-home project
// IDS it already discovers — and passes them here to exclude by projectId (a robust join key).
export const ARCHIVED_ONLY_CAP = 4;

export interface ArchivedOnlyProject { name: string; archived: SessionListItem[] }

export function archivedOnlyProjects(
  liveProjectNames: Iterable<string>,
  archived: readonly SessionListItem[],
  reservedProjectIds: Iterable<string> = [],
): ArchivedOnlyProject[] {
  const live = new Set(liveProjectNames);
  const reserved = new Set(reservedProjectIds);
  const byProject = new Map<string, SessionListItem[]>();
  for (const s of archived) {
    if (live.has(s.projectName)) continue; // still has live sessions → already in the active fleet
    if (reserved.has(s.projectId)) continue; // reserved/system home (Loom Platform / Platform) → never "inactive"
    (byProject.get(s.projectName) ?? byProject.set(s.projectName, []).get(s.projectName)!).push(s);
  }
  // Freshest finished wave first, so the most-recently-archived project reads at the top of the strip.
  return [...byProject.entries()]
    .map(([name, sessions]) => ({ name, archived: sessions }))
    .sort((a, b) => archivedRecency(b.archived) - archivedRecency(a.archived));
}

function archivedRecency(sessions: readonly SessionListItem[]): number {
  let max = -Infinity;
  for (const s of sessions) max = Math.max(max, +new Date(s.lastActivity));
  return max;
}

// ── The two god-eye feeds, shared by Mission Control and the Atlas Workspace node (card ff6123de) ───────
// Both surfaces read the SAME cross-project populations, so the derivations live here rather than once per
// page: a second copy drifts silently, and the symptom is two screens disagreeing about the same fleet.

/**
 * The project names the LIVE fleet covers — every project with a manager or worker row in a live
 * (non-archived) session feed, in feed order, de-duplicated.
 *
 * This is the population the inactive tier is the COMPLEMENT of: {@link archivedOnlyProjects} treats
 * anything outside this set, but present in the archive, as a finished wave. Roles other than
 * manager/worker are deliberately excluded — a project whose only live row is a companion or a setup
 * session has no wave running, so it reads as inactive, which is the behaviour Mission Control has
 * always had.
 */
export function fleetProjectNames(sessions: readonly SessionListItem[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const s of sessions) {
    if (s.role !== "manager" && s.role !== "worker") continue;
    if (seen.has(s.projectName)) continue;
    seen.add(s.projectName);
    names.push(s.projectName);
  }
  return names;
}

/**
 * Every manager a wave can be replayed from, in picker order: LIVE managers first (live-then-recency,
 * so the default subject is the wave you are driving now), then the ARCHIVED managers of finished runs
 * in the order their role-scoped feed already returns them (newest-archived first). De-duplicated by
 * id with the live row winning.
 *
 * Sessions auto-archive on exit, so a finished run's manager is absent from the live feed entirely —
 * without the archived tail the picker would show only the current wave and "replay any past run too"
 * would be a lie (card 9f010283's guardrail).
 *
 * The recency key is `lastActivity` DESC, inlined rather than taken from lib/sessions'
 * `mostRecentActivity`: this module deliberately carries no relative RUNTIME imports so the hermetic
 * node test can load it standalone (see the header). On a single row the two are the same expression.
 */
export function replayRoots(
  liveManagers: readonly SessionListItem[],
  archivedManagers: readonly SessionListItem[],
): SessionListItem[] {
  const liveIds = new Set(liveManagers.map((m) => m.id));
  return [
    ...[...liveManagers].sort((a, b) => {
      const liveA = a.processState === "live" ? 1 : 0, liveB = b.processState === "live" ? 1 : 0;
      if (liveA !== liveB) return liveB - liveA;
      return +new Date(b.lastActivity) - +new Date(a.lastActivity);
    }),
    ...archivedManagers.filter((s) => !liveIds.has(s.id)),
  ];
}

/**
 * How many rows a CROSS-PROJECT activity feed renders — Mission Control's Activity column and the
 * Atlas Workspace node's Pulse band, which read the same union of every live manager's event stream.
 *
 * ⛔ Not the PROJECT-scoped pulse (pages/ProjectHome.tsx), which caps its own, much narrower
 * population and keeps a live exit to that project's Runs page. Different feed, different number.
 *
 * @decision ff6123de — the two cross-project feeds must read ONE constant. The Workspace band shipped
 * at 40 against Mission Control's 100, and Mission Control is the surface card 5afd71bd retires — so a
 * lower cap here is 60 rows that become unreachable rather than merely summarised.
 */
export const GLOBAL_ACTIVITY_CAP = 100;

// ── The cross-project pulse's EXITED manager tier (card ef86b089) ─────────────────────────────────────
// @decision ef86b089 — these two numbers are what keeps this tier's cost FLAT in the number of exited
// managers. Never fold either into the live tier's 3s interval, and never drop the cap: the per-manager
// read (`db.listEvents`) has no LIMIT of its own, so each extra manager costs a whole event stream.
export const PULSE_EXITED_MANAGER_CAP = 8;
export const PULSE_EXITED_REFETCH_MS = 60_000;

/**
 * The exited-but-unarchived managers whose event streams the cross-project pulse should ALSO read —
 * capped, most-recently-active first. Closes the one gap card `5afd71bd` recorded when it retired
 * Mission Control: that page fanned out over EVERY non-archived manager, so live ∪ this ≡ its set.
 *
 * `sessions` is the non-archived session list (`GET /api/sessions`), so "unarchived" is the input's own
 * property, not a filter here. The complement taken is the LIVE predicate alone.
 *
 * ⚠️ No companion exclusion, deliberately, even though the band's own `fleet` carries one: a companion's
 * role is `"assistant"` (lib/sessions.ts's `COMPANION_ROLE`), so `role === "manager"` already excludes
 * every one — the predicate would read as a second guard while being dead code. `lastActivity` is inlined
 * rather than imported for the same reason `replayRoots` above inlines it (no relative RUNTIME imports).
 */
export function pulseExitedManagers(
  sessions: readonly SessionListItem[],
  cap = PULSE_EXITED_MANAGER_CAP,
): SessionListItem[] {
  return sessions
    .filter((s) => s.role === "manager" && s.processState !== "live" && s.processState !== "starting")
    .sort((a, b) => +new Date(b.lastActivity) - +new Date(a.lastActivity))
    .slice(0, Math.max(0, cap));
}

// ── BOOT STUCK pairing (card b1da256d round 2, item 3b) ─────────────────────────────────────────────────
// Extracted out of lib/attention.ts's useAttention so it's unit-testable without React/react-query: given
// a boot-dialog-stuck candidate's event stream (claude_boot_dialog_stuck/claude_boot_dialog_resolved,
// unsorted) and a liveness predicate, returns the sessions that should STILL surface a BOOT STUCK alert —
// latest-event-wins per session, a resolved pairing clears it, an owner-unreachable stuck episode
// (`detail.parentNudged===false` — see handleClaudeBootDialogStuck, sessions/service.ts) is required, and
// a stuck session that's no longer live is dropped (nobody can act on it anymore).
export interface BootStuckAlert { event: OrchestrationEvent; sessionId: string }

export function activeBootStuckAlerts(
  events: readonly OrchestrationEvent[],
  isLiveSessionId: (sessionId: string) => boolean,
): BootStuckAlert[] {
  // @decision b1da256d — a stuck/resolved pair now arrives from ONE cross-session, kind-filtered query,
  // not a per-manager fan-out — don't add a client ordinal; a plain ts sort suffices.
  const sorted = [...events].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  const latest = new Map<string, OrchestrationEvent>();
  for (const e of sorted) {
    if (e.kind === "claude_boot_dialog_stuck") {
      if ((e.detail as { parentNudged?: boolean } | undefined)?.parentNudged !== false) continue;
    } else if (e.kind !== "claude_boot_dialog_resolved") {
      continue;
    }
    latest.set(e.workerSessionId ?? e.managerSessionId, e);
  }
  const out: BootStuckAlert[] = [];
  for (const e of latest.values()) {
    if (e.kind !== "claude_boot_dialog_stuck") continue; // a claude_boot_dialog_resolved is the latest → cleared.
    const sessionId = e.workerSessionId ?? e.managerSessionId;
    if (!isLiveSessionId(sessionId)) continue; // nobody can act on a no-longer-live session's alarm
    out.push({ event: e, sessionId });
  }
  return out;
}

// ── KICKOFF DROPPED pairing (card 5c2f8108) ─────────────────────────────────────────────────────────────
// Same latest-wins pairing shape as activeBootStuckAlerts above, for manager_kickoff_dropped /
// manager_kickoff_dropped_resolved — a cross-session, kind-filtered query (never the per-manager fan-out
// `useAttention`'s own `managers` list drives), because this kind now also covers role "platform" (card
// 5c2f8108), and a Platform Lead is never a member of that role==="manager" fan-out at all (same
// `43084723` reasoning: a per-role/per-manager fan-out can make a real session's own unresolved event
// unreachable). Resolve clears it — only via handleGiveUpConfirmed's own content-match confirmation of
// the drop's own rootMsgId, never a bare completed-turn signal (see SessionService.
// handleKickoffDroppedResolved's own doc); a still-live session with no later resolve keeps surfacing it.
export interface KickoffDroppedAlert { event: OrchestrationEvent; sessionId: string }

export function activeKickoffDroppedAlerts(
  events: readonly OrchestrationEvent[],
  isLiveSessionId: (sessionId: string) => boolean,
): KickoffDroppedAlert[] {
  const sorted = [...events].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  const latest = new Map<string, OrchestrationEvent>();
  for (const e of sorted) {
    if (e.kind === "manager_kickoff_dropped") {
      if ((e.detail as { parentNudged?: boolean } | undefined)?.parentNudged !== false) continue;
    } else if (e.kind !== "manager_kickoff_dropped_resolved") {
      continue;
    }
    latest.set(e.workerSessionId ?? e.managerSessionId, e);
  }
  const out: KickoffDroppedAlert[] = [];
  for (const e of latest.values()) {
    if (e.kind !== "manager_kickoff_dropped") continue; // a manager_kickoff_dropped_resolved is the latest → cleared.
    const sessionId = e.workerSessionId ?? e.managerSessionId;
    // A first prompt that did not arrive (card 96c8bd32) stays for a session that is down or archived: the daemon
    // files the resolved event on repair, deletion and replacement, so no session lookup is needed.
    const firstPrompt = (e.detail as { firstPrompt?: boolean } | undefined)?.firstPrompt === true;
    if (!firstPrompt && !isLiveSessionId(sessionId)) continue; // nobody can act on a no-longer-live session's alarm
    out.push({ event: e, sessionId });
  }
  return out;
}

// ── CONTEXT EXHAUSTED pairing (card 66ff7321 round 3, CR finding #2) ───────────────────────────────────
// Extracted out of lib/attention.ts's useAttention, same reason as activeBootStuckAlerts/
// activeKickoffDroppedAlerts above: `manager_context_exhausted` is filed under `managerSessionId: m.id`
// for BOTH a project manager (role:"manager") and the platform Lead (role:"platform") — see
// ContextWatcher.tick's two loops — so this must be fed from a cross-session, kind-filtered query, never
// a per-manager (role==="manager" only) fan-out, same `43084723` reasoning. UNLIKE the other two pairings
// above, there is no second "resolved"/"cleared" event kind to pair against — exhaustion is a SESSION
// STATE (`Session.contextExhaustedAt`), cleared in place by a human /compact or a fresh resume turn's
// busy(true) rising edge (`pty/host.ts`'s `setBusy`) — so the caller's own predicate re-checks that LIVE
// state (and liveness) directly, rather than a second event kind ever superseding the first.
export interface ContextExhaustedAlert { event: OrchestrationEvent; sessionId: string }

export function activeContextExhaustedAlerts(
  events: readonly OrchestrationEvent[],
  isStillExhausted: (sessionId: string) => boolean,
): ContextExhaustedAlert[] {
  const sorted = [...events].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  const latest = new Map<string, OrchestrationEvent>();
  for (const e of sorted) {
    if (e.kind !== "manager_context_exhausted") continue;
    latest.set(e.managerSessionId, e);
  }
  const out: ContextExhaustedAlert[] = [];
  for (const e of latest.values()) {
    if (!isStillExhausted(e.managerSessionId)) continue; // recovered in place, or no longer live
    out.push({ event: e, sessionId: e.managerSessionId });
  }
  return out;
}

/**
 * @decision 5f825506 (item 3) — `allLiveSessions` must be role-INCLUSIVE (never a role:"manager"-only
 * subset); the liveness predicate below is deliberately role-agnostic, by construction.
 */
export function deriveContextExhaustedAlerts(
  events: readonly OrchestrationEvent[],
  allLiveSessions: readonly SessionListItem[],
): ContextExhaustedAlert[] {
  const isStillExhausted = (sessionId: string): boolean => {
    const s = allLiveSessions.find((x) => x.id === sessionId);
    return !!s && s.processState === "live" && s.contextExhaustedAt != null;
  };
  return activeContextExhaustedAlerts(events, isStillExhausted);
}

// ── MERGE latest-wins pairing (card e5458ccd round 2, item 2) ──────────────────────────────────────────
// Extracted out of lib/attention.ts's useAttention, same reason as activeBootStuckAlerts above: given a
// combined, unsorted merge_request/merge_done/merge_rejected stream, keeps the LATEST per (taskId ||
// workerSessionId || id) — EXCEPT a boot-time stale-generation attribution merge_done (`detail.
// staleGenerationAttributed`), which shares its taskId with the CURRENT generation by construction (a
// re-task targets the same card) and must never win that key over the current generation's own, still-
// live merge_request — or the "awaiting review" item built from this map never surfaces again for that task.
// @decision b4080777 — `merge_landing_aborted` is DELIBERATELY excluded from this filter (checked, not
// added): a refused batch ff may still land via a real per-candidate solo fallback, so surfacing it here
// as a "latest merge" state would flicker the fleet UI to a rejection that a moment later may not hold.
export function buildLatestMergeMap(events: readonly OrchestrationEvent[]): Map<string, OrchestrationEvent> {
  const sorted = [...events].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  const latest = new Map<string, OrchestrationEvent>();
  for (const e of sorted) {
    if (e.kind !== "merge_request" && e.kind !== "merge_done" && e.kind !== "merge_rejected") continue;
    if (e.kind === "merge_done" && (e.detail as { staleGenerationAttributed?: boolean } | null)?.staleGenerationAttributed) continue;
    latest.set(e.taskId || e.workerSessionId || e.id, e);
  }
  return latest;
}

// ── VAULT LOCK pairing (card 227d9f0b round 2) ──────────────────────────────────────────────────────────
// Same latest-wins pairing shape as activeBootStuckAlerts above, keyed by detail.repoPath instead of a
// session id: given a combined, unsorted vault_index_lock_stale/vault_index_lock_cleared event stream,
// returns the STILL-ACTIVE stale alerts — a later _cleared event for the same repoPath drops the item
// instead of waiting for a NEWER stale episode to replace it (round 1's accepted-but-scoped limitation;
// see decision 227d9f0b's round-2 section). No liveness filter here — unlike a boot-dialog alert, a stale
// vault lock isn't owned by any live session, so there's nothing to drop it on.
export function activeVaultLockAlerts(events: readonly OrchestrationEvent[]): OrchestrationEvent[] {
  const sorted = [...events].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  const latest = new Map<string, OrchestrationEvent>();
  for (const e of sorted) {
    if (e.kind !== "vault_index_lock_stale" && e.kind !== "vault_index_lock_cleared") continue;
    const repoPath = (e.detail as { repoPath?: string } | undefined)?.repoPath;
    if (!repoPath) continue; // can't key a per-repo pairing without one — drop defensively
    latest.set(repoPath, e);
  }
  const out: OrchestrationEvent[] = [];
  for (const e of latest.values()) {
    if (e.kind !== "vault_index_lock_stale") continue; // a vault_index_lock_cleared is the latest → cleared.
    out.push(e);
  }
  return out;
}

// ── VAULT ANCESTOR-ROOT REFUSAL (card f098fbd9) ─────────────────────────────────────────────────────────
// The vault auto-committer's fail-closed refusal of a vault governed by an unlisted ancestor git repo. Same
// latest-wins pairing as activeVaultLockAlerts, keyed by detail.vaultPath: a later "-cleared" event (filed at
// a boot where the vault passes) drops the item. `seedNote` carries the newest boot-seed none/ambiguous
// event's reason, so the item can say why the shared-roots list is empty — it never surfaces on its own
// (a seed of "none" is the normal state of an install with a single plain vault).
// The same list carries "untrusted-git-answer" (git's answer for the vault folder does not match the disk),
// paired the same way but in its own map, so neither refusal can clear the other.
export function activeVaultAncestorRefusals(events: readonly OrchestrationEvent[]): { alerts: OrchestrationEvent[]; seedNote: "none" | "ambiguous" | null } {
  const sorted = [...events].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  const latest = new Map<string, OrchestrationEvent>();
  const untrusted = new Map<string, OrchestrationEvent>();
  let seedNote: "none" | "ambiguous" | null = null;
  for (const e of sorted) {
    if (e.kind !== "vault_autocommit_refused_code_repo") continue;
    const d = (e.detail ?? {}) as { reason?: string; vaultPath?: string };
    if (d.reason === "shared-roots-seed-none") seedNote = "none";
    else if (d.reason === "shared-roots-seed-ambiguous") seedNote = "ambiguous";
    else if ((d.reason === "unrecognized-ancestor-root" || d.reason === "unrecognized-ancestor-root-cleared") && d.vaultPath) latest.set(d.vaultPath, e);
    else if ((d.reason === "untrusted-git-answer" || d.reason === "untrusted-git-answer-cleared") && d.vaultPath) untrusted.set(d.vaultPath, e);
  }
  const alerts = [...latest.values(), ...untrusted.values()].filter((e) => !(e.detail as { reason?: string }).reason?.endsWith("-cleared"));
  return { alerts, seedNote };
}

// ── CODEX ISOLATION GAP (card ed0858dc) ─────────────────────────────────────────────────────────────────
// Surfaces a PARENTLESS codex session's dropped claude-side protections, which the daemon files durably but
// nudges nobody about. Same one-kind-filtered-fetch shape as `activeBootStuckAlerts` above.
//
// @decision ed0858dc — never filter on `detail.nudged` alone, never add a liveness filter, never key per
// session, keep the surfacing test AFTER the latest-wins fold (never inside it), and do not read the
// 500-row `listRecentEventsByKinds` window as a cleared bound.
export interface CodexIsolationGapAlert { event: OrchestrationEvent; sessionId: string; dedupKey: string }

/** The (agent, item-set) this row is about — the actionable unit, see the record. Null ⇒ unkeyable, drop. */
function codexGapDedupKey(e: OrchestrationEvent): string | null {
  const detail = (e.detail ?? {}) as { agentId?: string | null; lineageRootId?: string | null; itemsKey?: string };
  if (!detail.itemsKey) return null; // no item-set to key on (mirrors activeVaultLockAlerts' missing-repoPath drop)
  return `${detail.agentId ?? detail.lineageRootId ?? e.workerSessionId ?? e.managerSessionId}:${detail.itemsKey}`;
}

export function activeCodexIsolationGapAlerts(events: readonly OrchestrationEvent[]): CodexIsolationGapAlert[] {
  // Fold EVERY row of the kind by (agent, item-set) first, THEN test the winner — the same two-phase shape
  // activeBootStuckAlerts/activeVaultLockAlerts use, and for the same reason: a later row has to be able to
  // SUPERSEDE an earlier alarm. Here the superseding row is a disclosure for the same (agent, item-set)
  // that was NOT parentless — i.e. the most recent thing Loom knows about this configuration did reach a
  // manager, so the human's copy of it has been handed off and should clear. Testing inside the fold
  // instead would make the alert permanent: a non-qualifying row would be skipped rather than win the key.
  const sorted = [...events].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  const latest = new Map<string, OrchestrationEvent>();
  for (const e of sorted) {
    if (e.kind !== "codex_isolation_gap_disclosed") continue;
    const dedupKey = codexGapDedupKey(e);
    if (!dedupKey) continue;
    latest.set(dedupKey, e);
  }
  const out: CodexIsolationGapAlert[] = [];
  for (const [dedupKey, e] of latest) {
    // Parentlessness needs BOTH ids present AND equal — a row missing `workerSessionId` cannot establish it
    // either way, so it is dropped rather than defaulted into either answer.
    const sessionId = e.workerSessionId;
    if (!sessionId || e.managerSessionId !== sessionId) continue; // it HAD a parent ⇒ a manager is the reader
    if ((e.detail as { nudged?: boolean } | undefined)?.nudged !== false) continue; // a nudge DID fire ⇒ addressed
    out.push({ event: e, sessionId, dedupKey });
  }
  return out;
}

// ── CRASH-LOOP ABANDONMENT, ARCHIVED-SURVIVING (card 7be85378) ─────────────────────────────────────────
// `attention.ts`'s `all.filter(isCrashLooped)` loop can only ever see a session that's still on the live
// feed (`api.allSessions` -> `db.listAllSessions`, `WHERE archived_at IS NULL`). `SessionService.
// archiveOnExit` archives every worker (and any manager/platform with zero live workers) on every exit —
// including the exit that pushes a crash-loop past its cap — and nothing un-archives it before the
// watcher's own give-up tick stamps the `[loom:crash-loop]` banner. So for exactly the population this
// kind exists to warn about, the live-feed-only loop above never builds the item at all.
// `session_recovery_abandoned` is the durable, role-agnostic event the watcher already files at that
// give-up — same shape as `claude_boot_dialog_stuck`/`vault_index_lock_stale`/`codex_isolation_gap_
// disclosed` above, each fed by its own cross-session query for the identical reason (`43084723`). This
// pairs it against the clearing `session_recovered` (latest-wins per session id, same fold shape as
// `activeVaultLockAlerts`) and excludes any session id the live feed already covers, so the two
// derivations never double-render the same episode.
//
// @decision 7be85378 — never fold these two kinds into ONE query (the far-more-frequent
// `session_recovered` can evict a still-active `session_recovery_abandoned` past the shared cap); never
// add a per-item archived-session fetch to confirm existence first (costed + rejected by `5ced500b`).
export interface CrashLoopAbandonment { event: OrchestrationEvent; sessionId: string }

export function activeCrashLoopAbandonments(
  abandonedEvents: readonly OrchestrationEvent[],
  recoveredEvents: readonly OrchestrationEvent[],
  liveSessionIds: ReadonlySet<string>,
): CrashLoopAbandonment[] {
  const combined = [...abandonedEvents, ...recoveredEvents].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  const latest = new Map<string, OrchestrationEvent>();
  for (const e of combined) {
    if (e.kind !== "session_recovery_abandoned" && e.kind !== "session_recovered") continue;
    const sessionId = e.workerSessionId ?? e.managerSessionId;
    if (!sessionId) continue; // can't key a per-session pairing without one — drop defensively
    latest.set(sessionId, e);
  }
  const out: CrashLoopAbandonment[] = [];
  for (const [sessionId, e] of latest) {
    if (e.kind !== "session_recovery_abandoned") continue; // a later session_recovered → cleared
    if (liveSessionIds.has(sessionId)) continue; // already covered by the all-derived loop — no double-render
    out.push({ event: e, sessionId });
  }
  return out;
}

// ── RECYCLE LINEAGE CONSOLIDATED (card 65294dcc) ────────────────────────────────────────────────────────
// @decision 65294dcc — own kind-filtered query (P is not a live manager); `isStillConsolidated` must stay
// `isOrphanedFleet(predecessorId)` re-checked live (no second "cleared" event exists for this kind); the
// caller must exclude any predecessor id covered here from the generic ORPHANED FLEET loop.
export interface RecycleLineageConsolidatedAlert { event: OrchestrationEvent; predecessorId: string }

export function activeRecycleLineageConsolidatedAlerts(
  events: readonly OrchestrationEvent[],
  isStillConsolidated: (predecessorId: string) => boolean,
): RecycleLineageConsolidatedAlert[] {
  const sorted = [...events].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  const latest = new Map<string, OrchestrationEvent>();
  for (const e of sorted) {
    if (e.kind !== "recycle_split_lineage_consolidated") continue;
    if (!e.managerSessionId) continue; // can't key a per-predecessor pairing without one — drop defensively
    latest.set(e.managerSessionId, e);
  }
  const out: RecycleLineageConsolidatedAlert[] = [];
  for (const [predecessorId, event] of latest) {
    if (!isStillConsolidated(predecessorId)) continue; // a human already resumed/archived/superseded P
    out.push({ event, predecessorId });
  }
  return out;
}

// ── ATTENTION ITEM → OWNING PROJECT ─────────────────────────────────────────────────────────────────────
// The ONE resolver behind every project-scoped read of the attention queue: the project Overview's
// `projAttention` list and Mission Control's per-project `attnByProject` count.
//
// @decision 5ced500b — never resolve an attention item's project through the LIVE session feed alone
// (that silently hid every archived session's item from the project Overview), and never read an
// undefined return as proof the item belongs to no project — the session pages behind it are bounded.
//
// RESOLUTION ORDER — first answer wins:
//   1. `item.projectId` (the item's own source row stated one) — returned IMMEDIATELY, so a FOREIGN
//      project's id rejects the item outright rather than falling through to a locally-resolvable sid.
//   2. `item.sessionId ?? item.workerSessionId` via `sessionProjectId` — each caller feeds that lookup
//      BOTH its live feed and whatever archived page it already polls. The pre-existing path: an item
//      that resolved before resolves identically.
//   3. `item.agentId` via `agentProjectId`, for a caller holding an agent↦project map. Omit the lookup
//      and this step is skipped (Mission Control fetches no agents).
//
// Typed structurally rather than as `AttentionItem` because lib/attention.ts imports THIS module, so
// naming its type here would be a cycle. `AttentionItem` satisfies this shape.
export interface AttentionProjectFields {
  /** Authoritative when present — the item's own source row carried a project id. */
  projectId?: string | null;
  /** Fallback hint: the agent the item is about, for a caller holding an agent↦project map. */
  agentId?: string | null;
  sessionId?: string | null;
  workerSessionId?: string | null;
}

export interface AttentionProjectLookup {
  /** session id → its project id, across every session feed the caller holds (live AND archived). */
  sessionProjectId?: (sessionId: string) => string | undefined;
  /** agent id → its project id. Omitted ⇒ step 3 above is skipped. */
  agentProjectId?: (agentId: string) => string | undefined;
}

/** The project an attention item belongs to, or undefined when none of the three steps can say. */
export function resolveAttentionProjectId(
  item: AttentionProjectFields,
  lookup: AttentionProjectLookup = {},
): string | undefined {
  if (item.projectId) return item.projectId;
  const sessionId = item.sessionId ?? item.workerSessionId;
  if (sessionId) {
    const viaSession = lookup.sessionProjectId?.(sessionId);
    if (viaSession) return viaSession;
  }
  if (item.agentId) {
    const viaAgent = lookup.agentProjectId?.(item.agentId);
    if (viaAgent) return viaAgent;
  }
  return undefined;
}

/** `resolveAttentionProjectId` as a predicate — the project Overview's own filter. */
export function attentionItemInProject(
  item: AttentionProjectFields,
  projectId: string | null | undefined,
  lookup: AttentionProjectLookup = {},
): boolean {
  if (!projectId) return false;
  return resolveAttentionProjectId(item, lookup) === projectId;
}
