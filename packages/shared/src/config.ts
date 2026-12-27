// Config model: platform default -> per-project override, resolved through ONE merge fn.
// This is also the machine-writable schema phase-2 AI-driven project creation will target.
import type { Profile, SessionRole, OrchestrationEventKind, CapabilityGrant, CodexProvider, MailAccess, RemoteControlSetting, RemoteControlPin } from "./types.js";
import { triggerPatternProblem } from "./triggerPattern.js";
import { hasMailGrant } from "./types.js";

/**
 * Semantic role a board column plays in the worker lifecycle. Columns are identified by stable ROLE,
 * not by hardcoded key — so a column can be renamed/reordered without orphaning cards or breaking the
 * lifecycle logic that repoints to these roles (task B). Optional on the interface (existing stored
 * configs predate it and must still type-check; B's migration backfills them). Fresh projects ship
 * with the two REQUIRED roles `defaultLanding` + `terminal` set on the platform defaults below.
 */
export type ColumnRole =
  | "intake"
  | "defaultLanding"
  | "workReady"
  | "active"
  | "review"
  | "parked"
  | "terminal"
  | "mergeLanding";

export interface KanbanColumn {
  key: string;
  label: string;
  /** Semantic lifecycle role (see ColumnRole). Optional: stored configs may lack it. */
  role?: ColumnRole;
  /**
   * CSS color for the column header accent (e.g. "#6b8afd"). Optional; absent = today's look.
   * accentColor/wipLimit are set ONLY via the atomic PUT /api/projects/:id/columns endpoint
   * (updateBoardColumns); the generic config-override schema (mcp/platform.ts) deliberately omits them.
   */
  accentColor?: string;
  /** SOFT (advisory, non-blocking) work-in-progress limit. Optional; absent = no limit. See accentColor. */
  wipLimit?: number;
  /**
   * Marks a genuine dead-end/parking lane (e.g. "Dropped") whose cards are discounted from the idle
   * watchdog's "actionable" count, without per-card `deferred:true` toil. Optional; absent/false =
   * today's behavior (byte-identical). See accentColor.
   */
  excludeFromIdleWatchdog?: boolean;
}

/**
 * Resolve the column KEY a given lifecycle ROLE maps to on a board, so the daemon's lifecycle logic
 * (new-card landing, worker_spawn/report moves, terminal detection) never hardcodes a key and a column
 * can be renamed/reordered/removed without orphaning cards or breaking delegation (task B). Pass a
 * resolved config's `kanbanColumns` (every resolveConfig consumer has them).
 *
 * Documented fallbacks — these matter only for a board that lacks the role entirely (the migration +
 * fresh-project defaults guarantee `defaultLanding` + `terminal` are always present, so for those two
 * the fallback is purely defensive):
 *  - `terminal` → the LAST column's key (preserves today's `cols.at(-1)` terminal/excludeDone behavior).
 *  - `defaultLanding` → the FIRST column's key (cards always land somewhere visible; the ≥1-column
 *    floor guarantees one exists).
 *  - any other role absent → `undefined`; the caller treats that as "no such lane" (typically a no-op
 *    move, leaving the card in its current valid column — never inventing a non-existent key).
 *
 * Returns `undefined` only for a non-required role with no column, or an empty board.
 */
export function columnKeyForRole(
  columns: readonly KanbanColumn[],
  role: ColumnRole,
): string | undefined {
  if (!columns.length) return undefined;
  const exact = columns.find((c) => c.role === role);
  if (exact) return exact.key;
  if (role === "terminal") return columns[columns.length - 1]?.key; // last-as-terminal (today's behavior)
  if (role === "defaultLanding") return columns[0]?.key; // first column as the catch-all landing
  return undefined; // non-required role absent → caller decides (no move)
}

/** §9 permission policy. Default is acceptEdits + a warmup/read allowlist (NOT blanket skip). */
export interface PermissionPolicy {
  /**
   * Card 016ee373: `"default"` here is Loom's OWN config-facing name for the CLI's unlabeled normal
   * mode — the real `claude` CLI has no `"default"` `--permission-mode` choice; its own name for it is
   * `"manual"` (probe-verified against the installed CLI, `claude --help`). Kept in this union rather
   * than removed: a config-contract change here could refuse a spawn for an existing stored config, and
   * a live agent-facing write path (`packages/daemon/src/mcp/platform.ts`'s `permissionOverride` zod
   * schema) already accepts `"default"` today, so its absence from any stored config can't be assumed.
   * `packages/daemon/src/pty/claude-settings.ts`'s `toCliPermissionMode` maps it to `"manual"` at the
   * spawn boundary instead — see that function's own doc.
   */
  mode: "default" | "acceptEdits" | "plan" | "bypassPermissions";
  /** Allowlist patterns, e.g. "Bash(git status:*)". Auto-approved so warmup never blocks. */
  allow: string[];
  deny: string[];
  /**
   * Shift+Tab presses cycling the permission mode off the gate-free boot default (`mode`) into the
   * desired one, RELATIVE to that boot default. Default 2 (acceptEdits → … in the current CLI).
   * 0 = leave the boot mode. Version-sensitive: tied to the CLI's Shift+Tab cycle order, so it's
   * tunable here.
   * Card 51926260: this count is no longer the whole story of how a session reaches its target — a
   * FRESH spawn and `claude --resume` no longer necessarily boot AT `mode` (acceptEdits) and climb this
   * many presses; `pty/host.ts`'s `computeBootMode` boots DIRECTLY at the resolved target (this count's
   * `modeAfterCyclesFromAcceptEdits` result, or an explicit `resumeModeTarget`) whenever that target is
   * itself a directly-bootable value, needing ZERO presses. This field's climb is now the FALLBACK path
   * — still exercised for a target that isn't directly expressible (see `computeBootMode`'s own doc for
   * the current list) — not the primary mechanism it used to be. See `computeBootMode` for the
   * authoritative decision, not this comment.
   */
  startupModeCycles?: number;
}

export interface PtyGeometry {
  cols: number;
  rows: number;
}

/**
 * Obsidian auto-start (self-healing vault tooling). The `obsidian` CLI the vault skills use needs the
 * Obsidian DESKTOP PROCESS running (NOT the Local REST API — port 27124 can be down yet the CLI works
 * once the process is up). When `autoStart` is on, a session's vault preflight helper
 * (`assets/scripts/ensure-obsidian.mjs`) launches Obsidian if it's found down, then polls the CLI until
 * ready — falling back to direct filesystem access when disabled/headless/not-installed/launch-timeout
 * (NEVER a hard error). Plumbed to the helper as session env (`LOOM_OBSIDIAN_AUTOSTART` /
 * `LOOM_OBSIDIAN_PATH`) by resolveConfig — see `obsidianSessionEnv`. Default OFF (opt-in; Loom ships to
 * public npm, where a daemon-launched GUI process must be deliberately enabled).
 */
export interface ObsidianConfig {
  /** Launch Obsidian when the vault CLI finds it down. Default false (opt-in). */
  autoStart: boolean;
  /**
   * Override path to the Obsidian executable / `.app` bundle (the helper's OS-aware default is used when
   * absent). HUMAN-ONLY: this is an arbitrary host EXECUTABLE the daemon-spawned preflight launches, so —
   * exactly like `gateCommand` — the agent-facing config validator REJECTS it (only the human REST path
   * accepts a `path`). `autoStart` alone (a boolean using the OS-default install location) stays
   * agent-settable, so the Setup operator can enable the convenience without the host-launch escape hatch.
   */
  path?: string;
}

/**
 * Python tooling (document conversion + future Python-backed features). Loom owns ONE shared venv under
 * `<LOOM_HOME>/python/venv` and pip-installs packages into it on first use (see the daemon's `python/venv.ts`
 * `ensurePythonPackage`). The user supplies only a BASE Python interpreter (≥3.10): discovered on PATH
 * (`python3` → `python` → `py -3`) by default, or pointed at explicitly via `interpreterPath`.
 */
export interface PythonConfig {
  /**
   * Override path to the BASE Python INTERPRETER Loom runs to CREATE its shared venv (PATH discovery is used
   * when absent). HUMAN-ONLY: this is an arbitrary host EXECUTABLE the daemon launches, so — exactly like
   * `obsidian.path` / `gateCommand` — the agent-facing config validator REJECTS it (only the human REST path
   * accepts a `python` block). Loom installs PACKAGES into the venv; it NEVER installs the interpreter.
   */
  interpreterPath?: string;
}

/**
 * Codescape fleet-daemon wiring (epic `369dde3c`, card C2), per-PROJECT opt-in — LEAD RULING: NOT
 * per-profile. Gated ADDITIONALLY behind the daemon-wide `isCodescapeSupervisorEnabled()` (card 503a30a0:
 * `isLoomDev()` AND a codescape CLI actually detected present on the host — a private internal tool, never
 * a hand-set env toggle) — this flag alone never wires anything on a regular `loomctl` build (no host on a
 * vanilla install ever has the CLI). Benign on/off boolean (no host-launch capability of its own — it only
 * conditionally mounts an HTTP MCP entry pointing at the ALREADY-running daemon-owned supervisor).
 *
 * Type-only here — kept OUTSIDE `ResolvedConfig`/`resolveConfig()` deliberately. `packages/web` MUST
 * NEVER import `resolveCodescapeConfig` or `resolveCodescapeIntegrationPath`.
 * @decision 3bd8ef17 — never fold this into `ResolvedConfig`/`resolveConfig()`; that would ship the
 * `codescape` key, and Codescape's existence, into the browser bundle `packages/web` pulls it into.
 */
export interface CodescapeConfig {
  enabled: boolean;
}

/**
 * DAEMON-ONLY resolver for the per-project `codescape.enabled` opt-in (see `CodescapeConfig`'s doc for
 * why this is deliberately NOT folded into `resolveConfig()`). `override` is the project's raw
 * config-override object (the same value a caller would otherwise pass to `resolveConfig()`) — reading
 * `codescape` off it directly here, rather than off a `ResolvedConfig` result, is what keeps the
 * `codescape` property key out of any code path `packages/web` pulls in. Mirrors `resolveConfig()`'s own
 * `??` default-merge discipline. `packages/web` must never import this.
 *
 * Typed as `unknown` (not `ProjectConfigOverride`, which deliberately no longer declares `codescape` —
 * see above): any caller's real `ProjectConfigOverride`-typed variable is still accepted unchanged
 * (anything is assignable to `unknown`), while the raw shape read inside stays independent of that
 * type's declared fields.
 */
export function resolveCodescapeConfig(override?: unknown): CodescapeConfig {
  const raw = override as { codescape?: Partial<CodescapeConfig> } | undefined;
  return { enabled: raw?.codescape?.enabled ?? false };
}

/**
 * Project-scoped SHARED memory tuning (card 2fd9abf9) — the FTS5 kickoff-injection budget, per-project
 * default `resolveConfig` layer → per-project override, exactly like every other numeric knob here (no ad
 * hoc reads). All four are benign tuning numbers (no host-launch/exfil capability, unlike `gateCommand`/
 * `alertWebhook`), so they stay on the AGENT-facing config validator too — see `platform.ts`.
 */
export interface MemoryConfig {
  /** Approximate token budget for the injected pinned+related digest (byte-length / 4 heuristic — no
   *  tokenizer/API call). Never exceeded; truncation is deterministic, mirroring the companion recall's
   *  byte-bounded digest. */
  budgetTokens: number;
  /** Max "related" (FTS5-matched, unpinned) notes considered per kickoff, before the token budget itself
   *  may truncate further. */
  topK: number;
  /** Per-project cap on UNPINNED notes; writing past it evicts the least-recently-RETRIEVED unpinned
   *  row(s) (owner decision #2). Pinned notes are never evicted and never counted. `<= 0` disables the cap. */
  maxNotes: number;
  /**
   * Card 446d97f0 — cadence (hours) of the periodic, zero-LLM likely-duplicate-notes sweep
   * (`orchestration/memory-dedup-watcher.ts`): a daemon-internal watcher, never an agent session, pairs
   * this project's memory corpus against itself using the SAME `isNearDuplicateCandidate` signal the
   * write-time advisory (card b1f34988) uses, and files/updates ONE board card naming the candidates for a
   * human/lead to review. `<= 0` disables the sweep entirely for this project.
   */
  duplicateReportIntervalHours: number;
}

/**
 * Hard ceilings `resolveConfig` clamps `MemoryConfig` to, regardless of what a per-project override (or a
 * pathological operator-set value) asks for — bounds hardening so an accidental `memory_write`-in-a-loop
 * misconfiguration, or a fat-fingered platform default, can't bloat every kickoff or grow the DB unbounded.
 * `topK`'s floor is 1 (0 would silently disable related-note retrieval — use `budgetTokens:0` for that).
 *
 * `budgetTokens` raised 8000 -> 25000 by owner decision (request `d2b3e43f`, answered 2026-09-12): a
 * measured 30-round sizing curve against a real project corpus showed 25000 is the knee of the curve —
 * mean REST delivery rises 1.6% -> 45.7% and the related tier goes from 2.10/8 to a near-saturated 7.23/8,
 * while a larger budget mostly buys REST delivery alone (the related-tier benefit is nearly exhausted
 * beyond this point). 25000 is still a REAL ceiling, not unbounded hardening removed — it stays a fixed
 * multiple of the platform default (4000, below) and still stops a runaway `memory_write`-in-a-loop or a
 * fat-fingered override from growing without limit; the owner just moved where that limit sits.
 */
export const MEMORY_CONFIG_MAX = {
  budgetTokens: 25000,
  topK: 50,
  maxNotes: 1000,
  // Card 446d97f0: a hard ceiling on the dup-report cadence, same bounds-hardening posture as the three
  // above — 720h (30 days) is generous for "rarely," while still stopping a fat-fingered override from
  // effectively disabling the sweep forever without going through the explicit `<= 0` off-switch.
  duplicateReportIntervalHours: 720,
} as const;

/**
 * The Conventional Commits types Loom recognizes — the ONE code-level list (card 3a833d94; moved here from the
 * daemon's `tasks/title-guard.ts` by card 61d32daf so the web card-policy editor reads it too). The daemon
 * re-exports it from title-guard; never hand-copy it.
 */
export const CONVENTIONAL_TYPES = [
  "feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert",
] as const;

/** Card 78a9ae1c: closed vocabulary of card-policy requirement kinds. Schema + selector only; enforcement is a later card. */
export const POLICY_REQUIREMENT_KINDS = ["code-review-report", "approved-request", "investigate-checkpoint"] as const;
export type PolicyRequirementKind = (typeof POLICY_REQUIREMENT_KINDS)[number];
export type PolicyRequirement =
  | { kind: "code-review-report" }
  | { kind: "approved-request"; requestKind?: "mockup" | "any" }
  | { kind: "investigate-checkpoint" };
export interface CardPolicyMatch { types?: string[]; scopes?: string[]; cardIds?: string[] }
export interface CardPolicy { id: string; name?: string; match: CardPolicyMatch; require: PolicyRequirement[] }
/** Write-time caps for `orchestration.tasklessGuardedPaths` (entries are matched in JS, never handed to git). */
export const TASKLESS_GUARDED_PATHS_LIMITS = { maxEntries: 50, maxEntryLen: 200 } as const;
export type TasklessGuardedPathsParse = { ok: true; paths: string[] } | { ok: false; error: string };
/**
 * The ONE structural validator for `orchestration.tasklessGuardedPaths`: an array of non-empty, bounded glob strings,
 * repo-relative with forward slashes — so no leading `/`, no backslash, no `..` segment (such an entry could never match
 * a git path and would silently guard nothing). `undefined` parses as the empty list. Matching semantics live on
 * {@link OrchestrationConfig.tasklessGuardedPaths}.
 */
export function parseTasklessGuardedPaths(raw: unknown): TasklessGuardedPathsParse {
  if (raw === undefined) return { ok: true, paths: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "tasklessGuardedPaths must be an array of glob strings" };
  if (raw.length > TASKLESS_GUARDED_PATHS_LIMITS.maxEntries) return { ok: false, error: `tasklessGuardedPaths has more than ${TASKLESS_GUARDED_PATHS_LIMITS.maxEntries} entries` };
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const g: unknown = raw[i];
    if (typeof g !== "string" || g.trim() === "") return { ok: false, error: `tasklessGuardedPaths[${i}] must be a non-empty string` };
    if (g !== g.trim()) return { ok: false, error: `tasklessGuardedPaths[${i}] must not have leading or trailing whitespace` };
    if (g.length > TASKLESS_GUARDED_PATHS_LIMITS.maxEntryLen) return { ok: false, error: `tasklessGuardedPaths[${i}] is longer than ${TASKLESS_GUARDED_PATHS_LIMITS.maxEntryLen} characters` };
    if (g.startsWith("/")) return { ok: false, error: `tasklessGuardedPaths[${i}] must be repo-relative (no leading "/")` };
    if (g.includes("\\")) return { ok: false, error: `tasklessGuardedPaths[${i}] must use forward slashes` };
    if (g.split("/").includes("..")) return { ok: false, error: `tasklessGuardedPaths[${i}] must not contain a ".." segment` };
    out.push(g);
  }
  return { ok: true, paths: out };
}
/** One `orchestration.triggerChecklists` entry (contract: {@link OrchestrationConfig.triggerChecklists}). */
export interface TriggerChecklist { id: string; pattern: string; file: string; requiredFields: string[]; gate?: "soft" | "hard"; section?: string }
/** Write-time caps for `orchestration.triggerChecklists`. `blockMaxChars` bounds the injected playbook text (well under the
 *  agent-message coalesce byte cap); `dedupeMinutes` is the per-(worker, trigger) repeat window. */
export const TRIGGER_CHECKLIST_LIMITS = { maxTriggers: 16, maxIdLen: 40, maxFields: 8, maxFieldLen: 60, maxSectionLen: 80, maxFileLen: 512, blockMaxChars: 6000, dedupeMinutes: 30, maxAnswerChars: 4000 } as const;
export type TriggerChecklistsParse = { ok: true; checklists: TriggerChecklist[] } | { ok: false; error: string };
/** Characters a stamp-echoed label may never contain: control chars, line/paragraph separators, invisible/bidi format chars, `]`. */
const TRIGGER_LABEL_UNSAFE_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\]]/;
/**
 * The ONE structural validator for `orchestration.triggerChecklists` (strict: unknown keys, duplicate ids, over-cap lists,
 * an out-of-dialect pattern are all rejected). Structure only — the `file` path's repo-relative syntax is checked by the
 * daemon's write-time schema (it owns the shared path validator). `undefined` parses to an empty list; any other non-array
 * is `ok:false` so an enforcement caller can fail closed, while `resolveConfig` degrades to an empty list.
 */
export function parseTriggerChecklists(raw: unknown): TriggerChecklistsParse {
  if (raw === undefined) return { ok: true, checklists: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "triggerChecklists must be an array" };
  const L = TRIGGER_CHECKLIST_LIMITS;
  if (raw.length > L.maxTriggers) return { ok: false, error: `triggerChecklists has more than ${L.maxTriggers} entries` };
  const out: TriggerChecklist[] = [];
  const seen = new Set<string>();
  for (const [i, t] of raw.entries()) {
    const at = `triggerChecklists[${i}]`;
    if (!isPlainObj(t)) return { ok: false, error: `${at} must be an object` };
    for (const k of Object.keys(t)) if (!["id", "pattern", "file", "requiredFields", "gate", "section"].includes(k)) return { ok: false, error: `${at}: unknown key "${k}"` };
    if (typeof t.id !== "string" || !/^[A-Za-z0-9._-]+$/.test(t.id) || t.id.length > L.maxIdLen) return { ok: false, error: `${at}.id must match [A-Za-z0-9._-]+ (max ${L.maxIdLen} chars)` };
    if (seen.has(t.id)) return { ok: false, error: `${at}: duplicate trigger id "${t.id}"` };
    seen.add(t.id);
    const bad = triggerPatternProblem(t.pattern);
    if (bad) return { ok: false, error: `${at}.pattern ${bad}` };
    if (typeof t.file !== "string" || t.file.trim() === "" || t.file.length > L.maxFileLen) return { ok: false, error: `${at}.file must be a non-blank repo-relative path (max ${L.maxFileLen} chars)` };
    if (!Array.isArray(t.requiredFields) || t.requiredFields.length < 1 || t.requiredFields.length > L.maxFields) return { ok: false, error: `${at}.requiredFields must be an array of 1..${L.maxFields} field names` };
    const fields: string[] = [];
    for (const [j, f] of t.requiredFields.entries()) {
      if (typeof f !== "string" || f.trim() === "" || f !== f.trim() || f.length > L.maxFieldLen || TRIGGER_LABEL_UNSAFE_RE.test(f)) return { ok: false, error: `${at}.requiredFields[${j}] must be a trimmed, non-blank name (max ${L.maxFieldLen} chars, no control/invisible characters or "]")` };
      if (fields.includes(f)) return { ok: false, error: `${at}.requiredFields has a duplicate "${f}"` };
      fields.push(f);
    }
    if (t.gate !== undefined && t.gate !== "soft" && t.gate !== "hard") return { ok: false, error: `${at}.gate must be "soft" or "hard"` };
    if (t.section !== undefined && (typeof t.section !== "string" || t.section.trim() === "" || t.section !== t.section.trim() || t.section.length > L.maxSectionLen || TRIGGER_LABEL_UNSAFE_RE.test(t.section) || t.section.includes("#"))) return { ok: false, error: `${at}.section must be a trimmed heading text without "#" (max ${L.maxSectionLen} chars, no control/invisible characters or "]")` };
    out.push({ id: t.id, pattern: t.pattern as string, file: t.file, requiredFields: fields, ...(t.gate === undefined ? {} : { gate: t.gate }), ...(t.section === undefined ? {} : { section: t.section }) });
  }
  return { ok: true, checklists: out };
}
/** Write-time caps so the list stays bounded in every refusal message and prompt. */
export const CARD_POLICY_LIMITS = { maxPolicies: 50, maxRequirements: 10, maxMatchEntries: 100, maxIdLen: 64, maxNameLen: 200, maxEntryLen: 200 } as const;
export type CardPoliciesParse = { ok: true; policies: CardPolicy[] } | { ok: false; error: string };
const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/**
 * Source of the `(scope)` capture group inside a Conventional title prefix. The daemon's title-guard builds its
 * title regex FROM this string (it is the only definition), and {@link isValidCardPolicyScope} validates policy
 * scopes against it, so the parser and the matcher cannot drift on what a scope is.
 */
export const CONVENTIONAL_SCOPE_GROUP_SOURCE = "[^)]*";
/** Minimum length of a `cardIds` entry: the matcher only prefix-matches ids of 8+ chars, so anything shorter than a full id is inert. */
export const CARD_POLICY_MIN_CARD_ID_LEN = 8;
const SCOPE_FULL_RE = new RegExp(`^${CONVENTIONAL_SCOPE_GROUP_SOURCE}$`);
/**
 * A `match.scopes` entry can only ever equal a scope parsed from a title if it is a non-empty, whitespace-free,
 * all-lowercase token that the title regex's scope group can capture (so no `)`). Anything else never matches.
 */
export function isValidCardPolicyScope(s: string): boolean {
  return s !== "" && SCOPE_FULL_RE.test(s) && !/\s/.test(s) && s === s.toLowerCase();
}
function parseMatchList(v: unknown, label: string, entryCheck?: (e: string) => string | null): string[] | string | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) return `${label} must be an array of strings`;
  if (v.length === 0) return `${label} must not be empty (an empty list can never match)`;
  if (v.length > CARD_POLICY_LIMITS.maxMatchEntries) return `${label} has more than ${CARD_POLICY_LIMITS.maxMatchEntries} entries`;
  for (const e of v) {
    if (typeof e !== "string" || e.trim() === "" || e.length > CARD_POLICY_LIMITS.maxEntryLen) return `${label} entries must be non-empty strings up to ${CARD_POLICY_LIMITS.maxEntryLen} chars`;
    const bad = entryCheck?.(e);
    if (bad) return `${label}: ${bad}`;
  }
  return v as string[];
}
const MATCH_ENTRY_CHECKS: Record<"types" | "scopes" | "cardIds", ((e: string) => string | null) | undefined> = {
  types: undefined,
  scopes: (e) => (isValidCardPolicyScope(e) ? null : `scope ${JSON.stringify(e)} can never match a title scope (must be a non-empty lowercase token with no whitespace or ")")`),
  cardIds: (e) => (e.length >= CARD_POLICY_MIN_CARD_ID_LEN ? null : `card id ${JSON.stringify(e)} is shorter than ${CARD_POLICY_MIN_CARD_ID_LEN} chars and can never match (use a full id or an ${CARD_POLICY_MIN_CARD_ID_LEN}+-char prefix)`),
};
/**
 * Card 78a9ae1c: the ONE structural parser/validator for `orchestration.cardPolicies` (strict: unknown keys,
 * unknown requirement kinds, duplicate ids and over-cap lists are all rejected). Structure only — whether a
 * `match.types` entry is a real Conventional type is checked by the daemon's write-time schema, which owns
 * CONVENTIONAL_TYPES. Rejects selectors that can never match (empty match lists, `cardIds` under 8 chars, `scopes`
 * that are not valid title scopes). `undefined` parses to an empty list; any other non-array (wrong-typed stored value) is `ok:false`
 * so an enforcement caller can fail closed, while `resolveConfig` itself degrades to an empty list.
 */
