import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { DB_PATH, DAEMON_TEST_DIR, questionAttachmentDir } from "./paths.js";
import type { EmitCompareNotApplicableKind, GoneBranchLedgerFacts, WorkerTipLedgerFacts } from "./git/worktrees.js";
import { worktreeIdentityKey } from "./git/worktrees.js";
import { parseMainlineWatermark, mainlineWatermarkKey, MAINLINE_DIVERT_EPISODE_PREFIX, MAINLINE_DEFER_STREAK_PREFIX, MAINLINE_BRANCH_TRUST_PREFIX, mainlineBranchTrustKey, goneBranchLedgerBoundaryKey, GONE_BRANCH_LEDGER_BOUNDARY_PREFIX, type MainlineWatermark } from "./git/mainline-watch.js";
import { resolveTrustedToplevel, type CommondirTrustPin, type WorktreeIdentityRecord } from "./git/bounded.js";
import { literalRepoPathKey } from "./git/repo-lock.js";
// `secretEnvelopeByteLength` (card 82b22817) is the ONE deliberate exception to this file never touching
// crypto: it derives a SIZE from the ciphertext's own structure, never decrypts, never sees plaintext —
// see toQuestion's own comment at `credentialByteLength` for why this stays consistent with "this layer
// never decrypts, logs, or otherwise touches the plaintext" (answerCredentialQuestion's doc, above).
import { secretEnvelopeByteLength } from "./keys/envelope.js";
import { isValidCredentialEnvVarName } from "./keys/credentialSessionEnv.js";

/**
 * The REAL production database — `~/.loom/loom.db`, independent of any LOOM_HOME override. A worker
 * once wiped this by running a daemon integration test with no env set (the test's bare `new Db()`
 * opened it and DELETE'd everything). This is the last-line backstop against that class of accident.
 * Deliberately the RAW, unresolved path — {@link normalizeForProdDbCompare} is what both sides of the
 * comparison go through, at compare time, not here.
 */
const REAL_PROD_DB_PATH = path.join(os.homedir(), ".loom", "loom.db");

/**
 * Canonicalize a path for comparison against {@link REAL_PROD_DB_PATH}: resolve through the real
 * filesystem (`realpathSync.native`, which follows a symlink/junction/subst/8.3 alias to its real
 * target) when the path exists, else fall back to a plain `path.resolve` — then, on win32 ONLY, fold
 * case, since Windows paths are case-insensitive but a bare string compare is not (card 45fba6cf: a
 * differently-cased LOOM_HOME, or an explicit `--db`/constructor path typed in a different case, must
 * still be recognized as the same real prod DB).
 */
function normalizeForProdDbCompare(p: string): string {
  const resolved = realpathOrResolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** True when this process is marked as a test run (the test guard / `test:daemon` wrapper sets these). */
export function inTestMode(): boolean {
  return process.env.LOOM_TEST === "1" || process.env.NODE_ENV === "test";
}

/**
 * True when THIS process's own entry script (`process.argv[1]`) resolves inside
 * `packages/daemon/test/` — i.e. it looks like a direct `node test/<file>.mjs` run. Deliberately
 * independent of every env var: `inTestMode()` only reports true once something (a test file's own
 * `import "./_guard.mjs"`, or the `test:daemon` runner) has already SET LOOM_TEST/NODE_ENV — which is
 * exactly the opt-in step a brand-new test file can forget. This check instead looks at WHAT is
 * running, not at any flag a caller had to remember to raise, so it holds even for a test file that
 * imports nothing and sets nothing — the precise shape of the 2026-06-04 incident (a bare `node
 * test/<file>.mjs`, no env at all). A production boot's entry script is the built `dist/index.js`,
 * which never resolves under this dir, so this is a no-op outside the test suite.
 */
function looksLikeDirectTestInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const resolvedEntry = realpathOrResolve(entry);
  const resolvedTestDir = realpathOrResolve(DAEMON_TEST_DIR);
  const rel = path.relative(resolvedTestDir, resolvedEntry);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function realpathOrResolve(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

// @decision 0a03059e — this flag must stay a code-only call from index.ts, never an ambient env var:
// an ad-hoc script's environment must never be able to self-declare as the daemon.
let daemonProcessDeclared = false;

/** Call once, before the daemon's own `new Db()` — the one legitimate way to flip the flag above. */
export function declareDaemonProcess(): void {
  daemonProcessDeclared = true;
}

/**
 * Prod-guard chokepoint: decide whether THIS process may open {@link REAL_PROD_DB_PATH}. A test marker
 * (or what looks like a direct test-file invocation) always refuses with no override; failing that,
 * either the daemon's own declaration or an explicit CODE opt-in allows it; anything else refuses by
 * default. Deliberately NO env-var opt-in (card 45fba6cf): `<LOOM_HOME>/.env` is loaded into the
 * daemon's own env, and every spawned agent session inherits `process.env` — an env var would let one
 * operator setting it once re-expose the real DB to every ad-hoc script in every agent session.
 */
function assertProdDbOpenAllowed(file: string, allowProdDb?: boolean): void {
  if (normalizeForProdDbCompare(file) !== normalizeForProdDbCompare(REAL_PROD_DB_PATH)) return;

  if (inTestMode() || looksLikeDirectTestInvocation()) {
    throw new Error(
      "refusing to open the prod DB (~/.loom/loom.db) from a daemon test (LOOM_TEST/NODE_ENV=test, or a " +
        "direct `node test/*.mjs` invocation) — set LOOM_HOME=<temp> so tests get an isolated database",
    );
  }

  if (daemonProcessDeclared) return;
  if (allowProdDb === true) return;

  throw new Error(
    "refusing to open the prod DB (~/.loom/loom.db) — this process never declared itself the daemon " +
      "boot and never opted in. If this IS the real daemon boot, call declareDaemonProcess() before " +
      "opening Db. If this is a deliberate, one-off script against the live DB, pass { allowProdDb: true } " +
      "to the Db constructor — and set LOOM_HOME=<temp> instead if you did not actually mean to touch " +
      "the live database.",
  );
}
import type {
  Project, Agent, AgentListItem, Session, Task, ProjectConfigOverride, PlatformConfigOverride, Profile,
  ProcessState, Resumability, SessionListItem, SessionRole,
  OrchestrationEvent, OrchestrationEventKind, ScheduleHistoryPage, ScheduleHistoryEntry, Schedule, Wake, PollJob, EventTrigger, EventTriggerEventKind, WebhookSourceType, Question, QuestionInboxItem, QuestionState, QuestionType, PermissionScope, ProvisionTarget, FulfillmentTarget, QuestionAttachment, QuestionAttachmentKind, PendingBinding, PresetPrompt, PresetPromptSuggestion, DeliveredCredentialSummary,
  CompanionBinding, CompanionAllowedSender, CompanionVoicePref, CompanionMessage, CompanionConversationSummary, CompanionRoute,
  CompanionCapabilityGrant,
  ApiKey, ApiKeyStatus, ApiKeyCaps, GatewayToken, GatewayTokenStatus, AgentRun, RunStatus, RunEvent, RunEventKind, KanbanColumn,
  UsageHistoryTotals, UsageHistoryProject, UsageHistoryAgent,
  UsageSample, SessionUsageTotals, SessionUsageProject, SessionUsageAgent, SessionUsageDay, SessionUsageSession, SessionUsageTask,
  ConnectionAuthScheme, CapabilityGrant, CapabilityProvisionKind, CodexProvider,
  ProjectLink, ProjectMemoryEntry, ProjectMemoryHistoryEntry, ProjectMemoryWriter,
  DeferredItem, DeferredItemStatus, TaskRelationType,
  GateHistoryPage, GateHistoryRow, GateOutcome, GateType,
  RepoRegistryEntry, PlatformConfigHistoryEntry, ProjectConfigHistoryEntry,
} from "@loom/shared";
import type { CapabilityDefRow } from "./capabilities/registry.js";
import { edgesAfterPatch, type EdgeBits, type EdgePatch } from "./tasks/edge-state.js";
import { matchingCardPolicyIds } from "./tasks/title-guard.js";
import type { MergeGateOutcomeEntry, MailAccess } from "@loom/shared";
import { parseSendGrant, narrowSendGrant } from "./mail/sendGrant.js";
import { COUNTED_SEND_OUTCOMES, MAIL_DRAFTS_MAX_PER_HOUR, MAIL_REFUSALS_LOGGED_MAX_PER_HOUR } from "./mail/sendOutcomes.js";
import { emptyMergeGateState, type MergeGateState } from "./orchestration/merge-gate-interval.js";
import { clampRateLimitDeadline } from "./orchestration/usage-limit.js";
import type { ComputeHostRow, HostJobRow, HostRole, JobArgSpec, ProjectHostSettingRow } from "./hosts/types.js";
import { unionConnections, unionCapabilities, SSH_APPROVAL_ACTION_PREFIX, parseCardPolicies, stripRetiredPlatformConfigKeys, sanitizeHookContextWindow } from "@loom/shared";
import { isOwnerHeldTaskTitle, describeCron, cacheHitRatio, maskSessionEnvRecord, redactAlertWebhookInConfig, isProjectMemoryExpired, projectedAttachmentKind } from "@loom/shared";
import { mintApiKey, parseApiKey, verifySecret, mintPairingCode as mintPairingToken, mintGatewayToken, parseGatewayToken } from "./keys/hash.js";
import { computeFailureUpdate, isLockedOut, type LockoutState } from "./security/lockout.js";
import { findControlCharViolation, stripEscapeAndControlChars, type ControlByteClass } from "./security/control-chars.js";
// companion/types.ts has zero runtime imports of its own, so importing its runtime VALUES
// (isLikelyGroupTelegramChatId/isNonNumericTelegramChatId/InvalidTelegramChatIdError, cards 61e33b99 +
// 94754bbe) alongside the type-only CompanionReminder can never form a runtime cycle with the companion/*
// modules that import `Db` from here. CompanionReminder.route reuses THIS module's CompanionRoute (never a
// duplicate route type, unlike Wake/CompanionBinding's shared/types.ts twins).
import { isLikelyGroupTelegramChatId, isNonNumericTelegramChatId, InvalidTelegramChatIdError, type CompanionReminder } from "./companion/types.js";
import { resolveIdPrefix, type IdPrefixResult } from "./id-prefix.js";

/**
 * The ONE definition of "an answered Request `question_pull` can deliver": `state = 'answered'` and NOT an
 * ssh-approval hold (that answer reaches its worker through the `[loom:ssh-approval-answered]` nudge and
 * `ssh_exec`'s own claim, never `question_pull`, so it stays 'answered' for the life of its grant).
 * Every pull variant, the answered-stuck watchdog and the restart notice's peek
 * (`Db.hasPullableAnsweredQuestionForAgent`) interpolate THIS fragment, so they cannot drift apart.
 * @decision 38ef3d5f — do not re-spell the ssh-approval exclusion at a call site (or count raw
 * `state === "answered"` rows to decide "has something to pull"): a second copy made the restart notice
 * claim an unpullable answer forever. `alias` is the questions-table alias ("" for none).
 */
export function pullableAnsweredWhere(alias = ""): string {
  const p = alias ? `${alias}.` : "";
  return `${p}state = 'answered' AND (${p}permission_action IS NULL OR substr(${p}permission_action, 1, ${SSH_APPROVAL_ACTION_PREFIX.length}) != '${SSH_APPROVAL_ACTION_PREFIX}')`;
}

/**
 * The atomic result of a companion pairing-code redemption (db layer). A single silent `rejected` covers
 * EVERY failure (wrong/expired/consumed/locked-out/grant-type-or-session mismatch/route-collision) so the
 * caller can surface the SAME reject as any unallowlisted inbound — no pairing oracle. On success the grant
 * is applied + the code consumed in ONE transaction; `bound` carries the freshly-created dm binding so the
 * gateway can live-sync its in-memory routing map.
 */
export type PairingRedeemResult =
  | { outcome: "rejected" }
  // `flaggedNonPrivate` is NOT always false here (card 7578dea2, superseded by 61e33b99, refined by
  // c7d7b43a): the binding was just (re)created by upsertCompanionBinding, which computes this field FRESH
  // via isLikelyGroupTelegramChatId for a genuinely NEW route — a dm-bind redemption whose chatId is a
  // negative Telegram id is flagged in THIS result, not reset to false. For an idempotent SAME-ROUTE
  // re-pair (the same chatId + scope this session was already bound to), it instead PRESERVES whatever the
  // existing row held, same as any other same-route re-bind. Carried through so a caller never has to
  // reason about whether an omitted field here means "false" or "not yet known". See
  // docs/decisions/61e33b99-boot-time-preflag-group-dm-bindings.md and
  // docs/decisions/c7d7b43a-companion-binding-ownership-and-runtime-flag-persistence.md.
  | ({ outcome: "bound"; sessionId: string; scope: "dm" | "group"; flaggedNonPrivate: boolean } & CompanionRoute)
  | { outcome: "sender-added"; sessionId: string };

/**
 * A durable Companion RUN config row (Companion epic Phase 3) as stored/read at the DB layer. Carries the
 * ENCRYPTED bot token (`botTokenBlob`, envelope ciphertext) for the boot resolver to decrypt — this shape
 * is DAEMON-INTERNAL and must NEVER be returned over REST (the REST layer masks to CompanionConfigMasked,
 * exposing only configured + last-4). Home is deliberately absent — it stays in app_meta, keyed PER
 * SESSION (getCompanionHome(sessionId)/setCompanionHome(sessionId, …)), never a cross-session singleton.
 */
export interface CompanionConfigRow {
  sessionId: string;
  /** Envelope ciphertext, or the EMPTY STRING for an in-app-only companion (no bot token stored). */
  botTokenBlob: string;
  channel: string;
  allowedChatId: string;
  chatScope: "dm" | "group";
  heartbeatIntervalMinutes: number;
  heartbeatPrompt: string | null;
  enabled: boolean;
  /** The companion's given (human-friendly) name, or "" when never named. Baked into the assistant's
   *  startup prompt at creation (composeAssistantStartupPrompt) — not re-injected on resume. */
  name: string;
  /**
   * Provision provenance: TRUE ⇒ the `/api/companion/provision` endpoint minted the bound session, so
   * deleting this config also retires that session. FALSE (env bootstrap / a human-bound pre-existing
   * session) ⇒ the session outlives the config on delete. Backfills to 0 on legacy rows.
   */
  provisioned: boolean;
  createdAt: string;
  updatedAt: string;
  /**
   * Zero-reply detector (card 48e8d289): the session's `turn_seq` (sessions.turn_seq — the same
   * completed-turn counter `onTurnCompleted` bumps) as of the last successful `chat_reply` delivery, or
   * as of the first health-check observation for a session that has never (yet) had one — see
   * companion/reply-watch.ts's lazy-baseline doc. NULL means "not yet observed" (a brand-new row before
   * its first onTurnCompleted tick, or a pre-migration legacy row).
   */
  lastChatReplyTurnSeq: number | null;
  /**
   * The `turn_seq` at which a zero-reply alert was last emitted for the CURRENT streak, or NULL when no
   * alert is currently active. Cleared back to NULL whenever `lastChatReplyTurnSeq` advances (a reply
   * landed, ending the streak) — see `recordCompanionChatReply`. Dedupes `companion_zero_reply_detected`
   * to at most one emission per streak, mirroring `companion_heartbeat_deferred`'s once-per-streak rule.
   */
  zeroReplyAlertTurnSeq: number | null;
  /**
   * TRUE ⇒ this session held a binding at some point during this config row's lifetime, OR held one
   * already at the row's creation. Gates `factory.ts`'s re-seed-on-empty-bindings path so a deliberate
   * owner revoke (deleting every binding) is never undone by the next gateway build. Set at the
   * `upsertCompanionBinding` write chokepoint for every writer (env bootstrap, REST bind, pairing
   * redemption, provision); for the one case that write can't reach (no `companion_config` row exists
   * yet), derived from `EXISTS(a binding for this session)` at `upsertCompanionConfig`'s own
   * first-INSERT instead — see that method for why this is now the UNCONDITIONAL computation, never a
   * caller-passed value.
   *
   * Known, accepted limitation of the "or held one already at creation" half: a REST bind on an
   * unprovisioned session, followed by deleting that same binding, followed by the session's FIRST config
   * POST, reads zero bindings at insert time and seeds `false` — even though a binding for that
   * `allowedChatId` existed, briefly, earlier in the session's life. Not a bug: the owner is at that point
   * creating a config that names the very chat they're about to be (re-)seeded into, which is
   * intent-consistent, not a silent re-arm of something they revoked.
   *
   * @decision 3d19ecc7 — the chokepoint (or, at a genuine first INSERT, the EXISTS-derived default) is the
   * ONLY place this is ever set; never reintroduce a second caller-side mark.
   */
  bindingsSeeded: boolean;
  /**
   * Card 1837a542: TRUE ⇒ the owner opted this Companion into an AUTOMATIC recycle (the same path as the
   * human Recycle button) when the context watcher finds its context exhausted. Default FALSE; written only
   * by the human REST route (`setCompanionAutoRecycle`), never by `upsertCompanionConfig` (an ordinary
   * config write leaves it untouched) and never reachable from any MCP surface.
   */
  autoRecycleOnExhaustion: boolean;
}

/**
 * A stored Connection row (owner-controlled encrypted credential store, agent-tooling epic P1, extended
 * P5a) as read at the DB layer — carries the ENCRYPTED `secretBlob` (envelope ciphertext; for an `oauth2`
 * row this is the JSON token bundle `{clientSecret,accessToken,refreshToken,expiresAt}`, still ONE
 * envelope blob) that `connections/store.ts` decrypts only on the authenticated-request seam (P2) or the
 * refresh-on-use seam (P5a). This shape is DAEMON-INTERNAL and must NEVER be returned over REST or to any
 * MCP tool — the REST layer masks to `ConnectionMetadata` (never the secret/token bundle).
 */
export interface ConnectionRow {
  id: string;
  name: string;
  host: string;
  authScheme: ConnectionAuthScheme;
  /** Envelope ciphertext (v1:iv:tag:ct) — NEVER plaintext. */
  secretBlob: string;
  createdAt: string;
  /** `oauth2` rows only — NON-SECRET provider template slug ("google"|"github"|"custom"). NULL otherwise. */
  provider: string | null;
  /** `oauth2` rows only — NON-SECRET OAuth client id. NULL otherwise. */
  clientId: string | null;
  /** `oauth2` rows only — NON-SECRET provider authorization endpoint. NULL otherwise. */
  authUrl: string | null;
  /** `oauth2` rows only — NON-SECRET provider token endpoint. NULL otherwise. */
  tokenUrl: string | null;
  /** `oauth2` rows only — NON-SECRET space-joined scope list. NULL otherwise. */
  scopes: string | null;
  /** `oauth2` rows only — NON-SECRET ISO expiry of the CURRENT access token; NULL until the first exchange. */
  tokenExpiresAt: string | null;
  /** `oauth2` rows only — true when a refresh attempt failed and consent must be redone. Always false otherwise. */
  oauthNeedsReauth: boolean;
  /** Project scope (card f2abce7e): null = global (every pre-f2abce7e row), else bound to one project. */
  projectId: string | null;
  /** `ssh` rows only (design record a3d5c7f4) — NON-SECRET remote port (default 22 at create time). NULL
   *  on every pre-ssh row. */
  sshPort: number | null;
  /** `ssh` rows only — NON-SECRET remote username. NULL on every pre-ssh row. */
  sshUser: string | null;
  /** `ssh` rows only — NON-SECRET SHA256 host-key fingerprint ("SHA256:<base64>"), captured and
   *  human-confirmed at create time (a stored pin, never re-derived at this layer). NULL on every pre-ssh row. */
  sshHostKeyFingerprint: string | null;
  /** `ssh` rows only — true = read-only (default ON at create time). Meaningless on a non-ssh row (always
   *  reads true there via the column's own NOT NULL DEFAULT — never consulted for one). */
  sshReadOnly: boolean;
  /** `ssh` rows only (card b2229239) — true = the owner opted this connection into quoted/piped commands
   *  (owner's attestation that the remote login shell is POSIX sh-compatible). Default false; decoded
   *  FAIL-CLOSED (only an explicit 1 is true). Never consulted while `sshReadOnly` is true. */
  sshShellSyntax: boolean;
  /** `ssh` rows only — NON-SECRET JSON-encoded `SshCommandRule[]` command allowlist. `'[]'` on a non-ssh row. */
  sshCommandAllowlist: string;
  /** `ssh` rows only — NON-SECRET JSON-encoded `SshCommandRule[]` risky-command pattern list (the shipped
   *  default at create time, owner-editable thereafter). `'[]'` on a non-ssh row. */
  sshRiskyPatterns: string;
  /** api-key/bearer rows only (card 1d882a8c) — true = the owner opted this connection into plain `http://`
   *  for a private/LAN host. Default false (every pre-card row). Decoded FAIL-CLOSED: only an explicit 1. */
  allowPlainHttp: boolean;
  /** api-key rows only (card 0683ac4d) — the owner-chosen request header that carries the secret; NULL =
   *  the default `X-API-Key`. NON-secret; validated by `connections/apiKeyHeader.ts`, never agent-writable. */
  apiKeyHeader: string | null;
  /** `mail` rows only (card 20eee6b2) — NON-secret JSON-encoded `MailConnectionConfig`; NULL on every other
   *  row and on every pre-card row. The password is the row's envelope-encrypted `secretBlob`. */
  mailConfig: string | null;
}

/**
 * A stored WebhookEndpoint row (agent-tooling epic P5b, card 8fbedcac) as read at the DB layer — carries
 * the ENCRYPTED `secretBlob` (envelope ciphertext, same shape as `ConnectionRow.secretBlob`). This shape
 * is DAEMON-INTERNAL and must NEVER be returned over REST or to any MCP tool — the REST layer masks to
 * `WebhookEndpointMetadata` (never the secret).
 */
export interface WebhookEndpointRow {
  id: string;
  path: string;
  name: string;
  sourceType: WebhookSourceType;
  /** Envelope ciphertext (v1:iv:tag:ct) — NEVER plaintext. */
  secretBlob: string;
  mode: "wake" | "spawn";
  targetSessionId: string | null;
  agentId: string | null;
  enabled: boolean;
  createdAt: string;
  lastFiredAt: string | null;
}

/** One stored secret's envelope ciphertext + display identity (card 6ad95cfe, `Db.listSealedSecretRows`).
 *  Daemon-internal: `blob` never leaves the process. */
export interface SealedSecretRow {
  kind: "connection" | "webhook" | "companion" | "delivered" | "question";
  id: string;
  name: string;
  projectId: string | null;
  blob: string;
  revoked: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  vault_path TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  archived_at TEXT,
  -- Reserved/system project flag (the seeded "Loom Platform" home). 1 = hidden from the project
  -- picker (listProjects) but still admin/Mission-Control visible. Added to existing DBs via the
  -- idempotent migration below; NOT NULL + constant DEFAULT 0 backfills legacy rows to 0 (ordinary).
  reserved INTEGER NOT NULL DEFAULT 0,
  -- Reference-only repos a manager + its workers may READ but never own (JSON array of absolute host
  -- paths); repoPath stays the one primary repo. Added to existing DBs via the idempotent migration
  -- below; NOT NULL + constant DEFAULT '[]' backfills legacy rows to [] (mirrors connections/capabilities).
  reference_repos TEXT NOT NULL DEFAULT '[]',
  -- Deliberate no-build-gate declaration (card 58b0bb60): suppresses the per-merge "unverified: no
  -- gateCommand" warning for a project with no buildable code. Added to existing DBs via the idempotent
  -- migration below; NOT NULL + constant DEFAULT 0 backfills legacy rows to 0 (still warns, unchanged).
  no_gate_by_design INTEGER NOT NULL DEFAULT 0,
  -- Deny-glob merge-review warning (card d5d3bdc9): JSON array of globs that flag a WARNING (never a
  -- block) when worker_merge's branch diff ADDS a file under one. Added to existing DBs via the
  -- idempotent migration below; NOT NULL + constant DEFAULT backfills legacy rows to the same
  -- mockups/-catching default new projects get (unlike reference_repos, this default is non-empty).
  deny_globs TEXT NOT NULL DEFAULT '["mockups/**"]',
  -- Multi-repo epic (49136451) phase 1: WRITABLE repo registry (JSON array of {key,path,gateCommand?}),
  -- distinct from reference_repos (read-only). repo_path stays the one PRIMARY repo. Added to existing
  -- DBs via the idempotent migration below; NOT NULL + constant DEFAULT '[]' backfills legacy rows to []
  -- (mirrors reference_repos exactly).
  repos TEXT NOT NULL DEFAULT '[]',
  -- Card b98957e9: explicit vault-only fact, set once at creation; never re-derive it from
  -- repo_path/vault_path/isGitRepo again (see docs/decisions/b98957e9-…md — that heuristic
  -- misclassified a vault-only project the moment its folder became a git repo). Added to existing DBs
  -- via the idempotent migration below, which ALSO one-time-backfills legacy rows (see
  -- backfillVaultOnlyOnce) — NOT NULL + constant DEFAULT 0 here only covers a FRESH install, which
  -- never has pre-existing rows to backfill.
  vault_only INTEGER NOT NULL DEFAULT 0
);
-- Profiles (platform-level rig: role + model + permission-delta + skill-subset + icon). NO project
-- FK — a profile is cross-project, reused by agents across projects. allow_delta/skills are JSON text.
-- the description column is a UI-only blurb (NEVER injected); the startup prompt comes from the agent.
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT,                              -- NULL = plain | 'manager' | 'worker' | 'platform'
  description TEXT NOT NULL DEFAULT '',   -- human-facing blurb (UI only; never injected)
  allow_delta TEXT NOT NULL DEFAULT '[]', -- JSON string[] (permission allowlist delta)
  skills TEXT,                            -- JSON string[] | NULL (NULL = deliver all skills)
  model TEXT,                             -- model id | NULL (NULL = engine default)
  icon TEXT,                              -- UI icon | NULL
  browser_testing INTEGER NOT NULL DEFAULT 0, -- opt-in: inject a per-session Playwright MCP at spawn
  document_conversion INTEGER NOT NULL DEFAULT 0, -- opt-in: inject a per-session markitdown MCP at spawn
  restricted_tools INTEGER NOT NULL DEFAULT 0, -- opt-in: append the curated dangerous native tools to --disallowedTools at spawn (blast-radius control)
  no_commit INTEGER NOT NULL DEFAULT 0, -- declared no-commit role: 0-commit done auto-retires + skips the forgot-to-commit warning (lifecycle-only)
  connections TEXT NOT NULL DEFAULT '[]', -- JSON string[] of P1 connection ids the authenticated_request tool may use; [] = no access (unlike skills, absent/empty is NOT "all")
  -- agent-tooling P4: registry-capability grants (JSON {slug, connectionId?}[]) — RAW passthrough, never
  -- pre-bridged with browser_testing/document_conversion (see resolveProfileCapabilities). [] = none.
  capabilities TEXT NOT NULL DEFAULT '[]',
  -- bundled-profile customization base snapshot: JSON of the shipped def (sans id) at the user's last
  -- sync. NULL = unset (falls back to shipped at read time, like a missing skill base). Backfilled at boot
  -- by seedProfileBaseSnapshots for bundled-by-name rows; advanced on adopt/reset. Computed state only.
  base_snapshot TEXT,
  -- Multi-harness epic (df1f94b0) Phase 1, card 353f6dc4: which vendor CLI a session under this rig
  -- spawns as. NULL = "claude" (today's only harness, byte-identical spawn) — HUMAN-set only, same
  -- trust class as gateCommand (selects which binary gets spawned).
  harness TEXT,
  -- Card 2ef54430: opt-in custom codex model-provider endpoint (JSON {id,baseUrl?,connectionId?}). NULL =
  -- none. HUMAN-set only. Holds a Connection REFERENCE, never a key.
  codex_provider TEXT,
  -- Card dd0f334b: the human-chosen read-only Thunderbird folder allowlist (JSON {folders:[{account,path}]}).
  -- NULL = no mail access. HUMAN-set only. No index on this column.
  mail_access TEXT
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  startup_prompt TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  -- nullable Profile ref (also added to existing DBs via the idempotent migration below).
  -- plain TEXT (no FK), matching the migration's ADD COLUMN so fresh + migrated DBs converge.
  profile_id TEXT,
  -- Agent Runs R1: marks an agent API-exposable (allowlist-eligible). NOT NULL + constant DEFAULT 0 is
  -- legal on ALTER TABLE ADD COLUMN, so legacy rows backfill to 0 (not an endpoint). Fully additive —
  -- the flag changes NO spawn behavior. io_schema is an OPTIONAL JSON blob (NULL on non-endpoint agents).
  endpoint INTEGER NOT NULL DEFAULT 0,
  io_schema TEXT,
  -- Card caca806c: THE canonical home for the authenticated-egress connection-id allowlist + registry-
  -- capability grants (moved off profiles -- a profile is a shared cross-project rig, a Connection is
  -- already project-scoped). [] = no access (NOT "all"), mirrors the profile columns' own default/shape.
  connections TEXT NOT NULL DEFAULT '[]',
  capabilities TEXT NOT NULL DEFAULT '[]'
);
-- Agent Runs R1: project-scoped API keys (durable, hashed at rest — NEVER plaintext). The secret is a
-- salted SHA-256 (salt+hash columns); the plaintext is shown to the human ONCE at create/rotate. A key
-- binds a project to an allowlist of its endpoint=true agents (JSON id array) + per-key caps + status.
-- Brand-new table ⇒ CREATE TABLE IF NOT EXISTS is itself the additive migration (no ALTER needed); an
-- existing DB simply gains an empty table on next boot. HUMAN-managed only (loopback REST) — no MCP tool.
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL DEFAULT '',
  salt TEXT NOT NULL,                                   -- per-key random salt (hex)
  hash TEXT NOT NULL,                                   -- salted SHA-256 of the secret (hex) — never plaintext
  endpoint_agent_ids TEXT NOT NULL DEFAULT '[]',        -- JSON string[] of allowlisted endpoint-agent ids
  max_concurrent_runs INTEGER,                          -- per-key caps (NULL = uncapped); R3/R4 enforce
  daily_token_cap INTEGER,
  daily_spend_cap REAL,
  status TEXT NOT NULL DEFAULT 'active',                -- 'active' | 'paused' | 'revoked'
  created_at TEXT NOT NULL,
  rotated_at TEXT
);
-- Access-story Phase B (card 56ffe50a): the gateway token — the daemon-GLOBAL credential (v1 is a
-- single token, but the store allows more than one row) that authorizes a Tier-1 request over a
-- non-loopback remote bind (see gateway/trust-tier.ts). Modeled on api_keys (salted-hash at rest,
-- plaintext returned ONCE) but deliberately a SEPARATE table, not a reused api_keys row: a gateway
-- token has no project (api_keys.project_id is NOT NULL — a nullable-project hack would blur two
-- distinct credential kinds under one table) and no endpoint-agent allowlist / usage caps. Brand-new
-- table ⇒ CREATE TABLE IF NOT EXISTS is itself the additive migration (no ALTER needed); an existing
-- DB simply gains an empty table on next boot. HUMAN-managed only (loopback REST) — no MCP tool.
CREATE TABLE IF NOT EXISTS gateway_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  salt TEXT NOT NULL,                                   -- per-token random salt (hex)
  hash TEXT NOT NULL,                                   -- salted SHA-256 of the secret (hex) — never plaintext
  status TEXT NOT NULL DEFAULT 'active',                -- 'active' | 'paused' | 'revoked'
  created_at TEXT NOT NULL,
  rotated_at TEXT
);
-- Agent Runs R2: ephemeral AgentRun records (one row per endpoint-agent invocation). Brand-new table ⇒
-- CREATE TABLE IF NOT EXISTS is itself the additive migration (no ALTER), exactly like api_keys; an
-- existing DB simply gains an empty table on next boot. key_id is NULL in R2 (runs are started
-- internally; R3's keyed REST sets it). input/schema/result/usage are JSON text; session_id is the 1:1
-- ephemeral run session driving the run. Runs do NOT resume — an interrupted one is failed at boot.
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  session_id TEXT,                                      -- the ephemeral run session (1:1; NULL pre-spawn)
  key_id TEXT,                                          -- triggering API key (NULL in R2; R3 sets it)
  status TEXT NOT NULL DEFAULT 'queued',                -- queued|starting|running|completed|failed|timed_out|cancelled
  input_json TEXT NOT NULL DEFAULT 'null',              -- caller input (JSON)
  schema_json TEXT,                                     -- caller-supplied JSON Schema (NULL ⇒ freeform)
  result_json TEXT,                                     -- submit_result payload (NULL until completed)
  usage_json TEXT,                                      -- usage snapshot at teardown (NULL until then)
  transcript_ref TEXT,                                  -- retained transcript snapshot pointer
  error TEXT,                                           -- terminal error detail (failed/timed_out)
  -- Agent Runs R3: caller-supplied webhook URL (POSTed the run summary on a terminal transition) + the
  -- per-key idempotency token. Both NULL on R2 internal runs. Brought to existing R2 DBs by migrateRuns()
  -- (additive ALTER, exactly like the other post-phase migrations); fresh DBs get them via this CREATE.
  webhook_url TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
-- Agent Runs follow-up #1: a run-scoped audit trail. Brand-new ⇒ CREATE TABLE IF NOT EXISTS is itself the
-- additive migration (no ALTER), exactly like the runs/api_keys tables; an existing DB simply gains an empty
-- table on next boot. Captures the genuinely-invisible case: a 429 cap-rejection at POST /api/runs that makes
-- NO run row. Distinct from orchestration_events (manager-tree shaped, manager_session_id NOT NULL, readers
-- session-keyed) — a cap-reject has no session. key_id/run_id are nullable (a cap_rejected carries the
-- throttled key but no run); detail_json is kind-specific JSON. Run lifecycle stays on the runs row.
CREATE TABLE IF NOT EXISTS run_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  key_id TEXT,                                          -- the key the event concerns (NULL if not key-scoped)
  run_id TEXT,                                          -- the run it concerns (NULL for cap_rejected — none made)
  kind TEXT NOT NULL,                                  -- cap_rejected (+ optional future lifecycle markers)
  detail_json TEXT,                                    -- kind-specific JSON ({cap,limit,observed,agentId})
  created_at TEXT NOT NULL
);
-- Session usage telemetry (epic c9924bcd): an append-only time-series of each INTERACTIVE session's
-- BILLED usage, sampled by the daemon's background sampler (card B) — token-free (it reads transcript
-- JSONL the engine already writes; no agent turn). Each row is a per-interval DELTA (additive): the
-- token/cost columns are the CHANGE since that session's previous sample, so a windowed/bucketed SUM is
-- genuine usage with NO read-time monotonicity math (the sampler computes the deltas + handles
-- transcript-rotation resets). Brand-new table ⇒ CREATE TABLE IF NOT EXISTS is itself the additive
-- migration (no ALTER), exactly like runs/run_events; an existing DB simply gains an empty table on next
-- boot. agent_id/model are nullable (defensive); ts is the ISO instant the sample was taken. Pruned past
-- usageSampleRetentionDays by pruneUsageSamples. task_id (card 58d5a36f) is a MIGRATION-added column —
-- see migrateUsageSamples() — deliberately absent from this base CREATE TABLE so a base-schema index
-- can never reference it (the standing schema-change rule); its own index is created inside that
-- migration instead, mirroring migrateSessions()'s idx_sessions_parent.
CREATE TABLE IF NOT EXISTS session_usage_samples (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  agent_id TEXT,                                       -- nullable (defensive); LEFT JOIN agents for a display name
  model TEXT,                                          -- model id billed for this delta (NULL if unknown)
  ts TEXT NOT NULL,                                    -- ISO instant the sample was taken
  input_tokens INTEGER NOT NULL DEFAULT 0,             -- per-interval DELTAS (NOT cumulative) — sum directly
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0                     -- best-effort priced delta (unpriced model ⇒ 0)
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  engine_session_id TEXT,
  -- @decision 08c81809 — durable counterpart to PtyHost.hasReachedReady (in-memory only, lost on
  -- restart): the ISO instant markReady first latched, or NULL if never. See Session.reachedReadyAt's
  -- own doc for why this, not engine_session_id, is the correct boot-time recycle-settle discriminator.
  reached_ready_at TEXT,
  title TEXT,
  cwd TEXT NOT NULL,
  process_state TEXT NOT NULL DEFAULT 'none',
  resumability TEXT NOT NULL DEFAULT 'unknown',
  busy INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_activity TEXT NOT NULL,
  last_error TEXT,
  -- phase-2 orchestration (also added to existing DBs via the idempotent migration below)
  role TEXT,
  -- opt-in browser-automation, pinned at spawn from the session's Profile (mirrors role): a
  -- per-session Playwright MCP is injected iff 1. Carried across every respawn (resume/fork/recycle).
  browser_testing INTEGER NOT NULL DEFAULT 0,
  -- opt-in document-conversion, pinned at spawn from the session's Profile (mirrors browser_testing): a
  -- per-session markitdown MCP is injected iff 1. Carried across every respawn (resume/fork/recycle).
  document_conversion INTEGER NOT NULL DEFAULT 0,
  -- restricted-tools, pinned at spawn from the session's Profile (mirrors browser_testing): the curated
  -- dangerous native tools are appended to --disallowedTools iff 1. Carried across every respawn.
  restricted_tools INTEGER NOT NULL DEFAULT 0,
  -- declared no-commit role, pinned at spawn from the session's Profile (mirrors browser_testing): NO
  -- spawn-time effect — read by the worker_report lifecycle (0-commit done auto-retires + skips the
  -- forgot-to-commit warning). Carried across every respawn (resume/fork/recycle).
  no_commit INTEGER NOT NULL DEFAULT 0,
  -- profile-resolved skill subset pinned at fresh spawn (JSON array of skill names); NULL = deliver all
  -- skills (today's behavior). Carried verbatim across every respawn (resume/fork/recycle) like role.
  skills TEXT,
  -- profile-resolved authenticated-egress connection-id allowlist, pinned at fresh spawn (mirrors
  -- browser_testing, NOT skills): '[]' = no access (the secure default — unlike skills, empty here is
  -- never "all"). Carried across every respawn (resume/fork/recycle).
  connections TEXT NOT NULL DEFAULT '[]',
  -- agent-tooling P4: registry-capability grants pinned at spawn (JSON {slug, connectionId?}[]), carried
  -- across every respawn (resume/fork/recycle) like browser_testing. [] on every legacy row (byte-identical).
  capabilities TEXT NOT NULL DEFAULT '[]',
  -- Multi-harness epic (df1f94b0) Phase 1, card 353f6dc4: which vendor CLI this session's pty runs,
  -- pinned at spawn from the session's Profile (mirrors browser_testing) and carried across every
  -- respawn (resume/fork/recycle) so a resumed Codex worker never silently respawns as claude. Nullable,
  -- no DEFAULT (mirrors repo_key's shape): NULL means "claude" — every legacy row keeps today's exact
  -- behavior with zero data migration.
  harness TEXT,
  -- Card 2ef54430: the codex model-provider endpoint pinned at spawn (JSON {id,baseUrl?,connectionId?}),
  -- carried across resume/recycle like harness. NULL on every legacy row. No index on this column.
  codex_provider TEXT,
  -- Card dd0f334b: the pinned read-only Thunderbird folder allowlist (JSON), read LIVE by the loom-mail
  -- router on every call. NULL on every legacy row. No index on this column.
  mail_access TEXT,
  parent_session_id TEXT,
  task_id TEXT,
  worktree_path TEXT,
  branch TEXT,
  -- Card b866ab64: for a REVIEW spawn only, the sha this worker's branch was actually forked from (the
  -- reviewed branch's tip at spawn time) — see Session.reviewBaseSha's doc. NULL on every non-review spawn.
  review_base_sha TEXT,
  -- @decision 0eaaa693 — the worker's recorded cut base (fork point); see Session.cutBaseSha's doc.
  -- Nullable, no DEFAULT: NULL on every legacy row, grandfathered (never enforced) at merge time.
  cut_base_sha TEXT,
  -- @decision aaacafe4 — for a REVIEW spawn only, the task id this review is OF (usage-attribution only;
  -- never a card/mutex/lane binding) — see Session.reviewOfTaskId's doc. NULL on every non-review spawn.
  review_of_task_id TEXT,
  gen INTEGER DEFAULT 0,
  recycled_from TEXT,
  -- @decision 08c81809 — durable "settle in flight" marker, set on the PREDECESSOR row only (never
  -- fresh's own row) in the SAME transaction as fresh's recycled_from link (insertRecycleSuccessor), so
  -- a daemon restart mid-settle can be reconciled at boot instead of stranding the lineage forever.
  -- NULL = no recycle settle in flight for this session. See reconcileStrandedRecycleSettles.
  recycle_settle_pending_for TEXT,
  -- @decision 54434e27 — do not clear this before the LATER phase
  -- (finishReconcilingHaltedRecycleSuccessors) has actually completed the lineage, and never reference it
  -- from a base-schema index/constraint (crashes any upgraded DB that predates this column).
  halted_recycle_pending_for TEXT,
  ctx_input_tokens INTEGER,
  ctx_turns INTEGER,
  ctx_updated_at TEXT,
  model TEXT,
  rate_limited_until TEXT,
  rate_limit_deadline TEXT,
  -- Card dfef375f item 3 (the loop breaker): rolling re-cap counter, raw bookkeeping never projected
  -- onto Session (mirrors forcedPlain's own exclusion). Cleared alongside rate_limit_deadline on
  -- succeed/bail so a fresh episode starts a clean count.
  rate_limit_loop_last_cap_at TEXT,
  rate_limit_loop_recap_count INTEGER NOT NULL DEFAULT 0,
  -- Card dfef375f round 2 item 2: when the SAME session was last actually resumed (set by every real
  -- resume call site — RateLimitWatcher.resume(), the two REST clear routes — never by onRateLimited
  -- itself). stepLoopBreaker compares the NEXT cap's timestamp against this to decide whether that cap
  -- arrived "quick" (within loopBreakerQuickGapMs of its own resume), the signature of a resume that
  -- landed back in a still-capped account. Cleared alongside the other two loop-breaker columns above.
  rate_limit_loop_last_resumed_at TEXT,
  -- Card dfef375f round 3 item 1: durable "bailed, needs a human" marker — set by bailRateLimitEpisode,
  -- cleared by resumeAfterRateLimit's callers (the two REST clear routes) and onExit. Never referenced by
  -- a base-schema index/trigger/view (the exact P0 class this card avoids — see halted_recycle_pending_for's
  -- own comment above for the precedent). A bail nulls rate_limited_until, so this is the ONLY durable
  -- signal that a LIVE session's auto-resume has been abandoned and needs a human clear.
  rate_limit_bailed_at TEXT,
  -- Asleep-at-the-Wheel idle watchdog per-manager state (foundation; nothing reads it yet). Added to
  -- existing DBs via the idempotent migration below; mirrors the rate-limit columns above.
  idle_nudge_policy TEXT NOT NULL DEFAULT 'watching', -- 'watching' | 'snoozed' | 'suppressed'
  idle_nudge_snooze_until TEXT,                        -- ISO ts | NULL (silent until this passes)
  last_idle_nudge_at TEXT,                             -- ISO ts | NULL (last nudge fired)
  idle_nudge_unanswered INTEGER NOT NULL DEFAULT 0,    -- consecutive unanswered nudges
  -- The manager's own most recent idle_report('waiting'|'done') call, DISTINCT from last_idle_nudge_at
  -- (which paces re-nudge cadence and is read as "a nudge was actually sent"). The reset-on-activity
  -- check anchors on max(last_idle_nudge_at, idle_disposition_at) so an orchestration event the manager
  -- produced BEFORE this disposition call can never retroactively invalidate it (card 86c9bdbd).
  idle_disposition_at TEXT,                            -- ISO ts | NULL (last idle_report waiting/done call)
  -- ContextWatcher per-manager recycle-nudge state (parity with the idle-watchdog columns above): persist
  -- the last context-nudge time + unanswered count so the re-nudge cadence + escalate-after-cap survive a
  -- daemon restart. No snooze column (unlike idle): a context nudge is answered by RECYCLING, not snoozing.
  context_nudge_policy TEXT NOT NULL DEFAULT 'watching', -- 'watching' | 'escalated'
  last_context_nudge_at TEXT,                            -- ISO ts | NULL (last context-recycle nudge fired)
  context_nudge_unanswered INTEGER NOT NULL DEFAULT 0,   -- consecutive unanswered context nudges
  -- Per-project session Archive (mirrors projects.archived_at): the ISO instant a dead/exited
  -- session was archived out of the rail. NULL = not archived. Excluded from the live lists.
  archived_at TEXT,
  -- Opt-in Companion "lead mode" (Option B, no guardrails): read LIVE by resolveCompanionGrant on every
  -- call (mirrors vault_write, NOT browser_testing — no respawn needed for a toggle to take effect).
  -- HUMAN-only REST write (PUT /api/companion/:sessionId/lead-mode); legacy rows backfill to 0 (off).
  companion_lead_mode INTEGER NOT NULL DEFAULT 0,
  -- Spawn-origin marker (card 53edd8d5): 1 iff this manager was booted BY THE CRON SCHEDULER. Read by
  -- countLiveScheduledManagers — the Scheduler's OWN manager-cap budget, separate from the standing
  -- human/Lead-spawned fleet. Legacy rows backfill to 0 (never scheduler-spawned, correct for history).
  scheduled_spawn INTEGER NOT NULL DEFAULT 0,
  -- Resume-half memory-recall dedup gate (card ea648f89, hardened by finding 0e08c0b7): sha256 hex of the
  -- LAST framed project-memory / companion-memory block actually delivered to this session's resume/fork
  -- turn-injection (NULL = nothing delivered yet). Persisted (not an in-memory cache) so a repeat resume
  -- with an unchanged digest can skip re-enqueueing it EVEN ACROSS a daemon restart. Added to existing DBs
  -- via the idempotent migration below.
  last_project_memory_digest TEXT,
  last_companion_memory_digest TEXT,
  -- Card 343441bd: count of COMPLETED worker turns (the Stop/StopFailure setBusy(false) edge ONLY — see
  -- PtyHostEvents.onTurnCompleted's doc for why the other setBusy(false) sites are deliberately excluded).
  -- Used to detect a manager directive that ages past N real turns with no worker_report — see the
  -- staleDirective projection in mcp/orchestration.ts. Legacy rows backfill to 0 (no completed turns known).
  turn_seq INTEGER NOT NULL DEFAULT 0,
  -- Card 788ed7f4: an open "owner message left without a disposition" episode, manager/platform-only
  -- (idle_report's own role gate — see recordIdleReport). Set from the composer route's ownerText the
  -- FIRST time an owner-authored message lands with none already pending — never overwritten by a LATER
  -- owner message in the same episode (a "ok" following a real ask must not replace it) — only the count
  -- bumps. Cleared either by a disposition tool call (tasks_create/platform_escalate/question_ask/
  -- question_resolve) or by idle_report surfacing it once (fire-once-then-clear). NEVER the raw owner
  -- text beyond this bounded excerpt reaches a console/daemon-log line — see recordPendingOwnerMessage's
  -- own doc. Nullable, no DEFAULT: every legacy row backfills to "no open episode".
  pending_owner_msg_excerpt TEXT,
  pending_owner_msg_at TEXT,
  pending_owner_msg_count INTEGER NOT NULL DEFAULT 0
);
-- Append-only orchestration audit trail (manager↔worker timeline; UI timeline in #18).
-- seq (attention-push watcher fix, CR-caught): the sqlite rowid is NOT a safe tail-poll cursor for this
-- table — rows ARE hard-deleted (deleteProject/deleteSession cascade), and sqlite REUSES rowids once the
-- row holding the current table-max is gone, which would silently drop an in-flight watcher's cursor past a
-- reused id and skip real alerts forever. seq is stamped from orchestration_event_seq below (an
-- AUTOINCREMENT counter table that NEVER reuses a value even across deletes) and is the ONLY column any
-- tail-poll cursor (Db.listEventsSince/getMaxEventSeq) may key off. Existing DBs get it via
-- migrateOrchestrationEvents() below (ADD COLUMN + backfill from the pre-migration rowid order, which is
-- still monotonic at that point — no reuse has happened yet).
CREATE TABLE IF NOT EXISTS orchestration_events (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  manager_session_id TEXT NOT NULL,
  worker_session_id TEXT,
  task_id TEXT,
  kind TEXT NOT NULL,
  detail_json TEXT,
  seq INTEGER
);
-- The never-reused monotonic sequence source for orchestration_events.seq (see its doc above). Kept as a
-- SINGLE-ROW counter (nextEventSeq trims older rows after every insert) — its own AUTOINCREMENT high-water
-- mark lives in sqlite's sqlite_sequence table and is NEVER lowered by deleting rows from THIS table, which
-- is exactly the never-reused guarantee seq needs.
CREATE TABLE IF NOT EXISTS orchestration_event_seq (
  n INTEGER PRIMARY KEY AUTOINCREMENT
);
-- Per-call MCP latency + outcome class (mcp/call-record.ts). IDENTITY/SHAPE ONLY: session, router, tool
-- name, start, duration, outcome class and a bounded err_class label — NEVER arguments or results or any
-- error text. NO FK to sessions(id) on purpose (a buffered row can flush after its session is deleted;
-- cascadeSessionForeignKeyChildren sweeps it explicitly and the age prune backstops stragglers). Bounded:
-- per-session row cap + age prune (Db.insertMcpCalls / Db.pruneMcpCalls). Human-only read.
CREATE TABLE IF NOT EXISTS mcp_call_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  router TEXT NOT NULL,
  tool TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  err_class TEXT
);
CREATE INDEX IF NOT EXISTS idx_mcp_call_log_session ON mcp_call_log(session_id, id);
CREATE INDEX IF NOT EXISTS idx_mcp_call_log_started ON mcp_call_log(started_at);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  column_key TEXT NOT NULL,
  position REAL NOT NULL DEFAULT 0,
  -- p0 (critical) → p3 (low); default p2 (normal). Added to existing DBs via migrateTasks() below.
  priority TEXT NOT NULL DEFAULT 'p2',
  -- owner-gated HOLD flag (idle-watchdog discount signal). Added to existing DBs via migrateTasks(); the
  -- NOT NULL + constant DEFAULT 0 backfills every legacy task row to "not held" in place.
  held INTEGER NOT NULL DEFAULT 0,
  -- manager-settable DEFERRED flag (idle-watchdog discount signal, orthogonal to held -- never checked
  -- by worker_spawn). Added to existing DBs via migrateTasks(); the NOT NULL + constant DEFAULT 0
  -- backfills every legacy task row to "not deferred" in place.
  deferred INTEGER NOT NULL DEFAULT 0,
  -- Provenance of the CURRENT held value (card 9b0373c0, Platform-Audit bb23d15a): 'human' | 'agent' |
  -- NULL (never set / held is currently false). Stamped SERVER-SIDE only -- never a client-suppliable
  -- field on any agent MCP tool -- so an agent can never forge 'human' to escape the clear-refusal guard
  -- in updateProjectTask (mcp/tasks.ts). NULLable (no NOT NULL/DEFAULT): a legacy row predates this
  -- column entirely; migrateTasks()'s ALTER TABLE ADD COLUMN backfills every pre-existing held=1 row to
  -- 'human' in place (held has always been documented owner-gated -- see Task.held's own doc), so a
  -- pre-migration hold isn't newly agent-clearable the moment this ships.
  held_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Cron-triggered schedules (phase-2 Pillar B): the daemon Scheduler boots a manager on the tick.
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  -- Human-facing name (Schedules UI redesign). Mandatory on new creation (validated at the REST create
  -- surface + the builder); NULLABLE so a legacy row that predates names is not a migration hazard — it
  -- reads a derived default (describeCron(cron)) at the DB boundary (toSchedule).
  name TEXT,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  cron TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_fire_at TEXT NOT NULL,
  last_fired_at TEXT,
  created_at TEXT NOT NULL,
  -- What a fired schedule spawns (Platform Manager P5): 'manager' (default), 'auditor' (the dev
  -- read-and-file-only Platform Auditor, spawned via startAuditor), or 'workspace-auditor' (the
  -- end-user Workspace Auditor, spawned via startWorkspaceAuditor; B6). Plain TEXT — a new kind value
  -- needs no migration. Legacy rows backfill to 'manager'.
  kind TEXT NOT NULL DEFAULT 'manager',
  -- Deferral observability (card 53edd8d5): the instant this schedule most recently transitioned INTO a
  -- deferred (budget-gated) state, + the human reason. Both NULL = not currently deferred. Set by
  -- markDeferred ONLY on a transition (never every tick); cleared by markFired on the next successful fire.
  last_deferred_at TEXT,
  last_deferred_reason TEXT
);
-- One-shot self-scheduled wake-ups (the agent wake_me primitive): the daemon WakeService
-- re-nudges session_id with its note when wake_at passes, then deletes the row (one-shot).
CREATE TABLE IF NOT EXISTS wakes (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  wake_at TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- The companion route (JSON {channel,chatId}) captured at SCHEDULE time via
  -- pty.getActiveTurnOrigin, or NULL for an ordinary wake. Nullable -- NULL is the byte-identical
  -- default (fires via plain enqueueStdin, exactly as before this column existed).
  route TEXT
);
-- Durable record of a gate/merge/deploy PendingOpRegistry-or-equivalent op — a queryable TOMBSTONE, not
-- just a "surfaced pending" marker (card e3e40167, superseding the original edc1ec12/7afa6ea9 shape
-- below). A row is INSERTED the moment a "gate"/"merge" op is MINTED (SessionService's onOpMinted hook —
-- see PendingOpRegistry.attach's own doc), covering BOTH a fast op that settles inline within the
-- sync-attach budget and a slow one that degrades to pending — the original shape only ever wrote a row
-- for the LATTER (via onSurfacedPending), which made a fast op's opId indistinguishable from "never
-- existed" once settled (card e3e40167's central defect). A "deploy" op (card bed91595) does NOT go
-- through PendingOpRegistry at all — deployOwnProject is a single synchronous span (mint the opId, run
-- the gate, settle) with no separate "surfaced pending" window a caller can observe — so its row is
-- inserted (state:'pending') and immediately settled back-to-back, in the same synchronous call, never
-- surfaced_pending=1; see deployOwnProject's own comment for why this still closes the restart/eviction
-- gaps card 8052977a's in-process cache (removed by bed91595) could not. surfaced_pending flips to 1 the
-- moment a caller is actually told "pending" (mirrors the old row-existence signal); state starts
-- "pending" and moves to exactly one
-- TERMINAL value — "settled" (a normal settle, fast or surfaced), "evicted-dead-owner" (force-removed by
-- evictDeadOwner because its owning manager died — the run() may still be executing, unreachable; this is
-- NOT a verdict), or "orphaned-by-restart" (found still "pending" at boot after a real process death, by
-- EITHER of two boot sweeps — see below) — NEVER DELETED on any of these transitions (see gate_status's
-- tombstone read). reconcileOrphanedGateOps' boot sweep only ever selects rows that are BOTH
-- surfaced_pending=1 AND still state='pending' — a fast op that settled cleanly before a crash must never
-- resurface a false [loom:gate-failed] — and pushes a synthetic terminal nudge to the owning session (a
-- caller WAS told "pending" for these, so it is owed a real answer). reconcileUnsurfacedPendingGateOps
-- (card 7239c712) is the COMPLEMENT: rows still "pending" at boot with surfaced_pending=0 — nobody was ever
-- told "pending" for these (mergeBatch/deployOwnProject's own mint sites, neither of which ever flips
-- surfaced_pending at all — see their own insertPendingGateOp comments; card 81d795de deferred mergeBatch's
-- own SETTLE, not this mint-side flag, so this claim is unaffected), so it marks them
-- "orphaned-by-restart" too but pushes NO nudge; see that method's own doc for why. project_id is the scope
-- anchor gate_status's tombstone read
-- filters on (mirroring GateSemaphore.findByOpId's session/project candidate-set filter — a stranger
-- session/project must get the SAME "not found" family of answer a live op gives them, never "settled").
-- Rows are cascade-deleted alongside their project/agent (see deleteProject/deleteAgent) — permanent rows
-- would otherwise be an unbounded orphan class the transient shape never had to worry about.
-- NOT a brand-new-table-only additive migration: this table SHIPPED (card edc1ec12) before state/
-- surfaced_pending/project_id existed, so an ALTER TABLE (migratePendingGateOps, mirroring
-- migrateWakes/migrateCompanionMessages) is REQUIRED for every DB opened since then — CREATE TABLE IF NOT
-- EXISTS alone would silently no-op the column-add on any such DB. Contrast poll_jobs below, which really
-- is brand-new and needs no ALTER.
-- verdict/verdict_payload_json (card 4c5bf820) let a SETTLED "gate" (worker self-check) row carry its
-- terminal result — pass/fail/error/cancelled + duration + per-step timings + a bounded output tail —
-- readable via gate_status without the [loom:gate-done]/[loom:gate-failed] nudge being the only carrier.
-- verdict stays its OWN column (the discriminator gate_status branches on: NULL means "no verdict
-- recorded" — every legacy row, or a "gate"/"merge" row that hasn't settled yet — never fabricate one from
-- a partially-parsed payload). Everything else rides in ONE JSON blob (verdict_payload_json, see
-- PendingGateOpVerdict's own doc, in this file's TS below, for its shape) rather than one column per
-- field: nothing queries these field-by-field (always read whole, by opId), and a payload blob means a
-- FUTURE verdict field (e.g. a mainline/suite sha) is a JSON addition, not another migration.
-- STALE AS OF 4c5bf820, FIXED BY 9f6598dd THEN a1a8c5c4 — both columns did NOT stay NULL for a "merge"
-- row for long: 9f6598dd widened confirmWorkerMergeTracked's own onSettle to also call
-- settlePendingGateOp with a real verdict (settledAt/totalDurationMs/extended/gateDetail-on-fail), and
-- a1a8c5c4 further widened that same payload to also carry outputTail (the bounded tail) on BOTH
-- outcomes — closing the gap where a PASSING gate's output, "gate"-kind or "merge"-kind, was persisted
-- nowhere at all. Both kinds share one payload shape today; see PendingGateOpVerdict's own doc.
CREATE TABLE IF NOT EXISTS pending_gate_ops (
  op_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,             -- "gate" | "merge" | "deploy" (card bed91595)
  key TEXT NOT NULL,               -- the PendingOpRegistry key ("gate:<workerSessionId>" / "merge:<workerSessionId>")
                                    -- — or, for "deploy" (which never goes through PendingOpRegistry),
                                    -- the same "<kind>:<sessionId>" naming convention purely for legibility;
                                    -- never queried against (see findPendingGateOpByOpId's own scoping)
  owner_session_id TEXT NOT NULL,  -- who gets the synthetic nudge: the worker for "gate", the manager for
                                    -- "merge"/"deploy"
  task_id TEXT,
  branch TEXT,
  started_at TEXT NOT NULL,
  project_id TEXT,                                 -- added by migratePendingGateOps on an upgraded DB
  state TEXT NOT NULL DEFAULT 'pending',            -- added by migratePendingGateOps on an upgraded DB
  surfaced_pending INTEGER NOT NULL DEFAULT 1,      -- added by migratePendingGateOps; legacy rows backfill
                                                     -- to 1 — under the OLD shape a row's mere EXISTENCE
                                                     -- meant "surfaced pending", so a leftover legacy row
                                                     -- must still be swept by reconcileOrphanedGateOps
  verdict TEXT,                                     -- added by migratePendingGateOps; 'pass'|'fail'|'error'|
                                                     -- 'cancelled'|'skipped' (card a228dfb5, "merge" rows
                                                     -- only), NULL until a "gate" op settles with one
  verdict_payload_json TEXT                         -- added by migratePendingGateOps; see PendingGateOpVerdict
);
-- Local poll-job triggers (agent-tooling epic P3): the daemon PollService periodically fetches 'path' on
-- 'connection_id' (through the SAME server-side P2 authenticated_request path — never a second outbound-
-- HTTP path) and, on a new item vs the previous poll, wakes session_id or spawns a fresh session in
-- agent_id with the item(s) as kickoff. Brand-new table => CREATE TABLE IF NOT EXISTS is itself the
-- additive migration (no ALTER), exactly like connections/api_keys/runs. Human-configured only (REST) —
-- no MCP path (mirrors connections/schedules).
CREATE TABLE IF NOT EXISTS poll_jobs (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id),
  path TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'GET',
  interval_ms INTEGER NOT NULL,
  next_poll_at TEXT NOT NULL,
  last_polled_at TEXT,
  -- Dot-path into the fetched JSON body to the array of items (default '' = the body itself is the array).
  items_path TEXT NOT NULL DEFAULT '',
  -- Dot-path within ONE item to its stable unique id (default 'id').
  id_path TEXT NOT NULL DEFAULT 'id',
  -- The PREVIOUS successful poll's item-id snapshot (JSON string[]), NOT accumulated across polls — bounds
  -- storage to O(items-per-poll). NULL = never successfully polled (the next poll seeds the baseline and
  -- fires nothing — a fresh job must never replay the existing backlog as "new").
  cursor_json TEXT,
  -- 'wake' (nudge an existing session_id) or 'spawn' (fresh session in agent_id).
  mode TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id),
  agent_id TEXT REFERENCES agents(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  -- Backoff counter (resets to 0 on any successful poll); the tick pushes next_poll_at out by
  -- interval_ms * 2^min(consecutive_failures, 5) instead of disabling on a transient failure.
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL
);
-- Local event triggers (Loom Event Triggers subsystem, card f5d07121 — T1, the data-layer FOUNDATION;
-- the always-on dispatcher + human-only REST are deferred follow-on cards). The internal-state
-- counterpart to poll_jobs above: instead of fetching an EXTERNAL endpoint, a trigger reacts to an
-- orchestration-lifecycle event ALREADY on the durable orchestration_events bus (see its seq column
-- doc above) via a per-trigger watermark cursor (last_seq), mirroring AttentionPushWatcher's own
-- per-subscriber watermark (companion/attention-push.ts — a bus POSITION) rather than poll_jobs'
-- item-id snapshot (there's no "item" here). On a match the (deferred) dispatcher wakes
-- target_session_id (mode 'wake') or spawns a fresh session in agent_id (mode 'spawn'). Brand-new table
-- => CREATE TABLE IF NOT EXISTS is itself the additive migration (no ALTER), exactly like poll_jobs/
-- connections/api_keys/runs above. PURE DATA in this card — nothing reads last_seq/last_fired_at forward
-- yet. Human-configured only (REST) — no MCP path (mirrors poll_jobs/connections/schedules).
CREATE TABLE IF NOT EXISTS event_triggers (
  id TEXT PRIMARY KEY,
  -- One of EVENT_TRIGGER_EVENT_KINDS (@loom/shared) -- a real OrchestrationEventKind already emitted on
  -- the bus today; validated at the REST create/update surface (deferred follow-on), not here.
  event_kind TEXT NOT NULL,
  -- Scope: NULL = every project; else only events whose owning session resolves to this project.
  project_id TEXT REFERENCES projects(id),
  -- 'wake' (nudge an existing target_session_id) or 'spawn' (fresh session in agent_id).
  mode TEXT NOT NULL,
  target_session_id TEXT REFERENCES sessions(id),
  agent_id TEXT REFERENCES agents(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  -- Watermark cursor into orchestration_events.seq (Db.listEventsSince) -- every event with seq <= this
  -- has already been considered by this trigger. 0 = never scanned.
  last_seq INTEGER NOT NULL DEFAULT 0,
  -- Dedupe/rate-guard: when this trigger last actually fired (a delivered wake/spawn), NULL if never.
  -- The dispatcher enforces its own anti-hammer floor off this, mirroring poll_jobs'
  -- consecutive_failures-driven backoff / MIN_POLL_INTERVAL_MS anti-hammer floor.
  last_fired_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_triggers_enabled ON event_triggers(enabled);
-- Inbound webhook receiver (agent-tooling epic P5b, card 8fbedcac) — the Tier-2 public-ingress sibling of
-- event_triggers above: reacts to a SIGNED EXTERNAL POST (GitHub/Stripe/Standard-Webhooks/Loom generic)
-- at its own opaque path instead of the internal orchestration_events bus. 'path' is a random,
-- non-guessable slug (generated at creation, never human-chosen) — it is mounted at the ONE fixed
-- registered route pattern 'POST /hooks/:path' (gateway/trust-tier.ts classifies that pattern Tier-2).
-- secret_blob is envelope ciphertext (v1:iv:tag:ct), same encrypt-at-rest path as connections.secret_blob
-- — HMAC verification needs the PLAINTEXT secret to recompute against, so (unlike a verify-only salted
-- hash) this must be reversibly stored. mode/target_session_id/agent_id mirror event_triggers exactly —
-- agent_id (spawn mode) PINS the endpoint's target project + role via the agent's own profile. Brand-new
-- table => CREATE TABLE IF NOT EXISTS is itself the additive migration (no ALTER needed), exactly like
-- connections/event_triggers. Human-configured only (REST) — no MCP path (mirrors connections/
-- poll_jobs/event_triggers: an agent must never mint or list an inbound webhook endpoint or its secret).
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL,          -- 'github' | 'stripe' | 'standard' | 'generic'
  secret_blob TEXT NOT NULL,          -- envelope ciphertext — NEVER plaintext
  mode TEXT NOT NULL,                 -- 'wake' (nudge an existing target_session_id) or 'spawn' (fresh session in agent_id)
  target_session_id TEXT REFERENCES sessions(id),
  agent_id TEXT REFERENCES agents(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_fired_at TEXT
);
-- Webhook delivery idempotency (per endpoint): every VERIFIED delivery's (endpoint_id, delivery_id) is
-- recorded so a provider's at-least-once retry of the SAME delivery never double-fires a spawn/wake.
-- DB-backed (not in-memory) so the dedupe survives a daemon restart within the verify recipe's 300s
-- timestamp-tolerance window. Bounded via an opportunistic sweep of rows older than the tolerance window
-- (webhooks/store.ts), so this never grows unbounded across a long-lived endpoint.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id),
  delivery_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (endpoint_id, delivery_id)
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_received_at ON webhook_deliveries(received_at);
-- Daemon-GLOBAL platform tuning override (rate-limit numbers / watcher cadences / op timeouts), held
-- as a single JSON blob in a SINGLETON row (id pinned to 1 by the CHECK). NOT per-project — the daemon
-- shares one of these (like backup/schedulerEnabled). Persisted in SQLite so a backup captures it. The
-- daemon reads override_json, resolveConfig(undefined, override) merges it BENEATH per-project values.
-- Additive: CREATE TABLE IF NOT EXISTS, so existing DBs get an empty store (→ {} → platform defaults).
CREATE TABLE IF NOT EXISTS platform_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  override_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
-- Bounded CHANGE HISTORY for platform_config (card db1e3503): the singleton row above only ever shows the
-- LATEST value, sharing one updated_at across every key, so a change can't be attributed to a key, an
-- actor, or a prior value. Each row is ONE write: the top-level keys that changed, their prior + resulting
-- values (scoped to just those keys), the actor where the write surface knows one, and when. A ring
-- buffer capped at PLATFORM_CONFIG_HISTORY_LIMIT rows, pruned on every insert (see
-- recordPlatformConfigChange) — this must never grow unbounded. Additive: CREATE TABLE IF NOT EXISTS, like
-- platform_config itself.
CREATE TABLE IF NOT EXISTS platform_config_history (
  id TEXT PRIMARY KEY,
  changed_keys TEXT NOT NULL,
  prior_json TEXT NOT NULL,
  next_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_platform_config_history_created_at ON platform_config_history(created_at);
-- Bounded PER-PROJECT change history for a project's config override (card a0cafef2, sibling of
-- platform_config_history above): projects.config_json only ever shows the LATEST value, so a change can't
-- be attributed to a key, an actor, or a prior value. Each row is ONE write, scoped to project_id: the
-- top-level keys that changed, their prior + resulting values, the TRUTHFUL actor the write surface
-- threads through (project config has THREE agent-facing writers alongside the one human REST PATCH — see
-- ProjectConfigHistoryEntry's doc — so, unlike platform_config_history, "human" is never hardcoded here),
-- and a timestamp. A ring buffer PER PROJECT capped at PROJECT_CONFIG_HISTORY_LIMIT rows, pruned on every
-- insert (see recordProjectConfigChange) — this must never grow unbounded, and a busy project can never
-- evict a quiet project's history. Additive: CREATE TABLE IF NOT EXISTS, like platform_config_history.
CREATE TABLE IF NOT EXISTS project_config_history (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  changed_keys TEXT NOT NULL,
  prior_json TEXT NOT NULL,
  next_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_config_history_project_created ON project_config_history(project_id, created_at);
-- Setup Assistant E1-6: a tiny daemon-GLOBAL key/value store for one-time boot markers (today: the
-- first-run setup auto-launch flag). NOT per-project — daemon-wide, like platform_config. Brand-new
-- table ⇒ this CREATE TABLE IF NOT EXISTS is itself the additive migration (no ALTER), exactly like
-- platform_config / preset_prompts: it runs every boot (exec(SCHEMA)) so an existing DB simply gains an
-- empty table on next boot. Plain daemon-internal state — no MCP path, no human REST surface.
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Card 65d35189: the cut-time IDENTITY record of each worker worktree (git/bounded.ts's WorktreeIdentityRecord) —
-- the admin entry name its .git points at plus the dev/ino of the worktree root and of its .git file, re-checked at
-- every canonical git call so a swapped root directory or a consistently rewritten .git/entry pair fails closed.
-- Brand-new table ⇒ this CREATE TABLE IF NOT EXISTS is itself the additive migration (no ALTER, NO index, nothing
-- referencing a migrate*()-added column). Keyed by the normalized worktree path (worktreeIdentityKey). dev/ino are
-- TEXT (a 64-bit NTFS file id does not survive a JS number). Plain daemon-internal state: no MCP path, no REST.
CREATE TABLE IF NOT EXISTS worktree_identity (
  path_key TEXT PRIMARY KEY,
  admin_entry TEXT NOT NULL,
  root_dev TEXT NOT NULL,
  root_ino TEXT NOT NULL,
  git_ino TEXT NOT NULL,
  entry_ino TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  source TEXT NOT NULL
);
-- Card 6f13746c: the per-project MERGE-GATE INTERVAL state (see orchestration/merge-gate-interval.ts) — the durable
-- ungated-landing counter, the "gate owed" flag, the last passing gate and a ring of the last 6 periodic/owed gate
-- outcomes. Brand-new table ⇒ this CREATE TABLE IF NOT EXISTS is itself the additive migration (no ALTER, no index,
-- nothing referencing a migrate*()-added column). One row per (project, repo) — a pass in repo B must never reset repo A's count —
-- lazily created, the primary repo keyed "primary"; deleteProject cascades them. (Unreleased table: its shape was changed in place.)
CREATE TABLE IF NOT EXISTS project_merge_gate_state (
  project_id TEXT NOT NULL,
  repo_key TEXT NOT NULL DEFAULT 'primary',
  ungated_since_last_pass INTEGER NOT NULL DEFAULT 0,
  gate_owed INTEGER NOT NULL DEFAULT 0,
  last_pass_at TEXT,
  last_pass_sha TEXT,
  recent_json TEXT NOT NULL DEFAULT '[]',
  last_failure_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, repo_key)
);
-- Preset Prompts: the GLOBAL "terminal action-buttons" store (label + the prompt text to send). ONE
-- daemon-wide list — no project/session scoping (deliberately no project_id). Plain human/UI data,
-- managed over the loopback REST surface only (no MCP path). Brand-new table ⇒ CREATE TABLE IF NOT
-- EXISTS is itself the additive migration (no ALTER), exactly like platform_config / api_keys: an
-- existing DB simply gains an empty table on next boot. Ordered by position (a fresh one appends at
-- the end = MAX(position)+1).
CREATE TABLE IF NOT EXISTS preset_prompts (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  prompt TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_preset_prompts_position ON preset_prompts(position);
-- Card 0e742b2a: SSH COMPUTE HOSTS (see hosts/). A host row names an ssh Connection (key, host-key pin, user live THERE —
-- never key material in this table). Brand-new tables ⇒ CREATE TABLE IF NOT EXISTS is itself the additive migration (no
-- ALTER, no index over a migrate*()-added column). Written only by the human REST routes and the Platform Lead's tools.
CREATE TABLE IF NOT EXISTS compute_hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'ssh',
  connection_id TEXT NOT NULL,
  os_family TEXT NOT NULL DEFAULT 'linux',
  lanes INTEGER NOT NULL DEFAULT 1,
  ram_floor_mb INTEGER NOT NULL DEFAULT 2048,
  work_dir TEXT,
  path_prefix TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Per-project enablement: one row per (project, host, role). role is 'extra-leg' or 'offload'; required (extra-leg only) makes a
-- failing remote leg refuse a landing, otherwise the leg is advisory. Absent row = off (the default). deleteProject cascades them.
CREATE TABLE IF NOT EXISTS project_host_settings (
  project_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  role TEXT NOT NULL,
  required INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, host_id, role)
);
-- Cluster card 2 (fac2ad30): NAMED JOBS on a compute host. A job is a human/Platform-Lead-defined command + declared bounded
-- integer args; a worker can only name one and pass integers. Brand-new table ⇒ CREATE TABLE IF NOT EXISTS is the additive
-- migration. Written ONLY by hosts/jobs.ts (human REST + the Lead's tools); never by a project agent. Cascades with its host.
CREATE TABLE IF NOT EXISTS host_jobs (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  command TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '[]',
  timeout_sec INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (host_id, name)
);
-- Preset Prompt SUGGESTIONS: the "Suggested from your usage" store. Candidate presets proposed by the
-- Platform Auditor (via the role-gated preset_suggestion_suggest MCP tool) or the human/UI, awaiting an
-- in-app Adopt/Dismiss. Mirrors preset_prompts (GLOBAL, no project/session scoping) but adds a nullable
-- rationale (WHY suggested, for the UI) + a status lifecycle ('pending'->'adopted'|'dismissed').
-- Brand-new table ⇒ CREATE TABLE IF NOT EXISTS is itself the additive migration (no ALTER). Adopted/
-- dismissed rows are KEPT (they back the dedupe — "no re-nag"). Ordered by position (append = MAX+1).
CREATE TABLE IF NOT EXISTS preset_prompt_suggestions (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  prompt TEXT NOT NULL,
  rationale TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_preset_prompt_suggestions_position ON preset_prompt_suggestions(position);
-- Companion authorization layer (Companion epic Phase 1). Durable session↔chat bindings + per-binding
-- allowlisted senders — the security store that decides WHICH human may reach a chat-native companion
-- session. The allowlist table is a brand-new table ⇒ its CREATE TABLE IF NOT EXISTS is itself the
-- additive migration; the bindings table needed a TABLE-REBUILD migration (session_id: PK → non-unique) to
-- go MULTI-CHANNEL — see migrateCompanionBindings(). An UNCONFIGURED daemon (no LOOM_COMPANION_BOT_TOKEN)
-- never writes a row — default-OFF stays byte-identical. HUMAN-managed only (loopback REST); there is
-- intentionally NO MCP path (an injection-exposed companion agent must never authorize senders for itself).
--   • bindings: MULTI-CHANNEL — a session may hold up to ONE binding PER channel (the UNIQUE
--     (session_id, channel) index is the upsert key), so an in-app + a Telegram binding coexist for the
--     SAME companion. Routing stays unambiguous: at most ONE session per (channel, chat_id) route — the
--     UNIQUE route index below is UNCHANGED, so a chat still maps to exactly one session (no inbound
--     ambiguity), and a second session claiming a bound route is rejected at the db. scope selects the
--     authz rule ('dm' = single-owner (channel,chat_id) match; 'group' = require an allowlisted sender),
--     applied PER binding (per channel) independently.
-- session_id is NON-unique (no PRIMARY KEY — the rebuild dropped it); the table is a plain rowid table.
-- The identifying route columns are NOT NULL: SQLite treats NULLs as DISTINCT in a UNIQUE index, so a
-- NULL route/channel would slip the unique guards — NOT NULL makes them airtight at the schema
-- (unreachable today: REST validates non-blank + callers pass non-blank, but the guards hold regardless).
CREATE TABLE IF NOT EXISTS companion_bindings (
  session_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'dm',
  created_at TEXT,
  -- Outbound-suppression flag (card 7578dea2) — see CompanionBinding.flaggedNonPrivate's own doc (shared
  -- types.ts) for the full rationale. Added to an existing DB by migrateCompanionBindingFlags() below.
  flagged_non_private INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_companion_bindings_route ON companion_bindings(channel, chat_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_companion_bindings_session_channel ON companion_bindings(session_id, channel);
--   • allowed_senders: the per-binding group allowlist — one row per identified human who may post to a
--     GROUP-scoped binding. UNIQUE per (session_id, channel, sender_id) so a re-add is an upsert, not a dup;
--     those identifying columns are NOT NULL for the same airtight-unique-index reason as the bindings route.
CREATE TABLE IF NOT EXISTS companion_allowed_senders (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  label TEXT,
  created_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_companion_allowed_senders_route ON companion_allowed_senders(session_id, channel, sender_id);
-- Companion DM-pairing (SECURITY): an owner-minted, single-use, short-TTL code that ENROLLS a new
-- chat/sender into the binding/allowlist records above WITHOUT hand-entering numeric ids. The code is
-- hashed at rest (salted SHA-256; plaintext shown to the human ONCE at mint — never stored, never echoed
-- to a chat). At mint the human targets a companion session_id + a grant_type; at redemption the grant
-- always captures the AUTHENTICATED inbound metadata id (never a body-supplied id). Brand-new tables ⇒
-- CREATE TABLE IF NOT EXISTS is itself the additive migration (an existing DB gains empty tables on boot).
-- All times are epoch-ms INTEGERs (paired with an injectable numeric clock, so TTL/lockout are pure
-- integer math and deterministically testable — no wall-clock sleeps).
CREATE TABLE IF NOT EXISTS companion_pairing_codes (
  code_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,          -- the companion session the grant targets
  channel TEXT NOT NULL,             -- the channel the code is valid on (redemption channel must match)
  grant_type TEXT NOT NULL,          -- 'dm-bind' (new dm binding) | 'group-sender' (add to a group allowlist)
  code_hash TEXT NOT NULL,           -- salted SHA-256 of the secret (hex) — NEVER plaintext
  code_salt TEXT NOT NULL,           -- per-code random salt (hex)
  minted_at INTEGER NOT NULL,        -- epoch ms
  expires_at INTEGER NOT NULL,       -- epoch ms (short TTL)
  consumed_at INTEGER,               -- epoch ms of single-use consumption (NULL = unused)
  consumed_by TEXT                   -- the authenticated sender id that redeemed it
);
-- Per-(channel, sender_id) redemption attempt counters — the rate-limit / lockout defense-in-depth
-- (the ≥64-bit secret is the primary defense). Keyed on the AUTHENTICATED sender id; while locked the
-- redemption path rejects WITHOUT even loading a code. UNIQUE per (channel, sender_id) so an increment is
-- an upsert. Times are epoch-ms INTEGERs like the codes table.
CREATE TABLE IF NOT EXISTS companion_pairing_attempts (
  channel TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,     -- epoch ms — start of the current failed-attempt window
  locked_until INTEGER,              -- epoch ms — locked out until this instant (NULL = not locked)
  PRIMARY KEY (channel, sender_id)
);
-- Access-story Phase C (card 6bc02f50): per-ip failed-remote-gateway-auth counters — the SAME
-- sliding-window lockout primitive as companion_pairing_attempts above (generalized into
-- security/lockout.ts), keyed on the remote caller's ip instead of (channel, sender_id). Only a WRONG
-- (non-empty, malformed/unknown/bad-secret) presented token counts as a failure — an entirely absent
-- token is ordinary unauthenticated first contact, not a credential-guessing signal — so the trust-tier
-- hook's onRequest gate rejects WITHOUT even verifying the token while locked. Times are epoch-ms
-- INTEGERs like companion_pairing_attempts.
CREATE TABLE IF NOT EXISTS gateway_auth_attempts (
  ip TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  locked_until INTEGER
);
-- Companion RUN config (Companion epic Phase 3) — the "how to RUN this companion" layer keyed by the
-- bound assistant session_id, so a human can configure a companion WITHOUT editing a .env and restarting.
-- The bot token is stored ENCRYPTED-at-rest (keys/envelope.ts, AES-256-GCM; the confidentiality rests on
-- a NEVER-backed-up local key file) as bot_token_blob — NEVER plaintext, NEVER logged, and NEVER
-- returned in clear over REST (the masked read exposes only configured + last-4). HUMAN-managed only over
-- loopback REST — INTENTIONALLY NO MCP path (an injection-exposed companion must not read/write its own
-- token). Brand-new table ⇒ CREATE TABLE IF NOT EXISTS is itself the additive migration (an existing DB
-- gains an empty table on boot; no row ⇒ companion OFF, byte-identical). Home is DELIBERATELY NOT stored
-- here — it stays the source of truth in app_meta, PER SESSION (get/setCompanionHome(sessionId)),
-- surfaced in the masked read by joining that session's value, so there are never two conflicting home
-- stores for the same companion.
CREATE TABLE IF NOT EXISTS companion_config (
  session_id TEXT PRIMARY KEY,               -- the bound companion session id this run-config keys on
  bot_token_blob TEXT NOT NULL,              -- envelope ciphertext (v1:iv:tag:ct) — NEVER plaintext
  channel TEXT NOT NULL DEFAULT 'telegram',  -- transport channel
  allowed_chat_id TEXT NOT NULL,             -- owner/allowlisted chat id (bootstraps the binding, like LOOM_COMPANION_CHAT_ID)
  chat_scope TEXT NOT NULL DEFAULT 'dm',     -- boot-binding authz scope ('dm' | 'group')
  heartbeat_interval_minutes INTEGER NOT NULL DEFAULT 0, -- proactive cadence in minutes (0 = off)
  heartbeat_prompt TEXT,                      -- framed proactive-prompt text (NULL ⇒ DEFAULT_HEARTBEAT_PROMPT)
  enabled INTEGER NOT NULL DEFAULT 1,         -- a disabled config is treated as OFF at boot
  provisioned INTEGER NOT NULL DEFAULT 0,     -- 1 ⇒ the provision endpoint minted the session (delete retires it)
  name TEXT NOT NULL DEFAULT '',              -- the companion's given name (baked into its startup prompt at creation)
  created_at TEXT,
  updated_at TEXT,
  -- Zero-reply detector (card 48e8d289): see CompanionConfigRow.lastChatReplyTurnSeq/zeroReplyAlertTurnSeq
  -- for the full contract. Both nullable, no NOT NULL/DEFAULT/index/FK referencing either — a legacy row
  -- backfills to NULL on the ADD COLUMN migration below, which reply-watch.ts's lazy-baseline path treats
  -- as "not yet observed" (never as an instant zero-turn streak), so an upgraded long-lived companion can
  -- never trip the alert on its very first post-migration turn.
  last_chat_reply_turn_seq INTEGER,
  zero_reply_alert_turn_seq INTEGER,
  -- Card a8480338: 1 ⇒ this session's bootstrap Telegram binding has ALREADY been genuinely seeded once
  -- (either by factory.ts's env-bootstrap path the first time it ever saw zero bindings, or by the
  -- provision endpoint minting the session's own binding directly) — a DIFFERENT fact than "a binding
  -- currently exists". Once set, factory.ts's bootstrap-seed NEVER fires again for this session, even
  -- after every binding is later deleted (an owner revoke) — without this, re-seeding keyed on "zero
  -- bindings right now" would silently UNDO a deliberate revoke on the next gateway build (daemon restart).
  -- DEFAULT 0 here (a brand-new row has never been seeded yet); see COMPANION_CONFIG_ADDED_COLUMNS below for
  -- why an existing DB's ADD COLUMN backfill uses a DIFFERENT default.
  bindings_seeded INTEGER NOT NULL DEFAULT 0,
  -- Card 1837a542: owner opt-in AUTO-RECYCLE on context exhaustion. HUMAN-only (REST + UI), default 0 (OFF);
  -- no index/FK references it, so the additive ADD COLUMN migration below is its only upgrade path.
  auto_recycle_on_exhaustion INTEGER NOT NULL DEFAULT 0
);
-- Companion RECURRING reminders (Companion Memory & Reminders Design, Surface 2 s3): N named cron jobs
-- that fire a proactive turn into the companion's OWN long-lived session — generalizes the single
-- heartbeat cadence+prompt to many independently-cadenced, independently-routed reminders. Reuses the
-- SAME cron validation / next-fire computation as schedules (orchestration/cron.ts) but NOT the
-- Scheduler's fresh-session boot — a reminder always targets an EXISTING session_id. Brand-new table =>
-- CREATE TABLE IF NOT EXISTS is itself the additive migration (an existing DB gains an empty table on
-- boot; zero rows => every existing path, heartbeat included, is byte-identical — DEFAULT-OFF). route
-- mirrors wakes.route: nullable JSON {channel,chatId}; NULL means a fired reminder has nowhere to
-- chat_reply, same as an unconfigured heartbeat home. enabled pauses a reminder without deleting it.
-- created_at anchors the FIRST-fire computation (nextFireAt(cron, created_at)) for a reminder that has
-- never yet fired, so a brand-new reminder waits for its real next cron boundary instead of firing on
-- the very next tick.
CREATE TABLE IF NOT EXISTS companion_reminders (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  cron TEXT NOT NULL,
  prompt TEXT NOT NULL,
  label TEXT,
  route TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
-- Companion VOICE preferences (Companion Voice epic, VOICE-P1 foundation — the routing/preference
-- plumbing P2/P3 slot into; NO STT/TTS model work here). Per-ROUTE, keyed like companion_bindings but
-- ADDITIONALLY by sender_id for a GROUP-scoped binding (a DM's chat_id already IS the user, so a DM row's
-- sender_id stays '' — same NOT-NULL-with-empty-string convention as companion_bindings' route columns,
-- for the same airtight-unique-index reason: SQLite treats NULL as DISTINCT in a UNIQUE index, so a NULL
-- sender_id would let a group route's per-user rows collide into duplicates). Brand-new table => CREATE
-- TABLE IF NOT EXISTS is itself the additive migration (an existing DB gains an empty table on boot; zero
-- rows => every existing companion path is byte-identical — DEFAULT-OFF). The ONLY writer is the
-- "/lang"/"/voice" slash-command router (companion/commands.ts via companion/voice-prefs.ts), which
-- resolves the route SERVER-SIDE from an already-authorized inbound; HUMAN-managed READ-ONLY over the
-- loopback REST surface (no MCP path — same trust posture as companion_bindings/companion_allowed_senders).
-- voice_replies started as an INTEGER 0/1 boolean (VOICE-P1); VOICE-P4 (card edd11203) extended it to a
-- tri-state 'on'|'off'|'auto' WITHOUT an ALTER — kept as INTEGER (not retyped to TEXT) deliberately: SQLite
-- affinity is a CONVERSION rule, not a passive label, so a TEXT-declared column would actively reformat an
-- inserted INTEGER (e.g. the JS number 1 becomes the TEXT value "1", not the INTEGER 1 SQLite stores today),
-- which would corrupt a genuinely-legacy row on write. INTEGER affinity has the opposite (safe) behavior: it
-- only converts a TEXT value when that text IS a well-formed number; 'on'/'off'/'auto' aren't, so they're
-- stored verbatim, while a legacy 0/1
-- stays a real INTEGER untouched. A legacy row's stored 0/1 and a fresh row's 'on'/'off'/'auto' therefore
-- coexist in the SAME column, on the SAME declared type, with no ALTER; toVoiceMode() (db.ts) is the one
-- place that normalizes both shapes on read.
CREATE TABLE IF NOT EXISTS companion_voice_prefs (
  session_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  sender_id TEXT NOT NULL DEFAULT '',
  stt_lang TEXT,
  tts_lang TEXT,
  tts_voice TEXT,
  voice_replies INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_companion_voice_prefs_route ON companion_voice_prefs(session_id, channel, chat_id, sender_id);
-- Companion CHAT HISTORY (bug 0f01f234): a durable record of every companion chat turn, fixing the
-- "reload loses the whole conversation" bug — the in-app channel was live-only with no store-and-forward.
-- Channel-keyed like companion_voice_prefs; UNIFIED CROSS-CHANNEL CHAT (card 7d63e200) extended writers
-- from in-app-only to every channel (Telegram inbound/outbound now records here too, tagged via_voice for
-- a voice-note-originated inbound turn — the unified web panel renders a small mic indicator for those).
-- Brand-new table => CREATE TABLE IF NOT EXISTS is itself the additive migration (an existing DB gains an
-- empty table on boot; zero rows => byte-identical to today until a companion chat actually happens).
-- Bounded growth: pruned to the most recent ~200 rows per (session_id, channel) on every insert
-- (Db.insertCompanionMessage), so this can never grow unbounded across a long-lived companion.
-- HUMAN-facing READ-ONLY over loopback REST (GET /api/companion/messages/:sessionId) — no MCP path, same
-- trust posture as companion_reminders/companion_voice_prefs; the only writers are the inbound/outbound
-- record hooks (companion/controller.ts, companion/in-app.ts, companion/chat-gateway.ts), never a
-- body-supplied author/text.
CREATE TABLE IF NOT EXISTS companion_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  channel TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  author TEXT NOT NULL,       -- 'user' | 'companion'
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  via_voice INTEGER NOT NULL DEFAULT 0,  -- 1 iff this inbound turn's text is a voice-note STT transcript
  conversation_seq INTEGER NOT NULL DEFAULT 1,  -- which conversation this turn belongs to (see companion_conversations)
  proactive INTEGER NOT NULL DEFAULT 0  -- 1 iff this outbound reply's turn was a daemon-driven heartbeat/reminder/attention-push submit (proactive event-line producer) — always 0 for author='user'
);
CREATE INDEX IF NOT EXISTS idx_companion_messages_session ON companion_messages(session_id, channel, created_at);
-- NOTE: the (session_id, conversation_seq) index is created in migrateCompanionMessages() — NOT here —
-- because a legacy DB's companion_messages table lacks conversation_seq until the ALTER in that migration
-- runs, and exec(SCHEMA) precedes the migrations (same hazard the runs idempotency index avoids).
-- Companion CONVERSATION HISTORY (card 85f62475): one row per conversation boundary — a conversation is the
-- span of companion_messages between two "/new"/"/reset" boundaries (or session start / "still live"). Exactly
-- one OPEN row (ended_at IS NULL) exists per session at a time; "/new" closes it (sets ended_at) and opens the
-- next seq. Brand-new table so CREATE TABLE IF NOT EXISTS is itself the additive migration. Existing DBs get
-- their history backfilled into a single open conversation-1 by migrateCompanionConversations() below (mirrors
-- migrateCompanionMessages's idempotent-additive pattern), so history browsing on an upgraded DB shows correct
-- data immediately rather than only after the next chat message lazily opens one.
CREATE TABLE IF NOT EXISTS companion_conversations (
  session_id TEXT NOT NULL REFERENCES sessions(id),
  seq INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_companion_conversations_session ON companion_conversations(session_id, seq);
-- Companion CAPABILITY GRANTS (Companion Capability & Permission-Lever Framework, §1) — the ONE data
-- model every opt-in Companion "lever" (session-status, decisions-relay, session-steer, board-reach,
-- vault-read, media-out, …) is gated on. A capability is enabled by the PRESENCE of a row (session_id,
-- capability, project_id) — no row ⇒ that lever's tools are never registered (registerCompanionCapabilities
-- below), so it stays inert + invisible, exactly like the chat_reply/skill_*/memory_*/reminder_* companion
-- gate. Brand-new table ⇒ CREATE TABLE IF NOT EXISTS is itself the additive migration (an existing DB
-- gains an empty table on boot; zero rows ⇒ every capability OFF, byte-identical to today).
--   • session_id  — the companion session this grant is scoped to (like companion_bindings/reminders);
--     grants are read PER-SESSION, never the global table (mirrors the bindings per-session read).
--   • capability  — the lever slug ('session-status' | 'decisions-relay' | 'attention-push' |
--     'session-steer' | 'board-reach' | 'vault-read' | 'media-out').
--   • project_id  — the project this grant scopes to; NULL = the companion's OWN bound project (the
--     narrow default — a grant that omits a project can never accidentally reach a project the owner
--     didn't name). A capability that spans several projects gets one row per project.
--   • mode        — 'read' | 'act': a read grant NEVER implies act; act is only ever the explicit
--     stronger row (Section 1's read-vs-act granularity).
--   • config_json — lever-specific extra scope (decision-class allowlist, alert classes, path roots, …),
--     opaque to the framework; NEVER holds a secret. Defaults to '{}'.
-- UNIQUE (session_id, capability, project_id) is the upsert key — SQLite treats NULL as DISTINCT in a
-- UNIQUE index, so a project_id-NULL "own project" grant and a project_id-set grant for the SAME
-- capability legitimately coexist as separate rows (both are meaningful, distinct scopes).
-- HUMAN-managed only over loopback REST (POST/PUT/DELETE /api/companion/:sessionId/grants) — there is
-- INTENTIONALLY NO MCP path, same trust posture as companion_bindings/companion_config: an
-- injection-exposed Companion must never widen its own capability. The grants table JOINS the existing
-- session-retire/unbind cascade (deleteCompanionBinding/deleteCompanionConfig/deleteSession/deleteProject/
-- deleteAgent below) so a recycled session id can never inherit a stale grant.
CREATE TABLE IF NOT EXISTS companion_capability_grants (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  project_id TEXT,
  mode TEXT NOT NULL DEFAULT 'read',
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_companion_grants_scope
  ON companion_capability_grants(session_id, capability, project_id);
-- Owner-controlled encrypted credential store (agent-tooling epic, P1 foundation). GLOBAL / daemon-wide,
-- HUMAN-managed only over the loopback REST surface — NO MCP tool creates/reads/lists a connection or its
-- secret. secret_blob is envelope ciphertext (v1:iv:tag:ct); the REST layer never returns it (masked read).
-- Brand-new table => CREATE TABLE IF NOT EXISTS is itself the additive migration.
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  auth_scheme TEXT NOT NULL,
  secret_blob TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- OAuth2 (agent-tooling epic P5a) — NON-SECRET columns only; an 'oauth2' row's secret_blob holds the
  -- JSON token bundle {clientSecret,accessToken,refreshToken,expiresAt}, still ONE envelope blob (reuses
  -- the same encrypt-at-rest path as api-key/bearer's raw-string secret). NULL/0 on every api-key/bearer
  -- row (unused by those schemes) — byte-identical for every row that predates this phase. Added to
  -- existing DBs by migrateConnections() below (fresh installs already have them via this CREATE TABLE).
  provider TEXT,
  client_id TEXT,
  auth_url TEXT,
  token_url TEXT,
  scopes TEXT,
  token_expires_at TEXT,
  oauth_needs_reauth INTEGER NOT NULL DEFAULT 0,
  -- Project scope (card f2abce7e). NULL = GLOBAL — reachable by any profile that allowlists it, exactly as
  -- every connection behaved before this column existed (every pre-f2abce7e row backfills to NULL here).
  -- Set = usable ONLY by that project's own sessions (see connections/store.ts isConnectionUsableByProject
  -- and the resolution seams in connections/request.ts + index.ts's resolveConnectionSecret) — fail-closed:
  -- a cross-project session whose profile allowlists this id resolves NOTHING. Added to existing DBs by
  -- migrateConnections() below (fresh installs already have it via this CREATE TABLE). No FK (matches
  -- companion_capability_grants.project_id) — deleteProject deletes the project's scoped connections itself
  -- (one a poll job of another project's agent still references is kept, FK-safe).
  project_id TEXT,
  -- SSH connection type (design record a3d5c7f4) — NON-SECRET columns only; an 'ssh' row's secret_blob
  -- holds the envelope-encrypted, PASSPHRASE-FREE private key (the same column every other scheme's
  -- secret/token-bundle already uses — no new secret column). NULL/0/'[]' on every pre-ssh row (unused by
  -- api-key/bearer/oauth2). Added to existing DBs by migrateConnections() below (fresh installs already
  -- have them via this CREATE TABLE). No index on any of these — see CLAUDE.md's "no base-schema index
  -- may reference a migration-added column" rule.
  ssh_port INTEGER,
  ssh_user TEXT,
  ssh_host_key_fingerprint TEXT,
  ssh_read_only INTEGER NOT NULL DEFAULT 1,
  ssh_shell_syntax INTEGER NOT NULL DEFAULT 0,
  ssh_command_allowlist TEXT NOT NULL DEFAULT '[]',
  ssh_risky_patterns TEXT NOT NULL DEFAULT '[]',
  -- Opt-in plain http for a private/LAN host (card 1d882a8c). 0 on every pre-card row = https only. Added to
  -- existing DBs by migrateConnections() (CONNECTION_ADDED_COLUMNS); no index on it.
  allow_plain_http INTEGER NOT NULL DEFAULT 0,
  -- Owner-chosen header name carrying an api-key secret (card 0683ac4d). NULL = X-API-Key. Added to existing
  -- DBs by migrateConnections() (CONNECTION_ADDED_COLUMNS); no index on it.
  api_key_header TEXT,
  -- Non-secret JSON config of a 'mail' connection (card 20eee6b2). NULL on every other scheme and every
  -- pre-card row. Added to existing DBs by migrateConnections() (CONNECTION_ADDED_COLUMNS); no index on it.
  mail_config TEXT
);
-- Audit + rate-limit ledger of agent mail sends and drafts (card 20eee6b2). Brand-new table, so CREATE TABLE IF
-- NOT EXISTS is itself the additive migration. NEVER holds a message body: the subject and recipients are the
-- owner-visible audit, dup_key is a one-way hash used only for the idempotency window. The reservation row is
-- written (outcome 'attempting') in the SAME transaction that checks the window and the rolling-hour counts.
CREATE TABLE IF NOT EXISTS mail_send_events (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,                 -- ms epoch of the reservation
  session_id TEXT NOT NULL,
  profile_id TEXT,
  connection_id TEXT NOT NULL,
  mode TEXT NOT NULL,                  -- 'send' | 'draft'
  recipients TEXT NOT NULL DEFAULT '[]', -- JSON string[] of normalised addresses
  subject TEXT NOT NULL DEFAULT '',
  dup_key TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL,
  accepted INTEGER,
  message_id TEXT,
  copy TEXT,
  finished_ts INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mail_send_events_ts ON mail_send_events (ts);
CREATE INDEX IF NOT EXISTS idx_mail_send_events_conn ON mail_send_events (connection_id, ts);
-- Owner-added capability catalog rows (agent-tooling epic P4). The two BUILTIN capabilities
-- (browser-testing/document-conversion) are NOT rows here — they stay special-cased in buildMcpServers,
-- reusing their existing bespoke resolution code. Brand-new table ⇒ CREATE TABLE IF NOT EXISTS is itself
-- the additive migration (no ALTER needed), exactly like the connections table above. HUMAN-managed only
-- (loopback REST, no MCP path) — a capability grant can launch a host process and bind egress.
CREATE TABLE IF NOT EXISTS capability_defs (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  transport TEXT NOT NULL DEFAULT 'stdio',
  kind TEXT NOT NULL,                        -- 'node-package' | 'python-venv' | 'bundled' | 'command' | 'github-binary' | 'npm-pinned'
  provision_json TEXT NOT NULL,              -- kind-specific recipe (JSON)
  tool_allowlist_json TEXT NOT NULL DEFAULT '[]', -- JSON string[] of MCP tool names for --allowedTools
  wants_scratch_dir INTEGER NOT NULL DEFAULT 0,
  requires_connection INTEGER NOT NULL DEFAULT 0,
  secret_env_var TEXT,                       -- env var name the P1 secret is injected under; NULL if N/A
  pass_env_json TEXT NOT NULL DEFAULT '[]',  -- card fafae623: extra env KEY NAMES the launcher also forwards
  created_at TEXT NOT NULL
);
-- Owner-declared SYMMETRIC project link (board card 2349d90c) — the sole gate for the manager<->manager
-- peer_message cross-project channel: a manager may message a peer project's manager ONLY if the owner
-- has linked the two projects here. GLOBAL / daemon-wide, HUMAN-managed only over the loopback REST
-- surface — NO MCP path (same trust posture as connections/capability_defs above): an agent must never be
-- able to link projects itself and so widen its own cross-project reach. project_a_id/project_b_id are
-- always stored canonically ordered (lexicographically smaller id first, see Db.createProjectLink) so a
-- pair is represented exactly once regardless of which side the owner declared it from; the unique index
-- below enforces that at the storage layer too. Brand-new table => CREATE TABLE IF NOT EXISTS is itself the
-- additive migration (no ALTER needed), exactly like connections/capability_defs.
CREATE TABLE IF NOT EXISTS project_links (
  id TEXT PRIMARY KEY,
  project_a_id TEXT NOT NULL REFERENCES projects(id),
  project_b_id TEXT NOT NULL REFERENCES projects(id),
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_links_pair ON project_links(project_a_id, project_b_id);
-- Manager→human DECISION INBOX (card 8701bdbb, daemon core / child A), generalized (card 695ebab0) into
-- a durable, TYPED Requests object via the 'type' discriminator: 'decision' (the original shape, and the
-- default — backward-compat for every pre-695ebab0 caller), 'input' (freeform-text, no options),
-- 'permission' (authorize/deny an action; ask-time payload in permission_action/permission_scope/
-- permission_expires_at), 'credential' (a NEVER-ECHO secret ask; ask-time payload credential_env_var, the
-- answer's ciphertext in secret_blob — see Db.answerCredentialQuestion). Brand-new table => CREATE TABLE
-- IF NOT EXISTS is itself the additive migration for a fresh install (no ALTER needed), exactly like
-- runs/api_keys/connections/poll_jobs above; an EXISTING DB (already has questions from card 8701bdbb)
-- picks up the type/task_id/permission_*/credential_env_var/secret_blob columns via migrateQuestions()
-- below (ALTER TABLE ADD COLUMN — see QUESTION_ADDED_COLUMNS), backfilling every legacy row to
-- type='decision' in place. task_id is a deliberately SOFT link (no REFERENCES/FK): a deleted task must
-- not orphan this request's history row. options_json/recommendation are nullable ('decision'-only; a
-- pure-blocker ask carries neither); chosen_option/note are written by the human-only REST answer
-- endpoint (and, for 'credential', secret_blob instead — chosen_option/note are NEVER used for that type,
-- so the plaintext secret never lands in an agent-readable column). The manager-only ask/pull MCP tools +
-- the human-only REST answer route are the only writers — no agent MCP tool answers its own question
-- (mirrors the human-only-write trust posture of vault/git).
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),  -- CURRENT routing target, NOT provenance: reparentQuestions
                                            -- (below) unconditionally rewrites this on every manager/Lead recycle,
                                            -- so a row's session_id reflects whichever seat is LIVE now, not who
                                            -- filed it. See filed_by_session_id (card cb7d6998) for the filer.
  filed_by_session_id TEXT,                -- the ORIGINAL filing session id, set ONCE at insert, NEVER touched by
                                            -- reparentQuestions — deliberately no REFERENCES (a soft, historical
                                            -- pointer, like task_id below: the filing session may later be
                                            -- hard-deleted without orphaning this row). NULL on a legacy row
                                            -- created before this column existed — see QUESTION_ADDED_COLUMNS'
                                            -- own doc for why that NULL is unrecoverable, not just unset.
  project_id TEXT NOT NULL REFERENCES projects(id),
  type TEXT NOT NULL DEFAULT 'decision',   -- 'decision' | 'input' | 'permission' | 'credential' | 'notice'
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  options_json TEXT,
  recommendation TEXT,
  task_id TEXT,                            -- soft link to tasks(id) — deliberately no FK, see doc above
  permission_action TEXT,
  permission_scope TEXT,                   -- 'once' | 'standing', 'permission' type only — maps to
                                            -- Question.permissionScopeHint (card 6d5a6280): the ASKING
                                            -- AGENT's typed suggestion, never the human's decision. See
                                            -- decided_scope below for what was actually granted.
  permission_expires_at TEXT,
  decided_scope TEXT,                      -- 'once' | 'standing', the human's ANSWER-TIME grant; set only
                                            -- on decision='authorize' (fix(mcp): persist/surface scope+expiry)
  decided_expires_at TEXT,                 -- absolute ISO expiry paired with decided_scope; advisory only —
                                            -- see Question.decidedExpiresAt's doc
  answered_via TEXT,                       -- 'human' only when the human REST answer route wrote the answer
  credential_env_var TEXT,
  secret_blob TEXT,                        -- envelope ciphertext (v1:iv:tag:ct), 'credential' type only —
                                            -- NEVER mapped into the Question object (see toQuestion)
  provision_target TEXT,                   -- ask-time JSON {connection:{name,host},binding?:{profileId}} —
                                            -- credential auto-provisioning v1 (card 193de09e), INTENT only
  provision_connection_id TEXT,            -- set ONLY by the answer boundary once provisioned
  provision_binding_state TEXT,            -- 'pending' | 'applied' once provisioned; NULL ('none') otherwise
  fulfillment_target TEXT,                 -- ask-time JSON {profileId,key,expectedValue?} — grant-fulfilment
                                            -- observation (card 3880f783), 'permission' type only, INTENT only
  state TEXT NOT NULL DEFAULT 'pending',   -- 'pending' | 'answered' | 'consumed' | 'cancelled' | 'notice'
  chosen_option TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT,
  consumed_at TEXT,
  last_surfaced_state TEXT,                -- decisions-relay dedup signature (card 0c1365d0), NULL = never surfaced
  last_surfaced_at TEXT,
  cancelled_reason TEXT,                   -- question_cancel/dismiss (only ever set alongside state='cancelled')
  cancelled_by TEXT,                       -- 'agent' | 'human'
  cancelled_at TEXT,
  attachments_json TEXT                    -- card 432765ab: StoredQuestionAttachment[] JSON, NULL for a row
                                            -- with no attachments. Carries the absolute original/store paths
                                            -- internally — toQuestion NEVER maps it verbatim; see its own
                                            -- attachments-mapping for the public-safe projection.
);
-- Serves both the manager's pull (session_id + state='answered') and a future project-scoped inbox read.
CREATE INDEX IF NOT EXISTS idx_questions_session ON questions(session_id, state);
-- idx_questions_task (on task_id, card 695ebab0's soft task link) is deliberately NOT created here: on a
-- legacy DB predating that column, this CREATE TABLE IF NOT EXISTS is a no-op (the table already exists in
-- its OLD shape) but a CREATE INDEX in this same unconditional block would still run against the
-- not-yet-added column and throw "no such column: task_id". It's created in migrateQuestions() below,
-- AFTER the ALTER TABLE ADD COLUMN — see QUESTION_ADDED_COLUMNS.
-- Serves the answered-stuck watchdog's full scan (listAnsweredStuckQuestions: state='answered' AND
-- answered_at <= ?) and pullAnsweredQuestionsForAgent's per-agent join (card f88e91f0) — both filter on
-- state before/without a known session_id, which idx_questions_session (session_id-leading) can't serve.
CREATE INDEX IF NOT EXISTS idx_questions_state_answered ON questions(state, answered_at);
-- Card af08f7e8: the DELIVERY record for a sessionEnv-delivered credential (card 82b22817), deliberately
-- decoupled from the asking session's own questions row above — that row's session_id is a NOT NULL FK,
-- and deleteSession/deleteAgent/deleteProject cascade-delete every questions row for a session regardless
-- of state, so an answered credential's secret_blob + full history would otherwise be permanently destroyed
-- by an ordinary Archive-tab session delete, with zero warning. This table has NO FK to sessions/agents/
-- questions: source_question_id is a soft, historical pointer (mirrors questions.task_id), so a delivery
-- record survives long after the asking session (and its questions row) is gone. Never hard-deleted on
-- revoke — same "retain, never destroy" posture as questions.cancelled_at (see cancelQuestion's own doc):
-- revoked_at/revoked_by/revoked_reason mark a row terminal without erasing it. Only deleteProject
-- cascades this table (project_id is a NOT NULL FK) — deleting/archiving a SESSION or AGENT never touches
-- it, which is the whole point of the decoupling.
CREATE TABLE IF NOT EXISTS delivered_credentials (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  credential_env_var TEXT NOT NULL,
  secret_blob TEXT NOT NULL,               -- envelope ciphertext (v1:iv:tag:ct) — same shape as
                                            -- questions.secret_blob; NEVER mapped into any agent-reachable
                                            -- or human-REST-listed shape (see toDeliveredCredentialSummary)
  source_question_id TEXT,                 -- soft link to questions(id) — no FK, may outlive it
  delivered_at TEXT NOT NULL,              -- = the answering question's answered_at
  revoked_at TEXT,
  revoked_by TEXT,                         -- 'human' — this row is only ever revoked human-side
  revoked_reason TEXT,
  -- Card f44cc187: set ONCE, permanently, the first time resolveCredentialSessionEnv finds this row's
  -- credential_env_var reserved/invalid (a deny-list widening can silently de-provision an already-live
  -- credential). Dedupe key for BOTH the once-per-row durable credential_undeliverable event and the
  -- per-spawn console log (see markCredentialUndeliverableNotified's own doc) -- never cleared, never
  -- re-fires for the same row. NULL for every row that has never hit the backstop. Added to existing DBs by
  -- migrateDeliveredCredentialsAddedColumns() below (fresh installs already have it via this CREATE TABLE).
  undeliverable_notified_at TEXT
);
-- Serves the live-delivery read (resolveCredentialSessionEnv's project_id + revoked_at IS NULL scan) and
-- the human-only list surface.
CREATE INDEX IF NOT EXISTS idx_delivered_credentials_project ON delivered_credentials(project_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_id, position);
CREATE INDEX IF NOT EXISTS idx_api_keys_project ON api_keys(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_project ON runs(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
CREATE INDEX IF NOT EXISTS idx_run_events_project ON run_events(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_samples_ts ON session_usage_samples(ts);
CREATE INDEX IF NOT EXISTS idx_usage_samples_project ON session_usage_samples(project_id, ts);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_fire_at);
CREATE INDEX IF NOT EXISTS idx_wakes_due ON wakes(wake_at);
CREATE INDEX IF NOT EXISTS idx_companion_reminders_session ON companion_reminders(session_id, enabled);
CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_id, last_activity DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, column_key, position);
-- Card 3df86c87 — typed task-to-task relations (docs/decisions/3df86c87-*.md). A NEW table, so its indexes
-- live here (unlike idx_tasks_parent, which indexes the migrate-added tasks.parent_id and is created in
-- migrateTasks() after the ALTER). No FKs: deletion is application-level (deleteTask/deleteProject).
CREATE TABLE IF NOT EXISTS task_relations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  -- blocks: from BLOCKS to. discovered-from: from was discovered while working to. related: stored once, from < to.
  from_task_id TEXT NOT NULL,
  to_task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  -- Two INDEPENDENT bits on a blocks edge (tasks/edge-state.ts): declared = the user's explicit dependency
  -- (blockedBy/blocks writes only; also 1 on related/discovered-from rows), gates_deferral = backs the
  -- target's deferredUntilTaskId alias (alias writes + auto-release only). released = history only: the alias
  -- auto-released this edge and nothing declared it (display-only, never a live dependency). A row exists iff
  -- any of the three is set. NOTE: unreleased shape — a dev LOOM_HOME that booted an earlier draft keeps its
  -- old task_relations columns (CREATE TABLE IF NOT EXISTS); recreate it (drop the table) there.
  declared INTEGER NOT NULL DEFAULT 0,
  gates_deferral INTEGER NOT NULL DEFAULT 0,
  released INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  CHECK (declared = 1 OR gates_deferral = 1 OR released = 1),
  UNIQUE (from_task_id, to_task_id, type)
);
CREATE INDEX IF NOT EXISTS idx_task_relations_to ON task_relations(to_task_id, type);
CREATE INDEX IF NOT EXISTS idx_task_relations_project ON task_relations(project_id, type);
-- Card-policy waivers (card 9623e943): one row per (card, policy, requirement kind). Written ONLY by the
-- human-only REST route; no MCP tool reads-and-writes it. CREATE TABLE only (no migrated column).
CREATE TABLE IF NOT EXISTS card_policy_waivers (
  task_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  requirement_kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  waived_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, policy_id, requirement_kind)
);
-- Project-scoped waivers (card 0b165937): policy ids are per-project config, so a human waiver only means
-- something against the project whose policy it named. The (task_id, policy_id, requirement_kind) table above is
-- LEGACY: no longer written or read after migrateCardPolicyWaiversV2 backfills this one (kept for downgrade).
-- CREATE TABLE only (no migrated column, no extra index).
CREATE TABLE IF NOT EXISTS card_policy_waivers_v2 (
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  requirement_kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  waived_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, project_id, policy_id, requirement_kind)
);
-- Sticky card-policy matches (card 9623e943): a policy that has EVER matched a card keeps applying even after the
-- card is retitled out of its selector. Loom-owned: written only by the Db's own title chokepoints and the policy
-- evaluator; nothing an agent can call removes a row. CREATE TABLE only (no migrated column, no extra index).
CREATE TABLE IF NOT EXISTS card_policy_matches (
  task_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (task_id, policy_id)
);
-- Project-scoped sticky matches (card f330faee): policy ids are per-project config, so a sticky row is only
-- meaningful against the project whose config named that id. The (task_id, policy_id) table above is LEGACY: it is
-- no longer written or read after migrateCardPolicyMatchesV2 backfills this one (kept only so a downgrade still has
-- its data). CREATE TABLE only (no migrated column, no extra index).
CREATE TABLE IF NOT EXISTS card_policy_matches_v2 (
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (task_id, project_id, policy_id)
);
CREATE INDEX IF NOT EXISTS idx_orch_events_mgr ON orchestration_events(manager_session_id, ts);
-- worker_session_id, ts, kind are all ORIGINAL columns on this table (present since its very first
-- CREATE TABLE, unlike a later ALTER-added column) — so, like idx_orch_events_mgr above, these two are
-- plain CREATE INDEX IF NOT EXISTS additions that apply to every existing DB the moment exec(SCHEMA) runs
-- on boot; no ALTER TABLE / migrateXxx() step is needed for them (card bf0b902c).
-- idx_orch_events_worker: listEventsForWorker's WHERE worker_session_id = ? ORDER BY ts, rowid (~20 call
-- sites, incl. the crash-recovery watcher's per-candidate read and boot-reconcile) was a full SCAN of
-- every orchestration_events row plus a temp B-tree sort — measured 3.2-3.4ms/query on a 17.8k-row table,
-- and multiplied across every crash-recovery candidate every 60s that alone blocked the event loop for
-- seconds at a time (better-sqlite3 is synchronous). This index makes it an indexed SEARCH; sqlite's
-- implicit trailing rowid on every index entry also already satisfies the ORDER BY ts, rowid tie-break,
-- so no separate sort step is needed either.
-- idx_orch_events_kind: backs Db.listWorkerSessionIdsWithEventKind's WHERE kind IN (...) query — the crash-
-- recovery watcher's ONE indexed query to derive its candidate set (sessions that have EVER recorded a
-- session_died/worker_report_undelivered trigger) instead of walking every resumable session in the fleet
-- to find out which ones even have one (scope item 2 of bf0b902c). worker_session_id trailing makes the
-- DISTINCT projection index-only (no row lookups against the table itself).
CREATE INDEX IF NOT EXISTS idx_orch_events_worker ON orchestration_events(worker_session_id, ts);
CREATE INDEX IF NOT EXISTS idx_orch_events_kind ON orchestration_events(kind, worker_session_id);
-- Card db316c89: a partial expression index scoped to the one kind every msgId delivery-lookup filters
-- on — isQueuedMessageDelivered, listUndeliveredQueuedMessages, listUnresolvedQueuedMessagesForWorker and
-- getQueuedMessageDeliveredAt all narrow to kind = 'session_message_delivered' before extracting
-- detail_json's msgId, so this is the one partial predicate that serves every msgId json_extract they all
-- run (measured: a 39-54ms synchronous json_extract scan over every delivered row, growing linearly with
-- orchestration_events — on every drain, done report, resume, and all 4 recycle carries). kind and
-- detail_json are both ORIGINAL columns (present since this table's very first CREATE TABLE), so — like
-- idx_orch_events_worker/idx_orch_events_kind above — this is a plain CREATE INDEX IF NOT EXISTS applied
-- unconditionally on every boot; no ALTER TABLE / migrateXxx() step is needed. A query must repeat the
-- exact kind = 'session_message_delivered' predicate for sqlite to prove it can use this partial index —
-- see each call site's own EXPLAIN QUERY PLAN.
CREATE INDEX IF NOT EXISTS idx_orch_events_delivered_msgid
  ON orchestration_events(json_extract(detail_json, '$.msgId'))
  WHERE kind = 'session_message_delivered';
-- Shared project memory (card 2fd9abf9): a project-scoped durable knowledge store any worker/manager can
-- write to (memory_write), retrieved by FTS5 and injected into every kickoff (pinned always + top-K
-- related-on-match), so fleet-shared decisions/facts survive across sessions instead of living only in
-- hand-curated docs. UNIQUE(project_id, key) makes memory_write an upsert-by-key — a second write to the
-- same key overwrites in place (see upsertProjectMemory), never a duplicate row. version (below) was
-- added post-launch by card a5f98bb4 (the optimistic-concurrency guard) — applied to existing DBs by
-- migrateProjectMemory() below (fresh installs already have it via this CREATE TABLE).
CREATE TABLE IF NOT EXISTS project_memory (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  key TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,      -- pinned notes ride IN FULL on every kickoff, NEVER evicted
  tags TEXT NOT NULL DEFAULT '[]',        -- JSON string[]
  version INTEGER NOT NULL DEFAULT 1,     -- monotonic CAS token (card a5f98bb4) — +1 on every write, in SQL
  request_ids TEXT,                       -- nullable JSON string[] of linked Request ids (card e6d270b3);
                                           -- NULL means "links nothing" — resolved against the LIVE requests
                                           -- store at read time, never frozen here (see toProjectMemoryEntry
                                           -- + sessions/project-memory-request-links.ts)
  trigger_glob TEXT NOT NULL DEFAULT '',  -- card aeec1880: optional path-glob predicate gating a pinned
                                           -- note's delivery to a matching kickoff; '' (mirrors title's own
                                           -- empty-means-unset convention) = no predicate, behaves exactly
                                           -- like an ordinary pinned note. See ProjectMemoryEntry.triggerGlob.
  -- @decision 57a91801 — gates kickoff delivery only; see ProjectMemoryEntry.expiresAt's own doc + the
  -- decision record for the full contract (eviction/dedup/deletion are all unaffected by this field).
  expires_at TEXT NOT NULL DEFAULT '',    -- optional ISO expiry; '' (same empty-means-unset convention as
                                           -- trigger_glob above) = never expires.
  last_writer_session_id TEXT,            -- card 06fe6061: the session that made the latest write, stamped
  last_writer_role TEXT,                  -- SERVER-SIDE from the calling session. NULL = writer unknown
  last_writer_agent TEXT,                 -- (every pre-migration row) — never a guess.
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_retrieved_at TEXT,                 -- NULL until first retrieved; feeds LRU-by-retrieval eviction
  retrieval_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE(project_id, key)
);
CREATE INDEX IF NOT EXISTS idx_project_memory_project ON project_memory(project_id, pinned, last_retrieved_at);
-- FTS5 full-text index over title+text, kept in sync via the triggers below (an external-content table
-- keyed by rowid, so the index can never drift from project_memory). Pure local BM25 ranking — no
-- embedding endpoint, no metered API call (the v1 "zero metered tokens" constraint). This is the daemon's
-- first FTS5 usage; confirm better-sqlite3's bundled SQLite has FTS5 compiled in (it does by default).
CREATE VIRTUAL TABLE IF NOT EXISTS project_memory_fts USING fts5(
  title, text, content='project_memory', content_rowid='rowid'
);
CREATE TRIGGER IF NOT EXISTS project_memory_ai AFTER INSERT ON project_memory BEGIN
  INSERT INTO project_memory_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
END;
CREATE TRIGGER IF NOT EXISTS project_memory_ad AFTER DELETE ON project_memory BEGIN
  INSERT INTO project_memory_fts(project_memory_fts, rowid, title, text) VALUES ('delete', old.rowid, old.title, old.text);
END;
-- Scoped to "OF title, text" so a pure retrieval-bump UPDATE (touchProjectMemoryRetrieved, which only
-- ever writes last_retrieved_at/retrieval_count) never fires this trigger — no needless FTS churn on
-- every retrieval.
CREATE TRIGGER IF NOT EXISTS project_memory_au AFTER UPDATE OF title, text ON project_memory BEGIN
  INSERT INTO project_memory_fts(project_memory_fts, rowid, title, text) VALUES ('delete', old.rowid, old.title, old.text);
  INSERT INTO project_memory_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
END;
-- Append-only history of a project-memory note's PRIOR text (card 5ccc2462) — one row per update that
-- actually CHANGES "text" (written inside the same transaction as upsertProjectMemoryChecked; a
-- metadata-only patch, e.g. title/pinned/tags with "text" omitted or resent byte-identical, writes no
-- row — see upsertProjectMemoryChecked's own call site). Scoped by "key", NOT a live foreign key to
-- project_memory.id — memory_id records which incarnation of the row produced each transition.
-- memory_forget DELETES every row for its key, in the same transaction as the live-row delete (card
-- 5ccc2462 round 2, reversing round 1's "forget does not purge history" — a forgotten note can hold a
-- pasted secret or a wrong personal detail, and leaving every prior version readable with no purge path
-- would make "forget" a lie) — see deleteProjectMemory's own doc comment. Bounded per (project_id, key)
-- at PROJECT_MEMORY_HISTORY_MAX_ROWS_PER_KEY rows, pruned oldest-first in the same transaction as the
-- insert (each row stores BOTH old and new text, so this is not a free-growing log) — see
-- recordProjectMemoryHistory's own doc comment. Every column exists at CREATE TABLE time (no ALTER TABLE
-- needed), so there is no base-schema index referencing a migration-added column for this table.
CREATE TABLE IF NOT EXISTS project_memory_history (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  memory_id TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,               -- the project_memory.version this transition PRODUCED (old_text was version-1's text, new_text is this version's)
  old_text TEXT NOT NULL,
  new_text TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  writer_session_id TEXT,                 -- card 06fe6061: who produced this version; NULL = unknown (pre-migration row).
  writer_role TEXT,                       -- Added to existing DBs by migrateProjectMemory() (no index references them).
  writer_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_project_memory_history_key ON project_memory_history(project_id, key, updated_at);

-- @decision 2a6a292a round 20 (card aa7677fa) — a Loom-owned ledger (never git-derived); see that record's
-- round-20 section for why a forged commit can never enter it and so can never make a walk reach trust.
-- @decision 5958c149 -- worker_landed_tip is a DIFFERENT fact from tip above: tip is the squash
-- commit's OWN sha (mainline-reachability walking); worker_landed_tip is the WORKER BRANCH's head at
-- squash time (the Loom-Landed-Tip trailer value). Nullable, stamped ONLY for a solo landing whose
-- in-process verifyLandedAsOwnCommit classified "ok" or "displaced" (never "forged"/"unreadable"/
-- uncaptured) -- see sessions/service.ts's write call for the exact gate. NULL for every batch row (batch
-- carries no Loom-Landed-Tip at all) and for a legacy/pre-card solo row. A reader must match on
-- (project_id, repo_key, tip=the exact squash sha asked about) via Db.getVerifiedLandedTip -- NEVER
-- the branch column (that is the MAINLINE branch the landing went onto, not the worker's own branch --
-- see the record's own "Correction" section for why matching it makes the lookup miss always) -- and never
-- "latest row for a scope" -- and must treat an absent row (no match, a pruned/deleted scope, or a legacy
-- row with this column NULL) as exactly today's strict-trailer fallback, never a stale value from a
-- different sha. See docs/decisions/5958c149-*.md.
-- @decision e8d4fdc3 round 2 -- worker_branch is a THIRD, independent fact (fresh installs get it here;
-- migrateMainlineLandedCommits() ADD COLUMNs it for a pre-existing DB -- same dual CREATE-TABLE+migrate
-- shape worker_landed_tip above already uses; never in this CREATE TABLE's own INDEX statements though --
-- SCHEMA's index statements run before migrate*()). It is the WORKER's own branch name (never the branch
-- column above, which is the MAINLINE branch landed onto) -- the fallback
-- Db.getLandedCommitByWorkerTip/getWorkerTipLedgerFacts now match on
-- (project_id, repo_key, worker_branch, worker_landed_tip) together, never worker_landed_tip alone: a
-- review fork cut from a landed branch's own headSha shares that SAME tip without being that branch, and
-- the old tip-only match let that fork resolve as "this branch already landed" (the production Code
-- Review repro this round fixes). A legacy row has worker_branch NULL and so can never satisfy an
-- equality match against any real branch name -- fails closed by construction, no extra code needed.
CREATE TABLE IF NOT EXISTS mainline_landed_commits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_key TEXT NOT NULL,
  branch TEXT NOT NULL,
  tip TEXT NOT NULL,
  base TEXT NOT NULL,
  landed_at TEXT NOT NULL,
  worker_landed_tip TEXT,
  worker_branch TEXT
);
-- The walk (Db.isMainlineLedgerReachable) looks up by (project_id, repo_key, branch, tip) and DOES use
-- this index for that lookup. Round 5 (card c13666c6) measured via EXPLAIN QUERY PLAN that
-- getGoneBranchLedgerRowsByTips' own (project_id, repo_key) + "tip IN (...)" query does NOT use this
-- index -- its WHERE clause leaves the branch column unconstrained, and this repo's DB never runs
-- ANALYZE, so without gathered stats the planner instead picks a DIFFERENT (project_id, repo_key)-prefixed
-- index as a plain (project_id, repo_key) scope scan -- see idx_mainline_landed_commits_branch_id's own
-- comment below for which one, and why that answer has already changed once.
CREATE INDEX IF NOT EXISTS idx_mainline_landed_commits_tip ON mainline_landed_commits(project_id, repo_key, branch, tip);
-- Card c13666c6 round 3: served the old per-branch prune, removed in round 2 (see docs/decisions/c13666c6-*.md
-- section 2). NOT dead, despite round 3's own claim: this repo's DB never runs ANALYZE, so a bare
-- (project_id, repo_key) scope scan with no further column constrained can land on EITHER this index or
-- any other (project_id, repo_key)-prefixed index on this table -- an unstats'd-planner tie-break, not a
-- correctness fact, and it has already shifted once. Round 5 measured getGoneBranchLedgerRowsByTips' own
-- scope scan landing HERE. Card eaa057d5 then added a second (project_id, repo_key)-prefixed index,
-- idx_mainline_landed_commits_worker_branch -- and re-measuring post-eaa057d5 (EXPLAIN QUERY PLAN, no
-- ANALYZE) shows getGoneBranchLedgerRowsByTips now lands on THAT index instead. What still keeps THIS
-- index alive today (re-measured the same way): Db.resolveGoneBranchLedgerBoundary's bare
-- "ORDER BY id ASC LIMIT 1" scope query and Db.getGoneBranchLedgerMaxRowId's "MAX(id)" scope query both
-- still pick this index specifically -- neither lands on idx_mainline_landed_commits_worker_branch, which
-- carries no id column to serve either. Either way the cost is the same bounded (project_id, repo_key)
-- scope scan (round 5 made the call site's own cost bounded regardless of which index or scan shape
-- answers it -- see git/worktrees.ts's classifyAgainstLedgerUncached); don't hardcode "which index serves
-- which scope-only query" from this comment without re-measuring -- it is a planner artifact, not a
-- schema guarantee, and it has already drifted once.
CREATE INDEX IF NOT EXISTS idx_mainline_landed_commits_branch_id ON mainline_landed_commits(project_id, repo_key, branch, id);

-- @decision e8d4fdc3 -- a SEPARATE, trust-walk-INERT per-branch batch-landing record; the batch-side twin
-- of mainline_landed_commits.worker_landed_tip (solo only -- that column is always NULL for a batch row).
-- mainline_landed_commits' own tip/base chain is read by Db.isMainlineLedgerReachable for
-- mainline-watermark TRUST (card aa7677fa rounds 19-21, docs/decisions/2a6a292a-*.md) -- a batch's own
-- per-branch cherry-pick sub-range is NEVER a real historical mainline tip (only the batch's single
-- baseMainSha->batchHeadSha fast-forward ever is), so recording per-branch rows THERE would inject
-- non-genuine "mainline tip" states into a chain the trust walk assumes is built entirely from real
-- landings. This table is NEVER read by isMainlineLedgerReachable, advanceMainlineWatermark{,ForBatch}, or
-- any other trust decision -- it exists solely to answer "which batch-landed commit does worker branch
-- tip X correspond to" (Db.getBatchLandedWorkerTip). Written UNCONDITIONALLY, immediately after a batch's
-- cherry-pick actually lands a branch for real -- NEVER for a noop/already-merged classification, the
-- same purity bar card aa7677fa round 20's "Do not" list holds mainline_landed_commits.worker_landed_tip
-- to (a retroactive git-content/trailer-equivalence proof is weaker than "Loom's own merge code just ran,
-- right now, with no adversarial ambiguity" and must never earn a row here either). See
-- docs/decisions/e8d4fdc3-*.md.
-- @decision e8d4fdc3 round 2 -- worker_branch is in the CREATE TABLE directly (never a migrate*() ADD
-- COLUMN) because this table is new on this still-unreleased branch -- no production install has ever
-- created it in the old 5-column shape, so there is nothing to migrate. NOT NULL (unlike
-- mainline_landed_commits.worker_branch, which must tolerate a pre-existing legacy row): every writer of
-- this table always has the worker's own branch name in hand. A reader matches on
-- (project_id, repo_key, worker_branch, worker_landed_tip) together -- never worker_landed_tip alone; see
-- that column's own doc on mainline_landed_commits above for why (a review fork sharing a landed branch's
-- tip without being that branch).
CREATE TABLE IF NOT EXISTS batch_landed_worker_tips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_key TEXT NOT NULL,
  worker_branch TEXT NOT NULL,
  worker_landed_tip TEXT NOT NULL,
  landed_sha TEXT NOT NULL,
  landed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_batch_landed_worker_tips_lookup ON batch_landed_worker_tips(project_id, repo_key, worker_branch, worker_landed_tip);
`;

/**
 * app_meta marker for the one-time `archived_at` backfill (backfillArchivedAtOnce) — sessions that exited
 * BEFORE auto-archive-on-exit shipped. Daemon-GLOBAL (app_meta is not project-scoped); set once per LOOM_HOME.
 */
const ARCHIVED_AT_BACKFILL_KEY = "archived_at_backfill_done";

/**
 * app_meta marker for the one-time `held` backfill (backfillHeldFromTitlesOnce) — seeds the structured
 * Task.held flag from the LEGACY uppercase-HOLD/CONFIRM title heuristic so cards intentionally parked
 * before the flag existed keep their idle-watchdog discount. Daemon-GLOBAL; set once per LOOM_HOME.
 */
const HELD_BACKFILL_KEY = "task_held_title_backfill_done";
/** app_meta marker for the one-shot legacy `deferred_until_task_id` column → `task_relations` backfill (card 3df86c87). */
const DEFERRAL_EDGES_BACKFILL_MARKER = "task_deferral_edges_backfill_done";
/** app_meta one-shot marker for the legacy `card_policy_matches` → `card_policy_matches_v2` backfill (card f330faee). */
const CARD_POLICY_MATCHES_V2_BACKFILL_MARKER = "card_policy_matches_v2_backfill_done";
/** app_meta one-shot marker for the legacy `card_policy_waivers` → `card_policy_waivers_v2` backfill (card 0b165937). */
const CARD_POLICY_WAIVERS_V2_BACKFILL_MARKER = "card_policy_waivers_v2_backfill_done";
/** app_meta one-shot marker for the profile→agent credential-grant fan-out (card afe1bc90). */
export const CREDENTIAL_GRANT_FANOUT_MARKER = "profile_credential_grants_fanout_done";
/** app_meta key holding the fan-out's durable JSON summary ({@link CredentialGrantFanoutSummary}) the notice card reads. */
export const CREDENTIAL_GRANT_FANOUT_SUMMARY_KEY = "profile_credential_grants_fanout_summary";
/** app_meta key holding the fan-out's per-agent null→worker exemption provenance ({@link CredentialGrantFanoutExemptions}). */
export const CREDENTIAL_GRANT_FANOUT_EXEMPT_KEY = "profile_credential_grants_fanout_exempt";

/** Per agent id: the connection ids / capability slugs that arrived from a role:null profile's fan-out (not already on the agent row). */
export interface CredentialGrantFanoutExemptions {
  v: 1;
  agents: Record<string, { connections: string[]; capabilities: string[] }>;
}

/** One agent's slice of the fan-out summary: what moved onto it and what was dropped as dead. */
export interface CredentialGrantFanoutAgentEntry {
  agentId: string;
  agentName: string;
  projectId: string;
  /** Connection ids the agent now carries FROM the profile (after the union with its own). */
  movedConnections: string[];
  movedCapabilities: { slug: string; connectionId?: string }[];
  /** Grants dropped because the connection is scoped to a different project than this agent's. */
  droppedCrossProject: { kind: "connection"; connectionId: string }[];
  /** Capabilities whose connection binding is scoped to a different project: the slug is KEPT, only the connectionId is stripped. */
  strippedCapabilityBindings: { slug: string; connectionId: string }[];
  /** Connection ids that no longer exist — carried over unchanged (they fail closed at use time, exactly as before). */
  dangling: string[];
}
export interface CredentialGrantFanoutProfileEntry {
  profileId: string;
  profileName: string;
  /** True when no agent is bound to the profile: its grants reached nobody and moved nowhere. */
  orphaned: boolean;
  profileConnections: string[];
  profileCapabilities: { slug: string; connectionId?: string }[];
  agents: CredentialGrantFanoutAgentEntry[];
}
export interface CredentialGrantFanoutSummary { v: 1; at: string; profiles: CredentialGrantFanoutProfileEntry[] }

/**
 * app_meta key PREFIX for a companion's home channel (the proactive/outbound "where to reach the owner"
 * target — a single JSON blob `{channel, chatId}`), PER-SESSION (multi-companion cross-delivery fix,
 * task e849a487): each companion session gets its OWN key `companion_home:<sessionId>`, mirroring the
 * per-row route already used by companion_reminders.route — NOT a single daemon-GLOBAL singleton (that
 * was the bug: with ≥2 enabled companions, one shared key meant every heartbeat carried the SAME route
 * regardless of which companion armed it). Still app_meta (NO new table). Read by
 * getCompanionHome/setCompanionHome/clearCompanionHome.
 */
const COMPANION_HOME_KEY_PREFIX = "companion_home:";
/** Legacy PRE-multi-companion global key (single shared home for the one-companion era). Read ONLY by
 *  the one-shot migrateCompanionHomeToPerSession() backfill below; never written again. */
const COMPANION_HOME_KEY_LEGACY = "companion_home";

/**
 * app_meta key PREFIX for a session's board-read snapshot (card 15bdb031 / 9c8e256e) — MUST mirror
 * orchestration/board-read.ts's own private `BOARD_READ_META_PREFIX` byte-for-byte; that module owns the
 * snapshot content/shape (this file deliberately stays generic re: what's stored, per its own doc
 * comment), but session-removal cleanup lives here alongside every other per-session cascade
 * (deleteSession/deleteProject/deleteAgent already clean up wakes/reminders/grants/questions the same
 * way). The real key is `board_read:<sessionId>:<projectId>` (one row per project a session ever read,
 * card e9750bc2) — a session can hold several, so cleanup is a PREFIX delete on `board_read:<sessionId>:`,
 * never a single exact-key delete like COMPANION_HOME_KEY_PREFIX's.
 */
const BOARD_READ_META_PREFIX = "board_read:";

/** @decision 3a5c5d4a (round 5) — keyed by the LITERAL repoPath (via {@link literalRepoPathKey}), never
 *  a filesystem walk of it: this is the lookup key `git/bounded.ts`'s registered resolver uses, and a
 *  walk-derived key would be exactly as steerable as whatever repoPath currently resolves to on disk. */
const commondirTrustPinKey = (repoPath: string): string => `commondir-trust-pin:${literalRepoPathKey(repoPath)}`;
/** A small per-(project, repoKey) index pointing at the literal `repoPath` its pin is stored under — lets
 *  a rebind/delete retire the right {@link commondirTrustPinKey} row without a full-table scan. */
const commondirTrustPinIndexKey = (projectId: string, repoKey: string): string => `commondir-trust-pin-index:${projectId}:${repoKey}`;

/**
 * @decision 87b1c8a1 — a caller must catch THIS type only, mapping it to its usual 409/`ok({error})`;
 * never a bare `catch (e)` that would also hide a real internal fault as a false "conflict" refusal.
 */
export class CommondirPinConflictError extends Error {
  constructor(message: string) { super(message); this.name = "CommondirPinConflictError"; }
}

/**
 * app_meta key for the wedged-worktree tracking set (task dea6728e — the threadpool-safe redo of
 * bd9fc808). A single JSON array of {@link WedgedWorktreeEntry}, daemon-GLOBAL, mirroring
 * getCompanionHome's single-JSON-key pattern (NO new table for what is expected to stay a handful of
 * entries). Read/written by listWedgedWorktrees/recordWorktreeWedgeAttempt/markWorktreeNeedsHuman/
 * clearWedgedWorktree.
 */
const WORKTREE_WEDGED_KEY = "worktree_wedged";

/**
 * The bounded-growth cap for `companion_messages` (bug 0f01f234 — the in-app chat history store): the most
 * recent rows per (session_id, channel) kept; `insertCompanionMessage` prunes anything older on every
 * insert, so the table is a ring buffer and can never grow unbounded across a long-lived companion.
 */
const MAX_COMPANION_MESSAGES = 200;

/**
 * The bounded-growth cap for `platform_config_history` (card db1e3503): the most recent rows kept.
 * `recordPlatformConfigChange` prunes anything older on every insert, so the table is a ring buffer and
 * can never grow unbounded. 200 rows of a handful of infrequently-touched daemon-global tuning fields is
 * a generous span (mirrors MAX_COMPANION_MESSAGES's own reasoning) without ever needing real retention.
 */
const PLATFORM_CONFIG_HISTORY_LIMIT = 200;

/**
 * The bounded-growth cap for `project_config_history` (card a0cafef2, sibling of
 * PLATFORM_CONFIG_HISTORY_LIMIT): the most recent rows kept, PER PROJECT (the ring eviction below is
 * scoped `WHERE project_id = ?`, unlike the platform table's single daemon-global ring) — so one busy
 * project's config churn can never evict a quiet project's history. `recordProjectConfigChange` prunes
 * anything older on every insert. 200 rows of a handful of infrequently-touched project-level config
 * fields per project is a generous span, mirroring PLATFORM_CONFIG_HISTORY_LIMIT's own reasoning.
 */
const PROJECT_CONFIG_HISTORY_LIMIT = 200;

/**
 * The bounded-growth cap for conversation history (card 85f62475): the most recent N conversations retained
 * per session — "/new" evicts the whole OLDEST conversation (its companion_messages rows + its
 * companion_conversations row) once this is exceeded, never a partial/mid-conversation prune. Hardcoded,
 * mirroring MAX_COMPANION_MESSAGES's own hardcoded-const pattern (no PlatformConfig knob — no demand signal
 * yet). MAX_COMPANION_MESSAGES's ring buffer is per (session, channel, conversation), so a single-channel
 * session bounds to ~4k rows (20 x 200), but a session spanning 2 channels (in-app + Telegram) can hold up
 * to ~200 rows PER CHANNEL PER conversation — ~8k rows total for that session.
 */
const MAX_RETAINED_CONVERSATIONS = 20;

/** @decision 2a6a292a round 20 (card aa7677fa) — hops `isMainlineLedgerReachable`'s walk crosses before
 * failing closed (freezing as before); a realistic lag is 1-2, 50 is generous headroom, never unbounded. */
const MAINLINE_LEDGER_WALK_CAP = 50;

/** Max chars for a conversation-list preview (card 85f62475) — full text is always available via the
 *  fetch-one-conversation read; the list is not the place to ship whole message bodies. */
const CONVERSATION_PREVIEW_MAX_CHARS = 120;

/**
 * Clamp for a bounded archived-sessions page (listArchivedSessionsPage/listAllArchivedSessionsPage) — the
 * cross-project Archive endpoint was measured returning the FULL archived set unpaginated (2137 rows /
 * 2.4MB on the live instance; see project-memory `perf-profile-2026-07-16-findings`). A caller's requested
 * `limit` is clamped into [1, MAX_ARCHIVED_PAGE] so a stray huge value can't reintroduce the same payload.
 */
const MAX_ARCHIVED_PAGE = 500;

/** Case-insensitive substring match, escaped for SQLite LIKE so a literal `%`/`_`/`\` in the query text
 *  can't widen the match (mirrors deleteMetaPrefix's own escaping elsewhere in this file) — shared by the
 *  archived-sessions server-side search filters (card b9161ad2). Pair with `ESCAPE '\\'` in the LIKE clause. */
function likeSubstring(q: string): string {
  return `%${q.replace(/[\\%_]/g, "\\$&")}%`;
}

/** Clamp for a bounded schedule-fire history page (listScheduleHistory) — same bound + rationale as
 *  MAX_ARCHIVED_PAGE: the history read is god-eye over every fire ever recorded, so a stray huge `limit`
 *  can't be allowed to return the whole event log in one payload. */
const MAX_SCHEDULE_HISTORY_PAGE = 500;

/** The schedule-fire orchestration-event kinds backing the run-history view (a paused/usage-limited tick
 *  records NO event, so there is deliberately no in-tick `skipped` outcome — `schedule_fire_missed` is a
 *  boot-time reconcile finding, a different thing; card f9802e9f). Kept as a frozen tuple so the SQL
 *  `IN (...)` clause and any consumer stay in lockstep. */
const SCHEDULE_FIRE_KINDS = ["schedule_fired", "schedule_fire_deferred", "schedule_fire_failed", "schedule_fire_missed"] as const;

/** Clamp for a bounded gate-history page (listGateEvents, card a1c86452) — same posture as
 *  MAX_ARCHIVED_PAGE: a caller's `limit` is clamped into [1, MAX_GATE_HISTORY_PAGE] so a huge value can't
 *  return an unbounded event set. A "load more" client reads the effective `limit` back to detect capping.
 *  Exported (card 753d9911) so the `gate_history` MCP tool's description can cite the same number without
 *  redeclaring it, mirroring MAX_EVENTS_SEARCH_PAGE's own export for `events_search`. */
export const MAX_GATE_HISTORY_PAGE = 200;

/** DEFAULT page size for `gate_history` when `limit` is omitted (card 67c54f48). Sized BELOW the
 *  tool-result cap BY MEASUREMENT, same posture as DEFAULT_AGENT_SUMMARY_CAP: an unprojected
 *  GateHistoryRow measured ~904 chars (2026-09-22) — matching the original 54,350/60≈905-chars/row
 *  evidence that motivated 23fde5f8; the row shape has NOT grown, the batch/emit-compare fields added
 *  since are almost always `null`. The old default of 100 was never fixed by 40f4cae9's `fields:[...]`
 *  projection — `pickFields` returns rows unchanged when `fields` is omitted, so an un-opted-in call
 *  still returned ~90,400 chars. 25 × ~904 ≈ 22.6K chars, under half the shared ~48K "safely inline"
 *  budget every sibling DEFAULT_*_CAP targets (SPILL_INLINE_BUDGET_CHARS, spill.ts). Bounds the DEFAULT
 *  only — an explicit `limit` still opts a caller past it, up to MAX_GATE_HISTORY_PAGE. A caller wanting
 *  more rows per page should narrow with `fields:[...]` first — see the tool description. */
export const DEFAULT_GATE_HISTORY_PAGE = 25;

/** Clamp for a bounded, kind-filterable events-forensics page (listOrchestrationEventsBounded, card
 *  80b7a33b) — same posture as MAX_GATE_HISTORY_PAGE: a caller's `limit` is clamped into [1,
 *  MAX_EVENTS_SEARCH_PAGE] so a huge value can't return an unbounded slice of the event log. Exported so
 *  the `events_search` MCP tool's description can cite the same number without redeclaring it. */
export const MAX_EVENTS_SEARCH_PAGE = 200;

/** The gate-run orchestration_event kinds that constitute Gates-page HISTORY — one row per daemon-executed
 *  lane run: a worker self-check (`worker_gate`), a merge gate + its transient-kill retry (`build_gate` /
 *  `build_gate_retry`, both gateType "merge"), and a scoped deploy (`deploy`). The marker-only
 *  `build_gate_retry_attempt` carries no outcome, so it is deliberately excluded. */
const GATE_HISTORY_KINDS = ["worker_gate", "build_gate", "build_gate_retry", "deploy"] as const;

/** The agent re-adopt path's audit payload for {@link Db.resetMainlineWatermark} (card 59af786c; see its `audit` doc). */
export interface MainlineReadoptAudit {
  actor: { sessionId: string; role: string };
  reason: string;
  from: { branch: string; sha: string } | null;
  /** A LOWER BOUND when `commitCountTruncated` (the listing was capped); `null` when the range could not be read. */
  commitCount: number | null;
  commitCountTruncated?: boolean;
  /** The open mainline alert (any delivery state) this re-adopt cleared, so the durable events name it even when the marker was already delivered. */
  clearedAlert?: { branch: string; from: string; to: string; evidence: string[] };
  /** Set only when the branch's live tip differed from the blessed tip when the range was listed (the sha it then pointed at, or null if unreadable). */
  liveTipMovedDuringReadopt?: string | null;
}
// @decision 9f7f2b50 — do not delete these kinds in deleteAgent's cascade, and do not add a kind here
// without also stamping detail.projectId for it in appendEvent — an excluded row that keeps a session-only
// projectId derivation goes unfindable the instant its session is gone (deleteProject still purges all of it).
const DURABLE_AUDIT_EVENT_KINDS: ReadonlySet<OrchestrationEventKind> = new Set<OrchestrationEventKind>([
  // Security / trust-boundary
  "credential_revoked", "credential_undeliverable", "manager_manage", "deploy", "worker_gate", "host_gate", "host_job_run", "discovery_block_injection",
  "engine_session_rotated", "engine_session_id_refused", "engine_session_id_collision", "codex_auto_commit", "restart_orphaned_ops", "mainline_moved_outside_loom", "mainline_readopted", "vault_autocommit_refused_code_repo",
  "vault_index_lock_stale", "vault_index_lock_cleared", "agent_profile_rebind", "grants_repinned", "orphaned_workers_adopted", "ssh_command_run", "ssh_host_key_repinned",
  // Cross-board / cross-project escalation trail
  "platform_escalate", "escalation_triaged", "audit_finding", "workspace_audit_suggestion",
  "cross_project_message", "assistant_relay_message", "session_message", "session_steer_dropped",
  // Gate / merge history
  "build_gate", "build_gate_retry_attempt", "build_gate_retry", "build_gate_single_file_retry",
  // Card 2ec00f6a: attempt 1's own verdict, written before the retry runs (it is a link of the same admission, card 68155573) — see its types.ts doc.
  "build_gate_single_file_retry_attempt",
  "merge_request", "merge_done", "merge_rejected", "merge_cancelled", "merge_landing_started", "merge_landing_aborted", "batch_merge_forfeited", "batch_merge_branch_diverted", "batch_merge_head_moved", "batch_merge_ff_unverified", "batch_merge_dropped", "batch_merge_branch_retained", "merge_branch_retained", "kill_switch",
  // Incident / forensic record
  "session_died", "session_recovery_abandoned", "worker_report_undelivered", "worker_exited_without_report",
  "manager_exited_with_live_workers", "fleet_resume_failed", "manager_crash_resume_failed",
  "parked_manager_workers_unresumed", "crash_recovery_nul_filled", "fleet_resume_entry_failed", "setup_resume_superseded", "rate_limit_bailed", "usage_latch_cleared", "session_message_gave_up", "manager_kickoff_dropped", "manager_kickoff_dropped_resolved",
  "paste_length_loss", "paste_tripwire_give_up", "prompt_mismatch_unresolved", "repeated_tool_call",
  "codex_submit_unconfirmed", "codex_boot_stuck", "claude_boot_dialog_stuck", "claude_boot_dialog_resolved", "modal_hold_released", "permission_denied", "codex_unsupported_capability", "harness_default_skipped", "harness_role_forced_claude", "codex_isolation_gap_disclosed", "companion_zero_reply_detected",
  // Card ba22005b: a real host-process kill decision (a daemon-managed, fleet-shared background server child), same bucket as codex_auto_commit above.
  "code_graph_memory_recycled",
  // Card ba22005b CR follow-up: the paired "backstop tripped, stopped recycling" record — see that kind's own doc in shared/src/types.ts.
  "code_graph_memory_recycle_suspended",
  // Owner-interaction records (ruled durable — lead gen 345, low volume, provenance IS the value)
  "question_asked", "question_amended", "request_escalated", "task_held_cleared",
]);

/**
 * One worktree dir whose killable removal was force-KILLED on timeout (genuinely wedged, not a clean
 * reject) — see removeWorktree/killableRemoveDir in git/worktrees.ts. This is NOT a permanent quarantine:
 * the owner pushed back that "wedged" must not mean "dangles forever" — most wedges are eventually
 * resolvable (a held OS-indexer/Defender-scan handle releases on its own, or a pnpm-junction structure
 * `fs.rm` chokes on but `rmdir /s /q` actually deletes), so SessionService retries it on a SLOW cadence
 * (once per boot + a low-frequency in-session sweep) rather than skipping it forever. `needsHuman` flips
 * true only past a long give-up bound (many attempts over days) — the rare truly-permanent case — at
 * which point auto-retry stops and it's surfaced for a human to investigate/delete manually.
 */
export interface WedgedWorktreeEntry {
  worktreePath: string;
  /** the canonical repo path, carried so the background sweep can retry it without a session lookup. */
  repoPath: string;
  firstWedgedAt: string;
  lastAttemptAt: string;
  attempts: number;
  reason: string;
  needsHuman: boolean;
}

/**
 * Group `entries` by {@link worktreeIdentityKey} and fold any group with more than one member into ONE
 * fail-closed view — a singleton group passes through unchanged. card 1243e342 (CR 601ab6c2): a pre-fix
 * daemon could already have written two raw-keyed entries for the SAME dir under differently-spelled
 * paths; a caller must never see an unparked duplicate alone while a sibling duplicate is parked.
 * `needsHuman` is the OR across the group (one park parks the whole identity); `attempts` is the MAX
 * (never under-report); `firstWedgedAt`, and the returned `worktreePath`/`repoPath`/`reason`, come from
 * the EARLIEST entry (consistent provenance); `lastAttemptAt` is the LATEST (most informative recency).
 * The ONE shared fold every `Db` wedge-tracking read AND write routes through — see
 * `docs/decisions/40b63f1c-boot-reconcile-worktree-protection-keyed-on-path-not-row.md`'s Round 3.
 */
function collapseWedgedByIdentity(entries: WedgedWorktreeEntry[]): WedgedWorktreeEntry[] {
  const groups = new Map<string, WedgedWorktreeEntry[]>();
  for (const e of entries) {
    const key = worktreeIdentityKey(e.worktreePath);
    const g = groups.get(key);
    if (g) g.push(e); else groups.set(key, [e]);
  }
  const out: WedgedWorktreeEntry[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) { out.push(group[0]!); continue; } // length just checked above
    const earliest = group.reduce((a, b) => (a.firstWedgedAt <= b.firstWedgedAt ? a : b));
    const latestAttempt = group.reduce((a, b) => (a.lastAttemptAt >= b.lastAttemptAt ? a : b));
    out.push({
      ...earliest,
      needsHuman: group.some((e) => e.needsHuman),
      attempts: Math.max(...group.map((e) => e.attempts)),
      lastAttemptAt: latestAttempt.lastAttemptAt,
    });
  }
  return out;
}

/**
 * app_meta key for boot-reconcile Pass-A merge-reconciliation wedge tracking (card c33f94b2) — mirrors
 * WORKTREE_WEDGED_KEY's single-JSON-array pattern exactly (a handful of entries expected, no new table).
 * Tracks a worker session whose stamped `repoKey` names no entry in its project's CURRENT repo registry
 * ({@link UnknownRepoKeyError} from resolveRepoByKey) — a condition that, unlike a transient git failure,
 * cannot clear by simply retrying: the key will never resolve on its own. Read/written by
 * listMergeReconcileWedges/recordMergeReconcileWedgeAttempt/markMergeReconcileEscalated/
 * clearMergeReconcileWedge.
 */
const MERGE_RECONCILE_WEDGED_KEY = "merge_reconcile_wedged";

/**
 * app_meta key (card 21b53e6a) — same single-JSON-array pattern as {@link MERGE_RECONCILE_WEDGED_KEY},
 * kept as its OWN key rather than folded into that one: this tracks a DIFFERENT, non-repoKey condition
 * (a stale-generation worker's own merge_request could not be unambiguously attributed to a landed
 * commit by its recorded reviewed tip, after a re-task reused its worktree path) and a future reader
 * must not assume every entry here is a repoKey problem.
 *
 * @decision 05915fc7 — "escalates on FIRST detection, no grace period" (this doc's original claim) was
 * FALSE: attribution recomputes every boot; only the nudge was one-shot. See this card's own record.
 */
const STALE_GENERATION_UNRESOLVED_KEY = "stale_generation_merge_unresolved";

/**
 * app_meta key, ONE marker per (project, repoKey) — same colon-joined-prefix convention as
 * {@link mainlineWatermarkKey}/`MAINLINE_BOOT_ALERT_PREFIX` (git/mainline-watch.ts). Tracks boot-reconcile
 * Pass A's own finalize-withholding condition (its stored mainline watermark is unreadable, or names a
 * branch ref that no longer resolves — see `SessionService.reconcileOrchestrationOnBoot`).
 * `recordWatermarkFinalizeSkip`/`clearWatermarkFinalizeSkip` are this key's only writers; `nudgedAt` is
 * claimed via the same compare-and-set shape `SessionService.deliverPendingBootAlerts` uses for its own
 * sibling marker.
 *
 * @decision 1d9674c9 — never reuse `MAINLINE_BOOT_ALERT_PREFIX`'s marker/text for this cause; never
 * forget to purge this key alongside W wherever a mainline-watermark purge path runs (card c013e8a5's
 * rule for every per-(project,repoKey) mainline-watch key).
 */
const WATERMARK_FINALIZE_SKIP_PREFIX = "watermark-finalize-skip:";
const watermarkFinalizeSkipKey = (projectId: string, repoKey: string): string => `${WATERMARK_FINALIZE_SKIP_PREFIX}${projectId}:${repoKey}`;

/** `cause` names which of Pass A's two fail-closed checks is withholding finalize for this (project,
 *  repoKey); `branch` is present only for `"ref-unresolvable"` (the row parses fine but names a branch ref
 *  that no longer resolves) — `"unreadable"` has no branch to name. */
export interface WatermarkFinalizeSkipMarker {
  cause: "unreadable" | "ref-unresolvable";
  branch?: string;
  detectedAt: string;
  nudgedAt: string | null;
}
function parseWatermarkFinalizeSkipMarker(raw: string | undefined): WatermarkFinalizeSkipMarker | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<WatermarkFinalizeSkipMarker>;
    if (v.cause !== "unreadable" && v.cause !== "ref-unresolvable") return null;
    if (typeof v.detectedAt !== "string") return null;
    return {
      cause: v.cause,
      ...(typeof v.branch === "string" ? { branch: v.branch } : {}),
      detectedAt: v.detectedAt,
      nudgedAt: typeof v.nudgedAt === "string" ? v.nudgedAt : null,
    };
  } catch { return null; }
}

/**
 * Project-memory eviction candidate order (card cf8d773f) — shared VERBATIM between
 * {@link Db.evictProjectMemoryOverCap} (which deletes from the front of this order) and
 * {@link Db.projectMemoryEvictionRank} (which reports a note's position in it) via this one constant, so
 * the write-time "how close to eviction" signal can never silently diverge from what the sweep actually
 * deletes. A never-retrieved row (`last_retrieved_at IS NULL`) sorts first (most evictable), tie-broken by
 * `created_at ASC` (oldest-first within that tier) — see `evictProjectMemoryOverCap`'s own doc comment
 * (card ec0be17e) for why this exact ordering was chosen and reviewed.
 */
const PROJECT_MEMORY_EVICTION_ORDER = "last_retrieved_at IS NOT NULL, last_retrieved_at ASC, created_at ASC";

/**
 * Bounded-store cap for `project_memory_history` (card 5ccc2462 round 2) — the newest N rows per
 * (project_id, key), pruned oldest-first by {@link Db.pruneProjectMemoryHistoryOverCap} immediately
 * after every history-producing write, in the SAME transaction as the write itself. Each history row
 * stores BOTH a note's old AND new text, so an unbounded history would grow roughly twice as fast as the
 * note's own text — this is the one place that growth is actually capped. 50 is a deliberately generous
 * but finite choice: enough edits to be useful ("what did this say a few months ago"), never unbounded.
 */
const PROJECT_MEMORY_HISTORY_MAX_ROWS_PER_KEY = 50;

/**
 * One boot-reconcile Pass-A session whose repoKey can never resolve (card c33f94b2: three such records
 * retried at every boot for 26+ days with a bare "3 failed (retry next boot)" line, naming neither which
 * merges nor whose). Keyed on `sessionId` (stable across boots) rather than a worktree/branch path — a
 * wedged reconciliation may have no worktree left on disk at all.
 */
export interface MergeReconcileWedgeEntry {
  sessionId: string;
  branch: string | null;
  taskId: string | null;
  projectId: string;
  repoKey: string | null;
  /** ⚠️ When this daemon's TRACKING of the wedge began (this entry's first upsert), NOT necessarily
   *  when the record actually first became wedged — a record can have been silently stuck on a
   *  pre-existing bug for a long time before the tracking that reports `firstWedgedAt` was ever
   *  deployed (card 6f73da1a: two records here read "wedged since" the deploy date, understating a
   *  true origin 26+ days earlier). Correct-by-construction for anything that wedges AFTER tracking
   *  exists; misleading only for records already wedged before it did. Don't read this as "recently
   *  regressed" without checking whether the record predates this field's own introduction. */
  firstWedgedAt: string;
  lastAttemptAt: string;
  attempts: number;
  reason: string;
  /** Flips true once a `[loom:merge-orphaned]` escalation nudge has fired for this entry — idempotent
   *  gate so the nudge is sent exactly once, not re-fired on every subsequent boot past the threshold. */
  escalated: boolean;
}

/**
 * One stale-generation worker (card 21b53e6a) whose own `merge_request` could not be unambiguously
 * attributed to a landed commit by its recorded reviewed tip, after a re-task reused its worktree
 * path. Keyed on `sessionId`. `kind` reflects the MOST RECENT boot's own classification, not a history.
 *
 * @decision 05915fc7 — round 2: "no attempts/age threshold, escalate on first detection" (this
 * interface's old doc) now holds ONLY for `kind:"definitive"`. `kind:"transient"` has its own bounded
 * give-up (see `resolveStaleGenerationOwnLanding`'s own decision record for the full kind-flip semantics).
 */
/**
 * @decision 1fae1b98 — nested on the SAME `StaleGenerationUnresolvedEntry` row, never reusing its six
 * content-check fields directly — see this card's own decision record for why that would conflate two
 * unrelated causes' attempt counts into one misleading number.
 */
export interface StaleGenerationWatermarkSubEntry {
  reason: string;
  firstDetectedAt: string;
  lastAttemptAt: string;
  attempts: number;
  escalated: boolean;
}

export interface StaleGenerationUnresolvedEntry {
  sessionId: string;
  branch: string | null;
  taskId: string | null;
  projectId: string;
  // @decision 1fae1b98 — these six content-check fields are always set or unset TOGETHER: a row created
  // purely from a `watermark` sighting (no content-check attempt has ever run for this session) has none
  // of them — see `recordStaleGenerationUnresolved`'s own `hadPriorContentAttempt` check.
  reason?: string;
  /** @decision 05915fc7 — the CURRENT boot's own classification; see this interface's own doc above. */
  kind?: "definitive" | "transient";
  firstDetectedAt?: string;
  lastAttemptAt?: string;
  attempts?: number;
  escalated?: boolean;
  /** @decision 1fae1b98 — see {@link StaleGenerationWatermarkSubEntry}'s own doc. */
  watermark?: StaleGenerationWatermarkSubEntry;
}

/** Columns added to `sessions` after phase-1; applied to existing DBs by migrateSessions(). */
const SESSION_ADDED_COLUMNS: Record<string, string> = {
  // @decision 08c81809 — durable markReady latch (see the CREATE TABLE comment above); nullable, no
  // DEFAULT needed, so every legacy row backfills to NULL = "never durably observed ready".
  reached_ready_at: "TEXT",
  role: "TEXT",
  // opt-in browser-automation (pinned at spawn from the Profile; carried across respawns). NOT NULL +
  // constant DEFAULT is legal on ALTER TABLE ADD COLUMN, so legacy rows backfill to 0 (off).
  browser_testing: "INTEGER NOT NULL DEFAULT 0",
  // opt-in document-conversion (pinned at spawn from the Profile; carried across respawns); legacy rows ⇒ 0.
  document_conversion: "INTEGER NOT NULL DEFAULT 0",
  // opt-in confined vault-write grant (card be8be211), pinned at spawn from the Profile — mirrors
  // `connections` (read LIVE per-request by TaskMcpRouter, never threaded into pty.spawn); legacy rows ⇒ 0 (off).
  vault_write: "INTEGER NOT NULL DEFAULT 0",
  // restricted-tools (pinned at spawn from the Profile; appends dangerous native tools to --disallowedTools); legacy rows ⇒ 0 (off).
  restricted_tools: "INTEGER NOT NULL DEFAULT 0",
  // declared no-commit role (pinned at spawn from the Profile; lifecycle-only); legacy rows ⇒ 0 (off).
  no_commit: "INTEGER NOT NULL DEFAULT 0",
  // profile-resolved skill subset pinned at spawn (JSON array). Nullable; legacy rows backfill to NULL
  // = deliver all skills (today's behavior — the regression-guarded default).
  skills: "TEXT",
  // profile-resolved authenticated-egress connection-id allowlist (JSON array); legacy rows backfill to
  // '[]' = no access (mirrors browser_testing's off-by-default direction, NOT skills' "null = all").
  connections: "TEXT NOT NULL DEFAULT '[]'",
  // agent-tooling P4: registry-capability grants pinned at spawn (JSON array); legacy rows backfill to
  // '[]' = none (mirrors connections' off-by-default direction).
  capabilities: "TEXT NOT NULL DEFAULT '[]'",
  // Multi-harness epic (df1f94b0) Phase 1, card 353f6dc4: pinned vendor-CLI selection (mirrors
  // browser_testing's pinning shape, repo_key's nullable/no-DEFAULT shape). NULL on every legacy row =
  // "claude" — today's only harness, zero data migration.
  harness: "TEXT",
  // Card 2ef54430: pinned codex model-provider endpoint (JSON). Nullable; NULL on every legacy row.
  codex_provider: "TEXT",
  // Card dd0f334b: pinned read-only Thunderbird folder allowlist (JSON). Nullable; NULL on every legacy row.
  mail_access: "TEXT",
  parent_session_id: "TEXT",
  task_id: "TEXT",
  worktree_path: "TEXT",
  branch: "TEXT",
  // Card b866ab64: review-spawn fork-point sha — see Session.reviewBaseSha's doc. Nullable, no DEFAULT:
  // NULL on every legacy/non-review row, which must keep comparing against mainline HEAD as before.
  review_base_sha: "TEXT",
  // Card 0eaaa693: worker's recorded cut base (fork point) — see Session.cutBaseSha's doc. Nullable, no
  // DEFAULT: NULL on every legacy row, grandfathered (never enforced) at merge time.
  cut_base_sha: "TEXT",
  // @decision aaacafe4 — review-spawn usage-attribution target — see Session.reviewOfTaskId's doc.
  // Nullable, no DEFAULT: NULL on every legacy/non-review row. No index (read once, at spawn time).
  review_of_task_id: "TEXT",
  // Multi-repo epic (49136451) phase 2: which project.repos entry this worker's worktree was cut from,
  // stamped once at spawn/recycle (mirrors Task.repo_key's own nullable/no-DEFAULT shape — see Session's
  // repoKey doc). Nullable, no DEFAULT: NULL means "primary", so every legacy row backfills to the exact
  // behavior it already had.
  repo_key: "TEXT",
  gen: "INTEGER DEFAULT 0",
  recycled_from: "TEXT",
  // @decision 08c81809 — durable settle-in-flight marker (see the CREATE TABLE comment above); nullable,
  // no DEFAULT needed, so every legacy row backfills to NULL = "no recycle settle in flight".
  recycle_settle_pending_for: "TEXT",
  // @decision 54434e27 — durable halted-recycle reparent-pending marker (see the CREATE TABLE comment
  // above); nullable, no DEFAULT needed, so every legacy row backfills to NULL = "nothing pending".
  halted_recycle_pending_for: "TEXT",
  ctx_input_tokens: "INTEGER",
  ctx_turns: "INTEGER",
  ctx_updated_at: "TEXT",
  model: "TEXT",
  rate_limited_until: "TEXT",
  rate_limit_deadline: "TEXT",
  // Card dfef375f item 3 (the loop breaker) — see the CREATE TABLE comment above. Legacy rows backfill
  // to NULL/0 = "no re-caps counted yet".
  rate_limit_loop_last_cap_at: "TEXT",
  rate_limit_loop_recap_count: "INTEGER NOT NULL DEFAULT 0",
  // Card dfef375f round 2 item 2 — see the CREATE TABLE comment above. Nullable, no DEFAULT needed:
  // legacy rows backfill to NULL = "no resume recorded yet".
  rate_limit_loop_last_resumed_at: "TEXT",
  // Card dfef375f round 3 item 1 — see the CREATE TABLE comment above. Nullable, no DEFAULT needed:
  // legacy rows backfill to NULL = "never bailed".
  rate_limit_bailed_at: "TEXT",
  // Asleep-at-the-Wheel idle watchdog state (foundation). NOT NULL + constant DEFAULT is legal on
  // ALTER TABLE ADD COLUMN, so legacy rows backfill to 'watching' / 0.
  idle_nudge_policy: "TEXT NOT NULL DEFAULT 'watching'",
  idle_nudge_snooze_until: "TEXT",
  last_idle_nudge_at: "TEXT",
  idle_nudge_unanswered: "INTEGER NOT NULL DEFAULT 0",
  // Card 86c9bdbd — the manager's own last idle_report('waiting'|'done') call; see the CREATE TABLE
  // comment above. Nullable, no DEFAULT needed: NULL on every legacy row = "never recorded", which the
  // reset-on-activity anchor already treats as absent (falls back to last_idle_nudge_at alone).
  idle_disposition_at: "TEXT",
  // ContextWatcher recycle-nudge state (parity with the idle columns above). NOT NULL + constant DEFAULT
  // is legal on ALTER TABLE ADD COLUMN, so legacy rows backfill to 'watching' / 0.
  context_nudge_policy: "TEXT NOT NULL DEFAULT 'watching'",
  last_context_nudge_at: "TEXT",
  context_nudge_unanswered: "INTEGER NOT NULL DEFAULT 0",
  // Per-project session Archive (nullable; legacy rows backfill to NULL = not archived).
  archived_at: "TEXT",
  // Opt-in Companion "lead mode" (read LIVE by resolveCompanionGrant); legacy rows backfill to 0 (off).
  companion_lead_mode: "INTEGER NOT NULL DEFAULT 0",
  // Spawn-origin marker (card 53edd8d5): 1 iff booted by the cron Scheduler. Legacy rows backfill to 0.
  scheduled_spawn: "INTEGER NOT NULL DEFAULT 0",
  // Resume-half memory-recall dedup gate (card ea648f89, hardened by finding 0e08c0b7): sha256 hex of the
  // LAST framed project-memory / companion-memory block actually delivered to this session's resume/fork
  // turn-injection, so a repeat resume with an unchanged digest can skip re-enqueueing it — persisted here
  // (not an in-memory cache) so the dedup survives a daemon restart. Nullable; legacy rows backfill to
  // NULL = "nothing delivered yet", which correctly triggers a real (not redundant) inject on first use.
  last_project_memory_digest: "TEXT",
  last_companion_memory_digest: "TEXT",
  // Card 343441bd: completed-worker-turn counter — see the CREATE TABLE comment above. NOT NULL + constant
  // DEFAULT is legal on ALTER TABLE ADD COLUMN, so legacy rows backfill to 0.
  turn_seq: "INTEGER NOT NULL DEFAULT 0",
  // Card 788ed7f4: open "owner message left without a disposition" episode — see the CREATE TABLE comment
  // above. Nullable/no-DEFAULT text columns + a NOT NULL constant-DEFAULT counter, all legal on ALTER
  // TABLE ADD COLUMN; every legacy row backfills to "no open episode" (0/NULL/NULL).
  pending_owner_msg_excerpt: "TEXT",
  pending_owner_msg_at: "TEXT",
  pending_owner_msg_count: "INTEGER NOT NULL DEFAULT 0",
  // @decision 963462f5 — tri-state human-forced-plain discriminator, pinned at startNew/fork. Nullable,
  // no DEFAULT: every legacy row backfills to NULL = "unknown, fall back to the interim rule" (see
  // Session.forcedPlain's own doc + SessionService.effectiveForcePlain). No index references this column.
  forced_plain: "INTEGER",
  // @decision 4b43a21c — tri-state: 1 only for a human-started role-less session; NULL/0 are locked down.
  // Nullable, no DEFAULT (legacy rows backfill NULL). No index references this column.
  human_interactive: "INTEGER",
  // Card 66ff7321 — terminal context-exhaustion mark, see Session.contextExhaustedAt's own doc.
  // Nullable, no DEFAULT: every legacy row backfills to NULL = "not exhausted". No index references
  // this column.
  context_exhausted_at: "TEXT",
  // Engine-reported context window (tokens) from the hook payload's `context_window.context_window_size`,
  // validated by sanitizeHookContextWindow before it is written. Nullable, no DEFAULT: legacy rows and
  // sessions whose engine never reports it (codex, older claude) stay NULL = fall back to the model table.
  // No index references this column.
  ctx_window_tokens: "INTEGER",
};

/** Columns added to `projects` after phase-1; applied to existing DBs by migrateProjects(). */
const PROJECT_ADDED_COLUMNS: Record<string, string> = {
  // Reserved/system project flag (Platform Manager P1). NOT NULL + constant DEFAULT 0 is legal on
  // ALTER TABLE ADD COLUMN, so every legacy project row backfills to 0 (ordinary, picker-visible).
  reserved: "INTEGER NOT NULL DEFAULT 0",
  // Reference-only repos (JSON array of absolute host paths); legacy rows backfill to '[]' (no refs).
  reference_repos: "TEXT NOT NULL DEFAULT '[]'",
  // Deliberate no-build-gate declaration (card 58b0bb60); legacy rows backfill to 0 (still warns).
  no_gate_by_design: "INTEGER NOT NULL DEFAULT 0",
  // Deny-glob merge-review warning (card d5d3bdc9); legacy rows backfill to the mockups/-catching
  // default, same as a freshly created project (SQLite ALTER TABLE ADD COLUMN allows a constant
  // string-literal default just like reference_repos's '[]').
  deny_globs: "TEXT NOT NULL DEFAULT '[\"mockups/**\"]'",
  // Multi-repo epic (49136451) phase 1: WRITABLE repo registry; legacy rows backfill to '[]' (no
  // registered repos — behaves byte-identically to today, every task resolves to the primary repo).
  repos: "TEXT NOT NULL DEFAULT '[]'",
  // Card b98957e9: explicit vault-only fact. The ADD COLUMN default is 0 (ordinary); migrateProjects()
  // runs a ONE-TIME data backfill to 1 for rows where repo_path === vault_path (backfillVaultOnlyOnce)
  // right after this ALTER, so a legacy row ends up correctly flagged, not just defaulted to "no".
  vault_only: "INTEGER NOT NULL DEFAULT 0",
};

/** Columns added to `agents` after phase-1; applied to existing DBs by migrateAgents(). */
const AGENT_ADDED_COLUMNS: Record<string, string> = {
  profile_id: "TEXT",
  // Agent Runs R1: API-exposable flag (NOT NULL + constant DEFAULT 0 is legal on ALTER TABLE ADD
  // COLUMN, so legacy rows backfill to endpoint=0) + an optional JSON I/O schema blob (NULL on legacy).
  endpoint: "INTEGER NOT NULL DEFAULT 0",
  io_schema: "TEXT",
  // Card caca806c: see the CREATE TABLE comment above — same columns, added here for an existing DB.
  connections: "TEXT NOT NULL DEFAULT '[]'",
  capabilities: "TEXT NOT NULL DEFAULT '[]'",
};

/** Columns added to `profiles` after the initial rig schema; applied to existing DBs by migrateProfiles(). */
const PROFILE_ADDED_COLUMNS: Record<string, string> = {
  // opt-in browser-automation flag; NOT NULL + constant DEFAULT backfills legacy rows to 0 (off).
  browser_testing: "INTEGER NOT NULL DEFAULT 0",
  // opt-in document-conversion flag; NOT NULL + constant DEFAULT backfills legacy rows to 0 (off).
  document_conversion: "INTEGER NOT NULL DEFAULT 0",
  // opt-in confined vault-write flag (card be8be211); NOT NULL + constant DEFAULT backfills legacy rows to 0 (off).
  vault_write: "INTEGER NOT NULL DEFAULT 0",
  // restricted-tools flag; NOT NULL + constant DEFAULT backfills legacy rows to 0 (off).
  restricted_tools: "INTEGER NOT NULL DEFAULT 0",
  // declared no-commit role flag; NOT NULL + constant DEFAULT backfills legacy rows to 0 (off).
  no_commit: "INTEGER NOT NULL DEFAULT 0",
  // authenticated-egress connection-id allowlist (JSON array); legacy rows backfill to '[]' = no access.
  connections: "TEXT NOT NULL DEFAULT '[]'",
  // agent-tooling P4: registry-capability grants (JSON array); legacy rows backfill to '[]' = none.
  capabilities: "TEXT NOT NULL DEFAULT '[]'",
  // bundled-profile customization `base` snapshot (JSON of the shipped def, sans id). Nullable; legacy
  // rows backfill to NULL and seedProfileBaseSnapshots fills bundled-by-name rows at boot (safe direction).
  base_snapshot: "TEXT",
  // Multi-harness epic (df1f94b0) Phase 1, card 353f6dc4: vendor-CLI selection. Nullable; legacy rows
  // backfill to NULL = "claude" (zero data migration, byte-identical spawn).
  harness: "TEXT",
  // Card 2ef54430: opt-in codex model-provider endpoint (JSON). Nullable; legacy rows = NULL = none.
  codex_provider: "TEXT",
  // Card dd0f334b: human-chosen read-only Thunderbird folder allowlist (JSON). Nullable; legacy rows = NULL.
  mail_access: "TEXT",
};

/** Columns added to `schedules` after phase-2; applied to existing DBs by migrateSchedules(). */
const SCHEDULE_ADDED_COLUMNS: Record<string, string> = {
  // Platform Manager P5: what a fired schedule spawns. NOT NULL + constant DEFAULT 'manager' is legal
  // on ALTER TABLE ADD COLUMN, so every legacy schedule row backfills to 'manager' (today's behavior).
  kind: "TEXT NOT NULL DEFAULT 'manager'",
  // Optional per-schedule custom prompt, appended to the agent's own startupPrompt on fire. Nullable;
  // legacy rows backfill to NULL, so an unset schedule composes byte-identical to today.
  prompt: "TEXT",
  // Human-facing name (Schedules UI redesign). NULLABLE (not NOT NULL) on purpose: a legacy row can't be
  // given a meaningful constant default in SQL, so it backfills to NULL and reads a derived default
  // (describeCron(cron)) at toSchedule — new creations require a non-empty name at the create surface.
  name: "TEXT",
  // Deferral observability (card 53edd8d5). Nullable; legacy rows backfill to NULL = not deferred.
  last_deferred_at: "TEXT",
  last_deferred_reason: "TEXT",
  // @decision acd3c688 — "human" | "agent" provenance, stamped at all 3 insertSchedule call sites.
  // Nullable; legacy rows backfill to NULL, read as "agent" (fail-closed) by scheduleCreatedByIsHuman.
  created_by: "TEXT",
};

/**
 * Normalize a schedule prompt at the single shared DB write path (insertSchedule/updateSchedule), so
 * EVERY surface (MCP schedule_create/update — Zod's `z.string().optional()` can't carry `null`, so a
 * clear arrives as `""` — as well as REST/web, which clear via explicit `null`) stores + reads back
 * IDENTICALLY: `undefined` stays `undefined` (the omit signal — updateSchedule's caller filters
 * undefined columns out of the patch, so this must NOT collapse it to null or an omitted prompt would
 * wrongly get cleared), `null` or a blank/whitespace-only string both normalize to `null` (mirrors
 * appendScheduledPrompt's own `.trim()` — a whitespace-only prompt already composes as "unset"), and any
 * other non-empty string is stored VERBATIM (not trimmed — only full-blank collapses).
 */
function normalizeSchedulePrompt(prompt: string | null | undefined): string | null | undefined {
  if (prompt === undefined) return undefined;
  if (prompt === null) return null;
  return prompt.trim().length === 0 ? null : prompt;
}

/**
 * Resolve a schedule NAME for a WRITE. On insert, a missing/blank name derives a friendly default from
 * the cron (describeCron) so the column is never left NULL for a newly-created row (the create surfaces
 * REQUIRE a non-empty name, but this is the belt-and-suspenders derive). On update, `undefined` (omit)
 * stays `undefined` so an omitted name leaves the row untouched, and a blank string is treated as an
 * omit (never blanks an existing name — the REST/builder layer already rejects a blank rename).
 */
function normalizeScheduleName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const t = name.trim();
  return t.length === 0 ? undefined : t;
}
function scheduleNameForInsert(name: string | undefined, cron: string): string {
  return normalizeScheduleName(name) ?? describeCron(cron);
}

/** Columns added to `runs` after R2; applied to existing DBs by migrateRuns() (Agent Runs R3). */
const RUN_ADDED_COLUMNS: Record<string, string> = {
  // Both nullable (R2 internal runs carry neither). The unique partial index on (key_id,
  // idempotency_key) is created in migrateRuns() — NOT in SCHEMA — because a legacy R2 DB lacks the
  // column until the ALTER below runs (exec(SCHEMA) precedes the migrations).
  webhook_url: "TEXT",
  idempotency_key: "TEXT",
};

/** Columns added to `tasks` after phase-1; applied to existing DBs by migrateTasks(). */
const TASK_ADDED_COLUMNS: Record<string, string> = {
  // p0 (critical) → p3 (low). NOT NULL + constant DEFAULT 'p2' is legal on ALTER TABLE ADD COLUMN, so
  // every legacy row backfills to 'p2' (Normal) in place — existing cards keep all other fields intact.
  priority: "TEXT NOT NULL DEFAULT 'p2'",
  // Owner-gated HOLD flag. NOT NULL + constant DEFAULT 0 backfills every legacy row to "not held" in place;
  // intentionally-held legacy cards are seeded true post-migration by backfillHeldFromTitlesOnce().
  held: "INTEGER NOT NULL DEFAULT 0",
  // Manager-settable DEFERRED flag. NOT NULL + constant DEFAULT 0 backfills every legacy row to
  // "not deferred" in place — byte-identical to a fresh CREATE TABLE default.
  deferred: "INTEGER NOT NULL DEFAULT 0",
  // held-clear provenance (card 9b0373c0). Nullable, no DEFAULT — see the CREATE TABLE doc above.
  // migrateTasks() backfills existing held=1 rows to 'human' right after adding this column (below).
  held_by: "TEXT",
  // Multi-repo epic (49136451) phase 1: which project.repos entry this card targets. Nullable, no
  // DEFAULT (mirrors held_by) — NULL means "primary repo", so every legacy row backfills to the exact
  // behavior it already had (resolveRepo treats a null/absent repoKey as the primary repo).
  repo_key: "TEXT",
  // Ship-state persisted at merge-confirm time (card 1eebc46a) — see Task.mergedSha's own doc. Nullable,
  // no DEFAULT (mirrors held_by/repo_key): every legacy row (merged before this shipped, or never merged)
  // backfills to NULL, which reads identically to "not shown yet" until either a future merge stamps it
  // or the drawer's lazy backfill (GET /api/tasks/:id) fills it in on first open.
  merged_sha: "TEXT",
  merged_repo_key: "TEXT",
  merged_date: "TEXT",
  // Which verification mode produced merged_sha (card 52e978ad) — see Task.mergedVerification's own doc.
  // Nullable, no DEFAULT (mirrors merged_sha/merged_repo_key/merged_date): every legacy row backfills to
  // NULL ("unknown mode"), read identically to a merge that landed before this column existed.
  merged_verification: "TEXT",
  // Provenance of the ship-state stamp (card 494332aa) — see Task.mergedStampSource's own doc. Nullable, no
  // DEFAULT: NULL = written by a real landing, or a legacy row whose origin is unknown.
  merged_stamp_source: "TEXT",
  // Card 793ac76d — "deferred until THIS task merges" companion to `deferred`. Nullable, no DEFAULT
  // (mirrors held_by/repo_key): every legacy row backfills to NULL, meaning "no named blocker" — the
  // byte-identical-to-today case (see Task.deferredUntilTaskId's own doc for the read-time auto-clear
  // this drives). No base-schema index or constraint references this column.
  // Card 022659ac (multiple blockers): a single blocker is STILL stored as the bare id string it always
  // was (see serializeDeferredUntilTaskId/parseDeferredUntilTaskId below) — a pre-existing single-blocker
  // row (every real row on this board today) needs no migration and no format change. 2+ blockers are
  // stored as a JSON array in this SAME TEXT column; the read side tells the two apart by whether the
  // stored text starts with "[" (a real task id never does).
  deferred_until_task_id: "TEXT",
  // Card 93669813 — derived-but-persisted "this deferral's blocker can no longer be shown to
  // resolve" signal; see Task.deferredStuck's own doc. NOT NULL + constant DEFAULT 0 backfills every
  // legacy row to "not stuck" in place (mirrors `deferred`'s own column) — added-columns only, no
  // base-schema index (mirrors `deferred_until_task_id`'s pattern, not `deferred`'s dual base+
  // migration one — this column never existed in CREATE TABLE, so there is nothing to index there).
  deferred_stuck: "INTEGER NOT NULL DEFAULT 0",
  // Card c90e9525 — MANUAL-deferral self-explaining pair (see Task.deferredAt/Task.deferredReason's own
  // docs). Both nullable, no DEFAULT (mirrors held_by/repo_key/deferred_until_task_id): every legacy row
  // backfills to NULL on both — there is no true start time or reason to recover for a pre-existing
  // deferral, and the migration must never invent one (card DoD-4). NULL reads as "not recorded", not as
  // a stated reason. Stamped/required server-side only at the ONE agent-facing choke point
  // (updateProjectTask, mcp/tasks.ts) — never a raw pass-through DB write.
  deferred_at: "TEXT",
  deferred_reason: "TEXT",
  // Card 0d4bc3f0 — structured hand-off list (JSON array of DeferredItem); see Task.deferredItems's own
  // doc. Nullable, no DEFAULT (mirrors held_by/repo_key/deferred_until_task_id): every legacy row
  // backfills to NULL, read as "[]" by toTask() below — byte-identical to a card that has never deferred
  // anything, which is exactly what a pre-existing row's true history is (this mechanism didn't exist
  // yet, so there is nothing real to backfill FROM — never invented, mirrors deferred_at/deferred_reason's
  // own "never fabricate provenance" rule).
  deferred_items: "TEXT",
  // Card 74716cfb — structured trigger annotation (JSON {kind,key}); see Task.deferredUntilEvent's own
  // doc. Nullable, no DEFAULT (mirrors held_by/repo_key/deferred_until_task_id): every legacy row
  // backfills to NULL, read as "no trigger annotated" by toTask() below — byte-identical to a card that
  // predates this field. NEVER auto-cleared by anything — see the field's own doc for why.
  deferred_until_event: "TEXT",
  // Card d0978321 — optimistic-concurrency CAS token for title/body writes, exact mirror of
  // PROJECT_MEMORY_ADDED_COLUMNS's own `version` entry below. NOT NULL + constant DEFAULT 1 backfills
  // every legacy row to version 1 in place, the same starting point a brand-new row gets — see
  // Task.version's own doc for why it advances ONLY on a title/body change, not on every write.
  version: "INTEGER NOT NULL DEFAULT 1",
  // Card 0ad1ca68 — a STANDING hold-link annotation: which owner Request (any state, including already
  // answered/consumed) this card's hold traces back to. Nullable, no DEFAULT (mirrors held_by/repo_key):
  // every legacy row backfills to NULL ("no linked request"). Deliberately INDEPENDENT of `held_by`/
  // `deferred_reason` — a Request already answered/consumed no longer shows up as a live pending question
  // anywhere, so without this a manager reading a held/deferred card long after the owner answered has no
  // mechanical way back to WHICH decision explains the hold; only body prose (real specimen: session
  // `bb707b3f`, the owner asking "which request is related to multi-harness epic? Cant find it"). Set/
  // cleared via `updateProjectTask` (mcp/tasks.ts), which validates it resolves to a real request on THIS
  // project at set time; resolved LIVE (never cached) at read time via `resolveHeldRequestState`, so the
  // hold's explanation survives the request moving through pending → answered → consumed, or even being
  // deleted (a dangling reference degrades to a fail-visible "not-found" state, never silently drops).
  held_request_id: "TEXT",
  // Card 3df86c87 — parent link (epic → task → subtask, depth-capped, same project). Nullable, no DEFAULT:
  // every legacy row backfills to NULL ("top-level card"). Its index is created in migrateTasks() AFTER
  // this ALTER, never in the base SCHEMA (no base-schema index may reference a migrate-added column).
  parent_id: "TEXT",
};

/** Columns added to `project_memory` after its card-2fd9abf9 launch; applied to existing DBs by
 *  migrateProjectMemory() (fresh installs already have them via CREATE TABLE). */
const PROJECT_MEMORY_ADDED_COLUMNS: Record<string, string> = {
  // Optimistic-concurrency CAS token (card a5f98bb4). NOT NULL + constant DEFAULT 1 backfills every
  // legacy row to version 1 in place — the same starting point a brand-new row gets, so a pre-existing
  // note's first post-migration write is a normal version-1→2 update, nothing special-cased.
  version: "INTEGER NOT NULL DEFAULT 1",
  // Request-link annotation (card e6d270b3). Nullable, no DEFAULT (mirrors held_by/repo_key in
  // TASK_ADDED_COLUMNS) — every pre-existing note backfills to NULL ("links nothing"), identical to the
  // behavior a brand-new note gets when its writer simply omits `requestIds`.
  request_ids: "TEXT",
  // Trigger predicate (card aeec1880). NOT NULL + constant DEFAULT '' backfills every legacy note to ''
  // ("no predicate") in place — the same starting point a brand-new, predicate-less note gets, so an
  // existing `pinned:true` note is byte-identical in behavior after this migration runs.
  trigger_glob: "TEXT NOT NULL DEFAULT ''",
  // Expiry (card 57a91801). NOT NULL + constant DEFAULT '' backfills every legacy note to '' ("never
  // expires") in place — the same starting point a brand-new note gets, so every existing note is
  // byte-identical in behavior after this migration runs.
  expires_at: "TEXT NOT NULL DEFAULT ''",
  // Writer provenance (card 06fe6061). Nullable, no DEFAULT: every legacy row backfills to NULL = "writer unknown".
  last_writer_session_id: "TEXT",
  last_writer_role: "TEXT",
  last_writer_agent: "TEXT",
};

/** Same writer-provenance columns on `project_memory_history` (card 06fe6061); applied by migrateProjectMemory(). */
const PROJECT_MEMORY_HISTORY_ADDED_COLUMNS: Record<string, string> = {
  writer_session_id: "TEXT",
  writer_role: "TEXT",
  writer_agent: "TEXT",
};

/** Columns added to `companion_config` after its initial ship; applied to existing DBs by
 *  migrateCompanionConfig() (fresh installs already have them via CREATE TABLE). */
const COMPANION_CONFIG_ADDED_COLUMNS: Record<string, string> = {
  // Provision provenance. NOT NULL + constant DEFAULT 0 is legal on ALTER TABLE ADD COLUMN, so every
  // legacy config row backfills to provisioned=0 (env/human-bound — a delete never retires its session).
  provisioned: "INTEGER NOT NULL DEFAULT 0",
  // The companion's given name. NOT NULL + constant DEFAULT '' backfills every legacy row to unnamed,
  // matching a fresh CREATE TABLE — an existing companion's prompt stays byte-identical until re-named.
  name: "TEXT NOT NULL DEFAULT ''",
  // Zero-reply detector (card 48e8d289). Nullable, no DEFAULT — every legacy row backfills to NULL,
  // which reply-watch.ts's lazy-baseline path reads as "not yet observed" and seeds from the session's
  // CURRENT turn_seq on its first post-migration check, never as an instant zero-turn streak.
  last_chat_reply_turn_seq: "INTEGER",
  // Nullable, no DEFAULT — every legacy row backfills to NULL (no alert active), matching a fresh row.
  zero_reply_alert_turn_seq: "INTEGER",
  // Card a8480338: DEFAULT 1 here (NOT 0, unlike this table's CREATE TABLE default for a brand-new row) —
  // a pre-existing config row already went through its one genuine bootstrap before this column existed,
  // so backfilling it to "already seeded" is what stops factory.ts from re-seeding a binding the owner may
  // have since deliberately revoked (same shape as pending_gate_ops' surfaced_pending backfilling to 1).
  bindings_seeded: "INTEGER NOT NULL DEFAULT 1",
  // Card 1837a542: default OFF for every legacy row (an existing Companion is never auto-recycled).
  auto_recycle_on_exhaustion: "INTEGER NOT NULL DEFAULT 0",
};

/** Columns added to `wakes` after its initial ship (route-aware wake engine); applied to existing DBs
 *  by migrateWakes() (fresh installs already have them via CREATE TABLE). */
const WAKE_ADDED_COLUMNS: Record<string, string> = {
  // Nullable JSON `{channel,chatId}` captured at schedule time; NULL backfills every legacy wake row,
  // so an existing pending wake keeps firing via plain enqueueStdin exactly as before.
  route: "TEXT",
};

/** Columns added to `pending_gate_ops` after its initial ship (card edc1ec12's "surfaced pending" marker
 *  generalized into a queryable tombstone, card e3e40167); applied to existing DBs by
 *  migratePendingGateOps() (fresh installs already have them via CREATE TABLE). `project_id` has no honest
 *  default for a legacy row (its owning session may itself be long gone) — nullable, mirrors `wakes.route`.
 *  `state`/`surfaced_pending` DO have honest backfills — see the schema doc's own note on why
 *  `surfaced_pending` backfills to 1, not 0, for a pre-existing row. */
const PENDING_GATE_OPS_ADDED_COLUMNS: Record<string, string> = {
  project_id: "TEXT",
  state: "TEXT NOT NULL DEFAULT 'pending'",
  surfaced_pending: "INTEGER NOT NULL DEFAULT 1",
  // Card 4c5bf820 (settled-gate-verdict readability) — both nullable, both NULL on every legacy row (no
  // honest verdict exists for a row that settled before this card) exactly like `project_id`'s own
  // no-honest-default nullable backfill just above. See the CREATE TABLE doc for why the shape is
  // discriminator-column + one JSON blob rather than one column per field.
  verdict: "TEXT",
  verdict_payload_json: "TEXT",
};

/** Columns added to `companion_messages` after its initial ship (unified cross-channel chat, card
 *  7d63e200); applied to existing DBs by migrateCompanionMessages() (fresh installs already have them via
 *  CREATE TABLE). NOT NULL + constant DEFAULT 0 backfills every legacy (in-app-only) row to via_voice=0 —
 *  correct, since only a voice-note-originated inbound turn is ever recorded with via_voice=1. */
const COMPANION_MESSAGES_ADDED_COLUMNS: Record<string, string> = {
  via_voice: "INTEGER NOT NULL DEFAULT 0",
  // Conversation history (card 85f62475): DEFAULT 1 backfills every legacy row into conversation 1 — correct,
  // since migrateCompanionConversations() below gives every such session exactly one open conversation-1 row.
  conversation_seq: "INTEGER NOT NULL DEFAULT 1",
  // Proactive event-line producer: DEFAULT 0 backfills every legacy row to non-proactive — correct, since no
  // row recorded before this column existed could have been tagged as a heartbeat/reminder/attention-push reply.
  proactive: "INTEGER NOT NULL DEFAULT 0",
};

/** Columns added to `companion_bindings` after its initial ship (outbound-suppression flag, card
 *  7578dea2 — see CompanionBinding.flaggedNonPrivate's doc in shared/types.ts for the full rationale);
 *  applied to existing DBs by migrateCompanionBindingFlags() (fresh installs already have it via CREATE
 *  TABLE). NOT NULL + constant DEFAULT 0 backfills every legacy row to unflagged — correct, since no
 *  binding predating this column could have been observed and recorded as non-private by code that didn't
 *  exist yet. */
const COMPANION_BINDINGS_ADDED_COLUMNS: Record<string, string> = {
  flagged_non_private: "INTEGER NOT NULL DEFAULT 0",
};

/** Columns added to `questions` by the Requests-object generalization (card 695ebab0); applied to
 *  existing DBs by migrateQuestions() (fresh installs already have them via CREATE TABLE). NOT NULL +
 *  constant DEFAULT 'decision' backfills every legacy row to today's exact type, in place; every other
 *  added column is nullable and stays NULL on a legacy row (a 'decision' never had a permission/credential
 *  payload or a task link) — no other existing column is touched. */
const QUESTION_ADDED_COLUMNS: Record<string, string> = {
  type: "TEXT NOT NULL DEFAULT 'decision'",
  task_id: "TEXT",
  permission_action: "TEXT",
  permission_scope: "TEXT",
  permission_expires_at: "TEXT",
  // The human's ANSWER-TIME grant (fix(mcp): persist/surface permission scope+expiry) — nullable like
  // every other added column here; a legacy row (answered before this card) simply reads null for both,
  // which the read side (questionAnswerByType) must treat as "no structured grant recorded" — never a
  // false lapsed:true (see its own doc).
  decided_scope: "TEXT",
  decided_expires_at: "TEXT",
  answered_via: "TEXT",
  credential_env_var: "TEXT",
  secret_blob: "TEXT",
  // Credential auto-provisioning v1 (card 193de09e). provision_target is the ask-time JSON
  // {connection:{name,host},binding?:{profileId}} — INTENT only, never itself a grant. provision_*_id/
  // *_state are written ONLY by the human-only answer boundary (answerCredentialQuestion), never by any
  // agent path. provision_binding_state is nullable here (like every other added column) and read back as
  // "none" by toQuestion for a legacy/non-provisioning row — matching Question.provisionBindingState's
  // non-null TS type without forcing a NOT NULL DEFAULT migration quirk on this ALTER.
  provision_target: "TEXT",
  provision_connection_id: "TEXT",
  provision_binding_state: "TEXT",
  // Grant-fulfilment observation (card 3880f783) — the asker's ask-time JSON {profileId,key,expectedValue?}
  // declaring a live-checkable profile field, 'permission' type only. Nullable like every other added
  // column: a legacy row (asked before this card) simply reads null, which the read side (computeFulfillment,
  // mcp/questionTool.ts) surfaces as fulfillment:{state:"unknown"} — the exact status-quo behavior a row
  // with no declared target has always had, never a false "not_yet_done".
  fulfillment_target: "TEXT",
  // Decisions-relay dedup (card 0c1365d0): the signature (state+chosenOption+answeredAt+consumedAt) as of
  // the last time this question was read via the Companion's decisions_list, so a repeat read of an
  // unchanged pending decision can be told apart from a genuinely new/state-changed one. Both nullable —
  // a legacy row (or one never yet read via decisions_list) has never been surfaced, so NULL correctly
  // reads back as "not yet surfaced" (see getQuestionSurfacedSignatures) rather than a false match.
  last_surfaced_state: "TEXT",
  last_surfaced_at: "TEXT",
  // question_cancel/dismiss (card feat(orchestration): question_cancel + dismiss) — all nullable, a
  // legacy row (never cancelled) simply reads null for every one of these, same as any other terminal-
  // state row that was answered/consumed instead.
  cancelled_reason: "TEXT",
  cancelled_by: "TEXT",
  cancelled_at: "TEXT",
  // Stale-Request escalation (card 99d41588) — set once by idle-watcher.ts's tickStaleRequests the instant
  // a still-pending Request first crosses orchestration.staleRequestMinutes; nullable, and stays NULL for
  // a legacy row and for any row answered/consumed/cancelled before ever going stale. Deliberately added
  // ONLY here (not to the base CREATE TABLE `questions` block above) so a fresh install and an upgraded
  // legacy DB both gain it through this ONE ALTER-TABLE path — see migrateQuestions()'s own doc for why an
  // index referencing a migration-added column must never live in the base unconditional SCHEMA string.
  escalated_at: "TEXT",
  // Durable human snooze (card 889ae619, iii-a) — an ISO instant through which `attention.ts` suppresses
  // this still-pending Request's STALE presentation. Nullable, written ONLY by the human-only loopback
  // POST /api/questions/:id/acknowledge; never touches `state`, so a legacy/never-snoozed row simply
  // reads null forever (== "not currently snoozed"), same posture as escalated_at's own null default.
  // Deliberately added ONLY here (not to the base CREATE TABLE `questions` block above) — same reasoning
  // as escalated_at just above (no index references this column today, but the precedent still holds:
  // an upgraded legacy DB and a fresh install must both gain it through this ONE ALTER-TABLE path).
  acknowledged_until: "TEXT",
  // Immutable filer provenance (card cb7d6998) — LIKE most entries in this map (18 of the 20 here,
  // `escalated_at` and `acknowledged_until` just above being the two deliberately ALTER-only exceptions —
  // see their own docs for why), this one is ALSO already in the base CREATE TABLE `questions` block
  // above (a fresh install gets it with no ALTER needed); it's listed here too so an EXISTING
  // pre-cb7d6998 DB picks it up via this same ALTER-TABLE path. Nullable,
  // and — unlike `type`'s backfill-to-'decision' above — there is NO backfill value for a legacy row: the
  // original filer's session_id on that row was already overwritten by `reparentQuestions` on any recycle
  // that ran before this migration, so the true filer is gone, not merely un-migrated. NULL here means
  // "unknown," permanently, for every row that predates this column. Boot-tested against a copy of a real
  // pre-migration `~/.loom/loom.db`, mirroring migrateQuestions()'s own `type` precedent — see
  // test/question-filed-by-session-id-migration.mjs.
  filed_by_session_id: "TEXT",
  // Phase 2 of card 59fa6403 (read/unread) — an ISO instant the FIRST time a human opened/marked this row
  // read, stamped ONLY by the human-only loopback POST /api/questions/mark-read. Nullable, like
  // escalated_at/acknowledged_until above (the same two deliberately ALTER-only precedents): a legacy row
  // simply reads null ("never marked read"), there is nothing to backfill, and no index references this
  // column in the base SCHEMA — same reasoning as those two fields' own docs. Orthogonal to state/
  // acknowledged_until; never touched by any agent path.
  read_at: "TEXT",
  // Card 432765ab — question_ask attachments. Nullable, no backfill: a legacy row simply reads null
  // (toQuestion maps that to attachments: []), and no index references this column (deliberately — see
  // CLAUDE.md's "no base-schema index may reference a migrate-added column" rule).
  attachments_json: "TEXT",
  // Card f549a0ae — an ISO instant a human explicitly dismissed a `type:"notice"` row, stamped ONLY by the
  // human-only loopback POST /api/questions/dismiss-notices. Nullable, ALTER-only, no index in the base
  // SCHEMA. migrateQuestions() backfills it from read_at ONCE, in the same transaction as the ADD COLUMN.
  dismissed_at: "TEXT",
};

/** Columns added to `connections` by the OAuth2 phase (agent-tooling epic P5a) PLUS the project-scoping
 *  phase (card f2abce7e); applied to existing DBs by migrateConnections() (fresh installs already have
 *  them via CREATE TABLE). All nullable/defaulted — a pre-P5a row (necessarily api-key/bearer) never had
 *  any oauth2-shaped state, and a pre-f2abce7e row never had a scope, so both backfill to NULL/0 in place,
 *  byte-identical to today (every legacy connection reads as global). */
const CONNECTION_ADDED_COLUMNS: Record<string, string> = {
  provider: "TEXT",
  client_id: "TEXT",
  auth_url: "TEXT",
  token_url: "TEXT",
  scopes: "TEXT",
  token_expires_at: "TEXT",
  oauth_needs_reauth: "INTEGER NOT NULL DEFAULT 0",
  project_id: "TEXT",
  // SSH connection type (design record a3d5c7f4) — see the CREATE TABLE connections block's own doc for
  // why these are non-secret/NULL-or-default on every pre-ssh row.
  ssh_port: "INTEGER",
  ssh_user: "TEXT",
  ssh_host_key_fingerprint: "TEXT",
  ssh_read_only: "INTEGER NOT NULL DEFAULT 1",
  // Opt-in quoted/piped ssh_exec commands (card b2229239): every legacy row backfills to 0 = refused.
  ssh_shell_syntax: "INTEGER NOT NULL DEFAULT 0",
  ssh_command_allowlist: "TEXT NOT NULL DEFAULT '[]'",
  ssh_risky_patterns: "TEXT NOT NULL DEFAULT '[]'",
  // Opt-in plain http for a private/LAN host (card 1d882a8c): every legacy row backfills to 0 = https only.
  allow_plain_http: "INTEGER NOT NULL DEFAULT 0",
  // Owner-chosen api-key header name (card 0683ac4d): NULL on every legacy row = the default X-API-Key.
  api_key_header: "TEXT",
  // `mail` connection config JSON (card 20eee6b2): NULL on every legacy row.
  mail_config: "TEXT",
};

/** Column added to `delivered_credentials` by card f44cc187; applied to existing DBs by
 *  migrateDeliveredCredentialsAddedColumns() (fresh installs already have it via CREATE TABLE). Nullable,
 *  no index/constraint — see that column's own doc comment on the CREATE TABLE above. */
const DELIVERED_CREDENTIALS_ADDED_COLUMNS: Record<string, string> = {
  undeliverable_notified_at: "TEXT",
};

/**
 * Card 432765ab — the INTERNAL per-attachment shape stored in `questions.attachments_json`. NEVER the
 * same shape as the public `@loom/shared` `QuestionAttachment` (which every read surface serializes) —
 * this one carries the two fields that must NEVER reach a client: `originalPath` (the asker's absolute
 * source path) and `storedFilename` (the copy's name inside `questionAttachmentDir(questionId)`, joined
 * with that dir by the serving route, card 8f050b79, via `resolveStoredAttachmentFile`). `toQuestion`
 * is the read-surface projection (drops both fields); `getQuestionAttachmentRecord`/
 * `markQuestionAttachmentOpened` (below) are the only other readers/writers of this column.
 */
export interface StoredQuestionAttachment {
  id: string;
  label: string;
  kind: QuestionAttachmentKind;
  sizeBytes: number;
  imageDimensions: { width: number; height: number } | null;
  storedFilename: string;
  originalPath: string;
  openedAt: string | null;
}

type Row = Record<string, unknown>;

/**
 * Agent Runs R1 — the db-INTERNAL api-key record: the public {@link ApiKey} metadata PLUS the
 * salt+hash that never leave the daemon. The REST layer maps this to the public `ApiKey` (dropping
 * salt/hash) so the secret material is never serialized to a client. Returned only by internal
 * accessors (getApiKeyRecord / authenticate); the public list/get accessors return `ApiKey`.
 */
export interface ApiKeyRecord extends ApiKey {
  salt: string;
  hash: string;
}

/** Result of authenticating a presented API-key token (Agent Runs R1; nothing CALLS auth yet — R3 does). */
export type ApiKeyAuth =
  | { ok: true; key: ApiKey }
  | { ok: false; reason: "malformed" | "unknown" | "bad-secret" | "paused" | "revoked" };

/**
 * Access-story Phase B (card 56ffe50a) — the db-INTERNAL gateway-token record: the public
 * {@link GatewayToken} metadata PLUS the salt+hash that never leave the daemon. Mirrors
 * `ApiKeyRecord`'s split (public accessors strip salt/hash; the internal record is for
 * authenticate only).
 */
export interface GatewayTokenRecord extends GatewayToken {
  salt: string;
  hash: string;
}

/** Result of authenticating a presented gateway token (access-story Phase B). Mirrors `ApiKeyAuth`. */
export type GatewayTokenAuth =
  | { ok: true; token: GatewayToken }
  | { ok: false; reason: "malformed" | "unknown" | "bad-secret" | "paused" | "revoked" };

/** Asleep-at-the-Wheel idle-watchdog nudge policy (foundation). */
export type IdleNudgePolicy = "watching" | "snoozed" | "suppressed";
/** Per-manager idle-watchdog state read back from the sessions row (db-layer, parity w/ rate-limit). */
export interface IdleNudgeState {
  policy: IdleNudgePolicy;
  snoozeUntil: string | null;
  lastIdleNudgeAt: string | null;
  unanswered: number;
  /** The manager's own last idle_report('waiting'|'done') call — see idle_disposition_at's own doc. */
  idleDispositionAt: string | null;
}

/** ContextWatcher recycle-nudge policy (twin of IdleNudgePolicy; no snooze state — see below). */
export type ContextNudgePolicy = "watching" | "escalated";
/** Per-manager context-recycle-nudge state read back from the sessions row (parity w/ IdleNudgeState). */
export interface ContextNudgeState {
  policy: ContextNudgePolicy;
  lastContextNudgeAt: string | null;
  unanswered: number;
}

/** Card 788ed7f4: an open "owner message left without a disposition" episode, read back from the sessions
 *  row. `excerpt` is the FIRST unhandled owner-authored message of the episode (never a later one — see
 *  Db.recordPendingOwnerMessage); `count` is how many owner messages have landed since. */
export interface PendingOwnerMessage {
  excerpt: string;
  at: string;
  count: number;
}

/** Card 788ed7f4: the excerpt bound applied at the composer-route write site (gateway/server.ts), before
 *  `Db.recordPendingOwnerMessage` ever sees the text — so the stored/returned excerpt is bounded by
 *  construction, not by a later reader remembering to truncate. */
export const PENDING_OWNER_MSG_EXCERPT_MAX_CHARS = 300;

/** A gate/merge PendingOpRegistry op's terminal classification — see the `pending_gate_ops` schema doc
 *  for what each value means and which call site writes it. Never re-mutated once terminal. */
export type PendingGateOpState = "pending" | "settled" | "evicted-dead-owner" | "orphaned-by-restart";

/** The `verdict` column's own value. `"cancelled"` is never a rejection (@decision 361520a0); `"skipped"`
 *  is a merge that landed via a proven-inert diff, never collapsed into `"pass"` (@decision a228dfb5); see
 *  @decision 4c5bf820 for the full derivation + honest-null-payload discipline. */
export type PendingGateOpVerdictKind = "pass" | "fail" | "error" | "cancelled" | "skipped";

/**
 * The `verdict_payload_json` column's parsed shape — one JSON blob, not one column
 * per field, since every field's meaning depends on BOTH `verdict` and which KIND ("gate" vs "merge") of
 * row this is.
 *
 * @decision 4c5bf820
 *
 * `outputTail`/`steps` are the two fields both kinds populate on both "pass"/"fail"
 * (@decision a1a8c5c4); a fail-path tail is content-selected, not positional.
 *
 * @decision 6ffee3e2
 *
 * `gateCap`/`concurrentGates`/`concurrentGatesMax` are a third such trio.
 *
 * @decision e2b6f900
 *
 * A row written before 4c5bf820/9f6598dd has NO payload at all — `null`, never a fabricated shape.
 */
export interface PendingGateOpVerdict {
  /** Card 0e742b2a: set ONLY for a result that ran on a compute host (`host:<id>`) — never a local pass/fail, never a merge-gate stand-in. */
  where?: string;
  /** Card 0e742b2a: the host run's distinct outcome (`pass`/`fail`/`host-lost`/`host-busy`/`unverified`/`refused`…) when `where` is set. */
  hostOutcome?: string;
  reason?: string;
  durationMs?: number;
  validatedHead?: string;
  headWarning?: string;
  steps?: { step: string; durationMs: number | null; status: number | null }[];
  outputTail?: string;
  /** Card a16c580b: absolute path to this op's FULL captured gate output (see
   *  `orchestration/gate-spill.ts`'s own doc) — the recovery path for exactly what `outputTail` above
   *  truncates. Same population scope as `outputTail` (set whenever `GateSequentialResult.outputFile` was,
   *  `undefined` under the identical "nothing to report" conditions — no gate spawned, a REUSED self-check,
   *  or a step that genuinely produced zero output). Retained on a rolling, count-bounded window (see
   *  `GATE_SPILL_RETAIN_COUNT`) — an old op's file may already be pruned by the time this field is read
   *  back; a caller should treat a missing file at this path as "aged out of retention", not as a bug. */
  outputFile?: string;
  gateDetail?: {
    phase?: string;
    failedStep?: string;
    failingTest?: string;
    /** Card 8fb09f4c: how many lines matched the SAME tier `failingTest` was drawn from — see
     *  `GateRejectionDetail.failingTestCount`'s own doc (sessions/service.ts) for the full contract.
     *  `undefined` iff `failingTest` is `undefined`; never `0`, never a fabricated `1`. `1` means
     *  `failingTest` is a complete account; `>1` means it is a FLOOR — more failures exist and a caller
     *  must go enumerate the named file rather than treat this one line as the whole story. */
    failingTestCount?: number;
    failingTestReason?: string;
    exitCode?: number | null;
    signal?: string | null;
    timedOut?: boolean;
    /** A fail-only stdout+stderr tail, content-selected not positional.
     *
     *  @decision 6ffee3e2
     *
     *  Fail-only, so unlike the top-level `outputTail` it has no separate pass-path case. On a "merge"
     *  rejection this and the top-level `outputTail` deliberately carry IDENTICAL bytes — independently
     *  motivated, never two signals to cross-check or reconcile.
     *
     *  @decision a1a8c5c4
     */
    stderrTail?: string;
    /** Card 361520a0, Half Three: per-step `{step, durationMs, status}` — originally the ONLY place a
     *  "merge" rejection's step timings lived, since the top-level `steps` field above was "gate"-kind
     *  only at the time. Card 720bb7ad widened the top-level `steps` field to "merge" rows too, on BOTH
     *  pass and fail — see that field's own doc — so this nested copy is now a DELIBERATE, fail-only
     *  DUPLICATE of the identical bytes (same reasoning as `stderrTail` vs. the top-level `outputTail`
     *  just above: independently motivated, never two signals to reconcile), kept here for back-compat
     *  rather than removed. A reader wanting a merge's step breakdown should prefer the top-level `steps`
     *  field — it's the one location populated on BOTH outcomes; this one is fail-only. */
    steps?: { step: string; durationMs: number | null; status: number | null }[];
  };
  /** Card 9f6598dd: the op's own settle instant (ISO), captured at the SAME `settlePendingGateOp` call
   *  that writes this payload — paired with `startedAt` (a top-level PendingGateOp column, already stored
   *  at mint time under BOTH kinds) so a reader gets the REAL total wall time (`totalDurationMs` below),
   *  not just `durationMs`'s narrower "queue-wait-excluded gate run" span. Currently populated for "merge"
   *  rows only (confirmWorkerMergeTracked's onSettle) — a "gate" row's own onSettle (deriveWorkerGateVerdict)
   *  doesn't set it yet; omitted there, not a fabricated value. */
  settledAt?: string;
  /** Card 9f6598dd: `Date.parse(settledAt) - Date.parse(startedAt)` — the FULL op wall time, including
   *  whatever sits outside the gate's own step timings (worktree prep, union-merge, squash, for a merge
   *  op). `Σ(steps)` (the `steps` field above) is only ever a FLOOR on this — this is the exact number,
   *  not an approximation. Currently populated for "merge" rows only, same scope as `settledAt`. */
  totalDurationMs?: number;
  /** Card 9f6598dd: whether ANY step of the gate run this op's verdict is about ever consumed its
   *  one-time auto-extend (see `GATE_EXTEND_IDLE_MS`'s doc in gate-runner.ts) — the only direct signal
   *  that the run breached its `gateCommandTimeoutMs` budget. `undefined` when no gate actually spawned
   *  for this op (gateless project, or a REUSED self-check) — distinct from `false` ("spawned, never
   *  extended"). Currently populated for "merge" rows only, same scope as `settledAt`. */
  extended?: boolean;
  /** Card 3407caad: the worst step's proximity to `gateCommandTimeoutMs` — a WARN-BEFORE-BREACH signal,
   *  distinct from `extended` above (which only ever fires AFTER a breach). `undefined` when no gate
   *  actually spawned for this op (gateless project, or a REUSED self-check), same "nothing to report"
   *  discipline as `extended`; otherwise always populated, `nearBudget:false` included, on BOTH "pass"
   *  and "fail" — this is not a failure-only signal. Populated for both "gate" and "merge" rows. */
  proximity?: { nearBudget: boolean; step: string; fraction: number };
  /** The gate concurrency triple this op's gate ran under — two imperfect lenses, not the condition
   *  itself.
   *
   *  @decision e2b6f900
   *
   *  On a "merge" row carrying `retriedFile`, since card 68155573 a retry
   *  continues attempt 1's own admission, so this describes that ONE admission (`concurrentGates` = attempt 1's
   *  snapshot, `concurrentGatesMax` = max across the chain). HISTORICAL rows (before 68155573) described the retry's own admission (@decision b9e07a4a; card 318ac7b2). */
  gateCap?: number;
  concurrentGates?: number;
  concurrentGatesMax?: number;
  /** Retrospective, tri-state persistence of the reduced-gate facts on the settled op. `true`/`false` are
   *  both measured; only `undefined` means unrecoverable/not-applicable.
   *
   *  @decision 725dc89a */
  emitCompareReduced?: boolean;
  emitCompareIdenticalCount?: number;
  emitCompareTestFiles?: string[];
  emitCompareNotHermeticExcluded?: string[];
  /** Card fd0d34da: set IFF `emitCompareReduced` is left `undefined` on THIS row because the predicate's
   *  own verdict was `notApplicable:true` (never alongside a real `true`/`false`) — see
   *  `EmitCompareNotApplicableKind`'s own doc (git/worktrees.ts) for the full per-value discipline. Carried
   *  straight from `ConfirmMergeResult.emitCompareNotApplicableKind`, itself carried straight from
   *  `EmitCompareGateResult.notApplicableKind` — never re-derived at any hop. `undefined` for every row
   *  that predates this card, same never-backfilled discipline as `concurrentGatesMax`. This field carries
   *  no path/filename/error text (unlike `reason`) — see `gate_status`'s own cross-project redaction
   *  classification, which leaves it VISIBLE on a foreign read for exactly that reason. */
  emitCompareNotApplicableKind?: EmitCompareNotApplicableKind;
  /** Card e8df2659: why a merge landed WITHOUT running the gate, when the cause is the human-only
   *  `orchestration.mergeGate:"off"` switch (`"gate-disabled"`). `undefined` otherwise — an inert docs-only
   *  skip is NOT stamped here (read `GateHistoryRow.skipReason`, which covers both causes).
   *  Card 92eeb319: a `merge_batch` op whose BATCH gate never ran — every candidate was dropped at assembly and handed to its
   *  own `worker_merge_confirm` (each a real solo op with its own opId; read that op's `gate_status` for whether it landed) —
   *  settles `outcome:"skipped"` with `skipReason:"all-candidates-dropped"` (NOT the gate switched off).
   *  Card 0d372516 (round 2): a `merge_batch` op whose BATCH gate never ran because assembly ABORTED EARLY on a
   *  candidate's own unverified rollback settles the SAME `outcome:"skipped"` way with `skipReason:
   *  "assembly-aborted-rollback-unverified"` — distinct from `"all-candidates-dropped"` (some candidates here may
   *  never have been attempted at all, not just dropped).
   *  Card 043d83d2 (S4): a `merge_batch` op whose BATCH gate never ran because a PRE-gate `batchHeadMoved`
   *  refusal fired (a worker-writable worktree-ref tamper, or the `!assembledTipSha` refusal) settles the
   *  SAME `outcome:"skipped"` way with `skipReason:"batch-head-moved"` — never reached for the POST-gate
   *  shape of `batchHeadMoved`, where the gate genuinely ran and this row already carries a real verdict. */
  skipReason?: string;
  /** Card 7a1a76e9 DoD-2: the landed squash subject (`ConfirmMergeResult.commitSubject`, card b88704bb) —
   *  the `gate_status(opId)` half of the same fix DoD-1 applied to the `[loom:merge-done]` nudge text.
   *  Undefined-means-not-determinable, same discipline as `emitCompareReduced` above: `undefined` means
   *  either this op never reached a landed squash (a rejection, an error, or the ALREADY_MERGED path —
   *  `finishAlreadyMerged` never sets `commitSubject`, since no NEW commit lands there) or the row predates
   *  this card. Populated on the SAME `merged:true` outcome `confirmWorkerMerge` always sets
   *  `commitSubject` on — broader than `gateCap`/`outputTail`'s two-dominant-paths scope, since the subject
   *  is set unconditionally on every landed squash regardless of which return branch is taken. */
  commitSubject?: string;
  /** Plumbs card 344ce950's single-file-retry fact onto this durable payload, with a DELIBERATE
   *  measured-negative discipline:
   *
   *  @decision 6dcb9cd3
   *
   *  `null` is a positive "no retry fired" assertion, never conflate it with `undefined` (predates this
   *  card / a cancelled/error row). */
  retriedFile?: string | null;
  /** Card 6dcb9cd3, sibling of `retriedFile` immediately above — same measured-negative discipline: `null`
   *  whenever `retriedFile` is `null` (no retry at all). When `retriedFile` IS a real filename, this is
   *  `true`/`false` UNLESS card 318ac7b2's exception applies (HISTORICAL, rows before card 68155573 — a retry can no longer queue: the retry was identified and queued but
   *  cancelled before it ran to completion) — in that one case it stays `null` even though `retriedFile` is
   *  non-null, mirroring `gate_history`'s own documented pairing exactly (see mcp/orchestration.ts's
   *  `gate_history` tool description). A reader must never assume a non-null `retriedFile` implies
   *  `retryPassed:true`. */
  retryPassed?: boolean | null;
  /** `retriedFile`/`retryPassed`'s sibling for the OTHER retry, the transient-kill auto-retry — same
   *  measured-negative discipline, and mutually exclusive with `retriedFile` being non-null on the same
   *  row by construction.
   *
   *  @decision a0d1165c */
  transientRetried?: boolean;
  /** The count of branches ASSEMBLED into the batch worktree — corrected naming: it is NOT necessarily
   *  the landed count (@decision 553ea58c, reusing the record already covering this exact correction). */
  batchBranchCount?: number;
  /** The separate, LATER fact `batchBranchCount` doesn't cover: whether the batch's assembled branches
   *  actually landed on main (@decision 553ea58c — see this id's second record, on this field). */
  batchLanded?: boolean;
  /** @decision 89bc3b86 — set (with `kind:"error"`, never `"fail"`) when a landing-check's own target
   *  worktree vanished mid-run — mirrors the dist-importer advisory's `mechanismLike` non-red
   *  classification. `undefined` on every other row. */
  worktreeMissing?: boolean;
}

/** A durable TOMBSTONE for a gate/merge PendingOpRegistry op — see the `pending_gate_ops` schema doc and
 *  SessionService.reconcileOrphanedGateOps (card edc1ec12, generalized by card e3e40167). */
export interface PendingGateOp {
  opId: string;
  /** Card bed91595 widened this from "gate" | "merge" to also include "deploy" — a deploy op's row is
   *  minted and settled back-to-back in one synchronous span (see the schema doc above), never left in a
   *  caller-visible "pending" state, but is otherwise a real tombstone row like the other two kinds. */
  kind: "gate" | "merge" | "deploy";
  key: string;
  ownerSessionId: string;
  /** The scope anchor gate_status's tombstone read filters on — null only for a legacy row written before
   *  this column existed (see migratePendingGateOps). */
  projectId: string | null;
  taskId: string | null;
  branch: string | null;
  startedAt: string;
  state: PendingGateOpState;
  /** True once some caller was actually told "pending" for this op (mirrors the old row-existence signal
   *  under the pre-e3e40167 shape) — reconcileOrphanedGateOps' boot sweep selects ONLY rows that are both
   *  this AND still `state:"pending"`. */
  surfacedPending: boolean;
  /** Card 4c5bf820: null for every row without a recorded verdict — every legacy row, every "merge" row
   *  today, or a "gate" row not yet settled. `gate_status` must treat null here as "nothing to report",
   *  never fabricate a verdict from a partial/missing payload. OPTIONAL on this interface (mint-time
   *  callers of `insertPendingGateOp` never set it — `settlePendingGateOp` is the only writer, see its own
   *  doc) — a read via `toPendingGateOp` always populates it (null or a real value), never leaves it
   *  `undefined`. */
  verdict?: PendingGateOpVerdictKind | null;
  /** Parsed from `verdict_payload_json` — see {@link PendingGateOpVerdict}'s own doc for the shape. A
   *  malformed/unparseable stored payload (should not happen in practice, but a corrupt row must never
   *  break `gate_status` for every OTHER op) reads back `null`, exactly like "no payload at all" — see
   *  {@link toPendingGateOp}'s own try/catch. OPTIONAL for the same mint-time reason as `verdict` above. */
  verdictPayload?: PendingGateOpVerdict | null;
}
interface PendingGateOpRow {
  op_id: string;
  kind: "gate" | "merge" | "deploy";
  key: string;
  owner_session_id: string;
  project_id: string | null;
  task_id: string | null;
  branch: string | null;
  started_at: string;
  state: PendingGateOpState;
  surfaced_pending: number;
  verdict: PendingGateOpVerdictKind | null;
  verdict_payload_json: string | null;
}
function toPendingGateOp(r: PendingGateOpRow): PendingGateOp {
  let verdictPayload: PendingGateOpVerdict | null = null;
  if (r.verdict_payload_json) {
    try { verdictPayload = JSON.parse(r.verdict_payload_json) as PendingGateOpVerdict; }
    catch { /* corrupt/malformed row — read back as "no payload", never throw (see the field's own doc) */ }
  }
  return {
    opId: r.op_id, kind: r.kind, key: r.key, ownerSessionId: r.owner_session_id, projectId: r.project_id,
    taskId: r.task_id, branch: r.branch, startedAt: r.started_at, state: r.state, surfacedPending: !!r.surfaced_pending,
    verdict: r.verdict ?? null, verdictPayload,
  };
}

/** The fixed prefix of every context-exhaustion `last_error` (see `Db.CONTEXT_EXHAUSTED_LAST_ERROR_PREFIX`); exported so a caller never copies the literal. */
export const CONTEXT_EXHAUSTED_LAST_ERROR_PREFIX = "Context exhausted";

export class Db {
  private db: Database.Database;
  /** Card eaa057d5 — hoisted so {@link Db.getWorkerTipLedgerFacts}'s `hasAnyForBranch` closure (called
   *  once per boot-reconcile residual session) doesn't re-prepare this statement on every call. Assigned
   *  in the constructor, after `migrateMainlineLandedCommits()` has guaranteed the `worker_branch` column
   *  exists on both a fresh and an upgraded DB. */
  private hasAnyForBranchStmt: Database.Statement;
  /** Card eaa057d5 — same hoisting as {@link Db.hasAnyForBranchStmt}, for {@link Db.getLandedCommitByWorkerTip}. */
  private getLandedCommitByWorkerTipStmt: Database.Statement;
  /**
   * Optional post-write listener for appended orchestration events — the chokepoint the outbound
   * alert-webhook emitter hooks (wired at boot). Invoked in a try/catch, so a listener fault NEVER
   * breaks the event path (best-effort by contract). Single listener by design (one emitter); not an
   * event-bus.
   * @decision 87b1c8a1 — fires immediately only outside a transaction; inside one it is queued (see
   * {@link Db.prototype.appendEvent}/{@link Db.prototype.runInTransaction}) and flushed only on commit,
   * never while a later statement could still roll this event's own INSERT back.
   */
  private eventListener?: (evt: OrchestrationEvent) => void;
  /** @decision 87b1c8a1 — notifications queued by `appendEvent` while a transaction is open; flushed by
   *  {@link Db.prototype.runInTransaction} after its OWN (non-nested) commit, dropped on rollback. */
  private pendingEventNotifications: Array<{ evt: OrchestrationEvent; wire: OrchestrationEvent | null }> = [];
  /**
   * Second, independent post-commit event sink (card 670b2081) — the gateway wires it with a direct
   * assignment, like {@link Db.sessionChangeListener}, to push each event over `/ws/fleet`. SEPARATE from
   * `eventListener` (the alert-webhook's single slot, never disturbed). Rides the SAME tx-deferred queue
   * (87b1c8a1): a rollback emits nothing, a commit emits once. `notify` receives the row projected by the
   * SAME `toOrchestrationEvent` the REST route returns (so it carries the durable-audit `projectId` stamp
   * and `null`-normalised fields); `active()` is asked at append time so the projection costs nothing with
   * no fleet socket attached. Faults are contained per sink.
   */
  eventObserver?: { active: () => boolean; notify: (evt: OrchestrationEvent) => void };
  /**
   * Post-commit session change-feed hook (C3 of the WS delta-push umbrella, 1efde4ba) — the gateway
   * wires this with a direct assignment (`db.sessionChangeListener = (id) => fleetHub.markSessionDirty(id)`
   * in `buildServer`), not a setter, since there's exactly one consumer and no invariant to guard beyond
   * what `notifySessionChanged`'s try/catch already gives it. Mirrors `eventListener`'s best-effort
   * contract: invoked AFTER the row write commits, and a listener fault must never break the mutator
   * that triggered it.
   */
  sessionChangeListener?: (id: string) => void;
  /**
   * Post-commit "the Request inbox changed" signal (card 55de3b68) — wired by the gateway to a contentless
   * `{t:"questions"}` /ws/fleet frame; the web re-reads `GET /api/questions` on it (REST stays the source
   * of truth), so the listener takes NO argument and nothing about WHICH row changed ever leaves the Db.
   * Every `questions` mutator calls {@link Db.prototype.notifyQuestionsChanged} (pinned by
   * `questions-change-notifier-guard.mjs`). Coalesced: any number of mutations before the next microtask
   * produce one call. Faults never break the writing mutator. A rolled-back write signals nothing ONLY under
   * `runInTransaction`; a raw `db.transaction(...)()` caller (the session/agent delete cascades, deleteTask,
   * relocateTask, answerCredentialQuestion, the attachment flips), or `runInTransaction` nested inside one,
   * can over-signal once on rollback — harmless (one redundant re-read of the REST route), so no machinery.
   */
  questionsChangeListener?: () => void;
  /** Depth of `runInTransaction` calls on the stack; a notify inside one is parked until the OUTERMOST commit. */
  private runTxDepth = 0;
  private questionsChangePendingInTx = false;
  private questionsChangeScheduled = false;
  private notifyQuestionsChanged(): void {
    if (!this.questionsChangeListener) return;
    // @decision 87b1c8a1 — inside runInTransaction a later statement can still roll the write back: park
    // the signal and let the outermost commit release it (a rollback drops it). Anywhere else (autocommit,
    // or a raw db.transaction(...), which is synchronous) the microtask below runs after the statement/tx
    // has finished, so it can never fire before the write is durable.
    if (this.runTxDepth > 0) { this.questionsChangePendingInTx = true; return; }
    this.scheduleQuestionsChange();
  }
  /**
   * Card 55de3b68 — the inbox row (`listOpenQuestions`) JOINs fields that live OUTSIDE the questions table;
   * a change to one of them must signal too, but ONLY when a question actually shows it. Each helper is
   * an EXISTS check, so a change nobody displays costs one indexed read and no frame. Callers invoke them
   * only on a REAL value transition (never a busy flip / last_activity touch — that would be a poll again).
   * The sites are pinned by `questions-change-notifier-guard.mjs` (JOINED_FIELD_SITES).
   */
  private notifyQuestionsIfTaskReferenced(taskId: string): void {
    if (!this.questionsChangeListener) return;
    if (this.db.prepare("SELECT 1 FROM questions WHERE task_id = ? LIMIT 1").get(taskId)) this.notifyQuestionsChanged();
  }
  private notifyQuestionsIfSessionHasOpen(sessionId: string): void {
    if (!this.questionsChangeListener) return;
    // The default inbox view's own predicate (listOpenQuestions): pending/answered, or an undismissed notice.
    if (this.db.prepare(
      "SELECT 1 FROM questions WHERE session_id = ? AND (state IN ('pending','answered') OR (state = 'notice' AND dismissed_at IS NULL)) LIMIT 1",
    ).get(sessionId)) this.notifyQuestionsChanged();
  }
  private notifyQuestionsIfProjectHasQuestions(projectId: string): void {
    if (!this.questionsChangeListener) return;
    if (this.db.prepare("SELECT 1 FROM questions WHERE project_id = ? LIMIT 1").get(projectId)) this.notifyQuestionsChanged();
  }
  private scheduleQuestionsChange(): void {
    if (this.questionsChangeScheduled) return;
    this.questionsChangeScheduled = true;
    queueMicrotask(() => {
      this.questionsChangeScheduled = false;
      try { this.questionsChangeListener?.(); } catch { /* listener faults never break a questions write */ }
    });
  }
  /**
   * `afterOpen` (boot only, 36d9306f): runs right after the file is opened and BEFORE any pragma, SCHEMA or migration, so a
   * home swapped under the open path is refused before anything is written. The callback receives the opened handle; the boot
   * assertion reads `PRAGMA database_list` from it (no file I/O: it answers even on a non-SQLite file) to identify the opened file's
   * directory (07f2acd2). A refusal exits without closing this handle: it is unqueried for data here so a close would not write, but a
   * close after any query on a WAL database checkpoints it (defence in depth).
   */
  constructor(file = DB_PATH, opts?: { allowProdDb?: boolean; afterOpen?: (opened: Database.Database) => void }) {
    assertProdDbOpenAllowed(file, opts?.allowProdDb);
    this.db = new Database(file);
    opts?.afterOpen?.(this.db);
    this.db.pragma("journal_mode = WAL");
    // @decision 825e4a79 — defense-in-depth for FUTURE writes only; never add an automatic VACUUM here
    // (exclusive lock, ~2x disk, unbounded cost) to retroactively scrub existing free-page/WAL content.
    this.db.pragma("secure_delete = FAST");
    // One-shot structural rename (topics→agents) MUST run before exec(SCHEMA) — see the method doc.
    this.migrateTopicsToAgents();
    this.db.exec(SCHEMA);
    this.migrateSessions();
    this.migrateProjects();
    this.migrateAgents();
    this.migrateProfiles();
    this.migrateTasks();
    this.migrateMainlineLandedCommits();
    this.hasAnyForBranchStmt = this.db.prepare(
      "SELECT 1 FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND worker_branch = ? AND worker_landed_tip IS NOT NULL LIMIT 1",
    );
    this.getLandedCommitByWorkerTipStmt = this.db.prepare(
      "SELECT tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND worker_branch = ? AND worker_landed_tip = ?",
    );
    this.migrateSchedules();
    this.migrateRuns();
    this.migrateCompanionConfig();
    this.migrateCompanionHomeToPerSession();
    this.migrateCompanionBindings();
    this.migrateCompanionBindingFlags();
    this.migrateWakes();
    this.migratePendingGateOps();
    this.migrateCompanionMessages();
    this.migrateCompanionConversations();
    this.migrateOrchestrationEvents();
    this.migrateQuestions();
    this.migrateDeliveredCredentialsAddedColumns();
    this.migrateDeliveredCredentials();
    this.migrateConnections();
    // Card afe1bc90: fan every profile credential grant out onto its agents. MUST run after
    // migrateAgents/migrateProfiles/migrateConnections (it reads agents.connections, profiles.connections
    // and connections.project_id) and before ANY resolveProfile/spawn/prewarm read — resolution is
    // agent-only from this card on, so a boot where this did not run would leave every agent grant-less.
    this.backfillProfileCredentialGrantsToAgentsOnce();
    this.migrateCapabilityDefs();
    this.migrateProjectMemory();
    this.migratePurgeLegacySessionEnvHistory();
    this.migratePurgeLegacyAlertWebhookHistory();
    this.migrateUsageSamples();
    this.migrateCardPolicyMatchesV2();
    this.migrateCardPolicyWaiversV2();
    this.migrateMcpCallLog();
  }

  /**
   * Card 0b165937: backfill the project-scoped waiver table from the legacy (task_id, policy_id, kind) one,
   * attributing each legacy row to the card's CURRENT project. ONE-SHOT, same shape as migrateCardPolicyMatchesV2:
   * `app_meta` marker checked FIRST, stamped LAST in the SAME transaction as the copy, so a completed run is never
   * repeated (a re-run would re-attribute a relocated card's waivers to its new project). The legacy table is left
   * untouched for downgrade and is read only here. Named residual: a card relocated BEFORE this fix has its
   * source-project waivers attributed to its current project (the old table recorded none).
   */
  private migrateCardPolicyWaiversV2(): void {
    if (this.getMeta(CARD_POLICY_WAIVERS_V2_BACKFILL_MARKER)) return;
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT OR IGNORE INTO card_policy_waivers_v2 (task_id, project_id, policy_id, requirement_kind, reason, waived_by, created_at)
         SELECT w.task_id, t.project_id, w.policy_id, w.requirement_kind, w.reason, w.waived_by, w.created_at FROM card_policy_waivers w JOIN tasks t ON t.id = w.task_id`,
      ).run();
      this.setMeta(CARD_POLICY_WAIVERS_V2_BACKFILL_MARKER, new Date().toISOString());
    })();
  }

  /**
   * Card f330faee: backfill the project-scoped sticky table from the legacy (task_id, policy_id) one, attributing
   * each legacy row to the card's CURRENT project. ONE-SHOT: an `app_meta` marker is checked FIRST and stamped
   * LAST in the SAME transaction as the copy (the `backfillDeferralEdgesOnce` pattern), so a crash mid-boot
   * re-runs the whole thing and a completed run is never repeated — a re-run would re-derive rows from the
   * never-consumed legacy table against a card's NEW project after a later relocation. The legacy table is left
   * untouched (a downgrade still reads it). This is the ONE place that table is read.
   * Named residual: a card relocated BEFORE this fix has its source-project rows attributed to its current
   * project (the old table recorded no project), which keeps the pre-fix over-enforcement until a human waiver.
   */
  private migrateCardPolicyMatchesV2(): void {
    if (this.getMeta(CARD_POLICY_MATCHES_V2_BACKFILL_MARKER)) return;
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT OR IGNORE INTO card_policy_matches_v2 (task_id, project_id, policy_id, recorded_at)
         SELECT m.task_id, t.project_id, m.policy_id, m.recorded_at FROM card_policy_matches m JOIN tasks t ON t.id = m.task_id`,
      ).run();
      this.setMeta(CARD_POLICY_MATCHES_V2_BACKFILL_MARKER, new Date().toISOString());
    })();
  }

  /**
   * One-shot structural migration: rename the legacy `topics` table → `agents` (and the FK columns
   * `sessions.topic_id` / `schedules.topic_id` → `agent_id`, plus `profiles.startup_prompt` →
   * `description`). Unlike the additive migrations below this is a true rename of existing data.
   *
   * GUARD: runs EXACTLY once, only on a legacy DB — fires only when `topics` exists AND `agents` does
   * not. CRITICAL ORDERING: it MUST run BEFORE exec(SCHEMA). SCHEMA's `CREATE TABLE IF NOT EXISTS
   * agents` would otherwise create an empty `agents` table first, defeating the guard and orphaning
   * the real rows still sitting in `topics`. better-sqlite3 bundles SQLite ≥3.25, so RENAME COLUMN is
   * supported and (with legacy_alter_table OFF, the default) RENAME TO auto-rewrites the FK references
   * in `sessions`/`schedules`. Wrapped in a transaction → a failure rolls back to the legacy schema.
   */
  private migrateTopicsToAgents(): void {
    const tables = new Set(
      (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name),
    );
    if (!tables.has("topics") || tables.has("agents")) return;
    this.db.transaction(() => {
      this.db.exec("ALTER TABLE topics RENAME TO agents");
      // Guard each FK-column rename by table existence: in prod these always coexist with `topics`,
      // but this runs BEFORE exec(SCHEMA), so a minimal/legacy DB may not have them all yet.
      if (tables.has("sessions")) this.db.exec("ALTER TABLE sessions RENAME COLUMN topic_id TO agent_id");
      if (tables.has("schedules")) this.db.exec("ALTER TABLE schedules RENAME COLUMN topic_id TO agent_id");
      // `profiles` postdates `topics` but predates this rename; rename its prompt column → UI blurb
      // only when present (a pre-profiles legacy DB has no profiles table yet — SCHEMA creates it
      // after this runs; PRAGMA on an absent table returns an empty set, so this safely no-ops).
      const profileCols = new Set(
        (this.db.prepare("PRAGMA table_info(profiles)").all() as { name: string }[]).map((c) => c.name),
      );
      if (profileCols.has("startup_prompt") && !profileCols.has("description")) {
        this.db.exec("ALTER TABLE profiles RENAME COLUMN startup_prompt TO description");
      }
      // Drop the legacy-named indexes; SCHEMA recreates them as idx_agents_project / idx_sessions_agent.
      // (RENAME keeps the old index names pointing at the renamed table/column → otherwise duplicates.)
      this.db.exec("DROP INDEX IF EXISTS idx_topics_project");
      this.db.exec("DROP INDEX IF EXISTS idx_sessions_topic");
    })();
  }

  /**
   * Idempotent additive migration: ADD COLUMN any phase-2 `sessions` column missing from an
   * existing DB (fresh installs already have them via CREATE TABLE). Converges both paths
   * without wiping data. The parent-lineage index is created here since it depends on a
   * migrated column.
   */
  private migrateSessions(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(SESSION_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${type}`);
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)");
  }

  /**
   * Idempotent additive migration: ADD COLUMN `worker_landed_tip` on `mainline_landed_commits` for an
   * existing DB (fresh installs already have it via CREATE TABLE). No DEFAULT clause, so SQLite
   * backfills every pre-existing row to NULL, read as "absent" by {@link Db.getVerifiedLandedTip}.
   * @decision 5958c149 — do not index this column in SCHEMA or anywhere that runs before this migration
   * (ordering, not a blanket ban — `worker_branch` below IS indexed, correctly, right here). No index
   * needed here: every lookup matches the existing `(project_id, repo_key, branch, tip)` index.
   * @decision e8d4fdc3 round 2 — ADD COLUMN `worker_branch` the same way, same NULL-backfill posture.
   *
   * Unlike `worker_landed_tip` above, `worker_branch` DOES get an index (card eaa057d5) — created HERE,
   * right after its own ADD COLUMN, never in SCHEMA (same 5958c149 ordering rule: a SCHEMA index on a
   * migration-added column throws on every existing install's boot).
   */
  private migrateMainlineLandedCommits(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(mainline_landed_commits)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!have.has("worker_landed_tip")) this.db.exec("ALTER TABLE mainline_landed_commits ADD COLUMN worker_landed_tip TEXT");
    if (!have.has("worker_branch")) this.db.exec("ALTER TABLE mainline_landed_commits ADD COLUMN worker_branch TEXT");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_mainline_landed_commits_worker_branch ON mainline_landed_commits(project_id, repo_key, worker_branch, worker_landed_tip)",
    );
  }

  /**
   * Idempotent additive migration (card 58d5a36f): ADD COLUMN `task_id` on `session_usage_samples` for an
   * existing DB (fresh installs gain it here too, same as an upgraded one — see the CREATE TABLE's own
   * comment above for why it's deliberately absent from the base statement). No DEFAULT clause, so SQLite
   * backfills every pre-existing row to NULL, read by `aggregateSessionUsage` as "fall back to the live
   * `sessions.task_id` join for this historical row." The index is created here, AFTER the column exists
   * (mirrors migrateSessions()'s idx_sessions_parent) — never in the base SCHEMA, which would throw on any
   * already-upgraded install whose column doesn't exist yet at `exec(SCHEMA)` time.
   */
  private migrateUsageSamples(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(session_usage_samples)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!have.has("task_id")) this.db.exec("ALTER TABLE session_usage_samples ADD COLUMN task_id TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_usage_samples_task ON session_usage_samples(task_id)");
  }

  /**
   * Idempotent additive migration for `projects` — ADD COLUMN any post-phase-1 column missing from
   * an existing DB (fresh installs already have them via CREATE TABLE). Mirrors migrateAgents; the
   * NOT NULL + constant DEFAULT 0 backfills every legacy project row to reserved=0 (ordinary).
   */
  private migrateProjects(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(projects)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(PROJECT_ADDED_COLUMNS)) {
      if (!have.has(name)) {
        if (name === "vault_only") {
          // Card b98957e9 (fix round): the ALTER + backfill must land atomically — a crash between the
          // two (SQLite DDL is transactional) would otherwise leave the column present but unbackfilled,
          // and never retried (migrateProjects only runs this branch while the column is MISSING).
          this.db.transaction(() => {
            this.db.exec(`ALTER TABLE projects ADD COLUMN ${name} ${type}`);
            this.backfillVaultOnlyOnce();
          })();
        } else {
          this.db.exec(`ALTER TABLE projects ADD COLUMN ${name} ${type}`);
        }
      }
    }
  }

  /**
   * One-shot backfill for the freshly-ALTER-added `vault_only` column (card b98957e9) — runs ONLY from
   * the `migrateProjects` branch above, the instant the column is discovered missing, never on a later
   * boot where it already exists (unlike a constant SQL DEFAULT, this needs to read data back for the
   * log line below, so it can't be expressed as a `PROJECT_ADDED_COLUMNS` default string alone).
   *
   * Every legacy row with a non-empty `repo_path === vault_path` is marked `vault_only = 1` — the SAFE
   * direction given the two misclassification risks are asymmetric (see docs/decisions/
   * b98957e9-vault-only-is-an-explicit-fact.md): understating a true vault-only project would later make
   * it fail every future project_update the instant its folder becomes a git repo; overstating it on a
   * legacy repo-bound project (pre-cdc3792d default) only costs that project the new inability to unbind
   * its vault to "" — recoverable, and no worse than today's pre-existing exemption behavior for that
   * same row. This never touches `repo_path`/`vault_path` themselves — only the new column.
   */
  private backfillVaultOnlyOnce(): void {
    const rows = this.db.prepare(
      "SELECT id, name FROM projects WHERE repo_path = vault_path AND vault_path != ''",
    ).all() as { id: string; name: string }[];
    if (rows.length === 0) return;
    this.db.exec("UPDATE projects SET vault_only = 1 WHERE repo_path = vault_path AND vault_path != ''");
    console.log(
      `[db] vault_only backfill: marked ${rows.length} legacy project(s) vault-only (repoPath === vaultPath): ` +
      rows.map((r) => `${r.name} (${r.id.slice(0, 8)})`).join(", "),
    );
  }

  /**
   * Idempotent additive migration for `agents` — ADD COLUMN any post-phase-1 column missing from an
   * existing DB (fresh installs already have them via CREATE TABLE). Mirrors migrateSessions; the
   * nullable `profile_id` defaults to NULL on legacy rows ⇒ resolveProfile maps them to today's
   * behavior. Runs after migrateTopicsToAgents + exec(SCHEMA), so the `agents` table always exists.
   */
  private migrateAgents(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(agents)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(AGENT_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE agents ADD COLUMN ${name} ${type}`);
    }
  }

  /**
   * Idempotent additive migration for `profiles` — ADD COLUMN any post-rig column missing from an
   * existing DB (fresh installs already have them via CREATE TABLE). Mirrors migrateAgents; legacy
   * rows backfill to the column DEFAULT (browser_testing → 0 = off, today's behavior).
   */
  private migrateProfiles(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(profiles)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(PROFILE_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE profiles ADD COLUMN ${name} ${type}`);
    }
  }

  /**
   * Idempotent additive migration for `tasks` — ADD COLUMN any post-phase-1 column missing from an
   * existing DB (fresh installs already have them via CREATE TABLE). Mirrors migrateProfiles; the
   * NOT NULL + constant DEFAULT 'p2' backfills every legacy task row to Normal priority in place,
   * leaving its other fields untouched. `held_by` gets its own one-shot backfill immediately after
   * being added (card 9b0373c0): every PRE-EXISTING held=1 row is stamped 'human' right here, in the
   * SAME branch that adds the column (so it only ever runs once, on the actual add — a second boot finds
   * the column already present and skips both the ALTER and the backfill) — held has always been
   * documented owner-gated, so a hold that predates provenance tracking must not become freely
   * agent-clearable the moment this ships.
   */
  private migrateTasks(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(TASK_ADDED_COLUMNS)) {
      if (!have.has(name)) {
        this.db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
        if (name === "held_by") this.db.exec("UPDATE tasks SET held_by = 'human' WHERE held = 1");
      }
    }
    // Card 3df86c87: index the migrate-added parent_id only after the ALTER above has run.
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id)");
    this.backfillDeferralEdgesOnce();
  }

  /**
   * Card 3df86c87 — one-shot copy of the legacy `tasks.deferred_until_task_id` column (bare id string or JSON
   * array) into `task_relations` `blocks` edges flagged `gates_deferral=1`; the column is FROZEN afterwards
   * (never read or written again). Stamped in `app_meta` (checked FIRST, stamped LAST, all in one
   * transaction) so a re-boot never duplicates edges or re-reads a column that later drifted. An id that
   * does not resolve to a task in the same project is still copied as a DANGLING edge (a deferred card whose
   * blocker was deleted must keep reading `deferredStuck`, docs/decisions/793ac76d); a value that is not a
   * usable id is skipped. Returns the counts for the boot log and the migration test.
   */
  backfillDeferralEdgesOnce(): { rows: number; edges: number; skipped: number } | undefined {
    if (this.getMeta(DEFERRAL_EDGES_BACKFILL_MARKER)) return undefined;
    const counts = { rows: 0, edges: 0, skipped: 0 };
    this.db.transaction(() => {
      const rows = this.db.prepare(
        "SELECT id, project_id, deferred_until_task_id, created_at FROM tasks WHERE deferred_until_task_id IS NOT NULL AND deferred_until_task_id != ''",
      ).all() as Row[];
      const ins = this.db.prepare(
        "INSERT OR IGNORE INTO task_relations (id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at) VALUES (?, ?, ?, ?, 'blocks', 0, 1, 0, ?)",
      );
      for (const r of rows) {
        counts.rows++;
        const parsed = parseDeferredUntilTaskId(r.deferred_until_task_id as string);
        const ids = (Array.isArray(parsed) ? parsed : parsed ? [parsed] : []);
        for (const blocker of ids) {
          if (typeof blocker !== "string" || blocker.length === 0 || blocker === r.id) { counts.skipped++; continue; }
          if (ins.run(randomUUID(), r.project_id, blocker, r.id, r.created_at).changes > 0) counts.edges++;
          else counts.skipped++;
        }
      }
      this.setMeta(DEFERRAL_EDGES_BACKFILL_MARKER, new Date().toISOString());
    })();
    if (counts.rows > 0) {
      console.log(`[db] deferral-edge backfill: ${counts.rows} card(s) with deferred_until_task_id -> ${counts.edges} blocks edge(s), ${counts.skipped} skipped`);
    }
    return counts;
  }

  /**
   * @decision afe1bc90 — one-shot fan-out of every PROFILE credential grant onto each bound agent.
   * Contract: ONE transaction; exemption provenance, then the summary, then the marker (LAST); depends on
   * nothing but the DB; profile columns are never cleared. Returns the summary, or undefined when done.
   */
  backfillProfileCredentialGrantsToAgentsOnce(): CredentialGrantFanoutSummary | undefined {
    if (this.getMeta(CREDENTIAL_GRANT_FANOUT_MARKER)) return undefined;
    const parseArr = <T>(s: unknown): T[] => {
      try { const v = JSON.parse((s as string) || "[]"); return Array.isArray(v) ? (v as T[]) : []; } catch { return []; }
    };
    const summary: CredentialGrantFanoutSummary = { v: 1, at: new Date().toISOString(), profiles: [] };
    this.db.transaction(() => {
      const connScope = new Map<string, string | null>(
        (this.db.prepare("SELECT id, project_id FROM connections").all() as Row[]).map((c) => [c.id as string, (c.project_id as string | null) ?? null] as const),
      );
      const profiles = this.db.prepare("SELECT id, name, role, connections, capabilities FROM profiles ORDER BY name, id").all() as Row[];
      const exemptions: CredentialGrantFanoutExemptions = { v: 1, agents: {} };
      const agentsByProfile = this.db.prepare("SELECT id, project_id, name, connections, capabilities FROM agents WHERE profile_id = ? ORDER BY project_id, position, id");
      const updAgent = this.db.prepare("UPDATE agents SET connections = ?, capabilities = ? WHERE id = ?");
      for (const p of profiles) {
        const pConns = parseArr<string>(p.connections).filter((x) => typeof x === "string");
        const pCaps = parseArr<CapabilityGrant>(p.capabilities).filter((g) => g && typeof g.slug === "string");
        if (pConns.length === 0 && pCaps.length === 0) continue;
        const entry: CredentialGrantFanoutProfileEntry = {
          profileId: p.id as string, profileName: p.name as string, orphaned: false,
          profileConnections: pConns, profileCapabilities: pCaps, agents: [],
        };
        const agents = agentsByProfile.all(p.id) as Row[];
        entry.orphaned = agents.length === 0;
        for (const a of agents) {
          const projectId = a.project_id as string;
          const dead = (id: string): boolean => { const s = connScope.get(id); return s !== undefined && s !== null && s !== projectId; };
          const ownC = parseArr<string>(a.connections);
          const ownK = parseArr<CapabilityGrant>(a.capabilities);
          const unionC = unionConnections(pConns, ownC);
          const unionK = unionCapabilities(pCaps, ownK);
          const droppedCrossProject: CredentialGrantFanoutAgentEntry["droppedCrossProject"] = [];
          const strippedCapabilityBindings: CredentialGrantFanoutAgentEntry["strippedCapabilityBindings"] = [];
          const keptC = unionC.filter((id) => { if (dead(id)) { droppedCrossProject.push({ kind: "connection", connectionId: id }); return false; } return true; });
          // @decision afe1bc90 — a capability whose binding is cross-project KEEPS its slug (the MCP server still
          // mounts, with no env, exactly as before); only the connectionId is stripped, and the strip is recorded.
          const keptK = unionK.map((g): CapabilityGrant => {
            if (g.connectionId && dead(g.connectionId)) {
              strippedCapabilityBindings.push({ slug: g.slug, connectionId: g.connectionId });
              return { slug: g.slug };
            }
            return g;
          });
          const dangling = [...keptC, ...keptK.map((g) => g.connectionId).filter((x): x is string => !!x)].filter((id) => !connScope.has(id));
          updAgent.run(JSON.stringify(keptC), JSON.stringify(keptK), a.id);
          const movedC = keptC.filter((id) => pConns.includes(id));
          const movedK = keptK.filter((g) => pCaps.some((pg) => pg.slug === g.slug));
          // @decision afe1bc90 — provenance for the null→worker spawn exemption (acd3c688): only a role:null
          // profile's grants, and only those the agent row did NOT already carry (an agent-own grant keeps its refusal).
          if (p.role == null) {
            const exC = movedC.filter((id) => !ownC.includes(id));
            const exK = movedK.map((g) => g.slug).filter((s) => !ownK.some((o) => o.slug === s));
            if (exC.length > 0 || exK.length > 0) exemptions.agents[a.id as string] = { connections: exC, capabilities: exK };
          }
          entry.agents.push({
            agentId: a.id as string, agentName: a.name as string, projectId,
            movedConnections: movedC, movedCapabilities: movedK,
            droppedCrossProject, strippedCapabilityBindings, dangling: [...new Set(dangling)],
          });
        }
        summary.profiles.push(entry);
      }
      this.setMeta(CREDENTIAL_GRANT_FANOUT_EXEMPT_KEY, JSON.stringify(exemptions));
      this.setMeta(CREDENTIAL_GRANT_FANOUT_SUMMARY_KEY, JSON.stringify(summary));
      this.setMeta(CREDENTIAL_GRANT_FANOUT_MARKER, summary.at);
    })();
    if (summary.profiles.length > 0) {
      console.log(`[db] credential-grant fan-out: ${summary.profiles.length} profile(s) with grants -> ${summary.profiles.reduce((n, p) => n + p.agents.length, 0)} agent(s) updated`);
    }
    return summary;
  }

  /**
   * Card afe1bc90: the connection ids / capability slugs on this agent that arrived from a role:null profile's
   * fan-out (null→worker spawn exemption provenance). Empty when none or the record is absent/corrupt — a
   * corrupt record fails CLOSED (no exemption), never throws.
   */
  getFanoutExemption(agentId: string): { connections: string[]; capabilities: string[] } {
    const none = { connections: [], capabilities: [] };
    const raw = this.getMeta(CREDENTIAL_GRANT_FANOUT_EXEMPT_KEY);
    if (!raw) return none;
    try {
      const v = JSON.parse(raw) as CredentialGrantFanoutExemptions;
      const e = v && v.v === 1 ? v.agents?.[agentId] : undefined;
      return e ? { connections: Array.isArray(e.connections) ? e.connections : [], capabilities: Array.isArray(e.capabilities) ? e.capabilities : [] } : none;
    } catch { return none; }
  }

  /** Card afe1bc90: the stored fan-out summary, or null if absent/corrupt (never throws). */
  getCredentialGrantFanoutSummary(): CredentialGrantFanoutSummary | null {
    const raw = this.getMeta(CREDENTIAL_GRANT_FANOUT_SUMMARY_KEY);
    if (!raw) return null;
    try { const v = JSON.parse(raw) as CredentialGrantFanoutSummary; return v && v.v === 1 && Array.isArray(v.profiles) ? v : null; } catch { return null; }
  }

  /**
   * Idempotent additive migration for `project_memory` (card a5f98bb4) — ADD COLUMN any post-launch
   * column missing from an existing DB (fresh installs already have them via CREATE TABLE). Mirrors
   * migrateTasks; the NOT NULL + constant DEFAULT 1 backfills every legacy note to version 1 in place.
   */
  private migrateProjectMemory(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(project_memory)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(PROJECT_MEMORY_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE project_memory ADD COLUMN ${name} ${type}`);
    }
    const haveHistory = new Set(
      (this.db.prepare("PRAGMA table_info(project_memory_history)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(PROJECT_MEMORY_HISTORY_ADDED_COLUMNS)) {
      if (!haveHistory.has(name)) this.db.exec(`ALTER TABLE project_memory_history ADD COLUMN ${name} ${type}`);
    }
  }

  /**
   * Idempotent additive migration for `schedules` (Platform Manager P5) — ADD COLUMN any post-phase-2
   * column missing from an existing DB (fresh installs already have them via CREATE TABLE). Mirrors
   * migrateTasks; the NOT NULL + constant DEFAULT 'manager' backfills every legacy schedule row to
   * kind='manager' in place, so existing schedules keep booting a manager exactly as before.
   */
  private migrateSchedules(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(schedules)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(SCHEDULE_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE schedules ADD COLUMN ${name} ${type}`);
    }
  }

  /**
   * Idempotent additive migration for `runs` (Agent Runs R3) — ADD COLUMN any post-R2 column missing
   * from an existing DB (fresh installs already have them via CREATE TABLE), then create the per-key
   * idempotency unique index. Mirrors migrateSessions (which likewise creates an index depending on a
   * migrated column). The index is PARTIAL — `WHERE idempotency_key IS NOT NULL` — so the many R2/keyless
   * runs (both columns NULL) are exempt, and uniqueness holds only across non-null (key_id, idempotency_key)
   * pairs: a retry with the same pair collides; a fresh key/token does not.
   */
  private migrateRuns(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(RUN_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${type}`);
    }
    // Idempotency-on-failure (Agent Runs #4): the unique index is partial on STATUS too, so a
    // terminal-FAILURE run leaves the index (SQLite re-evaluates the partial predicate on UPDATE —
    // verified) and frees the (key_id, idempotency_key) pair for a retry, while at most one
    // non-failed run (queued/starting/running/completed) per pair still holds.
    //
    // Convert-ONCE, not every boot: a DROP+CREATE re-indexes the whole runs table, an unbounded-with-
    // growth boot cost long after every DB has converted. So read the stored definition from
    // sqlite_master and only DROP+CREATE when it differs from the desired one (an existing DB carrying
    // the old key-only predicate). When it already matches we skip; when it's absent (fresh DB) we just
    // CREATE. SQLite stores the CREATE statement verbatim, so a byte-equal `sql` means already-current.
    const desiredIndexSql =
      "CREATE UNIQUE INDEX idx_runs_idempotency ON runs(key_id, idempotency_key) WHERE idempotency_key IS NOT NULL AND status NOT IN ('failed','timed_out','cancelled')";
    const existingIndexSql = (
      this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_runs_idempotency'")
        .get() as { sql: string } | undefined
    )?.sql;
    if (existingIndexSql !== desiredIndexSql) {
      // Differs (old predicate) or absent (fresh DB) — (re)build to the desired shape.
      this.db.exec("DROP INDEX IF EXISTS idx_runs_idempotency");
      this.db.exec(desiredIndexSql);
    }
  }

  /**
   * Idempotent additive migration for `companion_config` — ADD COLUMN any column added after the table's
   * initial ship missing from an existing DB (fresh installs already have them via CREATE TABLE). Mirrors
   * migrateSchedules; the NOT NULL + constant DEFAULT 0 backfills every legacy config row to
   * provisioned=0 (env/human-bound — a delete never retires its session) in place.
   *
   * @decision 3d19ecc7 — the ADD COLUMN(s) and the `bindings_seeded` narrowing below must stay inside ONE
   * `this.db.transaction`; a crash between them could strand a refused row at the blanket backfill's 1
   * permanently (the next boot sees the column already present and never retries the narrowing).
   */
  private migrateCompanionConfig(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(companion_config)").all() as { name: string }[]).map((c) => c.name),
    );
    const bindingsSeededJustAdded = !have.has("bindings_seeded");
    this.db.transaction(() => {
      for (const [name, type] of Object.entries(COMPANION_CONFIG_ADDED_COLUMNS)) {
        if (!have.has(name)) this.db.exec(`ALTER TABLE companion_config ADD COLUMN ${name} ${type}`);
      }
      if (bindingsSeededJustAdded) this.narrowBindingsSeededBackfillForRefusedRows();
    })();
  }

  /**
   * Card a8480338, fix round: `COMPANION_CONFIG_ADDED_COLUMNS`'s blanket `bindings_seeded` backfill (DEFAULT
   * 1 — "already seeded") is correct for the common case, but wrong for a row whose `allowed_chat_id` would
   * be REFUSED by the SAME validation `factory.ts`'s bootstrap-seed uses (scope 'dm' + a non-numeric chatId,
   * via `db.upsertCompanionBinding`'s own `InvalidTelegramChatIdError` chokepoint — card 94754bbe): such a
   * row's seed was always refused, wrote no binding, and so was NEVER genuinely seeded. Left at the blanket
   * 1, fixing the chat id and restarting would silently skip the bootstrap-seed forever (the
   * `!cfg.bindingsSeeded` guard also silences `factory.ts`'s own refusal SETUP log for that branch) — the
   * companion arms with no Telegram binding and nothing says so. Run ONCE, right after the blanket ADD
   * COLUMN backfill lands (only when the column was JUST added — never re-narrows a row some LATER, genuine
   * write already set correctly), narrowing exactly that refused-seed population back to 0 so the next
   * gateway build treats it as a genuine first provisioning. See
   * docs/decisions/a8480338-bootstrap-seed-must-not-reseed-a-revoked-binding.md.
   *
   * @decision 3d19ecc7 — (card 012d0089) also require `NOT EXISTS(a binding for that session)`: a legacy
   * row can LOOK refused by its stale `allowed_chat_id` while its session already holds a real binding —
   * narrowing it to 0 would be wrong, since it WAS genuinely seeded.
   */
  private narrowBindingsSeededBackfillForRefusedRows(): void {
    const rows = this.db.prepare(
      "SELECT session_id, channel, allowed_chat_id, chat_scope FROM companion_config WHERE bindings_seeded = 1",
    ).all() as { session_id: string; channel: string; allowed_chat_id: string; chat_scope: string }[];
    const hasBinding = this.db.prepare("SELECT 1 FROM companion_bindings WHERE session_id = ?");
    const refused = rows.filter((r) =>
      r.chat_scope === "dm" && isNonNumericTelegramChatId(r.channel, r.allowed_chat_id) && hasBinding.get(r.session_id) === undefined,
    );
    if (refused.length === 0) return;
    const stmt = this.db.prepare("UPDATE companion_config SET bindings_seeded = 0 WHERE session_id = ?");
    for (const r of refused) stmt.run(r.session_id);
  }

  /**
   * One-shot backfill for the multi-companion heartbeat cross-delivery fix (task e849a487): the PRE-fix
   * home was a single daemon-GLOBAL app_meta key (COMPANION_HOME_KEY_LEGACY) with no session scoping.
   * Migrate it to the new per-session key (COMPANION_HOME_KEY_PREFIX) so an upgraded single-companion DB
   * doesn't silently lose its configured home. Attribution is only unambiguous with EXACTLY ONE
   * companion_config row (the pre-multi-companion shape this legacy key was ever valid for) — with zero
   * or several rows there is no single session the old global value can be safely assigned to, so it is
   * just dropped (losing a since-ambiguous setting beats reintroducing the exact cross-delivery bug this
   * migration exists to fix). Idempotent: the legacy key is deleted after reading, so a second run is a
   * no-op (getMeta returns undefined). Runs AFTER migrateCompanionConfig (companion_config's columns must
   * already be settled) and BEFORE anything reads the new per-session key live.
   */
  private migrateCompanionHomeToPerSession(): void {
    const raw = this.getMeta(COMPANION_HOME_KEY_LEGACY);
    if (!raw) return; // fresh install, or already migrated — nothing to do
    try {
      const rows = this.db.prepare("SELECT session_id FROM companion_config").all() as { session_id: string }[];
      const only = rows.length === 1 ? rows[0] : undefined;
      if (only) {
        const v = JSON.parse(raw) as { channel?: unknown; chatId?: unknown };
        if (v && typeof v.channel === "string" && typeof v.chatId === "string") {
          this.setMeta(COMPANION_HOME_KEY_PREFIX + only.session_id, JSON.stringify({ channel: v.channel, chatId: v.chatId }));
        }
      }
    } catch { /* corrupt legacy blob — nothing to carry forward, fall through to delete it */ }
    this.deleteMeta(COMPANION_HOME_KEY_LEGACY);
  }

  /**
   * Idempotent additive migration for `wakes` (route-aware wake engine) — ADD COLUMN any column added
   * after the table's initial ship missing from an existing DB (fresh installs already have them via
   * CREATE TABLE). Mirrors migrateCompanionConfig; the nullable `route` backfills every legacy wake row
   * to NULL, so an existing pending wake keeps firing via plain enqueueStdin exactly as before.
   */
  private migrateWakes(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(wakes)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(WAKE_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE wakes ADD COLUMN ${name} ${type}`);
    }
  }

  /**
   * Idempotent additive migration for `pending_gate_ops` (card e3e40167 — the "surfaced pending" marker
   * generalized into a queryable tombstone) — ADD COLUMN any column added after the table's initial ship
   * (card edc1ec12) missing from an existing DB (fresh installs already have them via CREATE TABLE). UNLIKE
   * `wakes`/`companion_messages` at the time THEIR migrations were introduced, `pending_gate_ops` is NOT a
   * brand-new table here — every DB opened since card edc1ec12 already has the 7-column shape, so skipping
   * this (relying on `CREATE TABLE IF NOT EXISTS` alone) would silently leave `state`/`surfaced_pending`/
   * `project_id` missing on any such DB. Mirrors migrateWakes/migrateCompanionMessages mechanically.
   */
  private migratePendingGateOps(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(pending_gate_ops)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(PENDING_GATE_OPS_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE pending_gate_ops ADD COLUMN ${name} ${type}`);
    }
  }

  /**
   * Idempotent additive migration for `companion_messages` (unified cross-channel chat, card 7d63e200) —
   * ADD COLUMN any column added after the table's initial ship missing from an existing DB (fresh installs
   * already have it via CREATE TABLE). Mirrors migrateWakes/migrateCompanionConfig.
   */
  private migrateCompanionMessages(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(companion_messages)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(COMPANION_MESSAGES_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE companion_messages ADD COLUMN ${name} ${type}`);
    }
    // Created HERE, after the conversation_seq column is guaranteed to exist — a legacy DB lacks it until
    // the ALTER above runs, and this index cannot live in SCHEMA (exec(SCHEMA) precedes migrations).
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_companion_messages_conversation ON companion_messages(session_id, conversation_seq)",
    );
  }

  /**
   * Idempotent additive DATA backfill for conversation history (card 85f62475) — runs AFTER
   * migrateCompanionMessages (so conversation_seq already exists + every legacy row already defaults to 1).
   * For every session with companion_messages rows but NO companion_conversations row yet, opens exactly one
   * OPEN conversation (seq=1, started_at = that session's earliest message, ended_at=NULL) so a pre-upgrade
   * session's history is immediately correct in the conversation list — not just once its next message lazily
   * opens one (currentConversationSeq below would otherwise do the same thing, just later and with
   * started_at=now instead of the true earliest-message time). Guard: only sessions missing a row are
   * touched, so re-running on a warm DB is a no-op; a session with zero companion_messages rows ever is left
   * alone (currentConversationSeq lazily opens conversation 1 for it on its first message).
   */
  private migrateCompanionConversations(): void {
    const missing = this.db.prepare(
      `SELECT m.session_id AS sessionId, MIN(m.created_at) AS startedAt
       FROM companion_messages m
       LEFT JOIN companion_conversations c ON c.session_id = m.session_id
       WHERE c.session_id IS NULL
       GROUP BY m.session_id`,
    ).all() as { sessionId: string; startedAt: string }[];
    const insert = this.db.prepare(
      "INSERT INTO companion_conversations (session_id, seq, started_at, ended_at) VALUES (?, 1, ?, NULL)",
    );
    for (const row of missing) insert.run(row.sessionId, row.startedAt);
  }

  /**
   * Idempotent additive migration for `orchestration_events.seq` (attention-push watermark fix, CR-caught —
   * see the column's doc in SCHEMA): ADD COLUMN seq (fresh installs already have it via SCHEMA — the ALTER
   * is skipped there), BACKFILL every pre-existing NULL row from its rowid (still monotonic and
   * never-reused AT THIS POINT — no delete has happened under the new `seq` regime yet, so rowid order IS
   * the correct historical seq order), then raise `orchestration_event_seq`'s AUTOINCREMENT high-water mark
   * to at least the backfilled max so the FIRST post-migration `nextEventSeq()` call returns a value
   * strictly greater than every existing row (never a collision/regression with pre-migration history).
   * Idempotent + cheap on a warm DB: the backfill only touches `seq IS NULL` rows (0 rows after the first
   * boot), and the counter-seed short-circuits entirely once the high-water mark is already at/above the
   * backfilled max — so a repeat boot never burns an extra sequence number.
   */
  private migrateOrchestrationEvents(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(orchestration_events)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!have.has("seq")) this.db.exec("ALTER TABLE orchestration_events ADD COLUMN seq INTEGER");
    this.db.exec("UPDATE orchestration_events SET seq = rowid WHERE seq IS NULL");
    const maxRow = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM orchestration_events").get() as { m: number };
    const maxSeq = maxRow.m;
    if (maxSeq === 0) return; // nothing to backfill (empty table) — the counter self-seeds on the first real append.
    const current = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_event_seq'").get() as { seq: number } | undefined;
    if (current && current.seq >= maxSeq) return; // already seeded at/above the backfilled max — idempotent no-op.
    this.db.transaction(() => {
      // A fresh AUTOINCREMENT table has NO sqlite_sequence row until its first INSERT — this dummy insert
      // creates one (n=1) so the UPDATE below has a row to raise; the row itself is discarded immediately
      // after (the counter table stays a tiny, effectively-empty single-purpose sequence source).
      this.db.prepare("INSERT INTO orchestration_event_seq DEFAULT VALUES").run();
      this.db.exec(`UPDATE sqlite_sequence SET seq = MAX(seq, ${maxSeq}) WHERE name = 'orchestration_event_seq'`);
      this.db.exec("DELETE FROM orchestration_event_seq");
    })();
  }

  /**
   * Idempotent additive migration for `questions` — the Requests-object generalization (card 695ebab0):
   * ADD COLUMN any of QUESTION_ADDED_COLUMNS missing from an existing DB (fresh installs already have
   * them via CREATE TABLE). The NOT NULL + constant DEFAULT 'decision' on `type` backfills every legacy
   * row (a pre-695ebab0 DB has ONLY ever inserted decision-shaped rows) to `type='decision'` in place —
   * BYTE-IDENTICAL semantics for every existing row: its options_json/recommendation/chosen_option/note
   * were always decision-shaped, so classifying it as 'decision' after the fact changes nothing about how
   * it reads or answers. Every other added column is nullable and stays NULL on a legacy row. Boot-tested
   * against a copy of a real pre-migration `~/.loom/loom.db` — see test/questions-type-migration.mjs.
   */
  private migrateQuestions(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(questions)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(QUESTION_ADDED_COLUMNS)) {
      if (name === "dismissed_at" && !have.has(name)) {
        // Card f549a0ae — every notice a human already opened before this column existed was, under the old
        // rule, "gone from the inbox"; carry that forward so an upgrade doesn't resurrect them. ONLY on the
        // run that adds the column (a later boot must never re-stamp a notice that was opened since), and in
        // the SAME transaction as the ALTER so a crash between the two cannot leave the column un-backfilled.
        this.db.transaction(() => {
          this.db.exec(`ALTER TABLE questions ADD COLUMN ${name} ${type}`);
          this.db.exec("UPDATE questions SET dismissed_at = read_at WHERE state = 'notice' AND read_at IS NOT NULL");
        })();
        continue;
      }
      if (!have.has(name)) this.db.exec(`ALTER TABLE questions ADD COLUMN ${name} ${type}`);
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_questions_task ON questions(task_id)");
    // Serves listStalePendingQuestions' scan (state='pending' AND escalated_at IS NULL AND created_at <=
    // ?) — mirrors idx_questions_task's own placement: escalated_at is a migration-ADDED column (see
    // QUESTION_ADDED_COLUMNS), so this index must live here, never in the base unconditional SCHEMA string
    // (a legacy DB's CREATE TABLE IF NOT EXISTS is a no-op there, and an index over a not-yet-added column
    // would throw "no such column: escalated_at").
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_questions_pending_unescalated ON questions(created_at) WHERE state = 'pending' AND escalated_at IS NULL",
    );
  }

  /**
   * Idempotent additive migration for `delivered_credentials` (card f44cc187): ADD COLUMN any of
   * DELIVERED_CREDENTIALS_ADDED_COLUMNS missing from an existing DB (fresh installs already have them via
   * CREATE TABLE). The one column added so far (`undeliverable_notified_at`) is nullable with no index or
   * constraint, so every existing row backfills to NULL in place — byte-identical read/write behavior for
   * every row that predates this card. Runs BEFORE migrateDeliveredCredentials() below purely for
   * readability (schema shape first, then data population) — the two migrations touch disjoint columns, so
   * their relative order has no functional effect on each other.
   */
  private migrateDeliveredCredentialsAddedColumns(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(delivered_credentials)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(DELIVERED_CREDENTIALS_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE delivered_credentials ADD COLUMN ${name} ${type}`);
    }
  }

  /**
   * One-time backfill for `delivered_credentials` (card af08f7e8): every row that satisfied the OLD
   * (pre-af08f7e8) `listCredentialSessionEnvSources` predicate — read directly off `questions` — is copied
   * into its own dedicated delivery record, so a credential already live in production keeps delivering
   * after this upgrade instead of silently going dark. That's a real regression this card's own triage
   * flagged, not a cosmetic gap: without this backfill, an upgrade would instantly stop injecting every
   * credential a project had already answered, with no error and no visible cause.
   *
   * Runs AFTER migrateQuestions() (needs provision_target/cancelled_at to exist on a legacy DB) and AFTER
   * exec(SCHEMA) (needs `delivered_credentials` to exist). Idempotent via a `source_question_id` presence
   * check rather than an app_meta one-shot marker — safe to run on every boot, and never duplicates a row
   * already backfilled OR one delivered normally through answerCredentialQuestion since this card shipped.
   * Boot-tested against a copy of a real pre-migration DB — see test/delivered-credentials-migration.mjs.
   */
  private migrateDeliveredCredentials(): void {
    const already = new Set(
      (this.db.prepare("SELECT source_question_id FROM delivered_credentials WHERE source_question_id IS NOT NULL").all() as Row[])
        .map((r) => r.source_question_id as string),
    );
    const candidates = (this.db.prepare(
      `SELECT id, project_id, credential_env_var, secret_blob, answered_at FROM questions
       WHERE type = 'credential' AND state IN ('answered', 'consumed')
         AND credential_env_var IS NOT NULL AND credential_env_var != ''
         AND secret_blob IS NOT NULL AND provision_target IS NULL AND cancelled_at IS NULL`,
    ).all() as Row[]).filter((r) => !already.has(r.id as string));
    if (candidates.length === 0) return;
    const insert = this.db.prepare(
      `INSERT INTO delivered_credentials (id, project_id, credential_env_var, secret_blob, source_question_id, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const run = this.db.transaction((rows: Row[]) => {
      for (const r of rows) {
        insert.run(randomUUID(), r.project_id, r.credential_env_var, r.secret_blob, r.id, (r.answered_at as string | null) ?? new Date().toISOString());
      }
    });
    run(candidates);
  }

  /**
   * Idempotent additive migration for `connections` — the OAuth2 phase (agent-tooling epic P5a): ADD
   * COLUMN any of CONNECTION_ADDED_COLUMNS missing from an existing DB (fresh installs already have them
   * via CREATE TABLE). Every added column is nullable/defaulted, so a pre-P5a row (api-key/bearer only,
   * since oauth2 didn't exist yet) backfills to NULL/0 in place — byte-identical read/write behavior for
   * every existing row. Boot-tested against a synthesized pre-migration `connections` shape — see
   * test/connections-oauth-migration.mjs (mirrors questions-type-migration.mjs's pattern).
   */
  private migrateConnections(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(connections)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(CONNECTION_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE connections ADD COLUMN ${name} ${type}`);
    }
  }

  /**
   * Card fafae623: ADD COLUMN `pass_env_json` to `capability_defs` for an existing DB (a fresh install
   * already has it via CREATE TABLE). Nullable-safe default `'[]'` — a pre-card row backfills to "no
   * extra allow-list keys", byte-identical to its prior (pre-launcher) behavior.
   */
  private migrateCapabilityDefs(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(capability_defs)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!have.has("pass_env_json")) {
      this.db.exec("ALTER TABLE capability_defs ADD COLUMN pass_env_json TEXT NOT NULL DEFAULT '[]'");
    }
  }

  /**
   * One-shot TABLE-REBUILD migration: make companion_bindings MULTI-CHANNEL by dropping the legacy
   * `session_id PRIMARY KEY` so a session may hold up to one binding PER channel (in-app + Telegram at
   * once). SQLite cannot drop a PRIMARY KEY via ALTER, so this copies rows into a PK-free table, drops the
   * old, and renames — losslessly. Runs AFTER exec(SCHEMA) (so a fresh DB already has the new PK-free
   * shape and this no-ops) and inside a transaction (a failure rolls back to the legacy schema).
   *
   * GUARD (idempotent): fires ONLY when the legacy PRIMARY KEY is still present — detected via
   * PRAGMA table_info, where the `pk` marker on `session_id` is >0 on the old schema and 0 once rebuilt.
   * After the rebuild the UNIQUE route index (channel, chat_id) — UNCHANGED, still one-session-per-route —
   * and the NEW UNIQUE (session_id, channel) upsert key are recreated (DROP TABLE dropped the originals).
   */
  private migrateCompanionBindings(): void {
    const cols = this.db.prepare("PRAGMA table_info(companion_bindings)").all() as { name: string; pk: number }[];
    const sessionCol = cols.find((c) => c.name === "session_id");
    if (!sessionCol || sessionCol.pk === 0) return; // table absent, or already rebuilt (PK-free) ⇒ no-op
    this.db.transaction(() => {
      this.db.exec(`CREATE TABLE companion_bindings_new (
        session_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'dm',
        created_at TEXT
      )`);
      // Copy every legacy row verbatim (old session_id PK ⇒ each session had exactly one binding, so the
      // new UNIQUE (session_id, channel) can never collide on the copy).
      this.db.exec(
        "INSERT INTO companion_bindings_new (session_id, channel, chat_id, scope, created_at) " +
          "SELECT session_id, channel, chat_id, scope, created_at FROM companion_bindings",
      );
      this.db.exec("DROP TABLE companion_bindings"); // drops the old table AND its indexes
      this.db.exec("ALTER TABLE companion_bindings_new RENAME TO companion_bindings");
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_companion_bindings_route ON companion_bindings(channel, chat_id)");
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_companion_bindings_session_channel ON companion_bindings(session_id, channel)");
    })();
  }

  /**
   * Idempotent additive migration for `companion_bindings` — ADD COLUMN any column in
   * COMPANION_BINDINGS_ADDED_COLUMNS missing from an existing DB (fresh installs already have it via
   * CREATE TABLE). Mirrors migrateCompanionConfig/migrateCompanionMessages. Runs AFTER
   * migrateCompanionBindings() above — that one-shot rebuild's own `CREATE TABLE companion_bindings_new`
   * predates this column, so a legacy DB still needs this pass even right after rebuilding.
   */
  private migrateCompanionBindingFlags(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(companion_bindings)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [name, type] of Object.entries(COMPANION_BINDINGS_ADDED_COLUMNS)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE companion_bindings ADD COLUMN ${name} ${type}`);
    }
  }

  /** Release the SQLite handle (used by hermetic tests to free the file before cleanup). */
  close(): void {
    this.db.close();
  }

  // --- projects ---
  /**
   * The project PICKER feed (GET /api/projects → the web project selector). EXCLUDES reserved/system
   * projects (the seeded "Loom Platform" home) as well as archived ones — a reserved project is a
   * Loom-internal admin scope, never an ordinary pick target. Admin/god-eye surfaces that must see the
   * platform home use listAllProjects(); Mission Control gets it for free via listAllSessions (which
   * JOINs the project name by id, with no reserved filter).
   */
  listProjects(): Project[] {
    return this.db.prepare("SELECT * FROM projects WHERE archived_at IS NULL AND reserved = 0 ORDER BY name")
      .all().map(toProject);
  }
  /**
   * INCLUSIVE list — every live project INCLUDING reserved/system ones (still excludes archived).
   * For admin/platform surfaces that legitimately need the platform home alongside ordinary projects;
   * the ordinary picker uses listProjects() (reserved excluded).
   */
  listAllProjects(): Project[] {
    return this.db.prepare("SELECT * FROM projects WHERE archived_at IS NULL ORDER BY name")
      .all().map(toProject);
  }
  /**
   * Soft-archived projects, newest-archived first — feeds the web "Archived projects" section (the
   * source for restore / permanent-delete). EXCLUDES reserved (a reserved project is never archivable,
   * so it can never appear here, but the filter keeps the contract explicit). Mirrors listArchivedSessions.
   */
  listArchivedProjects(): Project[] {
    return this.db.prepare("SELECT * FROM projects WHERE archived_at IS NOT NULL AND reserved = 0 ORDER BY archived_at DESC")
      .all().map(toProject);
  }
  /**
   * Every canonical repo path this daemon has EVER registered to a project — primary `repoPath` AND every
   * additional `repos[]` entry, across live, reserved, AND archived projects (card c0be9bf9). Deliberately
   * MORE inclusive than `index.ts`'s own `canonicalRepoPaths` (which excludes archived — that one answers
   * "what can a merge land on RIGHT NOW", a narrower question): a merge-quarantine latch for an archived
   * project's repo is still a REAL, once-legitimate quarantine, not noise, even though Loom will never
   * merge into it again — collapsing it into the "nobody owns this" orphan bucket would bury a latch a
   * human might still want to know about. Vault-only projects contribute nothing (no `repoPath`). Deduped.
   */
  listAllRegisteredRepoPaths(): string[] {
    const paths = new Set<string>();
    for (const project of [...this.listAllProjects(), ...this.listArchivedProjects()]) {
      for (const repoPath of [project.repoPath, ...project.repos.map((r) => r.path)]) {
        if (repoPath) paths.add(repoPath);
      }
    }
    return [...paths];
  }
  /**
   * Every registered code-repo path (primary `repoPath` + `repos[]`) owned by a project OTHER than
   * `excludeProjectId`, across live AND archived projects (an archived project's repo is still foreign
   * territory — consistent with the shared-vault seed's disqualifier). RESERVED/system homes are excluded:
   * their dirs are Loom-operational (inside LOOM_HOME), guarded separately. Feeds the cross-project
   * vaultPath containment check (`projects/foreign-repos.ts`). Deduped.
   */
  listForeignRepoPaths(excludeProjectId?: string): string[] {
    const paths = new Set<string>();
    for (const project of [...this.listAllProjects(), ...this.listArchivedProjects()]) {
      if (project.reserved || project.id === excludeProjectId) continue;
      for (const repoPath of [project.repoPath, ...project.repos.map((r) => r.path)]) {
        if (repoPath) paths.add(repoPath);
      }
    }
    return [...paths];
  }
  /**
   * Every non-empty `vaultPath` owned by a project OTHER than `excludeProjectId`, live AND archived,
   * reserved homes excluded (same population rules as {@link listForeignRepoPaths}). Feeds the symmetric
   * cross-project check: a repoPath/repos[] entry may not equal or contain another project's vault. Deduped.
   */
  listForeignVaultPaths(excludeProjectId?: string): string[] {
    const paths = new Set<string>();
    for (const project of [...this.listAllProjects(), ...this.listArchivedProjects()]) {
      if (project.reserved || project.id === excludeProjectId) continue;
      if (project.vaultPath) paths.add(project.vaultPath);
    }
    return [...paths];
  }
  /** True iff ANY reserved/system project exists (name-agnostic). Prefer the NAME-SCOPED checks below as
   * the per-home idempotency gate now that more than one reserved home can coexist (see below). */
  hasReservedProject(): boolean {
    return !!this.db.prepare("SELECT 1 FROM projects WHERE reserved = 1 LIMIT 1").get();
  }
  /**
   * The LIVE reserved/system project with this exact name, if present. The NAME-SCOPED home resolver:
   * once Loom seeds more than one reserved home (the dev-only "Loom Platform" AND the ungated setup
   * home "Platform"), a bare `listAllProjects().find(p => p.reserved)` is ambiguous — it returns
   * whichever reserved home sorts first by name, mis-targeting home lookups. Reader sites (the
   * /api/platform/home + /api/setup/home discovery routes, platformEscalate, auditFileFinding) resolve by
   * THIS, keyed to the home's own name. EXCLUDES archived (archived_at IS NULL) — mirroring the
   * listAllProjects()-based lookups it replaces, so an (impossible-in-prod) archived reserved home is
   * never returned/targeted. For the seed idempotency gate use hasReservedProjectNamed (archive-agnostic),
   * or getReservedProjectByNameIncludingArchived when the archived ROW itself is needed.
   */
  getReservedProjectByName(name: string): Project | undefined {
    const r = this.db.prepare("SELECT * FROM projects WHERE reserved = 1 AND name = ? AND archived_at IS NULL").get(name) as Row | undefined;
    return r ? toProject(r) : undefined;
  }
  /** True iff a reserved/system project with this exact name exists — the per-home idempotency gate. */
  hasReservedProjectNamed(name: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM projects WHERE reserved = 1 AND name = ? LIMIT 1").get(name);
  }
  /**
   * The archive-agnostic twin of {@link getReservedProjectByName} (card a47dd144 round 2): returns the
   * reserved project with this exact name REGARDLESS of archive state, matching
   * `hasReservedProjectNamed`'s own archive-agnostic contract rather than the live-only one. Needed by
   * `resolveReservedHomeByMarker`'s name-match fallback — using the live-only getter there regressed the
   * old (pre-marker) never-clobber behavior: an archived legacy home would be invisible to the fallback,
   * so a seeder would mint a brand-new live home beside it instead of treating the archived one as
   * already-seeded. Prefers a live row over an archived one if (impossible-in-prod) both exist under the
   * same name.
   */
  getReservedProjectByNameIncludingArchived(name: string): Project | undefined {
    const r = this.db.prepare(
      "SELECT * FROM projects WHERE reserved = 1 AND name = ? ORDER BY (archived_at IS NULL) DESC, created_at DESC LIMIT 1",
    ).get(name) as Row | undefined;
    return r ? toProject(r) : undefined;
  }
  getProject(id: string): Project | undefined {
    const r = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Row | undefined;
    return r ? toProject(r) : undefined;
  }
  /**
   * @decision 3a5c5d4a (round 6, M-2) — the INSERT and the pin loop run inside ONE transaction (the
   * synchronous `resolveTrustedToplevel` walk makes this safe) — a throw partway through used to leave
   * the project row committed but the pin state only partly updated, the same dead end M-1 was about.
   */
  insertProject(p: Project): void {
    // @decision 3a5c5d4a (round 6) — refuse the WHOLE insert, before any write, on a pin conflict.
    const repoCandidates: Array<[string, string]> = [["primary", p.repoPath], ...(p.repos ?? []).map((r): [string, string] => [r.key, r.path])];
    this.assertNoCommondirPinConflicts(p.id, repoCandidates.map(([repoKey, repoPath]) => ({ repoKey, repoPath })));
    this.runInTransaction(() => {
      this.db.prepare(
        `INSERT INTO projects (id,name,repo_path,vault_path,config_json,created_at,archived_at,reserved,reference_repos,no_gate_by_design,deny_globs,repos,vault_only)
         VALUES (@id,@name,@repoPath,@vaultPath,@config,@createdAt,@archivedAt,@reserved,@referenceRepos,@noGateByDesign,@denyGlobs,@repos,@vaultOnly)`,
      ).run({
        ...p,
        config: JSON.stringify(p.config),
        archivedAt: p.archivedAt,
        reserved: p.reserved ? 1 : 0,
        referenceRepos: JSON.stringify(p.referenceRepos ?? []),
        noGateByDesign: p.noGateByDesign ? 1 : 0,
        denyGlobs: JSON.stringify(p.denyGlobs ?? ["mockups/**"]),
        repos: JSON.stringify(p.repos ?? []),
        vaultOnly: p.vaultOnly ? 1 : 0,
      });
      // @decision 3a5c5d4a (round 5) — pin every repoKey's toplevel at BIND time, before any worker can
      // exist for this brand-new project. Best-effort: a path that isn't a real git repo (vault-only, or a
      // walk failure) simply stays unpinned, which is fail-closed downstream, never fail-open.
      for (const [repoKey, repoPath] of repoCandidates) {
        this.pinCommondirTrust(p.id, repoKey, repoPath, "bind");
      }
    });
  }
  /**
   * PUBLIC pre-flight: for every (repoKey, repoPath) candidate, does an existing commondir-trust pin at
   * that literal path belong to a DIFFERENT (projectId, repoKey), and if so, does a live walk from it
   * still confirm the SAME toplevel? Returns the FIRST conflict found (never throws) — so a caller whose
   * own write is preceded by a host-mutating step (e.g. `bootstrapProjectDir`) can refuse BEFORE that step
   * runs, never leaving a stray directory behind a refused create.
   * @decision 3a5c5d4a (round 6) — never silently overwrite a pin another project holds; a mismatched or
   * unconfirmable walk refuses the WHOLE bind, naming the way out, rather than laundering a path
   * collision into whichever bind/rebind runs last.
   */
  checkCommondirPinConflicts(projectId: string, candidates: Array<{ repoKey: string; repoPath: string }>): { ok: true } | { ok: false; error: string } {
    const caseFold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
    for (const { repoKey, repoPath } of candidates) {
      const existing = this.getCommondirTrustPin(repoPath);
      if (!existing) continue;
      if (existing.projectId === projectId && existing.repoKey === repoKey) continue;
      const walk = resolveTrustedToplevel(repoPath);
      if (walk.ok && caseFold(walk.toplevel) === caseFold(existing.toplevel)) continue;
      return {
        ok: false,
        error: `cannot bind repoKey "${repoKey}" to ${repoPath}: this path is already pinned to project ${existing.projectId} ` +
          `(repoKey "${existing.repoKey}", toplevel ${existing.toplevel}), and ` +
          (walk.ok
            ? `a live walk from here resolves to a DIFFERENT toplevel (${walk.toplevel})`
            : `a live walk from here failed to confirm it (${walk.reason})`) +
          ` — refusing to silently overwrite another project's commondir-trust pin. To proceed, delete ` +
          `or rebind project ${existing.projectId} away from this path first (restore it from the ` +
          `archive first if it is archived).`,
      };
    }
    return { ok: true };
  }
  /** Throwing twin of {@link checkCommondirPinConflicts} — used internally by `insertProject`/
   *  `updateProject`, which must refuse the WHOLE write before anything is persisted. A caller preceded by
   *  its own host-mutating step should call the non-throwing public method FIRST instead (see its doc). */
  private assertNoCommondirPinConflicts(projectId: string, candidates: Array<{ repoKey: string; repoPath: string }>): void {
    const check = this.checkCommondirPinConflicts(projectId, candidates);
    if (!check.ok) throw new CommondirPinConflictError(check.error);
  }
  /**
   * fs-only, best-effort: walks `repoPath` via {@link resolveTrustedToplevel} and, on success, records
   * the result as THIS (project, repoKey)'s durable commondir-trust pin — plus a small per-(project,
   * repoKey) index entry so a later rebind/delete can find and retire it without a full-table scan. A
   * walk failure (not a real git repo, or any other unresolvable shape) leaves the path unpinned — the
   * caller is never told to retry; every consumer of a missing pin already fails closed.
   * @decision 3a5c5d4a (round 6) — a pin already owned by a DIFFERENT (project, repoKey) is left
   * COMPLETELY untouched (ownership included); only this caller's own index entry is written, so a later
   * rebind/delete of (projectId, repoKey) can retire its own reference without touching the real owner's pin.
   * @decision 3a5c5d4a (round 6, M-1b) — a walk FAILURE also clears THIS (projectId, repoKey)'s own index
   * entry — a REBIND's OLD, no-longer-current value left dangling there is what let a handoff be granted
   * to a project that had actually moved away (M-1).
   * @decision a8bc0404 (Code Review M2) — `resolvedToplevel`, when passed, is used DIRECTLY, never
   * re-walked: a second, independent walk could diverge from a caller's own prior walk under a genuine
   * TOCTOU race, silently no-op'ing the write while that caller still reports the FIRST walk's value.
   * @decision a8bc0404 (round 3, cross-owner race) — returns whether the REAL pin row was actually
   * written (`false` on a walk failure, or when a DIFFERENT (project, repoKey) already owns it) — a
   * caller that needs to know whether ITS pin changed (`repinCommondirTrust`) must check this.
   */
  private pinCommondirTrust(projectId: string, repoKey: string, repoPath: string, source: CommondirTrustPin["source"], resolvedToplevel?: string): boolean {
    let toplevelValue: string | undefined = resolvedToplevel;
    if (toplevelValue === undefined) {
      const walk = resolveTrustedToplevel(repoPath);
      toplevelValue = walk.ok ? walk.toplevel : undefined;
    }
    if (toplevelValue === undefined) {
      this.deleteMeta(commondirTrustPinIndexKey(projectId, repoKey));
      return false;
    }
    const existing = this.getCommondirTrustPin(repoPath);
    const ownedByCaller = !existing || (existing.projectId === projectId && existing.repoKey === repoKey);
    if (ownedByCaller) {
      const pin: CommondirTrustPin = { toplevel: toplevelValue, pinnedAt: new Date().toISOString(), source, projectId, repoKey };
      this.setMeta(commondirTrustPinKey(repoPath), JSON.stringify(pin));
    }
    this.setMeta(commondirTrustPinIndexKey(projectId, repoKey), repoPath);
    return ownedByCaller;
  }
  /** The project's OWN current configured path for `repoKey`, read from the LIVE `projects` table (live
   *  OR archived — {@link getProject} filters neither) — never from the (possibly stale) index. Returns
   *  `undefined` when the project no longer exists at all, or no longer configures this exact repoKey. */
  private currentRepoPathForKey(projectId: string, repoKey: string): string | undefined {
    const project = this.getProject(projectId);
    if (!project) return undefined;
    if (repoKey === "primary") return project.repoPath;
    return project.repos.find((r) => r.key === repoKey)?.path;
  }
  /**
   * Reverse lookup (round 6, B-1): find another (project, repoKey) INDEX entry — excluding the one
   * retiring — whose literal path matches `repoPath`. The HANDOFF candidate when the CURRENT pin owner is
   * retiring. A full scan over the small `commondir-trust-pin-index:` namespace; bind/rebind/delete are
   * rare admin operations, never a hot path. `opts.excludeWholeProject` additionally excludes every OTHER
   * repoKey of `excludeProjectId` too (deleteProject's own call: the whole project is going away, so none
   * of its own repoKeys are ever valid survivors — unlike an ordinary rebind, where a DIFFERENT repoKey of
   * the SAME project legitimately IS one, see the S-1 swap test).
   * @decision 3a5c5d4a (round 6, M-1a) — a candidate row is trusted ONLY after validating it against the
   * LIVE `projects` table ({@link currentRepoPathForKey}); a row that fails is skipped AND deleted here,
   * never handed a pin.
   */
  private findOtherCommondirPinHolder(repoPath: string, excludeProjectId: string, excludeRepoKey: string, opts?: { excludeWholeProject?: boolean }): { projectId: string; repoKey: string } | null {
    const target = literalRepoPathKey(repoPath);
    const prefix = "commondir-trust-pin-index:";
    for (const row of this.listMetaByPrefix(prefix)) {
      const rest = row.key.slice(prefix.length);
      const sep = rest.lastIndexOf(":");
      if (sep < 0) continue;
      const rowProjectId = rest.slice(0, sep);
      const rowRepoKey = rest.slice(sep + 1);
      if (rowProjectId === excludeProjectId && (opts?.excludeWholeProject || rowRepoKey === excludeRepoKey)) continue;
      if (literalRepoPathKey(row.value) !== target) continue;
      const currentPath = this.currentRepoPathForKey(rowProjectId, rowRepoKey);
      if (currentPath === undefined || literalRepoPathKey(currentPath) !== target) {
        this.deleteMeta(row.key); // stale — never a valid handoff target; clean it up while we're here
        continue;
      }
      return { projectId: rowProjectId, repoKey: rowRepoKey };
    }
    return null;
  }
  /**
   * Retire the pin at `repoPath` ONLY when THIS (projectId, repoKey) is its CURRENTLY RECORDED owner — and
   * when it is, HAND OFF the pin (same toplevel/pinnedAt/source — no fresh walk, no TOFU window) to
   * another surviving index entry naming the same literal path, rather than deleting it, if one exists.
   * Files a durable `commondir_trust_pinned` event either way (handoff or genuine loss), so this is
   * auditable at the moment it happens, not only discoverable later via the boot backfill.
   * @decision 3a5c5d4a (round 6, B-1) — a benign shared bind leaves the FIRST owner holding the pin and a
   * sibling with only an index entry; retiring it outright (never handing off) left the still-bound
   * sibling unpinned, fail-closed until the next boot's TOFU backfill.
   */
  private unpinCommondirTrustIfOwned(projectId: string, repoKey: string, repoPath: string, opts?: { excludeWholeProject?: boolean }): void {
    const pin = this.getCommondirTrustPin(repoPath);
    if (!pin || pin.projectId !== projectId || pin.repoKey !== repoKey) return;
    const holder = this.findOtherCommondirPinHolder(repoPath, projectId, repoKey, opts);
    if (holder) {
      const handedOff: CommondirTrustPin = { ...pin, projectId: holder.projectId, repoKey: holder.repoKey };
      this.setMeta(commondirTrustPinKey(repoPath), JSON.stringify(handedOff));
      this.appendEvent({
        id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "commondir_trust_pinned",
        detail: { event: "handoff", repoPath, toplevel: pin.toplevel, from: { projectId, repoKey }, to: { projectId: holder.projectId, repoKey: holder.repoKey } },
      });
      return;
    }
    this.deleteMeta(commondirTrustPinKey(repoPath));
    this.appendEvent({
      id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "commondir_trust_pinned",
      detail: { event: "lost", repoPath, toplevel: pin.toplevel, from: { projectId, repoKey } },
    });
  }
  /** Read-only lookup by the LITERAL `repoPath` string — the resolver `index.ts` registers with
   *  `git/bounded.ts`'s `registerCommondirTrustPinLookup` at boot. Never walks the filesystem itself. */
  getCommondirTrustPin(repoPath: string): CommondirTrustPin | null {
    const raw = this.getMeta(commondirTrustPinKey(repoPath));
    if (raw === undefined) return null;
    try { return JSON.parse(raw) as CommondirTrustPin; } catch { return null; }
  }
  /** Card 65d35189 — the worktree identity record for `pathKey` (already normalized by the caller), or null. */
  getWorktreeIdentity(pathKey: string): WorktreeIdentityRecord | null {
    const r = this.db.prepare("SELECT admin_entry, root_dev, root_ino, git_ino, entry_ino, recorded_at, source FROM worktree_identity WHERE path_key = ?").get(pathKey) as
      { admin_entry: string; root_dev: string; root_ino: string; git_ino: string; entry_ino: string; recorded_at: string; source: string } | undefined;
    if (!r) return null;
    return { adminEntryName: r.admin_entry, rootDev: r.root_dev, rootIno: r.root_ino, gitFileIno: r.git_ino, entryIno: r.entry_ino, recordedAt: r.recorded_at, source: r.source as WorktreeIdentityRecord["source"] };
  }
  /** Card 65d35189 — create-or-OVERWRITE the identity record for `pathKey`. */
  putWorktreeIdentity(pathKey: string, rec: WorktreeIdentityRecord): void {
    this.db.prepare(
      "INSERT INTO worktree_identity (path_key, admin_entry, root_dev, root_ino, git_ino, entry_ino, recorded_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(path_key) DO UPDATE SET admin_entry = excluded.admin_entry, root_dev = excluded.root_dev, root_ino = excluded.root_ino, git_ino = excluded.git_ino, entry_ino = excluded.entry_ino, recorded_at = excluded.recorded_at, source = excluded.source",
    ).run(pathKey, rec.adminEntryName, rec.rootDev, rec.rootIno, rec.gitFileIno, rec.entryIno, rec.recordedAt, rec.source);
  }
  /** Card 65d35189 — drop the identity record for `pathKey` (every worktree removal). Idempotent. */
  deleteWorktreeIdentity(pathKey: string): void {
    this.db.prepare("DELETE FROM worktree_identity WHERE path_key = ?").run(pathKey);
  }
  /** Card 65d35189 — every distinct non-null worker worktree path on a session row, with its project and repoKey (boot backfill input). */
  listSessionWorktreePaths(): Array<{ worktreePath: string; projectId: string; repoKey: string | null }> {
    return (this.db.prepare("SELECT DISTINCT worktree_path, project_id, repo_key FROM sessions WHERE worktree_path IS NOT NULL AND worktree_path != ''").all() as
      Array<{ worktree_path: string; project_id: string; repo_key: string | null }>)
      .map((r) => ({ worktreePath: r.worktree_path, projectId: r.project_id, repoKey: r.repo_key }));
  }
  /**
   * HUMAN-ONLY: refresh THIS (project, repoKey)'s own commondir-trust pin from a fresh live walk of
   * `repoPath` — the only way to refresh an EXISTING pin (a same-path `updateProject` is a no-op; the boot
   * backfill skips anything already pinned). Reuses {@link checkCommondirPinConflicts} for ownership —
   * never crosses a DIFFERENT (project, repoKey)'s pin. `expectedToplevel` must match a fresh live walk or
   * this refuses (TOCTOU guard); `alsoAffects` discloses every OTHER (project, repoKey) sharing this path.
   * @decision a8bc0404 — never skip the expectedToplevel check or write without it matching live; never
   * overwrite a pin owned by a different (project, repoKey) without going through checkCommondirPinConflicts.
   */
  repinCommondirTrust(
    projectId: string, repoKey: string, repoPath: string, expectedToplevel: string,
  ): { ok: true; changed: boolean; oldToplevel: string | null; newToplevel: string; alsoAffects: Array<{ projectId: string; repoKey: string }> }
   | { ok: false; kind: "conflict" | "walk-failed" | "expected-mismatch"; error: string } {
    const caseFold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
    const conflict = this.checkCommondirPinConflicts(projectId, [{ repoKey, repoPath }]);
    if (!conflict.ok) {
      // @decision a8bc0404 (Code Review m4) — checkCommondirPinConflicts' own error names the bind/
      // rebind remedy ("delete or rebind X away"), wrong for a REPIN attempt — name the real owner and
      // the actual remedy (repin via THEIR project id) instead of reusing that text.
      const existingPin = this.getCommondirTrustPin(repoPath);
      const error = existingPin
        ? `cannot re-pin repoKey "${repoKey}" at "${repoPath}" from project ${projectId}: this path's commondir-trust pin is owned by a DIFFERENT project (${existingPin.projectId}, repoKey "${existingPin.repoKey}") and a live walk does not confirm it belongs to ${projectId} instead — ask that project's owner, or call this SAME route with projectId=${existingPin.projectId}, to re-pin it.`
        : conflict.error; // defensive: checkCommondirPinConflicts only ever fails when a different-owner pin exists
      return { ok: false, kind: "conflict", error };
    }
    const walk = resolveTrustedToplevel(repoPath);
    if (!walk.ok) return { ok: false, kind: "walk-failed", error: `cannot re-pin repoKey "${repoKey}" at "${repoPath}": ${walk.reason}` };
    if (caseFold(walk.toplevel) !== caseFold(expectedToplevel)) {
      console.warn(`[db] commondir-trust-pin repin refused (expected-mismatch): project=${projectId} repoKey=${repoKey} repoPath=${repoPath} expected=${expectedToplevel} live=${walk.toplevel}`);
      return {
        ok: false, kind: "expected-mismatch",
        error: `cannot re-pin repoKey "${repoKey}" at "${repoPath}": the live toplevel right now is "${walk.toplevel}", which does not match the expectedToplevel "${expectedToplevel}" passed in — refusing rather than trusting whatever may have changed between when you read the refusal and now; re-check and pass the CURRENT live toplevel if this is still the right path.`,
      };
    }
    const oldToplevel = this.getCommondirTrustPin(repoPath)?.toplevel ?? null;
    // A2: every OTHER index entry naming this literal path shares the trust anchor this write is about to
    // change — collected BEFORE the write (keyed off the index, independent of the pin row itself).
    const alsoAffects = this.listOtherCommondirPinIndexHolders(repoPath, projectId, repoKey);
    // @decision a8bc0404 (Code Review m5) — a benign no-op (the pin already matches live) is never
    // audited as a real repin: no write, no event, just an honest `changed:false`.
    if (oldToplevel !== null && caseFold(oldToplevel) === caseFold(walk.toplevel)) {
      return { ok: true, changed: false, oldToplevel, newToplevel: walk.toplevel, alsoAffects };
    }
    // Code Review M2 — pass THIS walk's own result straight through; pinCommondirTrust must never re-walk.
    const wrote = this.pinCommondirTrust(projectId, repoKey, repoPath, "human-repin", walk.toplevel);
    // @decision a8bc0404 (round 3, cross-owner race) — the pre-flight check above can go stale between
    // it and this write; honor pinCommondirTrust's own return — a skipped write is never changed:true.
    if (!wrote) {
      return {
        ok: false, kind: "conflict",
        error: `cannot re-pin repoKey "${repoKey}" at "${repoPath}": a DIFFERENT project claimed ownership of this pin between the conflict check above and this write (a race) — re-check who owns it now and try again.`,
      };
    }
    this.appendEvent({
      id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "commondir_trust_pinned",
      detail: { event: "human-repin", projectId, repoKey, repoPath, oldToplevel, newToplevel: walk.toplevel, alsoAffects },
    });
    return { ok: true, changed: true, oldToplevel, newToplevel: walk.toplevel, alsoAffects };
  }
  /**
   * ALL other (project, repoKey) index entries whose own value is this literal path, for DISCLOSURE on a
   * human re-pin — never a trust decision, unlike {@link findOtherCommondirPinHolder} (ONE handoff
   * candidate). Mirrors that method's own live-validate-and-clean-stale-rows shape, collecting every match.
   */
  private listOtherCommondirPinIndexHolders(repoPath: string, excludeProjectId: string, excludeRepoKey: string): Array<{ projectId: string; repoKey: string }> {
    const target = literalRepoPathKey(repoPath);
    const prefix = "commondir-trust-pin-index:";
    const out: Array<{ projectId: string; repoKey: string }> = [];
    for (const row of this.listMetaByPrefix(prefix)) {
      const rest = row.key.slice(prefix.length);
      const sep = rest.lastIndexOf(":");
      if (sep < 0) continue;
      const rowProjectId = rest.slice(0, sep);
      const rowRepoKey = rest.slice(sep + 1);
      if (rowProjectId === excludeProjectId && rowRepoKey === excludeRepoKey) continue;
      if (literalRepoPathKey(row.value) !== target) continue;
      const currentPath = this.currentRepoPathForKey(rowProjectId, rowRepoKey);
      if (currentPath === undefined || literalRepoPathKey(currentPath) !== target) {
        this.deleteMeta(row.key); // stale — mirrors findOtherCommondirPinHolder's own M-1a cleanup
        continue;
      }
      out.push({ projectId: rowProjectId, repoKey: rowRepoKey });
    }
    return out;
  }
  /**
   * A one-time (idempotent — safe to call every boot) pass over every project's own `repoPath` + `repos[]`
   * entry, pinning any (project, repoKey) that has no pin yet. Trust-on-first-use for a binding that
   * predates this feature: the walk at THIS boot cannot prove the repo was untouched by a worker before
   * now, so a non-empty result ALWAYS files one `commondir_trust_pinned` durable event itself (never left
   * to the caller to remember) — named a residual there and in `docs/decisions/3a5c5d4a`'s round-5 section.
   * @decision 3a5c5d4a (round 6) — `hadPinBefore`/`rePinnedCount` flag a re-pin whose INDEX entry already
   * existed with no matching active pin (a lost pin, never a genuine first-time TOFU) — still ONE event
   * per pass.
   * @decision 3a5c5d4a (round 6, M-1c) — `hadPinBefore` compares the index entry's own VALUE against
   * THIS `repoPath` (via `literalRepoPathKey`), not merely whether the KEY exists — a key can exist while
   * pointing at a DIFFERENT (stale) path, which must never be miscounted as a re-pin of this one.
   */
  backfillCommondirTrustPins(): { backfilled: number; pins: Array<{ projectId: string; repoKey: string; hadPinBefore: boolean }> } {
    const pins: Array<{ projectId: string; repoKey: string; hadPinBefore: boolean }> = [];
    for (const project of [...this.listAllProjects(), ...this.listArchivedProjects()]) {
      for (const [repoKey, repoPath] of [["primary", project.repoPath] as [string, string], ...project.repos.map((r): [string, string] => [r.key, r.path])]) {
        if (this.getCommondirTrustPin(repoPath)) continue; // already pinned (bind/rebind, or an earlier boot's backfill) — nothing to do
        const indexValue = this.getMeta(commondirTrustPinIndexKey(project.id, repoKey));
        const hadPinBefore = indexValue !== undefined && literalRepoPathKey(indexValue) === literalRepoPathKey(repoPath);
        const before = this.getMeta(commondirTrustPinKey(repoPath));
        this.pinCommondirTrust(project.id, repoKey, repoPath, "boot-backfill");
        if (this.getMeta(commondirTrustPinKey(repoPath)) !== before) pins.push({ projectId: project.id, repoKey, hadPinBefore });
      }
    }
    if (pins.length > 0) {
      this.appendEvent({
        id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "",
        kind: "commondir_trust_pinned", detail: { count: pins.length, pins, rePinnedCount: pins.filter((p) => p.hadPinBefore).length },
      });
    }
    return { backfilled: pins.length, pins };
  }
  /**
   * Partial STRUCTURAL edit of a project. Deliberately does NOT touch config (see setProjectConfig).
   * ⛔ TRUST BOUNDARY: `repoPath` (card f4888775 for `referenceRepos`), `noGateByDesign` (card 58b0bb60),
   * `denyGlobs` (card d5d3bdc9), and `repos` (host-RCE via each entry's own `gateCommand`, epic 49136451)
   * are editable ONLY via elevated platform MCP / human-only REST — NEVER exposed on any agent-facing
   * surface (loom-setup / loom-orchestration). Do not add an agent MCP path for any of these five fields.
   * `vaultOnly` (card b98957e9) is NEVER a caller-supplied request field at all — it is computed
   * server-side, only by the two `repoPath`-rebind call sites, as a side effect of that same write; it
   * only ever carries `false` here (clearing a now-diverged pairing), never `true`.
   */
  updateProject(id: string, patch: { name?: string; vaultPath?: string; repoPath?: string; referenceRepos?: string[]; noGateByDesign?: boolean; denyGlobs?: string[]; repos?: RepoRegistryEntry[]; vaultOnly?: boolean }): void {
    const cols: Record<string, unknown> = {
      name: patch.name, vault_path: patch.vaultPath, repo_path: patch.repoPath,
      reference_repos: patch.referenceRepos === undefined ? undefined : JSON.stringify(patch.referenceRepos),
      no_gate_by_design: patch.noGateByDesign === undefined ? undefined : (patch.noGateByDesign ? 1 : 0),
      deny_globs: patch.denyGlobs === undefined ? undefined : JSON.stringify(patch.denyGlobs),
      repos: patch.repos === undefined ? undefined : JSON.stringify(patch.repos),
      // Card b98957e9: callers only ever pass `vaultOnly:false` here — a repoPath/vaultPath rebind that
      // made a previously-vault-only project's pair diverge (see checkVaultRepoTripleContainment's
      // callers in gateway/server.ts + mcp/platform.ts). Write-once otherwise: `undefined` leaves the
      // stored fact untouched, exactly like every other field here.
      vault_only: patch.vaultOnly === undefined ? undefined : (patch.vaultOnly ? 1 : 0),
    };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const before = patch.repoPath !== undefined || patch.repos !== undefined ? this.getProject(id) : undefined;
    // @decision 3a5c5d4a (round 6) — refuse the WHOLE update, before the UPDATE SQL runs, on a pin
    // conflict — never a half-applied patch.
    if (before) this.assertNoCommondirPinConflictsForRepoChange(id, before, patch);
    const set = names.map((c) => `${c} = ?`).join(", ");
    // @decision 3a5c5d4a (round 6, M-2) — the UPDATE and resetMainlineBaselinesForRepoChange's pin/unpin
    // passes run inside ONE transaction — see insertProject's own M-2 note for why.
    this.runInTransaction(() => {
      this.db.prepare(`UPDATE projects SET ${set} WHERE id = ?`).run(...names.map((c) => cols[c]), id);
      if (patch.name !== undefined) this.notifyQuestionsIfProjectHasQuestions(id); // the inbox row JOINs the project name
      if (before) this.resetMainlineBaselinesForRepoChange(id, before, patch);
    });
  }
  /** The shared (oldPaths, newPaths) map construction `assertNoCommondirPinConflictsForRepoChange` and
   *  `resetMainlineBaselinesForRepoChange` both key off of, so the two can never enumerate a different
   *  set of repoKeys for the SAME patch. */
  private repoPathMaps(before: Project, patch: { repoPath?: string; repos?: RepoRegistryEntry[] }): { oldPaths: Map<string, string>; newPaths: Map<string, string> } {
    return {
      oldPaths: new Map<string, string>([["primary", before.repoPath], ...before.repos.map((r): [string, string] => [r.key, r.path])]),
      newPaths: new Map<string, string>([["primary", patch.repoPath ?? before.repoPath], ...(patch.repos ?? before.repos).map((r): [string, string] => [r.key, r.path])]),
    };
  }
  /**
   * The pre-write half of the overwrite guard: for every repoKey whose path is NEW or genuinely CHANGING
   * in this patch, refuse (via the shared {@link checkCommondirPinConflicts}) before the caller's UPDATE
   * SQL runs.
   * @decision 3a5c5d4a (round 6) — enumerates the SAME maps resetMainlineBaselinesForRepoChange consumes
   * afterward (via repoPathMaps), so the two can never disagree on which repoKeys are changing.
   */
  private assertNoCommondirPinConflictsForRepoChange(id: string, before: Project, patch: { repoPath?: string; repos?: RepoRegistryEntry[] }): void {
    const { oldPaths, newPaths } = this.repoPathMaps(before, patch);
    const candidates: Array<{ repoKey: string; repoPath: string }> = [];
    for (const [repoKey, to] of newPaths) {
      if (!oldPaths.has(repoKey)) { candidates.push({ repoKey, repoPath: to }); continue; }
      const from = oldPaths.get(repoKey)!;
      const pathChanged = !from || !to ? from !== to : literalRepoPathKey(from) !== literalRepoPathKey(to);
      if (pathChanged) candidates.push({ repoKey, repoPath: to });
    }
    this.assertNoCommondirPinConflicts(id, candidates);
  }
  /**
   * @decision 4fa36502 — a repo REBIND/REPATH resets that (project, repoKey)'s mainline watermark + boot-alert marker through THIS one helper (the chokepoint `updateProject` reaches from every `repoPath`/`repos` writer: platform `project_update`, REST PATCH incl. registry repaths). Only a real path change resets (a no-op rebind keeps W, or a raw move could be laundered); it files a `mainline_moved_outside_loom` event (`source:"rebind"`) naming from → to so a wiped baseline is auditable: low, or HIGH carrying the marker when it drops an UNDELIVERED boot alert.
   * @decision 3a5c5d4a (round 6, S-1) — two FULL PASSES (pin every new/changed target, THEN retire every
   * old/changed source), never interleaved per repoKey — an intra-project path SWAP needs every index
   * entry current before any handoff reverse-lookup runs.
   */
  private resetMainlineBaselinesForRepoChange(id: string, before: Project, patch: { repoPath?: string; repos?: RepoRegistryEntry[] }): void {
    const { oldPaths, newPaths } = this.repoPathMaps(before, patch);
    const changedTo = (from: string | undefined, to: string | undefined): boolean =>
      !(to !== undefined && (!from || !to ? from === to : literalRepoPathKey(from) === literalRepoPathKey(to)));
    // PASS 1 — pin every NEW/changed target first (new repoKeys, and existing ones whose path changed).
    for (const [repoKey, to] of newPaths) {
      const isNew = !oldPaths.has(repoKey);
      if (isNew) { this.pinCommondirTrust(id, repoKey, to, "bind"); continue; }
      if (changedTo(oldPaths.get(repoKey), to)) this.pinCommondirTrust(id, repoKey, to, "rebind");
    }
    // PASS 2 — retire every OLD/changed source (owner-check + handoff) and reset the mainline watermark.
    for (const [repoKey, from] of oldPaths) {
      const to = newPaths.get(repoKey);
      const pathChanged = changedTo(from, to);
      // @decision 3a5c5d4a (round 6) — retire the OLD path's pin only if we still own it (owner-check +
      // handoff, never a silent delete of a sibling's pin); when the repoKey is REMOVED outright, also
      // drop our own now-dangling index entry (pass 1 had no fresh `to` to overwrite it with).
      if (pathChanged) {
        this.unpinCommondirTrustIfOwned(id, repoKey, from);
        if (to === undefined) this.deleteMeta(commondirTrustPinIndexKey(id, repoKey));
      }
      if (!pathChanged) continue;
      // @decision c13666c6 round 3 — a rebind invalidates this scope's branch-gone ledger rows/boundary
      // too (ancestry in the OLD repo), cleared UNCONDITIONALLY here, never gated on W/marker existing.
      this.db.prepare("DELETE FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ?").run(id, repoKey);
      // @decision e8d4fdc3 — the separate, trust-walk-inert batch ledger shares this table's own
      // per-(project,repoKey) invalidation posture: a rebind means stale ancestry in the OLD repo.
      this.db.prepare("DELETE FROM batch_landed_worker_tips WHERE project_id = ? AND repo_key = ?").run(id, repoKey);
      this.deleteMeta(goneBranchLedgerBoundaryKey(id, repoKey));
      // Card 1d9674c9 — same UNCONDITIONAL posture as the two deletes just above, never gated behind the
      // W/boot-alert-marker early-continue below: a rebind invalidates any pending finalize-withheld
      // marker for the OLD (project, repoKey) too (the new path, if any, starts unmarked), and this marker
      // can exist on its own with neither W nor a boot-alert marker present (e.g. a "read-failed" cause).
      this.clearWatermarkFinalizeSkip(id, repoKey);
      // @decision 2a6a292a round 26 — the divert-episode/defer-streak keys and every per-BRANCH trust record are
      // per-(project, repoKey) state about the OLD repo, so they are purged UNCONDITIONALLY here, never gated on W
      // or the boot-alert marker existing (a no-adopt reset leaves trust with neither).
      this.deleteMeta(`${MAINLINE_DIVERT_EPISODE_PREFIX}${id}:${repoKey}`);
      this.deleteMeta(`${MAINLINE_DEFER_STREAK_PREFIX}${id}:${repoKey}`);
      const trustRows = this.listMetaByPrefix(`${MAINLINE_BRANCH_TRUST_PREFIX}${id}:${repoKey}:`);
      for (const row of trustRows) this.deleteMeta(row.key);
      const wKey = `mainline-watermark:${id}:${repoKey}`;
      const aKey = `mainline-boot-alerted:${id}:${repoKey}`;
      const rawMarker = this.getMeta(aKey);
      if (this.getMeta(wKey) === undefined && rawMarker === undefined) {
        // Trust-only rebind: nothing else to reset, but wiped trust is an auditable baseline loss and the rebind event
        // is the episode boundary the refusal dedupes key on. Same source/severity as the full event; no marker, no nudge.
        if (trustRows.length > 0) {
          this.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "mainline_moved_outside_loom", detail: {
            projectId: id, repoKey, source: "rebind", severity: "low", reset: true, trustOnly: true, fromPath: from, toPath: to ?? null, ledgerMaxId: this.mainlineLedgerMaxId(),
            reason: `${to === undefined ? "repo registry entry removed" : "repo rebound"}: ${trustRows.length} per-branch trust record(s) for the old repo cleared (no watermark or alert marker was present)`,
          } });
        }
        continue;
      }
      // An UNDELIVERED boot alert (nudgedAt unset) is an alert nobody has read: the rebind must not erase it silently, so the event carries it at HIGH severity.
      let unread: Record<string, unknown> | null = null;
      try { const m = rawMarker ? JSON.parse(rawMarker) as Record<string, unknown> : null; if (m && typeof m.nudgedAt !== "string") unread = m; } catch { /* unparseable marker: nothing to carry */ }
      this.deleteMeta(wKey);
      this.deleteMeta(aKey);
      // (divert-episode, defer-streak and per-branch trust are already purged above, before the W/marker early-continue.)
      const what = to === undefined ? "repo registry entry removed: mainline baseline reset" : "repo rebound: mainline baseline reset";
      this.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "mainline_moved_outside_loom", detail: {
        projectId: id, repoKey, source: "rebind", severity: unread ? "high" : "low", reset: true, fromPath: from, toPath: to ?? null, ledgerMaxId: this.mainlineLedgerMaxId(),
        reason: unread ? `${what}; an unread mainline alert for the old repo was discarded by the rebind` : what,
        ...(unread ? { discardedAlert: { branch: unread.branch, from: unread.from, to: unread.to, evidence: unread.evidence, suspectShas: unread.suspectShas } } : {}),
      } });
    }
  }
  /**
   * Shared first half of {@link resetMainlineWatermark}/{@link repointMainlineWatermark}: read the current
   * W + boot-alert marker, then purge W and every related per-(project,repoKey) key (the marker, the
   * divert-episode and defer-streak streaks) — never leave one behind as an orphan of the other (mirrors
   * {@link resetMainlineBaselinesForRepoChange}'s own purge list). Returns what was there BEFORE the purge
   * so a caller can still cite it on the audit event it appends afterward.
   */
  private purgeMainlineWatermarkState(projectId: string, repoKey: string): {
    hadAnything: boolean; previousWatermark: MainlineWatermark | null; previousWatermarkRaw?: string; unread: Record<string, unknown> | null;
  } {
    const wKey = mainlineWatermarkKey(projectId, repoKey);
    const aKey = `mainline-boot-alerted:${projectId}:${repoKey}`;
    const rawW = this.getMeta(wKey);
    const rawMarker = this.getMeta(aKey);
    const hadAnything = rawW !== undefined || rawMarker !== undefined;
    // @decision c013e8a5 — the erased watermark itself is the only trace a reset adopted a stray branch; carry it on the event, mirroring the rebind event's fromPath/toPath.
    const previousWatermark = parseMainlineWatermark(rawW);
    // @decision c013e8a5 round 2 — a PRESENT-but-unparseable row (rawW !== undefined, parse failed) still
    // carries a bounded raw excerpt, so its content isn't erased with no trace left at all.
    const previousWatermarkRaw = rawW !== undefined && previousWatermark === null ? rawW.slice(0, 200) : undefined;
    let unread: Record<string, unknown> | null = null;
    try { const m = rawMarker ? JSON.parse(rawMarker) as Record<string, unknown> : null; if (m && typeof m.nudgedAt !== "string") unread = m; } catch { /* unparseable marker: nothing to carry */ }
    this.deleteMeta(wKey);
    this.deleteMeta(aKey);
    this.deleteMeta(`${MAINLINE_DIVERT_EPISODE_PREFIX}${projectId}:${repoKey}`);
    this.deleteMeta(`${MAINLINE_DEFER_STREAK_PREFIX}${projectId}:${repoKey}`);
    this.clearWatermarkFinalizeSkip(projectId, repoKey); // card 1d9674c9 — same purge-discipline rule
    return { hadAnything, previousWatermark, previousWatermarkRaw, unread };
  }

  /**
   * @decision 2a6a292a round 3 — the ONLY exit for a persistent branch-mismatch alert caused by a
   * deliberate in-place mainline rename (no repoPath change happens on a rename, so
   * {@link resetMainlineBaselinesForRepoChange} never fires for it): a human-only reset of W.
   *
   * @decision 2a6a292a round 7 (M2) — `adopt` (optional `{branch, sha}`, the caller's own live git read)
   * also re-stamps that branch's trust record, closing the dead end where a reset left the just-adopted
   * branch's own "no trusted baseline" refusal standing for the next `project_checkout_branch` call.
   *
   * @decision 2a6a292a round 24 — a reset WITH a valid `adopt` writes W = `{adopt.branch, adopt.sha}`, never leaves it purged,
   * so the human's mainline choice is durable and no first sight re-guesses it. Only a reset with no `adopt` is a pure purge.
   */
  resetMainlineWatermark(projectId: string, repoKey: string, adopt?: { branch: string; sha: string }, audit?: MainlineReadoptAudit): { reset: boolean; readoptEventId?: string } {
    // One transaction: a crash between the purge and the write must not leave W without trust (or the reverse).
    return this.runInTransaction(() => this.resetMainlineWatermarkInner(projectId, repoKey, adopt, audit));
  }
  /**
   * @decision 59af786c — `audit` is passed ONLY by the agent re-adopt path (`adopt` always set there): it relabels
   * the companion row `source:"agent-readopt"` and appends `mainline_readopted` in the SAME transaction as the trust
   * write. Without `audit` this is byte-identical to the human route's pre-card behaviour.
   */
  private resetMainlineWatermarkInner(projectId: string, repoKey: string, adopt?: { branch: string; sha: string }, audit?: MainlineReadoptAudit): { reset: boolean; readoptEventId?: string } {
    const { hadAnything, previousWatermark, previousWatermarkRaw, unread } = this.purgeMainlineWatermarkState(projectId, repoKey);
    if (adopt) {
      this.setMeta(mainlineWatermarkKey(projectId, repoKey), JSON.stringify({ branch: adopt.branch, sha: adopt.sha } satisfies MainlineWatermark));
      this.setMainlineBranchTrust(projectId, repoKey, adopt.branch, adopt.sha);
    }
    if (!hadAnything && !adopt) return { reset: false };
    const who = audit ? `an agent (${audit.actor.role} session ${audit.actor.sessionId.slice(0, 8)})` : "a human";
    this.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: audit?.actor.sessionId ?? "", kind: "mainline_moved_outside_loom", detail: {
      projectId, repoKey, source: audit ? "agent-readopt" : "human-reset", severity: unread ? "high" : "low", reset: true,
      reason: unread ? `mainline watermark reset by ${who}; an unread mainline alert was discarded by the reset` : `mainline watermark reset by ${who}`,
      ...(previousWatermark ? { previousWatermark } : {}),
      ...(previousWatermarkRaw !== undefined ? { previousWatermarkRaw } : {}),
      ...(unread ? { discardedAlert: { branch: unread.branch, from: unread.from, to: unread.to, evidence: unread.evidence, suspectShas: unread.suspectShas } } : audit?.clearedAlert ? { discardedAlert: audit.clearedAlert } : {}),
      ...(adopt ? { adoptedTrust: adopt, ledgerMaxId: this.mainlineLedgerMaxId() } : {}),
      ...(audit ? { actor: audit.actor, readoptReason: audit.reason } : {}),
      ...(audit?.liveTipMovedDuringReadopt !== undefined ? { liveTipMovedDuringReadopt: true } : {}),
    } });
    if (!audit || !adopt) return { reset: true };
    const readoptEventId = randomUUID();
    this.appendEvent({ id: readoptEventId, ts: new Date().toISOString(), managerSessionId: audit.actor.sessionId, kind: "mainline_readopted", detail: {
      projectId, repoKey, actor: audit.actor, reason: audit.reason,
      from: audit.from, to: adopt, commitCount: audit.commitCount, commitCountTruncated: audit.commitCountTruncated === true,
      ...(audit.liveTipMovedDuringReadopt !== undefined ? { liveTipMovedDuringReadopt: true, liveTipAtListTime: audit.liveTipMovedDuringReadopt } : {}),
      ...(unread ? { discardedAlert: { branch: unread.branch, from: unread.from, to: unread.to, evidence: unread.evidence } } : audit.clearedAlert ? { discardedAlert: audit.clearedAlert } : {}),
    } });
    return { reset: true, readoptEventId };
  }

  /**
   * @decision 2a6a292a round 4 — a manager-initiated `project_checkout_branch` success STAMPS W to
   * `{branch, sha}` (as {@link resetMainlineWatermark} does too when given a readable head; it purges only without one); see that record's
   * "manager-checkout" section for why this is still a trusted-signal act, not an absorbed divert.
   */
  repointMainlineWatermark(projectId: string, repoKey: string, branch: string, sha: string, actorSessionId: string): void {
    this.runInTransaction(() => this.repointMainlineWatermarkInner(projectId, repoKey, branch, sha, actorSessionId));
  }
  private repointMainlineWatermarkInner(projectId: string, repoKey: string, branch: string, sha: string, actorSessionId: string): void {
    const { previousWatermark, previousWatermarkRaw, unread } = this.purgeMainlineWatermarkState(projectId, repoKey);
    this.setMeta(mainlineWatermarkKey(projectId, repoKey), JSON.stringify({ branch, sha } satisfies MainlineWatermark));
    // @decision 2a6a292a round 6 — refresh this branch's OWN trust record to the just-verified tip; see
    // mainlineBranchTrustKey's own doc for why this is kept separate from W.
    this.setMainlineBranchTrust(projectId, repoKey, branch, sha);
    this.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: actorSessionId, kind: "mainline_moved_outside_loom", detail: {
      projectId, repoKey, source: "manager-checkout", severity: "low", reset: true,
      reason: `mainline watermark re-pointed to "${branch}" by a manager-initiated project_checkout_branch`,
      newWatermark: { branch, sha },
      ...(previousWatermark ? { previousWatermark } : {}),
      ...(previousWatermarkRaw !== undefined ? { previousWatermarkRaw } : {}),
      ...(unread ? { discardedAlert: { branch: unread.branch, from: unread.from, to: unread.to, evidence: unread.evidence, suspectShas: unread.suspectShas } } : {}),
    } });
  }
  /** @decision 2a6a292a round 6 — read a (project, repoKey, branch)'s own last-trusted sha, or `null`
   *  when none has ever been recorded for it (never seeded, or purged by a rebind). */
  getMainlineBranchTrust(projectId: string, repoKey: string, branch: string): string | null {
    const raw = this.getMeta(mainlineBranchTrustKey(projectId, repoKey, branch));
    return raw !== undefined && /^[0-9a-f]{40,64}$/.test(raw) ? raw : null;
  }
  /** @decision 2a6a292a round 6 — write/refresh a (project, repoKey, branch)'s own last-trusted sha. Every
   *  caller is a site that just independently verified `sha` as a clean baseline for `branch`. */
  setMainlineBranchTrust(projectId: string, repoKey: string, branch: string, sha: string): void {
    this.setMeta(mainlineBranchTrustKey(projectId, repoKey, branch), sha);
  }
  /** @decision 2a6a292a round 20 (card aa7677fa) — call UNCONDITIONALLY right after a squash/ff actually
   *  succeeds, never gated on the mainline tripwire's own verdict (see the CREATE TABLE's own doc).
   *
   * Rows are never pruned (card c13666c6 round 2 removed the old per-branch cap) and this call also seeds
   * the branch-gone ledger boundary on a scope's first-ever row.
   *
   * @decision c13666c6 round 2 — never reintroduce a row cap/prune here: the branch-gone gate must be
   * able to vouch for an arbitrarily old landing, and a pruned table silently loses that ability forever.
   *
   * @decision 5958c149 — `workerLandedTip` is a SEPARATE fact from `tip`/`base`, never derived from
   * either; the caller stamps it ONLY from its own synchronous `verifyLandedAsOwnCommit` "ok"/"displaced"
   * classification. Omitted (batch, or a solo landing short of that) writes NULL, unchanged otherwise.
   * @decision e8d4fdc3 round 2 — `workerBranch` is the worker's OWN branch (never the `branch` param
   * above, the MAINLINE branch), threaded alongside `workerLandedTip` so {@link getLandedCommitByWorkerTip}
   * matches on both together. Omitted writes NULL, same as `workerLandedTip` when absent. */
  recordMainlineLandedCommit(projectId: string, repoKey: string, branch: string, tip: string, base: string, workerLandedTip?: string, workerBranch?: string): void {
    const hadPriorRows = this.db.prepare("SELECT 1 FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? LIMIT 1")
      .get(projectId, repoKey) !== undefined;
    this.db.prepare("INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at, worker_landed_tip, worker_branch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(projectId, repoKey, branch, tip, base, new Date().toISOString(), workerLandedTip ?? null, workerBranch ?? null);
    if (!hadPriorRows) {
      const key = goneBranchLedgerBoundaryKey(projectId, repoKey);
      if (this.getMeta(key) === undefined) this.setMeta(key, base);
    }
  }
  /**
   * The synchronously-verified `Loom-Landed-Tip` value for the EXACT squash commit `tip`, or `null` on no
   * match (no row, a NULL column, or a cleared scope — all treated as "fall back to the strict trailer
   * read"). `null` is never a confirmed-absent landing and must never be cached as terminal.
   * @decision 5958c149 (correction) — matched on `(project_id, repo_key, tip)` ONLY, never this table's
   * `branch` column — that column holds the MAINLINE branch landed onto, not the worker's own branch,
   * and every caller here only ever has the latter; matching on it would make the lookup miss always.
   * @decision 5958c149 — no DB constraint makes `tip` unique in a scope; FAIL CLOSED on >1 row — every
   * non-null value must agree to return it, any disagreement returns `null` (see record for why).
   */
  getVerifiedLandedTip(projectId: string, repoKey: string, tip: string): string | null {
    const rows = this.db.prepare("SELECT worker_landed_tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND tip = ?")
      .all(projectId, repoKey, tip) as { worker_landed_tip: string | null }[];
    const distinct = new Set(rows.map((r) => r.worker_landed_tip).filter((v): v is string => v !== null));
    return distinct.size === 1 ? [...distinct][0]! : null;
  }
  /** @decision e8d4fdc3 — the REVERSE of {@link getVerifiedLandedTip} (worker's live tip -> its squash
   *  sha), solo only, same table, same fail-closed-on->1-distinct-match posture. Never trust the returned
   *  sha without the caller separately re-verifying it is still an ancestor of the current mainline ref.
   *  @decision e8d4fdc3 round 2 — keyed on (`branch`, `workerLandedTip`) TOGETHER, never tip alone: a
   *  review fork sharing a landed branch's own tip (without being that branch) must not match. A legacy
   *  row's NULL `worker_branch` can never equality-match a real name, so it fails closed for free. */
  getLandedCommitByWorkerTip(projectId: string, repoKey: string, branch: string, workerLandedTip: string): string | null {
    const rows = this.getLandedCommitByWorkerTipStmt.all(projectId, repoKey, branch, workerLandedTip) as { tip: string }[];
    const distinct = new Set(rows.map((r) => r.tip));
    return distinct.size === 1 ? [...distinct][0]! : null;
  }
  /** @decision e8d4fdc3 — writes into the SEPARATE, trust-walk-inert `batch_landed_worker_tips` table,
   *  never `mainline_landed_commits`. Append-only. Call ONLY right after a batch's cherry-pick actually
   *  lands a branch for real — never for a noop/already-merged classification.
   *  @decision e8d4fdc3 round 2 — `workerBranch` is NOT NULL on this table (unlike the solo-side sibling
   *  column) — every writer always has the worker's own branch name in hand. */
  recordBatchLandedWorkerTip(projectId: string, repoKey: string, workerBranch: string, workerLandedTip: string, landedSha: string): void {
    this.db.prepare("INSERT INTO batch_landed_worker_tips (project_id, repo_key, worker_branch, worker_landed_tip, landed_sha, landed_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(projectId, repoKey, workerBranch, workerLandedTip, landedSha, new Date().toISOString());
  }
  /** @decision e8d4fdc3 — the batch-side twin of {@link getLandedCommitByWorkerTip}, read from the
   *  SEPARATE `batch_landed_worker_tips` table. Same `null`-means-unknown, fail-closed-on->1-distinct-
   *  match, and (round 2) (`branch`, `workerLandedTip`)-together keying posture as its sibling. */
  getBatchLandedWorkerTip(projectId: string, repoKey: string, branch: string, workerLandedTip: string): string | null {
    const rows = this.db.prepare("SELECT landed_sha FROM batch_landed_worker_tips WHERE project_id = ? AND repo_key = ? AND worker_branch = ? AND worker_landed_tip = ?")
      .all(projectId, repoKey, branch, workerLandedTip) as { landed_sha: string }[];
    const distinct = new Set(rows.map((r) => r.landed_sha));
    return distinct.size === 1 ? [...distinct][0]! : null;
  }
  /** @decision e8d4fdc3 round 3 (card aa09a59a) — the BRANCH-ONLY twin of {@link getLandedCommitByWorkerTip}
   *  / {@link getBatchLandedWorkerTip}: no tip condition at all, so it still answers after the worker's
   *  branch (and its live tip) is gone — the case those two can never serve. Safe without a tip because the
   *  row itself, never git content, is the trust boundary (only Loom's own merge code ever writes one).
   *  Most recent across BOTH tables wins on >1 row for the same branch (a held-branch late range, a
   *  re-land) — compared by `landed_at`, solo winning an exact tie (an arbitrary but deterministic
   *  tie-break; the two tables' ids are not comparable with each other). */
  getLandedCommitByWorkerBranch(projectId: string, repoKey: string, branch: string): string | null {
    const solo = this.db.prepare(
      "SELECT tip, landed_at FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND worker_branch = ? AND worker_landed_tip IS NOT NULL ORDER BY landed_at DESC, id DESC LIMIT 1",
    ).get(projectId, repoKey, branch) as { tip: string; landed_at: string } | undefined;
    const batch = this.db.prepare(
      "SELECT landed_sha AS tip, landed_at FROM batch_landed_worker_tips WHERE project_id = ? AND repo_key = ? AND worker_branch = ? ORDER BY landed_at DESC, id DESC LIMIT 1",
    ).get(projectId, repoKey, branch) as { tip: string; landed_at: string } | undefined;
    if (!solo) return batch?.tip ?? null;
    if (!batch) return solo.tip;
    return solo.landed_at >= batch.landed_at ? solo.tip : batch.tip;
  }
  /** @decision e8d4fdc3 — the ONE construction point for {@link WorkerTipLedgerFacts} (git/worktrees.ts).
   *  `lookupByWorkerTip` consults BOTH ledger sources for the same (branch, tip) and fails closed (`null`)
   *  on a disagreement between them — never read by any mainline-watermark trust decision.
   *  @decision e8d4fdc3 round 2 — `hasAnyForBranch` is a cheap DB-only pre-check (no tip needed) so
   *  {@link tryWorkerTipLedgerFallback} can skip its own `rev-parse` for the common not-yet-landed
   *  branch population — see that function's own doc for the boot-cost motivation. */
  getWorkerTipLedgerFacts(projectId: string, repoKey: string): WorkerTipLedgerFacts {
    return {
      hasAnyForBranch: (branch: string) => {
        const solo = this.hasAnyForBranchStmt.get(projectId, repoKey, branch);
        if (solo !== undefined) return true;
        const batch = this.db.prepare("SELECT 1 FROM batch_landed_worker_tips WHERE project_id = ? AND repo_key = ? AND worker_branch = ? LIMIT 1")
          .get(projectId, repoKey, branch);
        return batch !== undefined;
      },
      lookupByWorkerTip: (branch: string, workerTip: string) => {
        const solo = this.getLandedCommitByWorkerTip(projectId, repoKey, branch, workerTip);
        const batch = this.getBatchLandedWorkerTip(projectId, repoKey, branch, workerTip);
        if (solo !== null && batch !== null) return solo === batch ? solo : null;
        return solo ?? batch;
      },
      lookupLandedForBranch: (branch: string) => this.getLandedCommitByWorkerBranch(projectId, repoKey, branch),
    };
  }
  /** @decision 2a6a292a round 20 (card aa7677fa) — a PURE DB walk, never a git call: a forged commit was
   *  never landed through Loom's own merge code, so it has no row here and always breaks the chain. Past
   *  {@link MAINLINE_LEDGER_WALK_CAP} hops, fails closed (`false`), same posture as every bound in this file. */
  isMainlineLedgerReachable(projectId: string, repoKey: string, branch: string, fromTip: string, toTrust: string): boolean {
    let cur = fromTip;
    for (let hop = 0; hop <= MAINLINE_LEDGER_WALK_CAP; hop++) {
      if (cur === toTrust) return true;
      const row = this.db.prepare("SELECT base FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND branch = ? AND tip = ?")
        .get(projectId, repoKey, branch, cur) as { base: string } | undefined;
      if (!row) return false;
      cur = row.base;
    }
    return false;
  }
  /**
   * The branch-gone ledger gate's durable pre-ledger cutover boundary (card c13666c6 round 2) for this
   * (project, repoKey) scope, branch-INDEPENDENT (never filtered by a watermark branch name — see
   * `docs/decisions/c13666c6-*.md` finding 5). `null` only when the scope has NO ledger rows at all yet.
   *
   * Set ONCE, write-if-absent, never updated: `recordMainlineLandedCommit` seeds it the moment a scope's
   * FIRST-EVER row lands; a scope that already carried rows before this round existed gets it seeded
   * lazily, HERE, from whatever its CURRENT oldest row's own base happens to be. Either way the value is
   * then fixed forever — later pruning (there is none now, but even a future one) can never move it.
   */
  resolveGoneBranchLedgerBoundary(projectId: string, repoKey: string): string | null {
    const key = goneBranchLedgerBoundaryKey(projectId, repoKey);
    const stored = this.getMeta(key);
    if (stored !== undefined) return stored;
    const oldest = this.db.prepare("SELECT base FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? ORDER BY id ASC LIMIT 1")
      .get(projectId, repoKey) as { base: string } | undefined;
    if (!oldest) return null;
    this.setMeta(key, oldest.base);
    return oldest.base;
  }
  /** The ledger rows (ANY branch) among `tips` for this (project, repoKey) scope (card c13666c6 round 2).
   *  **Round 5 correction:** this was previously documented as using `idx_mainline_landed_commits_tip` —
   *  FALSE, measured via `EXPLAIN QUERY PLAN`: with `branch` unconstrained in this query's WHERE clause,
   *  and with no `ANALYZE` ever run against this DB (so the planner has no gathered stats to justify a
   *  skip-scan), SQLite instead picks whichever `(project_id, repo_key)`-prefixed index the planner's own
   *  tie-break favors as a plain `(project_id, repo_key)` scope scan, then filters `tip IN (...)`
   *  row-by-row — never a WHOLE-table scan, but also never the indexed point lookup this doc previously
   *  claimed. (Round 5 measured `idx_mainline_landed_commits_branch_id`; card eaa057d5 added a SECOND
   *  `(project_id, repo_key)`-prefixed index, `idx_mainline_landed_commits_worker_branch`, and
   *  re-measuring post-eaa057d5 shows THIS query now lands on that one instead — an unstats'd-planner
   *  tie-break between two equally-eligible indices, not a schema guarantee; don't hardcode either name
   *  here again.) `tips` is caller-bounded (round 5 caps
   *  the git layer's own candidate-row spawn count on top, independent of this query's own cost); this
   *  method applies no cap of its own. */
  getGoneBranchLedgerRowsByTips(projectId: string, repoKey: string, tips: readonly string[]): { base: string; tip: string }[] {
    if (tips.length === 0) return [];
    const placeholders = tips.map(() => "?").join(",");
    return this.db.prepare(`SELECT base, tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND tip IN (${placeholders})`)
      .all(projectId, repoKey, ...tips) as { base: string; tip: string }[];
  }
  /** The highest ledger row id for this (project, repoKey) scope, or `null` with no rows at all (card
   *  c13666c6 round 2) — the cache-invalidation key the branch-gone gate's own verdict memo uses: a new
   *  landing bumps this, so a verdict memoized against a smaller value is never reused past it. Safe as a
   *  pure "has anything NEW landed" signal only because `id` is this table's own AUTOINCREMENT column —
   *  globally increasing and never reused, even across a delete (round 3: a rebind's row delete can only
   *  ever lower the live MAX(id), never let a stale, already-memoized higher value collide with a fresh
   *  row's own, differently-scoped id later). */
  getGoneBranchLedgerMaxRowId(projectId: string, repoKey: string): number | null {
    const row = this.db.prepare("SELECT MAX(id) as maxId FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ?")
      .get(projectId, repoKey) as { maxId: number | null };
    return row.maxId ?? null;
  }
  /** The ONE construction point every DB-aware caller uses to build the branch-gone ledger gate's facts
   *  object (card c13666c6 round 2; {@link GoneBranchLedgerFacts} in git/worktrees.ts) — a thin, cheap
   *  closure bundle. No DB work happens until the git layer actually calls into one of these. */
  getGoneBranchLedgerFacts(projectId: string, repoKey: string): GoneBranchLedgerFacts {
    return {
      resolveBoundary: () => this.resolveGoneBranchLedgerBoundary(projectId, repoKey),
      rowsByTips: (tips) => this.getGoneBranchLedgerRowsByTips(projectId, repoKey, tips),
      maxRowId: () => this.getGoneBranchLedgerMaxRowId(projectId, repoKey),
      scopeKey: `${projectId}:${repoKey}`,
    };
  }
  /** Whether `repoKey` names a repo of `project` ("primary" always does) — the validation the human REST
   *  mainline-watermark-reset route needs before calling {@link resetMainlineWatermark}; mirrors
   *  `SessionService.mergeGateRepoKnown`'s own (private, service-scoped) check. */
  projectHasRepoKey(project: Project, repoKey: string): boolean {
    return repoKey === "primary" || project.repos.some((r) => r.key === repoKey);
  }
  /**
   * @decision 2a6a292a round 3 — the dedupe fallback for when the shared marker slot is held by an
   * UNRELATED undelivered alert (`keepPriorMarker`). Scoped to `blockedBy` (the SAME occupant currently
   * blocking the marker) — (from, to) alone recurs across unrelated, already-resolved episodes.
   */
  // @decision c013e8a5 — do not match on (from,to,blockedBy) alone: `branch` closes a same-commit-divert
  // collision, and `sinceTs` (the current episode's start, mainlineDivertEpisodeKey) keeps a resolved-then-
  // repeated move from matching a prior, already-ended episode. Omitted `sinceTs` matches every real `ts`.
  hasMainlineDivertEvent(projectId: string, repoKey: string, from: string, to: string, branch: string, blockedByFrom: string, blockedByTo: string, sinceTs?: string): boolean {
    const rows = this.db.prepare(
      `SELECT detail_json FROM orchestration_events WHERE kind = 'mainline_moved_outside_loom'
         AND json_extract(detail_json,'$.projectId') = ? AND json_extract(detail_json,'$.repoKey') = ?
         AND json_extract(detail_json,'$.from') = ? AND json_extract(detail_json,'$.to') = ?
         AND json_extract(detail_json,'$.branch') = ?
         AND json_extract(detail_json,'$.blockedBy.from') = ? AND json_extract(detail_json,'$.blockedBy.to') = ?
         AND ts >= ?
         ORDER BY seq DESC LIMIT 10`,
    ).all(projectId, repoKey, from, to, branch, blockedByFrom, blockedByTo, sinceTs ?? "") as { detail_json: string }[];
    return rows.some((r) => { try { const d = JSON.parse(r.detail_json) as { evidence?: unknown }; return Array.isArray(d.evidence) && d.evidence.includes("branch-diverted"); } catch { return false; } });
  }
  /** @decision 2a6a292a round 7 (m4) — dedupe a repeated `refuseIfTargetBranchUntrusted` refusal: two
   *  genuinely concurrent calls can both observe no alert marker yet and both reach this check, so a
   *  retry on the SAME (branch, from, to) this exact `source` already filed must not re-file/re-nudge.
   *  @decision 2a6a292a round 8 — `sinceTs` scopes the dedupe to events newer than the last human reset
   *  or rebind (see {@link lastMainlineEpisodeBoundaryTs}); see that record's round-8 section for why an unscoped dedupe under-alerts. */
  hasManagerCheckoutRefusalEvent(projectId: string, repoKey: string, branch: string, from: string, to: string, sinceTs?: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 FROM orchestration_events WHERE kind = 'mainline_moved_outside_loom'
         AND json_extract(detail_json,'$.projectId') = ? AND json_extract(detail_json,'$.repoKey') = ?
         AND json_extract(detail_json,'$.branch') = ? AND json_extract(detail_json,'$.from') = ? AND json_extract(detail_json,'$.to') = ?
         AND json_extract(detail_json,'$.source') = 'manager-checkout-precheck'
         AND ts >= ?
         LIMIT 1`,
    ).get(projectId, repoKey, branch, from, to, sinceTs ?? "");
    return !!row;
  }
  /** @decision 2a6a292a round 19 (card aa7677fa) — never key this on `to` like
   *  {@link hasManagerCheckoutRefusalEvent} does: each later landing mints a NEW `to`, so an exact-pair
   *  match would re-alert on every landing after the first. Keyed on `from` (the frozen sha) alone. */
  hasLandingTrustFreezeEvent(projectId: string, repoKey: string, branch: string, from: string, sinceTs?: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 FROM orchestration_events WHERE kind = 'mainline_moved_outside_loom'
         AND json_extract(detail_json,'$.projectId') = ? AND json_extract(detail_json,'$.repoKey') = ?
         AND json_extract(detail_json,'$.branch') = ? AND json_extract(detail_json,'$.from') = ?
         AND json_extract(detail_json,'$.source') = 'landing-trust-freeze'
         AND ts >= ?
         LIMIT 1`,
    ).get(projectId, repoKey, branch, from, sinceTs ?? "");
    return !!row;
  }
  /** Start of the CURRENT dedupe episode: latest human-reset OR rebind event `ts`, else `null`.
   *  @decision 2a6a292a round 25 — a rebind ends an episode like a human reset; never scope a dedupe by
   *  human-reset alone. */
  lastMainlineEpisodeBoundaryTs(projectId: string, repoKey: string): string | null {
    const row = this.db.prepare(
      `SELECT ts FROM orchestration_events WHERE kind = 'mainline_moved_outside_loom'
         AND json_extract(detail_json,'$.projectId') = ? AND json_extract(detail_json,'$.repoKey') = ?
         AND json_extract(detail_json,'$.source') IN ('human-reset','rebind','agent-readopt')
         ORDER BY ts DESC, seq DESC LIMIT 1`,
    ).get(projectId, repoKey) as { ts: string } | undefined;
    return row?.ts ?? null;
  }
  /** Highest `mainline_landed_commits.id` (monotonic, never reused: AUTOINCREMENT), `0` when empty; stamped on a re-adopt boundary event as `ledgerMaxId`. */
  mainlineLedgerMaxId(projectId?: string, repoKey?: string, branch?: string): number {
    const row = (projectId === undefined
      ? this.db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM mainline_landed_commits").get()
      : this.db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND branch = ?").get(projectId, repoKey, branch)) as { m: number };
    return row.m;
  }
  /**
   * @decision 59af786c — the refusal windows compare by MONOTONIC order (event `seq`, ledger `id`), never wall clock; a pure-purge human reset is NOT a boundary.
   *
   * Resolved ONCE per call. The boundary is the newest rebind, agent re-adopt, or human reset that ADOPTED a head (`adoptedTrust`); a no-adopt reset blessed
   * nothing (it stays a dedupe-episode boundary, {@link lastMainlineEpisodeBoundaryTs}). `ledgerAfterId` is the high-water mark the boundary stamped; `null` (a
   * rebind, which also clears the ledger) falls back to `landed_at >= ts`.
   */
  mainlineReadoptWindow(projectId: string, repoKey: string): { eventSeq: number; ts: string | null; ledgerAfterId: number | null } {
    const row = this.db.prepare(
      `SELECT seq, ts, json_extract(detail_json,'$.ledgerMaxId') AS ledgerMaxId FROM orchestration_events WHERE kind = 'mainline_moved_outside_loom'
         AND json_extract(detail_json,'$.projectId') = ? AND json_extract(detail_json,'$.repoKey') = ?
         AND (json_extract(detail_json,'$.source') IN ('rebind','agent-readopt')
              OR (json_extract(detail_json,'$.source') = 'human-reset' AND json_extract(detail_json,'$.adoptedTrust') IS NOT NULL))
         ORDER BY seq DESC LIMIT 1`,
    ).get(projectId, repoKey) as { seq: number; ts: string; ledgerMaxId: number | null } | undefined;
    return row ? { eventSeq: row.seq, ts: row.ts, ledgerAfterId: typeof row.ledgerMaxId === "number" ? row.ledgerMaxId : null } : { eventSeq: 0, ts: null, ledgerAfterId: null };
  }
  /**
   * @decision 59af786c — read raw-write evidence from these DURABLE events, never only the alert marker (a landing files no marker).
   * Bounded by the `kind` index + `limit`; only events AFTER `afterSeq` (the {@link mainlineReadoptWindow} boundary, monotonic — never a timestamp).
   * `raw-ref-write` has no producer in this tree today (only the two reflog-derived tags are filed); it stays listed as a defensive match for a future filer.
   */
  mainlineRawWriteEventsSince(projectId: string, repoKey: string, branch: string, afterSeq: number, limit = 20): { ts: string; from: string; to: string; evidence: string[] }[] {
    const rows = this.db.prepare(
      `SELECT ts, detail_json FROM orchestration_events WHERE kind = 'mainline_moved_outside_loom'
         AND json_extract(detail_json,'$.projectId') = ? AND json_extract(detail_json,'$.repoKey') = ?
         AND json_extract(detail_json,'$.branch') = ?
         AND seq > ?
         AND EXISTS (SELECT 1 FROM json_each(detail_json,'$.evidence') WHERE value IN ('reflog-raw-write','rewind-raw-write','raw-ref-write'))
         ORDER BY seq DESC LIMIT ?`,
    ).all(projectId, repoKey, branch, afterSeq, limit) as { ts: string; detail_json: string }[];
    const out: { ts: string; from: string; to: string; evidence: string[] }[] = [];
    for (const r of rows) {
      try {
        const d = JSON.parse(r.detail_json) as { from?: string; to?: string; evidence?: unknown };
        const evidence = Array.isArray(d.evidence) ? d.evidence.filter((e): e is string => typeof e === "string" && /raw-(ref-)?write$/.test(e)) : [];
        out.push({ ts: r.ts, from: String(d.from ?? ""), to: String(d.to ?? ""), evidence });
      } catch { /* an unparsable row cannot be read back as evidence; the json_each match already required a parse */ }
    }
    return out;
  }
  /**
   * @decision 59af786c — the Loom-OWNED ledger tips recorded on `branch` since its trust record was last stamped: rows after the newest row
   * whose tip IS `trust` (when it is a ledger tip), else rows after the window boundary (`ledgerAfterId` by id; a boundary with none falls back to
   * `landed_at >= ts`; no boundary = all). Fetches at most `cap + 1` so the caller can tell "too many to check" (fail closed) from a complete set.
   * Uses idx_mainline_landed_commits_branch_id.
   */
  mainlineLedgerTipsSinceTrust(projectId: string, repoKey: string, branch: string, trust: string | null, window: { ts: string | null; ledgerAfterId: number | null }, cap: number): { tips: string[]; overflow: boolean } {
    const anchor = trust
      ? (this.db.prepare("SELECT MAX(id) AS id FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND branch = ? AND tip = ?").get(projectId, repoKey, branch, trust) as { id: number | null }).id
      : null;
    const rows = (anchor !== null
      ? this.db.prepare("SELECT tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND branch = ? AND id > ? ORDER BY id ASC LIMIT ?").all(projectId, repoKey, branch, anchor, cap + 1)
      : window.ledgerAfterId !== null
        ? this.db.prepare("SELECT tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND branch = ? AND id > ? ORDER BY id ASC LIMIT ?").all(projectId, repoKey, branch, window.ledgerAfterId, cap + 1)
        : this.db.prepare("SELECT tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND branch = ? AND id > 0 AND landed_at >= ? ORDER BY id ASC LIMIT ?").all(projectId, repoKey, branch, window.ts ?? "", cap + 1)) as { tip: string }[];
    const tips = [...new Set(rows.map((r) => r.tip))];
    return { tips: tips.slice(0, cap), overflow: rows.length > cap };
  }
  /** Replace a project's config override (Pillar C project_configure / PATCH config). */
  setProjectConfig(id: string, config: ProjectConfigOverride): void {
    this.db.prepare("UPDATE projects SET config_json = ? WHERE id = ?").run(JSON.stringify(config), id);
  }
  /**
   * Card 11eb8f79: mask any pre-`b2f9ce3a`/`aef6b82d` CLEARTEXT `sessionEnv` value still sitting in
   * `project_config_history`'s `prior_json`/`next_json` — rows written before `recordProjectConfigChange`
   * masked at write time. Reuses `maskSessionEnvRecord` (`@loom/shared`), the SAME primitive the write path
   * now applies, so a legacy row converges onto exactly the post-fix shape rather than a third state.
   * Idempotent (masking an already-masked value reproduces it unchanged — see that function's own doc), so
   * this scan is safe to re-run on every boot: a row with no `sessionEnv` key, one whose `sessionEnv` is
   * already masked, or one whose `sessionEnv` is an EMPTY object (`{}` — e.g. a user deleting their last
   * sessionEnv key), produces no UPDATE. The `{}` case is deliberate: `maskSessionEnvRecord({})` returns
   * `undefined` (its own empty-map early return), and blindly assigning that back would DROP the
   * `sessionEnv` key from the JSON entirely — leaving a row whose `changed_keys` still names `sessionEnv`
   * but whose blob no longer has it, an internally inconsistent audit row. Skipping when the masked result
   * is `undefined` keeps `{}` exactly as `{}`. Only the `sessionEnv` field inside `prior`/`next` is
   * rewritten — any neighbouring changed key in the same row survives untouched. Never drops a row.
   */
  private migratePurgeLegacySessionEnvHistory(): void {
    const rows = this.db.prepare(
      "SELECT id, prior_json, next_json FROM project_config_history WHERE changed_keys LIKE '%sessionEnv%'",
    ).all() as Row[];
    if (rows.length === 0) return;
    const update = this.db.prepare("UPDATE project_config_history SET prior_json = ?, next_json = ? WHERE id = ?");
    const run = this.db.transaction((candidates: Row[]) => {
      for (const r of candidates) {
        let prior: Record<string, unknown>;
        let next: Record<string, unknown>;
        try {
          prior = JSON.parse(r.prior_json as string) as Record<string, unknown>;
          next = JSON.parse(r.next_json as string) as Record<string, unknown>;
        } catch {
          continue; // malformed row — leave untouched rather than risk destroying data we can't parse
        }
        let changed = false;
        if (prior.sessionEnv && typeof prior.sessionEnv === "object") {
          const masked = maskSessionEnvRecord(prior.sessionEnv as Record<string, unknown>);
          if (masked !== undefined && JSON.stringify(masked) !== JSON.stringify(prior.sessionEnv)) {
            prior = { ...prior, sessionEnv: masked };
            changed = true;
          }
        }
        if (next.sessionEnv && typeof next.sessionEnv === "object") {
          const masked = maskSessionEnvRecord(next.sessionEnv as Record<string, unknown>);
          if (masked !== undefined && JSON.stringify(masked) !== JSON.stringify(next.sessionEnv)) {
            next = { ...next, sessionEnv: masked };
            changed = true;
          }
        }
        if (changed) update.run(JSON.stringify(prior), JSON.stringify(next), r.id);
      }
    });
    run(rows);
  }
  /**
   * Card 5a5d7312: mask any cleartext (or pre-round-2 host-leaking) `orchestration.alertWebhook.url`
   * still sitting in `project_config_history`'s `prior_json`/`next_json` — rows written before
   * `recordProjectConfigChange` masked this leaf at write time. Reuses `redactAlertWebhookInConfig`
   * (`@loom/shared`), the SAME primitive the write path now applies, so a legacy row converges onto
   * exactly the current masked shape rather than a third state. Idempotent (masking an already-masked
   * url reproduces it unchanged — see `maskAlertWebhookUrl`'s own doc), so this scan is safe to re-run on
   * every boot. Mirrors `migratePurgeLegacySessionEnvHistory` immediately above; only the
   * `orchestration.alertWebhook.url` leaf is rewritten — every sibling orchestration field (gateCommand,
   * events, timeouts, …) and any other changed key in the same row survives untouched. Never drops a row.
   */
  private migratePurgeLegacyAlertWebhookHistory(): void {
    const rows = this.db.prepare(
      "SELECT id, prior_json, next_json FROM project_config_history WHERE changed_keys LIKE '%orchestration%'",
    ).all() as Row[];
    if (rows.length === 0) return;
    const update = this.db.prepare("UPDATE project_config_history SET prior_json = ?, next_json = ? WHERE id = ?");
    const run = this.db.transaction((candidates: Row[]) => {
      for (const r of candidates) {
        let prior: Record<string, unknown>;
        let next: Record<string, unknown>;
        try {
          prior = JSON.parse(r.prior_json as string) as Record<string, unknown>;
          next = JSON.parse(r.next_json as string) as Record<string, unknown>;
        } catch {
          continue; // malformed row — leave untouched rather than risk destroying data we can't parse
        }
        let changed = false;
        if (prior.orchestration && typeof prior.orchestration === "object") {
          const masked = redactAlertWebhookInConfig({ orchestration: prior.orchestration as ProjectConfigOverride["orchestration"] }).orchestration;
          if (JSON.stringify(masked) !== JSON.stringify(prior.orchestration)) {
            prior = { ...prior, orchestration: masked };
            changed = true;
          }
        }
        if (next.orchestration && typeof next.orchestration === "object") {
          const masked = redactAlertWebhookInConfig({ orchestration: next.orchestration as ProjectConfigOverride["orchestration"] }).orchestration;
          if (JSON.stringify(masked) !== JSON.stringify(next.orchestration)) {
            next = { ...next, orchestration: masked };
            changed = true;
          }
        }
        if (changed) update.run(JSON.stringify(prior), JSON.stringify(next), r.id);
      }
    });
    run(rows);
  }
  /**
   * Record ONE project-config write into its bounded, PER-PROJECT change history (card a0cafef2, sibling
   * of `recordPlatformConfigChange`) — the top-level keys that actually differ between `before` and `after`
   * (JSON-compared, so a same-value resubmit of an untouched sibling never counts as a change), each
   * changed key's prior + resulting value, the actor the caller identifies, and a timestamp. A write where
   * nothing actually differs (every key JSON-equal) records NOTHING — there is no change to attribute.
   * Callers pass `before`/`after` as the project's config immediately before/after the write this call is
   * recording (`setProjectConfigSafe` is the single chokepoint that does this for every writer).
   *
   * `actor` must be THREADED FROM THE CALLER, never hardcoded — project config (unlike platform_config) has
   * THREE agent-facing writers alongside the one human REST PATCH; hardcoding "human" here would falsely
   * attribute an agent's write. See `ProjectConfigHistoryEntry`'s doc for the actor-string convention.
   * Card b2f9ce3a: `sessionEnv` is MASKED (`maskSessionEnvRecord`) before reaching this row — rotating a
   * secret must never archive the old value in cleartext.
   * Card 5a5d7312: the same treatment for `orchestration.alertWebhook.url` (via `redactAlertWebhookInConfig`)
   * — a rotated-out webhook URL is a bearer credential too, and must not survive in this history either.
   * @decision e5c82138 — evaluated for unification with `redactSessionEnvInConfig` (@loom/shared) and
   * DELIBERATELY EXCLUDED: this builds a fresh diff-accumulator, not a projection. Left as-is.
   */
  recordProjectConfigChange(projectId: string, before: ProjectConfigOverride, after: ProjectConfigOverride, actor: string): void {
    const b = (before ?? {}) as Record<string, unknown>;
    const a = (after ?? {}) as Record<string, unknown>;
    const changedKeys: string[] = [];
    const prior: Record<string, unknown> = {};
    const next: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (JSON.stringify(b[key]) === JSON.stringify(a[key])) continue;
      changedKeys.push(key);
      if (key === "sessionEnv") {
        const bMasked = maskSessionEnvRecord(b[key] as Record<string, unknown> | undefined);
        const aMasked = maskSessionEnvRecord(a[key] as Record<string, unknown> | undefined);
        if (bMasked !== undefined) prior[key] = bMasked;
        if (aMasked !== undefined) next[key] = aMasked;
        continue;
      }
      // Card 5a5d7312: `orchestration.alertWebhook.url` is a bearer credential nested inside the
      // `orchestration` key — mask ONLY that leaf (via the shared `redactAlertWebhookInConfig`, the SAME
      // primitive `projectFields`/`project_configure` use) while every sibling orchestration field
      // (gateCommand, events, timeouts, …) survives untouched, same shape as the sessionEnv branch above.
      if (key === "orchestration") {
        const bOrch = b[key] as ProjectConfigOverride["orchestration"] | undefined;
        const aOrch = a[key] as ProjectConfigOverride["orchestration"] | undefined;
        if (bOrch !== undefined) prior[key] = redactAlertWebhookInConfig({ orchestration: bOrch }).orchestration;
        if (aOrch !== undefined) next[key] = redactAlertWebhookInConfig({ orchestration: aOrch }).orchestration;
        continue;
      }
      if (b[key] !== undefined) prior[key] = b[key];
      if (a[key] !== undefined) next[key] = a[key];
    }
    if (changedKeys.length === 0) return;
    changedKeys.sort();
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO project_config_history (id, project_id, changed_keys, prior_json, next_json, actor, created_at)
         VALUES (@id, @projectId, @changedKeys, @priorJson, @nextJson, @actor, @createdAt)`,
      ).run({
        id: randomUUID(),
        projectId,
        changedKeys: JSON.stringify(changedKeys),
        priorJson: JSON.stringify(prior),
        nextJson: JSON.stringify(next),
        actor,
        createdAt: new Date().toISOString(),
      });
      // Ring buffer PER PROJECT: keep only the PROJECT_CONFIG_HISTORY_LIMIT most recent rows FOR THIS
      // PROJECT, pruned on every insert (mirrors recordPlatformConfigChange's ring-buffer-on-insert
      // pattern, scoped by project_id so this can never grow unbounded per-project OR cross-project).
      this.db.prepare(
        `DELETE FROM project_config_history WHERE project_id = ? AND id NOT IN (
           SELECT id FROM project_config_history WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`,
      ).run(projectId, projectId, PROJECT_CONFIG_HISTORY_LIMIT);
    })();
  }
  /** One project's config change history, newest first, capped at PROJECT_CONFIG_HISTORY_LIMIT rows. */
  listProjectConfigHistory(projectId: string, limit = PROJECT_CONFIG_HISTORY_LIMIT): ProjectConfigHistoryEntry[] {
    const rows = this.db.prepare(
      "SELECT id, changed_keys, prior_json, next_json, actor, created_at FROM project_config_history WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).all(projectId, Math.max(1, Math.min(limit, PROJECT_CONFIG_HISTORY_LIMIT))) as Row[];
    return rows.map((r) => ({
      id: r.id as string,
      changedKeys: JSON.parse(r.changed_keys as string) as string[],
      prior: JSON.parse(r.prior_json as string) as Record<string, unknown>,
      next: JSON.parse(r.next_json as string) as Record<string, unknown>,
      actor: r.actor as string,
      createdAt: r.created_at as string,
    }));
  }
  /** Soft-remove a project: stamp archived_at so listProjects() hides it (rows + sessions kept). */
  archiveProject(id: string): void {
    this.db.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  }
  /** Restore a soft-archived project (clear archived_at) — mirrors restoreSession. */
  restoreProject(id: string): void {
    this.db.prepare("UPDATE projects SET archived_at = NULL WHERE id = ?").run(id);
  }
  /**
   * PERMANENTLY delete a project and EVERYTHING under it, in ONE transaction (all-or-nothing) — the
   * irreversible counterpart to archiveProject. Cascades the project's agents, their sessions (+ each
   * session's pending wakes), tasks, the agents' schedules, plus the project-scoped api_keys / runs /
   * run_events so no orphan rows survive — INCLUDING the orchestration_events audit rows keyed by this
   * project's session ids (they surface in the cross-project Activity feed, so a permanent delete must
   * clear them) — AND the project's decision-inbox `questions` (a NOT NULL FK to sessions.id; better-sqlite3
   * enforces foreign keys by default, so leaving these behind would abort the whole transaction instead of
   * silently orphaning them — order here is genuine constraint-safety, not just clarity).
   * Owns ROWS ONLY — on-disk transcript snapshots are the caller's job (gateway),
   * mirroring deleteSession; returns the deleted session ids so the caller can drop their snapshots.
   * Does NOT guard reserved/live — the REST layer enforces those FIRST.
   */
  deleteProject(id: string): { sessionIds: string[] } {
    const sessionIds = (this.db.prepare("SELECT id FROM sessions WHERE project_id = ?").all(id) as Row[]).map((r) => r.id as string);
    const agentIds = (this.db.prepare("SELECT id FROM agents WHERE project_id = ?").all(id) as Row[]).map((r) => r.id as string);
    this.runInTransaction(() => {
      for (const sid of sessionIds) {
        this.cascadeSessionForeignKeyChildren(sid); // card e152014c
        // The agent mail-send ledger (no FK) is dropped only with the whole project (a human-confirmed purge), never by a
        // plain session delete: deleting a session must not shrink the profile/connection rolling-hour counts.
        this.db.prepare("DELETE FROM mail_send_events WHERE session_id = ?").run(sid);
        // orchestration_events is session-keyed (manager OR worker) with no project_id — drop per session id.
        this.db.prepare("DELETE FROM orchestration_events WHERE manager_session_id = ? OR worker_session_id = ?").run(sid, sid);
      }
      for (const aid of agentIds) this.db.prepare("DELETE FROM schedules WHERE agent_id = ?").run(aid);
      // Project/agent-keyed children with an ENFORCED FK to projects(id)/agents(id) that the cascade above
      // never reached — any one of them made the final DELETE throw SQLITE_CONSTRAINT_FOREIGNKEY for a
      // project that had ever used event triggers, webhooks, polling, memory, links or a config change.
      // (Standing configs, unlike a session's targets, die WITH their owning project/agent.)
      for (const aid of agentIds) {
        this.db.prepare("DELETE FROM webhook_deliveries WHERE endpoint_id IN (SELECT id FROM webhook_endpoints WHERE agent_id = ?)").run(aid);
        this.db.prepare("DELETE FROM webhook_endpoints WHERE agent_id = ?").run(aid);
        this.db.prepare("DELETE FROM poll_jobs WHERE agent_id = ?").run(aid);
        this.db.prepare("DELETE FROM event_triggers WHERE agent_id = ?").run(aid);
      }
      this.db.prepare("DELETE FROM event_triggers WHERE project_id = ?").run(id);
      // A project-scoped connection goes with it unless a poll job elsewhere still references it (FK).
      this.db.prepare("DELETE FROM connections WHERE project_id = ? AND id NOT IN (SELECT connection_id FROM poll_jobs)").run(id);
      this.db.prepare("DELETE FROM project_config_history WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM project_memory_history WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM project_memory WHERE project_id = ?").run(id); // fts rows follow via its delete trigger
      this.db.prepare("DELETE FROM project_links WHERE project_a_id = ? OR project_b_id = ?").run(id, id);
      if (this.db.prepare("DELETE FROM questions WHERE project_id = ?").run(id).changes > 0) this.notifyQuestionsChanged();
      this.db.prepare("DELETE FROM card_policy_matches WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)").run(id);
      this.db.prepare("DELETE FROM card_policy_waivers WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)").run(id);
      this.db.prepare("DELETE FROM card_policy_matches_v2 WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM card_policy_waivers_v2 WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM session_usage_samples WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM companion_capability_grants WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM run_events WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM runs WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM api_keys WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM tasks WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM task_relations WHERE project_id = ?").run(id); // card 3df86c87
      // pending_gate_ops is now a PERMANENT tombstone table (card e3e40167) — cascade explicitly, or a
      // deleted project's rows become an unbounded orphan class (see the schema doc).
      this.db.prepare("DELETE FROM pending_gate_ops WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM project_merge_gate_state WHERE project_id = ?").run(id); // card 6f13746c
      this.db.prepare("DELETE FROM project_host_settings WHERE project_id = ?").run(id); // card 0e742b2a
      this.db.prepare("DELETE FROM app_meta WHERE key LIKE ?").run(`mainline-watermark:${id}:%`); // card 4fa36502
      this.db.prepare("DELETE FROM app_meta WHERE key LIKE ?").run(`mainline-boot-alerted:${id}:%`); // card 05e7f246
      this.db.prepare("DELETE FROM app_meta WHERE key LIKE ?").run(`${MAINLINE_DIVERT_EPISODE_PREFIX}${id}:%`); // card c013e8a5
      this.db.prepare("DELETE FROM app_meta WHERE key LIKE ?").run(`${MAINLINE_DEFER_STREAK_PREFIX}${id}:%`); // card c013e8a5
      this.db.prepare("DELETE FROM app_meta WHERE key LIKE ?").run(`${WATERMARK_FINALIZE_SKIP_PREFIX}${id}:%`); // card 1d9674c9
      // @decision 2a6a292a round 21 (card aa7677fa round 3) — mainline_landed_commits.project_id is a
      // REFERENCES projects(id) FK, enforced (better-sqlite3 defaults foreign_keys=ON): delete the rows
      // first or the final `DELETE FROM projects` below throws for any project that has ever landed.
      this.db.prepare("DELETE FROM mainline_landed_commits WHERE project_id = ?").run(id);
      // @decision e8d4fdc3 — same FK-ordering requirement as mainline_landed_commits just above: this
      // table also REFERENCES projects(id).
      this.db.prepare("DELETE FROM batch_landed_worker_tips WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM app_meta WHERE key LIKE ?").run(`${GONE_BRANCH_LEDGER_BOUNDARY_PREFIX}${id}:%`); // card c13666c6 round 3
      this.db.prepare("DELETE FROM app_meta WHERE key LIKE ?").run(`${MAINLINE_BRANCH_TRUST_PREFIX}${id}:%`); // card 2a6a292a round 21
      // @decision 3a5c5d4a (round 5) — the pin is keyed by LITERAL repoPath, not projectId, so it can't
      // be swept by a `LIKE '<prefix>${id}:%'` like the mainline keys above; walk this project's own
      // small index instead to find which path-keyed rows belong to it.
      // @decision 3a5c5d4a (round 6) — owner-check (unpinCommondirTrustIfOwned) before retiring the real
      // pin: a STALE index row (left dangling by a pre-fix bug, or simply out of date) may by now point
      // at a path a DIFFERENT project owns — this project's own index entry is always safe to drop either way.
      // @decision 3a5c5d4a (round 6, M-1-dedupe) — `excludeWholeProject` so this project's OWN other
      // repoKeys (if any also name the same literal path) are never offered back to it as a "handoff" —
      // the whole project is going away, so none of its own repoKeys are a valid survivor.
      const indexPrefix = `commondir-trust-pin-index:${id}:`;
      for (const row of this.listMetaByPrefix(indexPrefix)) {
        this.unpinCommondirTrustIfOwned(id, row.key.slice(indexPrefix.length), row.value, { excludeWholeProject: true });
        this.deleteMeta(row.key);
      }
      // Card af08f7e8: delivered_credentials.project_id is a NOT NULL FK (enforced) with no session/agent
      // tie — deleteSession/deleteAgent never touch it (that's the point), but deleteProject genuinely
      // removes the project itself, so this must be cascaded explicitly or the transaction aborts.
      this.db.prepare("DELETE FROM delivered_credentials WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM sessions WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM agents WHERE project_id = ?").run(id);
      this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    });
    for (const sid of sessionIds) this.notifySessionChanged(sid);
    return { sessionIds };
  }
  /**
   * What a purge of this project would remove, as ordered {kind,count} pairs — read-only, the figures the
   * purge confirmation names. Counts rows by the same keys deleteProject deletes by.
   */
  projectPurgePreview(id: string): Array<{ kind: string; count: number }> {
    const n = (sql: string, ...args: unknown[]): number => (this.db.prepare(sql).get(...args) as { c: number }).c;
    const agents = "(SELECT id FROM agents WHERE project_id = ?)";
    const sessions = "(SELECT id FROM sessions WHERE project_id = ?)";
    return [
      { kind: "agents", count: n("SELECT COUNT(*) AS c FROM agents WHERE project_id = ?", id) },
      { kind: "sessions", count: n("SELECT COUNT(*) AS c FROM sessions WHERE project_id = ?", id) },
      { kind: "worktree rows", count: n("SELECT COUNT(*) AS c FROM sessions WHERE project_id = ? AND worktree_path IS NOT NULL", id) },
      { kind: "tasks", count: n("SELECT COUNT(*) AS c FROM tasks WHERE project_id = ?", id) },
      { kind: "orchestration events", count: n(`SELECT COUNT(*) AS c FROM orchestration_events WHERE manager_session_id IN ${sessions} OR worker_session_id IN ${sessions}`, id, id) },
      { kind: "schedules", count: n(`SELECT COUNT(*) AS c FROM schedules WHERE agent_id IN ${agents}`, id) },
      { kind: "runs", count: n("SELECT COUNT(*) AS c FROM runs WHERE project_id = ?", id) },
      { kind: "api keys", count: n("SELECT COUNT(*) AS c FROM api_keys WHERE project_id = ?", id) },
      { kind: "memory notes", count: n("SELECT COUNT(*) AS c FROM project_memory WHERE project_id = ?", id) },
      { kind: "event triggers", count: n(`SELECT COUNT(*) AS c FROM event_triggers WHERE project_id = ? OR agent_id IN ${agents}`, id, id) },
      { kind: "webhook endpoints", count: n(`SELECT COUNT(*) AS c FROM webhook_endpoints WHERE agent_id IN ${agents}`, id) },
      { kind: "poll jobs", count: n(`SELECT COUNT(*) AS c FROM poll_jobs WHERE agent_id IN ${agents}`, id) },
      { kind: "questions", count: n("SELECT COUNT(*) AS c FROM questions WHERE project_id = ?", id) },
      // Only the project-scoped connections deleteProject really removes: one still used by a poll job of
      // ANOTHER project's agent is kept (FK), so it is not counted.
      { kind: "connections", count: n(`SELECT COUNT(*) AS c FROM connections WHERE project_id = ? AND id NOT IN (SELECT connection_id FROM poll_jobs WHERE agent_id IS NULL OR agent_id NOT IN ${agents})`, id, id) },
      { kind: "project links", count: n("SELECT COUNT(*) AS c FROM project_links WHERE project_a_id = ? OR project_b_id = ?", id, id) },
    ];
  }
  /** Count of a project's sessions in processState 'live' or 'starting' — the archive/delete/purge guard
   *  ("stop the fleet first"); widened to 'starting' the same way countLiveSessionsForAgent was (0368c784). */
  countLiveSessionsInProject(id: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE project_id = ? AND process_state IN ('live', 'starting')").get(id) as { c: number }).c;
  }
  /**
   * A project's LIVE sessions that occupy a worktree (worktree_path set) — the repoPath-rebind guard's
   * work set. Rebinding the repo would strand these worktrees (they hang off the OLD repo), so a rebind
   * is refused while any exist (see checkRepoRebind).
   */
  listLiveWorktreeSessionsInProject(id: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE project_id = ? AND process_state = 'live' AND worktree_path IS NOT NULL")
      .all(id) as Row[]).map(toSession);
  }

  // --- platform config (daemon-GLOBAL tuning override; singleton row, JSON blob) ---
  /**
   * Read the daemon-global platform override blob. Returns `{}` when the singleton row is absent
   * (fresh/empty store) OR its JSON is unparseable — a corrupt blob must never wedge boot, so we
   * try/catch → `{}` (today's behavior: platform defaults). The caller threads the result into
   * resolveConfig's 2nd arg; it is NOT re-validated here (the human PATCH path validates on write).
   */
  getPlatformConfig(): PlatformConfigOverride {
    const r = this.db.prepare("SELECT override_json FROM platform_config WHERE id = 1").get() as Row | undefined;
    if (!r) return {};
    try {
      // Retired keys (e.g. `operatorEnabled`, card 7f6c1cbb) are dropped here so no caller ever sees one.
      const parsed = (JSON.parse((r.override_json as string) || "{}") as PlatformConfigOverride) ?? {};
      return typeof parsed === "object" ? stripRetiredPlatformConfigKeys(parsed) : {};
    } catch {
      return {};
    }
  }
  /** The stored override blob WITHOUT the retired-key strip — for the boot migration only (card 7f6c1cbb); null when absent/unparseable. */
  getPlatformConfigRaw(): Record<string, unknown> | null {
    const r = this.db.prepare("SELECT override_json FROM platform_config WHERE id = 1").get() as Row | undefined;
    if (!r) return null;
    try {
      const v = JSON.parse((r.override_json as string) || "{}") as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  /** True when the singleton row EXISTS but its JSON does not parse to an object — `getPlatformConfig()`
   *  reads that as `{}`, so a caller about to WRITE over it (the one-shot seed) must check this first. */
  isPlatformConfigCorrupt(): boolean {
    const r = this.db.prepare("SELECT override_json FROM platform_config WHERE id = 1").get() as Row | undefined;
    if (!r) return false;
    try {
      const v = JSON.parse((r.override_json as string) || "{}") as unknown;
      return v === null || typeof v !== "object" || Array.isArray(v);
    } catch {
      return true;
    }
  }
  /** Upsert the singleton platform override blob (validated by the caller); stamps updated_at. */
  setPlatformConfig(override: PlatformConfigOverride): void {
    this.db.prepare(
      `INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, @json, @updatedAt)
       ON CONFLICT(id) DO UPDATE SET override_json = @json, updated_at = @updatedAt`,
    ).run({ json: JSON.stringify(override ?? {}), updatedAt: new Date().toISOString() });
  }
  /**
   * Record ONE platform_config write into its bounded change history (card db1e3503) — the top-level
   * keys that actually differ between `before` and `after` (JSON-compared, so a same-value resubmit of an
   * untouched sibling never counts as a change), each changed key's prior + resulting value, the actor the
   * caller identifies (the write surface passes it — "human" today, since the human REST PATCH is
   * platform_config's only write surface), and a timestamp. A write where nothing actually differs (every
   * key JSON-equal) records NOTHING — there is no change to attribute. Callers pass `before` as whatever
   * `getPlatformConfig()` returned BEFORE the write this call is recording.
   */
  recordPlatformConfigChange(before: PlatformConfigOverride, after: PlatformConfigOverride, actor: string): void {
    const b = (before ?? {}) as Record<string, unknown>;
    const a = (after ?? {}) as Record<string, unknown>;
    const changedKeys: string[] = [];
    const prior: Record<string, unknown> = {};
    const next: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (JSON.stringify(b[key]) === JSON.stringify(a[key])) continue;
      changedKeys.push(key);
      if (b[key] !== undefined) prior[key] = b[key];
      if (a[key] !== undefined) next[key] = a[key];
    }
    if (changedKeys.length === 0) return;
    changedKeys.sort();
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO platform_config_history (id, changed_keys, prior_json, next_json, actor, created_at)
         VALUES (@id, @changedKeys, @priorJson, @nextJson, @actor, @createdAt)`,
      ).run({
        id: randomUUID(),
        changedKeys: JSON.stringify(changedKeys),
        priorJson: JSON.stringify(prior),
        nextJson: JSON.stringify(next),
        actor,
        createdAt: new Date().toISOString(),
      });
      // Ring buffer: keep only the PLATFORM_CONFIG_HISTORY_LIMIT most recent rows, pruned on every insert
      // (mirrors insertCompanionMessage's ring-buffer-on-insert pattern) so this can never grow unbounded.
      this.db.prepare(
        `DELETE FROM platform_config_history WHERE id NOT IN (
           SELECT id FROM platform_config_history ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`,
      ).run(PLATFORM_CONFIG_HISTORY_LIMIT);
    })();
  }
  /** The platform_config change history, newest first, capped at PLATFORM_CONFIG_HISTORY_LIMIT rows. */
  listPlatformConfigHistory(limit = PLATFORM_CONFIG_HISTORY_LIMIT): PlatformConfigHistoryEntry[] {
    const rows = this.db.prepare(
      "SELECT id, changed_keys, prior_json, next_json, actor, created_at FROM platform_config_history ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).all(Math.max(1, Math.min(limit, PLATFORM_CONFIG_HISTORY_LIMIT))) as Row[];
    return rows.map((r) => ({
      id: r.id as string,
      changedKeys: JSON.parse(r.changed_keys as string) as string[],
      prior: JSON.parse(r.prior_json as string) as Record<string, unknown>,
      next: JSON.parse(r.next_json as string) as Record<string, unknown>,
      actor: r.actor as string,
      createdAt: r.created_at as string,
    }));
  }

  // --- app_meta (daemon-GLOBAL key/value; one-time boot markers like the first-run setup auto-launch) ---
  /** Read a daemon-global meta value by key. Returns undefined when the key is unset (fresh install). */
  getMeta(key: string): string | undefined {
    const r = this.db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key) as Row | undefined;
    return r ? (r.value as string) : undefined;
  }
  /** ATOMIC compare-and-set claim on a meta key: one conditional upsert that writes `value` only when the
   *  key is absent or holds a DIFFERENT value. Returns true iff this call changed the row (i.e. the caller
   *  won the claim); false when the row already held `value`. */
  claimMeta(key: string, value: string): boolean {
    const r = this.db.prepare(
      `INSERT INTO app_meta (key, value, updated_at) VALUES (@key, @value, @updatedAt)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE app_meta.value <> excluded.value`,
    ).run({ key, value, updatedAt: new Date().toISOString() });
    return r.changes > 0;
  }
  /** Upsert a daemon-global meta value (stamps updated_at). Used for fire-exactly-once boot markers. */
  setMeta(key: string, value: string): void {
    this.db.prepare(
      `INSERT INTO app_meta (key, value, updated_at) VALUES (@key, @value, @updatedAt)
       ON CONFLICT(key) DO UPDATE SET value = @value, updated_at = @updatedAt`,
    ).run({ key, value, updatedAt: new Date().toISOString() });
  }
  /** Atomic compare-and-set: ONE statement that replaces the value only while it still equals `expected` (card 05e7f246 — an exactly-once claim). True = this caller won. */
  compareAndSetMeta(key: string, expected: string, next: string): boolean {
    return this.db.prepare("UPDATE app_meta SET value = @next, updated_at = @updatedAt WHERE key = @key AND value = @expected")
      .run({ key, expected, next, updatedAt: new Date().toISOString() }).changes === 1;
  }
  /** Every app_meta row whose key starts with `prefix` (LIKE prefix scan, escaped like {@link deleteMetaPrefix}). */
  listMetaByPrefix(prefix: string): Array<{ key: string; value: string }> {
    const escaped = prefix.replace(/[\\%_]/g, "\\$&");
    return (this.db.prepare("SELECT key, value FROM app_meta WHERE key LIKE ? ESCAPE '\\'").all(`${escaped}%`) as Row[]).map((r) => ({ key: r.key as string, value: r.value as string }));
  }
  /** Delete a daemon-global meta value (a no-op when unset). Used by a one-shot corrective reset to clear
   *  a fire-exactly-once marker so its guarded work re-runs on the next pass (e.g. re-priming the usage
   *  backfill after wiping the inflated samples — see UsageSampler.correctiveResetOnce). */
  deleteMeta(key: string): void {
    this.db.prepare("DELETE FROM app_meta WHERE key = ?").run(key);
  }
  /** Delete every app_meta row whose key starts with `prefix` (a LIKE prefix scan — SQLite can use the
   *  key PK's index for a trailing-wildcard-only pattern). `prefix` is escaped so a literal `%`/`_`/`\\`
   *  in it can never widen the match. Returns the number of rows removed (0 when none match). */
  private deleteMetaPrefix(prefix: string): number {
    const escaped = prefix.replace(/[\\%_]/g, "\\$&");
    return this.db.prepare("DELETE FROM app_meta WHERE key LIKE ? ESCAPE '\\'").run(`${escaped}%`).changes;
  }
  /** Purge every board-read snapshot a session left behind, at every real per-session removal point
   *  including the soft archive path, deliberately.
   *
   *  @decision 15bdb031
   *
   *  Idempotent; returns the count removed. */
  private purgeBoardReadSnapshots(sessionId: string): number {
    return this.deleteMetaPrefix(`${BOARD_READ_META_PREFIX}${sessionId}:`);
  }
  /** Copy a recycle predecessor's board-read snapshot(s) onto its successor (a NEW session id), so the
   *  successor's first delta is relative to the predecessor's last read. Same project only: nothing is
   *  copied unless predecessor and successor share a project, and only that project's snapshot is copied —
   *  except for a `platform` successor, whose snapshots are per-project reads of its own lineage.
   *  Never overwrites a snapshot the successor already holds.
   *
   *  @decision 53d7f982 */
  private inheritBoardReadSnapshots(predecessorId: string, successor: Session): number {
    const pred = this.getSession(predecessorId);
    if (!pred || pred.projectId !== successor.projectId) return 0;
    const prefix = `${BOARD_READ_META_PREFIX}${predecessorId}:`;
    let n = 0;
    for (const { key, value } of this.listMetaByPrefix(prefix)) {
      const projectId = key.slice(prefix.length);
      if (successor.role !== "platform" && projectId !== successor.projectId) continue;
      const newKey = `${BOARD_READ_META_PREFIX}${successor.id}:${projectId}`;
      if (this.getMeta(newKey) !== undefined) continue;
      this.setMeta(newKey, value);
      n++;
    }
    return n;
  }
  /** Reclaim board-read snapshots that can no longer be used: the session row is gone, or it has been
   *  archived since before `cutoffIso` (never resumed in that window). Run at boot. Returns rows removed.
   *
   *  @decision 53d7f982 */
  sweepStaleBoardReadSnapshots(cutoffIso: string): number {
    let removed = 0;
    for (const { key } of this.listMetaByPrefix(BOARD_READ_META_PREFIX)) {
      const sid = key.slice(BOARD_READ_META_PREFIX.length).split(":")[0];
      const row = this.db.prepare("SELECT archived_at FROM sessions WHERE id = ?").get(sid) as Row | undefined;
      const stale = !row || (row.archived_at != null && (row.archived_at as string) < cutoffIso);
      if (stale) { this.deleteMeta(key); removed++; }
    }
    return removed;
  }

  // --- preset prompts (GLOBAL "terminal action-buttons" store; human/UI REST only, no MCP path) ---
  /** The whole global list, ordered by position (rowid breaks same-position ties → stable insertion order). */
  listPresetPrompts(): PresetPrompt[] {
    return (this.db.prepare("SELECT * FROM preset_prompts ORDER BY position, rowid").all() as Row[]).map(toPresetPrompt);
  }
  getPresetPrompt(id: string): PresetPrompt | undefined {
    const r = this.db.prepare("SELECT * FROM preset_prompts WHERE id = ?").get(id) as Row | undefined;
    return r ? toPresetPrompt(r) : undefined;
  }
  /** Create a preset, APPENDING it at the end (position = MAX(position)+1, or 0 on an empty list). Mints
   *  the id + timestamps and returns the stored row (mirrors createApiKey's "db owns the new row" shape). */
  createPresetPrompt(input: { label: string; prompt: string }): PresetPrompt {
    const max = (this.db.prepare("SELECT MAX(position) AS m FROM preset_prompts").get() as { m: number | null }).m;
    const now = new Date().toISOString();
    const p: PresetPrompt = {
      id: randomUUID(), label: input.label, prompt: input.prompt,
      position: (max == null ? -1 : max) + 1, createdAt: now, updatedAt: now,
    };
    this.db.prepare(
      `INSERT INTO preset_prompts (id,label,prompt,position,created_at,updated_at)
       VALUES (@id,@label,@prompt,@position,@createdAt,@updatedAt)`,
    ).run(p);
    return p;
  }
  /** Partial edit (label / prompt / position) — provided fields are written, omitted are left as-is;
   *  stamps updated_at whenever anything changes. No-op (no updated_at bump) when the patch is empty. */
  updatePresetPrompt(id: string, patch: { label?: string; prompt?: string; position?: number }): void {
    const cols: Record<string, unknown> = { label: patch.label, prompt: patch.prompt, position: patch.position };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const set = [...names.map((c) => `${c} = ?`), "updated_at = ?"].join(", ");
    this.db.prepare(`UPDATE preset_prompts SET ${set} WHERE id = ?`)
      .run(...names.map((c) => cols[c]), new Date().toISOString(), id);
  }
  /** Delete a preset. Idempotent on a missing id (DELETE … WHERE matches nothing). */
  deletePresetPrompt(id: string): void {
    this.db.prepare("DELETE FROM preset_prompts WHERE id = ?").run(id);
  }

  // --- preset prompt SUGGESTIONS ("Suggested from your usage"; deduped write, pending→adopted|dismissed) ---
  /** PENDING suggestions only, ordered by position (rowid breaks same-position ties → stable order).
   *  Adopted/dismissed rows are kept (they back the dedupe) but never listed. */
  listPresetPromptSuggestions(): PresetPromptSuggestion[] {
    return (this.db.prepare("SELECT * FROM preset_prompt_suggestions WHERE status = 'pending' ORDER BY position, rowid")
      .all() as Row[]).map(toPresetPromptSuggestion);
  }
  getPresetPromptSuggestion(id: string): PresetPromptSuggestion | undefined {
    const r = this.db.prepare("SELECT * FROM preset_prompt_suggestions WHERE id = ?").get(id) as Row | undefined;
    return r ? toPresetPromptSuggestion(r) : undefined;
  }
  /** DEDUPED write (the load-bearing "no re-nag" rule): a no-op returning {deduped:true,reason} when the
   *  normalized (trimmed) prompt already matches EITHER an existing preset_prompts row OR ANY existing
   *  suggestion row (pending|adopted|dismissed). Only a genuinely-novel prompt inserts a new PENDING
   *  suggestion (appended at MAX(position)+1). Returns {deduped:false, suggestion} on a fresh insert. */
  suggestPresetPrompt(input: { label: string; prompt: string; rationale?: string | null }):
    | { deduped: false; suggestion: PresetPromptSuggestion }
    | { deduped: true; reason: string } {
    const normalized = input.prompt.trim();
    const presetHit = this.db.prepare("SELECT 1 FROM preset_prompts WHERE TRIM(prompt) = ? LIMIT 1").get(normalized);
    if (presetHit) return { deduped: true, reason: "a preset prompt with this text already exists" };
    const suggHit = this.db.prepare("SELECT 1 FROM preset_prompt_suggestions WHERE TRIM(prompt) = ? LIMIT 1").get(normalized);
    if (suggHit) return { deduped: true, reason: "this prompt has already been suggested" };
    const max = (this.db.prepare("SELECT MAX(position) AS m FROM preset_prompt_suggestions").get() as { m: number | null }).m;
    const now = new Date().toISOString();
    const s: PresetPromptSuggestion = {
      id: randomUUID(), label: input.label, prompt: input.prompt, rationale: input.rationale ?? null,
      status: "pending", position: (max == null ? -1 : max) + 1, createdAt: now, updatedAt: now,
    };
    this.db.prepare(
      `INSERT INTO preset_prompt_suggestions (id,label,prompt,rationale,status,position,created_at,updated_at)
       VALUES (@id,@label,@prompt,@rationale,@status,@position,@createdAt,@updatedAt)`,
    ).run(s);
    return { deduped: false, suggestion: s };
  }
  /** Adopt a pending suggestion: mint a REAL preset_prompt from its label+prompt, mark the suggestion
   *  'adopted' (KEPT — backs the dedupe), and return the created preset. Returns undefined when no
   *  suggestion has that id; throws if it isn't pending (already adopted/dismissed). */
  adoptPresetPromptSuggestion(id: string): PresetPrompt | undefined {
    const s = this.getPresetPromptSuggestion(id);
    if (!s) return undefined;
    if (s.status !== "pending") throw new Error(`suggestion ${id} is already ${s.status}`);
    const created = this.createPresetPrompt({ label: s.label, prompt: s.prompt });
    this.db.prepare("UPDATE preset_prompt_suggestions SET status = 'adopted', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
    return created;
  }
  /** Dismiss a pending suggestion: mark it 'dismissed' (KEPT — backs the dedupe). Returns false when no
   *  suggestion has that id (so REST can 404); throws if it isn't pending. */
  dismissPresetPromptSuggestion(id: string): boolean {
    const s = this.getPresetPromptSuggestion(id);
    if (!s) return false;
    if (s.status !== "pending") throw new Error(`suggestion ${id} is already ${s.status}`);
    this.db.prepare("UPDATE preset_prompt_suggestions SET status = 'dismissed', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
    return true;
  }

  // --- companion authorization (durable session↔chat bindings + per-binding sender allowlist) ---
  // HUMAN-managed only (loopback REST); NO MCP path — the security store deciding who may reach a
  // chat-native companion session. Mirrors the preset/api-key accessor shape (db owns id + timestamps).
  /** Every durable binding (GLOBAL / daemon-wide). Ordered by created_at for a stable admin list. */
  listCompanionBindings(): CompanionBinding[] {
    return (this.db.prepare("SELECT * FROM companion_bindings ORDER BY created_at, rowid").all() as Row[]).map(toCompanionBinding);
  }
  /** ONE session's own bindings (every channel it's bound on) — the scoped read the companion's own
   *  introspection surface uses (`my_context`, mcp/orchestration.ts), so a companion reading its own
   *  channel binding never needs the global list. */
  getCompanionBindingsForSession(sessionId: string): CompanionBinding[] {
    return (this.db.prepare("SELECT * FROM companion_bindings WHERE session_id = ? ORDER BY channel")
      .all(sessionId) as Row[]).map(toCompanionBinding);
  }
  /**
   * Upsert a binding KEYED ON (session_id, channel) (multi-channel: one binding per session PER channel):
   * a re-bind of the SAME session on the SAME channel updates its chat_id/scope in place, while a binding
   * on a DIFFERENT channel is ADDED alongside (so writing a Telegram binding never clobbers the session's
   * in-app one). A DIFFERENT session claiming an already-bound (channel, chat_id) route hits the UNCHANGED
   * UNIQUE route index and THROWS (a SqliteError) — still at most one session per route, by construction
   * (the caller/REST surfaces this as a 409). Stamps created_at on first insert; keeps it on update
   * (ON CONFLICT touches only chat_id/scope — channel is part of the conflict key). Returns the stored row.
   *
   * `flagged_non_private` is computed via the SAME shared predicate `isLikelyGroupTelegramChatId` (card
   * 61e33b99, companion/types.ts) the boot-time check (`preFlagLikelyGroupDmBindings`, factory.ts) applies
   * — a `dm`-scope binding whose Telegram chatId is a negative integer is flagged in THIS write, not left
   * to the reactive `warnUnconfirmedDirectInbound` path or the next boot. This is THE write chokepoint for
   * every binding write in the daemon (REST bind, pairing-code dm-bind redemption, the env bootstrap seed,
   * the provision endpoint all call this one method) — fixing it here fixes all of them. A re-bind with a
   * genuine fix (scope "group", or a real positive chatId) — i.e. the chatId or scope actually CHANGES —
   * still computes the flag fresh from shape in the SAME write, same as before; what's DIFFERENT (card
   * c7d7b43a, below) is a SAME-ROUTE re-bind (chatId AND scope both unchanged, including a bare
   * resubmission of the same values): that no longer recomputes from shape at all, so it can never
   * silently clear a flag `flagCompanionBindingNonPrivate` set at runtime.
   *
   * @decision 61e33b99 — never compute this write's flag from a different predicate than the boot-time
   * check uses; never let a re-bind clear the flag without re-deriving it from the SAME predicate.
   *
   * A `dm`-scope Telegram chatId that isn't numeric AT ALL (e.g. "@somechannel") is REFUSED outright —
   * `InvalidTelegramChatIdError` — rather than merely flagged: unlike a negative-integer chatId (a real
   * Telegram group id a human might still want to re-bind as scope "group"), there is no legitimate
   * private chatId this could ever be.
   *
   * @decision 94754bbe — never let a dm-scope Telegram chatId that fails `isNonNumericTelegramChatId`
   * reach the INSERT — refuse it at this same chokepoint, never widen the refusal past "dm" scope.
   *
   * @decision 3d19ecc7 — the SAME write also marks `companion_config.bindings_seeded` for `input.sessionId`,
   * in the SAME transaction; never mark it from an individual CALLER instead (factory.ts/provision used to,
   * independently — the exact two-path asymmetry this closed), and never mark a refused (throw) write.
   *
   * @decision c7d7b43a — a SAME-ROUTE re-bind (chat_id AND scope both unchanged) must never clear a flag set
   * at RUNTIME by `flagCompanionBindingNonPrivate`; only an actual chatId/scope change may reset it. See the
   * decision record for the laundering this closes.
   */
  upsertCompanionBinding(input: { sessionId: string; scope?: "dm" | "group" } & CompanionRoute): CompanionBinding {
    const scope = input.scope ?? "dm";
    if (scope === "dm" && isNonNumericTelegramChatId(input.channel, input.chatId)) {
      throw new InvalidTelegramChatIdError(
        `a dm-scope ${input.channel} binding's chatId must be numeric (Telegram's private-chat id scheme) — got ${JSON.stringify(input.chatId)}; bind it with scope "group" instead, or supply the chat's real numeric id`,
      );
    }
    const existing = this.db.prepare("SELECT created_at, chat_id, scope, flagged_non_private FROM companion_bindings WHERE session_id = ? AND channel = ?").get(input.sessionId, input.channel) as Row | undefined;
    const createdAt = (existing?.created_at as string) ?? new Date().toISOString();
    const shapeFlagged = scope === "dm" && isLikelyGroupTelegramChatId(input.channel, input.chatId);
    // card c7d7b43a: same chatId AND same scope as the existing row ⇒ nothing about the route actually
    // changed, so a runtime-set flag (independent of shape) must survive; anything else recomputes fresh.
    const isSameRoute = existing !== undefined && existing.chat_id === input.chatId && ((existing.scope as string | null) ?? "dm") === scope;
    const existingFlagged = isSameRoute && Number(existing?.flagged_non_private ?? 0) !== 0;
    const flaggedNonPrivate = shapeFlagged || existingFlagged;
    const b: CompanionBinding = { sessionId: input.sessionId, channel: input.channel, chatId: input.chatId, scope, createdAt, flaggedNonPrivate };
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO companion_bindings (session_id, channel, chat_id, scope, created_at, flagged_non_private)
         VALUES (@sessionId, @channel, @chatId, @scope, @createdAt, @flaggedNonPrivate)
         ON CONFLICT(session_id, channel) DO UPDATE SET chat_id = @chatId, scope = @scope, flagged_non_private = @flaggedNonPrivate`,
      ).run({ sessionId: b.sessionId, channel: b.channel, chatId: b.chatId, scope: b.scope, createdAt: b.createdAt, flaggedNonPrivate: flaggedNonPrivate ? 1 : 0 });
      // card 3d19ecc7: no-op (0 rows) when there's no companion_config row yet for this session, or it's
      // already marked — see this method's own doc above for why this is the one place that marks it.
      this.db.prepare("UPDATE companion_config SET bindings_seeded = 1, updated_at = ? WHERE session_id = ? AND bindings_seeded = 0")
        .run(new Date().toISOString(), input.sessionId);
    })();
    return b;
  }
  /**
   * Persist that `sessionId`'s `dm`-scope binding on `channel` has been observed receiving an inbound the
   * channel did NOT confirm as private (card 7578dea2) — the durable half of chat-gateway.ts's
   * `warnUnconfirmedDirectInbound` once-per-route log, so the flag (a) survives a restart and (b) can gate
   * outbound delivery + surface on the binding list without depending on that in-memory warned-set alone.
   * Idempotent (a repeat call on an already-flagged binding is a no-op); a no-op if the binding no longer
   * exists (already unbound or re-bound to a different route since the inbound that triggered this call).
   */
  flagCompanionBindingNonPrivate(sessionId: string, channel: string): void {
    this.db.prepare("UPDATE companion_bindings SET flagged_non_private = 1 WHERE session_id = ? AND channel = ?").run(sessionId, channel);
  }
  /**
   * Persist a `companion_unbound_route_refused` durable event (card 1b0df437) — the durable half of
   * `chat-gateway.ts`'s `warnUnboundRouteRefused` once-per-(session,route) console warning, so a
   * `route-unbound` delivery refusal (no live binding at all, e.g. a stale/bad companion HOME) leaves an
   * audit trail even though there's no binding row here to flag the way `flagCompanionBindingNonPrivate`
   * does. Filed under `sessionId`; `detail` carries { channel, chatId }.
   */
  recordCompanionUnboundRouteRefused(sessionId: string, channel: string, chatId: string): void {
    this.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: sessionId, kind: "companion_unbound_route_refused", detail: { channel, chatId } });
  }
  /**
   * Delete a binding by session id, or (when `channel` is given) only that session's binding on that ONE
   * channel — the other channels' bindings are untouched. Idempotent either way. CASCADE-clears that
   * scope's allowlisted senders AND unconsumed pairing codes in the SAME transaction: a re-bind of the
   * same (session, channel) must start with an EMPTY allowlist, never inherit a prior grant. See
   * (@decision sha:30e21585) for the full-vs-per-channel grant-cascade distinction.
   */
  deleteCompanionBinding(sessionId: string, channel?: string): void {
    if (channel !== undefined) {
      this.db.transaction(() => {
        this.db.prepare("DELETE FROM companion_bindings WHERE session_id = ? AND channel = ?").run(sessionId, channel);
        this.db.prepare("DELETE FROM companion_allowed_senders WHERE session_id = ? AND channel = ?").run(sessionId, channel);
        this.db.prepare("DELETE FROM companion_pairing_codes WHERE session_id = ? AND channel = ?").run(sessionId, channel);
      })();
      return;
    }
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM companion_bindings WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM companion_allowed_senders WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM companion_pairing_codes WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM companion_capability_grants WHERE session_id = ?").run(sessionId);
    })();
  }
  /** A session's per-binding allowlisted senders (the group-scope allowlist). Ordered for a stable list. */
  listAllowedSenders(sessionId: string): CompanionAllowedSender[] {
    return (this.db.prepare("SELECT * FROM companion_allowed_senders WHERE session_id = ? ORDER BY created_at, rowid")
      .all(sessionId) as Row[]).map(toCompanionAllowedSender);
  }
  /**
   * The load-bearing authz predicate for a GROUP-scoped binding: is `senderId` on `sessionId`'s
   * allowlist for `channel`? A pure existence check over the unique (session_id, channel, sender_id)
   * key — no row ⇒ false (REJECT). Used by the db-backed CompanionAuth in companion/auth.ts.
   */
  isSenderAllowed(sessionId: string, channel: string, senderId: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM companion_allowed_senders WHERE session_id = ? AND channel = ? AND sender_id = ? LIMIT 1",
    ).get(sessionId, channel, senderId);
  }
  /** Add (or re-add, upserting the label) an allowlisted sender. Unique per (session_id, channel,
   *  sender_id): a repeat add updates the label rather than erroring. Returns the stored row. */
  addAllowedSender(input: { sessionId: string; channel: string; senderId: string; label?: string | null }): CompanionAllowedSender {
    const existing = this.db.prepare(
      "SELECT id, created_at FROM companion_allowed_senders WHERE session_id = ? AND channel = ? AND sender_id = ?",
    ).get(input.sessionId, input.channel, input.senderId) as Row | undefined;
    const s: CompanionAllowedSender = {
      id: (existing?.id as string) ?? randomUUID(),
      sessionId: input.sessionId, channel: input.channel, senderId: input.senderId,
      label: input.label ?? null, createdAt: (existing?.created_at as string) ?? new Date().toISOString(),
    };
    this.db.prepare(
      `INSERT INTO companion_allowed_senders (id, session_id, channel, sender_id, label, created_at)
       VALUES (@id, @sessionId, @channel, @senderId, @label, @createdAt)
       ON CONFLICT(session_id, channel, sender_id) DO UPDATE SET label = @label`,
    ).run(s);
    return s;
  }
  /** Remove an allowlisted sender by id (idempotent — a missing id matches nothing). */
  removeAllowedSender(id: string): void {
    this.db.prepare("DELETE FROM companion_allowed_senders WHERE id = ?").run(id);
  }

  // --- companion DM-pairing (SECURITY): owner-minted, single-use, short-TTL, rate-limited enrollment ---
  // HUMAN-managed mint (loopback REST) only; NO MCP path. The redemption txn below is the ONE place a
  // pairing code turns into a durable grant, applied ATOMICALLY with consuming the code.
  /**
   * Mint a one-time pairing code targeted at `sessionId` + `grantType`, valid for `ttlMs`. Stores only the
   * SALTED HASH + salt (never plaintext); returns the plaintext ONCE for the human. `nowMs` is the injected
   * clock (epoch ms) so minted_at/expires_at are deterministic in tests.
   */
  mintPairingCode(input: { sessionId: string; channel: string; grantType: "dm-bind" | "group-sender"; ttlMs: number }, nowMs: number): { codeId: string; code: string; expiresAt: string } {
    this.purgeExpiredPairingCodes(nowMs); // opportunistic housekeeping — expired codes are dead weight (TTL rejects them anyway)
    const minted = mintPairingToken(); // { id, plaintext (pair_<id>.<secret>), salt, hash }
    const expiresMs = nowMs + input.ttlMs;
    this.db.prepare(
      `INSERT INTO companion_pairing_codes (code_id, session_id, channel, grant_type, code_hash, code_salt, minted_at, expires_at, consumed_at, consumed_by)
       VALUES (@codeId, @sessionId, @channel, @grantType, @hash, @salt, @mintedAt, @expiresAt, NULL, NULL)`,
    ).run({ codeId: minted.id, sessionId: input.sessionId, channel: input.channel, grantType: input.grantType, hash: minted.hash, salt: minted.salt, mintedAt: nowMs, expiresAt: expiresMs });
    return { codeId: minted.id, code: minted.plaintext, expiresAt: new Date(expiresMs).toISOString() };
  }
  /** Read one pairing code row by id (test/admin read; returns the raw persisted shape or undefined). */
  getPairingCodeById(codeId: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT * FROM companion_pairing_codes WHERE code_id = ?").get(codeId) as Row | undefined;
  }
  /** Drop every expired code (housekeeping; idempotent). `nowMs` is the injected clock. */
  purgeExpiredPairingCodes(nowMs: number): void {
    this.db.prepare("DELETE FROM companion_pairing_codes WHERE expires_at < ?").run(nowMs);
  }
  /**
   * Redeem a pairing code — the SECURITY-CRITICAL atomic path. In ONE transaction: (1) a lockout gate that
   * rejects WITHOUT loading a code while (channel, senderId) is locked; (2) load + constant-time verify +
   * unexpired/unconsumed/grant-type/session/channel checks; (3) on success, apply the grant from the
   * AUTHENTICATED metadata (dm binding upsert OR group allowlist add) AND consume the code, then clear the
   * attempt counter; (4) on ANY failure, bump the per-(channel, senderId) attempt counter (locking out at
   * `maxAttempts`) and return the SAME silent `rejected` (no oracle). A grant-write collision (e.g. the
   * UNIQUE route index) is contained as `rejected` and leaves the code UNCONSUMED (the grant never landed).
   */
  redeemPairingCode(input: {
    codeId: string; secret: string; channel: string; senderId: string; chatId: string;
    expectedGrantType: "dm-bind" | "group-sender"; bindingSessionId?: string;
    maxAttempts: number; windowMs: number; lockoutMs: number;
  }, nowMs: number): PairingRedeemResult {
    return this.db.transaction((): PairingRedeemResult => {
      // (1) Lockout gate — reject before even loading a code while locked out.
      const attempt = this.db.prepare(
        "SELECT attempts, window_start, locked_until FROM companion_pairing_attempts WHERE channel = ? AND sender_id = ?",
      ).get(input.channel, input.senderId) as Row | undefined;
      if (isLockedOut(rowToLockoutState(attempt), nowMs)) return { outcome: "rejected" };

      // (2) Load + validate. Every check folds into one boolean so a failure is INDISTINGUISHABLE.
      const code = this.db.prepare("SELECT * FROM companion_pairing_codes WHERE code_id = ?").get(input.codeId) as Row | undefined;
      const valid = !!code
        && code.consumed_at == null
        && nowMs < (code.expires_at as number)
        && (code.channel as string) === input.channel
        && (code.grant_type as string) === input.expectedGrantType
        // card 98ac6687: checked whenever the caller supplies one, for EITHER grant type — group-sender's
        // caller always supplies the existing group binding's session; dm-bind's caller (chat-gateway.ts)
        // now supplies the redeeming gateway's OWN session, so a code minted for a different session is
        // refused rather than silently binding a foreign session into this chat. group-sender stays
        // FAIL-CLOSED even when `bindingSessionId` is undefined (never skip the check for that grant
        // type); `undefined` only opts OUT the check for dm-bind, where a test fixture may deliberately
        // drive many sessions through one shared gateway.
        && ((input.expectedGrantType === "group-sender" || input.bindingSessionId !== undefined)
          ? (code.session_id as string) === input.bindingSessionId
          : true)
        && verifySecret(input.secret, code.code_salt as string, code.code_hash as string);
      if (!valid) {
        this.recordPairingFailure(input.channel, input.senderId, nowMs, input.maxAttempts, input.windowMs, input.lockoutMs, attempt);
        return { outcome: "rejected" };
      }

      // (3) Apply the grant from the AUTHENTICATED metadata (never a body-supplied id) + consume, atomically.
      const sessionId = code!.session_id as string;
      const consume = () => this.db.prepare(
        "UPDATE companion_pairing_codes SET consumed_at = ?, consumed_by = ? WHERE code_id = ?",
      ).run(nowMs, input.senderId, input.codeId);
      if (input.expectedGrantType === "dm-bind") {
        // SILENT-TAKEOVER REFUSAL: a dm-bind code must never rebind/repurpose a session that is ALREADY
        // bound to a DIFFERENT chat ON THE SAME CHANNEL being redeemed — that would silently lock out its
        // current owner. Refuse conservatively (same no-oracle reject, code UNCONSUMED, NO counter bump —
        // the secret was valid, this is a safety refusal not a guess); the human clears the old binding via
        // the REST admin first to move it. A no-existing-binding-on-this-channel or an exact-same-chat
        // re-pair (idempotent) is allowed through. Scoped to `input.channel` (card 4c9ef86d) — the table is
        // multi-channel (companion_bindings' own `idx_companion_bindings_session_channel` unique index is
        // (session_id, channel)), and provisioning always writes an in-app binding (chatId = sessionId), so
        // an UNSCOPED lookup here always found that row and silently rejected every Telegram dm-bind on a
        // provisioned companion. A takeover on a DIFFERENT channel from the one already bound is not a
        // takeover at all — it's a session acquiring a second route — so it must stay allowed through.
        const prior = this.db.prepare("SELECT chat_id FROM companion_bindings WHERE session_id = ? AND channel = ?")
          .get(sessionId, input.channel) as Row | undefined;
        if (prior && (prior.chat_id as string) !== input.chatId) return { outcome: "rejected" };
        let binding;
        try {
          binding = this.upsertCompanionBinding({ sessionId, channel: input.channel, chatId: input.chatId, scope: "dm" });
        } catch (err) {
          // card 94754bbe: distinguish-but-never-leak. The REMOTE reply must stay the SAME silent `rejected`
          // either way (no pairing oracle) — but a non-numeric-chatId refusal is a daemon-side SETUP signal
          // worth a loud log (structurally unreachable from a real Telegram inbound, whose chat.id is always
          // numeric — see companion/telegram.ts's normalizeTelegramMessage — so this only ever fires for an
          // adapter bug or a hand-crafted test), unlike the UNIQUE-route-index race below it, which is a
          // routine, expected contention case not worth logging.
          if (err instanceof InvalidTelegramChatIdError) {
            console.error(`[companion] dm-bind pairing redemption REFUSED for session ${sessionId.slice(0, 8)} on ${input.channel}: ${err.message}`);
          }
          // The UNIQUE (channel, chat_id) route index (a stale in-memory map raced the db). Contain it as
          // the same silent reject; the code stays UNCONSUMED so a legitimate re-try can still land.
          return { outcome: "rejected" };
        }
        consume();
        this.clearPairingAttempts(input.channel, input.senderId);
        return { outcome: "bound", sessionId: binding.sessionId, channel: binding.channel, chatId: binding.chatId, scope: binding.scope, flaggedNonPrivate: binding.flaggedNonPrivate };
      }
      try {
        this.addAllowedSender({ sessionId, channel: input.channel, senderId: input.senderId });
      } catch {
        // Symmetric with the dm-bind path: contain any grant-write throw as the same silent reject (code
        // left UNCONSUMED). The add is an idempotent upsert today, so this is a belt-and-suspenders guard.
        return { outcome: "rejected" };
      }
      consume();
      this.clearPairingAttempts(input.channel, input.senderId);
      return { outcome: "sender-added", sessionId };
    })();
  }
  /** Bump the failed-attempt counter for (channel, senderId), locking out at `maxAttempts` — delegates the
   *  actual sliding-window/lockout math to the shared primitive (security/lockout.ts), which also backs
   *  the Phase C gateway-auth lockout below. Called ONLY inside redeemPairingCode's txn. */
  private recordPairingFailure(channel: string, senderId: string, nowMs: number, maxAttempts: number, windowMs: number, lockoutMs: number, existing?: Row): void {
    const next = computeFailureUpdate(rowToLockoutState(existing), nowMs, { maxAttempts, windowMs, lockoutMs });
    this.db.prepare(
      `INSERT INTO companion_pairing_attempts (channel, sender_id, attempts, window_start, locked_until)
       VALUES (@channel, @senderId, @attempts, @windowStart, @lockedUntil)
       ON CONFLICT(channel, sender_id) DO UPDATE SET attempts = @attempts, window_start = @windowStart, locked_until = @lockedUntil`,
    ).run({ channel, senderId, attempts: next.attempts, windowStart: next.windowStart, lockedUntil: next.lockedUntil });
  }
  /** Clear the attempt/lockout row for (channel, senderId) — a successful redemption wipes the strikes. */
  private clearPairingAttempts(channel: string, senderId: string): void {
    this.db.prepare("DELETE FROM companion_pairing_attempts WHERE channel = ? AND sender_id = ?").run(channel, senderId);
  }

  // --- companion home channel (the proactive/outbound "where to reach the owner" target; app_meta JSON,
  // PER-SESSION — see COMPANION_HOME_KEY_PREFIX doc) ---
  /** The stored home channel target for ONE companion session, or null when unset/corrupt (never throws). */
  getCompanionHome(sessionId: string): CompanionRoute | null {
    const raw = this.getMeta(COMPANION_HOME_KEY_PREFIX + sessionId);
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as { channel?: unknown; chatId?: unknown };
      if (v && typeof v.channel === "string" && typeof v.chatId === "string") return { channel: v.channel, chatId: v.chatId };
    } catch { /* corrupt blob ⇒ null (like getPlatformConfig) */ }
    return null;
  }
  /** Upsert the home channel target for ONE companion session (its own app_meta JSON key). */
  setCompanionHome(sessionId: string, home: CompanionRoute): void {
    this.setMeta(COMPANION_HOME_KEY_PREFIX + sessionId, JSON.stringify({ channel: home.channel, chatId: home.chatId }));
  }
  /** Clear ONE companion session's home channel target — that companion's proactive HEARTBEAT turns OFF
   *  (heartbeat.ts's tick() reads null ⇒ no route ⇒ nothing to chat_reply), never another session's home. */
  clearCompanionHome(sessionId: string): void {
    this.deleteMeta(COMPANION_HOME_KEY_PREFIX + sessionId);
  }

  // --- wedged-worktree tracking (task dea6728e; app_meta JSON array) — SLOW retry, not permanent skip ---
  /** The RAW, UNCOLLAPSED stored array (parsed + shape-validated, never folded). Every WRITE method
   *  below filters/replaces against THIS — never the public, collapsed {@link listWedgedWorktrees} — so
   *  a write can actually remove every duplicate raw row sharing an identity, not just the one it
   *  matched. Corrupt/missing blob → empty (never throws). */
  private rawWedgedWorktrees(): WedgedWorktreeEntry[] {
    const raw = this.getMeta(WORKTREE_WEDGED_KEY);
    if (!raw) return [];
    try {
      const v: unknown = JSON.parse(raw);
      if (Array.isArray(v)) {
        return v.filter(
          (e): e is WedgedWorktreeEntry =>
            !!e && typeof e.worktreePath === "string" && typeof e.repoPath === "string" &&
            typeof e.firstWedgedAt === "string" && typeof e.lastAttemptAt === "string" &&
            typeof e.attempts === "number" && typeof e.reason === "string" && typeof e.needsHuman === "boolean",
        );
      }
    } catch { /* corrupt blob ⇒ empty (like getPlatformConfig) */ }
    return [];
  }
  /** Every currently-tracked wedged worktree dir, COLLAPSED to one entry per real directory via the
   *  shared {@link collapseWedgedByIdentity} fold — see its own doc for the fail-closed field rules, and
   *  `docs/decisions/40b63f1c-boot-reconcile-worktree-protection-keyed-on-path-not-row.md`'s Round 3 for
   *  why this must be unconditional (the background sweep's own arm/disarm logic and boot-reconcile's
   *  own reporting read this list directly, with no gate of their own). */
  listWedgedWorktrees(): WedgedWorktreeEntry[] {
    return collapseWedgedByIdentity(this.rawWedgedWorktrees());
  }
  /** The tracked entry for `worktreePath`, or undefined if it isn't (currently) wedged.
   *
   * @decision 40b63f1c — wedge lookups are identity-keyed, never raw `===` (card 1243e342): a cross-boot
   * casing drift can alias `worktreePath` to a differently-spelled stored entry for the same dir. The
   * stored field itself stays the original raw string — only this comparison is normalized. */
  getWedgedWorktree(worktreePath: string): WedgedWorktreeEntry | undefined {
    const key = worktreeIdentityKey(worktreePath);
    // listWedgedWorktrees() is already collapsed (at most one entry per identity) — plain first-match is
    // correct by construction here; there is no separate collapse logic left to drift from it.
    return this.listWedgedWorktrees().find((e) => worktreeIdentityKey(e.worktreePath) === key);
  }
  /**
   * Record ONE more failed (killed/timed-out) removal attempt against `worktreePath` — upsert: a first
   * sighting creates the entry (`attempts:1`, `needsHuman:false`); a repeat bumps `attempts` and
   * `lastAttemptAt` while keeping the original `firstWedgedAt` (so age-based give-up policy in the
   * caller can measure how long it's been wedged). Returns the updated entry so the caller can decide
   * (using its own give-up thresholds) whether to call {@link markWorktreeNeedsHuman}. Pure bookkeeping —
   * this method itself never decides give-up; that policy lives in SessionService.
   *
   * @decision 40b63f1c — "existing" is the COLLAPSED view (card 1243e342), never raw first-match, so a
   * write against a legacy identity-duplicate pair normalizes it fail-closed instead of erasing a park;
   * the write still replaces every RAW row sharing this identity, via `rawWedgedWorktrees()`.
   */
  recordWorktreeWedgeAttempt(worktreePath: string, repoPath: string, reason: string): WedgedWorktreeEntry {
    const now = new Date().toISOString();
    const key = worktreeIdentityKey(worktreePath);
    const raw = this.rawWedgedWorktrees();
    const existing = this.getWedgedWorktree(worktreePath);
    const updated: WedgedWorktreeEntry = existing
      ? { ...existing, repoPath, lastAttemptAt: now, attempts: existing.attempts + 1, reason }
      : { worktreePath, repoPath, firstWedgedAt: now, lastAttemptAt: now, attempts: 1, reason, needsHuman: false };
    this.setMeta(WORKTREE_WEDGED_KEY, JSON.stringify([...raw.filter((e) => worktreeIdentityKey(e.worktreePath) !== key), updated]));
    return updated;
  }
  /** Flip `worktreePath` to `needsHuman:true` (the long give-up bound was crossed) — auto-retry stops for
   *  it from here on; a no-op if it isn't currently tracked.
   *
   * @decision 40b63f1c — same COLLAPSED-view rule as `recordWorktreeWedgeAttempt` (card 1243e342).
   * Always persists once `entry` exists, even if already `needsHuman:true` — a legacy duplicate pair
   * gets physically de-duplicated the first time any write touches it, not left split forever. */
  markWorktreeNeedsHuman(worktreePath: string): void {
    const key = worktreeIdentityKey(worktreePath);
    const raw = this.rawWedgedWorktrees();
    const entry = this.getWedgedWorktree(worktreePath);
    if (!entry) return;
    this.setMeta(WORKTREE_WEDGED_KEY, JSON.stringify([...raw.filter((e) => worktreeIdentityKey(e.worktreePath) !== key), { ...entry, needsHuman: true }]));
  }
  /** Drop `worktreePath` from wedged tracking (a no-op if it wasn't tracked) — called once a removal
   *  actually succeeds, at any point (first try, a slow retry, or out-of-band). Identity-keyed against
   *  the RAW array, so it drops every duplicate raw row sharing this identity, not just one. */
  clearWedgedWorktree(worktreePath: string): void {
    const key = worktreeIdentityKey(worktreePath);
    const before = this.rawWedgedWorktrees();
    const after = before.filter((e) => worktreeIdentityKey(e.worktreePath) !== key);
    if (after.length === before.length) return; // wasn't tracked ⇒ nothing to clear
    this.setMeta(WORKTREE_WEDGED_KEY, JSON.stringify(after));
  }

  // --- merge-reconcile wedge tracking (card c33f94b2; app_meta JSON array, mirrors the worktree-wedge
  // block above) — a Pass-A session whose repoKey is structurally unresolvable, not a transient failure ---
  /** Every currently-tracked wedged merge-reconcile session. Corrupt/missing blob → empty (never throws). */
  listMergeReconcileWedges(): MergeReconcileWedgeEntry[] {
    const raw = this.getMeta(MERGE_RECONCILE_WEDGED_KEY);
    if (!raw) return [];
    try {
      const v: unknown = JSON.parse(raw);
      if (Array.isArray(v)) {
        return v.filter(
          (e): e is MergeReconcileWedgeEntry =>
            !!e && typeof e.sessionId === "string" && typeof e.projectId === "string" &&
            typeof e.firstWedgedAt === "string" && typeof e.lastAttemptAt === "string" &&
            typeof e.attempts === "number" && typeof e.reason === "string" && typeof e.escalated === "boolean",
        );
      }
    } catch { /* corrupt blob ⇒ empty (like listWedgedWorktrees) */ }
    return [];
  }
  /** The tracked entry for `sessionId`, or undefined if it isn't (currently) wedged. */
  getMergeReconcileWedge(sessionId: string): MergeReconcileWedgeEntry | undefined {
    return this.listMergeReconcileWedges().find((e) => e.sessionId === sessionId);
  }
  /**
   * Record ONE more boot's failed repoKey-resolution attempt for `sessionId` — upsert: a first sighting
   * creates the entry (`attempts:1`, `escalated:false`); a repeat bumps `attempts`/`lastAttemptAt` while
   * keeping the original `firstWedgedAt`, so a give-up/escalate policy in the caller can measure how long
   * it's been wedged. Pure bookkeeping — this method never decides escalation; that policy lives in
   * SessionService (mirrors recordWorktreeWedgeAttempt's own division of responsibility).
   */
  recordMergeReconcileWedgeAttempt(
    sessionId: string,
    ctx: { branch: string | null; taskId: string | null; projectId: string; repoKey: string | null },
    reason: string,
  ): MergeReconcileWedgeEntry {
    const now = new Date().toISOString();
    const list = this.listMergeReconcileWedges();
    const existing = list.find((e) => e.sessionId === sessionId);
    const updated: MergeReconcileWedgeEntry = existing
      ? { ...existing, ...ctx, lastAttemptAt: now, attempts: existing.attempts + 1, reason }
      : { sessionId, ...ctx, firstWedgedAt: now, lastAttemptAt: now, attempts: 1, reason, escalated: false };
    this.setMeta(MERGE_RECONCILE_WEDGED_KEY, JSON.stringify([...list.filter((e) => e.sessionId !== sessionId), updated]));
    return updated;
  }
  /** Flip `sessionId` to `escalated:true` (the give-up threshold was crossed and a nudge was fired) — a
   *  no-op if it isn't currently tracked or is already escalated (keeps the nudge one-shot). */
  markMergeReconcileEscalated(sessionId: string): void {
    const list = this.listMergeReconcileWedges();
    const entry = list.find((e) => e.sessionId === sessionId);
    if (!entry || entry.escalated) return;
    this.setMeta(MERGE_RECONCILE_WEDGED_KEY, JSON.stringify([...list.filter((e) => e.sessionId !== sessionId), { ...entry, escalated: true }]));
  }
  /** Drop `sessionId` from wedge tracking (a no-op if it wasn't tracked) — called once its repoKey
   *  resolves again (a human fixed the registry) or Pass A finds it already fully reconciled by other
   *  means (e.g. Pass A2's branch-gone resolver), whatever its currently-stamped repoKey says. */
  clearMergeReconcileWedge(sessionId: string): void {
    const before = this.listMergeReconcileWedges();
    const after = before.filter((e) => e.sessionId !== sessionId);
    if (after.length === before.length) return; // wasn't tracked ⇒ nothing to clear
    this.setMeta(MERGE_RECONCILE_WEDGED_KEY, JSON.stringify(after));
  }

  // --- boot-reconcile Pass-A finalize-withheld-by-watermark tracking (card 1d9674c9; ONE app_meta row
  // per (project, repoKey), not a JSON-array-of-entries like the two blocks above — see
  // WATERMARK_FINALIZE_SKIP_PREFIX's own doc) ---
  /**
   * Record (or update) this (project, repoKey)'s finalize-withheld marker. Never resets an EXISTING
   * marker's `detectedAt`/`nudgedAt` — only `cause`/`branch`, which may legitimately flip between boots
   * (e.g. `"unreadable"` one boot, `"ref-unresolvable"` the next) without re-arming the one-shot nudge.
   * `isNew` is true only the first time a marker is created since the last clear, so the caller can
   * append its durable event exactly once per episode rather than once per boot.
   */
  recordWatermarkFinalizeSkip(
    projectId: string, repoKey: string, cause: "unreadable" | "ref-unresolvable", branch?: string,
  ): { marker: WatermarkFinalizeSkipMarker; isNew: boolean } {
    const key = watermarkFinalizeSkipKey(projectId, repoKey);
    const existing = parseWatermarkFinalizeSkipMarker(this.getMeta(key));
    if (existing) {
      if (existing.cause !== cause || existing.branch !== branch) {
        const updated: WatermarkFinalizeSkipMarker = { ...existing, cause, ...(branch !== undefined ? { branch } : { branch: undefined }) };
        this.setMeta(key, JSON.stringify(updated));
        return { marker: updated, isNew: false };
      }
      return { marker: existing, isNew: false };
    }
    const fresh: WatermarkFinalizeSkipMarker = { cause, ...(branch !== undefined ? { branch } : {}), detectedAt: new Date().toISOString(), nudgedAt: null };
    this.setMeta(key, JSON.stringify(fresh));
    return { marker: fresh, isNew: true };
  }
  /** Clear this (project, repoKey)'s finalize-withheld marker — the re-arm. Called both when Pass A
   *  resolves the pair OK again, and from every mainline-watermark purge path (card c013e8a5's rule).
   *  A no-op when absent. */
  clearWatermarkFinalizeSkip(projectId: string, repoKey: string): void {
    this.deleteMeta(watermarkFinalizeSkipKey(projectId, repoKey));
  }
  /** Every pending (never-yet-nudged) finalize-withheld marker for a project — read by
   *  {@link SessionService.deliverPendingWatermarkFinalizeSkipNotices}. */
  listPendingWatermarkFinalizeSkips(projectId: string): Array<{ repoKey: string; key: string; raw: string; marker: WatermarkFinalizeSkipMarker }> {
    const prefix = `${WATERMARK_FINALIZE_SKIP_PREFIX}${projectId}:`;
    const out: Array<{ repoKey: string; key: string; raw: string; marker: WatermarkFinalizeSkipMarker }> = [];
    for (const row of this.listMetaByPrefix(prefix)) {
      const marker = parseWatermarkFinalizeSkipMarker(row.value);
      if (!marker || marker.nudgedAt) continue;
      out.push({ repoKey: row.key.slice(prefix.length), key: row.key, raw: row.value, marker });
    }
    return out;
  }

  // --- stale-generation own-landing-unresolved tracking (card 21b53e6a; app_meta JSON array, mirrors
  // the merge-reconcile-wedge block above in SHAPE only — see STALE_GENERATION_UNRESOLVED_KEY's own doc
  // for why this is a separate key rather than folded into that one) ---
  /**
   * Every currently-tracked stale-generation-unresolved session. Corrupt/missing blob → empty (never throws).
   * @decision 05915fc7 — round 3 (B1): an absent `kind` (a pre-card legacy row) is legacy "definitive",
   * never a reason to drop the row — see this card's own decision record for the upgrade-boot incident.
   */
  listStaleGenerationUnresolved(): StaleGenerationUnresolvedEntry[] {
    const raw = this.getMeta(STALE_GENERATION_UNRESOLVED_KEY);
    if (!raw) return [];
    try {
      const v: unknown = JSON.parse(raw);
      if (Array.isArray(v)) {
        return v
          .filter((e): e is StaleGenerationUnresolvedEntry => {
            if (!e || typeof e.sessionId !== "string" || typeof e.projectId !== "string") return false;
            // @decision 1fae1b98 — the six content-check fields are always set or unset TOGETHER: a row
            // created purely from a `watermark` sighting has none of them; one with only SOME present is
            // dropped as malformed, never silently half-trusted.
            const anyContent = e.reason !== undefined || e.kind !== undefined || e.firstDetectedAt !== undefined
              || e.lastAttemptAt !== undefined || e.attempts !== undefined || e.escalated !== undefined;
            const contentValid = !anyContent || (
              typeof e.firstDetectedAt === "string" && typeof e.lastAttemptAt === "string" &&
              typeof e.attempts === "number" && typeof e.reason === "string" && typeof e.escalated === "boolean" &&
              (e.kind === undefined || e.kind === "definitive" || e.kind === "transient")
            );
            if (!contentValid) return false;
            const wm = e.watermark;
            return wm === undefined || (
              !!wm && typeof wm.firstDetectedAt === "string" && typeof wm.lastAttemptAt === "string" &&
              typeof wm.attempts === "number" && typeof wm.reason === "string" && typeof wm.escalated === "boolean"
            );
          })
          // @decision 05915fc7 — round 3 (B1): an absent `kind` on a row that carries content fields is a
          // pre-card legacy row, defaulted to "definitive". A watermark-only row has no content fields to
          // default at all — see the separate watermark-tracking anchor above.
          .map((e): StaleGenerationUnresolvedEntry => (e.firstDetectedAt !== undefined && e.kind === undefined ? { ...e, kind: "definitive" } : e));
      }
    } catch { /* corrupt blob ⇒ empty (like listMergeReconcileWedges) */ }
    return [];
  }
  /**
   * Record ONE more boot's sighting of `sessionId`'s own unresolved merge_request — upsert: a first
   * sighting creates the entry (`attempts:1`, `escalated:false`); a repeat bumps `attempts`/
   * `lastAttemptAt` while keeping the original `firstDetectedAt`. Pure bookkeeping — this method never
   * decides escalation; the caller's own policy differs by `kind` (see {@link StaleGenerationUnresolvedEntry}'s
   * own doc) — `"definitive"` escalates on `!entry.escalated` alone, `"transient"` has its own bounded
   * give-up on top. `kind` is stamped fresh on EVERY call (the caller's current boot classification),
   * never merged with a prior value. Never touches a prior `watermark` sub-entry (see
   * {@link recordStaleGenerationWatermarkUnresolved}) — carried through untouched either way.
   * Round 2 (card 21b53e6a): there is no more git-based attribution attempt to fail here — a stale
   * generation with its own `merge_request` always escalates, so `reason` now explains WHY no DB-only
   * resolution is attempted at all, never a specific lookup failure.
   */
  recordStaleGenerationUnresolved(
    sessionId: string, ctx: { branch: string | null; taskId: string | null; projectId: string }, reason: string,
    kind: "definitive" | "transient",
  ): StaleGenerationUnresolvedEntry & { reason: string; kind: "definitive" | "transient"; firstDetectedAt: string; lastAttemptAt: string; attempts: number; escalated: boolean } {
    const now = new Date().toISOString();
    const list = this.listStaleGenerationUnresolved();
    const existing = list.find((e) => e.sessionId === sessionId);
    // @decision 1fae1b98 — "had a prior CONTENT-CHECK sighting" is keyed on `firstDetectedAt`, never on
    // mere row presence: a row created purely by a watermark sighting has no content fields at all, and
    // must be treated as this session's FIRST content-check sighting, not a repeat of a placeholder.
    const hadPriorContentAttempt = existing?.firstDetectedAt !== undefined;
    const updated = {
      ...existing, sessionId, ...ctx,
      firstDetectedAt: hadPriorContentAttempt ? existing!.firstDetectedAt! : now,
      lastAttemptAt: now,
      attempts: hadPriorContentAttempt ? existing!.attempts! + 1 : 1,
      reason, kind,
      escalated: hadPriorContentAttempt ? existing!.escalated! : false,
    };
    this.setMeta(STALE_GENERATION_UNRESOLVED_KEY, JSON.stringify([...list.filter((e) => e.sessionId !== sessionId), updated]));
    return updated;
  }
  /** Flip `sessionId`'s own CONTENT-CHECK `escalated` to `true` (a nudge was fired) — a no-op if it isn't
   *  currently tracked, is already escalated (keeps the nudge one-shot), or — Code Review of `1fae1b98`
   *  — has never had a CONTENT-CHECK sighting at all (`firstDetectedAt === undefined`, a watermark-only
   *  row): writing `escalated:true` alone there would make `anyContent` true while the other five
   *  content fields stay undefined, so `listStaleGenerationUnresolved`'s all-or-none guard drops the
   *  WHOLE row — including an already-escalated `watermark` sub-entry — causing its own one-shot nudge
   *  to re-fire. Never touches a `watermark` sub-entry either way — see
   *  {@link markStaleGenerationWatermarkEscalated} for that independent flag. */
  markStaleGenerationEscalated(sessionId: string): void {
    const list = this.listStaleGenerationUnresolved();
    const entry = list.find((e) => e.sessionId === sessionId);
    if (!entry || entry.escalated || entry.firstDetectedAt === undefined) return;
    this.setMeta(STALE_GENERATION_UNRESOLVED_KEY, JSON.stringify([...list.filter((e) => e.sessionId !== sessionId), { ...entry, escalated: true }]));
  }
  /**
   * @decision 1fae1b98 — the WATERMARK sub-entry's own upsert; touches ONLY `watermark`, carrying any
   * top-level content-check fields through untouched — see this card's own decision record for why.
   */
  recordStaleGenerationWatermarkUnresolved(
    sessionId: string, ctx: { branch: string | null; taskId: string | null; projectId: string }, reason: string,
  ): StaleGenerationUnresolvedEntry & { watermark: StaleGenerationWatermarkSubEntry } {
    const now = new Date().toISOString();
    const list = this.listStaleGenerationUnresolved();
    const existing = list.find((e) => e.sessionId === sessionId);
    const prior = existing?.watermark;
    const watermark: StaleGenerationWatermarkSubEntry = prior
      ? { firstDetectedAt: prior.firstDetectedAt, lastAttemptAt: now, attempts: prior.attempts + 1, reason, escalated: prior.escalated }
      : { firstDetectedAt: now, lastAttemptAt: now, attempts: 1, reason, escalated: false };
    const updated = { ...existing, sessionId, ...ctx, watermark };
    this.setMeta(STALE_GENERATION_UNRESOLVED_KEY, JSON.stringify([...list.filter((e) => e.sessionId !== sessionId), updated]));
    return updated;
  }
  /** Flip `sessionId`'s own `watermark` sub-entry to `escalated:true` — a no-op if it isn't currently
   *  tracked or is already escalated (keeps the nudge one-shot). Never touches the top-level
   *  content-check `escalated` field — see {@link markStaleGenerationEscalated} for that independent flag. */
  markStaleGenerationWatermarkEscalated(sessionId: string): void {
    const list = this.listStaleGenerationUnresolved();
    const entry = list.find((e) => e.sessionId === sessionId);
    if (!entry?.watermark || entry.watermark.escalated) return;
    const updated = { ...entry, watermark: { ...entry.watermark, escalated: true } };
    this.setMeta(STALE_GENERATION_UNRESOLVED_KEY, JSON.stringify([...list.filter((e) => e.sessionId !== sessionId), updated]));
  }

  // --- companion RUN config (Companion epic Phase 3): the "how to RUN this companion" layer, keyed by
  // session_id, with the bot token ENCRYPTED at rest. HUMAN-managed only (loopback REST); NO MCP path.
  // The stored `botTokenBlob` is envelope ciphertext — accessors carry it for the boot resolver to decrypt,
  // but the REST layer NEVER returns it (masked read). Mirrors the binding/allowlist accessor shape. ---
  /** Every stored run-config (GLOBAL / daemon-wide), ordered by created_at for a stable admin list. */
  listCompanionConfigs(): CompanionConfigRow[] {
    return (this.db.prepare("SELECT * FROM companion_config ORDER BY created_at, rowid").all() as Row[]).map(toCompanionConfigRow);
  }
  /** Read one run-config by session id (with the ciphertext blob), or undefined when absent. */
  getCompanionConfig(sessionId: string): CompanionConfigRow | undefined {
    const r = this.db.prepare("SELECT * FROM companion_config WHERE session_id = ?").get(sessionId) as Row | undefined;
    return r ? toCompanionConfigRow(r) : undefined;
  }
  /**
   * Upsert a run-config KEYED ON session_id. The caller passes an ALREADY-ENCRYPTED `botTokenBlob` (this
   * layer never sees the plaintext token — encryption happens at the REST/boot edge via the envelope
   * helper). Stamps created_at on first insert, keeps it on update; always bumps updated_at. Returns the
   * stored row.
   */
  upsertCompanionConfig(input: {
    sessionId: string; botTokenBlob: string; channel: string; allowedChatId: string;
    chatScope: "dm" | "group"; heartbeatIntervalMinutes: number; heartbeatPrompt: string | null; enabled: boolean;
    /** Provision provenance (see CompanionConfigRow.provisioned). OMITTED ⇒ PRESERVE the stored value on an
     *  update (env-bootstrap / REST-config writes leave it untouched), defaulting to false on first insert. */
    provisioned?: boolean;
    /** The companion's given name. OMITTED ⇒ PRESERVE the stored value on an update (mirrors `provisioned`),
     *  defaulting to "" (unnamed) on first insert. */
    name?: string;
  }): CompanionConfigRow {
    // @decision 012d0089 — read-then-INSERT wrapped in ONE transaction (atomicity + convention, matching
    // upsertCompanionBinding — NOT a race fix; better-sqlite3 is synchronous). The dead caller-input door
    // `bindingsSeeded?` is also gone — see CompanionConfigRow.bindingsSeeded's own doc, or the record.
    return this.db.transaction((): CompanionConfigRow => {
      const existing = this.db.prepare(
        "SELECT created_at, provisioned, name, last_chat_reply_turn_seq, zero_reply_alert_turn_seq, bindings_seeded, auto_recycle_on_exhaustion FROM companion_config WHERE session_id = ?",
      ).get(input.sessionId) as Row | undefined;
      const now = new Date().toISOString();
      const row: CompanionConfigRow = {
        sessionId: input.sessionId, botTokenBlob: input.botTokenBlob, channel: input.channel,
        allowedChatId: input.allowedChatId, chatScope: input.chatScope,
        heartbeatIntervalMinutes: input.heartbeatIntervalMinutes, heartbeatPrompt: input.heartbeatPrompt,
        enabled: input.enabled,
        // Explicit value wins; else keep what's stored (an update never silently clears provenance); else false.
        provisioned: input.provisioned ?? (existing?.provisioned as number | undefined) === 1,
        // Same preserve-on-omit pattern as provisioned: a config write that doesn't mention name never clears it.
        name: input.name ?? (existing?.name as string | undefined) ?? "",
        // See CompanionConfigRow.bindingsSeeded's own doc for the invariant this derives (unconditionally —
        // no caller-passed override, per the @decision above). An UPDATE always preserves whatever is
        // stored; a genuine first INSERT (no existing row) derives EXISTS(a binding for this session)
        // instead of a bare false, since a binding CAN be written before its session's first config row
        // (e.g. a REST bind on an unprovisioned session), leaving the write chokepoint's own mark a no-op
        // UPDATE against a row that doesn't exist yet.
        bindingsSeeded: existing
          ? (existing.bindings_seeded as number | undefined) === 1
          : this.db.prepare("SELECT 1 FROM companion_bindings WHERE session_id = ?").get(input.sessionId) !== undefined,
        createdAt: (existing?.created_at as string) ?? now, updatedAt: now,
        // Zero-reply detector (card 48e8d289): NOT part of the SQL INSERT/UPDATE below (this method never
        // touches them — they're driven exclusively by recordCompanionChatReply/markCompanionZeroReplyAlert),
        // so the RETURNED row just reads back whatever is currently stored (null on a fresh insert).
        lastChatReplyTurnSeq: (existing?.last_chat_reply_turn_seq as number | null) ?? null,
        zeroReplyAlertTurnSeq: (existing?.zero_reply_alert_turn_seq as number | null) ?? null,
        // Card 1837a542: like the zero-reply columns, NOT part of the SQL below — this method never writes it
        // (only setCompanionAutoRecycle does), so the returned row just reads back what is stored.
        autoRecycleOnExhaustion: (existing?.auto_recycle_on_exhaustion as number | undefined) === 1,
      };
      this.db.prepare(
        `INSERT INTO companion_config (session_id, bot_token_blob, channel, allowed_chat_id, chat_scope, heartbeat_interval_minutes, heartbeat_prompt, enabled, provisioned, name, bindings_seeded, created_at, updated_at)
         VALUES (@sessionId, @botTokenBlob, @channel, @allowedChatId, @chatScope, @heartbeatIntervalMinutes, @heartbeatPrompt, @enabledInt, @provisionedInt, @name, @bindingsSeededInt, @createdAt, @updatedAt)
         ON CONFLICT(session_id) DO UPDATE SET
           bot_token_blob = @botTokenBlob, channel = @channel, allowed_chat_id = @allowedChatId, chat_scope = @chatScope,
           heartbeat_interval_minutes = @heartbeatIntervalMinutes, heartbeat_prompt = @heartbeatPrompt, enabled = @enabledInt,
           provisioned = @provisionedInt, name = @name, bindings_seeded = @bindingsSeededInt, updated_at = @updatedAt`,
      ).run({ ...row, enabledInt: row.enabled ? 1 : 0, provisionedInt: row.provisioned ? 1 : 0, bindingsSeededInt: row.bindingsSeeded ? 1 : 0 });
      return row;
    })();
  }
  /**
   * Card 1837a542: set the owner's auto-recycle opt-in for one Companion. Returns false when the session has
   * no `companion_config` row (nothing to attach the flag to — the caller 404/409s rather than inventing a
   * config row with fabricated token/chat fields). Deliberately does NOT bump `updated_at`'s other semantics
   * beyond the timestamp. HUMAN REST only; no MCP caller.
   */
  setCompanionAutoRecycle(sessionId: string, on: boolean): boolean {
    return this.db.prepare("UPDATE companion_config SET auto_recycle_on_exhaustion = ?, updated_at = ? WHERE session_id = ?")
      .run(on ? 1 : 0, new Date().toISOString(), sessionId).changes > 0;
  }
  // card 3d19ecc7: the former standalone markCompanionBindingsSeeded(sessionId) is REMOVED — it had exactly
  // one caller (factory.ts's bootstrap-seed) and was the asymmetry card a8480338's review flagged: a mark
  // applied by an individual caller only ever covers the paths someone remembered to call it from. The mark
  // now lives INSIDE upsertCompanionBinding itself (see that method's own doc), so every writer gets it for
  // free. Do not reintroduce a caller-side mark — it is exactly the shape that regresses this fix.
  /**
   * Delete a run-config by session id (idempotent — a missing id matches nothing), CASCADE-cleaning its
   * routing/authz rows in ONE transaction so no stale binding/allowlist/pairing row survives a torn-down
   * companion (data-integrity — PL ruling, single-companion model). The cascade is ONE-WAY: deleting a
   * CONFIG cleans its bindings/allowed-senders/pairing codes; a binding WITHOUT a config is a VALID
   * "provisioned-but-unarmed" state, so removing a binding NEVER deletes the config (no reverse cascade).
   * companion_pairing_attempts is deliberately LEFT (it's keyed by channel+sender, not session, and
   * self-expires — a lockout window must survive a config churn so it can't be reset by delete/recreate).
   */
  deleteCompanionConfig(sessionId: string): void {
    // Deliberately does NOT cascade companion_reminders: reminders are SESSION-scoped (not config-scoped),
    // so they survive a config disable/re-enable on the same session — only a session delete cleans them
    // (see the session-delete cascades elsewhere in this file). companion_capability_grants, by contrast,
    // IS cascaded here: de-provisioning (retiring) a companion's run-config is the framework's "retire"
    // event (Companion Capability & Permission-Lever Framework §1) — a recycled session id must never
    // inherit a stale grant from a prior life of the same id.
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM companion_config WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM companion_bindings WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM companion_allowed_senders WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM companion_pairing_codes WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM companion_capability_grants WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM app_meta WHERE key = ?").run(COMPANION_HOME_KEY_PREFIX + sessionId);
    })();
  }

  /**
   * Zero-reply detector (card 48e8d289) — the LOW-LEVEL setter: record `turnSeq` as the baseline a
   * zero-reply streak is measured from, and clear any active alert for the streak that just ended (a
   * reply landing, or the lazy-baseline first observation, both end whatever streak was in progress).
   * Called from `companion/reply-watch.ts`'s lazy-baseline path (with the session's CURRENT turn_seq) and
   * from `recordChatReplyDelivered` below (a genuine successful `chat_reply`). A missing row is a no-op
   * (idempotent — mirrors setRateLimitedUntil's shape on an unknown id).
   */
  recordCompanionChatReply(sessionId: string, turnSeq: number): void {
    this.db.prepare(
      "UPDATE companion_config SET last_chat_reply_turn_seq = ?, zero_reply_alert_turn_seq = NULL, updated_at = ? WHERE session_id = ?",
    ).run(turnSeq, new Date().toISOString(), sessionId);
  }

  /**
   * Zero-reply detector (card 48e8d289) — called by `chat-gateway.ts`'s `deliverReply` on a genuine reply
   * ATTEMPT whose cause (when it didn't deliver) is already surfaced somewhere else: a successful
   * delivery, or a `route-flagged-non-private`/`route-unbound`/`route-foreign-session` suppression (each
   * already explained to a human elsewhere — see `deliverReply`'s own call-site comments). Never called on
   * `no-target`/`no-adapter`/`send-failed`, nor (since round 2 of card b343c5f0) on `timeout` — UNLIKE the
   * suppression causes above, a timeout's cause is diagnosed nowhere else, so it is treated like
   * `send-failed` on purpose: N consecutive timeouts must still trip `companion_zero_reply_detected`.
   * Resolves the session's CURRENT `turn_seq` itself (ChatGateway is deliberately db-free — see its own
   * class doc) rather than leaking that mechanic into the gateway/factory wiring. A missing session is a
   * no-op.
   */
  recordChatReplyDelivered(sessionId: string): void {
    const session = this.getSession(sessionId);
    if (!session) return;
    this.recordCompanionChatReply(sessionId, session.turnSeq ?? 0);
  }

  /**
   * Zero-reply detector (card 48e8d289) — marks a `companion_zero_reply_detected` alert as emitted for
   * the CURRENT streak, at `turnSeq` (the turn_seq the alert fired at). `checkCompanionReplyHealth`
   * dedupes on this: it only re-alerts once `zero_reply_alert_turn_seq` has been cleared by a fresh
   * `recordCompanionChatReply` (a reply landing ends the streak and re-arms the next one) — mirrors
   * `CompanionHeartbeatWatcher`'s once-per-streak `deferredSinceLastFire` discipline, persisted instead
   * of in-memory since this fires from a stateless per-turn hook, not a long-lived watcher instance.
   */
  markCompanionZeroReplyAlert(sessionId: string, turnSeq: number): void {
    this.db.prepare("UPDATE companion_config SET zero_reply_alert_turn_seq = ? WHERE session_id = ?").run(turnSeq, sessionId);
  }

  // --- companion capability grants (Companion Capability & Permission-Lever Framework §1) — the ONE
  // enforcement gate every opt-in Companion lever is read through. HUMAN-managed only over loopback REST
  // (gateway/server.ts POST/PUT/DELETE /api/companion/:sessionId/grants); there is INTENTIONALLY NO MCP
  // path. Reads are ALWAYS scoped to ONE session_id — never the global table (mirrors the bindings read
  // pattern) — so one companion's grants can never leak into another's tool surface. ---
  /** Every grant for ONE companion session (never the global table). Ordered for a stable admin list. */
  listCompanionCapabilityGrantsForSession(sessionId: string): CompanionCapabilityGrant[] {
    return (this.db.prepare("SELECT * FROM companion_capability_grants WHERE session_id = ? ORDER BY created_at, rowid")
      .all(sessionId) as Row[]).map(toCompanionCapabilityGrant);
  }
  /**
   * One grant by its natural key (session_id, capability, project_id). `projectId: null` reads the
   * "companion's own bound project" row — matched with an explicit `IS NULL`, NOT `= ?`, because SQLite's
   * UNIQUE index treats every NULL as DISTINCT (the same trap `companion_bindings`' NOT-NULL route columns
   * exist to avoid): a plain `= ?` against a bound `null` parameter would match NOTHING, silently missing
   * the row `upsertCompanionCapabilityGrant`/`resolveCompanionGrant` need to find.
   */
  getCompanionCapabilityGrant(sessionId: string, capability: string, projectId: string | null): CompanionCapabilityGrant | undefined {
    const row = projectId === null
      ? this.db.prepare("SELECT * FROM companion_capability_grants WHERE session_id = ? AND capability = ? AND project_id IS NULL").get(sessionId, capability) as Row | undefined
      : this.db.prepare("SELECT * FROM companion_capability_grants WHERE session_id = ? AND capability = ? AND project_id = ?").get(sessionId, capability, projectId) as Row | undefined;
    return row ? toCompanionCapabilityGrant(row) : undefined;
  }
  /**
   * Create-or-update the grant keyed on (sessionId, capability, projectId). Deliberately does NOT use a SQL
   * `ON CONFLICT` upsert (unlike `upsertCompanionBinding`): this table's `project_id` is NULLABLE (NULL =
   * "own project", by design — §1), and SQLite's `ON CONFLICT` target never fires for a UNIQUE index row
   * whose indexed column is NULL (NULLs don't conflict with each other), so a naive upsert would INSERT a
   * fresh duplicate row on every call instead of updating the existing NULL-project_id grant. Doing the
   * lookup explicitly (via `getCompanionCapabilityGrant`, which special-cases `IS NULL`) sidesteps that
   * trap for both the NULL and non-NULL cases. An omitted `mode`/`config` on an UPDATE preserves the
   * stored value (mirrors `upsertCompanionConfig`'s preserve-on-omit convention) rather than resetting it.
   */
  upsertCompanionCapabilityGrant(input: {
    sessionId: string; capability: string; projectId: string | null;
    mode?: "read" | "act"; config?: Record<string, unknown>;
  }): CompanionCapabilityGrant {
    return this.db.transaction(() => {
      const existing = this.getCompanionCapabilityGrant(input.sessionId, input.capability, input.projectId);
      const g: CompanionCapabilityGrant = {
        id: existing?.id ?? randomUUID(),
        sessionId: input.sessionId,
        capability: input.capability,
        projectId: input.projectId,
        mode: input.mode ?? existing?.mode ?? "read",
        config: input.config ?? existing?.config ?? {},
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      const configJson = JSON.stringify(g.config);
      if (existing) {
        this.db.prepare("UPDATE companion_capability_grants SET mode = ?, config_json = ? WHERE id = ?")
          .run(g.mode, configJson, g.id);
      } else {
        this.db.prepare(
          `INSERT INTO companion_capability_grants (id, session_id, capability, project_id, mode, config_json, created_at)
           VALUES (@id, @sessionId, @capability, @projectId, @mode, @configJson, @createdAt)`,
        ).run({ id: g.id, sessionId: g.sessionId, capability: g.capability, projectId: g.projectId, mode: g.mode, configJson, createdAt: g.createdAt });
      }
      return g;
    })();
  }
  /** Delete ONE grant by its natural key (session_id, capability, project_id) — idempotent (a missing
   *  match is a safe no-op), scoped with the same `IS NULL` care as the getter above. */
  deleteCompanionCapabilityGrant(sessionId: string, capability: string, projectId: string | null): void {
    if (projectId === null) {
      this.db.prepare("DELETE FROM companion_capability_grants WHERE session_id = ? AND capability = ? AND project_id IS NULL").run(sessionId, capability);
    } else {
      this.db.prepare("DELETE FROM companion_capability_grants WHERE session_id = ? AND capability = ? AND project_id = ?").run(sessionId, capability, projectId);
    }
  }
  /** Cascade-clear EVERY grant for ONE session (retire/unbind teardown) — idempotent. */
  deleteCompanionCapabilityGrantsForSession(sessionId: string): void {
    this.db.prepare("DELETE FROM companion_capability_grants WHERE session_id = ?").run(sessionId);
  }

  // --- connections (owner-controlled encrypted credential store, agent-tooling epic P1) ---
  // GLOBAL / daemon-wide, HUMAN-managed only over the loopback REST surface — NO MCP path (same trust
  // posture as the companion/vault/git writers). These accessors carry the raw `secretBlob` ciphertext
  // (this layer is daemon-internal); `connections/store.ts` is the only caller and it never lets the
  // ciphertext or a decrypted secret reach a REST response or an MCP tool. ---
  /** Every stored connection (GLOBAL / daemon-wide), ordered by created_at for a stable admin list. */
  listConnections(): ConnectionRow[] {
    return (this.db.prepare("SELECT * FROM connections ORDER BY created_at, rowid").all() as Row[]).map(toConnectionRow);
  }
  /** Read one connection by id (with the ciphertext blob), or undefined when absent. */
  getConnection(id: string): ConnectionRow | undefined {
    const r = this.db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as Row | undefined;
    return r ? toConnectionRow(r) : undefined;
  }
  /**
   * Read one connection by EXACT name match (with the ciphertext blob), or undefined when absent —
   * the update-existing-vs-create-new lookup for credential auto-provisioning v1 (card 193de09e): a
   * repeated `provisionTo` naming the same Connection rotates its secret in place instead of duplicating
   * the row. `name` is matched GLOBALLY (across every scope) — the returned row's own `projectId` is what
   * `provisionConnection` (connections/store.ts, card f2abce7e) inspects to decide collision-refuse vs.
   * scoped-rotate; this lookup itself stays scope-blind by design so that caller owns the whole policy.
   * Case-sensitive exact match (mirrors createConnection's own trimmed-string identity, no fuzzy/collation
   * matching).
   */
  getConnectionByName(name: string): ConnectionRow | undefined {
    const r = this.db.prepare("SELECT * FROM connections WHERE name = ? ORDER BY created_at, rowid LIMIT 1").get(name) as Row | undefined;
    return r ? toConnectionRow(r) : undefined;
  }
  /**
   * Create a new connection. The caller passes an ALREADY-ENCRYPTED `secretBlob` (this layer never sees
   * the plaintext secret — encryption happens in `connections/store.ts` via the envelope helper). The
   * `provider`/`clientId`/`authUrl`/`tokenUrl`/`scopes` fields are `oauth2`-only NON-SECRET metadata
   * (agent-tooling P5a) — omitted (→ null) on an api-key/bearer row. `tokenExpiresAt`/`oauthNeedsReauth`
   * always start null/false at creation; they're set later via `updateConnectionTokens`/
   * `markConnectionNeedsReauth` once a token exchange or refresh actually happens.
   */
  createConnection(input: {
    name: string; host: string; authScheme: ConnectionAuthScheme; secretBlob: string;
    provider?: string | null; clientId?: string | null; authUrl?: string | null; tokenUrl?: string | null; scopes?: string | null;
    /** Project scope (card f2abce7e); omitted/null = global (today's default behavior). */
    projectId?: string | null;
    /** `ssh` rows only (design record a3d5c7f4) — see `ConnectionRow`'s own doc for each field. Omitted on
     *  every non-ssh create, exactly as before this phase existed. */
    sshPort?: number | null; sshUser?: string | null; sshHostKeyFingerprint?: string | null;
    sshReadOnly?: boolean; sshShellSyntax?: boolean; sshCommandAllowlist?: string; sshRiskyPatterns?: string;
    allowPlainHttp?: boolean;
    apiKeyHeader?: string | null;
    mailConfig?: string | null;
  }): ConnectionRow {
    const row: ConnectionRow = {
      id: randomUUID(), name: input.name, host: input.host, authScheme: input.authScheme,
      secretBlob: input.secretBlob, createdAt: new Date().toISOString(),
      provider: input.provider ?? null, clientId: input.clientId ?? null, authUrl: input.authUrl ?? null,
      tokenUrl: input.tokenUrl ?? null, scopes: input.scopes ?? null, tokenExpiresAt: null, oauthNeedsReauth: false,
      projectId: input.projectId ?? null,
      sshPort: input.sshPort ?? null, sshUser: input.sshUser ?? null, sshHostKeyFingerprint: input.sshHostKeyFingerprint ?? null,
      sshReadOnly: input.sshReadOnly ?? true, sshShellSyntax: input.sshShellSyntax === true, sshCommandAllowlist: input.sshCommandAllowlist ?? "[]", sshRiskyPatterns: input.sshRiskyPatterns ?? "[]",
      allowPlainHttp: input.allowPlainHttp === true,
      apiKeyHeader: input.apiKeyHeader ?? null,
      mailConfig: input.mailConfig ?? null,
    };
    this.db.prepare(
      `INSERT INTO connections (id, name, host, auth_scheme, secret_blob, created_at, provider, client_id, auth_url, token_url, scopes, token_expires_at, oauth_needs_reauth, project_id, ssh_port, ssh_user, ssh_host_key_fingerprint, ssh_read_only, ssh_shell_syntax, ssh_command_allowlist, ssh_risky_patterns, allow_plain_http, api_key_header, mail_config)
       VALUES (@id, @name, @host, @authScheme, @secretBlob, @createdAt, @provider, @clientId, @authUrl, @tokenUrl, @scopes, @tokenExpiresAt, @oauthNeedsReauth, @projectId, @sshPort, @sshUser, @sshHostKeyFingerprint, @sshReadOnly, @sshShellSyntax, @sshCommandAllowlist, @sshRiskyPatterns, @allowPlainHttp, @apiKeyHeader, @mailConfig)`,
    ).run({ ...row, oauthNeedsReauth: row.oauthNeedsReauth ? 1 : 0, sshReadOnly: row.sshReadOnly ? 1 : 0, sshShellSyntax: row.sshShellSyntax ? 1 : 0, allowPlainHttp: row.allowPlainHttp ? 1 : 0 });
    return row;
  }
  /** Delete a connection by id (idempotent — a missing id matches nothing). */
  deleteConnection(id: string): void {
    this.db.prepare("DELETE FROM connections WHERE id = ?").run(id);
  }
  /**
   * Persist a fresh token set for an `oauth2` connection (agent-tooling P5a) — the initial consent
   * exchange OR a subsequent refresh. `secretBlob` is the ALREADY re-encrypted whole bundle (this layer
   * never sees plaintext tokens). Clears `oauthNeedsReauth` (a successful exchange always means the
   * connection is no longer in a needs-reauth state).
   */
  updateConnectionTokens(id: string, patch: { secretBlob: string; tokenExpiresAt: string | null }): void {
    this.db.prepare(
      "UPDATE connections SET secret_blob = @secretBlob, token_expires_at = @tokenExpiresAt, oauth_needs_reauth = 0 WHERE id = @id",
    ).run({ id, secretBlob: patch.secretBlob, tokenExpiresAt: patch.tokenExpiresAt });
  }
  /**
   * Rotate an api-key/bearer connection's secret in place — the "update" half of credential
   * auto-provisioning v1's create-or-update (card 193de09e): re-answering a `provisionTo` that names an
   * EXISTING connection overwrites its secret rather than creating a duplicate row. `secretBlob` is
   * ALREADY envelope ciphertext (this layer never sees plaintext). Deliberately does NOT touch
   * oauth-specific columns (token_expires_at/oauth_needs_reauth) — unlike `updateConnectionTokens`, this
   * is for the plain api-key/bearer secret column only; callers should never target an oauth2 row with it.
   */
  updateConnectionSecret(id: string, secretBlob: string): void {
    this.db.prepare("UPDATE connections SET secret_blob = ? WHERE id = ?").run(secretBlob, id);
  }
  /** Mark an `oauth2` connection as needing re-authentication (a refresh attempt failed — revoked/invalid). */
  markConnectionNeedsReauth(id: string): void {
    this.db.prepare("UPDATE connections SET oauth_needs_reauth = 1 WHERE id = ?").run(id);
  }
  /**
   * Update an `ssh` connection's usage config (design record a3d5c7f4) — readOnly / commandAllowlist /
   * riskyPatterns only. Host/port/user/key/pin edits go through `updateConnection` below (card 923dfc9d), which
   * the store only calls after its re-pin rule passes. `commandAllowlist`/`riskyPatterns` are
   * ALREADY-VALIDATED JSON strings (this layer never parses/validates — `connections/store.ts` does).
   */
  updateSshConnectionConfig(id: string, patch: { readOnly: boolean; commandAllowlist: string; riskyPatterns: string }): void {
    this.db.prepare(
      "UPDATE connections SET ssh_read_only = @readOnly, ssh_command_allowlist = @commandAllowlist, ssh_risky_patterns = @riskyPatterns WHERE id = @id",
    ).run({ id, readOnly: patch.readOnly ? 1 : 0, commandAllowlist: patch.commandAllowlist, riskyPatterns: patch.riskyPatterns });
  }
  /**
   * Owner edit of an existing connection (card 923dfc9d) — ONE UPDATE over a fixed column whitelist; a key
   * absent from `patch` keeps its stored value. `secretBlob` is ALREADY envelope ciphertext. Never touches
   * id/created_at/project_id/auth_scheme-specific oauth columns (immutable). `authScheme` is only ever passed
   * for an api-key<->bearer swap (validated by `connections/store.ts`, which owns every rule; this layer
   * never validates).
   */
  updateConnection(id: string, patch: {
    name?: string; host?: string; authScheme?: ConnectionAuthScheme; secretBlob?: string;
    sshPort?: number; sshUser?: string; sshHostKeyFingerprint?: string;
    sshReadOnly?: boolean; sshShellSyntax?: boolean; sshCommandAllowlist?: string; sshRiskyPatterns?: string;
    allowPlainHttp?: boolean;
    /** `null` clears back to the default header; `undefined` leaves it unchanged. */
    apiKeyHeader?: string | null;
    /** `mail` rows only: the already-validated JSON config (this layer never validates). */
    mailConfig?: string;
  }): void {
    const cols: Array<[keyof typeof patch, string]> = [
      ["name", "name"], ["host", "host"], ["authScheme", "auth_scheme"], ["secretBlob", "secret_blob"],
      ["allowPlainHttp", "allow_plain_http"], ["apiKeyHeader", "api_key_header"], ["mailConfig", "mail_config"],
      ["sshPort", "ssh_port"], ["sshUser", "ssh_user"], ["sshHostKeyFingerprint", "ssh_host_key_fingerprint"],
      ["sshReadOnly", "ssh_read_only"], ["sshShellSyntax", "ssh_shell_syntax"], ["sshCommandAllowlist", "ssh_command_allowlist"], ["sshRiskyPatterns", "ssh_risky_patterns"],
    ];
    const sets: string[] = [];
    const params: Record<string, unknown> = { id };
    for (const [key, col] of cols) {
      const v = patch[key];
      if (v === undefined) continue;
      sets.push(`${col} = @${key}`);
      params[key] = typeof v === "boolean" ? (v ? 1 : 0) : v;
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE connections SET ${sets.join(", ")} WHERE id = @id`).run(params);
  }

  // --- capability_defs (owner-added registry-capability catalog rows, agent-tooling epic P4) ---
  // GLOBAL / daemon-wide, HUMAN-managed only over the loopback REST surface — NO MCP path (same trust
  // posture as connections above). The two BUILTIN capabilities are NOT rows here (see capabilities/registry.ts). ---
  /** Every owner-added capability, ordered by created_at for a stable admin list. */
  listCapabilityDefs(): CapabilityDefRow[] {
    return (this.db.prepare("SELECT * FROM capability_defs ORDER BY created_at, rowid").all() as Row[]).map(toCapabilityDefRow);
  }
  /** Read one owner-added capability by slug, or undefined when absent. */
  getCapabilityDefBySlug(slug: string): CapabilityDefRow | undefined {
    const r = this.db.prepare("SELECT * FROM capability_defs WHERE slug = ?").get(slug) as Row | undefined;
    return r ? toCapabilityDefRow(r) : undefined;
  }
  /** Create a new owner-added capability def. Caller (capabilities/registry.ts) validates + dedupes first. */
  createCapabilityDef(input: Omit<CapabilityDefRow, "id" | "createdAt">): CapabilityDefRow {
    const row: CapabilityDefRow = { id: randomUUID(), createdAt: new Date().toISOString(), ...input };
    this.db.prepare(
      `INSERT INTO capability_defs (id,slug,name,description,transport,kind,provision_json,tool_allowlist_json,wants_scratch_dir,requires_connection,secret_env_var,pass_env_json,created_at)
       VALUES (@id,@slug,@name,@description,@transport,@kind,@provisionJson,@toolAllowlistJson,@wantsScratchDir,@requiresConnection,@secretEnvVar,@passEnvJson,@createdAt)`,
    ).run({
      ...row,
      wantsScratchDir: row.wantsScratchDir ? 1 : 0,
      requiresConnection: row.requiresConnection ? 1 : 0,
      secretEnvVar: row.secretEnvVar ?? null,
      passEnvJson: JSON.stringify(row.passEnv ?? []),
    });
    return row;
  }
  /** Delete an owner-added capability def by id (idempotent — a missing id matches nothing). */
  deleteCapabilityDef(id: string): void {
    this.db.prepare("DELETE FROM capability_defs WHERE id = ?").run(id);
  }
  /** Rewrite an EXISTING capability_defs row's kind + provisioning recipe in place (id/slug/name/description/
   *  transport/toolAllowlistJson/wantsScratchDir/requiresConnection/secretEnvVar/passEnv all UNCHANGED). Narrow
   *  surface for `capabilities/seed.ts`'s boot migrations (e.g. the github npx→github-binary rewrite) — not a
   *  general capability editor. */
  updateCapabilityDefProvision(id: string, kind: CapabilityProvisionKind, provisionJson: string): void {
    this.db.prepare("UPDATE capability_defs SET kind = ?, provision_json = ? WHERE id = ?").run(kind, provisionJson, id);
  }
  /** Card fafae623: update ONLY `passEnv` on an existing capability_defs row — the one post-create-editable
   *  field (every other field stays create-time-only). Returns the updated row, or `undefined` when `id`
   *  doesn't name an existing row (idempotent-style miss, never throws). */
  updateCapabilityDefPassEnv(id: string, passEnv: string[]): CapabilityDefRow | undefined {
    const info = this.db.prepare("UPDATE capability_defs SET pass_env_json = ? WHERE id = ?").run(JSON.stringify(passEnv), id);
    if (info.changes === 0) return undefined;
    const r = this.db.prepare("SELECT * FROM capability_defs WHERE id = ?").get(id) as Row | undefined;
    return r ? toCapabilityDefRow(r) : undefined;
  }

  // --- project_links (owner-declared symmetric project link, cross-project peer_message gate) ---
  // GLOBAL / daemon-wide, HUMAN-managed only over the loopback REST surface — NO MCP path (same trust
  // posture as connections/capability_defs above): an agent must never be able to link projects itself. ---
  /** Every declared project link, ordered by created_at for a stable admin list. */
  listProjectLinks(): ProjectLink[] {
    return (this.db.prepare("SELECT * FROM project_links ORDER BY created_at, rowid").all() as Row[]).map(toProjectLink);
  }
  /** Read one link by id, or undefined when absent. */
  getProjectLink(id: string): ProjectLink | undefined {
    const r = this.db.prepare("SELECT * FROM project_links WHERE id = ?").get(id) as Row | undefined;
    return r ? toProjectLink(r) : undefined;
  }
  /** True iff the two projects are linked (either direction) — the server-side gate `peer_message` checks. */
  areProjectsLinked(projectAId: string, projectBId: string): boolean {
    const { a, b } = canonicalProjectLinkPair(projectAId, projectBId);
    const r = this.db.prepare("SELECT 1 FROM project_links WHERE project_a_id = ? AND project_b_id = ?").get(a, b);
    return !!r;
  }
  /**
   * Create a new symmetric link, canonically ordering the pair (lexicographically smaller id first) so it
   * is represented exactly once regardless of declaration order. Caller (the REST route) validates
   * self-link / duplicate / project-existence first; the unique index is the storage-layer backstop.
   */
  createProjectLink(projectAId: string, projectBId: string): ProjectLink {
    const { a, b } = canonicalProjectLinkPair(projectAId, projectBId);
    const row: ProjectLink = { id: randomUUID(), projectAId: a, projectBId: b, createdAt: new Date().toISOString() };
    this.db.prepare(
      `INSERT INTO project_links (id, project_a_id, project_b_id, created_at) VALUES (@id, @projectAId, @projectBId, @createdAt)`,
    ).run(row);
    return row;
  }
  /** Delete a link by id (idempotent — a missing id matches nothing). */
  deleteProjectLink(id: string): void {
    this.db.prepare("DELETE FROM project_links WHERE id = ?").run(id);
  }

  // --- agents ---
  listAgents(projectId: string): Agent[] {
    return this.db.prepare("SELECT * FROM agents WHERE project_id = ? ORDER BY position")
      .all(projectId).map(toAgent);
  }
  /**
   * Every agent across every project, enriched with its project name — the bulk "Project / Agent"
   * label-map read (perf profile 2026-07-16: three web call sites each did api.projects() then
   * Promise.all(projects.map(p => api.agents(p.id))), ~26 sequential round-trips on mount). Modeled
   * on listAllSessions's JOIN pattern.
   */
  listAllAgents(): AgentListItem[] {
    const rows = this.db.prepare(
      `SELECT a.*, p.name AS project_name
       FROM agents a JOIN projects p ON a.project_id = p.id
       ORDER BY p.name, a.position`,
    ).all() as Row[];
    return rows.map((r) => ({ ...toAgent(r), projectName: r.project_name as string }));
  }
  getAgent(id: string): Agent | undefined {
    const r = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as Row | undefined;
    return r ? toAgent(r) : undefined;
  }
  insertAgent(a: Agent): void {
    this.db.prepare(
      `INSERT INTO agents (id,project_id,name,startup_prompt,position,profile_id,endpoint,io_schema,connections,capabilities)
       VALUES (@id,@projectId,@name,@startupPrompt,@position,@profileId,@endpoint,@ioSchema,@connections,@capabilities)`,
    ).run({
      ...a, profileId: a.profileId ?? null,
      // @decision e7dabf95 — STRIP (never reject) startupPrompt here: boot-time seeding/cloning callers
      // return void and must never throw mid-boot.
      startupPrompt: stripEscapeAndControlChars(a.startupPrompt).text,
      // Agent Runs R1: absent on plain phase-1/2 agent literals ⇒ endpoint 0 + io_schema NULL (additive).
      endpoint: a.endpoint ? 1 : 0,
      ioSchema: a.ioSchema == null ? null : JSON.stringify(a.ioSchema),
      // Card caca806c: absent on every existing caller (createAgentCore never sets these — see that
      // function's own doc on why clone never copies them) ⇒ '[]' (additive, no access).
      connections: JSON.stringify(a.connections ?? []),
      capabilities: JSON.stringify(a.capabilities ?? []),
    });
  }
  /**
   * Partial edit of an agent (name / startup prompt / assigned Profile). Omitted fields are left
   * as-is; `profileId: null` CLEARS the assignment (agent falls back to resolveProfile's plain
   * backstop). `?? null` coerces a provided-but-undefined value so an explicit clear reaches the
   * column (a truly absent key is filtered out and left as-is).
   */
  updateAgent(id: string, patch: { name?: string; startupPrompt?: string; profileId?: string | null; endpoint?: boolean; ioSchema?: unknown | null; connections?: string[]; capabilities?: CapabilityGrant[] }): void {
    const cols: Record<string, unknown> = {
      name: patch.name,
      // @decision e7dabf95 — STRIP (never reject), same posture as insertAgent above.
      startup_prompt: patch.startupPrompt === undefined ? undefined : stripEscapeAndControlChars(patch.startupPrompt).text,
      // present (incl. null → clear) writes; absent (undefined) is filtered out below and left as-is.
      profile_id: "profileId" in patch ? patch.profileId ?? null : undefined,
      // Agent Runs R1 (HUMAN-only — only the agent-edit REST surface passes these; no MCP path does,
      // so an agent can never flip its own endpoint flag). `endpoint` present writes 0/1; `ioSchema`
      // present writes JSON text (null clears). updateAgentPreset/assign_profile omit both ⇒ left as-is.
      endpoint: patch.endpoint === undefined ? undefined : patch.endpoint ? 1 : 0,
      io_schema: "ioSchema" in patch ? (patch.ioSchema == null ? null : JSON.stringify(patch.ioSchema)) : undefined,
      // Card caca806c: HUMAN-only, same posture as endpoint/ioSchema above — only the agent-edit REST
      // surface (with allowCredentialGrants) ever passes these; omitted ⇒ left as-is.
      connections: patch.connections === undefined ? undefined : JSON.stringify(patch.connections),
      capabilities: patch.capabilities === undefined ? undefined : JSON.stringify(patch.capabilities),
    };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const set = names.map((c) => `${c} = ?`).join(", ");
    this.db.prepare(`UPDATE agents SET ${set} WHERE id = ?`).run(...names.map((c) => cols[c]), id);
    if (patch.name !== undefined) this.notifyQuestionsChanged(); // the inbox row JOINs the filing agent's name (rare, human-driven)
  }
  /**
   * Atomically ADD ONE connection id to an agent's `connections` grant list (human-only REST add-one).
   * ONE SQL statement: there is no read-then-write gap for another writer to land in, so a concurrent
   * whole-list `updateAgent` is never silently reverted by this call. Idempotent: an id already present
   * writes nothing (`added:false`). A corrupt/non-array column reads as `[]` (same as `toAgent`).
   * Returns undefined when the agent does not exist.
   *
   * @decision b1df40f2 — never split this into a JS read of the list followed by a write of the list.
   */
  addAgentConnection(agentId: string, connectionId: string): { added: boolean; connections: string[] } | undefined {
    const isArray = "json_valid(connections) AND json_type(connections) = 'array'";
    const res = this.db.prepare(
      `UPDATE agents SET connections = CASE WHEN ${isArray} THEN json_insert(connections, '$[#]', ?) ELSE json_array(?) END
       WHERE id = ? AND NOT (CASE WHEN ${isArray} THEN EXISTS (SELECT 1 FROM json_each(connections) WHERE value = ?) ELSE 0 END)`,
    ).run(connectionId, connectionId, agentId, connectionId);
    const agent = this.getAgent(agentId);
    if (!agent) return undefined;
    return { added: res.changes > 0, connections: agent.connections ?? [] };
  }
  /**
   * PERMANENTLY delete an agent and CASCADE its sessions (+ each session's pending wakes + decision-inbox
   * questions + the session-keyed orchestration_events), the agent's schedules, and the runs that
   * referenced it (+ the run-keyed run_events for those runs) — in ONE transaction, so no orphan rows
   * survive (questions.session_id is a NOT NULL FK, enforced — see deleteSession). Owns ROWS
   * ONLY; the caller drops the deleted sessions' on-disk transcript snapshots (mirrors deleteSession),
   * so returns the deleted session ids. Does NOT guard live sessions — the REST layer blocks that FIRST
   * ("stop the fleet first").
   *
   * @decision 9f7f2b50
   *
   * The orchestration_events cascade excludes DURABLE_AUDIT_EVENT_KINDS — those rows survive with a
   * now-dangling session id instead of being deleted.
   */
  deleteAgent(id: string): { sessionIds: string[] } {
    const sessionIds = (this.db.prepare("SELECT id FROM sessions WHERE agent_id = ?").all(id) as Row[]).map((r) => r.id as string);
    const runIds = (this.db.prepare("SELECT id FROM runs WHERE agent_id = ?").all(id) as Row[]).map((r) => r.id as string);
    const durableKinds = [...DURABLE_AUDIT_EVENT_KINDS];
    const durablePlaceholders = durableKinds.map(() => "?").join(",");
    this.db.transaction(() => {
      for (const sid of sessionIds) {
        this.cascadeSessionForeignKeyChildren(sid); // card e152014c
        this.db.prepare(
          `DELETE FROM orchestration_events WHERE (manager_session_id = ? OR worker_session_id = ?) AND kind NOT IN (${durablePlaceholders})`,
        ).run(sid, sid, ...durableKinds);
        // pending_gate_ops is now a PERMANENT tombstone table (card e3e40167), keyed by owner_session_id
        // with no direct agent_id — cascade per session, mirroring deleteProject's own project_id cascade.
        this.db.prepare("DELETE FROM pending_gate_ops WHERE owner_session_id = ?").run(sid);
      }
      // run_events is project/run-keyed (not agent-keyed) — drop only the rows for THIS agent's runs.
      for (const rid of runIds) this.db.prepare("DELETE FROM run_events WHERE run_id = ?").run(rid);
      this.db.prepare("DELETE FROM schedules WHERE agent_id = ?").run(id);
      this.db.prepare("DELETE FROM runs WHERE agent_id = ?").run(id);
      this.db.prepare("DELETE FROM sessions WHERE agent_id = ?").run(id);
      this.db.prepare("DELETE FROM agents WHERE id = ?").run(id);
    })();
    for (const sid of sessionIds) this.notifySessionChanged(sid);
    return { sessionIds };
  }
  /** Count of an agent's sessions still live or starting — the agent-delete guard ("stop the fleet
   *  first").
   *  @decision 0368c784 — widened from 'live'-only to also count 'starting' (mirrors the live/starting
   *  check used at db.ts:9502, mcp-config-gc.ts, scratch-gc.ts, service.ts's worktree scan). */
  countLiveSessionsForAgent(id: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE agent_id = ? AND process_state IN ('live', 'starting')").get(id) as { c: number }).c;
  }

  // --- api keys (Agent Runs R1: project-scoped, hashed-at-rest, human-managed) -------------------
  // Durable in SQLite ("SQLite owns durable state"). The SECRET never persists — only a salted SHA-256
  // (salt+hash); the plaintext is returned ONCE by createApiKey/rotateApiKey and never again. The
  // PUBLIC accessors (listApiKeys/getApiKey) return `ApiKey` metadata with no salt/hash; the internal
  // record (getApiKeyRecord/authenticate) keeps them daemon-side. There is intentionally NO MCP path to
  // any of this — only the loopback human REST surface calls these (trust boundary like the git/vault writers).

  /** True iff every id is an `endpoint=true` agent in `projectId` — the allowlist-eligibility gate.
   *  Returns the first offending id (a non-endpoint, wrong-project, or unknown agent) so the caller can 400. */
  validateEndpointAllowlist(projectId: string, agentIds: string[]): { ok: true } | { ok: false; badId: string } {
    for (const id of agentIds) {
      const a = this.getAgent(id);
      if (!a || a.projectId !== projectId || !a.endpoint) return { ok: false, badId: id };
    }
    return { ok: true };
  }

  /**
   * Mint a project API key: persist the salt+hash (never the secret) + metadata, and RETURN the
   * one-time plaintext token alongside the stored public metadata. The ONLY place the plaintext exists.
   */
  createApiKey(input: {
    projectId: string; name: string; endpointAgentIds: string[]; caps: ApiKeyCaps; status?: ApiKeyStatus;
  }): { key: ApiKey; plaintext: string } {
    const minted = mintApiKey();
    const createdAt = new Date().toISOString();
    const rec: ApiKeyRecord = {
      id: minted.id, projectId: input.projectId, name: input.name,
      endpointAgentIds: input.endpointAgentIds, caps: input.caps,
      status: input.status ?? "active", createdAt, rotatedAt: null,
      salt: minted.salt, hash: minted.hash,
    };
    this.insertApiKeyRecord(rec);
    return { key: toApiKeyPublic(rec), plaintext: minted.plaintext };
  }

  private insertApiKeyRecord(rec: ApiKeyRecord): void {
    this.db.prepare(
      `INSERT INTO api_keys
         (id,project_id,name,salt,hash,endpoint_agent_ids,max_concurrent_runs,daily_token_cap,daily_spend_cap,status,created_at,rotated_at)
       VALUES (@id,@projectId,@name,@salt,@hash,@endpointAgentIds,@maxConcurrentRuns,@dailyTokenCap,@dailySpendCap,@status,@createdAt,@rotatedAt)`,
    ).run({
      id: rec.id, projectId: rec.projectId, name: rec.name, salt: rec.salt, hash: rec.hash,
      endpointAgentIds: JSON.stringify(rec.endpointAgentIds ?? []),
      maxConcurrentRuns: rec.caps.maxConcurrentRuns ?? null,
      dailyTokenCap: rec.caps.dailyTokenCap ?? null,
      dailySpendCap: rec.caps.dailySpendCap ?? null,
      status: rec.status, createdAt: rec.createdAt, rotatedAt: rec.rotatedAt ?? null,
    });
  }

  /** A project's keys as PUBLIC metadata (NO secret/hash), newest first. */
  listApiKeys(projectId: string): ApiKey[] {
    return (this.db.prepare("SELECT * FROM api_keys WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as Row[])
      .map(toApiKeyRecord).map(toApiKeyPublic);
  }
  /** One key as PUBLIC metadata (NO secret/hash); undefined if absent. */
  getApiKey(id: string): ApiKey | undefined {
    const rec = this.getApiKeyRecord(id);
    return rec ? toApiKeyPublic(rec) : undefined;
  }
  /** INTERNAL: the full record incl. salt+hash (for authenticate). Never serialize this to a client. */
  getApiKeyRecord(id: string): ApiKeyRecord | undefined {
    const r = this.db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id) as Row | undefined;
    return r ? toApiKeyRecord(r) : undefined;
  }

  /** Partial edit of a key's metadata — allowlist / caps / status / name. Omitted fields are left as-is.
   *  The secret is NEVER touched here (rotateApiKey is the only secret-changing path). */
  updateApiKey(id: string, patch: { name?: string; endpointAgentIds?: string[]; caps?: ApiKeyCaps; status?: ApiKeyStatus }): void {
    const cols: Record<string, unknown> = {
      name: patch.name,
      endpoint_agent_ids: patch.endpointAgentIds === undefined ? undefined : JSON.stringify(patch.endpointAgentIds),
      max_concurrent_runs: patch.caps === undefined ? undefined : patch.caps.maxConcurrentRuns ?? null,
      daily_token_cap: patch.caps === undefined ? undefined : patch.caps.dailyTokenCap ?? null,
      daily_spend_cap: patch.caps === undefined ? undefined : patch.caps.dailySpendCap ?? null,
      status: patch.status,
    };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const set = names.map((c) => `${c} = ?`).join(", ");
    this.db.prepare(`UPDATE api_keys SET ${set} WHERE id = ?`).run(...names.map((c) => cols[c]), id);
  }

  /**
   * Rotate a key's SECRET: mint a fresh secret for the SAME row id, overwrite salt+hash, stamp
   * rotated_at. The old plaintext stops verifying immediately (different hash); the new plaintext is
   * returned ONCE. Identity, allowlist, caps and status are preserved. Returns null if the id is unknown.
   */
  rotateApiKey(id: string): { key: ApiKey; plaintext: string } | null {
    const existing = this.getApiKeyRecord(id);
    if (!existing) return null;
    const minted = mintApiKey(id); // same id ⇒ row identity preserved, only the secret changes
    const rotatedAt = new Date().toISOString();
    this.db.prepare("UPDATE api_keys SET salt = ?, hash = ?, rotated_at = ? WHERE id = ?")
      .run(minted.salt, minted.hash, rotatedAt, id);
    return { key: toApiKeyPublic({ ...existing, salt: minted.salt, hash: minted.hash, rotatedAt }), plaintext: minted.plaintext };
  }

  /** Permanently delete a key row (hard revoke + cleanup). A soft revoke is `updateApiKey(id, {status:'revoked'})`. */
  deleteApiKey(id: string): void {
    this.db.prepare("DELETE FROM api_keys WHERE id = ?").run(id);
  }

  /**
   * Authenticate a presented token (Agent Runs R1 builds it; R3's run REST is the first CALLER).
   * Parse → O(1) lookup by embedded id → CONSTANT-TIME secret verify → status gate. Verify the secret
   * BEFORE consulting status so a wrong secret never reveals whether a key is paused/revoked.
   */
  authenticateApiKey(token: unknown): ApiKeyAuth {
    const parsed = parseApiKey(token);
    if (!parsed) return { ok: false, reason: "malformed" };
    const rec = this.getApiKeyRecord(parsed.id);
    if (!rec) return { ok: false, reason: "unknown" };
    if (!verifySecret(parsed.secret, rec.salt, rec.hash)) return { ok: false, reason: "bad-secret" };
    if (rec.status === "revoked") return { ok: false, reason: "revoked" };
    if (rec.status === "paused") return { ok: false, reason: "paused" };
    return { ok: true, key: toApiKeyPublic(rec) };
  }

  // --- gateway tokens (access-story Phase B, card 56ffe50a: daemon-global, hashed-at-rest) -------
  // Same "hashed at rest, plaintext once" contract as api_keys above, but NOT project-scoped and with
  // no endpoint allowlist / caps — see the gateway_tokens table comment. No MCP path — loopback human
  // REST only (same trust boundary as the api_keys writers).

  /** Mint a gateway token: persist the salt+hash + metadata, RETURN the one-time plaintext. */
  createGatewayToken(name: string): { token: GatewayToken; plaintext: string } {
    const minted = mintGatewayToken();
    const createdAt = new Date().toISOString();
    const rec: GatewayTokenRecord = { id: minted.id, name, status: "active", createdAt, rotatedAt: null, salt: minted.salt, hash: minted.hash };
    this.db.prepare(
      `INSERT INTO gateway_tokens (id,name,salt,hash,status,created_at,rotated_at) VALUES (@id,@name,@salt,@hash,@status,@createdAt,@rotatedAt)`,
    ).run(rec);
    return { token: toGatewayTokenPublic(rec), plaintext: minted.plaintext };
  }

  /** Every gateway token as PUBLIC metadata (NO secret/hash), newest first. */
  listGatewayTokens(): GatewayToken[] {
    return (this.db.prepare("SELECT * FROM gateway_tokens ORDER BY created_at DESC").all() as Row[])
      .map(toGatewayTokenRecord).map(toGatewayTokenPublic);
  }
  /** One gateway token as PUBLIC metadata (NO secret/hash); undefined if absent. */
  getGatewayToken(id: string): GatewayToken | undefined {
    const rec = this.getGatewayTokenRecord(id);
    return rec ? toGatewayTokenPublic(rec) : undefined;
  }
  /** INTERNAL: the full record incl. salt+hash (for authenticate). Never serialize this to a client. */
  getGatewayTokenRecord(id: string): GatewayTokenRecord | undefined {
    const r = this.db.prepare("SELECT * FROM gateway_tokens WHERE id = ?").get(id) as Row | undefined;
    return r ? toGatewayTokenRecord(r) : undefined;
  }

  /** Partial edit of a token's metadata — name / status (pause + revoke live here). The secret is
   *  NEVER touched here (rotateGatewayToken is the only secret-changing path). */
  updateGatewayToken(id: string, patch: { name?: string; status?: GatewayTokenStatus }): void {
    const cols: Record<string, unknown> = { name: patch.name, status: patch.status };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const set = names.map((c) => `${c} = ?`).join(", ");
    this.db.prepare(`UPDATE gateway_tokens SET ${set} WHERE id = ?`).run(...names.map((c) => cols[c]), id);
  }

  /** Rotate a token's SECRET: mint a fresh secret for the SAME row id, overwrite salt+hash, stamp
   *  rotated_at. The old plaintext stops verifying immediately; the new plaintext is returned ONCE.
   *  This method only touches the row — it does not close any socket already open under the old secret.
   *
   *  @decision 3c205fb5 — gateway/server.ts's rotate route closes those sockets right after calling this.
   *
   *  Immediate cutover is INTENTIONAL (P5b hardening follow-up, card 80e2093f, item 1) — this in-place
   *  overwrite means ANY remote client still holding the old token breaks the moment rotation happens, until
   *  it picks up the new plaintext. There is deliberately no dual-accept grace TTL (keeping "one valid
   *  secret per token row" simple). If a live remote client needs a gap-free switch, don't rotate the token
   *  it's using — this store already supports many concurrently-active tokens, so the manual grace path is:
   *  mint a SECOND token (`createGatewayToken`) → distribute its plaintext to every remote client → confirm
   *  they've all switched → THEN revoke/delete the OLD token (`updateGatewayToken(id,{status:'revoked'})` or
   *  `deleteGatewayToken`) instead of rotating it. Every other token stays valid throughout. */
  rotateGatewayToken(id: string): { token: GatewayToken; plaintext: string } | null {
    const existing = this.getGatewayTokenRecord(id);
    if (!existing) return null;
    const minted = mintGatewayToken(id); // same id ⇒ row identity preserved, only the secret changes
    const rotatedAt = new Date().toISOString();
    this.db.prepare("UPDATE gateway_tokens SET salt = ?, hash = ?, rotated_at = ? WHERE id = ?")
      .run(minted.salt, minted.hash, rotatedAt, id);
    return { token: toGatewayTokenPublic({ ...existing, salt: minted.salt, hash: minted.hash, rotatedAt }), plaintext: minted.plaintext };
  }

  /** Permanently delete a gateway token row (hard revoke). A soft revoke is
   *  `updateGatewayToken(id, {status:'revoked'})`. */
  deleteGatewayToken(id: string): void {
    this.db.prepare("DELETE FROM gateway_tokens WHERE id = ?").run(id);
  }

  /**
   * Authenticate a presented token against the gateway_tokens store, FAILING CLOSED. Parse (the
   * `lgw_` prefix — a Run key or anything else fails to parse here, scoping this to gateway tokens
   * only) → O(1) lookup by embedded id → CONSTANT-TIME secret verify → status gate. Verify the secret
   * BEFORE consulting status so a wrong secret never reveals whether a token is paused/revoked.
   */
  authenticateGatewayToken(token: unknown): GatewayTokenAuth {
    const parsed = parseGatewayToken(token);
    if (!parsed) return { ok: false, reason: "malformed" };
    const rec = this.getGatewayTokenRecord(parsed.id);
    if (!rec) return { ok: false, reason: "unknown" };
    if (!verifySecret(parsed.secret, rec.salt, rec.hash)) return { ok: false, reason: "bad-secret" };
    if (rec.status === "revoked") return { ok: false, reason: "revoked" };
    if (rec.status === "paused") return { ok: false, reason: "paused" };
    return { ok: true, token: toGatewayTokenPublic(rec) };
  }

  // --- remote-gateway auth-failure lockout (access-story Phase C, card 6bc02f50) — LEGACY, no longer consulted ----
  // Card 179b6227 replaced the db-backed per-ip hard lockout with an in-memory failed-auth throttle
  // (gateway/remote-rate-limit.ts). Nothing in src reads or writes `gateway_auth_attempts` any more; the table and
  // these three methods remain (no schema change) so a row persisted before the upgrade is inert, and a test can seed
  // one to prove that. Safe to delete together in a later schema cleanup.

  /** The current lockout-state row for an ip; undefined = never failed (or already cleared). */
  getGatewayAuthAttempts(ip: string): LockoutState | undefined {
    const r = this.db.prepare(
      "SELECT attempts, window_start, locked_until FROM gateway_auth_attempts WHERE ip = ?",
    ).get(ip) as Row | undefined;
    return rowToLockoutState(r);
  }
  /** Bump the failed-gateway-auth counter for an ip, locking out at `policy.maxAttempts` — the SAME
   *  sliding-window/lockout math as recordPairingFailure, via the shared primitive. */
  recordGatewayAuthFailure(ip: string, nowMs: number, policy: { maxAttempts: number; windowMs: number; lockoutMs: number }): void {
    const next = computeFailureUpdate(this.getGatewayAuthAttempts(ip), nowMs, policy);
    this.db.prepare(
      `INSERT INTO gateway_auth_attempts (ip, attempts, window_start, locked_until)
       VALUES (@ip, @attempts, @windowStart, @lockedUntil)
       ON CONFLICT(ip) DO UPDATE SET attempts = @attempts, window_start = @windowStart, locked_until = @lockedUntil`,
    ).run({ ip, attempts: next.attempts, windowStart: next.windowStart, lockedUntil: next.lockedUntil });
  }
  /** Clear an ip's gateway-auth failure counter — a successful auth wipes the strikes (mirrors
   *  clearPairingAttempts). */
  clearGatewayAuthAttempts(ip: string): void {
    this.db.prepare("DELETE FROM gateway_auth_attempts WHERE ip = ?").run(ip);
  }

  // --- agent runs (R2: ephemeral AgentRun records) ----------------------------------------------
  // Durable in SQLite. The run row is the source of truth for a run's lifecycle; the ephemeral `run`
  // session that drives it is 1:1 via session_id. JSON columns (input/schema/result/usage) round-trip
  // through toRun. Internal-only in R2 (the run-starter calls insertRun/setRun*); R3's keyed REST layers on.

  insertRun(r: AgentRun): void {
    this.db.prepare(
      `INSERT INTO runs
         (id,project_id,agent_id,session_id,key_id,status,input_json,schema_json,result_json,usage_json,transcript_ref,error,webhook_url,idempotency_key,created_at,started_at,ended_at)
       VALUES
         (@id,@projectId,@agentId,@sessionId,@keyId,@status,@inputJson,@schemaJson,@resultJson,@usageJson,@transcriptRef,@error,@webhookUrl,@idempotencyKey,@createdAt,@startedAt,@endedAt)`,
    ).run({
      id: r.id, projectId: r.projectId, agentId: r.agentId,
      sessionId: r.sessionId ?? null, keyId: r.keyId ?? null, status: r.status,
      inputJson: JSON.stringify(r.input ?? null),
      schemaJson: r.schema == null ? null : JSON.stringify(r.schema),
      resultJson: r.result == null ? null : JSON.stringify(r.result),
      usageJson: r.usage == null ? null : JSON.stringify(r.usage),
      transcriptRef: r.transcriptRef ?? null, error: r.error ?? null,
      // Agent Runs R3: NULL on R2 internal runs (additive). The unique index covers the non-null pairs.
      webhookUrl: r.webhookUrl ?? null, idempotencyKey: r.idempotencyKey ?? null,
      createdAt: r.createdAt, startedAt: r.startedAt ?? null, endedAt: r.endedAt ?? null,
    });
  }
  getRun(id: string): AgentRun | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Row | undefined;
    return row ? toRun(row) : undefined;
  }
  /**
   * Agent Runs R3 idempotency lookup: the existing run for a `(keyId, idempotencyKey)` pair, if any.
   * The keyed POST /api/runs consults this BEFORE starting — a hit returns the SAME runId with no second
   * start (no double-spend). Both args are non-null by contract (the route only calls this when the caller
   * supplied an idempotencyKey, and an authed run always carries a keyId), matching the partial index.
   *
   * Idempotency-on-failure (Agent Runs #4): EXCLUDE terminal-failure runs (mirrors the index
   * predicate) — a pair whose only run(s) FAILED/timed_out/cancelled returns undefined, so POST
   * /api/runs starts a FRESH attempt; a completed/in-flight run still replays (true idempotency for
   * successes + in-flight preserved).
   */
  getRunByIdempotency(keyId: string, idempotencyKey: string): AgentRun | undefined {
    const row = this.db.prepare(
      "SELECT * FROM runs WHERE key_id = ? AND idempotency_key = ? AND status NOT IN ('failed','timed_out','cancelled')",
    ).get(keyId, idempotencyKey) as Row | undefined;
    return row ? toRun(row) : undefined;
  }
  /** The run driving a given `run` session (1:1) — the run MCP resolves session→run server-side. */
  getRunBySession(sessionId: string): AgentRun | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE session_id = ?").get(sessionId) as Row | undefined;
    return row ? toRun(row) : undefined;
  }
  /** A project's runs, newest first (R3's "Runs" view + diagnostics). */
  listRuns(projectId: string): AgentRun[] {
    return (this.db.prepare("SELECT * FROM runs WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as Row[]).map(toRun);
  }
  /** Move a run to a (typically in-flight) status, optionally stamping started_at. */
  setRunStatus(id: string, status: RunStatus, opts: { startedAt?: string } = {}): void {
    const cols: Record<string, unknown> = { status, started_at: opts.startedAt };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    const set = names.map((c) => `${c} = ?`).join(", ");
    this.db.prepare(`UPDATE runs SET ${set} WHERE id = ?`).run(...names.map((c) => cols[c]), id);
  }
  /** Record a completed run's result and mark it terminal (status=completed, ended_at stamped). */
  recordRunResult(id: string, result: unknown, endedAt = new Date().toISOString()): void {
    this.db.prepare("UPDATE runs SET result_json = ?, status = 'completed', ended_at = ? WHERE id = ?")
      .run(JSON.stringify(result ?? null), endedAt, id);
  }
  /**
   * Mark a run terminally failed/timed_out/cancelled with an error detail. completed/timed_out/cancelled
   * are sticky: on one of those it returns false and changes nothing. `failed` stays overwritable on
   * purpose — startRun replaces onRunSessionExit's generic failure with the precise spawn error when the
   * exit wins the race. Returns whether a row changed.
   */
  failRun(id: string, error: string, status: Extract<RunStatus, "failed" | "timed_out" | "cancelled"> = "failed", endedAt = new Date().toISOString()): boolean {
    return this.db.prepare("UPDATE runs SET status = ?, error = ?, ended_at = ? WHERE id = ? AND status NOT IN ('completed','timed_out','cancelled')")
      .run(status, error, endedAt, id).changes > 0;
  }
  /** Retain a run's usage snapshot + transcript pointer at teardown (omitted fields left as-is). */
  setRunTeardown(id: string, patch: { usage?: unknown; transcriptRef?: string | null }): void {
    const cols: Record<string, unknown> = {
      usage_json: patch.usage === undefined ? undefined : patch.usage == null ? null : JSON.stringify(patch.usage),
      transcript_ref: "transcriptRef" in patch ? patch.transcriptRef ?? null : undefined,
    };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const set = names.map((c) => `${c} = ?`).join(", ");
    this.db.prepare(`UPDATE runs SET ${set} WHERE id = ?`).run(...names.map((c) => cols[c]), id);
  }
  /** In-flight (non-terminal) runs — the boot reconcile fails these (runs do NOT resume). */
  listInterruptedRuns(): AgentRun[] {
    return (this.db.prepare("SELECT * FROM runs WHERE status IN ('queued','starting','running') ORDER BY created_at").all() as Row[]).map(toRun);
  }
  // --- Agent Runs R4a: per-key cap accessors + the kill-switch's in-flight set ---------------------
  /** How many runs THIS key currently has in flight (queued/starting/running) — the concurrency-cap counter. */
  countInFlightRunsForKey(keyId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM runs WHERE key_id = ? AND status IN ('queued','starting','running')")
      .get(keyId) as { c: number }).c;
  }
  /** THIS key's in-flight runs (queued/starting/running), oldest first — the per-key kill-switch's cancel set. */
  listInFlightRunsForKey(keyId: string): AgentRun[] {
    return (this.db.prepare("SELECT * FROM runs WHERE key_id = ? AND status IN ('queued','starting','running') ORDER BY created_at")
      .all(keyId) as Row[]).map(toRun);
  }
  /**
   * Best-effort daily TOKEN usage for a key: sum the `inputTokens` field of every retained run-usage
   * snapshot for THIS key created at/after `sinceIso` (the trailing-24h window the caller computes).
   * Agent Runs #2 MIGRATED `usage.inputTokens` from the last-turn occupancy snapshot to CUMULATIVE
   * billed input tokens (summed across all the run's turns; see `readRunUsage`), so this sum is now a
   * genuine trailing-24h input-token meter rather than a coarse occupancy proxy. Runs with no usage_json
   * (in-flight / never recorded) contribute 0. Used by the POST /api/runs daily-token-cap gate.
   */
  sumKeyTokensSince(keyId: string, sinceIso: string): number {
    const row = this.db.prepare(
      "SELECT COALESCE(SUM(json_extract(usage_json, '$.inputTokens')), 0) AS t FROM runs WHERE key_id = ? AND created_at >= ? AND usage_json IS NOT NULL",
    ).get(keyId, sinceIso) as { t: number | null };
    return row.t ?? 0;
  }

  /**
   * Best-effort daily SPEND (USD) for a key: sum the `costUsd` field of every retained run-usage snapshot
   * for THIS key created at/after `sinceIso` (Agent Runs #2). `costUsd` is computed at teardown from the
   * run's cumulative usage × the per-model price table (see `sessions/pricing.ts`); an unknown model
   * records 0 (never throws), so this is a best-effort backstop, not a billing ledger. Runs with no
   * usage_json (or no costUsd) contribute 0. Used by the POST /api/runs daily-spend-cap gate.
   */
  sumKeySpendSince(keyId: string, sinceIso: string): number {
    const row = this.db.prepare(
      "SELECT COALESCE(SUM(json_extract(usage_json, '$.costUsd')), 0) AS t FROM runs WHERE key_id = ? AND created_at >= ? AND usage_json IS NOT NULL",
    ).get(keyId, sinceIso) as { t: number | null };
    return row.t ?? 0;
  }

  /**
   * Read-only HISTORICAL run-usage aggregation for the usage-history surface (GET /api/usage/history):
   * grand totals + per-project + per-agent breakdowns over every retained run-usage snapshot created
   * at/after `sinceIso`, optionally scoped to ONE project. The `runs` table is Loom's only persisted
   * time-series usage data (interactive sessions keep no history). Mirrors the COALESCE(SUM(json_extract(
   * usage_json,'$.field'))) shape of sumKeyTokensSince/sumKeySpendSince, but across the full breakdown and
   * joined to projects/agents for display names (like listAllSessions). Token/cost fields read the
   * CUMULATIVE per-run snapshot (Agent Runs #2). Runs with no usage_json (in-flight / never recorded) are
   * excluded. When projectId is omitted/null/"all" the aggregation spans every project. Best-effort: a run
   * whose model had no price recorded 0 costUsd, so totals are a meter, not a billing ledger.
   */
  aggregateRunUsage(opts: { sinceIso: string; projectId?: string | null }): {
    totals: UsageHistoryTotals;
    byProject: UsageHistoryProject[];
    byAgent: UsageHistoryAgent[];
  } {
    const scoped = opts.projectId != null && opts.projectId !== "all";
    const params: Record<string, string> = { sinceIso: opts.sinceIso };
    if (scoped) params.projectId = opts.projectId as string;
    // runs aliased `r` in every query (join or not) so the column refs are identical throughout.
    const where = `r.created_at >= @sinceIso AND r.usage_json IS NOT NULL${scoped ? " AND r.project_id = @projectId" : ""}`;
    // CUMULATIVE per-run usage fields (Agent Runs #2), summed; a NULL/missing field coalesces to 0.
    const sums = `
      COUNT(*) AS runs,
      COALESCE(SUM(json_extract(r.usage_json, '$.inputTokens')), 0) AS inputTokens,
      COALESCE(SUM(json_extract(r.usage_json, '$.outputTokens')), 0) AS outputTokens,
      COALESCE(SUM(json_extract(r.usage_json, '$.cacheCreationTokens')), 0) AS cacheCreationTokens,
      COALESCE(SUM(json_extract(r.usage_json, '$.cacheReadTokens')), 0) AS cacheReadTokens,
      COALESCE(SUM(json_extract(r.usage_json, '$.costUsd')), 0) AS costUsd`;
    const num = (v: unknown): number => Number(v) || 0;
    const measures = (row: Row): UsageHistoryTotals => ({
      runs: num(row.runs),
      inputTokens: num(row.inputTokens),
      outputTokens: num(row.outputTokens),
      cacheCreationTokens: num(row.cacheCreationTokens),
      cacheReadTokens: num(row.cacheReadTokens),
      costUsd: num(row.costUsd),
    });

    const t = this.db.prepare(`SELECT ${sums} FROM runs r WHERE ${where}`).get(params) as Row;
    const totals = measures(t);

    const byProject = (this.db.prepare(
      `SELECT r.project_id AS projectId, p.name AS projectName, ${sums}
       FROM runs r LEFT JOIN projects p ON r.project_id = p.id
       WHERE ${where} GROUP BY r.project_id ORDER BY costUsd DESC, runs DESC`,
    ).all(params) as Row[]).map((row) => ({
      projectId: row.projectId as string,
      projectName: (row.projectName as string | null) ?? null,
      ...measures(row),
    }));

    // LEFT JOIN agents (for the name) AND projects (on the agent's project_id, for the OWNING-project
    // label) so identically-named agents across projects disambiguate in the "all" scope.
    const byAgent = (this.db.prepare(
      `SELECT r.agent_id AS agentId, a.name AS agentName, a.project_id AS projectId, p.name AS projectName, ${sums}
       FROM runs r LEFT JOIN agents a ON r.agent_id = a.id LEFT JOIN projects p ON a.project_id = p.id
       WHERE ${where} GROUP BY r.agent_id ORDER BY costUsd DESC, runs DESC`,
    ).all(params) as Row[]).map((row) => ({
      agentId: row.agentId as string,
      agentName: (row.agentName as string | null) ?? null,
      projectId: (row.projectId as string | null) ?? null,
      projectName: (row.projectName as string | null) ?? null,
      ...measures(row),
    }));

    return { totals, byProject, byAgent };
  }

  // --- Session usage telemetry (epic c9924bcd): the DATA layer for daemon-collected interactive-session
  // usage. Each `session_usage_samples` row is a per-interval DELTA (additive), so totals/buckets are a
  // plain SUM — no read-time monotonicity math (the sampler, card B, computes the deltas + handles
  // transcript resets). insertUsageSample appends one row; aggregateSessionUsage reads totals +
  // byProject/byAgent/byDay/bySession over a window (each row also carries its own `cacheHitRatio` — the
  // prompt-cache-health tripwire, card 0dd60be4); pruneUsageSamples enforces retention. Mirrors
  // aggregateRunUsage's COALESCE(SUM(...)) + LEFT JOIN projects/agents-for-names + GROUP BY shape, but
  // SUMs the stored numeric DELTA columns directly (each row is already a delta — not a json_extract of a
  // cumulative snapshot). ---

  /** Append one usage sample (a per-interval billed-usage DELTA for a session segment). `taskId` (card
   *  58d5a36f) is denormalized from the session's own `taskId` at call time — `null` for a manager/
   *  platform session (no single task) or a caller that doesn't resolve one. */
  insertUsageSample(s: UsageSample): void {
    this.db.prepare(
      `INSERT INTO session_usage_samples
         (id,session_id,project_id,agent_id,model,ts,input_tokens,output_tokens,cache_creation_tokens,cache_read_tokens,cost_usd,task_id)
       VALUES
         (@id,@sessionId,@projectId,@agentId,@model,@ts,@inputTokens,@outputTokens,@cacheCreationTokens,@cacheReadTokens,@costUsd,@taskId)`,
    ).run({
      id: s.id, sessionId: s.sessionId, projectId: s.projectId,
      agentId: s.agentId ?? null, model: s.model ?? null, ts: s.ts,
      inputTokens: s.inputTokens, outputTokens: s.outputTokens,
      cacheCreationTokens: s.cacheCreationTokens, cacheReadTokens: s.cacheReadTokens,
      costUsd: s.costUsd, taskId: s.taskId ?? null,
    });
  }

  /**
   * Read-only HISTORICAL interactive-session usage aggregation for GET /api/usage/sessions/history: grand
   * totals + per-project + per-agent + per-SESSION + per-DAY breakdowns over every sample at/after
   * `sinceIso`, optionally scoped to ONE project. Mirrors aggregateRunUsage's COALESCE(SUM(...)) + LEFT
   * JOIN projects/agents-for-names + GROUP BY shape, but SUMs the stored numeric DELTA columns directly
   * (each row is already a per-interval delta — no json_extract, no monotonicity math). `byDay` buckets
   * via GROUP BY substr(ts,1,10) (the ISO date), ordered ascending, for the over-time chart; `bySession`
   * (capped, cost/samples-ranked — see its own comment above) is the one breakdown fine enough to score a
   * meaningful prompt-cache hit ratio, since it isn't blended across sessions with different startup
   * prefixes. Every row of every breakdown (plus `totals` itself) carries its own `cacheHitRatio`. When
   * projectId is omitted/null/"all" the aggregation spans every project. `bucket` is reserved for future
   * granularities (the over-time series is day-grained today). Cost is best-effort — an unpriced model's
   * samples contribute 0 costUsd.
   *
   * `taskBreakdown` (card 58d5a36f, default false): when true, ALSO computes `byTask`/
   * `orchestrationOverhead`/`unattributed` — omitted (not an empty array/zeroed row) otherwise, so an
   * ordinary call pays nothing extra. Effective task id per sample is `COALESCE(s.task_id, ses.task_id)`
   * — the denormalized column when the sample carries one (this ALONE is enough to resolve a task even
   * once the session row is purged — the whole point of denormalizing it), else a live fallback join for
   * a historical row recorded before that column existed. These three buckets are a STRICT PARTITION of
   * every in-window sample (every row lands in EXACTLY one, and together they sum to `totals`):
   *   - a row whose LIVE `sessions.role` is 'manager'/'platform' → `orchestrationOverhead`, regardless of
   *     its effective task id (one session, many tasks over its lifetime — never honestly attributable to
   *     any single task; `insertUsageSample`'s callers are expected to never denormalize a task id for
   *     these roles in the first place — see `UsageSample.taskId`'s own doc — but this read-side check is
   *     the one that actually enforces the exclusion, independent of write-side discipline).
   *   - else, a row with a resolvable effective task id → `byTask`.
   *   - else (no resolvable task id AND not manager/platform — e.g. a plain/setup/auditor/assistant/
   *     operator session with no task, OR a purged session whose sample never carried its own task id) →
   *     `unattributed`.
   */
  aggregateSessionUsage(opts: { sinceIso: string; projectId?: string | null; bucket?: "day"; taskBreakdown?: boolean }): {
    totals: SessionUsageTotals;
    byProject: SessionUsageProject[];
    byAgent: SessionUsageAgent[];
    byDay: SessionUsageDay[];
    bySession: SessionUsageSession[];
    byTask?: SessionUsageTask[];
    orchestrationOverhead?: SessionUsageTotals;
    unattributed?: SessionUsageTotals;
  } {
    const scoped = opts.projectId != null && opts.projectId !== "all";
    const params: Record<string, string> = { sinceIso: opts.sinceIso };
    if (scoped) params.projectId = opts.projectId as string;
    // samples aliased `s` in every query (join or not) so the column refs are identical throughout.
    const where = `s.ts >= @sinceIso${scoped ? " AND s.project_id = @projectId" : ""}`;
    // Each row's columns are already per-interval DELTAS; sum directly (a NULL/missing field coalesces to 0).
    const sums = `
      COUNT(*) AS samples,
      COALESCE(SUM(s.input_tokens), 0) AS inputTokens,
      COALESCE(SUM(s.output_tokens), 0) AS outputTokens,
      COALESCE(SUM(s.cache_creation_tokens), 0) AS cacheCreationTokens,
      COALESCE(SUM(s.cache_read_tokens), 0) AS cacheReadTokens,
      COALESCE(SUM(s.cost_usd), 0) AS costUsd`;
    // Same shape as `sums` above, parameterized on the aliased table name — the byTask/orchestrationOverhead
    // queries below read the effective columns off a derived subquery aliased `eff`, not `s` directly.
    const sumsFor = (alias: string): string => `
      COUNT(*) AS samples,
      COALESCE(SUM(${alias}.input_tokens), 0) AS inputTokens,
      COALESCE(SUM(${alias}.output_tokens), 0) AS outputTokens,
      COALESCE(SUM(${alias}.cache_creation_tokens), 0) AS cacheCreationTokens,
      COALESCE(SUM(${alias}.cache_read_tokens), 0) AS cacheReadTokens,
      COALESCE(SUM(${alias}.cost_usd), 0) AS costUsd`;
    const num = (v: unknown): number => Number(v) || 0;
    const measures = (row: Row): SessionUsageTotals => {
      const t = {
        samples: num(row.samples),
        inputTokens: num(row.inputTokens),
        outputTokens: num(row.outputTokens),
        cacheCreationTokens: num(row.cacheCreationTokens),
        cacheReadTokens: num(row.cacheReadTokens),
        costUsd: num(row.costUsd),
      };
      return { ...t, cacheHitRatio: cacheHitRatio(t) };
    };

    const t = this.db.prepare(`SELECT ${sums} FROM session_usage_samples s WHERE ${where}`).get(params) as Row;
    const totals = measures(t);

    const byProject = (this.db.prepare(
      `SELECT s.project_id AS projectId, p.name AS projectName, ${sums}
       FROM session_usage_samples s LEFT JOIN projects p ON s.project_id = p.id
       WHERE ${where} GROUP BY s.project_id ORDER BY costUsd DESC, samples DESC`,
    ).all(params) as Row[]).map((row) => ({
      projectId: row.projectId as string,
      projectName: (row.projectName as string | null) ?? null,
      ...measures(row),
    }));

    // LEFT JOIN agents (for the name) AND projects (on the agent's project_id, for the OWNING-project
    // label) so identically-named agents across projects disambiguate in the "all" scope.
    const byAgent = (this.db.prepare(
      `SELECT s.agent_id AS agentId, a.name AS agentName, a.project_id AS projectId, p.name AS projectName, ${sums}
       FROM session_usage_samples s LEFT JOIN agents a ON s.agent_id = a.id LEFT JOIN projects p ON a.project_id = p.id
       WHERE ${where} GROUP BY s.agent_id ORDER BY costUsd DESC, samples DESC`,
    ).all(params) as Row[]).map((row) => ({
      agentId: (row.agentId as string | null) ?? null,
      agentName: (row.agentName as string | null) ?? null,
      projectId: (row.projectId as string | null) ?? null,
      projectName: (row.projectName as string | null) ?? null,
      ...measures(row),
    }));

    const byDay = (this.db.prepare(
      `SELECT substr(s.ts, 1, 10) AS day, ${sums}
       FROM session_usage_samples s WHERE ${where} GROUP BY day ORDER BY day ASC`,
    ).all(params) as Row[]).map((row) => ({
      day: row.day as string,
      ...measures(row),
    }));

    // Per-SESSION breakdown (rec#1 follow-up, card 0dd60be4): the one granularity fine enough to score a
    // meaningful cacheHitRatio per below — byProject/byAgent blend many sessions' prefixes together, but
    // one long-running session (a manager, most usefully) has ONE fixed startup prefix, so its OWN ratio
    // is the direct empirical read on prefix byte-stability. LEFT JOIN sessions for `role` (a session row
    // can be pruned/gone; NULL is fine — the row still reports by id). Capped + ranked by cost/samples
    // (same ORDER as byProject/byAgent) since a long-lived install accumulates far more distinct sessions
    // than projects/agents — the top spenders by usage are exactly the long-running managers this is for.
    const SESSION_BREAKDOWN_LIMIT = 50;
    const bySession = (this.db.prepare(
      `SELECT s.session_id AS sessionId, ses.role AS role, s.agent_id AS agentId, a.name AS agentName,
              s.project_id AS projectId, p.name AS projectName, ${sums}
       FROM session_usage_samples s
       LEFT JOIN sessions ses ON s.session_id = ses.id
       LEFT JOIN agents a ON s.agent_id = a.id
       LEFT JOIN projects p ON s.project_id = p.id
       WHERE ${where} GROUP BY s.session_id ORDER BY costUsd DESC, samples DESC LIMIT @limit`,
    ).all({ ...params, limit: SESSION_BREAKDOWN_LIMIT }) as Row[]).map((row) => ({
      sessionId: row.sessionId as string,
      role: (row.role as string | null) ?? null,
      agentId: (row.agentId as string | null) ?? null,
      agentName: (row.agentName as string | null) ?? null,
      projectId: row.projectId as string,
      projectName: (row.projectName as string | null) ?? null,
      ...measures(row),
    }));

    if (!opts.taskBreakdown) return { totals, byProject, byAgent, byDay, bySession };

    // byTask / orchestrationOverhead (card 58d5a36f): a derived subquery aliased `eff` resolves the
    // EFFECTIVE task id + live role ONCE (COALESCE over the denormalized column + the join fallback),
    // so both queries below read the same resolution rather than repeating the COALESCE/JOIN twice and
    // risking the two drifting apart.
    const effBase = `
      SELECT s.*, COALESCE(s.task_id, ses.task_id) AS effTaskId, ses.role AS role
      FROM session_usage_samples s
      LEFT JOIN sessions ses ON s.session_id = ses.id
      WHERE ${where}`;
    const byTask = (this.db.prepare(
      `SELECT eff.effTaskId AS taskId, t.title AS taskTitle, t.column_key AS taskColumnKey, ${sumsFor("eff")}
       FROM (${effBase}) eff
       LEFT JOIN tasks t ON eff.effTaskId = t.id
       WHERE eff.effTaskId IS NOT NULL AND (eff.role IS NULL OR eff.role NOT IN ('manager', 'platform'))
       GROUP BY eff.effTaskId ORDER BY costUsd DESC, samples DESC`,
    ).all(params) as Row[]).map((row) => ({
      taskId: row.taskId as string,
      taskTitle: (row.taskTitle as string | null) ?? null,
      taskColumnKey: (row.taskColumnKey as string | null) ?? null,
      ...measures(row),
    }));

    const overheadRow = this.db.prepare(
      `SELECT ${sumsFor("eff")} FROM (${effBase}) eff WHERE eff.role IN ('manager', 'platform')`,
    ).get(params) as Row;
    const orchestrationOverhead = measures(overheadRow);

    // The third partition member (card 58d5a36f Code Review): neither a manager/platform session NOR a
    // resolvable task id — a plain/setup/auditor/assistant/operator session with no task, or a sample
    // whose session row has since been purged and never carried its own task id. byTask + overhead +
    // unattributed sums EXACTLY to totals by construction (see this method's own doc for the partition).
    const unattributedRow = this.db.prepare(
      `SELECT ${sumsFor("eff")} FROM (${effBase}) eff
       WHERE eff.effTaskId IS NULL AND (eff.role IS NULL OR eff.role NOT IN ('manager', 'platform'))`,
    ).get(params) as Row;
    const unattributed = measures(unattributedRow);

    return { totals, byProject, byAgent, byDay, bySession, byTask, orchestrationOverhead, unattributed };
  }

  /** Retention: delete every sample older than `beforeIso` (ts < beforeIso). Returns rows removed. */
  pruneUsageSamples(beforeIso: string): number {
    return this.db.prepare("DELETE FROM session_usage_samples WHERE ts < ?").run(beforeIso).changes;
  }

  /** Best-effort ACTIVITY signal for ContextWatcher's blind-turn detector — a per-interval billed-usage
   *  SUM, never a context-occupancy estimate.
   *
   *  @decision fdf1291f
   *
   *  `null` means no sample has landed yet. */
  getUsageActivitySince(sessionId: string, sinceIso: string): { totalTokens: number; sampleCount: number } | null {
    const r = this.db.prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(input_tokens + output_tokens + cache_creation_tokens + cache_read_tokens), 0) AS total
       FROM session_usage_samples WHERE session_id = ? AND ts >= ?`,
    ).get(sessionId, sinceIso) as { n: number; total: number };
    if (r.n === 0) return null;
    return { totalTokens: Number(r.total) || 0, sampleCount: r.n };
  }

  /**
   * The sampler's RESTART-SAFE baseline: the already-persisted token SUM per session (one GROUP BY scan).
   * `lastSeen` is in-memory and wiped on every daemon restart, so without this the sampler's FIRST-sight
   * delta after a restart would re-emit a still-live session's whole transcript cumulative — double-counting
   * everything already recorded. With it, first-sight delta = `transcript_cumulative − this[sessionId]`: a
   * session resumed across the restart (plain `--resume` REUSES its engine id + the SAME transcript, which
   * still holds the full pre-restart cumulative) counts only the UNCOUNTED remainder, while a genuinely new
   * session (no prior rows) still counts its full cumulative-so-far. Each row is already a per-interval delta,
   * so the per-session total is a plain SUM (epic c9924bcd, card B).
   */
  usagePersistedTotalsBySession(): Map<string, { inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number }> {
    const rows = this.db.prepare(
      `SELECT session_id AS sessionId,
              COALESCE(SUM(input_tokens), 0) AS inputTokens,
              COALESCE(SUM(output_tokens), 0) AS outputTokens,
              COALESCE(SUM(cache_creation_tokens), 0) AS cacheCreationTokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens
       FROM session_usage_samples GROUP BY session_id`,
    ).all() as Row[];
    const out = new Map<string, { inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number }>();
    for (const r of rows) {
      out.set(r.sessionId as string, {
        inputTokens: Number(r.inputTokens) || 0,
        outputTokens: Number(r.outputTokens) || 0,
        cacheCreationTokens: Number(r.cacheCreationTokens) || 0,
        cacheReadTokens: Number(r.cacheReadTokens) || 0,
      });
    }
    return out;
  }

  /** Truncate the derived usage-samples table (returns rows removed). Used ONLY by the one-shot corrective
   *  reset (UsageSampler.correctiveResetOnce) that rebuilds inflated telemetry from scratch — this table is
   *  pure derived data (re-seedable from the on-disk transcripts via the boot backfill). */
  clearUsageSamples(): number {
    return this.db.prepare("DELETE FROM session_usage_samples").run().changes;
  }

  // --- Agent Runs follow-up #1: the run-scoped audit trail (cap-rejections) -------------------------
  // Project-scoped, NOT session-keyed (orchestration_events doesn't fit — a cap-reject has no session).
  // The core write is the 429 cap-rejection at POST /api/runs (no run row is created there, so this is the
  // ONLY trace). The route's call site swallows any fault from insertRunEvent — audit is best-effort and
  // must never change the 429 response or the cap enforcement.

  /** Append a run-scoped audit event (detail serialized to JSON). */
  insertRunEvent(e: RunEvent): void {
    this.db.prepare(
      `INSERT INTO run_events (id,project_id,key_id,run_id,kind,detail_json,created_at)
       VALUES (@id,@projectId,@keyId,@runId,@kind,@detailJson,@createdAt)`,
    ).run({
      id: e.id, projectId: e.projectId, keyId: e.keyId ?? null, runId: e.runId ?? null,
      kind: e.kind, detailJson: e.detail == null ? null : JSON.stringify(e.detail),
      createdAt: e.createdAt,
    });
  }
  /** A project's run-events, newest first, bounded (default 200) — the Runs-page cap-rejection strip. */
  listRunEvents(projectId: string, limit = 200): RunEvent[] {
    return (this.db.prepare("SELECT * FROM run_events WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(projectId, limit) as Row[]).map(toRunEvent);
  }

  // --- profiles (platform-level rigs; read path + seed) ---
  listProfiles(): Profile[] {
    return (this.db.prepare("SELECT * FROM profiles ORDER BY name").all() as Row[]).map(toProfile);
  }
  getProfile(id: string): Profile | undefined {
    const r = this.db.prepare("SELECT * FROM profiles WHERE id = ?").get(id) as Row | undefined;
    return r ? toProfile(r) : undefined;
  }
  insertProfile(p: Profile): void {
    this.db.prepare(
      `INSERT INTO profiles (id,name,role,description,allow_delta,skills,model,icon,browser_testing,document_conversion,vault_write,restricted_tools,no_commit,harness,codex_provider,mail_access)
       VALUES (@id,@name,@role,@description,@allowDelta,@skills,@model,@icon,@browserTesting,@documentConversion,@vaultWrite,@restrictedTools,@noCommit,@harness,@codexProvider,@mailAccess)`,
    ).run({
      id: p.id, name: p.name, role: p.role ?? null, description: p.description,
      // string[] columns persist as JSON text; skills NULL means "deliver all".
      allowDelta: JSON.stringify(p.allowDelta ?? []),
      skills: p.skills == null ? null : JSON.stringify(p.skills),
      model: p.model ?? null, icon: p.icon ?? null,
      browserTesting: p.browserTesting ? 1 : 0, // boolean ↔ INTEGER; absent ⇒ 0 (off)
      documentConversion: p.documentConversion ? 1 : 0, // boolean ↔ INTEGER; absent ⇒ 0 (off)
      vaultWrite: p.vaultWrite ? 1 : 0, // boolean ↔ INTEGER; absent ⇒ 0 (off)
      restrictedTools: p.restrictedTools ? 1 : 0, // boolean ↔ INTEGER; absent ⇒ 0 (off)
      noCommit: p.noCommit ? 1 : 0, // boolean ↔ INTEGER; absent ⇒ 0 (off)
      harness: p.harness ?? null, // NULL = "claude" (absent ⇒ today's only harness)
      codexProvider: p.codexProvider ? JSON.stringify(p.codexProvider) : null, // card 2ef54430; NULL = none
      mailAccess: serializeMailAccess(p.mailAccess), // card dd0f334b; NULL = no mail access
      // COMPILE-TIME FIELD TOTALITY (card 4dfa3c04, extending 635e347e's write-path coverage down to the
      // DB-binding layer itself): forces every key of Profile (id included — this literal binds it too)
      // to be named above. Unlike validate.ts's Omit<Profile,"id"> literal, this one binds `id` as well,
      // so the target is the full Profile, not Omit<Profile,"id">. A future field added to Profile but
      // forgotten here now fails the BUILD instead of silently never reaching the column — the exact
      // layer `635e347e` did NOT cover (see that commit's own doc comment at validate.ts:223).
    } satisfies Record<keyof Profile, unknown>);
  }
  /** Partial edit of a profile. Provided fields are written (null clears); omitted are left as-is. */
  updateProfile(id: string, patch: Partial<Omit<Profile, "id">>): void {
    // COMPILE-TIME FIELD TOTALITY (card 4dfa3c04): each entry pairs a Profile field with its DB column
    // name + bind value, so `satisfies Record<keyof Omit<Profile,"id">, ...>` below forces every field to
    // be named here — the same guarantee validate.ts:265 already gives the write path, extended down to
    // this hand-bound UPDATE. A future field forgotten here now fails the BUILD instead of silently never
    // reaching the column when patched (`cols` used to be keyed by DB column name, which is what let a
    // field slip through unnoticed — see that commit's own doc comment for the original `harness` incident
    // this pattern guards against).
    const bindings = {
      name: { column: "name", value: patch.name },
      role: { column: "role", value: patch.role },
      description: { column: "description", value: patch.description },
      allowDelta: { column: "allow_delta", value: patch.allowDelta === undefined ? undefined : JSON.stringify(patch.allowDelta) },
      skills: { column: "skills", value: patch.skills === undefined ? undefined : patch.skills === null ? null : JSON.stringify(patch.skills) },
      model: { column: "model", value: patch.model },
      icon: { column: "icon", value: patch.icon },
      browserTesting: { column: "browser_testing", value: patch.browserTesting === undefined ? undefined : patch.browserTesting ? 1 : 0 },
      documentConversion: { column: "document_conversion", value: patch.documentConversion === undefined ? undefined : patch.documentConversion ? 1 : 0 },
      vaultWrite: { column: "vault_write", value: patch.vaultWrite === undefined ? undefined : patch.vaultWrite ? 1 : 0 },
      restrictedTools: { column: "restricted_tools", value: patch.restrictedTools === undefined ? undefined : patch.restrictedTools ? 1 : 0 },
      noCommit: { column: "no_commit", value: patch.noCommit === undefined ? undefined : patch.noCommit ? 1 : 0 },
      harness: { column: "harness", value: patch.harness === undefined ? undefined : patch.harness ?? null },
      // Card 2ef54430: undefined leaves the column, null (an explicit clear) writes NULL.
      codexProvider: { column: "codex_provider", value: patch.codexProvider === undefined ? undefined : patch.codexProvider === null ? null : JSON.stringify(patch.codexProvider) },
      // Card dd0f334b: undefined leaves the column, null / an empty list writes NULL (no mail access).
      mailAccess: { column: "mail_access", value: patch.mailAccess === undefined ? undefined : serializeMailAccess(patch.mailAccess) },
    } satisfies Record<keyof Omit<Profile, "id">, { column: string; value: unknown }>;
    const entries = Object.values(bindings).filter((b) => b.value !== undefined);
    if (entries.length === 0) return;
    const set = entries.map((b) => `${b.column} = ?`).join(", ");
    this.db.prepare(`UPDATE profiles SET ${set} WHERE id = ?`).run(...entries.map((b) => b.value), id);
    if (patch.mailAccess !== undefined) this.narrowSessionMailAccessForProfile(id);
  }
  /**
   * REVOCATION (card dd0f334b): a profile edit that NARROWS or clears `mailAccess` takes effect on the sessions
   * already pinned under that profile AT ONCE (the loom-mail router re-reads the row on every call), and an edit
   * NEVER widens one — each pinned row becomes pinned ∩ profile, so a folder added to the profile reaches only
   * sessions spawned afterwards (or a human re-pin). Runs inside `updateProfile`, the one write chokepoint every
   * REST/MCP/customization edit goes through, so no caller can forget it. Returns the rows changed.
   *
   * @decision dd0f334b — never replace the intersection with a plain copy of the profile value: that would turn
   * every profile edit into a live widening of an already-granted session.
   */
  narrowSessionMailAccessForProfile(profileId: string): number {
    const profile = this.getProfile(profileId);
    const allowed = new Set((profile?.mailAccess?.folders ?? []).map((f) => `${f.account}\u0000${f.path}`));
    const rows = this.db.prepare(
      "SELECT s.id AS id, s.mail_access AS mail_access FROM sessions s JOIN agents a ON a.id = s.agent_id WHERE a.profile_id = ? AND s.mail_access IS NOT NULL",
    ).all(profileId) as Array<{ id: string; mail_access: string }>;
    let changed = 0;
    for (const r of rows) {
      const pinned = parseMailAccessColumn(r.mail_access);
      const send = narrowSendGrant(pinned?.send, profile?.mailAccess?.send);
      const next = pinned ? { folders: pinned.folders.filter((f) => allowed.has(`${f.account}\u0000${f.path}`)), ...(send ? { send } : {}) } : null;
      const nextSerialized = serializeMailAccess(next);
      if (nextSerialized === r.mail_access) continue;
      this.db.prepare("UPDATE sessions SET mail_access = ? WHERE id = ?").run(nextSerialized, r.id);
      this.notifySessionChanged(r.id);
      changed++;
    }
    return changed;
  }
  // --- Agent mail send ledger (card 20eee6b2) -------------------------------------------------------------------
  /** The profile a session's agent is bound to (null for a dangling/absent binding). */
  getSessionProfileId(sessionId: string): string | null {
    const r = this.db.prepare("SELECT a.profile_id AS pid FROM sessions s JOIN agents a ON a.id = s.agent_id WHERE s.id = ?").get(sessionId) as { pid: string | null } | undefined;
    return r?.pid ?? null;
  }
  /**
   * RESERVE a send: in ONE synchronous transaction on the single DB connection, check the duplicate window and
   * the rolling-hour counts, and insert the `attempting` row. Two concurrent callers therefore can never both
   * pass a cap or both pass the duplicate check, and no mail is submitted unless this returned ok. Drafts are
   * recorded but never counted toward a send cap; they only have the generous ledger-bounding ceiling below.
   */
  reserveMailSend(input: {
    id: string; now: number; sessionId: string; profileId: string | null; connectionId: string; mode: "send" | "draft";
    recipients: string[]; subject: string; dupKey: string;
    limits: { perSession: number; perProfile: number; perConnection: number; windowMs: number; dupWindowMs: number };
  }): { ok: true } | { ok: false; reason: "duplicate"; ageSec: number } | { ok: false; reason: "rate-session" | "rate-profile" | "rate-connection" | "rate-draft" } {
    const counted = COUNTED_SEND_OUTCOMES.map(() => "?").join(",");
    return this.db.transaction(() => {
      if (input.mode === "draft") {
        // A draft never reaches a recipient, so it has no send cap; this generous per-session ceiling only bounds
        // ledger growth and IMAP APPEND traffic from a looping agent.
        const n = (this.db.prepare("SELECT COUNT(*) AS n FROM mail_send_events WHERE mode = 'draft' AND session_id = ? AND ts > ? AND outcome NOT LIKE 'refused-%'")
          .get(input.sessionId, input.now - input.limits.windowMs) as { n: number }).n;
        if (n >= MAIL_DRAFTS_MAX_PER_HOUR) return { ok: false as const, reason: "rate-draft" as const };
      }
      if (input.mode === "send") {
        const dup = this.db.prepare(
          `SELECT ts FROM mail_send_events WHERE mode = 'send' AND session_id = ? AND dup_key = ? AND ts > ? AND outcome IN (${counted}) ORDER BY ts DESC LIMIT 1`,
        ).get(input.sessionId, input.dupKey, input.now - input.limits.dupWindowMs, ...COUNTED_SEND_OUTCOMES) as { ts: number } | undefined;
        if (dup) return { ok: false as const, reason: "duplicate" as const, ageSec: Math.max(0, Math.round((input.now - dup.ts) / 1000)) };
        const since = input.now - input.limits.windowMs;
        const count = (col: string, val: string) => (this.db.prepare(
          `SELECT COUNT(*) AS n FROM mail_send_events WHERE mode = 'send' AND ${col} = ? AND ts > ? AND outcome IN (${counted})`,
        ).get(val, since, ...COUNTED_SEND_OUTCOMES) as { n: number }).n;
        if (count("session_id", input.sessionId) >= input.limits.perSession) return { ok: false as const, reason: "rate-session" as const };
        if (input.profileId && count("profile_id", input.profileId) >= input.limits.perProfile) return { ok: false as const, reason: "rate-profile" as const };
        if (count("connection_id", input.connectionId) >= input.limits.perConnection) return { ok: false as const, reason: "rate-connection" as const };
      }
      this.db.prepare(
        `INSERT INTO mail_send_events (id, ts, session_id, profile_id, connection_id, mode, recipients, subject, dup_key, outcome)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'attempting')`,
      ).run(input.id, input.now, input.sessionId, input.profileId, input.connectionId, input.mode, JSON.stringify(input.recipients), input.subject, input.dupKey);
      return { ok: true as const };
    })();
  }
  /** Record a refusal (never counted, never reserves anything). */
  insertMailSendRefusal(input: { id: string; now: number; sessionId: string; profileId: string | null; connectionId: string; mode: "send" | "draft"; recipients: string[]; subject: string; outcome: string }): void {
    // Bounded: past the per-session hourly ceiling a refusal is still returned to the agent but no longer written.
    const n = (this.db.prepare("SELECT COUNT(*) AS n FROM mail_send_events WHERE session_id = ? AND ts > ? AND outcome LIKE 'refused-%'")
      .get(input.sessionId, input.now - 3_600_000) as { n: number }).n;
    if (n >= MAIL_REFUSALS_LOGGED_MAX_PER_HOUR) {
      // Not silent: ONE marker row per session-hour says that refusals were suppressed from here on.
      const marked = this.db.prepare("SELECT 1 FROM mail_send_events WHERE session_id = ? AND ts > ? AND outcome = 'refused-suppressed' LIMIT 1")
        .get(input.sessionId, input.now - 3_600_000);
      if (!marked) {
        this.db.prepare(
          `INSERT INTO mail_send_events (id, ts, session_id, profile_id, connection_id, mode, recipients, subject, dup_key, outcome, finished_ts)
           VALUES (?, ?, ?, ?, ?, ?, '[]', '', '', 'refused-suppressed', ?)`,
        ).run(input.id, input.now, input.sessionId, input.profileId, input.connectionId, input.mode, input.now);
      }
      return;
    }
    this.db.prepare(
      `INSERT INTO mail_send_events (id, ts, session_id, profile_id, connection_id, mode, recipients, subject, dup_key, outcome, finished_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
    ).run(input.id, input.now, input.sessionId, input.profileId, input.connectionId, input.mode, JSON.stringify(input.recipients), input.subject, input.outcome, input.now);
  }
  /** Resolve a reserved row. A row that is no longer `attempting` is left alone (it was already reconciled). */
  finishMailSend(id: string, r: { now: number; outcome: string; accepted?: number; messageId?: string; copy?: string }): void {
    this.db.prepare(
      "UPDATE mail_send_events SET outcome = ?, accepted = ?, message_id = ?, copy = ?, finished_ts = ? WHERE id = ? AND outcome = 'attempting'",
    ).run(r.outcome, r.accepted ?? null, r.messageId ?? null, r.copy ?? null, r.now, id);
  }
  /** Set the copy outcome on an already-resolved row (the Sent/Drafts APPEND runs after the send outcome is final). */
  setMailSendCopy(id: string, copy: string): void {
    this.db.prepare("UPDATE mail_send_events SET copy = ? WHERE id = ?").run(copy, id);
  }
  /** Boot reconcile: every `attempting` row of a previous process is possibly-sent and is never re-sent. Returns rows changed. */
  reconcileStaleMailSends(now: number): number {
    return this.db.prepare("UPDATE mail_send_events SET outcome = 'delivery-unknown', finished_ts = ? WHERE outcome = 'attempting'").run(now).changes;
  }
  /** Newest first. The body is not stored, so it cannot be listed. */
  listMailSendEvents(opts: { limit?: number; connectionId?: string } = {}): Array<{
    id: string; ts: number; sessionId: string; profileId: string | null; connectionId: string; mode: "send" | "draft"; recipients: string[];
    subject: string; outcome: string; accepted: number | null; messageId: string | null; copy: string | null; finishedTs: number | null;
  }> {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
    const rows = (opts.connectionId
      ? this.db.prepare("SELECT * FROM mail_send_events WHERE connection_id = ? ORDER BY ts DESC, id DESC LIMIT ?").all(opts.connectionId, limit)
      : this.db.prepare("SELECT * FROM mail_send_events ORDER BY ts DESC, id DESC LIMIT ?").all(limit)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string, ts: r.ts as number, sessionId: r.session_id as string, profileId: (r.profile_id as string | null) ?? null,
      connectionId: r.connection_id as string, mode: r.mode as "send" | "draft",
      recipients: (() => { try { const v = JSON.parse(String(r.recipients)); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; } })(),
      subject: r.subject as string, outcome: r.outcome as string, accepted: (r.accepted as number | null) ?? null,
      messageId: (r.message_id as string | null) ?? null, copy: (r.copy as string | null) ?? null, finishedTs: (r.finished_ts as number | null) ?? null,
    }));
  }
  /**
   * Card 7f6c1cbb: demote every stored `operator`-role session row to plain (NULL role). The role was
   * retired and is no longer in `SESSION_ROLES`; the rows are history (the surface is gone), so plain is
   * the only honest value. Returns the number of rows changed. Idempotent.
   */
  retireOperatorSessionRoles(): number {
    return this.db.prepare("UPDATE sessions SET role = NULL WHERE role = 'operator'").run().changes;
  }
  /** Card 7f6c1cbb: ids of every profile still carrying the retired `operator` role (raw column read — the role is no longer a valid `SessionRole`). */
  listProfileIdsWithRetiredOperatorRole(): string[] {
    return (this.db.prepare("SELECT id FROM profiles WHERE role = 'operator'").all() as Row[]).map((r) => r.id as string);
  }
  /**
   * Delete a profile. SAFE for assigned agents: an agent whose profile_id now dangles resolves to the
   * plain backstop via resolveProfile (getProfile → undefined). A bundled profile re-seeds on next
   * boot (seed-if-absent), so deleting one is non-destructive.
   *
   * @decision be447b3f — the dangling backstop itself WIDENS reach (role/restrictedTools); "SAFE" above
   * is non-destructive to the agent row, not trust-neutral. Callers file that via
   * `profiles/grantReach.ts`'s compute/file helpers — this method itself has no widening logic.
   */
  deleteProfile(id: string): void {
    // A deleted profile grants nothing: with the row gone `allowed` is empty, so the narrowing below clears every
    // mail allowlist still pinned under it (agents keep their dangling profile_id, which is the join it uses).
    this.db.prepare("DELETE FROM profiles WHERE id = ?").run(id);
    this.narrowSessionMailAccessForProfile(id);
  }
  /**
   * Read a profile's bundled-customization `base` snapshot (raw JSON text of the shipped def at last
   * sync); null when unset. Kept OFF the Profile shape (toProfile ignores the column) — it's internal
   * customization plumbing, not part of the entity the validator/resolver see.
   */
  getProfileBaseSnapshot(id: string): string | null {
    const r = this.db.prepare("SELECT base_snapshot FROM profiles WHERE id = ?").get(id) as
      | { base_snapshot: string | null }
      | undefined;
    return r ? (r.base_snapshot ?? null) : null;
  }
  /** Advance (or clear, with null) a profile's `base` snapshot — set on adopt/reset and the boot backfill. */
  setProfileBaseSnapshot(id: string, snapshot: string | null): void {
    this.db.prepare("UPDATE profiles SET base_snapshot = ? WHERE id = ?").run(snapshot, id);
  }

  // --- sessions ---
  // The rail/god-eye lists (listSessions/listAllSessions/listWorkers) EXCLUDE archived sessions so
  // archiving clears them from Workspace/Terminals/Mission Control/Orchestration; the Archive tab
  // reads them back via listArchivedSessions. getSession is unfiltered (an archived row is still
  // addressable by id — the transcript route + restore/delete need it).
  listSessions(agentId: string): Session[] {
    return this.db.prepare("SELECT * FROM sessions WHERE agent_id = ? AND archived_at IS NULL ORDER BY last_activity DESC")
      .all(agentId).map(toSession);
  }
  /**
   * LIVE sessions for an agent (archived excluded), preserving listSessions' last_activity-DESC order.
   * This is the canonical "is there a live singleton?" query — every singleton/liveness decision (the
   * Platform Lead's live-precedence guard, the /api/platform/home live-session info) MUST go through a
   * LIVE filter, NOT a plain .find() over listSessions: that list is ordered by last_activity DESC, so a
   * recently-STOPPED row sorts AHEAD of an idle-but-LIVE one and a bare .find() would pick the dead one
   * (this exact recency-over-liveness trap re-introduced the duplicate-live-Lead bug — see 0e40dde).
   * Filtering to processState === "live" FIRST makes liveness win; among multiple live rows (legacy
   * accumulation that shouldn't happen) the most-recently-active still leads.
   */
  liveSessions(agentId: string): Session[] {
    return this.listSessions(agentId).filter((s) => s.processState === "live");
  }
  /**
   * DISTINCT `cwd` of every NON-ARCHIVED, non-`"dead"` session with role `role` in project `projectId`.
   * Card 00a999e8: feeds the LOOM_HOME write-deny's rebound-Platform-home extension — `session.cwd` is
   * pinned at spawn/recycle and NEVER re-derived from the project row on resume (`sessions/service.ts`:
   * a fresh `startPlatformLead` sets `cwd: project.repoPath`, but `recyclePlatformLead` pins `cwd:
   * old.cwd` and a resume reuses `session.cwd` unchanged), so an in-flight Platform Lead lineage can keep
   * reading an OLDER `repoPath` after the project's own `repoPath` is rebound forward. The caller unions
   * this with the project's CURRENT `repoPath` (what a FRESH spawn will use) to get every real root a
   * live-or-still-resumable lineage might read `CLAUDE.md`/`.claude/**` from. `resumability != 'dead'`
   * excludes a session that can never come back to reclaim its old cwd via resume (an exited, proven-dead
   * row); `archived_at IS NULL` excludes one already moved out of the rail — mirrors `listSessions`'
   * own archived filter above. Not scoped to "live only": an exited-but-resumable row's cwd still needs
   * protecting, since resuming it reuses that same cwd rather than re-deriving a fresh one.
   */
  listSessionCwdsForProjectRole(projectId: string, role: string): string[] {
    const rows = this.db.prepare(
      "SELECT DISTINCT cwd FROM sessions WHERE project_id = ? AND role = ? AND archived_at IS NULL AND resumability != 'dead'",
    ).all(projectId, role) as { cwd: string }[];
    return rows.map((r) => r.cwd);
  }
  /**
   * Every NON-ARCHIVED, non-`"dead"` session that pins a `codexProvider` on its OWN row (card 923dfc9d). A
   * resume re-reads that pinned value (never the profile) and `PtyHost` re-checks its connection binding at
   * spawn, so a connection host edit must consider these sessions too, not only the profiles. Mirrors
   * `listSessionCwdsForProjectRole`'s "still resumable" filter; a proven-dead or archived row can never resume.
   */
  listResumableSessionsWithCodexProvider(): Array<{ id: string; codexProvider: CodexProvider }> {
    const rows = this.db.prepare(
      "SELECT id, codex_provider FROM sessions WHERE codex_provider IS NOT NULL AND archived_at IS NULL AND resumability != 'dead'",
    ).all() as Row[];
    const out: Array<{ id: string; codexProvider: CodexProvider }> = [];
    for (const r of rows) {
      const cp = parseCodexProviderColumn(r.codex_provider);
      if (cp) out.push({ id: r.id as string, codexProvider: cp });
    }
    return out;
  }
  getSession(id: string): Session | undefined {
    const r = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Row | undefined;
    return r ? toSession(r) : undefined;
  }
  /**
   * Sessions whose id STARTS WITH `prefix` — across all projects and incl. archived, like getSession
   * (an archived row is still addressable by id-prefix). Powers transcript_read's id-prefix resolution:
   * the caller treats exactly 1 match as a hit and >1 as ambiguous. The PREFIX is caller input, so a literal
   * `%`/`_`/`\` in it is escaped (same scheme as {@link listMetaByPrefix}) — otherwise `%` would match every
   * session; an escaped non-id character simply matches nothing, so callers keep their "not found" shape.
   */
  findSessionsByIdPrefix(prefix: string): Session[] {
    const escaped = prefix.replace(/[\\%_]/g, "\\$&");
    return (this.db.prepare("SELECT * FROM sessions WHERE id LIKE ? ESCAPE '\\' ORDER BY id").all(`${escaped}%`) as Row[]).map(toSession);
  }
  /** All sessions across all projects, enriched with project/agent names (global grid). */
  listAllSessions(): SessionListItem[] {
    const rows = this.db.prepare(
      `SELECT s.*, p.name AS project_name, a.name AS agent_name
       FROM sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id
       WHERE s.archived_at IS NULL
       ORDER BY s.last_activity DESC`,
    ).all() as Row[];
    return rows.map((r) => ({ ...toSession(r), projectName: r.project_name as string, agentName: r.agent_name as string }));
  }
  /**
   * Single-row form of {@link listAllSessions} — the point-read backing FleetHub's coalesced delta (C3 of
   * the WS delta-push umbrella, 1efde4ba). SAME JOIN + enrichment as the list form; null when the row is
   * gone or archived, so a caller resolving a dirty id treats null as "emit session:remove".
   */
  getSessionListItemById(id: string): SessionListItem | null {
    const r = this.db.prepare(
      `SELECT s.*, p.name AS project_name, a.name AS agent_name
       FROM sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id
       WHERE s.id = ? AND s.archived_at IS NULL`,
    ).get(id) as Row | undefined;
    return r ? { ...toSession(r), projectName: r.project_name as string, agentName: r.agent_name as string } : null;
  }
  /**
   * EVERY session including archived, enriched with names — for the boot-time orchestration reconcile
   * ONLY (finish orphaned merges + GC orphaned worktrees). An archived worker whose worktree still
   * lingers must still be reconciled, so this deliberately bypasses the archived_at filter that the
   * rail/god-eye listAllSessions applies. Not a UI feed.
   */
  listAllSessionsIncludingArchived(): SessionListItem[] {
    const rows = this.db.prepare(
      `SELECT s.*, p.name AS project_name, a.name AS agent_name
       FROM sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id
       ORDER BY s.last_activity DESC`,
    ).all() as Row[];
    return rows.map((r) => ({ ...toSession(r), projectName: r.project_name as string, agentName: r.agent_name as string }));
  }
  /** Archived sessions for a project's Archive tab, newest-archived first (enriched with names). */
  listArchivedSessions(projectId: string): SessionListItem[] {
    const rows = this.db.prepare(
      `SELECT s.*, p.name AS project_name, a.name AS agent_name
       FROM sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id
       WHERE s.project_id = ? AND s.archived_at IS NOT NULL
       ORDER BY s.archived_at DESC`,
    ).all(projectId) as Row[];
    return rows.map((r) => ({ ...toSession(r), projectName: r.project_name as string, agentName: r.agent_name as string }));
  }
  /** Archived sessions across ALL projects, newest-archived first (enriched with names) — the
   * cross-project Archive view. Mirrors listArchivedSessions but unscoped (no project filter). */
  listAllArchivedSessions(): SessionListItem[] {
    const rows = this.db.prepare(
      `SELECT s.*, p.name AS project_name, a.name AS agent_name
       FROM sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id
       WHERE s.archived_at IS NOT NULL
       ORDER BY s.archived_at DESC`,
    ).all() as Row[];
    return rows.map((r) => ({ ...toSession(r), projectName: r.project_name as string, agentName: r.agent_name as string }));
  }
  /** BOUNDED page of a project's archived sessions + total; effective (post-clamp) `limit` returned so a
   *  client can detect the server cap. Optional `q` filters server-side, BEFORE limit/offset.
   *  @decision b9161ad2 */
  listArchivedSessionsPage(projectId: string, limit: number, offset = 0, q?: string | null): { rows: SessionListItem[]; total: number; limit: number } {
    const lim = Math.max(1, Math.min(limit, MAX_ARCHIVED_PAGE));
    const search = q?.trim();
    // Only s.id/s.role/s.task_id/s.branch live on `sessions` itself; matching agent name needs the join,
    // so the join is added ONLY on the search path — the no-search COUNT stays the original query.
    const searchClause = search
      ? " AND (s.id LIKE @q ESCAPE '\\' OR a.name LIKE @q ESCAPE '\\' OR s.role LIKE @q ESCAPE '\\' OR s.task_id LIKE @q ESCAPE '\\' OR s.branch LIKE @q ESCAPE '\\')"
      : "";
    const total = search
      ? (this.db.prepare(
          `SELECT COUNT(*) AS c FROM sessions s JOIN agents a ON s.agent_id = a.id
           WHERE s.project_id = @projectId AND s.archived_at IS NOT NULL${searchClause}`,
        ).get({ projectId, q: likeSubstring(search) }) as { c: number }).c
      : (this.db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE project_id = ? AND archived_at IS NOT NULL").get(projectId) as { c: number }).c;
    const rowParams: Record<string, unknown> = { projectId, limit: lim, offset };
    if (search) rowParams.q = likeSubstring(search);
    const rows = this.db.prepare(
      `SELECT s.*, p.name AS project_name, a.name AS agent_name
       FROM sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id
       WHERE s.project_id = @projectId AND s.archived_at IS NOT NULL${searchClause}
       ORDER BY s.archived_at DESC LIMIT @limit OFFSET @offset`,
    ).all(rowParams) as Row[];
    return { total, limit: lim, rows: rows.map((r) => ({ ...toSession(r), projectName: r.project_name as string, agentName: r.agent_name as string })) };
  }
  /** Cross-project mirror of listArchivedSessionsPage. `role` filter applies BEFORE limit/offset
   *  (@decision 9f010283); `q` is the same server-side substring filter, plus project name.
   *  @decision b9161ad2 */
  listAllArchivedSessionsPage(limit: number, offset = 0, role?: SessionRole | null, q?: string | null): { rows: SessionListItem[]; total: number; limit: number } {
    const lim = Math.max(1, Math.min(limit, MAX_ARCHIVED_PAGE));
    const roleClause = role ? " AND s.role = @role" : "";
    const search = q?.trim();
    // s.id/s.role/s.task_id/s.branch live on `sessions` itself; agent/project name need their joins, so
    // the joins are added to the COUNT only on the search path — the no-search COUNT is untouched.
    const searchClause = search
      ? " AND (s.id LIKE @q ESCAPE '\\' OR a.name LIKE @q ESCAPE '\\' OR p.name LIKE @q ESCAPE '\\' OR s.role LIKE @q ESCAPE '\\' OR s.task_id LIKE @q ESCAPE '\\' OR s.branch LIKE @q ESCAPE '\\')"
      : "";
    const countParams: Record<string, unknown> = {};
    if (role) countParams.role = role;
    if (search) countParams.q = likeSubstring(search);
    const total = search
      ? (this.db.prepare(
          `SELECT COUNT(*) AS c FROM sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id
           WHERE s.archived_at IS NOT NULL${roleClause}${searchClause}`,
        ).get(countParams) as { c: number }).c
      : (this.db.prepare(`SELECT COUNT(*) AS c FROM sessions s WHERE s.archived_at IS NOT NULL${roleClause}`).get(countParams) as { c: number }).c;
    const rowParams: Record<string, unknown> = { limit: lim, offset };
    if (role) rowParams.role = role;
    if (search) rowParams.q = likeSubstring(search);
    const rows = this.db.prepare(
      `SELECT s.*, p.name AS project_name, a.name AS agent_name
       FROM sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id
       WHERE s.archived_at IS NOT NULL${roleClause}${searchClause}
       ORDER BY s.archived_at DESC LIMIT @limit OFFSET @offset`,
    ).all(rowParams) as Row[];
    return { total, limit: lim, rows: rows.map((r) => ({ ...toSession(r), projectName: r.project_name as string, agentName: r.agent_name as string })) };
  }
  /**
   * A single archived session BY ID, cross-project (a by-id caller — e.g. a deep-linked SessionView or an
   * attention-queue "Open" — doesn't know which project it belongs to ahead of time), enriched with
   * names; undefined if no such row exists or it isn't archived. Backs `GET /api/archived-sessions/:id`,
   * so a by-id lookup never depends on that session still sitting on the FIRST page of the bounded list
   * routes above (card: paginate the archived-sessions endpoints).
   */
  getArchivedSessionById(id: string): SessionListItem | undefined {
    const r = this.db.prepare(
      `SELECT s.*, p.name AS project_name, a.name AS agent_name
       FROM sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id
       WHERE s.id = ? AND s.archived_at IS NOT NULL`,
    ).get(id) as Row | undefined;
    return r ? { ...toSession(r), projectName: r.project_name as string, agentName: r.agent_name as string } : undefined;
  }
  /** An archived manager's archived workers — for cascade restore/delete (NOT a rail feed). */
  listArchivedWorkers(managerSessionId: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE parent_session_id = ? AND archived_at IS NOT NULL ORDER BY created_at")
      .all(managerSessionId) as Row[]).map(toSession);
  }
  /** The dangling-worker candidate pool ({@link SessionService.getDanglingWorkers}): bounded to the
   *  newest `limit`, accepting a real coverage loss on an older dangling branch.
   *
   *  @decision ba41b402 */
  listArchivedWorkersInProject(projectId: string, limit = 50): Session[] {
    return (this.db.prepare(
      "SELECT * FROM sessions WHERE project_id = ? AND role = 'worker' AND archived_at IS NOT NULL AND branch IS NOT NULL ORDER BY created_at DESC LIMIT ?",
    ).all(projectId, limit) as Row[]).map(toSession);
  }
  /** Soft-archive a session (stamp archived_at) — hidden from the rail/god-eye lists; row retained. */
  archiveSession(id: string, at: string = new Date().toISOString(), opts: { keepBoardRead?: boolean } = {}): void {
    this.db.prepare("UPDATE sessions SET archived_at = ? WHERE id = ?").run(at, id);
    // @decision 53d7f982 — a resumable archive passes keepBoardRead; every other caller still purges.
    if (!opts.keepBoardRead) this.purgeBoardReadSnapshots(id);
    this.notifySessionChanged(id);
  }
  /** Restore an archived session back to the rail (clear archived_at). */
  restoreSession(id: string): void {
    this.db.prepare("UPDATE sessions SET archived_at = NULL WHERE id = ?").run(id);
    this.notifySessionChanged(id);
  }
  /** One-time boot backfill of `archived_at` for legacy pre-auto-archive rows, stamped with each row's
   *  REAL end-time, never `now()`.
   *
   *  @decision b37750a4
   *
   *  One-shot via an app_meta marker. */
  backfillArchivedAtOnce(): number {
    if (this.getMeta(ARCHIVED_AT_BACKFILL_KEY) !== undefined) return 0; // guard: already run (one-shot)
    const affectedIds = (this.db.prepare(
      `SELECT id FROM sessions
        WHERE archived_at IS NULL
          AND process_state = 'exited'
          AND (role IS NULL OR role <> 'run')`,
    ).all() as Row[]).map((r) => r.id as string);
    const res = this.db.prepare(
      `UPDATE sessions
          SET archived_at = COALESCE(last_activity, created_at)
        WHERE archived_at IS NULL
          AND process_state = 'exited'
          AND (role IS NULL OR role <> 'run')`,
    ).run();
    this.setMeta(ARCHIVED_AT_BACKFILL_KEY, new Date().toISOString()); // stamp last — the one-shot guarantee
    for (const id of affectedIds) this.notifySessionChanged(id);
    return res.changes;
  }
  /**
   * One-time backfill of the structured `Task.held` flag from the LEGACY uppercase-HOLD/CONFIRM title
   * heuristic (isOwnerHeldTaskTitle). Before `held` existed, the idle watchdog discounted owner-gated
   * cards by matching their title; that brittle path is now gone, so this seeds the flag on every card
   * that WOULD have been discounted, so intentionally-parked cards keep their discount instead of
   * suddenly nagging. After this runs, `held` is authoritative — the title regex never gates again.
   *
   * Title-only (lane-agnostic) on purpose: that mirrors the OLD discount, which matched the title in
   * EVERY actionable lane. A matched done/blocked card is harmless (held has no effect on a terminal or
   * already-excluded card). One-shot via an app_meta marker (checked FIRST, stamped LAST), idempotent on
   * a second invocation (returns 0). The SQLite regex can't do word boundaries, so we match in JS.
   * Returns the count of rows newly flagged.
   */
  backfillHeldFromTitlesOnce(): number {
    if (this.getMeta(HELD_BACKFILL_KEY) !== undefined) return 0; // guard: already run (one-shot)
    const rows = this.db.prepare("SELECT id, title FROM tasks WHERE held = 0").all() as Row[];
    // held_by='human' (card 9b0373c0): every card this backfill flags was parked via the LEGACY
    // owner-only title convention — provenance for the flag it's newly seeding must read the same as a
    // fresh owner-set hold, not fall back to NULL (which reads as agent-clearable).
    const flag = this.db.prepare("UPDATE tasks SET held = 1, held_by = 'human' WHERE id = ?");
    let changed = 0;
    const run = this.db.transaction((toFlag: string[]) => { for (const id of toFlag) { flag.run(id); changed++; } });
    run(rows.filter((r) => isOwnerHeldTaskTitle(r.title as string)).map((r) => r.id as string));
    this.setMeta(HELD_BACKFILL_KEY, new Date().toISOString()); // stamp last — the one-shot guarantee
    return changed;
  }
  /**
   * Cascade EVERY table with an enforced (or, for companion_capability_grants, application-level) FK to
   * sessions(id) for ONE session id — the single per-session cleanup shared by deleteSession/deleteProject/
   * deleteAgent, so there is one list to keep in sync instead of three copies that silently drift apart
   * (card e152014c: the three used to carry three DIFFERENT partial lists). Caller MUST run this inside a
   * transaction — better-sqlite3 enforces foreign keys by default (verified — a stale claim elsewhere in
   * this file once said otherwise), so any of these rows still pointing at a deleted session throws
   * SQLITE_CONSTRAINT_FOREIGNKEY.
   *
   * Two different shapes, by column semantics — mirrors the reparentWakes/reparentQuestions/
   * reparentEventTriggerTargets/reparentPollJobTargets/reparentWebhookTargets family, which moves these
   * same columns onto a recycle SUCCESSOR instead of clearing them:
   *  - a plain `session_id` column (wakes, companion_reminders, companion_messages,
   *    companion_conversations, questions) means the row is OWNED by that session — cascade-DELETE it.
   *  - a `target_session_id`-shaped column (event_triggers.target_session_id,
   *    webhook_endpoints.target_session_id, and poll_jobs.session_id — which predates the
   *    target_session_id naming convention but functions identically, see reparentPollJobTargets' own
   *    doc) is a standing, human-configured row that merely WAKES this session — NULL the reference so the
   *    trigger/endpoint/poll job survives, inert, rather than silently vanishing a config the human set up.
   *
   * companion_capability_grants.session_id carries NO enforced FK (see its own schema doc) but is
   * cascaded here anyway, for the reason that schema comment names deleteSession explicitly: a recycled
   * session id must never inherit a stale grant.
   *
   * @decision e152014c
   */
  private cascadeSessionForeignKeyChildren(sessionId: string): void {
    this.cancelWakesForSession(sessionId);
    this.db.prepare("DELETE FROM companion_reminders WHERE session_id = ?").run(sessionId);
    this.deleteCompanionCapabilityGrantsForSession(sessionId);
    this.db.prepare("DELETE FROM companion_messages WHERE session_id = ?").run(sessionId);
    this.db.prepare("DELETE FROM companion_conversations WHERE session_id = ?").run(sessionId);
    if (this.db.prepare("DELETE FROM questions WHERE session_id = ?").run(sessionId).changes > 0) this.notifyQuestionsChanged();
    this.db.prepare("UPDATE poll_jobs SET session_id = NULL WHERE session_id = ?").run(sessionId);
    this.db.prepare("UPDATE event_triggers SET target_session_id = NULL WHERE target_session_id = ?").run(sessionId);
    this.db.prepare("UPDATE webhook_endpoints SET target_session_id = NULL WHERE target_session_id = ?").run(sessionId);
    this.purgeBoardReadSnapshots(sessionId); // card 15bdb031
    this.db.prepare("DELETE FROM mcp_call_log WHERE session_id = ?").run(sessionId); // no FK on that table; swept here so a deleted session leaves no call rows
    // Session-keyed companion rows: no FK, but a deleted session's id must never keep a binding / allowed
    // sender / config / voice pref / pairing code (a companion recycle keeps the SAME session id and never
    // reaches deleteSession, so nothing relies on these outliving it).
    for (const t of ["companion_bindings", "companion_allowed_senders", "companion_config", "companion_voice_prefs", "companion_pairing_codes"]) {
      this.db.prepare(`DELETE FROM ${t} WHERE session_id = ?`).run(sessionId);
    }
  }

  /**
   * Batch-insert per-call MCP records (mcp/call-record.ts) in ONE transaction, then trim each touched
   * session to `perSessionCap` newest rows. Identity/shape only — the row has no column that could hold
   * arguments, results or error text.
   */
  insertMcpCalls(rows: ReadonlyArray<{ sessionId: string; router: string; tool: string; startedAt: number; durationMs: number; outcome: string; errClass: string | null; attribution?: string | null; agentId?: string | null; agentType?: string | null }>, perSessionCap: number): void {
    if (rows.length === 0) return;
    const ins = this.db.prepare("INSERT INTO mcp_call_log (session_id, router, tool, started_at, duration_ms, outcome, err_class, attribution, agent_id, agent_type) VALUES (?,?,?,?,?,?,?,?,?,?)");
    const trim = this.db.prepare("DELETE FROM mcp_call_log WHERE session_id = ? AND id <= COALESCE((SELECT id FROM mcp_call_log WHERE session_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?), 0)");
    this.db.transaction(() => {
      const touched = new Set<string>();
      for (const r of rows) {
        ins.run(r.sessionId, r.router, r.tool, Math.trunc(r.startedAt), Math.max(0, Math.round(r.durationMs)), r.outcome, r.errClass, r.attribution ?? null, r.agentId ?? null, r.agentType ?? null);
        touched.add(r.sessionId);
      }
      for (const sid of touched) trim.run(sid, sid, perSessionCap);
    })();
  }
  /** Newest-first page of one session's recorded MCP calls (human REST read only). */
  listMcpCalls(sessionId: string, limit: number): Array<{ id: number; router: string; tool: string; startedAt: number; durationMs: number; outcome: string; errClass: string | null; attribution: string | null; agentId: string | null; agentType: string | null }> {
    return (this.db.prepare("SELECT id, router, tool, started_at, duration_ms, outcome, err_class, attribution, agent_id, agent_type FROM mcp_call_log WHERE session_id = ? ORDER BY id DESC LIMIT ?")
      .all(sessionId, limit) as Row[]).map((r) => ({
        id: r.id as number, router: r.router as string, tool: r.tool as string, startedAt: r.started_at as number,
        durationMs: r.duration_ms as number, outcome: r.outcome as string, errClass: (r.err_class as string | null) ?? null,
        attribution: (r.attribution as string | null) ?? null, agentId: (r.agent_id as string | null) ?? null, agentType: (r.agent_type as string | null) ?? null,
      }));
  }

  /**
   * Card bcef7e48: additive migration — `attribution` / `agent_id` / `agent_type` on `mcp_call_log`. Deliberately
   * ABSENT from the base CREATE TABLE and from any base-SCHEMA index (an index naming a not-yet-added column
   * would throw at `exec(SCHEMA)` on an already-upgraded install); fresh and upgraded DBs converge here. No
   * DEFAULT, so pre-existing rows read NULL = "not tracked".
   */
  private migrateMcpCallLog(): void {
    const have = new Set((this.db.prepare("PRAGMA table_info(mcp_call_log)").all() as { name: string }[]).map((c) => c.name));
    for (const col of ["attribution", "agent_id", "agent_type"]) {
      if (!have.has(col)) this.db.exec(`ALTER TABLE mcp_call_log ADD COLUMN ${col} TEXT`);
    }
  }
  /** Age prune: drop call rows that started before `olderThanMs` (epoch ms). Returns rows removed. */
  pruneMcpCalls(olderThanMs: number): number {
    return this.db.prepare("DELETE FROM mcp_call_log WHERE started_at < ?").run(olderThanMs).changes;
  }
  /**
   * Permanently delete a session row (the Archive tab's Delete), atomically with its full FK-child
   * cascade (see cascadeSessionForeignKeyChildren) — pending wakes, reminders, capability grants,
   * companion chat history (messages + conversations), decision-inbox questions (any state —
   * pending/answered/consumed), and nulling any poll job / event trigger / webhook endpoint that targets
   * it. Wrapped in ONE transaction (card e152014c) so a mid-cascade failure can never half-apply — the
   * session row and every one of its FK children live or die together.
   */
  deleteSession(id: string): void {
    this.db.transaction(() => {
      this.cascadeSessionForeignKeyChildren(id);
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    })();
    this.notifySessionChanged(id);
  }
  insertSession(s: Session): void {
    this.db.prepare(
      `INSERT INTO sessions (
         id,project_id,agent_id,engine_session_id,title,cwd,process_state,resumability,busy,
         created_at,last_activity,last_error,
         role,browser_testing,document_conversion,vault_write,restricted_tools,no_commit,skills,connections,capabilities,harness,codex_provider,mail_access,parent_session_id,task_id,worktree_path,branch,review_base_sha,cut_base_sha,review_of_task_id,repo_key,gen,recycled_from,
         ctx_input_tokens,ctx_turns,ctx_updated_at,model,rate_limited_until,rate_limit_deadline,scheduled_spawn,forced_plain,human_interactive)
       VALUES (
         @id,@projectId,@agentId,@engineSessionId,@title,@cwd,@processState,@resumability,@busy,
         @createdAt,@lastActivity,@lastError,
         @role,@browserTesting,@documentConversion,@vaultWrite,@restrictedTools,@noCommit,@skills,@connections,@capabilities,@harness,@codexProvider,@mailAccess,@parentSessionId,@taskId,@worktreePath,@branch,@reviewBaseSha,@cutBaseSha,@reviewOfTaskId,@repoKey,@gen,@recycledFrom,
         @ctxInputTokens,@ctxTurns,@ctxUpdatedAt,@model,@rateLimitedUntil,@rateLimitDeadline,@scheduledSpawn,@forcedPlain,@humanInteractive)`,
    ).run({
      ...s,
      busy: s.busy ? 1 : 0,
      // Orchestration fields are optional on Session; coerce absent ones (undefined) to NULL/0
      // so plain phase-1 session literals insert unchanged.
      role: s.role ?? null,
      // @decision 963462f5 — genuine TRI-STATE bind: undefined (every pre-existing literal) AND an
      // explicit null both bind as NULL; only a real true/false bind as 1/0.
      forcedPlain: s.forcedPlain == null ? null : (s.forcedPlain ? 1 : 0),
      humanInteractive: s.humanInteractive == null ? null : (s.humanInteractive ? 1 : 0), // @decision 4b43a21c — tri-state
      harness: s.harness ?? null, // NULL = "claude" (absent ⇒ today's only harness) on every plain session literal
      // Card 2ef54430: the pin is written at the ONE insert chokepoint rather than threaded through the ~15
      // session-literal sites. An explicit `s.codexProvider` (a worker recycle carrying its predecessor's pin)
      // wins; otherwise a CODEX row takes its agent's CURRENT profile endpoint, so a fresh spawn, a manager/lead
      // recycle (which re-resolves) and every other start path pin without a per-site edit. A non-codex row
      // NEVER pins one (resolveAgentSpawn files the loud drop for that case). Never throws: any lookup failure
      // pins nothing, and the codex spawn then simply has no custom provider.
      codexProvider: (() => {
        let p = s.codexProvider;
        if (!p && s.harness === "codex") {
          try { p = this.getProfile(this.getAgent(s.agentId)?.profileId ?? "")?.codexProvider ?? undefined; } catch { p = undefined; }
        }
        return p ? JSON.stringify(p) : null;
      })(),
      browserTesting: s.browserTesting ? 1 : 0, // off (0) on every plain session literal
      documentConversion: s.documentConversion ? 1 : 0, // off (0) on every plain session literal
      vaultWrite: s.vaultWrite ? 1 : 0, // off (0) on every plain session literal
      mailAccess: serializeMailAccess(s.mailAccess), // card dd0f334b: NULL = no mail access on every plain session literal
      restrictedTools: s.restrictedTools ? 1 : 0, // off (0) on every plain session literal
      noCommit: s.noCommit ? 1 : 0, // off (0) on every plain session literal
      scheduledSpawn: s.scheduledSpawn ? 1 : 0, // off (0) on every non-scheduler session literal
      // skill subset → JSON text; null/absent ⇒ NULL = deliver all (today's behavior). An empty array is
      // also stored as NULL ("no subset ⇒ all") so the read side never has to special-case [].
      skills: s.skills && s.skills.length ? JSON.stringify(s.skills) : null,
      // connection-id allowlist → JSON text; absent ⇒ '[]' = no access (unlike skills, empty is NEVER "all").
      connections: JSON.stringify(s.connections ?? []),
      // agent-tooling P4: registry-capability grants pinned at spawn → JSON text; absent ⇒ '[]' = none.
      capabilities: JSON.stringify(s.capabilities ?? []),

      parentSessionId: s.parentSessionId ?? null,
      taskId: s.taskId ?? null,
      worktreePath: s.worktreePath ?? null,
      branch: s.branch ?? null,
      reviewBaseSha: s.reviewBaseSha ?? null,
      cutBaseSha: s.cutBaseSha ?? null,
      reviewOfTaskId: s.reviewOfTaskId ?? null,
      repoKey: s.repoKey ?? null,
      gen: s.gen ?? 0,
      recycledFrom: s.recycledFrom ?? null,
      ctxInputTokens: s.ctxInputTokens ?? null,
      ctxTurns: s.ctxTurns ?? null,
      ctxUpdatedAt: s.ctxUpdatedAt ?? null,
      model: s.model ?? null,
      rateLimitedUntil: s.rateLimitedUntil ?? null,
      rateLimitDeadline: s.rateLimitDeadline ?? null,
    });
    if (s.recycledFrom) this.inheritBoardReadSnapshots(s.recycledFrom, s); // @decision 53d7f982
    this.notifySessionChanged(s.id);
  }
  setEngineSessionId(id: string, engineId: string): void {
    const prior = (this.db.prepare("SELECT resumability FROM sessions WHERE id = ?").get(id) as Row | undefined)?.resumability;
    this.db.prepare("UPDATE sessions SET engine_session_id = ?, resumability = 'resumable', last_activity = ? WHERE id = ?")
      .run(engineId, new Date().toISOString(), id);
    if (prior !== "resumable") this.notifyQuestionsIfSessionHasOpen(id); // card 55de3b68: resumability is JOINed into the inbox row
    this.notifySessionChanged(id);
  }
  /**
   * Detach a session row from its engine transcript (companion recycle onto a fresh engine session): NULLs
   * `engine_session_id` so nothing keeps reading the abandoned transcript — notably the context watcher's
   * exhaustion check, which no-ops without an engine id — until the new SessionStart hook persists the fresh
   * one via {@link setEngineSessionId}. Resumability is reset to "unknown" (nothing to resume until then).
   */
  clearEngineSessionId(id: string): void {
    this.db.prepare("UPDATE sessions SET engine_session_id = NULL, resumability = 'unknown', last_activity = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
    this.notifySessionChanged(id);
  }
  /** @decision 08c81809 — durable counterpart to `PtyHost.markReady`'s in-memory latch.
   *
   *  Called from the `onReady` PtyHostEvents hook, the FIRST time (and only the first time — `markReady`
   *  itself is idempotent past its own `live.ready` guard) a session's TUI is considered booted, whether
   *  via a real SessionStart hook or the readiness fallback timer. See `Session.reachedReadyAt`'s own doc. */
  setReachedReady(id: string): void {
    // Code Review round 3 finding 8 (nit): first-only at the SQL level, matching this method's own doc
    // ("the FIRST time") — a session resumed across multiple restarts re-runs markReady/the codex
    // bootReady composite on each Live instance, so without this guard a later resume's ready latch would
    // silently overwrite the ORIGINAL reachedReadyAt timestamp instead of leaving it as the first-ever one.
    this.db.prepare("UPDATE sessions SET reached_ready_at = ? WHERE id = ? AND reached_ready_at IS NULL")
      .run(new Date().toISOString(), id);
    this.notifySessionChanged(id);
  }
  setProcessState(id: string, state: ProcessState): void {
    const prior = (this.db.prepare("SELECT process_state FROM sessions WHERE id = ?").get(id) as Row | undefined)?.process_state;
    this.db.prepare("UPDATE sessions SET process_state = ?, last_activity = ? WHERE id = ?")
      .run(state, new Date().toISOString(), id);
    if (prior !== state) this.notifyQuestionsIfSessionHasOpen(id); // card 55de3b68: the inbox row JOINs session liveness
    this.notifySessionChanged(id);
  }
  /**
   * @decision e07b1b1a — restore a recycle predecessor's row to "live" once `settleRecycleHandoff`
   * (sessions/service.ts) confirms its real pty never actually died (`recyclePlatformLead`'s atomic
   * handoff flips it to "exited" synchronously, before ever touching the real process).
   *
   * A DELIBERATELY separate, purpose-named wrapper over `setProcessState` rather than a bare
   * `setProcessState(id, "live")` call at that call site: this is a state CORRECTION after confirmed
   * liveness, never a flip-before-spawn — `live-flip-reconcile-guard.mjs` polices exactly that OTHER
   * pattern (a literal `setProcessState(id, "live")` in sessions/service.ts must precede a reconciled
   * `pty.spawn`), which does not apply here (no spawn is involved at all).
   */
  restoreLiveAfterConfirmedAlive(id: string): void {
    this.setProcessState(id, "live");
  }
  setResumability(id: string, r: Resumability): void {
    const prior = (this.db.prepare("SELECT resumability FROM sessions WHERE id = ?").get(id) as Row | undefined)?.resumability;
    this.db.prepare("UPDATE sessions SET resumability = ? WHERE id = ?").run(r, id);
    if (prior !== r) this.notifyQuestionsIfSessionHasOpen(id); // card 55de3b68: the inbox row JOINs session resumability
    this.notifySessionChanged(id);
  }
  /**
   * @decision aa82caed — the ONE deliberate exception to harness being WRITE-ONCE-AT-INSERT. Call ONLY
   * from `resumeForcedRoleAsFreshClaude`, ONLY after its `pty.spawn` returns without throwing — calling
   * it earlier, or from any other path, reopens the dead-manager strand this card closed.
   */
  setSessionHarness(id: string, harness: "claude" | "codex" | undefined): void {
    this.db.prepare("UPDATE sessions SET harness = ?, engine_session_id = NULL WHERE id = ?").run(harness ?? null, id);
    this.notifySessionChanged(id);
  }
  /**
   * @decision cc788ae4 — the ONE writer of `cut_base_sha` other than `createWorktree`'s own
   * `cutBaseAdvanced` logic — never add a second write site for this column without also appending a
   * durable audit event, the way this one does.
   *
   * Mirrors {@link repointMainlineWatermark}'s shape (write + durable audit event in one call) rather than
   * `setEngineSessionId`'s bare column update.
   */
  setSessionCutBaseSha(id: string, newSha: string, actorSessionId: string, detail: { taskId: string | null; projectId: string; repoKey: string; branch: string; oldCutBaseSha: string | null; branchExtraCount: number }): void {
    this.db.prepare("UPDATE sessions SET cut_base_sha = ? WHERE id = ?").run(newSha, id);
    this.notifySessionChanged(id);
    this.appendEvent({
      id: randomUUID(), ts: new Date().toISOString(), managerSessionId: actorSessionId, kind: "worker_cut_base_restamped",
      detail: { sessionId: id, newCutBaseSha: newSha, ...detail },
    });
  }
  /** @decision 5a56bb0a — atomic: archiveSession + setResumability("dead") + the retirement marker event,
   *  in ONE transaction, so a hard kill between them can never leave a dead+archived row with no marker
   *  (unrefusable by resume()'s chokepoint, and un-retried — nothing re-derives "dead" for this reason). */
  // markSessionDirty fires mid-transaction (pure in-memory bookkeeping; its own DB read fires ~200ms
  // later, well after commit — safe either way). The alert-webhook listener does NOT: appendEvent now
  // queues its notification and runInTransaction flushes it only once this call's own commit lands.
  // @decision 87b1c8a1
  archiveDeadRecycleSuccessor(id: string, event: OrchestrationEvent): void {
    this.runInTransaction(() => {
      this.archiveSession(id);
      this.setResumability(id, "dead");
      this.appendEvent(event);
    });
  }
  /**
   * Set ONLY the human-readable lastError (without touching the rate-limit park, unlike
   * setRateLimitedUntil). Used by the CrashRecoveryWatcher to stamp a crash-loop give-up so Mission
   * Control surfaces it role-agnostically off the session row (a dead manager has no parent to nudge).
   * Bumps last_activity so the UI reflects the change. Pass null to clear.
   */
  setLastError(id: string, lastError: string | null): void {
    this.db.prepare("UPDATE sessions SET last_error = ?, last_activity = ? WHERE id = ?")
      .run(lastError, new Date().toISOString(), id);
    this.notifySessionChanged(id);
  }
  /** Turn in-flight flag — driven hook-side (UserPromptSubmit rising, Stop/StopFailure falling). */
  setBusy(id: string, busy: boolean): void {
    this.db.prepare("UPDATE sessions SET busy = ?, last_activity = ? WHERE id = ?")
      .run(busy ? 1 : 0, new Date().toISOString(), id);
    this.notifySessionChanged(id);
  }
  /**
   * Resume-half memory-recall dedup gate (card ea648f89, hardened by finding 0e08c0b7) — see the
   * `last_project_memory_digest`/`last_companion_memory_digest` column comments in SCHEMA. Plain reads/
   * writes with NO `notifySessionChanged`/`last_activity` bump: this is internal dedup bookkeeping, not a
   * user-visible session change. `null` ⇒ nothing delivered yet (a missing/deleted session also reads as
   * `null`, which correctly triggers a real inject rather than a false dedup).
   */
  getLastProjectMemoryDigest(id: string): string | null {
    const row = this.db.prepare("SELECT last_project_memory_digest AS d FROM sessions WHERE id = ?").get(id) as { d: string | null } | undefined;
    return row?.d ?? null;
  }
  setLastProjectMemoryDigest(id: string, digest: string | null): void {
    this.db.prepare("UPDATE sessions SET last_project_memory_digest = ? WHERE id = ?").run(digest, id);
  }
  /** Companion-memory sibling of {@link getLastProjectMemoryDigest}/{@link setLastProjectMemoryDigest}. */
  getLastCompanionMemoryDigest(id: string): string | null {
    const row = this.db.prepare("SELECT last_companion_memory_digest AS d FROM sessions WHERE id = ?").get(id) as { d: string | null } | undefined;
    return row?.d ?? null;
  }
  setLastCompanionMemoryDigest(id: string, digest: string | null): void {
    this.db.prepare("UPDATE sessions SET last_companion_memory_digest = ? WHERE id = ?").run(digest, id);
  }
  /**
   * Re-pin the session-row `restrictedTools` flag directly (the human-only Companion Manage toggle) —
   * a DIRECT row write, NOT re-resolved from the Profile (mirrors how the row is the source of truth on
   * every resume/fork/recycle path — see resolveAgentSpawn's comment). restrictedTools is a spawn-time
   * property (the `--disallowedTools` list), so this write alone has NO live effect until the session is
   * next restarted (stop+resume) — the caller (REST route) is responsible for making that plain to the human.
   */
  setRestrictedTools(id: string, restrictedTools: boolean): void {
    this.db.prepare("UPDATE sessions SET restricted_tools = ?, last_activity = ? WHERE id = ?")
      .run(restrictedTools ? 1 : 0, new Date().toISOString(), id);
    this.notifySessionChanged(id);
  }
  /**
   * Re-pin the session-row `companion_lead_mode` flag directly (the human-only REST toggle, `PUT
   * /api/companion/:sessionId/lead-mode`) — a DIRECT row write, mirroring {@link setRestrictedTools}'s
   * shape but NOT its spawn-time posture: `companion_lead_mode` is read LIVE by `resolveCompanionGrant`
   * on every call (like `vaultWrite`), so this write is effective on the companion's very next tool
   * call — no respawn needed.
   */
  setCompanionLeadMode(id: string, enabled: boolean): void {
    this.db.prepare("UPDATE sessions SET companion_lead_mode = ?, last_activity = ? WHERE id = ?")
      .run(enabled ? 1 : 0, new Date().toISOString(), id);
    this.notifySessionChanged(id);
  }
  /** Re-pin the FULL companion capability-shaping surface on the session ROW directly. Most fields need a
   *  respawn to take live effect (caller's job); `connections`/`vaultWrite` are the exception — they're
   *  re-resolved off this row fresh on every request, for a stateless-router reason.
   *
   *  @decision 1a048349 */
  setSessionCapabilitySurface(id: string, patch: {
    browserTesting?: boolean; documentConversion?: boolean;
    capabilities?: CapabilityGrant[]; restrictedTools?: boolean; noCommit?: boolean;
    skills?: string[] | null; connections?: string[]; vaultWrite?: boolean; mailAccess?: MailAccess | null;
  }): void {
    const cols: Record<string, unknown> = {
      browser_testing: patch.browserTesting === undefined ? undefined : patch.browserTesting ? 1 : 0,
      document_conversion: patch.documentConversion === undefined ? undefined : patch.documentConversion ? 1 : 0,
      restricted_tools: patch.restrictedTools === undefined ? undefined : patch.restrictedTools ? 1 : 0,
      no_commit: patch.noCommit === undefined ? undefined : patch.noCommit ? 1 : 0,
      skills: patch.skills === undefined ? undefined : patch.skills === null ? null : JSON.stringify(patch.skills),
      capabilities: patch.capabilities === undefined ? undefined : JSON.stringify(patch.capabilities),
      connections: patch.connections === undefined ? undefined : JSON.stringify(patch.connections),
      vault_write: patch.vaultWrite === undefined ? undefined : patch.vaultWrite ? 1 : 0,
      mail_access: patch.mailAccess === undefined ? undefined : serializeMailAccess(patch.mailAccess),
    };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const set = names.map((c) => `${c} = ?`).join(", ");
    this.db.prepare(`UPDATE sessions SET ${set}, last_activity = ? WHERE id = ?`)
      .run(...names.map((c) => cols[c]), new Date().toISOString(), id);
    this.notifySessionChanged(id);
  }
  /**
   * On daemon boot, no pty from a previous run survives — reconcile any session still
   * marked live/starting to exited (it stays resumable if it captured an engine id).
   * Returns the recovered rows (read BEFORE the flip) so boot can run the crash-path
   * backstop on each — snapshot the transcript + auto-archive — work the missed onExit never did.
   */
  recoverStaleSessions(): Session[] {
    const stale = (this.db.prepare(
      "SELECT * FROM sessions WHERE process_state IN ('live','starting')",
    ).all() as Row[]).map(toSession);
    this.db.prepare(
      "UPDATE sessions SET process_state = 'exited', busy = 0 WHERE process_state IN ('live','starting')",
    ).run();
    for (const s of stale) { this.notifyQuestionsIfSessionHasOpen(s.id); this.notifySessionChanged(s.id); } // live/starting -> exited is a real transition
    return stale;
  }
  /** Sessions that have a captured engine id and aren't already marked dead. */
  listResumeCandidates(): Session[] {
    return (this.db.prepare(
      "SELECT * FROM sessions WHERE engine_session_id IS NOT NULL AND resumability != 'dead'",
    ).all() as Row[]).map(toSession);
  }

  // --- orchestration (phase-2): lineage, context counters, audit trail ---
  /** Set only the provided lineage fields on a session (undefined = leave as-is; null clears). */
  setOrchestration(id: string, patch: {
    role?: SessionRole | null; parentSessionId?: string | null; taskId?: string | null;
    worktreePath?: string | null; branch?: string | null; gen?: number; recycledFrom?: string | null;
  }): void {
    const cols: Record<string, unknown> = {
      role: patch.role, parent_session_id: patch.parentSessionId, task_id: patch.taskId,
      worktree_path: patch.worktreePath, branch: patch.branch, gen: patch.gen,
      recycled_from: patch.recycledFrom,
    };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const set = names.map((c) => `${c} = ?`).join(", ");
    const vals = names.map((c) => cols[c]);
    this.db.prepare(`UPDATE sessions SET ${set} WHERE id = ?`).run(...vals, id);
    this.notifySessionChanged(id);
  }
  /**
   * Update measured context occupancy, bumping ctx_updated_at. Also records the model id read
   * from the same transcript line (COALESCE keeps the prior model when this reading lacks one,
   * so a model-less line never clears it).
   */
  setContextCounters(id: string, c: { ctxInputTokens: number; ctxTurns: number; model?: string | null }): void {
    this.db.prepare("UPDATE sessions SET ctx_input_tokens = ?, ctx_turns = ?, model = COALESCE(?, model), ctx_updated_at = ? WHERE id = ?")
      .run(c.ctxInputTokens, c.ctxTurns, c.model ?? null, new Date().toISOString(), id);
    this.notifySessionChanged(id);
  }
  /**
   * Compare-and-set counterpart of {@link setContextCounters}, for the mid-turn sampler ONLY (the Stop
   * hook keeps calling the unconditional setter above — it is always authoritative). Writes ONLY when the
   * row is STILL busy AND its `ctx_updated_at` is UNCHANGED from `expectedCtxUpdatedAt` — `IS` is SQLite's
   * NULL-safe equality, so a still-unmeasured (`NULL`) expectation compares correctly too. Returns true iff
   * the row was actually written; false means the write was correctly skipped (never an error either way).
   *
   * @decision c5b234aa — never drop the `busy = 1` / `ctx_updated_at IS ?` guard, and never call this
   * (instead of the unconditional setter) from the Stop hook — only the mid-turn sampler may be raced.
   */
  setContextCountersIfUnchanged(
    id: string, c: { ctxInputTokens: number; ctxTurns: number; model?: string | null }, expectedCtxUpdatedAt: string | null,
    nowIso: string = new Date().toISOString(),
  ): boolean {
    const info = this.db.prepare(
      "UPDATE sessions SET ctx_input_tokens = ?, ctx_turns = ?, model = COALESCE(?, model), ctx_updated_at = ? " +
      "WHERE id = ? AND busy = 1 AND ctx_updated_at IS ?",
    ).run(c.ctxInputTokens, c.ctxTurns, c.model ?? null, nowIso, id, expectedCtxUpdatedAt);
    if (info.changes > 0) this.notifySessionChanged(id);
    return info.changes > 0;
  }
  /**
   * Card 343441bd: bump the completed-worker-turn counter — called EXACTLY ONCE per real Stop/StopFailure
   * (see PtyHostEvents.onTurnCompleted). Deliberately its own tiny UPDATE (not folded into
   * setContextCounters, which is conditional on a successful transcript read) so it fires unconditionally
   * for every genuine turn completion, independent of whether context-stats happened to read cleanly.
   */
  incrementTurnSeq(id: string): void {
    this.db.prepare("UPDATE sessions SET turn_seq = turn_seq + 1 WHERE id = ?").run(id);
    this.notifySessionChanged(id);
  }
  /** @decision ae410650 — is the durable park set (past or future)? A row read that throws propagates; an unknown id is not parked. */
  isRateLimitParked(id: string): boolean {
    const r = this.db.prepare("SELECT rate_limited_until AS u FROM sessions WHERE id = ?").get(id) as { u: string | null } | undefined;
    return r?.u != null;
  }
  /**
   * §19c usage-limit park: stamp when the session may resume (null clears the park) and the
   * human-readable lastError. Bumps last_activity so the UI shows parked-not-dead. Persisted, so
   * the resume-at survives a daemon restart (#19c-b re-arms the wake from it).
   */
  setRateLimitedUntil(id: string, until: string | null, lastError: string | null): void {
    this.db.prepare("UPDATE sessions SET rate_limited_until = ?, last_error = ?, last_activity = ? WHERE id = ?")
      .run(until, lastError, new Date().toISOString(), id);
    this.notifySessionChanged(id);
  }
  /**
   * §19c-b: arm the give-up deadline for a recovery episode. An already-set deadline wins over the
   * candidate (the FIRST cap sets it, re-caps preserve it — bounded from the first hit, not reset on every
   * retry) EXCEPT that it is raised to `until + graceMs` (see {@link clampRateLimitDeadline}): the watcher
   * checks the deadline before `until`, so a deadline before the park's own resume-at bails instead of
   * resuming. This is the writer of a NON-NULL deadline for a PARK (both park writers pass the `until` they
   * just stamped); {@link rebaseRateLimitDeadlineOnLateResume} is the only other one, for a late resume.
   * `until` null = no park to protect (no floor). Returns the stored deadline.
   */
  armRateLimitDeadline(id: string, candidate: string, until: string | null, graceMs: number): string | null {
    const row = this.db.prepare("SELECT rate_limit_deadline FROM sessions WHERE id = ?").get(id) as { rate_limit_deadline: string | null } | undefined;
    if (!row) return null;
    const next = clampRateLimitDeadline(row.rate_limit_deadline, candidate, until, graceMs);
    this.db.prepare("UPDATE sessions SET rate_limit_deadline = ? WHERE id = ?").run(next, id);
    this.notifySessionChanged(id);
    return next; // the STORED (clamped) deadline, for the caller's audit event
  }
  /**
   * The SECOND (and only other) writer of a non-null deadline. Called ONLY from RateLimitWatcher's
   * late-resume path: the first post-reset tick arrived after the deadline had already passed, so the
   * resumed turn would be bailed by the recovering branch on the next tick. Gives it a fresh recovery
   * window: stores max(existing, newDeadline) — it can never SHORTEN a deadline. Returns the stored value
   * (null for an unknown id).
   */
  rebaseRateLimitDeadlineOnLateResume(id: string, newDeadline: string): string | null {
    const row = this.db.prepare("SELECT rate_limit_deadline FROM sessions WHERE id = ?").get(id) as { rate_limit_deadline: string | null } | undefined;
    if (!row) return null;
    const existingMs = row.rate_limit_deadline ? new Date(row.rate_limit_deadline).getTime() : NaN;
    const next = Number.isFinite(existingMs) && existingMs > new Date(newDeadline).getTime() ? row.rate_limit_deadline! : newDeadline;
    this.db.prepare("UPDATE sessions SET rate_limit_deadline = ? WHERE id = ?").run(next, id);
    this.notifySessionChanged(id);
    return next;
  }
  /** Clear the episode deadline — on recovery (success) or after bailing. */
  clearRateLimitDeadline(id: string): void {
    this.db.prepare("UPDATE sessions SET rate_limit_deadline = NULL WHERE id = ?").run(id);
    this.notifySessionChanged(id);
  }
  /**
   * Card dfef375f item 3 (the loop breaker) — raw bookkeeping, never projected onto Session (mirrors
   * forcedPlain's own exclusion from agent-facing projections). Read by usage-limit.ts's
   * stepLoopBreaker so it compares against the SAME counters across a daemon restart.
   */
  getRateLimitLoopBreakerState(id: string): { lastCapAt: string | null; recapCount: number; lastResumedAt: string | null } | null {
    const r = this.db.prepare("SELECT rate_limit_loop_last_cap_at, rate_limit_loop_recap_count, rate_limit_loop_last_resumed_at FROM sessions WHERE id = ?")
      .get(id) as { rate_limit_loop_last_cap_at: string | null; rate_limit_loop_recap_count: number; rate_limit_loop_last_resumed_at: string | null } | undefined;
    if (!r) return null;
    return { lastCapAt: r.rate_limit_loop_last_cap_at, recapCount: r.rate_limit_loop_recap_count, lastResumedAt: r.rate_limit_loop_last_resumed_at };
  }
  /** Persist the loop breaker's next state (see {@link getRateLimitLoopBreakerState}). */
  setRateLimitLoopBreakerState(id: string, lastCapAt: string | null, recapCount: number): void {
    this.db.prepare("UPDATE sessions SET rate_limit_loop_last_cap_at = ?, rate_limit_loop_recap_count = ? WHERE id = ?")
      .run(lastCapAt, recapCount, id);
  }
  /** Card dfef375f round 2 item 2: stamp when a session was actually resumed — called by every real
   *  resume call site (RateLimitWatcher.resume(), the two REST clear routes), never by onRateLimited
   *  itself. Deliberately NARROW (touches only this one column): lastCapAt/recapCount are the loop
   *  breaker's own bookkeeping and must not be disturbed by a resume. */
  recordRateLimitResume(id: string, at: string): void {
    this.db.prepare("UPDATE sessions SET rate_limit_loop_last_resumed_at = ? WHERE id = ?").run(at, id);
  }
  /** Reset the loop breaker's counters — called alongside every clearRateLimitDeadline so a NEW episode
   *  never inherits a stale, already-elevated re-cap count from the one that just ended. */
  clearRateLimitLoopBreakerState(id: string): void {
    this.db.prepare("UPDATE sessions SET rate_limit_loop_last_cap_at = NULL, rate_limit_loop_recap_count = 0, rate_limit_loop_last_resumed_at = NULL WHERE id = ?").run(id);
  }
  /**
   * Card dfef375f round 3 item 1 — stamp/clear the durable "bailed, needs a human" marker. Set once by
   * {@link bailRateLimitEpisode} (orchestration/rate-limit-bail.ts); cleared by the two REST clear routes
   * and onExit. Deliberately its own tiny setter (mirrors setRateLimitedUntil's/clearRateLimitDeadline's
   * shape) rather than folded into either of those — a bail clears rate_limited_until/deadline but must
   * NOT clear this; a human clear clears this but leaves nothing else to touch that isn't already cleared
   * by the same call.
   */
  setRateLimitBailedAt(id: string, at: string | null): void {
    this.db.prepare("UPDATE sessions SET rate_limit_bailed_at = ? WHERE id = ?").run(at, id);
    this.notifySessionChanged(id);
  }
  /** Live sessions in an active usage-limit episode (deadline armed) — the resume watcher's work set. */
  listRateLimitEpisodes(): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE rate_limit_deadline IS NOT NULL AND process_state = 'live'")
      .all() as Row[]).map(toSession);
  }
  /**
   * EVERY session currently parked with a rate-limit (rate_limited_until set) OR durably bailed
   * (rate_limit_bailed_at set — card dfef375f round 3 item 1: a bail NULLs rate_limited_until, so without
   * this OR a bailed LIVE session would be silently skipped by the clear-usage-hold CASCADE, the exact
   * blocker this card closes), live or not — the clear-usage-hold CASCADE's work set. (Distinct from
   * listRateLimitEpisodes, which is LIVE + deadline-armed: a session can carry a park with no episode
   * deadline, and a dead row may linger.)
   */
  listRateLimited(): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE rate_limited_until IS NOT NULL OR rate_limit_bailed_at IS NOT NULL")
      .all() as Row[]).map(toSession);
  }
  /**
   * Clear the rate-limit park (rate_limited_until + rate_limit_deadline) WITHOUT touching lastError —
   * the on-EXIT cleanup. An exited/terminal session must never read RATE-LIMITED (its until-timestamp
   * would otherwise linger in the Attention queue until it naturally passes), but its lastError (e.g. a
   * crash-loop banner the attention surface keys off) must survive — so unlike setRateLimitedUntil
   * (which also writes lastError + bumps last_activity), this touches ONLY the two park columns.
   */
  clearRateLimit(id: string): void {
    this.db.prepare("UPDATE sessions SET rate_limited_until = NULL, rate_limit_deadline = NULL WHERE id = ?").run(id);
    this.notifySessionChanged(id);
  }

  /**
   * The fixed, named-prefix portion of every `lastError` this card's own detectors write (both
   * `busy-worker-watcher.ts` and `context-watcher.ts` — the variable `matchedText` tail never changes
   * this prefix). {@link clearContextExhaustedOnResume} below keys on it, round 2 (CR finding).
   */
  static readonly CONTEXT_EXHAUSTED_LAST_ERROR_PREFIX = CONTEXT_EXHAUSTED_LAST_ERROR_PREFIX;

  /**
   * Persist the engine-reported context window. Re-validates (defence in depth: a bogus value is ignored,
   * never written) and writes only on change, so the high-frequency hook path does no redundant UPDATE.
   * Returns true when a row was written.
   */
  setContextWindowTokens(id: string, window: unknown): boolean {
    const w = sanitizeHookContextWindow(window);
    if (w == null) return false;
    const r = this.db.prepare("UPDATE sessions SET ctx_window_tokens = ? WHERE id = ? AND ctx_window_tokens IS NOT ?").run(w, id, w);
    if (r.changes > 0) this.notifySessionChanged(id);
    return r.changes > 0;
  }

  /**
   * Card 66ff7321 — stamp (or clear, passing `exhaustedAt: null`) a session's terminal
   * context-exhaustion mark + human-readable lastError. Mirrors {@link setRateLimitedUntil}'s shape.
   * Bumps last_activity so the UI reflects the change.
   */
  setContextExhausted(id: string, exhaustedAt: string | null, lastError: string | null): void {
    this.db.prepare("UPDATE sessions SET context_exhausted_at = ?, last_error = ?, last_activity = ? WHERE id = ?")
      .run(exhaustedAt, lastError, new Date().toISOString(), id);
    this.notifySessionChanged(id);
  }

  /**
   * Clear a context-exhaustion mark on the turn's rising edge (PtyHost.setBusy, busy going true). A
   * fresh worker_recycle row needs no call here (its `context_exhausted_at` is already NULL by
   * construction — see `worker-recycle-is-always-fresh-never-resume` project memory). GUARDED to rows
   * actually marked, and `last_error` clears only while it still carries this card's own prefix.
   * @decision 66ff7321 — do not clear `last_error` unconditionally on this WHERE guard alone; a later,
   * unrelated write (e.g. a crash-loop banner) must survive once the exhaustion prefix no longer matches.
   */
  clearContextExhaustedOnResume(id: string): void {
    const result = this.db.prepare(
      "UPDATE sessions SET context_exhausted_at = NULL, " +
      "last_error = CASE WHEN last_error LIKE ? THEN NULL ELSE last_error END " +
      "WHERE id = ? AND context_exhausted_at IS NOT NULL",
    ).run(`${Db.CONTEXT_EXHAUSTED_LAST_ERROR_PREFIX}%`, id);
    if (result.changes > 0) this.notifySessionChanged(id);
  }

  // --- Asleep-at-the-Wheel idle watchdog state (FOUNDATION; persisted per-manager, parity with the
  // rate-limit accessors above). Nothing reads/writes these yet — the IdleWatcher ticker and the
  // idle_report tool that drive them are later tasks. Kept as dedicated accessors rather than fields
  // on the shared Session type, so these db-only columns don't spill into the shared shape. ---
  /** Read the per-session idle-watchdog state; undefined when the session row is missing. */
  getIdleNudgeState(id: string): IdleNudgeState | undefined {
    const r = this.db.prepare(
      "SELECT idle_nudge_policy, idle_nudge_snooze_until, last_idle_nudge_at, idle_nudge_unanswered, idle_disposition_at FROM sessions WHERE id = ?",
    ).get(id) as Row | undefined;
    if (!r) return undefined;
    return {
      policy: (r.idle_nudge_policy as IdleNudgePolicy) ?? "watching",
      snoozeUntil: (r.idle_nudge_snooze_until as string) ?? null,
      lastIdleNudgeAt: (r.last_idle_nudge_at as string) ?? null,
      unanswered: (r.idle_nudge_unanswered as number) ?? 0,
      idleDispositionAt: (r.idle_disposition_at as string) ?? null,
    };
  }
  /**
   * Set the nudge policy and (for 'snoozed') its snooze-until. Pass snoozeUntil for 'snoozed' (silent
   * until then); 'watching'/'suppressed' clear it. Mirrors setRateLimitedUntil's two-field shape.
   */
  setIdleNudgePolicy(id: string, policy: IdleNudgePolicy, snoozeUntil: string | null = null): void {
    this.db.prepare("UPDATE sessions SET idle_nudge_policy = ?, idle_nudge_snooze_until = ? WHERE id = ?")
      .run(policy, snoozeUntil, id);
    this.notifySessionChanged(id);
  }
  /** Record that an idle nudge fired: stamp last_idle_nudge_at and increment the unanswered counter. */
  recordIdleNudge(id: string, atIso: string): void {
    this.db.prepare("UPDATE sessions SET last_idle_nudge_at = ?, idle_nudge_unanswered = idle_nudge_unanswered + 1 WHERE id = ?")
      .run(atIso, id);
    this.notifySessionChanged(id);
  }
  /**
   * Stamp idle_disposition_at: the manager's own most recent idle_report('waiting'|'done') call. Never
   * touches last_idle_nudge_at/idle_nudge_unanswered — those pace re-nudge cadence and are read as "a
   * nudge was actually sent" (idle-watcher.ts's idleForMin math), a DIFFERENT fact than "the manager told
   * me its disposition." Kept as its own accessor rather than folded into recordIdleNudge for that reason
   * (card 86c9bdbd).
   */
  stampIdleDispositionAt(id: string, atIso: string): void {
    this.db.prepare("UPDATE sessions SET idle_disposition_at = ? WHERE id = ?").run(atIso, id);
    this.notifySessionChanged(id);
  }
  /**
   * Reset the watchdog when a manager produces genuine new orchestration activity (back at work):
   * policy → 'watching', unanswered → 0, snooze cleared. Mirrors clearRateLimitDeadline's role.
   */
  resetIdleNudgeState(id: string): void {
    this.db.prepare("UPDATE sessions SET idle_nudge_policy = 'watching', idle_nudge_snooze_until = NULL, idle_nudge_unanswered = 0 WHERE id = ?")
      .run(id);
    this.notifySessionChanged(id);
  }

  // --- Card 788ed7f4: "owner message left without a disposition at park" — persisted per-manager, same
  // posture as the idle-watchdog columns above (a manager/platform-only DB-durable episode, carried across
  // a daemon restart for free since it lives on the session row; explicitly REPARENTED across a recycle by
  // the two recycle methods in sessions/service.ts, unlike idle_nudge_policy's own reset-on-recycle default
  // — a park-then-recycle is exactly how an unhandled owner message would otherwise get lost). ---
  /** Read the open pending-owner-message episode for `id`, or null when none is open / the row is missing. */
  getPendingOwnerMessage(id: string): PendingOwnerMessage | null {
    const r = this.db.prepare(
      "SELECT pending_owner_msg_excerpt, pending_owner_msg_at, pending_owner_msg_count FROM sessions WHERE id = ?",
    ).get(id) as Row | undefined;
    if (!r || !r.pending_owner_msg_excerpt) return null;
    return {
      excerpt: r.pending_owner_msg_excerpt as string,
      at: r.pending_owner_msg_at as string,
      count: (r.pending_owner_msg_count as number) ?? 1,
    };
  }
  /**
   * Record a fresh owner-authored composer message. FIRST-message-wins: if an episode is already open
   * (excerpt non-null), the excerpt/at stay pinned to the FIRST unhandled message and only `count` bumps —
   * a later "ok" following a real ask must never silently replace the real ask. Starts a new episode
   * (count 1) when none is open. `excerpt` must already be caller-bounded (idle_report's own warning
   * bounds it further) — this method never itself logs the text anywhere; it only ever reaches this DB
   * row and, later, a tool response — never a console/daemon-log line (the `LOOM_LOG_MESSAGE_CONTENT`
   * posture in CLAUDE.md).
   */
  recordPendingOwnerMessage(id: string, excerpt: string, atIso: string): void {
    this.db.prepare(
      `UPDATE sessions SET
         pending_owner_msg_excerpt = COALESCE(pending_owner_msg_excerpt, ?),
         pending_owner_msg_at = COALESCE(pending_owner_msg_at, ?),
         pending_owner_msg_count = pending_owner_msg_count + 1
       WHERE id = ?`,
    ).run(excerpt, atIso, id);
    this.notifySessionChanged(id);
  }
  /** Close the open episode — either a disposition tool call fired, or idle_report just surfaced it once
   *  (fire-once-then-clear). A no-op (0 rows changed in effect) when nothing was open. */
  clearPendingOwnerMessage(id: string): void {
    this.db.prepare(
      "UPDATE sessions SET pending_owner_msg_excerpt = NULL, pending_owner_msg_at = NULL, pending_owner_msg_count = 0 WHERE id = ?",
    ).run(id);
    this.notifySessionChanged(id);
  }
  /** Carry an open episode across a manager/platform recycle (card 788ed7f4) — this state lives ON the
   *  session row itself (not a separate table keyed by session id), so unlike reparentWakes/
   *  reparentQuestions this is a copy-then-clear from old→new, not an UPDATE...WHERE. A TRUE move (the
   *  source row is cleared too), matching those siblings' semantics — never leaves a stale duplicate on
   *  the retiring `oldSessionId` row that a later reverse-reparent (a failed-recycle recovery path) could
   *  read back as if it were still current. No-op when nothing was open. */
  reparentPendingOwnerMessage(oldSessionId: string, newSessionId: string): void {
    const pending = this.getPendingOwnerMessage(oldSessionId);
    if (!pending) return;
    this.db.prepare(
      "UPDATE sessions SET pending_owner_msg_excerpt = ?, pending_owner_msg_at = ?, pending_owner_msg_count = ? WHERE id = ?",
    ).run(pending.excerpt, pending.at, pending.count, newSessionId);
    this.notifySessionChanged(newSessionId);
    this.clearPendingOwnerMessage(oldSessionId);
  }
  /** Merge-aware twin of `reparentPendingOwnerMessage`, used ONLY by `adoptOrphanedWorkers`: the target is a
   *  LIVE manager that may already hold its own open episode, so a plain overwrite would break first-message-wins
   *  (card 788ed7f4). Keeps the EARLIER `at` (and its excerpt) and sums the counts; the source is cleared. */
  mergePendingOwnerMessage(oldSessionId: string, newSessionId: string): void {
    const pending = this.getPendingOwnerMessage(oldSessionId);
    if (!pending) return;
    const target = this.getPendingOwnerMessage(newSessionId);
    if (!target) { this.reparentPendingOwnerMessage(oldSessionId, newSessionId); return; }
    const keep = Date.parse(pending.at) < Date.parse(target.at) ? pending : target;
    this.db.prepare(
      "UPDATE sessions SET pending_owner_msg_excerpt = ?, pending_owner_msg_at = ?, pending_owner_msg_count = ? WHERE id = ?",
    ).run(keep.excerpt, keep.at, pending.count + target.count, newSessionId);
    this.notifySessionChanged(newSessionId);
    this.clearPendingOwnerMessage(oldSessionId);
  }

  // --- ContextWatcher recycle-nudge state (persisted per-manager, parity with the idle accessors above
  // and the rate-limit accessors). No reset method: a context nudge is answered by RECYCLING (the manager
  // goes not-live and its successor is a fresh row with default state), so there is no in-session re-arm. ---
  /** Read the per-session context-recycle-nudge state; undefined when the session row is missing. */
  getContextNudgeState(id: string): ContextNudgeState | undefined {
    const r = this.db.prepare(
      "SELECT context_nudge_policy, last_context_nudge_at, context_nudge_unanswered FROM sessions WHERE id = ?",
    ).get(id) as Row | undefined;
    if (!r) return undefined;
    return {
      policy: (r.context_nudge_policy as ContextNudgePolicy) ?? "watching",
      lastContextNudgeAt: (r.last_context_nudge_at as string) ?? null,
      unanswered: (r.context_nudge_unanswered as number) ?? 0,
    };
  }
  /** Set the context-nudge policy. 'escalated' is the once-per-session gate that stops further nudges. */
  setContextNudgePolicy(id: string, policy: ContextNudgePolicy): void {
    this.db.prepare("UPDATE sessions SET context_nudge_policy = ? WHERE id = ?").run(policy, id);
    this.notifySessionChanged(id);
  }
  /** Record that a context-recycle nudge fired: stamp last_context_nudge_at + increment the unanswered counter. */
  recordContextNudge(id: string, atIso: string): void {
    this.db.prepare("UPDATE sessions SET last_context_nudge_at = ?, context_nudge_unanswered = context_nudge_unanswered + 1 WHERE id = ?")
      .run(atIso, id);
    this.notifySessionChanged(id);
  }
  /** Register the post-write event listener (the alert-webhook emitter). At most one; replaces any prior. */
  setEventListener(fn: (evt: OrchestrationEvent) => void): void {
    this.eventListener = fn;
  }
  /**
   * Notify the (optional) session-change listener AFTER a sessions-table row write commits — call this
   * at the tail of EVERY sessions mutator (insert/archive/every `UPDATE sessions`). Best-effort, like
   * `appendEvent`'s eventListener dispatch: a listener fault must never break the mutator that triggered it.
   */
  /** Card 91d182c6 — fire the session change-feed for a change that lives OUTSIDE the sessions table (e.g. the
   *  in-memory modal hold projected onto `/api/sessions`). Best-effort, like every other notify. */
  markSessionChanged(id: string): void {
    this.notifySessionChanged(id);
  }
  private notifySessionChanged(id: string): void {
    if (this.sessionChangeListener) {
      try { this.sessionChangeListener(id); } catch { /* listener faults never break a session write */ }
    }
  }
  /**
   * @decision 9f7f2b50 (see DURABLE_AUDIT_EVENT_KINDS) — the session/task lookups this does at write time
   * for a durable-audit kind are best-effort; a lookup miss must fall through to no stamp, never throw,
   * or a bad kickoff would take down every appendEvent call for that kind.
   */
  private deriveProjectIdForDurableEvent(evt: OrchestrationEvent): string | undefined {
    const sid = evt.workerSessionId || evt.managerSessionId;
    if (sid) {
      const row = this.db.prepare("SELECT project_id FROM sessions WHERE id = ?").get(sid) as Row | undefined;
      if (row?.project_id) return row.project_id as string;
    }
    if (evt.taskId) {
      const row = this.db.prepare("SELECT project_id FROM tasks WHERE id = ?").get(evt.taskId) as Row | undefined;
      if (row?.project_id) return row.project_id as string;
    }
    return undefined;
  }
  /** Append an orchestration audit record (detail serialized to JSON). */
  // Card dd494a9b: returns the assigned `seq` (was `void`) so a caller maintaining its own in-memory
  // latest-seq map (e.g. reconcileOrchestrationOnBoot's merge_done map) can update it without a re-read.
  // Every pre-existing caller already ignores the return value, so this is additive.
  appendEvent(evt: OrchestrationEvent): number {
    const seq = this.nextEventSeq();
    let detail = evt.detail;
    if (DURABLE_AUDIT_EVENT_KINDS.has(evt.kind) && (detail == null || !("projectId" in detail))) {
      try {
        const projectId = this.deriveProjectIdForDurableEvent(evt);
        if (projectId) detail = { ...(detail ?? {}), projectId };
      } catch { /* best-effort stamp — never break the audit write itself over a lookup fault */ }
    }
    const detailJson = detail === undefined ? null : JSON.stringify(detail);
    this.db.prepare(
      `INSERT INTO orchestration_events (id,ts,manager_session_id,worker_session_id,task_id,kind,detail_json,seq)
       VALUES (@id,@ts,@managerSessionId,@workerSessionId,@taskId,@kind,@detailJson,@seq)`,
    ).run({
      id: evt.id, ts: evt.ts, managerSessionId: evt.managerSessionId,
      workerSessionId: evt.workerSessionId ?? null, taskId: evt.taskId ?? null,
      kind: evt.kind, detailJson, seq,
    });
    // Card 670b2081 — the wire projection goes through the SAME row→event function the REST routes use
    // (never a hand-built copy), and only when a fleet socket is actually attached.
    let wire: OrchestrationEvent | null = null;
    if (this.eventObserver) {
      try {
        if (this.eventObserver.active()) {
          wire = toOrchestrationEvent({
            id: evt.id, ts: evt.ts, manager_session_id: evt.managerSessionId,
            worker_session_id: evt.workerSessionId ?? null, task_id: evt.taskId ?? null,
            kind: evt.kind, detail_json: detailJson,
          });
        }
      } catch { /* observer faults never break the audit write */ }
    }
    // @decision 87b1c8a1 — inside a transaction this INSERT isn't durable yet (a later statement can
    // still roll it back), so queue the notification; runInTransaction flushes it on a real commit.
    if (this.db.inTransaction) {
      this.pendingEventNotifications.push({ evt, wire });
    } else {
      // @decision 87b1c8a1 — runtime tripwire: the queue must already be empty outside any
      // transaction (the last runInTransaction call either flushed or truncated it); a non-empty queue
      // here is a leaked raw-transaction notification — log loudly, never throw.
      if (this.pendingEventNotifications.length > 0) {
        console.warn(
          `[db] appendEvent: ${this.pendingEventNotifications.length} pending event notification(s) found ` +
          "queued while OUTSIDE any transaction — a prior raw db.transaction(...) call likely bypassed " +
          "runInTransaction's flush/truncate discipline (see docs/decisions/87b1c8a1-defer-pin-events-until-commit.md)",
        );
      }
      this.dispatchEventNotification(evt, wire);
    }
    return seq;
  }
  /** Fire both post-commit sinks, each in its own try/catch so one sink's fault can neither break the
   *  audit write nor starve the other (the alert-webhook slot and the fleet observer are independent). */
  private dispatchEventNotification(evt: OrchestrationEvent, wire: OrchestrationEvent | null): void {
    if (this.eventListener) {
      try { this.eventListener(evt); } catch { /* listener faults never break the audit write */ }
    }
    if (wire && this.eventObserver) {
      try { this.eventObserver.notify(wire); } catch { /* observer faults never break the audit write */ }
    }
  }
  /** Fire every queued listener notification, in order, then clear the queue — called ONLY by
   *  {@link Db.prototype.runInTransaction} after its own real commit. */
  private flushPendingEventNotifications(): void {
    const pending = this.pendingEventNotifications;
    this.pendingEventNotifications = [];
    for (const { evt, wire } of pending) this.dispatchEventNotification(evt, wire);
  }
  /**
   * The next value from the never-reused `orchestration_event_seq` AUTOINCREMENT counter — see the
   * `orchestration_events.seq` doc in SCHEMA for WHY this exists (rowid is unsafe: deletes reuse it).
   * `INSERT ... DEFAULT VALUES` + `lastInsertRowid` is the standard AUTOINCREMENT next-value idiom; the
   * immediate DELETE keeps the counter table itself at ~0-1 rows forever (its sqlite_sequence high-water
   * mark is untouched by deleting FROM the table — that's the whole point of AUTOINCREMENT here).
   */
  private nextEventSeq(): number {
    const seq = Number(this.db.prepare("INSERT INTO orchestration_event_seq DEFAULT VALUES").run().lastInsertRowid);
    this.db.prepare("DELETE FROM orchestration_event_seq WHERE n < ?").run(seq);
    return seq;
  }
  /**
   * Every orchestration event with `seq` STRICTLY GREATER than `afterSeq`, GLOBAL (all sessions/projects)
   * — the attention-push watcher's tail-poll cursor (companion/attention-push.ts). Unlike every other event
   * read above (all scoped to one session/worker), this scans the whole table; `limit` bounds one tick's
   * read so a long-idle watermark can't pull an unbounded backlog into memory in one pass. Ordered by `seq`
   * alone (the never-reused monotonic cursor this method's caller advances its watermark against — NOT the
   * ts+rowid tie-break the per-session reads use). `seq` is a genuine column (not sqlite's reusable rowid —
   * see SCHEMA's doc on `orchestration_events.seq` for why rowid was unsafe here), so it's already present
   * on every `toOrchestrationEvent`-mapped row; this just widens the return type to expose it to the caller
   * so it can advance past exactly what it consumed.
   */
  listEventsSince(afterSeq: number, limit: number): (OrchestrationEvent & { seq: number })[] {
    return (this.db.prepare("SELECT * FROM orchestration_events WHERE seq > ? ORDER BY seq LIMIT ?")
      .all(afterSeq, limit) as Row[]).map((r) => ({ ...toOrchestrationEvent(r), seq: r.seq as number }));
  }
  /** The current maximum `orchestration_events.seq` (0 if the table is empty) — the attention-push
   *  watcher's baseline-seed anchor: a companion session that has never pushed an alert seeds its tail-poll
   *  watermark HERE at start() time, so it never replays pre-existing history as a fresh alert. */
  getMaxEventSeq(): number {
    const r = this.db.prepare("SELECT MAX(seq) AS m FROM orchestration_events").get() as { m: number | null };
    return r.m ?? 0;
  }
  /** The workers a manager spawned (its direct children). Archived workers are excluded (rail feed). */
  listWorkers(managerSessionId: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE parent_session_id = ? AND archived_at IS NULL ORDER BY created_at")
      .all(managerSessionId) as Row[]).map(toSession);
  }
  /** Currently-LIVE manager sessions — the ContextWatcher's work set (recycle-by-context). */
  listLiveManagers(): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE role = 'manager' AND process_state = 'live'")
      .all() as Row[]).map(toSession);
  }
  /**
   * A project's currently-LIVE manager sessions (card 540a3281: notify a live manager when the project's
   * `repos` registry changes). Distinct from {@link listLiveManagers} (daemon-global — ContextWatcher's
   * work set): a `repos` PATCH is scoped to ONE project, so the notification's work set must be too, the
   * same way {@link listLiveWorktreeSessionsInProject} scopes the sibling repoPath-rebind guard. A manager
   * has no worktree, so it never appears in that worktree-scoped query — this is the project-scoped query
   * a manager DOES appear in.
   */
  listLiveManagersInProject(projectId: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE project_id = ? AND role = 'manager' AND process_state = 'live'")
      .all(projectId) as Row[]).map(toSession);
  }
  /**
   * Currently-LIVE platform (Lead) sessions — IdleWatcher's SECOND work set, kept separate from
   * listLiveManagers on purpose: ContextWatcher also reads listLiveManagers (recycle-by-context), and
   * widening THAT method would silently pull Lead sessions into context-recycle nudging too — out of
   * scope for the idle-watchdog coverage this method exists for (card 98b3725c).
   */
  listLivePlatformSessions(): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE role = 'platform' AND process_state = 'live'")
      .all() as Row[]).map(toSession);
  }
  /**
   * Live Companion (assistant-role) sessions. ContextWatcher's exhaustion-only loop reads this; kept apart
   * from listLiveManagers/listLivePlatformSessions on purpose so widening it never pulls a Companion into
   * the manager recycle-nudge logic.
   */
  listLiveAssistants(): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE role = 'assistant' AND process_state = 'live'")
      .all() as Row[]).map(toSession);
  }
  /**
   * The currently-LIVE session for an agent lineage (card f88e91f0) — resolves whoever is orchestrating
   * this agent RIGHT NOW, whether that's a recycle successor (already reparented via reparentQuestions)
   * OR a fresh, non-recycle respawn on the SAME agent (never reparented — a manual stop + fresh spawn is
   * not a recycle). Used to route decision-inbox nudges/reads to the live session instead of a dead
   * predecessor's id. At most one session per agent is normally live; if several somehow are, the most
   * recently created wins. Undefined if the agent has no live session.
   */
  getLiveSessionForAgent(agentId: string): Session | undefined {
    const r = this.db.prepare(
      "SELECT * FROM sessions WHERE agent_id = ? AND process_state = 'live' ORDER BY created_at DESC LIMIT 1",
    ).get(agentId) as Row | undefined;
    return r ? toSession(r) : undefined;
  }
  /**
   * Manager sessions of one agent that are NOT live, most recently created first, excluding `excludeId`
   * (the fresh spawn itself). Read by the spawn-time carry of a stopped manager's undelivered inbound
   * queue; archived rows are deliberately included (an exit with no live workers is auto-archived, yet its
   * durable queue may still be unresolved). Bounded — only the most recent few can matter.
   */
  listNonLiveManagersForAgent(agentId: string, excludeId: string, limit = 10): Session[] {
    return (this.db.prepare(
      "SELECT * FROM sessions WHERE agent_id = ? AND role = 'manager' AND process_state != 'live' AND id != ? ORDER BY created_at DESC LIMIT ?",
    ).all(agentId, excludeId, limit) as Row[]).map(toSession);
  }
  /**
   * Currently-LIVE worker sessions across all projects — the BusyWorkerWatcher's and IdleWatcher's work
   * set (stuck-busy / idle-unreported). Includes ROLE-LESS children too (`role IS NULL`, e.g. a
   * role-less consultation worker spawned under a manager) — a manager-parented, role-less session is
   * exactly as "worker-like" as a role='worker' one for these two watchdogs, and excluding it left it
   * with NO periodic busy/idle coverage at all (card df48366b). `parent_session_id IS NOT NULL` keeps a
   * PARENTLESS role-less session (a standalone `plain` platform spawn) out of this set — both watchers'
   * own downstream guards already skip a parentless row, but scoping it here matches the doc's contract.
   */
  listLiveWorkers(): Session[] {
    return (this.db.prepare(
      "SELECT * FROM sessions WHERE process_state = 'live' AND parent_session_id IS NOT NULL AND (role = 'worker' OR role IS NULL)",
    ).all() as Row[]).map(toSession);
  }
  /** ALL currently-LIVE sessions across every role/project — the usage sampler's per-tick work set
   *  (epic c9924bcd, card B). The sampler skips run sessions itself (accounted via aggregateRunUsage). */
  listLiveSessions(): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE process_state = 'live'")
      .all() as Row[]).map(toSession);
  }
  /** @decision 081a51d2 — whether any session row other than `excludeSessionId` (ANY state, archived
   *  included) holds `engineId`. The refusal predicate for `PtyHost.commitEngineSessionId`. */
  isEngineSessionIdHeldByOther(engineId: string, excludeSessionId: string): boolean {
    // CASE-INSENSITIVE (lower() both sides): NTFS resolves an upper-cased id to the victim's lowercase file.
    return this.db.prepare("SELECT 1 FROM sessions WHERE lower(engine_session_id) = lower(?) AND id != ? LIMIT 1").get(engineId, excludeSessionId) !== undefined;
  }
  /** Every session (live, exited, OR archived) that ever captured an engine transcript — the usage
   *  sampler's one-time boot-backfill scan set (epic c9924bcd, card B). A session whose transcript is
   *  already pruned from disk is skipped by the sampler (readRunUsage → null). */
  listSessionsWithEngineId(): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE engine_session_id IS NOT NULL")
      .all() as Row[]).map(toSession);
  }
  /**
   * Card af87a9ff: batch-resolve the TRUE spawn-time dispatcher for a set of worker session ids, from
   * the immutable `spawn_worker` orchestration_event — never `sessions.parent_session_id`, which
   * `reparentLiveWorkers`/`relinkWorkerToManager` below REPARENT onto a recycle successor (see
   * `Session.parentSessionId`'s own doc comment). Powers the Archive view's historical "who spawned
   * this" nesting. Set-based (one query for the whole page), not per-row — the archive list is
   * paginated/infinite-scroll, so an N+1 here would fire once per row per page. A worker id with no
   * `spawn_worker` event (predates that event kind, or a non-worker/role-less row) is simply absent
   * from the returned map; the caller falls back to `parentSessionId` for those.
   */
  resolveDispatcherSessionIds(workerSessionIds: string[]): Map<string, string> {
    const map = new Map<string, string>();
    if (workerSessionIds.length === 0) return map;
    const placeholders = workerSessionIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT worker_session_id, manager_session_id FROM orchestration_events
       WHERE kind = 'spawn_worker' AND worker_session_id IN (${placeholders})`,
    ).all(...workerSessionIds) as Row[];
    for (const r of rows) map.set(r.worker_session_id as string, r.manager_session_id as string);
    return map;
  }
  /** Re-parent a recycled manager's LIVE workers onto its successor so the fleet survives the handoff.
   *  Card af87a9ff: this is WHY `parent_session_id` is a routing target, not provenance, for a worker
   *  that was live across the recycle — see `resolveDispatcherSessionIds` above for the historical read
   *  that resolves the true original dispatcher instead. */
  reparentLiveWorkers(oldManagerId: string, newManagerId: string): number {
    // @decision e6277d9c — a PARKED worker (exited by design, still the manager's) rides the recycle too.
    const rows = this.db.prepare(
      "SELECT id, process_state FROM sessions WHERE parent_session_id = ? AND (process_state = 'live' OR (role = 'worker' AND archived_at IS NULL))",
    ).all(oldManagerId) as Row[];
    const ids = rows.filter((r) => r.process_state === "live" || this.isWorkerParked(r.id as string)).map((r) => r.id as string);
    const upd = this.db.prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?");
    let changes = 0;
    for (const id of ids) changes += upd.run(newManagerId, id).changes;
    for (const id of ids) this.notifySessionChanged(id);
    return changes;
  }
  /**
   * @decision 08c81809 — the boot-reconcile counterpart to `reparentLiveWorkers`, deliberately NOT
   * gated on `process_state = 'live'`.
   *
   * `reparentLiveWorkers` is correct for the LIVE in-memory settle loop, where 'live' genuinely reflects
   * the real process. At BOOT, nothing is live yet — a worker captured into a restart-intent/crash-recovery
   * candidate set is identified by its PRE-restart row state, not by a 'live' flag that (if this runs after
   * `recoverStaleSessions()`) has already been unconditionally flipped to 'exited' for every session in the
   * fleet, live worker included — using the live-gated method there would silently reparent ZERO rows. Used
   * ONLY by the recycle-settle boot reconcile (both its early, pre-`recoverStaleSessions()` pass and its
   * late fallback) — never by the live settle loop, which keeps using `reparentLiveWorkers` unchanged.
   */
  reparentAllChildren(oldManagerId: string, newManagerId: string): number {
    const ids = (this.db.prepare(
      "SELECT id FROM sessions WHERE parent_session_id = ?",
    ).all(oldManagerId) as Row[]).map((r) => r.id as string);
    const changes = this.db.prepare("UPDATE sessions SET parent_session_id = ? WHERE parent_session_id = ?")
      .run(newManagerId, oldManagerId).changes;
    for (const id of ids) this.notifySessionChanged(id);
    return changes;
  }
  /**
   * Fleet-lockout self-heal (P1): repair EXACTLY ONE worker row's stale `parent_session_id`, on demand,
   * regardless of process_state. Unlike `reparentLiveWorkers` (bulk, `process_state='live'`-gated, called
   * only from recycleManager/boot-reconcile), this is called from the per-op guard path in
   * mcp/orchestration.ts (`selfHealWorkerLink`) the instant a manager/worker parent desync is caught —
   * so recovery no longer needs a daemon restart. The caller is responsible for verifying ownership
   * (lineage) BEFORE calling this — this method performs no ownership check of its own.
   *
   * Card af87a9ff: like `reparentLiveWorkers`, this REPARENTS `parent_session_id` — it is not, and must
   * never be read as, spawn-time provenance. See `resolveDispatcherSessionIds` for the historical read.
   */
  relinkWorkerToManager(workerId: string, newManagerId: string): void {
    this.db.prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?").run(newManagerId, workerId);
    this.notifySessionChanged(workerId);
  }
  /** Move a session's pending wakes to a successor on recycle: the successor inherits the scheduled
   *  nudges, and the retired session is left with nothing to fire (so a due wake can't zombie it). */
  reparentWakes(oldSessionId: string, newSessionId: string): number {
    return this.db.prepare("UPDATE wakes SET session_id = ? WHERE session_id = ?")
      .run(newSessionId, oldSessionId).changes;
  }
  /** Move a manager's decision-inbox questions to its recycle successor, every state, unconditionally.
   *
   *  @decision 8701bdbb
   *
   *  ⛔ Touches ONLY `session_id` — NEVER write `filed_by_session_id` here; that
   *  immutability is the entire fix (card cb7d6998). Do not add a second column without re-reading it first. */
  reparentQuestions(oldSessionId: string, newSessionId: string): number {
    const changes = this.db.prepare("UPDATE questions SET session_id = ? WHERE session_id = ?")
      .run(newSessionId, oldSessionId).changes;
    if (changes > 0) this.notifyQuestionsChanged();
    return changes;
  }
  /** Move a wake-mode event trigger's fixed `target_session_id` onto a recycle successor — mirrors
   *  reparentWakes/reparentQuestions exactly (an unconditional row move at recycle time, not a
   *  lineage-walk at fire time). Without this, `EventTriggerService.fire` calls `resume(predecessor)`
   *  forever once a successor exists; `resume()` refuses that (`hasSuccessor`), so the trigger reads
   *  enabled but is dead for good. Card df9d1c71. */
  reparentEventTriggerTargets(oldSessionId: string, newSessionId: string): number {
    return this.db.prepare("UPDATE event_triggers SET target_session_id = ? WHERE target_session_id = ?")
      .run(newSessionId, oldSessionId).changes;
  }
  /** Same as `reparentEventTriggerTargets`, for local poll-job wake targets. NOTE the column is
   *  `session_id` here (like `wakes`/`questions`), NOT `target_session_id` — `poll_jobs` predates
   *  event_triggers/webhook_endpoints and never adopted their column name. Card df9d1c71. */
  reparentPollJobTargets(oldSessionId: string, newSessionId: string): number {
    return this.db.prepare("UPDATE poll_jobs SET session_id = ? WHERE session_id = ?")
      .run(newSessionId, oldSessionId).changes;
  }
  /** Same as `reparentEventTriggerTargets`, for inbound webhook wake targets
   *  (`webhook_endpoints.target_session_id`). Card df9d1c71. */
  reparentWebhookTargets(oldSessionId: string, newSessionId: string): number {
    return this.db.prepare("UPDATE webhook_endpoints SET target_session_id = ? WHERE target_session_id = ?")
      .run(newSessionId, oldSessionId).changes;
  }
  /** True once a session has been recycled — a successor row points back at it via recycled_from.
   *  resume() uses this to refuse resurrecting a superseded session from ANY path (wake/rate-limit/boot). */
  hasSuccessor(sessionId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM sessions WHERE recycled_from = ? LIMIT 1").get(sessionId);
  }
  /** @decision 683d7f60 — true when `managerId` still parents a LIVE worker or a PARKED one (exited by design). Two indexed
   *  sessions lookups (the park check joins the kind-filtered worker_parked marker), never an event-list parse; may over-include
   *  an already-unparked worker, which only costs the caller one extra halt check. */
  holdsWorkerLoad(managerId: string): boolean {
    if (this.db.prepare("SELECT 1 FROM sessions WHERE parent_session_id = ? AND role = 'worker' AND process_state = 'live' LIMIT 1").get(managerId)) return true;
    return !!this.db.prepare(
      "SELECT 1 FROM sessions s WHERE s.parent_session_id = ? AND s.role = 'worker' AND s.archived_at IS NULL AND s.process_state != 'live' "
      + "AND EXISTS (SELECT 1 FROM orchestration_events e WHERE e.worker_session_id = s.id AND e.kind = 'worker_parked') LIMIT 1",
    ).get(managerId);
  }
  /** The session (if any) whose `recycled_from` points at `sessionId` — the FORWARD counterpart to
   *  `hasSuccessor`'s boolean check, returning the actual successor row so a caller can walk the chain.
   *  At most one row should ever share a `recycled_from` (the recycleWorker/recycleManager/
   *  recyclePlatformLead `hasSuccessor` guards, card 386178a8, exist to keep that true) — but this ORDER
   *  BY makes the pick deterministic ("newest wins") as defense-in-depth for any lineage that forked
   *  before those guards existed, or any path that bypasses them. `created_at` (ISO-8601, sorts
   *  lexicographically = chronologically) is the primary key; `rowid DESC` is a TOTAL-order tiebreak for
   *  two successors minted in the same millisecond, where `created_at` alone would tie and leave the pick
   *  nondeterministic again. */
  getSuccessor(sessionId: string): Session | undefined {
    const r = this.db.prepare(
      "SELECT * FROM sessions WHERE recycled_from = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(sessionId) as Row | undefined;
    return r ? toSession(r) : undefined;
  }
  /** @decision 08c81809 — atomically inserts a recycle successor row AND stamps the durable
   *  settle-in-flight marker on the PREDECESSOR, in the SAME transaction as the `recycled_from` lineage
   *  link `fresh` itself carries.
   *
   *  Card 08c81809: `settleRecycleHandoff`'s poll loop is purely in-memory and lost on a daemon restart —
   *  this marker is what lets a boot-time reconcile (`reconcileStrandedRecycleSettles`) re-derive the
   *  right outcome instead of leaving the lineage permanently stranded (nothing else ever revisits it —
   *  see that method's own doc). Setting the marker any later than THIS insert (e.g. at the top of the
   *  async settle loop, after several reparenting steps) would leave a real gap: a restart between this
   *  insert and the settle loop actually starting would see `recycled_from` linked with no marker at all
   *  — indistinguishable from a lineage that was never mid-settle. */
  insertRecycleSuccessor(fresh: Session, predecessorId: string): void {
    this.db.transaction(() => {
      this.insertSession(fresh);
      this.db.prepare("UPDATE sessions SET recycle_settle_pending_for = ? WHERE id = ?").run(fresh.id, predecessorId);
    })();
    this.notifySessionChanged(predecessorId);
  }
  /**
   * @decision 198fcd14 — copies the predecessor's active usage-limit park (resume-at, give-up deadline, banner) onto its recycle successor,
   * so the successor starts held (`isRateLimitParkedAtStart`) and the watcher/clear routes lift it. No-op when the predecessor has no park.
   */
  inheritRateLimitPark(predecessorId: string, successorId: string): boolean {
    const snap = this.getRateLimitParkSnapshot(predecessorId); // @decision be7cda6f — one column set: snapshot then apply
    return snap ? this.applyRateLimitParkSnapshot(successorId, snap) : false;
  }
  /**
   * @decision be7cda6f — read a dying predecessor's park BEFORE its stop (the exit handler clears it); never carry recapCount, lastResumedAt or the bailed marker.
   * Reads resume-at, deadline, banner and the cap instant the watcher compares the usage latch against. Null when no park.
   */
  getRateLimitParkSnapshot(id: string): { until: string; deadline: string | null; lastError: string | null; capAt: string | null } | null {
    const r = this.db.prepare(
      "SELECT rate_limited_until AS u, rate_limit_deadline AS d, last_error AS e, rate_limit_loop_last_cap_at AS c FROM sessions WHERE id = ?",
    ).get(id) as { u: string | null; d: string | null; e: string | null; c: string | null } | undefined;
    return r?.u != null ? { until: r.u, deadline: r.d, lastError: r.e, capAt: r.c } : null;
  }
  /** @decision be7cda6f — stamps a {@link getRateLimitParkSnapshot} onto a recycle successor (explicit values: the predecessor row may be cleared already). */
  applyRateLimitParkSnapshot(successorId: string, park: { until: string; deadline: string | null; lastError: string | null; capAt: string | null }): boolean {
    const r = this.db.prepare(
      "UPDATE sessions SET rate_limited_until = ?, rate_limit_deadline = ?, last_error = ?, rate_limit_loop_last_cap_at = ? WHERE id = ?",
    ).run(park.until, park.deadline, park.lastError, park.capAt, successorId);
    if (r.changes > 0) this.notifySessionChanged(successorId);
    return r.changes > 0;
  }
  /** @decision 08c81809 — clears the durable settle-in-flight marker (see `insertRecycleSuccessor`).
   *
   *  Called on every terminal outcome of `settleRecycleHandoff` (stopped-M1, recovered-fleet, or an
   *  unexpected throw — via its own `finally`), by the pre-spawn-failure catches in
   *  `recycleManager`/`recyclePlatformLead` (the settle loop is never reached in that case), and by
   *  `reconcileStrandedRecycleSettles` once it has resolved the lineage at boot. A no-op if already clear. */
  clearRecycleSettlePending(predecessorId: string): void {
    this.db.prepare("UPDATE sessions SET recycle_settle_pending_for = NULL WHERE id = ?").run(predecessorId);
    this.notifySessionChanged(predecessorId);
  }
  /** @decision 08c81809 — every predecessor row still carrying a settle-in-flight marker, read ONCE at
   *  boot by `reconcileStrandedRecycleSettles`, BEFORE either mutually-exclusive boot-resume path
   *  computes its own resume set.
   *
   *  Rare in practice (0 or 1 rows): a marker set by `insertRecycleSuccessor` and never cleared
   *  because the daemon restarted before `settleRecycleHandoff`'s in-memory loop resolved. */
  listRecycleSettlePending(): { predecessorId: string; freshId: string }[] {
    return this.db.prepare(
      "SELECT id AS predecessorId, recycle_settle_pending_for AS freshId FROM sessions WHERE recycle_settle_pending_for IS NOT NULL",
    ).all() as { predecessorId: string; freshId: string }[];
  }
  /** @decision 54434e27 — atomically nulls the successor's `recycled_from` link (if still linked),
   *  reparents every category onto the predecessor, AND stamps the durable
   *  `halted_recycle_pending_for` marker on the predecessor — all in ONE transaction. Mirrors
   *  `insertRecycleSuccessor`'s own reasoning (08c81809): setting the marker any later than this would
   *  leave a crash-sized gap where the reparent already happened but nothing durable records that
   *  `SessionService.finishReconcilingHaltedRecycleSuccessors` still owes this lineage its completion
   *  (archive the dead successor, banner/restore the predecessor, file the event). Every step called
   *  here is a plain prepared statement (never its own nested `this.db.transaction()`), so nesting them
   *  under this outer transaction is safe. Idempotent: safe to call again on an already-reparented
   *  lineage (a boot-reconcile continuation, after a crash between this call and the later phase) —
   *  every step moves zero rows the second time. See `reconcileHaltedRecycleSuccessorsEarly`'s own
   *  marker-driven loop, which relies on exactly this idempotency. */
  reparentHaltedRecycleLineage(freshId: string, predecessorId: string): number {
    return this.db.transaction(() => {
      const fresh = this.getSession(freshId);
      if (fresh && fresh.recycledFrom === predecessorId) this.setOrchestration(freshId, { recycledFrom: null });
      const reparentedWorkers = this.reparentAllChildren(freshId, predecessorId);
      this.reparentWakes(freshId, predecessorId);
      this.reparentQuestions(freshId, predecessorId);
      this.reparentEventTriggerTargets(freshId, predecessorId);
      this.reparentPollJobTargets(freshId, predecessorId);
      this.reparentWebhookTargets(freshId, predecessorId);
      this.reparentPendingOwnerMessage(freshId, predecessorId);
      this.db.prepare("UPDATE sessions SET halted_recycle_pending_for = ? WHERE id = ?").run(freshId, predecessorId);
      return reparentedWorkers;
    })();
  }
  /** @decision 54434e27 — clears the durable halted-recycle reparent-pending marker (see
   *  `reparentHaltedRecycleLineage`). Called on every terminal (success) outcome of
   *  `finishReconcilingHaltedRecycleSuccessors`'s `recovered`/`consolidated` branches, as the LAST
   *  statement in each — never cleared on a throw, mirroring `clearRecycleSettlePending`'s own
   *  last-not-first placement (08c81809 round 4). A no-op if already clear. */
  clearHaltedRecyclePending(predecessorId: string): void {
    this.clearHaltedRecyclePendingStatement(predecessorId);
    this.notifySessionChanged(predecessorId);
  }
  /** @decision 54434e27 — the raw UPDATE, split out so `finishHaltedRecyclePending` can share it inside
   *  its own transaction (and so a test can stub JUST this statement to prove the transaction rolls back
   *  the paired `appendEvent` too — see `recycle-manager-halted-successor-dies.mjs` (F5)). */
  private clearHaltedRecyclePendingStatement(predecessorId: string): void {
    this.db.prepare("UPDATE sessions SET halted_recycle_pending_for = NULL WHERE id = ?").run(predecessorId);
  }
  /** @decision 54434e27 — every predecessor row still carrying a halted-recycle reparent-pending marker,
   *  read ONCE at boot by `reconcileHaltedRecycleSuccessorsEarly`, BEFORE its own ordinary
   *  event-kind-driven discovery loop (which can no longer find this lineage once the reparent has
   *  already nulled `recycled_from` — `hasSuccessor` reads false from that point on).
   *
   *  Rare in practice (0 or 1 rows): a marker set by `reparentHaltedRecycleLineage` and never cleared
   *  because the daemon restarted before `finishReconcilingHaltedRecycleSuccessors` resolved it. */
  listHaltedRecyclePending(): { predecessorId: string; freshId: string }[] {
    return this.db.prepare(
      "SELECT id AS predecessorId, halted_recycle_pending_for AS freshId FROM sessions WHERE halted_recycle_pending_for IS NOT NULL",
    ).all() as { predecessorId: string; freshId: string }[];
  }
  /** @decision 54434e27 — appends the halted-recycle completion event AND clears the marker in ONE
   *  transaction — a crash between two separate statements used to leave a committed event with the
   *  marker still set, duplicating it on retry. Caller skips this (clears the marker alone instead) when
   *  a completion event for this (predecessorId, freshId) pair already exists. */
  finishHaltedRecyclePending(predecessorId: string, event: OrchestrationEvent): void {
    this.runInTransaction(() => {
      this.appendEvent(event);
      this.clearHaltedRecyclePendingStatement(predecessorId);
    });
    this.notifySessionChanged(predecessorId);
  }
  /**
   * Count of currently-LIVE SCHEDULER-SPAWNED manager sessions — the Scheduler's OWN manager-cap gate
   * (§19a hardening; narrowed to scheduler-only spawns by card 53edd8d5). Deliberately excludes standing
   * human/Lead-spawned managers (`scheduled_spawn = 0`) — those share `role='manager'` but were never
   * booted by `Scheduler.tick()`, so counting them here would let a standing fleet permanently starve
   * every cadence (the bug this narrowing fixes). Mirrors `countLiveAuditors`'s own budget split, one
   * level down: auditors split by ROLE; managers split by this spawn-origin flag, since role alone can't
   * tell a Lead-spawned manager apart from a scheduler-spawned one.
   */
  countLiveScheduledManagers(): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE role = 'manager' AND scheduled_spawn = 1 AND process_state = 'live'")
      .get() as { c: number }).c;
  }
  /**
   * Count of currently-LIVE auditor sessions — BOTH the dev Platform Auditor ('auditor') and the end-user
   * Workspace Auditor ('workspace-auditor'). The Scheduler counts these against their OWN small budget,
   * SEPARATE from the manager cap, so a read-mostly scheduled auditor neither consumes a manager slot nor
   * is blocked when the manager cap is full (and vice versa).
   */
  countLiveAuditors(): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE role IN ('auditor', 'workspace-auditor') AND process_state = 'live'")
      .get() as { c: number }).c;
  }
  /**
   * A BOUNDED, newest-first page of schedule-fire history plus the TOTAL count for the current filter —
   * backing the Schedules page's lazy run-history section. Enrichment is a SINGLE query with LEFT JOINs,
   * never a per-row lookup — this DB is synchronous, so a 100-row page resolved one-query-per-row would be
   * 100 blocking round-trips stalling every other concurrent handler (the N+1 trap).
   *
   * @decision sha:63d6f613
   */
  listScheduleHistory(opts: { scheduleId?: string; kind?: ScheduleHistoryEntry["kind"]; limit: number; offset?: number }): ScheduleHistoryPage {
    const lim = Math.max(1, Math.min(opts.limit, MAX_SCHEDULE_HISTORY_PAGE));
    const offset = opts.offset ?? 0;
    // The kind set: all three by default, or exactly one when an outcome filter is applied. Filtering by
    // kind SERVER-SIDE (not client-side over already-loaded pages) is what keeps "Load more" honest under
    // a filter — a client-side filter would only ever see fired/deferred/failed rows within the pages it
    // had already fetched, dead-ending short of the real filtered total (the archived-sessions paging trap).
    const kinds: readonly string[] = opts.kind ? [opts.kind] : SCHEDULE_FIRE_KINDS;
    const kindList = kinds.map((k) => `'${k}'`).join(",");
    const filter = opts.scheduleId ? " AND json_extract(e.detail_json, '$.scheduleId') = @scheduleId" : "";
    const params = opts.scheduleId ? { scheduleId: opts.scheduleId } : {};
    const total = (this.db.prepare(
      `SELECT COUNT(*) AS c FROM orchestration_events e WHERE e.kind IN (${kindList})${filter}`,
    ).get(params) as { c: number }).c;
    const rows = this.db.prepare(
      `SELECT e.*, s.name AS schedule_name, s.cron AS schedule_cron,
              a.name AS agent_name, p.name AS project_name
       FROM orchestration_events e
       LEFT JOIN schedules s ON json_extract(e.detail_json, '$.scheduleId') = s.id
       LEFT JOIN agents a ON s.agent_id = a.id
       LEFT JOIN projects p ON a.project_id = p.id
       WHERE e.kind IN (${kindList})${filter}
       ORDER BY e.ts DESC, e.seq DESC LIMIT @limit OFFSET @offset`,
    ).all({ ...params, limit: lim, offset }) as Row[];
    return { total, limit: lim, items: rows.map(toScheduleHistoryEntry) };
  }
  /** A manager's audit trail in chronological order (rowid breaks same-timestamp ties). */
  listEvents(managerSessionId: string): OrchestrationEvent[] {
    return (this.db.prepare("SELECT * FROM orchestration_events WHERE manager_session_id = ? ORDER BY ts, rowid")
      .all(managerSessionId) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * @decision 43084723 — never re-add a per-manager fan-out for these kinds; a worker's row must stay
   * reachable even once its FILING manager stops being live. `limit` (newest-first) is a safety ceiling
   * sized for a rare, detector-fired kind pair — never size it down to an ordinary paging value.
   */
  listRecentEventsByKinds(kinds: readonly OrchestrationEventKind[], limit = 500): OrchestrationEvent[] {
    const placeholders = kinds.map(() => "?").join(",");
    return (this.db.prepare(
      `SELECT * FROM orchestration_events WHERE kind IN (${placeholders}) ORDER BY ts DESC, rowid DESC LIMIT ?`,
    ).all(...kinds, limit) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * Most recent orchestration event of ONE kind filed under a manager — an indexed (`idx_orch_events_mgr`)
   * point lookup, in place of pulling a manager's ENTIRE event history (`listEvents`) just to check
   * whether one particular kind already fired. Used by ContextWatcher's once-per-episode blind-turn
   * de-dup (mirrors BusyWorkerWatcher's `listEventsForWorker`-based "already flagged" check, kind-scoped
   * so a long-lived manager with a large event history doesn't pay for it every tick).
   */
  getLatestEventForManagerByKind(managerSessionId: string, kind: OrchestrationEventKind): OrchestrationEvent | undefined {
    const r = this.db.prepare(
      "SELECT * FROM orchestration_events WHERE manager_session_id = ? AND kind = ? ORDER BY ts DESC, rowid DESC LIMIT 1",
    ).get(managerSessionId, kind) as Row | undefined;
    return r ? toOrchestrationEvent(r) : undefined;
  }
  /**
   * @decision 3d5fcd00 — never derive this from the manager's CURRENT state as of now (e.g. by replaying
   * the whole history and asking "is a run active") — a run that already ended BEFORE this lookup fires
   * must still answer correctly for an event positioned BEFORE that ending.
   *
   * Returns the most recent `idle_report`/`idle_escalated` event for `managerSessionId` with `seq`
   * strictly less than `beforeSeq` — "what immediately preceded event X in this manager's own
   * idle-episode timeline" — or `undefined` when none exists. Keyed on `seq` (never-reused, monotonic),
   * deliberately NOT sqlite's own rowid, for the same reason `listEventsSince`/`getMaxEventSeq` are (see
   * `orchestration_events`'s own `seq` doc in SCHEMA) — an indexed (`idx_orch_events_mgr`) manager-scoped
   * point lookup, bounded by that one manager's own idle-event history, never the whole table.
   */
  getLatestIdleEpisodeEventBefore(managerSessionId: string, beforeSeq: number): OrchestrationEvent | undefined {
    const r = this.db.prepare(
      "SELECT * FROM orchestration_events WHERE manager_session_id = ? AND kind IN ('idle_report','idle_escalated') AND seq < ? ORDER BY seq DESC LIMIT 1",
    ).get(managerSessionId, beforeSeq) as Row | undefined;
    return r ? toOrchestrationEvent(r) : undefined;
  }
  /**
   * @decision 7955458e — once-per-(lineage, item-set) dedup for `codex_isolation_gap_disclosed`'s
   * manager nudge, replacing the wrong agentId-keyed version. `nudged===true` only, so a PARENTLESS prior
   * occurrence (recorded, never sent) never suppresses a later one that has a recipient.
   */
  hasNudgedEventForLineageItems(kind: OrchestrationEventKind, lineageRootId: string, itemsKey: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM orchestration_events WHERE kind = ? AND json_extract(detail_json, '$.lineageRootId') = ? AND json_extract(detail_json, '$.itemsKey') = ? AND json_extract(detail_json, '$.nudged') = 1 LIMIT 1",
    ).get(kind, lineageRootId, itemsKey);
  }

  /** The HISTORY half of the Gates page. Enrichment is one JOIN, never a per-row lookup.
   *
   *  @decision a1c86452
   *
   *  The emit-compare fields join `pending_gate_ops` by `opId`, not `detail_json` directly.
   *
   *  @decision 6ca4b1a0
   *
   *  `batchForfeited` is a correlated subquery, deliberately.
   *
   *  @decision b480dda9
   *
   *  Every GATE_HISTORY_KINDS member is also a DURABLE_AUDIT_EVENT_KINDS member — excluded from
   *  deleteAgent's cascade and stamped with `detail.projectId` at write time — so the project match falls
   *  back through the task join and that stamp once the filing session's row is gone.
   *
   *  @decision 9f7f2b50 */
  listGateEvents(opts: { projectId?: string | null; limit: number; offset: number }): GateHistoryPage {
    const limit = Math.max(1, Math.min(opts.limit, MAX_GATE_HISTORY_PAGE));
    const offset = Math.max(0, opts.offset);
    const kindPlaceholders = GATE_HISTORY_KINDS.map(() => "?").join(",");
    const projFilter = opts.projectId ? " AND COALESCE(s.project_id, t.project_id, json_extract(oe.detail_json, '$.projectId')) = ?" : "";
    const from =
      `FROM orchestration_events oe
       LEFT JOIN sessions s ON s.id = COALESCE(oe.worker_session_id, oe.manager_session_id)
       LEFT JOIN tasks t ON t.id = oe.task_id
       LEFT JOIN projects p ON p.id = COALESCE(s.project_id, t.project_id, json_extract(oe.detail_json, '$.projectId'))
       LEFT JOIN agents a ON a.id = s.agent_id
       -- Card 6ca4b1a0: op_id is this table's PRIMARY KEY, so this LEFT JOIN can never fan out a row —
       -- safe to share with the COUNT query below unchanged. See GateEventJoinRow.verdictPayloadJson's doc.
       LEFT JOIN pending_gate_ops pgo ON pgo.op_id = json_extract(oe.detail_json, '$.opId')
       WHERE oe.kind IN (${kindPlaceholders})${projFilter}`;
    const filterParams: unknown[] = opts.projectId ? [...GATE_HISTORY_KINDS, opts.projectId] : [...GATE_HISTORY_KINDS];
    const total = (this.db.prepare(`SELECT COUNT(*) AS c ${from}`).get(...filterParams) as { c: number }).c;
    const rows = this.db.prepare(
      `SELECT oe.id AS id, oe.ts AS ts, oe.kind AS kind, oe.detail_json AS detailJson, oe.task_id AS taskId,
              COALESCE(oe.worker_session_id, oe.manager_session_id) AS sessionId,
              COALESCE(s.project_id, t.project_id, json_extract(oe.detail_json, '$.projectId')) AS projectId,
              p.name AS projectName, a.name AS agentName,
              s.branch AS branch, t.title AS taskTitle, pgo.verdict_payload_json AS verdictPayloadJson,
              (SELECT 1 FROM orchestration_events bmf
                WHERE bmf.kind = 'batch_merge_forfeited'
                  AND json_extract(bmf.detail_json, '$.opId') = json_extract(oe.detail_json, '$.opId')
                LIMIT 1) AS forfeited
       ${from}
       ORDER BY oe.seq DESC
       LIMIT ? OFFSET ?`,
    ).all(...filterParams, limit, offset) as GateEventJoinRow[];
    return { items: rows.map(toGateHistoryRow), total, limit };
  }
  /** Counts-only sibling of {@link listGateEvents} (card eb62d585) — the SAME `GATE_HISTORY_KINDS`/
   *  project-scope filter, but short-circuits BEFORE the enrichment JOINs (`pending_gate_ops`/`agents`/
   *  `projects`/the `batch_merge_forfeited` correlated subquery), pagination, and the
   *  {@link toGateHistoryRow} mapping — {total, byGateType, byOutcome} for "how many, and how did they
   *  settle" without paying for any of that. `byOutcome` still needs each row's own `kind` + `detail_json`
   *  (outcome is derived from the JSON payload via {@link gateOutcomeFromDetail}, not a column — unlike
   *  {@link countOrchestrationEventsBounded}'s `byKind`, this is not a bare `COUNT(*) GROUP BY`), so this
   *  reads the filtered rows once and tallies in JS — the same minimal shape {@link countProjectTasks}
   *  uses (mcp/tasks.ts): fetch what the tally genuinely needs, skip everything the DISPLAY-only JOINs
   *  above exist for. */
  countGateEvents(opts: { projectId?: string | null }): GateHistoryCounts {
    const kindPlaceholders = GATE_HISTORY_KINDS.map(() => "?").join(",");
    const projFilter = opts.projectId ? " AND COALESCE(s.project_id, t.project_id, json_extract(oe.detail_json, '$.projectId')) = ?" : "";
    const from =
      `FROM orchestration_events oe
       LEFT JOIN sessions s ON s.id = COALESCE(oe.worker_session_id, oe.manager_session_id)
       LEFT JOIN tasks t ON t.id = oe.task_id
       WHERE oe.kind IN (${kindPlaceholders})${projFilter}`;
    const filterParams: unknown[] = opts.projectId ? [...GATE_HISTORY_KINDS, opts.projectId] : [...GATE_HISTORY_KINDS];
    const rows = this.db.prepare(`SELECT oe.kind AS kind, oe.detail_json AS detailJson ${from}`).all(...filterParams) as { kind: string; detailJson: string | null }[];
    const byGateType: Record<string, number> = {};
    const byOutcome: Record<string, number> = {};
    for (const r of rows) {
      let detail: Record<string, unknown> = {};
      if (r.detailJson) {
        try { detail = JSON.parse(r.detailJson) as Record<string, unknown>; } catch { /* tolerate a bad blob */ }
      }
      // Card bd9a483b: a landing-check row (`worker_gate` kind) must never inflate the `"worker"` tally
      // alongside a real worker self-check — tallied under its OWN bucket instead, so a reader can tell
      // "how many real gates ran" from "how many safety-net checks ran" without re-deriving it by hand.
      const gateType = detail.landingCheckOnly === true
        ? "landingCheck"
        : detail.distImporterCheckOnly === true
          ? "distImporterCheck"
          : gateTypeForKind(r.kind);
      byGateType[gateType] = (byGateType[gateType] ?? 0) + 1;
      const outcome = gateOutcomeFromDetail(detail);
      byOutcome[outcome] = (byOutcome[outcome] ?? 0) + 1;
    }
    return { total: rows.length, byGateType, byOutcome };
  }
  /** Generalizes `listGateEvents`' bounded/paginated/JOIN-enriched shape to an ARBITRARY caller-supplied
   *  `kind` set.
   *
   *  @decision 80b7a33b
   *
   *  ⛔ `kind` is caller-supplied: every value is bound as a query
   *  PARAMETER, never interpolated into SQL text — it can never reach the query as raw text. */
  /** WHERE-condition + params shared by {@link listOrchestrationEventsBounded} and
   *  {@link countOrchestrationEventsBounded} — extracted so a counts-only read can never silently diverge
   *  on which rows match (same split, same reason, as {@link filterProjectTasks}/{@link countProjectTasks}
   *  in mcp/tasks.ts, card 9798200c). */
  private eventsFilterConditions(opts: {
    kind?: string[]; projectId?: string | null; sessionId?: string | null; taskId?: string | null;
  }): { where: string; params: unknown[] } {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts.kind && opts.kind.length > 0) {
      conditions.push(`oe.kind IN (${opts.kind.map(() => "?").join(",")})`);
      params.push(...opts.kind);
    }
    if (opts.projectId) {
      conditions.push("COALESCE(s.project_id, t.project_id, json_extract(oe.detail_json, '$.projectId')) = ?");
      params.push(opts.projectId);
    }
    if (opts.sessionId) {
      conditions.push("(oe.manager_session_id = ? OR oe.worker_session_id = ?)");
      params.push(opts.sessionId, opts.sessionId);
    }
    if (opts.taskId) {
      conditions.push("oe.task_id = ?");
      params.push(opts.taskId);
    }
    return { where: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "", params };
  }
  listOrchestrationEventsBounded(opts: {
    kind?: string[]; projectId?: string | null; sessionId?: string | null; taskId?: string | null;
    limit: number; offset: number;
  }): { items: EventForensicsRow[]; total: number; limit: number } {
    const limit = Math.max(1, Math.min(opts.limit, MAX_EVENTS_SEARCH_PAGE));
    const offset = Math.max(0, opts.offset);
    const { where, params } = this.eventsFilterConditions(opts);
    // An empty-string session-id sentinel must be NULLIF-normalized before COALESCE, or it wins wrongly
    // over a real id in the other field.
    //
    // @decision ab1d1129
    //
    // Two independent, additive fallbacks below; does NOT recover `session_message_delivered`, whose
    // event carries no taskId in this shape.
    //
    // @decision 9f7f2b50
    //
    // A THIRD fallback, `detail.projectId`, recovers a DURABLE_AUDIT_EVENT_KINDS event whose session row
    // is gone (deleteAgent excludes these kinds from its cascade; deleteSession never deletes any event) —
    // appendEvent stamps that field at write time for exactly this set. Forward-only: a row written before
    // that stamp existed still resolves projectId as NULL once its session is gone.
    const from =
      `FROM orchestration_events oe
       LEFT JOIN sessions s ON s.id = COALESCE(NULLIF(oe.worker_session_id, ''), NULLIF(oe.manager_session_id, ''))
       LEFT JOIN tasks t ON t.id = oe.task_id
       LEFT JOIN projects p ON p.id = COALESCE(s.project_id, t.project_id, json_extract(oe.detail_json, '$.projectId'))
       LEFT JOIN agents a ON a.id = s.agent_id
       ${where}`;
    const total = (this.db.prepare(`SELECT COUNT(*) AS c ${from}`).get(...params) as { c: number }).c;
    const rows = this.db.prepare(
      `SELECT oe.id AS id, oe.ts AS ts, oe.kind AS kind, oe.detail_json AS detailJson, oe.task_id AS taskId,
              COALESCE(oe.worker_session_id, oe.manager_session_id) AS sessionId,
              COALESCE(s.project_id, t.project_id, json_extract(oe.detail_json, '$.projectId')) AS projectId,
              p.name AS projectName, a.name AS agentName,
              s.branch AS branch, t.title AS taskTitle
       ${from}
       ORDER BY oe.seq DESC
       LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as GateEventJoinRow[];
    return { items: rows.map(toEventForensicsRow), total, limit };
  }
  /** Counts-only sibling of {@link listOrchestrationEventsBounded} (card eb62d585) — the SAME
   *  `kind`/`projectId`/`sessionId`/`taskId` filters (via {@link eventsFilterConditions}, never
   *  re-derived), but short-circuits BEFORE row materialisation: a bare `GROUP BY oe.kind` COUNT, no
   *  ORDER BY, no LIMIT/OFFSET, no `detail_json` fetch, no {@link toEventForensicsRow} mapping, and never
   *  routed through the NDJSON spill path — `kind` is a plain indexed column, so unlike
   *  {@link countGateEvents} (whose `byOutcome` needs each row's own detail) this never touches a row's
   *  payload at all. `total` is summed from the same grouped rows rather than a second `COUNT(*)` query —
   *  identical filter, so summing can never disagree with a separate count. */
  countOrchestrationEventsBounded(opts: {
    kind?: string[]; projectId?: string | null; sessionId?: string | null; taskId?: string | null;
  }): OrchestrationEventCounts {
    const { where, params } = this.eventsFilterConditions(opts);
    const from =
      `FROM orchestration_events oe
       LEFT JOIN sessions s ON s.id = COALESCE(NULLIF(oe.worker_session_id, ''), NULLIF(oe.manager_session_id, ''))
       LEFT JOIN tasks t ON t.id = oe.task_id
       ${where}`;
    const byKindRows = this.db.prepare(`SELECT oe.kind AS kind, COUNT(*) AS c ${from} GROUP BY oe.kind`).all(...params) as { kind: string; c: number }[];
    const byKind: Record<string, number> = {};
    let total = 0;
    for (const r of byKindRows) { byKind[r.kind] = r.c; total += r.c; }
    return { total, byKind };
  }
  /**
   * Every `platform_escalate` event whose `detail.originProjectId` matches the given project — the
   * manager-facing `escalation_status` read's SERVER-SIDE scoped set (mcp/orchestration.ts). Scoped by
   * ORIGIN PROJECT (not managerSessionId), so a recycled successor manager in the same project still
   * sees escalations its predecessor filed. Newest first (ts DESC, rowid DESC breaks same-ts ties).
   */
  listEscalationsForProject(originProjectId: string): OrchestrationEvent[] {
    return (this.db.prepare(
      "SELECT * FROM orchestration_events WHERE kind = 'platform_escalate' AND json_extract(detail_json, '$.originProjectId') = ? ORDER BY ts DESC, rowid DESC",
    ).all(originProjectId) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * Every `platform_escalate` event filed AGAINST a given PLATFORM home project, regardless of which
   * origin project filed it — the cross-project counterpart to {@link listEscalationsForProject} (which
   * is scoped the other way, by origin). Card 170daebd: this is what lets a live-nudge notice answer
   * "how many escalations are concurrently outstanding on THIS Platform board", since a single origin
   * project's own view can't see a sibling project's still-open escalation. Newest first (ts DESC, rowid
   * DESC breaks same-ts ties).
   */
  listEscalationsForPlatform(platformProjectId: string): OrchestrationEvent[] {
    return (this.db.prepare(
      "SELECT * FROM orchestration_events WHERE kind = 'platform_escalate' AND json_extract(detail_json, '$.platformProjectId') = ? ORDER BY ts DESC, rowid DESC",
    ).all(platformProjectId) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * The latest `escalation_triaged` link recorded for one Platform escalation task (card ba04d607) — the
   * source `escalation_status` derives its `triagedTo`/`resolved` from. `escalationTaskId` is matched
   * against the plain `task_id` column (the link event is written with the ESCALATION's own id as its
   * `taskId`, never the destination's — see `OrchestrationEventKind.escalation_triaged`'s doc), so this is
   * a simple equality read, not a `json_extract` scan. `seq DESC` picks the most recent link if the Lead
   * ever re-links the same escalation. Returns null if no link has ever been recorded, or the stored
   * detail is malformed (fail-safe: never assert a link that isn't fully there).
   */
  findEscalationTriage(escalationTaskId: string): { destinationProjectId: string; destinationTaskId: string } | null {
    const row = this.db.prepare(
      "SELECT detail_json AS detailJson FROM orchestration_events WHERE kind = 'escalation_triaged' AND task_id = ? ORDER BY seq DESC LIMIT 1",
    ).get(escalationTaskId) as { detailJson: string | null } | undefined;
    if (!row?.detailJson) return null;
    const detail = JSON.parse(row.detailJson) as { destinationProjectId?: string; destinationTaskId?: string };
    if (!detail.destinationProjectId || !detail.destinationTaskId) return null;
    return { destinationProjectId: detail.destinationProjectId, destinationTaskId: detail.destinationTaskId };
  }
  /**
   * The latest `escalation_triaged` link per escalation card that currently lives on `platformProjectId`'s
   * board, newest link first, bounded by `limit`. Same event + same "latest link wins" rule as
   * {@link findEscalationTriage}, read in ONE query so a periodic caller never pays one lookup per card.
   * Escalation cards in `terminalKey`'s column are excluded IN the query, so `limit` bounds the OPEN
   * population: a run of newer terminal cards can never crowd an older open one out. Pass `undefined` for
   * a board with no terminal column. A malformed `detail_json` row is skipped (never asserts a link that
   * isn't fully there).
   */
  listEscalationTriageLinks(
    platformProjectId: string, terminalKey: string | undefined, limit: number,
  ): { escalationTaskId: string; columnKey: string; destinationProjectId: string; destinationTaskId: string }[] {
    const rows = this.db.prepare(
      "SELECT e.task_id AS taskId, t.column_key AS columnKey, e.detail_json AS detailJson " +
      "FROM orchestration_events e JOIN tasks t ON t.id = e.task_id " +
      "WHERE e.kind = 'escalation_triaged' AND t.project_id = ? AND (? IS NULL OR t.column_key <> ?) " +
      "AND e.seq = (SELECT MAX(x.seq) FROM orchestration_events x WHERE x.kind = 'escalation_triaged' AND x.task_id = e.task_id) " +
      "ORDER BY e.seq DESC LIMIT ?",
    ).all(platformProjectId, terminalKey ?? null, terminalKey ?? null, limit) as { taskId: string; columnKey: string; detailJson: string | null }[];
    const out: { escalationTaskId: string; columnKey: string; destinationProjectId: string; destinationTaskId: string }[] = [];
    for (const r of rows) {
      if (!r.detailJson) continue;
      let d: { destinationProjectId?: string; destinationTaskId?: string };
      try { d = JSON.parse(r.detailJson); } catch { continue; }
      if (!d.destinationProjectId || !d.destinationTaskId) continue;
      out.push({ escalationTaskId: r.taskId, columnKey: r.columnKey, destinationProjectId: d.destinationProjectId, destinationTaskId: d.destinationTaskId });
    }
    return out;
  }
  /**
   * One worker's audit trail in chronological order — used by boot-reconcile's dangling-merge
   * detector to pair a `merge_request` with its later terminal `merge_done`/`merge_rejected`
   * regardless of which manager id the events were filed under (rowid breaks same-ts ties).
   */
  listEventsForWorker(workerSessionId: string): OrchestrationEvent[] {
    return (this.db.prepare("SELECT * FROM orchestration_events WHERE worker_session_id = ? ORDER BY ts, rowid")
      .all(workerSessionId) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * Card b1da256d — `listEventsForWorker`'s kind-bounded sibling: same worker scope and `ts, rowid`
   * ordering/tiebreak, but filtered to `kinds` server-side so a caller that only cares about a small,
   * known pairing (e.g. `claude_boot_dialog_stuck`/`claude_boot_dialog_resolved`) never pays for reading
   * this session's ENTIRE event history just to find the last of two kinds in it.
   */
  listEventsForWorkerKinds(workerSessionId: string, kinds: readonly OrchestrationEventKind[]): OrchestrationEvent[] {
    if (kinds.length === 0) return [];
    const placeholders = kinds.map(() => "?").join(",");
    return (this.db.prepare(
      `SELECT * FROM orchestration_events WHERE worker_session_id = ? AND kind IN (${placeholders}) ORDER BY ts, rowid`,
    ).all(workerSessionId, ...kinds) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * Trigger-checklist firings for ONE worker, chronological — the open-state source for the hard/soft gate that runs on EVERY
   * `worker_message`/`worker_redirect`. Bounded by construction: an INDEXED search on the existing
   * `idx_orch_events_kind(kind, worker_session_id)` (both predicates are index columns; asserted via EXPLAIN QUERY PLAN in
   * `trigger-checklist-config.mjs`), never a table scan, and never a column added by a migration.
   */
  listTriggerChecklistEventsForWorker(workerSessionId: string): OrchestrationEvent[] {
    return (this.db.prepare(
      "SELECT * FROM orchestration_events WHERE kind IN ('trigger_checklist_fired','trigger_checklist_answered') AND worker_session_id = ? ORDER BY ts, rowid",
    ).all(workerSessionId) as Row[]).map(toOrchestrationEvent);
  }
  /** One orchestration event by its primary key (`checklist_answer` resolves a firing by its id). */
  getOrchestrationEvent(id: string): OrchestrationEvent | undefined {
    const r = this.db.prepare("SELECT * FROM orchestration_events WHERE id = ?").get(id) as Row | undefined;
    return r ? toOrchestrationEvent(r) : undefined;
  }
  /** Every event of one kind filed against `taskId`, chronological (`ts, rowid`) — the card read's `mergeGate` source. */
  listEventsForTaskKind(taskId: string, kind: OrchestrationEventKind): OrchestrationEvent[] {
    return (this.db.prepare("SELECT * FROM orchestration_events WHERE task_id = ? AND kind = ? ORDER BY ts, rowid")
      .all(taskId, kind) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * Card 42daa283 — every event of one kind whose `detail.branch` is `branch`, chronological. The branch-keyed lookup behind the
   * merge_batch HOLD (`SessionService.isBranchHeld`): a `worker_recycle` mints a NEW session id on the SAME branch, so a hold keyed on the
   * worker id would silently drop across a recycle. Unindexed JSON scan of one indexed kind — merge_batch / boot-reconcile only, never hot.
   */
  listEventsForBranch(branch: string, kind: OrchestrationEventKind): OrchestrationEvent[] {
    return (this.db.prepare("SELECT * FROM orchestration_events WHERE kind = ? AND json_extract(detail_json, '$.branch') = ? ORDER BY ts, rowid")
      .all(kind, branch) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * @decision 9ac3a739 — never compare branch events by `ts`/rowid for an "already finalized" check:
   * `ts` collides at ms resolution and rowid is reused on delete, so only this never-reused `seq`
   * total-orders them; never drop the `repoKey` scope either, or a same-named branch re-cut in another repo answers for this one.
   *
   * Card dd494a9b: the repoKey-match step is {@link detailRepoKey} — the SAME function {@link
   * buildLatestEventSeqMap} uses, so the two can never drift on how a legacy/omitted repoKey is
   * normalized. Branch matching stays on SQL's own `json_extract` here (unchanged from before this
   * card) — only the repoKey half was worth sharing; branch extraction is identical by construction
   * since both this query's WHERE and the map builder's SELECT use the SAME `json_extract(detail_json,
   * '$.branch')` expression.
   */
  latestEventSeqForBranch(branch: string, kind: OrchestrationEventKind, repoKey: string | null): number | null {
    const rows = this.db.prepare(
      "SELECT seq, detail_json AS detailJson FROM orchestration_events WHERE kind = ? AND json_extract(detail_json, '$.branch') = ? ORDER BY seq DESC",
    ).all(kind, branch) as { seq: number; detailJson: string | null }[];
    for (const r of rows) {
      if (detailRepoKey(r.detailJson) === repoKey) return r.seq;
    }
    return null;
  }
  /**
   * @decision dd494a9b — never call `latestEventSeqForBranch` per session in a loop again (that O(N×M)
   * scan was boot-reconcile's dominant cost). Build once, look up via {@link latestEventSeqMapKey}, and
   * keep the `merge_done` map updated on every in-run append or a sibling's crash-orphan re-finalizes.
   */
  buildLatestEventSeqMap(kind: OrchestrationEventKind): Map<string, number> {
    const rows = this.db.prepare(
      "SELECT seq, detail_json AS detailJson, json_extract(detail_json, '$.branch') AS branch FROM orchestration_events WHERE kind = ? ORDER BY seq ASC",
    ).all(kind) as { seq: number; detailJson: string | null; branch: string | null }[];
    const map = new Map<string, number>();
    for (const r of rows) {
      if (r.branch == null) continue; // mirrors latestEventSeqForBranch's own WHERE json_extract(...) = ? — never matches
      map.set(latestEventSeqMapKey(r.branch, detailRepoKey(r.detailJson)), r.seq); // ASC + overwrite ⇒ last write = MAX seq
    }
    return map;
  }
  /**
   * @decision c1161989 — a `.get()` miss means `{hasMergeRequest:false, mergeDoneKeys:<empty>,
   * hasMergeRejected:false}`; never throw on it. Keep `mergeDoneKeys` a `${taskId}|${branch}` set, never
   * collapse it to a bare boolean — a future task+branch-scoped check needs the keys, not a presence bit.
   */
  buildWorkerEventPresenceMap(): Map<string, WorkerEventPresence> {
    const rows = this.db.prepare(
      `SELECT worker_session_id AS workerSessionId, task_id AS taskId, kind,
              json_extract(detail_json, '$.branch') AS branch
         FROM orchestration_events
        WHERE kind IN ('merge_request', 'merge_done', 'merge_rejected') AND worker_session_id IS NOT NULL`,
    ).all() as { workerSessionId: string; taskId: string | null; kind: string; branch: string | null }[];
    const map = new Map<string, WorkerEventPresence>();
    for (const r of rows) {
      let entry = map.get(r.workerSessionId);
      if (!entry) { entry = { hasMergeRequest: false, mergeDoneKeys: new Set<string>(), hasMergeRejected: false }; map.set(r.workerSessionId, entry); }
      if (r.kind === "merge_request") entry.hasMergeRequest = true;
      else if (r.kind === "merge_done") entry.mergeDoneKeys.add(workerEventPresenceKey(r.taskId, r.branch));
      else if (r.kind === "merge_rejected") entry.hasMergeRejected = true;
    }
    return map;
  }
  /**
   * Every session id ever named as `detail.failedSuccessorId` on a `recycle_failed` event — the
   * durable fact a failed recycle's nulled `recycledFrom` column can no longer carry.
   *
   * @decision 21b53e6a — a row named here must never win a `currentGenerationIds` head-selection
   * tiebreak, however new its `createdAt` looks; see that card's own decision record.
   *
   * Bulk query (one read for the whole boot), mirroring {@link buildWorkerEventPresenceMap}'s own
   * "precompute once, never per-session" posture.
   */
  listFailedRecycleSuccessorIds(): Set<string> {
    const rows = this.db.prepare(
      `SELECT DISTINCT json_extract(detail_json, '$.failedSuccessorId') AS id
         FROM orchestration_events
        WHERE kind = 'recycle_failed' AND json_extract(detail_json, '$.failedSuccessorId') IS NOT NULL`,
    ).all() as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }
  /**
   * @decision c1161989 — never filter this, not even archived/reserved: `getProject(id)` (the
   * per-session call a precomputed Map stands in for during boot reconcile) never excluded either.
   */
  listAllProjectsIncludingArchived(): Project[] {
    return this.db.prepare("SELECT * FROM projects ORDER BY name").all().map(toProject);
  }
  /**
   * @decision c1161989 — `columnKey` only, never the full {@link Task} row: `getTask` pays a second
   * query per call (`deferralBlockerIds`) that no caller of this bulk form needs.
   */
  getTaskColumnKeysByIds(ids: readonly string[]): Map<string, string> {
    const map = new Map<string, string>();
    if (ids.length === 0) return map;
    const CHUNK = 300;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.db.prepare(`SELECT id, column_key AS columnKey FROM tasks WHERE id IN (${placeholders})`)
        .all(...chunk) as { id: string; columnKey: string }[];
      for (const r of rows) map.set(r.id, r.columnKey);
    }
    return map;
  }
  /** Card 42daa283 — every DISTINCT branch that has ever been filed a `batch_merge_branch_retained` (or, card cc9bce38, a solo `merge_branch_retained`) event (candidates for the hold). */
  listRetainedBranches(): string[] {
    return (this.db.prepare("SELECT DISTINCT json_extract(detail_json, '$.branch') AS b FROM orchestration_events WHERE kind IN ('batch_merge_branch_retained', 'merge_branch_retained')")
      .all() as { b: string | null }[]).map((r) => r.b).filter((b): b is string => typeof b === "string" && b.length > 0);
  }
  /** Every durable audit event stamped with a given op's `opId`, `seq ASC` — recovers a genuinely-settled
   *  op's real outcome from durable history.
   *
   *  @decision 7d492f8b
   *
   *  Unindexed scan, accepted: boot-time sweep only, never a hot path. */
  findGateOpEventsByOpId(opId: string): OrchestrationEvent[] {
    return (this.db.prepare(
      "SELECT * FROM orchestration_events WHERE json_extract(detail_json, '$.opId') = ? ORDER BY seq ASC",
    ).all(opId) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * DISTINCT worker_session_id values that have EVER recorded an event of one of the given kinds — ONE
   * indexed query (idx_orch_events_kind) in place of walking every candidate session's own full event
   * history just to learn whether it has one. Card bf0b902c: the crash-recovery watcher's per-tick
   * candidate set used to be db.listResumeCandidates() (every resumable session in the fleet — 2000+ on a
   * real fleet), each paying a listEventsForWorker call before it could even check "did this ever have a
   * trigger". This turns that into "which sessions ever had one" first (typically a handful — 11 of 1963
   * resumable sessions on a real snapshot), THEN listEventsForWorker only for those. `kinds` are trusted
   * internal enum values (OrchestrationEventKind), not user input — interpolated the same way
   * listScheduleHistory's kindList already does.
   */
  listWorkerSessionIdsWithEventKind(kinds: readonly string[]): string[] {
    const kindList = kinds.map((k) => `'${k}'`).join(",");
    return (this.db.prepare(
      `SELECT DISTINCT worker_session_id AS id FROM orchestration_events WHERE kind IN (${kindList}) AND worker_session_id IS NOT NULL`,
    ).all() as { id: string }[]).map((r) => r.id);
  }
  /** @decision 5a56bb0a — a narrow, indexed (idx_orch_events_kind) point check for ONE session, unlike
   *  listWorkerSessionIdsWithEventKind's fleet-wide scan; resume()'s own hot path needs index-only. */
  hasWorkerEventKind(workerSessionId: string, kind: OrchestrationEventKind): boolean {
    return this.db.prepare(
      "SELECT 1 FROM orchestration_events WHERE kind = ? AND worker_session_id = ? LIMIT 1",
    ).get(kind, workerSessionId) != null;
  }
  /** The `detail.reason` of this worker's NEWEST `worker_retired` event, ordered by the never-reused `seq`
   *  (never `ts`: same-ms or clock-skewed events misorder, 4ee527d1), or null when none/unparseable. Card 69b631b8. */
  getLatestWorkerRetiredReason(workerSessionId: string): string | null {
    const row = this.db.prepare(
      "SELECT detail_json FROM orchestration_events WHERE kind = 'worker_retired' AND worker_session_id = ? ORDER BY seq DESC LIMIT 1",
    ).get(workerSessionId) as { detail_json: string | null } | undefined;
    if (!row?.detail_json) return null;
    try { const r = (JSON.parse(row.detail_json) as { reason?: unknown }).reason; return typeof r === "string" ? r : null; } catch { return null; }
  }
  /** @decision 4ee527d1 — EPOCH-aware `worker_retired` check (unlike the permanent `hasWorkerEventKind`
   *  check resume() still uses for `recycle_successor_retired`), compared by the never-reused
   *  `orchestration_events.seq`, not `ts`/rowid — see that record for the mechanism. */
  isWorkerRetirementActive(workerSessionId: string): boolean {
    const retired = this.db.prepare(
      "SELECT seq FROM orchestration_events WHERE kind = 'worker_retired' AND worker_session_id = ? ORDER BY seq DESC LIMIT 1",
    ).get(workerSessionId) as { seq: number } | undefined;
    if (!retired) return false;
    const lifted = this.db.prepare(
      "SELECT seq FROM orchestration_events WHERE kind = 'worker_retirement_lifted' AND worker_session_id = ? ORDER BY seq DESC LIMIT 1",
    ).get(workerSessionId) as { seq: number } | undefined;
    return !lifted || lifted.seq < retired.seq;
  }
  /** @decision e6277d9c — EPOCH-by-seq park check (never ts/rowid, same discipline as
   *  {@link isWorkerRetirementActive}). Parked = the latest `worker_parked` is newer than the latest
   *  `worker_unparked`, AND newer than the latest `worker_retired` (a worker_stop AFTER the park wins and
   *  stays winning once the retirement is lifted), AND the row has no recycle successor. Never compare
   *  against `isWorkerRetirementActive`. */
  isWorkerParked(workerSessionId: string): boolean {
    const parked = this.db.prepare(
      "SELECT seq FROM orchestration_events WHERE kind = 'worker_parked' AND worker_session_id = ? ORDER BY seq DESC LIMIT 1",
    ).get(workerSessionId) as { seq: number } | undefined;
    if (!parked) return false;
    const unparked = this.db.prepare(
      "SELECT seq FROM orchestration_events WHERE kind = 'worker_unparked' AND worker_session_id = ? ORDER BY seq DESC LIMIT 1",
    ).get(workerSessionId) as { seq: number } | undefined;
    if (unparked && unparked.seq > parked.seq) return false;
    // The park epoch ENDS at a retirement (a later worker_stop wins) and STAYS ended after the retirement
    // is lifted: compared against the latest worker_retired seq, not "retirement currently active".
    const retired = this.db.prepare(
      "SELECT seq FROM orchestration_events WHERE kind = 'worker_retired' AND worker_session_id = ? ORDER BY seq DESC LIMIT 1",
    ).get(workerSessionId) as { seq: number } | undefined;
    if (retired && retired.seq > parked.seq) return false;
    // A recycle successor owns the task now; the predecessor is never "parked" again.
    return !this.hasSuccessor(workerSessionId);
  }
  /** The PARKED, non-live session ids bound to a task — the per-task one-worker mutex's parked half
   *  ({@link liveSessionIdForTask} keys on process_state='live' only, which a parked worker is not). */
  listParkedSessionsForTask(taskId: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE task_id = ? AND process_state != 'live' AND role = 'worker' AND archived_at IS NULL AND resumability != 'dead' ORDER BY created_at")
      .all(taskId) as Row[]).map(toSession).filter((s) => this.isWorkerParked(s.id));
  }
  /** The PARK's OWN pending wake for one session: the wake id the latest `worker_parked` event recorded
   *  (never another wake kind on the same session, e.g. a wake_me). Undefined when none or already fired. */
  getParkWakeForSession(sessionId: string): Wake | undefined {
    const parked = this.db.prepare(
      "SELECT detail_json FROM orchestration_events WHERE kind = 'worker_parked' AND worker_session_id = ? ORDER BY seq DESC LIMIT 1",
    ).get(sessionId) as { detail_json: string | null } | undefined;
    if (!parked?.detail_json) return undefined;
    let wakeId: unknown;
    try { wakeId = (JSON.parse(parked.detail_json) as { wakeId?: unknown }).wakeId; } catch { return undefined; }
    return typeof wakeId === "string" ? this.getWake(wakeId) : undefined;
  }
  /**
   * EVERY orchestration event that TOUCHES a session — it appears as the manager OR the worker. The
   * union of listEvents + listEventsForWorker in one ordered pass; the audit-log read model (sessions/
   * audit.ts) builds a session's replayable timeline from this. Chronological (ts, rowid breaks same-ts
   * ties — true insertion order within this single query).
   */
  listEventsForSession(sessionId: string): OrchestrationEvent[] {
    return (this.db.prepare(
      "SELECT * FROM orchestration_events WHERE manager_session_id = ? OR worker_session_id = ? ORDER BY ts, rowid",
    ).all(sessionId, sessionId) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * The LATEST `recycle_ownership_transfer_failed` / `recycle_ownership_transfer_resolved` event filed with
   * `sessionId` as its WORKER-side id (the retiring predecessor), or undefined. A kind-filtered LIMIT 1 on
   * `idx_orch_events_worker` (worker_session_id, ts) — newest-first, stops at the first matching kind — in
   * place of parsing the session's whole event list. Order is `ts DESC, rowid DESC`, the exact reverse of
   * `listEventsForSession`'s `ORDER BY ts, rowid`, so a same-ms tie resolves to the same row `.at(-1)` did.
   * Manager-side-only events are deliberately excluded (the one reader filters on `workerSessionId` anyway).
   */
  latestOwnershipTransferEvent(sessionId: string): OrchestrationEvent | undefined {
    const row = this.db.prepare(
      "SELECT * FROM orchestration_events WHERE worker_session_id = ? AND kind IN ('recycle_ownership_transfer_failed','recycle_ownership_transfer_resolved') ORDER BY ts DESC, rowid DESC LIMIT 1",
    ).get(sessionId) as Row | undefined;
    return row ? toOrchestrationEvent(row) : undefined;
  }
  /**
   * ALL direct child sessions of a parent (workers a manager spawned), INCLUDING archived ones — the
   * audit-log wave assembly needs the complete tree, not the rail feed. Mirrors listWorkers but without
   * the archived_at filter (an archived worker still belongs to the wave's history). Ordered by creation.
   */
  listChildSessions(parentSessionId: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE parent_session_id = ? ORDER BY created_at")
      .all(parentSessionId) as Row[]).map(toSession);
  }
  /**
   * Durable queued-message inbox (card 2ca18433): every `session_message_queued` event with NO matching
   * `session_message_delivered` marker (paired by `detail.msgId`) — i.e. a held message that was NEVER
   * handed to its recipient. This is the boot scan's work set (recoverUndeliveredMessagesOnBoot): the ones
   * to re-enqueue onto a resumed recipient / surface to a resumed sender. Chronological (FIFO) so replay
   * preserves send order. The anti-join is on the JSON-extracted msgId; a queued event missing a msgId
   * (shouldn't happen — the helpers always mint one) coalesces to "" and is treated as its own key.
   * Card db316c89: the inner subquery's `INDEXED BY idx_orch_events_delivered_msgid` is load-bearing, not
   * decorative — measured on a real 83k-row backup, sqlite's planner picks the non-covering
   * idx_orch_events_kind(kind, worker_session_id) for this subquery by default (same selectivity, no
   * stats to break the tie) and still pays a per-row detail_json table lookup; forcing the partial index
   * turned a ~54ms scan into ~4ms by making it a covering scan. Both anti-join sites share this exact
   * subquery text — keep them in sync.
   */
  listUndeliveredQueuedMessages(): OrchestrationEvent[] {
    return (this.db.prepare(
      `SELECT * FROM orchestration_events
         WHERE kind = 'session_message_queued'
           AND COALESCE(json_extract(detail_json, '$.msgId'), '') NOT IN (
             SELECT COALESCE(json_extract(detail_json, '$.msgId'), '')
               FROM orchestration_events INDEXED BY idx_orch_events_delivered_msgid
               WHERE kind = 'session_message_delivered'
           )
       ORDER BY ts, rowid`,
    ).all() as Row[]).map(toOrchestrationEvent);
  }
  /** True once a `session_message_redrive_attempted` marker exists for this msgId (card 351f2234). Rare-path
   *  unindexed `json_extract` scan on the kind index, same precedent as the other redrive-time lookups. */
  hasQueuedMessageRedriveAttempt(msgId: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM orchestration_events WHERE kind = 'session_message_redrive_attempted' AND json_extract(detail_json, '$.msgId') = ? LIMIT 1",
    ).get(msgId);
  }
  /** True once a `session_message_delivered` marker exists for this msgId — the idempotency guard the
   *  delivery callback uses so a queued message resolves EXACTLY once (a re-fired onDeliver is a no-op).
   *  Card db316c89: sqlite's planner already picks idx_orch_events_delivered_msgid unassisted for this
   *  exact-match form (no INDEXED BY hint needed here — only the anti-join subquery form above needed one;
   *  verify with EXPLAIN QUERY PLAN before removing the hint on either, or re-adding one here). */
  isQueuedMessageDelivered(msgId: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM orchestration_events WHERE kind = 'session_message_delivered' AND json_extract(detail_json, '$.msgId') = ? LIMIT 1",
    ).get(msgId);
  }
  /**
   * Like listUndeliveredQueuedMessages but SCOPED to one recipient worker (card dcb25bd9): every unresolved
   * `session_message_queued` event whose recipient (worker_session_id) is this worker — i.e. queued
   * direction that was HELD and never handed to it. The worker-done guard (workerReport) reads this to
   * REFUSE a done-report while manager direction is still pending, then narrows by origin (detail.sender ===
   * the worker's manager) so platform/cross-tree sends don't gate. Same msgId anti-join + FIFO order as the
   * unscoped scan (see its own `INDEXED BY` note above — this site needs the identical hint). CR follow-up
   * (card ccb407eb, finding [B1-2] — the twin of service.ts's own [9] fix): a
   * `[loom:*]` settle nudge held mid-turn DOES appear here now (it goes through the same durable enqueue as
   * any other message, sender:"system") — origin-accuracy comes from the CALLER's `detail.sender ===
   * managerSessionId` filter (service.ts), not from this query excluding system-sourced rows itself.
   */
  listUnresolvedQueuedMessagesForWorker(workerSessionId: string): OrchestrationEvent[] {
    return (this.db.prepare(
      `SELECT * FROM orchestration_events
         WHERE kind = 'session_message_queued'
           AND worker_session_id = ?
           AND COALESCE(json_extract(detail_json, '$.msgId'), '') NOT IN (
             SELECT COALESCE(json_extract(detail_json, '$.msgId'), '')
               FROM orchestration_events INDEXED BY idx_orch_events_delivered_msgid
               WHERE kind = 'session_message_delivered'
           )
       ORDER BY ts, rowid`,
    ).all(workerSessionId) as Row[]).map(toOrchestrationEvent);
  }
  /**
   * Card 788781da — the actual hand-off instant for a `session_message_queued` id, once resolved; `null`
   * while still queued/unresolved. Mirrors `isQueuedMessageDelivered`'s existence check but returns the
   * DELIVERY TIMESTAMP rather than a boolean, so `messagePeerManager`'s inbound-staleness stamp can date a
   * "queued" cross-project send that later drained, instead of only being able to say yes/no. A
   * `session_message_delivered` marker fired WITH a `reason` (superseded/obsolete — see
   * `resolveQueuedMessage`'s own doc) never actually delivered the text, so it's excluded — the earliest
   * reason-less marker (there should only ever be one, per `isQueuedMessageDelivered`'s own idempotency
   * guard) is the real hand-off.
   */
  getQueuedMessageDeliveredAt(msgId: string): string | null {
    const r = this.db.prepare(
      `SELECT ts FROM orchestration_events
         WHERE kind = 'session_message_delivered' AND json_extract(detail_json, '$.msgId') = ?
           AND json_extract(detail_json, '$.reason') IS NULL
       ORDER BY ts, rowid LIMIT 1`,
    ).get(msgId) as { ts: string } | undefined;
    return r?.ts ?? null;
  }
  /**
   * Card 788781da — every `cross_project_message` event addressed FROM `fromProjectId` TO `toProjectId`,
   * regardless of which (possibly since-recycled) session sent or received it — the PROJECT-scoped half of
   * `messagePeerManager`'s inbound-staleness stamp (its `last-inbound-project` field answers "was the
   * project ever told", which must survive a recipient recycle; see that method's own doc). Unindexed
   * `json_extract` scan over the whole table — accepted on the same precedent as `findGateOpEventsByOpId`:
   * this only runs once per OUTGOING `peer_message` send, itself rate-limited, never a hot path.
   */
  listCrossProjectMessagesFromTo(fromProjectId: string, toProjectId: string): OrchestrationEvent[] {
    return (this.db.prepare(
      `SELECT * FROM orchestration_events
         WHERE kind = 'cross_project_message'
           AND json_extract(detail_json, '$.originProjectId') = ?
           AND json_extract(detail_json, '$.targetProjectId') = ?
       ORDER BY ts, rowid`,
    ).all(fromProjectId, toProjectId) as Row[]).map(toOrchestrationEvent);
  }

  // --- tasks ---
  listTasks(projectId: string): Task[] {
    const ids = this.loadDeferralIds(projectId);
    return this.db.prepare("SELECT * FROM tasks WHERE project_id = ? ORDER BY column_key, position")
      .all(projectId).map((r) => toTask(r, ids.get((r as Row).id as string)));
  }
  /** Card 61d32daf: just (id, title) of every card on a project — the board's policy status read needs no other column, and a full `listTasks` row mapping dominated its cost. */
  listTaskIdTitles(projectId: string): { id: string; title: string }[] {
    return this.db.prepare("SELECT id, title FROM tasks WHERE project_id = ?").all(projectId) as { id: string; title: string }[];
  }
  /** Card c8f855e1: one COUNT for the spawn-time stale-prompt banner — never a full board read. */
  countTasks(projectId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE project_id = ?").get(projectId) as { c: number }).c;
  }
  /** Card a140598a — `prefix(8) -> how many of this project's tasks share it`, for ONLY the given
   *  lowercase 8-hex `prefixes` (project-memory-references.ts's `findConnectedMentions`). One indexed
   *  range probe on the `id` primary key per prefix (ids are lowercase hex UUIDs, so `[p, p+"g")` is
   *  exactly "starts with p") — never a board read. A prefix with no task is absent from the map. */
  countTaskIdPrefixes(projectId: string, prefixes: string[]): Map<string, number> {
    const counts = new Map<string, number>();
    if (prefixes.length === 0) return counts;
    const stmt = this.db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE project_id = ? AND id >= ? AND id < ?");
    for (const p of prefixes) {
      const c = (stmt.get(projectId, p, `${p}g`) as { c: number }).c;
      if (c > 0) counts.set(p, c);
    }
    return counts;
  }
  getTask(id: string): Task | undefined {
    const r = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return r ? toTask(r, this.deferralBlockerIds(id)) : undefined;
  }
  /**
   * Batched branch → task-title mapping for the Git tab's worker-branch enrichment (card e03b7ee4):
   * every branch this project has EVER spawned a worker session on, joined out to its task's title in
   * ONE query — not a per-branch lookup, so labelling a whole branch list costs one round trip
   * regardless of how many `loom/*` branches it contains. A branch with no session row at all (hand-
   * created), or whose task was since deleted (INNER JOIN drops it), is simply absent from the map.
   * Later rows win on a duplicate branch (a recycled worker's new session row shares its predecessor's
   * branch) — harmless, since a branch is deterministic per task, so every row for it agrees anyway.
   */
  getWorkerBranchTaskMap(projectId: string): Map<string, { taskId: string; taskTitle: string }> {
    const map = new Map<string, { taskId: string; taskTitle: string }>();
    const rows = this.db.prepare(
      `SELECT s.branch AS branch, t.id AS taskId, t.title AS taskTitle
       FROM sessions s JOIN tasks t ON t.id = s.task_id
       WHERE s.project_id = ? AND s.branch IS NOT NULL`,
    ).all(projectId) as { branch: string; taskId: string; taskTitle: string }[];
    for (const r of rows) map.set(r.branch, { taskId: r.taskId, taskTitle: r.taskTitle });
    return map;
  }
  insertTask(t: Task): void {
    this.db.prepare(
      `INSERT INTO tasks (id,project_id,title,body,column_key,position,priority,held,deferred,held_by,created_at,updated_at,repo_key,parent_id,deferred_stuck,deferred_at,deferred_reason,deferred_items,deferred_until_event)
       VALUES (@id,@projectId,@title,@body,@columnKey,@position,@priority,@held,@deferred,@heldBy,@createdAt,@updatedAt,@repoKey,@parentId,@deferredStuck,@deferredAt,@deferredReason,@deferredItems,@deferredUntilEvent)`,
      // @decision e7dabf95 — STRIP (never reject) title/body here: many callers (e.g.
      // appendEscalationDetail) are non-retryable and return void; a reject would throw into them.
    ).run({ ...t, title: stripEscapeAndControlChars(t.title).text, body: stripEscapeAndControlChars(t.body).text, priority: t.priority ?? "p2", held: t.held ? 1 : 0, deferred: t.deferred ? 1 : 0, heldBy: t.heldBy ?? null, repoKey: t.repoKey ?? null, parentId: t.parentId ?? null, deferredStuck: t.deferredStuck ? 1 : 0, deferredAt: t.deferredAt ?? null, deferredReason: t.deferredReason ?? null, deferredItems: JSON.stringify(t.deferredItems ?? []), deferredUntilEvent: serializeDeferredUntilEvent(t.deferredUntilEvent) }); // defaults when an (untyped) caller omits them
    // Card 9623e943: record the created title's sticky card-policy matches (a later retitle cannot drop them).
    this.recordTitlePolicyMatches(t.id, t.projectId, stripEscapeAndControlChars(t.title).text);
    // Card 3df86c87: the deferredUntilTaskId alias is stored as flagged blocks edges, not the frozen column.
    const created = t.deferredUntilTaskId == null ? [] : Array.isArray(t.deferredUntilTaskId) ? t.deferredUntilTaskId : [t.deferredUntilTaskId];
    if (created.length > 0) this.setDeferralEdges(t.id, t.projectId, created);
  }
  // `heldBy` is a plain persist here, same as every other field — no set-vs-clear POLICY belongs in the DB
  // layer. That lives in the ONE agent-facing choke point both agent MCP surfaces share
  // (updateProjectTask, mcp/tasks.ts) plus the separate human-only REST route (gateway/server.ts), which
  // compute the correct heldBy server-side and pass it in the patch — this method just writes what it's given.
  // `repoKey` (multi-repo epic 49136451) is likewise a plain persist — the registry-membership CHECK
  // (unknown key = explicit error) lives at the same agent-facing choke point / REST route, not here.
  // `mergedSha`/`mergedRepoKey`/`mergedDate` (card 1eebc46a) are likewise a plain persist here — written
  // by finalizeMerge at merge-confirm time, where bumping `updatedAt` is CORRECT (the card genuinely just
  // moved to done). The drawer's lazy backfill (a pure GET-triggered cache-fill, not a real edit) must
  // NOT go through this method — see {@link backfillTaskMergedInfo} below, which writes the same three
  // columns WITHOUT touching `updatedAt`, so opening an old done card's drawer can never reorder the
  // owner's `byRecentlyDone`-sorted done lane (Code Review finding, card 1eebc46a).
  updateTask(id: string, patch: Partial<Pick<Task, "title" | "body" | "columnKey" | "position" | "priority" | "held" | "deferred" | "heldBy" | "heldRequestId" | "repoKey" | "mergedSha" | "mergedRepoKey" | "mergedDate" | "mergedVerification" | "deferredUntilTaskId" | "deferredStuck" | "deferredAt" | "deferredReason" | "deferredUntilEvent" | "parentId">>): void {
    const cur = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    if (!cur) return;
    const t = toTask(cur);
    // Card d0978321: `version` is a CONTENT counter, not a row counter — it advances only when this patch
    // actually touches title/body (see Task.version's own doc for why: bumping on every field-only move
    // would make a body-composer's baseVersion go stale from an unrelated column/priority/held/deferred
    // write, spuriously rejecting a healthy concurrent edit that never touched the prose at all). This is
    // the ONLY place `version` is ever written — BLIND (no CAS check here, mirrors upsertProjectMemory
    // staying blind while upsertProjectMemoryChecked below gates); every caller of this method (the
    // deferred-state write-through, the back-note append, the human REST route, ship-state writes, column
    // repair) still correctly bumps it when it happens to touch title/body, which is exactly what lets a
    // LATER stale agent write get caught by updateTaskChecked even though THIS write itself wasn't gated.
    const touchesContent = patch.title !== undefined || patch.body !== undefined;
    const next = { ...t, ...patch, updatedAt: new Date().toISOString(), version: touchesContent ? t.version + 1 : t.version };
    // @decision e7dabf95 — STRIP (never reject), same posture as insertTask above.
    if (patch.title !== undefined) next.title = stripEscapeAndControlChars(next.title).text;
    if (patch.body !== undefined) next.body = stripEscapeAndControlChars(next.body).text;
    // Card 9623e943: a title write can only ADD sticky card-policy matches — the OLD title's are recorded BEFORE the new title applies.
    if (patch.title !== undefined && next.title !== t.title) this.recordTitlePolicyMatches(id, t.projectId, t.title);
    this.db.prepare(
      "UPDATE tasks SET title=@title, body=@body, column_key=@columnKey, position=@position, priority=@priority, held=@held, deferred=@deferred, held_by=@heldBy, held_request_id=@heldRequestId, updated_at=@updatedAt, repo_key=@repoKey, merged_sha=@mergedSha, merged_repo_key=@mergedRepoKey, merged_date=@mergedDate, merged_verification=@mergedVerification, merged_stamp_source=@mergedStampSource, parent_id=@parentId, deferred_stuck=@deferredStuck, deferred_at=@deferredAt, deferred_reason=@deferredReason, deferred_until_event=@deferredUntilEvent, version=@version WHERE id=@id",
    ).run({ ...next,
      // Card f339cc44: WHERE binds the `id` ARGUMENT, never an `id` key a patch smuggled into `next`.
      id,
      held: next.held ? 1 : 0, deferred: next.deferred ? 1 : 0, heldBy: next.heldBy ?? null, heldRequestId: next.heldRequestId ?? null, repoKey: next.repoKey ?? null, mergedSha: next.mergedSha ?? null, mergedRepoKey: next.mergedRepoKey ?? null, mergedDate: next.mergedDate ?? null, mergedVerification: next.mergedVerification ?? null,
      // Card 494332aa: a patch that names mergedSha is a REAL landing write — it supersedes any read-time
      // (backfilled) stamp, so the provenance marker is cleared; any other patch carries it forward.
      mergedStampSource: patch.mergedSha !== undefined ? null : (t.mergedStampSource ?? null),
      // Card 3df86c87: `deferredUntilTaskId` is no longer a column write — see setDeferralEdges below (it
      // must only run when THIS patch names the field, since `next` merely carries `t`'s value forward).
      parentId: next.parentId ?? null, deferredStuck: next.deferredStuck ? 1 : 0, deferredAt: next.deferredAt ?? null, deferredReason: next.deferredReason ?? null,
      // Card 74716cfb: same unconditional-re-serialize reasoning as deferredUntilTaskId just above —
      // `next.deferredUntilEvent` carries the CURRENT value forward on any field-only patch that never
      // mentions this field at all, and better-sqlite3 cannot bind a raw JS object as a parameter.
      deferredUntilEvent: serializeDeferredUntilEvent(next.deferredUntilEvent) });
    // Card 55de3b68: the inbox row JOINs the card's lane + title — signal only on a real change.
    if (next.title !== t.title || next.columnKey !== t.columnKey) this.notifyQuestionsIfTaskReferenced(id);
    if (patch.deferredUntilTaskId !== undefined) {
      const ids = patch.deferredUntilTaskId == null ? [] : Array.isArray(patch.deferredUntilTaskId) ? patch.deferredUntilTaskId : [patch.deferredUntilTaskId];
      this.setDeferralEdges(id, t.projectId, ids);
    }
  }
  /** Optimistic-concurrency-guarded wrapper around {@link updateTask} — `version` bumps only on
   *  title/body writes, and only THIS wrapper gates on it, never a field-only move.
   *
   *  @decision d0978321 */
  updateTaskChecked(
    id: string,
    patch: Partial<Pick<Task, "title" | "body" | "columnKey" | "position" | "priority" | "held" | "deferred" | "heldBy" | "heldRequestId" | "repoKey" | "mergedSha" | "mergedRepoKey" | "mergedDate" | "mergedVerification" | "deferredUntilTaskId" | "deferredStuck" | "deferredAt" | "deferredReason" | "deferredUntilEvent" | "parentId">>,
    baseVersion: number | undefined,
  ): { ok: true; task: Task } | { ok: false; current: Task } | { ok: false; notFound: true } {
    const run = this.db.transaction((): { ok: true; task: Task } | { ok: false; current: Task } | { ok: false; notFound: true } => {
      const existing = this.getTask(id);
      if (!existing) return { ok: false, notFound: true };
      if (existing.version !== baseVersion) return { ok: false, current: existing };
      this.updateTask(id, patch);
      return { ok: true, task: this.getTask(id)! };
    });
    return run();
  }
  /**
   * Append a new outbound {@link DeferredItem} to a task's `deferredItems` array (card 0d4bc3f0) — the
   * ONE write path for a hand-off, so every stored entry is well-formed (fresh id/timestamps, `status:
   * "open"`) rather than a client-constructed array the caller could get wrong. Synchronous
   * read-mutate-write in one call, no `await` between the read and the write — nothing else can
   * interleave (better-sqlite3 + Node's single-threaded event loop give this the same atomicity
   * {@link updateTask}'s own blind read-then-write already relies on, without needing a transaction
   * wrapper). Bumps `updated_at` (a real content change) but deliberately NOT `version` — that CAS token
   * gates title/body only (see Task.version's own doc); a deferred-item append is a field-only change by
   * that same convention, so it must never spuriously invalidate someone else's in-flight title/body edit.
   * Returns the newly-created item, or `undefined` if the task doesn't exist (deleted concurrently).
   */
  appendDeferredItem(taskId: string, input: { text: string; toTaskId: string }): DeferredItem | undefined {
    const cur = this.db.prepare("SELECT deferred_items FROM tasks WHERE id = ?").get(taskId) as { deferred_items: string | null } | undefined;
    if (!cur) return undefined;
    let items: DeferredItem[];
    try { items = JSON.parse(cur.deferred_items || "[]") as DeferredItem[]; } catch { items = []; }
    const now = new Date().toISOString();
    const item: DeferredItem = { id: randomUUID(), text: input.text, toTaskId: input.toTaskId, status: "open", createdAt: now, updatedAt: now };
    items.push(item);
    this.db.prepare("UPDATE tasks SET deferred_items = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(items), now, taskId);
    return item;
  }
  /**
   * Flip ONE {@link DeferredItem}'s `status` on a task's `deferredItems` array (card 0d4bc3f0) — the
   * acknowledge/decline/reopen write, addressed by the item's own `id` (never an array index, which would
   * shift under a concurrent append). Same synchronous read-mutate-write atomicity as
   * {@link appendDeferredItem} — see its own doc. Returns the updated item, `{error}` if `itemId` doesn't
   * match any entry on this task, or `undefined` if the task itself doesn't exist.
   */
  setDeferredItemStatus(taskId: string, itemId: string, status: DeferredItemStatus): DeferredItem | { error: string } | undefined {
    const cur = this.db.prepare("SELECT deferred_items FROM tasks WHERE id = ?").get(taskId) as { deferred_items: string | null } | undefined;
    if (!cur) return undefined;
    let items: DeferredItem[];
    try { items = JSON.parse(cur.deferred_items || "[]") as DeferredItem[]; } catch { items = []; }
    const idx = items.findIndex((it) => it.id === itemId);
    if (idx === -1) return { error: `no deferred item "${itemId}" on task ${taskId}` };
    const now = new Date().toISOString();
    const updated: DeferredItem = { ...items[idx]!, status, updatedAt: now };
    items[idx] = updated;
    this.db.prepare("UPDATE tasks SET deferred_items = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(items), now, taskId);
    return updated;
  }
  /**
   * Write-through cache-fill for a task's ship-state (card 1eebc46a) — used ONLY by the drawer's lazy
   * backfill (`GET /api/tasks/:id`) for a card that merged before ship-state started being persisted at
   * merge time. Deliberately bypasses {@link updateTask} entirely (not a partial-patch-then-bump call) so
   * it can NEVER touch `updated_at`: a pure read (opening the drawer) must not visibly reorder the
   * `byRecentlyDone`-sorted done lane the owner's board polls every ~3s (Code Review finding — the
   * original implementation routed this through updateTask and bumped it, jumping an old done card to the
   * top of its lane the first time anyone opened it). A no-op on a missing row, same as updateTask.
   */
  setTaskMergedInfoNoTouch(id: string, info: { mergedSha: string | null; mergedRepoKey: string | null; mergedDate: string | null; mergedVerification: string | null; mergedStampSource: "backfill" | "backfill-verification" | null }): void {
    this.db.prepare(
      "UPDATE tasks SET merged_sha=@mergedSha, merged_repo_key=@mergedRepoKey, merged_date=@mergedDate, merged_verification=@mergedVerification, merged_stamp_source=@mergedStampSource WHERE id=@id",
    ).run({ id, mergedSha: info.mergedSha, mergedRepoKey: info.mergedRepoKey, mergedDate: info.mergedDate, mergedVerification: info.mergedVerification, mergedStampSource: info.mergedStampSource });
  }
  /** Reassign a card to a DIFFERENT project's board — the one write `updateTask` never performs (it has
   *  no `projectId` in its patch type). Single atomic transaction: the task's project_id + column_key +
   *  position move together with its connected `questions` rows' project_id (card e7591ed2 — a relocated
   *  card's connected decision-inbox Requests now follow it; `listQuestionsForTask` filters on BOTH
   *  project_id AND task_id, so a stale project_id would silently detach them from the card's new home),
   *  so a card and its requests can never be observably split across projects mid-write. Matches the same
   *  legacy 8-char id-prefix `task_id` linkage `listQuestionsForTask` tolerates (see its doc), so a
   *  question created before commit a3f1319f re-homes right alongside a full-id one. `board_relocate`'s
   *  backing op (`relocateProjectTask`, mcp/tasks.ts) is the only caller — it resolves the destination
   *  column + fresh position before calling this. Also RESETS `repo_key` to NULL (multi-repo epic
   *  49136451): a registry key is scoped to ONE project's `repos`, so carrying it across a relocate would
   *  either dangle (no such key in the destination) or, worse, silently coincide with a DIFFERENT repo
   *  that happens to share the same key on the destination board — a relocated card always lands back on
   *  its new project's primary repo instead. */
  relocateTask(id: string, patch: { projectId: string; columnKey: string; position: number }): void {
    this.db.transaction(() => {
      this.db.prepare(
        "UPDATE tasks SET project_id=@projectId, column_key=@columnKey, position=@position, updated_at=@updatedAt, repo_key=NULL, parent_id=NULL WHERE id=@id",
      ).run({ id, projectId: patch.projectId, columnKey: patch.columnKey, position: patch.position, updatedAt: new Date().toISOString() });
      // Card 3df86c87: relations are same-project only — the moved card's children and every non-alias
      // edge are detached; gates_deferral (alias) edges stay (a cross-project blocker reads deferredStuck, as before).
      this.db.prepare("UPDATE tasks SET parent_id = NULL WHERE parent_id = ?").run(id);
      this.db.prepare("UPDATE task_relations SET declared = 0 WHERE (from_task_id = ? OR to_task_id = ?) AND gates_deferral = 1").run(id, id); // a cross-project edge can only be an alias edge
      this.db.prepare("DELETE FROM task_relations WHERE (from_task_id = ? OR to_task_id = ?) AND gates_deferral = 0").run(id, id);
      // A flagged edge's project_id is ALWAYS its TARGET card's project (the deferred card's board — that is
      // what listTasks(project) reads, and what deleteProject(project) deletes). So the moved card's own
      // deferral edges (to = id) follow it; edges where it is only the BLOCKER (from = id) stay with the
      // dependent's project, and read deferredStuck there (cross-project blocker), exactly as before.
      this.db.prepare("UPDATE task_relations SET project_id = ? WHERE to_task_id = ? AND type = 'blocks' AND gates_deferral = 1").run(patch.projectId, id);
      if (this.db.prepare(
        "UPDATE questions SET project_id=? WHERE task_id = ? OR (length(task_id) = 8 AND ? LIKE task_id || '-%')",
      ).run(patch.projectId, id, id).changes > 0) this.notifyQuestionsChanged();
      // Card f330faee: sticky card-policy matches are project-scoped (card_policy_matches_v2), so the source
      // project's rows stay behind under the source key (a later move back restores them) and are never read
      // against the destination. Record the destination's own selector matches for the card's CURRENT title here,
      // in the same transaction, so no relocate can land without it.
      const moved = this.db.prepare("SELECT title FROM tasks WHERE id = ?").get(id) as Row | undefined;
      if (moved) this.recordTitlePolicyMatches(id, patch.projectId, moved.title as string);
    })();
  }
  /** PERMANENTLY delete a task card. Idempotent on a missing id (DELETE … WHERE matches nothing). HUMAN-only
   * (no MCP path) — an agent can only move a card to done; the REST route enforces the live-session guard. */
  deleteTask(id: string): void {
    // Card 3df86c87: children become top-level, the card's relation edges go with it — EXCEPT a
    // gates_deferral edge whose BLOCKER is this card, kept dangling so the deferred card still reads
    // deferredStuck (docs/decisions/793ac76d: a deleted blocker degrades to "stays deferred", visibly).
    this.db.transaction(() => {
      this.db.prepare("UPDATE tasks SET parent_id = NULL WHERE parent_id = ?").run(id);
      this.db.prepare("UPDATE task_relations SET declared = 0 WHERE from_task_id = ? AND gates_deferral = 1").run(id);
      this.db.prepare("DELETE FROM task_relations WHERE to_task_id = ? OR (from_task_id = ? AND gates_deferral = 0)").run(id, id);
      this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
      this.notifyQuestionsIfTaskReferenced(id); // the row's joined lane/title go null
    })();
  }
  // --- task relations (card 3df86c87; docs/decisions/3df86c87-*.md) ---
  /** taskId → ordered blocker ids of its gates_deferral edges, for one project (one query, no N+1). */
  private loadDeferralIds(projectId: string): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const rows = this.db.prepare(
      "SELECT from_task_id, to_task_id FROM task_relations WHERE project_id = ? AND type = 'blocks' AND gates_deferral = 1 ORDER BY created_at, rowid",
    ).all(projectId) as Row[];
    for (const r of rows) {
      const k = r.to_task_id as string;
      const list = out.get(k);
      if (list) list.push(r.from_task_id as string); else out.set(k, [r.from_task_id as string]);
    }
    return out;
  }
  private deferralBlockerIds(taskId: string): string[] {
    return (this.db.prepare(
      "SELECT from_task_id FROM task_relations WHERE to_task_id = ? AND type = 'blocks' AND gates_deferral = 1 ORDER BY created_at, rowid",
    ).all(taskId) as Row[]).map((r) => r.from_task_id as string);
  }
  /** REPLACE the `gates_deferral` bit of every blocks edge into `taskId` (the deferredUntilTaskId alias). Only
   *  that bit is touched: an edge the user also DECLARED keeps existing when the alias drops it, and an edge
   *  nothing declared is deleted with the alias (explicit clear — no history). */
  private setDeferralEdges(taskId: string, projectId: string, blockerIds: string[]): void {
    const want = [...new Set(blockerIds.filter((x) => typeof x === "string" && x.length > 0 && x !== taskId))];
    this.applyBlocksPatch(projectId, { taskId, deferral: want });
  }
  /**
   * The writer of blocks-edge bits for every USER-level write (card 3df86c87 review 8d5f73bd): reads every blocks edge touching
   * `patch.taskId`, computes the post-patch state with the SAME pure function the planner's cycle check uses
   * (tasks/edge-state.ts `edgesAfterPatch`), and writes exactly that diff. `projectId` is the TARGET card's
   * project (a new edge's project_id).
   *
   * NOT the only code that touches task_relations bits: five raw-SQL sites act on a whole edge SET rather than
   * a patch, and each is a bulk lifecycle operation that keeps the table's CHECK (declared OR gates OR released)
   * true by construction: (1) the boot backfill INSERT (declared=0, gates=1), (2) releaseDeferralEdges (gates→0,
   * released iff nothing declared), (3) relocateTask (clears declared on alias edges, deletes the rest, re-homes
   * project_id), (4) deleteTask (same shape for the deleted blocker/target), (5) deleteProject (deletes by project).
   */
  applyBlocksPatch(projectId: string, patch: EdgePatch): void {
    this.db.transaction(() => {
      const rows = this.db.prepare(
        "SELECT from_task_id, to_task_id, declared, gates_deferral, released FROM task_relations WHERE type = 'blocks' AND (from_task_id = ? OR to_task_id = ?)",
      ).all(patch.taskId, patch.taskId) as Row[];
      const before: EdgeBits[] = rows.map((r) => ({
        from: r.from_task_id as string, to: r.to_task_id as string,
        declared: (r.declared as number) === 1, gates: (r.gates_deferral as number) === 1, released: (r.released as number) === 1,
      }));
      const after = edgesAfterPatch(before, patch);
      const keyOf = (e: { from: string; to: string }) => `${e.from}\u0000${e.to}`;
      const afterKeys = new Set(after.map(keyOf));
      const beforeKeys = new Set(before.map(keyOf));
      for (const gone of before.filter((e) => !afterKeys.has(keyOf(e)))) {
        this.db.prepare("DELETE FROM task_relations WHERE from_task_id = ? AND to_task_id = ? AND type = 'blocks'").run(gone.from, gone.to);
      }
      const now = new Date().toISOString();
      for (const e of after) {
        if (beforeKeys.has(keyOf(e))) {
          this.db.prepare("UPDATE task_relations SET declared = ?, gates_deferral = ?, released = ? WHERE from_task_id = ? AND to_task_id = ? AND type = 'blocks'")
            .run(e.declared ? 1 : 0, e.gates ? 1 : 0, e.released ? 1 : 0, e.from, e.to);
        } else {
          this.db.prepare("INSERT INTO task_relations (id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at) VALUES (?, ?, ?, ?, 'blocks', ?, ?, ?, ?)")
            .run(randomUUID(), projectId, e.from, e.to, e.declared ? 1 : 0, e.gates ? 1 : 0, e.released ? 1 : 0, now);
        }
      }
    })();
  }
  /** Auto-release: clear the `gates_deferral` bit of every alias edge into `taskId`. An edge the user ALSO
   *  declared stays a live declared dependency; one nothing declared is KEPT as `released` history (display-only,
   *  never counted as a live dependency by ready/the roll-up/the cycle graph). */
  releaseDeferralEdges(taskId: string): void {
    this.db.prepare(
      "UPDATE task_relations SET released = CASE WHEN declared = 0 THEN 1 ELSE 0 END, gates_deferral = 0 WHERE to_task_id = ? AND type = 'blocks' AND gates_deferral = 1",
    ).run(taskId);
  }
  /** Every relation edge in a project (one query) — the read side of tasks/relations.ts. */
  listRelations(projectId: string): TaskRelationRow[] {
    return (this.db.prepare("SELECT id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at FROM task_relations WHERE project_id = ? ORDER BY created_at, rowid")
      .all(projectId) as Row[]).map(toRelationRow);
  }
  /**
   * Every `blocks` row the cycle planner needs, REGARDLESS of project_id (card 5e05a4c6): all rows reachable
   * FORWARD (blocker → blocked) from `seeds`, plus every row touching `taskId` (so the patch can replace the
   * bits it owns). A flagged deferral edge keeps the DEPENDENT's project_id, so after cross-project relocations
   * a chain can span projects; a project-scoped read (listRelations) would hide half of it. A cycle through a
   * card must pass through one of its out-neighbours, so forward reachability from the seeds is sufficient.
   */
  listBlocksReachableFrom(seeds: string[], taskId?: string): TaskRelationRow[] {
    return (this.db.prepare(
      `WITH RECURSIVE r(id) AS (
         SELECT value FROM json_each(?)
         UNION
         SELECT e.to_task_id FROM task_relations e JOIN r ON e.from_task_id = r.id WHERE e.type = 'blocks'
       )
       SELECT id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at
       FROM task_relations
       WHERE type = 'blocks' AND (from_task_id IN (SELECT id FROM r) OR to_task_id = ? OR from_task_id = ?)
       ORDER BY created_at, rowid`,
    ).all(JSON.stringify(seeds), taskId ?? "", taskId ?? "") as Row[]).map(toRelationRow);
  }
  /** Idempotent insert of a NON-blocks edge (related / discovered-from); blocks edges are written only through
   *  {@link applyBlocksPatch}. Returns whether a row was inserted. */
  insertRelation(projectId: string, fromTaskId: string, toTaskId: string, type: Exclude<TaskRelationType, "blocks">): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO task_relations (id, project_id, from_task_id, to_task_id, type, declared, gates_deferral, released, created_at) VALUES (?, ?, ?, ?, ?, 1, 0, 0, ?)")
      .run(randomUUID(), projectId, fromTaskId, toTaskId, type, new Date().toISOString()).changes > 0;
  }
  /** Delete ONE non-blocks edge. */
  deleteRelation(fromTaskId: string, toTaskId: string, type: Exclude<TaskRelationType, "blocks">): boolean {
    return this.db.prepare("DELETE FROM task_relations WHERE from_task_id = ? AND to_task_id = ? AND type = ?")
      .run(fromTaskId, toTaskId, type).changes > 0;
  }
  /**
   * Run `fn` in ONE transaction (structure writes touch tasks + task_relations together). Every
   * `appendEvent` call `fn` makes (directly or transitively) queues its listener notification instead of
   * firing immediately (see appendEvent's own doc) — this is what flushes that queue, once, only after
   * the OUTERMOST (non-nested) call's own real commit, and drops it entirely if `fn` throws.
   * @decision 87b1c8a1 — every call snapshots the queue length on entry, truncating back to it on ITS
   * OWN throw, so a caught nested throw (nesting already exists — `setup.ts`'s `project_update` wraps
   * `updateProject`) never lets that nested call's rolled-back notifications reach the outer flush.
   */
  runInTransaction<T>(fn: () => T): T {
    const nested = this.db.inTransaction;
    // @decision 87b1c8a1 — runtime tripwire: a non-empty queue at a FRESH outermost entry means some
    // EARLIER raw db.transaction(...) call already leaked a notification that no runInTransaction call
    // ever flushed/truncated — log loudly, never throw (diagnostic backstop, not a correctness gate).
    if (!nested && this.pendingEventNotifications.length > 0) {
      console.warn(
        `[db] runInTransaction: entering a fresh outermost transaction with ${this.pendingEventNotifications.length} ` +
        "already-pending event notification(s) — an earlier raw db.transaction(...) call likely bypassed this " +
        "method's own flush/truncate discipline (see docs/decisions/87b1c8a1-defer-pin-events-until-commit.md)",
      );
    }
    const snapshotLen = this.pendingEventNotifications.length;
    const questionsPendingSnapshot = this.questionsChangePendingInTx;
    this.runTxDepth++;
    try {
      const result = this.db.transaction(fn)();
      if (!nested) this.flushPendingEventNotifications();
      return result;
    } catch (e) {
      this.pendingEventNotifications.length = snapshotLen;
      this.questionsChangePendingInTx = questionsPendingSnapshot; // card 55de3b68: a rolled-back runInTransaction write signals nothing (raw db.transaction callers may over-signal)
      throw e;
    } finally {
      this.runTxDepth--;
      // Outermost exit on the success path releases the parked signal (microtask => after any enclosing raw tx).
      if (this.runTxDepth === 0 && this.questionsChangePendingInTx) {
        this.questionsChangePendingInTx = false;
        this.scheduleQuestionsChange();
      }
    }
  }
  /** Set a card's parent (null clears). Validation lives in tasks/relations.ts; this is a plain persist that
   *  deliberately does NOT bump updatedAt/version (a structure edit is not a title/body edit). */
  setTaskParent(taskId: string, parentId: string | null): void {
    this.db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(parentId, taskId);
  }
  /** Count of sessions still in processState 'live' bound to a task — the task-delete guard ("don't delete a
   * card out from under a running worker"), mirroring countLiveSessionsForAgent/InProject. */
  countLiveSessionsForTask(id: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE task_id = ? AND process_state = 'live'").get(id) as { c: number }).c;
  }
  /** The id of a session still in processState 'live' bound to this task, if any — the BOARD-WIDE
   * live-worker-on-task guard for worker_spawn (a SIBLING manager's worker on the same task must be visible,
   * so this is deliberately NOT manager-scoped like listWorkers). Returns undefined when no live session
   * holds the task — the legitimate re-spawn-after-rejected-merge case (the prior worker is DEAD, not live). */
  liveSessionIdForTask(id: string): string | undefined {
    const r = this.db.prepare("SELECT id FROM sessions WHERE task_id = ? AND process_state = 'live' ORDER BY created_at LIMIT 1").get(id) as { id: string } | undefined;
    return r?.id;
  }
  /** ALL sessions still in processState 'live' bound to this task — the sibling-retirement sweep set used by
   * confirmWorkerMerge/recycleWorker to graceful-stop any live session OTHER than the one being merged/recycled
   * BEFORE the shared worktree is deleted, so no zombie is left bound to a removed cwd (incident 35fc823f). The
   * single-id {@link liveSessionIdForTask} returns only the first; this returns the whole set. */
  listLiveSessionsForTask(id: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE task_id = ? AND process_state = 'live' ORDER BY created_at")
      .all(id) as Row[]).map(toSession);
  }
  /**
   * EVERY session ever bound to this task that was handed a worktree — regardless of `process_state`.
   * Multi-repo epic (49136451) phase 2, Major 1 fix: unlike {@link listLiveSessionsForTask}, this is
   * deliberately NOT live-only — a rejected merge or a `worker_stop` RETAINS the worktree + branch (by
   * design, so the manager can recover/re-task), so an `exited` session can still be physically rooted in
   * its stamped repo. `checkTaskRepoKeyRebind` (projects/rebind.ts) uses this set to check whether any of
   * them still holds a worktree on disk or an undeleted branch before allowing a `task.repoKey` retarget.
   */
  listWorktreeSessionsForTask(id: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE task_id = ? AND worktree_path IS NOT NULL ORDER BY created_at")
      .all(id) as Row[]).map(toSession);
  }
  /**
   * Card e55371c1 — every OTHER session (any `process_state`, any manager/project, `id` excluded) whose
   * `worktree_path` is EXACTLY `worktreePath`. The path-keyed aliasing signal `worker_list`/`worker_status`
   * project as `worktreePathAliases`: it exists because `gen`/`recycledFrom` track RECYCLE CHAINS ONLY and
   * give NO evidence about worktree-path sharing — `branch`/`worktreePath` are both a pure function of
   * `taskId` (`taskKey`, git/worktrees.ts), so a plain re-spawn after a rejected merge lands a SECOND
   * `gen:0`/`recycledFrom:null` row on the SAME path with no recycle involved at all. An EXACT string
   * match, deliberately not a `task_id` lookup ({@link listWorktreeSessionsForTask} above) — two sessions
   * on the SAME task but a DIFFERENT `repoKey` get DIFFERENT `worktree_path` strings (the multi-repo axis,
   * same doc) and must NOT be counted as aliased; matching on the resolved path, not the task, is what
   * keeps that case out.
   */
  listSessionsAtWorktreePath(worktreePath: string, excludeSessionId: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE worktree_path = ? AND id != ?")
      .all(worktreePath, excludeSessionId) as Row[]).map(toSession);
  }

  /**
   * Atomic safe board-column layout change (task B). In ONE transaction: (1) apply the planned card
   * re-keys (renames old→new, removed-column cards → defaultLandingKey) IN ORDER; (2) sweep ANY remaining
   * card whose column_key is not in the new layout to defaultLandingKey — the unconditional backstop that
   * upholds the HARD INVARIANT (no task references a non-existent column), covering even a pre-existing
   * orphan the planner couldn't see; (3) persist the new columns onto the project's config override,
   * preserving every other config field; (4) ASSERT zero orphans remain or throw to roll the whole thing
   * back. The plan is computed by planColumnLayout (pure); this method only executes it transactionally.
   *
   * Pass `columns` (the final KanbanColumn[]), `rekeys` (ordered from→to), and `defaultLandingKey` (the
   * sweep target — must be one of `columns`' keys). Throws on an unknown project or a post-apply orphan.
   */
  applyBoardColumnLayout(
    projectId: string,
    columns: KanbanColumn[],
    rekeys: { from: string; to: string }[],
    defaultLandingKey: string,
  ): void {
    const project = this.getProject(projectId);
    if (!project) throw new Error("project not found");
    const validKeys = columns.map((c) => c.key);
    if (!validKeys.includes(defaultLandingKey)) throw new Error("defaultLandingKey must be one of the new columns");
    const placeholders = validKeys.map(() => "?").join(",");
    this.db.transaction(() => {
      const now = new Date().toISOString();
      for (const { from, to } of rekeys) {
        this.db.prepare("UPDATE tasks SET column_key = ?, updated_at = ? WHERE project_id = ? AND column_key = ?")
          .run(to, now, projectId, from);
      }
      // Backstop sweep: any card still on a key not in the new layout (incl. a pre-existing orphan) → landing.
      this.db.prepare(`UPDATE tasks SET column_key = ?, updated_at = ? WHERE project_id = ? AND column_key NOT IN (${placeholders})`)
        .run(defaultLandingKey, now, projectId, ...validKeys);
      // Card 55de3b68: cards were re-laned in bulk — signal if any question in this project references a card.
      this.notifyQuestionsIfProjectHasQuestions(projectId);
      // Persist the layout, preserving every other config field.
      this.db.prepare("UPDATE projects SET config_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...project.config, kanbanColumns: columns }), projectId);
      // Invariant assertion (belt-and-suspenders): a non-empty orphan count rolls the transaction back.
      const orphans = (this.db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE project_id = ? AND column_key NOT IN (${placeholders})`)
        .get(projectId, ...validKeys) as { c: number }).c;
      if (orphans > 0) throw new Error(`column layout would orphan ${orphans} task(s) — aborted`);
    })();
  }

  // --- project memory (card 2fd9abf9: project-scoped SHARED agent memory, FTS5-retrieved at kickoff) ---

  /** UPSERT by `(projectId, key)` — a second write to the same key overwrites in place (title/text/pinned/
   *  tags/updated_at + a `version` bump), never a duplicate row; `id`/`created_at`/`lastRetrievedAt`/
   *  `retrievalCount` are preserved across an update (the INSERT's values for those only apply on a true
   *  first write — the ON CONFLICT branch never references them). `version = version + 1` is an ATOMIC
   *  SQL increment (not a JS read-then-write), so it can never skip or double-count even under whatever
   *  concurrency a future caller might add. Runs the bounded-store eviction sweep afterward (owner
   *  decision #2) so the store never grows past `maxNotes` unpinned rows. BLIND — no concurrency guard;
   *  used as-is only by the e2e test-seed route (gateway/server.ts), which has no reader to race against.
   *  The agent-facing memory_write path goes through {@link upsertProjectMemoryChecked} instead.
   *
   * @decision ea5fb00a — control-char rejection lives HERE, the one store boundary both callers share,
   * never in either caller alone where a future writer could skip it. See its own record.
   */
  upsertProjectMemory(
    projectId: string,
    input: { key: string; title?: string; text: string; pinned?: boolean; tags?: string[]; requestIds?: string[]; triggerGlob?: string; expiresAt?: string },
    maxNotes: number,
    writer?: ProjectMemoryWriter | null,
  ): ProjectMemoryEntry | ProjectMemoryControlCharRejection {
    const rejection = findProjectMemoryControlCharRejection(input);
    if (rejection) return rejection;
    const now = new Date().toISOString();
    // PATCH semantics on update (card 249004c3, extended to requestIds by card e6d270b3, triggerGlob by
    // card aeec1880, expiresAt by card 57a91801): title/pinned/tags/requestIds/triggerGlob/expiresAt each
    // bind as SQL NULL when the caller omits them, and COALESCE against the pre-existing row's own column
    // in the ON CONFLICT branch — an omitted field survives an update untouched instead of resetting to a
    // default. A brand-new row has no existing value to fall back to, so the INSERT branch's COALESCE
    // lands on the same "" / false / [] defaults the old unconditional bind used — the create path is
    // byte-identical either way. requestIds has no such default to coalesce to on INSERT (NULL — "links
    // nothing" — IS its correct create-time default), so it binds directly rather than via COALESCE
    // there. An EXPLICIT clear (pinned:false, tags:[], requestIds:[], title:"", triggerGlob:"", or
    // expiresAt:"") still binds a concrete non-null value, so COALESCE takes it as-is on UPDATE — the
    // escape hatch stays reachable. `triggerGlob`/`expiresAt` mirror `title`'s exact binding shape
    // (`?? null`, not a ternary/JSON.stringify) since all three are plain nullable-in-JS/empty-string-in-
    // SQL text fields with the identical "" ⇒ unset convention.
    this.db.prepare(
      `INSERT INTO project_memory (id, project_id, key, title, text, pinned, tags, request_ids, trigger_glob, expires_at, created_at, updated_at, last_retrieved_at, retrieval_count, version, last_writer_session_id, last_writer_role, last_writer_agent)
       VALUES (@id, @projectId, @key, COALESCE(@title, ''), @text, COALESCE(@pinned, 0), COALESCE(@tags, '[]'), @requestIds, COALESCE(@triggerGlob, ''), COALESCE(@expiresAt, ''), @now, @now, NULL, 0, 1, @writerSessionId, @writerRole, @writerAgent)
       ON CONFLICT(project_id, key) DO UPDATE SET
         title = COALESCE(@title, title), text = @text,
         pinned = COALESCE(@pinned, pinned), tags = COALESCE(@tags, tags),
         request_ids = COALESCE(@requestIds, request_ids),
         trigger_glob = COALESCE(@triggerGlob, trigger_glob),
         expires_at = COALESCE(@expiresAt, expires_at),
         updated_at = @now, version = version + 1,
         last_writer_session_id = @writerSessionId, last_writer_role = @writerRole, last_writer_agent = @writerAgent`,
    ).run({
      // Writer is overwritten on EVERY update (a write with no resolvable writer reads back "unknown",
      // never the previous writer's identity carried over onto text they did not write).
      writerSessionId: writer?.sessionId ?? null, writerRole: writer?.role ?? null, writerAgent: writer?.agentName ?? null,
      id: randomUUID(),
      projectId,
      key: input.key,
      title: input.title ?? null,
      text: input.text,
      pinned: input.pinned === undefined ? null : (input.pinned ? 1 : 0),
      tags: input.tags === undefined ? null : JSON.stringify(input.tags),
      requestIds: input.requestIds === undefined ? null : JSON.stringify(input.requestIds),
      triggerGlob: input.triggerGlob ?? null,
      expiresAt: input.expiresAt ?? null,
      now,
    });
    // Card 2bc735d3: exclude the row just written from eviction candidates — otherwise a brand-new row
    // (last_retrieved_at NULL, the most-evictable class) can be the very row the sweep below deletes,
    // and the read-back two lines down would silently return undefined for a write that just committed.
    // Cap semantics are unaffected: `over` is computed from the POST-write unpinned count, so excluding
    // this one key from the candidate set still leaves exactly `over` other rows to satisfy it (over is
    // always <= count-of-other-unpinned-rows here, since maxNotes >= 1 whenever eviction runs at all).
    this.evictProjectMemoryOverCap(projectId, maxNotes, input.key);
    const written = this.getProjectMemoryByKey(projectId, input.key);
    if (!written) {
      // Should be unreachable given the exclusion above — the only remaining way to get here is a
      // concurrent delete of this exact key landing between the INSERT and this read-back (this method
      // is explicitly BLIND/no-concurrency-guard, see the doc comment above). Fail loudly and legibly
      // instead of the `undefined.tags` crash this used to produce two layers up in mcp/memory.ts.
      throw new Error(`upsertProjectMemory: row for key "${input.key}" (project ${projectId}) vanished immediately after write`);
    }
    return written;
  }
  /**
   * Optimistic-concurrency-guarded upsert — the memory_write MCP tool's write path.
   *
   * @decision a5f98bb4
   *
   * Compare-and-sets against the existing row's monotonic `version`, never `updatedAt` (see the decision
   * record for why a timestamp is not a safe CAS token here). `baseVersion` is the `version` the caller
   * last read for this key (via memory_read/memory_list/a prior memory_write response):
   *   - key doesn't exist yet AND `baseVersion` is `undefined` → plain insert (starts at version 1);
   *     `baseVersion` is irrelevant (nothing to race against on a brand-new key).
   *   - key doesn't exist yet AND `baseVersion` IS set → REJECTED: returns `{ok:false, notFound:true}`.
   *     Card 42e9caf9: a caller only ever sends a `baseVersion` after reading an existing row, so this
   *     means the key was DELETED (e.g. `memory_forget`) since that read — without this check the
   *     `existing && …` test below short-circuits false (nothing to compare against) and falls through
   *     to a plain insert, silently RESURRECTING the deleted key as a new version-1 row instead of
   *     surfacing the deletion as a conflict.
   *   - key exists and `baseVersion` is `undefined` OR doesn't equal the row's current `version` →
   *     REJECTED: returns `{ok:false, current}` (the row as it stands right now) instead of writing, so
   *     the caller can reconcile/merge and retry with the fresh version.
   *   - key exists and `baseVersion` equals the current version → proceeds exactly like the old upsert.
   * Wrapped in one `db.transaction()` so the read-current + conditional-write stays atomic even though
   * Node + better-sqlite3 are already single-threaded/synchronous within this call.
   *
   * A third outcome (card ea5fb00a) — `{ok:false, rejected:true, ...}` — surfaces a control-char
   * rejection from `upsertProjectMemory` unchanged; distinguished from the version-conflict outcome by
   * the `rejected` discriminant (the conflict shape carries `current` instead).
   */
  upsertProjectMemoryChecked(
    projectId: string,
    input: { key: string; title?: string; text: string; pinned?: boolean; tags?: string[]; requestIds?: string[]; triggerGlob?: string; expiresAt?: string },
    maxNotes: number,
    baseVersion: number | undefined,
    writer?: ProjectMemoryWriter | null,
  ): { ok: true; entry: ProjectMemoryEntry } | { ok: false; current: ProjectMemoryEntry } | { ok: false; notFound: true } | ({ ok: false } & ProjectMemoryControlCharRejection) {
    const run = this.db.transaction((): { ok: true; entry: ProjectMemoryEntry } | { ok: false; current: ProjectMemoryEntry } | { ok: false; notFound: true } | ({ ok: false } & ProjectMemoryControlCharRejection) => {
      const existing = this.getProjectMemoryByKey(projectId, input.key);
      if (!existing && baseVersion !== undefined) {
        return { ok: false, notFound: true };
      }
      if (existing && existing.version !== baseVersion) {
        return { ok: false, current: existing };
      }
      const result = this.upsertProjectMemory(projectId, input, maxNotes, writer);
      if ("rejected" in result) return { ok: false, ...result };
      // Card 5ccc2462: append-only history row, written in this SAME transaction, ONLY when `text`
      // actually changed — `existing` is undefined on a brand-new key (nothing prior to record), and a
      // metadata-only patch leaves `input.text` equal to `existing.text` (writeProjectMemory resolves an
      // omitted `text` to the existing row's own stored body before calling this method), so comparing
      // the two strings here — never whether the caller's `input` happened to include a `text` field —
      // is what correctly distinguishes a real edit from a metadata-only touch.
      if (existing && existing.text !== input.text) {
        this.recordProjectMemoryHistory(projectId, result.id, input.key, result.version, existing.text, input.text, writer ?? null);
        this.pruneProjectMemoryHistoryOverCap(projectId, input.key);
      }
      return { ok: true, entry: result };
    });
    return run();
  }
  /** Append-only history write (card 5ccc2462) — called ONLY from inside {@link upsertProjectMemoryChecked}'s
   *  own transaction, and only when `text` genuinely changed; see the `project_memory_history` CREATE
   *  TABLE's own doc comment for why this is keyed by `key` rather than a live FK to `memoryId`. */
  private recordProjectMemoryHistory(
    projectId: string, memoryId: string, key: string, version: number, oldText: string, newText: string,
    writer: ProjectMemoryWriter | null,
  ): void {
    this.db.prepare(
      `INSERT INTO project_memory_history (id, project_id, memory_id, key, version, old_text, new_text, updated_at, writer_session_id, writer_role, writer_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(randomUUID(), projectId, memoryId, key, version, oldText, newText, new Date().toISOString(),
      writer?.sessionId ?? null, writer?.role ?? null, writer?.agentName ?? null);
  }
  /** Bounded-store backstop for `project_memory_history` (card 5ccc2462 round 2) — each row stores BOTH
   *  old AND new text, so an unbounded append-only log would grow twice as fast as the note itself; this
   *  keeps only the newest {@link PROJECT_MEMORY_HISTORY_MAX_ROWS_PER_KEY} rows per (project_id, key),
   *  pruning the OLDEST rows first (by `version`, which is monotonic and collision-free within one key's
   *  unbroken lineage — unlike `updated_at`, which can collide at millisecond resolution). Called ONLY
   *  from inside {@link upsertProjectMemoryChecked}'s own transaction, immediately after the insert above,
   *  so a row is never visible even momentarily past the cap. Mirrors {@link evictProjectMemoryOverCap}'s
   *  own count-then-delete-the-overflow shape. */
  private pruneProjectMemoryHistoryOverCap(projectId: string, key: string): void {
    const { c } = this.db.prepare(
      "SELECT COUNT(*) AS c FROM project_memory_history WHERE project_id = ? AND key = ?",
    ).get(projectId, key) as { c: number };
    const over = c - PROJECT_MEMORY_HISTORY_MAX_ROWS_PER_KEY;
    if (over <= 0) return;
    this.db.prepare(
      `DELETE FROM project_memory_history WHERE id IN (
         SELECT id FROM project_memory_history WHERE project_id = ? AND key = ? ORDER BY version ASC LIMIT ?
       )`,
    ).run(projectId, key, over);
  }
  /** Read-only (card 5ccc2462): this key's append-only prior-text history, newest-first, capped at
   *  `limit` — and, independently, at {@link PROJECT_MEMORY_HISTORY_MAX_ROWS_PER_KEY} rows total per key
   *  (see {@link pruneProjectMemoryHistoryOverCap}). `memory_forget` deletes this key's history entirely
   *  (see `deleteProjectMemory`'s own doc comment) — a fresh `memory_write` under the same key afterward
   *  starts a brand-new lineage, it does not resume the deleted one. */
  getProjectMemoryHistory(projectId: string, key: string, limit = 50): ProjectMemoryHistoryEntry[] {
    return (this.db.prepare(
      `SELECT * FROM project_memory_history WHERE project_id = ? AND key = ? ORDER BY updated_at DESC, version DESC LIMIT ?`,
    ).all(projectId, key, limit) as Row[]).map(toProjectMemoryHistoryEntry);
  }
  getProjectMemoryByKey(projectId: string, key: string): ProjectMemoryEntry | undefined {
    const r = this.db.prepare("SELECT * FROM project_memory WHERE project_id = ? AND key = ?").get(projectId, key) as Row | undefined;
    return r ? toProjectMemoryEntry(r) : undefined;
  }
  listProjectMemory(projectId: string): ProjectMemoryEntry[] {
    return (this.db.prepare("SELECT * FROM project_memory WHERE project_id = ? ORDER BY pinned DESC, updated_at DESC")
      .all(projectId) as Row[]).map(toProjectMemoryEntry);
  }
  /** Card 1c9dcb24 — a KEY-ONLY listing for outbound `[[wikilink]]` resolution (does this project's store
   *  actually have a note under this key), so an on-demand single-note read (`memory_read`) doesn't have
   *  to pull every note's full `text`/history columns just to build the existence check. Deliberately
   *  UNFILTERED by expiry/pinned — an expired or unpinned note still genuinely EXISTS (card 57a91801:
   *  expiry gates kickoff delivery, never existence), so a link to one is a resolved link, not a broken
   *  one; order is irrelevant, this is consumed only as a Set. */
  listProjectMemoryKeys(projectId: string): string[] {
    return (this.db.prepare("SELECT key FROM project_memory WHERE project_id = ?")
      .all(projectId) as { key: string }[]).map((r) => r.key);
  }
  /** Explicit curation (`memory_forget`). Idempotent on a missing key. Returns whether a row was deleted.
   *  Card 5ccc2462 round 2 (reversing round 1): ALSO deletes this key's `project_memory_history` rows, in
   *  the SAME transaction as the live-row delete — "forget" must mean forget. A forgotten note can have
   *  held a pasted secret or a wrong personal detail; leaving every prior version of its text readable
   *  via `getProjectMemoryHistory`/`memory_history` with no purge path at all would make this tool a lie.
   *  Accepted cost: a later `memory_write` under the same key starts a BRAND-NEW lineage — it does NOT
   *  resume the deleted one — since there is nothing left to resume. */
  deleteProjectMemory(projectId: string, key: string): boolean {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM project_memory_history WHERE project_id = ? AND key = ?").run(projectId, key);
      return this.db.prepare("DELETE FROM project_memory WHERE project_id = ? AND key = ?").run(projectId, key).changes > 0;
    })();
  }
  /** Always-injected tier (kickoff injection §3) — every pinned note, newest-updated first as fetched.
   *  Pinned rows are never evicted and never counted against `maxNotes` (owner decision #2). Card
   *  15503722: this SQL order is a reasonable default fetch order, NOT the authoritative delivery order —
   *  `composeProjectMemoryDigest` re-derives its own order over these rows (recency + a `never-drop` floor
   *  sub-tier) rather than trusting caller order, precisely because trusting it once already let this
   *  comment's claim go silently false (the compose function discarded this order for a key-alphabetical
   *  sort). Don't let this comment go stale the same way again — if the delivery order ever changes, it
   *  changes in `composeProjectMemoryDigest`, not by relying on this query's order.
   *
   *  @decision 57a91801 — excludes an expired pinned note SQL-side (lexicographic vs `now`, valid for
   *  write-time-validated ISO-8601), so a write-time floor/REST size advisory calling this method is
   *  never fooled either. See the decision record for the full field contract. */
  listPinnedProjectMemory(projectId: string): ProjectMemoryEntry[] {
    const now = new Date().toISOString();
    return (this.db.prepare(
      "SELECT * FROM project_memory WHERE project_id = ? AND pinned = 1 AND (expires_at = '' OR expires_at > ?) ORDER BY updated_at DESC",
    ).all(projectId, now) as Row[]).map(toProjectMemoryEntry);
  }
  /** "Related" tier (kickoff injection §3) — top-`limit` notes whose title/text FTS5-MATCH the kickoff/
   *  task text, ranked by fts5's default bm25 `rank`. Deliberately excludes ORDINARY pinned rows (they
   *  already ride in full via {@link listPinnedProjectMemory} — never inject the same note twice) — EXCEPT
   *  a pinned row carrying a trigger predicate (`trigger_glob != ''`, card aeec1880): that note only rides
   *  the pinned tier on a kickoff whose predicate actually fires, so on every OTHER kickoff it must stay
   *  reachable here exactly like an unpinned note — a predicate that never fires must never leave a note
   *  LESS reachable than plain unpinned would. The caller (`retrieveProjectMemoryForKickoff`) is
   *  responsible for deduping a trigger-gated note that both fired its predicate AND independently
   *  FTS-matched, so it is never injected twice. Zero metered tokens: this is a local SQLite FTS5 query,
   *  no embedding endpoint, no API call. `kickoffText` is tokenized into a quoted OR-query
   *  (ftsProjectMemoryQuery) so free-form prose with FTS5-special characters (quotes, colons, hyphens,
   *  boolean keywords) can never throw a query-syntax error; an empty/all-stopword kickoff text or a
   *  genuine FTS5 error both degrade to "no related notes" (`[]`) rather than surfacing an error to the
   *  caller.
   *
   *  @decision 57a91801 — excludes an expired note SQL-side, not just post-fetch — filtering after this
   *  query's own `LIMIT` would let an expired row silently consume one of `limit`'s slots and under-deliver
   *  real matches ranked just past it. See the decision record for the full field contract. */
  searchProjectMemory(projectId: string, kickoffText: string, limit: number): ProjectMemoryEntry[] {
    if (limit <= 0) return [];
    const match = ftsProjectMemoryQuery(kickoffText);
    if (!match) return [];
    const now = new Date().toISOString();
    try {
      return (this.db.prepare(
        `SELECT pm.* FROM project_memory pm
         JOIN project_memory_fts fts ON fts.rowid = pm.rowid
         WHERE pm.project_id = ? AND (pm.pinned = 0 OR pm.trigger_glob != '') AND (pm.expires_at = '' OR pm.expires_at > ?) AND project_memory_fts MATCH ?
         ORDER BY rank LIMIT ?`,
      ).all(projectId, now, match, limit) as Row[]).map(toProjectMemoryEntry);
    } catch {
      return [];
    }
  }
  /** Card b1f34988 — the near-duplicate CANDIDATE for a note's `title`+`text` about to be written: the top
   *  FTS5 bm25 hit against this project's EXISTING corpus, plus a coverage fraction (see {@link
   *  NearDuplicateCandidate}). `excludeKey` lets a caller scanning EXISTING notes (e.g. a periodic sweep)
   *  exclude a note's own key from matching itself — `memory_write`'s own write-time call never needs it,
   *  since a brand-new key is by definition not yet in the index. Same degrade-to-`undefined` posture as
   *  {@link searchProjectMemory}: an empty/all-short-token query or a genuine FTS5 error both mean
   *  "nothing to compare," never a thrown error.
   *
   * @decision b1f34988 — never use the raw `bm25()` score ALONE as the near-duplicate signal; pair it
   * with the coverage-fraction gate in `project-memory-dedup.ts` — see the decision record for why.
   *
   * @decision 57a91801 — this corpus is NEVER filtered by `expires_at`; an expired note is still a
   * legitimate near-duplicate candidate. See that decision record for why.
   */
  findNearDuplicateProjectMemory(
    projectId: string,
    title: string,
    text: string,
    excludeKey?: string,
  ): NearDuplicateCandidate | undefined {
    const tokens = tokenizeForProjectMemoryFts(`${title}\n${text}`);
    if (tokens.length === 0) return undefined;
    const match = quoteFtsTokens(tokens);
    try {
      const row = this.db.prepare(
        `SELECT pm.key AS key, pm.title AS title, pm.text AS text, bm25(project_memory_fts) AS score
         FROM project_memory pm
         JOIN project_memory_fts fts ON fts.rowid = pm.rowid
         WHERE pm.project_id = ? AND project_memory_fts MATCH ?${excludeKey ? " AND pm.key != ?" : ""}
         ORDER BY score LIMIT 1`,
      ).get(
        ...(excludeKey ? [projectId, match, excludeKey] : [projectId, match]),
      ) as { key: string; title: string; text: string; score: number } | undefined;
      if (!row) return undefined;
      const haystack = `${row.title}\n${row.text}`.toLowerCase();
      const present = tokens.filter((t) => haystack.includes(t));
      return { key: row.key, score: row.score, coverage: present.length / tokens.length };
    } catch {
      return undefined;
    }
  }
  /** Bump `lastRetrievedAt`/`retrievalCount` for notes actually INCLUDED in an injected kickoff (feeds the
   *  LRU-by-retrieval eviction above — a rarely-matched-but-used note survives over a stale one). Small,
   *  bounded id list (pinned + topK, never more than a handful) — one UPDATE per id inside a transaction
   *  rather than a batched IN(...), keeping the call site a plain map. Deliberately does NOT touch
   *  title/text, so the `AFTER UPDATE OF title, text` FTS sync trigger never fires for a pure retrieval
   *  bump. */
  touchProjectMemoryRetrieved(ids: string[]): void {
    if (ids.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare("UPDATE project_memory SET last_retrieved_at = ?, retrieval_count = retrieval_count + 1 WHERE id = ?");
    this.db.transaction((rows: string[]) => { for (const id of rows) stmt.run(now, id); })(ids);
  }
  /** Bounded-store backstop (owner decision #2): when a project has more than `maxNotes` UNPINNED rows,
   *  delete the least-recently-RETRIEVED unpinned rows down to the cap — pinned rows are NEVER evicted and
   *  never counted. A never-retrieved row (`last_retrieved_at IS NULL`) sorts as the MOST evictable (treated
   *  as older than any real retrieval), tie-broken by `created_at` — so eviction favors notes nobody has
   *  found useful yet over one merely due for a refresh. `maxNotes <= 0` disables the cap entirely (an
   *  explicit "unbounded" escape hatch, never the default).
   *  `excludeKey` (card 2bc735d3) removes one key from the candidate set — used by {@link upsertProjectMemory}
   *  to protect the row it just wrote from being the row this same sweep deletes (a brand-new row is,
   *  by construction, in the most-evictable never-retrieved class). Excluding it never lets the store
   *  exceed `maxNotes`: `over` is already computed from the post-write count, so there are always at
   *  least `over` OTHER unpinned rows available to satisfy it.
   *
   *  @decision 57a91801 — an expired UNPINNED row gets NO special exemption here; it counts toward
   *  `maxNotes` and is evicted by this exact order like any other unpinned row. See the decision record. */
  private evictProjectMemoryOverCap(projectId: string, maxNotes: number, excludeKey?: string): void {
    if (maxNotes <= 0) return;
    const { c } = this.db.prepare("SELECT COUNT(*) AS c FROM project_memory WHERE project_id = ? AND pinned = 0")
      .get(projectId) as { c: number };
    const over = c - maxNotes;
    if (over <= 0) return;
    // DECISION (card ec0be17e, 2026-09-02): this ordering was reviewed and deliberately left as-is.
    // The never-retrieved tier is NOT sorted newest-first — the `created_at ASC` tie-break within that
    // tier makes the OLDEST never-retrieved row die first and the newest die last. So a row written
    // moments ago is not "most fragile" here; it's protected by every never-retrieved row older than it,
    // and only becomes evictable once it's the oldest member of that tier — i.e. once it has had the
    // most opportunities to be retrieved and wasn't. A grace period and pure-FIFO-by-created_at were both
    // considered and rejected: a grace period degrades to this same created_at tie-break once the cap
    // forces eviction inside the window, and pure FIFO discards the retrieval signal entirely (a
    // frequently-retrieved note would die before a never-retrieved one). Do not re-litigate this without
    // reading that card first.
    this.db.prepare(
      `DELETE FROM project_memory WHERE id IN (
         SELECT id FROM project_memory WHERE project_id = @projectId AND pinned = 0 AND key != @excludeKey
         ORDER BY ${PROJECT_MEMORY_EVICTION_ORDER}
         LIMIT @over
       )`,
    ).run({ projectId, excludeKey: excludeKey ?? "", over });
  }
  /** Card cf8d773f — a note's position in the SAME candidate order {@link evictProjectMemoryOverCap}
   *  deletes from (via the shared {@link PROJECT_MEMORY_EVICTION_ORDER} constant, never a re-derived
   *  copy): `rank` 0 is "evicted first". Returns `null` for a pinned or nonexistent key — pinned rows are
   *  never eviction candidates. `unpinnedCount` is the project's current total unpinned row count, so a
   *  caller can tell whether the store is actually at/over `maxNotes` without a second query. Small,
   *  bounded scan (at most `maxNotes`, capped at 1000 — see `memory.maxNotes` in config.ts), so a full
   *  in-JS `findIndex` over the ordered id list is cheap and needs no separate COUNT/rank SQL. */
  projectMemoryEvictionRank(projectId: string, key: string): { rank: number; unpinnedCount: number } | null {
    const rows = this.db.prepare(
      `SELECT key FROM project_memory WHERE project_id = ? AND pinned = 0 ORDER BY ${PROJECT_MEMORY_EVICTION_ORDER}`,
    ).all(projectId) as { key: string }[];
    const rank = rows.findIndex((r) => r.key === key);
    if (rank === -1) return null;
    return { rank, unpinnedCount: rows.length };
  }

  // --- schedules (phase-2 Pillar B) ---
  insertSchedule(s: Schedule): void {
    this.db.prepare(
      `INSERT INTO schedules (id,name,agent_id,cron,enabled,next_fire_at,last_fired_at,created_at,kind,prompt,created_by)
       VALUES (@id,@name,@agentId,@cron,@enabled,@nextFireAt,@lastFiredAt,@createdAt,@kind,@prompt,@createdBy)`,
    ).run({ ...s, name: scheduleNameForInsert(s.name, s.cron), enabled: s.enabled ? 1 : 0, lastFiredAt: s.lastFiredAt ?? null, kind: s.kind ?? "manager", prompt: normalizeSchedulePrompt(s.prompt) ?? null, createdBy: s.createdBy ?? null });
  }
  listSchedules(): Schedule[] {
    return (this.db.prepare("SELECT * FROM schedules ORDER BY created_at").all() as Row[]).map(toSchedule);
  }
  getSchedule(id: string): Schedule | undefined {
    const r = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as Row | undefined;
    return r ? toSchedule(r) : undefined;
  }
  /** Partial edit (REST): any provided field is written; omitted fields are left as-is. */
  updateSchedule(id: string, patch: { name?: string; cron?: string; enabled?: boolean; nextFireAt?: string; lastFiredAt?: string | null; kind?: "manager" | "auditor" | "workspace-auditor"; prompt?: string | null; lastDeferredAt?: string | null; lastDeferredReason?: string | null; createdBy?: "human" | "agent" }): void {
    const cols: Record<string, unknown> = {
      // A blank rename normalizes to undefined (omit) — never blanks an existing name (the create/rename
      // surfaces already reject a blank name, so this is the belt-and-suspenders guard).
      name: normalizeScheduleName(patch.name),
      cron: patch.cron,
      enabled: patch.enabled === undefined ? undefined : patch.enabled ? 1 : 0,
      next_fire_at: patch.nextFireAt,
      last_fired_at: patch.lastFiredAt,
      kind: patch.kind,
      prompt: normalizeSchedulePrompt(patch.prompt),
      // @decision acd3c688 — an agent-originated kind change resets a human-created row's provenance;
      // omitted (undefined) for every other updateSchedule caller — byte-identical.
      created_by: patch.createdBy,
      // Explicit null (not undefined) clears the deferral columns — the caller (Scheduler.start()'s
      // reconcile path) passes null when it advances a DISABLED schedule's stale next_fire_at, so the
      // badge doesn't linger past an episode that ended without a real fire. That same reconcile passes
      // a fresh string (not null) for an ENABLED schedule instead — it REPLACES the columns with the
      // miss it just found (card f9802e9f), rather than clearing them. Omitted (undefined) leaves them
      // untouched, so every other updateSchedule caller (REST enable/disable/rename) stays byte-identical.
      last_deferred_at: patch.lastDeferredAt,
      last_deferred_reason: patch.lastDeferredReason,
    };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const set = names.map((c) => `${c} = ?`).join(", ");
    this.db.prepare(`UPDATE schedules SET ${set} WHERE id = ?`).run(...names.map((c) => cols[c]), id);
  }
  deleteSchedule(id: string): void {
    this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
  }
  /** Enabled schedules whose next_fire_at is at/earlier than nowIso (the Scheduler's due set). */
  listDueSchedules(nowIso: string): Schedule[] {
    return (this.db.prepare("SELECT * FROM schedules WHERE enabled = 1 AND next_fire_at <= ? ORDER BY next_fire_at")
      .all(nowIso) as Row[]).map(toSchedule);
  }
  /**
   * Record a fire: stamp last_fired_at and advance next_fire_at (computed by the caller). Also CLEARS
   * any in-progress deferral (last_deferred_at/reason → NULL) — a successful fire means the schedule is
   * no longer blocked, so the Schedules-UI badge self-clears without a separate "resolved" event.
   */
  markFired(id: string, lastIso: string, nextIso: string): void {
    this.db.prepare("UPDATE schedules SET last_fired_at = ?, next_fire_at = ?, last_deferred_at = NULL, last_deferred_reason = NULL WHERE id = ?")
      .run(lastIso, nextIso, id);
  }
  /**
   * Record a deferral TRANSITION (card 53edd8d5): the caller (Scheduler.tick()) calls this only when the
   * schedule is newly blocked or the block's reason changed since last tick — never once per tick for a
   * still-deferred-same-reason schedule, so `last_deferred_at` reads as "deferred since the start of the
   * current episode" rather than churning every 60s. Cleared by markFired on the next successful fire.
   */
  markDeferred(id: string, atIso: string, reason: string): void {
    this.db.prepare("UPDATE schedules SET last_deferred_at = ?, last_deferred_reason = ? WHERE id = ?").run(atIso, reason, id);
  }

  // --- wakes (one-shot self-scheduled wake-ups; the `wake_me` primitive) ---
  insertWake(w: Wake): void {
    this.db.prepare(
      `INSERT INTO wakes (id,session_id,wake_at,note,created_at,route)
       VALUES (@id,@sessionId,@wakeAt,@note,@createdAt,@route)`,
    ).run({ ...w, route: w.route ? JSON.stringify(w.route) : null });
  }
  getWake(id: string): Wake | undefined {
    const r = this.db.prepare("SELECT * FROM wakes WHERE id = ?").get(id) as Row | undefined;
    return r ? toWake(r) : undefined;
  }
  deleteWake(id: string): void {
    this.db.prepare("DELETE FROM wakes WHERE id = ?").run(id);
  }
  /** Bulk-cancel every pending wake for a session being permanently retired with no live successor to
   *  `reparentWakes` onto. Two callers: `recycleWorker`'s pre-spawn-failure catch (the predecessor was
   *  hard-killed before the spawn attempt, and its failed successor's `recycled_from` link is unlinked in
   *  the same catch, so a due wake would otherwise auto-`resume()` the exact worker the manager just tried
   *  to retire — see its own call site), and `retireWorkerSession` (every OTHER deliberate
   *  worker-retirement site). Returns the count deleted.
   *
   *  @decision 08320d02 — the recycleWorker pre-spawn-failure caller's own reasoning, above.
   *
   *  @decision 4ee527d1 — the retireWorkerSession caller's own reasoning, above. */
  cancelWakesForSession(sessionId: string): number {
    return this.db.prepare("DELETE FROM wakes WHERE session_id = ?").run(sessionId).changes;
  }
  /** Wakes whose wake_at is at/earlier than nowIso — the WakeService's due set. */
  listDueWakes(nowIso: string): Wake[] {
    return (this.db.prepare("SELECT * FROM wakes WHERE wake_at <= ? ORDER BY wake_at").all(nowIso) as Row[]).map(toWake);
  }
  /** A session's pending wakes (chronological) — for wake_list and the per-session cap. */
  listWakesForSession(sessionId: string): Wake[] {
    return (this.db.prepare("SELECT * FROM wakes WHERE session_id = ? ORDER BY wake_at").all(sessionId) as Row[]).map(toWake);
  }
  /**
   * The bulk counterpart to listWakesForSession — every pending wake for a SET of sessions, grouped by
   * session id, in ONE query (perf profile 2026-07-16 finding #4: Overview/Terminals render one card per
   * live session and each independently polled its own /wakes, 15s × N round-trips). A session with no
   * pending wakes is simply absent from the result, not present as an empty array.
   */
  listWakesForSessions(sessionIds: string[]): Record<string, Wake[]> {
    const result: Record<string, Wake[]> = {};
    if (sessionIds.length === 0) return result;
    const placeholders = sessionIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT * FROM wakes WHERE session_id IN (${placeholders}) ORDER BY wake_at`,
    ).all(...sessionIds) as Row[];
    for (const r of rows) {
      const w = toWake(r);
      (result[w.sessionId] ??= []).push(w);
    }
    return result;
  }
  countPendingWakes(sessionId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM wakes WHERE session_id = ?").get(sessionId) as { c: number }).c;
  }

  // --- pending gate/merge ops (durable TOMBSTONE — card edc1ec12, generalized by e3e40167; see the schema
  // doc for the state machine: pending -> settled | evicted-dead-owner | orphaned-by-restart, never deleted
  // except by the project/agent cascade below) ---
  /** Insert a fresh row at OP-MINT time (PendingOpRegistry's `onOpMinted` hook). Callers always pass
   *  `state:"pending"`, `surfacedPending:false` (a freshly-minted op has neither settled nor been surfaced
   *  yet) — bound explicitly here (not hardcoded into the SQL literal) so the written row honestly reflects
   *  what was passed. Upserts on a re-mint of the SAME op_id (defensive; a genuinely fresh mint never
   *  collides in practice, since `onOpMinted` fires exactly once per fresh entry). */
  insertPendingGateOp(op: PendingGateOp): void {
    this.db.prepare(
      `INSERT INTO pending_gate_ops (op_id,kind,key,owner_session_id,project_id,task_id,branch,started_at,state,surfaced_pending)
       VALUES (@opId,@kind,@key,@ownerSessionId,@projectId,@taskId,@branch,@startedAt,@state,@surfacedPending)
       ON CONFLICT(op_id) DO UPDATE SET kind=excluded.kind, key=excluded.key,
         owner_session_id=excluded.owner_session_id, project_id=excluded.project_id, task_id=excluded.task_id,
         branch=excluded.branch, started_at=excluded.started_at`,
    ).run({ ...op, surfacedPending: op.surfacedPending ? 1 : 0 });
  }
  /** Flip `surfaced_pending` to 1 — called from `onSurfacedPending` (the row already exists, minted at
   *  op-creation; this only marks that a caller was actually told "pending"). A no-op UPDATE if the row is
   *  somehow already gone (defensive; never expected). */
  markPendingGateOpSurfaced(opId: string): void {
    this.db.prepare("UPDATE pending_gate_ops SET surfaced_pending = 1 WHERE op_id = ?").run(opId);
  }
  /** Mark a genuinely-settled op — called from PendingOpRegistry's `onSettle` (fires for EVERY settle, fast
   *  or surfaced-pending; see its own doc for why this must be unconditional, not gated on surfacedPending
   *  the way the completion-nudge push is). NEVER fires for an op an `evictDeadOwner()` call force-removed
   *  (that op's late settle, if it ever happens, fails the identity guard and never reaches here).
   *  `verdict` (card 4c5bf820, OPTIONAL — as of THAT card the "merge" onSettle call site omitted it, so a
   *  merge row's `verdict`/`verdict_payload_json` stayed NULL; card 9f6598dd later widened the "merge"
   *  onSettle call site to pass one too via `deriveMergeGateVerdict` — see that function's own doc — so a
   *  merge row now persists a real verdict here just like a "gate" row does) persists the terminal result
   *  so `gate_status` can read it back without the completion nudge being the only carrier — see
   *  {@link PendingGateOpVerdictKind}/{@link PendingGateOpVerdict}'s own docs for the shape. */
  settlePendingGateOp(opId: string, verdict?: { kind: PendingGateOpVerdictKind; payload?: PendingGateOpVerdict }): void {
    if (!verdict) {
      this.db.prepare("UPDATE pending_gate_ops SET state = 'settled' WHERE op_id = ?").run(opId);
      return;
    }
    this.db.prepare(
      "UPDATE pending_gate_ops SET state = 'settled', verdict = @verdict, verdict_payload_json = @payloadJson WHERE op_id = @opId",
    ).run({
      opId, verdict: verdict.kind,
      payloadJson: verdict.payload ? JSON.stringify(verdict.payload) : null,
    });
  }
  /** Mark an op whose owning manager was confirmed dead and force-evicted (`evictDeadOwner`) — the op's
   *  own `run()` may STILL be executing, unreachable but uncancellable; this is explicitly NOT a verdict,
   *  just "nobody will ever be told the real outcome of this one" (see the schema doc). Two call sites:
   *  confirmWorkerMergeTracked's per-call defensive check, and reconcileDeadOwnerMergeOps' boot sweep. */
  evictPendingGateOpDeadOwner(opId: string): void {
    this.db.prepare("UPDATE pending_gate_ops SET state = 'evicted-dead-owner' WHERE op_id = ?").run(opId);
  }
  /** Mark an op reconcileOrphanedGateOps found still `surfaced_pending`+`pending` at boot after a real
   *  daemon-process death — the synthetic terminal nudge has already been pushed by the caller; this is the
   *  row-side half of that same reconciliation. */
  markPendingGateOpOrphaned(opId: string): void {
    this.db.prepare("UPDATE pending_gate_ops SET state = 'orphaned-by-restart' WHERE op_id = ?").run(opId);
  }
  /** Full, unfiltered listing — test/diagnostic use. Production code wants {@link listSurfacedPendingGateOps}
   *  (the boot-sweep's actual work set) or {@link findPendingGateOpByOpId} (gate_status's scoped read). */
  listPendingGateOps(): PendingGateOp[] {
    return (this.db.prepare("SELECT * FROM pending_gate_ops").all() as PendingGateOpRow[]).map(toPendingGateOp);
  }
  /** Card f55b64af: batched id lookup — the classification half of the gate-output spill retention sweep
   *  (see `orchestration/gate-spill.ts`'s own doc). A caller holding a list of `.log` filename stems
   *  (opIds, per `gateSpillPath`'s "filename IS the opId" convention) gets back only the rows that exist,
   *  in ONE query per chunk — never one query per file. An id with no matching row is simply absent from
   *  the result; a caller must treat "no row" as unknown/unclassifiable, never as any particular verdict.
   *  Empty `opIds` is a fast no-op (never sends `WHERE op_id IN ()`, invalid SQL). Chunked defensively at
   *  300 ids per query — well under SQLite's default host-parameter ceiling (999), which this daemon's own
   *  retention caps never approach today, but chunking costs nothing and never depends on that staying true. */
  listPendingGateOpsByOpIds(opIds: string[]): PendingGateOp[] {
    if (opIds.length === 0) return [];
    const CHUNK = 300;
    const out: PendingGateOp[] = [];
    for (let i = 0; i < opIds.length; i += CHUNK) {
      const chunk = opIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.db.prepare(`SELECT * FROM pending_gate_ops WHERE op_id IN (${placeholders})`).all(...chunk) as PendingGateOpRow[];
      out.push(...rows.map(toPendingGateOp));
    }
    return out;
  }
  /** Boot-time read of every row still owed a reconciliation pass — see SessionService.reconcileOrphanedGateOps
   *  and the schema doc for why this is `surfaced_pending=1 AND state='pending'`, NOT every surviving row:
   *  a fast op that settled cleanly before a crash is `state:'settled'` and must never resurface a synthetic
   *  failure nudge (that would invert the signal this table exists to give).
   *  `beforeInstant` (ISO string, card d7f3416b): bounds the sweep to rows minted strictly before it —
   *  callers pass the CAPTURED boot instant so "this row predates this process" is true by construction
   *  rather than by hoping nothing raced the sweep between `app.listen` and this call. Rows are stamped
   *  `started_at` with `new Date().toISOString()` at mint time, so a lexicographic TEXT compare is exact. */
  listSurfacedPendingGateOps(beforeInstant: string): PendingGateOp[] {
    return (this.db.prepare("SELECT * FROM pending_gate_ops WHERE surfaced_pending = 1 AND state = 'pending' AND started_at < ?").all(beforeInstant) as PendingGateOpRow[]).map(toPendingGateOp);
  }
  /** Boot-time read of the COMPLEMENT set: rows never told "pending" (a single-synchronous-span mint that
   *  never flips `surfaced_pending`, or a crash between mint and flip) — no synthetic nudge is owed for
   *  these.
   *
   *  @decision 7239c712
   *
   *  `beforeInstant` (ISO string, card d7f3416b): bounds the sweep to rows
   *  minted strictly before it, for the same reason as {@link listSurfacedPendingGateOps} above — without
   *  this bound the sweep would also catch an op minted moments after boot, before this process ever got a
   *  chance to run it. */
  listUnsurfacedPendingGateOps(beforeInstant: string): PendingGateOp[] {
    return (this.db.prepare("SELECT * FROM pending_gate_ops WHERE surfaced_pending = 0 AND state = 'pending' AND started_at < ?").all(beforeInstant) as PendingGateOpRow[]).map(toPendingGateOp);
  }
  /**
   * Scoped id-or-prefix lookup for `gate_status`'s tombstone fallback (once a live GateSemaphore lookup
   * comes back `kind:"none"`) — mirrors `GateSemaphore.findByOpId`'s OWN candidate-set discipline exactly:
   * `scopeSessionId`/`scopeProjectId`, when given, restrict the SQL candidate set itself BEFORE prefix
   * resolution ever runs (a WHERE clause, not a post-hoc filter on the resolved record) — so a stranger
   * session/project can never learn that a same-prefix op exists under someone else's scope (no count, no
   * ids leak), exactly like the live lookup it falls back from. Omitting both scopes (every manager call
   * site) is byte-identical to an unscoped table scan.
   */
  findPendingGateOpByOpId(opId: string, scopeSessionId?: string, scopeProjectId?: string): IdPrefixResult<PendingGateOp> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (scopeSessionId != null) { clauses.push("owner_session_id = ?"); params.push(scopeSessionId); }
    if (scopeProjectId != null) { clauses.push("project_id = ?"); params.push(scopeProjectId); }
    const sql = `SELECT * FROM pending_gate_ops${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""}`;
    const rows = (this.db.prepare(sql).all(...params) as PendingGateOpRow[]).map(toPendingGateOp);
    const r = resolveIdPrefix(rows.map((row) => ({ id: row.opId, row })), opId);
    if (r.kind === "found") return { kind: "found", record: r.record.row };
    if (r.kind === "ambiguous") return { kind: "ambiguous", ids: r.ids };
    return { kind: "none" };
  }
  // Cascade-delete on project/agent removal lives inline in deleteProject/deleteAgent below (matching
  // every other per-session/per-project table cascade in this file — wakes, questions, etc.), not as a
  // separate method here.

  // --- poll jobs (local poll-job triggers, agent-tooling epic P3) ---
  insertPollJob(p: PollJob): void {
    this.db.prepare(
      `INSERT INTO poll_jobs
        (id,connection_id,path,method,interval_ms,next_poll_at,last_polled_at,items_path,id_path,
         cursor_json,mode,session_id,agent_id,enabled,consecutive_failures,last_error,created_at)
       VALUES
        (@id,@connectionId,@path,@method,@intervalMs,@nextPollAt,@lastPolledAt,@itemsPath,@idPath,
         @cursorJson,@mode,@sessionId,@agentId,@enabled,@consecutiveFailures,@lastError,@createdAt)`,
    ).run({
      ...p, enabled: p.enabled ? 1 : 0, lastPolledAt: p.lastPolledAt ?? null,
      sessionId: p.sessionId ?? null, agentId: p.agentId ?? null, cursorJson: p.cursorJson ?? null,
      lastError: p.lastError ?? null,
    });
  }
  listPollJobs(): PollJob[] {
    return (this.db.prepare("SELECT * FROM poll_jobs ORDER BY created_at, rowid").all() as Row[]).map(toPollJob);
  }
  getPollJob(id: string): PollJob | undefined {
    const r = this.db.prepare("SELECT * FROM poll_jobs WHERE id = ?").get(id) as Row | undefined;
    return r ? toPollJob(r) : undefined;
  }
  /** Partial edit (REST): any provided field is written; omitted fields are left as-is. */
  updatePollJob(id: string, patch: {
    path?: string; method?: string; intervalMs?: number; itemsPath?: string; idPath?: string;
    mode?: "wake" | "spawn"; sessionId?: string | null; agentId?: string | null; enabled?: boolean;
  }): void {
    const cols: Record<string, unknown> = {
      path: patch.path, method: patch.method, interval_ms: patch.intervalMs,
      items_path: patch.itemsPath, id_path: patch.idPath, mode: patch.mode,
      session_id: patch.sessionId, agent_id: patch.agentId,
      enabled: patch.enabled === undefined ? undefined : patch.enabled ? 1 : 0,
    };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const set = names.map((c) => `${c} = ?`).join(", ");
    this.db.prepare(`UPDATE poll_jobs SET ${set} WHERE id = ?`).run(...names.map((c) => cols[c]), id);
  }
  deletePollJob(id: string): void {
    this.db.prepare("DELETE FROM poll_jobs WHERE id = ?").run(id);
  }
  /** Enabled poll jobs whose next_poll_at is at/earlier than nowIso — the PollService's due set. */
  listDuePollJobs(nowIso: string): PollJob[] {
    return (this.db.prepare("SELECT * FROM poll_jobs WHERE enabled = 1 AND next_poll_at <= ? ORDER BY next_poll_at")
      .all(nowIso) as Row[]).map(toPollJob);
  }
  /** CLAIM-FIRST (Scheduler finding-2): advance next_poll_at BEFORE the fetch side-effect, so a
   *  throwing/hanging fetch can't leave the slot un-advanced and double-fetch next tick. Overwritten
   *  again by markPolled/markPollFailed once the real outcome is known. */
  claimPollJob(id: string, nextPollAt: string): void {
    this.db.prepare("UPDATE poll_jobs SET next_poll_at = ? WHERE id = ?").run(nextPollAt, id);
  }
  /** Record a SUCCESSFUL poll: advance next_poll_at, persist the new cursor snapshot, reset the backoff
   *  counter and any prior error. */
  markPolled(id: string, patch: { lastPolledAt: string; nextPollAt: string; cursorJson: string | null }): void {
    this.db.prepare(
      "UPDATE poll_jobs SET last_polled_at = ?, next_poll_at = ?, cursor_json = ?, consecutive_failures = 0, last_error = NULL WHERE id = ?",
    ).run(patch.lastPolledAt, patch.nextPollAt, patch.cursorJson, id);
  }
  /** Record a FAILED poll: advance next_poll_at (backoff, computed by the caller), bump the failure
   *  counter, and persist the surfaced error — never touches the cursor. */
  markPollFailed(id: string, patch: { nextPollAt: string; error: string }): void {
    this.db.prepare(
      "UPDATE poll_jobs SET next_poll_at = ?, consecutive_failures = consecutive_failures + 1, last_error = ? WHERE id = ?",
    ).run(patch.nextPollAt, patch.error, id);
  }

  // --- event triggers (Loom Event Triggers subsystem, card f5d07121 T1 — data layer only) ---
  insertEventTrigger(t: EventTrigger): void {
    this.db.prepare(
      `INSERT INTO event_triggers
        (id,event_kind,project_id,mode,target_session_id,agent_id,enabled,last_seq,last_fired_at,created_at)
       VALUES
        (@id,@eventKind,@projectId,@mode,@targetSessionId,@agentId,@enabled,@lastSeq,@lastFiredAt,@createdAt)`,
    ).run({
      ...t, enabled: t.enabled ? 1 : 0, projectId: t.projectId ?? null,
      targetSessionId: t.targetSessionId ?? null, agentId: t.agentId ?? null,
      lastFiredAt: t.lastFiredAt ?? null,
    });
  }
  listEventTriggers(): EventTrigger[] {
    return (this.db.prepare("SELECT * FROM event_triggers ORDER BY created_at, rowid").all() as Row[]).map(toEventTrigger);
  }
  getEventTrigger(id: string): EventTrigger | undefined {
    const r = this.db.prepare("SELECT * FROM event_triggers WHERE id = ?").get(id) as Row | undefined;
    return r ? toEventTrigger(r) : undefined;
  }
  /** Partial edit (REST): any provided field is written; omitted fields are left as-is. `lastSeq` is
   *  exposed here ONLY for the REST re-enable path (CR fix f5d07121-T2-③): re-seeding the watermark to
   *  `getMaxEventSeq()` on a disabled->enabled transition, so re-enabling a trigger doesn't replay
   *  whatever accrued on the bus while it sat disabled — mirrors the create-time baseline seed. */
  updateEventTrigger(id: string, patch: {
    eventKind?: EventTriggerEventKind; projectId?: string | null; mode?: "wake" | "spawn";
    targetSessionId?: string | null; agentId?: string | null; enabled?: boolean; lastSeq?: number;
  }): void {
    const cols: Record<string, unknown> = {
      event_kind: patch.eventKind, project_id: patch.projectId, mode: patch.mode,
      target_session_id: patch.targetSessionId, agent_id: patch.agentId,
      enabled: patch.enabled === undefined ? undefined : patch.enabled ? 1 : 0,
      last_seq: patch.lastSeq,
    };
    const names = Object.keys(cols).filter((k) => cols[k] !== undefined);
    if (names.length === 0) return;
    const set = names.map((c) => `${c} = ?`).join(", ");
    this.db.prepare(`UPDATE event_triggers SET ${set} WHERE id = ?`).run(...names.map((c) => cols[c]), id);
  }
  deleteEventTrigger(id: string): void {
    this.db.prepare("DELETE FROM event_triggers WHERE id = ?").run(id);
  }
  /** Every ENABLED trigger — the (deferred) dispatcher's per-tick candidate set. There's no time-based
   *  "due" here (a trigger reacts to bus events, not a clock); the name mirrors listDuePollJobs for the
   *  analogous reader. */
  listDueEventTriggers(): EventTrigger[] {
    return (this.db.prepare("SELECT * FROM event_triggers WHERE enabled = 1 ORDER BY created_at, rowid").all() as Row[]).map(toEventTrigger);
  }
  /** Advance a trigger's bus watermark. Pass `firedAt` only when this advance corresponds to an ACTUAL
   *  wake/spawn delivery — it stamps the dedupe/rate-guard column; a pure "scanned past, nothing
   *  matched" advance leaves last_fired_at untouched (mirrors markPolled vs a bare watermark move). */
  advanceEventTriggerSeq(id: string, lastSeq: number, firedAt?: string): void {
    if (firedAt !== undefined) {
      this.db.prepare("UPDATE event_triggers SET last_seq = ?, last_fired_at = ? WHERE id = ?").run(lastSeq, firedAt, id);
    } else {
      this.db.prepare("UPDATE event_triggers SET last_seq = ? WHERE id = ?").run(lastSeq, id);
    }
  }

  // --- webhook endpoints (inbound webhook receiver, agent-tooling epic P5b, card 8fbedcac) ---
  // Each endpoint pins its own target project (via agent_id, spawn mode), HUMAN-managed only over the
  // loopback REST surface — NO MCP tool creates/lists/reads an endpoint or its secret (same trust posture
  // as connections/event_triggers above). These accessors carry the raw `secretBlob` ciphertext (this
  // layer is daemon-internal); `webhooks/store.ts` is the only caller and it never lets the ciphertext or
  // a decrypted secret reach a REST response or an MCP tool. ---
  listWebhookEndpoints(): WebhookEndpointRow[] {
    return (this.db.prepare("SELECT * FROM webhook_endpoints ORDER BY created_at, rowid").all() as Row[]).map(toWebhookEndpointRow);
  }
  getWebhookEndpoint(id: string): WebhookEndpointRow | undefined {
    const r = this.db.prepare("SELECT * FROM webhook_endpoints WHERE id = ?").get(id) as Row | undefined;
    return r ? toWebhookEndpointRow(r) : undefined;
  }
  /** Read one endpoint by its opaque path segment — the ingress route's lookup key. */
  getWebhookEndpointByPath(path: string): WebhookEndpointRow | undefined {
    const r = this.db.prepare("SELECT * FROM webhook_endpoints WHERE path = ?").get(path) as Row | undefined;
    return r ? toWebhookEndpointRow(r) : undefined;
  }
  /** Create a new webhook endpoint. The caller passes an ALREADY-ENCRYPTED `secretBlob` and an
   *  ALREADY-GENERATED opaque `path` (this layer never sees the plaintext secret — encryption + path
   *  generation happen in `webhooks/store.ts`, mirroring `createConnection`). */
  createWebhookEndpoint(input: {
    path: string; name: string; sourceType: WebhookSourceType; secretBlob: string;
    mode: "wake" | "spawn"; targetSessionId: string | null; agentId: string | null;
  }): WebhookEndpointRow {
    const row: WebhookEndpointRow = {
      id: randomUUID(), path: input.path, name: input.name, sourceType: input.sourceType,
      secretBlob: input.secretBlob, mode: input.mode, targetSessionId: input.targetSessionId,
      agentId: input.agentId, enabled: true, createdAt: new Date().toISOString(), lastFiredAt: null,
    };
    this.db.prepare(
      `INSERT INTO webhook_endpoints (id, path, name, source_type, secret_blob, mode, target_session_id, agent_id, enabled, created_at, last_fired_at)
       VALUES (@id, @path, @name, @sourceType, @secretBlob, @mode, @targetSessionId, @agentId, @enabled, @createdAt, @lastFiredAt)`,
    ).run({ ...row, enabled: 1 });
    return row;
  }
  /** Delete a webhook endpoint by id (idempotent — a missing id matches nothing), together with its
   *  delivery-dedupe rows, in ONE transaction. `webhook_deliveries.endpoint_id` is an ENFORCED foreign key
   *  to this table with no ON DELETE CASCADE, so deleting the endpoint alone throws
   *  SQLITE_CONSTRAINT_FOREIGNKEY whenever a delivery is still inside its retention window (card
   *  ce4b3b31). Dropping those rows is safe: they exist only to dedupe and replay-guard deliveries to THIS
   *  endpoint's path, and that path dies with it (a random opaque slug, never reused), so nothing can ever
   *  be checked against them again. Same order the project purge uses for an agent's endpoints. */
  deleteWebhookEndpoint(id: string): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM webhook_deliveries WHERE endpoint_id = ?").run(id);
      this.db.prepare("DELETE FROM webhook_endpoints WHERE id = ?").run(id);
    })();
  }
  setWebhookEndpointEnabled(id: string, enabled: boolean): void {
    this.db.prepare("UPDATE webhook_endpoints SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
  }
  /** Stamp the last-fired watermark on an ACTUAL delivered wake/spawn (mirrors advanceEventTriggerSeq's
   *  own last_fired_at stamp) — informational only (nothing reads it as an anti-hammer floor; the
   *  per-endpoint spawn-rate cap that guards against a flood is the in-memory SlidingWindowCounter the
   *  ingress route reuses from gateway/remote-rate-limit.ts). */
  updateWebhookEndpointLastFired(id: string, firedAtIso: string): void {
    this.db.prepare("UPDATE webhook_endpoints SET last_fired_at = ? WHERE id = ?").run(firedAtIso, id);
  }

  // --- webhook delivery idempotency (dedupe on the provider's own delivery/event id) ---
  hasWebhookDelivery(endpointId: string, deliveryId: string): boolean {
    return this.db.prepare("SELECT 1 FROM webhook_deliveries WHERE endpoint_id = ? AND delivery_id = ?").get(endpointId, deliveryId) !== undefined;
  }
  /** Record a verified delivery and opportunistically sweep rows older than `cutoffIso` FROM THE SAME
   *  endpoint — bounds table growth without a separate timer (mirrors SlidingWindowCounter's
   *  self-triggered sweep, DB-backed instead of in-memory so the dedupe survives a daemon restart within
   *  the verify recipe's timestamp-tolerance window). INSERT OR IGNORE — a race between two concurrent
   *  requests for the SAME delivery id must not throw on the (endpoint_id, delivery_id) primary key. */
  recordWebhookDelivery(endpointId: string, deliveryId: string, receivedAtIso: string, cutoffIso: string): void {
    this.db.prepare("INSERT OR IGNORE INTO webhook_deliveries (endpoint_id, delivery_id, received_at) VALUES (?, ?, ?)").run(endpointId, deliveryId, receivedAtIso);
    this.db.prepare("DELETE FROM webhook_deliveries WHERE endpoint_id = ? AND received_at < ?").run(endpointId, cutoffIso);
  }
  /** Undo a `recordWebhookDelivery` for one delivery (card 72c58b1c) — called when the out-of-band
   *  wake/spawn fire that followed it turns out to have failed, so a failed dispatch doesn't permanently
   *  swallow that delivery for the whole retention window. Idempotent (a missing row matches nothing). */
  deleteWebhookDelivery(endpointId: string, deliveryId: string): void {
    this.db.prepare("DELETE FROM webhook_deliveries WHERE endpoint_id = ? AND delivery_id = ?").run(endpointId, deliveryId);
  }

  // --- questions (manager→human Requests object, card 8701bdbb generalized by card 695ebab0) ---
  /**
   * `q.attachments` (optional 2nd param of `insertQuestion` below, card 432765ab) — NEVER the public `Question.attachments` field
   * (which is already redacted; see `toQuestion`'s own mapping), but the INTERNAL shape carrying the
   * absolute `originalPath`/`storedFilename` the copy-at-send-time step already resolved. Callers
   * (`questionTool.ts`'s `prepareQuestionAttachments`) always resolve+copy attachments BEFORE calling
   * this, so by the time this runs there is nothing left to validate here — a dumb column write, same
   * posture as every other JSON-in-TEXT column on this table.
   */
  insertQuestion(q: Question, attachments: StoredQuestionAttachment[] = []): void {
    this.db.prepare(
      `INSERT INTO questions
        (id,session_id,filed_by_session_id,project_id,type,title,body,options_json,recommendation,task_id,
         permission_action,permission_scope,permission_expires_at,credential_env_var,
         provision_target,fulfillment_target,state,chosen_option,note,created_at,answered_at,consumed_at,
         cancelled_reason,cancelled_by,cancelled_at,attachments_json)
       VALUES
        (@id,@sessionId,@filedBySessionId,@projectId,@type,@title,@body,@optionsJson,@recommendation,@taskId,
         @permissionAction,@permissionScopeHint,@permissionExpiresAt,@credentialEnvVar,
         @provisionTarget,@fulfillmentTarget,@state,@chosenOption,@note,@createdAt,@answeredAt,@consumedAt,
         @cancelledReason,@cancelledBy,@cancelledAt,@attachmentsJson)`,
    ).run({
      attachmentsJson: attachments.length > 0 ? JSON.stringify(attachments) : null,
      // `type` defaults to "decision" at the RUNTIME layer too (not just TS's Question interface) — a
      // plain-JS caller (a hermetic test predating card 695ebab0, or any future untyped caller) that never
      // set it is byte-identical to before this card, rather than tripping the column's NOT NULL.
      id: q.id, sessionId: q.sessionId, projectId: q.projectId, type: q.type ?? "decision", title: q.title, body: q.body,
      optionsJson: q.options ? JSON.stringify(q.options) : null, recommendation: q.recommendation ?? null,
      taskId: q.taskId ?? null,
      // Card cb7d6998 — immutable filer provenance, set ONCE here and never touched again. `undefined`
      // (never explicitly set) defaults to `q.sessionId` (the asking session, which at INSERT time —
      // before any recycle can have run — IS the filer) for any caller (a hermetic test, an e2e seed
      // literal) that predates this field, rather than binding `undefined` itself (better-sqlite3 rejects
      // that). An EXPLICIT `null` is honored as-is, never coerced to `q.sessionId` — `null` on this field
      // means "unknown, permanently" (see Question.filedBySessionId's own doc), and a future typed caller
      // that legitimately can't attribute a filer (a webhook, an event-trigger, a real on-behalf-of ask)
      // must be able to say so without this default silently manufacturing a false one.
      filedBySessionId: q.filedBySessionId === undefined ? q.sessionId : q.filedBySessionId,
      permissionAction: q.permissionAction ?? null, permissionScopeHint: q.permissionScopeHint ?? null,
      permissionExpiresAt: q.permissionExpiresAt ?? null, credentialEnvVar: q.credentialEnvVar ?? null,
      // provision_connection_id/provision_binding_state are deliberately NOT insertable here — they are
      // written ONLY by answerCredentialQuestion (the human-only answer boundary), never at ask time.
      provisionTarget: q.provisionTarget ? JSON.stringify(q.provisionTarget) : null,
      fulfillmentTarget: q.fulfillmentTarget ? JSON.stringify(q.fulfillmentTarget) : null,
      state: q.state, chosenOption: q.chosenOption ?? null, note: q.note ?? null,
      createdAt: q.createdAt, answeredAt: q.answeredAt ?? null, consumedAt: q.consumedAt ?? null,
      // Normally null at insert time (a question is only ever cancelled AFTER it's created — see
      // cancelQuestion); accepted here too so a test/seed caller can insert an already-cancelled row
      // directly (e.g. to drive the History view) without a separate cancel call.
      cancelledReason: q.cancelledReason ?? null, cancelledBy: q.cancelledBy ?? null, cancelledAt: q.cancelledAt ?? null,
    });
    this.notifyQuestionsChanged();
  }
  getQuestion(id: string): Question | undefined {
    const r = this.db.prepare("SELECT * FROM questions WHERE id = ?").get(id) as Row | undefined;
    return r ? toQuestion(r) : undefined;
  }
  /** Every `type:"permission"` Request in `projectId` whose ask-time `permission_action` is EXACTLY `action`
   *  (any state), newest first. The `ssh_exec` hold's lookup (`connections/sshApproval.ts`): the action text
   *  is the immutable exact-command binding, so equality here IS the binding check. */
  listPermissionQuestionsByAction(projectId: string, action: string): Question[] {
    return (this.db.prepare(
      "SELECT * FROM questions WHERE project_id = ? AND type = 'permission' AND permission_action = ? ORDER BY created_at DESC",
    ).all(projectId, action) as Row[]).map(toQuestion);
  }
  /** Still-`pending` `type:"permission"` Requests in `projectId` whose `permission_action` starts with the
   *  literal `prefix` (substr compare — no LIKE wildcards), oldest first. The `ssh_exec` hold's per-connection cap. */
  listPendingPermissionQuestionsByActionPrefix(projectId: string, prefix: string): Question[] {
    return (this.db.prepare(
      "SELECT * FROM questions WHERE project_id = ? AND type = 'permission' AND state = 'pending' AND substr(permission_action, 1, ?) = ? ORDER BY created_at ASC",
    ).all(projectId, prefix.length, prefix) as Row[]).map(toQuestion);
  }
  /** One-shot claim of an AUTHORIZED permission answer: 'answered' → 'consumed' (stamping consumed_at) only
   *  while the row is still 'answered' with chosen_option = `authorizeOption`. Returns true iff exactly one
   *  row changed, so two racing redemptions can never both win. */
  claimApprovedQuestion(id: string, authorizeOption: string, consumedAt: string): boolean {
    const won = this.db.prepare(
      "UPDATE questions SET state = 'consumed', consumed_at = ? WHERE id = ? AND type = 'permission' AND state = 'answered' AND answered_via = 'human' AND chosen_option = ?",
    ).run(consumedAt, id, authorizeOption).changes === 1;
    if (won) this.notifyQuestionsChanged();
    return won;
  }
  /** Owner CLEAR of an answered/consumed ssh-approval Request: -> 'cancelled' (revokes a standing grant, ends a deny
   *  cooldown). Human-only REST route only. True iff changed. */
  clearSshApprovalQuestion(id: string, clearedAt: string): boolean {
    const cleared = this.db.prepare(
      `UPDATE questions SET state = 'cancelled', cancelled_reason = 'cleared by owner', cancelled_by = 'human', cancelled_at = ?
       WHERE id = ? AND type = 'permission' AND state IN ('answered', 'consumed') AND substr(permission_action, 1, ${SSH_APPROVAL_ACTION_PREFIX.length}) = '${SSH_APPROVAL_ACTION_PREFIX}'`,
    ).run(clearedAt, id).changes === 1;
    if (cleared) this.notifyQuestionsChanged();
    return cleared;
  }
  /** Mark an 'answered' Request 'consumed' (it was delivered to its asker some other way). True iff changed. */
  acknowledgeAnsweredQuestion(id: string, consumedAt: string): boolean {
    const flipped = this.db.prepare("UPDATE questions SET state = 'consumed', consumed_at = ? WHERE id = ? AND state = 'answered'")
      .run(consumedAt, id).changes === 1;
    if (flipped) this.notifyQuestionsChanged();
    return flipped;
  }
  /** An asking manager's own questions (any state), newest first — for a future project/session inbox read. */
  listQuestionsForSession(sessionId: string): Question[] {
    return (this.db.prepare("SELECT * FROM questions WHERE session_id = ? ORDER BY created_at DESC").all(sessionId) as Row[])
      .map(toQuestion);
  }
  /**
   * The human-only REST answer write: 'pending' → 'answered', recording chosenOption/note + answeredAt.
   * Returns the updated row, or undefined if `id` doesn't exist or isn't currently 'pending' (answering
   * twice, or answering an already-consumed question, is a no-op rather than silently overwriting).
   * REFUSES a `type:"credential"` row (returns undefined without writing) — its answer is the
   * envelope-encrypted secret, which this generic writer never touches; the REST route must go through
   * `answerCredentialQuestion` instead. This is a load-bearing backstop, not defensive dead code: it's
   * what guarantees the plaintext secret can never land in the plain chosen_option/note columns via a
   * caller that (by mistake or otherwise) reuses this generic path for a credential ask.
   *
   * `decidedScope`/`decidedExpiresAt` (fix(mcp): persist/surface permission scope+expiry) are the human's
   * ACTUAL answer-time grant for a `type:"permission"` ask — optional and BOTH default to `null` so every
   * existing caller (decision/input answers, or a pre-this-card test/client that never passes them) is
   * byte-identical to before. The gateway route only ever passes them for a permission ask, and only when
   * `chosenOption === "authorize"` (a "deny" has no grant to record) — this method itself does not enforce
   * that; it's a dumb column write, same posture as every other field here.
   */
  answerQuestion(
    id: string,
    patch: { chosenOption: string | null; note: string | null; answeredAt: string; decidedScope?: PermissionScope | null; decidedExpiresAt?: string | null; answeredVia?: "human" | null },
  ): Question | undefined {
    const existing = this.getQuestion(id);
    if (!existing || existing.state !== "pending" || existing.type === "credential") return undefined;
    this.db.prepare(
      "UPDATE questions SET state = 'answered', chosen_option = ?, note = ?, answered_at = ?, decided_scope = ?, decided_expires_at = ?, answered_via = ? WHERE id = ?",
    ).run(patch.chosenOption, patch.note, patch.answeredAt, patch.decidedScope ?? null, patch.decidedExpiresAt ?? null, patch.answeredVia ?? null, id);
    this.notifyQuestionsChanged();
    return this.getQuestion(id);
  }
  /**
   * The human-only REST answer write for a `type:"credential"` ask — the ONLY path that ever sets
   * secret_blob, and (card 193de09e) the ONLY path that ever sets provision_connection_id/
   * provision_binding_state. `secretBlob` MUST already be envelope ciphertext (the caller encrypts via
   * `keys/envelope.ts` `encryptSecret` BEFORE calling this — mirrors `createConnection`, which never sees
   * plaintext either); this layer never decrypts, logs, or otherwise touches the plaintext. `secretBlob` is
   * NULLABLE: when `patch.provision` is set, the gateway route deliberately does NOT duplicate the secret
   * here — the just-created/updated Connection is the SOLE at-rest copy (no new at-rest location). The
   * question still reads `state:"answered"` regardless — every agent-facing read (`question_pull`,
   * `task_request_get`, the audit list) derives its ack purely from `state`/`provisionTarget`, never from
   * `secret_blob` presence, so a NULL-blob provisioned row reads as answered exactly like a non-provisioned
   * one. Refuses (returns undefined without writing) unless the row is a still-`pending` `type:"credential"`
   * ask, so this can never be used to smuggle a secret onto a decision/input/permission row. chosen_option/
   * note are deliberately left untouched (stay NULL) — the credential's only answer payloads are secret_blob
   * and (when provisioning) provision_connection_id/provision_binding_state, none of which `toQuestion` ever
   * maps `secret_blob` itself into the agent-reachable `Question` object.
   *
   * Card af08f7e8: for the sessionEnv path (no `patch.provision` — a provisioned row's secret lives in the
   * Connection instead, see listCredentialSessionEnvSources's own doc), this ALSO inserts the dedicated
   * `delivered_credentials` row that is now the SOLE source `listCredentialSessionEnvSources` reads —
   * atomically, in the same transaction as the `questions` UPDATE, so the two can never observably diverge.
   * See that table's own SCHEMA doc for why delivery lives there and not here.
   */
  answerCredentialQuestion(
    id: string,
    patch: { secretBlob: string | null; answeredAt: string; provision?: { connectionId: string; bindingState: "none" | "pending" } },
  ): Question | undefined {
    const existing = this.getQuestion(id);
    if (!existing || existing.state !== "pending" || existing.type !== "credential") return undefined;
    this.db.transaction(() => {
      this.db.prepare(
        "UPDATE questions SET state = 'answered', secret_blob = ?, answered_at = ?, provision_connection_id = ?, provision_binding_state = ?, answered_via = 'human' WHERE id = ?",
      ).run(
        patch.secretBlob,
        patch.answeredAt,
        patch.provision?.connectionId ?? null,
        patch.provision ? patch.provision.bindingState : null,
        id,
      );
      if (!patch.provision && patch.secretBlob && existing.credentialEnvVar) {
        this.db.prepare(
          `INSERT INTO delivered_credentials (id, project_id, credential_env_var, secret_blob, source_question_id, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(randomUUID(), existing.projectId, existing.credentialEnvVar, patch.secretBlob, id, patch.answeredAt);
      }
    })();
    this.notifyQuestionsChanged();
    return this.getQuestion(id);
  }
  /**
   * Card af08f7e8 — the read side of credential→sessionEnv delivery: every NOT-YET-REVOKED
   * `delivered_credentials` row for this project. `secret_blob` comes back as raw ciphertext — the caller
   * (`keys/credentialSessionEnv.ts`) decrypts it; this method never touches plaintext. Ordered
   * oldest-delivered-first so a caller building a last-write-wins map naturally prefers the MOST RECENT
   * delivery when the same env var was declared twice (a rotated key) — `deliveredAt` is the former
   * `answeredAt` this method returned when it read directly off `questions`, renamed (Code Review finding,
   * post-af08f7e8) because the id in this row is now a `delivered_credentials` row, not a `questions` row —
   * a name still calling it `answeredAt` would mislead a reader chasing it back to the wrong table. See
   * `effectiveShadowFor`'s own doc for the CURRENTLY-DELIVERING-vs-shadowed distinction the read/list
   * surface below computes; THIS method never needed it — it already returns only the winner per env var
   * by construction (last-write-wins in the caller's own merge loop).
   */
  listCredentialSessionEnvSources(
    projectId: string,
  ): Array<{ id: string; credentialEnvVar: string; secretBlob: string; deliveredAt: string }> {
    const rows = this.db.prepare(
      `SELECT id, credential_env_var, secret_blob, delivered_at FROM delivered_credentials
       WHERE project_id = ? AND revoked_at IS NULL
       ORDER BY delivered_at ASC, id ASC`,
    ).all(projectId) as Array<{ id: string; credential_env_var: string; secret_blob: string; delivered_at: string }>;
    return rows.map((r) => ({
      id: r.id, credentialEnvVar: r.credential_env_var, secretBlob: r.secret_blob, deliveredAt: r.delivered_at,
    }));
  }
  /**
   * Code Review finding (post-af08f7e8, the rotation blocker): among every LIVE (`revoked_at IS NULL`)
   * `delivered_credentials` row sharing this row's `(project_id, credential_env_var)`, is THIS row the one
   * `listCredentialSessionEnvSources` would actually hand to the next spawn (`effective`), or is it live but
   * silently SUPERSEDED by a newer live sibling (`shadowedBy`, that sibling's id)? Uses the EXACT SAME
   * `ORDER BY delivered_at ASC, id ASC` `listCredentialSessionEnvSources` itself uses (manager review
   * finding, second pass: the id tiebreak makes an identical-timestamp tie deterministic — `id` is the
   * PRIMARY KEY, so it can never itself tie — closing the one case where this method and the real delivery
   * path could otherwise disagree), so this can never disagree with what actually gets delivered. A revoked
   * row is NEVER effective and NEVER reports a shadow — it's already excluded from delivery on its own,
   * regardless of any sibling. This is what makes the human-only list surface below tell the truth about
   * ROTATION: two rows can share an env var with both `revokedAt: null`, and before this, nothing
   * distinguished "the one actually being delivered" from "an already-superseded row a human could revoke
   * and believe they'd stopped delivery."
   */
  private effectiveShadowFor(r: { id: string; project_id: string; credential_env_var: string; revoked_at: string | null }): { effective: boolean; shadowedBy: string | null } {
    if (r.revoked_at !== null) return { effective: false, shadowedBy: null };
    const live = this.db.prepare(
      "SELECT id FROM delivered_credentials WHERE project_id = ? AND credential_env_var = ? AND revoked_at IS NULL ORDER BY delivered_at ASC, id ASC",
    ).all(r.project_id, r.credential_env_var) as { id: string }[];
    const winnerId = live[live.length - 1]?.id;
    if (winnerId === r.id) return { effective: true, shadowedBy: null };
    return { effective: false, shadowedBy: winnerId ?? null };
  }
  /**
   * Card af08f7e8 — the human-only read/list surface for delivered credentials: EVERY delivered_credentials
   * row (live AND revoked) for a project, newest-delivered-first, so the UI can show what's currently being
   * injected and what was revoked (and when/why) in one list. Deliberately NEVER returns secret_blob, its
   * byte length, or anything else derived from the plaintext or ciphertext — unlike Question's
   * credentialByteLength (card 82b22817), which was a deliberate, narrower exception on a DIFFERENT surface;
   * this is a fresh read/list endpoint and the manager's review condition on this card was explicit: no
   * value that could reconstruct or approximate the secret. `getDeliveredCredential` below is the by-id
   * counterpart the revoke route uses to 404 cleanly. Computes `effective`/`shadowedBy` (see
   * `effectiveShadowFor`'s own doc) in ONE pass over the project's own rows rather than N+1 per-row queries
   * — via `winnerOfLiveDeliveredCredentials`, the SAME comparator `effectiveShadowFor`'s SQL expresses, so
   * the two can never drift into disagreeing about which row wins (manager review finding, second pass: an
   * earlier version used `localeCompare` here against a plain `ORDER BY` in SQL — two DIFFERENT orderings
   * on the one surface whose entire job is saying which row is effective).
   */
  listDeliveredCredentials(projectId: string): DeliveredCredentialSummary[] {
    const rows = this.db.prepare(
      "SELECT * FROM delivered_credentials WHERE project_id = ? ORDER BY delivered_at DESC, id DESC",
    ).all(projectId) as Row[];
    const liveByVar = new Map<string, Row[]>();
    for (const r of rows) {
      if (r.revoked_at !== null) continue;
      const key = r.credential_env_var as string;
      if (!liveByVar.has(key)) liveByVar.set(key, []);
      liveByVar.get(key)!.push(r);
    }
    for (const list of liveByVar.values()) list.sort(winnerOfLiveDeliveredCredentials);
    return rows.map((r) => {
      if (r.revoked_at !== null) return toDeliveredCredentialSummary(r, { effective: false, shadowedBy: null });
      // r itself is live and was pushed into its own env-var group above, so `live` always has >=1 entry
      // (r, at minimum) — the non-null assertion is structural, not a guess.
      const live = liveByVar.get(r.credential_env_var as string)!;
      const winner = live[live.length - 1]!;
      const isEffective = winner.id === r.id;
      return toDeliveredCredentialSummary(r, { effective: isEffective, shadowedBy: isEffective ? null : (winner.id as string) });
    });
  }
  // --- Sealed-secret inventory (card 6ad95cfe). The FIVE columns that hold envelope ciphertext, each
  // mapped from its writer: connections.secret_blob, webhook_endpoints.secret_blob,
  // companion_config.bot_token_blob ("" = tokenless, not sealed), questions.secret_blob (NULL until
  // answered / when provisioned) and delivered_credentials.secret_blob. A new sealed column must join
  // BOTH methods below, or encrypt can mint a key over it. ---
  /** True iff ANY row in the five columns holds ciphertext. `encryptSecret`'s probe: it refuses to create
   *  the key while this is true. Each EXISTS stops at its first match. */
  hasSealedSecretRows(): boolean {
    const r = this.db.prepare(
      `SELECT EXISTS(SELECT 1 FROM connections WHERE secret_blob IS NOT NULL AND secret_blob != '')
           OR EXISTS(SELECT 1 FROM webhook_endpoints WHERE secret_blob IS NOT NULL AND secret_blob != '')
           OR EXISTS(SELECT 1 FROM companion_config WHERE bot_token_blob IS NOT NULL AND bot_token_blob != '')
           OR EXISTS(SELECT 1 FROM questions WHERE secret_blob IS NOT NULL AND secret_blob != '')
           OR EXISTS(SELECT 1 FROM delivered_credentials WHERE secret_blob IS NOT NULL AND secret_blob != '') AS sealed`,
    ).get() as Row;
    return Number(r.sealed) === 1;
  }
  /** Every sealed row WITH its ciphertext, for the human-only Settings → Secret key status read (which
   *  never returns the blob). `questions` rows appear only when no delivered_credentials row was copied
   *  from them (`source_question_id`), so one secret is never listed twice. Daemon-internal. */
  listSealedSecretRows(): SealedSecretRow[] {
    const out: SealedSecretRow[] = [];
    for (const r of this.db.prepare("SELECT id, name, project_id, secret_blob FROM connections WHERE secret_blob IS NOT NULL AND secret_blob != '' ORDER BY created_at, rowid").all() as Row[]) {
      out.push({ kind: "connection", id: r.id as string, name: r.name as string, projectId: (r.project_id as string | null) ?? null, blob: r.secret_blob as string, revoked: false });
    }
    for (const r of this.db.prepare("SELECT id, name, secret_blob FROM webhook_endpoints WHERE secret_blob IS NOT NULL AND secret_blob != '' ORDER BY created_at, rowid").all() as Row[]) {
      out.push({ kind: "webhook", id: r.id as string, name: r.name as string, projectId: null, blob: r.secret_blob as string, revoked: false });
    }
    for (const r of this.db.prepare("SELECT session_id, name, bot_token_blob FROM companion_config WHERE bot_token_blob IS NOT NULL AND bot_token_blob != '' ORDER BY created_at, rowid").all() as Row[]) {
      out.push({ kind: "companion", id: r.session_id as string, name: (r.name as string | null) || (r.session_id as string), projectId: null, blob: r.bot_token_blob as string, revoked: false });
    }
    for (const r of this.db.prepare("SELECT id, project_id, credential_env_var, secret_blob, revoked_at FROM delivered_credentials WHERE secret_blob IS NOT NULL AND secret_blob != '' ORDER BY delivered_at, id").all() as Row[]) {
      out.push({ kind: "delivered", id: r.id as string, name: r.credential_env_var as string, projectId: r.project_id as string, blob: r.secret_blob as string, revoked: r.revoked_at !== null });
    }
    for (const r of this.db.prepare(
      `SELECT q.id, q.project_id, q.credential_env_var, q.secret_blob FROM questions q
       WHERE q.secret_blob IS NOT NULL AND q.secret_blob != ''
         AND NOT EXISTS (SELECT 1 FROM delivered_credentials d WHERE d.source_question_id = q.id)
       ORDER BY q.created_at, q.id`,
    ).all() as Row[]) {
      out.push({ kind: "question", id: r.id as string, name: (r.credential_env_var as string | null) ?? "", projectId: (r.project_id as string | null) ?? null, blob: r.secret_blob as string, revoked: false });
    }
    return out;
  }
  getDeliveredCredential(id: string): DeliveredCredentialSummary | undefined {
    const r = this.db.prepare("SELECT * FROM delivered_credentials WHERE id = ?").get(id) as Row | undefined;
    return r ? toDeliveredCredentialSummary(r, this.effectiveShadowFor(r as unknown as { id: string; project_id: string; credential_env_var: string; revoked_at: string | null })) : undefined;
  }
  /**
   * Card f44cc187 — the once-per-row dedupe gate for a reserved/invalid credential env-var name
   * (`resolveCredentialSessionEnv`'s backstop in `keys/credentialSessionEnv.ts`): marks `id` as having
   * had its undeliverable notice filed and returns `true` ONLY the first time this fires for that row —
   * every later call for the same row is a no-op returning `false`. The caller gates BOTH the once-per-row
   * durable `credential_undeliverable` event AND the per-spawn console log on this same boolean, so
   * neither re-fires on a later spawn/resume and the dedupe survives a daemon restart (unlike an
   * in-memory Set). The `AND undeliverable_notified_at IS NULL` guard makes first-call-wins the SQL's own
   * behavior, not an extra check — mirrors `revokeDeliveredCredential`'s own idempotent-UPDATE pattern. A
   * missing `id` is also a no-op `false` (nothing to mark). Exposed standalone (still called directly by
   * tests as a generic dedupe primitive) but `resolveCredentialSessionEnv`'s real caller goes through
   * `markCredentialUndeliverableAndAudit` below instead, which pairs this with the audit write atomically.
   */
  markCredentialUndeliverableNotified(id: string): boolean {
    const result = this.db.prepare(
      "UPDATE delivered_credentials SET undeliverable_notified_at = ? WHERE id = ? AND undeliverable_notified_at IS NULL",
    ).run(new Date().toISOString(), id);
    return result.changes > 0;
  }
  /**
   * Card f44cc187, Code Review round 3: `markCredentialUndeliverableNotified` + the durable
   * `credential_undeliverable` audit event used to be two separate calls outside any transaction — if
   * `appendEvent` ever threw, the row was left permanently marked with NO audit event, and the once-per-row
   * gate above meant a later resolve would never retry either half for that row again. Wrapping both in ONE
   * `db.transaction()` means a thrown append rolls the mark back too, so the row reads
   * `undeliverable_notified_at IS NULL` again afterward and a later spawn's resolve naturally retries both
   * halves together. Returns the same boolean `markCredentialUndeliverableNotified` would have — `true`
   * only the first time this fires for `id` — and only appends the event when that's `true`.
   */
  markCredentialUndeliverableAndAudit(
    id: string,
    evt: {
      id: string; ts: string; managerSessionId: string; kind: "credential_undeliverable";
      detail: { deliveredCredentialId: string; projectId: string; credentialEnvVar: string; reason: "reserved-name" };
    },
  ): boolean {
    return this.runInTransaction(() => {
      const marked = this.markCredentialUndeliverableNotified(id);
      if (marked) this.appendEvent(evt as OrchestrationEvent);
      return marked;
    });
  }
  /**
   * Card af08f7e8, REVISED by Code Review (the rotation blocker): revoke every LIVE row sharing `id`'s own
   * `(project_id, credential_env_var)` — NOT just `id` itself. Rows sharing an env var are mutually
   * exclusive at delivery time BY CONSTRUCTION (`listCredentialSessionEnvSources`'s last-write-wins merge
   * can only ever hand ONE of them to a spawn) — so revoking only the row a human happened to click while a
   * newer, still-live sibling existed would silently leave that sibling delivering, or worse, leave an
   * OLDER superseded sibling as the new effective row once the newest one both was revoked. THE ENV VAR IS
   * THE REVOCATION UNIT, not the row: "revoke DB_PASSWORD" must mean "stop DB_PASSWORD," full stop.
   * Same "retain, never destroy" posture as `cancelQuestion` above for every row touched — none are
   * deleted, all keep their own `secret_blob`/history, just excluded from delivery. Refuses (throws) only
   * when the SPECIFICALLY TARGETED row (`id`) is itself already revoked — a human re-clicking revoke on a
   * row they already revoked is a genuine double-fire to reject; a sibling that was ALREADY revoked by an
   * earlier call is silently left alone (its own `revoked_at` stays whatever it already was, never
   * overwritten) — the UPDATE's `AND revoked_at IS NULL` guard makes that the SQL's own behavior, not an
   * extra check. Runs inside one transaction — better-sqlite3 is single-threaded/synchronous, so there is
   * no window for a concurrent call to observe or act on a partially-revoked env-var group.
   *
   * ⚠️ HONEST LIMIT (sharpened by a sibling lane's review, card 6dfdc660): this is DE-PROVISIONING, not
   * CONTAINMENT. It stops FUTURE delivery only — it cannot recall a value already read. `sessionEnv`
   * delivery hands the raw plaintext into an agent-readable process env for that session's whole life
   * (unlike `authenticated_request`'s server-side-only credential use, a deliberately different product);
   * any session that ran while this credential was live could already have persisted, logged, or
   * transmitted it, and this method has no way to reach into that env. Revoking stops Loom handing the
   * secret out again — it is never the remedy for a genuinely leaked key; upstream rotation is. Every
   * caller-facing surface must say exactly this, never imply revocation "retracts" or "contains" anything.
   */
  revokeDeliveredCredential(id: string, patch: { revokedBy: "human"; revokedReason: string | null }): DeliveredCredentialSummary[] | undefined {
    const existing = this.getDeliveredCredential(id);
    if (!existing) return undefined;
    if (existing.revokedAt !== null) throw new Error("credential is already revoked");
    const revokedAt = new Date().toISOString();
    return this.db.transaction(() => {
      const liveSiblingIds = (this.db.prepare(
        "SELECT id FROM delivered_credentials WHERE project_id = ? AND credential_env_var = ? AND revoked_at IS NULL",
      ).all(existing.projectId, existing.credentialEnvVar) as { id: string }[]).map((r) => r.id);
      const stmt = this.db.prepare(
        "UPDATE delivered_credentials SET revoked_at = ?, revoked_by = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL",
      );
      for (const sid of liveSiblingIds) stmt.run(revokedAt, patch.revokedBy, patch.revokedReason, sid);
      return liveSiblingIds.map((sid) => this.getDeliveredCredential(sid)!);
    })();
  }
  /**
   * Cancel a still-'pending' request — the terminal, retained-in-history counterpart to answerQuestion/
   * answerCredentialQuestion.
   *
   * @decision sha:b89531d1
   *
   * The UPDATE's own `AND state = 'pending'` guard is what actually protects the DATA (never relies
   * solely on the pre-check above being uncontended) — and its outcome is OBSERVED, not assumed:
   *
   * `run()`'s `changes` is checked, so a 0-row UPDATE (the guard
   * tripped) throws the SAME "already <state>" error the pre-check does, rather than silently returning
   * the row in whatever state it now actually has. Never hard-deletes: a cancelled row keeps every prior
   * field and gains cancelled_reason/cancelled_by/cancelled_at.
   */
  cancelQuestion(id: string, patch: { reason: string | null; cancelledBy: "agent" | "human" }): Question | undefined {
    const existing = this.getQuestion(id);
    if (!existing) return undefined;
    if (existing.state !== "pending") throw new Error(`question is already ${existing.state}`);
    const cancelledAt = new Date().toISOString();
    const result = this.db.prepare(
      "UPDATE questions SET state = 'cancelled', cancelled_reason = ?, cancelled_by = ?, cancelled_at = ? WHERE id = ? AND state = 'pending'",
    ).run(patch.reason, patch.cancelledBy, cancelledAt, id);
    if (result.changes === 0) throw new Error(`question is already ${this.getQuestion(id)?.state ?? existing.state}`);
    this.notifyQuestionsChanged();
    return this.getQuestion(id);
  }
  /**
   * `question_amend` (card 5ea0153c) — updates a still-`pending` request's title/body/options IN PLACE
   * instead of forcing a cancel-and-refile: a pending request has by definition not been answered, so
   * there is no answer to invalidate by editing the ask underneath it. Each of `title`/`body`/`options` is
   * OPTIONAL — an omitted field keeps its current value; `options: null` (or `[]`) explicitly clears a
   * decision's option list back to a pure-blocker ask. Same observed-not-assumed discipline as
   * `cancelQuestion` above: the UPDATE's own `AND state = 'pending'` guard protects the data, and a 0-row
   * result throws the row's ACTUAL current state rather than silently reporting success.
   */
  amendQuestion(id: string, patch: { title?: string; body?: string; options?: string[] | null }): Question | undefined {
    const existing = this.getQuestion(id);
    if (!existing) return undefined;
    if (existing.state !== "pending") throw new Error(`question is already ${existing.state}`);
    const title = patch.title ?? existing.title;
    const body = patch.body ?? existing.body;
    const options = patch.options !== undefined ? (patch.options && patch.options.length > 0 ? patch.options : null) : existing.options;
    const result = this.db.prepare(
      "UPDATE questions SET title = ?, body = ?, options_json = ? WHERE id = ? AND state = 'pending'",
    ).run(title, body, options ? JSON.stringify(options) : null, id);
    if (result.changes === 0) throw new Error(`question is already ${this.getQuestion(id)?.state ?? existing.state}`);
    this.notifyQuestionsChanged();
    return this.getQuestion(id);
  }
  /**
   * Every 'answered' question stuck (not yet `question_pull`ed) with `answeredAt <= beforeIso` — the
   * answered-stuck watchdog's (IdleWatcher.tickAnsweredStuckQuestions) work set: the human already
   * answered, but the asking manager hasn't pulled it. Oldest-first.
   */
  listAnsweredStuckQuestions(beforeIso: string): Question[] {
    return (this.db.prepare(`SELECT * FROM questions WHERE ${pullableAnsweredWhere()} AND answered_at <= ? ORDER BY answered_at`)
      .all(beforeIso) as Row[]).map(toQuestion);
  }
  /**
   * Every still-`pending`, not-yet-escalated Request with `createdAt <= beforeIso` — the stale-Request
   * watchdog's (IdleWatcher.tickStaleRequests, card 99d41588) work set. Oldest-first, structural twin of
   * `listAnsweredStuckQuestions` above but keyed on `created_at`/`state='pending'` instead of
   * `answered_at`/`state='answered'` — this is the REQUEST's own age clock, deliberately independent of
   * any asking session's idle/suppression state (see `request_escalated`'s doc in shared/src/types.ts).
   * `escalated_at IS NULL` is what makes a later tick never re-return an already-escalated row — the scan
   * guard `markQuestionEscalated` below relies on to fire the event exactly once per Request. Deliberately
   * NON-CONSUMING (never touches `state`).
   */
  listStalePendingQuestions(beforeIso: string): Question[] {
    return (this.db.prepare(
      "SELECT * FROM questions WHERE state = 'pending' AND escalated_at IS NULL AND created_at <= ? ORDER BY created_at",
    ).all(beforeIso) as Row[]).map(toQuestion);
  }
  /**
   * Every request carrying stored `question_ask` attachments (card 432765ab) whose TERMINAL-state
   * transition happened at or before `cutoffIso` — the attachment GC sweep's (`mcp/attachment-gc.ts`)
   * work set: 'consumed' -> consumed_at, 'cancelled' -> cancelled_at (covers question_cancel + dismiss),
   * 'notice' -> dismissed_at (only once non-null; card f549a0ae — an opened-but-undismissed notice is
   * still visible in the inbox, so its attachments must survive). 'pending'/'answered' and an unread 'notice' never match (no
   * terminal timestamp exists for them). Deliberately NON-CONSUMING — the attachment FILES on disk are
   * the GC target, never this row; `toQuestionAttachments`'s `available` flag reads disk state live, not
   * anything here, so this query touching nothing is what keeps that live-ness correct.
   *
   * @decision 6f27469b — an unread notice never falls back to an age window; the only such window this
   * codebase ever had (`NOTICE_INBOX_WINDOW_MS`) was deleted by card 54007ab7, not merely superseded.
   *
   * Returns bare ids, deliberately NOT `Question[]` via `toQuestion` — mapping through `toQuestion` would
   * run `toQuestionAttachments`'s per-attachment `fs.existsSync` for every candidate on every boot, a cost
   * that only grows (a row is never removed from this query's result set once terminal — see the
   * "Do not mutate" rule above). The sweep only ever needs the id to compute `questionAttachmentDir`.
   */
  listAttachmentGcCandidateIds(cutoffIso: string): string[] {
    return (this.db.prepare(
      `SELECT id FROM questions
       WHERE attachments_json IS NOT NULL
         AND (
           (state = 'consumed' AND consumed_at IS NOT NULL AND consumed_at <= ?)
           OR (state = 'cancelled' AND cancelled_at IS NOT NULL AND cancelled_at <= ?)
           OR (state = 'notice' AND dismissed_at IS NOT NULL AND dismissed_at <= ?)
         )
       ORDER BY id`,
    ).all(cutoffIso, cutoffIso, cutoffIso) as { id: string }[]).map((r) => r.id);
  }
  /**
   * Stamp `escalated_at` on ONE Request — the write half of the stale-Request watchdog (card 99d41588).
   * Guarded by `state = 'pending' AND escalated_at IS NULL` in the SAME statement (mirrors cancelQuestion's
   * observed-not-assumed discipline above) so the caller can tell a genuine first-stamp apart from a race
   * that already answered/escalated this row between the scan and this write. Returns whether the stamp
   * actually applied; the caller (tickStaleRequests) MUST only append the `request_escalated` event when
   * this returns true, or a lost race could fire the event twice for the same Request.
   */
  markQuestionEscalated(id: string, escalatedAt: string): boolean {
    const result = this.db.prepare(
      "UPDATE questions SET escalated_at = ? WHERE id = ? AND state = 'pending' AND escalated_at IS NULL",
    ).run(escalatedAt, id);
    if (result.changes > 0) this.notifyQuestionsChanged();
    return result.changes > 0;
  }
  /**
   * The human-only durable snooze write (card 889ae619, iii-a): stamp/clear `acknowledged_until` on ONE
   * Request. A SNOOZE, not a retirement — deliberately does NOT touch `state` (stays `pending`, still
   * answerable via the normal answer route; `question_pull`/`question_cancel` are byte-identical) and is
   * deliberately UNGUARDED by `state` (unlike `markQuestionEscalated`/`cancelQuestion` above): this is a
   * human noting "I've seen this, hide it a while" on a row, not a lifecycle transition that could race a
   * concurrent answer — nothing reads `acknowledged_until` off a non-pending row anyway (see
   * `attention.ts`, which only computes `stale` for `state === 'pending'`), so acknowledging an
   * already-answered/consumed/cancelled row is a harmless no-op write. Pass `null` to un-snooze early.
   * Returns the updated Question, or undefined if `id` doesn't exist.
   */
  acknowledgeQuestion(id: string, acknowledgedUntil: string | null): Question | undefined {
    const result = this.db.prepare("UPDATE questions SET acknowledged_until = ? WHERE id = ?").run(acknowledgedUntil, id);
    if (result.changes === 0) return undefined;
    this.notifyQuestionsChanged();
    return this.getQuestion(id);
  }
  /**
   * Phase 2 of card 59fa6403 (read/unread) — the human-only read-tracking write. Stamps `read_at` on
   * every id in `ids` that doesn't already have one; an id that's missing or already read is silently
   * skipped (idempotent — `read_at` records the FIRST time a human saw the row, never re-stamped).
   * Deliberately UNGUARDED by `state` (same posture as `acknowledgeQuestion`): read/unread applies to
   * every kind/state alike, never touches `state`/`acknowledgedUntil`/`question_pull`/`question_cancel`.
   * Returns the ids actually updated (a subset of `ids`, in no particular order).
   */
  markQuestionsRead(ids: string[], readAt: string): string[] {
    if (ids.length === 0) return [];
    const stmt = this.db.prepare("UPDATE questions SET read_at = ? WHERE id = ? AND read_at IS NULL");
    const updated: string[] = [];
    for (const id of ids) {
      if (stmt.run(readAt, id).changes > 0) updated.push(id);
    }
    if (updated.length > 0) this.notifyQuestionsChanged();
    return updated;
  }
  /**
   * Card f549a0ae — the human-only notice-dismiss write. Stamps `dismissed_at` on every id in `ids` that is
   * a `state = 'notice'` row not already dismissed; any other id (missing, another type/state, already
   * dismissed) is silently skipped, so this can never change a non-notice request's lifecycle. Does not
   * touch `read_at`. Returns the ids actually updated.
   */
  dismissNotices(ids: string[], dismissedAt: string): string[] {
    if (ids.length === 0) return [];
    const stmt = this.db.prepare(
      "UPDATE questions SET dismissed_at = ? WHERE id = ? AND state = 'notice' AND dismissed_at IS NULL",
    );
    const updated: string[] = [];
    for (const id of ids) {
      if (stmt.run(dismissedAt, id).changes > 0) updated.push(id);
    }
    if (updated.length > 0) this.notifyQuestionsChanged();
    return updated;
  }
  /** Card 59af786c — the id of the newest still-UNDISMISSED notice whose id starts with `idPrefix`, else `null`. */
  findOpenNoticeIdByPrefix(idPrefix: string): string | null {
    const row = this.db.prepare(
      "SELECT id FROM questions WHERE state = 'notice' AND dismissed_at IS NULL AND substr(id, 1, ?) = ? ORDER BY created_at DESC LIMIT 1",
    ).get(idPrefix.length, idPrefix) as { id: string } | undefined;
    return row?.id ?? null;
  }
  /** Card 59af786c — rewrite an UNDISMISSED notice in place (title/body) and mark it unread again; `false` when it is gone/dismissed. */
  refreshOpenNotice(id: string, title: string, body: string): boolean {
    const changed = this.db.prepare(
      "UPDATE questions SET title = ?, body = ?, read_at = NULL WHERE id = ? AND state = 'notice' AND dismissed_at IS NULL",
    ).run(title, body, id).changes > 0;
    if (changed) this.notifyQuestionsChanged();
    return changed;
  }
  /**
   * Read ONE stored attachment's INTERNAL shape (`StoredQuestionAttachment`, carrying `storedFilename`)
   * by `(questionId, attachmentId)` — the lookup the attachment-serving route (card 8f050b79) resolves a
   * store path from. Bypasses `toQuestion`'s public projection deliberately (that projection NEVER maps
   * `storedFilename`/`originalPath` — see `toQuestionAttachments`'s own doc). Returns undefined when the
   * question doesn't exist, carries no attachments, its `attachments_json` fails to parse, or no entry
   * in it has this `attachmentId`.
   */
  getQuestionAttachmentRecord(questionId: string, attachmentId: string): StoredQuestionAttachment | undefined {
    const row = this.db.prepare("SELECT attachments_json FROM questions WHERE id = ?").get(questionId) as { attachments_json: string | null } | undefined;
    if (!row || !row.attachments_json) return undefined;
    let stored: StoredQuestionAttachment[];
    try {
      const parsed = JSON.parse(row.attachments_json);
      if (!Array.isArray(parsed)) return undefined;
      stored = parsed as StoredQuestionAttachment[];
    } catch { return undefined; }
    return stored.find((a) => a.id === attachmentId);
  }
  /**
   * Stamp `openedAt` on ONE attachment the FIRST time a human opens it (card 8f050b79) — FIRST-OPEN-WINS:
   * a later call is a no-op that returns the attachment's EXISTING stamp unchanged, never overwriting it
   * with a later `openedAt`. Atomic (card manager condition 5): reads and rewrites the WHOLE
   * `attachments_json` column inside one `db.transaction()`, so two concurrent "open" calls on the same
   * attachment can't interleave into a lost update — the second transaction to acquire the write always
   * observes the first's already-stamped value and no-ops on it. Returns undefined when the question or
   * attachment id doesn't resolve (mirrors `getQuestionAttachmentRecord` above).
   */
  markQuestionAttachmentOpened(questionId: string, attachmentId: string, openedAt: string): StoredQuestionAttachment | undefined {
    return this.db.transaction((): StoredQuestionAttachment | undefined => {
      const row = this.db.prepare("SELECT attachments_json FROM questions WHERE id = ?").get(questionId) as { attachments_json: string | null } | undefined;
      if (!row || !row.attachments_json) return undefined;
      let stored: StoredQuestionAttachment[];
      try {
        const parsed = JSON.parse(row.attachments_json);
        if (!Array.isArray(parsed)) return undefined;
        stored = parsed as StoredQuestionAttachment[];
      } catch { return undefined; }
      const idx = stored.findIndex((a) => a.id === attachmentId);
      if (idx === -1) return undefined;
      const existing = stored[idx];
      if (!existing) return undefined;
      if (existing.openedAt) return existing; // already stamped — first-open wins, no-op
      const stamped: StoredQuestionAttachment = { ...existing, openedAt };
      stored[idx] = stamped;
      this.db.prepare("UPDATE questions SET attachments_json = ? WHERE id = ?").run(JSON.stringify(stored), questionId);
      this.notifyQuestionsChanged();
      return stamped;
    })();
  }
  /**
   * The manager-only pull/consume: atomically reads every 'answered' question for `sessionId` and flips
   * them to 'consumed' in the SAME transaction, so a concurrent pull can never double-consume the same
   * row. Returns the questions AS THEY WERE when answered (pre-flip) — the manager's payload.
   */
  pullAnsweredQuestions(sessionId: string, consumedAt: string): Question[] {
    return this.db.transaction((): Question[] => {
      const rows = (this.db.prepare(`SELECT * FROM questions WHERE session_id = ? AND ${pullableAnsweredWhere()} ORDER BY answered_at`)
        .all(sessionId) as Row[]).map(toQuestion);
      if (rows.length === 0) return rows;
      const flip = this.db.prepare("UPDATE questions SET state = 'consumed', consumed_at = ? WHERE id = ?");
      for (const r of rows) flip.run(consumedAt, r.id);
      this.notifyQuestionsChanged();
      return rows;
    })();
  }
  /**
   * The pullable answered rows for `agentId`, narrowed (with `callerSessionId`) to what the caller's
   * recycle LINEAGE may consume: a row whose own `recycled_from` chain contains the caller, or whose chain
   * has NO live session (a dead predecessor's row, for a fresh successor). A row owned by a sibling LIVE
   * lineage on the same agent is left alone. Without `callerSessionId` the scope is the whole agent
   * (legacy callers/tests only).
   *
   * @decision f88e91f0 — never widen this to the agent alone for a live caller (siblings share one agent), nor to `project_id`.
   */
  private selectPullableAnswered(agentId: string, callerSessionId?: string): Question[] {
    // Card 59fa6403 round 2 (b13df292): a `type:"notice"` row is never `state = 'answered'` at all (it
    // lands self-terminal in its OWN state, `'notice'`, at ask time) — this query excludes it BY
    // CONSTRUCTION, with no separate `type` filter needed. Do not re-add one.
    const rows = (this.db.prepare(
      `SELECT q.* FROM questions q JOIN sessions s ON s.id = q.session_id
       WHERE s.agent_id = ? AND ${pullableAnsweredWhere("q")} ORDER BY q.answered_at`,
    ).all(agentId) as Row[]).map(toQuestion);
    if (callerSessionId === undefined || rows.length === 0) return rows;
    const mine = this.recycleLineageIds(callerSessionId);
    const verdict = new Map<string, boolean>();
    return rows.filter((q) => {
      let ok = verdict.get(q.sessionId);
      if (ok === undefined) {
        const lineage = this.recycleLineageIds(q.sessionId);
        ok = [...lineage].some((id) => mine.has(id)) || ![...lineage].some((id) => this.getSession(id)?.processState === "live");
        verdict.set(q.sessionId, ok);
      }
      return ok;
    });
  }
  /** Every session id on `sessionId`'s recycle chain: back to the root via `recycled_from`, then forward
   *  via {@link getSuccessor}. Cycle-guarded. A halted recycle's link is nulled, so its halves are separate. */
  private recycleLineageIds(sessionId: string): Set<string> {
    const ids = new Set<string>([sessionId]);
    let cur = this.getSession(sessionId);
    while (cur?.recycledFrom && !ids.has(cur.recycledFrom)) { ids.add(cur.recycledFrom); cur = this.getSession(cur.recycledFrom); }
    let next = this.getSuccessor(sessionId);
    while (next && !ids.has(next.id)) { ids.add(next.id); next = this.getSuccessor(next.id); }
    return ids;
  }
  /**
   * The manager/Lead pull/consume, scoped to an agent (and, with `callerSessionId`, to the caller's recycle
   * lineage — see {@link selectPullableAnswered}). Atomically flips every matched row to 'consumed' in the
   * SAME transaction as the read, exactly like `pullAnsweredQuestions`. See the f88e91f0 decision record for
   * the known GC-ordering limitation this leaves.
   */
  pullAnsweredQuestionsForAgent(agentId: string, consumedAt: string, callerSessionId?: string): Question[] {
    return this.db.transaction((): Question[] => {
      const rows = this.selectPullableAnswered(agentId, callerSessionId);
      if (rows.length === 0) return rows;
      const flip = this.db.prepare("UPDATE questions SET state = 'consumed', consumed_at = ? WHERE id = ?");
      for (const r of rows) flip.run(consumedAt, r.id);
      this.notifyQuestionsChanged();
      return rows;
    })();
  }
  /**
   * Bounded, NO-LOSS sibling of {@link pullAnsweredQuestionsForAgent} (card 91fef05a): `question_pull`'s
   * old unbounded shape could hand back an arbitrarily large `{questions:[...]}` payload — the same
   * structurally-unbounded-response bug class this card fixed elsewhere — but this tool can't just spill
   * an overflow to a scratch file like the others, because a row is CONSUMED (flipped, never re-pullable)
   * the instant it's read here: a spilled pointer the caller's own note-reading misses could silently
   * drop a live decision (a `type:"permission"` approval, a `type:"credential"` delivery ack) with no way
   * to ever re-pull it. So this flips to 'consumed' ONLY the oldest-first PREFIX of answered rows whose
   * caller-supplied `sizeOf` total stays within `budgetChars` — ALWAYS at least one row, even if it alone
   * exceeds the budget (an oversized single answer is delivered inline, never withheld forever) — and
   * leaves every other row exactly as 'answered', untouched, for a follow-up pull to see. `sizeOf` lets
   * the caller (the MCP layer, which alone knows the real `questionPullItem` projection shape) supply the
   * TRUE serialized per-row cost without this generic DB layer importing anything from mcp/ — the select,
   * size-based cutoff decision, AND the flip all happen inside ONE transaction, so a row is either fully
   * consumed-and-returned or left observably 'answered' — never in between, and never racing a concurrent
   * pull of the SAME agent lineage.
   */
  pullAnsweredQuestionsForAgentBounded(
    agentId: string, consumedAt: string, budgetChars: number, sizeOf: (q: Question) => number | null,
    callerSessionId?: string,
  ): { consumed: Question[]; remaining: number } {
    return this.db.transaction((): { consumed: Question[]; remaining: number } => {
      const rows = this.selectPullableAnswered(agentId, callerSessionId);
      if (rows.length === 0) return { consumed: rows, remaining: 0 };
      const consumed: Question[] = [];
      let used = 0;
      for (const r of rows) {
        const size = sizeOf(r);
        // `null` = the caller could not make this row readable (a failed note spill): leave it 'answered'.
        if (size === null) continue;
        if (consumed.length > 0 && used + size > budgetChars) break; // always take >=1
        consumed.push(r);
        used += size;
      }
      const flip = this.db.prepare("UPDATE questions SET state = 'consumed', consumed_at = ? WHERE id = ?");
      for (const r of consumed) flip.run(consumedAt, r.id);
      this.notifyQuestionsChanged();
      return { consumed, remaining: rows.length - consumed.length };
    })();
  }
  /**
   * NON-CONSUMING peek: would {@link pullAnsweredQuestionsForAgentBounded} return at least one row for
   * `agentId` right now? Same JOIN scope and the SAME {@link pullableAnsweredWhere} fragment, so the restart
   * notice (`wake-impact.hasUnconsumedAnswer`) can never claim an answer `question_pull` cannot deliver.
   */
  hasPullableAnsweredQuestionForAgent(agentId: string, callerSessionId?: string): boolean {
    return this.selectPullableAnswered(agentId, callerSessionId).length > 0;
  }
  /**
   * Count of `type:"notice"` rows filed by agent lineage `agentId` with `created_at >= sinceIso` —
   * `buildQuestionAsk`'s rate-limit check (card 59fa6403, `OrchestrationConfig.maxNoticesPerHour`).
   * Agent-lineage-scoped (the same `sessions.agent_id` join every other per-agent Requests read uses — a
   * recycled successor shares its predecessor's limit, correctly: the limit protects the HUMAN from this
   * lineage's notice volume, not any one session row). Deliberately NON-CONSUMING and reads every state a
   * notice could be in (today always `answered`, since it's self-terminal at ask time) — this counts
   * ATTEMPTS within the window, not outstanding/unconsumed rows.
   */
  countRecentNoticesForAgent(agentId: string, sinceIso: string): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM questions q JOIN sessions s ON s.id = q.session_id
       WHERE s.agent_id = ? AND q.type = 'notice' AND q.created_at >= ?`,
    ).get(agentId, sinceIso) as { n: number };
    return row.n;
  }
  /**
   * Whether SESSION `sessionId` itself has ANY still-`pending` question_ask outstanding — the
   * idle-watcher's session-level suppression predicate.
   *
   * @decision cb56cf80
   *
   * SESSION-scoped, deliberately NOT agent-lineage-scoped — see the decision record before joining
   * this off `session.agent_id` again.
   *
   * A fresh non-recycle successor is unaffected and nudges normally. Deliberately NON-CONSUMING (never
   * touches `state`).
   */
  hasPendingQuestionForSession(sessionId: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 FROM questions WHERE session_id = ? AND state = 'pending' LIMIT 1`,
    ).get(sessionId);
    return row !== undefined;
  }
  /** Card 9623e943: a waiver for exactly one (card, policy, requirement kind); upserts the reason/author. */
  upsertCardPolicyWaiver(w: { taskId: string; projectId: string; policyId: string; requirementKind: string; reason: string; waivedBy: string; createdAt: string }): void {
    this.db.prepare(
      `INSERT INTO card_policy_waivers_v2 (task_id, project_id, policy_id, requirement_kind, reason, waived_by, created_at)
       VALUES (@taskId, @projectId, @policyId, @requirementKind, @reason, @waivedBy, @createdAt)
       ON CONFLICT(task_id, project_id, policy_id, requirement_kind) DO UPDATE SET reason = excluded.reason, waived_by = excluded.waived_by, created_at = excluded.created_at`,
    ).run(w);
  }
  /** Card 9623e943: policy ids that have EVER matched this card within `projectId` (sticky; see card_policy_matches_v2). */
  listCardPolicyMatches(taskId: string, projectId: string): string[] {
    return (this.db.prepare("SELECT policy_id FROM card_policy_matches_v2 WHERE task_id = ? AND project_id = ?").all(taskId, projectId) as Row[]).map((r) => r.policy_id as string);
  }
  /** Card 61d32daf: every sticky match of one project in ONE query (the board status read), keyed by task id. */
  listCardPolicyMatchesForProject(projectId: string): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const r of this.db.prepare("SELECT task_id, policy_id FROM card_policy_matches_v2 WHERE project_id = ?").all(projectId) as Row[]) {
      const k = r.task_id as string;
      let s = out.get(k);
      if (!s) { s = new Set(); out.set(k, s); }
      s.add(r.policy_id as string);
    }
    return out;
  }
  /** Card 9623e943: add (never remove) sticky policy matches for a card under `projectId`. Idempotent. */
  recordCardPolicyMatches(taskId: string, projectId: string, policyIds: readonly string[]): void {
    if (policyIds.length === 0) return;
    const ins = this.db.prepare("INSERT OR IGNORE INTO card_policy_matches_v2 (task_id, project_id, policy_id, recorded_at) VALUES (?, ?, ?, ?)");
    const now = new Date().toISOString();
    for (const id of new Set(policyIds)) ins.run(taskId, projectId, id, now);
  }
  /**
   * Card 9623e943: record which of the project's stored card policies match `title` for this card. Called by every
   * title chokepoint BEFORE a title is replaced (the OLD title's matches are added), and on create. Reads the RAW
   * stored override like the evaluator; an absent/unreadable list records nothing (a title write must not throw).
   */
  private recordTitlePolicyMatches(taskId: string, projectId: string, title: string): void {
    const raw = (this.getProject(projectId)?.config as { orchestration?: { cardPolicies?: unknown } } | undefined)?.orchestration?.cardPolicies;
    if (raw === undefined) return;
    const parsed = parseCardPolicies(raw);
    if (!parsed.ok) return;
    this.recordCardPolicyMatches(taskId, projectId, matchingCardPolicyIds(parsed.policies, { id: taskId, title }));
  }
  /** Card 9623e943: returns true when a waiver row existed and was removed. */
  deleteCardPolicyWaiver(taskId: string, projectId: string, policyId: string, requirementKind: string): boolean {
    return this.db.prepare("DELETE FROM card_policy_waivers_v2 WHERE task_id = ? AND project_id = ? AND policy_id = ? AND requirement_kind = ?").run(taskId, projectId, policyId, requirementKind).changes > 0;
  }
  /** Waivers granted for `taskId` against `projectId`'s policies only (card 0b165937). */
  listCardPolicyWaivers(taskId: string, projectId: string): { taskId: string; projectId: string; policyId: string; requirementKind: string; reason: string; waivedBy: string; createdAt: string }[] {
    return (this.db.prepare("SELECT task_id, project_id, policy_id, requirement_kind, reason, waived_by, created_at FROM card_policy_waivers_v2 WHERE task_id = ? AND project_id = ?").all(taskId, projectId) as Row[]).map((r) => ({
      taskId: r.task_id as string, projectId: r.project_id as string, policyId: r.policy_id as string, requirementKind: r.requirement_kind as string,
      reason: r.reason as string, waivedBy: r.waived_by as string, createdAt: r.created_at as string,
    }));
  }
  /** Card f9a774c4: every waiver of ONE project in a single query (`project_id = ?`, same scope as listCardPolicyWaivers), keyed by task id. */
  listCardPolicyWaiversForProject(projectId: string): Map<string, { policyId: string; requirementKind: string }[]> {
    const out = new Map<string, { policyId: string; requirementKind: string }[]>();
    for (const r of this.db.prepare("SELECT task_id, policy_id, requirement_kind FROM card_policy_waivers_v2 WHERE project_id = ?").all(projectId) as Row[]) {
      const k = r.task_id as string;
      let a = out.get(k);
      if (!a) { a = []; out.set(k, a); }
      a.push({ policyId: r.policy_id as string, requirementKind: r.requirement_kind as string });
    }
    return out;
  }
  /**
   * Card f9a774c4: batched sibling of listQuestionsForTask for the card-policy status read — the answered|consumed
   * permission Requests of ONE project (`project_id = ?`) in one query, keyed by the RAW stored `task_id` (a full id OR
   * a legacy 8-char prefix; the caller matches exactly as listQuestionsForTask's WHERE does). Only the type/state
   * pre-filter is applied here: the affirmative predicate (chosen option, human-path answer, expiry, ssh) stays the ONE
   * shared JS predicate in orchestration/card-policy.ts.
   */
  listAnsweredPermissionQuestionsForProject(projectId: string): Map<string, Question[]> {
    const out = new Map<string, Question[]>();
    for (const r of this.db.prepare(
      "SELECT * FROM questions WHERE project_id = ? AND type = 'permission' AND state IN ('answered','consumed') AND task_id IS NOT NULL ORDER BY created_at",
    ).all(projectId) as Row[]) {
      const q = toQuestion(r);
      const k = r.task_id as string;
      let a = out.get(k);
      if (!a) { a = []; out.set(k, a); }
      a.push(q);
    }
    return out;
  }
  /**
   * Card 9623e943: the ONE reader of `sessions.review_of_task_id` besides the usage sampler (docs/decisions/
   * 9623e943-*.md amends aaacafe4). Read-only; used solely by the card-policy code-review evidence reader.
   */
  listReviewSessionsOfTask(projectId: string, taskId: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE project_id = ? AND review_of_task_id = ? ORDER BY created_at").all(projectId, taskId) as Row[]).map(toSession);
  }
  /**
   * Every request (any state) connected to ONE task via `task_id`, chronological (created_at) — the
   * backing read for tasks_get's connected-requests summary and the task_requests_list/task_request_get
   * pair (card 988bb585). Deliberately NON-CONSUMING (never touches `state`/`consumed_at`) — the durable,
   * re-readable sibling of pullAnsweredQuestions / pullAnsweredQuestionsForAgent, which drain-and-flip.
   * ALSO filters on `project_id = ?` (CR follow-up, not just `task_id`): `question_ask`'s `taskId` is
   * agent-supplied and never validated against the asking session's own project (questionTool.ts's
   * `buildQuestionAsk`), so a foreign-project question that happens to carry THIS project's task id must
   * never surface here — this is the list/summary path's project-scoping guard, symmetric with
   * `getProjectTaskRequest`'s own `q.projectId !== projectId` check on the single-request get path. Uses
   * `idx_questions_task` (task_id-leading, so the extra project_id filter is applied post-index-lookup).
   *
   * @decision a3f1319f
   *
   * **Legacy prefix-linked rows**: also matches rows whose `task_id` is a legacy
   * 8-char id-PREFIX, not the full 36-char task UUID — see the decision record for why.
   *
   * The
   * `length(task_id) = 8` guard cleanly distinguishes a legacy prefix from a full id (a UUID's first
   * block is always exactly 8 hex chars) so an empty/short `task_id` can't accidentally match everything,
   * and the trailing `-` in the LIKE pattern requires the match land on a UUID block boundary, not just a
   * byte prefix. Non-sargable for the prefix branch (the column, not the literal, carries the wildcard),
   * deliberately — the questions table is small enough that correctness wins over the index here.
   */
  listQuestionsForTask(projectId: string, taskId: string): Question[] {
    return (this.db.prepare(
      `SELECT * FROM questions
       WHERE project_id = ?
         AND (task_id = ? OR (length(task_id) = 8 AND ? LIKE task_id || '-%'))
       ORDER BY created_at`,
    ).all(projectId, taskId, taskId) as Row[]).map(toQuestion);
  }
  /**
   * Batched sibling of listQuestionsForTask, for a caller that needs "does THIS card have a pending
   * Request" for EVERY non-terminal card on a board (idle-watcher.ts's openCards scan, card a193398f) —
   * ONE query for the whole project instead of one listQuestionsForTask call per card (the N+1 that scan
   * used to run). Returns the raw `task_id` values as stored (may be a full task id OR a legacy 8-char
   * PREFIX from before commit a3f1319f) — the caller matches a candidate task id against this set the SAME
   * way listQuestionsForTask does internally (`taskId === id || (prefix.length === 8 && taskId.startsWith(prefix + "-"))`),
   * just once per project instead of once per card.
   */
  listPendingQuestionTaskIds(projectId: string): Set<string> {
    const rows = this.db.prepare(
      "SELECT DISTINCT task_id FROM questions WHERE project_id = ? AND state = 'pending' AND task_id IS NOT NULL",
    ).all(projectId) as { task_id: string }[];
    return new Set(rows.map((r) => r.task_id));
  }
  /**
   * The RELEASE-SET sibling of listPendingQuestionTaskIds (card 275ac184): that one only proves "does
   * task X have SOME pending question", never WHICH one — a caller building a taskId→questionId[] map (to
   * name "answering THIS Request releases THAT card") needs the actual ids, not just a Set membership
   * check. ONE query for the whole project (batched, like listPendingQuestionTaskIds) — never a per-card
   * listQuestionsForTask round trip (the exact N+1 card a193398f removed). Returns raw `taskId` values as
   * stored — may be a full task id OR a legacy 8-char PREFIX from before commit a3f1319f; the caller
   * matches a candidate task id against these the SAME way listQuestionsForTask/listPendingQuestionTaskIds
   * do (`taskId === row.taskId || (row.taskId.length === 8 && taskId.startsWith(row.taskId + "-"))`).
   */
  listPendingQuestionsWithTaskId(projectId: string): { id: string; taskId: string }[] {
    const rows = this.db.prepare(
      "SELECT id, task_id FROM questions WHERE project_id = ? AND state = 'pending' AND task_id IS NOT NULL",
    ).all(projectId) as { id: string; task_id: string }[];
    return rows.map((r) => ({ id: r.id, taskId: r.task_id }));
  }
  /**
   * Every request (any state), newest-first — the backing read for the Platform Auditor's cross-project
   * `requests_list` AND the manager's own project-scoped `requests_list`.
   *
   * @decision 59489267
   *
   * Filters are optional/AND'd; omit all (no `projectId`) for the whole platform — the Auditor's use;
   * the manager surface always passes its own `projectId` so it can never read another project's requests.
   *
   * `stale` (card 5ea0153c, the auto-reap defect) is `true` only for a still-`pending` row whose CURRENT
   * routing target (`session_id` — reparented onto a live successor on every manager/Lead recycle, see
   * `reparentQuestions`) is not live right now (joined `process_state` is neither `'live'` nor
   * `'starting'`). Deliberately a FLAG, never an auto-cancel — prefer flagging over silent cancellation
   * (a moot-LOOKING ask can still be one the owner wants to answer; see the card's own DoD). Recomputed
   * fresh on every read, exactly like `computeFulfillment` — never cached on the row, so a resumed asker
   * clears its own staleness the moment it comes back live. Always `false` for a non-`'pending'` row: an
   * answered/consumed/cancelled request is never "moot," it's already resolved one way or another.
   */
  listQuestionsForAudit(filters: {
    projectId?: string; state?: QuestionState; type?: QuestionType; since?: string; excludeConsumed?: boolean; agentId?: string;
  } = {}): (Question & { agentId: string | null; stale: boolean })[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters.projectId) { clauses.push("q.project_id = ?"); params.push(filters.projectId); }
    if (filters.state) { clauses.push("q.state = ?"); params.push(filters.state); }
    // 'cancelled' is EXCLUDED alongside 'consumed' by default (question_cancel/dismiss's terminal state is
    // retained history exactly like 'consumed'), unless an explicit `state` filter asks for it. A 'notice'
    // gets the SAME dismissal-driven visibility as listOpenQuestions: it stays in this default view until a
    // human dismisses it (`dismissNotices` stamps `dismissed_at`), and opening it (`read_at`) never hides it.
    // Without this, requests_list's default (excludeConsumed) view would keep every dismissed notice
    // forever, unlike the web Inbox's own default view.
    else if (filters.excludeConsumed) {
      clauses.push("(q.state NOT IN ('consumed','cancelled','notice') OR (q.state = 'notice' AND q.dismissed_at IS NULL))");
    }
    if (filters.type) { clauses.push("q.type = ?"); params.push(filters.type); }
    if (filters.since) { clauses.push("q.created_at >= ?"); params.push(filters.since); }
    if (filters.agentId) { clauses.push("s.agent_id = ?"); params.push(filters.agentId); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(
      `SELECT q.*, s.agent_id AS joined_agent_id, s.process_state AS joined_process_state FROM questions q
       LEFT JOIN sessions s ON s.id = q.session_id
       ${where} ORDER BY q.created_at DESC`,
    ).all(...params) as Row[];
    return rows.map((r) => {
      const q = toQuestion(r);
      const processState = (r.joined_process_state as string | null) ?? null;
      const sessionLive = processState === "live" || processState === "starting";
      return { ...q, agentId: (r.joined_agent_id as string | null) ?? null, stale: q.state === "pending" && !sessionLive };
    });
  }
  /**
   * The web decision-inbox's GLOBAL "waiting on me" read (card 8701bdbb, child B): every question across
   * ALL projects/sessions, enriched with the asking agent/project display names + whether the CURRENTLY
   * ROUTED session is still live (for the jump/nudge affordances). By default only the human-actionable
   * states ('pending' + 'answered') PLUS every `type:"notice"` row that has not been dismissed
   * (`dismissed_at IS NULL`) — a notice has nothing pending to show, but it stays in the default view until
   * a human explicitly dismisses it (`dismissNotices`), after which it is History-only (`includeConsumed`).
   * Opening a notice (`markQuestionsRead`, `read_at`) never hides it: `read_at` drives only the unread badge
   * and the attention list, and age plays no part. `includeConsumed` folds in the FULL terminal history — 'consumed',
   * 'cancelled' (question_cancel/dismiss's terminal state is retained history exactly like 'consumed',
   * never a separate bucket), AND EVERY 'notice' regardless of age. Newest-first. LEFT JOINs so a question
   * whose filing/routed session or agent was hard-deleted still lists (name falls back to "?") rather than
   * silently dropping — the human should still see and answer it. Same LEFT JOIN posture for the linked
   * task (card 889ae619, iii-b): `task_id` is a soft, non-FK link (see `Question.taskId`'s own doc), so a
   * dangling id or a null `task_id` both naturally yield `linked_task_column_key`/`linked_task_title` of
   * `NULL` rather than dropping the row.
   *
   * `agent_name` is joined via `filed_by_session_id` (the IMMUTABLE filer), NOT `session_id` (the mutable
   * routing target `reparentQuestions` rewrites on every recycle) — before joining this off `session_id`
   * again.
   *
   * @decision 24a8b8c3
   *
   * `session_process_state`/`session_resumability` stay
   * joined off `session_id` on purpose: those describe the CURRENT routed seat, not who filed it.
   */
  listOpenQuestions(includeConsumed = false): QuestionInboxItem[] {
    const whereClause = includeConsumed
      ? `q.state IN ('pending','answered','consumed','cancelled','notice')`
      : `q.state IN ('pending','answered') OR (q.state = 'notice' AND q.dismissed_at IS NULL)`;
    const params: unknown[] = [];
    const rows = this.db.prepare(
      `SELECT q.*, a.name AS agent_name, p.name AS project_name, s.process_state AS session_process_state,
              s.resumability AS session_resumability, t.column_key AS linked_task_column_key,
              t.title AS linked_task_title
       FROM questions q
       LEFT JOIN sessions s ON q.session_id = s.id
       LEFT JOIN sessions fs ON q.filed_by_session_id = fs.id
       LEFT JOIN agents a ON fs.agent_id = a.id
       LEFT JOIN projects p ON q.project_id = p.id
       LEFT JOIN tasks t ON q.task_id = t.id
       WHERE ${whereClause}
       ORDER BY q.created_at DESC`,
    ).all(...params) as Row[];
    return rows.map(toQuestionInboxItem);
  }
  /**
   * Decisions-relay dedup (card 0c1365d0): batch-read `last_surfaced_state` for the given question ids,
   * keyed by id — a row that was never surfaced (or whose id doesn't exist) is simply absent from the
   * returned map, never a false "" match. Batched (one query for the whole decisions_list page) rather than
   * one lookup per row.
   */
  getQuestionSurfacedSignatures(ids: string[]): Map<string, string> {
    const map = new Map<string, string>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT id, last_surfaced_state FROM questions WHERE id IN (${placeholders})`,
    ).all(...ids) as { id: string; last_surfaced_state: string | null }[];
    for (const r of rows) if (r.last_surfaced_state != null) map.set(r.id, r.last_surfaced_state);
    return map;
  }
  /**
   * Decisions-relay dedup (card 0c1365d0): idempotently stamp a question's last-surfaced signature —
   * pure bookkeeping, never touches `state`/`chosen_option`/`answered_at`/`consumed_at` or any other field
   * a reader relies on. Silently no-ops on a vanished id (a 0-row UPDATE) rather than throwing — this backs
   * a READ tool (decisions_list) and must never be the reason that read fails.
   */
  markQuestionSurfaced(id: string, signature: string, at: string): void {
    this.db.prepare("UPDATE questions SET last_surfaced_state = ?, last_surfaced_at = ? WHERE id = ?").run(signature, at, id);
  }
  /** When this question was last read via the Companion's decisions_list/decision_get (the
   *  `last_surfaced_at` stamp `markQuestionSurfaced` writes), or null if never read / unknown id. Pure read. */
  getQuestionLastSurfacedAt(id: string): string | null {
    const r = this.db.prepare("SELECT last_surfaced_at FROM questions WHERE id = ?").get(id) as { last_surfaced_at: string | null } | undefined;
    return r?.last_surfaced_at ?? null;
  }
  /** One question enriched with the same display fields (the answer page), any state; undefined if unknown.
   *  Same `agent_name`-via-`filed_by_session_id` join as `listOpenQuestions` (card 24a8b8c3) — see that
   *  method's doc for why. */
  getQuestionInboxItem(id: string): QuestionInboxItem | undefined {
    const r = this.db.prepare(
      `SELECT q.*, a.name AS agent_name, p.name AS project_name, s.process_state AS session_process_state,
              s.resumability AS session_resumability, t.column_key AS linked_task_column_key,
              t.title AS linked_task_title
       FROM questions q
       LEFT JOIN sessions s ON q.session_id = s.id
       LEFT JOIN sessions fs ON q.filed_by_session_id = fs.id
       LEFT JOIN agents a ON fs.agent_id = a.id
       LEFT JOIN projects p ON q.project_id = p.id
       LEFT JOIN tasks t ON q.task_id = t.id
       WHERE q.id = ?`,
    ).get(id) as Row | undefined;
    return r ? toQuestionInboxItem(r) : undefined;
  }
  // ---- Card 0e742b2a: SSH compute hosts (hosts/store.ts is the only caller) ----
  listComputeHosts(): ComputeHostRow[] {
    return (this.db.prepare("SELECT * FROM compute_hosts ORDER BY created_at, id").all() as Row[]).map(toComputeHostRow);
  }
  getComputeHost(id: string): ComputeHostRow | undefined {
    const r = this.db.prepare("SELECT * FROM compute_hosts WHERE id = ?").get(id) as Row | undefined;
    return r ? toComputeHostRow(r) : undefined;
  }
  getComputeHostByName(name: string): ComputeHostRow | undefined {
    const r = this.db.prepare("SELECT * FROM compute_hosts WHERE name = ?").get(name) as Row | undefined;
    return r ? toComputeHostRow(r) : undefined;
  }
  insertComputeHost(h: ComputeHostRow): void {
    this.db.prepare(
      "INSERT INTO compute_hosts (id, name, kind, connection_id, os_family, lanes, ram_floor_mb, work_dir, path_prefix, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(h.id, h.name, h.kind, h.connectionId, h.osFamily, h.lanes, h.ramFloorMb, h.workDir, h.pathPrefix, h.createdAt, h.updatedAt);
  }
  updateComputeHost(id: string, patch: { name: string; osFamily: string; lanes: number; ramFloorMb: number; workDir: string | null; pathPrefix: string | null; updatedAt: string }): void {
    this.db.prepare("UPDATE compute_hosts SET name = ?, os_family = ?, lanes = ?, ram_floor_mb = ?, work_dir = ?, path_prefix = ?, updated_at = ? WHERE id = ?")
      .run(patch.name, patch.osFamily, patch.lanes, patch.ramFloorMb, patch.workDir, patch.pathPrefix, patch.updatedAt, id);
  }
  /** Deletes the host row AND every project's enablement of it (the caller deletes the dedicated Connection). */
  deleteComputeHost(id: string): void {
    this.db.prepare("DELETE FROM project_host_settings WHERE host_id = ?").run(id);
    this.db.prepare("DELETE FROM host_jobs WHERE host_id = ?").run(id);
    this.db.prepare("DELETE FROM compute_hosts WHERE id = ?").run(id);
  }
  listHostJobs(hostId: string): HostJobRow[] {
    return (this.db.prepare("SELECT * FROM host_jobs WHERE host_id = ? ORDER BY name").all(hostId) as Row[]).map(toHostJobRow);
  }
  getHostJobByName(hostId: string, name: string): HostJobRow | undefined {
    const r = this.db.prepare("SELECT * FROM host_jobs WHERE host_id = ? AND name = ?").get(hostId, name) as Row | undefined;
    return r ? toHostJobRow(r) : undefined;
  }
  /** Insert or replace-by-(host,name). Reached ONLY from hosts/jobs.ts after validation. */
  putHostJob(j: HostJobRow): void {
    this.db.prepare(
      `INSERT INTO host_jobs (id, host_id, name, description, command, args_json, timeout_sec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(host_id, name) DO UPDATE SET description = excluded.description, command = excluded.command, args_json = excluded.args_json, timeout_sec = excluded.timeout_sec, updated_at = excluded.updated_at`,
    ).run(j.id, j.hostId, j.name, j.description, j.command, JSON.stringify(j.args), j.timeoutSec, j.createdAt, j.updatedAt);
  }
  deleteHostJob(hostId: string, name: string): boolean {
    return this.db.prepare("DELETE FROM host_jobs WHERE host_id = ? AND name = ?").run(hostId, name).changes > 0;
  }
  listProjectHostSettings(projectId: string): ProjectHostSettingRow[] {
    return (this.db.prepare("SELECT * FROM project_host_settings WHERE project_id = ? ORDER BY host_id, role").all(projectId) as Row[]).map(toProjectHostSettingRow);
  }
  listHostSettingsForHost(hostId: string): ProjectHostSettingRow[] {
    return (this.db.prepare("SELECT * FROM project_host_settings WHERE host_id = ? ORDER BY project_id, role").all(hostId) as Row[]).map(toProjectHostSettingRow);
  }
  putProjectHostSetting(s: ProjectHostSettingRow): void {
    this.db.prepare(
      `INSERT INTO project_host_settings (project_id, host_id, role, required, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, host_id, role) DO UPDATE SET required = excluded.required, updated_at = excluded.updated_at`,
    ).run(s.projectId, s.hostId, s.role, s.required ? 1 : 0, s.updatedAt);
  }
  deleteProjectHostSetting(projectId: string, hostId: string, role: string): void {
    this.db.prepare("DELETE FROM project_host_settings WHERE project_id = ? AND host_id = ? AND role = ?").run(projectId, hostId, role);
  }
  /** Card 6f13746c: a (project, repo)'s durable merge-gate interval state (an all-zero state when it has no row yet). */
  getMergeGateState(projectId: string, repoKey = "primary"): MergeGateState {
    const r = this.db.prepare("SELECT * FROM project_merge_gate_state WHERE project_id = ? AND repo_key = ?").get(projectId, repoKey) as Row | undefined;
    return r ? toMergeGateState(r) : emptyMergeGateState();
  }
  /** Every stored (repo → state) row of a project (a human cadence change clears `gateOwed` on ALL of them). */
  listMergeGateStates(projectId: string): { repoKey: string; state: MergeGateState }[] {
    return (this.db.prepare("SELECT * FROM project_merge_gate_state WHERE project_id = ?").all(projectId) as Row[]).map((r) => ({ repoKey: r.repo_key as string, state: toMergeGateState(r) }));
  }
  /** Card 6f13746c: upsert the whole state (synchronous ⇒ the read-modify-write in SessionService is atomic in-process). */
  putMergeGateState(projectId: string, st: MergeGateState, repoKey = "primary"): void {
    this.db.prepare(
      `INSERT INTO project_merge_gate_state (project_id, repo_key, ungated_since_last_pass, gate_owed, last_pass_at, last_pass_sha, recent_json, last_failure_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, repo_key) DO UPDATE SET ungated_since_last_pass = excluded.ungated_since_last_pass, gate_owed = excluded.gate_owed,
         last_pass_at = excluded.last_pass_at, last_pass_sha = excluded.last_pass_sha, recent_json = excluded.recent_json,
         last_failure_json = excluded.last_failure_json, updated_at = excluded.updated_at`,
    ).run(projectId, repoKey, st.ungatedSinceLastPass, st.gateOwed ? 1 : 0, st.lastPassAt, st.lastPassSha, JSON.stringify(st.recent), st.lastFailure ? JSON.stringify(st.lastFailure) : null, new Date().toISOString());
  }
  /**
   * Every PENDING profile→connection grant (credential auto-provisioning v1 binding UX, card 12dc7fc9) —
   * the answered credential questions whose `provision_binding_state` is 'pending'. READ-ONLY display
   * model for the Settings "Pending bindings" queue; never a write path (the grant reuses the human-only
   * profile-edit REST). Each row is enriched with the live connection name/host (via
   * `provision_connection_id`, falling back to the ask-time `provision_target` for a since-revoked
   * connection), the requested profile's current name + whether the connection is ALREADY on its allowlist
   * (grant satisfied), and the asking agent's name. The binding's `profileId` lives inside the
   * `provision_target` JSON (SQL can't JOIN on it), so profile names are resolved via one `listProfiles`
   * map. Newest-answered first; a row without a binding profileId is skipped defensively.
   *
   * `agent_name` is joined via `filed_by_session_id`, NOT `session_id` (@decision e54996a4 — same shape
   * as @decision 24a8b8c3; see that decision record for the fuller pattern). `PendingBinding` carries no
   * session-liveness/routing field that would want the current seat instead, so there's no competing
   * join to reconcile here.
   */
  listPendingBindings(): PendingBinding[] {
    const rows = this.db.prepare(
      `SELECT q.id AS question_id, q.provision_target, q.provision_connection_id, q.project_id,
              q.created_at, q.answered_at,
              c.name AS connection_name, c.host AS connection_host,
              a.id AS agent_id, a.name AS agent_name, a.connections AS agent_connections, p.name AS project_name
       FROM questions q
       LEFT JOIN connections c ON q.provision_connection_id = c.id
       LEFT JOIN sessions fs ON q.filed_by_session_id = fs.id
       LEFT JOIN agents a ON fs.agent_id = a.id
       LEFT JOIN projects p ON q.project_id = p.id
       WHERE q.provision_binding_state = 'pending'
       ORDER BY q.answered_at DESC, q.created_at DESC`,
    ).all() as Row[];
    const profiles = new Map(this.listProfiles().map((pr) => [pr.id, pr] as const));
    const out: PendingBinding[] = [];
    for (const r of rows) {
      const target = r.provision_target ? (JSON.parse(r.provision_target as string) as ProvisionTarget) : null;
      const profileId = target?.binding?.profileId;
      const connectionId = (r.provision_connection_id as string | null) ?? null;
      if (!profileId || !connectionId) continue; // a pending state should always carry both — skip a malformed row
      const profile = profiles.get(profileId);
      out.push({
        questionId: r.question_id as string,
        connectionId,
        connectionName: (r.connection_name as string | null) ?? target?.connection.name ?? connectionId,
        connectionHost: (r.connection_host as string | null) ?? target?.connection.host ?? null,
        profileId,
        profileName: profile?.name ?? profileId,
        // Card afe1bc90: the grant target is the REQUESTING AGENT (the immutable filer), never the profile.
        agentId: (r.agent_id as string | null) ?? null,
        alreadyGranted: (() => { try { return (JSON.parse((r.agent_connections as string) || "[]") as string[]).includes(connectionId); } catch { return false; } })(),
        agentName: (r.agent_name as string | null) ?? "?",
        projectId: r.project_id as string,
        projectName: (r.project_name as string | null) ?? "?",
        requestedAt: (r.answered_at as string | null) ?? (r.created_at as string),
      });
    }
    return out;
  }
  /**
   * Reconcile PENDING bindings to 'applied' at the GRANT boundary (card 12dc7fc9): when the owner saves a
   * profile's connection allowlist (`PUT /api/profiles/:id`), any pending binding requesting exactly that
   * profile→connection is now satisfied and must leave the "Pending bindings" queue. Flips
   * provision_binding_state 'pending'→'applied' for every credential Question whose binding targets
   * `profileId` AND whose provisioned connection is in `connectionIds`. The binding's profileId lives inside
   * the provision_target JSON (SQL can't match on it), so this narrows by connection id in SQL then confirms
   * the profileId in TS. 'applied' is TERMINAL — a later removal of the connection is a separate deliberate
   * action and never reverts it. Only touches 'pending' rows (idempotent; re-saving an already-applied grant
   * is a no-op). Returns the count flipped. An empty `connectionIds` is a fast no-op.
   */
  markBindingsAppliedForAgent(agentId: string, connectionIds: string[]): number {
    if (connectionIds.length === 0) return 0;
    const placeholders = connectionIds.map(() => "?").join(",");
    // Card afe1bc90: keyed on the REQUESTING agent (filed_by_session_id → sessions.agent_id, the immutable
    // filer — decision e54996a4), not on the requested profile.
    const changes = this.db.prepare(
      `UPDATE questions SET provision_binding_state = 'applied'
       WHERE provision_binding_state = 'pending' AND provision_connection_id IN (${placeholders})
         AND filed_by_session_id IN (SELECT id FROM sessions WHERE agent_id = ?)`,
    ).run(...connectionIds, agentId).changes;
    if (changes > 0) this.notifyQuestionsChanged();
    return changes;
  }
  /**
   * The DISTINCT set of connection ids auto-provisioned at a credential-answer boundary (card 193de09e) —
   * every non-null `provision_connection_id` across all questions. The cheap derivation `GET
   * /api/connections` folds into each `ConnectionMetadata.autoProvisioned`. May include ids whose
   * connection row was since revoked — harmless, the caller intersects against the live connection list.
   */
  listAutoProvisionedConnectionIds(): string[] {
    return (this.db.prepare(
      "SELECT DISTINCT provision_connection_id AS id FROM questions WHERE provision_connection_id IS NOT NULL",
    ).all() as Row[]).map((r) => r.id as string);
  }

  // --- companion reminders (Companion Memory & Reminders Design, Surface 2 s3 — the recurring engine) ---
  insertCompanionReminder(r: CompanionReminder): void {
    this.db.prepare(
      `INSERT INTO companion_reminders (id,session_id,cron,prompt,label,route,enabled,created_at)
       VALUES (@id,@sessionId,@cron,@prompt,@label,@route,@enabled,@createdAt)`,
    ).run({
      id: r.id, sessionId: r.sessionId, cron: r.cron, prompt: r.prompt,
      label: r.label ?? null, route: r.route ? JSON.stringify(r.route) : null,
      enabled: r.enabled ? 1 : 0, createdAt: r.createdAt,
    });
  }
  getCompanionReminder(id: string): CompanionReminder | undefined {
    const r = this.db.prepare("SELECT * FROM companion_reminders WHERE id = ?").get(id) as Row | undefined;
    return r ? toCompanionReminder(r) : undefined;
  }
  /** A session's reminders (any enabled state), chronological — the management/REST read (not yet wired). */
  listCompanionRemindersForSession(sessionId: string): CompanionReminder[] {
    return (this.db.prepare("SELECT * FROM companion_reminders WHERE session_id = ? ORDER BY created_at, rowid")
      .all(sessionId) as Row[]).map(toCompanionReminder);
  }
  /** Enabled reminders — the watcher's work set. Scoped to ONE session when given (the controller's
   *  per-session rearm, multi-companion runtime), else every session's (an admin/all-companions read). */
  listEnabledCompanionReminders(sessionId?: string): CompanionReminder[] {
    if (sessionId !== undefined) {
      return (this.db.prepare("SELECT * FROM companion_reminders WHERE session_id = ? AND enabled = 1 ORDER BY created_at, rowid")
        .all(sessionId) as Row[]).map(toCompanionReminder);
    }
    return (this.db.prepare("SELECT * FROM companion_reminders WHERE enabled = 1 ORDER BY created_at, rowid").all() as Row[]).map(toCompanionReminder);
  }
  deleteCompanionReminder(id: string): void {
    this.db.prepare("DELETE FROM companion_reminders WHERE id = ?").run(id);
  }
  setCompanionReminderEnabled(id: string, enabled: boolean): void {
    this.db.prepare("UPDATE companion_reminders SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
  }
  /** Clear ONE reminder's pinned route back to NULL (card d3f9b4d2) — used when the binding its route
   *  named gets unbound, so the next fire falls back to the session's own always-live in-app route
   *  (`fire`'s `reminder.route ?? inAppHomeRoute(...)`, reminders.ts) instead of continuing to target a
   *  chat this session can no longer reach. */
  clearCompanionReminderRoute(id: string): void {
    this.db.prepare("UPDATE companion_reminders SET route = NULL WHERE id = ?").run(id);
  }

  // --- companion voice preferences (Companion Voice epic, VOICE-P1 — the per-route pref store) ---
  /** One route's stored pref, or undefined when none has ever been set (the resolver's default applies). */
  getCompanionVoicePref(sessionId: string, channel: string, chatId: string, senderId: string | null): CompanionVoicePref | undefined {
    const r = this.db.prepare(
      "SELECT * FROM companion_voice_prefs WHERE session_id = ? AND channel = ? AND chat_id = ? AND sender_id = ?",
    ).get(sessionId, channel, chatId, senderId ?? "") as Row | undefined;
    return r ? toCompanionVoicePref(r) : undefined;
  }
  /** A session's stored voice-pref rows (any route) — the human-only REST read. */
  listCompanionVoicePrefsForSession(sessionId: string): CompanionVoicePref[] {
    return (this.db.prepare("SELECT * FROM companion_voice_prefs WHERE session_id = ? ORDER BY created_at, rowid")
      .all(sessionId) as Row[]).map(toCompanionVoicePref);
  }
  /**
   * PARTIAL upsert keyed on (session_id, channel, chat_id, sender_id): a field omitted from `input` keeps
   * its existing stored value (or the column default on first insert) — so `/lang` (which only touches
   * stt_lang/tts_lang) never clobbers a `/voice` toggle already set for the same route, and vice versa.
   */
  upsertCompanionVoicePref(input: {
    sessionId: string; channel: string; chatId: string; senderId: string | null;
    sttLang?: string | null; ttsLang?: string | null; ttsVoice?: string | null; voiceReplies?: "on" | "off" | "auto";
  }): CompanionVoicePref {
    const sid = input.senderId ?? "";
    const existing = this.db.prepare(
      "SELECT * FROM companion_voice_prefs WHERE session_id = ? AND channel = ? AND chat_id = ? AND sender_id = ?",
    ).get(input.sessionId, input.channel, input.chatId, sid) as Row | undefined;
    const now = new Date().toISOString();
    const row: CompanionVoicePref = {
      sessionId: input.sessionId, channel: input.channel, chatId: input.chatId, senderId: input.senderId ?? null,
      sttLang: input.sttLang !== undefined ? input.sttLang : ((existing?.stt_lang as string | null) ?? null),
      ttsLang: input.ttsLang !== undefined ? input.ttsLang : ((existing?.tts_lang as string | null) ?? null),
      ttsVoice: input.ttsVoice !== undefined ? input.ttsVoice : ((existing?.tts_voice as string | null) ?? null),
      voiceReplies: input.voiceReplies !== undefined ? input.voiceReplies : toVoiceMode(existing?.voice_replies),
      createdAt: (existing?.created_at as string) ?? now,
      updatedAt: now,
    };
    this.db.prepare(
      `INSERT INTO companion_voice_prefs (session_id, channel, chat_id, sender_id, stt_lang, tts_lang, tts_voice, voice_replies, created_at, updated_at)
       VALUES (@sessionId, @channel, @chatId, @senderId, @sttLang, @ttsLang, @ttsVoice, @voiceReplies, @createdAt, @updatedAt)
       ON CONFLICT(session_id, channel, chat_id, sender_id) DO UPDATE SET
         stt_lang = @sttLang, tts_lang = @ttsLang, tts_voice = @ttsVoice, voice_replies = @voiceReplies, updated_at = @updatedAt`,
    ).run({ ...row, senderId: sid, voiceReplies: row.voiceReplies });
    return row;
  }

  // --- companion chat history (bug 0f01f234 — the durable store behind the "reload loses the whole
  // conversation" fix). Channel-keyed like companion_voice_prefs; today only the in-app channel writes here. ---
  /**
   * The session's currently OPEN conversation seq (ended_at IS NULL) — lazily opens conversation 1 (or
   * MAX(seq)+1, for the rare case a session has closed conversations but none open — see
   * `startNewCompanionConversation`) if none is open yet, so a brand-new session with zero chat history
   * never needs special-casing. INVARIANT: exactly one open conversation exists per session at a time; this
   * is the ONLY method that opens one, and it is idempotent (a second call with nothing closed in between
   * returns the SAME seq it just opened).
   */
  private currentConversationSeq(sessionId: string): number {
    const open = this.db.prepare("SELECT seq FROM companion_conversations WHERE session_id = ? AND ended_at IS NULL")
      .get(sessionId) as { seq: number } | undefined;
    if (open) return open.seq;
    const max = (this.db.prepare("SELECT MAX(seq) AS m FROM companion_conversations WHERE session_id = ?")
      .get(sessionId) as { m: number | null }).m;
    const seq = (max ?? 0) + 1;
    this.db.prepare("INSERT INTO companion_conversations (session_id, seq, started_at, ended_at) VALUES (?, ?, ?, NULL)")
      .run(sessionId, seq, new Date().toISOString());
    return seq;
  }
  /**
   * Evict whole ARCHIVED (closed) conversations once a session holds more than {@link MAX_RETAINED_CONVERSATIONS}
   * — deletes the oldest closed conversations' companion_messages rows AND their companion_conversations row,
   * never a partial/mid-conversation prune. Called ONLY from `startNewCompanionConversation`, i.e. only at a
   * close/open boundary — never mid-conversation, and never on the currently-open conversation (eviction only
   * ever removes conversations strictly older than the retained-count window, and the just-opened one is
   * always the newest).
   */
  private pruneOldConversations(sessionId: string): void {
    const keep = this.db.prepare("SELECT seq FROM companion_conversations WHERE session_id = ? ORDER BY seq DESC LIMIT ?")
      .all(sessionId, MAX_RETAINED_CONVERSATIONS) as { seq: number }[];
    if (keep.length < MAX_RETAINED_CONVERSATIONS) return; // nothing to evict yet
    const minKeep = Math.min(...keep.map((r) => r.seq));
    this.db.prepare("DELETE FROM companion_messages WHERE session_id = ? AND conversation_seq < ?").run(sessionId, minKeep);
    this.db.prepare("DELETE FROM companion_conversations WHERE session_id = ? AND seq < ?").run(sessionId, minKeep);
  }
  /**
   * The "/new"/"/reset" command's history-ARCHIVE half (@decision 85f62475 — replaces the old
   * delete-everything `clearAllCompanionMessages`): closes the session's currently-open conversation
   * (sets ended_at=now) and opens the next one (seq=MAX+1), then evicts the oldest archived
   * conversation(s) past the retention cap. Every prior-conversation row is RETAINED. The web/Telegram
   * panel still empties immediately (the caller's `pushCleared` fires unconditionally) — only retention
   * differs from the old delete.
   *
   * NO-OP GUARD: if the currently-open conversation has ZERO messages (or none is open yet), this returns
   * WITHOUT closing/opening anything — see the decision record for why this guard exists. The next actual
   * message still lazily opens/reuses the right conversation via `currentConversationSeq` either way.
   */
  startNewCompanionConversation(sessionId: string): void {
    const open = this.db.prepare("SELECT seq FROM companion_conversations WHERE session_id = ? AND ended_at IS NULL")
      .get(sessionId) as { seq: number } | undefined;
    if (open) {
      const { n } = this.db.prepare("SELECT COUNT(*) AS n FROM companion_messages WHERE session_id = ? AND conversation_seq = ?")
        .get(sessionId, open.seq) as { n: number };
      if (n === 0) return; // reuse the still-empty open conversation — nothing to archive
    }
    // Defensive: close→SELECT max→open→prune is multi-statement; wrap it so the sequence is explicitly
    // atomic (better-sqlite3 is sync so behavior is unchanged — this just makes the invariant explicit).
    this.db.transaction(() => {
      const now = new Date().toISOString();
      this.db.prepare("UPDATE companion_conversations SET ended_at = ? WHERE session_id = ? AND ended_at IS NULL")
        .run(now, sessionId);
      const max = (this.db.prepare("SELECT MAX(seq) AS m FROM companion_conversations WHERE session_id = ?")
        .get(sessionId) as { m: number | null }).m;
      this.db.prepare("INSERT INTO companion_conversations (session_id, seq, started_at, ended_at) VALUES (?, ?, ?, NULL)")
        .run(sessionId, (max ?? 0) + 1, now);
      this.pruneOldConversations(sessionId);
    })();
  }
  /** Record ONE chat turn, tagged with the session's CURRENT (open) conversation, then prune to the most
   *  recent {@link MAX_COMPANION_MESSAGES} rows for its (session, channel, conversation) — a ring buffer
   *  enforced on every insert, scoped to the open conversation ONLY (an archived/closed conversation never
   *  receives new rows, so it can never be reached by this prune — see `startNewCompanionConversation`'s
   *  count-based eviction for archived history instead). Callers (companion/controller.ts's inbound hook,
   *  companion/in-app.ts's outbound hook) wrap this in a try/catch: a history-record failure must never break
   *  the reply/inbound path it's mirroring — a dropped history row is acceptable, a dropped reply or a
   *  crashed inbound is not. */
  insertCompanionMessage(m: { id: string; sessionId: string; channel: string; chatId: string; author: "user" | "companion"; text: string; createdAt: string; viaVoice?: boolean; proactive?: boolean }): void {
    // Defensive: open-seq→insert→prune is multi-statement; wrap it so the sequence is explicitly atomic
    // (better-sqlite3 is sync so behavior is unchanged — this just makes the invariant explicit).
    this.db.transaction(() => {
      const conversationSeq = this.currentConversationSeq(m.sessionId);
      this.db.prepare(
        `INSERT INTO companion_messages (id, session_id, channel, chat_id, author, text, created_at, via_voice, conversation_seq, proactive)
         VALUES (@id, @sessionId, @channel, @chatId, @author, @text, @createdAt, @viaVoice, @conversationSeq, @proactive)`,
      ).run({ ...m, viaVoice: m.viaVoice ? 1 : 0, conversationSeq, proactive: m.proactive ? 1 : 0 });
      this.db.prepare(
        `DELETE FROM companion_messages WHERE session_id = ? AND channel = ? AND conversation_seq = ? AND id NOT IN (
           SELECT id FROM companion_messages WHERE session_id = ? AND channel = ? AND conversation_seq = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`,
      ).run(m.sessionId, m.channel, conversationSeq, m.sessionId, m.channel, conversationSeq, MAX_COMPANION_MESSAGES);
    })();
  }
  /** A session's stored chat history for ONE channel, chronological, across EVERY conversation (not scoped to
   *  current) — the "/new"/"/reset" command's history-clear half reads no history, but a test/future caller
   *  scoped to a single channel can. */
  listCompanionMessages(sessionId: string, channel: string): CompanionMessage[] {
    return (this.db.prepare("SELECT * FROM companion_messages WHERE session_id = ? AND channel = ? ORDER BY created_at, rowid")
      .all(sessionId, channel) as Row[]).map(toCompanionMessage);
  }
  /** Timestamp of the owner's most recent INBOUND (author 'user') chat row for one (session, channel), or
   *  null when there is none. Metadata only — never reads the message text. Used to pick which bound
   *  channel the owner most recently messaged from (the exhaustion chat notice's single-target choice). */
  latestCompanionUserMessageAt(sessionId: string, channel: string): string | null {
    const r = this.db.prepare("SELECT MAX(created_at) AS t FROM companion_messages WHERE session_id = ? AND channel = ? AND author = 'user'")
      .get(sessionId, channel) as Row | undefined;
    return (r?.t as string | null | undefined) ?? null;
  }
  /** A session's stored chat history across EVERY channel AND EVERY conversation, chronological (unified
   *  cross-channel chat, card 7d63e200) — an audit/test utility spanning the session's full lifetime.
   *  Interleaves in-app + Telegram (+ any future channel) rows by `created_at` so they render as one merged
   *  conversation; each row still carries its own `channel` for the per-bubble provenance badge. NOT what the
   *  live seed/REST route use post-85f62475 — see `listCurrentCompanionMessages` for the current-conversation-
   *  scoped read those need. */
  listAllCompanionMessages(sessionId: string): CompanionMessage[] {
    return (this.db.prepare("SELECT * FROM companion_messages WHERE session_id = ? ORDER BY created_at, rowid")
      .all(sessionId) as Row[]).map(toCompanionMessage);
  }
  /** A session's stored chat history across EVERY channel, scoped to ONLY its CURRENT (open) conversation —
   *  conversation history (card 85f62475): the human-only REST read (GET /api/companion/messages/:sessionId)
   *  and the web cockpit's reload-persists seed use this so a "/new" boundary is respected — a browser reload
   *  never resurfaces a conversation the owner already archived. Empty (not an error) for a session with no
   *  open conversation (i.e. it has never received a single message). */
  listCurrentCompanionMessages(sessionId: string): CompanionMessage[] {
    const open = this.db.prepare("SELECT seq FROM companion_conversations WHERE session_id = ? AND ended_at IS NULL")
      .get(sessionId) as { seq: number } | undefined;
    if (!open) return [];
    return this.listCompanionMessagesForConversation(sessionId, open.seq);
  }
  /** A session's stored chat history across EVERY channel for ONE specific conversation `seq` — the
   *  fetch-one-conversation half of the history REST surface (GET /api/companion/conversations/:sessionId/:seq).
   *  Empty for an unknown/never-existed seq (the REST layer 404s by checking `listCompanionConversations`
   *  first, not by trusting a non-empty result here). */
  listCompanionMessagesForConversation(sessionId: string, seq: number): CompanionMessage[] {
    return (this.db.prepare("SELECT * FROM companion_messages WHERE session_id = ? AND conversation_seq = ? ORDER BY created_at, rowid")
      .all(sessionId, seq) as Row[]).map(toCompanionMessage);
  }
  /** The session's conversation HISTORY LIST (card 85f62475) — one summary row per conversation that holds at
   *  least one message, newest-first (seq DESC), each with its message count and a short, single-line preview
   *  of its first message (truncated to {@link CONVERSATION_PREVIEW_MAX_CHARS} chars with newlines collapsed
   *  to spaces — the full text is available via `listCompanionMessagesForConversation`). A conversation with
   *  ZERO messages (e.g. two "/new" in a row with nothing sent between) is excluded via the INNER JOIN — there
   *  is nothing meaningful to preview or open for it. The human-only REST read (GET
   *  /api/companion/conversations/:sessionId). */
  listCompanionConversations(sessionId: string): CompanionConversationSummary[] {
    const rows = this.db.prepare(
      `SELECT c.seq AS seq, c.started_at AS startedAt, c.ended_at AS endedAt,
              COUNT(m.id) AS messageCount,
              (SELECT text FROM companion_messages
                 WHERE session_id = c.session_id AND conversation_seq = c.seq
                 ORDER BY created_at, rowid LIMIT 1) AS preview
       FROM companion_conversations c
       JOIN companion_messages m ON m.session_id = c.session_id AND m.conversation_seq = c.seq
       WHERE c.session_id = ?
       GROUP BY c.seq
       ORDER BY c.seq DESC`,
    ).all(sessionId) as { seq: number; startedAt: string; endedAt: string | null; messageCount: number; preview: string | null }[];
    return rows.map((r) => ({
      sessionId, seq: r.seq, startedAt: r.startedAt, endedAt: r.endedAt, messageCount: r.messageCount,
      preview: r.preview === null ? null : truncateConversationPreview(r.preview),
    }));
  }
  /** Wipe a session's stored chat history for ONE channel. Kept for a single-channel-scoped caller/test — not
   *  part of the "/new"/"/reset" flow (that's `startNewCompanionConversation`, which ARCHIVES rather than
   *  deletes, card 85f62475). A no-op (0 rows deleted) is not an error — a fresh companion with no prior
   *  history clears to the same empty state. */
  clearCompanionMessages(sessionId: string, channel: string): void {
    this.db.prepare("DELETE FROM companion_messages WHERE session_id = ? AND channel = ?").run(sessionId, channel);
  }
  /** The LAST reply this companion actually delivered (author='companion'), across every channel and every
   *  conversation — null when it has never sent one. The companion introspection surface (`my_context`,
   *  mcp/orchestration.ts) uses this so the companion can answer "what did you just send, and where" from
   *  real state — `text` doubles as the synthesized clip's transcript when `viaVoice` is true (TTS speaks
   *  exactly the reply text, so there is no separate transcript to store). */
  getLastCompanionDelivery(sessionId: string): CompanionMessage | null {
    const r = this.db.prepare(
      "SELECT * FROM companion_messages WHERE session_id = ? AND author = 'companion' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(sessionId) as Row | undefined;
    return r ? toCompanionMessage(r) : null;
  }
}

function toProject(r0: unknown): Project {
  const r = r0 as Row;
  return {
    id: r.id as string, name: r.name as string,
    repoPath: r.repo_path as string, vaultPath: r.vault_path as string,
    config: JSON.parse((r.config_json as string) || "{}") as ProjectConfigOverride,
    createdAt: r.created_at as string, archivedAt: (r.archived_at as string) ?? null,
    reserved: (r.reserved as number) === 1,
    referenceRepos: JSON.parse((r.reference_repos as string) || "[]") as string[],
    noGateByDesign: (r.no_gate_by_design as number) === 1,
    denyGlobs: JSON.parse((r.deny_globs as string) || "[\"mockups/**\"]") as string[],
    repos: JSON.parse((r.repos as string) || "[]") as RepoRegistryEntry[],
    vaultOnly: (r.vault_only as number) === 1,
  };
}
function toAgent(r0: unknown): Agent {
  const r = r0 as Row;
  return {
    id: r.id as string, projectId: r.project_id as string, name: r.name as string,
    startupPrompt: r.startup_prompt as string, position: r.position as number,
    // null on legacy/plain rows ⇒ resolveProfile maps to today's behavior
    profileId: (r.profile_id as string) ?? null,
    // Agent Runs R1: 0/NULL on legacy rows ⇒ endpoint false + ioSchema null (additive). io_schema is
    // stored as JSON text; parse it back (a corrupt blob never wedges a read → null).
    endpoint: (r.endpoint as number) === 1,
    ioSchema: parseJsonOrNull(r.io_schema as string | null),
    // Card caca806c: THE canonical home for these grants now — [] on legacy/plain rows (additive).
    // malformed/absent degrades to [] = no access, same guard shape as toProfile's own connections/capabilities.
    connections: (() => { try { return JSON.parse((r.connections as string) || "[]") as string[]; } catch { return []; } })(),
    capabilities: (() => { try { return JSON.parse((r.capabilities as string) || "[]") as CapabilityGrant[]; } catch { return []; } })(),
  };
}
/** Parse a nullable JSON text column back to its value; null on absent/empty/corrupt (never throws). */
function parseJsonOrNull(s: string | null | undefined): unknown {
  if (s == null || s === "") return null;
  try { return JSON.parse(s); } catch { return null; }
}
/** Map an api_keys row to the db-internal record (incl. salt+hash). */
function toApiKeyRecord(r0: unknown): ApiKeyRecord {
  const r = r0 as Row;
  return {
    id: r.id as string, projectId: r.project_id as string, name: (r.name as string) ?? "",
    salt: r.salt as string, hash: r.hash as string,
    endpointAgentIds: (parseJsonOrNull(r.endpoint_agent_ids as string) as string[]) ?? [],
    caps: {
      maxConcurrentRuns: (r.max_concurrent_runs as number) ?? null,
      dailyTokenCap: (r.daily_token_cap as number) ?? null,
      dailySpendCap: (r.daily_spend_cap as number) ?? null,
    },
    status: (r.status as ApiKeyStatus) ?? "active",
    createdAt: r.created_at as string, rotatedAt: (r.rotated_at as string) ?? null,
  };
}
/** Strip the secret material — the PUBLIC `ApiKey` surfaced over REST never carries salt/hash. */
function toApiKeyPublic(rec: ApiKeyRecord): ApiKey {
  const { salt: _s, hash: _h, ...pub } = rec;
  return pub;
}
/** Map a gateway_tokens row to the db-internal record (incl. salt+hash). */
function toGatewayTokenRecord(r0: unknown): GatewayTokenRecord {
  const r = r0 as Row;
  return {
    id: r.id as string, name: (r.name as string) ?? "",
    salt: r.salt as string, hash: r.hash as string,
    status: (r.status as GatewayTokenStatus) ?? "active",
    createdAt: r.created_at as string, rotatedAt: (r.rotated_at as string) ?? null,
  };
}
/** Strip the secret material — the PUBLIC `GatewayToken` surfaced over REST never carries salt/hash. */
function toGatewayTokenPublic(rec: GatewayTokenRecord): GatewayToken {
  const { salt: _s, hash: _h, ...pub } = rec;
  return pub;
}
/** Map a companion_pairing_attempts / gateway_auth_attempts row → the shared LockoutState shape
 *  (security/lockout.ts); undefined row ⇒ undefined state (never-failed, mirrors both call sites). */
function rowToLockoutState(r: Row | undefined): LockoutState | undefined {
  if (!r) return undefined;
  return { attempts: r.attempts as number, windowStart: r.window_start as number, lockedUntil: (r.locked_until as number | null) ?? null };
}
/** Map a runs row → AgentRun, parsing the JSON columns (a corrupt blob degrades to null, never throws). */
function toRun(r0: unknown): AgentRun {
  const r = r0 as Row;
  return {
    id: r.id as string, projectId: r.project_id as string, agentId: r.agent_id as string,
    sessionId: (r.session_id as string) ?? null, keyId: (r.key_id as string) ?? null,
    status: r.status as RunStatus,
    input: parseJsonOrNull((r.input_json as string) ?? "null"),
    schema: r.schema_json == null ? null : parseJsonOrNull(r.schema_json as string),
    result: r.result_json == null ? null : parseJsonOrNull(r.result_json as string),
    usage: r.usage_json == null ? null : parseJsonOrNull(r.usage_json as string),
    transcriptRef: (r.transcript_ref as string) ?? null, error: (r.error as string) ?? null,
    webhookUrl: (r.webhook_url as string) ?? null, idempotencyKey: (r.idempotency_key as string) ?? null,
    createdAt: r.created_at as string, startedAt: (r.started_at as string) ?? null, endedAt: (r.ended_at as string) ?? null,
  };
}
function toRunEvent(r0: unknown): RunEvent {
  const r = r0 as Row;
  return {
    id: r.id as string, projectId: r.project_id as string,
    keyId: (r.key_id as string) ?? null, runId: (r.run_id as string) ?? null,
    kind: r.kind as RunEventKind,
    detail: r.detail_json ? (JSON.parse(r.detail_json as string) as Record<string, unknown>) : null,
    createdAt: r.created_at as string,
  };
}
function toProfile(r0: unknown): Profile {
  const r = r0 as Row;
  return {
    id: r.id as string, name: r.name as string,
    role: (r.role as SessionRole) ?? null,
    description: r.description as string,
    allowDelta: JSON.parse((r.allow_delta as string) || "[]") as string[],
    skills: r.skills == null ? null : (JSON.parse(r.skills as string) as string[]),
    model: (r.model as string) ?? null,
    icon: (r.icon as string) ?? null,
    browserTesting: (r.browser_testing as number) === 1,
    documentConversion: (r.document_conversion as number) === 1,
    vaultWrite: (r.vault_write as number) === 1,
    restrictedTools: (r.restricted_tools as number) === 1,
    noCommit: (r.no_commit as number) === 1,
    // Card afe1bc90: profiles.connections/capabilities are DORMANT — never read here (the fan-out
    // migration is their last reader; credential grants live on the agent row).
    // multi-harness epic Phase 1 (card 353f6dc4): NULL ⇒ undefined = "claude" (today's only harness).
    harness: (r.harness as "claude" | "codex" | null) ?? undefined,
    codexProvider: parseCodexProviderColumn(r.codex_provider),
    mailAccess: parseMailAccessColumn(r.mail_access),
  };
}
/**
 * Card dd0f334b: the mail allowlist as stored JSON. An absent/empty list is stored as NULL (never `{"folders":[]}`)
 * so "no access" has ONE representation. Folder entries are re-validated structurally on read AND write.
 */
export function serializeMailAccess(m: MailAccess | null | undefined): string | null {
  const folders = m?.folders?.filter((f) => typeof f?.account === "string" && typeof f?.path === "string") ?? [];
  // Card 20eee6b2: an invalid send grant is dropped (never stored half-valid); a grant with only `send` is kept.
  const send = m?.send ? parseSendGrant(m.send) : undefined;
  if (folders.length === 0 && !send) return null;
  return JSON.stringify({ folders: folders.map((f) => ({ account: f.account, path: f.path })), ...(send ? { send } : {}) });
}
/**
 * FAIL CLOSED: NULL, empty, or ANY malformed/unexpected stored value reads as `undefined` (no mail access) —
 * the opposite default of the codex provider sentinel, because here "no value" is the safe direction.
 */
export function parseMailAccessColumn(raw: unknown): MailAccess | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const v = JSON.parse(raw) as { folders?: unknown; send?: unknown };
    if (!v || !Array.isArray(v.folders)) return undefined;
    const folders = v.folders.filter((f): f is { account: string; path: string } => !!f && typeof f.account === "string" && typeof f.path === "string");
    const send = v.send === undefined ? undefined : parseSendGrant(v.send);
    return folders.length > 0 || send ? { folders, ...(send ? { send } : {}) } : undefined;
  } catch { return undefined; }
}
/** Card 2ef54430: NULL / empty reads as undefined (no custom provider); a NON-empty malformed value reads as an always-invalid sentinel so the spawn fails closed. */
function parseCodexProviderColumn(raw: unknown): CodexProvider | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  // FAIL CLOSED: a non-empty value that does not parse to a provider reads back as an always-invalid sentinel,
  // never as "none" — "none" would let the spawn fall through to codex's DEFAULT (billed) provider, exactly what
  // the card's decision record forbids. The sentinel id fails `codexProviderShapeError` (not a valid id, and not
  // a built-in), so buildCodexProviderArgs returns [] and applyCodexProvider throws.
  const malformed: CodexProvider = { id: "<malformed-stored-value>" };
  try {
    const v = JSON.parse(raw) as CodexProvider;
    return v && typeof v.id === "string" ? v : malformed;
  } catch { return malformed; }
}
function toSession(r0: unknown): Session {
  const r = r0 as Row;
  return {
    id: r.id as string, projectId: r.project_id as string, agentId: r.agent_id as string,
    engineSessionId: (r.engine_session_id as string) ?? null, title: (r.title as string) ?? null,
    reachedReadyAt: (r.reached_ready_at as string) ?? null,
    cwd: r.cwd as string,
    processState: r.process_state as ProcessState, resumability: r.resumability as Resumability,
    busy: (r.busy as number) === 1,
    createdAt: r.created_at as string, lastActivity: r.last_activity as string,
    lastError: (r.last_error as string) ?? null,
    // phase-2 orchestration (null/0 on plain phase-1 rows)
    role: (r.role as SessionRole) ?? null,
    browserTesting: (r.browser_testing as number) === 1,
    documentConversion: (r.document_conversion as number) === 1,
    restrictedTools: (r.restricted_tools as number) === 1,
    noCommit: (r.no_commit as number) === 1,
    // pinned skill subset; NULL ⇒ null = deliver all. Defensive parse: a malformed value degrades to
    // null (deliver all), never throws toSession.
    skills: r.skills == null ? null : (() => { try { return JSON.parse(r.skills as string) as string[]; } catch { return null; } })(),
    // pinned connection-id allowlist; malformed/absent degrades to [] = no access (never "all").
    connections: (() => { try { return JSON.parse((r.connections as string) || "[]") as string[]; } catch { return []; } })(),
    // pinned confined vault-write grant; read LIVE by TaskMcpRouter at vault_write call time (mirrors connections).
    vaultWrite: (r.vault_write as number) === 1,
    // Companion "lead mode"; read LIVE by resolveCompanionGrant on every call (mirrors vaultWrite).
    companionLeadMode: (r.companion_lead_mode as number) === 1,
    // Spawn-origin marker (card 53edd8d5) — see countLiveScheduledManagers.
    scheduledSpawn: (r.scheduled_spawn as number) === 1,
    // pinned registry-capability grants (agent-tooling P4); malformed/absent degrades to [] = none.
    capabilities: (() => { try { return JSON.parse((r.capabilities as string) || "[]") as CapabilityGrant[]; } catch { return []; } })(),
    // pinned vendor-CLI selection (multi-harness epic Phase 1, card 353f6dc4); NULL ⇒ undefined = "claude".
    harness: (r.harness as "claude" | "codex" | null) ?? undefined,
    codexProvider: parseCodexProviderColumn(r.codex_provider),
    // Card dd0f334b: pinned read-only Thunderbird allowlist; NULL/malformed ⇒ undefined (no mail access).
    mailAccess: parseMailAccessColumn(r.mail_access),
    parentSessionId: (r.parent_session_id as string) ?? null,
    taskId: (r.task_id as string) ?? null,
    worktreePath: (r.worktree_path as string) ?? null,
    branch: (r.branch as string) ?? null,
    reviewBaseSha: (r.review_base_sha as string) ?? null,
    cutBaseSha: (r.cut_base_sha as string) ?? null,
    reviewOfTaskId: (r.review_of_task_id as string) ?? null,
    repoKey: (r.repo_key as string | null) ?? null,
    gen: (r.gen as number) ?? 0,
    recycledFrom: (r.recycled_from as string) ?? null,
    ctxInputTokens: (r.ctx_input_tokens as number) ?? null,
    ctxTurns: (r.ctx_turns as number) ?? null,
    turnSeq: (r.turn_seq as number) ?? 0,
    ctxUpdatedAt: (r.ctx_updated_at as string) ?? null,
    model: (r.model as string) ?? null,
    rateLimitedUntil: (r.rate_limited_until as string) ?? null,
    rateLimitDeadline: (r.rate_limit_deadline as string) ?? null,
    rateLimitBailedAt: (r.rate_limit_bailed_at as string) ?? null,
    contextExhaustedAt: (r.context_exhausted_at as string) ?? null,
    ctxWindowTokens: (r.ctx_window_tokens as number) ?? null,
    archivedAt: (r.archived_at as string) ?? null,
    // @decision 963462f5 — genuine TRI-STATE: NULL must stay null (legacy/unknown), never collapse to
    // false like the NOT-NULL boolean columns above.
    forcedPlain: r.forced_plain == null ? null : (r.forced_plain as number) === 1,
    humanInteractive: r.human_interactive == null ? null : (r.human_interactive as number) === 1,
  };
}
function toOrchestrationEvent(r0: unknown): OrchestrationEvent {
  const r = r0 as Row;
  return {
    id: r.id as string, ts: r.ts as string,
    managerSessionId: r.manager_session_id as string,
    workerSessionId: (r.worker_session_id as string) ?? null,
    taskId: (r.task_id as string) ?? null,
    kind: r.kind as OrchestrationEventKind,
    detail: r.detail_json ? (JSON.parse(r.detail_json as string) as Record<string, unknown>) : undefined,
  };
}
/**
 * One row's normalized `detail.repoKey` (default/legacy-omitted → `null`, the primary-repo scope) — the
 * SHARED read {@link Db.latestEventSeqForBranch} and {@link Db.buildLatestEventSeqMap} both use, so they
 * can never drift on this normalization (card dd494a9b). Malformed JSON degrades to `null`, same as an
 * absent `detail_json` — neither function's own `===` comparison can be fooled by that into a false match
 * against a real repoKey string.
 */
function detailRepoKey(detailJson: string | null): string | null {
  if (!detailJson) return null;
  try {
    return (JSON.parse(detailJson) as { repoKey?: string | null }).repoKey ?? null;
  } catch {
    return null;
  }
}
/**
 * The ONE key format {@link Db.buildLatestEventSeqMap} writes and every reader (reconcileOrchestrationOnBoot's
 * Pass A/A2) must read with — a NUL separator so a branch name can never collide with a repoKey value.
 * `null` (the primary-repo scope) gets its OWN leading sentinel (`\u0001`, distinct from the `\u0002`
 * every real repoKey string gets) so it can never collide with a literal empty-string repoKey.
 */
export function latestEventSeqMapKey(branch: string, repoKey: string | null): string {
  return repoKey === null ? `\u0001${branch}\u0000` : `\u0002${branch}\u0000${repoKey}`;
}
/** One session's merge-event presence, as {@link Db.buildWorkerEventPresenceMap} returns it — see that method's own doc. */
export interface WorkerEventPresence {
  hasMergeRequest: boolean;
  /** `${taskId}|${branch}` (via {@link workerEventPresenceKey}) per `merge_done` event; check `.size > 0` for presence. */
  mergeDoneKeys: Set<string>;
  hasMergeRejected: boolean;
}
/**
 * The key format {@link Db.buildWorkerEventPresenceMap}'s `mergeDoneKeys` entries use — mirrors
 * {@link latestEventSeqMapKey}'s own NUL-separated, sentinel-prefixed shape so a taskId can never
 * collide with a branch value, and a `null` taskId/branch gets its own sentinel distinct from "".
 */
export function workerEventPresenceKey(taskId: string | null, branch: string | null): string {
  return `${taskId === null ? "\u0001" : `\u0002${taskId}`}\u0000${branch === null ? "\u0001" : `\u0002${branch}`}`;
}
// Map a schedule-fire event row (LEFT-JOINed with its schedule/agent/project — see listScheduleHistory)
// to the enriched, UI-ready ScheduleHistoryEntry. The join columns are NULL when the schedule (or its
// agent) was deleted after the fire, so every enrichment field is null-safe; `cron` falls back to the
// value the event captured in its own `detail` at fire time.
function toScheduleHistoryEntry(r0: unknown): ScheduleHistoryEntry {
  const r = r0 as Row;
  const detail = r.detail_json ? (JSON.parse(r.detail_json as string) as Record<string, unknown>) : {};
  const projectName = (r.project_name as string | null) ?? null;
  const agentName = (r.agent_name as string | null) ?? null;
  const mgr = (r.manager_session_id as string) || "";
  return {
    id: r.id as string,
    ts: r.ts as string,
    kind: r.kind as ScheduleHistoryEntry["kind"],
    scheduleId: (detail.scheduleId as string | undefined) ?? "",
    scheduleName: (r.schedule_name as string | null) ?? null,
    cron: (r.schedule_cron as string | null) ?? (detail.cron as string | undefined) ?? "",
    agentLabel: projectName && agentName ? `${projectName} / ${agentName}` : null,
    // Only a `schedule_fired` event carries a spawned session (the deferred/failed/missed events store "").
    sessionId: r.kind === "schedule_fired" && mgr ? mgr : null,
    reason: (detail.reason as string | undefined) ?? null,
    error: (detail.error as string | undefined) ?? null,
    dueAt: (detail.dueAt as string | undefined) ?? null,
  };
}
/** {@link Db.countGateEvents}'s return shape (card eb62d585) — mirrors {@link TaskCounts}'s
 *  total/by-dimension split (mcp/tasks.ts), one dimension per breakdown {@link Db.listGateEvents}'s own
 *  filter set already supports: `gateType` (derived from `kind`) and `outcome` (derived from `detail`). */
export interface GateHistoryCounts {
  total: number;
  byGateType: Record<string, number>;
  byOutcome: Record<string, number>;
}
/** {@link Db.countOrchestrationEventsBounded}'s return shape (card eb62d585) — the `events_search`
 *  counterpart to {@link GateHistoryCounts} above, broken down by the one dimension that's a plain column
 *  on every row regardless of `kind` filter: `kind` itself. */
export interface OrchestrationEventCounts {
  total: number;
  byKind: Record<string, number>;
}
/** The JOINed row shape {@link Db.listGateEvents} selects — the raw event columns plus the enrichment
 *  the LEFT JOINs resolve. `agentName`/`taskTitle` compose the worker label; `detailJson` is parsed for
 *  outcome/duration/failingTest. */
interface GateEventJoinRow {
  id: string;
  ts: string;
  kind: string;
  detailJson: string | null;
  taskId: string | null;
  sessionId: string | null;
  projectId: string | null;
  projectName: string | null;
  agentName: string | null;
  branch: string | null;
  taskTitle: string | null;
  /** Card 6ca4b1a0: the SAME `pending_gate_ops.verdict_payload_json` blob `gate_status(opId)` reads,
   *  joined in by this row's own `opId` (extracted from `detailJson`, never a second column) — the ONLY
   *  place `emitCompareReduced`'s real tri-state (true/false, not just true/absent) survives; see
   *  `toGateHistoryRow`'s own doc for why the raw event's `detailJson` alone cannot supply this. `null`
   *  when no `pending_gate_ops` row matches (no opId on this event, or the op was never tombstoned). */
  verdictPayloadJson: string | null;
  /** Card b480dda9: `1` iff a sibling `batch_merge_forfeited` event shares this row's own `opId` — the
   *  WHOLESALE-FORFEIT annotation for a batched merge (see `toGateHistoryRow`'s own doc for why this is
   *  an annotation on the SAME passed row, never a second row). `0`/`null` (SQLite's `NULL` for "no
   *  match") for every other row, including a non-batched one — a `batch_merge_forfeited` event's `opId`
   *  is only ever minted by `mergeBatch`, so it can never coincide with a solo gate's opId in practice,
   *  but the mapper still gates on `batched` defensively rather than trusting that invariant alone. Like
   *  `verdictPayloadJson` above, this column is selected ONLY by {@link Db.listGateEvents}'s own query —
   *  {@link Db.listOrchestrationEventsBounded} shares this row SHAPE but not this SELECT list, so a row
   *  from that method reads this key as `undefined` at runtime (never read there — `toEventForensicsRow`
   *  has no use for it). */
  forfeited: number | null;
}

/** Map a gate-run event kind to the page's three gate types (`build_gate`/`build_gate_retry` → merge). */
function gateTypeForKind(kind: string): GateType {
  if (kind === "worker_gate") return "worker";
  if (kind === "deploy") return "deploy";
  return "merge"; // build_gate | build_gate_retry
}

/** Derive the settled outcome from a gate event's detail. `detail.cancelled === true` is checked FIRST
 *  (@decision 3a6f04cc) — a withdrawn run reached no verdict at all and must never fall through to
 *  `"reject"`. `skipped` is checked BEFORE `passed` (@decision db9b0130) — an inert-diff skip stamps
 *  `passed:true` too (so `gateResult.passed` still drives the merge proceeding) but must never be
 *  reported as a `"pass"` outcome; checking it first means that stamp can never shadow this one.
 *  `detail.mechanismLike === true` is checked next, for the SAME reason — the advisory's own scan/build/
 *  run machinery breaking is neither a pass nor a real rejection, and `settlePendingGateOp` already
 *  settles this SAME run with verdict kind `"error"`.
 *  @decision cee17efe — `gate_history`/`countGateEvents`/the Gates UI must agree with that, never
 *  `"reject"`. Otherwise truthy `passed`/`ok` is a pass; a timed-out run is `timeout`; a signal-killed run
 *  is `kill`; anything else is `reject`. */
function gateOutcomeFromDetail(detail: Record<string, unknown>): GateOutcome {
  if (detail.cancelled === true) return "cancelled";
  if (detail.skipped === true) return "skipped";
  if (detail.mechanismLike === true) return "error";
  if (detail.passed === true || detail.ok === true) return "pass";
  if (detail.timedOut === true) return "timeout";
  if (typeof detail.signal === "string" && detail.signal.length > 0) return "kill";
  return "reject";
}

/** Derive {@link GateHistoryRow.gateRan}.
 *
 *  @decision 3a6f04cc
 *
 *  Checked in order: explicit `gateSpawned`
 *  wins when present; else `reused:true`; else, for a cancelled worker-gate row with no explicit stamp,
 *  `durationMs` being a number as a FALLBACK (an honest "was this admitted before it was cancelled", not
 *  "did a process spawn" — a cancel-before-first-step still stamps a real `durationMs`). Every other
 *  row falls through to `true`. */
function gateRanFromDetail(detail: Record<string, unknown>): boolean {
  if (typeof detail.gateSpawned === "boolean") return detail.gateSpawned;
  if (detail.reused === true) return false;
  if (detail.cancelled === true) return typeof detail.durationMs === "number";
  return true;
}

/** Compose the Gates worker label ("<agent> · <short task title>"). Mirrors the daemon-side
 *  `gateWorkerLabel` (sessions/service.ts) so the active snapshot and this history row render identically. */
function gateHistoryWorkerLabel(agentName: string | null, taskTitle: string | null): string | null {
  const title = taskTitle ? (taskTitle.length > 48 ? `${taskTitle.slice(0, 47)}…` : taskTitle) : undefined;
  if (agentName && title) return `${agentName} · ${title}`;
  return agentName ?? title ?? null;
}

/** Map one JOINed gate event to a {@link GateHistoryRow}. */
function toGateHistoryRow(r: GateEventJoinRow): GateHistoryRow {
  let detail: Record<string, unknown> = {};
  if (r.detailJson) {
    try { detail = JSON.parse(r.detailJson) as Record<string, unknown>; } catch { /* tolerate a bad blob */ }
  }
  const durationMs = typeof detail.durationMs === "number" ? detail.durationMs : null;
  // Card 6ca4b1a0's JOIN, parsed early so `failingTest` below can read it too — see that field's own
  // doc for why `pending_gate_ops.verdict_payload_json` (not the raw event's own `detail`) is the one
  // place a merge op's real diagnostic survives.
  let verdictPayload: Record<string, unknown> = {};
  if (r.verdictPayloadJson) {
    try { verdictPayload = JSON.parse(r.verdictPayloadJson) as Record<string, unknown>; } catch { /* tolerate a bad blob */ }
  }
  const verdictGateDetail = verdictPayload.gateDetail as Record<string, unknown> | undefined;
  const verdictFailingTest = verdictGateDetail && typeof verdictGateDetail.failingTest === "string"
    ? verdictGateDetail.failingTest : null;
  // Card eb9348b0: a real `build_gate`/`build_gate_retry` event's OWN `detail` never carries
  // `failingTest` (by construction — see this field's own doc), but the ALREADY-JOINED
  // `verdict_payload_json` (fetched above for `emitCompareReduced`, not previously mined any further)
  // carries the SAME `gateDetail.failingTest` `gate_status(opId)` would show, whenever a "fail" verdict
  // was settled with one — so falling back to it here costs no new JOIN/column, only recovers what a
  // caller could already reach one `gate_status` hop away. Still `null` when neither source has it: a
  // `"worker"`/`"deploy"` row with no inline `failingTest`, an older row that predates opId-stamping or
  // the merge-verdict-payload widening, a pass/cancelled/skipped verdict (`gateDetail` is fail-only), or
  // a genuine reject whose output carried no recognizable marker.
  const failingTest = typeof detail.failingTest === "string" ? detail.failingTest : verdictFailingTest;
  // Card 3aec1df6 — the reachability key: at the time this comment was first written, `worker_gate`
  // detail_json never carried an opId, and adding it there was named as card 78214063's separate scope.
  // CORRECTED (card 78214063, 2026-08-24): that gap is now closed — card 7d492f8b's `evt` closure in
  // `runWorkerGate` (service.ts) merges `opId` into EVERY `worker_gate` detail unconditionally, landing
  // ~1hr after this file's own `gate_history`-pivot commit, so this comment went stale the same day it
  // was written. This read is kind-agnostic (`typeof detail.opId === "string"`, no `kind` branch) and
  // already picked up `worker_gate` rows correctly the whole time — only this comment was wrong. `deploy`
  // detail_json USED to be in the same never-carries-one bucket too, but card 720bb7ad changed that:
  // `deployOwnProject` now mints an opId and stamps it on its own `deploy` audit event (previously deploy
  // had no correlating id anywhere at all), so a `deploy`-kind row is resolvable here too now.
  // `build_gate`/`build_gate_retry` stamp `opId` explicitly (service.ts's two `evt("build_gate"...)` call
  // sites) so a null-`failingTest` merge row can still be resolved to its full diagnostic via
  // `gate_status(opId)`. `null` only for a row recorded before its own kind's field shipped — every
  // `GATE_HISTORY_KINDS` member now stamps `opId` unconditionally going forward.
  const opId = typeof detail.opId === "string" ? detail.opId : null;
  const outcome = gateOutcomeFromDetail(detail);
  const gateCap = typeof detail.gateCap === "number" ? detail.gateCap : null;
  const concurrentGates = typeof detail.concurrentGates === "number" ? detail.concurrentGates : null;
  // NEVER BACKFILLED (card c6750500) — null for every row recorded before this field shipped, independent
  // of whether `concurrentGates` itself is present on that same row. See GateHistoryRow's own doc.
  const concurrentGatesMax = typeof detail.concurrentGatesMax === "number" ? detail.concurrentGatesMax : null;
  // Card 344ce950: `null` for every row that never attempted a single-file retry (the overwhelming
  // majority) — never fabricated for an older row recorded before this field shipped either, same
  // never-backfilled discipline as `concurrentGatesMax` above.
  const retriedFile = typeof detail.retriedFile === "string" ? detail.retriedFile : null;
  const retryPassed = typeof detail.retryPassed === "boolean" ? detail.retryPassed : null;
  // Code Review, card 67030bb9 finding [3]: `null` whenever a retry was IDENTIFIED (`retriedFile` non-null)
  // or `identifyRetriableTestFiles` was never called at all (the outer "genuine failure" guard was already
  // false) — never fabricated for a row that predates this field either, same never-backfilled discipline
  // as `concurrentGatesMax`/`retriedFile` above.
  const retryDeclineReason = typeof detail.retryDeclineReason === "string" ? detail.retryDeclineReason : null;
  // Card a0d1165c: DERIVED from the event's own `kind`, never a detail-field read — a `build_gate_retry`
  // event IS the transient-kill retry's own admission+verdict by construction (see GateHistoryRow
  // .transientRetried's own doc for why this is a SEPARATE row rather than a fold-onto-attempt-1 field like
  // `retriedFile`/`retryPassed`). `false` for every other kind this function ever sees.
  const transientRetried = r.kind === "build_gate_retry";
  // Deliberately NOT read from `detail` above — it can't tell "genuinely full run" from "reduction never
  // computed".
  //
  // @decision 6ca4b1a0
  //
  // A BATCHED merge gate (`detail.batched === true`) is the one exception — its own `build_gate` event
  // stamps a genuine DECIDABLE tri-state directly in `detail` instead, so recovering it from `detail` is
  // safe ONLY for this one kind.
  //
  // @decision 3d2afb53
  const emitCompareReduced = typeof verdictPayload.emitCompareReduced === "boolean"
    ? verdictPayload.emitCompareReduced
    : (detail.batched === true && typeof detail.emitCompareReduced === "boolean") ? detail.emitCompareReduced : null;
  // Card fd0d34da: the coarse WHY behind a `null` `emitCompareReduced` — SAME two-producer fallback shape
  // as `emitCompareReduced` itself immediately above (`verdictPayload` for a solo merge,
  // `detail.batched === true` for a batch — see `deriveBatchGateVerdict`'s own doc for why a batch never
  // reaches `verdictPayload` for these facts at all). NOT re-gated on `emitCompareReduced === null` here —
  // the producer already guarantees the two are mutually exclusive (this field is only ever stamped
  // alongside a `notApplicable:true` verdict, which is exactly when `emitCompareReduced` itself is left
  // unstamped) — see `PendingGateOpVerdict.emitCompareNotApplicableKind`'s own doc for the full contract.
  // `null` for every row that predates this card, same never-backfilled discipline as `concurrentGatesMax`.
  const emitCompareNotApplicableKind = typeof verdictPayload.emitCompareNotApplicableKind === "string"
    ? (verdictPayload.emitCompareNotApplicableKind as EmitCompareNotApplicableKind)
    : (detail.batched === true && typeof detail.emitCompareNotApplicableKind === "string")
      ? (detail.emitCompareNotApplicableKind as EmitCompareNotApplicableKind)
      : null;
  // Code Review, card d422e279 CORRECTION: these two used to fall back to `verdictPayload` ONLY, on the
  // premise that `emitCompareReduced`'s own `detail` fallback (immediately above) was "a non-factor for
  // THIS field specifically" — true only because a batch could never actually decide `eligible:true` at
  // all (the repoPath/HEAD bug card d422e279 fixed made `computeEmitCompareGate` structurally unable to
  // ever see a batch's real diff — see that fix's own doc, sessions/service.ts). Now that a batch CAN
  // reduce, these two need the SAME `detail.batched === true` fallback `emitCompareReduced` already has,
  // for the identical reason (a non-batched row's own legacy `detail` shape was never produced with these
  // in mind) — without it, the first genuinely-reduced batch row read `emitCompareReduced:true` with BOTH
  // of these left `null`, violating GateHistoryRow's own documented pairing invariant (shared/types.ts:
  // "present together or both null, never one without the other") on the exact instrument this card was
  // diagnosed from. Both still gated on `emitCompareReduced === true` (never merely "present in the
  // payload") — the producer only ever stamps these two alongside a `true` reduced flag, so this mirrors
  // that pairing defensively rather than trusting an already-redundant payload shape.
  const emitCompareIdenticalCount = emitCompareReduced === true
    ? (typeof verdictPayload.emitCompareIdenticalCount === "number"
      ? verdictPayload.emitCompareIdenticalCount
      : (detail.batched === true && typeof detail.emitCompareIdenticalCount === "number") ? detail.emitCompareIdenticalCount : null)
    : null;
  const emitCompareTestFiles = emitCompareReduced === true
    ? (Array.isArray(verdictPayload.emitCompareTestFiles)
      ? verdictPayload.emitCompareTestFiles as string[]
      : (detail.batched === true && Array.isArray(detail.emitCompareTestFiles)) ? detail.emitCompareTestFiles as string[] : null)
    : null;
  // Card 10fd660b: project the BATCHED-merge shape the Gates page had no way to see. A `merge_batch`
  // run carries `branch:null`/`taskId:null` HONESTLY (no single branch exists) and its subject session
  // is the MANAGER, so the JOIN above yields `branch:null` + a bare agent-name `workerLabel` — a shape
  // indistinguishable from a broken row until these three fields exist. ⛔ Deliberately does NOT
  // back-fill `branch` with a synthesized value (a joined string, the first branch, the batch worktree
  // name): that null pair IS the batch discriminator other readers key on, and faking it would corrupt
  // them. Read straight off this event's own `detail` — `mergeBatch`'s `evtBatch` stamps `batched:true`
  // + `branchCount` in the payload and `branches` on EVERY batch event (see its own call site).
  const batched = detail.batched === true;
  // ⚠️ `detail.branchCount` is `landedCount`, the POST-ASSEMBLY count — NEVER `detail.branches.length`,
  // which is the REQUESTED set captured before assembly and over-reports after a conflict drop-out
  // (the denominator trap recorded on card cf0e2e3b). The two are projected as SEPARATE fields for
  // exactly that reason; a consumer that wants "3 of 4" reads both, never one twice.
  const branchCount = batched && typeof detail.branchCount === "number" ? detail.branchCount : null;
  const batchBranches = batched && Array.isArray(detail.branches)
    ? (detail.branches as unknown[]).flatMap((b) => {
        const name = (b as { branch?: unknown } | null)?.branch;
        return typeof name === "string" && name.length > 0 ? [name] : [];
      })
    : null;
  // Card b480dda9: an ANNOTATION on this SAME row, not a second row — the gate genuinely passed (or
  // failed) and `outcome`/`passed` above stay exactly what they were; this only adds the LATER fact that
  // main advanced mid-gate and the whole batch was abandoned (every candidate fell back to its own
  // individual gate). Sourced from `r.forfeited` (the correlated-subquery match on this row's own opId —
  // see `listGateEvents`'s own doc), gated on `batched` for the same defensive reason `branchCount`/
  // `batchBranches` are: a forfeit event's opId is only ever minted by `mergeBatch`, so it cannot
  // genuinely coincide with a non-batch row, but nothing here relies on that alone.
  const batchForfeited = batched && r.forfeited === 1;
  // Card 55cd3538: echoed straight from `detail.fallbackOfBatchOpId` (stamped unconditionally onto every
  // event `confirmWorkerMerge`'s own `evt` closure emits — sessions/service.ts) — deliberately NOT gated
  // on `batched` the way the four fields above are: a fallback confirm's OWN row is never itself a batch
  // row (`batched` reads `false` for it — see `GateDescriptor.fallbackOfBatchOpId`'s own doc, this is a
  // per-BRANCH merge, not the batch's own gate run), so gating on `batched` here would zero this out on
  // every row it's actually meant to identify. `null` for every ordinary solo merge and for the batch's
  // own gate row alike — non-null ONLY on one of `mergeBatch`'s own per-branch fallback confirms.
  const fallbackOfBatchOpId = typeof detail.fallbackOfBatchOpId === "string" ? detail.fallbackOfBatchOpId : null;
  return {
    id: r.id,
    gateType: gateTypeForKind(r.kind),
    outcome,
    projectId: r.projectId,
    projectName: r.projectName,
    sessionId: r.sessionId,
    taskId: r.taskId,
    branch: r.branch,
    workerLabel: gateHistoryWorkerLabel(r.agentName, r.taskTitle),
    durationMs,
    endedAt: r.ts,
    failingTest,
    opId,
    passed: outcome === "pass",
    gateRan: gateRanFromDetail(detail),
    gateCap,
    concurrentGates,
    concurrentGatesMax,
    // Card 0e742b2a: a run on a compute host carries its `where` (and the host's own outcome) so a remote pass is never read as a
    // plain worker pass and host-busy / host-lost never read as a plain reject. `null` for every local row (never backfilled).
    where: typeof detail.where === "string" ? detail.where : null,
    hostOutcome: typeof detail.hostOutcome === "string" ? detail.hostOutcome : null,
    retriedFile,
    retryPassed,
    retryDeclineReason,
    transientRetried,
    emitCompareReduced,
    emitCompareNotApplicableKind,
    // Card e8df2659: read from the `build_gate` event's own `skipReason` (both the inert docs-only skip and the
    // human-only gate-disabled skip stamp it), so /api/gates/history can tell the two apart.
    skipReason: typeof detail.skipReason === "string" ? detail.skipReason : null,
    overrideReason: typeof detail.overrideReason === "string" ? detail.overrideReason : null,
    redSelfCheckOpId: typeof detail.redSelfCheckOpId === "string" ? detail.redSelfCheckOpId : null,
    gatedTip: typeof detail.gatedTip === "string" ? detail.gatedTip : typeof detail.settleHead === "string" ? detail.settleHead : null,
    emitCompareIdenticalCount,
    emitCompareTestFiles,
    batched,
    branchCount,
    batchBranches,
    batchForfeited,
    fallbackOfBatchOpId,
    // Card bd9a483b: `runUngatedLandingCheck` stamps this directly onto its OWN `worker_gate` event (never
    // shared with the landing's own merge opId) — see GateHistoryRow.landingCheckOnly's doc.
    landingCheckOnly: detail.landingCheckOnly === true,
    // Card cee17efe: `runOneDistImporterCheck` stamps this directly onto its OWN `worker_gate` event —
    // see GateHistoryRow.distImporterCheckOnly's own doc.
    distImporterCheckOnly: detail.distImporterCheckOnly === true,
  };
}

/** One row of {@link Db.listOrchestrationEventsBounded}'s result — the generic (kind-agnostic) sibling of
 *  {@link GateHistoryRow}: the raw event (id/ts/kind/detail/taskId) plus the SAME project/agent/branch/
 *  task-title enrichment `listGateEvents` computes, without the gate-specific outcome/duration/failingTest
 *  derivation (a non-gate kind's `detail` shape varies too widely to normalize into those fields). */
export interface EventForensicsRow {
  id: string;
  ts: string;
  kind: string;
  detail: Record<string, unknown> | undefined;
  taskId: string | null;
  taskTitle: string | null;
  /** Card 7fcb586a: named `loomSessionId` (never a bare `sessionId`) — this is the DAEMON's own
   *  session-row id (COALESCE(worker_session_id, manager_session_id), both Loom-namespaced), never the
   *  underlying engine's own session id. See `Session`'s session-id naming policy doc in `@loom/shared` (packages/shared/src/types.ts) for the naming rule this
   *  follows. Deliberately NOT renamed on the shared {@link GateEventJoinRow}/{@link GateHistoryRow} this
   *  is derived from — `gate_history`'s own output keeps its existing `sessionId` field unchanged; only
   *  this events_search-facing projection was in scope for the rename. */
  loomSessionId: string | null;
  projectId: string | null;
  projectName: string | null;
  agentName: string | null;
  branch: string | null;
}

/** Map one JOINed event row (the SAME {@link GateEventJoinRow} shape `listGateEvents` selects) to a
 *  kind-agnostic {@link EventForensicsRow} — no outcome/duration derivation, since those are gate-specific. */
function toEventForensicsRow(r: GateEventJoinRow): EventForensicsRow {
  let detail: Record<string, unknown> | undefined;
  if (r.detailJson) {
    try { detail = JSON.parse(r.detailJson) as Record<string, unknown>; } catch { /* tolerate a bad blob */ }
  }
  return {
    id: r.id, ts: r.ts, kind: r.kind, detail, taskId: r.taskId, taskTitle: r.taskTitle,
    loomSessionId: r.sessionId, projectId: r.projectId, projectName: r.projectName,
    agentName: r.agentName, branch: r.branch,
  };
}

/**
 * Card 022659ac — parser for the legacy `deferred_until_task_id` column (read only by the one-shot edge backfill, card 3df86c87). A `null` column reads
 * null. Text starting with "[" is treated as the new multi-blocker JSON-array format and parsed; a
 * 1-element array normalizes to a bare string (mirrors the write side's own collapse, so an array never
 * survives a round-trip at length 1), a genuine 2+-element array of strings returns as-is, and anything
 * else (malformed JSON, a non-string-array — should never happen since only serializeDeferredUntilTaskId
 * ever writes this column, but a read path must never throw on a corrupted blob any more than
 * deferred_items' own parse does below) degrades to treating the raw text as a single legacy id rather
 * than throwing or silently dropping the value. Anything NOT starting with "[" is returned unchanged as
 * a bare id string — this is the legacy/single-blocker path, and it is deliberately NOT run through
 * JSON.parse at all: every real single-blocker row on this board (all 8 checked, card 022659ac) is a bare
 * uuid, which is not valid JSON, so parsing it unconditionally would throw on exactly the rows this
 * tolerance exists to protect.
 */
function parseDeferredUntilTaskId(raw: string | null | undefined): string | string[] | null {
  if (raw == null) return null;
  if (raw.startsWith("[")) {
    try {
      const arr = JSON.parse(raw) as unknown;
      if (Array.isArray(arr) && arr.every((x) => typeof x === "string")) {
        if (arr.length === 0) return null;
        return arr.length === 1 ? (arr[0] as string) : (arr as string[]);
      }
    } catch { /* fall through — treat as a legacy bare id, never throw */ }
  }
  return raw;
}

/**
 * Card 74716cfb — write-side counterpart to {@link parseDeferredUntilEvent}: collapse a `DeferredUntilEvent`
 * (or null/undefined) into the single TEXT value the `deferred_until_event` column stores. `updateProjectTask`
 * (mcp/tasks.ts) is the ONE place that validates `kind`/`key` before this is ever called — this function
 * trusts its input the same way `serializeDeferredUntilTaskId` does, and stores a plain JSON object (never
 * an array, unlike that sibling — there is no multi-value shape here to collapse).
 */
function serializeDeferredUntilEvent(v: Task["deferredUntilEvent"]): string | null {
  return v ? JSON.stringify(v) : null;
}

/**
 * Card 74716cfb — read-side counterpart to {@link serializeDeferredUntilEvent}. `null`/missing reads
 * null (the byte-identical-to-today case for every card that predates this field). A corrupted or
 * malformed blob (should never happen — only the serializer above ever writes this column, but a read
 * path must never throw on a bad value any more than `deferred_items`'/`deferred_until_task_id`'s own
 * parses do) degrades to `null` rather than throwing or surfacing a half-shaped object.
 */
function parseDeferredUntilEvent(raw: string | null | undefined): Task["deferredUntilEvent"] {
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed && typeof parsed === "object" &&
      ((parsed as { kind?: unknown }).kind === "gate-fail-naming" || (parsed as { kind?: unknown }).kind === "request-answered") &&
      typeof (parsed as { key?: unknown }).key === "string" && (parsed as { key: string }).key.length > 0
    ) {
      return { kind: (parsed as { kind: "gate-fail-naming" | "request-answered" }).kind, key: (parsed as { key: string }).key };
    }
  } catch { /* corrupted blob — degrade to null, never throw */ }
  return null;
}

/** Card 3df86c87 — one `task_relations` row. */
export interface TaskRelationRow {
  id: string; projectId: string; fromTaskId: string; toTaskId: string; type: TaskRelationType; declared: boolean; gatesDeferral: boolean; released: boolean; createdAt: string;
}
function toRelationRow(r0: unknown): TaskRelationRow {
  const r = r0 as Row;
  return {
    id: r.id as string, projectId: r.project_id as string, fromTaskId: r.from_task_id as string, toTaskId: r.to_task_id as string,
    type: r.type as TaskRelationType, declared: (r.declared as number) === 1, gatesDeferral: (r.gates_deferral as number) === 1,
    released: (r.released as number) === 1, createdAt: r.created_at as string,
  };
}
function toTask(r0: unknown, deferralIds?: string[]): Task {
  const r = r0 as Row;
  return {
    id: r.id as string, projectId: r.project_id as string, title: r.title as string,
    body: r.body as string, columnKey: r.column_key as string, position: r.position as number,
    priority: (r.priority as Task["priority"]) ?? "p2",
    held: (r.held as number) === 1,
    deferred: (r.deferred as number) === 1,
    // Card 3df86c87: the frozen legacy column is NEVER read here — the alias is projected from the
    // gates_deferral edges (see Db.loadDeferralIds), a bare string for one blocker, an array for several.
    deferredUntilTaskId: deferralIds && deferralIds.length > 0 ? (deferralIds.length === 1 ? deferralIds[0]! : deferralIds) : null,
    parentId: (r.parent_id as string | null) ?? null,
    deferredStuck: (r.deferred_stuck as number | null) === 1,
    deferredAt: (r.deferred_at as string | null) ?? null,
    deferredReason: (r.deferred_reason as string | null) ?? null,
    // Card 0d4bc3f0 — legacy/never-deferred rows read `deferred_items` as NULL; parse failure (a
    // corrupted blob) degrades to [] rather than throwing, same fail-safe posture as tags parsing below.
    deferredItems: (() => {
      try { return JSON.parse((r.deferred_items as string | null) || "[]") as Task["deferredItems"]; } catch { return []; }
    })(),
    deferredUntilEvent: parseDeferredUntilEvent(r.deferred_until_event as string | null),
    heldBy: (r.held_by as Task["heldBy"]) ?? null,
    heldRequestId: (r.held_request_id as string | null) ?? null,
    repoKey: (r.repo_key as string | null) ?? null,
    mergedSha: (r.merged_sha as string | null) ?? null,
    mergedRepoKey: (r.merged_repo_key as string | null) ?? null,
    mergedDate: (r.merged_date as string | null) ?? null,
    mergedVerification: (r.merged_verification as Task["mergedVerification"]) ?? null,
    mergedStampSource: (r.merged_stamp_source as Task["mergedStampSource"]) ?? null,
    createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    version: (r.version as number) ?? 1,
  };
}
/** REJECTED shape returned by {@link Db.upsertProjectMemory} (never thrown) when a free-text field on
 *  the row carries an ESC/C0/C1 control byte. `field` names which column; `index` is a 0-based character
 *  offset into that field's OWN string (never a byte offset into the whole row) — like
 *  {@link findControlCharViolation} itself, this never carries the offending bytes, only class + position,
 *  so a rejection can be logged/returned without echoing untrusted content. See
 *  {@link Db.upsertProjectMemory}'s own doc comment (card ea5fb00a) for why this check lives here. */
export interface ProjectMemoryControlCharRejection {
  rejected: true;
  field: "key" | "title" | "text" | "tags" | "triggerGlob" | "requestIds" | "expiresAt";
  byteClass: ControlByteClass;
  index: number;
  error: string;
}

/** Scans every free-text column {@link Db.upsertProjectMemory} would otherwise write, in a fixed
 *  deterministic order (`key`, `title`, `text`, each `tags` entry, `triggerGlob`, `expiresAt`, each
 *  `requestIds` entry), returning the FIRST ESC/C0/C1 violation found or `null` if all are clean. `key`
 *  is checked even though the agent-facing `memory_write` path (mcp/memory.ts's `KEY_RE`) already
 *  restricts it upstream — the raw e2e test-seed route (gateway/server.ts) binds a caller-supplied `key`
 *  with no such check, and this function runs inside the ONE function both paths call, so neither can
 *  bypass it. `expiresAt` is checked here too (card 57a91801) even though `memory_write`'s own date-
 *  format validation already rejects anything that wouldn't parse as a date — a control byte that
 *  somehow survives that (a raw e2e seed/DB-direct writer) must not reach the stored column either.
 *
 * @decision ea5fb00a — `requestIds` IS checked here: a linked id renders DIRECTLY into a kickoff-visible
 * annotation line on the "not found" path (project-memory-request-links.ts), so it's a free-text injection
 * surface like the others, not the opaque-id exception this card originally assumed. See its own record.
 */
function findProjectMemoryControlCharRejection(input: {
  key: string; title?: string; text: string; tags?: string[]; triggerGlob?: string; requestIds?: string[]; expiresAt?: string;
}): ProjectMemoryControlCharRejection | null {
  const candidates: { field: ProjectMemoryControlCharRejection["field"]; value: string }[] = [
    { field: "key", value: input.key },
    { field: "title", value: input.title ?? "" },
    { field: "text", value: input.text },
    ...(input.tags ?? []).map((t) => ({ field: "tags" as const, value: t })),
    { field: "triggerGlob", value: input.triggerGlob ?? "" },
    { field: "expiresAt", value: input.expiresAt ?? "" },
    ...(input.requestIds ?? []).map((id) => ({ field: "requestIds" as const, value: id })),
  ];
  for (const { field, value } of candidates) {
    const violation = findControlCharViolation(value);
    if (!violation) continue;
    return {
      rejected: true,
      field,
      byteClass: violation.byteClass,
      index: violation.index,
      error: `project memory "${field}" contains a rejected ${violation.byteClass} control byte at character ` +
        `index ${violation.index} (measured in the value as stored — after trimming, for a field that is ` +
        "trimmed before reaching this check) — control/escape bytes have no legitimate role in a memory " +
        "note and are never accepted; remove it and retry (the offending byte itself is not echoed here)",
    };
  }
  return null;
}

function toProjectMemoryEntry(r0: unknown): ProjectMemoryEntry {
  const r = r0 as Row;
  return {
    id: r.id as string, projectId: r.project_id as string, key: r.key as string,
    title: (r.title as string) ?? "", text: r.text as string,
    pinned: (r.pinned as number) === 1,
    tags: (() => { try { return JSON.parse((r.tags as string) || "[]") as string[]; } catch { return []; } })(),
    createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    lastRetrievedAt: (r.last_retrieved_at as string | null) ?? null,
    retrievalCount: (r.retrieval_count as number) ?? 0,
    version: (r.version as number) ?? 1,
    requestIds: (() => {
      const raw = r.request_ids as string | null;
      if (!raw) return null;
      try {
        return JSON.parse(raw) as string[];
      } catch {
        return null;
      }
    })(),
    // Card aeec1880 — '' (the column's own DEFAULT, and every pre-existing/legacy row) ⇒ null ("no
    // predicate"), mirroring the row-shape convention already used for title's own "" default elsewhere.
    triggerGlob: (r.trigger_glob as string | null) || null,
    // Card 57a91801 — same "" ⇒ null ("never expires") convention as triggerGlob immediately above.
    expiresAt: (r.expires_at as string | null) || null,
    lastWriter: toMemoryWriter(r.last_writer_session_id, r.last_writer_role, r.last_writer_agent),
  };
}
/** Card 06fe6061 — NULL session id ⇒ explicit `null` ("writer unknown"), never a guess. */
function toMemoryWriter(sessionId: unknown, role: unknown, agent: unknown): ProjectMemoryWriter | null {
  if (typeof sessionId !== "string" || !sessionId) return null;
  return { sessionId, role: typeof role === "string" ? role : null, agentName: typeof agent === "string" ? agent : null };
}
function toProjectMemoryHistoryEntry(r0: unknown): ProjectMemoryHistoryEntry {
  const r = r0 as Row;
  return {
    id: r.id as string, projectId: r.project_id as string, key: r.key as string,
    version: r.version as number, oldText: r.old_text as string, newText: r.new_text as string,
    updatedAt: r.updated_at as string,
    writer: toMemoryWriter(r.writer_session_id, r.writer_role, r.writer_agent),
  };
}
/** Shared tokenizer behind {@link ftsProjectMemoryQuery} and {@link findNearDuplicateProjectMemory}'s
 *  coverage computation: word tokens, drop short (<3 char) tokens, dedupe, lowercase, cap at 32 (small-
 *  corpus queries never need more; keeps the query cheap). `[]` ⇒ "nothing to search for". */
function tokenizeForProjectMemoryFts(text: string): string[] {
  const tokens = (text.match(/[\p{L}\p{N}_]+/gu) ?? []).filter((t) => t.length >= 3).slice(0, 32);
  return Array.from(new Set(tokens.map((t) => t.toLowerCase())));
}

function quoteFtsTokens(tokens: string[]): string {
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

/** Turn free-form kickoff/task text into a safe FTS5 MATCH query: quote each token as an FTS5 string
 *  literal (doubling embedded quotes) and OR them together — so prose containing FTS5-special characters
 *  (quotes, hyphens, colons, boolean keywords) can never throw a query-syntax error, and any matching
 *  token surfaces a note. Empty/all-short-token input ⇒ "" (the caller's "nothing to search for" signal). */
function ftsProjectMemoryQuery(text: string): string {
  return quoteFtsTokens(tokenizeForProjectMemoryFts(text));
}

/** Card b1f34988 — the top FTS5 hit for a near-duplicate CANDIDATE query, plus a coverage fraction: how
 *  many of the query's own tokens are textually present (case-insensitive substring) in the matched
 *  note's title+text. `score` is the raw `bm25()` value (SQLite's convention: more negative = more
 *  relevant), so a near-duplicate check compares `score <= threshold`, not `>=`. */
export interface NearDuplicateCandidate {
  key: string;
  score: number;
  coverage: number;
}
function toPresetPrompt(r0: unknown): PresetPrompt {
  const r = r0 as Row;
  return {
    id: r.id as string, label: r.label as string, prompt: r.prompt as string,
    position: r.position as number,
    createdAt: r.created_at as string, updatedAt: r.updated_at as string,
  };
}
function toCompanionBinding(r0: unknown): CompanionBinding {
  const r = r0 as Row;
  return {
    sessionId: r.session_id as string, channel: r.channel as string, chatId: r.chat_id as string,
    scope: (r.scope as CompanionBinding["scope"]) ?? "dm",
    createdAt: (r.created_at as string) ?? "",
    flaggedNonPrivate: Number(r.flagged_non_private ?? 0) !== 0,
  };
}
function toCompanionAllowedSender(r0: unknown): CompanionAllowedSender {
  const r = r0 as Row;
  return {
    id: r.id as string, sessionId: r.session_id as string, channel: r.channel as string,
    senderId: r.sender_id as string, label: (r.label as string | null) ?? null,
    createdAt: (r.created_at as string) ?? "",
  };
}
function toCompanionCapabilityGrant(r0: unknown): CompanionCapabilityGrant {
  const r = r0 as Row;
  let config: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse((r.config_json as string | null) ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
  } catch { /* corrupt blob ⇒ empty config, never throws (mirrors getPlatformConfig) */ }
  return {
    id: r.id as string, sessionId: r.session_id as string, capability: r.capability as string,
    projectId: (r.project_id as string | null) ?? null,
    mode: ((r.mode as string) === "act" ? "act" : "read"),
    config, createdAt: r.created_at as string,
  };
}
/** Normalize a stored `voice_replies` cell to the tri-state mode: a legacy VOICE-P1 row stores it as the
 *  INTEGER 0/1 (SQLite may hand back either the number or its string form depending on the driver path),
 *  a VOICE-P4 row stores 'on'/'off'/'auto' directly. See the companion_voice_prefs schema comment (db.ts). */
function toVoiceMode(raw: unknown): "on" | "off" | "auto" {
  if (raw === "on" || raw === "off" || raw === "auto") return raw;
  return raw === 1 || raw === "1" ? "on" : "off";
}
function toCompanionVoicePref(r0: unknown): CompanionVoicePref {
  const r = r0 as Row;
  const senderId = r.sender_id as string;
  return {
    sessionId: r.session_id as string, channel: r.channel as string, chatId: r.chat_id as string,
    senderId: senderId.length > 0 ? senderId : null,
    sttLang: (r.stt_lang as string | null) ?? null,
    ttsLang: (r.tts_lang as string | null) ?? null,
    ttsVoice: (r.tts_voice as string | null) ?? null,
    voiceReplies: toVoiceMode(r.voice_replies),
    createdAt: (r.created_at as string) ?? "", updatedAt: (r.updated_at as string) ?? "",
  };
}
function toCompanionMessage(r0: unknown): CompanionMessage {
  const r = r0 as Row;
  return {
    id: r.id as string, sessionId: r.session_id as string, channel: r.channel as string, chatId: r.chat_id as string,
    author: r.author as CompanionMessage["author"], text: r.text as string, createdAt: (r.created_at as string) ?? "",
    viaVoice: (r.via_voice as number | undefined) === 1,
    conversationSeq: (r.conversation_seq as number | undefined) ?? 1,
    proactive: (r.proactive as number | undefined) === 1,
  };
}
/** Collapse a preview candidate to one line and cap its length (card 85f62475's conversation-list preview). */
function truncateConversationPreview(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > CONVERSATION_PREVIEW_MAX_CHARS
    ? `${oneLine.slice(0, CONVERSATION_PREVIEW_MAX_CHARS)}…`
    : oneLine;
}
function toCompanionConfigRow(r0: unknown): CompanionConfigRow {
  const r = r0 as Row;
  return {
    sessionId: r.session_id as string, botTokenBlob: r.bot_token_blob as string,
    channel: (r.channel as string) ?? "telegram", allowedChatId: r.allowed_chat_id as string,
    chatScope: (r.chat_scope as CompanionConfigRow["chatScope"]) ?? "dm",
    heartbeatIntervalMinutes: (r.heartbeat_interval_minutes as number) ?? 0,
    heartbeatPrompt: (r.heartbeat_prompt as string | null) ?? null,
    enabled: (r.enabled as number) !== 0,
    provisioned: (r.provisioned as number) === 1,
    name: (r.name as string | null) ?? "",
    createdAt: (r.created_at as string) ?? "", updatedAt: (r.updated_at as string) ?? "",
    lastChatReplyTurnSeq: (r.last_chat_reply_turn_seq as number | null) ?? null,
    zeroReplyAlertTurnSeq: (r.zero_reply_alert_turn_seq as number | null) ?? null,
    bindingsSeeded: (r.bindings_seeded as number) === 1,
    autoRecycleOnExhaustion: (r.auto_recycle_on_exhaustion as number | undefined) === 1,
  };
}
function toConnectionRow(r0: unknown): ConnectionRow {
  const r = r0 as Row;
  return {
    id: r.id as string, name: r.name as string, host: r.host as string,
    authScheme: r.auth_scheme as ConnectionAuthScheme, secretBlob: r.secret_blob as string,
    createdAt: (r.created_at as string) ?? "",
    provider: (r.provider as string | null) ?? null,
    clientId: (r.client_id as string | null) ?? null,
    authUrl: (r.auth_url as string | null) ?? null,
    tokenUrl: (r.token_url as string | null) ?? null,
    scopes: (r.scopes as string | null) ?? null,
    tokenExpiresAt: (r.token_expires_at as string | null) ?? null,
    oauthNeedsReauth: (r.oauth_needs_reauth as number | null) === 1,
    projectId: (r.project_id as string | null) ?? null,
    sshPort: (r.ssh_port as number | null) ?? null,
    sshUser: (r.ssh_user as string | null) ?? null,
    sshHostKeyFingerprint: (r.ssh_host_key_fingerprint as string | null) ?? null,
    // Fail CLOSED on an unexpected NULL (read-only), never fail open — `=== 1` would decode a NULL as
    // false (read-write); `!== 0` decodes NULL/1 as true and only an explicit 0 as false.
    sshReadOnly: (r.ssh_read_only as number | null) !== 0,
    sshShellSyntax: (r.ssh_shell_syntax as number | null) === 1,
    sshCommandAllowlist: (r.ssh_command_allowlist as string | null) ?? "[]",
    sshRiskyPatterns: (r.ssh_risky_patterns as string | null) ?? "[]",
    // Fail CLOSED the other way: NULL/0/anything-but-1 means https only.
    allowPlainHttp: (r.allow_plain_http as number | null) === 1,
    apiKeyHeader: (r.api_key_header as string | null) ?? null,
    mailConfig: (r.mail_config as string | null) ?? null,
  };
}
/** Canonical (lexicographically smaller-id-first) ordering for a symmetric project_links pair. */
function canonicalProjectLinkPair(projectAId: string, projectBId: string): { a: string; b: string } {
  return projectAId <= projectBId ? { a: projectAId, b: projectBId } : { a: projectBId, b: projectAId };
}
function toProjectLink(r0: unknown): ProjectLink {
  const r = r0 as Row;
  return {
    id: r.id as string, projectAId: r.project_a_id as string, projectBId: r.project_b_id as string,
    createdAt: (r.created_at as string) ?? "",
  };
}
function toCapabilityDefRow(r0: unknown): CapabilityDefRow {
  const r = r0 as Row;
  let passEnv: string[] = [];
  try {
    const parsed = JSON.parse((r.pass_env_json as string) ?? "[]");
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) passEnv = parsed;
  } catch { /* malformed row — degrade to no extra allow-list keys, never throw */ }
  return {
    id: r.id as string, slug: r.slug as string, name: r.name as string, description: (r.description as string) ?? "",
    transport: r.transport as "stdio" | "http", kind: r.kind as CapabilityProvisionKind,
    provisionJson: r.provision_json as string, toolAllowlistJson: (r.tool_allowlist_json as string) ?? "[]",
    wantsScratchDir: (r.wants_scratch_dir as number) === 1, requiresConnection: (r.requires_connection as number) === 1,
    secretEnvVar: (r.secret_env_var as string) ?? null, passEnv, createdAt: (r.created_at as string) ?? "",
  };
}
function toPresetPromptSuggestion(r0: unknown): PresetPromptSuggestion {
  const r = r0 as Row;
  return {
    id: r.id as string, label: r.label as string, prompt: r.prompt as string,
    rationale: (r.rationale as string | null) ?? null,
    status: r.status as PresetPromptSuggestion["status"],
    position: r.position as number,
    createdAt: r.created_at as string, updatedAt: r.updated_at as string,
  };
}
function toSchedule(r0: unknown): Schedule {
  const r = r0 as Row;
  const cron = r.cron as string;
  return {
    id: r.id as string,
    // Legacy rows (pre-name) read NULL → derive a friendly default from the cron so the model's `name`
    // is always a non-empty string. A blank stored value falls back the same way (defensive).
    name: ((r.name as string | null) ?? "").trim() || describeCron(cron),
    agentId: r.agent_id as string, cron,
    enabled: (r.enabled as number) === 1,
    nextFireAt: r.next_fire_at as string, lastFiredAt: (r.last_fired_at as string) ?? null,
    createdAt: r.created_at as string,
    kind: (r.kind as Schedule["kind"]) ?? "manager", // legacy rows (pre-P5) → manager
    prompt: (r.prompt as string | null) ?? null,
    lastDeferredAt: (r.last_deferred_at as string) ?? null,
    lastDeferredReason: (r.last_deferred_reason as string) ?? null,
    createdBy: (r.created_by as Schedule["createdBy"]) ?? null, // legacy rows (pre-acd3c688) → null
  };
}
function toWake(r0: unknown): Wake {
  const r = r0 as Row;
  const routeJson = r.route as string | null | undefined;
  return {
    id: r.id as string, sessionId: r.session_id as string,
    wakeAt: r.wake_at as string, note: r.note as string, createdAt: r.created_at as string,
    ...(routeJson ? { route: JSON.parse(routeJson) as Wake["route"] } : {}),
  };
}
function toPollJob(r0: unknown): PollJob {
  const r = r0 as Row;
  return {
    id: r.id as string, connectionId: r.connection_id as string, path: r.path as string,
    method: r.method as string, intervalMs: r.interval_ms as number,
    nextPollAt: r.next_poll_at as string, lastPolledAt: (r.last_polled_at as string) ?? null,
    itemsPath: r.items_path as string, idPath: r.id_path as string,
    cursorJson: (r.cursor_json as string) ?? null,
    mode: r.mode as PollJob["mode"], sessionId: (r.session_id as string) ?? null,
    agentId: (r.agent_id as string) ?? null, enabled: (r.enabled as number) === 1,
    consecutiveFailures: r.consecutive_failures as number, lastError: (r.last_error as string) ?? null,
    createdAt: r.created_at as string,
  };
}
function toEventTrigger(r0: unknown): EventTrigger {
  const r = r0 as Row;
  return {
    id: r.id as string, eventKind: r.event_kind as EventTrigger["eventKind"],
    projectId: (r.project_id as string) ?? null, mode: r.mode as EventTrigger["mode"],
    targetSessionId: (r.target_session_id as string) ?? null, agentId: (r.agent_id as string) ?? null,
    enabled: (r.enabled as number) === 1, lastSeq: r.last_seq as number,
    lastFiredAt: (r.last_fired_at as string) ?? null, createdAt: r.created_at as string,
  };
}
function toWebhookEndpointRow(r0: unknown): WebhookEndpointRow {
  const r = r0 as Row;
  return {
    id: r.id as string, path: r.path as string, name: r.name as string,
    sourceType: r.source_type as WebhookSourceType, secretBlob: r.secret_blob as string,
    mode: r.mode as WebhookEndpointRow["mode"],
    targetSessionId: (r.target_session_id as string) ?? null, agentId: (r.agent_id as string) ?? null,
    enabled: (r.enabled as number) === 1, createdAt: r.created_at as string,
    lastFiredAt: (r.last_fired_at as string) ?? null,
  };
}
/**
 * Manager review finding, second pass (post-af08f7e8, the rotation blocker): the ONE win-ordering rule for
 * delivered_credentials rows sharing an env var — oldest `delivered_at` first, tie-broken by `id` (the
 * PRIMARY KEY, so it can never itself tie) — shared by `listDeliveredCredentials`'s JS sort AND cited by
 * `effectiveShadowFor`'s SQL query doc, so both compute the SAME winner as the real delivery path
 * (`listCredentialSessionEnvSources`'s `ORDER BY delivered_at ASC, id ASC`). Plain string comparison
 * (never `localeCompare`, which is locale-sensitive and can disagree with SQLite's own BINARY collation on
 * these ASCII ISO-8601 timestamps/UUIDs) — an earlier version used `localeCompare` here against a bare
 * `ORDER BY delivered_at ASC` in SQL, two DIFFERENT orderings on the one surface whose entire job is
 * telling a human which row is currently effective.
 */
function winnerOfLiveDeliveredCredentials(a: Row, b: Row): number {
  const ad = a.delivered_at as string, bd = b.delivered_at as string;
  if (ad !== bd) return ad < bd ? -1 : 1;
  const ai = a.id as string, bi = b.id as string;
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}
// Card af08f7e8: intentionally does NOT map `secret_blob` — this is the human-only read/list shape for
// delivered_credentials, and unlike toQuestion's one deliberate credentialByteLength carve-out (below),
// this surface carries NOTHING derived from the ciphertext or plaintext at all (per this card's own review
// condition — no value that could reconstruct or approximate the secret).
function toDeliveredCredentialSummary(r0: unknown, effShadow: { effective: boolean; shadowedBy: string | null }): DeliveredCredentialSummary {
  const r = r0 as Row;
  // Card f44cc187 — computed LIVE from the stored name on every read, independent of whether the
  // once-per-row `credential_undeliverable` notice (markCredentialUndeliverableNotified) has fired yet:
  // a widened deny list can silently de-provision a row that was perfectly valid when it was asked, and
  // this is how a human sees that WITHOUT waiting for the next spawn to resolve (and thus notify) it.
  const deliverable = isValidCredentialEnvVarName(r.credential_env_var as string);
  // Code Review follow-up (card f44cc187, round 3): `effShadow.effective` alone only says "wins among its
  // live siblings" — it says nothing about whether this row's own name is one `resolveCredentialSessionEnv`
  // will actually deliver. ANDing `deliverable` in here means the REST summary can never say a reserved row
  // is the one "effective"ly delivering: a winner whose name is reserved reads `effective:false` too, same
  // as every sibling sharing that now-invalid name (deliverable depends only on the shared env-var string,
  // so this never disagrees with a sibling's own deliverable value).
  const effective = effShadow.effective && deliverable;
  return {
    id: r.id as string, projectId: r.project_id as string, credentialEnvVar: r.credential_env_var as string,
    sourceQuestionId: (r.source_question_id as string | null) ?? null,
    deliveredAt: r.delivered_at as string,
    revokedAt: (r.revoked_at as string | null) ?? null,
    revokedBy: (r.revoked_by as "human" | null) ?? null,
    revokedReason: (r.revoked_reason as string | null) ?? null,
    deliverable, reason: deliverable ? null : "reserved-name",
    effective, shadowedBy: effShadow.shadowedBy,
  };
}
// NOTE: intentionally does NOT map `secret_blob` — the envelope-encrypted credential ciphertext must
// never flow into the agent-reachable `Question` object (question_pull's payload, the web JSON API, the
// companion decisions-relay). It stays a db.ts-internal column, touched only by answerCredentialQuestion.
// The ONE derived exception is `credentialByteLength` below — a SIZE, computed from the ciphertext's own
// structure without ever decrypting it, never the blob or the plaintext itself (card 82b22817).
function toQuestion(r0: unknown): Question {
  const r = r0 as Row;
  const optionsJson = r.options_json as string | null | undefined;
  return {
    id: r.id as string, sessionId: r.session_id as string, projectId: r.project_id as string,
    type: (r.type as QuestionType | null) ?? "decision",
    title: r.title as string, body: r.body as string,
    options: optionsJson ? (JSON.parse(optionsJson) as string[]) : null,
    recommendation: (r.recommendation as string | null) ?? null,
    taskId: (r.task_id as string | null) ?? null,
    permissionAction: (r.permission_action as string | null) ?? null,
    permissionScopeHint: (r.permission_scope as PermissionScope | null) ?? null,
    permissionExpiresAt: (r.permission_expires_at as string | null) ?? null,
    decidedScope: (r.decided_scope as PermissionScope | null) ?? null,
    decidedExpiresAt: (r.decided_expires_at as string | null) ?? null,
    answeredVia: (r.answered_via as "human" | null) ?? null,
    credentialEnvVar: (r.credential_env_var as string | null) ?? null,
    // Card 82b22817: a SIZE AS STORED only, derived from the ciphertext's own length — never the
    // plaintext, and NEVER a decryptability/delivery check (code-review correction: `secretEnvelopeByteLength`
    // validates the envelope's 4-part STRUCTURE, not its auth tag, so a tampered-but-structurally-intact
    // blob still reports a real number here even though `resolveCredentialSessionEnv` will fail to decrypt
    // it and silently drop it at every spawn — see this field's own doc on `Question` for the honest limit).
    // Null for a provisioned row (secret_blob is deliberately NULL there, see answerCredentialQuestion
    // above) and null for a STRUCTURALLY malformed blob (a corrupt row should surface as "unknown").
    credentialByteLength: r.type === "credential" && r.secret_blob
      ? (() => { try { return secretEnvelopeByteLength(r.secret_blob as string); } catch { return null; } })()
      : null,
    provisionTarget: r.provision_target ? (JSON.parse(r.provision_target as string) as ProvisionTarget) : null,
    fulfillmentTarget: r.fulfillment_target ? (JSON.parse(r.fulfillment_target as string) as FulfillmentTarget) : null,
    provisionConnectionId: (r.provision_connection_id as string | null) ?? null,
    provisionBindingState: (r.provision_binding_state as "pending" | "applied" | null) ?? "none",
    state: r.state as QuestionState,
    chosenOption: (r.chosen_option as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    createdAt: r.created_at as string,
    answeredAt: (r.answered_at as string | null) ?? null,
    consumedAt: (r.consumed_at as string | null) ?? null,
    cancelledReason: (r.cancelled_reason as string | null) ?? null,
    cancelledBy: (r.cancelled_by as "agent" | "human" | null) ?? null,
    cancelledAt: (r.cancelled_at as string | null) ?? null,
    escalatedAt: (r.escalated_at as string | null) ?? null,
    acknowledgedUntil: (r.acknowledged_until as string | null) ?? null,
    // Card cb7d6998 — null on a legacy row (predates this column) means "unknown," permanently; never
    // fall back to session_id here (that would silently re-introduce the exact bug this column exists to
    // fix, since session_id is the mutable routing target, not the filer).
    filedBySessionId: (r.filed_by_session_id as string | null) ?? null,
    readAt: (r.read_at as string | null) ?? null,
    dismissedAt: (r.dismissed_at as string | null) ?? null,
    attachments: toQuestionAttachments(r.id as string, r.attachments_json as string | null),
  };
}
/**
 * Card 432765ab — parse `questions.attachments_json`'s internal `StoredQuestionAttachment[]` shape and
 * project it down to the PUBLIC `QuestionAttachment[]` every read surface serializes: `storedFilename`/
 * `originalPath` are dropped here, never carried onto the `Question` object (mirrors how `toQuestion`
 * never maps `secret_blob`). `available` is computed LIVE (an `fs.existsSync` against the store path),
 * never stored — consistent with the GC child card (6f27469b) removing files out from under an
 * unchanged row. `[]` for a legacy/attachment-less row (null column), never null.
 */
function toQuestionAttachments(questionId: string, json: string | null): QuestionAttachment[] {
  if (!json) return [];
  // A corrupt or malformed row (manual DB tampering, or a bug) must never throw on every inbox read —
  // this column is otherwise ONLY ever written by this daemon's own JSON.stringify of a real array
  // (never by an agent-facing writer), so either failure here is unexpected; log it and degrade to "no
  // attachments" rather than taking the whole read down with it.
  let stored: StoredQuestionAttachment[];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) {
      console.warn(`[db] question ${questionId}: attachments_json did not parse to an array, treating as no attachments`);
      return [];
    }
    stored = parsed as StoredQuestionAttachment[];
  } catch (err) {
    console.warn(`[db] question ${questionId}: attachments_json failed to parse, treating as no attachments: ${(err as Error).message}`);
    return [];
  }
  const dir = questionAttachmentDir(questionId);
  // One fs.existsSync per attachment, per read — cheap and BOUNDED by orchestration.attachmentMaxCount
  // (see HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS, mcp/platform.ts, for the live resolved value), so this
  // can never scale past "a few stat calls per row," regardless of how many rows a caller reads at once.
  return stored.map((a) => ({
    id: a.id, label: a.label, kind: projectedAttachmentKind(a.kind, a.storedFilename), sizeBytes: a.sizeBytes, imageDimensions: a.imageDimensions,
    available: fs.existsSync(path.join(dir, a.storedFilename)),
    openedAt: a.openedAt,
  }));
}
// A question row already carrying the joined display columns (agent_name / project_name /
// session_process_state / session_resumability) → the QuestionInboxItem the web reads. A LEFT-JOINed row
// with a hard-deleted asking session/agent yields null names (→ "?") and a null process_state (→ not live).
function toQuestionInboxItem(r0: unknown): QuestionInboxItem {
  const r = r0 as Row;
  const state = r.session_process_state as string | null | undefined;
  const resumability = r.session_resumability as string | null | undefined;
  return {
    ...toQuestion(r),
    agentName: (r.agent_name as string | null) ?? "?",
    projectName: (r.project_name as string | null) ?? "?",
    sessionLive: state === "live" || state === "starting",
    // Confirmed gone for good: the row was hard-deleted (state is null — the LEFT JOIN found nothing) or
    // a resume attempt already proved this session's engine transcript/worktree missing (resumability
    // flips to 'dead' in resume(), see sessions/service.ts). A merely stopped/archived/parked session
    // (state exited, resumability 'unknown'/'resumable') is NOT orphaned — it recovers on a later resume.
    sessionOrphaned: state == null || resumability === "dead",
    linkedTaskColumnKey: (r.linked_task_column_key as string | null) ?? null,
    linkedTaskTitle: (r.linked_task_title as string | null) ?? null,
  };
}
function toCompanionReminder(r0: unknown): CompanionReminder {
  const r = r0 as Row;
  const routeJson = r.route as string | null | undefined;
  return {
    id: r.id as string, sessionId: r.session_id as string, cron: r.cron as string,
    prompt: r.prompt as string, label: (r.label as string | null) ?? null,
    route: routeJson ? (JSON.parse(routeJson) as CompanionReminder["route"]) : null,
    enabled: (r.enabled as number) === 1, createdAt: r.created_at as string,
  };
}

function toComputeHostRow(r: Row): ComputeHostRow {
  return {
    id: r.id as string, name: r.name as string, kind: "ssh", connectionId: r.connection_id as string,
    osFamily: (r.os_family === "macos" ? "macos" : "linux"), lanes: r.lanes as number, ramFloorMb: r.ram_floor_mb as number,
    workDir: (r.work_dir as string | null) ?? null, pathPrefix: (r.path_prefix as string | null) ?? null, createdAt: r.created_at as string, updatedAt: r.updated_at as string,
  };
}
function toHostJobRow(r: Row): HostJobRow {
  let args: JobArgSpec[] = [];
  try { const p = JSON.parse(String(r.args_json)); if (Array.isArray(p)) args = p as JobArgSpec[]; } catch { /* a corrupt cell yields no args; a job with required-arg-less command still validates */ }
  return {
    id: r.id as string, hostId: r.host_id as string, name: r.name as string, description: (r.description as string) ?? "", command: r.command as string,
    args, timeoutSec: r.timeout_sec as number, createdAt: r.created_at as string, updatedAt: r.updated_at as string,
  };
}
/** An unknown stored role is NOT coerced to a real one (a coerced "extra-leg" could turn a row into a required gate leg): it is
 *  kept as an unrecognised value that no `enabledHosts` role filter matches, and `required` is forced off on it. */
function toProjectHostSettingRow(r: Row): ProjectHostSettingRow {
  const known = r.role === "offload" || r.role === "extra-leg" || r.role === "jobs";
  return {
    projectId: r.project_id as string, hostId: r.host_id as string, role: (known ? r.role : `unknown:${String(r.role)}`) as HostRole,
    required: known && r.required === 1, updatedAt: r.updated_at as string,
  };
}
/** Card 6f13746c: a `project_merge_gate_state` row → the pure {@link MergeGateState} (tolerates a corrupt JSON cell). */
function toMergeGateState(r: Row): MergeGateState {
  const parse = <T>(raw: unknown, fallback: T): T => { try { return typeof raw === "string" ? (JSON.parse(raw) as T) : fallback; } catch { return fallback; } };
  return {
    ungatedSinceLastPass: Number(r.ungated_since_last_pass) || 0,
    gateOwed: !!r.gate_owed,
    lastPassAt: (r.last_pass_at as string | null) ?? null,
    lastPassSha: (r.last_pass_sha as string | null) ?? null,
    recent: parse<MergeGateOutcomeEntry[]>(r.recent_json, []),
    lastFailure: parse<MergeGateState["lastFailure"]>(r.last_failure_json, null),
  };
}
