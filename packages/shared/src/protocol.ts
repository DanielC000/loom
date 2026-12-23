import type { OrchestrationEvent, OrchestrationEventKind, PendingMerge, SessionListItem, SessionRole } from "./types.js";

// Wire protocol shared by daemon and web.
//
// Terminal WebSocket  (/ws/term/:sessionId):
//   server -> client: BINARY frames = raw pty bytes; TEXT frames = JSON TerminalControl
//   client -> server: TEXT frames = JSON TerminalInput
// Claude ptys are pinned to a fixed geometry (viewers scale by font size); only SHELL terminals
// negotiate size — a `resize` from the viewer is honored for shells and ignored for Claude ptys
// (the alt-screen repaint invariant). See ShellTerminal below.

export type TerminalControl =
  | { type: "sessionId"; id: string }   // engine session id captured/known
  | { type: "reset" }                   // pty respawned (resume) — clear xterm
  | { type: "busy"; busy: boolean }     // a turn started (true) / ended (false) — hook-driven
  | { type: "exit"; code: number | null }
  | { type: "dead" }                    // stored engine id no longer resumable
  // INFO ONLY: the daemon telling a viewer the pinned pty grid so it can size its xterm
  // (resize the grid to match + scale fontSize to fill the tile). This is NOT resize
  // negotiation — the viewer never resizes the pty; the pin stays viewer-independent.
  | { type: "geometry"; cols: number; rows: number }
  // This socket's INPUT is inert: the daemon will drop whatever the viewer sends except a repaint.
  // Sent ONCE, on attach, only to the peer it applies to — a loopback viewer never receives it, so a
  // pane that has not seen this frame is writable exactly as before. `reason` names WHY, so the pane
  // can word its own notice rather than guessing: "remote" = a non-loopback peer (decision 710a34fa —
  // stdin and resize dropped, host shells refused outright). It is a STATEMENT about the transport,
  // never a request: the daemon enforces the drop regardless of what the viewer does with this.
  | { type: "readOnly"; reason: "remote" };

export type TerminalInput =
  | { type: "stdin"; data: string }
  | { type: "repaint" }                 // force Ctrl-L repaint (tearing mitigation)
  | { type: "resize"; cols: number; rows: number }; // SHELL terminals only — fit the pty to the pane

// ── WebSocket CLOSE contract (shared by every Tier-1 WS route: /ws/term, /ws/fleet, /ws/companion) ──
//
// @decision 04314fbc — never restate a close reason as a literal at a send site or as a pattern in the
// browser; build with `gatewayTokenCloseReason` and read back with `parseGatewayTokenCloseReason`, so a
// one-word edit cannot silently downgrade a revoked-credential close to an unrecognised one.

/**
 * WebSocket close code 1008 ("policy violation") — the ONLY code the daemon sends to end a socket for a
 * reason the client must NOT retry. Every other code (1000/1001/1006/1011/…) is an ordinary disconnect.
 */
export const WS_CLOSE_POLICY_VIOLATION = 1008;

/**
 * The gateway-token status changes that kill every socket the token had open (card 3c205fb5). All four
 * mean the same thing to a browser — the credential it holds is dead — and differ only in the wording the
 * banner shows, so they are ONE list rather than four call-site literals.
 */
export const GATEWAY_TOKEN_CLOSE_CHANGES = ["revoked", "paused", "rotated", "deleted"] as const;
export type GatewayTokenCloseChange = (typeof GATEWAY_TOKEN_CLOSE_CHANGES)[number];

/** The exact close reason `GatewayTokenSocketRegistry.closeAll` sends for a token status change. */
export function gatewayTokenCloseReason(change: GatewayTokenCloseChange): string {
  return `gateway token ${change}`;
}

const GATEWAY_TOKEN_CLOSE_REASONS = new Map<string, GatewayTokenCloseChange>(
  GATEWAY_TOKEN_CLOSE_CHANGES.map((change) => [gatewayTokenCloseReason(change), change]),
);

/**
 * Read a close reason back into the change that produced it, or `null` when it is not one of the four.
 *
 * EXACT match, deliberately: the second 1008 producer below is a per-socket policy refusal where the
 * credential is fine, and a FUTURE third producer we have never seen must fall that way too. Matching
 * loosely (a prefix, a case-insensitive scan) would claim a dead credential on a reason this contract
 * does not actually define — a false app-wide alarm, the one error worth engineering against here.
 */