export function parseCardPolicies(raw: unknown): CardPoliciesParse {
  if (raw === undefined) return { ok: true, policies: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "cardPolicies must be an array" };
  if (raw.length > CARD_POLICY_LIMITS.maxPolicies) return { ok: false, error: `cardPolicies has more than ${CARD_POLICY_LIMITS.maxPolicies} policies` };
  const out: CardPolicy[] = [];
  const seen = new Set<string>();
  for (const [i, p] of raw.entries()) {
    const at = `cardPolicies[${i}]`;
    if (!isPlainObj(p)) return { ok: false, error: `${at} must be an object` };
    for (const k of Object.keys(p)) if (!["id", "name", "match", "require"].includes(k)) return { ok: false, error: `${at}: unknown key "${k}"` };
    if (typeof p.id !== "string" || !/^[A-Za-z0-9._-]+$/.test(p.id) || p.id.length > CARD_POLICY_LIMITS.maxIdLen) return { ok: false, error: `${at}.id must match [A-Za-z0-9._-]+ (max ${CARD_POLICY_LIMITS.maxIdLen} chars)` };
    if (seen.has(p.id)) return { ok: false, error: `${at}: duplicate policy id "${p.id}"` };
    seen.add(p.id);
    if (p.name !== undefined && (typeof p.name !== "string" || p.name.length > CARD_POLICY_LIMITS.maxNameLen)) return { ok: false, error: `${at}.name must be a string up to ${CARD_POLICY_LIMITS.maxNameLen} chars` };
    if (!isPlainObj(p.match)) return { ok: false, error: `${at}.match must be an object` };
    for (const k of Object.keys(p.match)) if (!["types", "scopes", "cardIds"].includes(k)) return { ok: false, error: `${at}.match: unknown key "${k}"` };
    const match: CardPolicyMatch = {};
    for (const key of ["types", "scopes", "cardIds"] as const) {
      const r = parseMatchList(p.match[key], `${at}.match.${key}`, MATCH_ENTRY_CHECKS[key]);
      if (typeof r === "string") return { ok: false, error: r };
      if (r !== undefined) match[key] = r;
    }
    if (!match.types && !match.scopes && !match.cardIds) return { ok: false, error: `${at}.match must set at least one of types, scopes, cardIds` };
    if (!Array.isArray(p.require) || p.require.length < 1 || p.require.length > CARD_POLICY_LIMITS.maxRequirements) return { ok: false, error: `${at}.require must be an array of 1..${CARD_POLICY_LIMITS.maxRequirements} requirements` };
    const req: PolicyRequirement[] = [];
    for (const [j, r] of p.require.entries()) {
      const rat = `${at}.require[${j}]`;
      if (!isPlainObj(r) || typeof r.kind !== "string" || !(POLICY_REQUIREMENT_KINDS as readonly string[]).includes(r.kind)) return { ok: false, error: `${rat}.kind must be one of ${POLICY_REQUIREMENT_KINDS.join(", ")}` };
      const allowed = r.kind === "approved-request" ? ["kind", "requestKind"] : ["kind"];
      for (const k of Object.keys(r)) if (!allowed.includes(k)) return { ok: false, error: `${rat}: unknown key "${k}"` };
      if (r.kind === "approved-request") {
        if (r.requestKind !== undefined && r.requestKind !== "mockup" && r.requestKind !== "any") return { ok: false, error: `${rat}.requestKind must be "mockup" or "any"` };
        req.push(r.requestKind === undefined ? { kind: "approved-request" } : { kind: "approved-request", requestKind: r.requestKind });
      } else req.push({ kind: r.kind } as PolicyRequirement);
    }
    out.push({ id: p.id, ...(p.name === undefined ? {} : { name: p.name }), match, require: req });
  }
  return { ok: true, policies: out };
}

/** Card 6f13746c: upper bound of `orchestration.mergeGateInterval` (lower bound 1). */
export const MERGE_GATE_INTERVAL_MAX = 1000;
export type MergeGateCadence = "every" | "interval" | "never";
/** Card 6f13746c: the ONE derivation of the merge-gate cadence from the resolved orchestration config —
 *  `every` = mergeGate on, `interval` = off + a valid interval set, `never` = off + no interval. */
export function resolveMergeGateCadence(o: { mergeGate: "on" | "off"; mergeGateInterval?: number | undefined }): { cadence: MergeGateCadence; interval: number | null } {
  if (o.mergeGate !== "off") return { cadence: "every", interval: null };
  const n = o.mergeGateInterval;
  if (typeof n === "number" && Number.isInteger(n) && n >= 1) return { cadence: "interval", interval: n };
  return { cadence: "never", interval: null };
}

/**
 * Node's `setTimeout`/`setInterval` delay is internally a signed 32-bit int — any requested delay above
 * this (2^31-1 ms, ≈24.8 days) is silently coerced down to 1ms, which would fire a gate's own kill timer
 * almost immediately instead of honoring a configured timeout. This is the one genuine TECHNICAL ceiling
 * any ms-keyed timeout field that reaches a real timer unclamped must never exceed — never a policy
 * choice, unlike the bounds below it.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * The accepted range (in canonical MS) of each per-project, human-only orchestration TIMEOUT field —
 * the SINGLE source of truth for those bounds. The daemon's human config validator
 * (`mcp/platform.ts` › `orchestrationOverride`) builds its zod `.min()/.max()` from this table, and the
 * Settings UI reads the same table to state each field's permitted range — and to reject an
 * out-of-range entry — IN THE UNIT THE FIELD IS ENTERED IN.
 *
 * @decision 48365fda — never duplicate these bounds as a second literal in `packages/web`; read this
 * table from `shared` so a rejection can translate raw ms into the field's own entered unit.
 *
 * ⚠️ These ceilings are deliberate platform-wide caps, not tuning knobs — a gate/deploy command holds a
 * shared gate lane for its whole timeout, and a webhook POST blocks the best-effort event path. Raising
 * one is an owner decision, not a UI concern.
 */
export const ORCHESTRATION_TIMEOUT_MS_BOUNDS = {
  // Raised 3_600_000 (60m) -> 7_200_000 (2h) by owner decision (request b09c77af, 2026-10-01): the full
  // daemon suite had grown to sit at the old 60m ceiling (~54m at 3 lanes), so the owner chose a 75m
  // project value — 4_500_000 — which needs headroom above it, not a ceiling flush against the new value.
  // Owner then REMOVED the policy cap entirely (request 0e1ed089 + the owner's follow-up): there is no
  // longer any project-tuning reason to cap this field at all, so `max` is now MAX_TIMER_DELAY_MS — the
  // raw technical ceiling a setTimeout delay can safely hold, not a policy choice.
  gateCommandTimeoutMs: { min: 1000, max: MAX_TIMER_DELAY_MS },
  deployCommandTimeoutMs: { min: 1000, max: 1_800_000 },
  alertWebhookTimeoutMs: { min: 500, max: 60_000 },
  // Card bd9a483b: per-step timeout for the `ungatedLandingCheckCommand` safety-net check — same bound
  // shape as deployCommandTimeoutMs (a bounded, cap-admitted run, not the long-running full gate).
  ungatedLandingCheckTimeoutMs: { min: 1000, max: 1_800_000 },
} as const;

/** Bounds of a repo's `reviewWorktreeExclude` (card f6e67afa). */
export const REVIEW_EXCLUDE_MAX_PATTERNS = 20;
export const REVIEW_EXCLUDE_MAX_PATTERN_CHARS = 200;

/**
 * Why `patterns` is not an acceptable `reviewWorktreeExclude`, or null. One rule for the project key and the
 * registry entry. A pattern starts with "/" and a LITERAL top-level name, so none can take the whole tree away.
 *
 * @decision f6e67afa — never accept a pattern that is not anchored under one literal top-level name.
 */
export function reviewWorktreeExcludeProblem(patterns: unknown): string | null {
  if (!Array.isArray(patterns)) return "must be a list of patterns";
  if (patterns.length > REVIEW_EXCLUDE_MAX_PATTERNS) return `holds more than ${REVIEW_EXCLUDE_MAX_PATTERNS} patterns`;
  for (const p of patterns) {
    if (typeof p !== "string" || p.length === 0) return "holds an entry that is not a non-empty string";
    if (p.length > REVIEW_EXCLUDE_MAX_PATTERN_CHARS) return `holds a pattern longer than ${REVIEW_EXCLUDE_MAX_PATTERN_CHARS} characters`;
    // Whitespace, control and format characters, backslashes and commas (the settings field splits on spaces).
    if (/[\s\p{C}\\,]/u.test(p)) return "holds a pattern with whitespace, a control character, a backslash or a comma";
    const top = /^\/([^/]+)(?:\/|$)/.exec(p)?.[1];
    if (top === undefined || /[*?[\]]/.test(top) || top.startsWith(".")) {
      return `holds ${JSON.stringify(p)}: a pattern starts with "/" and a literal top-level name that does not start with "."`;
    }
    if (p.split("/").some((part) => part === "." || part === "..")) return `holds ${JSON.stringify(p)}: "." and ".." segments are not allowed`;
  }
  return null;
}

/** Max chars of the `orchestration.kickoffPlanFile` content injected into a kickoff (head-truncated with an
 *  explicit marker). A fixed constant on purpose — no config knob. */
export const KICKOFF_PLAN_MAX_CHARS = 8000;

/** One field's accepted canonical-MS range — the shape of an `ORCHESTRATION_TIMEOUT_MS_BOUNDS` entry. */
export interface MsBounds {
  min: number;
  max: number;
}

/** Every daemon-global watcher cadence shares one range — the 5s floor guards against busy-looping. */
const WATCHER_MS_BOUNDS: MsBounds = { min: 5_000, max: 3_600_000 };

/**
 * The accepted range (in canonical MS) of each DAEMON-GLOBAL, human-only ms-keyed platform field — the
 * same single-source-of-truth role `ORCHESTRATION_TIMEOUT_MS_BOUNDS` plays for the per-project timeouts,
 * one layer up. The daemon's human platform validator (`mcp/platform.ts` ›
 * `platformConfigOverrideSchema`) builds its zod `.min()/.max()` from this table, and the Settings UI
 * reads the same table to state each field's permitted range — and reject an out-of-range entry — IN THE
 * UNIT THE FIELD IS ENTERED IN.
 *
 * @decision 0a5d61c9 — never duplicate a daemon-global ms bound as a second literal in `packages/web`,
 * not even as prose in a field's hint ("1–60 minutes" is the same duplicate in a different font).
 *
 * ⚠️ Keyed by config GROUP then field, mirroring `PlatformConfigOverride`'s own shape — only the ms-keyed
 * fields appear. A plain-count field (`exhaustedThresholdPct`, `backup.keep`, `maxConcurrentGates`,
 * `usageSampleRetentionDays`, …) has no unit to translate, so it is deliberately absent: its validator
 * message already reads in the unit the field is entered in.
 */
export const PLATFORM_MS_BOUNDS = {
  rateLimit: {
    defaultBackoffMs: { min: 60_000, max: 86_400_000 },
    resetBufferMs: { min: 0, max: 600_000 },
    deadlineAfterResetMs: { min: 60_000, max: 86_400_000 },
    deadlineNoResetMs: { min: 600_000, max: 172_800_000 },
    recencyWindowMs: { min: 0, max: 86_400_000 },
    // Card dfef375f item 3 (the loop breaker) — `loopBreakerMaxRecaps` is a plain count, deliberately
    // absent here (see this table's own doc). `loopBreakerQuickGapMs` (round 2) replaces the old
    // `loopBreakerWindowMs` — a SHORT gap by design ("a few minutes"), so its floor is seconds, not
    // the shared 60s floor every other rateLimit field below uses.
    loopBreakerQuickGapMs: { min: 1_000, max: 3_600_000 },
    loopBreakerBackoffBaseMs: { min: 60_000, max: 86_400_000 },
    loopBreakerBackoffCeilingMs: { min: 60_000, max: 86_400_000 },
  },
  watchers: {
    contextWatchMs: WATCHER_MS_BOUNDS,
    idleWatchMs: WATCHER_MS_BOUNDS,
    rateLimitWatchMs: WATCHER_MS_BOUNDS,
    usagePollMs: WATCHER_MS_BOUNDS,
    wakeMs: WATCHER_MS_BOUNDS,
    schedulerMs: WATCHER_MS_BOUNDS,
    reconcileMs: WATCHER_MS_BOUNDS,
    snapshotMs: WATCHER_MS_BOUNDS,
    crashRecoveryWatchMs: WATCHER_MS_BOUNDS,
    pollMs: WATCHER_MS_BOUNDS,
  },
  timeouts: {
    gitOpMs: { min: 1_000, max: 120_000 },
    gitLocalMs: { min: 1_000, max: 120_000 },
    gitPushMs: { min: 1_000, max: 600_000 },
    provisionMs: { min: 10_000, max: 1_800_000 },
    busyStaleMs: { min: 30_000, max: 1_800_000 },
    /** Agent Runs hard run-timeout: 30s..1h. */
    runMs: { min: 30_000, max: 3_600_000 },
  },
  connections: {
    requestTimeoutMs: { min: 1_000, max: 120_000 },
    rateLimitWindowMs: { min: 1_000, max: 3_600_000 },
  },
  /** Session-usage telemetry sampler cadence: 1m floor (busy-loop guard) .. 1h. */
  usageSampleIntervalMs: { min: 60_000, max: 3_600_000 },
  /** npm-registry update poll: 1h floor (the registry rarely changes) .. 24h (still daily). */
  updateCheckIntervalMs: { min: 3_600_000, max: 86_400_000 },
} as const satisfies Record<string, MsBounds | Record<string, MsBounds>>;

/**
 * Floor of the per-project `orchestration.idleNudgeMinutes` field (`mcp/platform.ts` ›
 * `orchestrationOverride`, `z.number().int().min(IDLE_NUDGE_MINUTES_MIN)`) — the SAME floor
 * `envIdleNudgeMinutes` below clamps the `LOOM_IDLE_NUDGE_MINUTES` daemon-global env override to, so
 * the two can never drift apart (card d74086f5: the env reader used to accept any finite number,
 * including a negative one, while the validator already rejected a negative human-set value). 0 is a
 * real, honored value (disables the watcher); a negative one is nonsensical.
 */
export const IDLE_NUDGE_MINUTES_MIN = 0;

/**
 * Outbound alert webhook (Richer-notifications, external delivery). When set, the daemon POSTs a
 * small JSON payload to `url` on each orchestration event whose `kind` is in `events`, so the human
 * is alerted OUTSIDE the UI (a generic webhook works for Slack/Discord incoming-webhook URLs + any
 * custom endpoint). Best-effort + bounded — never blocks or breaks the orchestration event path.
 *
 * ⚠️ TRUST BOUNDARY (DATA-EXFILTRATION vector): a webhook URL redirects orchestration data off-box,
 * so — exactly like `gateCommand` — this is HUMAN-set ONLY. The agent-facing config validator
 * (`validateAgentProjectConfigOverride`) REJECTS it; only the human REST path accepts it. An agent
 * must never be able to point Loom's event stream at an attacker endpoint.
 */
export interface AlertWebhook {
  /** The endpoint the daemon POSTs to (Slack/Discord incoming-webhook URL or any custom receiver). */
  url: string;
  /** Which orchestration event kinds trigger a POST (e.g. merge_done, merge_rejected, idle_escalated). */
  events: OrchestrationEventKind[];
}

/**
 * Card 1069c8e1 — one durable marker a resume-doc rotation must not silently drop. `token` matches as an
 * EXACT SUBSTRING (see `resume_doc_check`'s own honest-limit note — this proves literal text survived,
 * never that no meaning was lost to rewording). `caseSensitive` defaults to false (a concept token like
 * "LIVE COMMITMENTS" should survive rotation regardless of exact casing); set it true only for a literal
 * that must match verbatim (e.g. a response field name a successor greps for). `note` is free-text
 * context for a human/agent reading the marker list, never consulted by the check itself.
 */
export interface RotationMarker {
  token: string;
  caseSensitive?: boolean;
  note?: string;
}

/**
 * Sweep G3: merge-gate retry policy (promoted from gate-runner.ts's module-load
 * `GATE_RETRY_ENABLED`/`GATE_RETRY_SETTLE_MS` constants, card bcba83a1's env-overridable knob) — whether
 * the merge gate auto-retries ONCE on a transient-kill classification (see `classifyGateFailure` in
 * gate-runner.ts) before reporting a rejection, and the settle delay before that retry. See
 * OrchestrationConfig.gateRetry for the resolution precedence.
 */
export interface GateRetryConfig {
  /** Master on/off for the one-time auto-retry. Default true. */
  enabled: boolean;
  /** Settle delay (ms) before the retry, giving transient memory pressure a chance to clear. Default 5000. */
  settleMs: number;
}

