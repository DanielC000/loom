import type { Project, RepoRegistryEntry, Agent, AgentListItem, AgentId, SessionRole, Session, Task, BoardTask, SessionListItem, ArchivedSessionListItem, ArchivedSessionsPage, ScheduleHistoryPage, VaultEntry, KanbanColumn, OrchestrationEvent, OrchestrationEventKind, Wake, SkillSummary, SkillPermissionVector, Profile, ProfileSummary, ProfileMergeResult, ProfileFieldMerge, Schedule, ShellTerminal, ProjectConfigOverride, ProjectRemoteControlView, RemoteControlSetting, PlatformConfig, PlatformConfigOverride, PlatformConfigPatch, RemoteAccessConfig, UsageLimitsStatus, UsageHistory, SessionUsageHistory, AgentRun, RunEvent, ApiKey, ApiKeyCaps, ApiKeyStatus, PresetPrompt, PresetPromptSuggestion, AuditTimeline, AuditDiff, AuditScope, CompanionConfigMasked, CompanionReplyStatus, CompanionBinding, CompanionAllowedSender, CompanionCapabilityGrant, CompanionCoGrantWarning, CompanionConversationSummary, CompanionMessage, CapabilityGrant, ConnectionMetadata, ConnectionAuthScheme, SshCommandRule, OAuthProviderSlug, CapabilitySummary, CapabilityProvisionKind, PollJob, Question, QuestionInboxItem, PendingBinding, PermissionAnswer, PermissionScope, ProjectLink, EventTrigger, EventTriggerEventKind, ProjectMemoryEntry, ProjectMemoryEntryWithBacklinks, GatesActive, GateHistoryPage, StalePromptWarning, ProfileGrantReach, PolicyRequirementKind, SessionGrantDrift, SecretKeyStatus, WebhookEndpointMetadata, WebhookSourceType } from "@loom/shared";
import type { UsageLimitsResponse, SessionDrainBlock } from "@loom/shared";
import type { CardPolicyVerdict, CardPolicyCardStatus } from "./cardPolicies";
// Type-only — the durable in-app chat history row shape, owned by the chat panel's transport module. Erased
// at build (no runtime import of that module into the api client), and no cycle (companionChat imports nothing here).
import type { CompanionHistoryRow } from "./companionChat";
import type { HarnessDrainStatus } from "./harnessFields";
// Type-only — the one per-slug capability provisioning wire shape (card cd9a78bc), mirrored in the
// JSX-free lib module that also owns this feature's reason phrasings and kind-derived predicates.
import type { CapabilityProvisioning } from "./capabilityProvisioning";
// Type-only — the merge-gate cadence wire contract (card 6f13746c), mirrored in the JSX-free lib module
// that also owns this feature's state vocabulary and validation copy.
import type { MergeGateStatus } from "./mergeGate";
// Type-only — the clear-hold answer (card c42b98b6), owned by the JSX-free module that also owns its copy.
import type { ClearUsageHoldAnswer } from "./usageHold";
import type { KillAnswer } from "./killNotice";
// Type-only — the merge-quarantine wire shapes (card 77986602), owned by its JSX-free lib module.
import type { MergeQuarantineList, MergeQuarantineClearResponse } from "./mergeQuarantine";
// The per-call MCP record's wire shape and row limit (card d4d3481e), owned by the strip's record mapper.
import { MCP_RECORD_LIMIT, type McpCallRecordPage } from "./mcpCallRecord";
// Card 093981dd — the loopback credential's storage + the "writes are locked" signal (JSX-free, so it
// stays unit-testable without a DOM renderer).
import { captureTokenFromUrl, getLoopbackToken, isCredentialGuardFailure, noteCredentialLock } from "./loopbackCredential";
import { fetchWithRateLimitBackoff } from "./rateLimitBackoff";
import { captureGatewayTokenFromUrl, gatewayAuthHeaders, isGatewayTokenRequired, isRemoteOrigin, noteGatewayLock, withGatewayAuth } from "./gatewayCredential";

// A one-time DM-pairing enrollment code, returned ONCE by the mint endpoint (the store keeps only a
// salted hash). The human relays `code` to the person being enrolled; it is never recoverable after.
// One repo's mainline-trust state (GET /api/projects/:id/mainline-trust, card ab5b7f05). `frozen` is the
// daemon's own verdict; `commits` is null when the range between trusted and live is unreadable.
export interface MainlineTrustRepo {
  repoKey: string; branch: string; checkedOutBranch: string | null; checkedOutTip: string | null;
  trustedSha: string | null; liveTip: string | null; frozen: boolean;
  alert: { branch: string; from: string; to: string; evidence: string[] } | null;
  commits: { hash: string; subject: string; author: string; date: string }[] | null; commitsTruncated: boolean;
}
export interface CompanionPairingCode { codeId: string; code: string; expiresAt: string; }

// The companion's "brain", served over human-only REST (Companion epic — Manage tab). PROMPT: the agent's
// own editable `startupPrompt` (bounded 10k) layered UNDER the server-owned, read-only `baseBrief`
// (ASSISTANT_BASE_BRIEF, echoed verbatim for context — a request body can never override it). SKILL: one
// self-authored skill entry — the companion authors these over MCP; this surface only reads + curates.
export interface CompanionPrompt { sessionId: string; startupPrompt: string; baseBrief: string; }
export interface CompanionSkillEntry { name: string; description: string; }
export interface CompanionMemoryEntry { name: string; description: string; pinned: boolean; }
// One recurring reminder the companion authored for itself over MCP (a cron job that fires a proactive
// turn into its own session). The human-only REST list shape: the `companion_reminders` row minus its
// server-internal `route`, plus a SERVER-COMPUTED `nextFireAt` (null when the cron can't be parsed).
// `nextFireAt` is populated even for a DISABLED row, so the UI must gate the "next fire" display on
// `enabled`. This surface only reads + curates (list / delete) — authoring stays the companion's own job.
export interface CompanionReminderEntry {
  id: string; cron: string; prompt: string; label: string | null;
  enabled: boolean; createdAt: string; nextFireAt: string | null;
}
// The session-ROW restrictedTools flag (blast-radius control) — DISTINCT from the Profile's
// restrictedTools default: this is what a running companion's PTY was actually spawned with, and what a
// restart re-applies from. See db.setRestrictedTools + sessions/service.ts resolveAgentSpawn.
export interface CompanionRestrictedTools { sessionId: string; restrictedTools: boolean; }

// Per-conflict resolution for a profile adopt-update: pick the user's value or the shipped value,
// wholesale (the field-level analog of the skills resolver's per-hunk mine/shipped choice).
export type ProfileFieldResolution = "mine" | "shipped";

// One desired column in the atomic board-column layout PUT (card B). `prevKey` (when set) marks a KEY
// RENAME — the server re-keys that column's cards old→new. A column omitted from the array is REMOVED;
// its cards auto-move to the defaultLanding column server-side.
//
// EXTENDS `KanbanColumn` rather than re-listing its fields (card 654869e2): the PUT replaces the entire
// array, so EVERY stored column field has to be sendable or an editor that rebuilds the whole layout
// silently strips the ones it didn't touch. A hand-copied field list drifted from KanbanColumn exactly
// that way once (`excludeFromIdleWatchdog` was never added here, so it wasn't even expressible); deriving
// the shape means a new column field is sendable the moment it exists. See lib/columnDesired.ts for the
// round-tripping that actually carries the unmodelled ones.
export interface DesiredColumn extends KanbanColumn { prevKey?: string; }

// Thrown by updateProjectColumns on the server's 409 `columns_drifted`: the board's key set changed since the
// editor loaded it (an agent added/removed/re-keyed a column). Nothing was written. `columns` is the board as
// it stands NOW; `added`/`removed` are the keys that differ from the editor's `baseKeys`.
export class ColumnsDriftedError extends Error {
  readonly columns: KanbanColumn[];
  readonly added: string[];
  readonly removed: string[];
  constructor(message: string, columns: KanbanColumn[], added: string[], removed: string[]) {
    super(message);
    this.name = "ColumnsDriftedError";
    this.columns = columns; this.added = added; this.removed = removed;
  }
}

// MIRRORS the daemon's own TranscriptTurn (packages/daemon/src/pty/adapter.ts) — a hand-copy across the
// package boundary, not an import, so this union must be updated by hand whenever that one changes
// (card 100c523f added "system" for a harness whose native turns include a system/instruction role that
// would otherwise silently mislabel as "user" — see that file's own doc).
// `ts` (card 0bcdd158): the engine line's ISO timestamp. Only GET /api/sessions/:id/transcript sends it,
// and only for lines that carried one; absent means unknown.
export interface TranscriptTurn { role: "user" | "assistant" | "tool_result" | "system"; text: string; ts?: string; }
// One queued (not-yet-delivered) message. `id` is server-minted and stable, so the UI can
// delete/edit/reorder a specific entry even as the FIFO head drains between polls. `source` is who
// enqueued it ('human' composer vs 'system' programmatic) and `kind` classifies a system entry: 'warning'
// = a Loom operational nudge (idle/context watchdog, restart/memory-recall), 'agent' = a message authored
// by an agent/human TO this session (worker report, manager direction). Actionable = the human's own
// ('human') PLUS Loom's own ('warning'); an agent-authored entry (system + 'agent') is read-only.
export interface QueuedMessage { id: string; text: string; source: "human" | "system"; kind: "warning" | "agent"; }
export interface BranchDiff { filesChanged: number; insertions: number; deletions: number; patch: string; uncommitted?: boolean; merged?: boolean; }

// MIRRORS the daemon's own NodeModulesReclaimCandidate / NodeModulesReclaimRunResult
// (packages/daemon/src/sessions/service.ts) — a hand-copy across the package boundary, not an import,
// the same convention TranscriptTurn above follows, so these must be updated by hand whenever those
// change. Card 1008e305 owns the routes; card 08ac5925 owns this consumer.
//
// ⚠️ There is deliberately NO size field on a CANDIDATE: the daemon measures a tree only at the moment
// it removes it (reclaimNodeModulesDir), so a pre-deletion number could only ever be an estimate, and
// an estimate is exactly what card 08ac5925 DoD-3 forbids. Size is knowable only from the run result.
export interface NodeModulesReclaimCandidate {
  worktreePath: string;
  nodeModulesPath: string;
  sessionId: string;
  taskId: string | null;
  projectId: string;
  projectName: string;
  lastActivityAt: string;
  ageHours: number;
}
export interface NodeModulesReclaimListing { count: number; entries: NodeModulesReclaimCandidate[]; }

/** How ONE worktree's reclaim ended. `bytesReclaimed` is non-null ONLY for `"removed"` — and the nulls
 *  on the other outcomes do NOT all mean the same thing, so a consumer must branch on THIS field, never
 *  on `bytesReclaimed === null`. `"wedged"` above all is an UNKNOWN, not a zero: the removal was
 *  force-killed part-way (one attempt, never retried — decision record bd9fc808, anchored in the daemon's
 *  own reclaimNodeModulesDir), so a real fraction of that tree may already be gone. `"rejected"` (card
 *  3640abf5) means the removal never even STARTED — distinct from `"wedged"`, this one freed nothing at
 *  all (never partial), and carries a `rejectionMessage` on the result row. */
export type NodeModulesReclaimOutcome = "removed" | "missing" | "wedged" | "left-on-disk" | "rejected" | "no-longer-eligible";
export interface NodeModulesReclaimRunResult {
  candidatesConsidered: number;
  removed: number;
  /** Sum of MEASURED bytes freed across the `removed` entries — never an estimate. A LOWER BOUND when
   *  `sizeTruncatedCount > 0` (that many trees hit the daemon's size-scan entry cap mid-measure). */
  bytesReclaimed: number;
  sizeTruncatedCount: number;
  noLongerEligible: number;
  missing: number;
  wedged: number;
  leftOnDisk: number;
  rejected: number;
  results: Array<{
    worktreePath: string; projectId: string; projectName: string; taskId: string | null;
    outcome: NodeModulesReclaimOutcome;
    bytesReclaimed: number | null;
    /** Set ONLY when `outcome === "rejected"` — the real error text from the never-started removal. */
    rejectionMessage?: string;
  }>;
}

// Skill update adoption (end-user customization — card 295a50f9). `update-diff` is the raw base→shipped
// pair (the UI computes the "what shipped changed" line diff); `merge-preview` is the 3-way auto-merge:
// `clean` one-clicks, otherwise `merged` carries git-style conflict markers (<<<<<<< mine / ||||||| base
// / ======= / >>>>>>> shipped) for a whole-file editor and `conflicts[]` enumerates each hunk for a
// per-hunk resolver. POST adopt with the resolved full content (or none, for a clean auto-merge).
// `files` (card c01fd791) is the per-file flag summary across the WHOLE skill directory — SKILL.md plus
// every tracked reference doc / helper script. Content-free by design so this read stays cheap; one
// file's actual content comes from `skillFileDiff` on demand when its row is expanded.
export interface SkillUpdateDiff { base: string; shipped: string; files: SkillFileState[]; }
/** One tracked file's own state. `customized` = the user's copy differs from base; `updateAvailable` =
 *  Loom shipped a newer version of THIS file. Both true is the state that had no non-destructive exit. */
export interface SkillFileState { path: string; customized: boolean; updateAvailable: boolean; }
/** One file's three versions + `shippedHash`, the identity token `resolveSkillFile` requires back to
 *  prove the shipped content hasn't changed since this diff was displayed (assets/** is read live). */
export interface SkillFileDiff extends SkillFileState { base: string; mine: string; shipped: string; shippedHash: string; }
export interface SkillMergeConflict { mine: string; base: string; shipped: string; }
export type SkillMergePreview =
  | { clean: true; merged: string }
  | { clean: false; merged: string; conflicts: SkillMergeConflict[] };

// --- Released (Loom-stopped-managing) skill copies at a PROJECT's shared doctrine dir (card 8b38b920;
// surfaced by card 75ea3f73). PROJECT-scoped, unlike every skills read above: these describe one
// project's own `.claude/skills` dir, not the daemon-global store.
//
// MIRRORS the daemon's own `ReleaseReason` / `GitTrackedState` / `ReleasedSkillSummary` /
// `ReleasedSkillDiffSummary` / `ReleasedSkillDiffFileContent` (packages/daemon/src/skills/inject.ts) — a
// hand-copy across the package boundary, not an import, so these must be updated by hand when those
// change. The UI never switches exhaustively on `reason`, so a reason added there renders here (with a
// generic gloss) instead of blanking the panel; see lib/releasedSkills.ts.
/** Why Loom stopped managing a copy. `abandoned` is NOT a claim that anything was edited — see the gloss. */
export type ReleaseReason = "modified" | "unverifiable-legacy" | "abandoned";
/** Tri-state on purpose: `unknown` means the git check could not be completed, never "no tracked file". */
export type GitTrackedState = "tracked" | "untracked" | "unknown";
export interface ReleasedSkill { name: string; reason: ReleaseReason; firstSeenAt: number; tracked: GitTrackedState; }
export interface ReleasedSkillDiffFile { path: string; differs: boolean; }
export interface ReleasedSkillDiff {
  name: string; reason: ReleaseReason; firstSeenAt: number;
  /** The on-disk fingerprint AS OF THIS READ. The re-adopt POST requires it back, and the server refuses
   *  (409) if the copy has changed since — so a caller must send the one it actually SHOWED the human,
   *  never a freshly refetched one. */
  currentFingerprint: string | null;
  tracked: GitTrackedState;
  /** Content-free summary tier; one file's two sides come from `releasedSkillDiffFile` on demand. */
  files: ReleasedSkillDiffFile[];
}
export interface ReleasedSkillFileContent { path: string; onDisk: string | null; store: string | null; }
// Epic 2c-2 — the daemon's npm "update available" status (GET /api/update-status). The banner shows ONLY
// when `packaged && updateAvailable`; a from-source daemon reports packaged:false → no banner ever.
export interface UpdateStatus {
  packaged: boolean;
  channel: "stable" | "beta";
  installed: string;
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: string | null;
}

/** `GET /api/mail/thunderbird` — the detected Thunderbird profile's accounts and folder paths (names only). */
export interface MailThunderbirdProfile {
  profileFound: boolean;
  accounts: Array<{ id: string; name: string; type: string; storeType: "mbox" | "maildir"; folders: string[] }>;
}

// One row of the agent mail send/draft ledger (card 20eee6b2, `GET /api/mail/send-events`). Human-only loopback
// REST; the body is never stored, so it cannot be listed. `outcome` is the daemon's MailSendOutcome code, shown
// as stored; `copy` is the Sent/Drafts copy outcome ("none" | "saved" | "failed:<code>").
export interface MailSendEventRow {
  id: string; ts: number; sessionId: string; profileId: string | null; connectionId: string; mode: "send" | "draft";
  recipients: string[]; subject: string; outcome: string; accepted: number | null; messageId: string | null;
  copy: string | null; finishedTs: number | null;
}

// The create/edit body of a `mail` connection (card 20eee6b2's POST /api/connections/mail and PUT
// /api/connections/:id/mail). The password is WRITE-ONLY: sent on create (required) and on edit (blank or
// omitted = keep), never returned by any read. `imapHost` null/blank = follow the SMTP host.
export interface MailConnectionBody {
  name?: string; host?: string; password?: string;
  smtpPort?: number; smtpSecurity?: "tls" | "starttls"; imapHost?: string | null; imapPort?: number; user?: string;
  fromAddress?: string; fromName?: string | null; saveSentCopy?: boolean; sentFolder?: string | null; draftsFolder?: string | null;
}

// The shared Loom-managed Python venv provisioning status (GET /api/python/provisioning). ONE venv backs
// every `documentConversion` rig, so this is a CAPABILITY-wide status, not per-profile. `failed` carries a
// classified `reason` + the captured ~4KB `errorTail` (the real proxy/SSL/resolver cause). Human-only
// loopback REST — the retry POST re-kicks provisioning off the daemon's event loop. See pty/host.ts +
// python/venv.ts in the daemon.
//
// Card cd9a78bc: the per-slug `/api/capabilities/:slug/provisioning` pair below serves this SAME shape
// (both are the daemon's one `CapabilityProvisionStatus`), so `CapabilityProvisioning`
// (lib/capabilityProvisioning.ts) is now the single type both readers share. The old local
// `PythonProvisioning`/`PythonProvisioningReason` pair is gone with the markitdown-only widget that was
// its only consumer — a separate narrow `reason` union here would wrongly imply the python-venv subset is
// all this shape can carry, when the generic route serves github-binary and npm-pinned codes too.

// Guided-onboarding workflow templates (onboarding C3 REST — GET /api/setup/templates). The human-only
// mirror of the agent-facing template_list tool: each bundled preset's name + one-line purpose + its
// agent→profile roster, plus a `boardSeed` summary (card count + title(s)) so the wizard's pre-apply
// Review screen can show exactly what will be seeded — the AUTHORITATIVE created counts still come from
// the apply response below (a template could seed a card whose title changes between list and apply, in
// theory; boardSeed here is a preview, not a guarantee). Each agent is bound to an existing bundled
// Profile by name; the wizard resolves that name against GET /api/profiles for the role sigil +
// browser/no-commit badges.
export interface SetupTemplate {
  name: string;
  description: string;
  agents: { name: string; profileName: string }[];
  boardSeed: { count: number; titles: string[] };
}
// The POST /api/setup/templates/apply result: the agents + starter board cards actually created in the
// target project (the authoritative counts the Done screen shows). Mirrors applyWorkflowTemplate's return.
export interface TemplateApplyResult {
  agents: Agent[]; tasks: Task[];
  /** Template agents not created because the project already had one with that name (kept as-is). */
  skipped?: { name: string; existingAgentId: string; promptDiffers: boolean; profileDiffers: boolean }[];
  /** Starter cards not seeded because a card with that title already existed. */
  skippedCards?: { title: string; existingTaskId: string }[];
}

