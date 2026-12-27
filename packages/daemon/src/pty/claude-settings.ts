import fs from "node:fs";
import path from "node:path";
import type { PermissionPolicy } from "@loom/shared";
import { LOOM_HOME, BASH_LOOM_HOME_GUARD_SCRIPT, SETTINGS_DIR, RELAY_SCRIPT, VAULT_LINT_SCRIPT, DECISION_RECORDS_SCRIPT, DECISION_RECORDS_DEDUPE_DIR, COMMENT_ANCHOR_LINT_SCRIPT, PORT } from "../paths.js";
import { WATCHED_TOOLS } from "./tool-attribution.js";
import { canonicalizeExistingPath, comparisonKey } from "../projects/repos.js";
import { claudeAbsoluteRules, assertGlobSafeRoot } from "./permission-rules.js";
import { LOOM_HOME_REAL_UNFOLDED } from "./loom-home-deny.js";

/** @decision d15c9f36 — derived from `tool-attribution.ts`'s `WATCHED_TOOLS`, the single source for both
 *  this matcher and `WATCHED_TOOL_NAMES` — widen `WATCHED_TOOLS`, not this string. See record. */
export const PRE_TOOL_USE_ATTRIBUTION_MATCHER = WATCHED_TOOLS.map(({ tool, server }) => `mcp__${server}__${tool}`).join("|");

/** @decision sha:751b81b9 — overrides both resume-gate env thresholds so the CLI's "resume from
 *  summary" gate never renders (default choice force-compacted 3 managers at once, 2026-07-10).
 *
 *  Two independent layers — never rely on this override alone; keep host.ts's verify-retry as fallback.
 *  Do not lower either threshold back toward a value a real session could reach, either. */
const RESUME_GATE_ENV_OVERRIDE: Record<string, string> = {
  // ~100 years — no real session is ever that old; suppresses the gate via the age check alone.
  CLAUDE_CODE_RESUME_THRESHOLD_MINUTES: String(60 * 24 * 365 * 100),
  // Comfortably above any real context window; suppresses the gate via the token check too.
  CLAUDE_CODE_RESUME_TOKEN_THRESHOLD: "999999999",
};

/** The engine tools that run a shell command: what the LOOM_HOME guard hook is matched on.
 *  @decision 8bac2cd7 — a new engine tool that runs a shell command is added HERE (tests import it). */
export const SHELL_GUARD_TOOLS: readonly string[] = ["Bash", "PowerShell", "Monitor"];
export const SHELL_GUARD_MATCHER = SHELL_GUARD_TOOLS.join("|");

/** @decision 9c03f5a6 — BEST-EFFORT reverse-engineered suppression of Claude Code's auto-mode
 *  entry-warning dialog; the settings-scope mapping was never confirmed against a real CLI. Purely
 *  additive (a wrong guess no-ops). Do not treat as a replacement for the gate-free boot recipe. */
const AUTO_MODE_ENTRY_WARNING_OVERRIDE = { skipAutoPermissionPrompt: true } as const;

/** @decision 462c4ae8 — the DOCUMENTED key that turns off `/auto-mode-setup` and its "Teach auto mode about
 *  your environment?" consent offer (Enter on it = a scan + a write to ~/.claude/settings.json). Written per
 *  session here ONLY, never to the user's real settings; whether `--settings` honors it is UNVERIFIED. */
const AUTO_MODE_SETUP_OFFER_OVERRIDE = { skillOverrides: { "auto-mode-setup": "off" } } as const;

/**
 * Card 1e4f6dba — the roles whose per-session settings pin the harness's auto-compaction OFF.
 * Exactly the roles Loom's context machinery recycles instead of letting the harness compact: `manager`
 * (context-watcher's ratio nudge → recycle) and `worker` (the `[loom:worker-context-high]` warn → the
 * owning manager's `worker_recycle`). Without the pin, a stock install (no owner-level
 * `autoCompactEnabled:false`) compacts silently at the harness's own per-model window (≈400K on 1M
 * models) and Loom's recycle ratio never fires.
 * @decision 1e4f6dba — platform Lead and assistant (Companion) are DELIBERATELY excluded: the Lead is
 * human-driven and claude Leads are unwatched by the ratio watcher; a Companion has no recycle path, so
 * compaction is its only relief valve. Do not "complete" this list without a recycle path for the role.
 */
export function pinsAutoCompactOff(role: string | undefined): boolean {
  return role === "manager" || role === "worker";
}

/**
 * Card 75a5c5ef — whether a session's per-session settings pin the harness's own auto-memory OFF: every
 * Loom-spawned (role-bearing) session, never a plain session. Loom's project memory is the one memory
 * store for these sessions; the harness's per-repo auto-memory directory is shared by every worktree of a
 * repo, goes stale, and costs prompt tokens on every spawn.
 */
export function pinsAutoMemoryOff(role: string | null | undefined): boolean {
  return !!role;
}

/** @decision ea2fbcca — validates settings.hooks shape in-process; do not shell out to `claude doctor`
 *  instead (measured to exit 0 on an invalid file, 3 CLI versions × 2 arms). Models only the ONE
 *  nesting-depth invariant the 2026-08-25 incident violated — do not widen to chase the CLI's full schema. */