/** Phase-2 orchestration settings. */
export interface OrchestrationConfig {
  /**
   * HUMAN-only outbound alert webhook (see AlertWebhook). Absent by default (no external delivery).
   * Exfil-guarded: accepted on the human config path, REJECTED on the agent-facing path (like
   * gateCommand). Read through resolveConfig by the daemon's alert emitter.
   */
  alertWebhook?: AlertWebhook;
  /**
   * Per-project, HUMAN-only timeout (ms) for an outbound `alertWebhook` POST — pairs with
   * `alertWebhook`. Bounds the best-effort delivery so a hung receiver can't stall the event path.
   * Default 5000. No env layer (per-project + global only). Omitted from the agent-facing validator
   * (human-only, like its paired `alertWebhook`).
   */
  alertWebhookTimeoutMs: number;
  /**
   * Build/test command run in a worker's worktree before a merge (the build/DoD gate).
   * Empty string = no automated gate; at this stage the two-step manager review IS the gate.
   * (#17 will REQUIRE a non-empty gate before autonomy is enabled.)
   * Each top-level `&&`-joined step runs as its OWN process — shell state (cwd, env vars) set by one
   * step does NOT carry over to the next (e.g. `cd web && npm test` runs `npm test` at the repo root,
   * not inside `web/`; use a per-step form like `npm --prefix web test` instead). Setting a command
   * shaped like this via `project_configure` / the REST config PATCH returns a non-blocking `warning`
   * naming the offending step, but it is still accepted and stored as given.
   */
  gateCommand: string;
  /**
   * Per-project, HUMAN-only "merge gate" switch (card e8df2659). "on" (default) = `worker_merge_confirm` /
   * `merge_batch` run `gateCommand` before landing. "off" = they SKIP the gate command entirely and land
   * straight away, recording `skipReason:"gate-disabled"` (never confused with a pass). Only the gate is
   * skipped: union-merge/conflict + dirty-tree refusals, the in-lock squash tip check and finalize still run;
   * a worker's own `run_gate` and the deploy build are unaffected. No env/platform layer. HUMAN-set ONLY,
   * same trust class as `gateCommand` — the agent-facing config validator REJECTS it.
   */
  mergeGate: "on" | "off";
  /**
   * Per-project, HUMAN-only "gate interval" (card 6f13746c), meaningful only while `mergeGate` is "off": the
   * number of branches that may land UNGATED before the next landing runs the real `gateCommand` (a genuine,
   * fail-closed gate; a pass resets the durable per-project counter). Integer 1..{@link MERGE_GATE_INTERVAL_MAX};
   * unset = never gate while off. Cadence: `every` = mergeGate on, `interval` = off + this set, `never` = off +
   * unset ({@link resolveMergeGateCadence}). No env/platform layer. HUMAN-set ONLY, same trust class as
   * `mergeGate` — the agent-facing config validator and the Lead's elevated `project_configure` REJECT it.
   */
  mergeGateInterval?: number;
  /**
   * Card d9332365/3e92e23b: per-project (+ per-repo via `ResolvedRepo`, mirroring `gateCommand`'s own
   * exposure there), HUMAN-only switch for the reserved `Loom-Worker-Branch` / `Loom-Landed-Tip` /
   * `Loom-Worker-Base` / `Loom-Worker-PathSet` trailer paragraph a solo-squash or batch landing appends
   * to the commit message. "on" (default) = today's behavior, byte-identical. "off" = the landing code
   * (sibling cards 9a5d040c/5933734e) omits the trailer paragraph entirely — the Claude-Session strip
   * stays unconditional and is never coupled to this key. Same trust tier as `mergeGate` — the party a
   * provenance/audit-trail toggle governs must never be able to loosen its own governor — so this is on
   * `HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS` (mcp/platform.ts): rejected by the agent-facing validator and
   * the elevated Platform Lead's `project_configure` alike. No env/platform layer.
   */
  commitTrailers: "on" | "off";
  /**
   * Card d9332365/3e92e23b: sibling of {@link commitTrailers}, same resolution/trust shape — HUMAN-only,
   * per-project (+ per-repo via `ResolvedRepo`), default "on". Controls the solo squash's auto-assembled
   * worker-commit-log BODY (`deriveWorkerCommitLogBody`) independently of the trailer paragraph above —
   * the body is prose, not a reserved trailer key (`@decision 8b7b81e0`), and a user may want one without
   * the other. "off" = the sibling card 9a5d040c's landing code omits the worker-commit-log body.
   */
  commitLogBody: "on" | "off";
  /**
   * Card d0d9326f: per-project switch for the AUTOMATIC dist-importer advisory check that fires after an interval-ungated
   * landing touching `packages/daemon/src`. "auto" (default) = today's behaviour, byte-identical. "off" = the daemon never starts
   * one for this project (a manager no longer cancels it by hand after every landing). It is advisory only — never a gate, never
   * the interval counter, never `gateOwed` — so turning it off weakens no safety net a merge relies on; it only drops an
   * after-the-fact test signal. Trust tier: agent validator REJECTS it (omitted from `agentOrchestrationOverride`) but, UNLIKE
   * `mergeGate`/`commitTrailers`, the elevated Platform Lead's `project_configure` may SET it (not on
   * `HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS`, mcp/platform.ts): the spend/safety stakes are those of `ungatedLandingCheckTimeoutMs`.
   * No env/platform layer; Settings → (per project) → Merge gate.
   */
  distImporterAdvisory: "auto" | "off";
  /**
   * Card 78a9ae1c: per-project, HUMAN-only card policies (epic 8b6c750a) — rules selecting cards by Conventional
   * type/scope or explicit card id, each naming requirements from a closed vocabulary. Default `[]`. This card
   * ships schema + selector only; nothing enforces it yet. Same trust tier as `mergeGate`: on
   * `HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS` and omitted from the agent validator, so the agent AND the elevated
   * Lead `project_configure` reject it in both set and unset directions. A corrupt stored value resolves to `[]`
   * here; enforcement callers must use {@link parseCardPolicies} on the raw override to detect it and fail closed.
   */
  cardPolicies: CardPolicy[];
  /**
   * Per-project, HUMAN-only list of repo-relative globs that a TASKLESS worker's landing may not touch. Default `[]`
   * (no guard, byte-identical to before). A taskless worker has no card, so no card policy can match it; when this list
   * is non-empty, `worker_merge_confirm` / `merge_batch` REFUSE a taskless branch whose changed-path set (the branch
   * tip vs its merge-base with the mainline, BOTH sides of a rename) matches any entry, naming the matched paths
   * (bounded) and telling the manager to re-spawn on a card so its policies apply. It is read from the RAW stored
   * override at the top of a confirm and again at the pre-squash re-check, so a human edit takes effect without a
   * restart. Fails CLOSED: an unreadable or over-cap changed-path set (500 paths / 32 KB) or a corrupt stored value
   * refuses the taskless landing rather than guessing. A tasked worker is never affected (card policies govern it).
   * Glob semantics are the repo's one deny-glob matcher (`compilePathGlob`, git/worktrees.ts, over daemon/src/glob-match.ts): `*` stays within one
   * path segment, `**` crosses directories (a `**` segment matches zero or more directories), `?` is one non-`/` character, and a
   * bare leading `*` with no `/` (e.g. `*.lock`) matches at any depth. Paths are repo-relative with forward slashes,
   * so an entry may NOT start with `/` and may not contain `\` or a `..` segment (rejected at write time).
   * Matching is CASE-INSENSITIVE on every platform (a deliberate difference from deny-globs, whose matching is
   * case-sensitive): over-matching only refuses more, while under-matching on a case-insensitive host filesystem
   * (win32/macOS) would let `DOCS/x` slip past a `docs/**` guard. Same trust tier as `mergeGate`: on
   * `HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS` and omitted from the agent validator, so the agent AND the elevated Lead
   * `project_configure` reject it in both set and unset directions. A corrupt stored value resolves to `[]` here;
   * enforcement callers must use {@link parseTasklessGuardedPaths} on the raw override to detect it and fail closed.
   *
   * @decision a880c391 — never read this via resolveConfig at an enforcement site (a corrupt value must refuse, not degrade to no guard).
   */
  tasklessGuardedPaths: string[];
  /**
   * THE CANONICAL DOC for this field (card bd9a483b) — every other mention (mcp/platform.ts's schema,
   * the `worker_merge_confirm`/`merge_batch` tool descriptions, `sessions/service.ts`'s
   * `runUngatedLandingCheck`) points HERE rather than restating the mechanics; update this comment, not
   * those.
   *
   * A safety-net check, meaningful only on a genuinely interval-SKIPPED landing (`skipReason:
   * "gate-interval"` — never `"gate-disabled"`, and never when `mergeGate` is "on"): a command run
   * INSTEAD of the full `gateCommand`, right before that landing's squash. It runs on the SAME worktree
   * tree `confirmWorkerMerge` always builds whenever a repo has a `gateCommand` at all (decision c0aeb5b2
   * in `sessions/service.ts`): branch ∪ main-at-confirm, union-merged in BEFORE the interval-skip
   * decision is even made — so main IS merged in by the time this check runs, exactly as it would be for
   * a real gated landing. Runs BEFORE the repo lock is ever taken (admitted through the semaphore like an
   * ordinary worker self-check, so no repo lock is held while it queues/runs); its own basis (a worktree
   * stamp) is then RE-VERIFIED in-lock right before the squash via `verifyReviewedTipChain` (card
   * bbccf470) — the same reviewed-tip walk `worker_merge_confirm` already uses, which accepts a
   * fast-forward or a clean merge-of-main between the check's read and the held stamp (Loom's own re-union
   * of a busier main moving on is NOT staleness) and rejects anything else (a genuine new commit — e.g.
   * the worker's own — IS staleness). A RED, or a genuinely stale worktree, refuses the landing (never
   * cached: `ungated_landing_check_failed`/`ungated_landing_check_stale`) WITHOUT counting as a gated
   * pass — the merge-gate interval counter and `gateOwed` are completely untouched by this field either
   * way; it is a bolt-on safety net on top of the interval, never a substitute gate, and its verdict is
   * accepted as covering a landing onto a newer main by policy (an ungated landing is never gated against
   * main's content either way). A queued OR a running cancel (`gate_cancel`) settles as `cancelled`, also
   * never cached and never a red — see `isWorkerSelfCheckGate`'s own doc for why neither a worker's own
   * `gate_cancel` nor `worker_stop` can ever reach a running check this way. Empty string (default) = no
   * check, byte-identical to today. Setting this on a repo with NO `gateCommand` configured is accepted
   * but inert — the check is nested inside the same `if (gate)` block the union-merge runs in, so with no
   * `gateCommand` there is no interval to skip and this never executes; the validator does not refuse
   * this combination (the field is valid on its own) — only the web UI (Settings.tsx, Projects.tsx) warns
   * about it, as a non-blocking hint.
   *
   * PER-REPO RESOLUTION mirrors `gateCommand` EXACTLY (`resolveRepoByKey`/`ResolvedRepo`,
   * `projects/resolve-repo.ts`): this project-level field applies ONLY to the PRIMARY repo; a registered
   * repo (`RepoRegistryEntry.ungatedLandingCheckCommand`) carries its OWN optional field and never falls
   * back to this one — a secondary repo with no value of its own runs no check at all.
   *
   * Same split-steps grammar as `gateCommand` (top-level `&&` joins); same trust class — HUMAN-only,
   * host-RCE, omitted from the agent-facing config validator exactly like `gateCommand`/`deployCommand`
   * (see `agentOrchestrationOverride` in mcp/platform.ts), and non-clearable by the elevated Platform
   * Lead (`NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS`) exactly like `gateCommand` — but, UNLIKE
   * `mergeGate`/`mergeGateInterval`, this field does NOT change cadence/counter semantics, so the Lead
   * MAY set it (not on `HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS`).
   *
   * Runs admitted through the SAME `GateSemaphore`/`maxConcurrentGates` budget a real gate uses, tagged
   * `GateDescriptor.landingCheckOnly:true` (`gateType:"worker"`, never `"merge"`) so it is never mistaken
   * for a real merge-gate pass/fail by `gate_queue`/`gate_history`/`countGateEvents`/the Gates page.
   * Generic and project-agnostic by design — Loom's OWN configured value lives in Loom's own project
   * config + `CLAUDE.md`, never in a shipped skill or doc.
   */
  ungatedLandingCheckCommand: string;
  /**
   * Per-project, HUMAN-only timeout (ms) for an `ungatedLandingCheckCommand` run — pairs with it, same
   * trust/omission posture. Default 600000 (10 minutes); bounds in `ORCHESTRATION_TIMEOUT_MS_BOUNDS`.
   */
  ungatedLandingCheckTimeoutMs: number;
  /**
   * Tracked files a REVIEW worktree of the PRIMARY repo is cut without (gitignore-style, anchored:
   * `reviewWorktreeExcludeProblem`). [] (default) = the full tree, as every other worktree always is. A
   * registered repo carries its own `RepoRegistryEntry.reviewWorktreeExclude` and never inherits this one.
   * HUMAN and elevated Lead only: a pattern can hide a file from the reviewer.
   */
  reviewWorktreeExclude: string[];
  /**
   * Opt-in "current plan" file: a repo-relative path in the PRIMARY repo whose fresh content is injected
   * at session-START boundaries only (worker kickoff/recycle/unpark/resume/wake; manager kickoff/recycle),
   * read from the canonical checkout's WORKING TREE at send time. "" (default) = byte-identical to today.
   * Capped at {@link KICKOFF_PLAN_MAX_CHARS}; sits after the brief and before the memory digest.
   * Agents can never set it (the path is read into a prompt): `agentOrchestrationOverride` rejects it, the
   * human REST PATCH and the elevated Lead's `project_configure` accept it. Read-time confinement lives in
   * `sessions/current-plan.ts`; a refusal injects a one-line note and never blocks a spawn.
   */
  kickoffPlanFile: string;
  /**
   * Opt-in trigger checklists: when a worker report DELIVERED to a manager matches an entry's `pattern`, that SAME
   * delivery carries the project's playbook (`file`, repo-relative, read from the PRIMARY checkout's working tree through
   * the same confined reader as {@link kickoffPlanFile}; the `section` heading's body, default `Entscheidung`, else the
   * whole file; capped at `TRIGGER_CHECKLIST_LIMITS.blockMaxChars`) fenced as `[loom:trigger-checklist …]`, and asks the
   * manager for one `checklist_answer` call naming every `requiredFields` entry. `gate` "soft" (default) only warns/nudges;
   * "hard" refuses `worker_message`/`worker_redirect` to that worker until answered. `pattern` is the restricted,
   * linear-time dialect of `triggerPattern.ts` (always case-insensitive; never run through `RegExp`) matched against the
   * report's summary + needs. `[]` (default) = byte-identical to today.
   * Same trust class as {@link kickoffPlanFile}: HUMAN REST/Settings UI and the elevated Platform Lead's
   * `project_configure` set it; the agent-facing validator REJECTS it (a path read INTO a prompt, plus a gate that can
   * refuse a manager's own tool). Structure/caps: {@link parseTriggerChecklists}; a corrupt stored value resolves to `[]`.
   */
  triggerChecklists: TriggerChecklist[];
  /**
   * Per-project, HUMAN-only timeout (ms) for a `gateCommand` run — pairs with `gateCommand`. Caps how
   * long the build/DoD gate may run before it's killed. Default 600000 (raised from 120000 by card
   * bc74fcaf: the old default sat below a real quiet/warm suite's own measured runtime on more than one
   * project — see that card for the measured figures behind the new number). No env layer (per-project +
   * global only). Omitted from the agent-facing validator (human-only, like its paired `gateCommand`).
   */
  gateCommandTimeoutMs: number;
  /**
   * Scoped per-project DEPLOY command (design [[Scoped Per-Project Deploy — Design]], 13235b62): a
   * manager's OWN-project outward-exec primitive — mirrors `gateCommand` exactly. Run in the project's
   * `repoPath` cwd via the `deploy` manager tool; can be `git push` (triggers external CI), a deploy
   * script, or a webhook curl — the command itself IS the deploy. Empty string (default) = no deploy
   * configured, so the tool refuses ("ships inert"). HUMAN-only to set (host-RCE-capable exactly like
   * `gateCommand` — see the agent-facing validator note on `agentOrchestrationOverride` in
   * mcp/platform.ts); its presence on a project's config IS the owner's opt-in-once trust decision — no
   * separate per-deploy confirm.
   */
  deployCommand: string;
  /**
   * Per-project, HUMAN-only timeout (ms) for a `deployCommand` run — pairs with `deployCommand`, same
   * bounds/semantics as `gateCommandTimeoutMs`. Default 120000. No env layer (per-project + global
   * only). Omitted from the agent-facing validator (human-only, like its paired `deployCommand`).
   */
  deployCommandTimeoutMs: number;
  /**
   * Safety rail (§17a): hard cap on concurrently-LIVE workers per manager, gating worker_spawn.
   * At the cap the manager's next spawn is refused; in-flight workers keep running. Default 3.
   */
  maxConcurrentWorkers: number;
  /**
   * Safety rail (§19a hardening): hard cap on concurrently-LIVE manager sessions the cron Scheduler
   * ITSELF has spawned — counted via `Db.countLiveScheduledManagers` (`Session.scheduledSpawn`), NOT
   * the daemon-wide live-manager count. maxConcurrentWorkers caps workers PER manager; this caps the
   * Scheduler's OWN concurrent manager spawns, so a burst of simultaneously-due schedules can't launch
   * an unbounded fleet in one tick. At the cap the Scheduler defers the remaining due schedules to the
   * next tick (next_fire_at untouched; the deferral is recorded on the schedule row + a
   * `schedule_fire_deferred` event — see Schedule.lastDeferredAt). Default 3.
   * @decision 53edd8d5 — scoped to scheduler-spawned managers only; never fold this into the standing
   * human/Lead-spawned fleet's cap — a large standing fleet can never starve or block a schedule.
   * @decision 52ab5d45 — daemon-global only; a per-project override of this field is accepted for
   * backward compat but never reaches the Scheduler, and must not be removed on the strength of that.
   */
  maxConcurrentManagers: number;
  /**
   * Sweep G2 (mirrors maxConcurrentManagers/card 52ab5d45 exactly): daemon-GLOBAL fleet-wide cap on
   * concurrently-LIVE, SCHEDULER-SPAWNED auditor sessions (the dev Platform Auditor + the end-user
   * Workspace Auditor — `Db.countLiveAuditors`), a SEPARATE small budget from `maxConcurrentManagers` so
   * a fired auditor never consumes a manager slot and is never blocked by a full manager cap (and vice
   * versa; see `orchestration/scheduler.ts`'s AUDITOR BUDGET doc). Unlike `maxConcurrentManagers`, this
   * field never had a per-project predecessor, so the per-project schema does not accept it at all (like
   * `schedulerEnabled`/`maxConcurrentGates`) — the value that reaches the Scheduler comes only from the
   * daemon-global `PlatformConfigOverride.maxConcurrentAuditors`. Boot-bound like maxConcurrentManagers:
   * the Scheduler is constructed ONCE at boot (index.ts) and never re-reads this afterward, so a change
   * here needs a daemon restart to take effect. Default 2 (ZERO behavior change from today's
   * DEFAULT_MAX_CONCURRENT_AUDITORS constant in scheduler.ts).
   */
  maxConcurrentAuditors: number;
  /**
   * Host-load guard (card 301d8c01): hard cap on concurrently-RUNNING daemon-EXECUTED heavy gate runs
   * (the merge-confirm gate + the scoped-deploy gate — both spawn a human-set build/test command via
   * `runGateSequential`), across EVERY project on this daemon. A gate that can't acquire a slot QUEUES
   * (awaits) rather than being rejected. Daemon-GLOBAL, like `schedulerEnabled` — NOT a per-project
   * setting (there is no per-project equivalent; ProjectConfigOverride.orchestration deliberately omits
   * it), since host resource contention is a whole-daemon concern, not a per-project one. Default 1
   * (serialize daemon-run heavy gates) — set via the daemon-global PlatformConfigOverride, not a
   * project's own config.
   */
  maxConcurrentGates: number;
  /**
   * Sweep G3: merge-gate retry policy (see GateRetryConfig) — promoted from gate-runner.ts's module-load
   * `GATE_RETRY_ENABLED`/`GATE_RETRY_SETTLE_MS` constants to a LIVE-resolvable daemon-global config, so a
   * change takes effect on the very next gate retry with no daemon restart (mirrors `maxConcurrentGates`
   * immediately above — re-read fresh at the SAME confirmWorkerMerge call site; see gate-semaphore.ts's
   * own "cap read fresh per call" doc for the pattern this copies). Daemon-GLOBAL like maxConcurrentGates
   * — NOT a per-project setting (ProjectConfigOverride.orchestration deliberately omits it); the value
   * comes only from the daemon-global PlatformConfigOverride.gateRetry ?? the LOOM_GATE_RETRY_* env vars
   * (kept as a lower-priority CI/ops escape hatch, mirroring the watchers.*Ms precedent) ?? these
   * defaults (enabled:true, settleMs:5000 — zero behavior change from the old constants).
   */
  gateRetry: GateRetryConfig;
  /**
   * Pillar-B trigger gate (§19b): when false (default), the daemon does NOT start the cron
   * Scheduler, so no schedule auto-fires. Opt-in per the autonomy ladder — a daemon shouldn't
   * auto-spawn managers until explicitly switched on. The daemon reads the platform-default value
   * (this is a daemon-wide service, not per-project); env override: LOOM_SCHEDULER_ENABLED=1.
   */
  schedulerEnabled: boolean;
  /**
   * Manager context-recycle threshold: the fraction of a manager's MODEL context window
   * (`contextWindowForModel`, so it scales with the model — 1M for Opus/Sonnet 4.x, 200k otherwise)
   * at which the daemon's ContextWatcher nudges the manager to hand off to a fresh successor (run
   * /loom-session-end, write a continuation prompt, call recycle_me). Agent-confirmed — the watcher only
   * prompts; the manager performs the handoff. Default 0.80; 0 disables. Env: LOOM_RECYCLE_CONTEXT_RATIO.
   */
  recycleAtContextRatio: number;
  /**
   * EMERGENCY context-recycle floor (card 9f279c7b, Trigger A) — a SECOND, harder threshold above
   * `recycleAtContextRatio`. Where the ordinary ratio above only ever QUEUES a nudge (busy-gated,
   * `enqueueStdin` — it lands at the manager's next turn boundary, which is exactly the mechanism that
   * can't reach a manager stuck mid-turn), crossing THIS floor makes ContextWatcher BYPASS that queue and
   * interrupt the manager's current turn directly (`SessionService.redirectManagerForEmergencyRecycle`,
   * the same Esc-interrupt primitive `worker_redirect` already uses — no second interrupt mechanism).
   * Default 0.90; 0 disables. VALIDATED at resolve time to never sit below `recycleAtContextRatio` when
   * both are active (an emergency floor under the ordinary one is incoherent) — see resolveConfig's own
   * clamp. No env layer (unlike `recycleAtContextRatio`'s `LOOM_RECYCLE_CONTEXT_RATIO`): this is a
   * per-project safety knob, not something an operator needs to force daemon-wide.
   */
  emergencyRecycleAtContextRatio: number;
  /**
   * WORKER context-warning floor (card dacc6d9e, part B of epic 8c7dfc65) — the worker-scoped analogue of
   * `recycleAtContextRatio`; pushes an informational `[loom:worker-context-high]` notice to the OWNING
   * MANAGER once a worker's occupancy crosses this ratio of its MODEL window. Default 0.60; 0 disables.
   * @decision dacc6d9e — fires at most once ever per worker session id, no per-turn re-arm key. Card
   *   17576ca3 (part D, parked pending this card) PLANS to read this same key for its own dispatch-time
   *   guard — not yet wired; never rename this key without checking that card first.
   */
  workerContextWarnRatio: number;
  /**
   * WORKER context-INTERRUPT floor (card dacc6d9e) — the worker-scoped analogue of
   * `emergencyRecycleAtContextRatio`; Esc-interrupts a BUSY worker directly once its occupancy crosses
   * this ratio. Default 0.85; 0 disables. VALIDATED at resolve time to never sit below
   * `workerContextWarnRatio` when both are active (mirrors the manager pair's own clamp).
   * @decision dacc6d9e — refuses (no event, retries next tick) while idle, rate-limited, gate-in-flight,
   *   or the reading isn't fresh this turn; fires at most once ever per worker session id otherwise.
   */
  workerContextInterruptRatio: number;
  /**
   * Context-recycle re-nudge cadence: minutes between successive ContextWatcher recycle nudges to a
   * manager that's over `recycleAtContextRatio` but hasn't handed off yet. The context analogue of the
   * idle watchdog's `idleNudgeMinutes` — a fired nudge isn't repeated for another full window. The whole
   * watcher is still gated by `recycleAtContextRatio` (0 there disables it); this only paces re-nudging.
   * Default 20.
   */
  recycleNudgeIntervalMinutes: number;
  /**
   * Context-recycle escalation cap: after this many CONSECUTIVE context-recycle nudges go unanswered (the
   * manager never recycles), the ContextWatcher escalates to the human (a `context_escalated` event the
   * web attention surface alerts on) instead of nudging into the void. The context analogue of the idle
   * watchdog's `maxUnansweredNudges`. Default 3.
   */
  maxUnansweredRecycleNudges: number;
  /**
   * Manager BLIND-TURN advisory (ContextWatcher, card fdf1291f): minutes a LIVE manager may sit `busy`
   * in a SINGLE uninterrupted turn — no Stop, so `ctxInputTokens`/`ctxUpdatedAt` never refresh and
   * `recycleAtContextRatio` can't see it climbing — before the watcher surfaces it as an informational
   * heads-up (a `context_blind_turn` event; no queued nudge is attempted, since the busy-gated stdin
   * queue is exactly the mechanism that can't reach a manager stuck mid-turn). Structural twin of
   * `stuckWorkerMinutes` (BusyWorkerWatcher's identical `busy` + `lastActivity`-staleness signal, applied
   * there to workers) — reused here for managers because a manager mid-turn freezes `lastActivity` the
   * same way a worker's does (`setBusy` only re-stamps it at turn edges). Default 30 — well under the
   * ~65-minute blind window the incident that filed this card observed, so an operator gets a chance to
   * notice before real context risk accrues. 0 disables the watcher entirely.
   */
  managerBlindTurnMinutes: number;
  /**
   * Turn-count recycle FALLBACK for a manager/platform lead whose harness reports `contextTelemetry:false`
   * (codex today — no hooks, so `ctxInputTokens` is never measured and the ratio-based nudge above can
   * never fire). ContextWatcher sends the SAME ordinary recycle nudge once that session's completed-turn
   * counter (`turnSeq`) reaches this many turns. Never consulted for a harness WITH telemetry (claude) —
   * its behaviour is unchanged. Still gated by `recycleAtContextRatio` (0 there disables recycle nudging
   * for the project, this fallback included) and paced by `recycleNudgeIntervalMinutes` /
   * `maxUnansweredRecycleNudges`. Default 150 — a CONSERVATIVE guess, NOT derived from measured
   * turns-to-80% data (the local claude corpus can't supply it: most rows carry no model, so the window
   * is mis-sized); tune per project. 0 disables the fallback.
   */
  recycleAtTurnsNoTelemetry: number;
  /**
   * Asleep-at-the-Wheel idle-manager watchdog. Minutes a LIVE manager may sit idle (busy=false, no live
   * workers, not snoozed/suppressed) before the watcher nudges it once. Default 45; 0 disables the
   * watcher entirely. Env LOOM_IDLE_NUDGE_MINUTES sets the platform default here (a per-project
   * override still wins). Sibling of recycleAtContextRatio.
   */
  idleNudgeMinutes: number;
  /**
   * Idle watchdog escalation cap: after this many CONSECUTIVE unanswered idle nudges (no idle_report
   * and no new orchestration activity) the watcher backs off and escalates to the human (policy →
   * suppressed) instead of nudging into the void. Default 2.
   */
  maxUnansweredNudges: number;
  /**
   * Idle watchdog snooze fallback: minutes to snooze when a manager reports `waiting` WITHOUT an
   * explicit `minutes`. Default 30: a conservative re-check interval — the manager can always pass
   * explicit `minutes` for a longer wait. Read by `service.ts` when a manager reports `waiting`.
   */
  idleDefaultSnoozeMinutes: number;
  /**
   * Idle-WORKER coverage (board card b9d479b0): minutes a LIVE worker may sit idle (`busy=false`) with
   * its task still unreported before IdleWatcher RE-nudges its manager (reusing the same reconciled
   * notifyManagerOfIdleWorker nudge the worker's own busy→false edge already fires once). Closes the
   * two-path asymmetry where an idle, unreported worker was watched by NOBODY — BusyWorkerWatcher only
   * covers `busy=true` workers, and a manager whose only live worker was idle used to be silently skipped
   * by the idle-manager predicate too. Sibling of `idleNudgeMinutes`; default 45 (same default); 0 disables.
   */
  idleWorkerMinutes: number;
  /**
   * Stale-owner-Request watchdog (card 99d41588): minutes a `question_ask` Request may sit `pending`
   * before `idle-watcher.ts`'s `tickStaleRequests` escalates it (a `request_escalated` event — the
   * human-facing signal the web attention surface + attention-push/event-trigger fan-out already give
   * `idle_escalated` its readers from). Keyed on the REQUEST's own `created_at`, deliberately independent
   * of any asking session's idle/suppression state — see `request_escalated`'s own doc in
   * `shared/src/types.ts` for why this must NOT be folded into `idleNudgeMinutes`/`maxUnansweredNudges`
   * (a manager correctly suppressed on cb56cf80/8e87f3b5's own-Request carve-out never accrues an
   * idle-nudge strike, so that clock alone can never reach this one). Default 1440 (24h) — long enough
   * that a Request pending for a normal review cycle never fires, short enough to close the gap the card
   * measured (owner Requests sitting 10+ days with zero signal). 0 disables the watcher entirely.
   */
  staleRequestMinutes: number;
  /**
   * Per-project, per-agent-lineage rate limit on `question_ask`'s `type:"notice"` kind (card 59fa6403):
   * the max number of notices one agent lineage (manager or Platform Lead) may file within a rolling
   * hour before `buildQuestionAsk` REFUSES loudly (naming the limit) rather than silently dropping the
   * ask. Default 6 (owner ruling). 0 means "never allowed"; there is no "unlimited" sentinel.
   *
   * @decision b13df292 — HUMAN-only even on the ELEVATED Platform Lead's `project_configure` (listed in
   * `HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS`, `mcp/platform.ts`) — NOT the Lead-settable gateCommand/
   * alertWebhook trust tier.
   */
  maxNoticesPerHour: number;
  /**
   * Per-attachment byte cap on a `question_ask` `attachments` entry (card 432765ab) — enforced on bytes
   * ACTUALLY COPIED into the store, never on a pre-copy `stat` (TOCTOU: the source could grow between a
   * stat and a copy). Default 25MB.
   *
   * @decision 432765ab — HUMAN-only even on the ELEVATED Platform Lead's `project_configure` (listed in
   * `HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS`, `mcp/platform.ts`), same reasoning as `maxNoticesPerHour`
   * above: the party this caps (the asker) must never be able to raise its own ceiling.
   */
  attachmentMaxBytes: number;
  /**
   * Per-request cap on the NUMBER of `question_ask` `attachments` entries (card 432765ab). 0 is honored
   * as a real value ("no attachments allowed"); there is no "unlimited" sentinel. Default 10.
   * @decision 432765ab — same HUMAN-only-even-for-the-Lead posture as `attachmentMaxBytes` above.
   */
  attachmentMaxCount: number;
  /**
   * Busy-worker LONG-TURN advisory: minutes a LIVE worker may sit `busy` in a SINGLE uninterrupted turn
   * (no turn boundary → `lastActivity` not advancing, since `setBusy` re-stamps it on every turn edge)
   * before the BusyWorkerWatcher surfaces it to the OWNING MANAGER as an informational heads-up (a
   * `worker_stuck` event + a busy-gated nudge — re-nudge or recycle if genuinely warranted; never a
   * hard kill). Sibling of `idleNudgeMinutes`, but for long-running workers rather than idle managers.
   * Default 60; 0 disables the watcher entirely. Deliberately a SOFT advisory, not a hang detector: a
   * worker mid-gate (build/test streaming output) and a genuinely hung worker look identical on this
   * signal alone — `lastActivity` only advances at turn edges, and a live-repainting TUI can't be told
   * apart from a hang by pty output either (PtyHost's own `healIfStuck` already clears `busy` once pty
   * output goes stale ≥5min, so `busy` staying true for the full window already implies recent output —
   * a dual pty-output gate would be unreachable dead code). Raise this per project if your builds
   * routinely run longer than 60 minutes.
   */
  stuckWorkerMinutes: number;
  /**
   * Crash-recovery watchdog (CrashRecoveryWatcher): the bounded cap on AUTO-RESUME attempts for a
   * resumable session whose pty died UNEXPECTEDLY while the daemon stayed healthy (a single pty death
   * NOT caused by pty.stop and NOT a whole-daemon restart — see the `session_died` event). After this
   * many re-deaths in one crash-loop episode the watchdog STOPS resuming and escalates loudly on Mission
   * Control instead of looping (the load-bearing crash-loop-safety property). A stable, still-live resume
   * resets the counter. Serves as BOTH the enable flag and the cap: 0 disables the watcher for the
   * project; default 3. Sibling of `stuckWorkerMinutes` — both are per-project orchestration leashes.
   */
  crashRecoveryMaxAttempts: number;
  /**
   * The BASENAME of this project's manager resume doc, resolved against the project's `vaultPath`
   * (via `resolveResumeDocPath`, `daemon/sessions/resume-doc-notes.ts`) into the ABSOLUTE path
   * injected into every manager's "Where things live" spawn/recycle block AND checked by
   * `ResumeDocWatcher`. Default `"Orchestrator Log.md"` (Loom's own convention) preserves today's
   * behavior for every project that doesn't override it. A project whose real doc uses a different
   * filename (e.g. a translated/renamed title) sets this so the daemon-injected path is actually
   * authoritative, instead of a hand-written "Resume doc:" prompt line drifting from the real file
   * on disk.
   * Benign string (no host-launch/exfil capability) — stays on the agent-facing config path, but is
   * validated there as a STRICT BARE FILENAME (no path separators, no `..`) precisely because it's a
   * PATH COMPONENT the daemon then vouches for as authoritative in a TRUSTED prompt block; an
   * unvalidated value could otherwise be used to make a cold successor Read+trust an arbitrary host
   * file as its handoff state. See the validator in `daemon/mcp/platform.ts` and the defense-in-depth
   * vault-containment check in `resolveResumeDocPath`.
   *
   * @decision c1f2f095 — resolved into ONE absolute path server-side and shared by every consumer,
   * so no site can ever derive a different answer than another.
   */
  resumeDocFilename: string;
  /**
   * Card 1069c8e1 — this seat's PROTECTED-MARKER SET for `resume_doc_check`: durable tokens a rotation of
   * THIS resume doc must not silently drop. PER-SEAT DATA, never baked into the daemon (same pattern as
   * `resumeDocFilename` and, outside config, a project's own "Commit scopes"/vault-taxonomy conventions) —
   * an empty array (the default) means this seat has not yet been protected; `resume_doc_check` reports
   * that as `configured:false`, distinct from `ok:true`, so an unconfigured seat can never read as
   * "checked and passed." Benign (no host-exec/exfil capability) — stays on the agent-facing config path
   * like `resumeDocFilename`, but see `mergeConfigOverride`'s `additiveOnlyRotationGuard`: on every
   * AGENT-facing config-write path this field only ever GROWS (an agent patch can add a new marker but
   * can never remove an existing one) — only the human-equivalent Platform Lead `project_configure` path
   * and the human REST PATCH can shrink it. See that function's own doc for why. The REST half is what the
   * web UI's Settings › Resume Doc Rotation panel drives (card 2830748c) — that panel is the owner's actual
   * route to shrinking/clearing this list, not a hand-rolled PATCH.
   */
  rotationMarkers: RotationMarker[];
  /**
   * Card 1069c8e1 — the markdown HEADING (matched case-insensitively, as a real heading line — not a
   * prose mention) that opens this seat's protected NUMBERED-LIST section (mirrors
   * `rotation-gate.mjs`'s "LIVE COMMITMENTS" section for the Loom Orchestrator). Empty string (the
   * default) disables the floor check entirely for this seat — not every seat protects a numbered list,
   * only a marker-presence check applies then. The section's END boundary is anchored STRUCTURALLY by
   * markdown heading DEPTH (the next heading at the same level or shallower), never by a heading's name —
   * see `rotation-check.ts`'s own doc for why (card `a681aed5`'s fail-open regression is what a
   * name-anchor produces).
   */
  rotationLiveCommitmentsHeading: string;
  /**
   * Card 1069c8e1 — the FLOOR (never an exact count — see card `34a6f07e`'s equality-bug regression) on
   * how many `/^\d+\. /` numbered items must survive inside `rotationLiveCommitmentsHeading`'s section.
   * Meaningless (never checked) while `rotationLiveCommitmentsHeading` is empty. Default 0. Like
   * `rotationMarkers`, this only ever RISES on an agent-facing config-write path (see
   * `mergeConfigOverride`'s `additiveOnlyRotationGuard`) — an agent patch can raise the floor but never
   * lower it; only the human-equivalent Platform Lead / REST path can lower it — in the UI, Settings ›
   * Resume Doc Rotation (card 2830748c).
   */
  rotationLiveCommitmentsFloor: number;
  /**
   * Card eba7a6f7 — an OPTIONAL explicit machine marker (e.g. `<!-- loom:live-commitments -->`) that,
   * when non-empty, REPLACES heading-TEXT search as how `rotationLiveCommitmentsHeading`'s section start
   * is located — `findHeadingLine` otherwise matches the first heading CONTAINING that heading text, so
   * an earlier heading that merely CITES it can silently win over the real section. Place the marker on
   * its own line immediately above the section heading, or inline on the heading line itself. Empty (the
   * default) disables marker-anchored mode, leaving heading-text search as the sole locator —
   * byte-identical to every seat predating this field. Once configured there is NO silent fallback to
   * heading-text search when the marker is absent from a given text — see `rotation-check.ts`'s own doc
   * for the full mechanics, the active/rules union, and the loud (never silent-first-match) handling of a
   * marker that occurs more than once. Guarded the SAME grow-only-from-empty way as
   * `rotationLiveCommitmentsHeading` by `mergeConfigOverride`'s `additiveOnlyRotationGuard`.
   */
  rotationLiveCommitmentsMarker: string;
}

