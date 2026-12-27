import path from "node:path";
import { isLoomDrivenRole, type SessionRole } from "@loom/shared";
import { LOOM_HOME, LOOPBACK_SECRET_PATH, LOOM_HOME_WRITE_DENY_REGISTRY, LOOM_HOME_INSTRUCTION_WRITE_DENY_REGISTRY } from "../paths.js";
import { canonicalizeExistingPath, comparisonKey } from "../projects/repos.js";
import { claudeAbsoluteRules, assertGlobSafeRoot, unsafeGlobRootReason, ALLOW_UNSAFE_DENY_ROOTS_ENV } from "./permission-rules.js";

/**
 * LOOM_HOME, resolved through the SAME junction/symlink-collapsing helper every other path-identity
 * check in this repo uses (`canonicalizeExistingPath` — git/repo-lock.ts, projects/repos.ts,
 * vault/versioner.ts), resolved ONCE at module load (LOOM_HOME never changes at runtime) and forward-
 * slashed to match the CLI's gitignore-style deny-rule syntax on Windows.
 *
 * @decision f2bb9dbe — `claude-settings.ts`'s SETTINGS_DIR read deny no longer repeats the junction/
 * symlink-alias gap this comment used to name: it now resolves its own real path the same way, via
 * `SETTINGS_DIR_REAL`/`SETTINGS_DIR_READ_DENY_RULES`. See record.
 */
export const LOOM_HOME_REAL_UNFOLDED = canonicalizeExistingPath(LOOM_HOME);
// The forward-slashed twin of LOOM_HOME_REAL_UNFOLDED: comparison + rule text ONLY, never the glob-safety assert
// (on POSIX the fold would erase a real `\` filename character before the check sees it).
// @decision 4719181f — assert on the UNFOLDED realpath.
export const LOOM_HOME_REAL = LOOM_HOME_REAL_UNFOLDED.replace(/\\/g, "/");

/**
 * One-time BOOT line (index.ts) when LOOM_HOME itself (raw or real) is unsafe to splice into a deny rule, so the
 * human learns at daemon start rather than from the first refused spawn; `null` when it is fine. Says whether the
 * human-only opt-out is already on. Pure: its inputs are injectable for tests.
 * @decision 4719181f — see record for the refusal and its opt-out.
 */
export function loomHomeUnsafeDenyRootBootLine(
  paths: readonly string[] = [LOOM_HOME, LOOM_HOME_REAL_UNFOLDED],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const p of paths) {
    const reason = unsafeGlobRootReason(p, platform);
    if (!reason) continue;
    return env[ALLOW_UNSAFE_DENY_ROOTS_ENV] === "1"
      ? `[boot] LOOM_HOME "${p}" contains ${reason}; ${ALLOW_UNSAFE_DENY_ROOTS_ENV}=1 is set, so sessions will spawn but the LOOM_HOME deny rules may not match (the deny may fail open)`
      : `[boot] LOOM_HOME "${p}" contains ${reason}; every agent session spawn will be REFUSED, because its LOOM_HOME deny rules would silently fail to match. Move LOOM_HOME to a path without glob characters, or start the daemon with ${ALLOW_UNSAFE_DENY_ROOTS_ENV}=1 to spawn anyway (the deny may then fail open)`;
  }
  return null;
}

/**
 * The CLAUDE_CONFIG_DIR sibling of {@link loomHomeUnsafeDenyRootBootLine}: when CLAUDE_CONFIG_DIR is SET and its
 * path is unsafe to splice into a deny rule, every transcript-deny-role spawn (the Platform Lead included) is
 * refused. `null` when unset or fine. Pure: env and platform are injectable.
 * @decision 4719181f — see record for the refusal and its opt-out.
 */
export function claudeConfigDirUnsafeDenyRootBootLine(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const dir = env.CLAUDE_CONFIG_DIR;
  if (!dir) return null;
  const reason = unsafeGlobRootReason(dir, platform);
  if (!reason) return null;
  return env[ALLOW_UNSAFE_DENY_ROOTS_ENV] === "1"
    ? `[boot] CLAUDE_CONFIG_DIR "${dir}" contains ${reason}; ${ALLOW_UNSAFE_DENY_ROOTS_ENV}=1 is set, so sessions will spawn but the transcript deny rules may not match (the deny may fail open)`
    : `[boot] CLAUDE_CONFIG_DIR "${dir}" contains ${reason}; every spawn of a transcript-deny role (the Platform Lead included) will be REFUSED, because its transcript deny rules would silently fail to match. Move it to a path without glob characters, or start the daemon with ${ALLOW_UNSAFE_DENY_ROOTS_ENV}=1 to spawn anyway (the deny may then fail open)`;
}