export function hooksShapeViolations(hooksObj: unknown): string[] {
  const errors: string[] = [];
  if (typeof hooksObj !== "object" || hooksObj === null) return ["settings.hooks is not an object"];
  for (const [event, groups] of Object.entries(hooksObj as Record<string, unknown>)) {
    if (!Array.isArray(groups)) { errors.push(`${event}: not an array of groups (got ${typeof groups})`); continue; }
    groups.forEach((group, gi) => {
      if (typeof group !== "object" || group === null) {
        errors.push(`${event}[${gi}]: group is not an object`);
        return;
      }
      const g = group as Record<string, unknown>;
      if ("matcher" in g && typeof g.matcher !== "string") {
        errors.push(`${event}[${gi}]: matcher present but not a string`);
      }
      if (!Array.isArray(g.hooks)) {
        errors.push(`${event}[${gi}]: group.hooks is not an array (got ${JSON.stringify(g.hooks)})`);
        return;
      }
      g.hooks.forEach((h: unknown, hi: number) => {
        const shapeOk = typeof h === "object" && h !== null
          && (h as Record<string, unknown>).type === "command"
          && typeof (h as Record<string, unknown>).command === "string";
        if (!shapeOk) {
          errors.push(`${event}[${gi}].hooks[${hi}]: not { type: "command", command: <string> } (got ${JSON.stringify(h)})`);
        }
      });
    });
  }
  return errors;
}

/** @decision ea2fbcca — REFUSE (throw), never write/hand back a bad settings file: the CLI's own
 *  detector is a BLOCKING dialog in an unattended session, indistinguishable from a hung spawn until a
 *  human attaches. Called TWICE — pre-write on the in-memory object, and on a read-back of disk. */
export function assertValidHooksShape(hooksObj: unknown, context: string): void {
  const violations = hooksShapeViolations(hooksObj);
  if (violations.length) {
    console.error(`[pty][settings-invalid] ${context} — refusing: settings.hooks failed shape validation:\n  ${violations.join("\n  ")}`);
    throw new Error(`${context}: generated settings.hooks is invalid — refusing to hand a spawn a file the CLI would silently reject (see daemon log): ${violations.join("; ")}`);
  }
}

/**
 * Write the per-session --settings file: the hooks that relay back to the daemon, plus the
 * resolved permission policy. SessionStart captures the engine id; UserPromptSubmit/Stop/
 * StopFailure drive the busy state machine (rising/falling edges). A gate-free `mode` (see
 * `computeBootMode`, host.ts, for which one) + allowlist avoids the "Bypass Permissions mode"
 * acceptance gate that --dangerously-skip-permissions triggers. (All behaviors validated in the spike.)
 *
 * PreToolUse (card cd0c7fee, widened by card d15c9f36) is ALWAYS wired too, matcher-scoped to the
 * write/action tools named in `tool-attribution.ts`'s `WATCHED_TOOLS` (see `PRE_TOOL_USE_ATTRIBUTION_MATCHER`)
 * — feeds PtyHost's sub-agent-call correlation queue. A tool call outside that set (including every read
 * tool) never fires this hook, so an absent `ATTRIBUTION:` label downstream is never proof of a main-turn
 * call — it is equally consistent with an unwatched tool, an expired/ambiguous correlation window, or a
 * genuine main-turn call (see `WATCHED_TOOLS`'s own doc and card aed28554 for the measured false-positive
 * race). Advisory/observational only, same as the vault-lint PostToolUse below — it never blocks or denies.
 *
 * SubagentStart/SubagentStop (card 8d158088, cross-check redesigned by card e6ef5062) are ALSO ALWAYS
 * wired, with NO matcher (their matcher field filters by `agent_type`; the drift cross-check wants every
 * subagent, regardless of type) — together they give PtyHost a per-session LIVE sub-agent count, which is
 * what makes the drift tell actually discriminate (see SubagentDriftTracker's own doc in
 * tool-attribution.ts for the mechanism). Advisory/observational only, same posture as PreToolUse above:
 * neither blocks a subagent from starting or stopping.
 *
 * When `vaultPath` is given, a PostToolUse hook (matcher Write|Edit) runs the mechanical vault-lint on
 * .md writes under that vault (Pillar D). `vaultPath` genuinely needs a real vault to lint, so this stays
 * gated on the path itself rather than on the `docLint` flag below — a project with docLint on but no
 * vault configured correctly never gets this hook (nothing to lint). Advisory only — it never blocks.
 *
 * Card 67621894: a SEPARATE PostToolUse Write|Edit hook runs `comment-anchor-lint.mjs` in its per-file
 * `--hook` mode (never a repo-wide scan — see that script's own doc for the whole-repo cost this
 * deliberately avoids), scoped to just the ONE file a Write/Edit just touched — gated on the explicit
 * `docLint` param (see {@link SpawnOpts.docLint} in host.ts) AND `repoPath` (a caller that omits
 * `repoPath` entirely never gets this hook wired). Card 03fbb126: the lint is layout-agnostic — any JS/TS
 * file the session writes is in scope, whatever the project's directory layout — and the script itself
 * walks `repoPath` UP to the nearest `.git` before resolving `docs/<kind>` (same as the store gate below).
 *
 * @decision d92ec82b — do not re-couple this gate
 * to `vaultPath` truthiness: that reintroduces a docLint-on/no-vault project silently losing this
 * source-file lint, even though the hook never touches vault content. Advisory only — never blocks.
 *
 * A PostToolUse hook (matcher Read) runs `decision-records.mjs`, which appends any complete,
 * out-of-band decision record anchored in the range a `Read` call actually returned, so a range that
 * slices through a long comment block never delivers a fragment of a record without the rest of it.
 * Advisory only, same posture as vault-lint above — it never blocks a `Read`.
 *
 * Card 5244adc2 (the remaining half of `661b7d46` DoD-2's "no injection, no overhead"): this hook group
 * is wired ONLY when `repoPath` resolves to a project that has adopted at least one of the three record
 * stores (see `anyDecisionRecordStoreExists` below, which — since card a4760fc8 — actually mirrors
 * `decision-records.mjs`'s own runtime resolution in full: walk up to the nearest `.git`, THEN check for
 * a store there, exactly as that script's own `findRepoRoot` + `anyStoreExists` pair do; keep both in
 * sync). `repoPath` OMITTED falls back to the pre-5244adc2 behavior of always wiring the hook, so every
 * existing caller stays byte-identical.
 *
 * @decision 5244adc2 — a
 * session already LIVE when the first store appears is NOT rewired until its own next resume — an
 * accepted, documented gap, not a bug.
 *
 * `hookToken` (card a2407ed4) rides as a 4th argv on the relay command, alongside the sessionId/port
 * already there — `hook-relay.mjs` forwards it in the POST body, and `/internal/hook` requires it to
 * match the target session's own `Live.hookToken` before a hook is processed. It is REQUIRED (not
 * optional) so a caller can never accidentally omit it and silently reopen the zero-token gap; see
 * `PtyHost.verifyHookToken`'s doc for exactly what this does and does not close. Placed BEFORE the
 * optional `vaultPath`/`repoPath` — TypeScript disallows a required param after an optional one.
 */