export function parseGatewayTokenCloseReason(reason: string | null | undefined): GatewayTokenCloseChange | null {
  return GATEWAY_TOKEN_CLOSE_REASONS.get(reason ?? "") ?? null;
}

/**
 * The OTHER 1008 producer (decision 710a34fa): a remote peer asking for a HOST SHELL terminal. Terminal
 * for that one socket, but the credential is healthy and no banner applies — which is exactly why the
 * reason, not the code, is what separates the two classes.
 */
export const SHELL_LOOPBACK_ONLY_CLOSE_REASON = "host shell terminals are loopback-only";

/**
 * A plain interactive SHELL terminal (pwsh/cmd/bash) the HUMAN spawned in a project's repo cwd from
 * the Terminals page — NOT a Claude session (no agent, engine id, role, busy, or resumability). Lives
 * in-memory in PtyHost; this is the listing shape for the web to re-attach after a detach/reload. See
 * the trust-boundary note on POST /api/terminals: spawning a shell is host-RCE-by-design, so it is a
 * HUMAN-ONLY REST endpoint and deliberately NOT exposed as an MCP tool.
 */
export interface ShellTerminal {
  id: string;
  cwd: string;
  command: string;
  label: string;
  alive: boolean;
}

// REST DTOs (subset; expanded during the build).
export interface SpawnSessionRequest {
  projectId: string;
  agentId: string;
  /** Omit to resume; present to start a NEW session (the agent's startup prompt). */
  startNew: boolean;
}

export interface ResumeSessionRequest {
  sessionId: string;
}

export type StopMode = "graceful" | "hard";
export interface StopSessionRequest {
  sessionId: string;
  mode: StopMode;
}

// ── Plan-usage status (GET /api/usage/limits) ──────────────────────────────────
// The user's REAL Claude *account/plan* usage (rate-limit headroom), fetched daemon-side from the
// undocumented OAuth usage endpoint and cached. DISTINCT from Loom's /usage page (context occupancy
// per session). Camel-cased here to match the rest of the REST DTOs; the raw endpoint is snake_case.

/** One usage window: `utilization` is 0–100; `resetsAt` is an ISO-8601 instant or null (no active reset). */
export interface UsageWindow {
  utilization: number;
  resetsAt: string | null;
}

/** Extra-usage (paid overflow) balance — only meaningful when `isEnabled`. */
export interface UsageExtra {
  isEnabled: boolean;
  monthlyLimit: number | null;
  usedCredits: number | null;
  utilization: number | null; // 0–100, null when not yet metered
}

/**
 * The parsed, cached plan-usage status. `available:false` is the graceful-degrade state (no token,
 * expired, network/HTTP error, schema drift) — Mission Control renders a muted note, never an error.
 */
export type UsageLimitsStatus =
  | {
      available: true;
      fetchedAt: string; // ISO — when this snapshot was fetched
      // card 2ed68346: the real wire response has carried an explicit `five_hour: null` (confirmed via
      // the schema-changed warn's structural-shape log, card 26b3977f) — a legitimate "no 5h window to
      // show" state, distinct from a malformed/unrecognized value, which still degrades to
      // `available:false`. Every consumer must handle null here.
      fiveHour: UsageWindow | null;
      sevenDay: UsageWindow;
      sevenDayOpus: UsageWindow | null;
      sevenDaySonnet: UsageWindow | null;
      extraUsage: UsageExtra | null;
    }
  | {
      available: false;
      reason: string;
      fetchedAt: string | null; // ISO of the last attempt, null if never tried
    };

/**
 * The `GET /api/usage/limits` response: the cached plan-usage status plus `usageHoldArmed`, whether the
 * daemon's GLOBAL usage-hold latch is armed (the predicate `worker_spawn` refuses on). A boolean only.
 */
export type UsageLimitsResponse = UsageLimitsStatus & { usageHoldArmed: boolean };

