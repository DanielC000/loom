import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueries } from "@tanstack/react-query";
import type { SessionListItem, OrchestrationEvent, BrowserNotificationKind } from "@loom/shared";
import { api } from "./api";
import { activeBootStuckAlerts, activeCodexIsolationGapAlerts, activeCrashLoopAbandonments, activeKickoffDroppedAlerts, activeRecycleLineageConsolidatedAlerts, activeVaultAncestorRefusals, activeVaultLockAlerts, buildLatestMergeMap, deriveContextExhaustedAlerts, hasSupervisedWorkers, idleDoneEpisodeStarts, isActiveWaitingSnooze, isBailed, isHumanDraftHeld, isRateLimited, isStuckBusy, rateLimitBailedDismissKey, rateLimitDismissKey, requestAttentionBranch, requestDismissKey, sessionEpisodeDismissKey, showsAsRateLimited } from "./fleet";
import { decisionAttentionText, decisionRoutingLabel, requestAttentionLabel } from "./questions";
import type { Tone } from "../theme";

// isRateLimited / isStuckBusy (+ its exclusion helpers) moved to lib/fleet.ts (a JSX-free, runtime-
// relative-import-free module the hermetic fleet test can load); re-exported here so their existing
// importers keep resolving them from lib/attention.
export { isRateLimited, isStuckBusy };

// Centralized "things needing a human" derivation, shared by Mission Control's attention queue and
// the shell bell. Built from the already-polled sessions + per-manager events (react-query dedups
// the network calls by key), so it needs no extra backend.

// Crash-recovery give-up: the CrashRecoveryWatcher hit its auto-resume cap (crashRecoveryMaxAttempts) for a
// session that kept re-dying, so it STOPPED resuming and stamped this crash-loop banner on lastError. A
// role-agnostic, session-row signal (NOT an event) so it surfaces even for a dead MANAGER, which has no
// live parent whose event stream the attention queue reads (parity with how RATE-LIMITED surfaces).
const CRASH_LOOP_PREFIX = "[loom:crash-loop]";
export function isCrashLooped(s: SessionListItem): boolean {
  return s.processState === "exited" && !!s.lastError && s.lastError.startsWith(CRASH_LOOP_PREFIX);
}

// Orphaned-fleet strand (card 6cd3ce9e): a manager/platform exited while it still owned ≥1 LIVE worker/
// child session — SessionService.archiveOnExit skipped the archive (the row stays exited-but-visible) and
// stamped this banner on lastError instead. Exact parallel of isCrashLooped above, for the exact same
// reason: a dead manager has no live parent whose event stream the attention queue reads (the manager_
// exited_with_live_workers event it ALSO files is real audit trail, but useAttention only fetches
// orchestration events for LIVE managers — see the `managers` filter below), so the role-agnostic,
// session-row lastError signal is what makes this reach the queue/bell at all.
const ORPHANED_FLEET_PREFIX = "[loom:orphaned-fleet]";
export function isOrphanedFleet(s: SessionListItem): boolean {
  return s.processState === "exited" && !!s.lastError && s.lastError.startsWith(ORPHANED_FLEET_PREFIX);
}

// EVERY attention item carries a `dismissKey` — see the dismiss store below. Owner ruling 2026-10-12
// (card 611e76ba), overruling the previous "the actionable kinds deliberately have none": anything shown
// in the attention queue must be hideable with one ×, because an item that keeps re-appearing (and
// re-firing its browser notification) with no way to silence it is the friction the owner actually hit.
//
// @decision 611e76ba — a dismissKey is ALWAYS `identity + the state that made the item fire`, and NEVER a
// value that moves on its own. Key it on something that changes every poll (an elapsed age, a re-derived
// "now", a rolling counter) and × stops meaning anything: the row returns seconds later under a new key.
// Two families, and which one a kind belongs to is a fact about its SOURCE, not a style choice:
//   • the source event is filed ONCE PER EPISODE by a daemon watcher ⇒ the event id already IS that pair,
//     so key on the event id (idle_escalated flips the nudge policy to 'suppressed'; board_quiet_cause /
//     context_escalated / give_up_recovery_escalated escalate once; vault_index_lock_stale dedupes on the
//     lock's own mtime; merge_request / claude_boot_dialog_stuck are filed per request/episode).
//   • the source can REPEAT within one episode ⇒ key on identity + a derived state token instead. Today:
//     QUEUE DRAINED (agent-filed `idle_report`, re-filed on every nudge cycle → `idleDoneEpisodeStarts`,
//     lib/fleet.ts) and the session-row kinds, which pair the session id with the field that is frozen for
//     the episode and advances only when the session genuinely acts again (`lastActivity`,
//     `rateLimitedUntil`).
//
// Dismissing hides the ROW and its browser notification, and nothing else — it never answers, cancels or
// alters the underlying Request/session/board. That holds structurally, not by convention: the filter is
// applied once, below, to the array every surface reads (see `visible`).
const DISMISS_STORAGE_KEY = "loom.attention.dismissed";
/** The role a lost-first-prompt row names (`manager_kickoff_dropped` with `detail.firstPrompt`). */
const FIRST_PROMPT_ROLE_LABELS: Record<string, string> = {
  manager: "manager", platform: "Platform Lead", auditor: "Platform Auditor", "workspace-auditor": "Workspace Auditor",
  setup: "Setup operator", assistant: "Companion", worker: "worker", plain: "session",
};