/** @decision 016ee373 — the CLI's ACTUALLY-accepted `--permission-mode` values, probe-verified
 *  against 2.1.246; VERSION-PINNED, re-verify via `claude --help` on a newer CLI. Do NOT hand-copy
 *  this list elsewhere — `writeSessionSettings` and host.ts's DIRECT_BOOT_MODES both import this type. */
export type CliPermissionMode = "acceptEdits" | "auto" | "bypassPermissions" | "manual" | "dontAsk" | "plan";

/**
 * Card 016ee373 — `PermissionPolicy["mode"]` still permits `"default"` (Loom's own config-facing name for
 * the CLI's unlabeled normal mode), but the CLI itself has no `"default"` choice — its own name for that
 * mode is `"manual"` (confirmed via `claude --help`, see {@link CliPermissionMode}'s own doc). Decision
 * recorded here (card 016ee373 DoD-2, option (a)): map at THIS boundary rather than removing `"default"`
 * from `PermissionPolicy["mode"]` — removing it would be a config-contract change, and a live write path
 * already accepts `"default"` today (`packages/daemon/src/mcp/platform.ts`'s `permissionOverride` zod
 * schema), so a stored project config carrying `"default"` cannot be ruled out. Every other
 * `PermissionPolicy["mode"]` value already IS a {@link CliPermissionMode} member and passes through
 * unchanged.
 */
export function toCliPermissionMode(mode: PermissionPolicy["mode"]): CliPermissionMode {
  return mode === "default" ? "manual" : mode;
}

/**
 * Card 5244adc2 — the decision-record store kinds this daemon-side gate checks for under `docs/<kind>`.
 * Deliberately duplicated from `decision-records.mjs`'s own `anyStoreExists` (assets/decision-records.mjs)
 * rather than imported: that script ships as a standalone asset invoked via a bare `node <path>` spawn
 * (see DECISION_RECORDS_SCRIPT), independent of this package's compiled `dist/` — it has no way to import
 * from here, and this daemon-side copy exists purely to decide whether to WIRE the hook at all, not to
 * replace that script's own runtime bail (which stays, see its own doc, as the backstop for a store
 * deleted mid-session — DoD-5 on card 5244adc2). Same shape-drift risk as `PRE_TOOL_USE_ATTRIBUTION_MATCHER`
 * above — and card 0635f545's `test/decision-records.mjs` pins this list against the asset's own literal
 * store-kind checks (parsed out of `anyStoreExists`'s source text, since that asset can't be imported —
 * see the test's own comment) so a divergence fails loudly instead of silently. Exported for exactly that
 * test to import; still no PRODUCTION-code coupling between the two files. Keep in sync with that script's
 * own `FLAT_STORES` + investigations-dir check if either ever changes.
 */
export const DECISION_RECORD_STORE_KINDS: readonly string[] = ["adr", "decisions", "investigations"];

