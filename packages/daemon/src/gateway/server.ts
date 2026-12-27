import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { decideStaticDotfile, tryRealDistRoot } from "./static-dotfile-guard.js";
import { maskErrorAnswers } from "./shown-errors.js";
import type { WebSocket } from "ws";
import type { TerminalInput, TerminalControl, ShellTerminal, Project, Agent, Task, ProjectConfigOverride, ProjectConfigHistoryEntry, Schedule, ApiKey, ApiKeyCaps, ApiKeyStatus, GatewayTokenStatus, UsageHistory, SessionUsageHistory, ScheduleHistoryPage, CompanionRoute, UsageSample, AgentRun, RunStatus, Session, SessionRole, ProcessState, Wake, PollJob, EventTrigger, EventTriggerEventKind, WebhookSourceType, OrchestrationEventKind, QuestionType, QuestionAttachmentKind, PermissionScope, PermissionAnswer, ProvisionTarget, FulfillmentTarget, ServerFleetMessage, ClientFleetMessage, RepoRegistryEntry, ProjectRemoteControlView } from "@loom/shared";
import { readUserRemoteControlSetting } from "../pty/claude-config.js";
import { NO_COMPOSER_TEXT, POLICY_REQUIREMENT_KINDS, resolveConfig, resolveMergeGateCadence, resolveCodescapeConfig, columnKeyForRole, byRecentlyDone, describeCron, redactSessionEnvInConfig, redactAlertWebhookInConfig, PERMISSION_ANSWERS, PERMISSION_SCOPES, EVENT_TRIGGER_EVENT_KINDS, WEBHOOK_SOURCE_TYPES, SESSION_ROLES, ALL_ORCHESTRATION_EVENT_KINDS, WS_CLOSE_POLICY_VIOLATION, gatewayTokenCloseReason, SHELL_LOOPBACK_ONLY_CLOSE_REASON } from "@loom/shared";
import type { CompanionRestrictedTools } from "@loom/shared";
import { FleetHub } from "./fleet-hub.js";
import { WS_CLOSE_TRY_AGAIN_LATER, closeSlowSocket } from "./slow-socket.js";
import { GatewayTokenSocketRegistry } from "./token-sockets.js";
import { resolveWebDistDir, isLoomDev, PORT, expandTilde, projectWorkDir, measureDirBytesBoundedAsync, ARCHIVE_WORK_DIR_MEASURE_BOUNDS, questionAttachmentDir, PRE_PURGE_BACKUP_DIR } from "../paths.js";
import { QUESTION_ID_RE, ATTACHMENT_ID_RE, attachmentServeContentType, resolveStoredAttachmentFile, attachmentContentDisposition, deriveAttachmentKind, sanitizeBasename } from "../mcp/attachments.js";
import { deleteProjectWorkDir } from "../projects/work-dir.js";
import { PRESET_LABEL_MAX, PRESET_PROMPT_MAX, validatePresetField, validatePresetSuggestion } from "../presetValidation.js";
import { takePrePurgeBackup } from "../orchestration/db-backup.js";
import { loomVersion, isPackagedInstall } from "../version.js";
import { buildServedStatusAsync, currentWebBundle } from "../served-status.js";
import type { UpdateStatus } from "../update/check.js";
import { nextFireAt, nextFireTimes } from "../orchestration/cron.js";
import { MIN_POLL_INTERVAL_MS } from "../orchestration/poll.js";
import { batchedDbPolicyEvidence, evaluateProjectCardPolicyStatus, policyIdIsConfigured, projectStoresCardPolicies, resolveWrittenCardPolicyIds } from "../orchestration/card-policy.js";
import { flushMcpCalls, mcpCallStats } from "../mcp/call-record.js";
import { readTranscript, readArchivedTranscript, archivedTranscriptExists, archivedSnapshotIds, engineTranscriptExists, deleteProjectArchives, pageTranscript, TranscriptNotReadableError, type TranscriptTurn } from "../sessions/transcript.js";
import { TranscriptContentUnreadableError } from "../pty/transcript-text.js";
import { EmptyTranscriptRefusal } from "../pty/engine-session-id.js";
import { buildTimeline, diffTimelines } from "../sessions/audit.js";
import { sweepDeadSessions } from "../sessions/liveness.js";
import { logManagerNudgeFailure } from "../sessions/manager-nudge-failure.js";
import type { Db, StoredQuestionAttachment } from "../db.js";
import { inTestSeedMode, PENDING_OWNER_MSG_EXCERPT_MAX_CHARS, CommondirPinConflictError, RestrictedProfileInUseError } from "../db.js";
import type { PtyHost, HumanDraftDiscardRefusal } from "../pty/host.js";
import { detectDefaultShell, HUMAN_COMPOSER_SENDER_ID } from "../pty/host.js";
import { wakeTargetRefusal } from "../sessions/wake-target-guard.js";
import type { SessionService } from "../sessions/service.js";
import { filterRetainedWorktreesByProject, CodexForkUnsupportedError, SETUP_SESSION_FORK_BARRED_ERROR, SETUP_SESSION_RESUME_BARRED_ERROR, TASK_CLAIM_RESUME_REFUSAL_PREFIX, PLATFORM_SESSION_FORK_BARRED_ERROR, SecondLiveManagerError, ForkLiveManagerError, RepinGrantsRefusalError, AdoptOrphanedWorkersRefusalError, WaitingManagerError, WaitingFolderError, ResumeLaterError } from "../sessions/service.js";
import { deleteAgentCore } from "../sessions/delete-agent-core.js";
import { findInboundBacklinksBulk } from "../sessions/project-memory-backlinks.js";
import { neutraliseLoomFrames } from "../sessions/current-plan.js";
import { questionNudgeTarget } from "../sessions/lineage.js";
import type { TaskMcpRouter } from "../mcp/server.js";
import { toBoardTasks, resolveMergedInfo, computeDeferralReleasePatch, taskPolicyView, invalidTaskPositionError } from "../mcp/tasks.js";
import { boardRollup, buildRelationView, planTaskStructure, applyTaskPlan, resolveDeferralInput, hasStructureInput, type TaskStructureInput, type StructurePlan } from "../tasks/relations.js";
import type { OrchestrationMcpRouter } from "../mcp/orchestration.js";
import type { PlatformMcpRouter } from "../mcp/platform.js";
import type { AuditMcpRouter } from "../mcp/audit.js";
import type { WorkspaceAuditMcpRouter } from "../mcp/user-audit.js";
import type { SetupMcpRouter } from "../mcp/setup.js";
import type { RunMcpRouter } from "../mcp/run.js";
import type { MailMcpRouter } from "../mcp/mail.js";
import type { MailService } from "../mail/access.js";
import { logInboundMcpRequest } from "../mcp/inbound-log.js";
import { WATCHED_TOOL_NAMES, extractWatchedToolCalls, LOOM_TASKS_SERVER_ID, LOOM_ORCHESTRATION_SERVER_ID, type ToolAttributionResult } from "../pty/tool-attribution.js";
import type { CompanionControl } from "../companion/controller.js";
import type { InAppChannel } from "../companion/in-app.js";
import { IN_APP_CHANNEL, decodeInAppAudioToTempFile } from "../companion/in-app.js";
import { TELEGRAM_CHANNEL } from "../companion/telegram.js";
import { isNonNumericTelegramChatId, isLikelyGroupTelegramChatId, InvalidTelegramChatIdError } from "../companion/types.js";
import { maskCompanionConfig, findEnabledTokenCollision, findEnabledAgentCollision } from "../companion/store.js";
import { reconcileCompanionBindingRoutes, companionRouteBlockReason } from "../companion/reconcile.js";
import { buildCompanionReplyStatus, checkCompanionReplyHealth } from "../companion/reply-watch.js";
import { COMPANION_CAPABILITIES, COMPANION_CAPABILITY_SLUGS, DECISION_CLASSES, FRICTION_MODES, GIT_PUSH_TARGETS, computeCoGrantWarnings, isCompanionLeadModeEnabled } from "../companion/capabilities.js";
import { ATTENTION_ALERT_CLASSES } from "../companion/attention-push.js";
import { mailSendBindingError } from "../mail/sendGrant.js";
import { parseMailConfigColumn } from "../connections/mailConfig.js";
import { listConnections, createConnection, deleteConnection, getConnectionMetadata, createOAuthConnection, getOAuthTokenBundle, saveOAuthTokens, OAUTH_PROVIDER_TEMPLATES, provisionConnection, createSshConnection, updateSshConnection, repinSshHostKey, SSH_HOST_KEY_FINGERPRINT_RE, updateConnection, ConnectionInputError, validateSshHost, SshConnectionInputError, createMailConnection, updateMailConnection, MailConnectionInputError } from "../connections/store.js";
import { generateCodeVerifier, codeChallengeFromVerifier, generateOAuthState, PendingOAuthConsents, exchangeAuthorizationCode } from "../connections/oauth.js";
import { validateSonarQubeCredential } from "../connections/sonarqube.js";
import { fetchHostKeyFingerprint } from "../connections/ssh.js";
import { createHost, updateHost, removeHost, listHosts, setProjectHost, HostInputError, type CreateHostInput, type HostInput } from "../hosts/store.js";
import { defineJob, removeJob, type JobInput } from "../hosts/jobs.js";
import { runDoctor } from "../hosts/doctor.js";
import type { HostRole } from "../hosts/types.js";
import { sshApprovalAnswerNudge, sshApprovalConnectionId, sshApprovalNudgeTarget } from "../connections/sshApproval.js";
import { performSshExec } from "../connections/sshExec.js";
import { isSshApprovalAction, REQUEST_ANSWER_NOTE_MAX_CHARS, REQUEST_ANSWER_BODY_LIMIT_BYTES } from "../mcp/questionTool.js";
import { listCapabilitySummaries, createCapabilityDef, deleteCapabilityDef, getCapabilityProvisionStatus, resolveCapabilityServer, updateCapabilityDefPassEnv, requirePassEnvKey, resetCapabilityProvisionStatus } from "../capabilities/registry.js";
import { encryptSecret, decryptSecret, SecretKeyFileError, SecretKeyMissingError } from "../keys/envelope.js";
import { readSecretKeyStatus, startFreshKey } from "../keys/secretKeyStatus.js";
import { validateProjectConfigOverride, validatePlatformConfigOverride, validatePlatformConfigPatch, validateColumnLayout, validateColumnOrder, mergeConfigOverride, unsetConfigPath, findConfigPatchUnsetCollisions } from "../mcp/platform.js";
import { setProjectConfigSafe } from "../tasks/columns.js";
import type { OrchestrationControl } from "../orchestration/control.js";
import type { UsageStatusPoller } from "../orchestration/usage-status.js";
import { requestAnsweredTriggerNotice } from "../orchestration/deferred-trigger-notice.js";
import { clearClaudeRateLimit, isUsageHoldArmed, readClaudeUsageState } from "../orchestration/usage-awareness.js";
import { GitReader, checkCommitIdentity, isGitRepo } from "../git/reader.js";
import { GitWriter, gitError } from "../git/writer.js";
import { readMainlineHead, parseMainlineWatermark, mainlineWatermarkKey, parseMainlineBootAlert, mainlineBootAlertKey, readMainlineTrustGap, MAINLINE_BRANCH_TRUST_PREFIX } from "../git/mainline-watch.js";
import { bootstrapProjectDir, resolveProjectInitTarget, isExistingDir } from "../setup/bootstrap.js";
import { getWorkerDiffCached, resolveWorkerBranchInfo, WorktreeReuseRefusal } from "../git/worktrees.js";
import { describeGitFailure, canonicalFailureMessage } from "../git/bounded.js";
import { checkRepoRebind, checkLiveWorktreeSessions, checkTaskRepoKeyRebind } from "../projects/rebind.js";
import { lintStalePromptsOnProjectChange } from "../projects/prompt-lint.js";
import { resolveRepo, resolveRepoByKey, UnknownRepoKeyError } from "../projects/resolve-repo.js";
import {
  clearMergeQuarantineReporting, clearMergeQuarantineByRecordedPath, clearMergeQuarantineLatchFile,
  listActiveMergeQuarantines, partitionQuarantinesByRegistration, quarantineLatchFileIdsFor,
  alsoReleasedRepoPaths, alsoReleasedWarningFor, clearBroadUnion,
} from "../git/merge-quarantine.js";
import { validateReferenceRepos } from "../projects/reference-repos.js";
import { validateDenyGlobs } from "../projects/deny-globs.js";
import { validateRepoRegistry, resolveRepoKeyOrError, diffRepoRegistry, composeRepoRegistryChangeNote, type RepoRegistryDiff } from "../projects/repos.js";
import { validateProjectCreateInput } from "../projects/create-input.js";
import { foreignRepoContext } from "../projects/foreign-repos.js";
import { gateCommandFieldWarnings } from "../orchestration/gate-runner.js";
import { validateVaultPath, checkVaultPathUpdate, checkVaultRepoTripleContainment, checkVaultOnlyOnUpdate } from "../projects/vault-path.js";
import { listProjectLinks, createProjectLink, deleteProjectLink } from "../projects/links.js";
import { isActiveDocumentContentType, listVaultTree, readVaultFile, statVaultFile, vaultFileContentType } from "../vault/browser.js";
import { writeVaultFile, createVaultFile, deleteVaultFile } from "../vault/writer.js";
import { listSkills, readSkill, writeSkill, deleteSkill, resetSkillToBundled, publishSkillToBundled, isValidSkillName, skillTemplate, skillUpdateAvailable, previewSkillMerge, adoptSkillUpdate, skillUpdateDiff, skillFileDiff, resolveSkillFile, stampSkillProvenanceHuman } from "../skills/store.js";
import { releasedSkillsAt, releasedSkillDiffSummary, releasedSkillDiffFile, reAdoptReleasedSkill } from "../skills/inject.js";
import { permissionWideningField } from "../skills/permissionWidening.js";
import { validateProfile, agentCapabilitiesCodexProfileError, boundAgentCapabilitiesCodexFlipError } from "../profiles/validate.js";
import { codexProviderBindingError } from "../profiles/codex-provider.js";
import { CODEX_RESTRICTED_TOOLS_REASON } from "../profiles/codex-compat.js";
import { recordProfileGrantReach, grantFieldsOf, computeProfileDeleteGrantReach, fileProfileDeleteGrantReachEvent, recordAgentProfileRebindReach, rebindWideningFields } from "../profiles/grantReach.js";
import { validateAgentPatch, agentCredentialGrantWriteError, resolveAgentName } from "../agents/validate.js";
import { agentCreatePromptWarning, agentUpdatePromptWarning } from "../agents/promptLint.js";
import { cloneAgentCore, MANAGER_SESSION_BARRED_ERROR } from "../agents/clone-core.js";
import { resetProfileToBundled } from "../profiles/seed.js";
import { profileCustomizationState, profileUpdateAvailable, previewProfileMerge, profileUpdateDiff, adoptProfileUpdate, type ProfileFieldResolution } from "../profiles/customization.js";
import { prewarmMarkitdown, resolvePrewarmInterpreterPath, getMarkitdownProvisionStatus } from "../python/prewarm.js";
import { resolveLivePlatformHome } from "../platform/seed.js";
import { resolveLiveSetupHome, COMPANION_AGENT_NAME, agentNameScope, newAgentNameScope } from "../setup/seed.js";
import { resolveSeededHomeAgent, SETUP_HOME_COMPANION_AGENT_ID_KEY, SETUP_HOME_WORKSPACE_AUDITOR_AGENT_ID_KEY } from "../projects/reserved-home-markers.js";
import { resolveHomeLeadAgent, isSanctionedPlatformLeadAgent, listLivePlatformLeads } from "../projects/live-lead-home.js";
import { WORKFLOW_TEMPLATES, findWorkflowTemplate, applyWorkflowTemplate } from "../setup/templates.js";
import { ASSISTANT_BASE_BRIEF } from "../sessions/assistant-prompt.js";
import { listCompanionSkills, readCompanionSkill, removeCompanionSkill } from "../skills/companion-store.js";
import { listCompanionMemories, readCompanionMemory, removeCompanionMemory, authorCompanionMemory } from "../skills/companion-memory-store.js";
import { routeTier, isStaticShellRoute, isTrustTierHookActive, selectWsSubprotocol, resolveWsSubprotocolToken, remoteHostAllowlist, requestClass, peerAddressOf, resolveRemoteTrust, trustedProxyEntryForHost, proxyOriginAllowed, GATEWAY_TOKEN_REQUIRED_BODY, proxyShapedHeaderName, forwardedRefusalBody, createForwardedLogGate } from "./trust-tier.js";
import type { RequestClass } from "./trust-tier.js";
import type { RemoteEndpointRef } from "./remote-listener.js";
import { verifyLoopbackSecret } from "./loopback-secret.js";
import { createRemoteRateLimiter } from "./remote-rate-limit.js";
import { registerWebhookIngress } from "../webhooks/ingress.js";
import { listWebhookEndpoints, createWebhookEndpoint, deleteWebhookEndpoint, setWebhookEndpointEnabled } from "../webhooks/store.js";
import { detectIntegrations } from "../integrations/detect.js";

/** Min gap between honoured `repaint` frames from one REMOTE /ws/term socket (card 5b4ddca5). */
const REMOTE_REPAINT_MIN_INTERVAL_MS = 1000;

// @decision d5e3fa82 — do not raise this back toward ws's ~100 MiB default: /ws/fleet accepts a
// connection with no credential at all on loopback, so that reopens a per-connection memory/event-loop
// DoS for any co-resident process; do not lower it below a real terminal paste's needs either.

// Exported so a hermetic test can derive an over/under-cap frame size from this real constant instead of
// guessing one (same reasoning as fleet-hub.ts's exported DIRTY_FLUSH_MS/MAX_EVENT_SUBSCRIPTIONS_PER_SOCKET).
export const WS_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

/**
 * The fixed handoff a HUMAN-triggered recycle seeds the successor with (`POST /api/sessions/:id/recycle`).
 * The human writes no summary, so this states no session state: it only tells the successor where to
 * re-orient. Rides inside recycleManager/recyclePlatformLead's own `[loom:continuation]` frame.
 * @decision 3a21b728 — never put invented or derived state in here; a stale-looking handoff is worse than none.
 */
export function humanRecycleHandoff(role: "manager" | "platform"): string {
  const reorient = role === "manager"
    ? "Re-orient from your resume doc (its path is in your 'Where things live' block) and the board (tasks_list), " +
      "run worker_list for any workers re-parented to you, and read their transcripts before acting."
    : "Re-orient from your living resume doc and the platform board (a normal pickup) before acting.";
  return (
    "A human recycled your predecessor from the UI because its context was exhausted, so it wrote NO handoff " +
    "summary and did not run /loom-session-end. Nothing in this note describes current state. " +
    `${reorient} Do not assume the resume doc is current. ` +
    "If your resume doc's newest entry predates this recycle, record that it may be stale before acting on it."
  );
}

/** Unsent-bytes ceiling per /ws/term viewer socket (card 1baf6fb6). The replay ring is 256 KiB and a normal
 *  burst is well under 1 MiB, so 4 MiB leaves a busy-but-reading viewer far from it; a viewer past it has
 *  stopped reading and is closed (1013) — never the pty. Soft by one chunk (the check runs before the send). */
export const MAX_TERM_SOCKET_BUFFERED_BYTES = 4 * 1024 * 1024;

/** Sane upper bound on a viewer-requested terminal resize — a viewport, not a data buffer, so this is
 * generous headroom over any real pane, not a tuned value. Rejects a frame that would otherwise reach
 * `PtyHost.resize`/node-pty with a bogus size (0 already refused there; this also rejects a huge or
 * non-finite one node-pty is not guaranteed to handle gracefully). */
const MAX_TERMINAL_RESIZE_DIMENSION = 2000;

/** A transcript that is there and cannot be read answers with why: the web client shows `error`. */
function replyUnreadableTranscript(reply: FastifyReply, e: unknown): FastifyReply {
  if (!(e instanceof TranscriptContentUnreadableError)) throw e;
  return reply.code(422).send({ error: e.message });
}

/** A `resize` frame's `cols`/`rows` must be a finite positive integer within `MAX_TERMINAL_RESIZE_DIMENSION`
 * — used at the `/ws/term` handler (card 37d4325d) so a malformed field (null/NaN/string/negative/huge)
 * never reaches `PtyHost.resize`/node-pty, rather than relying on downstream code to tolerate it. */
function isValidTerminalDimension(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n <= MAX_TERMINAL_RESIZE_DIMENSION;
}

/**
 * Card 37d4325d: wrap a `/ws/*` message-listener BODY so an exception it throws — a field this handler
 * didn't anticipate, a downstream call that throws on a malformed-but-type-valid value — is caught and
 * logged instead of propagating out of the `message` listener. A synchronous throw there passes straight
 * through EventEmitter.emit to `process`, past the socket's own 'error' handler, and crashlog's
 * `uncaughtException` handler then does `process.exit(1)` — a plain exit the supervisor does NOT
 * relaunch on (only the restart sentinel 75), so the whole daemon's fleet stays down until a human
 * re-runs `pnpm daemon:stable`. This is the BACKSTOP, not a replacement for validating a field's type
 * before acting on it (see `parseWsJsonObject` and `isValidTerminalDimension` above) — validate first,
 * and keep this wrapper as the net for whatever a future field or downstream change still misses. Never
 * rethrows.
 */
function guardWsMessage(route: string, handler: (raw: Buffer, isBinary: boolean) => void): (raw: Buffer, isBinary: boolean) => void {
  return (raw, isBinary) => {
    try {
      handler(raw, isBinary);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[gateway] ${route} message handler threw (frame dropped): ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

// @decision cda454c8 — the ONLY writes exempt from the loopback-secret guard (they carry the run API key
// in the same Bearer header). Never widen: a new entry needs an exact pattern AND authRunKey called first.
export const LOOPBACK_GUARD_KEY_AUTHED_EXEMPT: readonly string[] = ["/api/runs", "/api/runs/:id/cancel"];

// @decision a31b18fa — the ONLY /internal/* routes exempt from the loopback-secret guard; never add one
// without an equivalent credential. /internal/hook carries its own per-session hookToken.
export const INTERNAL_BEARER_EXEMPT: readonly string[] = ["/internal/hook"];

/** Card a33bdfc0: the human-facing sentence for each discard-draft refusal. Never includes the draft text. */
const HUMAN_DRAFT_REFUSAL_TEXT: Record<HumanDraftDiscardRefusal, string> = {
  codex: "Loom doesn't track a Codex terminal draft, so it can't clear one. Clear it in the terminal.",
  shell: "This is a host shell, not an agent session.",
  "not-live": "This session isn't running.",
  "not-ready": "The session is still starting, so Loom won't type into it yet.",
  "screen-prompt": "A prompt is waiting in the terminal. Answer it there first.",
  "in-progress": "This draft is already being cleared.",
  "no-draft": "There's no unsent text in this terminal any more.",
  "no-composer": NO_COMPOSER_TEXT.dialog,
  "draft-changed": "The draft changed. Review it again.",
};

/** Upper bound for the raw vault-file serving route. Vault attachments are normally small (images,
 *  PDFs); this is a guard against streaming a pathologically large file, not a real working limit —
 *  a file over the cap is refused with 413 rather than streamed. */
const VAULT_RAW_MAX_BYTES = 50 * 1024 * 1024; // 50 MB

/** Default page size for the archived-sessions list routes (both per-project and cross-project) when the
 *  caller passes no `?limit=` — small enough that the default request stays cheap; the hard clamp lives
 *  next to `MAX_ARCHIVED_PAGE` in db.ts. */
const DEFAULT_ARCHIVE_PAGE_LIMIT = 100;
/** Parse a `?limit=`/`?offset=` query value: `Number.parseInt` silently truncates scientific notation
 *  ("1e9" → 1), so this uses `Number(...)` (which parses "1e9" correctly) + a finite/non-negative check;
 *  anything blank/NaN/negative falls back to `fallback`. */
const parsePageParam = (v: string | undefined, fallback: number): number => {
  const n = Number(v);
  return v && Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** Parse `?doneLimit=` on GET /api/projects/:id/board (card a483cbec). Unlike {@link parsePageParam} there
 *  is no numeric fallback: absent, blank, or ANYTHING unparseable/negative returns `undefined`, which the
 *  route reads as "no window" and answers with today's full, byte-identical response. Failing open to the
 *  complete set is the only safe direction — a garbled param that silently became some default window
 *  would hand a consumer a truncated done lane with no way to tell. `Number` (not `Number.parseInt`) for
 *  the same scientific-notation reason as its sibling; floored, so `?doneLimit=50.7` is a window of 50. */
const parseDoneLimit = (v: string | undefined): number | undefined => {
  if (!v) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
};

/** Maps the run-history UI's outcome-filter value (`fired`/`deferred`/`failed`/`missed`) to the matching
 *  orchestration-event kind for the `?outcome=` param on GET /api/schedules/history. Any other value
 *  (including "all" or a typo) resolves to `undefined` → no kind filter (all outcomes). */
const SCHEDULE_OUTCOME_KIND: Record<string, "schedule_fired" | "schedule_fire_deferred" | "schedule_fire_failed" | "schedule_fire_missed" | undefined> = {
  fired: "schedule_fired",
  deferred: "schedule_fire_deferred",
  failed: "schedule_fire_failed",
  missed: "schedule_fire_missed",
};
/** Whitelist guard for the human REST task surfaces — rejects any value outside the p0–p3 enum. */
const isTaskPriority = (v: unknown): v is Task["priority"] => v === "p0" || v === "p1" || v === "p2" || v === "p3";
// P5/B6: the valid Schedule.kind values a fire can route on — "manager" (default), the dev "auditor",
// and the end-user "workspace-auditor". Mirrors the Schedule.kind union (any new kind goes here too).
const isScheduleKind = (v: unknown): v is Schedule["kind"] => v === "manager" || v === "auditor" || v === "workspace-auditor";


export interface GatewayDeps {
  /** Test seam only: replaces the pre-delete DB snapshot the purge and permanent-delete routes take
   *  (resolves its path, or null on failure). Production leaves it unset. */
  takePurgeBackup?: () => Promise<string | null>;
  db: Db;
  pty: PtyHost;
  sessions: SessionService;
  mcp: TaskMcpRouter;
  orchMcp: OrchestrationMcpRouter;
  platformMcp: PlatformMcpRouter;
  auditMcp: AuditMcpRouter;
  userAuditMcp: WorkspaceAuditMcpRouter;
  setupMcp: SetupMcpRouter;
  runMcp: RunMcpRouter;
  mailMcp: MailMcpRouter;
  /** Human-only folder-picker source (`GET /api/mail/thunderbird`) — never reachable from an agent MCP tool. */
  mailService: MailService;
  control: OrchestrationControl;
  usageStatus: UsageStatusPoller;
  /** Whether the cron Scheduler ticker is actually running (the boot-time gate:
   *  LOOM_SCHEDULER_ENABLED=1 OR resolved orchestration.schedulerEnabled). Surfaced READ-ONLY on
   *  GET /api/orchestration/status so the Schedules UI can tell the user, honestly, whether created
   *  schedules will fire. Decided ONCE at boot — a runtime config change does not start the ticker
   *  until restart, so this reflects the ticker's real state, not the live config. Optional: absent ⇒
   *  reported as `false` (a partial-stub test builds a server without it — matches the default-off gate). */
  schedulerEnabled?: boolean;
  /** The Companion hot-lifecycle CONTROLLER (a stable facade over the live ChatGateway + heartbeat), or
   *  null when the companion subsystem isn't wired. Threaded so the human-only /api/companion routes drive
   *  the RUNNING companion with NO restart: bindings POST/DELETE keep the gateway's routing map in sync
   *  (bind/unbind), and config POST/PUT/DELETE reconcile() the live adapter+heartbeat to the new DB config.
   *  Optional: absent/null keeps the routes serving db state, they just skip the live update. */
  companion?: CompanionControl | null;
  /** The STABLE in-app transport hub (default companion channel), or null when the companion subsystem
   *  isn't wired. Threaded so the /ws/companion/:sessionId route can attach a connected web client to the
   *  hub (so companion replies push to it). Optional/absent ⇒ the route accepts the socket but delivers
   *  nothing (no in-app transport) — additive, every existing path byte-identical when off. */
  inApp?: InAppChannel | null;
  /** Loopback control hook for `loom stop`: trigger the daemon's GRACEFUL shutdown (snapshot live
   * transcripts + clean watcher teardown, then exit 0). Wired by index.ts to the SAME path the
   * SIGINT/SIGTERM handlers use — Windows has no real SIGTERM, so the CLI can't signal a detached
   * daemon into the graceful path; this endpoint is how it reaches it cross-platform. */
  requestShutdown: () => void;
  /** Called (awaited, best-effort) after a platform-config PATCH that changed `sharedVaultRoots`, so a vault
   *  refused at boot can start without a restart. Wired by index.ts; optional (absent ⇒ no-op). */
  onSharedVaultRootsChanged?: () => Promise<void>;
  /** Epic 2c-2 — the daemon's current npm "update available" status (read-only), served by
   *  GET /api/update-status. Optional so existing partial-stub tests still build a server; a missing
   *  accessor degrades to a safe `packaged:false` default (banner hidden). */
  updateStatus?: () => UpdateStatus;
  /** Epic 2c-2 — begin the self-update (spawn the detached `loom update` stop→install→start cycle). Wired
   *  by index.ts; reached ONLY via the loopback, packaged-gated POST /internal/update (never an MCP tool —
   *  same trust boundary as requestShutdown / the vault+git writers). Optional for the same reason as above. */
  beginSelfUpdate?: () => void;
  /**
   * Access-story Phase B (card 56ffe50a) — verifies a gateway token (Bearer header, or the
   * Sec-WebSocket-Protocol / `?token=` fallback the trust-tier hook extracts for the two WS routes)
   * presented on a REMOTE (non-loopback) Tier-1 request. Wired by index.ts to
   * `db.authenticateGatewayToken(token).ok` — real fail-closed, constant-time verify against the
   * `gateway_tokens` store. Absent ⇒ always-false (every Tier-1 remote request 401s), which is also
   * what a partial-stub test gets for free. Test-injectable so a daemon test can simulate a
   * "stubbed-valid" token without standing up a real one. Only ever consulted when the trust-tier hook
   * is LIVE (remoteAccess.enabled + a non-loopback bindHost) — inert otherwise.
   */
  verifyGatewayToken?: (token: string | undefined) => boolean;
  /**
   * Card 3c205fb5 — resolves a presented token's STABLE id, used ONLY to populate
   * `gatewayTokenSockets` (below) so a later status change can find and close the sockets it opened.
   * Kept separate from `verifyGatewayToken` (which stays a pure boolean predicate every existing stub
   * already implements) rather than widening that one's return shape. Wired by index.ts to
   * `(token) => { const r = db.authenticateGatewayToken(token); return r.ok ? r.token.id : undefined; }`.
   * Optional ⇒ absent means a token-authenticated WS socket is simply never registered (verification
   * itself is unaffected — only socket tracking degrades), which is also what every pre-existing
   * `verifyGatewayToken`-only test stub gets for free.
   */
  identifyGatewayToken?: (token: string) => string | undefined;
  /**
   * Card 3c205fb5 — the registry of open WS sockets keyed by the gateway token id that authenticated
   * them (see gateway/token-sockets.ts). Test-injectable, mirroring `fleetHub` below, so a test can hold
   * a reference and assert registry state directly; a real caller (index.ts) omits it and buildServer
   * creates its own.
   */
  gatewayTokenSockets?: GatewayTokenSocketRegistry;
  /**
   * Card 23496950 — the REMOTE listener's live endpoint (scheme + port), filled by the boot code once
   * `openRemoteListener` (gateway/remote-listener.ts) is really listening, and read PER REQUEST here to
   * peer-scope `Origin` acceptance (a non-loopback peer must present the FULL remote origin). Its `close`
   * is called from a preClose hook so `app.close()` also tears the remote server down. Optional: absent or
   * `current:null` ⇒ no remote listener is open ⇒ no non-loopback Origin can ever match (fail-closed).
   */
  remoteEndpoint?: RemoteEndpointRef;
  /**
   * C2 of the WS delta-push umbrella (1efde4ba) — the registry backing `/ws/fleet` (connected fleet
   * sockets + their per-manager event-subscription bookkeeping; see gateway/fleet-hub.ts). Test-injectable
   * so a daemon test can hold a reference and assert hub state directly; a real caller (index.ts) omits it
   * and buildServer creates its own. A later card that needs to PUSH data into the same hub from OUTSIDE
   * the gateway (session/status/event emission, C3/C5/C7) threads its own instance through here.
   */
  fleetHub?: FleetHub;
  /**
   * Card 9ccedbee — the loopback human-only-write guard secret (gateway/loopback-secret.ts,
   * `getOrCreateLoopbackSecret()`). When PRESENT, every non-GET `/api/*` route, `/ws/term`, and (card
   * 93249b52) `POST /internal/shutdown` / `POST /internal/update` require it as `Authorization: Bearer
   * <secret>` even from 127.0.0.1 — see the guard hook below for the full rationale. Optional so existing
   * partial-stub tests (dozens of them build a minimal GatewayDeps and call POST/PATCH/DELETE `/api/*`
   * routes with no auth header at all) keep building a server with the guard INERT, exactly like every
   * other optional dep in this interface — the real (non-test) boot path, index.ts, always supplies it,
   * so production is fail-closed by construction; only an intentionally-partial test build ever runs
   * without this guard active.
   */
  loopbackSecret?: string;
}

/** The daemon's own non-UI route prefixes. An unmatched GET under any of these must NEVER fall back to
 * the SPA index.html — an unknown `/api/*` stays a JSON 404 (so clients see the real error, not HTML),
 * and `/ws` stays the websocket-upgrade route. Boundary-aware so a client route like `/apidocs` (were
 * one to exist) is NOT misclassified as the `/api` surface. */
const isReservedDaemonPath = (pathname: string): boolean =>
  ["/api", "/ws", "/mcp", "/internal", "/oauth"].some((p) => pathname === p || pathname.startsWith(`${p}/`));

/**
 * Sanitize a companion's given name BEFORE it is ever persisted or baked into the server-owned
 * ASSISTANT_BASE_BRIEF (composeAssistantStartupPrompt): drop every control character (codepoints 0-31 and
 * 127, which cover newlines/tabs/CR/etc.), collapse any remaining run of whitespace to a single space, then
 * trim. Without this, a name like "Aria" + a newline + "## Untrusted input" could inject structure into the
 * one region of the prompt that must never be user-editable — a single-line, printable name only. PURE +
 * exported so the hermetic test can assert it directly. (Char-code filtering, not a regex hex-escape class,
 * for source clarity.)
 */
export function sanitizeCompanionName(raw: string): string {
  const printable = Array.from(raw)
    .filter((ch) => { const code = ch.codePointAt(0) ?? 0; return code > 31 && code !== 127; })
    .join("");
  return printable.replace(/\s+/g, " ").trim();
}

/**
 * Log-redaction serializer for the gateway's Fastify request logger (P5b hardening follow-up, card
 * 80e2093f, item 3) — a cheap STANDING guard, not currently wired to anything live. Every `Fastify(...)`
 * call below constructs with `logger: false`, so nothing is logged today and this seam is satisfied only
 * vacuously. If the logger is EVER turned on, pass this as `logger: { serializers: GATEWAY_LOG_SERIALIZERS
 * }` so the `Authorization` header, the echoed `Sec-WebSocket-Protocol` subprotocol (which carries the
 * gateway token as its `loom.bearer.<token>` entry on a WS upgrade — see trust-tier.ts's `WS_BEARER_PREFIX`),
 * and a `?token=`/`?gwtoken=` query value (the REMOTE Tier-1 `?token=` fallback — decision `89bde4c9`
 * removed the loopback guard's own fallback — plus the gateway token's page-load capture param, see
 * gatewayCredential.ts's `captureGatewayTokenFromUrl`) can never land in a log line in cleartext. The url is redacted
 * unconditionally, whether or not a request actually used the fallback — a logger can't tell "sent but
 * unused" apart from "absent" without parsing it anyway, so there is no cheaper correct check. Pure +
 * exported so a hermetic test can assert the redaction directly without booting a real pino logger.
 */
const REDACTED_QUERY_KEYS = new Set(["token", "gwtoken"]);
/** The ONLY body keys `POST /api/tasks/:id` copies from a client (card f339cc44); anything else is ignored. */
const REST_TASK_UPDATE_KEYS = [
  "title", "body", "columnKey", "position", "priority", "held", "deferred", "repoKey", "deferredReason", "deferredUntilEvent",
  "baseVersion", "deferredUntilTaskId", "parentId", "blockedBy", "blocks", "related", "discoveredFrom",
] as const;

function redactTokenFromLoggedUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const qIndex = url.indexOf("?");
  if (qIndex === -1) return url;
  try {
    // Card e4459829 round 2 item 4: `?%74oken=secret` decodes to `?token=secret` — which the server's own
    // query parser accepts as the credential just as readily as the literal form — so matching on the
    // literal text alone leaves a percent-encoded key fully exposed. Decode each segment's KEY (via
    // URLSearchParams, which also folds `+` to space like the server's own parser) before comparing; the
    // matched segment's VALUE is replaced outright (it's being redacted anyway, so its own encoding
    // doesn't matter), and every non-matching segment is passed through BYTE-IDENTICAL — never
    // reassembled through a re-encoding round-trip that could alter it.
    const hashIndex = url.indexOf("#", qIndex);
    const query = hashIndex === -1 ? url.slice(qIndex + 1) : url.slice(qIndex + 1, hashIndex);
    const tail = hashIndex === -1 ? "" : url.slice(hashIndex);
    const segments = query.split("&").map((seg) => {
      if (seg === "") return seg;
      const decodedKey = [...new URLSearchParams(seg).keys()][0] ?? "";
      if (!REDACTED_QUERY_KEYS.has(decodedKey.toLowerCase())) return seg;
      const eq = seg.indexOf("=");
      const rawKey = eq === -1 ? seg : seg.slice(0, eq);
      return `${rawKey}=[redacted]`;
    });
    return `${url.slice(0, qIndex)}?${segments.join("&")}${tail}`;
  } catch {
    // Fastify's `req.url` is the raw request-line target, not guaranteed parseable — a malformed/partial
    // url must still redact SOMETHING rather than throw. Literal-text fallback, case-insensitive.
    return url.replace(/([?&](?:token|gwtoken)=)[^&]*/gi, "$1[redacted]");
  }
}
export const GATEWAY_LOG_SERIALIZERS = {
  req(request: { method?: string; url?: string; headers?: Record<string, unknown> }) {
    const headers = { ...(request.headers ?? {}) };
    if (headers.authorization !== undefined) headers.authorization = "[redacted]";
    if (headers["sec-websocket-protocol"] !== undefined) headers["sec-websocket-protocol"] = "[redacted]";
    return { method: request.method, url: redactTokenFromLoggedUrl(request.url), headers };
  },
};

/** Parse a `?ids=a,b,c` query param into a deduped, non-empty id list — shared by the bulk session-scoped
 * reads (queue/wakes) below. Missing/blank param or an all-blank list yields []. */
export function parseIdsParam(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
}

// Shared by every `/ws/*` JSON message handler (term, companion, fleet). `JSON.parse` happily returns a
// non-throwing scalar (null/number/string) or an array for a frame like "null" or "42" or "[]" — none of
// those have the field the caller is about to read (msg.type / msg.t), so dereferencing one without this
// guard throws on a non-object payload. That throw is an uncaught TypeError in a ws 'message' listener,
// which propagates past the socket's own 'error' handler straight to `process` and crashes the whole
// daemon (a 4-byte-frame DoS under the supervisor's plain-exit-stays-down posture). Reject anything that
// isn't a plain object BEFORE any handler ever reads a field off it.
export function parseWsJsonObject(raw: Buffer | string): Record<string, unknown> | null {
  let parsed: unknown;
  try { parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString()); } catch { return null; }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

/**
 * Card a5ecb6fd: mask `config.sessionEnv` VALUES before a project row leaves the daemon over
 * `GET /api/projects`. Every other config key, and `Db.listProjects()` itself, stay untouched. The
 * masking itself is `redactSessionEnvInConfig` (`@loom/shared`) — the ONE primitive shared with the
 * `/config/history` route below and with `mcp/entityRowFields.ts`'s `projectFields` (card e5c82138); do
 * not reintroduce a second masker here. Pure + exported so a hermetic test can assert this wrapper
 * directly without booting a real server (mirrors `sanitizeCompanionName`/`GATEWAY_LOG_SERIALIZERS`
 * above).
 *
 * @decision 0c5d6851 — also applied to the 4 project-returning WRITE routes (create/PATCH/restore/
 * config-PATCH). Do not add a consumer of any of their responses that reads `config.sessionEnv` for
 * anything beyond length without re-verifying it can't round-trip the masked value onto a later write.
 */
export function redactSessionEnvForRead(project: Project): Project {
  return { ...project, config: redactSessionEnvInConfig(project.config) };
}

/**
 * Card b2f9ce3a: mask `sessionEnv` inside a project-config-history entry's `prior`/`next` blobs before it
 * leaves the daemon over `GET /api/projects/:id/config/history`. Read-side defense for rows written
 * BEFORE `Db.recordProjectConfigChange` started masking at write time — those legacy rows still hold the
 * secret verbatim on disk. Reuses `redactSessionEnvInConfig` (card e5c82138) on each leg — the same
 * primitive the read path above now calls; masking an already-masked (post-fix) value is idempotent, so
 * this is a safe no-op there, not a double-redaction.
 */
export function redactSessionEnvHistoryEntry(entry: ProjectConfigHistoryEntry): ProjectConfigHistoryEntry {
  return { ...entry, prior: redactSessionEnvInConfig(entry.prior), next: redactSessionEnvInConfig(entry.next) };
}

/**
 * Card 5a5d7312: mask `orchestration.alertWebhook.url` inside a project-config-history entry's
 * `prior`/`next` blobs before it leaves the daemon over `GET /api/projects/:id/config/history`. Unlike
 * `gateCommand` (host-exec, not a leakable bearer value the way a URL's own text is), a rotated-out
 * webhook URL IS a bearer credential — the same reasoning `sessionEnv` already gets above, hence the
 * same read-side-defense shape: `Db.recordProjectConfigChange` masks at write time (card 5a5d7312), this
 * is the backstop for legacy rows written before that fix. Reuses `redactAlertWebhookInConfig`
 * (`@loom/shared`, card eccd874c) on each leg; masking an already-masked value is idempotent, so this is
 * a safe no-op on a post-fix row, not a double-redaction.
 *
 * Deliberately NOT applied to `redactSessionEnvForRead`'s live `/api/projects` route — the human
 * Settings UI needs the real current `alertWebhook.url` to let a human edit it; this history view is a
 * different surface with no such need.
 * @decision eccd874c — why the live route stays unmasked; do not extend this function's reasoning there.
 */
export function redactAlertWebhookHistoryEntry(entry: ProjectConfigHistoryEntry): ProjectConfigHistoryEntry {
  return {
    ...entry,
    prior: redactAlertWebhookInConfig(entry.prior as ProjectConfigOverride) as Record<string, unknown>,
    next: redactAlertWebhookInConfig(entry.next as ProjectConfigOverride) as Record<string, unknown>,
  };
}

/** resume()'s own "this session cannot be resumed" refusals — a 409 on every route that resumes (resume, restore). */
function isResumeRefusal(e: unknown): boolean {
  if (e instanceof WorktreeReuseRefusal || e instanceof WaitingManagerError || e instanceof WaitingFolderError || e instanceof ResumeLaterError || e instanceof EmptyTranscriptRefusal) return true;
  return e instanceof Error && (e.message === "session has no engine id to resume" || e.message.startsWith("session is no longer resumable") || e.message.startsWith(TASK_CLAIM_RESUME_REFUSAL_PREFIX));
}

export async function buildServer(deps: GatewayDeps): Promise<FastifyInstance> {
  // trustProxy is DELIBERATELY left at its default (false): Fastify would otherwise derive `req.ip` from an
  // attacker-controlled X-Forwarded-For. Every trust decision here goes through `classOf` (gateway/trust-tier.ts
  // `requestClass`), which reads the socket peer and the listener a request arrived on — never `req.ip`, never a
  // forwarded header as a credential — so the class stays correct regardless of this setting.
  // Card 23496950: Fastify is ALWAYS plain HTTP — the loopback listener every in-host consumer dials.
  // TLS belongs to the separately created REMOTE listener (gateway/remote-listener.ts), never to this app.
  const remoteAccessConfig = resolveConfig(undefined, deps.db.getPlatformConfig()).remoteAccess;
  // Card 4cbbc343 (M1): ONE source of truth for whether remote trust is live — the tier wall's registration, the
  // Host allowlist, the Origin rule, the fail-closed check below and the listener composition all read it.
  const remoteTrust = resolveRemoteTrust(remoteAccessConfig);
  // The request's trust class, decided ONLY by requestClass (gateway/trust-tier.ts). Pure, so handlers call it directly.
  const classOf = (req: { raw: Parameters<typeof requestClass>[0] }): RequestClass => requestClass(req.raw);
  // `logger: false`: see GATEWAY_LOG_SERIALIZERS's doc above for the redaction seam to plug in FIRST if
  // this is ever flipped to a real logger.
  const app: FastifyInstance = Fastify({ logger: false });
  // In front of every route and plugin: credentials out of each error answer.
  maskErrorAnswers(app);
  if (deps.remoteEndpoint) {
    const ref = deps.remoteEndpoint;
    // preClose (not onClose): runs BEFORE Fastify starts closing its own server, so the remote listener is
    // torn down first instead of queueing behind the loopback server's connection drain.
    app.addHook("preClose", async () => { await ref.closeProxy?.(); await ref.close?.(); });
  }

  // @decision 4a22aab8 — never register a guard onRequest hook above this websocket register: a guard that
  // replies 401/403/429 first strands the rejected upgrade's socket and app.close() never settles.

  // handleProtocols closes the gateway-token leak (card 42abca6a): absent this option, ws@8 echoes the
  // FIRST client-offered Sec-WebSocket-Protocol entry verbatim into the 101 response — and that entry used
  // to BE the token. selectWsSubprotocol always negotiates the fixed generic marker (or nothing, if the
  // client didn't offer it), never the token-carrying `loom.bearer.*` entry — see gateway/trust-tier.ts.
  await app.register(websocket, { options: { handleProtocols: selectWsSubprotocol, maxPayload: WS_MAX_PAYLOAD_BYTES } });

  // --- CSRF / DNS-rebind backstop (one onRequest hook, the FIRST GUARD hook — registered right after the
  //     websocket plugin ON PURPOSE, see the guard above — so it is inherited by EVERY route and the
  //     static plugin below, all of which register after it: UNIFORM coverage with no per-route N-1 gap;
  //     Fastify only inherits a parent hook into children registered AFTER it). The daemon binds
  //     127.0.0.1 only, but a loopback bind ALONE does not stop two browser-borne attacks:
  //       (a) CSRF — any cross-origin page the user visits can fire `mode:'no-cors'` side-effect POSTs
  //           (/api/orchestration/kill, /api/usage/clear-hold, /api/sessions/:id/stop); a no-cors request
  //           still carries the page's Origin header.
  //       (b) DNS-rebind — a page on attacker.com that rebinds its DNS to 127.0.0.1 can reach the host-RCE
  //           POST /api/terminals; the rebinding page still sends its OWN (attacker) Host header.
  //     The hook closes both:
  //       • Origin (anti-CSRF): if PRESENT, its hostname must be loopback (127.0.0.1 / localhost) — every
  //         external/rebind origin is refused 403. An ABSENT Origin is ALLOWED (fail-safe): the CLI,
  //         Run-API-key clients and server-to-server callers send none and MUST keep working.
  //       • Host (anti-DNS-rebind): the Host hostname must be loopback — a rebinding page still presents its
  //         attacker Host (evil.com[:port]) → 403. The hostname is the tell.
  //     We match the loopback HOSTNAME, not a single bound-port pin, deliberately: (1) the dev `pnpm web`
  //     proxy serves the UI from :5317 and forwards to the daemon, so the browser's Origin stays
  //     `http://localhost:5317` (changeOrigin rewrites Host, not Origin) — a bound-port-only Origin pin would
  //     sever the dev WebSocket + POSTs; (2) the in-process test suite injects with Host `localhost:80`, so a
  //     bound-port-only Host pin would 403 it; (3) the port adds no security here — both threats are external
  //     hostnames, and a loopback-port origin already implies local code execution. The bound-port loopback
  //     origin/host (paths.ts PORT = LOOM_PORT||4317, the same constant index.ts listens on) is of course a
  //     subset of "loopback hostname" and stays allowed. ADDITIVE: the /internal/* class gate
  //     below is untouched — defence in depth.
  const isLoopbackHostname = (h: string | null): boolean => h === "127.0.0.1" || h === "localhost";
  // Card 23496950 — remote Host/Origin reconciliation. A real remote client's Host is whatever hostname/IP
  // it dialled: the configured `bindHost` (unless that is a wildcard, which no client dials) or an entry of
  // the human-set `remoteAccess.allowedHosts` — EXACT, case-insensitive, never a wildcard/suffix, so an
  // attacker's own domain (and the literal `0.0.0.0`) still fails. Only live when a remote bind is
  // configured (`isTrustTierHookActive`); otherwise this degrades to isLoopbackHostname exactly.
  // WHATWG URL.hostname keeps an IPv6 literal BRACKETED; the allowlist is stored bare — brackets are
  // stripped on both sides (`remoteHostAllowlist` normalises its side).
  const stripBrackets = (h: string): string => (h.startsWith("[") && h.endsWith("]")) ? h.slice(1, -1) : h;
  const remoteHosts: ReadonlySet<string> = new Set(isTrustTierHookActive(remoteAccessConfig) ? remoteHostAllowlist(remoteAccessConfig) : []);
  // Host check: hostname-level (the port adds nothing against DNS-rebind — the attacker's hostname is the tell).
  const isAllowedHostname = (h: string | null): boolean => {
    if (isLoopbackHostname(h)) return true;
    if (h === null || remoteHosts.size === 0) return false;
    return remoteHosts.has(stripBrackets(h).toLowerCase());
  };
  // Origin check is PEER-scoped and, for a remote peer, FULL-origin (scheme + host + the remote listener's
  // port). A loopback peer keeps the loopback-only rule: otherwise another local web service at
  // `http://<allowedHost>:8080`, open in a browser on the daemon host, could read loopback-exempt GETs and
  // `/ws/fleet`. A non-loopback peer may ONLY present an origin equal to one of the remote listener's own.
  const isAllowedOrigin = (originRaw: string, cls: RequestClass): boolean => {
    const h = hostnameOf(originRaw, true);
    // No remote bind configured ⇒ no remote peer can exist: byte-identical to the pre-remote loopback rule.
    if (cls.kind === "loopback" || remoteHosts.size === 0) return isLoopbackHostname(h);
    const ep = deps.remoteEndpoint?.current;
    if (!ep || h === null || remoteHosts.size === 0) return false;
    let origin: string;
    try { origin = new URL(originRaw).origin.toLowerCase(); } catch { return false; }
    for (const host of remoteHosts) {
      const hostPart = host.includes(":") ? `[${host}]` : host;
      let want: string;
      try { want = new URL(`${ep.scheme}://${hostPart}:${ep.port}`).origin.toLowerCase(); } catch { continue; }
      if (origin === want) return true;
    }
    return false;
  };
  const hostnameOf = (raw: string, withScheme = false): string | null => {
    try { return new URL(withScheme ? raw : `http://${raw}`).hostname; } catch { return null; }
  };
  // Card a3d48a15: ONE diagnosable line per header family per minute when a proxy-shaped header downgrades a loopback-peer
  // request (a mis-pointed reverse proxy, or a local HTTP proxy relaying the claude CLI's MCP calls). Header NAMES only —
  // this log is shared across tenants, so a value (an address, a token-bearing Via) never goes in.
  const forwardedLogGate = createForwardedLogGate();
  const forwardedRefusal = (req: { raw: Parameters<typeof requestClass>[0] }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) =>
    reply.code(403).send(forwardedRefusalBody(proxyShapedHeaderName(req.raw.headers) ?? "unknown"));
  app.addHook("onRequest", async (req, reply) => {
    const cls = classOf(req);
    if (cls.kind === "remote" && cls.via === "forwarded") {
      const hdr = proxyShapedHeaderName(req.raw.headers);
      if (hdr !== null && forwardedLogGate(hdr, Date.now())) {
        console.warn(`[gateway] a request on the daemon's own port carrying the proxy-shaped header "${hdr}" (values never logged) is treated as REMOTE, not loopback. A reverse proxy must target remoteAccess.proxyPort; a local HTTP proxy relaying a local client (HTTP_PROXY/HTTPS_PROXY — Fiddler, Charles, mitmproxy, a corporate agent) needs 127.0.0.1/localhost in NO_PROXY. Logged at most once a minute per header family.`);
      }
    }
    // Fail-closed invariant (card 4cbbc343 M1): a request classed remote while NO trust-tier wall is registered can
    // only be a config/wiring inconsistency — refuse it rather than let a remote class fall through to loopback-era
    // guards that assume "remote ⇒ the wall is on".
    // An UNDETERMINABLE peer address (no socket — only a test seam such as `injectWS`) keeps its pre-existing behaviour.
    if (cls.kind === "remote" && !remoteTrust.tierWall && (cls.via !== "peer" || peerAddressOf(req.raw) !== "")) {
      return cls.via === "forwarded" ? forwardedRefusal(req, reply) : reply.code(403).send({ error: "forbidden" });
    }
    if (cls.kind === "remote" && cls.via === "proxy") {
      // The trusted-proxy listener: trust follows the LISTENER, so this only decides whether the request's own
      // Host/Origin are consistent with a configured entry. Funnel-fronted requests are refused on every route.
      if (typeof req.headers["tailscale-funnel-request"] === "string") return reply.code(403).send({ error: "funnel requests refused" });
      const entry = trustedProxyEntryForHost(req.headers.host, remoteTrust.trustedOrigins);
      if (entry === null) return reply.code(403).send({ error: "host header not allowed" });
      if (!proxyOriginAllowed(req.headers.origin, entry)) return reply.code(403).send({ error: "cross-origin request refused" });
      return;
    }
    const origin = req.headers.origin;
    // OAuth2 loopback callback (agent-tooling P5a): the ONE deliberate exemption from the Origin check.
    // The user's browser reaches this route via a TOP-LEVEL navigation the OAuth PROVIDER redirects —
    // never a fetch/XHR the daemon's own UI issues — so it is not itself a CSRF-able action (there is no
    // state-changing effect without also presenting a valid, single-use `state` the callback handler
    // checks). A top-level GET redirect ordinarily carries no Origin at all, but some providers/proxies do
    // send one; this route alone tolerates an external Origin rather than 403ing a legitimate provider
    // redirect. The Host check below still applies (it's still bound loopback-only), and the callback's
    // own `state` correlation is the real defense (see connections/oauth.ts).
    const isOAuthCallback = req.method === "GET" && (req.url.split("?")[0] ?? req.url) === "/oauth/callback";
    // PRESENT Origin must be loopback (or, when a remote bind is configured, the bindHost — see
    // isAllowedHostname above). An ABSENT Origin is the fail-safe ALLOW path for non-browser clients
    // (CLI / Run-API-key / server-to-server). A present-but-malformed Origin — including the literal
    // "null" origin (a sandboxed-iframe CSRF sends `Origin: null`), which fails to parse → not allowed →
    // 403 — is REJECTED (the safer behavior).
    if (!isOAuthCallback && typeof origin === "string" && origin.length > 0 && !isAllowedOrigin(origin, cls)) {
      return reply.code(403).send({ error: "cross-origin request refused" });
    }
    // @decision b49e7983 — Sec-Fetch-Site backstop for the Origin-absent fail-safe above (/api/* only,
    // method-agnostic, exact "cross-site" match, same-site/same-origin/none/malformed all stay allowed).
    const routePattern = req.routeOptions.url;
    const secFetchSite = req.headers["sec-fetch-site"];
    const originAbsent = !(typeof origin === "string" && origin.length > 0);
    if (originAbsent && routePattern?.startsWith("/api/") && secFetchSite === "cross-site") {
      return reply.code(403).send({ error: "cross-origin request refused" });
    }
    // Host must be present and allowed (DNS-rebind defence). Real HTTP clients always send Host; a
    // missing/disallowed Host → reject.
    const host = req.headers.host;
    if (!isAllowedHostname(typeof host === "string" && host.length > 0 ? hostnameOf(host) : null)) {
      return reply.code(403).send({ error: "host header not allowed" });
    }
  });

  // Card 3c205fb5 — the registry of open WS sockets keyed by the gateway token id that authenticated
  // them (gateway/token-sockets.ts), plus the per-request scratch map the trust-tier hook below uses to
  // hand that id to the WS route handler reached right after it. Declared here (ahead of the hook) so
  // both are in scope for it; also read/written much further down, by the three WS route handlers and
  // the gateway-token REST admin routes.
  const gatewayTokenSockets = deps.gatewayTokenSockets ?? new GatewayTokenSocketRegistry();
  const wsGatewayTokenId = new WeakMap<FastifyRequest, string>();

  // --- Trust-tier wall (access-story Phase A, card 766f8b50; see gateway/trust-tier.ts). Registered
  // right after the CSRF hook above (same inheritance reasoning — Fastify only inherits a parent hook
  // into children registered AFTER it) so coverage is uniform once live. SHIPS INERT: `remoteAccessConfig`
  // was already resolved ONCE at the top of this function, daemon-global like gitWriteTimeouts below — a config change needs a daemon
  // restart — and the hook is only ever REGISTERED when a non-loopback bind is actually configured — off
  // by default, so today's daemon never even allocates it (byte-identical, not just a no-op check).
  if (remoteTrust.tierWall) {
    const verifyGatewayToken = deps.verifyGatewayToken ?? (() => false);
    // Phase C rate limiter (card 6bc02f50): ONE instance for this hook's lifetime — in-memory sliding-window
    // request caps + the per-ip failed-auth throttle, never a hard lock (gateway/remote-rate-limit.ts).
    // `remoteAccessConfig.rateLimit` always has a value once `enabled` (see PLATFORM_DEFAULTS in
    // shared/config.ts), but a defensive fallback keeps this hook from ever throwing on a malformed
    // override that slipped past validation.
    const rateLimitPolicy = remoteAccessConfig.rateLimit ?? {
      perIpPerMin: 120, perTokenPerMin: 600, authFailLockout: { maxAttempts: 5, windowMs: 600000, lockoutMs: 900000 },
    };
    const rateLimiter = createRemoteRateLimiter(rateLimitPolicy);
    // Card 4729d007: every limiter 429 names when the window next frees a slot, so the web client waits exactly that
    // long instead of guessing (it still falls back to its own backoff when the header is absent).
    const tooManyRequests = (reply: FastifyReply, retryAfterSecs: number, body: Record<string, unknown>) =>
      reply.code(429).header("retry-after", String(retryAfterSecs)).send(body);
    app.addHook("onRequest", async (req, reply) => {
      const cls = classOf(req);
      const ip = peerAddressOf(req.raw); // rate-limit KEY only — the trust decision is `cls`
      if (cls.kind === "loopback") return; // arrived via the loopback interface — pass through unchanged, EXEMPT from the rate limiter too
      // Card 4cbbc343: every peer behind the trusted-proxy listener (or a proxy-shaped header on the daemon's own
      // port) is the SAME local socket address, so per-ip keys and lockouts are meaningless there — see below.
      const sharedPeer = cls.via === "proxy" || cls.via === "forwarded";
      // `req.routeOptions.url` is the matched route's registered PATTERN (find-my-way resolves it before
      // onRequest hooks run). It is undefined only when no route matched at all (a 404) — treat that
      // EXPLICITLY as Tier 0 rather than falling back to `req.url` (the attacker-controlled resolved path),
      // so an unmatched path's own text can never influence tier classification.
      const routePattern = req.routeOptions.url;
      const tier = routePattern === undefined ? 0 : routeTier(req.method, routePattern);
      // Card 4cbbc343 (F1): the SPA shell is public to the trusted-proxy class ONLY (see isStaticShellRoute) — a browser
      // must load the app before it can present a token. Keyed on the matched pattern. Deliberately NOT rate-limited:
      // it is public static bytes, and every proxied request arrives from 127.0.0.1, so any shared bucket would let one
      // tailnet peer 429 the owner's own app load (the API paths below keep their throttles).
      if (cls.via === "proxy" && isStaticShellRoute(req.method, routePattern)) return;
      if (tier === 0) return cls.via === "forwarded" ? forwardedRefusal(req, reply) : reply.code(403).send({ error: "forbidden" });
      if (tier === 2) {
        // The webhook ingress is not reachable through the trusted-proxy listener (card 4cbbc343): a browser front
        // has no business relaying it, and it would be the one public route on that listener.
        if (sharedPeer) return cls.via === "forwarded" ? forwardedRefusal(req, reply) : reply.code(403).send({ error: "forbidden" });
        // Tier 2 (card 8fbedcac): PUBLIC webhook ingress, signature-gated — NEVER reads Authorization at
        // all, so a Tier-1 gateway token has no code path here (it cannot grant Tier-2 access) and this
        // request can never grant Tier-1 access either — isolation by construction, not a denylist check.
        // Still runs through the per-ip sliding-window cap for basic edge DoS protection; the route's own
        // per-endpoint HMAC verify (webhooks/ingress.ts) is the real authorization gate.
        if (!rateLimiter.allowRequest(ip, Date.now())) return tooManyRequests(reply, rateLimiter.retryAfterSecs("ip", ip, Date.now()), { error: "rate limit exceeded" });
        return;
      }
      // Tier 1: require a valid gateway token on a remote request (Phase B: gateway_tokens, verified via
      // deps.verifyGatewayToken — see index.ts). A browser cannot set an Authorization header on a
      // WebSocket upgrade, so the three WS routes (/ws/term, /ws/companion, /ws/fleet) ALSO accept the
      // token via the Sec-WebSocket-Protocol
      // subprotocol (preferred — the double-subprotocol contract, card 42abca6a: the client offers
      // `[loom.v1, loom.bearer.<token>]`, resolveWsSubprotocolToken extracts the token BY PREFIX, and the
      // 101 response's own echoed subprotocol is always the fixed `loom.v1` marker — see
      // selectWsSubprotocol/handleProtocols above — never the token itself) or a documented `?token=`
      // query-param fallback. Every other Tier-1 route stays Authorization-Bearer-only.
      const auth = req.headers.authorization;
      let token = typeof auth === "string" ? /^Bearer\s+(.+)$/i.exec(auth)?.[1] : undefined;
      // A bearer-carrying subprotocol offered WITHOUT the generic marker (the malformed single-entry
      // shape the old token-leak relied on) is a rejected offer — no falling back to `?token=` for it. It
      // is NOT returned here (CR follow-up on card 42abca6a): an early return would bypass the
      // ip failure-throttle/request-cap gates below, letting a bearer-only spam loop dodge the per-ip DoS cap
      // every other Tier-1 rejection respects. Instead it's folded into the SAME rate-limited 401 path as
      // an unverified token, below.
      let wsProtocolRejected = false;
      // Card 3c205fb5: also used below to stash the resolved token id for the WS handler to register.
      const isWsRoute = routePattern === "/ws/term/:sessionId" || routePattern === "/ws/companion/:sessionId" || routePattern === "/ws/fleet";
      if (!token && isWsRoute) {
        const proto = req.headers["sec-websocket-protocol"];
        const resolved = resolveWsSubprotocolToken(typeof proto === "string" ? proto : undefined);
        if (resolved.outcome === "rejected") {
          wsProtocolRejected = true;
        } else {
          const q = req.query as { token?: unknown };
          token = resolved.outcome === "token" ? resolved.token : (typeof q?.token === "string" ? q.token : undefined);
        }
      }
      // @decision 4cbbc343 — VERIFY FIRST, THROTTLE ONLY THE FAILURE PATH, on BOTH listeners (extends 4cbbc343 M3, which
      // first did this for the trusted-proxy class). Do not restore a per-ip hard lockout, and do not gate a valid token
      // by an ip's failure count or a pre-auth cap: behind NAT/CGNAT or a shared office ip that lets one guesser lock out
      // the owner, the owner's success used to reset the guesser's count, and tokens are 256-bit so a lockout adds no
      // brute-force protection. A valid token meets only its own per-token cap and never touches a failure counter; a
      // success never resets one. ONE sequence, parameterised only by the counters, so the two paths cannot drift.
      const verifyThenThrottle = (opts: { preAuth: (at: number) => boolean; failed: (at: number) => boolean; failedMsg: string; preAuthRetry: (at: number) => number; failedRetry: (at: number) => number }) => {
        const at = Date.now();
        if (!wsProtocolRejected && verifyGatewayToken(token)) {
          if (!rateLimiter.allowToken(token as string, at)) return tooManyRequests(reply, rateLimiter.retryAfterSecs("token", token as string, at), { error: "rate limit exceeded" });
          // Card 3c205fb5: stash the authenticating token's id on THIS request so the WS route handler
          // (same request object, reached right after this hook returns) can register the real socket in
          // gatewayTokenSockets — the registry a later revoke/pause/rotate/delete uses to close it.
          if (isWsRoute && token) {
            const tokenId = deps.identifyGatewayToken?.(token);
            if (tokenId) wsGatewayTokenId.set(req, tokenId);
          }
          return;
        }
        if (!opts.preAuth(at)) return tooManyRequests(reply, opts.preAuthRetry(at), { error: "rate limit exceeded" });
        // Only a non-empty PRESENTED credential that fails to verify counts as a credential-guessing signal — an
        // entirely absent token is ordinary unauthenticated first contact. A rejected WS subprotocol offer DID
        // present a (malformed) credential, so it counts the same as a wrong one.
        // Card cf9ebab9: the failed-auth 429 carries the SAME additive `code` as the 401 below. Verify-first means this line
        // is reached ONLY for a request whose token just FAILED verification (never a valid one), so "this browser needs a
        // (new) gateway token" is true of it — and a stale/revoked token on a shared ip (a guesser filled the bucket) would
        // otherwise lose the actionable banner signal, since the web client used to key on 401 alone. `error` is unchanged.
        if ((wsProtocolRejected || token) && !opts.failed(at)) return tooManyRequests(reply, opts.failedRetry(at), { error: opts.failedMsg, code: GATEWAY_TOKEN_REQUIRED_BODY.code });
        // Card b855c37d: `code` + `hint` are ADDITIVE — `error` stays byte-identical so every string-matcher
        // keeps working. Absent and wrong tokens get the identical body (no oracle), and the hint states only
        // what any 401 already implies; it names no path, secret, or `loom open` pointer (that pointer is the
        // LOOPBACK guard's own credential, which must never arm on this 401 — decision 093981dd).
        return reply.code(401).send(GATEWAY_TOKEN_REQUIRED_BODY);
      };
      // Trusted-proxy class: every caller shares one local socket address, so ONE shared pre-auth bucket and ONE shared
      // failed-auth bucket (PROXY_FAILED_AUTH_PER_MIN) — nothing is keyed by ip. Direct listener: keyed per ip.
      if (sharedPeer) {
        return verifyThenThrottle({ preAuth: (at) => rateLimiter.allowProxyPreAuth(at), failed: (at) => rateLimiter.allowProxyFailedAuth(at), failedMsg: "too many failed attempts — try again shortly", preAuthRetry: (at) => rateLimiter.retryAfterSecs("proxyPre", "", at), failedRetry: (at) => rateLimiter.retryAfterSecs("proxyFail", "", at) });
      }
      return verifyThenThrottle({ preAuth: (at) => rateLimiter.allowIpPreAuth(ip, at), failed: (at) => rateLimiter.allowIpFailedAuth(ip, at), failedMsg: "too many failed attempts — try again later", preAuthRetry: (at) => rateLimiter.retryAfterSecs("ip", ip, at), failedRetry: (at) => rateLimiter.retryAfterSecs("ipFail", ip, at) });
    });
  }

  // @decision 9ccedbee — never gate this hook by routeTier/Tier classification again: v1 did, left every
  // Tier-1 route open, and a real Loom agent exploited exactly that gap. This hook asks its own question
  // ("does an agent need this from a shell?"), not trust-tier.ts's "is this safe for a remote human?".
  //
  //   - Scope: every non-GET/HEAD `/api/*` route, PLUS the `/ws/term` and `/ws/companion` upgrades (both
  //     viewing AND writing — card 351e89af), PLUS EVERY method on every `/internal/*` route
  //     (default-deny, card a31b18fa; the only exemption is `INTERNAL_BEARER_EXEMPT`, i.e.
  //     `POST /internal/hook` — see the comment at `isGuardedInternal` below). Untouched: `/mcp/:sessionId`,
  //     `/hooks/*`, `/oauth/callback`, `/ws/fleet`. `/api/*` GET reads are deliberately NOT gated (settled
  //     policy, card 214caa53 GAP 2) — filesystem access already grants the same read surface, so gating
  //     adds no material barrier at real cost to the UI/CLI/health probes; `/internal/*` GETs ARE gated (operator/admin
  //     surface, not the viewport read API — a31b18fa).
  //   - Credential: `Authorization: Bearer <deps.loopbackSecret>` for `/api/*` writes and every guarded
  //     `/internal/*` route (constant-time compared); for the WS upgrades, the same secret via the remote tier's own
  //     `Sec-WebSocket-Protocol: loom.v1, loom.bearer.<secret>` mechanism — reused verbatim, not
  //     reinvented; the web client sends only this now (gatewayCredential.ts's `socketAuth`). Optional
  //     dep — ABSENT ⇒ no-op (partial-stub tests stay byte-identical); `index.ts` (the only real boot
  //     path) always supplies it.
  //
  // @decision 89bde4c9 — the loopback `?token=` ws fallback is REMOVED here; never re-add it to this
  // guard. The REMOTE Tier-1 `?token=` fallback is a SEPARATE, untouched mechanism in the trust-tier
  // wall hook above (this file, `if (remoteTrust.tierWall)`, ~:701) — trust-tier.ts itself only supplies the `resolveWsSubprotocolToken` helper that hook calls.
  //
  //   - TEST NOTE: the socket peer address (via `requestClass`) is what this hook (and the trust-tier wall above) key
  //     loopback-vs-remote off — Fastify's `injectWS` helper does NOT default it the way `.inject()`
  //     does; card 214caa53 GAP 1 (same record above) covers the mechanics this forces on tests.
  if (deps.loopbackSecret !== undefined) {
    const loopbackSecret = deps.loopbackSecret;
    app.addHook("onRequest", async (req, reply) => {
      const routePattern = req.routeOptions.url;
      if (routePattern === undefined) return;
      const isGuardedApiWrite = req.method !== "GET" && req.method !== "HEAD" && routePattern.startsWith("/api/") &&
        !(req.method === "POST" && LOOPBACK_GUARD_KEY_AUTHED_EXEMPT.includes(routePattern));
      const isTermSocket = routePattern === "/ws/term/:sessionId";
      // Card 351e89af: the identical predicate as isTermSocket above, applied to the Companion's OWN
      // inbound chat socket — gating the whole upgrade (not per-message) so reaching the handler at all
      // already proves the loopback secret, exactly like /ws/term.
      const isCompanionSocket = routePattern === "/ws/companion/:sessionId";
      // Never leave /internal/shutdown or /internal/update gated by loopback-IP alone; both must also
      // pass this bearer guard — stopping the daemon / installing+restarting code is too large a blast
      // radius. POST /internal/hook stays EXCLUDED (no credential, every session start).
      //
      // @decision 93249b52 — /internal/merge-quarantine/clear (round 4) joins the same bearer-guarded
      // set: re-exposing a quarantined repo to further canonical-mutating writes is a comparable blast
      // radius, not an ordinary /api/* write.
      // Card c0be9bf9: /internal/merge-quarantine/clear-by-path (the no-project-resolution twin) joins
      // the SAME set and the SAME tier — it performs the identical clear, just addressed by repoPath/id
      // instead of projectId/repoKey, so it carries the identical blast radius.
      //
      // Card 9497bb7e: /internal/merge-quarantine/clear-broad-union joins the SAME set and tier — it
      // destroys a whole union's own `genuineContributorKeys`-guarded victim set (its `dryRun:true` form
      // included, since the SAME route handles both and nothing should distinguish them at this gate).
      //
      // @decision a31b18fa — /internal/* is DEFAULT-DENY: every method on every route requires the
      // bearer unless the pattern is in INTERNAL_BEARER_EXEMPT. A new /internal route is guarded
      // without anyone remembering to list it.
      const isGuardedInternal = routePattern.startsWith("/internal/") && !INTERNAL_BEARER_EXEMPT.includes(routePattern);
      if (!isGuardedApiWrite && !isTermSocket && !isCompanionSocket && !isGuardedInternal) return;
      // This check is what scopes the hook to loopback, not a defensive no-op: a non-loopback caller
      // reaching here either already passed/failed the trust-tier wall above, or has no non-loopback bind
      // to reach at all.
      // @decision 214caa53 — an empty/undeterminable peer address on a guarded route is REJECTED
      // (401), never treated as "confirmed non-loopback" — fail CLOSED, unconditionally; no bearer
      // credential rescues it, since we can't confirm this is the loopback caller it's scoped to trust.
      const ip = peerAddressOf(req.raw);
      if (ip === "") {
        // Distinct body from the credential-rejection cases below (Code Review nitpick, card 214caa53):
        // this reject is unconditional on the address — no credential can rescue it — so telling the
        // caller to go fetch one via `loom open` would point at the one thing that will NOT help here.
        return reply.code(401).send({ error: "unauthorized — peer address undeterminable" });
      }
      if (classOf(req).kind !== "loopback") return;
      let presented: string | undefined;
      if (isTermSocket || isCompanionSocket) {
        const proto = req.headers["sec-websocket-protocol"];
        const resolved = resolveWsSubprotocolToken(typeof proto === "string" ? proto : undefined);
        if (resolved.outcome === "rejected") {
          // Malformed single-entry bearer offer (the shape card 42abca6a's leak relied on) — reject
          // outright, never fall back to `?token=`, mirroring the remote tier's own reasoning exactly.
          return reply.code(401).send({ error: "unauthorized — see `loom open` for how to obtain the local access credential" });
        }
        // @decision 89bde4c9 — no `?token=` fallback here: a loopback ws secret never rides a URL.
        presented = resolved.outcome === "token" ? resolved.token : undefined;
      } else {
        const auth = req.headers.authorization;
        presented = typeof auth === "string" ? /^Bearer\s+(.+)$/i.exec(auth)?.[1] : undefined;
      }
      if (!verifyLoopbackSecret(presented, loopbackSecret)) {
        return reply.code(401).send({ error: "unauthorized — see `loom open` for how to obtain the local access credential" });
      }
    });
  }

  // @decision 280b1e44 — never gate this hook on remote-bind config or role: it authenticates every
  // first-party `/mcp*` route by a per-session token + liveness ONLY, unconditionally, because the URL
  // session id alone (this hook's whole reason to exist) is a PUBLIC, listable credential.
  //
  // Prefix-matched (`/mcp*`, not an 8-item allowlist) so a future 9th first-party route is covered for
  // free. Credential: `Authorization: Bearer <per-session mcpToken>` — a2407ed4's per-session-token
  // shape (agent caller, high-frequency), never 9ccedbee's shared loopback secret (human caller). Verified
  // via `deps.pty.verifyMcpToken` (token) AND `deps.pty.isMcpReachable` (liveness — a token match alone
  // is NOT enough; a Live/CodexLive entry survives exit with `alive:false`, so an exited-but-unarchived
  // session's stale token would otherwise still verify). Role gates (isLoomDev for /mcp-platform, role
  // checks for the rest) stay in each router's OWN resolveRole — this hook is identity + liveness only.
  // Returns 401 strictly BEFORE any route handler's `reply.hijack()` runs (onRequest always precedes the
  // handler). Logs a refusal's session id + matched pattern only — never the presented/expected token.
  // `?.` on both PtyHost calls (mirrors `markMcpSeen`/`consumeToolAttribution?.` elsewhere in this file):
  // an absent method on a test's minimal `pty` stub reads `undefined`, failing closed (401), never open.
  app.addHook("onRequest", async (req, reply) => {
    const routePattern = req.routeOptions.url;
    if (routePattern === undefined || !routePattern.startsWith("/mcp")) return;
    const { sessionId } = (req.params ?? {}) as { sessionId?: unknown };
    if (typeof sessionId !== "string" || !sessionId) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    const auth = req.headers.authorization;
    const token = typeof auth === "string" ? /^Bearer\s+(.+)$/i.exec(auth)?.[1] : undefined;
    const ok = !!deps.pty.verifyMcpToken?.(sessionId, token) && !!deps.pty.isMcpReachable?.(sessionId);
    if (!ok) {
      // eslint-disable-next-line no-console
      console.warn(`[mcp-auth] refused sessionId=${sessionId} pattern=${routePattern}`);
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  // Cards 80c113f7 / c62544fa: records, per first-party `/mcp*` router, that the CLIENT is connected: it sent
  // something it only sends after it got its `initialize` answer. The answer being written proves nothing (the
  // daemon also answers a request the engine gave up on while the event loop stood still), and `mcpRouterSeenAt`
  // records mere arrival. Not airtight: such a message sent during a stall by a client that then gave up still
  // counts. The idle-watcher's connect check reads this. Observation only: never alters a request.
  const MCP_CONNECTED_METHODS = new Set(["notifications/initialized", "tools/list", "tools/call"]);
  const MCP_ROUTE_ROUTER: Record<string, string> = {
    "/mcp/:sessionId": "task", "/mcp-orch/:sessionId": "orchestration", "/mcp-platform/:sessionId": "platform",
    "/mcp-audit/:sessionId": "audit", "/mcp-user-audit/:sessionId": "user-audit", "/mcp-setup/:sessionId": "setup",
    "/mcp-run/:sessionId": "run", "/mcp-mail/:sessionId": "mail",
  };
  app.addHook("preHandler", async (req) => {
    const router = MCP_ROUTE_ROUTER[req.routeOptions.url ?? ""];
    if (!router) return;
    const entries = Array.isArray(req.body) ? req.body : [req.body];
    if (!entries.some((e) => MCP_CONNECTED_METHODS.has(String((e as { method?: unknown } | null | undefined)?.method)))) return;
    const { sessionId } = (req.params ?? {}) as { sessionId?: unknown };
    if (typeof sessionId !== "string" || !sessionId) return;
    try { deps.pty.recordMcpConnected?.(sessionId, router); } catch { /* observation only — never into the request path */ }
  });

  // C2 of the WS delta-push umbrella (1efde4ba) — see GatewayDeps.fleetHub's doc above for why this is
  // test-injectable rather than always-fresh.
  const fleetHub = deps.fleetHub ?? new FleetHub();
  // C3: wire the DB/SessionService reads the coalescer needs, then register it as the Db's post-commit
  // session change-feed sink — every sessions-table mutation (insert/archive/every UPDATE) now resolves,
  // after fleet-hub's own debounce, into a coalesced session:upsert/session:remove broadcast. Inert with
  // no fleet socket connected (markSessionDirty's own early-out).
  fleetHub.attach(deps.db, deps.sessions);
  deps.db.sessionChangeListener = (id) => fleetHub.markSessionDirty(id);
  // C5: wire OrchestrationControl's pause()/resume() mutations to a `status` broadcast, the same shape
  // as the session feed one line up. No debounce here (contrast markSessionDirty's DIRTY_FLUSH_MS) — a
  // pause/resume payload (pausedScopes()/schedulerEnabled) is already in-memory with no DB read to
  // amortize, and pause/resume are rare human/system actions, not a bursty stream, so a synchronous
  // broadcast per mutation is enough. `broadcast()`'s own per-socket loop is already inert with no fleet
  // socket connected (nothing to send to), matching the "no work when nobody's listening" discipline.
  // Card 670b2081: orchestration events ride the same socket. `active` is asked at append time so the
  // wire projection costs nothing with no fleet socket attached; dispatch is the Db's tx-deferred queue
  // (rollback emits nothing, commit emits once) and is independent of the alert-webhook's listener slot.
  deps.db.eventObserver = {
    active: () => fleetHub.size > 0,
    notify: (event) => fleetHub.broadcast({ t: "event", managerId: event.managerSessionId, event }),
  };
  // Card 55de3b68: the Request inbox's change signal — contentless, coalesced and post-commit by the Db
  // (questionsChangeListener); `size > 0` keeps it inert with no fleet socket, like the event observer.
  deps.db.questionsChangeListener = () => {
    if (fleetHub.size > 0) fleetHub.broadcast({ t: "questions" });
  };
  // The one shape of the pause state, for the ws frame and GET /api/orchestration/status.
  const pauseStatus = () => ({
    pausedScopes: deps.control.pausedScopes(), schedulerEnabled: deps.schedulerEnabled ?? false,
    pauses: deps.control.standingPauses?.() ?? [], unsaved: deps.control.isUnsaved?.() ?? false,
  });
  deps.control.statusChangeListener = () => {
    fleetHub.broadcast({ t: "status", ...pauseStatus() });
  };

  // --- Inbound webhook ingress (agent-tooling epic P5b, card 8fbedcac) — the Tier-2 public route
  // (POST /hooks/:endpointPath, gateway/trust-tier.ts). Registered UNCONDITIONALLY (ships inert, mirrors
  // every other REST route): no endpoints exist by default, and a missing OR disabled endpoint always
  // 404s regardless of bind — the real gate is a valid+enabled endpoint AND a passing HMAC verify,
  // independent of whether remoteAccess is configured. This is deliberately NOT coupled to
  // isTrustTierHookActive: unlike Tier 1 (which needs the remote-bind hook live to mean anything), a
  // Tier-2 endpoint is reachable from loopback too (useful for local testing) and stays fully
  // HMAC-gated either way. ---
  // Card af165ec7: resolveWakeTarget redirects a stale wake-mode target to its live superseding manager
  // — see WebhookIngressDeps.resolveWakeTarget's own doc. Guarded with a typeof check (not a bare
  // arrow) so a hermetic test's hand-built `sessions` stub that never implements the new method keeps
  // working byte-identical, exactly as every other optional dep in this wiring already does.
  registerWebhookIngress(app, {
    db: deps.db, sessions: deps.sessions, pty: deps.pty,
    resolveWakeTarget: typeof deps.sessions.resolveWakeDeliveryTarget === "function"
      ? (id) => deps.sessions.resolveWakeDeliveryTarget(id) : undefined,
    deliveryHold: typeof deps.sessions.webhookDeliveryHold === "function"
      ? (endpoint) => deps.sessions.webhookDeliveryHold(endpoint) : undefined,
  });

  // --- Single-process mode (Releases v1, Part 1): serve the PREBUILT web viewport from the daemon's own
  // loopback origin, so the whole app runs as ONE process on one port (the prerequisite for `npx loomctl`).
  // ADDITIVE + dev-safe: in dev the vite server (:5317) still serves the UI and proxies /api + /ws here,
  // so `pnpm web` is byte-for-byte unchanged — this only adds a second way to reach the UI. The web app
  // calls RELATIVE /api + /ws, so serving it from this same origin needs NO web change. A MISSING dist is
  // tolerated: log once + skip static; the API/WS daemon still boots (dev before a web build, or an
  // API-only deployment). Resolver (LOOM_WEB_DIST override → bundled → monorepo) lives in paths.ts.
  const webDist = resolveWebDistDir();
  if (fs.existsSync(path.join(webDist, "index.html"))) {
    // `dotfiles: "ignore"` (card 4cbbc343): the shell is public to the trusted-proxy class, so a dotfile in the web dist must never be
    // servable (it 404s into the SPA fallback instead).
    // Realpath dotfile guard (gateway/static-dotfile-guard.ts): `dotfiles:"ignore"` is lexical only, so an 8.3 short name or an
    // in-dist link could still reach a dotfile. Refuse exactly like a lexical dotfile (callNotFound -> the SPA fallback below).
    // Registered BEFORE the static plugin so its wildcard route inherits the hook.
    // NOTE: any future `reply.sendFile` caller that serves from webDist MUST route through `decideStaticDotfile` first.
    const webDistReal = tryRealDistRoot(webDist); // null (unresolvable) => every static request is refused, the daemon still boots
    app.addHook("preHandler", async (req, reply) => {
      if ((req.method !== "GET" && req.method !== "HEAD") || req.routeOptions.url !== "/*") return;
      const splat = String((req.params as { "*"?: string })["*"] ?? "");
      const d = await decideStaticDotfile(webDistReal, webDist, splat);
      if (d.refuse) return reply.callNotFound();
    });
    await app.register(fastifyStatic, { root: webDist, index: ["index.html"], dotfiles: "ignore" });
    // SPA fallback: an unmatched GET that is NOT a reserved daemon path serves index.html, so the client
    // router owns deep links (e.g. /board). @fastify/static's wildcard serves any real asset first and
    // only routes a genuine miss here. The reserved-path guard is what keeps this from swallowing the
    // /api JSON 404s or the /ws upgrade — those fall through to the normal JSON 404 below.
    app.setNotFoundHandler(async (req, reply) => {
      const pathname = req.url.split("?")[0] ?? req.url;
      // The shell itself must not be a link to a dotfile / out-of-root target either (the same realpath guard).
      if (req.method === "GET" && !isReservedDaemonPath(pathname) && !(await decideStaticDotfile(webDistReal, webDist, "index.html")).refuse) return reply.sendFile("index.html");
      return reply.code(404).send({ error: "not found" });
    });
    // eslint-disable-next-line no-console
    console.log(`[gateway] serving web viewport from ${webDist} (single-process mode)`);
  } else {
    // eslint-disable-next-line no-console
    console.log(`[gateway] no built web viewport at ${webDist} — serving API/WS only (run a web build, or set LOOM_WEB_DIST, to enable single-process mode)`);
  }

  // BOOT-BOUND git-write timeouts: resolve the daemon-global `platform.timeouts` ONCE at boot (this
  // fn runs once, from index.ts) and thread gitLocalMs/gitPushMs into every GitWriter the human REST
  // git routes construct. A PATCH to these takes effect on the next daemon restart (the lead verifies
  // this post-merge). GitWriter floors each to ≥1s, so a misconfig can't make every git write fail-fast.
  const gitWriteTimeouts = (() => {
    const t = resolveConfig(undefined, deps.db.getPlatformConfig()).platform.timeouts;
    return { gitLocalMs: t.gitLocalMs, gitPushMs: t.gitPushMs };
  })();

  // @decision cd0c7fee — consume each watched tool's attribution AT MOST ONCE per (session, tool) per
  // request; a 2nd `consumeToolAttribution` call reads "unknown" and silently fails open, not loud.
  const computeAttributions = (sid: string, server: string, body: unknown): Map<string, ToolAttributionResult> => {
    const map = new Map<string, ToolAttributionResult>();
    const calls = extractWatchedToolCalls(body, WATCHED_TOOL_NAMES);
    for (const tool of calls) {
      if (map.has(tool)) continue; // one consume() per (session, tool) per request — see doc above.
      const result = deps.pty.consumeToolAttribution?.(sid, `mcp__${server}__${tool}`);
      if (!result) continue;
      // A bare name repeated in ONE body (JSON-RPC batch) shares this single map slot, but the one consume above
      // can only vouch for one invocation. Still consume once (never worse than zero): with exactly ONE pending
      // entry that drains it so a later request can't inherit it; with >=2 pending the tracker returns ambiguous
      // and drains nothing (entries age out via the TTL, a later call in that window under-attributes — safe).
      // Then store "ambiguous" so no call in the body is over-attributed.
      const repeated = calls.filter((t) => t === tool).length;
      map.set(tool, repeated > 1 ? { state: "ambiguous", candidateCount: Math.max(result.candidateCount ?? 0, repeated) } : result);
    }
    return map;
  };

  // Card 2d8d2e42: threaded to every `logInboundMcpRequest` call below (all 8 routers), reusing the SAME
  // argsHash that call already computes for the `[mcp]` log line — see repeated-call-tracker.ts's own doc
  // for why the scope is generalized past gate_status rather than allowlisted to specific routers/tools.
  // Optional-chained for the SAME reason as `consumeToolAttribution?.` just above: a minimal test stub for
  // `deps.pty` without this method stays a harmless no-op rather than a 500.
  const recordRepeatedCall = (sid: string, tool: string, argsHash: string): void => {
    deps.pty.recordToolCallArgsHash?.(sid, tool, argsHash);
  };

  // Card d1521fca: threaded to every `logInboundMcpRequest` call below (all 8 routers), same shared-
  // chokepoint reasoning as `recordRepeatedCall` above — feeds the per-session, per-router MCP-silence
  // cadence baseline the idle-watcher's MCP-silence watchdog reads (orchestration/idle-watcher.ts).
  // Optional-chained for the SAME reason as `recordToolCallArgsHash?.` above: a minimal test stub for
  // `deps.pty` without this method stays a harmless no-op.
  const recordMcpSeen = (sid: string, router: string): void => {
    deps.pty.recordMcpRouterSeen?.(sid, router);
  };

  // --- Project-scoped task MCP (session id in the path; project resolved server-side) ---
  app.all("/mcp/:sessionId", async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    const attributions = computeAttributions(sessionId, LOOM_TASKS_SERVER_ID, req.body);
    logInboundMcpRequest("task", sessionId, req.body, (sid, tool) => attributions.get(tool), recordRepeatedCall, recordMcpSeen); // card 98c4a651: identity-only inbound MCP census; cd0c7fee: + sub-agent-call correlation; 2d8d2e42: + repeated-call detection; d1521fca: + per-router cadence
    reply.hijack(); // hand raw req/res to the MCP transport; pass the Fastify-parsed body
    await deps.mcp.handle(req.raw, reply.raw, sessionId, req.body, attributions);
  });

  // --- Manager-scoped orchestration MCP (role-gated; manager derived server-side) ---
  app.all("/mcp-orch/:sessionId", async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    // Card df5e37e7: record BEFORE dispatching, so even a request whose handling later throws still
    // counts as "the client's MCP connection reached us" — the resume-continuation-nudge race guard
    // (sessions/service.ts resumeFleetOnBoot/recoverCrashOrphanedWorkers) only needs to know contact was
    // made, not that this particular call succeeded.
    // card 05e7f246: once per pty; a manager's first contact is when a pending boot-time mainline alert is delivered.
    // Card 80c113f7: deferred until THIS request's response is done (close, or a 2s backstop for a long-lived
    // GET stream that never ends) — it is sync DB work + a durable enqueue the handshake never needs, so it must not
    // sit in front of the answer the engine's connect timeout is waiting on.
    if (deps.pty.markMcpSeen(sessionId) === true) {
      let ran = false;
      const run = (): void => { if (ran) return; ran = true; setImmediate(() => deps.sessions.onOrchestrationMcpFirstSeen?.(sessionId)); };
      reply.raw.once("close", run); // Node always emits close after finish, so close alone covers a completed response
      setTimeout(run, 2_000).unref();
    }
    const attributions = computeAttributions(sessionId, LOOM_ORCHESTRATION_SERVER_ID, req.body);
    logInboundMcpRequest("orchestration", sessionId, req.body, (sid, tool) => attributions.get(tool), recordRepeatedCall, recordMcpSeen); // card 98c4a651; cd0c7fee; 2d8d2e42; d1521fca
    reply.hijack();
    await deps.orchMcp.handle(req.raw, reply.raw, sessionId, req.body, attributions);
  });

  // --- Platform-lead MCP (role-gated to 'platform'; project/agent creation — Pillar C) ---
  app.all("/mcp-platform/:sessionId", async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    logInboundMcpRequest("platform", sessionId, req.body, undefined, recordRepeatedCall, recordMcpSeen); // card 98c4a651; 2d8d2e42; d1521fca
    reply.hijack();
    await deps.platformMcp.handle(req.raw, reply.raw, sessionId, req.body);
  });

  // --- Platform-auditor MCP (role-gated to 'auditor'; READ-AND-FILE-ONLY transcript review — P5).
  // A distinct route + router so an auditor session NEVER reaches the Lead's elevated /mcp-platform
  // (its resolveRole gates role==="platform") — the load-bearing P5 prompt-injection containment. ---
  app.all("/mcp-audit/:sessionId", async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    logInboundMcpRequest("audit", sessionId, req.body, undefined, recordRepeatedCall, recordMcpSeen); // card 98c4a651; 2d8d2e42; d1521fca
    reply.hijack();
    await deps.auditMcp.handle(req.raw, reply.raw, sessionId, req.body);
  });

  // --- Workspace-auditor MCP (role-gated to 'workspace-auditor'; the END-USER Auditor's READ-AND-
  // SUGGEST-ONLY surface — End-User Platform tier B3). A distinct route + router so a workspace-auditor
  // session reaches ONLY its 4 curated tools: it 404s on /mcp-platform, /mcp-orch, /mcp-audit and
  // /mcp-setup (their resolveRole gate other roles), and NO agent/MCP path can mint a workspace-auditor
  // session (caller-set only), so a non-workspace-auditor session can never reach here. ---
  app.all("/mcp-user-audit/:sessionId", async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    logInboundMcpRequest("user-audit", sessionId, req.body, undefined, recordRepeatedCall, recordMcpSeen); // card 98c4a651; 2d8d2e42; d1521fca
    reply.hijack();
    await deps.userAuditMcp.handle(req.raw, reply.raw, sessionId, req.body);
  });

  // --- Setup-Assistant MCP (role-gated to 'setup'; the ungated, user-facing onboarding assistant's
  // CURATED fail-closed surface — E1-3). A distinct route + router so a 'setup' session reaches ONLY its
  // curated tools: it 404s on /mcp-platform, /mcp-orch, /mcp-audit (their resolveRole gate other roles),
  // and no agent/MCP path can mint a 'setup' session, so a non-setup session can never reach here. ---
  app.all("/mcp-setup/:sessionId", async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    logInboundMcpRequest("setup", sessionId, req.body, undefined, recordRepeatedCall, recordMcpSeen); // card 98c4a651; 2d8d2e42; d1521fca
    reply.hijack();
    await deps.setupMcp.handle(req.raw, reply.raw, sessionId, req.body);
  });

  // --- Agent-Run MCP (role-gated to 'run'; the ephemeral run's ONLY tool is submit_result — R2). A
  // distinct route + router so a `run` session reaches NOTHING but its restricted surface (it 404s on
  // every other /mcp* route, and buildMcpServers mounts only loom-run for it — not even loom-tasks). ---
  app.all("/mcp-run/:sessionId", async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    logInboundMcpRequest("run", sessionId, req.body, undefined, recordRepeatedCall, recordMcpSeen); // card 98c4a651; 2d8d2e42; d1521fca
    reply.hijack();
    await deps.runMcp.handle(req.raw, reply.raw, sessionId, req.body);
  });

  // --- Read-only Thunderbird mail MCP (`loom-mail`). Gated server-side on the session's pinned mail
  // allowlist (a session without one 404s); authenticated by the same /mcp* onRequest hook as every route
  // above. The inbound log line carries tool name + arg shape only — never mail content. ---
  app.all("/mcp-mail/:sessionId", async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    logInboundMcpRequest("mail", sessionId, req.body, undefined, recordRepeatedCall, recordMcpSeen);
    reply.hijack();
    await deps.mailMcp.handle(req.raw, reply.raw, sessionId, req.body);
  });

  // --- Human-only Thunderbird folder picker (card dd0f334b): the detected profile's accounts + folder paths, for
  // the Profiles UI's mail-access picker. Loopback REST under the same /api onRequest auth as every human route;
  // NOT an MCP tool and not reachable from an agent session. Names only — never a path, message or credential. ---
  app.get("/api/mail/thunderbird", async () => deps.mailService.describeProfile());
  // Card 20eee6b2: the owner-visible audit of agent mail sends and drafts (time, session, recipients, subject,
  // outcome — never a body). Human-only loopback REST under the same /api auth as every human route; NOT on any
  // MCP router (test/hosts-trust-boundary.mjs-style sweeps and test/mail-send-surface.mjs pin that).
  app.get("/api/mail/send-events", async (req) => {
    const q = (req.query ?? {}) as { limit?: string; connectionId?: string };
    const limit = q.limit !== undefined ? Number(q.limit) : undefined;
    return { events: deps.db.listMailSendEvents({ limit: Number.isFinite(limit) ? limit : undefined, connectionId: typeof q.connectionId === "string" && q.connectionId ? q.connectionId : undefined }) };
  });

  // --- Orchestration safety rails (§17a): pause/kill switch + status. These gate worker_spawn
  // (server-side, in spawnWorker); kill also hard-stops in-flight workers. scope = "global"
  // (default) or a manager session id. ---
  // A mistyped id must not look like a real pause. A lookup that fails lets the pause through.
  const namesNoSession = (scope: string): boolean => {
    try {
      if (deps.control.standingPauses(scope).some((p) => p.scope !== "global")) return false;
      return !deps.db.getSession(scope);
    } catch { return false; }
  };
  app.post("/api/orchestration/pause", async (req, reply) => {
    // It is a brake: an omitted or null scope means everything, decided before any lookup.
    const scope = (req.body as { scope?: string | null } | null)?.scope ?? "global";
    if (scope !== "global" && namesNoSession(scope)) {
      return reply.code(404).send({ error: `no session ${scope}: nothing was paused` });
    }
    const warnings = deps.control.pause(scope) ?? [];
    return { ok: true, pausedScopes: deps.control.pausedScopes(), ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}) };
  });
  app.post("/api/orchestration/resume", async (req) => {
    const { scope } = (req.body as { scope?: string }) ?? {};
    const warnings = deps.control.resume(scope ?? "global") ?? [];
    return { ok: true, pausedScopes: deps.control.pausedScopes(), ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}) };
  });
  app.post("/api/orchestration/kill", async () => {
    const incomplete: string[] = [];
    const report: { listUnread?: boolean } = {};
    const stopped = await deps.sessions.killAllWorkers(incomplete, report);
    // incomplete: a step that could not be done; listUnread: the session list itself could not be read
    return incomplete.length > 0 ? { stopped, incomplete, ...report } : { stopped };
  });
  app.get("/api/orchestration/status", async () => ({
    ...pauseStatus(),
    // Workers a pause holds down, so they are findable even when their manager could not be resumed.
    heldWorkers: deps.db.listPauseHeldWorkers?.().map((w) => w.id) ?? [],
  }));
  // --- Daemon version (Releases v1, Part 3) — the user-facing `loom` package version, read at RUNTIME
  // from the umbrella package.json (loomVersion() walks up to the `name:"loom"` package.json; NO hardcoded
  // second copy that can drift). READ-ONLY on this existing REST surface — no trust-boundary change; the
  // web footer fetches it. ⚠️ Part 2 must keep a `name:"loom"` package.json on the daemon's walk-up path
  // (or set LOOM_VERSION) so this still resolves from the PACKAGED form, not just the monorepo. ---
  app.get("/api/version", async () => ({ version: loomVersion() }));
  // --- Card f26339d7: the EXTERNALLY-readable twin of the agent-facing MCP tool `served_status` — a
  // plain, unprivileged, loopback GET (no Authorization header needed; see the loopback-secret hook above,
  // which explicitly does NOT gate GET on /api/*). This is the property a signal readable only from inside
  // an agent session can't give you: checking what this daemon is ACTUALLY running from OUTSIDE it, which
  // is exactly the position you're in when the daemon itself is what's under suspicion. Shares ONE
  // composition (`buildServedStatus`) with the MCP tool so the two surfaces can never drift apart — see
  // that function's own doc. ---
  app.get("/api/deploy-status", async () => buildServedStatusAsync(deps.db));
  // --- Card e98bf784: the CHEAP single-field read the open-tab "a new build is being served" check runs
  // on ws-reconnect and on window focus. It exists precisely BECAUSE /api/deploy-status above is not
  // suitable for that: `buildServedStatus` does git calls and disk reads per request and
  // documents itself as never polled on an interval. Shares `currentWebBundle()` with it so the two can
  // never disagree about the same build. Tier-1: it discloses no more than GET /api/version (also
  // Tier-1) already does — a build fingerprint; on the trusted-proxy class it is also already in the
  // public index.html, though NOT on the direct-remote listener, where `/*` is Tier 0. ---
  app.get("/api/web-bundle", async (): Promise<{ webBundle: string | null }> => ({ webBundle: currentWebBundle() }));
  // --- Update availability (Epic 2c-2, UI half) — READ-ONLY: the daemon's last npm-registry check on the
  // persisted release channel. The web reads this and shows an unobtrusive "Update available" banner ONLY
  // when `updateAvailable` (which requires `packaged:true` — a from-source daemon always reports
  // packaged:false, so the banner never shows on dev). No trust-boundary change; the actual update is the
  // separate loopback POST /internal/update below. A missing accessor (partial-stub test) → a safe default. ---
  app.get("/api/update-status", async (): Promise<UpdateStatus> =>
    deps.updateStatus
      ? deps.updateStatus()
      : { packaged: false, channel: "stable", installed: loomVersion(), latest: null, updateAvailable: false, checkedAt: null },
  );
  // --- God-eye read of the user's REAL Claude plan-usage (5h / 7d rate-limit windows). Served from a
  // single daemon-side cached poller (NOT fetched per-request; NOT an MCP tool; NOT a write surface).
  // Always 200: `available:false`+reason when the token is missing/expired or the upstream call failed. ---
  //
  // `usageHoldArmed` (card 3221d0d9) rides the same response: whether the GLOBAL awareness latch is armed
  // (the same predicate worker_spawn refuses on, same live `recencyWindowMs`), so the web can show the
  // Clear usage hold button when only the latch is held. A boolean only — never a timestamp or a path.
  app.get("/api/usage/limits", async () => {
    const recencyWindowMs = resolveConfig(undefined, deps.db.getPlatformConfig()).platform.rateLimit.recencyWindowMs;
    return { ...deps.usageStatus.getStatus(), usageHoldArmed: isUsageHoldArmed(new Date(), recencyWindowMs) };
  });
  // Manual GLOBAL hold clear (HUMAN/REST only — trust boundary like the git/vault writers; NEVER an
  // MCP tool). Drops the global usage-awareness latch (~/.loom/tmp/claude-usage.json) so new
  // worker_spawn is unblocked. ADDITIVE: detection re-arms the latch on the next real cap.
  //
  // CASCADE + AUTO-NUDGE (owner requirement): clearing the global hold ALSO clears every session still
  // parked with a rate-limit OR durably bailed (card dfef375f round 3 item 1: `db.listRateLimited()` now
  // matches `rate_limited_until IS NOT NULL OR rate_limit_bailed_at IS NOT NULL` — a bail nulls
  // rate_limited_until, so without the bailed half a bailed LIVE session would be silently skipped here)
  // AND resumes the LIVE ones — per-session this is exactly the proven /api/sessions/:id/rate-limit/clear
  // path (setRateLimitedUntil(null) + clearRateLimitDeadline + setRateLimitBailedAt(null) +
  // resumeAfterRateLimit). So the user never has to retry each parked/bailed session by hand. The CLEAR
  // applies to every parked-or-bailed row (live or stale); the RESUME is scoped to LIVE (an exited session
  // can't resume — resumeAfterRateLimit also no-ops on a dead pty as a backstop). The global latch is
  // dropped ONCE up front (not per session). Returns how many live sessions were resumed.
  app.post("/api/usage/clear-hold", async (_req, reply) => {
    // card 33d5aef1: was there actually a latch/park to clear? — a no-op clear-hold (nothing armed, no
    // rows parked) must not fabricate an episode-end event (DoD item 5's positive control, applied here too).
    const hadLatch = readClaudeUsageState().lastRateLimitAt != null;
    clearClaudeRateLimit();
    let resumed = 0;
    const rows = deps.db.listRateLimited();
    // @decision 2cf9323b — per-row containment: each row's lift runs in a finally, and a throw on one row is counted, never aborts the rest.
    let failed = 0;
    for (const s of rows) {
      try {
        // `nulled` gates the lift: a throw on the FIRST write leaves the park (and so the watcher's route to the
        // hold) intact, so lifting then would be the resume-before-null ordering the decision record forbids.
        let nulled = false;
        let lifted = false;
        let fault: { err: unknown } | undefined;
        try {
          deps.db.setRateLimitedUntil(s.id, null, null);
          nulled = true;
          deps.db.clearRateLimitDeadline(s.id);
          deps.db.clearRateLimitLoopBreakerState(s.id); // card dfef375f item 3 — a cleared episode must not carry a stale re-cap count forward
          deps.db.setRateLimitBailedAt(s.id, null); // card dfef375f round 3 item 1 — a human clear also lifts the durable bailed marker
        } catch (err) {
          fault = { err };
        } finally {
          lifted = nulled && s.processState === "live" && deps.pty.resumeAfterRateLimit(s.id);
        }
        if (!nulled) throw fault!.err;
        if (lifted) {
          resumed++;
          try {
            // Card dfef375f round 2 item 2: stamp the ACTUAL resume instant (AFTER the loop-breaker clear
            // above, so a re-cap on the fresh episode this clear starts is measured against THIS resume).
            deps.db.recordRateLimitResume(s.id, new Date().toISOString());
          } finally {
            // card 902d089f: a resumed MANAGER may have a cap-queue entry that maybeDrainCapQueue requeued
            // on the very UsageLimitError this clear resolves — drain it now instead of waiting for an
            // unrelated worker to exit. Fire-and-forget + idempotent, like every other drain call site.
            if (s.role === "manager") void deps.sessions.maybeDrainCapQueue(s.id);
          }
        } else if (nulled && s.role === "manager" && deps.pty.isAlive?.(s.id) === true) {
          // A live manager whose Live was not held (nothing lifted, so no resume is recorded) still drains its cap-queue.
          void deps.sessions.maybeDrainCapQueue(s.id);
        }
        // card 33d5aef1: per-session episode-end twin, same kind RateLimitWatcher.succeed() uses — this
        // cascade collapses resume+recovery into one manual action rather than the watcher's phased
        // resume→succeed. NON-FATAL: a logging fault must never change this route's response.
        try {
          deps.db.appendEvent({
            id: randomUUID(), ts: new Date().toISOString(), managerSessionId: s.id,
            kind: "rate_limit_recovered", detail: { actor: "manual_global_clear" },
          });
        } catch { /* best-effort audit trail — never break the clear itself */ }
        if (fault) throw fault.err; // post-lift bookkeeping done; now count the row as failed
      } catch (err) {
        // Bounded + redaction-safe: session id and the error CLASS only, never the message text.
        failed++;
        const cls = (err instanceof Error ? err.name : typeof err).replace(/[^\w$.-]/g, "").slice(0, 64) || "unknown";
        // eslint-disable-next-line no-console
        console.log(`[usage-clear-hold] ${s.id} row-error class=${cls}`);
      }
    }
    // card 33d5aef1: session-less (a GLOBAL action, not scoped to one session) — this is the durable
    // answer to "was the hold cleared by the watcher or manually," including the dangerous case where
    // credentials were still stale. NON-FATAL, same rationale as the per-session emit above. Gates on
    // `hadLatch` ALONE (mgr #82 review) — NOT `rows.length > 0` — so this event means the SAME thing on
    // both clear routes: "the latch was armed and is now cleared," never "some session was also parked."
    // Parked-but-no-latch rows are already fully covered by the per-session rate_limit_recovered emits
    // in the loop above; conflating the two here would fabricate a latch clear that never happened.
    if (hadLatch) {
      try {
        deps.db.appendEvent({
          id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "",
          kind: "usage_latch_cleared", detail: { actor: "manual_clear_hold" },
        });
      } catch { /* best-effort audit trail — never break the clear itself */ }
    }
    // The global latch WAS dropped (above) and the other rows resumed, so the error body says that, never `cleared:false`.
    if (failed > 0) return reply.code(500).send({ error: `usage latch cleared; resuming failed for ${failed} of ${rows.length} session(s)`, latchCleared: true, resumed, failed });
    return { cleared: true, resumed };
  });
  // --- HISTORICAL token/cost usage over a timespan, optionally project-scoped. Read-only aggregation of
  // the `runs` table (Loom's only persisted time-series usage data — interactive sessions keep no history):
  // grand totals + per-project + per-agent breakdowns. Loopback, human-only, NOT an agent MCP tool — same
  // posture as /api/usage/limits above. `since` is a required ISO-8601 cutoff, CLAMPED to a sane window: a
  // missing/unparseable/future value defaults to the trailing 30 days, and a cutoff older than 1 year is
  // floored at 1 year ago (an unbounded scan is never what the caller wants). `projectId` is optional;
  // omitted or "all" → every project. The applied (clamped) since + filter are echoed back. ---
  app.get("/api/usage/history", async (req): Promise<UsageHistory> => {
    const { since, projectId } = req.query as { since?: string; projectId?: string };
    const nowMs = Date.now();
    const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
    const DEFAULT_MS = 30 * 24 * 60 * 60 * 1000;
    const parsed = since ? Date.parse(since) : NaN;
    // Clamp to (now - 1yr, now]: unparseable/future ⇒ default 30d back; older than 1yr ⇒ floor at 1yr.
    const sinceMs = Number.isFinite(parsed) && parsed <= nowMs
      ? Math.max(parsed, nowMs - YEAR_MS)
      : nowMs - DEFAULT_MS;
    const sinceIso = new Date(sinceMs).toISOString();
    const filter = projectId && projectId !== "all" ? projectId : null;
    const agg = deps.db.aggregateRunUsage({ sinceIso, projectId: filter });
    return { since: sinceIso, projectId: filter, ...agg };
  });
  // --- INTERACTIVE-session usage telemetry over a timespan (epic c9924bcd): grand totals + per-project +
  // per-agent + per-session + per-DAY breakdowns, aggregated read-only from the daemon-sampled
  // `session_usage_samples` table — the OWNER'S OWN interactive usage over time (DISTINCT from
  // /api/usage/history above, which is Agent-Runs-backed). Loopback, human-only, NOT an agent MCP tool —
  // same posture as /api/usage/history. The `since` clamp is IDENTICAL: a missing/unparseable/future value
  // defaults to the trailing 30 days, and a cutoff older than 1 year is floored at 1 year ago (never an
  // unbounded scan). `projectId` is optional; omitted or "all" → every project. The applied (clamped)
  // since + filter are echoed back. Every breakdown row (incl. `totals` itself) also carries a
  // `cacheHitRatio` — a prompt-cache hit-ratio tripwire (card 0dd60be4): a warm, byte-stable session
  // startup prefix keeps cache_read dominant (ratio near 1); a broken prefix collapses it toward 0. The
  // new `bySession` breakdown is the granularity that ratio is actually meaningful at (one session = one
  // fixed prefix — byProject/byAgent blend many prefixes together). `taskBreakdown=true` (card 58d5a36f)
  // ALSO requests `byTask`/`orchestrationOverhead`/`unattributed` — honored ONLY when scoped to one REAL,
  // EXISTING project (the per-task breakdown is a per-project concept; a cross-project "all" request, a
  // MISSING projectId, or a projectId that does not resolve to a real project all ignore the flag and
  // omit all three fields, same as leaving it off — never an empty-but-present breakdown for a bad id). ---
  app.get("/api/usage/sessions/history", async (req): Promise<SessionUsageHistory> => {
    const { since, projectId, taskBreakdown } = req.query as { since?: string; projectId?: string; taskBreakdown?: string };
    const nowMs = Date.now();
    const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
    const DEFAULT_MS = 30 * 24 * 60 * 60 * 1000;
    const parsed = since ? Date.parse(since) : NaN;
    // Clamp to (now - 1yr, now]: unparseable/future ⇒ default 30d back; older than 1yr ⇒ floor at 1yr.
    const sinceMs = Number.isFinite(parsed) && parsed <= nowMs
      ? Math.max(parsed, nowMs - YEAR_MS)
      : nowMs - DEFAULT_MS;
    const sinceIso = new Date(sinceMs).toISOString();
    const filter = projectId && projectId !== "all" ? projectId : null;
    const wantsTaskBreakdown = taskBreakdown === "true" && filter != null && deps.db.getProject(filter) != null;
    const agg = deps.db.aggregateSessionUsage({ sinceIso, projectId: filter, taskBreakdown: wantsTaskBreakdown });
    return { since: sinceIso, projectId: filter, ...agg };
  });
  // --- Markitdown (shared Python venv) provisioning status + retry. HUMAN/REST-ONLY (loopback) — NOT an MCP
  // tool: provisioning launches a host process (venv-create + pip), the same host-launch trust posture as the
  // git/vault/gateCommand writers, so the agent surface never exposes it. GET is read-only (the classified
  // state/reason/errorTail the UI shows so the user can SEE why documentConversion isn't ready, replacing the
  // buried console.warn); POST re-kicks provisioning OFF the event loop — now that the kick is retryable (not a
  // permanent one-shot) this actually retries after a prior failure without a daemon restart. Both return the
  // current status. (`python.interpreterPath` itself is set via the existing human project-config REST — the
  // agent validator rejects it; no new write surface is needed here.)
  app.get("/api/python/provisioning", async () => getMarkitdownProvisionStatus());
  app.post("/api/python/provisioning/retry", async () => {
    prewarmMarkitdown(resolvePrewarmInterpreterPath(deps.db.listAllProjects()));
    return getMarkitdownProvisionStatus();
  });

  // --- github-mcp-server (Loom-managed downloaded Go binary) provisioning status + retry. HUMAN/REST-ONLY
  // (loopback), NOT an MCP tool — same trust posture as the markitdown pair above (provisioning downloads +
  // executes a host binary). GET is read-only (idle when the row/status doesn't exist yet — e.g. before the
  // first spawn that granted the "github" capability ever cold-resolved it); POST re-kicks resolution OFF
  // the event loop by re-running resolveCapabilityServer against the live row (a pure delegation — the kick
  // itself is retryable, deduped only while genuinely in-flight, per resolveGithubBinary in registry.ts).
  app.get("/api/github-mcp/provisioning", async () => getCapabilityProvisionStatus("github") ?? { state: "idle" });
  app.post("/api/github-mcp/provisioning/retry", async () => {
    const row = deps.db.getCapabilityDefBySlug("github");
    if (row) resolveCapabilityServer(row, {});
    return getCapabilityProvisionStatus("github") ?? { state: "idle" };
  });

  // --- GENERIC per-slug capability provisioning status + retry (card e7d6e43b). HUMAN/REST-ONLY
  // (loopback), NOT an MCP tool — same trust posture as the two kind-specific pairs above. Works for any
  // kind (not just npm-pinned); POST resets a terminal-failed status first so a retry always re-kicks,
  // never silently suppressed by npm-pinned's own backoff — see
  // docs/decisions/e7d6e43b-npm-pinned-shell-true-and-pin-scope.md. The two kind-specific pairs above are
  // left untouched (a separate, deferred generalization).
  app.get("/api/capabilities/:slug/provisioning", async (req) => {
    const { slug } = req.params as { slug: string };
    return getCapabilityProvisionStatus(slug) ?? { state: "idle" };
  });
  app.post("/api/capabilities/:slug/provisioning/retry", async (req) => {
    const { slug } = req.params as { slug: string };
    const row = deps.db.getCapabilityDefBySlug(slug);
    if (row) {
      resetCapabilityProvisionStatus(slug);
      resolveCapabilityServer(row, {});
    }
    return getCapabilityProvisionStatus(slug) ?? { state: "idle" };
  });

  // --- Retained-worktree backlog (card 31df7e2f). HUMAN/REST-ONLY (loopback), NOT an MCP tool — same
  // trust posture as the two provisioning pairs above (a human-only loopback read of daemon-internal
  // state, mirroring GET /api/python/provisioning). Worktree paths and branch names are project-scoped
  // data, but a human-only loopback read needs no `callerProjectId` filtering the way an agent-facing
  // tool would (see sessions/service.ts's `gateQueueForManager` for that pattern) — this route is never
  // exposed as an MCP tool and reads across all projects, same as the boot-log line it replaces. GC
  // policy is untouched: this only LABELS what reconcileOrchestrationOnBoot's Pass B already decided to
  // keep; it never reclaims or deletes anything.
  // `?projectId=` is an OPTIONAL narrowing filter for a caller that already knows which project it wants
  // (each entry now carries its own `projectId`/`projectName` — card fixing 90fffe03's first production
  // read, where a consumer had to string-match paths to tell projects apart). Omitted ⇒ the full
  // daemon-wide view, unchanged — this is a convenience filter, never access control, and never the default.
  app.get("/api/worktrees/retained", async (req) => {
    const { projectId } = req.query as { projectId?: string };
    return filterRetainedWorktreesByProject(await deps.sessions.getRetainedWorktrees(), projectId);
  });

  // --- node_modules reclaim (card 1008e305, clause A of the owner's ruling on request 6d60a0d8 — sibling
  // of the retained-worktree backlog above). HUMAN/REST-ONLY (loopback), NOT an MCP tool — same trust
  // posture as the vault/git writers and every other destructive-action surface (CLAUDE.md's "Vault + git
  // writes" section): no destructive step here runs unattended without a human explicitly invoking it.
  // Scope is a HARD FENCE — `node_modules` directories only, never the worktree itself, its git state, or
  // any other content.
  // GET lists current candidates (every session that ever held the worktree has resumability:"dead" — see
  // SessionService.listNodeModulesReclaimCandidates's own doc for why that's narrower than "not literally
  // live" — still carries node_modules, idle >= minAgeHours) — read-only, reclaims nothing, safe to poll.
  app.get("/api/worktrees/node-modules-reclaimable", async (req) => {
    const { minAgeHours } = req.query as { minAgeHours?: string };
    const parsed = minAgeHours !== undefined ? Number(minAgeHours) : undefined;
    return deps.sessions.listNodeModulesReclaimCandidates(parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined);
  });
  // POST actually reclaims. `worktreePaths` (optional) narrows to an explicit set (e.g. hand-picked from
  // the GET listing above) — matched by `worktreeIdentityKey` (card 40b63f1c) against the freshly
  // recomputed candidate set's own `worktreePath`, never raw string equality: the GET's representative
  // row for a shared identity can change (lastActivity shifts) before the POST runs, so a caller's
  // verbatim-copied path can legitimately differ in spelling from the fresh recompute's own and still
  // match. Omitted reclaims every currently-eligible candidate at `minAgeHours`. Eligibility is RE-DERIVED
  // fresh at call time regardless of what was requested — see SessionService.reclaimNodeModules's own doc
  // for why a caller-supplied list is never trusted blind.
  app.post("/api/worktrees/reclaim-node-modules", async (req) => {
    const body = (req.body ?? {}) as { minAgeHours?: number; worktreePaths?: string[] };
    return deps.sessions.reclaimNodeModules(body);
  });

  // --- Renamed-aside stale worktree leftover reclaim (card ad34efb5). HUMAN/REST-ONLY (loopback), NOT an
  // MCP tool — same trust posture as the node_modules-reclaim pair above and the vault/git writers
  // (CLAUDE.md's "Vault + git writes" section): these dirs carry no live git-worktree admin registration at
  // all (see reclaimStaleAsideWorktreeDir's own doc), so an unattended delete here is strictly MORE
  // destructive than a vault write, never less. GET lists every current candidate WITH measured byte totals
  // (unlike served_status's count-only field — see listStaleAsideWorktrees's own doc for why) — read-only,
  // safe to poll. POST reclaims exactly ONE, by `path` — deliberately singular (not the node_modules pair's
  // optional batch array): the card explicitly defers any bulk/time-based reaper to a later card, after this
  // human route proves out. Eligibility is RE-DERIVED fresh at call time (SessionService.
  // reclaimStaleWorktreeLeftover's own doc) — never trusts a path merely because an earlier GET listed it.
  app.get("/api/worktrees/stale-leftovers", async () => deps.sessions.listStaleWorktreeLeftovers());
  app.post("/api/worktrees/reclaim-stale-leftover", async (req, reply) => {
    const body = (req.body ?? {}) as { path?: string };
    if (!body.path) return reply.code(400).send({ error: "path is required" });
    return deps.sessions.reclaimStaleWorktreeLeftover(body.path);
  });

  // A manager's orchestration_events timeline (chronological). READ-ONLY — emits no event.
  // `kinds` (card 43084723): an ALTERNATIVE, cross-session filter — comma-separated event kinds, matched
  // across every session's events in ONE query, instead of one manager's own timeline. Mutually exclusive
  // with `managerId`'s behaviour (existing managerId-only callers are byte-identical; `kinds` wins if both
  // are somehow present, since there's no sane way to intersect them and no caller sends both).
  // @decision 43084723 — kinds is validated against the real enum before touching the DB (never
  // interpolated unchecked — this is a human-loopback route, but still outside-the-process input), and
  // `listRecentEventsByKinds`'s own LIMIT is the cross-session read's bound — see that method's doc.
  app.get("/api/orchestration/events", async (req, reply) => {
    const { managerId, kinds } = req.query as { managerId?: string; kinds?: string };
    if (kinds) {
      const requested = kinds.split(",").map((k) => k.trim()).filter(Boolean);
      const validKinds = new Set<string>(ALL_ORCHESTRATION_EVENT_KINDS);
      if (requested.some((k) => !validKinds.has(k))) {
        return reply.code(400).send({ error: "unknown event kind in 'kinds'" });
      }
      return requested.length ? deps.db.listRecentEventsByKinds(requested as OrchestrationEventKind[]) : [];
    }
    return managerId ? deps.db.listEvents(managerId) : [];
  });

  // --- GATES page (card a1c86452): a god-eye view of Loom's daemon-executed gates (merge, worker
  // run_gate, deploy) across all projects, all admitted through ONE daemon-global GateSemaphore. Two
  // READ-ONLY, HUMAN-only loopback readers (same trust posture as /api/orchestration/events above — NEVER
  // an agent MCP tool). ACTIVE = the live semaphore registry snapshot; HISTORY = the settled gate-run
  // events, paginated. ---
  app.get("/api/gates/active", async () => deps.sessions.snapshotGates());
  // --- MERGE-GATE INTERVAL (card 6f13746c): the per-project "ungated landings since the last passing gate" state the
  // Overview strip + Settings read. HUMAN-only loopback REST, same posture as the other config writers — NEVER an agent
  // MCP tool (agents get a read-only summary on `my_context` / the `worker_merge` review). Cadence + interval are set
  // through the existing `PATCH /api/projects/:id/config` (`orchestration.mergeGate` / `.mergeGateInterval`). There is
  // no project-scoped ws event channel to push on, so the UI polls this GET.
  // State is keyed (project, repo): `?repoKey=` selects the repo (default "primary"); an unknown repoKey is a 404.
  app.get("/api/projects/:id/merge-gate/status", async (req, reply) => {
    const repoKey = (req.query as { repoKey?: string }).repoKey || "primary";
    const status = deps.sessions.mergeGateStatus((req.params as { id: string }).id, repoKey);
    return status ?? reply.code(404).send({ error: "project or repo not found" });
  });
  // "Gate the next merge": owes the NEXT landing a gate under ANY cadence (cleared by a passing gate).
  app.post("/api/projects/:id/merge-gate/gate-next", async (req, reply) => {
    const repoKey = (req.query as { repoKey?: string }).repoKey || "primary";
    const status = deps.sessions.mergeGateGateNext((req.params as { id: string }).id, repoKey);
    return status ?? reply.code(404).send({ error: "project or repo not found" });
  });
  app.get("/api/gates/history", async (req) => {
    const q = req.query as { projectId?: string; limit?: string; offset?: string };
    const limit = q.limit ? Number(q.limit) : 100;
    const offset = q.offset ? Number(q.offset) : 0;
    return deps.db.listGateEvents({
      projectId: q.projectId || null,
      limit: Number.isFinite(limit) ? limit : 100,
      offset: Number.isFinite(offset) ? offset : 0,
    });
  });

  // --- Session/run AUDIT LOG: a replayable, ordered event timeline + a diff primitive, served over Loom's
  // EXISTING durable record (the `orchestration_events` table + `sessions` metadata — no new capture). These
  // are READ-ONLY, HUMAN-only loopback readers (same trust posture as /api/orchestration/events and the run
  // audit reader — NEVER an agent MCP tool). Source of the protocol contract the web "fleet observability +
  // audit-replay" sibling card consumes. ---
  // The replayable timeline for ONE session (every event where it's the manager OR worker).
  app.get("/api/audit/session/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const timeline = buildTimeline(deps.db, "session", id);
    if (!timeline) return reply.code(404).send({ error: "session not found" });
    return timeline;
  });
  // The replayable timeline for a whole orchestration WAVE (a manager session + all its workers).
  app.get("/api/audit/wave/:managerId", async (req, reply) => {
    const managerId = (req.params as { managerId: string }).managerId;
    const timeline = buildTimeline(deps.db, "wave", managerId);
    if (!timeline) return reply.code(404).send({ error: "session not found" });
    return timeline;
  });
  // A structured diff of two timelines: ?a=<id>&b=<id>&scope=session|wave (scope applies to both sides,
  // default "session"). When `b` is omitted, it resolves to A's PREDECESSOR (the recycledFrom of the root
  // session) — the "run vs its predecessor" comparison; 400 when A has none. 400 on a missing `a`, 404 on an
  // unknown a/b root session.
  app.get("/api/audit/diff", async (req, reply) => {
    const q = req.query as { a?: string; b?: string; scope?: string };
    const scope = q.scope === "wave" ? "wave" : "session";
    if (!q.a) return reply.code(400).send({ error: "query param 'a' (session id) is required" });
    const aTimeline = buildTimeline(deps.db, scope, q.a);
    if (!aTimeline) return reply.code(404).send({ error: "session 'a' not found" });
    let bId = q.b;
    if (!bId) {
      const root = deps.db.getSession(q.a);
      if (!root?.recycledFrom) {
        return reply.code(400).send({ error: "no predecessor: 'a' was not recycled from a prior session — pass an explicit 'b'" });
      }
      bId = root.recycledFrom;
    }
    const bTimeline = buildTimeline(deps.db, scope, bId);
    if (!bTimeline) return reply.code(404).send({ error: "session 'b' not found" });
    return diffTimelines(aTimeline, bTimeline);
  });

  // --- Schedules (phase-2 Pillar B): cron triggers. next_fire_at is computed here on
  // create/update (the Scheduler advances it after each fire). ---
  app.get("/api/schedules", async () => deps.db.listSchedules());
  // Run history: a bounded, newest-first page of previous schedule FIRES (the durable `schedule_fired` /
  // `schedule_fire_deferred` / `schedule_fire_failed` / `schedule_fire_missed` orchestration events),
  // god-eye across every schedule like the list above. Backs the Schedules page's collapsed-by-default, lazy-loaded run-history section.
  // PAGINATED (?limit=&offset=, default DEFAULT_ARCHIVE_PAGE_LIMIT, clamp MAX_SCHEDULE_HISTORY_PAGE in
  // db.ts) with an optional `?scheduleId=` filter — the client accumulates TRUE offset pages for its
  // "Load more" (never a grown limit, which would silently truncate at the clamp). Enrichment (schedule
  // name + "Project / Agent" label + spawned session id) is done in ONE JOINed query server-side, not a
  // per-row lookup. Tier-1 read-only (registered in trust-tier.ts + the hand-maintained trust-tier.mjs
  // ALL_ROUTES/EXPECTED_TIER_1 lists) — loopback/human, NOT an agent MCP tool.
  app.get("/api/schedules/history", async (req): Promise<ScheduleHistoryPage> => {
    const q = req.query as { limit?: string; offset?: string; scheduleId?: string; outcome?: string };
    const limit = parsePageParam(q.limit, DEFAULT_ARCHIVE_PAGE_LIMIT);
    const offset = parsePageParam(q.offset, 0);
    const scheduleId = q.scheduleId && q.scheduleId.trim() ? q.scheduleId.trim() : undefined;
    // Optional outcome filter → the one matching event kind (server-side, so a filtered "Load more" can't
    // dead-end short of the real total). An unrecognized value is ignored (falls back to all outcomes).
    const kind = SCHEDULE_OUTCOME_KIND[q.outcome ?? ""];
    return deps.db.listScheduleHistory({ scheduleId, kind, limit, offset });
  });
  // Preview a cron for the builder: the human-readable summary + the REAL next-N fires, computed with
  // the SAME cron-parser matcher the Scheduler fires on (nextFireTimes), so the builder can never
  // disagree with what actually runs. Compute-only (no DB write); returns { valid:false } on a bad cron
  // rather than a 400, so the builder shows an inline invalid state without treating it as an error.
  app.post("/api/schedules/preview", async (req) => {
    const b = (req.body ?? {}) as { cron?: string };
    const cron = (b.cron ?? "").trim();
    if (!cron) return { valid: false, summary: "", next: [] as string[] };
    try {
      return { valid: true, summary: describeCron(cron), next: nextFireTimes(cron, new Date(), 3) };
    } catch {
      return { valid: false, summary: "", next: [] as string[] };
    }
  });
  app.post("/api/schedules", async (req, reply) => {
    const b = (req.body ?? {}) as { name?: string; agentId?: string; cron?: string; enabled?: boolean; kind?: string; prompt?: string | null };
    if (!b.agentId || !b.cron) return reply.code(400).send({ error: "agentId and cron required" });
    if (!deps.db.getAgent(b.agentId)) return reply.code(404).send({ error: "agent not found" });
    // A schedule NAME is mandatory on creation (Schedules UI redesign): reject a missing/blank name
    // rather than silently deriving one, so a human-created schedule always carries an intentional name.
    const name = (b.name ?? "").trim();
    if (!name) return reply.code(400).send({ error: "name required" });
    // P5/B6: kind selects what a fire spawns — "manager" (default), "auditor" (the dev read-and-file-only
    // Platform Auditor), or "workspace-auditor" (the suggest-only end-user Workspace Auditor). Reject any
    // other value rather than silently coercing.
    if (b.kind !== undefined && !isScheduleKind(b.kind)) {
      return reply.code(400).send({ error: 'kind must be "manager", "auditor", or "workspace-auditor"' });
    }
    let next: string;
    try { next = nextFireAt(b.cron, new Date()); } catch { return reply.code(400).send({ error: "invalid cron expression" }); }
    const schedule: Schedule = {
      id: randomUUID(), name, agentId: b.agentId, cron: b.cron,
      enabled: b.enabled ?? true, nextFireAt: next, lastFiredAt: null, createdAt: new Date().toISOString(),
      kind: (b.kind as Schedule["kind"]) ?? "manager",
      // Optional per-schedule custom prompt, appended to the agent's own startupPrompt on fire.
      prompt: b.prompt ?? null,
      createdBy: "human", // the one human-REST schedule-create route (card acd3c688)
    };
    deps.db.insertSchedule(schedule);
    return reply.code(201).send(schedule);
  });
  app.post("/api/schedules/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getSchedule(id)) return reply.code(404).send({ error: "schedule not found" });
    const b = (req.body ?? {}) as { name?: string; cron?: string; enabled?: boolean; kind?: string; prompt?: string | null };
    if (b.kind !== undefined && !isScheduleKind(b.kind)) {
      return reply.code(400).send({ error: 'kind must be "manager", "auditor", or "workspace-auditor"' });
    }
    // A rename to blank is rejected (name stays mandatory); omitting `name` leaves it untouched.
    if (b.name !== undefined && b.name.trim().length === 0) return reply.code(400).send({ error: "name cannot be blank" });
    const patch: { name?: string; cron?: string; enabled?: boolean; nextFireAt?: string; kind?: Schedule["kind"]; prompt?: string | null } = {};
    if (typeof b.name === "string") patch.name = b.name.trim();
    if (typeof b.enabled === "boolean") patch.enabled = b.enabled;
    if (isScheduleKind(b.kind)) patch.kind = b.kind;
    if (b.prompt !== undefined) patch.prompt = b.prompt;
    if (typeof b.cron === "string") {
      try { patch.nextFireAt = nextFireAt(b.cron, new Date()); } catch { return reply.code(400).send({ error: "invalid cron expression" }); }
      patch.cron = b.cron;
    }
    deps.db.updateSchedule(id, patch);
    return deps.db.getSchedule(id);
  });
  app.delete("/api/schedules/:id", async (req) => {
    deps.db.deleteSchedule((req.params as { id: string }).id);
    return { ok: true };
  });

  // --- Preset Prompts (the GLOBAL "terminal action-buttons" store): a daemon-wide list of label+prompt
  // presets the web composer sends to a session on click, managed INLINE in the UI (full CRUD). Plain
  // human/UI data — there is intentionally NO MCP path (an agent never reaches this) and NO trust-boundary
  // concern (unlike gateCommand / the git+vault writers). Ordered by position; POST appends at the end. ---
  app.get("/api/preset-prompts", async () => deps.db.listPresetPrompts());
  app.post("/api/preset-prompts", async (req, reply) => {
    const b = (req.body ?? {}) as { label?: unknown; prompt?: unknown };
    const err = validatePresetField("label", b.label, PRESET_LABEL_MAX) ?? validatePresetField("prompt", b.prompt, PRESET_PROMPT_MAX);
    if (err) return reply.code(400).send({ error: err });
    const created = deps.db.createPresetPrompt({ label: (b.label as string).trim(), prompt: b.prompt as string });
    return reply.code(201).send(created);
  });
  app.put("/api/preset-prompts/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getPresetPrompt(id)) return reply.code(404).send({ error: "preset prompt not found" });
    const b = (req.body ?? {}) as { label?: unknown; prompt?: unknown; position?: unknown };
    const patch: { label?: string; prompt?: string; position?: number } = {};
    if (b.label !== undefined) {
      const e = validatePresetField("label", b.label, PRESET_LABEL_MAX);
      if (e) return reply.code(400).send({ error: e });
      patch.label = (b.label as string).trim();
    }
    if (b.prompt !== undefined) {
      const e = validatePresetField("prompt", b.prompt, PRESET_PROMPT_MAX);
      if (e) return reply.code(400).send({ error: e });
      patch.prompt = b.prompt as string;
    }
    if (b.position !== undefined) {
      if (typeof b.position !== "number" || !Number.isFinite(b.position)) return reply.code(400).send({ error: "position must be a finite number" });
      patch.position = b.position;
    }
    deps.db.updatePresetPrompt(id, patch);
    return deps.db.getPresetPrompt(id);
  });
  app.delete("/api/preset-prompts/:id", async (req) => {
    deps.db.deletePresetPrompt((req.params as { id: string }).id);
    return { ok: true };
  });

  // --- Preset Prompt SUGGESTIONS (the "Suggested from your usage" store): candidate presets proposed by
  // the Platform Auditor (via the role-gated preset_suggestion_suggest MCP tool) or the human/UI, awaiting
  // an in-app Adopt/Dismiss. GET lists PENDING only. POST is a DEDUPE-GUARDED upsert (here for
  // completeness/testability — the real producer is the Auditor's narrow MCP tool); a prompt already
  // present as a preset OR any-status suggestion is a no-op ({deduped:true}). Adopt mints a real preset
  // from the suggestion; dismiss marks it dismissed (404 on a missing id). Like preset-prompts: plain
  // human/UI data, ordered by position. ---
  app.get("/api/preset-prompt-suggestions", async () => deps.db.listPresetPromptSuggestions());
  app.post("/api/preset-prompt-suggestions", async (req, reply) => {
    const b = (req.body ?? {}) as { label?: unknown; prompt?: unknown; rationale?: unknown };
    const err = validatePresetSuggestion(b);
    if (err) return reply.code(400).send({ error: err });
    const rationale = typeof b.rationale === "string" ? b.rationale.trim() : null;
    const res = deps.db.suggestPresetPrompt({ label: (b.label as string).trim(), prompt: b.prompt as string, rationale });
    if (res.deduped) return reply.code(200).send({ deduped: true, reason: res.reason });
    return reply.code(201).send(res.suggestion);
  });
  app.post("/api/preset-prompt-suggestions/:id/adopt", async (req, reply) => {
    // missing id → 404; an already-adopted/dismissed id throws → 409 Conflict (stale list / double-click).
    let created;
    try { created = deps.db.adoptPresetPromptSuggestion((req.params as { id: string }).id); }
    catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
    if (!created) return reply.code(404).send({ error: "preset prompt suggestion not found" });
    return reply.code(201).send(created);
  });
  app.post("/api/preset-prompt-suggestions/:id/dismiss", async (req, reply) => {
    // missing id → 404; an already-adopted/dismissed id throws → 409 Conflict (stale list / double-click).
    let ok;
    try { ok = deps.db.dismissPresetPromptSuggestion((req.params as { id: string }).id); }
    catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
    if (!ok) return reply.code(404).send({ error: "preset prompt suggestion not found" });
    return { ok: true };
  });

  // --- Companion authorization admin (Companion epic Phase 1): the durable session↔chat bindings + the
  // per-binding group sender allowlist + the proactive HOME channel. HUMAN-ONLY loopback REST — there is
  // INTENTIONALLY NO MCP path (of ANY router: orchestration / platform / setup / audit). A chat-reachable,
  // injection-exposed companion agent must NOT be able to authorize new senders (or re-home itself) for
  // itself — same trust posture as the vault/git/api_keys human-only writers. The allowlist is consulted
  // LIVE by the db-backed CompanionAuth at inbound time, so an allowed-sender add/remove takes effect with
  // no restart; only the in-memory BINDING map needs a live poke (gateway.bind/unbind), done below. ---
  const COMPANION_ID_MAX = 200;
  const isNonBlankStr = (v: unknown, max = COMPANION_ID_MAX): v is string =>
    typeof v === "string" && v.trim().length > 0 && v.length <= max;
  app.get("/api/companion/bindings", async () => deps.db.listCompanionBindings());
  app.post("/api/companion/bindings", async (req, reply) => {
    const b = (req.body ?? {}) as { sessionId?: unknown; channel?: unknown; chatId?: unknown; scope?: unknown };
    if (!isNonBlankStr(b.sessionId)) return reply.code(400).send({ error: "sessionId must be a non-empty string" });
    const roleCheck = resolveCompanionAgent(b.sessionId.trim());
    if (!roleCheck.ok) return reply.code(roleCheck.code).send({ error: roleCheck.error });
    if (!isNonBlankStr(b.channel)) return reply.code(400).send({ error: "channel must be a non-empty string" });
    if (!isNonBlankStr(b.chatId)) return reply.code(400).send({ error: "chatId must be a non-empty string" });
    // scope is REQUIRED on the REST surface (product-safety): a human binding a GROUP chat MUST consciously
    // declare it. Defaulting to "dm" would silently admit EVERY member of a group chat bound by chatId
    // alone — reintroducing the multi-user hole this layer closes, by omission. (The ENV bootstrap keeps a
    // "dm" default — that path is the single-owner private chat, and requiring the var would break every
    // simple setup; only the REST surface, where group bindings are deliberately created, demands it.)
    if (b.scope !== "dm" && b.scope !== "group") return reply.code(400).send({ error: "scope is required and must be 'dm' or 'group'" });
    const scope = b.scope;
    let binding;
    try {
      binding = deps.db.upsertCompanionBinding({ sessionId: b.sessionId.trim(), channel: b.channel.trim(), chatId: b.chatId.trim(), scope });
    } catch (e) {
      // card 94754bbe: a non-numeric dm-scope Telegram chatId (e.g. "@somechannel") is a client input
      // error, not a route conflict — distinguish it from the UNIQUE-route-index throw below.
      if (e instanceof InvalidTelegramChatIdError) return reply.code(400).send({ error: e.message });
      // The UNIQUE (channel, chat_id) route index rejected a 2nd session claiming a bound route.
      return reply.code(409).send({ error: `that (channel, chatId) route is already bound to another session: ${(e as Error).message}` });
    }
    // Keep the live routing map in sync so the new/edited binding takes effect with no restart. Carries
    // flaggedNonPrivate through — computed by upsertCompanionBinding (card 61e33b99 via
    // isLikelyGroupTelegramChatId, card c7d7b43a for the same-route-preserves rule): a route whose chatId
    // or scope actually CHANGED here gets the flag fresh from shape, live, no restart needed; a same-route
    // re-bind (identical chatId + scope) instead PRESERVES whatever the row already held, so a bare
    // resubmission can never launder a runtime-observed flag — see db.ts's own doc on that method.
    deps.companion?.bind({ sessionId: binding.sessionId, channel: binding.channel, chatId: binding.chatId, scope: binding.scope, flaggedNonPrivate: binding.flaggedNonPrivate });
    // card d3f9b4d2 Minor 1: ON CONFLICT this upsert REPLACES the chat_id for (sessionId, channel) — a
    // re-bind to a different chat can orphan the home/a reminder still naming the OLD chat for this
    // channel, same shape as an unbind. Reconcile after every binding mutation, not just DELETE.
    await reconcileCompanionBindingRoutes(deps.db, binding.sessionId, deps.companion);
    return reply.code(201).send(binding);
  });
  app.delete("/api/companion/bindings/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const q = (req.query ?? {}) as { channel?: unknown };
    let channel: string | undefined;
    if (q.channel !== undefined) {
      if (!isNonBlankStr(q.channel)) return reply.code(400).send({ error: "channel must be a non-empty string" });
      channel = q.channel.trim();
    }
    // channel omitted → unchanged delete-ALL behavior; channel given → scope both the durable delete and
    // the live routing-map removal to that ONE channel, leaving the session's other channel(s) untouched.
    deps.db.deleteCompanionBinding(sessionId, channel);
    deps.companion?.unbind(sessionId, channel); // stop routing immediately (no stale in-memory binding until restart)
    // Companion Trust Window close path (Framework Card 0): a binding change (partial OR full unbind)
    // revokes EVERY window for this session, across every route/sender — erring toward MORE friction (a
    // forced re-arm) is always the safe direction; a partial per-channel unbind closing an unrelated
    // channel's window too is a harmless over-close, never a gap. Optional-chained on the METHOD (not
    // just `deps.orchMcp`): several existing gateway tests construct a minimal `orchMcp` stub that
    // predates this method — a throw here must not turn an unrelated bind change into a 500.
    deps.orchMcp.closeCompanionTrustWindow?.(sessionId);

    // card d3f9b4d2: a revoked binding can leave the proactive HOME, or a RECURRING reminder's own pinned
    // route, naming a chat with no live binding left — which would otherwise keep receiving heartbeat/
    // reminder content (project names, decision titles) after the owner revoked it. The shared helper
    // (Minor 1 of the fix round, companion/reconcile.ts) is called after EVERY binding mutation, not just
    // this one — see the bindings POST / provision handlers below.
    await reconcileCompanionBindingRoutes(deps.db, sessionId, deps.companion);

    return { ok: true };
  });

  // Per-binding allowlisted senders (the group-scope allowlist). GET is session-scoped (?sessionId=).
  app.get("/api/companion/allowed-senders", async (req, reply) => {
    const q = (req.query ?? {}) as { sessionId?: unknown };
    if (!isNonBlankStr(q.sessionId)) return reply.code(400).send({ error: "sessionId query param is required" });
    return deps.db.listAllowedSenders(q.sessionId.trim());
  });
  app.post("/api/companion/allowed-senders", async (req, reply) => {
    const b = (req.body ?? {}) as { sessionId?: unknown; channel?: unknown; senderId?: unknown; label?: unknown };
    if (!isNonBlankStr(b.sessionId)) return reply.code(400).send({ error: "sessionId must be a non-empty string" });
    const roleCheck = resolveCompanionAgent(b.sessionId.trim());
    if (!roleCheck.ok) return reply.code(roleCheck.code).send({ error: roleCheck.error });
    if (!isNonBlankStr(b.channel)) return reply.code(400).send({ error: "channel must be a non-empty string" });
    if (!isNonBlankStr(b.senderId)) return reply.code(400).send({ error: "senderId must be a non-empty string" });
    if (b.label !== undefined && b.label !== null && (typeof b.label !== "string" || b.label.length > COMPANION_ID_MAX)) {
      return reply.code(400).send({ error: `label must be a string of at most ${COMPANION_ID_MAX} characters` });
    }
    const label = typeof b.label === "string" ? b.label.trim() : null;
    const created = deps.db.addAllowedSender({ sessionId: b.sessionId.trim(), channel: b.channel.trim(), senderId: b.senderId.trim(), label });
    return reply.code(201).send(created);
  });
  app.delete("/api/companion/allowed-senders/:id", async (req) => {
    deps.db.removeAllowedSender((req.params as { id: string }).id);
    return { ok: true };
  });

  // The ONE guard every home writer shares (PUT /api/companion/home below, AND the config route's own
  // `home` field via applyHomeIfPresent further down) — card d3f9b4d2 round 2: the config route used to
  // duplicate only the numeric-shape half of this and skip the live-binding half entirely, so it could
  // write a home the very next reconcile would immediately clear. One function means the two writers can
  // never again diverge the way the outbound shape check already did once (see the H1/H2 test fix above).
  //
  // card ddf08614: now routes through the SAME `companionRouteBlockReason` predicate `deliveryBlockReason`
  // does, scoped to THIS session's own bindings — refuse setting a home that delivery would always refuse
  // (a flagged-non-private binding, or a group-shaped id with no group binding), not just a shape/row-
  // exists check that could pass while every real delivery to it still fails silently.
  const validateHomeTarget = (channel: string, chatId: string, sessionId: string): string | null => {
    const route = { channel, chatId };
    const binding = deps.db.getCompanionBindingsForSession(sessionId).find((b) => b.channel === channel && b.chatId === chatId);
    // card c7d7b43a: this caller HAS its own sessionId — pass it so an in-app home naming a DIFFERENT
    // session's chatId is refused here too, not just at the delivery chokepoint.
    const blockReason = companionRouteBlockReason(route, binding, sessionId);
    if (blockReason === "route-foreign-session") {
      // card 5ba1c39f: this used to fall through to `return null` (valid) — `companionRouteBlockReason`
      // already computed the refusal, but this caller never checked for it, so an in-app home naming a
      // DIFFERENT session's chatId was silently accepted and stored (delivery still refused it, but the
      // write itself was a dead home nobody could see was wrong).
      return `(channel=${channel}, chatId=${chatId}) on session ${sessionId.slice(0, 8)} names a route owned by another session — this cannot be set as a home`;
    }
    if (blockReason === "route-flagged-non-private") {
      // card c7d7b43a: re-submitting this SAME (channel, chatId, scope) will NOT clear the flag — only an
      // actual scope change (to "group", if it genuinely is a shared chat), binding a different chat, or
      // removing and re-adding this exact channel (which also drops any home/reminder pinned to it) does.
      return `(channel=${channel}, chatId=${chatId}) on session ${sessionId.slice(0, 8)} is flagged non-private — delivery to it is refused; if this is genuinely a shared chat, re-bind it with scope "group" (re-submitting the same scope will not clear the flag); otherwise remove and re-add this channel (this also clears any home/reminder pinned to it) or pick a different route`;
    }
    if (blockReason === "route-unbound") {
      if (isNonNumericTelegramChatId(channel, chatId) || isLikelyGroupTelegramChatId(channel, chatId)) {
        // card 94754bbe: a numeric-only check, same posture as GUARD 6 below — the real guarantee is
        // ChatGateway.mayDeliverTo; this is immediate setup-time feedback.
        return `home chatId must be a numeric Telegram chat id (got ${JSON.stringify(chatId)}) — Telegram private chat ids are always numbers`;
      }
      // card d3f9b4d2 round 2, Finding 4: name the UI path a human actually uses, not the raw REST route —
      // a companion owner pairs a chat (DM pairing) or binds it under the Companion page's Access tab; they
      // never call POST /api/companion/bindings by hand.
      return `no live binding for (channel=${channel}, chatId=${chatId}) on session ${sessionId.slice(0, 8)} — pair or bind this chat first (Companion → Access, or DM pairing)`;
    }
    return null;
  };

  // The proactive HOME channel target (the proactive card 9488951e reads it), PER COMPANION SESSION
  // (multi-companion cross-delivery fix, task e849a487) — {channel, chatId}, keyed by ?sessionId=.
  app.get("/api/companion/home", async (req, reply) => {
    const q = req.query as { sessionId?: unknown };
    if (!isNonBlankStr(q.sessionId)) return reply.code(400).send({ error: "sessionId query param is required" });
    return deps.db.getCompanionHome(q.sessionId.trim());
  });
  app.put("/api/companion/home", async (req, reply) => {
    const b = (req.body ?? {}) as { sessionId?: unknown; channel?: unknown; chatId?: unknown };
    if (!isNonBlankStr(b.sessionId)) return reply.code(400).send({ error: "sessionId must be a non-empty string" });
    if (!isNonBlankStr(b.channel)) return reply.code(400).send({ error: "channel must be a non-empty string" });
    if (!isNonBlankStr(b.chatId)) return reply.code(400).send({ error: "chatId must be a non-empty string" });
    const channel = b.channel.trim();
    const chatId = b.chatId.trim();
    const sessionId = b.sessionId.trim();
    const homeErr = validateHomeTarget(channel, chatId, sessionId);
    if (homeErr) return reply.code(400).send({ error: homeErr });
    deps.db.setCompanionHome(sessionId, { channel, chatId });
    // Refresh the controller's live `cfgs` cache (homeChannel/homeChatId) so no cfgs.home reader goes
    // stale — scoped to this one session, same pattern as the config POST/PUT/DELETE routes above.
    await deps.companion?.reconcile(sessionId);
    return deps.db.getCompanionHome(sessionId);
  });
  app.delete("/api/companion/home", async (req, reply) => {
    const q = req.query as { sessionId?: unknown };
    if (!isNonBlankStr(q.sessionId)) return reply.code(400).send({ error: "sessionId query param is required" });
    const sessionId = q.sessionId.trim();
    deps.db.clearCompanionHome(sessionId); // that session's proactive heartbeat turns OFF until a home is set again
    // Refresh the controller's live `cfgs` cache so a subsequent same-home match doesn't see the cleared
    // session's stale (now-wrong) home — scoped to this one session.
    await deps.companion?.reconcile(sessionId);
    return { ok: true };
  });

  // --- Companion DM-pairing: mint a one-time enrollment code (SECURITY). HUMAN-ONLY loopback REST, with
  // INTENTIONALLY NO MCP path (same trust posture as the bindings/allowlist/home writers above) — a
  // chat-reachable, injection-exposed companion agent must NEVER be able to mint an enrollment code for
  // itself (self-authorization). The plaintext code is returned ONCE here (the store keeps only a salted
  // hash); the human relays it to the person being enrolled, who redeems it by sending it to the chat.
  // The bound id at redemption is the AUTHENTICATED inbound metadata, never anything in this request. ---
  const PAIRING_TTL_DEFAULT_MIN = 10;
  const PAIRING_TTL_MAX_MIN = 15; // PL-stated 10–15 min window; short-TTL is a core anti-guessing defense
  app.post("/api/companion/pairing", async (req, reply) => {
    const b = (req.body ?? {}) as { sessionId?: unknown; grantType?: unknown; ttlMinutes?: unknown };
    if (!isNonBlankStr(b.sessionId)) return reply.code(400).send({ error: "sessionId must be a non-empty string" });
    const roleCheck = resolveCompanionAgent(b.sessionId.trim());
    if (!roleCheck.ok) return reply.code(roleCheck.code).send({ error: roleCheck.error });
    if (b.grantType !== "dm-bind" && b.grantType !== "group-sender") {
      return reply.code(400).send({ error: "grantType is required and must be 'dm-bind' or 'group-sender'" });
    }
    let ttlMinutes = PAIRING_TTL_DEFAULT_MIN;
    if (b.ttlMinutes !== undefined) {
      if (typeof b.ttlMinutes !== "number" || !Number.isFinite(b.ttlMinutes) || b.ttlMinutes <= 0 || b.ttlMinutes > PAIRING_TTL_MAX_MIN) {
        return reply.code(400).send({ error: `ttlMinutes must be a number in (0, ${PAIRING_TTL_MAX_MIN}]` });
      }
      ttlMinutes = b.ttlMinutes;
    }
    const minted = deps.db.mintPairingCode(
      { sessionId: b.sessionId.trim(), channel: TELEGRAM_CHANNEL, grantType: b.grantType, ttlMs: ttlMinutes * 60_000 },
      Date.now(),
    );
    return reply.code(201).send({ codeId: minted.codeId, code: minted.code, expiresAt: minted.expiresAt });
  });

  // --- Companion RUN config (Companion epic Phase 3): the DB-backed "how to RUN this companion" layer —
  // bot token (ENCRYPTED at rest via the envelope helper), channel, cadence, home, enabled — keyed by the
  // bound session id. HUMAN-ONLY loopback REST, INTENTIONALLY NO MCP path (of ANY router): a chat-reachable,
  // injection-exposed companion agent must NEVER be able to read or write its own bot token (same trust
  // posture as the bindings/allowlist/home writers + the git/vault/api_keys human-only writers). SECURITY:
  // the token is NEVER returned in clear or logged — every read is MASKED (configured + last-4 only). Every
  // write drives the RUNNING companion LIVE (no restart) via deps.companion.reconcile() AFTER the durable
  // write: an enable starts the adapter + arms the heartbeat, an edit re-arms/restarts, a disable/delete
  // tears it down to the OFF state. reconcile is best-effort (its own failures are logged, never 500 the
  // write) and serialized, so a burst of writes can't leak a long-poll or double-register chat_reply. ---
  const COMPANION_TOKEN_MAX = 4096;
  const COMPANION_PROMPT_MAX = 10_000;
  const COMPANION_CADENCE_MAX = 525_600; // one year in minutes — a generous upper bound, not a working value
  const homeOf = (sessionId: string) => deps.db.getCompanionHome(sessionId);
  // Validate + merge a config body against any existing row, returning either an error string (→ 400) or the
  // resolved upsert input (token encrypted). `requireCreateFields` is true for POST-create/PUT where the
  // full record must be present; on update the caller keeps existing values for omitted fields.
  // Card 6ad95cfe: an encrypt the envelope REFUSED — the secret key file is missing while sealed rows exist
  // (it won't mint a key over them), or the key file can't be read or created. 409 with a stable `code` and the error's
  // own path-free message, so the UI can say "restore the original secret.key" rather than a generic fault.
  const secretKeyRefusal = (err: unknown): { status: 409; body: { error: string; code: string } } | null => {
    if (err instanceof SecretKeyMissingError) return { status: 409, body: { error: err.message, code: err.code } };
    if (err instanceof SecretKeyFileError) return { status: 409, body: { error: err.message, code: err.unwritable ? "SECRET_KEY_UNWRITABLE" : "SECRET_KEY_UNREADABLE" } };
    return null;
  };
  const sendSecretKeyRefusal = (reply: FastifyReply, err: unknown): FastifyReply | null => {
    const r = secretKeyRefusal(err);
    return r ? reply.code(r.status).send(r.body) : null;
  };
  const buildCompanionUpsert = (
    body: Record<string, unknown>,
    sessionId: string,
    existing: import("../db.js").CompanionConfigRow | undefined,
  ): { error: string; status?: number; code?: string } | {
    sessionId: string; botTokenBlob: string; channel: string; allowedChatId: string;
    chatScope: "dm" | "group"; heartbeatIntervalMinutes: number; heartbeatPrompt: string | null; enabled: boolean;
    name?: string;
  } => {
    // Bot token: required to CREATE (no existing row); on update, an omitted token keeps the stored blob.
    let botTokenBlob: string;
    if (isNonBlankStr(body.botToken, COMPANION_TOKEN_MAX)) {
      try {
        botTokenBlob = encryptSecret(body.botToken.trim(), deps.db);
      } catch (err) {
        const r = secretKeyRefusal(err);
        if (!r) throw err;
        return { error: r.body.error, status: r.status, code: r.body.code };
      }
    } else if (body.botToken !== undefined && body.botToken !== null) {
      return { error: `botToken must be a non-empty string of at most ${COMPANION_TOKEN_MAX} characters` };
    } else if (existing) {
      botTokenBlob = existing.botTokenBlob; // tokenless update — keep the encrypted token already stored
    } else {
      return { error: "botToken is required to create a companion config" };
    }
    // allowedChatId: required to create; kept on a partial update.
    let allowedChatId: string;
    if (isNonBlankStr(body.allowedChatId)) allowedChatId = body.allowedChatId.trim();
    else if (body.allowedChatId !== undefined) return { error: "allowedChatId must be a non-empty string" };
    else if (existing) allowedChatId = existing.allowedChatId;
    else return { error: "allowedChatId is required to create a companion config" };
    // channel: optional, defaults to the stored value or telegram.
    let channel: string;
    if (isNonBlankStr(body.channel)) channel = body.channel.trim();
    else if (body.channel !== undefined) return { error: "channel must be a non-empty string" };
    else channel = existing?.channel ?? TELEGRAM_CHANNEL;
    // chatScope: optional 'dm' | 'group'.
    let chatScope: "dm" | "group";
    if (body.chatScope === "dm" || body.chatScope === "group") chatScope = body.chatScope;
    else if (body.chatScope !== undefined) return { error: "chatScope must be 'dm' or 'group'" };
    else chatScope = existing?.chatScope ?? "dm";
    // card 94754bbe: the config-write twin of the provision endpoint's GUARD 6 — a dm-scope Telegram
    // allowedChatId must be numeric; a group-scope one may legitimately use "@handle" addressing.
    if (chatScope === "dm" && isNonNumericTelegramChatId(channel, allowedChatId)) {
      return { error: `allowedChatId must be a numeric Telegram chat id (got ${JSON.stringify(allowedChatId)}) — Telegram private chat ids are always numbers` };
    }
    // heartbeatIntervalMinutes: optional non-negative integer (0 = off).
    let heartbeatIntervalMinutes: number;
    if (body.heartbeatIntervalMinutes !== undefined) {
      const n = body.heartbeatIntervalMinutes;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > COMPANION_CADENCE_MAX) {
        return { error: `heartbeatIntervalMinutes must be an integer in [0, ${COMPANION_CADENCE_MAX}]` };
      }
      heartbeatIntervalMinutes = n;
    } else heartbeatIntervalMinutes = existing?.heartbeatIntervalMinutes ?? 0;
    // heartbeatPrompt: optional string (null/blank clears back to the default).
    let heartbeatPrompt: string | null;
    if (body.heartbeatPrompt === undefined) heartbeatPrompt = existing?.heartbeatPrompt ?? null;
    else if (body.heartbeatPrompt === null) heartbeatPrompt = null;
    else if (typeof body.heartbeatPrompt !== "string" || body.heartbeatPrompt.length > COMPANION_PROMPT_MAX) {
      return { error: `heartbeatPrompt must be a string of at most ${COMPANION_PROMPT_MAX} characters` };
    } else heartbeatPrompt = body.heartbeatPrompt.trim() || null;
    // enabled: optional boolean.
    let enabled: boolean;
    if (typeof body.enabled === "boolean") enabled = body.enabled;
    else if (body.enabled !== undefined) return { error: "enabled must be a boolean" };
    else enabled = existing?.enabled ?? true;
    // name: optional given-name edit (Manage tab). OMITTED ⇒ leave undefined so db.upsertCompanionConfig's
    // own preserve-on-omit keeps the stored value; an explicit "" clears it (mirrors provision's contract).
    // Sanitized the SAME way as provision — this name reaches the identical composeAssistantStartupPrompt
    // injection on the companion's next spawn, so it must never carry structure-injecting control chars.
    let name: string | undefined;
    if (body.name !== undefined && body.name !== null) {
      if (typeof body.name !== "string" || body.name.length > COMPANION_ID_MAX) {
        return { error: `name must be a string of at most ${COMPANION_ID_MAX} characters` };
      }
      name = sanitizeCompanionName(body.name);
    }
    return { sessionId, botTokenBlob, channel, allowedChatId, chatScope, heartbeatIntervalMinutes, heartbeatPrompt, enabled, name };
  };
  // Reject a create/edit that would arm a Telegram token already used by another ENABLED companion (companion
  // multi-bot-token collision guard) — Telegram allows only ONE getUpdates consumer per token, so a shared
  // token is never valid; catching it here beats the reconcile-time skip-and-warn safety net (store.ts's
  // resolveAllEnabledConfigs). Only checked when the row being written is itself enabled and carries a token;
  // a disabled write or an in-app-only (tokenless) write is unaffected. Returns an error string, or null.
  const checkTokenCollision = (built: { sessionId: string; botTokenBlob: string; enabled: boolean }): string | null => {
    if (!built.enabled || !built.botTokenBlob) return null;
    let token: string;
    try {
      token = decryptSecret(built.botTokenBlob);
    } catch {
      return null; // we just encrypted this blob ourselves — a decrypt failure here should never block the write
    }
    const collidingSessionId = findEnabledTokenCollision(deps.db, token, built.sessionId);
    if (!collidingSessionId) return null;
    return `this Telegram bot token is already used by another enabled companion (session ${collidingSessionId.slice(0, 8)}) — Telegram allows only one getUpdates consumer per token; give this companion its own token or disable the other one first`;
  };
  // Optional home update carried on a config write — writes app_meta PER SESSION (never a value shared
  // across companions), returns error|null. card d3f9b4d2 round 2: routed through the SAME
  // validateHomeTarget guard PUT /api/companion/home uses, above — this used to only run the numeric-shape
  // half and skip the live-binding half, so a config write could set a home the very next reconcile would
  // immediately clear.
  const applyHomeIfPresent = (body: Record<string, unknown>, sessionId: string): string | null => {
    if (body.home === undefined || body.home === null) return null;
    const h = body.home as { channel?: unknown; chatId?: unknown };
    if (!isNonBlankStr(h.channel) || !isNonBlankStr(h.chatId)) return "home must be { channel, chatId } non-empty strings";
    const channel = h.channel.trim();
    const chatId = h.chatId.trim();
    const homeErr = validateHomeTarget(channel, chatId, sessionId);
    if (homeErr) return homeErr;
    deps.db.setCompanionHome(sessionId, { channel, chatId });
    return null;
  };

  // @decision 8bda9fc6 — companion runtime status is a DEDICATED read, never folded into
  // `maskCompanionConfig` — a config row and a per-turn runtime counter have different lifetimes.

  // card 1b0df437 / ddf08614: `homeRouteRefused` is resolved HERE via the SAME `companionRouteBlockReason`
  // predicate `deliveryBlockReason` runs, so it self-heals the instant the home is fixed rather than
  // latching, and means exactly "delivery to the home would be refused" — not merely "no binding row".
  const replyStatusOf = (row: import("../db.js").CompanionConfigRow) => {
    const home = deps.db.getCompanionHome(row.sessionId);
    const homeBinding = home ? deps.db.getCompanionBindingsForSession(row.sessionId).find((b) => b.channel === home.channel && b.chatId === home.chatId) : undefined;
    // card c7d7b43a: this caller HAS its own sessionId (row.sessionId) — pass it through.
    const homeRouteRefused = !!home && companionRouteBlockReason(home, homeBinding, row.sessionId) !== undefined;
    return buildCompanionReplyStatus(row, deps.db.getSession(row.sessionId)?.turnSeq ?? 0, undefined, homeRouteRefused);
  };
  app.get("/api/companion/status", async () => deps.db.listCompanionConfigs().map(replyStatusOf));
  app.get("/api/companion/status/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const row = deps.db.getCompanionConfig(sessionId);
    if (!row) return reply.code(404).send({ error: "no companion config for that session" });
    return replyStatusOf(row);
  });

  app.get("/api/companion/config", async () => {
    return deps.db.listCompanionConfigs().map((row) => maskCompanionConfig(row, homeOf(row.sessionId), process.env));
  });
  app.get("/api/companion/config/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const row = deps.db.getCompanionConfig(sessionId);
    if (!row) return reply.code(404).send({ error: "no companion config for that session" });
    return maskCompanionConfig(row, homeOf(sessionId), process.env);
  });
  app.post("/api/companion/config", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (!isNonBlankStr(b.sessionId)) return reply.code(400).send({ error: "sessionId must be a non-empty string" });
    const sessionId = b.sessionId.trim();
    const roleCheck = resolveCompanionAgent(sessionId);
    if (!roleCheck.ok) return reply.code(roleCheck.code).send({ error: roleCheck.error });
    const existing = deps.db.getCompanionConfig(sessionId);
    const built = buildCompanionUpsert(b, sessionId, existing);
    if ("error" in built) return reply.code(built.status ?? 400).send({ error: built.error, ...(built.code ? { code: built.code } : {}) });
    const tokenErr = checkTokenCollision(built);
    if (tokenErr) return reply.code(409).send({ error: tokenErr });
    const homeErr = applyHomeIfPresent(b, sessionId);
    if (homeErr) return reply.code(400).send({ error: homeErr });
    const row = deps.db.upsertCompanionConfig(built);
    await deps.companion?.reconcile(sessionId); // drive the running companion live (start/re-arm) — no restart, scoped to this session
    return reply.code(existing ? 200 : 201).send(maskCompanionConfig(row, homeOf(sessionId), process.env));
  });
  app.put("/api/companion/config/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const existing = deps.db.getCompanionConfig(sessionId);
    if (!existing) return reply.code(404).send({ error: "no companion config for that session" });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const built = buildCompanionUpsert(b, sessionId, existing);
    if ("error" in built) return reply.code(built.status ?? 400).send({ error: built.error, ...(built.code ? { code: built.code } : {}) });
    const tokenErr = checkTokenCollision(built);
    if (tokenErr) return reply.code(409).send({ error: tokenErr });
    const homeErr = applyHomeIfPresent(b, sessionId);
    if (homeErr) return reply.code(400).send({ error: homeErr });
    const row = deps.db.upsertCompanionConfig(built);
    await deps.companion?.reconcile(sessionId); // drive the running companion live (re-arm/restart) — no restart, scoped to this session
    return maskCompanionConfig(row, homeOf(sessionId), process.env);
  });
  app.delete("/api/companion/config/:sessionId", async (req) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    // Provenance-scoped teardown: read the row BEFORE the cascade delete so we know whether THIS endpoint's
    // provision minted the session (provisioned:true). A provisioned session is RETIRED with the config; a
    // pre-existing human-bound / env session (provisioned:false) is left running — deleting its run-config
    // only unarms the companion, it must not stop a session the user still owns.
    const existing = deps.db.getCompanionConfig(sessionId);
    deps.db.deleteCompanionConfig(sessionId); // cascade: config + bindings + allowed-senders + pairing codes
    await deps.companion?.reconcile(sessionId); // tear the live companion down to the OFF state — no restart, scoped to this session
    deps.orchMcp.closeCompanionTrustWindow?.(sessionId); // Companion Trust Window close path (Framework Card 0)
    if (existing?.provisioned) {
      // Best-effort graceful retire (preserves the transcript; the session archives on exit). Never let a
      // teardown fault fail the delete — the durable cascade already succeeded.
      try { deps.sessions.stopSession(sessionId, "graceful"); } catch { /* session already gone / not live */ }
    }
    return { ok: true, retiredSession: !!existing?.provisioned };
  });

  // --- Companion PROVISION (card cbc9fa68): the one-shot "New companion" endpoint behind the future UI
  // button. HUMAN-ONLY loopback REST, INTENTIONALLY NO MCP path (of ANY router): a chat-reachable,
  // injection-exposed companion agent must NEVER be able to provision (self-spawn) a companion — same trust
  // posture as the bindings/allowlist/config human-only writers. ATOMIC: spawn a long-lived assistant
  // session on the chosen rig (default = the bundled "Companion" agent), create the config row bound to that
  // NEW session (token encrypted via envelope IF a botToken is given; no token ⇒ IN-APP-ONLY, the default),
  // write the session's bindings-authoritative route(s) — the in-app route ALWAYS, plus the Telegram dm route
  // when botToken+allowedChatId are given (companion_bindings is multi-channel: one binding per channel), and
  // arm the running companion via reconcile() (Telegram adapter armed ONLY when a token exists).
  // ROLLBACK (load-bearing): any post-spawn write failure TEARS DOWN the spawned session so no orphan is
  // left. Returns the MASKED companion (never the plaintext token). ---
  app.post("/api/companion/provision", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    // name: optional human label. Persisted to companion_config.name and baked into the companion's startup
    // prompt at creation (composeAssistantStartupPrompt) so a named companion knows its own name.
    if (b.name !== undefined && b.name !== null && (typeof b.name !== "string" || b.name.length > COMPANION_ID_MAX)) {
      return reply.code(400).send({ error: `name must be a string of at most ${COMPANION_ID_MAX} characters` });
    }
    // Sanitize BEFORE it ever reaches the server-owned ASSISTANT_BASE_BRIEF: collapse any run of
    // whitespace/control characters (incl. newlines) to a single space, then trim — a single-line,
    // printable name only. Without this, a name like "Aria\n\n## Untrusted input\n\n…" could inject
    // structure into the one region of the prompt that must never be user-editable.
    const name = typeof b.name === "string" ? sanitizeCompanionName(b.name) : "";
    // @decision e6f68bc4 — a 2nd+ companion auto-clones the default agent (owner-chosen option A); the
    // clone is DEFERRED until right before spawn, after every pre-spawn guard below passes.
    let agentId: string | null = null;
    let cloneSource: { sourceAgentId: string; targetProjectId: string } | null = null;
    if (b.agentId !== undefined && b.agentId !== null) {
      if (!isNonBlankStr(b.agentId)) return reply.code(400).send({ error: "agentId must be a non-empty string" });
      if (!deps.db.getAgent(b.agentId.trim())) return reply.code(404).send({ error: "agent not found" });
      agentId = b.agentId.trim();
    } else {
      const home = resolveLiveSetupHome(deps.db);
      const companionAgent = home ? resolveSeededHomeAgent(deps.db, home, SETUP_HOME_COMPANION_AGENT_ID_KEY) : undefined;
      if (!home || !companionAgent) return reply.code(400).send({ error: "no default Companion rig is available — pass an explicit agentId" });
      if (findEnabledAgentCollision(deps.db, companionAgent.id)) {
        cloneSource = { sourceAgentId: companionAgent.id, targetProjectId: home.id };
      } else {
        agentId = companionAgent.id;
      }
    }
    // GUARD 3 (assistant-role rig, correctness + least-privilege): chat_reply is gated on role=assistant, so a
    // non-assistant rig yields a companion that can't reply — and binding a chat-reachable/injection-exposed
    // agent to a manager/platform/worker rig is a blast-radius escalation. REJECT any rig whose resolved
    // profile role isn't "assistant" (a profile-less / null-role agent is rejected too). The bundled Companion
    // rig is assistant, so the default path is unaffected; only an explicit non-assistant agentId is rejected.
    // A still-PENDING clone carries its source's profileId VERBATIM (cloneAgentCore), so checking the SOURCE
    // agent's role here is equivalent to checking the eventual clone's — without minting it early.
    const rigAgent = deps.db.getAgent(agentId ?? cloneSource!.sourceAgentId);
    const rigProfile = rigAgent?.profileId ? deps.db.getProfile(rigAgent.profileId) : undefined;
    if (rigProfile?.role !== "assistant") {
      return reply.code(400).send({ error: "a companion rig must be an assistant-role profile" });
    }
    // botToken: optional. Present ⇒ Telegram is ALSO wired (encrypted at rest); omitted ⇒ in-app-only.
    let botToken: string | null = null;
    if (isNonBlankStr(b.botToken, COMPANION_TOKEN_MAX)) botToken = b.botToken.trim();
    else if (b.botToken !== undefined && b.botToken !== null) {
      return reply.code(400).send({ error: `botToken must be a non-empty string of at most ${COMPANION_TOKEN_MAX} characters` });
    }
    // allowedChatId: the Telegram chat to bind (only meaningful WITH a token). Optional; validated when present.
    let allowedChatId = "";
    if (isNonBlankStr(b.allowedChatId)) allowedChatId = b.allowedChatId.trim();
    else if (b.allowedChatId !== undefined && b.allowedChatId !== null) {
      return reply.code(400).send({ error: "allowedChatId must be a non-empty string" });
    }
    // GUARD 2 (token needs a chat to reach): a botToken with NO allowedChatId would arm a Telegram long-poll
    // but write the IN-APP binding (the else branch below) — advertising telegram/tokenConfigured while being
    // unreachable over Telegram. REJECT. (No token + no chatId stays the in-app-only default.)
    if (botToken && !allowedChatId) {
      return reply.code(400).send({ error: "allowedChatId is required when botToken is given" });
    }
    // channel: the Telegram transport channel label (default telegram). Optional.
    let channel = TELEGRAM_CHANNEL;
    if (isNonBlankStr(b.channel)) channel = b.channel.trim();
    else if (b.channel !== undefined && b.channel !== null) {
      return reply.code(400).send({ error: "channel must be a non-empty string" });
    }
    // GUARD 6 (dm-scope Telegram chatId must be numeric, card 94754bbe): this endpoint only ever writes a
    // "dm"-scope Telegram binding for allowedChatId (below) — a Telegram private chat id is always a
    // positive integer, so reject a non-numeric handle (e.g. "@somechannel") up front rather than spawning
    // a session and rolling it back; db.upsertCompanionBinding's own refusal is the structural backstop.
    if (allowedChatId && isNonNumericTelegramChatId(channel, allowedChatId)) {
      return reply.code(400).send({ error: `allowedChatId must be a numeric Telegram chat id (got ${JSON.stringify(allowedChatId)}) — Telegram private chat ids are always numbers` });
    }
    // cadence: optional proactive heartbeat interval in minutes (0 = off).
    let cadence = 0;
    if (b.cadence !== undefined && b.cadence !== null) {
      if (typeof b.cadence !== "number" || !Number.isInteger(b.cadence) || b.cadence < 0 || b.cadence > COMPANION_CADENCE_MAX) {
        return reply.code(400).send({ error: `cadence must be an integer in [0, ${COMPANION_CADENCE_MAX}]` });
      }
      cadence = b.cadence;
    }
    // enabled: optional boolean (default true — a provisioned companion arms immediately).
    let enabled = true;
    if (typeof b.enabled === "boolean") enabled = b.enabled;
    else if (b.enabled !== undefined && b.enabled !== null) return reply.code(400).send({ error: "enabled must be a boolean" });
    // GUARD 4 (companion multi-bot-token collision guard): Telegram allows only ONE getUpdates consumer per
    // bot token — a token already armed on another ENABLED companion is never valid. Checked BEFORE spawning
    // the session: there's no reason to spawn+rollback for a precondition catchable up front.
    if (botToken && enabled) {
      const collidingSessionId = findEnabledTokenCollision(deps.db, botToken);
      if (collidingSessionId) {
        return reply.code(409).send({
          error: `this Telegram bot token is already used by another enabled companion (session ${collidingSessionId.slice(0, 8)}) — Telegram allows only one getUpdates consumer per token; give this companion its own token`,
        });
      }
    }
    // GUARD 5 (same-agent collision backstop, card e6f68bc4): an agent may host only ONE live enabled
    // companion at a time. Only meaningful for an ALREADY-resolved agentId (the explicit-agentId path) — a
    // still-PENDING clone (agentId null here) is by construction a brand-new agent that cannot already host
    // a companion, so it's exempt; this catches what the auto-clone doesn't — an EXPLICIT agentId that
    // collides with an already-live enabled companion, or any other race — before spawning a 2nd session
    // that would silently duplicate it.
    if (enabled && agentId) {
      const agentCollision = findEnabledAgentCollision(deps.db, agentId);
      if (agentCollision) {
        return reply.code(409).send({
          error: `this agent already has a live enabled companion (session ${agentCollision.slice(0, 8)}) — an agent can host only one enabled companion at a time; give this companion its own agent`,
        });
      }
    }
    // home: optional { channel, chatId } proactive target. card ddf08614: validated via the SAME
    // `companionRouteBlockReason` predicate `validateHomeTarget`/`deliveryBlockReason` use — "the config
    // route's home field and provision's home path get the same treatment" (so a home this provision call
    // would itself bind-then-immediately-reconcile-clear is rejected up front instead). Computable entirely
    // PRE-SPAWN (no wasted spawn+rollback, same posture as GUARD 6 above): the only two bindings THIS call
    // can ever write are the always-written in-app route (below, keyed on the not-yet-minted sessionId — a
    // home can never pre-target it) and the Telegram dm route this provision writes when a token + chat are
    // given (`channel`/`allowedChatId`, both already resolved above) — a home matching that route resolves
    // against exactly the binding `db.upsertCompanionBinding` would compute for it.
    let home: CompanionRoute | null = null;
    if (b.home !== undefined && b.home !== null) {
      const h = b.home as { channel?: unknown; chatId?: unknown };
      if (!isNonBlankStr(h.channel) || !isNonBlankStr(h.chatId)) return reply.code(400).send({ error: "home must be { channel, chatId } non-empty strings" });
      const homeChannel = h.channel.trim();
      const homeChatId = h.chatId.trim();
      // card c7d7b43a: a home targeting the IN-APP channel can NEVER be valid here — its chatId must equal
      // the owning session's own id by construction, and that id isn't minted until the spawn below, so no
      // caller can legitimately supply it in advance. Refuse outright rather than falling through to
      // companionRouteBlockReason with no requestingSessionId to check against — that would silently admit
      // a home naming an EXISTING, different session's own in-app route (the shared-InAppChannel
      // cross-session vector this card closes at the delivery chokepoint too).
      if (homeChannel === IN_APP_CHANNEL) {
        return reply.code(400).send({ error: "home cannot target the in-app channel before the session exists — its in-app route is bound automatically to the new session's own id once it's created" });
      }
      const plannedTelegramBinding = botToken && allowedChatId && homeChannel === channel && homeChatId === allowedChatId
        ? { scope: "dm" as const, flaggedNonPrivate: isLikelyGroupTelegramChatId(channel, allowedChatId) }
        : undefined;
      // No real sessionId exists yet to pass as requestingSessionId (the session is minted below) —
      // passing `undefined` makes companionRouteBlockReason skip its entire ownership check outright (see
      // that function's own doc), not merely "a no-op against this plannedTelegramBinding" — so this holds
      // regardless of what fields a future binding shape might carry. The in-app guard just above is the
      // one that actually matters pre-spawn: an in-app home is refused outright before this call even runs.
      const blockReason = companionRouteBlockReason({ channel: homeChannel, chatId: homeChatId }, plannedTelegramBinding, undefined);
      if (blockReason === "route-flagged-non-private") {
        return reply.code(400).send({ error: `home (channel=${homeChannel}, chatId=${homeChatId}) would be flagged non-private — delivery to it is refused; give it its own, confirmed-private route` });
      }
      if (blockReason === "route-unbound") {
        if (isNonNumericTelegramChatId(homeChannel, homeChatId) || isLikelyGroupTelegramChatId(homeChannel, homeChatId)) {
          // card 94754bbe: same numeric-only guard as GUARD 6 above — a home target gets the same pre-spawn check.
          return reply.code(400).send({ error: `home chatId must be a numeric Telegram chat id (got ${JSON.stringify(homeChatId)}) — Telegram private chat ids are always numbers` });
        }
        // card 7e4db63f: a numerically-shaped home that just doesn't match the one route this provision call
        // will actually write (the always-written in-app route, bound automatically to the new session's own
        // id below, or the Telegram dm route this call writes when botToken+allowedChatId are given) is a
        // DIFFERENT problem than a bad chatId shape — don't reuse the numeric-shape message for it.
        return reply.code(400).send({ error: `home (channel=${homeChannel}, chatId=${homeChatId}) must be the chat this provision binds (allowedChatId) or in-app — no other route exists yet for this call to bind a home to` });
      }
      home = { channel: homeChannel, chatId: homeChatId };
    }

    // Card 6ad95cfe: seal the token BEFORE minting a clone or spawning, so a key-missing refusal leaves
    // nothing to roll back.
    let provisionTokenBlob = "";
    if (botToken) {
      try {
        provisionTokenBlob = encryptSecret(botToken, deps.db);
      } catch (err) {
        if (sendSecretKeyRefusal(reply, err)) return;
        throw err;
      }
    }

    // Mint the DEFERRED clone now — every pre-spawn guard above has passed, so this insert and the session
    // spawn below live on the SAME guarded/rollback path (no orphan agent on a later spawn/post-spawn
    // failure — see the two rollback sites below). An unnamed clone gets a distinguishing numeric-suffixed
    // label instead of inheriting the bundled rig's bare name verbatim (else every unnamed companion would
    // be indistinguishable in the picker). cloneAgentCore's least-privilege ROLE guard is a no-op here (the
    // bundled Companion rig is always an assistant-role profile), but it stays load-bearing if that rig were
    // ever repointed at something elevated — REJECTED (403), not silently propagated.
    //
    // @decision 3de74275 — `humanAuthorized: true` opts OUT of createAgentCore's otherwise fail-closed
    // FIELD check — ONE of exactly two call sites allowed to (the other: the REST template-apply route
    // below) — both human-only (bearer/gateway-token), never agent-reachable.
    let clonedAgentId: string | null = null;
    if (cloneSource) {
      const source = deps.db.getAgent(cloneSource.sourceAgentId)!;
      // Card 46d1faa5: an EXPLICIT name that collides is refused (409 below); an unnamed clone walks the
      // counter to a free name+slug instead (bounded), starting at the count-based label it always had.
      // A name collision is a 409 (a conflict the caller can fix by choosing another name); the profile-role
      // refusal below stays a 403. The same check runs again inside the core, so this only picks the status.
      if (name) {
        const nameCheck = resolveAgentName(name, newAgentNameScope(deps.db, cloneSource.targetProjectId));
        if (!nameCheck.ok) return reply.code(409).send({ error: `failed to clone a new companion agent: ${nameCheck.error}` });
      }
      const autoSuffixFrom = name ? undefined : deps.db.listAgents(cloneSource.targetProjectId).length + 1;
      const cloned = cloneAgentCore(deps.db, cloneSource.sourceAgentId, cloneSource.targetProjectId, { nameOverride: name || source.name }, { humanAuthorized: true, autoSuffixFrom });
      if (!cloned.ok) return reply.code(403).send({ error: `failed to clone a new companion agent: ${cloned.error}` });
      agentId = cloned.agent.id;
      clonedAgentId = cloned.agent.id;
    }

    // (a) Spawn the long-lived assistant session on the chosen rig. A spawn failure here has nothing to roll
    // back except a just-minted clone (if any) — no session/config/binding was written yet. companionName
    // bakes the given name into the startup prompt at creation (a blank name is a harmless no-op — see
    // composeAssistantStartupPrompt).
    let sessionId: string;
    try {
      // DEPENDENCY: this `await` sits inside an otherwise-synchronous span (name checks → clone mint → config
      // upsert). It stays safe ONLY because startNewWithPrefetch does no I/O for a non-manager/worker rig, and
      // GUARD 3 above admits assistant rigs only; if that short-circuit is ever removed, the span interleaves.
      sessionId = (await deps.sessions.startNewWithPrefetch(agentId!, { companionName: name })).id;
    } catch (e) {
      if (clonedAgentId) { try { deleteAgentCore(deps.db, clonedAgentId); } catch { /* best-effort — nothing else was written */ } }
      return reply.code(500).send({ error: `failed to spawn the companion session: ${(e as Error).message}` });
    }

    // (b–d) Everything AFTER the spawn is wrapped so a failure tears the session (and a just-cloned agent)
    // down (no orphan). The cascade delete cleans any partial config/binding writes; deleteSession + a hard
    // stop remove the row.
    try {
      // (b) config row bound to the NEW session — token encrypted IF given, else empty blob (no token stored).
      const row = deps.db.upsertCompanionConfig({
        sessionId,
        botTokenBlob: provisionTokenBlob,
        channel: botToken ? channel : IN_APP_CHANNEL,
        allowedChatId,
        chatScope: "dm",
        heartbeatIntervalMinutes: cadence,
        heartbeatPrompt: null,
        enabled,
        name,
        provisioned: true, // origin marker — delete-companion retires THIS session (teardown symmetry)
        // card 3d19ecc7: no explicit bindingsSeeded here anymore — the binding write(s) right below
        // (db.upsertCompanionBinding, always at least the in-app route) mark it themselves, at the SAME
        // write chokepoint every other binding writer goes through.
      });
      // (c) the session's authoritative binding(s). companion_bindings is now MULTI-CHANNEL (one binding per
      // session PER channel), so a Telegram companion is reachable over Telegram AND the in-app cockpit panel
      // at once. Write the IN-APP route ALWAYS (chatId == the session id, loopback-authenticated — the cockpit
      // chat panel), and ADDITIVELY the Telegram dm route when a token + chat are given (its external reach).
      // Both go through the SAME human-only bindings/authz path (db.upsertCompanionBinding, keyed on
      // (session_id, channel)), so the Telegram write NEVER clobbers the in-app one.
      deps.db.upsertCompanionBinding({ sessionId, channel: IN_APP_CHANNEL, chatId: sessionId, scope: "dm" });
      if (botToken && allowedChatId) {
        deps.db.upsertCompanionBinding({ sessionId, channel, chatId: allowedChatId, scope: "dm" });
      }
      if (home) deps.db.setCompanionHome(sessionId, home);
      // card d3f9b4d2 Minor 1: a caller-supplied `home` need not match the binding(s) just written above
      // (e.g. a Telegram home on an in-app-only provision) — reconcile after every binding mutation, not
      // just DELETE/POST, so an unbound home is cleared rather than silently persisted dead.
      await reconcileCompanionBindingRoutes(deps.db, sessionId, deps.companion);
      // (d) arm the running companion — reconcile builds the gateway from the bindings above; the Telegram
      // adapter arms ONLY when a token exists (in-app-only ⇒ no external adapter). reconcile is best-effort
      // (never throws), so it never triggers rollback — only a durable write failure above does. Scoped to
      // THIS newly-provisioned session — no other live companion is touched.
      await deps.companion?.reconcile(sessionId);
      return reply.code(201).send(maskCompanionConfig(row, homeOf(sessionId), process.env));
    } catch (e) {
      // ROLLBACK: tear the spawned session down so no orphan session/config/binding survives a partial write.
      try { deps.db.deleteCompanionConfig(sessionId); } catch { /* nothing written / already gone */ }
      try { deps.sessions.stopSession(sessionId, "hard"); } catch { /* pty already gone */ }
      try { deps.db.deleteSession(sessionId); } catch { /* row already gone */ }
      // A just-cloned agent has no reason to survive a rolled-back provision either — the session it was
      // minted for is already gone (deleteSession above), so deleteAgentCore's live-session check is clear.
      if (clonedAgentId) { try { deleteAgentCore(deps.db, clonedAgentId); } catch { /* best-effort */ } }
      await deps.companion?.reconcile(sessionId); // return the live companion to whatever the DB now reflects (OFF), scoped to this session
      return reply.code(500).send({ error: `companion provision failed and was rolled back: ${(e as Error).message}` });
    }
  });

  // --- Companion PERSONA + SELF-AUTHORED SKILLS: the companion's "brain" (card follow-up to the epic).
  // HUMAN-ONLY loopback REST, INTENTIONALLY NO MCP path (of ANY router) — same trust posture as every other
  // writer in this companion section: a chat-reachable, injection-exposed companion agent must never read
  // or rewrite its own standing instructions, or curate its own skill library, through a path a human didn't
  // drive. Both resolve "the companion" by sessionId (mirroring /api/companion/config/:sessionId above).
  //
  // PROMPT: GET/PUT the agent's own editable `startupPrompt` — the `own` half composeAssistantStartupPrompt
  // (sessions/assistant-prompt.ts) layers UNDER the server-owned ASSISTANT_BASE_BRIEF. The brief itself (the
  // companion's identity + untrusted-input posture + chat_reply doctrine) is a CODE CONSTANT — never read
  // from the DB or accepted from a request body — so it stays read-only BY CONSTRUCTION; GET returns it
  // alongside the editable prompt purely so the UI can preview the full composed opening.
  //
  // SKILLS: read (list + single) + curate (delete) over the SAME isolated per-companion store the companion
  // authors over MCP (skills/companion-store.ts, <LOOM_HOME>/companion-skills/<sessionId>/). Authoring stays
  // the companion's own on-demand job (skill_author over MCP) — no human REST create/edit here, only review
  // + prune.
  type ResolvedCompanionAgent =
    | { ok: true; agent: Agent }
    | { ok: false; code: number; error: string };
  const resolveCompanionAgent = (sessionId: string): ResolvedCompanionAgent => {
    const session = deps.db.getSession(sessionId);
    if (!session) return { ok: false, code: 404, error: "session not found" };
    if (session.role !== "assistant") return { ok: false, code: 400, error: "not a companion (assistant-role) session" };
    const agent = deps.db.getAgent(session.agentId);
    if (!agent) return { ok: false, code: 404, error: "agent not found" };
    return { ok: true, agent };
  };
  app.get("/api/companion/prompt/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { sessionId, startupPrompt: r.agent.startupPrompt, baseBrief: ASSISTANT_BASE_BRIEF };
  });
  app.put("/api/companion/prompt/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const b = (req.body ?? {}) as { startupPrompt?: unknown };
    if (typeof b.startupPrompt !== "string" || b.startupPrompt.length > COMPANION_PROMPT_MAX) {
      return reply.code(400).send({ error: `startupPrompt must be a string of at most ${COMPANION_PROMPT_MAX} characters` });
    }
    // Advisory only (card 5338a86a) — never blocks the update; see agents/promptLint.ts.
    const warning = agentUpdatePromptWarning(deps.db, r.agent, { startupPrompt: b.startupPrompt });
    deps.db.updateAgent(r.agent.id, { startupPrompt: b.startupPrompt });
    return { sessionId, startupPrompt: b.startupPrompt, baseBrief: ASSISTANT_BASE_BRIEF, promptWarning: warning ?? undefined };
  });

  app.get("/api/companion/skills/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { skills: listCompanionSkills(sessionId) };
  });
  app.get("/api/companion/skills/:sessionId/:name", async (req, reply) => {
    const { sessionId, name } = req.params as { sessionId: string; name: string };
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const content = readCompanionSkill(sessionId, name);
    if (content == null) return reply.code(404).send({ error: `no skill "${name}"` });
    return { name, content };
  });
  app.delete("/api/companion/skills/:sessionId/:name", async (req, reply) => {
    const { sessionId, name } = req.params as { sessionId: string; name: string };
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const result = removeCompanionSkill(sessionId, name);
    if (!result.ok) return reply.code(404).send({ error: result.error });
    return { ok: true, skills: result.skills };
  });

  // MEMORY: read (list + single) + curate (delete) over the companion's OWN isolated MEMORY.md store
  // (skills/companion-memory-store.ts, <LOOM_HOME>/companion-memory/<sessionId>/) — the sibling of SKILLS
  // above, same posture: authoring stays the companion's own on-demand job (a future memory-MCP surface),
  // no human REST create/edit here, only review + prune.
  app.get("/api/companion/memory/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { memories: listCompanionMemories(sessionId) };
  });
  app.get("/api/companion/memory/:sessionId/:name", async (req, reply) => {
    const { sessionId, name } = req.params as { sessionId: string; name: string };
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const content = readCompanionMemory(sessionId, name);
    if (content == null) return reply.code(404).send({ error: `no memory "${name}"` });
    return { name, content };
  });
  app.delete("/api/companion/memory/:sessionId/:name", async (req, reply) => {
    const { sessionId, name } = req.params as { sessionId: string; name: string };
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const result = removeCompanionMemory(sessionId, name);
    if (!result.ok) return reply.code(404).send({ error: result.error });
    return { ok: true, memories: result.memories };
  });

  // REMINDERS: read (list) + curate (delete) over the companion's OWN `companion_reminders` rows
  // (Companion Memory & Reminders Design, Surface 2 s3 engine — companion/reminders.ts). Same posture as
  // MEMORY/SKILLS above: VIEW + PRUNE only, no human REST create/edit here — a reminder's own MCP
  // authoring tool (s4, a sibling card) is the only writer. DELETE needs no controller rearm: the watcher
  // re-reads `listEnabledCompanionReminders` fresh every tick (companion/reminders.ts `tick`), so a
  // deleted row is simply absent from the very next tick's query — nothing to re-arm.
  const companionReminderList = (sessionId: string) => deps.db.listCompanionRemindersForSession(sessionId).map((rem) => {
    let next: string | null = null;
    try { next = nextFireAt(rem.cron, new Date()); } catch { /* corrupt cron on the row — omit, don't 500 */ }
    return { id: rem.id, cron: rem.cron, prompt: rem.prompt, label: rem.label, enabled: rem.enabled, createdAt: rem.createdAt, nextFireAt: next };
  });
  app.get("/api/companion/reminders/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { reminders: companionReminderList(sessionId) };
  });
  app.delete("/api/companion/reminders/:sessionId/:reminderId", async (req, reply) => {
    const { sessionId, reminderId } = req.params as { sessionId: string; reminderId: string };
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const reminder = deps.db.getCompanionReminder(reminderId);
    if (!reminder || reminder.sessionId !== sessionId) return reply.code(404).send({ error: `no reminder "${reminderId}"` });
    deps.db.deleteCompanionReminder(reminderId);
    return { ok: true, reminders: companionReminderList(sessionId) };
  });

  // --- Companion CAPABILITY GRANTS (Companion Capability & Permission-Lever Framework §1/§2): the ONE
  // data model every opt-in Companion lever (session-status, decisions-relay, …) is gated on. HUMAN-ONLY
  // loopback REST — INTENTIONALLY NO MCP path (of ANY router) — an injection-exposed companion agent must
  // never widen its own capability.
  // @decision sha:30e21585 — ADD/upgrade needs a respawn (the companion PROCESS only fetches `tools/list`
  // once); REVOKE/downgrade is already live server-side with none needed. Never skip
  // `closeCompanionTrustWindow` on a grant write — a Tier-A warm window can otherwise outlive the change.
  //
  // Grants are keyed on the natural key (sessionId, capability, projectId) — POST/PUT both upsert; POST
  // additionally 201s a fresh grant while PUT 404s when there's nothing existing to update (so a client
  // can tell "created" from "must exist").
  const GRANT_CONFIG_MAX_BYTES = 4096;
  const isValidGrantMode = (v: unknown): v is "read" | "act" => v === "read" || v === "act";
  // Buffer.byteLength (UTF-8 bytes), NOT .length (UTF-16 code units) — a multibyte config (e.g. non-ASCII
  // text in a decision-class label) would otherwise slip past a code-unit count well under the real byte
  // bound, making "_BYTES" a lie for exactly the inputs where it matters most.
  const isValidGrantConfig = (v: unknown): v is Record<string, unknown> | undefined =>
    v === undefined || (typeof v === "object" && v !== null && !Array.isArray(v) && Buffer.byteLength(JSON.stringify(v), "utf8") <= GRANT_CONFIG_MAX_BYTES);
  // `attention-push`'s own config shape (Lead fork 4/5: {alertClasses:string[], digestMinutes?:number}) —
  // checked ON TOP of isValidGrantConfig's generic plain-object/byte-bound floor, only when
  // capability === "attention-push" (every other lever's config stays validated by the generic check
  // alone). Both fields are optional (an absent alertClasses means "nothing subscribed yet" — the watcher's
  // own no-op fast path, see attention-push.ts); when present each element/value must be well-formed.
  const isValidAttentionPushConfig = (v: Record<string, unknown> | undefined): v is Record<string, unknown> | undefined => {
    if (v === undefined) return true;
    if (v.alertClasses !== undefined) {
      if (!Array.isArray(v.alertClasses)) return false;
      if (!v.alertClasses.every((c) => typeof c === "string" && (ATTENTION_ALERT_CLASSES as readonly string[]).includes(c))) return false;
    }
    if (v.digestMinutes !== undefined) {
      if (typeof v.digestMinutes !== "number" || !Number.isFinite(v.digestMinutes) || v.digestMinutes < 0) return false;
    }
    return true;
  };
  // `decisions-relay`'s own config shape (card a8ddd6d2: `{decisionClasses:string[]}`) — checked ON TOP
  // of isValidGrantConfig's generic floor, only when capability === "decisions-relay". Absent is valid
  // (the lever's own conservative default: nothing in the allowlist ⇒ decision_resolve admits no class
  // until the owner explicitly opts one in — mirrors attention-push's absent-alertClasses default).
  const isValidDecisionsRelayConfig = (v: Record<string, unknown> | undefined): v is Record<string, unknown> | undefined => {
    if (v === undefined) return true;
    if (v.decisionClasses !== undefined) {
      if (!Array.isArray(v.decisionClasses)) return false;
      if (!v.decisionClasses.every((c) => typeof c === "string" && (DECISION_CLASSES as readonly string[]).includes(c))) return false;
    }
    return true;
  };
  // `media-out`'s own config shape (card 3a81b0f2: `{roots:string[]}`) — checked ON TOP of
  // isValidGrantConfig's generic floor, only when capability === "media-out". Absent is valid (the
  // lever's own conservative default: an empty/absent roots allowlist delivers NOTHING until the owner
  // explicitly configures at least one root — mirrors decisions-relay's absent-decisionClasses default).
  // Unlike decisionClasses/alertClasses there's no fixed vocabulary to check membership against — roots are
  // arbitrary absolute filesystem paths — so this only checks shape (an array of non-empty strings).
  const isValidMediaOutConfig = (v: Record<string, unknown> | undefined): v is Record<string, unknown> | undefined => {
    if (v === undefined) return true;
    if (v.roots !== undefined) {
      if (!Array.isArray(v.roots)) return false;
      if (!v.roots.every((r) => typeof r === "string" && r.trim().length > 0)) return false;
    }
    return true;
  };
  // `board-reach`'s own config shape (this card, Framework §4.5's Tier-A residual: `{authoredContent:
  // boolean}`) — checked ON TOP of isValidGrantConfig's generic floor, only when capability ===
  // "board-reach". Absent is valid (the lever's own fail-closed default: `authoredContent` OFF, so
  // board_create/board_update keep requiring a verbatim owner quote until the owner explicitly opts a
  // project in — mirrors decisions-relay's absent-decisionClasses / media-out's absent-roots default).
  const isValidBoardReachConfig = (v: Record<string, unknown> | undefined): v is Record<string, unknown> | undefined => {
    if (v === undefined) return true;
    if (v.authoredContent !== undefined && typeof v.authoredContent !== "boolean") return false;
    return true;
  };
  // `git-push`'s own config shape (card a3c3ade8: `{targets:("vault"|"repo")[], authoredContent:boolean}`)
  // — checked ON TOP of isValidGrantConfig's generic floor, only when capability === "git-push". Absent
  // `targets` is valid (the lever's own fail-closed default: no target allowed until the owner explicitly
  // opts one in — mirrors decisions-relay's absent-decisionClasses / media-out's absent-roots default).
  // `authoredContent` reuses board-reach's own boolean shape/semantics verbatim (owner sign-off, card
  // a3c3ade8): default false requires a verbatim owner quote for `git_commit`'s message.
  const isValidGitPushConfig = (v: Record<string, unknown> | undefined): v is Record<string, unknown> | undefined => {
    if (v === undefined) return true;
    if (v.targets !== undefined) {
      if (!Array.isArray(v.targets)) return false;
      if (!v.targets.every((t) => typeof t === "string" && (GIT_PUSH_TARGETS as readonly string[]).includes(t))) return false;
    }
    if (v.authoredContent !== undefined && typeof v.authoredContent !== "boolean") return false;
    return true;
  };
  // `friction` (Companion Trust Window, Framework Card 0, §4.7): `"session-trust" | "per-action"` — a
  // CROSS-CAPABILITY config key (unlike decisionClasses/roots above, which are one lever's own shape), so
  // it's checked on EVERY grant write regardless of `capability`, not gated to one slug. Absent is valid
  // (the lever's own default, DEFAULT_FRICTION_MODE — see capabilities.ts's resolveFrictionMode).
  const isValidFrictionConfig = (v: Record<string, unknown> | undefined): v is Record<string, unknown> | undefined => {
    if (v === undefined) return true;
    if (v.friction !== undefined && !(FRICTION_MODES as readonly string[]).includes(v.friction as string)) return false;
    return true;
  };
  const parseGrantBody = (body: unknown):
    | { ok: true; capability: string; projectId: string | null; mode?: "read" | "act"; config?: Record<string, unknown> }
    | { ok: false; code: number; error: string } => {
    const b = (body ?? {}) as { capability?: unknown; projectId?: unknown; mode?: unknown; config?: unknown };
    if (typeof b.capability !== "string" || !(COMPANION_CAPABILITY_SLUGS as readonly string[]).includes(b.capability)) {
      return { ok: false, code: 400, error: `capability is required and must be one of: ${COMPANION_CAPABILITY_SLUGS.join(", ")}` };
    }
    let projectId: string | null = null;
    if (b.projectId !== undefined && b.projectId !== null) {
      if (!isNonBlankStr(b.projectId)) return { ok: false, code: 400, error: "projectId must be a non-empty string, or omitted/null for the companion's own project" };
      if (!deps.db.getProject(b.projectId.trim())) return { ok: false, code: 404, error: `no project "${b.projectId}"` };
      projectId = b.projectId.trim();
    }
    if (b.mode !== undefined && !isValidGrantMode(b.mode)) return { ok: false, code: 400, error: "mode must be 'read' or 'act'" };
    // CR fix: `isValidGrantMode` only checks read|act — it never checked the mode against the TARGET
    // capability's own `supportsMode` (companion/capabilities.ts), so `mode:"act"` was silently accepted
    // on a read-only lever (session-status/vault-read/transcript-read) and `mode:"read"` on an act-only
    // lever (media-out/session-steer/session-spawn) — an inert grant the UI then shows as "granted." Only
    // checked when `mode` is EXPLICITLY given (an omitted mode falls back to the DB's own default/preserve
    // behavior, untouched by this fix).
    if (b.mode !== undefined) {
      const cap = COMPANION_CAPABILITIES.find((c) => c.slug === b.capability);
      if (cap && !cap.supportsMode.includes(b.mode)) {
        return {
          ok: false, code: 400,
          error: `capability "${b.capability}" does not support mode "${b.mode}" — it only supports: ${cap.supportsMode.join(", ")}`,
        };
      }
    }
    if (!isValidGrantConfig(b.config)) return { ok: false, code: 400, error: `config must be a plain JSON object of at most ${GRANT_CONFIG_MAX_BYTES} bytes` };
    if (b.capability === "attention-push" && !isValidAttentionPushConfig(b.config as Record<string, unknown> | undefined)) {
      return {
        ok: false, code: 400,
        error: `attention-push config.alertClasses must be an array drawn from: ${ATTENTION_ALERT_CLASSES.join(", ")}; ` +
          "config.digestMinutes (if set) must be a non-negative finite number",
      };
    }
    if (b.capability === "decisions-relay" && !isValidDecisionsRelayConfig(b.config as Record<string, unknown> | undefined)) {
      return {
        ok: false, code: 400,
        error: `decisions-relay config.decisionClasses must be an array drawn from: ${DECISION_CLASSES.join(", ")}`,
      };
    }
    if (b.capability === "media-out" && !isValidMediaOutConfig(b.config as Record<string, unknown> | undefined)) {
      return { ok: false, code: 400, error: "media-out config.roots must be an array of non-empty path strings" };
    }
    if (b.capability === "board-reach" && !isValidBoardReachConfig(b.config as Record<string, unknown> | undefined)) {
      return { ok: false, code: 400, error: "board-reach config.authoredContent must be a boolean" };
    }
    if (b.capability === "git-push" && !isValidGitPushConfig(b.config as Record<string, unknown> | undefined)) {
      return {
        ok: false, code: 400,
        error: `git-push config.targets must be an array drawn from: ${GIT_PUSH_TARGETS.join(", ")}; config.authoredContent (if set) must be a boolean`,
      };
    }
    if (!isValidFrictionConfig(b.config as Record<string, unknown> | undefined)) {
      return { ok: false, code: 400, error: `config.friction must be one of: ${FRICTION_MODES.join(", ")}` };
    }
    return { ok: true, capability: b.capability, projectId, mode: b.mode as "read" | "act" | undefined, config: b.config as Record<string, unknown> | undefined };
  };
  app.get("/api/companion/:sessionId/grants", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    // `liveProcessStartedAt` (ISO, or null if the companion has no live process) lets the web panel derive
    // the "restart to apply" state from SERVER truth rather than ephemeral client state: a grant created
    // AFTER the running process started isn't yet on its (respawn-fixed) tool surface — so it survives a
    // page reload. Null when not live ⇒ nothing to be stale against (a fresh spawn re-reads every grant).
    const started = deps.pty.liveStartedAt(sessionId);
    const grants = deps.db.listCompanionCapabilityGrantsForSession(sessionId);
    return {
      grants,
      liveProcessStartedAt: started === null ? null : new Date(started).toISOString(),
      // Grant-time co-grant advisories over the WHOLE grant set (owner decision 4c33a1bc) — computed
      // SERVER-side (single source of truth) so the panel can render a persistent risk banner that
      // survives a reload, not just the transient one on the POST/PUT that created the risky pair.
      warnings: computeCoGrantWarnings(grants),
    };
  });
  app.post("/api/companion/:sessionId/grants", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const parsed = parseGrantBody(req.body);
    if (!parsed.ok) return reply.code(parsed.code).send({ error: parsed.error });
    // It's an upsert (mirrors upsertCompanionBinding) — 201 only when this natural key is genuinely NEW,
    // 200 when POST is updating an existing (capability, projectId) grant, so a client can tell "created"
    // from "already existed, now updated" instead of every POST reading as a fresh creation.
    const existedBefore = !!deps.db.getCompanionCapabilityGrant(sessionId, parsed.capability, parsed.projectId);
    const grant = deps.db.upsertCompanionCapabilityGrant({ sessionId, capability: parsed.capability, projectId: parsed.projectId, mode: parsed.mode, config: parsed.config });
    // Live re-arm (best-effort — see reconcile()'s own error-swallowing): today only attention-push has a
    // WATCHER that reconcile() can arm/disarm without a respawn (every other lever's MCP tool surface is
    // fixed at OS-process-start, per this route's own header comment) — a no-op for those, cheap either way.
    await deps.companion?.reconcile(sessionId);
    // CR fix: POST is the SAME upsert PUT is (it can flip an EXISTING grant's mode act→read too — see
    // "201 only when genuinely NEW" above), so it carries the identical stale-warm-window risk as PUT's
    // own downgrade path below. Close every trust window this session holds (Framework Card 0) — cheap,
    // and the correct direction regardless: a grant write is the owner re-asserting/changing trust, so
    // any pre-existing warm low-friction window should never silently carry over unchanged. Optional-
    // chained like every other `closeCompanionTrustWindow` call site (binding-unbind, config-teardown) —
    // several existing gateway tests construct a minimal `orchMcp` stub that predates this method.
    deps.orchMcp.closeCompanionTrustWindow?.(sessionId);
    // Attach the grant-time co-grant advisories for the resulting WHOLE grant set (owner decision
    // 4c33a1bc) — the immediate at-grant-time signal, computed from the same server-side risk model the
    // GET uses. Additive: the grant row's own fields are unchanged, so existing clients keep working.
    const warnings = computeCoGrantWarnings(deps.db.listCompanionCapabilityGrantsForSession(sessionId));
    return reply.code(existedBefore ? 200 : 201).send({ ...grant, warnings });
  });
  app.put("/api/companion/:sessionId/grants", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const parsed = parseGrantBody(req.body);
    if (!parsed.ok) return reply.code(parsed.code).send({ error: parsed.error });
    const existing = deps.db.getCompanionCapabilityGrant(sessionId, parsed.capability, parsed.projectId);
    if (!existing) return reply.code(404).send({ error: "no existing grant for that (capability, projectId) — POST to create one" });
    const grant = deps.db.upsertCompanionCapabilityGrant({ sessionId, capability: parsed.capability, projectId: parsed.projectId, mode: parsed.mode, config: parsed.config });
    await deps.companion?.reconcile(sessionId); // live re-arm — see the POST handler's comment above
    // CR fix (Companion Trust Window, Framework Card 0): an act→read downgrade here must not leave a
    // pre-existing warm trust window standing — see the POST handler's own comment above for the full
    // rationale (this PUT shares the identical upsert + risk).
    deps.orchMcp.closeCompanionTrustWindow?.(sessionId);
    // Co-grant advisories for the resulting whole grant set — same server-side risk model as POST/GET.
    const warnings = computeCoGrantWarnings(deps.db.listCompanionCapabilityGrantsForSession(sessionId));
    return { ...grant, warnings };
  });
  app.delete("/api/companion/:sessionId/grants", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const q = (req.query ?? {}) as { capability?: unknown; projectId?: unknown };
    if (typeof q.capability !== "string" || !(COMPANION_CAPABILITY_SLUGS as readonly string[]).includes(q.capability)) {
      return reply.code(400).send({ error: `capability query param is required and must be one of: ${COMPANION_CAPABILITY_SLUGS.join(", ")}` });
    }
    const projectId = isNonBlankStr(q.projectId) ? q.projectId.trim() : null;
    deps.db.deleteCompanionCapabilityGrant(sessionId, q.capability, projectId);
    await deps.companion?.reconcile(sessionId); // live disarm — see the POST handler's comment above
    // CR fix (Companion Trust Window, Framework Card 0): a full revoke must not leave a pre-existing warm
    // trust window standing either — see the POST handler's own comment above for the full rationale.
    deps.orchMcp.closeCompanionTrustWindow?.(sessionId);
    return { ok: true, grants: deps.db.listCompanionCapabilityGrantsForSession(sessionId) };
  });

  // Companion CONVERSATION-PRESERVING RESPAWN (Framework §6). HUMAN-ONLY loopback REST, INTENTIONALLY NO
  // MCP path (same trust posture as every other companion writer above) — an injection-exposed companion
  // agent must never trigger its OWN respawn; the owner alone picks WHEN (never auto-fired from a grant
  // write above). LOAD-BEARING: CompanionController.upgrade serializes on the SAME reconcile chain as every
  // other companion lifecycle op, so it can't interleave with a concurrent teardown/start of this session —
  // the exit event the respawn itself triggers must not leave the companion's gateway/heartbeat/reminders/
  // chat_reply torn down once the fresh pty comes back (see onSessionExit's stale-exit guard).
  // @decision d88163b7 — the stop-old/resume-new mechanism, the availability-gap message preservation, and
  // the busy-wait/drain-hold CR fix are recorded there (sourced from sessions/service.ts); this route's own
  // comment restated the same facts and added nothing new, so nothing here extends that record.
  app.post("/api/companion/:sessionId/upgrade", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    if (!deps.companion) return reply.code(503).send({ error: "companion runtime is not available on this daemon" });
    const result = await deps.companion.upgrade(sessionId);
    if (!result.ok) return reply.code(409).send({ error: result.error });
    return { sessionId, session: result.session };
  });

  // Recycle onto a FRESH engine session (card 79e030d9): human-only loopback REST, no MCP path (an injection-
  // exposed companion must never trigger its own context wipe). Serialized on the controller chain.
  app.post("/api/companion/:sessionId/recycle", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    if (!deps.companion) return reply.code(503).send({ error: "companion runtime is not available on this daemon" });
    const result = await deps.companion.recycle(sessionId);
    if (!result.ok) return reply.code(409).send({ error: result.error });
    return { sessionId, session: result.session };
  });

  // --- Companion CHAT HISTORY (bug 0f01f234 — the "reload loses the whole conversation" fix; UNIFIED
  // CROSS-CHANNEL CHAT, card 7d63e200; CONVERSATION HISTORY, card 85f62475): a READ-ONLY view over the
  // durable `companion_messages` rows the inbound/outbound record hooks write (controller.ts / in-app.ts /
  // chat-gateway.ts). Same posture as MEMORY/SKILLS/REMINDERS above (VIEW only). Returns the session's
  // CURRENT (open) conversation's rows only — a "/new" boundary is respected, so a browser reload never
  // resurfaces a conversation the owner already archived; see GET /api/companion/conversations/:sessionId
  // below to browse archived ones. Every channel's rows for that conversation, chronological — so the
  // owner's Telegram conversation (their messages + the companion's replies, including voice-note
  // transcripts) renders alongside the in-app history as ONE merged stream; each row still carries its own
  // `channel` (+ `viaVoice`) for the web panel's per-bubble provenance badge / mic indicator. The web
  // cockpit's CompanionChat panel calls this ONCE on mount (load-then-connect), THEN opens the live WS —
  // see companionChat.ts.
  app.get("/api/companion/messages/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { messages: deps.db.listCurrentCompanionMessages(sessionId) };
  });

  // --- Companion CONVERSATION HISTORY (card 85f62475): browse the session's ARCHIVED conversations — every
  // "/new"/"/reset" closes the current conversation (retained, never deleted, up to the retention cap in
  // db.ts) and opens a fresh one. READ-ONLY, same posture as the routes above — no MCP path, human-only
  // loopback REST.
  app.get("/api/companion/conversations/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { conversations: deps.db.listCompanionConversations(sessionId) };
  });
  // Fetch ONE conversation's full unified message list (every channel, chronological) — the history list's
  // drill-down. 404s when `seq` isn't a valid integer or names a conversation the session never had (checked
  // via listCompanionConversations rather than trusting an empty listCompanionMessagesForConversation result,
  // which is also empty for a conversation that legitimately has zero messages).
  app.get("/api/companion/conversations/:sessionId/:seq", async (req, reply) => {
    const { sessionId, seq: seqParam } = req.params as { sessionId: string; seq: string };
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const seq = Number(seqParam);
    if (!Number.isInteger(seq)) return reply.code(400).send({ error: "seq must be an integer" });
    const conversation = deps.db.listCompanionConversations(sessionId).find((c) => c.seq === seq);
    if (!conversation) return reply.code(404).send({ error: "conversation not found" });
    return {
      conversation: { seq: conversation.seq, startedAt: conversation.startedAt, endedAt: conversation.endedAt },
      messages: deps.db.listCompanionMessagesForConversation(sessionId, seq),
    };
  });

  // --- Companion VOICE PREFERENCES (Companion Voice epic, VOICE-P1 foundation): a READ-ONLY view over the
  // per-route `companion_voice_prefs` rows the "/lang"/"/voice" slash-command router writes (commands.ts →
  // voice-prefs.ts). Same posture as MEMORY/SKILLS/REMINDERS above: VIEW only, no human REST write here —
  // the ONLY writer is the already-authorized inbound slash-command path, never a human-supplied body (a
  // human REST write would let anyone bypass the per-route authz the command router enforces).
  app.get("/api/companion/voice-prefs/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { prefs: deps.db.listCompanionVoicePrefsForSession(sessionId) };
  });

  // --- Companion RESTRICTED TOOLS (blast-radius control): the owner's own choice for ONE Companion, by
  // sessionId, written to its session row (what every resume reads) and remembered so a re-pin keeps it.
  // HUMAN-ONLY loopback REST, INTENTIONALLY NO MCP path: a chat-reachable, injection-exposed companion must
  // never widen its own tool surface.
  // A write has NO live effect until the session is next started: `--disallowedTools` is fixed at spawn. The
  // web UI says so and asks before it restarts.
  const companionRestriction = (sessionId: string): CompanionRestrictedTools => {
    const session = deps.db.getSession(sessionId)!;
    return {
      sessionId, restrictedTools: session.restrictedTools ?? false, ...deps.db.getRestrictedChoice(sessionId),
      profileRestrictedTools: deps.db.getAgentProfileRestriction(session.agentId), codex: session.harness === "codex",
      profileMissing: deps.db.isAgentProfileMissing(session.agentId),
    };
  };
  app.get("/api/companion/restricted-tools/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return companionRestriction(sessionId);
  });
  app.put("/api/companion/restricted-tools/:sessionId", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const b = (req.body ?? {}) as { restrictedTools?: unknown; answersQuestion?: unknown };
    // null = drop the owner's choice and follow the profile.
    if (typeof b.restrictedTools !== "boolean" && b.restrictedTools !== null) {
      return reply.code(400).send({ error: "restrictedTools must be a boolean or null" });
    }
    // An answer from a page that still shows a question which has ended must not change anything. Nothing is
    // awaited between this read and the write. A caller that does not send the field is not checked.
    if (b.answersQuestion === true && deps.db.getRestrictedChoice(sessionId).choice !== "ask") {
      return reply.code(409).send({ error: "That question is no longer open, so nothing was changed." });
    }
    const session = deps.db.getSession(sessionId)!;
    // @decision f1338ba2 — following a profile that is gone keeps what the row holds; it never lifts it.
    const restricted = b.restrictedTools ?? (deps.db.isAgentProfileMissing(session.agentId)
      ? session.restrictedTools === true : deps.db.getAgentProfileRestriction(session.agentId) === true);
    // Card b94fcb72: codex ignores restrictedTools (no per-native-tool disallow lever), so a codex-pinned row
    // flagged true would resume UNrestricted while reading as restricted. Refuse it; turning it OFF stays allowed.
    if (restricted && session.harness === "codex") {
      return reply.code(409).send({ error: CODEX_RESTRICTED_TOOLS_REASON });
    }
    const choice = b.restrictedTools === null ? null : b.restrictedTools ? "on" : "off";
    deps.db.setCompanionRestriction(sessionId, choice, restricted);
    return companionRestriction(sessionId);
  });

  // --- Companion "LEAD MODE" (Option B, no guardrails — owner decision `b5c606aa`, 2026-07-20): the
  // human-only REST toggle for `sessions.companion_lead_mode`. UNLIKE restrictedTools above, this is read
  // LIVE by `resolveCompanionGrant` on every call (mirrors `vaultWrite`'s live-per-request posture, not
  // `restrictedTools`'s spawn-pinned one) — so a write here takes effect on the companion's very NEXT tool
  // call, no restart needed. HUMAN-ONLY loopback REST, INTENTIONALLY NO MCP path (same trust posture as
  // every other companion capability writer in this file): an injection-exposed Companion must never
  // widen its own scope. Resolves the SPECIFIC companion by sessionId (mirrors resolveCompanionAgent
  // above), never "the first assistant-role session".
  app.get("/api/companion/:sessionId/lead-mode", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { sessionId, leadMode: isCompanionLeadModeEnabled(deps.db, sessionId) };
  });
  app.put("/api/companion/:sessionId/lead-mode", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const b = (req.body ?? {}) as { leadMode?: unknown };
    if (typeof b.leadMode !== "boolean") {
      return reply.code(400).send({ error: "leadMode must be a boolean" });
    }
    deps.db.setCompanionLeadMode(sessionId, b.leadMode);
    return { sessionId, leadMode: b.leadMode };
  });

  // --- Companion AUTO-RECYCLE opt-in (card 1837a542): the owner's per-Companion switch for "recycle me onto a
  // fresh engine session by yourself when my context is exhausted". HUMAN-ONLY loopback REST (Tier 0, same as
  // the lead-mode writer above), INTENTIONALLY NO MCP path: an injection-exposed Companion must never arm the
  // wipe of its own context or the closing of its own trust window. Default OFF; the current value rides the
  // masked config read (`autoRecycleOnExhaustion`), so there is no GET here.
  app.put("/api/companion/:sessionId/auto-recycle", async (req, reply) => {
    const sessionId = (req.params as { sessionId: string }).sessionId;
    const r = resolveCompanionAgent(sessionId);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    const b = (req.body ?? {}) as { autoRecycleOnExhaustion?: unknown };
    if (typeof b.autoRecycleOnExhaustion !== "boolean") {
      return reply.code(400).send({ error: "autoRecycleOnExhaustion must be a boolean" });
    }
    if (!deps.db.setCompanionAutoRecycle(sessionId, b.autoRecycleOnExhaustion)) {
      return reply.code(409).send({ error: "this companion has no run config yet — configure it first, then set auto-recycle" });
    }
    return { sessionId, autoRecycleOnExhaustion: b.autoRecycleOnExhaustion };
  });

  // --- Owner-controlled encrypted credential store (agent-tooling epic, P1 foundation). HUMAN-ONLY
  // loopback REST, INTENTIONALLY NO MCP path (of ANY router): an agent in an ordinary project session must
  // never create, list, or read a connection's secret (same trust posture as the companion/vault/git
  // human-only writers). Reads are ALWAYS metadata only (name/host/authScheme/createdAt) — the secret is
  // encrypted at rest (envelope helper) and this layer never returns it. Validation (length bounds +
  // authScheme enum) is OWNED by `connections/store.ts` (createConnection throws a descriptive Error on
  // invalid input) — this handler only narrows the body's TYPE (so a non-string can't reach the store),
  // then maps the store's thrown validation error to a 400. See that module's doc for why the invariant
  // must not live only here. ---
  // Card f2abce7e: an optional `projectId` on the body scopes the new connection to that ONE project
  // (usable only by its own sessions — see `connections/store.ts` `isConnectionUsableByProject`); omitted
  // (or explicit `null`) creates a GLOBAL connection, byte-identical to every pre-f2abce7e create. Rejects
  // an unknown project id up front (404-style 400) rather than silently creating an unreachable orphan scope.
  const resolveScopeProjectId = (b: Record<string, unknown>, reply: FastifyReply): { ok: true; projectId: string | null } | { ok: false } => {
    if (b.projectId === undefined || b.projectId === null) return { ok: true, projectId: null };
    if (typeof b.projectId !== "string" || !deps.db.getProject(b.projectId)) {
      reply.code(400).send({ error: "projectId, when given, must be an existing project's id" });
      return { ok: false };
    }
    return { ok: true, projectId: b.projectId };
  };
  app.get("/api/connections", async () => {
    // Fold in the auto-provisioned flag (credential auto-provisioning v1, cards 193de09e/12dc7fc9): a
    // connection reads `autoProvisioned` when any Question's provisionConnectionId points at it. Display
    // hint only — the base metadata is byte-identical otherwise.
    const autoIds = new Set(deps.db.listAutoProvisionedConnectionIds());
    return listConnections(deps.db).map((c) => ({ ...c, autoProvisioned: autoIds.has(c.id) }));
  });
  // --- Settings → Secret key (card 6ad95cfe). HUMAN-ONLY loopback REST, NOT an MCP tool (no router
  // registers either route) — the same posture as Disk Reclaim's `POST /api/worktrees/reclaim-node-modules`.
  // GET lists sealed rows by name with a DERIVED `reenter` flag; never ciphertext, never a resolved path.
  // POST /fresh is a non-GET /api write, so the loopback bearer guard covers it, and it is Tier 0 (absent
  // from trust-tier.ts's allowlists). It re-checks the typed phrase, creates a key ONLY when none exists,
  // and deletes nothing. The GET also raises/clears the missing-key episode (card 832463ae, the shell
  // banner's `missingSince`): idempotent health bookkeeping in app_meta, so it is safe on a read route.
  app.get("/api/secret-key", async () => readSecretKeyStatus(deps.db));
  app.post("/api/secret-key/fresh", async (req, reply) => {
    const b = (req.body ?? {}) as { confirm?: unknown };
    const r = startFreshKey(deps.db, b.confirm);
    if (r.ok) return reply.code(200).send(r.status);
    return reply.code(r.code === "CONFIRM_MISMATCH" ? 400 : 409).send({ error: r.error, code: r.code });
  });
  app.post("/api/connections", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.name !== "string" || typeof b.host !== "string" || typeof b.secret !== "string") {
      return reply.code(400).send({ error: "name, host, and secret must be strings" });
    }
    if (b.authScheme !== "api-key" && b.authScheme !== "bearer") {
      return reply.code(400).send({ error: "authScheme must be 'api-key' or 'bearer'" });
    }
    const scope = resolveScopeProjectId(b, reply);
    if (!scope.ok) return;
    try {
      // `allowPlainHttp` (card 1d882a8c) is validated inside createConnection (must be a boolean). This route is
      // Tier 0 (loopback only — absent from the trust-tier allowlists), so a remote/gateway-token caller never reaches it.
      const created = createConnection(deps.db, { name: b.name, host: b.host, authScheme: b.authScheme, secret: b.secret, projectId: scope.projectId, allowPlainHttp: b.allowPlainHttp as boolean | undefined, apiKeyHeader: b.apiKeyHeader as string | null | undefined });
      return reply.code(201).send(created);
    } catch (err) {
      if (sendSecretKeyRefusal(reply, err)) return;
      if (err instanceof ConnectionInputError) return reply.code(err.status).send({ error: err.message });
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  // ---- Card 0e742b2a: SSH compute hosts. HUMAN-only REST (Tier 0 — absent from every trust-tier allowlist, so loopback only);
  // the Platform Lead's tools reuse the SAME hosts/store.ts functions, so the rules cannot diverge. A host's key never appears in
  // a response: create returns the daemon-generated PUBLIC line only (an existing private key may be supplied here, by the UI).
  const sendHostError = (reply: FastifyReply, err: unknown) => {
    if (sendSecretKeyRefusal(reply, err)) return reply;
    if (err instanceof HostInputError) return reply.code(err.status).send({ error: err.message });
    return reply.code(400).send({ error: (err as Error).message });
  };
  app.get("/api/hosts", async () => listHosts(deps.db));
  app.post("/api/hosts/probe-key", async (req, reply) => {
    const b = (req.body ?? {}) as { address?: unknown; port?: unknown };
    const v = validateSshHost(b.address);
    if (!v.ok) return reply.code(400).send({ error: v.error });
    const port = b.port === undefined ? 22 : b.port;
    if (typeof port !== "number") return reply.code(400).send({ error: "port must be a number" });
    const r = await fetchHostKeyFingerprint(b.address as string, port);
    return r.ok ? { fingerprint: r.fingerprint } : reply.code(502).send({ error: r.error });
  });
  app.post("/api/hosts", async (req, reply) => {
    try { return reply.code(201).send(createHost(deps.db, (req.body ?? {}) as CreateHostInput)); } catch (err) { return sendHostError(reply, err); }
  });
  app.patch("/api/hosts/:id", async (req, reply) => {
    try { return updateHost(deps.db, (req.params as { id: string }).id, (req.body ?? {}) as HostInput); } catch (err) { return sendHostError(reply, err); }
  });
  app.delete("/api/hosts/:id", async (req, reply) => {
    try { removeHost(deps.db, (req.params as { id: string }).id); return { ok: true }; } catch (err) { return sendHostError(reply, err); }
  });
  app.post("/api/hosts/:id/doctor", async (req, reply) => {
    const h = deps.db.getComputeHost((req.params as { id: string }).id);
    if (!h) return reply.code(404).send({ error: "unknown host" });
    return runDoctor(deps.db, h);
  });
  // Cluster card 2: named jobs on a host. HUMAN-only REST like the rest of /api/hosts (Tier 0); the Lead's host_job_* tools call the same hosts/jobs.ts functions.
  app.get("/api/hosts/:id/jobs", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    return deps.db.getComputeHost(id) ? deps.db.listHostJobs(id) : reply.code(404).send({ error: "unknown host" });
  });
  app.put("/api/hosts/:id/jobs", async (req, reply) => {
    try { return defineJob(deps.db, (req.params as { id: string }).id, (req.body ?? {}) as JobInput); } catch (err) { return sendHostError(reply, err); }
  });
  app.delete("/api/hosts/:id/jobs/:name", async (req, reply) => {
    const p = req.params as { id: string; name: string };
    try { removeJob(deps.db, p.id, p.name); return { ok: true }; } catch (err) { return sendHostError(reply, err); }
  });
  app.get("/api/projects/:id/hosts", async (req) => deps.db.listProjectHostSettings((req.params as { id: string }).id));
  app.put("/api/projects/:id/hosts", async (req, reply) => {
    const b = (req.body ?? {}) as { hostId?: unknown; role?: unknown; enabled?: unknown; required?: unknown };
    if (typeof b.hostId !== "string" || typeof b.enabled !== "boolean") return reply.code(400).send({ error: "hostId (string) and enabled (boolean) are required" });
    try { return setProjectHost(deps.db, (req.params as { id: string }).id, b.hostId, b.role as HostRole, b.enabled, b.required === true); } catch (err) { return sendHostError(reply, err); }
  });
  app.delete("/api/connections/:id", async (req) => {
    deleteConnection(deps.db, (req.params as { id: string }).id);
    return { ok: true };
  });

  // Owner edit of an existing connection (card 923dfc9d). HUMAN-only REST — no MCP path. The secret is
  // write-only (absent/blank = unchanged, never echoed); the audit event carries field NAMES and
  // `secretRotated` only. A change is read at the NEXT use (next authenticated_request/ssh_exec call; next
  // spawn for codexProvider/capability env), never inside an already-built spawn environment.
  const sendConnectionEditError = (reply: FastifyReply, err: unknown) => {
    if (sendSecretKeyRefusal(reply, err)) return reply;
    if (err instanceof ConnectionInputError) return reply.code(err.status).send({ error: err.message });
    return sendSshConnectionError(reply, err, "update");
  };
  const auditConnectionUpdated = (connectionId: string, r: { changedFields: string[]; secretRotated: boolean }) => {
    if (r.changedFields.length === 0 && !r.secretRotated) return;
    deps.db.appendEvent({
      id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "connection_updated",
      detail: { connectionId, fields: r.changedFields, secretRotated: r.secretRotated },
    });
  };
  app.patch("/api/connections/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      // ONE transaction: the UPDATE and its audit row commit together, so a saved credential change always
      // has its event and an event failure saves nothing.
      const result = deps.db.runInTransaction(() => {
        const r = updateConnection(deps.db, id, b);
        auditConnectionUpdated(id, r);
        return r;
      });
      return reply.code(200).send({ ...result.metadata, autoProvisioned: deps.db.listAutoProvisionedConnectionIds().includes(id) });
    } catch (err) {
      return sendConnectionEditError(reply, err);
    }
  });

  // --- SSH connections (design record a3d5c7f4) — a DEDICATED route (not the generic POST /api/connections
  // above), same precedent as the oauth2 route below: the field shape (port/user/privateKey/passphrase/
  // hostKeyFingerprint/readOnly/shellSyntax/commandAllowlist/riskyCommandPatterns) is structurally different from
  // api-key/bearer's single opaque `secret`. Human-only loopback, same trust posture as every connection
  // write — no MCP path. The private key never appears in this route's response (createSshConnection
  // returns ConnectionMetadata only). ---
  // A caller-correctable input error -> 400 with its fixed text; anything else (envelope key-file fs errors
  // naming the secret-key path, sqlite faults) is a server fault -> fixed 500. Only the error's NAME is
  // logged server-side — never its message (which can carry a path) and never any request/key material.
  const sendSshConnectionError = (reply: FastifyReply, err: unknown, op: "create" | "update") => {
    if (sendSecretKeyRefusal(reply, err)) return reply;
    if (err instanceof SshConnectionInputError) return reply.code(400).send({ error: err.message });
    if (err instanceof ConnectionInputError) return reply.code(err.status).send({ error: err.message });
    console.error(`[gateway] ssh connection ${op} failed (server fault): ${err instanceof Error ? err.name : typeof err}`);
    return reply.code(500).send({ error: "could not save the connection" });
  };
  app.post("/api/connections/ssh", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.name !== "string" || typeof b.host !== "string" || typeof b.user !== "string" || typeof b.privateKey !== "string" || typeof b.hostKeyFingerprint !== "string") {
      return reply.code(400).send({ error: "name, host, user, privateKey, and hostKeyFingerprint must be strings" });
    }
    const scope = resolveScopeProjectId(b, reply);
    if (!scope.ok) return;
    try {
      const created = createSshConnection(deps.db, {
        name: b.name, host: b.host, port: b.port as number | undefined, user: b.user,
        privateKey: b.privateKey, passphrase: b.passphrase as string | undefined,
        hostKeyFingerprint: b.hostKeyFingerprint, readOnly: b.readOnly as boolean | undefined,
        shellSyntax: b.shellSyntax as boolean | undefined,
        commandAllowlist: b.commandAllowlist as never, riskyCommandPatterns: b.riskyCommandPatterns as never,
        projectId: scope.projectId,
      });
      return reply.code(201).send(created);
    } catch (err) {
      return sendSshConnectionError(reply, err, "create");
    }
  });

  // Card b5565d4c: the Connections form's human-clicked "fetch & show fingerprint" — a thin wrapper over
  // connections/ssh.ts's existing `fetchHostKeyFingerprint` probe (it never authenticates and never pins).
  // It only DISPLAYS: nothing is stored here, and the form pins the value only after an explicit owner
  // confirm, then sends it through POST /api/connections/ssh like a pasted one (no silent TOFU).
  // Human-only loopback, no MCP path, same as every route in this section.
  app.post("/api/connections/ssh/fingerprint", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    // The SAME host check the create path runs (validateSshConnectionInput), so the two can't drift.
    const hostCheck = validateSshHost(b.host);
    if (!hostCheck.ok) return reply.code(400).send({ error: hostCheck.error });
    const host = (b.host as string).trim();
    const port = b.port === undefined ? 22 : b.port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      return reply.code(400).send({ error: "port must be an integer between 1 and 65535" });
    }
    const result = await fetchHostKeyFingerprint(host, port);
    if (!result.ok) return reply.code(502).send({ error: result.error });
    return { fingerprint: result.fingerprint };
  });

  // Update an EXISTING ssh connection (card 923dfc9d: name/host/port/user/key/pin plus the usage config).
  // A field omitted from the body keeps its stored value; a blank privateKey is "unchanged" (write-only);
  // a host or port change REQUIRES a new hostKeyFingerprint in the same request (see updateSshConnection).
  app.put("/api/connections/:id/ssh", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = deps.db.runInTransaction(() => {
        const before = deps.db.getConnection(id);
        const r = updateSshConnection(deps.db, id, {
          name: b.name as string | undefined, host: b.host as string | undefined, port: b.port as number | undefined,
          user: b.user as string | undefined, privateKey: b.privateKey as string | undefined,
          passphrase: b.passphrase as string | undefined, hostKeyFingerprint: b.hostKeyFingerprint as string | undefined,
          readOnly: b.readOnly as boolean | undefined,
          shellSyntax: b.shellSyntax as boolean | undefined,
          commandAllowlist: b.commandAllowlist as never,
          riskyCommandPatterns: b.riskyCommandPatterns as never,
        });
        auditConnectionUpdated(id, r);
        // A manual pin edit at an UNCHANGED address is the owner's own re-pin path: it has NO live re-check
        // (the owner may be pasting a fingerprint obtained out of band), so it is audited as a re-pin too.
        // A host/port change is a new pin for a new address, not a re-pin, and files no such event.
        if (r.changedFields.includes("hostKeyFingerprint") && !r.changedFields.includes("host") && !r.changedFields.includes("port")) {
          deps.db.appendEvent({
            id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "ssh_host_key_repinned",
            detail: { connectionId: id, previousFingerprint: before?.sshHostKeyFingerprint ?? null, fingerprint: r.metadata.hostKeyFingerprint ?? null, via: "manual-edit" },
          });
        }
        return r;
      });
      return reply.code(200).send(result.metadata);
    } catch (err) {
      return sendConnectionEditError(reply, err);
    }
  });

  // --- Mail connections (card 20eee6b2): SMTP submission + the IMAP leg that appends a Sent/Drafts copy.
  // A DEDICATED route like ssh/oauth2 (the field set is structurally different from api-key's single secret).
  // Human-only loopback, no MCP path; the password is write-only and never appears in any response, event or log.
  const sendMailConnectionError = (reply: FastifyReply, err: unknown, op: "create" | "update") => {
    if (sendSecretKeyRefusal(reply, err)) return reply;
    if (err instanceof MailConnectionInputError) return reply.code(400).send({ error: err.message });
    if (err instanceof ConnectionInputError) return reply.code(err.status).send({ error: err.message });
    console.error(`[gateway] mail connection ${op} failed (server fault): ${err instanceof Error ? err.name : typeof err}`);
    return reply.code(500).send({ error: "could not save the connection" });
  };
  app.post("/api/connections/mail", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.name !== "string" || typeof b.host !== "string" || typeof b.password !== "string") {
      return reply.code(400).send({ error: "name, host, and password must be strings" });
    }
    const scope = resolveScopeProjectId(b, reply);
    if (!scope.ok) return;
    try {
      const created = createMailConnection(deps.db, {
        name: b.name, host: b.host, password: b.password, projectId: scope.projectId,
        smtpPort: b.smtpPort, smtpSecurity: b.smtpSecurity, imapHost: b.imapHost, imapPort: b.imapPort, user: b.user,
        fromAddress: b.fromAddress, fromName: b.fromName, credential: b.credential, saveSentCopy: b.saveSentCopy,
        sentFolder: b.sentFolder, draftsFolder: b.draftsFolder,
      });
      return reply.code(201).send(created);
    } catch (err) {
      return sendMailConnectionError(reply, err, "create");
    }
  });
  app.put("/api/connections/:id/mail", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = deps.db.runInTransaction(() => {
        const r = updateMailConnection(deps.db, id, b);
        auditConnectionUpdated(id, r);
        return r;
      });
      return reply.code(200).send(result.metadata);
    } catch (err) {
      return sendMailConnectionError(reply, err, "update");
    }
  });

  // Card 7b812c18: HUMAN-ONLY re-pin of an ssh connection's host key after a host-key mismatch. No MCP tool
  // anywhere; default-deny Tier 0 (loopback), like every route in this section. Body {fingerprint,
  // previousFingerprint}: it re-pins ONLY to the exact fingerprint the mismatch reported, and only if the
  // pin it replaces is still current (409 otherwise) AND the host presents that same key right now (409
  // otherwise) — never an "accept whatever it presents next" switch. Audited as `ssh_host_key_repinned`.
  app.post("/api/connections/:id/ssh/repin-host-key", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const row = deps.db.getConnection(id);
    if (!row || row.authScheme !== "ssh") return reply.code(404).send({ error: "no ssh connection with that id" });
    if (typeof b.fingerprint !== "string" || typeof b.previousFingerprint !== "string") {
      return reply.code(400).send({ error: "fingerprint and previousFingerprint must be strings" });
    }
    // Validate + stale-check BEFORE dialing the host (a dry CAS read; the write below re-checks atomically).
    if (b.previousFingerprint.trim() !== row.sshHostKeyFingerprint) {
      return reply.code(409).send({ error: "the pinned host key changed since this mismatch was read — re-check the connection and try again" });
    }
    if (!SSH_HOST_KEY_FINGERPRINT_RE.test(b.fingerprint.trim())) {
      return reply.code(400).send({ error: 'fingerprint must match "SHA256:<43-char base64 digest>"' });
    }
    // Captured BEFORE the probe: the live key is verified at exactly this address, and the store re-checks
    // inside the write transaction that the row still points there (an edit landing mid-probe -> 409).
    const probedHost = row.host;
    const probedPort = row.sshPort ?? 22;
    const live = await fetchHostKeyFingerprint(probedHost, probedPort);
    if (!live.ok) return reply.code(502).send({ error: "could not read the host's key to confirm the re-pin" });
    if (live.fingerprint !== b.fingerprint.trim()) {
      return reply.code(409).send({ error: "the host no longer presents that fingerprint — nothing was re-pinned; re-check the mismatch" });
    }
    try {
      const result = deps.db.runInTransaction(() => {
        const r = repinSshHostKey(deps.db, id, { fingerprint: b.fingerprint, previousFingerprint: b.previousFingerprint, host: probedHost, port: probedPort });
        if (r.changed) {
          deps.db.appendEvent({
            id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "ssh_host_key_repinned",
            detail: { connectionId: id, previousFingerprint: r.previousFingerprint, fingerprint: r.fingerprint, via: "live-repin" },
          });
        }
        return r;
      });
      return reply.code(200).send(result.metadata);
    } catch (err) {
      return sendConnectionEditError(reply, err);
    }
  });

  // Card 1e8e9b1e (SonarQube connection preset, DoD-1): a live pre-save probe, never persisting anything —
  // the SonarQube preset's "Create connection" flow calls this FIRST and only proceeds to the ordinary
  // POST /api/connections above once it returns ok. Human-only loopback, same trust posture as every other
  // route in this section.
  app.post("/api/connections/sonarqube/validate", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.host !== "string" || !b.host.trim()) return reply.code(400).send({ error: "host must be a non-empty string" });
    if (typeof b.token !== "string" || !b.token.trim()) return reply.code(400).send({ error: "token must be a non-empty string" });
    const result = await validateSonarQubeCredential({}, b.host.trim(), b.token.trim());
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return { ok: true };
  });

  // --- OAuth2 connections (agent-tooling epic P5a): authorization-code + PKCE via a FIXED loopback
  // callback route on THIS daemon server (RFC 8252 native-app pattern) — no public ingress needed, unlike
  // its sibling P5b (webhook receiver). HUMAN-ONLY, same trust posture as the api-key/bearer connections
  // above: provider registration + consent-initiation are loopback REST; the callback itself is reached by
  // the user's OWN browser following the provider's redirect (see the onRequest CSRF-hook exemption
  // above), never an agent. Tokens are NEVER returned by any REST read — `GET /api/connections` above
  // already masks an oauth2 row to ConnectionMetadata's provider/connected/tokenExpiresAt/needsReauth
  // (non-secret status only; see connections/store.ts `toMetadata`). ---
  const pendingOAuthConsents = new PendingOAuthConsents();
  const oauthRedirectUri = () => `http://127.0.0.1:${PORT}/oauth/callback`;
  const escapeHtml = (s: string): string =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const oauthHtmlPage = (message: string): string =>
    `<!doctype html><html><head><meta charset="utf-8"><title>Loom — OAuth</title></head>` +
    `<body style="font-family:system-ui,sans-serif;padding:2rem;max-width:32rem;margin:0 auto"><p>${escapeHtml(message)}</p></body></html>`;

  // Register a new oauth2 connection (the "per-provider app registration" step). `provider` selects a
  // seed template (google|github) whose authUrl/tokenUrl/defaultScopes are used unless the caller
  // overrides them; `custom` REQUIRES authUrl+tokenUrl explicitly. No token exchange happens here — the
  // connection is created with an EMPTY bundle (connected:false) until a consent round-trip completes.
  app.post("/api/connections/oauth", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.name !== "string" || typeof b.host !== "string") {
      return reply.code(400).send({ error: "name and host must be strings" });
    }
    if (b.provider !== "google" && b.provider !== "github" && b.provider !== "custom") {
      return reply.code(400).send({ error: "provider must be 'google', 'github', or 'custom'" });
    }
    if (typeof b.clientId !== "string" || typeof b.clientSecret !== "string") {
      return reply.code(400).send({ error: "clientId and clientSecret must be strings" });
    }
    const template = b.provider === "custom" ? null : OAUTH_PROVIDER_TEMPLATES[b.provider];
    const authUrl = typeof b.authUrl === "string" && b.authUrl ? b.authUrl : template?.authUrl;
    const tokenUrl = typeof b.tokenUrl === "string" && b.tokenUrl ? b.tokenUrl : template?.tokenUrl;
    const scopes = Array.isArray(b.scopes) && b.scopes.every((s) => typeof s === "string")
      ? (b.scopes as string[])
      : template?.defaultScopes ?? [];
    if (typeof authUrl !== "string" || typeof tokenUrl !== "string") {
      return reply.code(400).send({ error: "authUrl and tokenUrl are required for a custom provider" });
    }
    const scope = resolveScopeProjectId(b, reply);
    if (!scope.ok) return;
    try {
      const created = createOAuthConnection(deps.db, {
        name: b.name, host: b.host, provider: b.provider, clientId: b.clientId, clientSecret: b.clientSecret,
        authUrl, tokenUrl, scopes, projectId: scope.projectId,
      });
      return reply.code(201).send(created);
    } catch (err) {
      if (sendSecretKeyRefusal(reply, err)) return;
      if (err instanceof ConnectionInputError) return reply.code(err.status).send({ error: err.message });
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // Initiate consent for an EXISTING oauth2 connection: builds the PKCE pair + a fresh `state`, stashes
  // the pending context (state -> connection id + code_verifier), and returns the full provider auth URL
  // for the human's browser to open. The daemon never opens a browser itself — the human/web UI does.
  app.post("/api/connections/:id/oauth/consent", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const meta = getConnectionMetadata(deps.db, id);
    if (!meta || meta.authScheme !== "oauth2") return reply.code(404).send({ error: "no oauth2 connection with that id" });
    const row = deps.db.getConnection(id);
    if (!row?.authUrl || !row.clientId) return reply.code(400).send({ error: "connection is missing its provider configuration" });

    const codeVerifier = generateCodeVerifier();
    const state = generateOAuthState();
    pendingOAuthConsents.create(state, id, codeVerifier);

    const authUrl = new URL(row.authUrl);
    authUrl.searchParams.set("client_id", row.clientId);
    authUrl.searchParams.set("redirect_uri", oauthRedirectUri());
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("state", state);
    if (row.scopes) authUrl.searchParams.set("scope", row.scopes);
    authUrl.searchParams.set("code_challenge", codeChallengeFromVerifier(codeVerifier));
    authUrl.searchParams.set("code_challenge_method", "S256");
    // Google-specific but harmless elsewhere: request a refresh token even on a repeat consent (Google
    // otherwise omits refresh_token unless the user has never consented, or prompt=consent forces it).
    authUrl.searchParams.set("access_type", "offline");
    authUrl.searchParams.set("prompt", "consent");

    return { authUrl: authUrl.toString() };
  });

  // The FIXED loopback callback the provider redirects the user's browser to. HTML responses only (this
  // is a browser-navigated page, not a JSON API) — plain, self-contained, no external assets.
  app.get("/oauth/callback", async (req, reply) => {
    reply.type("text/html");
    const q = req.query as Record<string, string | undefined>;
    if (typeof q.error === "string" && q.error) {
      return reply.send(oauthHtmlPage(`OAuth consent was not completed: ${q.error}`));
    }
    const state = q.state;
    const code = q.code;
    if (typeof state !== "string" || !state || typeof code !== "string" || !code) {
      return reply.code(400).send(oauthHtmlPage("Malformed OAuth callback (missing code or state)."));
    }
    const pending = pendingOAuthConsents.consume(state);
    if (!pending) {
      return reply.code(400).send(oauthHtmlPage("This consent link has expired or was already used. Go back to Loom Settings and try again."));
    }
    const row = deps.db.getConnection(pending.connectionId);
    if (!row || row.authScheme !== "oauth2" || !row.tokenUrl || !row.clientId) {
      return reply.code(404).send(oauthHtmlPage("The connection for this consent no longer exists."));
    }
    // getOAuthTokenBundle THROWS on a corrupt/wrong-key envelope blob (decryptSecret's contract) — caught
    // here so a bad blob still resolves to this route's friendly HTML contract, not an uncaught 500
    // (mirrors ensureFreshOAuthToken's own try/catch around the identical call).
    let bundle;
    try {
      bundle = getOAuthTokenBundle(deps.db, pending.connectionId);
    } catch (err) {
      // Card 6ad95cfe: a missing key must never steer the owner into revoke/re-register (that re-encrypts
      // under a NEW key and strands every other stored secret) — restore the original key first.
      if (err instanceof SecretKeyMissingError) {
        return reply.code(500).send(oauthHtmlPage("Loom can't read this connection's stored credentials because its secret key file is missing. Put the original secret.key back in your Loom home folder, then start the consent again from Loom Settings → Connections. Don't revoke or re-register this connection yet."));
      }
      return reply.code(500).send(oauthHtmlPage("This connection's stored credentials are damaged and can't be read. Revoke and re-register it in Loom Settings → Connections."));
    }
    if (!bundle) {
      return reply.code(404).send(oauthHtmlPage("The connection for this consent no longer exists."));
    }
    const result = await exchangeAuthorizationCode(fetch, row.tokenUrl, {
      clientId: row.clientId, clientSecret: bundle.clientSecret, code, redirectUri: oauthRedirectUri(), codeVerifier: pending.codeVerifier,
    }, resolveConfig(undefined, deps.db.getPlatformConfig()).platform.connections);
    if (!result.ok) {
      return reply.code(502).send(oauthHtmlPage(`Token exchange failed: ${result.error}`));
    }
    const expiresAt = result.tokens.expires_in ? new Date(Date.now() + result.tokens.expires_in * 1000).toISOString() : null;
    saveOAuthTokens(deps.db, pending.connectionId, {
      clientSecret: bundle.clientSecret,
      accessToken: result.tokens.access_token,
      refreshToken: result.tokens.refresh_token ?? bundle.refreshToken,
      expiresAt,
    });
    return reply.send(oauthHtmlPage("Connected. You can close this tab and return to Loom."));
  });

  // --- Capability registry catalog (agent-tooling epic P4): the two BUILTIN capabilities (browser-testing/
  // document-conversion) PLUS owner-added rows, listed as ONE unified REST-facing catalog. HUMAN-managed
  // ONLY (loopback REST), INTENTIONALLY NO MCP path — a capability grant can launch a host process and
  // bind egress, the same trust posture as connections above. Accepts all four provision kinds
  // (node-package/python-venv/bundled/command) — `command` is owner-typed-therefore-trusted, resolved to
  // an absolute path at save time (see capabilities/registry.ts). ---
  app.get("/api/capabilities", async () => listCapabilitySummaries(deps.db));
  app.post("/api/capabilities", async (req, reply) => {
    try {
      const created = createCapabilityDef(deps.db, (req.body ?? {}) as Parameters<typeof createCapabilityDef>[1]);
      return reply.code(201).send(created);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.delete("/api/capabilities/:id", async (req) => {
    deleteCapabilityDef(deps.db, (req.params as { id: string }).id);
    return { ok: true };
  });
  // Card fafae623: the ONE post-create-editable field on an owner-added capability — `passEnv`, the
  // human-only escape hatch widening that capability's env-isolating launcher allow list with named
  // ambient env vars. Every other field is still create-time-only (no general "edit" route exists).
  app.patch("/api/capabilities/:id", async (req, reply) => {
    const rawBody = req.body ?? {};
    // Code Review round 2 (reviewer 7b1b9aa0): a primitive JSON body (e.g. a bare `"x"`/`42`/`true`)
    // used to reach `requirePassEnvKey`'s own `"passEnv" in body` check, which throws a TypeError (500)
    // for a non-object RHS — checked here, before that call, so a malformed body is a 400, never a crash.
    if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
      return reply.code(400).send({ error: "request body must be a JSON object" });
    }
    const body = rawBody as Record<string, unknown>;
    const keyError = requirePassEnvKey(body);
    if (keyError) return reply.code(400).send({ error: keyError });
    try {
      const updated = updateCapabilityDefPassEnv(deps.db, (req.params as { id: string }).id, body.passEnv);
      return reply.send(updated);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // --- Owner-declared project links (board card 2349d90c): a symmetric link between two projects — the
  // sole gate for the manager↔manager `peer_message` cross-project channel. HUMAN-ONLY loopback REST,
  // INTENTIONALLY NO MCP path (of ANY router): an agent must never be able to link projects itself and so
  // widen its own cross-project reach (same trust posture as connections/capabilities above). Validation
  // (self-link / duplicate / nonexistent project) is OWNED by `projects/links.ts` — this handler only
  // narrows the body's TYPE, then maps the store's thrown validation error to a 400. ---
  app.get("/api/project-links", async () => listProjectLinks(deps.db));
  app.post("/api/project-links", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.projectA !== "string" || typeof b.projectB !== "string") {
      return reply.code(400).send({ error: "projectA and projectB must be strings" });
    }
    try {
      const created = createProjectLink(deps.db, { projectAId: b.projectA, projectBId: b.projectB });
      return reply.code(201).send(created);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.delete("/api/project-links/:id", async (req) => {
    deleteProjectLink(deps.db, (req.params as { id: string }).id);
    return { ok: true };
  });

  // --- Poll-job triggers (agent-tooling epic P3): local, human-configured cadence jobs the daemon
  // PollService fetches via a connection and wakes/spawns a session on new items. HUMAN-ONLY loopback
  // REST, INTENTIONALLY NO MCP path (mirrors connections/schedules) — a poll job references a connection,
  // so it inherits that surface's trust posture. ---
  const isPollMode = (v: unknown): v is PollJob["mode"] => v === "wake" || v === "spawn";
  /**
   * Validate a poll job's mode↔target pairing + target existence — the ONE check both create and update
   * must enforce (the two-path anti-pattern: an update that skipped this could patch a job into an
   * inconsistent mode/target pair that the tick's OWN structural guard then silently disables, turning a
   * fixable 400 into a vanished job). Called with the EFFECTIVE post-patch mode/sessionId/agentId — for
   * create that's just the body; for update it's the body merged over the existing row. Returns the
   * normalized {sessionId, agentId} to persist (the field for the OTHER mode is always cleared).
   */
  const validatePollTarget = (
    mode: PollJob["mode"], sessionId: string | null | undefined, agentId: string | null | undefined,
    opts: { skipWakeRefusal?: boolean } = {},
  ): { ok: true; sessionId: string | null; agentId: string | null } | { ok: false; status: number; error: string } => {
    if (mode === "wake") {
      const row = sessionId ? deps.db.getSession(sessionId) : null;
      if (!sessionId || !row) return { ok: false, status: 404, error: "mode 'wake' requires an existing sessionId" };
      const refusal = opts.skipWakeRefusal ? null : wakeTargetRefusal(row, "poll job"); // @decision 4b43a21c
      if (refusal) return { ok: false, status: 400, error: refusal };
      return { ok: true, sessionId, agentId: null };
    }
    if (!agentId || !deps.db.getAgent(agentId)) return { ok: false, status: 404, error: "mode 'spawn' requires an existing agentId" };
    return { ok: true, sessionId: null, agentId };
  };
  app.get("/api/poll-jobs", async () => deps.db.listPollJobs());
  app.post("/api/poll-jobs", async (req, reply) => {
    const b = (req.body ?? {}) as {
      connectionId?: string; path?: string; method?: string; intervalMs?: number;
      itemsPath?: string; idPath?: string; mode?: string; sessionId?: string; agentId?: string; enabled?: boolean;
    };
    if (!b.connectionId || !b.path) return reply.code(400).send({ error: "connectionId and path required" });
    if (!deps.db.getConnection(b.connectionId)) return reply.code(404).send({ error: "connection not found" });
    if (!b.path.startsWith("/")) return reply.code(400).send({ error: "path must start with '/'" });
    if (typeof b.intervalMs !== "number" || b.intervalMs < MIN_POLL_INTERVAL_MS) {
      return reply.code(400).send({ error: `intervalMs must be a number >= ${MIN_POLL_INTERVAL_MS}` });
    }
    if (!isPollMode(b.mode)) return reply.code(400).send({ error: "mode must be 'wake' or 'spawn'" });
    const target = validatePollTarget(b.mode, b.sessionId, b.agentId);
    if (!target.ok) return reply.code(target.status).send({ error: target.error });
    const job: PollJob = {
      id: randomUUID(), connectionId: b.connectionId, path: b.path, method: (b.method ?? "GET").toUpperCase(),
      intervalMs: b.intervalMs, nextPollAt: new Date().toISOString(), lastPolledAt: null,
      itemsPath: b.itemsPath ?? "", idPath: b.idPath ?? "id", cursorJson: null,
      mode: b.mode, sessionId: target.sessionId, agentId: target.agentId,
      enabled: b.enabled ?? true, consecutiveFailures: 0, lastError: null, createdAt: new Date().toISOString(),
    };
    deps.db.insertPollJob(job);
    return reply.code(201).send(job);
  });
  app.post("/api/poll-jobs/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const existing = deps.db.getPollJob(id);
    if (!existing) return reply.code(404).send({ error: "poll job not found" });
    const b = (req.body ?? {}) as {
      path?: string; method?: string; intervalMs?: number; itemsPath?: string; idPath?: string;
      mode?: string; sessionId?: string; agentId?: string; enabled?: boolean;
    };
    if (b.mode !== undefined && !isPollMode(b.mode)) return reply.code(400).send({ error: "mode must be 'wake' or 'spawn'" });
    // Mirror create's TYPE guard, not just the floor: a non-numeric intervalMs (e.g. a string) would
    // otherwise slip through `"abc" < MIN_POLL_INTERVAL_MS` (a NaN comparison → false) and get stored —
    // the tick's `new Date(now.getTime() + job.intervalMs).toISOString()` then throws on the CLAIM line,
    // which sits BEFORE the per-job try/catch, aborting the whole tick and starving every job ordered
    // after this one, every tick (the bad job never advances past this claim, so it re-throws forever).
    if (b.intervalMs !== undefined && (typeof b.intervalMs !== "number" || b.intervalMs < MIN_POLL_INTERVAL_MS)) {
      return reply.code(400).send({ error: `intervalMs must be a number >= ${MIN_POLL_INTERVAL_MS}` });
    }
    if (b.path !== undefined && !b.path.startsWith("/")) return reply.code(400).send({ error: "path must start with '/'" });
    // Re-validate the EFFECTIVE (post-patch) mode↔target pairing — a PATCH that changes mode, or that
    // changes sessionId/agentId, or that changes neither, must ALL land on a consistent, existing target;
    // never just the create path (see validatePollTarget's doc for why that asymmetry is a real bug).
    const effectiveMode: PollJob["mode"] = isPollMode(b.mode) ? b.mode : existing.mode;
    const effectiveSessionId = b.sessionId !== undefined ? b.sessionId : existing.sessionId;
    const effectiveAgentId = b.agentId !== undefined ? b.agentId : existing.agentId;
    // @decision 4b43a21c — a PATCH that only DISABLES a pre-existing (now-refused) wake job must still land.
    const target = validatePollTarget(effectiveMode, effectiveSessionId, effectiveAgentId, {
      skipWakeRefusal: b.enabled === false && b.mode === undefined && b.sessionId === undefined,
    });
    if (!target.ok) return reply.code(target.status).send({ error: target.error });
    deps.db.updatePollJob(id, {
      path: b.path, method: b.method, intervalMs: b.intervalMs, itemsPath: b.itemsPath, idPath: b.idPath,
      mode: effectiveMode, sessionId: target.sessionId, agentId: target.agentId, enabled: b.enabled,
    });
    return deps.db.getPollJob(id);
  });
  app.delete("/api/poll-jobs/:id", async (req) => {
    deps.db.deletePollJob((req.params as { id: string }).id);
    return { ok: true };
  });

  // --- Event triggers (Loom Event Triggers subsystem, card f5d07121 T2 — EventTriggerService's REST).
  // REST, INTENTIONALLY NO MCP path (mirrors poll-jobs/connections/schedules above): this dispatcher
  // fires autonomously across arbitrary event kinds, broader than any agent should self-configure. ---
  const isEventTriggerMode = (v: unknown): v is EventTrigger["mode"] => v === "wake" || v === "spawn";
  const isEventTriggerKind = (v: unknown): v is EventTriggerEventKind =>
    typeof v === "string" && (EVENT_TRIGGER_EVENT_KINDS as readonly string[]).includes(v);
  /** Mirrors validatePollTarget above: the ONE mode<->target coherence + existence check both create and
   *  update must enforce, called with the EFFECTIVE post-patch mode/targetSessionId/agentId. */
  const validateEventTriggerTarget = (
    mode: EventTrigger["mode"], targetSessionId: string | null | undefined, agentId: string | null | undefined,
    opts: { skipWakeRefusal?: boolean } = {},
  ): { ok: true; targetSessionId: string | null; agentId: string | null } | { ok: false; status: number; error: string } => {
    if (mode === "wake") {
      const row = targetSessionId ? deps.db.getSession(targetSessionId) : null;
      if (!targetSessionId || !row) return { ok: false, status: 404, error: "mode 'wake' requires an existing targetSessionId" };
      const refusal = opts.skipWakeRefusal ? null : wakeTargetRefusal(row, "trigger"); // @decision 4b43a21c
      if (refusal) return { ok: false, status: 400, error: refusal };
      return { ok: true, targetSessionId, agentId: null };
    }
    if (!agentId || !deps.db.getAgent(agentId)) return { ok: false, status: 404, error: "mode 'spawn' requires an existing agentId" };
    return { ok: true, targetSessionId: null, agentId };
  };
  app.get("/api/event-triggers", async () => deps.db.listEventTriggers());
  app.post("/api/event-triggers", async (req, reply) => {
    const b = (req.body ?? {}) as {
      eventKind?: string; projectId?: string | null; mode?: string;
      targetSessionId?: string; agentId?: string; enabled?: boolean;
    };
    if (!isEventTriggerKind(b.eventKind)) {
      return reply.code(400).send({ error: `eventKind must be one of: ${EVENT_TRIGGER_EVENT_KINDS.join(", ")}` });
    }
    if (b.projectId != null && !deps.db.getProject(b.projectId)) return reply.code(404).send({ error: "project not found" });
    if (!isEventTriggerMode(b.mode)) return reply.code(400).send({ error: "mode must be 'wake' or 'spawn'" });
    const target = validateEventTriggerTarget(b.mode, b.targetSessionId, b.agentId);
    if (!target.ok) return reply.code(target.status).send({ error: target.error });
    // BASELINE WATERMARK SEED (CR fix f5d07121-T2-①): seed lastSeq to the CURRENT bus max, never 0 — a
    // fresh trigger's first tick calls listEventsSince(lastSeq, ...), so a lastSeq of 0 would scan from
    // the OLDEST row on the bus and fire (spawn/wake claude) on days-old matches, draining the whole
    // backlog at one tick per MIN_EVENT_TRIGGER_INTERVAL_MS. Mirrors the established precedent this
    // subsystem's own type doc cites: AttentionPushWatcher.seedWatermark() seeds to getMaxEventSeq() "so a
    // daemon restart never replays history", and PollService seeds a baseline + fires nothing on its
    // first poll. A trigger must only react to events from THIS POINT FORWARD.
    const trigger: EventTrigger = {
      id: randomUUID(), eventKind: b.eventKind, projectId: b.projectId ?? null, mode: b.mode,
      targetSessionId: target.targetSessionId, agentId: target.agentId,
      enabled: b.enabled ?? true, lastSeq: deps.db.getMaxEventSeq(), lastFiredAt: null, createdAt: new Date().toISOString(),
    };
    deps.db.insertEventTrigger(trigger);
    return reply.code(201).send(trigger);
  });
  app.post("/api/event-triggers/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const existing = deps.db.getEventTrigger(id);
    if (!existing) return reply.code(404).send({ error: "event trigger not found" });
    const b = (req.body ?? {}) as {
      eventKind?: string; projectId?: string | null; mode?: string;
      targetSessionId?: string; agentId?: string; enabled?: boolean;
    };
    if (b.eventKind !== undefined && !isEventTriggerKind(b.eventKind)) {
      return reply.code(400).send({ error: `eventKind must be one of: ${EVENT_TRIGGER_EVENT_KINDS.join(", ")}` });
    }
    if (b.projectId !== undefined && b.projectId !== null && !deps.db.getProject(b.projectId)) {
      return reply.code(404).send({ error: "project not found" });
    }
    if (b.mode !== undefined && !isEventTriggerMode(b.mode)) return reply.code(400).send({ error: "mode must be 'wake' or 'spawn'" });
    // Re-validate the EFFECTIVE (post-patch) mode<->target pairing — same asymmetry fix as poll-jobs'
    // update path: a PATCH that changes mode, or the target, or neither, must always land on a
    // consistent, existing target (never silently disabled later by the tick's own structural guard).
    const effectiveMode: EventTrigger["mode"] = isEventTriggerMode(b.mode) ? b.mode : existing.mode;
    const effectiveTargetSessionId = b.targetSessionId !== undefined ? b.targetSessionId : existing.targetSessionId;
    const effectiveAgentId = b.agentId !== undefined ? b.agentId : existing.agentId;
    // @decision 4b43a21c — a PATCH that only DISABLES a pre-existing (now-refused) wake trigger must still land.
    const target = validateEventTriggerTarget(effectiveMode, effectiveTargetSessionId, effectiveAgentId, {
      skipWakeRefusal: b.enabled === false && b.mode === undefined && b.targetSessionId === undefined,
    });
    if (!target.ok) return reply.code(target.status).send({ error: target.error });
    // RE-ENABLE BASELINE RESEED (CR fix f5d07121-T2-③, same theme as create's ①): a disabled->enabled
    // transition re-seeds lastSeq to the CURRENT bus max too — otherwise re-enabling replays whatever
    // matching events accrued on the bus during the whole disabled window in one burst.
    const reenabling = existing.enabled === false && b.enabled === true;
    deps.db.updateEventTrigger(id, {
      eventKind: isEventTriggerKind(b.eventKind) ? b.eventKind : undefined,
      projectId: b.projectId,
      mode: effectiveMode, targetSessionId: target.targetSessionId, agentId: target.agentId,
      enabled: b.enabled,
      lastSeq: reenabling ? deps.db.getMaxEventSeq() : undefined,
    });
    return deps.db.getEventTrigger(id);
  });
  app.delete("/api/event-triggers/:id", async (req) => {
    deps.db.deleteEventTrigger((req.params as { id: string }).id);
    return { ok: true };
  });

  // --- Inbound webhook endpoints (agent-tooling epic P5b, card 8fbedcac) — HUMAN-managed only over this
  // loopback REST surface, INTENTIONALLY NO MCP path (mirrors connections/poll-jobs/event-triggers above):
  // an agent must never mint or list an inbound webhook endpoint or its secret. Mirrors `connections`'
  // OWN minimal CRUD surface (list/create/delete, no update route) — a signing-secret rotation is a
  // delete+recreate (deferred fast-follow: accepting a second candidate secret during a rotation window),
  // plus ONE narrow enable/disable toggle (pausing a noisy integration without losing its path/config). ---
  app.get("/api/webhook-endpoints", async () => listWebhookEndpoints(deps.db));
  app.post("/api/webhook-endpoints", async (req, reply) => {
    const b = (req.body ?? {}) as {
      name?: unknown; sourceType?: unknown; secret?: unknown; mode?: unknown;
      targetSessionId?: unknown; agentId?: unknown;
    };
    if (typeof b.sourceType !== "string" || !(WEBHOOK_SOURCE_TYPES as readonly string[]).includes(b.sourceType)) {
      return reply.code(400).send({ error: `sourceType must be one of: ${WEBHOOK_SOURCE_TYPES.join(", ")}` });
    }
    if (b.mode !== "wake" && b.mode !== "spawn") return reply.code(400).send({ error: "mode must be 'wake' or 'spawn'" });
    let targetSessionId: string | null = null;
    let agentId: string | null = null;
    if (b.mode === "wake") {
      const wakeRow = typeof b.targetSessionId === "string" ? deps.db.getSession(b.targetSessionId) : null;
      if (typeof b.targetSessionId !== "string" || !wakeRow) {
        return reply.code(404).send({ error: "mode 'wake' requires an existing targetSessionId" });
      }
      const wakeRefusal = wakeTargetRefusal(wakeRow, "webhook"); // @decision 4b43a21c
      if (wakeRefusal) return reply.code(400).send({ error: wakeRefusal });
      targetSessionId = b.targetSessionId;
    } else {
      if (typeof b.agentId !== "string" || !deps.db.getAgent(b.agentId)) {
        return reply.code(404).send({ error: "mode 'spawn' requires an existing agentId" });
      }
      agentId = b.agentId;
    }
    try {
      const created = createWebhookEndpoint(deps.db, {
        name: b.name as string, sourceType: b.sourceType as WebhookSourceType, secret: b.secret as string,
        mode: b.mode, targetSessionId, agentId,
      });
      return reply.code(201).send(created);
    } catch (err) {
      if (sendSecretKeyRefusal(reply, err)) return;
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.post("/api/webhook-endpoints/:id/enabled", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const b = (req.body ?? {}) as { enabled?: unknown };
    if (typeof b.enabled !== "boolean") return reply.code(400).send({ error: "enabled must be a boolean" });
    setWebhookEndpointEnabled(deps.db, id, b.enabled);
    return { ok: true };
  });
  app.delete("/api/webhook-endpoints/:id", async (req) => {
    deleteWebhookEndpoint(deps.db, (req.params as { id: string }).id);
    return { ok: true };
  });

  // --- Hook relay target (loopback only). DELIBERATELY excluded from the loopback-secret bearer guard
  // above — this is the SessionStart hook relay (assets/hook-relay.mjs), invoked by a child of the vendor
  // CLI on EVERY session start/resume, with no straightforward way to hold/present that shared secret.
  // @decision a2407ed4 — never extend the loopback-secret bearer guard to /internal/hook (high-frequency,
  // not human-driven — gating it wrong breaks every spawn). verifyHookToken (a per-session token, not the
  // shared secret) instead closes the forge-against-any-session gap this exclusion otherwise left open.
  //
  // ⛔ THIS IS NOT "HOOKS ARE NOW AUTHENTICATED" and does NOT achieve isolation — a co-resident caller that
  // deliberately reads the TARGET session's own settings.json can still extract the token; that ceiling is
  // inherited from 93249b52, not closed by this fix.
  app.post("/internal/hook", async (req, reply) => {
    if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
    const body = req.body as { sessionId?: string; hook?: Record<string, unknown>; token?: string };
    if (body?.sessionId && body.hook) {
      if (!deps.pty.verifyHookToken(body.sessionId, body.token)) {
        // eslint-disable-next-line no-console
        console.warn(`[hook] rejected a hook POST for ${body.sessionId} — missing/mismatched token (card a2407ed4); NEVER logging the presented token itself`);
        return reply.code(403).send("forbidden");
      }
      deps.pty.deliverHook(body.sessionId, body.hook);
    }
    return reply.send({ ok: true });
  });

  // --- Graceful shutdown control hook (loopback only) — the cross-platform stop path for `loom stop`.
  // Windows detached processes have NO real SIGTERM, so the management CLI POSTs here instead; this
  // triggers the SAME path the SIGINT/SIGTERM handlers run. Exits 0 (clean stop), NOT 75 (the
  // supervisor's RESTART sentinel — a stop must never relaunch).
  // @decision 93249b52 — loopback-IP alone is not enough; this route is also covered by the loopback-
  // secret bearer guard above (`isGuardedInternal`) — stopping the daemon is too large a capability
  // for a co-resident agent to reach unauthenticated.
  app.post("/internal/shutdown", async (req, reply) => {
    if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
    setTimeout(() => deps.requestShutdown(), 50);
    return reply.code(202).send({ ok: true, stopping: true });
  });

  // --- Self-update control hook (Epic 2c-2, UI half) — the "Update & restart" button's target.
  // @decision 93249b52 — loopback-gated AND covered by the loopback-secret bearer guard (same as
  // /internal/shutdown): this route FETCHES AND INSTALLS CODE on a packaged install, a strictly larger
  // blast radius than any /api/* write. PACKAGED-ONLY: a from-source daemon REFUSES with 409.
  app.post("/internal/update", async (req, reply) => {
    if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
    if (!isPackagedInstall()) {
      return reply.code(409).send({ error: "update is only available for a packaged (npm-installed) Loom; this is a from-source daemon — update it with git." });
    }
    setTimeout(() => deps.beginSelfUpdate?.(), 50);
    return reply.code(202).send({ ok: true, updating: true });
  });

  // --- Merge-quarantine HUMAN clear (round 4, Code Review b2ebf41f, ruling 2b) — the ONLY way to lift a
  // quarantine that survived a restart (see merge-quarantine.ts's own doc: a RESTORED quarantine's
  // in-process auto-clear listener is gone, by construction, so this route is not a convenience, it is
  // the one remaining path). No MCP tool exposes this — same trust-boundary posture as the git/vault
  // writers and gateCommand (CLAUDE.md). `repoKey` (optional, `null`/absent = primary) is resolved
  // server-side via the project's own registry, never a raw client-supplied path.
  // Card c0be9bf9: the actual clear (`activeMergeQuarantineFor` + `clearMergeQuarantine`) now runs through
  // the shared `clearMergeQuarantineReporting` helper — this route's own job is ONLY resolving
  // projectId/repoKey to a repoPath; `/clear-by-path` below is the no-resolution twin, and both must stay
  // behaviorally identical past that point, so neither inlines the clear itself.
  app.post("/internal/merge-quarantine/clear", async (req, reply) => {
    if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
    const body = (req.body ?? {}) as { projectId?: string; repoKey?: string | null };
    if (!body.projectId) return reply.code(400).send({ error: "projectId required" });
    const project = deps.db.getProject(body.projectId);
    if (!project) return reply.code(404).send({ error: "project not found" });
    let repo;
    try {
      repo = resolveRepoByKey(project, body.repoKey ?? null);
    } catch (e) {
      if (!(e instanceof UnknownRepoKeyError)) throw e;
      return reply.code(400).send({ error: `unknown repoKey: ${e.repoKey}` });
    }
    const { wasQuarantined, reason, liftedRepoPaths, releasedRepoPaths, releasedStillBlockedRepoPaths, provenanceUnknown, latchKept, referencingRepoPaths, contentKeptRepoPaths, contentKeptBlockedBy, stillBlockedCoOccupants } = clearMergeQuarantineReporting(repo.path);
    // @decision 1872935d — name every OTHER identity this clear swept up beyond repo.path itself (the
    // sibling-key-contributor shape 6de79dc0 accepted releasing, but never disclosed on this success
    // path) — post-hoc, since the clear already ran by the time this is computed.
    // @decision 97516691 — over the RELEASED set (tokens discarded), not `liftedRepoPaths` (admitted now).
    const alsoReleased = alsoReleasedRepoPaths(releasedRepoPaths, [repo.path]);
    const alsoReleasedWarning = alsoReleasedWarningFor(alsoReleased);
    return {
      ok: true, wasQuarantined, repoPath: repo.path, ...(reason ? { reason } : {}),
      // @decision 4b6c8d24 — name every identity this clear actually lifted, unconditionally (same
      // field-consistency rule `stillBlockedCoOccupants` already follows below), plus a provenance
      // notice when the lifted union was marked — see the decision record.
      liftedRepoPaths, releasedStillBlockedRepoPaths, ...(provenanceUnknown ? { provenanceUnknown } : {}),
      // @decision 1872935d — absent when nothing else was swept up; present (with its own post-hoc
      // warning text) whenever this clear also released a separately-outstanding, unrelated identity.
      ...(alsoReleased.length > 0 ? { alsoReleasedRepoPaths: alsoReleased, alsoReleasedWarning } : {}),
      // @decision 182c01cc (round 2) — spread UNCONDITIONALLY, never gated on `latchKept`: a RELOCATED
      // co-occupant never sets latchKept, so gating here would silently drop it at the REST boundary.
      stillBlockedCoOccupants,
      ...(latchKept ? { latchKept: true, referencingRepoPaths } : {}),
      // @decision 0a783fb2 — a content-parsed keep (no live entry) never joins
      // `referencingRepoPaths` above — its own, separately-gated field.
      ...(contentKeptRepoPaths?.length ? { contentKeptRepoPaths } : {}),
      // @decision 25d0d45b (Round 5) — the `blockedBy` disclosure rides alongside `contentKeptRepoPaths`
      // unconditionally; a producer field nobody forwards has no effect for a human reading this response.
      ...(contentKeptBlockedBy?.length ? { contentKeptBlockedBy } : {}),
    };
  });

  // --- Merge-quarantine HUMAN clear, no project resolution (card c0be9bf9) — reaches a latch whose repo
  // was never a registered Loom project (or no longer is), which `/clear` above structurally cannot:
  // that route resolves projectId+repoKey through the DB first, so an orphaned latch (its repoPath isn't
  // bound to ANY project) has nothing for it to resolve. SAME trust tier as `/clear` (loopback +
  // isGuardedInternal above); its own `repoPath` form calls `clearMergeQuarantineByRecordedPath`
  // directly (never `clearMergeQuarantineReporting` — there is no project to resolve here) — this
  // route is strictly a wider address space (repoPath/id instead of projectId/repoKey), never a weaker
  // check; deliberately allowed to also clear a CURRENTLY-REGISTERED repo's quarantine (same bearer+
  // loopback tier already gates both routes, so there is no privilege gap in offering a second address
  // for the same action). Exactly one of `repoPath`/`id` must be given.
  // - `repoPath`: the exact string recorded on the latch (see GET /internal/merge-quarantine/list) —
  //   delegates straight to `clearMergeQuarantineByRecordedPath` (card 2a169469 — same shared
  //   `stillBlockedEntryFor` disclosure helper `clearMergeQuarantineReporting`'s own `/clear` uses).
  // - `id`: the latch's bare 24-hex-character file id (also from the list route) — for a latch with no
  //   trustworthy `repoPath` at all (a genuinely corrupt/unparsable one). Never auto-deletes anything
  //   this route wasn't explicitly told to.
  app.post("/internal/merge-quarantine/clear-by-path", async (req, reply) => {
    if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
    const body = (req.body ?? {}) as { repoPath?: string; id?: string };
    const hasRepoPath = typeof body.repoPath === "string" && body.repoPath.length > 0;
    const hasId = typeof body.id === "string" && body.id.length > 0;
    if (hasRepoPath === hasId) {
      return reply.code(400).send({ error: "provide exactly one of repoPath or id" });
    }
    if (hasRepoPath) {
      // Card abccee85: match by the entry's own STORED repoPath first (never a fresh canonicalRepoLockKey
      // recompute of the given string) — immune to the same key-drift class of bug round 3 already fixed
      // for the `{id}` form below. See clearMergeQuarantineByRecordedPath's own doc for why.
      const { wasQuarantined, reason, liftedRepoPaths, releasedRepoPaths, releasedStillBlockedRepoPaths, provenanceUnknown, stillQuarantined, latchKept, referencingRepoPaths, contentKeptRepoPaths, contentKeptBlockedBy, stillBlockedCoOccupants } = clearMergeQuarantineByRecordedPath(body.repoPath as string);
      // @decision 1872935d — same disclosure as `/clear` above, addressed against the given repoPath.
      const alsoReleased = alsoReleasedRepoPaths(releasedRepoPaths ?? liftedRepoPaths, [body.repoPath as string]);
      const alsoReleasedWarning = alsoReleasedWarningFor(alsoReleased);
      return {
        ok: true, wasQuarantined, repoPath: body.repoPath, ...(reason ? { reason } : {}),
        // @decision 4b6c8d24 — same disclosure as `/clear` above.
        liftedRepoPaths, releasedStillBlockedRepoPaths: releasedStillBlockedRepoPaths ?? [], ...(provenanceUnknown ? { provenanceUnknown } : {}),
        // @decision 1872935d — same shape as `/clear` above: absent when empty.
        ...(alsoReleased.length > 0 ? { alsoReleasedRepoPaths: alsoReleased, alsoReleasedWarning } : {}),
        // @decision 182c01cc (round 2) — see the matching note on `/clear` above: unconditional, never
        // gated on `latchKept`.
        stillBlockedCoOccupants,
        // @decision 2a169469 — same shape as the `{id}` form below: forward unconditionally so a human
        // calling this route sees the SAME still-quarantined/host-contributor disclosure clear-by-id gives.
        ...(stillQuarantined ? { stillQuarantined: true, reason } : {}),
        ...(latchKept ? { latchKept: true, referencingRepoPaths } : {}),
        // @decision 0a783fb2 — same split as `/clear` above.
        ...(contentKeptRepoPaths?.length ? { contentKeptRepoPaths } : {}),
        // @decision 25d0d45b (Round 5) — same disclosure as `/clear` above.
        ...(contentKeptBlockedBy?.length ? { contentKeptBlockedBy } : {}),
      };
    }
    const result = clearMergeQuarantineLatchFile(body.id as string);
    if (!result.ok) return reply.code(400).send({ error: result.reason, ...(result.code ? { code: result.code } : {}) });
    // @decision 1872935d (CR round 2, MINOR) — addressed against the function's own `addressedRepoPaths`
    // (the id's own resolved key), never `result.liftedRepoPaths` against itself — that made the field
    // permanently dead (every lifted entry trivially matched itself). See the decision record.
    const alsoReleased = alsoReleasedRepoPaths(result.releasedRepoPaths ?? result.liftedRepoPaths, result.addressedRepoPaths ?? []);
    const alsoReleasedWarning = alsoReleasedWarningFor(alsoReleased);
    return {
      ok: true, wasQuarantined: result.wasQuarantined, id: body.id, liftedRepoPaths: result.liftedRepoPaths,
      releasedStillBlockedRepoPaths: result.releasedStillBlockedRepoPaths ?? [],
      // @decision 1872935d — same shape as `/clear` above: absent when empty.
      ...(alsoReleased.length > 0 ? { alsoReleasedRepoPaths: alsoReleased, alsoReleasedWarning } : {}),
      // @decision 182c01cc (round 2) — same reason as the two routes above: unconditional.
      stillBlockedCoOccupants: result.stillBlockedCoOccupants,
      // @decision 64283e06 — card d4b25feb's "two independent raise-groups" shape: this id's own latch
      // was lifted, but the SAME identity is still quarantined by an independent record. Surface it
      // explicitly rather than letting a bare `liftedRepoPaths` omission go unexplained.
      ...(result.stillQuarantined ? { stillQuarantined: true, reason: result.reason } : {}),
      // @decision b11056a9 — a kept latch with a reason (e.g. naming the file whose unlink failed) must reach the
      // human; the stillQuarantined spread above only forwards it for the still-blocked shape.
      ...(result.latchKept && !result.stillQuarantined && result.reason ? { reason: result.reason } : {}),
      ...(result.latchKept ? { latchKept: true, referencingRepoPaths: result.referencingRepoPaths } : {}),
      // @decision 0a783fb2 — a content-parsed keep (no live entry) never joins
      // `referencingRepoPaths` above — its own, separately-gated field.
      ...(result.contentKeptRepoPaths?.length ? { contentKeptRepoPaths: result.contentKeptRepoPaths } : {}),
      // @decision 25d0d45b (Round 5) — same disclosure as the two routes above.
      ...(result.contentKeptBlockedBy?.length ? { contentKeptBlockedBy: result.contentKeptBlockedBy } : {}),
    };
  });

  // @decision 9497bb7e — the one supported, auditable escape for a union stranded behind the
  // `6de79dc0`/`3be11be4` guard; see the decision record. This route only resolves the request shape and
  // files the audit event on success — `clearBroadUnion` owns every actual decision.
  app.post("/internal/merge-quarantine/clear-broad-union", async (req, reply) => {
    if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
    const body = (req.body ?? {}) as { repoPath?: string; confirmPaths?: string[]; dryRun?: boolean };
    if (typeof body.repoPath !== "string" || body.repoPath.length === 0) {
      return reply.code(400).send({ error: "repoPath required" });
    }
    const dryRun = body.dryRun === true;
    if (!dryRun) {
      if (!Array.isArray(body.confirmPaths)) {
        return reply.code(400).send({ error: "confirmPaths (string[]) required unless dryRun is true" });
      }
      // @decision 9497bb7e — validate BEFORE clearBroadUnion's own exact-match check, which otherwise
      // reads a non-string/empty entry as a literal, never-matching path and gives a confusing refusal.
      if (body.confirmPaths.some((p) => typeof p !== "string" || p.length === 0)) {
        return reply.code(400).send({ error: "every confirmPaths element must be a non-empty string" });
      }
    }
    const result = clearBroadUnion(body.repoPath, body.confirmPaths ?? [], dryRun);
    if (!result.ok) {
      return { ok: false, reason: result.reason, ...(result.victimPaths ? { victimPaths: result.victimPaths } : {}) };
    }
    if (result.dryRun) {
      return { ok: true, dryRun: true, victimPaths: result.victimPaths };
    }
    // @decision 9497bb7e — filed AFTER the real clear succeeds, never before. `...rest` forwards EVERY
    // disclosure field clearBroadUnion returns into BOTH the response and the event detail, so neither
    // can silently drop a field the other carries — mirrors `/clear-by-path`'s own composition.
    const { ok: _ok, dryRun: _dryRun, ...rest } = result;
    deps.db.appendEvent({
      id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "",
      kind: "merge_quarantine_broad_union_cleared",
      detail: { repoPath: body.repoPath, confirmPaths: body.confirmPaths ?? [], ...rest },
    });
    return { ok: true, dryRun: false, ...rest };
  });

  // --- Merge-quarantine read-only list (card c0be9bf9) — loopback-only, and covered by the default-deny
  // isGuardedInternal bearer guard like every /internal route (card a31b18fa; it exposes repo paths and
  // quarantine reasons). Gives a human the id(s)/repoPath of every active (or boot-pending-unresolvable)
  // quarantine, and whether it's still bound to a currently-registered project, BEFORE they call
  // `/clear-by-path`. `ids` is quarantineLatchFileIdsFor(e)'s own id list; `id` is kept as `ids[0]` for a
  // caller that only ever expects one. A genuinely corrupt/unparsable latch matching NO in-memory entry is
  // NOT listed here — its id is the stem of its own filename, visible via `ls`/`dir`, and still accepted
  // by `/clear-by-path`'s `{id}` form.
  //
  // @decision c0be9bf9 — not every id in `ids` is guaranteed to name a file that currently exists on disk;
  // `ids[0]`/`id` names one whenever any armed key has one, but not when a failed durable write leaves
  // none with a file at all (see quarantineLatchFileIdsFor's own doc and the decision record).
  app.get("/internal/merge-quarantine/list", async (req, reply) => {
    if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
    const registeredRepoPaths = deps.db.listAllRegisteredRepoPaths();
    const entries = listActiveMergeQuarantines();
    const { registered } = partitionQuarantinesByRegistration(entries, registeredRepoPaths);
    const registeredSet = new Set(registered);
    const items = entries.map((e) => {
      const ids = quarantineLatchFileIdsFor(e);
      return {
        id: ids[0],
        ids,
        repoPath: e.repoPath,
        branch: e.branch,
        reason: e.reason,
        opId: e.opId ?? null,
        enteredAt: e.enteredAt,
        orphanLatchFiles: e.orphanLatchFiles ?? [],
        placeholder: e.placeholder === true,
        registered: registeredSet.has(e),
      };
    });
    return { ok: true, items };
  });

  // @decision 32fd6f4c — /internal/test/seed: direct deps.db/file writes for e2e-only data (usage
  // samples, runs, live-no-PTY sessions, companion state) — gated on BOTH inTestMode() AND loopback,
  // structurally unreachable on a real daemon; never route a new kind through startRun/PTY or reconcile().
  if (inTestSeedMode()) {
    app.post("/internal/test/seed", async (req, reply) => {
      if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
      const b = (req.body ?? {}) as {
        usageSamples?: Partial<UsageSample>[];
        runs?: Partial<AgentRun>[];
        // A plain, live-but-NO-PTY session row (terminal-unification stage 6, card d01311b6): boot-reconcile
        // only resumes live sessions at boot on the EMPTY DB, so a row inserted POST-boot is never
        // reconciled — no real claude spawns. It renders as `live` in the session list + the unified
        // <TerminalCard> chrome mounts; the /ws/term attach is a genuine no-op (pty.subscribe over a
        // non-existent live entry). `role:"plain"` (or null) is a role-less standalone session; any
        // SessionRole (manager/worker/setup/…) is stored verbatim so the fleet grouping + role-scoped
        // tabs behave. Assert on the CHROME/metadata, never a live pty stream.
        liveSessions?: {
          id?: string; projectId: string; agentId: string;
          role?: SessionRole | "plain" | null;
          parentSessionId?: string; taskId?: string; title?: string;
          busy?: boolean; branch?: string; model?: string; processState?: ProcessState;
          // (card 65294dcc) The ONLY way an e2e spec can seed a row that matches a lastError-prefix-keyed
          // web derivation (isOrphanedFleet/isCrashLooped in packages/web/src/lib/attention.ts) — every
          // other seed field defaults lastError to null, and no other test-only lever writes it. Omitted ⇒
          // null, byte-identical to every existing caller.
          lastError?: string | null;
          // Measured context occupancy (card b449be97) — the ONLY way an e2e spec can seed a session with
          // a real ctxInputTokens reading; outside this test-only route, every write goes through the
          // pty's own onContextStats (the Stop hook) or MidTurnContextSampler (card c5b234aa, mid-turn,
          // via setContextCountersIfUnchanged) — never anywhere else. `0` is a legitimate MEASURED value
          // (a real 0% meter), distinct from the
          // omitted/null "never measured" case ContextUsage renders as a dash — use `??`, never `||`, at
          // every hop that touches this field, or the measured-zero case collapses into "never measured".
          ctxInputTokens?: number | null;
          // (card a53e6bc9) Pinned terminal geometry + canned bytes to REPLAY on `/ws/term` attach — the
          // faithful-render gap the plain row above can't close (its WS attach is a genuine no-op). Either
          // key alone is enough to register a `deps.pty.seedCanned` entry keyed to this session's id;
          // omitted geometry falls back to the project's OWN resolved pty config (same default a real
          // spawn would use), and omitted bytes just replay the pinned geometry over a blank screen.
          ptyGeometry?: { cols: number; rows: number };
          ptyBytes?: string;
          // (card 8dfaf750) The pinned vendor CLI, so a spec can construct a CODEX session row. There is
          // no other way to build one in a hermetic e2e: `harness` is pinned onto the row at spawn from
          // the resolved Profile, and spawning is exactly what the no-spawn guard forbids. Omitted ⇒
          // NULL ⇒ claude, byte-identical to every existing seed call. Typed off Session rather than
          // respelling the union: harness-adapter-claude-literal-guard forbids a bare vendor literal here,
          // and referencing the shared type is what keeps this from drifting when the union grows.
          harness?: Session["harness"];
          // The session-row connection grant (card a56270da) — the ONLY way an e2e spec can give a seeded
          // session a tool like `ssh_exec`, which the task MCP registers off this row (never the agent or
          // profile). Omitted ⇒ [] ⇒ byte-identical to every existing seed call.
          connections?: string[];
          // The session-row restrictedTools pin (card 158cb01a) — lets a spec seed a row pinned `true` whose
          // agent resolves `false`, i.e. a restriction-LOOSENING re-pin. Omitted ⇒ false, byte-identical.
          restrictedTools?: boolean;
        }[];
        // A pending scheduled wake for a session — the ONLY way an e2e spec can make the SessionWakes
        // sub-panel render (it draws nothing when empty). DB-backed (insertWake), so it round-trips
        // through listWakesForSession / GET /api/sessions/:id/wakes with no live pty.
        wakes?: { sessionId: string; wakeAt?: string; note?: string }[];
        // (card 019d2e7a) RE-register a canned pty entry (PtyHost.seedCanned) under an EXISTING seeded
        // session id, replacing the one already there. This is the only way a hermetic e2e can drive the
        // same-id RESPAWN path — the thing a real Stop→Resume does — from a browser: a genuine respawn
        // needs a genuine spawn, which this fixture's no-spawn guard forbids by design. The subscriber
        // migration under test is the SAME `adoptSubscribers` chokepoint `spawn()` uses, not a test-only
        // copy of it, so what a spec proves here is the production path. No DB write: the session row
        // already exists and is untouched.
        respawnPty?: { sessionId: string; ptyGeometry?: { cols: number; rows: number }; ptyBytes?: string }[];
        // Card 55de3b68: flip seeded sessions to processState "exited" through the SAME Db.setProcessState a real
        // pty exit calls (a seeded/canned session has no process, so no real exit ever fires) — the only way an e2e
        // can drive an asking-session liveness transition. DB write only; no pty side effects.
        exitSessions?: string[];
        // Enqueue a message straight onto a LIVE session's pty FIFO with a chosen source+kind — the ONLY
        // way an e2e spec can seed a Loom `kind:"warning"` operational nudge (e.g. [loom:worker-idle]) into
        // a session's queue, since the human REST path (POST /input) only ever produces source:"human" +
        // kind:"agent" entries. Delegates to the SAME PtyHost.enqueueStdin the real nudge watchers use, so
        // delivered-vs-held tracks the session's busy state exactly as in prod (arm busy with a prior
        // delivery, then a warning enqueued while busy is HELD in the FIFO). Needs a live pty entry
        // (e.g. a seedCanned session). Used by the warning-delete queue e2e (SessionQueue mutability).
        enqueue?: { sessionId: string; text: string; source?: "human" | "system"; kind?: "warning" | "agent" }[];
        // CLEANUP: archive (leave the live rail) seeded live sessions once a spec is done with them — the
        // e2e worker daemon is SHARED across spec files, so a lingering `live` row would pollute a later
        // spec's GLOBAL "no live sessions" empty-state (e.g. the Usage page's Live-occupancy plane). Sets
        // archived_at (db.archiveSession); an unknown id is a harmless no-op.
        archiveSessions?: string[];
        companionSessions?: {
          id?: string; projectId: string; agentId: string; title?: string;
          // (card 79e030d9) Stamp the row's terminal context-exhaustion mark (the SAME db writer the context
          // watcher uses), so an e2e spec can reach the recycle control without a real exhausted transcript.
          contextExhausted?: boolean;
          // (card e2af6ad7) A LIVE companion session with a canned, no-process pty — the only way an e2e
          // spec can prove the Companion Terminal's watch-only guarantee from the Companion page itself.
          // The default `exited`/`dead` row below leaves the terminal's `/ws/term` attach closed, and
          // TerminalPane's stdin write is gated on `socket.readyState === OPEN` — so a spec asserting
          // "typing put NO stdin frame on the wire" against a dead row passes whether or not the
          // read-only guard works at all. With the socket genuinely OPEN, a broken guard DOES emit.
          // Either key alone registers the entry, exactly as `liveSessions[]`'s own pair does.
          ptyGeometry?: { cols: number; rows: number };
          ptyBytes?: string;
        }[];
        companionConfigs?: {
          sessionId: string; enabled?: boolean; name?: string; botToken?: string; channel?: string;
          allowedChatId?: string; chatScope?: "dm" | "group";
          heartbeatIntervalMinutes?: number; heartbeatPrompt?: string | null;
        }[];
        // Drive a companion's ZERO-REPLY detector by running N REAL completed turns (card 8bda9fc6's e2e).
        // The ONLY way an e2e spec can reach the alert state: it is written by `checkCompanionReplyHealth`
        // off `onTurnCompleted`, which needs a live pty the e2e fixture's no-spawn guard forbids. This runs
        // the EXACT production pair — `incrementTurnSeq` then `checkCompanionReplyHealth` — once per turn,
        // so the spec drives the real detector rather than hand-setting the flag it is meant to assert on.
        companionTurns?: { sessionId: string; turns: number }[];
        // Land a genuine chat_reply for a companion, ENDING whatever zero-reply streak is in progress —
        // `db.recordChatReplyDelivered`, the exact call chat-gateway.ts makes on a successful deliverReply.
        // Lets an e2e prove the alert CLEARS (a one-way latch would pass the "it appears" spec and fail this).
        companionReplyDelivered?: string[];
        // card 1b0df437: a DIRECT `db.setCompanionHome` write, bypassing `validateHomeTarget` (the REST
        // `PUT /api/companion/home` route refuses a home with no live binding) — the ONLY way an e2e spec
        // can reach the "home set, no live binding backing it" state this card's banner surfaces, since
        // every PRODUCTION write path either validates liveness up front or reconciles it away on the next
        // binding mutation. Mirrors `companionConfigs`'s own posture (a direct db write for e2e-only state
        // unreachable through the validated REST surface).
        companionHomes?: { sessionId: string; channel: string; chatId: string }[];
        companionMemories?: { sessionId: string; name: string; content: string }[];
        companionReminders?: { sessionId: string; cron?: string; prompt?: string; label?: string | null; enabled?: boolean }[];
        // Companion chat MESSAGES + conversation boundaries (conversation-history browser e2e, card 59e8e0c9).
        // The ONLY way an e2e spec can seed browsable conversation history: each message is inserted via the
        // real `insertCompanionMessage` (auto-tagged with the session's current open conversation), and each
        // `companionNewConversation` session id runs `startNewCompanionConversation` (archive the open
        // conversation, open the next) — the same archive path a live "/new" takes. Arrays process as whole
        // blocks in a single call, so to interleave (conversation 1 messages → archive → conversation 2
        // messages) a caller makes SEQUENTIAL seed calls (see the e2e fixture's seedCompanionConversations).
        companionMessages?: { sessionId: string; channel?: string; chatId?: string; author: "user" | "companion"; text: string; viaVoice?: boolean; createdAt?: string }[];
        companionNewConversation?: string[];
        // A direct orchestration_events audit row (card 12204d22: the Overview attention merge-card e2e).
        // The ONLY way an e2e spec can drive a `MERGE REQUEST` attention item — useAttention derives it from
        // a LIVE manager's `merge_request` event whose worker is live (lib/attention.ts), which the Overview
        // Attention section now renders as a rich Review-queue card. Inserted via deps.db.appendEvent (the
        // same writer the orchestration MCP uses); NEVER runs a real review/merge. `ts` defaults to now.
        orchestrationEvents?: {
          managerSessionId: string; kind: OrchestrationEventKind;
          workerSessionId?: string | null; taskId?: string | null; detail?: Record<string, unknown>;
        }[];
        // A manager→human DECISION INBOX question (card 8701bdbb, child B e2e). The ONLY way an e2e spec can
        // drive the decision surfaces: inserted via deps.db.insertQuestion (the same writer question_ask
        // uses); NEVER spawns a real ask. `sessionId` should point at a seeded live manager session so the
        // fleet affordance + "jump to live session" resolve. Defaults to a pending, options-less ask.
        questions?: {
          id?: string; sessionId: string; projectId: string;
          // Card 5b22b262 — the immutable FILER, distinct from `sessionId` (the MUTABLE routing target
          // `reparentQuestions` rewrites on every recycle). OMITTED defaults to `sessionId` (the real
          // ask-time default), so every existing seed literal is byte-identical to before. A spec drives
          // the two rendering cases the Requests UI must distinguish by setting it EXPLICITLY: a
          // DIFFERENT session id → the diverged "filed by X · now routed to Y" row; explicit `null` →
          // a legacy pre-column row, which must render as "filer unknown" and NEVER fall back to
          // `sessionId`. `insertQuestion` already honors both (see its own doc); this only forwards.
          filedBySessionId?: string | null;
          // Requests-object generalization (card 695ebab0) — defaults to "decision" (today's exact seed
          // shape) for a spec that doesn't care about the newer types.
          type?: QuestionType; title?: string; body?: string;
          options?: string[] | null; recommendation?: string | null; taskId?: string | null;
          permissionAction?: string | null; permissionScopeHint?: PermissionScope | null; permissionExpiresAt?: string | null;
          credentialEnvVar?: string | null;
          // Ask-time only (card 193de09e) — `insertQuestion` only ever binds `provisionTarget` at insert
          // time; `provisionConnectionId`/`provisionBindingState` are answer-time fields written EXCLUSIVELY
          // by `answerCredentialQuestion` (the human-only answer boundary), so this seed has no field for
          // them — a spec that needs an already-provisioned row must seed pending, then answer it via the
          // real REST route below, not by pre-setting those two here.
          provisionTarget?: ProvisionTarget | null;
          // Grant-fulfilment observation (card 3880f783) — ask-time only, "permission" seeds. Omitted
          // defaults to null (today's status quo, `fulfillment:{state:"unknown"}` on read).
          fulfillmentTarget?: FulfillmentTarget | null;
          state?: "pending" | "answered" | "consumed" | "cancelled"; chosenOption?: string | null; note?: string | null;
          // Optional instant overrides — backdate `answeredAt` to drive the client-side watchdog (an
          // ignored `answered` re-escalating to amber) in a spec, or `createdAt` for a deterministic age.
          createdAt?: string; answeredAt?: string;
          // Stale-Request escalation (card 99d41588) + its durable snooze (card 889ae619, iii-a) — the ONLY
          // way an e2e spec can seed an ALREADY-STALE row directly, since the real path is a
          // staleRequestMinutes-gated IdleWatcher tick a spec can't wait out. Both optional/nullable, same
          // pattern as every other override in this block; a spec that omits them gets today's exact
          // behavior (unescalated, unsnoozed).
          escalatedAt?: string | null; acknowledgedUntil?: string | null;
          // question_cancel/dismiss (card feat(orchestration): question_cancel + dismiss) — a spec seeding
          // state:"cancelled" directly (e.g. to drive the History view) may also set these; otherwise a
          // cancelled seed defaults cancelledBy to "human" and cancelledAt to now, mirroring how "answered"
          // defaults answeredAt.
          cancelledReason?: string | null; cancelledBy?: "agent" | "human";
          // Attachments (epic 7d1d66ab: store 432765ab · serving 8f050b79 · inbox manifest 19b7cf7a) — the
          // ONLY way an e2e spec can seed them: the real path is `question_ask`'s own copy step, which
          // resolves an absolute host path under a project root a spec cannot stage. Writes REAL BYTES into
          // the SAME `questionAttachmentDir` the serving route resolves against, so a seeded attachment is
          // genuinely servable and `available` is derived by the same live `fs.existsSync` as a real one.
          //   `content`/`contentBase64` — the bytes (base64 for a real PNG). Omit BOTH to seed an
          //     UNAVAILABLE row: the record exists, the file does not — the GC'd case (card 6f27469b).
          //   `kind` — defaults to the server's own `deriveAttachmentKind` over `label`; pass it only to
          //     seed a deliberately mismatched row. `sizeBytes` — defaults to the bytes actually written.
          //   `openedAt` — defaults to null (never opened), which the manifest shows as NEW.
          attachments?: {
            label: string; kind?: QuestionAttachmentKind; content?: string; contentBase64?: string;
            sizeBytes?: number; imageDimensions?: { width: number; height: number } | null; openedAt?: string | null;
          }[];
        }[];
        // Project memory (Memory) rows — the ONLY way an e2e spec can seed project_memory for the /memory
        // page (there is no REST/agent write path — writing stays the memory MCP's job). Upserted via the
        // SAME db.upsertProjectMemory the memory_write MCP tool uses; `retrievalCount` (optional) is applied
        // by touching the row that many times (the real retrieval-bump path), so the /memory recall badge +
        // meter render a non-zero usage signal.
        projectMemory?: { projectId: string; key: string; text: string; title?: string; pinned?: boolean; retrievalCount?: number }[];
        // A schedule's deferred state (card 53edd8d5: the Schedules-UI deferred badge e2e) — the ONLY way
        // an e2e spec can drive it, since the real path is a budget-gated Scheduler tick and the e2e daemon
        // boots with the ticker OFF (LOOM_SCHEDULER_ENABLED=0). Calls the SAME db.markDeferred the Scheduler
        // itself uses, so the row round-trips through GET /api/schedules exactly as a real deferral would.
        scheduleDeferrals?: { scheduleId: string; reason?: string; at?: string }[];
        // A project config override written WITHOUT the schema validator (card 12400719 — e.g. its
        // write-time `sessionEnv` dotted-key rejection) — the ONLY way an e2e spec can now reproduce a
        // LEGACY row, one that was stored before that validator shipped and would be refused by every
        // real write route today (PATCH /api/projects/:id/config, project_configure, project_update all
        // run the same `validateProjectConfigOverride`/`validateAgentProjectConfigOverride`). Deep-merges
        // `config` onto the project's existing override (mirrors the real PATCH's default merge grammar)
        // via the SAME `mergeConfigOverride` the route uses, then writes it with `db.setProjectConfig`
        // directly — deliberately bypassing validation, never routed through `setProjectConfigSafe`'s
        // kanbanColumns re-keying since this seed never touches that field.
        rawProjectConfig?: { projectId: string; config: Record<string, unknown> }[];
        // card 40646822's e2e: the ONLY way a hermetic spec can establish Loom's own "trusted mainline
        // branch" baseline for a project/repoKey — a real baseline is otherwise written only by an actual
        // worker landing or the boot-time first-sight sweep, both unreachable from this fixture (no real
        // spawn, and boot already happened before a spec's project exists). Direct db.setMeta write under
        // the SAME mainlineWatermarkKey shape resetMainlineWatermark/checkMainlineMove already read.
        mainlineWatermarks?: { projectId: string; repoKey?: string; branch: string; sha: string }[];
        // (card a56270da) One `ssh_exec` call AS a seeded session, through the SAME `performSshExec` core the
        // task MCP tool calls, reading that session's own row grant. A seeded session has no live pty, so
        // it can never pass the `/mcp*` per-session token + liveness hook; this lets a spec observe what the
        // tool does next (held / refused / dispatched) without minting a token. Each result is echoed in order.
        sshExecCalls?: { sessionId: string; connectionId: string; command: string }[];
        // (card 4e8d6e1c) Agent mail ledger rows for the Connections page's mail log. A send reaches this table only
        // through the mail send service over real SMTP, which a hermetic spec cannot drive, so this writes through the SAME
        // ledger writers the service uses: `reserveMailSend` (generous limits) then `finishMailSend` for a finished
        // send/draft, or `insertMailSendRefusal` for a `refused-*` outcome. `tsAgoMs` back-dates the row.
        mailSendEvents?: {
          sessionId: string; connectionId: string; profileId?: string | null; mode?: "send" | "draft";
          recipients?: string[]; subject?: string; outcome: string; accepted?: number; copy?: string; tsAgoMs?: number;
        }[];
      };
      const usageSampleIds: string[] = [];
      for (const s of b.usageSamples ?? []) {
        if (typeof s.projectId !== "string" || typeof s.sessionId !== "string") {
          return reply.code(400).send({ error: "usageSamples[].projectId and sessionId are required strings" });
        }
        const id = randomUUID();
        deps.db.insertUsageSample({
          id, sessionId: s.sessionId, projectId: s.projectId,
          agentId: s.agentId ?? null, model: s.model ?? null,
          ts: s.ts ?? new Date().toISOString(),
          inputTokens: s.inputTokens ?? 0, outputTokens: s.outputTokens ?? 0,
          cacheCreationTokens: s.cacheCreationTokens ?? 0, cacheReadTokens: s.cacheReadTokens ?? 0,
          costUsd: s.costUsd ?? 0, taskId: s.taskId ?? null,
        });
        usageSampleIds.push(id);
      }
      const runIds: string[] = [];
      for (const r of b.runs ?? []) {
        if (typeof r.projectId !== "string" || typeof r.agentId !== "string") {
          return reply.code(400).send({ error: "runs[].projectId and agentId are required strings" });
        }
        const id = randomUUID();
        const createdAt = r.createdAt ?? new Date().toISOString();
        deps.db.insertRun({
          id, projectId: r.projectId, agentId: r.agentId, sessionId: r.sessionId ?? null,
          keyId: r.keyId ?? null, status: (r.status as RunStatus) ?? "completed",
          input: r.input ?? null, schema: r.schema ?? null, result: r.result ?? null,
          usage: r.usage ?? null, transcriptRef: r.transcriptRef ?? null, error: r.error ?? null,
          webhookUrl: r.webhookUrl ?? null, idempotencyKey: r.idempotencyKey ?? null,
          createdAt, startedAt: r.startedAt ?? createdAt, endedAt: r.endedAt ?? createdAt,
        });
        runIds.push(id);
      }
      // Companion session: a plain, NOT-LIVE (`exited`/`dead`) row on the assistant role — the minimal
      // shape resolveCompanionAgent (the Manage-tab reads) needs: a session whose agentId resolves to a
      // real agent. cwd defaults to the owning project's repoPath (mirrors a real spawn's cwd).
      const companionSessionIds: string[] = [];
      for (const s of b.companionSessions ?? []) {
        if (typeof s.projectId !== "string" || typeof s.agentId !== "string") {
          return reply.code(400).send({ error: "companionSessions[].projectId and agentId are required strings" });
        }
        const project = deps.db.getProject(s.projectId);
        if (!project) return reply.code(400).send({ error: `companionSessions[]: no project ${s.projectId}` });
        const id = typeof s.id === "string" && s.id ? s.id : randomUUID();
        const now = new Date().toISOString();
        // A canned pty entry also makes the row LIVE: a session the terminal can genuinely attach to but
        // whose DB row still says `exited` would be two different stories about the same session, and the
        // page chrome reads the row. Asking for replay is asking for a live session.
        const canned = !!s.ptyGeometry || typeof s.ptyBytes === "string";
        const row: Session = {
          id, projectId: s.projectId, agentId: s.agentId, engineSessionId: null,
          title: s.title ?? null, cwd: project.repoPath,
          processState: canned ? "live" : "exited", resumability: canned ? "resumable" : "dead",
          busy: false, createdAt: now, lastActivity: now, lastError: null, role: "assistant",
        };
        deps.db.insertSession(row);
        if (s.contextExhausted) deps.db.setContextExhausted(id, now, "Context exhausted — seeded by the e2e fixture.");
        if (canned) {
          deps.pty.seedCanned({
            id, cwd: project.repoPath,
            geometry: s.ptyGeometry ?? resolveConfig(project.config).pty,
            bytes: Buffer.from(s.ptyBytes ?? "", "utf8"),
          });
        }
        companionSessionIds.push(id);
      }
      // Companion config row: same upsert the real (human-only) config writer uses, but skipping the
      // `deps.companion?.reconcile()` call that arms the live runtime. An optional `botToken` is encrypted
      // exactly like the real write path so the masked read-back (`tokenConfigured`/`tokenLast4`) behaves
      // identically to a production companion.
      const companionConfigSessionIds: string[] = [];
      for (const c of b.companionConfigs ?? []) {
        if (typeof c.sessionId !== "string") {
          return reply.code(400).send({ error: "companionConfigs[].sessionId is required" });
        }
        deps.db.upsertCompanionConfig({
          sessionId: c.sessionId,
          botTokenBlob: typeof c.botToken === "string" && c.botToken ? encryptSecret(c.botToken, deps.db) : "",
          channel: c.channel ?? IN_APP_CHANNEL,
          allowedChatId: c.allowedChatId ?? "",
          chatScope: c.chatScope ?? "dm",
          heartbeatIntervalMinutes: c.heartbeatIntervalMinutes ?? 0,
          heartbeatPrompt: c.heartbeatPrompt ?? null,
          enabled: c.enabled ?? true,
          name: c.name ?? "",
        });
        companionConfigSessionIds.push(c.sessionId);
      }
      // Companion completed TURNS: `incrementTurnSeq` + `checkCompanionReplyHealth` per turn — byte-for-byte
      // what `onTurnCompleted` does in production (index.ts), minus the pty. Runs AFTER the config loop
      // above so a config seeded in the SAME call is already in place for the detector to gate on.
      let companionTurnsRun = 0;
      for (const t of b.companionTurns ?? []) {
        if (typeof t.sessionId !== "string" || typeof t.turns !== "number") {
          return reply.code(400).send({ error: "companionTurns[].sessionId (string) and .turns (number) are required" });
        }
        for (let i = 0; i < t.turns; i++) {
          deps.db.incrementTurnSeq(t.sessionId);
          checkCompanionReplyHealth(deps.db, t.sessionId);
          companionTurnsRun++;
        }
      }
      for (const sid of b.companionReplyDelivered ?? []) {
        if (typeof sid !== "string") return reply.code(400).send({ error: "companionReplyDelivered[] must be session id strings" });
        deps.db.recordChatReplyDelivered(sid);
      }
      for (const h of b.companionHomes ?? []) {
        if (typeof h.sessionId !== "string" || typeof h.channel !== "string" || typeof h.chatId !== "string") {
          return reply.code(400).send({ error: "companionHomes[].sessionId, channel, and chatId are required strings" });
        }
        deps.db.setCompanionHome(h.sessionId, { channel: h.channel, chatId: h.chatId });
      }
      // Companion memory: authored straight into the companion's OWN MEMORY.md file store (there is no
      // DB table — companion-memory-store.ts is filesystem-backed), the same writer the companion's own
      // memory_author MCP tool calls.
      const companionMemoryNames: string[] = [];
      for (const m of b.companionMemories ?? []) {
        if (typeof m.sessionId !== "string" || typeof m.name !== "string" || typeof m.content !== "string") {
          return reply.code(400).send({ error: "companionMemories[].sessionId, name, and content are required strings" });
        }
        const r = authorCompanionMemory(m.sessionId, m.name, m.content);
        if (!r.ok) return reply.code(400).send({ error: r.error });
        companionMemoryNames.push(m.name);
      }
      // Companion reminders: a direct companion_reminders row (the real writer is the companion's own
      // reminder_* MCP tool — never REST). `route` is left null (no live binding to derive one from);
      // the Manage → Reminders view never reads route, only cron/prompt/label/enabled/nextFireAt.
      const companionReminderIds: string[] = [];
      for (const rem of b.companionReminders ?? []) {
        if (typeof rem.sessionId !== "string") {
          return reply.code(400).send({ error: "companionReminders[].sessionId is required" });
        }
        const id = randomUUID();
        deps.db.insertCompanionReminder({
          id, sessionId: rem.sessionId, cron: rem.cron ?? "0 9 * * *", prompt: rem.prompt ?? "Daily check-in — anything worth surfacing?",
          label: rem.label ?? null, route: null, enabled: rem.enabled ?? true, createdAt: new Date().toISOString(),
        });
        companionReminderIds.push(id);
      }
      // Companion chat messages: a direct `insertCompanionMessage` per row (auto-tagged with the session's
      // current open conversation). `chatId` defaults to the sessionId (the in-app loopback self-address).
      const companionMessageIds: string[] = [];
      for (const m of b.companionMessages ?? []) {
        if (typeof m.sessionId !== "string" || (m.author !== "user" && m.author !== "companion") || typeof m.text !== "string") {
          return reply.code(400).send({ error: "companionMessages[].sessionId, author ('user'|'companion'), and text are required" });
        }
        const id = randomUUID();
        deps.db.insertCompanionMessage({
          id, sessionId: m.sessionId, channel: m.channel ?? IN_APP_CHANNEL, chatId: m.chatId ?? m.sessionId,
          author: m.author, text: m.text, createdAt: m.createdAt ?? new Date().toISOString(), viaVoice: m.viaVoice ?? false,
        });
        companionMessageIds.push(id);
      }
      // Companion conversation boundaries: archive the open conversation + open the next (the "/new" path).
      for (const sid of b.companionNewConversation ?? []) {
        if (typeof sid !== "string") return reply.code(400).send({ error: "companionNewConversation[] must be session id strings" });
        deps.db.startNewCompanionConversation(sid);
      }
      // Live-but-no-PTY session rows (stage 6): inserted directly via deps.db.insertSession — NEVER
      // SessionService.startRun (which spawns a real claude). processState defaults to "live" so it
      // surfaces on the live rail (listAllSessions) + the ProjectTerminals/Terminals live filters;
      // resumability "resumable" mirrors a real live row. `role:"plain"` collapses to NULL (a role-less
      // standalone session).
      const liveSessionIds: string[] = [];
      for (const s of b.liveSessions ?? []) {
        if (typeof s.projectId !== "string" || typeof s.agentId !== "string") {
          return reply.code(400).send({ error: "liveSessions[].projectId and agentId are required strings" });
        }
        const project = deps.db.getProject(s.projectId);
        if (!project) return reply.code(400).send({ error: `liveSessions[]: no project ${s.projectId}` });
        const id = typeof s.id === "string" && s.id ? s.id : randomUUID();
        const now = new Date().toISOString();
        const row: Session = {
          id, projectId: s.projectId, agentId: s.agentId, engineSessionId: null,
          title: s.title ?? null, cwd: project.repoPath,
          processState: (s.processState as ProcessState | undefined) ?? "live",
          resumability: "resumable", busy: s.busy ?? false,
          createdAt: now, lastActivity: now, lastError: s.lastError ?? null,
          role: s.role && s.role !== "plain" ? (s.role as SessionRole) : null,
          parentSessionId: s.parentSessionId ?? null,
          taskId: s.taskId ?? null,
          branch: s.branch ?? null,
          model: s.model ?? null,
          ctxInputTokens: s.ctxInputTokens ?? null,
          harness: s.harness,
          ...(Array.isArray(s.connections) ? { connections: s.connections.filter((c): c is string => typeof c === "string") } : {}),
          ...(s.restrictedTools === true ? { restrictedTools: true } : {}),
        };
        deps.db.insertSession(row);
        liveSessionIds.push(id);
        // (card a53e6bc9) Register a canned no-process pty entry ONLY when the caller asked for faithful
        // replay — a plain chrome-only seed (d01311b6's original shape) stays byte-identical (no pty
        // entry, WS attach still a no-op). Geometry falls back to this project's resolved default so a
        // spec that only cares about bytes doesn't have to know the project's config.
        if (s.ptyGeometry || typeof s.ptyBytes === "string") {
          deps.pty.seedCanned({
            id, cwd: project.repoPath,
            geometry: s.ptyGeometry ?? resolveConfig(project.config).pty,
            bytes: Buffer.from(s.ptyBytes ?? "", "utf8"),
          });
        }
      }
      // Pending wakes — a direct wakes row so the SessionWakes sub-panel has something to render. `wakeAt`
      // defaults ~1h out (a future, uncancelled wake); `route` null (no live companion turn to derive one).
      const wakeIds: string[] = [];
      for (const w of b.wakes ?? []) {
        if (typeof w.sessionId !== "string") {
          return reply.code(400).send({ error: "wakes[].sessionId is required" });
        }
        const id = randomUUID();
        const wake: Wake = {
          id, sessionId: w.sessionId,
          wakeAt: w.wakeAt ?? new Date(Date.now() + 3_600_000).toISOString(),
          note: w.note ?? "seeded wake — e2e", createdAt: new Date().toISOString(),
        };
        deps.db.insertWake(wake);
        wakeIds.push(id);
      }
      // Direct pty-FIFO enqueue with a chosen source+kind — seeds a Loom kind:"warning" nudge (or any
      // combination) into a live session's queue via the SAME PtyHost.enqueueStdin the real watchers use.
      // Processes in array order, so a caller can arm busy with a leading (delivered) entry and then have a
      // trailing warning HELD in the FIFO. Reports delivered/position so the spec can assert it was held.
      const enqueued: { sessionId: string; delivered: boolean; position?: number }[] = [];
      for (const e of b.enqueue ?? []) {
        if (typeof e.sessionId !== "string" || typeof e.text !== "string") {
          return reply.code(400).send({ error: "enqueue[].sessionId and text are required strings" });
        }
        const r = deps.pty.enqueueStdin(e.sessionId, e.text, e.source ?? "system", undefined, undefined, e.kind ?? "warning");
        enqueued.push({ sessionId: e.sessionId, delivered: r.delivered, position: r.position });
      }
      // (card 019d2e7a) Same-id canned respawn — see this key's own declaration above. Resolved against
      // the session's OWN project so the geometry fallback matches what the original seed used.
      const respawnedSessionIds: string[] = [];
      for (const r of b.respawnPty ?? []) {
        if (typeof r.sessionId !== "string") {
          return reply.code(400).send({ error: "respawnPty[].sessionId is required" });
        }
        const session = deps.db.getSession(r.sessionId);
        if (!session) return reply.code(404).send({ error: `respawnPty[]: session ${r.sessionId} not found` });
        const project = deps.db.getProject(session.projectId);
        if (!project) return reply.code(404).send({ error: `respawnPty[]: project ${session.projectId} not found` });
        deps.pty.seedCanned({
          id: r.sessionId, cwd: project.repoPath,
          geometry: r.ptyGeometry ?? resolveConfig(project.config).pty,
          bytes: Buffer.from(r.ptyBytes ?? "", "utf8"),
        });
        respawnedSessionIds.push(r.sessionId);
      }
      for (const sid of b.exitSessions ?? []) {
        if (typeof sid !== "string" || !deps.db.getSession(sid)) return reply.code(404).send({ error: `exitSessions: session ${String(sid)} not found` });
        deps.db.setProcessState(sid, "exited");
      }
      // Cleanup: archive the named sessions (idempotent; a missing row is a no-op). Also drop any
      // `seedCanned` pty entry (card a53e6bc9) — the e2e worker daemon is SHARED across spec files, so a
      // lingering canned entry would otherwise outlive its spec; a session with none is a harmless no-op.
      const archivedSessionIds: string[] = [];
      for (const sid of b.archiveSessions ?? []) {
        if (typeof sid !== "string") continue;
        deps.db.archiveSession(sid);
        deps.pty.dropCanned(sid);
        archivedSessionIds.push(sid);
      }
      // Orchestration audit events — appended straight through deps.db.appendEvent (no review/merge runs).
      // `ts` defaults to now; the attention derivation only needs the newest merge_request per worker.
      const orchestrationEventIds: string[] = [];
      for (const e of b.orchestrationEvents ?? []) {
        if (typeof e.managerSessionId !== "string" || typeof e.kind !== "string") {
          return reply.code(400).send({ error: "orchestrationEvents[].managerSessionId and kind are required strings" });
        }
        const id = randomUUID();
        deps.db.appendEvent({
          id, ts: new Date().toISOString(),
          managerSessionId: e.managerSessionId, workerSessionId: e.workerSessionId ?? null,
          taskId: e.taskId ?? null, kind: e.kind, detail: e.detail,
        });
        orchestrationEventIds.push(id);
      }
      const questionIds: string[] = [];
      for (const q of b.questions ?? []) {
        if (typeof q.sessionId !== "string" || typeof q.projectId !== "string") {
          return reply.code(400).send({ error: "questions[].sessionId and projectId are required strings" });
        }
        const id = q.id ?? randomUUID();
        // @decision 19b7cf7a — validate an explicitly-supplied `id` against QUESTION_ID_RE BEFORE the
        // attachment block below reaches the filesystem with it: `questionAttachmentDir("../../x")`
        // resolves a store dir outside <LOOM_HOME>/attachments/ and would be mkdirSync'd + written into.
        //
        // Checked unconditionally (not only when `attachments` is present) so the one value that can reach
        // fs is never gated by a narrower rule than the one that reaches the DB; a generated randomUUID()
        // always matches, so every existing caller is unaffected. Same posture as the GET/POST attachment
        // routes, which validate both ids before any DB or fs access.
        if (!QUESTION_ID_RE.test(id)) {
          return reply.code(400).send({ error: "questions[].id must be a v4 uuid" });
        }
        const state = q.state ?? "pending";
        const now = new Date().toISOString();
        // Stage the seeded attachments into the REAL store dir (see the seed body type's own doc above for
        // the field contract): the manifest UI reads `available` from a live existsSync against exactly
        // this path, and the serving route streams from it, so a seeded attachment has to be a real file or
        // the spec would only be exercising a hand-set flag. `storedFilename` is minted the same
        // `${i}-${sanitizeBasename(label)}` way `prepareQuestionAttachments` mints it, so the serving
        // route's own containment re-check sees the shape it expects. Omitting both byte fields writes NO
        // file — the deliberately UNAVAILABLE row.
        const attachmentInputs = q.attachments ?? [];
        // EVERY entry is validated before ANY of them is written: a bad label at index 3 would otherwise
        // be rejected only after 0-2 had already landed real files in the store, leaving orphans behind a
        // request row that was never inserted.
        for (let i = 0; i < attachmentInputs.length; i++) {
          const label = attachmentInputs[i]?.label;
          if (typeof label !== "string" || label.length === 0) {
            return reply.code(400).send({ error: `questions[].attachments[${i}].label is a required non-empty string` });
          }
        }
        const seededAttachments: StoredQuestionAttachment[] = [];
        if (attachmentInputs.length > 0) {
          const dir = questionAttachmentDir(id);
          fs.mkdirSync(dir, { recursive: true });
          attachmentInputs.forEach((a, i) => {
            const storedFilename = `${i}-${sanitizeBasename(a.label)}`;
            let written: number | null = null;
            if (typeof a.contentBase64 === "string" || typeof a.content === "string") {
              const bytes = typeof a.contentBase64 === "string"
                ? Buffer.from(a.contentBase64, "base64")
                : Buffer.from(a.content as string, "utf8");
              fs.writeFileSync(path.join(dir, storedFilename), bytes);
              written = bytes.byteLength;
            }
            seededAttachments.push({
              id: String(i),
              label: a.label,
              kind: a.kind ?? deriveAttachmentKind(storedFilename),
              sizeBytes: a.sizeBytes ?? written ?? 0,
              imageDimensions: a.imageDimensions ?? null,
              storedFilename,
              // The asker's own absolute source path. Internal-only (toQuestion never maps it onto the
              // public shape), so a seed's synthetic value can never leak into what the UI reads.
              originalPath: path.join(dir, storedFilename),
              openedAt: a.openedAt ?? null,
            });
          });
        }
        deps.db.insertQuestion({
          id, sessionId: q.sessionId,
          // Card cb7d6998 / 5b22b262 — an OMITTED filer defaults to the seeded sessionId (mirroring the
          // real ask-time default), while an explicit value is honored verbatim: a DIFFERENT id seeds the
          // diverged row, and `null` seeds a legacy pre-column row that must render "filer unknown".
          // `insertQuestion` applies the same undefined→sessionId default at runtime, but `Question`
          // types this field as required, so the coercion is spelled out here rather than passing
          // `undefined` through — same rule, stated where the type demands it.
          filedBySessionId: q.filedBySessionId === undefined ? q.sessionId : q.filedBySessionId,
          projectId: q.projectId, type: q.type ?? "decision",
          title: q.title ?? "Seeded decision", body: q.body ?? "",
          options: q.options ?? null, recommendation: q.recommendation ?? null, taskId: q.taskId ?? null,
          permissionAction: q.permissionAction ?? null, permissionScopeHint: q.permissionScopeHint ?? null,
          permissionExpiresAt: q.permissionExpiresAt ?? null, credentialEnvVar: q.credentialEnvVar ?? null,
          // Answer-time-only derived field (card 82b22817) — insertQuestion never writes it; a spec
          // needing one non-null seeds pending, then answers via the real REST route (same as every other
          // answer-time field's own comment above).
          credentialByteLength: null,
          // provisionConnectionId/provisionBindingState and decidedScope/decidedExpiresAt are ALL
          // answer-time-only (see the seed body type's own comment above) — always the pre-answer defaults
          // here; insertQuestion itself never writes any of them regardless of what's passed. A spec that
          // needs an already-decided permission row seeds pending, then answers it via the real REST route.
          provisionTarget: q.provisionTarget ?? null, fulfillmentTarget: q.fulfillmentTarget ?? null,
          provisionConnectionId: null, provisionBindingState: "none",
          decidedScope: null, decidedExpiresAt: null,
          state, chosenOption: q.chosenOption ?? null, note: q.note ?? null,
          createdAt: q.createdAt ?? now,
          answeredAt: q.answeredAt ?? (state === "answered" || state === "consumed" ? now : null),
          consumedAt: state === "consumed" ? now : null,
          cancelledReason: state === "cancelled" ? (q.cancelledReason ?? null) : null,
          cancelledBy: state === "cancelled" ? (q.cancelledBy ?? "human") : null,
          cancelledAt: state === "cancelled" ? now : null,
          // Card 99d41588 / 889ae619 — always unescalated/un-snoozed AT INSERT TIME (insertQuestion's own
          // INSERT never binds either column — see their own docs); a seeded escalatedAt/acknowledgedUntil
          // is applied as a SEPARATE write below, through the SAME markQuestionEscalated/acknowledgeQuestion
          // the real IdleWatcher tick / acknowledge route use, not by widening the INSERT.
          escalatedAt: null, acknowledgedUntil: null,
          // Card 54007ab7 — same posture: insertQuestion's INSERT never binds read_at either, always
          // unread at insert time. A spec needing an already-read row marks it via markQuestionsRead.
          readAt: null,
          // Card f549a0ae — likewise never bound by INSERT; always null at insert time.
          dismissedAt: null,
          // Card 432765ab — `insertQuestion` reads attachments from its own SEPARATE 2nd param, never
          // from this field, so this stays `[]` even when a spec DID seed some (card 19b7cf7a): the
          // staged `seededAttachments` go through that 2nd param below.
          attachments: [],
        }, seededAttachments);
        // Card 99d41588 / 889ae619 — apply a seeded escalatedAt/acknowledgedUntil as a follow-up write
        // through the REAL setters (markQuestionEscalated / acknowledgeQuestion), the ONLY way an e2e spec
        // can seed an ALREADY-STALE (and optionally already-snoozed) row directly — the real escalation path
        // is a staleRequestMinutes-gated IdleWatcher tick a spec can't wait out. Omitted (undefined) on both
        // ⇒ today's exact behavior (unescalated, unsnoozed); markQuestionEscalated's own `state='pending' AND
        // escalated_at IS NULL` guard is satisfied here since the row was JUST inserted with neither set.
        if (q.escalatedAt !== undefined && q.escalatedAt !== null) deps.db.markQuestionEscalated(id, q.escalatedAt);
        if (q.acknowledgedUntil !== undefined) deps.db.acknowledgeQuestion(id, q.acknowledgedUntil);
        questionIds.push(id);
      }
      // Project memory (Memory) rows — upserted via db.upsertProjectMemory (the memory_write path), then
      // retrieval-bumped `retrievalCount` times (touchProjectMemoryRetrieved, the real usage-count path) so
      // the /memory page renders a genuine recall signal. No agent/REST write surface exists, so this seed is
      // the only way an e2e can populate the read.
      const projectMemoryIds: string[] = [];
      for (const m of b.projectMemory ?? []) {
        if (typeof m.projectId !== "string" || typeof m.key !== "string" || typeof m.text !== "string") {
          return reply.code(400).send({ error: "projectMemory[].projectId, key, and text are required strings" });
        }
        const project = deps.db.getProject(m.projectId);
        if (!project) return reply.code(400).send({ error: `projectMemory[]: no project ${m.projectId}` });
        const maxNotes = resolveConfig(project.config).memory.maxNotes;
        const row = deps.db.upsertProjectMemory(m.projectId, { key: m.key, title: m.title, text: m.text, pinned: m.pinned }, maxNotes);
        // Card ea5fb00a — the store boundary rejects an ESC/C0/C1 control byte in any free-text field
        // (same check the real memory_write path hits); an e2e spec that tries to seed one gets a 400
        // naming the byte class + position, not a silent write or a 500.
        if ("rejected" in row) return reply.code(400).send({ error: row.error });
        const bumps = Math.max(0, Math.floor(m.retrievalCount ?? 0));
        if (bumps > 0) deps.db.touchProjectMemoryRetrieved(Array.from({ length: bumps }, () => row.id));
        projectMemoryIds.push(row.id);
      }
      const scheduleDeferralIds: string[] = [];
      for (const d of b.scheduleDeferrals ?? []) {
        if (typeof d.scheduleId !== "string") {
          return reply.code(400).send({ error: "scheduleDeferrals[].scheduleId is a required string" });
        }
        if (!deps.db.getSchedule(d.scheduleId)) return reply.code(400).send({ error: `scheduleDeferrals[]: no schedule ${d.scheduleId}` });
        deps.db.markDeferred(d.scheduleId, d.at ?? new Date().toISOString(), d.reason ?? "manager cap (3) reached");
        scheduleDeferralIds.push(d.scheduleId);
      }
      const rawProjectConfigIds: string[] = [];
      for (const rc of b.rawProjectConfig ?? []) {
        if (typeof rc.projectId !== "string" || typeof rc.config !== "object" || rc.config === null) {
          return reply.code(400).send({ error: "rawProjectConfig[].projectId and config are required" });
        }
        const project = deps.db.getProject(rc.projectId);
        if (!project) return reply.code(400).send({ error: `rawProjectConfig[]: no project ${rc.projectId}` });
        const merged = mergeConfigOverride(project.config, rc.config as ProjectConfigOverride);
        deps.db.setProjectConfig(rc.projectId, merged);
        rawProjectConfigIds.push(rc.projectId);
      }
      const mainlineWatermarkIds: string[] = [];
      for (const w of b.mainlineWatermarks ?? []) {
        if (typeof w.projectId !== "string" || typeof w.branch !== "string" || typeof w.sha !== "string") {
          return reply.code(400).send({ error: "mainlineWatermarks[].projectId, branch and sha are required strings" });
        }
        const repoKey = w.repoKey ?? "primary";
        deps.db.setMeta(mainlineWatermarkKey(w.projectId, repoKey), JSON.stringify({ branch: w.branch, sha: w.sha }));
        mainlineWatermarkIds.push(`${w.projectId}:${repoKey}`);
      }
      const sshExecResults: unknown[] = [];
      for (const c of b.sshExecCalls ?? []) {
        const session = typeof c.sessionId === "string" ? deps.db.getSession(c.sessionId) : undefined;
        if (!session) return reply.code(400).send({ error: "sshExecCalls[].sessionId must name an existing session" });
        const guard = resolveConfig(undefined, deps.db.getPlatformConfig()).platform.connections;
        sshExecResults.push(await performSshExec({ db: deps.db, sessionId: session.id, projectId: session.projectId, guard }, session.connections ?? [], { connectionId: c.connectionId, command: c.command }));
      }
      const mailSendEventIds: string[] = [];
      for (const m of b.mailSendEvents ?? []) {
        if (typeof m.sessionId !== "string" || typeof m.connectionId !== "string" || typeof m.outcome !== "string") {
          return reply.code(400).send({ error: "mailSendEvents[].sessionId, connectionId and outcome are required strings" });
        }
        const id = randomUUID();
        const now = Date.now() - (typeof m.tsAgoMs === "number" ? m.tsAgoMs : 0);
        const base = { id, now, sessionId: m.sessionId, profileId: m.profileId ?? null, connectionId: m.connectionId, mode: m.mode ?? "send", recipients: m.recipients ?? [], subject: m.subject ?? "" };
        if (m.outcome.startsWith("refused-")) {
          deps.db.insertMailSendRefusal({ ...base, outcome: m.outcome });
        } else {
          const big = 1_000_000;
          const r = deps.db.reserveMailSend({ ...base, dupKey: id, limits: { perSession: big, perProfile: big, perConnection: big, windowMs: 3_600_000, dupWindowMs: 60_000 } });
          if (!r.ok) return reply.code(400).send({ error: `mailSendEvents[]: reserve refused (${r.reason})` });
          if (m.outcome !== "attempting") deps.db.finishMailSend(id, { now, outcome: m.outcome, accepted: m.accepted, copy: m.copy });
        }
        mailSendEventIds.push(id);
      }
      return reply.code(201).send({
        ok: true, usageSampleIds, runIds,
        companionSessionIds, companionConfigSessionIds, companionMemoryNames, companionReminderIds, companionTurnsRun,
        companionMessageIds,
        liveSessionIds, wakeIds, enqueued, respawnedSessionIds, archivedSessionIds, orchestrationEventIds, questionIds,
        projectMemoryIds, scheduleDeferralIds, rawProjectConfigIds, mainlineWatermarkIds, sshExecResults, mailSendEventIds,
      });
    });

    // Deterministic dead-session-sweep trigger (card 4baa7a08): integration-e2e.mjs's dead-session
    // grey-out check had no way to force `sweepDeadSessions` to run on demand — in production it fires
    // ONLY at boot (index.ts) or via the chokidar-debounced `watchClaudeProjects` watcher
    // (sessions/liveness.ts, 1500ms debounce off a `.jsonl` unlink) — so the test had to poll a 12s
    // wall-clock window waiting for the watcher to notice. The response is sent once `sweepDeadSessions`
    // has settled, so the test needs no polling and no timing bound. This calls the
    // SAME production sweep the boot path and the watcher call, not a parallel reimplementation. Same
    // trust posture as `/internal/test/seed` immediately above: gated on BOTH `inTestMode()` (so it's
    // absent from a real end-user daemon's route table entirely) AND loopback.
    app.post("/internal/test/sweep-dead-sessions", async (req, reply) => {
      if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
      return reply.send({ ok: true, marked: await sweepDeadSessions(deps.db) });
    });

    // Card a5ecb6fd: `GET /api/projects` now masks `config.sessionEnv` values, so an e2e spec asserting
    // what actually PERSISTED (not what the listing route renders) needs its own oracle. Direct DB read,
    // never redacted — same trust posture as `/internal/test/seed`/`sweep-dead-sessions` above: gated on
    // BOTH `inTestMode()` AND loopback, structurally absent from a real end-user daemon.
    app.get("/internal/test/projects/:id/raw-config", async (req, reply) => {
      if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
      const id = (req.params as { id: string }).id;
      const project = deps.db.getProject(id);
      if (!project) return reply.code(404).send({ error: "project not found" });
      return reply.send({ config: project.config });
    });

    // Card 280b1e44: mints a valid /mcp* credential for a session row a test fixture seeded DIRECTLY into
    // the DB (no real pty — see PtyHost.registerTestMcpSession's own doc for why a full fake Live is
    // deliberately NOT constructed here). Same trust posture as every other /internal/test/* route: gated
    // on BOTH inTestMode() AND loopback, structurally absent from a real end-user daemon's route table.
    // Refuses (404) when the underlying seam itself refuses (a REAL Live/CodexLive already exists for this
    // id — never let a test shadow a genuine spawn's own token).
    app.post("/internal/test/mcp-session/:sessionId", async (req, reply) => {
      if (classOf(req).kind !== "loopback") return reply.code(403).send("forbidden");
      const { sessionId } = req.params as { sessionId: string };
      const mcpToken = deps.pty.registerTestMcpSession?.(sessionId);
      if (!mcpToken) return reply.code(404).send({ error: "could not register a test mcp session (real session already live, or not in test mode)" });
      return reply.send({ mcpToken });
    });
  }

  // --- REST: read ---
  app.get("/api/projects", async () => deps.db.listProjects().map(redactSessionEnvForRead));

  // --- Platform home discovery (Platform Manager P6): the reserved "Loom Platform" project + its
  // agents (the Platform Lead + Auditor), surfaced to the dedicated Platform UI section. The reserved
  // project is HIDDEN from the ordinary picker (GET /api/projects excludes reserved), so this READ-ONLY
  // endpoint is the one way the web discovers it. NO write/elevated capability lives here — the human
  // spawn/stop/schedule controls reuse the EXISTING agent-session, stop, and schedule REST routes.
  // Card 8d82be67: a 404 here is NOT a transient/boot-only state — it's the PERMANENT response on every
  // non-LOOM_DEV shipping install, because the platform-tier dev home never seeds there at all. Four web
  // consumers (Platform.tsx, Projects.tsx, Skills.tsx, MissionControl.tsx — all sharing the `["platformHome"]`
  // query key) poll this route purely to read that absence as their "is this a dev install" edition signal,
  // so a 404 response made Chromium log a console.error on every one of those pages, forever, for every
  // end user. Changed to ALWAYS 200, with `project: null` standing in for "no dev home" — the EXACT shape
  // every consumer already treats identically to the old 404 (`!!data?.project` / optional-chained
  // `.project?.id`), so this is response-shape-only: no consumer's branching logic changed. Mirrors the
  // sibling `GET /api/setup/home` below, which is ungated and so already always 200s. ---
  app.get("/api/platform/home", async () => {
    // MARKER-SCOPED (card 5dff8d08): resolve the Platform home via resolvePlatformHome, NOT a bare
    // `.find(reserved)` or a name compare. A second reserved home (the ungated "Platform" setup home) now
    // coexists, so "the one reserved project" is ambiguous and could return the setup home instead of Loom
    // Platform; and a name-only lookup silently stops finding this home the moment a human renames it via
    // PATCH /api/projects/:id. The setup home has its own discovery route below (GET /api/setup/home).
    const found = resolveLivePlatformHome(deps.db);
    if (!found) return { project: null, agents: [], liveSessions: [] };
    // Card 6bfc3bfb: redact sessionEnv on this reserved project like GET /api/projects — Platform.tsx
    // never reads config.sessionEnv back out of this response (it only reads project.reserved/name/id).
    const project = redactSessionEnvForRead(found);
    const agents = deps.db.listAgents(project.id);
    // LIVE-SESSION INFO: surface each platform agent's currently-LIVE sessions as a per-agent LIST, so the
    // UI can show how many Leads/Auditors are live and offer Resume/Attach. Multiple live Leads may coexist
    // (Spawn is create-only), so this is an informational roll-up, NOT a duplicate-Lead guard. Sourced from
    // db.liveSessions — the canonical live-over-recency query — so a recently-STOPPED session can NEVER mask
    // an idle-but-LIVE one. Each entry is a light summary (no transcript/cwd/branch); `role` distinguishes
    // ("platform" = Lead, "auditor" = Auditor) and `agentId` lets a consumer roll up per-agent counts.
    const liveSessions = agents.flatMap((a) =>
      deps.db.liveSessions(a.id).map((s) => ({
        id: s.id, agentId: s.agentId, role: s.role,
        processState: s.processState, busy: s.busy,
        createdAt: s.createdAt, lastActivity: s.lastActivity,
      })),
    );
    return { project, agents, liveSessions };
  });

  // --- Setup home discovery (Setup Assistant E1-7): the reserved "Platform" setup project + its Setup
  // Assistant agent(s), surfaced to the dedicated Setup page AND the project picker (this home is hidden
  // from GET /api/projects, so this READ-ONLY route is how the web discovers it). MIRRORS /api/platform/home
  // but MARKER-SCOPED (card 5dff8d08) to the SETUP home via resolveSetupHome — the setup home must NEVER
  // be returned by a Platform-home lookup, nor vice-versa, and must keep resolving even after a human
  // renames either home via PATCH /api/projects/:id. Unlike the platform home this is UNGATED (the setup
  // home seeds for every loomctl user, no LOOM_DEV). READ-ONLY: the human attach/stop controls reuse the
  // EXISTING agent-session + stop REST routes; the web fetches this to find + attach the Setup Assistant
  // session (liveSessions lets it reuse an already-live one instead of minting a duplicate). 404 only if
  // no setup home exists (impossible after boot-seed). ---
  app.get("/api/setup/home", async (_req, reply) => {
    const foundSetup = resolveLiveSetupHome(deps.db);
    if (!foundSetup) return reply.code(404).send({ error: "no reserved setup home" });
    // Card 6bfc3bfb: redact sessionEnv on this reserved project like GET /api/platform/home above —
    // nothing in the setup UI reads config.sessionEnv back out of this response.
    const project = redactSessionEnvForRead(foundSetup);
    const agents = deps.db.listAgents(project.id);
    const liveSessions = agents.flatMap((a) =>
      deps.db.liveSessions(a.id).map((s) => ({
        id: s.id, agentId: s.agentId, role: s.role,
        processState: s.processState, busy: s.busy,
        createdAt: s.createdAt, lastActivity: s.lastActivity,
      })),
    );
    // Card b2b69ec8 (M3): the ONE server-side authority for "which agent is the home's operator, and
    // what spawn role would it actually run under" — `resolveHomeLeadAgent` (the SAME helper
    // `startPlatformLead`/`resume()`/`migrateSetupHomeToLead` already resolve through), never a
    // client-side re-derivation by list order or name. `role` is "platform" only when this exact agent
    // is the SANCTIONED Lead (current bound profile role IS "platform" — `isSanctionedPlatformLeadAgent`,
    // the same check `startPlatformLead` itself enforces); otherwise "setup" (a not-yet-upgraded or
    // customized operator). Both null when no operator agent resolves at all (e.g. a dev install, where
    // `resolveHomeLeadAgent` is always undefined — the dev Lead lives in the separate platform home).
    const leadAgent = resolveHomeLeadAgent(deps.db);
    const resolvedLead: { agentId: string | null; role: "platform" | "setup" | null } = leadAgent
      ? { agentId: leadAgent.id, role: isSanctionedPlatformLeadAgent(deps.db, leadAgent.id) ? "platform" : "setup" }
      : { agentId: null, role: null };
    // Card de790214: the seeded standing agents' ids, from the pure marker resolver (never a name match) —
    // the web identifies the Workspace Auditor by this instead of by its display name.
    const seededAgentIds = {
      workspaceAuditor: resolveSeededHomeAgent(deps.db, foundSetup, SETUP_HOME_WORKSPACE_AUDITOR_AGENT_ID_KEY)?.id ?? null,
      companion: resolveSeededHomeAgent(deps.db, foundSetup, SETUP_HOME_COMPANION_AGENT_ID_KEY)?.id ?? null,
    };
    return { project, agents, liveSessions, resolvedLead, seededAgentIds };
  });

  // --- Workflow templates (Guided Onboarding & Templates, onboarding C3): the HUMAN-only REST mirror of
  // the agent-facing template_list/template_apply MCP tools (mcp/setup.ts, onboarding C2). Same trust
  // posture as the other setup REST writers (project rename/archive, agent endpoint flag, etc.) — loopback,
  // human-only, NO MCP router (orchestration/platform/setup/audit) exposes these paths. This is the backend
  // the web setup wizard (C5) consumes directly, in parallel with the agent-facing tool pair from C2. ---
  app.get("/api/setup/templates", async () =>
    WORKFLOW_TEMPLATES.map((t) => ({
      name: t.name,
      description: t.description,
      agents: t.agents.map((a) => ({ name: a.name, profileName: a.profileName })),
      // Board-seed summary (card count + title(s)) so the wizard's pre-apply Review screen can show
      // exactly what will be seeded, instead of only learning it from the apply response (Done screen).
      boardSeed: { count: t.boardSeed.length, titles: t.boardSeed.map((c) => c.title) },
    })));

  // Guided Onboarding wizard "Create new" (follow-up to C5, card 07981d27): the HUMAN-only REST mirror of
  // the agent-facing project_init MCP tool (mcp/setup.ts) — creates a BRAND-NEW project directory confined
  // to the SANCTIONED workspace base. REUSES bootstrapProjectDir (setup/bootstrap.ts) — the SAME
  // confinement + traversal/escape rejection project_init uses — rather than a second implementation.
  // The caller never supplies a host path: the dir is derived from `name` (or an explicit `dirName`),
  // confined under WORKSPACE_ROOT. kind "git" (default) `git init`s a code repo; kind "vault" leaves a
  // plain notes folder. Same trust posture as the other setup REST writers — loopback, human-only, NO MCP
  // router (orchestration/platform/setup/audit) exposes this path.
  app.post("/api/setup/project-init", async (req, reply) => {
    const b = (req.body ?? {}) as { name?: string; kind?: "git" | "vault"; dirName?: string; config?: ProjectConfigOverride; referenceRepos?: unknown; noGateByDesign?: unknown; denyGlobs?: unknown; repos?: unknown };
    if (!b.name || !b.name.trim()) return reply.code(400).send({ error: "name required" });
    const isGit = (b.kind ?? "git") === "git";
    // Card 5ba4412d review follow-up (round 3, finding 3): resolve the WOULD-BE target BEFORE bootstrapping
    // (resolveProjectInitTarget — the SAME pure leaf/confinement logic bootstrapProjectDir uses internally,
    // so there's nothing to drift out of sync), so the shared validation below can run — and refuse —
    // BEFORE anything is created on disk. A refused init must never leave a stray directory behind.
    const targetCheck = resolveProjectInitTarget({ name: b.name, dirName: b.dirName });
    if (!targetCheck.ok) return reply.code(400).send({ error: targetCheck.error });
    const vaultPath = isGit ? "" : targetCheck.target;
    // Card 793010d9 — referenceRepos/noGateByDesign/denyGlobs/repos/config/triple-containment/pin
    // pre-flight all run through the ONE shared create-input validator (projects/create-input.ts); see
    // that module's own doc for the chain and why it exists. `pairingIsIntentional: !isGit` matches the
    // vault-only create branch elsewhere: kind "vault" makes the created dir BOTH repoPath and vaultPath
    // by construction, never a user-supplied alias.
    const projectId = randomUUID();
    const createCheck = await validateProjectCreateInput(deps.db, b, { projectId, repoPath: targetCheck.target, vaultPath, pairingIsIntentional: !isGit });
    if (!createCheck.ok) return reply.code(createCheck.status).send({ error: createCheck.error });
    const { referenceRepos, noGateByDesign, denyGlobs, repos, repoGateWarning, config } = createCheck.value;
    const boot = await bootstrapProjectDir({ name: b.name, dirName: b.dirName, git: isGit });
    if (!boot.ok) return reply.code(400).send({ error: boot.error });
    const project: Project = {
      // kind "git": no vault bound (never defaulted to the fresh code repo — that would make the vault
      // auto-committer watch + auto-commit it, card a247ab11). kind "vault": the created dir IS the vault.
      id: projectId, name: b.name, repoPath: boot.dir, vaultPath,
      config, createdAt: new Date().toISOString(), archivedAt: null,
      reserved: false, // a wizard-created project is never a reserved/system one (boot-seed only)
      referenceRepos,
      noGateByDesign,
      denyGlobs,
      repos,
      vaultOnly: !isGit, // kind "vault": the created dir IS the vault, no separate repo
    };
    // @decision 3a5c5d4a (round 6, S-3) — backstop: the pre-flight above closes the common case, but
    // insertProject re-checks internally (fail-closed against a race between the two). A stray dir in
    // this narrow race window is an accepted residual — see the round-6 record section.
    // @decision 87b1c8a1 — the catch below narrows on CommondirPinConflictError (409); any other throw
    // is a real internal fault and propagates as a real 500.
    try { deps.db.insertProject(project); } catch (e) { if (e instanceof CommondirPinConflictError) return reply.code(409).send({ error: e.message }); throw e; }
    // Card ce9a3a91: redact sessionEnv on BOTH exits below like the other project-returning WRITE routes
    // (0c5d6851) — nothing in the setup wizard reads config.sessionEnv back out of this response.
    // Same bind-time commit-identity advisory as project_init: never blocks the create (already persisted).
    const projectRead = redactSessionEnvForRead(project);
    if (isGit) {
      const identity = await checkCommitIdentity(boot.dir);
      if (identity.warning) return reply.code(201).send({ ...projectRead, identityWarning: identity.warning, ...(repoGateWarning ? { warning: repoGateWarning } : {}) });
    }
    return reply.code(201).send(repoGateWarning ? { ...projectRead, warning: repoGateWarning } : projectRead);
  });

  app.post("/api/setup/templates/apply", async (req, reply) => {
    const b = (req.body ?? {}) as { projectId?: string; templateName?: string };
    if (!b.projectId || !b.templateName) return reply.code(400).send({ error: "projectId and templateName required" });
    const project = deps.db.getProject(b.projectId);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const template = findWorkflowTemplate(b.templateName);
    if (!template) return reply.code(400).send({ error: `unknown workflow template: "${b.templateName}"` });
    try {
      // @decision 3de74275 — `humanAuthorized: true` is this route's OWN opt-out of applyWorkflowTemplate's
      // otherwise fail-closed FIELD check — ONE of exactly two allowed call sites (the other: the
      // companion auto-clone route above). The ROLE check still applies here, unconditionally.
      return reply.code(201).send(applyWorkflowTemplate(deps.db, template, b.projectId, { humanAuthorized: true }));
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  // --- Loom-managed skills (the UI-editable skill store; delivered to sessions project-local) ---
  app.get("/api/skills", async () => listSkills());
  app.get("/api/skills/:name", async (req, reply) => {
    const { name } = req.params as { name: string };
    const s = readSkill(name);
    if (!s) return reply.code(404).send({ error: "skill not found" });
    // Same field, same omit-when-clean convention, as the list response above (card 87a51903) — added
    // HERE rather than inside `readSkill()` on purpose: that helper is also the MCP skill_read/skill_edit
    // and user-audit read path, and this is a UI disclosure, not something those contracts asked for.
    return { ...s, ...permissionWideningField(s.content) };
  });
  app.post("/api/skills", async (req, reply) => {
    const b = (req.body ?? {}) as { name?: string; content?: string };
    if (!b.name || !isValidSkillName(b.name)) return reply.code(400).send({ error: "invalid skill name (kebab-case: a-z, 0-9, -)" });
    if (readSkill(b.name)) return reply.code(409).send({ error: "skill already exists" });
    // card 509176c8: stamp "human" — this REST route is the Skills UI's own write path, never agent-
    // reachable (an agent's only skill-write surface is the MCP tools, which stamp "agent" instead), so
    // skills/inject.ts can keep delivering a human-authored user skill to a locked role under the
    // deliver-all default.
    writeSkill(b.name, b.content ?? skillTemplate(b.name), "human");
    return reply.code(201).send({ name: b.name });
  });
  app.put("/api/skills/:name", async (req, reply) => {
    const { name } = req.params as { name: string };
    const b = (req.body ?? {}) as { content?: string };
    if (typeof b.content !== "string") return reply.code(400).send({ error: "content required" });
    if (!writeSkill(name, b.content, "human")) return reply.code(400).send({ error: "invalid skill name" });
    return { ok: true };
  });
  app.delete("/api/skills/:name", async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!isValidSkillName(name)) return reply.code(400).send({ error: "invalid skill name" });
    deleteSkill(name);
    return { ok: true };
  });
  // Restore a bundled skill to its shipped version (discards UI edits + re-syncs the base snapshot, so
  // mine=base=shipped) — the explicit destructive discard. 404 if the skill isn't bundled (nothing to reset to).
  app.post("/api/skills/:name/reset", async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!isValidSkillName(name)) return reply.code(400).send({ error: "invalid skill name" });
    const result = resetSkillToBundled(name);
    if (result === false) return reply.code(404).send({ error: "no bundled version for this skill" });
    // `result` is `true` (clean) or `{error:"provenance-stamp-failed"}` (content reset, stamp didn't
    // land — see resetSkillToBundled's own doc). The latter must never read as "no bundled version": the
    // content IS reset; only the provenance record lags.
    if (result !== true) return reply.code(500).send({ error: "reset to the bundled version, but failed to record its provenance as human-reviewed — retry to re-stamp it" });
    return readSkill(name);
  });
  // "What shipped changed" since the user's last sync: base + current shipped asset, for the web to render
  // the incoming base→shipped diff next to "update available". 404 if not a bundled skill. ALSO carries
  // `files` — the per-file (SKILL.md + references/** + scripts/**) flag summary, content-free so this
  // stays cheap; the web fetches one file's CONTENT on demand via /file-diff below.
  app.get("/api/skills/:name/update-diff", async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!isValidSkillName(name)) return reply.code(400).send({ error: "invalid skill name" });
    const d = skillUpdateDiff(name);
    if (!d) return reply.code(404).send({ error: "no bundled version for this skill" });
    return d;
  });
  // The CONTENT tier of the compare view: all three versions (base/mine/shipped) of ONE tracked file,
  // fetched only when the user expands that file's row. `path` is validated by MEMBERSHIP in the live
  // server-derived tracked-file set — the caller names a choice from that set, never a path — so
  // traversal, absolute paths, and untracked files all 404 through the same check.
  // `shippedHash` in the response is the token /file-resolve requires back (see its TOCTOU guard).
  app.get("/api/skills/:name/file-diff", async (req, reply) => {
    const { name } = req.params as { name: string };
    const { path: relPath } = (req.query ?? {}) as { path?: string };
    if (!isValidSkillName(name)) return reply.code(400).send({ error: "invalid skill name" });
    if (typeof relPath !== "string" || !relPath) return reply.code(400).send({ error: "path required" });
    const d = skillFileDiff(name, relPath);
    if (!d) return reply.code(404).send({ error: "not a tracked file of this skill" });
    return d;
  });
  // Resolve ONE diverged reference/script file — the non-destructive escape from a customized file with
  // a pending update, whose badge otherwise never clears (advancePristineExtraFiles rightly refuses to
  // overwrite the edit, leaving only Reset's whole-directory discard).
  //   take:"mine"    — keep the user's file byte-identical, advance base := shipped. Discards NOTHING.
  //   take:"shipped" — take shipped (backing up the overwritten content first). One file, never the dir.
  // `shippedHash` is REQUIRED and 409s on mismatch: assets/** is read live, so shipped can change between
  // the diff being read and the button being clicked — without it, take:"shipped" could discard content
  // behind a diff that no longer shows what is being discarded (this card's own defect, as a race).
  app.post("/api/skills/:name/file-resolve", async (req, reply) => {
    const { name } = req.params as { name: string };
    const b = (req.body ?? {}) as { path?: string; take?: string; shippedHash?: string };
    if (!isValidSkillName(name)) return reply.code(400).send({ error: "invalid skill name" });
    if (typeof b.path !== "string" || !b.path) return reply.code(400).send({ error: "path required" });
    if (b.take !== "mine" && b.take !== "shipped") return reply.code(400).send({ error: "take must be \"mine\" or \"shipped\"" });
    if (typeof b.shippedHash !== "string" || !b.shippedHash) return reply.code(400).send({ error: "shippedHash required (re-open the diff to get one)" });
    const r = resolveSkillFile(name, b.path, b.take, b.shippedHash);
    if (!r.ok) {
      const code = r.code === "invalid" ? 400 : r.code === "not-found" ? 404 : 409;
      return reply.code(code).send({ error: r.message, ...(r.shippedHash ? { shippedHash: r.shippedHash } : {}) });
    }
    return r;
  });
  // Preview the non-destructive 3-way adopt merge (base, mine, shipped). Only meaningful when an update is
  // available (409 otherwise). { clean:true, merged } for a one-click apply; { clean:false, merged, conflicts:[…] }
  // when the shipped delta overlaps the user's edits (conflicts for a per-hunk resolver; merged carries
  // git-style conflict markers for a whole-file side-by-side editor).
  app.get("/api/skills/:name/merge-preview", async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!isValidSkillName(name)) return reply.code(400).send({ error: "invalid skill name" });
    if (!skillUpdateAvailable(name)) return reply.code(409).send({ error: "no update available" });
    const m = previewSkillMerge(name);
    if (!m) return reply.code(404).send({ error: "no bundled version for this skill" });
    return m;
  });
  // Adopt the shipped update NON-DESTRUCTIVELY: body { content } is the resolved SKILL.md (the clean
  // merged content, or the user-resolved content for a conflicted merge); an EMPTY/absent content adopts
  // the clean auto-merge (refused 409 if the merge actually conflicts — the resolver must supply content).
  // Writes mine, advances base=shipped. Guarded to updateAvailable; NEVER auto-applied.
  app.post("/api/skills/:name/adopt", async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!isValidSkillName(name)) return reply.code(400).send({ error: "invalid skill name" });
    if (!skillUpdateAvailable(name)) return reply.code(409).send({ error: "no update available" });
    const b = (req.body ?? {}) as { content?: string };
    let content = b.content;
    if (typeof content !== "string" || content.length === 0) {
      const m = previewSkillMerge(name);
      if (!m) return reply.code(404).send({ error: "no bundled version for this skill" });
      if (!m.clean) return reply.code(409).send({ error: "merge has conflicts; resolve and resubmit content" });
      content = m.merged;
    }
    const updated = adoptSkillUpdate(name, content);
    if (updated === null) return reply.code(404).send({ error: "no bundled version for this skill" });
    // `{error:"provenance-stamp-failed"}` means the content WAS adopted but the human-provenance stamp
    // didn't land (see adoptSkillUpdate's own doc) — must never read as "no bundled version".
    if ("error" in updated) return reply.code(500).send({ error: "adopted the update, but failed to record its provenance as human-reviewed — retry to re-stamp it" });
    return updated;
  });
  // Inverse of reset: publish the store's edited SKILL.md back into the repo's bundled asset so the edit
  // becomes committable (HUMAN commits — this never commits). Restricted to existing bundled skills.
  // Trust-boundary write like the vault/git writers — HUMAN-only REST, NO agent MCP tool exposes it.
  // EDITION-GATED (fail-closed): the asset dir is the Loom git repo only in dev/self-host; for an end-user
  // npm install it's inside node_modules (wiped on update), so publish is meaningless there → 403 when not
  // isLoomDev(). Defense-in-depth: the web edition also hides the button.
  app.post("/api/skills/:name/publish", async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!isValidSkillName(name)) return reply.code(400).send({ error: "invalid skill name" });
    if (!isLoomDev()) return reply.code(403).send({ error: "publish to repo is a dev/self-host-only feature" });
    if (!publishSkillToBundled(name)) return reply.code(404).send({ error: "no bundled version for this skill" });
    // The human clicking Publish vouched for this content — stamp "human" so a stale "agent" stamp (e.g.
    // from an earlier failed clear elsewhere) can never make a later boot mistake this now-published,
    // human-reviewed content for an unresolved agent-written collision. See decision record 35099271.
    if (!stampSkillProvenanceHuman(name)) return reply.code(500).send({ error: "published to the bundled asset, but failed to record its provenance as human-reviewed — retry to re-stamp it" });
    return { ok: true };
  });

  // --- Released (Loom-stopped-managing) skill copies at a PROJECT's shared doctrine dir (card 8b38b920) ---
  // Human-only REST, same trust posture as every other skills-write route above — NO MCP tool exposes
  // this. `targetDir`/the sidecar these three routes read/write is EXACTLY the one `injectSkills` itself
  // reads/writes for that project's shared cwd (manager/platform/setup/auditor sessions all share
  // `project.repoPath`) — there is no separate store for this data. See docs/decisions/8b38b920-*.md.
  app.get("/api/projects/:id/skills/released", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    if (!p.repoPath) return { released: [] }; // a vault-only project has no shared doctrine dir to have released anything from
    return { released: await releasedSkillsAt(p.repoPath) };
  });
  app.get("/api/projects/:id/skills/:name/released-diff", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const { name } = req.params as { name: string };
    if (!isValidSkillName(name)) return reply.code(400).send({ error: "invalid skill name" });
    if (!p.repoPath) return reply.code(404).send({ error: "this project has no shared doctrine dir" });
    const { path: relPath } = (req.query ?? {}) as { path?: string };
    if (typeof relPath === "string" && relPath) {
      const f = releasedSkillDiffFile(p.repoPath, name, relPath);
      if (!f) return reply.code(404).send({ error: "not a tracked file of this released skill" });
      return f;
    }
    const d = await releasedSkillDiffSummary(p.repoPath, name);
    if (!d) return reply.code(404).send({ error: "this skill is not currently released at this project" });
    return d;
  });
  // Never auto-overwrite: `fingerprint` is REQUIRED and must still match the on-disk copy right now — a
  // concurrent hand edit made between a `released-diff` read and this click is refused, never discarded
  // unseen. Mirrors the global store's `file-resolve` route's own `shippedHash` TOCTOU guard.
  app.post("/api/projects/:id/skills/:name/readopt", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const { name } = req.params as { name: string };
    if (!isValidSkillName(name)) return reply.code(400).send({ error: "invalid skill name" });
    if (!p.repoPath) return reply.code(404).send({ error: "this project has no shared doctrine dir" });
    const b = (req.body ?? {}) as { fingerprint?: string };
    if (typeof b.fingerprint !== "string" || !b.fingerprint) return reply.code(400).send({ error: "fingerprint required (re-open the diff to get one)" });
    // Same source a live session's own spawn reads (sessionEnv.LOOM_OBSIDIAN_AUTOSTART) — never diverge,
    // or this would silently decide the fragment-append question differently than a real session would.
    const obsidianEnabled = resolveConfig(p.config).obsidian.autoStart;
    const r = await reAdoptReleasedSkill(p.repoPath, name, b.fingerprint, obsidianEnabled);
    if (!r.ok) {
      // card 8b38b920 CR fix round 2 (MINOR, tri-state): "track-unknown" (the check couldn't be verified
      // either way) is refused the same as a confirmed "tracked" — same 409 bucket, distinct message.
      const code = r.code === "not-released" ? 404 : r.code === "fingerprint-mismatch" || r.code === "tracked" || r.code === "track-unknown" ? 409 : 500;
      return reply.code(code).send({ error: r.message });
    }
    return { ok: true };
  });

  // --- Profiles (platform-level rig: role + allow/skills/model/icon + a UI-only description; the
  // injected prompt always comes from the agent). THIS REST surface (+ the web UI) accepts the FULL,
  // unrestricted payload. There ARE agent-facing profile-writing MCP tools too (the Setup Assistant's
  // and Platform Lead's own `profile_create`/`profile_update`), but they reject the CAPABILITY-GRANTING
  // fields in `AGENT_FORBIDDEN_PROFILE_KEYS` (`profiles/validate.ts`) — role is restricted SEPARATELY,
  // per surface (e.g. the Setup Assistant's own `profile_create` rejects `platform`/`auditor` roles) —
  // only THIS human-only path can set those forbidden fields. Writes are schema-validated (strict,
  // typo-guarded) by validateProfile, mirroring the project-config validator. ---
  // Each profile carries computed customization state (bundled + customized/updateAvailable for
  // bundled-by-name rows; never persisted) — the profiles analog of listSkills's SkillSummary state.
  //
  // @decision 8c27ae8e — never let `allowDelta` (permission-allowlist delta), `browserTesting`,
  // `documentConversion`, `harness`, `connections`, or `capabilities` be settable via an agent-facing
  // profile-writing MCP tool; they are human-only everywhere.
  //
  // @decision be8be211 — same prohibition, for `vaultWrite`.
  app.get("/api/profiles", async () =>
    deps.db.listProfiles().map((p) => ({ ...p, ...profileCustomizationState(deps.db, p.id) })));
  app.get("/api/profiles/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const p = deps.db.getProfile(id);
    if (!p) return reply.code(404).send({ error: "profile not found" });
    return { ...p, ...profileCustomizationState(deps.db, id) };
  });
  app.post("/api/profiles", async (req, reply) => {
    const v = validateProfile(req.body);
    if (!v.ok) return reply.code(400).send({ error: `invalid profile: ${v.error}` });
    // Card 2ef54430: the codex endpoint's Connection must exist, be api-key/bearer and match the URL host.
    const providerBindingError = v.value.codexProvider ? codexProviderBindingError(v.value.codexProvider, deps.db) : null;
    if (providerBindingError) return reply.code(400).send({ error: `${providerBindingError} — until the codex model provider is fixed or cleared on this profile, no save of this profile can succeed` });
    const mailBindingErr = mailSendBindingError(v.value.mailAccess?.send, deps.db, parseMailConfigColumn);
    if (mailBindingErr) return reply.code(400).send({ error: `invalid profile: ${mailBindingErr}` });
    const profile = { id: randomUUID(), ...v.value };
    deps.db.insertProfile(profile);
    // Pre-warm the shared markitdown venv NOW (off the event loop, best-effort) so the first session under
    // this profile finds the MCP already warm instead of hitting the provision-on-first-spawn cold-skip
    // window. Reuses the existing deduped async background kick — a no-op if the venv is already warm.
    if (profile.documentConversion) prewarmMarkitdown(resolvePrewarmInterpreterPath(deps.db.listAllProjects()));
    return reply.code(201).send(profile);
  });
  app.put("/api/profiles/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const existing = deps.db.getProfile(id);
    if (!existing) return reply.code(404).send({ error: "profile not found" });
    // Merge the patch over the existing profile, then validate the RESULT (so a partial patch that
    // omits required fields still passes). `id` is path-scoped, and bundled/customized/updateAvailable are
    // COMPUTED read-model fields the GET response now carries — drop all four so a verbatim round-trip PUT
    // (GET → PUT the same body) doesn't trip validateProfile's .strict() unknown-key guard.
    // `grantReach` joins the four computed keys this strips: it is a per-SAVE fact this route adds to its
    // own response (card 3c4e0df6), never a stored field, so a REST caller echoing that response straight
    // back as the next patch must not trip validateProfile's .strict() unknown-key guard.
    const { id: _drop, bundled: _b, customized: _c, updateAvailable: _u, grantReach: _gr, ...patch } = (req.body ?? {}) as Record<string, unknown>;
    const { id: _eid, ...base } = existing;
    // previousRole + the raw un-merged patch let validateProfile's assistant-role restrictedTools gate
    // (card 8feb55b8) tell a genuine role TRANSITION into "assistant" (must state restrictedTools) apart
    // from an unrelated edit to an already-assistant profile (must not be forced to restate it).
    const v = validateProfile({ ...base, ...patch }, { previousRole: existing.role, patch });
    if (!v.ok) return reply.code(400).send({ error: `invalid profile: ${v.error}` });
    // Card afe1bc90 R4: flipping a profile onto codex under a bound agent that carries its own
    // (stdio-shaped) capabilities would silently mount nothing — refuse, the grant lives on the agent now.
    const codexFlipErr = boundAgentCapabilitiesCodexFlipError(
      deps.db.listAllAgents().filter((a) => a.profileId === id), existing.harness, v.value.harness,
    );
    if (codexFlipErr) return reply.code(400).send({ error: codexFlipErr });
    // Card 2ef54430: same Connection-binding guard as POST (a clear/null passes straight through).
    const providerBindingError = v.value.codexProvider ? codexProviderBindingError(v.value.codexProvider, deps.db) : null;
    if (providerBindingError) return reply.code(400).send({ error: `${providerBindingError} — until the codex model provider is fixed or cleared on this profile, no save of this profile can succeed` });
    const mailBindingErr = mailSendBindingError(v.value.mailAccess?.send, deps.db, parseMailConfigColumn);
    if (mailBindingErr) return reply.code(400).send({ error: `invalid profile: ${mailBindingErr}` });
    deps.db.updateProfile(id, v.value, "the Profiles page or API");
    // Blast radius (card 3c4e0df6): if this save ADDED a human-only grant, record which agents — in which
    // projects — were already bound to this GLOBAL profile, and hand the same list back on the response.
    // The editor already confirmed it pre-save; this covers the REST-only caller, who cannot be prompted.
    // Computed from the PRE-save row (`existing`) against the merged result, so it sees exactly what the
    // write changed. Null when the save granted nothing new — see recordProfileGrantReach's own doc.
    const grantReach = recordProfileGrantReach(deps.db, {
      profileId: id, profileName: v.value.name,
      before: grantFieldsOf(existing), after: grantFieldsOf(v.value), source: "rest",
    });
    // Same cold-skip-window pre-warm as POST: if this save turns documentConversion ON, kick the shared
    // markitdown venv now (deduped async background job; no-op when already warm).
    if (v.value.documentConversion) prewarmMarkitdown(resolvePrewarmInterpreterPath(deps.db.listAllProjects()));
    // `grantReach` is OMITTED entirely when the save granted nothing new, so its mere presence is the
    // signal — a reader never has to tell an empty payload apart from "no grant added".
    return {
      ...deps.db.getProfile(id),
      ...(grantReach ? { grantReach } : {}),
    };
  });
  // Delete is safe in the sense that nothing BREAKS for an assigned agent — a dangling profile_id
  // resolves to the plain backstop (a bundled profile re-seeds on next boot) — but that backstop can
  // itself WIDEN reach (card be447b3f round 3): re-roling every bound agent if the deleted profile had a
  // non-null role. A restricted profile that an agent uses is refused instead (409). Idempotent — mirrors the skills DELETE
  // (no 404) — so the pre-delete row is snapshotted ONLY when it exists, never synthesized for an
  // unknown id.
  app.delete("/api/profiles/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const existing = deps.db.getProfile(id);
    // @decision 8fd36112 — compute BEFORE delete (a listAllAgents() fault must abort before the
    // destructive write), file the event only once the delete has actually succeeded.
    const reach = existing ? computeProfileDeleteGrantReach(deps.db, { profileId: id, existing }) : null;
    try {
      deps.db.deleteProfile(id);
    } catch (e) {
      if (e instanceof RestrictedProfileInUseError) return reply.code(409).send({ error: e.message });
      throw e;
    }
    if (reach) fileProfileDeleteGrantReachEvent(deps.db, { profileId: id, profileName: existing!.name, source: "rest", reach });
    return reach ? { ok: true, grantReach: reach } : { ok: true };
  });
  // Restore a bundled profile to its shipped fields (discards UI edits) — the profile analogue of the
  // skill reset. ALSO advances base=shipped (in resetProfileToBundled) so the result is pristine. 404 if
  // the id is unknown or its name isn't a bundled one (a user-created profile).
  app.post("/api/profiles/:id/reset", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    // Card 3c4e0df6: a reset can RE-ADD a shipped grant a customized profile had dropped (a QA-Tester rig
    // whose browserTesting the human turned off, restored by one click), so it widens reach exactly like
    // an editor save and gets the same audit. Snapshot the PRE-reset row — the write happens in-place.
    const beforeReset = deps.db.getProfile(id);
    if (!resetProfileToBundled(deps.db, id)) return reply.code(404).send({ error: "no bundled version for this profile" });
    const after = deps.db.getProfile(id)!;
    const grantReach = beforeReset
      ? recordProfileGrantReach(deps.db, {
        profileId: id, profileName: after.name,
        before: grantFieldsOf(beforeReset), after: grantFieldsOf(after), source: "reset",
      })
      : null;
    return { ...after, ...profileCustomizationState(deps.db, id), ...(grantReach ? { grantReach } : {}) };
  });
  // "What shipped changed" since the user's last sync: the base→shipped FIELD changes, for the web to render
  // the incoming update next to "update available". 404 if not a bundled-by-name profile.
  app.get("/api/profiles/:id/update-diff", async (req, reply) => {
    const d = profileUpdateDiff(deps.db, (req.params as { id: string }).id);
    if (!d) return reply.code(404).send({ error: "no bundled version for this profile" });
    return d;
  });
  // Preview the field-level 3-way adopt merge (base, mine, shipped). Only meaningful when an update is
  // available (409 otherwise). { clean:true, merged } for a one-click apply; { clean:false, merged, conflicts:[…] }
  // when fields differ all three ways (each conflict a wholesale mine-vs-shipped pick for the resolver).
  app.get("/api/profiles/:id/merge-preview", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const m = previewProfileMerge(deps.db, id);
    if (!m) return reply.code(404).send({ error: "no bundled version for this profile" });
    if (!profileUpdateAvailable(deps.db, id)) return reply.code(409).send({ error: "no update available" });
    return m;
  });
  // Adopt the shipped update NON-DESTRUCTIVELY: body { resolutions } maps each CONFLICT field to "mine" or
  // "shipped" (empty/absent adopts a clean auto-merge; refused 409 if conflicts are left unresolved).
  // Applies the merge, advances base=shipped. Guarded to updateAvailable; NEVER auto-applied. Mirrors the
  // skills adopt route (here per-field resolutions replace the skills' resolved-text content).
  app.post("/api/profiles/:id/adopt", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as { resolutions?: Record<string, ProfileFieldResolution> };
    // Card 3c4e0df6: adopting a shipped update can pull in a grant the human never typed, so it is audited
    // exactly like an editor save. Snapshot PRE-adopt — adoptProfileUpdate writes the row in place.
    const beforeAdopt = deps.db.getProfile(id);
    const r = adoptProfileUpdate(deps.db, id, body.resolutions ?? {});
    if (!r.ok) {
      if (r.reason === "not-bundled") return reply.code(404).send({ error: "no bundled version for this profile" });
      if (r.reason === "no-update") return reply.code(409).send({ error: "no update available" });
      return reply.code(409).send({ error: "merge has conflicts; resolve and resubmit", unresolved: r.unresolved });
    }
    const adopted = deps.db.getProfile(id)!;
    const grantReach = beforeAdopt
      ? recordProfileGrantReach(deps.db, {
        profileId: id, profileName: adopted.name,
        before: grantFieldsOf(beforeAdopt), after: grantFieldsOf(adopted), source: "adopt",
      })
      : null;
    return { ...adopted, ...profileCustomizationState(deps.db, id), ...(grantReach ? { grantReach } : {}) };
  });

  app.get("/api/projects/:id/agents", async (req) =>
    deps.db.listAgents((req.params as { id: string }).id));
  // Bulk cross-project agent list (perf profile 2026-07-16): replaces the client N+1 of
  // api.projects() + Promise.all(projects.map(p => api.agents(p.id))) that Schedules/Settings/
  // EventTriggers each ran independently to build a "Project / Agent" label map (~26 round-trips
  // on mount) with ONE JOINed query.
  app.get("/api/agents", async () => deps.db.listAllAgents());
  app.get("/api/projects/:id/tasks", async (req) =>
    deps.db.listTasks((req.params as { id: string }).id));
  // Board = resolved kanban columns (config default→override) + the project's tasks, PROJECTED to
  // BoardTask (card 4fa2c146 — this route was shipping every DONE card's full markdown body every 4s
  // poll: 2.79MB / 1263 tasks, 1230 of them done). Mirrors the tasks_list MCP tool's summary-vs-full
  // split: a LIVE (non-terminal) task keeps its full body (the common edit path is unaffected); a DONE
  // task's body is dropped to a `hasBody` flag — its drawer lazy-fetches the body on open via the new
  // GET /api/tasks/:id below. The terminal column is resolved the SAME way listProjectTasks does (by
  // role, with no hardcoded key), so a renamed "done" lane still gets this treatment.
  //
  // `?doneLimit=N` is an OPT-IN window over the TERMINAL lane only: the N most-recently-done cards in
  // `byRecentlyDone` order (the shared comparator the web lane itself sorts by), plus `doneTotal`, that
  // lane's TRUE length.
  //
  // @decision a483cbec — the param is opt-in and the DEFAULT must stay unwindowed, with no extra
  // response keys: four other consumers of the `["board", projectId]` cache entry read the whole done
  // set, and windowing by default silently truncates every one of them.
  app.get("/api/projects/:id/board", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const cols = resolveConfig(p.config).kanbanColumns;
    const terminalKey = columnKeyForRole(cols, "terminal");
    const tasks = deps.db.listTasks(p.id);
    // Card 3df86c87: parent/children/blocker roll-up per card (counts only — the drawer's GET /api/tasks/:id
    // carries the full relation view). The web board learns of a change through its 4s poll of this route.
    //
    // Rolled up over the FULL task list even when a window is requested, then looked up per returned row:
    // boardRollup treats its `tasks` argument as the UNIVERSE it counts children against, so handing it
    // the windowed list alone would under-count a live parent's `childCount` by however many of its
    // children the window dropped.
    const rollup = boardRollup(deps.db, p.id, tasks);
    const doneLimit = parseDoneLimit((req.query as { doneLimit?: string }).doneLimit);
    if (doneLimit === undefined) return { columns: cols, tasks: toBoardTasks(tasks, terminalKey, rollup) };
    const done = terminalKey ? tasks.filter((t) => t.columnKey === terminalKey) : [];
    const live = terminalKey ? tasks.filter((t) => t.columnKey !== terminalKey) : tasks;
    // Sort a COPY: `tasks` is this request's own array from db.listTasks, but `live`/`done` share its rows
    // and the full-set branch above must stay order-identical to today for the same input.
    const window = [...done].sort(byRecentlyDone).slice(0, doneLimit);
    return {
      columns: cols,
      tasks: toBoardTasks([...live, ...window], terminalKey, rollup),
      // The lane's true length, which the client's header count reads instead of the window's own length.
      doneTotal: done.length,
      // The EFFECTIVE limit after parsing, so a client can tell a honoured window from a coerced one
      // rather than assuming the number it sent came back (same reason GET /api/archived-sessions echoes
      // its own post-clamp `limit`). Never clamped DOWN: the uncapped full set is already one request
      // away — omit the param — so there is nothing for a ceiling here to protect.
      doneLimit,
    };
  });
  // A single task's full row (incl. body) — the lazy per-card fetch the board drawer uses to load a
  // DONE card's body on open (the board LIST route above omits it). Same store as tasks_get/tasks_update.
  app.get("/api/tasks/:id", async (req, reply) => {
    const t = deps.db.getTask((req.params as { id: string }).id);
    if (!t) return reply.code(404).send({ error: "task not found" });
    // Card 3df86c87: every shape this route returns carries the parent/children/relations view.
    const withRelations = (row: Task) => ({ ...row, ...buildRelationView(deps.db, row) });
    // @decision 1eebc46a — lazy single-task ship-state backfill; use setTaskMergedInfoNoTouch (never
    // updateTask) and stamp resolved.repoKey (never t.repoKey); a failure here must fall through, not 500.
    // @decision 5933734e — on a row whose stamp came from a REAL landing (`mergedStampSource` null) the scan
    // may ONLY fill a null verification for the sha ALREADY recorded, never write a different mergedSha; the
    // sha-match guard below (not a `commitTrailers` check — `resolveMergedInfo` already threads the ledger
    // tier, decision e8d4fdc3) is what makes this safe. Rows this route itself marked are governed by 494332aa.
    // @decision 494332aa — a stamp this route wrote itself (`mergedStampSource` set) is a read-time scan, not a
    // record of the landing: it is RE-DERIVED on every read here (a later ledger row, correction or revocation
    // reaches the drawer) and a real landing's stamp (source null) is NEVER overwritten by it.
    const backfilled = t.mergedStampSource === "backfill" || t.mergedStampSource === "backfill-verification";
    if (!t.mergedSha || t.mergedVerification == null || backfilled) {
      try {
        const resolved = await resolveMergedInfo(deps.db, t.projectId, t);
        // Re-read immediately before writing: this scan is a separate, later read than the row this
        // handler started with, so a REAL landing that completed in the meantime must never be
        // clobbered by this best-effort retroactive scan.
        const fresh = deps.db.getTask(t.id);
        if (fresh && resolved.merged) {
          if (!fresh.mergedSha || fresh.mergedStampSource === "backfill") {
            if (!fresh.mergedSha || fresh.mergedSha !== resolved.merged.sha || fresh.mergedVerification !== (resolved.merged.verification ?? null) || fresh.mergedDate !== resolved.merged.date || fresh.mergedRepoKey !== resolved.repoKey) {
              deps.db.setTaskMergedInfoNoTouch(t.id, {
                mergedSha: resolved.merged.sha, mergedRepoKey: resolved.repoKey, mergedDate: resolved.merged.date,
                mergedVerification: resolved.merged.verification ?? null, mergedStampSource: "backfill",
              });
            }
            return withRelations(deps.db.getTask(t.id) ?? t);
          } else if (fresh.mergedSha === resolved.merged.sha && resolved.merged.verification != null
            && (fresh.mergedVerification == null || (fresh.mergedStampSource === "backfill-verification" && fresh.mergedVerification !== resolved.merged.verification))) {
            // SAME sha already recorded — safe to backfill the verification tier alone; sha/repoKey/
            // date are already correct and stay untouched. A DIFFERENT resolved sha (any other shape)
            // falls through below writing nothing — never overwrite an existing, different mergedSha.
            deps.db.setTaskMergedInfoNoTouch(t.id, {
              mergedSha: fresh.mergedSha, mergedRepoKey: fresh.mergedRepoKey ?? null, mergedDate: fresh.mergedDate ?? null,
              mergedVerification: resolved.merged.verification, mergedStampSource: "backfill-verification",
            });
            return withRelations(deps.db.getTask(t.id) ?? t);
          }
        } else if (fresh && !resolved.merged && resolved.definitiveNegative && fresh.mergedSha) {
          // ONLY a DEFINITIVE negative (readable, complete, non-truncated scan; no candidate; no ledger row)
          // may drop a read-time stamp — "the scan could not see it" (missing repo, git error/timeout, a landing
          // past the scan window) keeps it unchanged. A "backfill" stamp is dropped whole; a
          // "backfill-verification" row keeps its REAL sha and only loses its read-time tier.
          if (fresh.mergedStampSource === "backfill") {
            deps.db.setTaskMergedInfoNoTouch(t.id, { mergedSha: null, mergedRepoKey: null, mergedDate: null, mergedVerification: null, mergedStampSource: null });
            return withRelations(deps.db.getTask(t.id) ?? t);
          } else if (fresh.mergedStampSource === "backfill-verification") {
            deps.db.setTaskMergedInfoNoTouch(t.id, { mergedSha: fresh.mergedSha, mergedRepoKey: fresh.mergedRepoKey ?? null, mergedDate: fresh.mergedDate ?? null, mergedVerification: null, mergedStampSource: null });
            return withRelations(deps.db.getTask(t.id) ?? t);
          }
        }
      } catch { /* best-effort cache-fill; fall through and return the row unchanged */ }
    }
    return withRelations(t);
  });
  // Memory — the read-only, per-project window into project_memory. PROJECT-SCOPED (WHERE project_id =
  // ?). Calls db.listProjectMemory DIRECTLY (raw rows, no `requestAnnotations`), unlike the memory_list
  // MCP tool. HUMAN-only loopback read; READ-ONLY — no write/forget surface here.
  // @decision 41c3f546 — backlinks are resolved via findInboundBacklinksBulk over ONE fetched corpus,
  // never per-row (N+1 fetches + N full-corpus scans measured ~4.2s vs ~15ms bulk on this project's
  // corpus).
  //
  // @decision d371a9bf — never repoint this route at mcp/memory.ts's listProjectMemoryEntries
  // (drags in requestAnnotations/everDelivered, which would mislead a human reader) — backlinks stays
  // the structured {keys,totalFound} shape here, never the agent-facing prose annotation lines.
  app.get("/api/projects/:id/memory", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const corpus = deps.db.listProjectMemory(p.id);
    const backlinksByKey = findInboundBacklinksBulk(corpus);
    return corpus.map((entry) => {
      const { matches, totalFound } = backlinksByKey.get(entry.key) ?? { matches: [], totalFound: 0 };
      return { ...entry, backlinks: { keys: matches.map((m) => m.key), totalFound } };
    });
  });
  // Transcript = Claude's session JSONL rendered to clean turns (canonical history). For an ARCHIVED
  // session the live JSONL is usually gone, so prefer the on-exit snapshot; fall through to the live
  // transcript when no snapshot exists (a session archived while still dead has neither → []).
  // Optional `?offset=N[&limit=M]` (card 79057de9) returns the shared pageTranscript envelope
  // {turns,totalTurns,offset,returned,nextOffset} from turn N on, so a poller fetches only the new tail.
  // With neither param the response is the bare turn array, byte-identical to before.
  app.get("/api/sessions/:id/transcript", async (req, reply) => {
    const q = req.query as { offset?: string; limit?: string };
    const parseIdx = (v: string | undefined, min: number): number | null | undefined => {
      if (v === undefined) return undefined;
      return /^\d{1,9}$/.test(v) && Number(v) >= min ? Number(v) : null;
    };
    const offset = parseIdx(q.offset, 0);
    const limit = parseIdx(q.limit, 1);
    if (offset === null) return reply.code(400).send({ error: "offset must be a non-negative integer" });
    if (limit === null) return reply.code(400).send({ error: "limit must be a positive integer" });
    const s = deps.db.getSession((req.params as { id: string }).id);
    let turns: TranscriptTurn[] = [];
    if (s) {
      // Card 0bcdd158: this human route (only) carries each turn's engine `ts` for the web MCP strip.
      const withTs = { withTs: true };
      try {
        if (s.archivedAt && archivedTranscriptExists(s.projectId, s.id)) turns = readArchivedTranscript(s.projectId, s.id, s.harness, withTs);
        else if (s.engineSessionId) turns = readTranscript(s.cwd, s.engineSessionId, s.harness, withTs);
      } catch (e) { return replyUnreadableTranscript(reply, e); }
    }
    if (offset === undefined && limit === undefined) return turns;
    return pageTranscript(turns, { offset: offset ?? 0, limit });
  });
  // Per-call MCP latency + outcome class (card 8ef582d0). HUMAN-ONLY loopback read: Tier 0 by omission from
  // TIER_1_ROUTES (loopback only, STRICTER than the Tier-1 transcript route above, which a remote bind can
  // reach); there is deliberately NO agent MCP read tool. Identity/shape only: tool name, router, start, duration, outcome class, bounded errClass.
  // `?limit=N` (1..500, default 200), newest first. `dropped`/`writeFailures` are the recorder's counters.
  app.get("/api/sessions/:id/mcp-calls", async (req, reply) => {
    const q = req.query as { limit?: string };
    if (q.limit !== undefined && !/^\d{1,4}$/.test(q.limit)) return reply.code(400).send({ error: "limit must be a positive integer" });
    const limit = Math.min(500, Math.max(1, q.limit === undefined ? 200 : Number(q.limit)));
    const id = (req.params as { id: string }).id;
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    flushMcpCalls(); // best-effort: make just-finished calls readable
    const { dropped, writeFailures } = mcpCallStats();
    return { calls: deps.db.listMcpCalls(id, limit), dropped, writeFailures };
  });
  // A worker's branch diff for the orchestration view (read-only — does NOT call reviewWorkerMerge,
  // so it appends no merge_request event; the manager's two-step gate is the only thing that does).
  app.get("/api/sessions/:id/diff", async (req, reply) => {
    const s = deps.db.getSession((req.params as { id: string }).id);
    if (!s?.branch) return reply.code(404).send({ error: "session has no branch" });
    const p = deps.db.getProject(s.projectId);
    if (!p) return reply.code(404).send({ error: "project not found" });
    // Multi-repo epic (49136451) phase 2: resolve THIS session's OWN target repo (Session.repoKey), not
    // p.repoPath — a secondary-repo worker's diff otherwise reads/misreads the WRONG repo. READ path,
    // so a stale repoKey (a registry entry removed after this worker finished)
    // degrades to the primary repo rather than 500ing the view — mirrors resolveMergedInfo's
    // identical posture in mcp/tasks.ts.
    let diffRepoPath = p.repoPath;
    try {
      diffRepoPath = resolveRepo(p, s).path;
    } catch (e) {
      if (!(e instanceof UnknownRepoKeyError)) throw e;
      console.warn(`[gateway] session ${s.id} has a stale repoKey (${e.repoKey}) not in project ${p.id}'s registry — falling back to the primary repo for its diff`);
    }
    // Lifecycle-robust: live worktree (uncommitted) → committed branch → reconstructed merge diff.
    // Cached and shared between concurrent requests (see getWorkerDiffCached in worktrees.ts). The web asks
    // when a worker's session or review view mounts or regains focus, not on a timer.
    let d;
    try {
      d = await getWorkerDiffCached(diffRepoPath, { branch: s.branch, worktreePath: s.worktreePath ?? null });
    } catch (e) {
      // @decision 2bc8a1e5 — a work-tree refusal is answered with its reason, never an empty diff or a bare 500.
      const failure = describeGitFailure(e);
      if (!failure.workTree) throw e;
      return reply.code(409).send({ error: canonicalFailureMessage(failure, failure.text) });
    }
    if (!d) return reply.code(404).send({ error: "no diff available (no worktree, and branch gone/unmergeable)" });
    return d;
  });
  app.get("/api/agents/:id/sessions", async (req) =>
    deps.db.listSessions((req.params as { id: string }).id));
  // All running/known sessions across projects — for the global Live Terminals grid. Enriches each row
  // with its in-flight merge-gate op (`pendingMerge`), read via the read-only peek `worker_list` uses.
  // @decision 53ad9ed3 — reuse gatePhaseForOpId (never reimplement) so `state:"running"` disambiguates
  // queue-wait from execution and can never disagree with gate_status/gate_queue.
  app.get("/api/sessions", async () =>
    deps.db.listAllSessions().map((s) => {
      const pm = deps.sessions.peekPendingMerge(s);
      const gatePhase = pm && pm.state === "running" ? deps.sessions.gatePhaseForOpId(pm.opId) : undefined;
      // modalHold (card 91d182c6): the live mid-session modal hold, mirrored by fleet-hub's session:upsert.
      // drainBlock (card c0990900): the drain gate holding the session's queue, mirrored the same way.
      return { ...s, pendingMerge: pm ? { opId: pm.opId, state: pm.state, startedAt: pm.startedAt, outcome: pm.outcome, gatePhase, predecessorSessionId: pm.predecessorSessionId } : null, modalHold: deps.sessions.peekModalHold(s.id), drainBlock: deps.sessions.peekDrainBlock?.(s.id) ?? null };
    }));

  // Read-only vault browser (§7: no editing from the UI in phase 1).
  app.get("/api/projects/:id/vault", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    if (!p.vaultPath) return reply.code(400).send({ error: "project has no vault" });
    return listVaultTree(p.vaultPath);
  });
  app.get("/api/projects/:id/vault/file", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    if (!p.vaultPath) return reply.code(400).send({ error: "project has no vault" });
    const rel = (req.query as { path?: string }).path ?? "";
    const content = readVaultFile(p.vaultPath, rel);
    if (content === null) return reply.code(404).send({ error: "file not found" });
    return { path: rel, content };
  });
  // Raw, binary-safe, content-typed vault file serving (read-only) — backs the Vault page's <img> /
  // sandboxed PDF embed / inline markdown images, which can't use the utf8 …/vault/file route (it
  // garbles binaries). SAME trust posture as …/vault/file: read-only browser, NOT a writer, NOT an
  // MCP tool. Guard is shared with readVaultFile (statVaultFile → traversal + symlink-escape check).
  // STREAMS via fs.createReadStream (never buffers); refuses files > VAULT_RAW_MAX_BYTES with 413 so
  // an enormous file can't blow up memory. nosniff so the browser honours our declared Content-Type.
  // @decision 68bef69c — the CSP/Content-Disposition headers below are a trust boundary, not polish:
  // never serve these bytes without them, and never drop the application/pdf carve-out.
  // ONE shared header-building path for GET and HEAD so they can't drift (card 3c783791) — both route
  // registrations below call this before touching the body.
  const resolveVaultRawHeaders = (
    req: FastifyRequest,
    reply: FastifyReply,
  ): { ok: true; stat: NonNullable<ReturnType<typeof statVaultFile>> } | { ok: false } => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) { reply.code(404).send({ error: "project not found" }); return { ok: false }; }
    if (!p.vaultPath) { reply.code(400).send({ error: "project has no vault" }); return { ok: false }; }
    const rel = (req.query as { path?: string }).path ?? "";
    if (!rel) { reply.code(400).send({ error: "path required" }); return { ok: false }; }
    const stat = statVaultFile(p.vaultPath, rel); // null on traversal/symlink-escape/missing/non-file
    if (!stat) { reply.code(404).send({ error: "file not found" }); return { ok: false }; }
    if (stat.size > VAULT_RAW_MAX_BYTES) { reply.code(413).send({ error: "file too large" }); return { ok: false }; }
    const ctype = vaultFileContentType(rel);
    reply
      .header("Content-Type", ctype)
      .header("Content-Length", stat.size)
      .header("X-Content-Type-Options", "nosniff");
    // @decision 68bef69c — never drop the application/pdf CSP carve-out or the Sec-Fetch-Dest-gated
    // Content-Disposition hardening below; both are deliberate trust-boundary choices, not polish.
    if (ctype !== "application/pdf") {
      reply.header("Content-Security-Policy", "sandbox; default-src 'none'");
    } else {
      reply.header("Vary", "Sec-Fetch-Dest");
      if (req.headers["sec-fetch-dest"] === "document") reply.header("Content-Disposition", "attachment");
    }
    // Belt and braces for the one family a browser really executes: make it a download, not a
    // document, so the CSP is not the only thing between an untrusted .svg and this origin.
    if (isActiveDocumentContentType(ctype)) reply.header("Content-Disposition", "attachment");
    return { ok: true, stat };
  };
  // @decision 3c783791 — keep this an EXPLICIT app.head(), registered BEFORE app.get() below, and
  // never construct a read stream here: either change silently reopens the whole-file-read-on-HEAD bug.
  app.head("/api/projects/:id/vault/raw", async (req, reply) => {
    const r = resolveVaultRawHeaders(req, reply);
    if (!r.ok) return reply;
    return reply.send();
  });
  app.get("/api/projects/:id/vault/raw", async (req, reply) => {
    const r = resolveVaultRawHeaders(req, reply);
    if (!r.ok) return reply;
    return reply.send(fs.createReadStream(r.stat.real));
  });

  // Vault WRITE (HUMAN/REST + the role-gated PLATFORM exception). No loom-tasks/orchestration MCP tool
  // exposes it — ordinary agents already write via their session cwd + the auto-committer. The Platform
  // Lead (P3) reaches writeVaultFile through the platform MCP `vault_write`, gated strictly to
  // role==="platform". Every op is vault-confined by writer.ts's path-traversal guard and commits
  // through the SAME path as the auto-committer. A traversal escape → 400 (never writes).
  const writeReply = (reply: FastifyReply, r: Awaited<ReturnType<typeof writeVaultFile>>, relPath: string) => {
    // committedBlockedReason (card a09b81a0): surfaced alongside `committed:false`, not as a refusal — the
    // file write itself already succeeded (hence the 200/ok:true either way); only the commit was blocked.
    if (r.ok) return { ok: true, path: relPath, committed: r.committed, ...(r.committedBlockedReason ? { committedBlockedReason: r.committedBlockedReason } : {}) };
    if (r.reason === "traversal") return reply.code(400).send({ error: "path escapes the vault root" });
    if (r.reason === "exists") return reply.code(409).send({ error: "file already exists" });
    if (r.reason === "not-found") return reply.code(404).send({ error: "file not found" });
    if (r.reason === "is-dir") return reply.code(400).send({ error: "path is a directory" });
    if (r.reason === "hard-link") return reply.code(409).send({ error: "overwrite target is a hard link to another file — refused" });
    if (r.reason === "operational-dir") return reply.code(403).send({ error: "this project's vault points at Loom's own operational home directory — vault writes are refused there" });
    return reply.code(500).send({ error: "write failed" });
  };
  // Write/overwrite a file (Save).
  app.put("/api/projects/:id/vault/file", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    if (!p.vaultPath) return reply.code(400).send({ error: "project has no vault" });
    const b = (req.body ?? {}) as { path?: string; content?: string };
    if (!b.path || typeof b.content !== "string") return reply.code(400).send({ error: "path and content required" });
    return writeReply(reply, await writeVaultFile(p.vaultPath, b.path, b.content), b.path);
  });
  // Create a new file (409 if it already exists).
  app.post("/api/projects/:id/vault/file", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    if (!p.vaultPath) return reply.code(400).send({ error: "project has no vault" });
    const b = (req.body ?? {}) as { path?: string; content?: string };
    if (!b.path) return reply.code(400).send({ error: "path required" });
    return writeReply(reply, await createVaultFile(p.vaultPath, b.path, b.content ?? ""), b.path);
  });
  // Delete a file.
  app.delete("/api/projects/:id/vault/file", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    if (!p.vaultPath) return reply.code(400).send({ error: "project has no vault" });
    const rel = (req.query as { path?: string }).path ?? "";
    if (!rel) return reply.code(400).send({ error: "path required" });
    return writeReply(reply, await deleteVaultFile(p.vaultPath, rel), rel);
  });

  // Git view — read (log/branches) + write (checkout/commit/push/create-branch).
  // Both reads are wrapped: a genuine git failure (corrupt repo, permissions, a blocked auth/transport
  // var — see writer.ts's nonInteractiveEnv comment) must surface as a NAMED cause, never a bare 500 that
  // the client silently renders as "this repo has no commits" (card 60b53c8d — a failed read was
  // indistinguishable from an empty repo). `gitError` mirrors the write side's own error shape so both
  // halves of the git view speak the same `{error}` body.
  app.get("/api/projects/:id/git/log", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    try {
      return await new GitReader(p.repoPath).log();
    } catch (e) {
      return reply.code(500).send({ error: gitError(e) });
    }
  });
  app.get("/api/projects/:id/git/branches", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    try {
      const result = await new GitReader(p.repoPath).branches();
      // Card e03b7ee4 — additive enrichment: `current`/`all` stay byte-identical for existing
      // consumers; `worker` is a parallel array covering only `loom/*` worker branches, each carrying
      // its resolved card title (batched, one query for the whole project) + git-derived merged flag
      // (reusing the SAME cached merged-commit map getTaskMergedInfo itself reads — no per-branch git
      // call). UI consumption is a separate follow-up.
      const loomBranches = result.all.filter((b) => b.startsWith("loom/"));
      const taskMap = deps.db.getWorkerBranchTaskMap(p.id);
      // @decision c13666c6 — branch-gone ledger gate, scoped to "primary" (this route always reads
      // `p.repoPath`, never a registry repo).
      const worker = await resolveWorkerBranchInfo(p.repoPath, loomBranches, taskMap, { goneBranchLedger: deps.db.getGoneBranchLedgerFacts(p.id, "primary") });
      return { ...result, worker };
    } catch (e) {
      return reply.code(500).send({ error: gitError(e) });
    }
  });


  // Reference-repo git log (reference-repos epic Phase 5, card f4888775, "Interpretation A") — read-only,
  // reusing the SAME GitReader as the primary-repo log above. SECURITY: the client passes an INDEX into
  // the project's OWN `referenceRepos` array, resolved server-side — it can never supply an arbitrary host
  // path (a git-log of an arbitrary path would be a read-any-git-repo-on-host info leak). An out-of-range
  // index (including a non-integer) 404s BEFORE GitReader is ever constructed. No write surface.
  app.get("/api/projects/:id/git/reference-repos/:index/log", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const idx = Number((req.params as { index: string }).index);
    const refRepoPath = Number.isInteger(idx) ? p.referenceRepos[idx] : undefined;
    if (idx < 0 || refRepoPath === undefined) {
      return reply.code(404).send({ error: "reference repo not found at that index" });
    }
    try {
      return await new GitReader(refRepoPath).log();
    } catch (e) {
      return reply.code(500).send({ error: gitError(e) });
    }
  });

  // Registered-repo git log (multi-repo epic 49136451, phase 3) — the WRITABLE-registry counterpart to
  // the reference-repo log directly above, and a deliberate byte-for-byte mirror of its shape: read-only,
  // the same GitReader, and the SAME index-by-construction allowlist. The client passes an INDEX into the
  // project's OWN `repos` array, resolved server-side, so it can never supply an arbitrary host path (a
  // git-log of an arbitrary path would be a read-any-git-repo-on-host info leak). An out-of-range or
  // non-integer index 404s BEFORE GitReader is ever constructed. No write surface — the registry itself
  // stays HUMAN REST only (each entry carries a gateCommand, i.e. the host-RCE trust class), and this
  // route adds only a read.
  app.get("/api/projects/:id/git/repos/:index/log", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const idx = Number((req.params as { index: string }).index);
    const entry = Number.isInteger(idx) ? p.repos[idx] : undefined;
    if (idx < 0 || entry === undefined) {
      return reply.code(404).send({ error: "registered repo not found at that index" });
    }
    try {
      return await new GitReader(entry.path).log();
    } catch (e) {
      return reply.code(500).send({ error: gitError(e) });
    }
  });

  // Git WRITE — HUMAN/REST + the role-gated PLATFORM exception. This is a TRUST-BOUNDARY surface like
  // the vault writer and gateCommand: checkout/commit and ESPECIALLY push (outward-facing, network,
  // irreversible) are absent from the loom-tasks/orchestration (manager/worker) MCP servers — no
  // ordinary agent can checkout/commit/push. The Platform Lead (P3) reaches the SAME GitWriter through
  // the platform MCP, gated strictly to role==="platform" (a human-created-only session). Every op is
  // bounded + non-interactive in GitWriter (a hung push can't wedge the daemon). An EXPECTED git failure
  // (dirty tree, no upstream, conflict) comes back as 200 { ok:false, error } so the UI shows the
  // reason — never a 500.
  // @decision f9360c84 (round 2) — the operational-home refusal now lives INSIDE GitWriter (git/writer.ts)
  // itself, not at this call site — see that decision record for why a raw-repoPath-only check here
  // missed a non-git descendant of LOOM_HOME.
  app.post("/api/projects/:id/git/checkout", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const branch = ((req.body ?? {}) as { branch?: string }).branch;
    if (!branch) return reply.code(400).send({ error: "branch required" });
    return new GitWriter(p.repoPath, gitWriteTimeouts).checkout(branch);
  });
  app.post("/api/projects/:id/git/branch", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const name = ((req.body ?? {}) as { name?: string }).name;
    if (!name) return reply.code(400).send({ error: "name required" });
    return new GitWriter(p.repoPath, gitWriteTimeouts).createBranch(name);
  });
  /**
   * Whether a REST commit on `repoPath` just landed on the branch the mainline watermark for
   * (projectId, repoKey) currently trusts. Reuses the SAME two sources the reset route below and
   * `Db.purgeMainlineWatermarkState` already read: `readMainlineHead` for the canonical repo's live
   * checked-out branch, and the watermark row (`mainlineWatermarkKey`/`parseMainlineWatermark`) for the
   * branch Loom currently trusts. No watermark yet ⇒ first sight, nothing to freeze ⇒ false. A live
   * branch that differs from the watermark's branch is the separate branch-diverted hazard ⇒ false.
   * Best-effort: a failed live-branch read returns false rather than failing the commit response.
   */
  async function commitWillFreezeMainlineTrust(projectId: string, repoKey: string, repoPath: string): Promise<boolean> {
    const w = parseMainlineWatermark(deps.db.getMeta(mainlineWatermarkKey(projectId, repoKey)));
    if (!w) return false;
    try {
      const head = await readMainlineHead(repoPath, gitWriteTimeouts.gitLocalMs);
      return !!head && head.branch === w.branch;
    } catch { return false; }
  }
  // @decision 40646822 — UX-only: this never writes a trust record itself, and must never be made to —
  // only the human's own mainline-watermark reset route may advance trust. "Mainline" is reused, never
  // re-derived, from the SAME two sources the reset route and the watermark itself read (see above).
  app.post("/api/projects/:id/git/commit", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const message = ((req.body ?? {}) as { message?: string }).message;
    if (!message) return reply.code(400).send({ error: "message required" });
    // Plain commit under the repo's configured identity — no -c overrides, no Co-Authored-By trailer.
    const result = await new GitWriter(p.repoPath, gitWriteTimeouts).commit(message);
    if (!result.ok) return result;
    const willFreeze = await commitWillFreezeMainlineTrust(p.id, "primary", p.repoPath);
    return willFreeze ? { ...result, willFreezeMainlineTrust: true } : result;
  });
  app.post("/api/projects/:id/git/push", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    return new GitWriter(p.repoPath, gitWriteTimeouts).push();
  });
  // Card ab5b7f05 — READ-ONLY model behind the Git page's "main moved outside Loom" banner, one entry per
  // repoKey that has a mainline watermark, trust record or alert. `frozen` = the watermarked branch's own
  // trust record exists and differs from that branch's live tip, OR an unresolved alert marker exists
  // (`first-sight-declined` excluded, same as SessionService.hasUnresolvedMainlineAlert). A NULL trust
  // record is quiet, never frozen (decision 2a6a292a round 18). Display only: nothing here writes trust;
  // the remedy stays the human-only reset route below.
  app.get("/api/projects/:id/mainline-trust", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const ms = gitWriteTimeouts.gitLocalMs;
    const keys: { repoKey: string; path: string }[] = [{ repoKey: "primary", path: p.repoPath }, ...p.repos.map((r) => ({ repoKey: r.key, path: r.path }))];
    const repos = [];
    for (const { repoKey, path: repoPath } of keys) {
      const w = parseMainlineWatermark(deps.db.getMeta(mainlineWatermarkKey(p.id, repoKey)));
      const rawAlert = parseMainlineBootAlert(deps.db.getMeta(mainlineBootAlertKey(p.id, repoKey)));
      const alert = rawAlert && !rawAlert.evidence.includes("first-sight-declined") ? rawAlert : null;
      let head: { branch: string; tip: string } | null = null;
      try { head = await readMainlineHead(repoPath, ms); } catch { head = null; }
      // With no W (never seeded, a reset on a detached head, or a legacy reset that purged it), fall back to the checkout's branch
      // when it has a trust record, else to the ONE branch that does — so checking out another branch can
      // never hide a frozen mainline. Several trusted branches and no W ⇒ ambiguous ⇒ the checkout's own.
      let branch = w?.branch ?? alert?.branch ?? null;
      if (!branch) {
        const prefix = `${MAINLINE_BRANCH_TRUST_PREFIX}${p.id}:${repoKey}:`;
        const trusted = deps.db.listMetaByPrefix(prefix).map((r) => r.key.slice(prefix.length));
        branch = head && trusted.includes(head.branch) ? head.branch : trusted.length === 1 ? trusted[0]! : head?.branch ?? null;
      }
      if (!branch) continue;
      const trustedSha = deps.db.getMainlineBranchTrust(p.id, repoKey, branch);
      if (!w && !alert && !trustedSha) continue;
      const gap = await readMainlineTrustGap(repoPath, branch, trustedSha, ms);
      const tipMoved = !!trustedSha && !!gap.liveTip && gap.liveTip !== trustedSha;
      repos.push({
        repoKey, branch, checkedOutBranch: head?.branch ?? null, checkedOutTip: head?.tip ?? null,
        trustedSha, liveTip: gap.liveTip, frozen: tipMoved || !!alert,
        alert: alert ? { branch: alert.branch, from: alert.from, to: alert.to, evidence: alert.evidence } : null,
        commits: gap.commits, commitsTruncated: gap.truncated,
      });
    }
    return { repos };
  });
  // @decision 2a6a292a round 3 — the ONLY way to clear a persistent branch-mismatch alert caused by a
  // deliberate in-place mainline rename, and the only route that accepts a non-forward (rewrite) re-adopt. Loopback, human REST.
  // Since card 59af786c a manager/Lead can ALSO re-adopt a forward-only move via the `mainline_readopt` MCP tool (same code path).
  app.post("/api/projects/:id/mainline-watermark/reset", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const body = (req.body ?? {}) as { repoKey?: string; expectedBranch?: unknown; expectedTip?: unknown };
    const repoKey = body.repoKey ?? "primary";
    if (!deps.db.projectHasRepoKey(p, repoKey)) return reply.code(404).send({ error: "repo not found" });
    // @decision 2a6a292a round 24 — the page sends the {branch, tip} it DISPLAYED; a different live checkout is refused (409, nothing written). Both fields or neither (the one-shot post-commit prompt sends neither: it has no displayed head).
    const hasExpected = body.expectedBranch !== undefined || body.expectedTip !== undefined;
    if (hasExpected && (typeof body.expectedBranch !== "string" || typeof body.expectedTip !== "string")) {
      return reply.code(400).send({ error: "expectedBranch and expectedTip must be sent together, as strings" });
    }
    // @decision 59af786c — the live-head read, the expected-head 409 and the reset itself now live in the ONE shared
    // `SessionService.readoptMainline` (also behind the agent `mainline_readopt` tool), run under the canonical lock.
    // This route's request/response shape and status codes are unchanged; its trust class (loopback human REST) is too.
    const res = await deps.sessions.readoptMainline({
      projectId: p.id, repoKey,
      ...(hasExpected ? { expectedBranch: body.expectedBranch as string, expectedTip: body.expectedTip as string } : {}),
    });
    if (!res.ok) return reply.code(res.status).send({ error: res.error });
    return res.adopted ? { reset: res.reset, adopted: res.adopted } : { reset: res.reset };
  });
  // @decision a8bc0404 — the ONLY way to refresh an EXISTING commondir-trust pin; same trust class as the
  // writes above: loopback, human-only, never an MCP tool. `expectedToplevel` is required — a prior
  // pinMismatch refusal names the live toplevel to pass back; never relax this to an optional field.
  app.post("/api/projects/:id/commondir-trust-pin/repin", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const body = (req.body ?? {}) as { repoKey?: string; expectedToplevel?: string };
    const repoKey = body.repoKey ?? "primary";
    if (!deps.db.projectHasRepoKey(p, repoKey)) return reply.code(404).send({ error: "repo not found" });
    if (!body.expectedToplevel || typeof body.expectedToplevel !== "string") {
      return reply.code(400).send({ error: "expectedToplevel (string) is required — pass the live toplevel a prior refusal named" });
    }
    let repoPath = p.repoPath;
    if (repoKey !== "primary") { const r = resolveRepoByKey(p, repoKey); repoPath = r.path; }
    const result = deps.db.repinCommondirTrust(p.id, repoKey, repoPath, body.expectedToplevel);
    if (!result.ok) return reply.code(result.kind === "walk-failed" ? 400 : 409).send({ error: result.error });
    return reply.send(result);
  });

  // --- REST: create / bind ---
  app.post("/api/projects", async (req, reply) => {
    const b = (req.body ?? {}) as { name?: string; repoPath?: string; vaultPath?: string; config?: ProjectConfigOverride; referenceRepos?: unknown; noGateByDesign?: unknown; denyGlobs?: unknown; repos?: unknown };
    // Both locals are expandTilde-expanded right here (guarded — expandTilde throws on undefined), a
    // leading `~` being a shell expansion Node never sees, so every check below sees the expanded path.
    const repoPath = b.repoPath?.trim() ? expandTilde(b.repoPath.trim()) : undefined;
    let vaultPath = b.vaultPath?.trim() ? expandTilde(b.vaultPath.trim()) : undefined;
    // vaultPath must be an ABSOLUTE path — mirrors validateReferenceRepos, which already enforces this
    // for the structurally identical referenceRepos field (card 96c4b245: a relative value has no
    // recoverable base to resolve against, so it's rejected here rather than stored and later rendered
    // as a confidently-wrong path).
    if (vaultPath) {
      const vaultCheck = validateVaultPath(vaultPath);
      if (!vaultCheck.ok) return reply.code(400).send({ error: vaultCheck.error });
      vaultPath = vaultCheck.value;
    }
    // The Obsidian vault is OPTIONAL (card cdc3792d) — mirrors the setup operator's project_create rule:
    // require a name + at least one of {repoPath, vaultPath}. A vault-less CODE project stores
    // vaultPath as "" (never defaulted to repoPath — that would make the auto-committer watch + commit
    // the user's code repo, fighting the worker/merge flow). Omitting repoPath binds a VAULT-ONLY
    // (no-repo) project instead, exactly like mcp/setup.ts's project_create.
    if (!b.name || (!repoPath && !vaultPath))
      return reply.code(400).send({ error: "name required, plus at least one of repoPath or vaultPath" });
    let finalRepoPath: string;
    let finalVaultPath: string;
    if (repoPath) {
      // repoPath must be an existing git repo — matches the elevated platform MCP project_create and the
      // PATCH /api/projects/:id rebind path (checkRepoRebind), both of which already isGitRepo-validate it.
      // This create path previously only presence-checked repoPath, leaving it a laxer bar than the
      // referenceRepos entries validated just below.
      if (!(await isGitRepo(repoPath)))
        return reply.code(400).send({ error: `repoPath is not an existing git repository: ${repoPath}` });
      finalRepoPath = repoPath;
      finalVaultPath = vaultPath ?? "";
    } else {
      // VAULT-ONLY project: no repo. vaultPath must be an existing directory (need not be a git repo) —
      // a research/notes user whose vault isn't a code repo. The project's cwd binds to that folder too.
      if (!isExistingDir(vaultPath!))
        return reply.code(400).send({ error: `vaultPath is not an existing directory: ${vaultPath}` });
      finalRepoPath = vaultPath!;
      finalVaultPath = vaultPath!;
    }
    // Card 793010d9 — referenceRepos/noGateByDesign/denyGlobs/repos/config/triple-containment/pin
    // pre-flight all run through the ONE shared create-input validator (projects/create-input.ts); see
    // that module's own doc for the chain and why it exists. `pairingIsIntentional: !repoPath` matches
    // the vault-only create branch above — no separate repo was ever given there, so an equal vaultPath/
    // repoPath is the INTENTIONAL pairing, not a user-supplied alias.
    const projectId = randomUUID();
    const createCheck = await validateProjectCreateInput(deps.db, b, { projectId, repoPath: finalRepoPath, vaultPath: finalVaultPath, pairingIsIntentional: !repoPath });
    if (!createCheck.ok) return reply.code(createCheck.status).send({ error: createCheck.error });
    const { referenceRepos, noGateByDesign, denyGlobs, repos, repoGateWarning, config } = createCheck.value;
    const project: Project = {
      id: projectId, name: b.name, repoPath: finalRepoPath, vaultPath: finalVaultPath,
      config, createdAt: new Date().toISOString(), archivedAt: null,
      reserved: false, // a human-created project via REST is an ordinary project (never reserved/system)
      referenceRepos,
      noGateByDesign,
      denyGlobs,
      repos,
      vaultOnly: !repoPath, // the vault-only branch above — no separate repo was ever given
    };
    try { deps.db.insertProject(project); } catch (e) { if (e instanceof CommondirPinConflictError) return reply.code(409).send({ error: e.message }); throw e; }
    const projectRead = redactSessionEnvForRead(project);
    return reply.code(201).send(repoGateWarning ? { ...projectRead, warning: repoGateWarning } : projectRead);
  });

  // Soft-archived projects (read-only) — the web "Archived" section that surfaces restore / permanent-
  // delete. Static path, declared before /api/projects/:id so it never collides with the param routes.
  // Card 6bfc3bfb: same redaction as GET /api/projects — a pure READ, and EXPECTED_TIER_1 (trust-tier.mjs),
  // so unlike its sibling routes this one is reachable by a token-authenticated remote client, not just
  // loopback. ArchivedProjects (packages/web/src/pages/Projects.tsx) never reads config.sessionEnv back
  // out of this response — it only feeds restore/permanent-delete, neither of which touches sessionEnv.
  app.get("/api/projects/archived", async () => deps.db.listArchivedProjects().map(redactSessionEnvForRead));

  // --- HUMAN-only project management (rename / archive / restore / PERMANENT delete). These are
  // DESTRUCTIVE, trust-boundary surfaces exposed ONLY here on the loopback REST — exactly like session
  // archive/delete + gateCommand. NO agent MCP tool (loom-tasks / loom-orchestration / loom-platform /
  // loom-audit) reaches any of them: an agent can never rename, archive, or delete a project/agent.
  // Two GUARDS, server-side with clear 4xx: (a) the reserved "Loom Platform" home is NEVER archivable
  // or deletable; (b) a project/agent with any LIVE session is blocked ("stop the fleet first"). ---

  // STRUCTURAL edit of a project (name / vaultPath / referenceRepos). Distinct from the config PATCH
  // below (the validated machine config). Allowed on a reserved project (metadata only — not a removal).
  app.patch("/api/projects/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const p = deps.db.getProject(id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const b = (req.body ?? {}) as { name?: unknown; vaultPath?: unknown; repoPath?: unknown; referenceRepos?: unknown; noGateByDesign?: unknown; denyGlobs?: unknown; repos?: unknown };
    if (b.name !== undefined && (typeof b.name !== "string" || !b.name.trim()))
      return reply.code(400).send({ error: "name must be a non-empty string" });
    if (b.vaultPath !== undefined && typeof b.vaultPath !== "string")
      return reply.code(400).send({ error: "vaultPath must be a string" });
    if (b.repoPath !== undefined && (typeof b.repoPath !== "string" || !b.repoPath.trim()))
      return reply.code(400).send({ error: "repoPath must be a non-empty string" });
    // repoPath REBIND (human-only): the SHARED guard (isGitRepo + live-worktree refusal), identical to
    // the elevated platform MCP project_update. A non-repo or a live worktree session blocks the write.
    // expandTilde runs right after trim, before the isGitRepo check, so the STORED repoPath is expanded.
    // Parsed BEFORE the vaultPath guard below (card 6a48b759) so that guard's alias check compares
    // against the EFFECTIVE post-patch repoPath (a same-call repoPath/vaultPath rebind), not the
    // pre-patch one — same reasoning as the repos-registry re-check further down.
    const repoPath = b.repoPath === undefined ? undefined : expandTilde((b.repoPath as string).trim());
    if (repoPath !== undefined) {
      // A repoPath REBIND repoints the project's git — more than metadata; REFUSE it on the reserved
      // Platform home (mirroring the DELETE/archive reserved refusals below). Benign metadata edits
      // (name / vaultPath) stay allowed on a reserved project.
      if (p.reserved) return reply.code(400).send({ error: "cannot rebind the repoPath of a reserved/system project (your platform home board)" });
      // @decision d25e4ea7 — humanAuthorized:true is a no-op here today (the reserved refusal just
      // above always fires first for a reserved project) but keeps this call correct in isolation
      // should that inline guard ever be refactored away.
      const check = await checkRepoRebind(deps.db, id, repoPath, { humanAuthorized: true });
      if (!check.ok) return reply.code(400).send({ error: check.error, ...(check.liveSessions ? { liveSessions: check.liveSessions } : {}) });
    }
    // SHARED update guard (card 6a48b759): trim/expand/absolute-validate a real rebind, and refuse an
    // explicit "" (UNBIND — card 9fe578b3, completing cdc3792d's vault-optional story) that would strand a
    // VAULT-ONLY project — identical across every project_update-shaped write surface. Containment (does
    // this vaultPath alias/nest into a code repo) is NOT this function's job any more — see the shared
    // triple check below, which runs on the full effective {repoPath, vaultPath, repos} regardless of
    // which of the three this PATCH actually touches (card 5ba4412d review follow-up).
    const vaultCheck = await checkVaultPathUpdate(p, b.vaultPath as string | undefined);
    if (!vaultCheck.ok) return reply.code(400).send({ error: vaultCheck.error });
    const vaultPath = vaultCheck.value;
    // referenceRepos (reference-repos epic Phase 2, card f4888775): HUMAN-only on this REST PATCH path —
    // same validator + trust posture as the REST create path above.
    let referenceRepos: string[] | undefined;
    if (b.referenceRepos !== undefined) {
      const check = await validateReferenceRepos(b.referenceRepos);
      if (!check.ok) return reply.code(400).send({ error: check.error });
      referenceRepos = check.value;
    }
    // noGateByDesign (card 58b0bb60): HUMAN-only on this REST PATCH path — same trust posture as
    // referenceRepos/repoPath above. A plain boolean; `undefined` leaves the stored value untouched.
    if (b.noGateByDesign !== undefined && typeof b.noGateByDesign !== "boolean")
      return reply.code(400).send({ error: "noGateByDesign must be a boolean" });
    // denyGlobs (card d5d3bdc9): HUMAN-only on this REST PATCH path — same trust posture as above.
    // `undefined` leaves the stored value untouched; an explicit [] opts the project out entirely.
    let denyGlobs: string[] | undefined;
    if (b.denyGlobs !== undefined) {
      const check = validateDenyGlobs(b.denyGlobs);
      if (!check.ok) return reply.code(400).send({ error: check.error });
      denyGlobs = check.value;
    }
    // repos (multi-repo epic 49136451): HUMAN-only on this REST PATCH path — same trust posture as
    // referenceRepos/repoPath above. `undefined` leaves the stored registry untouched. Validated against
    // the EFFECTIVE post-patch repoPath/vaultPath (a same-call repoPath/vaultPath rebind must be checked
    // against, not the pre-patch value) so a registry entry can never alias whatever this same PATCH ends
    // up binding as primary.
    let repos: RepoRegistryEntry[] | undefined;
    // Set ONLY on a genuine `repos` registry change (never on the repoPath/vaultPath-rebind branch below,
    // which re-validates the SAME array and so always diffs empty) — the live-manager/platform notify
    // fired after the write below (card 540a3281).
    let repoRegistryDiff: RepoRegistryDiff | undefined;
    let repoGateWarning: string | undefined;
    if (b.repos !== undefined) {
      // existingKeys (card e3fcd8ea): the PRE-patch stored keys — exempts a legacy stale-shaped key this
      // PATCH is merely carrying forward (echoed or kept) from the shape check, never one newly added here.
      const check = await validateRepoRegistry(b.repos, { repoPath: repoPath ?? p.repoPath, vaultPath: vaultPath ?? p.vaultPath, existingKeys: new Set(p.repos.map((r) => r.key)) });
      if (!check.ok) return reply.code(400).send({ error: check.error });
      if (check.warnings.length) repoGateWarning = check.warnings.join(" | ");
      // LIVE-WORKTREE GUARD (CARRIED 3, multi-repo epic 49136451 phase 2): a `repos` edit can repath or
      // remove an entry a LIVE worker's worktree was cut from — stranding it exactly like an unguarded
      // repoPath rebind would. Same blanket per-project policy as checkRepoRebind (registry edits are
      // rare/human-only; a precise per-key diff isn't worth the added complexity) — see
      // checkLiveWorktreeSessions's doc. Code Review Minor 6: exempt a genuine NO-OP (the validated/
      // canonicalized registry is deep-equal to what's already stored) — mirrors the repoKey retarget
      // guards' own no-op exemption. Without this, a full-object PATCH that simply echoes back an
      // unchanged registry (the shape a future registry-editing UI would naturally send) would 400 every
      // settings edit while any worker anywhere in the project is live, even though nothing would change.
      if (JSON.stringify(check.value) !== JSON.stringify(p.repos)) {
        const liveCheck = checkLiveWorktreeSessions(deps.db, id);
        if (!liveCheck.ok) return reply.code(400).send({ error: liveCheck.error, ...(liveCheck.liveSessions ? { liveSessions: liveCheck.liveSessions } : {}) });
        // Same no-op gate as the live-worktree guard just above — a real change was just confirmed, so
        // this is the ONE place in the whole handler that can ever produce a non-empty diff.
        repoRegistryDiff = diffRepoRegistry(p.repos, check.value);
      }
      repos = check.value;
    } else if ((repoPath !== undefined || vaultPath !== undefined) && p.repos.length > 0) {
      // repos OMITTED, but repoPath and/or vaultPath IS changing on this SAME PATCH (code-review Major 1):
      // the anti-alias invariant validateRepoRegistry enforces at write time must be RE-CHECKED against
      // the NEW primary too, or a repoPath/vaultPath rebind alone (which skips this block entirely when
      // repos is omitted) can silently create the exact alias this validator exists to block — a registry
      // entry that now points at the SAME git dir as the new primary, exactly the state phase 2's
      // worktree/branch-keying repo axis cannot tolerate (two worktrees racing on one dir + branch
      // namespace). Re-run the SAME shared validator against the project's UNCHANGED registry data +
      // the effective new repoPath/vaultPath; reject the whole PATCH on conflict. On success, refresh the
      // stored registry to the re-canonicalized result (cheap, and keeps it byte-consistent with a fresh
      // write rather than leaving stale un-canonicalized entries from before this fix).
      // existingKeys (card e3fcd8ea): validating p.repos against ITSELF — every one of its own keys is by
      // definition already stored, so a legacy stale-shaped key must not 400 a rebind it had no part in.
      const check = await validateRepoRegistry(p.repos, { repoPath: repoPath ?? p.repoPath, vaultPath: vaultPath ?? p.vaultPath, existingKeys: new Set(p.repos.map((r) => r.key)) });
      if (!check.ok) return reply.code(400).send({ error: `repoPath/vaultPath rebind conflicts with the existing repos registry: ${check.error}` });
      repos = check.value;
    }
    // Card 5ba4412d review follow-up: the SHARED containment check on the FULL effective triple, run
    // whenever ANY of repoPath/vaultPath/repos is part of THIS patch — a repoPath-only rebind or a
    // repos-only edit can put an UNCHANGED vaultPath into the forbidden state just as easily as a vaultPath
    // edit can, and the per-field checks above never catch that (they only fire on their OWN field).
    if (repoPath !== undefined || vaultPath !== undefined || repos !== undefined) {
      const tripleCheck = await checkVaultRepoTripleContainment(
        { repoPath: repoPath ?? p.repoPath, vaultPath: vaultPath ?? p.vaultPath, repos: repos ?? p.repos },
        { pairingIsIntentional: p.vaultOnly, foreign: foreignRepoContext(deps.db, p.id) },
      );
      if (!tripleCheck.ok) return reply.code(400).send({ error: tripleCheck.error });
    }
    // Card b98957e9 (fix round): the SHARED vaultOnly-flag guard — a repoPath rebind that diverges the
    // pair clears the fact in this same write, a repoPath+vaultPath move that stays paired leaves it
    // untouched, and a vaultPath-ONLY move that would unpair a vault-only project is REFUSED outright (see
    // checkVaultOnlyOnUpdate's own doc for why this must not silently clear the fact instead).
    const vaultOnlyCheck = checkVaultOnlyOnUpdate(p, { repoPath, vaultPath });
    if (!vaultOnlyCheck.ok) return reply.code(400).send({ error: vaultOnlyCheck.error });
    const vaultOnlyPatch = vaultOnlyCheck.vaultOnlyPatch;
    const namePatch = b.name === undefined ? undefined : (b.name as string).trim();
    // @decision 3a5c5d4a (round 6, S-3) — updateProject refuses (throws) on a commondir-trust-pin
    // conflict; surface that as the SAME 409 shape every other refusal in this handler already uses.
    // @decision 87b1c8a1 — narrowed to CommondirPinConflictError; any OTHER throw is a real internal
    // fault and propagates as a real 500, not a false 409.
    try {
      deps.db.updateProject(id, {
        name: namePatch,
        vaultPath,
        repoPath,
        referenceRepos,
        noGateByDesign: b.noGateByDesign as boolean | undefined,
        denyGlobs,
        repos,
        vaultOnly: vaultOnlyPatch,
      });
    } catch (e) { if (e instanceof CommondirPinConflictError) return reply.code(409).send({ error: e.message }); throw e; }
    // STALE-PROMPT LINT (card 0597e092): `p` is the PRE-update row (fetched at the top of this handler,
    // before the write above), so this compares old-vs-new correctly. Read BEFORE the notify block below
    // so a rename note and a stale-prompt warning are computed from the exact same write.
    const staleStartupPrompts = lintStalePromptsOnProjectChange(deps.db, id, p, { name: namePatch, repoPath, vaultPath });
    // NOTIFY live manager/platform sessions of a REAL repos registry change (card 540a3281): the write
    // above already succeeded — this is a best-effort FYI, never allowed to turn a successful PATCH into
    // an error. `resolveSettleNudgeTarget`-style lineage resolution is deliberately NOT used here (unlike
    // the merge/gate completion nudges) — a manager/Lead that recycled between the edit and now simply
    // gets no nudge; the NEXT live occupant's own spawn-time `composeManagerStartupPrompt` already reads
    // the current registry fresh, so there's no stale-state risk to cover, only a best-effort FYI to a
    // session that's live RIGHT NOW.
    if (repoRegistryDiff) {
      const projectName = (b.name === undefined ? undefined : (b.name as string).trim()) ?? p.name;
      const managerNote = composeRepoRegistryChangeNote(repoRegistryDiff);
      for (const m of deps.db.listLiveManagersInProject(id)) {
        try { deps.pty.enqueueStdin(m.id, managerNote); } catch (e) { logManagerNudgeFailure(m.id, e); }
      }
      // Platform (Lead) sessions span every project (card 540a3281 / sibling card a0dff493) and dispatch
      // cards at an explicit `repoKey` via `project_task_create`/`project_task_update` exactly like a
      // manager does, so a Lead holding a stale registry has the identical failure mode. Its own session
      // is never scoped to THIS project, so its note names the project explicitly (a manager's doesn't —
      // it's already scoped to exactly one project and its own name would be redundant).
      const leadNote = composeRepoRegistryChangeNote(repoRegistryDiff, { projectName });
      for (const lead of deps.db.listLivePlatformSessions()) {
        try { deps.pty.enqueueStdin(lead.id, leadNote); } catch (e) { logManagerNudgeFailure(lead.id, e); }
      }
    }
    // staleStartupPrompts is ADDITIVE on this response — always present (possibly []), never a field on
    // the stored Project itself; a rename/repoPath-change lint result, not project state.
    return { ...redactSessionEnvForRead(deps.db.getProject(id)!), staleStartupPrompts, ...(repoGateWarning ? { warning: repoGateWarning } : {}) };
  });

  // Soft-remove (archive) a project — hides it from the project list; rows/sessions are retained.
  // GUARD: refuse the reserved home; refuse while any session is live (stop the fleet first).
  app.delete("/api/projects/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const p = deps.db.getProject(id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    if (p.reserved) return reply.code(400).send({ error: "cannot archive a reserved/system project (your platform home board)" });
    const live = deps.db.countLiveSessionsInProject(id);
    if (live > 0) return reply.code(400).send({ error: `cannot archive a project with live sessions — stop the fleet first (${live} still live)` });
    deps.db.archiveProject(id);
    // Card 5eace211: the project's shared work dir is KEPT on a soft archive (mirrors rows/sessions
    // staying retained) — `restoreProject` un-archives everything as if nothing happened, and deleting
    // this dir would break that guarantee. Report its size instead — ASYNC + BOUNDED (never a sync walk
    // on a request handler), awaited inline since this is a one-off human action, not a hot path.
    const workDirUsage = await measureDirBytesBoundedAsync(projectWorkDir(id), ARCHIVE_WORK_DIR_MEASURE_BOUNDS);
    return { ok: true, workDir: { bytes: workDirUsage.bytes, truncated: workDirUsage.truncated } };
  });

  // Restore a soft-archived project back to the picker (clear archived_at) — mirrors session restore.
  app.post("/api/projects/:id/restore", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getProject(id)) return reply.code(404).send({ error: "project not found" });
    deps.db.restoreProject(id);
    return redactSessionEnvForRead(deps.db.getProject(id)!);
  });

  // PERMANENTLY delete a project (DISTINCT from the bare DELETE archive above) — irreversible CASCADE of
  // its agents/sessions/tasks/schedules/keys/runs + their on-disk transcript snapshots. The strong
  // type-the-name confirm is the web's job; this just enforces the guards then executes. GUARD: refuse
  // the reserved home; refuse while any session is live.
  // The ONE irreversible-delete sequence shared by this route and the archived-project purge below: a
  // mandatory DB snapshot first, then the guards RE-RUN synchronously (the snapshot is awaited, and a
  // restore / session start / gate can land during it), then deleteProject with NO await in between.
  // A changed state is a 409 and the snapshot is kept.
  type Refusal = { code: number; error: string } | null;
  const backedUpDelete = async (id: string, recheck: () => Refusal) => {
    const backup = await (deps.takePurgeBackup ?? takePrePurgeBackup)();
    if (!backup) return { ok: false as const, code: 500, error: "could not take the pre-delete database backup — nothing was deleted" };
    const changed = recheck();
    if (changed) return { ok: false as const, code: 409, error: `${changed.error} (the project changed while the backup was being taken — nothing was deleted; the backup was kept at ${backup})` };
    const { sessionIds } = deps.db.deleteProject(id);
    // Card 5eace211 Code Review MAJOR / card c2fc8d84: both removals below are ASYNC + bounded (killable
    // child processes, never the libuv threadpool) and awaited SEQUENTIALLY, deliberately not
    // parallelized — see docs/decisions/c2fc8d84-*.md for why, and the combined worst-case response time.
    //
    // @decision c2fc8d84 — keep these two awaits sequential; do not parallelize them "for speed".
    await deleteProjectArchives(id); // best-effort: drop the whole LOOM_HOME/archives/<id> snapshot dir
    await deleteProjectWorkDir(id);
    return { ok: true as const, backup, sessionIds };
  };
  const permanentRefusal = (id: string): Refusal => {
    const p = deps.db.getProject(id);
    if (!p) return { code: 404, error: "project not found" };
    if (p.reserved) return { code: 400, error: "cannot delete a reserved/system project (your platform home board)" };
    const live = deps.db.countLiveSessionsInProject(id);
    if (live > 0) return { code: 400, error: `cannot delete a project with live sessions — stop the fleet first (${live} still live)` };
    // Card 5eace211: the "no live session" guard above does not, by itself, rule out a still-running gate
    // (e.g. a daemon-initiated deploy/landing-check op) that may still be reading/writing this project's
    // shared work dir — check the live GateSemaphore registry explicitly before removing it.
    if (deps.sessions.hasLiveGateForProject(id)) return { code: 400, error: "cannot delete a project with a gate still running or queued for it — wait for it to settle first" };
    return null;
  };
  app.delete("/api/projects/:id/permanent", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const refused = permanentRefusal(id);
    if (refused) return reply.code(refused.code).send({ error: refused.error });
    const r = await backedUpDelete(id, () => permanentRefusal(id));
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { ok: true, backup: r.backup, deleted: { project: id, agents: true, sessions: r.sessionIds.length } };
  });

  // PURGE an ARCHIVED project — the confirm-first, backed-up sibling of the permanent delete above, which
  // the archived list uses. HUMAN-only loopback REST, deliberately no MCP twin on any router. Refuses
  // (server-side, not just in the UI) anything that is not archived, any reserved home, a live fleet and
  // a running gate; GET previews the per-kind counts the confirmation dialog shows.
  const purgeRefusal = (id: string): { code: number; error: string; name?: undefined } | { name: string; code?: undefined } => {
    const p = deps.db.getProject(id);
    if (!p) return { code: 404, error: "project not found" };
    if (p.reserved) return { code: 400, error: "cannot purge a reserved/system project (your platform home board)" };
    if (!p.archivedAt) return { code: 400, error: "only an ARCHIVED project can be purged — archive it first" };
    const live = deps.db.countLiveSessionsInProject(id);
    if (live > 0) return { code: 400, error: `cannot purge a project with live sessions — stop the fleet first (${live} still live)` };
    if (deps.sessions.hasLiveGateForProject(id)) return { code: 400, error: "cannot purge a project with a gate still running or queued for it — wait for it to settle first" };
    return { name: p.name };
  };
  app.get("/api/projects/:id/purge-preview", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const r = purgeRefusal(id);
    if (r.name === undefined) return reply.code(r.code).send({ error: r.error });
    return { project: { id, name: r.name }, items: deps.db.projectPurgePreview(id), backupDir: PRE_PURGE_BACKUP_DIR };
  });
  app.post("/api/projects/:id/purge", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const r = purgeRefusal(id);
    if (r.name === undefined) return reply.code(r.code).send({ error: r.error });
    const confirmName = (req.body as { confirmName?: unknown } | null)?.confirmName;
    if (confirmName !== r.name) return reply.code(400).send({ error: "confirmName must equal the project name exactly" });
    const items = deps.db.projectPurgePreview(id);
    // The snapshot is MANDATORY (it ignores `backup.enabled`) and lives in backups/pre-purge/, which the
    // auto-backup rotation never touches; a failed snapshot refuses the purge.
    const out = await backedUpDelete(id, () => {
      const again = purgeRefusal(id);
      if (again.name === undefined) return again;
      return confirmName === again.name ? null : { code: 400, error: "confirmName must equal the project name exactly" };
    });
    if (!out.ok) return reply.code(out.code).send({ error: out.error });
    return { ok: true, backup: out.backup, removed: { project: id, sessions: out.sessionIds.length, items } };
  });

  // PERMANENTLY delete an agent (CASCADE its sessions + their wakes/snapshots, its schedules, its runs).
  // HUMAN-only; no archive intermediate (an agent has no soft-archive). GUARD: refuse while any of the
  // agent's sessions is live ("stop the fleet first"). Nothing else guards it: the web shows the delete
  // button for every agent (the reserved home's seeded ones included), and the next boot re-seeds a deleted
  // standing agent of the setup home under a free name.
  app.delete("/api/agents/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    try {
      const result = deleteAgentCore(deps.db, id);
      return { ok: true, deleted: { agent: id, sessions: result.sessions } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === "agent not found") return reply.code(404).send({ error: message });
      return reply.code(400).send({ error: message });
    }
  });

  // Set a project's config override (the machine-writable config, schema-validated). Mirrors the
  // platform MCP's project_configure — same DEEP-MERGE-by-default / unset / replace grammar (card
  // 546034fa), so UI/REST and the agent share one validator + store AND one merge semantics.
  app.patch("/api/projects/:id/config", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const existing = deps.db.getProject(id);
    if (!existing) return reply.code(404).send({ error: "project not found" });
    // Accepts a bare `{...}` body (the whole thing IS the config, legacy shape) or a wrapped
    // `{config?, unset?, replace?}` — detected by the presence of ANY of those three top-level keys, so
    // an unset-only or replace-only PATCH (config omitted) still resolves as wrapped, and a bare body's
    // own keys are never misread as sibling params.
    const body = (req.body ?? {}) as { config?: unknown; unset?: unknown; replace?: unknown };
    const rawObj = typeof req.body === "object" && req.body !== null ? (req.body as object) : null;
    const wrapped = rawObj !== null && ("config" in rawObj || "unset" in rawObj || "replace" in rawObj);
    // @decision 12400719 — an already-stored dotted sessionEnv key may still have its VALUE rotated;
    // only a genuinely NEW dotted key is rejected (mcp/platform.ts's dottedSessionEnvKeyError).
    const priorSessionEnvKeys = new Set(Object.keys((existing.config.sessionEnv ?? {}) as Record<string, unknown>));
    const v = validateProjectConfigOverride(wrapped ? body.config : req.body, { priorSessionEnvKeys });
    if (!v.ok) return reply.code(400).send({ error: `invalid config: ${v.error}` });
    // Card 61d32daf: a written card-policy list has every `match.cardIds` entry resolved to the full id of a card on
    // THIS project before it is stored; an unknown or ambiguous entry refuses the whole PATCH.
    const idsResolved = resolveWrittenCardPolicyIds(v.value, deps.db.listTasks(id), existing.config);
    if (!idsResolved.ok) return reply.code(400).send({ error: `invalid config: ${idsResolved.error}` });
    const written = idsResolved.value;
    const replace = wrapped && body.replace === true;
    const unset = wrapped && Array.isArray(body.unset) ? body.unset.filter((p): p is string => typeof p === "string" && p.length > 0) : [];
    // @decision b5faa194 — a colliding write+unset of the same path is REFUSED, not resolved either way
    // (silent data loss under merge-then-unset); check BEFORE the merge/unset run at all.
    const collisions = findConfigPatchUnsetCollisions(written, unset);
    if (collisions.length > 0) {
      return reply.code(400).send({ error: `config PATCH writes and unsets the same path(s): ${collisions.join(", ")} — the merge-then-unset order would silently discard the write; drop the colliding unset entr${collisions.length === 1 ? "y" : "ies"} or remove the write` });
    }
    // PATCH/MERGE (card 546034fa): deep-merge onto the existing override by default — matching every
    // MCP config-write surface — instead of replacing it wholesale, so a single-key PATCH (e.g. a
    // sessionEnv credential delivery) can never silently drop gateCommand/kanbanColumns/etc. `replace:
    // true` opts into the old whole-object-replace behavior verbatim.
    // @decision 1069c8e1 — no additiveOnlyRotationGuard here: this human REST PATCH is the documented
    // escape hatch for shrinking rotationMarkers / lowering rotationLiveCommitmentsFloor (Settings.tsx);
    // the agent-only guard would silently disable that release valve.
    let merged = replace ? written : mergeConfigOverride(existing.config, written);
    for (const p of unset) merged = unsetConfigPath(merged, p);
    // Route through the SAFE writer (not a blind setProjectConfig): a kanbanColumns change that drops/renames
    // a column re-keys the affected cards to the landing lane instead of ORPHANING them on a non-existent
    // column. A non-column patch stays byte-identical to the blind path. (tasks/columns.ts.)
    // "human" is honest here (card a0cafef2), not a placeholder: this REST PATCH is a human-only surface —
    // no agent MCP tool calls it (they route through the platform/setup/manager project_configure/
    // project_update tools below, each threading its OWN actor).
    const wrote = setProjectConfigSafe(deps.db, id, merged, "human");
    if (!wrote.ok) return reply.code(400).send({ error: wrote.error });
    // Card 6f13746c: a HUMAN cadence change (mergeGate / mergeGateInterval) clears `gateOwed` (the owner's escape when the gate itself is
    // broken) and writes a `cleared` ring row; the ungated counter is NOT reset. Compared on the RESOLVED values, so a no-op PATCH doesn't clear.
    {
      // Compared on the EFFECTIVE cadence ({cadence, interval}), not the raw fields: editing N while the gate is on changes nothing.
      const before = resolveMergeGateCadence(resolveConfig(existing.config).orchestration);
      const after = resolveMergeGateCadence(resolveConfig(merged).orchestration);
      if (before.cadence !== after.cadence || before.interval !== after.interval) deps.sessions.clearMergeGateOwedOnCadenceChange(id);
    }
    // Codescape v1 has no runtime registration (see codescape/supervisor.ts's CWD CONTRACT doc): serve
    // only ever sees the projects boot-ingested it. Flipping codescape.enabled ON here won't ingest this
    // project until the next daemon restart — log it so the gap isn't silent.
    if (resolveCodescapeConfig(v.value).enabled && !resolveCodescapeConfig(existing.config).enabled) {
      console.log(`[codescape] project ${id} codescape.enabled set — a daemon restart is required to ingest this project (v1)`);
    }
    // Card c6543bbd: a non-blocking advisory, scoped to whichever of these THIS PATCH actually wrote
    // (v.value.orchestration — never the pre-existing stored value) — a step like `cd web` that is a
    // WHOLE top-level `&&` step runs as its own process and never reaches the step after it.
    const gateWarning = gateCommandFieldWarnings({
      gateCommand: v.value.orchestration?.gateCommand,
      ungatedLandingCheckCommand: v.value.orchestration?.ungatedLandingCheckCommand,
      deployCommand: v.value.orchestration?.deployCommand,
    });
    const projectAfter = redactSessionEnvForRead(deps.db.getProject(id)!);
    return gateWarning ? { ...projectAfter, warning: gateWarning } : projectAfter;
  });

  // Read-only bounded change history for ONE project's config override (card a0cafef2, sibling of
  // GET /api/platform/config/history). Tier-0 (loopback-only, human-only), deliberately NOT promoted to
  // Tier-1 like the sibling project reads (board/tasks/agents/memory) above: unlike those, a project's
  // config can carry gateCommand (host-RCE), alertWebhook (data-exfil), and sessionEnv (arbitrary
  // delivered secrets, card e668518f) — this history exposes PRIOR values of those same fields, so it
  // inherits the config-PATCH route's own trust posture, not the read-only project-data routes' looser
  // one. `sessionEnv` values are additionally MASKED (card b2f9ce3a, redactSessionEnvHistoryEntry), and
  // likewise `alertWebhook.url` (card 5a5d7312, redactAlertWebhookHistoryEntry) — unlike gateCommand
  // (host-exec, not a leakable bearer value), rotating a leaked sessionEnv secret OR webhook URL through
  // the supported Settings flow is exactly the action that would otherwise archive the old value here
  // forever.
  app.get("/api/projects/:id/config/history", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getProject(id)) return reply.code(404).send({ error: "project not found" });
    return { entries: deps.db.listProjectConfigHistory(id).map((e) => redactAlertWebhookHistoryEntry(redactSessionEnvHistoryEntry(e))) };
  });

  // Atomic safe board-column layout change (task B) — the editor's mutation (card C), NOT the blind
  // config PATCH above. Diffs the desired layout against current, re-keys cards (renames + removals →
  // defaultLanding) and persists the columns in ONE transaction so no card is ever orphaned; HARD-rejects
  // a guard violation (no/duplicate defaultLanding+terminal, ≥1-column floor, bad rename) with a 400 +
  // reason, and returns soft warnings (dropping a non-required role lane) on success. HUMAN/REST-only.
  app.put("/api/projects/:id/columns", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getProject(id)) return reply.code(404).send({ error: "project not found" });
    const v = validateColumnLayout(req.body);
    if (!v.ok) return reply.code(400).send({ error: `invalid column layout: ${v.error}` });
    const result = deps.sessions.updateBoardColumns(id, v.value.columns, v.value.baseKeys);
    if (!result.ok && result.drift) {
      // 409: the editor's staged layout was based on a key set the board no longer has. Nothing was written;
      // the body carries the CURRENT layout so the client can re-apply its staged edits instead of dropping them.
      return reply.code(409).send({ error: result.error, code: "columns_drifted", ...result.drift });
    }
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return { ok: true, columns: result.columns, warnings: result.warnings };
  });

  // Reorder-only twin of the PUT above (card 67c43038), used by the board's lane drag + Move left/right.
  // Body `{keys}` = every current column key, once, in the new order; anything else is a 409 with the board
  // left untouched (a stale client must never be able to drop a newer column the way a whole-array PUT can).
  // HUMAN/REST-only like its sibling: Tier 0 by omission from TIER_1_ROUTES, loopback-bearer guarded as a
  // non-GET /api/* write, and no MCP tool calls it.
  app.put("/api/projects/:id/columns/order", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getProject(id)) return reply.code(404).send({ error: "project not found" });
    const v = validateColumnOrder(req.body);
    if (!v.ok) return reply.code(400).send({ error: `invalid column order: ${v.error}` });
    const result = deps.sessions.reorderBoardColumns(id, v.value.keys);
    if (!result.ok) return reply.code(result.conflict ? 409 : 400).send({ error: result.error });
    return { ok: true, columns: result.columns };
  });

  // --- Daemon-GLOBAL platform tuning (rate-limit numbers / watcher cadences / op timeouts) ---
  // HUMAN-only + NOT project-scoped (one shared daemon), exactly like the trust-boundary project
  // config PATCH above: NO agent MCP tool exposes this surface — globals are human-set only. GET
  // returns the stored override + the resolved platform group; PATCH validates → 400 on bad, else
  // upserts the singleton blob. (Boot-bound values take effect on the next daemon restart; rate-limit
  // & webhook timeouts resolve live — see the epic's restart-split.)
  app.get("/api/platform/config", async () => {
    const override = deps.db.getPlatformConfig();
    const resolved = resolveConfig(undefined, override);
    return { override, resolved: { ...resolved.platform, remoteAccess: resolved.remoteAccess } };
  });
  app.patch("/api/platform/config", async (req, reply) => {
    const v = validatePlatformConfigPatch((req.body as { config?: unknown })?.config ?? req.body);
    if (!v.ok) return reply.code(400).send({ error: `invalid platform config: ${v.error}` });
    // Shallow-merge the submitted top-level keys onto the PERSISTED config; an omitted key is left
    // alone, an explicit `null` (card fd55ac8a) deletes it.
    //
    // @decision ba9ccd75 — DEEP_MERGE_GROUPS get a
    // FIELD-BY-FIELD merge instead — a shallow replace here silently wipes sibling fields in that group.
    const DEEP_MERGE_GROUPS = new Set(["rateLimit", "watchers", "timeouts", "backup", "gateRetry", "harness", "remoteAccess"]);
    const before = deps.db.getPlatformConfig();
    const merged: Record<string, unknown> = { ...before };
    for (const [key, val] of Object.entries(v.value)) {
      if (val === null) {
        delete merged[key];
      } else if (val !== undefined && DEEP_MERGE_GROUPS.has(key)) {
        const existingGroup: Record<string, unknown> = { ...(merged[key] as Record<string, unknown> | undefined) };
        for (const [fieldKey, fieldVal] of Object.entries(val as Record<string, unknown>)) {
          if (fieldVal === null) delete existingGroup[fieldKey];
          else if (fieldVal !== undefined) existingGroup[fieldKey] = fieldVal;
        }
        merged[key] = existingGroup;
        // Code-review note (card ba9ccd75): an all-blank grid save now submits every field individually
        // `null`'d rather than the whole-group `null` sentinel (Settings.tsx no longer has a reason to
        // compute "would this end up empty" — that was exactly the client-side invariant-tracking this
        // card removed). So `existingGroup` can end up `{}` here — persisted as e.g. `rateLimit: {}`
        // rather than the key being deleted entirely. This is INERT, not a bug: resolvePlatform reads
        // every field with `??`, so an empty group resolves identically to an absent one. Leave it —
        // making the client special-case "all fields blank ⇒ send whole-group null instead" would
        // reintroduce client-side bookkeeping about the group's contents, the exact thing deep-merging
        // server-side was meant to make unnecessary. Whole-group `null` stays fully supported (see the
        // `val === null` branch above); it's just not this form's path to it anymore.
      } else if (val !== undefined && key === "integrations") {
        // @decision eaf2d79f — `integrations` merges TWO levels (integration, then field): a one-level
        // merge would still replace `codescape` wholesale and drop its `path` on a `{memoryCeilingMb}` PATCH.
        const existing = { ...(merged[key] as Record<string, Record<string, unknown> | undefined> | undefined) };
        for (const [integ, fields] of Object.entries(val as Record<string, Record<string, unknown> | null | undefined>)) {
          if (fields === null) delete existing[integ];
          else if (fields !== undefined) {
            const group: Record<string, unknown> = { ...existing[integ] };
            for (const [fk, fv] of Object.entries(fields)) {
              if (fv === null) delete group[fk];
              else if (fv !== undefined) group[fk] = fv;
            }
            existing[integ] = group;
          }
        }
        merged[key] = existing;
      } else if (val !== undefined) {
        merged[key] = val;
      }
    }
    // Re-validate the merged result too, so a partial body can't bypass the bounds/shape checks the old
    // full-blob path enforced — and so a `null` (whole-group or per-field) can never itself reach
    // `setPlatformConfig` (the merge above always strips it back out first).
    const mv = validatePlatformConfigOverride(merged);
    if (!mv.ok) return reply.code(400).send({ error: `invalid platform config: ${mv.error}` });
    deps.db.setPlatformConfig(mv.value);
    // card db1e3503: record who/when/what changed. "human" is honest, not a placeholder — this PATCH is
    // platform_config's ONLY write surface (see platformConfigOverrideSchema's doc: no agent MCP tool
    // anywhere calls db.setPlatformConfig), so every write through here really is a human REST caller.
    // A no-op PATCH (nothing actually differed from `before`) records nothing — see the method's own doc.
    deps.db.recordPlatformConfigChange(before, mv.value, "human");
    // daa5d02f: a changed human-only `sharedVaultRoots` list starts any boot-refused vault it now recognizes.
    // Best-effort — never fails the write the human asked for.
    if (deps.onSharedVaultRootsChanged && JSON.stringify(before.sharedVaultRoots ?? []) !== JSON.stringify(mv.value.sharedVaultRoots ?? [])) {
      try { await deps.onSharedVaultRootsChanged(); } catch (e) { console.warn(`[platform-config] vault rescan after sharedVaultRoots change failed: ${(e as Error).message}`); }
    }
    return { ok: true, override: mv.value };
  });
  // Read-only bounded change history for platform_config (card db1e3503) — newest first. Same trust tier
  // as the GET/PATCH above: HUMAN-only unauthed loopback, no agent MCP surface.
  app.get("/api/platform/config/history", async () => {
    return { entries: deps.db.listPlatformConfigHistory() };
  });

  // --- Host-tool integrations (card 8dc5ebb9): live detect/validate. HUMAN-only loopback REST, NOT an
  // MCP tool — no agent tool anywhere exposes this (mirrors the python-provisioning / capability status
  // reads above). READ-ONLY: writing a path goes through the EXISTING PATCH /api/platform/config above
  // (the `integrations` key just slots into that same validator) — no separate write endpoint needed.
  // Derives each tool's state by calling the SAME resolver the real spawn path uses, so this can never
  // drift from actual spawn behavior (see integrations/detect.ts).
  app.get("/api/integrations", async () => ({ integrations: await detectIntegrations(deps.db.getPlatformConfig()) }));

  app.post("/api/projects/:id/agents", async (req, reply) => {
    const projectId = (req.params as { id: string }).id;
    if (!deps.db.getProject(projectId)) return reply.code(404).send({ error: "project not found" });
    const b = (req.body ?? {}) as { name?: string; startupPrompt?: string };
    if (!b.name || typeof b.name !== "string") return reply.code(400).send({ error: "name required" });
    // Card 46d1faa5: the create-side twin of the rename check (trim, non-empty, no name/slug twin, no
    // reserved setup-home name). Seeders insert through their own idempotent path, not this route.
    const named = resolveAgentName(b.name, newAgentNameScope(deps.db, projectId));
    if (!named.ok) return reply.code(400).send({ error: named.error });
    const agent: Agent = {
      id: randomUUID(), projectId, name: named.name,
      startupPrompt: b.startupPrompt ?? "", position: deps.db.listAgents(projectId).length,
      profileId: null, // additive: agents start profile-less (P3 wires up profile assignment)
      endpoint: false, ioSchema: null, // Agent Runs R1: new agents are non-endpoint (flip via PATCH below)
    };
    deps.db.insertAgent(agent);
    // @decision e7dabf95 — re-read from the DB rather than echoing the in-memory `agent` object:
    // insertAgent silently strips control bytes at write time, so the local object can diverge from it.
    const created = deps.db.getAgent(agent.id) ?? agent;
    // Advisory only (card 5338a86a) — never blocks the create; see agents/promptLint.ts.
    const warning = agentCreatePromptWarning(deps.db, { startupPrompt: created.startupPrompt, profileId: created.profileId, connections: created.connections, projectId: created.projectId });
    return reply.code(201).send(warning ? { ...created, promptWarning: warning } : created);
  });

  // Edit an agent preset (name / startup prompt / profile / Agent Runs endpoint flag). Same store the
  // spawn path reads, so a saved prompt is injected as the first turn of the NEXT new session.
  // The `endpoint` flag + `ioSchema` are a HUMAN-only trust-boundary surface (Agent Runs R1): flagging
  // an agent API-exposable is exposed ONLY here on the loopback REST, NEVER via an MCP tool (the
  // orchestration/platform agent-write tools enumerate name/startupPrompt/profileId only) — an agent
  // can never self-publish as an endpoint, mirroring how profile role / gateCommand are gated.
  app.post("/api/agents/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const existing = deps.db.getAgent(id);
    if (!existing) return reply.code(404).send({ error: "agent not found" });
    // PATCH validation + normalization is shared with the elevated loom-platform agent_update MCP tool
    // (agents/validate.ts) so the two write paths can't diverge. allowEndpointFlags:true keeps the
    // HUMAN-only endpoint/ioSchema (Agent Runs R1) writable here — the MCP path passes false.
    // Card caca806c: allowCredentialGrants:true, same posture — connections/capabilities are HUMAN-only,
    // and no MCP agent_update/agent_create inputSchema ever declares either key.
    const v = validateAgentPatch(req.body, (pid) => !!deps.db.getProfile(pid), { allowEndpointFlags: true, allowCredentialGrants: true, allowRemoteControl: true, nameScope: agentNameScope(deps.db, existing) });
    if (!v.ok) return reply.code(v.kind === "notFound" ? 404 : 400).send({ error: v.error });
    // Card caca806c: write-time refusal for a credential grant this agent's own project can't reach
    // (mirrors connections/store.ts's isConnectionUsableByProject), plus the oauth2-can't-statically-
    // inject guard (capabilityGrantBindingError, same function the profile write path already uses; both
    // now live behind agentCredentialGrantWriteError).
    if ("connections" in v.patch || "capabilities" in v.patch) {
      // Shared with the add-one route below (decision b1df40f2): scope + oauth2-binding + codex checks.
      const grantErr = agentCredentialGrantWriteError(deps.db, existing, v.patch, (id) => getConnectionMetadata(deps.db, id)?.projectId);
      if (grantErr) return reply.code(400).send({ error: grantErr });
    } else if ("profileId" in v.patch && v.patch.profileId != null) {
      // Rebinding onto a codex profile while the agent already carries capabilities (R4, rebind leg).
      const codexErr = agentCapabilitiesCodexProfileError(existing.capabilities, deps.db.getProfile(v.patch.profileId)?.harness);
      if (codexErr) return reply.code(400).send({ error: codexErr });
    }
    // @decision 8b236b22 — human-only, audit-only (no guard, this caller is already trusted): compute
    // the old/new bound profile's widening whenever `profileId` is a patch key at all.
    let rebindReach: ReturnType<typeof recordAgentProfileRebindReach> | undefined;
    if ("profileId" in v.patch) {
      const newProfile = v.patch.profileId != null ? deps.db.getProfile(v.patch.profileId)! : null;
      const { before: beforeFields, after: afterFields } = rebindWideningFields(deps.db, existing.profileId, newProfile);
      rebindReach = recordAgentProfileRebindReach(deps.db, {
        agentId: existing.id, agentName: existing.name, projectId: existing.projectId,
        before: beforeFields, after: afterFields, source: "rest",
      });
    }
    // Advisory only (card 5338a86a) — never blocks the update; see agents/promptLint.ts.
    const warning = agentUpdatePromptWarning(deps.db, existing, v.patch);
    deps.db.updateAgent(id, v.patch, "the Agents page or API");
    // Card afe1bc90 R2: a pending credential binding is satisfied when its REQUESTING agent's own grant
    // now carries the connection (the grant boundary moved from the profile to the agent).
    if (v.patch.connections) deps.db.markBindingsAppliedForAgent(id, v.patch.connections);
    // card 298b826e: connections are pinned on a session ROW at spawn and frozen across resume/fork/recycle.
    const addedConnections = (v.patch.connections ?? []).some((c) => !(existing.connections ?? []).includes(c));
    const connectionsFreshSpawnNote = addedConnections
      ? "This grant reaches only a session spawned FRESH after this save — a session that is merely " +
        "resumed or recycled keeps whatever connections it already had."
      : undefined;
    const updated = deps.db.getAgent(id);
    const withWarning = {
      ...updated,
      ...(warning ? { promptWarning: warning } : {}),
      ...(connectionsFreshSpawnNote ? { connectionsFreshSpawnNote } : {}),
    };
    return rebindReach ? { ...withWarning, rebindReach } : withWarning;
  });

  // Atomically ADD ONE connection id to an agent's grant list (decision b1df40f2). HUMAN-only loopback REST,
  // INTENTIONALLY NO MCP path (same trust posture as POST /api/agents/:id above). Exists because the whole-list
  // route replaces `connections`, so a read-then-write client can silently revoke a grant landed in between.
  app.post("/api/agents/:id/connections", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const existing = deps.db.getAgent(id);
    if (!existing) return reply.code(404).send({ error: "agent not found" });
    const connectionId = (req.body as { connectionId?: unknown } | null)?.connectionId;
    if (typeof connectionId !== "string" || connectionId === "") return reply.code(400).send({ error: "connectionId must be a non-empty string" });
    // Asymmetry with the whole-list route (which tolerates unknown ids): the ONE new id must exist.
    if (!getConnectionMetadata(deps.db, connectionId)) return reply.code(404).send({ error: "connection not found" });
    // Same validator as the whole-list route, fed the post-add list (nothing here may bypass it).
    const grantErr = agentCredentialGrantWriteError(deps.db, existing, { connections: [...(existing.connections ?? []), connectionId] }, (cid) => getConnectionMetadata(deps.db, cid)?.projectId);
    if (grantErr) return reply.code(400).send({ error: grantErr });
    // No await between the checks above and this synchronous read-modify-write transaction.
    const res = deps.db.addAgentConnection(id, connectionId);
    if (!res) return reply.code(404).send({ error: "agent not found" });
    deps.db.markBindingsAppliedForAgent(id, [connectionId]);
    return {
      ...deps.db.getAgent(id),
      added: res.added,
      ...(res.added ? { connectionsFreshSpawnNote: "This grant reaches only a session spawned FRESH after this save — a session that is merely resumed or recycled keeps whatever connections it already had." } : {}),
    };
  });

  // --- Agent Runs R1: project-scoped API keys (HUMAN-only, loopback REST — a TRUST-BOUNDARY surface
  // like the git/vault writers + the platform elevated surface). Minting / rotating / revoking a key
  // and editing its endpoint-agent allowlist are exposed ONLY here; NO MCP server (loom-tasks /
  // loom-orchestration / loom-platform / loom-audit) carries a key tool, so no agent can self-mint or
  // publish a key. The SECRET is hashed at rest (db) and returned PLAINTEXT exactly ONCE (on create +
  // rotate) — list/get never carry the secret or its hash. No run execution here (that's R2/R3). ---
  const KEY_STATUSES = new Set(["active", "paused", "revoked"]);
  // Validate the per-key caps blob: each dimension is omitted/null (uncapped) or a non-negative finite
  // number. Returns the normalized ApiKeyCaps, or an error string.
  const parseCaps = (raw: unknown): { ok: true; caps: ApiKeyCaps } | { ok: false; error: string } => {
    const src = (raw ?? {}) as Record<string, unknown>;
    const fields = ["maxConcurrentRuns", "dailyTokenCap", "dailySpendCap"] as const;
    const caps: ApiKeyCaps = { maxConcurrentRuns: null, dailyTokenCap: null, dailySpendCap: null };
    for (const f of fields) {
      const v = src[f];
      if (v === undefined || v === null) { caps[f] = null; continue; }
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return { ok: false, error: `${f} must be a non-negative number or null` };
      caps[f] = v;
    }
    return { ok: true, caps };
  };
  // Validate an endpoint-agent allowlist: an array whose every id is an endpoint=true agent in the project.
  const parseAllowlist = (projectId: string, raw: unknown): { ok: true; ids: string[] } | { ok: false; error: string } => {
    if (raw === undefined) return { ok: true, ids: [] };
    if (!Array.isArray(raw) || !raw.every((x) => typeof x === "string")) return { ok: false, error: "endpointAgentIds must be a string[]" };
    const v = deps.db.validateEndpointAllowlist(projectId, raw as string[]);
    if (!v.ok) return { ok: false, error: `agent ${v.badId} is not an endpoint agent in this project` };
    return { ok: true, ids: raw as string[] };
  };

  app.get("/api/projects/:id/keys", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getProject(id)) return reply.code(404).send({ error: "project not found" });
    return deps.db.listApiKeys(id); // PUBLIC metadata only (no secret/hash)
  });
  app.post("/api/projects/:id/keys", async (req, reply) => {
    const projectId = (req.params as { id: string }).id;
    if (!deps.db.getProject(projectId)) return reply.code(404).send({ error: "project not found" });
    const b = (req.body ?? {}) as { name?: string; endpointAgentIds?: unknown; caps?: unknown; status?: unknown };
    if (b.status !== undefined && !KEY_STATUSES.has(b.status as string)) return reply.code(400).send({ error: "status must be active|paused|revoked" });
    const allow = parseAllowlist(projectId, b.endpointAgentIds);
    if (!allow.ok) return reply.code(400).send({ error: allow.error });
    const caps = parseCaps(b.caps);
    if (!caps.ok) return reply.code(400).send({ error: caps.error });
    const { key, plaintext } = deps.db.createApiKey({
      projectId, name: (b.name ?? "").toString(), endpointAgentIds: allow.ids, caps: caps.caps,
      status: b.status as ApiKeyStatus | undefined,
    });
    // The ONE time the plaintext is returned — the client must store it now (never recoverable after).
    return reply.code(201).send({ key, plaintext });
  });
  // Edit a key's metadata: name / endpoint-agent allowlist / caps / status (pause + revoke live here).
  app.post("/api/keys/:keyId", async (req, reply) => {
    const keyId = (req.params as { keyId: string }).keyId;
    const existing = deps.db.getApiKey(keyId);
    if (!existing) return reply.code(404).send({ error: "key not found" });
    const b = (req.body ?? {}) as { name?: string; endpointAgentIds?: unknown; caps?: unknown; status?: unknown };
    const patch: { name?: string; endpointAgentIds?: string[]; caps?: ApiKeyCaps; status?: ApiKeyStatus } = {};
    if (typeof b.name === "string") patch.name = b.name;
    if (b.endpointAgentIds !== undefined) {
      const allow = parseAllowlist(existing.projectId, b.endpointAgentIds);
      if (!allow.ok) return reply.code(400).send({ error: allow.error });
      patch.endpointAgentIds = allow.ids;
    }
    if (b.caps !== undefined) {
      const caps = parseCaps(b.caps);
      if (!caps.ok) return reply.code(400).send({ error: caps.error });
      patch.caps = caps.caps;
    }
    if (b.status !== undefined) {
      if (!KEY_STATUSES.has(b.status as string)) return reply.code(400).send({ error: "status must be active|paused|revoked" });
      patch.status = b.status as ApiKeyStatus;
    }
    deps.db.updateApiKey(keyId, patch);
    return deps.db.getApiKey(keyId);
  });
  // Rotate a key's secret — invalidates the old plaintext, returns the new plaintext ONCE.
  app.post("/api/keys/:keyId/rotate", async (req, reply) => {
    const keyId = (req.params as { keyId: string }).keyId;
    const rotated = deps.db.rotateApiKey(keyId);
    if (!rotated) return reply.code(404).send({ error: "key not found" });
    return reply.send(rotated); // { key, plaintext }
  });
  // Hard-delete a key (permanent). A soft revoke (keep the audit row) is POST /api/keys/:id {status:'revoked'}.
  app.delete("/api/keys/:keyId", async (req, reply) => {
    const keyId = (req.params as { keyId: string }).keyId;
    if (!deps.db.getApiKey(keyId)) return reply.code(404).send({ error: "key not found" });
    deps.db.deleteApiKey(keyId);
    return { ok: true };
  });
  // Agent Runs R4a — per-key KILL-SWITCH (HUMAN-only, loopback, same trust-boundary surface as the key
  // admin above; NO MCP path). Pause the key FIRST (R1's authenticateApiKey blocks `paused`, so no NEW
  // run can auth mid-cancel), THEN cancel every in-flight run for the key via the R2/R3 teardown path.
  // The "buggy app looping runs burns the Max sub" guard — stronger than pause/revoke, which only block
  // NEW runs. Returns { cancelled: n }. Idempotent: a re-kill cancels nothing new and stays paused.
  app.post("/api/keys/:keyId/kill", async (req, reply) => {
    const keyId = (req.params as { keyId: string }).keyId;
    if (!deps.db.getApiKey(keyId)) return reply.code(404).send({ error: "key not found" });
    deps.db.updateApiKey(keyId, { status: "paused" });
    const inflight = deps.db.listInFlightRunsForKey(keyId);
    for (const r of inflight) deps.sessions.cancelRun(r.id);
    return { cancelled: inflight.length };
  });

  // --- Access-story Phase B (card 56ffe50a): the gateway token — HUMAN-only, loopback REST, same trust-
  // boundary posture as the api_keys admin above (mirrors its create/rotate/edit/delete shape). NOT in
  // trust-tier.ts's TIER_1_ROUTES allowlist, so once a remote bind is live these stay Tier-0 (loopback-
  // only) BY CONSTRUCTION — a remote caller (even one holding a valid gateway token) can never mint,
  // rotate, or revoke a gateway token over the wire; only the human at the loopback UI can. No MCP path —
  // no agent can reach this either. The plaintext is returned ONCE (create + rotate), same "hashed at
  // rest, plaintext once" contract as api_keys. ---
  const GATEWAY_TOKEN_STATUSES = new Set(["active", "paused", "revoked"]);
  app.get("/api/gateway-tokens", async () => deps.db.listGatewayTokens()); // PUBLIC metadata only (no secret/hash)
  app.post("/api/gateway-tokens", async (req, reply) => {
    const b = (req.body ?? {}) as { name?: unknown };
    if (b.name !== undefined && typeof b.name !== "string") return reply.code(400).send({ error: "name must be a string" });
    const { token, plaintext } = deps.db.createGatewayToken(typeof b.name === "string" ? b.name : "");
    // The ONE time the plaintext is returned — the client must store it now (never recoverable after).
    return reply.code(201).send({ token, plaintext });
  });
  // Edit a token's metadata: name / status (pause + revoke live here).
  app.post("/api/gateway-tokens/:tokenId", async (req, reply) => {
    const tokenId = (req.params as { tokenId: string }).tokenId;
    if (!deps.db.getGatewayToken(tokenId)) return reply.code(404).send({ error: "gateway token not found" });
    const b = (req.body ?? {}) as { name?: unknown; status?: unknown };
    const patch: { name?: string; status?: GatewayTokenStatus } = {};
    if (typeof b.name === "string") patch.name = b.name;
    if (b.status !== undefined) {
      if (!GATEWAY_TOKEN_STATUSES.has(b.status as string)) return reply.code(400).send({ error: "status must be active|paused|revoked" });
      patch.status = b.status as GatewayTokenStatus;
    }
    deps.db.updateGatewayToken(tokenId, patch);
    // Card 3c205fb5: a token moving to paused/revoked must stop authorizing EVERY socket it already
    // opened, not just future requests — close them in the same request as the status write. Activating
    // (or an unrelated name-only edit) closes nothing: there is nothing stale to cut off.
    if (patch.status === "paused" || patch.status === "revoked") {
      gatewayTokenSockets.closeAll(tokenId, WS_CLOSE_POLICY_VIOLATION, gatewayTokenCloseReason(patch.status));
    }
    return deps.db.getGatewayToken(tokenId);
  });
  // Rotate a token's secret — invalidates the old plaintext, returns the new plaintext ONCE.
  app.post("/api/gateway-tokens/:tokenId/rotate", async (req, reply) => {
    const tokenId = (req.params as { tokenId: string }).tokenId;
    const rotated = deps.db.rotateGatewayToken(tokenId);
    if (!rotated) return reply.code(404).send({ error: "gateway token not found" });
    // Card 3c205fb5: the OLD secret is dead the instant rotation happens (Db.rotateGatewayToken's own
    // doc) — a socket opened under it must go too, not just a future request presenting it.
    gatewayTokenSockets.closeAll(tokenId, WS_CLOSE_POLICY_VIOLATION, gatewayTokenCloseReason("rotated"));
    return reply.send(rotated); // { token, plaintext }
  });
  // Hard-delete a token (permanent). A soft revoke is POST /api/gateway-tokens/:id {status:'revoked'}.
  app.delete("/api/gateway-tokens/:tokenId", async (req, reply) => {
    const tokenId = (req.params as { tokenId: string }).tokenId;
    if (!deps.db.getGatewayToken(tokenId)) return reply.code(404).send({ error: "gateway token not found" });
    deps.db.deleteGatewayToken(tokenId);
    // Card 3c205fb5: the row (and every authority it granted) is gone — close whatever it still had open.
    gatewayTokenSockets.closeAll(tokenId, WS_CLOSE_POLICY_VIOLATION, gatewayTokenCloseReason("deleted"));
    return { ok: true };
  });

  // --- Agent Runs R3: the PUBLIC key-authed run API (the FIRST authed surface). Still LOOPBACK (the whole
  // daemon binds 127.0.0.1; this adds Bearer auth ON TOP — the human-only routes above stay unauthed-loopback,
  // unchanged). FAIL CLOSED: a missing/invalid key NEVER falls through to starting a run. A key reaches ONLY
  // its own project's allowlisted endpoint agents, and GET/cancel are own-run-scoped (another key's run → 404).
  // Caps ARE enforced here (R4a): the per-key concurrency / daily-token / daily-spend caps each gate the start
  // below and return 429 (NO run starts), checked only when actually about to start a run (after idempotency
  // replay). There is still no queue backpressure — a non-capped run starts immediately. ---

  /** Extract the Bearer token (the raw key plaintext); null when the header is absent/non-Bearer. */
  const bearerToken = (req: { headers: Record<string, unknown> }): string | null => {
    const h = req.headers["authorization"];
    if (typeof h !== "string" || !h.startsWith("Bearer ")) return null;
    const t = h.slice("Bearer ".length).trim();
    return t.length ? t : null;
  };
  /**
   * Authenticate a run request, FAILING CLOSED. On success → the public ApiKey. On failure → sends the
   * reply (401 for malformed/unknown/bad-secret — NEVER leaking which; 403 for paused/revoked, a valid
   * secret on a deactivated key) and returns null so the caller aborts. A missing token authenticates as
   * `malformed` (db.authenticateApiKey(null)) → 401.
   */
  const authRunKey = (req: { headers: Record<string, unknown> }, reply: FastifyReply): ApiKey | null => {
    const auth = deps.db.authenticateApiKey(bearerToken(req));
    if (auth.ok) return auth.key;
    if (auth.reason === "paused" || auth.reason === "revoked") { reply.code(403).send({ error: `API key ${auth.reason}` }); return null; }
    reply.code(401).send({ error: "invalid API key" }); // malformed | unknown | bad-secret — do NOT distinguish
    return null;
  };

  /** keyId → run starts admitted by POST /api/runs but not yet visible to countInFlightRunsForKey. */
  const reservedRunSlots = new Map<string, number>();
  // POST /api/runs — start a run (key-authed, async). 202 + { runId } on success.
  app.post("/api/runs", async (req, reply) => {
    const key = authRunKey(req, reply);
    if (!key) return reply; // authRunKey already sent 401/403
    const b = (req.body ?? {}) as { agent?: unknown; input?: unknown; schema?: unknown; webhook?: unknown; idempotencyKey?: unknown };
    if (typeof b.agent !== "string" || !b.agent) return reply.code(400).send({ error: "agent (id) required" });
    // Authorize: the agent MUST be on THIS key's endpoint allowlist (⇒ endpoint=true + same project, per R1).
    // A key can reach ONLY its own project's allowlisted endpoint agents — never another project's.
    if (!key.endpointAgentIds.includes(b.agent)) return reply.code(403).send({ error: "agent not allowlisted for this key" });
    // R3 hardening: re-check the LIVE endpoint flag — allowlist membership is captured at allowlist-edit
    // time, so un-endpointing an agent (PATCH {endpoint:false}) doesn't scrub it from keys that already
    // listed it. Refuse here for a clean 403 (startRun ALSO enforces this as the choke-point invariant).
    if (deps.db.getAgent(b.agent)?.endpoint !== true) return reply.code(403).send({ error: "agent is not an endpoint" });
    if (b.webhook !== undefined && b.webhook !== null && typeof b.webhook !== "string") return reply.code(400).send({ error: "webhook must be a string URL" });
    // Card 731aa517 round 2: unlike orchestration.alertWebhook.url (validated with z.string().url() at
    // write time), this field was only checked to be a string — a malformed URL reached guardedFetch
    // unvalidated. One-line parity fix; alertWebhook's own zod schema lives one layer up (platform.ts).
    if (typeof b.webhook === "string" && b.webhook) { try { new URL(b.webhook); } catch { return reply.code(400).send({ error: "webhook must be a valid URL" }); } }
    if (b.idempotencyKey !== undefined && b.idempotencyKey !== null && typeof b.idempotencyKey !== "string") return reply.code(400).send({ error: "idempotencyKey must be a string" });
    const webhook = (b.webhook as string | undefined) ?? null;
    const idempotencyKey = typeof b.idempotencyKey === "string" && b.idempotencyKey ? b.idempotencyKey : null;
    // Idempotency: a prior run for THIS (key, idempotencyKey) → return it, starting NO second run (no
    // double-spend of Max quota). Checked before AND, on a lost race, after the start (unique-index catch).
    if (idempotencyKey) {
      const existing = deps.db.getRunByIdempotency(key.id, idempotencyKey);
      if (existing) return reply.code(202).send({ runId: existing.id });
    }
    // Agent Runs R4a — per-key caps, enforced ONLY when actually about to START a new run (AFTER the
    // idempotency replay above, which starts nothing). Concurrency is the deterministic must-have; the
    // daily token cap is a coarse best-effort backstop over the R2 usage snapshot (no spend cap — Loom
    // has no cost model yet; see [[Agent Runs]]). At/over a cap → 429 and NO run starts.
    // Agent Runs follow-up #1 — best-effort run AUDIT at a cap-rejection. A 429 here creates NO run row, so
    // without this record the throttle is completely invisible (nothing in the runs list/UI). Wrapped so an
    // audit-store fault NEVER changes the 429 response or the cap logic — we only ADD the record alongside
    // the (unchanged) enforcement below. `observed` is captured from the SAME query the gate compares.
    const recordCapReject = (cap: "concurrency" | "daily_token" | "daily_spend", limit: number, observed: number) => {
      try {
        deps.db.insertRunEvent({
          id: randomUUID(), projectId: key.projectId, keyId: key.id, runId: null,
          kind: "cap_rejected", detail: { cap, limit, observed, agentId: b.agent },
          createdAt: new Date().toISOString(),
        });
      } catch { /* audit is best-effort — a write fault must never break the 429 / cap path */ }
    };
    if (key.caps.maxConcurrentRuns != null) {
      const inFlight = deps.db.countInFlightRunsForKey(key.id) + (reservedRunSlots.get(key.id) ?? 0);
      if (inFlight >= key.caps.maxConcurrentRuns) {
        recordCapReject("concurrency", key.caps.maxConcurrentRuns, inFlight);
        return reply.code(429).send({ error: "concurrency cap reached" });
      }
    }
    if (key.caps.dailyTokenCap != null) {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const used = deps.db.sumKeyTokensSince(key.id, since);
      if (used >= key.caps.dailyTokenCap) {
        recordCapReject("daily_token", key.caps.dailyTokenCap, used);
        return reply.code(429).send({ error: "daily token cap reached" });
      }
    }
    // Agent Runs #2 — daily SPEND cap (USD): mirrors the token-cap branch over `db.sumKeySpendSince`
    // (sum of per-run `usage.costUsd` across the trailing 24h). At/over the cap → 429 and NO run starts;
    // a cap_rejected audit row records it (best-effort, same store as the other caps). Best-effort by
    // nature — costUsd is 0 for unpriced models — so it's a backstop, not a hard billing guarantee.
    if (key.caps.dailySpendCap != null) {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const spent = deps.db.sumKeySpendSince(key.id, since);
      if (spent >= key.caps.dailySpendCap) {
        recordCapReject("daily_spend", key.caps.dailySpendCap, spent);
        return reply.code(429).send({ error: "daily spend cap reached" });
      }
    }
    // Reserve the concurrency slot synchronously (no await between the cap check above and here): the count
    // only sees INSERTED runs, and startRun inserts its row after an await, so without this reservation
    // concurrent requests all read a stale count. Released in `finally` once startRun settles.
    const reserveKeyId = key.caps.maxConcurrentRuns != null ? key.id : null;
    if (reserveKeyId) reservedRunSlots.set(reserveKeyId, (reservedRunSlots.get(reserveKeyId) ?? 0) + 1);
    try {
      const { run } = await deps.sessions.startRun({
        agentId: b.agent, input: b.input ?? null, schema: b.schema ?? null, keyId: key.id, webhook, idempotencyKey,
      });
      return reply.code(202).send({ runId: run.id });
    } catch (e) {
      // A concurrent same-idempotency start lost the unique-index race → return the winner's run, no double-start.
      if (idempotencyKey) {
        const existing = deps.db.getRunByIdempotency(key.id, idempotencyKey);
        if (existing) return reply.code(202).send({ runId: existing.id });
      }
      return reply.code(500).send({ error: `could not start run: ${(e as Error).message}` });
    } finally {
      if (reserveKeyId) {
        const left = (reservedRunSlots.get(reserveKeyId) ?? 1) - 1;
        if (left > 0) reservedRunSlots.set(reserveKeyId, left); else reservedRunSlots.delete(reserveKeyId);
      }
    }
  });

  // GET /api/runs/:id — poll a run (key-authed, OWN-run-scoped). A run owned by another key → 404 (never
  // reveal another key's run exists). Returns the public job view: { status, result?, usage?, transcriptRef?, error? }.
  app.get("/api/runs/:id", async (req, reply) => {
    const key = authRunKey(req, reply);
    if (!key) return reply;
    const id = (req.params as { id: string }).id;
    const run = deps.db.getRun(id);
    if (!run || run.keyId !== key.id) return reply.code(404).send({ error: "run not found" });
    return reply.send({
      status: run.status,
      result: run.result ?? null,
      usage: run.usage ?? null,
      transcriptRef: run.transcriptRef ?? null,
      error: run.error ?? null,
    });
  });

  // POST /api/runs/:id/cancel — cancel a run (key-authed, OWN-run-scoped). Non-terminal → cancelled +
  // teardown (R2 graceful-stop path); already-terminal → idempotent no-op returning its state.
  app.post("/api/runs/:id/cancel", async (req, reply) => {
    const key = authRunKey(req, reply);
    if (!key) return reply;
    const id = (req.params as { id: string }).id;
    const run = deps.db.getRun(id);
    if (!run || run.keyId !== key.id) return reply.code(404).send({ error: "run not found" });
    const { status } = deps.sessions.cancelRun(run.id);
    return reply.send({ runId: run.id, status });
  });

  // --- Agent Runs R4a: the HUMAN run REST (the R4b Runs UI's data source). UNAUTHED loopback, like every
  // other /api/projects/:id route — DELIBERATELY OFF the R3 key-authed path (no Bearer) and OUT of every
  // MCP surface (no agent reaches it). Project-scoped (not key-scoped): the human operator sees ALL of a
  // project's runs across every key, with the FULL row (incl. keyId/input/result/usage/error/timestamps).
  // The per-run view is a DISTINCT path from the key-authed GET /api/runs/:id (which stays own-run-scoped). ---
  // `restrictedTools` is read off the run's session row, so the owner sees what the run was denied. null = no
  // session row to read (the run never got one, or it is gone): unknown, not "unrestricted".
  const withRunRestriction = (run: AgentRun): AgentRun => ({
    ...run,
    restrictedTools: (run.sessionId ? deps.db.getSession(run.sessionId)?.restrictedTools : undefined) ?? null,
  });
  app.get("/api/projects/:id/runs", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getProject(id)) return reply.code(404).send({ error: "project not found" });
    return deps.db.listRuns(id).map(withRunRestriction); // full AgentRun rows, newest first
  });
  app.get("/api/projects/:id/runs/:runId", async (req, reply) => {
    const { id, runId } = req.params as { id: string; runId: string };
    const run = deps.db.getRun(runId);
    if (!run || run.projectId !== id) return reply.code(404).send({ error: "run not found" });
    return withRunRestriction(run); // full AgentRun row (human view)
  });
  // A run's transcript for the R4b Runs detail pane. R2 retains a snapshot at `transcriptRef` so the
  // transcript survives JSONL pruning, but the session-transcript route (GET /api/sessions/:id/transcript)
  // only falls back to a snapshot on `archivedAt`, which run sessions never get → old runs showed "No
  // transcript yet" despite a retained snapshot. Serve it run-scoped instead: prefer the LIVE engine JSONL
  // while it exists (fresh runs), else the retained snapshot (keyed by projectId+sessionId, == transcriptRef).
  app.get("/api/projects/:id/runs/:runId/transcript", async (req, reply) => {
    const { id, runId } = req.params as { id: string; runId: string };
    const run = deps.db.getRun(runId);
    if (!run || run.projectId !== id) return reply.code(404).send({ error: "run not found" });
    if (!run.sessionId) return []; // a snapshot-failed run never spawned a session — nothing to read
    const s = deps.db.getSession(run.sessionId);
    try {
      if (s?.engineSessionId && engineTranscriptExists(s.cwd, s.engineSessionId, s.harness)) return readTranscript(s.cwd, s.engineSessionId, s.harness);
      return readArchivedTranscript(run.projectId, run.sessionId, s?.harness); // retained snapshot (transcriptRef); [] if none
    } catch (e) { return replyUnreadableTranscript(reply, e); }
  });
  // Human cancel — reuse the same teardown path as the key-authed cancel (cancelRun is idempotent on a
  // terminal run). Project-scoped existence check (a run in another project → 404).
  app.post("/api/projects/:id/runs/:runId/cancel", async (req, reply) => {
    const { id, runId } = req.params as { id: string; runId: string };
    const run = deps.db.getRun(runId);
    if (!run || run.projectId !== id) return reply.code(404).send({ error: "run not found" });
    const { status } = deps.sessions.cancelRun(run.id);
    return reply.send({ runId: run.id, status });
  });
  // Agent Runs follow-up #1 — the run AUDIT TRAIL reader (HUMAN/loopback, project-scoped; SAME unauthed
  // posture as the runs list above, OFF the R3 key-authed path + every MCP surface). Surfaces the events
  // that have no run row of their own — chiefly cap-rejections (a 429 at POST /api/runs creates NO run, so
  // it's otherwise invisible) — newest-first, bounded (default 200; optional ?limit clamped to [1,1000]).
  app.get("/api/projects/:id/run-events", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getProject(id)) return reply.code(404).send({ error: "project not found" });
    const raw = parseInt(String((req.query as { limit?: string })?.limit ?? ""), 10);
    const limit = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 1000) : 200;
    return deps.db.listRunEvents(id, limit); // full RunEvent rows, newest first
  });

  app.post("/api/projects/:id/tasks", async (req, reply) => {
    const projectId = (req.params as { id: string }).id;
    const project = deps.db.getProject(projectId);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const b = (req.body ?? {}) as { title?: string; body?: string; columnKey?: string; priority?: string; repoKey?: string | null } & TaskStructureInput;
    if (!b.title) return reply.code(400).send({ error: "title required" });
    // Card 3df86c87: parent/relations validated BEFORE the card is written (same validator as the MCP tools).
    const structure: TaskStructureInput = { parentId: b.parentId, blockedBy: b.blockedBy, blocks: b.blocks, related: b.related, discoveredFrom: b.discoveredFrom };
    let plan: StructurePlan | undefined;
    if (hasStructureInput(structure)) {
      const planned = planTaskStructure(deps.db, projectId, undefined, structure);
      if ("error" in planned) return reply.code(400).send({ error: planned.error });
      plan = planned.plan;
    }
    if (b.priority !== undefined && !isTaskPriority(b.priority)) return reply.code(400).send({ error: "priority must be one of p0|p1|p2|p3" });
    const now = new Date().toISOString();
    // Role-resolved default landing (not the hardcoded "backlog" key) so a renamed lane still receives
    // new cards; "backlog" is a defensive backstop only.
    const cols = resolveConfig(project.config).kanbanColumns;
    const landing = columnKeyForRole(cols, "defaultLanding") ?? "backlog";
    // Validate an EXPLICIT columnKey against the resolved board; an unknown key falls back to the landing
    // lane (same as omitting it) so a bogus key can never strand the card on a phantom lane — invisible in
    // the board GET grouping and bypassing the orphan-safe re-keying setProjectConfigSafe/updateBoardColumns
    // provide. (The agent-facing MCP create/update hard-error instead; this REST path is human/UI-facing.)
    const columnKey = b.columnKey !== undefined && cols.some((c) => c.key === b.columnKey) ? b.columnKey : landing;
    // repoKey (multi-repo epic 49136451): an EXPLICIT repoKey must name an entry in this project's `repos`
    // registry (or the reserved "primary") — unlike columnKey above, an unknown key is a HARD error (not a
    // silent fallback), same convention + shared validator as the agent-facing tasks_create.
    let repoKey: string | null = null;
    if (b.repoKey !== undefined) {
      const check = resolveRepoKeyOrError(project.repos, b.repoKey);
      if (!check.ok) return reply.code(400).send({ error: check.error });
      repoKey = check.value;
    }
    const task: Task = {
      id: randomUUID(), projectId, title: b.title, body: b.body ?? "",
      columnKey, position: Date.now(),
      priority: b.priority ?? "p2", repoKey, createdAt: now, updatedAt: now, version: 1,
    };
    deps.db.runInTransaction(() => {
      deps.db.insertTask(task);
      if (plan) applyTaskPlan(deps.db, projectId, task.id, plan);
    });
    return reply.code(201).send(deps.db.getTask(task.id) ?? task);
  });

  // Update / move a task (kanban drag writes columnKey + position here — SAME store the
  // MCP task tools read/write, so UI and agent never diverge).
  app.post("/api/tasks/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    // Client-writable allowlist (card f339cc44): this raw body is NOT schema-validated, and it used to flow
    // whole into db.updateTask — so `id`, merged-state, heldRequestId, deferredStuck, deferredAt and
    // mergedStampSource were all client-writable. Copy ONLY the keys a client may legitimately send; every
    // other key is silently ignored (unlike the agent tool's strict schema, so older clients keep working).
    // heldBy/deferredAt are derived by this route below, never read from the client.
    const rawBody = (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
    const b: Partial<Pick<Task, "title" | "body" | "columnKey" | "position" | "priority" | "held" | "deferred" | "heldBy" | "repoKey" | "deferredReason" | "deferredAt" | "deferredUntilEvent">> & { baseVersion?: number; deferredUntilTaskId?: string | string[] | null } & TaskStructureInput = {};
    for (const k of REST_TASK_UPDATE_KEYS) if (Object.prototype.hasOwnProperty.call(rawBody, k)) (b as Record<string, unknown>)[k] = rawBody[k];
    // Card 3df86c87: pull the parent/relation fields OUT of the raw body before it reaches db.updateTask —
    // parentId in particular must only ever be written through the validator (planTaskStructure/applyTaskPlan below, planned after this route's last await).
    const structure: TaskStructureInput = { parentId: b.parentId, blockedBy: b.blockedBy, blocks: b.blocks, related: b.related, discoveredFrom: b.discoveredFrom };
    delete b.parentId; delete b.blockedBy; delete b.blocks; delete b.related; delete b.discoveredFrom;
    // The raw deferredUntilTaskId is pulled out too: it reaches the db ONLY as the resolved, cycle-checked ids
    // from the same plan (a raw value used to go straight to db.updateTask unvalidated).
    const rawDeferral = b.deferredUntilTaskId;
    delete b.deferredUntilTaskId;
    // heldBy is NEVER client-suppliable — that's this whole fix's central invariant (card 9b0373c0). Unlike
    // priority/held/deferred, this raw REST body is NOT schema-validated the way the MCP tools' zod input is,
    // so a bare `{heldBy:"agent"}` POST (no `held` key) would otherwise flow straight through to
    // db.updateTask below and silently downgrade a human-held card's provenance — reopening it to the agent
    // choke point's held:false refusal (Code Reviewer catch). Strip whatever the client sent BEFORE any other
    // use; the only heldBy this route ever writes is the one it derives itself, below, from `held`.
    delete b.heldBy;
    if (b.priority !== undefined && !isTaskPriority(b.priority)) return reply.code(400).send({ error: "priority must be one of p0|p1|p2|p3" });
    if (b.held !== undefined && typeof b.held !== "boolean") return reply.code(400).send({ error: "held must be a boolean" });
    if (b.deferred !== undefined && typeof b.deferred !== "boolean") return reply.code(400).send({ error: "deferred must be a boolean" });
    if (b.position !== undefined) {
      const positionError = invalidTaskPositionError(b.position);
      if (positionError) return reply.code(400).send({ error: positionError });
    }
    // Card 0b36702e: `baseVersion` is OPTIONAL here, unlike the agent-facing surfaces (d0978321), where an
    // omitted base on an existing row is rejected outright. The human keeps override authority — see the
    // gate below for why omission is deliberately NOT treated as staleness on this route.
    if (b.baseVersion !== undefined && typeof b.baseVersion !== "number") return reply.code(400).send({ error: "baseVersion must be a number" });
    const baseVersion = b.baseVersion;
    delete b.baseVersion;
    // Resolve the task ONCE, up front — a bogus id must 404, not silently validate repoKey against an
    // empty "no project" registry and return a misleading "no registered repos" error (code-review catch:
    // the OLD `getProject(getTask(id)?.projectId ?? "")` ran with no existence check at all).
    const existingTask = deps.db.getTask(id);
    if (!existingTask) return reply.code(404).send({ error: "task not found" });
    const project = deps.db.getProject(existingTask.projectId);
    // Validate a columnKey MOVE against the task's project board; an unknown key falls back to the landing
    // lane instead of writing blind → no card stranded on a phantom lane (invisible to the board GET).
    if (b.columnKey !== undefined) {
      const cols = resolveConfig(project?.config).kanbanColumns;
      if (!cols.some((c) => c.key === b.columnKey)) b.columnKey = columnKeyForRole(cols, "defaultLanding") ?? "backlog";
    }
    // repoKey (multi-repo epic 49136451): an EXPLICIT repoKey must name an entry in the task's project's
    // `repos` registry (or the reserved "primary"/null) — a HARD error on an unknown key (never a silent
    // fallback), same shared validator as the agent-facing tasks_update.
    if (b.repoKey !== undefined) {
      const check = resolveRepoKeyOrError(project?.repos ?? [], b.repoKey);
      if (!check.ok) return reply.code(400).send({ error: check.error });
      // TASK-SCOPED RETARGET GUARD (multi-repo epic 49136451 phase 2, required addition, widened by Code
      // Review Major 1): same guard as the agent-facing mcp/tasks.ts updateProjectTask — a session's
      // worktree/branch can OUTLIVE its process_state (a rejected merge or worker_stop RETAINS both by
      // design), so retargeting a task's repoKey while ANY of its sessions still holds a worktree on disk
      // or an undeleted branch would let a later re-confirm land the merge on the OLD repo while
      // ship-state scans the NEW one, permanently misreading the card as unmerged. This is a correctness
      // guard, not an authority one, so it applies here too even though this human REST route otherwise
      // bypasses the agent-only repoKey authority check above it in mcp/tasks.ts. No-op writes (value
      // unchanged) are exempt — see checkTaskRepoKeyRebind's doc.
      if (project && check.value !== (existingTask.repoKey ?? null)) {
        const retargetCheck = await checkTaskRepoKeyRebind(deps.db, project, existingTask.id);
        if (!retargetCheck.ok) return reply.code(400).send({ error: retargetCheck.error, ...(retargetCheck.liveSessions ? { liveSessions: retargetCheck.liveSessions } : {}) });
      }
      b.repoKey = check.value;
    }
    // held-clear provenance (card 9b0373c0, Platform-Audit bb23d15a): this loopback REST route is the
    // ONLY human-authoritative write path — it's always allowed to set OR clear `held`, unlike the agent
    // MCP surfaces (updateProjectTask, mcp/tasks.ts), which refuse clearing a human-set hold outright.
    // Stamp provenance server-side (never client-suppliable further than this trusted boundary) so a
    // later agent clear attempt on a human-set hold has something to check against.
    const prev = b.held !== undefined ? deps.db.getTask(id) : undefined;
    if (b.held !== undefined) b.heldBy = b.held ? "human" : null;
    // Card 0b36702e (closes d0978321's deliberately-scoped-out residual): a title/body write on this
    // human-only route is now OPTIONALLY CAS-gated on `baseVersion` — the "detect-and-warn" remedy. Unlike
    // the agent-facing gate (d0978321), the human keeps override authority: an OMITTED baseVersion still
    // writes BLIND, exactly as before this card (the escape hatch a drawer's own "overwrite anyway" uses).
    // A SENT baseVersion that no longer matches the row's current version is rejected with a 409 naming the
    // current task instead of silently overwriting it — turning the accident (a stale drawer clobbering a
    // newer edit) into a visible decision. The drawer captures the version it LOADED at open time and sends
    // it on every save; a fresh mismatch there means something else (most likely an agent) wrote title/body
    // in between. Per d0978321, `version` only ever advances on a title/body write, so a field-only patch
    // (kanban drag: columnKey+position) never reaches this gate regardless of whether baseVersion was sent.
    const touchesContent = b.title !== undefined || b.body !== undefined;
    // Planned HERE, after the last await above (checkTaskRepoKeyRebind): the plan is validated against the
    // graph as it is NOW and applied in the very next synchronous span — no await between plan and apply.
    let deferral: string[] | null | undefined;
    if (rawDeferral !== undefined) {
      const r = resolveDeferralInput(deps.db, existingTask.projectId, existingTask.id, rawDeferral);
      if ("error" in r) return reply.code(400).send({ error: r.error });
      deferral = r.ids;
    }
    let plan: StructurePlan | undefined;
    if (hasStructureInput(structure) || deferral !== undefined) {
      const planned = planTaskStructure(deps.db, existingTask.projectId, existingTask.id, structure, deferral);
      if ("error" in planned) return reply.code(400).send({ error: planned.error });
      plan = planned.plan;
    }
    if (deferral !== undefined) b.deferredUntilTaskId = deferral === null ? null : deferral.length === 1 ? deferral[0] : deferral;
    // Card 14c756df — a manual `deferred:false` release through this human REST route must clear
    // deferredUntilTaskId/deferredUntilEvent/deferredReason/deferredAt and fold any outgoing reason into
    // body, exactly like the agent-facing MCP path does (363f5c2d's M6) — shared via
    // computeDeferralReleasePatch so the two paths can't diverge on this again. Same convention as the MCP
    // path: an explicit simultaneous value for deferredUntilTaskId/deferredUntilEvent in THIS SAME patch is
    // respected, never silently overridden — only a field left untouched (undefined) gets force-cleared.
    //
    // Card f5292cf9: a FORCED clear (`releaseDeferralEdgesAsHistory`) must go through `db.releaseDeferralEdges`
    // (keeps the edge as `released` history, mirroring the auto-release path) rather than riding
    // `deferredUntilTaskId` through the generic row patch below (which DELETES the alias edge with no
    // history) — see computeDeferralReleasePatch's own doc.
    let releaseDeferralEdgesAsHistory = false;
    if (b.deferred === false) {
      const release = computeDeferralReleasePatch(deps.db, existingTask.id, existingTask, { deferredUntilTaskId: rawDeferral, deferredUntilEvent: b.deferredUntilEvent, body: b.body });
      b.deferredReason = release.deferredReasonPatch;
      b.deferredAt = null;
      releaseDeferralEdgesAsHistory = release.releaseDeferralEdgesAsHistory === true;
      if (release.deferredUntilEventPatch !== undefined) b.deferredUntilEvent = release.deferredUntilEventPatch;
      if (release.bodyFoldPatch !== undefined) b.body = release.bodyFoldPatch;
    }
    // Row write + planned structure in ONE transaction (all or nothing). The deferral-edges release (when
    // forced) joins the SAME transaction, only once the row write is confirmed to have actually landed.
    const outcome = deps.db.runInTransaction(() => {
      if (touchesContent && baseVersion !== undefined) {
        const r = deps.db.updateTaskChecked(id, b, baseVersion);
        if (r.ok) {
          if (releaseDeferralEdgesAsHistory) deps.db.releaseDeferralEdges(id);
          if (plan) applyTaskPlan(deps.db, existingTask.projectId, existingTask.id, plan);
        }
        return r;
      }
      if (releaseDeferralEdgesAsHistory) deps.db.releaseDeferralEdges(id);
      deps.db.updateTask(id, b);
      if (plan) applyTaskPlan(deps.db, existingTask.projectId, existingTask.id, plan);
      return null;
    });
    if (outcome) {
      const result = outcome;
      if (!result.ok) {
        if ("notFound" in result) return reply.code(404).send({ error: "task not found" });
        return reply.code(409).send({
          error: "this card's title/body changed since you loaded it — reload to see the latest, or overwrite anyway",
          conflict: true,
          current: result.current,
        });
      }
    }
    // Audit trail twin of the agent-side clear event (mcp/tasks.ts `updateProjectTask`) — a human clear
    // is always allowed, but still worth a durable record alongside an agent clear.
    if (b.held === false && prev?.held === true) {
      deps.db.appendEvent({
        id: randomUUID(), ts: new Date().toISOString(),
        managerSessionId: "", taskId: id, kind: "task_held_cleared",
        detail: { clearedBy: "human", previousHeldBy: prev.heldBy ?? null },
      });
    }
    return { ok: true };
  });

  // PERMANENTLY delete a task card — a DESTRUCTIVE/irreversible HUMAN action (drawer Delete button).
  // Trust boundary: there is intentionally NO MCP path to this (an agent can only move a card to done);
  // only the loopback human REST surface deletes. GUARD: refuse while a LIVE session is bound to the task
  // ("don't delete a card out from under a running worker"), mirroring the project/agent live > 0 guards
  // above. Idempotent on a missing id (no 404), like the other DELETE routes.
  app.delete("/api/tasks/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const live = deps.db.countLiveSessionsForTask(id);
    if (live > 0) return reply.code(400).send({ error: `cannot delete a task with a live session bound to it — stop the worker first (${live} still live)` });
    deps.db.deleteTask(id);
    return { ok: true };
  });

  // --- Card-policy waivers (card 9623e943): HUMAN-only REST, deliberately NOT an MCP tool. One waiver is per
  // (card, policy, requirement kind); POST records/updates it (a mandatory reason), DELETE revokes it. Each
  // writes an audit `card_policy_waived` orchestration event.
  // @decision 9623e943 — no agent surface (MCP tool) may waive or revoke a card-policy requirement.
  const parsePolicyWaiverBody = (b: { policyId?: unknown; requirement?: unknown; reason?: unknown }, needReason: boolean): { policyId: string; requirement: string; reason: string } | string => {
    if (typeof b.policyId !== "string" || !/^[A-Za-z0-9._-]+$/.test(b.policyId) || b.policyId.length > 64) return "policyId is required ([A-Za-z0-9._-]+, max 64 chars)";
    if (typeof b.requirement !== "string" || !(POLICY_REQUIREMENT_KINDS as readonly string[]).includes(b.requirement)) return `requirement must be one of ${POLICY_REQUIREMENT_KINDS.join(", ")}`;
    const reason = typeof b.reason === "string" ? b.reason.trim() : "";
    if (needReason && (reason === "" || reason.length > 500)) return "reason is required (1..500 chars)";
    return { policyId: b.policyId, requirement: b.requirement, reason };
  };
  app.post("/api/tasks/:id/policy-waivers", async (req, reply) => {
    const task = deps.db.getTask((req.params as { id: string }).id);
    if (!task) return reply.code(404).send({ error: "task not found" });
    const p = parsePolicyWaiverBody((req.body ?? {}) as Record<string, unknown>, true);
    if (typeof p === "string") return reply.code(400).send({ error: p });
    const waiverProject = deps.db.getProject(task.projectId);
    if (!waiverProject || !policyIdIsConfigured(waiverProject, p.policyId)) return reply.code(400).send({ error: `policyId '${p.policyId}' matches no configured card policy on this project` });
    const now = new Date().toISOString();
    deps.db.upsertCardPolicyWaiver({ taskId: task.id, projectId: task.projectId, policyId: p.policyId, requirementKind: p.requirement, reason: p.reason, waivedBy: "human", createdAt: now });
    deps.db.appendEvent({ id: randomUUID(), ts: now, managerSessionId: "", taskId: task.id, kind: "card_policy_waived", detail: { action: "waive", projectId: task.projectId, policyId: p.policyId, requirement: p.requirement, reason: p.reason } });
    return { ok: true };
  });
  app.delete("/api/tasks/:id/policy-waivers", async (req, reply) => {
    const task = deps.db.getTask((req.params as { id: string }).id);
    if (!task) return reply.code(404).send({ error: "task not found" });
    const p = parsePolicyWaiverBody((req.body ?? {}) as Record<string, unknown>, false);
    if (typeof p === "string") return reply.code(400).send({ error: p });
    const removed = deps.db.deleteCardPolicyWaiver(task.id, task.projectId, p.policyId, p.requirement);
    if (removed) deps.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", taskId: task.id, kind: "card_policy_waived", detail: { action: "revoke", projectId: task.projectId, policyId: p.policyId, requirement: p.requirement } });
    return { ok: true, removed };
  });
  // Card 61d32daf: the board's card-policy READS. Both render `taskPolicyView`, the SAME evaluation tasks_get exposes
  // (spawn phase; a merge-phase requirement reads `deferred`), never a second implementation.
  app.get("/api/tasks/:id/policy", async (req, reply) => {
    const task = deps.db.getTask((req.params as { id: string }).id);
    if (!task) return reply.code(404).send({ error: "task not found" });
    return { policy: (await taskPolicyView(deps.db, task.projectId, task)) ?? [] };
  });
  // One entry per card a policy applies to, with its count of blocking (unmet or unreadable) requirements, so the
  // board badge needs one read instead of one per card. Answers before any per-card read when no policy is set.
  app.get("/api/projects/:id/card-policy-status", async (req, reply) => {
    const p = deps.db.getProject((req.params as { id: string }).id);
    if (!p) return reply.code(404).send({ error: "project not found" });
    if (!projectStoresCardPolicies(p)) return { tasks: {} };
    // Batched (the board polls this): config parsed once, sticky matches in one query, the shared evaluator only for
    // cards a policy can match. Each card's verdict equals taskPolicyView's (spawn phase, DB-only evidence).
    const never = (): never => { throw new Error("merge-phase evidence is not read by tasks_get"); };
    const tasks = await evaluateProjectCardPolicyStatus({
      project: p, tasks: deps.db.listTaskIdTitles(p.id), stickyByTask: deps.db.listCardPolicyMatchesForProject(p.id),
      evidence: { ...batchedDbPolicyEvidence(deps.db, p.id), codeReview: never, checkpoint: never },
    });
    return { tasks };
  });

  // Live Platform Lead count (verified pty liveness) for the Platform page's "N live" badge + additional-Lead confirm.
  app.get("/api/platform/live-leads", async () => {
    const live = listLivePlatformLeads(deps.db, (sid) => deps.pty.isAlive(sid));
    return { count: live.length, sessionIds: live.map((s) => s.id) };
  });

  app.post("/api/agents/:id/sessions", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const { role } = (req.body as { role?: string }) ?? {};
    // Spawn provenance for the durable session_spawned event: the web client marks a UI click `origin:"ui"`.
    const spawnBody = (req.body ?? {}) as { confirmAdditional?: unknown; origin?: unknown };
    const prov = { origin: spawnBody.origin === "ui" ? "ui" : "rest", caller: { kind: "human" } } as const;
    // Agent Runs R2: a `run` session is EPHEMERAL and internally-started only — no human/agent spawn route
    // mints one (the public keyed POST /api/runs trigger is R3). Refuse it the way platform/auditor are
    // role-locked, so role="run" can never be created via this surface.
    if (role === "run") { reply.code(400); return { error: "the 'run' session kind is not human-spawnable; Agent Runs are started internally (R3 adds the keyed trigger)" }; }
    // Card 0368c784: startManager/startNew can now throw SecondLiveManagerError (a second live-or-
    // starting manager for this agent) — map it to an honest 409 naming the holder, same pattern as the
    // /resume and /fork routes' own MANAGER_SESSION_BARRED_ERROR handling just below.
    try {
      // @decision acd3c688 — this route is the ONE human-REST session-start call site; it passes
      // spawnHumanAuthorized:true into every explicit-role start* below to bypass the grant-carryover check.
      // The start* wrappers are ASYNC (they prefetch the staleness/current-plan off the event loop first), so
      // every wrapper call below is `return await`ed: a bare `return` hands back a rejected promise the
      // catch below never sees, and the 409/404 mappings would turn into a 500.
      if (role === "manager") return await deps.sessions.startManagerWithPrefetch(id, undefined, { spawnHumanAuthorized: true, ...prov });
      if (role === "platform") {
        // An ADDITIONAL Lead (one is already live) needs an explicit confirm — the UI asks, but this route is the gate.
        // Only where concurrent Leads are allowed at all (a dev install, decision 8ddcf787): a non-dev install's
        // singleton refusal inside startPlatformLead stays the one and only answer there, byte-identical to before.
        const live = isLoomDev() ? listLivePlatformLeads(deps.db, (sid) => deps.pty.isAlive(sid)) : [];
        if (live.length > 0 && spawnBody.confirmAdditional !== true) {
          return reply.code(409).send({ error: `${live.length} Platform Lead session(s) already live — pass confirmAdditional:true to start another`, code: "additional_lead_requires_confirm", liveLeads: live.length });
        }
        return await deps.sessions.startPlatformLead(id, { spawnHumanAuthorized: true, ...prov });
      }
      // P5: spawn the read-and-file-only Platform Auditor. HUMAN-REST only (like startPlatformLead) — the
      // session role is locked to "auditor" via callerRole, regardless of the agent's profile role.
      if (role === "auditor") return deps.sessions.startAuditor(id, undefined, { spawnHumanAuthorized: true, ...prov });
      // End-User Platform tier B5: spawn the de-privileged, user-facing Workspace Auditor on the curated
      // loom-user-audit MCP surface. HUMAN-REST only (like startAuditor/startSetup) — the session role is
      // locked to "workspace-auditor" via callerRole regardless of the agent's profile role. CREATE-ONLY
      // (NOT a singleton — gotcha #9): each "Review my workspace" click spawns a fresh ephemeral run.
      if (role === "workspace-auditor") return deps.sessions.startWorkspaceAuditor(id, undefined, { spawnHumanAuthorized: true, ...prov });
      // Setup Assistant E1-5: spawn the SINGLETON, ungated Setup Assistant on the curated loom-setup MCP
      // surface. HUMAN-REST only (like startPlatformLead/startAuditor) — the session role is locked to
      // "setup" via callerRole regardless of the agent's profile role; a live setup session is reused.
      if (role === "setup") return deps.sessions.startSetup(id, { spawnHumanAuthorized: true, ...prov });
      // The retired "operator" role (card 7f6c1cbb) is refused explicitly: an unknown role must never fall
      // through to a plain startNew below.
      if (role === "operator") { reply.code(400); return { error: "the 'operator' session role was retired" }; }
      // P3 force-plain override (web "Spawn → force plain"): a VANILLA session even in an agent with a
      // manager/platform profile — bypasses the profile entirely (role null, agent's own prompt, no allow
      // delta). Absent/undefined role = auto (the profile's role applies — P2 default).
      // @decision 4b43a21c — the ONLY human-interactive start of a role-less session; every other spawn path stays locked down.
      if (role === "plain") return await deps.sessions.startNewWithPrefetch(id, { forcePlain: true, humanInteractive: true, ...prov });
      return await deps.sessions.startNewWithPrefetch(id, { humanInteractive: true, ...prov });
    } catch (e) {
      if (e instanceof SecondLiveManagerError) return reply.code(409).send({ error: e.message, holderSessionId: e.holderSessionId });
      // An unknown agent id is a 404, never a generic 500 (every start* method throws this same message).
      if (e instanceof Error && e.message === "agent not found") return reply.code(404).send({ error: e.message });
      throw e;
    }
  });
  // Manual (human) resume from the UI — the ONE resume path allowed to force-resurrect a RECYCLED
  // session (allowSuperseded). The automatic paths (wake / rate-limit / boot) cannot; only the user
  // may deliberately bring a retired session back, to inspect or recover it.
  app.post("/api/sessions/:id/resume", async (req, reply) => {
    try {
      const resumeId = (req.params as { id: string }).id;
      return await deps.sessions.resume(resumeId, { allowSuperseded: true, by: "owner", origin: "rest", caller: { kind: "human" }, deployStaleness: await deps.sessions.preReadDeployStalenessForSession(resumeId) });
    } catch (e) {
      // Card 15806f81: mirrors the /fork route's own honest-4xx mapping below — MANAGER_SESSION_BARRED_ERROR
      // was falling through to a generic 500 here (resume() has thrown it since 6ed0f922).
      // Card 39b58667: same honest-4xx treatment for resume()'s own setup-singleton refusal.
      if (e instanceof Error && (e.message === MANAGER_SESSION_BARRED_ERROR || e.message === SETUP_SESSION_RESUME_BARRED_ERROR)) {
        return reply.code(409).send({ error: e.message });
      }
      // Card af165ec7: resume() now refuses a second live-or-starting manager too — same honest-4xx shape
      // as the /api/agents/:id/sessions route's own SecondLiveManagerError mapping above.
      if (e instanceof SecondLiveManagerError) return reply.code(409).send({ error: e.message, holderSessionId: e.holderSessionId });
      if (e instanceof TranscriptNotReadableError) return reply.code(409).send({ error: e.message });
      // A missing session is a 404; a session that cannot be resumed (no engine id / transcript gone /
      // worktree gone) is a 409 carrying resume()'s own reason — never a generic 500.
      if (e instanceof Error && e.message === "session not found") return reply.code(404).send({ error: e.message });
      if (isResumeRefusal(e)) return reply.code(409).send({ error: (e as Error).message });
      throw e;
    }
  });
  app.post("/api/sessions/:id/fork", async (req, reply) => {
    try {
      return await deps.sessions.forkSession((req.params as { id: string }).id, { origin: "rest", caller: { kind: "human" } });
    } catch (e) {
      // Card 961da6c6: an honest 4xx (not a generic 500) so the UI's global mutation-error alert names the reason.
      if (e instanceof CodexForkUnsupportedError) return reply.code(409).send({ error: e.message });
      // A killed add's residue (or unreadable lock state) in the source's worktree: the same 409 as /resume.
      if (e instanceof WorktreeReuseRefusal) return reply.code(409).send({ error: e.message });
      // The source's transcript folder gave no answer: the same 409 as /resume.
      if (e instanceof TranscriptNotReadableError) return reply.code(409).send({ error: e.message });
      // Card af165ec7: forking a live manager (or an exited one whose agent has a different live manager)
      // is refused too — same honest-4xx shape, its own typed error (dynamic message, not message-keyed).
      if (e instanceof ForkLiveManagerError) return reply.code(409).send({ error: e.message, holderSessionId: e.holderSessionId });
      // Card 15806f81: the same honest-4xx treatment for the message-keyed refusals forkSession can throw.
      // f437d4e9 Decision 6 added a third one (PLATFORM_SESSION_FORK_BARRED_ERROR, non-dev install).
      if (e instanceof Error && (e.message === MANAGER_SESSION_BARRED_ERROR || e.message === SETUP_SESSION_FORK_BARRED_ERROR || e.message === PLATFORM_SESSION_FORK_BARRED_ERROR)) {
        return reply.code(409).send({ error: e.message });
      }
      // Same twin-path treatment as /resume: unknown source → 404; a source with nothing to fork from → 409.
      if (e instanceof Error) {
        if (e.message === "session not found") return reply.code(404).send({ error: e.message });
        if (
          e.message.startsWith("session has no engine context to fork") ||
          e.message.startsWith("cannot fork a busy session") ||
          e.message.startsWith("source conversation transcript is missing") ||
          e.message.startsWith("source session's worktree/cwd is missing")
        ) {
          return reply.code(409).send({ error: e.message });
        }
      }
      throw e;
    }
  });
  // Pending one-shot wake-ups scheduled for a session (the wake_me primitive) — read-only.
  app.get("/api/sessions/:id/wakes", async (req) =>
    deps.db.listWakesForSession((req.params as { id: string }).id));
  // A session's queued (not-yet-delivered) inbound messages — worker reports / turns held while the
  // session is busy or the human is mid-compose. They drain automatically; the human can also
  // delete/edit/reorder them via the mutators below. Each entry carries a stable id so a mutation
  // targets a specific message (not a drifting array index). Shown in the UI.
  // `drainBlock` (card c0990900) rides the per-session poll so the session page's strip reads it fresh: several
  // of its inputs change with no sessions-table write, so the /api/sessions row copy can lag them.
  app.get("/api/sessions/:id/queue", async (req) => {
    const id = (req.params as { id: string }).id;
    return { pending: deps.pty.getPendingEntries(id), drainBlock: deps.sessions.peekDrainBlock?.(id) ?? null };
  });
  // Bulk counterparts of the two endpoints above (perf profile 2026-07-16 finding #4): Overview +
  // Terminals render one card per live session, and each card independently polled its own /queue
  // (3s) + /wakes (15s) — 2×N round-trips per poll window. `ids` is a comma-separated session-id list;
  // an unknown/dead/stale id (e.g. one that exited between the caller's id-list snapshot and this
  // request) just comes back absent from the result — no 404 for a bulk read. Both are keyed BEFORE the
  // param routes above in file order, but Fastify disambiguates on segment count (`/api/sessions/queues`
  // is 3 segments vs `/api/sessions/:id/queue`'s 4), so there's no route collision either way.
  app.get("/api/sessions/queues", async (req) => {
    const ids = parseIdsParam((req.query as { ids?: string }).ids);
    const result: Record<string, ReturnType<PtyHost["getPendingEntries"]>> = {};
    for (const id of ids) result[id] = deps.pty.getPendingEntries(id);
    return result;
  });
  app.get("/api/sessions/wakes", async (req) =>
    deps.db.listWakesForSessions(parseIdsParam((req.query as { ids?: string }).ids)));
  // Human-facing queue mutators (delete/edit/reorder a HELD entry). HUMAN/REST ONLY — like
  // /input, /stop and /merge these are a trust boundary and are NOT exposed as agent MCP tools; an
  // agent can never reorder or rewrite another session's pending turns. All three are id-addressed and
  // delegate to the synchronous PtyHost mutators (no pty write), so they're safe at any time and a
  // stale/already-drained id is a graceful no-op (false), never a 500. 404 only for an unknown session;
  // 403 (`refused`) when the op targets an agent-AUTHORED entry (source:"system" + kind:"agent" — a
  // worker report / manager direction) — those stay read-only. The human's own composed turns AND Loom's
  // own kind:"warning" operational nudges (e.g. [loom:worker-idle]) are delete/reorder-able (see
  // isHumanMutable); EDIT is narrower (see isHumanEditable) — a warning nudge's wording is Loom's own,
  // not the human's, so PATCH refuses it while DELETE/reorder still allow it. A DELETE is final across a
  // restart: it retires the entry's durable row, so boot recovery never re-enqueues it.
  app.delete("/api/sessions/:id/queue/:entryId", async (req, reply) => {
    const { id, entryId } = req.params as { id: string; entryId: string };
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    const r = deps.pty.deleteQueued(id, entryId);
    if (r.refused) return reply.code(403).send({ error: "entry is agent-authored (read-only)", ...r });
    return reply.send(r);
  });
  app.patch("/api/sessions/:id/queue/:entryId", async (req, reply) => {
    const { id, entryId } = req.params as { id: string; entryId: string };
    const { text } = (req.body as { text?: string }) ?? {};
    if (typeof text !== "string" || !text.trim()) return reply.code(400).send({ error: "text required" });
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    const r = deps.pty.editQueued(id, entryId, text);
    if (r.refused) return reply.code(403).send({ error: "entry is agent-authored (read-only)", ...r });
    return reply.send(r);
  });
  app.patch("/api/sessions/:id/queue", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { orderedIds } = (req.body as { orderedIds?: unknown }) ?? {};
    if (!Array.isArray(orderedIds) || orderedIds.some((x) => typeof x !== "string"))
      return reply.code(400).send({ error: "orderedIds (string[]) required" });
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    const r = deps.pty.reorderQueued(id, orderedIds as string[]);
    if (r.refused) return reply.code(403).send({ error: "entry is agent-authored (read-only)", ...r });
    return reply.send(r);
  });
  // Cancel one of a session's pending wakes (scoped: the wake must belong to that session).
  app.delete("/api/sessions/:id/wakes/:wakeId", async (req, reply) => {
    const { id, wakeId } = req.params as { id: string; wakeId: string };
    const w = deps.db.getWake(wakeId);
    if (!w || w.sessionId !== id) return reply.code(404).send({ error: "wake not found for this session" });
    deps.db.deleteWake(wakeId);
    return reply.send({ cancelled: true });
  });
  app.post("/api/sessions/:id/stop", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { mode } = (req.body as { mode?: "graceful" | "hard" }) ?? {};
    // @decision 710a34fa — PtyHost.stop refuses a host shell id (returns false); map it to a 409.
    if (deps.pty.stop(id, mode === "hard" ? "hard" : "graceful") === false)
      return reply.code(409).send({ error: "host shell terminals are not sessions; close them from the Terminals page" });
    // @decision 4ee527d1 — a human deliberately stopping a WORKER here IS a retirement; no-op otherwise.
    // @decision 586507f1 — a non-worker (manager/Lead) stop closes its open crash-recovery episode (an already-dead one never reaches onExit).
    deps.sessions.recordHumanStop(id, "human_stop");
    return reply.send({ ok: true });
  });
  // @decision 6745e4bc — HUMAN-ONLY re-pin of a manager/worker/platform-lead session's frozen grants.
  // Row-write only, never a forced respawn — Tier-0 loopback-only (stricter than /stop above, which is
  // Tier-1; same tier as the companion upgrade route), INTENTIONALLY NO MCP path on any surface.
  app.post("/api/sessions/:id/repin-grants", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    try {
      const result = deps.sessions.repinSessionGrants(id);
      return reply.send({ sessionId: id, session: result.session, diff: result.diff });
    } catch (e) {
      // @decision 6745e4bc round 2 — map ONLY a known refusal to 409; an unexpected throw (e.g. a
      // data-integrity "project not found") rethrows for Fastify's default handler to surface as a 500.
      if (e instanceof RepinGrantsRefusalError) return reply.code(409).send({ error: e.message });
      throw e;
    }
  });
  // @decision 11ca11fd — HUMAN-ONLY: hand a stopped manager's live workers to the project's live manager.
  // Tier-0 loopback-only (deliberately NOT in trust-tier.ts's Tier-1 list); the only MCP twin is the Platform Lead tool.
  app.post("/api/sessions/:id/adopt-orphaned-workers", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const newManagerId = (req.body as { newManagerId?: unknown } | null)?.newManagerId;
    if (typeof newManagerId !== "string" || !newManagerId) return reply.code(400).send({ error: "newManagerId (string) is required" });
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    if (!deps.db.getSession(newManagerId)) return reply.code(404).send({ error: "new manager session not found" });
    try {
      return reply.send(deps.sessions.adoptOrphanedWorkers(id, newManagerId, "human-rest"));
    } catch (e) {
      if (e instanceof AdoptOrphanedWorkersRefusalError) return reply.code(409).send({ error: e.message });
      throw e;
    }
  });
  // Card 158cb01a — read-only dry-run of the route above (the web drift badge). Counts only, never an id.
  // Deliberately NOT in trust-tier.ts's Tier-1 list, so it is Tier 0 (loopback-only) like the POST it
  // mirrors; no MCP tool anywhere.
  app.get("/api/sessions/:id/grant-drift", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    try {
      return reply.send(deps.sessions.sessionGrantDrift(id));
    } catch (e) {
      if (e instanceof RepinGrantsRefusalError) return reply.code(409).send({ error: e.message });
      throw e;
    }
  });
  // Human recycle of a CONTEXT-EXHAUSTED manager / Platform Lead onto a fresh successor (card 3a21b728).
  // HUMAN-only loopback REST, deliberately NO MCP tool (unlisted in trust-tier.ts, so Tier-0 loopback). It
  // reuses recycleManager / recyclePlatformLead UNCHANGED (their own guards still refuse: barred project,
  // halted successor, already recycled) and seeds the successor with a fixed, state-free handoff because the
  // human writes no summary. A worker is its manager's to recycle; a companion has its own route above; a
  // plain session has no recycle primitive.
  // @decision 3a21b728 — never add an MCP tool for this, and never relax the exhausted/live/superseded refusals.
  app.post("/api/sessions/:id/recycle", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const session = deps.db.getSession(id);
    if (!session) return reply.code(404).send({ error: "session not found" });
    if (session.role === "assistant") {
      return reply.code(409).send({ error: "a companion recycles through POST /api/companion/:sessionId/recycle" });
    }
    if (session.role === "worker") {
      return reply.code(409).send({ error: "a worker is recycled by its manager (worker_recycle), not from here" });
    }
    if (session.role !== "manager" && session.role !== "platform") {
      return reply.code(409).send({ error: `a ${session.role ?? "plain"} session cannot be recycled; start a fresh session instead` });
    }
    if (session.contextExhaustedAt == null) {
      return reply.code(409).send({ error: "this session's context is not exhausted; recycle is only offered to recover an exhausted session (nothing was changed)" });
    }
    if (session.archivedAt || session.processState !== "live") {
      return reply.code(409).send({ error: "this session is not live; nothing to recycle (nothing was changed)" });
    }
    if (deps.db.hasSuccessor(id)) {
      return reply.code(409).send({ error: "this session has already been recycled; its successor is live (nothing was changed)" });
    }
    try {
      if (session.role === "manager") {
        const fresh = await deps.sessions.recycleManager(id, humanRecycleHandoff("manager"));
        const haltEvent = deps.db.listEventsForSession(fresh.id).find((e) => e.kind === "recycle_ownership_transfer_failed");
        if (haltEvent) {
          return { sessionId: id, session: fresh, halted: true, failedSteps: haltEvent.detail?.failedSteps ?? [] };
        }
        return { sessionId: id, session: fresh, halted: false, failedSteps: [] };
      }
      const fresh = await deps.sessions.recyclePlatformLead(id, humanRecycleHandoff("platform"));
      return { sessionId: id, session: fresh, halted: false, failedSteps: [] };
    } catch (e) {
      return reply.code(409).send({ error: (e as Error).message });
    }
  });
  // Manual per-session rate-limit override + retry-now (HUMAN/REST only — trust boundary like
  // stop/merge, NEVER an MCP tool). MIRRORS RateLimitWatcher.resume() exactly (the proven recovery
  // path): end the park, clear the episode deadline, relax the global awareness latch, and (if the
  // session is live) re-submit the held turn — so a transient overload no longer strands a session
  // for hours. No-op-safe on a session that isn't parked. ADDITIVE: the auto-resume watcher + the
  // detect path are untouched. Returns the updated session (404 if unknown).
  app.post("/api/sessions/:id/rate-limit/clear", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const session = deps.db.getSession(id);
    if (!session) return reply.code(404).send({ error: "session not found" });
    // card 33d5aef1: was this session ACTUALLY in an episode? — a clear against an already-unparked
    // session must emit ZERO episode events (DoD item 5's positive control), not fabricate one that never
    // happened. Read BOTH gates BEFORE the clear below — reading either after always yields false.
    // `wasParked` (this SESSION's own park state) and `hadLatch` (the GLOBAL latch's own armed state) are
    // INDEPENDENT: `clearClaudeRateLimit()` below drops the latch unconditionally regardless of whether
    // THIS session was parked, so a human clearing an unparked session while some OTHER session's cap
    // armed the latch still genuinely clears it — that must not go unrecorded (mgr #82 review finding).
    // Card dfef375f round 3 item 1: a bail NULLs both rateLimitedUntil and rateLimitDeadline, so without
    // the rateLimitBailedAt check a manual clear of a bailed (never auto-resumed) session would wrongly
    // report "nothing was parked" and emit zero episode events for a session that genuinely was.
    const wasParked = session.rateLimitedUntil != null || session.rateLimitDeadline != null || session.rateLimitBailedAt != null;
    const hadLatch = readClaudeUsageState().lastRateLimitAt != null;
    // @decision 2cf9323b — the lift runs in a finally: a throw after the park is nulled must not strand the in-memory hold.
    // `nulled` gates the lift: a throw on the FIRST write leaves the park intact (the watcher still sees the hold), so it must not lift.
    let nulled = false;
    let resumed = false;
    let fault: { err: unknown } | undefined;
    try {
      deps.db.setRateLimitedUntil(id, null, null);
      nulled = true;
      deps.db.clearRateLimitDeadline(id);
      deps.db.clearRateLimitLoopBreakerState(id); // card dfef375f item 3 — a cleared episode must not carry a stale re-cap count forward
      deps.db.setRateLimitBailedAt(id, null); // card dfef375f round 3 item 1 — a human clear also lifts the durable bailed marker
      clearClaudeRateLimit();
    } catch (err) {
      fault = { err };
    } finally {
      if (nulled) resumed = deps.pty.resumeAfterRateLimit(id); // re-submits the held turn; false (no-op) if not live
    }
    if (!nulled) throw fault!.err;
    try {
      // Card dfef375f round 2 item 2: stamp the ACTUAL resume instant (AFTER the loop-breaker clear
      // above, so a re-cap on the fresh episode this clear starts is measured against THIS resume).
      if (resumed) deps.db.recordRateLimitResume(id, new Date().toISOString());
    } finally {
      // card 902d089f: mirrors the /api/usage/clear-hold cascade above — drain a resumed manager's own
      // cap-queue rather than leaving a usage-limit-requeued entry to wait for an unrelated worker exit.
      // A live manager whose Live was not held (resumed false) still drains its cap-queue; idempotent.
      if (nulled && session.role === "manager" && deps.pty.isAlive?.(id) === true) void deps.sessions.maybeDrainCapQueue(id);
    }
    // card 33d5aef1: durable twins of this manual episode-end (same kind RateLimitWatcher.succeed() uses,
    // + the actor-attributed latch clear — the card's central "watcher vs manual" forensic question).
    // NON-FATAL: a logging fault must never change this route's response/status code. The two events gate
    // on their OWN independent conditions (see the comment above) — never conflate them.
    if (wasParked) {
      try {
        deps.db.appendEvent({
          id: randomUUID(), ts: new Date().toISOString(), managerSessionId: id,
          kind: "rate_limit_recovered", detail: { actor: "manual_session_clear" },
        });
      } catch { /* best-effort audit trail — never break the clear itself */ }
    }
    if (hadLatch) {
      try {
        deps.db.appendEvent({
          id: randomUUID(), ts: new Date().toISOString(), managerSessionId: id,
          kind: "usage_latch_cleared", detail: { actor: "manual_session_clear" },
        });
      } catch { /* best-effort audit trail — never break the clear itself */ }
    }
    if (fault) throw fault.err; // post-lift bookkeeping done; the failure still answers 500
    return reply.send(deps.db.getSession(id));
  });
  // Card a33bdfc0: the human's unsent raw-terminal draft, for the session page's discard confirm. HUMAN-only
  // and Tier 0 (loopback): never an MCP tool and not in trust-tier.ts's Tier-1 list, since a remote peer
  // cannot type into /ws/term at all (decision 710a34fa). `peek` is a POST, not a GET, on purpose: the
  // loopback-secret guard covers only non-GET /api/* routes and leaves GET reads open to any loopback caller
  // (decision 214caa53), but this returns a person's typed text, which exists only in memory and which only
  // the bearer-gated /ws/term otherwise shows. The text is never logged or put in an event or an error body.
  app.post("/api/sessions/:id/draft/peek", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    const peek = deps.pty.peekHumanDraft(id);
    if (!peek) return reply.code(409).send({ error: "This session isn't running.", reason: "not-live" });
    return reply.send(peek);
  });
  app.post("/api/sessions/:id/draft/discard", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const { hash } = (req.body as { hash?: unknown }) ?? {};
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return reply.code(400).send({ error: "hash required" });
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    const result = deps.pty.discardHumanDraft(id, hash);
    if (!result.ok) {
      const error = result.reason === "no-composer" && result.rolled
        ? NO_COMPOSER_TEXT.unverified
        : HUMAN_DRAFT_REFUSAL_TEXT[result.reason];
      return reply.code(409).send({ error, reason: result.reason });
    }
    try {
      deps.db.appendEvent({
        id: randomUUID(), ts: new Date().toISOString(), managerSessionId: id,
        kind: "human_draft_discarded",
        detail: { actor: "human_rest", units: result.units, textLength: result.textLength, images: result.images, ...(result.mode ? { mode: result.mode } : {}) },
      });
    } catch { /* best-effort audit trail — never break the discard itself */ }
    // A screen-verified discard is only SENT here; whether the hold was released is decided by a later screen read
    // and recorded as its own event, so the reply says pending, never a finished discard.
    return reply.send({ discarded: result.mode !== "screen-pending", ...(result.mode === "screen-pending" ? { pending: true } : {}), units: result.units });
  });
  // Send a turn to a session through the busy-gated queue, so a human composer and the
  // programmatic worker_report enqueue share ONE coordinated submission path (the daemon owns
  // the Enter). Returns { delivered:true } if it went out now, { delivered:false, position:N }
  // if held until the in-flight turn ends, or { delivered:false } if the session isn't live.
  app.post("/api/sessions/:id/input", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { text } = (req.body as { text?: string }) ?? {};
    if (typeof text !== "string" || !text.trim()) return reply.code(400).send({ error: "text required" });
    const role = deps.db.getSession(id)?.role;
    // @decision 018ce1db — a Companion (role:"assistant") session is REFUSED here, full stop — never even
    // reaches enqueueStdin: loopback trusts ANY co-resident process (incl. a manager's own Bash), so
    // without this it could curl this route and author words landing as the Companion's own ownerText.
    if (role === "assistant") {
      // Owner-facing wording (not internals-facing "assistant-role"/"generic composer route" jargon) —
      // sibling card 9ccedbee's client fix (api.ts's post/del/put parsing a REST {error} body via
      // errorMessageFrom, instead of throwing a bare status) is what will actually surface this text to
      // the owner once both land; write it for THAT reader, not for a log line.
      return reply.code(403).send({ error: "This is a Companion session — it's driven through Chat, not a raw terminal. Message it from the Chat tab instead." });
    }
    // Card 788ed7f4: record an open "owner message left without a disposition" episode — manager/platform
    // ONLY, since idle_report (the one reader) is role-gated to those two. This composer route is the ONE
    // channel that populates `ownerText` for a manager/platform session (raw-terminal `/ws/term` input
    // bypasses it entirely — a known, separately-tracked gap, card b4b9b707 — and Companion inbound is
    // irrelevant here, refused just above). Bounded at the write site so the stored/returned excerpt is
    // never the raw unbounded text; NEVER logged anywhere (see Db.recordPendingOwnerMessage's own doc).
    // Card 20ff76de: a composer entry refused because the session is held on an on-screen modal never reaches
    // the session, so it must not open an "owner message left without a disposition" episode either.
    const heldRefusal = deps.pty.modalHoldRefusal?.(id) ?? null;
    if (heldRefusal) return reply.code(409).send({ error: heldRefusal });
    if (role === "manager" || role === "platform") {
      const trimmed = text.trim();
      const excerpt = trimmed.length > PENDING_OWNER_MSG_EXCERPT_MAX_CHARS
        ? trimmed.slice(0, PENDING_OWNER_MSG_EXCERPT_MAX_CHARS) + "…"
        : trimmed;
      deps.db.recordPendingOwnerMessage(id, excerpt, new Date().toISOString());
    }
    // 'human' source: ONLY this composer path tags its entries human; every programmatic enqueue
    // (worker reports, nudges, resume notes) defaults to 'system'. That tag is what gates the mutators.
    // kind:"agent" — a human composer message is the human's own directive; it must land as its own turn.
    // ownerText:text (card feat(mcp): let an owner chat reply resolve a pending Request as answered) —
    // this route is ALREADY the loopback-only, human-authenticated boundary (same trust tier as
    // POST /api/questions/:id/answer); passing the literal text through as `ownerText` just stops
    // discarding it, so PtyHost.getActiveTurnOwnerText/getRecentOwnerTurns (pty/host.ts) are populated
    // for a manager/Lead's own composer turns, not only Companion inbound. This does NOT newly expose the
    // Companion's decision_resolve or any other ctx.attest-gated lever to a non-Companion session — those
    // stay hard role-gated to role==="assistant" (registerCompanionCapabilities, companion/capabilities.ts)
    // regardless of whether ownerText is populated; the only new reader is question_resolve
    // (mcp/questionTool.ts's resolveQuestionForAgent), which reads getOwnerReplyForResolve. And
    // (card 018ce1db) it can no longer reach a Companion session's own ownerText slot at all — see the
    // role-gate immediately above.
    // @decision 4458dd9e — senderId:HUMAN_COMPOSER_SENDER_ID lets consecutive composer entries queued
    // while the recipient is busy coalesce into one turn; safe w.r.t. the Companion Trust Window since
    // this route already refused role:"assistant" above before ever reaching enqueueStdin.
    // @decision 4050bdf1 — commandStart keeps `!cmd` working from the composer, pending the owner's answer.
    const enq = deps.pty.enqueueStdin(id, text, "human", undefined, undefined, "agent", undefined, text, undefined, HUMAN_COMPOSER_SENDER_ID, { commandStart: true });
    // @decision 710a34fa — PtyHost.enqueueStdin refuses a host shell id; a clear 409, not a silent 200.
    // Card 20ff76de: a session held on an unrecognized on-screen modal refuses composer entries (readable reason).
    if (enq.reason === "modal-held") return reply.code(409).send({ error: enq.message ?? "session is held on an unrecognized on-screen prompt" });
    if (enq.reason === "shell-terminal") return reply.code(409).send({ error: "host shell terminals are not sessions; type into them from the Terminals page" });
    return reply.send(enq);
  });
  // Card 20ff76de: the HUMAN release of a session held on an unrecognized on-screen prompt. HUMAN/REST only
  // (loopback; deliberately NOT in the remote Tier-1 list; the only agent door is a manager's own-worker tool and the Lead's tool, both over the
  // SAME PtyHost.releaseModalHold path): the human has resolved the prompt themselves. Drops the detector's frozen candidate, ends the hold, requeues the parked turn and drains;
  // writes no Enter. A UserPromptSubmit is the only other way out. 404 unknown/not live; 409 nothing to release.
  app.post("/api/sessions/:id/modal-hold/release", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    const force = (req.body as { force?: boolean } | undefined)?.force === true;
    const r = deps.pty.releaseModalHoldByHuman(id, { force });
    // SOFT refusal: the screen still shows a modal footer. Overridable (`force:true`) because the dismissal evidence is synthetic.
    if (r.stillOnScreen) return reply.code(409).send({ error: "the prompt still seems to be on screen; resume anyway only if you have resolved it", stillOnScreen: true });
    if (!r.released) return reply.code(409).send({ error: "this session is not held on an on-screen prompt" });
    return reply.send(r);
  });
  // One-click graceful wrap-up (card f55bd338). Injects ONE wrap-up turn that tells the session to run
  // the /loom-session-end skill (log progress to the board, leave it resumable) and then call the `end_me`
  // self-stop tool (card 3b015fc7) — so the human doesn't have to watch for the skill to finish and hit
  // Stop. HUMAN/REST only — NOT an agent MCP tool (same trust posture as stop/input). Role-gated to
  // NON-worker: a worker wraps up via worker_report → its manager gates/merges, so a human must never
  // end a worker out from under its manager (mirrors end_me being absent on the worker surface). This
  // route only ENQUEUES the turn; the safety check (no queued agent-inbound / no live workers) is
  // end_me's — if it refuses, the session simply stays live and the agent surfaces the reason.
  app.post("/api/sessions/:id/end", async (req, reply) => {
    const { id } = req.params as { id: string };
    const session = deps.db.getSession(id);
    if (!session) return reply.code(404).send({ error: "session not found" });
    if (session.role === "worker")
      return reply.code(403).send({ error: "cannot end a worker session; a worker wraps up via its manager" });
    const text =
      "Run the /loom-session-end skill to wrap up (update the board task, leave it resumable), then call `end_me` to close this session.";
    // 'human' source + kind:"agent" — mirrors the composer input route exactly: a human directive that
    // must land as its own turn (not coalesced with a Loom operational nudge).
    return reply.send(deps.pty.enqueueStdin(id, text, "human", undefined, undefined, "agent"));
  });
  // Human-initiated merge of a worker's branch (the Review panel / #18c). Runs the daemon's fail-closed
  // build gate then squash-merges; manager is derived from the worker's parent.
  // @decision 361520a0 — route through confirmWorkerMergeUntilSettled (the merge:${id}-deduped tracked
  // path), never raw confirmWorkerMerge, and report a still-running gate as merged:null, never false.
  app.post("/api/sessions/:id/merge", async (req, reply) => {
    const { id } = req.params as { id: string };
    const worker = deps.db.getSession(id);
    if (!worker) return reply.code(404).send({ error: "session not found" });
    if (!worker.parentSessionId) return reply.code(400).send({ error: "not a worker (no manager)" });
    try {
      const r = await deps.sessions.confirmWorkerMergeUntilSettled(worker.parentSessionId, id);
      if (!r.settled) return reply.send({ merged: null, pending: true, opId: r.op.opId, reason: "gate/merge still running — it was NOT rejected; re-check shortly instead of re-merging" });
      if (!r.ok) return reply.code(400).send({ error: r.error instanceof Error ? r.error.message : String(r.error) });
      return reply.send(r.value);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  // --- Manager→human DECISION INBOX (card 8701bdbb, daemon core / child A) — the human-only ANSWER
  // write. This is a TRUST-BOUNDARY surface (same posture as POST /input / the merge routes above): NOT
  // an agent MCP tool — a manager can only ASK (question_ask) and PULL its own answered questions
  // (question_pull); only a human, over this loopback REST route, ever writes chosenOption/note. On a
  // successful answer, ALSO enqueue a push nudge into the asking manager's pty via the SAME existing
  // enqueueStdin(kind:"agent") rail POST /input uses — so the manager sees a live nudge without needing
  // to poll question_pull. The web read/answer UI (the attention item, `/question/:id` page, the global
  // inbox) is a separate child (B); this route is the daemon-side write it will call.
  // The web decision-inbox READ side (card 8701bdbb, child B). Read-only, loopback, human-only (same
  // posture as the other god-eye reads — /api/sessions, /api/archived-sessions): NOT an agent MCP tool.
  // GET /api/questions is the GLOBAL "waiting on me" inbox — every pending+answered question across ALL
  // projects, enriched with the asking agent/project display names + whether the session is still live,
  // newest-first. `?includeConsumed=true` folds in the terminal history. GET /api/questions/:id is one
  // question (same joined fields) for the answer page. The WRITE (answer) stays the human-only route below.
  app.get("/api/questions", async (req) => {
    const q = req.query as { includeConsumed?: string };
    return deps.db.listOpenQuestions(q.includeConsumed === "true");
  });
  app.get("/api/questions/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const question = deps.db.getQuestionInboxItem(id);
    if (!question) return reply.code(404).send({ error: "question not found" });
    return reply.send(question);
  });
  // Pending profile→connection grants awaiting the owner's deliberate approval (credential
  // auto-provisioning v1 binding UX, card 12dc7fc9 — "Direction B"). READ-ONLY display list for the
  // Settings "Pending bindings" queue; human-only loopback, like every other read here. There is NO write
  // surface — the grant is committed by an explicit Save on the Profile's connection allowlist (the
  // existing human-only profile-edit REST), never a side effect here (binding stays an owner-only trust
  // decision). Includes answered AND consumed questions (a binding stays pending after the agent consumes
  // its answer), so this deliberately does NOT reuse listOpenQuestions' open-only filter.
  app.get("/api/pending-bindings", async () => deps.db.listPendingBindings());
  // Harness drain status (card 3d8edea5): read-only, DERIVED (no stored drain state) view of which live
  // sessions still run a harness a fresh spawn would no longer pick. Human-only loopback GET — Tier 0 by
  // the fail-closed default (deliberately NOT in TIER_1_ROUTES) and never an agent MCP tool. `?projectId=`
  // narrows to one project (404 for an unknown id); omitted = the whole fleet.
  app.get("/api/harness/drain", async (req, reply) => {
    const { projectId } = req.query as { projectId?: string };
    if (projectId === undefined) return deps.sessions.harnessDrainStatus("fleet");
    if (!deps.db.getProject(projectId)) return reply.code(404).send({ error: "project not found" });
    return deps.sessions.harnessDrainStatus({ projectId });
  });
  // Remote Control for one project: its own setting, the agents that override it, and the user-level value.
  // @decision 64cba82c — HUMAN-only loopback GET (Tier 0 by omission from TIER_1_ROUTES), never an MCP tool.
  app.get("/api/projects/:id/remote-control", async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = deps.db.getProject(id);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const view: ProjectRemoteControlView = {
      project: resolveConfig(project.config).remoteControl,
      agentOverrides: deps.db.listAgents(id).flatMap((a) =>
        a.remoteControl === "on" || a.remoteControl === "off" ? [{ agentId: a.id, agentName: a.name, setting: a.remoteControl }] : []),
      userSetting: readUserRemoteControlSetting(),
    };
    return view;
  });
  // Harness "switch now" (card fe4fdf5e): HUMAN-only write — nudges each IDLE off-target manager/platform-lead
  // in the drain's `pending` set to recycle itself (the ordinary ContextWatcher nudge; never an interrupt).
  // Tier 0 by the fail-closed default (deliberately NOT in TIER_1_ROUTES) and never an agent MCP tool.
  // 409 when default=codex+scope=fleet (not supported yet); 404 for an unknown projectId.
  app.post("/api/harness/switch-now", async (req, reply) => {
    const { projectId } = (req.body ?? {}) as { projectId?: string };
    if (projectId !== undefined && typeof projectId !== "string") return reply.code(400).send({ error: "projectId must be a string" });
    if (projectId !== undefined && !deps.db.getProject(projectId)) return reply.code(404).send({ error: "project not found" });
    const r = deps.sessions.switchHarnessNow(projectId === undefined ? "fleet" : { projectId });
    if (r.refused) return reply.code(409).send({ error: r.refused });
    return r;
  });
  // An explicit body limit sized for the note cap below (Fastify's default would silently decide it), so an
  // over-cap answer is refused with a message the UI can show instead of being stored unreadably (card 7553400c).
  app.post("/api/questions/:id/answer", { bodyLimit: REQUEST_ANSWER_BODY_LIMIT_BYTES }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const question = deps.db.getQuestion(id);
    if (!question) return reply.code(404).send({ error: "question not found" });
    if (question.state !== "pending")
      return reply.code(400).send({ error: `question is already ${question.state}, not pending` });
    const rawNote = (req.body as { note?: unknown } | null | undefined)?.note;
    if (typeof rawNote === "string" && rawNote.length > REQUEST_ANSWER_NOTE_MAX_CHARS) {
      return reply.code(413).send({
        error: `answer note is ${rawNote.length} chars — over the ${REQUEST_ANSWER_NOTE_MAX_CHARS}-char limit; shorten it, or save the long text as a file and refer to it from the note (nothing was submitted)`,
      });
    }
    const answeredAt = new Date().toISOString();
    // Requests-object generalization (card 695ebab0): the answer SHAPE branches by `type`. Every branch
    // still ends in a single human-only write (answerQuestion or, for credential, its own
    // answerCredentialQuestion) — never a second parallel writer.
    let updated;
    if (question.type === "credential") {
      // NEVER-ECHO model: the plaintext is envelope-encrypted RIGHT HERE, at this one human-only write
      // boundary, and this route NEVER returns it back — `updated` (below) is the bare Question, which
      // never carries secret_blob (see toQuestion). The daemon has no other path that ever sees the
      // plaintext again.
      const body = (req.body ?? {}) as { secret?: string };
      const secret = typeof body.secret === "string" ? body.secret : "";
      if (!secret.trim()) return reply.code(400).send({ error: "a secret value is required" });
      // Credential auto-provisioning v1 (card 193de09e) — the SECRETS TRUST BOUNDARY: when the asking
      // manager/lead requested a `provisionTo` target at ask time, create-or-update that Connection with
      // this SAME plaintext BEFORE marking the question answered (`provisionConnection` reuses
      // `connections/store.ts`'s encrypt-then-store path — the plaintext still never returns, logs, or
      // reaches an agent). Provisioning failure (e.g. an oversized name/host) 400s here and the question
      // stays 'pending' — it must NEVER read as answered-but-unprovisioned, so this runs strictly BEFORE
      // `answerCredentialQuestion` below.
      let provision: { connectionId: string; bindingState: "none" | "pending" } | undefined;
      if (question.provisionTarget) {
        try {
          const target = question.provisionTarget;
          const connection = provisionConnection(deps.db, { name: target.connection.name, host: target.connection.host, secret });
          provision = { connectionId: connection.id, bindingState: target.binding ? "pending" : "none" };
        } catch (e) {
          if (sendSecretKeyRefusal(reply, e)) return;
          return reply.code(400).send({ error: `credential provisioning failed: ${(e as Error).message}` });
        }
      }
      // When provisioning succeeded, the Connection just created/updated above is the SOLE at-rest copy of
      // this secret — deliberately pass secretBlob:null rather than ALSO encrypting it onto the question
      // row (no new at-rest location). Without a provisionTarget, behavior is byte-identical to before this
      // card: the question's own secret_blob is the only copy, exactly as today.
      // Card 6ad95cfe: seal first; a key-missing refusal leaves the request 'pending' (nothing written).
      let secretBlob: string | null = null;
      if (!provision) {
        try {
          secretBlob = encryptSecret(secret, deps.db);
        } catch (err) {
          if (sendSecretKeyRefusal(reply, err)) return;
          throw err;
        }
      }
      updated = deps.db.answerCredentialQuestion(id, {
        secretBlob,
        answeredAt,
        provision,
      });
    } else if (question.type === "permission") {
      // `scope`/`expiresAt` (fix(mcp): persist and surface permission scope/expiry) are the human's ACTUAL
      // answer-time grant — distinct from question.permissionScopeHint/permissionExpiresAt (the asking
      // manager's unenforced ask-time REQUEST, never touched here). The web UI computes `expiresAt` as an
      // ABSOLUTE ISO timestamp from its relative-duration picker (24h/7d/30d) at submit time — this route
      // never interprets a relative duration itself. Only persisted on `decision:"authorize"`: a "deny"
      // grants nothing, so there is no scope/expiry to record (both stay null on the row either way).
      const body = (req.body ?? {}) as { decision?: string; note?: string; scope?: PermissionScope; expiresAt?: string };
      const isPermissionAnswer = (v: string | undefined): v is PermissionAnswer =>
        (PERMISSION_ANSWERS as readonly string[]).includes(v ?? "");
      if (!isPermissionAnswer(body.decision)) {
        return reply.code(400).send({ error: `decision must be one of: ${PERMISSION_ANSWERS.join(", ")}` });
      }
      if (body.scope !== undefined && !(PERMISSION_SCOPES as readonly string[]).includes(body.scope)) {
        return reply.code(400).send({ error: `scope must be one of: ${PERMISSION_SCOPES.join(", ")}` });
      }
      if (body.expiresAt !== undefined && Number.isNaN(Date.parse(body.expiresAt))) {
        return reply.code(400).send({ error: "expiresAt must be a valid date string" });
      }
      const note = typeof body.note === "string" ? body.note : null;
      const isAuthorize = body.decision === PERMISSION_ANSWERS[0];
      const decidedScope = isAuthorize ? (body.scope ?? "once") : null;
      const decidedExpiresAt = isAuthorize && decidedScope === "standing" ? (body.expiresAt ?? null) : null;
      // An ssh_exec hold's standing grant MUST carry an expiry: it authorizes a command to run unattended
      // repeatedly, so "forever" is not an offered choice. Refused here, before anything is written.
      if (isSshApprovalAction(question.permissionAction) && isAuthorize && decidedScope === "standing" && decidedExpiresAt === null) {
        return reply.code(400).send({ error: "a standing approval for an ssh command must carry an expiresAt" });
      }
      // `answeredVia:"human"` is stamped ONLY here (the human-only REST route); an ssh_exec hold is
      // redeemed only against a row carrying it, so no agent path (question_resolve etc.) can authorize one.
      updated = deps.db.answerQuestion(id, { chosenOption: body.decision, note, answeredAt, decidedScope, decidedExpiresAt, answeredVia: "human" });
    } else {
      // 'decision' / 'input' — today's exact validation, byte-identical for existing callers.
      const body = (req.body ?? {}) as { chosenOption?: string | null; note?: string };
      const chosenOption = body.chosenOption ?? null;
      const note = typeof body.note === "string" ? body.note : null;
      const hasOptions = !!(question.options && question.options.length > 0);
      const hasNote = !!(note && note.trim());
      // Selecting an offered option is a CONVENIENCE, never a requirement: a human may answer any question
      // — even one WITH options — by free-text note alone (owner request, card f4bb2f6f). So we validate
      // shape, not force a pick. (1) A chosenOption, when present, must actually be offered by this
      // question. (2) Otherwise the note carries the answer — reject ONLY a fully-empty answer (no option
      // AND no non-empty note), which would flip the question to 'answered' with nothing for the manager
      // to act on. question_pull already surfaces {chosenOption: null, note} for a note-only answer.
      if (chosenOption != null) {
        if (!hasOptions)
          return reply.code(400).send({ error: "this question has no options — chosenOption must be null (answer via note)" });
        if (!question.options!.includes(chosenOption))
          return reply.code(400).send({ error: `chosenOption must be one of: ${question.options!.join(", ")}` });
      } else if (!hasNote) {
        return reply.code(400).send({ error: "an answer is required — pick an option or type a note" });
      }
      updated = deps.db.answerQuestion(id, { chosenOption, note, answeredAt, answeredVia: "human" });
    }
    if (!updated) return reply.code(400).send({ error: "question was answered concurrently" });
    // Best-effort push nudge — the answer is ALREADY durably persisted above; a torn-down asking-manager
    // pty (hard recycle/crash racing this exact request) must never turn a successful trust-boundary
    // write into a 500 to the human. enqueueStdin doesn't throw for a plainly dead session (it returns
    // {delivered:false, reason:"session-dead"}), but CAN throw in the narrow pty-teardown race (the pty
    // dying between the alive-check and submit()'s write) or trip an M1/M2 fail-loud guard — every OTHER
    // enqueueStdin caller in the daemon wraps it best-effort; this was the one that didn't.
    try {
      // Route via questionNudgeTarget (card f88e91f0, refined by c1b61f2c): the live tip of the ASKING
      // row's own recycle lineage; only when that lineage has no live session (a FRESH non-recycle
      // respawn) the agent's newest live session — never a sibling live lineage on the same agent. Falls
      // back to updated.sessionId if neither resolves (the FK on questions.session_id makes a missing
      // asker row unreachable in practice).
      const asker = deps.db.getSession(updated.sessionId);
      // An ssh_exec hold is filed by a WORKER, which has no question_pull: it gets its own nudge, only to a
      // session that is live for the filing agent (a gone filer is dropped — the Request stays in history).
      const sshNudge = sshApprovalAnswerNudge(updated, deps.db.getConnection(sshApprovalConnectionId(updated) ?? "")?.name ?? null);
      const sshTarget = sshNudge !== null ? sshApprovalNudgeTarget(deps.db, updated) : null;
      if (sshNudge !== null && sshTarget === null) return reply.send(updated); // filer + recycle chain gone: nothing to nudge
      const target = sshTarget ?? (asker && questionNudgeTarget(deps.db, updated.sessionId)) ?? updated.sessionId;
      // Card f75a2202: append the request-answered deferred-trigger appendix (see that function's own
      // doc) — a card bound to THIS request via deferredUntilEvent gets a pointer the moment it's
      // answered, mirroring deferredTriggerNotice's gate-fail-naming sibling.
      const nudge = (sshNudge ?? `Your question "${neutraliseLoomFrames(updated.title)}" was answered — pull it (question_pull) when you reach that decision point.`) +
        requestAnsweredTriggerNotice(deps.db, updated.projectId, updated.id);
      // Tagged with the question id (questionId) so a LATER question_pull that consumes this question in
      // the same batch as others can purge this exact nudge if it's still queued when it goes stale
      // (card bbc46336 follow-up — see SessionService.purgeAnsweredQuestionNudges).
      deps.pty.enqueueStdin(target, nudge, "human", undefined, undefined, "agent", updated.id);
    } catch { /* best-effort — the answer already persisted; question_pull is the durable fallback */ }
    return reply.send(updated);
  });
  // Owner CLEAR of an ANSWERED ssh_exec hold (human-only REST, never an MCP tool): revokes a standing grant
  // early and ends a deny's 24h cooldown, so the next identical call files a fresh hold. Audited.
  app.post("/api/questions/:id/clear-ssh-approval", async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = deps.db.getQuestion(id);
    if (!q) return reply.code(404).send({ error: "question not found" });
    if (!isSshApprovalAction(q.permissionAction)) return reply.code(400).send({ error: "not an ssh command approval" });
    const clearedAt = new Date().toISOString();
    if (!deps.db.clearSshApprovalQuestion(id, clearedAt)) {
      return reply.code(409).send({ error: `only an answered ssh approval can be cleared (this one is ${q.state}); dismiss a pending one instead` });
    }
    try {
      deps.db.appendEvent({
        id: randomUUID(), ts: clearedAt, managerSessionId: "", workerSessionId: q.filedBySessionId ?? "",
        kind: "ssh_command_run",
        detail: { phase: "approval-cleared", projectId: q.projectId, approvalRequestId: id, connectionId: sshApprovalConnectionId(q), scope: q.decidedScope, decision: q.chosenOption },
      });
    } catch { /* the clear itself is already persisted */ }
    return reply.send(deps.db.getQuestion(id));
  });
  // Human dismiss (card feat(orchestration): question_cancel + dismiss) — the missing exit from a
  // moot/superseded pending Request, mirroring the preset-suggestion store's existing human Adopt/Dismiss
  // pair EXACTLY (POST /api/preset-prompt-suggestions/:id/dismiss → db.dismissPresetPromptSuggestion,
  // above): a missing id 404s, an already-non-pending row THROWS (caught → 409 Conflict, the message
  // naming the row's actual state) rather than silently discarding whatever it already became — most
  // importantly an 'answered' row, which this must NEVER clobber. Same human-only loopback trust posture
  // as the answer route just above (Tier-1 — see gateway/trust-tier.ts). Never hard-deletes: `updated` is
  // the full cancelled Question row, retained in history exactly like an answered/consumed one.
  app.post("/api/questions/:id/dismiss", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { reason?: unknown };
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : null;
    let updated;
    try { updated = deps.db.cancelQuestion(id, { reason, cancelledBy: "human" }); }
    catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
    if (!updated) return reply.code(404).send({ error: "question not found" });
    // Best-effort push nudge — mirrors the answer route's nudge above EXACTLY (same agent-lineage
    // resolution, same enqueueStdin rail), so a manager parked awaiting question_pull is told WHY its ask
    // went quiet instead of only self-healing much later via the idle watchdog once
    // hasPendingQuestionForSession flips false for whichever session actually filed it (with no
    // explanation of what happened). The dismissal is ALREADY durably persisted above — a torn-down
    // asking-manager pty must never turn this into a 500.
    try {
      const asker = deps.db.getSession(updated.sessionId);
      const target = (asker && questionNudgeTarget(deps.db, updated.sessionId)) ?? updated.sessionId;
      const nudge = `Your request "${updated.title}" was dismissed — it will never be answered.${reason ? ` Reason: ${reason}` : ""}`;
      deps.pty.enqueueStdin(target, nudge, "human", undefined, undefined, "agent", updated.id);
    } catch { /* best-effort — the dismissal already persisted */ }
    return reply.send(updated);
  });
  // Human durable snooze (card 889ae619, iii-a) — the missing middle ground between "leave a still-live
  // pending Request permanently red in the attention queue" and dismiss's terminal cancel. Stamps
  // `acknowledged_until`; NEVER touches `state` (stays 'pending', still answerable exactly as before —
  // `question_pull`/`question_cancel` are byte-identical). `until` is REQUIRED, not defaulted: an ISO
  // instant to snooze through, or explicit `null` to un-snooze immediately — this route deliberately
  // never interprets a relative duration itself (mirrors the permission-answer route's `expiresAt`
  // contract just above: the client computes the absolute timestamp from its own duration picker at
  // submit time). Same human-only loopback trust posture as answer/dismiss above (Tier-0 by default —
  // see gateway/trust-tier.ts's own doc: a new route need not be added there to stay loopback-only).
  // No push nudge: unlike answer/dismiss, this never changes anything the ASKING session can observe
  // (state, chosenOption, cancelledAt) — there is nothing for that session to be told.
  app.post("/api/questions/:id/acknowledge", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { until?: string | null };
    if (body.until === undefined)
      return reply.code(400).send({ error: "until is required — an ISO date string to snooze through, or null to un-snooze now" });
    if (body.until !== null && Number.isNaN(Date.parse(body.until)))
      return reply.code(400).send({ error: "until must be a valid ISO date string, or null" });
    const updated = deps.db.acknowledgeQuestion(id, body.until);
    if (!updated) return reply.code(404).send({ error: "question not found" });
    return reply.send(updated);
  });
  // Phase 2 of card 59fa6403 (read/unread) — the human-only read-tracking write. Batched (an id list, not
  // one row at a time) so the web client can mark a whole visible page read in one call as well as a
  // single row on open. Orthogonal to state/acknowledged_until — never touches either, never an agent MCP
  // tool. Same human-only loopback trust posture as acknowledge just above (Tier-0 by default). No push
  // nudge: this never changes anything the asking session can observe.
  app.post("/api/questions/mark-read", async (req, reply) => {
    const body = (req.body ?? {}) as { ids?: unknown };
    if (!Array.isArray(body.ids) || body.ids.some((v) => typeof v !== "string"))
      return reply.code(400).send({ error: "ids is required — an array of question id strings" });
    const updated = deps.db.markQuestionsRead(body.ids as string[], new Date().toISOString());
    return reply.send({ updated });
  });
  // Card f549a0ae — the human-only notice-dismiss write: a `type:"notice"` stays in the inbox until this
  // stamps `dismissed_at` (opening only marks it read). The db write is guarded to `state='notice'`, so it
  // can never alter another request type's lifecycle. Same Tier-0 human-only loopback posture as mark-read
  // just above; never an agent MCP tool; no push nudge (the asking session can observe nothing).
  app.post("/api/questions/dismiss-notices", async (req, reply) => {
    const body = (req.body ?? {}) as { ids?: unknown };
    if (!Array.isArray(body.ids) || body.ids.some((v) => typeof v !== "string"))
      return reply.code(400).send({ error: "ids is required — an array of question id strings" });
    const updated = deps.db.dismissNotices(body.ids as string[], new Date().toISOString());
    return reply.send({ updated });
  });

  // --- Inbox attachment serving (card 8f050b79, child 2 of epic 7d1d66ab) ---------------------------
  // Serves ONE stored `question_ask` attachment by (questionId, attachmentId) — ids only, never a client
  // path. Same trust posture as the sibling Requests routes just above: Tier-1 (gateway/trust-tier.ts),
  // human-only, no per-project ownership check beyond "can reach this daemon at all" (this route mirrors
  // GET /api/questions/:id exactly). Both `:id` and `:attachmentId` are validated against their REAL
  // minted shapes (a v4 UUID / a bare digit string — see mcp/attachments.ts) BEFORE any DB or fs access,
  // so a malformed param 400s outright rather than reaching `getQuestionAttachmentRecord` or the fs.
  // @decision 8f050b79 — never drop the sandbox CSP, the nosniff/no-referrer pair, the id-shape
  // validation, or the realpath containment re-check below; none of this is polish.
  //
  // Code Review (round 1): the CSP must be derived from the SAME value as the inline Content-Type — the
  // SERVED file's real extension — never from `record.kind`. A tampered/legacy row can carry a `kind`
  // that disagrees with its `storedFilename`'s real extension (kind:"image" + storedFilename "0-x.html"),
  // and a CSP keyed on `kind` would then serve real text/html with NO sandbox at all.
  // `isActiveDocumentContentType` (vault/browser.ts) is the single source of truth for "is this served
  // type a scriptable document" — reused here rather than re-derived, so the two routes can never drift
  // on what counts as "active".
  const resolveAttachmentHeaders = (
    req: FastifyRequest,
    reply: FastifyReply,
  ): { ok: true; absPath: string } | { ok: false } => {
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    if (!QUESTION_ID_RE.test(id) || !ATTACHMENT_ID_RE.test(attachmentId)) {
      reply.code(400).send({ error: "invalid question or attachment id" });
      return { ok: false };
    }
    const record = deps.db.getQuestionAttachmentRecord(id, attachmentId);
    if (!record) {
      reply.code(404).send({ error: "attachment not found", available: false });
      return { ok: false };
    }
    // Defence in depth (manager condition 1, card 8f050b79): `storedFilename` is entirely daemon-written
    // (never client input), so this can never actually escape in practice — but re-prove containment
    // under THIS question's own store dir before any fs touch anyway, mirroring resolveAttachmentPath's
    // posture on the write side.
    const resolved = resolveStoredAttachmentFile(id, record.storedFilename);
    if (!resolved.ok) {
      reply.code(404).send({ error: "attachment not found", available: false });
      return { ok: false };
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.absPath);
    } catch {
      reply.code(404).send({ error: "attachment not found", available: false });
      return { ok: false };
    }
    if (!stat.isFile()) {
      reply.code(404).send({ error: "attachment not found", available: false });
      return { ok: false };
    }
    const contentType = attachmentServeContentType(resolved.absPath);
    reply
      .header("Content-Type", contentType)
      .header("Content-Length", stat.size)
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer");
    if (isActiveDocumentContentType(contentType)) {
      // Scripts run (`allow-scripts`), but the opaque origin (no `allow-same-origin`) can't reach this
      // origin's localStorage/cookies — see the decision record's Origin/CORS leg for the separate
      // "can it reach the daemon at all" verification. `form-action 'none'` closes form submission (the
      // sandbox token never includes `allow-forms` either, so this is additive hardening against a future
      // edit that adds that token without revisiting the CSP). `connect-src 'none'` closes fetch/XHR/
      // WebSocket/sendBeacon exfiltration — narrowing, not closing, data exfiltration: see the record for
      // the residual (navigation, image-src-style beacons) this does NOT cover.
      reply.header("Content-Security-Policy", "sandbox allow-scripts; form-action 'none'; connect-src 'none'");
    } else {
      // EVERY non-HTML-like response still gets a sandbox CSP — images and downloads lose nothing by it
      // (sandbox alone has no effect on how an <img>/download consumer uses the bytes), and it means a
      // mismatched/tampered row can never silently reach the "scriptable document, no CSP at all" state
      // the round-1 probe found.
      reply.header("Content-Security-Policy", "sandbox; default-src 'none'");
    }
    if (record.kind !== "image" && record.kind !== "html") {
      // Download for every kind this route does not render inline — "other" (includes .svg — see
      // QuestionAttachmentKind's own doc for why SVG is never "image") and the "markdown"/"text" kinds
      // (card c7f999f4: the web inbox fetches those bytes into its own viewer; a direct navigation still
      // downloads). Keyed as a deny-by-default so an unknown/tampered kind also downloads.
      // nosniff + a forced attachment disposition means the browser never tries to render this inline
      // even if `attachmentServeContentType`'s octet-stream fallback understated it.
      reply.header("Content-Disposition", attachmentContentDisposition(record.label));
    }
    return { ok: true, absPath: resolved.absPath };
  };
  // @decision 3c783791 (mirrored from /vault/raw) — keep this an EXPLICIT app.head(), registered BEFORE
  // app.get() below, and never construct a read stream here: either change silently reopens the whole-
  // file-read-on-HEAD bug / the duplicate-route-registration throw.
  app.head("/api/questions/:id/attachments/:attachmentId", async (req, reply) => {
    const r = resolveAttachmentHeaders(req, reply);
    if (!r.ok) return reply;
    return reply.send();
  });
  app.get("/api/questions/:id/attachments/:attachmentId", async (req, reply) => {
    const r = resolveAttachmentHeaders(req, reply);
    if (!r.ok) return reply;
    return reply.send(fs.createReadStream(r.absPath));
  });
  // Open-tracking (card 8f050b79 §5): stamps `openedAt` the FIRST time a human opens an attachment —
  // first-open-wins (db.ts's `markQuestionAttachmentOpened`), so a repeat POST is a harmless no-op that
  // returns the existing stamp rather than refreshing it. Deliberately does NOT require the store file to
  // still exist on disk (a GC'd-but-previously-opened attachment should keep its real open time) — only
  // that the DB record resolves, mirroring the GET route's own id validation.
  app.post("/api/questions/:id/attachments/:attachmentId/opened", async (req, reply) => {
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    if (!QUESTION_ID_RE.test(id) || !ATTACHMENT_ID_RE.test(attachmentId))
      return reply.code(400).send({ error: "invalid question or attachment id" });
    const updated = deps.db.markQuestionAttachmentOpened(id, attachmentId, new Date().toISOString());
    if (!updated) return reply.code(404).send({ error: "attachment not found" });
    return reply.send({ id: updated.id, openedAt: updated.openedAt });
  });

  // --- Delivered credentials (card af08f7e8) — HUMAN-ONLY loopback REST, NO MCP path of ANY router (same
  // trust posture as the connections store above and the credential answer route itself): an agent in an
  // ordinary project session must never list or revoke a delivered credential. Tier-0 by construction (not
  // added to gateway/trust-tier.ts's TIER_1_ROUTES) — unlike the answer/dismiss routes above, this surface
  // stays loopback-only even under a future remote bind. The list read NEVER returns secret_blob, its byte
  // length, or anything else derived from the plaintext/ciphertext — see DeliveredCredentialSummary's own
  // doc and toDeliveredCredentialSummary's.
  // ⚠️ HONEST LIMIT (card 6dfdc660's review): revocation is DE-PROVISIONING, not CONTAINMENT — it stops
  // FUTURE delivery only, and cannot recall a value an agent's process env already held. Any caller-facing
  // surface built on this route (a future UI, a CLI) must say so plainly, never imply an immediate,
  // retroactive cut-off — see revokeDeliveredCredential's own doc for the full reasoning. ---
  app.get("/api/projects/:id/delivered-credentials", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getProject(id)) return reply.code(404).send({ error: "project not found" });
    return reply.send(deps.db.listDeliveredCredentials(id));
  });
  // Code Review finding, card af08f7e8 (the "agent-readable free text" nitpick): `reason` lands verbatim in
  // `detail.reason` on the `credential_revoked` orchestration event below, and that event kind is NOT
  // excluded from a manager-role agent's own event-reading tools (`events_search` et al) — no SECRET value
  // is exposed either way, but a human typing e.g. "rotating, the old key sk-… showed up in a log" would
  // otherwise hand that free text straight to an agent. Capped, not stripped: the three ids alone don't
  // answer WHY a credential was revoked, and why is exactly what a real incident review needs later.
  const CREDENTIAL_REVOKE_REASON_MAX_CHARS = 500;
  app.post("/api/credentials/:id/revoke", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { reason?: unknown };
    const reasonRaw = typeof body.reason === "string" ? body.reason.trim() : "";
    if (reasonRaw.length > CREDENTIAL_REVOKE_REASON_MAX_CHARS) {
      return reply.code(400).send({ error: `reason must be at most ${CREDENTIAL_REVOKE_REASON_MAX_CHARS} characters` });
    }
    const reason = reasonRaw || null;
    // Card af08f7e8, REVISED by Code Review (the rotation blocker): revokeDeliveredCredential now revokes
    // EVERY live sibling sharing `id`'s own (project, credentialEnvVar) — the env var is the revocation
    // unit, so this can return several rows, not just the one the human clicked. See that method's own doc.
    let revoked;
    try { revoked = deps.db.revokeDeliveredCredential(id, { revokedBy: "human", revokedReason: reason }); }
    catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
    if (!revoked) return reply.code(404).send({ error: "delivered credential not found" });
    // Code Review finding: unconditional audit trail, one event PER revoked row — this exists specifically
    // BECAUSE revocation is decoupled from the asking session's own row, so its filing must never depend on
    // that session/question still being resolvable (the false equivalence this comment used to draw to
    // `codex_auto_commit` is WRONG: that event always carries a real workerSessionId+taskId, so its own
    // `?? ""` fallback is harmless — the real in-file precedent for a `managerSessionId: ""` best-effort
    // audit write is `usage_latch_cleared` above). `detail.projectId` is included explicitly — without it,
    // an event filed under `managerSessionId: ""` (the exact Archive-tab-delete case this card exists for)
    // is unreachable from the project-scoped event reader (db.ts's project-derivation joins on session/task
    // id, both null here) and from `/api/orchestration/events` (requires a managerId) alike. Best-effort:
    // a logging fault must never turn an already-durably-persisted revoke into a 500. Sessions already
    // running keep the old value in their env until their next resume/restart — this route has no way to
    // reach into a live process's env, and does not try to.
    for (const row of revoked) {
      try {
        const sourceQuestion = row.sourceQuestionId ? deps.db.getQuestion(row.sourceQuestionId) : undefined;
        deps.db.appendEvent({
          id: randomUUID(), ts: new Date().toISOString(), managerSessionId: sourceQuestion?.sessionId ?? "",
          kind: "credential_revoked",
          detail: { deliveredCredentialId: row.id, projectId: row.projectId, credentialEnvVar: row.credentialEnvVar, sourceQuestionId: row.sourceQuestionId, reason },
        });
      } catch { /* best-effort audit trail — never break the revoke itself */ }
    }
    return reply.send(revoked);
  });

  // --- Per-project session Archive (HUMAN/REST only — like stop/fork/merge, NEVER an MCP tool).
  // Archiving is AUTOMATIC now (card b37750a4): a session auto-archives when its pty exits and
  // auto-restores when it resumes — there is NO manual archive endpoint. Restore brings an archived
  // session back to the rail (view-only if dead); Delete is permanent (row(s) + snapshot). An
  // EXPECTED failure (not archived) comes back 400 with the reason so the UI shows it. ---
  app.post("/api/sessions/:id/restore", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    try { return reply.send(deps.sessions.restoreSession(id)); }
    catch (e) {
      // Card af165ec7: restoreSession routes through resume({allowSuperseded:true}), which can now also
      // throw SecondLiveManagerError — same honest 409 shape as /resume's own mapping above, not the
      // generic 400 every other restoreSession failure gets.
      if (e instanceof SecondLiveManagerError) return reply.code(409).send({ error: e.message, holderSessionId: e.holderSessionId });
      // restoreSession → resume(): the same "cannot be resumed" refusals /resume maps to 409.
      if (e instanceof TranscriptNotReadableError || isResumeRefusal(e)) return reply.code(409).send({ error: (e as Error).message });
      return reply.code(400).send({ error: (e as Error).message });
    }
  });
  app.delete("/api/sessions/:id/archive", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getSession(id)) return reply.code(404).send({ error: "session not found" });
    try { return reply.send(deps.sessions.deleteArchivedSession(id)); }
    catch (e) {
      // A live (not-archived) session is a refusal of the request → 409; anything else keeps the prior 400.
      if (e instanceof Error && e.message === "only an archived session can be permanently deleted") return reply.code(409).send({ error: e.message });
      return reply.code(400).send({ error: (e as Error).message });
    }
  });
  // A single archived session BY ID, cross-project — added so a by-id consumer (a deep-linked
  // SessionView, an attention-queue "Open") never depends on that session still sitting on the FIRST
  // page of the bounded list routes below. 404 with a reason so the UI can render "not found" rather
  // than an opaque failure (mirrors the other archive/restore routes).
  app.get("/api/archived-sessions/:id", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const s = deps.db.getArchivedSessionById(id);
    if (!s) return reply.code(404).send({ error: "archived session not found" });
    // Card af87a9ff: the true spawn-time dispatcher, from the immutable spawn_worker event — falls back
    // to parentSessionId (today's behavior) when no such event exists for this row.
    const dispatcherId = deps.db.resolveDispatcherSessionIds([s.id]).get(s.id) ?? s.parentSessionId ?? null;
    return { ...s, snapshotExists: archivedTranscriptExists(s.projectId, s.id), dispatchedBySessionId: dispatcherId };
  });
  // Archived sessions for a project's Archive tab, each tagged with whether a transcript snapshot was
  // captured on exit (false ⇒ "no transcript captured" — it was already dead when archived). PAGINATED
  // (?limit=&offset=, default/clamp DEFAULT_ARCHIVE_PAGE_LIMIT/MAX_ARCHIVED_PAGE) — this route used to
  // return the WHOLE per-project archived set unpaginated; Archive.tsx now accumulates TRUE offset pages
  // (React Query's useInfiniteQuery) so every row past the clamp stays reachable via "Load more", and
  // reads `total`/`limit` (the EFFECTIVE, post-clamp page size) rather than assuming its requested limit
  // was honored verbatim. Optional `?q=` (card b9161ad2) pushes Archive.tsx's search server-side — applied
  // BEFORE limit/offset in listArchivedSessionsPage, so a query reaches the FULL archived set rather than
  // only whatever's already been "load more"'d. Blank/whitespace-only is treated as absent.
  app.get("/api/projects/:id/archive", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!deps.db.getProject(id)) return reply.code(404).send({ error: "project not found" });
    const query = req.query as { limit?: string; offset?: string; q?: string };
    const limit = parsePageParam(query.limit, DEFAULT_ARCHIVE_PAGE_LIMIT);
    const offset = parsePageParam(query.offset, 0);
    const { rows, total, limit: effectiveLimit } = deps.db.listArchivedSessionsPage(id, limit, offset, query.q);
    const snapshotIds = archivedSnapshotIds(id); // ONE readdir instead of a per-row fs.existsSync stat
    // Card af87a9ff: ONE set-based query for the whole page (never per-row) resolving each row's true
    // spawn-time dispatcher; falls back to parentSessionId (today's behavior) for a row with no
    // spawn_worker event.
    const dispatcherIds = deps.db.resolveDispatcherSessionIds(rows.map((s) => s.id));
    return {
      items: rows.map((s) => ({
        ...s,
        snapshotExists: snapshotIds.has(s.id),
        dispatchedBySessionId: dispatcherIds.get(s.id) ?? s.parentSessionId ?? null,
      })),
      total, limit: effectiveLimit,
    };
  });
  // Cross-project Archive (god-eye): archived sessions across ALL projects, each enriched with
  // projectId/projectName (already on the SessionListItem) + snapshotExists, newest-archived first.
  // Read-only; the cross-project Archive page groups these Project → Agent. PAGINATED, same shape/knobs
  // as the per-project route above — this was the dominant unpaginated payload (2137 rows / 2.4MB
  // measured live; see project-memory `perf-profile-2026-07-16-findings`). Optional `?role=` scopes the
  // page to one SessionRole BEFORE the limit/offset apply (card 9f010283) — MissionControl's Run Replay
  // picker only ever shows managers, so `role=manager` spends the whole page budget on manager rows
  // instead of it being diluted by unrelated archived worker/setup/etc. rows; an unrecognized value is
  // ignored (falls back to unfiltered) rather than erroring a god-eye read. Optional `?q=` (card b9161ad2)
  // is the same server-side search as the per-project route above, applied BEFORE limit/offset alongside
  // `role`. Blank/whitespace-only is treated as absent.
  app.get("/api/archived-sessions", async (req) => {
    const query = req.query as { limit?: string; offset?: string; role?: string; q?: string };
    const limit = parsePageParam(query.limit, DEFAULT_ARCHIVE_PAGE_LIMIT);
    const offset = parsePageParam(query.offset, 0);
    const role = query.role && (SESSION_ROLES as readonly string[]).includes(query.role) ? (query.role as SessionRole) : undefined;
    const { rows, total, limit: effectiveLimit } = deps.db.listAllArchivedSessionsPage(limit, offset, role, query.q);
    // One readdir PER DISTINCT project (not per row) — a bulk-existence cache keyed by projectId, since
    // rows span many projects here (unlike the single-project route above).
    const snapshotIdsByProject = new Map<string, Set<string>>();
    // Card af87a9ff: ONE set-based query for the whole page — see the per-project route above.
    const dispatcherIds = deps.db.resolveDispatcherSessionIds(rows.map((s) => s.id));
    const items = rows.map((s) => {
      let ids = snapshotIdsByProject.get(s.projectId);
      if (!ids) { ids = archivedSnapshotIds(s.projectId); snapshotIdsByProject.set(s.projectId, ids); }
      return { ...s, snapshotExists: ids.has(s.id), dispatchedBySessionId: dispatcherIds.get(s.id) ?? s.parentSessionId ?? null };
    });
    return { items, total, limit: effectiveLimit };
  });

  // --- Plain SHELL terminals (human-only): spawn pwsh/cmd/bash in a project's repo cwd ---
  //
  // ╔═ TRUST BOUNDARY — HUMAN-ONLY, NEVER AN MCP TOOL ═════════════════════════════════════════════╗
  // ║ POST /api/terminals takes an arbitrary executable path = HOST RCE BY DESIGN, the same hazard   ║
  // ║ class as orchestration.gateCommand (which the agent-facing config validator REJECTS for this   ║
  // ║ exact reason). It is therefore exposed ONLY here, on the loopback-only REST surface, and is     ║
  // ║ DELIBERATELY absent from every MCP server (loom-tasks / loom-orchestration / loom-platform).   ║
  // ║ A manager/worker agent that could spawn an arbitrary shell would escape the acceptEdits sandbox ║
  // ║ → full host compromise. Do NOT add an MCP tool for this. (See PtyHost.spawnShell.)             ║
  // ╚═════════════════════════════════════════════════════════════════════════════════════════════════╝
  app.get("/api/terminals", async () => deps.pty.listShells());
  // The host's detected default shell — prefills the "+ Shell" modal (the human can override it).
  app.get("/api/terminals/default-shell", async () => ({ command: detectDefaultShell() }));
  app.post("/api/terminals", async (req, reply) => {
    const b = (req.body ?? {}) as { projectId?: string; command?: string; args?: string[]; label?: string };
    if (!b.projectId) return reply.code(400).send({ error: "projectId required" });
    const p = deps.db.getProject(b.projectId);
    if (!p) return reply.code(404).send({ error: "project not found" });
    const command = (b.command ?? "").trim() || detectDefaultShell();
    const args = Array.isArray(b.args) ? b.args.filter((a) => typeof a === "string") : [];
    const id = randomUUID();
    // Initial size = the project's resolved pty grid; the viewer resizes to fit its pane on attach.
    const geometry = resolveConfig(p.config).pty;
    const label = (b.label ?? "").trim() || `${p.name} · shell`;
    deps.pty.spawnShell({ id, cwd: p.repoPath, command, args, geometry, label });
    const term: ShellTerminal = { id, cwd: p.repoPath, command, label, alive: true };
    return reply.code(201).send(term);
  });
  // Kill a shell terminal (the tile's close/kill button). Hard kill — a shell has no graceful resumable
  // stop like a Claude session; pty.kill tears down the tree (node-pty's conpty kill path walks
  // _getConsoleProcessList() and kills each pid — not a Job Object, node-pty 1.2 has none — with
  // Loom's own reapOrphanedDescendants at onExit as the backstop for anything that escapes it). The
  // onExit handler then drops it from the live map. Idempotent (a no-op if already gone).
  app.delete("/api/terminals/:id", async (req) => {
    deps.pty.stop((req.params as { id: string }).id, "hard", { shell: true });
    return { ok: true };
  });

  // --- Live terminal: attach/detach (binary pty bytes + JSON control) ---
  // Shared by Claude sessions AND shell terminals (same `live` map): the transport is pty-generic.
  app.get("/ws/term/:sessionId", { websocket: true }, (socket: WebSocket, req) => {
    const { sessionId } = req.params as { sessionId: string };
    // Card 3c205fb5: a remote socket authenticated with a gateway token registers under that token's
    // id, so a later revoke/pause/rotate/delete of THIS token can close it — see gatewayTokenSockets' doc.
    const gatewayTokenId = wsGatewayTokenId.get(req);
    if (gatewayTokenId) gatewayTokenSockets.register(gatewayTokenId, socket);
    // @decision 710a34fa — a non-loopback peer (a Tier-1 gateway token holder) gets a view of an
    // agent session with no input except a repaint (Ctrl-L), and NO access at all to a host shell: never accept raw stdin from it, never attach it to
    // a shell pty. An empty/undeterminable peer address counts as non-loopback (fail closed).
    const remotePeer = classOf(req).kind === "remote";
    if (remotePeer && deps.pty.listShells().some((t) => t.id === sessionId)) {
      socket.close(WS_CLOSE_POLICY_VIOLATION, SHELL_LOOPBACK_ONLY_CLOSE_REASON);
      return;
    }
    // Card 5c14fa6b — tell a remote viewer its pane is inert BEFORE anything else, so the pane can
    // disable its own keyboard and say so rather than silently swallowing keystrokes (the drop above is
    // otherwise invisible: there is no error frame for a dropped stdin, by design). Sent ahead of
    // subscribe() because subscribe() SYNCHRONOUSLY emits the ring replay + geometry, and the pane
    // should already know what it is before it sizes and paints itself. Loopback gets no frame at all,
    // so a local pane is byte-identical to before. This is a HINT to the viewer, never the enforcement:
    // the drop below runs whatever the client does with (or without) this frame.
    if (remotePeer) socket.send(JSON.stringify({ type: "readOnly", reason: "remote" } satisfies TerminalControl));
    // Card 1baf6fb6: bound THIS viewer's unsent backlog. A viewer that stops reading is closed (1013, then
    // terminate() after a grace) and detached from the pty's subscriber list; the pty itself is never paused
    // or touched (sessions outlive viewers) and other viewers are unaffected. Soft by one chunk.
    let cancelTerminate: (() => void) | null = null;
    let viewerDropped = false;
    const dropSlowViewer = (): void => {
      if (viewerDropped) return;
      viewerDropped = true;
      console.warn(`[term] closing slow /ws/term viewer: bufferedAmount=${socket.bufferedAmount} > ${MAX_TERM_SOCKET_BUFFERED_BYTES}`);
      unsub(); // detach only; does NOT kill the pty
      cancelTerminate = closeSlowSocket(socket, "slow consumer");
    };
    const sendToViewer = (payload: Buffer | string): void => {
      if (viewerDropped || socket.readyState !== socket.OPEN) return;
      if (socket.bufferedAmount > MAX_TERM_SOCKET_BUFFERED_BYTES) { dropSlowViewer(); return; }
      socket.send(payload);
    };
    // `unsub` is assigned by the subscribe() call below; subscribe() replays the ring synchronously, so a
    // drop during the replay (a ring is <= 256 KiB, far under the bound) would need it — guard with a flag.
    let unsubFn: () => void = () => {};
    const unsub = (): void => { unsubFn(); };
    unsubFn = deps.pty.subscribe(sessionId, {
      onData: (b) => sendToViewer(b),
      onControl: (e) => sendToViewer(JSON.stringify(e)),
    });
    let lastRemoteRepaintAt = 0;
    socket.on("message", guardWsMessage("/ws/term", (raw: Buffer) => {
      const msg = parseWsJsonObject(raw) as TerminalInput | null;
      if (!msg) return;
      // Remote peer: repaint only (stdin and resize dropped) — see the @decision 710a34fa note above.
      // Card 5b4ddca5: a remote repaint is rate-limited per socket (excess frames dropped); loopback is not.
      if (remotePeer) {
        if (msg.type === "repaint") {
          const now = performance.now();
          if (lastRemoteRepaintAt === 0 || now - lastRemoteRepaintAt >= REMOTE_REPAINT_MIN_INTERVAL_MS) {
            lastRemoteRepaintAt = now;
            deps.pty.repaint(sessionId);
          }
        }
        return;
      }
      // RAW passthrough — NOT the busy-gated enqueueStdin (which is for programmatic agent turns).
      // SECURITY (card 018ce1db): a raw stdin write is ALSO a Primitive-A owner-attestation writer —
      // PtyHost.writeStdin feeds the SAME `pendingRawOwnerSubmit`/UserPromptSubmit mechanism a genuine
      // human keystroke does (see pty/host.ts, "card b4b9b707"), so anything typed here lands as
      // `ownerText` for whatever turn it starts, indistinguishable from a real owner keystroke. This route
      // accepts ANY sessionId with no per-request auth beyond loopback (gateway/trust-tier.ts: loopback is
      // trusted wholesale by default — any co-resident process, not only the human's browser). A Companion
      // (role:"assistant") is NEVER legitimately driven this way — Terminals.tsx already excludes it from
      // ever rendering a raw pty tile ("a companion is driven ONLY through its chat surface, never a raw
      // pty tile + STDIN Composer") — so refuse the WRITE for one here too (read/repaint/resize stay
      // unaffected; only stdin injection can forge an owner attestation). Sibling fix on POST
      // /api/sessions/:id/input above closes the same defect's other inbound surface.
      if (msg.type === "stdin") {
        // Card 37d4325d: `data` must actually be a string — PtyHost.writeStdin reads `data.length`
        // unconditionally for a live Claude session, so a malformed frame (e.g.
        // `{"type":"stdin","data":null}`) used to throw a TypeError straight out of this listener and
        // crash the daemon.
        if (typeof msg.data === "string" && deps.db.getSession(sessionId)?.role !== "assistant") deps.pty.writeStdin(sessionId, msg.data);
      } else if (msg.type === "repaint") deps.pty.repaint(sessionId);
      // resize is honored for SHELL terminals only; a no-op for pinned Claude ptys (see PtyHost.resize).
      // Card 37d4325d: cols/rows must be finite positive integers in bounds before reaching PtyHost.resize.
      else if (msg.type === "resize" && isValidTerminalDimension(msg.cols) && isValidTerminalDimension(msg.rows)) {
        deps.pty.resize(sessionId, msg.cols, msg.rows);
      }
    }));
    socket.on("close", () => {
      unsub(); // detach does NOT kill the pty — sessions/shells outlive viewers
      cancelTerminate?.();
      if (gatewayTokenId) gatewayTokenSockets.unregister(gatewayTokenId, socket);
    });
  });

  // --- Fleet delta-push transport (C2 of umbrella 1efde4ba): ONE socket per client/tab, NOT per session
  // (contrast /ws/term above). SESSION and STATUS are both wired: Db.sessionChangeListener →
  // fleetHub.markSessionDirty → flushDirty → session:upsert/session:remove (C3), and
  // OrchestrationControl.statusChangeListener → fleetHub.broadcast → status (C5) — both live, but INERT
  // until a client attaches (no dirty accumulation / no send target with zero sockets connected).
  // schedulerEnabled never changes after boot (a fixed const — see GatewayDeps' own doc), so only
  // pausedScopes actually varies post-boot; the `status` message still carries both fields, matching
  // what the REST endpoint below returns. EVENT (card 670b2081): Db.eventObserver → fleetHub.broadcast →
  // `event` to EVERY fleet socket (not per-manager: the kind-keyed attention feeds are cross-session). The
  // per-manager `sub:events` bookkeeping below is retained but nothing reads it. The socket handler itself
  // registers the socket and sends the hello handshake.
  // See gateway/fleet-hub.ts.
  app.get("/ws/fleet", { websocket: true }, (socket: WebSocket, req) => {
    // Card 1baf6fb6: per-process connection cap — refuse BEFORE registering anything (no token
    // registration, no hub entry, no close handler needed), with 1013 so a well-behaved client retries later.
    if (fleetHub.full) {
      socket.close(WS_CLOSE_TRY_AGAIN_LATER, "too many fleet connections");
      return;
    }
    // Card 3c205fb5: see the matching comment on /ws/term above — same registration, same reason.
    const gatewayTokenId = wsGatewayTokenId.get(req);
    if (gatewayTokenId) gatewayTokenSockets.register(gatewayTokenId, socket);
    fleetHub.add(socket);
    socket.send(JSON.stringify({ t: "hello", v: 1 } satisfies ServerFleetMessage));
    socket.on("message", guardWsMessage("/ws/fleet", (raw: Buffer) => {
      const msg = parseWsJsonObject(raw) as ClientFleetMessage | null;
      if (!msg) return;
      // Bookkeeping only in this card — no replay/streaming (that's C7). Any other/unknown `t` is
      // silently ignored (forward-compat: an older daemon shouldn't reject a newer client's message kind).
      // Field-shape validation matters even in this bookkeeping-only card: C7 will TRUST subscriptionsFor's
      // contents (managerId as a broadcastEvent fan-out key, sinceSeq as a replay cursor) without
      // re-validating, so a malformed field must never reach hub state.
      if (msg.t === "sub:events") {
        if (typeof msg.managerId === "string" && Number.isFinite(msg.sinceSeq)) fleetHub.subscribeEvents(socket, msg.managerId, msg.sinceSeq);
      } else if (msg.t === "unsub:events") {
        if (typeof msg.managerId === "string") fleetHub.unsubscribeEvents(socket, msg.managerId);
      }
    }));
    socket.on("close", () => {
      fleetHub.remove(socket);
      if (gatewayTokenId) gatewayTokenSockets.unregister(gatewayTokenId, socket);
    });
  });

  // --- Live IN-APP companion chat: attach/detach (JSON chat + audio frames only) ---
  // The DEFAULT companion transport. DELIBERATELY SEPARATE from /ws/term above (raw pty bytes): a distinct
  // route + JSON message channel, multiplexing cleanly alongside terminal-attach with no collision.
  // @decision 351e89af — gated by the SAME loopback human-only-write guard as /ws/term (not "loopback =
  // authenticated human" — that conflates two different predicates). CEILING: this closes the
  // casual/incidental bypass, NOT a co-resident agent that deliberately reads the loopback secret file.
  //
  // VOICE (Companion Voice epic, VOICE-P4 inbound): a { type:"audio", data, mimeType } frame carries a
  // web-mic recording as base64 — untrusted bytes, decoded here (decodeInAppAudioToTempFile) into a
  // SERVER-GENERATED temp file under LOOM_HOME/tmp/companion-audio (never a client-supplied path), then
  // routed through companion.handleInAppAudioInbound exactly like typed text routes through
  // handleInAppInbound. The temp file's cleanup is normally owned by the STT pipeline's own download→
  // transcribe→cleanup discipline (via the in-app adapter's downloadAttachment, chat-gateway.ts's `finally`)
  // — but that path is only reached when the pipeline actually attempts transcription, so this route ALSO
  // best-effort-cleans-up in its own `finally` as a backstop against every other early-exit (companion-off,
  // no in-app binding, no transcriber injected) — a harmless no-op unlink if the inner path already removed it.
  app.get("/ws/companion/:sessionId", { websocket: true }, (socket: WebSocket, req) => {
    const { sessionId } = req.params as { sessionId: string };
    // Card 3c205fb5: see the matching comment on /ws/term above — same registration, same reason.
    const gatewayTokenId = wsGatewayTokenId.get(req);
    if (gatewayTokenId) gatewayTokenSockets.register(gatewayTokenId, socket);
    // Attach this web client to the in-app chat (chatId == sessionId — the loopback self-address) so the
    // adapter's send pushes companion replies here. No-op when the in-app hub isn't wired.
    const unsub = deps.inApp?.attach(sessionId, {
      deliver: (frame) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame)); },
    });
    socket.on("message", guardWsMessage("/ws/companion", (raw: Buffer) => {
      const msg = parseWsJsonObject(raw) as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown } | null;
      if (!msg) return;
      if (msg.type === "chat" && typeof msg.text === "string") {
        // Route through the bindings-authoritative gateway. Fire-and-forget: any routing/submit error is
        // contained by the gateway (structured result), so this .catch is only a backstop against an
        // unhandled rejection crashing the daemon (the same posture as the Telegram inbound backstop in
        // factory.ts).
        void deps.companion?.handleInAppInbound(sessionId, msg.text).catch((err) => {
          // eslint-disable-next-line no-console
          console.error(`[companion] in-app inbound failed: ${err instanceof Error ? err.message : String(err)}`);
        });
        return;
      }
      if (msg.type === "audio") {
        const decoded = decodeInAppAudioToTempFile(msg.data, msg.mimeType);
        if (!decoded) return; // malformed/oversize — silently dropped, mirrors the non-string-text guard above
        // Cleanup is hoisted OUT of the optional chain below: `deps.companion?...finally(...)` would
        // short-circuit the whole chain (finally included) if companion were ever nullish, leaking this
        // temp file — not reachable today (companionController is always constructed), but it would
        // silently defeat the "always cleans up" backstop this branch promises.
        if (!deps.companion) { void decoded.cleanup(); return; }
        void deps.companion
          .handleInAppAudioInbound(sessionId, decoded.filePath)
          .catch((err) => {
            // eslint-disable-next-line no-console
            console.error(`[companion] in-app audio inbound failed: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => { void decoded.cleanup(); });
        return;
      }
      // Any other frame (control/garbage) is ignored — never the terminal stream.
    }));
    socket.on("close", () => {
      unsub?.(); // detach never affects the session — it outlives viewers
      if (gatewayTokenId) gatewayTokenSockets.unregister(gatewayTokenId, socket);
    });
  });

  return app;
}
