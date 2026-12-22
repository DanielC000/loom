import type { Db } from "../db.js";
import type { SessionRole } from "@loom/shared";
import { resolveProfile } from "@loom/shared";
import { resolveUsableSshConnections } from "../connections/store.js";

/**
 * Warn (never block) at agent create/update time when a startupPrompt names a tool that is NOT on
 * the resolved role's actual tool surface — e.g. a Reddit Scout's kickoff saying "use vault_write"
 * when its role never mounts that tool, burning failed lookups every cold run.
 *
 * Two independent gaps this closes vs. hoping the prompt author remembers the surface by heart:
 *  (1) match precision — scans for BOTH `mcp__<server>__<tool>` tokens AND bare snake_case tool
 *      names (every real Loom tool name is multi-word snake_case with an underscore — vault_write,
 *      worker_spawn, tasks_create — so requiring an underscore before checking membership in the
 *      known-tool universe below keeps plain English prose from false-positiving);
 *  (2) the per-role surface tables below are Layer B (the exact tool names inside a role-gated
 *      router) — Layer A (which MCP SERVERS mount for a role: buildMcpServers in pty/host.ts) is
 *      already pure/reusable, but no resolver for the individual tool names existed. These tables
 *      are HAND-AUTHORED from the real router registrations (verified against a live introspection
 *      dump at authoring time) and are guarded against drift by
 *      test/agent-prompt-lint-surface-drift.mjs, which instantiates the REAL routers and asserts
 *      their registered tool sets still equal these tables — a future tool added to a router
 *      without updating this file fails that test instead of silently rotting this lint.
 *
 * @decision 5338a86a — this lint's known gaps (companion-only tools, live-gated manager tools, the
 * operator-flag gate, external/dynamic MCP servers) are deliberately left unmodeled; every one errs
 * toward NOT warning rather than a false positive.
 */

// --- Layer B: hand-authored per-router tool tables (verified against a live buildServer() dump) ---

// PLATFORM_TOOLS includes daemon_restart, which mcp/platform.ts registers only when isLoomDev() (card
// 2179a923) — so this table models the DEV-MODE (superset) surface. A non-dev Lead's real surface omits
// it; per the known-gaps rationale above (card 5338a86a) this lint errs toward NOT warning, so the gap
// only ever suppresses a correct warning on a non-dev install, never manufactures a false one.
export const PLATFORM_TOOLS: readonly string[] = [
  "agent_clone", "agent_clone_batch", "agent_create", "agent_delete", "agent_get", "agent_prompt_search",
  "agent_update", "daemon_restart", "end_me", "events_search", "gate_queue", "git_checkout", "git_commit",
  "git_create_branch", "git_push", "host_create", "host_doctor", "host_job_define", "host_job_list", "host_job_remove", "host_list", "host_probe_key", "host_remove", "host_update", "idle_report", "list_all_agents", "list_all_profiles",
  "list_all_projects", "list_all_schedules", "list_all_sessions", "list_all_tasks", "mainline_readopt",
  "platform_config_get", "profile_assign", "profile_create", "profile_delete",
  "profile_get", "profile_update", "project_archive", "project_configure", "project_create",
  "project_get", "project_init", "project_memory_search", "project_task_create", "project_task_get", "project_task_update",
  "project_host_configure", "project_update", "question_amend", "question_ask", "question_cancel", "question_pull", "question_resolve",
  "recycle_me", "resume_doc_check", "schedule_create", "schedule_delete", "schedule_get", "schedule_update",
  "session_adopt_orphaned_workers", "session_message", "session_reap", "session_release_modal_hold", "session_spawn", "session_stop", "session_transcript", "skill_edit",
  "skill_list", "skill_write", "template_apply", "template_list", "vault_write",
];

export const SETUP_TOOLS: readonly string[] = [
  "agent_create", "agent_get", "agent_update", "end_me", "list_all_agents", "list_all_projects",
  "list_all_sessions", "profile_assign", "profile_create", "profile_get", "profile_update",
  "project_archive", "project_configure", "project_create", "project_get", "project_init",
  "project_update", "session_spawn", "skill_list", "skill_write", "template_apply", "template_list",
];