/**
 * Daemon-global automatic-backup settings. NOT per-project — the SQLite DB is one file the whole
 * daemon shares, so the daemon reads these off the platform default (like `schedulerEnabled`), not a
 * per-project override. The auto-backup service snapshots `loom.db` on boot, on this interval, and
 * before a self-host restart, rotating the newest `keep`.
 */
export interface BackupConfig {
  /** Minutes between periodic auto-snapshots. 0 disables ONLY the periodic ticker (boot/pre-restart
   *  snapshots still fire while `enabled`). Default 60. Env: LOOM_BACKUP_INTERVAL_MINUTES. */
  intervalMinutes: number;
  /** How many newest auto snapshots to retain in backups/auto/ (older pruned by mtime). Default 48. */
  keep: number;
  /** Master switch. false disables ALL auto backups (boot + periodic + pre-restart). Default true. */
  enabled: boolean;
}

/**
 * Daemon-global rate-limit handling numbers (used by usage-limit/usage-awareness). DAEMON-GLOBAL —
 * not per-project; the daemon reads these off the resolved `platform` grouping (the daemon supplies
 * the global override from its SQLite store; `shared` stays browser-pure). HUMAN-only.
 */
export interface RateLimitConfig {
  /** Backoff (ms) applied when a rate limit is hit with no parseable reset time. Default 18000000 (5h). */
  defaultBackoffMs: number;
  /** Slack (ms) added past a parsed reset time before resuming, so we don't wake a hair early. Default 10000. */
  resetBufferMs: number;
  /** Max wait (ms) we'll schedule a resume for when a reset time WAS parsed. Default 1800000 (30m). */
  deadlineAfterResetMs: number;
  /** Max wait (ms) we'll schedule a resume for when NO reset time was parsed. Default 21600000 (6h). */
  deadlineNoResetMs: number;
  /** How recent (ms) a rate-limit signal must be to still count as active. Default 21600000 (6h). */
  recencyWindowMs: number;
  /**
   * Utilization (0–100 scale, matching UsageWindow.utilization) at/above which a plan-usage window
   * counts as EXHAUSTED for the no-hook-reset resume fallback (usage-limit.ts's
   * resumeResetFromUsageStatus). Default 95.
   */
  exhaustedThresholdPct: number;
  /** Card dfef375f (the loop breaker): CONSECUTIVE "quick" re-caps (within `loopBreakerQuickGapMs` of
   *  the session's own last resume) before the episode bails outright. Default 3 (a plain count, no
   *  unit). Round 2 (see usage-limit.ts's stepLoopBreaker doc): no escalation ladder to climb first —
   *  each consecutive quick re-cap short of this count trips an escalating backoff instead. */
  loopBreakerMaxRecaps: number;
  /** How soon (ms) after a resume a cap counts as "quick" (the signature of a resume that landed back
   *  in a still-capped account) — round 2's replacement for the old cap-to-cap `loopBreakerWindowMs`.
   *  Default 180000 (3m). */
  loopBreakerQuickGapMs: number;
  /** First escalated backoff (ms) once the breaker trips; doubles on each further consecutive quick
   *  re-cap up to the ceiling. Default 1800000 (30m). Clamped to never exceed
   *  `loopBreakerBackoffCeilingMs` at resolve time (resolvePlatform) — a base above the ceiling is
   *  nonsensical even though `stepLoopBreaker`'s own `Math.min` already tolerates it silently. */
  loopBreakerBackoffBaseMs: number;
  /**
   * Backoff ceiling (ms) — caps how large the escalating `loopBreakerBackoffBaseMs` doubling can grow.
   * Default 14400000 (4h). Card dfef375f round 3 item 5: this does NOT itself trigger a bail — reaching
   * the ceiling only means the NEXT escalated backoff is clamped to this value, same as any step before
   * it. The bail is COUNT-based (`loopBreakerMaxRecaps`, a plain count of CONSECUTIVE quick re-caps —
   * see `stepLoopBreaker`'s own doc in usage-limit.ts), entirely independent of whether backoff has
   * reached this ceiling; a prior version of this doc wrongly described a ceiling-triggered bail.
   */
  loopBreakerBackoffCeilingMs: number;
}

/**
 * Daemon-global watcher/ticker cadences (ms). DAEMON-GLOBAL — read off the resolved `platform`
 * grouping at boot (these are boot-bound: a change needs a daemon restart). Each cadence has a
 * matching `LOOM_*_INTERVAL_MS` env override, read in the resolver beneath the global override and
 * FLOOR-CLAMPED to the §bounds watcher floor (5000ms) so a stray `…=0` can't busy-loop the daemon.
 */
export interface WatcherConfig {
  /** ContextWatcher tick (LOOM_CONTEXT_WATCH_INTERVAL_MS). Default 60000. */
  contextWatchMs: number;
  /** IdleWatcher tick (LOOM_IDLE_WATCH_INTERVAL_MS). Default 60000. */
  idleWatchMs: number;
  /** RateLimitWatcher tick (LOOM_RATE_LIMIT_WATCH_INTERVAL_MS). Default 60000. */
  rateLimitWatchMs: number;
  /** UsageStatusPoller cadence (LOOM_USAGE_POLL_INTERVAL_MS). Default 60000. */
  usagePollMs: number;
  /** Wake/scheduler-due tick (LOOM_WAKE_INTERVAL_MS). Default 60000. */
  wakeMs: number;
  /** Cron Scheduler tick (LOOM_SCHEDULER_INTERVAL_MS). Default 60000. */
  schedulerMs: number;
  /** Boot-reconcile cadence (LOOM_RECONCILE_INTERVAL_MS). Default 10000. */
  reconcileMs: number;
  /**
   * Periodic transcript-snapshot tick (LOOM_SNAPSHOT_INTERVAL_MS). Default 420000 (7m). A low-frequency
   * backstop that snapshots every LIVE session's engine transcript, closing the hard-crash-no-signal gap
   * the graceful SIGINT/SIGTERM hook can't cover (kill-9/power-loss fires no signal; a long-lived session
   * has no snapshot until it exits). Cheap — snapshotTranscript is mtime-guarded → a no-op when unchanged.
   */
  snapshotMs: number;
  /**
   * CrashRecoveryWatcher tick (LOOM_CRASH_RECOVERY_WATCH_INTERVAL_MS). Default 60000. Cadence at which
   * the watchdog scans for resumable sessions that died unexpectedly (daemon healthy) and bounded-resumes
   * them; per-project enable + cap lives in `orchestration.crashRecoveryMaxAttempts` (0 = off).
   */
  crashRecoveryWatchMs: number;
  /** PollService tick (LOOM_POLL_INTERVAL_MS) — the local poll-job trigger layer, agent-tooling epic P3.
   *  Default 60000. Independently tunable from wakeMs: poll jobs hit an external host (through the P2
   *  connection guard's own rate limiter), so an owner may want a coarser cadence than the internal
   *  wake/schedule tickers. */
  pollMs: number;
}

/**
 * Daemon-global operation timeouts (ms). DAEMON-GLOBAL — read off the resolved `platform` grouping.
 * The git/provision timeouts are boot-bound (threaded into bounded-git/provision deps at boot);
 * `busyStaleMs` is a pty-host constructor opt. No env layer. HUMAN-only.
 */
export interface TimeoutConfig {
  /** Bounded remote git op (fetch/push paths via worktrees). Default 15000. */
  gitOpMs: number;
  /** Bounded LOCAL git op. Default 15000. */
  gitLocalMs: number;
  /** Bounded git PUSH. Default 45000. */
  gitPushMs: number;
  /** Worktree provision timeout. Default 180000. */
  provisionMs: number;
  /** PTY busy-flag stale threshold. Default 300000. */
  busyStaleMs: number;
  /**
   * Agent Runs hard run-timeout (ms): the wall-clock ceiling an ephemeral `run` may stay non-terminal
   * before it is force-marked `timed_out` + torn down (backstops an agent that finishes without ever
   * calling submit_result). Boot-bound into SessionService like the git timeouts. Default 600000 (10m).
   */
  runMs: number;
}

/**
 * Bounds for the P2 `authenticated_request` MCP tool (agent-tooling epic) — the request timeout +
 * response-size cap that keep a hung/huge upstream response from wedging the daemon, plus the
 * per-connection rate/spend guard the design flagged as a LEAD DEFAULT (owner-veto item before merge).
 */
export interface ConnectionsGuardConfig {
  /** Request timeout (ms) via AbortSignal. Default 20000 (20s). */
  requestTimeoutMs: number;
  /** Response body cap (bytes); exceeding it aborts the read and errors the call. Default 1000000 (1MB). */
  maxResponseBytes: number;
  /** Max requests a single connection may make within `rateLimitWindowMs`. Default 30. */
  rateLimitMax: number;
  /** Sliding rate-limit window (ms). Default 300000 (5m). */
  rateLimitWindowMs: number;
}

/**
 * Codescape's integration config: PATH-only. The codescape supervisor (`codescape/supervisor.ts`
 * `resolveCodescapeBin`) resolves this `path` (DB override → `LOOM_CODESCAPE_BIN` → a bare
 * PATH-resolvable default name) only to spawn `ingest`/`serve` — the per-session MCP mount (P4 wiring,
 * card 088afc94) is a streamable-HTTP URL built from the manifest + the supervisor's live port
 * (`codescapeHttpMcpServer`, pty/host.ts), never a bin path. So an `mcpConfig`-shaped field is REJECTED at
 * validation (`mcp/platform.ts`'s `codescapeIntegrationOverride`) rather than silently accepted-and-ignored.
 */
export interface CodescapeIntegrationConfig {
  path?: string;
  /**
   * Card ba22005b: daemon-global ceiling (MB) on the supervised `codescape serve` child's own memory —
   * the supervisor samples it on its existing health cadence and recycles the child once crossed (see
   * `codescape/supervisor.ts`'s `checkMemoryCeiling`). HUMAN-only, same posture as `path` above (there is
   * no agent-facing platform-config surface at all — see `mcp/platform.ts`). `undefined` resolves to
   * {@link DEFAULT_CODESCAPE_MEMORY_CEILING_MB}; any resolved value is floored at
   * {@link CODESCAPE_MEMORY_CEILING_FLOOR_MB} regardless of what a hand-edited override asks for, so a
   * fat-fingered tiny value can't flap-kill `serve` every sample tick.
   */
  memoryCeilingMb?: number;
}

/**
 * DAEMON-ONLY resolver for the daemon-global `integrations.codescape.path` override — same reasoning as
 * `resolveCodescapeConfig` above (kept out of `PlatformConfig`/`resolveConfig()` so the literal key never
 * reaches the browser bundle `packages/web` pulls `resolveConfig()` into). `packages/web` must never
 * import this. Typed as `unknown` for the same reason as `resolveCodescapeConfig`'s param — see its doc.
 */
export function resolveCodescapeIntegrationPath(platformOverride?: unknown): string | undefined {
  const raw = platformOverride as { integrations?: { codescape?: CodescapeIntegrationConfig } } | undefined;
  return raw?.integrations?.codescape?.path;
}

/** Card ba22005b: the CAP (MB) on the DERIVED default ceiling for the supervised `codescape serve`
 *  child's memory when no human override is set — owner-approved 8 GiB. Card eaf2d79f: the default is no
 *  longer this fixed number but {@link defaultCodescapeMemoryCeilingMb}(host RAM), capped here. */
export const DEFAULT_CODESCAPE_MEMORY_CEILING_MB = 8192;

/** Card eaf2d79f: fraction of host RAM the derived default ceiling takes. */
export const CODESCAPE_MEMORY_CEILING_RAM_FRACTION = 0.25;

/** Card ba22005b CR follow-up: the floor {@link resolveCodescapeMemoryCeilingMb} clamps ANY resolved
 *  value to, regardless of what a hand-edited override asks for — mirrors `MEMORY_CONFIG_MAX`'s own
 *  "hard ceiling regardless of override" discipline. Raised 512 -> 2048 (owner ruling): a HEALTHY serve
 *  is observed ~1.2 GB RSS, more in win32 private bytes (the metric this feature actually samples on
 *  win32 — see codescape/supervisor.ts) — 512 was already below a healthy baseline, which would have made
 *  the supervisor treat an ordinary healthy process as "over ceiling" rather than refusing the
 *  pathological value this floor exists to catch. */
export const CODESCAPE_MEMORY_CEILING_FLOOR_MB = 2048;

/**
 * DAEMON-ONLY resolver for the daemon-global `integrations.codescape.memoryCeilingMb` override — same
 * reasoning/posture as `resolveCodescapeIntegrationPath` above. `packages/web` must never import this.
 * Always floored at {@link CODESCAPE_MEMORY_CEILING_FLOOR_MB}, defaulting to
 * {@link DEFAULT_CODESCAPE_MEMORY_CEILING_MB} when unset OR non-numeric (card ba22005b CR follow-up — a
 * hand-edited DB row can carry a value that bypassed the write-time zod validator; `Number("")`/`Number`
 * of an object/array is `NaN`/not finite, and must fall back rather than propagate a garbage ceiling).
 */
export function resolveCodescapeMemoryCeilingMb(platformOverride: unknown, totalMemBytes: number): number {
  const raw = platformOverride as { integrations?: { codescape?: CodescapeIntegrationConfig } } | undefined;
  const derived = defaultCodescapeMemoryCeilingMb(totalMemBytes);
  const configured = raw?.integrations?.codescape?.memoryCeilingMb ?? derived;
  const resolved = Number.isFinite(Number(configured)) ? Number(configured) : derived;
  return Math.max(CODESCAPE_MEMORY_CEILING_FLOOR_MB, resolved);
}

/**
 * Card eaf2d79f: the default ceiling (MB) with no human override — `clamp(round(25% of host RAM in MB),
 * floor 2048, cap 8192)`. Pure: the caller (daemon) supplies `os.totalmem()` so this module takes no
 * `node:os` import (it is bundled into the web package). A non-finite/non-positive RAM figure falls back
 * to the cap (the pre-card behaviour). See docs/decisions/eaf2d79f-*.md.
 */
export function defaultCodescapeMemoryCeilingMb(totalMemBytes: number): number {
  if (!Number.isFinite(totalMemBytes) || totalMemBytes <= 0) return DEFAULT_CODESCAPE_MEMORY_CEILING_MB;
  const quarterMb = Math.round((totalMemBytes / (1024 * 1024)) * CODESCAPE_MEMORY_CEILING_RAM_FRACTION);
  return Math.min(DEFAULT_CODESCAPE_MEMORY_CEILING_MB, Math.max(CODESCAPE_MEMORY_CEILING_FLOOR_MB, quarterMb));
}

/**
 * Card 51a80b4d — the mutable DOMAIN of `PlatformConfig.mutedBrowserNotifications`: every category of
 * attention item that can fire a browser `Notification`, in the order the Settings list renders them.
 *
 * It lives HERE, not in `packages/web/src/lib/attention.ts` where the items are built, because these ids
 * are PERSISTED in platform config: the daemon's write validator (`platformConfigOverrideSchema`) must
 * validate against the same list the web builders key off, and the daemon cannot import from
 * `packages/web`. Three readers, no second copy: this type constrains `AttentionItem.notify` (a builder
 * physically cannot invent a category with no toggle), `BROWSER_NOTIFICATION_LABELS` in `lib/attention.ts`
 * is a TOTAL record over it (a new id with no display copy is a compile error), and the validator rejects
 * anything outside it. `request` covers EVERY item carrying a `questionId` — all four Request types across
 * all three presentations (NEEDED/STALE/ORPHANED): one notification concern to a human, not twelve.
 */
export const BROWSER_NOTIFICATION_KINDS = [
  "request",
  "merge-request",
  "boot-stuck",
  "manager-asleep",
  "queue-drained",
  "context-overflow",
  "vault-lock-stuck",
  "codex-isolation-gap",
  "give-up-recovery",
  "quiet-board",
  "rate-limited",
  "stuck-busy",
  "crash-looped",
  "orphaned-fleet",
  // Card 65294dcc — a `recycle_split_lineage_consolidated` event (a both-dead halted-recycle lineage, see
  // docs/decisions/a4c5f234): deliberately distinct from "orphaned-fleet" so it keeps its own toggle and
  // wording rather than riding the generic kind's accidental lastError-prefix reuse.
  "recycle-lineage-consolidated",
  // Card ab3c965d — a manager's own turn-1 kickoff never confirmed delivered and Loom gave up retrying it
  // (manager_kickoff_dropped): a distinct toggle from "boot-stuck" (a blocking CLI dialog) since this is a
  // different mechanism (a give-up-budget exhaustion with no re-mint) and the manager's own session may
  // never have reached SessionStart at all.
  "manager-kickoff-dropped",
  // Card 8eb004fb — Loom's deliveries to a session have been held by the human's own unsent terminal text for
  // several minutes: its own toggle, since nothing is broken and the human is the one who can release it.
  "human-draft-held",
] as const;

/** One member of {@link BROWSER_NOTIFICATION_KINDS}. */
export type BrowserNotificationKind = (typeof BROWSER_NOTIFICATION_KINDS)[number];

/**
 * Daemon-global "platform" tuning grouping: rate-limit numbers, watcher cadences, operation timeouts.
 * NOT per-project — like `backup`/`schedulerEnabled`, the daemon shares ONE of these. The daemon
 * supplies an optional global override (its SQLite-persisted singleton blob) as the 2nd arg to
 * `resolveConfig`; `shared` itself stays browser-pure and only reads `process`-guarded `LOOM_*` env.
 */