// ── Historical run-usage aggregation (GET /api/usage/history) ──────────────────────────────────
// Timespan + project-scoped HISTORICAL token/cost usage, aggregated read-only from the `runs` table
// (the only persisted time-series usage data in Loom — interactive sessions keep no history). Each run
// row carries a CUMULATIVE usage snapshot at teardown (Agent Runs #2: tokens + costUsd, per-project,
// per-agent, timestamped). DISTINCT from UsageLimitsStatus (live plan headroom) and the /usage page
// (live per-session context occupancy). Best-effort: a run whose model had no price recorded 0 costUsd,
// so costUsd is a meter, not a billing ledger; runs still in flight (no usage snapshot) are excluded.

/** The six aggregated measures shared by the grand totals and each breakdown row. `runs` is the COUNT
 *  of qualifying run rows; the token fields are CUMULATIVE billed tokens summed across those runs. */
export interface UsageHistoryTotals {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

/** Per-project breakdown row — the totals plus the project id and its display name (null if the project
 *  row is gone). */
export interface UsageHistoryProject extends UsageHistoryTotals {
  projectId: string;
  projectName: string | null;
}

/** Per-agent breakdown row — the totals plus the agent id and its display name (null if the agent row
 *  is gone). `projectId`/`projectName` identify the agent's OWNING project so identically-named agents
 *  across projects (each project seeds its own "Dev", "Bugfix", … ) disambiguate in the "all" scope. */
export interface UsageHistoryAgent extends UsageHistoryTotals {
  agentId: string;
  agentName: string | null;
  projectId: string | null;
  projectName: string | null;
}

/** GET /api/usage/history response: grand totals over the window + per-project and per-agent breakdowns.
 *  `since` echoes the (clamped) ISO cutoff actually applied; `projectId` echoes the applied filter
 *  (null = all projects). */
export interface UsageHistory {
  since: string;
  projectId: string | null;
  totals: UsageHistoryTotals;
  byProject: UsageHistoryProject[];
  byAgent: UsageHistoryAgent[];
}

// ── Interactive-session usage telemetry (GET /api/usage/sessions/history) ───────────────────────
// A real time-series of every INTERACTIVE session's BILLED usage, sampled periodically by the daemon
// (epic c9924bcd). Token-free: the sampler reads the transcript JSONL the engine already writes — no
// agent turn, no model call. Each `session_usage_samples` row is a per-interval DELTA (additive): its
// token/cost fields are the CHANGE since that session's previous sample, NOT a cumulative snapshot, so a
// windowed/bucketed sum is a plain SUM with no read-time monotonicity math (the sampler — card B —
// computes the deltas + handles transcript-rotation/reset). DISTINCT from the runs-backed UsageHistory
// above (Agent Runs): this is the OWNER'S OWN interactive usage over time. Best-effort cost: an unpriced
// model contributes 0 costUsd, so costUsd is a meter, not a billing ledger.

/** One persisted usage sample — a per-interval DELTA of billed usage for one session segment. The
 *  token/cost fields are the CHANGE since the session's previous sample (not cumulative), so they sum
 *  directly. `agentId`/`model` are nullable (defensive); `ts` is the ISO instant the sample was taken.
 *  `taskId` (card 58d5a36f) is denormalized from the session's own `taskId` at write time — same
 *  survive-session-deletion rationale as `projectId`/`agentId`. A WRITER must pass `null` for a manager/
 *  platform session (one session, many tasks — never attributable to a single task), even if that
 *  session's own `taskId` happens to be set — `usage-sampler.ts`'s two insert sites enforce this by role,
 *  not by trusting the session row never to carry one, so a purged manager/platform session can never
 *  resurface misattributed to a task via the read side's live-join fallback. Also `null` for a sample
 *  recorded before this column existed (a historical row) — the read side falls back to a live
 *  `sessions.task_id` join for those. */
export interface UsageSample {
  id: string;
  sessionId: string;
  projectId: string;
  agentId: string | null;
  model: string | null;
  ts: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  taskId: string | null;
}

/** The aggregated measures shared by the grand totals and each breakdown row. `samples` is the COUNT of
 *  sample rows in the window; the token/cost fields are summed DELTAS (genuine billed usage). */
export interface SessionUsageTotals {
  samples: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  /** {@link cacheHitRatio} of this row's own token sums — carried on the wire so a reader never has to
   *  recompute it. `null` when the row has zero cacheRead+cacheCreation+input to divide by. */
  cacheHitRatio: number | null;
}

/**
 * The prompt-cache HIT RATIO over an aggregated usage window: `cacheRead / (cacheRead + cacheCreation +
 * input)`. Loom drives real interactive `claude` sessions with a fixed startup prefix — a warm,
 * byte-stable prefix means `cache_read` dominates after turn 1 (ratio near 1); a broken prefix (the
 * prefix stopped being byte-identical turn to turn) re-pays ~the whole prefix as `cache_creation` EVERY
 * turn instead (ratio collapses toward 0). This is a pure function over already-aggregated sums — no new
 * data, just a read-time computation — so ANY {@link SessionUsageTotals}-shaped row (totals, or a
 * byProject/byAgent/byDay/bySession breakdown) can be scored the same way. `null` (not 0) when there is
 * no usage in the window to divide by — a 0 would misleadingly read as "totally broken" rather than
 * "no data".
 */
export function cacheHitRatio(t: Pick<SessionUsageTotals, "cacheReadTokens" | "cacheCreationTokens" | "inputTokens">): number | null {
  const denom = t.cacheReadTokens + t.cacheCreationTokens + t.inputTokens;
  return denom > 0 ? t.cacheReadTokens / denom : null;
}

/** Per-project breakdown row — the totals plus the project id and its display name (null if the project
 *  row is gone). */
export interface SessionUsageProject extends SessionUsageTotals {
  projectId: string;
  projectName: string | null;
}

/** Per-agent breakdown row — the totals plus the agent id and its display name (both null if the sample
 *  carried no agent or the agent row is gone). `projectId`/`projectName` identify the agent's OWNING
 *  project so identically-named agents across projects (each project seeds its own "Dev", "Bugfix", … )
 *  disambiguate in the "all" scope; both null when the agent (or its project) is gone. */
export interface SessionUsageAgent extends SessionUsageTotals {
  agentId: string | null;
  agentName: string | null;
  projectId: string | null;
  projectName: string | null;
}

/** One time-bucket row for the over-time chart — the totals for a single ISO `YYYY-MM-DD` day. The
 *  `byDay` array is ordered ascending by `day`. */
export interface SessionUsageDay extends SessionUsageTotals {
  day: string;
}

/** Per-SESSION breakdown row — the totals plus the session id, its `role` (e.g. "manager"/"worker", null
 *  for a legacy/roleless session), and the owning agent/project names (all nullable — the session or its
 *  agent may since be gone). This is the one breakdown granular enough to carry a meaningful
 *  {@link cacheHitRatio}: `byAgent`/`byProject` blend many sessions' prefixes together, but a single
 *  long-running session (a manager, most usefully) has ONE fixed startup prefix, so ITS ratio is the
 *  direct empirical read on whether that prefix stayed byte-stable across the window. Ordered by
 *  `costUsd` desc (same as byProject/byAgent) and capped at the top `SESSION_BREAKDOWN_LIMIT` rows — a
 *  long-lived install accumulates far more distinct sessions than projects/agents, and the top spenders
 *  by usage are exactly the long-running managers this ratio is for. */
export interface SessionUsageSession extends SessionUsageTotals {
  sessionId: string;
  role: string | null;
  agentId: string | null;
  agentName: string | null;
  projectId: string;
  projectName: string | null;
}

/** Per-TASK breakdown row (card 58d5a36f) — the totals for one board task, summed across every session
 *  ever attributed to it (including every session row in a recycle chain: same `taskId`, multiple
 *  `sessions` rows, each contributing its own usage samples). `taskTitle`/`taskColumnKey` are nullable —
 *  the task row may since be deleted while its usage samples survive (same "task gone, usage doesn't"
 *  posture as `projectName`/`agentName` elsewhere in this file). Deliberately EXCLUDES a manager/platform
 *  session's usage — see {@link SessionUsageHistory.orchestrationOverhead}. */
export interface SessionUsageTask extends SessionUsageTotals {
  taskId: string;
  taskTitle: string | null;
  taskColumnKey: string | null;
}

/** GET /api/usage/sessions/history response: grand totals over the window + per-project, per-agent,
 *  per-session, and per-day breakdowns. `since` echoes the (clamped) ISO cutoff actually applied;
 *  `projectId` echoes the applied filter (null = all projects). `byTask`/`orchestrationOverhead`/
 *  `unattributed` (card 58d5a36f) are OMITTED TOGETHER (never an empty array/zeroed row) unless the
 *  request opted into the task breakdown AND scoped to one REAL project — see the route's own comment.
 *  These three are a STRICT PARTITION of every in-window sample: `byTask` + `orchestrationOverhead` +
 *  `unattributed` sums EXACTLY to `totals` (never present without each other, and never a lossy subset).
 *  - `byTask` holds one row per board task that any non-manager/platform session's usage resolves to (via
 *    the sample's own denormalized `taskId`, or — for a historical sample recorded before that column
 *    existed, or one whose session row is since purged — a live `sessions.task_id` join fallback).
 *  - `orchestrationOverhead` is the single explicit carve-out bucket for manager/platform usage (one
 *    long-running session, many tasks over its lifetime — never honestly attributable to any ONE of
 *    them); a single {@link SessionUsageTotals} row, never split by task, and claimed regardless of
 *    whatever task id a manager/platform sample happens to carry (see `UsageSample.taskId`'s own doc).
 *  - `unattributed` is everything else: a non-manager/platform session with no task at all (plain/setup/
 *    auditor/assistant/operator), or a sample whose session row has since been purged and never carried
 *    its own denormalized task id — present in `totals`, reachable from neither of the other two. */
export interface SessionUsageHistory {
  since: string;
  projectId: string | null;
  totals: SessionUsageTotals;
  byProject: SessionUsageProject[];
  byAgent: SessionUsageAgent[];
  byDay: SessionUsageDay[];
  bySession: SessionUsageSession[];
  byTask?: SessionUsageTask[];
  orchestrationOverhead?: SessionUsageTotals;
  unattributed?: SessionUsageTotals;
}

// ── Session/run AUDIT LOG (the replayable + diffable timeline) ──────────────────────────────────
// A read model over Loom's EXISTING durable record — the `orchestration_events` table (the manager↔
// worker timeline: spawns, messages, redirects, merges, restarts, reports, completion/board events)
// joined with `sessions` metadata. No new capture pipeline: this exposes what is already persisted as
// a first-class, ordered, replayable + diffable surface. Served by the human-only loopback REST readers
// GET /api/audit/session/:id, /api/audit/wave/:managerId, and /api/audit/diff (NOT an agent MCP tool).

/** Whether an {@link AuditTimeline} is keyed on ONE session or a whole orchestration WAVE (a manager + its
 *  workers). The diff endpoint applies the same scope to both sides. */
export type AuditScope = "session" | "wave";

/**
 * One normalized entry on an {@link AuditTimeline} — a single `orchestration_events` row plus a `seq`
 * ordinal (0-based, its position in THIS timeline) for stable replay addressing. Mirrors the durable
 * {@link OrchestrationEventKind} record verbatim (no synthesized fields): `ts` is the recorded instant,
 * `detail` the kind-specific JSON already stored. The web replay scrubs by `seq`; `id` is the durable row id.
 */
export interface AuditEvent {
  id: string;
  /** 0-based ordinal of this event within its timeline (stable replay index). */
  seq: number;
  /** ISO instant the event was recorded. */
  ts: string;
  kind: OrchestrationEventKind;
  /** The owning manager session (a wave/tree event is filed under its manager). */
  managerSessionId: string;
  /** The worker/target session the event concerns, when applicable (null for manager-only events). */
  workerSessionId: string | null;
  /** The board task the event relates to, when applicable. */
  taskId: string | null;
  /** Kind-specific durable detail JSON (e.g. `worker_report` → `{ status, summary }`); null when none. */
  detail: Record<string, unknown> | null;
}

/** Lightweight session metadata for every session referenced by a timeline's events — so a consumer can
 *  resolve an event's actor (role/title/lineage) without a second round-trip. Drawn from the `sessions` row. */
export interface AuditSessionRef {
  id: string;
  projectId: string;
  agentId: string;
  role: SessionRole | null;
  title: string | null;
  parentSessionId: string | null;
  taskId: string | null;
  /** Recycle generation (0 = original) + the prior-generation id this was recycled from (the "predecessor"). */
  gen: number;
  recycledFrom: string | null;
  createdAt: string;
}

/**
 * An ordered, replayable audit timeline for one session (`scope:"session"` — every event where the session
 * is the manager OR the worker) or a whole orchestration wave (`scope:"wave"` — the manager plus all its
 * workers, de-duplicated). Built strictly over `orchestration_events` + `sessions`. `events` is in
 * chronological order (`ts`, then `id` as a stable tiebreaker); `seq` numbers them 0..n-1.
 */
export interface AuditTimeline {
  scope: AuditScope;
  /** The session id (`scope:"session"`) or manager session id (`scope:"wave"`) this timeline is keyed on. */
  rootId: string;
  /** Metadata for every session id referenced by an event here (`id` → ref) — the actor lookup. */
  sessions: Record<string, AuditSessionRef>;
  events: AuditEvent[];
  eventCount: number;
  /** ISO instant of the first / last event (null when the timeline is empty) — the timeline span. */
  firstTs: string | null;
  lastTs: string | null;
}

/** One step in an {@link AuditDiff}'s sequence alignment. `same` = present in both (a & b set); `added` =
 *  only in B (b set, a null); `removed` = only in A (a set, b null). Steps are in replay order. */
export interface AuditDiffStep {
  op: "same" | "added" | "removed";
  /** The compared event signature (`kind` + an outcome discriminator like `:done`/`:blocked`). */
  signature: string;
  a: AuditEvent | null;
  b: AuditEvent | null;
}

/** Per-kind count comparison between two timelines (the "outcomes changed" view). `delta` is `b - a`. */
export interface AuditKindDelta {
  kind: OrchestrationEventKind;
  a: number;
  b: number;
  delta: number;
}

/**
 * A pragmatic structured diff of two audit timelines (two sessions, or a run vs its predecessor) — what
 * changed in the SEQUENCE (an LCS alignment of the event streams by signature) and in the OUTCOMES
 * (`kindDeltas`, per-kind counts). NOT a bespoke VCS; an event's `signature` is its `kind` plus a small
 * outcome discriminator, so e.g. a `worker_report:done` vs `worker_report:blocked` shows as removed+added.
 */
export interface AuditDiff {
  a: { rootId: string; scope: AuditScope; eventCount: number };
  b: { rootId: string; scope: AuditScope; eventCount: number };
  /** Ordered LCS alignment of the two event streams (same / added / removed, in replay order). */
  steps: AuditDiffStep[];
  /** Per-kind count comparison, sorted by kind. */
  kindDeltas: AuditKindDelta[];
  summary: { sameCount: number; addedCount: number; removedCount: number; changed: boolean };
}

// ── Fleet WebSocket delta-push protocol (C1 of umbrella 1efde4ba) ───────────────────────────────
// ADDITIVE ONLY — no runtime code, no consumers, no change to any existing type (TerminalControl /
// TerminalInput and every REST DTO above stay byte-identical). `v:1` here is just a literal field on
// `hello`; there is no handshake/version-enforcement logic in this card. Reuses SessionListItem /
// PendingMerge / OrchestrationEvent VERBATIM so a delta message's shape matches what the REST
// endpoints (`/api/sessions`, `/api/orchestration/events`) already return.

/** Server → client fleet delta messages (a future `/ws/fleet`, not wired up by this card). */
export type ServerFleetMessage =
  | { t: "hello"; v: 1 }
  | { t: "session:upsert"; session: SessionListItem & { pendingMerge: PendingMerge | null } }
  | { t: "session:remove"; id: string }
  | { t: "status"; pausedScopes: string[]; schedulerEnabled: boolean; pauses?: { scope: string; since: string | null; unreadable?: true }[]; unsaved?: boolean }
  // `event` is EXACTLY the row `GET /api/orchestration/events` returns (card 670b2081: same projection
  // function, no `seq`, nothing added) and goes to every fleet socket; `managerId` just repeats
  // `event.managerSessionId` for a consumer that wants the key without reaching into the row.
  | { t: "event"; managerId: string; event: OrchestrationEvent }
  // Card 55de3b68: "the Request inbox changed — re-read GET /api/questions". Deliberately CONTENTLESS (no
  // id, title, count or state): REST stays the source of truth and this frame can never reveal more than
  // that route already does. Do not add a field.
  | { t: "questions" };

/** Client → server fleet subscription messages (a future `/ws/fleet`, not wired up by this card). */
export type ClientFleetMessage =
  | { t: "sub:events"; managerId: string; sinceSeq: number }
  | { t: "unsub:events"; managerId: string };