// @decision 9ccedbee — every non-GET /api/* write (+ /ws/term) needs this token as
// `Authorization: Bearer <token>`, captured into localStorage. Under pnpm web's dev proxy the SPA is a
// DIFFERENT origin with its own localStorage — a token captured elsewhere is invisible here.
//
// Storage + the `?token=` capture moved to lib/loopbackCredential.ts (card 093981dd) so ONE module owns
// them; `getLoopbackToken` is re-exported below because Terminal.tsx/CompanionChat.tsx import it here.
// Card a1ec70a6: verifies before storing (async, like the gateway path below) — a crafted `?token=` link
// can no longer evict the working secret this browser holds; it reloads once after a GOOD one lands so
// requests that raced the capture reconnect with it.
void captureTokenFromUrl();
// Card 4cbbc343: the gateway token a browser needs behind a trusted reverse proxy — a SEPARATE param and storage key.
void captureGatewayTokenFromUrl(); // verifies before storing (async); a bad link never overwrites a working token

// Only the READ is re-exported. Card a1ec70a6: the writer is module-private in loopbackCredential.ts, so
// there is no longer any way to store the secret except through its verify-then-store chokepoint — a
// language-enforced version of the rule, rather than a convention a source scan has to police.
export { getLoopbackToken } from "./loopbackCredential";

function authHeaders(): Record<string, string> {
  // Card 4cbbc343: on a proxied (non-loopback) origin the credential is the gateway token, never the loopback secret.
  if (isRemoteOrigin()) return gatewayAuthHeaders();
  const token = getLoopbackToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}

/**
 * Every `fetch` in this file goes through here so the credential-lock signal has ONE chokepoint rather
 * than a hook repeated at each `if (!r.ok)` (nine of them, three of which read the body for their own
 * extra fields and so can't share a parse). The body is read off a `clone()`, leaving the caller's copy
 * untouched, and the whole check is fire-and-forget — it only ever flips a UI flag.
 *
 * @decision 093981dd — a new fetch wrapper in this file must call THIS, not the global `fetch`, or its
 * 401s leave the user with the daemon's unrunnable "see `loom open`" advice and no way to act on it.
 */
async function guardedFetch(url: string, init?: RequestInit): Promise<Response> {
  // Card 4cbbc343: on a proxied origin EVERY request (reads too) carries the gateway token; loopback is untouched.
  // Card 4729d007: an idempotent read refused by the remote rate limit waits and retries here, ONCE for the whole
  // app, instead of every query retrying instantly; exhausted retries throw RateLimitedError (an error, not data).
  const r = await fetchWithRateLimitBackoff(url, init, () => fetch(url, withGatewayAuth(init)));
  if (r.status === 401 || r.status === 429) {
    void r.clone().json()
      .then((j: { error?: string; code?: string }) => {
        if (r.status === 401 && isCredentialGuardFailure(401, j?.error ?? "")) noteCredentialLock("write");
        else if (isGatewayTokenRequired(r.status, j)) noteGatewayLock(); // its OWN banner, never the loopback one
      })
      .catch(() => { /* non-JSON 401 body — not the guard's shape, so not our signal */ });
  }
  return r;
}

// Code Review fix: `post`/`del`/`put` below used to throw a bare `${url} -> ${r.status}` on failure,
// never reading the server's `{ error }` body — so the loopback guard's actionable 401 message ("see
// `loom open` for how to obtain the local access credential") never reached the UI; every already-open
// tab that hits the guard for the first time just sees an opaque status code. Every write can now 401
// (the guard covers all of them, not a config subset), so this is no longer a rare edge case. Shared
// with `getErr`/`postErr`/`delErr`/`putErr`/`patch`'s own inline version of the same parse.
async function errorMessageFrom(url: string, r: Response): Promise<string> {
  return (await apiErrorFrom(url, r)).message;
}
/** Card a33bdfc0: the daemon's read of a session's unsent raw-terminal draft (`PtyHost.peekHumanDraft`). `text` is
 *  "" and `hash` null unless `exact`: the daemon shows only a draft it can read exactly. */
export interface HumanDraftPeek {
  harness: "claude" | "codex" | "shell" | "canned";
  present: boolean;
  units: number;
  exact: boolean;
  text: string;
  images: number;
  hash: string | null;
  /** Why a present draft is not `exact` (null when exact or absent): an untracked key or character, or a discard
   *  that stopped part-way because the human typed or a prompt appeared. */
  inexactReason: "untracked-input" | "typed-during-clear" | "prompt-during-clear" | "unverified-after-clear" | null;
  /** Card 8eb004fb, only on a present draft that is NOT exact: the composer as the terminal screen shows it (never the
   *  keystroke tracker's guess). `text` is "" when not `readable`. `hash` is what a screen discard sends back. */
  screen?: { readable: boolean; text: string; rows: number; empty: boolean; hash: string;
    /** Why the composer is unreadable. `no-prompt` / `no-frame` = claude's input box is not on screen (a dialog): no discard is offered. */
    reason?: string;
    /** The ring has rolled, so a missing input box means "could not verify", not "a dialog is up". */
    rolled?: boolean };
  /** A Ctrl-U discard has been written and its screen check has not finished yet. */
  clearing?: boolean;
}

/** An Error that keeps the server's structured JSON body, so a caller can key on a field (e.g. `stillOnScreen`) instead of prose. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly body: Record<string, unknown> | null) { super(message); }
}
async function apiErrorFrom(url: string, r: Response): Promise<ApiError> {
  let msg = `${url} -> ${r.status}`;
  let body: Record<string, unknown> | null = null;
  try { body = (await r.json()) as Record<string, unknown>; if (typeof body?.error === "string" && body.error) msg = body.error; } catch { /* non-JSON body */ }
  return new ApiError(msg, r.status, body);
}

// The optional `signal` on `get`/`getOrNull`/`getErr` is react-query's per-query AbortSignal: it aborts the
// request AND the 429 backoff sleep, and an abort rejects with an AbortError (react-query treats that as a
// cancelled query, never a rendered error). Passed explicitly per call — never via ambient module state.
const sig = (signal?: AbortSignal): RequestInit | undefined => (signal ? { signal } : undefined);