export interface PlatformConfig {
  rateLimit: RateLimitConfig;
  watchers: WatcherConfig;
  timeouts: TimeoutConfig;
  /** P2 authenticated-request bounds + per-connection rate guard. See ConnectionsGuardConfig. */
  connections: ConnectionsGuardConfig;
  // @decision 3bd8ef17 — no `integrations` key here either; adding one would ship it (and Codescape's
  // existence) into the browser bundle `packages/web` pulls `resolveConfig()` into.
  /**
   * Message-delivery behavior toggle (owner-directed, 2026-07-03): when a recipient is busy and
   * inbound messages queue, should an AGENT/human-authored message (a manager→worker direction, a
   * worker→manager report, a Lead session_message, a human composer turn, a companion inbound) be
   * delivered as its OWN turn (one-per-turn, so distinct directives are never mashed into one wall of
   * text), or coalesced into a single concatenated turn together with any other queued agent messages
   * (today's legacy full-coalesce behavior)? Loom's own operational nudges (idle/context/busy-stuck
   * watchdogs, restart/boot continuation notes, memory-recall injection) always
   * coalesce regardless of this flag — only AGENT-kind entries are gated by it (rate-limit replay bypasses
   * this queue entirely via a direct `submit()`, so it isn't a producer here — see `pty/host.ts`'s
   * `QueuedMessageKind` doc). Default false (= the new
   * one-per-turn behavior); set true to restore the pre-2026-07 full-coalesce behavior. Read ONCE by
   * PtyHost's drain path (a pty-host constructor opt, boot-bound like `timeouts.busyStaleMs`), never
   * re-resolved per message. DAEMON-GLOBAL (no per-project layer) + HUMAN-only, mirroring the rest of
   * `PlatformConfig`.
   */
  coalesceAgentMessages: boolean;
  /**
   * Opt-in gate for companion VOICE (STT/TTS) provisioning (owner-directed 2026-07-06): faster-whisper
   * (~500MB) and kokoro-onnx (~197MB) are heavyweight Python installs that used to provision automatically
   * the moment a companion was configured. Default OFF — the owner decides if/when to pull those installs
   * down. OFF is fully inert: boot pre-warm (`prewarmStt`/`prewarmTts`) is skipped entirely, and
   * `companion/stt.ts`'s `createFasterWhisperTranscriber` / `companion/tts.ts`'s `createKokoroSynthesizer`
   * never kick venv provisioning and report `isReady()===false`, so voice notes/replies degrade through
   * their EXISTING text paths (transcribe-unavailable / null synth) exactly as if faster-whisper/kokoro-onnx
   * were never installed. ON restores today's auto-provisioning behavior. Read ONCE at daemon boot (like
   * `coalesceAgentMessages`) — a toggle takes effect on the next daemon restart. DAEMON-GLOBAL (no
   * per-project layer) + HUMAN-only, mirroring the rest of `PlatformConfig`.
   */
  companionVoiceEnabled: boolean;
  /**
   * Card 51a80b4d (owner wish: "allow users to turn off browser notifications for each specific
   * notification type. General toggles no project specific toggles") — the attention categories whose
   * desktop `Notification` the human has muted. A DENYLIST, so the default `[]` means every kind still
   * pings and an unset override is byte-identical to the pre-card behavior; an allowlist would instead
   * need its default re-stated every time a kind is added, and would silently mute the new one.
   *
   * Scope is the browser `Notification` ONLY — the in-app toast stack and the pending-Request count pill
   * are untouched, because the owner asked about browser notifications. Read LIVE by the web client off
   * the resolved platform group (`GET /api/platform/config`), so a save takes effect on the next poll
   * with no daemon restart — unlike `coalesceAgentMessages`/`companionVoiceEnabled` above, which the
   * daemon reads ONCE at boot. DAEMON-GLOBAL (deliberately not per-project: the owner asked for one
   * general set of toggles) + HUMAN-only, mirroring the rest of `PlatformConfig`.
   */
  mutedBrowserNotifications: BrowserNotificationKind[];
  /**
   * Absolute paths of git repos that are PURE NOTES vaults shared by several projects (e.g. an Obsidian
   * vault). The vault auto-committer exempts a repo from its code-repo-collision refusal ONLY when its
   * governing root EQUALS (canonically — case/junction/trailing slash) an entry here; a listed root
   * vouches for itself, never for a subfolder or a parent. Default `[]` = no exemption (fail closed).
   * DAEMON-GLOBAL + HUMAN-only (a trust boundary like gateCommand: listing a code repo here makes Loom
   * auto-commit its files). Never an agent write path; agents may read it via `platform_config_get`.
   */
  sharedVaultRoots: string[];
  /**
   * Retention window, in whole days, past a request's TERMINAL-state transition before its stored
   * `question_ask` attachments (card 432765ab) are garbage-collected (`mcp/attachment-gc.ts`). Minimum 1;
   * default 30. DAEMON-GLOBAL (no per-project layer) + HUMAN-only, mirroring the rest of `PlatformConfig`
   * — there is no agent-facing platform-config WRITE surface at all, so this reaches an agent no
   * differently than the other human-only keys do.
   *
   * @decision 6f27469b — a 0 or negative value is REJECTED, never a "disable GC" sentinel. An unread
   * notice has no age-based fallback terminal time — never borrow a fixed window for it.
   */
  attachmentRetentionDays: number;
}

/** Default for `PlatformConfig.attachmentRetentionDays` — a single named constant, mirroring
 *  `COMPANION_VOICE_ENABLED_DEFAULT`. 30 days past terminal transition. */
export const ATTACHMENT_RETENTION_DAYS_DEFAULT = 30;

/** Default for `PlatformConfig.companionVoiceEnabled` — a single named constant so flipping the shipped
 *  default is a one-line change. OFF: companion voice provisioning is explicit human opt-in. */
export const COMPANION_VOICE_ENABLED_DEFAULT = false;

/**
 * Retired platform-config keys: stripped on every read, persisted-stripped at boot, never re-validated.
 *
 * @decision 7f6c1cbb — a stored retired key must never reach the strict validators; do not drop the strip.
 */
export const RETIRED_PLATFORM_CONFIG_KEYS: readonly string[] = ["operatorEnabled"];

/** Copy of `blob` without any {@link RETIRED_PLATFORM_CONFIG_KEYS}; returns `blob` itself when none present. */
export function stripRetiredPlatformConfigKeys<T extends object>(blob: T): T {
  if (!RETIRED_PLATFORM_CONFIG_KEYS.some((k) => k in blob)) return blob;
  const out: Record<string, unknown> = { ...(blob as Record<string, unknown>) };
  for (const k of RETIRED_PLATFORM_CONFIG_KEYS) delete out[k];
  return out as T;
}

/**
 * Access-story Phase A — daemon-global remote-bind config. NOT per-project — like `backup`/`platform`,
 * the daemon shares ONE of these. Ships INERT: `enabled:false` + `bindHost: "127.0.0.1"` by default, so
 * today's loopback-only bind is byte-identical. `enabled` is the master switch a future phase reads
 * before ever attempting a non-loopback `.listen()`; `bindHost` is the interface that later bind targets
 * (still ignored while a boot-time token guard refuses it — see gateway/trust-tier.ts
 * `canOpenRemoteListener`). `tls`/`rateLimit` are Phase C concerns, not yet consumed. The gateway TOKEN
 * itself does NOT live here — Phase B stores it in a keyed table, never in config.
 * @decision 766f8b50 — never add the gateway token itself to this shape (or any config); Phase B's
 * keyed table holds it instead, off the general config read/write surface.
 *
 * @decision 80e2093f — item 2: `0.0.0.0`/`::` is a deliberate posture, not an auth-bypass bug — never
 * "fix" it by rejecting; every peer still hits the token+TLS wall. Item 1: rotation is an immediate
 * cutover — never add a grace TTL; mint a second token instead of rotating one a live client still needs.
 */
export interface RemoteAccessConfig {
  /** Master switch — a non-loopback bind is only ever attempted when true. Default false. */
  enabled: boolean;
  /**
   * Interface a later phase binds when `enabled`. Default "127.0.0.1" (loopback — no-op today).
   * `0.0.0.0` (or IPv6 `::`) is explicitly ACCEPTED and supported: it binds ALL interfaces, putting every
   * device on the local network in scope to reach the gateway (not just this host). This is NOT an auth
   * bypass — every non-loopback peer, LAN or otherwise, still has to clear the same gateway-token +
   * TLS-or-tailnet wall as any other remote bind (see `canOpenRemoteListener`/`tlsRequirementSatisfied` in
   * gateway/trust-tier.ts) — but it IS a deliberately broad exposure surface, so a daemon that actually
   * opens it logs a plain startup warning (see `isAllInterfacesBindHost`, consumed in index.ts) rather than
   * doing it silently, and the Settings UI surfaces the same "reachable from your LAN" note.
   */
  bindHost: string;
  /**
   * TCP port of the REMOTE listener (card 23496950). The loopback listener is ALWAYS plain HTTP on the
   * daemon's own PORT and never moves; the remote listener is a SEPARATE server (TLS-terminating when
   * `tls` loads), so it needs its own port. Default (unset) = PORT+1. Must differ from PORT — the daemon
   * refuses to open the remote listener otherwise. HUMAN-only, like the rest of this block.
   */
  port?: number;
  /**
   * Extra exact hostnames/IPs a remote client may present as its Host/Origin (card 23496950), in addition
   * to `bindHost` itself. ADDITIVE for every non-loopback bind (a tailnet client may reach both the
   * MagicDNS name and the 100.x address) and REQUIRED — fail-closed — for a wildcard bind (`0.0.0.0`/`::`),
   * where `bindHost` is not a name a client ever dials. Matched exactly, case-insensitively, brackets
   * stripped; never a wildcard or suffix. The validator rejects wildcard-bind and loopback entries.
   * HUMAN-only — never agent-writable (see platformConfigOverrideSchema).
   */
  allowedHosts?: string[];
  /**
   * Trusted-reverse-proxy mode (card 4cbbc343): the TCP port of a THIRD listener, bound to 127.0.0.1 ONLY
   * (never `bindHost`), that a same-host reverse proxy (`tailscale serve`, nginx, Caddy) forwards to. EVERY
   * request on it is classed remote — token-gated, Tier-1 only — whatever its Host, peer address or headers;
   * the class follows the LISTENER, never a Host header a proxy may rewrite or a client may choose. No default:
   * nothing extra listens until a human sets it. Needs `enabled`, `trustedProxyOrigins`, a gateway token, and
   * must differ from the daemon's own PORT and from `port`. HUMAN-only.
   */
  proxyPort?: number;
  /**
   * The exact browser origins (scheme + host + port) the reverse proxy fronts, e.g. `https://box.tail1234.ts.net:8443`
   * (card 4cbbc343). A request on the proxy listener must carry one of these as its Host, and any Origin it
   * sends must be THAT SAME entry. No wildcards, no paths, no loopback, https only unless `.ts.net`; stored
   * canonicalised. HUMAN-only — never agent-writable.
   */
  trustedProxyOrigins?: string[];
  /**
   * TLS material for the remote listener (Phase C). MANDATORY whenever `bindHost` is non-loopback AND
   * not a `.ts.net` tailnet address (a tailnet link is already encrypted; anything else is wss-only over
   * untrusted transport) — absent/unreadable in that case boot-refuses the remote bind and falls back to
   * loopback (see gateway/trust-tier.ts `canOpenRemoteListener`/`tlsRequirementSatisfied`).
   */
  tls?: { certPath: string; keyPath: string };
  /**
   * Remote-request rate limiting (Phase C) — on by default whenever a remote bind is enabled (see the
   * default in PLATFORM_DEFAULTS.remoteAccess.rateLimit below); tunable, never fully absent once
   * `enabled`. Scoped to the REMOTE interface only — the loopback fast path is exempt (see
   * gateway/remote-rate-limit.ts).
   */
  rateLimit?: {
    /** Sliding-window request cap per remote caller ip, per minute. */
    perIpPerMin: number;
    /** Sliding-window request cap per presented gateway token, per minute. */
    perTokenPerMin: number;
    /** Failed-auth THROTTLE (card 179b6227), keyed on the caller's ip (one shared bucket on the trusted-proxy class):
     *  at most `maxAttempts` presented-but-invalid tokens per `windowMs`, then 429 on the failure path only — a valid
     *  token is never blocked. In memory. `lockoutMs` is IGNORED (there is no hard lock any more); it stays in the
     *  shape only so an existing stored override keeps validating. */
    authFailLockout: { maxAttempts: number; windowMs: number; lockoutMs: number };
  };
}

/**
 * Which roles a default-harness setting applies to (multi-harness epic df1f94b0, card 66b1b40d). The type
 * names both values so card 4c4eb9af (codex non-worker readiness) relaxes ONE validator refinement rather
 * than widening a type — `"fleet"` is REJECTED at both write layers (`mcp/platform.ts`) until the shared
 * `HARNESS_FLEET_ROLES` allowlist below reaches beyond `worker`, and `harnessDefaultForRole` applies `"fleet"` to exactly
 * that list (today `["worker"]`, i.e. the same as `"workers"`).
 */
export type HarnessDefaultScope = "workers" | "fleet";

/**
 * Fleet/project default vendor CLI (card 66b1b40d). `default` is the harness a spawn takes when its
 * Profile sets none; `scope` names which roles that covers. HUMAN-only at both layers (platform PATCH,
 * project REST) — see `mcp/platform.ts`. A Profile's own `harness` always wins over this.
 */
export interface HarnessConfig {
  default: NonNullable<Profile["harness"]>;
  scope: HarnessDefaultScope;
}

/** The fully-resolved, effective config for a project. */
export interface ResolvedConfig {
  kanbanColumns: KanbanColumn[];
  permission: PermissionPolicy;
  pty: PtyGeometry;
  /** Extra env applied to spawned sessions (merged over the spawn baseline). */
  sessionEnv: Record<string, string>;
  orchestration: OrchestrationConfig;
  /** Daemon-global auto-backup settings (read off the platform default; not per-project). */
  backup: BackupConfig;
  /**
   * Daemon-global platform tuning (rate-limit numbers, watcher cadences, op timeouts). Not
   * per-project; resolved from the optional global override (2nd arg) ?? LOOM_* env ?? defaults.
   */
  platform: PlatformConfig;
  /**
   * Daemon-global remote-bind config (access-story Phase A). Not per-project — resolved from the
   * optional global override (2nd arg, same as `platform`), no per-project layer. See RemoteAccessConfig.
   */
  remoteAccess: RemoteAccessConfig;
  /**
   * Default vendor CLI + the roles it covers (card 66b1b40d). Layered profile > project override >
   * platform override (2nd arg) > built-in `claude`/`workers` — see `resolveHarnessConfig`. The daemon's
   * spawn path does NOT read this field off `config` (its `resolveConfig` callers pass no platform layer);
   * `resolveAgentSpawn` calls `resolveHarnessConfig` directly with both layers.
   */
  harness: HarnessConfig;
  /**
   * Remote Control for this project's sessions: `inherit` (write nothing; the owner's Claude settings decide),
   * `on` or `off`. An agent's own non-`inherit` value wins — see {@link resolveRemoteControl}.
   *
   * @decision 64cba82c — HUMAN-only, and never write a settings key for `inherit`.
   */
  remoteControl: RemoteControlSetting;
  /**
   * Pillar D: wire the mechanical vault-lint PostToolUse hook into this project's sessions
   * (flags doc-hygiene anti-patterns on .md vault writes). Default true; set false to disable.
   */
  docLint: boolean;
  // NOTE: no `codescape` key here (card 3bd8ef17) — deliberately NOT part of `ResolvedConfig`/
  // `resolveConfig()`, which `packages/web` calls client-side (Settings/ColumnManager/Companion effective-
  // value hints) and which therefore ships whatever `PLATFORM_DEFAULTS` contains into the browser bundle.
  // Codescape is a PRIVATE product end-user agents must never learn exists (project memory
  // `codescape-is-private-no-user-visible-surface`) — see `resolveCodescapeConfig` below, the DAEMON-ONLY
  // equivalent that `packages/web` must never import.
  /** Obsidian auto-start (self-healing vault tooling). Default OFF — see ObsidianConfig. */
  obsidian: ObsidianConfig;
  /** Python tooling (shared Loom-managed venv). Only `interpreterPath` is configurable — see PythonConfig. */
  python: PythonConfig;
  /** Project-scoped shared-memory FTS5 kickoff-injection tuning (card 2fd9abf9) — see MemoryConfig. */
  memory: MemoryConfig;
  /**
   * Session-usage telemetry sampler cadence (ms): how often the daemon's background sampler reads each
   * LIVE session's transcript and appends a usage DELTA sample (epic c9924bcd, card B). DAEMON-GLOBAL —
   * like `backup`/`schedulerEnabled`, the daemon reads this off the platform default, NOT a per-project
   * override (so it's HUMAN-only by construction; the agent-facing validator never sees it). Default
   * 300000 (5m).
   */
  usageSampleIntervalMs: number;
  /**
   * Session-usage telemetry retention (days): samples older than this are pruned so the
   * `session_usage_samples` table stays bounded (epic c9924bcd, card B's pruner). DAEMON-GLOBAL +
   * HUMAN-only, exactly like `usageSampleIntervalMs`. Default 90.
   */
  usageSampleRetentionDays: number;
  /**
   * Per-session on-disk artifact retention (days): an idle session's `<LOOM_HOME>/logs/<id>.log[.1]` and
   * `<LOOM_HOME>/tmp/scratch/<id>/` are reclaimed once the session is this old (see
   * `sessions/session-files-gc.ts`). DAEMON-GLOBAL + HUMAN-only (not in ProjectConfigOverride, absent from
   * the agent-facing validators). `0` disables the age arm entirely. Default 30.
   */
  sessionFileRetentionDays: number;
  /**
   * Sweep G6: poll cadence (ms) for the daemon's periodic npm-registry "update available" check
   * (`UpdateCheckWatcher`, update/check.ts). DAEMON-GLOBAL + HUMAN-only, like `usageSampleIntervalMs`
   * above (not in ProjectConfigOverride). Precedence: platform override ?? LOOM_UPDATE_CHECK_INTERVAL_MS
   * env ?? hardcoded default. Default 21600000 (6h). Boot-bound: UpdateCheckWatcher is constructed ONCE
   * at boot, so a change needs a daemon restart to take effect.
   */
  updateCheckIntervalMs: number;
}

/** Per-project overrides. Deep-partial of ResolvedConfig; anything omitted inherits the default. */
export interface ProjectConfigOverride {
  kanbanColumns?: KanbanColumn[];
  permission?: Partial<PermissionPolicy>;
  pty?: Partial<PtyGeometry>;
  sessionEnv?: Record<string, string>;
  orchestration?: Partial<OrchestrationConfig>;
  // NOTE: no `backup` key — auto-backup is daemon-GLOBAL (one shared DB file), not per-project. The
  // daemon reads it off the platform default (+ LOOM_BACKUP_INTERVAL_MINUTES env), like schedulerEnabled.
  // NOTE: no `platform` key either — platform tuning is daemon-GLOBAL (one shared daemon), supplied as
  // resolveConfig's SEPARATE 2nd arg (PlatformConfigOverride), never nested in a per-project override.
  docLint?: boolean;
  // NOTE: no `codescape` key here either (card 3bd8ef17) — see `resolveCodescapeConfig`'s doc. The DB
  // still persists an agent-set `codescape.enabled` on the project's raw config JSON (mcp/platform.ts's
  // `projectConfigOverrideSchema` validates it independently of this type); `resolveCodescapeConfig`
  // reads it straight off that raw object, never through this typed interface.
  obsidian?: Partial<ObsidianConfig>;
  python?: Partial<PythonConfig>;
  /** See ResolvedConfig.memory. */
  memory?: Partial<MemoryConfig>;
  /** See ResolvedConfig.harness. HUMAN-only: rejected by the agent-facing validators (mcp/platform.ts). */
  harness?: Partial<HarnessConfig>;
  /** See ResolvedConfig.remoteControl. HUMAN-only: rejected by the agent-facing validators (mcp/platform.ts). */
  remoteControl?: RemoteControlSetting;
}

/**
 * One bounded entry in a project's `project_config_history` change history (card a0cafef2, sibling of
 * `PlatformConfigHistoryEntry`/db1e3503): the top-level keys that changed in a single write, their prior +
 * resulting values (JSON-comparable, scoped to just the changed keys — not a full-blob snapshot), and when.
 * UNLIKE `PlatformConfigHistoryEntry`, `actor` here can NEVER be hardcoded "human" — project config has
 * THREE agent-facing writers (the Platform Lead's + Setup Assistant's `project_configure`/`project_update`,
 * and the manager's own `project_update`) alongside the one human REST PATCH, so a truthful actor is
 * threaded from each caller (e.g. "human", "platform:<sessionId>", "setup:<sessionId>",
 * "manager:<sessionId>") — see `setProjectConfigSafe`, the single chokepoint all four writers route
 * through. `Db.listProjectConfigHistory` returns these newest-first, per project, capped to a bounded ring
 * buffer — see `Db.recordProjectConfigChange`.
 */
export interface ProjectConfigHistoryEntry {
  id: string;
  changedKeys: string[];
  prior: Record<string, unknown>;
  next: Record<string, unknown>;
  actor: string;
  createdAt: string;
}

/** The bullet filler character `maskSessionEnvRecord` masks with. Exported so a write-side detector can
 * recognize the mask SHAPE without a second hardcoded literal drifting from this one (card a253cec8). */
export const SESSION_ENV_MASK_CHAR = "•";

/** Mask `config.sessionEnv` VALUES with same-length bullet filler (card b2f9ce3a) — never bucketed, since
 * a bucketed length would hide a truncated paste. Shared by the config write path and both read paths
 * that redact sessionEnv — reuse this, never a second masker. Idempotent: masking an already-masked
 * bullet string re-produces the same string, so one function covers both a legacy verbatim row and a row
 * already masked at write time. */
export function maskSessionEnvRecord(
  sessionEnv: Record<string, unknown> | null | undefined,
): Record<string, string> | undefined {
  if (!sessionEnv || Object.keys(sessionEnv).length === 0) return undefined;
  return Object.fromEntries(
    // `String(value ?? "")` keeps this TOTAL despite `sessionEnv: strictRecord(z.string())` validating
    // every write path — a legacy/bad row's `null`/`undefined` must never throw here, or a bare
    // `.length` would 500 every route sharing this masker. Do not simplify to `value.length`.
    Object.entries(sessionEnv).map(([name, value]) => [name, SESSION_ENV_MASK_CHAR.repeat(String(value ?? "").length)]),
  );
}

/**
 * Mask `sessionEnv` inside a config-shaped object using `maskSessionEnvRecord`, leaving every other key
 * untouched. Shared by the three sites that PROJECT an existing config-shaped object onto a response —
 * `redactSessionEnvForRead`/`redactSessionEnvHistoryEntry` (`gateway/server.ts`) and `projectFields`
 * (`mcp/entityRowFields.ts`); `Db.recordProjectConfigChange` builds a fresh diff-accumulator instead of
 * projecting one, so it doesn't fit here (evaluated + deliberately excluded, card e5c82138 — see the
 * inline note at that call site).
 * @decision e5c82138 — empty-record policy: when `maskSessionEnvRecord` returns `undefined`
 * (`sessionEnv` absent, `null`, or `{}`), the original value is preserved VERBATIM, never dropped, so a
 * pre-existing `sessionEnv: {}` round-trips as `{}`. Do not revert to dropping the key on this edge.
 */
export function redactSessionEnvInConfig<T extends { sessionEnv?: unknown }>(config: T): T {
  const masked = maskSessionEnvRecord(config.sessionEnv as Record<string, unknown> | null | undefined);
  return masked === undefined ? config : { ...config, sessionEnv: masked };
}

/**
 * True when `value` is indistinguishable from `maskSessionEnvRecord`'s own filler for THIS key's current
 * stored value — i.e. every character is the mask char AND the length exactly matches `priorValue`'s
 * length (card a253cec8, guarding the WRITE chokepoint against a masked read response fed back in).
 * Detects the mask SHAPE, not a hardcoded bullet count — the filler is deliberately same-length as the
 * real secret, so length alone proves nothing; only "all-filler AND same length as what's already
 * stored" narrows to the mask without also catching a genuine same-length rotation to a new secret that
 * merely happens to differ in content (a real rotation is never literally all mask-char bytes, short of
 * an astronomically unlikely coincidence).
 *
 * Deliberately narrow (the card's own steer): `priorValue === undefined` (no prior value to have been
 * masked against, e.g. a brand-new key) and a length mismatch both pass through as legitimate — a user
 * genuinely setting a value that happens to contain the filler character keeps working unless it lands
 * on this exact ambiguous shape.
 */
export function isMaskedSessionEnvEcho(value: string, priorValue: string | undefined): boolean {
  if (value.length === 0 || priorValue === undefined || priorValue.length !== value.length) return false;
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== SESSION_ENV_MASK_CHAR) return false;
  }
  return true;
}

/**
 * Mask an `AlertWebhook.url` down to `<scheme>//***` (card eccd874c round 2) — strips the HOST as well as
 * the path/query. Round 1 kept the host as a non-secret "configured, pointed at this host" indicator, but
 * some providers (e.g. Pipedream's `https://<token>.m.pipedream.net`) carry their actual
 * bearer-credential material in the SUBDOMAIN, which that form still leaked. Only the scheme survives as
 * the "configured" indicator now. A url that fails to parse falls back to a fixed `"***"` (defensive
 * only — every stored `alertWebhook.url` is already validated as a real URL at write time by
 * `alertWebhookSchema`, so this branch should never actually run against a real row).
 */
export function maskAlertWebhookUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//***`;
  } catch {
    return "***";
  }
}

/**
 * Mask `orchestration.alertWebhook.url` inside a config-shaped object, leaving every other key
 * (including the sibling `events` list) untouched. Mirrors `redactSessionEnvInConfig`'s shape. Callers
 * today: `projectFields` (`mcp/entityRowFields.ts`, the read chokepoint for project_get/project_update/
 * list_all_projects on every MCP router), and `project_configure`'s own write-response on both
 * `mcp/platform.ts` and `mcp/setup.ts` (that response is a read of the project's config in disguise).
 * @decision eccd874c — this is the ONLY masker for this field; never duplicate the logic at a call site.
 */
export function redactAlertWebhookInConfig(config: ProjectConfigOverride): ProjectConfigOverride {
  const url = config.orchestration?.alertWebhook?.url;
  if (!url) return config;
  return {
    ...config,
    orchestration: {
      ...config.orchestration,
      alertWebhook: { ...config.orchestration!.alertWebhook!, url: maskAlertWebhookUrl(url) },
    },
  };
}

/**
 * True when `url` looks like a `maskAlertWebhookUrl` placeholder echoed straight back as a write — the
 * alertWebhook sibling of `isMaskedSessionEnvEcho` (card a253cec8). `url === priorUrl` is never flagged
 * (an unchanged value is never a clobber); past that this matches the mask by SHAPE, not by exact-string
 * comparison against `maskAlertWebhookUrl(priorUrl)`.
 * @decision eccd874c — why shape-not-exact and the unchanged-value exemption: the fixed-point lockout a
 * pure exact-match caused, and the case/trailing-slash variants it missed. Do not revert to exact-match.
 */
export function isMaskedAlertWebhookUrlEcho(url: string, priorUrl: string | undefined): boolean {
  if (priorUrl === undefined || url === priorUrl) return false;
  try {
    const u = new URL(url);
    if (u.host === "***") return true;
    return u.pathname.replace(/\/+$/, "") === "/***";
  } catch {
    return url.trim() === "***";
  }
}