/** Card a4760fc8 — mirrors `decision-records.mjs`'s own `findRepoRoot` exactly (same doc there):
 *  walk UP from `startDir` looking for a `.git` ENTRY (dir or FILE — a git worktree's `.git` is a file,
 *  and `fs.existsSync` doesn't distinguish, so this recognizes either without extra logic), stopping at
 *  the first one found. Returns `null` if the walk reaches a filesystem root with no `.git` anywhere
 *  above `startDir` (never throws). Duplicated here rather than imported for the same "assets ship
 *  standalone" reason `DECISION_RECORD_STORE_KINDS` above is duplicated rather than imported — this
 *  daemon-side copy exists purely to decide whether to WIRE the hook, and it must resolve the SAME root
 *  the runtime script resolves at read time, or the two can disagree (see `anyDecisionRecordStoreExists`
 *  below for exactly what disagreeing looked like before this card). */
function findGitRootUpward(startDir: string): string | null {
  let dir = startDir;
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Card a4760fc8 — first walks `cwd` UP to the nearest `.git` (via `findGitRootUpward` above), THEN checks
 * for a record store there; falls back to checking `cwd` ITSELF when no `.git` is found anywhere above it
 * (preserves the pre-a4760fc8 behavior for that case — e.g. a freshly `project_init`'d vault-only folder
 * that the vault auto-committer hasn't `git init`'d yet).
 *
 * @decision a4760fc8 — never check `docs/<kind>` directly under the passed `cwd` without the walk-up first.
 */
function anyDecisionRecordStoreExists(cwd: string): boolean {
  const repoRoot = findGitRootUpward(cwd) ?? cwd;
  return DECISION_RECORD_STORE_KINDS.some((kind) => fs.existsSync(path.join(repoRoot, "docs", kind)));
}

export function writeSessionSettings(
  sessionId: string,
  // Card 51926260: `mode` is the CLI-accepted `CliPermissionMode`, not the narrower `PermissionPolicy["mode"]`
  // — the caller may pass the session's DIRECTLY-computed boot target (e.g. "auto", not one of
  // PermissionPolicy.mode's literals) here, and this must stay byte-consistent with whatever
  // `--permission-mode` value the same call's `buildSpawnArgs` receives (see host.ts's createPty,
  // computeBootMode). Card 016ee373 narrowed this from a bare `string` to `CliPermissionMode` so an
  // unaccepted value is now a compile-time error, not just a documented invariant — callers normalize a
  // raw `PermissionPolicy["mode"]` through {@link toCliPermissionMode} first. This function only ever reads
  // `.mode`/`.allow`/`.deny` off it (see `defaultMode`/`allow`/`deny` below), so narrowing to exactly those
  // three fields — rather than requiring the full `PermissionPolicy` — costs nothing.
  permission: { mode: CliPermissionMode; allow: PermissionPolicy["allow"]; deny: PermissionPolicy["deny"] },
  hookToken: string,
  vaultPath?: string,
  // Card 5244adc2: the session's own CWD (host.ts's `createPty` passes `opts.cwd` — the session's ACTUAL
  // working directory, e.g. a worker's own worktree, or a manager/plain session's `project.repoPath` —
  // never a separate "main checkout" concept). Despite the param name, this is NOT necessarily a git
  // repo ROOT — `anyDecisionRecordStoreExists` below walks up from it to find one (card a4760fc8), the
  // same as `decision-records.mjs` itself does at runtime via `findRepoRoot`. OMITTED ⇒ the Read hook is
  // always wired (the pre-5244adc2 behavior) — every caller that doesn't thread this (see the test
  // population) stays byte-identical.
  repoPath?: string,
  // Card d92ec82b: the EXPLICIT "docLint is on" signal, threaded through SpawnOpts.docLint (host.ts) from
  // sessions/service.ts's own `config.docLint` — gates the comment-anchor-lint hook below independently of
  // `vaultPath`. OMITTED/false ⇒ that hook is never wired, same as before this param existed; every caller
  // that doesn't thread it (see the test population) stays byte-identical.
  docLint?: boolean,
  // Card 015fdb23: true for a LOOM_DRIVEN_ROLES session (see host.ts's isLoomDrivenRole), never for
  // manager/platform/a plain session. OMITTED/false ⇒ the settings object carries no such key,
  // byte-identical to before this param existed.
  disableSkillShellExecution?: boolean,
  // Card da1a4a1b: `protectsLoopbackKey` (the Read deny's own predicate) — wires the shell-tool guard that refuses a
  // command naming the real LOOM_HOME's DB/backups/secret.key. OMITTED/false ⇒ byte-identical to before.
  guardLoomHomeFromBash?: boolean,
  // Card 4b43a21c: true for EVERY Loom-spawned role (a role-less plain session omits it) — receive side of the
  // cross-session lock-down (send side: HARNESS_CROSS_SESSION_TOOLS in host.ts). OMITTED/false ⇒ byte-identical.
  refuseCrossSessionInbound?: boolean,
  // Card 1e4f6dba: true for a role in `pinsAutoCompactOff` — writes `autoCompactEnabled:false` (a documented
  // settings.json key; `--settings` outranks user settings). OMITTED/false ⇒ no such key, byte-identical.
  disableAutoCompact?: boolean,
  // Card 75a5c5ef: true for any Loom-spawned role (see `pinsAutoMemoryOff`) — writes `autoMemoryEnabled:false`
  // (a documented settings.json key; `--settings` outranks project/local settings). OMITTED/false ⇒ no such key.
  disableAutoMemory?: boolean,
  // The session's pinned Remote Control value. OMITTED ⇒ no such key, so an inherit spawn is byte-identical.
  // @decision 64cba82c — never write a default here, and `true` is a request the CLI may still refuse.
  remoteControlAtStartup?: boolean,
): string {
  const hookCmd = {
    hooks: [{ type: "command", command: `node "${RELAY_SCRIPT}" ${sessionId} ${PORT} ${hookToken}` }],
  };
  const hooks: Record<string, unknown> = {
    SessionStart: [hookCmd],
    UserPromptSubmit: [hookCmd],
    Stop: [hookCmd],
    StopFailure: [hookCmd],
    // Card cd0c7fee: correlation-only, narrowly matcher-scoped (see PRE_TOOL_USE_ATTRIBUTION_MATCHER's
    // own doc) — reuses the SAME generic relay command as every other hook here (hook-relay.mjs forwards
    // whatever JSON Claude Code hands it, unfiltered; no new relay script needed). This hook does NOT
    // block/deny anything — it only lets PtyHost's ToolAttributionTracker observe `agent_id`/`agent_type`
    // (present only for a subagent's own call) before the matched tool's own MCP request arrives.
    PreToolUse: [{ matcher: PRE_TOOL_USE_ATTRIBUTION_MATCHER, hooks: hookCmd.hooks }],
    // Card e6ef5062: no matcher on either — every subagent start/stop, regardless of agent_type, feeds the
    // live-count drift cross-check (SubagentDriftTracker).
    SubagentStart: [hookCmd],
    SubagentStop: [hookCmd],
    // Card 8c70e33c: fires once per instruction file (CLAUDE.md/AGENTS.md/rule) the engine actually loads —
    // at session start AND on a later file-access-triggered nested discovery — never per-turn (see
    // deliverHook's own InstructionsLoaded case for what's done with it). Unconditional, no matcher, same
    // posture as SessionStart/SubagentStart above — every role gets this, observability-only (the CLI's own
    // doc: "does not support blocking").
    InstructionsLoaded: [hookCmd],
    // Card b3412074: observability-only, NO matcher, same generic relay (a relay failure is swallowed — it
    // always exits 0 — so none of these can block or slow the engine; none of the five supports blocking
    // as wired: the relay prints nothing, so PreCompact adds no summary instructions and exits 0).
    // PermissionDenied = an auto-mode denial (`reason`); Notification = engine notifications (its
    // `idle_prompt` is NEVER a turn boundary — deliverHook only logs it); PreCompact/PostCompact =
    // compaction (`trigger` manual|auto); Interrupt = a turn ended by an interrupt (`source`/`reason`).
    PermissionDenied: [hookCmd],
    Notification: [hookCmd],
    PreCompact: [hookCmd],
    PostCompact: [hookCmd],
    Interrupt: [hookCmd],
  };
  if (guardLoomHomeFromBash) {
    // Blocking (exit 2), unlike the observational PreToolUse group above — a separate group so the
    // attribution matcher stays untouched.
    //
    // @decision da1a4a1b — string-based interim layer, not a sandbox; never extend the attribution group.
    // Both spellings of the home, like the key's Read rule: the resolved one is added only when it differs.
    const homes = [path.resolve(LOOM_HOME)];
    if (comparisonKey(LOOM_HOME_REAL_UNFOLDED) !== comparisonKey(homes[0]!)) homes.push(LOOM_HOME_REAL_UNFOLDED);
    (hooks.PreToolUse as unknown[]).push({
      matcher: SHELL_GUARD_MATCHER,
      // b64: so no path character (trailing backslash, `$`, `%`, quote) can break the shell quoting into a silent fail-open.
      hooks: [{ type: "command", command: `node "${BASH_LOOM_HOME_GUARD_SCRIPT}" ${homes.map((h) => `b64:${Buffer.from(h, "utf8").toString("base64url")}`).join(" ")}` }],
    });
  }
  const postToolUse: unknown[] = [];
  // Card 5244adc2: wire the decision-records Read hook only when this project could possibly have
  // anything for it to find — `repoPath` omitted (pre-5244adc2 callers) keeps the old always-wired
  // behavior; given, it's wired only when `anyDecisionRecordStoreExists` finds at least one store. A
  // repo with none pays ZERO per-`Read` node-spawn cost, meeting 661b7d46 DoD-2's "no overhead" literally
  // rather than via the script's own in-process bail (that bail stays as the mid-session-deletion backstop).
  if (repoPath === undefined || anyDecisionRecordStoreExists(repoPath)) {
    postToolUse.push({
      matcher: "Read",
      hooks: [{ type: "command", command: `node "${DECISION_RECORDS_SCRIPT}" "${DECISION_RECORDS_DEDUPE_DIR}"` }],
    });
  }
  if (vaultPath) {
    postToolUse.push({
      matcher: "Write|Edit",
      hooks: [{ type: "command", command: `node "${VAULT_LINT_SCRIPT}" "${vaultPath}"` }],
    });
  }
  // Card d92ec82b: independent of vaultPath — gated on the explicit `docLint` signal (see this function's
  // own doc comment above for why vaultPath-as-proxy was replaced). Requires `repoPath` too — the lint
  // needs the session's actual repo root, not the vault — so a caller that omits it (pre-5244adc2 shape)
  // never wires this hook; every other caller threads `repoPath` today (see its own param doc below).
  if (docLint && repoPath !== undefined) {
    postToolUse.push({
      matcher: "Write|Edit",
      hooks: [{ type: "command", command: `node "${COMMENT_ANCHOR_LINT_SCRIPT}" --hook "${repoPath}"` }],
    });
  }
  hooks.PostToolUse = postToolUse;
  const settings = {
    hooks,
    permissions: {
      defaultMode: permission.mode,
      allow: permission.allow,
      deny: permission.deny,
    },
    // Harness attribution OFF: no Co-Authored-By / session-URL trailer on a session's commits or PRs.
    // `attribution` is the current CLI shape; the legacy `includeCoAuthoredBy` is KEPT because claude
    // 2.1.356 still honours it (probed: with it false and with attribution.commit "" the commit carries no
    // Co-Authored-By; with neither it does) — an older CLI that predates `attribution` still needs it.
    // The merge-time Claude-Session strip (git/worktrees.ts) stays as the backstop.
    attribution: { commit: "", pr: "", sessionUrl: false },
    includeCoAuthoredBy: false,
    env: RESUME_GATE_ENV_OVERRIDE,
    ...AUTO_MODE_ENTRY_WARNING_OVERRIDE,
    ...AUTO_MODE_SETUP_OFFER_OVERRIDE,
    ...(disableSkillShellExecution ? { disableSkillShellExecution: true } : {}),
    ...(refuseCrossSessionInbound ? { crossSessionInbound: "refuse" } : {}),
    ...(disableAutoCompact ? { autoCompactEnabled: false } : {}),
    ...(disableAutoMemory ? { autoMemoryEnabled: false } : {}),
    ...(remoteControlAtStartup === undefined ? {} : { remoteControlAtStartup }),
  };
  // Card ea2fbcca DoD item 1: validate BEFORE this reaches disk. See assertValidHooksShape's own doc for
  // the shape asserted and the deliberate fail-loud-and-refuse posture.
  assertValidHooksShape(hooks, `writeSessionSettings(${sessionId}) pre-write`);
  const file = sessionSettingsPath(sessionId);
  const tmp = `${file}.tmp`;
  // 0600 at create, mirroring writeSessionMcpConfig's own discipline now that this file carries a
  // credential (the hook token, baked into the relay command above) — best-effort on win32 (a no-op;
  // NTFS ACLs are out of scope), so this buys something against a different-user co-resident on POSIX
  // and nothing on this daemon's own self-hosting Windows box. Not mitigation for the stated ceiling
  // (same-OS-user co-residency can already read this file regardless) — land it anyway, for parity.
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best-effort on win32 */ }
  // Card ea2fbcca DoD item 4: read back what's actually ON DISK — the exact bytes the CLI will read —
  // not just re-trust the in-memory object validated above. See assertValidHooksShape's own doc.
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks?: unknown };
  assertValidHooksShape(onDisk.hooks, `writeSessionSettings(${sessionId}) read-back from ${file}`);
  return file;
}