export const AUDIT_TOOLS: readonly string[] = [
  "audit_file_finding", "end_me", "list_sessions", "preset_suggestion_suggest", "repo_glob",
  "repo_grep", "repo_read_file", "requests_list", "transcript_read",
];

export const USER_AUDIT_TOOLS: readonly string[] = [
  "agent_prompt_read", "audit_handoff", "audit_suggest_improvement", "end_me", "list_sessions",
  "preset_suggestion_suggest", "repo_glob", "repo_grep", "repo_read_file", "skill_list",
  "skill_read", "transcript_read",
];

export const RUN_TOOLS: readonly string[] = ["submit_result"];

// loom-orchestration: ONE router, THREE very different per-role surfaces (see orchestration.ts).
// ORCH_MANAGER_TOOLS includes daemon_restart, which mcp/orchestration.ts registers only when
// isSupervised() (card 81331b0e) — so this table models the SUPERVISED (superset) surface. An
// unsupervised manager's real surface omits it; per the known-gaps rationale above (card 5338a86a) this
// lint errs toward NOT warning, so the gap only ever suppresses a correct warning on an unsupervised
// install, never manufactures a false one.
export const ORCH_MANAGER_TOOLS: readonly string[] = [
  "agent_assign_profile", "agent_delete", "agent_get", "agent_list", "agent_update",
  "board_column_create", "board_column_delete", "board_column_rename", "checklist_answer", "daemon_restart", "end_me",
  "escalation_status", "events_search", "gate_cancel", "gate_history", "gate_intent_declare", "gate_intent_withdraw",
  "gate_queue", "gate_status", "idle_report", "inbox_pull", "merge_batch", "my_context",
  "peer_list", "peer_message", "peer_message_status", "platform_escalate", "profile_delete", "project_archive", "mainline_readopt", "project_checkout_branch", "project_update", "question_amend", "question_ask",
  "question_cancel", "question_pull", "question_resolve", "recycle_me", "recycle_reattempt", "requests_list",
  "resume_doc_check", "schedule_create", "schedule_get", "schedule_list", "schedule_update", "served_status", "worker_flush", "worker_list", "worker_merge",
  "worker_merge_confirm", "worker_message", "worker_reap", "worker_recycle", "worker_redirect",
  "worker_park", "worker_relink", "worker_release_modal_hold", "worker_report_get", "worker_restamp_cut_base", "worker_resume", "worker_revive", "worker_set_mode", "worker_spawn", "worker_status", "worker_stop",
  "worker_transcript", "worker_unpark",
];
// The worker's tested depth-1 surface (orchestration.ts's own comment: "EXACTLY { directive_status,
// gate_cancel, gate_queue, gate_status, my_context, run_gate, worker_report }" — pinned by hermetic tests
// there. `gate_queue`, card d04f9c76, is read-only and project-scoped the SAME way gate_status is — see
// registerGateQueue's doc. `directive_status`, card 35c96aa6, is the worker-facing read-only complement to
// the manager-facing staleDirectiveProjection — see resolveDirectiveOutcome's doc. `gate_cancel`, card
// a0d912f5, is a WRITE but scoped to cancelling only the caller's OWN run_gate self-check — see
// SessionService.cancelGateOp's `params.scope`/`GateCancelScope` doc).
export const ORCH_WORKER_TOOLS: readonly string[] = ["directive_status", "gate_cancel", "gate_queue", "gate_status", "job_cancel", "job_list", "job_result", "job_run", "my_context", "park_me", "run_gate", "worker_report"];
export const ORCH_ASSISTANT_TOOLS: readonly string[] = ["my_context", "notify_lead"];