/**
 * Daemon-global platform override — the SEPARATE 2nd arg to `resolveConfig`, NOT part of a per-project
 * override. Deep-partial of PlatformConfig: each sub-group optional, each field within it optional, so
 * the human can tune one number and inherit the rest. The daemon loads this from its SQLite singleton
 * blob and threads it in; absent → platform defaults (+ LOOM_* watcher env) = today's behavior.
 */
export interface PlatformConfigOverride {
  rateLimit?: Partial<RateLimitConfig>;
  watchers?: Partial<WatcherConfig>;
  timeouts?: Partial<TimeoutConfig>;
  /**
   * Sweep G4: daemon-global auto-backup tuning (see ResolvedConfig.backup / BackupConfig) — deep-partial,
   * same shape as rateLimit/watchers/timeouts above, so tuning one field (e.g. `keep`) inherits the rest.
   * `intervalMinutes` also has an env layer (LOOM_BACKUP_INTERVAL_MINUTES); precedence is this override ??
   * the env var ?? the hardcoded default (mirrors the watcher cadences). `keep`/`enabled` have no env
   * layer. Boot-bound: DbBackupWatcher (the periodic ticker) is constructed ONCE at boot, so a change here
   * needs a daemon restart to take effect on the ticker — but see the `resolveBackupConfig` doc for the
   * ONE call site (the pre-migration boot snapshot) that structurally CANNOT consult this override at all
   * (it fires before the Db that stores it is even open).
   */
  backup?: Partial<BackupConfig>;
  /**
   * Sweep G3: see OrchestrationConfig.gateRetry. Daemon-GLOBAL, deep-partial group like `backup` above —
   * tuning one field (e.g. `settleMs`) inherits the other via the SAME field-by-field PATCH merge
   * (server.ts's `DEEP_MERGE_GROUPS`). UNLIKE `backup` (resolved onto ResolvedConfig.backup, a top-level
   * key), this resolves onto `ResolvedConfig.orchestration.gateRetry` — the same cross-nesting
   * `maxConcurrentGates` already does (override lives top-level here, resolves under `orchestration`)
   * because that's where the merge-gate retry call site already reads its sibling config
   * (`orchestration.gateCommandTimeoutMs`/`orchestration.maxConcurrentGates`). `enabled`/`settleMs` each
   * also have a LOOM_GATE_RETRY_* env layer beneath this override (mirrors backup.intervalMinutes's
   * precedence: override ?? env ?? default).
   */
  gateRetry?: Partial<GateRetryConfig>;
  /** See PlatformConfig.connections. */
  connections?: Partial<ConnectionsGuardConfig>;
  // NOTE: no `integrations` key here (card 3bd8ef17) — see `resolveCodescapeIntegrationPath`'s doc. The
  // DB still persists a human-set `integrations.codescape.path` on the platform config JSON
  // (mcp/platform.ts's `platformConfigOverrideSchema` validates it independently of this type);
  // `resolveCodescapeIntegrationPath` reads it straight off that raw object, never through this interface.
  /** See PlatformConfig.coalesceAgentMessages. */
  coalesceAgentMessages?: boolean;
  /** See PlatformConfig.companionVoiceEnabled. */
  companionVoiceEnabled?: boolean;
  /** See PlatformConfig.mutedBrowserNotifications. A submitted list REPLACES the stored one wholesale (it
   *  is not a `DEEP_MERGE_GROUPS` member in the PATCH handler) — the Settings panel always emits the full
   *  muted set, so there is no partial-list shape to merge. */
  mutedBrowserNotifications?: BrowserNotificationKind[];
  /** See PlatformConfig.sharedVaultRoots. A submitted list REPLACES the stored one wholesale. HUMAN-only. */
  sharedVaultRoots?: string[];
  /** See PlatformConfig.attachmentRetentionDays. */
  attachmentRetentionDays?: number;
  /** See RemoteAccessConfig. Deep-partial: `tls`/`rateLimit` replace whole when present. */
  remoteAccess?: Partial<RemoteAccessConfig>;
  /** See ResolvedConfig.harness. Daemon-global fleet default; deep-partial (`default`/`scope` each optional). */
  harness?: Partial<HarnessConfig>;
  /**
   * See OrchestrationConfig.schedulerEnabled. Daemon-GLOBAL, like backup/coalesceAgentMessages — NOT
   * a per-project setting (there is no per-project equivalent; ProjectConfigOverride.orchestration
   * deliberately omits it). The daemon reads this off the platform default (+ LOOM_SCHEDULER_ENABLED
   * env, which wins when set).
   */
  schedulerEnabled?: boolean;
  /** See OrchestrationConfig.maxConcurrentGates. Daemon-GLOBAL host-load guard (card 301d8c01), like
   *  schedulerEnabled — NOT a per-project setting. */
  maxConcurrentGates?: number;
  /**
   * See OrchestrationConfig.maxConcurrentManagers. Daemon-GLOBAL fleet-wide cap on the cron
   * Scheduler's OWN concurrent manager spawns (card 52ab5d45), mirroring maxConcurrentGates's shape —
   * NOT a per-project setting. UNLIKE maxConcurrentGates (re-read live on every gate run), the
   * Scheduler is constructed ONCE at boot (index.ts) and never re-reads this afterward, so a change
   * here needs a daemon restart to take effect. Default 3 (ZERO behavior change from today's
   * PLATFORM_DEFAULTS value).
   */
  maxConcurrentManagers?: number;
  /**
   * See OrchestrationConfig.maxConcurrentAuditors (sweep G2, mirrors maxConcurrentManagers/card
   * 52ab5d45's shape). Daemon-GLOBAL SEPARATE budget for the cron Scheduler's own auditor spawns — NOT
   * a per-project setting, and unlike maxConcurrentManagers there is no per-project predecessor to stay
   * backward-compatible with. Boot-bound like maxConcurrentManagers: the Scheduler is constructed ONCE
   * at boot and never re-reads this afterward. Default 2 (ZERO behavior change from today's
   * DEFAULT_MAX_CONCURRENT_AUDITORS constant).
   */
  maxConcurrentAuditors?: number;
  /**
   * Sweep G5 (fixes a doc/code mismatch): see ResolvedConfig.usageSampleIntervalMs. Daemon-GLOBAL, no
   * per-project layer — the field's own doc already claimed this override was consulted; `resolveConfig`
   * previously never actually read it (always the hardcoded default). Boot-bound: the UsageSampler is
   * constructed ONCE at boot, so a change here needs a daemon restart to take effect.
   */
  usageSampleIntervalMs?: number;
  /** Sweep G5 (fixes a doc/code mismatch): see ResolvedConfig.usageSampleRetentionDays. Same daemon-
   *  global, boot-bound, previously-unconsulted-despite-its-doc shape as usageSampleIntervalMs above. */
  usageSampleRetentionDays?: number;
  /** See ResolvedConfig.sessionFileRetentionDays. Daemon-global, human-only; 0 disables. */
  sessionFileRetentionDays?: number;
  /**
   * Sweep G6: see UpdateCheckWatcher / update/check.ts's DEFAULT_INTERVAL_MS. Daemon-GLOBAL poll cadence
   * for the npm-registry "update available" check, no per-project layer. Also has an env layer
   * (LOOM_UPDATE_CHECK_INTERVAL_MS); precedence is this override ?? the env var ?? the hardcoded default
   * (mirrors backup.intervalMinutes above). Boot-bound: UpdateCheckWatcher is constructed ONCE at boot.
   */
  updateCheckIntervalMs?: number;
}

/**
 * One bounded entry in `platform_config`'s change history (card db1e3503): the top-level keys that
 * changed in a single write, their prior + resulting values (JSON-comparable, scoped to just the changed
 * keys — not a full-blob snapshot), who wrote it where the write surface knows ("human" today — the human
 * REST PATCH is `platform_config`'s only write surface), and when. `Db.listPlatformConfigHistory` returns
 * these newest-first, capped to a bounded ring buffer — see `Db.recordPlatformConfigChange`.
 */
export interface PlatformConfigHistoryEntry {
  id: string;
  changedKeys: string[];
  prior: Record<string, unknown>;
  next: Record<string, unknown>;
  actor: string;
  createdAt: string;
}

/** Every field of `T` individually nullable — the per-field clear sentinel a `PlatformConfigPatch`
 *  ms-keyed group accepts (card ba9ccd75): `null` on one field clears just that field, omitting a
 *  field leaves it alone, distinct from the WHOLE-GROUP `null` (below) that clears the entire group. */
type NullableFields<T> = { [K in keyof T]?: T[K] | null };

/**
 * The wire body for `PATCH /api/platform/config` (card fd55ac8a, widened by card ba9ccd75): identical to
 * `PlatformConfigOverride` except the top-level keys the Settings global-config form can blank back to
 * "inherit" — the 4 scalar toggles (`schedulerEnabled`/`coalesceAgentMessages`/
 * `maxConcurrentGates`/`maxConcurrentManagers`) and the 3 ms-keyed sub-groups its field grid writes to
 * (`rateLimit`/`watchers`/`timeouts`) — also accept an explicit `null`. Whole-group `null` is the CLEAR sentinel: "delete this
 * key from the stored override, revert to the resolved default". Within a submitted group object, each
 * field is ALSO individually nullable (card ba9ccd75): a per-field `null` clears just that field, while
 * an OMITTED field (whether at the top level or nested inside a submitted group) means "not being
 * edited, leave whatever is already persisted alone" — the PATCH handler DEEP-merges these 3 groups onto
 * the persisted override, so "omitted = leave alone" now holds uniformly at both levels. `remoteAccess`
 * (card 074e16fd) is per-field-nullable too, but its WHOLE-GROUP `null` stays rejected — only a sub-key
 * nested inside a submitted `remoteAccess` object may be `null`. Every other key (`connections`/
 * `integrations`/`companionVoiceEnabled`) has no blank-to-inherit control at all, plain optional shape.
 */
export type PlatformConfigPatch = Omit<
  PlatformConfigOverride,
  "rateLimit" | "watchers" | "timeouts" | "backup" | "gateRetry" | "harness" | "remoteAccess" | "coalesceAgentMessages" | "schedulerEnabled" | "maxConcurrentGates" | "maxConcurrentManagers" | "maxConcurrentAuditors" | "usageSampleIntervalMs" | "usageSampleRetentionDays" | "sessionFileRetentionDays" | "updateCheckIntervalMs" | "mutedBrowserNotifications" | "sharedVaultRoots"
> & {
  rateLimit?: NullableFields<RateLimitConfig> | null;
  watchers?: NullableFields<WatcherConfig> | null;
  timeouts?: NullableFields<TimeoutConfig> | null;
  backup?: NullableFields<BackupConfig> | null;
  gateRetry?: NullableFields<GateRetryConfig> | null;
  harness?: NullableFields<HarnessConfig> | null;
  /** No `| null` here, unlike the groups above — whole-group `null` stays rejected by the daemon
   *  validator (`remoteAccessPatchOverride` is NOT wrapped in `.nullable()`); only a sub-key nested
   *  inside this object may be `null` (see the type doc above). */
  remoteAccess?: NullableFields<RemoteAccessConfig>;
  coalesceAgentMessages?: boolean | null;
  schedulerEnabled?: boolean | null;
  maxConcurrentGates?: number | null;
  maxConcurrentManagers?: number | null;
  maxConcurrentAuditors?: number | null;
  usageSampleIntervalMs?: number | null;
  usageSampleRetentionDays?: number | null;
  sessionFileRetentionDays?: number | null;
  updateCheckIntervalMs?: number | null;
  /** Card 51a80b4d. Nullable like the toggles above — the Settings panel's "nothing muted" state sends
   *  the clear sentinel rather than an empty array, so an all-on config leaves no stored key behind at
   *  all. A submitted non-null list replaces the stored one wholesale (shallow, not deep-merged). */
  mutedBrowserNotifications?: BrowserNotificationKind[] | null;
  /** See PlatformConfig.sharedVaultRoots. Nullable: `null` clears the stored list (back to `[]`). */
  sharedVaultRoots?: string[] | null;
};

/**
 * How long an EXITED, TASKLESS worker (a review/spike spawn that was stopped, not auto-retired) must sit idle
 * before the automatic worktree reclaim may remove its clean worktree. ONE named value: the sweep and the
 * retire-time reclaim both read it, never a literal.
 * @decision 69b631b8 — a worker_stop'd taskless worker stays resumable for this long; do NOT shorten it
 * without re-checking the "stop idle workers, resume them when needed" operating rule.
 */
export const TASKLESS_WORKTREE_IDLE_RECLAIM_MS = 24 * 60 * 60_000;

export const PLATFORM_DEFAULTS: ResolvedConfig = {
  kanbanColumns: [
    { key: "inbox", label: "Inbox", role: "intake" },
    { key: "backlog", label: "Backlog", role: "defaultLanding" },
    { key: "todo", label: "To Do", role: "workReady" },
    { key: "in_progress", label: "In Progress", role: "active" },
    { key: "waiting", label: "Waiting", role: "parked" },
    { key: "review", label: "Review", role: "review" },
    { key: "done", label: "Done", role: "terminal" },
  ],
  permission: {
    mode: "acceptEdits",
    allow: [
      // Loom's own project-scoped task tools — safe by construction (server derives the
      // project from the session id), so always auto-approved. Without this the agent
      // would hang on a permission prompt when calling tasks_* unattended.
      "mcp__loom-tasks",
      "Bash(obsidian:*)",
      "Bash(git status:*)",
      "Bash(git log:*)",
      "Bash(git diff:*)",
    ],
    deny: [],
    // Gate-free target, 2 presses from acceptEdits (the human step) — resolves to "auto" via
    // modeAfterCyclesFromAcceptEdits. Boot itself goes DIRECTLY to that target when expressible
    // (computeBootMode, card 51926260, packages/daemon/src/pty/host.ts) rather than always booting at
    // acceptEdits and climbing — read computeBootMode's own doc rather than assuming an acceptEdits boot.
    startupModeCycles: 2,
  },
  pty: { cols: 80, rows: 24 }, // fixed geometry; viewers scale by font size (no resize). 80x24 (classic terminal size) keeps scaled text comfortably readable in tiled panes.
  sessionEnv: {
    // Keep output on the main screen so xterm scrollback retains history.
    CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: "1",
    // Mitigate the repaint-tearing artifact seen during streaming (spike finding).
    CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT: "1",
  },
  // no automated gate by default (the two-step review is the gate); cap concurrent workers at 3;
  // the cron Scheduler is OFF by default (opt-in via config or LOOM_SCHEDULER_ENABLED=1)
  orchestration: { gateCommand: "", mergeGate: "on", gateCommandTimeoutMs: 600000, ungatedLandingCheckCommand: "", reviewWorktreeExclude: [], kickoffPlanFile: "", triggerChecklists: [], ungatedLandingCheckTimeoutMs: 600000, deployCommand: "", deployCommandTimeoutMs: 120000, alertWebhookTimeoutMs: 5000, maxConcurrentWorkers: 3, maxConcurrentManagers: 3, maxConcurrentAuditors: 2, maxConcurrentGates: 1, gateRetry: { enabled: true, settleMs: 5000 }, schedulerEnabled: false, recycleAtContextRatio: 0.80, emergencyRecycleAtContextRatio: 0.90, workerContextWarnRatio: 0.60, workerContextInterruptRatio: 0.85, recycleNudgeIntervalMinutes: 20, maxUnansweredRecycleNudges: 3, managerBlindTurnMinutes: 30, recycleAtTurnsNoTelemetry: 150, idleNudgeMinutes: 45, maxUnansweredNudges: 2, idleDefaultSnoozeMinutes: 30, idleWorkerMinutes: 45, staleRequestMinutes: 1440, maxNoticesPerHour: 6, attachmentMaxBytes: 25 * 1024 * 1024, attachmentMaxCount: 10, stuckWorkerMinutes: 60, crashRecoveryMaxAttempts: 3, resumeDocFilename: "Orchestrator Log.md", rotationMarkers: [], rotationLiveCommitmentsHeading: "", rotationLiveCommitmentsFloor: 0, rotationLiveCommitmentsMarker: "", commitTrailers: "on", commitLogBody: "on", distImporterAdvisory: "auto", cardPolicies: [], tasklessGuardedPaths: [] },
  // auto-backup on by default: snapshot loom.db on boot + hourly + before a self-host restart, keep 48
  backup: { intervalMinutes: 60, keep: 48, enabled: true },
  // daemon-global platform tuning defaults (rate-limit numbers, watcher cadences, op timeouts). These
  // mirror the hardcoded module consts at each call-site; the global override (resolveConfig's 2nd arg)
  // + LOOM_* watcher env layer beneath. See RateLimitConfig/WatcherConfig/TimeoutConfig for unit docs.
  platform: {
    rateLimit: { defaultBackoffMs: 18000000, resetBufferMs: 10000, deadlineAfterResetMs: 1800000, deadlineNoResetMs: 21600000, recencyWindowMs: 21600000, exhaustedThresholdPct: 95, loopBreakerMaxRecaps: 3, loopBreakerQuickGapMs: 180000, loopBreakerBackoffBaseMs: 1800000, loopBreakerBackoffCeilingMs: 14400000 },
    watchers: { contextWatchMs: 60000, idleWatchMs: 60000, rateLimitWatchMs: 60000, usagePollMs: 60000, wakeMs: 60000, schedulerMs: 60000, reconcileMs: 10000, snapshotMs: 420000, crashRecoveryWatchMs: 60000, pollMs: 60000 },
    timeouts: { gitOpMs: 15000, gitLocalMs: 15000, gitPushMs: 45000, provisionMs: 180000, busyStaleMs: 300000, runMs: 600000 },
    // P2 authenticated-request bounds: 20s timeout, 1MB response cap, 30 req/5min per connection.
    connections: { requestTimeoutMs: 20000, maxResponseBytes: 1000000, rateLimitMax: 30, rateLimitWindowMs: 300000 },
    // NOTE: no `integrations` key here (card 3bd8ef17) — deliberately kept off `PLATFORM_DEFAULTS`, which
    // `packages/web` pulls into the browser bundle via `resolveConfig()`. See `resolveCodescapeIntegrationPath`.
    // Default false = deliver agent/human messages one-per-turn (the 2026-07-03 owner-directed fix).
    coalesceAgentMessages: false,
    // Default OFF (COMPANION_VOICE_ENABLED_DEFAULT) — companion voice provisioning is explicit opt-in.
    companionVoiceEnabled: COMPANION_VOICE_ENABLED_DEFAULT,
    // Card 51a80b4d: nothing muted by default — every attention kind still fires its browser
    // Notification, so an unset override behaves exactly as it did before the toggles existed.
    mutedBrowserNotifications: [],
    sharedVaultRoots: [],
    // Card 6f27469b: attachment GC retention window, 30 days past terminal transition.
    attachmentRetentionDays: ATTACHMENT_RETENTION_DAYS_DEFAULT,
  },
  // Access-story Phase A: OFF + loopback by default — ships inert (see RemoteAccessConfig). The
  // rateLimit default is carried here too (Phase C) so it applies the moment a human flips `enabled`
  // without also having to specify tunables — harmless while disabled.
  // @decision 4729d007 — perTokenPerMin is sized to a measured remote UI (a valid-token UI draws on it, never on
  // perIpPerMin); keep gateway/server.ts's fallback literal in sync, and do not raise perIpPerMin for UI reasons.
  remoteAccess: {
    enabled: false, bindHost: "127.0.0.1",
    rateLimit: { perIpPerMin: 120, perTokenPerMin: 600, authFailLockout: { maxAttempts: 5, windowMs: 600000, lockoutMs: 900000 } },
  },
  // Default vendor CLI (card 66b1b40d): claude, workers-only — today's behavior. See HarnessConfig.
  harness: { default: "claude", scope: "workers" },
  remoteControl: "inherit", // no override: the owner's own Claude settings decide
  docLint: true, // Pillar D vault-lint hook on by default
  // NOTE: no `codescape` key here (card 3bd8ef17) — deliberately kept off `PLATFORM_DEFAULTS`/
  // `ResolvedConfig`, which `packages/web` pulls into the browser bundle via `resolveConfig()`. The
  // per-project opt-in defaults to off via `resolveCodescapeConfig`'s own `?? false`, not this object.
  // Obsidian auto-start OFF by default: opt-in per project (a daemon-launched GUI process is deliberate).
  obsidian: { autoStart: false },
  // Python: no base-interpreter override by default — the daemon discovers python3/python/`py -3` on PATH.
  // Loom owns + provisions the shared venv on first use of a Python-backed capability (e.g. documentConversion).
  python: {},
  // Project-scoped shared memory (card 2fd9abf9): ~4000 tokens is generous for a handful of pinned notes
  // plus a sizeable related-tier slice without dominating a turn (mirrors MEMORY_RECALL_MAX_BYTES's
  // sizing rationale); topK 8 related notes considered per kickoff; maxNotes 500 unpinned notes per
  // project before LRU-by-retrieval eviction kicks in (small-corpus assumption from the design doc).
  // Card 835a8d67 — the arithmetic behind "a handful": `memory.ts`'s `MAX_TEXT_BYTES` (4000 BYTES, a
  // per-note write cap) is ~1000 estimated tokens at the ~4-bytes/token heuristic `estimateTokens` uses,
  // so `budgetTokens / ~1000 ≈ N` maxed-out notes is roughly how many the FLOOR (pinned + "never-drop")
  // tier can hold before it starts dropping — at this 4000 default, N ≈ 4. NOTE THE NUMERAL COLLISION:
  // this default and `MAX_TEXT_BYTES` are both literally `4000`, in two DIFFERENT units (tokens here,
  // bytes there) — coincidence, not a derived relationship; changing one does NOT rescale the other. See
  // `memory.ts`'s `MAX_TEXT_BYTES` comment for the reverse-direction statement of the same arithmetic.
  // duplicateReportIntervalHours default 24 (card 446d97f0): a daily sweep is frequent enough to catch a
  // fresh duplicate quickly without re-deriving the full-corpus pairing pass (see the watcher's own doc)
  // more often than the corpus can meaningfully change.
  memory: { budgetTokens: 4000, topK: 8, maxNotes: 500, duplicateReportIntervalHours: 24 },
  // Session-usage telemetry (epic c9924bcd): daemon-global sampler cadence (5m) + sample retention (90d).
  usageSampleIntervalMs: 300000,
  usageSampleRetentionDays: 90,
  sessionFileRetentionDays: 30,
  updateCheckIntervalMs: 21600000, // 6h — matches update/check.ts's DEFAULT_INTERVAL_MS (zero behavior change)
};

/**
 * Derive the session-env vars the vault preflight helper (`assets/scripts/ensure-obsidian.mjs`) reads
 * from a RESOLVED ObsidianConfig. Returns `{}` when `autoStart` is OFF (the default), so an off project's
 * resolved `sessionEnv` is BYTE-IDENTICAL to before this feature — additive-when-off, mirroring the
 * browserTesting discipline. When ON it emits `LOOM_OBSIDIAN_AUTOSTART=1` plus `LOOM_OBSIDIAN_PATH` when a
 * path override is set. (The daemon adds `LOOM_OBSIDIAN_PREFLIGHT` — the absolute helper path — at the
 * spawn seam, since that path is daemon-side and not knowable in browser-pure `shared`.)
 */
export function obsidianSessionEnv(o: ObsidianConfig): Record<string, string> {
  if (!o.autoStart) return {};
  const env: Record<string, string> = { LOOM_OBSIDIAN_AUTOSTART: "1" };
  if (o.path) env.LOOM_OBSIDIAN_PATH = o.path;
  return env;
}

/**
 * Carry the HUMAN-only base-Python override (`python.interpreterPath`) to the daemon's venv-provisioning
 * resolver via the EXISTING `sessionEnv` transport (mirrors `obsidianSessionEnv`). Emits
 * `LOOM_PYTHON_INTERPRETER` ONLY when an interpreter path is configured — otherwise `{}`, so a project that
 * never sets it has a BYTE-IDENTICAL resolved `sessionEnv` (additive-when-absent, the browserTesting
 * discipline). The daemon reads this off the session env at the spawn seam and hands it to the shared-venv
 * provisioner; it never widens the agent surface (the value is human-only by construction — the agent-facing
 * config validator rejects `python.interpreterPath`).
 */
export function pythonSessionEnv(p: PythonConfig): Record<string, string> {
  if (!p.interpreterPath) return {};
  return { LOOM_PYTHON_INTERPRETER: p.interpreterPath };
}

// --- Profiles: the resolved "who" ------------------------------------------------------

/**
 * The effective "who" for a session — an agent resolved against its (optional) Profile.
 * Sibling of ResolvedConfig: one shape the spawn path reads, produced by ONE resolver.
 */