/** Card ed0757d6: the ONE place that constructs a session's `--mcp-config` file path — every reader
 *  (writeSessionMcpConfig, unlinkSessionMcpConfig, host.ts's markReady/onExit cleanup, the boot sweep in
 *  mcp-config-gc.ts) derives it from here so the write side and every delete side can never disagree on
 *  the filename. */
export function sessionMcpConfigPath(sessionId: string): string {
  return path.join(SETTINGS_DIR, `${sessionId}.mcp-config.json`);
}

/**
 * Write the per-session `--mcp-config` FILE (agent-tooling P4 credential-tie hardening). Used ONLY when
 * the assembled mcpServers map carries a capability secret (see `mcpConfigHasSecret` in host.ts) —
 * diverting to a 0600 file keeps the secret off the `claude` process's OWN argv, which is otherwise
 * world-readable (`/proc/PID/cmdline`, `ps`, Windows WMI CommandLine). Card 280b1e44: `mcpConfigHasSecret`
 * now ALSO counts the per-session mcpToken's Authorization header as a secret, so this is no longer the
 * rare path it was — it's the EFFECTIVE default for every real spawn today (incl. the self-hosting
 * orchestration fleet); the inline `--mcp-config <json>` form now survives only for a test-only createPty
 * override that doesn't thread an mcpToken (see buildSpawnArgs' `mcpConfigPath` doc). Same per-session
 * lifecycle + atomic tmp+rename as writeSessionSettings above — rewritten on every respawn since createPty
 * rebuilds the map fresh each time. 0600 at create (`{mode}`) + a best-effort chmodSync belt-and-suspenders
 * (mirrors keys/envelope.ts; a no-op on win32, where POSIX modes don't apply — NTFS ACLs are out of scope
 * for this fix). Card a50b8afd: on win32 (`mcpTokenRidesEnv()` true), the mcpToken header is a
 * `${LOOM_MCP_TOKEN}` placeholder by the time it reaches here, never a secret value. On POSIX it is STILL
 * the literal value (Code Review ruling: putting it in env on POSIX is reachable via ordinary Bash,
 * `/proc/<pid>/environ`/`ps eww` — strictly worse than this file's own short pre-markReady window) — this
 * file's 0600 mode matters there exactly as it always did.
 */