// loom-tasks: universal across every role except assistant (which loses the four write tools — card
// 0d4bc3f0's tasks_defer_item/tasks_defer_item_ack register in the SAME session?.role!=="assistant"
// block as tasks_create/tasks_update in mcp/server.ts, so they share that role's exact carve-out).
export const TASKS_UNIVERSAL_TOOLS: readonly string[] = [
  "decisions_for", "memory_forget", "memory_history", "memory_list", "memory_read", "memory_write", "task_request_get",
  "task_requests_list", "tasks_create", "tasks_defer_item", "tasks_defer_item_ack", "tasks_get",
  "tasks_list", "tasks_update", "wake_cancel", "wake_list", "wake_me",
];
export const TASKS_ASSISTANT_EXCLUDED_TOOLS: readonly string[] = ["tasks_create", "tasks_defer_item", "tasks_defer_item_ack", "tasks_update"];
// Conditional on the resolved profile, not the role — see resolveKnownToolSurface.
export const TASKS_VAULT_WRITE_TOOL = "vault_write";
export const TASKS_AUTHENTICATED_REQUEST_TOOL = "authenticated_request";
// Registered only for a session whose granted connections include a USABLE ssh one (mcp/server.ts gates it
// on resolveUsableSshConnections); the lint uses that same predicate via ToolSurfaceProfile.usableSsh.
// It reads the agent's CURRENT grants while a live session reads its spawn-pinned grants — a known non-goal.
export const TASKS_SSH_EXEC_TOOL = "ssh_exec";

// Companion-gated (live `companionSessionIds` binding, reachable from manager OR worker OR
// assistant — unresolvable from role alone). Approximated as always-allowed for the three
// orchestration-mounted roles; see the module doc's approximation-gap note.
export const COMPANION_APPROX_ALLOW: readonly string[] = [
  "chat_reply", "skill_author", "skill_remove", "board_create", "board_update",
];

// Capability-provided bare tool names resolvable from a profile flag (document conversion mounts
// ONE named tool; browser-testing mounts a whole external server whose tool names aren't statically
// known here — see the module doc's accepted gap).
export const DOCUMENT_CONVERSION_TOOL = "convert_to_markdown";

const ORCHESTRATION_ROLES: ReadonlySet<SessionRole> = new Set(["manager", "worker", "assistant"] as SessionRole[]);

/** The full universe of known Loom bare tool names — used to recognize a candidate token as a REAL
 *  tool reference before checking it against a resolved surface (never flags an arbitrary word). */
export const ALL_KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...PLATFORM_TOOLS, ...SETUP_TOOLS, ...AUDIT_TOOLS, ...USER_AUDIT_TOOLS,
  ...RUN_TOOLS, ...ORCH_MANAGER_TOOLS, ...ORCH_WORKER_TOOLS, ...ORCH_ASSISTANT_TOOLS,
  ...TASKS_UNIVERSAL_TOOLS, ...COMPANION_APPROX_ALLOW,
  TASKS_VAULT_WRITE_TOOL, TASKS_AUTHENTICATED_REQUEST_TOOL, TASKS_SSH_EXEC_TOOL, DOCUMENT_CONVERSION_TOOL,
]);

/** The loom-mail server's tools (card dd0f334b) — pinned equal to mcp/mail.ts's MAIL_TOOL_NAMES by test/mail-surface.mjs. */
const MAIL_TOOLS = ["mail_list_folders", "mail_list", "mail_search", "mail_read"] as const;
/** The send-side tools (card 20eee6b2): `mail_save_draft` for any send grant, `mail_send` only for mode "send". */
const MAIL_DRAFT_TOOL = "mail_save_draft";
const MAIL_SEND_TOOL = "mail_send";

/** The resolved-profile inputs the surface depends on — mirrors buildMcpServers' inputs (pty/host.ts)
 *  plus the two loom-tasks conditional flags (vaultWrite, connections) that live outside the
 *  registry-capabilities system. */
export interface ToolSurfaceProfile {
  role: SessionRole | null | undefined;
  browserTesting?: boolean | null;
  documentConversion?: boolean | null;
  vaultWrite?: boolean | null;
  /** Card dd0f334b: a non-empty read-only mail allowlist mounts the loom-mail server (4 read-only tools). */
  mailAccess?: { folders: readonly unknown[]; send?: { mode: "draft" | "send" } } | null;
  connections?: readonly string[] | null;
  /** True iff `resolveUsableSshConnections` is non-empty for these grants — gates ssh_exec. Precomputed by
   *  toolSurfaceProfileForAgentProfile (needs the db + project); absent/false = ssh_exec not on the surface. */
  usableSsh?: boolean | null;
}

/** Resolve the known bare tool names on a profile's actual surface (Layer A role→server selection
 *  folded with Layer B's per-server tool tables). Never throws — an unknown/null role just resolves
 *  to the loom-tasks-only ("plain") surface, matching buildMcpServers' own default branch. */