function loadDismissed(): Set<string> {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(DISMISS_STORAGE_KEY) : null;
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? new Set(arr.filter((x): x is string => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

// Module-level store so every useAttention instance (bell, Mission Control, Overview, command palette,
// the toast/notification signal) reflects a dismiss the instant it happens — a per-hook useState would
// leave the other surfaces stale until their next poll. useSyncExternalStore subscribes them all.
let dismissedSet = loadDismissed();
let dismissedSnapshot: readonly string[] = [...dismissedSet];
const dismissListeners = new Set<() => void>();

function persistDismissed() {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(DISMISS_STORAGE_KEY, JSON.stringify([...dismissedSet]));
  } catch {
    /* localStorage unavailable (private mode / quota) — dismiss still holds for this session */
  }
  dismissedSnapshot = [...dismissedSet]; // new identity so useSyncExternalStore re-renders subscribers
  for (const l of dismissListeners) l();
}

export function dismissAttention(dismissKey: string): void {
  if (dismissedSet.has(dismissKey)) return;
  dismissedSet = new Set(dismissedSet).add(dismissKey);
  persistDismissed();
}

// Dismiss-key prefixes belonging to a dismissable row that is NOT built by `useAttention`, so the prune
// below must never judge them stale: it has no way to derive them and would wipe them on its first pass.
// Today: `mg:` — MERGE GATE (components/mergeGate.tsx), which renders an AttentionRow straight onto the
// Overview from its own project-scoped merge-gate query (card 611e76ba). A new dismissable row built
// OUTSIDE this hook must reserve its prefix here, or its × will appear to work and silently un-stick.
const FOREIGN_DISMISS_PREFIXES = ["mg:"] as const;

// Drop stored dismiss keys that are no longer derivable from a currently-rendered item (the session
// recovered, exited, or acted again → a new key; the episode ended), so localStorage can't grow
// unbounded. Callers pass the set of currently-derivable keys; pruning is gated on real data upstream so
// a transient empty poll can't wipe a still-valid dismiss.
function pruneDismissed(derivable: Set<string>): void {
  const next = new Set<string>();
  for (const k of dismissedSet) {
    if (derivable.has(k) || FOREIGN_DISMISS_PREFIXES.some((pre) => k.startsWith(pre))) next.add(k);
  }
  if (next.size === dismissedSet.size) return; // nothing pruned → no churn
  dismissedSet = next;
  persistDismissed();
}

function useDismissedSet(): Set<string> {
  const snap = useSyncExternalStore(
    (cb) => { dismissListeners.add(cb); return () => dismissListeners.delete(cb); },
    () => dismissedSnapshot,
    () => dismissedSnapshot,
  );
  return useMemo(() => new Set(snap), [snap]);
}

// Card 51a80b4d — the display copy for the browser-notification toggles, a TOTAL record over the shared
// `BrowserNotificationKind` domain. Total on purpose: adding an id to `BROWSER_NOTIFICATION_KINDS`
// (packages/shared/src/config.ts) without adding its label here is a COMPILE error, and a builder below
// cannot set a `notify` outside that domain either — so the Settings list can't drift from what actually
// fires in EITHER direction. `kind` (the free-form display string in the toast title) stays separate:
// several kinds share one notification category, and the Request kinds vary their label by type/state.
export const BROWSER_NOTIFICATION_LABELS: Record<BrowserNotificationKind, { label: string; hint: string }> = {
  "request": { label: "Pending requests", hint: "A manager is waiting on you — a decision, an answer, an authorization, or a secret. Covers stale and orphaned requests too." },
  "merge-request": { label: "Merge request", hint: "A worker finished and its branch is waiting for your review." },
  "boot-stuck": { label: "Boot stuck", hint: "A session never reached ready after spawning." },
  "manager-asleep": { label: "Manager asleep", hint: "A manager went idle with work still on its board." },
  "queue-drained": { label: "Queue drained", hint: "A manager ran out of dispatchable work." },
  "context-overflow": { label: "Context overflow", hint: "A manager is close to filling its context window." },
  "vault-lock-stuck": { label: "Vault lock stuck", hint: "A vault commit lock has been held too long." },
  "codex-isolation-gap": { label: "Codex isolation gap", hint: "A codex session's sandbox could not be confirmed." },
  "give-up-recovery": { label: "Give-up recovery", hint: "Loom stopped retrying a message delivery into a session." },
  "quiet-board": { label: "Quiet board", hint: "A manager's board has gone quiet with nothing in flight." },
  "rate-limited": { label: "Rate limited", hint: "A session hit the model provider's rate limit." },
  "stuck-busy": { label: "Stuck busy", hint: "A session has been mid-turn far longer than expected." },
  "crash-looped": { label: "Crash looped", hint: "A session kept dying and auto-resume gave up on it." },
  "orphaned-fleet": { label: "Orphaned fleet", hint: "A worker outlived the manager that dispatched it." },
  "recycle-lineage-consolidated": { label: "Recycle lineage consolidated", hint: "A halted recycle's successor died too; its fleet was consolidated back onto the predecessor with no automatic owner." },
  "manager-kickoff-dropped": { label: "Manager kickoff dropped", hint: "A manager's own turn-1 kickoff was never confirmed delivered and Loom gave up retrying it." },
  "human-draft-held": { label: "Unsent text holding messages", hint: "Messages to a session have waited several minutes behind unsent text in its terminal." },
};

/**
 * Card 51a80b4d — the human's muted browser-notification categories, read LIVE off the RESOLVED platform
 * group (never the raw override, and never an ad-hoc default here: `resolveConfig` on the daemon side is
 * the one resolution mechanism, and this reads its output). Shares the `["platformConfig"]` query key
 * with the Settings page, so react-query dedups the fetch and Settings' own save-invalidation refreshes
 * this immediately — no second poll and no restart. While the config is still loading, or if the read
 * fails, the set is EMPTY: the fail-open direction is "still notify", because losing an alert the human
 * asked to keep is worse than one extra ping they asked to mute.
 */
export function useMutedBrowserNotifications(): Set<BrowserNotificationKind> {
  const cfg = useQuery({ queryKey: ["platformConfig"], queryFn: ({ signal }) => api.getPlatformConfig(signal) });
  const muted = cfg.data?.resolved.mutedBrowserNotifications;
  return useMemo(() => new Set(muted ?? []), [muted]);
}

// The DISPLAY form of an attention item's `kind`: sentence case ("QUIET BOARD" → "Quiet board"), with
// the few all-caps acronyms a kind can carry kept whole. `kind` itself stays the upper-case IDENTIFIER:
// it is compared in code (`=== "MERGE REQUEST"`), ranked in Mission Control, written to the rows'
// `data-kind` attribute and to browser-notification titles, so it must never be re-cased at the source.
// Every on-screen label renders this instead, so the casing rule lives in exactly one place.
const KIND_ACRONYMS = new Set(["FYI", "MCP", "CI", "PR", "SSH"]);
export function attentionKindLabel(kind: string): string {
  return kind
    .split(" ")
    .map((word, i) => {
      if (KIND_ACRONYMS.has(word)) return word;
      const lower = word.toLowerCase();
      return i === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(" ");
}

export interface AttentionItem {
  key: string;
  tone: Tone;
  // The upper-case identifier; render it through attentionKindLabel, never raw.
  kind: string;
  // Card 51a80b4d — which browser-notification toggle governs this item's desktop `Notification`.
  // REQUIRED, and typed to the shared domain, so a new item builder cannot ship a kind that silently
  // escapes the Settings toggles (the structural half of this feature; see BROWSER_NOTIFICATION_LABELS
  // above). Several display `kind`s map to one `notify` — every Request presentation is `"request"`, and
  // both CRASH-LOOPED builders are `"crash-looped"`. Governs the browser Notification ONLY: the on-screen
  // toast stack and the pending-Request count pill ignore it entirely.
  notify: BrowserNotificationKind;
  text: string;
  // REQUIRED in practice on every kind this hook builds (card 611e76ba — the owner's ruling that every
  // attention row gets an ×). Still typed optional because `AttentionRowItem` is also borrowed by a
  // render-only row that supplies its own; a builder here that omits it ships a row with no × at all.
  // See the dismiss store above for the keying rule — it is a correctness constraint, not a convention.
  dismissKey?: string | null;
  // The hover title for the × affordance: the kind-specific half, naming THIS kind's re-appearance
  // condition ("until the session acts again" is true of STUCK-BUSY only). AttentionRow appends the
  // invariant half (dismissing changes nothing underneath) itself, so no builder restates it.
  dismissHint?: string | null;
  // Card ed0858dc — the full detail behind a row whose one-line `text` can only carry a summary (the
  // isolation-gap `reason` strings are paragraph-length). Rendered as the row's `title`, i.e. on hover;
  // never a substitute for `text`, which must stand alone for a reader who never hovers.
  hoverText?: string | null;
  // STRICTLY a merge-review worker — set ONLY on MERGE REQUEST, whose branch diff opens in the review
  // panel (/review/:workerSessionId). Do NOT overload it as a generic session pointer (it once routed
  // every non-merge alert to a "No diff" merge page — card a16dfafb); use `sessionId` for those.
  workerSessionId?: string | null;
  // The session this NON-merge alert is ABOUT — STUCK-BUSY / CRASH-LOOPED (the session itself) or
  // MANAGER ASLEEP / QUEUE DRAINED / CONTEXT OVERFLOW (the manager session). Its "Open"
  // affordance deep-links to that session's view (/session/:sessionId), NOT the merge panel.
  sessionId?: string | null;
  modalHoldSessionId?: string | null; // when set, the row offers "Resume deliveries" (POST .../modal-hold/release, human-only)
  rateLimitSessionId?: string | null; // when set, the row offers a "clear / retry now" action (POST .../rate-limit/clear)
  // Set on a pending/orphaned request item (a manager→human Request of ANY type — decision, input,
  // permission, credential) AND on an unread notice (card 68f27faf) — both are Request rows. Its
  // "Answer →" affordance opens the answer page (/question/:id) for the former; the row also renders a
  // PENDING state chip off this presence. This is the structural "is a request" check — prefer it over
  // comparing `kind` to a literal label, since the label itself is now type-varying. NOTE: a notice is
  // deliberately EXCLUDED from the collapsed "N requests need you" pill despite carrying this field — see
  // `isNotice` below; don't derive the pill count from this field alone.
  questionId?: string | null;
  // Card 68f27faf round 2 (CR a7a2464e, item 3): true ONLY on the unread-notice item below. A notice
  // needs no answer from the owner, so it must NOT inflate ToastContainer's "N requests need you" pill
  // (which is otherwise `items.filter(it => it.questionId).length`) — but it still carries `questionId`
  // (for the desktop Notification/open-target machinery) and still fires that Notification normally.
  isNotice?: boolean;
  // Card 889ae619 (iii-a) — set ONLY on the DECISION STALE branch (a pending Request whose `escalatedAt`
  // is set and isn't currently snoozed): the Snooze affordance's presence check. Deliberately a SEPARATE
  // field from `questionId` (which is also set on the cyan/amber branches, where there's nothing stale to
  // suppress) rather than re-deriving "is this the stale row" from `tone`/`kind` at render time.
  staleQuestionId?: string | null;
  // Card 5ced500b — the project this item belongs to, set HERE (at the source) whenever the row the item
  // was built from already carried one: a Request's own `projectId`, a vault-lock event's
  // `detail.projectId`, or the session row a session-derived kind was iterated from. AUTHORITATIVE for the
  // project-scoped readers — `resolveAttentionProjectId` (lib/fleet.ts) returns it without consulting any
  // session lookup, so a project-scoped surface shows the item even when its session has been ARCHIVED and
  // is therefore absent from the live feed. Left unset for a kind whose source genuinely doesn't know
  // (today: CODEX ISOLATION GAP, which falls back to `agentId` below).
  projectId?: string | null;
  // Card 5ced500b — the AGENT this item is about, the fallback project key for a kind whose source row
  // carries no project id. Agents are project-scoped in Loom, so a project-scoped reader holding an
  // agent↦project map can resolve the item from this alone, which is what keeps a CODEX ISOLATION GAP
  // visible after its short-lived run session has archived out of every bounded session page. Purely a
  // resolution hint — nothing renders off it.
  agentId?: string | null;
}

// Card 68f27faf round 3 (CR 7cbb6994, item 1): whether this item is an ANSWERABLE request — a real
// pending/orphaned decision/input/permission/credential ask that genuinely needs the owner to act, as
// opposed to a self-terminal notice (which also carries `questionId`, for routing + the desktop
// Notification, but needs no answer at all). This is the ONE place "does this need an answer" is derived
// — every caller that means THAT (a PENDING-style chip, an "Answer →" verb/button, a count of asks
// waiting on the owner) must route through this rather than re-deriving `questionId != null && !isNotice`
// itself, so none of them can independently drift from `isNotice`'s own definition. A caller that means
// the broader "is this a Request row at all" (e.g. deciding whether to open the Request modal, or to
// suppress a standalone toast in favor of the collapsed pill/notice-only signal) still uses the plain
// `questionId != null` check below — a notice IS such a row, it's just never an ANSWERABLE one.
export function isAnswerableRequest(item: Pick<AttentionItem, "questionId" | "isNotice">): boolean {
  return item.questionId != null && !item.isNotice;
}

// The deep-link an attention item's "Open" affordance targets, or null if it has none. A MERGE REQUEST
// opens the merge-review panel (its worker branch diff); every other openable kind opens the SESSION the
// alert is about (its live terminal, or an exited-session panel). Single-sourced so the Mission Control /
// Overview rows, the toast, and the command palette can't drift on where "Open" goes (card a16dfafb).
export function attentionOpenTarget(item: AttentionItem): string | null {
  if (item.kind === "MERGE REQUEST") return item.workerSessionId ? `/review/${item.workerSessionId}` : null;
  // A pending/orphaned request item is the only kind that carries a questionId (any type — decision,
  // input, permission, credential — so this is structural, not a hardcoded "DECISION" kind string).
  if (item.questionId) return `/question/${item.questionId}`;
  return item.sessionId ? `/session/${item.sessionId}` : null;
}

// Card 8eb004fb: "5 min", "1 h 5 min". Whole minutes only: the threshold is minutes and the clock ticks every 30 s.
export function formatHeldFor(ms: number): string {
  const min = Math.max(1, Math.floor(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

export function useAttention(): { items: AttentionItem[]; count: number; resolved: boolean } {
  // Card 8eb004fb: a threshold-based item (a hold that has lasted long enough) must appear with no other data
  // changing, so the derivation re-runs on a slow clock.
  const [, setTick] = useState(0);
  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), 30_000); return () => clearInterval(t); }, []);
  const sessions = useQuery({ queryKey: ["allSessions"], queryFn: ({ signal }) => api.allSessions(signal) });
  const all = sessions.data ?? [];
  // Manager→human DECISION INBOX (card 8701bdbb): the GLOBAL "waiting on me" queue. A PENDING question is
  // ONE attention item (tone cyan — the signed "actionable question" color); it clears the instant the
  // human answers it (state → 'answered', dropped server-side from the pending set). Same shared query
  // key as the inbox page/bell, so react-query dedups the poll.
  const questions = useQuery({ queryKey: ["openQuestions"], queryFn: ({ signal }) => api.openQuestions(false, signal) });
  // LIVE managers only: an EXITED manager has no actionable merge/idle state (it's gone), so its
  // events (e.g. an orphaned merge_request whose merge_done was never recorded) must not surface as
  // permanent attention items. Only a live manager's pending reviews / idle states are actionable.
  const managers = all.filter((s) => s.role === "manager" && s.processState === "live");

  // Card b1da256d (ported from e2a3c613's round 2-3 draft, cut at round 4): a boot-dialog-stuck session
  // with NO live parent to notify files its own `claude_boot_dialog_stuck` event under
  // `s?.parentSessionId ?? sessionId` — WHICHEVER manager was live at the moment it got stuck, a value
  // that is never rewritten later.
  // @decision 43084723 — never re-add a per-manager fan-out for these two kinds; it made a worker's
  // unresolved event unreachable the moment its FILING manager stopped being live (e.g. recycled).
  const bootStuckEventsQuery = useQuery({
    queryKey: ["orchEventsByKind", "claude_boot_dialog_stuck", "claude_boot_dialog_resolved"],
    queryFn: ({ signal }) => api.orchestrationEventsByKinds(["claude_boot_dialog_stuck", "claude_boot_dialog_resolved"], signal),
    // No refetchInterval on any orchestration-event list (card 670b2081): FleetSocketProvider patches them
    // from the `/ws/fleet` event push, re-reads on every (re)connect, and polls only while the socket is down.
  });
  const bootStuckEvents = bootStuckEventsQuery.data ?? [];

  // Card 227d9f0b: a stale vault .git/index.lock alert is filed `managerSessionId:""` (daemon-global — no
  // session owns a vault watcher), so it can never be attributed to any live manager's own event stream
  // (the `eventQueries` fan-out below) — same reason `claude_boot_dialog_stuck` above gets its own
  // dedicated kind-filtered query rather than feeding `allEvents`.
  // Round 2: also fetches the paired `vault_index_lock_cleared` kind so `activeVaultLockAlerts` (lib/fleet.ts,
  // mirroring `activeBootStuckAlerts`) can drop an item once a later clear supersedes it, instead of
  // persisting until a NEWER stale episode for the same repo replaces it (decision 227d9f0b's round-2
  // section — this superseded round 1's "no cleared counterpart" call).
  const vaultLockEventsQuery = useQuery({
    queryKey: ["orchEventsByKind", "vault_index_lock_stale", "vault_index_lock_cleared"],
    queryFn: ({ signal }) => api.orchestrationEventsByKinds(["vault_index_lock_stale", "vault_index_lock_cleared"], signal),
  });
  const activeVaultLocks = activeVaultLockAlerts(vaultLockEventsQuery.data ?? []);

  // Card f098fbd9: the auto-committer's refusal of a vault under an unlisted ancestor git repo — filed
  // `managerSessionId:""` like the lock alert, so it has its own kind-filtered query (card 43084723's rule).
  const vaultAncestorEventsQuery = useQuery({
    queryKey: ["orchEventsByKind", "vault_autocommit_refused_code_repo"],
    queryFn: ({ signal }) => api.orchestrationEventsByKinds(["vault_autocommit_refused_code_repo"], signal),
  });
  const vaultAncestor = activeVaultAncestorRefusals(vaultAncestorEventsQuery.data ?? []);

  // Card ed0858dc — a codex session's DROPPED claude-side isolation/permission protections. The daemon
  // files this row on every codex spawn but nudges a recipient only when the session HAS a parent, so a
  // PARENTLESS one (every agent run) reached nobody at all. Its own kind-filtered query for the same
  // reason as the two above: the row is filed under `parentSessionId ?? sessionId`, so a per-manager
  // fan-out can never reach it (card 43084723's rule). Polled at the vault-lock cadence, not the 4s
  // manager cadence — this is a standing configuration fact, not a live incident.
  const codexGapEventsQuery = useQuery({
    queryKey: ["orchEventsByKind", "codex_isolation_gap_disclosed"],
    queryFn: ({ signal }) => api.orchestrationEventsByKinds(["codex_isolation_gap_disclosed"], signal),
  });
  const activeCodexGaps = activeCodexIsolationGapAlerts(codexGapEventsQuery.data ?? []);

  // Card 65294dcc — a both-dead halted-recycle lineage's consolidation banner (docs/decisions/a4c5f234).
  // Filed under the predecessor's OWN session id, which by construction is not a live manager — same
  // kind-filtered-query reason as the two queries above (card 43084723's rule).
  const recycleConsolidatedEventsQuery = useQuery({
    queryKey: ["orchEventsByKind", "recycle_split_lineage_consolidated"],
    queryFn: ({ signal }) => api.orchestrationEventsByKinds(["recycle_split_lineage_consolidated"], signal),
  });
  const activeRecycleConsolidated = activeRecycleLineageConsolidatedAlerts(
    recycleConsolidatedEventsQuery.data ?? [],
    (predecessorId) => {
      const p = all.find((x) => x.id === predecessorId);
      return !!p && isOrphanedFleet(p);
    },
  );
  const recycleConsolidatedPredecessorIds = new Set(activeRecycleConsolidated.map((c) => c.predecessorId));

  // Card 7be85378 — CRASH-LOOPED for a session the `all.filter(isCrashLooped)` loop below can never see:
  // `archiveOnExit` always archives the subject before the watcher's own give-up tick stamps the banner,
  // so a worker (or a manager/platform with zero live workers) never has its item built by that loop at
  // all. `session_recovery_abandoned`/`session_recovered` are TWO SEPARATE queries, never one combined
  // call — see `activeCrashLoopAbandonments`'s own doc for why a shared cap can evict the rarer kind.
  const crashLoopAbandonedEventsQuery = useQuery({
    queryKey: ["orchEventsByKind", "session_recovery_abandoned"],
    queryFn: ({ signal }) => api.orchestrationEventsByKinds(["session_recovery_abandoned"], signal),
  });
  const crashLoopRecoveredEventsQuery = useQuery({
    queryKey: ["orchEventsByKind", "session_recovered"],
    queryFn: ({ signal }) => api.orchestrationEventsByKinds(["session_recovered"], signal),
  });

  const eventQueries = useQueries({
    queries: managers.map((m) => ({
      queryKey: ["orchEvents", m.id],
      queryFn: ({ signal }) => api.orchestrationEvents(m.id, signal),
    })),
  });
  // Round 2 (Code Review e5290bc2 MAJOR), reaffirmed by card 43084723: do NOT fold bootStuckEvents into
  // allEvents — it is already kind-filtered server-side to the two boot-dialog kinds alone, and merging it
  // in would re-create the original bug this guarded against: a parentless session's idle_report/
  // context_escalated/board_quiet_cause/merge_request events wrongly feeding latestIdle/latestContext/
  // latestQuiet/latestMerge below. `allEvents` stays scoped to `managers` alone; `bootStuckEvents` feeds
  // ONLY `activeBootStuckAlerts` below.
  const allEvents = eventQueries.flatMap((q) => (q.data as OrchestrationEvent[] | undefined) ?? []);

  const sortedEvents = [...allEvents].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));

  // A merge_request is "pending" until a later merge_done/merge_rejected for the same task/worker.
  // Key task-first so a worker recycled between review and confirm still pairs its terminal event.
  // Extracted to lib/fleet.ts's buildLatestMergeMap (card e5458ccd round 2) — unit-tested there.
  const latestMerge = buildLatestMergeMap(sortedEvents);

  // Card b1da256d round 2 (item 3b): the pairing/sort/liveness-drop logic itself now lives in the pure,
  // unit-tested `activeBootStuckAlerts` (lib/fleet.ts) — see that function's own doc for the
  // parentNudged filter, the workerSessionId keying rationale, and the latest-wins/non-live-drop rules.
  const activeBootStuck = activeBootStuckAlerts(bootStuckEvents, (sessionId) =>
    all.find((s) => s.id === sessionId)?.processState === "live");

  // Asleep-at-the-Wheel watchdog (Task 4): surface the manager's LATEST idle disposition. An
  // `idle_escalated` (slept through every nudge) or an `idle_report` with state done is
  // a human-facing alert; a later `working`/`waiting` report — or any newer idle event — clears it (we
  // only keep the single latest idle event per manager, mirroring latestMerge). detail is typed
  // Record<string,unknown>, so read .state/.detail through a cast as elsewhere in this codebase.
  const latestIdle = new Map<string, OrchestrationEvent>();
  for (const e of sortedEvents) {
    if (e.kind === "idle_report" || e.kind === "idle_escalated") {
      latestIdle.set(e.managerSessionId, e);
    }
  }
  // Card 611e76ba - QUEUE DRAINED's dismiss key. `idle_report` is AGENT-filed, so a manager that stays
  // drained re-files state:"done" on every nudge cycle and the event id churns; this collapses the
  // current consecutive done-run to the id that started it. See idleDoneEpisodeStarts' own doc for why
  // this one kind cannot key on its event id when every other escalation kind can.
  const idleDoneEpisodes = idleDoneEpisodeStarts(sortedEvents);

  // Context-recycle escalation (ContextWatcher twin of idle_escalated): a context-heavy manager that
  // ignored every recycle nudge → a human-facing alert. There's no "context_report" answer to clear it
  // (a context nudge is answered by recycling, which makes the manager not-live → its events stop being
  // fetched here), so the latest context_escalated per LIVE manager simply surfaces. Keyed per manager
  // (at most one per session — escalate-once), mirroring latestIdle/latestMerge.
  const latestContext = new Map<string, OrchestrationEvent>();
  for (const e of sortedEvents) {
    if (e.kind === "context_escalated") latestContext.set(e.managerSessionId, e);
  }

  // Card 66ff7321 round 2 (CR finding): context EXHAUSTION (the engine's own terminal "Prompt is too
  // long" rejection, ContextWatcher.checkContextExhaustion) was omitted here entirely — a manager/
  // platform exhaustion with no companion grant surfaced to no one.
  //
  // Round 3 (CR finding #2): it's filed under `managerSessionId: m.id` for BOTH a project manager
  // (`db.listLiveManagers()`) AND the platform Lead (`db.listLivePlatformSessions()`, role:"platform")
  // — but `eventQueries` above fans out over `managers` (role==="manager" live sessions ONLY, card
  // 43084723's own established shape), so a Lead's own exhaustion event was never fetched at all, not
  // merely filtered out afterward. Own cross-session, kind-filtered query instead (same `43084723`
  // reasoning as `kickoffDroppedEventsQuery` below) so a Lead's event reaches this surface too.
  const contextExhaustedEventsQuery = useQuery({
    queryKey: ["orchEventsByKind", "manager_context_exhausted"],
    queryFn: ({ signal }) => api.orchestrationEventsByKinds(["manager_context_exhausted"], signal),
  });
  // Unlike context_escalated/idle_escalated above (one-shot episodes with no "cleared" event),
  // exhaustion is a SESSION STATE (`Session.contextExhaustedAt`, cleared in place by a human /compact or
  // a fresh resume turn's busy(true) rising edge — see `pty/host.ts`'s `setBusy`). So instead of a bare
  // "latest event per session" map, `deriveContextExhaustedAlerts` (lib/fleet.ts, extracted the same way
  // activeBootStuckAlerts/activeKickoffDroppedAlerts were, for the same unit-testable-without-React
  // reason) re-checks that LIVE row on every render — so a session that recovered in place, or is no
  // longer live, drops its item without needing a dismiss. `all` already carries `contextExhaustedAt`
  // on every row (`/api/sessions` spreads the full session row, db.ts's own row mapping) — a fresh read
  // each render, never a stale snapshot. Passing `all` (role-INCLUSIVE, never the role:"manager"-only
  // `managers` above) is what restores the liveness drop the old managers-scoped fetch gave for free.
  //
  // @decision 5f825506 (item 3) — the role-agnostic liveness lookup lives INSIDE
  // `deriveContextExhaustedAlerts` itself now, not duplicated here.
  const activeContextExhausted = deriveContextExhaustedAlerts(contextExhaustedEventsQuery.data ?? [], all);

  // Give-up-recovery alarm (card c00231e2, PtyHost's own per-session episode counter): a manager/
  // platform-lead's submit GIVE-UP RECOVERY fired repeatedly inside a rolling window. Same shape as
  // context_escalated immediately above — no "cleared" event exists, so the latest one per LIVE manager
  // simply surfaces until that session exits or a later episode's event replaces it.
  const latestGiveUpRecovery = new Map<string, OrchestrationEvent>();
  for (const e of sortedEvents) {
    if (e.kind === "give_up_recovery_escalated") latestGiveUpRecovery.set(e.managerSessionId, e);
  }

  // Manager/Platform-Lead kickoff dropped (card ab3c965d, widened by card 5c2f8108 to also cover
  // role:"platform"): a turn-1 kickoff exhausted its give-up budget with no re-mint and no parent to
  // notify. Own cross-session, kind-filtered query — same `43084723` reasoning as bootStuckEventsQuery
  // above: a Platform Lead is never a member of the `managers` (role==="manager") fan-out this function's
  // `eventQueries` drives, so a per-manager fan-out can never reach its own dropped-kickoff event at all.
  // Paired against the resolve half (`manager_kickoff_dropped_resolved`, card 5c2f8108 — fired ONLY from
  // handleGiveUpConfirmed's own content-match confirmation of the drop's own rootMsgId, never a bare
  // completed-turn signal; see SessionService.handleKickoffDroppedResolved's doc) via the
  // same latest-wins-per-session shape `activeBootStuckAlerts` uses, extracted to `activeKickoffDroppedAlerts`
  // (lib/fleet.ts) for the same reason that one is: unit-testable without React/react-query.
  const kickoffDroppedEventsQuery = useQuery({
    queryKey: ["orchEventsByKind", "manager_kickoff_dropped", "manager_kickoff_dropped_resolved"],
    queryFn: ({ signal }) => api.orchestrationEventsByKinds(["manager_kickoff_dropped", "manager_kickoff_dropped_resolved"], signal),
  });
  const activeKickoffDropped = activeKickoffDroppedAlerts(kickoffDroppedEventsQuery.data ?? [],
    (sessionId) => all.find((s) => s.id === sessionId)?.processState === "live");

  // Quiet-board cause (card 275ac184, IdleWatcher's `nothingElseActionable` skip): a manager/Lead
  // suppressed because every non-terminal card is non-actionable (held/deferred/excluded-lane/
  // platform-parked/pending-request) reads identically whether it's genuinely converged or starved on
  // the owner — this surfaces WHY, and whether answering the pending Request(s) involved would actually
  // release anything. No "cleared" event exists (mirrors context_escalated's own shape) — the latest one
  // per LIVE manager simply surfaces until that session exits or a newer episode's event replaces it.
  const latestQuiet = new Map<string, OrchestrationEvent>();
  for (const e of sortedEvents) {
    if (e.kind === "board_quiet_cause") latestQuiet.set(e.managerSessionId, e);
  }

  const items: AttentionItem[] = [];
  // A blocked human is the wave's tightest bottleneck, so a pending DECISION reads first. Only PENDING
  // questions surface here (an answered one is waiting on the MANAGER's pickup, not the human).
  // A question whose asker is `sessionOrphaned` (row hard-deleted, or resume already proved it dead) can
  // never be consumed no matter how long it sits 'pending' — answering it would be a silent no-op. Surface
  // it as a DISTINCT kind (amber, not the actionable cyan) rather than either hiding it (the human would
  // never learn the manager needs attention) or leaving it indistinguishable from a live, answerable
  // decision (misleading — see the residual-gap investigation, card 8701bdbb follow-up).
  const now = Date.now();
  for (const q of (questions.data ?? []).filter((x) => x.state === "pending")) {
    const label = requestAttentionLabel(q.type); // type-aware — a credential/permission/input ask is not a "decision"
    // Card 99d41588: `escalatedAt` is stamped ONCE, server-side (IdleWatcher.tickStaleRequests), the
    // instant this still-pending Request first crosses `orchestration.staleRequestMinutes` — read directly
    // off the question row rather than cross-referencing a `request_escalated` orchestration event, since
    // this bell already reads `openQuestions` globally (kept live by the /ws/fleet `questions` signal; unlike the idle/context escalation rows below,
    // which can only surface for a currently-LIVE manager's own fetched event stream — a Request's asking
    // session may since have exited without ever answering it, and this must still show the escalation).
    // A row that's ALSO sessionOrphaned takes the orphaned branch instead — "asking session is gone" is
    // the more actionable fact for a human to know than "and it was also stale before that".
    // Card 889ae619 (iii-a): a durable, human-set `acknowledgedUntil` SUPPRESSES the STALE presentation
    // while it's still in the future — a snooze, never a retirement (state/escalatedAt are untouched, so
    // the row RE-REDDENS the instant acknowledgedUntil passes, with no separate "cleared" event to miss).
    // Card 611e76ba — `requestAttentionBranch` (lib/fleet.ts) is now the ONE derivation behind both the
    // rendered branch and the dismiss key, so the two can never disagree. It folds in the same unexpired-
    // snooze suppression this line used to do inline.
    const stale = requestAttentionBranch(q, now) === "stale";
    // Card 5ced500b — `projectId` comes straight off the Request row, so a pending owner Request stays on
    // its project's Overview even once the asking manager has exited and ARCHIVED (previously it resolved
    // only through the live session feed and vanished from the owner's primary board). It is the ONLY
    // project key the ORPHANED branch can ever have: `sessionOrphaned` means that session row is gone for
    // good, so there is nothing left for a session lookup to find.
    // Card 611e76ba — the dismiss key pairs the Request's own id with WHICH presentation branch fired,
    // so hiding the ordinary cyan row does not also pre-hide the red STALE escalation it may later become
    // (or the amber ORPHANED one). Deliberately NOT keyed on `escalatedAt`/`acknowledgedUntil` values:
    // the branch IS the state, and a snooze that later expires flips pending → stale → a new key → the
    // row returns, which is the point. Hiding never touches the Request: it stays pending and answerable
    // in the inbox either way.
    const qDismissKey = requestDismissKey(q, now);
    // Card 104a31a4 — the visible text leads with the ask; the routing target rides the hover tooltip,
    // after the full untruncated text, so hovering still reveals both.
    const withRoute = (text: string) => ({ text, hoverText: `${text} · ${decisionRoutingLabel(q)}` });
    items.push(q.sessionOrphaned
      ? {
          key: `q-${q.id}`, tone: "attn", notify: "request", kind: label.replace(" NEEDED", " ORPHANED"), questionId: q.id, sessionId: q.sessionId,
          projectId: q.projectId,
          dismissKey: qDismissKey,
          dismissHint: "Hide this alert — this request can never be consumed by its asking session; it stays in the inbox for you to cancel or answer.",
          ...withRoute(`${decisionAttentionText(q)} — asking session is gone; may never be consumed`),
        }
      : stale
      ? {
          key: `q-${q.id}`, tone: "danger", notify: "request", kind: label.replace(" NEEDED", " STALE"), questionId: q.id, sessionId: q.sessionId,
          projectId: q.projectId,
          dismissKey: qDismissKey,
          dismissHint: "Hide this alert — it returns if this request's asking session dies. Snooze instead to have it re-flag itself later; the request stays pending and answerable either way.",
          // Structural marker for the Snooze affordance (AttentionRow) — set ONLY on this exact branch, so
          // "snooze" never shows on a cyan/amber/orphaned row where there's nothing stale to suppress.
          staleQuestionId: q.id,
          ...withRoute(`${decisionAttentionText(q)} — pending since ${new Date(q.createdAt).toLocaleDateString()}, unanswered`),
        }
      : {
          key: `q-${q.id}`, tone: "attn", notify: "request", kind: label, questionId: q.id, sessionId: q.sessionId,
          projectId: q.projectId,
          dismissKey: qDismissKey,
          dismissHint: "Hide this alert — it returns if this request goes stale or its asking session dies. The request stays pending and answerable in the inbox.",
          ...withRoute(decisionAttentionText(q)),
        });
  }
  // Card 68f27faf: a `notice` lands `state:"notice"` immediately (never "pending"), so the loop above —
  // keyed on `state === "pending"` — never sees it; this is the parallel signal the design calls for so a
  // fresh notice still produces a bell/toast event. Visible for exactly as long as it's UNREAD (mirrors
  // `listOpenQuestions`'s own server-side read-driven visibility, card 54007ab7) — opening it in the inbox
  // (`useOpenRequest`'s mark-on-open) clears `readAt`, and the item then drops out of this filter on its
  // own, with no separate dismiss step needed. Tone "muted" (same as `REQUEST_TYPE_TONE.notice` elsewhere)
  // — a notice is deliberately not one of the alarming tones; it needs no answer. `isNotice:true` (round
  // 2, item 3) keeps it OUT of the collapsed "N requests need you" pill — the desktop Notification still
  // fires normally (it needs nothing from `isNotice`), and Phase 2's muted sidebar unread badge already
  // carries the FYI count, so the pill would be double-counting it for no reason.
  for (const q of (questions.data ?? []).filter((x) => x.state === "notice" && x.readAt == null)) {
    items.push({
      key: `qn-${q.id}`, tone: "muted", notify: "request", kind: requestAttentionLabel(q.type), questionId: q.id, sessionId: q.sessionId,
      projectId: q.projectId, isNotice: true,
      // Identity + the (unchanging) state that fired this — a notice's state never moves, so this key is
      // stable for as long as the item is rendered at all (card 611e76ba's dismiss-key discipline).
      dismissKey: `q:${q.id}:notice`,
      dismissHint: "Hide this alert — it stays until you open it in the Inbox (which marks it read and clears it on its own).",
      text: decisionAttentionText(q),
      hoverText: `${decisionAttentionText(q)} · ${decisionRoutingLabel(q)}`,
    });
  }
  // A genuinely-pending review keeps its WORKER session alive on the worktree (the worker is only
  // hard-stopped at merge-confirm time). So a merge_request whose worker is gone (exited/dead/not in
  // `all`) is NOT a live review — its merge resolved or was abandoned (e.g. a merge_done lost to a
  // daemon restart). Retire it. This is what makes the lost-event case correct even under a live
  // manager; the live-managers-only filter above composes with it (belt and suspenders).
  const liveWorker = (id?: string | null): boolean => {
    if (!id) return false;
    const w = all.find((s) => s.id === id);
    return !!w && (w.processState === "live" || w.processState === "starting");
  };
  for (const e of latestMerge.values()) {
    if (e.kind === "merge_request" && liveWorker(e.workerSessionId)) {
      items.push({
        key: `m-${e.id}`, tone: "accent", notify: "merge-request", kind: "MERGE REQUEST", workerSessionId: e.workerSessionId,
        // Card 611e76ba — the merge_request event id: filed once per review request, so a new review round
        // after a rejection (or another worker's branch) mints a new key. Hiding the alert never touches
        // the branch — it stays unmerged and reviewable at /review/<worker>.
        dismissKey: `m:${e.id}`,
        dismissHint: "Hide this alert — it returns when a worker requests review again. The branch stays unmerged and reviewable.",
        text: `${e.workerSessionId ? `w:${e.workerSessionId.slice(0, 8)} ` : ""}${e.taskId ? `task ${e.taskId.slice(0, 8)} ` : ""}— awaiting review`,
      });
    }
  }
  for (const { event: e, sessionId: sid } of activeBootStuck) {
    const detail = (e.detail ?? {}) as { signatureName?: string | null; role?: string | null; timeoutMs?: number; phase?: string };
    // Card 20ff76de: a MID-SESSION held-on-modal episode shares this event kind but is a different
    // situation (the session booted fine) — never word it as a boot failure.
    const midSession = detail.phase === "mid-session";
    items.push({
      key: `bs-${e.id}`, tone: "danger", notify: "boot-stuck", kind: midSession ? "PROMPT HELD" : "BOOT STUCK", sessionId: sid, modalHoldSessionId: midSession ? sid : null,
      dismissKey: `bs:${e.id}`, // one claude_boot_dialog_stuck event per stuck boot episode (card 611e76ba)
      dismissHint: midSession
        ? "Hide this alert — it returns if a session is held on an unrecognized prompt again. The session itself is untouched."
        : "Hide this alert — it returns if a session gets stuck booting again. The session itself is untouched.",
      text: midSession
        ? `${detail.role ?? "session"} ${sid.slice(0, 8)} is held on an unrecognized on-screen prompt (${detail.signatureName ?? "none recognized"}) — its writes are paused until you resolve it in its terminal and press Resume deliveries`
        : `${detail.role ?? "session"} ${sid.slice(0, 8)} never reached SessionStart — possible blocking CLI dialog (${detail.signatureName ?? "none recognized"})`,
    });
  }
  for (const e of latestIdle.values()) {
    const detail = (e.detail ?? {}) as { state?: string; detail?: string; unanswered?: number };
    if (e.kind === "idle_escalated") {
      items.push({
        key: `ie-${e.id}`, tone: "danger", notify: "manager-asleep", kind: "MANAGER ASLEEP", sessionId: e.managerSessionId,
        // Card 611e76ba — idle-watcher.ts emits idle_escalated EXACTLY ONCE per episode (it flips the
        // nudge policy to 'suppressed', and the policy gate then skips this manager until real activity
        // re-arms it), so the event id is already "this manager, this sleeping episode".
        dismissKey: `ie:${e.id}`,
        dismissHint: "Hide this alert — it returns if this manager sleeps through its nudges again. The manager keeps running.",
        text: `manager ${e.managerSessionId.slice(0, 8)} — ${detail.unanswered ?? "?"} unanswered idle nudges, escalated`,
      });
    } else if (detail.state === "done") {
      items.push({
        key: `id-${e.id}`, tone: "attn", notify: "queue-drained", kind: "QUEUE DRAINED", sessionId: e.managerSessionId,
        // Card 611e76ba — the EPISODE id, never this event's own id: a drained manager re-files
        // idle_report("done") on every nudge cycle. Falls back to the event id only if the episode map
        // somehow has no entry (it always should — this branch only runs for a done-state idle_report).
        dismissKey: `id:${e.managerSessionId}:${idleDoneEpisodes.get(e.managerSessionId) ?? e.id}`,
        dismissHint: "Hide this alert — it returns if this manager's board drains again after it picks work back up. The board and the session are untouched.",
        text: `manager ${e.managerSessionId.slice(0, 8)} — queue drained; reclaim/close the session${detail.detail ? ` (${detail.detail})` : ""}`,
      });
    }
    // a latest idle_report of working/waiting falls through → no item (the alert is cleared).
  }
  for (const e of latestContext.values()) {
    const detail = (e.detail ?? {}) as { unanswered?: number; pct?: number };
    items.push({
      key: `ce-${e.id}`, tone: "danger", notify: "context-overflow", kind: "CONTEXT OVERFLOW", sessionId: e.managerSessionId,
      dismissKey: `ce:${e.id}`, // context_escalated escalates once per episode (card 611e76ba)
      dismissHint: "Hide this alert — it returns on the next context escalation for this manager. The manager keeps running and still needs a handoff.",
      text: `manager ${e.managerSessionId.slice(0, 8)} — ignored ${detail.unanswered ?? "?"} recycle nudges at ~${detail.pct ?? "?"}% context; will overflow without a handoff`,
    });
  }
  for (const { event: e } of activeContextExhausted) {
    const detail = (e.detail ?? {}) as { error?: string | null };
    items.push({
      key: `cx-${e.id}`, tone: "danger", notify: "context-overflow", kind: "CONTEXT EXHAUSTED", sessionId: e.managerSessionId,
      dismissKey: `cx:${e.id}`, // manager_context_exhausted fires at most once per episode (one terminal mark)
      dismissHint: "Hide this alert — it returns if this manager hits context exhaustion again. The session's queue is held; recycle it to recover.",
      text: `manager ${e.managerSessionId.slice(0, 8)} — context exhausted, the engine rejected the next prompt as too long` +
        `${detail.error ? ` (${detail.error})` : ""}; recycle to recover`,
    });
  }
  for (const e of activeVaultLocks) {
    const detail = (e.detail ?? {}) as { repoPath?: string; command?: string; ageMs?: number; projectId?: string };
    const ageMin = typeof detail.ageMs === "number" ? Math.round(detail.ageMs / 60000) : null;
    items.push({
      key: `vl-${e.id}`, tone: "danger", notify: "vault-lock-stuck", kind: "VAULT LOCK STUCK",
      // Card 611e76ba — vault/versioner.ts files this at most once per distinct lock instance (it dedupes
      // on the lock's own mtimeMs via an on-disk marker), so the event id IS the lock instance.
      dismissKey: `vl:${e.id}`,
      dismissHint: "Hide this alert — it returns for a different stuck lock. The lock itself is untouched; clear it with the command shown.",
      // Card 5ced500b — this item carries NO session id at all (it keys on `detail.repoPath`; no session
      // owns a vault watcher), so before this it resolved to no project and showed on NO project Overview,
      // ever. The daemon has always filed `detail.projectId` alongside repoPath (vault/versioner.ts), so
      // reading it here is what puts the alert on the one board the owner actually watches. Optional on the
      // wire: the versioner takes its lockAlert projectId as an optional ctor arg, so a row filed without
      // one stays global-only rather than being attributed to a guess.
      projectId: detail.projectId ?? null,
      text: `${detail.repoPath ?? "a vault repo"} — .git/index.lock stuck` +
        `${ageMin !== null ? ` for ~${ageMin}min` : ""}; run: ${detail.command ?? "(see event detail)"}`,
    });
  }
  for (const e of vaultAncestor.alerts) {
    const detail = (e.detail ?? {}) as { vaultPath?: string; commitPath?: string; projectId?: string; reason?: string; message?: string };
    if (detail.reason === "untrusted-git-answer") {
      items.push({
        key: `var-${e.id}`, tone: "danger", notify: "vault-lock-stuck", kind: "VAULT NOT COMMITTING",
        dismissKey: `var:${e.id}`,
        dismissHint: "Hide this alert — it returns if the daemon refuses this vault again. Nothing is committed until this is repaired.",
        projectId: detail.projectId ?? null,
        text: `${detail.vaultPath ?? "a vault"} is not being auto-committed. Your files stay on disk; committing resumes by itself ` +
          `with the next change after the repair. ${detail.message ?? ""}`,
        hoverText: null,
      });
      continue;
    }
    items.push({
      key: `var-${e.id}`, tone: "danger", notify: "vault-lock-stuck", kind: "VAULT NOT COMMITTING",
      dismissKey: `var:${e.id}`,
      dismissHint: "Hide this alert — it returns if the daemon refuses this vault again. Nothing is committed until the root is listed.",
      projectId: detail.projectId ?? null,
      text: `${detail.vaultPath ?? "a vault"} sits inside git repo ${detail.commitPath ?? "(unknown)"}, which Loom will not auto-commit ` +
        `(it would stage that whole repo). If it is your shared notes vault, add ${detail.commitPath ?? "that repo"} to Settings → Platform → ` +
        `shared vault roots; saving the list starts it and clears this alert (no restart needed).`,
      hoverText: vaultAncestor.seedNote === "none"
        ? "The one-time boot seed of shared vault roots found no shared notes vault, so the list is empty."
        : vaultAncestor.seedNote === "ambiguous"
          ? "The one-time boot seed of shared vault roots found several candidate roots and seeded none, so the list is empty."
          : null,
    });
  }
  // Card ed0858dc — a PARENTLESS codex session's dropped claude-side protections, which the daemon
  // discloses durably but nudges nobody about. activeCodexIsolationGapAlerts (lib/fleet.ts) owns the
  // filtering/keying rules and carries the decision anchor for what must not be changed here.
  for (const { event: e, sessionId: sid, dedupKey } of activeCodexGaps) {
    const detail = (e.detail ?? {}) as { items?: { id?: string; reason?: string }[]; agentId?: string | null };
    const gapItems = detail.items ?? [];
    const ids = gapItems.map((i) => i.id).filter((id): id is string => !!id);
    const n = ids.length;
    // Prefer the AGENT's name — it's the thing the human then edits — over an opaque id. A run session is
    // often already archived and gone from `all`, so degrade to the agent id, then to the session itself,
    // rather than rendering a bare uuid with no label.
    const agentLabel = all.find((s) => s.id === sid)?.agentName
      ?? (detail.agentId ? `agent ${detail.agentId.slice(0, 8)}` : `session ${sid.slice(0, 8)}`);
    items.push({
      key: `cig-${e.id}`, tone: "attn", notify: "codex-isolation-gap", kind: "CODEX ISOLATION GAP", sessionId: sid,
      // Card 5ced500b — this kind has NO liveness filter by design (card ed0858dc: it reports a
      // standing CONFIGURATION fact whose remedy outlives the disclosing session), and a codex run is
      // short-lived, so by the time a human looks the session is usually archived and gone from the live
      // feed. The event carries no projectId, so the AGENT is the project key — agents are project-scoped,
      // and the agent's profile harness is the very thing the human must edit anyway. `detail.agentId` can
      // legitimately be null (the daemon reads it off a session row that may already be gone), in which
      // case this item falls back to the session lookup and the bound in `resolveAttentionProjectId`'s doc.
      agentId: detail.agentId ?? null,
      dismissKey: dedupKey,
      dismissHint: "Dismiss — hides this isolation gap until this agent discloses a different set",
      // Deliberately NOT "read-deny protections", and deliberately no "can read those files" clause:
      // `permissionDeny` is the project's AUTHORED permission.deny rule set, which can deny edits and
      // commands too, not only reads (codexPermissionDenyReason, daemon profiles/codex-compat.ts). Only
      // the other three ids are read-denies, so "claude protection(s) not enforced" is the one umbrella
      // honest for the whole set. The per-item `reason` strings carry the specifics, on hover.
      text: `${agentLabel} · codex — ${n} claude protection${n === 1 ? "" : "s"} not enforced (${ids.join(", ")}). `
        + `No manager to warn, so nobody was told. Set this agent's profile harness to "claude" if that isolation matters.`,
      hoverText: gapItems.map((i) => i.reason).filter((r): r is string => !!r).join("\n\n") || null,
    });
  }
  // Card 65294dcc — see docs/decisions/65294dcc: a dedicated kind so this never double-renders alongside
  // the generic ORPHANED FLEET item below (which excludes any predecessor id covered here).
  for (const { event: e, predecessorId } of activeRecycleConsolidated) {
    const p = all.find((x) => x.id === predecessorId);
    items.push({
      key: `rlc-${e.id}`, tone: "danger", notify: "recycle-lineage-consolidated", kind: "RECYCLE LINEAGE CONSOLIDATED",
      sessionId: predecessorId,
      dismissKey: `rlc:${e.id}`, // one recycle_split_lineage_consolidated event per consolidation (card 611e76ba)
      dismissHint: "Hide this alert — it returns if another recycle lineage is consolidated. The fleet still has no owner until you resume, reassign, or start a new manager.",
      projectId: p?.projectId ?? null,
      text: `${p ? `${p.projectName} · ${p.role ?? "session"} ` : "session "}${predecessorId.slice(0, 8)} — a halted recycle's successor died too; its fleet was consolidated back here. No automatic owner exists — resume this session, reassign its workers, or start a new manager.`,
    });
  }
  for (const e of latestGiveUpRecovery.values()) {
    const detail = (e.detail ?? {}) as { count?: number; windowMs?: number };
    const windowMin = detail.windowMs ? Math.round(detail.windowMs / 60_000) : null;
    items.push({
      key: `gr-${e.id}`, tone: "danger", notify: "give-up-recovery", kind: "GIVE-UP RECOVERY", sessionId: e.managerSessionId,
      dismissKey: `gr:${e.id}`, // one give_up_recovery_escalated event per episode (card 611e76ba)
      dismissHint: "Hide this alert — it returns on the next give-up-recovery episode for this manager.",
      text: `manager ${e.managerSessionId.slice(0, 8)} — submit give-up recovery fired ${detail.count ?? "?"}x${windowMin ? ` in ~${windowMin}m` : ""}; its composer submissions may be unreliable`,
    });
  }
  for (const { event: e, sessionId: kdSessionId } of activeKickoffDropped) {
    const detail = (e.detail ?? {}) as { leadNotified?: boolean; leadBoardTaskId?: string; role?: string; firstPrompt?: boolean; cause?: string; state?: string; hasConversation?: boolean; predecessorId?: string; notChecked?: boolean; sessionIds?: string[] };
    // One alert for every session a boot could not check (card 96c8bd32). Its own key is not a session.
    if (detail.notChecked && detail.sessionIds?.length) {
      const ids = detail.sessionIds;
      items.push({
        key: `mkd-${e.id}`, tone: "danger", notify: "manager-kickoff-dropped", kind: "KICKOFF UNCHECKED", sessionId: ids[0],
        dismissKey: `mkd:${e.id}`,
        dismissHint: "Hide this alert. The sessions themselves are untouched.",
        text: `${ids.length} session(s) whose first prompt could not be checked after a daemon restart: ${ids.map((id) => id.slice(0, 8)).join(", ")}. `
          + "See that each has its brief (resume it from the Archive first if it is not running).",
      });
      continue;
    }
    if (detail.firstPrompt) {
      const role = FIRST_PROMPT_ROLE_LABELS[detail.role ?? "plain"] ?? "session";
      const unchecked = detail.state === "unchecked";
      const restarted = detail.cause === "restart";
      const what = unchecked
        ? `its first prompt could not be checked${restarted ? " after a daemon restart" : ""}`
        : restarted ? "a daemon restart lost its first prompt" : "its first prompt did not arrive";
      items.push({
        key: `mkd-${e.id}`, tone: "danger", notify: "manager-kickoff-dropped", kind: unchecked ? "KICKOFF UNCHECKED" : "KICKOFF DROPPED", sessionId: kdSessionId,
        dismissKey: `mkd:${e.id}`,
        dismissHint: "Hide this alert. The session itself is untouched.",
        text: `${role} ${kdSessionId.slice(0, 8)} — ${what}`
          + `${detail.predecessorId ? ` (it replaced ${detail.predecessorId.slice(0, 8)}, whose transcript holds the handoff)` : ""}`
          + `${detail.leadNotified ? " (Platform Lead notified)" : ""}. `
          + (detail.hasConversation
            ? "Send it its brief (resume it from the Archive first if it is not running)."
            // @decision c4734171 — one text for lost, unchecked and taken-then-gone: it may have worked, so never
            // "start again" without a look, and never advise deleting the record.
            : "There is no conversation to resume. First look whether it did any work (its commits and files); "
              + "only if it did none, start the agent again. Keep this session until then."),
      });
      continue;
    }
    // Card 5c2f8108: `roleLabel` reads `detail.role` so a Platform Lead's own dropped kickoff isn't
    // misreported as a manager's — a manager's own notice also names whether the Lead was notified
    // (never applicable to the Lead's own drop, which skips that escalation entirely).
    const roleLabel = detail.role === "platform" ? "Platform Lead" : "manager";
    items.push({
      key: `mkd-${e.id}`, tone: "danger", notify: "manager-kickoff-dropped", kind: "KICKOFF DROPPED", sessionId: kdSessionId,
      dismissKey: `mkd:${e.id}`, // one manager_kickoff_dropped event per episode (card 611e76ba)
      dismissHint: `Hide this alert — it returns if this ${roleLabel.toLowerCase()}'s kickoff is dropped again. The session itself is untouched.`,
      // A manual recovery (re-sending the brief as a new message) or a daemon restart between the drop
      // and a late confirmation does NOT auto-clear this alert — by design (manager_kickoff_dropped_resolved
      // only fires on handleGiveUpConfirmed's own content-match of THIS drop's rootMsgId). Say so, so the
      // owner knows to dismiss it manually rather than wait for it to clear on its own.
      text: `${roleLabel} ${kdSessionId.slice(0, 8)} — turn-1 kickoff never confirmed delivered; Loom gave up retrying it and the session likely booted context-free${detail.leadNotified ? " (Platform Lead notified)" : ""}. If you recover it manually (resend the brief, or restart), dismiss this alert — it won't clear on its own.`,
    });
  }
  for (const e of latestQuiet.values()) {
    const detail = (e.detail ?? {}) as {
      reason?: string; totalNonTerminal?: number; causeCounts?: Record<string, number>;
      questionIds?: string[]; releasable?: { questionId: string; taskIds: string[] }[];
    };
    const cc = detail.causeCounts ?? {};
    const releasable = detail.releasable ?? [];
    const releasedCardCount = releasable.reduce((n, r) => n + r.taskIds.length, 0);
    const questionCount = (detail.questionIds ?? []).length;
    // Self-parked (the manager's own sequencing — no owner block present) and owner-blocked (a pending
    // Request and/or a held card) are reported as SEPARATE phrases, mirroring `causeCounts`' own
    // ownerBlocked/selfParked split — never collapsed into one generic count, since the coupling this
    // card exists to surface (does answering the owner side actually release anything) only makes sense
    // read against the owner phrase specifically.
    const selfParts = [
      (cc.managerDeferred ?? 0) > 0 ? `${cc.managerDeferred} deferred` : null,
      (cc.deadEndLane ?? 0) > 0 ? `${cc.deadEndLane} dead-end-lane` : null,
      (cc.leadOwnerFlow ?? 0) > 0 ? `${cc.leadOwnerFlow} parked` : null,
    ].filter((s): s is string => s !== null);
    const selfPhrase = selfParts.length > 0 ? `${selfParts.join(", ")} (manager)` : "";
    const ownerHasAny = (cc.ownerHeld ?? 0) > 0 || (cc.ownerRequest ?? 0) > 0;
    const ownerPhrase = ownerHasAny ? `${cc.ownerHeld ?? 0} held + ${cc.ownerRequest ?? 0} request-blocked (owner)` : "";
    const causePhrase = [selfPhrase, ownerPhrase].filter((s) => s.length > 0).join(", ") || "0 cards";
    const text = detail.reason === "own-pending-request"
      ? `manager ${e.managerSessionId.slice(0, 8)} — quiet: blocked entirely on its own pending Request, nothing else to do`
      : `manager ${e.managerSessionId.slice(0, 8)} — quiet: ${causePhrase}` +
        (questionCount > 0 ? `; answering ${questionCount} pending Request(s) releases ${releasedCardCount} card(s)` : "");
    items.push({
      key: `bq-${e.id}`, tone: "attn", notify: "quiet-board", kind: "QUIET BOARD", sessionId: e.managerSessionId, text,
      // Card 611e76ba — idle-watcher.ts emits board_quiet_cause exactly once per quiet episode, so the
      // event id is "this manager, this quiet episode": the board going quiet AGAIN after work picks back
      // up files a new event and the row returns, which is the owner's own stated expectation.
      dismissKey: `bq:${e.id}`,
      dismissHint: "Hide this alert — it returns if this board goes quiet again after work picks back up. Nothing on the board changes.",
    });
  }
  // Defense-in-depth: only a LIVE session is actionably rate-limited. The durable fix clears
  // rate_limited_until on session EXIT, but an exited row that pre-dates that fix (or races a tick)
  // could still carry a future timestamp — it can never resume, so it must not linger here.
  // Card dfef375f round 4 item 4: `showsAsRateLimited` excludes a session that is ALSO bailed — the
  // AUTO-RESUME ABANDONED loop below already covers it. Render the bailed row only, never both.
  for (const s of all.filter((s) => showsAsRateLimited(s) && s.processState === "live")) {
    items.push({
      key: `r-${s.id}`, tone: "danger", notify: "rate-limited", kind: "RATE-LIMITED", rateLimitSessionId: s.id,
      // Card 611e76ba — the park's own end timestamp is frozen for this park and differs for the next one,
      // so it is the state token. Hiding the row does NOT clear the park (that is the Clear/retry button).
      dismissKey: rateLimitDismissKey(s),
      dismissHint: "Hide this alert — it returns on the next rate-limit park. The session stays parked until it resumes on its own or you clear it.",
      // Card 5ced500b — this row carries `rateLimitSessionId` (the clear/retry action's target), never
      // `sessionId`, so the old session-id-only resolver found nothing and the item surfaced GLOBALLY only.
      // A comment on the Overview used to call that deliberate; it wasn't — it described the missing field,
      // not an intent. The project was in hand the whole time, so it is stated here and the row now reaches
      // the project board too.
      projectId: s.projectId,
      text: `${s.projectName} · ${s.role ?? "session"} ${s.id.slice(0, 8)} — resumes ${s.rateLimitedUntil ? new Date(s.rateLimitedUntil).toLocaleTimeString() : "?"}`,
    });
  }
  // Card dfef375f round 3 item 1: a LIVE session whose usage-limit auto-resume was ABANDONED (the loop
  // breaker, or the independent watcher deadline, bailed it) and genuinely needs a human to clear it —
  // without this, a bailed session (rateLimitedUntil null) is invisible to the RATE-LIMITED block above
  // and a parentless top-level manager/lead could wedge silently. Same defense-in-depth LIVE scope as
  // RATE-LIMITED above (an exited session can never resume either way).
  for (const s of all.filter((s) => isBailed(s) && s.processState === "live")) {
    items.push({
      key: `rb-${s.id}`, tone: "danger", notify: "rate-limited", kind: "AUTO-RESUME ABANDONED", rateLimitSessionId: s.id,
      // The bail's own stamp instant is frozen for this episode and differs for the next one, so it is
      // the state token — same shape as RATE-LIMITED's own dismissKey above.
      dismissKey: rateLimitBailedDismissKey(s),
      dismissHint: "Hide this alert — it returns if auto-resume abandons this session again. The session stays suppressed until you clear it.",
      projectId: s.projectId,
      text: `${s.projectName} · ${s.role ?? "session"} ${s.id.slice(0, 8)} — auto-resume abandoned, needs you to clear it`,
    });
  }
  // STUCK-BUSY exclusions (board card a1f06bcc): a manager parked mid-orchestration between worker turns
  // (supervising ≥1 live/pending worker) or a session that self-reported an active idle_report('waiting')
  // snooze is legitimately parked, not stuck — `latestIdle` (built above) already carries each live
  // manager's most recent idle disposition, so the waiting-snooze check reuses it directly.
  for (const s of all.filter((s) => isStuckBusy(s, {
    hasSupervisedWorkers: hasSupervisedWorkers(s.id, all),
    isWaitingSnoozed: isActiveWaitingSnooze(latestIdle.get(s.id)),
  }))) {
    items.push({
      key: `s-${s.id}`, tone: "attn", notify: "stuck-busy", kind: "STUCK-BUSY", sessionId: s.id,
      // Card 5ced500b — derived by ITERATING the live session feed, so the project is already in hand;
      // stating it keeps every reader on the same `projectId` path instead of a session re-lookup.
      projectId: s.projectId,
      dismissKey: `${s.id}:${s.lastActivity}`,
      text: `${s.projectName} · ${s.role ?? "session"} ${s.id.slice(0, 8)} — busy, no activity since ${new Date(s.lastActivity).toLocaleTimeString()} (heuristic)`,
    });
  }
  // Card 8eb004fb: a queue held behind the human's OWN unsent terminal text for longer than HUMAN_DRAFT_ATTENTION_MS.
  // Nothing here clears or sends anything; it names the hold, how long, how many wait, and both recourses.
  for (const s of all.filter((s) => isHumanDraftHeld(s, now))) {
    const since = s.drainBlock!.since!;
    const queued = s.drainBlock!.queued ?? 0;
    items.push({
      key: `hd-${s.id}`, tone: "attn", notify: "human-draft-held", kind: "UNSENT TEXT HOLDING MESSAGES", sessionId: s.id,
      projectId: s.projectId,
      // One episode per hold: a new hold (new `since`) is a new key, so a dismissed alert returns for the next one.
      dismissKey: `${s.id}:hd:${since}`,
      dismissHint: "until this session's queue is held behind unsent text again",
      text: `${s.projectName} · ${s.role ?? "session"} ${s.id.slice(0, 8)} — ${queued} message${queued === 1 ? "" : "s"} waiting ${formatHeldFor(now - since)} behind unsent text in its terminal. Press Ctrl-U in the terminal, or use Discard draft on the session page. Nothing is cleared for you.`,
    });
  }
  for (const s of all.filter(isCrashLooped)) {
    items.push({
      key: `cl-${s.id}`, tone: "danger", notify: "crash-looped", kind: "CRASH-LOOPED", sessionId: s.id,
      // Card 611e76ba — same shape as STUCK-BUSY's own key, and strictly safer here: this row is `exited`,
      // so lastActivity is frozen. It advances only if a human resumes the session, so a session that
      // crash-loops AGAIN after a manual resume mints a new key and the alert returns.
      dismissKey: sessionEpisodeDismissKey("cl", s),
      dismissHint: "Hide this alert — it returns if this session crash-loops again after you resume it. Auto-resume stays stopped either way.",
      // Card 5ced500b — derived by ITERATING the live session feed, so the project is already in hand;
      // stating it keeps every reader on the same `projectId` path instead of a session re-lookup.
      projectId: s.projectId,
      text: `${s.projectName} · ${s.role ?? "session"} ${s.id.slice(0, 8)} — died repeatedly after auto-resume; auto-resume STOPPED. Inspect the log + resume manually.`,
    });
  }
  // Card 7be85378 — the archived-surviving counterpart to the loop above: every session id already
  // covered there is excluded inside activeCrashLoopAbandonments itself (the dedupe), so this never
  // double-renders the same episode.
  const archivedCrashLoopItems = activeCrashLoopAbandonments(
    crashLoopAbandonedEventsQuery.data ?? [],
    crashLoopRecoveredEventsQuery.data ?? [],
    new Set(all.map((s) => s.id)),
  );
  for (const { event: e, sessionId: sid } of archivedCrashLoopItems) {
    const detail = (e.detail ?? {}) as { role?: string | null; attempts?: number; projectId?: string | null };
    items.push({
      key: `cl-${e.id}`, tone: "danger", notify: "crash-looped", kind: "CRASH-LOOPED", sessionId: sid,
      // Card 5ced500b — stated directly from the event's own detail: session_recovery_abandoned is
      // already a DURABLE_AUDIT_EVENT_KINDS member, so db.ts's appendEvent backstop (9f7f2b50) stamps
      // projectId generically at write time — no daemon change was needed for this card. A row filed
      // before 9f7f2b50 shipped lacks it and falls back to resolveAttentionProjectId's session-id step.
      projectId: detail.projectId ?? null,
      // @decision 7be85378 — a permanently DELETED session's event has no clearing path. Give it the
      // same dismiss escape hatch CODEX ISOLATION GAP uses for its own no-clear-path case, keyed on the
      // abandoned event's own ts so a later, separate crash-loop episode mints a different key.
      dismissKey: `${sid}:${e.ts}`,
      dismissHint: "Dismiss — hides this crash-loop episode until this session crash-loops again",
      text: `${detail.role ?? "session"} ${sid.slice(0, 8)} (archived) — died ${detail.attempts ?? "?"}× after ` +
        `auto-resume; auto-resume STOPPED. Inspect the log + resume manually.`,
    });
  }
  for (const s of all.filter(isOrphanedFleet)) {
    // Card 65294dcc — a predecessor already covered by the more specific RECYCLE LINEAGE CONSOLIDATED item
    // above incidentally also matches isOrphanedFleet (the consolidation branch reuses its lastError
    // prefix); skip it here so the same lineage never renders twice. See docs/decisions/65294dcc.
    if (recycleConsolidatedPredecessorIds.has(s.id)) continue;
    items.push({
      key: `of-${s.id}`, tone: "danger", notify: "orphaned-fleet", kind: "ORPHANED FLEET", sessionId: s.id,
      // Card 611e76ba — exited row, so lastActivity is frozen for this strand and advances only on a
      // resume; exiting again while still owning live workers mints a new key.
      dismissKey: sessionEpisodeDismissKey("of", s),
      dismissHint: "Hide this alert — it returns if this session is resumed and again exits owning live workers. The workers stay parentless until you reparent or stop them.",
      // Card 5ced500b — derived by ITERATING the live session feed, so the project is already in hand;
      // stating it keeps every reader on the same `projectId` path instead of a session re-lookup.
      projectId: s.projectId,
      text: `${s.projectName} · ${s.role ?? "session"} ${s.id.slice(0, 8)} — exited while still owning live worker(s); they are now parentless. Resume this session or reparent/stop them manually.`,
    });
  }

  // Single-source the dismiss filter HERE so every surface (the queue rows, the bell/MC count, and the
  // new-item/toast signal that runs off useNewAttention → this same hook) agrees on what's hidden.
  const dismissed = useDismissedSet();
  const visible = items.filter((it) => !(it.dismissKey && dismissed.has(it.dismissKey)));

  // Prune stored dismiss keys that no longer match a derivable dismissable item. Gated on real data — a
  // still-loading/empty poll yields no derivable keys, which must NOT wipe a valid dismiss. Keyed on the
  // sorted derivable signature so the effect only fires when that set changes.
  //
  // ⚠️ THE GATE MUST NAME EVERY QUERY A DISMISSABLE KIND IS DERIVED FROM. The original defect: with the
  // gate on `sessions` alone, a page load where sessions landed FIRST ran the prune against an `items`
  // that had no isolation-gap row yet, silently wiping its dismiss key; the row reappeared the moment the
  // events landed, so a dismiss never survived a reload (caught by codex-isolation-gap-attention.spec.ts's
  // post-reload assertion).
  //
  // Since card 611e76ba EVERY kind is dismissable, so "every query a dismissable kind derives from" is now
  // "every query", the per-manager `eventQueries` fan-out included — six of the newly-dismissable kinds
  // (MERGE REQUEST / MANAGER ASLEEP / QUEUE DRAINED / CONTEXT OVERFLOW / GIVE-UP RECOVERY / QUIET BOARD)
  // are built from it alone.
  //
  // @decision 3157a563 forbids folding this gate and `resolved` into each other. Their POPULATIONS have
  // now converged by construction, but their PREDICATES must stay different and deliberately do:
  //   • `resolved` (below) tests `!isPending`, so an ERRORED query counts as settled — fail-OPEN, because
  //     a permanently-undefined `data` after one failed fetch would otherwise suppress notifications
  //     forever.
  //   • this gate tests `data !== undefined` — fail-CLOSED, because an errored query contributes no
  //     derivable keys, and pruning against that absence is exactly the wipe described above.
  // Collapsing them to one expression would have to pick one predicate and would break the other half.
  const loaded = sessions.data !== undefined && questions.data !== undefined
    && bootStuckEventsQuery.data !== undefined && vaultLockEventsQuery.data !== undefined && vaultAncestorEventsQuery.data !== undefined
    && codexGapEventsQuery.data !== undefined && recycleConsolidatedEventsQuery.data !== undefined
    && crashLoopAbandonedEventsQuery.data !== undefined && crashLoopRecoveredEventsQuery.data !== undefined
    && kickoffDroppedEventsQuery.data !== undefined && contextExhaustedEventsQuery.data !== undefined
    && eventQueries.every((q) => q.data !== undefined);
  const derivableSig = items.filter((it) => it.dismissKey).map((it) => it.dismissKey!).sort().join("\n");
  useEffect(() => {
    if (!loaded) return;
    pruneDismissed(new Set(derivableSig ? derivableSig.split("\n") : []));
  }, [loaded, derivableSig]);

  // Whether `items` is the REAL attention set rather than a not-yet-resolved prefix of it: every query ANY
  // kind is derived from has settled. Read `isPending`, not `data !== undefined`, so an ERRORED query still
  // counts as settled (react-query leaves `data` undefined forever after a failed fetch).
  //
  // @decision 3157a563 — never narrow this to a subset of the queries, and never fold it into `loaded`
  // above (a deliberately narrower gate, naming only the DISMISSABLE kinds' own sources).
  const resolved = !sessions.isPending && !questions.isPending && !bootStuckEventsQuery.isPending
    && !vaultLockEventsQuery.isPending && !vaultAncestorEventsQuery.isPending && !codexGapEventsQuery.isPending
    && !recycleConsolidatedEventsQuery.isPending
    && !crashLoopAbandonedEventsQuery.isPending && !crashLoopRecoveredEventsQuery.isPending
    && !kickoffDroppedEventsQuery.isPending && !contextExhaustedEventsQuery.isPending
    && eventQueries.every((q) => !q.isPending);

  return { items: visible, count: visible.length, resolved };
}

// Shared "newly-appeared attention item" detector. Seeds the seen-set silently from the FIRST RESOLVED
// attention set — not the first render, which on a cold load carries no items at all (card 3157a563) — so
// a reload doesn't replay the backlog; then invokes `onNew` exactly once per item whose key wasn't seen
// before; departed keys drop out so a re-occurrence re-fires. Defined ONCE here so the shell
// bell (browser Notification) and the in-app toast stack run off the same new-item signal instead of
// each re-deriving it — no surface fires for an item it already announced.
// The fleet affordance (surface 5): a per-session map of the PENDING decisions each asking manager holds,
// so a FleetCard/FleetRow can flag "N decision · waiting on you" and deep-link its answer page. Reads the
// SAME shared openQuestions query (react-query dedups), so it adds no extra poll. `questionId` is the
// FIRST (newest) pending question for that session — the "Answer →" jump target.
export interface PendingDecision { questionId: string; count: number }
export function usePendingDecisionsBySession(): Map<string, PendingDecision> {
  const questions = useQuery({ queryKey: ["openQuestions"], queryFn: ({ signal }) => api.openQuestions(false, signal) });
  return useMemo(() => {
    const m = new Map<string, PendingDecision>();
    // openQuestions is newest-first, so the first pending row seen per session is the newest → the jump target.
    for (const q of questions.data ?? []) {
      if (q.state !== "pending") continue;
      const cur = m.get(q.sessionId);
      if (cur) cur.count += 1;
      else m.set(q.sessionId, { questionId: q.id, count: 1 });
    }
    return m;
  }, [questions.data]);
}

export function useNewAttention(onNew: (item: AttentionItem) => void): void {
  const { items, resolved } = useAttention();
  const seen = useRef<Set<string> | null>(null);
  const cb = useRef(onNew);
  cb.current = onNew;
  useEffect(() => {
    // @decision 3157a563 — never seed the seen-set from an UNRESOLVED render. A cold load's first effect
    // pass sees `items` EMPTY because the queries behind it haven't resolved, so seeding there seeds
    // nothing and replays the whole pending backlog as "new" on every single page load.
    if (!resolved) return;
    if (seen.current === null) {
      seen.current = new Set(items.map((i) => i.key));
      return;
    }
    for (const it of items) {
      if (!seen.current.has(it.key)) cb.current(it);
    }
    seen.current = new Set(items.map((i) => i.key));
  }, [items, resolved]);
}