export function writeSessionMcpConfig(sessionId: string, mcpServers: Record<string, unknown>): string {
  const file = sessionMcpConfigPath(sessionId);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ mcpServers }), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best-effort on win32 */ }
  return file;
}

/**
 * Best-effort unlink of a session's `--mcp-config` secret file (see `sessionMcpConfigPath`). Safe to call
 * even when no such file exists for this session — that no-such-file case used to be the common one
 * (most spawns carried no capability secret); card 280b1e44 made the per-session mcpToken header count as
 * a secret too, so today a real spawn's own file genuinely exists and gets deleted at each call site below
 * far more often than not. Called from createPty (stale-file cleanup on a secret-free spawn — now mostly
 * reachable only via a test-only createPty override, see writeSessionMcpConfig's doc), `markReady`
 * (host.ts, earliest safe deletion point for the current spawn's own file), and the pty `onExit` handler
 * (backstop for a session that crashes before ready); a hard daemon crash that skips all three is caught
 * by the boot sweep in `pty/mcp-config-gc.ts`.
 *
 * @decision ed0757d6 — see record for why nothing unlinked this file before, and why three call sites.
 */
export function unlinkSessionMcpConfig(sessionId: string): void {
  try { fs.unlinkSync(sessionMcpConfigPath(sessionId)); } catch { /* no such file (e.g. a codex spawn, which never writes one) */ }
}