export function resolveKnownToolSurface(profile: ToolSurfaceProfile): Set<string> {
  const role = profile.role ?? null;
  const surface = new Set<string>();

  if (role === "run") {
    for (const t of RUN_TOOLS) surface.add(t);
    return surface; // Agent Runs R2: a `run` session mounts ONLY loom-run, not even loom-tasks.
  }

  for (const t of TASKS_UNIVERSAL_TOOLS) surface.add(t);
  if (role === "assistant") for (const t of TASKS_ASSISTANT_EXCLUDED_TOOLS) surface.delete(t);
  if (profile.vaultWrite) surface.add(TASKS_VAULT_WRITE_TOOL);
  if (profile.mailAccess && profile.mailAccess.folders.length > 0) for (const t of MAIL_TOOLS) surface.add(t);
  if (profile.mailAccess?.send) {
    surface.add(MAIL_DRAFT_TOOL);
    if (profile.mailAccess.send.mode === "send") surface.add(MAIL_SEND_TOOL);
  }
  if (profile.connections && profile.connections.length > 0) {
    surface.add(TASKS_AUTHENTICATED_REQUEST_TOOL);
  }
  if (profile.usableSsh) surface.add(TASKS_SSH_EXEC_TOOL);

  if (role === "manager") for (const t of ORCH_MANAGER_TOOLS) surface.add(t);
  else if (role === "worker") for (const t of ORCH_WORKER_TOOLS) surface.add(t);
  else if (role === "assistant") for (const t of ORCH_ASSISTANT_TOOLS) surface.add(t);
  else if (role === "platform") for (const t of PLATFORM_TOOLS) surface.add(t);
  else if (role === "auditor") for (const t of AUDIT_TOOLS) surface.add(t);
  else if (role === "workspace-auditor") for (const t of USER_AUDIT_TOOLS) surface.add(t);
  else if (role === "setup") for (const t of SETUP_TOOLS) surface.add(t);

  if (role != null && ORCHESTRATION_ROLES.has(role)) {
    for (const t of COMPANION_APPROX_ALLOW) surface.add(t);
  }
  if (profile.documentConversion) surface.add(DOCUMENT_CONVERSION_TOOL);
  // browserTesting mounts a whole external MCP server whose individual tool names aren't statically
  // known here (see module doc) — deliberately not added, so those names are never flagged either way.

  return surface;
}

/** Resolve the ToolSurfaceProfile for an agent from its assigned profile row (or the profile-less
 *  "plain" default — role:null, matching config.ts's own profile-less resolution). `connections` is
 *  the AGENT's own grant only (card afe1bc90: a profile no longer carries one) — computed via the SAME
 *  `resolveProfile` the real spawn path uses, so this lint can never drift from what a session would
 *  actually resolve; `agentConnections` is passed in separately since this function only has the
 *  profileId, not the agent row. */
export function toolSurfaceProfileForAgentProfile(
  db: Db,
  profileId: string | null | undefined,
  agentConnections?: readonly string[] | null,
  projectId?: string | null,
): ToolSurfaceProfile {
  const agentLike = { startupPrompt: null, connections: agentConnections ? [...agentConnections] : agentConnections };
  const withSsh = (p: ToolSurfaceProfile): ToolSurfaceProfile => ({
    ...p,
    usableSsh: resolveUsableSshConnections(db, p.connections ? [...p.connections] : [], projectId).length > 0,
  });
  if (!profileId) return withSsh({ role: null, connections: resolveProfile(agentLike, null).connections });
  const profile = db.getProfile(profileId);
  if (!profile) return withSsh({ role: null, connections: resolveProfile(agentLike, null).connections });
  return withSsh({
    role: profile.role ?? null,
    browserTesting: profile.browserTesting,
    documentConversion: profile.documentConversion,
    vaultWrite: profile.vaultWrite,
    mailAccess: profile.mailAccess,
    connections: resolveProfile(agentLike, profile).connections,
  });
}

const MCP_TOKEN_RE = /\bmcp__([\w-]+)\b/g;
const BARE_TOKEN_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;

