/**
 * The ONE place Loom turns an absolute filesystem path into a Claude Code `permissions.deny` glob.
 * Pure (no imports) so any emitter can use it without a cycle.
 *
 * @decision 8d0ba38b — a single-slash absolute rule is INERT on POSIX (anchors at the settings file's dir);
 * emit `//<path>` only via these helpers, never a hand-built `Read(${absPath}…)`.
 */

/**
 * Human-only opt-out of the glob-metacharacter refusal ({@link assertGlobSafeRoot}), read from the DAEMON's own
 * env only, literal "1" only. A daemon-launch control: scrubbed from every session and gate-child env and
 * refused as a project sessionEnv key, like LOOM_ALLOW_REAL_HOME_IN_SESSION.
 * @decision 4719181f — the hatch costs a deny that may silently not match; never set it for an agent.
 */
export const ALLOW_UNSAFE_DENY_ROOTS_ENV = "LOOM_ALLOW_UNSAFE_DENY_ROOTS";

function toForwardSlash(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * Convert an absolute path into the CLI's documented universal-absolute glob form — `//<path>` on POSIX,
 * `//<drive-letter>/<rest>` on Windows (lowercase drive, no colon).
 */
export function toClaudeAbsoluteGlob(absPath: string): string {
  const slashed = toForwardSlash(absPath);
  const winDrive = /^(?<drive>[A-Za-z]):\/(?<rest>.*)$/.exec(slashed);
  if (winDrive?.groups) {
    return `//${winDrive.groups.drive!.toLowerCase()}/${winDrive.groups.rest}`;
  }
  return `/${slashed}`;
}

/**
 * Every absolute-path glob form to emit for `absPath`. POSIX: only the documented `//` form. win32: that
 * form PLUS the plain `C:/…` form, because `C:/…` is the form measured working on Windows (claude 2.1.286+)
 * before the documented form was adopted and the two are not proven interchangeable there.
 */
export function claudeAbsoluteGlobForms(absPath: string, platform: NodeJS.Platform = process.platform): string[] {
  const universal = toClaudeAbsoluteGlob(absPath);
  if (platform !== "win32") return [universal];
  const plain = toForwardSlash(absPath);
  return plain === universal ? [universal] : [universal, plain];
}

/**
 * Why `absPath` cannot be spliced into a `permissions.deny` rule as-is, or `null` when it is safe.
 *
 * The CLI reads a Read/Edit rule path as a gitignore pattern, so `[a]` (a character class), `*`, `?`, and
 * `\` (an escape) turn a path segment into a pattern: the rule then stops matching the REAL directory and
 * the deny silently fails OPEN. Also special: a segment starting with `#` (comment) or `!` (negation), and
 * a segment with a trailing space (trimmed). `{ }` and `( )` are LITERAL in gitignore (no brace
 * expansion), so they are deliberately NOT flagged.
 *
 * Checked on the POSIX-normalized form: on win32 `\` is a path separator and is converted to `/` first
 * (so it is not itself a hit); on POSIX a `\` is a real filename character and IS a hit.
 *
 * @decision 4719181f — refuse rather than escape: the CLI documents no escape syntax and whether `\[`
 * survives its Windows POSIX-normalization is unmeasured; escaping is a separate, measured follow-up.
 */
export function unsafeGlobRootReason(absPath: string, platform: NodeJS.Platform = process.platform): string | null {
  const normalized = platform === "win32" ? toForwardSlash(absPath) : absPath;
  const bad = /[[\]*?\\]/.exec(normalized);
  if (bad) return `the character '${bad[0]}'`;
  for (const seg of normalized.split("/")) {
    if (seg.startsWith("#")) return "a path segment starting with '#'";
    if (seg.startsWith("!")) return "a path segment starting with '!'";
    if (seg.length > 0 && seg.endsWith(" ")) return "a path segment ending with a space";
  }
  return null;
}

/**
 * Refuse (throw) when any of `paths` — the raw AND canonicalized forms of ONE configured root — is unsafe
 * to splice into a deny rule. Callers invoke it ONLY for roots that actually feed a rule in this spawn.
 * `label` names the configured path (e.g. "LOOM_HOME") for a human-readable message.
 */
export function assertGlobSafeRoot(
  label: string,
  paths: readonly (string | null | undefined)[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const p of paths) {
    if (!p) continue;
    const reason = unsafeGlobRootReason(p, platform);
    if (!reason) continue;
    if (env[ALLOW_UNSAFE_DENY_ROOTS_ENV] === "1") {
      // The human-only opt-out: emit the rule as today (unescaped) and say loudly, every time, what it costs.
      console.warn(`[pty] ${ALLOW_UNSAFE_DENY_ROOTS_ENV}=1 — the configured ${label} "${p}" contains ${reason}; the deny rule for it may not match, so agents may be able to read or write there (the deny may fail open)`);
      continue;
    }
    throw new Error(
      `Refusing to spawn: the configured ${label} "${p}" contains ${reason}. Claude Code reads permission-rule paths as gitignore patterns, so a deny rule built from this path would silently stop matching the real directory and FAIL OPEN. Move or rename it to a path without [ ] * ? \\ , segments starting with # or !, or segments ending in a space. To spawn anyway, start the daemon with ${ALLOW_UNSAFE_DENY_ROOTS_ENV}=1: the deny rule for "${p}" may then not match, and agents may be able to write there.`,
    );
  }
}

/** `Tool(<form><suffix>)` for every form of {@link claudeAbsoluteGlobForms}. `suffix` is e.g. `/**`. */
export function claudeAbsoluteRules(
  tool: "Read" | "Edit",
  absPath: string,
  suffix = "",
  platform: NodeJS.Platform = process.platform,
): string[] {
  return claudeAbsoluteGlobForms(absPath, platform).map((f) => `${tool}(${f}${suffix})`);
}