/** Card a50b8afd: the ONE place that constructs a session's `--settings` file path — mirrors
 *  `sessionMcpConfigPath`'s own doc; every reader (writeSessionSettings, unlinkSessionSettings, host.ts's
 *  markReady/onExit cleanup, the boot sweep in mcp-config-gc.ts) derives it from here. */
export function sessionSettingsPath(sessionId: string): string {
  return path.join(SETTINGS_DIR, `${sessionId}.json`);
}

/**
 * Best-effort unlink of a session's `--settings` file (hook token + permission policy — see
 * `sessionSettingsPath`). Safe to call even when no such file exists. Unlike `unlinkSessionMcpConfig`,
 * EVERY real claude spawn unconditionally writes this file (never conditional on a capability secret), so
 * there is no "stale file from a prior differently-shaped spawn" case to clean up in createPty — three
 * call sites instead: createPty's own throw-cleanup (a spawn that dies before a `Live` exists), `markReady`
 * (host.ts — ONLY when `live.sessionStartObserved` is true; see that field's own doc for why markReady can
 * be reached with SessionStart never having fired, and docs/decisions/a50b8afd-settings-dir-secret-lifecycle.md
 * for the live verification that deletion is safe once SessionStart HAS fired), and the pty `onExit`
 * handler (unconditional backstop for a session that crashes before ready, or exits for any other reason).
 * A hard daemon crash that skips all three is caught by the boot sweep in `pty/mcp-config-gc.ts`.
 *
 * @decision a50b8afd — before this card, NOTHING ever unlinked this file; it persisted forever, past
 * archive and daemon restarts, readable by any session with no SETTINGS_DIR deny (e.g. codex). See record.
 */
export function unlinkSessionSettings(sessionId: string): void {
  try { fs.unlinkSync(sessionSettingsPath(sessionId)); } catch { /* no such file */ }
}

/**
 * Card a50b8afd, Code Review ruling (platform split): on win32, reading another process's own env
 * requires a deliberate PEB read — the mcpToken-as-`${VAR}`-placeholder-plus-process-env pattern is a real
 * improvement there. On POSIX, a same-UID shell can read another process's env with ORDINARY Bash
 * (`/proc/<pid>/environ` on Linux, `ps eww` on macOS) — codex's sandbox does not block this — so putting
 * the token in env on POSIX would be STRICTLY WORSE than the pre-card literal-value-in-file exposure (a
 * short pre-markReady window, per `ed0757d6`): it would trade that short window for the token's ENTIRE
 * session lifetime, readable with tools already in common use. So: win32 gets the placeholder-plus-env
 * pattern; POSIX keeps the literal value in the mcp-config FILE (unchanged from pre-card, still cleared at
 * markReady) and never puts the token in env. Platform-injectable (the optional param) so a test can force
 * either branch on any host. See docs/decisions/a50b8afd-settings-dir-secret-lifecycle.md for the full
 * platform-by-platform residual-ceiling writeup.
 *
 * @decision a50b8afd — never set `env[MCP_TOKEN_ENV_VAR]` for claude on a platform where this returns
 * false; that would reintroduce the exact whole-session POSIX exposure this split exists to avoid.
 */