export interface ResolvedProfile {
  /** Orchestration role; null = a plain session (today's default). */
  role: SessionRole | null;
  /** The startup prompt to inject on a NEW session — ALWAYS the agent's own prompt. */
  startupPrompt: string;
  /** Permission allowlist delta the profile contributes (layered onto the config allow at spawn). */
  allow: string[];
  /** Skill-name subset to deliver; null = deliver all (today's behavior). */
  skills: string[] | null;
  /** Model id to spawn with; null = engine default. */
  model: string | null;
  /** UI icon; null = none. */
  icon: string | null;
  /** Opt-in browser-automation: inject a per-session Playwright MCP at spawn. Backstops to false. */
  browserTesting: boolean;
  /** Opt-in document-conversion: inject a per-session markitdown MCP at spawn. Backstops to false. */
  documentConversion: boolean;
  /** Restricted-tools: append the curated dangerous native tools to `--disallowedTools` at spawn
   *  (blast-radius control for a chat-reachable Companion). Backstops to false. */
  restrictedTools: boolean;
  /** Declared no-commit role: a read-only worker whose 0-commit done auto-retires + skips the
   *  forgot-to-commit warning. NO spawn-time effect (lifecycle-only). Backstops to false. */
  noCommit: boolean;
  /** Authenticated-egress connection-id allowlist for the `authenticated_request` tool. Backstops to
   *  `[]` (NOT "all" — the secure default direction, unlike `skills`). */
  connections: string[];
  /** Opt-in confined vault-write grant for the `vault_write` tool (loom-tasks MCP) — write-only, scoped
   *  to this session's OWN project vault root. Backstops to false. */
  vaultWrite: boolean;
  /** The human-set read-only Thunderbird mail allowlist (card `dd0f334b`). Backstops to null (no mail surface). */
  mailAccess: MailAccess | null;
  /**
   * Agent-tooling P4: the profile's OWN `capabilities` grants, a RAW passthrough — mirrors
   * `connections`/`skills` (no derived merging here). Backstops to `[]`. Deliberately does NOT fold in
   * the legacy `browserTesting`/`documentConversion` booleans (those stay separate fields on this same
   * shape, exactly as before) — the two are bridged into ONE iteration list in exactly one place,
   * `buildMcpServers` (host.ts), via {@link resolveProfileCapabilities}. Bridging here too would double
   * the legacy grants wherever both this field and the booleans are read together.
   */
  capabilities: CapabilityGrant[];
  /**
   * Multi-harness epic (df1f94b0) Phase 1, card 353f6dc4: which vendor CLI a session under this rig
   * spawns as. `null` = engine default (`"claude"`) — mirrors `model`'s null-backstop shape, not a
   * boolean flag like `browserTesting`. Human-set-only (the agent-facing config validator rejects it,
   * same trust class as `gateCommand`) — never resolved from anywhere but the profile.
   */
  harness: "claude" | "codex" | null;
  /**
   * Card 2ef54430: the profile's human-only custom codex model-provider endpoint (a connection REFERENCE,
   * never a key). `null` = none (also the no-profile backstop). Only honoured when the final harness is codex.
   */
  codexProvider: CodexProvider | null;
}

/** The permanently-reserved builtin capability slugs the legacy boolean flags bridge to (P4). */
export const LEGACY_CAPABILITY_SLUGS = { browserTesting: "browser-testing", documentConversion: "document-conversion" } as const;

/**
 * Bridge a profile/session's legacy `browserTesting`/`documentConversion` booleans + its
 * `capabilities` array into ONE resolved grant list (agent-tooling P4) — the back-compat seam that lets
 * `buildMcpServers` iterate a single list while every existing profile/session row (booleans set,
 * `capabilities` unset) keeps resolving to EXACTLY its pre-P4 grants, with zero data migration. Order:
 * legacy slots first (stable, matches today's mount order), then the
 * array verbatim. Called EXACTLY ONCE per resolution (buildMcpServers) — `capabilities` itself is never
 * pre-bridged (see the field doc above), so this is the only place legacy + new merge.
 */
export function resolveProfileCapabilities(p: { browserTesting?: boolean; documentConversion?: boolean; capabilities?: CapabilityGrant[] }): CapabilityGrant[] {
  const legacy: CapabilityGrant[] = [
    ...(p.browserTesting ? [{ slug: LEGACY_CAPABILITY_SLUGS.browserTesting }] : []),
    ...(p.documentConversion ? [{ slug: LEGACY_CAPABILITY_SLUGS.documentConversion }] : []),
  ];
  return [...legacy, ...(p.capabilities ?? [])];
}

/**
 * Union two connection-id allowlists, profile order first, de-duplicated. Card `caca806c`: a landed
 * commit may never stop honouring an EXISTING profile-level grant, so the agent-level field (card
 * `caca806c`'s own new surface) is additive on top of the profile's, never a replacement for it — until
 * the fan-out migration (card `afe1bc90`) moves every profile grant onto its agents and retires this.
 */
export function unionConnections(profileConns: readonly string[], agentConns: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of [...profileConns, ...agentConns]) {
    if (!seen.has(c)) { seen.add(c); out.push(c); }
  }
  return out;
}

/**
 * Capability-grant sibling of {@link unionConnections} — de-duplicated by SLUG ALONE, profile order
 * first (Code Review round, card `caca806c` item 3): `pty/host.ts`'s `buildMcpServers` mounts one MCP
 * server per slug (`mcpServers[def.slug] = server` — last write wins), so a profile grant and an agent
 * grant for the SAME slug but DIFFERENT bound connections would otherwise both survive this union (the
 * old dedup key was `capabilityGrantKey`, slug + connectionId) and silently race for which one actually
 * gets mounted. Deliberately NOT `capabilityGrantKey` — that key stays correct for `hasNewEntry`'s
 * "is this a NEW grant" check (`profileGrants.ts`), a different question this union never asks. Profile
 * order first means a profile's own binding for a slug always wins over an agent-level one naming the
 * same slug — enforced at WRITE time too, see `agentCapabilityProfileCollisionError` (agents/validate.ts).
 */
export function unionCapabilities(profileCaps: readonly CapabilityGrant[], agentCaps: readonly CapabilityGrant[]): CapabilityGrant[] {
  const seen = new Set<string>();
  const out: CapabilityGrant[] = [];
  for (const g of [...profileCaps, ...agentCaps]) {
    if (!seen.has(g.slug)) { seen.add(g.slug); out.push(g); }
  }
  return out;
}

/**
 * Resolve an agent + its (optional) Profile into the effective spawn shape — the sibling of
 * resolveConfig for the "who". Clean separation of jobs: the **injected startup prompt ALWAYS comes
 * from the agent** (`agent.startupPrompt ?? ""`; an empty prompt = a session that boots but is inert,
 * acceptable by design); the **profile supplies role/allow/skills/model/icon** — the rig. A profile
 * carries NO prompt (its `description` is a UI-only blurb), so there is no prompt-merge.
 *
 * A null/absent profile is the BACKSTOP — it yields EXACTLY today's plain behavior: a role-null
 * session, no allow delta / skill filter / model / icon, the agent's own prompt verbatim.
 */
export function resolveProfile(
  agent: { startupPrompt: string | null; connections?: string[] | null; capabilities?: CapabilityGrant[] | null },
  profile?: Profile | null,
): ResolvedProfile {
  // The injected prompt is sourced from the agent regardless of whether a profile is present.
  const startupPrompt = agent.startupPrompt ?? "";
  // Card afe1bc90: connections/capabilities are AGENT-ONLY. The profile no longer carries either (its
  // columns are dormant); the fan-out migration (db.ts backfillProfileCredentialGrantsToAgentsOnce)
  // already moved every former profile grant onto its agents. unionConnections/unionCapabilities stay
  // exported solely for that migration.
  const agentConnections = agent.connections ?? [];
  const agentCapabilities = agent.capabilities ?? [];
  if (!profile) {
    // The backstop: a null/absent profile confers NO browser/document capability (false) — today's
    // behavior. No profile also means nothing to union with — the agent's own grants stand alone.
    return { role: null, startupPrompt, allow: [], skills: null, model: null, icon: null, browserTesting: false, documentConversion: false, restrictedTools: false, noCommit: false, connections: agentConnections, vaultWrite: false, mailAccess: null, capabilities: agentCapabilities, harness: null, codexProvider: null };
  }
  return {
    role: profile.role ?? null,
    startupPrompt,
    allow: profile.allowDelta ?? [],
    skills: profile.skills ?? null,
    model: profile.model ?? null,
    icon: profile.icon ?? null,
    // Pass the flag through when the profile sets it; backstop false for an unset/absent flag.
    browserTesting: profile.browserTesting ?? false,
    documentConversion: profile.documentConversion ?? false,
    // Restricted-tools (subtractive spawn effect: dangerous native tools → --disallowedTools). Backstop false.
    restrictedTools: profile.restrictedTools ?? false,
    // Declared no-commit role (lifecycle-only; no spawn-time effect). Backstop false.
    noCommit: profile.noCommit ?? false,
    // Authenticated-egress connection-id allowlist — the UNION of the profile's + the agent's own (see
    // above). Backstop [] (NOT "all" — the secure default).
    connections: agentConnections,
    // Confined vault-write grant for the vault_write tool. Backstop false.
    vaultWrite: profile.vaultWrite ?? false,
    // Read-only Thunderbird mail allowlist (human-set, pinned on the session). Backstop null (no mail surface).
    mailAccess: hasMailGrant(profile.mailAccess) ? profile.mailAccess! : null,
    // Registry-capability grants — the UNION of the profile's + the agent's own (see above). Backstop [].
    capabilities: agentCapabilities,
    // Multi-harness epic (df1f94b0) Phase 1: which vendor CLI to spawn. Backstop null (engine default,
    // "claude") — mirrors model's null-backstop shape, not a boolean-flag backstop.
    harness: profile.harness ?? null,
    codexProvider: profile.codexProvider ?? null,
  };
}

/**
 * Read the LOOM_IDLE_NUDGE_MINUTES env override for the idle-watchdog leash (the only one of the new
 * orchestration keys with an env var). Returned at the platform-default layer of resolveConfig, so a
 * per-project override still wins. Returns undefined when unset / blank / non-numeric so the hardcoded
 * default applies; an explicit "0" is honored as a real value (0 disables the watcher) — which is why
 * we parse explicitly instead of the `Number(...) || default` idiom (that would swallow 0). Guarded
 * for `process`-less environments (shared is also bundled into the browser web app, which never sets
 * this var). Floor-clamped to {@link IDLE_NUDGE_MINUTES_MIN} — the SAME floor the daemon's human
 * validator enforces on a per-project `idleNudgeMinutes` override (card d74086f5: this env reader used
 * to accept any finite number, including a negative one, with no floor at all).
 */
