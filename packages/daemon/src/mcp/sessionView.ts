import type { SessionListItem } from "@loom/shared";
import { pickFields } from "./entityRowFields.js";

// Shared MCP-layer projection for the cross-project session list tools (audit list_sessions +
// platform list_all_sessions). This is a PRESENTATION projection only — it never touches the db
// query semantics; the same enriched SessionListItem[] is fetched, then thinned here.

// SESSION-ID NAMING POLICY (card 7fcb586a): the settled rule for every MCP surface that returns a
// session id to an agent lives on `Session` in `@loom/shared` (packages/shared/src/types.ts) — hosted
// there, not here, because it governs surfaces across both packages (my_context, events_search,
// auditRequestItem, input params), not just this file's list-projection surface. Read it there rather
// than re-deriving it. SessionSummary/SessionListItem's own `id` field below is a case of that policy's
// rule 3 (a record's own primary key stays bare `id`) — see `Session.id`'s own doc for the full reasoning.

/**
 * The lightweight session row the list tools return by DEFAULT — a compact projection that keeps
 * just what's needed to triage + address a session (its id, project, agent, lifecycle state, and
 * context meters) and DROPS the heavy/verbose fields (title, cwd, engineSessionId, branch, worktree
 * path, lineage ids, errors, rate-limit bookkeeping). Mirrors tasks_list's TaskSummary: a full list
 * of dozens of enriched session rows was a 300K+ blob, so a default list read here stays bounded.
 * Callers that need a whole record opt in with full:true (or read one transcript via transcript_read).
 * `turnSeq:0` ALONE is not evidence of a wedge — see worker_list's `neverCompletedTurn` doc
 * (orchestration.ts) for why a genuinely long first turn reads identically. ⛔ Never compare `turnSeq`
 * against `ctxTurns` either — different units (see `Session.turnSeq`'s own doc in @loom/shared for the
 * full reasoning); a large gap between them is the normal case, not a signal.
 */
export type SessionSummary = Pick<
  SessionListItem,
  | "id" | "projectId" | "projectName" | "agentId" | "agentName" | "role" | "processState"
  | "busy" | "archivedAt" | "createdAt" | "lastActivity" | "model"
  | "ctxInputTokens" | "ctxTurns" | "turnSeq"
>;

/** Project ONE enriched session row down to its summary. Optional fields normalise to null. */
export const toSessionSummary = (s: SessionListItem): SessionSummary => ({
  id: s.id,
  projectId: s.projectId,
  projectName: s.projectName,
  agentId: s.agentId,
  agentName: s.agentName,
  role: s.role ?? null,
  processState: s.processState,
  busy: s.busy,
  archivedAt: s.archivedAt ?? null,
  createdAt: s.createdAt,
  lastActivity: s.lastActivity,
  model: s.model ?? null,
  ctxInputTokens: s.ctxInputTokens ?? null,
  ctxTurns: s.ctxTurns ?? null,
  // `turnSeq` has no `null` member (unlike ctxInputTokens/ctxTurns above) — db.ts's own row mapper
  // always populates it with a real number (defaulting to 0), so `?? 0` here mirrors that same
  // convention, not a null-vs-measured-zero ambiguity (see orchestration.ts's `w.turnSeq ?? 0`).
  turnSeq: s.turnSeq ?? 0,
});

/**
 * The session-list STATE filter (process lifecycle), mirroring tasks_list's excludeDone precedent:
 * the lightweight cross-project feed DEFAULTS to live (non-exited) sessions so it stays bounded as
 * finished sessions pile up; "exited"/"all" opt into history. This is the process axis (has the engine
 * exited) and is ORTHOGONAL to the audit tool's `scope` axis (archived-vs-not) — a session can be
 * exited-but-not-archived (which is exactly what was streaming back forever). "live" keeps every
 * non-terminal ProcessState (none|starting|live); only "exited" is dropped.
 */
export type SessionStateFilter = "live" | "exited" | "all";

/** Filter an enriched session list by process-lifecycle state (see {@link SessionStateFilter}). Pure. */
export function filterSessionsByState(
  rows: SessionListItem[], state: SessionStateFilter,
): SessionListItem[] {
  if (state === "all") return rows;
  const wantExited = state === "exited";
  return rows.filter((s) => (s.processState === "exited") === wantExited);
}

/**
 * Backstop cap on a DEFAULT (summary) cross-project session list so a `state:"all"`/`"exited"` (or audit
 * `scope:"all"`, which keeps every archived row) read can't overflow the tool-result token cap with no
 * explicit limit. Callers opt past it with an explicit limit/offset; full:true is an explicit heavy
 * opt-in and is NOT capped here. SIZED BY MEASUREMENT, not a round number: the old 200 LIED — 200 summary
 * rows ran ~71K chars at audit scope:all and still overflowed the cap (PL Auditor finding #5), forcing a
 * manual re-issue at limit:40. A worst-case summary row is ~480 chars, so 50 rows ≈ 24K chars —
 * comfortably under the ~48K-char "safely under the tool-result cap" figure the transcript pager uses
 * (TRANSCRIPT_PAGE_CHAR_BUDGET), with ~2× headroom.
 */