/**
 * Read() deny rules for the owner's loopback key, for the configured LOOM_HOME spelling and its resolved real
 * path. The trailing `*` also covers the atomic write's `.tmp-<pid>-<rand>` sibling. Stops an agent that
 * reaches for the key BY NAME only; what stays open is listed in the record.
 *
 * @decision 8bac2cd7 — a Read() rule is not a boundary; never describe it as "agents can't read the key".
 */
export const LOOPBACK_KEY_READ_DENY_RULES: readonly string[] = Object.freeze([
  ...new Set([LOOM_HOME, LOOM_HOME_REAL].flatMap((home) =>
    claudeAbsoluteRules("Read", path.join(home, path.basename(LOOPBACK_SECRET_PATH)), "*"))),
]);

/** The ONE role scope of the key's Read deny AND of the shell guard: today the Loom-driven roles.
 *  @decision 8bac2cd7 — widening it to manager/platform/plain sessions is an owner decision (da1a4a1b). */
export function protectsLoopbackKey(role?: SessionRole | null): boolean {
  return isLoomDrivenRole(role);
}

/** Union {@link LOOPBACK_KEY_READ_DENY_RULES} into `permission.deny` for a protected role; else untouched. */
export function withLoopbackKeyReadDenyForSpawn<P extends { deny: string[] }>(permission: P, role?: SessionRole | null): P {
  if (!protectsLoopbackKey(role)) return permission;
  // @decision 4719181f — refuse a root whose path would be read as a gitignore pattern (deny fails open).
  assertGlobSafeRoot("LOOM_HOME", [LOOM_HOME, LOOM_HOME_REAL_UNFOLDED]);
  const missing = LOOPBACK_KEY_READ_DENY_RULES.filter((r) => !permission.deny.includes(r));
  if (!missing.length) return permission;
  return { ...permission, deny: [...permission.deny, ...missing] };
}

/** A directory gets a recursive `Edit(<path>/**)` glob; a file gets an exact `Edit(<path>)` — the CLI's
 *  matcher only accepts the literal form for a file (confirmed: `Write(...)` entries are REJECTED
 *  outright, and only `Edit(...)` is a recognized rule name — see the card 37310431 decision record).
 *  Every absolute form (`//` always, plus win32's plain `C:/`) comes from `claudeAbsoluteRules`. */
function rulesFor(absPath: string, kind: "file" | "dir"): string[] {
  return claudeAbsoluteRules("Edit", absPath, kind === "dir" ? "/**" : "");
}

export interface LoomHomeDenyOptions {
  role?: SessionRole | null;
  sessionId: string;
  /**
   * The reserved "Loom Platform" project's CURRENT bound roots, resolved by the caller from the DB/service
   * PER SPAWN. `repoPaths` is a SET of candidates (CLAUDE.md/`.claude/**`'s readers); `vaultPath` is
   * single-valued (the resume doc's root). Each instruction-registry entry names which it follows via its
   * `platformRoot` field (`paths.ts`). `undefined`/empty-and-null ⇒ the instruction registry is emitted at
   * LOOM_HOME_REAL only, unchanged from before this field existed.
   *
   * @decision 37310431 — `repoPaths` must stay a set built from `project.repoPath` UNIONED with
   * `db.listSessionCwdsForProjectRole`'s live/resumable platform-role session cwds, never `project.repoPath`
   * alone: a Lead's `cwd` is pinned at spawn/recycle and outlives a rebind (card 00a999e8). See record.
   */
  platformHomePaths?: { repoPaths?: readonly string[] | null; vaultPath?: string | null } | null;
}