/**
 * Scan `startupPrompt` for tool references NOT on the resolved profile's tool surface. Returns the
 * (sorted, deduped) list of offending bare tool names, or [] if the prompt is clean / empty. Never
 * throws — a warning-only check must never block an agent create/update.
 */
export function lintStartupPromptToolSurface(startupPrompt: string | null | undefined, profile: ToolSurfaceProfile): string[] {
  if (!startupPrompt) return [];
  const surface = resolveKnownToolSurface(profile);
  const offending = new Set<string>();

  for (const m of startupPrompt.matchAll(MCP_TOKEN_RE)) {
    const blob = m[1]; // e.g. "loom-platform__vault_write", or just "playwright" (server-only mention)
    if (!blob) continue;
    const parts = blob.split("__");
    if (parts.length < 2) continue;
    const tool = parts[parts.length - 1] ?? "";
    if (tool && ALL_KNOWN_TOOL_NAMES.has(tool) && !surface.has(tool)) offending.add(tool);
  }
  for (const m of startupPrompt.matchAll(BARE_TOKEN_RE)) {
    const tool = m[0];
    if (ALL_KNOWN_TOOL_NAMES.has(tool) && !surface.has(tool)) offending.add(tool);
  }

  return [...offending].sort();
}

/** Render the offending-tool list as a human-readable warning string, or null if there's nothing to warn about. */
export function toolSurfaceWarning(offendingTools: readonly string[]): string | null {
  if (offendingTools.length === 0) return null;
  const list = offendingTools.join(", ");
  return `startupPrompt names tool(s) not on this agent's resolved role surface: ${list}. Double-check the role/profile actually has access, or the agent will burn failed lookups at runtime.`;
}

/** Convenience for an agent_create-shaped write: lint the prompt against the (about-to-be-assigned)
 *  profileId. Never throws. */
export function agentCreatePromptWarning(db: Db, args: { startupPrompt?: string | null; profileId?: string | null; connections?: readonly string[] | null; projectId?: string | null }): string | null {
  const profile = toolSurfaceProfileForAgentProfile(db, args.profileId, args.connections, args.projectId);
  return toolSurfaceWarning(lintStartupPromptToolSurface(args.startupPrompt, profile));
}

/** Convenience for an agent_update-shaped PATCH: lint the EFFECTIVE prompt/profile/connections (the
 *  patch's value where present, else the existing agent's) — a patch that touches only `name`, say,
 *  still gets checked against the agent's unchanged startupPrompt/profile/connections. Never throws. */
export function agentUpdatePromptWarning(
  db: Db,
  existing: { startupPrompt: string; profileId: string | null; connections?: readonly string[] | null; projectId?: string | null },
  patch: { startupPrompt?: string; profileId?: string | null; connections?: readonly string[] | null },
): string | null {
  const effectivePrompt = patch.startupPrompt !== undefined ? patch.startupPrompt : existing.startupPrompt;
  const effectiveProfileId = patch.profileId !== undefined ? patch.profileId : existing.profileId;
  const effectiveConnections = patch.connections !== undefined ? patch.connections : existing.connections;
  const profile = toolSurfaceProfileForAgentProfile(db, effectiveProfileId, effectiveConnections, existing.projectId);
  return toolSurfaceWarning(lintStartupPromptToolSurface(effectivePrompt, profile));
}

// Card 0050a17e removed the spawn-budget warning that used to live here (spawnBudgetWarning /
// spawnFixedOverheadChars, cards abcf0eba part (b) / 08723d94): it warned an agent author that their
// base brief was consuming a large share of the Windows command-line budget. That risk is now
// structurally gone for EVERY agent, at ANY brief size — a startupPrompt never rides argv any more (see
// buildSpawnArgs' own doc in pty/host.ts); it's delivered post-ready via submit() instead. Keeping the
// warning "just in case" would mean advising authors to trim briefs against a ceiling that no longer
// applies to that text — the same false-authority trap as an obsolete comment, just user-facing instead
// of source-only. `preflightWindowsCommandLine` (pty/host.ts) still exists as the real, exact,
// real-spawn-time check for whatever DOES still ride argv (settings path / MCP config / disallowed-tools
// list); there is no early-warning cousin for it here because none of those grow with an agent's prompt
// text the way the old budget estimate assumed.