export const DEFAULT_SESSION_SUMMARY_CAP = 50;

// @decision b6e3493f — sentinel is against SessionListItem, not bare Session: every real caller
// (list_all_sessions, list_sessions) feeds enriched rows, so a bare `keyof Session` sentinel would
// silently drop projectName/agentName today, not just hypothetically.
// @decision 08c81809 — reachedReadyAt excluded: purely internal boot-reconcile machinery (the durable
// settle-reconcile discriminator), never a field an agent-facing view should carry.
// @decision 963462f5 — forcedPlain excluded too, same posture: purely internal spawn machinery.
// @decision 0eaaa693 — cutBaseSha excluded too, same posture: purely internal merge-safety plumbing.
// @decision aaacafe4 — reviewOfTaskId excluded too, same posture: purely internal usage-attribution
// plumbing (the usage sampler's own fallback), never a field an agent-facing view should carry.
// @decision 2ef54430 — codexProvider excluded too, same posture: internal spawn plumbing (a connection reference).
// modalHold (card 91d182c6) excluded too: a REST/WS projection for the human session page, never a DB row column.
// drainBlock (card c0990900) excluded for the same reason.
// ctxWindowTokens excluded too: the engine-reported window is an input to the derived ctxPct/contextWindow
// agents already read, not a field of its own on this view.
// @decision 64cba82c — remoteControl excluded too: a human-only setting's pin, internal spawn plumbing.
const SESSION_LIST_FIELDS: Record<Exclude<keyof SessionListItem, "remoteControl" | "reachedReadyAt" | "forcedPlain" | "humanInteractive" | "cutBaseSha" | "reviewOfTaskId" | "codexProvider" | "modalHold" | "drainBlock" | "mailAccess" | "ctxWindowTokens">, 1> = {
  id: 1, projectId: 1, agentId: 1, engineSessionId: 1, title: 1, cwd: 1, processState: 1,
  resumability: 1, busy: 1, createdAt: 1, lastActivity: 1, lastError: 1, role: 1,
  parentSessionId: 1, taskId: 1, worktreePath: 1, branch: 1, reviewBaseSha: 1, repoKey: 1,
  gen: 1, recycledFrom: 1, ctxInputTokens: 1, ctxTurns: 1, turnSeq: 1, ctxUpdatedAt: 1,
  model: 1, rateLimitedUntil: 1, rateLimitDeadline: 1, rateLimitBailedAt: 1, contextExhaustedAt: 1, browserTesting: 1, documentConversion: 1,
  restrictedTools: 1, noCommit: 1, skills: 1, connections: 1, vaultWrite: 1, companionLeadMode: 1,
  capabilities: 1, archivedAt: 1, pendingMerge: 1, scheduledSpawn: 1, harness: 1,
  projectName: 1, agentName: 1,
};
const SESSION_LIST_KEYS = Object.keys(SESSION_LIST_FIELDS) as (keyof SessionListItem)[];

/** The wire-only shape `toFullSessionRow` actually returns: identical to `SessionListItem` except
 *  `harness` is widened to include `null`, so an UNSET session can be told apart from one explicitly
 *  holding the shipped default. This type exists ONLY for this projection's return value (never assigned
 *  back into a real `SessionListItem` — see entityRowFields.ts's `ProfileWireView`/orchestration.ts's
 *  `SessionWireView` for the identical shape on the Profile/worker_status sides). */
type SessionFullWireView = Omit<SessionListItem, "harness"> & { harness: "claude" | "codex" | null };

/**
 * Project ONE session row to the full (non-summary) shape `full:true` returns. See SESSION_LIST_FIELDS.
 */
// @decision 589afd55 — harness widened to null (unset) vs "claude"/"codex" (set) on this wire-only
// view only, for list_all_sessions/list_sessions; db.ts's shared Session mapper and the fleet-hub
// WS push are deliberately left unfixed.
const toFullSessionRow = (s: SessionListItem): SessionFullWireView => {
  const picked = pickFields(s, SESSION_LIST_KEYS);
  return { ...picked, harness: picked.harness ?? null };
};

/**
 * Apply the shared MCP-layer list shape to an already-fetched, already-filtered session list:
 * optional offset/limit pagination, then summary projection unless full:true. Pure — no db access.
 */
export function projectSessionList(
  rows: SessionListItem[],
  opts: { full?: boolean; limit?: number; offset?: number } = {},
): SessionFullWireView[] | SessionSummary[] {
  let page = rows;
  if (opts.offset !== undefined) page = page.slice(opts.offset);
  if (opts.limit !== undefined) page = page.slice(0, opts.limit);
  return opts.full ? page.map(toFullSessionRow) : page.map(toSessionSummary);
}