async function get<T>(url: string, signal?: AbortSignal): Promise<T> {
  const r = await guardedFetch(url, sig(signal));
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json() as Promise<T>;
}
// GET that resolves to `null` on an EXPECTED 404 (not found) instead of throwing — for a by-id lookup a
// caller probes optimistically (e.g. "is this id archived?") and treats absence as a normal outcome, not
// a query error.
async function getOrNull<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  const r = await guardedFetch(url, sig(signal));
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json() as Promise<T>;
}
// GET that surfaces the server's JSON `{ error }` body as the thrown message — for the audit diff
// reader, whose EXPECTED 400 ("no predecessor — pass an explicit 'b'") carries a reason the replay
// panel shows verbatim instead of an opaque "-> 400".
async function getErr<T>(url: string, signal?: AbortSignal): Promise<T> {
  const r = await guardedFetch(url, sig(signal));
  if (!r.ok) {
    let msg = `${url} -> ${r.status}`;
    try { const j = (await r.json()) as { error?: string }; if (j?.error) msg = j.error; } catch { /* non-JSON */ }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}
async function post<T>(url: string, body?: unknown): Promise<T> {
  // Only declare a JSON content-type when we actually send a body — Fastify's JSON parser rejects an
  // EMPTY body under content-type: application/json with 400 FST_ERR_CTP_EMPTY_JSON_BODY, which would
  // silently fail every no-body POST (resumeSession, no-role startSession). No body → no header.
  const r = await guardedFetch(url, {
    method: "POST",
    headers: body === undefined ? authHeaders() : { "content-type": "application/json", ...authHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw await apiErrorFrom(url, r);
  return r.json() as Promise<T>;
}
async function del<T>(url: string): Promise<T> {
  const r = await guardedFetch(url, { method: "DELETE", headers: authHeaders() });
  if (!r.ok) throw new Error(await errorMessageFrom(url, r));
  return r.json() as Promise<T>;
}
async function put<T>(url: string, body: unknown): Promise<T> {
  const r = await guardedFetch(url, { method: "PUT", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(await errorMessageFrom(url, r));
  return r.json() as Promise<T>;
}
// POST/DELETE that surface the server's JSON `{ error }` body as the thrown message — for the archive
// surfaces, where an EXPECTED 400 (live group / not archived) carries a reason the UI shows verbatim.
async function postErr<T>(url: string, body?: unknown): Promise<T> {
  const r = await guardedFetch(url, {
    method: "POST",
    headers: body === undefined ? authHeaders() : { "content-type": "application/json", ...authHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) {
    let msg = `${url} -> ${r.status}`;
    try { const j = (await r.json()) as { error?: string }; if (j?.error) msg = j.error; } catch { /* non-JSON */ }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}
async function delErr<T>(url: string): Promise<T> {
  const r = await guardedFetch(url, { method: "DELETE", headers: authHeaders() });
  if (!r.ok) {
    let msg = `${url} -> ${r.status}`;
    try { const j = (await r.json()) as { error?: string }; if (j?.error) msg = j.error; } catch { /* non-JSON */ }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}

// PUT that surfaces the server's JSON `{ error }` body as the thrown message — for the preset-prompts
// edit surface, whose label/prompt validation 400s ({ error }) the inline editor shows verbatim.
async function putErr<T>(url: string, body: unknown): Promise<T> {
  const r = await guardedFetch(url, { method: "PUT", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(body) });
  if (!r.ok) {
    let msg = `${url} -> ${r.status}`;
    try { const j = (await r.json()) as { error?: string }; if (j?.error) msg = j.error; } catch { /* non-JSON */ }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}

async function patchErr<T>(url: string, body: unknown): Promise<T> {
  const r = await guardedFetch(url, { method: "PATCH", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(body) });
  if (!r.ok) {
    let msg = `${url} -> ${r.status}`;
    try { const j = (await r.json()) as { error?: string }; if (j?.error) msg = j.error; } catch { /* non-JSON */ }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}

// Card 77986602 — the merge-quarantine routes live under /internal/*, which the daemon guards DEFAULT-DENY:
// a GET needs the loopback bearer too (an ordinary `get` sends none). A refusal there is often a plain-text
// body ("forbidden"), so the thrown error keeps the status and the raw body text rather than only `{error}`.
export class InternalRouteError extends Error {
  constructor(message: string, readonly status: number, readonly bodyText: string) { super(message); }
}
async function internalCall<T>(url: string, init: { method: "GET" | "POST"; body?: unknown; signal?: AbortSignal }): Promise<T> {
  const r = await guardedFetch(url, {
    method: init.method,
    headers: init.body === undefined ? authHeaders() : { "content-type": "application/json", ...authHeaders() },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    ...(init.signal ? { signal: init.signal } : null),
  });
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    let msg = text.trim() || `${url} -> ${r.status}`;
    try { const j = JSON.parse(text) as { error?: string }; if (j?.error) msg = j.error; } catch { /* plain-text body */ }
    throw new InternalRouteError(msg, r.status, text.trim());
  }
  return r.json() as Promise<T>;
}

// Card 0e742b2a — compute-host view types (mirror daemon/src/hosts/store.ts HostView + doctor.ts DoctorReport).
export interface ComputeHostView {
  id: string; name: string; kind: "ssh"; connectionId: string; osFamily: "linux" | "macos"; lanes: number; ramFloorMb: number;
  workDir: string | null; pathPrefix: string | null; address: string; port: number; user: string; hostKeyFingerprint: string;
}
export interface HostDoctorCheck { id: string; status: "PASS" | "WARN" | "FAIL"; message: string; fix?: string }
export interface HostDoctorReport { hostId: string; ok: boolean; checks: HostDoctorCheck[] }
export type ProjectHostRole = "extra-leg" | "offload" | "jobs";
export interface ProjectHostSetting { projectId: string; hostId: string; role: ProjectHostRole; required: boolean }
// Card 652104d7 — a host's named job (mirror daemon/src/hosts/types.ts HostJobRow / JobArgSpec). Human-only REST.
export interface HostJobArgSpec { name: string; min: number; max: number; default: number | null }
export interface HostJobView {
  id: string; hostId: string; name: string; description: string; command: string; args: HostJobArgSpec[]; timeoutSec: number;
  createdAt: string; updatedAt: string;
}

// One live worktree session blocking a repoPath rebind (the daemon's shared rebind guard). Surfaced
// in the Settings UI so the user can name + stop them before retrying.
// Round 2 (Code Review 70d926b8): a manager session named here (4b2e0146's checkRepoRebind gate 2) has
// no worktree at all — `worktreePath: null`, matching the server's own RebindCheck type (projects/rebind.ts).
export interface LiveWorktreeSession { sessionId: string; branch: string | null; worktreePath: string | null; }
// An Error from a project PATCH that, on the live-worktree rebind refusal, also carries the named
// liveSessions[] the daemon returned alongside `{ error }` — so the UI lists them, not just the message.
export interface ProjectPatchError extends Error { liveSessions?: LiveWorktreeSession[]; }

// A successful project PATCH/project_update, PLUS the rename/repoPath-change stale-prompt lint (card
// 0597e092) — ADDITIVE on the stored Project shape, never persisted on it. Always present, possibly [].
export type ProjectPatchResult = Project & { staleStartupPrompts: StalePromptWarning[] };

// PATCH /api/projects/:id (the human STRUCTURAL path — name / vaultPath / repoPath rebind). Surfaces the
// server's `{ error }` body verbatim (non-repo / non-empty validation) AND attaches the live-worktree
// refusal's `liveSessions[]` to the thrown Error so the rebind UI can list the sessions to stop.
async function patchProject(url: string, body: unknown): Promise<ProjectPatchResult> {
  const r = await guardedFetch(url, { method: "PATCH", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(body) });
  if (!r.ok) {
    let msg = `${url} -> ${r.status}`;
    let liveSessions: LiveWorktreeSession[] | undefined;
    try {
      const j = (await r.json()) as { error?: string; liveSessions?: LiveWorktreeSession[] };
      if (j?.error) msg = j.error;
      if (Array.isArray(j?.liveSessions)) liveSessions = j.liveSessions;
    } catch { /* non-JSON body */ }
    const e = new Error(msg) as ProjectPatchError;
    if (liveSessions) e.liveSessions = liveSessions;
    throw e;
  }
  return r.json() as Promise<ProjectPatchResult>;
}

// An Error from a task title/body write (POST /api/tasks/:id) that ALSO carries the server's structured
// 409 conflict body (card 0b36702e) — `conflict:true` + `current` (the task as it stands right now,
// full body included) — so the board drawer can render "this card changed while you had it open" and
// offer reload/overwrite-anyway instead of a bare thrown-string error. Absent (both fields undefined) on
// any other failure (a 400 validation error, a 404, a plain network failure) — check `conflict` before
// trusting `current`.
export interface TaskUpdateConflictError extends Error { conflict?: true; current?: Task; }

/**
 * The POST /api/tasks/:id request body. `parentId` (card 1ae4f88c) is declared HERE rather than read off
 * `Task`, because the field is added to the shared type by the daemon-side card (3df86c87) on its own
 * branch — the write path compiles either way, and a caller that doesn't touch parentage sends a body
 * byte-identical to before. null CLEARS the parent.
 */
export type TaskUpdatePatch =
  Partial<Pick<Task, "title" | "body" | "columnKey" | "position" | "priority" | "held" | "deferred" | "repoKey">>
  & { parentId?: string | null; baseVersion?: number }
  // The four relation kinds this card can write about itself (card 03d9db6e). Declared here for the same
  // reason as `parentId` above, and each is a WHOLE-SET REPLACE of that kind — so a caller must omit an
  // untouched kind entirely rather than echoing it back. `discoveredFrom` is single-valued (null clears).
  // `discoveries` is absent on purpose: it is the inverse of another card's `discoveredFrom`, so no field
  // on this card's body can change it.
  & { blockedBy?: string[]; blocks?: string[]; related?: string[]; discoveredFrom?: string | null };

// POST /api/tasks/:id — see api.updateTask's own doc for the `baseVersion` contract. Mirrors postErr's
// verbatim-`{error}`-surfacing convention, PLUS lifts `conflict`/`current` onto the thrown Error (same
// pattern as patchProject's `liveSessions` above) so a 409 carries the fresh task, not just a message.
async function updateTaskReq(id: string, patch: TaskUpdatePatch): Promise<{ ok: boolean }> {
  const r = await guardedFetch(`/api/tasks/${id}`, { method: "POST", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(patch) });
  if (!r.ok) {
    let msg = `/api/tasks/${id} -> ${r.status}`;
    let conflict: true | undefined;
    let current: Task | undefined;
    try {
      const j = (await r.json()) as { error?: string; conflict?: true; current?: Task };
      if (j?.error) msg = j.error;
      if (j?.conflict) conflict = true;
      if (j?.current) current = j.current;
    } catch { /* non-JSON body */ }
    const e = new Error(msg) as TaskUpdateConflictError;
    if (conflict) e.conflict = conflict;
    if (current) e.current = current;
    throw e;
  }
  return r.json() as Promise<{ ok: boolean }>;
}

// PATCH that surfaces the server's JSON `{ error }` body as the thrown message — the config schema is
// strict zod, so a rejected override comes back 400 with a readable reason the Settings UI shows verbatim.
async function patch<T>(url: string, body: unknown): Promise<T> {
  const r = await guardedFetch(url, { method: "PATCH", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(body) });
  if (!r.ok) {
    let msg = `${url} -> ${r.status}`;
    try { const j = (await r.json()) as { error?: string }; if (j?.error) msg = j.error; } catch { /* non-JSON body */ }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}

// An Error from the companion PROVISION POST that also carries the HTTP status, so the create UI can tell
// the single-companion 409 precondition (surfaced as a calm "you already have one" — see lib/companion.ts
// › provisionErrorMessage) apart from a genuine failure, rather than rendering the raw server string.
export interface CompanionProvisionError extends Error { status?: number; }

// POST /api/companion/provision — the simple, in-app-first create. A bare `{ name }` provisions a working
// IN-APP-ONLY companion (no session id, no bot token, no external config) and returns the MASKED companion.
// Surfaces the server's `{ error }` verbatim AND attaches the status (409 = single-companion guard) so the
// create flow can render a friendly, non-alarming message instead of a raw error.
async function provisionCompanionReq(body: { name?: string }): Promise<CompanionConfigMasked> {
  const r = await guardedFetch("/api/companion/provision", {
    method: "POST", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(body),
  });
  if (!r.ok) {
    let msg = `/api/companion/provision -> ${r.status}`;
    try { const j = (await r.json()) as { error?: string }; if (j?.error) msg = j.error; } catch { /* non-JSON */ }
    const e = new Error(msg) as CompanionProvisionError;
    e.status = r.status;
    throw e;
  }
  return r.json() as Promise<CompanionConfigMasked>;
}

// The ONE place the inbox-attachment route path is spelled (epic 7d1d66ab) — a module-level function, not
// an `api.questionAttachmentUrl(…)` self-reference from inside the object literal below, which would make
// `api` implicitly `any` (TS cannot infer a type that references itself in its own initializer).
function questionAttachmentPath(questionId: string, attachmentId: string): string {
  return `/api/questions/${encodeURIComponent(questionId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export const api = {
  projects: (signal?: AbortSignal) => get<Project[]>("/api/projects", signal),
  // Platform Manager P6 — discover the reserved "Loom Platform" home (hidden from the ordinary picker)
  // + its seeded agents (the Lead + Auditor), for the dedicated Platform section. READ-ONLY discovery;
  // spawn/stop/schedule reuse the existing startSession / stopSession / createSchedule routes below.
  // liveSessions: each platform agent's currently-LIVE sessions (live-over-recency — see server.ts), so a
  // spawn decision can see an existing live Lead/Auditor before minting a second. role is the singleton key.
  // Card 8d82be67: this route is ALWAYS 200 — `project: null` (no dev home on this install) replaced the
  // old 404, so every one of its 4 consumers (Platform.tsx/Projects.tsx/Skills.tsx/MissionControl.tsx)
  // keeps working off the SAME `!!data?.project` / optional-chained `.project?.id` check unchanged.
  platformHome: (signal?: AbortSignal) => get<{
    project: Project | null;
    agents: Agent[];
    liveSessions: { id: string; agentId: string; role: SessionRole | null; processState: string; busy: boolean; createdAt: string; lastActivity: string }[];
    // Optional — unlike setupHome below, this route doesn't send it (always undefined in practice); kept
    // on this type only so PlatformView's shared union access type-checks without a cast.
    resolvedLead?: { agentId: string | null; role: "platform" | "setup" | null };
    seededAgentIds?: { workspaceAuditor: string | null; companion: string | null };
  }>("/api/platform/home", signal),
  // Setup Assistant E1-7 — discover the reserved "Getting Started" home (hidden from the ordinary
  // picker, like the Platform home) + its Setup Assistant agent(s), for the dedicated Setup page.
  // MIRRORS platformHome but NAME-SCOPED server-side to the SETUP home. READ-ONLY discovery; spawn =
  // startSession(role "setup") below. liveSessions surfaces an already-live setup session so the page
  // attaches/reuses it instead of minting a second (startSetup is a server-side singleton regardless).
  // `resolvedLead` (card b2b69ec8): the daemon's OWN authority (`resolveHomeLeadAgent`) for which agent
  // is the home's operator + which spawn role it would actually run under — the web consumes this
  // directly instead of re-deriving "the Lead" by list order/name, which can disagree with the server
  // when a second human-bound platform agent exists. Both null when no operator agent resolves (e.g. a
  // dev install's "View as: End-user" preview).
  setupHome: (signal?: AbortSignal) => get<{
    project: Project;
    agents: Agent[];
    liveSessions: { id: string; agentId: string; role: SessionRole | null; processState: string; busy: boolean; createdAt: string; lastActivity: string }[];
    resolvedLead: { agentId: string | null; role: "platform" | "setup" | null };
    // Card de790214: ids of the seeded standing agents (the daemon's id markers), null when unstamped.
    seededAgentIds: { workspaceAuditor: string | null; companion: string | null };
  }>("/api/setup/home", signal),
  // --- Guided onboarding & templates (onboarding C3/C5). HUMAN-only loopback REST mirror of the
  // agent-facing template_list/template_apply MCP tools — the setup wizard consumes these directly.
  // `setupTemplates` lists the bundled workflow presets (name + purpose + agent→profile roster);
  // `applyTemplate` stands up a template's agents + starter card into an ALREADY-EXISTING project and
  // returns the created agents/tasks. applyTemplate surfaces the server's `{ error }` body verbatim (an
  // unknown template / elevated-role guard 400s) via postErr, so the wizard shows the reason inline. ---
  setupTemplates: (signal?: AbortSignal) => get<SetupTemplate[]>("/api/setup/templates", signal),
  applyTemplate: (projectId: string, templateName: string) =>
    postErr<TemplateApplyResult>("/api/setup/templates/apply", { projectId, templateName }),
  // `referenceRepos` (optional) binds read-only sibling repos at creation — each validated absolute +
  // isGitRepo server-side; a bad entry 400s with a reason. postErr (not post) surfaces that `{ error }`
  // body verbatim so the wizard/creation UI can show it inline instead of a bare `-> 400`.
  // `repos` (optional) binds the WRITABLE multi-repo registry (multi-repo epic 49136451) — the
  // counterpart to the read-only `referenceRepos` above. Each entry carries its own `gateCommand`, so
  // this is the SAME host-RCE trust class as repoPath/gateCommand: HUMAN REST only, never an agent MCP
  // path. Validated server-side by `validateRepoRegistry`, which 400s naming the FIRST offending entry.
  createProject: (b: { name: string; repoPath: string; vaultPath: string; referenceRepos?: string[]; repos?: RepoRegistryEntry[] }) =>
    postErr<Project>("/api/projects", b),
  // The wizard's "Create new" mode: init a BRAND-NEW project dir under Loom's sanctioned workspace base
  // (confined + traversal-rejected server-side — see setup/bootstrap.ts) instead of registering a
  // user-typed path. kind "git" (default) `git init`s it; kind "vault" leaves a plain notes folder.
  // `referenceRepos` binds read-only sibling repos (same absolute + isGitRepo validation as POST
  // /api/projects). postErr surfaces the confinement/traversal-rejection/ref-repo `{ error }` verbatim.
  projectInit: (b: { name: string; kind?: "git" | "vault"; referenceRepos?: string[]; repos?: RepoRegistryEntry[] }) =>
    postErr<Project & { identityWarning?: string }>("/api/setup/project-init", b),
  // --- HUMAN-only project/agent management (rename / archive / restore / PERMANENT delete + agent
  // delete). DESTRUCTIVE, loopback-only — there is NO agent MCP path to any of these (same posture as
  // session archive/delete + gateCommand). All surface the server's `{ error }` body verbatim (via
  // *Err) so the reserved-home + live-session ("stop the fleet first") guards show inline. ---
  // STRUCTURAL edit (name / vaultPath / repoPath rebind) — distinct from updateProjectConfig (the
  // validated machine config). A repoPath rebind goes through the daemon's shared guard (isGitRepo +
  // live-worktree refusal); patchProject surfaces both the `{ error }` reason AND the named liveSessions[].
  updateProject: (id: string, body: { name?: string; vaultPath?: string; repoPath?: string; referenceRepos?: string[]; repos?: RepoRegistryEntry[] }) =>
    patchProject(`/api/projects/${id}`, body),
  // Soft-archive (reversible "delete"). 400s on the reserved home or a live fleet (surfaced via delErr).
  archiveProject: (id: string) => delErr<{ ok: boolean }>(`/api/projects/${id}`),
  // Soft-archived projects (the "Archived" section) → restore / permanent-delete.
  archivedProjects: (signal?: AbortSignal) => get<Project[]>("/api/projects/archived", signal),
  restoreProject: (id: string) => postErr<Project>(`/api/projects/${id}/restore`),
  // IRREVERSIBLE cascade (agents/sessions/tasks/schedules/keys/runs + on-disk snapshots) — distinct from
  // the bare archive. The strong type-the-name confirm is the web's job; the server just runs the guards.
  deleteProjectPermanent: (id: string) =>
    delErr<{ ok: boolean; deleted: { project: string; sessions: number } }>(`/api/projects/${id}/permanent`),
  // PURGE of an ARCHIVED project: the preview names what goes (per-kind counts), the purge takes a DB backup
  // first and refuses a live / reserved / non-archived project server-side. HUMAN-only, no MCP twin.
  projectPurgePreview: (id: string, signal?: AbortSignal) =>
    getErr<{ project: { id: string; name: string }; items: Array<{ kind: string; count: number }>; backupDir: string }>(`/api/projects/${id}/purge-preview`, signal),
  purgeProject: (id: string, confirmName: string) =>
    postErr<{ ok: boolean; backup: string }>(`/api/projects/${id}/purge`, { confirmName }),
  // Permanently delete an agent (cascade its sessions). 400s while any of its sessions is live.
  deleteAgent: (id: string) => delErr<{ ok: boolean; deleted: { agent: string; sessions: number } }>(`/api/agents/${id}`),
  // --- Project config override (the human/REST path: full schema, gateCommand editable). The list
  // endpoint already carries each project's stored override, so `projectConfig` reads it from there
  // (no single-project GET exists); `updateProjectConfig` PATCHes the replacement override and returns
  // the updated Project. The PATCH validator is strict zod — an invalid override 400s with a reason. ---
  projectConfig: (id: string, signal?: AbortSignal) =>
    get<Project[]>("/api/projects", signal).then((ps) => {
      const p = ps.find((x) => x.id === id);
      if (!p) throw new Error("project not found");
      return p.config;
    }),
  // The route deep-merges `config` onto the stored override by default (card 546034fa) — `unset`
  // (dot-paths, e.g. "orchestration.gateCommand") is how a caller expresses a DELETE the merge itself
  // cannot: an omitted key now means "leave it alone", not "clear it". See Settings.tsx's buildOverride.
  updateProjectConfig: (id: string, config: ProjectConfigOverride, unset?: string[]) =>
    patch<Project>(`/api/projects/${id}/config`, unset?.length ? { config, unset } : { config }),
  // --- Merge-gate CADENCE state (card 00664e74; daemon side 6f13746c). The live counter behind the
  // Overview gate strip + the Settings cadence panel. `getOrNull` deliberately: a daemon older than
  // 6f13746c has no such route, and a 404 there means "this daemon does not have the feature", which the
  // UI degrades by hiding the strip — NOT an error to surface. Cadence and interval themselves are WRITTEN
  // through updateProjectConfig above (the existing human-only config PATCH), never through these. ---
  // `repoKey` selects one entry of the project's repo REGISTRY; omitted = the project's PRIMARY repo.
  mergeGateStatus: (projectId: string, repoKey?: string | null, signal?: AbortSignal) =>
    getOrNull<MergeGateStatus>(`/api/projects/${projectId}/merge-gate/status${repoKey ? `?repoKey=${encodeURIComponent(repoKey)}` : ""}`, signal),
  // "Gate the next merge" — sets gateOwed, so the next landing runs the real gate whatever the cadence.
  // Human-only loopback REST (no agent MCP path), same trust posture as the config writers above.
  gateNextMerge: (projectId: string, repoKey?: string | null) =>
    postErr<{ ok: boolean }>(`/api/projects/${projectId}/merge-gate/gate-next${repoKey ? `?repoKey=${encodeURIComponent(repoKey)}` : ""}`),
  // --- Daemon-global platform tuning (HUMAN-only; NOT project-scoped — one shared daemon). GET returns
  // the stored override + the RESOLVED effective platform group (for the "effective:" hints); update
  // PATCHes the replacement override under `{ config }`. The validator is strict zod with §bounds — an
  // out-of-range value 400s with a reason the Global section shows verbatim (same as projectConfig). ---
  // `resolved.remoteAccess` (the daemon-global bind posture) rides along on this same GET — see
  // gateway/server.ts's handler, which merges it onto the resolved `platform` group in one response.
  getPlatformConfig: (signal?: AbortSignal) =>
    get<{ override: PlatformConfigOverride; resolved: PlatformConfig & { remoteAccess: RemoteAccessConfig } }>("/api/platform/config", signal),
  // `config` is a `PlatformConfigPatch` (not a plain `PlatformConfigOverride`): the clearable top-level
  // keys (the tri-state toggles + maxConcurrentGates + the ms-keyed rateLimit/watchers/timeouts groups)
  // accept an explicit `null` as the clear-to-inherit sentinel — see GlobalConfigForm's buildGlobalOverride.
  // Card ba9ccd75 widened this ONE LEVEL DOWN too: a field NESTED inside a submitted rateLimit/watchers/
  // timeouts object is ALSO individually nullable (its own per-field clear), and the PATCH handler now
  // deep-merges those 3 groups field by field instead of replacing the group wholesale — an omitted
  // nested field means "leave alone", not "delete", matching the top-level omitted-key contract.
  updatePlatformConfig: (config: PlatformConfigPatch) =>
    patch<{ ok: boolean; override: PlatformConfigOverride }>("/api/platform/config", { config }),
  // Harness drain status (card 3d8edea5) — a DERIVED read of which live sessions still run a harness a
  // spawn made right now would not pick. There is no stored drain state and no write surface: this is a
  // status readout, so a GET is the whole API. `projectId` narrows to one project (404 for an unknown
  // id); omitted = the whole fleet.
  harnessDrain: (projectId?: string, signal?: AbortSignal) =>
    get<HarnessDrainStatus>(projectId ? `/api/harness/drain?projectId=${encodeURIComponent(projectId)}` : "/api/harness/drain", signal),
  // Remote Control (card 3345bc27): the project's own value, the agents that override it, and the user-level
  // value for display. Written through updateProjectConfig / updateAgent, never here.
  remoteControl: (projectId: string, signal?: AbortSignal) =>
    getErr<ProjectRemoteControlView>(`/api/projects/${projectId}/remote-control`, signal),
  agents: (projectId: string, signal?: AbortSignal) => get<Agent[]>(`/api/projects/${projectId}/agents`, signal),
  // Every agent across every project, enriched with its project name — ONE round-trip in place of the
  // client N+1 (api.projects() + Promise.all(projects.map(p => api.agents(p.id)))) that Schedules/
  // Settings/EventTriggers each used to run independently to build a "Project / Agent" label map.
  allAgents: (signal?: AbortSignal) => get<AgentListItem[]>("/api/agents", signal),
  createAgent: (projectId: string, b: { name: string; startupPrompt?: string }) =>
    post<Agent>(`/api/projects/${projectId}/agents`, b),
  // `endpoint` flags an agent as API-exposable (Agent Runs R1) — only an endpoint=true agent may be put
  // on a key's allowlist. `connections`/`capabilities` (card caca806c) are the agent-level credential
  // grant — ids only, never a secret. Both are the SAME HUMAN-only trust-boundary surface (no agent MCP
  // path); all reuse this one route. A refusal (cross-project grant, oauth2/ssh binding, reserved slug)
  // surfaces its server-side `{error}` text verbatim via `post`'s own throw.
  updateAgent: (id: string, patch: { name?: string; startupPrompt?: string; profileId?: string | null; endpoint?: boolean; connections?: string[]; capabilities?: CapabilityGrant[]; remoteControl?: RemoteControlSetting }) =>
    post<Agent>(`/api/agents/${id}`, patch),
  // Atomic server-side ADD-ONE of a connection grant (human REST; same refusals as updateAgent). Never
  // replaces the list, so a grant landed concurrently elsewhere is not lost.
  addAgentConnection: (id: string, connectionId: string) =>
    post<Agent & { added: boolean }>(`/api/agents/${id}/connections`, { connectionId }),
  tasks: (projectId: string, signal?: AbortSignal) => get<Task[]>(`/api/projects/${projectId}/tasks`, signal),
  // Memory — the read-only per-project project_memory list (pinned first, then most-recently-updated).
  // Full entries incl. the note `text`, so client-side search (title+key+content) + the note-detail
  // body render off this one read. Human-only; there is deliberately no write/forget counterpart. Each
  // row also carries `backlinks` (card d371a9bf) — structured `{keys, totalFound}`, resolved server-side.
  projectMemory: (projectId: string, signal?: AbortSignal) => get<ProjectMemoryEntryWithBacklinks[]>(`/api/projects/${projectId}/memory`, signal),
  // `repoKey` (multi-repo epic 49136451) routes the card at a NON-primary registered repo; omitted /
  // null = the project's primary repo. postErr so the server's `resolveRepoKeyOrError` 400 (which names
  // the registered keys) surfaces verbatim instead of a bare `-> 400`.
  // `parentId` (card 92259dac) files the new card as a child; the route plans it through the same
  // structure validator as an edit, so a depth or cross-board refusal comes back as the 400 text.
  createTask: (projectId: string, b: { title: string; body?: string; columnKey?: string; priority?: Task["priority"]; repoKey?: string | null; parentId?: string }) =>
    postErr<Task>(`/api/projects/${projectId}/tasks`, b),
  sessions: (agentId: string, signal?: AbortSignal) => get<Session[]>(`/api/agents/${agentId}/sessions`, signal),
  // role omitted/undefined = auto (the agent's profile role applies, server-side); "manager"/"platform"
  // = explicit role; "auditor" = the read-and-file-only Platform Auditor (P5; locked role server-side);
  // "setup" = the ungated, user-facing Setup Assistant (singleton, reused server-side — startSetup);
  // "workspace-auditor" = the de-privileged end-user Workspace Auditor (B5; locked role server-side,
  // CREATE-ONLY — each Review spawns a fresh run); "plain" = force-plain (role-null session).
  // `confirmAdditional` is the explicit human OK for a Platform Lead start while another Lead is already live
  // (the daemon refuses it with a 409 otherwise). `origin:"ui"` marks the spawn as a UI click for the audit event.
  startSession: (agentId: string, role?: "manager" | "platform" | "auditor" | "setup" | "workspace-auditor" | "plain", opts?: { confirmAdditional?: boolean }) =>
    post<Session>(`/api/agents/${agentId}/sessions`, role ? { role, origin: "ui", ...(opts?.confirmAdditional ? { confirmAdditional: true } : {}) } : undefined),
  resumeSession: (id: string) => post<Session>(`/api/sessions/${id}/resume`),
  forkSession: (id: string) => post<Session>(`/api/sessions/${id}/fork`),
  sendInput: (id: string, text: string) =>
    post<{ delivered: boolean; position?: number }>(`/api/sessions/${id}/input`, { text }),
  // One-click graceful wrap-up (HUMAN-only; non-worker only — mirrors stop/input, no agent MCP surface):
  // injects a /loom-session-end + end_me turn so the session logs progress, stays resumable, then self-stops.
  endSession: (id: string) =>
    post<{ delivered: boolean; position?: number }>(`/api/sessions/${id}/end`),
  stopSession: (id: string, mode: "graceful" | "hard") =>
    post<{ ok: boolean }>(`/api/sessions/${id}/stop`, { mode }),
  // Re-pin a live session's frozen connection/capability grants from its agent's CURRENT grants (HUMAN-only
  // REST, Tier 0, no agent MCP surface). Row-write only — it never restarts the session. The drift read is
  // the counts-only dry-run of the same resolution (it carries no ids), so the badge cannot disagree with it.
  sessionGrantDrift: (id: string, signal?: AbortSignal) => get<SessionGrantDrift>(`/api/sessions/${id}/grant-drift`, signal),
  repinSessionGrants: (id: string) =>
    post<{ sessionId: string; session: Session; diff: Record<string, { old: unknown; new: unknown }> }>(`/api/sessions/${id}/repin-grants`),
  // Manual per-session rate-limit override + retry-now (HUMAN-only; mirrors stop — no agent MCP
  // surface). Clears the park + episode deadline, drops the global usage latch, and re-submits the
  // held turn if the session is live; returns the updated session (rateLimitedUntil now null).
  // Human-only: resume a session held on an unrecognized on-screen prompt once the human resolved it (card 20ff76de).
  releaseModalHold: (id: string, force = false) => post<{ released: boolean }>(`/api/sessions/${id}/modal-hold/release`, force ? { force: true } : undefined),
  clearSessionRateLimit: (id: string) => post<Session>(`/api/sessions/${id}/rate-limit/clear`),
  allSessions: (signal?: AbortSignal) => get<SessionListItem[]>("/api/sessions", signal),

  // --- Per-project session Archive (HUMAN-only; mirrors stop/fork — no agent MCP surface). Archiving
  // is now AUTOMATIC on session exit (the manual archive endpoint was removed), so there is no
  // archiveSession client. restore brings one back to the rail (view-only if dead); deleteArchived is
  // permanent (row(s) + snapshot). archivedSessions feeds the Archive tab — PAGINATED (default/max page
  // size live server-side; a list-rendering page grows `limit` for its own "Load more"), returning
  // `{items, total}` rather than the full per-project archived set. Optional `q` (card b9161ad2) filters
  // server-side (id/agent/role/task/branch) BEFORE the limit/offset apply, so a search reaches the FULL
  // archived set rather than only whatever's already been "load more"'d — Archive.tsx sends its debounced
  // search text here instead of filtering the loaded pages itself. ---
  archivedSessions: (projectId: string, opts?: { limit?: number; offset?: number; q?: string }, signal?: AbortSignal) =>
    get<ArchivedSessionsPage>(`/api/projects/${projectId}/archive?limit=${opts?.limit ?? 100}&offset=${opts?.offset ?? 0}${opts?.q ? `&q=${encodeURIComponent(opts.q)}` : ""}`, signal),
  // Cross-project (god-eye) archive: archived sessions across ALL projects, each enriched with
  // projectId/projectName + snapshotExists — feeds the grouped Project → Agent Archive page + Mission
  // Control/Overview/RunHistory's history views. PAGINATED, same `{items, total}` shape as above.
  // Optional `role` scopes the page server-side to one SessionRole (e.g. "manager") BEFORE the
  // limit/offset apply, so a role-scoped caller's page budget isn't diluted by unrelated rows. Optional
  // `q` is the same server-side search as archivedSessions above (plus project name, since this spans
  // projects), also applied before limit/offset.
  allArchivedSessions: (opts?: { limit?: number; offset?: number; role?: string; q?: string }, signal?: AbortSignal) =>
    get<ArchivedSessionsPage>(`/api/archived-sessions?limit=${opts?.limit ?? 100}&offset=${opts?.offset ?? 0}${opts?.role ? `&role=${opts.role}` : ""}${opts?.q ? `&q=${encodeURIComponent(opts.q)}` : ""}`, signal),
  // A single archived session BY ID, cross-project — for a by-id consumer (SessionView resolving a
  // deep-linked/attention-queue session) that must not depend on that session still being on the FIRST
  // page of the bounded list above. Resolves to `null` (not a thrown error) on the expected 404 — "not
  // archived (or never existed)" is a normal outcome for a caller that's still also checking the live feed.
  archivedSessionById: (id: string, signal?: AbortSignal) => getOrNull<ArchivedSessionListItem>(`/api/archived-sessions/${id}`, signal),
  restoreSession: (id: string) => postErr<{ restored: string }>(`/api/sessions/${id}/restore`),
  deleteArchivedSession: (id: string) => delErr<{ deleted: string[] }>(`/api/sessions/${id}/archive`),
  vaultTree: (projectId: string, signal?: AbortSignal) => get<VaultEntry[]>(`/api/projects/${projectId}/vault`, signal),
  // `getErr`, not `get`: the Vault page RENDERS this failure (card 4bd4e4a6 — a note an agent renamed
  // out from under the viewer 404s), and the daemon's own `{ error: "file not found" }` says far more to
  // the reader than an opaque `… -> 404`. The echoed `path` is load-bearing too — it is what lets the
  // page prove a loaded body belongs to the file currently selected.
  vaultFile: (projectId: string, path: string, signal?: AbortSignal) =>
    getErr<{ path: string; content: string }>(`/api/projects/${projectId}/vault/file?path=${encodeURIComponent(path)}`, signal),
  // Raw bytes of a vault file, served with a content-type by extension + X-Content-Type-Options: nosniff
  // (daemon `vault/raw`). Returns the URL string — used directly as an `<img>`/`<iframe>`/`<object>`/
  // download `src`/`href` (the vite dev proxy forwards /api to the live daemon); the browser fetches it.
  // The daemon also sends `Content-Security-Policy: sandbox; default-src 'none'` (and `Content-Disposition:
  // attachment` for svg/html/xml) so an untrusted vault file can never script this origin — see
  // docs/decisions/68bef69c-vault-raw-csp.md. That is invisible to every consumer here (CSP applies to
  // documents, not <img> subresources), but it DOES mean these bytes can't be rendered as a document.
  //
  // ⚠️ ONLY LOADABLE AS-IS ON LOOPBACK. The route is Tier-1, i.e. Bearer-only on a remote origin, and a
  // browser attaches nothing to an <img src>/<object data>/<a href>. Go through `components/VaultAsset.tsx`
  // (which picks this or `vaultRawBlob` per origin), never this helper directly — card f7525818.
  vaultRawUrl: (projectId: string, path: string) =>
    `/api/projects/${projectId}/vault/raw?path=${encodeURIComponent(path)}`,
  // The same bytes fetched THROUGH the api client, so `withGatewayAuth` can attach the credential a bare
  // browser load cannot (card f7525818). The caller mints the object URL — and picks the blob's type
  // itself (lib/vaultAsset.ts), because the daemon's CSP/Content-Disposition do NOT survive into one.
  vaultRawBlob: async (projectId: string, path: string): Promise<{ blob: Blob; contentType: string | null }> => {
    const url = `/api/projects/${projectId}/vault/raw?path=${encodeURIComponent(path)}`;
    const r = await guardedFetch(url);
    if (!r.ok) throw new Error(await errorMessageFrom(url, r));
    return { blob: await r.blob(), contentType: r.headers.get("content-type") };
  },
  // HEAD the raw endpoint for a binary file's size/content-type without downloading the bytes — for the
  // "Binary file · <size> · Download" card. Returns nulls if the headers are absent. The HEAD sibling of
  // the GET above is separately allowlisted Tier-1 (gateway/trust-tier.ts) so this works remotely too.
  vaultRawHead: async (projectId: string, path: string): Promise<{ size: number | null; contentType: string | null }> => {
    const r = await guardedFetch(`/api/projects/${projectId}/vault/raw?path=${encodeURIComponent(path)}`, { method: "HEAD" });
    if (!r.ok) throw new Error(`vault/raw HEAD -> ${r.status}`);
    const len = r.headers.get("content-length");
    return { size: len ? Number(len) : null, contentType: r.headers.get("content-type") };
  },
  // Vault WRITE (HUMAN-only; mirrors skills/profiles — no agent MCP surface). Each op commits
  // through the daemon's shared vault-commit path. saveVaultFile = write/overwrite (PUT),
  // createVaultFile = new file, 409 if exists (POST), deleteVaultFile = remove (DELETE).
  saveVaultFile: (projectId: string, path: string, content: string) =>
    put<{ ok: boolean; path: string; committed: boolean }>(`/api/projects/${projectId}/vault/file`, { path, content }),
  createVaultFile: (projectId: string, path: string, content = "") =>
    post<{ ok: boolean; path: string; committed: boolean }>(`/api/projects/${projectId}/vault/file`, { path, content }),
  deleteVaultFile: (projectId: string, path: string) =>
    del<{ ok: boolean; path: string; committed: boolean }>(`/api/projects/${projectId}/vault/file?path=${encodeURIComponent(path)}`),
  // getErr (not get): a failed read now comes back as a structured `{error}` body (gateway/server.ts
  // catches into `gitError(e)`, card 60b53c8d) — getErr surfaces that named cause as the thrown message
  // instead of an opaque "<url> -> 500".
  gitLog: (projectId: string, signal?: AbortSignal) =>
    getErr<{ hash: string; date: string; message: string; author: string }[]>(`/api/projects/${projectId}/git/log`, signal),
  gitBranches: (projectId: string, signal?: AbortSignal) =>
    getErr<{ current: string; all: string[] }>(`/api/projects/${projectId}/git/branches`, signal),
  // Read-only git log for a bound reference repo (reference-repos epic Phase 5). `index` is the position
  // in the project's OWN referenceRepos[] — the server resolves the path server-side, so this can never
  // reach an arbitrary host path. An out-of-range index 404s.
  referenceRepoGitLog: (projectId: string, index: number, signal?: AbortSignal) =>
    getErr<{ hash: string; date: string; message: string; author: string }[]>(`/api/projects/${projectId}/git/reference-repos/${index}/log`, signal),
  // Read-only git log for a REGISTERED (writable-registry) repo (multi-repo epic 49136451, phase 3) —
  // same index-by-construction contract as the reference-repo log above, indexing the project's OWN
  // repos[]. Read only: the registry itself is written via updateProject, never here.
  registeredRepoGitLog: (projectId: string, index: number, signal?: AbortSignal) =>
    getErr<{ hash: string; date: string; message: string; author: string }[]>(`/api/projects/${projectId}/git/repos/${index}/log`, signal),
  // Git WRITE (HUMAN-only; mirrors the vault writer — no agent MCP surface). Each returns a structured
  // { ok, error? } so the UI shows an expected git failure (dirty tree, no upstream, conflict) instead
  // of a generic throw. commit takes ONLY a message (repo-configured identity, no overrides/trailer).
  gitCheckout: (projectId: string, branch: string) =>
    post<{ ok: boolean; branch?: string; error?: string }>(`/api/projects/${projectId}/git/checkout`, { branch }),
  gitCreateBranch: (projectId: string, name: string) =>
    post<{ ok: boolean; branch?: string; error?: string }>(`/api/projects/${projectId}/git/branch`, { name }),
  // `willFreezeMainlineTrust` (card 40646822, see docs/decisions/40646822-*.md) is present ONLY on an ok
  // commit that just landed on the branch the mainline watermark currently trusts — never on a failed
  // commit, and never on a commit to any other branch. Present ⇒ the UI should offer the one-click
  // mainline-watermark reset below; the field itself never triggers anything on its own.
  gitCommit: (projectId: string, message: string) =>
    post<{ ok: boolean; hash?: string; warning?: string; residue?: string[]; willFreezeMainlineTrust?: boolean; error?: string }>(`/api/projects/${projectId}/git/commit`, { message }),
  gitPush: (projectId: string) =>
    post<{ ok: boolean; branch?: string; error?: string }>(`/api/projects/${projectId}/git/push`),
  // Human-only remedy for the trust freeze above (also the only exit for a persistent branch-mismatch
  // alert from a deliberate in-place mainline rename, per decision 2a6a292a round 3) — adopts the
  // canonical repo's LIVE checked-out head as the newly-trusted baseline. `repoKey` defaults
  // server-side to "primary" when omitted (the one-shot post-commit prompt omits it).
  // `expected` is the {branch, tip} the page displayed; the route refuses (409) if the live checkout differs.
  // The one-shot post-commit prompt has no displayed head and omits it. Response `adopted` = what it trusted.
  gitMainlineWatermarkReset: (projectId: string, repoKey?: string, expected?: { branch: string; tip: string }) =>
    post<{ reset: boolean; adopted?: { branch: string; sha: string } }>(`/api/projects/${projectId}/mainline-watermark/reset`, {
      ...(repoKey ? { repoKey } : {}),
      ...(expected ? { expectedBranch: expected.branch, expectedTip: expected.tip } : {}),
    }),
  // Card ab5b7f05 — read model behind the Git page's "main moved outside Loom" banner: one entry per repo
  // that has a mainline watermark/trust record/alert. Read-only; the remedy is the reset above.
  gitMainlineTrust: (projectId: string, signal?: AbortSignal) =>
    getErr<{ repos: MainlineTrustRepo[] }>(`/api/projects/${projectId}/mainline-trust`, signal),
  // `doneLimit` (card a483cbec) is OPT-IN: pass a number to ask for only the N most-recently-done
  // terminal-lane cards (plus `doneTotal`, the lane's true length, and `doneLimit`, the effective
  // post-parse window). Omit it — as every consumer other than pages/Board.tsx and the project node
  // (pages/ProjectHome.tsx, which shares Board's own windowed entry) does — and the request
  // URL is byte-identical to before, so the shared `["board", projectId]` cache entry still holds the
  // WHOLE done set. `doneTotal`/`doneLimit` are absent, not zero, on that unwindowed response: read
  // `doneTotal !== undefined` as "this response is windowed", never a falsy check.
  board: (projectId: string, doneLimit?: number, signal?: AbortSignal) =>
    get<{ columns: KanbanColumn[]; tasks: BoardTask[]; doneTotal?: number; doneLimit?: number }>(
      `/api/projects/${projectId}/board${doneLimit === undefined ? "" : `?doneLimit=${doneLimit}`}`, signal),
  // One task's full row (incl. body) — the board drawer's lazy fetch for a DONE card, whose body the
  // board() list route above omits (card 4fa2c146).
  getTask: (id: string, signal?: AbortSignal) => get<Task>(`/api/tasks/${id}`, signal),
  // Atomic safe board-column layout change (card B's endpoint) — the column-manager editor's ONLY
  // mutation path, NOT the blind config PATCH (which still owns every other setting). Sends the FULL
  // desired layout; the server diffs vs current, re-keys cards (renames + removals → defaultLanding) in
  // ONE transaction, and HARD-rejects a guard violation (no/duplicate required role, <1-column floor,
  // bad rename) with a 400 whose `{ error }` body surfaces verbatim via putErr. `warnings` are soft
  // (e.g. dropping a non-required role lane) — shown but non-blocking.
  //
  // `baseKeys` (card d5946e05) is OPTIONAL: the column keys the staged layout was based on. When given, the
  // server refuses (409, nothing written) if the board's key set has since drifted, and this rejects with a
  // `ColumnsDriftedError` carrying the CURRENT layout so the editor can re-apply its staged edits. Omit it for a
  // deliberate wholesale replace (preset apply).
  updateProjectColumns: async (id: string, columns: DesiredColumn[], baseKeys?: string[]) => {
    const url = `/api/projects/${id}/columns`;
    const r = await guardedFetch(url, {
      method: "PUT", headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(baseKeys === undefined ? { columns } : { columns, baseKeys }),
    });
    if (!r.ok) {
      let j: { error?: string; code?: string; columns?: KanbanColumn[]; added?: string[]; removed?: string[] } | null = null;
      try { j = await r.json(); } catch { /* non-JSON body */ }
      if (r.status === 409 && j?.code === "columns_drifted" && Array.isArray(j.columns)) {
        throw new ColumnsDriftedError(j.error ?? "the board's columns changed", j.columns, j.added ?? [], j.removed ?? []);
      }
      throw new Error(j?.error ?? `${url} -> ${r.status}`);
    }
    return r.json() as Promise<{ ok: boolean; columns: KanbanColumn[]; warnings: string[] }>;
  },
  // Reorder-only twin (card 67c43038), for the board's lane drag + Move left/right. Sends just the keys in
  // their new order; the server 409s unless they are exactly the CURRENT key set, so a reorder from a stale
  // poll can never drop a column created since (which the whole-array PUT above would).
  reorderProjectColumns: (id: string, keys: string[]) =>
    putErr<{ ok: boolean; columns: KanbanColumn[] }>(`/api/projects/${id}/columns/order`, { keys }),
  // `repoKey` retargets which registered repo the card lands on. postErr (not post) because BOTH repoKey
  // guards 400 with a reason the drawer must show verbatim: `resolveRepoKeyOrError` (unknown key, listing
  // the registered ones) and `checkTaskRepoKeyRebind` (fails CLOSED while any session ever bound to this
  // task still holds a worktree or an undeleted branch — a retarget then would gate against a repo the
  // worktree doesn't live in). "-> 400" would hide both.
  // `baseVersion` (card 0b36702e) is OPTIONAL: pass the version the caller LOADED the task at (never
  // re-fetched at save time — a save-time fetch always matches itself and makes the check a no-op) to
  // gate a title/body write against a concurrent edit (most likely an agent's). Omit it to write blind,
  // same as before this card — the drawer's "overwrite anyway" escape hatch after a conflict. A stale
  // baseVersion 409s with a structured conflict the drawer surfaces (see updateTaskReq below).
  updateTask: (id: string, patch: TaskUpdatePatch) => updateTaskReq(id, patch),
  // PERMANENTLY delete a task card (drawer Delete button). HUMAN/loopback REST only — no MCP path. Uses
  // delErr so the server's live-session guard 400 ({ error }) surfaces verbatim to the user.
  deleteTask: (id: string) => delErr<{ ok: boolean }>(`/api/tasks/${id}`),
  // --- Card policies (card 61d32daf). Both reads render the daemon's ONE evaluation (the tasks_get `policy` view);
  // the policies themselves are WRITTEN through updateProjectConfig (orchestration.cardPolicies). A daemon without
  // the status route answers 404, which getOrNull reads as "no badges", not an error.
  taskPolicy: (id: string, signal?: AbortSignal) => get<{ policy: CardPolicyVerdict[] }>(`/api/tasks/${id}/policy`, signal),
  cardPolicyStatus: (projectId: string, signal?: AbortSignal) =>
    getOrNull<{ tasks: Record<string, CardPolicyCardStatus> }>(`/api/projects/${projectId}/card-policy-status`, signal),
  // Waive / un-waive ONE requirement of one policy on one card. HUMAN-only loopback REST (there is no MCP path);
  // a waiver needs a reason (1..500 chars) and both write an audit event. The 400 reasons surface verbatim.
  waiveCardPolicy: (taskId: string, body: { policyId: string; requirement: PolicyRequirementKind; reason: string }) =>
    postErr<{ ok: boolean }>(`/api/tasks/${taskId}/policy-waivers`, body),
  revokeCardPolicyWaiver: async (taskId: string, body: { policyId: string; requirement: PolicyRequirementKind }) => {
    const url = `/api/tasks/${taskId}/policy-waivers`;
    const r = await guardedFetch(url, { method: "DELETE", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(await errorMessageFrom(url, r));
    return r.json() as Promise<{ ok: boolean; removed: boolean }>;
  },
  transcript: (sessionId: string, signal?: AbortSignal) => get<TranscriptTurn[]>(`/api/sessions/${sessionId}/transcript`, signal),
  // Tail read: the daemon's page envelope from turn `offset` on (mirrors pageTranscript's TranscriptPage).
  transcriptTail: (sessionId: string, offset: number, signal?: AbortSignal) =>
    get<{ turns: TranscriptTurn[]; totalTurns: number; offset: number; returned: number; nextOffset: number | null }>(
      `/api/sessions/${sessionId}/transcript?offset=${offset}`, signal),
  // Per-call MCP record (card 8ef582d0): identity and shape only, newest first. The strip reads it for codex
  // sessions only (lib/mcpCallRecord.ts mcpRecordQuery), whose transcripts carry no tool-call lines.
  mcpCalls: (sessionId: string, signal?: AbortSignal) =>
    get<McpCallRecordPage>(`/api/sessions/${sessionId}/mcp-calls?limit=${MCP_RECORD_LIMIT}`, signal),

  // --- Agent Runs (R4b Runs UI; HUMAN/loopback REST, project-scoped, no auth — mirrors the other
  // /api/projects/:id surfaces, DELIBERATELY off the R3 key-authed path). list returns FULL AgentRun
  // rows newest-first (across every key); run is one full row; cancelRun teardowns an in-flight run
  // (idempotent no-op on a terminal one) and returns its now-final status. The key-admin / endpoint-flag
  // surface (the trust-boundary write side) lives in the separate block below + the Keys & Endpoints view. ---
  runs: (projectId: string, signal?: AbortSignal) => get<AgentRun[]>(`/api/projects/${projectId}/runs`, signal),
  run: (projectId: string, runId: string, signal?: AbortSignal) => get<AgentRun>(`/api/projects/${projectId}/runs/${runId}`, signal),
  // A run's transcript: the live engine JSONL while it exists, else the retained snapshot (transcriptRef).
  // Run-scoped (NOT the session-transcript route, which only snapshot-falls-back on archivedAt — runs
  // never get it, so old runs read "" there despite a retained snapshot).
  runTranscript: (projectId: string, runId: string, signal?: AbortSignal) =>
    get<TranscriptTurn[]>(`/api/projects/${projectId}/runs/${runId}/transcript`, signal),
  cancelRun: (projectId: string, runId: string) =>
    post<{ runId: string; status: AgentRun["status"] }>(`/api/projects/${projectId}/runs/${runId}/cancel`),
  // Run audit trail (follow-up #1) — chiefly cap-rejections (a 429 at POST /api/runs makes NO run row, so
  // it's invisible in the runs list). Project-scoped, newest-first, bounded; same unauthed-loopback posture.
  runEvents: (projectId: string, signal?: AbortSignal) => get<RunEvent[]>(`/api/projects/${projectId}/run-events`, signal),

  // --- Agent Runs key & endpoint admin (R1 + R4a kill-switch). HUMAN/loopback REST, project-scoped,
  // NO auth and NO agent MCP path — the trust-boundary key surface (mint/rotate/revoke/kill a key,
  // mirroring how gateCommand / profile role are gated). `keys` returns PUBLIC metadata only (no secret
  // or hash). `createKey` + `rotateKey` return the plaintext token EXACTLY ONCE as `{ key, plaintext }`
  // — the caller must store it immediately; it is never recoverable after (never persist/refetch it).
  // `killKey` pauses the key + cancels its in-flight runs (`{ cancelled }`). Mutations 400 with a
  // readable `{ error }` (bad caps / non-endpoint agent in the allowlist), surfaced inline via postErr. ---
  keys: (projectId: string, signal?: AbortSignal) => get<ApiKey[]>(`/api/projects/${projectId}/keys`, signal),
  createKey: (projectId: string, b: { name: string; endpointAgentIds: AgentId[]; caps: ApiKeyCaps; status?: ApiKeyStatus }) =>
    postErr<{ key: ApiKey; plaintext: string }>(`/api/projects/${projectId}/keys`, b),
  updateKey: (keyId: string, patch: { name?: string; endpointAgentIds?: AgentId[]; caps?: ApiKeyCaps; status?: ApiKeyStatus }) =>
    postErr<ApiKey>(`/api/keys/${keyId}`, patch),
  rotateKey: (keyId: string) => postErr<{ key: ApiKey; plaintext: string }>(`/api/keys/${keyId}/rotate`),
  killKey: (keyId: string) => postErr<{ cancelled: number }>(`/api/keys/${keyId}/kill`),
  deleteKey: (keyId: string) => delErr<{ ok: boolean }>(`/api/keys/${keyId}`),
  // Pending one-shot wake-ups scheduled for a session (the wake_me primitive).
  sessionWakes: (sessionId: string, signal?: AbortSignal) => get<Wake[]>(`/api/sessions/${sessionId}/wakes`, signal),
  cancelWake: (sessionId: string, wakeId: string) =>
    del<{ cancelled: boolean }>(`/api/sessions/${sessionId}/wakes/${wakeId}`),
  // Queued inbound messages held for a session (worker reports / turns waiting for it to free up).
  // Entries carry a stable id so the UI can address a specific one for delete/edit/reorder.
  // `drainBlock` (card c0990900): the drain gate holding this queue right now, fresh on every poll.
  sessionQueue: (sessionId: string, signal?: AbortSignal) => get<{ pending: QueuedMessage[]; drainBlock?: SessionDrainBlock | null }>(`/api/sessions/${sessionId}/queue`, signal),
  // Bulk counterparts of the two above — ONE round-trip for a whole grid of session cards (Overview's
  // ProjectTerminals + the Terminals page) instead of 2×N per poll window. Keyed by sessionId; a
  // session absent from the response has nothing pending. Empty `ids` short-circuits to `{}` client-side
  // (no round-trip for an empty grid).
  sessionQueuesBulk: (ids: string[], signal?: AbortSignal) =>
    ids.length === 0
      ? Promise.resolve<Record<string, QueuedMessage[]>>({})
      : get<Record<string, QueuedMessage[]>>(`/api/sessions/queues?ids=${ids.join(",")}`, signal),
  sessionWakesBulk: (ids: string[], signal?: AbortSignal) =>
    ids.length === 0
      ? Promise.resolve<Record<string, Wake[]>>({})
      : get<Record<string, Wake[]>>(`/api/sessions/wakes?ids=${ids.join(",")}`, signal),
  // Mutate the held queue (human-only; id-addressed). A stale id (already drained) is a graceful no-op.
  deleteQueued: (sessionId: string, entryId: string) =>
    del<{ deleted: boolean }>(`/api/sessions/${sessionId}/queue/${entryId}`),
  editQueued: (sessionId: string, entryId: string, text: string) =>
    patch<{ edited: boolean }>(`/api/sessions/${sessionId}/queue/${entryId}`, { text }),
  reorderQueued: (sessionId: string, orderedIds: string[]) =>
    patch<{ reordered: boolean }>(`/api/sessions/${sessionId}/queue`, { orderedIds }),

  // --- phase-2 orchestration (#18b view) ---
  orchestrationEvents: (managerId: string, signal?: AbortSignal) =>
    get<OrchestrationEvent[]>(`/api/orchestration/events?managerId=${encodeURIComponent(managerId)}`, signal),
  // Card 43084723 — the cross-session twin: rows for a small set of KINDS across every session, not one
  // manager's own timeline. See /api/orchestration/events's own `kinds` handling (gateway/server.ts).
  orchestrationEventsByKinds: (kinds: readonly OrchestrationEventKind[], signal?: AbortSignal) =>
    get<OrchestrationEvent[]>(`/api/orchestration/events?kinds=${kinds.map(encodeURIComponent).join(",")}`, signal),

  // --- Gates page (card a1c86452): god-eye view of daemon-executed gates across all projects. Both are
  // read-only, human-only. `gatesActive` = the live GateSemaphore registry snapshot (running + queued),
  // polled for the live lane-hero. `gatesHistory` = the paginated settled gate-run events; `projectId`
  // scopes it server-side (undefined = ALL). PAGINATED `{items,total,limit}` (mirrors archivedSessions):
  // a "load more" consumer accumulates by offset and reads the effective `limit` back to detect a cap. ---
  gatesActive: (signal?: AbortSignal) => get<GatesActive>("/api/gates/active", signal),
  // --- node_modules reclaim (card 1008e305's two human-only loopback routes; consumed by the Settings
  // panel card 08ac5925 built). READ is safe to poll and reclaims nothing; POST PERMANENTLY DELETES the
  // named worktrees' `node_modules` directories on this host and is irreversible.
  // ⛔ `worktreePaths` is matched SERVER-SIDE by EXACT STRING EQUALITY against a freshly recomputed
  // candidate set, so the only safe way to build it is to copy `worktreePath` out of THIS GET's own
  // response byte-for-byte — never reconstruct, re-join, normalise, or re-case one (these are Windows
  // paths; a variant silently lands in `noLongerEligible` and the caller sees a no-op with no error).
  // Pass the SAME `minAgeHours` the listing was read at: the POST re-derives eligibility at whatever
  // threshold it is given, so a mismatch makes every requested path ineligible. ---
  nodeModulesReclaimable: (minAgeHours?: number, signal?: AbortSignal) =>
    get<NodeModulesReclaimListing>(
      `/api/worktrees/node-modules-reclaimable${minAgeHours === undefined ? "" : `?minAgeHours=${encodeURIComponent(String(minAgeHours))}`}`,
      signal,
    ),
  reclaimNodeModules: (body: { minAgeHours?: number; worktreePaths?: string[] }) =>
    postErr<NodeModulesReclaimRunResult>("/api/worktrees/reclaim-node-modules", body),
  gatesHistory: (opts?: { projectId?: string; limit?: number; offset?: number }, signal?: AbortSignal) =>
    get<GateHistoryPage>(
      `/api/gates/history?limit=${opts?.limit ?? 100}&offset=${opts?.offset ?? 0}${opts?.projectId ? `&projectId=${encodeURIComponent(opts.projectId)}` : ""}`,
      signal,
    ),
  // The freshness policy for this one lives in `workerDiffQuery` below — every consumer spreads that
  // rather than hand-writing the key/fetcher, so the cache entry is genuinely shared.
  workerDiff: (sessionId: string, signal?: AbortSignal) => getErr<BranchDiff>(`/api/sessions/${sessionId}/diff`, signal),
  // Human-initiated merge of a worker's branch — runs the daemon's fail-closed build gate then
  // merges (manager derived from the worker's parentSessionId server-side). `merged:null` (card
  // 361520a0, Half Four) is a THIRD state, distinct from `false` — the bounded wait ceiling was hit
  // while the gate is STILL genuinely running (`pending:true`, `opId` set); it was NOT rejected. A
  // consumer must check `pending`/`merged === null` BEFORE reading `!merged` as "rejected" — see the
  // REST route's own doc for the incident a `false`-only shape caused.
  // Card 3059ce95: `commitSubject` widens this declared shape on purpose (superseding the narrower
  // one `c2182f9d`'s own doc warned against enriching past) — the REST route (`gateway/server.ts`'s
  // `/api/sessions/:id/merge`) already forwards it verbatim via `reply.send(r.value)`, and the
  // daemon's plain green `ConfirmMergeResult` sets it unconditionally on every landed squash
  // (`sessions/service.ts`). Still absent on the `ALREADY_MERGED` finish (`finishAlreadyMerged` never
  // sets it — no new commit lands there) and on `pending`/rejection — a consumer must keep treating it
  // as optional, never assume it accompanies every `merged:true`.
  mergeWorker: (sessionId: string) => post<{ merged: boolean | null; pending?: boolean; opId?: string; reason?: string; commitSubject?: string }>(`/api/sessions/${sessionId}/merge`),
  // `schedulerEnabled` is the boot-time cron-Scheduler gate (LOOM_SCHEDULER_ENABLED=1 OR resolved
  // orchestration.schedulerEnabled). Read-only; the Schedules page uses it to warn, honestly, when
  // created schedules will NOT fire because the scheduler is off (the default).
  // The cache key and freshness policy for this one live in `orchStatusQuery` below — every consumer
  // (and the /ws/fleet feed that seeds it) spreads that rather than hand-writing the key.
  orchestrationStatus: (signal?: AbortSignal) => get<{ pausedScopes: string[]; schedulerEnabled: boolean; pauses?: { scope: string; since: string | null; unreadable?: true }[]; unsaved?: boolean }>("/api/orchestration/status", signal),

  // --- Manager→human DECISION INBOX (card 8701bdbb, child B). READ side: `openQuestions` is the GLOBAL
  // "waiting on me" queue (pending+answered across ALL projects, enriched with the asking agent/project
  // names + sessionLive), newest-first; `question` fetches one for the answer page (404 → readable via
  // getErr). WRITE side: `answerQuestion` is the ONLY writer of chosenOption/note — it POSTs the existing
  // human-only answer route (options question → a chosenOption from options; pure-blocker → note only,
  // required). All human-only loopback REST — there is NO agent MCP path (the agent can only ask/pull). ---
  openQuestions: (includeConsumed = false, signal?: AbortSignal) =>
    get<QuestionInboxItem[]>(`/api/questions${includeConsumed ? "?includeConsumed=true" : ""}`, signal),
  question: (id: string, signal?: AbortSignal) => getErr<QuestionInboxItem>(`/api/questions/${encodeURIComponent(id)}`, signal),
  // The answer route (POST /api/questions/:id/answer) branches its body SHAPE by the question's `type`
  // server-side (see gateway/server.ts): decision/input → {chosenOption?,note?}; permission →
  // {decision,scope?,expiresAt?,note?} — `scope`/`expiresAt` (fix(mcp): persist and surface permission
  // scope/expiry) are the human's ACTUAL chosen grant, persisted structurally server-side (never folded
  // into `note`); `expiresAt`, if given, MUST be an absolute ISO timestamp — this client computes it from
  // the UI's relative-duration picker at submit time, the route never interprets a relative duration
  // itself; credential → {secret} (NEVER-ECHO — the plaintext is envelope-encrypted at that one write
  // boundary and never returned). Three typed clients so each caller sends exactly its type's body; all
  // surface the route's `{ error }` verbatim via postErr. The response is always the bare Question (which,
  // for credential, never carries the secret).
  answerQuestion: (id: string, body: { chosenOption?: string | null; note?: string }) =>
    postErr<Question>(`/api/questions/${encodeURIComponent(id)}/answer`, body),
  answerPermissionQuestion: (id: string, decision: PermissionAnswer, opts?: { scope?: PermissionScope; expiresAt?: string; note?: string }) =>
    postErr<Question>(`/api/questions/${encodeURIComponent(id)}/answer`, { decision, ...opts }),
  answerCredentialQuestion: (id: string, secret: string) =>
    postErr<Question>(`/api/questions/${encodeURIComponent(id)}/answer`, { secret }),
  // Human dismiss (POST /api/questions/:id/dismiss) — the missing exit from a moot/superseded PENDING
  // request; mirrors dismissPresetPromptSuggestion's shape (a stale/already-non-pending row 409s, surfaced
  // via postErr like every other answer route above). Returns the cancelled Question (state:"cancelled").
  dismissQuestion: (id: string, reason?: string) =>
    postErr<Question>(`/api/questions/${encodeURIComponent(id)}/dismiss`, reason ? { reason } : {}),
  // Owner clear of an ANSWERED ssh_exec hold (POST /api/questions/:id/clear-ssh-approval): revokes a grant
  // early or ends a deny's cooldown, so the next identical call files a fresh hold. Returns the cleared row.
  clearSshApproval: (id: string) =>
    postErr<Question>(`/api/questions/${encodeURIComponent(id)}/clear-ssh-approval`, {}),
  // Human durable snooze (POST /api/questions/:id/acknowledge, card 889ae619 iii-a) — a SNOOZE, not a
  // retirement: `state` stays 'pending' (still answerable), only the attention queue's STALE presentation
  // is suppressed until `until`. `until` MUST be an absolute ISO timestamp computed by the caller (this
  // client never interprets a relative duration itself — same contract as answerPermissionQuestion's
  // `expiresAt` above); pass `null` to un-snooze immediately. Returns the updated Question.
  acknowledgeQuestion: (id: string, until: string | null) =>
    postErr<Question>(`/api/questions/${encodeURIComponent(id)}/acknowledge`, { until }),
  // Human read-tracking write (POST /api/questions/mark-read, Phase 2 of card 59fa6403) — batched (an id
  // list, not one row at a time) so a single "open this row" call and a future "mark all visible read"
  // affordance share one route. Orthogonal to state/acknowledgedUntil; idempotent (an already-read id is
  // silently skipped server-side). Returns the ids actually updated (a subset of the request).
  markQuestionsRead: (ids: string[]) =>
    post<{ updated: string[] }>("/api/questions/mark-read", { ids }),
  // Human notice-dismiss write (POST /api/questions/dismiss-notices, card f549a0ae) — stamps `dismissedAt`
  // on `type:"notice"` rows only; any other id is silently skipped server-side. Returns the ids updated.
  dismissNotices: (ids: string[]) =>
    post<{ updated: string[] }>("/api/questions/dismiss-notices", { ids }),

  // --- Request ATTACHMENTS (epic 7d1d66ab: store = card 432765ab, serving route = card 8f050b79, this
  // inbox manifest = card 19b7cf7a). Exactly TWO daemon routes back all three members below, addressed by
  // (questionId, attachmentId) only — never a path, which the public QuestionAttachment deliberately does
  // not carry. `questionAttachmentUrl` is the bare URL for an `<img>`/`<iframe>`/new-tab `href`, mirroring
  // `vaultRawUrl`'s shape, and carries the same ⚠️ ONLY LOADABLE AS-IS ON LOOPBACK caveat for the same
  // reason: the route is Tier-1, i.e. Bearer-only on a remote origin, and a browser attaches no header to
  // any of those. `questionAttachmentBlob` is the same bytes fetched THROUGH this client so
  // `withGatewayAuth` can attach the credential a bare load cannot — used for a raster image's preview and
  // for the text viewer's remote Download (see decision 19b7cf7a for which preview modes may use it, and
  // which must never). `questionAttachmentText` below is the viewer's bounded string read. ---
  questionAttachmentUrl: (questionId: string, attachmentId: string) => questionAttachmentPath(questionId, attachmentId),
  questionAttachmentBlob: async (questionId: string, attachmentId: string): Promise<{ blob: Blob; contentType: string | null }> => {
    const url = questionAttachmentPath(questionId, attachmentId);
    const r = await guardedFetch(url);
    if (!r.ok) throw new Error(await errorMessageFrom(url, r));
    return { blob: await r.blob(), contentType: r.headers.get("content-type") };
  },
  // Card c7f999f4 — a "markdown"/"text" attachment's bytes as a STRING for the in-app viewer, through the
  // SAME route by id (the route's `Content-Disposition: attachment` only governs a navigation; a fetch
  // reads the body regardless). Read as a bounded stream: once `maxBytes` is exceeded the read is
  // cancelled and `tooLarge` comes back instead of text, so an under-reported `sizeBytes` can never make
  // the viewer pull an unbounded body into memory.
  questionAttachmentText: async (questionId: string, attachmentId: string, maxBytes: number, signal?: AbortSignal): Promise<{ text: string } | { tooLarge: true }> => {
    const url = questionAttachmentPath(questionId, attachmentId);
    const r = await guardedFetch(url, { signal });
    if (!r.ok) throw new Error(await errorMessageFrom(url, r));
    const declared = Number(r.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) { void r.body?.cancel(); return { tooLarge: true }; }
    if (!r.body) return { text: await r.text() };
    const reader = r.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { void reader.cancel(); return { tooLarge: true }; }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { bytes.set(c, off); off += c.byteLength; }
    return { text: new TextDecoder("utf-8").decode(bytes) };
  },
  // Open-tracking write (POST …/opened) — FIRST-OPEN-WINS server-side (`markQuestionAttachmentOpened`,
  // db.ts), so a repeat call is a harmless no-op returning the ORIGINAL stamp, never a refreshed one.
  // `postErr` like every other write above, so the route's `{ error }` (a 400 on a malformed id, a 404 on
  // an unknown attachment) surfaces verbatim instead of an opaque status code.
  markQuestionAttachmentOpened: (questionId: string, attachmentId: string) =>
    postErr<{ id: string; openedAt: string | null }>(`${questionAttachmentPath(questionId, attachmentId)}/opened`),

  // --- Session/run AUDIT LOG (replayable timeline + run-vs-run diff). READ-ONLY, HUMAN-only loopback
  // readers over the existing `orchestration_events` record — NEVER an agent MCP tool (mirrors
  // orchestrationEvents). `auditSession` = every event where the session is the manager OR worker;
  // `auditWave` = a manager + all its workers, de-duped. `auditDiff` aligns two timelines (scope applies
  // to both sides); omit `b` to compare A against its recycledFrom predecessor — that case 400s with a
  // readable reason when A has none, surfaced via getErr. ---
  auditSession: (id: string, signal?: AbortSignal) => get<AuditTimeline>(`/api/audit/session/${encodeURIComponent(id)}`, signal),
  auditWave: (managerId: string, signal?: AbortSignal) => get<AuditTimeline>(`/api/audit/wave/${encodeURIComponent(managerId)}`, signal),
  auditDiff: (a: string, b: string | undefined, scope: AuditScope, signal?: AbortSignal) => {
    const params = new URLSearchParams({ a, scope });
    if (b) params.set("b", b);
    return getErr<AuditDiff>(`/api/audit/diff?${params.toString()}`, signal);
  },
  // Releases v1 Part 3 — the daemon's `loom` package version, surfaced unobtrusively in the header.
  version: (signal?: AbortSignal) => get<{ version: string }>("/api/version", signal),
  // Epic 2c-2 — the daemon's npm "update available" status (read-only, polled into the banner).
  updateStatus: (signal?: AbortSignal) => get<UpdateStatus>("/api/update-status", signal),
  // Card e98bf784 — the served `assets/index-<hash>.js` filename, for the stale-tab reload notice. The
  // CHEAP read: deliberately NOT /api/deploy-status, which costs a recursive disk walk plus a git call.
  webBundle: (signal?: AbortSignal) => get<{ webBundle: string | null }>("/api/web-bundle", signal),
  // Epic 2c-2 — trigger the self-update (stop→install→start). Loopback-only + packaged-only on the daemon
  // (a source daemon 409s); NOT an agent MCP tool — same trust boundary as /internal/shutdown. The daemon
  // acks then restarts, so this connection drops mid-flight — the caller treats that as "update started".
  triggerUpdate: () => postErr<{ ok: boolean; updating?: boolean }>("/internal/update"),
  // Card 77986602 — merge quarantine (human-only, loopback + bearer; NOT an agent MCP tool). Every row clears
  // by its exact recorded repoPath; the response is shown verbatim by components/mergeQuarantine.tsx.
  mergeQuarantineList: (signal?: AbortSignal) => internalCall<MergeQuarantineList>("/internal/merge-quarantine/list", { method: "GET", signal }),
  mergeQuarantineClearByPath: (repoPath: string) =>
    internalCall<MergeQuarantineClearResponse>("/internal/merge-quarantine/clear-by-path", { method: "POST", body: { repoPath } }),
  // The user's REAL Claude plan-usage (account-wide rate-limit headroom) — one daemon-side cached
  // poll of the OAuth usage endpoint. Always 200; `available:false`+reason when the daemon can't fetch it.
  usageLimits: (signal?: AbortSignal) => get<UsageLimitsResponse>("/api/usage/limits", signal),
  // HISTORICAL run usage (GET /api/usage/history) — timespan + project-scoped token/cost totals
  // aggregated from the `runs` table (Loom's only persisted time-series usage; interactive sessions
  // keep none). `sinceIso` is the window cutoff (server-clamped to (now-1yr, now]); `projectId` omitted
  // or "all" = every project. The applied since + filter are echoed back. Human-only loopback, like
  // usageLimits — NOT an agent MCP tool. DISTINCT from the live per-session occupancy on the Usage page.
  usageHistory: (sinceIso: string, projectId?: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({ since: sinceIso });
    if (projectId && projectId !== "all") params.set("projectId", projectId);
    return get<UsageHistory>(`/api/usage/history?${params.toString()}`, signal);
  },
  // INTERACTIVE-SESSION usage telemetry (GET /api/usage/sessions/history) — the OWNER'S OWN
  // interactive-session BILLED usage over time, sampled token-free from transcripts (epic c9924bcd).
  // Mirrors usageHistory's since/projectId handling exactly (drop projectId when "all"); the server
  // echoes the clamped since + applied filter and adds a per-DAY breakdown (byDay) plus a per-SESSION
  // breakdown (bySession, capped/ranked by cost) for the over-time chart + the prompt-cache hit-ratio
  // tripwire (every row, incl. totals, also carries its own cacheHitRatio). Human-only loopback — NOT an
  // agent MCP tool. DISTINCT from the runs-backed usageHistory.
  // `taskBreakdown` (card 58d5a36f/30266229) adds byTask + orchestrationOverhead + unattributed — a
  // strict partition of the window's totals. The server returns all three only when the request is
  // ALSO scoped to one real project, so passing it with no/"all" projectId is a no-op, not an error.
  sessionUsageHistory: (sinceIso: string, projectId?: string, taskBreakdown?: boolean, signal?: AbortSignal) => {
    const params = new URLSearchParams({ since: sinceIso });
    if (projectId && projectId !== "all") params.set("projectId", projectId);
    if (taskBreakdown) params.set("taskBreakdown", "true");
    return get<SessionUsageHistory>(`/api/usage/sessions/history?${params.toString()}`, signal);
  },
  // Drop the GLOBAL usage-awareness latch so new worker_spawn is unblocked without touching any
  // session — for a transient overload with real headroom (HUMAN-only; no agent MCP surface).
  clearUsageHold: () => post<ClearUsageHoldAnswer>("/api/usage/clear-hold"),
  pauseOrchestration: (scope?: string) =>
    post<{ ok: boolean; pausedScopes: string[] }>("/api/orchestration/pause", scope ? { scope } : {}),
  resumeOrchestration: (scope?: string) =>
    post<{ ok: boolean; pausedScopes: string[] }>("/api/orchestration/resume", scope ? { scope } : {}),
  killOrchestration: () => post<KillAnswer>("/api/orchestration/kill"),

  // --- Plain shell terminals (HUMAN-only; spawned via REST, never an MCP tool) ---
  terminals: (signal?: AbortSignal) => get<ShellTerminal[]>("/api/terminals", signal),
  defaultShell: (signal?: AbortSignal) => get<{ command: string }>("/api/terminals/default-shell", signal),
  createTerminal: (b: { projectId: string; command?: string; args?: string[]; label?: string }) =>
    post<ShellTerminal>("/api/terminals", b),
  killTerminal: (id: string) => del<{ ok: boolean }>(`/api/terminals/${id}`),

  // --- Loom-managed skills (UI-editable; injected into every session as project-local) ---
  skills: (signal?: AbortSignal) => get<SkillSummary[]>("/api/skills", signal),
  // Carries `permissionWidening` too (card 87a51903), on the same omit-when-clean convention the list
  // response uses — the Skills page reads it off the LIST entry, so this is for a non-UI reader.
  skill: (name: string, signal?: AbortSignal) => get<{ name: string; content: string; permissionWidening?: SkillPermissionVector[] }>(`/api/skills/${encodeURIComponent(name)}`, signal),
  saveSkill: (name: string, content: string) => put<{ ok: boolean }>(`/api/skills/${encodeURIComponent(name)}`, { content }),
  createSkill: (name: string) => post<{ name: string }>("/api/skills", { name }),
  deleteSkill: (name: string) => del<{ ok: boolean }>(`/api/skills/${encodeURIComponent(name)}`),
  resetSkill: (name: string) => post<{ name: string; content: string }>(`/api/skills/${encodeURIComponent(name)}/reset`),
  publishSkill: (name: string) => post<{ ok: boolean }>(`/api/skills/${encodeURIComponent(name)}/publish`),
  // --- Skill update adoption (3-way merge; only meaningful when a skill reports updateAvailable). ---
  // The raw base→shipped pair (SKILL.md) + the content-free per-file flag summary for the whole dir.
  skillUpdateDiff: (name: string, signal?: AbortSignal) => get<SkillUpdateDiff>(`/api/skills/${encodeURIComponent(name)}/update-diff`, signal),
  // One tracked file's three versions — fetched only when that file's row is expanded (the content tier).
  skillFileDiff: (name: string, path: string, signal?: AbortSignal) =>
    get<SkillFileDiff>(`/api/skills/${encodeURIComponent(name)}/file-diff?path=${encodeURIComponent(path)}`, signal),
  // Resolve ONE diverged reference/script file. take:"mine" keeps the user's copy byte-identical and just
  // advances base (discards nothing, clears the stuck "update available"); take:"shipped" takes shipped
  // for that ONE file. `shippedHash` comes from the file-diff that is currently on screen and 409s if the
  // shipped content changed underneath — never resolve against a diff the user didn't actually see.
  resolveSkillFile: (name: string, path: string, take: "mine" | "shipped", shippedHash: string) =>
    postErr<{ ok: true; path: string; take: "mine" | "shipped" }>(
      `/api/skills/${encodeURIComponent(name)}/file-resolve`, { path, take, shippedHash }),
  // Dry-run the 3-way merge: { clean } → one-click adopt; otherwise conflicts to resolve. 409 if no update.
  skillMergePreview: (name: string, signal?: AbortSignal) => get<SkillMergePreview>(`/api/skills/${encodeURIComponent(name)}/merge-preview`, signal),
  // Adopt the update: empty content one-clicks the clean auto-merge; resolved full content lands a
  // conflict resolution. Advances base=shipped. 409 (surfaced via postErr) if it isn't a clean auto-merge
  // and no content was supplied, or there's no update to adopt.
  adoptSkill: (name: string, content?: string) =>
    postErr<{ name: string; content: string }>(`/api/skills/${encodeURIComponent(name)}/adopt`, content !== undefined ? { content } : undefined),

  // --- Released skill copies at ONE PROJECT's shared doctrine dir (cards 8b38b920 / 75ea3f73). ---
  // The list. A project with no repoPath has no doctrine dir and always answers `{released:[]}` — the
  // panel distinguishes that from a genuinely empty list off the project row, not off this response.
  releasedSkills: (projectId: string, signal?: AbortSignal) =>
    get<{ released: ReleasedSkill[] }>(`/api/projects/${encodeURIComponent(projectId)}/skills/released`, signal),
  // The summary tier: reason, age, the live fingerprint to send back, and the content-free file list.
  // `getErr` so the server's own 404 reason ("not currently released at this project") is shown verbatim
  // rather than an opaque "-> 404" — a name CAN stop being released between the list and this read.
  releasedSkillDiff: (projectId: string, name: string, signal?: AbortSignal) =>
    getErr<ReleasedSkillDiff>(`/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(name)}/released-diff`, signal),
  // One file's two sides, fetched only when that file's row is expanded.
  releasedSkillDiffFile: (projectId: string, name: string, path: string, signal?: AbortSignal) =>
    getErr<ReleasedSkillFileContent>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(name)}/released-diff?path=${encodeURIComponent(path)}`, signal),
  // Overwrite the released copy with the current store copy and hand management back to Loom.
  // ⛔ `fingerprint` MUST be the one from the diff the human actually reviewed — NEVER a value refetched
  // at click time, which would defeat the server's whole TOCTOU guard and silently discard a hand edit
  // made in between. `postErr` so every refusal (409 stale fingerprint / git-tracked / unverifiable
  // tracked state, 404 no longer released, 500 copy failed) reaches the panel as readable text.
  readoptSkill: (projectId: string, name: string, fingerprint: string) =>
    postErr<{ ok: true }>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(name)}/readopt`, { fingerprint }),

  // --- Profiles (platform-level rig: role + allow/skills/model/icon + a UI-only description; the
  // injected prompt comes from the agent). HUMAN-managed only — there is no agent-writable MCP
  // surface, just this web client + REST. createProfile validates
  // → 201; updateProfile is a partial-merge (omitted fields are preserved server-side); resetProfile
  // restores a bundled profile to its shipped fields. The list/get/reset/adopt responses carry the
  // computed customization state (bundled + customized/updateAvailable for bundled-by-name rows). ---
  profiles: (signal?: AbortSignal) => get<ProfileSummary[]>("/api/profiles", signal),
  profile: (id: string, signal?: AbortSignal) => get<ProfileSummary>(`/api/profiles/${encodeURIComponent(id)}`, signal),
  createProfile: (b: Omit<Profile, "id">) => post<Profile>("/api/profiles", b),
  // The save/reset/adopt responses may carry `grantReach` (card 3c4e0df6) — present ONLY when that write
  // ADDED a human-only grant, naming which agents (in which projects) were already bound to this GLOBAL
  // profile. Its mere presence is the signal; it is never an empty payload meaning "nothing granted".
  updateProfile: (id: string, patch: Partial<Omit<Profile, "id">>) =>
    put<Profile & { grantReach?: ProfileGrantReach }>(`/api/profiles/${encodeURIComponent(id)}`, patch),
  // The response may carry `grantReach` too (card be447b3f round 3/8fd36112): deleting a profile is itself
  // a widening write path when the deleted row carried `restrictedTools:true` or a non-null `role` — the
  // dangling-profileId backstop un-restricts/re-roles every still-bound agent, same mechanism as a save.
  deleteProfile: (id: string) => del<{ ok: boolean; grantReach?: ProfileGrantReach }>(`/api/profiles/${encodeURIComponent(id)}`),
  resetProfile: (id: string) => post<ProfileSummary & { grantReach?: ProfileGrantReach }>(`/api/profiles/${encodeURIComponent(id)}/reset`),
  // --- Bundled-profile update adoption (field-level 3-way merge; only meaningful when a bundled-by-name
  // profile reports updateAvailable). The profiles analog of the skill adoption routes, but FIELD-level
  // (profiles are structured, not text). ---
  // "What shipped changed" since last sync: the base→shipped field changes (each carries mine/base/shipped).
  profileUpdateDiff: (id: string, signal?: AbortSignal) => get<{ changed: ProfileFieldMerge[] }>(`/api/profiles/${encodeURIComponent(id)}/update-diff`, signal),
  // Dry-run the field-level 3-way merge: { clean } → one-click adopt; otherwise conflicts to resolve. 409 if no update.
  profileMergePreview: (id: string, signal?: AbortSignal) => get<ProfileMergeResult>(`/api/profiles/${encodeURIComponent(id)}/merge-preview`, signal),
  // Adopt the update: empty/absent resolutions one-clicks a clean auto-merge; a resolutions map (per
  // conflict field → mine|shipped) lands a conflict resolution. Advances base=shipped, returns the updated
  // profile + computed state. 409 (surfaced via postErr) if conflicts are left unresolved or there's no update.
  adoptProfile: (id: string, resolutions?: Record<string, ProfileFieldResolution>) =>
    postErr<ProfileSummary & { grantReach?: ProfileGrantReach }>(`/api/profiles/${encodeURIComponent(id)}/adopt`, resolutions ? { resolutions } : undefined),

  // --- Shared Python venv provisioning (document conversion). HUMAN-only loopback REST — provisioning
  // launches a host process (venv create + pip install), same trust posture as the git/vault writers, so
  // there is NO agent MCP path. `pythonProvisioning` reads the live status (poll while `installing`);
  // `retryPythonProvisioning` re-kicks it off the daemon's event loop and returns the same status shape. ---
  pythonProvisioning: (signal?: AbortSignal) => get<CapabilityProvisioning>("/api/python/provisioning", signal),
  // Card dd0f334b: the Thunderbird accounts + folder names the Profiles mail-access picker offers. Human-only
  // loopback REST (names only — never a path, message or credential); NOT an agent MCP tool.
  mailThunderbird: (signal?: AbortSignal) => get<MailThunderbirdProfile>("/api/mail/thunderbird", signal),
  // Card 4e8d6e1c: the agent mail send/draft audit (time, session, recipients, subject, outcome; never a body).
  // Human-only loopback REST on no MCP router.
  mailSendEvents: (signal?: AbortSignal, limit = 200) => get<{ events: MailSendEventRow[] }>(`/api/mail/send-events?limit=${limit}`, signal),
  retryPythonProvisioning: () => post<CapabilityProvisioning>("/api/python/provisioning/retry"),

  // --- GENERIC per-slug capability provisioning (card e7d6e43b's REST pair; card cd9a78bc's reader).
  // Same trust posture and same status shape as the python pair above, for ANY catalog capability whose
  // kind the daemon's per-slug tracker populates (lib/capabilityProvisioning.ts owns that predicate — an
  // untracked kind answers a hardcoded `idle` here forever, so don't read one). The retry POST clears a
  // TERMINAL `failed` status first, so it is never suppressed by npm-pinned's own backoff. ---
  capabilityProvisioning: (slug: string, signal?: AbortSignal) =>
    get<CapabilityProvisioning>(`/api/capabilities/${encodeURIComponent(slug)}/provisioning`, signal),
  retryCapabilityProvisioning: (slug: string) =>
    post<CapabilityProvisioning>(`/api/capabilities/${encodeURIComponent(slug)}/provisioning/retry`),

  // --- Schedules (phase-2 Pillar B): cron triggers that boot a manager in `agentId` on each due
  // boundary. HUMAN-managed (this page + REST) — there is no agent-writable MCP surface. createSchedule
  // → 201; updateSchedule patches cron/enabled/prompt only (agentId is immutable) and recomputes
  // nextFireAt server-side on a cron change. Both the create and the cron patch 400 on an invalid cron
  // expression. `prompt` (optional, editable in BOTH create and edit — unlike agentId) is a custom task
  // description appended to the agent's own startupPrompt when the schedule fires. ---
  schedules: (signal?: AbortSignal) => get<Schedule[]>("/api/schedules", signal),
  // `kind` (Platform Manager P5 / B6) selects what a fire spawns — "manager" (default), "auditor" (the
  // dev read-and-file-only Platform Auditor), or "workspace-auditor" (the end-user Workspace Auditor).
  // The Platform page's Auditor card puts the Workspace Auditor on a cadence with it.
  // `name` is MANDATORY on create (Schedules UI redesign — the daemon 400s a missing/blank name). The
  // Platform page's Auditor cadences pass a fixed kind-derived name.
  createSchedule: (b: { name: string; agentId: string; cron: string; enabled?: boolean; kind?: Schedule["kind"]; prompt?: string | null }) => post<Schedule>("/api/schedules", b),
  updateSchedule: (id: string, patch: { name?: string; cron?: string; enabled?: boolean; kind?: Schedule["kind"]; prompt?: string | null }) => post<Schedule>(`/api/schedules/${encodeURIComponent(id)}`, patch),
  deleteSchedule: (id: string) => del<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(id)}`),
  // Preview a cron for the builder: the human summary + the REAL next-3 fires, computed server-side with
  // the SAME matcher the Scheduler fires on (so the preview can never drift from what actually runs).
  previewSchedule: (cron: string) => post<{ valid: boolean; summary: string; next: string[] }>("/api/schedules/preview", { cron }),
  // Run history: a bounded, newest-first page of previous schedule FIRES (fired / deferred / failed
  // events), enriched server-side with the schedule name + agent label + spawned session. God-eye across
  // all schedules; optional `scheduleId` scopes to one. PAGINATED — the caller accumulates TRUE offset
  // pages for "Load more" (`{items, total, limit}`, same contract as the archive lists). Lazy: the
  // Schedules page only calls this once its collapsed history section is expanded.
  scheduleHistory: (opts?: { scheduleId?: string; outcome?: "fired" | "deferred" | "failed" | "missed"; limit?: number; offset?: number }, signal?: AbortSignal) =>
    get<ScheduleHistoryPage>(`/api/schedules/history?limit=${opts?.limit ?? 100}&offset=${opts?.offset ?? 0}${opts?.scheduleId ? `&scheduleId=${encodeURIComponent(opts.scheduleId)}` : ""}${opts?.outcome ? `&outcome=${opts.outcome}` : ""}`, signal),

  // --- Event Triggers (Loom Event Triggers subsystem, card f5d07121): when an INTERNAL orchestration
  // event of kind `eventKind` fires (optionally scoped to `projectId` — null = every project), WAKE an
  // existing session (mode "wake" → targetSessionId) or SPAWN a fresh agent session (mode "spawn" →
  // agentId). The internal-event counterpart to Schedules' cron: the dispatcher is ALWAYS ON (zero rows =
  // a no-op tick), so a created trigger fires on its next matching event — no enable gate to surface.
  // HUMAN-managed (this page + REST) — there is NO agent-writable MCP surface. create → 201; update
  // patches any field (the effective mode↔target pairing is re-validated server-side). Both create and
  // update 400/404 with a readable `{ error }` (unknown kind, missing project/session/agent, or a
  // wake-without-session / spawn-without-agent mismatch) surfaced verbatim via *Err so the modal shows the
  // reason inline. Toggling `enabled` re-seeds the watermark server-side (no history replay on re-enable). ---
  eventTriggers: (signal?: AbortSignal) => get<EventTrigger[]>("/api/event-triggers", signal),
  createEventTrigger: (b: { eventKind: EventTriggerEventKind; projectId: string | null; mode: EventTrigger["mode"]; targetSessionId?: string | null; agentId?: string | null; enabled?: boolean }) =>
    postErr<EventTrigger>("/api/event-triggers", b),
  updateEventTrigger: (id: string, patch: { eventKind?: EventTriggerEventKind; projectId?: string | null; mode?: EventTrigger["mode"]; targetSessionId?: string | null; agentId?: string | null; enabled?: boolean }) =>
    postErr<EventTrigger>(`/api/event-triggers/${encodeURIComponent(id)}`, patch),
  deleteEventTrigger: (id: string) => del<{ ok: boolean }>(`/api/event-triggers/${encodeURIComponent(id)}`),

  // --- Preset Prompts (the GLOBAL "terminal action-buttons" store — one shared list, same on every
  // terminal card). HUMAN/UI data managed inline in the terminal popover; there is intentionally NO MCP
  // path. POST appends (→201); PUT is a partial patch (→200/404); DELETE is idempotent (→200). create/
  // update surface the server's `{ error }` body verbatim (label/prompt bounds) via *Err for inline display. ---
  presetPrompts: (signal?: AbortSignal) => get<PresetPrompt[]>("/api/preset-prompts", signal),
  createPresetPrompt: (b: { label: string; prompt: string }) => postErr<PresetPrompt>("/api/preset-prompts", b),
  updatePresetPrompt: (id: string, patch: { label?: string; prompt?: string; position?: number }) =>
    putErr<PresetPrompt>(`/api/preset-prompts/${id}`, patch),
  deletePresetPrompt: (id: string) => del<{ ok: boolean }>(`/api/preset-prompts/${id}`),

  // --- Preset-prompt SUGGESTIONS (the "Suggested from your usage" surface — pending candidates the
  // Platform Auditor proposed, mirroring presetPrompts). list returns the PENDING rows (the server
  // filters to status=pending), ordered by position. adopt mints a real PresetPrompt from the
  // suggestion's label+prompt (201) and drops it off pending; dismiss drops it (200). Both surface the
  // server's `{ error }` body via *Err — a 409 (already adopted/dismissed: stale list / double-click)
  // carries a reason the UI shows verbatim before it refetches. There is NO MCP path (human/UI data). ---
  presetPromptSuggestions: (signal?: AbortSignal) => get<PresetPromptSuggestion[]>("/api/preset-prompt-suggestions", signal),
  adoptPresetPromptSuggestion: (id: string) => postErr<PresetPrompt>(`/api/preset-prompt-suggestions/${id}/adopt`),
  dismissPresetPromptSuggestion: (id: string) => postErr<{ ok: boolean }>(`/api/preset-prompt-suggestions/${id}/dismiss`),

  // --- Loom Companion management (Companion epic Phase 3). HUMAN-only loopback REST — there is
  // INTENTIONALLY NO agent MCP path for ANY of these (a chat-reachable, injection-exposed companion must
  // never read/write its own bot token or authorize senders for itself; same trust posture as the
  // git/vault/api_keys human-only writers). SECURITY: `companionConfigs`/reads return the MASKED shape
  // only — the bot token is ENCRYPTED at rest on the daemon and NEVER returned in clear (configured +
  // last-4 only). create/update surface the server's `{ error }` body verbatim (token/cadence/home
  // validation) via *Err for inline display; an omitted `botToken` on update keeps the stored token. ---
  companionConfigs: (signal?: AbortSignal) => get<CompanionConfigMasked[]>("/api/companion/config", signal),
  // RUNTIME reply-health (card 8bda9fc6) — a DEDICATED read, deliberately NOT part of the config shape
  // above: config is read-modify-write, this is per-turn telemetry that is never written back. `alerting`
  // is the zero-reply detector's live state (N turns completed with zero chat_reply deliveries), which the
  // chat panel renders as an alert banner — the detector's named reader.
  companionReplyStatuses: (signal?: AbortSignal) => get<CompanionReplyStatus[]>("/api/companion/status", signal),
  companionReplyStatus: (sessionId: string, signal?: AbortSignal) =>
    get<CompanionReplyStatus>(`/api/companion/status/${encodeURIComponent(sessionId)}`, signal),
  // The simple, in-app-first create: a bare `{ name }` provisions a working IN-APP-ONLY companion (spawns
  // the assistant session + writes the in-app binding + arms it) with ZERO external config. Status-aware
  // (409 = single-companion guard) so the create flow can render a friendly precondition message.
  provisionCompanion: (b: { name?: string }) => provisionCompanionReq(b),
  createCompanionConfig: (b: Record<string, unknown>) => postErr<CompanionConfigMasked>("/api/companion/config", b),
  updateCompanionConfig: (sessionId: string, b: Record<string, unknown>) =>
    putErr<CompanionConfigMasked>(`/api/companion/config/${encodeURIComponent(sessionId)}`, b),
  deleteCompanionConfig: (sessionId: string) => del<{ ok: boolean }>(`/api/companion/config/${encodeURIComponent(sessionId)}`),
  // Access routes: the durable session↔chat bindings + the per-binding group sender allowlist. The
  // binding create 409s ({ error }) when the (channel, chatId) route is already bound to another session.
  companionBindings: (signal?: AbortSignal) => get<CompanionBinding[]>("/api/companion/bindings", signal),
  createCompanionBinding: (b: { sessionId: string; channel: string; chatId: string; scope: "dm" | "group" }) =>
    postErr<CompanionBinding>("/api/companion/bindings", b),
  // Delete a session's binding(s). With `channel` set, removes ONLY that channel's binding and keeps the
  // others (multi-channel per-channel disconnect — the daemon contract: `?channel=<channel>`); omit it and
  // the daemon deletes ALL of the session's bindings (byte-identical to the pre-multi-channel behavior).
  deleteCompanionBinding: (sessionId: string, channel?: string) =>
    del<{ ok: boolean }>(
      `/api/companion/bindings/${encodeURIComponent(sessionId)}${channel ? `?channel=${encodeURIComponent(channel)}` : ""}`,
    ),
  companionAllowedSenders: (sessionId: string, signal?: AbortSignal) =>
    get<CompanionAllowedSender[]>(`/api/companion/allowed-senders?sessionId=${encodeURIComponent(sessionId)}`, signal),
  addCompanionAllowedSender: (b: { sessionId: string; channel: string; senderId: string; label?: string | null }) =>
    postErr<CompanionAllowedSender>("/api/companion/allowed-senders", b),
  removeCompanionAllowedSender: (id: string) => del<{ ok: boolean }>(`/api/companion/allowed-senders/${encodeURIComponent(id)}`),
  // DM-pairing: mint a one-time enrollment code for a companion session + grant type. The plaintext code
  // is returned ONCE (the store keeps only a salted hash); the human relays it to the person enrolling.
  mintCompanionPairing: (b: { sessionId: string; grantType: "dm-bind" | "group-sender"; ttlMinutes?: number }) =>
    postErr<CompanionPairingCode>("/api/companion/pairing", b),
  // Proactive HOME — the PER-COMPANION outbound target where that companion's heartbeats post (an
  // app_meta value keyed by sessionId, never shared across companions — the multi-companion
  // cross-delivery fix). `setCompanionHome` surfaces the server's `{ error }` verbatim; clearing turns
  // THIS companion's proactive heartbeat OFF (no route ⇒ nothing to chat_reply) until a home is set again.
  companionHome: (sessionId: string, signal?: AbortSignal) =>
    get<{ channel: string; chatId: string } | null>(`/api/companion/home?sessionId=${encodeURIComponent(sessionId)}`, signal),
  setCompanionHome: (sessionId: string, b: { channel: string; chatId: string }) =>
    putErr<{ channel: string; chatId: string } | null>("/api/companion/home", { sessionId, ...b }),
  clearCompanionHome: (sessionId: string) =>
    del<{ ok: boolean }>(`/api/companion/home?sessionId=${encodeURIComponent(sessionId)}`),

  // --- Companion "brain": persona prompt + self-authored skills (Companion epic — the Manage tab's home
  // for everything companion). HUMAN-only loopback REST, resolved by sessionId, same trust posture as the
  // config/bindings writers above (NO agent MCP path). PROMPT: GET reads the editable startupPrompt + the
  // read-only baseBrief; PUT writes only startupPrompt (bounded 10k → 400 with a reason, surfaced via
  // putErr). SKILLS: read (list + single content) + curate (delete) over the companion's OWN isolated skill
  // store — authoring stays the companion's on-demand MCP job, this surface only reviews + prunes. delete
  // returns the updated list (404 with a reason on an unknown skill, surfaced via delErr). ---
  companionPrompt: (sessionId: string, signal?: AbortSignal) =>
    getErr<CompanionPrompt>(`/api/companion/prompt/${encodeURIComponent(sessionId)}`, signal),
  updateCompanionPrompt: (sessionId: string, startupPrompt: string) =>
    putErr<CompanionPrompt>(`/api/companion/prompt/${encodeURIComponent(sessionId)}`, { startupPrompt }),
  companionSkills: (sessionId: string, signal?: AbortSignal) =>
    get<{ skills: CompanionSkillEntry[] }>(`/api/companion/skills/${encodeURIComponent(sessionId)}`, signal).then((r) => r.skills),
  companionSkill: (sessionId: string, name: string, signal?: AbortSignal) =>
    getErr<{ name: string; content: string }>(`/api/companion/skills/${encodeURIComponent(sessionId)}/${encodeURIComponent(name)}`, signal),
  deleteCompanionSkill: (sessionId: string, name: string) =>
    delErr<{ ok: boolean; skills: CompanionSkillEntry[] }>(`/api/companion/skills/${encodeURIComponent(sessionId)}/${encodeURIComponent(name)}`),

  // MEMORY: the sibling read/curate surface over the companion's OWN isolated MEMORY.md store — same
  // posture as SKILLS above (authoring stays the companion's own on-demand job, this only reviews + prunes).
  companionMemories: (sessionId: string, signal?: AbortSignal) =>
    get<{ memories: CompanionMemoryEntry[] }>(`/api/companion/memory/${encodeURIComponent(sessionId)}`, signal).then((r) => r.memories),
  companionMemory: (sessionId: string, name: string, signal?: AbortSignal) =>
    getErr<{ name: string; content: string }>(`/api/companion/memory/${encodeURIComponent(sessionId)}/${encodeURIComponent(name)}`, signal),
  deleteCompanionMemory: (sessionId: string, name: string) =>
    delErr<{ ok: boolean; memories: CompanionMemoryEntry[] }>(`/api/companion/memory/${encodeURIComponent(sessionId)}/${encodeURIComponent(name)}`),

  // CONVERSATION HISTORY (card 85f62475): browse a companion's PAST conversations + drill into one's full
  // transcript. Same human-only loopback posture as the reads above (NO agent MCP path). `companionConversations`
  // returns summaries newest-first (seq DESC); `endedAt === null` marks the CURRENT (open, live) conversation,
  // a closed one carries an `endedAt`. `companionConversation` fetches one conversation's full unified message
  // list (every channel, chronological) — 404 (surfaced via getErr) on an unknown/invalid seq.
  // The durable in-app chat history seed for the cockpit chat panel (GET /api/companion/messages/:sessionId).
  // CompanionChat loads this BEFORE opening its WebSocket (load-then-connect, bug 0f01f234). Same human-only
  // loopback posture as the reads above (NO agent MCP path).
  companionMessages: (sessionId: string, signal?: AbortSignal) =>
    get<{ messages?: CompanionHistoryRow[] }>(`/api/companion/messages/${encodeURIComponent(sessionId)}`, signal),
  companionConversations: (sessionId: string, signal?: AbortSignal) =>
    get<{ conversations: CompanionConversationSummary[] }>(`/api/companion/conversations/${encodeURIComponent(sessionId)}`, signal).then((r) => r.conversations),
  companionConversation: (sessionId: string, seq: number, signal?: AbortSignal) =>
    getErr<{ conversation: { seq: number; startedAt: string; endedAt: string | null }; messages: CompanionMessage[] }>(
      `/api/companion/conversations/${encodeURIComponent(sessionId)}/${seq}`,
      signal,
    ),

  // REMINDERS: the sibling read/curate surface over the companion's OWN `companion_reminders` rows — same
  // VIEW + PRUNE posture as MEMORY/SKILLS (authoring is the companion's own MCP job; this only lists +
  // deletes). List unwraps { reminders }; DELETE returns the post-prune { ok, reminders } to refresh the cache.
  companionReminders: (sessionId: string, signal?: AbortSignal) =>
    get<{ reminders: CompanionReminderEntry[] }>(`/api/companion/reminders/${encodeURIComponent(sessionId)}`, signal).then((r) => r.reminders),
  deleteCompanionReminder: (sessionId: string, reminderId: string) =>
    delErr<{ ok: boolean; reminders: CompanionReminderEntry[] }>(`/api/companion/reminders/${encodeURIComponent(sessionId)}/${encodeURIComponent(reminderId)}`),

  // Session-ROW restrictedTools (live-apply fix): GET/PUT the flag the running companion's PTY actually
  // spawned with — distinct from the Profile default, and re-read on every resume. A write here needs a
  // restart (stop+resume) to take effect; the caller drives that explicitly (see RestrictToolsSection).
  companionRestrictedTools: (sessionId: string, signal?: AbortSignal) =>
    getErr<CompanionRestrictedTools>(`/api/companion/restricted-tools/${encodeURIComponent(sessionId)}`, signal),
  updateCompanionRestrictedTools: (sessionId: string, restrictedTools: boolean) =>
    putErr<CompanionRestrictedTools>(`/api/companion/restricted-tools/${encodeURIComponent(sessionId)}`, { restrictedTools }),

  // --- Companion CAPABILITY GRANTS (Companion Capability & Permission-Lever Framework — the fleet-monitoring
  // "levers": session-status, decisions-relay, board-reach, vault-read, attention-push, media-out,
  // session-steer). HUMAN-only loopback REST — INTENTIONALLY NO agent MCP path: an injection-exposed
  // companion must never widen its OWN capability (same trust posture as the config/bindings/restricted-tools
  // writers above). A lever is ON iff a grant row exists (default-OFF), scoped per project. `upsertCompanionGrant`
  // POSTs (create OR change mode/config — the server upserts on the (capability, projectId) key); an omitted
  // mode/config PRESERVES the stored value. `deleteCompanionGrant` removes one (capability, projectId) grant.
  // Both surface the server's `{ error }` body verbatim (per-lever config validation — e.g. an unknown
  // decisionClass) via *Err. A grant change takes effect on the companion's NEXT respawn (its MCP tool
  // surface is fixed at OS-process-start) — see `upgradeCompanionSession`. ---
  // Returns the grant rows PLUS `liveProcessStartedAt` (ISO, or null if the companion has no live process) —
  // the server truth the Capabilities panel compares each grant's createdAt against to derive an
  // apply-pending state that survives a page reload (a grant newer than the running process isn't yet on
  // its respawn-fixed tool surface).
  // @decision 4c33a1bc — `warnings` are grant-time co-grant risk advisories, computed server-side over
  // the WHOLE grant set: they never block, only warn. `[]` for a benign grant set.
  //
  // The Capabilities panel renders them as a persistent risk banner — a risky pair stays flagged across
  // reloads, since GET re-derives it every refetch.
  companionGrants: (sessionId: string, signal?: AbortSignal) =>
    get<{ grants: CompanionCapabilityGrant[]; liveProcessStartedAt: string | null; warnings: CompanionCoGrantWarning[] }>(`/api/companion/${encodeURIComponent(sessionId)}/grants`, signal),
  upsertCompanionGrant: (sessionId: string, b: { capability: string; projectId?: string | null; mode?: "read" | "act"; config?: Record<string, unknown> }) =>
    postErr<CompanionCapabilityGrant & { warnings: CompanionCoGrantWarning[] }>(`/api/companion/${encodeURIComponent(sessionId)}/grants`, b),
  deleteCompanionGrant: (sessionId: string, capability: string, projectId?: string | null) => {
    const params = new URLSearchParams({ capability });
    if (projectId) params.set("projectId", projectId); // omitted ⇒ the null-scope grant (companion's own project)
    return delErr<{ ok: boolean; grants: CompanionCapabilityGrant[] }>(
      `/api/companion/${encodeURIComponent(sessionId)}/grants?${params.toString()}`,
    );
  },
  // --- Companion LEAD MODE (companion lead-mode epic — the owner-only, FLEET-WIDE "full capability, no
  // guardrails" alternative to the per-project grants above). HUMAN-only loopback REST — INTENTIONALLY NO
  // agent MCP path (an injection-exposed companion must never widen its own scope; same trust posture as
  // every other companion writer here). GET reads the flag; PUT sets it (400 if not boolean). When ON, the
  // per-capability grants above are SUPERSEDED — saved but inactive — until it's turned back off. ---
  companionLeadMode: (sessionId: string, signal?: AbortSignal) =>
    get<{ sessionId: string; leadMode: boolean }>(`/api/companion/${encodeURIComponent(sessionId)}/lead-mode`, signal),
  setCompanionLeadMode: (sessionId: string, leadMode: boolean) =>
    putErr<{ sessionId: string; leadMode: boolean }>(`/api/companion/${encodeURIComponent(sessionId)}/lead-mode`, { leadMode }),

  // The conversation-preserving RESPAWN that APPLIES a grant change: stops the old companion process and
  // resumes a fresh one under the re-resolved capability surface, keeping the SAME conversation thread. A
  // grant write does NOT auto-respawn (a respawn has a brief availability gap, so the owner picks WHEN); the
  // Capabilities panel drives this explicitly after a change. Human-only loopback — NO agent MCP path (an
  // injection-exposed companion must never trigger its own respawn). 409 (surfaced via postErr) if a
  // concurrent lifecycle op is in flight.
  upgradeCompanionSession: (sessionId: string) =>
    postErr<{ sessionId: string; session: Session }>(`/api/companion/${encodeURIComponent(sessionId)}/upgrade`),
  // Recycle an exhausted Companion onto a FRESH engine session under the SAME session id (bindings, memory
  // and durable grants kept; queued alerts delivered; in-memory trust closed). Human-only loopback, no MCP
  // path. 409 with a reason (e.g. codex harness, not stopping in time).
  // Card 3a21b728: human recycle of a context-exhausted manager / Platform Lead. `halted` = the ownership
  // handoff did not fully transfer (the predecessor stays live); `failedSteps` names what did not move.
  recycleExhaustedSession: (sessionId: string) =>
    postErr<{ sessionId: string; session: Session; halted: boolean; failedSteps: string[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/recycle`),
  // Card a33bdfc0: the human's unsent raw-terminal draft, and discarding it. Human-only loopback (Tier 0), no MCP
  // path. Both are POST so the loopback-secret guard covers them (peek returns a person's typed text). A refused
  // discard throws an ApiError whose body carries `reason` (draft-changed, no-composer, no-draft, codex, ...).
  // A screen-verified discard answers `{ discarded: false, pending: true }`: Ctrl-U is sent, the hold is released
  // only after a later screen read, so the caller re-peeks until `clearing` is gone.
  peekHumanDraft: (sessionId: string) =>
    post<HumanDraftPeek>(`/api/sessions/${encodeURIComponent(sessionId)}/draft/peek`, {}),
  discardHumanDraft: (sessionId: string, hash: string) =>
    post<{ discarded: boolean; pending?: boolean; units: number }>(`/api/sessions/${encodeURIComponent(sessionId)}/draft/discard`, { hash }),
  recycleCompanionSession: (sessionId: string) =>
    postErr<{ sessionId: string; session: Session }>(`/api/companion/${encodeURIComponent(sessionId)}/recycle`),
  // Owner opt-in (card 1837a542): recycle this Companion automatically when its context is exhausted. Human-only
  // loopback, no MCP path; default off. The current value rides the masked config read (`autoRecycleOnExhaustion`).
  setCompanionAutoRecycle: (sessionId: string, autoRecycleOnExhaustion: boolean) =>
    putErr<{ sessionId: string; autoRecycleOnExhaustion: boolean }>(`/api/companion/${encodeURIComponent(sessionId)}/auto-recycle`, { autoRecycleOnExhaustion }),

  // --- Owner-controlled encrypted credential store (agent-tooling epic, P1 foundation). HUMAN-only
  // loopback REST — INTENTIONALLY NO agent MCP path (same trust posture as the companion/vault/git
  // human-only writers). Reads are ALWAYS metadata only (name/host/authScheme/createdAt); the secret is
  // write-only (accepted on create, never returned by any read). ---
  // --- Settings → Secret key (card 6ad95cfe). HUMAN-only loopback REST with no MCP twin. The read lists
  // sealed rows by name with a derived `reenter` flag (never a secret, never a resolved path); the POST is
  // the deliberate "start a fresh key" — the daemon re-checks the typed phrase and deletes nothing. ---
  secretKeyStatus: (signal?: AbortSignal) => get<SecretKeyStatus>("/api/secret-key", signal),
  startFreshSecretKey: (confirm: string) => postErr<SecretKeyStatus>("/api/secret-key/fresh", { confirm }),
  connections: (signal?: AbortSignal) => get<ConnectionMetadata[]>("/api/connections", signal),
  // Pending profile→connection grants awaiting the owner's deliberate approval (credential
  // auto-provisioning v1 binding UX, card 12dc7fc9). READ-ONLY — the grant is committed by an explicit
  // Save on the Profile's connection allowlist (updateProfile), never by a write here.
  pendingBindings: (signal?: AbortSignal) => get<PendingBinding[]>("/api/pending-bindings", signal),
  // `projectId` (card f2abce7e) scopes the connection to that ONE project — usable only by its own
  // sessions; omitted/null creates a GLOBAL connection, reachable by any profile that allowlists it.
  createConnection: (b: { name: string; host: string; authScheme: ConnectionAuthScheme; secret: string; projectId?: string | null; allowPlainHttp?: boolean; apiKeyHeader?: string }) =>
    postErr<ConnectionMetadata>("/api/connections", b),
  deleteConnection: (id: string) => delErr<{ ok: boolean }>(`/api/connections/${encodeURIComponent(id)}`),
  // SSH compute hosts (card 0e742b2a). Human-only REST; a host's key is never returned — create returns only the PUBLIC line.
  hosts: (signal?: AbortSignal) => get<ComputeHostView[]>("/api/hosts", signal),
  probeHostKey: (b: { address: string; port: number }) => postErr<{ fingerprint: string }>("/api/hosts/probe-key", b),
  createHost: (b: {
    name: string; address: string; port: number; user: string; hostKeyFingerprint: string; osFamily?: "linux" | "macos";
    lanes?: number; ramFloorMb?: number; workDir?: string | null; pathPrefix?: string | null; privateKey?: string; passphrase?: string;
  }) => postErr<{ host: ComputeHostView; publicKey: string | null }>("/api/hosts", b),
  updateHost: (id: string, b: { name?: string; lanes?: number; ramFloorMb?: number; workDir?: string | null; pathPrefix?: string | null }) =>
    patchErr<ComputeHostView>(`/api/hosts/${encodeURIComponent(id)}`, b),
  deleteHost: (id: string) => delErr<{ ok: boolean }>(`/api/hosts/${encodeURIComponent(id)}`),
  doctorHost: (id: string) => postErr<HostDoctorReport>(`/api/hosts/${encodeURIComponent(id)}/doctor`),
  projectHosts: (projectId: string, signal?: AbortSignal) => get<ProjectHostSetting[]>(`/api/projects/${encodeURIComponent(projectId)}/hosts`, signal),
  // Named jobs (card 652104d7): PUT creates or replaces by host+name; the daemon's validateJobInput error comes back verbatim.
  // Untyped fields (`unknown`) are deliberate: a value the form could not parse reaches the server as typed, so its own message names it.
  hostJobs: (hostId: string, signal?: AbortSignal) => get<HostJobView[]>(`/api/hosts/${encodeURIComponent(hostId)}/jobs`, signal),
  putHostJob: (hostId: string, b: { name: string; description: string; command: string; args: { name: string; min: unknown; max: unknown; default: unknown }[]; timeoutSec: unknown }) =>
    putErr<HostJobView>(`/api/hosts/${encodeURIComponent(hostId)}/jobs`, b),
  deleteHostJob: (hostId: string, name: string) => delErr<{ ok: boolean }>(`/api/hosts/${encodeURIComponent(hostId)}/jobs/${encodeURIComponent(name)}`),
  setProjectHost: (projectId: string, b: { hostId: string; role: ProjectHostRole; enabled: boolean; required?: boolean }) =>
    putErr<ProjectHostSetting[]>(`/api/projects/${encodeURIComponent(projectId)}/hosts`, b),
  // SSH connections (design record a3d5c7f4, UI card b5565d4c). The private key + passphrase are WRITE-ONLY:
  // sent once on create, never returned by any read (the response is ConnectionMetadata only).
  createSshConnection: (b: {
    name: string; host: string; port: number; user: string; privateKey: string; passphrase?: string;
    hostKeyFingerprint: string; readOnly: boolean; shellSyntax?: boolean; commandAllowlist: SshCommandRule[]; riskyCommandPatterns: SshCommandRule[];
    projectId: string | null;
  }) => postErr<ConnectionMetadata>("/api/connections/ssh", b),
  // Human-clicked probe: DISPLAYS the host's current key fingerprint for the owner to confirm; pins nothing.
  fetchSshHostFingerprint: (b: { host: string; port: number }) =>
    postErr<{ fingerprint: string }>("/api/connections/ssh/fingerprint", b),
  // Human-only re-pin after a host-key mismatch (card 7b812c18): pins EXACTLY `fingerprint`, and only while
  // `previousFingerprint` is still the current pin; the daemon also re-checks the host presents `fingerprint`.
  repinSshHostKey: (id: string, b: { fingerprint: string; previousFingerprint: string }) =>
    postErr<ConnectionMetadata>(`/api/connections/${encodeURIComponent(id)}/ssh/repin-host-key`, b),
  // Owner edit (card 923dfc9d). Omitted field = unchanged; a blank/omitted privateKey keeps the stored key
  // (write-only, never returned); a host or port change REQUIRES a new hostKeyFingerprint in the same body.
  updateSshConnection: (id: string, b: {
    name?: string; host?: string; port?: number; user?: string; privateKey?: string; passphrase?: string;
    hostKeyFingerprint?: string; readOnly?: boolean; shellSyntax?: boolean; commandAllowlist?: SshCommandRule[]; riskyCommandPatterns?: SshCommandRule[];
  }) => putErr<ConnectionMetadata>(`/api/connections/${encodeURIComponent(id)}/ssh`, b),
  // Owner edit of an api-key/bearer/oauth2 connection (card 923dfc9d). A blank `secret` = unchanged
  // (write-only, never returned); oauth2 takes name/host only; scope (projectId) is immutable.
  updateConnection: (id: string, b: { name?: string; host?: string; authScheme?: ConnectionAuthScheme; secret?: string; allowPlainHttp?: boolean; apiKeyHeader?: string | null }) =>
    patchErr<ConnectionMetadata>(`/api/connections/${encodeURIComponent(id)}`, b),
  // Mail connections (card 20eee6b2, UI card 4e8d6e1c). The daemon's validator error comes back verbatim.
  createMailConnection: (b: MailConnectionBody & { name: string; host: string; password: string; projectId: string | null }) =>
    postErr<ConnectionMetadata>("/api/connections/mail", b),
  updateMailConnection: (id: string, b: MailConnectionBody) =>
    putErr<ConnectionMetadata>(`/api/connections/${encodeURIComponent(id)}/mail`, b),
  // Card 1e8e9b1e: a live pre-save probe for the SonarQube preset — never persists anything. The preset's
  // "Create connection" submit calls this FIRST and only proceeds to createConnection() once it resolves.
  validateSonarQubeConnection: (b: { host: string; token: string }) =>
    postErr<{ ok: true }>("/api/connections/sonarqube/validate", b),
  // agent-tooling P5a: register a new oauth2 connection (provider app registration — no token exchange
  // yet, `connected:false` until a consent round-trip completes) + initiate consent for an EXISTING one
  // (returns the provider's auth URL for the caller to open in a new tab; the daemon's own fixed loopback
  // `GET /oauth/callback` completes the exchange once the provider redirects back). Both human-only REST.
  createOAuthConnection: (b: {
    name: string; host: string; provider: OAuthProviderSlug; clientId: string; clientSecret: string;
    authUrl?: string; tokenUrl?: string; scopes?: string[]; projectId?: string | null;
  }) => postErr<ConnectionMetadata>("/api/connections/oauth", b),
  initiateOAuthConsent: (id: string) =>
    postErr<{ authUrl: string }>(`/api/connections/${encodeURIComponent(id)}/oauth/consent`),

  // --- Poll jobs (agent-tooling epic P3): scheduled local poll triggers. On each due tick the daemon
  // fetches through a connection (server-side authenticated_request path — the secret is injected/redacted
  // there, never carried by the row) and, on a NEW item vs the previous poll's id snapshot, wakes an
  // existing session (mode "wake") or spawns a fresh one (mode "spawn"). HUMAN-only loopback REST —
  // INTENTIONALLY NO agent MCP path (same trust posture as connections/schedules). create/update surface
  // the server's `{ error }` body verbatim (path/interval-floor/target-exists validation) via postErr;
  // `connectionId` is immutable after create (the update handler doesn't accept it — mirrors a schedule's
  // fixed agentId). ---
  pollJobs: (signal?: AbortSignal) => get<PollJob[]>("/api/poll-jobs", signal),
  createPollJob: (b: {
    connectionId: string; path: string; method?: string; intervalMs: number;
    itemsPath?: string; idPath?: string; mode: PollJob["mode"]; sessionId?: string; agentId?: string; enabled?: boolean;
  }) => postErr<PollJob>("/api/poll-jobs", b),
  updatePollJob: (id: string, patch: {
    path?: string; method?: string; intervalMs?: number; itemsPath?: string; idPath?: string;
    mode?: PollJob["mode"]; sessionId?: string; agentId?: string; enabled?: boolean;
  }) => postErr<PollJob>(`/api/poll-jobs/${encodeURIComponent(id)}`, patch),
  deletePollJob: (id: string) => del<{ ok: boolean }>(`/api/poll-jobs/${encodeURIComponent(id)}`),

  // --- Inbound webhook endpoints (card ce4b3b31 over card 8fbedcac's routes): a signed POST to
  // `/hooks/<path>` wakes a session or spawns an agent. HUMAN-only loopback REST, no agent MCP path. Every
  // read is metadata only; the signing secret goes IN on create and is never returned by any route. ---
  webhookEndpoints: (signal?: AbortSignal) => get<WebhookEndpointMetadata[]>("/api/webhook-endpoints", signal),
  createWebhookEndpoint: (b: {
    name: string; sourceType: WebhookSourceType; secret: string; mode: "wake" | "spawn"; targetSessionId?: string; agentId?: string;
  }) => postErr<WebhookEndpointMetadata>("/api/webhook-endpoints", b),
  setWebhookEndpointEnabled: (id: string, enabled: boolean) =>
    postErr<{ ok: boolean }>(`/api/webhook-endpoints/${encodeURIComponent(id)}/enabled`, { enabled }),
  deleteWebhookEndpoint: (id: string) => delErr<{ ok: boolean }>(`/api/webhook-endpoints/${encodeURIComponent(id)}`),

  // --- Capability registry catalog (agent-tooling epic P4): the two BUILTIN capabilities PLUS any
  // owner-added rows, as ONE unified list — the Profile editor's capability picker + a future Settings
  // catalog panel both read this. HUMAN-only loopback REST — NO agent MCP path. ---
  capabilities: (signal?: AbortSignal) => get<CapabilitySummary[]>("/api/capabilities", signal),
  createCapability: (b: {
    slug: string; name: string; description: string; transport: "stdio" | "http"; kind: CapabilityProvisionKind;
    provision: unknown; toolAllowlist: string[]; wantsScratchDir?: boolean; requiresConnection?: boolean; secretEnvVar?: string;
  }) => postErr<CapabilitySummary>("/api/capabilities", b),
  deleteCapability: (id: string) => delErr<{ ok: boolean }>(`/api/capabilities/${encodeURIComponent(id)}`),
  // Card fafae623's ONE post-create-editable field, surfaced by card dec4959a's Settings editor. There is
  // deliberately no general "edit a capability" route to hang this off — every other field is
  // create-time-only — so this is its own narrow call, not a partial-update of the create body.
  // `patch` (not `patchProject`) because the daemon answers a rejected name with a readable `{ error }`
  // the editor shows verbatim: the client-side mirror in lib/passEnv.ts is a convenience, never the gate.
  // Always sends the `passEnv` key explicitly — the route's own `requirePassEnvKey` 400s a body that
  // omits it, so `[]` is how you clear the list, never `{}`.
  updateCapabilityPassEnv: (id: string, passEnv: string[]) =>
    patch<CapabilitySummary>(`/api/capabilities/${encodeURIComponent(id)}`, { passEnv }),

  // --- Owner-declared project links (board card 2349d90c): a symmetric link between two projects — the
  // sole gate for the manager↔manager `peer_message` cross-project channel. HUMAN-only loopback REST —
  // INTENTIONALLY NO agent MCP path (same trust posture as connections/capabilities above). ---
  projectLinks: (signal?: AbortSignal) => get<ProjectLink[]>("/api/project-links", signal),
  createProjectLink: (b: { projectA: string; projectB: string }) => postErr<ProjectLink>("/api/project-links", b),
  deleteProjectLink: (id: string) => delErr<{ ok: boolean }>(`/api/project-links/${encodeURIComponent(id)}`),
};

// How long a fetched worker-branch diff counts as FRESH client-side. react-query's default staleTime is
// 0, so before this every mount of a diff consumer refetched immediately — and the real load on
// /api/sessions/:id/diff is therefore a BURST (a wave of refetches whenever diff consumers mount:
// navigating to Overview, opening a review card and coming back, toggling a worker's Diff tab), not a
// steady poll. That endpoint is a git call over a live worktree, so the burst is the expensive shape.
// 10s sits just under the daemon's own 12s worktree-fingerprint TTL (5cd78d92), so a remount inside the
// window is served from the client cache instead of round-tripping to a daemon that would mostly re-serve
// its own cached answer anyway. Display tolerance: a genuinely-changed worktree surfaces on the first
// refetch after the window — the Review-queue cards keep their own 8s refetchInterval ON TOP of this, so
// the live-polling surface is unchanged; only the redundant remount burst goes away.
export const WORKER_DIFF_STALE_MS = 10_000;

// The single source of the worker-diff query: its cache key, its fetcher, and its freshness window. All
// three consumers — the project node's per-worker Diff tab, the full ReviewPanel, and the shared
// Review-queue cards — spread this, so they SHARE one cache entry and cannot drift on the key or the
// staleTime (they previously hand-wrote `["workerDiff", id]` in three places with three different
// freshness policies). Spread it first and add your own options after it (reviewQueue's refetchInterval,
// ReviewPanel's `enabled`, the Diff tab's `placeholderData`).
export const workerDiffQuery = (sessionId: string) => ({
  queryKey: ["workerDiff", sessionId] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => api.workerDiff(sessionId, signal),
  staleTime: WORKER_DIFF_STALE_MS,
});

// @decision sha:0181b018 — LOAD-BEARING: keeps a cold orchestration-status load at ONE request
// instead of two (seed-vs-mount-fetch race; ~1000x measured margin). Don't raise for more margin;
// don't drop to 0 assuming ordering alone covers it — mechanism 2 (seed after mount fetch) is real.
export const ORCH_STATUS_STALE_MS = 10_000;

// The single source of the orchestration-status query: its cache key, its fetcher, and its freshness
// window. All three consumers — the shell's run pill, the workspace node's orchestration badge, and
// the Schedules page's scheduler-off warning — spread this, so they SHARE one cache entry and cannot
// drift on the key. They previously hand-wrote it in three places under TWO different names
// (`["orchStatus"]` twice, `["orchestrationStatus"]` once), which is why the /ws/fleet status feed had to
// write both keys to reach all of them. Spread it first and add your own options after it.
// MissionControl's refresh button invalidates this key directly, which bypasses staleTime by design —
// that one-shot refetch is what preserves button feedback while the socket is down.
export const orchStatusQuery = () => ({
  queryKey: ["orchStatus"] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => api.orchestrationStatus(signal),
  staleTime: ORCH_STATUS_STALE_MS,
});

// Stop + (once fully exited) resume a companion's own session — the only way a spawn-time property like
// restrictedTools actually takes effect on an already-running companion (see RestrictToolsSection in
// pages/Companion.tsx, the sole caller today). `resume()` server-side is a no-op SHORT-CIRCUIT while the
// pty is still alive (sessions/service.ts), so calling it immediately after stop would silently do nothing
// — this polls the session's processState until it truly exited (graceful stop escalates to a hard kill
// within a bounded window server-side, so this always converges) before resuming. If the deadline is hit
// while the session is STILL live/starting, this THROWS rather than calling resume() anyway — a resume()
// against a still-alive pty is ALSO a no-op, so calling it here would silently fail to apply the new
// setting while reporting success.
export async function restartCompanionSession(sessionId: string): Promise<void> {
  await api.stopSession(sessionId, "graceful");
  const deadline = Date.now() + 15_000;
  let exited = false;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const sessions = await api.allSessions();
    const s = sessions.find((x) => x.id === sessionId);
    if (!s || (s.processState !== "live" && s.processState !== "starting")) { exited = true; break; }
  }
  if (!exited) throw new Error("Companion didn't stop in time — try again.");
  await api.resumeSession(sessionId);
}
