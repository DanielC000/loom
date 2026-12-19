/**
 * The ONE platform-aware environment-name matcher: Windows env names are case-INSENSITIVE (`Git_Pager` IS
 * `GIT_PAGER`, and a `{...process.env}` copy keeps the key as spelled), POSIX is exact-case (`Git_Config` is a
 * different, inert variable there). `platform` is injectable so the win32 branch is testable on any host.
 * A leaf module (no imports) so `git/bounded.ts`, `orchestration/gate-runner.ts` and `pty/host.ts` can all share
 * it without an import cycle. Used by exactly: gate-runner (the gate child's real-home opt-in delete), git/bounded
 * (its exported `envKeysNamed`/`deleteEnvKeys` delegate here) and the host's session-side real-home drop.
 * @decision c5325e30 — do not add a second copy of THIS name-list matcher. Prefix matching (CLAUDE_CODE_*), the
 * CLAUDE_CONFIG_DIR predicate and the win32 pin/scrub helpers in pty/host.ts are deliberately separate.
 */
export function envKeysNamed(env: Record<string, string | undefined>, names: readonly string[], platform: string = process.platform): string[] {
  if (platform !== "win32") return names.filter((n) => Object.prototype.hasOwnProperty.call(env, n));
  const upper = new Set(names.map((n) => n.toUpperCase()));
  return Object.keys(env).filter((k) => upper.has(k.toUpperCase()));
}

/** Delete every key {@link envKeysNamed} finds, in place. */
export function deleteEnvKeys(env: Record<string, string | undefined>, names: readonly string[], platform: string = process.platform): void {
  for (const k of envKeysNamed(env, names, platform)) delete env[k];
}
