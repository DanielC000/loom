// Core Loom entities. Loom owns four primitives: Project, Agent, Session, Task.
// (Skill loading is delegated to the Claude CLI — Loom builds no skill machinery.)
import type { ProjectConfigOverride } from "./config.js";

export type ProjectId = string;
export type AgentId = string;
export type SessionId = string; // Loom's own id
export type TaskId = string;
export type ProfileId = string;
export type ApiKeyId = string;
export type RunId = string;

/**
 * One WRITABLE repo in a project's multi-repo registry (multi-repo epic 49136451, phase 1) — the
 * writable counterpart to `referenceRepos` (which stays read-only). `key` is a stable, human-chosen
 * slug a `Task.repoKey` targets; `"primary"` is RESERVED (it always means `repoPath`, never a
 * registry entry). `path` is an absolute, existing-git-repo host path, validated by
 * `projects/repos.ts`'s `validateRepoRegistry` — same trust class as `repoPath`. `gateCommand` is
 * this repo's OWN build/test gate, not inherited from the project-level `orchestration.gateCommand`;
 * omitted surfaces as `gateCommand: undefined`, which gets the same "unverified: no gateCommand"
 * merge warning a gateless project gets today. `noGateByDesign` is the per-entry no-build-gate
 * declaration, HUMAN-only like the rest of this interface.
 *
 * @decision 22629cb2 — `noGateByDesign` composes with `Project.noGateByDesign` by OR, never by
 *  layering/inheritance; clearing one flag never re-enables a warning the other still suppresses.
 */
export interface RepoRegistryEntry {
  key: string;
  path: string;
  gateCommand?: string;
  noGateByDesign?: boolean;
  /**
   * Card bd9a483b: this repo's OWN `ungatedLandingCheckCommand` safety-net check — mirrors `gateCommand`
   * immediately above EXACTLY: not inherited from the project-level `orchestration.ungatedLandingCheckCommand`
   * (that project-level value applies ONLY to the primary repo, via `resolveRepoByKey`'s own `"primary"`
   * branch); a repo with no value of its own here runs no check at all, same "deliberately NOT falling
   * back" posture `gateCommand`'s own doc states. Omitted surfaces as `undefined` via {@link ResolvedRepo}.
   */
  ungatedLandingCheckCommand?: string;
  /** This repo's OWN `orchestration.reviewWorktreeExclude`; never inherited from the project-level one. */
  reviewWorktreeExclude?: string[];
}

/** A project's two bindings + its config override blob. */
export interface Project {
  id: ProjectId;
  name: string;
  repoPath: string;   // cwd for spawned sessions; source of project-local .claude/skills
  vaultPath: string;  // Obsidian docs folder (auto-committed)
  /**
   * Is this project VAULT-ONLY (no separate code repo) — an explicit FACT set once at creation, never
   * re-derived.
   *
   * @decision b98957e9 — never reintroduce `repoPath === vaultPath && !isGitRepo(repoPath)` as a
   * vault-only test: it misclassifies the instant VaultVersioner git-inits the vault folder, and it
   * misclassifies a vault-only folder nested inside another git repo from day one.
   */
  vaultOnly: boolean;
  /**
   * Additional repos a manager + its workers may READ but never own — never a cwd, worktree base,
   * or gate target (repoPath stays the one primary repo for all of that). Absolute host paths.
   * Additive; legacy rows backfill to []. Read by prompt injection (worker-prompt.ts/manager-prompt.ts)
   * and the REST reference-repo git-log view (gateway/server.ts) — NOT "data model only" (that claim
   * was stale from before those phases landed).
   */
  referenceRepos: string[];
  /**
   * N additional WRITABLE repos (multi-repo epic 49136451, phase 1) — `repoPath` stays the ONE
   * primary repo (default target, manager cwd, skills source); a `Task.repoKey` optionally targets
   * one of these instead. See {@link RepoRegistryEntry}. Additive; legacy rows backfill to [].
   * HUMAN-ONLY trust boundary — same class as `repoPath`/`gateCommand` (each entry carries its own
   * `gateCommand`, i.e. host-RCE): settable via the REST create/PATCH `/api/projects` paths and
   * `project_init` ONLY. Every agent-facing write surface (loom-setup, the elevated loom-platform
   * Lead surface) must never declare this key — an agent-passed value is stripped, exactly like
   * `referenceRepos`/`noGateByDesign`/`denyGlobs`.
   */
  repos: RepoRegistryEntry[];
  /** Per-project config overrides; merged over platform defaults. */
  config: ProjectConfigOverride;
  createdAt: string;
  archivedAt: string | null;
  /**
   * Reserved/system project: a Loom-internal project (the seeded "Loom Platform" home for the
   * Platform Lead/Auditor agents) that is HIDDEN from the normal project picker (`db.listProjects`)
   * but still addressable + visible to admin surfaces (Mission Control, the future Platform UI).
   * false on every ordinary user project; only the boot-seeded platform home is true. Additive —
   * legacy rows backfill to false (0).
   */
  reserved: boolean;
  /**
   * Deliberate no-build-gate declaration (card 58b0bb60): when true, the per-merge "unverified: no
   * gateCommand is configured" warning (worker_merge_confirm / confirmWorkerMerge) is SUPPRESSED for
   * this project — a vault/markdown/knowledge project has no buildable code, so that warning is pure
   * noise, not a signal of a missing gate worth asking the owner about. An UNFLAGGED gateless project
   * still warns on every merge (a genuinely missing gate stays surfaced) — this flag opts OUT of the
   * warning, it does not touch gate execution: a project WITH a `gateCommand` configured is unaffected
   * either way (the gate still runs; this flag only silences the no-gate warning path). Default false
   * and fully additive — legacy rows backfill to false (0), byte-identical to today. HUMAN-set only
   * (the REST project create/update surface) — same trust posture as `gateCommand`/`repoPath`: it
   * silences a merge-integrity signal, so no agent MCP tool (setup or the elevated Platform Lead) may
   * set it; those surfaces simply don't declare the field, so an agent-passed value is stripped.
   */
  noGateByDesign: boolean;
  /**
   * Glob patterns (matched against a POSIX, repo-relative path) that flag a WARNING — never a hard
   * block — at `worker_merge` review time when the branch diff ADDS a file under one of them (card
   * d5d3bdc9). Default `["mockups/**"]`: mockup deliverables (HTML/PNG/README) belong in the Obsidian
   * vault, not the code repo, and workers have repeatedly committed them here by accident, caught only
   * as a merge-gate diffstat surprise on a repo that's PUBLIC. An empty array opts a project OUT
   * entirely. Additive; legacy rows backfill to the same default (not `[]`) so the warning applies
   * out of the box. HUMAN-set only via the REST create/update paths — same trust posture as
   * `repoPath`/`referenceRepos`/`noGateByDesign`: no agent MCP tool ever declares this key.
   */
  denyGlobs: string[];
}

/**
 * An **Agent** — the seat + brief inside a project: identity, project-specifics, and the startup
 * prompt injected as the first input of a NEW session. Per-project, many, edited often. An Agent
 * RUNS UNDER a Profile (the reusable rig); the Profile supplies role/model/allow/skills/icon while
 * the injected prompt always comes from the Agent.
 */
export interface Agent {
  id: AgentId;
  projectId: ProjectId;
  name: string;
  /** Injected as the first input ONLY when starting a new session (never on resume). */
  startupPrompt: string;
  position: number;
  /**
   * Optional Profile this agent runs under — the reusable, platform-level "rig" (role + model +
   * allow-delta + skill-subset + icon). Nullable + additive: null = a plain agent, which
   * `resolveProfile` maps to EXACTLY today's behavior. When set, the profile supplies
   * role/allow/skills/model/icon; the injected prompt ALWAYS comes from the agent (a profile no
   * longer carries a prompt — its `description` is a UI-only blurb).
   */
  profileId: ProfileId | null;
  /**
   * Agent Runs R1: marks this agent as *API-exposable* — only an `endpoint=true` agent may be put
   * on a project API key's allowlist (the Agent Runs run-invocation surface, R2+). Default **false**
   * and FULLY ADDITIVE: the flag changes NO spawn behavior in R1 (a session in an endpoint agent
   * spawns byte-identically to one in a non-endpoint agent) — it only gates allowlist eligibility +
   * which agents the future run API may invoke. HUMAN-set only (the agent-edit REST surface); NO
   * agent MCP tool can flip it (same trust-boundary posture as profile role / gateCommand). Legacy
   * rows backfill to false (0). See `[[Agent Runs]]`.
   */
  endpoint: boolean;
  /**
   * Agent Runs R1: an OPTIONAL JSON I/O schema blob describing the agent's expected input/output for
   * runs (advisory in R1 — nothing reads it yet; R2's `submit_result` validates against a
   * caller-supplied-per-call schema, not this one). Nullable + additive (null on every existing /
   * non-endpoint agent). Stored verbatim as a JSON value.
   */
  ioSchema: unknown | null;
  /**
   * Agent-tooling epic (card caca806c): THE canonical home for an authenticated-egress connection-id
   * allowlist — moved here from `Profile.connections` because a Profile is a shared, cross-project rig
   * (one profile can bind dozens of agents) while a Connection is already PROJECT-scoped; a profile-level
   * grant either reached every agent on a shared rig or forced a project-specific profile fork. Default
   * OFF (absent/empty — NOT "all", same secure-default direction the field had on the profile). Resolved
   * at spawn by `resolveProfile` (alongside the profile's credential-free fields) and pinned onto the
   * session row exactly like the profile-sourced version was. HUMAN-set only: the agent-edit REST surface
   * (`POST /api/agents/:id`) is the ONLY write path — no MCP tool (`agent_create`/`agent_update` on any
   * router) ever declares this key, so an agent-facing payload naming it is rejected before it reaches
   * `agents/validate.ts`. NEVER copied by clone (`createAgentCore`'s literal omits it, mirroring
   * `endpoint`/`ioSchema`) — a clone into another project would either be dead or a silently widened
   * grant.
   */
  connections?: string[];
  /**
   * Agent-tooling epic (card caca806c): THE canonical home for registry-capability grants — moved here
   * WHOLESALE from `Profile.capabilities` (no profile/agent split within one grant). Same reasoning,
   * trust posture, and clone-exclusion as `connections` above.
   */
  capabilities?: CapabilityGrant[];
  /**
   * Remote Control for this agent's sessions; wins over the project's setting unless `inherit`. Absent means
   * `inherit`.
   *
   * @decision 64cba82c — HUMAN-only: the agent-edit REST is the only write path. A clone carries only `off`.
   */
  remoteControl?: RemoteControlSetting;
}

/**
 * The owner's own "Restricted tools" choice for a Companion; no choice (null) follows the profile. 'ask' is
 * set once by the database upgrade where it could not tell, and holds OFF until the owner answers.
 */
export type RestrictedChoice = "on" | "off" | "ask";

/** GET/PUT `/api/companion/restricted-tools/:sessionId`. */
export interface CompanionRestrictedTools {
  sessionId: string;
  /** What the session row holds. A start applies it, but with no choice a re-pin first takes the profile's flag. */
  restrictedTools: boolean;
  choice: RestrictedChoice | null;
  /** When the owner chose; null for no choice and for one carried over by the upgrade. */
  choiceAt: string | null;
  /** The current profile's flag; null when the agent has no profile, or its profile is gone. */
  profileRestrictedTools: boolean | null;
  /** The agent names a profile that was deleted. A re-pin then keeps what the row holds. */
  profileMissing: boolean;
  /** The row is pinned to codex, which cannot be restricted. Its next start is on claude, without a re-pin,
   *  and restricted when the row or the effective value says so. */
  codex: boolean;
}

/** The tri-state Remote Control setting at the project and agent levels. */
export type RemoteControlSetting = "inherit" | "on" | "off";
/** What a session pins at spawn: an explicit value, or `null` = write nothing. */
export type RemoteControlPin = "on" | "off" | null;

/** The read behind the settings UI: what a project sets, which of its agents override it, and the user setting. */
export interface ProjectRemoteControlView {
  project: RemoteControlSetting;
  /** Only the agents whose own setting is not `inherit`. */
  agentOverrides: Array<{ agentId: string; agentName: string; setting: "on" | "off" }>;
  /** `remoteControlAtStartup` in the user-level Claude settings file; `unknown` = that file does not say. */
  userSetting: "on" | "off" | "unknown";
}

/** An agent enriched with its project name — for a global "Project / Agent" label map (god-eye pickers). */
export interface AgentListItem extends Agent {
  projectName: string;
}

/**
 * A stale self-orientation reference the project-rename/repoPath-change lint (card 0597e092) found in
 * one agent's `startupPrompt` — it still names the OLD project name and/or an OLD path after a rename.
 * WARN-only: the lint never edits the prompt (least surprise; a content fix is a deliberate human/Lead
 * decision, not a mechanical rewrite). `staleFields` names which of the CHANGED fields on this write the
 * prompt still references — a prompt can be stale on more than one at once (e.g. both `name` and
 * `repoPath` changed in the same edit).
 */
export interface StalePromptWarning {
  agentId: AgentId;
  agentName: string;
  staleFields: Array<"name" | "repoPath" | "vaultPath">;
}

/**
 * A **Profile** — a reusable, platform-level (cross-project) "rig": the role, model, permission
 * delta, skill-subset, and icon a session adopts. Agents reference one via `profileId`, and
 * `resolveProfile` (sibling of `resolveConfig`) resolves agent + profile into the effective spawn
 * shape. An agent with NO profile resolves to today's plain behavior, so this is fully additive.
 * Platform-level on purpose (like skills + config defaults): a small reusable set, rarely changing,
 * reused across projects rather than re-typed per project. A Profile carries NO injected prompt —
 * `description` is a human-facing blurb shown in the Profiles UI, never injected into a session.
 */
export interface Profile {
  id: ProfileId;
  name: string;
  /** Orchestration role conferred; null = a plain (non-orchestration) session — today's default. */
  role: SessionRole | null;
  /** Human-facing blurb shown in the Profiles UI (what this rig is for). NEVER injected into a
   *  session — the injected startup prompt always comes from the Agent. */
  description: string;
  /** Permission allowlist delta layered onto the resolved config's allow (e.g. extra Bash globs). */
  allowDelta: string[];
  /** Skill-name subset to deliver; null = deliver all (today's behavior). */
  skills: string[] | null;
  /** Model id to spawn with (e.g. "claude-opus-4-8"); null = engine default (no --model emitted). */
  model: string | null;
  /** UI icon (emoji or name); null = none. */
  icon: string | null;
  /**
   * Opt-in browser-automation capability: when true, a session under this rig is spawned with its
   * OWN per-session stdio Playwright MCP (`@playwright/mcp`) so the agent can drive a headless
   * browser. Default OFF (absent/false) and fully additive — a rig without it spawns byte-identically
   * to today. HUMAN-set only (Profiles UI / REST), like role/allow: NEVER exposed via an agent MCP
   * tool (a browser is a navigate-anywhere capability — same capability-gating posture as gateCommand).
   */
  browserTesting?: boolean;
  /**
   * Opt-in document-conversion capability: when true, a session under this rig is spawned with its
   * OWN per-session stdio markitdown MCP (`markitdown-mcp`) so the agent can convert files
   * (PDF/Office/images/HTML/…) to Markdown to save tokens. Default OFF (absent/false) and fully
   * additive — a rig without it spawns byte-identically to today. HUMAN-set only (Profiles UI / REST),
   * like role/allow/browserTesting: NEVER exposed via an agent MCP tool (it launches a host process —
   * same capability-gating posture as browserTesting/gateCommand).
   */
  documentConversion?: boolean;
  /**
   * Opt-in RESTRICTED-tools capability (blast-radius control for a chat-reachable Companion): when true, a
   * session under this rig is spawned with a curated, HARDCODED set of dangerous NATIVE tools (the list is
   * `RESTRICTED_NATIVE_TOOLS` in the daemon's `pty/host.ts`) REMOVED from the model's tool list
   * (appended to `--disallowedTools`, unioned with the role's human-prompt disallow). SUBTRACTIVE — unlike
   * browserTesting/documentConversion it confers no capability, it withdraws one. Default OFF (absent/false)
   * and fully additive — a rig without it spawns byte-identically to today (the disallow list is exactly the
   * role's human-prompt tools). Least-privilege by construction: the tool set is fixed, never agent- or
   * free-form-configurable; the human WIDENS deliberately by turning the flag OFF. The counterweight to
   * a companion driven by untrusted inbound chat (a prompt-injection vector).
   *
   * @decision 8c27ae8e — agent-writable BY DESIGN, unlike browserTesting: it only RESTRICTS a rig's
   * tool surface rather than granting a new one, so it stays settable via the Setup Assistant's/Platform
   * Lead's own profile-writing MCP tools (NOT in `AGENT_FORBIDDEN_PROFILE_KEYS`, profiles/validate.ts).
   */
  restrictedTools?: boolean;
  /**
   * Opt-in "no-commit role" declaration: when true, a worker under this rig is a READ-ONLY / no-commit
   * worker (e.g. a Code Reviewer) whose CORRECT contract is to produce NO commit (`filesChanged:0`).
   * Default OFF (absent/false) and fully additive — a rig without it behaves byte-identically to today.
   * Unlike browserTesting/documentConversion this confers NO spawn-time host capability (no MCP is
   * injected); it is a pure LIFECYCLE flag the worker_report path keys off: a no-commit worker that
   * reports done with 0 commits ahead of base is AUTO-RETIRED (its concurrency slot freed without a
   * manual worker_stop — a read-only worker has no merge step to free it), and the "forgot to commit"
   * guard is SUPPRESSED for it. A NORMAL (noCommit-false) 0-commit worker still gets the warning and is
   * NEVER auto-retired (the forgot-to-commit safety net stays intact).
   *
   * @decision 8c27ae8e — agent-writable BY DESIGN, unlike browserTesting: it only declares a
   * lifecycle contract rather than granting a capability, so it stays settable via the Setup Assistant's/
   * Platform Lead's own profile-writing MCP tools (NOT in `AGENT_FORBIDDEN_PROFILE_KEYS`).
   */
  noCommit?: boolean;
  // Card afe1bc90: `connections`/`capabilities` are NOT profile fields any more — credential grants live
  // on the AGENT row only (`Agent.connections`/`Agent.capabilities`). The profiles.* columns are dormant.
  // The legacy `browserTesting`/`documentConversion` booleans above still bridge to the two reserved
  // builtin capability slugs (see `resolveProfileCapabilities` in `config.ts`).
  /**
   * Opt-in confined vault-write capability: when true, a session under this rig may call the
   * `vault_write` tool (loom-tasks MCP) to write (create/overwrite) a UTF-8 text note under ITS OWN
   * project's vault root. Default OFF (absent/false) and fully additive; write-only (no delete).
   *
   * @decision be8be211 — HUMAN-only, same trust posture as `connections`/`capabilities`; never settable
   *  via any agent-facing profile-writing MCP tool (Setup Assistant/Platform Lead included).
   *  Write-only by design — no delete path.
   */
  vaultWrite?: boolean;
  /**
   * The human-chosen read-only Thunderbird folder allowlist (`loom-mail` MCP, card `dd0f334b`). HUMAN-set
   * only (Profiles UI/REST), never an agent MCP tool — it is in `AGENT_FORBIDDEN_PROFILE_KEYS`. Absent/null/
   * empty ⇒ no mail surface and a byte-identical spawn. Not valid with `harness:"codex"` (v1).
   */
  mailAccess?: MailAccess | null;
  /**
   * Opt-in CLI-harness selection (multi-harness epic `df1f94b0`, Phase 1, card `353f6dc4`): which
   * vendor CLI a session under this rig spawns as. Default absent = `"claude"` (today's only harness,
   * byte-identical spawn) — fully additive. Lives HERE on the Profile, same tier as `model` (the `Agent`
   * interface carries neither field — both are reached only via `agent.profileId`). Phase 2 (card
   * `5a8236b1`) considered and deliberately did NOT add a rival agent-level override: `harness` is
   * human-REST/UI-only either way, so a second surface for one setting bought little. HUMAN-set only
   * (Profiles UI / REST), like role/browserTesting: selecting which BINARY gets spawned is the same
   * trust class as `gateCommand` — NEVER exposed via an agent MCP tool.
   */
  harness?: "claude" | "codex";
  /**
   * Opt-in custom model-provider endpoint for the codex harness (card `2ef54430`). Absent = codex's own
   * configured default provider, byte-identical spawn. Only meaningful with `harness:"codex"` (a save with
   * any other harness is refused). HUMAN-set only (Profiles UI / REST): it is a SPEND surface (it bills the
   * key stored in the referenced Connection) — NEVER exposed via an agent MCP tool; it is in
   * `AGENT_FORBIDDEN_PROFILE_KEYS`. The key itself is never on the Profile: `connectionId` names a stored
   * Connection whose secret is delivered to the codex child's env only. See {@link CodexProvider}.
   */
  codexProvider?: CodexProvider | null;
}

/**
 * A codex model-provider selection (card `2ef54430`). Two shapes, told apart by `id`:
 *  - a codex BUILT-IN id (`ollama` / `lmstudio`): no `baseUrl`, no `connectionId` (local, keyless);
 *  - a CUSTOM id: `baseUrl` (https, or http to loopback) + `connectionId` (an api-key/bearer Connection whose
 *    host equals the baseUrl host) are both required.
 * Validated by `profiles/validate.ts` › `codexProviderError`; never a plaintext key.
 */
export interface CodexProvider {
  id: string;
  baseUrl?: string;
  connectionId?: string;
}

/**
 * One folder a human selected for the read-only Thunderbird mail capability (`Profile.mailAccess`).
 * `account` is the stable server identity the daemon derives from the profile's prefs.js
 * (`<type>:<user>@<host>`); `path` is the `/`-separated folder path under that account. Never a file path.
 */
export interface MailFolderRef {
  account: string;
  path: string;
}

/** Per-grant send/draft limits and their defaults (card 20eee6b2). The per-connection cap is NOT a grant field. */
export const MAIL_SEND_DEFAULTS = { maxPerHour: 10, maxPerHourProfile: 30, maxRecipientsPerMail: 5 } as const;
/** Hard ceilings a human-entered grant may not exceed. */
export const MAIL_SEND_LIMITS = { maxPerHour: 100, maxPerHourProfile: 500, maxRecipientsPerMail: 20, addresses: 100, domains: 100 } as const;
/** Rolling-hour ceiling across EVERY profile and session sending through one mail connection (a platform constant, not a grant field). */
export const MAIL_CONNECTION_MAX_PER_HOUR = 30;

/**
 * The human-granted right to SEND (or only save drafts) from ONE mail Connection (card 20eee6b2). It is part
 * of `MailAccess` so it is pinned on the session row exactly like the read grant, and a Profile edit narrows
 * it live and never widens it. `recipients` is checked on NORMALISED addresses; `anyRecipient` must be an
 * explicit `true` — an empty `recipients` never means "anyone".
 */
export interface MailSendGrant {
  connectionId: string;
  /** "draft" saves to the Drafts folder only (the owner sends); "send" submits through SMTP. */
  mode: "draft" | "send";
  recipients: { addresses: string[]; domains: string[] };
  anyRecipient?: boolean;
  /** Rolling-hour cap of sends, per session. */
  maxPerHour: number;
  /** Rolling-hour cap of sends, across every session under the one profile. */
  maxPerHourProfile: number;
  maxRecipientsPerMail: number;
}

/** The human-chosen Thunderbird mail grant: exactly these folders are readable, and optionally one send grant. */
export interface MailAccess {
  folders: MailFolderRef[];
  /** Absent = the session may not send or draft. */
  send?: MailSendGrant;
}

/** True when the grant gives a session ANY mail surface (a readable folder or a send grant). */
export function hasMailGrant(m: { folders: readonly unknown[]; send?: unknown } | null | undefined): boolean {
  return !!m && (m.folders.length > 0 || !!m.send);
}

/**
 * One profile's grant of a registry capability (agent-tooling P4) — the catalog slug to enable, plus an
 * OPTIONAL bound P1 connection id when the capability needs a credential. See `Profile.capabilities`.
 */
export interface CapabilityGrant {
  slug: string;
  connectionId?: string;
}

/**
 * How a registry capability's MCP server is provisioned (agent-tooling P4). v1 shipped three kinds;
 * `command` followed as a focused follow-on (owner-approved: owner-typed-therefore-trusted, the same
 * trust model as `gateCommand` — trust is about who-can-set, not sandboxing what's set):
 *  - `node-package`  — resolved via `require.resolve` of an already-installed daemon dependency, mirroring
 *                      the Playwright MCP (a bin script sitting beside `package.json`, not in its exports map).
 *  - `python-venv`   — resolved via the shared Loom-managed Python venv (`ensurePythonPackageAsync`),
 *                      mirroring the markitdown MCP — the one kind an owner can realistically point at a
 *                      genuinely NEW capability (any PyPI-published MCP server) without a daemon code change.
 *  - `bundled`       — ships inside Loom's own assets, no install/resolve step.
 *  - `command`       — an owner-typed arbitrary executable + args, resolved to an ABSOLUTE path at
 *                      catalog-save time (`resolveExecutable`); a host process the owner explicitly typed in.
 *  - `github-binary` — a Loom-managed, checksum-verified Go binary downloaded to
 *                      `<LOOM_HOME>/bin/github-mcp-server/<version>/`, mirroring `python-venv`'s
 *                      fs.existsSync-fast-path + background-provision pattern. SEED-ONLY (not owner-typeable
 *                      via `validateCapabilityDefInput`) — today just the bundled "github" capability.
 *  - `npm-pinned`    — a pinned npm package installed with `npm ci --ignore-scripts` (card 66ab2bc0 —
 *                      was `npm install`) against a committed lock asset that pins the WHOLE resolved
 *                      tree, into `<LOOM_HOME>/node/<package>/<version>-<lockHash>/`, mirroring
 *                      `github-binary`'s fs.existsSync-fast-path + background-provision pattern (card
 *                      e7d6e43b). SEED-ONLY (not owner-typeable via `validateCapabilityDefInput`) — the
 *                      "image-gen" capability's npx-resolved `mcp-imagenate` row is migrated onto this kind.
 */
export type CapabilityProvisionKind = "node-package" | "python-venv" | "bundled" | "command" | "github-binary" | "npm-pinned";

/**
 * REST-facing summary of one catalog capability (builtin or owner-added) — never carries the raw
 * provisioning recipe (package names / commands), which stays daemon-internal. What the Settings UI's
 * capability catalog panel and the Profile editor's capability picker read.
 */
export interface CapabilitySummary {
  /** The `capability_defs` row id — present for an owner-added row (DELETE /api/capabilities/:id
   *  target), absent for a builtin (builtins aren't rows and can't be deleted). */
  id?: string;
  slug: string;
  name: string;
  description: string;
  transport: "stdio" | "http";
  kind: CapabilityProvisionKind;
  /** Whether this capability needs a bound P1 connection to function (surfaced as a UI badge). */
  requiresConnection: boolean;
  /** Loom-shipped (catalog seed) vs owner-added via the Settings UI/REST. */
  builtin: boolean;
  /** Card fafae623: extra env KEY NAMES (never values) this capability's env-isolating launcher also
   *  forwards, beyond the fixed base allowlist — absent for a builtin (which has no `passEnv` concept),
   *  `[]` for an owner-added row that hasn't set any. HUMAN-ONLY to change (PATCH /api/capabilities/:id). */
  passEnv?: string[];
}

// --- Bundled-profile customization (the profiles analog of skill customization) -------------------
/**
 * One field's three-way view in a profile merge/diff (`mine` = the user's row, `base` = the shipped def
 * at last sync, `shipped` = Loom's current bundled def). The profile analog of a skill's conflict hunk,
 * but FIELD-level (profiles are structured, not text): each entry is one whole mergeable field's value.
 */
export interface ProfileFieldMerge {
  field: string;
  mine: unknown;
  base: unknown;
  shipped: unknown;
}
/**
 * The result of a field-level 3-way merge of a bundled profile (`mergeProfile(base, mine, shipped)`):
 * `clean` ⇔ no field where all three differ; `merged` is the auto-resolved field set (conflict fields
 * left at `mine`, pending the user's per-field choice); `conflicts` lists the fields where all three
 * differ (each a wholesale mine-vs-shipped pick). The structured-data counterpart of SkillMergeResult.
 */
export interface ProfileMergeResult {
  clean: boolean;
  merged: Partial<Profile>;
  conflicts: ProfileFieldMerge[];
}
/**
 * A profile enriched with its computed customization state — the read-model the profile list/get REST
 * returns. `bundled` = the row's name matches a shipped BUNDLED_PROFILES entry; `customized`/`updateAvailable`
 * are present ONLY for bundled-by-name profiles (computed from the three versions, NEVER persisted), exactly
 * like SkillSummary. The profile analog of SkillSummary, carrying the FULL row (profiles ARE DB entities).
 */
export interface ProfileSummary extends Profile {
  bundled: boolean;
  /** Bundled-by-name only: the row (`mine`) differs from the `base` snapshot — the user edited it. */
  customized?: boolean;
  /** Bundled-by-name only: Loom shipped a newer bundled def than the `base` snapshot — an update to adopt. */
  updateAvailable?: boolean;
}

// --- Agent Runs API keys (R1) ---------------------------------------------------------------------
/** A project API key's lifecycle status: active (auths), paused (temporarily blocked), revoked (dead). */
export type ApiKeyStatus = "active" | "paused" | "revoked";

/**
 * Per-key usage ceilings (Agent Runs R1 STORES them; R3/R4 enforce — nothing reads them in R1).
 * `null` on any field = uncapped for that dimension.
 */
export interface ApiKeyCaps {
  /** Max simultaneously-running runs this key may have in flight. */
  maxConcurrentRuns: number | null;
  /** Daily token budget across this key's runs. */
  dailyTokenCap: number | null;
  /** Daily spend budget (USD) across this key's runs. */
  dailySpendCap: number | null;
}

/**
 * A project-scoped API key (Agent Runs R1). The key SECRET is NEVER part of this shape — only a
 * salted hash lives at rest (db-internal); the plaintext token is returned exactly ONCE at creation
 * and at each rotation, never again. This is the public METADATA the human-only key-admin REST
 * surfaces (list/create/rotate/edit) — list must never leak the secret or its hash. The key binds a
 * project to an allowlist of that project's `endpoint=true` agents (R2+ run-invocation scope) plus
 * per-key caps. Human-managed only — no agent MCP tool can mint/rotate/revoke one. See `[[Agent Runs]]`.
 */
export interface ApiKey {
  id: ApiKeyId;
  projectId: ProjectId;
  /** Human label for the key (e.g. "Invest app — prod"). */
  name: string;
  /** Allowlist of endpoint-agent ids this key may invoke; every id is an `endpoint=true` agent in the project. */
  endpointAgentIds: AgentId[];
  caps: ApiKeyCaps;
  status: ApiKeyStatus;
  createdAt: string;
  /** When the secret was last rotated (null = never rotated since creation). */
  rotatedAt: string | null;
}

// --- Access-story gateway token (Phase B, card 56ffe50a) ------------------------------------------
export type GatewayTokenStatus = "active" | "paused" | "revoked";
export type GatewayTokenId = string;

/**
 * The daemon-global gateway token (access-story Phase B) — the credential that authorizes a Tier-1
 * request over a non-loopback remote bind (see gateway/trust-tier.ts). A single token is the v1
 * shape, but the store supports more than one row. Deliberately a DISTINCT kind from `ApiKey` (a
 * project-scoped Run key): a gateway token is not project-scoped, carries no endpoint-agent
 * allowlist or usage caps, and is minted with a DISTINCT `lgw_` prefix so the two credential kinds
 * can never be confused at the parse level — a Run key cannot parse as a gateway token and vice
 * versa (keys/hash.ts `parseGatewayToken`/`parseApiKey`). The SECRET is never part of this shape —
 * only a salted hash lives at rest; the plaintext is returned exactly ONCE at mint/rotate, the same
 * "hashed at rest, plaintext once" contract as `ApiKey`. Human-managed only — no agent MCP tool can
 * mint/rotate/revoke one.
 */
export interface GatewayToken {
  id: GatewayTokenId;
  /** Human label (e.g. "My laptop"). */
  name: string;
  status: GatewayTokenStatus;
  createdAt: string;
  /** When the secret was last rotated (null = never rotated since creation). */
  rotatedAt: string | null;
}

// --- Session FSM (explicit; replaces the predecessor's loose status enum) ---
// 'none' has no TS producer (every insert path stamps "starting"), but it stays: it's the SQL column
// default (`process_state TEXT NOT NULL DEFAULT 'none'` in db.ts) — the structural placeholder for any
// row that lands without an explicit state — and the read-path cast (`r.process_state as ProcessState`)
// plus the backfill/ordering logic (db.ts archived-backfill, web livenessRank) reason about 'none' rows.
export type ProcessState = "none" | "starting" | "live" | "exited";
export type Resumability = "unknown" | "resumable" | "dead";

/**
 * A session's orchestration role (phase-2). Plain phase-1 sessions have no role.
 * - manager / worker: the orchestration spine (loom-orchestration MCP).
 * - platform: a platform-lead — creates/configures projects + agents (loom-platform MCP, Pillar C).
 *   Kept distinct from manager so least-privilege holds: cross-project tools never leak into a
 *   project-scoped manager, and a platform-lead gets no worker-coordination tools.
 * - auditor: the Platform Auditor (Platform Manager P5) — a scheduled, READ-AND-FILE-ONLY transcript
 *   reviewer. A DISTINCT role from `platform` BY DESIGN (the load-bearing security boundary): it
 *   ingests UNTRUSTED transcript content (a prompt-injection surface), so it gets ONLY the restricted
 *   `loom-audit` surface (cross-project transcript reads + file-finding to the Platform backlog) and
 *   NATURALLY 404s on the Lead's elevated `/mcp-platform` (resolveRole gates on role==="platform") AND
 *   on `/mcp-orch` (gates on manager|worker). No agent/MCP path may mint one — only `startAuditor`
 *   (human REST) and the human-configured Scheduler spawn it.
 * - workspace-auditor: the END-USER Auditor (End-User Platform tier, Part B) — the de-privileged,
 *   user-workspace twin of `auditor`: a read-mostly, SUGGEST-ONLY reviewer of the user's OWN
 *   sessions/agents/skills/prompts (board-card + preset suggestions, never auto-apply). A DISTINCT role
 *   from `auditor` BY DESIGN so the two missions are physically separated under LOOM_DEV (where both
 *   exist): it gets ONLY the restricted `loom-user-audit` surface (B3, not built yet) and 404s on every
 *   other MCP surface. Like `auditor` it ingests UNTRUSTED transcript content, so it is caller-set ONLY
 *   by a future `startWorkspaceAuditor` (B5, human REST) — NEVER mintable via a profile
 *   (`profiles/validate.ts`) or by the operator/Setup surface (`setupRoleError`). See
 *   `[[End-User Platform Tier Design]]` Part B. (B1 adds ONLY the role + these guards; the router/skill/
 *   profile/seed/start are B3–B5.)
 * - setup: a Setup Assistant session — the guided onboarding rig that helps a human stand up a project
 *   (see `[[Setup Assistant Design]]`). A first-class role so it can carry its own rig/skills; the
 *   bundled "Setup Assistant" profile sets it and it ships UNGATED (core product, not the dev Platform layer).
 * - run: an EPHEMERAL Agent-Run session (Agent Runs R2) — a curated endpoint agent invoked on one input
 *   to return a structured answer, then torn down. It SUBTRACTS the worker machinery (NO worktree /
 *   branch / merge gate), runs in a disposable read-only snapshot of the project's HEAD, and gets ONLY
 *   the restricted `loom-run` surface (`submit_result`), gated to role==="run" — so it 404s on every
 *   other MCP surface AND does not even mount `loom-tasks`. Runs are NOT resumable (ephemeral by design;
 *   a daemon restart mid-run fails the run clean). Started ONLY by the internal run-starter — no
 *   human/agent session-spawn route mints one (the public keyed trigger is R3). See `[[Agent Runs]]`.
 * - assistant: a long-lived Loom Companion session (Companion epic Phase 1) — ONE persistent, NON-worktree
 *   `claude` session (bound to a project or the platform, like manager/platform/setup — NOT a per-task
 *   worktree) that a human reaches over a CHAT channel (Telegram, etc.) rather than the interactive TUI.
 *   Its "human" never types at its stdin, so it is a Loom-DRIVEN role (spawns with the human-prompt tools
 *   disallowed) and it answers by calling `chat_reply` — its ONLY channel back. It gets a MINIMAL
 *   loom-orchestration surface (my_context + the companion-gated chat_reply), NEVER the manager
 *   spawn/stop/list surface or any writer (least-privilege; the restricted tool profile is a later card).
 *   Profile-spawnable + resume-durable like the other non-worktree persistent roles. See `[[Companion Design]]`.
 *
 * The former `operator` role (the "Elevated Operator", `loom-operator` MCP surface) was retired by card
 * 7f6c1cbb: a stored `operator` session/profile role is migrated to plain (null) at boot
 * (`setup/retire-operator.ts`), so it is no longer a valid value anywhere.
 */
export const SESSION_ROLES = ["manager", "worker", "platform", "auditor", "setup", "workspace-auditor", "run", "assistant"] as const;
export type SessionRole = (typeof SESSION_ROLES)[number];

/**
 * The roles that mount the loom-orchestration MCP server (manager/worker get the full coordination
 * surface, assistant/Companion gets only my_context + chat_reply). Shared here so `sessions/service.ts`
 * and `pty/host.ts` don't maintain independently-typed copies of the same three-role list.
 *
 * @decision 95f40ee0 — NOT the only copy of this role list: `pty/host.ts` hand-rolls the same
 *  three-role check in `buildMcpServers`'s and the spawn-arg allowlist's own `wantsOrch`. Adding a
 *  role here alone leaves it waiting forever on an MCP handshake that never fires — update both.
 */
export function usesOrchestrationMcp(role: SessionRole | null): boolean {
  return role === "manager" || role === "worker" || role === "assistant";
}

/**
 * The ONE role that does NOT mount the loom-tasks (project board) MCP server — an Agent Runs R2 `run`
 * session gets ONLY its restricted loom-run surface (submit_result); every other role (including a
 * plain/null session) layers on top of loom-tasks. Shared here so `pty/host.ts`'s `buildMcpServers`
 * (what gets MOUNTED for a spawn) and `mcp/server.ts`'s `TaskMcpRouter.resolveProject` (what the HTTP
 * route SERVES) can never independently drift — see card c2ccc4b0: before this, only the mount side
 * excluded `run`, and the served surface had no role check of its own at all.
 *
 * @decision c2ccc4b0 — NOT the only copy of this check: `pty/host.ts`'s `buildMcpServers` early-returns
 *  for `!mountsTaskMcp(role)`, and `mcp/server.ts`'s `resolveProject` 404s the same way. Update both.
 */
export function mountsTaskMcp(role: SessionRole | null): boolean {
  return role !== "run";
}

/** @decision 7fa86dc2 — the long-lived roles whose per-session scratch dir may hold durable working files, so the
 *  session-files retention sweep NEVER age-reaps them (workers/reviewers/run/auditors/plain sessions are fair
 *  game). Call {@link isStandingRole}; never hand-list these at a call site. */
export const STANDING_ROLES: readonly SessionRole[] = ["manager", "platform", "setup", "assistant"];

export function isStandingRole(role: string | null | undefined): boolean {
  return !!role && (STANDING_ROLES as readonly string[]).includes(role);
}

// Card b1da256d: moved here from `pty/host.ts` (which re-exports both for its own existing
// importers) so `packages/web` — daemon-unreachable — can read this role list too.
/** @decision 8dd1dd1c — human-prompt disallow gate ONLY; see {@link BOOT_DIALOG_DETECTOR_ROLES} for the
 *  stuck-dialog detector's own, deliberately separate, role set. */
export const LOOM_DRIVEN_ROLES: readonly SessionRole[] = ["worker", "setup", "auditor", "workspace-auditor", "run", "assistant"];

/** @decision 015fdb23 — the ONE place that tests `LOOM_DRIVEN_ROLES` membership; call this, never
 *  hand-roll `role && (LOOM_DRIVEN_ROLES as readonly string[]).includes(role)` at a new call site. */
export function isLoomDrivenRole(role: SessionRole | null | undefined): boolean {
  return !!role && (LOOM_DRIVEN_ROLES as readonly string[]).includes(role);
}

/** @decision e2a3c613 — the boot-dialog-stuck detector's own role set, kept separate from
 *  {@link LOOM_DRIVEN_ROLES} so manager/platform coverage here never leaks into disallowedToolsForRole. */
export const BOOT_DIALOG_DETECTOR_ROLES: readonly SessionRole[] = [...LOOM_DRIVEN_ROLES, "manager", "platform"];

/**
 * ⛔ Least-privilege hardening: ONLY manager/worker/assistant are profile-spawnable on a default
 * "+New" spawn. Elevated roles (platform/auditor/workspace-auditor/setup/operator/run) must come
 * EXCLUSIVELY from their explicit human spawn paths — never widen this set.
 *
 * Card c40489c6 moved this here from `sessions/service.ts` (same reason card b1da256d moved
 * {@link LOOM_DRIVEN_ROLES} out of `pty/host.ts`): `packages/web` cannot import the daemon, and the
 * Agents profile picker must know which profiles actually confer their role. A hand-listed copy in the
 * web would silently drift from the clamp it claims to mirror — the picker would keep offering a rig as
 * if its role were real long after this set moved.
 */
export const PROFILE_SPAWNABLE_ROLES: ReadonlySet<SessionRole> = new Set<SessionRole>(["manager", "worker", "assistant"]);

/**
 * Whether binding a profile carrying `role` yields a session that silently LOSES that role — i.e. the
 * role is set but outside {@link PROFILE_SPAWNABLE_ROLES}, so the spawn clamps it to a plain session.
 * A role-null profile is NOT this case: it asks for a plain session and gets one.
 */
export function profileRoleBindsAsPlainSession(role: SessionRole | null | undefined): boolean {
  return role != null && !PROFILE_SPAWNABLE_ROLES.has(role);
}

// --- Agent Runs (R2): the AgentRun primitive ------------------------------------------------------
/**
 * An AgentRun's lifecycle status (Agent Runs R2). queued/starting/running are in-flight; the rest are
 * terminal. completed = `submit_result` recorded a (schema-valid) answer; failed = the run errored or
 * its session exited before submitting (incl. a daemon restart mid-run — runs do NOT resume); timed_out
 * = a hard timeout/cap teardown; cancelled = a deliberate cancel (R3 surfaces the trigger). Terminal
 * runs retain `{result, usage, transcriptRef, error}` on the row for audit.
 */
export type RunStatus = "queued" | "starting" | "running" | "completed" | "failed" | "timed_out" | "cancelled";

/**
 * An **AgentRun** (Agent Runs R2) — one ephemeral invocation of an endpoint agent on a caller `input`,
 * returning a structured `result` via `submit_result`. Distinct from a worker: NO worktree/branch/merge;
 * it runs in a disposable read-only HEAD snapshot of the project repo and tears down on a terminal state.
 *
 * Durable in SQLite (the `runs` table). `sessionId` is the ephemeral `run` session driving it (1:1; null
 * only in the instant before the session is minted). `keyId` is null in R2 (runs are started internally;
 * R3's keyed REST sets it). `schema` is the caller-supplied JSON Schema `submit_result` validates the
 * answer against (null ⇒ freeform accept). `result`/`usage`/`transcriptRef`/`error` are populated at
 * teardown. See `[[Agent Runs]]`.
 */
export interface AgentRun {
  id: RunId;
  projectId: ProjectId;
  agentId: AgentId;
  /** The ephemeral `run` session driving this run (null only before it's minted). */
  sessionId: SessionId | null;
  /** The API key that triggered the run; null in R2 (internal starter) — R3's keyed REST sets it. */
  keyId: ApiKeyId | null;
  status: RunStatus;
  /** The caller's input, treated as DATA (injection hygiene), injected into the run's startup prompt. */
  input: unknown;
  /** Caller-supplied JSON Schema the answer must match; null ⇒ `submit_result` accepts freeform JSON. */
  schema: unknown | null;
  /** The `submit_result` payload (null until completed). */
  result: unknown | null;
  /**
   * Usage snapshot captured at teardown; null until then. Agent Runs #2 made this CUMULATIVE per-run usage
   * `{ inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens, turns, model, costUsd }` (summed
   * across all turns + priced via the per-model table). `inputTokens` is cumulative billed input (NOT the
   * old last-turn occupancy). Degrades to the legacy `{ inputTokens, turns, model }` last-turn snapshot
   * only when the transcript was unreadable at teardown.
   */
  usage: unknown | null;
  /** Pointer to the retained transcript snapshot (path under LOOM_HOME); null until captured at teardown. */
  transcriptRef: string | null;
  /** Terminal error detail for a failed/timed-out run; null otherwise. */
  error: string | null;
  /**
   * Caller-supplied webhook URL POSTed the run summary on a terminal transition (Agent Runs R3); null
   * when the caller didn't pass one. Best-effort + bounded — never blocks/wedges teardown.
   */
  webhookUrl: string | null;
  /**
   * Caller-supplied idempotency key (Agent Runs R3) — a per-key exactly-once dispatch token. A retry
   * with the same `(keyId, idempotencyKey)` returns THIS run (no second start, no double-spend). null
   * when the caller didn't pass one (a unique index covers only the non-null pairs).
   */
  idempotencyKey: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /**
   * Whether the run's session lost the restricted tools. Set only by the human runs routes, from the session
   * row (not a column of the run); null when there is no session row to read, which is unknown.
   */
  restrictedTools?: boolean | null;
}

/**
 * A run-scoped audit event kind (Agent Runs follow-up #1). `cap_rejected` is the core, genuinely-invisible
 * case: a 429 at POST /api/runs (concurrency or daily-token cap) creates NO run row, so without an explicit
 * audit record a throttled key leaves no trace anywhere. Run LIFECYCLE (status/timestamps) is already on the
 * `runs` row and is deliberately NOT duplicated here.
 */
export type RunEventKind = "cap_rejected";

/**
 * A **RunEvent** (Agent Runs follow-up #1) — a project-scoped audit record for a run-related event that has
 * NO run row of its own. Distinct from {@link OrchestrationEvent}, which is manager-tree shaped
 * (`managerSessionId` is NOT NULL and its readers are session-keyed); a cap-rejection has no session at all,
 * so it needs this separate store. Durable in SQLite (the `run_events` table). `keyId`/`runId` are nullable
 * (a `cap_rejected` carries the throttled `keyId` but NO `runId` — none was created). `detail` is
 * kind-specific JSON (`cap_rejected`: `{ cap: "concurrency"|"daily_token"|"daily_spend", limit, observed, agentId }`).
 * See `[[Agent Runs]]`.
 */
export interface RunEvent {
  id: string;
  projectId: ProjectId;
  /** The API key the event concerns (a cap-rejection is per-key); null if not key-scoped. */
  keyId: ApiKeyId | null;
  /** The run this event concerns; null for a `cap_rejected` (no run row was ever created). */
  runId: RunId | null;
  kind: RunEventKind;
  /** Kind-specific detail JSON (`cap_rejected`: `{ cap, limit, observed, agentId }`); null when none. */
  detail: Record<string, unknown> | null;
  createdAt: string;
}

/**
 * A worker's in-flight (or just-settled) merge-gate op, surfaced read-only onto its session (card
 * 7b7fa6d — the Board merge-gate hairline; `outcome` added by the d1aee5f1 follow-up). This is the
 * shared-type mirror of the daemon's `PendingOpView` subset that `worker_list` already exposes, projected
 * onto `/api/sessions` from the in-memory PendingOpRegistry (NOT a DB column). Non-null while a
 * `worker_merge_confirm` gate is RUNNING, and for a brief RETENTION window after it settles (see
 * PendingOpRegistry's "RETAINED TERMINAL VIEW" doc) — long enough for the Board to render the terminal
 * fill before the field reverts to null and the card falls back to its normal worker-status row.
 * `state` is the raw op state; it alone CANNOT distinguish a merge SUCCESS from a gate REJECTION (both
 * resolve normally to `"done"` — only a genuine exception settles `"failed"`), which is exactly what
 * `outcome` is for.
 */
/** Card 91d182c6 — see `Session.modalHold`. */
export interface SessionModalHold {
  /** ISO instant the hold engaged. */
  since: string;
  /** The detector's name for the on-screen prompt (null only if none was recognized). */
  signature: string | null;
}

/**
 * Card c0990900 — which delivery gate is holding a live session's queued messages right now (see
 * `Session.drainBlock`). One value per early return of the PtyHost drain (`drainPending` for claude,
 * `drainCodexPending` for codex), checked in the same order the drain checks them, so the first gate that
 * would stop a drain is the one named:
 * - `starting`: the session has not reached ready yet.
 * - `busy`: a turn is in flight; the queue drains when it ends (the ordinary case).
 * - `stopping`: a stop is in flight.
 * - `boot-dialog`: a recognized startup dialog is up before the engine's first SessionStart.
 * - `boot-mode-cycle`: Loom is cycling the session's boot permission mode.
 * - `screen-prompt`: the mid-session modal hold (card 20ff76de) or a modal Loom currently detects on screen.
 * - `rate-limited`: parked on a usage cap.
 * - `human-submit`: a human Enter-submit from the raw terminal awaits the engine's confirmation.
 * - `drain-held`: a Loom caller is briefly holding the drain (e.g. a companion upgrade).
 * - `human-draft`: the human has unsent text in the raw terminal; delivery waits so it never lands on it.
 * - `retry-wait`: every queued entry is in its post-give-up hold window before a retry.
 * - `context-exhausted`: the context window is full; only the human's own composer turns may drain.
 * - `kickoff-pending`: the session's first prompt is still being delivered; other messages wait behind it.
 */
export type SessionDrainBlockReason =
  | "starting" | "busy" | "stopping" | "boot-dialog" | "boot-mode-cycle" | "screen-prompt"
  | "rate-limited" | "human-submit" | "drain-held" | "human-draft" | "retry-wait" | "context-exhausted" | "kickoff-pending";

/** Card 8eb004fb — the ONLY unreadable-composer reasons that are reached after claude's input box (rule, prompt rows,
 *  rule) is established on screen. A screen discard may write keys for a readable composer or for one of these; every
 *  other reason (`no-prompt`, `no-frame`, `too-tall`, `unsupported-sequence`, an unknown one) means the box is not
 *  established and NO key is written. An allowlist on purpose: a new reason defaults to refusing. */
export const COMPOSER_BOX_ESTABLISHED_REASONS = ["unknown-cells", "wide-char"] as const;
export function composerBoxEstablished(screen: { readable: boolean; reason?: string } | null | undefined): boolean {
  if (!screen) return false;
  return screen.readable || (screen.reason !== undefined && (COMPOSER_BOX_ESTABLISHED_REASONS as readonly string[]).includes(screen.reason));
}

/** Card 8eb004fb — the one source of the `no-composer` refusal copy (daemon route and web dialog both use it).
 *  `unverified` = the read could not KNOW (no frame, or a cell it needed was never painted in the rolled ring's
 *  window); `dialog` = every cell it read was known and still no input box was there. */
export const NO_COMPOSER_TEXT = {
  unverified: "Loom can't verify claude's input box: the terminal's screen history is too old to prove where it is. Open the session so it repaints and look again, or clear it in the terminal with Ctrl-U.",
  dialog: "Loom can't find claude's input box on the terminal screen. A prompt or dialog may be showing, and Loom will not type into it. Answer it in the terminal first.",
} as const;

/** Card c0990900 — see `Session.drainBlock`. An object (not a bare reason) so a later field stays additive. */
export interface SessionDrainBlock {
  reason: SessionDrainBlockReason;
  /** Card 8eb004fb, `human-draft` only: epoch ms of the first moment a drain was actually blocked by the draft
   *  with something queued (not when the draft began). */
  since?: number;
  /** Card 8eb004fb, `human-draft` only: how many messages are queued behind the hold. */
  queued?: number;
}

export interface PendingMerge {
  /** The PendingOpRegistry op id — lets a viewer correlate this to its `worker_merge_confirm`. */
  opId: string;
  /** Raw op state: "running" while the gate is in flight; "done"/"failed" only during the brief
   *  post-settle retention window (see the interface doc), then the field goes null. */
  state: "running" | "done" | "failed";
  /** ISO instant the gate started — drives the live elapsed (M:SS) timer on the Board card. */
  startedAt: string;
  /** Terminal classification, set only once the op has settled (undefined while `state === "running"`):
   *  "merged" (a successful squash-merge); "cancelled" — the confirm was withdrawn before it ever ran,
   *  no verdict reached and never read as a rejection (@decision 361520a0); "rejected" (the
   *  gate/stranded-work/empty-stage check resolved `merged:false`, no exception — the merge was
   *  refused); "unknown" — the confirm itself threw with no provable outcome, never mapped to
   *  "failed" (@decision 479f449f); "stale-base" — a benign rejection where canonical main advanced
   *  mid-gate, says nothing about the branch, and must never be served from cache to a later plain
   *  re-confirm (@decision 99a1cf6f); "not-your-worker" — the confirm threw an ownership refusal, a fact
   *  about the CALLING MANAGER rather than the branch, and (like "stale-base") must never be served from
   *  cache to a later re-confirm (card 6325bc74); "worktree-dirty" — the gate ran against a worktree that was
   *  dirty or changed under it (card 975c774b), so the verdict describes no commit; never cached, renders like
   *  "rejected"; "gate-tip-moved" — a PASS refused because the branch tip moved after the gate spawned (card c59165b8), or a gate FAIL earned on a run whose tip left the gated commit and came back (card 94c28d2a, `gateRoundTripFail`);
   *  never cached, renders like "rejected". The Board's `mergeDisplay` renders none of these with
   *  their own visual state: "unknown" and "not-your-worker" piggyback on the sibling `state:"failed"`
   *  treatment; "stale-base" renders like "rejected". */
  outcome?: "merged" | "cancelled" | "rejected" | "unknown" | "stale-base" | "not-your-worker" | "worktree-dirty" | "gate-tip-moved";
  /** Disambiguates `state:"running"` into WAITING vs EXECUTING (card 53ad9ed3, closing the divergence
   *  008f33f1 left deliberately open on this REST/WS path — worker_list/worker_status's MCP `pendingMerge`
   *  already carried this). `state:"running"` alone is PendingOpRegistry's own coarse in-flight bit, set
   *  the instant the merge op is minted — well before it's ever submitted to GateSemaphore for admission —
   *  so a viewer trusting `startedAt` as "the gate started running" can watch the live M:SS timer count
   *  queue-wait as execution time. `"queued"` = admitted-pending (waiting on a semaphore slot or a
   *  same-repo sibling); `"running"` = actually admitted and executing; `null` = the op hasn't reached gate
   *  admission yet (worktree prep / union-merge still in progress), has already left the live registry, or
   *  the project is gateless. `null` is a normal reading, not an error. Only ever present while
   *  `state === "running"` — omitted (not merely null) on a settled row, where `outcome` already answers
   *  the question unambiguously. */
  gatePhase?: "queued" | "running" | null;
  /** Card `3a2dac9c`: set ONLY when this op's true origin differs from the session it's being reported
   *  on — i.e. this session was `worker_recycle`d and the op actually started under a PREDECESSOR's id
   *  (a merge op is minted under whichever worker session id was live at `attach()` time; a recycle never
   *  rewrites or aliases that key onto the fresh successor — see `confirmWorkerMergeTracked`'s own doc).
   *  The predecessor's session id this op is really keyed under. Absent (not merely null) when this
   *  session started the op itself — the common, non-recycled case is byte-identical to before this
   *  field existed. Mirrors the predecessor-attribution the `[loom:merge-*]` settle nudge already gives
   *  (`settleNudgeAttribution`), so a viewer can tell "my op" from "my predecessor's op" instead of the
   *  two reading identically. */
  predecessorSessionId?: string;
}

/**
 * `GET /api/sessions/:id/grant-drift` — a read-only dry-run of `POST /api/sessions/:id/repin-grants`
 * (human-only REST, Tier 0, never an MCP tool). COUNTS ONLY: it never carries a connection or capability
 * id, name or host. `drifted` is computed from the full diff, so an equal-count swap still reports.
 * `firstTimeGrant`: a conditionally-registered tool (ssh_exec / authenticated_request / vault_write) would
 * go from absent to present, which a live engine only picks up after the session's next resume.
 */
export interface SessionGrantDrift {
  sessionId: string;
  drifted: boolean;
  connections: { pinned: number; current: number };
  capabilities: { pinned: number; current: number };
  vaultWrite: { pinned: boolean; current: boolean };
  /** Mail-folder counts only — never a folder or account name. */
  mailAccess: { pinned: number; current: number };
  /** The remaining patch fields, still counts/booleans only (skills: the subset size, `null` = unrestricted). */
  restrictedTools: { pinned: boolean; current: boolean };
  noCommit: { pinned: boolean; current: boolean };
  browserTesting: { pinned: boolean; current: boolean };
  documentConversion: { pinned: boolean; current: boolean };
  skills: { pinned: number | null; current: number | null };
  /** FIELD NAMES that differ besides connections/capabilities/vaultWrite (never values, ids or hosts). */
  otherChanged: string[];
  firstTimeGrant: boolean;
  /** True when any spawn-time-only field (capabilities, browserTesting, documentConversion, restrictedTools,
   *  skills) differs: those mount only at spawn, so adds and revocations alike wait for the next resume. */
  spawnTimeChanged: boolean;
}

/**
 * @decision 7fcb586a — SESSION-ID NAMING POLICY for every MCP surface returning a session id to an
 *  agent (a NEW/RENAMED output field is `loomSessionId`/`engineSessionId`, never a bare `sessionId`;
 *  role-prefixed names and primary keys are exempt; input params keep their names).
 *
 *  Hosted here because it spans both packages. A handful of pre-existing fields are grandfathered
 *  (e.g. the test-pinned `GateHistoryRow.sessionId`) — this rule governs NEW/RENAMED fields only, not
 *  every existing one.
 */
export interface Session {
  /** The DAEMON's own (Loom-namespaced) session-row primary key — distinct from `engineSessionId` below
   *  (the underlying Claude Code engine's own id). Kept as a bare `id` (not `loomSessionId`) since this
   *  is a record's own primary key, the same convention every other Loom record type uses — see the
   *  session-id naming policy doc right above (card 7fcb586a) this follows. */
  id: SessionId;
  projectId: ProjectId;
  agentId: AgentId;
  /** Claude Code's engine session id, captured via the SessionStart hook. */
  engineSessionId: string | null;
  /** @decision 08c81809 — durable counterpart to `PtyHost.hasReachedReady` (in-memory, does not survive
   *  a restart): the ISO instant `markReady` first latched for this session, or null if it never has.
   *
   *  Deliberately NOT the same fact as `engineSessionId` being set — the readiness fallback timer can
   *  call `markReady` even when SessionStart never landed, and conversely a captured `engineSessionId`
   *  with a session that died before ready leaves this null. See reconcileStrandedRecycleSettles's own
   *  doc for why this, not `engineSessionId`, is the correct boot-time discriminator. */
  reachedReadyAt?: string | null;
  title: string | null; // auto-derived from the first turn, user-overridable
  cwd: string;          // = project repoPath
  processState: ProcessState;
  resumability: Resumability;
  busy: boolean;        // a turn is currently running
  createdAt: string;
  lastActivity: string;
  lastError: string | null;
  // --- phase-2 orchestration lineage + context counters (additive; null/0 on phase-1 sessions) ---
  role?: SessionRole | null;
  /**
   * @decision 963462f5 — read ONLY via `effectiveForcePlain` (OR with the interim rule, never `??`,
   * sticky-TRUE only — `false` and `null` are equivalent). `null` on a pre-migration row or any
   * non-startNew/forkSession spawn; never "pre-migration" alone.
   */
  forcedPlain?: boolean | null;
  /**
   * @decision 4b43a21c — true ONLY for a human-started role-less session; anything but explicit true is locked down.
   */
  humanInteractive?: boolean | null;
  // Card af87a9ff: the manager CURRENTLY responsible for this worker — reparented onto a recycle
  // successor for a worker that was still live at the moment its manager recycled (db.ts's
  // `reparentLiveWorkers`/`relinkWorkerToManager`). Live fleet views (Overview/Mission Control/
  // Terminals) correctly nest by THIS field — "who owns this worker now" is exactly what they want.
  // It is NOT spawn-time provenance, despite the name: a HISTORICAL view (the Archive) must instead
  // resolve the true original dispatcher from the immutable `spawn_worker` orchestration_event — see
  // `ArchivedSessionListItem.dispatchedBySessionId`, which does exactly that.
  parentSessionId?: string | null;
  taskId?: string | null;           // the board task this worker is working (references tasks)
  worktreePath?: string | null;     // a worker's isolated git worktree cwd
  branch?: string | null;           // the worker's branch
  /**
   * Card b866ab64: for a REVIEW spawn only (`worker_spawn` with `reviewOfWorkerSessionId`/
   * `reviewOfTaskId`), the sha this worker's branch was actually forked FROM — the reviewed branch's
   * tip at spawn time, NOT the project's mainline HEAD. Stamped ONCE at spawn (mirrors `repoKey`);
   * `null`/absent on every non-review spawn (the overwhelming majority), which must keep comparing
   * against mainline HEAD exactly as before.
   *
   * A review worktree's branch is cut via `git worktree add -b <branch> <reviewed-branch>` (see
   * `createWorktree`'s `forkFrom` param), so it starts out already carrying every commit the reviewed
   * branch had at that moment — commits the reviewer never authored. The `worker_report(done)`
   * ahead-of-base precheck (`precheckWorkerDone`) MUST compare against THIS sha for a review spawn,
   * never mainline HEAD, or a reviewer that authors nothing is unconditionally refused the very
   * `noChanges:true` report its role exists to file.
   */
  reviewBaseSha?: string | null;
  /**
   * For a REVIEW spawn only (`worker_spawn` with `reviewOfWorkerSessionId`/`reviewOfTaskId`), the
   * task id this review is OF — resolved from whichever form was used (`reviewOfWorkerSessionId` →
   * that session's own `taskId`; `reviewOfTaskId` → the resolved task's id) and stamped ONCE at
   * spawn, same shape as `reviewBaseSha`. `null`/absent on every non-review spawn, and also `null`
   * when the reviewed session/task itself had no task to attribute (rare).
   *
   * USAGE-ATTRIBUTION ONLY — consumed exclusively by the usage sampler's `sampleTaskId()` fallback
   * (`session.taskId ?? session.reviewOfTaskId ?? null`) so a review worker's billed usage counts
   * against the task it reviewed instead of landing `unattributed`.
   *
   * @decision aaacafe4 — never read by any card/mutex/lane logic; never conflate with `taskId`.
   */
  reviewOfTaskId?: string | null;
  /**
   * This worker's branch's recorded CUT BASE (fork point) — see `WorktreeInfo.cutBaseAdvanced`'s doc
   * (`git/worktrees.ts`) for how it's derived, and `docs/decisions/0eaaa693-fork-point-ancestry-check.md`
   * for why it's a separate field from `reviewBaseSha` above.
   *
   * @decision 0eaaa693 — null/absent is GRANDFATHERED at merge time (lands as before, `cutBaseUnknown:
   * true` on the result/event), never enforced against data never captured.
   */
  cutBaseSha?: string | null;
  /**
   * Multi-repo epic (49136451) phase 2: which `project.repos` entry this worker's worktree was cut
   * from, stamped ONCE at spawn/recycle time (never re-derived from `task.repoKey` afterward) — the
   * worktree is physically rooted in ONE repo, so every later op on it (gate, merge, finalize,
   * boot-reconcile) must resolve against the repo it actually lives in, not whatever the task's
   * repoKey happens to say NOW (a manager may retarget the task's repoKey after the worktree already
   * exists). `null` = primary, same convention as `Task.repoKey`. Absent/null on every session that
   * predates this field or never cut a worktree.
   */
  repoKey?: string | null;
  gen?: number;                     // recycle generation (0 = original)
  recycledFrom?: string | null;     // the prior-generation session id this was recycled from
  ctxInputTokens?: number | null;   // measured engine context occupancy (last-assistant usage)
  ctxTurns?: number | null;
  /**
   * The context-window size (tokens) the ENGINE itself last reported on a hook payload
   * (`context_window.context_window_size`), validated by `sanitizeHookContextWindow`. Preferred over the
   * model-name table (`contextWindowForModel`) wherever a context percentage is computed; `null` until a
   * hook carrying it arrives (older engines, codex) — the table is the fallback then.
   */
  ctxWindowTokens?: number | null;
  /**
   * Count of COMPLETED worker turns — bumped ONCE per real Stop/StopFailure (the daemon's `onTurnCompleted`
   * callback), never on the other setBusy(false) sites (a stuck/wedged/never-started submit). Distinct
   * from `ctxTurns`, which is a context-WINDOW-occupancy meter, not a turn-sequence counter. Powers the
   * staleDirective projection (card 343441bd) — 0 on every session that predates it.
   * ⛔ NEVER COMPARE `turnSeq` AGAINST `ctxTurns` — they are different units, not two readings of the
   * same thing: `ctxTurns` counts assistant lines, including every intra-turn tool round trip, while
   * `turnSeq` counts only completed turns. A large gap (e.g. `ctxTurns:1535` vs `turnSeq:529`) is the
   * NORMAL case for one long turn, never a signal on its own — different provenance is what makes the
   * two non-comparable, never what makes their disagreement meaningful (Platform Lead verification,
   * card 0f15b692, filed after that exact comparison drove a p1 retraction on card `6198b93e`).
   * Survives a daemon restart intact — it is not reset to 0 on resume.
   */
  turnSeq?: number;
  ctxUpdatedAt?: string | null;
  /** Engine model id from the transcript (e.g. "claude-opus-4-8"); sizes the ctx meters. */
  model?: string | null;
  /**
   * §19c usage-limit park: the ISO instant this session may resume after hitting the Claude
   * usage cap (reset+buffer when known, else a default backoff). null = not rate-limited. The
   * pty is NOT killed on a cap; #19c-b re-submits the pending turn at this time. (lastError
   * carries the human "usage limit — resumes X" string.)
   */
  rateLimitedUntil?: string | null;
  /**
   * §19c-b give-up deadline for the active usage-limit recovery episode — set ONCE at the first
   * cap (reset+30min, else now+6h) and kept across re-caps; null when not recovering. Past it
   * without recovery, the watcher abandons auto-resume and marks the session errored (lastError).
   */
  rateLimitDeadline?: string | null;
  /**
   * Card dfef375f round 3 item 1: the ISO instant the loop breaker (or the independent watcher deadline)
   * abandoned auto-resume for this session's usage-limit episode — null = never bailed, or a bail was
   * since cleared by a human. A bail NULLs `rateLimitedUntil` (decision sha:6198ae6a's "do not clear
   * `live.rateLimited` on a bail" applies to the in-memory flag, not this durable column), so this field
   * is the ONLY durable signal that a LIVE session's auto-resume has been abandoned and genuinely needs a
   * human to clear it — stays set until an explicit human clear (the per-session REST route or the global
   * clear-hold cascade), never auto-clears on its own.
   */
  rateLimitBailedAt?: string | null;
  /**
   * ISO instant this session's transcript last showed the terminal context-exhaustion api-error
   * record. null = not exhausted. busy is cleared to false the moment this is set; Loom holds its
   * pending queue rather than draining into the dead turn. Clears on the next busy(true) rising
   * edge — a fresh worker_recycle row never carries it forward (a new session row), and a resume's
   * first turn clears it on the SAME session row.
   * @decision 66ff7321 — detected by TICK (BusyWorkerWatcher/ContextWatcher), never a hook: no
   * Stop/StopFailure fires for this failure (empirically verified against a real specimen).
   */
  contextExhaustedAt?: string | null;
  /**
   * Opt-in browser-automation capability, resolved from the session's Profile at spawn and PINNED
   * here (mirrors `role`): a per-session stdio Playwright MCP is injected iff this is true. Persisted
   * so EVERY respawn path (resume / fork / recycle) carries the capability forward unchanged — a
   * resumed browser-worker keeps its browser, exactly as role is re-passed. Absent/false on every
   * existing session ⇒ no Playwright MCP, byte-identical spawn.
   */
  browserTesting?: boolean;
  /**
   * Opt-in document-conversion capability, resolved from the session's Profile at spawn and PINNED
   * here (mirrors `browserTesting`): a per-session stdio markitdown MCP is injected iff this is true.
   * Persisted so EVERY respawn path (resume / fork / recycle) carries the capability forward unchanged.
   * Absent/false on every existing session ⇒ no markitdown MCP, byte-identical spawn.
   */
  documentConversion?: boolean;
  /**
   * Restricted-tools capability, resolved from the session's Profile at spawn and PINNED here (mirrors
   * `browserTesting`): when true, the curated dangerous NATIVE tools (the daemon's
   * `RESTRICTED_NATIVE_TOOLS`) are appended to this session's `--disallowedTools`. Persisted so EVERY respawn path
   * (resume / fork / recycle / boot) re-applies the restriction — a resumed Companion keeps its locked-down
   * tool surface, exactly as role is re-passed. Absent/false on every existing session ⇒ no restriction,
   * byte-identical spawn.
   */
  restrictedTools?: boolean;
  /**
   * Declared no-commit role, resolved from the session's Profile at spawn and PINNED here (mirrors
   * `browserTesting`): when true, this is a READ-ONLY / no-commit worker. Confers NO spawn-time
   * capability — it is read by the worker_report lifecycle: a 0-commit done auto-retires the session
   * (freeing the concurrency slot) and suppresses the "forgot to commit" warning. Persisted so every
   * respawn path (resume/fork/recycle) carries it. Absent/false on every existing session ⇒ today's
   * behavior (a 0-commit done warns + is not auto-retired).
   */
  noCommit?: boolean;
  /**
   * Profile-resolved skill-name SUBSET to deliver to this session, PINNED here at fresh spawn (mirrors
   * `role`/`browserTesting`): `injectSkills` mirrors ONLY these skills into the session's `.claude/skills`.
   * `null`/absent ⇒ deliver ALL store skills (today's behavior — the regression-guarded default). Pinned
   * (not re-resolved) so EVERY respawn path (resume / fork / recycle / boot) honors the same subset — a
   * profile re-resolution at resume time would be wrong (the profile may have changed). An empty array is
   * normalized to null at the pin sites (no profile subset ⇒ all).
   */
  skills?: string[] | null;
  /**
   * Profile-resolved authenticated-egress connection-id list, PINNED here at fresh spawn (mirrors
   * `browserTesting`, NOT `skills`): the `authenticated_request` tool (loom-tasks MCP) may only be used
   * with a connection id in this list, and is OMITTED from tools/list entirely when this is empty/absent.
   * Absent/empty on every existing session ⇒ no access, byte-identical to today (the secure-default
   * direction — unlike `skills`, empty here does NOT mean "all connections"). Persisted so every respawn
   * path (resume/fork/recycle) carries the same grant forward unchanged; a connection later revoked at
   * the P1 store still fails closed at call time regardless of this pin (getConnectionMetadata/
   * getSecretForUse return undefined for a deleted connection).
   */
  connections?: string[];
  /**
   * Opt-in confined vault-write grant, resolved from the session's Profile at spawn and PINNED here
   * (mirrors `connections`, NOT `browserTesting`): the `vault_write` tool (loom-tasks MCP) is OMITTED
   * from tools/list entirely unless this is true, and is only ever read by the MCP layer at CALL time —
   * like `connections`, never threaded into the spawn recipe (no host process, no `--allowedTools`
   * change). Absent/false on every existing session ⇒ no `vault_write`, byte-identical spawn. Persisted
   * so every respawn path (resume/fork/recycle) carries the same grant forward unchanged.
   */
  vaultWrite?: boolean;
  /**
   * The human-chosen read-only Thunderbird folder allowlist (`loom-mail` MCP). HUMAN-set only (Profiles
   * UI/REST), never an agent MCP tool — same trust class as `vaultWrite`/`connections`. Absent/null/empty ⇒
   * no mail surface and a byte-identical spawn. On a Session it is the pinned copy, so resume/fork/recycle keep it.
   */
  mailAccess?: MailAccess | null;
  /**
   * Opt-in Companion "lead mode" (Option B, no guardrails): when true, this companion's
   * `resolveCompanionGrant` reads (companion/capabilities.ts) short-circuit to a SYNTHESIZED full
   * act-scope over EVERY live project (`listAllProjects()`, computed LIVE — a project created after
   * enabling is included on the very next read), superseding this session's own
   * `companion_capability_grants` rows without deleting or mutating them — toggling this back off
   * instantly reverts to those untouched rows. Mirrors `vaultWrite`, NOT `browserTesting`: read LIVE off
   * this row on every `resolveCompanionGrant` call (never threaded into `pty.spawn`, no respawn needed
   * for a toggle to take effect). HUMAN-only REST (`PUT /api/companion/:sessionId/lead-mode`) — like
   * every other companion capability control, there is NO agent MCP write path (an injection-exposed
   * Companion must never widen its own scope). Absent/false on every existing session ⇒ today's
   * per-capability-grant behavior, byte-identical.
   */
  companionLeadMode?: boolean;
  /**
   * Agent-tooling P4: registry-capability grants resolved from the session's Profile at spawn and PINNED
   * here (mirrors `browserTesting`, spawn-time not tool-call-time — UNLIKE `connections`, which is only
   * ever read by the MCP layer at call time and never threaded into the spawn recipe): each enabled
   * capability's MCP server is mounted at spawn per this list. Persisted so EVERY respawn path (resume /
   * fork / recycle) carries the same grants forward unchanged. Absent/empty on every existing session ⇒
   * no registry-capability MCP beyond whatever `browserTesting`/`documentConversion` already mount —
   * byte-identical spawn.
   */
  capabilities?: CapabilityGrant[];
  /**
   * Opt-in CLI-harness selection, resolved from the session's Profile at spawn and PINNED here (mirrors
   * `browserTesting`): which vendor CLI this session's pty runs. Absent/`"claude"` ⇒ today's only
   * harness, byte-identical spawn. Persisted so EVERY respawn path (resume/fork/recycle) keeps the same
   * harness — a resumed Codex worker must not silently respawn as claude. `"codex"` sessions resolve
   * through {@link HarnessAdapter}'s `id:"codex"` implementation (`pty/codex-adapter.ts`) instead of
   * the default claude one.
   */
  harness?: "claude" | "codex";
  /**
   * The codex model-provider endpoint, resolved from the session's Profile at spawn and PINNED here (card
   * `2ef54430`, mirrors `harness`): persisted so resume/recycle keep the same endpoint. Only ever set when
   * `harness === "codex"`. Holds the connection REFERENCE, never a secret — the secret is resolved at spawn.
   */
  codexProvider?: CodexProvider;
  /**
   * The Remote Control value pinned when this row was inserted (agent setting, else project's); `null` = write
   * nothing. Resume and fork keep it; a recycle re-resolves. Claude only: a codex spawn writes nothing for it.
   */
  remoteControl?: RemoteControlPin;
  /**
   * Per-project session Archive: the ISO instant a session was archived (moving a stopped session out
   * of the Workspace rail). null = not archived (every live/normal session). Archived sessions are
   * EXCLUDED from the rail/god-eye lists and surface only in the Archive tab. Mirrors the project
   * soft-archive pattern (`Project.archivedAt`). Set AUTOMATICALLY when a session's pty EXITS
   * (auto-archive-on-exit, index.ts onExit; role==='run' excluded) and cleared on resume(). Per-session,
   * NO cascade — each worker auto-archives independently as it exits (a manager can be archived while a
   * worker is still live).
   */
  archivedAt?: string | null;
  /**
   * A worker's in-flight (or just-settled) merge-gate op (see {@link PendingMerge}). Projected onto
   * `/api/sessions` from the in-memory PendingOpRegistry — non-null while a `worker_merge_confirm` gate
   * is RUNNING, and briefly afterward while the settled op is RETAINED for the Board's benefit; absent/
   * null on every other session, and null again once the retention window lapses (byte-identical to
   * before this existed for a non-merging session). Read-only, never consumed. Drives the Board card's
   * bottom-edge sweep/fill meter + live timer.
   */
  pendingMerge?: PendingMerge | null;
  /**
   * Card 91d182c6: the mid-session modal hold (card 20ff76de) — non-null while Loom has PAUSED every write
   * to this live session because an unrecognized on-screen prompt is up. Projected onto `/api/sessions`
   * and the `/ws/fleet` `session:upsert` from the in-memory PtyHost state (never a DB column); the daemon
   * re-pushes the row when a hold engages or releases. Absent/null = not held (or not live). Drives the
   * session page's "Resume deliveries" control. Read-only; the release itself is the human-only
   * `POST /api/sessions/:id/modal-hold/release`.
   */
  modalHold?: SessionModalHold | null;
  /**
   * Card c0990900: why this live session's QUEUED messages are not draining right now, computed from the
   * drain gate that is actually blocking (see `SessionDrainBlockReason`). Null when the queue is empty,
   * when nothing blocks it, or when the session is not live. Projected onto `/api/sessions`, the `/ws/fleet`
   * `session:upsert`, and `GET /api/sessions/:id/queue` from in-memory PtyHost state (never a DB column).
   * Several of its inputs (a raw-terminal draft, the transient holds) change WITHOUT a sessions-table
   * write, so the row copy can lag; the per-session queue poll carries the fresh value, and that is what
   * the session page's queue strip reads. Human surfaces only; excluded from every agent projection.
   */
  drainBlock?: SessionDrainBlock | null;
  /**
   * Spawn-origin marker, PINNED at spawn: true iff this manager was booted BY THE CRON SCHEDULER
   * (`Scheduler.tick()` → `startManager(agentId, prompt, {scheduled:true})`), false/absent for every
   * other manager spawn (REST "start manager", a profile-derived generic spawn, the Platform Lead's
   * `session_spawn`). Exists so the Scheduler's own manager-cap budget (`Db.countLiveScheduledManagers`)
   * counts ONLY scheduler-spawned managers, never the standing human/Lead-spawned fleet — mirrors the
   * auditor budget's role-based split, but managers can't be split by role alone (a Lead-spawned manager
   * and a scheduler-spawned one share `role:"manager"`), so this flag is the manager-side equivalent.
   * Carried forward by `recycleManager` (`old.scheduledSpawn ?? false`) so a scheduler-spawned manager
   * can't dodge its own budget by self-recycling. Absent/false on every existing session ⇒ byte-identical
   * spawn (only the Scheduler's own wiring ever sets it true).
   */
  scheduledSpawn?: boolean;
}

/**
 * Routing outcome for an UPWARD report/escalation (worker_report → manager, platform_escalate → Lead).
 * The caller reads this to know whether to relax (it's durably routed) or act (it was dropped):
 *   • `delivered-live` — a LIVE, idle parent received it as a turn NOW (it's already engaged).
 *   • `queued`         — a LIVE-but-busy/parked parent has it HELD in its FIFO; it drains on the parent's
 *                        next turn boundary (durable for the life of the process; re-driven on restart).
 *   • `boarded`        — no live session to take it, but it is DURABLY PERSISTED. Surfaces later, never lost.
 *   • `dropped`        — a genuine failure to route: nothing durable will surface it. The ONLY value that
 *                        warrants alarm.
 *   • `suppressed-duplicate` — a LIVE recipient exists but the live nudge was deliberately withheld because
 *                        the recipient already saw this same content. Board task still filed, but distinct
 *                        from `boarded` — see the decision record for why.
 *
 * @decision fc9a27d5 — replaces the old ambiguous boolean `delivered`; never collapse
 *  `suppressed-duplicate` back into `boarded` — only `dropped` warrants alarm, the other four
 *  values are all durably routed.
 */
export type DeliveryStatus = "delivered-live" | "queued" | "boarded" | "dropped" | "suppressed-duplicate";

/** Append-only orchestration audit record (the manager↔worker timeline). */
export type OrchestrationEventKind =
  | "spawn_worker" | "message_worker" | "worker_report" | "stop_worker"
  // Card 00a6cdd6 (Code Review "B1"): audits a daemon-authored commit for a codex-harness worker's own
  // `done` report, filed IMMEDIATELY and UNCONDITIONALLY the instant the commit lands — before
  // precheckWorkerDone, the nochanges-with-commits check, or the eventual `worker_report`/
  // `worker_report_rejected` event get a chance to refuse or throw. `detail` carries {sha, fileCount,
  // subject}. Filed under workerSessionId/taskId like worker_report_rejected. Deliberately NOT added to
  // EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS — an
  // audit-only marker, not a lifecycle signal any of those four track; the worker's own turn already
  // registers as activity via its surrounding events regardless of whether this one is counted.
  | "codex_auto_commit"
  // Trigger checklists (`orchestration.triggerChecklists`): a worker report DELIVERED to a manager matched a configured
  // trigger and carried the project's playbook block in that same turn. `id` IS the firingId. Filed under the report's
  // worker/task and the delivering manager; `detail` carries {firingId, triggerId, file, gate, reportEventId,
  // playbook: "section"|"file"|"unavailable"}. OPEN STATE IS DERIVED from these rows (a fired row with no answered row for
  // its firingId, on a still-live worker) — no table, no migration. Audit-only; deliberately NOT added to
  // EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS.
  | "trigger_checklist_fired"
  // The manager's `checklist_answer` for a firing. `detail` carries {firingId, triggerId, answers, latencyMs}. Same bucket.
  | "trigger_checklist_answered"
  // A configured trigger was NOT evaluated for a report because its pattern exhausted its own step budget or the report's
  // aggregate budget — recorded so a budget skip is never a silent non-match. `detail`: {triggerId, reason, reportEventId}.
  | "trigger_checklist_skipped"
  // Audit trail for the `ssh_exec` tool: TWO rows per call sharing `detail.callId` — an `attempt` row
  // written before anything can throw, and an `outcome` row (refused / error / ran). An attempt row with
  // no outcome row means the daemon died mid-call. Audit-only; not a lifecycle signal.
  | "ssh_command_run"
  // Card 2897acc4: a session's OS process was found alive after a pty exit signal or a hard-stop kill
  // was believed to have ended it, filed by `SessionService.handleProcessSurvivedKill` (consumes
  // `PtyHostEvents.onProcessSurvivedKill`). `detail` carries {pid, trigger, identityConfirmed,
  // forceKilled, dead, reason} — `trigger` names which call site found it ("exit-reap" | "hard-stop" |
  // "recycle-predecessor"); `identityConfirmed` is false (never killed) when a command-line check could
  // not confirm the still-alive pid was genuinely this session's own (a reused pid, or an unrelated
  // process) — see `docs/decisions/2897acc4-command-line-identity-before-force-kill.md`. Deliberately
  // NOT added to EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/
  // REPORT_RESOLVED_EVENT_KINDS — same reasoning as `codex_auto_commit` above: an audit-only marker, not
  // a worker/manager lifecycle signal any of those four track.
  | "process_survived_kill"
  // A pty exited with no pid ever reported and no stop requested (node-pty's deferred ConPTY connect failed;
  // 1.2 enforces a fixed 5000 ms connect timeout). `detail` carries {code, elapsedMs, freeMemBytes,
  // possibleConptyTimeout}. Audit-only like `process_survived_kill` above: deliberately NOT added to the four
  // lifecycle kind sets.
  | "spawn_failed_no_pid"
  // Card 5b97da80: `ensureTrusted` degraded to writing the ~/.claude.json trust flags WITHOUT the
  // cross-process trust lock — its acquire attempt gave up (the lock stayed held by a confirmed-alive
  // holder, or an unexpected FS error), so the write proceeded unlocked (a possible-clobber risk, never
  // a refused/delayed spawn). Filed by `SessionService.handleTrustLockDegraded` (consumes
  // `PtyHostEvents.onTrustLockDegraded`). `detail` carries {reason} — the same human-readable string
  // `withTrustLock` already logs via `console.warn`. Deliberately NOT added to EVENT_TRIGGER_EVENT_KINDS/
  // GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS — same reasoning as
  // `process_survived_kill` above: an audit-only marker, not a worker/manager lifecycle signal any of
  // those four track.
  | "trust_lock_degraded"
  // Card ba22005b: a daemon-managed, fleet-shared background server child was recycled because its own
  // OS-sampled memory crossed a human-configured ceiling — a real host-process kill, filed as a
  // forensic/incident record, same bucket as `codex_auto_commit`. WHICH server and WHY stays documented
  // daemon-side only (this file ships to every end-user install) — see the daemon's own supervisor doc.
  // Filed under `managerSessionId: ""` (no owning session — mirrors `vault_index_lock_stale`/
  // `mainline_moved_outside_loom`'s own sentinel for a daemon-internal event). `detail` carries
  // {pid, measuredBytes, ceilingBytes, metric} — `metric` names which OS counter was sampled
  // ("PrivateMemorySize64" on win32, "VmRSS+VmSwap" on POSIX; working-set/RSS alone is NOT used on win32
  // since Windows trims a leaking process's working set under memory pressure, under-reporting exactly
  // the condition this exists to catch). Deliberately NOT added to
  // EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS — same
  // reasoning as `codex_auto_commit` above: an audit-only marker, not a worker/manager lifecycle signal
  // any of those four track.
  | "code_graph_memory_recycled"
  // Card ba22005b CR follow-up (product ruling): the memory ceiling is a leak BACKSTOP, not a thing that
  // may itself take the server down — if 3 consecutive respawns are STILL over ceiling at their own
  // first sample (the respawn achieved nothing: the ceiling is simply below the server's real working
  // size, a misconfiguration, not a live-growing leak), memory-based recycling STOPS for the rest of this
  // supervisor lifetime and the over-ceiling child is left running. `detail` carries {pid, measuredBytes,
  // ceilingBytes, metric, consecutiveUnproductiveRecycles}. A later ceiling change re-arms it (a fresh
  // `code_graph_memory_recycled`/this pair can fire again). Same `managerSessionId: ""`/privacy posture
  // as `code_graph_memory_recycled` above, and deliberately excluded from the same four kind-groupings
  // for the same reason.
  | "code_graph_memory_recycle_suspended"
  // Manager→worker REDIRECT (orchestration `worker_redirect`): the "land it NOW" escalation — END the
  // worker's CURRENT turn (a single Esc cancel) + flush/SUPERSEDE its queued direction + deliver ONE
  // authoritative instruction as the next turn. Parent-scoped exactly like message_worker/stop_worker.
  // Filed under the owning MANAGER (workerSessionId = the steered worker); `detail` carries whether the
  // redirect delivered live or queued. The flushed durable messages resolve as session_message_delivered
  // with reason "superseded" (so the done-guard + boot-recovery never re-drive them).
  | "redirect_worker"
  | "recycle_begin" | "recycle_complete"
  // A recycle's fresh successor row failed to spawn (a synchronous pre-pty throw, card 6ca4155f) — the
  // audit trail `recycle_begin`/`recycle_complete` alone don't cover: a `recycle_begin` with no matching
  // `recycle_complete` is ambiguous between "still running" and "failed", and nothing records the error
  // or which successor id it was. `detail` carries { recycledFrom, failedSuccessorId, error }, plus
  // `cancelledWakes` (worker recycle only — the count of the hard-killed predecessor's own pending wakes
  // cancelled in the same catch, see this kind's own `@decision 08320d02` note below). Filed under
  // whichever identity stays LIVE and queryable after the failure — the owning MANAGER for a
  // worker recycle (workerSessionId = the failed successor, taskId set), or the PREDECESSOR itself for a
  // manager/Lead self-recycle (its own row is restored to/stays `live`; the failed successor row is
  // archived off the rail and never becomes a queryable identity) — never the failed successor, which
  // would make this discoverable only by timestamp proximity to a bare `recycle_begin`.
  // @decision 08320d02 — never file this under the failed (never-live, archived) successor's own id.
  | "recycle_failed"
  // @decision e07b1b1a — a manager/platform `recycle_failed` successor never reverses the fleet
  // reparented onto it at spawn time on its own; only these three kinds attest to the actual outcome
  // (recovered / still unresolved / resolved late after an unresolved alert already fired).
  | "recycle_fleet_recovered" | "recycle_fleet_unresolved" | "recycle_fleet_resolved"
  // @decision 08c81809 — the settle loop that would have decided recovered-vs-unresolved never ran at
  // all (lost to a daemon restart mid-window, before the in-memory `settleRecycleHandoff` poll loop
  // resolved).
  //
  // Filed by the boot-time `reconcileStrandedRecycleSettles` ONLY when NEITHER the successor
  // (no engine id — never reached SessionStart) NOR the predecessor (itself unresumable) can serve as an
  // automatic fleet owner. Distinct from `recycle_fleet_unresolved` on purpose: that case still has a
  // live predecessor watching and the loop still running; this one has neither.
  | "recycle_fleet_stranded_across_restart"
  // @decision a4c5f234 — the both-dead halted-lineage consolidation marker. `managerSessionId` = the
  // predecessor (consolidated target); `detail` carries { deadSuccessorId, childSessionCount, workers }.
  // @decision 4775165f — IS an EVENT_TRIGGER_EVENT_KINDS member (reverses a4c5f234's own exclusion —
  // see that record's amendment) now that it's the sole page for a consolidated predecessor.
  | "recycle_split_lineage_consolidated"
  // @decision 5a56bb0a — the durable marker that a recycle successor was administratively retired
  // (unlinkAndArchiveDeadRecycleSuccessor), not genuinely broken; resume()'s chokepoint refuses an
  // automatic caller only when this + resumability:"dead"+archivedAt all agree. `workerSessionId` = retired successor.
  | "recycle_successor_retired"
  // Card f1969787 — a manager recycle's OWNERSHIP-TRANSFER steps (reparenting live workers/wakes/
  // questions/event-trigger+poll+webhook targets/pending-owner-message/cap-queue, plus the pending-queue
  // carry) are retried once; this fires only when at least one is STILL failing after that retry. Unlike
  // every other recycle_* kind, the predecessor is deliberately NOT retired when this fires — stopping it
  // would strand whatever didn't transfer under a now-dead owner, which is the exact defect this card
  // fixes (see `recycleManager`'s own doc). `managerSessionId` = the successor (mirrors `recycle_complete`'s
  // filing identity — both managers stay live and queryable). `detail` carries { recycledFrom, gen,
  // failedSteps: string[], strandedWorkerIds, strandedQuestionIds, strandedWakeIds, failedMessageRefs }.
  // Deliberately NOT added to EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/REPORT_RESOLVED_EVENT_KINDS —
  // mirrors `recycle_fleet_unresolved`'s posture; no wake-mode trigger should fire off this.
  | "recycle_ownership_transfer_failed"
  // The resolution marker for the halt above, filed by `recycle_reattempt` once a retry goes clean and
  // settles forward. `detail` carries { successorId, gen }.
  //
  // @decision dfc3b014 — never let a halt resolve by nulling `recycled_from` when the successor remains
  // the genuine forward owner; file this marker instead, so `currentHaltedSuccessor` stops matching.
  | "recycle_ownership_transfer_resolved"
  // Card 8d8a3647 — `recycleManager` REFUSED a recycle because `old` IS ITSELF a currently-unresolved
  // halted recycle successor (`currentHaltedSuccessor(predecessor)?.id === old.id`) — i.e. a halted
  // successor tried to grow the lineage by one more hop while its OWN predecessor's handoff to it is
  // still split. Filed under the PREDECESSOR (`managerSessionId`), never the blocked session, so a
  // context-pressured B's blocked attempt is durably surfaced to the one party who can actually resolve
  // it (`recycle_reattempt`) rather than depending on A happening to look. `workerSessionId` = the blocked
  // session (B); `detail` carries { blockedSuccessorId, gen }. Deduped per episode by `recycleManager`'s
  // own guard: only the FIRST blocked attempt for a given (predecessor, blockedSuccessorId) pair files
  // this/nudges the predecessor — a repeat attempt while still unresolved is refused again but files
  // nothing more, so a context-full B retrying doesn't spam A.
  //
  // @decision 8d8a3647 — never fold into EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/
  // REPORT_RESOLVED_EVENT_KINDS — audit-only, same posture as `recycle_ownership_transfer_failed`'s own
  // sibling kinds; checked against all four, none apply.
  | "recycle_self_recycle_blocked"
  // Audit-only: `recycle_reattempt` retried a halted handoff and at least one category is STILL failing.
  // `detail` carries { successorId, gen, failedSteps: string[], failedMessageRefs, source? }. `source` is
  // absent for an ordinary `recycle_reattempt` retry; `"forward-settle"` (card 8d8a3647 ROUND 3) marks the
  // SAME shape filed instead by `recycleManager`'s own dead-predecessor forward-settle branch when it's
  // still split — a different caller, same observational posture, reused rather than a new kind.
  //
  // @decision dfc3b014 — never fold this into `currentHaltedSuccessor`'s id/gen match — a retry changes
  // neither, so this kind must stay purely observational.
  | "recycle_reattempt_failed"
  // Audit-only (Code Review ROUND 3): `recycle_reattempt`'s resolved branch delivered the handoff nudge to
  // the successor, but `enqueueDurableNudge`'s own `onOutcome` reported `dispatched:false` — the enqueue
  // itself never landed (not even durably). The ownership transfer + resolution marker are UNAFFECTED;
  // this names only the one thing that didn't survive. `detail` carries { successorId, handoffNote }.
  | "recycle_reattempt_handoff_undelivered"
  // @decision 4ee527d1 — the durable, EPOCH-scoped marker (not permanent, unlike recycle_successor_retired
  // above) that a WORKER was deliberately retired; resume()'s chokepoint `Db.isWorkerRetirementActive`
  // epoch-compares this against `worker_retirement_lifted` below. See that record for the mechanism.
  | "worker_retired"
  // @decision 4ee527d1 — files ONLY by resume()'s own allowSuperseded override, ending the epoch the
  // worker_retired marker above started. See that record for the mechanism.
  | "worker_retirement_lifted"
  // @decision e6277d9c — worker_parked/worker_unparked are an EPOCH-by-seq park marker, audit-only: never
  // add them to a trigger/activity/report-resolved kind list.
  | "worker_parked"
  | "worker_unparked"
  | "worker_park_wake_deferred"
  // A pause hold on a worker a boot did not restart, its end, and the notice to the manager after the lift.
  // An epoch by seq like the park markers above: audit-only, in no trigger/activity/report-resolved list.
  // Card 717ac173, audit-only, in no trigger/activity/report-resolved list: a resume by hand that started, and a
  // final resume refusal its reader has been told of.
  | "session_claimed_by_hand"
  | "resume_held_told"
  | "worker_may_have_worked"
  | "first_prompt_lost_read"
  // Card c4734171: a first prompt recorded as taken whose conversation is not there. Audit-only, as above.
  | "first_prompt_lost_after_taken"
  | "worker_held_by_pause"
  | "worker_pause_hold_ended"
  // A respawn on the same card took the held worker's place: off the held lists, still never started automatically.
  | "worker_pause_hold_replaced"
  | "worker_pause_lift_notified"
  // Card dc13bcf1 — a MERGED worker's conversation was forked onto a fresh worktree/branch bound to a
  // follow-up card (`worker_revive`). `workerSessionId` = the NEW (revived) session; detail =
  // {fromSessionId, toSessionId, taskId, commitSha}. Deliberately NOT a recycle_* kind: resume()'s
  // hasSuccessor/recycle_successor_retired refusals must never fire for the source row.
  | "worker_revived"
  | "merge_request" | "merge_done"
  | "merge_rejected"
  // A queued merge-gate confirm was CANCELLED before it was ever admitted (`gate_cancel`, card 8d585277,
  // or the automatic superseded-by-merge path) — card 361520a0, Half Four. Deliberately DISTINCT from
  // `merge_rejected`: no verdict was reached, the branch was neither merged nor rejected, so this must
  // never be read as a rejection. Filed under the confirming MANAGER (managerSessionId = its id);
  // `detail` carries { cancelled: true, cancelKind, cancelDetail, gateCap, concurrentGates,
  // concurrentGatesMax } — mirrors `worker_gate`'s own `{cancelled:true}` shape for the analogous
  // worker-self-check cancel, which stays filed under its OWN kind rather than a failure kind for the
  // identical reason. Deliberately excluded from `EVENT_TRIGGER_EVENT_KINDS` (a cancel is not something a
  // user automation should fire on) and from `GATE_HISTORY_KINDS` (mirrors `merge_rejected`, which is
  // also excluded there).
  | "merge_cancelled"
  // @decision 1ac74580 — never emit this any earlier than the one irreversible landing write (solo
  // squash / batch fast-forward); an earlier emission re-creates the false "may need to be redone"
  // escalation this kind exists to remove. `detail` must never carry a `branch` field.
  | "merge_landing_started"
  // @decision b4080777 — never emit for the `unverified` outcome (it may have landed), and never reuse
  // `merge_rejected` for this instead — that kind drives a user webhook, a companion push alert, and the
  // web fleet "latest merge" display, all wrong for a refusal a real fallback confirm may still supersede.
  | "merge_landing_aborted"
  | "build_gate" | "kill_switch" | "schedule_fired"
  // Merge-gate TRANSIENT-KILL auto-retry (card bcba83a1): `build_gate` failed with a retry-eligible
  // classification (an OOM/SIGKILL, or the daemon's own gateTimeoutMs bound) — `build_gate_retry_attempt`
  // marks that the one auto-retry is about to run (`detail.priorClass`), `build_gate_retry` records its
  // outcome (`detail.passed`). A genuine non-zero exit never fires either — see classifyGateFailure.
  | "build_gate_retry_attempt" | "build_gate_retry"
  // Card 344ce950 (single-file) / 67030bb9 (bounded multi-file — the KIND NAME itself is unchanged on
  // purpose: this is a durable, already-persisted event-kind string, and renaming it for the multi-file
  // widening would split existing history against new rows for zero functional benefit; read `retriedFile`
  // itself, a comma-joined list of names on a multi-file retry, single bare name on the original N=1 case,
  // to tell which shape a given row is): distinct from the transient-kill retry above — fires on a
  // "genuine" (clean non-zero exit) test-step failure that names up to `MULTI_FILE_RETRY_MAX` identifiable,
  // re-runnable files together (see gate-runner.ts's `identifyRetriableTestFiles`), rather than re-running
  // the whole gate. Audit-only (like `build_gate_retry_attempt`, deliberately excluded from
  // GATE_HISTORY_KINDS — the outcome is folded onto the SAME `build_gate` row via
  // `retriedFile`/`retryPassed`, never a second history row). `detail` carries { retriedFile, retryPassed,
  // priorFailingTest }.
  | "build_gate_single_file_retry"
  // Card 2ec00f6a: attempt 1's OWN verdict, written the instant a single/multi-file retry is DECIDED and
  // BEFORE that retry's own `runExclusive` re-queue. Without it a failed attempt 1 left no durable trace
  // until the retry settled (live specimens: batch `36c08174`, 29.5 min attempt 1 then an 87 min re-queue;
  // solo `ff93dce4`, 253 s attempt 1 re-queued as attempt 2). `detail` carries { attempt:1, passed:false,
  // durationMs, failingTest, retriedFile }. Audit-only — like `build_gate_single_file_retry`, deliberately
  // NOT in GATE_HISTORY_KINDS (the outcome still folds onto the ONE `build_gate` row) nor
  // EVENT_TRIGGER_EVENT_KINDS.
  | "build_gate_single_file_retry_attempt"
  // A scheduled fire FAILED to spawn (startManager/startAuditor threw). The durable mirror of
  // `schedule_fired`: without it a spawn failure ONLY hit stderr, so a cadence could silently never run
  // with no surfaced reason. Filed under the SCHEDULE id (managerSessionId = the schedule — no session was
  // spawned to key it to); `detail` carries { scheduleId, cron, kind, error }. The slot is already claimed
  // (claim-before-spawn), so this never re-fires; the schedule stays enabled (a transient spawn failure
  // must not permanently disable a cadence — only the deleted-agent case disables).
  | "schedule_fire_failed"
  // A due fire was HELD BACK by a budget gate (manager cap / auditor budget) rather than fired (board
  // card 53edd8d5 — the manager-cap starvation fix). Filed under the SCHEDULE id like
  // `schedule_fire_failed` (managerSessionId = "", no session was spawned); `detail` carries {scheduleId,
  // cron, kind, reason}. Emitted ONLY on a TRANSITION into deferred (first defer, or the reason changing)
  // — never once per tick for a schedule that stays blocked for the SAME reason, which would flood the
  // event log for a schedule starved for hours. The schedule row's own `lastDeferredAt`/
  // `lastDeferredReason` (Db.markDeferred) are the queryable CURRENT-state mirror of this event; both
  // clear on the schedule's next successful fire (Db.markFired). The slot is NOT claimed (unlike a
  // failed spawn) — a deferred schedule stays due and is retried next tick like the pause/usage-limit gates.
  | "schedule_fire_deferred"
  // A schedule's `next_fire_at` was found in the PAST at boot-time reconcile (`Scheduler.start()`) — the
  // daemon was down across its due slot, so the occurrence was SKIPPED, never caught up (board card
  // f9802e9f — Scheduler.start()'s own doc comment carries the decision guard for why). Filed
  // under the SCHEDULE id like `schedule_fire_failed`/`schedule_fire_deferred` (managerSessionId = "", no
  // session was spawned); `detail` carries {scheduleId, cron, kind, dueAt, reason} — `dueAt` is the
  // ORIGINAL due time (captured before the reconcile advances `next_fire_at` forward), `reason` is
  // "daemon down" (the only cause a boot-time reconcile can distinguish). The schedule row's own
  // `lastDeferredAt`/`lastDeferredReason` are stamped with the SAME miss (reusing the columns/badge a
  // budget/owner-gate defer already uses) and clear on the schedule's next successful fire (Db.markFired),
  // same as `schedule_fire_deferred`. Never emitted for a DISABLED schedule — it was never due regardless
  // of daemon uptime, so nothing was missed.
  | "schedule_fire_missed"
  // worker_report(done) PRE-CHECK refusal (board cards 907b9f50, dcb25bd9, 50162e6b): a worker reported
  // done but was refused at the source — `detail.reason` discriminates: "uncommitted" (UNCOMMITTED work
  // in its worktree, + the named files) or "pending-direction" (UNRESOLVED manager direction still
  // queued, + `queued` count, `msgIds` of the still-unresolved queued messages, and `repeat` — whether
  // this is the SAME unconsumed set already named in the worker's last rejection for this task, vs a
  // fresh one). Either way the task is kept in_progress (not moved to review). Composes with the
  // divergent-branch merge_rejected.
  | "worker_report_rejected"
  // Card 92cb981d: closes a HELD pending-direction refusal — `detail.outcome` is "filed" (the daemon re-filed
  // the held done), "refused" (the replay was itself refused), or "superseded" (the worker amended it first).
  // Audit-only marker, same posture as worker_report_rejected's own membership below.
  | "worker_report_held_resolved"
  | "wake_scheduled" | "wake_fired" | "wake_dropped" | "idle_report" | "idle_escalated"
  // Context-recycle ESCALATION (ContextWatcher): a context-heavy manager (over `recycleAtContextRatio`)
  // slept through `maxUnansweredRecycleNudges` consecutive recycle nudges without handing off → the
  // watcher escalates to the human instead of nudging into the void. The context twin of `idle_escalated`:
  // the human-facing signal attention.ts derives an alert from (there is no daemon-side notification).
  // Filed under the MANAGER (managerSessionId = m.id); `detail` carries { reason, unanswered, pct }.
  // Emitted EXACTLY ONCE per session — the manager's nudge policy flips 'watching'→'escalated', which the
  // policy gate skips on the next tick; a recycled successor is a fresh row, so it re-arms naturally.
  | "context_escalated"
  // Manager BLIND-TURN advisory (ContextWatcher, card fdf1291f): a LIVE manager has been `busy` in a
  // single uninterrupted turn (no Stop, so `ctxInputTokens`/`ctxUpdatedAt` never refresh — see
  // context-watcher.ts's own doc) past `managerBlindTurnMinutes`, confirmed to be genuinely still
  // consuming tokens (not merely hung) via `session_usage_samples`, which the UsageSampler fills on its
  // OWN 5-minute timer independent of any turn boundary. The context-recycle ratio check is BLIND to this
  // manager precisely because it never reached a Stop — this is the SECOND, turn-boundary-independent
  // input that lets the watcher see it anyway. `detail` carries { minutesBusy, tokensSinceLastKnown,
  // sampleCount }. A SOFT, informational signal like `worker_stuck` — never a turn interrupt (the
  // busy-gated stdin queue can't reach a manager that isn't hitting a turn boundary either). Filed under
  // the MANAGER (managerSessionId = m.id). Emitted ONCE per episode — de-duped via
  // `getLatestEventForManagerByKind`, re-arms once a Stop finally lands (advances `lastActivity` past
  // the stamped event, mirroring `worker_stuck`'s own episode boundary).
  | "context_blind_turn"
  // EMERGENCY context-recycle INTERRUPT (ContextWatcher, card 9f279c7b, Trigger A): a LIVE manager's last
  // known `ctxInputTokens` reading crossed `emergencyRecycleAtContextRatio` (the harder floor above
  // `recycleAtContextRatio`), and ContextWatcher bypassed the busy-gated nudge queue entirely —
  // `SessionService.redirectManagerForEmergencyRecycle` flushed+superseded any queued direction, enqueued
  // an authoritative hand-off directive, and (if the manager was busy) sent a single Esc to interrupt its
  // current turn. `detail` carries { pct, delivered, interrupting } — the honest `EnqueueResult` outcome,
  // never collapsed to a bare "sent" bit (card 9f279c7b DoD-5: do not inherit `49fdcbbc`'s bug). Filed
  // under the MANAGER (managerSessionId = m.id). Emitted AT MOST once per still-current reading — de-duped
  // via `getLatestEventForManagerByKind` against `ctxUpdatedAt`, re-arms once a fresh Stop lands (a new
  // reading) or the manager recycles (a brand-new session id). A REFUSAL (e.g. the target project's repo
  // is inside an active merge-danger window) never appends this event at all — see
  // `redirectManagerForEmergencyRecycle`'s own doc for the retry-next-tick policy that follows from that.
  | "context_emergency_interrupt"
  // WORKER context-warning notice (ContextWatcher, card dacc6d9e, part B of epic 8c7dfc65): a LIVE
  // worker's `ctxInputTokens` reading crossed `workerContextWarnRatio`. Loom pushes
  // `[loom:worker-context-high]` to the OWNING MANAGER — informational only, never a nudge/interrupt to
  // the worker itself. Filed under the OWNING MANAGER (managerSessionId) with workerSessionId/taskId
  // set; `detail` carries { pct }. Emitted AT MOST ONCE EVER per worker session id — de-duped via
  // `listEventsForWorkerKinds` (any prior fire blocks forever for this session id, no per-turn re-arm
  // key); a `worker_recycle` re-arms naturally (fresh session id). Safe because `ctxInputTokens` only
  // grows while a session is live (auto-compact is owner-disabled) and this notice never touches the
  // worker's own busy/lastActivity/turnSeq — see `ContextWatcher.checkWorkerContextWarn`'s own doc.
  | "worker_context_high"
  // WORKER context-INTERRUPT (ContextWatcher, card dacc6d9e): a LIVE, BUSY worker's `ctxInputTokens`
  // reading crossed `workerContextInterruptRatio` (the harder floor above `workerContextWarnRatio`), and
  // ContextWatcher bypassed the busy-gated nudge queue entirely — `SessionService.
  // redirectWorkerForContextInterrupt` enqueued an authoritative "commit now and report progress"
  // directive WITHOUT flushing the worker's own queue (its queue holds its MANAGER's direction, which a
  // Loom-originated interrupt must never silently discard) and, since the worker was busy, sent a single
  // Esc to interrupt its current turn. `detail` carries { pct, delivered, interrupting } — same honest
  // `EnqueueResult` shape as `context_emergency_interrupt`, never collapsed to a bare "sent" bit. Filed
  // under the OWNING MANAGER (managerSessionId) with workerSessionId/taskId set — the manager is told
  // about this interrupt directly, never only via the worker's own next report. Emitted AT MOST ONCE
  // EVER per worker session id (no re-arm key — mirrors `context_emergency_interrupt`'s own round-4 fix,
  // see c5b234aa/9f279c7b). A REFUSAL (the worker is idle, rate-limited, or a merge-gate/run_gate
  // self-check is live for it) never appends this event at all — see
  // `redirectWorkerForContextInterrupt`'s own doc for the retry-next-tick policy that follows from that.
  | "worker_context_interrupt"
  // @decision c00231e2 — never count a WORKER's give-ups toward this, never re-arm the one-per-episode
  // latch on the alarm callback's own delivery outcome, and never put message text into `detail`.
  | "give_up_recovery_escalated"
  // Busy-worker long-turn advisory (BusyWorkerWatcher): a LIVE worker has been `busy` in a single
  // uninterrupted turn past the `stuckWorkerMinutes` window. Filed under the OWNING MANAGER
  // (managerSessionId) with workerSessionId/taskId set; `detail` carries minutesBusy + reason. A SOFT,
  // informational signal (likely a long build/test gate) — not a hang detector, never a hard kill; the
  // manager decides whether to check on it. Emitted ONCE per episode (re-arms when the worker makes
  // progress, i.e. lastActivity advances).
  | "worker_stuck"
  // Context-EXHAUSTION detection (BusyWorkerWatcher, card 66ff7321): a LIVE worker's transcript tail
  // showed the terminal "Prompt is too long" api-error record — no Stop/StopFailure hook ever fires
  // for this failure (empirically verified), so this is TICK-detected, never hook-delivered. Filed
  // under the OWNING MANAGER (managerSessionId) with workerSessionId/taskId set; `detail` carries
  // { error? } (the raw api-error code, never required to equal a specific value — a future variant
  // must still be recorded, not silently missed). busy is cleared to false as a side effect of
  // detection (PtyHost.markContextExhausted), and the worker's pending queue is HELD, never drained,
  // until a worker_recycle (keeps the worktree/branch) or resume. Emitted ONCE per exhaustion episode
  // — `context_exhausted_at` itself is the de-dup latch (null again only on the next busy rising
  // edge), mirroring `worker_stuck`'s own episode-boundary convention.
  | "worker_context_exhausted"
  // Context-EXHAUSTION detection, manager/platform twin (ContextWatcher, card 66ff7321): same terminal
  // record, same tick-detected mechanism, for a LIVE manager or platform-Lead session instead of a
  // worker. Filed under the session itself (managerSessionId = its own id, no workerSessionId — there
  // is no owning parent to notify). No direct nudge (nothing above a manager to push into) — surfaced
  // via the SAME human-attention classification `context_escalated`/`context_blind_turn` already use
  // (companion/attention-push.ts `classify()` → "context-overflow") plus `lastError`, never a new push
  // channel. `detail` carries { error? }, same shape as `worker_context_exhausted`.
  | "manager_context_exhausted"
  // Context-EXHAUSTION detection, Companion (assistant-role) twin of `manager_context_exhausted` above:
  // same terminal record, same tick-detected mechanism. A DISTINCT kind on purpose — the web attention
  // surface and fleet pairing treat `manager_context_exhausted` as "a manager/Lead is exhausted, recycle
  // it", which is wrong for a Companion (no recycle path exists). Filed under the Companion's own
  // session id (managerSessionId = its id, no workerSessionId). The owner is told through a daemon-
  // authored inbox `notice` row, not through the (dead) Companion. `detail` carries { error?, noticeId? }.
  | "assistant_context_exhausted"
  // Outcome of the ONE Loom-authored owner chat message sent per Companion exhaustion episode (alongside
  // the inbox notice). Filed under the Companion's own session id. `detail` = { outcome: "sent" |
  // "no-binding" | "send-failed", channel?, reason?, noticeId } — never message or session text.
  | "assistant_exhaustion_chat_notice"
  // Outcome of the ONE automatic recycle the context watcher attempts per Companion exhaustion episode when
  // the owner opted that Companion in (`autoRecycleOnExhaustion`). Filed under the Companion's own session id.
  // `detail` = { outcome: "recycled" | "failed" | "superseded", noticeId, reason? } — never message or session text.
  | "assistant_auto_recycle"
  // MCP-silence watchdog (IdleWatcher, card d1521fca): a LIVE, non-recycled session whose MCP traffic
  // has gone quiet — one router stale while another stays recent (ASYMMETRIC), or every established
  // router stale at once (ALL-SILENT) — while the session itself shows no sign of having simply gone
  // idle with no turns. TWO shapes for WHO it's filed under, same convention `worker_stuck` above uses:
  // for a silent WORKER, `managerSessionId` is its OWNING manager and `workerSessionId` is the worker
  // itself; for a silent MANAGER or the Lead (no parent to notify), `managerSessionId` IS the silent
  // session's own id and `workerSessionId` is absent. `detail` carries { shape, staleRouters,
  // freshRouters, staleForMs, notifiedParent? | leadNotified?, leadBoardTaskId? }. Never auto-fixes (no
  // recycle/kill) — purely advisory, surfaced to the silent worker's parent manager, or to the Platform
  // Lead for a silent manager/Lead (`notifyMcpSilenceLead`, `sessions/service.ts`) — which reuses the
  // same still-open Platform board task across repeat notifications for one session (queried from this
  // event kind's own durable history, `listEventsForSession`, not a fresh task per notification) rather
  // than filing a new one each time. In-memory episode/pending tracking means a daemon restart
  // mid-episode can re-notify once more; accepted as harmless, same tradeoff this file already makes
  // elsewhere.
  //
  // @decision d1521fca — a worsening beyond a confirmed episode is still a second, distinct
  // notification gated by the full confirmation ladder (never an immediate re-notify), and a stale set
  // that's a subset of the confirmed one never notifies at all.
  | "mcp_silence_detected"
  // Worktree-vanished advisory (WorktreeVanishedWatcher, card 652d312f): a LIVE worker's own
  // `worktreePath` was found gone or git-broken (fs checks only — no git subprocess; see the watcher's
  // own doc for the three detected states and the one deliberately NOT detected). Filed under the
  // OWNING MANAGER (managerSessionId) with workerSessionId/taskId set; `detail` carries
  // { reason, worktreePath }. DETECT-AND-SURFACE ONLY — never auto-recovered; the manager decides
  // (worker_status, then worker_recycle or re-dispatch). Emitted AT MOST ONCE per live session id (no
  // episode reset — a vanished worktree doesn't self-heal the way a long turn resolves).
  | "worktree_vanished"
  // A manager self-service management action (assign profile / update agent / update or archive a
  // project / create or update a schedule). `detail.action` discriminates; audit trail for the
  // trust-boundary surface (managers ASSIGN existing capability sets + edit structure, never MINT).
  | "manager_manage"
  // Platform Lead cross-project message delivery (loom-platform `session_message`) — UN-scoped, above
  // the manager/worker tree. `workerSessionId` carries the TARGET session id (delivery only, never spawn).
  | "session_message"
  // Card c965fe76: the companion `session-steer` ACT lever's `session_steer` DECLINED to act because its
  // addressed target was `processState:"live"` but already superseded by a recycle successor — mirrors
  // `session_message`'s own `replacedBy`-carrying audit shape (`detail:{replacedBy}`), but under a
  // DISTINCT kind rather than reusing `redirect_worker`: a companion `session_steer` normally files
  // `redirect_worker` on a genuine delivery, and `redirect_worker` is a member of
  // `REPORT_RESOLVED_EVENT_KINDS` (report-resolution.ts) — filing it here, where NOTHING was actually
  // delivered, would falsely mark a target worker/manager's still-open report as resolved. Deliberately
  // NOT added to EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS
  // — an audit-only marker for a NON-delivery, never a lifecycle signal any of those four track (same
  // posture as `codex_auto_commit` above). BUT (the OTHER half of that same posture, easy to miss if you
  // only read the exclusions): IS in `DURABLE_AUDIT_EVENT_KINDS` (db.ts), alongside `session_message` and
  // `codex_auto_commit` themselves — an audit marker that a routine `deleteAgent` cascade silently erases
  // is not an audit trail; see `9f7f2b50`'s record for the classification.
  | "session_steer_dropped"
  // Manager→Platform UPWARD escalation (orchestration `platform_escalate`): a discovered Loom bug/friction
  // filed as a durable TASK on the reserved Platform board (the Lead's inbox). `detail` carries the origin
  // project, severity, and the created Platform task id. The ONLY cross-project write a manager may make
  // to the reserved Platform home — see `cross_project_message` below for the LINKED-peer-project channel.
  | "platform_escalate"
  // Platform Lead → escalation triage LINK (`project_task_create`'s `resolvesEscalation` param, card
  // ba04d607): records that a `platform_escalate` task's actual fix work was filed as a NEW task on
  // ANOTHER project's board. `taskId` is the ESCALATION's own id (not the destination's), so a lookup by
  // task_id resolves the link directly; `detail` carries { destinationProjectId, destinationTaskId }. Read
  // by `escalation_status` to DERIVE its `resolved` state from the destination card's own git-verified
  // merged state instead of asserting it from the Platform board's own terminal column — which only ever
  // proved the Lead finished TRIAGING, never that the underlying defect actually shipped.
  | "escalation_triaged"
  // Manager↔manager cross-project message (orchestration `peer_message`, board card 2349d90c) — a manager
  // messaging a LINKED peer project's LIVE MANAGER (never a worker/platform/auditor session). `detail`
  // carries { originProjectId, targetProjectId, targetSessionId, deliveryStatus }; managerSessionId is the
  // SENDING manager, workerSessionId (reused as the generic "other session" column) is the target manager
  // session when one was live, else empty. Gated server-side on `project_links` (owner-declared, human-only
  // — no MCP path can create a link) — a manager can reach ONLY a project the owner has explicitly linked.
  | "cross_project_message"
  // Platform Auditor finding (loom-audit `audit_file_finding`, P5): a transcript-review finding filed as a
  // durable TASK on the reserved Platform board. `detail` carries the severity, title, and Platform task id.
  // The ONLY write the read-and-file-only Auditor can make (it has no git/vault/config/spawn capability).
  | "audit_finding"
  // End-user Auditor improvement suggestion (loom-user-audit `audit_suggest_improvement`, End-User Platform
  // tier B3): the de-privileged twin of `audit_finding` — a transcript-review SUGGESTION filed as a durable
  // TASK on the USER'S OWN "Getting Started" home inbox (never the dev Platform board). `detail` carries the
  // severity, title, and the user-home task id. One of the workspace-auditor's two inert daemon-local writes.
  | "workspace_audit_suggestion"
  // ── Crash-recovery watchdog (CrashRecoveryWatcher) ─────────────────────────────────────────────
  // A resumable session's pty process died UNEXPECTEDLY while the daemon stayed healthy — i.e. NOT via
  // pty.stop() (graceful/idle/user-stop/recycle/merge-stop) and NOT a whole-daemon restart/crash (those
  // tear down the process, so no JS onExit runs → no event). Recorded at onExit time iff `intended===false`
  // (= the pty's `stopping` flag was unset). This is the DURABLE trigger the watchdog acts on; filed with
  // workerSessionId = the dead session (managerSessionId = its parent for a worker, else its own id).
  | "session_died"
  // A bounded crash-recovery auto-resume attempt. `detail` carries the 1-based attempt number + ok/error.
  // The PERSISTED counter (count of these since the last `session_recovered`) is what bounds the loop —
  // it survives a daemon restart (mirrors busy-worker's once-per-episode mark via the events table).
  | "session_resume_attempt"
  // A crash-recovered session has stayed stably LIVE long enough after a resume → the episode is closed and
  // the attempt counter RESETS (the next death starts fresh). The high-water reset marker for the counter.
  // Also filed (detail.reason === SESSION_RECOVERED_REASON_INTENDED_STOP) when a deliberate stop ends an
  // OPEN episode — it closes the episode, it does NOT mean the session came back.
  | "session_recovered"
  // CRASH-LOOP SAFETY: after N (crashRecoveryMaxAttempts) re-deaths the watchdog STOPS auto-resuming and
  // escalates LOUDLY instead of looping forever. Filed ONCE per episode; ALSO stamped on the session's
  // lastError so Mission Control surfaces it role-agnostically (a dead manager has no parent to nudge).
  | "session_recovery_abandoned"
  // STRAND BACKSTOP (incident 22a44352): a worker called worker_report while its parent manager had already
  // EXITED (idle-reaped after dispatching its last worker), so the framed report reached NOBODY
  // (`delivered:false`) and the completed branch sat unmerged. This is the durable wake trigger — the SECOND
  // trigger the CrashRecoveryWatcher acts on, keyed on `delivered:false` rather than process-death: it
  // bounded-auto-resumes the exited manager (same attempt-cap/escalation machinery as `session_died`) so it
  // consumes the report and runs review→gate→merge. Filed under the MANAGER (workerSessionId = its id, so
  // listEventsForWorker retrieves it; managerSessionId = its parent or its own id); `detail` carries the
  // reporting worker + task. Recorded by recordUndeliveredReport ONLY when the manager is exited (a
  // live-but-busy manager's queue drains on its next turn — not a strand) and not usage-limit parked.
  | "worker_report_undelivered"
  // EXITED-WITHOUT-REPORT (board card 84151b99): a worker's pty exited UNEXPECTEDLY (intended===false —
  // not a manager-issued worker_stop/recycle/merge) while its task was STILL in_progress, i.e. it never
  // called worker_report at all. The idle nudge (notifyManagerOfIdleWorker) only fires on a busy→false
  // EDGE, but a fast/first worker can exit before that edge ever lands (a pty exit routes through onExit,
  // NOT the onBusy callback) → the manager would see a silent idle (or nothing) and have to self-rescue via
  // worker_transcript. This is the DISTINCT, DURABLE signal that the worker is GONE and will never report:
  // filed under the MANAGER (managerSessionId = the parent, workerSessionId = the dead worker), `detail`
  // carries the worker's branch. Recorded by notifyManagerOfExitedWorker from the onExit hook; paired with
  // a [loom:worker-exited] nudge enqueued to the (live) manager. Sibling of `worker_report_undelivered`
  // (report reached nobody) — this is "no report at all".
  | "worker_exited_without_report"
  // ORPHANED-FLEET STRAND BACKSTOP (card 6cd3ce9e): a manager/platform session EXITED (any cause —
  // a deliberate stop, an interrupt, an unexpected death) while it still owned ≥1 LIVE worker/child
  // session. Auto-archive-on-exit (index.ts onExit) would otherwise silently move it to Archive —
  // off every rail/god's-eye list (listSessions/listWorkers exclude archived rows) — leaving those
  // workers live+busy with NO live parent to review/merge/stop them, invisible until a human happens
  // to notice. This is the durable alert SessionService.archiveOnExit files INSTEAD of archiving in
  // that case (the row stays on the live rail, exited-but-unarchived — still resumable, still
  // visible); `detail` carries { count, workerIds }. The synchronous, already-dead-pty twin of
  // end_me's "live-workers" REFUSAL gate (which blocks a VOLUNTARY self-stop up front) — here the
  // pty is already gone, so there's nothing left to refuse; only the row's visibility can be saved.
  | "manager_exited_with_live_workers"
  // DURABLE QUEUED-MESSAGE INBOX (card 2ca18433): a down/cross-tree message (message_worker /
  // session_message) that could NOT be delivered as a turn at send time — the recipient was busy, so it
  // was HELD in the recipient's in-memory FIFO (`delivered:false`). That FIFO dies with the process, so a
  // sender death or a daemon restart before the recipient's next turn boundary would SILENTLY DROP it
  // (it lost a P1 dispatch twice). This event PERSISTS the held message so it survives both: filed under
  // workerSessionId = the RECIPIENT (managerSessionId = the SENDER), `detail` carries { msgId, text,
  // sender }. Recorded by SessionService's messaging helpers ONLY on the queued (delivered:false) path —
  // an immediately-delivered message is already a live turn and needs no persistence. The boot scan
  // (recoverUndeliveredMessagesOnBoot) re-enqueues every still-unresolved one onto its resumed recipient
  // and surfaces stuck outbound ones to the resumed sender. PAIRED with its resolution marker below.
  | "session_message_queued"
  // The resolution half of `session_message_queued`: the held message was finally HANDED to the recipient
  // — drained as a turn at its next Stop, or consumed via inbox_pull. `detail.msgId` matches the queued
  // event; a queued event with NO matching delivered event is "still undelivered" (the boot scan's work
  // set). Also filed by the boot scan to RETIRE a queued event whose recipient is gone/superseded (carried
  // forward by recycle, or unrecoverable) so the undelivered set can't grow without bound (detail.reason).
  | "session_message_delivered"
  // A message's own IN-SESSION retry budget (GIVE_UP_REQUEUE_LIMIT, pty/host.ts) was exhausted after
  // repeated GIVE-UP RECOVERY. Deliberately INDEPENDENT of `session_message_delivered` (that marker is
  // stamped optimistically before give-up detection resolves) — consult both, don't infer "never
  // dropped" from delivered alone. `detail` carries { msgId, rootMsgId, chainDepth,
  // outcome: "reminted" | "parked" | "confirmed-after-park" | "deferred", remintedAs? }. Card 3d72900f:
  // `outcome:"deferred"` is the manager/platform-only shape — `handleKickoffGiveUpExhausted`'s manager/
  // platform branch writes it (with an additive `origin:"kickoff"` and `role:"manager"|"platform"` in
  // the same detail) the instant it defers a still-within-window drop, BEFORE arming the in-memory-only
  // recheck timer, so `escalateDeferredManagerKickoffAtBoot` has something durable to resume from across
  // a restart; it carries no `remintedAs` (managers never re-mint — see the manager carve-out's own doc).
  // @decision ccb407eb — never infer "never dropped" from `session_message_delivered` alone; consult
  //  this event too. A re-mint resets budget/increments chainDepth, never re-runs the same loop. A
  //  "parked" event with no later "confirmed-after-park" is NOT proof the message never landed.
  | "session_message_gave_up"
  // Card 351f2234: a durable queued row stamped `neverWritten` (queued while the recipient had no pty) has
  // had its FIRST redrive handed to a pty; `detail` carries { msgId }. Any later redrive of that msgId is
  // write-attempted-ambiguous and keeps the possible-duplicate tag.
  | "session_message_redrive_attempted"
  // Card ab3c965d: a MANAGER's turn-1 kickoff exhausted its give-up budget with no re-mint (managers are
  // excluded from `handleKickoffGiveUpExhausted`'s re-mint ladder — see that method's own doc) and no
  // parentSessionId to notify (no spawn path ever sets one for role="manager"). Filed under BOTH
  // managerSessionId AND workerSessionId = the manager session itself (mirrors `claude_boot_dialog_stuck`'s
  // own parentless-manager convention, so `listEventsForWorker` can find it for dedup). `detail` carries
  // { msgId, rootMsgId, role: "manager" | "platform", parentNudged: false, leadNotified, leadBoardTaskId? }
  // — always `parentNudged:false` (neither role ever has a parent), so `companion/attention-push.ts`'s
  // `classify()` surfaces this unconditionally to the owner-attention surfaces (same gate
  // `claude_boot_dialog_stuck` uses). Card 5c2f8108 widened this from manager-only to also cover role
  // "platform" (the Platform Lead's own turn-1 kickoff) — `leadNotified` is always `false` for that role
  // (there is no higher Lead to escalate a Lead's own drop to; `notifyLeadOfParentlessManagerIssue` is
  // never called for it), unlike a manager's drop, which gets a best-effort Platform-Lead escalation on
  // top of this event.
  | "manager_kickoff_dropped"
  // Card 5c2f8108: the RESOLVE half of the pair above — mirrors `claude_boot_dialog_stuck`/
  // `claude_boot_dialog_resolved`'s own pairing shape exactly, but keyed to a DIFFERENT signal
  // (`SessionService.handleKickoffDroppedResolved`, fired ONLY from `handleGiveUpConfirmed`'s own
  // content-match confirmation of this drop's own `rootMsgId` — never a bare completed-turn signal; an
  // IdleWatcher nudge, a boot continuation note, ordinary chat, or a StopFailure can all complete a turn
  // without the dropped kickoff's own brief ever landing, so none of those resolve this alert). Filed
  // under the SAME `managerSessionId`/`workerSessionId`/`taskId` convention as the paired
  // `manager_kickoff_dropped` row it resolves; `detail` is always `{}`. Never classified into the
  // owner-attention surfaces on its own (`companion/attention-push.ts`'s `classify()` returns null for
  // it, mirroring `claude_boot_dialog_resolved`). A manual recovery (re-sending the brief as a new
  // message) or a daemon restart between the drop and a late confirmation does NOT auto-clear this alert
  // — by design; dismiss it manually in that case.
  | "manager_kickoff_dropped_resolved"
  // Card b03e636c: the kickoff-confirm "broken" escalation actually fired — from any of THREE sites,
  // named by `detail.source`: `"immediate"` (`handleKickoffGiveUpExhausted`'s own immediate-park
  // branch, sent synchronously at park time when the plausible-confirm window has already elapsed),
  // `"timer"` (the in-memory `armKickoffConfirmRecheck` one-shot timer, fired later for a park still
  // inside its window), or `"boot"` (the boot-reconcile path, `resumeFleetOnBoot`'s
  // `escalateParkedKickoffAtBoot`) — keyed by `detail.rootMsgId` (the SAME chain id a
  // `session_message_gave_up` event carries). Filed so a LATER boot (this restart or a subsequent one)
  // can tell "already escalated" apart from "still pending" and never re-send the same notice for the
  // same root — before this card, `notifyManagerOfIdleWorker` dispatched via a bare `pty.enqueueStdin`
  // with no durable record of having fired at all. (Card 397ff972: renamed from `"park"` to
  // `"immediate"` — both the immediate-park branch and the boot path are states OF a park, so the
  // original name didn't distinguish which site actually fired.)
  | "kickoff_confirm_escalated"
  // ── Companion proactive heartbeat (CompanionHeartbeatWatcher, card 9488951e) ───────────────────────
  // A daemon-driven proactive turn was injected into the long-lived companion session: the watcher's
  // cadence came due and the session was LIVE + not rate-limit-parked, so a framed `[loom:heartbeat]`
  // turn was enqueued. Filed under the companion session (managerSessionId = the companion sessionId);
  // `detail` carries { intervalMinutes }. DEFAULT-OFF (no watcher armed unless a cadence is configured).
  | "companion_heartbeat_fired"
  // The heartbeat was DUE but SUPPRESSED rather than fired — `detail.reason` discriminates: "rate-limited"
  // (the session is parked on the usage cap → defer to the reset, never spam) or "pending" (a prior
  // heartbeat is still queued/unconsumed → don't stack a second). No turn is enqueued; the cadence retries
  // next due. The proactive twin of the wake-defer discipline; filed under the companion session.
  | "companion_heartbeat_deferred"
  // ── Companion RECURRING reminders (CompanionReminderWatcher, Companion Memory & Reminders Design
  // Surface 2 s3) ── the N-reminder generalization of companion_heartbeat_fired/deferred: a named cron
  // reminder came due and fired a framed `[loom:reminder]` turn (carrying its own route, or none) into
  // the companion session. `detail` carries { reminderId, cron, label }. Filed under the companion
  // session (managerSessionId = sessionId); also the RESTART-SEED source (seedLastFired reads the most
  // recent one per reminderId so a daemon restart never double-fires).
  | "companion_reminder_fired"
  // The twin of companion_heartbeat_deferred, per-reminder: a due reminder was SUPPRESSED rather than
  // fired — `detail.reason` is "rate-limited" or "pending" (a prior turn for the SAME reminder id is
  // still queued/unconsumed). `detail.reminderId` discriminates which reminder deferred. Emitted at most
  // once per defer streak per reminder (bounded log growth, mirroring the heartbeat).
  | "companion_reminder_deferred"
  // ── Companion zero-reply detector (card 48e8d289, split from dbba993f's DoD-4) ─────────────────────
  // CAUSE-AGNOSTIC detectability half of the 113-turns-silent-companion incident: an ENABLED companion
  // session completed `detail.turnsSinceLastReply` turns (>= `detail.threshold`) with no successful
  // `chat_reply` delivery in between — checked from `pty/host.ts`'s `onTurnCompleted` hook, scoped to
  // companion sessions (companion/reply-watch.ts `checkCompanionReplyHealth`). Filed under the companion
  // session (managerSessionId = sessionId); `detail` carries { turnsSinceLastReply, threshold, turnSeq }.
  // Emitted AT MOST ONCE per zero-reply streak (mirrors companion_heartbeat_deferred's once-per-streak
  // discipline) — a successful chat_reply resets the streak and re-arms the next one. Deliberately
  // excluded from EVENT_TRIGGER_EVENT_KINDS below (companion-internal mechanics, not general
  // orchestration lifecycle — same reasoning as heartbeat/reminder/alert-push) and carries NO owner-
  // facing delivery of its own (no chat_reply, no attention-push) — it is a durable log signal + a daemon
  // console warning only; surfacing it to the owner directly is a separate, human/manager decision.
  | "companion_zero_reply_detected"
  // Manager-driven ABSOLUTE permission-mode override (orchestration `worker_set_mode`, card 610abe29) —
  // the manual belt-and-suspenders recovery affordance above the spawn/resume auto-convergence
  // (cycleToMode) and the plan auto-heal (logLandedMode): a worker can never change its own mode
  // (Shift+Tab is a human TUI keystroke; ExitPlanMode/EnterPlanMode are disallowed for a worker), so a
  // manager drives it directly. Parent-scoped exactly like message_worker/stop_worker. `detail` carries
  // { target, landed } — the requested mode and the feedback-VERIFIED mode the cycle actually settled on
  // (may differ from target if the cycle gave up early). Filed under the owning MANAGER.
  | "set_worker_mode"
  // Manager-driven SUBMIT-ONLY/flush affordance (orchestration `worker_flush`, card 3e76ecad) — press
  // Enter on a worker's own composer without writing any new text, for a stranded composer that just
  // needs re-confirming (the third option alongside `message_worker`'s APPEND and `stop_worker`+respawn's
  // DISCARD). Parent-scoped exactly like set_worker_mode. `detail` carries { ok, reason?, confirmed?,
  // resumability } — see `pty.flushComposer`'s own doc for what each field means. Filed under the
  // owning MANAGER.
  | "flush_worker_composer"
  // ── Poll-job triggers (agent-tooling epic P3, PollService) ─────────────────────────────────────────
  // A poll job's fetch surfaced item(s) not present in the previous poll's snapshot, and they were
  // delivered as a (wake or spawn) kickoff. Filed under the TRIGGERED session (managerSessionId — the
  // woken session, or the freshly-spawned one); `detail` carries { pollJobId, itemCount, mode }.
  | "poll_fired"
  // A poll's fetch (through the P2 authenticated_request path) THREW — network/auth/rate-limit/timeout.
  // The durable mirror of `schedule_fire_failed`: session-LESS (no session exists to key it to, or the
  // existing one wasn't touched), filed with managerSessionId = "" ; `detail` carries { pollJobId, error,
  // consecutiveFailures }. Never disables the job (a transient failure must not kill a cadence) — backoff
  // instead (next_poll_at pushed out); only a deleted connection disables it.
  | "poll_fire_failed"
  // The FIRST successful poll of a job (cursorJson was null) — seeds the baseline item-id snapshot and
  // deliberately fires NOTHING (a fresh poll job must never replay the whole existing backlog as "new").
  // Session-less like poll_fire_failed; `detail` carries { pollJobId, itemCount }.
  | "poll_baseline_seeded"
  // MISCONFIG GUARD: `idPath` yielded no extractable id for a large fraction of this poll's items (a bad
  // path, or a feed whose items don't carry that field). Firing anyway would re-fire the SAME items every
  // tick forever (no id ⇒ no stable diff). This event marks the poll as SKIPPED (not advanced past
  // baseline) so the misconfiguration is visible instead of silently spamming; `detail` carries
  // { pollJobId, itemCount, withIdCount }. Session-less.
  | "poll_id_guard_tripped"
  // ── Event triggers (Loom Event Triggers subsystem, card f5d07121 — T2, EventTriggerService) ─────────
  // A trigger's watermark scan over `orchestration_events` matched its configured `eventKind` (+ optional
  // `projectId` scope) and the anti-hammer floor allowed it to actually deliver — a wake or spawn fired.
  // Filed under the TRIGGERED session (managerSessionId — the woken session, or the freshly-spawned one);
  // `detail` carries { eventTriggerId, matchedCount, mode }. Mirrors `poll_fired`.
  | "event_trigger_fired"
  // A trigger found matching event(s) this tick but its per-trigger `MIN_EVENT_TRIGGER_INTERVAL_MS` floor
  // (anti-hammer / anti-loop — several allowlisted kinds are self-retriggerable, e.g. a `spawn` on
  // `worker_report` produces a worker that itself emits `worker_report`) had not yet elapsed since
  // `lastFiredAt`. The matched event(s) are consumed (the watermark still advances) WITHOUT firing —
  // deliberately dropped, not queued, so a sustained burst can never build an unbounded backlog to release
  // all at once. Session-less (managerSessionId = ""); `detail` carries { eventTriggerId, matchedCount }.
  | "event_trigger_throttled"
  // ── Self-stop (agent MCP `end_me`, card 3b015fc7) — the no-successor sibling of recycle_me ──────────
  // A self-scoped session called end_me but one of its two safety gates tripped, so Loom REFUSED (did
  // NOT stop it). `detail.reason` discriminates: "queued-inbound" (unconsumed AGENT-kind direction still
  // queued — `detail.pending` is the count) or "live-workers" (a manager/Lead caller with ≥1 live worker/
  // child session — `detail.count` is the count). Filed under the CALLER (managerSessionId = its own id).
  | "end_me_refused"
  // end_me's two gates were both clear: the caller's own session was graceful-stopped (Ctrl-C×2, resumable,
  // no successor). Filed under the CALLER (managerSessionId = its own id) BEFORE the deferred pty.stop.
  | "end_me_complete"
  // ── attention-push signal-source prereqs (Companion attention-push lever, Lead fork 2b) ─────────────
  // A manager asked the human a decision (mcp/orchestration.ts `question_ask`, at its `db.insertQuestion`
  // chokepoint) — the durable, event-emit twin of the question row itself, so a tail-poll watcher (unlike
  // the alert-webhook's single-slot `Db.setEventListener`) can subscribe to "a decision is now pending"
  // without re-deriving it from `listOpenQuestions`. Filed under the ASKING MANAGER (managerSessionId);
  // `detail` carries { questionId, title }.
  | "question_asked"
  // A PENDING `question_ask` Request (any type) has sat unanswered past
  // `orchestration.staleRequestMinutes` — the request-AGE twin of `idle_escalated`/`context_escalated`,
  // keyed on `questions.created_at`. Filed under the ASKING SESSION; `detail` carries
  // { questionId, title, ageMinutes }. Emitted EXACTLY ONCE per request.
  // @decision 99d41588 — fires independent of any session's idle/suppression state; a suppressed
  //  manager can never get an `idle_escalated` for this, so this is the only alert path. No
  //  "cleared" event exists — re-check `state = 'pending'` rather than wait for one.
  | "request_escalated"
  // A still-PENDING `question_ask` Request had its title/body/options updated in place via
  // `question_amend` (card 5ea0153c) — the durable, event-emit twin of the amend write itself, mirroring
  // `question_asked`'s own doc above: a tail-poll watcher (attention-push) subscribes to "this decision's
  // content just changed" without re-deriving it from `listOpenQuestions`, so the owner gets re-notified
  // with the AMENDED wording instead of the ask sitting silently updated underneath a stale push. Filed
  // under the amending session (managerSessionId); `detail` carries { questionId, title } — `title` is the
  // POST-amend title (unchanged if only body/options were amended).
  | "question_amended"
  // Adds VISIBILITY ONLY at the idle watchdog's existing `nothingElseActionable` skip — no predicate,
  // nudge, or gating decision changes. Filed under the MANAGER/PLATFORM session; `detail` carries
  // { reason, totalNonTerminal, causeCounts: {...}, ownerBlocked, selfParked, classification,
  // questionIds, releasable: [{ questionId, taskIds }] }. Emitted once per quiet EPISODE.
  // @decision 275ac184 — VISIBILITY ONLY at the existing skip, never a predicate/nudge/gating change.
  //  Never infer `releasable` from the `ownerRequest` label — a labeled card can still be excluded
  //  (e.g. also deferred), so "answering N Requests releases M cards" can honestly read M=0.
  | "board_quiet_cause"
  // A `held` card was CLEARED (card 9b0373c0, Platform-Audit bb23d15a) — the un-brake audit trail. Emitted
  // from the ONE agent-facing choke point (`updateProjectTask`, mcp/tasks.ts — shared by `tasks_update` AND
  // the Lead's cross-project `project_task_update`) on an agent clearing its OWN agent-set hold (a
  // human-set hold is refused there, never reaches this event), and from the separate human-only REST route
  // (`POST /api/tasks/:id`) on a human clear via the UI. `detail` carries { clearedBy: "human" | "agent",
  // previousHeldBy: "human" | "agent" | null }. Filed under the ACTING session (managerSessionId = its id,
  // whatever role) when one exists, else "" (mirrors `schedule_fire_deferred`'s "no session was spawned"
  // convention) — the human REST route has no session at all.
  | "task_held_cleared"
  // A session's usage-limit PARK was just stamped (index.ts's `onRateLimited` hook, alongside the existing
  // `db.setRateLimitedUntil`/`armRateLimitDeadline` writes) — the event-emit twin of the rate-limit park,
  // for the same tail-poll reason as `question_asked` above (a global `rateLimitedUntil` column change has
  // no event of its own today). Filed under the PARKED session (managerSessionId = its id, worker or
  // manager); `detail` carries { until, deadline } (the resume-at ISO timestamp and the episode give-up
  // deadline, mirroring the two values the session row itself just received), PLUS an OPTIONAL
  // `detector: "stop_failure" | "weekly_text_sentinel"` naming which of pty/host.ts's two park sites fired
  // (card 33d5aef1 — the structured StopFailure{error:"rate_limit"} check vs the weekly/account TEXT
  // sentinel fallback). ⛔ `detector` is ABSENT on every row emitted before this field existed — a reader
  // MUST treat absence as UNKNOWN, never default it to either value, and never back-infer it from another
  // field (e.g. `resetsAtSeconds` presence loosely correlates but is not the same signal and must not be
  // used to relabel historical rows).
  | "session_rate_limited"
  // ── Usage-limit EPISODE lifecycle beyond the park (card 33d5aef1 — the park alone left "how did it end"
  // and "who cleared it" untraceable once the transient session columns/global latch reset). Filed under
  // the AFFECTED session (managerSessionId = its id, worker or manager) unless noted otherwise. ──────────
  // The episode's park cleared because its resume-at passed (RateLimitWatcher.resume() ONLY — the manual
  // clear routes below collapse resume+recovery into a single `rate_limit_recovered`, since they end the
  // episode outright rather than re-arming a watched recovery window). `detail` is empty — the session
  // row's own (now-null) `rateLimitedUntil` carried the specifics; this just marks WHEN the transition
  // happened, durably, past the point the column itself gets nulled again on a later re-cap.
  | "rate_limit_resumed"
  // The episode ended WITHOUT ever hitting the give-up deadline: either the watcher observed the resumed
  // turn complete cleanly (RateLimitWatcher.succeed()), or a human manually cleared the hold on one session
  // (`POST /api/sessions/:id/rate-limit/clear`) or globally (`POST /api/usage/clear-hold`, one event per
  // session actually resumed by that cascade). `detail` carries { actor: "watcher" | "manual_session_clear"
  // | "manual_global_clear" } — the manual paths do NOT go through the watcher's phased resume→succeed
  // state machine (they clear the park AND the episode deadline in one step), so they're recorded here
  // rather than as a separate `rate_limit_resumed`.
  | "rate_limit_recovered"
  // Card a33bdfc0: a human discarded a session's unsent raw-terminal draft from the session page
  // (`POST /api/sessions/:id/draft/discard`). `detail` is { actor: "human_rest", units, textLength, images }:
  // sizes only, never the draft's text.
  | "human_draft_discarded"
  // The episode's give-up deadline was exceeded before it ever cleared (RateLimitWatcher.bail() — either
  // still parked past the deadline, or recovering-but-hung past it) — auto-resume was abandoned; the
  // session is left with `lastError` naming the abandonment. The MOST INVISIBLE and MOST CONSEQUENTIAL
  // outcome named in the card: a silently-abandoned recovery previously left no trace once the deadline
  // column cleared. `detail` carries { deadline } (the give-up horizon that was exceeded). Watcher-only —
  // a manual clear can never "bail" (it always ends the episode as `rate_limit_recovered`).
  | "rate_limit_bailed"
  // The GLOBAL cross-session usage-awareness latch (`~/.loom/tmp/claude-usage.json`,
  // orchestration/usage-awareness.ts `recordClaudeRateLimit`) was (re)armed — fired alongside index.ts's
  // `onRateLimited` hook, immediately after its `recordClaudeRateLimit(...)` call. `detail` carries
  // { resetsAtSeconds?, mergedResetsAtSeconds? }: the first is this hit's OWN reset (present only when it
  // cleared the recency floor and the plausibility ceiling — see decideRateLimitPark); the second is the
  // reset the record actually holds after the merge (a longer earlier reset survives a later hit).
  // Filed under the session whose park triggered the (re)arm, same as
  // `session_rate_limited` — the latch is a single global file, but every arm is caused by ONE session's cap.
  | "usage_latch_armed"
  // The GLOBAL latch was DROPPED — `clearClaudeRateLimit()` fired. `detail.actor` discriminates the THREE
  // call sites: `"watcher"` (RateLimitWatcher.resume(), automatic — the reset passed on its own),
  // `"manual_clear_hold"` (`POST /api/usage/clear-hold`, session-less: managerSessionId = "" — a GLOBAL
  // human action not scoped to one session), `"manual_session_clear"` (`POST /api/sessions/:id/rate-limit/
  // clear`, filed under that session). This is the answer to the card's central forensic question — a
  // manual clear-hold while a process still holds stale credentials resumes it straight back into the cap,
  // and previously left no trace of WHO did it.
  | "usage_latch_cleared"
  // A `worker_spawn` was REFUSED because the account is already known-limited (sessions/service.ts's
  // `UsageLimitError` throw site, §19c awareness gate) — the audit twin of the returned error, so a refused
  // spawn is visible in the durable trail and not only in whatever caught the thrown error. Filed under the
  // BLOCKED MANAGER (managerSessionId = its id) with `taskId` set when the spawn was tasked; `detail`
  // carries { retryAfter?, agentId, parked: boolean } — `retryAfter` mirrors the structured deadline the
  // caller receives (absent in the degenerate race where the limit cleared between the check and the
  // throw); `parked` is whether this refusal ALSO armed the manager's own rate-limit park (true whenever
  // `retryAfter` is present — the existing side effect right above this throw site).
  | "worker_spawn_usage_blocked"
  // ── Companion attention-push (daemon-owned per-companion watcher — NOT a capability-registry lever;
  // see companion/attention-push.ts) — the push twin of companion_reminder_fired/companion_heartbeat_fired:
  // a subscribed fleet signal (see attention-push.ts's classify()) was pushed to the companion as a framed
  // `[loom:alert]` turn (immediate mode: one per source event; digest mode: one bundled turn covering many
  // sources, but still one `companion_alert_pushed` row PER underlying source event — see its doc). Filed
  // under the companion session (managerSessionId = sessionId); `detail` carries { sourceSeq, alertClass,
  // sourceKind } — sourceSeq is the source event's `orchestration_events.seq` (a never-reused monotonic
  // column, NOT sqlite's own reusable rowid — see db.ts's SCHEMA doc), and is ALSO the watcher's own
  // restart-reseed anchor (seedWatermark reads the max sourceSeq across a session's own
  // companion_alert_pushed events), mirroring companion_reminder_fired's seedLastFired role.
  | "companion_alert_pushed"
  // The push twin of companion_heartbeat_deferred/companion_reminder_deferred: a tick found the companion
  // rate-limit-parked or already carrying an unconsumed `[loom:alert]` turn, so nothing was pushed this
  // tick (the tail-poll watermark does NOT advance — the next non-deferred tick re-scans from the same
  // point). `detail.reason` is "rate-limited" or "pending". Emitted at most once per defer streak (bounded
  // log growth, mirroring the sibling watchers).
  | "companion_alert_deferred"
  // ── Companion binding revocation reconciliation (card d3f9b4d2) ───────────────────────────────────
  // A binding REST unbind left the proactive HOME naming a chat with no live binding left — the home is
  // cleared (never silently rerouted to a different chat) so the owner sees "no home" rather than a
  // revoked chat keeping receiving heartbeat/reminder/alert content. Filed under the companion session
  // (managerSessionId = sessionId); `detail` carries { channel, chatId } — the cleared route.
  | "companion_home_cleared"
  // The twin for a RECURRING reminder (reminders.ts): its own pinned route named a chat with no live
  // binding left after an unbind, so the route is cleared back to the session's always-live in-app
  // fallback (never rerouted to a different chat) rather than continuing to target an unreachable one.
  // Filed under the companion session; `detail` carries { reminderId, channel, chatId }.
  | "companion_reminder_rerouted"
  // ── Companion route-unbound delivery refusal (card 1b0df437) ─────────────────────────────────────
  // A `chat_reply`/deliverMedia attempt was refused with reason `route-unbound` (ChatGateway.
  // deliveryBlockReason — no live binding backs the target at all: a chatId-shape refusal, card
  // 94754bbe, or a route that was never bound / had its binding revoked, card d3f9b4d2). Unlike
  // `route-flagged-non-private`, there's no binding row to flag/surface, so this was otherwise
  // COMPLETELY silent while `onReplyDelivered` kept resetting the zero-reply streak every time. Filed
  // under the companion session (managerSessionId = sessionId); `detail` carries { channel, chatId }.
  // Emitted AT MOST ONCE per (session, route) — mirrors companion_zero_reply_detected's once-per-streak
  // discipline (ChatGateway.warnUnboundRouteRefused's process-lifetime dedup). Deliberately excluded
  // from EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS —
  // companion-internal diagnostic, not a general orchestration lifecycle signal (same reasoning as
  // companion_zero_reply_detected).
  | "companion_unbound_route_refused"
  // Scoped per-project DEPLOY (orchestration `deploy`, design [[Scoped Per-Project Deploy — Design]]
  // 13235b62): a manager ran its OWN project's HUMAN-configured `orchestration.deployCommand` (the
  // owner's opt-in-once trust decision — no per-deploy confirm). Filed under the CALLING MANAGER
  // (managerSessionId = its own id); `detail` carries { reason, ok, exitCode, signal, timedOut,
  // outputTail } — the manager-supplied reason plus the run outcome (a bounded stdout+stderr tail, same
  // shape as the build/DoD gate's own diagnostic capture). The audit trail for this trust-boundary
  // surface; never fired for a refused (unconfigured / rate-limited) attempt, which returns an error
  // with no host exec and thus nothing to audit.
  | "deploy"
  // Worker self-gate (orchestration `run_gate`, card 7f96aa09 — structural fix B for d5c5ccdf): a worker
  // ran its OWN project's `gateCommand` pre-merge, daemon-mediated and bound by the SAME `GateSemaphore`
  // cap as the merge/deploy gates (instead of an unbounded raw-Bash self-check). Filed under the CALLING
  // WORKER itself (managerSessionId = its own id — there is no separate manager owner for a self-scoped
  // op); `detail` carries { passed }.
  | "worker_gate"
  // Card 0e742b2a: one compute-host run (an extra-leg of a merge gate). Deliberately NOT a gate_history kind: a remote
  // verdict is never listed beside, or counted as, a local one. `detail` carries { where, outcome, passed, required, sha, treeSha, runId }.
  | "host_gate"
  // Cluster card 2: one named-job run on a compute host (attempt row `phase:"started"`, then the outcome row). `detail` carries
  // { opId, jobId, jobName, hostId, where, args (validated integers), phase, outcome, sha, durationMs }; never log content beyond the scrubbed tail.
  | "host_job_run"
  // Subordinate→lead relay (orchestration `notify_lead`, board card 2db23c4d) — an owner-facing
  // NON-manager session (role "assistant": the Companion, or any ideation/thought-partner rig sharing that
  // same role) relaying a message to ITS OWN project's live manager. The narrower, always-on sibling of
  // `cross_project_message` above (same-project only, no owner-declared link to check, no target param at
  // all). `detail` carries { assistantSessionId, projectId, targetSessionId, deliveryStatus }; managerSessionId
  // is the SENDING assistant session (mirrors cross_project_message's "sender in managerSessionId" audit
  // convention), workerSessionId (reused as the generic "other session" column) is the TARGET manager
  // session when one was live else "". The relay is framed as a subordinate CLAIM, never as attested
  // owner/human words — the recipient manager must independently weigh/verify it, same treatment class as
  // a worker_report.
  | "assistant_relay_message"
  // Card b68d1f5b DoD-1/DoD-2 — `PtyHostEvents.onPasteLengthLoss` fired: a `[Pasted text #N +M lines]`
  // placeholder landed in a session's recorded turn text with no known Loom write to explain it (see
  // `detectPastePlaceholderLengthLoss`'s doc, packages/daemon/src/orchestration/paste-tripwire.ts, for the
  // `gen`-aware discriminator that rules out a stale re-render before this ever fires) — the
  // human/raw-terminal-paste delivery gap `detectBarePastePlaceholderTripwire`'s own submittedText-based
  // check structurally cannot see. Filed under the AFFECTED session (managerSessionId = its parent
  // session's id if one exists, else its own id — mirrors `session_message_gave_up`'s "notify whoever can
  // act" convention), workerSessionId = the affected session itself; `detail` carries { token, statedLines,
  // estimatedBytesLost }. The durable audit trail for a loss Loom could only detect, never recover.
  | "paste_length_loss"
  // Card 47c11741 — `PtyHostEvents.onPasteTripwireGiveUp` fired: the bare-placeholder tripwire's own
  // one-shot RECOVERY re-injection (see `PASTE_RECOVERY_TAG`, paste-tripwire.ts) ALSO collapsed, and Loom
  // will not retry a second time (one-shot by design). Distinct from `paste_length_loss` above — THAT one
  // fires when Loom never wrote the lost text at all (the human/raw-paste gap); this one fires when Loom
  // DID write it (twice) and DID detect both collapses, but the automatic-recovery budget is exhausted.
  // Filed under the AFFECTED session (managerSessionId = its parent session's id if one exists, else its
  // own id — same "notify whoever can act" convention as `paste_length_loss`), workerSessionId = the
  // affected session itself; `detail` carries { token, engineSessionId }. The durable audit trail for a
  // give-up that used to terminate in a bare console.warn with no queryable record at all.
  | "paste_tripwire_give_up"
  // A "recognized replay" `[loom:prompt-mismatch]` detection never resolved within
  // `PROMPT_MISMATCH_RESOLVE_WINDOW_MS`. Distinct from `paste_length_loss` (Loom wrote the text; the
  // engine's own echo mismatched it). `detail` carries { gen, writtenHash, reportedHash, intendedLen,
  // recognizedGen, matchedLen, leadingRemainderLen, trailingRemainderLen, writtenAt }, plus an optional
  // `messageExcerpt` gated on LOOM_LOG_MESSAGE_CONTENT.
  // @decision f9b1ea00 — this row's `ts` IS THE GIVE-UP INSTANT, NOT the write instant (stamped
  //  600s later); never read it as write time or re-derive write time via a hash-keyed join —
  //  use `detail.writtenAt` instead, which recovers it by construction.
  | "prompt_mismatch_unresolved"
  // Card 2d8d2e42 — `PtyHostEvents.onRepeatedToolCall` fired: a session called the same MCP tool with
  // IDENTICAL arguments (same `argsHash` already logged on the `[mcp]` line) `count` consecutive times
  // within ONE TURN (no Stop boundary between them) — see `pty/repeated-call-tracker.ts`'s own doc for the
  // mechanism and why it's scoped to consecutive/one-turn rather than a cross-turn volume count. Defence in
  // depth behind card `45390f74`'s cheap primary fix (an anti-poll `note` on `gate_status`'s live reply) —
  // this fires regardless of whether that note was ever read, and generalized past `gate_status` to every
  // tool on every MCP router. Filed under the AFFECTED session (managerSessionId = its parent session's id
  // if one exists, else its own id — same "notify whoever can act" convention as `paste_length_loss`),
  // workerSessionId = the affected session itself; `detail` carries { tool, argsHash, count, threshold }.
  // Fires again at every subsequent multiple of `threshold`, not just the first crossing, so a runaway loop
  // keeps re-signalling instead of going silent after one shot.
  | "repeated_tool_call"
  // Card fedef6a0 — a codex session's `submitCodex` confirm-or-retry ladder (pty/host.ts's
  // `armCodexBusyStaleTimer`) exhausted its bounded retries with NO real busy-marker sighting since the
  // last Enter write — codex has no confirming hook, so this is the only signal that a turn's Enter may
  // never have registered at all. Filed under the AFFECTED session's manager (managerSessionId = its
  // parent session's id if one exists, else its own id — same "notify whoever can act" convention as
  // `repeated_tool_call`/`paste_length_loss`), workerSessionId = the affected codex session itself; `detail`
  // carries { attempts, maxAttempts }. Confirms only that no turn was ever observed to start — never that
  // the queued text was lost byte-for-byte (codex exposes no echo signal to check that against).
  | "codex_submit_unconfirmed"
  // Card 448f1b4a — a codex session's `live.bootReady` latch (ready marker + model-loaded +
  // trust-dialog-resolved, ALL together — see pty/host.ts's `CodexLive.bootReady` own doc) never fired
  // within its bounded fail-loud ceiling (`CODEX_BOOT_READY_TIMEOUT_MS`) — every message queued for this
  // session (any of this codebase's real `enqueueStdin` callers) stays frozen until boot completes or a
  // manager intervenes. Filed under the AFFECTED session's manager (same "notify whoever can act"
  // convention as `codex_submit_unconfirmed` above), workerSessionId = the affected codex session itself;
  // `detail` carries { timeoutMs, pendingCount }. Deliberately one-shot — a LATE boot-readiness still
  // resolves normally afterward; this only reports that the wait already exceeded the ceiling once.
  | "codex_boot_stuck"
  // Card 01160ae3 — claude's analog of codex_boot_stuck above: an unattended-role (see
  // pty/host.ts's LOOM_DRIVEN_ROLES) claude session never observed SessionStart within its bounded
  // fail-loud ceiling (`CLAUDE_BOOT_DIALOG_STUCK_TIMEOUT_MS`) — a known blocking-CLI-dialog family
  // (workspace-trust / MCP-server-enable / external-@import / an unknown future one) can hang an
  // unattended spawn indefinitely with no turn ever starting. DETECT + NOTIFY ONLY — never auto-answered.
  // Filed under the AFFECTED session's manager, workerSessionId = the affected session itself; `detail`
  // carries { timeoutMs, signatureName, role } — signatureName is a NAME only (e.g. "external-imports",
  // "enter-esc-footer"), never raw screen content. Deliberately one-shot, same as codex_boot_stuck.
  // @decision 01160ae3 — never a nudge to the AFFECTED session itself (see that record): it would be
  // typed into the live dialog and its Enter would confirm the dialog's highlighted option.
  | "claude_boot_dialog_stuck"
  // Card 543f1fb9: a kickoff or limit replay has waited behind unsent terminal text; filed once per hold.
  // workerSessionId = the held session; `detail.parentNudged:false` means only the owner can be told.
  | "held_turn_stalled"
  // Card b1da256d — the RESOLVE half of the pair above: `claude_boot_dialog_stuck` paired against a LATER
  // `claude_boot_dialog_resolved` for the same session, latest-wins, exactly like `merge_request`/
  // `merge_done`. Filed by `SessionService.handleClaudeBootDialogResolved`, fired from `pty/host.ts`'s
  // `deliverHook` the first time `Live.anyHookObserved` flips false→true for a given Live incarnation
  // (covers an on-time/late SessionStart AND a non-SessionStart first hook under READY_FALLBACK alike —
  // see that handler's own doc for why this is NOT scoped to the `SessionStart` case). A no-op (nothing
  // appended) when the latest event for this session isn't an unpaired `claude_boot_dialog_stuck`.
  // workerSessionId = the affected session itself, managerSessionId = `s?.parentSessionId ?? sessionId`
  // (same fallback as the stuck event); `detail` is always `{}` — nothing more to say than "resolved".
  // Never classified into the owner-attention surfaces (companion/attention-push.ts's `classify()` returns
  // null for it — a resolve clears an alert, it is never itself a fresh one) and never added to
  // `EVENT_TRIGGER_EVENT_KINDS`, for the identical reason.
  | "claude_boot_dialog_resolved"
  // Provenance of an EXPLICIT release of a mid-session modal hold (never the engine's own UserPromptSubmit release):
  // `detail` is { releasedBy: "human" | "manager" | "platform-lead", bySessionId: string | null, reason: string | null,
  // force: boolean, held: boolean, candidate: boolean }. Filed only when something was actually released. Never
  // classified into the owner-attention surfaces and never an event-trigger kind: it records a decision, it is no alert.
  | "modal_hold_released"
  // @decision 015fdb23 — `detail`: { role, scope: "<cwd>/.claude/skills", findings: {name,fields}[] };
  // one event per spawn. Detect + notify only, never strip. See record for the scope/classify rule.
  | "skill_permission_frontmatter_warning"
  // Card b987f086 — a codex spawn declared ≥1 capability the harness structurally cannot mount: either an
  // MCP server this session resolved is not `{type:"http"}` (codex has no stdio-MCP-server concept — see
  // pty/codex-host.ts's `unsupportedCodexMcpServers`), or the project's `codescape.enabled` is true (codex
  // has no per-tool allow/disallow mechanism to pair with codescape's write-tool restriction). Before this
  // card the only signal was a `console.warn` into a shared multi-tenant log — see project memory
  // `shipping-a-detector-is-not-someone-reading-it`. Filed under the AFFECTED session's manager (same
  // "notify whoever can act" convention as `codex_boot_stuck` above), workerSessionId = the affected codex
  // session itself; `detail` carries { items: { id, reason }[] }.
  | "codex_unsupported_capability"
  // Card 961da6c6 — a FRESH spawn's DEFAULT-derived codex harness (the human `harness.default`, never a profile's
  // own pin) was SKIPPED because the resolved profile/project needs something codex cannot honour
  // (restrictedTools, browserTesting, documentConversion, capabilities, codescape); the agent stays claude.
  // managerSessionId = the spawning manager, workerSessionId = the affected (claude) session;
  // `detail` carries { items: { id, reason }[] }.
  | "harness_default_skipped"
  // Card 7955458e — a RESOLVED harness of codex was FORCED to claude at the resolveAgentSpawn chokepoint
  // because the RESOLVED session role (not the profile's own `role` field — those can differ) is a
  // TRANSCRIPT_ROOT_DENY_ROLES member, which gets claude's blanket transcript-root deny (card ac90ca8e)
  // that codex has no lever for. Distinct from `harness_default_skipped`: fires even for an EXPLICIT
  // profile harness, and is a hard FORCE, not a recorded skip-preference. Same managerSessionId/
  // workerSessionId/taskId convention as `harness_default_skipped`; `detail` carries { role, agentId,
  // profileId: string | null, reason }.
  | "harness_role_forced_claude"
  // Card 2ef54430 — a profile's human-only `codexProvider` was DROPPED at resolveAgentSpawn because the
  // session's final harness is not codex (e.g. the codex harness was forced back to claude for a locked
  // role). The spawn still proceeds on claude; the endpoint is never applied. Same managerSessionId/
  // workerSessionId/taskId convention as `harness_role_forced_claude`; `detail` carries { agentId,
  // profileId: string | null, providerId, connectionId: string | null, reason } — the connection ID only,
  // never a secret. Audit-only, same posture as `harness_role_forced_claude`.
  | "codex_provider_dropped"
  // A session was SPAWNED (a fresh row minted, or an exited one re-spawned): the durable "who started this"
  // provenance record. workerSessionId = the new/resumed session; managerSessionId = the calling session
  // for an agent-initiated spawn (worker_spawn, recycle), else "". `detail` carries { origin:
  // "ui"|"rest"|"first-run"|"boot-resume"|"resume"|"recycle"|"agent-tool", caller: { kind:
  // "human"|"daemon"|"session", sessionId?, role? }, role, agentId, projectId, liveLeadsBefore? (platform
  // role only: how many OTHER live Leads existed) }. Audit-only; no consumer reads it back.
  | "session_spawned"
  // Card 5b0ffa29: a card's worker folder is about to be cut fresh; filed before the cut, `{branch, repoKey}`.
  | "card_worktree_cut"
  // Card b8aabf5b — a session's skills subset was DROPPED at the resolveAgentSpawn chokepoint (or
  // the carry-forward sibling in resume()/forkSession()/recyclePlatformLead) because the RESOLVED session
  // role is LOCKED and the subset came from a profile whose OWN role differs — an explicit-role
  // divergence (e.g. a worker-role profile's agent-written subset spawned under an explicit "auditor").
  // injectSkills (skills/inject.ts) falls back to its own trust-filtered deliver-all instead; this never
  // refuses the spawn. Same managerSessionId/workerSessionId/taskId convention as
  // `harness_role_forced_claude`; `detail` carries { sessionRole, agentId, profileId: string | null,
  // profileRole: string | null, reason, trigger?: "recycle" | "resume" | "fork" }. Audit-only — never
  // added to EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS,
  // same posture as `instructions_loaded`/`parked_manager_workers_unresumed`.
  | "locked_role_skills_dropped"
  // Card 7955458e, Code Review MAJOR fix — a codex spawn's claude-side ISOLATION/secret-read denies that
  // codex structurally drops (settingsDirReadDeny/transcriptRootReadDeny/workerProjectTranscriptDeny/
  // permissionDeny). A SEPARATE kind from `codex_unsupported_capability` on purpose: this is a dropped
  // PROTECTION, never delivered into the affected session's own turn input (see onCodexIsolationGapDisclosed's
  // own doc). Filed EVERY spawn; `detail.nudged` (bool) says whether THIS row's manager-side notice actually
  // fired — the notice itself is deduped once per agent lineage (`Db.hasEventForAgent`). `detail` carries
  // { items: { id, reason }[], agentId: string | null, nudged: boolean }.
  | "codex_isolation_gap_disclosed"
  // Card 9e4205f5 — `resumeFleetOnBoot` found ≥1 fleet-wide resume failure on a daemon restart (the SAME
  // `failed`/`failedDetail` this method already computes for the requester's own count-only notice — see
  // its doc). Filed under the RESTART REQUESTER (managerSessionId = `reqId`, a manager or platform-Lead
  // session that always exists) exactly ONE aggregate event per restart, never one per failed session (a
  // restart is inherently a batch; N separate events would flood attention-push's IMMEDIATE_BURST_CAP for
  // no benefit — see its doc). `detail` carries { count, failed: [{ sessionId, role, projectId, taskId,
  // wasBusy }] } — full cross-project identity is DELIBERATE here (unlike the count-only text this same
  // call site sends the requester/Lead — see 5a9a963b's isolation invariant, preserved untouched): this
  // event's ONLY consumer is the human-facing `attention-push` surface (classify() maps it to
  // "worker-crashed", the `session_recovery_abandoned` precedent), which exists precisely so a fleet-
  // resume failure has a real owner even in the shipped (non-LOOM_DEV) product where no platform-role
  // session can ever exist to receive the identified nudge (see `paths.ts` › `isLoomDev`).
  //
  // Card ee05750e — each `failed[]` entry also carries a `reason: string | null` (always present, `null`
  // when the failing `resumeOne` call didn't supply one): the real resume failure message, sanitized
  // against a fail-closed ALLOWLIST of `resume()`'s own static throw messages (never an arbitrary
  // re-thrown error, which can carry a host path or uuid — see `normalizeResumeOneResult`'s own doc,
  // resume-nudge.ts) and truncated to `RESUME_FAILURE_REASON_MAX_CHARS`.
  | "fleet_resume_failed"
  // Filed once per boot when sessions wait to be resumed because their transcript folder gave no answer
  // (nothing failed yet, nothing was changed). detail: `{count, reason, sessionIds}`.
  | "resume_deferred_unreadable"
  // A redirect replaced input carried over for a session waiting to be resumed. That input may be something the owner
  // typed and has no other copy, so it is here in full. detail: `{texts}`.
  | "deferred_input_superseded"
  // `recoverCrashOrphanedWorkers`'s crash-path sibling of `fleet_resume_failed` above — a manager that
  // could not be resumed after a genuine crash (no `reqId`-shaped restart-requester exists there).
  // @decision 0c90ebe4 — never batch this like `fleet_resume_failed`: file it PER FAILED MANAGER, under
  // that manager's OWN id, with `detail` describing only ITS OWN workers — never cross-project.
  //
  // Card ee05750e — `detail` also carries a top-level `reason: string | null` (same always-present,
  // allowlist-sanitized shape as `fleet_resume_failed`'s own): the MANAGER's own resume-failure message —
  // never per-worker, since a manager whose OWN resume fails never individually attempts its workers.
  | "manager_crash_resume_failed"
  // `recoverCrashOrphanedWorkers`'s PARKED-manager sibling of `manager_crash_resume_failed` above — filed
  // per parked manager, `detail` describing only its own unresumed workers. See docs/decisions/
  // 55d40cfd-parked-manager-workers-unresumed.md for the full shape and why no nudge accompanies it.
  // @decision 55d40cfd — never send a nudge alongside this event: it would push a turn into a parked
  //  manager's cap, exactly what the park exists to prevent. This is a durable record only.
  | "parked_manager_workers_unresumed"
  // Card 5643ce01 — one per crash-recovered worker whose worktree held NUL-filled uncommitted files (NTFS
  // delayed-write loss after a hard host stop). The DURABLE twin of the NUL line in the worker/manager
  // nudges, which several recovery branches suppress. `managerSessionId` = the worker's manager,
  // `workerSessionId`/`taskId` its own; `detail` = { count, trackedCount, untrackedCount, paths (capped,
  // tracked), untrackedPaths (capped) }. Paths and counts only — never file content. Audit-only, same
  // posture as `parked_manager_workers_unresumed`: no nudge accompanies it.
  | "crash_recovery_nul_filled"
  // @decision 09e9ba29 — never let a throw in one resumeFleetOnBoot entry escape uncaught (it would
  // strand every later entry); catch it per-entry and file it HERE under the failed entry's own
  // identity, never batched like `fleet_resume_failed`.
  //
  // Card c5415a04 — `detail.reason` is NOT always the generic fallback: it's `RESUME_UNKNOWN_REASON_FALLBACK`
  // for a genuine resume failure, or "resumed, but its continuation nudge could not be delivered" when the
  // entry actually resumed and only the nudge composition/dispatch crashed. `detail.resumeFailed: boolean`
  // is the explicit discriminator between the two (true only for the former) — classify() (attention-push.ts)
  // gates its "worker-crashed" mapping on this field, never on matching `reason`'s free text.
  // Round 2 Minor-3: an `EventTrigger` matches on `kind` ALONE (never on `detail`), so a trigger configured
  // for this kind fires on EVERY entry, including the resumed-but-nudge-not-delivered (`resumeFailed:false`)
  // case classify() above deliberately does NOT alert on — unlike attention-push, an event trigger has no
  // equivalent `resumeFailed` filter.
  | "fleet_resume_entry_failed"
  // Card 39b58667 — `resumeFleetOnBoot` found a role-"setup" entry whose resume() call refused with
  // SETUP_SESSION_RESUME_BARRED_ERROR: a historical duplicate "live" setup row (both DB-flagged live
  // from before this restart) collapsing onto its already-(re-)resumed sibling. EXPECTED housekeeping,
  // never a `fleet_resume_failed`/`fleet_resume_entry_failed` entry — the Setup operator is a singleton
  // (decision ad131671), so exactly one of the two surviving is the correct, intended outcome, not a
  // crash. Filed under the SUPERSEDED (losing) session's own id (managerSessionId = workerSessionId =
  // sessionId — a setup session has no parent). `detail` carries { agentId, projectId, supersededBy:
  // string | null } — the WINNING sibling's id, re-derived at file time (null only if it can no longer be
  // found, defensive). Which of two stale-live rows wins is ORDER-DEPENDENT (resumeFleetOnBoot's entries
  // loop is unspecified order) — acceptable, since both rows are the same agent's operator and either
  // surviving is equally correct.
  | "setup_resume_superseded"
  // Canonical main advanced between a batch worktree being cut and its post-gate fast-forward, so the
  // batch's single gate never validated main's real current tree — abandoned, every candidate falls
  // back to its own individual gate. Filed under the confirming MANAGER; `detail` carries
  // { opId, repoPath, baseMainSha, currentMainSha, reason, branches: [{ workerSessionId, taskId, branch }] }.
  // @decision dbc6f660 — never fold this into an ordinary merge_rejected/build_gate failure kind —
  //  it's the ONE failure mode batching makes strictly worse (up to K branches' gates wasted, not
  //  just 1). Never emit `currentMainSha` as null/"undefined" when absent — omit the key.
  | "batch_merge_forfeited"
  // Card b801bad0 (fix round) — the batch fast-forward refused because canonical mainline's CHECKOUT was
  // not on the expected branch, either BEFORE the `--ff-only` (a checkout diverted the repo while the
  // batch's own gate was running) or AFTER an apparently-successful one (landed, but not on the branch the
  // batch believed it advanced) — see `FastForwardResult.branchDiverted`'s own doc, git/batch-merge.ts.
  // Distinct from `batch_merge_forfeited`: a sha-only forfeit check cannot see a same-commit branch divert.
  // Filed under the confirming MANAGER; `detail` carries { opId, repoPath, expectedBranch, observedBranch,
  // baseMainSha, reason, fastForwardMs, branches }. Like a forfeit/quarantine, NO per-candidate fallback
  // runs for this outcome — see `mergeBatchTracked`'s own handling.
  | "batch_merge_branch_diverted"
  // Card 043d83d2 — the batch worktree's own HEAD (or its uncommitted state) no longer matched the tip
  // `runBatchedMerge` itself pinned from its own assembly results, checked once before the gate runs and
  // once more right after it passes — see `RunBatchedMergeResult.batchHeadMoved`'s own doc, git/batch-
  // merge.ts. This worktree's HEAD lives in the shared, worker-writable `.git`, so a mismatch is a fact
  // about possible tamper on that ref, not about the resolved candidates. Filed under the confirming
  // MANAGER; `detail` carries { opId, repoPath, baseMainSha, reason, fastForwardMs }. Like a branch
  // divert/forfeit, NO per-candidate fallback runs for this outcome.
  | "batch_merge_head_moved"
  // Card b801bad0 (fix round) — the batch fast-forward's `--ff-only` call did not throw, but the POST-ff
  // re-read that confirms WHERE it landed could not be completed (e.g. a transient timeout) — see
  // `FastForwardResult.unverified`'s own doc, git/batch-merge.ts. Distinct from `batch_merge_branch_diverted`:
  // this is NOT a confirmed divert — the landing most likely happened, it just could not be verified. Filed
  // under the confirming MANAGER; `detail` carries { opId, repoPath, expectedBranch, targetSha, baseMainSha,
  // reason, fastForwardMs, branches }. Like `batch_merge_branch_diverted`, no per-candidate fallback runs.
  // Also filed for every other refused fast-forward that may have moved main (`mayHaveLanded`), beside its own event.
  | "batch_merge_ff_unverified"
  // One candidate DROPPED from a merge_batch (conflict, non-linearizable merge commit, empty diff, ...) —
  // filed per drop, even when the batch never reaches its gate. `detail` carries { opId, branch, reason,
  // conflict, branches }; the drop reason is otherwise only in the (bounded) nudge. Card bc2240d7.
  | "batch_merge_dropped"
  // A candidate a merge_batch LANDED but did NOT finalize, because its branch tip moved after the batch assembled it
  // (a commit added mid-gate) — branch, worktree and worker are retained. `detail` carries { opId, branch, assembledTip,
  // liveTip, phase } (liveTip null = unreadable; phase pre-stop | at-finalize | ref-kept-after-finalize). Its LATEST event HOLDS the candidate: no
  // merge_batch re-fire assembles or fallback-confirms it until a REAL (not detail.reconciled) merge_done newer than the event exists.
  // Card 42daa283.
  | "batch_merge_branch_retained"
  // @decision cc9bce38 — SOLO twin: a worker_merge_confirm landed but finalize kept the branch (tip moved after the squash). `detail.source` is "solo"; it HOLDS via `isBranchHeld`, like the batch kind.
  | "merge_branch_retained"
  // @decision 4fa36502 — the canonical mainline moved without a Loom landing (tripwire, never a refusal): `detail` {projectId, repoKey, branch, from, to, evidence, suspectShas, severity:"high"}; or severity:"low" + unverifiable:true when the check exceeded its cap. Filed under the confirming manager.
  | "mainline_moved_outside_loom"
  // Card 1d9674c9: boot-reconcile Pass A withheld landed-lookup/finalize for EVERY eligible worker in a
  // (project, repoKey) this boot because its stored mainline watermark is unreadable or names a branch
  // ref that no longer resolves — a condition `SessionService.reconcileOrchestrationOnBoot` previously
  // only logged via an aggregated `console.warn`, with no durable record and no nudge. `detail` carries
  // {projectId, repoKey, cause: "unreadable" | "ref-unresolvable", branch?}. Filed under
  // `managerSessionId: ""` (no single owning session — a project-wide condition, same sentinel as
  // `mainline_moved_outside_loom`), ONCE per (project, repoKey) episode (never re-filed while the SAME
  // marker stays un-re-armed). Deliberately a PARALLEL mechanism to `mainline_moved_outside_loom` — never
  // reuses its marker/text, since this is a finalize-withholding condition, not a mainline-move tripwire;
  // see docs/decisions/1d9674c9-*.md. Deliberately NOT added to EVENT_TRIGGER_EVENT_KINDS/
  // GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS — same audit/notice posture as
  // `mainline_moved_outside_loom`'s own siblings above.
  | "watermark_finalize_withheld"
  // A daemon-boot backfill established one or more durable commondir-trust pins for a (project, repoKey)
  // binding that predates this feature — trust-on-first-use, not a pre-attack-verified baseline. `detail`
  // carries {count, pins: Array<{projectId, repoKey}>}. Filed under `managerSessionId: ""` (no owning
  // session, same sentinel as `mainline_moved_outside_loom`), ONCE per boot, only when `count > 0`. An
  // audit-only marker, same bucket as `codex_auto_commit` — deliberately NOT added to
  // EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS.
  // @decision 3a5c5d4a (round 5) — never read a backfilled pin as pre-attack-verified; it proves only
  // "the live toplevel matched this value at THIS boot", never "before any worker ever touched it".
  | "commondir_trust_pinned"
  // A manager or the Platform Lead re-adopted a repo's CURRENT mainline head (`mainline_readopt`): trust record +
  // watermark rewritten to the checked-out tip. `detail` carries {projectId, repoKey, actor:{sessionId, role},
  // from:{branch, sha}|null, to:{branch, sha}, reason, commitCount}. Audit-only marker, same bucket as
  // `mainline_moved_outside_loom` (its companion row, `source:"agent-readopt"`) — deliberately NOT added to
  // EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS; IS in
  // `DURABLE_AUDIT_EVENT_KINDS` (db.ts).
  | "mainline_readopted"
  // Card f224632d (round 2) — a solo squash commit kept VERIFIED (ledger + trust) despite a commit-msg
  // hook moving/obscuring its trailer paragraph ("displaced"/"unreadable" — see
  // `verifyLoomTrailersExactAndReadable`'s own doc, `git/worktrees.ts`, for why both kinds already imply
  // exact trailer values). `detail`: {projectId, repoKey, branch, kind, severity:"low"}. Filed by
  // `SessionService.fileTrailerDisplacedAdvisory`, deduped per (projectId, repoKey) for the daemon
  // PROCESS's lifetime only (never DB-persisted — a restart may refile once). Deliberately never routed
  // into `mainline_moved_outside_loom`, never a manager nudge (forensic record only). Audit-only, same
  // posture as `codex_isolation_gap_disclosed`/`commondir_trust_pinned` above — deliberately NOT added to
  // EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS.
  | "landing_trailer_displaced"
  // Card 932f13d4: a genuine engine-session-id ROTATION — the Claude Code CLI fired a SECOND
  // `SessionStart` reporting a DIFFERENT `session_id` for the SAME live pty (no new Loom spawn/resume/
  // fork — see `pty/host.ts`'s SessionStart handler doc / card 7c1fc117). `db.setEngineSessionId`
  // overwrites the tracked id on every capture (first AND rotated alike), so this event is the ONLY
  // durable record of the OLD id once it fires — there is nothing to reconstruct it from afterward.
  // Filed under `s?.parentSessionId ?? sessionId` (SessionService.handleEngineSessionRotated), the same
  // NOT-NULL fallback `paste_length_loss` uses, since a manager/plain/setup session rotating its own
  // engine id has no parent to file under. `detail` carries { previousEngineSessionId, newEngineSessionId
  // }. Audit-only, deliberately excluded from `EVENT_TRIGGER_EVENT_KINDS` and `GATE_HISTORY_KINDS` (no
  // live decision follows from a single rotation — see the card's own DoD-2 for the named reader/trigger
  // that consumes an ACCUMULATION of these). Any count derived from this kind starts at ZERO on the
  // deploy that ships it and can never be back-filled — do not difference it against a pre-this-change
  // figure (a different instrument, a retention-bounded floor, not a measurement).
  | "engine_session_rotated"
  // `PtyHost.commitEngineSessionId` REFUSED an engine session id because ANOTHER session row (any state,
  // archived included) already holds it — a session reporting a different session's id would otherwise
  // be persisted and resumed (`--resume <that id>`). Filed on the REFUSING row (same NOT-NULL
  // `parentSessionId ?? sessionId` fallback as `engine_session_rotated`). `detail` carries ONLY
  // { reason: "held-by-another-session", source: "claude-hook" | "rotation" | "codex-capture", len, hash }
  // — the length+hash signature, NEVER the id and NEVER the holder's row id (a cross-session oracle).
  // Audit-only, deliberately excluded from `EVENT_TRIGGER_EVENT_KINDS`/`GATE_HISTORY_KINDS`.
  | "engine_session_id_refused"
  // A codex rollout's `session_meta` id that ANOTHER session row already holds was ADOPTED (never refused —
  // disk-derived, and an in-scan rejection recreates the swap the concurrent-same-cwd ADR rules out); this
  // is the record that makes that collision detectable. Filed on the ADOPTING row. `detail` carries ONLY
  // { source: "codex-capture", len, hash } — never the id, never the holder's row id. Audit-only.
  | "engine_session_id_collision"
  // Card cc788ae4: a manager-initiated `worker_restamp_cut_base` deliberately re-stamped a worker
  // session's recorded `cutBaseSha` fork point to the canonical repo's current target tip, after
  // verifying the worker branch contains that tip and carries no merge commit beyond it (the "departed
  // lineage" check — see docs/decisions/cc788ae4-*.md). `detail` carries {sessionId, taskId, projectId,
  // repoKey, branch, oldCutBaseSha, newCutBaseSha, branchExtraCount} — the acting manager is NOT a detail
  // field; it is the event row's own `managerSessionId` (a real, attributable actor — unlike the
  // daemon-global sentinels above). Audit-only, deliberately excluded from `EVENT_TRIGGER_EVENT_KINDS`/`GATE_HISTORY_KINDS`/
  // `ORCH_ACTIVITY_KINDS`/`REPORT_RESOLVED_EVENT_KINDS` — same posture as `commondir_trust_pinned`/
  // `landing_trailer_displaced`: a forensic record of a deliberate manager act, not a merge/gate outcome.
  | "worker_cut_base_restamped"
  // A vault's governing repo (VaultVersioner.commit()/flushSync(), or the proactive
  // VaultPushStatusWatcher tick) found a stale `.git/index.lock` — `detail` carries { repoPath, lockPath,
  // ageMs, command, caveat, corroboratedByMessage? }. Filed `managerSessionId: ""` (daemon-global). Audit-
  // only, same posture as `engine_session_rotated`/`discovery_block_injection` — deliberately excluded
  // from `EVENT_TRIGGER_EVENT_KINDS`/`GATE_HISTORY_KINDS`/`ORCH_ACTIVITY_KINDS`/`REPORT_RESOLVED_EVENT_KINDS`.
  // @decision 227d9f0b — never add auto-removal gated on this kind; detection/dedupe/why-no-auto-removal
  //  all live at vault/versioner.ts's maybeAlertStaleVaultLock, never restated here.
  | "vault_index_lock_stale"
  // Card 227d9f0b round 2 — the CLEAR half of the kind above: a repo whose stale-lock marker was present
  // and whose lock has since disappeared (vault/versioner.ts's maybeClearStaleVaultLockAlert, run from
  // VaultPushStatusWatcher.tick()). `detail` carries { repoPath, projectId? } — same shape minus the
  // lock-specific fields, which no longer apply once cleared. Paired against `vault_index_lock_stale` by
  // `detail.repoPath`, latest-wins, exactly like `claude_boot_dialog_stuck`/`_resolved` (see that pair's
  // own doc) — the web attention surface (`lib/fleet.ts`'s `activeVaultLockAlerts`) drops the item once a
  // later `_cleared` exists for the same repoPath. Filed `managerSessionId: ""` (daemon-global), same
  // posture as `vault_index_lock_stale`. Never classified as a fresh owner-attention alert on its own
  // (a clear retires an existing alert, it never raises one) and never added to `EVENT_TRIGGER_EVENT_KINDS`/
  // `GATE_HISTORY_KINDS`/`ORCH_ACTIVITY_KINDS`/`REPORT_RESOLVED_EVENT_KINDS`, for the same reason the
  // `stale` kind is excluded from those.
  | "vault_index_lock_cleared"
  // Card 3c4e0df6: a HUMAN added a human-only grant (an `AGENT_FORBIDDEN_PROFILE_KEYS` member) to a
  // GLOBAL Profile, reaching every agent already bound to it in every project. The Profiles UI confirms
  // before saving; this row is the backstop for a REST-only save, which cannot be prompted.
  // Card be447b3f widens this to two non-grant keys that widen reach the same way without CONFERRING a
  // capability: a `role` CHANGE, and `restrictedTools` RELAXING (true->false) — reported via the SAME
  // `profileWideningsOf` computation, the same event kind, never a sibling kind.
  // `detail`: {profileId, profileName, addedKeys, agentCount, agents[], truncated?, source, roleChange?}
  // — `addedKeys` is `ProfileWideningKey[]` (every `AGENT_FORBIDDEN_PROFILE_KEYS` member, plus "role" and
  // "restrictedTools"); `roleChange: {from,to}` is present only when "role" is one of `addedKeys`.
  // `source` is "rest" | "adopt" | "reset" | "setup" | "platform" | "manager" — "setup" and "platform"
  // are the Setup Assistant's and the Platform Lead's own agent-facing `profile_update` MCP tools, AND
  // (platform only) its `profile_delete` tool; "manager" (card be447b3f round 3) is an agent manager's
  // OWN `profile_delete` MCP tool. All three are agent-facing surfaces where this durable event is the
  // ONLY signal a human gets (none of the three can show an interactive pre-save confirm).
  // `agents` is CAPPED (GRANT_REACH_AGENTS_CAP); `agentCount` is always the true total, so derive "how
  // many" from it and NEVER from `agents.length`.
  // Filed on EVERY widening, `agentCount: 0` included (it records the WIDENING; reach is a field on it)
  // — so an absent row means nothing was widened, never "widened but reached nobody".
  // `managerSessionId: ""` (the vault_index_lock_stale sentinel): a Profile is GLOBAL, so there is no
  // owning session and no single projectId to stamp — which is why it is deliberately NOT in
  // DURABLE_AUDIT_EVENT_KINDS, whose own comment forbids adding a kind without that stamp. It needs no
  // membership there to survive: both event-deletion sites are session-keyed, so this row is reached by
  // neither deleteAgent's cascade nor deleteProject's.
  | "profile_grant_reach"
  // Card 8b236b22 — the REBIND twin of `profile_grant_reach`: fires when a single agent is rebound
  // (or cleared) onto a DIFFERENT, already-existing profile that widens what that ONE agent can do —
  // `agent_update`/`profile_assign` (setup + platform), `agent_assign_profile` (manager), and the human
  // REST `POST /api/agents/:id`. This is a genuinely different computation from `profile_grant_reach`
  // (one agent moving between two static profiles, not one profile's own fields changing and reaching
  // every agent already bound to it) — see `be447b3f`'s decision record for why the two were kept apart.
  // `detail` carries { agentId, agentName, projectId, source, addedKeys, roleChange? } — `addedKeys`/
  // `roleChange` are `profileWideningsOf`'s own shape (see `profile_grant_reach` above). `source` is
  // "setup" | "platform" | "manager" | "rest". Unlike `profile_grant_reach`, an agent rebind has a real,
  // single `projectId` (the agent's own project) — ALWAYS stamped on `detail`. This kind IS in
  // `DURABLE_AUDIT_EVENT_KINDS` anyway, but that membership is NOT why the row survives a later
  // deleteAgent/deleteProject — like `profile_grant_reach`, it's filed with `managerSessionId: ""` (no
  // owning session), and BOTH cascades only delete rows keyed by `manager_session_id`/`worker_session_id`
  // matching one of the deleted agent/project's OWN sessions, which `""` can never match. See the
  // `8b236b22` decision record for the verified mechanics.
  | "agent_profile_rebind"
  // @decision 6745e4bc — a HUMAN re-pinned a manager/worker/platform-lead session's frozen capability
  // surface from its live Profile; `detail` carries { diff }. Audit-only, excluded from the same four
  // kind-groupings as `agent_profile_rebind` above for the same reason.
  | "grants_repinned"
  // @decision 86102d1e — the one-time boot pass narrowed a session row's mail pin to its agent's current profile.
  // `detail` carries counts and booleans ONLY, never a folder, account or address. Audit-only, same bucket as `grants_repinned`.
  | "mail_pin_clamped"
  // @decision 11ca11fd — audit-only (same bucket as `grants_repinned`): never add it to an event-trigger, gate or report-resolution kind set.
  | "orphaned_workers_adopted"
  // OBSERVABILITY ONLY — records whether a PRIVATE, presence-gated per-project discovery block was
  // appended to a spawn/recycle's startupPrompt, filed at all FIVE real injection call sites in the
  // daemon's own `sessions/service.ts`. WHAT the block is and WHY it's gated stays documented
  // daemon-side only — this file ships in full to every end-user install. `detail` carries
  // { injected: boolean, reason: string | null, stamped: boolean | null }.
  // @decision badba5a8 — never collapse `injected`/`reason`/`stamped` back into one boolean, and never
  //  merge the "asset unreadable" and "asset read but empty" reasons — different operational faults.
  //  Never log the block's own prose via this event — it exists so nobody ever has to.
  | "discovery_block_injection"
  // Card af08f7e8: audits a human revoking a delivered credential (`POST /api/credentials/:id/revoke`) —
  // AUDIT-ONLY, same posture as `engine_session_rotated`/`discovery_block_injection` (deliberately excluded
  // from EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS — no
  // live orchestration decision follows from one revoke). `detail` carries { deliveredCredentialId,
  // credentialEnvVar, sourceQuestionId, reason }. Filed under the source question's own (still-routed)
  // `sessionId` when that question row still resolves, else `""` (mirrors `codex_auto_commit`'s
  // `managerSessionId ?? ""` fallback for a filing identity that may not exist) — this event exists
  // specifically BECAUSE revocation is decoupled from that session's own row, so its absence must never
  // block the audit write.
  | "credential_revoked"
  // @decision a09b81a0 — the vault auto-committer refused to commit a resolved repo root that canonically
  //  collides with a registered project's own code repo (see the decision record for the full predicate).
  //  `detail`: { projectId?, vaultPath, commitPath, collidesWithProjectId, collidesWithRepoPath, source }.
  //  Card f098fbd9 reuses this kind with a `reason` discriminator (no collidesWith* fields): "unrecognized-
  //  ancestor-root" { projectId?, vaultPath, commitPath, source }, its pairing "unrecognized-ancestor-root-
  //  cleared" { vaultPath }, and the boot seed outcomes "shared-roots-seed-none" / "-ambiguous" { candidates? }.
  | "vault_autocommit_refused_code_repo"
  // Card 4b2e0146 — a `recycleManager`/`resume` fresh-spawn refused by `managerSessionBarredFrom`
  // (agents/clone-core.ts): the project's repoPath became reserved/an operational-home ancestor (e.g. a
  // repoPath rebind) while a manager session already existed there. Filed under the REFUSED session's
  // own id (the predecessor for `source:"recycle"`, the row itself for `source:"resume"`) — never
  // batched, mirroring `manager_crash_resume_failed`'s per-manager filing (card 0c90ebe4). `detail`
  // carries { source: "recycle" | "resume", projectId, repoPath, reserved, liveWorkerIds? } — `liveWorkerIds`
  // (the refused manager's own live worker sessions at the moment of refusal) is present only for
  // `source:"resume"`, where the manager genuinely fails to come back (so those workers, if they
  // independently resume, are left parented to a non-live row); a `source:"recycle"` refusal leaves the
  // PREDECESSOR fully live with its workers untouched (the throw fires before any teardown), so there is
  // nothing orphaned to enumerate there.
  | "manager_session_barred"
  // Card f44cc187: audits a delivered credential whose `credentialEnvVar` a LATER deny-list widening made
  // reserved/invalid — `resolveCredentialSessionEnv`'s backstop (`keys/credentialSessionEnv.ts`) drops it
  // from every spawn from that point on, silently, unless this fires. AUDIT-ONLY, same posture as
  // `credential_revoked`/`engine_session_rotated`/`discovery_block_injection` (deliberately excluded from
  // EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS — no live
  // orchestration decision follows from one row going undeliverable). Filed under `managerSessionId: ""`
  // (mirrors `credential_revoked`'s own fallback — this fires from inside env resolution at spawn time,
  // with no asking-session identity in scope at all, not merely one that may have gone stale). Fires
  // EXACTLY ONCE per row, gated on `Db.markCredentialUndeliverableNotified` (never re-fires on a later
  // spawn/resume for the same row — see that method's own doc). `detail` carries { deliveredCredentialId,
  // projectId, credentialEnvVar, reason: "reserved-name" }.
  | "credential_undeliverable"
  // @decision 8c70e33c — an audit-only record of which instruction file a session loaded; filed for
  // every role, deliberately excluded from EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/
  // ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS. See record for the full payload/scope/filing rationale.
  | "instructions_loaded"
  // Card b3412074 — engine hook records (PermissionDenied/Notification/PreCompact/PostCompact/Interrupt).
  // Audit-only, same exclusions as `instructions_loaded`. `permission_denied` also pushes a warning
  // nudge to the session's manager (see SessionService.handlePermissionDenied).
  | "permission_denied"
  | "engine_notification"
  | "compaction_started"
  | "compaction_completed"
  | "turn_interrupted"
  // Card af165ec7: a wake-mode delivery (event-trigger/webhook/poll) whose stored `targetSessionId`
  // wasn't alive was redirected to a DIFFERENT live/starting manager now covering the same agent —
  // instead of resuming (and now being refused for, by 0368c784's `refuseSecondLiveManager`) the stale,
  // non-recycled target. Filed under the id it was ACTUALLY delivered to (the live holder), never the
  // stale original — mirrors `manager_session_barred`'s "file under the row that matters now" posture.
  // `detail` carries { source: "event-trigger" | "webhook" | "poll", originalTargetId }. Audit-only,
  // same reasoning as `codex_auto_commit`/`process_survived_kill` above — deliberately excluded from
  // EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS: the
  // delivery itself still files its own ordinary event_trigger_fired/poll_fired/wake-nudge activity
  // record at the (redirected) live id, so no orchestration decision or activity tally needs this one.
  | "wake_target_redirected"
  // @decision 4b43a21c — a wake-mode webhook/event-trigger fire REFUSED at fire time because its target is a
  // role-less session a human started interactively (it keeps cross-session messaging). Nothing was
  // resumed or enqueued. `detail`: { source: "event-trigger" | "webhook", endpointId | eventTriggerId, reason }.
  // Audit-only, same exclusions as `wake_target_redirected`.
  | "wake_target_refused"
  // @decision b8196f51 — a SPAWN-mode delivery refused for a live holder (0368c784's
  // `SecondLiveManagerError`) is redirected to that holder as a message, never dropped or stalled.
  // `detail`: { source: "event-trigger" | "webhook" | "poll", agentId }.
  | "spawn_target_redirected"
  // Card 9497bb7e: a human (loopback-only `POST /internal/merge-quarantine/clear-broad-union`, never an
  // MCP tool) destroyed a broad-`genuineContributorKeys` union's full victim set after an exact,
  // server-computed `confirmPaths` match — the one supported, auditable alternative to a raw manual
  // latch-file delete. `detail` carries {repoPath, confirmPaths, liftedRepoPaths, stillBlockedCoOccupants}
  // plus whatever OTHER disclosure fields the clear itself returned (latchKept/referencingRepoPaths/
  // contentKeptRepoPaths/unattributed/unconfirmedLifted/unconfirmedLiftedWarning — never a fixed subset,
  // see `gateway/server.ts`'s own `...rest` forwarding). Filed under
  // `managerSessionId: ""` (no owning session — mirrors `mainline_moved_outside_loom`'s own sentinel for a
  // daemon-internal, non-session event) ONLY on a real (non-`dryRun`) clear; a `dryRun:true` call writes
  // NO event. Audit-only, same reasoning as `codex_auto_commit`/`mainline_moved_outside_loom` above —
  // deliberately NOT added to EVENT_TRIGGER_EVENT_KINDS/GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/
  // REPORT_RESOLVED_EVENT_KINDS: this is a forensic record of a destructive human action, not a
  // worker/manager lifecycle signal any of those four track.
  | "merge_quarantine_broad_union_cleared"
  // Card-policy waiver audit trail: written ONLY by the human-only REST waiver route (POST/DELETE
  // /api/tasks/:id/policy-waivers); `detail` = {action:"waive"|"revoke", projectId, policyId, requirement, reason?} (`reason` on waive only;
  // `projectId` is the card's project at write time, since waivers are project-keyed).
  // Audit-only, same bucket as `codex_auto_commit`: not a lifecycle signal.
  // @decision 9623e943 — waivers are human-REST-only; no agent surface may write or revoke one.
  | "card_policy_waived"
  // An owner edit of a stored connection (human-only REST, never an MCP tool). `detail` =
  // {connectionId, fields: string[] (NAMES of changed fields only), secretRotated: boolean} — never a value,
  // never the secret. Audit-only, same bucket as `card_policy_waived`.
  | "connection_updated"
  // A HUMAN re-pinned an ssh connection's host key after a host-key mismatch (human-only REST, never an MCP
  // tool). `detail` = {connectionId, previousFingerprint, fingerprint} (public SHA256 host-key fingerprints,
  // never key material). Audit-only, same bucket as `connection_updated`.
  | "ssh_host_key_repinned"
  // A `daemon_restart` that proceeded DESPITE live gate/merge ops (the explicit override), filed once per affected
  // project right before the exit. `detail` = {overridingSessionId, reason, opIds, projectId}. Audit-only, same
  // bucket as `codex_auto_commit`: the restart intent is consumed at boot, so this row is the surviving trace.
  | "restart_orphaned_ops"
  // A project-memory write / forget (card 06fe6061), so events_search can answer "who wrote this note".
  // `detail` = {projectId, key, version?, writerSessionId, writerRole, writerAgent} (never the note text).
  // Filed under the writer's manager (a worker's parent) with workerSessionId = the worker. Audit-only,
  // same bucket as `codex_auto_commit`: deliberately NOT added to EVENT_TRIGGER_EVENT_KINDS/
  // GATE_HISTORY_KINDS/ORCH_ACTIVITY_KINDS/REPORT_RESOLVED_EVENT_KINDS.
  | "memory_written" | "memory_forgotten";

/**
 * Every `OrchestrationEventKind` value, as a runtime array — closes the gap where `events_search`
 * (mcp/platform.ts) accepted an arbitrary string as `kind` and silently returned `[]` on a typo/unknown
 * value (card 39f79291). Deliberately NOT hand-copied: `ORCHESTRATION_EVENT_KIND_MEMBERSHIP`'s
 * `Record<OrchestrationEventKind, true>` annotation forces every member of the union above to appear as
 * a key, and forbids any key that ISN'T a member — so an edit to the union that omits or misnames an
 * entry here fails the build instead of silently drifting the runtime list out of sync with the type.
 */
const ORCHESTRATION_EVENT_KIND_MEMBERSHIP: Record<OrchestrationEventKind, true> = {
  spawn_worker: true, message_worker: true, worker_report: true, stop_worker: true,
  redirect_worker: true, recycle_begin: true, recycle_complete: true, recycle_failed: true,
  recycle_fleet_recovered: true, recycle_fleet_unresolved: true, recycle_fleet_resolved: true,
  recycle_fleet_stranded_across_restart: true, recycle_split_lineage_consolidated: true, recycle_successor_retired: true, recycle_ownership_transfer_failed: true,
  recycle_ownership_transfer_resolved: true, recycle_self_recycle_blocked: true, recycle_reattempt_failed: true, recycle_reattempt_handoff_undelivered: true, worker_revived: true, merge_request: true,
  merge_done: true, merge_rejected: true, merge_cancelled: true, merge_landing_started: true, merge_landing_aborted: true, build_gate: true,
  kill_switch: true, schedule_fired: true, build_gate_retry_attempt: true, build_gate_retry: true,
  build_gate_single_file_retry: true, build_gate_single_file_retry_attempt: true, schedule_fire_failed: true, schedule_fire_deferred: true,
  schedule_fire_missed: true,
  worker_report_rejected: true, worker_report_held_resolved: true, wake_scheduled: true, wake_fired: true, wake_dropped: true,
  idle_report: true, idle_escalated: true, context_escalated: true, context_blind_turn: true, context_emergency_interrupt: true,
  worker_context_high: true, worker_context_interrupt: true,
  give_up_recovery_escalated: true, worker_stuck: true, mcp_silence_detected: true,
  worker_context_exhausted: true, manager_context_exhausted: true, assistant_context_exhausted: true, assistant_exhaustion_chat_notice: true, assistant_auto_recycle: true,
  worktree_vanished: true,
  manager_manage: true, session_message: true, session_steer_dropped: true, platform_escalate: true, escalation_triaged: true,
  cross_project_message: true, audit_finding: true, workspace_audit_suggestion: true,
  session_died: true, session_resume_attempt: true, session_recovered: true,
  session_recovery_abandoned: true, worker_report_undelivered: true, worker_exited_without_report: true,
  manager_exited_with_live_workers: true, session_message_queued: true, session_message_delivered: true,
  session_message_gave_up: true, session_message_redrive_attempted: true, manager_kickoff_dropped: true, manager_kickoff_dropped_resolved: true, kickoff_confirm_escalated: true, companion_heartbeat_fired: true, companion_heartbeat_deferred: true,
  companion_reminder_fired: true, companion_reminder_deferred: true, companion_zero_reply_detected: true,
  set_worker_mode: true,
  flush_worker_composer: true, poll_fired: true, poll_fire_failed: true, poll_baseline_seeded: true,
  poll_id_guard_tripped: true, event_trigger_fired: true, event_trigger_throttled: true,
  end_me_refused: true, end_me_complete: true, question_asked: true, question_amended: true,
  request_escalated: true, board_quiet_cause: true, task_held_cleared: true,
  session_rate_limited: true, rate_limit_resumed: true, rate_limit_recovered: true, human_draft_discarded: true,
  rate_limit_bailed: true, usage_latch_armed: true, usage_latch_cleared: true,
  worker_spawn_usage_blocked: true, companion_alert_pushed: true, companion_alert_deferred: true,
  companion_home_cleared: true, companion_reminder_rerouted: true, companion_unbound_route_refused: true,
  deploy: true, worker_gate: true, host_gate: true, host_job_run: true, assistant_relay_message: true, paste_length_loss: true,
  paste_tripwire_give_up: true, prompt_mismatch_unresolved: true, fleet_resume_failed: true, resume_deferred_unreadable: true, deferred_input_superseded: true,
  manager_crash_resume_failed: true, parked_manager_workers_unresumed: true, crash_recovery_nul_filled: true, fleet_resume_entry_failed: true, setup_resume_superseded: true,
  repeated_tool_call: true, batch_merge_forfeited: true, batch_merge_branch_diverted: true, batch_merge_head_moved: true, batch_merge_ff_unverified: true, batch_merge_dropped: true, batch_merge_branch_retained: true, merge_branch_retained: true, mainline_moved_outside_loom: true, watermark_finalize_withheld: true, commondir_trust_pinned: true, mainline_readopted: true,engine_session_rotated: true, engine_session_id_refused: true, engine_session_id_collision: true, card_worktree_cut: true,
  discovery_block_injection: true,
  codex_submit_unconfirmed: true, codex_boot_stuck: true, claude_boot_dialog_stuck: true, held_turn_stalled: true, claude_boot_dialog_resolved: true, modal_hold_released: true, skill_permission_frontmatter_warning: true, codex_unsupported_capability: true, harness_default_skipped: true, harness_role_forced_claude: true, codex_provider_dropped: true, session_spawned: true, locked_role_skills_dropped: true, codex_isolation_gap_disclosed: true,
  codex_auto_commit: true, trigger_checklist_fired: true, trigger_checklist_answered: true, trigger_checklist_skipped: true, ssh_command_run: true, code_graph_memory_recycled: true, code_graph_memory_recycle_suspended: true,
  credential_revoked: true,
  vault_autocommit_refused_code_repo: true,
  credential_undeliverable: true,
  instructions_loaded: true,
  permission_denied: true, engine_notification: true, compaction_started: true, compaction_completed: true, turn_interrupted: true,
  worker_retired: true,
  worker_retirement_lifted: true,
  worker_parked: true,
  worker_unparked: true,
  worker_park_wake_deferred: true,
  session_claimed_by_hand: true, resume_held_told: true, worker_may_have_worked: true, first_prompt_lost_read: true, first_prompt_lost_after_taken: true,
  worker_held_by_pause: true, worker_pause_hold_ended: true, worker_pause_hold_replaced: true, worker_pause_lift_notified: true,
  manager_session_barred: true,
  vault_index_lock_stale: true,
  vault_index_lock_cleared: true,
  profile_grant_reach: true, agent_profile_rebind: true, grants_repinned: true, mail_pin_clamped: true, orphaned_workers_adopted: true,
  process_survived_kill: true,
  spawn_failed_no_pid: true,
  trust_lock_degraded: true,
  wake_target_redirected: true,
  wake_target_refused: true,
  spawn_target_redirected: true,
  landing_trailer_displaced: true,
  worker_cut_base_restamped: true,
  merge_quarantine_broad_union_cleared: true,
  card_policy_waived: true,
  connection_updated: true,
  ssh_host_key_repinned: true,
  restart_orphaned_ops: true,
  memory_written: true, memory_forgotten: true,
};
export const ALL_ORCHESTRATION_EVENT_KINDS = Object.keys(ORCHESTRATION_EVENT_KIND_MEMBERSHIP) as OrchestrationEventKind[];

/** `detail.reason` of a `session_recovered` filed because a deliberate stop closed an open crash-recovery
 *  episode (the session did NOT come back). Shared so the daemon writer and the web label can't drift. */
export const SESSION_RECOVERED_REASON_INTENDED_STOP = "intended-stop";

/**
 * `detail.origin` value stamped on an orchestration event the DAEMON wrote on its own (auto-retire, async
 * landing settle, boot-reconcile, a recycle the manager did not initiate) rather than inside a manager's
 * own tool call. The idle watcher ignores such an event when deciding whether a manager is "back at the
 * wheel" (it must not clear an `idle_report('waiting')` snooze). An UNMARKED event keeps counting.
 */
export const DAEMON_EVENT_ORIGIN = "daemon";

export interface OrchestrationEvent {
  id: string;
  ts: string;
  managerSessionId: string;
  workerSessionId?: string | null;
  taskId?: string | null;
  kind: OrchestrationEventKind;
  detail?: Record<string, unknown>;
}

/**
 * @decision 611e76ba — `idle_report` is agent-filed, so a drained manager re-files `state:"done"` every
 * nudge cycle; keying an episode on the event id would mint a fresh one each cycle and nothing could stay
 * dismissed/suppressed for that episode.
 *
 * A LEVEL-TRIGGERED read: collapses a manager's CURRENT consecutive run of `idle_report(done)` events to
 * the id of the one that STARTED it, as of the full `events` list handed in — any `idle_report` of
 * `working`/`waiting`, or an `idle_escalated`, for that manager breaks the run, so the next `done` after
 * it starts a new episode under a new id. Sorts `events` ascending by `ts` itself, so a caller never
 * needs to pre-sort. Lives here (not `packages/web/src/lib/fleet.ts`, which re-exports it unchanged) so
 * every consumer shares ONE derivation.
 *
 * @decision 3d5fcd00 — never call this from `packages/daemon/src/companion/attention-push.ts`: a
 * tail-poll watcher can classify an event well after its run already ended, so this level-triggered read
 * would report no active run and silently drop it. That file uses a positional rule instead.
 */
export function idleDoneEpisodeStarts(events: readonly OrchestrationEvent[]): Map<string, string> {
  const sorted = [...events].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  const starts = new Map<string, string>();
  for (const e of sorted) {
    if (e.kind !== "idle_report" && e.kind !== "idle_escalated") continue;
    const isDone = e.kind === "idle_report" && (e.detail as { state?: string } | undefined)?.state === "done";
    if (!isDone) { starts.delete(e.managerSessionId); continue; } // run broken — the next done starts fresh
    if (!starts.has(e.managerSessionId)) starts.set(e.managerSessionId, e.id); // first done of this run
  }
  return starts;
}

/** A session enriched with its project/agent names — for the global Live Terminals grid. */
export interface SessionListItem extends Session {
  projectName: string;
  agentName: string;
}

/**
 * An archived session row for the per-project Archive tab — a SessionListItem plus whether a
 * transcript SNAPSHOT was captured on exit. A cheap, bulk-computed HINT only: `false` usually means
 * the session was already dead when archived (its engine JSONL was gone before a snapshot could be
 * taken), but it can ALSO mean the on-exit snapshot attempt simply failed (a disk error, a race) while
 * the raw engine JSONL is still readable — card 0138c09b. Don't treat `false` as proof no transcript
 * is viewable; the transcript read routes fall back to the raw path and may still return real turns.
 */
export interface ArchivedSessionListItem extends SessionListItem {
  snapshotExists: boolean;
  /**
   * Card af87a9ff: the manager that actually DISPATCHED this session at spawn time, resolved
   * server-side from the immutable `spawn_worker` orchestration_event — never from `parentSessionId`,
   * which is REPARENTED onto a recycle successor for a worker that was still LIVE across its manager's
   * recycle (see `Session.parentSessionId`'s own doc comment for the full split). This is what the
   * Archive view's historical "who spawned this" nesting must key off. `null` when the server had no
   * spawn_worker event to resolve from for this row (predates that event kind, or a non-worker/role-less
   * session) — a consumer should fall back to `parentSessionId` in that case, matching pre-fix behavior.
   */
  dispatchedBySessionId: string | null;
}

/** A bounded page of archived sessions (both the per-project and cross-project list routes) plus the
 *  TOTAL row count — so a "N of total" / "Load more" list UI can size itself without ever fetching the
 *  full archived set (previously unpaginated: 2137 rows / 2.4MB measured on the live instance). `limit`
 *  is the EFFECTIVE (server-clamped) page size actually used — a caller that requested more than the
 *  server's hard cap must read this back rather than assume its requested limit was honored verbatim,
 *  or a "load more until done" loop can silently dead-end at the cap forever. */
export interface ArchivedSessionsPage {
  items: ArchivedSessionListItem[];
  total: number;
  limit: number;
}

/** One schedule-fire history entry — a durable `orchestration_events` row of kind `schedule_fired` /
 *  `schedule_fire_deferred` / `schedule_fire_failed` / `schedule_fire_missed`, enriched server-side (a
 *  single LEFT JOIN over schedules → agents → projects, NOT a per-row lookup) with the schedule's name
 *  and its target agent's "Project / Agent" label. The enrichment fields are `null` when the schedule (or
 *  its agent) was deleted after the fire — the durable event outlives the schedule row, so history stays
 *  truthful about what ran. There is deliberately no in-tick `skipped` outcome and no duration: a
 *  paused/usage-limited TICK still records nothing, and a fire persists only its start (no end is
 *  tracked) — `schedule_fire_missed` is a DIFFERENT thing, a boot-time reconcile finding a schedule's
 *  `next_fire_at` already in the past (card f9802e9f), not a tick-time skip. */
export interface ScheduleHistoryEntry {
  id: string; // orchestration_events.id
  ts: string; // fired-at, ISO
  kind: "schedule_fired" | "schedule_fire_deferred" | "schedule_fire_failed" | "schedule_fire_missed";
  scheduleId: string;
  scheduleName: string | null; // null if the schedule row was deleted after this fire
  cron: string;
  agentLabel: string | null; // "Project / Agent"; null if the schedule/agent was deleted
  sessionId: string | null; // the spawned manager/auditor session (fired only) — links to /sessions/:id
  reason: string | null; // deferral/miss reason (deferred/missed only), e.g. "manager cap (3) reached" / "daemon down"
  error: string | null; // spawn error message (failed only)
  dueAt: string | null; // the ORIGINAL due time that was skipped (missed only) — null otherwise
}

/** A bounded page of schedule-fire history + the TOTAL (for a "N of total / Load more" UI), newest fire
 *  first. `limit` is the EFFECTIVE server-clamped page size actually used — read it back rather than
 *  assume the requested limit held, or a "load more until done" loop can dead-end at the clamp forever
 *  while `total` keeps claiming more rows exist (same contract as {@link ArchivedSessionsPage}). */
export interface ScheduleHistoryPage {
  items: ScheduleHistoryEntry[];
  total: number;
  limit: number;
}

/**
 * The Gates page (card a1c86452) — a god-eye view of Loom's daemon-executed gates across all projects.
 * Three kinds share ONE daemon-global GateSemaphore (`orchestration.maxConcurrentGates`): a `merge`
 * gate (`confirmWorkerMerge`), a `deploy` gate (`deployOwnProject`), and a `worker` self-check (the
 * `run_gate` tool). These types back the two read-only endpoints the page consumes.
 */
export type GateType = "merge" | "deploy" | "worker";

/** One in-flight gate run in the ACTIVE snapshot — either holding a lane (`running`) or waiting for one
 *  (`queued`). Enriched (server-side) from the live GateSemaphore registry with project/worker/priority. */
export interface GateRun {
  id: string;
  gateType: GateType;
  phase: "running" | "queued";
  projectId: string;
  projectName: string;
  /** The SUBJECT session: the worker for a merge/worker gate, the manager for a deploy. */
  sessionId: string;
  taskId: string | null;
  branch: string | null;
  /** Human label — "<agent> · <short task title>" when resolvable, else null. */
  workerLabel: string | null;
  priority: TaskPriority | null;
  /** ISO anchor for the UI's live elapsed clock: admission time (running) or enqueue time (queued). */
  since: string;
  /** 1-based queue position (running entries: null). */
  queuePosition: number | null;
  /** The BATCHED-merge shape (`merge_batch`): one gate run that lands N worker branches together, so
   *  `branch`/`taskId` above are `null` BY DESIGN — never back-fill them. `false`/`null` on every
   *  ordinary solo gate. `branchCount` is the POST-ASSEMBLY landed count; ⛔ never read
   *  `batchBranches.length` as that count — it is the REQUESTED set, captured before assembly.
   *  @decision 10fd660b — a wholesale forfeit can't be expressed on this ACTIVE-snapshot type; it's a
   *   LATER fact (once the whole batch fast-forwards or falls back) — see `GateHistoryRow.batchForfeited`
   *   once settled, not a gap here. */
  batched: boolean;
  branchCount: number | null;
  batchBranches: string[] | null;
  /** Card bd9a483b: echoed from `GateSnapshotEntry.landingCheckOnly` — `true` ONLY for the
   *  `ungatedLandingCheckCommand` safety-net check (`gateType:"worker"` underneath, but never a real
   *  worker self-check); the Gates page's active lane must label it distinctly. `false` on every other
   *  run. */
  landingCheckOnly: boolean;
  /** Card cee17efe: echoed from `GateSnapshotEntry.distImporterCheckOnly` — `true` ONLY for the
   *  automatic post-ungated-landing dist-importer advisory (`gateType:"worker"` underneath, but never a
   *  real worker self-check, and a DIFFERENT mechanism from `landingCheckOnly` above); the Gates page's
   *  active lane must label it distinctly too. `false` on every other run. */
  distImporterCheckOnly: boolean;
  /** Card 64ec5bef: `true` ONLY on a QUEUED advisory held back because a merge/landing check is queued — it waits by design. The
   *  Gates page labels it so it never reads as stuck. Absent (not `false`) on every other run. */
  advisoryDeferred?: boolean;
  /** The RESOLVED per-project `orchestration.gateCommandTimeoutMs` (ms), read server-side so a
   *  per-project override is reflected. `null` means genuinely UNKNOWN — ⛔ not a measured zero, never
   *  substitute a default. ⚠️ This is the RAW configured value, not the ~2× effective ceiling a first
   *  attempt's auto-extend can reach — an elapsed clock CAN legitimately pass 100% on an extended run.
   *  @decision fd9edb87 — never use one page-level constant for every row's timeout cue; the bound
   *   is per-project, and two rows in one snapshot can legitimately carry different values. */
  gateTimeoutMs: number | null;
  /** Echoed from the daemon's `GateDescriptor.fallbackOfBatchOpId` via `GateSnapshotEntry`: the `opId`
   *  of the `merge_batch` op whose automatic PER-BRANCH FALLBACK spawned this merge. `null` on every run
   *  not spawned that way. ⚠️ Names the PARENT BATCH's opId, never this run's own `id` — several rows
   *  legitimately share the same value; that IS the grouping key.
   *  ⛔ DO NOT mirror the agent-facing `gate_queue`'s same-named field, which is own-project-scoped (card
   *  80d54122) — this is the HUMAN-only loopback `/api/gates/active`, deliberately unscoped.
   *  @decision 4cacc6f9 — withholding it here would disclose strictly less than the branch name already
   *   emitted on the same row, while breaking cross-project batch attribution. */
  fallbackOfBatchOpId: string | null;
}

/** The active-gates payload: the semaphore's live occupancy + the per-run detail. `cap` is the resolved
 *  daemon-global `maxConcurrentGates` (default 1) — the number of lanes. */
export interface GatesActive {
  cap: number;
  activeCount: number;
  queuedCount: number;
  gates: GateRun[];
}

/** How a settled gate run ended, derived from its orchestration_event detail. `"cancelled"` and
 *  `"skipped"` are DISTINCT non-verdicts — never count either as a `"reject"`/`"pass"` when computing a
 *  rate from a series of {@link GateHistoryRow}s. `"skipped"` is always paired with `gateRan:false`.
 *  `"error"` (card cee17efe) is a FOURTH distinct non-verdict: the dist-importer advisory's own
 *  `mechanismLike` outcome (the scan/build/run machinery itself broke — a bad worktree cut, a build
 *  failure, a harness/usage error with no identifiable failing test) — never a real test red, so it must
 *  never fall through to `"reject"` the way it used to before `gateOutcomeFromDetail` checked
 *  `detail.mechanismLike` explicitly. Today only a `distImporterCheckOnly` row ever carries it.
 *  @decision 3a6f04cc — a `"reject"` row immediately followed (same opId) by a cancelled
 *   `build_gate_retry` row is one unresolved op, not a rejection (transient-kill-retry); a
 *   single-file-retry's own `cancelled:true` never loses attempt 1's real failure (sibling row). */
export type GateOutcome = "pass" | "reject" | "timeout" | "kill" | "cancelled" | "skipped" | "error";

/** One settled gate run in the HISTORY table — reconstructed from a gate-related orchestration_event
 *  (`worker_gate` / `build_gate` / `deploy`), enriched via a JOIN to the keyed session's project/task. */
export interface GateHistoryRow {
  id: string;
  /** Card 0e742b2a: `host:<id>` when the run executed on a compute host, else `null`. A host run is NEVER a local pass or a merge-gate
   *  stand-in: read `hostOutcome` (`pass`/`fail`/`host-lost`/`host-busy`/`unverified`/`refused`) before `outcome`, which folds host-busy and
   *  host-lost into a plain reject. `null` for every local row (never backfilled). */
  where: string | null;
  /** Card 0e742b2a: the compute host's own outcome when `where` is set, else `null`. */
  hostOutcome: string | null;
  gateType: GateType;
  outcome: GateOutcome;
  projectId: string | null;
  projectName: string | null;
  /** Loom-namespaced (the daemon's own session-row id). A named, deliberate exception to the
   *  `loomSessionId`-for-new-fields rule — see the session-id naming policy doc on {@link Session}
   *  (card 7fcb586a) for why this one stays a bare `sessionId`: it's test-pinned by
   *  `packages/daemon/test/gate-history.mjs`. */
  sessionId: string | null;
  taskId: string | null;
  branch: string | null;
  workerLabel: string | null;
  /** Real run time (settle − admission) for the common case — null for rows recorded before durationMs
   *  was stamped, OR (card 3a6f04cc) for a worker self-check cancelled BEFORE it was ever admitted (there
   *  is no admission instant to measure from). ⚠️ Not settle−admission for every non-null row either: a
   *  REUSED merge self-check's `durationMs` measures from a pre-reuse-decision timestamp, not a real
   *  admission (see {@link GateHistoryRow.gateRan}'s own doc — this is exactly why that field exists,
   *  don't infer "did real gate work happen" from this field alone). */
  durationMs: number | null;
  /** ISO timestamp the run settled. */
  endedAt: string;
  /** @decision eb9348b0 — never assume this is always null for a merge row: `gateType:"merge"` now ALSO
   *  falls back to the settled verdict payload at zero extra JOIN/column cost (recovers ~70% of recent
   *  merge-rejection rows vs ~10% for older ones). Still null for the cases that payload doesn't cover.
   *
   *  `opId` (below) is still the reachability key to `gate_status(opId)` for the FULL diagnostic
   *  (`phase`/`stderrTail`/`outputTail`/`exitCode`/`signal`/`timedOut`) whenever this field comes back
   *  null — it was never meant to replace that pivot, only to make the common case (an aggregate scan
   *  for "has test X failed before" across many rows) not need it. */
  failingTest: string | null;
  /** Card 3aec1df6 — the reachability key `gate_history` was missing entirely: feed this to `gate_status`
   *  for the full diagnostic (`gateDetail.failingTest`/`gateDetail.stderrTail`/`outputTail`) a null
   *  `failingTest` above doesn't carry. `null` for a row recorded before this field shipped, for a
   *  `"deploy"` row (never stamped it — deploys don't mint a `pending_gate_ops` op the same way), and for a
   *  `"worker"` row (also never stamped — moot, since a worker-gate row's OWN event already carries
   *  `failingTest` inline, so no pivot is needed there). Populated only for `gateType:"merge"`. */
  opId: string | null;
  /** `outcome === "pass"` — a plain boolean sibling of `outcome` (card 753d9911: agent-facing consumers
   *  asked for a pass/fail flag rather than deriving it from the outcome enum themselves). A `false` row
   *  is exactly the rejected-run case that carries `durationMs` too (recorded unconditionally, before any
   *  pass/fail branching) — this field never being true for a rejection is the whole point.
   *  @decision 3a6f04cc — `passed:false` means something different on a `"cancelled"` row than on a
   *   `"reject"` row, and the SAME trap catches `"skipped"` too — a rejection-rate caller must filter on
   *   `outcome`, never on `passed` alone. */
  passed: boolean;
  /** Whether a gate PROCESS actually spawned for this op — exists so a duration series can exclude
   *  non-runs (a reused/never-spawned row's `durationMs` reflects bookkeeping overhead, not real gate
   *  work) without a per-row pivot to `gate_status(opId)`.
   *  @decision sha:a29f0068 — DERIVED, not a raw stamp everywhere; exactness depends on which signal was
   *   available when the row was written (exact for `reused:true` and any explicitly-stamped row, a
   *   `durationMs`-presence heuristic otherwise, which can read `true` for a row where nothing actually
   *   spawned). */
  gateRan: boolean;
  /** The resolved `maxConcurrentGates` cap in effect when this run was recorded, and how many gates were
   *  concurrently active at its admission — both read straight from the event's own `detail_json` (every
   *  gate kind stamps them unconditionally, same as `durationMs`). `null` only for a row recorded before
   *  this stamping shipped. */
  gateCap: number | null;
  /** ⚠️ Answers ONE narrow question — "how many gates were admitted together AT THE INSTANT this one
   *  started" — and answers it perfectly. Does NOT answer "how many ran at any point during this run":
   *  a gate admitted solo and joined 30s later by a second run reads as uncontended HERE even though it
   *  spent ~95% of its own runtime alongside another one. Treating this as a max-over-run figure is
   *  exactly the mistake card c6750500 was filed to fix. See `concurrentGatesMax` (below) for the field
   *  that actually answers max-over-run — the two are NOT interchangeable and a caller must pick the one
   *  that answers the question actually being asked. */
  concurrentGates: number | null;
  /** The TRUE max-over-run companion to `concurrentGates` (card c6750500) — how many gates were admitted
   *  at ANY point while this run was in flight, derived from `GateSemaphore`'s own admit/release
   *  bookkeeping (not a poll, so no transition can be missed). This is the field to use for "was this run
   *  actually contended", never `concurrentGates` alone. NEVER BACKFILLED: `null` for every row recorded
   *  before card c6750500 shipped, populated only from that point forward — a `null` here does NOT imply
   *  `concurrentGates` is also null (or vice versa), and an analysis spanning older and newer rows must
   *  handle the two fields' independent availability separately rather than assuming one's presence
   *  implies the other's. */
  concurrentGatesMax: number | null;
  /** Card 344ce950 (single-file) / 67030bb9 (bounded multi-file): the bare name of the test file(s) this
   *  run retried together in isolation before declaring a verdict (see gate-runner.ts's
   *  `identifyRetriableTestFiles`) — a comma-joined list of names when more than one file was retried
   *  together (up to `MULTI_FILE_RETRY_MAX`), a bare name for the ordinary N=1 case, byte-identical to
   *  before card 67030bb9. `null` when no such retry fired (the overwhelming majority of rows, unchanged
   *  from before this field existed). Presence alone does NOT imply the run passed — see `retryPassed` for
   *  that. A `passed:true` row carrying a non-null `retriedFile` is WEAKER evidence than an ordinary clean
   *  pass (`retriedFile:null`): the first attempt failed for real and only the isolated re-run came back
   *  green, which is exactly the shape an order-dependent/cross-test-pollution bug can produce (real in
   *  the suite, absent in isolation) — never collapse the two into the same "pass" without checking this
   *  field. */
  retriedFile: string | null;
  /** Card 344ce950: whether the `retriedFile` retry itself passed — `null` whenever `retriedFile` is
   *  `null` (nothing to report); `true`/`false` alongside a non-null `retriedFile`. A `false` here means
   *  the retry ALSO failed and this row rejects exactly as it would have with no retry mechanism at all —
   *  `retriedFile`/`retryPassed:false` are still recorded on a rejected row so a reader can see a retry was
   *  attempted, not just on the weaker-pass case.
   *  ⚠️ ONE EXCEPTION TO THAT PAIRING (card 318ac7b2): `retriedFile` non-null with `retryPassed: null` — a
   *  retry that was IDENTIFIED and attempted but never ran to a verdict, because its OWN admission was
   *  cancelled while still queued. Always paired with `outcome:"cancelled"` on that same row (never `"pass"`
   *  /`"reject"`) — see {@link GateOutcome}'s own doc. Every OTHER non-null `retriedFile` row still pairs it
   *  with a real `true`/`false`. */
  retryPassed: boolean | null;
  /** Code Review, card 67030bb9: WHY the retry mechanism above declined to identify a retry, when it was
   *  actually called — one of `identifyRetriableTestFiles`'s own (daemon-internal) decline-reason strings
   *  (e.g. `"no-fail-tier-match"`, `"count-mismatch"`, `"over-cap"`, `"harness-not-executed"`,
   *  `"unparseable-name"`, `"file-not-found"`, `"duplicate-name"`), typed loosely as `string` here rather
   *  than importing that daemon-internal union into this shared package. Mutually exclusive with a non-null
   *  `retriedFile` on the SAME row, by construction — a retry is either identified (eligible for
   *  `retriedFile`) or declined (eligible for THIS field), never both. `null` means EITHER the retry
   *  mechanism was never even invoked (the row's own gate failure wasn't the "genuine" shape that gate would
   *  ever be called for) OR this row predates this field — never conflate either with "eligible". */
  retryDeclineReason: string | null;
  /** @decision a0d1165c — sibling of `retriedFile`/`retryPassed`; DERIVED from the row's own event kind,
   *  mutually exclusive with a non-null `retriedFile` on the same row, and never conflated with
   *  `PendingGateOpVerdict`'s own same-named, differently-computed field. */
  transientRetried: boolean;
  /** @decision 6ca4b1a0 — NEVER read this off the raw `orchestration_events.detail_json` — join
   *  `pending_gate_ops` by `opId` instead, the one place the true/false/null tri-state survives (raw
   *  detail can't distinguish "genuinely not reduced" from "reduction never computed").
   *
   *  A caller building a duration series must bucket on this field: never pool a `true` row with a
   *  `false`/`null` row (measured 12.9× duration gap), and never pool `null` with `false` either —
   *  `null` means "not determinable", not "known full run". */
  emitCompareReduced: boolean | null;
  /** @decision fd0d34da — every value here must stay a CATEGORY — never a path, filename, or error
   *  string — since this field is deliberately left unredacted cross-project unlike `reason`. Present
   *  ONLY alongside `emitCompareReduced === null`, never alongside a genuine `false` (notReducible). */
  emitCompareNotApplicableKind: string | null;
  /** Card e8df2659: WHY a `"skipped"` row skipped the gate — `"gate-disabled"` (a human turned the project's
   *  merge gate off), `"gate-interval"` (card 6f13746c: gate off + an interval set, and it was not this landing's turn) or `"inert-docs-only-diff"`; `null` for every non-skipped row and any row that predates
   *  this field. Read `outcome:"skipped"` first; this only names the cause.
   *  Card 92eeb319: a `merge_batch` that landed nothing (every candidate dropped at assembly) settles `gate_status` with
   *  `skipReason:"all-candidates-dropped"` but never writes a row here — no gate ran, so no `build_gate` event exists.
   *  Card 0d372516 (round 2): same "never writes a row here" shape for a `merge_batch` whose assembly ABORTED EARLY
   *  on a candidate's own unverified rollback — `gate_status` settles `skipReason:"assembly-aborted-rollback-unverified"`. */
  skipReason: string | null;
  /** Card 4a95e9fc: the manager's RECORDED (never authenticated) reason a landing went ungated although a red `run_gate` self-check sat on its
   *  branch tip; `null` on every other row. Never a pass — read `outcome` first. */
  overrideReason: string | null;
  /** Card 87798130: the opId of the red `run_gate` self-check that bore on this merge's gate decision, read verbatim from the
   *  `build_gate` event's own `redSelfCheckOpId` (card 4a95e9fc); `null` when none was recorded and on every row that predates it.
   *  Set both when the red was overridden (paired with a non-null `overrideReason`) and when it forced the real gate to run. */
  redSelfCheckOpId: string | null;
  /** The branch head this gate actually ran on: a `worker_gate` row's `settleHead`, a `build_gate` row's `gatedTip`. `null` when no gate ran (a skip or reuse), when the head could not be read, and on every row recorded before this field existed (never backfilled). Read it with `outcome`/`gateRan`, never alone. */
  gatedTip: string | null;
  /** Card bd9a483b: `true` ONLY for the `ungatedLandingCheckCommand` safety-net check — see that field's
   *  own canonical doc (`OrchestrationConfig.ungatedLandingCheckCommand`, shared/config.ts) for the full
   *  contract; not restated here. Its OWN distinct `worker_gate`-kind row (`gateType:"worker"`, own
   *  `opId`, never sharing the landing's own merge opId) — `skipReason` is always `null` on this row (it
   *  names why a MERGE's gate was skipped; this isn't a merge row). `outcome`/`passed`/`durationMs`/
   *  `failingTest`/`outputTail` describe the check itself, exactly like an ordinary gate row describes a
   *  real gate. `countGateEvents` tallies a `landingCheckOnly:true` row under its own `"landingCheck"`
   *  bucket, separate from both `"worker"` and `"merge"`. `false` on every ordinary row, never `null`. */
  landingCheckOnly: boolean;
  /** Card cee17efe — `true` ONLY for the automatic post-ungated-landing dist-importer advisory. Its OWN
   *  distinct `worker_gate`-kind row (`gateType:"worker"`), never a real worker self-check and never
   *  sharing an opId with the landing's own merge. `countGateEvents` tallies a
   *  `distImporterCheckOnly:true` row under its own `"distImporterCheck"` bucket, separate from
   *  `"worker"`, `"merge"`, and `"landingCheck"`. `false` on every ordinary row, never `null`. */
  distImporterCheckOnly: boolean;
  /** @decision 6ca4b1a0 — present (non-null) ONLY alongside `emitCompareReduced: true`; VACUOUS ON ONE
   *  OF TWO ARMS — never read alone, always alongside `emitCompareTestFiles` (below).
   *
   *  @decision 0984260f
   *
   *  The two arms are NOT mutually exclusive — a non-zero count alongside a non-empty
   *   `emitCompareTestFiles` does not make the count vacuous. */
  emitCompareIdenticalCount: number | null;
  /** Card 6ca4b1a0 — the changed `test/*.mjs` file(s) this reduced run ran instead of the full suite.
   *  Present (as an array — possibly EMPTY on the emit-identity arm) whenever `emitCompareReduced: true`;
   *  `null` otherwise. Paired 1:1 with `emitCompareIdenticalCount` (both present together or both `null`,
   *  never one without the other) so that field's `0` is never misread in isolation — see its own doc for
   *  the two-arm (now three-shape, card 0984260f) discipline this pairing exists to disambiguate.
   *  The `[loom:merge-done]` nudge text this mirrors ALWAYS prints the compiled-file count, including when
   *  it is zero, so it fully discriminates all three shapes without reading either field: "0 compiled
   *  file(s) … + N changed test file(s)" is the vacuous-zero (changed-test-files-alone) arm; ">0 compiled
   *  file(s) … + N changed test file(s)" is the MIXED arm — the count is real; ">0 compiled file(s)" with
   *  no changed-test-file clause is the emit-identity-alone arm. */
  emitCompareTestFiles: string[] | null;
  /** Card 10fd660b — the BATCHED-merge shape (`merge_batch`, card dbc6f660): one gate run that lands N
   *  worker branches together. Such a run legitimately has NO single branch, so `branch`/`taskId` above
   *  are `null` BY DESIGN (that null pair is the batch signature other readers already key on) and MUST
   *  NOT be back-filled with a synthesized value — read these three fields instead. `false`/`null` on
   *  every ordinary solo gate, which keeps rendering off `branch` exactly as before.
   *  ⚠️ `branchCount` is the POST-ASSEMBLY LANDED count, NOT the requested one — a batch can drop a
   *  branch at assembly (a conflict), so it can be SMALLER than `batchBranches.length`. ⛔ Never use
   *  `batchBranches.length` as the landed count (the trap recorded on card cf0e2e3b): that array is the
   *  REQUESTED set, captured before assembly. `null` only on a row/run recorded before the count was
   *  stamped. */
  batched: boolean;
  branchCount: number | null;
  batchBranches: string[] | null;
  /** Card b480dda9 — the WHOLESALE-FORFEIT annotation `batched`/`branchCount`/`batchBranches` above
   *  couldn't express: main advanced between the batch worktree being cut and its post-gate
   *  fast-forward, so the batch's own gate genuinely passed and is recorded as such (`outcome`/`passed`
   *  above are UNCHANGED by this field — do not derive a different verdict from it), but nothing actually
   *  landed — every candidate branch fell back to its own individual gate instead. An operator reading
   *  `outcome`/`passed`/`branchCount` alone on a forfeited row would see an ordinary green K=N batch for a
   *  run that landed ZERO branches; this field is what makes that distinguishable at a glance. `true` only
   *  when a sibling `batch_merge_forfeited` event shares this row's own `opId` (see `mergeBatch`'s own
   *  header doc, sessions/service.ts); `false` on every other row, batched or not — including an ordinary
   *  batch that landed all N, which this field must never make render any differently (the positive
   *  control this card's own DoD names). Do NOT "fix" a forfeited row by zeroing `branchCount` instead —
   *  that count is the real, correct post-assembly figure at the moment the gate settled; the forfeit is
   *  a separate, later fact and belongs in its own field, not a falsified count. */
  batchForfeited: boolean;
  /** Card 55cd3538 — the POST-HOC counterpart to `gate_queue`'s live-only `fallbackOfBatchOpId` (card
   *  19256231, {@link GateDescriptor.fallbackOfBatchOpId}): once one of a batch's own per-branch fallback
   *  merges drains out of `gate_queue`, that live tag is gone for good — this field is the SAME id,
   *  stamped durably onto the row's own underlying event, so a reader looking minutes (or days) later can
   *  still answer "which batch spawned this merge?" from `gate_history` alone. Non-null ONLY on a row
   *  from one of `mergeBatch`'s own automatic per-branch fallback confirms (`runFallback`, sessions/
   *  service.ts); `null` on every ordinary solo merge AND on the batch's own gate row itself (that one
   *  self-identifies via `batched`/`batchBranches` above instead — the two fields are never both non-null
   *  on the same row). `null` also for every row recorded before this field shipped, same never-
   *  backfilled discipline as `concurrentGatesMax`/`retriedFile` above. */
  fallbackOfBatchOpId: string | null;
}

/** A bounded page of gate history (mirrors {@link ArchivedSessionsPage}'s {items,total,limit} contract so
 *  a "load more" UI can size itself + tell when its requested limit was server-clamped). */
export interface GateHistoryPage {
  items: GateHistoryRow[];
  total: number;
  limit: number;
}

/** A read-only vault file-tree entry. */
export interface VaultEntry {
  path: string; // relative to the project's vault folder, forward slashes
  type: "file" | "dir";
}

/**
 * A board task's priority: four levels, LOW number = HIGHER priority. Each maps to a theme tone for
 * its card chip (p0 red, p1 amber, p2 cyan/dim, p3 muted). `p2` (Normal) is the DEFAULT — every new
 * task and every backfilled legacy row carries it. Columns order high→low (p0 first) by (priority,
 * position).
 */
export type TaskPriority = "p0" | "p1" | "p2" | "p3";
/** The default priority for a new / un-prioritized task (Normal). */
export const DEFAULT_TASK_PRIORITY: TaskPriority = "p2";

/**
 * Card 0d4bc3f0 (board-hygiene): the lifecycle of ONE hand-off recorded in {@link Task.deferredItems}.
 * `"open"` (the create-time default, `tasks_defer_item`) means nobody has yet said whether it landed.
 * `"acknowledged"`/`"declined"` are both terminal, human-legible outcomes an agent stamps explicitly via
 * `tasks_defer_item_ack` — Loom never infers either from anything else the recipient card does (a merge,
 * a column move, a close), so a hand-off that's genuinely dropped stays `"open"` forever instead of being
 * silently read as "handled" just because time passed.
 */
export type DeferredItemStatus = "open" | "acknowledged" | "declined";

/**
 * One entry of `Task.deferredItems` (card 0d4bc3f0) — a DoD sub-item this card deferred onto ANOTHER
 * card, recorded structurally instead of living only in `Related:` prose a later rescope can silently
 * overwrite (the defect this card fixes: a hand-off that only exists in prose evaporates the instant
 * anyone rewrites the DoD around it — see the card body's own "drop 2" for a rescope that happened while
 * the person doing it was reading a report about exactly this failure mode). `id` addresses this ONE
 * entry for a later {@link DeferredItemStatus} update; `toTaskId` is the FULL id of the receiving task,
 * resolved at write time (mirrors `Task.deferredUntilTaskId`'s own normalization — never a raw
 * caller-supplied prefix, so a read never has to re-resolve one). Written by `tasks_defer_item`
 * (mcp/tasks.ts `deferTaskItem`) — never a raw `tasks_update` patch field, so an append can never race a
 * concurrent one into a lost update (see that function's own doc).
 */
export interface DeferredItem {
  id: string;
  text: string;
  toTaskId: string;
  status: DeferredItemStatus;
  createdAt: string;
  updatedAt: string;
}

/**
 * Card 74716cfb — the class of event {@link Task.deferredUntilEvent} can name. Scoped to what the
 * gate-outcome nudge composition sites (`sessions/service.ts`) can actually detect at the moment they
 * fire, not an exhaustive future taxonomy:
 * - `"gate-fail-naming"`: a gate/merge run whose `run-summary.failedNames` (the dense, structurally-
 *   correct list of failed test files — NOT `gateDetail.failingTest`, which only carries a name on a
 *   minority of failed rows) includes `key` (a test file name/path).
 * - `"request-answered"`: `key` (a Question/Request id) transitions to `state:"answered"` — wired by
 *   `orchestration/deferred-trigger-notice.ts`'s `requestAnsweredTriggerNotice` (card f75a2202), appended
 *   to the "your question was answered" nudge at every site that pushes one to the asker.
 *
 * @decision ca0957d7 — only `"request-answered"` gets a read-time dangling-key detector (see
 * `Task.deferredStuck`'s own doc). `"gate-fail-naming"` deliberately has none — see the full record for why.
 */
export type DeferredUntilEventKind = "gate-fail-naming" | "request-answered";

/**
 * Card 74716cfb — a STRUCTURED annotation naming the exact event a deferred card is waiting on, so a
 * gate-outcome nudge can point a reader at it the moment that event fires (see `sessions/service.ts`'s
 * `[loom:merge-rejected]`/`[loom:gate-failed]` composition — the two sites named in the card's own
 * "binding" note).
 * @decision 74716cfb — never derive this (or anything like it) by scanning `deferredReason` prose for a
 * matching name — a reason can name something it already ruled out, and a scanner cannot tell the
 * difference (proven unsound on this board's own data).
 *
 * 🔴 NEVER AUTO-CLEARS — unlike {@link Task.deferredUntilTaskId}, this field only ANNOTATES which event
 * to watch for; it carries no release semantics of its own; `deferred`/`deferredReason` are completely
 * untouched by anything that reads it. Every card in this class documents that release is a JUDGEMENT
 * CALL made by a reader after reading the card's own `deferredReason` in full — a nudge naming a matching
 * event is a POINTER to go read that reason, never proof the card should be released.
 *
 * @decision ca0957d7 — a `"request-answered"` key resolving to `cancelled`/not-found sets `Task.deferredStuck`
 * (visibility only, still never auto-clears `deferred`) — see the full record for why.
 *
 * Validated at set time (`updateProjectTask`, mcp/tasks.ts): `kind` must be one of
 * {@link DeferredUntilEventKind}'s known values and `key` a non-empty string, or the whole patch is
 * rejected (nothing written) — same "reject malformed, never store it" posture as every other guard in
 * that function. `null`/absent (the default) is the byte-identical-to-today case.
 */
export interface DeferredUntilEvent {
  kind: DeferredUntilEventKind;
  key: string;
}

export interface Task {
  id: TaskId;
  projectId: ProjectId;
  title: string;
  body: string;
  columnKey: string; // references a resolved kanban column key
  position: number;  // fractional index for cheap reordering
  priority: TaskPriority; // p0 (critical) → p3 (low); default p2 (normal)
  /**
   * Owner-gated HOLD flag: a card parked in an actionable lane that the OWNER has gated ("don't pick
   * this up — it's parked on a product decision") yet is NOT in the `blocked` brake lane. The idle
   * watchdog DISCOUNTS a held card from its "actionable" count so it never nags a manager to pick up a
   * card it's forbidden to touch. Additive + default false; distinct from `blocked` (the owner's brake
   * lane) — `held` is the "parked-in-todo, owner-gated, don't nag" signal.
   *
   * SET is freely agent-callable (setting a brake is always safe); CLEARING is the dangerous direction —
   * see {@link heldBy}. A human hold (`heldBy:"human"`) can ONLY be cleared via the human-only REST/UI
   * path, never via an agent MCP tool (card 9b0373c0, Platform-Audit bb23d15a) — enforced at
   * `updateProjectTask` (daemon `mcp/tasks.ts`), the one choke point both agent-facing task-update
   * surfaces (`tasks_update` and the Lead's cross-project `project_task_update`) share.
   */
  held?: boolean;
  /**
   * Provenance of the CURRENT `held` value: `"human"` (set via REST/UI), `"agent"` (set via an agent MCP
   * tool), or `null`/absent (never set, or held is currently false). Stamped SERVER-SIDE only — never a
   * client-suppliable field on any agent tool's input schema, so an agent can never forge `"human"` to
   * dodge the clear-refusal above. Meaningful only while `held` is true; a clear resets it to `null`.
   */
  heldBy?: "human" | "agent" | null;
  /**
   * Card 0ad1ca68 — a STANDING annotation naming WHICH owner Request this card's hold traces back to,
   * independent of `held`/`deferred` themselves and independent of that Request's OWN `taskId` (a
   * project-wide owner "decision" Request is very often filed with `taskId:null`, or tied to a sibling/
   * epic card rather than this one — see `Question.taskId`'s own single-task limitation).
   * @decision 0ad1ca68 — never rely on body prose alone to trace a held card back to its gating Request —
   * the Request stops showing up as a live pending question the moment it's answered/consumed, exactly
   * when a manager most needs to find it.
   *
   * Deliberately NOT auto-populated and NOT auto-cleared: nothing infers this from `question_ask`'s own
   * (single, optional) `taskId` — a manager/agent sets it explicitly via `tasks_update` when it recognizes
   * "this card's hold traces back to request X", and it stays set even once that request is answered/
   * consumed/cancelled (that's the whole point — the link must SURVIVE the request leaving the live
   * pending set). Validated at set time (`updateProjectTask`, mcp/tasks.ts): must resolve to a real
   * request in THIS project; `null` clears it. Resolved LIVE (never cached) at read time by
   * `resolveHeldRequestState` — a dangling reference (the request was since deleted) degrades to a
   * fail-visible "not-found" state, mirroring `deferredUntilTaskId`'s own "never silently drop" posture
   * for a dangling blocker reference.
   */
  heldRequestId?: string | null;
  /**
   * Manager-settable DEFERRED flag: a card the MANAGER is intentionally sequencing behind other work —
   * its own dependency-gating/ordering marker, orthogonal to `held` (the owner's SOLE brake). The idle
   * watchdog discounts a deferred card from its "actionable" count (same treatment as `held`), but
   * UNLIKE `held`, `worker_spawn` never refuses a deferred card — it's not a brake. Additive + default
   * false; manager-settable (NOT owner-gated, unlike `held`) via `tasks_update`.
   */
  deferred?: boolean;
  /**
   * @decision 793ac76d — an OPTIONAL companion to `deferred`: "deferred until THIS task merges," which
   * auto-clears `deferred` on the named task's observed `merged` state. `null`/absent (default) means no
   * auto-clear at all — load-bearing for an owner-gated or external-upstream deferral.
   *
   * A dangling blocker reference (the named task was deleted) degrades to "stays deferred", never throws.
   *
   * @decision 022659ac — widens to an array of blockers: `deferred` auto-clears only once ALL have
   * merged (AND); `deferredStuck` (below) is the OR across all of them — ANY one dangling or
   * closed-with-no-merge trips it, even while the others are still cleanly pending.
   *
   * A single resolved blocker always collapses back to a bare string, never a 1-element array.
   */
  deferredUntilTaskId?: string | string[] | null;
  /**
   * @decision 93669813 — never read `true` as "proven unreachable": `merged === null` can also mean
   * "shipped outside the scan window" or "a transient git read failure" — this is a DELIBERATE
   * fail-toward-VISIBLE choice.
   *
   * Never auto-clears `deferred` itself — a 0-commit close is legitimate, and `deferred` stays keyed on
   * `merged` exactly as it always was.
   *
   * @decision ca0957d7 — ALSO covers a `deferredUntilEvent.kind === "request-answered"` whose Request has
   * since been cancelled/superseded (or no longer resolves): that trigger can never fire again either. An
   * `"answered"`/`"consumed"` request is NOT stuck — it already fired; release is still the reader's call.
   */
  deferredStuck?: boolean;
  /**
   * @decision c90e9525 — never bump this on an edit that only touches the reason text — it answers
   * "since when has it actually been deferred", not "when was this last edited" (that's `updatedAt`).
   * `null` means "unknown", NEVER backfilled to "just now" for a legacy row predating this column.
   */
  deferredAt?: string | null;
  /**
   * @decision c90e9525 — a write that would leave the card manually deferred (`deferred:true`, no
   * `deferredUntilTaskId`) with no reason recorded is REJECTED — a date alone does not satisfy this
   * field's purpose. Not required for a route-(a) deferral; that route self-explains differently.
   */
  deferredReason?: string | null;
  /**
   * @decision 0d4bc3f0 — written ONLY via `tasks_defer_item`/`tasks_defer_item_ack`, never a raw
   * `tasks_update` patch. Never omit when empty to save bytes — the always-present `[]` is deliberate
   * for consumer-shape uniformity (a measured, accepted NDJSON spill-budget cost).
   *
   * This is the OUTBOUND view; the INBOUND view is `TaskWithRequests.incomingDeferredItems`, a different,
   * derived read-time scan — never assume a card must be told a donor's id in advance to detect a hand-off.
   */
  deferredItems?: DeferredItem[];
  /**
   * Card 74716cfb — see {@link DeferredUntilEvent}'s own doc for the full contract (never auto-clears,
   * validated kind/key at set time, never scanned from `deferredReason` prose). `null`/absent is the
   * default — a manual deferral with no structured trigger annotation, byte-identical to every card
   * before this field existed.
   */
  deferredUntilEvent?: DeferredUntilEvent | null;
  /**
   * Multi-repo epic 49136451, phase 1: which of the project's registry repos this card targets —
   * a key into `Project.repos`, or `null`/absent (the default) meaning the project's PRIMARY repo
   * (`repoPath`). One task = one repo (cross-repo atomic tasks are deliberately deferred — see the
   * epic). Validated against the project's registry at write time (`mcp/tasks.ts`
   * `createProjectTask`/`updateProjectTask`, the REST task routes) — an unknown key is rejected, so a
   * stored `repoKey` always names a registry entry that existed at write time. It can still go STALE
   * if the registry is later edited to remove that entry; `resolveRepo` treats that as an explicit
   * error, but read paths (`tasks_get`/`tasks_list`) degrade it to the primary repo rather than
   * failing the whole read — see `mcp/tasks.ts` `resolveMergedInfo`. Resolve via `resolveRepo`
   * (`projects/resolve-repo.ts`), never by reading this field directly.
   */
  repoKey?: string | null;
  /**
   * @decision 1eebc46a — a CACHE, never the ground truth: the MCP `tasks_get`/`tasks_list` `merged`
   * field (`TaskWithMerged`) stays the live-verified answer agents rely on.
   *
   * Never treat these columns as authoritative for an agent-facing "is this merged" check — they exist
   * purely so the web board/drawer avoid the per-poll git-scan cost (measured ~40s at ~1200 cards) this
   * cache exists to skip.
   */
  mergedSha?: string | null;
  mergedRepoKey?: string | null;
  mergedDate?: string | null;
  /**
   * Which verification mode produced `mergedSha` (card 52e978ad) — mirrors the daemon's
   * `MergedVerificationMode` (`git/worktrees.ts`): `"content"` (byte-verified against a still-live branch
   * tip), `"pathset"` (same files, via a persisted path-set trailer), `"trailer-only"` (trailer PRESENCE
   * alone, weakest), or `"ledger"` (card aa09a59a — a read-time ledger match, re-verified reachable; the
   * sha WAS content-verified when it landed). `null`/absent means unknown, not unverified — this card
   * either hasn't been through the verification-aware write path, or that path didn't know its own mode
   * (the fresh-squash confirm always does: `"content"`). The web board/drawer render a muted, qualified
   * treatment for `"trailer-only"`, a confident tick with its OWN tooltip for `"ledger"`, and the plain
   * confident tick (no qualifier) for everything else, including absent.
   */
  mergedVerification?: "content" | "pathset" | "trailer-only" | "ledger" | null;
  /**
   * Provenance of the ship-state stamp (card 494332aa). `null`/absent = written by a real landing (or a legacy
   * row whose origin is unknown). `"backfill"` = the WHOLE stamp (sha/date/tier) is a read-time scan result the
   * drawer's lazy backfill cached — not a record of the landing — so it is re-derived on every
   * `GET /api/tasks/:id` (a later correction or revocation reaches it) and is never presented as the tier
   * "at merge". `"backfill-verification"` = the sha came from a real landing but the tier was filled in by a
   * read-time scan; only the tier is read-time.
   */
  mergedStampSource?: "backfill" | "backfill-verification" | null;
  /**
   * Card 3df86c87 — this card's PARENT (same project only), or `null`/absent for a top-level card. Max 2
   * levels below a top card (epic → task → subtask); no type field ("epic" = "has children"). Validated at
   * write time (daemon `tasks/relations.ts`); deleting the parent makes its children top-level.
   */
  parentId?: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * @decision d0978321 — a CONTENT counter, not a row counter: advances ONLY when `title`/`body` actually
   * change, never on a field-only move (column/priority/held/deferred/position/repoKey/etc).
   *
   * Never read an unchanged `version` across two reads as "the card is unchanged" — it only means
   * title/body haven't changed; the card may have moved column, changed priority, or auto-cleared its
   * deferral.
   */
  version: number;
}

/**
 * The board LIST projection `GET /api/projects/:id/board` returns (card 4fa2c146 — the 2026-07-16 perf
 * profile found this route shipping every DONE card's full body: 2.79MB / 1263 tasks, polled every 4s).
 * A LIVE (non-terminal-column) task keeps its full `body` — the common edit path pays no extra round
 * trip. A DONE task's `body` is dropped to `hasBody` only; its drawer lazy-fetches the full body on open
 * via `GET /api/tasks/:id`. `hasBody` is always accurate (derived server-side), so a card's "has a
 * description" indicator never depends on whether `body` happens to be present on this row.
 */
export type BoardTask = Omit<Task, "body"> & {
  body?: string;
  hasBody: boolean;
  /** Card 3df86c87 — light relation roll-up for the board list (no relation arrays; the drawer's
   *  `GET /api/tasks/:id` carries the full {@link TaskRelationView}). */
  childCount: number;
  childDone: number;
  blockedByOpen: number;
  /** The first OPEN blocker, for a "deferred: waits on X" badge; `null` when nothing open blocks this card. */
  blockedByFirst: { id: string; title: string } | null;
};

/** The minimal shape {@link byRecentlyDone} needs — `Task` and {@link BoardTask} both satisfy it. */
export type RecentlyDoneSortable = Pick<Task, "updatedAt" | "position" | "id">;

/**
 * A DONE lane's card order: most-recently-done first. `updatedAt` (an ISO string, so a lexical compare
 * is chronological) is the stand-in for completion time; tie-break on `position` then `id` so two cards
 * sharing a timestamp never reshuffle between reads (deterministic, no flicker on the board's poll).
 *
 * Lives HERE, in shared, because two independent readers must agree on it exactly: the web board sorts
 * the lane it renders, and `GET /api/projects/:id/board?doneLimit=N` picks *which* N cards to ship by
 * the same order (card a483cbec). A second copy of this comparator is a window that disagrees with the
 * lane it fills — the client would render the server's "newest N" in a different order, or page past
 * cards the server never sent.
 */
export const byRecentlyDone = (a: RecentlyDoneSortable, b: RecentlyDoneSortable): number =>
  a.updatedAt === b.updatedAt ? (a.position - b.position || (a.id < b.id ? -1 : 1)) : (a.updatedAt > b.updatedAt ? -1 : 1);

/** Card 3df86c87 — the three task relation types (docs/decisions/3df86c87-*.md). Only `blocks` drives scheduling. */
export type TaskRelationType = "blocks" | "related" | "discovered-from";

/** A card as shown from the other side of a relation/parent link. `resolved` is present on `blocks` edges
 *  only and is derived at read time (blocker in the terminal column, or merged) — never stored. */
export interface TaskRelationRef {
  id: string;
  title: string;
  columnKey: string;
  resolved?: boolean;
  /** `true` ONLY on a blockedBy/blocks item that is auto-released deferral HISTORY (card 3df86c87): it is not a
   *  declared dependency and is not live — do NOT send it back in a blockedBy/blocks write. Distinct from a
   *  declared edge that is merely `resolved` because its blocker is done. Absent otherwise. */
  released?: true;
}

/** Card 3df86c87 — a task's full parent/children/relations view (`GET /api/tasks/:id`, `tasks_get`). */
export interface TaskRelationView {
  parentId: string | null;
  parent: { id: string; title: string; columnKey: string } | null;
  /** `done`/`total` are always exact; `items` is capped (TASK_CHILDREN_ITEMS_CAP) on a very wide epic. */
  children: { done: number; total: number; items: Array<{ id: string; title: string; columnKey: string; priority: TaskPriority }> };
  relations: {
    blockedBy: TaskRelationRef[];
    blocks: TaskRelationRef[];
    related: TaskRelationRef[];
    discoveredFrom: TaskRelationRef[];
    discoveries: TaskRelationRef[];
  };
}

/** Cap on `TaskRelationView.children.items` (card 3df86c87); the roll-up counts are never capped. */
export const TASK_CHILDREN_ITEMS_CAP = 100;

/**
 * A project-scoped SHARED memory note (card 2fd9abf9) — durable, fleet-shared project knowledge any
 * worker/manager can write (`memory_write`) and every kickoff can retrieve (pinned always + FTS5-matched
 * "related" notes). `key` is a stable slug: `memory_write` UPSERTS by `(projectId, key)`, so writing the
 * same key again updates the note in place rather than accumulating a duplicate. `pinned` notes ride in
 * full on EVERY kickoff and are NEVER evicted; unpinned notes are subject to the per-project `maxNotes`
 * bounded-store eviction (least-recently-RETRIEVED first — see `evictProjectMemoryOverCap` in db.ts).
 * `lastRetrievedAt`/`retrievalCount` are bumped only when a note is actually included in an injected
 * kickoff (not on every read), so eviction reflects genuine usefulness, not raw age.
 */
export interface ProjectMemoryEntry {
  id: string;
  projectId: ProjectId;
  key: string;
  title: string;
  text: string;
  pinned: boolean;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  lastRetrievedAt: string | null;
  retrievalCount: number;
  /**
   * Monotonic optimistic-concurrency token (card a5f98bb4) — starts at 1, incremented by exactly 1 on
   * every write, atomically in SQL. NOT derived from `updatedAt`: a coarse or colliding clock (same-ms
   * timestamps from two distinct writes — a real risk on some hosts/OSes) would let two writes share an
   * `updatedAt` and defeat a timestamp-based compare-and-set; an integer counter cannot collide this way.
   * This is the field `memory_write`'s `baseVersion` compares against.
   */
  version: number;
  /**
   * Card e6d270b3 — an OPTIONAL, EXPLICIT link from this note to one or more Requests (`question_ask`
   * rows), set via `memory_write`'s `requestIds` param. Never regex-sniffed out of `text` (that class of
   * bug — an ambiguous 8-char id-prefix match — already shipped and was fixed once, `3a3f587`); an id here
   * is only ever what the writer explicitly passed. `null` (the common case) means this note links
   * nothing. The linked request's STATE is deliberately NOT stored here — it's resolved fresh against the
   * live requests store every time the note is read (kickoff injection / `memory_read` / `memory_list` —
   * see `sessions/project-memory-request-links.ts`), so a note written while a request was PENDING
   * self-corrects the moment the owner answers it, instead of freezing "PENDING" forever.
   */
  requestIds: string[] | null;
  /**
   * @decision aeec1880 — an OPTIONAL trigger predicate that gates a `pinned:true` note's delivery to
   * kickoffs whose text names a matching PATH glob, instead of pinning it globally. `null` (default)
   * behaves EXACTLY as `pinned` always has.
   *
   * Inert on an unpinned note, and always bypassed by `"never-drop"` (that floor must never be silently
   * weakened). Stays FTS-reachable even when its predicate doesn't fire — must never become LESS
   * reachable than an ordinary unpinned note.
   */
  triggerGlob: string | null;
  /** Optional kickoff scope: session roles this note is delivered to; `null` = all.
   *  @decision 603fa438 — scope filters BEFORE pinned/never-drop/trigger rules; never hides the note from memory_read. */
  roles: string[] | null;
  /** Same contract as {@link roles}, keyed on the spawned session's repo (`"primary"` = the project's own repo). */
  repoKeys: string[] | null;
  /**
   * @decision 57a91801 — gates KICKOFF DELIVERY only (every tier); never read as deletion, an eviction
   * exemption, or a near-duplicate exclusion. See the decision record for the full field contract.
   */
  expiresAt: string | null;
  /**
   * Who last wrote this note, captured SERVER-SIDE from the calling session (never an agent-supplied
   * field). `null` is an EXPLICIT "writer unknown" — every row written before this field existed, and any
   * write path with no calling session (the e2e seed route) — never a guess.
   */
  lastWriter: ProjectMemoryWriter | null;
}

/**
 * The session that made a project-memory write (card 06fe6061) — resolved by the daemon from the calling
 * MCP session, so it cannot be spoofed by tool arguments. `role` and `agentName` are a snapshot at write
 * time (the session row or agent may later change or be deleted); each is `null` when it did not resolve.
 */
export interface ProjectMemoryWriter {
  sessionId: string;
  role: string | null;
  agentName: string | null;
}

/**
 * Card 57a91801 — true iff `m.expiresAt` names an instant at or before `nowMs`. `null`/`undefined`
 * (every note written before this field existed, and every hermetic test fixture that never sets it)
 * is never expired — this is the single shared predicate `db.ts`, `project-memory-recall.ts`, and
 * `mcp/memory.ts` all defer to, so "is this note still deliverable" can never silently diverge between
 * the write-time advisories and the real kickoff digest. A stored value that fails to parse as a date
 * (should be unreachable past `memory_write`'s own format validation, but defensive here too) is treated
 * as NOT expired — a corrupt/legacy value must make a note LESS likely to be wrongly hidden, never more.
 */
export function isProjectMemoryExpired(m: { expiresAt?: string | null }, nowMs: number = Date.now()): boolean {
  if (!m.expiresAt) return false;
  const t = Date.parse(m.expiresAt);
  if (Number.isNaN(t)) return false;
  return t <= nowMs;
}

/**
 * One row of a project-memory note's append-only prior-text history (card 5ccc2462) — written whenever a
 * `memory_write` update actually CHANGES `text` (a metadata-only patch — title/pinned/tags/etc with
 * `text` omitted or resent byte-identical — writes no row; neither does a brand-new key, which has no
 * prior text to record). `version` is the `ProjectMemoryEntry.version` this transition PRODUCED: `oldText`
 * was the note's text as of `version - 1`, `newText` is its text as of `version`. Scoped to the note's
 * `key`, not a live foreign key to its row `id` — a `memory_forget` followed by a fresh `memory_write`
 * under the same key keeps appending to the SAME history, since "what has this key said over time" spans
 * every incarnation of that key (see `memory_history`'s own tool description for the full rationale).
 */
export interface ProjectMemoryHistoryEntry {
  id: string;
  projectId: ProjectId;
  key: string;
  version: number;
  oldText: string;
  newText: string;
  updatedAt: string;
  /** The session that produced this version (card 06fe6061); `null` = writer unknown (a pre-migration row). */
  writer: ProjectMemoryWriter | null;
}

/**
 * One note's INBOUND `[[wikilink]]` backlinks (card e4e180ad), structured for navigation rather than the
 * prose annotation lines the agent-facing `memory_read`/`memory_list` tools render (see the daemon's
 * `mcp/memory.ts` `ProjectMemoryEntryWithLinks.backlinks: string[]`) — this is the shape
 * `GET /api/projects/:id/memory` (card d371a9bf) serves the human Memory UI so it can link straight to
 * each inbound key instead of parsing text. `totalFound` is the TRUE count before the cap (mirrors the
 * daemon's `findInboundBacklinks`) — `totalFound > keys.length` means truncated, never silent.
 */
export interface ProjectMemoryBacklinks {
  keys: string[];
  totalFound: number;
}

/** {@link ProjectMemoryEntry} plus its resolved {@link ProjectMemoryBacklinks} — the REST shape for the
 *  human Memory UI (card d371a9bf). Deliberately NOT `requestAnnotations`/`everDelivered` — see that
 *  card's decision block for why those two stay agent-only. */
export type ProjectMemoryEntryWithBacklinks = ProjectMemoryEntry & { backlinks: ProjectMemoryBacklinks };

/**
 * LEGACY owner-gated / HOLD title heuristic — RETAINED ONLY for the one-time boot backfill that seeds the
 * structured `Task.held` flag from pre-existing cards (db.backfillHeldFromTitlesOnce). It is NO LONGER the
 * live idle-watchdog discount signal: that now keys SOLELY off `Task.held` (set explicitly by the owner via
 * the board / tasks_update), so a card titled with uppercase HOLD/CONFIRM is NOT discounted unless flagged.
 *
 * The old brittleness this replaces: a legit card whose title merely contained "HOLD"/"CONFIRM" (e.g.
 * "fix(pty): … — CONFIRM run-role intent first" as a real, actionable task) was silently discounted. The
 * flag makes the gate explicit. Keep this UPPERCASE word-boundary matcher as the backfill seed only — do
 * NOT reintroduce it on the live discount path.
 */
const OWNER_HELD_TITLE_RE = /\b(HOLD|CONFIRM)\b/;
export function isOwnerHeldTaskTitle(title: string): boolean {
  return OWNER_HELD_TITLE_RE.test(title);
}

/**
 * A global "preset prompt" — a programmable terminal action-button (a short `label` + the `prompt`
 * text it sends to a session on click). GLOBAL / daemon-wide: a single shared list with NO project or
 * session scoping. Human/UI-managed over the loopback REST surface (there is intentionally NO MCP path
 * — an agent never reaches it; it is plain user UI data, not a trust-boundary capability). Ordered by
 * `position`; a freshly-created preset appends at the end of the list.
 */
export interface PresetPrompt {
  id: string;
  label: string;   // short button text
  prompt: string;  // the prompt text sent to the session on click
  position: number; // ascending order (append = max+1)
  createdAt: string;
  updatedAt: string;
}

/**
 * A SUGGESTED preset prompt — the "Suggested from your usage" feature. The Platform Auditor (and the
 * human/UI for completeness) proposes a candidate preset (`label` + `prompt`, plus a `rationale` for
 * WHY it was suggested, surfaced in the UI). GLOBAL / daemon-wide, mirroring `PresetPrompt`: a single
 * shared list, NO project/session scoping. Lifecycle: `pending` → `adopted` | `dismissed`. Adopting
 * mints a real `PresetPrompt` from the suggestion's label+prompt; adopted/dismissed rows are KEPT to
 * back the dedupe ("no re-nag"). The write path is dedupe-guarded so a hostile transcript can't spam:
 * a suggestion whose normalized (trimmed) prompt already matches an existing preset OR any existing
 * suggestion (in any status) is a no-op.
 */
export interface PresetPromptSuggestion {
  id: string;
  label: string;   // short button text (the adopted preset's label)
  prompt: string;  // the prompt text the adopted preset would send
  rationale: string | null; // WHY it was suggested (for the UI); nullable
  status: "pending" | "adopted" | "dismissed";
  position: number; // ascending order (append = max+1)
  createdAt: string;
  updatedAt: string;
}

/**
 * A durable Companion session↔chat binding (Companion authorization layer, Phase 1). Persists WHICH
 * chat on WHICH channel is wired to WHICH companion session, PLUS the `scope` that selects the
 * authorization rule the ChatGateway applies to an inbound message (see {@link SessionBinding}):
 *   • "dm"    — a private 1:1 chat. The (channel, chatId) match alone proves the single owner (a
 *               Telegram private chatId IS the user id), so every inbound is authorized — the
 *               single-owner path, unchanged from the env-seeded spike.
 *   • "group" — a shared chat. An inbound is authorized ONLY when the message carries a `sender.id`
 *               that is on this binding's per-binding {@link CompanionAllowedSender} allowlist; a
 *               missing/unlisted sender is HARD-rejected (an unidentifiable speaker in a shared chat
 *               can never be authorized).
 * MULTI-CHANNEL: a session may hold up to ONE binding PER channel (UNIQUE (sessionId, channel)), so an
 * in-app + a Telegram binding coexist for the SAME companion — reachable on both at once. Routing stays
 * unambiguous: at most one binding per (channel, chatId) route (a UNIQUE db index), so a chat still maps
 * to exactly one session. GLOBAL / daemon-wide, like the companion config itself. HUMAN-managed only over
 * the loopback REST surface — there is intentionally NO MCP path: a chat-reachable, injection-exposed
 * agent must NOT be able to authorize senders for itself (same trust posture as the vault/git/api_keys
 * human-only writers). See `[[Companion Design]]`.
 */
export interface CompanionBinding {
  /** The bound companion session id (NON-unique — a session may bind one channel each). */
  sessionId: SessionId;
  /** The chat channel name (e.g. "telegram") — matches the originating ChannelAdapter.name. Unique with
   *  `sessionId` (one binding per session per channel — the upsert key). */
  channel: string;
  /** The bound chat id (stringified platform id). Unique with `channel` (one session per route). */
  chatId: string;
  /** The authorization scope selecting the rule applied to inbound messages on this binding. */
  scope: "dm" | "group";
  createdAt: string;
  /**
   * True when this `dm`-scope binding is suspected non-private — i.e. its chatId may in fact name a
   * shared/group chat rather than a genuine 1:1. Set either reactively (an inbound arrived that the
   * channel did not confirm as private) or proactively (the chatId itself is shaped like a group/
   * supergroup id by the channel's own id scheme) — the proactive case needs no inbound at all, and also
   * catches a row written by an older daemon build before this behavior existed. Authorization already
   * refuses to admit an inbound on such a route; this flag additionally suppresses OUTBOUND delivery to
   * it, so the companion's replies, heartbeat/reminder/attention-push pushes, and the in-app→other-channel
   * mirror never reach a chat whose members were never authorized to read them. Surfaced on the binding
   * list (this REST read + the web Manage UI) so the owner can re-bind or delete it. Re-binding the EXACT
   * SAME ROUTE (identical chatId AND scope — including a bare resubmission of the same values) PRESERVES
   * whatever this flag already held (card c7d7b43a) — it is never recomputed from shape on a no-op
   * re-bind, so a runtime-observed flag can't be silently laundered away. Only an ACTUAL chatId or scope
   * change re-derives it fresh from shape; a genuine fix (scope `"group"`, or binding a real private
   * chatId) clears it that way, and so does deleting the binding and re-adding it (which also drops any
   * home/reminder pinned to that route — see `validateHomeTarget`'s advice text). A
   * `dm`-scope Telegram chatId that isn't numeric AT ALL (e.g. `"@somechannel"`) is REFUSED outright at
   * bind time, never merely flagged — see `docs/decisions/61e33b99-boot-time-preflag-group-dm-bindings.md`
   * and `docs/decisions/94754bbe-refuse-non-numeric-telegram-dm-chatid.md`. Always `false` for a `group`
   * binding (group scope never claims single-owner trust, so this flag is meaningless there).
   */
  flaggedNonPrivate: boolean;
}

/**
 * A per-binding allowlisted sender (Companion authorization layer, Phase 1) — one identified human who
 * may post to a GROUP-scoped {@link CompanionBinding}. The load-bearing security record for the
 * multi-user (group) case: an inbound group message is authorized ONLY when its `sender.id` matches an
 * allowlist row for the bound session+channel. Unique per (sessionId, channel, senderId). Like the
 * binding above it is GLOBAL / daemon-wide and HUMAN-managed only (loopback REST, NO MCP path — the
 * agent must never allowlist a sender for itself). See `[[Companion Design]]`.
 */
export interface CompanionAllowedSender {
  id: string;
  /** The companion session this sender is allowed to reach. */
  sessionId: SessionId;
  /** The chat channel the sender speaks on (e.g. "telegram"). */
  channel: string;
  /** The platform sender id that is authorized (stringified). */
  senderId: string;
  /** Optional human label for the sender (who this is), UI-only; null when unset. */
  label: string | null;
  createdAt: string;
}

/**
 * One capability GRANT (Companion Capability & Permission-Lever Framework, §1) — the durable row that
 * enables ONE opt-in Companion "lever" (e.g. `session-status`) for ONE companion session, optionally
 * scoped to ONE project. A capability is enabled by the PRESENCE of a row: no grant ⇒ that lever's tools
 * are never registered on the companion's MCP surface (`resolveCompanionGrant`/`registerCompanionCapabilities`,
 * daemon `mcp/orchestration.ts`) — inert + invisible, mirroring the `chat_reply`/`skill_*`/`memory_*`/
 * `reminder_*` per-session companion gate. GLOBAL / daemon-wide, keyed on `sessionId` like
 * {@link CompanionBinding}. HUMAN-managed only over the loopback REST surface (`POST`/`PUT`/
 * `DELETE /api/companion/:sessionId/grants`) — there is INTENTIONALLY NO MCP path: an injection-exposed
 * companion agent must never widen its own capability. See `[[Companion Capability & Permission-Lever
 * Framework]]`.
 */
export interface CompanionCapabilityGrant {
  id: string;
  /** The companion session this grant is scoped to — grants are read PER-SESSION, never globally. */
  sessionId: SessionId;
  /** The lever slug, e.g. "session-status" | "decisions-relay" | "attention-push" | "session-steer" |
   *  "board-reach" | "vault-read" | "media-out". */
  capability: string;
  /** The project this grant scopes to; null = the companion's OWN bound project (the narrow default). A
   *  capability spanning several projects gets one row PER project. */
  projectId: ProjectId | null;
  /** The read-vs-act granularity: a `read` grant never implies `act`; `act` is only ever the explicit
   *  stronger row for the SAME (sessionId, capability, projectId). */
  mode: "read" | "act";
  /** Lever-specific extra scope (decision-class allowlist, alert classes, path roots, …), opaque to the
   *  framework — each lever validates its own shape. NEVER holds a secret. */
  config: Record<string, unknown>;
  createdAt: string;
}

/**
 * A grant-time RISK ADVISORY about a companion session's WHOLE resolved grant set (never one row) — a
 * cross-lever combination that is individually allowed but riskier TOGETHER (Companion Capability &
 * Permission-Lever Framework; owner decision `4c33a1bc`, 2026-07-12). It is a WARNING, never a block: the
 * grant still succeeds. Computed SERVER-SIDE (the single source of truth for the risk model —
 * `computeCoGrantWarnings`, daemon `companion/capabilities.ts`) and returned on the grants GET / POST /
 * PUT responses so the human grant UI can surface it near the grant controls. The `detail` is
 * owner-facing prose authored by the daemon; the web panel only renders it, so the copy never drifts
 * between the two.
 */
export interface CompanionCoGrantWarning {
  /** Stable machine code for the specific risk (e.g. "transcript-steer-launder", "multi-tier-a-window")
   *  — a React key / test anchor, never shown to the owner. */
  code: string;
  /** Short owner-facing headline for the advisory. */
  title: string;
  /** The full owner-facing explanation of the combined risk and why the owner is being told about it. */
  detail: string;
}

/**
 * A per-ROUTE Companion VOICE preference (Companion Voice epic, VOICE-P1 foundation) — the language/voice
 * settings a "/lang"/"/voice" slash-command sets for ONE (session, channel, chatId[, senderId]) route.
 * Keyed like {@link CompanionBinding} but ADDITIONALLY by `senderId` for a GROUP-scoped binding (a DM's
 * chatId already IS the user, so senderId stays null there) — a shared chat's users each get their own
 * language/voice-reply setting. Resolved SERVER-SIDE from the authenticated inbound route, NEVER a
 * body-supplied field (same posture as CompanionBinding). Read at inbound (P2, forces the STT decode
 * language) and outbound (P3, picks the TTS voice) — this card (P1) only stores + resolves it, no
 * STT/TTS model work here. GLOBAL / daemon-wide. HUMAN-managed READ-ONLY over the loopback REST surface
 * (no MCP path — same trust posture as the binding/allowlist writers); the ONLY writer is the "/lang"/
 * "/voice" slash-command router (companion/commands.ts), which resolves the route server-side from the
 * already-authorized inbound. See `[[Companion Voice — STT-TTS Design]]`.
 */
export interface CompanionVoicePref {
  sessionId: SessionId;
  channel: string;
  chatId: string;
  /** Present only for a GROUP-scoped binding (the per-user key within a shared chat); null for DM. */
  senderId: string | null;
  /** Forced STT decode language (P2 consumes this), or null = auto-detect. */
  sttLang: string | null;
  /** TTS output language (P3 consumes this), or null = unset. */
  ttsLang: string | null;
  /** TTS voice selection (P3 consumes this), or null = provider default. */
  ttsVoice: string | null;
  /**
   * The route's voice-reply MODE (VOICE-P4 — the agent-decided tri-state, card edd11203; P1 shipped this
   * as a plain boolean, extended here): `"off"` = always text (the user's opt-out always wins — the agent
   * can NEVER force voice when off); `"on"` = always voice; `"auto"` = the AGENT decides per reply via the
   * `chat_reply` MCP tool's optional `voice` flag (deliverReply speaks IFF the reply set `voice:true`,
   * else text — an omitted flag in auto mode defaults to TEXT, never a surprise voice reply).
   */
  voiceReplies: "on" | "off" | "auto";
  createdAt: string;
  updatedAt: string;
}

/**
 * A persisted CHAT TURN for a companion channel (bug 0f01f234 — the web in-app chat used to lose all
 * history on reload; this is the fix's durable store). Channel-keyed — UNIFIED CROSS-CHANNEL CHAT (card
 * 7d63e200) extended writers from in-app-only to every channel, so a session's Telegram conversation (the
 * owner's messages + the companion's replies, including voice-note transcripts) records here too, tagged
 * with its own channel for the web cockpit's unified stream. `chatId` mirrors {@link CompanionBinding}'s
 * shape; for in-app it always equals `sessionId` (the loopback self-address — see companion/in-app.ts).
 * GLOBAL / daemon-wide, bounded growth (pruned to the most recent ~200 rows per session+channel on every
 * insert — see `Db.insertCompanionMessage`). See `[[Companion Design]]`.
 */
export interface CompanionMessage {
  id: string;
  sessionId: SessionId;
  channel: string;
  chatId: string;
  /** Who authored this turn: the human ("user") or the companion's reply ("companion"). */
  author: "user" | "companion";
  text: string;
  createdAt: string;
  /** True iff this turn's `text` IS (or, for a companion reply, WAS synthesized FROM) audio: an inbound
   *  voice-note STT transcript (card 7d63e200 — e.g. a Telegram voice message), or an outbound reply
   *  actually delivered as a synthesized TTS voice clip (Companion Delivery Introspection) — `text` doubles
   *  as that clip's transcript. Always false for a typed message and for a companion reply sent as plain
   *  text. The web panel renders a small mic indicator alongside a true row. */
  viaVoice: boolean;
  /** Which conversation (per-session, 1-based, monotonic) this turn belongs to — conversation history (card
   *  85f62475). Every "/new"/"/reset" closes the current conversation and opens the next `conversationSeq`;
   *  a message's conversationSeq never changes after insert. See {@link CompanionConversationSummary}. */
  conversationSeq: number;
  /** True iff this turn's underlying pty turn was a daemon-driven PROACTIVE submit — a heartbeat, a fired
   *  recurring reminder, or an attention-push alert — rather than an owner inbound or an ordinary system
   *  inject (proactive event-line producer). Always false for author:"user" (an inbound is never proactive
   *  by definition). The web cockpit renders a `true` row as a distinct amber event line, never a chat
   *  bubble. */
  proactive: boolean;
}

/**
 * ONE conversation's summary for the session's history list (conversation history, card 85f62475) — a
 * conversation is the span of companion_messages between two "/new"/"/reset" boundaries (or session start /
 * "still live"). `endedAt` is `null` for the CURRENT (open, still-accumulating) conversation — exactly one
 * open conversation exists per session at a time. `preview` is the first message's text, truncated + single-
 * lined for a list row (the full text is available via the fetch-one-conversation route). A conversation with
 * zero messages (e.g. two "/new" in a row with nothing sent between) is never surfaced here — see
 * `Db.listCompanionConversations`.
 */
export interface CompanionConversationSummary {
  sessionId: SessionId;
  seq: number;
  startedAt: string;
  endedAt: string | null;
  messageCount: number;
  preview: string | null;
}

/**
 * The MASKED, human-facing view of a durable Companion RUN config (Companion epic Phase 3 — the
 * `companion_config` DB row that says HOW to run a companion: which bot token, cadence, home, enabled).
 * This is the ONLY shape the REST surface ever returns and the web cockpit ever sees — the bot token
 * itself is ENCRYPTED at rest (envelope) and NEVER leaves the daemon: a read exposes `configured:true`
 * plus the last 4 characters only (`tokenLast4`, for human confirmation), never the token. There is
 * intentionally NO MCP path (same human-only trust posture as the binding/allowlist/git/vault writers):
 * a chat-reachable, injection-exposed companion agent must never be able to read or write its own token.
 * See `[[Companion Design]]`.
 */
export interface CompanionConfigMasked {
  /** The bound companion session id this run-config keys on. */
  sessionId: SessionId;
  /** Always true for a returned config (a missing config is a 404 / absent from the list, not `configured:false`). */
  configured: true;
  /**
   * Whether a bot token is stored for this companion (Telegram wired). FALSE for an IN-APP-ONLY companion
   * (the provision default — no external channel), in which case `tokenLast4` is empty. Distinct from
   * `configured` (a config row exists) and from an empty `tokenLast4` on a corrupt/undecryptable blob.
   */
  tokenConfigured: boolean;
  /**
   * Whether THIS endpoint minted the bound session (provision provenance). TRUE ⇒ deleting the companion
   * also RETIRES the session it spawned; FALSE (env bootstrap / a human-bound pre-existing session) ⇒ the
   * session outlives the config on delete. See the provision endpoint.
   */
  provisioned: boolean;
  /** The last 4 characters of the bot token, for human confirmation — NEVER the token itself. */
  tokenLast4: string;
  /** The companion's given (human-friendly) name, or "" when never named. */
  name: string;
  /** The transport channel (e.g. "telegram"). */
  channel: string;
  /** The owner/allowlisted chat id this companion is bootstrapped against. */
  allowedChatId: string;
  /** The boot-binding authorization scope. */
  chatScope: "dm" | "group";
  /**
   * Whether this companion's FIRST binding has already been seeded from `allowedChatId`. Card a8480338
   * narrowed the bootstrap seed to fire only while this is false, so once it flips true, editing
   * `allowedChatId` never re-binds anything — the only rebind path is `POST /api/companion/bindings`.
   * Surfaced here (card 72bd4322) so the human UI can say which of the two things `allowedChatId` is
   * currently doing instead of implying it still drives inbound routing.
   *
   * A reader must NOT re-derive this from the bindings list. A NON-EMPTY list does imply seeded (the
   * binding write marks it in the same transaction — card 3d19ecc7), but ZERO bindings is genuinely
   * ambiguous: never-seeded (the seed is still pending) vs seeded-then-REVOKED (it will never fire again).
   * Collapsing those two is precisely the bug a8480338 fixed, so the flag has to ride the config read.
   * Note this says nothing about the field's OTHER job: `allowedChatId` remains the live fallback proactive
   * home (`homeChatId`) whenever no explicit home is set, seeded or not.
   */
  bindingsSeeded: boolean;
  /** Owner opt-in (card 1837a542, default false): when this Companion's context is exhausted, Loom recycles it
   *  onto a fresh engine session by itself (the same path as the Recycle button) instead of waiting for the
   *  owner to press it. Written only via the human REST route; no MCP tool can set it. */
  autoRecycleOnExhaustion: boolean;
  /** Proactive heartbeat cadence in minutes (0 = off). */
  heartbeatIntervalMinutes: number;
  /**
   * The RAW stored override, or `null` when unset (this companion inherits `heartbeatPromptDefault`).
   * card b95e3bd0: this used to be pre-resolved to the default text, which made a save that never touched
   * this field PIN that default as a literal override (the stored-vs-default distinction was destroyed
   * server-side) — a caller that wants the EFFECTIVE prompt must apply `heartbeatPrompt || heartbeatPromptDefault`
   * itself, same as the daemon's own runtime resolution (`companion/store.ts`'s `buildConfigFromRow`).
   */
  heartbeatPrompt: string | null;
  /**
   * The proactive-prompt text this companion's UNSET `heartbeatPrompt` actually resolves to — NOT a fixed
   * constant. For an `envPinned` row it is `LOOM_COMPANION_HEARTBEAT_PROMPT` (when that var is set), because
   * the boot path writes env straight into the row; otherwise it is the built-in `DEFAULT_HEARTBEAT_PROMPT`.
   * card e731bc77: reporting the constant for an env-pinned companion made the UI's placeholder misstate
   * what the heartbeat would send. Treat it as the DURABLE answer (what survives a restart), which is the
   * same horizon the `envPinned` flag below speaks to: within the current process a just-cleared override
   * resolves to the constant until the next boot re-pins env.
   */
  heartbeatPromptDefault: string;
  /** The RAW stored proactive HOME channel target (app_meta-backed, daemon-global), or null when unset. */
  home: CompanionRoute | null;
  /**
   * What an UNSET `home` actually resolves to for THIS companion — NOT a fixed fallback a reader must
   * re-derive. The send path (`buildConfigFromRow`, companion/store.ts) falls back to
   * `{channel: row.channel, chatId: row.allowedChatId}` when no app_meta home is set; `home` above stays
   * the raw stored value (null when unset) so a reader can still distinguish set-from-unset, but a caller
   * that wants the actual delivery target must read THIS field, computed through the same resolver the
   * send path calls (`resolveHomeRoute`) rather than a re-derivation. card 9a42e660: a masked read's `home`
   * used to say "no home" for a companion whose heartbeat actually had one — same shape as
   * `heartbeatPromptDefault` above (card e731bc77).
   */
  effectiveHome: CompanionRoute;
  /** Whether this config is enabled — a disabled config is treated as OFF at boot. */
  enabled: boolean;
  /**
   * True when a LOOM_COMPANION_* env config is currently set for THIS row's sessionId — i.e. env would
   * OVERRIDE this row on the next daemon restart (the "env wins" bootstrap ruling). A human-visibility
   * flag so the UI can show "pinned by env" rather than silently reverting a REST edit on next boot.
   */
  envPinned: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * The RUNTIME reply-health view of one companion — the zero-reply detector's state, read over the
 * dedicated `GET /api/companion/status[/:sessionId]` (card 8bda9fc6).
 *
 * DELIBERATELY NOT part of `CompanionConfigMasked`. That shape is the CONFIG-masking edge: a human reads
 * it, edits it, and PUTs it back (`PUT /api/companion/config/:sessionId`). This shape is pure runtime
 * telemetry — never editable, never writable-back, and it changes on every completed turn. Folding the two
 * together would mix two lifetimes and make every plain config read join runtime state it has no business
 * touching, so a caller must never have to read a config row to learn a runtime fact.
 *
 * Every field is DERIVED from state that already exists (`companion_config.last_chat_reply_turn_seq` /
 * `zero_reply_alert_turn_seq` + `sessions.turn_seq`) — this view adds no persisted state of its own.
 */
export interface CompanionReplyStatus {
  /** The companion session this status describes. */
  sessionId: SessionId;
  /** The companion's given (human-friendly) name, or "" when never named — so a UI needn't join the config read. */
  name: string;
  /** Whether the config row is enabled. The detector runs ONLY for enabled companions, so a disabled row's counters are frozen at whatever they last were and `alerting` is always false. */
  enabled: boolean;
  /** The bound session's current completed-turn counter. */
  turnSeq: number;
  /** The `turnSeq` the last genuine `chat_reply` delivery landed at, or null before the detector's first observation of this session. */
  lastChatReplyTurnSeq: number | null;
  /** The `turnSeq` the CURRENT streak's alert fired at, or null when no alert is active. */
  zeroReplyAlertTurnSeq: number | null;
  /** How many turns have completed since the last reply, or null while `lastChatReplyTurnSeq` is null (no baseline yet — not a zero-length streak). */
  turnsSinceLastReply: number | null;
  /** The turn-streak threshold the detector alerts at, so a reader can render "N of M" without hardcoding it. */
  threshold: number;
  /** The headline: this companion is enabled and currently in an un-cleared zero-reply streak that has crossed the threshold. */
  alerting: boolean;
  /**
   * This companion is enabled and has a proactive HOME set that `ChatGateway.deliveryBlockReason` would
   * refuse — not merely "no binding row exists" (a `dm`-scope binding flagged non-private, or a negative/
   * non-numeric Telegram id with no matching `group`-scope binding, both HAVE a binding row and are still
   * refused) — so every heartbeat/reminder/attention-push to it is refused at the outbound chokepoint
   * (ChatGateway.mayDeliverTo), silently, by design (the chat itself never hears about its own
   * suppression). This field means EXACTLY "delivery to the home would be refused right now". LIVE-derived
   * (not latched off the `companion_unbound_route_refused` durable event) so it clears the instant the
   * home is fixed/rebound, and flags the problem BEFORE a turn is ever wasted on it — unlike `alerting`,
   * which only trips after real silent turns accrue.
   *
   * @decision 1b0df437 — never fold this into `alerting`'s banner; the two causes need different owner
   * actions ("fix the home" vs. "check the Terminal tab") and conflating them misdirects.
   * @decision ddf08614 — never approximate this with a weaker row-exists check.
   */
  homeRouteRefused: boolean;
}

/** Auth scheme a stored Connection uses. `oauth2` added in agent-tooling P5a (authorization-code + PKCE).
 *  `ssh` added by design record a3d5c7f4 (SSH connection type) — see `SshCommandRule` below. */
export type ConnectionAuthScheme = "api-key" | "bearer" | "oauth2" | "ssh" | "mail";

/** Transport security of a `mail` connection's SMTP leg: implicit TLS (465) or STARTTLS (587). There is
 *  deliberately NO plaintext member — a mail connection never speaks unencrypted. */
export type MailConnectionSecurity = "tls" | "starttls";

/**
 * How a `mail` connection authenticates. v1 implements `password` (a password or app-password held as the
 * row's encrypted secret). The union is open on purpose: a later card adds `{ kind: "oauth"; connectionId }`
 * (XOAUTH2 through a bound oauth2 connection) without a schema change — the config is stored as JSON.
 */
export type MailCredential = { kind: "password" };

/**
 * NON-SECRET configuration of a `mail` connection (SMTP submission + the IMAP leg used only to APPEND a
 * Sent/Drafts copy). Stored as one JSON column; the password lives only in the envelope-encrypted secret.
 * `host` on the connection row is the SMTP host; the IMAP host defaults to it when unset.
 */
export interface MailConnectionConfig {
  smtpPort: number;
  smtpSecurity: MailConnectionSecurity;
  /** Set only when a human chose an IMAP host explicitly; ABSENT means "same as the SMTP host" (resolved at use
   *  time, so it follows an SMTP host edit). Never stored as a defaulted copy. */
  imapHost?: string;
  imapPort: number;
  /** Login for both legs. */
  user: string;
  /** The ONLY From identity a send through this connection may carry (RFC 5322 addr-spec, no display name). */
  fromAddress: string;
  /** Optional display name for the From header. */
  fromName?: string;
  credential: MailCredential;
  /** Whether Loom itself appends the sent message to the Sent folder after SMTP (default true). Providers
   *  that file a sent copy server-side on submission (Gmail, Microsoft 365) must turn this off. */
  saveSentCopy: boolean;
  /** Explicit IMAP folder names; when unset the client discovers them via SPECIAL-USE. */
  sentFolder?: string;
  draftsFolder?: string;
}

/** Kind of command-match rule used by an `ssh` connection's command allowlist and risky-command pattern
 *  list (design record a3d5c7f4) — the SAME shape for both, since they're just two differently-purposed
 *  lists of the same rule type: "exact" matches the whole trimmed command string; "prefix" matches when
 *  the command starts with `pattern`; "regex" compiles `pattern` as a `RegExp` and tests it. */
export type SshCommandRuleKind = "exact" | "prefix" | "regex";

/** One command-match rule (design record a3d5c7f4). Reused for BOTH a connection's command allowlist
 *  (gates dispatch — enforced by the exec core, card f6647205) and its risky-command pattern list (routes
 *  to owner approval instead of executing — card f7d70f75). Non-secret; safe to surface in `ConnectionMetadata`. */
export interface SshCommandRule {
  kind: SshCommandRuleKind;
  pattern: string;
}

/** The shipped, owner-editable default risky-command pattern list for a NEW `ssh` connection (design
 *  record a3d5c7f4, open question #4 — a sane default the owner can edit per connection rather than being
 *  required to write one from scratch). Prefix-matched against the trimmed command text. Deliberately
 *  conservative — a match HOLDS the command until the owner approves that exact text in the decision inbox;
 *  the list is a word-level screen, NOT the connection's security boundary (the server-side least-privileged
 *  user is). Applies to NEW connections only; an existing connection keeps the list it was saved with. */
export const DEFAULT_SSH_RISKY_COMMAND_PATTERNS: readonly SshCommandRule[] = [
  { kind: "prefix", pattern: "rm " },
  { kind: "prefix", pattern: "rm -" },
  { kind: "prefix", pattern: "reboot" },
  { kind: "prefix", pattern: "shutdown" },
  { kind: "prefix", pattern: "poweroff" },
  { kind: "prefix", pattern: "systemctl" },
  { kind: "prefix", pattern: "service " },
  { kind: "prefix", pattern: "docker compose down" },
  { kind: "prefix", pattern: "docker compose up" },
  { kind: "prefix", pattern: "docker rm" },
  { kind: "prefix", pattern: "docker kill" },
  { kind: "prefix", pattern: "docker stop" },
  { kind: "prefix", pattern: "docker restart" },
  { kind: "prefix", pattern: "docker pause" },
  { kind: "prefix", pattern: "docker exec" },
  { kind: "prefix", pattern: "docker run" },
  { kind: "prefix", pattern: "docker volume rm" },
  { kind: "prefix", pattern: "docker volume prune" },
  { kind: "prefix", pattern: "docker network rm" },
  { kind: "prefix", pattern: "docker image rm" },
  { kind: "prefix", pattern: "docker container rm" },
  { kind: "prefix", pattern: "docker container prune" },
  { kind: "prefix", pattern: "docker compose stop" },
  { kind: "prefix", pattern: "docker compose restart" },
  { kind: "prefix", pattern: "docker compose rm" },
  { kind: "prefix", pattern: "docker compose kill" },
  { kind: "prefix", pattern: "docker compose run" },
  { kind: "prefix", pattern: "docker compose exec" },
  { kind: "prefix", pattern: "docker container stop" },
  { kind: "prefix", pattern: "docker container restart" },
  { kind: "prefix", pattern: "docker container kill" },
  { kind: "prefix", pattern: "docker container exec" },
  { kind: "prefix", pattern: "docker image prune" },
  { kind: "prefix", pattern: "docker-compose down" },
  { kind: "prefix", pattern: "docker-compose stop" },
  { kind: "prefix", pattern: "docker-compose rm" },
  { kind: "prefix", pattern: "docker-compose kill" },
  { kind: "prefix", pattern: "docker-compose run" },
  { kind: "prefix", pattern: "docker-compose exec" },
  { kind: "prefix", pattern: "halt" },
  { kind: "prefix", pattern: "init 0" },
  { kind: "prefix", pattern: "telinit 0" },
  { kind: "prefix", pattern: "killall" },
  { kind: "prefix", pattern: "crontab -r" },
  { kind: "prefix", pattern: "docker system prune" },
  { kind: "prefix", pattern: "mkfs" },
  { kind: "prefix", pattern: "dd " },
  { kind: "prefix", pattern: "kill " },
  { kind: "prefix", pattern: "pkill" },
  // File-overwriting commands (owner decision e7401fff). cp/mv are deliberately NOT here.
  { kind: "prefix", pattern: "tee" },
  { kind: "prefix", pattern: "truncate" },
  { kind: "prefix", pattern: "shred" },
  // `sed` in-place: a `sed` word, then (anywhere later) `--in…` (`--in-place[=SUFFIX]`, GNU abbreviation) or a
  // short-option bundle containing `i` (`-i`, `-i.bak`, `-ni`). A regex rule because a prefix rule cannot see
  // a bundle or the long form; `sed -n 1p f` / `sed s/a/b/ f` stay clean. Case-folded by hand: a RegExp rule has no flags.
  { kind: "regex", pattern: "(^|[ /])[sS][eE][dD] (.* )?(-[a-zA-Z]*[iI]|--[iI][nN])" },
];

/** OAuth2 provider template slug (agent-tooling P5a). "custom" = human supplies auth/token URLs + scopes directly. */
export type OAuthProviderSlug = "google" | "github" | "custom";

/**
 * One read-only Google product scope offered as a checkbox by the turnkey "Google Analytics" connector
 * preset (agent-tooling P5b). Non-secret catalog data — the shared source of truth both the Settings form
 * (renders the checkboxes) and the daemon (routes provider "google" through its existing template) read.
 * The daemon already accepts an explicit `scopes` array on `POST /api/connections/oauth`; these are just
 * the human-facing labels + the exact scope strings a user ticks.
 */
export interface GoogleScopePreset {
  /** Stable key for React lists + form state. */
  key: string;
  /** Human label shown next to the checkbox (e.g. "Analytics Data API"). */
  label: string;
  /** The exact OAuth scope URL sent to Google. */
  scope: string;
  /** One-line explanation of what the scope grants. */
  description: string;
}

/**
 * The read-only per-product scopes the "Google Analytics" connector preset offers. All three are
 * `*.readonly` — this connector reads numbers, it never writes. Ticked scopes populate the oauth2
 * connection's `scopes`; Google's authUrl/tokenUrl come from the daemon's existing "google" template.
 */
export const GOOGLE_ANALYTICS_SCOPE_PRESETS: readonly GoogleScopePreset[] = [
  {
    key: "analytics",
    label: "Analytics Data API",
    scope: "https://www.googleapis.com/auth/analytics.readonly",
    description: "GA4 metrics & reports (properties/<id>:runReport)",
  },
  {
    key: "search-console",
    label: "Search Console",
    scope: "https://www.googleapis.com/auth/webmasters.readonly",
    description: "Search queries, clicks & impressions",
  },
  {
    key: "adsense",
    label: "AdSense",
    scope: "https://www.googleapis.com/auth/adsense.readonly",
    description: "AdSense earnings & report data",
  },
];

/**
 * The MASKED, human-facing view of a stored Connection (owner-controlled encrypted credential store,
 * agent-tooling epic P1, extended in P5a) — metadata ONLY. The secret material is ENCRYPTED at rest
 * (envelope) and NEVER leaves the daemon: no REST read and no MCP tool ever returns it (for an `oauth2`
 * row this includes the access/refresh tokens AND the client secret — the whole token bundle stays
 * server-side). There is intentionally NO MCP path (same human-only trust posture as the vault/git/
 * companion writers): an agent in an ordinary project session must never create, list, or read a
 * connection's secret. `host` is stored metadata only in P1 — request-side host-allowlist ENFORCEMENT
 * belongs to the authenticated-request tool (P2), not this store.
 */
export interface ConnectionMetadata {
  id: string;
  /** Human-chosen label for the connection (e.g. "GitHub personal token"). */
  name: string;
  /** The target host this connection's secret is scoped to (metadata only in P1 — no enforcement here). */
  host: string;
  authScheme: ConnectionAuthScheme;
  /**
   * Project scope (card f2abce7e): `null` = GLOBAL — reachable by any profile that allowlists it, exactly
   * as every connection behaved before this field existed. A project id BOUNDS this connection's blast
   * radius to that one project — a session whose own project doesn't match resolves NOTHING for it, even
   * if its profile allowlists the id (fail-closed; see `connections/store.ts` `isConnectionUsableByProject`).
   */
  projectId: string | null;
  createdAt: string;
  /** Present (true) only when the STORED host fails the current host validator — e.g. a scheme/port/path in the
   *  host field — so the connection can never resolve. The UI badges it; absent on a valid row. */
  invalidHost?: boolean;
  /** Fixed-text reason paired with `invalidHost` (never echoes the host). */
  invalidHostReason?: string;
  /** Present (true) only when the owner opted this api-key/bearer connection into plain `http://` for a
   *  private/LAN host. Absent = https only. Owner-set over loopback REST/UI only; never an agent path. */
  allowPlainHttp?: boolean;
  /** Present only when the owner named a custom request header for this api-key connection's secret (e.g.
   *  `X-Plex-Token`); absent = the default `X-API-Key`. Non-secret. Owner-set over loopback REST/UI only. */
  apiKeyHeader?: string;
  /** Present (true) only when the STORED `apiKeyHeader` fails today's validator — requests on this connection fail closed. */
  invalidApiKeyHeader?: boolean;
  /** Fixed-text reason paired with `invalidApiKeyHeader` (never echoes the name). */
  invalidApiKeyHeaderReason?: string;
  /** `oauth2` rows only — the provider template this connection was registered under. */
  provider?: OAuthProviderSlug;
  /**
   * `oauth2` rows only — the granted scopes, parsed from the stored space-joined column. NON-secret
   * (they ride in the consent URL and are stored plaintext), so surfacing them here is safe and lets the
   * UI show which products a connection covers. Empty array when the row stored no scopes.
   */
  scopes?: string[];
  /** `oauth2` rows only — true once at least one token exchange (initial consent or refresh) has succeeded. */
  connected?: boolean;
  /** `oauth2` rows only — ISO expiry of the current access token, or null before the first exchange. */
  tokenExpiresAt?: string | null;
  /** `oauth2` rows only — true when the refresh token is absent/revoked and consent must be redone. */
  needsReauth?: boolean;
  /**
   * True when this connection was AUTO-PROVISIONED at a credential-answer boundary (credential
   * auto-provisioning v1, card 193de09e) rather than hand-created in the Connections form — derived
   * server-side by checking whether any Question's `provisionConnectionId` points at this row. A display
   * hint only (the Connections page badges it), never a behavioral distinction. Absent/false for a
   * hand-created connection, byte-identical to before this field existed.
   */
  autoProvisioned?: boolean;
  /** `ssh` rows only — the remote port (default 22 at create time). */
  port?: number;
  /** `ssh` rows only — the remote username the connection authenticates as. */
  user?: string;
  /**
   * `ssh` rows only — the host-key fingerprint ("SHA256:<43-char base64 digest>") captured and
   * human-confirmed at connection-create time. This is a STORED pin, never re-derived here — the actual
   * connect-time compare-and-refuse-on-mismatch belongs to the exec core (card f6647205).
   */
  hostKeyFingerprint?: string;
  /** `ssh` rows only — true = read-only (default ON at create time; the owner unticks it per connection). */
  readOnly?: boolean;
  /** `ssh` rows only — true = the owner opted this (read-write) connection into quoted and piped
   *  `ssh_exec` commands, attesting the remote login shell is POSIX sh-compatible. Default false; never
   *  effective on a read-only connection. Human-only (REST), no MCP write path. */
  shellSyntax?: boolean;
  /** `ssh` rows only — the owner-set command allowlist. Empty means no allowlist restriction beyond `readOnly`. */
  commandAllowlist?: SshCommandRule[];
  /** `ssh` rows only — the risky-command pattern list (the shipped default at create time unless the owner
   *  overrides it; editable thereafter via the connection's update route). */
  riskyCommandPatterns?: SshCommandRule[];
  /** `mail` rows only — the non-secret SMTP/IMAP configuration (the password is never surfaced). */
  mail?: MailConnectionConfig;
}

/**
 * An owner-declared SYMMETRIC link between two projects (board card 2349d90c) — the sole gate for the
 * manager↔manager `peer_message` cross-project channel: a manager may message a peer project's manager
 * ONLY if the owner has linked the two projects here. HUMAN-managed only over the loopback REST surface
 * (`GET/POST /api/project-links`, `DELETE /api/project-links/:id`) — INTENTIONALLY NO MCP path, same
 * trust posture as the connections/capability_defs stores: an agent must never be able to link projects
 * itself and so widen its own cross-project reach. `projectAId`/`projectBId` are stored canonically
 * ordered (lexicographically smaller id first) so a pair is represented exactly once regardless of which
 * side declared it; direction carries no meaning (the link is symmetric).
 */
export interface ProjectLink {
  id: string;
  projectAId: string;
  projectBId: string;
  createdAt: string;
}

/**
 * A cron-triggered schedule (phase-2 Pillar B). On its minute boundary the daemon Scheduler
 * boots a manager session in `agentId` (the agent's startupPrompt is the kickoff), which then
 * runs the Pillar-A loop. `nextFireAt` is recomputed on create/update and after each fire.
 */
export interface Schedule {
  id: string;
  /**
   * Human-facing name, MANDATORY on new creation (validated non-empty at the REST create surface + the
   * Schedules builder). Added after the initial ship (Schedules UI redesign) as a NULLABLE column, so
   * legacy rows that predate names read a derived default (`describeCron(cron)` — e.g. "Every day at
   * 9:00 AM") at the DB boundary rather than an empty string; the agent MCP `schedule_create` derives
   * the same default when a name is omitted (backward-compatible). Always a non-empty string in the
   * model as a result.
   */
  name: string;
  agentId: AgentId;
  cron: string;              // 5-field cron expression
  enabled: boolean;
  nextFireAt: string;        // ISO; the next scheduled fire
  lastFiredAt: string | null;
  createdAt: string;
  /**
   * What a fired schedule spawns (Platform Manager P5):
   * - "manager" (DEFAULT) — boots a manager session that runs the Pillar-A loop (today's behavior).
   * - "auditor" — boots the dev Platform Auditor via `startAuditor` (role locked to "auditor", the
   *   read-and-file-only transcript reviewer). The Scheduler routes by this field.
   * - "workspace-auditor" — boots the END-USER Workspace Auditor via `startWorkspaceAuditor` (role
   *   locked to "workspace-auditor", the de-privileged suggest-only user-workspace reviewer; B6). It
   *   lets a user run "Review my workspace" on a cron, not just on-demand.
   * Additive + idempotent: legacy rows backfill to "manager" (column DEFAULT), so every existing
   * schedule keeps spawning a manager exactly as before.
   */
  kind: "manager" | "auditor" | "workspace-auditor";
  /**
   * Optional per-schedule task description, APPENDED to the agent's own startupPrompt when this
   * schedule fires (agent prompt first, then this as a clearly-delimited block — never clobbers or
   * precedes the agent's identity/doctrine). Settable by humans (Schedules UI/REST) and agents
   * (schedule_create/update MCP tools). Unset ⇒ composition is byte-identical to today.
   */
  prompt?: string | null;
  /**
   * Deferral observability (board card 53edd8d5): the instant this schedule most recently TRANSITIONED
   * into a deferred state — a due fire held back by a budget gate (manager cap / auditor budget) rather
   * than fired. Set (with `lastDeferredReason`) by `Db.markDeferred` ONLY on a transition — first defer,
   * or the reason changing — never on every tick a still-deferred schedule remains blocked for the SAME
   * reason (that would flood the event log every 60s tick; see `schedule_fire_deferred` below). So this
   * reads as "deferred since <the start of the current episode>", not "last tick checked". Cleared to
   * null by `Db.markFired` on the schedule's next successful fire — the badge self-clears once unblocked.
   * null = not currently deferred (never blocked, or the block has since resolved).
   */
  lastDeferredAt?: string | null;
  /** The human-readable reason for the current deferral (e.g. "manager cap (3) reached"), paired with
   *  `lastDeferredAt`. null exactly when `lastDeferredAt` is null. */
  lastDeferredReason?: string | null;
  /**
   * @decision acd3c688 — provenance, stamped once at creation, never re-derived at fire time. `null`
   * (a legacy row) is treated the SAME as `"agent"` (fail-closed) — see the decision record.
   */
  createdBy?: "human" | "agent" | null;
}

/**
 * An originating chat ROUTE — WHICH chat on WHICH channel. THE canonical definition (shared is the
 * dependency leaf and can't import back from the daemon, so this is where the shape has to live).
 * The daemon's `CompanionRoute` (companion/types.ts) and `TurnRoute` (pty/host.ts) both ALIAS this
 * type via `import type { CompanionRoute } from "@loom/shared"` — daemon → shared is an allowed
 * dependency direction — so the two names stay structurally identical by construction, not by
 * convention.
 */
export interface CompanionRoute {
  channel: string;
  chatId: string;
}

/**
 * A one-shot self-scheduled wake-up (the agent-facing `wake_me` primitive). A session schedules
 * one, ends its turn, and goes idle; when `wakeAt` passes the daemon WakeService re-submits `note`
 * as a fresh turn — auto-resuming the session first if it was stopped. Unlike a Schedule it does
 * NOT recur: a fired wake is deleted. `note` is the agent's message-to-its-future-self.
 */
export interface Wake {
  id: string;
  sessionId: SessionId;
  wakeAt: string;            // ISO; when to re-nudge the session
  note: string;
  createdAt: string;
  /**
   * The companion chat route the in-flight turn originated from AT SCHEDULE TIME (captured via
   * `pty.getActiveTurnOrigin`), or undefined for an ordinary (non-companion) wake. SERVER-DERIVED —
   * the agent cannot set or spoof this; the `wake_me` MCP tool never accepts a route input. When
   * present, the WakeService fires the wake back through the SAME per-turn companion route the
   * heartbeat uses, instead of a plain nudge.
   */
  route?: CompanionRoute;
}

/**
 * A local poll job (agent-tooling epic P3): the daemon periodically fetches `path` on `connectionId`
 * (via the SAME server-side P2 `authenticated_request` path an agent uses — the connection's secret is
 * injected/redacted there, never carried by this row or seen by the triggered session) and, on detecting
 * an item not seen on the PREVIOUS poll, either wakes `sessionId` (mode "wake") or spawns a fresh session
 * in `agentId` (mode "spawn") with the new item(s) as its kickoff. `cursorJson` holds the last poll's
 * item-id SNAPSHOT (a JSON string[] — not accumulated across polls, so storage stays O(items-per-poll));
 * `null` means "never successfully polled yet" — the first poll seeds the baseline and fires nothing.
 * `itemsPath`/`idPath` are dot-paths into the fetched JSON (default: root array / "id" per item).
 * Human-configured only (REST, mirrors `schedules`/`connections`) — never an agent MCP tool.
 */
export interface PollJob {
  id: string;
  connectionId: string;
  path: string;
  method: string;
  intervalMs: number;
  nextPollAt: string;
  lastPolledAt: string | null;
  itemsPath: string;
  idPath: string;
  cursorJson: string | null;
  mode: "wake" | "spawn";
  sessionId: string | null;
  agentId: string | null;
  enabled: boolean;
  consecutiveFailures: number;
  lastError: string | null;
  createdAt: string;
}

/**
 * Event Triggers (Loom Event Triggers subsystem, card f5d07121 — T1, the data-layer FOUNDATION; the
 * always-on dispatcher and the human-only REST are deferred follow-on cards). The internal-state
 * counterpart to `PollJob` above: `PollJob` reacts to an EXTERNAL endpoint via a fetch cadence, an
 * `EventTrigger` reacts to an INTERNAL orchestration-lifecycle event already on the durable
 * `orchestration_events` bus.
 *
 * The eligible-kind allowlist below (`EVENT_TRIGGER_EVENT_KINDS`) is the union of attention-push.ts's
 * `classify()` signal sources (companion/attention-push.ts — the closest existing "which lifecycle
 * events matter" vocabulary) plus the scheduler/poll/wake success-fired events, which attention-push
 * doesn't subscribe to but are equally real bus signals. It is the single source of truth the dispatcher
 * and the REST validator (both deferred) will reuse — deliberately excludes card/task-lifecycle kinds
 * (task mutations emit no events today) and companion-internal mechanics (heartbeat/reminder/alert-push
 * — those are the companion's own watchers' output, not general orchestration lifecycle).
 *
 * @decision e955b5d8 — `rate_limit_bailed` is included; `rate_limit_resumed`/`rate_limit_recovered`/
 * `usage_latch_armed`/`usage_latch_cleared`/`worker_spawn_usage_blocked` are deliberately excluded as
 * routine bookkeeping, not attention-worthy signals — don't add one back without a fresh case.
 */
export const EVENT_TRIGGER_EVENT_KINDS = [
  "merge_rejected", "merge_request",
  "worker_stuck", "worktree_vanished", "worker_report", "worker_exited_without_report", "session_recovery_abandoned",
  "fleet_resume_failed", "manager_crash_resume_failed", "fleet_resume_entry_failed",
  // @decision 4775165f — reverses a4c5f234's own EVENT_TRIGGER_EVENT_KINDS exclusion: a consolidated
  // predecessor is no longer also covered by a crash-path manager_crash_resume_failed trigger.
  "recycle_split_lineage_consolidated",
  "question_asked", "question_amended", "request_escalated",
  "idle_escalated", "idle_report",
  "context_escalated", "context_blind_turn", "context_emergency_interrupt",
  "worker_context_high", "worker_context_interrupt",
  "worker_context_exhausted", "manager_context_exhausted",
  "platform_escalate",
  "session_rate_limited", "rate_limit_bailed",
  "schedule_fired", "poll_fired", "wake_fired",
] as const satisfies readonly OrchestrationEventKind[];
export type EventTriggerEventKind = (typeof EVENT_TRIGGER_EVENT_KINDS)[number];

/**
 * A local event trigger: when an event whose `kind` is `eventKind` appears on the `orchestration_events`
 * bus (optionally scoped to `projectId` — null means every project), wake `targetSessionId` (mode
 * "wake") or spawn a fresh session in `agentId` (mode "spawn"). `lastSeq` is the watermark cursor into
 * `Db.listEventsSince` — mirrors `AttentionPushWatcher`'s own per-subscriber watermark (a bus POSITION),
 * not `PollJob.cursorJson`'s item-id snapshot (there's no "item" here). `lastFiredAt` is the dedupe/
 * rate-guard column: null until this trigger has actually fired once; the (deferred) dispatcher stamps
 * it on every real wake/spawn delivery and can enforce its own anti-hammer floor off it, mirroring
 * `PollJob`'s `consecutiveFailures`-driven backoff / `MIN_POLL_INTERVAL_MS` anti-hammer floor. Pure data
 * in this card — nothing reads `lastSeq`/`lastFiredAt` forward yet; that's the dispatcher card.
 * Human-configured only (REST, mirrors `poll_jobs`/`schedules`) — never an agent MCP tool.
 */
export interface EventTrigger {
  id: string;
  eventKind: EventTriggerEventKind;
  projectId: string | null;
  mode: "wake" | "spawn";
  targetSessionId: string | null;
  agentId: string | null;
  enabled: boolean;
  lastSeq: number;
  lastFiredAt: string | null;
  createdAt: string;
}

/**
 * Inbound webhook receiver (agent-tooling epic P5b, card 8fbedcac) — the Tier-2 public-ingress sibling of
 * `EventTrigger` above: instead of reacting to Loom's own internal bus, a `WebhookEndpoint` accepts a
 * signed POST from an external provider (GitHub/Stripe/a Standard-Webhooks sender/Loom's own generic
 * scheme) at its own opaque, non-guessable `path`, HMAC-verifies it against the endpoint's own signing
 * secret, and wakes `targetSessionId` (mode "wake") or spawns a fresh session in `agentId` (mode "spawn")
 * with the verified event as kickoff — mirroring `EventTrigger`'s own wake/spawn targeting exactly.
 * `agentId` (spawn mode) is what PINS the endpoint's target project + role: `sessions.startNew` resolves
 * both from the agent's own profile, so no separate projectId/role column is needed here.
 */
export type WebhookSourceType = "github" | "stripe" | "standard" | "generic";
export const WEBHOOK_SOURCE_TYPES: readonly WebhookSourceType[] = ["github", "stripe", "standard", "generic"] as const;

/**
 * The MASKED, human-facing view of a stored WebhookEndpoint — metadata ONLY. The signing secret is
 * ENCRYPTED at rest (envelope, mirrors `ConnectionMetadata`) and NEVER leaves the daemon: no REST read
 * and no MCP tool ever returns it. There is intentionally NO MCP path (same human-only trust posture as
 * `ConnectionMetadata`/`EventTrigger`): an agent in an ordinary project session must never create, list,
 * or read a webhook endpoint or its secret.
 */
export interface WebhookEndpointMetadata {
  id: string;
  /** Opaque, non-guessable path segment this endpoint is mounted at (`POST /hooks/:path`). */
  path: string;
  name: string;
  sourceType: WebhookSourceType;
  mode: "wake" | "spawn";
  targetSessionId: string | null;
  agentId: string | null;
  enabled: boolean;
  createdAt: string;
  lastFiredAt: string | null;
  /** Requests refused with a 503 while paused or held; retries count. */
  pauseRefusedCount: number;
  pauseRefusedAt: string | null;
}

// "cancelled" (card feat(orchestration): question_cancel + dismiss) is a FOURTH terminal state reachable
// only from "pending" — never from "answered"/"consumed" (an agent/human can never discard an answer that
// already landed; see Db.cancelQuestion). Two entry points land it: the asking agent's own `question_cancel`
// MCP tool (agent-lineage-scoped — can only cancel its own asks) and the human-only `POST
// /api/questions/:id/dismiss` REST route. Never a hard delete — a cancelled row is retained exactly like an
// answered/consumed one (see Question.cancelledReason/cancelledBy/cancelledAt below), closing the gap where
// a moot/superseded pending ask had no exit besides being answered and sat in the human's inbox forever.
//
// "notice" (card 59fa6403) is a FIFTH, SELF-TERMINAL state: a `type:"notice"` ask (see QuestionType's own
// doc) lands DIRECTLY here at creation, never passing through "pending" or "answered" at all.
//
// @decision b13df292 — never reuse "answered" for a notice; give any future self-terminal kind its own
// state too, so every "answered" reader excludes it by construction rather than by remembering to.
export const QUESTION_STATES = ["pending", "answered", "consumed", "cancelled", "notice"] as const;
export type QuestionState = (typeof QUESTION_STATES)[number];

/**
 * The Requests-object type discriminator (card 695ebab0 — generalizes the decision-only inbox below into
 * a durable, typed Requests object; the UI epic beb61d23 rests on top). `decision` is the ORIGINAL shape
 * (card 8701bdbb) and stays the default for backward compat. `input` is a first-class freeform-text ask
 * (no options — previously modeled as a decision with none). `permission` asks the human to authorize/deny
 * an irreversible/outward/spend action — this is an ASK/ANSWER CHANNEL, not a second gate mechanism: it
 * does not itself block anything the way a task's `held`/`blocked` state does (see Task.held above); an
 * agent that wants a permission request to actually STOP work must still park via those existing brakes,
 * then use `permission` only to carry the human's authorize/deny answer. `credential` asks for a secret
 * the agent needs (an API key/token) under a NEVER-ECHO model: the plaintext never round-trips through
 * this object or any agent-readable response — see `credentialEnvVar` below and `Db.answerCredentialQuestion`.
 * `notice` (card 59fa6403, the Inbox generalization) is an FYI/status line that needs NO human answer —
 * UNLIKE every other type here, it is inserted already `state:"answered"` (self-terminal at ask time; see
 * `buildQuestionAsk`) and is deliberately EXCLUDED from `question_pull`'s query (`Db.
 * pullAnsweredQuestionsForAgentBounded`/`pullAnsweredQuestionsForAgent`) — there is nothing for its own
 * asker to pull back. Rate-limited per asking agent lineage (`OrchestrationConfig.maxNoticesPerHour`,
 * human-only) since nothing else backpressures it the way an awaited answer backpressures every other type.
 */
export const QUESTION_TYPES = ["decision", "input", "permission", "credential", "notice"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

/** A `permission` request's requested grant lifetime: `once` (this action only) or `standing` (keep
 *  authorizing this class of action going forward) — the human's answer may grant a narrower scope than
 *  requested; Loom does not enforce the requested scope, it's a hint shown alongside the ask. The human's
 *  ACTUAL chosen scope is a separate field, `Question.decidedScope` — see its own doc. */
export const PERMISSION_SCOPES = ["once", "standing"] as const;
export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

/** A `permission` request's answer vocabulary — the ONLY two values `chosenOption` may hold for
 *  `type:"permission"` (the human-only REST answer route validates against this; `mcp/questionTool.ts`'s
 *  `questionPullItem` derives its `approved` boolean by comparing against this SAME const) — a single
 *  shared source so the write-side validation and the read-side derivation can never drift apart. */
export const PERMISSION_ANSWERS = ["authorize", "deny"] as const;

/** The `permissionAction` prefix of a daemon-filed `ssh_exec` risky-command hold. Reserved: only the daemon may
 *  file such a Request, no agent tool may ask, resolve, amend or pull one, and only the human REST answer
 *  route (which stamps `answeredVia:"human"`) can authorize it. */
export const SSH_APPROVAL_ACTION_PREFIX = "ssh_exec connection=";
/** A denied ssh hold keeps refusing identical calls for this long after the owner's answer (or until the owner
 *  clears it). Shared so the Requests UI offers "Clear denial" only while the deny still governs. */
export const SSH_DENY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** A decided grant's expiry has passed. The ONE lapse predicate: the daemon's advisory `lapsed` display, the
 *  `ssh_exec` hold's redemption (which ENFORCES it) and the Requests UI's Revoke offer all call this, so none
 *  of them can disagree. `null` (no expiry) never lapses; an unparseable value fails closed as lapsed; at
 *  exactly the expiry instant the grant still holds (`t < now`). */
export function isPermissionLapsed(decidedExpiresAt: string | null, nowMs: number = Date.now()): boolean {
  if (decidedExpiresAt === null) return false;
  const t = new Date(decidedExpiresAt).getTime();
  return Number.isNaN(t) || t < nowMs;
}
export type PermissionAnswer = (typeof PERMISSION_ANSWERS)[number];

/**
 * `type:"credential"`'s optional ask-time provisioning target (card 193de09e, credential auto-provisioning
 * v1) — a superset of the older `envVar` hint. States INTENT only: naming this target never itself grants
 * anything — the human-only answer boundary (`POST /api/questions/:id/answer`) is the sole writer that
 * ever creates/updates a Connection or a pending binding from it. `connection` is deliberately a NESTED
 * object (not flattened onto `Question`) so a later scope (card f2abce7e, project-scoped connections) can
 * add a sibling key here without restructuring. `binding.profileId`, if given, requests that the answered
 * secret's Connection be bound to that profile — but the binding only ever lands as a PENDING record
 * (`Question.provisionBindingState`); it is never auto-applied to `Profile.connections`.
 */
export interface ProvisionTarget {
  connection: { name: string; host: string };
  binding?: { profileId: string };
}

/**
 * `type:"permission"`'s optional ask-time fulfilment target (card 3880f783) — the asker declaring, at
 * the moment it knows, a LIVE-CHECKABLE profile field that would prove the authorized human-only write
 * actually happened. Generalizes `ProvisionTarget.binding`'s same asker-declares-a-structured-target
 * principle from a connection binding to a plain profile key: `key` must name a real `Profile` field
 * (checked live against the profile schema, never hand-copied — see `PROFILE_FIELD_NAMES` in
 * `profiles/validate.ts`); `expectedValue`, if given, is the exact value that counts as fulfilled
 * (deep-equal); omitted, fulfilment is a generic "this field is no longer at its empty/default value"
 * presence check. STATES INTENT ONLY, like `ProvisionTarget` — declaring this never itself performs or
 * enables the write (the profile key it names is only ever settable by a human, `AGENT_FORBIDDEN_PROFILE_KEYS`
 * still applies in full); it only tells the read side (`question_pull`/`requests_list`/`task_request_get`)
 * WHAT to observe. See `Question.fulfillmentTarget`'s own doc for the resulting three-state (plus
 * "fulfilled") read.
 */
export interface FulfillmentTarget {
  profileId: string;
  key: string;
  expectedValue?: unknown;
}

/** `Question.attachments` entry kind (card 432765ab) — derived SERVER-SIDE from the copied file's own
 *  content type at send time, never from the asker's say-so: `"image"` (png/jpeg/gif/webp — the only
 *  kinds `cheapImageDimensions` probes), `"html"` (served sandboxed by the serving route, card 8f050b79),
 *  `"markdown"` / `"text"` (card c7f999f4 — plain-text formats the web inbox opens in an in-app viewer
 *  instead of downloading; still served as a download by the route itself), `"other"` (everything else —
 *  including `.svg`, which is deliberately NOT in the `"image"` extension set: an SVG is a scriptable
 *  document, so it is classified `"other"` and always downloads). */
export type QuestionAttachmentKind = "image" | "html" | "markdown" | "text" | "other";

const ATTACHMENT_KIND_BY_EXT: Readonly<Record<string, QuestionAttachmentKind>> = {
  ".png": "image", ".jpg": "image", ".jpeg": "image", ".gif": "image", ".webp": "image",
  ".html": "html", ".htm": "html",
  ".md": "markdown", ".markdown": "markdown",
  ".txt": "text", ".log": "text", ".json": "text", ".yaml": "text", ".yml": "text", ".csv": "text",
};

/** The ONE extension → kind table (card c7f999f4 moved it here from the daemon so the inbox read path can
 *  re-derive a legacy row's text kind without importing the copy pipeline). Pass the daemon-owned STORED
 *  filename (or the copied source path), never the asker's `label` — the label is free text. */
export function attachmentKindForFilename(filename: string): QuestionAttachmentKind {
  const base = filename.slice(Math.max(filename.lastIndexOf("/"), filename.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "other";
  return ATTACHMENT_KIND_BY_EXT[base.slice(dot).toLowerCase()] ?? "other";
}

/** The kind a STORED attachment row is projected with on every read. A row written before the
 *  `"markdown"`/`"text"` kinds existed carries `"other"`; it is upgraded from its own daemon-written
 *  `storedFilename` — and ONLY to one of those two viewer kinds, never to `"image"`/`"html"`, so this read
 *  path can never widen what a stored row renders as beyond a plain-text viewer.
 *
 *  KNOWN, DELIBERATE DIFFERENCE from copy time: `attachmentKindForFilename("/x/.md")` is `"other"` (a bare
 *  dotfile has no extension), but a stored filename is `${n}-${basename}`, so `"0-.md"` has a dot past
 *  index 0 and projects as `"markdown"`. Aligning them would mean stripping the daemon's own `${n}-`
 *  prefix here, coupling this read path to the store's naming. Left unaligned because the divergence is
 *  harmless: it needs a source file literally named `.md`/`.txt`, and the only effect is that its already
 *  stored plain-text bytes open in the text viewer rather than download. */
export function projectedAttachmentKind(stored: QuestionAttachmentKind, storedFilename: string): QuestionAttachmentKind {
  if (stored !== "other") return stored;
  const derived = attachmentKindForFilename(storedFilename);
  return derived === "markdown" || derived === "text" ? derived : "other";
}

/**
 * ONE attachment on a `question_ask` Request (card 432765ab, epic 7d1d66ab phase 1 — manifest; served by
 * `GET /api/questions/:id/attachments/:attachmentId`, card 8f050b79). This is the PUBLIC-SAFE projected
 * shape every read surface (`question_pull`, `requests_list`, `task_request_get`, the web inbox REST
 * routes) emits — `toQuestion` (db.ts) deliberately NEVER maps the absolute store path or the asker's
 * original absolute path onto this object, mirroring how it already never maps `secret_blob`. Those two
 * paths exist only in the `questions.attachments_json` column, read directly (bypassing `toQuestion`) by
 * the serving route's own DB accessors (`getQuestionAttachmentRecord`/`markQuestionAttachmentOpened`).
 */
export interface QuestionAttachment {
  /** Stable per-attachment id (not the request id) — `${n}` of the ask-time array, so a later serving
   *  route can address one attachment without leaking the store's real filename. */
  id: string;
  /** The asker's `label`, or the source file's own basename when omitted. */
  label: string;
  kind: QuestionAttachmentKind;
  /** The size actually copied into the store — see `copyAttachmentWithCap`'s own doc for why this is
   *  measured from bytes transferred, never from a pre-copy `stat` (TOCTOU). */
  sizeBytes: number;
  /** Width/height in pixels, PNG/JPEG header-only (no full decode) — null for every other kind, and null
   *  when the header couldn't be parsed cheaply (never a reason to refuse the attachment itself). */
  imageDimensions: { width: number; height: number } | null;
  /** Computed LIVE at read time (an `fs.existsSync` against the store path, never stored) — consistent
   *  with the GC child card (6f27469b) removing files out from under an unchanged row. */
  available: boolean;
  /** Stamped by `POST .../attachments/:attachmentId/opened` the FIRST time a human opens this attachment
   *  — first-open-wins (`markQuestionAttachmentOpened`, db.ts); a later open never overwrites the stamp. */
  openedAt: string | null;
}

/**
 * A manager→human DECISION INBOX entry (card 8701bdbb, daemon core / child A), generalized (card
 * 695ebab0) into a typed Requests object via the `type` discriminator. A manager/orchestrator hits a
 * mid-flight decision/input/permission/credential need, asks NON-BLOCKING (the ask tool returns
 * immediately — the manager keeps orchestrating the rest of its fleet) and is answered asynchronously in
 * the UI. Lifecycle: "pending" (waiting on the human) → "answered" (the human replied; waiting on the
 * asking manager's pickup) → "consumed" (the manager pulled it). `options`/`recommendation` are
 * `type:"decision"`-only and optional there too — a pure-blocker decision ask (no options) carries only
 * `title`+`body`, and round-trips on `note` alone (`chosenOption` stays null even once answered);
 * `type:"input"` always has null `options` and answers via `note` alone, same as a pure-blocker decision.
 * The `permission*`/`credentialEnvVar` fields are the per-type ASK-TIME payload for their own type and
 * null for every other type. The credential's ANSWER (the envelope-encrypted secret) is deliberately NOT
 * a field here — it never flows through this agent-reachable object; see `Db.answerCredentialQuestion`.
 */
export interface Question {
  id: string;
  /** The session this Request is currently ROUTED to — server-derived at ask time, never agent-supplied.
   *  ⚠️ NOT stable provenance: `reparentQuestions` (see `Db`) unconditionally moves this to a manager/
   *  Platform Lead's successor session id on every recycle, so a row created weeks ago by a long-retired
   *  predecessor can carry today's successor's id here. That's deliberate — a still-pending question's
   *  answer must nudge the LIVE successor, not a retired predecessor's dead pty — but it means "which
   *  seat is this currently routed to" and "which seat originally filed this" are different questions.
   *  For the latter, see `filedBySessionId` (card cb7d6998). */
  sessionId: string;
  projectId: string;
  /** Defaults to "decision" — an existing caller that never passes `type` is byte-identical to before. */
  type: QuestionType;
  title: string;
  body: string;
  /** Nullable — a pure-blocker ask carries no options; always null for a non-"decision" type. */
  options: string[] | null;
  /** Nullable — the asking manager's suggested answer, shown to the human as a nudge, not enforced. */
  recommendation: string | null;
  /** Optional soft link to a board task (card 695ebab0) — deliberately NOT a DB foreign key: a deleted
   *  task must not orphan this request's history row, so a dangling id here just means "the linked task
   *  is gone," never a constraint violation. */
  taskId: string | null;
  /** `type:"permission"` ask-time payload — the action being authorized/denied. Null for every other type. */
  permissionAction: string | null;
  /** `type:"permission"` ask-time payload — what the ASKING AGENT typed as the desired grant lifetime,
   *  BEFORE the human ever saw or answered it. Evidence about the ask, never about the answer: it can
   *  disagree with what the request's own `body` prose asks for, and it can disagree with what the human
   *  actually granted (`decidedScope`, below) — Loom never reconciles the two. A reader wanting "what did
   *  the human decide" must read `decidedScope`, never this field; this one exists only so the UI can
   *  pre-fill the scope picker with the asker's suggestion. Null for every other type. */
  permissionScopeHint: PermissionScope | null;
  /** `type:"permission"` ask-time payload — an optional ISO expiry for the requested grant. Null for every other type. */
  permissionExpiresAt: string | null;
  /** `type:"permission"` ANSWER-time payload (fix(mcp): persist/surface permission scope+expiry) — the
   *  human's ACTUAL chosen grant lifetime, distinct from `permissionScopeHint` (the asking manager's
   *  ask-time REQUEST, unenforced). Set by the human-only answer boundary ONLY when the decision is
   *  `"authorize"` — a `"deny"` grants nothing, so there is no scope to record. Null until answered, null
   *  on a `"deny"`, and null for every non-"permission" type or a row answered before this field existed
   *  (an old row's grant lifetime was never captured structurally — see `decidedExpiresAt`). */
  decidedScope: PermissionScope | null;
  /** `type:"permission"` ANSWER-time payload, paired with `decidedScope` — the human's chosen grant's
   *  ABSOLUTE ISO expiry (computed at answer time from the UI's relative-duration picker), or null for a
   *  no-expiry / "once" grant. Same authorize-only / null-until-answered rules as `decidedScope`.
   *  ADVISORY ONLY: Loom derives a read-time `lapsed` flag from this (see `questionAnswerByType`) but
   *  never itself revokes, blocks, or re-checks a grant against it — the asking manager must read
   *  `lapsed` and honor it. */
  decidedExpiresAt: string | null;
  /** Generic provenance of the answer (nothing ssh-specific): `"human"` means the human-only REST answer route
   *  (`POST /api/questions/:id/answer`) wrote it, and ONLY that route ever stamps it. Null for every agent
   *  path (`question_resolve`, the companion's decision resolve) and for any pre-field row. Any gate that must
   *  not be self-approved by an agent (the `ssh_exec` hold today) keys on it. */
  answeredVia?: "human" | null;
  /** `type:"credential"` ask-time payload — the env var / config key name the agent expects the secret
   *  under once granted (a display hint, not itself wired to injection — see Question's own doc). Null for
   *  every other type. */
  credentialEnvVar: string | null;
  /** `type:"credential"` ANSWER-time, DERIVED-ONLY (card 82b22817) — the stored secret's byte length AS
   *  STORED, recovered from the ciphertext's own length without ever decrypting (see `keys/envelope.ts`'s
   *  `secretEnvelopeByteLength`). Never the secret itself, never a hash of it — a size only, so an agent's
   *  credential ack can flag an implausibly short stored value (e.g. a service-account JSON pasted as a
   *  truncated fragment) without the never-echo model being weakened.
   *  ⚠️ NOT a decryptability/delivery check (code-review correction): the underlying function validates
   *  only the envelope's 4-part structure, not its auth tag, so a tampered-but-structurally-intact blob
   *  still reports a real number here even though `resolveCredentialSessionEnv` will fail to decrypt it
   *  and silently drop it at every spawn — a reader must not treat a non-null value as proof the secret
   *  will actually arrive.
   *  Null until answered, and null for a provisioned row (`provisionTarget` set) whose secret lives in a
   *  Connection instead — see `provisionTarget`'s own doc — or for any non-"credential" type. */
  credentialByteLength: number | null;
  /** `type:"credential"` ask-time payload (card 193de09e, credential auto-provisioning v1) — the agent
   *  STATING INTENT to auto-provision the answered secret into a named Connection, never a grant: the
   *  human answer boundary is what actually creates/updates the Connection (see `provisionConnectionId`
   *  below). Only settable by manager/platform (lead) roles — see `buildQuestionAsk`'s role gate. Null for
   *  every other type, and null for a plain (non-provisioning) credential ask. */
  provisionTarget: ProvisionTarget | null;
  /** `type:"permission"` ask-time payload (card 3880f783) — the asker declaring a live-checkable profile
   *  field that would prove the authorized human-only write actually happened. See `FulfillmentTarget`'s
   *  own doc. Null for every other type, and null for a permission ask that never declared one — the
   *  read side (`computeFulfillment`, `mcp/questionTool.ts`) surfaces that absence as `"unknown"`, NEVER
   *  conflated with a declared-but-not-yet-observed `"not_yet_done"`. Recomputed FRESH on every read from
   *  the LIVE profile row — never cached on this row, so the answer self-corrects the moment the human
   *  write lands (or a since-fixed write path starts persisting again). */
  fulfillmentTarget: FulfillmentTarget | null;
  /** Set by the human answer boundary when `provisionTarget` was requested and provisioning succeeded —
   *  the id of the Connection the secret landed in (created, or updated if one by that name already
   *  existed). Null until answered, and null for a non-provisioning ask. */
  provisionConnectionId: string | null;
  /** Set by the human answer boundary alongside `provisionConnectionId`: "pending" when a profile binding
   *  was requested (`provisionTarget.binding`) but NOT YET applied — auto-binding is deliberately never
   *  done here, a human must confirm it elsewhere (card 12dc7fc9); "applied" is reserved for that future
   *  apply step (never written by the answer boundary itself). "none" when no provisioning was requested,
   *  or a provisioning ask has no binding to apply. */
  provisionBindingState: "none" | "pending" | "applied";
  state: QuestionState;
  /** Set by the human's answer; null for a pure-blocker/input/credential (or before answering). For
   *  `type:"permission"` this is `"authorize"` or `"deny"`. */
  chosenOption: string | null;
  /** Optional human note, set by the answer (freeform — the pure-blocker's only payload). Never set for
   *  `type:"credential"` — its answer is the envelope-encrypted secret, not this field. */
  note: string | null;
  createdAt: string;
  answeredAt: string | null;
  consumedAt: string | null;
  /** Set only when `state === "cancelled"`: the canceller's optional freeform reason (null if none given).
   *  Retained forever alongside the row — never cleared, never overwritten (a question can only be
   *  cancelled once, from "pending"). */
  cancelledReason: string | null;
  /** Set only when `state === "cancelled"`: which side cancelled it — the asking agent's own
   *  `question_cancel` MCP tool, or a human via `POST /api/questions/:id/dismiss`. Null otherwise. */
  cancelledBy: "agent" | "human" | null;
  /** Set only when `state === "cancelled"`: when the cancellation landed. Null otherwise. */
  cancelledAt: string | null;
  /** Card 99d41588 — set once, by `idle-watcher.ts`'s `tickStaleRequests`, the instant this still-`pending`
   *  Request first crosses `orchestration.staleRequestMinutes` (the `request_escalated` event fires in the
   *  same write). Null until then, and permanently null for a Request that answers/is consumed/cancelled
   *  before ever going stale. Its ONLY purpose is the scan guard (`state='pending' AND escalated_at IS
   *  NULL`) that makes the escalation fire exactly once per Request — not a general "was this ever late"
   *  audit field (an answered Request that WAS escalated first keeps this value forever, so don't read a
   *  non-null value on an answered row as "still stale"; check `state` too). */
  escalatedAt: string | null;
  /** Card 889ae619 (iii-a) — a DURABLE, human-set snooze: an ISO instant through which this still-`pending`
   *  Request's STALE presentation (the web attention queue's red "… STALE" row, `web/src/lib/attention.ts`)
   *  is suppressed, without touching `state` or any lifecycle field. Null means never snoozed (or the
   *  snooze already expired and nobody re-set it) — `attention.ts` reads `stale = escalatedAt != null &&
   *  !(acknowledgedUntil > now)`, so a still-future value drops the row to ordinary cyan and the row
   *  RE-REDDENS the instant this passes, with no separate "cleared" event. Written ONLY by the human-only
   *  loopback `POST /api/questions/:id/acknowledge` — never an agent MCP tool, and never a change to
   *  `state`/`question_pull`/`question_cancel` (this is a snooze, not a retirement — see that card's hard
   *  constraint against ever auto-cancelling or auto-answering a pending Request). */
  acknowledgedUntil: string | null;
  /** Card cb7d6998 — the ORIGINAL filing session's own daemon id, set ONCE at `question_ask` and NEVER
   *  touched by `reparentQuestions` (unlike `sessionId`, which recycle reparents onto each successor —
   *  see `sessionId`'s own doc). This is the field a provenance reader actually wants: "which seat filed
   *  this?" — `sessionId` answers "which seat currently owns this," a different question. `null` for
   *  every row created before this column existed: the original filer's id on those rows was already
   *  overwritten by any recycle that ran before this card shipped, so it is UNRECOVERABLE, not merely
   *  unset — there is no backfill for a legacy row, and `null` here must be read as "unknown," never
   *  guessed at from `createdAt`/session lifetimes. */
  filedBySessionId: string | null;
  /** Phase 2 of card 59fa6403 (read/unread) — an ISO instant the FIRST time a human opened/marked this
   *  row read, via the human-only loopback `POST /api/questions/mark-read`. Null means never read. This
   *  is ORTHOGONAL to `state`/`acknowledgedUntil`: a still-`pending` decision can be read-but-unanswered,
   *  a self-terminal `notice` can be answered-but-unread — never conflate "read" with "answered"/
   *  "consumed"/snoozed (same "two different questions on the same row" trap `cb7d6998` already named for
   *  `sessionId` vs. `filedBySessionId`). Never written by any agent MCP tool. */
  readAt: string | null;
  /** Card f549a0ae — an ISO instant a human explicitly dismissed a `type:"notice"` row, via the human-only
   *  loopback `POST /api/questions/dismiss-notices`. Null on every non-notice row and on a notice still
   *  sitting in the inbox. A notice stays in the default inbox until THIS is set (opening it only sets
   *  `readAt`); a dismissed one stays reachable under History. Never written by any agent MCP tool. */
  dismissedAt: string | null;
  /** Card 432765ab — files attached at ask time (every type, including "notice"), copied server-side into
   *  a Loom-owned store. `[]` for every row that predates this column or that never attached anything —
   *  never null, so every reader can iterate without a null-check. See `QuestionAttachment`'s own doc for
   *  why this is the PUBLIC-SAFE shape only (no absolute paths). */
  attachments: QuestionAttachment[];
}

/** Card 6ad95cfe — one stored secret as the human-only Settings → Secret key read lists it. Never carries
 *  ciphertext or plaintext. `kind:"delivered"` also covers an answered credential request whose secret was
 *  never copied into a delivered credential (folded in, never listed twice). */
export interface SecretKeyRowStatus {
  kind: "connection" | "webhook" | "companion" | "delivered";
  id: string;
  name: string;
  projectId: string | null;
  projectName: string | null;
  /** A revoked delivered credential: still stored (sealed), but never delivered and never re-entered. */
  revoked: boolean;
  /** Something still READS this secret, so losing its key means re-entering it: every connection,
   *  webhook and companion token, and only the EFFECTIVE delivered credential per env var. False for a
   *  revoked or superseded credential and for a credential request's own copy (kept as history). The ONE
   *  server-side answer to "will need re-entering": the UI counts this set before a fresh key starts, and
   *  `reenter` is only ever true for a row that is also `reenterable`. */
  reenterable: boolean;
  /** The key is present and this row will NOT decrypt under it: it must be saved again ("re-enter").
   *  DERIVED at read time, never stored — so it clears by itself on a re-save or if the original key
   *  returns. Always false while the key is missing or unreadable. */
  reenter: boolean;
}

/** Card ffd3b52e — why the secret key can't be used. */
export type SecretKeyUnusableReason = "missing" | "wrong-length" | "read-error";

/** Card 6ad95cfe — `GET /api/secret-key`. Names the key file only as `<LOOM_HOME>/secret.key`; never a
 *  resolved path. */
export interface SecretKeyStatus {
  state: "present" | "missing" | "unreadable";
  /** Path-free reason when `state` is "unreadable" (wrong length / I/O), else null. */
  reason: string | null;
  file: string;
  checkedAt: string;
  /** When the owner last started a fresh key (human-only action), else null. */
  freshKeyStartedAt: string | null;
  /** Card 832463ae — when Loom first saw the key missing over sealed rows (the shell banner's "missing
   *  since"). Null unless `state` is "missing" with sealed rows; cleared by itself once the file is back. */
  missingSince: string | null;
  /** Card ffd3b52e — the wider episode the banner reads: the key can't be used over sealed rows because it is
   *  missing, the wrong length, or hit an I/O error on read. `since` is the episode's one onset (a reason change
   *  inside an episode keeps it). Null when nothing is sealed or the key is present. Carries no path. */
  unusable: { reason: SecretKeyUnusableReason; since: string } | null;
  rows: SecretKeyRowStatus[];
  /** The fresh-key action is available: the key is missing AND sealed rows exist. */
  canStartFresh: boolean;
}

/**
 * Card af08f7e8 — a `delivered_credentials` row, the DELIVERY record for a sessionEnv-delivered credential
 * (card 82b22817), deliberately decoupled from the `questions` row that asked for it: `questions.session_id`
 * is a NOT NULL FK cascade-deleted by deleteSession/deleteAgent/deleteProject regardless of state, so
 * reading delivery straight off `questions` made a credential's lifetime — and its only revocation path —
 * an accident of the asking session's own row (an ordinary Archive-tab session delete would silently and
 * permanently destroy the secret and its entire history, with no warning). This is the human-only
 * read/list shape: it NEVER carries the ciphertext, its byte length, or anything else derived from the
 * plaintext or ciphertext (unlike Question.credentialByteLength — a deliberate, narrower exception on a
 * different surface; this is a fresh endpoint with no such carve-out).
 */
export interface DeliveredCredentialSummary {
  id: string;
  projectId: string;
  credentialEnvVar: string;
  /** Soft link to the `questions` row that originally asked for this — no FK, may point at a row that no
   *  longer exists (that row can be deleted independently, e.g. via an Archive-tab session delete, without
   *  affecting this row at all — that's the whole point of the decoupling). Null for a delivered_credentials
   *  row backfilled from a pre-af08f7e8 upgrade whose source question id, for whatever reason, could not be
   *  resolved (never expected in practice — the backfill always has the source row in hand — but the type
   *  stays honest rather than asserting a non-null guarantee the migration doesn't actually make). */
  sourceQuestionId: string | null;
  /** When this credential started being delivered — the answering question's own `answeredAt`. */
  deliveredAt: string;
  /** Null while still being delivered. Set once, permanently, by `POST /api/credentials/:id/revoke` —
   *  never cleared (there is no "un-revoke"; a human who wants the credential back answers a fresh ask).
   *  HONEST LIMIT (card 6dfdc660's review): a non-null value means DE-PROVISIONED, never CONTAINED — it
   *  stops future delivery only and cannot recall a value a session's process env already held while this
   *  credential was live. A UI reading this field must say so, never imply a retroactive cut-off. */
  revokedAt: string | null;
  /** 'human' — this row is only ever revoked human-side, never by an agent (no MCP tool exposes this). Null
   *  until revoked. */
  revokedBy: "human" | null;
  /** Optional freeform reason the revoking human gave, null if none. Null until revoked. */
  revokedReason: string | null;
  /** Code Review finding (the rotation blocker): a credential can be ROTATED — the same `credentialEnvVar`
   *  answered a second time — leaving TWO rows both `revokedAt: null` for the same `(projectId,
   *  credentialEnvVar)`. Only the newest actually reaches a spawn (`listCredentialSessionEnvSources`'s
   *  last-write-wins merge); the older is live-but-inert. `effective:true` means THIS row is the one
   *  currently being delivered. A revoked row is always `effective:false`. See `shadowedBy` for the other
   *  live-but-inert case. ⚠️ Revoking ANY row now revokes every live sibling sharing its env var (see
   *  `revokeDeliveredCredential`'s own doc) specifically so a human can never revoke a shadowed row and
   *  believe they stopped delivery while the effective sibling keeps running. */
  effective: boolean;
  /** Non-null only when `revokedAt` is null AND `effective` is false: this row is LIVE (not revoked) but a
   *  NEWER live row for the same `(projectId, credentialEnvVar)` is the one actually being delivered — this
   *  field names that newer row's id. Null for an effective row and for a revoked row (a revoked row is
   *  already excluded from delivery on its own; nothing "shadows" it). A UI must never present a
   *  `shadowedBy`-set row as if revoking it alone would stop delivery of its env var — it would not; the
   *  effective sibling would keep delivering, and revocation is bulk-by-env-var precisely to prevent that. */
  shadowedBy: string | null;
  /** Card f44cc187 — computed LIVE (every read) from `credentialEnvVar` via `isValidCredentialEnvVarName`,
   *  never from whether the once-per-row `credential_undeliverable` audit event has fired: a deny-list
   *  widening can silently de-provision a row that was perfectly valid when it was asked, under a name
   *  it no longer recognizes, and this is the one field a human-facing UI can trust to say so without
   *  waiting on that row's next spawn to resolve (and thus notify) it. `false` means this row's
   *  `credentialEnvVar` is now reserved/invalid and will never again reach a spawn's env, REGARDLESS of
   *  `revokedAt`/`effective` — and `effective` is itself defined to AND this field in (db.ts's
   *  `toDeliveredCredentialSummary`), so a reserved row always reads `effective:false` too; this field is
   *  what SAYS why. */
  deliverable: boolean;
  /** Null when `deliverable` is true. `"reserved-name"` is the one reason this card adds — remedy is to
   *  revoke this row and re-ask under a project-specific name (e.g. `MYAPP_ANTHROPIC_KEY` for a credential
   *  whose natural name collides with a reserved one like `ANTHROPIC_API_KEY`). */
  reason: "reserved-name" | null;
}

/**
 * A Question enriched with the joined display fields the web decision-inbox surfaces need (card 8701bdbb,
 * child B): the asking manager/agent's display `agentName`, the owning `projectName`, and whether that
 * asking session is still live (`sessionLive` — gates the "jump to live session" / "nudge mgr" affordances).
 * Returned by the human-only read routes GET /api/questions (the global "waiting on me" inbox) and
 * GET /api/questions/:id (the answer page). The write path stays the bare Question (the answer route).
 */
export interface QuestionInboxItem extends Question {
  agentName: string;
  projectName: string;
  sessionLive: boolean;
  /**
   * The asking session is CONFIRMED gone for good — no resume will ever bring it back to consume an
   * answer. True when its row was hard-deleted (a permanent-delete of an archived session) or a resume
   * attempt already proved it unresumable (`resumability === 'dead'`: the engine transcript or worktree
   * is gone). Distinct from merely `!sessionLive`: a stopped/archived/parked/rate-limited session recovers
   * fine on a later resume (the answered-stuck watchdog + question_pull pick it up once it's live again) —
   * only THIS flag means the normal pending→answered→consumed lifecycle can structurally never complete.
   */
  sessionOrphaned: boolean;
  /** Card 889ae619 (iii-b) — the linked task's CURRENT `columnKey` (its raw board-column/lane slug, e.g.
   *  "in_progress"/"done"), joined at read time off `taskId`. Null when `taskId` is null OR the linked
   *  task no longer exists (a dangling soft link — see `Question.taskId`'s own doc; this is NOT an error,
   *  just nothing to show). Lets a request row surface the card's lane without a second per-project fetch —
   *  the DoD's "flag for human review" reconciliation, delivered where the human already is instead of a
   *  new inbox row. Never itself a signal of anything actionable; purely display. */
  linkedTaskColumnKey: string | null;
  /** Sibling of `linkedTaskColumnKey`, same null rules — the linked task's CURRENT title, joined at read
   *  time so a caller that only has the inbox list (not a per-project task fetch) can still show it. */
  linkedTaskTitle: string | null;
}

/**
 * A PENDING profile→connection grant awaiting the owner's deliberate approval (credential
 * auto-provisioning v1 binding UX, card 12dc7fc9 — "Direction B"). Derived, READ-ONLY display model: one
 * per answered credential Question whose `provisionBindingState === "pending"` — i.e. the asking agent
 * requested (at ask time, via `provisionTarget.binding.profileId`) that the just-provisioned Connection be
 * allowlisted onto a Profile, but auto-binding was DELIBERATELY never done. The owner reviews these in the
 * Settings "Pending bindings" queue and grants one only by an explicit Save on the Profile's connection
 * allowlist — the binding is never a side effect of answering. Surfaced by the human-only loopback read
 * `GET /api/pending-bindings`; there is NO write surface here (the grant reuses the existing human-only
 * profile-edit REST — writing `Profile.connections` stays an owner-only trust decision).
 */
export interface PendingBinding {
  /** The answered credential Question this pending binding was recorded on. */
  questionId: string;
  /** The Connection the answered secret was provisioned into (created at the answer boundary). */
  connectionId: string;
  /** The Connection's current name (from the live row; falls back to the ask-time `provisionTarget` name
   *  if the connection was since revoked). */
  connectionName: string;
  /** The Connection's target host, for display; null if the connection row is gone. */
  connectionHost: string | null;
  /** The Profile the grant was requested for (`provisionTarget.binding.profileId`). */
  profileId: string;
  /** That Profile's current name; falls back to the raw id if the profile was since deleted. */
  profileName: string;
  /** The REQUESTING agent's id (the immutable filer of the credential ask) — the grant target since card
   *  `afe1bc90` (credential grants are agent-level); null if the filing session/agent was hard-deleted. */
  agentId: string | null;
  /** True when the connection is ALREADY on the requesting AGENT's own `connections` — the grant is
   *  effectively satisfied and "Review & grant" is a no-op the owner can dismiss. */
  alreadyGranted: boolean;
  /** Display name of the agent whose session FILED the credential ask (who requested the grant) — the
   *  IMMUTABLE filer, unaffected by any later recycle-style reparent of the question's routing target
   *  (card e54996a4, same shape as `QuestionInboxItem.agentName`); "?" if the filing session/agent was
   *  since hard-deleted. */
  agentName: string;
  /** The owning project's id + name (a credential ask is always project-scoped). */
  projectId: string;
  projectName: string;
  /** When the credential was answered (the moment the binding became pending); falls back to the ask's
   *  createdAt for a legacy row with no answeredAt. */
  requestedAt: string;
}

/**
 * A Loom-managed skill (a SKILL.md playbook in the Loom skill store, ~/.loom/skills/<name>). These
 * are delivered to every session as project-local skills (shadowing the user's personal ones) and
 * are editable in the UI. `bundled` = a same-named skill ships with Loom (so the UI can offer reset).
 */
export interface SkillSummary {
  name: string;
  description: string;
  bundled: boolean;
  /** Bundled skills only: ANY tracked file (SKILL.md or a reference doc / helper script) differs from
   *  its `base` snapshot — OR'd across the whole skill directory. Drives the sidebar dot + header badge. */
  customized?: boolean;
  /** Bundled skills only: Loom shipped a newer asset than `base` for ANY tracked file — OR'd across the
   *  whole skill directory. Drives the sidebar dot + header badge + whether Adopt is reachable. */
  updateAvailable?: boolean;
  /** Bundled skills only: SKILL.md ITSELF (not the OR'd aggregate above) differs from its `base`
   *  snapshot. A reference/script file has no edit surface and no diff UI, so the destructive "sync to
   *  shipped" banner must key off THIS, not the aggregate `customized` — otherwise a reference-file-only
   *  divergence (which the daemon already protects and fast-forwards on its own) would surface a
   *  discard action behind an empty diff. */
  mdCustomized?: boolean;
  /** Bundled skills only: SKILL.md ITSELF (not the OR'd aggregate above) has a shipped update pending —
   *  the SKILL.md-only counterpart to mdCustomized, same reasoning. */
  mdUpdateAvailable?: boolean;
  /** User (non-bundled) skills only: who authored the CURRENT content — "agent" (an MCP skill_write/
   *  skill_edit call), "human" (the Skills UI / REST), or null when unstamped (predates this tracking).
   *  Omitted for a bundled skill, where trust is `isBundledSkill` alone, not this flat stamp. Drives
   *  the "not delivered to locked roles" note: a locked role's deliver-all default withholds anything
   *  that isn't `"human"` (card 509176c8). */
  provenance?: "agent" | "human" | null;
  /** Permission-widening constructs this skill's SKILL.md carries (card 87a51903) — informational
   *  DISCLOSURE only: Loom never strips these, because a human-written skill may legitimately want
   *  them. OMITTED (never `[]`) when the skill is clean, matching this interface's other
   *  conditionally-present fields — so absence means "detected, nothing found", not "not checked".
   *  Detected by `skills/permissionWidening.ts` — see `SkillPermissionVector` for what each one does. */
  permissionWidening?: SkillPermissionVector[];
}

/**
 * A permission-widening construct Claude Code's skill loader honours with NO workspace-trust gate
 * (card 28b2ca6f's probes; card 87a51903 surfaces them in the Skills UI). Each id names a DIFFERENT
 * mechanism with a different blast radius, so they are reported separately rather than as one boolean:
 *  - `allowed-tools`  frontmatter key — pre-approves the listed tools for the turn that loads the
 *                     skill, so those calls skip the permission check entirely. In `auto` mode (Loom's
 *                     default) it also lets a body `!` command run at render with no classifier pass.
 *  - `hooks`          frontmatter key — registers shell hooks that keep firing for the REST OF THE
 *                     SESSION. Hooks are not tools, so `--disallowedTools` / a `restrictedTools` deny
 *                     list cannot contain them.
 *  - `frontmatter-unrecognized` — the frontmatter block contains a line card 712148f1's (round 2)
 *                     allowlist does not recognize (a quoted key, a flow mapping, an explicit/tagged/
 *                     merge key, an anchor/alias/tag value, …) — any of these COULD hide a grant from
 *                     this module's own per-key scan, so it is reported, refused, and withheld fail
 *                     closed regardless of whether a specific hazardous key was also matched.
 *  - `frontmatter-fence-unrecognized` — card 99f2ae1a: the installed CLI's own loader (a literal port
 *                     of its recovered `bk` regex, re-verified by a static read of the binary) sees a
 *                     live frontmatter block in this content that this module's own OPEN/CLOSE fence
 *                     patterns either miss entirely or capture a DIFFERENT body for — e.g. a closing
 *                     `---` that doesn't start its own line, or an opening fence followed by whitespace
 *                     this module's own (deliberately narrower) tolerance doesn't admit (NBSP, a second
 *                     BOM, a vertical tab, a repeated CR, …). Reported, refused, and withheld fail
 *                     closed, same posture as `frontmatter-unrecognized` — the fence boundary itself can
 *                     hide a grant from every other check just as easily as an unrecognized key line can.
 *  - `shell-inline`   a body inline `` !`cmd` `` — runs a shell command when the skill renders,
 *                     before any model turn.
 *  - `shell-fenced`   a body fenced ` ```! ` block — the block form of the same render-time execution.
 */
export type SkillPermissionVector =
  | "allowed-tools"
  | "hooks"
  | "frontmatter-unrecognized"
  | "frontmatter-fence-unrecognized"
  | "shell-inline"
  | "shell-fenced";

// --- Context-window sizing -------------------------------------------------------------------
/** Fallback window for an unknown / not-yet-measured model — the classic Claude context size. */
export const DEFAULT_CONTEXT_WINDOW = 200_000;
/** Fraction of the window at which a ctx meter flips to the amber "getting full" tone. */
export const CONTEXT_WARN_RATIO = 0.6;
// Map a model id to its context window. The transcript reports a BARE model id (e.g.
// "claude-opus-4-8") with no signal of the 1M-context beta, so we size by the model's MAX
// attainable window: Claude 4.x Opus/Sonnet run with the 1M beta in this deployment, and the
// Claude 5 flagship family (Opus/Sonnet/Fable 5) ships with a genuine 1M window natively. An
// explicit "1m" in the id always wins. Unknown models fall back to DEFAULT_CONTEXT_WINDOW.
// Haiku is deliberately excluded (small/fast tier, genuinely 200k). Adjust here if you run a
// 4.x/5.x model pinned to the smaller 200k window.
const CONTEXT_WINDOW_BY_MODEL: { match: RegExp; window: number }[] = [
  { match: /1m/i, window: 1_000_000 },                       // an explicit 1M-context model id
  { match: /opus-4|sonnet-4/i, window: 1_000_000 },          // Claude 4.x Opus/Sonnet — 1M-context beta
  { match: /opus-5|sonnet-5|fable-5/i, window: 1_000_000 },  // Claude 5 flagship family — native 1M
];
/** Resolve a session's context window from its (possibly null) model id. */
export function contextWindowForModel(model?: string | null): number {
  if (!model) return DEFAULT_CONTEXT_WINDOW;
  for (const { match, window } of CONTEXT_WINDOW_BY_MODEL) if (match.test(model)) return window;
  return DEFAULT_CONTEXT_WINDOW;
}

/**
 * Card 808ee811: `ctxInputTokens` pre-divided by its model's context window, rounded to a whole
 * percent — the SAME null-vs-measured discipline as the raw counter: `null` EXACTLY when `tokens` is
 * null (never a measured `0`), so a reader can never mistake "not measured" for "empty" — the trap
 * that inverts a recycle decision (a `0` reads as a fresh seat). Shared by worker_list/worker_status's
 * `ctxPct` and worker_report's manager-facing notification/event, so the same rounding rule can't drift
 * between the two surfaces.
 */
export function contextPercentFor(tokens?: number | null, model?: string | null, hookWindow?: number | null): number | null {
  if (tokens == null) return null;
  return Math.round((tokens / resolveContextWindow(model, hookWindow)) * 100);
}

/** Sane bounds for an engine-reported context window (tokens). */
export const HOOK_CONTEXT_WINDOW_MIN = 1_000;
export const HOOK_CONTEXT_WINDOW_MAX = 10_000_000;

/**
 * Validate an engine-written hook value (`context_window.context_window_size`) — still untrusted input.
 * Returns the value only for a finite positive safe INTEGER within [MIN, MAX]; anything else → `null`
 * (so the caller ignores it and the model table stays in force).
 */
export function sanitizeHookContextWindow(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) return null;
  if (v < HOOK_CONTEXT_WINDOW_MIN || v > HOOK_CONTEXT_WINDOW_MAX) return null;
  return v;
}

/**
 * The window to size a session's context % against: the engine's own hook-reported window when it
 * validates, else the model-name table. EVERY percentage/ratio site should resolve through this (or
 * `contextPercentFor`) — never `contextWindowForModel` directly for a session that may carry a hook value.
 */
export function resolveContextWindow(model?: string | null, hookWindow?: number | null): number {
  return sanitizeHookContextWindow(hookWindow) ?? contextWindowForModel(model);
}

// ── Merge-gate interval (card 6f13746c) ──────────────────────────────────────────────────────────────
/** One periodic/owed (or, under cadence `every`, failing) gate outcome in a project's merge-gate ring. */
export interface MergeGateOutcomeEntry {
  at: string;
  /** `cleared` = a HUMAN cadence change cleared `gateOwed` (no gate ran; `reason:"cadence-changed"`). */
  result: "pass" | "fail" | "cleared";
  opId: string | null;
  /** The unverified range on main at the time: `lastPassSha` (null = never passed / "since tracking began")… */
  fromSha: string | null;
  /** …to main's HEAD at the outcome (for a pass: the landed tip). */
  toSha: string | null;
  /** A FAILING solo candidate's branch tip (the rejected work itself); null/absent for a batch. */
  branchTip?: string | null;
  /** The rejected solo candidate's branch NAME (e.g. loom/4e762baf…), alongside `branchTip`; absent for a batch. */
  branch?: string | null;
  /** A batch's candidate count K (absent for a solo landing). */
  candidates?: number;
  /** Why a `cleared` entry was written (today only `"cadence-changed"`). */
  reason?: string;
}
/** What an AGENT may read (my_context / worker_merge review): the cadence + counter, never the ring. */
export interface MergeGateAgentView {
  /** The repo this state is for — the state is keyed (project, repo); the primary repo is `"primary"`. */
  repoKey: string;
  cadence: "every" | "interval" | "never";
  interval: number | null;
  ungatedSinceLastPass: number;
  nextLandingGated: boolean;
  gateOwed: boolean;
}
/** `GET /api/projects/:id/merge-gate/status` (human-only loopback REST). */
export interface MergeGateStatus extends MergeGateAgentView {
  lastPassAt: string | null;
  lastFailure: (MergeGateOutcomeEntry & { result: "fail" }) | null;
  recent: MergeGateOutcomeEntry[];
}