function envIdleNudgeMinutes(): number | undefined {
  const raw = typeof process !== "undefined" ? process.env?.LOOM_IDLE_NUDGE_MINUTES : undefined;
  if (raw == null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(n, IDLE_NUDGE_MINUTES_MIN) : undefined;
}

/**
 * Read the LOOM_BACKUP_INTERVAL_MINUTES env override for the auto-backup periodic cadence. Returned
 * at the platform-default layer of resolveConfig (a per-project override still wins). Mirrors
 * envIdleNudgeMinutes: undefined when unset/blank/non-numeric so the hardcoded default applies, but an
 * explicit "0" IS honored as a real value (0 disables the periodic ticker). Guarded for `process`-less
 * environments (shared is also bundled into the browser web app, which never sets this var).
 */
function envBackupIntervalMinutes(): number | undefined {
  const raw = typeof process !== "undefined" ? process.env?.LOOM_BACKUP_INTERVAL_MINUTES : undefined;
  if (raw == null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Sweep G3: read the LOOM_GATE_RETRY_ENABLED env override for the merge-gate retry master switch —
 * promoted from gate-runner.ts's module-load constant of the same shape (`!== "0"`). Returned beneath the
 * PlatformConfigOverride layer in resolveConfig (an override still wins). Mirrors envIdleNudgeMinutes:
 * undefined when unset/blank so the layer beneath applies; process-guarded for the browser-bundled `shared`.
 */
function envGateRetryEnabled(): boolean | undefined {
  const raw = typeof process !== "undefined" ? process.env?.LOOM_GATE_RETRY_ENABLED : undefined;
  if (raw == null || raw.trim() === "") return undefined;
  return raw !== "0";
}

/**
 * Sweep G3: read the LOOM_GATE_RETRY_SETTLE_MS env override for the merge-gate retry settle delay.
 * UNLIKE the old `Number(process.env...) || 5_000` module constant it replaces, an explicit "0" IS
 * honored here (not swallowed) — matching this file's established `??`-discipline (see
 * envIdleNudgeMinutes's own note on why `||` is avoided). Returned beneath the PlatformConfigOverride
 * layer in resolveConfig (an override still wins).
 */
function envGateRetrySettleMs(): number | undefined {
  const raw = typeof process !== "undefined" ? process.env?.LOOM_GATE_RETRY_SETTLE_MS : undefined;
  if (raw == null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Sweep G6: read the LOOM_UPDATE_CHECK_INTERVAL_MS env override for the update-check poll cadence.
 * Returned at the platform-default layer of resolveConfig (a platform override still wins). UNLIKE
 * envIdleNudgeMinutes/envBackupIntervalMinutes, a non-positive value (0 or negative) is treated as unset
 * (returns undefined) rather than honored — this preserves the pre-existing `Number(env) || undefined`
 * behavior at the index.ts call site this replaces (0 was never a meaningful interval here; it would
 * hand `setInterval` a 0ms tick). A positive value is then clamped to `PLATFORM_MS_BOUNDS.
 * updateCheckIntervalMs` — the SAME bound the daemon's human validator enforces on a platform-set
 * `updateCheckIntervalMs` override (card d74086f5: this env reader used to accept any positive value
 * with no floor/ceiling at all, drifting from the validator's 1h–24h range).
 */
function envUpdateCheckIntervalMs(): number | undefined {
  const raw = typeof process !== "undefined" ? process.env?.LOOM_UPDATE_CHECK_INTERVAL_MS : undefined;
  if (raw == null || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const { min, max } = PLATFORM_MS_BOUNDS.updateCheckIntervalMs;
  return Math.min(Math.max(n, min), max);
}

/**
 * §bounds watcher floor (ms): the minimum any watcher cadence may resolve to. The global override is
 * range-checked on the human path (task B's validator); but the LOOM_*_INTERVAL_MS ENV reads are not
 * validated anywhere, so we floor-clamp them HERE — a stray `LOOM_CONTEXT_WATCH_INTERVAL_MS=0` would
 * otherwise busy-loop the daemon. Mirrors the §bounds `watchers.* 5000–3600000` lower bound.
 */
const WATCHER_FLOOR_MS = 5000;

/**
 * Read a watcher-cadence `LOOM_*_INTERVAL_MS` env override (ms). Mirrors envIdleNudgeMinutes: undefined
 * when unset/blank/non-numeric so the layer beneath applies, and `process`-guarded (shared is bundled
 * into the browser, which never sets these). UNLIKE the minute helpers, an explicit "0" is NOT
 * swallowed at parse (so the env IS treated as set — `??` discipline) but is then FLOOR-CLAMPED to
 * WATCHER_FLOOR_MS so it can't busy-loop. Negatives clamp up too.
 */
function envWatcherIntervalMs(name: string): number | undefined {
  const raw = typeof process !== "undefined" ? process.env?.[name] : undefined;
  if (raw == null || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(n, WATCHER_FLOOR_MS);
}

/**
 * Resolve the daemon-global `platform` grouping. Per global value the precedence is
 * **global override ?? LOOM_* env ?? hardcoded default** — there is NO per-project layer for globals.
 * Only the watcher cadences have an env layer (floor-clamped); rateLimit + timeouts are override-or-default.
 * `??` (not `||`) so an explicit 0 in the override survives where it's meaningful (e.g. resetBufferMs).
 */
function resolvePlatform(po: PlatformConfigOverride | undefined): PlatformConfig {
  const d = PLATFORM_DEFAULTS.platform;
  // Card dfef375f round 2 item 7: the loop breaker's own CROSS-FIELD invariant — a backoff BASE above
  // its own CEILING is nonsensical config, even though stepLoopBreaker's `Math.min` already tolerates it
  // silently (every escalation step would just read as the ceiling). Clamp here rather than reject at
  // the zod layer (mcp/platform.ts) — base and ceiling are independently valid single-field values; only
  // their COMBINATION can be wrong, and a human adjusting one field at a time should never get a 400 for
  // a transient combination that a save of the OTHER field a moment later would have resolved anyway.
  const loopBreakerBackoffCeilingMs = po?.rateLimit?.loopBreakerBackoffCeilingMs ?? d.rateLimit.loopBreakerBackoffCeilingMs;
  const loopBreakerBackoffBaseMs = Math.min(
    po?.rateLimit?.loopBreakerBackoffBaseMs ?? d.rateLimit.loopBreakerBackoffBaseMs,
    loopBreakerBackoffCeilingMs,
  );
  return {
    rateLimit: {
      defaultBackoffMs: po?.rateLimit?.defaultBackoffMs ?? d.rateLimit.defaultBackoffMs,
      resetBufferMs: po?.rateLimit?.resetBufferMs ?? d.rateLimit.resetBufferMs,
      deadlineAfterResetMs: po?.rateLimit?.deadlineAfterResetMs ?? d.rateLimit.deadlineAfterResetMs,
      deadlineNoResetMs: po?.rateLimit?.deadlineNoResetMs ?? d.rateLimit.deadlineNoResetMs,
      recencyWindowMs: po?.rateLimit?.recencyWindowMs ?? d.rateLimit.recencyWindowMs,
      exhaustedThresholdPct: po?.rateLimit?.exhaustedThresholdPct ?? d.rateLimit.exhaustedThresholdPct,
      loopBreakerMaxRecaps: po?.rateLimit?.loopBreakerMaxRecaps ?? d.rateLimit.loopBreakerMaxRecaps,
      loopBreakerQuickGapMs: po?.rateLimit?.loopBreakerQuickGapMs ?? d.rateLimit.loopBreakerQuickGapMs,
      loopBreakerBackoffBaseMs,
      loopBreakerBackoffCeilingMs,
    },
    watchers: {
      contextWatchMs: po?.watchers?.contextWatchMs ?? envWatcherIntervalMs("LOOM_CONTEXT_WATCH_INTERVAL_MS") ?? d.watchers.contextWatchMs,
      idleWatchMs: po?.watchers?.idleWatchMs ?? envWatcherIntervalMs("LOOM_IDLE_WATCH_INTERVAL_MS") ?? d.watchers.idleWatchMs,
      rateLimitWatchMs: po?.watchers?.rateLimitWatchMs ?? envWatcherIntervalMs("LOOM_RATE_LIMIT_WATCH_INTERVAL_MS") ?? d.watchers.rateLimitWatchMs,
      usagePollMs: po?.watchers?.usagePollMs ?? envWatcherIntervalMs("LOOM_USAGE_POLL_INTERVAL_MS") ?? d.watchers.usagePollMs,
      wakeMs: po?.watchers?.wakeMs ?? envWatcherIntervalMs("LOOM_WAKE_INTERVAL_MS") ?? d.watchers.wakeMs,
      schedulerMs: po?.watchers?.schedulerMs ?? envWatcherIntervalMs("LOOM_SCHEDULER_INTERVAL_MS") ?? d.watchers.schedulerMs,
      reconcileMs: po?.watchers?.reconcileMs ?? envWatcherIntervalMs("LOOM_RECONCILE_INTERVAL_MS") ?? d.watchers.reconcileMs,
      snapshotMs: po?.watchers?.snapshotMs ?? envWatcherIntervalMs("LOOM_SNAPSHOT_INTERVAL_MS") ?? d.watchers.snapshotMs,
      crashRecoveryWatchMs: po?.watchers?.crashRecoveryWatchMs ?? envWatcherIntervalMs("LOOM_CRASH_RECOVERY_WATCH_INTERVAL_MS") ?? d.watchers.crashRecoveryWatchMs,
      pollMs: po?.watchers?.pollMs ?? envWatcherIntervalMs("LOOM_POLL_INTERVAL_MS") ?? d.watchers.pollMs,
    },
    timeouts: {
      gitOpMs: po?.timeouts?.gitOpMs ?? d.timeouts.gitOpMs,
      gitLocalMs: po?.timeouts?.gitLocalMs ?? d.timeouts.gitLocalMs,
      gitPushMs: po?.timeouts?.gitPushMs ?? d.timeouts.gitPushMs,
      provisionMs: po?.timeouts?.provisionMs ?? d.timeouts.provisionMs,
      busyStaleMs: po?.timeouts?.busyStaleMs ?? d.timeouts.busyStaleMs,
      runMs: po?.timeouts?.runMs ?? d.timeouts.runMs,
    },
    connections: {
      requestTimeoutMs: po?.connections?.requestTimeoutMs ?? d.connections.requestTimeoutMs,
      maxResponseBytes: po?.connections?.maxResponseBytes ?? d.connections.maxResponseBytes,
      rateLimitMax: po?.connections?.rateLimitMax ?? d.connections.rateLimitMax,
      rateLimitWindowMs: po?.connections?.rateLimitWindowMs ?? d.connections.rateLimitWindowMs,
    },
    // NOTE: no `integrations` key here (card 3bd8ef17) — `resolvePlatform` feeds `ResolvedConfig.platform`,
    // which `resolveConfig()` returns to `packages/web` too. See `resolveCodescapeIntegrationPath`.
    coalesceAgentMessages: po?.coalesceAgentMessages ?? d.coalesceAgentMessages,
    companionVoiceEnabled: po?.companionVoiceEnabled ?? d.companionVoiceEnabled,
    mutedBrowserNotifications: po?.mutedBrowserNotifications ?? d.mutedBrowserNotifications,
    sharedVaultRoots: po?.sharedVaultRoots ?? d.sharedVaultRoots,
    attachmentRetentionDays: po?.attachmentRetentionDays ?? d.attachmentRetentionDays,
  };
}

/**
 * Resolve the daemon-global `remoteAccess` block. Mirrors `resolvePlatform`: global override ?? default,
 * no per-project layer, no env layer (this is a fresh Phase A surface with no legacy env var to honor).
 */
function resolveRemoteAccess(po: PlatformConfigOverride | undefined): RemoteAccessConfig {
  const d = PLATFORM_DEFAULTS.remoteAccess;
  const resolved: RemoteAccessConfig = {
    enabled: po?.remoteAccess?.enabled ?? d.enabled,
    bindHost: po?.remoteAccess?.bindHost ?? d.bindHost,
  };
  const port = po?.remoteAccess?.port ?? d.port;
  if (port !== undefined) resolved.port = port;
  const allowedHosts = po?.remoteAccess?.allowedHosts ?? d.allowedHosts;
  if (allowedHosts !== undefined) resolved.allowedHosts = allowedHosts;
  const proxyPort = po?.remoteAccess?.proxyPort ?? d.proxyPort;
  if (proxyPort !== undefined) resolved.proxyPort = proxyPort;
  const trustedProxyOrigins = po?.remoteAccess?.trustedProxyOrigins ?? d.trustedProxyOrigins;
  if (trustedProxyOrigins !== undefined) resolved.trustedProxyOrigins = trustedProxyOrigins;
  const tls = po?.remoteAccess?.tls ?? d.tls;
  if (tls !== undefined) resolved.tls = tls;
  const rateLimit = po?.remoteAccess?.rateLimit ?? d.rateLimit;
  if (rateLimit !== undefined) resolved.rateLimit = rateLimit;
  return resolved;
}

/**
 * The single config-resolution mechanism, reused everywhere. The optional 2nd arg `platformOverride`
 * is the daemon-GLOBAL tuning override (the daemon's SQLite singleton blob); absent → platform defaults
 * + LOOM_* env = today's behavior, so every existing single-arg caller is byte-identical.
 */
/**
 * The Remote Control value one session pins at spawn: the agent's setting unless `inherit`, else the
 * project's unless `inherit`, else `null` (write nothing).
 */
export function resolveRemoteControl(
  agentSetting: RemoteControlSetting | undefined,
  projectSetting: RemoteControlSetting | undefined,
): RemoteControlPin {
  for (const s of [agentSetting, projectSetting]) if (s === "on" || s === "off") return s;
  return null;
}

/**
 * Resolve the default-harness config: project override ?? platform override ?? built-in default, per
 * field (card 66b1b40d). Pure and exported so the daemon's `resolveAgentSpawn` — whose `config` argument
 * was resolved WITHOUT a platform layer by every caller — can read BOTH layers directly instead of
 * relying on `ResolvedConfig.harness`.
 */
export function resolveHarnessConfig(
  projectOverride: ProjectConfigOverride | undefined,
  platformOverride: PlatformConfigOverride | undefined,
): HarnessConfig {
  const d = PLATFORM_DEFAULTS.harness;
  return {
    default: projectOverride?.harness?.default ?? platformOverride?.harness?.default ?? d.default,
    scope: projectOverride?.harness?.scope ?? platformOverride?.harness?.scope ?? d.scope,
  };
}

/**
 * The roles `scope:"fleet"` extends the default-harness to (card 961da6c6) — the ONE allowlist, read by BOTH the
 * `scope:"fleet"` validator refinement (`mcp/platform.ts`) and `harnessDefaultForRole` below, so they cannot diverge.
 * Today it is exactly `["worker"]`, i.e. `"fleet"` adds nothing over `"workers"` and stays rejected at write time.
 * Widening it is one role per card (each may need an owner decision); intended order, NOT a commitment: worker →
 * plain/run → manager, assistant → setup, auditor, workspace-auditor (safety doctrine — last) → platform lead.
 * @decision 961da6c6 — never widen this in an unrelated change, and never replace it with a free-form roles config
 * key: roles are the security spine, not user toggles.
 */
export const HARNESS_FLEET_ROLES: readonly SessionRole[] = ["worker"];

/** Whether the human-facing `scope:"fleet"` is meaningful yet (it is once the allowlist reaches beyond `worker`). */
export function harnessFleetScopeAvailable(): boolean {
  return HARNESS_FLEET_ROLES.some((r) => r !== "worker");
}

/**
 * The harness a role's spawn takes from the DEFAULT layer (i.e. when its Profile sets none), or
 * `undefined` for "claude / engine default" — so a resolved claude writes a NULL session column and every
 * existing spawn stays byte-identical. `scope:"workers"` applies the default to `worker` ONLY; `scope:"fleet"`
 * applies it to {@link HARNESS_FLEET_ROLES} (today the same single role, and rejected at write time until that
 * allowlist widens — card 4c4eb9af). The caller (`SessionService.defaultHarnessForSpawn`) additionally keeps a
 * codex-incompatible agent on claude (card 961da6c6) — this function knows only the role.
 */
export function harnessDefaultForRole(cfg: HarnessConfig, role: SessionRole | undefined): NonNullable<Profile["harness"]> | undefined {
  const roles: readonly SessionRole[] = cfg.scope === "fleet" ? HARNESS_FLEET_ROLES : ["worker"];
  if (role === undefined || !roles.includes(role)) return undefined;
  return cfg.default === PLATFORM_DEFAULTS.harness.default ? undefined : cfg.default;
}

export function resolveConfig(
  override: ProjectConfigOverride | undefined,
  platformOverride?: PlatformConfigOverride,
): ResolvedConfig {
  const d = PLATFORM_DEFAULTS;
  // The LOOM_IDLE_NUDGE_MINUTES / LOOM_BACKUP_INTERVAL_MINUTES env overrides apply at the platform-
  // default layer, so they must be honored even on the no-override fast path (otherwise
  // `resolveConfig(undefined)` would ignore them).
  const envIdle = envIdleNudgeMinutes();
  const envBackup = envBackupIntervalMinutes();
  if (!override) {
    const base = structuredClone(d);
    if (envIdle !== undefined) base.orchestration.idleNudgeMinutes = envIdle;
    if (envBackup !== undefined) base.backup.intervalMinutes = envBackup;
    // schedulerEnabled is daemon-GLOBAL (like backup/platform below), so it's read off the platform
    // override even on this no-(project)-override fast path.
    base.orchestration.schedulerEnabled = platformOverride?.schedulerEnabled ?? d.orchestration.schedulerEnabled;
    // maxConcurrentGates/maxConcurrentManagers are likewise daemon-GLOBAL — same reasoning as
    // schedulerEnabled above. FIX (found while wiring card 52ab5d45): this fast path used to return the
    // structuredClone(d) value for BOTH untouched, so `resolveConfig(undefined, po)` silently ignored a
    // set `po.maxConcurrentGates`/`po.maxConcurrentManagers` — the exact call the Settings global-config
    // form's "effective:" hints make (`resolveConfig(undefined, override)`), so both hints were stale
    // (always showing the default) regardless of what was actually persisted. Real spawn/gate call sites
    // were unaffected (they resolve with a real project override, hitting the full merge below, which
    // already read `platformOverride` correctly for both fields) — this only reaches the fast path.
    base.orchestration.maxConcurrentGates = platformOverride?.maxConcurrentGates ?? d.orchestration.maxConcurrentGates;
    base.orchestration.maxConcurrentManagers = platformOverride?.maxConcurrentManagers ?? d.orchestration.maxConcurrentManagers;
    base.orchestration.maxConcurrentAuditors = platformOverride?.maxConcurrentAuditors ?? d.orchestration.maxConcurrentAuditors;
    // Sweep G3: gate-retry policy is likewise daemon-GLOBAL — same fast-path fix as maxConcurrentGates
    // above (this branch used to return the structuredClone(d) value untouched by platformOverride?.gateRetry,
    // same stale-hint bug class). Precedence override ?? env ?? default, field by field.
    base.orchestration.gateRetry = {
      enabled: platformOverride?.gateRetry?.enabled ?? envGateRetryEnabled() ?? d.orchestration.gateRetry.enabled,
      settleMs: platformOverride?.gateRetry?.settleMs ?? envGateRetrySettleMs() ?? d.orchestration.gateRetry.settleMs,
    };
    // Sweep G4: backup is likewise daemon-GLOBAL — same fast-path fix as maxConcurrentGates/
    // maxConcurrentManagers above (this branch used to return the structuredClone(d) value untouched by
    // platformOverride?.backup, so resolveConfig(undefined, po) silently ignored a set po.backup, same
    // stale-hint bug the maxConcurrentManagers fix note above describes). intervalMinutes keeps its env
    // layer (envBackup, read above); keep/enabled have no env layer.
    base.backup = {
      intervalMinutes: platformOverride?.backup?.intervalMinutes ?? envBackup ?? d.backup.intervalMinutes,
      keep: platformOverride?.backup?.keep ?? d.backup.keep,
      enabled: platformOverride?.backup?.enabled ?? d.backup.enabled,
    };
    // Sweep G5 (fixes the doc/code mismatch): usageSampleIntervalMs/usageSampleRetentionDays are
    // daemon-GLOBAL and previously NEVER consulted platformOverride on either resolveConfig path despite
    // their own field docs claiming they did — same class of bug as the maxConcurrentGates/
    // maxConcurrentManagers fast-path fix above.
    base.usageSampleIntervalMs = platformOverride?.usageSampleIntervalMs ?? d.usageSampleIntervalMs;
    base.usageSampleRetentionDays = platformOverride?.usageSampleRetentionDays ?? d.usageSampleRetentionDays;
    base.sessionFileRetentionDays = platformOverride?.sessionFileRetentionDays ?? d.sessionFileRetentionDays;
    // Sweep G6: update-check poll cadence, daemon-GLOBAL with an env layer (mirrors backup.intervalMinutes).
    base.updateCheckIntervalMs = platformOverride?.updateCheckIntervalMs ?? envUpdateCheckIntervalMs() ?? d.updateCheckIntervalMs;
    // obsidian defaults OFF on this fast path → obsidianSessionEnv({autoStart:false}) is {} → base.sessionEnv
    // stays byte-identical to today (no injection). Nothing to do; left explicit for the next reader.
    // Daemon-global tuning still applies on the no-(project)-override fast path: the global override
    // (2nd arg) + LOOM_* watcher env layer beneath, so `resolveConfig(undefined, po)` honors them.
    base.platform = resolvePlatform(platformOverride);
    base.remoteAccess = resolveRemoteAccess(platformOverride);
    base.harness = resolveHarnessConfig(undefined, platformOverride);
    return base;
  }
  // Resolve the obsidian field (autoStart + optional path override), then derive its session-env so the
  // preflight helper reads it via the EXISTING sessionEnv transport. path is optional — only carried when set.
  const obsidian: ObsidianConfig = { autoStart: override.obsidian?.autoStart ?? d.obsidian.autoStart };
  const obsidianPath = override.obsidian?.path ?? d.obsidian.path;
  if (obsidianPath !== undefined) obsidian.path = obsidianPath;
  // Resolve the python field (only the optional base-interpreter override), then derive its session-env so
  // the venv-provisioning resolver reads it via the EXISTING sessionEnv transport (mirrors obsidian).
  const python: PythonConfig = {};
  const interpreterPath = override.python?.interpreterPath ?? d.python.interpreterPath;
  if (interpreterPath !== undefined) python.interpreterPath = interpreterPath;
  // Card 9f279c7b DoD-2: resolve BOTH context-recycle ratios here (once) so the emergency floor can be
  // validated against the ordinary one — an emergency floor sitting BELOW the ratio it's supposed to be
  // "harder" than is an incoherent config (it would fire the SOFTER queued nudge later than the interrupt
  // it's meant to escalate past). Clamp rather than throw: resolveConfig has no error channel today and a
  // thrown exception here would break every caller, not just the one project with a bad override. Clamping
  // makes the invariant hold BY CONSTRUCTION for every reader of the resolved config — explicit handling,
  // not a silent inversion — rather than trusting each of ContextWatcher/Settings/etc. to re-check it.
  // Skipped when either is 0 (disabled): a disabled watcher's own threshold value is moot.
  const resolvedRecycleAtContextRatio = override.orchestration?.recycleAtContextRatio ?? d.orchestration.recycleAtContextRatio;
  let resolvedEmergencyRecycleAtContextRatio = override.orchestration?.emergencyRecycleAtContextRatio ?? d.orchestration.emergencyRecycleAtContextRatio;
  if (resolvedEmergencyRecycleAtContextRatio > 0 && resolvedRecycleAtContextRatio > 0 && resolvedEmergencyRecycleAtContextRatio < resolvedRecycleAtContextRatio) {
    resolvedEmergencyRecycleAtContextRatio = resolvedRecycleAtContextRatio;
  }
  // Card dacc6d9e: the WORKER-scoped pair mirrors the manager pair's own resolve-time clamp above —
  // same reasoning (an interrupt floor sitting below the warn floor is incoherent), same skip-when-
  // disabled exception.
  const resolvedWorkerContextWarnRatio = override.orchestration?.workerContextWarnRatio ?? d.orchestration.workerContextWarnRatio;
  let resolvedWorkerContextInterruptRatio = override.orchestration?.workerContextInterruptRatio ?? d.orchestration.workerContextInterruptRatio;
  if (resolvedWorkerContextInterruptRatio > 0 && resolvedWorkerContextWarnRatio > 0 && resolvedWorkerContextInterruptRatio < resolvedWorkerContextWarnRatio) {
    resolvedWorkerContextInterruptRatio = resolvedWorkerContextWarnRatio;
  }
  return {
    kanbanColumns: override.kanbanColumns ?? structuredClone(d.kanbanColumns),
    permission: {
      mode: override.permission?.mode ?? d.permission.mode,
      // UNION (not replace) the override allowlist onto the baseline, deduped + order-preserving. The
      // baseline allow (mcp__loom-tasks + git globs) is LOAD-BEARING — it stops the unattended
      // permission-prompt hang, and the spawn path does NOT re-add it. A project that customizes `allow`
      // to add one glob must keep the baseline, so we merge instead of substituting. When the override
      // sets no allow this is a deduped copy of the (duplicate-free) baseline = byte-identical to before.
      allow: [...new Set([...d.permission.allow, ...(override.permission?.allow ?? [])])],
      deny: override.permission?.deny ?? [...d.permission.deny],
      startupModeCycles: override.permission?.startupModeCycles ?? d.permission.startupModeCycles,
    },
    pty: {
      cols: override.pty?.cols ?? d.pty.cols,
      rows: override.pty?.rows ?? d.pty.rows,
    },
    // obsidian-derived env goes LAST so the dedicated `obsidian` config field is authoritative over a
    // manually-set sessionEnv key (when autoStart is OFF this spread is `{}` → byte-identical to before).
    sessionEnv: { ...d.sessionEnv, ...(override.sessionEnv ?? {}), ...obsidianSessionEnv(obsidian), ...pythonSessionEnv(python) },
    orchestration: {
      gateCommand: override.orchestration?.gateCommand ?? d.orchestration.gateCommand,
      mergeGate: override.orchestration?.mergeGate ?? d.orchestration.mergeGate,
      ...((override.orchestration?.mergeGateInterval ?? d.orchestration.mergeGateInterval) === undefined ? {} : { mergeGateInterval: (override.orchestration?.mergeGateInterval ?? d.orchestration.mergeGateInterval) as number }),
      // Card d9332365/3e92e23b: same precedence shape as mergeGateInterval immediately above — override
      // ?? default, no env/platform layer. Both default "on" (byte-identical to today's behavior).
      commitTrailers: override.orchestration?.commitTrailers ?? d.orchestration.commitTrailers,
      commitLogBody: override.orchestration?.commitLogBody ?? d.orchestration.commitLogBody,
      distImporterAdvisory: override.orchestration?.distImporterAdvisory ?? d.orchestration.distImporterAdvisory,
      // Card 78a9ae1c: human-only card policies; a corrupt stored value degrades to the default empty list.
      cardPolicies: (() => { const p = parseCardPolicies(override.orchestration?.cardPolicies); return p.ok ? p.policies : structuredClone(d.orchestration.cardPolicies); })(),
      tasklessGuardedPaths: (() => { const p = parseTasklessGuardedPaths(override.orchestration?.tasklessGuardedPaths); return p.ok ? p.paths : []; })(),
      // Per-project timeout pairing gateCommand (no env layer). `??` so an explicit value survives.
      gateCommandTimeoutMs: override.orchestration?.gateCommandTimeoutMs ?? d.orchestration.gateCommandTimeoutMs,
      // Card bd9a483b: the interval-skip safety-net check + its paired timeout — same resolution shape as
      // gateCommand/gateCommandTimeoutMs, no env layer, no cadence-changing semantics of its own.
      ungatedLandingCheckCommand: override.orchestration?.ungatedLandingCheckCommand ?? d.orchestration.ungatedLandingCheckCommand,
      ungatedLandingCheckTimeoutMs: override.orchestration?.ungatedLandingCheckTimeoutMs ?? d.orchestration.ungatedLandingCheckTimeoutMs,
      reviewWorktreeExclude: override.orchestration?.reviewWorktreeExclude ?? d.orchestration.reviewWorktreeExclude,
      kickoffPlanFile: override.orchestration?.kickoffPlanFile ?? d.orchestration.kickoffPlanFile,
      triggerChecklists: (() => { const p = parseTriggerChecklists(override.orchestration?.triggerChecklists); return p.ok ? p.checklists : []; })(),
      // Scoped per-project deploy (mirrors gateCommand's resolution exactly).
      deployCommand: override.orchestration?.deployCommand ?? d.orchestration.deployCommand,
      // Per-project timeout pairing deployCommand (no env layer). `??` so an explicit value survives.
      deployCommandTimeoutMs: override.orchestration?.deployCommandTimeoutMs ?? d.orchestration.deployCommandTimeoutMs,
      // Optional + absent by default (d has none): the override value or undefined (no external delivery).
      alertWebhook: override.orchestration?.alertWebhook ?? d.orchestration.alertWebhook,
      // Per-project timeout pairing alertWebhook (no env layer). `??` so an explicit value survives.
      alertWebhookTimeoutMs: override.orchestration?.alertWebhookTimeoutMs ?? d.orchestration.alertWebhookTimeoutMs,
      maxConcurrentWorkers: override.orchestration?.maxConcurrentWorkers ?? d.orchestration.maxConcurrentWorkers,
      // Fleet-wide scheduler cap (card 52ab5d45): daemon-GLOBAL like maxConcurrentGates below — a
      // per-project override is intentionally ignored here, not read (the cron Scheduler is ONE
      // daemon-wide service, never scoped to a specific project — see the field's own doc).
      maxConcurrentManagers: platformOverride?.maxConcurrentManagers ?? d.orchestration.maxConcurrentManagers,
      // Sweep G2: separate daemon-GLOBAL auditor budget, same resolution shape as maxConcurrentManagers
      // above — no per-project layer to consult at all (see OrchestrationConfig.maxConcurrentAuditors).
      maxConcurrentAuditors: platformOverride?.maxConcurrentAuditors ?? d.orchestration.maxConcurrentAuditors,
      // Daemon-GLOBAL (no per-project layer, like backup/platform below): the platform override (2nd
      // arg) wins over the default. A stale per-project `orchestration.schedulerEnabled` (accepted
      // before this field moved to PlatformConfigOverride) is intentionally ignored here, not read.
      schedulerEnabled: platformOverride?.schedulerEnabled ?? d.orchestration.schedulerEnabled,
      // Host-load guard (card 301d8c01): daemon-GLOBAL like schedulerEnabled — a per-project override
      // is intentionally ignored here, not read (see the field's own doc for why host contention isn't
      // a per-project concern).
      maxConcurrentGates: platformOverride?.maxConcurrentGates ?? d.orchestration.maxConcurrentGates,
      // Sweep G3: merge-gate retry policy — daemon-GLOBAL like maxConcurrentGates above (no per-project
      // layer; a per-project ProjectConfigOverride.orchestration has no gateRetry key at all), precedence
      // override ?? env ?? default (mirrors watchers.*Ms). Read IDENTICALLY to the fast path above.
      gateRetry: {
        enabled: platformOverride?.gateRetry?.enabled ?? envGateRetryEnabled() ?? d.orchestration.gateRetry.enabled,
        settleMs: platformOverride?.gateRetry?.settleMs ?? envGateRetrySettleMs() ?? d.orchestration.gateRetry.settleMs,
      },
      recycleAtContextRatio: resolvedRecycleAtContextRatio,
      // Emergency floor (card 9f279c7b) — resolved + clamped above, alongside recycleAtContextRatio, so
      // the ordering invariant (emergency ≥ ordinary, when both active) holds for every reader.
      emergencyRecycleAtContextRatio: resolvedEmergencyRecycleAtContextRatio,
      // Worker-scoped pair (card dacc6d9e) — resolved + clamped above, same ordering invariant as the
      // manager pair just above (interrupt ≥ warn, when both active).
      workerContextWarnRatio: resolvedWorkerContextWarnRatio,
      workerContextInterruptRatio: resolvedWorkerContextInterruptRatio,
      // Context-recycle re-nudge cadence + escalation cap (per-project, no env layer). `??` so an explicit
      // value (incl. 0) survives the merge — mirrors maxUnansweredNudges below.
      recycleNudgeIntervalMinutes: override.orchestration?.recycleNudgeIntervalMinutes ?? d.orchestration.recycleNudgeIntervalMinutes,
      maxUnansweredRecycleNudges: override.orchestration?.maxUnansweredRecycleNudges ?? d.orchestration.maxUnansweredRecycleNudges,
      // `??` (not `||`) so an explicit 0 (disables the manager blind-turn watchdog) survives the merge.
      managerBlindTurnMinutes: override.orchestration?.managerBlindTurnMinutes ?? d.orchestration.managerBlindTurnMinutes,
      recycleAtTurnsNoTelemetry: override.orchestration?.recycleAtTurnsNoTelemetry ?? d.orchestration.recycleAtTurnsNoTelemetry,
      // Precedence: per-project override > LOOM_IDLE_NUDGE_MINUTES env > hardcoded default. `??` (not
      // `||`) so an explicit 0 at any layer is preserved (0 disables the watcher).
      idleNudgeMinutes: override.orchestration?.idleNudgeMinutes ?? envIdle ?? d.orchestration.idleNudgeMinutes,
      maxUnansweredNudges: override.orchestration?.maxUnansweredNudges ?? d.orchestration.maxUnansweredNudges,
      idleDefaultSnoozeMinutes: override.orchestration?.idleDefaultSnoozeMinutes ?? d.orchestration.idleDefaultSnoozeMinutes,
      // `??` (not `||`) so an explicit 0 (disables the idle-worker watcher) survives the merge.
      idleWorkerMinutes: override.orchestration?.idleWorkerMinutes ?? d.orchestration.idleWorkerMinutes,
      // `??` (not `||`) so an explicit 0 (disables the stale-Request watchdog) survives the merge.
      staleRequestMinutes: override.orchestration?.staleRequestMinutes ?? d.orchestration.staleRequestMinutes,
      // Card 59fa6403 — notice rate limit. `??` so an explicit 0 ("never allowed") survives the merge
      // rather than falling back to the default; there is no "unlimited" sentinel.
      maxNoticesPerHour: override.orchestration?.maxNoticesPerHour ?? d.orchestration.maxNoticesPerHour,
      // Card 432765ab — attachment caps. `??` so an explicit value (incl. 0 for the count) survives.
      attachmentMaxBytes: override.orchestration?.attachmentMaxBytes ?? d.orchestration.attachmentMaxBytes,
      attachmentMaxCount: override.orchestration?.attachmentMaxCount ?? d.orchestration.attachmentMaxCount,
      // `??` (not `||`) so an explicit 0 (disables the watcher) survives the merge.
      stuckWorkerMinutes: override.orchestration?.stuckWorkerMinutes ?? d.orchestration.stuckWorkerMinutes,
      // Crash-recovery auto-resume cap (0 disables the watcher). `??` so an explicit 0 survives.
      crashRecoveryMaxAttempts: override.orchestration?.crashRecoveryMaxAttempts ?? d.orchestration.crashRecoveryMaxAttempts,
      // Resume-doc basename (card c1f2f095). `??` so an explicit override survives; an empty string is
      // treated as "unset" by the resolver (resolveResumeDocPath), not by this merge.
      resumeDocFilename: override.orchestration?.resumeDocFilename ?? d.orchestration.resumeDocFilename,
      // Card 1069c8e1 — per-seat rotation-integrity data. Plain `??` here (a normal per-project override
      // fully replaces the default, same as every other field in this block): the ADDITIVE-ONLY
      // asymmetry (agent patches may only grow these, never shrink them) is a config-WRITE-time guard
      // (see mergeConfigOverride's additiveOnlyRotationGuard), not a read-time resolution rule — by the
      // time resolveConfig runs, the stored override already reflects whatever write-time policy applied.
      rotationMarkers: override.orchestration?.rotationMarkers ?? d.orchestration.rotationMarkers,
      rotationLiveCommitmentsHeading: override.orchestration?.rotationLiveCommitmentsHeading ?? d.orchestration.rotationLiveCommitmentsHeading,
      rotationLiveCommitmentsFloor: override.orchestration?.rotationLiveCommitmentsFloor ?? d.orchestration.rotationLiveCommitmentsFloor,
      rotationLiveCommitmentsMarker: override.orchestration?.rotationLiveCommitmentsMarker ?? d.orchestration.rotationLiveCommitmentsMarker,
    },
    // Daemon-global (no per-project override): platform override (2nd arg) ?? env ?? default, mirroring
    // resolvePlatform's watcher-cadence precedence. `??` (not `||`) so an explicit 0 is preserved (0
    // disables the periodic ticker / retains everything, whichever field is meaningfully 0).
    backup: {
      intervalMinutes: platformOverride?.backup?.intervalMinutes ?? envBackup ?? d.backup.intervalMinutes,
      keep: platformOverride?.backup?.keep ?? d.backup.keep,
      enabled: platformOverride?.backup?.enabled ?? d.backup.enabled,
    },
    // Daemon-global (no per-project layer): global override (2nd arg) ?? LOOM_* watcher env ?? default.
    platform: resolvePlatform(platformOverride),
    // Daemon-global (no per-project layer): global override (2nd arg) ?? default. See RemoteAccessConfig.
    remoteAccess: resolveRemoteAccess(platformOverride),
    // Project override ?? platform override (2nd arg) ?? default — see resolveHarnessConfig.
    harness: resolveHarnessConfig(override, platformOverride),
    remoteControl: override.remoteControl ?? d.remoteControl,
    docLint: override.docLint ?? d.docLint,
    // NOTE: no `codescape` key here (card 3bd8ef17) — this return value IS `ResolvedConfig`, which
    // `packages/web` gets back from `resolveConfig()` too. See `resolveCodescapeConfig`.
    obsidian,
    python,
    // Clamped to MEMORY_CONFIG_MAX (bounds hardening): an accidental memory_write-in-a-loop or a
    // pathological override/platform-default value can never bloat every kickoff or grow the DB unbounded.
    memory: {
      budgetTokens: Math.min(override.memory?.budgetTokens ?? d.memory.budgetTokens, MEMORY_CONFIG_MAX.budgetTokens),
      topK: Math.min(override.memory?.topK ?? d.memory.topK, MEMORY_CONFIG_MAX.topK),
      maxNotes: Math.min(override.memory?.maxNotes ?? d.memory.maxNotes, MEMORY_CONFIG_MAX.maxNotes),
      duplicateReportIntervalHours: Math.min(
        override.memory?.duplicateReportIntervalHours ?? d.memory.duplicateReportIntervalHours,
        MEMORY_CONFIG_MAX.duplicateReportIntervalHours,
      ),
    },
    // Daemon-global (no per-project layer): the session-usage sampler cadence + retention. Sweep G5 fixes
    // the doc/code mismatch — these previously fell straight to the platform default here, never actually
    // consulting `platformOverride` despite the field's own doc claiming they did. HUMAN-only; not in
    // ProjectConfigOverride, so an agent override can't reach them.
    usageSampleIntervalMs: platformOverride?.usageSampleIntervalMs ?? d.usageSampleIntervalMs,
    usageSampleRetentionDays: platformOverride?.usageSampleRetentionDays ?? d.usageSampleRetentionDays,
    sessionFileRetentionDays: platformOverride?.sessionFileRetentionDays ?? d.sessionFileRetentionDays,
    // Sweep G6: update-check poll cadence, daemon-global with an env layer (mirrors backup.intervalMinutes
    // above). `??` so an explicit 0 from the override would be preserved, though the validator's 1h floor
    // makes that unreachable via the human PATCH path in practice.
    updateCheckIntervalMs: platformOverride?.updateCheckIntervalMs ?? envUpdateCheckIntervalMs() ?? d.updateCheckIntervalMs,
  };
}