export function mcpTokenRidesEnv(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32";
}

/**
 * SETTINGS_DIR (`<LOOM_HOME>/tmp/settings/`) holds every session's `--settings` file (a hook token) and,
 * for a capability-secret-bearing spawn, its `--mcp-config` file. Card a50b8afd: on win32, that mcp-config
 * file no longer carries the mcpToken as a secret VALUE in plaintext (see `writeSessionMcpConfig`'s
 * updated doc) — only the `${LOOM_MCP_TOKEN}` env-var-name placeholder; the real value rides the spawned
 * process's own env instead. On POSIX, the literal mcpToken value still rides this file, unchanged from
 * before this card (see `mcpTokenRidesEnv`'s own doc for why). Glob-style, absolute (SETTINGS_DIR is not
 * guaranteed to live under the engine's own homedir), built via `claudeAbsoluteRules` (the documented `//`
 * form; this singular export is that form only, {@link SETTINGS_DIR_READ_DENY_RULES} carries every form).
 *
 * @decision ed0757d6 — see record for the read-bypass this closes and why it was previously uncovered.
 */
/**
 * SETTINGS_DIR resolved through the SAME junction/symlink-collapsing helper `LOOM_HOME_REAL`
 * (`pty/loom-home-deny.ts`) uses — `canonicalizeExistingPath` (`projects/repos.ts`) — resolved ONCE at
 * module load (SETTINGS_DIR never changes at runtime). Safe when the directory doesn't exist yet (a
 * fresh LOOM_HOME, before the first `ensureDirs()` call has run): `canonicalizeExistingPath` falls back
 * to the raw, unresolved path on a realpath failure rather than throwing, so this degrades to the old
 * raw-only rule instead of crashing a spawn.
 *
 * @decision f2bb9dbe — `SETTINGS_DIR_READ_DENY_RULE` alone, built from the raw string, can be bypassed
 * via a junction/symlink alias to LOOM_HOME — see record.
 */
export const SETTINGS_DIR_REAL_UNFOLDED = canonicalizeExistingPath(SETTINGS_DIR);
// The forward-slashed twin of SETTINGS_DIR_REAL_UNFOLDED: comparison + rule text ONLY, never the glob-safety assert.
// @decision 4719181f — assert on the UNFOLDED realpath.
export const SETTINGS_DIR_REAL = SETTINGS_DIR_REAL_UNFOLDED.replace(/\\/g, "/");

/**
 * Every `Read()` rule needed to cover SETTINGS_DIR against a junction/symlink alias — the RAW rule
 * ({@link SETTINGS_DIR_READ_DENY_RULE}) plus (card f2bb9dbe) a second rule rooted at the RESOLVED real
 * path ({@link SETTINGS_DIR_REAL}), emitted only when it differs from the raw one (compared via
 * `comparisonKey`, case-folded on win32) — so an un-aliased LOOM_HOME (the common case) still emits
 * exactly the one raw rule, byte-identical to before this card.
 *
 * @decision f2bb9dbe — see record for why arbitrary Bash code remains an accepted residual this closes
 * only the tool-dispatch (Read/Glob) path, not a filesystem boundary.
 */
export const SETTINGS_DIR_READ_DENY_RULES: readonly string[] = Object.freeze(
  comparisonKey(SETTINGS_DIR_REAL) === comparisonKey(SETTINGS_DIR.replace(/\\/g, "/"))
    ? claudeAbsoluteRules("Read", SETTINGS_DIR, "/**")
    : [...claudeAbsoluteRules("Read", SETTINGS_DIR, "/**"), ...claudeAbsoluteRules("Read", SETTINGS_DIR_REAL, "/**")],
);

/** The primary (documented `//`) form of the raw-dir rule — `SETTINGS_DIR_READ_DENY_RULES[0]`, one computation. */
export const SETTINGS_DIR_READ_DENY_RULE: string = SETTINGS_DIR_READ_DENY_RULES[0]!;

/**
 * Union {@link SETTINGS_DIR_READ_DENY_RULES} into `permission.deny`, unconditionally — every role, no
 * carve-out. Idempotent; never replaces `.deny`.
 *
 * @decision ed0757d6 — see record for why this is role-unconditional, unlike the transcript-root deny.
 */
export function withSettingsDirDenyForSpawn(permission: PermissionPolicy): PermissionPolicy {
  // @decision 4719181f — refuse (never emit a rule that fails open) when the root has a glob metacharacter.
  assertGlobSafeRoot("settings directory (under LOOM_HOME)", [SETTINGS_DIR, SETTINGS_DIR_REAL_UNFOLDED]);
  const missing = SETTINGS_DIR_READ_DENY_RULES.filter((r) => !permission.deny.includes(r));
  if (!missing.length) return permission;
  return { ...permission, deny: [...permission.deny, ...missing] };
}