/**
 * Build the Edit() deny rules protecting LOOM_HOME's known-sensitive paths from a spawned agent's own
 * native Edit/Write/Bash tools. Round 2 (card 37310431): a FLAT map over the STATIC registry
 * (`paths.ts#LOOM_HOME_WRITE_DENY_REGISTRY`) — no live `readdirSync` pass — UNIONED with a PER-ENTRY
 * role-conditional second registry (`LOOM_HOME_INSTRUCTION_WRITE_DENY_REGISTRY`) that denies files a
 * more-privileged FUTURE session reads as instructions (`PLATFORM-LEAD-RESUME*.md`/`CLAUDE.md`/
 * `.claude/**`). Delta security review, item 1: each instruction entry carries its OWN
 * `exemptRoles` (today, `platform` only, for every entry — see that registry's own doc for why `setup`
 * is deliberately NOT a blanket exemption) rather than one shared exempt-role set, so a future entry can
 * have a different exemption without widening every other entry's. A plain, human-driven session
 * (`role===null`) is exempt from the WHOLE instruction registry unconditionally — checked once, below,
 * since `null` isn't a member of `SessionRole` and can't live in any entry's `exemptRoles`. `sessionId`
 * is accepted (interface stability) but UNUSED — there is no sessionId-keyed logic anywhere in this file.
 *
 * Card 00a999e8 (round 3, Code Review): each instruction-registry entry is ALSO emitted rooted at EVERY
 * candidate named by whichever of `opts.platformHomePaths.repoPaths`/`.vaultPath` its OWN `platformRoot`
 * field picks — never both fields for one entry, and never a single shared root for the whole registry —
 * canonicalized through the same `canonicalizeExistingPath` helper LOOM_HOME_REAL uses (so a junction/
 * symlink alias of a rebound home can't slip the deny either), skipping a candidate that resolves to the
 * SAME real path as LOOM_HOME_REAL. This is deliberately per-entry: `PLATFORM-LEAD-RESUME*.md` is resolved
 * by `resolvePlatformLeadResumeDocPath`, passed `project.vaultPath` explicitly, while `CLAUDE.md`/
 * `.claude/**` are read by the harness itself relative to the session's spawn CWD — pinned at spawn/recycle,
 * never re-derived from the project row — so a rebind that moves `repoPath` and `vaultPath` APART needs
 * both entries covered at their own, independently-resolved root; rooting every entry at one shared path
 * (round 2 of this fix did) left whichever path an entry does NOT actually follow silently uncovered. And
 * `repoPaths` is deliberately a SET, not one path: a LIVE or still-resumable Platform Lead lineage keeps
 * reading whatever `cwd` it was spawned/recycled with even after `project.repoPath` is rebound forward —
 * see the decision record's "Round 3" note and `LoomHomeDenyOptions.platformHomePaths`'s own doc above.
 * When a given entry's own candidate set is empty, unresolvable, or every candidate equals LOOM_HOME_REAL
 * (the common case — not yet rebound, or LOOM_DEV off so the Platform project was never seeded), that
 * entry's rebound pass is a pure no-op.
 *
 * @decision 37310431 — do not reintroduce a live-disk enumeration here. See record for the Platform/Setup
 * homes incident that round 1's "deny everything present" design broke.
 */
export function loomHomeWriteDenyRules(opts: LoomHomeDenyOptions): string[] {
  const rules = new Set<string>();
  // @decision 4719181f — refuse a root whose path would be read as a gitignore pattern (deny fails open).
  // `{ }` and `( )` are literal in gitignore and deliberately not refused.
  assertGlobSafeRoot("LOOM_HOME", [LOOM_HOME, LOOM_HOME_REAL_UNFOLDED]);
  for (const entry of LOOM_HOME_WRITE_DENY_REGISTRY) {
    for (const r of rulesFor(path.join(LOOM_HOME_REAL, entry.relPath), entry.kind)) rules.add(r);
  }
  const role: SessionRole | null = opts.role ?? null;
  if (role !== null) {
    for (const entry of LOOM_HOME_INSTRUCTION_WRITE_DENY_REGISTRY) {
      if (entry.exemptRoles.includes(role)) continue;
      for (const r of rulesFor(path.join(LOOM_HOME_REAL, entry.relPath), entry.kind)) rules.add(r);
      const candidates = entry.platformRoot === "repoPath"
        ? (opts.platformHomePaths?.repoPaths ?? [])
        : (opts.platformHomePaths?.vaultPath ? [opts.platformHomePaths.vaultPath] : []);
      for (const candidate of candidates) {
        if (!candidate) continue;
        const reboundRealUnfolded = canonicalizeExistingPath(candidate);
        // Forward-slashed twin of reboundRealUnfolded: rule text only, never the assert or the equality check
        // (on POSIX `/x/we\ird` and `/x/we/ird` are different dirs that fold equal).
        const reboundReal = reboundRealUnfolded.replace(/\\/g, "/");
        if (comparisonKey(reboundRealUnfolded) !== comparisonKey(LOOM_HOME_REAL_UNFOLDED)) {
          assertGlobSafeRoot(
            entry.platformRoot === "repoPath" ? "Platform repo path" : "Platform vault path",
            [candidate, reboundRealUnfolded],
          );
          for (const r of rulesFor(path.join(reboundReal, entry.relPath), entry.kind)) rules.add(r);
        }
      }
    }
  }
  return [...rules];
}

/** Union `loomHomeWriteDenyRules(opts)` into `permission.deny`, de-duped, never replacing. The MAIN
 *  registry is unconditional across every role; the INSTRUCTION registry is role-dependent per-entry
 *  (see `loomHomeWriteDenyRules`'s own doc) — both are already folded into its single output, so this
 *  function itself has nothing further to decide. */
export function withLoomHomeWriteDenyForSpawn<P extends { deny: string[] }>(permission: P, opts: LoomHomeDenyOptions): P {
  const rules = loomHomeWriteDenyRules(opts);
  const missing = rules.filter((r) => !permission.deny.includes(r));
  if (!missing.length) return permission;
  return { ...permission, deny: [...permission.deny, ...missing] };
}
